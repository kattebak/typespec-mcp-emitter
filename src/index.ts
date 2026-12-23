import type { Program } from "@typespec/compiler";
import { validateNotToolOverrides } from "./decorators.js";

export {
	$notTool,
	$toolDescription,
	$toolEffect,
	$toolIdempotent,
	$toolInputName,
	$toolName,
	$toolOpenWorld,
	$toolPreset,
	getNotToolReason,
	getToolDescription,
	getToolEffect,
	getToolIdempotent,
	getToolInputName,
	getToolName,
	getToolOpenWorld,
	getToolPresets,
	namespace,
	TOOL_EFFECTS,
	type ToolEffect,
	type ToolPreset,
} from "./decorators.js";
export {
	annotationsForVerb,
	deriveCatalogues,
	type ExcludedOperation,
	type ServiceCatalogue,
	type Tool,
	type ToolAnnotations,
	type ToolBinding,
	toSnakeCase,
} from "./derive.js";
export { $onEmit } from "./emitter.js";
export type { InputSchema } from "./input-schema.js";
export { $lib, type McpEmitterOptions } from "./lib.js";

export function $onValidate(program: Program): void {
	validateNotToolOverrides(program);
}
