# External model policy

Enforces the configured model policy for Pi processes started by other tools (`--print`, `--mode json`, `--mode rpc`), rejecting unauthorized `--model` values — and wrong thinking levels on the default model — before the first prompt.

Implemented in [`extensions/external-model-policy.ts`](../../extensions/external-model-policy.ts).

## When it applies

- Non-interactive modes only (`print`, `json`, `rpc`). Interactive TUI sessions are exempt, so the `/model` picker, model cycling, and `/thinking` behave exactly as Pi ships.
- At `session_start` with reason `startup`, and only when the command line actually passes `--model` and/or `--thinking` (before any `--` terminator). Invocations that inherit the model (global default, scoped fallback, restored session) are left alone, as are later session replacements (`/new`, `/resume`, `/fork`, reload).
- `pi --list-models` is unaffected: it exits before any session starts and lists every available model.

Rejection writes one line to stderr and exits `1` (Pi's print/JSON modes bind no extension shutdown handler, so the extension exits directly).

## Allowed models

Pi has no setting that restricts `--model` (`enabledModels`/`--models` only scope startup fallback and cycling). The allowed set is the union of models already configured elsewhere — no new settings fields:

- the saved default: `defaultProvider`/`defaultModel`;
- scoped models: the session's `scopedModels` (from `enabledModels`);
- subagent models: `subagent.models` keys (non-`null` entries) plus `subagent.defaultModel` from the `pi-subagent` policy.

Each source contributes only its explicit entries. Both scoping and the subagent policy are default-open in their own subsystems (empty scope = all models; absent `subagent.models` = any model); here an empty source contributes nothing, so the union stays closed. If every source is empty, the check is dormant.

Caller-supplied `--models` patterns are ignored for the scoped contribution, so a tool cannot widen its own allowlist with `pi --models 'evil/*' --model evil/x`.

Example — with `defaultModel: meta/muse-ember-1.1` and no other sources configured, only `meta/muse-ember-1.1` is allowed; adding a model to `enabledModels` or to the subagent policy allows it everywhere.

## Thinking level: default model only

Reduced scope, reusing existing settings only:

- Applies when the resolved model **is** the saved default (`defaultProvider`/`defaultModel`) and `defaultThinkingLevel` is set in settings.
- The effective thinking level (`--thinking`, `--model <id>:<level>`, scoped pins, per-model and global defaults — already resolved and clamped by Pi) must equal `defaultThinkingLevel` clamped to the levels the model supports: nearest supported level at-or-above the configured level, else nearest below (Pi's clamping semantics). A model without `max` is therefore held to its highest supported level instead of being rejected outright.
- Every other allowed model's thinking level is unrestricted. The pin is dormant when `defaultThinkingLevel` is unset or not a valid level.

Example: with `defaultModel: meta/muse-ember-1.1` and `defaultThinkingLevel: max`, tool-spawned calls such as `pi -p --model meta/muse-ember-1.1:low …` or `pi -p --thinking low …` are rejected, while interactive use of `/thinking` is untouched.

## Rejection output (stderr)

Disallowed model:

```text
[external-model-policy] Refusing --model meta/muse-ember-1.0: not one of the configured models (meta/muse-ember-1.1). Retry with a configured model.
```

Wrong thinking level on the default model:

```text
[external-model-policy] Refusing thinking level low for meta/muse-ember-1.1: the configured default model must run at defaultThinkingLevel=max (clamped to max for this model).
```

## Limitations

This is a guardrail for well-behaved calling tools (subagents, scripts, other agents), not a security boundary. `--no-extensions`, an alternate `--agent-dir`, SDK hosts that never bind extensions, and post-startup RPC model/thinking changes all bypass it.
