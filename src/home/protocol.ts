// Wire protocol for the immortal-claude-code supervisor control socket.
//
// A frame is `uint32 BE length | 1 byte kind | payload`, where `length` counts
// only the `payload` bytes (the kind byte is a fixed part of the header). Three
// frame kinds travel over the same connection so the supervisor can relay a CLI's
// raw stream-json stdin/stdout untouched while carrying JSON control messages on
// the side:
//   - `Ctl`    : one JSON `ControlMessage` per frame (control plane);
//   - `Stdin`  : raw bytes to be written to the CLI's stdin (writer only);
//   - `Stdout` : `uint64 BE seq` followed by raw CLI stdout bytes (to all clients).

/** A JSON value, used for opaque payloads carried over the wire (no `any`). */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

/** A JSON object with string keys. */
export interface JsonObject { readonly [key: string]: JsonValue }

/** The kind byte of a frame. */
export enum FrameKind {
	Ctl = 0,
	Stdin = 1,
	Stdout = 2,
}

/** Role a client takes on a session: the single `writer` may send input; `reader`s only observe. */
export type ClientRole = 'writer' | 'reader';

/** `hello`: first frame a client sends; authenticates and optionally attaches/spawns a session. */
export interface HelloMessage {
	readonly op: 'hello';
	readonly token: string;
	/** Stable id of the client host (e.g. the window instance); used to tell a reconnect from a restart. */
	readonly hostId?: string;
	/** When present, attach to (or spawn) this session id right away. */
	readonly sessionId?: string;
	readonly role?: ClientRole;
	/** `argv[0]` is the command, the rest are its arguments; used to spawn a fresh CLI. */
	readonly argv?: readonly string[];
	readonly env?: JsonObject;
	readonly cwd?: string;
	/** Replay journal events with a sequence number greater than this. */
	readonly fromSeq?: number;
}

/** `hello_ok`: the supervisor accepted the token. */
export interface HelloOkMessage {
	readonly op: 'hello_ok';
	readonly version: number;
}

/** `error`: a request was rejected; the connection may or may not stay open. */
export interface ErrorMessage {
	readonly op: 'error';
	readonly message: string;
}

/** `list`: ask the supervisor to enumerate its sessions. */
export interface ListMessage {
	readonly op: 'list';
}

/** `sessions`: the answer to `list`. */
export interface SessionsMessage {
	readonly op: 'sessions';
	readonly sessions: readonly SessionSummary[];
}

/** `attach`: attach to a known session id after a `list` (or re-attach with a different role). */
export interface AttachMessage {
	readonly op: 'attach';
	readonly sessionId: string;
	readonly role: ClientRole;
	readonly fromSeq: number;
}

/** `attached`: the supervisor confirms which process the client is now attached to. */
export interface AttachedMessage {
	readonly op: 'attached';
	readonly sessionId: string;
	readonly pid: number;
	/** `false` when the CLI was just spawned for this client, `true` on a re-attach. */
	readonly live: boolean;
	readonly turnOpen: boolean;
	readonly permissionMode?: string;
}

/** `spawned`: the supervisor started a detached CLI for a session. */
export interface SpawnedMessage {
	readonly op: 'spawned';
	readonly sessionId: string;
	readonly pid: number;
}

/** `turn`: send a user turn (plain text) to the attached session; writer only. */
export interface TurnMessage {
	readonly op: 'turn';
	readonly text: string;
}

/** `answer`: answer a control request that was waiting for a human (e.g. a permission prompt). */
export interface AnswerMessage {
	readonly op: 'answer';
	readonly requestId: string;
	readonly response: JsonValue;
}

/** `prompt`: the supervisor surfaces a control request that is waiting for a human. */
export interface PromptMessage {
	readonly op: 'prompt';
	readonly requestId: string;
	readonly subtype: string;
	readonly request: JsonObject;
}

/** `demote`: this writer just lost write access because a newer writer took over. */
export interface DemoteMessage {
	readonly op: 'demote';
	readonly by?: string;
}

/** `detach`: a soft goodbye (window reload / SSH drop); the supervisor keeps the CLI running. */
export interface DetachMessage {
	readonly op: 'detach';
}

/** `stop`: a deliberate Stop — terminate the CLI of the given (or attached) session. */
export interface StopMessage {
	readonly op: 'stop';
	readonly sessionId?: string;
}

/** `ack`: a generic acknowledgement naming the op it answers. */
export interface AckMessage {
	readonly op: 'ack';
	readonly of: string;
}

/** Every message that can travel in a `Ctl` frame. */
export type ControlMessage =
	| HelloMessage
	| HelloOkMessage
	| ErrorMessage
	| ListMessage
	| SessionsMessage
	| AttachMessage
	| AttachedMessage
	| SpawnedMessage
	| TurnMessage
	| AnswerMessage
	| PromptMessage
	| DemoteMessage
	| DetachMessage
	| StopMessage
	| AckMessage;

/** One row of a `sessions` listing. */
export interface SessionSummary {
	readonly sessionId: string;
	readonly pid: number;
	readonly live: boolean;
	readonly turnOpen: boolean;
	/** Number of control requests waiting for a human. */
	readonly waiting: number;
	readonly cwd?: string;
	readonly agent?: string;
}

/** A decoded frame. */
export interface Frame {
	readonly kind: FrameKind;
	readonly payload: Buffer;
}

const HEADER_LEN = 5; // uint32 BE length + 1 byte kind
const SEQ_LEN = 8;    // uint64 BE seq prefix on Stdout payloads

/** Encode a raw frame from its kind and payload. */
export function encodeFrame(kind: FrameKind, payload: Buffer): Buffer {
	const out = Buffer.allocUnsafe(HEADER_LEN + payload.length);
	out.writeUInt32BE(payload.length, 0);
	out.writeUInt8(kind, 4);
	payload.copy(out, HEADER_LEN);
	return out;
}

/** Encode a control message into a `Ctl` frame. */
export function encodeCtl(message: ControlMessage): Buffer {
	return encodeFrame(FrameKind.Ctl, Buffer.from(JSON.stringify(message), 'utf8'));
}

/** Encode raw bytes into a `Stdin` frame. */
export function encodeStdin(data: Buffer): Buffer {
	return encodeFrame(FrameKind.Stdin, data);
}

/** Encode CLI stdout bytes with their journal sequence number into a `Stdout` frame. */
export function encodeStdout(seq: number, data: Buffer): Buffer {
	const payload = Buffer.allocUnsafe(SEQ_LEN + data.length);
	payload.writeBigUInt64BE(BigInt(seq), 0);
	data.copy(payload, SEQ_LEN);
	return encodeFrame(FrameKind.Stdout, payload);
}

/** Decode a `Ctl` frame payload back into a control message. */
export function decodeCtl(payload: Buffer): ControlMessage {
	return JSON.parse(payload.toString('utf8')) as ControlMessage;
}

/** Decode a `Stdout` frame payload into its sequence number and bytes. */
export function decodeStdout(payload: Buffer): { readonly seq: number; readonly data: Buffer } {
	const seq = Number(payload.readBigUInt64BE(0));
	return { seq, data: Buffer.from(payload.subarray(SEQ_LEN)) };
}

/**
 * Incremental frame parser. Feed it socket chunks with {@link push}; it returns
 * the whole frames that have arrived and buffers any partial tail for next time.
 */
export class FrameParser {
	private buffer: Buffer = Buffer.alloc(0);

	/** Append a chunk and return every complete frame it now contains. */
	push(chunk: Buffer): Frame[] {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		const frames: Frame[] = [];
		while (this.buffer.length >= HEADER_LEN) {
			const length = this.buffer.readUInt32BE(0);
			if (this.buffer.length < HEADER_LEN + length) {
				break;
			}
			const kind = this.buffer.readUInt8(4) as FrameKind;
			const payload = Buffer.from(this.buffer.subarray(HEADER_LEN, HEADER_LEN + length));
			frames.push({ kind, payload });
			this.buffer = this.buffer.subarray(HEADER_LEN + length);
		}
		return frames;
	}
}
