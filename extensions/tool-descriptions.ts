import {
	createBashToolDefinition,
	createCodemodeExtension,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

/**
 * Adds a required `description` to `bash` and `codemode`: the model's note to its future self, kept by Shake as the
 * call's permanent record and shown above the call in the TUI. Bash results also carry `details.outcome`
 * ("exit N", "no output", "timed out", "aborted") when the call was not a plain success with output.
 */
function descriptionField(noun: string, example: string) {
	return Type.String({
		description: `What this ${noun} does, in 5-10 words (e.g. "${example}"). Long conversations may later be abridged, keeping only this description in place of the ${noun} and its output, so make it specific enough to tell later what you did.`,
	});
}

function withDescriptionHeader(
	renderCall: NonNullable<ToolDefinition["renderCall"]>,
): NonNullable<ToolDefinition["renderCall"]> {
	return (args, theme, context) => {
		// The built-in call renderer also starts the row's elapsed-time timer.
		const call = renderCall(args, theme, { ...context, lastComponent: undefined });
		const description = (args as { description?: string }).description;
		if (!description) return call;
		const view = new Container();
		view.addChild(new Text(theme.fg("muted", `# ${description}`), 0, 0));
		view.addChild(call);
		return view;
	};
}

export default function toolDescriptions(pi: ExtensionAPI) {
	// --- bash ---
	// Bash defines no prepareArguments; dropping the slot lets the spread accept the extended schema.
	const { prepareArguments: _, ...bash } = createBashToolDefinition(process.cwd());
	const createBash = () => {
		const { shellCommandPrefix, shellPath } = pi.getSettings();
		return createBashToolDefinition(process.cwd(), { commandPrefix: shellCommandPrefix, shellPath });
	};

	pi.registerTool({
		...bash,
		parameters: Type.Object({
			description: descriptionField("command", "Find callers of parseConfig in src"),
			...bash.parameters.properties,
		}),

		async execute(toolCallId, { description: _description, ...params }, signal, onUpdate, ctx) {
			try {
				const result = await createBash().execute(toolCallId, params, signal, onUpdate, ctx);
				const { exit_code, output } = result.structuredContent as { exit_code: number; output: string };
				const outcome = exit_code ? `exit ${exit_code}` : output.trim() ? undefined : "no output";
				return { ...result, details: { ...result.details, outcome } };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const outcome = signal?.aborted ? "aborted" : message.includes("Command timed out") ? "timed out" : undefined;
				if (!outcome) throw error;
				return { content: [{ type: "text", text: message }], details: { outcome }, isError: true };
			}
		},

		renderCall: withDescriptionHeader(bash.renderCall!),
	});

	// --- codemode ---
	// Pi only exports `createCodemodeExtension`, so intercept its registration to wrap the built-in definition.
	let codemodeTool: ToolDefinition | undefined;
	createCodemodeExtension()(
		Object.create(pi, {
			registerTool: {
				value(tool: ToolDefinition) {
					codemodeTool = tool;
				},
			},
		}) as ExtensionAPI,
	);
	if (!codemodeTool) return;

	const { prepareArguments: _cm, ...codemode } = codemodeTool;
	pi.registerTool({
		...codemode,
		// Turnkey setup: upstream registers codemode inactive (defaultActive: false) for opt-in via
		// --tools/defaultTools. This package is opinionated, so force it active on registration;
		// --exclude-tools or a plain --tools list can still disable it for one invocation.
		defaultActive: true,
		parameters: Type.Object({
			description: descriptionField("script", "Read all config files and find duplicate keys"),
			...(codemode.parameters as Type.TObject).properties,
		}),
		// Grammar constrained sampling requires a single required string property; use strict JSON Schema instead.
		constrainedSampling: { type: "json_schema", strict: "prefer" },

		async execute(toolCallId, { description: _description, ...params }, signal, onUpdate, ctx) {
			return codemode.execute(toolCallId, params, signal, onUpdate, ctx);
		},

		renderCall: withDescriptionHeader(codemode.renderCall!),
	});
}
