import {
	createDiagnosticCollector,
	type Diagnostic,
	getDoc,
	getNamespaceFullName,
	getService,
	getTypeName,
	type ModelProperty,
	type Operation,
	type Program,
} from "@typespec/compiler";
import {
	getAllHttpServices,
	type HttpOperation,
	type HttpService,
	type HttpVerb,
} from "@typespec/http";
import { resolveOperationId } from "@typespec/openapi";
import type { Format } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
	getNotToolReason,
	getToolDescription,
	getToolEffect,
	getToolIdempotent,
	getToolName,
	getToolOpenWorld,
	getToolPresets,
	type ToolEffect,
	type ToolPreset,
} from "./decorators.js";
import {
	bodyPropertiesOf,
	deriveInputSchema,
	getOpenApiDocuments,
	type InputSchema,
	inputNameOf,
	type JsonObject,
} from "./input-schema.js";
import { createDiagnostic } from "./lib.js";
import { toJson } from "./preset-value.js";

export interface ToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	/** Only when the contract says so. A client reads a missing hint as true. */
	openWorldHint?: boolean;
}

export interface ToolBinding {
	operationId: string;
	method: Uppercase<HttpVerb>;
	path: string;
	pathParameters: string[];
	queryParameters: string[];
	headerParameters: string[];
	bodyProperties: string[];
	/** The name in the request, for each input that has another name in the tool. */
	wireNames?: Record<string, string>;
	/** The value the request takes for each input that a preset fixes, by its name in the tool. */
	fixedInputs?: Record<string, unknown>;
}

export interface Tool {
	name: string;
	description: string;
	inputSchema: InputSchema;
	annotations: ToolAnnotations;
	binding: ToolBinding;
}

export interface ExcludedOperation {
	operationId: string;
	reason: string;
}

export interface ServiceCatalogue {
	namespace: string;
	service: string;
	tools: Tool[];
	excluded: ExcludedOperation[];
}

const VERB_ANNOTATIONS: Record<HttpVerb, ToolAnnotations> = {
	get: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
	head: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
	put: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
	delete: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	post: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
	patch: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

const METHODS: Record<HttpVerb, Uppercase<HttpVerb>> = {
	get: "GET",
	head: "HEAD",
	put: "PUT",
	delete: "DELETE",
	post: "POST",
	patch: "PATCH",
};

const EFFECT_HINTS: Record<
	ToolEffect,
	Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint">
> = {
	Read: { readOnlyHint: true, destructiveHint: false },
	Change: { readOnlyHint: false, destructiveHint: false },
	Destroy: { readOnlyHint: false, destructiveHint: true },
};

/** TypeSpec takes any pattern JavaScript can read. Unicode mode refuses some of those, such as `\-`. */
const patternEngine = Object.assign(
	(pattern: string): RegExp => {
		try {
			return new RegExp(pattern, "u");
		} catch {
			return new RegExp(pattern);
		}
	},
	{ code: "new RegExp" },
);

function numberBetween(minimum: number, maximum: number): Format {
	return {
		type: "number",
		validate: (value: number) => value >= minimum && value <= maximum,
	};
}

// OpenAPI has formats of its own, such as `decimal`. Those say nothing here.
const ajv = new Ajv2020({
	strict: false,
	logger: false,
	code: { regExp: patternEngine },
});
addFormats(ajv);
for (const bits of [8, 16]) {
	ajv.addFormat(
		`int${bits}`,
		numberBetween(-(2 ** (bits - 1)), 2 ** (bits - 1) - 1),
	);
}
for (const bits of [8, 16, 32, 64]) {
	ajv.addFormat(`uint${bits}`, numberBetween(0, 2 ** bits - 1));
}
ajv.addFormat("http-date", (value) => {
	const time = Date.parse(value);
	return !Number.isNaN(time) && new Date(time).toUTCString() === value;
});
// A `plainTime` has no time zone, and the format `time` asks for one.
ajv.addFormat("time", addFormats.get("iso-time"));

export function toSnakeCase(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.toLowerCase();
}

export function annotationsForVerb(verb: HttpVerb): ToolAnnotations {
	return { ...VERB_ANNOTATIONS[verb] };
}

function deriveAnnotations(
	program: Program,
	httpOperation: HttpOperation,
): ToolAnnotations {
	const annotations = annotationsForVerb(httpOperation.verb);
	const effect = getToolEffect(program, httpOperation.operation);
	const idempotent = getToolIdempotent(program, httpOperation.operation);
	const openWorld = getToolOpenWorld(program, httpOperation.operation);
	return {
		...annotations,
		...(effect === undefined ? {} : EFFECT_HINTS[effect]),
		...(idempotent === undefined ? {} : { idempotentHint: idempotent }),
		...(openWorld === undefined ? {} : { openWorldHint: openWorld }),
	};
}

function parameterNames(
	program: Program,
	httpOperation: HttpOperation,
	location: "path" | "query" | "header",
): string[] {
	return httpOperation.parameters.parameters
		.filter((parameter) => parameter.type === location)
		.map((parameter) => inputNameOf(program, parameter));
}

function wireNames(
	program: Program,
	httpOperation: HttpOperation,
): Record<string, string> {
	return Object.fromEntries(
		httpOperation.parameters.parameters
			.map((parameter) => [inputNameOf(program, parameter), parameter.name])
			.filter(([input, wire]) => input !== wire),
	);
}

function deriveBinding(
	program: Program,
	httpOperation: HttpOperation,
): ToolBinding {
	const renamed = wireNames(program, httpOperation);
	return {
		operationId: resolveOperationId(program, httpOperation.operation),
		method: METHODS[httpOperation.verb],
		path: httpOperation.path,
		pathParameters: parameterNames(program, httpOperation, "path"),
		queryParameters: parameterNames(program, httpOperation, "query"),
		headerParameters: parameterNames(program, httpOperation, "header"),
		bodyProperties: bodyPropertiesOf(program, httpOperation).map(
			([name]) => name,
		),
		...(Object.keys(renamed).length === 0 ? {} : { wireNames: renamed }),
	};
}

function applyPreset(
	program: Program,
	{ inputSchema, annotations, binding }: Omit<Tool, "name" | "description">,
	{ name, inputs, description, effect }: ToolPreset,
	inputProperties: ReadonlyMap<string, ModelProperty>,
	operation: Operation,
): [Tool, readonly Diagnostic[]] {
	const diagnostics = createDiagnosticCollector();
	const fixedInputs = Object.fromEntries(
		Object.entries(inputs).map(([input, value]) => [
			input,
			toJson(program, value, inputProperties.get(input)),
		]),
	);
	const fixed = new Set(Object.keys(inputs));
	for (const [input, value] of Object.entries(fixedInputs)) {
		const property = inputSchema.properties[input];
		if (
			property !== undefined &&
			ajv.validate({ ...property, $defs: inputSchema.$defs ?? {} }, value)
		) {
			continue;
		}
		diagnostics.add(
			createDiagnostic({
				code: "invalid-tool-preset",
				...(property === undefined ? {} : { messageId: "value" }),
				target: operation,
				format: { name, operation: getTypeName(operation), input },
			}),
		);
	}

	return [
		{
			name,
			description,
			inputSchema: {
				...inputSchema,
				properties: Object.fromEntries(
					Object.entries(inputSchema.properties).filter(
						([input]) => !fixed.has(input),
					),
				),
				required: inputSchema.required.filter((input) => !fixed.has(input)),
			},
			annotations: {
				...annotations,
				...(effect === undefined ? {} : EFFECT_HINTS[effect]),
			},
			binding: { ...binding, fixedInputs },
		},
		diagnostics.diagnostics,
	];
}

/** The one tool of an operation, or one for each of its presets. */
function deriveTools(
	program: Program,
	document: JsonObject,
	httpOperation: HttpOperation,
): [Tool[], readonly Diagnostic[]] {
	const diagnostics = createDiagnosticCollector();
	const operation = httpOperation.operation;
	const request = {
		inputSchema: diagnostics.pipe(
			deriveInputSchema(program, document, httpOperation),
		),
		annotations: deriveAnnotations(program, httpOperation),
		binding: deriveBinding(program, httpOperation),
	};

	const inputProperties = new Map([
		...bodyPropertiesOf(program, httpOperation),
		...httpOperation.parameters.parameters.map(
			(parameter) =>
				[inputNameOf(program, parameter), parameter.param] as const,
		),
	]);
	const presets = getToolPresets(program, operation);
	if (presets.length > 0) {
		const tools = presets.map((preset) =>
			diagnostics.pipe(
				applyPreset(program, request, preset, inputProperties, operation),
			),
		);
		return [tools, diagnostics.diagnostics];
	}

	const description =
		getToolDescription(program, operation) ?? getDoc(program, operation);
	if (description === undefined) {
		diagnostics.add(
			createDiagnostic({
				code: "missing-tool-description",
				target: operation,
				format: { operation: getTypeName(operation) },
			}),
		);
		return [[], diagnostics.diagnostics];
	}

	const name = getToolName(program, operation) ?? toSnakeCase(operation.name);
	return [[{ name, description, ...request }], diagnostics.diagnostics];
}

function deriveCatalogue(
	program: Program,
	httpService: HttpService,
	title: string,
	document: JsonObject,
): [ServiceCatalogue, readonly Diagnostic[]] {
	const diagnostics = createDiagnosticCollector();
	const tools: Tool[] = [];
	const excluded: ExcludedOperation[] = [];
	const operationsByName = new Map<string, Operation>();

	for (const httpOperation of httpService.operations) {
		const operation = httpOperation.operation;
		const reason = getNotToolReason(program, operation);
		if (reason !== undefined) {
			excluded.push({
				operationId: resolveOperationId(program, operation),
				reason,
			});
			continue;
		}

		for (const tool of diagnostics.pipe(
			deriveTools(program, document, httpOperation),
		)) {
			const clash = operationsByName.get(tool.name);
			if (clash !== undefined) {
				diagnostics.add(
					createDiagnostic({
						code: "duplicate-tool-name",
						target: operation,
						format: {
							name: tool.name,
							first: getTypeName(clash),
							second: getTypeName(operation),
						},
					}),
				);
				continue;
			}
			operationsByName.set(tool.name, operation);
			tools.push(tool);
		}
	}

	return [
		{
			namespace: getNamespaceFullName(httpService.namespace),
			service: title,
			tools,
			excluded,
		},
		diagnostics.diagnostics,
	];
}

export async function deriveCatalogues(
	program: Program,
): Promise<[ServiceCatalogue[], readonly Diagnostic[]]> {
	const diagnostics = createDiagnosticCollector();
	const [httpServices] = getAllHttpServices(program);
	const services = httpServices.flatMap((httpService) => {
		const service = getService(program, httpService.namespace);
		return service === undefined ? [] : [{ httpService, service }];
	});
	if (services.length === 0) {
		return [[], diagnostics.diagnostics];
	}

	const documents = await getOpenApiDocuments(program);
	const catalogues = services.map(({ httpService, service }) => {
		const document = documents.get(httpService.namespace);
		if (document === undefined) {
			throw new Error(
				`No OpenAPI document for ${getNamespaceFullName(httpService.namespace)}`,
			);
		}
		const title = service.title ?? httpService.namespace.name;
		return diagnostics.pipe(
			deriveCatalogue(program, httpService, title, document),
		);
	});
	return [catalogues, diagnostics.diagnostics];
}
