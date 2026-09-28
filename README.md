# immortal-claude-code

**Keep a Claude Code agent alive when you disconnect.**

Start a long task, close your laptop, let the SSH session drop, reload your editor
window — and the agent keeps working. When you come back, you re-attach to the
*same live process*, mid-turn, with nothing lost.

```
$ immortal-claude demo
1. spawning a fake CLI through the supervisor (session demo-…)
   -> answered. pid=62507 live=true
2. DISCONNECT: closing the client socket (like an SSH drop or a window close)
   -> session is STILL live with no client attached. pid=62507
3. RECONNECT: a new client re-attaches to the same session id
   -> the journal replayed the earlier turn to the new client
   -> the reattached client ran a new turn. pid=62507 same-pid-throughout=true
4. STOP: a deliberate stop terminates the session
   -> session present after stop: no

DEMO PASSED: same process survived a disconnect, resumed, then stopped on request.
```

## The problem

The Claude Code CLI (and anything built on the Claude Agent SDK) runs as a child
of whatever launched it — your terminal, your SSH session, your editor's extension
host. When that parent goes away, the child gets an EOF and a signal, and the agent
dies **in the middle of its work**. Reconnecting starts a brand-new session; the
in-flight turn is gone.

That is fine for a chat. It is not fine for an agent you asked to spend twenty
minutes refactoring a module over a flaky SSH link.

## The idea

Put a small, long-lived **supervisor** between the client and the CLI. The
supervisor — not your window — owns the CLI process and its stdin/stdout. Clients
attach to the supervisor over a local unix socket.

```
   your window / SSH / SDK query            the machine that does the work
   ┌───────────────────────────┐           ┌────────────────────────────────────┐
   │ client (comes and goes)   │◀── unix ──▶│  supervisor (long-lived, detached) │
   │ writes stdin, reads stdout│   socket   │    owns ─▶ claude (stream-json)     │
   └───────────────────────────┘           └────────────────────────────────────┘
            ▲  disconnect = DETACH, not kill          the CLI keeps running
            └───────── re-attach to the SAME pid, replay the journal ───────────┘
```

Two rules make it work:

1. **A client going away is a detach, never a stop.** Closing the socket (window
   reload, SSH drop, SDK teardown) leaves the CLI running at the supervisor. Only a
   deliberate `stop` terminates it.
2. **Everything the CLI printed is journaled with a sequence number.** A returning
   client replays from where it left off, then streams live — so you see the whole
   turn, not just what arrived after you reconnected.

While no human is attached, the supervisor keeps the agent moving on its own: it
auto-answers the CLI's *service* control requests (hook callbacks, MCP messages)
with safe no-ops so the turn does not hang. Requests that genuinely need a person —
tool-permission prompts — are **never** auto-answered; they wait for you to return.

## Install

Requires Node 18+ and a unix-socket platform (macOS or Linux).

```bash
git clone https://github.com/drshpackz/immortal-claude-code.git
cd immortal-claude-code
npm install
npm run build
npm run demo      # the proof above — no real claude needed, uses a bundled fake CLI
```

Then, optionally, `npm link` to get the `immortal-claude` command on your PATH.

## Use it

```bash
# 1. start the supervisor (or let `run`/`demo` start it for you)
immortal-claude daemon

# 2. route a stream-json command through the supervisor and relay your terminal's stdio.
#    Ctrl-C DETACHES — the command keeps running.
immortal-claude run --command claude -- -p --input-format stream-json --output-format stream-json --verbose

# 3. see what's alive
immortal-claude list
#   <sessionId>  pid=12345  live=true  turnOpen=true  waiting=0

# 4. re-attach later (same conversation → same live process)
immortal-claude run --command claude -- --resume <sessionId> --input-format stream-json --output-format stream-json

# 5. stop one for good
immortal-claude stop <sessionId>
```

`run` speaks the CLI's raw **stream-json** protocol on both sides — it is the wiring
an editor or the SDK uses, not an interactive TUI. For a human-facing integration,
see the SDK hook below.

## Integrate with the Claude Agent SDK

The SDK lets you override how it launches `claude` via `spawnClaudeCodeProcess`.
`connectSession` returns exactly the ChildProcess-like object it expects — backed by
the supervisor — so every SDK query becomes immortal in a few lines:

```ts
import { query } from '@anthropic-ai/claude-agent-sdk';
import { immortalSpawn } from './immortal-spawn.js'; // your copy of examples/sdk-spawn-hook.ts

for await (const msg of query({
    prompt: 'Refactor this module and run the tests.',
    options: {
        spawnClaudeCodeProcess: immortalSpawn, // route through the supervisor
    },
})) {
    console.log(msg);
}
```

When the query is disposed (or your process/window goes away) the CLI keeps
running; the next query with the same `--resume` id re-attaches to it. A deliberate
stop is a separate call: `await stopRemoteSession(sessionId)`. The full helper —
including the synchronous supervisor-reach the hook needs — is
[`examples/sdk-spawn-hook.ts`](examples/sdk-spawn-hook.ts); it's illustrative
TypeScript (it imports from `immortal-claude-code/client`), so copy it into your own
project and compile it alongside your code rather than expecting a prebuilt file.

## Use it as a library

```ts
import { reachHome, connectSession, listSessions, stopRemoteSession } from 'immortal-claude-code/client';

const lock = await reachHome();               // adopt a running supervisor or start one
const conn = connectSession(lock!, {          // spawn or re-attach a session
    command: 'claude',
    args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    sessionId: 'my-task',
});
conn.stdout.on('data', b => process.stdout.write(b));
conn.stdin.write(/* a stream-json user turn */);
// later, on disconnect:
conn.kill();                                  // DETACH — the CLI lives on
// much later, from anywhere:
await stopRemoteSession('my-task');           // deliberate stop
```

## Design guarantees

- **Single supervisor per user.** A lockfile (`~/.immortal-claude/home.lock`, mode
  0600, written with `O_EXCL`+rename) makes starts idempotent: a second starter
  adopts the live one instead of racing it.
- **Exactly one writer.** Many clients may watch a session; only one may send input.
  A newer writer takes over and the previous one is demoted to read-only — so two
  windows on the same session can't corrupt each other's turn.
- **Restart vs. reconnect.** A writer from the *same* host returning within a short
  grace window means "the window restarted" → the CLI is restarted. From a different
  host, or after the grace, it's a reconnect → re-attach to the running process.
- **Permission prompts wait for a human.** `can_use_tool` / dialog requests are never
  auto-answered; they're recorded and surfaced to the next writer that attaches.
- **Graceful teardown.** A deliberate stop is EOF → SIGTERM (after a grace) →
  SIGKILL, so a well-behaved CLI shuts down cleanly and a stuck one still dies.
- **Idle reaping.** With no writer and no open turn, a session is stopped after a
  grace so forgotten sessions don't accumulate.
- **Crash-recoverable state.** Each session persists `journal.ndjson` and `meta.json`
  so turn state survives a supervisor restart.

## Wire protocol

One framed stream over the control socket:
`uint32 BE length | 1 byte kind | payload`, with three kinds — `Ctl` (a JSON control
message), `Stdin` (raw bytes for the CLI's stdin), and `Stdout` (a `uint64 BE`
sequence number then raw CLI stdout). Control messages: `hello` / `hello_ok`,
`attach` / `attached`, `turn`, `answer` / `prompt`, `list` / `sessions`, `demote`,
`detach`, `stop`, `error`. See [`src/home/protocol.ts`](src/home/protocol.ts).

## Layout

```
src/home/       the supervisor: protocol, stream-json view, journal, session, daemon, lock, entry
src/client/     the client library: reach the supervisor, connect a session, list, stop
src/cli/        the immortal-claude reference CLI (daemon, run, list, stop, demo)
src/home/test/  20 tests (protocol, lock, journal, session, daemon) + a fake stream-json CLI
examples/       the Claude Agent SDK spawnClaudeCodeProcess hook
```

## Honest limitations

- The supervisor owns a CLI in **stream-json** mode (the programmatic mode the SDK
  and editors use), not the interactive terminal UI. `immortal-claude run` relays
  raw stream-json; it is not a drop-in `claude` TUI.
- It is **local and single-user**: a unix socket under your home directory, trusted
  by a per-user token. It does not expose anything over the network itself — put it
  behind your existing SSH, as intended.
- Tested on macOS and Linux (Node 18+). Windows named pipes are not wired up.

## License

MIT © drshpackz. See [LICENSE](LICENSE).

---

*Born from a "Remote" switch in a personal editor — the button that lets an agent
keep working after you close the lid. Extracted here as a standalone, dependency-free
package so anyone can make their Claude Code sessions immortal.*
