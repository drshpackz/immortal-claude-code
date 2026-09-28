import assert from 'assert';
import { existsSync, mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { acquireOrAdopt, lockPathIn, readLock, releaseLock } from '../lock.js';

suite('home lock', () => {
	let dir: string;

	setup(() => {
		dir = mkdtempSync(join(tmpdir(), 'icc-lock-'));
	});

	teardown(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test('creates a fresh 0600 lock, adopts a live one, and re-creates over a dead one', () => {
		// Create: no lock yet → write one, adopted = false.
		const created = acquireOrAdopt({ dir, pid: 4242, token: 'first-token', startedAt: '2026-09-27T00:00:00.000Z', isAlive: () => false });
		assert.strictEqual(created.adopted, false);
		assert.strictEqual(created.info.pid, 4242);
		assert.strictEqual(created.info.token, 'first-token');
		assert.strictEqual(existsSync(lockPathIn(dir)), true);
		assert.strictEqual(statSync(lockPathIn(dir)).mode & 0o777, 0o600);
		assert.deepStrictEqual(readLock(lockPathIn(dir)), created.info);

		// Adopt: lock exists and its pid is alive → return the existing info untouched.
		const adopted = acquireOrAdopt({ dir, pid: 9999, token: 'ignored', isAlive: () => true });
		assert.deepStrictEqual({ adopted: adopted.adopted, info: adopted.info }, { adopted: true, info: created.info });

		// Stale: lock exists but its pid is dead → write a new one, adopted = false, new token.
		const replaced = acquireOrAdopt({ dir, pid: 5555, token: 'second-token', isAlive: () => false });
		assert.deepStrictEqual({ adopted: replaced.adopted, pid: replaced.info.pid, token: replaced.info.token }, { adopted: false, pid: 5555, token: 'second-token' });
	});

	test('release removes the lock only when the recorded pid matches', () => {
		const created = acquireOrAdopt({ dir, pid: 4242, token: 't', isAlive: () => false });
		releaseLock(created.lockPath, 1); // wrong pid → keep it
		assert.strictEqual(existsSync(created.lockPath), true);
		releaseLock(created.lockPath, 4242); // right pid → remove it
		assert.strictEqual(existsSync(created.lockPath), false);
	});
});
