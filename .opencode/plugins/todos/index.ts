/**
 * OpenCode twin of the Pi `todos` extension (extensions/todos.ts).
 *
 * Both hosts share ONE on-disk format and ONE directory, so a todo created
 * in Pi can be listed/claimed/closed in OpenCode and vice versa:
 *
 * - Directory precedence:
 *   1. plugin option `todoPath` (opencode.json(c) `plugins` object form)
 *   2. OPENCODE_TODO_PATH env var
 *   3. PI_TODO_PATH env var (honoured so existing Pi setups just work)
 *   4. <project>/.pi/todos
 *   Relative paths resolve against the project directory.
 * - Each todo is a standalone markdown file named <id>.md beginning with a
 *   JSON object (not YAML): { id, title, tags, status, created_at,
 *   assigned_to_session?, parent_id? }, followed by an optional markdown
 *   body separated by a blank line. This layout is byte-compatible with
 *   the Pi extension's serializeTodo(); keep the two in sync.
 * - <todo-dir>/settings.json configures GC: { gc, gcDays } (same defaults).
 * - Mutations take an exclusive <id>.lock file, same as Pi. One divergence:
 *   OpenCode server tools have no interactive confirmation, so a lock older
 *   than the TTL is stolen automatically instead of prompting (Pi prompts).
 *
 * Registers the same `todo` tool (list, list-all, get, create, update,
 * append, delete, claim, release) plus a `/todos` command that asks the
 * model to list todos through the tool. There is no custom TUI browser;
 * that part stays Pi-only.
 */
import { Plugin } from "@opencode/plugin";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import crypto from "node:crypto";

const TODO_DIR_NAME = path.join(".pi", "todos");
const TODO_SETTINGS_NAME = "settings.json";
const TODO_ID_PREFIX = "TODO-";
const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
const DEFAULT_TODO_SETTINGS = {
	gc: true,
	gcDays: 7,
};
const LOCK_TTL_MS = 30 * 60 * 1000;

interface TodoFrontMatter {
	id: string;
	title: string;
	tags: string[];
	status: string;
	created_at: string;
	assigned_to_session?: string;
	parent_id?: string;
}

interface TodoRecord extends TodoFrontMatter {
	body: string;
}

interface LockInfo {
	id: string;
	pid: number;
	session?: string | null;
	created_at: string;
}

interface TodoSettings {
	gc: boolean;
	gcDays: number;
}

type TodoAction =
	| "list"
	| "list-all"
	| "get"
	| "create"
	| "update"
	| "append"
	| "delete"
	| "claim"
	| "release";

interface TodoToolInput {
	action: TodoAction;
	id?: string;
	title?: string;
	status?: string;
	tags?: string[];
	body?: string;
	parent_id?: string;
	force?: boolean;
}

function formatTodoId(id: string): string {
	return `${TODO_ID_PREFIX}${id}`;
}

function normalizeTodoId(id: string): string {
	let trimmed = id.trim();
	if (trimmed.startsWith("#")) {
		trimmed = trimmed.slice(1);
	}
	if (trimmed.toUpperCase().startsWith(TODO_ID_PREFIX)) {
		trimmed = trimmed.slice(TODO_ID_PREFIX.length);
	}
	return trimmed;
}

function validateTodoId(id: string): { id: string } | { error: string } {
	const normalized = normalizeTodoId(id);
	if (!normalized || !TODO_ID_PATTERN.test(normalized)) {
		return { error: "Invalid todo id. Expected TODO-<hex>." };
	}
	return { id: normalized.toLowerCase() };
}

function displayTodoId(id: string): string {
	return formatTodoId(normalizeTodoId(id));
}

function isTodoClosed(status: string): boolean {
	return ["closed", "done"].includes(status.toLowerCase());
}

function getTodoStatus(todo: TodoFrontMatter): string {
	return todo.status || "open";
}

function clearAssignmentIfClosed(todo: TodoFrontMatter): void {
	if (isTodoClosed(getTodoStatus(todo))) {
		todo.assigned_to_session = undefined;
	}
}

function sortTodos(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos].sort((a, b) => {
		const aClosed = isTodoClosed(a.status);
		const bClosed = isTodoClosed(b.status);
		if (aClosed !== bClosed) return aClosed ? 1 : -1;
		const aAssigned = !aClosed && Boolean(a.assigned_to_session);
		const bAssigned = !bClosed && Boolean(b.assigned_to_session);
		if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
		return (a.created_at || "").localeCompare(b.created_at || "");
	});
}

function splitTodosByAssignment(todos: TodoFrontMatter[]): {
	assignedTodos: TodoFrontMatter[];
	openTodos: TodoFrontMatter[];
	closedTodos: TodoFrontMatter[];
} {
	const assignedTodos: TodoFrontMatter[] = [];
	const openTodos: TodoFrontMatter[] = [];
	const closedTodos: TodoFrontMatter[] = [];
	for (const todo of todos) {
		if (isTodoClosed(getTodoStatus(todo))) {
			closedTodos.push(todo);
			continue;
		}
		if (todo.assigned_to_session) {
			assignedTodos.push(todo);
		} else {
			openTodos.push(todo);
		}
	}
	return { assignedTodos, openTodos, closedTodos };
}

function getTodosDir(projectDir: string, options: Record<string, any>): string {
	const fromOptions =
		typeof options.todoPath === "string" && options.todoPath.trim()
			? options.todoPath.trim()
			: undefined;
	const fromEnv =
		(process.env.OPENCODE_TODO_PATH || "").trim() ||
		(process.env.PI_TODO_PATH || "").trim() ||
		undefined;
	const configured = fromOptions || fromEnv;
	if (configured) {
		return path.resolve(projectDir, configured);
	}
	return path.resolve(projectDir, TODO_DIR_NAME);
}

function getTodoSettingsPath(todosDir: string): string {
	return path.join(todosDir, TODO_SETTINGS_NAME);
}

function normalizeTodoSettings(raw: Partial<TodoSettings>): TodoSettings {
	const gc = raw.gc ?? DEFAULT_TODO_SETTINGS.gc;
	const gcDays =
		typeof raw.gcDays === "number" && Number.isFinite(raw.gcDays)
			? raw.gcDays
			: DEFAULT_TODO_SETTINGS.gcDays;
	return {
		gc: Boolean(gc),
		gcDays: Math.max(0, Math.floor(gcDays)),
	};
}

async function readTodoSettings(todosDir: string): Promise<TodoSettings> {
	const settingsPath = getTodoSettingsPath(todosDir);
	let data: Partial<TodoSettings> = {};

	try {
		const raw = await fs.readFile(settingsPath, "utf8");
		data = JSON.parse(raw) as Partial<TodoSettings>;
	} catch {
		data = {};
	}

	return normalizeTodoSettings(data);
}

async function garbageCollectTodos(todosDir: string, settings: TodoSettings): Promise<void> {
	if (!settings.gc) return;

	let entries: string[] = [];
	try {
		entries = await fs.readdir(todosDir);
	} catch {
		return;
	}

	const cutoff = Date.now() - settings.gcDays * 24 * 60 * 60 * 1000;
	await Promise.all(
		entries
			.filter((entry) => entry.endsWith(".md"))
			.map(async (entry) => {
				const id = entry.slice(0, -3);
				const filePath = path.join(todosDir, entry);
				try {
					const content = await fs.readFile(filePath, "utf8");
					const { frontMatter } = splitFrontMatter(content);
					const parsed = parseFrontMatter(frontMatter, id);
					if (!isTodoClosed(parsed.status)) return;
					const createdAt = Date.parse(parsed.created_at);
					if (!Number.isFinite(createdAt)) return;
					if (createdAt < cutoff) {
						await fs.unlink(filePath);
					}
				} catch {
					// ignore unreadable todo
				}
			}),
	);
}

function getTodoPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.md`);
}

function getLockPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.lock`);
}

function parseFrontMatter(text: string, idFallback: string): TodoFrontMatter {
	const data: TodoFrontMatter = {
		id: idFallback,
		title: "",
		tags: [],
		status: "open",
		created_at: "",
		assigned_to_session: undefined,
		parent_id: undefined,
	};

	const trimmed = text.trim();
	if (!trimmed) return data;

	try {
		const parsed = JSON.parse(trimmed) as Partial<TodoFrontMatter> | null;
		if (!parsed || typeof parsed !== "object") return data;
		if (typeof parsed.id === "string" && parsed.id) data.id = parsed.id;
		if (typeof parsed.title === "string") data.title = parsed.title;
		if (typeof parsed.status === "string" && parsed.status) data.status = parsed.status;
		if (typeof parsed.created_at === "string") data.created_at = parsed.created_at;
		if (typeof parsed.assigned_to_session === "string" && parsed.assigned_to_session.trim()) {
			data.assigned_to_session = parsed.assigned_to_session;
		}
		if (typeof parsed.parent_id === "string" && parsed.parent_id.trim()) {
			data.parent_id = parsed.parent_id;
		}
		if (Array.isArray(parsed.tags)) {
			data.tags = parsed.tags.filter((tag): tag is string => typeof tag === "string");
		}
	} catch {
		return data;
	}

	return data;
}

function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = 0; i < content.length; i += 1) {
		const char = content[i];

		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === "\"") {
				inString = false;
			}
			continue;
		}

		if (char === "\"") {
			inString = true;
			continue;
		}

		if (char === "{") {
			depth += 1;
			continue;
		}

		if (char === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}

	return -1;
}

function splitFrontMatter(content: string): { frontMatter: string; body: string } {
	if (!content.startsWith("{")) {
		return { frontMatter: "", body: content };
	}

	const endIndex = findJsonObjectEnd(content);
	if (endIndex === -1) {
		return { frontMatter: "", body: content };
	}

	const frontMatter = content.slice(0, endIndex + 1);
	const body = content.slice(endIndex + 1).replace(/^\r?\n+/, "");
	return { frontMatter, body };
}

function parseTodoContent(content: string, idFallback: string): TodoRecord {
	const { frontMatter, body } = splitFrontMatter(content);
	const parsed = parseFrontMatter(frontMatter, idFallback);
	return {
		id: idFallback,
		title: parsed.title,
		tags: parsed.tags ?? [],
		status: parsed.status,
		created_at: parsed.created_at,
		assigned_to_session: parsed.assigned_to_session,
		parent_id: parsed.parent_id,
		body: body ?? "",
	};
}

function serializeTodo(todo: TodoRecord): string {
	const frontMatter = JSON.stringify(
		{
			id: todo.id,
			title: todo.title,
			tags: todo.tags ?? [],
			status: todo.status,
			created_at: todo.created_at,
			assigned_to_session: todo.assigned_to_session || undefined,
			parent_id: todo.parent_id || undefined,
		},
		null,
		2,
	);

	const body = todo.body ?? "";
	const trimmedBody = body.replace(/^\n+/, "").replace(/\s+$/, "");
	if (!trimmedBody) return `${frontMatter}\n`;
	return `${frontMatter}\n\n${trimmedBody}\n`;
}

async function ensureTodosDir(todosDir: string) {
	await fs.mkdir(todosDir, { recursive: true });
}

async function readTodoFile(filePath: string, idFallback: string): Promise<TodoRecord> {
	const content = await fs.readFile(filePath, "utf8");
	return parseTodoContent(content, idFallback);
}

async function writeTodoFile(filePath: string, todo: TodoRecord) {
	await fs.writeFile(filePath, serializeTodo(todo), "utf8");
}

async function generateTodoId(todosDir: string): Promise<string> {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = crypto.randomBytes(4).toString("hex");
		const todoPath = getTodoPath(todosDir, id);
		if (!existsSync(todoPath)) return id;
	}
	throw new Error("Failed to generate unique todo id");
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
	try {
		const raw = await fs.readFile(lockPath, "utf8");
		return JSON.parse(raw) as LockInfo;
	} catch {
		return null;
	}
}

async function acquireLock(
	todosDir: string,
	id: string,
	sessionID: string | undefined,
): Promise<(() => Promise<void>) | { error: string }> {
	const lockPath = getLockPath(todosDir, id);
	const now = Date.now();

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const handle = await fs.open(lockPath, "wx");
			const info: LockInfo = {
				id,
				pid: process.pid,
				session: sessionID ?? null,
				created_at: new Date(now).toISOString(),
			};
			await handle.writeFile(JSON.stringify(info, null, 2), "utf8");
			await handle.close();
			return async () => {
				try {
					await fs.unlink(lockPath);
				} catch {
					// ignore
				}
			};
		} catch (error: any) {
			if (error?.code !== "EEXIST") {
				return { error: `Failed to acquire lock: ${error?.message ?? "unknown error"}` };
			}
			const stats = await fs.stat(lockPath).catch(() => null);
			const lockAge = stats ? now - stats.mtimeMs : LOCK_TTL_MS + 1;
			if (lockAge <= LOCK_TTL_MS) {
				const info = await readLockInfo(lockPath);
				const owner = info?.session ? ` (session ${info.session})` : "";
				return { error: `Todo ${displayTodoId(id)} is locked${owner}. Try again later.` };
			}
			// Stale lock: steal it automatically. Unlike Pi there is no
			// interactive confirmation available in a server tool call.
			await fs.unlink(lockPath).catch(() => undefined);
		}
	}

	return { error: `Failed to acquire lock for todo ${displayTodoId(id)}.` };
}

async function withTodoLock<T>(
	todosDir: string,
	id: string,
	sessionID: string | undefined,
	fn: () => Promise<T>,
): Promise<T | { error: string }> {
	const lock = await acquireLock(todosDir, id, sessionID);
	if (typeof lock === "object" && "error" in lock) return lock;
	try {
		return await fn();
	} finally {
		await lock();
	}
}

async function listTodos(todosDir: string): Promise<TodoFrontMatter[]> {
	let entries: string[] = [];
	try {
		entries = await fs.readdir(todosDir);
	} catch {
		return [];
	}

	const todos: TodoFrontMatter[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".md")) continue;
		const id = entry.slice(0, -3);
		const filePath = path.join(todosDir, entry);
		try {
			const content = await fs.readFile(filePath, "utf8");
			const { frontMatter } = splitFrontMatter(content);
			const parsed = parseFrontMatter(frontMatter, id);
			todos.push({
				id,
				title: parsed.title,
				tags: parsed.tags ?? [],
				status: parsed.status,
				created_at: parsed.created_at,
				assigned_to_session: parsed.assigned_to_session,
				parent_id: parsed.parent_id,
			});
		} catch {
			// ignore unreadable todo
		}
	}

	return sortTodos(todos);
}

function serializeTodoForAgent(todo: TodoRecord): string {
	const payload = { ...todo, id: formatTodoId(todo.id) };
	return JSON.stringify(payload, null, 2);
}

function serializeTodoListForAgent(todos: TodoFrontMatter[]): string {
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const mapTodo = (todo: TodoFrontMatter) => ({ ...todo, id: formatTodoId(todo.id) });
	return JSON.stringify(
		{
			assigned: assignedTodos.map(mapTodo),
			open: openTodos.map(mapTodo),
			closed: closedTodos.map(mapTodo),
		},
		null,
		2,
	);
}

async function ensureTodoExists(filePath: string, id: string): Promise<TodoRecord | null> {
	if (!existsSync(filePath)) return null;
	return readTodoFile(filePath, id);
}

function fail(message: string): never {
	throw new Error(message);
}

function requireTodoId(params: TodoToolInput): string {
	if (!params.id) {
		fail("Error: id required");
	}
	const validated = validateTodoId(params.id);
	if ("error" in validated) {
		fail(validated.error);
	}
	return validated.id;
}

async function executeTodoTool(
	todosDir: string,
	params: TodoToolInput,
	sessionID: string,
): Promise<{ content: string; metadata: Record<string, any> }> {
	const action = params.action;

	switch (action) {
		case "list": {
			const todos = await listTodos(todosDir);
			const { assignedTodos, openTodos } = splitTodosByAssignment(todos);
			const listedTodos = [...assignedTodos, ...openTodos];
			return {
				content: serializeTodoListForAgent(listedTodos),
				metadata: { action: "list", todos: listedTodos, currentSessionId: sessionID },
			};
		}

		case "list-all": {
			const todos = await listTodos(todosDir);
			return {
				content: serializeTodoListForAgent(todos),
				metadata: { action: "list-all", todos, currentSessionId: sessionID },
			};
		}

		case "get": {
			const normalizedId = requireTodoId(params);
			const filePath = getTodoPath(todosDir, normalizedId);
			const todo = await ensureTodoExists(filePath, normalizedId);
			if (!todo) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			return {
				content: serializeTodoForAgent(todo),
				metadata: { action: "get", todo },
			};
		}

		case "create": {
			if (!params.title) {
				fail("Error: title required");
			}

			let normalizedParentId: string | undefined;
			if (params.parent_id !== undefined && params.parent_id.trim()) {
				const parentValidation = validateTodoId(params.parent_id);
				if ("error" in parentValidation) {
					fail("Invalid parent_id. Expected TODO-<hex>.");
				}
				normalizedParentId = parentValidation.id;
			}

			await ensureTodosDir(todosDir);
			const id = await generateTodoId(todosDir);
			const filePath = getTodoPath(todosDir, id);
			const todo: TodoRecord = {
				id,
				title: params.title,
				tags: params.tags ?? [],
				status: params.status ?? "open",
				created_at: new Date().toISOString(),
				body: params.body ?? "",
				parent_id: normalizedParentId,
			};

			const result = await withTodoLock(todosDir, id, sessionID, async () => {
				await writeTodoFile(filePath, todo);
				return todo;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			return {
				content: serializeTodoForAgent(todo),
				metadata: { action: "create", todo },
			};
		}

		case "update": {
			const normalizedId = requireTodoId(params);

			let normalizedParentId: string | undefined;
			if (params.parent_id !== undefined) {
				if (!params.parent_id.trim()) {
					normalizedParentId = undefined;
				} else {
					const parentValidation = validateTodoId(params.parent_id);
					if ("error" in parentValidation) {
						fail("Invalid parent_id. Expected TODO-<hex>.");
					}
					normalizedParentId = parentValidation.id;
				}
			}

			const filePath = getTodoPath(todosDir, normalizedId);
			if (!existsSync(filePath)) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			const result = await withTodoLock(todosDir, normalizedId, sessionID, async () => {
				const existing = await ensureTodoExists(filePath, normalizedId);
				if (!existing) return { error: `Todo ${formatTodoId(normalizedId)} not found` } as const;

				existing.id = normalizedId;
				if (params.title !== undefined) existing.title = params.title;
				if (params.status !== undefined) existing.status = params.status;
				if (params.tags !== undefined) existing.tags = params.tags;
				if (params.body !== undefined) existing.body = params.body;
				if (params.parent_id !== undefined) {
					existing.parent_id = normalizedParentId;
				}
				if (!existing.created_at) existing.created_at = new Date().toISOString();
				clearAssignmentIfClosed(existing);

				await writeTodoFile(filePath, existing);
				return existing;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			const updatedTodo = result as TodoRecord;
			return {
				content: serializeTodoForAgent(updatedTodo),
				metadata: { action: "update", todo: updatedTodo },
			};
		}

		case "append": {
			const normalizedId = requireTodoId(params);
			const filePath = getTodoPath(todosDir, normalizedId);
			if (!existsSync(filePath)) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			const result = await withTodoLock(todosDir, normalizedId, sessionID, async () => {
				const existing = await ensureTodoExists(filePath, normalizedId);
				if (!existing) return { error: `Todo ${formatTodoId(normalizedId)} not found` } as const;
				if (!params.body || !params.body.trim()) {
					return existing;
				}
				const spacer = existing.body.trim().length ? "\n\n" : "";
				existing.body = `${existing.body.replace(/\s+$/, "")}${spacer}${params.body.trim()}\n`;
				await writeTodoFile(filePath, existing);
				return existing;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			const updatedTodo = result as TodoRecord;
			return {
				content: serializeTodoForAgent(updatedTodo),
				metadata: { action: "append", todo: updatedTodo },
			};
		}

		case "claim": {
			const normalizedId = requireTodoId(params);
			const filePath = getTodoPath(todosDir, normalizedId);
			if (!existsSync(filePath)) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			const result = await withTodoLock(todosDir, normalizedId, sessionID, async () => {
				const existing = await ensureTodoExists(filePath, normalizedId);
				if (!existing) return { error: `Todo ${formatTodoId(normalizedId)} not found` } as const;
				if (isTodoClosed(existing.status)) {
					return { error: `Todo ${formatTodoId(normalizedId)} is closed` } as const;
				}
				const assigned = existing.assigned_to_session;
				if (assigned && assigned !== sessionID && !params.force) {
					return {
						error: `Todo ${formatTodoId(normalizedId)} is already assigned to session ${assigned}. Use force to override.`,
					} as const;
				}
				if (assigned !== sessionID) {
					existing.assigned_to_session = sessionID;
					await writeTodoFile(filePath, existing);
				}
				return existing;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			const updatedTodo = result as TodoRecord;
			return {
				content: serializeTodoForAgent(updatedTodo),
				metadata: { action: "claim", todo: updatedTodo },
			};
		}

		case "release": {
			const normalizedId = requireTodoId(params);
			const filePath = getTodoPath(todosDir, normalizedId);
			if (!existsSync(filePath)) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			const result = await withTodoLock(todosDir, normalizedId, sessionID, async () => {
				const existing = await ensureTodoExists(filePath, normalizedId);
				if (!existing) return { error: `Todo ${formatTodoId(normalizedId)} not found` } as const;
				const assigned = existing.assigned_to_session;
				if (!assigned) {
					return existing;
				}
				if (assigned !== sessionID && !params.force) {
					return {
						error: `Todo ${formatTodoId(normalizedId)} is assigned to session ${assigned}. Use force to release.`,
					} as const;
				}
				existing.assigned_to_session = undefined;
				await writeTodoFile(filePath, existing);
				return existing;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			const updatedTodo = result as TodoRecord;
			return {
				content: serializeTodoForAgent(updatedTodo),
				metadata: { action: "release", todo: updatedTodo },
			};
		}

		case "delete": {
			const normalizedId = requireTodoId(params);
			const filePath = getTodoPath(todosDir, normalizedId);
			if (!existsSync(filePath)) {
				fail(`Todo ${formatTodoId(normalizedId)} not found`);
			}
			const result = await withTodoLock(todosDir, normalizedId, sessionID, async () => {
				const existing = await ensureTodoExists(filePath, normalizedId);
				if (!existing) return { error: `Todo ${formatTodoId(normalizedId)} not found` } as const;
				await fs.unlink(filePath);
				return existing;
			});

			if (typeof result === "object" && "error" in result) {
				fail(result.error);
			}

			return {
				content: serializeTodoForAgent(result as TodoRecord),
				metadata: { action: "delete", todo: result as TodoRecord },
			};
		}

		default:
			fail(`Unknown todo action: ${String(action)}`);
	}
}

export default Plugin.define({
	id: "todos",
	async setup(ctx) {
		const projectDir = ctx.location.directory;
		const todosDir = getTodosDir(projectDir, ctx.options ?? {});
		const todosDirLabel = path.relative(projectDir, todosDir) || todosDir;

		try {
			await ensureTodosDir(todosDir);
			const settings = await readTodoSettings(todosDir);
			await garbageCollectTodos(todosDir, settings);
		} catch (error) {
			console.error(`todos plugin: failed to initialise ${todosDir}: ${String(error)}`);
		}

		await ctx.tool.transform((editor) => {
			editor.add({
				name: "todo",
				description:
					`Manage file-based todos in ${todosDirLabel} (list, list-all, get, create, update, append, delete, claim, release). ` +
					"These are the same files the Pi coding agent uses, so todos survive across sessions and tools. " +
					"Use `parent_id` on create/update to create or re-parent subtasks. " +
					"Title is the short summary; body is long-form markdown notes (update replaces, append adds). " +
					"Todo ids are shown as TODO-<hex>; id parameters accept TODO-<hex> or raw hex. " +
					"Claim tasks before working on them; close when complete. " +
					"Prefer this over the session-scoped built-in todo list for durable work.",
				input: {
					type: "object",
					properties: {
						action: {
							type: "string",
							enum: [
								"list",
								"list-all",
								"get",
								"create",
								"update",
								"append",
								"delete",
								"claim",
								"release",
							],
							description:
								"list (open + assigned), list-all (includes closed), get, create, update (replaces body), append (adds to body), delete, claim, release",
						},
						id: {
							type: "string",
							description: "Todo id (TODO-<hex> or raw hex filename)",
						},
						title: { type: "string", description: "Short summary shown in lists" },
						status: { type: "string", description: "Todo status" },
						tags: {
							type: "array",
							items: { type: "string" },
							description: "Todo tag",
						},
						body: {
							type: "string",
							description:
								"Long-form details (markdown). Update replaces; append adds.",
						},
						parent_id: {
							type: "string",
							description:
								"Parent todo id. Set on create/update to make this todo a subtask.",
						},
						force: {
							type: "boolean",
							description: "Override another session's assignment",
						},
					},
					required: ["action"],
					additionalProperties: false,
				},
				async execute(input, context) {
					return executeTodoTool(todosDir, input as TodoToolInput, context.sessionID);
				},
			});
		});

		await ctx.command.transform((editor) => {
			editor.add({
				name: "todos",
				description: `List todos from ${todosDirLabel}`,
				execute: async ({ sessionID, prompt, delivery }) => {
					const query = prompt.text.replace(/^\/todos\b/, "").trim();
					const filterHint = query
						? ` Highlight only todos matching "${query}" (by id, title, tags, status, or assignment), but mention the total counts.`
						: "";
					await ctx.session.prompt({
						...prompt,
						sessionID,
						delivery,
						text:
							`List the file-based todos by calling the todo tool with action "list-all", ` +
							`then present them grouped as assigned / open / closed, showing each TODO id, title, tags, status, and subtask counts where relevant.${filterHint} ` +
							`Do not modify any todos.`,
					});
				},
			});
		});
	},
});
