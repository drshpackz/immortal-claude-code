// Minimal typed view over the Claude Code CLI's `stream-json` protocol — only the
// lines the supervisor needs to reason about (turn state and control requests).

import { JsonObject, JsonValue } from './protocol.js';

/** Control-request subtypes the supervisor can safely answer itself while no human is attached. */
export const SERVICE_SUBTYPES: readonly string[] = ['hook_callback', 'mcp_message', 'elicitation'];

/** Control-request subtypes that MUST wait for a human — the supervisor never auto-answers these. */
export const PERMISSION_SUBTYPES: readonly string[] = ['can_use_tool', 'request_user_dialog'];

/** A parsed control request emitted by the CLI on stdout. */
export interface ControlRequestLine {
	readonly type: 'control_request';
	readonly requestId: string;
	readonly subtype: string;
	readonly request: JsonObject;
}

/** Parse one stdout line as JSON; returns `undefined` for blank or non-JSON lines. */
export function parseStreamLine(line: string): JsonObject | undefined {
	const trimmed = line.trim();
	if (!trimmed) {
		return undefined;
	}
	try {
		const value: JsonValue = JSON.parse(trimmed);
		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			return value;
		}
	} catch {
		// A partial or non-JSON line — ignore for state tracking.
	}
	return undefined;
}

/** Narrow a parsed line to a well-formed control request, or `undefined`. */
export function asControlRequest(line: JsonObject): ControlRequestLine | undefined {
	if (line['type'] !== 'control_request') {
		return undefined;
	}
	const requestId = line['request_id'];
	const request = line['request'];
	if (typeof requestId !== 'string' || typeof request !== 'object' || request === null || Array.isArray(request)) {
		return undefined;
	}
	const subtype = request['subtype'];
	if (typeof subtype !== 'string') {
		return undefined;
	}
	return { type: 'control_request', requestId, subtype, request };
}

/** Whether a parsed line opens a turn (`system`/`init`); returns the raw object when it does. */
export function isSystemInit(line: JsonObject): boolean {
	return line['type'] === 'system' && line['subtype'] === 'init';
}

/** Whether a parsed line closes a turn (`result`). */
export function isResult(line: JsonObject): boolean {
	return line['type'] === 'result';
}

/** The permission mode carried on a `system`/`init` line, if any. */
export function permissionModeOf(line: JsonObject): string | undefined {
	const mode = line['permissionMode'];
	return typeof mode === 'string' ? mode : undefined;
}

/** Is this a service request the supervisor may answer on its own? */
export function isServiceSubtype(subtype: string): boolean {
	return SERVICE_SUBTYPES.includes(subtype);
}

/** Is this a request that must wait for a human? */
export function isPermissionSubtype(subtype: string): boolean {
	return PERMISSION_SUBTYPES.includes(subtype);
}

/**
 * The body the supervisor replies with for a service request while detached — the
 * safe no-op that keeps the CLI from hanging (and, at return, from failing):
 *   - `hook_callback` → `{}`
 *   - `mcp_message`   → an empty JSON-RPC result
 *   - `elicitation`   → decline
 * Returns `undefined` for anything that must instead wait for a human.
 */
export function serviceAutoResponse(subtype: string): JsonValue | undefined {
	switch (subtype) {
		case 'hook_callback':
			return {};
		case 'mcp_message':
			return { mcp_response: { jsonrpc: '2.0', result: {}, id: 0 } };
		case 'elicitation':
			return { action: 'decline' };
		default:
			return undefined;
	}
}

/** Build a `control_response` stdin line answering the given request id. */
export function encodeControlResponse(requestId: string, body: JsonValue): string {
	return JSON.stringify({
		type: 'control_response',
		response: { subtype: 'success', request_id: requestId, response: body },
	}) + '\n';
}

/** Build a `user` turn stdin line carrying plain text. */
export function encodeUserTurn(text: string): string {
	return JSON.stringify({
		type: 'user',
		session_id: '',
		parent_tool_use_id: null,
		message: { role: 'user', content: text },
	}) + '\n';
}
