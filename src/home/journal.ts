// Per-session journal: every chunk of CLI stdout gets a monotonic sequence number
// so a returning client can be replayed exactly from where it left off, plus the
// turn state (`meta`) needed to decide whether a session is busy or idle.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

/** One recorded chunk of CLI stdout. */
export interface JournalEvent {
	readonly seq: number;
	readonly ts: number;
	/** The stdout bytes, base64-encoded so the journal is line-delimited JSON. */
	readonly data: string;
}

/** Persisted, at-a-glance state of a session. */
export interface SessionMeta {
	turnOpen: boolean;
	lastSeq: number;
	/** The last `system`/`init` line (raw JSON), replayed after a re-`initialize` if a turn is open. */
	lastInit?: string;
	cwd?: string;
	agent?: string;
	pid?: number;
	permissionMode?: string;
}

/**
 * A sequence-numbered log of a session's stdout with its turn state. In-memory by
 * default; when constructed with a directory it also persists `journal.ndjson`
 * and `meta.json` so the supervisor can recover turn state after a restart.
 */
export class Journal {
	private readonly events: JournalEvent[] = [];
	private _lastSeq = 0;
	readonly meta: SessionMeta = { turnOpen: false, lastSeq: 0 };

	private readonly journalPath?: string;
	private readonly metaPath?: string;

	constructor(dir?: string) {
		if (dir) {
			mkdirSync(dir, { recursive: true });
			this.journalPath = join(dir, 'journal.ndjson');
			this.metaPath = join(dir, 'meta.json');
		}
	}

	/** The highest sequence number recorded so far. */
	get lastSeq(): number {
		return this._lastSeq;
	}

	/** Record a chunk of stdout and return the event (with its new seq). */
	append(data: Buffer): JournalEvent {
		const event: JournalEvent = { seq: ++this._lastSeq, ts: Date.now(), data: data.toString('base64') };
		this.events.push(event);
		this.meta.lastSeq = event.seq;
		if (this.journalPath) {
			appendFileSync(this.journalPath, JSON.stringify(event) + '\n');
		}
		return event;
	}

	/** All events with a sequence number strictly greater than `fromSeq`, in order. */
	replay(fromSeq: number): JournalEvent[] {
		if (fromSeq <= 0) {
			return this.events.slice();
		}
		return this.events.filter(event => event.seq > fromSeq);
	}

	/** Mark a turn as open and remember the `system`/`init` line that opened it. */
	noteTurnOpen(initLine: string): void {
		this.meta.turnOpen = true;
		this.meta.lastInit = initLine;
		this.persistMeta();
	}

	/** Mark the current turn as closed. */
	noteTurnClosed(): void {
		this.meta.turnOpen = false;
		this.persistMeta();
	}

	/** Update the recorded permission mode. */
	notePermissionMode(mode: string): void {
		this.meta.permissionMode = mode;
		this.persistMeta();
	}

	/** Fill in the descriptive fields set once at spawn time. */
	setDescriptor(descriptor: { pid?: number; cwd?: string; agent?: string }): void {
		if (descriptor.pid !== undefined) {
			this.meta.pid = descriptor.pid;
		}
		if (descriptor.cwd !== undefined) {
			this.meta.cwd = descriptor.cwd;
		}
		if (descriptor.agent !== undefined) {
			this.meta.agent = descriptor.agent;
		}
		this.persistMeta();
	}

	/** Load persisted `meta.json` (used to recover turn state after a supervisor restart). */
	loadMeta(): SessionMeta | undefined {
		if (!this.metaPath) {
			return undefined;
		}
		try {
			return JSON.parse(readFileSync(this.metaPath, 'utf8')) as SessionMeta;
		} catch {
			return undefined;
		}
	}

	private persistMeta(): void {
		if (!this.metaPath) {
			return;
		}
		const tmp = this.metaPath + '.tmp';
		writeFileSync(tmp, JSON.stringify(this.meta));
		renameSync(tmp, this.metaPath);
	}
}
