// The supervisor: a long-lived process that owns one CLI per session and serves
// clients over a unix control socket. A client authenticates with the lock token,
// then attaches to (or spawns) a session; a returning client is replayed the
// journal from its last sequence number and then streamed live output. Exactly one
// writer at a time — a newer writer takes over and the previous one goes read-only.
// A returning writer from the *same* host within a grace window means a restart, so
// the old CLI is stopped and a fresh one spawned.

import { createServer, Server, Socket } from 'net';
import { randomBytes } from 'crypto';
import { join } from 'path';
import {
	ClientRole, ControlMessage, decodeCtl, encodeCtl, FrameKind, FrameParser, HelloMessage, JsonObject, SessionSummary,
} from './protocol.js';
import { Session, SessionClient, SpawnSpec } from './session.js';

/** Options for the {@link Home} supervisor. */
export interface HomeOptions {
	readonly socketPath: string;
	readonly token: string;
	readonly version?: number;
	/** Root directory under which each session gets `sessions/<id>/`; omit for in-memory journals. */
	readonly journalRoot?: string;
	/** A same-host writer returning within this window restarts the CLI instead of re-attaching (default 5000ms). */
	readonly restartGraceMs?: number;
	/** Escalation delays and idle grace passed to each session. */
	readonly eofToTermMs?: number;
	readonly termToKillMs?: number;
	readonly idleGraceMs?: number;
}

interface ManagedSession {
	readonly session: Session;
	writerHostId?: string;
	lastDetachAt?: number;
}

interface ConnectionState {
	authed: boolean;
	hostId?: string;
	role: ClientRole;
	managed?: ManagedSession;
	readonly parser: FrameParser;
	readonly client: SessionClient;
}

const PROTOCOL_VERSION = 1;

export class Home {
	private readonly server: Server;
	private readonly sessions = new Map<string, ManagedSession>();
	private readonly connections = new Map<Socket, ConnectionState>();
	private readonly version: number;
	private readonly restartGraceMs: number;

	constructor(private readonly options: HomeOptions) {
		this.version = options.version ?? PROTOCOL_VERSION;
		this.restartGraceMs = options.restartGraceMs ?? 5000;
		this.server = createServer(socket => this.onConnection(socket));
	}

	/** Start listening on the control socket. */
	listen(): Promise<void> {
		return new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(this.options.socketPath, () => {
				this.server.off('error', reject);
				resolve();
			});
		});
	}

	/** The socket path the supervisor is serving on. */
	get socketPath(): string {
		return this.options.socketPath;
	}

	/** Number of currently live sessions. */
	get sessionCount(): number {
		return this.sessions.size;
	}

	/** A snapshot listing of every session. */
	list(): SessionSummary[] {
		return [...this.sessions.values()].map(managed => managed.session.summary());
	}

	/** Look up a live session by id (for tests / callers). */
	getSession(sessionId: string): Session | undefined {
		return this.sessions.get(sessionId)?.session;
	}

	/** Close the server. When `stopSessions` is false (the default) the CLIs keep running — the supervisor survives the window. */
	async close(stopSessions = false): Promise<void> {
		for (const managed of this.sessions.values()) {
			managed.session.close(stopSessions);
		}
		for (const socket of this.connections.keys()) {
			socket.destroy();
		}
		this.connections.clear();
		await new Promise<void>(resolve => this.server.close(() => resolve()));
	}

	private onConnection(socket: Socket): void {
		const state: ConnectionState = {
			authed: false,
			role: 'reader',
			parser: new FrameParser(),
			client: { id: randomBytes(6).toString('hex'), send: frame => { socket.write(frame); } },
		};
		this.connections.set(socket, state);
		socket.on('data', (chunk: Buffer) => {
			for (const frame of state.parser.push(chunk)) {
				this.onFrame(socket, state, frame.kind, frame.payload);
			}
		});
		const cleanup = () => this.onConnectionClosed(socket, state);
		socket.on('close', cleanup);
		socket.on('error', cleanup);
	}

	private onFrame(socket: Socket, state: ConnectionState, kind: FrameKind, payload: Buffer): void {
		if (kind === FrameKind.Stdin) {
			if (state.managed) {
				state.managed.session.writeStdin(state.client, payload);
			}
			return;
		}
		if (kind !== FrameKind.Ctl) {
			return; // Stdout only flows from the supervisor to clients.
		}
		let message: ControlMessage;
		try {
			message = decodeCtl(payload);
		} catch {
			this.sendError(socket, 'malformed control frame');
			return;
		}
		this.onControl(socket, state, message);
	}

	private onControl(socket: Socket, state: ConnectionState, message: ControlMessage): void {
		if (!state.authed) {
			if (message.op !== 'hello') {
				this.sendError(socket, 'expected hello');
				socket.destroy();
				return;
			}
			this.onHello(socket, state, message);
			return;
		}

		switch (message.op) {
			case 'list':
				socket.write(encodeCtl({ op: 'sessions', sessions: this.list() }));
				return;
			case 'attach':
				this.attachClient(socket, state, message.sessionId, message.role, message.fromSeq, undefined);
				return;
			case 'turn':
				state.managed?.session.sendTurn(state.client, message.text);
				return;
			case 'answer':
				state.managed?.session.answer(state.client, message.requestId, message.response);
				return;
			case 'detach':
				if (state.managed) {
					if (state.role === 'writer') {
						state.managed.lastDetachAt = Date.now();
					}
					state.managed.session.detach(state.client);
					state.managed = undefined;
				}
				return;
			case 'stop': {
				const target = message.sessionId ? this.sessions.get(message.sessionId) : state.managed;
				target?.session.stop();
				return;
			}
			default:
				this.sendError(socket, `unexpected op: ${message.op}`);
				return;
		}
	}

	private onHello(socket: Socket, state: ConnectionState, hello: HelloMessage): void {
		if (hello.token !== this.options.token) {
			this.sendError(socket, 'bad token');
			socket.destroy();
			return;
		}
		state.authed = true;
		state.hostId = hello.hostId;
		if (hello.sessionId) {
			this.attachClient(socket, state, hello.sessionId, hello.role ?? 'writer', hello.fromSeq ?? 0, this.specFromHello(hello));
		} else {
			socket.write(encodeCtl({ op: 'hello_ok', version: this.version }));
		}
	}

	private attachClient(socket: Socket, state: ConnectionState, sessionId: string, role: ClientRole, fromSeq: number, spec: SpawnSpec | undefined): void {
		let resolved: { managed: ManagedSession; reAttach: boolean };
		try {
			resolved = this.getOrCreateSession(sessionId, spec, state.hostId, role);
		} catch (err) {
			this.sendError(socket, (err as Error).message);
			return;
		}
		state.managed = resolved.managed;
		state.role = role;
		if (role === 'writer') {
			resolved.managed.writerHostId = state.hostId;
		}
		const attached = resolved.managed.session.attach(state.client, role, fromSeq, resolved.reAttach);
		socket.write(encodeCtl(attached));
	}

	private getOrCreateSession(sessionId: string, spec: SpawnSpec | undefined, hostId: string | undefined, role: ClientRole): { managed: ManagedSession; reAttach: boolean } {
		const existing = this.sessions.get(sessionId);
		if (existing && existing.session.live) {
			const noWriter = !existing.session.hasWriter;
			const sameHost = hostId !== undefined && existing.writerHostId === hostId;
			const withinGrace = existing.lastDetachAt !== undefined && (Date.now() - existing.lastDetachAt) <= this.restartGraceMs;
			if (role === 'writer' && noWriter && sameHost && withinGrace && spec) {
				// Same host let this id go and immediately relaunched it → restart.
				existing.session.stop();
				this.sessions.delete(sessionId);
				return { managed: this.spawnNew(sessionId, spec), reAttach: false };
			}
			return { managed: existing, reAttach: true };
		}
		if (existing) {
			this.sessions.delete(sessionId);
		}
		if (!spec) {
			throw new Error(`no live session '${sessionId}' and no spec to spawn`);
		}
		return { managed: this.spawnNew(sessionId, spec), reAttach: false };
	}

	private spawnNew(sessionId: string, spec: SpawnSpec): ManagedSession {
		const session = new Session(sessionId, {
			...(this.options.journalRoot ? { journalDir: join(this.options.journalRoot, 'sessions', sessionId) } : {}),
			...(this.options.eofToTermMs !== undefined ? { eofToTermMs: this.options.eofToTermMs } : {}),
			...(this.options.termToKillMs !== undefined ? { termToKillMs: this.options.termToKillMs } : {}),
			...(this.options.idleGraceMs !== undefined ? { idleGraceMs: this.options.idleGraceMs } : {}),
		});
		session.spawnProcess(spec);
		const managed: ManagedSession = { session };
		this.sessions.set(sessionId, managed);
		session.onExited(() => {
			if (this.sessions.get(sessionId) === managed) {
				this.sessions.delete(sessionId);
			}
		});
		return managed;
	}

	private specFromHello(hello: HelloMessage): SpawnSpec | undefined {
		if (!hello.argv || hello.argv.length === 0) {
			return undefined;
		}
		return {
			command: hello.argv[0],
			args: hello.argv.slice(1),
			...(hello.cwd ? { cwd: hello.cwd } : {}),
			env: this.buildEnv(hello.env),
		};
	}

	private buildEnv(fromHello?: JsonObject): Record<string, string> {
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (typeof value === 'string') {
				env[key] = value;
			}
		}
		if (fromHello) {
			for (const [key, value] of Object.entries(fromHello)) {
				env[key] = typeof value === 'string' ? value : String(value);
			}
		}
		// Marker so the spawned CLI (and any orphan reaper) can tell it was launched by the supervisor.
		// The lock token is deliberately NOT placed in the CLI env.
		env['IMMORTAL_CLAUDE'] = '1';
		return env;
	}

	private onConnectionClosed(socket: Socket, state: ConnectionState): void {
		if (!this.connections.has(socket)) {
			return;
		}
		this.connections.delete(socket);
		if (state.managed) {
			if (state.role === 'writer') {
				state.managed.lastDetachAt = Date.now();
			}
			state.managed.session.detach(state.client);
		}
	}

	private sendError(socket: Socket, errorMessage: string): void {
		socket.write(encodeCtl({ op: 'error', message: errorMessage }));
	}
}
