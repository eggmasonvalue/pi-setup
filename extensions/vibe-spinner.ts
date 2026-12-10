import { getAgentDir, type ExtensionAPI, type ExtensionContext, type WorkingIndicatorOptions } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Vibe Spinner — swaps pi's "Working..." message and working indicator glyph
 * for mode-themed personality:
 * Four pools. Edit the arrays below directly to add or change lines —
 * that's the primary way to configure content.
 *
 * Mode configuration lives in settings.json (project overrides global via
 * `pi.getSettings()`) under a "vibeSpinner" key, e.g.:
 *
 *   { "vibeSpinner": { "mode": "motorsport" } }
 *
 *   - `/vibe-spinner [motorsport|basketball|other-sports|stocks|mixed]`
 *     switches the pool and indicator live AND persists to global settings.json
 *     (only `vibeSpinner.mode` is touched). Run with no args to pick from a list
 *     (Pi only shows argument completions after `/vibe-spinner <letter>`).
 *   - Falls back to "mixed" (every pool combined) if unset. In "mixed", the
 *     glyph follows whichever pool the line was picked from.
 */

const MODES = ["motorsport", "basketball", "other-sports", "stocks", "mixed"] as const;
type Mode = (typeof MODES)[number];
type ThemedMode = Exclude<Mode, "mixed">;

// ---------------------------------------------------------------------------
// 🏎️🏍️ Motorsport pool — F1 + MotoGP
// ---------------------------------------------------------------------------
const MOTORSPORT_MESSAGES: string[] = [
	"Consulting Ferrari strategy on Plan G",
	"Forgetting the fourth tyre like Ferrari",
	"Asking Charles which tyres he wants",
	"Smashing Bose headphones like Toto Wolff",
	"Printing out emails for race control",
	"Blaming catering for blowing token budget",
	"Phoning Gene Haas after another crash",
	"Setting fastest lap on 'dead' tyres",
	"Yelling 'he just turned into me'",
	"Sim-racing till 4am like Max",
	"Inventing my own strategy like Sainz",
	"Muttering 'leave me alone' on radio",
	"Checking mirrors zero times like Stroll",
	"Cutting Turn 2 like Fernando Alonso",
	"Divebombing from three car lengths back",
	"Pitting for full wets in sunshine",
	"Smuggling a hotfix past parc fermé",
	"Blaming test failures on dirty air",
	"Lifting and coasting on context deg",
	"Overheating behind Albon's DRS train",
	"Celebrating one lap early like Aleix",
	"Bolting off the grid like Márquez",
	"Shadowing Marc Márquez for a tow",
	"Waving angrily while losing three spots",
	"Serving a long-lap penalty in prod",
];

// ---------------------------------------------------------------------------
// 🏀 Basketball pool
// ---------------------------------------------------------------------------
const BASKETBALL_MESSAGES: string[] = [
	"Logging into KD's burner account",
	"Splicing 3am tape like Erik Spoelstra",
	"Playing deeply unethical free-throw hoops",
	"Passing out of an open dunk",
	"Laundering tokens past the second apron",
	"Hoarding protected 2031 second-round picks",
	"Stalling on page one like LeBron",
	"Drawing up a secrit ATO play",
	"Burning 23 seconds dribbling at logo",
	"Calling timeout with none remaining",
	"Setting an illegal Draymond moving screen",
	"Twirling my finger for replay review",
	"Calling KD from the parking lot",
	"Heaving a one-legged Sombor Shuffle",
	"Waiving dead code via stretch provision",
	"Auditing the Last Two Minute report",
	"Stat-padding rebounds off my own rim",
	"Doctoring barefoot heights at the combine",
	"Load-managing a Tuesday Hornets game",
	"Dribbling out a tied fourth quarter",
	"Showing the ref Pat Bev's DSLR",
	"Spilling soda like Coach Jason Kidd",
	"Untying shoelaces at the free-throw line",
	"Demanding a trade through Rich Paul",
	"Trusting the Process through red builds",
];

// ---------------------------------------------------------------------------
// ⚽🎾🏏 Everything else — soccer, tennis, cricket
// ---------------------------------------------------------------------------
const OTHER_SPORTS_MESSAGES: string[] = [
	"Gardening the pitch after getting beaten",
	"Referring a flaky test to UltraEdge",
	"Burning our last review like Watto",
	"Faking an Ashwin Mankad mid-stride",
	"Hiding Cape Town sandpaper in trousers",
	"Sending out a terrified nightwatchman",
	"Claiming another moral Ashes victory",
	"Doctoring a Day 1 dustbowl pitch",
	"Appealing plumb LBW off inside edge",
	"Overthinking the setup like UCL Pep",
	"Pulling a fourth Barcelona economic lever",
	"Drawing armpit offside lines on VAR",
	"Spying from bushes like Marcelo Bielsa",
	"Measuring Camp Nou grass like Xavi",
	"Feigning cramp by the corner flag",
	"Parking two Mourinho buses in prod",
	"Inverting fullbacks into the half-space",
	"Chipping a Panenka in sudden death",
	"Taking a tactical Tsitsipas bathroom break",
	"Bouncing the ball 27 times",
	"Yelling at my player box mid-set",
	"Returning first serves from row three",
	"Aligning water-bottle labels like Rafa",
	"Sneaking a Bublik underarm second serve",
	"Arguing with a small-cat chair umpire",
];

// ---------------------------------------------------------------------------
// 📈💰 Stocks pool — value investing, but make it unhinged
// ---------------------------------------------------------------------------
const STOCKS_MESSAGES: string[] = [
	"Pirating Seth Klarman's Margin of Safety",
	"Speed-reading the 1952 Moody's manual",
	"Replacing EBITDA with bullshit earnings",
	"Puffing soggy sidewalk cigar butts",
	"Counting warehouse trucks for scuttlebutt",
	"Pricing net-nets in Walter's closet",
	"Interrogating Footnote 17 for shenanigans",
	"Lowballing a manic-depressive Mr. Market",
	"Reading RMBS prospectuses barefoot at 3am",
	"Averaging down into an obvious trap",
	"Hoarding T-bills until blood appears",
	"Sneering at anything above 6x EBIT",
	"Inverting the bug over peanut brittle",
	"Buying Korean flour mills at 0.2x",
	"Levering insurance float at negative cost",
	"Waiting twenty years for fat pitches",
	"Bidding scrap value on coal terminals",
	"Auditing this module's economic moat",
	"Liquidating legacy code below book value",
	"Pitching rural Ohio thrift conversions",
	"Computing owner earnings on napkins",
	"Writing activist letters to cash hoarders",
	"Punching one slot on Munger's card",
	"Cloning 13F filings like Mohnish Pabrai",
	"Whispering 'I'm early, not wrong'",
	"Doubling down on Bear mid-presser",
	"Calling Amazon deep value in 1999",
	"Sizing this bet via Kelly criterion",
	"Chasing lowest average cost to zero",
	"Debating fat tails at Santa Fe",
	"Arbing off-the-run bonds at 50x",
	"Scooping nickels before the steamroller",
	"Modeling a 10-sigma Russian default",
	"Shorting volatility with Nobel laureates",
	"Checking Mauboussin's base-rate tables",
	"Blaming bugs on paradox of skill",
	"Projecting ROIC fade like Mauboussin",
	"Reverse-engineering market expectations",
	"Explaining VaR to a golden retriever",
	"Opening Eric Dale's elevator USB",
	"Choosing between smarter or cheating",
	"Hearing the music slow at 4am",
	"Firesaling toxic bags before 11am",
	"Hanging up mid-pitch like Steve Eisman",
	"Refusing to short a cult stock",
	"Pulling bottom blocks from CDO Jenga",
	"Inspecting five condos in South Florida",
	"Yelling 'zero' at Vegas CDO managers",
];

// ---------------------------------------------------------------------------
// Mode-themed working indicators (1-cell glyphs styled with active theme)
// ---------------------------------------------------------------------------
function getModeIndicator(mode: ThemedMode, theme: ExtensionContext["ui"]["theme"]): WorkingIndicatorOptions {
	switch (mode) {
		case "motorsport":
			// F1 start-light gantry -> lights out / revving pulse
			return {
				frames: [
					theme.fg("dim", "○"),
					theme.fg("error", "●"),
					theme.fg("warning", "●"),
					theme.fg("success", "●"),
					theme.fg("accent", "◉"),
					theme.fg("dim", "○"),
				],
				intervalMs: 140,
			};
		case "basketball":
			// Dribble / shot arc
			return {
				frames: [
					theme.fg("warning", "⡀"),
					theme.fg("warning", "⠄"),
					theme.fg("warning", "⠂"),
					theme.fg("warning", "⠁"),
					theme.fg("accent", "●"),
					theme.fg("warning", "⠂"),
					theme.fg("warning", "⠄"),
					theme.fg("warning", "⡀"),
				],
				intervalMs: 95,
			};
		case "other-sports":
			// Spinning ball / rally orbit
			return {
				frames: [
					theme.fg("success", "◐"),
					theme.fg("accent", "◓"),
					theme.fg("success", "◑"),
					theme.fg("accent", "◒"),
				],
				intervalMs: 110,
			};
		case "stocks":
			// Volatile ticker sparkline: rip up green, mean-revert red
			return {
				frames: [
					theme.fg("error", "▁"),
					theme.fg("error", "▂"),
					theme.fg("warning", "▃"),
					theme.fg("success", "▅"),
					theme.fg("success", "▆"),
					theme.fg("success", "█"),
					theme.fg("success", "▇"),
					theme.fg("warning", "▅"),
					theme.fg("error", "▃"),
					theme.fg("error", "▂"),
				],
				intervalMs: 110,
			};
	}
}

// ---------------------------------------------------------------------------
// settings.json integration
// ---------------------------------------------------------------------------
function getGlobalSettingsPath(): string {
	return path.join(getAgentDir(), "settings.json");
}

function isValidMode(value: unknown): value is Mode {
	return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

/** Persist only `vibeSpinner.mode`, leaving every other settings.json field untouched. */
function writeVibeSpinnerMode(mode: Mode): void {
	const settingsPath = getGlobalSettingsPath();
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
	} catch {
		settings = {};
	}
	const vibeSpinner = (settings.vibeSpinner as Record<string, unknown> | undefined) ?? {};
	settings.vibeSpinner = { ...vibeSpinner, mode };
	fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
	fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

const POOLS: Record<ThemedMode, string[]> = {
	motorsport: MOTORSPORT_MESSAGES,
	basketball: BASKETBALL_MESSAGES,
	"other-sports": OTHER_SPORTS_MESSAGES,
	stocks: STOCKS_MESSAGES,
};

/** Pick a line plus the pool it came from, so "mixed" can match the glyph to the line. */
function pickVibe(mode: Mode): { source: ThemedMode; message: string } {
	const sources = mode === "mixed" ? (Object.keys(POOLS) as ThemedMode[]) : [mode];
	const entries = sources.flatMap((source) => POOLS[source].map((message) => ({ source, message })));
	return entries[Math.floor(Math.random() * entries.length)]!;
}

export default function vibeSpinnerExtension(pi: ExtensionAPI) {
	let mode: Mode = "mixed";

	const readConfiguredMode = (): Mode => {
		const configured = (pi.getSettings() as { vibeSpinner?: { mode?: unknown } }).vibeSpinner?.mode;
		return isValidMode(configured) ? configured : "mixed";
	};

	pi.on("session_start", () => {
		mode = readConfiguredMode();
	});

	pi.on("turn_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const { source, message } = pickVibe(mode);
		ctx.ui.setWorkingMessage(message);
		ctx.ui.setWorkingIndicator(getModeIndicator(source, ctx.ui.theme));
	});

	pi.on("turn_end", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWorkingMessage(); // restore default for the next idle beat
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWorkingMessage();
		ctx.ui.setWorkingIndicator();
	});

	pi.registerCommand("vibe-spinner", {
		description:
			"Switch the working-spinner vibe: motorsport, basketball, other-sports, stocks, or mixed (persists to settings.json)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const normalized = prefix.trim().toLowerCase();
			const matches = MODES.filter((m) => m.startsWith(normalized)).map((m) => ({
				value: m,
				label: m,
			}));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const requested = args?.trim().toLowerCase() ||
				(ctx.hasUI ? await ctx.ui.select(`Vibe spinner mode (current: ${mode})`, [...MODES]) : undefined);
			if (!requested) return;
			if (!isValidMode(requested)) {
				ctx.ui.notify("Usage: /vibe-spinner [motorsport|basketball|other-sports|stocks|mixed]", "error");
				return;
			}
			mode = requested;
			try {
				writeVibeSpinnerMode(mode);
				ctx.ui.notify(`Vibe spinner mode set to: ${mode} (saved to settings.json)`, "info");
			} catch (err) {
				ctx.ui.notify(
					`Vibe spinner mode set to: ${mode} for this session, but saving to settings.json failed: ${
						err instanceof Error ? err.message : String(err)
					}`,
					"warning",
				);
			}
		},
	});
}
