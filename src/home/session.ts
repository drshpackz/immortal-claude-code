// A single supervisor-owned CLI process. The session owns the child's stdin (write)
// and stdout (read), records stdout into a sequence-numbered journal, tracks turn
// state, and serves any number of attached clients — exactly one of which is the
// writer. While no client is attached it answers *service* control requests
// (hook_callback / mcp_message / elicitation) itself so the CLI does not hang, but
// it never answers a request that needs a human (permission prompts, dialogs):
// those wait until a client returns.

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { AttachedMessage, ClientRole, encodeCtl, encodeStdout, JsonObject, JsonValue, SessionSummary } from './protocol.js';
import { Journal } from './journal.js';
import {
	asControlRequest, encodeControlResponse, encodeUserTurn, isPermissionSubtype, isResult,
	isServiceSubtype, isSystemInit, parseStreamLine, permissionModeOf, serviceAutoResponse,
} from './streamjson.js';

/** Everything needed to launch a CLI. `command` is `argv[0]`; the supervisor runs exactly this. */
export interface SpawnSpec {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly agent?: string;
}

/** A connected client the session can push frames to. */
export interface SessionClient {
	readonly id: string;
	send(frame: Buffer): void;
}

/** A request that arrived while no human could answer it, and is now waiting. */
export interface WaitingPrompt {
	readonly subtype: string;
	readonly request: JsonObject;
}

/** How a session ended. */
export interface ExitInfo {
	readonly code: number | null;
	readonly signal: string | null;
}

/** Tunables for a session; timers default to production values but are overridable in tests. */
export interface SessionOptions {
	/** Directory for `journal.ndjson` / `meta.json`; omit for in-memory only. */
	readonly journalDir?: string;
	/** Delay from stdin EOF to SIGTERM when terminating (default 2000ms). */
	readonly eofToTermMs?: number;
	/** Delay from SIGTERM to SIGKILL when terminating (default 5000ms). */
	readonly termToKillMs?: number;
	/** After the writer leaves and no turn is open, stop the CLI once this elapses (default 30000ms). */
	readonly idleGraceMs?: number;
	/** Injectable spawn (defaults to `child_process.spawn`). */
	readonly spawn?: typeof spawn;
}

export class Session {
	private readonly journal: Journal;
	private readonly spawnFn: typeof spawn;
	private readonly eofToTermMs: number;
	private readonly termToKillMs: number;
	private readonly idleGraceMs: number;

	private child: ChildProcessWithoutNullStreams | undefined;
	private readonly readers = new Set<SessionClient>();
	private writer: SessionClient | null = null;
	private readonly pendingPrompts = new Map<string, WaitingPrompt>();
	private lineBuffer = '';

	private exited = false;
	private exit: ExitInfo | undefined;
	private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
	private resolveExit: ((info: ExitInfo) => void) | undefined;
	private readonly exitPromise: Promise<ExitInfo>;

	private eofTimer: ReturnType<typeof setTimeout> | undefined;
	private termTimer: ReturnType<typeof setTimeout> | undefined;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(readonly sessionId: string, options: SessionOptions = {}) {
		this.journal = new Journal(options.journalDir);
		this.spawnFn = options.spawn ?? spawn;
		this.eofToTermMs = options.eofToTermMs ?? 2000;
		this.termToKillMs = options.termToKillMs ?? 5000;
		this.idleGraceMs = options.idleGraceMs ?? 30000;
		this.exitPromise = new Promise<ExitInfo>(resolve => { this.resolveExit = resolve; });
	}

	/** Launch the CLI detached (its own session/group, like setsid). */
	spawnProcess(spec: SpawnSpec): void {
		const child = this.spawnFn(spec.command, spec.args.slice(), {
			cwd: spec.cwd,
			env: spec.env,
			detached: true,
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		this.child = child;
		this.journal.setDescriptor({ pid: child.pid, cwd: spec.cwd, agent: spec.agent });
		child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
		child.on('exit', (code, signal) => this.onExit(code, signal));
		child.on('error', () => this.onExit(null, null));
	}

	get pid(): number {
		return this.child?.pid ?? -1;
	}

	get live(): boolean {
		return !!this.child && !this.exited;
	}

	get turnOpen(): boolean {
		return this.journal.meta.turnOpen;
	}

	get waitingCount(): number {
		return this.pendingPrompts.size;
	}

	get hasWriter(): boolean {
		return this.writer !== null;
	}

	get exitInfo(): ExitInfo | undefined {
		return this.exit;
	}

	/** The current waiting prompts, keyed by request id. */
	get waitingPrompts(): ReadonlyMap<string, WaitingPrompt> {
		return this.pendingPrompts;
	}

	/** A one-row summary for a `list` response. */
	summary(): SessionSummary {
		return {
			sessionId: this.sessionId,
			pid: this.pid,
			live: this.live,
			turnOpen: this.turnOpen,
			waiting: this.pendingPrompts.size,
			...(this.journal.meta.cwd ? { cwd: this.journal.meta.cwd } : {}),
			...(this.journal.meta.agent ? { agent: this.journal.meta.agent } : {}),
		};
	}

	/** Resolves when the CLI exits. */
	whenExited(): Promise<ExitInfo> {
		return this.exitPromise;
	}

	/** Register a listener for the exit state change. */
	onExited(listener: (info: ExitInfo) => void): void {
		this.exitListeners.push(listener);
	}

	/**
	 * Attach a client. The single writer may send input; a newer writer takes over
	 * and the previous one is demoted to read-only. The journal is replayed from
	 * `fromSeq`, then any waiting prompts are surfaced to a writer.
	 */
	attach(client: SessionClient, role: ClientRole, fromSeq: number, reAttach: boolean): AttachedMessage {
		if (role === 'writer') {
			if (this.writer && this.writer.id !== client.id) {
				this.writer.send(encodeCtl({ op: 'demote', by: client.id }));
			}
			this.writer = client;
		}
		this.readers.add(client);
		this.cancelIdleReap();

		for (const event of this.journal.replay(fromSeq)) {
			client.send(encodeStdout(event.seq, Buffer.from(event.data, 'base64')));
		}

		if (role === 'writer') {
			for (const [requestId, prompt] of this.pendingPrompts) {
				client.send(encodeCtl({ op: 'prompt', requestId, subtype: prompt.subtype, request: prompt.request }));
			}
		}

		return {
			op: 'attached',
			sessionId: this.sessionId,
			pid: this.pid,
			live: reAttach,
			turnOpen: this.turnOpen,
			...(this.journal.meta.permissionMode ? { permissionMode: this.journal.meta.permissionMode } : {}),
		};
	}

	/** Detach a client (socket closed or soft `detach`). The CLI keeps running. */
	detach(client: SessionClient): void {
		this.readers.delete(client);
		if (this.writer && this.writer.id === client.id) {
			this.writer = null;
		}
		this.maybeScheduleIdleReap();
	}

	/** Write raw bytes to the CLI's stdin — accepted only from the current writer. */
	writeStdin(client: SessionClient, data: Buffer): boolean {
		if (this.writer !== client || !this.child || this.exited) {
			return false;
		}
		this.child.stdin.write(data);
		return true;
	}

	/** Send a user turn (plain text) — writer only. */
	sendTurn(client: SessionClient, text: string): boolean {
		return this.writeStdin(client, Buffer.from(encodeUserTurn(text), 'utf8'));
	}

	/** Answer a waiting control request (e.g. a permission prompt) — writer only. */
	answer(client: SessionClient, requestId: string, body: JsonValue): boolean {
		if (this.writer !== client || !this.child || this.exited) {
			return false;
		}
		this.child.stdin.write(encodeControlResponse(requestId, body));
		this.pendingPrompts.delete(requestId);
		return true;
	}

	/** Deliberate Stop / OFF-on-departure: EOF, then SIGTERM after a grace, then SIGKILL. */
	stop(): void {
		if (!this.child || this.exited) {
			return;
		}
		this.cancelIdleReap();
		const child = this.child;
		try {
			child.stdin.end();
		} catch {
			// stdin may already be closed.
		}
		this.eofTimer = setTimeout(() => {
			if (!this.exited) {
				try { child.kill('SIGTERM'); } catch { /* gone */ }
			}
			this.termTimer = setTimeout(() => {
				if (!this.exited) {
					try { child.kill('SIGKILL'); } catch { /* gone */ }
				}
			}, this.termToKillMs);
		}, this.eofToTermMs);
	}

	/** Clear timers; if `notify` the CLI is stopped, otherwise it is left running (supervisor survives the window). */
	close(notify: boolean): void {
		if (notify) {
			this.stop();
		} else {
			this.cancelIdleReap();
		}
	}

	private onStdout(chunk: Buffer): void {
		const event = this.journal.append(chunk);
		const frame = encodeStdout(event.seq, chunk);
		for (const client of this.readers) {
			client.send(frame);
		}
		this.consumeLines(chunk);
	}

	private consumeLines(chunk: Buffer): void {
		this.lineBuffer += chunk.toString('utf8');
		let newlineIndex = this.lineBuffer.indexOf('\n');
		while (newlineIndex !== -1) {
			const line = this.lineBuffer.slice(0, newlineIndex);
			this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
			this.onLine(line);
			newlineIndex = this.lineBuffer.indexOf('\n');
		}
	}

	private onLine(line: string): void {
		const message = parseStreamLine(line);
		if (!message) {
			return;
		}
		if (isSystemInit(message)) {
			this.journal.noteTurnOpen(line);
			const mode = permissionModeOf(message);
			if (mode) {
				this.journal.notePermissionMode(mode);
			}
			return;
		}
		if (isResult(message)) {
			this.journal.noteTurnClosed();
			this.maybeScheduleIdleReap();
			return;
		}
		const request = asControlRequest(message);
		if (!request) {
			return;
		}
		if (isPermissionSubtype(request.subtype)) {
			// Needs a human: record it and never auto-answer.
			this.pendingPrompts.set(request.requestId, { subtype: request.subtype, request: request.request });
			if (this.writer) {
				this.writer.send(encodeCtl({ op: 'prompt', requestId: request.requestId, subtype: request.subtype, request: request.request }));
			}
		} else if (isServiceSubtype(request.subtype) && this.writer === null) {
			// No human attached: keep the CLI alive by answering the service request ourselves.
			const body = serviceAutoResponse(request.subtype);
			if (body !== undefined && this.child && !this.exited) {
				this.child.stdin.write(encodeControlResponse(request.requestId, body));
			}
		}
	}

	private maybeScheduleIdleReap(): void {
		if (this.writer === null && !this.turnOpen && this.live) {
			this.cancelIdleReap();
			this.idleTimer = setTimeout(() => {
				// Re-check at fire time: a turn may have opened or a writer returned since.
				if (this.writer === null && !this.turnOpen && this.live) {
					this.stop();
				}
			}, this.idleGraceMs);
		}
	}

	private cancelIdleReap(): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private onExit(code: number | null, signal: string | null): void {
		if (this.exited) {
			return;
		}
		this.exited = true;
		this.exit = { code, signal };
		clearTimeout(this.eofTimer);
		clearTimeout(this.termTimer);
		clearTimeout(this.idleTimer);
		this.eofTimer = this.termTimer = this.idleTimer = undefined;
		this.journal.noteTurnClosed();
		this.resolveExit?.(this.exit);
		for (const listener of this.exitListeners) {
			listener(this.exit);
		}
	}
}
