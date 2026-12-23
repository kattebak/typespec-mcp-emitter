import {
	type DecoratorContext,
	type EnumMember,
	type Interface,
	isValue,
	type ModelProperty,
	type Namespace,
	type Operation,
	type Program,
	serializeValueAsJson,
	type Type,
	type Value,
} from "@typespec/compiler";
import { reportDiagnostic, StateKeys } from "./lib.js";

export const namespace = "Kattebak.Mcp";

export const TOOL_EFFECTS = ["Read", "Change", "Destroy"] as const;

export type ToolEffect = (typeof TOOL_EFFECTS)[number];

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const INPUT_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

const OVERRIDE_KEYS = [
	StateKeys.toolName,
	StateKeys.toolDescription,
	StateKeys.toolEffect,
	StateKeys.toolIdempotent,
	StateKeys.toolPreset,
];

export interface ToolPreset {
	name: string;
	/** The JSON value of each input the tool fills in itself, by its name in the tool. */
	inputs: Record<string, unknown>;
	description: string;
	/** Only when the tool has another effect than its operation. */
	effect?: ToolEffect;
}

function isToolEffect(name: string): name is ToolEffect {
	return TOOL_EFFECTS.some((effect) => effect === name);
}

function toToolEffect({ name }: EnumMember): ToolEffect {
	if (!isToolEffect(name)) {
		throw new Error(`Unknown ToolEffect member ${name}`);
	}
	return name;
}

/** TypeSpec hands a decorator plain JSON, except for a value such as an enum member or a date. */
function toJson(program: Program, value: unknown): unknown {
	if (typeof value !== "object" || value === null) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => toJson(program, item));
	}
	const typed = value as Value;
	if (isValue(typed)) {
		return serializeValueAsJson(program, typed, typed.type);
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, toJson(program, item)]),
	);
}

function isOperation(type: Type): type is Operation {
	return type.kind === "Operation";
}

export function $toolName(
	context: DecoratorContext,
	target: Operation,
	name: string,
): void {
	if (!TOOL_NAME_PATTERN.test(name)) {
		reportDiagnostic(context.program, {
			code: "invalid-tool-name",
			target: context.decoratorTarget,
			format: { name },
		});
		return;
	}

	context.program.stateMap(StateKeys.toolName).set(target, name);
}

export function getToolName(
	program: Program,
	target: Operation,
): string | undefined {
	return program.stateMap(StateKeys.toolName).get(target);
}

export function $toolDescription(
	context: DecoratorContext,
	target: Operation,
	text: string,
): void {
	context.program.stateMap(StateKeys.toolDescription).set(target, text);
}

export function getToolDescription(
	program: Program,
	target: Operation,
): string | undefined {
	return program.stateMap(StateKeys.toolDescription).get(target);
}

export function $toolEffect(
	context: DecoratorContext,
	target: Operation,
	effect: EnumMember,
): void {
	context.program
		.stateMap(StateKeys.toolEffect)
		.set(target, toToolEffect(effect));
}

export function getToolEffect(
	program: Program,
	target: Operation,
): ToolEffect | undefined {
	return program.stateMap(StateKeys.toolEffect).get(target);
}

export function $toolIdempotent(
	context: DecoratorContext,
	target: Operation,
	idempotent: boolean,
): void {
	context.program.stateMap(StateKeys.toolIdempotent).set(target, idempotent);
}

export function getToolIdempotent(
	program: Program,
	target: Operation,
): boolean | undefined {
	return program.stateMap(StateKeys.toolIdempotent).get(target);
}

export function $toolOpenWorld(
	context: DecoratorContext,
	target: Operation | Interface | Namespace,
	openWorld: boolean,
): void {
	context.program.stateMap(StateKeys.toolOpenWorld).set(target, openWorld);
}

export function getToolOpenWorld(
	program: Program,
	target: Operation,
): boolean | undefined {
	return nearestMark(program.stateMap(StateKeys.toolOpenWorld), target);
}

export function $toolInputName(
	context: DecoratorContext,
	target: ModelProperty,
	name: string,
): void {
	if (!INPUT_NAME_PATTERN.test(name)) {
		reportDiagnostic(context.program, {
			code: "invalid-tool-input-name",
			target: context.decoratorTarget,
			format: { name },
		});
		return;
	}

	context.program.stateMap(StateKeys.toolInputName).set(target, name);
}

export function getToolInputName(
	program: Program,
	target: ModelProperty,
): string | undefined {
	return program.stateMap(StateKeys.toolInputName).get(target);
}

export function $toolPreset(
	context: DecoratorContext,
	target: Operation,
	name: string,
	inputs: Record<string, unknown>,
	description: string,
	effect?: EnumMember,
): void {
	if (!TOOL_NAME_PATTERN.test(name)) {
		reportDiagnostic(context.program, {
			code: "invalid-tool-name",
			target: context.decoratorTarget,
			format: { name },
		});
		return;
	}

	const preset: ToolPreset = {
		name,
		inputs: Object.fromEntries(
			Object.entries(inputs).map(([input, value]) => [
				input,
				toJson(context.program, value),
			]),
		),
		description,
		...(effect === undefined ? {} : { effect: toToolEffect(effect) }),
	};
	// TypeSpec runs the decorator closest to the operation first.
	context.program
		.stateMap(StateKeys.toolPreset)
		.set(target, [preset, ...getToolPresets(context.program, target)]);
}

export function getToolPresets(
	program: Program,
	target: Operation,
): readonly ToolPreset[] {
	return program.stateMap(StateKeys.toolPreset).get(target) ?? [];
}

export function $notTool(
	context: DecoratorContext,
	target: Operation | Interface | Namespace,
	reason: string,
): void {
	if (reason.trim() === "") {
		reportDiagnostic(context.program, {
			code: "empty-not-tool-reason",
			target: context.decoratorTarget,
		});
		return;
	}

	context.program.stateMap(StateKeys.notTool).set(target, reason);
}

export function getNotToolReason(
	program: Program,
	target: Operation,
): string | undefined {
	return nearestMark(program.stateMap(StateKeys.notTool), target);
}

/** The mark on the operation itself, else on its interface, else on the closest namespace around it. */
function nearestMark<Mark>(
	marks: Map<Type, Mark>,
	target: Operation,
): Mark | undefined {
	const own = marks.get(target);
	if (own !== undefined) {
		return own;
	}

	if (target.interface !== undefined) {
		const inherited = marks.get(target.interface);
		if (inherited !== undefined) {
			return inherited;
		}
	}

	let scope = target.interface?.namespace ?? target.namespace;
	while (scope !== undefined) {
		const mark = marks.get(scope);
		if (mark !== undefined) {
			return mark;
		}
		scope = scope.namespace;
	}

	return undefined;
}

export function validateNotToolOverrides(program: Program): void {
	for (const target of program.stateMap(StateKeys.notTool).keys()) {
		if (!isOperation(target)) {
			continue;
		}

		const overridden = OVERRIDE_KEYS.some((key) =>
			program.stateMap(key).has(target),
		);
		if (!overridden) {
			continue;
		}

		reportDiagnostic(program, {
			code: "not-tool-with-override",
			target,
			format: { operation: target.name },
		});
	}
}
