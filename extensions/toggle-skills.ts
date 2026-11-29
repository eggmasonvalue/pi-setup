/**
 * Toggle whether discovered skills appear in Pi's system prompt by editing
 * `disable-model-invocation` in each skill's `SKILL.md` frontmatter.
 *
 * Hidden skills remain callable explicitly via `/skill:<name>`.
 *
 * Discovery mirrors Pi's own loader: it resolves user/project `settings.json`
 * (`packages` and `skills`), auto-discovered skill directories (including
 * ancestor `.agents/skills/`), and any extra skills already loaded in the
 * session (e.g. `--skill`, `-e`, or extension-provided skills) without ever
 * installing or fetching missing packages.
 *
 * Usage:
 * - `/toggle-skills`                Interactive picker (auto-reloads on close if changed)
 * - `/toggle-skills list|status`    List visible and hidden skills
 * - `/toggle-skills enable <name>`  Show a skill in the system prompt and reload
 * - `/toggle-skills disable <name>` Hide a skill from the system prompt and reload
 */
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	DefaultPackageManager,
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getAgentDir,
	getSettingsListTheme,
	loadSkills,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	Container,
	type SettingItem,
	SettingsList,
	Text,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

const DISABLE_KEY = "disable-model-invocation";
const SUBCOMMANDS = ["list", "status", "enable", "disable"] as const;

interface DiscoveredSkill {
	name: string;
	description: string;
	filePath: string;
	disabled: boolean;
}

/**
 * Discover every skill Pi loads for `cwd`:
 * - currently loaded skills from `pi.getCommands()` (covers CLI `--skill`, `-e`, extensions)
 * - `settings.json` `packages` and `skills` entries (user + trusted project)
 * - standard auto-discovered skill directories (including ancestor `.agents/skills/`)
 */
async function discoverSkills(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<DiscoveredSkill[]> {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(ctx.cwd, agentDir, {
		projectTrusted: ctx.isProjectTrusted(),
	});
	const packageManager = new DefaultPackageManager({
		cwd: ctx.cwd,
		agentDir,
		settingsManager,
	});

	const resolved = await packageManager.resolve(async () => "skip");
	const configuredPaths = resolved.skills.filter((r) => r.enabled).map((r) => r.path);
	const loadedPaths = pi
		.getCommands()
		.filter((cmd) => cmd.source === "skill" && cmd.sourceInfo?.path && !cmd.sourceInfo.path.startsWith("<"))
		.map((cmd) => cmd.sourceInfo.path);

	const { skills } = loadSkills({
		cwd: ctx.cwd,
		agentDir,
		skillPaths: [...loadedPaths, ...configuredPaths],
		includeDefaults: false,
	});

	const seen = new Set<string>();
	const result: DiscoveredSkill[] = [];
	for (const skill of skills) {
		let filePath = skill.filePath;
		try {
			filePath = realpathSync(skill.filePath);
		} catch {
			// Keep original path if realpath fails.
		}
		if (seen.has(filePath)) continue;
		seen.add(filePath);
		result.push({
			name: skill.name,
			description: skill.description,
			filePath,
			disabled: skill.disableModelInvocation,
		});
	}

	result.sort((a, b) => a.name.localeCompare(b.name));
	return result;
}

/**
 * Surgically toggle `disable-model-invocation` in a `SKILL.md` file without
 * reformatting unrelated YAML, comments, body text, or line endings.
 */
function setDisableModelInvocation(filePath: string, disabled: boolean): "updated" | "unchanged" | "failed" {
	try {
		const target = realpathSync(filePath);
		if (basename(target).toLowerCase() === "settings.json") return "failed";

		const raw = readFileSync(target, "utf-8");
		const open = /^\uFEFF?---[ \t]*(\r?\n)/.exec(raw);
		if (!open) return "failed";

		const afterOpen = raw.slice(open[0].length);
		const close = /^---[ \t]*(?:\r?\n|$)/m.exec(afterOpen);
		if (!close) return "failed";

		const parsed = parseFrontmatter(raw);
		const currentlyDisabled = parsed.frontmatter[DISABLE_KEY] === true;
		if (currentlyDisabled === disabled) return "unchanged";

		const eol = open[1];
		const yaml = afterOpen.slice(0, close.index);
		let nextYaml: string;

		if (Object.hasOwn(parsed.frontmatter, DISABLE_KEY)) {
			const fieldRe = new RegExp(
				`^((?:${DISABLE_KEY}|'${DISABLE_KEY}'|"${DISABLE_KEY}")[ \\t]*:[ \\t]*)(?:true|false|null|~)?([ \\t]*)(#[^\\r\\n]*)?(\\r?\\n)`,
				"m",
			);
			const match = fieldRe.exec(yaml);
			if (!match) return "failed";
			const replacement = disabled
				? `${match[1]}true${match[2] || (match[3] ? " " : "")}${match[3] ?? ""}${match[4]}`
				: match[3]
					? `${match[3]}${match[4]}`
					: "";
			nextYaml = yaml.slice(0, match.index) + replacement + yaml.slice(match.index + match[0].length);
		} else {
			if (!disabled) return "unchanged";
			const prefix = yaml.length > 0 && !yaml.endsWith("\n") ? `${yaml}${eol}` : yaml;
			nextYaml = `${prefix}${DISABLE_KEY}: true${eol}`;
		}

		const output = open[0] + nextYaml + afterOpen.slice(close.index);
		const checked = parseFrontmatter(output);
		if (checked.body !== parsed.body || (checked.frontmatter[DISABLE_KEY] === true) !== disabled) {
			return "failed";
		}

		const mode = statSync(target).mode & 0o7777;
		const tmp = join(dirname(target), `.toggle-skills-${randomUUID()}.tmp`);
		let published = false;
		try {
			writeFileSync(tmp, output, "utf-8");
			try {
				chmodSync(tmp, mode);
			} catch {
				// Best-effort permission preservation (Windows ignores POSIX modes).
			}
			renameSync(tmp, target);
			published = true;
			return "updated";
		} finally {
			if (!published) {
				try {
					unlinkSync(tmp);
				} catch {
					// Best-effort temp cleanup.
				}
			}
		}
	} catch {
		return "failed";
	}
}

function findSkill(skills: readonly DiscoveredSkill[], query: string): DiscoveredSkill | undefined {
	const lower = query.toLowerCase();
	return (
		skills.find((s) => s.name === query) ??
		skills.find((s) => s.name.toLowerCase() === lower) ??
		skills.find((s) => s.name.toLowerCase().startsWith(lower)) ??
		skills.find((s) => s.name.toLowerCase().includes(lower))
	);
}

function formatStatus(skills: readonly DiscoveredSkill[]): string {
	if (skills.length === 0) return "No skills found.";
	const visible = skills.filter((s) => !s.disabled);
	const hidden = skills.filter((s) => s.disabled);
	const lines: string[] = [];
	if (visible.length > 0) {
		lines.push(`Visible (${visible.length}):`);
		for (const s of visible) lines.push(`  ✓ ${s.name}`);
	}
	if (hidden.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push(`Hidden (${hidden.length}):`);
		for (const s of hidden) lines.push(`  ✗ ${s.name}`);
	}
	return lines.join("\n");
}

async function applyAndReload(ctx: ExtensionCommandContext, message: string): Promise<void> {
	try {
		await ctx.reload();
		ctx.ui.notify(`${message} Reloaded.`, "info");
	} catch {
		ctx.ui.notify(`${message} Run /reload to apply.`, "info");
	}
}

async function openPicker(ctx: ExtensionCommandContext, skills: DiscoveredSkill[]): Promise<void> {
	if (skills.length === 0) {
		ctx.ui.notify("No skills found.", "warning");
		return;
	}

	if (ctx.mode !== "tui") {
		if (!ctx.hasUI) {
			ctx.ui.notify("/toggle-skills requires a UI.", "error");
			return;
		}
		const choices = skills.map((s) => `${s.name} (${s.disabled ? "hidden" : "visible"})`);
		const pick = await ctx.ui.select("Toggle skill visibility", choices);
		if (!pick) return;
		const skill = skills[choices.indexOf(pick)];
		if (!skill) return;
		const nextDisabled = !skill.disabled;
		if (setDisableModelInvocation(skill.filePath, nextDisabled) !== "updated") {
			ctx.ui.notify(`Failed to update "${skill.name}".`, "error");
			return;
		}
		await applyAndReload(ctx, `${skill.name}: ${nextDisabled ? "hidden" : "visible"}.`);
		return;
	}

	const initialDisabled = new Map(skills.map((s) => [s.filePath, s.disabled]));
	const currentDisabled = new Map(initialDisabled);
	const byPath = new Map(skills.map((s) => [s.filePath, s]));

	const changedCount = await ctx.ui.custom<number>((tui, theme, _kb, done) => {
		const container = new Container();
		const header = new Text("", 1, 0);

		const updateHeader = () => {
			let hidden = 0;
			for (const d of currentDisabled.values()) if (d) hidden++;
			const visible = currentDisabled.size - hidden;
			header.setText(
				`${theme.fg("accent", theme.bold("Toggle Skills"))}  ${theme.fg("dim", `${visible} visible, ${hidden} hidden`)}`,
			);
		};
		updateHeader();

		const items: SettingItem[] = skills.map((s) => ({
			id: s.filePath,
			label: s.name,
			description: s.description,
			currentValue: s.disabled ? "hidden" : "visible",
			values: ["visible", "hidden"],
		}));

		const list = new SettingsList(
			items,
			Math.min(Math.max(items.length, 4), 16),
			getSettingsListTheme(),
			(id, newValue) => {
				const nextDisabled = newValue === "hidden";
				const prevDisabled = currentDisabled.get(id) ?? false;
				const status = setDisableModelInvocation(id, nextDisabled);
				if (status === "failed") {
					list.updateValue(id, prevDisabled ? "hidden" : "visible");
					const skill = byPath.get(id);
					ctx.ui.notify(`Failed to update "${skill?.name ?? id}".`, "error");
					return;
				}
				currentDisabled.set(id, nextDisabled);
				updateHeader();
			},
			() => {
				let changed = 0;
				for (const [path, init] of initialDisabled) {
					if (currentDisabled.get(path) !== init) changed++;
				}
				done(changed);
			},
			{ enableSearch: true },
		);

		container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		container.addChild(header);
		container.addChild(list);
		container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));

		return {
			capturesViewportInput: list.capturesViewportInput,
			render(width: number) {
				return container.render(width);
			},
			invalidate() {
				container.invalidate();
			},
			handleInput(data: string) {
				list.handleInput(data);
				tui.requestRender();
			},
			handleMouse(event: TuiMouseEvent) {
				const result = list.handleMouse(event);
				tui.requestRender();
				return result;
			},
		};
	});

	if (changedCount > 0) {
		await applyAndReload(ctx, `Updated ${changedCount} skill${changedCount === 1 ? "" : "s"}.`);
	}
}

export default function toggleSkillsExtension(pi: ExtensionAPI) {
	pi.registerCommand("toggle-skills", {
		description: "Toggle skill visibility in the system prompt (disable-model-invocation)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmed = prefix.trimStart();
			const spaceIdx = trimmed.indexOf(" ");
			if (spaceIdx === -1) {
				const matches = SUBCOMMANDS.filter((s) => s.startsWith(trimmed));
				return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null;
			}
			const sub = trimmed.slice(0, spaceIdx).toLowerCase();
			if (sub !== "enable" && sub !== "disable") return null;
			const query = trimmed.slice(spaceIdx + 1).toLowerCase();
			const matches = pi
				.getCommands()
				.filter((cmd) => cmd.source === "skill")
				.map((cmd) => cmd.name.replace(/^skill:/, ""))
				.filter((name) => name.toLowerCase().startsWith(query))
				.sort();
			return matches.length > 0 ? matches.map((name) => ({ value: `${sub} ${name}`, label: name })) : null;
		},
		handler: async (args, ctx) => {
			const skills = await discoverSkills(pi, ctx);
			const [rawSub = "", ...restParts] = args.trim().split(/\s+/);
			const sub = rawSub.toLowerCase();
			const targetName = restParts.join(" ");

			if (!sub) {
				await openPicker(ctx, skills);
				return;
			}
			if (sub === "list" || sub === "status") {
				ctx.ui.notify(formatStatus(skills), "info");
				return;
			}
			if (sub === "enable" || sub === "disable") {
				if (!targetName) {
					ctx.ui.notify(`Usage: /toggle-skills ${sub} <skill-name>`, "warning");
					return;
				}
				const skill = findSkill(skills, targetName);
				if (!skill) {
					ctx.ui.notify(`Skill not found: "${targetName}".`, "warning");
					return;
				}
				const nextDisabled = sub === "disable";
				const status = setDisableModelInvocation(skill.filePath, nextDisabled);
				if (status === "unchanged") {
					ctx.ui.notify(`"${skill.name}" is already ${nextDisabled ? "hidden" : "visible"}.`, "info");
					return;
				}
				if (status === "failed") {
					ctx.ui.notify(`Failed to update "${skill.name}".`, "error");
					return;
				}
				await applyAndReload(ctx, `${skill.name}: ${nextDisabled ? "hidden" : "visible"}.`);
				return;
			}

			ctx.ui.notify(`Unknown subcommand "${sub}". Use: list, status, enable <name>, disable <name>.`, "warning");
		},
	});
}
