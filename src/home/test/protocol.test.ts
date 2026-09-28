import assert from 'assert';
import {
	ControlMessage, decodeCtl, decodeStdout, encodeCtl, encodeStdin, encodeStdout, FrameKind, FrameParser,
} from '../protocol.js';

suite('home protocol', () => {

	test('control frame round-trips through the parser', () => {
		const message: ControlMessage = { op: 'hello', token: 'abc', hostId: 'win-1', sessionId: 's1', role: 'writer', argv: ['/bin/claude', '-p'], env: { PATH: '/usr/bin', N: '2' }, cwd: '/tmp', fromSeq: 7 };
		const parser = new FrameParser();
		const [frame] = parser.push(encodeCtl(message));
		assert.strictEqual(frame.kind, FrameKind.Ctl);
		assert.deepStrictEqual(decodeCtl(frame.payload), message);
	});

	test('stdout frame carries seq + raw bytes', () => {
		const data = Buffer.from('{"type":"result"}\n', 'utf8');
		const [frame] = new FrameParser().push(encodeStdout(123456789, data));
		assert.strictEqual(frame.kind, FrameKind.Stdout);
		assert.deepStrictEqual(decodeStdout(frame.payload), { seq: 123456789, data });
	});

	test('stdin frame carries raw bytes unchanged', () => {
		const data = Buffer.from([0, 1, 2, 255, 10]);
		const [frame] = new FrameParser().push(encodeStdin(data));
		assert.strictEqual(frame.kind, FrameKind.Stdin);
		assert.deepStrictEqual(frame.payload, data);
	});

	test('parser reassembles a frame split across chunks and splits many frames in one chunk', () => {
		const a = encodeCtl({ op: 'list' });
		const b = encodeStdout(1, Buffer.from('x'));
		const parser = new FrameParser();
		// One frame arriving in two pieces yields nothing until complete.
		assert.deepStrictEqual(parser.push(a.subarray(0, 3)), []);
		const afterRest = parser.push(a.subarray(3));
		assert.strictEqual(afterRest.length, 1);
		assert.deepStrictEqual(decodeCtl(afterRest[0].payload), { op: 'list' });
		// Two whole frames in a single chunk yield both, in order.
		const both = parser.push(Buffer.concat([b, a]));
		assert.deepStrictEqual(both.map(f => f.kind), [FrameKind.Stdout, FrameKind.Ctl]);
	});
});
