# BTW Side Chat

`/btw` opens a floating, ephemeral side-channel chat overlay while the main task is idle or running. It snapshots the active main conversation once on open, runs with `low` reasoning and no tools via `ctx.modelRegistry.streamSimple()`, never writes to the main session JSONL, and discards the thread on close.

Implemented in [`extensions/btw.ts`](../../extensions/btw.ts).

## Usage

- `/btw <question>` — opens the overlay with a fresh snapshot of the main conversation and sends `<question>` immediately.
- `/btw` — opens an empty ephemeral overlay ready for questions and follow-ups.

Closing the overlay discards that BTW thread. Running `/btw` again later opens a new thread with a fresh snapshot of the main conversation.

### Controls inside the overlay

| Key | Action |
|---|---|
| `Enter` | Submit question / follow-up (disabled while streaming so your draft is preserved) |
| `Shift+Enter` | Insert newline |
| `Esc` | Abort in-flight response/summary; when idle, closes immediately (if empty) or opens the inline exit bar |
| `Ctrl+L` | Clear the BTW thread and take a fresh main-conversation snapshot |
| `PgUp` / `PgDn`, `Alt+↑` / `Alt+↓`, mouse wheel | Scroll transcript (`↑` / `↓` also scroll when the editor is empty) |

### Inline exit options (when the thread has messages)

Pressing `Esc` while idle with at least one completed turn shows an inline exit bar inside the overlay (no separate modal):

- **`Esc` / `Enter` / `d`** — discard the side thread and close immediately (so double-`Esc` dismisses fast).
- **`i` / `s`** — summarize the side thread and inject it into the main chat (`followUp` if the main task is running, immediate otherwise), then close.
- **`c` / `Backspace`** — cancel exit and keep chatting.

## How it works

### Context snapshot & prompt-cache reuse

When `/btw` opens (or on `Ctrl+L`), `btw.ts` calls `convertToLlm(ctx.sessionManager.buildSessionProjection().messages)` once and pairs it with `ctx.getSystemPrompt()` plus a short read-only side-channel addendum. Every follow-up in that overlay reuses the exact same base prefix and prior `AssistantMessage` turns for warm prompt-cache hits.

### Ephemeral lifecycle & usage auditing

- No custom entries (`btw-thread-entry` / `btw-thread-reset`) are written to the main session file.
- Every BTW turn and optional summary records token/cost usage via `pi.appendUsage({ kind: "btw", ... })`.
- Switching/forking/reloading sessions (`session_start`), navigating trees (`session_tree`), or shutting down (`session_shutdown`) aborts any active request and closes the overlay cleanly.
