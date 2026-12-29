/**
 * Injects a "session_context" system prompt section (current calendar date +
 * timezone, resolved OS/shell, and git line-ending config) via Pi's diffed
 * `systemPromptOptions.sections` mechanism.
 *
 * Why day-granularity in `sections` instead of a one-time conversation message:
 * - Pi diffs `systemPromptOptions.sections` against what the model already has
 *   and only emits a system-message patch when a section actually changes.
 * - Keeping the date at calendar-day granularity (not seconds) keeps the
 *   section byte-for-byte identical all day long (100% prompt-cache hit across
 *   turns), while automatically updating on midnight rollover or when resuming
 *   a multi-week session—and automatically surviving compaction checkpoints.
 *
 * Shell/OS detection:
 * - Uses `getShellConfig(pi.getSettings().shellPath)`, matching Pi's bash tool
 *   resolution (configured `shellPath`, Git Bash on Windows, `/bin/bash` on Unix).
 *
 * Line-ending detection:
 * - Reports `core.autocrlf`/`core.eol` git config and whether a
 *   `.gitattributes` file is present in `cwd`, since CRLF/LF mismatches are a
 *   recurring source of edit/diff breakage on Windows.
 * - Static environment lines (OS, shell, line endings) are cached per session
 *   for the current `(cwd, shellPath)` so `before_agent_start` does not spawn
 *   `git` on every turn.
 *
 * Configuration & toggle:
 * - Configured in `settings.json` (global or project override via `pi.getSettings()`):
 *
 *     { "sessionContext": { "enabled": false } }
 *
 * - `/session-context on|off|status` updates the live state and persists
 *   `sessionContext.enabled` to global `settings.json` (leaving all other
 *   fields untouched). With no args it opens an on/off picker. Defaults to `true` when unset.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const COMMAND_OPTIONS = ["on", "off", "status"] as const;

function getGlobalSettingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

/** Persist only `sessionContext.enabled`, leaving every other settings.json field untouched. */
function writeSessionContextEnabled(enabled: boolean): void {
	const settingsPath = getGlobalSettingsPath();
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
	} catch {
		settings = {};
	}
	const sessionContext = (settings.sessionContext as Record<string, unknown> | undefined) ?? {};
	settings.sessionContext = { ...sessionContext, enabled };
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

function describeShell(customShellPath?: string): string {
	try {
		const { shell } = getShellConfig(customShellPath);
		return shell;
	} catch {
		return "unknown shell";
	}
}

function describePlatform(): string {
	switch (process.platform) {
		case "win32":
			return "Windows";
		case "darwin":
			return "macOS";
		case "linux":
			return "Linux";
		default:
			return process.platform;
	}
}

/**
 * Reads an effective (merged local+global+system) git config value.
 * `--get` works even outside a git repo (falls through to global/system config).
 * Note: `.gitattributes` check is for `cwd` only, not parent directories.
 */
function gitConfig(key: string, cwd: string): string | undefined {
	try {
		return execFileSync("git", ["config", "--get", key], { cwd, encoding: "utf-8" }).trim() || undefined;
	} catch {
		return undefined;
	}
}

function describeLineEndings(cwd: string): string {
	const autocrlf = gitConfig("core.autocrlf", cwd);
	const eol = gitConfig("core.eol", cwd);
	const hasGitattributes = existsSync(join(cwd, ".gitattributes"));
	return [
		`core.autocrlf=${autocrlf ?? "unset"}`,
		`core.eol=${eol ?? "unset"}`,
		`.gitattributes=${hasGitattributes ? "present" : "absent"}`,
	].join(", ");
}

const SECTION_NAME = "session_context";

function formatDayAndTimezone(now: Date): string {
	const offsetMinutes = -now.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? "+" : "-";
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	let tz: string | undefined;
	try {
		tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
	} catch {
		tz = undefined;
	}
	const zone = tz ? `${tz}, GMT${sign}${hh}:${mm}` : `GMT${sign}${hh}:${mm}`;
	return `${now.toDateString()} (${zone})`;
}

function buildStaticEnvLines(cwd: string, customShellPath?: string): string[] {
	return [
		`- OS: ${describePlatform()}`,
		`- Shell: ${describeShell(customShellPath)}`,
		`- Line endings: ${describeLineEndings(cwd)}`,
	];
}

export default function sessionContextExtension(pi: ExtensionAPI) {
	let enabledOverride: boolean | undefined;
	let cachedEnvKey: string | undefined;
	let cachedEnvLines: string[] | undefined;

	const isEnabled = (): boolean => {
		if (enabledOverride !== undefined) return enabledOverride;
		const configured = (pi.getSettings() as { sessionContext?: { enabled?: unknown } }).sessionContext?.enabled;
		return configured !== false;
	};

	const getEnvLines = (cwd: string, customShellPath?: string): string[] => {
		const key = `${cwd}\0${customShellPath ?? ""}`;
		if (cachedEnvKey !== key || !cachedEnvLines) {
			cachedEnvKey = key;
			cachedEnvLines = buildStaticEnvLines(cwd, customShellPath);
		}
		return cachedEnvLines;
	};

	pi.registerCommand("session-context", {
		description:
			"Toggle the day-granularity date/env/line-ending system prompt section (usage: on|off|status)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const normalized = prefix.trim().toLowerCase();
			const matches = COMMAND_OPTIONS.filter((opt) => opt.startsWith(normalized)).map((opt) => ({
				value: opt,
				label: opt,
			}));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const arg = args?.trim().toLowerCase() ||
				(ctx.hasUI
					? await ctx.ui.select(`Session context (currently ${isEnabled() ? "on" : "off"})`, ["on", "off"])
					: "status");
			if (!arg) return;

			if (arg === "on" || arg === "off") {
				const next = arg === "on";
				enabledOverride = next;
				try {
					writeSessionContextEnabled(next);
					ctx.ui.notify(
						`session-context: ${next ? "enabled" : "disabled"} (saved to settings.json)`,
						"info",
					);
				} catch (err) {
					ctx.ui.notify(
						`session-context: ${next ? "enabled" : "disabled"} for this session, but saving to settings.json failed: ${
							err instanceof Error ? err.message : String(err)
						}`,
						"warning",
					);
				}
				return;
			}

			ctx.ui.notify(`session-context: ${isEnabled() ? "enabled" : "disabled"}`, "info");
		},
	});

	pi.on("session_start", () => {
		enabledOverride = undefined;
		cachedEnvKey = undefined;
		cachedEnvLines = undefined;
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!isEnabled()) {
			delete event.systemPromptOptions.sections[SECTION_NAME];
			return;
		}
		const lines = [
			`- Date: ${formatDayAndTimezone(new Date())}`,
			...getEnvLines(ctx.cwd, pi.getSettings().shellPath),
		];
		event.systemPromptOptions.sections[SECTION_NAME] = lines.join("\n");
	});

	pi.on("session_shutdown", () => {
		enabledOverride = undefined;
		cachedEnvKey = undefined;
		cachedEnvLines = undefined;
	});
}
