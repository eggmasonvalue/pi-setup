import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, KeybindingsManager, Theme, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	Text,
	truncateToWidth,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

/**
 * ask-user-questions tool
 *
 * Batch-collect answers for related questions with a per-question Note field always shown.
 * Uses a single custom TUI component so Answer + Note are visible together.
 *
 * Registered as `exposure: "model-only"` and `executionMode: "sequential"` so codemode
 * scripts cannot invoke interactive UI and parallel tool calls cannot race on `ctx.ui.custom()`.
 */

type QuestionType = "select" | "multiselect" | "inline";

interface Question {
	id: string;
	question: string;
	type: QuestionType;
	placeholder?: string;
	options?: string[];
	required?: boolean;
	context?: string;
	notePrompt?: string;
	notePlaceholder?: string;
}

interface Answer {
	id: string;
	question: string;
	type: QuestionType;
	answer: string | string[];
	note?: string;
	cancelled: boolean;
}

interface AskUserQuestionsDetails {
	title: string;
	answers: Answer[];
	allAnswered: boolean;
	skippedCount: number;
	notesProvidedCount: number;
	cancelled: boolean;
	cancelledAtIndex: number;
}

interface Draft {
	answerText: string;
	noteText: string;
	selectedIndex: number | null;
	selectedIndices: number[];
}

interface UIResult {
	cancelled: boolean;
	cancelledAtIndex: number;
	answers: Answer[];
}

function isRequired(q: Question): boolean {
	return q.required !== false;
}

function answerMissing(q: Question, draft: Draft): boolean {
	if (!isRequired(q)) return false;
	if (q.type === "inline") return draft.answerText.trim().length === 0;
	if (q.type === "select") return draft.selectedIndex === null;
	if (q.type === "multiselect") return draft.selectedIndices.length === 0;
	return true;
}

function materializeAnswer(q: Question, draft: Draft): Answer {
	const note = draft.noteText.trim();
	let answer: string | string[] = "[skipped]";
	let cancelled = true;

	if (q.type === "inline") {
		const value = draft.answerText.trim();
		if (value.length > 0) {
			answer = value;
			cancelled = false;
		} else if (!isRequired(q)) {
			answer = "[skipped]";
			cancelled = false;
		}
	} else if (q.type === "select") {
		const options = q.options ?? [];
		if (draft.selectedIndex !== null && draft.selectedIndex >= 0 && draft.selectedIndex < options.length) {
			answer = options[draft.selectedIndex]!;
			cancelled = false;
		} else if (!isRequired(q)) {
			answer = "[skipped]";
			cancelled = false;
		}
	} else if (q.type === "multiselect") {
		const options = q.options ?? [];
		const selected = draft.selectedIndices
			.filter((idx) => idx >= 0 && idx < options.length)
			.sort((a, b) => a - b)
			.map((idx) => options[idx]!);
		if (selected.length > 0) {
			answer = selected;
			cancelled = false;
		} else if (!isRequired(q)) {
			answer = [];
			cancelled = false;
		}
	}

	return {
		id: q.id,
		question: q.question,
		type: q.type,
		answer,
		note: note.length > 0 ? note : undefined,
		cancelled,
	};
}

function reuseText(context: ToolRenderContext, content: string): Text {
	const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
	component.setText(content);
	return component;
}

class QuestionsComponent implements Component, Focusable {
	private readonly drafts: Draft[];
	private readonly optionCursor: number[];
	private currentIndex = 0;
	private focus: "answer" | "note" = "answer";
	private componentFocused = false;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	private statusLine: { text: string; level: "info" | "warning" } | null = null;

	private activeInput: Input | null = null;
	private inputBinding: { questionIndex: number; field: "answer" | "note" } | null = null;
	private inputActionHandled = false;
	private finished = false;
	private readonly onAbort?: () => void;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly kb: KeybindingsManager,
		private readonly done: (result: UIResult) => void,
		private readonly title: string,
		private readonly description: string | undefined,
		private readonly items: Question[],
		private readonly signal: AbortSignal | undefined,
	) {
		this.drafts = items.map(() => ({
			answerText: "",
			noteText: "",
			selectedIndex: null,
			selectedIndices: [],
		}));
		this.optionCursor = items.map(() => 0);

		if (signal) {
			this.onAbort = () => this.cancel();
			if (signal.aborted) {
				this.cancel();
			} else {
				signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}

		this.bindInput();
	}

	get focused(): boolean {
		return this.componentFocused;
	}

	set focused(value: boolean) {
		this.componentFocused = value;
		if (this.activeInput) this.activeInput.focused = value;
	}

	dispose(): void {
		if (this.signal && this.onAbort) {
			this.signal.removeEventListener("abort", this.onAbort);
		}
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		// Rebuild activeInput so theme changes refresh baked prompt ANSI colors.
		if (this.inputBinding) {
			this.saveInputToDraft();
			const binding = this.inputBinding;
			this.inputBinding = null;
			this.activeInput = null;
			this.createInputFor(binding);
		}
	}

	private refresh(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.tui.requestRender();
	}

	private desiredBinding(): { questionIndex: number; field: "answer" | "note" } | null {
		const q = this.items[this.currentIndex]!;
		if (this.focus === "note") return { questionIndex: this.currentIndex, field: "note" };
		if (q.type === "inline") return { questionIndex: this.currentIndex, field: "answer" };
		return null;
	}

	private saveInputToDraft(): void {
		if (!this.inputBinding || !this.activeInput) return;
		const text = this.activeInput.getValue();
		const draft = this.drafts[this.inputBinding.questionIndex]!;
		if (this.inputBinding.field === "answer") {
			draft.answerText = text;
		} else {
			draft.noteText = text;
		}
	}

	private createInputFor(binding: { questionIndex: number; field: "answer" | "note" }): void {
		const q = this.items[binding.questionIndex]!;
		const draft = this.drafts[binding.questionIndex]!;
		const isNote = binding.field === "note";
		const nextText = isNote ? draft.noteText : draft.answerText;
		const input = new Input({
			prompt: isNote ? this.theme.fg("accent", this.theme.bold("Note: ")) : this.theme.fg("accent", "▸ "),
			placeholder: isNote
				? (q.notePlaceholder ?? q.notePrompt ?? "(optional)")
				: (q.placeholder ?? "Type your answer..."),
			placeholderStyle: (t) => this.theme.fg("dim", t),
		});
		input.setValue(nextText);
		input.focused = this.componentFocused;
		input.onSubmit = () => {
			this.inputActionHandled = true;
			this.advanceOrSubmit();
		};
		input.onEscape = () => {
			this.inputActionHandled = true;
			this.cancel();
		};
		this.inputBinding = binding;
		this.activeInput = input;
	}

	private bindInput(): void {
		const target = this.desiredBinding();
		const isSameBinding =
			target &&
			this.inputBinding &&
			target.questionIndex === this.inputBinding.questionIndex &&
			target.field === this.inputBinding.field;

		if (!isSameBinding) {
			this.saveInputToDraft();
			if (target) {
				this.createInputFor(target);
			} else {
				this.inputBinding = null;
				this.activeInput = null;
			}
		} else if (this.activeInput) {
			this.activeInput.focused = this.componentFocused;
		}
	}

	private isComplete(index: number): boolean {
		return !answerMissing(this.items[index]!, this.drafts[index]!);
	}

	private firstIncompleteIndex(): number {
		for (let i = 0; i < this.items.length; i++) {
			if (answerMissing(this.items[i]!, this.drafts[i]!)) return i;
		}
		return -1;
	}

	private materializeAllAnswers(): Answer[] {
		return this.items.map((q, i) => materializeAnswer(q, this.drafts[i]!));
	}

	private finish(result: UIResult): void {
		if (this.finished) return;
		this.finished = true;
		this.dispose();
		this.done(result);
	}

	private cancel(): void {
		this.saveInputToDraft();
		this.finish({
			cancelled: true,
			cancelledAtIndex: this.currentIndex,
			answers: this.materializeAllAnswers(),
		});
	}

	private trySubmit(): void {
		this.saveInputToDraft();
		const missingIdx = this.firstIncompleteIndex();
		if (missingIdx !== -1) {
			this.currentIndex = missingIdx;
			this.focus = "answer";
			this.statusLine = {
				level: "warning",
				text: "Please complete all required answers before submit.",
			};
			this.bindInput();
			this.refresh();
			return;
		}

		this.finish({
			cancelled: false,
			cancelledAtIndex: -1,
			answers: this.materializeAllAnswers(),
		});
	}

	private advanceOrSubmit(): void {
		this.saveInputToDraft();
		const q = this.items[this.currentIndex]!;
		if (answerMissing(q, this.drafts[this.currentIndex]!)) {
			this.focus = "answer";
			this.statusLine = {
				level: "warning",
				text:
					q.type === "multiselect"
						? "Select at least one option with Space (or 1-9)."
						: "This question is required.",
			};
			this.bindInput();
			this.refresh();
			return;
		}

		if (this.currentIndex < this.items.length - 1) {
			this.currentIndex += 1;
			this.focus = "answer";
			this.statusLine = null;
			this.bindInput();
			this.refresh();
			return;
		}

		this.trySubmit();
	}

	private moveQuestion(delta: number): void {
		this.saveInputToDraft();
		const next = Math.max(0, Math.min(this.items.length - 1, this.currentIndex + delta));
		if (next === this.currentIndex) return;
		this.currentIndex = next;
		this.focus = "answer";
		this.statusLine = null;
		this.bindInput();
		this.refresh();
	}

	handleInput(data: string): void {
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}

		// Ctrl+P / Ctrl+N always switch questions; Alt+Left / Alt+Right only when not in text input
		// so word-navigation inside Input keeps working.
		if (matchesKey(data, Key.ctrl("p")) || (!this.activeInput && matchesKey(data, Key.alt("left")))) {
			this.moveQuestion(-1);
			return;
		}

		if (matchesKey(data, Key.ctrl("n")) || (!this.activeInput && matchesKey(data, Key.alt("right")))) {
			this.moveQuestion(1);
			return;
		}

		if (matchesKey(data, Key.ctrl("s"))) {
			this.trySubmit();
			return;
		}

		if (this.kb.matches(data, "tui.input.tab") || matchesKey(data, Key.shift("tab"))) {
			this.saveInputToDraft();
			this.focus = this.focus === "answer" ? "note" : "answer";
			this.statusLine = null;
			this.bindInput();
			this.refresh();
			return;
		}

		const q = this.items[this.currentIndex]!;
		const d = this.drafts[this.currentIndex]!;

		if ((q.type === "select" || q.type === "multiselect") && this.focus === "answer") {
			const options = q.options ?? [];
			if (options.length === 0) {
				this.statusLine = { level: "warning", text: "No options available for this question." };
				this.refresh();
				return;
			}

			if (this.kb.matches(data, "tui.select.up")) {
				this.optionCursor[this.currentIndex] =
					this.optionCursor[this.currentIndex]! <= 0 ? options.length - 1 : this.optionCursor[this.currentIndex]! - 1;
				this.statusLine = null;
				this.refresh();
				return;
			}

			if (this.kb.matches(data, "tui.select.down")) {
				this.optionCursor[this.currentIndex] = (this.optionCursor[this.currentIndex]! + 1) % options.length;
				this.statusLine = null;
				this.refresh();
				return;
			}

			if (matchesKey(data, Key.space)) {
				const cursor = this.optionCursor[this.currentIndex]!;
				if (q.type === "multiselect") {
					d.selectedIndices = d.selectedIndices.includes(cursor)
						? d.selectedIndices.filter((idx) => idx !== cursor)
						: [...d.selectedIndices, cursor].sort((a, b) => a - b);
				} else {
					d.selectedIndex = cursor;
				}
				this.statusLine = null;
				this.refresh();
				return;
			}

			if (this.kb.matches(data, "tui.select.confirm")) {
				if (q.type === "select") {
					d.selectedIndex = this.optionCursor[this.currentIndex]!;
				}
				this.advanceOrSubmit();
				return;
			}

			if (/^[1-9]$/.test(data)) {
				const idx = Number(data) - 1;
				if (idx < options.length) {
					this.optionCursor[this.currentIndex] = idx;
					if (q.type === "multiselect") {
						d.selectedIndices = d.selectedIndices.includes(idx)
							? d.selectedIndices.filter((x) => x !== idx)
							: [...d.selectedIndices, idx].sort((a, b) => a - b);
					} else {
						d.selectedIndex = idx;
					}
					this.statusLine = null;
					this.refresh();
					return;
				}
			}

			if ((matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) && !isRequired(q)) {
				if (q.type === "multiselect") d.selectedIndices = [];
				else d.selectedIndex = null;
				this.statusLine = null;
				this.refresh();
				return;
			}

			return;
		}

		if (this.activeInput) {
			this.inputActionHandled = false;
			this.activeInput.handleInput(data);
			if (!this.inputActionHandled) {
				this.saveInputToDraft();
				this.statusLine = null;
				this.refresh();
			}
		}
	}

	private questionLabel(q: Question, idx: number): string {
		const raw = q.id?.trim() ? q.id.trim() : `Q${idx + 1}`;
		return truncateToWidth(raw, 16, "");
	}

	private addWrappedWithPrefix(lines: string[], prefix: string, text: string, renderWidth: number): void {
		const prefixWidth = visibleWidth(prefix);
		if (prefixWidth >= renderWidth) {
			lines.push(...wrapTextWithAnsi(`${prefix}${text}`, renderWidth));
			return;
		}

		const wrapped = wrapTextWithAnsi(text, Math.max(1, renderWidth - prefixWidth));
		const continuationPrefix = " ".repeat(prefixWidth);
		for (let i = 0; i < wrapped.length; i++) {
			lines.push(`${i === 0 ? prefix : continuationPrefix}${wrapped[i]}`);
		}
	}

	private renderRule(width: number, left?: string, right?: string): string {
		const dash = (n: number) => (n > 0 ? this.theme.fg("accent", "─".repeat(n)) : "");
		if (!left && !right) return dash(width);

		const rightPart = right ? ` ${right} ` : "";
		const rightW = visibleWidth(rightPart);
		const rightTail = right ? 1 : 0;
		const leftLead = 1;

		const maxLeftSpace = Math.max(0, width - leftLead - rightW - rightTail - 2);
		const leftTrimmed = left && maxLeftSpace > 0 ? truncateToWidth(left, maxLeftSpace, "…") : "";
		const leftPart = leftTrimmed ? ` ${leftTrimmed} ` : "";
		const leftW = visibleWidth(leftPart);

		const fill = Math.max(0, width - leftLead - leftW - rightW - rightTail);
		return truncateToWidth(`${dash(leftLead)}${leftPart}${dash(fill)}${rightPart}${dash(rightTail)}`, width, "");
	}

	private renderActiveInputRow(renderWidth: number): string {
		if (!this.activeInput) return "";
		if (renderWidth <= 1) {
			const [row] = this.activeInput.render(1);
			return truncateToWidth(row ?? "", renderWidth, "");
		}
		const [row] = this.activeInput.render(renderWidth - 1);
		return ` ${row ?? ""}`;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		const renderWidth = Math.max(1, width);
		const lines: string[] = [];
		const q = this.items[this.currentIndex]!;
		const d = this.drafts[this.currentIndex]!;

		const progress =
			this.items.length > 1 ? this.theme.fg("muted", `${this.currentIndex + 1}/${this.items.length}`) : undefined;
		lines.push(this.renderRule(renderWidth, this.theme.fg("accent", this.theme.bold(this.title)), progress));

		if (this.description) {
			this.addWrappedWithPrefix(lines, " ", this.theme.fg("muted", this.description), renderWidth);
		}

		if (this.items.length > 1) {
			const tabs: string[] = [];
			for (let i = 0; i < this.items.length; i++) {
				const item = this.items[i]!;
				const active = i === this.currentIndex;
				const complete = this.isComplete(i);
				const token = ` ${complete ? "■" : "□"} ${this.questionLabel(item, i)} `;
				const styled = active
					? this.theme.bg("selectedBg", this.theme.fg("text", token))
					: this.theme.fg(complete ? "success" : "muted", token);
				tabs.push(styled);
			}
			this.addWrappedWithPrefix(lines, " ", tabs.join(" "), renderWidth);
		}

		if (this.description || this.items.length > 1) {
			lines.push("");
		}

		const questionLine = isRequired(q)
			? this.theme.fg("text", this.theme.bold(q.question))
			: `${this.theme.fg("text", this.theme.bold(q.question))} ${this.theme.fg("dim", "[optional]")}`;
		this.addWrappedWithPrefix(lines, " ", questionLine, renderWidth);

		if (q.context) {
			this.addWrappedWithPrefix(lines, "   ", this.theme.fg("muted", q.context), renderWidth);
		}

		if (q.type === "select" || q.type === "multiselect") {
			const opts = q.options ?? [];
			for (let i = 0; i < opts.length; i++) {
				const label = opts[i]!;
				const cursor = this.focus === "answer" && this.optionCursor[this.currentIndex] === i;
				const selected = q.type === "multiselect" ? d.selectedIndices.includes(i) : d.selectedIndex === i;
				const prefix = cursor ? this.theme.fg("accent", " ▸ ") : "   ";
				const marker = q.type === "multiselect" ? (selected ? "☑" : "☐") : selected ? "●" : "○";
				const color = cursor ? "accent" : selected ? "success" : "text";
				this.addWrappedWithPrefix(lines, prefix, this.theme.fg(color, `${marker} ${i + 1}. ${label}`), renderWidth);
			}
		} else if (this.focus === "answer" && this.activeInput) {
			lines.push(this.renderActiveInputRow(renderWidth));
		} else {
			const preview =
				d.answerText.trim().length > 0
					? this.theme.fg("text", d.answerText)
					: this.theme.fg("dim", q.placeholder ?? "(no answer yet)");
			lines.push(truncateToWidth(` ${this.theme.fg("muted", "▸ ")}${preview}`, renderWidth, "…"));
		}

		lines.push("");

		if (this.focus === "note" && this.activeInput) {
			lines.push(this.renderActiveInputRow(renderWidth));
		} else {
			const noteEmptyHint =
				q.notePrompt || q.notePlaceholder
					? `${q.notePrompt ?? q.notePlaceholder} (Tab)`
					: "(optional — Tab to add)";
			const noteBody =
				d.noteText.trim().length > 0 ? this.theme.fg("text", d.noteText) : this.theme.fg("dim", noteEmptyHint);
			lines.push(truncateToWidth(` ${this.theme.fg("muted", "Note: ")}${noteBody}`, renderWidth, "…"));
		}

		if (this.statusLine) {
			this.addWrappedWithPrefix(
				lines,
				" ",
				this.statusLine.level === "warning"
					? this.theme.fg("warning", this.statusLine.text)
					: this.theme.fg("muted", this.statusLine.text),
				renderWidth,
			);
		}

		const isLast = this.currentIndex === this.items.length - 1;
		const multi = this.items.length > 1;
		const enterLabel = isLast ? "Enter submit" : "Enter next";
		const hints: string[] = [];

		if (this.focus === "answer" && q.type === "select") {
			hints.push(multi ? "↑↓ pick" : "↑↓/1-9 pick", "Space select", enterLabel, "Tab note");
			if (!isRequired(q) && d.selectedIndex !== null) hints.push("Del clear");
		} else if (this.focus === "answer" && q.type === "multiselect") {
			hints.push("Space/1-9 toggle", enterLabel, "Tab note");
			if (!isRequired(q) && d.selectedIndices.length > 0) hints.push("Del clear");
		} else {
			hints.push(enterLabel, this.focus === "note" ? "Tab answer" : "Tab note");
		}

		if (multi) hints.push("^P/^N");
		if (!isLast) hints.push("^S submit");
		hints.push(multi && !isLast ? "Esc" : "Esc cancel");

		lines.push(this.renderRule(renderWidth, this.theme.fg("dim", hints.join(" • "))));

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}

export default function askUserQuestionsExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user_questions",
		label: "Ask User Questions",
		description:
			"Batch-ask multiple related questions with context. Always includes a per-question Note field for nuanced answers.",
		promptSnippet: "Ask the user for information using batch question collection.",
		promptGuidelines: [
			"Use ask_user_questions when you need multiple missing inputs from the user.",
			"Ask one concise batch and use Note fields for nuances.",
		],
		exposure: "model-only",
		executionMode: "sequential",
		annotations: {
			readOnlyHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			title: Type.String({
				description: "Title for the question batch (e.g., 'Research Parameters')",
			}),
			questions: Type.Array(
				Type.Object({
					id: Type.String({
						description: "Unique identifier for the question (e.g., 'q_company_name')",
					}),
					question: Type.String({
						description: "The question to ask",
					}),
					type: StringEnum(["select", "multiselect", "inline"] as const, {
						description:
							"Question type: 'select' (single choice), 'multiselect' (multiple choices), 'inline' (text input)",
					}),
					placeholder: Type.Optional(
						Type.String({
							description: "Placeholder text for input fields",
						}),
					),
					options: Type.Optional(
						Type.Array(Type.String(), {
							description: "Options for select-type questions",
						}),
					),
					required: Type.Optional(
						Type.Boolean({
							description: "Whether the primary answer is required",
							default: true,
						}),
					),
					context: Type.Optional(
						Type.String({
							description: "Help text/clarification for the question (shown to user)",
						}),
					),
					notePrompt: Type.Optional(
						Type.String({
							description: "Custom prompt shown for the Note field",
						}),
					),
					notePlaceholder: Type.Optional(
						Type.String({
							description: "Placeholder text for the Note field",
						}),
					),
				}),
				{ minItems: 1 },
			),
			description: Type.Optional(
				Type.String({
					description: "Description of why these questions are being asked",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { title, questions, description } = params;
			const items = questions as Question[];

			if (ctx.mode !== "tui") {
				throw new Error("ask_user_questions requires TUI mode (ctx.ui.custom).");
			}

			if (items.length === 0) {
				return {
					content: [{ type: "text", text: "No questions provided." }],
					details: {
						title,
						answers: [],
						allAnswered: true,
						skippedCount: 0,
						notesProvidedCount: 0,
						cancelled: false,
						cancelledAtIndex: -1,
					} satisfies AskUserQuestionsDetails,
				};
			}

			for (const q of items) {
				if ((q.type === "select" || q.type === "multiselect") && (!q.options || q.options.length === 0)) {
					throw new Error(`${q.type} question '${q.id}' is missing options.`);
				}
			}

			const effectiveSignal = signal ?? ctx.signal;
			if (effectiveSignal?.aborted) {
				return {
					content: [{ type: "text", text: "Cancelled ask_user_questions." }],
					details: {
						title,
						answers: [],
						allAnswered: false,
						skippedCount: items.length,
						notesProvidedCount: 0,
						cancelled: true,
						cancelledAtIndex: 0,
					} satisfies AskUserQuestionsDetails,
				};
			}

			onUpdate?.({
				content: [{ type: "text", text: `Collecting answers for: ${title}` }],
				details: {
					title,
					answers: [],
					allAnswered: false,
					skippedCount: 0,
					notesProvidedCount: 0,
					cancelled: false,
					cancelledAtIndex: -1,
				} satisfies AskUserQuestionsDetails,
			});

			const result = await ctx.ui.custom<UIResult>(
				(tui, theme, kb, done) =>
					new QuestionsComponent(tui, theme, kb, done, title, description, items, effectiveSignal),
				{
					blocked: { kind: "question", message: title },
				},
			);

			if (result.cancelled) {
				return {
					content: [{ type: "text", text: "User cancelled ask_user_questions." }],
					details: {
						title,
						answers: result.answers,
						allAnswered: false,
						skippedCount: result.answers.filter((a) => a.cancelled).length,
						notesProvidedCount: result.answers.filter((a) => Boolean(a.note)).length,
						cancelled: true,
						cancelledAtIndex: result.cancelledAtIndex,
					} satisfies AskUserQuestionsDetails,
				};
			}

			const answers = result.answers;
			const resultLines: string[] = [`Answers for: ${title}`, ""];

			for (const ans of answers) {
				const formattedAnswer = Array.isArray(ans.answer)
					? ans.answer.length > 0
						? ans.answer.join(", ")
						: "[skipped]"
					: String(ans.answer);
				resultLines.push(`- **${ans.question}** (\`${ans.id}\`)`);
				resultLines.push(`  Answer: ${formattedAnswer}`);
				if (ans.note) {
					resultLines.push(`  Note: ${ans.note}`);
				}
			}

			return {
				content: [{ type: "text", text: resultLines.join("\n") }],
				details: {
					title,
					answers,
					allAnswered: true,
					skippedCount: 0,
					notesProvidedCount: answers.filter((a) => Boolean(a.note)).length,
					cancelled: false,
					cancelledAtIndex: -1,
				} satisfies AskUserQuestionsDetails,
			};
		},

		renderCall(args, theme, context) {
			const title = typeof args.title === "string" ? args.title : "Questions";
			const qs = Array.isArray(args.questions) ? args.questions : [];
			let text = theme.fg("toolTitle", theme.bold("ask_user_questions "));
			text += theme.fg("accent", title);
			text += theme.fg("dim", ` (${qs.length} question${qs.length === 1 ? "" : "s"})`);
			return reuseText(context, text);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) {
				return reuseText(context, theme.fg("warning", "Waiting for user answers..."));
			}
			const details = result.details as AskUserQuestionsDetails | undefined;
			if (!details) {
				const text = result.content[0];
				const raw = text?.type === "text" ? text.text : "";
				return reuseText(context, context.isError ? theme.fg("error", raw) : raw);
			}
			if (details.cancelled) {
				return reuseText(context, theme.fg("warning", "Cancelled"));
			}

			const answered = details.answers.filter((a) => !a.cancelled).length;
			const notesSuffix = details.notesProvidedCount > 0 ? `, ${details.notesProvidedCount} note(s)` : "";
			let header = theme.fg("success", `✓ ${answered}/${details.answers.length} answered`) + theme.fg("dim", notesSuffix);

			if (!expanded) {
				if (details.answers.length > 0) {
					header += ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`;
				}
				return reuseText(context, header);
			}

			const lines = [header];
			for (const ans of details.answers) {
				const marker = ans.cancelled ? theme.fg("dim", "⊘") : theme.fg("success", "✓");
				const formattedAnswer = Array.isArray(ans.answer)
					? ans.answer.length > 0
						? ans.answer.join(", ")
						: "[skipped]"
					: ans.answer;
				lines.push(`${marker} ${theme.fg("accent", ans.question)}: ${theme.fg("text", formattedAnswer)}`);
				if (ans.note) {
					lines.push(`  ${theme.fg("muted", `Note: ${ans.note}`)}`);
				}
			}
			return reuseText(context, lines.join("\n"));
		},
	});
}
