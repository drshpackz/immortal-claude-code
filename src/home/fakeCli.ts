// A tiny stand-in for the Claude Code CLI, spawned as a real child process by the
// session/daemon tests and by `immortal-claude demo`. It speaks just enough of the
// `stream-json` protocol to exercise the supervisor: it opens a turn on each user
// message and, driven by keywords in the message text, either echoes, waits on a
// permission request, or waits on a hook callback. Behaviour is tuned through env vars:
//   FAKE_IGNORE_SIGTERM=1     ignore SIGTERM (forces the SIGKILL escalation step)
//   FAKE_IGNORE_STDIN_END=1   keep running after stdin closes (EOF)
//   FAKE_HOOK_DELAY_MS=<n>    delay before emitting the hook request (default 120)

interface JsonRecord { [key: string]: unknown }

function emit(object: JsonRecord): void {
	process.stdout.write(JSON.stringify(object) + '\n');
}

function emitInit(): void {
	emit({ type: 'system', subtype: 'init', session_id: 'fake', model: 'sonnet', permissionMode: 'default' });
}

function emitAssistant(text: string): void {
	emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

function emitResult(): void {
	emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 });
}

let pending: { readonly id: string; readonly kind: 'perm' | 'hook' } | undefined;
const hookDelayMs = Number(process.env.FAKE_HOOK_DELAY_MS ?? '120');

function textOf(message: JsonRecord): string {
	const body = message['message'];
	if (body && typeof body === 'object') {
		const content = (body as JsonRecord)['content'];
		if (typeof content === 'string') {
			return content;
		}
		if (Array.isArray(content)) {
			return content.map(part => (part && typeof part === 'object' ? String((part as JsonRecord)['text'] ?? '') : '')).join(' ');
		}
	}
	return '';
}

function onUserTurn(text: string): void {
	emitInit();
	if (text.includes('PERM')) {
		pending = { id: 'perm-1', kind: 'perm' };
		emit({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' }, tool_use_id: 'tu-1' } });
	} else if (text.includes('HOOK')) {
		pending = { id: 'hook-1', kind: 'hook' };
		setTimeout(() => emit({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'PreToolUse' } }), hookDelayMs);
	} else {
		emitAssistant(`echo:${text}`);
		emitResult();
	}
}

function onControlResponse(message: JsonRecord): void {
	const response = message['response'];
	if (!response || typeof response !== 'object') {
		return;
	}
	const requestId = (response as JsonRecord)['request_id'];
	if (!pending || requestId !== pending.id) {
		return;
	}
	emitAssistant(pending.kind === 'perm' ? 'tool allowed' : 'hook done');
	emitResult();
	pending = undefined;
}

function handleLine(line: string): void {
	const trimmed = line.trim();
	if (!trimmed) {
		return;
	}
	let message: JsonRecord;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return;
		}
		message = parsed as JsonRecord;
	} catch {
		return;
	}
	if (message['type'] === 'user') {
		onUserTurn(textOf(message));
	} else if (message['type'] === 'control_response') {
		onControlResponse(message);
	}
}

let buffer = '';
process.stdin.on('data', (chunk: Buffer) => {
	buffer += chunk.toString('utf8');
	let newlineIndex = buffer.indexOf('\n');
	while (newlineIndex !== -1) {
		const line = buffer.slice(0, newlineIndex);
		buffer = buffer.slice(newlineIndex + 1);
		handleLine(line);
		newlineIndex = buffer.indexOf('\n');
	}
});
process.stdin.on('end', () => {
	if (process.env.FAKE_IGNORE_STDIN_END !== '1') {
		process.exit(0);
	}
});

if (process.env.FAKE_IGNORE_SIGTERM === '1') {
	process.on('SIGTERM', () => { /* swallow: the supervisor must escalate to SIGKILL */ });
}

// Keep the event loop alive even if stdin is closed and ignored.
setInterval(() => { /* heartbeat */ }, 1000);
