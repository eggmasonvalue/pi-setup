/**
 * Automatically gives persistent interactive sessions compact, high-scent titles
 * using an explicitly configured cheap/fast model via Pi's in-process
 * `ctx.modelRegistry.streamSimple()`.
 *
 * Designed as an optional companion to `pi-bitter-memory` (and Pi's `/resume`
 * picker): titles optimize for discriminability among sessions in the same
 * workspace—never repeating the workspace folder name—and stay under 85 chars so
 * they render untruncated in `<recent_sessions>`.
 *
 * Configuration in `settings.json` (no-op when unset):
 *
 *   {
 *     "sessionNamer": {
 *       "model": "github-copilot/gpt-6-luna",
 *       "thinking": "low"
 *     }
 *   }
 *
 * Triggers (interactive persistent sessions only; skipped for subagents / `-p` / `--no-session`):
 * - Initial name on the first substantive `agent_end` (skips trivial greetings like "hi").
 * - One settle refresh at `+3` user turns after the initial name.
 * - Refresh on every `session_compact` using the fresh compaction summary.
 * - Manual `/autoname` command to force a refresh on demand.
 *
 * Respects manual `/name`: if the user sets a session name directly (including
 * before `/resume`), automatic naming backs off for that session unless `/autoname`
 * is invoked explicitly.
 */
import * as path from "node:path";
import type { AssistantMessage, ThinkingLevel as AiThinkingLevel } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

type AgentMessage = SessionContext["messages"][number];
type ConfiguredThinkingLevel = "off" | AiThinkingLevel;
type NamingStage = "initial" | "settle" | "compact" | "manual";

export interface SessionNamerConfig {
	provider: string;
	modelId: string;
	thinking?: ConfiguredThinkingLevel;
}

interface SessionNamerEntryData {
	name: string;
	stage: NamingStage;
	userTurns: number;
}

export interface BranchActivity {
	userTurns: number;
	totalUserChars: number;
	toolCalls: number;
	isSubstantive: boolean;
}

const CUSTOM_ENTRY_TYPE = "session-namer";
const SETTLE_TURN_OFFSET = 3;
const MAX_TITLE_CHARS = 85;
const MAX_EXCERPT_CHARS = 3600;
const MAX_COMPACTION_CHARS = 4000;
const MAX_TOOL_ARG_CHARS = 100;

const VALID_THINKING_LEVELS = new Set<ConfiguredThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

export const SESSION_NAMER_SYSTEM_PROMPT = [
	"You write compact, high-scent titles for coding and research sessions.",
	"Titles appear in a session picker and in a future agent's memory index so it can distinguish this session from other sessions in the same workspace and decide whether to search it.",
	"",
	"Rules:",
	`- Output ONE plain-text line, 50–${MAX_TITLE_CHARS} characters (hard max ${MAX_TITLE_CHARS}). No quotes, markdown, bullets, or trailing period.`,
	"- Do NOT repeat the workspace/directory name — the reader already knows which workspace this is.",
	"- Spend the budget on what distinguishes THIS session: specific features, bugs, decisions, outcomes, tickers/entities, or subcomponents/modules touched.",
	'- Never use filler prefixes ("Discussion about", "Help with", "Working on", "Exploring", "Reviewing", "Session for").',
	"- If a current title is provided and still accurately covers the session, return it verbatim. Only revise if major new topics/decisions emerged or the scope shifted.",
].join("\n");

// ── Config & Formatting Helpers ──────────────────────────────────────────────────────────────────

export function parseSessionNamerConfig(settings: unknown): SessionNamerConfig | undefined {
	if (!settings || typeof settings !== "object") return undefined;
	const raw = (settings as { sessionNamer?: unknown }).sessionNamer;
	if (!raw || typeof raw !== "object") return undefined;

	const modelRef = (raw as { model?: unknown }).model;
	if (typeof modelRef !== "string") return undefined;
	const trimmed = modelRef.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;

	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	if (!provider || !modelId) return undefined;

	const rawThinking = (raw as { thinking?: unknown }).thinking;
	const thinking =
		typeof rawThinking === "string" && VALID_THINKING_LEVELS.has(rawThinking as ConfiguredThinkingLevel)
			? (rawThinking as ConfiguredThinkingLevel)
			: undefined;

	return thinking ? { provider, modelId, thinking } : { provider, modelId };
}

function singleLine(text: string, maxChars: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxChars) return compact;
	return `${compact.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text.trim());
		}
	}
	return parts.join("\n").trim();
}

/** Prefer `tool-descriptions.ts` `args.description`, falling back to concise target fields. */
export function summarizeToolArgs(args: Record<string, unknown> | undefined): string {
	if (!args || typeof args !== "object") return "";
	if (typeof args.description === "string" && args.description.trim()) {
		return singleLine(args.description, MAX_TOOL_ARG_CHARS);
	}
	for (const key of ["path", "file", "filePath", "command", "query", "pattern", "url", "action"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) {
			return singleLine(value, MAX_TOOL_ARG_CHARS);
		}
	}
	if (Array.isArray(args.paths) && args.paths.length > 0) {
		return singleLine(args.paths.map(String).join(", "), MAX_TOOL_ARG_CHARS);
	}
	try {
		const serialized = JSON.stringify(args);
		return serialized && serialized !== "{}" ? singleLine(serialized, MAX_TOOL_ARG_CHARS) : "";
	} catch {
		return "";
	}
}

export function inspectBranchActivity(branchEntries: readonly SessionEntry[]): BranchActivity {
	let userTurns = 0;
	let totalUserChars = 0;
	let toolCalls = 0;

	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text = extractText(msg.content);
			if (text) {
				userTurns++;
				totalUserChars += text.length;
			}
		} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === "object" && block.type === "toolCall") {
					toolCalls++;
				}
			}
		}
	}

	const isSubstantive = totalUserChars >= 40 || toolCalls >= 1 || (userTurns >= 2 && totalUserChars >= 25);
	return { userTurns, totalUserChars, toolCalls, isSubstantive };
}

function fitHeadTail(lines: readonly string[], maxChars: number): string {
	const full = lines.join("\n");
	if (full.length <= maxChars) return full;

	const marker = "\n[... middle turns omitted ...]\n";
	const budget = Math.max(200, maxChars - marker.length);
	const headBudget = Math.floor(budget * 0.4);
	const tailBudget = budget - headBudget;

	const head: string[] = [];
	let headLen = 0;
	let headEndIdx = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const cost = line.length + (head.length > 0 ? 1 : 0);
		if (head.length > 0 && headLen + cost > headBudget) break;
		head.push(headLen + cost > headBudget ? singleLine(line, headBudget) : line);
		headLen += cost;
		headEndIdx = i + 1;
	}

	const tail: string[] = [];
	let tailLen = 0;
	for (let i = lines.length - 1; i >= headEndIdx; i--) {
		const line = lines[i];
		const cost = line.length + (tail.length > 0 ? 1 : 0);
		if (tail.length > 0 && tailLen + cost > tailBudget) break;
		tail.unshift(tailLen + cost > tailBudget ? singleLine(line, tailBudget) : line);
		tailLen += cost;
	}

	return tail.length > 0 ? `${head.join("\n")}${marker}${tail.join("\n")}` : head.join("\n");
}

/** Condense active-branch messages into a tight excerpt, dropping raw tool outputs. */
export function buildTranscriptExcerpt(branchEntries: readonly SessionEntry[], maxChars = MAX_EXCERPT_CHARS): string {
	const messages: AgentMessage[] = buildSessionContext(branchEntries as SessionEntry[]).messages;
	const outcomes = new Map<string, string | undefined>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const detailsOutcome = (message.details as { outcome?: unknown } | undefined)?.outcome;
		const outcome = typeof detailsOutcome === "string" && detailsOutcome.trim() ? detailsOutcome.trim() : message.isError ? "error" : undefined;
		outcomes.set(message.toolCallId, outcome);
	}

	const lines: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = extractText(message.content);
			if (text) lines.push(`[User]: ${singleLine(text, 700)}`);
		} else if (message.role === "assistant") {
			const text = extractText(message.content);
			if (text) lines.push(`[Assistant]: ${singleLine(text, 500)}`);
			if (Array.isArray(message.content)) {
				const calls: string[] = [];
				for (const block of message.content) {
					if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
					const summary = summarizeToolArgs(block.arguments as Record<string, unknown> | undefined);
					const outcome = outcomes.get(block.id);
					calls.push(`[${block.name}]${summary ? ` ${summary}` : ""}${outcome ? ` → ${outcome}` : ""}`);
				}
				if (calls.length > 0) lines.push(`[Tools]: ${singleLine(calls.join("; "), 400)}`);
			}
		} else if (message.role === "bashExecution") {
			if (!message.excludeFromContext && message.command) {
				lines.push(`[User ran]: ${singleLine(message.command, 140)}`);
			}
		} else if (message.role === "compactionSummary" || message.role === "branchSummary") {
			if (message.summary.trim()) {
				lines.push(`[Earlier summary]: ${singleLine(message.summary, 1200)}`);
			}
		}
	}

	return fitHeadTail(lines, maxChars);
}

export function buildNamingPrompt(options: {
	cwd: string;
	currentTitle?: string;
	sourceKind: "transcript" | "compaction";
	content: string;
}): string {
	const workspace = path.basename(path.resolve(options.cwd)) || options.cwd;
	const header = [
		`Workspace folder (do NOT repeat in title): ${workspace}`,
		options.currentTitle ? `Current title: ${options.currentTitle}` : "Current title: (none)",
		"",
		options.sourceKind === "compaction" ? "Compaction summary:" : "Session excerpt:",
		options.content,
	];
	return header.join("\n");
}

export function sanitizeTitle(raw: string, maxChars = MAX_TITLE_CHARS): string | undefined {
	const firstLine = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return undefined;

	let cleaned = firstLine
		.replace(/^[-*•#>\s]+/, "")
		.replace(/^title\s*:\s*/i, "")
		.replace(/^["'`“”‘’*]+|["'`“”‘’*]+$/g, "")
		.replace(/\s+/g, " ")
		.replace(/\.+$/, "")
		.trim();

	if (cleaned.length < 3) return undefined;
	if (cleaned.length <= maxChars) return cleaned;

	const slice = cleaned.slice(0, maxChars - 1);
	const lastSpace = slice.lastIndexOf(" ");
	if (lastSpace >= Math.floor(maxChars * 0.6)) {
		return slice.slice(0, lastSpace).trimEnd();
	}
	return `${slice.trimEnd()}…`;
}

function extractAssistantText(message: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
	}
	return parts.join("\n").trim();
}

function hasRecordedUsage(usage: AssistantMessage["usage"] | undefined): usage is AssistantMessage["usage"] {
	return Boolean(usage && (usage.totalTokens > 0 || usage.cost.total > 0));
}

// ── Extension State & Entry ──────────────────────────────────────────────────────────────────────

interface SessionNamingState {
	lastAutoName?: string;
	initialNamedAtTurn?: number;
	settled: boolean;
	manualOverride: boolean;
}

export function restoreNamingState(entries: readonly SessionEntry[], currentSessionName?: string): SessionNamingState {
	let lastAutoName: string | undefined;
	let initialNamedAtTurn: number | undefined;
	let settled = false;

	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== CUSTOM_ENTRY_TYPE) continue;
		const data = entry.data as Partial<SessionNamerEntryData> | undefined;
		if (!data || typeof data.name !== "string") continue;
		lastAutoName = data.name;
		if (initialNamedAtTurn === undefined && typeof data.userTurns === "number") {
			initialNamedAtTurn = data.userTurns;
		}
		if (data.stage === "settle" || data.stage === "compact" || data.stage === "manual") {
			settled = true;
		}
	}

	const trimmedCurrent = currentSessionName?.trim();
	const manualOverride = Boolean(trimmedCurrent && trimmedCurrent !== lastAutoName);
	return { lastAutoName, initialNamedAtTurn, settled, manualOverride };
}

export default function sessionNamerExtension(pi: ExtensionAPI) {
	let state: SessionNamingState = { settled: false, manualOverride: false };
	let stateInitialized = false;
	let activeController: AbortController | undefined;
	let runToken = 0;
	let pendingAutoName: string | undefined;

	const abortInFlight = () => {
		runToken++;
		if (activeController) {
			activeController.abort();
			activeController = undefined;
		}
	};

	const resetState = () => {
		abortInFlight();
		state = { settled: false, manualOverride: false };
		stateInitialized = false;
		pendingAutoName = undefined;
	};

	const ensureState = (ctx: ExtensionContext) => {
		if (stateInitialized) return;
		state = restoreNamingState(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionName());
		stateInitialized = true;
	};

	const runNaming = async (
		ctx: ExtensionContext,
		options: {
			stage: NamingStage;
			sourceKind: "transcript" | "compaction";
			content: string;
			userTurns: number;
			force?: boolean;
		},
	): Promise<{ ok: boolean; title?: string; unchanged?: boolean; reason?: string }> => {
		const config = parseSessionNamerConfig(pi.getSettings());
		if (!config) return { ok: false, reason: "sessionNamer.model is not configured in settings.json." };
		if (!options.content.trim()) return { ok: false, reason: "No session content available to name yet." };

		const model = ctx.modelRegistry.find(config.provider, config.modelId);
		if (!model) {
			return { ok: false, reason: `Configured model "${config.provider}/${config.modelId}" not found.` };
		}

		abortInFlight();
		const token = runToken;
		const controller = new AbortController();
		activeController = controller;
		const capturedSessionId = ctx.sessionManager.getSessionId();
		const currentTitle = ctx.sessionManager.getSessionName()?.trim() || undefined;

		try {
			const prompt = buildNamingPrompt({
				cwd: ctx.cwd,
				currentTitle,
				sourceKind: options.sourceKind,
				content: options.content,
			});

			const streamOptions: {
				reasoning?: AiThinkingLevel;
				maxTokens: number;
				signal: AbortSignal;
			} = {
				maxTokens: config.thinking && config.thinking !== "off" ? 512 : 128,
				signal: controller.signal,
			};
			if (config.thinking && config.thinking !== "off") {
				streamOptions.reasoning = config.thinking;
			}

			const stream = ctx.modelRegistry.streamSimple(
				model,
				{
					systemPrompt: SESSION_NAMER_SYSTEM_PROMPT,
					messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
				},
				streamOptions,
			);

			const response = await stream.result();
			if (ctx.sessionManager.getSessionId() !== capturedSessionId) {
				return { ok: false, reason: "session changed" };
			}
			if (hasRecordedUsage(response.usage)) {
				pi.appendUsage({
					kind: CUSTOM_ENTRY_TYPE,
					provider: response.provider,
					model: response.responseModel ?? response.model,
					usage: response.usage,
					note: options.stage,
				});
			}
			if (controller.signal.aborted || token !== runToken) {
				return { ok: false, reason: "aborted" };
			}
			if (!options.force && state.manualOverride) {
				return { ok: false, reason: "manual name set" };
			}
			if (response.stopReason === "error" || response.stopReason === "aborted") {
				return { ok: false, reason: response.errorMessage ?? response.stopReason };
			}

			const title = sanitizeTitle(extractAssistantText(response));
			if (!title) return { ok: false, reason: "empty title returned" };

			const latestName = ctx.sessionManager.getSessionName()?.trim();
			const wasSettled = state.settled;
			const unchanged = latestName === title;
			const isNewAutoName = state.lastAutoName !== title;
			if (options.stage === "initial" && state.initialNamedAtTurn === undefined) {
				state.initialNamedAtTurn = options.userTurns;
			}
			if (options.stage === "settle" || options.stage === "compact" || options.stage === "manual") {
				state.settled = true;
			}
			if (options.force) {
				state.manualOverride = false;
			}

			state.lastAutoName = title;
			if (!unchanged) {
				pendingAutoName = title;
				try {
					pi.setSessionName(title);
				} finally {
					pendingAutoName = undefined;
				}
			}

			if (!unchanged || isNewAutoName || state.settled !== wasSettled || options.stage === "initial") {
				const record: SessionNamerEntryData = {
					name: title,
					stage: options.stage,
					userTurns: options.userTurns,
				};
				pi.appendEntry(CUSTOM_ENTRY_TYPE, record);
			}

			return { ok: true, title, unchanged };
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			if (activeController === controller) {
				activeController = undefined;
			}
		}
	};

	pi.on("session_start", (_event, ctx) => {
		resetState();
		ensureState(ctx);
	});

	pi.on("session_shutdown", () => {
		resetState();
	});

	pi.on("session_info_changed", (event) => {
		const nextName = event.name?.trim();
		if (!nextName) {
			state.manualOverride = false;
			return;
		}
		if (nextName === pendingAutoName || nextName === state.lastAutoName) return;
		state.manualOverride = true;
	});

	// Automatic trigger 1 & 2: first substantive turn + one settle refresh at +3 user turns.
	pi.on("agent_end", (_event, ctx) => {
		if (!ctx.hasUI || !ctx.sessionManager.getSessionFile()) return;
		if (!parseSessionNamerConfig(pi.getSettings())) return;

		ensureState(ctx);
		if (state.manualOverride) return;

		const branch = ctx.sessionManager.getBranch();
		const activity = inspectBranchActivity(branch);
		if (!activity.isSubstantive) return;

		const currentName = ctx.sessionManager.getSessionName()?.trim();
		let stage: NamingStage | undefined;
		if (!currentName && state.initialNamedAtTurn === undefined) {
			stage = "initial";
		} else if (
			!state.settled &&
			state.initialNamedAtTurn !== undefined &&
			activity.userTurns >= state.initialNamedAtTurn + SETTLE_TURN_OFFSET
		) {
			stage = "settle";
		}

		if (!stage) return;
		const content = buildTranscriptExcerpt(branch, MAX_EXCERPT_CHARS);
		if (!content) return;

		void runNaming(ctx, {
			stage,
			sourceKind: "transcript",
			content,
			userTurns: activity.userTurns,
		});
	});

	// Automatic trigger 3: refresh on every compaction using the fresh compaction summary.
	pi.on("session_compact", (event, ctx) => {
		if (!ctx.hasUI || !ctx.sessionManager.getSessionFile()) return;
		if (!parseSessionNamerConfig(pi.getSettings())) return;

		ensureState(ctx);
		if (state.manualOverride) return;

		const summary = event.compactionEntry?.summary?.trim();
		if (!summary) return;

		const activity = inspectBranchActivity(ctx.sessionManager.getBranch());
		const content = summary.length <= MAX_COMPACTION_CHARS ? summary : `${summary.slice(0, MAX_COMPACTION_CHARS - 1)}…`;

		void runNaming(ctx, {
			stage: "compact",
			sourceKind: "compaction",
			content,
			userTurns: activity.userTurns,
		});
	});

	// Manual trigger: `/autoname` forces an immediate refresh (even if manually named earlier).
	pi.registerCommand("autoname", {
		description: "Generate or refresh the session name using the configured sessionNamer model",
		handler: async (_args, ctx) => {
			ensureState(ctx);
			const branch = ctx.sessionManager.getBranch();
			const activity = inspectBranchActivity(branch);
			const content = buildTranscriptExcerpt(branch, MAX_EXCERPT_CHARS);
			const result = await runNaming(ctx, {
				stage: "manual",
				sourceKind: "transcript",
				content,
				userTurns: activity.userTurns,
				force: true,
			});

			if (!ctx.hasUI) return;
			if (result.ok && result.title) {
				ctx.ui.notify(
					result.unchanged ? `Session name unchanged: ${result.title}` : `Session named: ${result.title}`,
					"info",
				);
			} else if (result.reason && result.reason !== "aborted") {
				ctx.ui.notify(`Auto-name failed: ${result.reason}`, "warning");
			}
		},
	});
}
