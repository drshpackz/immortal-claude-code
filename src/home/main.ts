// Entry point for the detached supervisor. `spawnHomeDetached` launches this file
// in its own session (detached + unref) so it outlives the terminal/window that
// started it; `runHome` acquires the single-instance lock and, unless another
// supervisor already owns it, starts serving the control socket.

import { spawn } from 'child_process';
import { openSync } from 'fs';
import { fileURLToPath } from 'url';
import { Home } from './daemon.js';
import { acquireOrAdopt, homeRemoteDir, releaseLock } from './lock.js';

/**
 * Acquire the lock and start the supervisor. Resolves to the running {@link Home}, or
 * `undefined` when a live supervisor already owns the lock (this process should exit).
 */
export async function runHome(options: { dir?: string } = {}): Promise<Home | undefined> {
	const dir = options.dir ?? homeRemoteDir();
	const result = acquireOrAdopt({ dir });
	if (result.adopted) {
		return undefined; // Another supervisor already owns this user's sessions.
	}

	const home = new Home({
		socketPath: result.info.socket,
		token: result.info.token,
		version: result.info.version,
		journalRoot: dir,
	});
	await home.listen();

	const release = () => releaseLock(result.lockPath, result.info.pid);
	process.on('exit', release);
	for (const signal of ['SIGTERM', 'SIGINT'] as const) {
		process.on(signal, () => {
			release();
			process.exit(0);
		});
	}
	return home;
}

/** Launch this supervisor detached (its own session), logging to `home.log` in `dir`. Returns the pid. */
export function spawnHomeDetached(entryPath: string, dir: string = homeRemoteDir()): number {
	const logFd = openSync(`${dir}/home.log`, 'a', 0o600);
	const child = spawn(process.execPath, [entryPath], {
		detached: true,
		stdio: ['ignore', logFd, logFd],
		env: { ...process.env },
	});
	child.unref();
	return child.pid ?? -1;
}

// When executed directly (not imported), run the supervisor.
if (import.meta.url && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	void runHome().then(home => {
		if (!home) {
			process.exit(0);
		}
	});
}
