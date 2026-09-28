import assert from 'assert';
import { connect, Socket } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
	AttachedMessage, ControlMessage, decodeCtl, decodeStdout, encodeCtl, encodeStdin, FrameKind, FrameParser, SessionsMessage,
} from '../protocol.js';
import { Home } from '../daemon.js';

const FAKE_CLI = fileURLToPath(new URL('../fakeCli.js', import.meta.url));

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

/** A socket client for driving the supervisor in tests. */
class TestClient {
	private readonly socket: Socket;
	private readonly parser = new FrameParser();
	readonly ctl: ControlMessage[] = [];
	readonly stdout: { seq: number; text: string }[] = [];

	private constructor(socket: Socket) {
		this.socket = socket;
		socket.on('data', (chunk: Buffer) => {
			for (const frame of this.parser.push(chunk)) {
				if (frame.kind === FrameKind.Ctl) {
					this.ctl.push(decodeCtl(frame.payload));
				} else if (frame.kind === FrameKind.Stdout) {
					const { seq, data } = decodeStdout(frame.payload);
					this.stdout.push({ seq, text: data.toString('utf8') });
				}
			}
		});
	}

	static open(path: string): Promise<TestClient> {
		return new Promise((resolve, reject) => {
			const socket = connect(path);
			socket.once('error', reject);
			socket.once('connect', () => resolve(new TestClient(socket)));
		});
	}

	send(message: ControlMessage): void {
		this.socket.write(encodeCtl(message));
	}

	sendStdin(data: Buffer): void {
		this.socket.write(encodeStdin(data));
	}

	stdoutText(): string {
		return this.stdout.map(entry => entry.text).join('');
	}

	async waitCtl(predicate: (m: ControlMessage) => boolean, timeoutMs = 8000): Promise<ControlMessage> {
		const start = Date.now();
		for (; ;) {
			const found = this.ctl.find(predicate);
			if (found) {
				return found;
			}
			if (Date.now() - start > timeoutMs) {
				throw new Error('waitCtl timed out');
			}
			await delay(15);
		}
	}

	async waitStdout(needle: string, timeoutMs = 8000): Promise<void> {
		const start = Date.now();
		while (!this.stdoutText().includes(needle)) {
			if (Date.now() - start > timeoutMs) {
				throw new Error(`waitStdout timed out for ${needle}`);
			}
			await delay(15);
		}
	}

	close(): void {
		this.socket.destroy();
	}
}

suite('home daemon (socket)', () => {
	let home: Home;
	let dir: string;
	let socketPath: string;
	const token = 'test-token';

	setup(async () => {
		dir = mkdtempSync('/tmp/icc-'); // short base so the socket path stays under the macOS limit
		socketPath = join(dir, 'h.sock');
		home = new Home({ socketPath, token, eofToTermMs: 50, termToKillMs: 50, idleGraceMs: 60000, restartGraceMs: 5000 });
		await home.listen();
	});

	teardown(async () => {
		await home.close(true);
		rmSync(dir, { recursive: true, force: true });
	});

	function helloSpawn(sessionId: string, hostId: string): ControlMessage {
		return { op: 'hello', token, hostId, sessionId, role: 'writer', fromSeq: 0, argv: [process.execPath, FAKE_CLI], env: {} };
	}

	test('authenticates, spawns a CLI, runs a turn, and lists the session', async () => {
		const client = await TestClient.open(socketPath);
		client.send(helloSpawn('A', 'win-1'));
		const attached = await client.waitCtl(m => m.op === 'attached') as AttachedMessage;
		assert.deepStrictEqual({ live: attached.live, sessionId: attached.sessionId, hasPid: attached.pid > 0 }, { live: false, sessionId: 'A', hasPid: true });

		client.send({ op: 'turn', text: 'ECHO socket' });
		await client.waitStdout('echo:ECHO socket');
		await client.waitStdout('"type":"result"');

		client.send({ op: 'list' });
		const sessions = await client.waitCtl(m => m.op === 'sessions') as SessionsMessage;
		assert.deepStrictEqual(sessions.sessions.map(s => ({ id: s.sessionId, live: s.live })), [{ id: 'A', live: true }]);
		client.close();
	});

	test('a returning client is replayed only events past its cursor', async () => {
		const first = await TestClient.open(socketPath);
		first.send(helloSpawn('B', 'win-1'));
		await first.waitCtl(m => m.op === 'attached');
		first.send({ op: 'turn', text: 'ECHO one' });
		await first.waitStdout('"type":"result"');
		const maxSeq = Math.max(...first.stdout.map(entry => entry.seq));
		first.close();

		// Re-attach from the last seq: no old events, only anything newer.
		const resumed = await TestClient.open(socketPath);
		resumed.send({ op: 'hello', token, hostId: 'win-2', sessionId: 'B', role: 'reader', fromSeq: maxSeq });
		await resumed.waitCtl(m => m.op === 'attached');
		await delay(150);
		assert.deepStrictEqual(resumed.stdout.filter(entry => entry.seq <= maxSeq), []);

		// A fresh cursor (0) replays the whole turn.
		const full = await TestClient.open(socketPath);
		full.send({ op: 'hello', token, hostId: 'win-3', sessionId: 'B', role: 'reader', fromSeq: 0 });
		await full.waitCtl(m => m.op === 'attached');
		await full.waitStdout('echo:ECHO one');
		resumed.close();
		full.close();
	});

	test('rejects a bad token', async () => {
		const client = await TestClient.open(socketPath);
		client.send({ op: 'hello', token: 'wrong', role: 'writer' });
		const error = await client.waitCtl(m => m.op === 'error');
		assert.deepStrictEqual(error, { op: 'error', message: 'bad token' });
		client.close();
	});

	test('a newer writer takes over the socket and demotes the old one', async () => {
		const first = await TestClient.open(socketPath);
		first.send(helloSpawn('C', 'win-1'));
		await first.waitCtl(m => m.op === 'attached');

		const second = await TestClient.open(socketPath);
		second.send({ op: 'hello', token, hostId: 'win-2', sessionId: 'C', role: 'writer', fromSeq: 0 });
		const attached = await second.waitCtl(m => m.op === 'attached') as AttachedMessage;
		assert.strictEqual(attached.live, true); // re-attached to the running CLI
		await first.waitCtl(m => m.op === 'demote');

		// The demoted client's stdin is ignored; the new writer's turn runs.
		first.sendStdin(Buffer.from('{"type":"user","message":{"content":"ECHO old"}}\n'));
		second.send({ op: 'turn', text: 'ECHO new' });
		await second.waitStdout('echo:ECHO new');
		assert.ok(!second.stdoutText().includes('echo:ECHO old'));
		first.close();
		second.close();
	});

	test('the same host relaunching a released session restarts the CLI', async () => {
		const first = await TestClient.open(socketPath);
		first.send(helloSpawn('D', 'win-1'));
		const firstAttached = await first.waitCtl(m => m.op === 'attached') as AttachedMessage;
		const firstPid = firstAttached.pid;
		first.close(); // writer of win-1 lets the session go
		await delay(100);

		const again = await TestClient.open(socketPath);
		again.send(helloSpawn('D', 'win-1')); // same host, within grace, with a spec → restart
		const restarted = await again.waitCtl(m => m.op === 'attached') as AttachedMessage;
		assert.deepStrictEqual({ live: restarted.live, differentPid: restarted.pid !== firstPid, hasPid: restarted.pid > 0 }, { live: false, differentPid: true, hasPid: true });
		again.close();
	});
});
