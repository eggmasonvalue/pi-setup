import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Hard lock on `--model` and the default model's thinking level for
 * tool-spawned Pi processes.
 *
 * Pi has no setting that restricts `--model`: `enabledModels`/`--models` only
 * scope startup fallback selection and `Ctrl+P` cycling, and an explicit
 * `--model` bypasses them. This extension closes that gap for
 * non-interactive invocations (`--print`, `--mode json`, `--mode rpc`) by
 * rejecting, before the first prompt, any resolved model outside an
 * allowlist derived from settings the user already curates:
 *
 *   allowed = { defaultProvider/defaultModel }
 *           ∪ scoped models (`ctx.scopedModels`, from `enabledModels`)
 *           ∪ `subagent.models` keys + `subagent.defaultModel`
 *             (the `pi-subagent` child-model policy)
 *
 * Thinking is enforced at reduced scope, reusing existing settings fields
 * only (no new settings): when the resolved model is the configured
 * default (`defaultProvider`/`defaultModel`), it must run at the
 * configured `defaultThinkingLevel`, clamped to the levels the model
 * supports. Every other model's thinking level is unrestricted.
 *
 * Both scoped models and the subagent policy are default-open in their own
 * subsystems (empty scope = all models; absent `subagent.models` = any
 * model). Here each source contributes only its explicit entries, so the
 * union stays closed. Caller-supplied `--models` patterns are ignored for
 * the scoped contribution so a tool cannot widen its own allowlist.
 *
 * Deliberately untouched:
 * - Interactive TUI sessions, so the `/model` picker and model cycling
 *   behave exactly as Pi ships.
 * - Invocations without `--model`/`--thinking` on the command line:
 *   default, scoped, and restored-session inheritance are left alone.
 * - Session replacements after startup (`/new`, `/resume`, `/fork`, reload).
 *
 * Not a security boundary: `--no-extensions`, an alternate `--agent-dir`,
 * `pi` SDK hosts that never bind extensions, and RPC `set_model` after
 * startup all bypass it. It guards well-behaved callers (subagents, scripts,
 * other tools) against picking models the user never configured.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** True if `flag` appears in argv before the `--` option terminator. */
function hasCliFlag(argv: readonly string[], flag: string): boolean {
	for (const arg of argv) {
		if (arg === "--") return false;
		if (arg === flag) return true;
	}
	return false;
}

export interface ExternalModelPolicySettings {
	defaultProvider?: unknown;
	defaultModel?: unknown;
	defaultThinkingLevel?: unknown;
	subagent?: unknown;
}

/**
 * Build the allowed `provider/id` set from effective settings and the
 * session's scoped models. Exported for testing.
 */
export function allowedModels(
	settings: ExternalModelPolicySettings,
	scopedRefs: Iterable<string>,
	argv: readonly string[],
): Set<string> {
	const allowed = new Set<string>();

	if (
		typeof settings.defaultProvider === "string" &&
		settings.defaultProvider &&
		typeof settings.defaultModel === "string" &&
		settings.defaultModel
	) {
		allowed.add(`${settings.defaultProvider}/${settings.defaultModel}`);
	}

	// A caller-supplied --models would widen the scope to whatever patterns
	// the caller chose; only the configured scope (enabledModels) counts.
	if (!hasCliFlag(argv, "--models")) {
		for (const ref of scopedRefs) allowed.add(ref);
	}

	if (isRecord(settings.subagent)) {
		const { defaultModel, models } = settings.subagent;
		if (typeof defaultModel === "string" && defaultModel) allowed.add(defaultModel);
		if (isRecord(models)) {
			// `null` withdraws a model permitted by user settings (pi-subagent policy).
			for (const [id, entry] of Object.entries(models)) {
				if (entry !== null) allowed.add(id);
			}
		}
	}

	return allowed;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/** Minimal model shape needed to decide supported thinking levels. */
export interface ThinkingModelLike {
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<ThinkingLevelName, string | null>>;
}

function isThinkingLevel(value: unknown): value is ThinkingLevelName {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Supported levels for a model, mirroring Pi's getSupportedThinkingLevels:
 * non-reasoning models only support "off"; `null` map entries hide a level,
 * and `xhigh`/`max` are offered only when the map gives them a value.
 */
export function supportedThinkingLevels(model: ThinkingModelLike): ThinkingLevelName[] {
	if (!model.reasoning) return ["off"];
	return THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

/**
 * Nearest supported level at-or-above `level`, else the nearest below;
 * mirrors Pi's clampThinkingLevel. Exported for testing.
 */
export function clampThinkingLevel(model: ThinkingModelLike, level: ThinkingLevelName): ThinkingLevelName {
	const available = supportedThinkingLevels(model);
	if (available.includes(level)) return level;
	const requestedIndex = THINKING_LEVELS.indexOf(level);
	for (let i = requestedIndex; i < THINKING_LEVELS.length; i++) {
		const candidate = THINKING_LEVELS[i];
		if (candidate && available.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = THINKING_LEVELS[i];
		if (candidate && available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}

/**
 * Required thinking level for the resolved model, at reduced scope: only
 * the configured default model is pinned, to the configured
 * `defaultThinkingLevel` clamped to what the model supports. Returns
 * undefined when no pin applies. Exported for testing.
 */
export function requiredThinkingLevel(
	settings: ExternalModelPolicySettings,
	requestedRef: string,
	model: ThinkingModelLike,
): ThinkingLevelName | undefined {
	const { defaultProvider, defaultModel, defaultThinkingLevel } = settings;
	if (typeof defaultProvider !== "string" || !defaultProvider) return undefined;
	if (typeof defaultModel !== "string" || !defaultModel) return undefined;
	if (requestedRef !== `${defaultProvider}/${defaultModel}`) return undefined;
	if (!isThinkingLevel(defaultThinkingLevel)) return undefined;
	return clampThinkingLevel(model, defaultThinkingLevel);
}

export default function externalModelPolicyExtension(pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "startup" || ctx.mode === "tui") return;
		const explicitModel = hasCliFlag(process.argv, "--model");
		if ((!explicitModel && !hasCliFlag(process.argv, "--thinking")) || !ctx.model) return;

		const settings = pi.getSettings() as ExternalModelPolicySettings;
		const requested = `${ctx.model.provider}/${ctx.model.id}`;

		// Print/JSON mode binds no shutdown handler, so ctx.shutdown() is a
		// no-op there; exit directly to fail the calling tool's invocation.
		if (explicitModel) {
			const allowed = allowedModels(
				settings,
				ctx.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`),
				process.argv,
			);
			if (allowed.size > 0 && !allowed.has(requested)) {
				console.error(
					`[external-model-policy] Refusing --model ${requested}: not one of the configured models (${[...allowed].sort().join(", ")}). Retry with a configured model.`,
				);
				process.exit(1);
			}
		}

		const required = requiredThinkingLevel(settings, requested, ctx.model);
		if (required !== undefined && pi.getThinkingLevel() !== required) {
			console.error(
				`[external-model-policy] Refusing thinking level ${pi.getThinkingLevel()} for ${requested}: the configured default model must run at ` +
					`defaultThinkingLevel=${String(settings.defaultThinkingLevel)} (clamped to ${required} for this model).`,
			);
			process.exit(1);
		}
	});
}
