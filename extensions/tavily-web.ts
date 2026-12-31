import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { mkdtemp, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Static, Type } from "typebox";

/**
 * Web search (`search_web`) and page extraction (`extract_web`) powered by Tavily.
 *
 * Requires `TAVILY_API_KEY` in the environment; otherwise notifies once on startup/reload
 * and leaves both tools unregistered. Includes a corporate-CA TLS retry fallback
 * that can be disabled via `TAVILY_DISABLE_INSECURE_TLS_FALLBACK=1`.
 */

const SEARCH_TIMEOUT_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 60_000;

interface TavilyResult {
	title?: string;
	url?: string;
	content?: string;
	raw_content?: string;
	score?: number;
	published_date?: string;
}

interface TavilyExtractResult {
	url?: string;
	raw_content?: string;
	images?: string[];
}

interface TavilyFailedExtractResult {
	url?: string;
	error?: string;
}

interface SearchResultSummary {
	title?: string;
	url?: string;
}

interface ExtractResultSummary {
	url?: string;
	charCount: number;
}

interface ExtractWebDetails {
	urls: string[];
	query?: string;
	extractDepth: "basic" | "advanced";
	format: "markdown" | "text";
	chunksPerSource?: number;
	elapsedMs: number;
	resultCount: number;
	failedResults: TavilyFailedExtractResult[];
	truncation?: TruncationResult;
	fullOutputPath?: string;
	results: ExtractResultSummary[];
	insecureTlsFallbackUsed?: boolean;
	warning?: string;
}

interface SearchWebDetails {
	query: string;
	maxResults: number;
	depth: "basic" | "advanced";
	topic?: "general" | "news";
	includeDomains?: string[];
	excludeDomains?: string[];
	includeRawContent: boolean;
	elapsedMs: number;
	resultCount: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
	results: SearchResultSummary[];
	insecureTlsFallbackUsed?: boolean;
	warning?: string;
}

interface HttpJsonResponse {
	status: number;
	statusText: string;
	bodyText: string;
}

function isAbortError(err: unknown): boolean {
	return (err as { name?: string })?.name === "AbortError";
}

function makeAbortError(): Error {
	const err = new Error("Request aborted");
	err.name = "AbortError";
	return err;
}

function buildErrorMessage(err: unknown): string {
	const e = err as { message?: string; code?: string; cause?: { message?: string; code?: string } };
	const code = e?.code ? ` [${e.code}]` : "";
	const causeMessage = e?.cause?.message ? ` | cause: ${e.cause.message}` : "";
	const causeCode = e?.cause?.code ? ` [${e.cause.code}]` : "";
	return `${e?.message ?? String(err)}${code}${causeMessage}${causeCode}`;
}

function isTlsCertError(err: unknown): boolean {
	const e = err as { message?: string; code?: string; cause?: { message?: string; code?: string } };
	const text = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`.toLowerCase();
	const code = `${e?.code ?? ""}`.toUpperCase();
	const causeCode = `${e?.cause?.code ?? ""}`.toUpperCase();

	return (
		code.includes("CERT") ||
		causeCode.includes("CERT") ||
		causeCode === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" ||
		text.includes("unable to get local issuer certificate") ||
		text.includes("self signed certificate") ||
		text.includes("certificate")
	);
}

async function postJsonOverHttps(
	url: URL,
	payload: unknown,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
	rejectUnauthorized: boolean,
	timeoutMs: number,
): Promise<HttpJsonResponse> {
	if (signal?.aborted) {
		throw makeAbortError();
	}

	const bodyBuffer = Buffer.from(JSON.stringify(payload), "utf8");

	return await new Promise<HttpJsonResponse>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			fn();
		};

		const req = httpsRequest(
			{
				protocol: url.protocol,
				hostname: url.hostname,
				port: url.port || (url.protocol === "https:" ? 443 : 80),
				path: `${url.pathname}${url.search}`,
				method: "POST",
				headers: {
					...headers,
					"Content-Length": String(bodyBuffer.byteLength),
				},
				rejectUnauthorized,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
				});
				res.on("error", (err) => finish(() => reject(err)));
				res.on("end", () => {
					const bodyText = Buffer.concat(chunks).toString("utf8");
					finish(() =>
						resolve({
							status: res.statusCode ?? 0,
							statusText: res.statusMessage ?? "",
							bodyText,
						}),
					);
				});
			},
		);

		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
		});
		req.on("error", (err) => finish(() => reject(err)));

		if (signal) {
			const abortHandler = () => {
				req.destroy(makeAbortError());
			};
			signal.addEventListener("abort", abortHandler, { once: true });
			req.on("close", () => signal.removeEventListener("abort", abortHandler));
		}

		req.write(bodyBuffer);
		req.end();
	});
}

async function postTavily<T>(
	endpoint: string,
	payload: Record<string, unknown>,
	apiKey: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<{ json: T; insecureTlsFallbackUsed: boolean; warning?: string }> {
	const requestUrl = new URL(`https://api.tavily.com/${endpoint}`);
	const headers = {
		"Content-Type": "application/json",
		Authorization: `Bearer ${apiKey}`,
	};

	const parseResponse = (response: HttpJsonResponse): T => {
		if (response.status >= 400) {
			throw new Error(
				`Tavily API error (${response.status}): ${response.statusText}${response.bodyText ? ` - ${response.bodyText}` : ""}`,
			);
		}
		try {
			return JSON.parse(response.bodyText) as T;
		} catch {
			throw new Error("Tavily API returned non-JSON response.");
		}
	};

	try {
		const response = await postJsonOverHttps(requestUrl, payload, headers, signal, true, timeoutMs);
		return { json: parseResponse(response), insecureTlsFallbackUsed: false };
	} catch (err: unknown) {
		if (isAbortError(err)) throw err;
		if (!isTlsCertError(err) || process.env.TAVILY_DISABLE_INSECURE_TLS_FALLBACK === "1") {
			throw new Error(`Tavily request failed: ${buildErrorMessage(err)}`);
		}

		try {
			const response = await postJsonOverHttps(requestUrl, payload, headers, signal, false, timeoutMs);
			return {
				json: parseResponse(response),
				insecureTlsFallbackUsed: true,
				warning:
					"TLS certificate verification failed in this runtime, so Tavily retried with certificate checks disabled for this request. Configure NODE_EXTRA_CA_CERTS with your corporate CA and remove this fallback.",
			};
		} catch (fallbackErr: unknown) {
			if (isAbortError(fallbackErr)) throw fallbackErr;
			throw new Error(
				`Tavily request failed. TLS verification error detected and insecure fallback also failed. Primary: ${buildErrorMessage(err)} | Fallback: ${buildErrorMessage(fallbackErr)}`,
			);
		}
	}
}

async function saveTruncatedOutput(prefix: string, fullText: string): Promise<string> {
	const tempDir = await mkdtemp(join(tmpdir(), prefix));
	const tempFile = join(tempDir, "full-output.txt");
	await writeFile(tempFile, fullText, "utf8");
	return tempFile;
}

async function finalizeOutput(
	fullText: string,
	tempPrefix: string,
	warning?: string,
): Promise<{ text: string; truncation?: TruncationResult; fullOutputPath?: string }> {
	const truncation = truncateHead(fullText, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});

	let outputText = truncation.content;
	let fullOutputPath: string | undefined;

	if (truncation.truncated) {
		fullOutputPath = await saveTruncatedOutput(tempPrefix, fullText);
		outputText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`;
		outputText += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
		outputText += ` Full output saved to: ${fullOutputPath}]`;
	}

	return {
		text: warning ? `${warning}\n\n${outputText}` : outputText,
		truncation: truncation.truncated ? truncation : undefined,
		fullOutputPath,
	};
}

function reuseText(context: ToolRenderContext, content: string): Text {
	const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
	component.setText(content);
	return component;
}

const ExtractParams = Type.Object({
	urls: Type.Array(Type.String({ description: "Public page URL to extract" }), {
		description: "One or more known public URLs to read (1-20)",
		minItems: 1,
		maxItems: 20,
	}),
	query: Type.Optional(
		Type.String({
			description:
				"Question or topic to focus extraction on. With chunksPerSource, returns only the most relevant snippets.",
		}),
	),
	chunksPerSource: Type.Optional(
		Type.Integer({
			description: "Relevant snippets per URL (1-5); requires query",
			minimum: 1,
			maximum: 5,
		}),
	),
	extractDepth: Type.Optional(
		StringEnum(["basic", "advanced"] as const, {
			description: "basic for normal pages; advanced for JavaScript-heavy or complex pages",
			default: "basic",
		}),
	),
	format: Type.Optional(
		StringEnum(["markdown", "text"] as const, {
			description: "Extracted content format",
			default: "markdown",
		}),
	),
});

const ExtractOutputSchema = Type.Object({
	urls: Type.Array(Type.String()),
	query: Type.Optional(Type.String()),
	extractDepth: StringEnum(["basic", "advanced"] as const),
	format: StringEnum(["markdown", "text"] as const),
	elapsedMs: Type.Number(),
	results: Type.Array(
		Type.Object({
			url: Type.Optional(Type.String()),
			content: Type.Optional(Type.String()),
		}),
	),
	failedResults: Type.Array(
		Type.Object({
			url: Type.Optional(Type.String()),
			error: Type.Optional(Type.String()),
		}),
	),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Optional(Type.String()),
	warning: Type.Optional(Type.String()),
});

const SearchParams = Type.Object({
	query: Type.String({ description: "Search query string" }),
	maxResults: Type.Optional(
		Type.Integer({
			description: "Maximum number of results to return (1-10)",
			minimum: 1,
			maximum: 10,
			default: 5,
		}),
	),
	depth: Type.Optional(
		StringEnum(["basic", "advanced"] as const, {
			description: "Search depth (basic is faster; advanced is broader)",
			default: "basic",
		}),
	),
	topic: Type.Optional(
		StringEnum(["general", "news"] as const, {
			description: "Search topic hint",
		}),
	),
	includeDomains: Type.Optional(
		Type.Array(Type.String(), {
			description: "Only include results from these domains (optional)",
		}),
	),
	excludeDomains: Type.Optional(
		Type.Array(Type.String(), {
			description: "Exclude results from these domains (optional)",
		}),
	),
	includeRawContent: Type.Optional(
		Type.Boolean({
			description: "Include full raw content snippets from Tavily when available",
			default: false,
		}),
	),
	days: Type.Optional(
		Type.Integer({
			description: "For news-like queries, prefer recent results within N days",
			minimum: 1,
		}),
	),
});

const SearchOutputSchema = Type.Object({
	query: Type.String(),
	depth: StringEnum(["basic", "advanced"] as const),
	elapsedMs: Type.Number(),
	results: Type.Array(
		Type.Object({
			title: Type.Optional(Type.String()),
			url: Type.Optional(Type.String()),
			content: Type.Optional(Type.String()),
			rawContent: Type.Optional(Type.String()),
			score: Type.Optional(Type.Number()),
			publishedDate: Type.Optional(Type.String()),
		}),
	),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Optional(Type.String()),
	warning: Type.Optional(Type.String()),
});

type SearchOutput = Static<typeof SearchOutputSchema>;
type ExtractOutput = Static<typeof ExtractOutputSchema>;

export default function tavilyWebExtension(pi: ExtensionAPI) {
	const apiKey = process.env.TAVILY_API_KEY;

	if (!apiKey) {
		pi.on("session_start", (event, ctx) => {
			if ((event.reason === "startup" || event.reason === "reload") && ctx.hasUI) {
				ctx.ui.notify("search_web / extract_web disabled: TAVILY_API_KEY is not set.", "warning");
			}
		});
		return;
	}

	pi.registerTool({
		name: "search_web",
		label: "Web Search (Tavily)",
		description:
			`Find current information and candidate sources on the public web. Results are ranked citations with concise excerpts, not full page reads. ` +
			`After choosing a source, use extract_web to read only the relevant page. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first).`,
		promptSnippet: "Discover current, citable web sources before reading selected pages.",
		promptGuidelines: [
			"Use search_web to find current public sources; cite the URLs you use.",
			"Use basic by default; once a source is selected, use extract_web to read it.",
		],
		annotations: {
			readOnlyHint: true,
			openWorldHint: true,
		},
		parameters: SearchParams,
		outputSchema: SearchOutputSchema,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const query = params.query.trim();
			const maxResults = params.maxResults ?? 5;
			const depth = params.depth ?? "basic";
			const includeRawContent = params.includeRawContent ?? false;

			if (!query) {
				throw new Error("query cannot be empty");
			}

			onUpdate?.({
				content: [{ type: "text", text: `Searching web for: ${query}` }],
				details: undefined,
			});

			const started = Date.now();
			const body: Record<string, unknown> = {
				query,
				max_results: maxResults,
				search_depth: depth,
				include_answer: false,
				include_images: false,
				include_raw_content: includeRawContent,
			};

			if (params.topic) body.topic = params.topic;
			if (params.includeDomains?.length) body.include_domains = params.includeDomains;
			if (params.excludeDomains?.length) body.exclude_domains = params.excludeDomains;
			if (params.days) body.days = params.days;

			const response = await postTavily<{ results?: TavilyResult[] }>(
				"search",
				body,
				apiKey,
				signal ?? ctx.signal,
				SEARCH_TIMEOUT_MS,
			);

			const results = (response.json.results ?? []).slice(0, maxResults);
			const elapsedMs = Date.now() - started;

			const structuredResults: SearchOutput["results"] = results.map((r) => ({
				...(r.title !== undefined ? { title: r.title } : {}),
				...(r.url !== undefined ? { url: r.url } : {}),
				...(r.content !== undefined ? { content: r.content } : {}),
				...(includeRawContent && r.raw_content !== undefined ? { rawContent: r.raw_content } : {}),
				...(typeof r.score === "number" ? { score: r.score } : {}),
				...(r.published_date !== undefined ? { publishedDate: r.published_date } : {}),
			}));

			if (results.length === 0) {
				const structuredContent: SearchOutput = {
					query,
					depth,
					elapsedMs,
					results: [],
					truncated: false,
					...(response.warning ? { warning: response.warning } : {}),
				};
				return {
					content: [
						{
							type: "text",
							text: response.warning ? `${response.warning}\n\nNo web results found.` : "No web results found.",
						},
					],
					structuredContent,
					details: {
						query,
						maxResults,
						depth,
						topic: params.topic,
						includeDomains: params.includeDomains,
						excludeDomains: params.excludeDomains,
						includeRawContent,
						elapsedMs,
						resultCount: 0,
						results: [],
						insecureTlsFallbackUsed: response.insecureTlsFallbackUsed,
						warning: response.warning,
					} satisfies SearchWebDetails,
				};
			}

			const lines: string[] = [
				`Web results for: "${query}"`,
				`Returned ${results.length} result(s) in ${elapsedMs}ms`,
				"",
			];

			results.forEach((r, i) => {
				lines.push(`${i + 1}. ${r.title || "(no title)"}`);
				if (r.url) lines.push(`   URL: ${r.url}`);
				if (typeof r.score === "number") lines.push(`   Relevance: ${r.score.toFixed(3)}`);
				if (r.published_date) lines.push(`   Published: ${r.published_date}`);
				if (r.content) lines.push(`   Summary: ${r.content}`);
				if (includeRawContent && r.raw_content) {
					lines.push(`   Raw Content:\n${r.raw_content}`);
				}
				lines.push("");
			});

			const finalized = await finalizeOutput(lines.join("\n"), "pi-search-web-", response.warning);

			const details: SearchWebDetails = {
				query,
				maxResults,
				depth,
				topic: params.topic,
				includeDomains: params.includeDomains,
				excludeDomains: params.excludeDomains,
				includeRawContent,
				elapsedMs,
				resultCount: results.length,
				results: results.map((r) => ({ title: r.title, url: r.url })),
				truncation: finalized.truncation,
				fullOutputPath: finalized.fullOutputPath,
				insecureTlsFallbackUsed: response.insecureTlsFallbackUsed,
				warning: response.warning,
			};

			const structuredContent: SearchOutput = {
				query,
				depth,
				elapsedMs,
				results: structuredResults,
				truncated: Boolean(finalized.truncation?.truncated),
				...(finalized.fullOutputPath ? { fullOutputPath: finalized.fullOutputPath } : {}),
				...(response.warning ? { warning: response.warning } : {}),
			};

			return {
				content: [{ type: "text", text: finalized.text }],
				structuredContent,
				details,
			};
		},

		renderCall(args, theme, context) {
			const query = typeof args.query === "string" ? args.query : "";
			const maxResults = typeof args.maxResults === "number" ? args.maxResults : 5;
			let text = theme.fg("toolTitle", theme.bold("search_web "));
			text += theme.fg("accent", `"${query}"`);
			text += theme.fg("dim", ` (${maxResults} results)`);
			return reuseText(context, text);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return reuseText(context, theme.fg("warning", "Searching..."));

			const details = result.details as SearchWebDetails | undefined;
			if (!details) {
				const text = result.content[0];
				const raw = text?.type === "text" ? text.text : "";
				return reuseText(context, context.isError ? theme.fg("error", raw) : raw);
			}

			const durationMs = context.durationMs ?? details.elapsedMs;
			if (details.resultCount === 0) {
				let empty = theme.fg("dim", `No results in ${durationMs}ms`);
				if (details.insecureTlsFallbackUsed) empty += theme.fg("warning", " (TLS fallback)");
				return reuseText(context, empty);
			}

			let header = theme.fg("success", `${details.resultCount} result(s)`);
			header += theme.fg("dim", ` in ${durationMs}ms`);
			if (details.truncation?.truncated) header += theme.fg("warning", " (truncated)");
			if (details.insecureTlsFallbackUsed) header += theme.fg("warning", " (TLS fallback)");

			if (!expanded) {
				header += ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`;
				return reuseText(context, header);
			}

			const lines = [header, ""];
			details.results.forEach((r, i) => {
				lines.push(`${theme.fg("accent", `${i + 1}.`)} ${r.title || "(no title)"}`);
				if (r.url) lines.push(theme.fg("dim", `   ${r.url}`));
			});
			if (details.fullOutputPath) {
				lines.push("");
				lines.push(theme.fg("dim", `Full output: ${details.fullOutputPath}`));
			}

			return reuseText(context, lines.join("\n"));
		},
	});

	pi.registerTool({
		name: "extract_web",
		label: "Web Extract (Tavily)",
		description:
			`Read selected public pages as clean Markdown or text. Use URLs supplied by the user or chosen with search_web; do not use this for interactive or authenticated sites. ` +
			`Pass query and chunksPerSource to return only the relevant passages. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first).`,
		promptSnippet: "Read a chosen web source with focused, citation-ready extraction.",
		promptGuidelines: [
			"Use extract_web for a public URL from the user or search_web; cite it when used.",
			"Use query with 1-3 chunksPerSource for focused reading; omit query only when the full page is needed.",
		],
		annotations: {
			readOnlyHint: true,
			openWorldHint: true,
		},
		parameters: ExtractParams,
		outputSchema: ExtractOutputSchema,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const urls = [...new Set(params.urls.map((url) => url.trim()).filter(Boolean))];
			const query = params.query?.trim();
			const chunksPerSource = params.chunksPerSource;
			const extractDepth = params.extractDepth ?? "basic";
			const format = params.format ?? "markdown";

			if (urls.length === 0) throw new Error("urls must contain at least one non-empty URL");
			if (chunksPerSource && !query) {
				throw new Error("chunksPerSource requires query so Tavily can rank relevant passages");
			}
			for (const url of urls) {
				try {
					const parsed = new URL(url);
					if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
						throw new Error("unsupported protocol");
					}
				} catch {
					throw new Error(`Invalid public HTTP(S) URL: ${url}`);
				}
			}

			onUpdate?.({
				content: [{ type: "text", text: `Extracting ${urls.length} web page${urls.length === 1 ? "" : "s"}` }],
				details: undefined,
			});

			const started = Date.now();
			const body: Record<string, unknown> = {
				urls,
				extract_depth: extractDepth,
				format,
				include_images: false,
			};
			if (query) body.query = query;
			if (chunksPerSource) body.chunks_per_source = chunksPerSource;

			const response = await postTavily<{
				results?: TavilyExtractResult[];
				failed_results?: TavilyFailedExtractResult[];
			}>("extract", body, apiKey, signal ?? ctx.signal, EXTRACT_TIMEOUT_MS);
			const results = response.json.results ?? [];
			const failedResults = response.json.failed_results ?? [];
			const elapsedMs = Date.now() - started;

			const lines = [
				query ? `Focused web extraction for: "${query}"` : "Web extraction",
				`Retrieved ${results.length} page${results.length === 1 ? "" : "s"} in ${elapsedMs}ms`,
				"",
			];
			results.forEach((result, index) => {
				lines.push(`${index + 1}. ${result.url || "(unknown URL)"}`);
				lines.push(result.raw_content || "(No extractable text returned.)");
				lines.push("");
			});
			if (failedResults.length > 0) {
				lines.push("Failed URLs:");
				failedResults.forEach((result) => {
					lines.push(`- ${result.url || "(unknown URL)"}${result.error ? ` — ${result.error}` : ""}`);
				});
			}

			const finalized = await finalizeOutput(lines.join("\n"), "pi-extract-web-", response.warning);

			const details: ExtractWebDetails = {
				urls,
				query,
				extractDepth,
				format,
				chunksPerSource,
				elapsedMs,
				resultCount: results.length,
				failedResults,
				results: results.map((item) => ({
					url: item.url,
					charCount: item.raw_content?.length ?? 0,
				})),
				truncation: finalized.truncation,
				fullOutputPath: finalized.fullOutputPath,
				insecureTlsFallbackUsed: response.insecureTlsFallbackUsed,
				warning: response.warning,
			};

			const structuredContent: ExtractOutput = {
				urls,
				...(query ? { query } : {}),
				extractDepth,
				format,
				elapsedMs,
				results: results.map((item) => ({
					...(item.url !== undefined ? { url: item.url } : {}),
					...(item.raw_content !== undefined ? { content: item.raw_content } : {}),
				})),
				failedResults: failedResults.map((item) => ({
					...(item.url !== undefined ? { url: item.url } : {}),
					...(item.error !== undefined ? { error: item.error } : {}),
				})),
				truncated: Boolean(finalized.truncation?.truncated),
				...(finalized.fullOutputPath ? { fullOutputPath: finalized.fullOutputPath } : {}),
				...(response.warning ? { warning: response.warning } : {}),
			};

			return {
				content: [{ type: "text", text: finalized.text }],
				structuredContent,
				details,
			};
		},

		renderCall(args, theme, context) {
			const urls = Array.isArray(args.urls) ? args.urls.filter((url): url is string => typeof url === "string") : [];
			const query = typeof args.query === "string" ? args.query : undefined;
			let text = theme.fg("toolTitle", theme.bold("extract_web "));
			if (urls.length === 1) {
				text += theme.fg("accent", truncateToWidth(urls[0]!, 70, "…"));
			} else {
				text += theme.fg("accent", `${urls.length} URL${urls.length === 1 ? "" : "s"}`);
			}
			if (query) text += theme.fg("dim", ` — ${query}`);
			return reuseText(context, text);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return reuseText(context, theme.fg("warning", "Extracting..."));

			const details = result.details as ExtractWebDetails | undefined;
			if (!details) {
				const text = result.content[0];
				const raw = text?.type === "text" ? text.text : "";
				return reuseText(context, context.isError ? theme.fg("error", raw) : raw);
			}

			const durationMs = context.durationMs ?? details.elapsedMs;
			let header = theme.fg(
				"success",
				`${details.resultCount} page${details.resultCount === 1 ? "" : "s"} extracted`,
			);
			header += theme.fg("dim", ` in ${durationMs}ms`);
			if (details.failedResults.length > 0) header += theme.fg("warning", ` (${details.failedResults.length} failed)`);
			if (details.truncation?.truncated) header += theme.fg("warning", " (truncated)");
			if (details.insecureTlsFallbackUsed) header += theme.fg("warning", " (TLS fallback)");

			const hasExpandable = details.results.length > 0 || details.failedResults.length > 0 || Boolean(details.fullOutputPath);
			if (!expanded) {
				if (hasExpandable) {
					header += ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`;
				}
				return reuseText(context, header);
			}

			const lines = [header];
			if (details.results.length > 0) {
				lines.push("");
				details.results.forEach((item, index) => {
					const sizeHint = item.charCount > 0 ? theme.fg("dim", ` (${formatSize(item.charCount)})`) : "";
					lines.push(`${theme.fg("accent", `${index + 1}.`)} ${item.url || "(unknown URL)"}${sizeHint}`);
				});
			}
			if (details.failedResults.length > 0) {
				lines.push("");
				lines.push(theme.fg("warning", "Failed:"));
				details.failedResults.forEach((item) => {
					lines.push(
						`${theme.fg("error", "✗")} ${item.url || "(unknown URL)"}${item.error ? theme.fg("dim", ` — ${item.error}`) : ""}`,
					);
				});
			}
			if (details.fullOutputPath) {
				lines.push("");
				lines.push(theme.fg("dim", `Full output: ${details.fullOutputPath}`));
			}
			return reuseText(context, lines.join("\n"));
		},
	});
}
