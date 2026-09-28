// Single-instance lock for the per-user supervisor. The lockfile lives under the
// user's own `~/.immortal-claude/` (so it is keyed by user), is written 0600 with
// `O_EXCL`+rename so two racing starters cannot both create it, and carries just
// enough to find and trust an existing supervisor: pid, socket, token, version,
// startedAt. A returning starter *adopts* a live lock (kill -0) or *creates* a new
// one when the recorded pid is gone.

import { mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, closeSync } from 'fs';
import { randomBytes } from 'crypto';
import { homedir } from 'os';
import { join } from 'path';

/** The contents of `home.lock`. */
export interface LockInfo {
	readonly pid: number;
	readonly socket: string;
	readonly token: string;
	readonly version: number;
	readonly startedAt: string;
}

/** Options for {@link acquireOrAdopt}; every field defaults to a real implementation. */
export interface AcquireOptions {
	/** Directory holding the lock; defaults to the per-user `~/.immortal-claude/`. */
	readonly dir?: string;
	readonly socket?: string;
	readonly version?: number;
	readonly pid?: number;
	readonly token?: string;
	readonly startedAt?: string;
	/** Liveness check for the recorded pid; defaults to `kill -0`. Injectable for tests. */
	readonly isAlive?: (pid: number) => boolean;
}

/** Outcome of {@link acquireOrAdopt}. */
export interface AcquireResult {
	/** `true` when a live existing supervisor was found and adopted; `false` when a new lock was written. */
	readonly adopted: boolean;
	readonly info: LockInfo;
	readonly lockPath: string;
}

/** The per-user directory the supervisor keeps its state in. */
export function homeRemoteDir(): string {
	return join(homedir(), '.immortal-claude');
}

/** The default socket path inside a state directory. */
export function defaultSocketPath(dir: string): string {
	return join(dir, 'home.sock');
}

/** The lockfile path inside a state directory. */
export function lockPathIn(dir: string): string {
	return join(dir, 'home.lock');
}

/** Is `pid` a live process this user can signal? Uses `kill -0` (signal 0). */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but is owned by someone else — still "alive".
		return (err as { code?: string }).code === 'EPERM';
	}
}

/** Read and parse a lockfile, or `undefined` if it is missing or malformed. */
export function readLock(lockPath: string): LockInfo | undefined {
	try {
		const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockInfo>;
		if (typeof parsed.pid === 'number' && typeof parsed.socket === 'string' && typeof parsed.token === 'string') {
			return parsed as LockInfo;
		}
	} catch {
		// Missing or unreadable — treat as no lock.
	}
	return undefined;
}

/**
 * Find a live supervisor and adopt it, or write a fresh lock and become the
 * supervisor. Writing uses a unique temp file opened with `O_EXCL` (mode 0600) then
 * an atomic rename over any stale lock.
 */
export function acquireOrAdopt(options: AcquireOptions = {}): AcquireResult {
	const dir = options.dir ?? homeRemoteDir();
	const lockPath = lockPathIn(dir);
	const isAlive = options.isAlive ?? isProcessAlive;

	mkdirSync(dir, { recursive: true, mode: 0o700 });

	const existing = readLock(lockPath);
	if (existing && isAlive(existing.pid)) {
		return { adopted: true, info: existing, lockPath };
	}

	const info: LockInfo = {
		pid: options.pid ?? process.pid,
		socket: options.socket ?? defaultSocketPath(dir),
		token: options.token ?? randomBytes(16).toString('hex'),
		version: options.version ?? 1,
		startedAt: options.startedAt ?? new Date().toISOString(),
	};

	const tmp = join(dir, `home.lock.${info.pid}.${randomBytes(4).toString('hex')}.tmp`);
	const fd = openSync(tmp, 'wx', 0o600); // wx = O_CREAT | O_EXCL | O_WRONLY
	try {
		writeSync(fd, JSON.stringify(info));
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, lockPath); // atomic replace of any stale lock

	return { adopted: false, info, lockPath };
}

/** Remove a lockfile, but only if it still records our pid (avoid clobbering a successor). */
export function releaseLock(lockPath: string, pid: number = process.pid): void {
	const current = readLock(lockPath);
	if (current && current.pid === pid) {
		try {
			unlinkSync(lockPath);
		} catch {
			// Already gone.
		}
	}
}
