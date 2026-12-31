import {
	convertToLlm,
	getMarkdownTheme,
	getSelectListTheme,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import {
	Editor,
	Key,
	Markdown,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type KeybindingsManager,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/**
 * BTW ephemeral side-channel chat (`/btw` or `/btw <question>`).
 *
 * Opens a floating overlay backed directly by `ctx.modelRegistry.streamSimple()`.
 * Snapshots the active main conversation once per BTW thread (so follow-ups reuse
 * the prompt cache), runs with low reasoning and no tools, never writes custom
 * entries to the main session JSONL, and discards the thread on close — with an
 * inline option on exit to summarize and inject findings into the main chat.
 *
 * See `docs/extensions/btw.md` for details.
 */

const BTW_SYSTEM_ADDENDUM = [
	"You are BTW, an ephemeral read-only side-channel assistant embedded in the user's coding agent.",
	"You see a snapshot of the main conversation above and have NO tools.",
	"Answer focused questions, explain code/decisions, or help think through next steps directly and concisely.",
].join(" ");

const BTW_SUMMARY_PROMPT =
	"Summarize this side conversation for handoff into the main coding conversation. Keep key decisions, findings, risks, and next actions. Output only the concise summary.";

type BtwTurn = {
	question: string;
	answer: string;
	assistantMessage: AssistantMessage;
	timestamp: number;
	markdown: Markdown;
};

type PendingTurn = {
	question: string;
	answer: string;
	markdown: Markdown;
	state: "thinking" | "streaming" | "aborted" | "error";
	error?: string;
};

type BtwThread = {
	capturedSessionId: string;
	baseSystemPrompt: string;
	baseMessages: Message[];
	turns: BtwTurn[];
	pending: PendingTurn | null;
};

type BusyMode = "idle" | "streaming" | "summarizing";

type OverlayState = {
	ctx: ExtensionCommandContext;
	tui?: TUI;
	handle?: OverlayHandle;
	component?: BtwOverlay;
	done?: () => void;
	closed: boolean;
};

function extractText(content: AssistantMessage["content"]): string {
	return content
		.filter((part): part is Extract<AssistantMessage["content"][number], { type: "text" }> => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function buildBtwSystemPrompt(mainSystemPrompt: string): string {
	const trimmed = mainSystemPrompt.trim();
	return trimmed ? `${trimmed}\n\n${BTW_SYSTEM_ADDENDUM}` : BTW_SYSTEM_ADDENDUM;
}

function formatThreadForSummary(turns: BtwTurn[]): string {
	return turns
		.map((turn) => `User: ${turn.question.trim()}\n\nAssistant: ${turn.answer.trim()}`)
		.join("\n\n---\n\n");
}

function hasRecordedUsage(usage: AssistantMessage["usage"] | undefined): usage is AssistantMessage["usage"] {
	return Boolean(usage && (usage.totalTokens > 0 || usage.cost.total > 0));
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	}
}

function createTurnMarkdown(text = ""): Markdown {
	return new Markdown(text, 0, 0, getMarkdownTheme());
}

function renderWrappedUserQuestion(question: string, width: number, theme: ExtensionContext["ui"]["theme"]): string[] {
	const prefix = theme.fg("accent", theme.bold("You: "));
	const indent = "     ";
	const bodyWidth = Math.max(8, width - 5);
	const wrapped = wrapTextWithAnsi(question.trim(), bodyWidth);
	if (wrapped.length === 0) {
		return [prefix];
	}
	return wrapped.map((line, index) => (index === 0 ? `${prefix}${line}` : `${indent}${line}`));
}

class BtwOverlay implements Component, Focusable {
	private readonly tui: TUI;
	private readonly theme: ExtensionContext["ui"]["theme"];
	private readonly keybindings: KeybindingsManager;
	private readonly editor: Editor;
	private readonly getHeaderRight: () => string;
	private readonly getTranscript: (width: number, theme: ExtensionContext["ui"]["theme"]) => string[];
	private readonly getStatus: () => string;
	private readonly getBusyMode: () => BusyMode;
	private readonly hasTurns: () => boolean;
	private readonly onSubmitQuestion: (value: string) => void;
	private readonly onAbort: () => void;
	private readonly onReset: () => void;
	private readonly onDiscard: () => void;
	private readonly onInject: () => void;

	private scrollOffset = 0;
	private transcriptHeight = 6;
	private transcriptTotalLines = 0;
	private confirmingExit = false;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value && !this.confirmingExit;
	}

	constructor(
		tui: TUI,
		theme: ExtensionContext["ui"]["theme"],
		keybindings: KeybindingsManager,
		callbacks: {
			getHeaderRight: () => string;
			getTranscript: (width: number, theme: ExtensionContext["ui"]["theme"]) => string[];
			getStatus: () => string;
			getBusyMode: () => BusyMode;
			hasTurns: () => boolean;
			onSubmitQuestion: (value: string) => void;
			onAbort: () => void;
			onReset: () => void;
			onDiscard: () => void;
			onInject: () => void;
		},
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.getHeaderRight = callbacks.getHeaderRight;
		this.getTranscript = callbacks.getTranscript;
		this.getStatus = callbacks.getStatus;
		this.getBusyMode = callbacks.getBusyMode;
		this.hasTurns = callbacks.hasTurns;
		this.onSubmitQuestion = callbacks.onSubmitQuestion;
		this.onAbort = callbacks.onAbort;
		this.onReset = callbacks.onReset;
		this.onDiscard = callbacks.onDiscard;
		this.onInject = callbacks.onInject;

		this.editor = new Editor(
			tui,
			{
				borderColor: (s) => theme.fg("borderMuted", s),
				selectList: getSelectListTheme(),
			},
			{ paddingX: 1 },
		);
		this.editor.onSubmit = (value) => {
			const trimmed = value.trim();
			if (!trimmed) {
				this.tui.requestRender();
				return;
			}
			this.scrollToBottom();
			this.onSubmitQuestion(trimmed);
		};
	}

	clearExitConfirm(): void {
		if (!this.confirmingExit) return;
		this.confirmingExit = false;
		this.editor.focused = this._focused;
	}

	scrollToBottom(): void {
		this.scrollOffset = 0;
		this.tui.requestRender();
	}

	setDraft(value: string): void {
		this.editor.setText(value);
		this.tui.requestRender();
	}

	private getMaxScroll(): number {
		return Math.max(0, this.transcriptTotalLines - this.transcriptHeight);
	}

	private scrollBy(deltaFromBottom: number): void {
		const maxScroll = this.getMaxScroll();
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + deltaFromBottom, maxScroll));
		this.tui.requestRender();
	}

	private tryScrollKey(data: string): boolean {
		if (this.keybindings.matches(data, "tui.select.pageUp")) {
			this.scrollBy(Math.max(1, this.transcriptHeight - 1));
			return true;
		}
		if (this.keybindings.matches(data, "tui.select.pageDown")) {
			this.scrollBy(-Math.max(1, this.transcriptHeight - 1));
			return true;
		}
		if (matchesKey(data, Key.alt("up"))) {
			this.scrollBy(3);
			return true;
		}
		if (matchesKey(data, Key.alt("down"))) {
			this.scrollBy(-3);
			return true;
		}
		if (this.editor.getText().length === 0) {
			if (matchesKey(data, Key.up)) {
				this.scrollBy(1);
				return true;
			}
			if (matchesKey(data, Key.down)) {
				this.scrollBy(-1);
				return true;
			}
		}
		return false;
	}

	invalidate(): void {
		this.editor.invalidate();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta) {
			this.scrollBy(-event.wheelDelta);
			return { handled: true, render: true };
		}
		return undefined;
	}

	handleInput(data: string): void {
		if (this.confirmingExit) {
			if (this.tryScrollKey(data)) {
				return;
			}
			if (
				this.keybindings.matches(data, "tui.select.cancel") ||
				matchesKey(data, Key.enter) ||
				data === "d" ||
				data === "D"
			) {
				this.confirmingExit = false;
				this.onDiscard();
				return;
			}
			if (data === "i" || data === "I" || data === "s" || data === "S") {
				this.confirmingExit = false;
				this.editor.focused = this._focused;
				this.onInject();
				return;
			}
			if (data === "c" || data === "C" || matchesKey(data, Key.backspace)) {
				this.clearExitConfirm();
				this.tui.requestRender();
				return;
			}
			return;
		}

		if (this.keybindings.matches(data, "tui.select.cancel")) {
			if (this.getBusyMode() !== "idle") {
				this.onAbort();
				return;
			}
			if (!this.hasTurns()) {
				this.onDiscard();
				return;
			}
			this.confirmingExit = true;
			this.editor.focused = false;
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, Key.ctrl("l"))) {
			this.onReset();
			return;
		}

		if (this.tryScrollKey(data)) {
			return;
		}

		this.editor.disableSubmit = this.getBusyMode() !== "idle";
		this.editor.handleInput(data);
		this.tui.requestRender();
	}

	private frameLine(content: string, innerWidth: number): string {
		const truncated = truncateToWidth(content, innerWidth, "");
		const padding = Math.max(0, innerWidth - visibleWidth(truncated));
		return `${this.theme.fg("borderMuted", "│")}${truncated}${" ".repeat(padding)}${this.theme.fg("borderMuted", "│")}`;
	}

	private ruleLine(innerWidth: number, left: string, right: string): string {
		return this.theme.fg("borderMuted", `${left}${"─".repeat(innerWidth)}${right}`);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(24, width);
		const innerWidth = safeWidth - 2;
		const terminalRows = this.tui.terminal.rows || process.stdout.rows || 30;
		const maxDialogHeight = Math.max(12, Math.floor(terminalRows * 0.8) - 2);

		const busyMode = this.getBusyMode();
		this.editor.disableSubmit = busyMode !== "idle";
		this.editor.focused = this._focused && !this.confirmingExit;

		const rawEditorLines = this.editor.render(innerWidth);
		const editorContentLines = rawEditorLines.length >= 3 ? rawEditorLines.slice(1, -1) : rawEditorLines;
		const maxEditorRows = Math.max(1, Math.min(editorContentLines.length, Math.max(1, maxDialogHeight - 11)));
		const visibleEditorLines =
			editorContentLines.length > maxEditorRows
				? editorContentLines.slice(editorContentLines.length - maxEditorRows)
				: editorContentLines;

		// Exact chrome: top border(1) + header(1) + sep(1) + sep(1) + status(1) + editor(N) + footer(1) + bottom border(1)
		const chromeHeight = 7 + visibleEditorLines.length;
		const transcriptHeight = Math.max(4, maxDialogHeight - chromeHeight);
		this.transcriptHeight = transcriptHeight;

		const transcript = this.getTranscript(innerWidth, this.theme);
		this.transcriptTotalLines = transcript.length;
		const maxScroll = this.getMaxScroll();
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
		const startIndex = Math.max(0, transcript.length - transcriptHeight - this.scrollOffset);
		const visibleTranscript = transcript.slice(startIndex, startIndex + transcriptHeight);
		const transcriptPadding = Math.max(0, transcriptHeight - visibleTranscript.length);

		const titleLeft = this.theme.fg("accent", this.theme.bold(" BTW"));
		const headerRightRaw = this.getHeaderRight();
		const headerRight = headerRightRaw ? this.theme.fg("dim", `${headerRightRaw} `) : "";
		const headerGap = Math.max(1, innerWidth - visibleWidth(titleLeft) - visibleWidth(headerRight));
		const headerLine = `${titleLeft}${" ".repeat(headerGap)}${headerRight}`;

		const statusContent = this.confirmingExit
			? `${this.theme.fg("warning", this.theme.bold(" Close BTW? "))}${this.theme.fg("text", "[Esc/Enter] Discard")} ${this.theme.fg("dim", "·")} ${this.theme.fg("accent", "[i] Summarize → main")} ${this.theme.fg("dim", "·")} ${this.theme.fg("dim", "[c] Keep chatting")}`
			: this.theme.fg(busyMode === "idle" ? "dim" : "warning", ` ${this.getStatus()}`);

		const scrollInfo =
			this.transcriptTotalLines > this.transcriptHeight
				? `${Math.min(this.transcriptTotalLines, startIndex + 1)}-${Math.min(this.transcriptTotalLines, startIndex + this.transcriptHeight)}/${this.transcriptTotalLines} `
				: "";
		const footerLeftText =
			busyMode !== "idle"
				? " Esc abort · PgUp/PgDn scroll"
				: " Enter send · Esc close · Ctrl+L reset · PgUp/PgDn scroll";
		const footerRight = scrollInfo ? this.theme.fg("dim", scrollInfo) : "";
		const maxFooterLeft = footerRight ? Math.max(0, innerWidth - visibleWidth(footerRight) - 1) : innerWidth;
		const footerLeft = truncateToWidth(this.theme.fg("dim", footerLeftText), maxFooterLeft, "…");
		const footerGap = footerRight ? Math.max(1, innerWidth - visibleWidth(footerLeft) - visibleWidth(footerRight)) : 0;
		const footerLine = footerRight ? `${footerLeft}${" ".repeat(footerGap)}${footerRight}` : footerLeft;

		const lines: string[] = [
			this.ruleLine(innerWidth, "┌", "┐"),
			this.frameLine(headerLine, innerWidth),
			this.ruleLine(innerWidth, "├", "┤"),
		];

		for (const line of visibleTranscript) {
			lines.push(this.frameLine(line, innerWidth));
		}
		for (let i = 0; i < transcriptPadding; i++) {
			lines.push(this.frameLine("", innerWidth));
		}

		lines.push(this.ruleLine(innerWidth, "├", "┤"));
		lines.push(this.frameLine(statusContent, innerWidth));
		for (const editorLine of visibleEditorLines) {
			lines.push(`${this.theme.fg("borderMuted", "│")}${editorLine}${this.theme.fg("borderMuted", "│")}`);
		}
		lines.push(this.frameLine(footerLine, innerWidth));
		lines.push(this.ruleLine(innerWidth, "└", "┘"));

		return lines;
	}
}

export default function btwExtension(pi: ExtensionAPI) {
	let activeThread: BtwThread | null = null;
	let activeOverlay: OverlayState | null = null;
	let activeAbort: AbortController | null = null;
	let busyMode: BusyMode = "idle";
	let statusText = "Ready";
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;

	function clearRefreshTimer(): void {
		if (refreshTimer) {
			clearTimeout(refreshTimer);
			refreshTimer = null;
		}
	}

	function requestRender(throttled = false): void {
		if (!activeOverlay || activeOverlay.closed) {
			return;
		}
		if (!throttled) {
			clearRefreshTimer();
			activeOverlay.tui?.requestRender();
			return;
		}
		if (refreshTimer) {
			return;
		}
		refreshTimer = setTimeout(() => {
			refreshTimer = null;
			if (!activeOverlay || activeOverlay.closed) return;
			activeOverlay.tui?.requestRender();
		}, 16);
	}

	function setStatus(text: string, throttled = false): void {
		statusText = text;
		requestRender(throttled);
	}

	function createSnapshotThread(ctx: ExtensionContext): BtwThread {
		const projection = ctx.sessionManager.buildSessionProjection();
		return {
			capturedSessionId: ctx.sessionManager.getSessionId(),
			baseSystemPrompt: buildBtwSystemPrompt(ctx.getSystemPrompt()),
			baseMessages: convertToLlm(projection.messages),
			turns: [],
			pending: null,
		};
	}

	function abortActiveRequest(): void {
		if (activeAbort) {
			activeAbort.abort();
			activeAbort = null;
		}
	}

	function closeOverlay(): void {
		abortActiveRequest();
		clearRefreshTimer();
		const overlay = activeOverlay;
		activeOverlay = null;
		activeThread = null;
		busyMode = "idle";
		statusText = "Ready";
		if (overlay && !overlay.closed) {
			overlay.closed = true;
			overlay.done?.();
		}
	}

	function recordBtwUsage(
		ctx: ExtensionContext,
		capturedSessionId: string,
		message: AssistantMessage,
		note?: string,
	): void {
		if (ctx.sessionManager.getSessionId() !== capturedSessionId) {
			return;
		}
		if (!hasRecordedUsage(message.usage)) {
			return;
		}
		pi.appendUsage({
			kind: "btw",
			provider: message.provider,
			model: message.responseModel ?? message.model,
			usage: message.usage,
			...(note ? { note } : {}),
		});
	}

	function getTranscriptLines(width: number, theme: ExtensionContext["ui"]["theme"]): string[] {
		const thread = activeThread;
		if (!thread || (thread.turns.length === 0 && !thread.pending)) {
			return [theme.fg("dim", " Ephemeral side chat (main context snapshotted). Ask anything below.")];
		}

		const lines: string[] = [];
		const contentWidth = Math.max(12, width - 2);
		const pad = (line: string) => ` ${line}`;

		for (const turn of thread.turns) {
			for (const qLine of renderWrappedUserQuestion(turn.question, contentWidth, theme)) {
				lines.push(pad(qLine));
			}
			lines.push("");
			for (const mdLine of turn.markdown.render(contentWidth)) {
				lines.push(pad(mdLine));
			}
			lines.push("");
		}

		if (thread.pending) {
			const pending = thread.pending;
			for (const qLine of renderWrappedUserQuestion(pending.question, contentWidth, theme)) {
				lines.push(pad(qLine));
			}
			lines.push("");
			if (pending.answer) {
				for (const mdLine of pending.markdown.render(contentWidth)) {
					lines.push(pad(mdLine));
				}
			}
			if (pending.state === "thinking" && !pending.answer) {
				lines.push(pad(theme.fg("dim", "Thinking…")));
			} else if (pending.state === "streaming" && !pending.answer) {
				lines.push(pad(theme.fg("dim", "…")));
			} else if (pending.state === "aborted") {
				lines.push(pad(theme.fg("warning", "(aborted)")));
			} else if (pending.state === "error") {
				lines.push(pad(theme.fg("error", `Error: ${pending.error ?? "Request failed."}`)));
			}
		}

		while (lines.length > 0 && lines[lines.length - 1] === "") {
			lines.pop();
		}
		return lines;
	}

	async function sendQuestion(question: string): Promise<void> {
		const overlay = activeOverlay;
		const thread = activeThread;
		if (!overlay || overlay.closed || !thread) {
			return;
		}
		if (busyMode !== "idle") {
			setStatus("Wait for the current response or press Esc to abort.");
			return;
		}

		const ctx = overlay.ctx;
		const model = ctx.model;
		if (!model) {
			overlay.component?.setDraft(question);
			setStatus("No active model selected.");
			notify(ctx, "No active model selected.", "error");
			return;
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok === false) {
			overlay.component?.setDraft(question);
			setStatus(auth.error);
			notify(ctx, auth.error, "error");
			return;
		}

		const clamped = clampThinkingLevel(model, "low");
		const reasoning = clamped === "off" ? undefined : clamped;
		const now = Date.now();

		const messages: Message[] = [...thread.baseMessages];
		for (const turn of thread.turns) {
			messages.push({
				role: "user",
				content: [{ type: "text", text: turn.question }],
				timestamp: turn.timestamp,
			});
			messages.push(turn.assistantMessage);
		}
		messages.push({
			role: "user",
			content: [{ type: "text", text: question }],
			timestamp: now,
		});

		const pending: PendingTurn = {
			question,
			answer: "",
			markdown: createTurnMarkdown(""),
			state: reasoning ? "thinking" : "streaming",
		};
		thread.pending = pending;
		busyMode = "streaming";
		const controller = new AbortController();
		activeAbort = controller;
		setStatus(reasoning ? "Thinking…" : "Streaming…");

		try {
			const stream = ctx.modelRegistry.streamSimple(
				model,
				{
					systemPrompt: thread.baseSystemPrompt,
					messages,
				},
				{
					reasoning,
					signal: controller.signal,
				},
			);

			for await (const event of stream) {
				if (activeThread !== thread) {
					return;
				}
				switch (event.type) {
					case "thinking_start":
					case "thinking_delta":
						if (!pending.answer) {
							pending.state = "thinking";
							setStatus("Thinking…", true);
						}
						break;
					case "text_start":
					case "text_delta":
					case "text_end": {
						const text = extractText(event.partial.content);
						if (text !== pending.answer) {
							pending.answer = text;
							pending.markdown.setText(text);
						}
						pending.state = "streaming";
						setStatus("Streaming…", true);
						break;
					}
					default:
						break;
				}
			}

			const response = await stream.result();
			recordBtwUsage(ctx, thread.capturedSessionId, response);

			if (activeThread !== thread) {
				return;
			}

			if (response.stopReason === "aborted") {
				pending.state = "aborted";
				setStatus("Aborted. Ask another question or press Esc to close.");
				return;
			}

			if (response.stopReason === "error") {
				const message = response.errorMessage || "BTW request failed.";
				pending.state = "error";
				pending.error = message;
				setStatus("Request failed.");
				return;
			}

			const answer = extractText(response.content) || "(No text response)";
			pending.markdown.setText(answer);
			thread.turns.push({
				question,
				answer,
				assistantMessage: response,
				timestamp: now,
				markdown: pending.markdown,
			});
			thread.pending = null;
			setStatus("Ready");
		} catch (error) {
			if (activeThread !== thread) {
				return;
			}
			if (controller.signal.aborted) {
				pending.state = "aborted";
				setStatus("Aborted. Ask another question or press Esc to close.");
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			pending.state = "error";
			pending.error = message;
			setStatus("Request failed.");
		} finally {
			if (activeAbort === controller) {
				activeAbort = null;
			}
			if (activeThread === thread) {
				busyMode = "idle";
				requestRender();
			}
		}
	}

	async function summarizeAndInject(): Promise<void> {
		const overlay = activeOverlay;
		const thread = activeThread;
		if (!overlay || overlay.closed || !thread || thread.turns.length === 0) {
			closeOverlay();
			return;
		}
		if (busyMode !== "idle") {
			return;
		}

		const ctx = overlay.ctx;
		const model = ctx.model;
		if (!model) {
			setStatus("No active model selected.");
			notify(ctx, "No active model selected.", "error");
			return;
		}

		busyMode = "summarizing";
		const controller = new AbortController();
		activeAbort = controller;
		setStatus("Summarizing for main chat… (Esc to cancel)");

		try {
			const response = await ctx.modelRegistry
				.streamSimple(
					model,
					{
						systemPrompt: BTW_SUMMARY_PROMPT,
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: formatThreadForSummary(thread.turns) }],
								timestamp: Date.now(),
							},
						],
					},
					{ reasoning: undefined, signal: controller.signal },
				)
				.result();

			recordBtwUsage(ctx, thread.capturedSessionId, response, "summary");

			if (activeThread !== thread) {
				return;
			}

			if (response.stopReason === "aborted") {
				setStatus("Summary cancelled.");
				return;
			}
			if (response.stopReason === "error") {
				const message = response.errorMessage || "Summary request failed.";
				setStatus(`Summary failed: ${message}`);
				notify(ctx, message, "error");
				return;
			}

			const summary = extractText(response.content) || "(No summary generated)";
			const message = `Summary of my BTW side conversation:\n\n${summary}`;
			if (ctx.isIdle()) {
				pi.sendUserMessage(message);
			} else {
				pi.sendUserMessage(message, { deliverAs: "followUp" });
			}

			closeOverlay();
			notify(ctx, "Injected BTW summary into main chat.", "info");
		} catch (error) {
			if (activeThread !== thread) {
				return;
			}
			if (controller.signal.aborted) {
				setStatus("Summary cancelled.");
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			setStatus(`Summary failed: ${message}`);
			notify(ctx, message, "error");
		} finally {
			if (activeAbort === controller) {
				activeAbort = null;
			}
			if (activeThread === thread) {
				busyMode = "idle";
				requestRender();
			}
		}
	}

	function resetCurrentThread(): void {
		const overlay = activeOverlay;
		if (!overlay || overlay.closed) {
			return;
		}
		abortActiveRequest();
		busyMode = "idle";
		activeThread = createSnapshotThread(overlay.ctx);
		overlay.component?.clearExitConfirm();
		overlay.component?.scrollToBottom();
		setStatus("Fresh snapshot ready.");
	}

	function openOverlay(ctx: ExtensionCommandContext, initialQuestion?: string): void {
		if (activeOverlay && !activeOverlay.closed) {
			activeOverlay.ctx = ctx;
			activeOverlay.handle?.setHidden(false);
			activeOverlay.handle?.focus();
			if (initialQuestion) {
				if (busyMode === "idle") {
					void sendQuestion(initialQuestion);
				} else {
					activeOverlay.component?.setDraft(initialQuestion);
					setStatus("Still streaming — draft placed in editor.");
				}
			}
			return;
		}

		activeThread = createSnapshotThread(ctx);
		busyMode = "idle";
		statusText = "Ready";

		const overlayState: OverlayState = { ctx, closed: false };
		activeOverlay = overlayState;

		void ctx.ui
			.custom<void>(
				async (tui, theme, keybindings, done) => {
					overlayState.tui = tui;
					overlayState.done = () => done();

					const component = new BtwOverlay(tui, theme, keybindings, {
						getHeaderRight: () => {
							const model = overlayState.ctx.model;
							if (!model) return "no model";
							const reasoning = clampThinkingLevel(model, "low");
							return reasoning === "off" ? model.id : `${model.id} · ${reasoning}`;
						},
						getTranscript: (width, t) => getTranscriptLines(width, t),
						getStatus: () => statusText,
						getBusyMode: () => busyMode,
						hasTurns: () => (activeThread?.turns.length ?? 0) > 0,
						onSubmitQuestion: (question) => {
							void sendQuestion(question);
						},
						onAbort: () => {
							abortActiveRequest();
						},
						onReset: () => {
							resetCurrentThread();
						},
						onDiscard: () => {
							closeOverlay();
						},
						onInject: () => {
							void summarizeAndInject();
						},
					});

					component.focused = true;
					overlayState.component = component;

					if (overlayState.closed) {
						done();
					} else if (initialQuestion) {
						void sendQuestion(initialQuestion);
					}

					return component;
				},
				{
					overlay: true,
					overlayOptions: {
						width: "82%",
						minWidth: 64,
						maxHeight: "80%",
						anchor: "center",
						margin: { top: 1, bottom: 1, left: 2, right: 2 },
					},
					onHandle: (handle) => {
						overlayState.handle = handle;
						if (overlayState.closed) {
							overlayState.done?.();
							return;
						}
						handle.focus();
					},
				},
			)
			.catch((error) => {
				if (activeOverlay === overlayState) {
					closeOverlay();
				}
				notify(ctx, error instanceof Error ? error.message : String(error), "error");
			});
	}

	pi.registerCommand("btw", {
		description: "Open an ephemeral BTW side chat. `/btw <question>` asks immediately.",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				notify(ctx, "/btw requires interactive TUI mode.", "error");
				return;
			}

			const question = (args ?? "").trim();
			openOverlay(ctx, question || undefined);
		},
	});

	pi.on("session_start", async () => {
		closeOverlay();
	});

	pi.on("session_tree", async () => {
		closeOverlay();
	});

	pi.on("session_shutdown", async () => {
		closeOverlay();
	});
}
