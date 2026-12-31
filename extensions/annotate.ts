import {
	getAgentDir,
	getMarkdownTheme,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	Editor,
	type EditorTheme,
	Key,
	Markdown,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/**
 * Annotate an assistant message in a formatted TUI overlay (`/annotate [n]` or `ctrl+shift+a`).
 *
 * - Renders the message through Pi's `Markdown` component so headings, code blocks,
 *   tables, bold/italic, and lists match the main transcript.
 * - Supports line/span annotations (`v` span, `i`/`a`/`Enter` note, `o` swap span ends)
 *   plus one optional general summary message for the whole batch (`m`).
 * - Keeps annotations sorted in document order, supports jumping between them (`n`/`N`,
 *   `Tab`/`Shift+Tab`), undo (`u`), and switching target assistant messages (`[`/`]`).
 * - Uses wrapping `Editor` input (`Enter` saves, `Shift+Enter` inserts newline, `Esc` cancels).
 * - Sends the batch with `Ctrl+S` (consistent with `ask_user_questions`).
 * - Preserves unsent work per assistant message as an in-memory draft if closed with `Esc`
 *   and re-anchors annotations cleanly if the terminal width changes.
 *
 * Originally inspired by `patelparth3/pi-annotations` (MIT), brought in-house and
 * redesigned for Pi 1.6+. See `docs/extensions/annotate.md`.
 */

export interface AssistantTarget {
	id: string;
	text: string;
}

export interface Annotation {
	start: number; // rendered row index, inclusive
	end: number; // rendered row index, inclusive
	quoteLines: string[]; // plain-text anchor lines captured when annotated
	note: string;
}

export interface AnnotationBatch {
	summary?: string;
	annotations: Annotation[];
}

export interface Draft {
	summary: string;
	annotations: Annotation[];
	cursor: number;
	width: number;
	rowCount?: number;
}

interface UndoSnapshot {
	summary: string;
	annotations: Annotation[];
	width: number;
	rowCount: number;
}

type Mode = "nav" | "span" | "note" | "summary";

const GUTTER = 4;
const BODY_START_Y = 3; // top border, title, divider
const MAX_QUOTE_LINES = 4;
const MAX_QUOTE_CHARS = 300;
const MAX_QUOTE_LINE_CHARS = 200;
const MAX_UNDO_DEPTH = 30;

function cloneAnnotations(annotations: readonly Annotation[]): Annotation[] {
	return annotations.map((a) => ({ ...a, quoteLines: [...a.quoteLines] }));
}

function sortAnnotations(annotations: Annotation[]): Annotation[] {
	return [...annotations].sort((a, b) => a.start - b.start || a.end - b.end);
}

function capQuoteLine(line: string): string {
	return line.length > MAX_QUOTE_LINE_CHARS ? `${line.slice(0, MAX_QUOTE_LINE_CHARS)} …` : line;
}

function trimQuoteLines(rawLines: string[]): string[] {
	// Trim leading/trailing blank lines inside a span if non-empty content exists.
	let first = 0;
	let last = rawLines.length - 1;
	while (first <= last && rawLines[first]!.trim() === "") first++;
	while (last >= first && rawLines[last]!.trim() === "") last--;
	const span = first <= last ? rawLines.slice(first, last + 1) : rawLines;

	const totalChars = span.reduce((n, l) => n + l.length, 0);
	if (span.length <= MAX_QUOTE_LINES && totalChars <= MAX_QUOTE_CHARS) {
		return span.map(capQuoteLine);
	}
	if (span.length >= 3) {
		return [capQuoteLine(span[0]!), capQuoteLine(span[1]!), "…", capQuoteLine(span[span.length - 1]!)];
	}
	return span.map(capQuoteLine);
}

export function formatAnnotationBatch(batch: AnnotationBatch): string {
	const parts: string[] = [];
	const summary = batch.summary?.trim();

	if (summary) {
		parts.push(summary);
	}

	if (batch.annotations.length > 0) {
		const comments = batch.annotations
			.map((a, i) => {
				const prefix = batch.annotations.length > 1 ? `[${i + 1}]\n` : "";
				const trimmed = trimQuoteLines(a.quoteLines);
				if (trimmed.every((l) => l.trim() === "")) {
					return `${prefix}${a.note}`;
				}
				const quote = trimmed.map((l) => (l === "" ? ">" : `> ${l}`)).join("\n");
				// Blank line after the blockquote is required by CommonMark/GFM; without it,
				// plain-text notes become lazy continuation lines rendered inside the quote.
				return `${prefix}${quote}\n\n${a.note}`;
			})
			.join("\n\n");
		parts.push(comments);
	}

	return parts.join("\n\n");
}

function normalizeAnchorText(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

/**
 * Re-map saved annotation row indices onto newly wrapped `plainRows` after a
 * terminal width change (or when restoring a draft from a different width).
 * Preserves each annotation's captured `quoteLines`.
 */
export function reanchorAnnotations(
	annotations: readonly Annotation[],
	plainRows: readonly string[],
	oldRowCount?: number,
): Annotation[] {
	if (annotations.length === 0) return [];
	const maxRow = Math.max(0, plainRows.length - 1);
	const oldMax = oldRowCount && oldRowCount > 1 ? oldRowCount - 1 : 0;

	const rowSpans: Array<{ start: number; end: number; row: number }> = [];
	let joined = "";
	for (let row = 0; row < plainRows.length; row++) {
		const norm = normalizeAnchorText(plainRows[row]!);
		if (!norm) continue;
		if (joined.length > 0) joined += " ";
		const start = joined.length;
		joined += norm;
		rowSpans.push({ start, end: joined.length, row });
	}

	const rowAtOffset = (offset: number): number => {
		for (const span of rowSpans) {
			if (offset < span.end) return span.row;
		}
		return rowSpans.length > 0 ? rowSpans[rowSpans.length - 1]!.row : 0;
	};

	return annotations.map((a) => {
		const needle = normalizeAnchorText(a.quoteLines.join(" "));
		if (needle && joined) {
			let bestStart = -1;
			let bestEnd = -1;
			let bestDist = Number.POSITIVE_INFINITY;
			let from = 0;
			while (from <= joined.length - needle.length) {
				const idx = joined.indexOf(needle, from);
				if (idx < 0) break;
				const startRow = rowAtOffset(idx);
				const endRow = rowAtOffset(idx + needle.length - 1);
				const dist =
					oldMax > 0 && maxRow > 0
						? Math.abs(startRow / maxRow - a.start / oldMax)
						: Math.abs(startRow - a.start);
				if (dist < bestDist) {
					bestDist = dist;
					bestStart = startRow;
					bestEnd = endRow;
				}
				from = idx + 1;
			}
			if (bestStart >= 0) {
				return {
					...a,
					start: bestStart,
					end: Math.max(bestStart, bestEnd),
					quoteLines: [...a.quoteLines],
				};
			}
		}

		const clampedStart = Math.max(0, Math.min(a.start, maxRow));
		const clampedEnd = Math.max(clampedStart, Math.min(a.end, maxRow));
		return {
			...a,
			start: clampedStart,
			end: clampedEnd,
			quoteLines: [...a.quoteLines],
		};
	});
}

function applySelectionBg(theme: Theme, line: string): string {
	const bgAnsi = theme.getBgAnsi("selectedBg");
	// Re-apply selection background after any inner full reset or bg reset so
	// syntax-highlighted / styled Markdown text keeps a solid highlight band.
	const patched = line
		.replace(/\x1b\[0?m/g, `$&${bgAnsi}`)
		.replace(/\x1b\[49m/g, bgAnsi);
	return `${bgAnsi}${patched}\x1b[0m`;
}

function makeEditorTheme(theme: Theme): EditorTheme {
	return {
		borderColor: (s) => theme.fg("accent", s),
		selectList: {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		},
	};
}

export class AnnotateOverlay implements Component, Focusable {
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value && this.isEditing();
	}

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly targets: readonly AssistantTarget[];
	private readonly drafts: Map<string, Draft>;
	private readonly done: (result: AnnotationBatch | null) => void;

	private targetIndex: number;
	private mode: Mode = "nav";
	private cursor = 0;
	private anchor: number | null = null;
	private editingIndex: number | null = null;
	private annotations: Annotation[] = [];
	private summary = "";
	private hint: string | null = null;
	private undoStack: UndoSnapshot[] = [];

	private readonly editor: Editor;

	private renderedRows: string[] = [];
	private plainRows: string[] = [];
	private cachedContentWidth?: number;
	private anchoredWidth?: number;
	private anchoredRowCount?: number;
	private scrollOffset = 0;
	private lastBodyHeight = 10;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		targets: readonly AssistantTarget[],
		done: (result: AnnotationBatch | null) => void,
		options?: {
			initialTargetIndex?: number;
			drafts?: Map<string, Draft>;
		},
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.targets = targets;
		this.drafts = options?.drafts ?? new Map<string, Draft>();
		this.done = done;

		this.editor = new Editor(tui, makeEditorTheme(theme), { paddingX: 0 });
		this.editor.onSubmit = (value) => this.commitEditor(value);

		const defaultIdx = Math.max(0, targets.length - 1);
		const requested = options?.initialTargetIndex ?? defaultIdx;
		this.targetIndex = Math.max(0, Math.min(requested, defaultIdx));
		this.loadDraftForActiveTarget();
	}

	getActiveTargetId(): string {
		return this.activeTarget().id;
	}

	getDraftState(): Draft {
		return {
			summary: this.summary,
			annotations: cloneAnnotations(this.annotations),
			cursor: this.cursor,
			width: this.anchoredWidth ?? this.cachedContentWidth ?? 0,
			rowCount: this.anchoredRowCount ?? this.renderedRows.length,
		};
	}

	private activeTarget(): AssistantTarget {
		return this.targets[this.targetIndex]!;
	}

	private loadDraftForActiveTarget(): void {
		const draft = this.drafts.get(this.activeTarget().id);
		if (draft) {
			this.summary = draft.summary;
			this.annotations = sortAnnotations(cloneAnnotations(draft.annotations));
			this.cursor = Math.max(0, draft.cursor);
			this.anchoredWidth = draft.width > 0 ? draft.width : undefined;
			this.anchoredRowCount = draft.rowCount && draft.rowCount > 0 ? draft.rowCount : undefined;
		} else {
			this.summary = "";
			this.annotations = [];
			this.cursor = 0;
			this.anchoredWidth = undefined;
			this.anchoredRowCount = undefined;
		}
		this.scrollOffset = 0;
		this.undoStack = [];
		this.mode = "nav";
		this.anchor = null;
		this.editingIndex = null;
		this.cachedContentWidth = undefined;
		this.renderedRows = [];
		this.plainRows = [];
	}

	private stashActiveDraft(): void {
		const id = this.activeTarget().id;
		if (this.hasPayload()) {
			this.drafts.set(id, this.getDraftState());
		} else {
			this.drafts.delete(id);
		}
	}

	private switchTarget(delta: number): void {
		if (this.targets.length <= 1) {
			this.hint = "only one assistant message in this branch";
			return;
		}
		const nextIdx = this.targetIndex + delta;
		if (nextIdx < 0) {
			this.hint = "already at oldest assistant message";
			return;
		}
		if (nextIdx >= this.targets.length) {
			this.hint = "already at latest assistant message";
			return;
		}
		this.stashActiveDraft();
		this.targetIndex = nextIdx;
		this.loadDraftForActiveTarget();
		this.hint = null;
	}

	private isEditing(): boolean {
		return this.mode === "note" || this.mode === "summary";
	}

	private hasPayload(): boolean {
		return this.annotations.length > 0 || this.summary.trim().length > 0;
	}

	private pushUndo(): void {
		this.undoStack.push({
			summary: this.summary,
			annotations: cloneAnnotations(this.annotations),
			width: this.anchoredWidth ?? this.cachedContentWidth ?? 0,
			rowCount: this.anchoredRowCount ?? this.renderedRows.length,
		});
		if (this.undoStack.length > MAX_UNDO_DEPTH) {
			this.undoStack.shift();
		}
	}

	private undo(): void {
		const snap = this.undoStack.pop();
		if (!snap) {
			this.hint = "nothing to undo";
			return;
		}
		this.summary = snap.summary;
		let restored = cloneAnnotations(snap.annotations);
		if (
			restored.length > 0 &&
			this.anchoredWidth !== undefined &&
			snap.width > 0 &&
			snap.width !== this.anchoredWidth
		) {
			restored = reanchorAnnotations(restored, this.plainRows, snap.rowCount);
		}
		this.annotations = sortAnnotations(restored);
		this.hint = "undid last change";
	}

	private trySend(): void {
		if (!this.hasPayload()) {
			this.hint = "nothing to send yet — press i/v to annotate or m for a general message";
			return;
		}
		this.done({
			summary: this.summary.trim() || undefined,
			annotations: cloneAnnotations(this.annotations),
		});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const bodyEndY = BODY_START_Y + this.lastBodyHeight;

		if (this.isEditing()) {
			const editorStartY = bodyEndY + 2; // bottom divider + editor header
			if (event.y >= editorStartY) {
				const res = this.editor.handleMouse({
					...event,
					x: Math.max(0, event.x - 2),
					y: event.y - editorStartY,
				});
				if (res?.handled) {
					this.tui.requestRender();
					return res;
				}
			}
			return event.type === "wheel" || event.type === "click" ? { handled: true } : undefined;
		}

		if (event.type === "wheel" && typeof event.wheelDelta === "number") {
			this.moveCursor(event.wheelDelta);
			this.tui.requestRender();
			return { handled: true };
		}

		if (event.type === "click" && event.button === "left" && event.y >= BODY_START_Y && event.y < bodyEndY) {
			const rowIdx = this.scrollOffset + (event.y - BODY_START_Y);
			if (rowIdx >= 0 && rowIdx < this.renderedRows.length) {
				this.cursor = rowIdx;
				this.hint = null;
				if ((event.clickCount ?? 1) >= 2 && this.mode === "nav") {
					this.openNoteAtCursor();
				}
				this.tui.requestRender();
				return { handled: true };
			}
		}

		return undefined;
	}

	handleInput(data: string): void {
		if (this.isEditing()) {
			if (matchesKey(data, Key.escape)) {
				this.cancelEditor();
				this.tui.requestRender();
				return;
			}
			// Ctrl+S while editing saves the current editor and sends the batch immediately.
			if (matchesKey(data, Key.ctrl("s"))) {
				this.commitEditor(this.editor.getExpandedText());
				this.trySend();
				this.tui.requestRender();
				return;
			}
			this.editor.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, Key.ctrl("s"))) {
			this.trySend();
			this.tui.requestRender();
			return;
		}

		const halfPage = Math.max(1, Math.floor(this.lastBodyHeight / 2));

		if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) {
			this.handleEscape();
		} else if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
			this.moveCursor(-1);
		} else if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
			this.moveCursor(1);
		} else if (matchesKey(data, Key.ctrl("u"))) {
			this.moveCursor(-halfPage);
		} else if (matchesKey(data, Key.ctrl("d"))) {
			this.moveCursor(halfPage);
		} else if (this.keybindings.matches(data, "tui.select.pageUp")) {
			this.moveCursor(-this.lastBodyHeight);
		} else if (this.keybindings.matches(data, "tui.select.pageDown")) {
			this.moveCursor(this.lastBodyHeight);
		} else if (data === "g" || matchesKey(data, Key.home)) {
			this.cursor = 0;
			this.hint = null;
		} else if (data === "G" || matchesKey(data, Key.end)) {
			this.cursor = Math.max(0, this.renderedRows.length - 1);
			this.hint = null;
		} else if (this.mode === "nav" && data === "v") {
			this.anchor = this.cursor;
			this.mode = "span";
			this.hint = null;
		} else if (this.mode === "nav" && data === "m") {
			this.openSummaryEditor();
		} else if (this.mode === "nav" && (data === "i" || data === "a" || matchesKey(data, Key.enter))) {
			this.openNoteAtCursor();
		} else if (this.mode === "span" && data === "o" && this.anchor !== null) {
			const prevAnchor = this.anchor;
			this.anchor = this.cursor;
			this.cursor = prevAnchor;
			this.hint = null;
		} else if (
			this.mode === "span" &&
			(data === "i" || data === "a" || data === "s" || data === "v" || matchesKey(data, Key.enter))
		) {
			this.openNoteEditor(null);
		} else if (this.mode === "nav" && (data === "n" || matchesKey(data, Key.tab))) {
			this.jumpAnnotation(1);
		} else if (this.mode === "nav" && (data === "N" || matchesKey(data, Key.shift("tab")))) {
			this.jumpAnnotation(-1);
		} else if (this.mode === "nav" && data === "[") {
			this.switchTarget(-1);
		} else if (this.mode === "nav" && data === "]") {
			this.switchTarget(1);
		} else if (this.mode === "nav" && (data === "x" || data === "d")) {
			const annIdx = this.annotationAt(this.cursor);
			if (annIdx >= 0) {
				this.pushUndo();
				this.annotations.splice(annIdx, 1);
				this.hint = "deleted annotation (u to undo)";
			} else {
				this.hint = "no annotation on this line";
			}
		} else if (this.mode === "nav" && data === "C") {
			if (this.hasPayload()) {
				this.pushUndo();
				const count = this.annotations.length;
				const hadSummary = this.summary.trim().length > 0;
				this.annotations = [];
				this.summary = "";
				const cleared = hadSummary
					? count > 0
						? `cleared ${count} annotation(s) and summary`
						: "cleared summary"
					: `cleared ${count} annotation(s)`;
				this.hint = `${cleared} (u to undo)`;
			}
		} else if (this.mode === "nav" && data === "u") {
			this.undo();
		}

		this.tui.requestRender();
	}

	render(width: number): string[] {
		const theme = this.theme;
		const inner = Math.max(20, width - 2);
		const contentWidth = Math.max(12, inner - GUTTER);
		this.ensureRenderedRows(contentWidth);

		const maxRow = Math.max(0, this.renderedRows.length - 1);
		this.cursor = Math.max(0, Math.min(this.cursor, maxRow));
		if (this.anchor !== null) {
			this.anchor = Math.max(0, Math.min(this.anchor, maxRow));
		}

		// Pre-render the editor panel when active so body height adapts cleanly.
		let editorLines: string[] = [];
		let editorHeader = "";
		if (this.isEditing()) {
			const edWidth = Math.max(10, inner - 2);
			editorLines = [...this.editor.render(edWidth)];
			if (this.mode === "summary") {
				editorHeader = this.summary.trim()
					? " edit general message (empty deletes):"
					: " general message for this batch:";
			} else if (this.anchor !== null) {
				const s = Math.min(this.anchor, this.cursor);
				const e = Math.max(this.anchor, this.cursor);
				const count = e - s + 1;
				const range = s === e ? `row ${s + 1}` : `rows ${s + 1}-${e + 1} (${count} lines)`;
				editorHeader =
					this.editingIndex !== null
						? ` edit note [${this.editingIndex + 1}] for ${range}:`
						: ` note for ${range}:`;
			}
		}

		// Steady 1-line status/preview strip in span mode or whenever payload exists in nav mode.
		let previewLine: string | null = null;
		if (this.mode === "span" && this.anchor !== null) {
			const s = Math.min(this.anchor, this.cursor);
			const e = Math.max(this.anchor, this.cursor);
			const count = e - s + 1;
			const range = s === e ? `row ${s + 1}` : `rows ${s + 1}-${e + 1}`;
			previewLine =
				theme.fg("accent", ` span: ${range} `) +
				theme.fg("muted", `(${count} line${count === 1 ? "" : "s"})`);
		} else if (this.mode === "nav") {
			const activeAnnIdx = this.annotationAt(this.cursor);
			if (activeAnnIdx >= 0) {
				const note = this.annotations[activeAnnIdx]!.note;
				const lineCount = note.split("\n").length;
				const noteOneLine = note.replace(/\s+/g, " ").trim();
				const multiTag = lineCount > 1 ? ` (${lineCount}L)` : "";
				const badgeText = ` [${activeAnnIdx + 1}]${multiTag} `;
				previewLine =
					theme.fg("success", badgeText) +
					theme.fg("muted", truncateToWidth(noteOneLine, Math.max(10, inner - badgeText.length - 1), "…"));
			} else if (this.summary.trim()) {
				const summaryOneLine = this.summary.replace(/\s+/g, " ").trim();
				previewLine =
					theme.fg("accent", " summary: ") +
					theme.fg("muted", truncateToWidth(summaryOneLine, Math.max(10, inner - 12), "…"));
			} else if (this.annotations.length > 0) {
				previewLine =
					theme.fg("success", ` ${this.annotations.length} note${this.annotations.length === 1 ? "" : "s"} `) +
					theme.fg("dim", "· n/Tab jump between notes · m summary");
			}
		}

		const extraChrome = (this.isEditing() ? 1 + editorLines.length : 0) + (previewLine ? 1 : 0);
		const baseChrome = 6; // top border, title, top divider, bottom divider, help, bottom border
		const maxBody = Math.max(3, Math.floor(this.tui.terminal.rows * 0.8) - baseChrome - extraChrome);
		const bodyHeight = Math.max(3, Math.min(maxBody, this.renderedRows.length));
		this.lastBodyHeight = bodyHeight;

		if (this.cursor < this.scrollOffset) this.scrollOffset = this.cursor;
		if (this.cursor >= this.scrollOffset + bodyHeight) this.scrollOffset = this.cursor - bodyHeight + 1;
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, Math.max(0, this.renderedRows.length - bodyHeight)));

		const span = this.spanRange();
		const out: string[] = [];

		const borderV = theme.fg("accent", "│");
		const padInner = (content: string): string => {
			const t = truncateToWidth(content, inner, "");
			return t + " ".repeat(Math.max(0, inner - visibleWidth(t)));
		};
		const boxLine = (content: string): string => `${borderV}${padInner(content)}\x1b[0m${borderV}`;

		out.push(theme.fg("accent", `╭${"─".repeat(inner)}╮`));

		const isLatest = this.targetIndex === this.targets.length - 1;
		const title = isLatest
			? " Annotate last message"
			: ` Annotate message ${this.targetIndex + 1}/${this.targets.length}`;
		const noteWord = `${this.annotations.length} note${this.annotations.length === 1 ? "" : "s"}`;
		const summaryTag = this.summary.trim() ? " · +summary" : "";
		const scrollTag =
			this.renderedRows.length > bodyHeight
				? ` · ${this.scrollOffset + 1}-${Math.min(this.renderedRows.length, this.scrollOffset + bodyHeight)}/${this.renderedRows.length}`
				: "";
		const counter = `${noteWord}${summaryTag}${scrollTag} `;
		const titlePad = Math.max(1, inner - visibleWidth(title) - visibleWidth(counter));
		out.push(
			boxLine(theme.fg("accent", theme.bold(title)) + " ".repeat(titlePad) + theme.fg("muted", counter)),
		);
		out.push(theme.fg("borderMuted", `├${"─".repeat(inner)}┤`));

		for (let i = 0; i < bodyHeight; i++) {
			const rowIdx = this.scrollOffset + i;
			const styledRow = this.renderedRows[rowIdx];
			if (styledRow === undefined) {
				out.push(boxLine(""));
				continue;
			}
			const inSpan = span !== null && rowIdx >= span[0] && rowIdx <= span[1];
			const annIdx = this.annotationAt(rowIdx);
			const isCursor = rowIdx === this.cursor;

			if (inSpan) {
				const cursorMark = isCursor ? theme.fg("accent", ">") : " ";
				const gutter = `${theme.fg("accent", "▌")} ${cursorMark} `;
				const raw = padInner(gutter + styledRow);
				out.push(borderV + applySelectionBg(theme, raw) + borderV);
				continue;
			}

			let badge = "  ";
			if (annIdx >= 0) {
				badge =
					rowIdx === this.annotations[annIdx]!.start
						? annIdx < 99
							? String(annIdx + 1).padStart(2, " ")
							: " +"
						: " │";
			}
			const gutter =
				(annIdx >= 0 ? theme.fg("success", badge) : badge) + (isCursor ? theme.fg("accent", ">") : " ") + " ";
			const rowLine = gutter + styledRow;
			if (isCursor) {
				out.push(borderV + applySelectionBg(theme, padInner(rowLine)) + borderV);
			} else {
				out.push(boxLine(rowLine));
			}
		}

		out.push(theme.fg("borderMuted", `├${"─".repeat(inner)}┤`));

		if (this.isEditing()) {
			out.push(boxLine(theme.fg("accent", editorHeader)));
			for (const line of editorLines) {
				out.push(boxLine(` ${line}`));
			}
		} else if (previewLine) {
			out.push(boxLine(previewLine));
		}

		if (this.hint) {
			out.push(boxLine(` ${theme.fg("muted", this.hint)}`));
		} else {
			let help: string;
			if (this.mode === "span") {
				help = "j/k extend · o swap · i/Enter note · Esc cancel span";
			} else if (this.mode === "summary") {
				help = "Enter save · Shift+Enter newline · empty clears · Ctrl+S send · Esc cancel";
			} else if (this.mode === "note" && this.editingIndex !== null) {
				help = "Enter save · Shift+Enter newline · empty deletes · Ctrl+S send · Esc keep";
			} else if (this.mode === "note") {
				help = "Enter save · Shift+Enter newline · Ctrl+S send · Esc cancel";
			} else if (this.annotationAt(this.cursor) >= 0) {
				help = "i/Enter edit · x delete · n/N jump · m summary · u undo · Ctrl+S send · Esc";
			} else if (this.targets.length > 1) {
				help = "j/k move · v span · i/Enter note · m summary · [/] msg · Ctrl+S send · Esc";
			} else {
				help = "j/k move · v span · i/Enter note · m summary · Ctrl+S send · Esc";
			}
			out.push(boxLine(` ${theme.fg("dim", help)}`));
		}

		out.push(theme.fg("accent", `╰${"─".repeat(inner)}╯`));
		return out;
	}

	invalidate(): void {
		this.cachedContentWidth = undefined;
		this.renderedRows = [];
		this.plainRows = [];
		this.editor.invalidate();
	}

	private ensureRenderedRows(contentWidth: number): void {
		if (this.cachedContentWidth === contentWidth && this.renderedRows.length > 0) return;
		const md = new Markdown(this.activeTarget().text, 0, 0, getMarkdownTheme());
		const rendered = [...md.render(contentWidth)];
		this.renderedRows = rendered.length > 0 ? rendered : [""];
		this.plainRows = this.renderedRows.map((row) => stripTerminalSequences(row).trimEnd());
		this.cachedContentWidth = contentWidth;
		if (this.annotations.length > 0 && this.anchoredWidth !== undefined && this.anchoredWidth !== contentWidth) {
			this.annotations = sortAnnotations(
				reanchorAnnotations(this.annotations, this.plainRows, this.anchoredRowCount),
			);
		}
		this.anchoredWidth = contentWidth;
		this.anchoredRowCount = this.renderedRows.length;
	}

	private moveCursor(delta: number): void {
		const maxIdx = Math.max(0, this.renderedRows.length - 1);
		this.cursor = Math.max(0, Math.min(maxIdx, this.cursor + delta));
		this.hint = null;
	}

	private jumpAnnotation(direction: 1 | -1): void {
		if (this.annotations.length === 0) {
			this.hint = "no annotations yet — press i/v to add one";
			return;
		}
		const curIdx = this.annotationAt(this.cursor);
		let nextIdx: number;
		if (curIdx >= 0) {
			if (this.annotations.length === 1) {
				this.cursor = this.annotations[0]!.start;
				this.hint = "only 1 annotation";
				return;
			}
			nextIdx = (curIdx + direction + this.annotations.length) % this.annotations.length;
		} else if (direction === 1) {
			const found = this.annotations.findIndex((a) => a.start > this.cursor);
			nextIdx = found >= 0 ? found : 0;
		} else {
			let found = -1;
			for (let i = this.annotations.length - 1; i >= 0; i--) {
				if (this.annotations[i]!.start < this.cursor) {
					found = i;
					break;
				}
			}
			nextIdx = found >= 0 ? found : this.annotations.length - 1;
		}
		this.cursor = this.annotations[nextIdx]!.start;
		this.hint = null;
	}

	private spanRange(): [number, number] | null {
		if (this.anchor === null) return null;
		return [Math.min(this.anchor, this.cursor), Math.max(this.anchor, this.cursor)];
	}

	private annotationAt(row: number): number {
		let bestIdx = -1;
		let bestSpan = Number.POSITIVE_INFINITY;
		for (let i = 0; i < this.annotations.length; i++) {
			const a = this.annotations[i]!;
			if (row >= a.start && row <= a.end) {
				const spanLen = a.end - a.start;
				if (spanLen <= bestSpan) {
					bestSpan = spanLen;
					bestIdx = i;
				}
			}
		}
		return bestIdx;
	}

	private openNoteAtCursor(): void {
		const annIdx = this.annotationAt(this.cursor);
		if (annIdx >= 0) {
			this.openNoteEditor(annIdx);
		} else {
			this.anchor = this.cursor;
			this.openNoteEditor(null);
		}
	}

	private handleEscape(): void {
		if (this.mode === "span") {
			this.mode = "nav";
			this.anchor = null;
			return;
		}
		this.done(null);
	}

	private openNoteEditor(annIdx: number | null): void {
		this.editingIndex = annIdx;
		this.mode = "note";
		if (annIdx !== null) {
			const existing = this.annotations[annIdx]!;
			this.anchor = existing.start;
			this.cursor = existing.end;
			this.editor.setText(existing.note);
		} else {
			this.editor.setText("");
		}
		this.editor.focused = this._focused;
		this.hint = null;
	}

	private openSummaryEditor(): void {
		this.editingIndex = null;
		this.anchor = null;
		this.mode = "summary";
		this.editor.setText(this.summary);
		this.editor.focused = this._focused;
		this.hint = null;
	}

	private commitEditor(rawValue: string): void {
		const text = rawValue.trim();
		if (this.mode === "summary") {
			if (text !== this.summary) {
				this.pushUndo();
				this.summary = text;
			}
		} else if (this.mode === "note") {
			if (this.editingIndex !== null) {
				const existing = this.annotations[this.editingIndex]!;
				if (text) {
					if (text !== existing.note) {
						this.pushUndo();
						existing.note = text;
					}
				} else {
					this.pushUndo();
					this.annotations.splice(this.editingIndex, 1);
				}
			} else if (text && this.anchor !== null) {
				this.pushUndo();
				const start = Math.min(this.anchor, this.cursor);
				const end = Math.max(this.anchor, this.cursor);
				const quoteLines = this.plainRows.slice(start, end + 1);
				this.annotations = sortAnnotations([...this.annotations, { start, end, quoteLines, note: text }]);
			}
		}
		this.resetEditorState();
	}

	private cancelEditor(): void {
		this.resetEditorState();
	}

	private resetEditorState(): void {
		this.editor.setText("");
		this.editor.focused = false;
		this.mode = "nav";
		this.anchor = null;
		this.editingIndex = null;
	}
}

export function collectAssistantTargets(ctx: ExtensionContext): AssistantTarget[] {
	const branch = ctx.sessionManager.getBranch();
	const targets: AssistantTarget[] = [];
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const content = entry.message.content;
		if (!Array.isArray(content)) continue;
		const text = content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n\n");
		if (text.trim()) targets.push({ id: entry.id, text });
	}
	return targets;
}

function readConfiguredShortcut(): string | undefined {
	try {
		const settingsPath = join(getAgentDir(), "settings.json");
		if (!existsSync(settingsPath)) return undefined;
		const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as { annotate?: { shortcut?: unknown } };
		const shortcut = parsed.annotate?.shortcut;
		return typeof shortcut === "string" && shortcut.trim() ? shortcut.trim() : undefined;
	} catch {
		return undefined;
	}
}

export default function annotateExtension(pi: ExtensionAPI) {
	// Per-message draft state kept in memory for the session, so closing and reopening
	// (or switching between assistant messages with `[` / `]`) restores notes, summary, and cursor.
	const drafts = new Map<string, Draft>();
	let isOpen = false;

	const launch = async (ctx: ExtensionContext, rawArgs?: string) => {
		if (isOpen) return;
		if (ctx.mode !== "tui") {
			ctx.ui.notify("annotate requires the TUI", "warning");
			return;
		}
		const targets = collectAssistantTargets(ctx);
		if (targets.length === 0) {
			ctx.ui.notify("no assistant message with text to annotate", "warning");
			return;
		}

		let initialTargetIndex = targets.length - 1;
		const trimmedArgs = rawArgs?.trim() ?? "";
		if (trimmedArgs) {
			if (!/^\d+$/.test(trimmedArgs)) {
				ctx.ui.notify("usage: /annotate [n] (1 = latest, 2 = previous, ...)", "warning");
				return;
			}
			const offsetFromLatest = Number.parseInt(trimmedArgs, 10);
			if (offsetFromLatest < 1 || offsetFromLatest > targets.length) {
				ctx.ui.notify(
					`only ${targets.length} assistant message${targets.length === 1 ? "" : "s"} in this branch`,
					"warning",
				);
				return;
			}
			initialTargetIndex = targets.length - offsetFromLatest;
		}

		isOpen = true;
		let overlay: AnnotateOverlay | undefined;
		let result: AnnotationBatch | null = null;
		try {
			result = await ctx.ui.custom<AnnotationBatch | null>(
				(tui, theme, keybindings, done) => {
					overlay = new AnnotateOverlay(tui, theme, keybindings, targets, done, {
						initialTargetIndex,
						drafts,
					});
					return overlay;
				},
				{
					overlay: true,
					overlayOptions: {
						width: "90%",
						minWidth: 60,
						maxHeight: "80%",
						anchor: "center",
					},
				},
			);
		} finally {
			isOpen = false;
		}

		const activeId = overlay?.getActiveTargetId() ?? targets[initialTargetIndex]!.id;

		if (!result || (result.annotations.length === 0 && !result.summary?.trim())) {
			const state = overlay?.getDraftState();
			if (state && (state.annotations.length > 0 || state.summary.trim().length > 0)) {
				drafts.set(activeId, state);
				const parts: string[] = [];
				if (state.annotations.length > 0) parts.push(`${state.annotations.length} annotation(s)`);
				if (state.summary.trim()) parts.push("summary");
				ctx.ui.notify(`draft saved (${parts.join(" + ")}); reopen with /annotate`, "info");
			} else {
				drafts.delete(activeId);
			}
			return;
		}

		drafts.delete(activeId);
		const message = formatAnnotationBatch(result);
		if (ctx.isIdle()) {
			pi.sendUserMessage(message);
		} else {
			pi.sendUserMessage(message, { deliverAs: "followUp" });
		}

		const parts: string[] = [];
		if (result.summary?.trim()) parts.push("summary");
		if (result.annotations.length > 0) {
			parts.push(`${result.annotations.length} annotation${result.annotations.length === 1 ? "" : "s"}`);
		}
		ctx.ui.notify(`sent ${parts.join(" + ")}`, "info");
	};

	pi.registerCommand("annotate", {
		description: "Annotate an assistant message (spans + optional summary) and send as one message",
		handler: async (args, ctx) => launch(ctx, args),
	});

	const shortcut = (readConfiguredShortcut() || process.env.PI_ANNOTATE_SHORTCUT || "ctrl+shift+a") as KeyId;

	pi.registerShortcut(shortcut, {
		description: "Annotate the last assistant message",
		handler: async (ctx) => launch(ctx),
	});

	pi.on("session_start", () => {
		drafts.clear();
	});

	pi.on("session_shutdown", () => {
		drafts.clear();
	});
}
