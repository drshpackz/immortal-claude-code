#!/usr/bin/env node
// The `immortal-claude` reference CLI. It is a thin, honest wrapper over the
// supervisor + client library:
//   immortal-claude daemon            run the supervisor in the foreground
//   immortal-claude list              list live sessions (pid, turn, waiting)
//   immortal-claude stop <sessionId>  stop one session (EOF → SIGTERM → SIGKILL)
//   immortal-claude run --command <c> [--cwd <d>] [-- <args...>]
//                                     route a stream-json command through the
//                                     supervisor and relay this terminal's stdio;
//                                     Ctrl-C DETACHES (the command keeps running)
//   immortal-claude demo              a self-contained proof using a fake CLI:
//                                     spawn → disconnect → reattach same pid →
//                                     continue → stop

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHome } from '../home/main.js';
import { encodeUserTurn } from '../home/streamjson.js';
import {
	connectSession, listSessions, reachHome, readLock, sessionIdOf, stopRemoteSession,
} from '../client/homeClient.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(HERE, '..', 'home', 'fakeCli.js');

function delay(ms: number): Promise<void> {
	return new Promise(r => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			return false;
		}
		await delay(20);
	}
	return true;
}

/** `daemon`: acquire the lock and serve until killed (or exit if one already runs). */
async function cmdDaemon(): Promise<void> {
	const home = await runHome();
	if (!home) {
		console.log('a supervisor is already running; nothing to do');
		return;
	}
	console.log(`supervisor listening on ${home.socketPath}`);
	console.log('leave this running; Ctrl-C stops the supervisor (routed CLIs are left as configured)');
	await new Promise<void>(() => { /* run until signalled */ });
}

/** `list`: print the supervisor's sessions. */
async function cmdList(): Promise<void> {
	const lock = readLock();
	if (!lock) {
		console.log('no supervisor running');
		return;
	}
	const sessions = await listSessions(lock);
	if (sessions.length === 0) {
		console.log('no sessions');
		return;
	}
	for (const s of sessions) {
		console.log(`${s.sessionId}  pid=${s.pid}  live=${s.live}  turnOpen=${s.turnOpen}  waiting=${s.waiting}${s.cwd ? `  cwd=${s.cwd}` : ''}`);
	}
}

/** `stop <sessionId>`: terminate one session. */
async function cmdStop(sessionId: string | undefined): Promise<void> {
	if (!sessionId) {
		console.error('usage: immortal-claude stop <sessionId>');
		process.exitCode = 2;
		return;
	}
	const ok = await stopRemoteSession(sessionId);
	console.log(ok ? `stop sent to ${sessionId}` : 'no supervisor running');
}

/** Parse `run` flags: --command <c>, --cwd <d>, and everything after `--`. */
function parseRun(argv: string[]): { command?: string; cwd?: string; args: string[] } {
	let command: string | undefined;
	let cwd: string | undefined;
	const args: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--command') {
			command = argv[++i];
		} else if (a === '--cwd') {
			cwd = argv[++i];
		} else if (a === '--') {
			args.push(...argv.slice(i + 1));
			break;
		} else {
			args.push(a);
		}
	}
	return { command, cwd, args };
}

/**
 * `run`: route a stream-json command through the supervisor and relay this
 * terminal's raw stdin/stdout. Ctrl-C detaches (the command keeps running), and the
 * session id is printed so you can re-attach later by passing `--resume <id>` in the
 * command's args.
 */
async function cmdRun(argv: string[]): Promise<void> {
	const { command, cwd, args } = parseRun(argv);
	if (!command) {
		console.error('usage: immortal-claude run --command <cmd> [--cwd <dir>] [-- <args...>]');
		process.exitCode = 2;
		return;
	}
	const lock = await reachHome();
	if (!lock) {
		console.error('could not reach or start the supervisor (build first: npm run build)');
		process.exitCode = 1;
		return;
	}
	const sessionId = sessionIdOf(args);
	const conn = connectSession(lock, { command, args, ...(cwd ? { cwd: resolve(cwd) } : {}), sessionId });
	process.stderr.write(`session ${sessionId} — Ctrl-C detaches (the command keeps running at the supervisor)\n`);

	conn.stdout.on('data', (chunk: Buffer) => process.stdout.write(chunk));
	process.stdin.on('data', (chunk: Buffer) => conn.stdin.write(chunk));
	conn.on('error', (...a: unknown[]) => process.stderr.write(`error: ${String(a[0])}\n`));

	const detachAndExit = (): void => {
		conn.kill('SIGTERM'); // DETACH: leaves the command running at the supervisor
		process.stderr.write(`\ndetached — re-attach with: immortal-claude run --command ${command} -- --resume ${sessionId}\n`);
		process.exit(0);
	};
	process.on('SIGINT', detachAndExit);

	await new Promise<void>(resolve => conn.on('exit', () => resolve()));
}

/** `demo`: prove immortality end-to-end with a fake stream-json CLI (no real claude needed). */
async function cmdDemo(): Promise<void> {
	const lock = await reachHome();
	if (!lock) {
		console.error('could not reach or start the supervisor (build first: npm run build)');
		process.exitCode = 1;
		return;
	}
	const sessionId = `demo-${Date.now()}`;
	const log = (msg: string): void => console.log(msg);

	log(`1. spawning a fake CLI through the supervisor (session ${sessionId})`);
	let out1 = '';
	const conn1 = connectSession(lock, { command: process.execPath, args: [FAKE_CLI], sessionId, hostId: 'client-1' });
	conn1.stdout.on('data', (c: Buffer) => { out1 += c.toString('utf8'); });
	await delay(150);
	conn1.stdin.write(encodeUserTurn('ECHO one'));
	if (!await waitFor(() => out1.includes('echo:ECHO one'))) {
		throw new Error('CLI did not answer the first turn');
	}
	const before = (await listSessions(lock)).find(s => s.sessionId === sessionId);
	log(`   -> answered. pid=${before?.pid} live=${before?.live}`);

	log('2. DISCONNECT: closing the client socket (like an SSH drop or a window close)');
	conn1.kill('SIGTERM');
	await delay(300);
	const during = (await listSessions(lock)).find(s => s.sessionId === sessionId);
	if (!during || !during.live) {
		throw new Error('session did not survive the disconnect');
	}
	log(`   -> session is STILL live with no client attached. pid=${during.pid}`);

	log('3. RECONNECT: a new client re-attaches to the same session id');
	let out2 = '';
	const conn2 = connectSession(lock, { command: process.execPath, args: [FAKE_CLI], sessionId, hostId: 'client-2', fromSeq: 0 });
	conn2.stdout.on('data', (c: Buffer) => { out2 += c.toString('utf8'); });
	if (!await waitFor(() => out2.includes('echo:ECHO one'))) {
		throw new Error('journal was not replayed on reconnect');
	}
	log('   -> the journal replayed the earlier turn to the new client');
	conn2.stdin.write(encodeUserTurn('ECHO two'));
	if (!await waitFor(() => out2.includes('echo:ECHO two'))) {
		throw new Error('the reattached session did not continue');
	}
	const after = (await listSessions(lock)).find(s => s.sessionId === sessionId);
	const samePid = before?.pid === during.pid && during.pid === after?.pid;
	log(`   -> the reattached client ran a new turn. pid=${after?.pid} same-pid-throughout=${samePid}`);

	log('4. STOP: a deliberate stop terminates the session');
	conn2.kill('SIGTERM');
	await stopRemoteSession(sessionId, lock);
	await delay(600);
	const gone = (await listSessions(lock)).find(s => s.sessionId === sessionId);
	log(`   -> session present after stop: ${gone ? 'yes' : 'no'}`);

	log('');
	log(samePid && !gone ? 'DEMO PASSED: same process survived a disconnect, resumed, then stopped on request.' : 'DEMO INCOMPLETE: see the lines above.');
	if (!samePid || gone) {
		process.exitCode = 1;
	}
}

async function main(): Promise<void> {
	const [command, ...rest] = process.argv.slice(2);
	switch (command) {
		case 'daemon':
			await cmdDaemon();
			return;
		case 'list':
			await cmdList();
			return;
		case 'stop':
			await cmdStop(rest[0]);
			return;
		case 'run':
			await cmdRun(rest);
			return;
		case 'demo':
			await cmdDemo();
			return;
		default:
			console.log('immortal-claude <daemon|list|stop|run|demo>');
			console.log('  daemon                       run the supervisor in the foreground');
			console.log('  list                         list live sessions');
			console.log('  stop <sessionId>             stop one session');
			console.log('  run --command <c> [-- args]  route a stream-json command through the supervisor');
			console.log('  demo                         self-contained proof of survival + reattach');
			if (command) {
				process.exitCode = 2;
			}
	}
}

void main();
