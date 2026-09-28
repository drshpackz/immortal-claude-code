import assert from 'assert';
import { fileURLToPath } from 'url';
import { ControlMessage, decodeCtl, decodeStdout, FrameKind, FrameParser } from '../protocol.js';
import { Session, SessionClient, SessionOptions } from '../session.js';

const FAKE_CLI = fileURLToPath(new URL('../fakeCli.js', import.meta.url));

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error('waitFor timed out');
		}
		await delay(15);
	}
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === 'string') {
			env[key] = value;
		}
	}
	return { ...env, ...extra };
}

/** A capturing client: decodes the frames the session pushes to it. */
interface CapturingClient extends SessionClient {
	readonly ctl: ControlMessage[];
	stdoutText(): string;
}

function makeClient(id: string): CapturingClient {
	const parser = new FrameParser();
	const ctl: ControlMessage[] = [];
	let stdout = '';
	return {
		id,
		ctl,
		stdoutText: () => stdout,
		send(frame: Buffer): void {
			for (const parsed of parser.push(frame)) {
				if (parsed.kind === FrameKind.Ctl) {
					ctl.push(decodeCtl(parsed.payload));
				} else if (parsed.kind === FrameKind.Stdout) {
					stdout += decodeStdout(parsed.payload).data.toString('utf8');
				}
			}
		},
	};
}

suite('home session (fake CLI)', () => {
	const spawned: Session[] = [];

	function newSession(options: SessionOptions, env: Record<string, string> = baseEnv()): Session {
		const session = new Session('s-' + spawned.length, options);
		session.spawnProcess({ command: process.execPath, args: [FAKE_CLI], env });
		spawned.push(session);
		return session;
	}

	teardown(() => {
		for (const session of spawned) {
			if (session.pid > 0) {
				try { process.kill(session.pid, 'SIGKILL'); } catch { /* already gone */ }
			}
		}
		spawned.length = 0;
	});

	test('runs a turn and streams stdout to the writer', async function () {
		this.timeout(10000);
		const session = newSession({ idleGraceMs: 60000 });
		const writer = makeClient('w');
		session.attach(writer, 'writer', 0, false);
		assert.ok(session.sendTurn(writer, 'ECHO hi'));
		await waitFor(() => !session.turnOpen && writer.stdoutText().includes('echo:ECHO hi'));
		assert.ok(writer.stdoutText().includes('"subtype":"init"'));
		assert.ok(writer.stdoutText().includes('"type":"result"'));
	});

	test('permission requests wait for a human and are answered on return', async function () {
		this.timeout(10000);
		const session = newSession({ idleGraceMs: 60000 });
		const first = makeClient('w1');
		session.attach(first, 'writer', 0, false);
		assert.ok(session.sendTurn(first, 'PERM please'));
		await waitFor(() => session.waitingCount === 1);

		// The human leaves: the prompt must NOT be auto-answered.
		session.detach(first);
		await delay(250);
		assert.deepStrictEqual({ turnOpen: session.turnOpen, waiting: session.waitingCount }, { turnOpen: true, waiting: 1 });

		// The human returns and answers.
		const second = makeClient('w2');
		session.attach(second, 'writer', 0, true);
		assert.ok(second.ctl.some(m => m.op === 'prompt' && m.requestId === 'perm-1'));
		assert.ok(session.answer(second, 'perm-1', { behavior: 'allow', updatedInput: { command: 'echo hi' }, toolUseID: 'tu-1' }));
		await waitFor(() => !session.turnOpen && session.waitingCount === 0);
	});

	test('answers service requests itself while no writer is attached (keep-alive)', async function () {
		this.timeout(10000);
		const session = newSession({ idleGraceMs: 60000 }, baseEnv({ FAKE_HOOK_DELAY_MS: '120' }));
		const observer = makeClient('r');
		const writer = makeClient('w');
		session.attach(observer, 'reader', 0, false);
		session.attach(writer, 'writer', 0, false);
		assert.ok(session.sendTurn(writer, 'HOOK go'));
		// Writer leaves before the hook callback is emitted; the supervisor must answer it.
		session.detach(writer);
		await waitFor(() => observer.stdoutText().includes('hook done') && !session.turnOpen);
	});

	test('stop terminates with SIGTERM after EOF', async function () {
		this.timeout(10000);
		const session = newSession({ eofToTermMs: 80, termToKillMs: 5000 }, baseEnv({ FAKE_IGNORE_STDIN_END: '1' }));
		session.attach(makeClient('w'), 'writer', 0, false);
		session.stop();
		assert.strictEqual((await session.whenExited()).signal, 'SIGTERM');
	});

	test('stop escalates to SIGKILL when SIGTERM is ignored', async function () {
		this.timeout(10000);
		const session = newSession({ eofToTermMs: 60, termToKillMs: 80 }, baseEnv({ FAKE_IGNORE_STDIN_END: '1', FAKE_IGNORE_SIGTERM: '1' }));
		session.attach(makeClient('w'), 'writer', 0, false);
		session.stop();
		assert.strictEqual((await session.whenExited()).signal, 'SIGKILL');
	});

	test('reaps an idle, writer-less session after the grace', async function () {
		this.timeout(10000);
		const session = newSession({ idleGraceMs: 80, eofToTermMs: 40, termToKillMs: 2000 });
		const writer = makeClient('w');
		session.attach(writer, 'writer', 0, false);
		assert.ok(session.sendTurn(writer, 'ECHO done'));
		await waitFor(() => !session.turnOpen);
		session.detach(writer); // no writer + no open turn → reaped after the grace
		await session.whenExited();
		assert.strictEqual(session.live, false);
	});

	test('one writer at a time; a newer writer takes over and demotes the old', async function () {
		this.timeout(10000);
		const session = newSession({ idleGraceMs: 60000 });
		const first = makeClient('w1');
		const second = makeClient('w2');
		session.attach(first, 'writer', 0, false);
		session.attach(second, 'writer', 0, true);
		assert.ok(first.ctl.some(m => m.op === 'demote' && m.by === 'w2'));
		assert.strictEqual(session.sendTurn(first, 'ECHO from-old'), false); // demoted: input refused
		assert.ok(session.sendTurn(second, 'ECHO from-new'));
		await waitFor(() => second.stdoutText().includes('echo:ECHO from-new'));
	});
});
