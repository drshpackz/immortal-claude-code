import assert from 'assert';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Journal } from '../journal.js';

suite('home journal', () => {

	test('assigns monotonic seq and replays only events past a cursor', () => {
		const journal = new Journal();
		journal.append(Buffer.from('a'));
		journal.append(Buffer.from('b'));
		journal.append(Buffer.from('c'));
		assert.strictEqual(journal.lastSeq, 3);

		const decode = (fromSeq: number) => journal.replay(fromSeq).map(e => ({ seq: e.seq, data: Buffer.from(e.data, 'base64').toString() }));
		assert.deepStrictEqual(decode(0), [{ seq: 1, data: 'a' }, { seq: 2, data: 'b' }, { seq: 3, data: 'c' }]);
		assert.deepStrictEqual(decode(2), [{ seq: 3, data: 'c' }]);
		assert.deepStrictEqual(decode(3), []);
	});

	test('tracks turn state and persists meta.json that round-trips', () => {
		const dir = mkdtempSync(join(tmpdir(), 'icc-journal-'));
		try {
			const journal = new Journal(dir);
			journal.setDescriptor({ pid: 111, cwd: '/work', agent: 'main' });
			journal.append(Buffer.from('{"type":"system"}\n'));
			journal.noteTurnOpen('{"type":"system","subtype":"init"}');
			assert.strictEqual(journal.meta.turnOpen, true);
			journal.noteTurnClosed();

			assert.strictEqual(existsSync(join(dir, 'journal.ndjson')), true);
			const reloaded = new Journal(dir).loadMeta();
			assert.deepStrictEqual(reloaded, { turnOpen: false, lastSeq: 1, lastInit: '{"type":"system","subtype":"init"}', cwd: '/work', agent: 'main', pid: 111 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
