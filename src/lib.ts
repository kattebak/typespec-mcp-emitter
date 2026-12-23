import { createTypeSpecLibrary, paramMessage } from "@typespec/compiler";

export interface McpEmitterOptions {
	"package-name"?: string;
	"package-version"?: string;
}

export const $lib = createTypeSpecLibrary({
	name: "@kattebak/typespec-mcp-emitter",
	diagnostics: {
		"invalid-tool-name": {
			severity: "error",
			messages: {
				default: paramMessage`Tool name "${"name"}" must match ^[A-Za-z0-9_.-]{1,128}$.`,
			},
		},
		"invalid-tool-input-name": {
			severity: "error",
			messages: {
				default: paramMessage`Tool input name "${"name"}" must match ^[A-Za-z0-9_.-]{1,64}$.`,
			},
		},
		"tool-input-name-on-body": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} takes "${"name"}" in its body. @toolInputName renames only a path, query or header parameter.`,
			},
		},
		"invalid-tool-preset": {
			severity: "error",
			messages: {
				default: paramMessage`Preset "${"name"}" of operation ${"operation"} fixes "${"input"}", which the operation doesn't take.`,
				value: paramMessage`Preset "${"name"}" of operation ${"operation"} fixes "${"input"}" to a value the operation refuses.`,
			},
		},
		"empty-not-tool-reason": {
			severity: "error",
			messages: {
				default: "@notTool needs a reason that is not empty.",
			},
		},
		"not-tool-with-override": {
			severity: "error",
			messages: {
				default: paramMessage`Operation "${"operation"}" carries @notTool and a tool override at once.`,
			},
		},
		"duplicate-tool-name": {
			severity: "error",
			messages: {
				default: paramMessage`Tool name "${"name"}" is used by both ${"first"} and ${"second"}. Give one of them a @toolName.`,
			},
		},
		"missing-tool-description": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} has neither @toolDescription nor @doc.`,
			},
		},
		"body-not-json": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} takes a ${"contentTypes"} body; a tool input needs application/json.`,
			},
		},
		"body-not-object": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} takes a body that is not an object, so it cannot merge into one tool input.`,
			},
		},
		"input-name-clash": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} has two inputs named "${"name"}".`,
			},
		},
		"recursive-input": {
			severity: "error",
			messages: {
				default: paramMessage`Operation ${"operation"} takes an input that refers to itself and has ${"part"}. Its tool could miss fields or refuse a valid call.`,
			},
		},
	},
	state: {
		toolName: { description: "Tool name override for an operation" },
		toolDescription: {
			description: "Tool description override for an operation",
		},
		toolEffect: { description: "Tool effect override for an operation" },
		toolIdempotent: {
			description: "Tool idempotent hint override for an operation",
		},
		toolOpenWorld: {
			description:
				"Open world hint of an operation, or of all in an interface or namespace",
		},
		toolInputName: { description: "Tool input name of a parameter" },
		toolPreset: {
			description: "Tools of an operation that fix some of its inputs",
		},
		notTool: {
			description:
				"Reason an operation, interface or namespace is kept off MCP",
		},
	},
	emitter: {
		options: {
			type: "object",
			additionalProperties: false,
			properties: {
				"package-name": { type: "string", nullable: true },
				"package-version": { type: "string", nullable: true },
			},
			required: [],
		},
	},
});

export const {
	reportDiagnostic,
	createDiagnostic,
	stateKeys: StateKeys,
} = $lib;
