/*
 * Make a Claude Agent SDK session immortal.
 *
 * The Claude Agent SDK lets you override how it launches the underlying `claude`
 * process via the `spawnClaudeCodeProcess` option: return your own ChildProcess-like
 * object and the SDK talks to it instead of spawning `claude` directly. immortal-
 * claude-code's `connectSession` returns exactly such an object, backed by the
 * supervisor — so the CLI outlives the SDK query, the window, or the SSH session.
 *
 * The one constraint: `spawnClaudeCodeProcess` is called synchronously, so we reach
 * the supervisor synchronously here (adopt a running one from its lock, or start it
 * detached and wait a beat). `connectSession` itself is already synchronous.
 *
 * This file is illustrative — it is not compiled by the package build.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
	connectSession, defaultEntryPath, isAlive, readLock, type HomeConnection, type HomeLock, type SpawnOptions,
} from 'immortal-claude-code/client';

/** Synchronously reach the supervisor: adopt a running one, else start it detached and wait. */
function reachHomeSync(entryPath = defaultEntryPath()): HomeLock | undefined {
	const running = readLock();
	if (running && isAlive(running.pid)) {
		return running;
	}
	if (!existsSync(entryPath)) {
		return undefined;
	}
	// Start the supervisor detached; `spawnSync` with a tiny node one-liner keeps this synchronous.
	spawnSync(process.execPath, ['-e', `require('child_process').spawn(process.execPath,[${JSON.stringify(entryPath)}],{detached:true,stdio:'ignore'}).unref()`], { stdio: 'ignore' });
	for (let i = 0; i < 20; i++) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // 50ms synchronous pause
		const started = readLock();
		if (started && isAlive(started.pid)) {
			return started;
		}
	}
	return undefined;
}

/**
 * Pass this as the SDK's `spawnClaudeCodeProcess`. When the supervisor is reachable,
 * every `claude` launch is routed through it (so it survives disconnects); otherwise
 * it returns `undefined`, letting the SDK spawn `claude` its normal way.
 *
 * The session id comes from the `--resume=<id>` the SDK puts in argv (see
 * `sessionIdOf`), so reconnecting to the same conversation re-attaches to the same
 * live process.
 */
export function immortalSpawn(options: SpawnOptions): HomeConnection | undefined {
	const lock = reachHomeSync();
	if (!lock) {
		return undefined; // No supervisor: the SDK launches claude directly.
	}
	return connectSession(lock, options);
}

/*
 * Usage with the Claude Agent SDK (@anthropic-ai/claude-agent-sdk):
 *
 *   import { query } from '@anthropic-ai/claude-agent-sdk';
 *   import { immortalSpawn } from './sdk-spawn-hook.js';
 *
 *   for await (const msg of query({
 *       prompt: 'Refactor this module and run the tests.',
 *       options: {
 *           // Route the CLI through the supervisor. When the SDK query is disposed
 *           // (or your process/window goes away), the CLI keeps running; the next
 *           // query with the same --resume id re-attaches to it.
 *           spawnClaudeCodeProcess: immortalSpawn,
 *       },
 *   })) {
 *       console.log(msg);
 *   }
 *
 * A deliberate stop is a separate call — it is NOT what teardown does:
 *
 *   import { stopRemoteSession } from 'immortal-claude-code/client';
 *   await stopRemoteSession(sessionId);
 */
