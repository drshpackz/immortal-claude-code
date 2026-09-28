// Client side of immortal-claude-code: reach the per-user supervisor (adopting a
// running one or starting it detached), and open a connection that spawns or
// re-attaches a session and relays its stdin/stdout over the control socket.
//
// The two rules that make sessions immortal live here:
//   1. `hello` MUST be the first frame on the wire — every stdin frame written
//      before the socket connects is buffered and flushed only after `hello`.
//   2. A client going away (window reload, SSH drop, teardown) is a DETACH, never a
//      stop: it closes only the local socket. The supervisor keeps the CLI running,
//      so the next client re-attaches to the SAME pid and the in-flight turn
//      survives. A deliberate Stop is a separate call (`stopRemoteSession`).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Writable, Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

/** The bits of `~/.immortal-claude/home.lock` a client needs to reach the supervisor. */
export interface HomeLock {
	readonly pid: number;
	readonly socket: string;
	readonly token: string;
}

/** What to launch through the supervisor (mirrors the Claude Agent SDK spawn options). */
export interface SpawnOptions {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env?: { readonly [key: string]: string | undefined };
	/** When set, attach to this session id; otherwise it is derived from `--resume`, else random. */
	readonly sessionId?: string;
	/** A stable id for this client host, so a reconnect is told apart from a restart. */
	readonly hostId?: string;
	/** Replay journal events after this sequence number (default 0 = the whole session). */
	readonly fromSeq?: number;
}

/** A ChildProcess-like handle whose stdio rides the supervisor's control socket. */
export interface HomeConnection {
	readonly stdin: Writable;
	readonly stdout: Readable;
	readonly killed: boolean;
	readonly exitCode: number | null;
	/** DETACH: close the local socket, leaving the CLI running at the supervisor. */
	kill(signal?: NodeJS.Signals): boolean;
	on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): void;
	once(event: 'exit' | 'error', listener: (...args: unknown[]) => void): void;
	off(event: 'exit' | 'error', listener: (...args: unknown[]) => void): void;
}

/** The per-user state directory (`~/.immortal-claude`). */
export function stateDir(): string {
	return join(homedir(), '.immortal-claude');
}

/** The lockfile path. */
export function lockPath(): string {
	return join(stateDir(), 'home.lock');
}

/** The default built supervisor entry, resolved next to this module (`../home/main.js`). */
export function defaultEntryPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), '..', 'home', 'main.js');
}

/** Read the lockfile, or `undefined` when it is missing or malformed. */
export function readLock(path: string = lockPath()): HomeLock | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<HomeLock>;
		if (typeof parsed.pid === 'number' && typeof parsed.socket === 'string' && typeof parsed.token === 'string') {
			return { pid: parsed.pid, socket: parsed.socket, token: parsed.token };
		}
	} catch {
		// Missing or unreadable — no lock.
	}
	return undefined;
}

/** Is `pid` a live process this user can see? Uses `kill -0`. */
export function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as { code?: string }).code === 'EPERM';
	}
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The reachable supervisor: an already-running one adopted from its lock, or one
 * started from `entryPath` and waited for briefly. Resolves `undefined` only when
 * none is present and none could be started.
 */
export async function reachHome(entryPath: string = defaultEntryPath()): Promise<HomeLock | undefined> {
	const running = readLock();
	if (running && isAlive(running.pid)) {
		return running;
	}
	if (!existsSync(entryPath)) {
		return undefined;
	}
	try {
		const child = spawn(process.execPath, [entryPath], { detached: true, stdio: 'ignore', env: { ...process.env } });
		child.unref();
	} catch {
		return undefined;
	}
	for (let i = 0; i < 20; i++) {
		await delay(50);
		const started = readLock();
		if (started && isAlive(started.pid)) {
			return started;
		}
	}
	return undefined;
}

// --- Wire protocol (mirrors src/home/protocol.ts): uint32 BE length | 1 byte kind | payload. ---
const CTL = 0;
const STDIN = 1;
const STDOUT = 2;

function frame(kind: number, payload: Buffer): Buffer {
	const out = Buffer.allocUnsafe(5 + payload.length);
	out.writeUInt32BE(payload.length, 0);
	out.writeUInt8(kind, 4);
	payload.copy(out, 5);
	return out;
}

function ctlFrame(message: object): Buffer {
	return frame(CTL, Buffer.from(JSON.stringify(message), 'utf8'));
}

/** The session id from a `--resume=<id>` / `--resume <id>` in argv, or a fresh uuid. */
export function sessionIdOf(args: readonly string[]): string {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (typeof arg === 'string') {
			if (arg.startsWith('--resume=')) {
				return arg.slice('--resume='.length);
			}
			if (arg === '--resume' && typeof args[i + 1] === 'string') {
				return args[i + 1];
			}
		}
	}
	return randomUUID();
}

/**
 * Open a connection to the supervisor that spawns (or re-attaches) a session and
 * relays its stdio. Returns a ChildProcess-like handle: write to `stdin`, read
 * `stdout`, and call `kill()` to DETACH (the CLI keeps running at the supervisor).
 */
export function connectSession(lock: HomeLock, options: SpawnOptions): HomeConnection {
	const emitter = new EventEmitter();
	const socket = connect(lock.socket);
	let killed = false;
	let exitCode: number | null = null;
	let signalCode: NodeJS.Signals | null = null;

	// `hello` MUST be the first frame: the supervisor reads it to authenticate and to
	// attach/spawn the session, and drops any STDIN frame that arrives before an
	// attachment exists. `connect` is async and callers write to `stdin` immediately,
	// so gate every frame behind `helloSent`: buffer in write order, flush after hello.
	let helloSent = false;
	const pending: Buffer[] = [];
	const sendFrame = (data: Buffer): void => {
		if (helloSent) {
			socket.write(data);
		} else {
			pending.push(data);
		}
	};

	const stdout = new PassThrough();
	const stdin = new Writable({
		write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
			try {
				sendFrame(frame(STDIN, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)));
				callback();
			} catch (err) {
				callback(err as Error);
			}
		},
	});

	// Incremental frame parser over socket bytes.
	let buffer: Buffer = Buffer.alloc(0);
	const onData = (chunk: Buffer): void => {
		buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
		while (buffer.length >= 5) {
			const length = buffer.readUInt32BE(0);
			if (buffer.length < 5 + length) {
				break;
			}
			const kind = buffer.readUInt8(4);
			const payload = buffer.subarray(5, 5 + length);
			buffer = buffer.subarray(5 + length);
			if (kind === STDOUT) {
				stdout.write(payload.subarray(8)); // drop the 8-byte sequence prefix
			} else if (kind === CTL) {
				try {
					const message = JSON.parse(payload.toString('utf8')) as { op?: string; message?: string };
					if (message.op === 'error') {
						emitter.emit('error', new Error(message.message ?? 'supervisor error'));
					}
				} catch {
					// A control frame this proxy does not read.
				}
			}
		}
	};

	let finished = false;
	const finish = (): void => {
		if (finished) {
			return; // Exit is reported once.
		}
		finished = true;
		if (exitCode === null && !killed) {
			exitCode = 0;
		}
		stdout.end();
		emitter.emit('exit', exitCode, signalCode);
	};

	socket.on('connect', () => {
		socket.write(ctlFrame({
			op: 'hello',
			token: lock.token,
			hostId: options.hostId ?? String(process.pid),
			sessionId: options.sessionId ?? sessionIdOf(options.args),
			role: 'writer',
			argv: [options.command, ...options.args],
			env: options.env,
			...(options.cwd ? { cwd: options.cwd } : {}),
			fromSeq: options.fromSeq ?? 0,
		}));
		helloSent = true;
		for (const data of pending) {
			socket.write(data);
		}
		pending.length = 0;
	});
	socket.on('data', onData);
	socket.on('error', (err: Error) => emitter.emit('error', err));
	socket.on('close', finish);

	// Client going away = DETACH, never stop: close only the local socket. The
	// supervisor treats a disconnect as a detach and keeps the CLI running.
	const detach = (signal: NodeJS.Signals): void => {
		killed = true;
		signalCode = signal;
		try {
			socket.end(); // FIN → the supervisor detaches this client and keeps the CLI running.
		} catch {
			// Socket already gone.
		}
		finish();
	};

	return {
		stdin,
		stdout,
		get killed(): boolean { return killed; },
		get exitCode(): number | null { return exitCode; },
		kill(signal?: NodeJS.Signals): boolean {
			detach(signal ?? 'SIGTERM');
			return true;
		},
		on(event, listener): void { emitter.on(event, listener); },
		once(event, listener): void { emitter.once(event, listener); },
		off(event, listener): void { emitter.off(event, listener); },
	};
}

/**
 * List the supervisor's sessions. Resolves `[]` when the supervisor is unreachable.
 */
export function listSessions(lock: HomeLock): Promise<Array<{ sessionId: string; pid: number; live: boolean; turnOpen: boolean; waiting: number; cwd?: string; agent?: string }>> {
	return new Promise(resolve => {
		const socket = connect(lock.socket);
		let buffer: Buffer = Buffer.alloc(0);
		let settled = false;
		const settle = (value: never[] | Array<{ sessionId: string; pid: number; live: boolean; turnOpen: boolean; waiting: number }>): void => {
			if (settled) {
				return;
			}
			settled = true;
			try { socket.destroy(); } catch { /* gone */ }
			resolve(value);
		};
		socket.on('connect', () => {
			socket.write(ctlFrame({ op: 'hello', token: lock.token, hostId: String(process.pid), role: 'reader', fromSeq: 0 }));
			socket.write(ctlFrame({ op: 'list' }));
		});
		socket.on('data', (chunk: Buffer) => {
			buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
			while (buffer.length >= 5) {
				const length = buffer.readUInt32BE(0);
				if (buffer.length < 5 + length) {
					break;
				}
				const kind = buffer.readUInt8(4);
				const payload = buffer.subarray(5, 5 + length);
				buffer = buffer.subarray(5 + length);
				if (kind === CTL) {
					try {
						const message = JSON.parse(payload.toString('utf8')) as { op?: string; sessions?: never[] };
						if (message.op === 'sessions' && Array.isArray(message.sessions)) {
							settle(message.sessions);
							return;
						}
					} catch {
						// Ignore.
					}
				}
			}
		});
		socket.on('error', () => settle([]));
	});
}

/**
 * The deliberate-Stop path — OFF the detach path. Connect, authenticate, and send
 * `op:stop` for `sessionId`; the supervisor terminates that CLI (EOF → SIGTERM →
 * SIGKILL). Resolves `true` when the stop frame was sent, `false` when unreachable.
 */
export function stopRemoteSession(sessionId: string, lock: HomeLock | undefined = readLock()): Promise<boolean> {
	if (!lock) {
		return Promise.resolve(false);
	}
	const reachable = lock;
	return new Promise<boolean>(resolve => {
		const socket = connect(reachable.socket);
		let settled = false;
		const settle = (ok: boolean): void => {
			if (settled) {
				return;
			}
			settled = true;
			resolve(ok);
		};
		socket.on('connect', () => {
			socket.write(ctlFrame({ op: 'hello', token: reachable.token, hostId: String(process.pid), role: 'reader', fromSeq: 0 }));
			socket.write(ctlFrame({ op: 'stop', sessionId }));
			try {
				socket.end(); // Flush both frames, then FIN.
			} catch {
				// Socket already gone.
			}
			settle(true);
		});
		socket.on('error', () => settle(false));
	});
}
