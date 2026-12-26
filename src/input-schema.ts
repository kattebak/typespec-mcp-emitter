import { isDeepStrictEqual } from "node:util";
import {
	createDiagnosticCollector,
	type Diagnostic,
	getTypeName,
	type ModelProperty,
	type Namespace,
	type Program,
	resolveEncodedName,
	walkPropertiesInherited,
} from "@typespec/compiler";
import {
	type HttpOperation,
	type HttpOperationParameter,
	isBodyRoot,
	isMetadata,
	isStatusCode,
} from "@typespec/http";
import { getOpenAPI3 } from "@typespec/openapi3";
import { getToolInputName } from "./decorators.js";
import { createDiagnostic } from "./lib.js";

export type JsonObject = { [key: string]: unknown };

export type InputSchema = JsonObject & {
	type: "object";
	properties: Record<string, JsonObject>;
	required: string[];
	additionalProperties: false;
	$defs?: Record<string, JsonObject>;
};

const PARAMETER_LOCATIONS = new Set(["path", "query", "header"]);
const SCHEMA_KEYS = ["items", "additionalProperties", "not"];
const SCHEMA_LIST_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"];

/** The keywords a body may have at its root: the tool input takes these over, or loses no field without them. */
const ROOT_KEYS = new Set([
	"type",
	"properties",
	"required",
	"title",
	"description",
	"deprecated",
	"examples",
	"externalDocs",
]);

/** The keywords a nested schema may have: they hold no schema, or the flattener follows them. */
const NESTED_KEYS = new Set([
	...ROOT_KEYS,
	...SCHEMA_KEYS,
	...SCHEMA_LIST_KEYS,
	"const",
	"contentEncoding",
	"contentMediaType",
	"default",
	"discriminator",
	"enum",
	"exclusiveMaximum",
	"exclusiveMinimum",
	"format",
	"maxItems",
	"maxLength",
	"maxProperties",
	"maximum",
	"minItems",
	"minLength",
	"minProperties",
	"minimum",
	"multipleOf",
	"pattern",
	"readOnly",
	"uniqueItems",
]);

const UNCARRIED_PARTS = new Map([
	["additionalProperties", "a body with extra fields of any name"],
	["allOf", "a model that extends another"],
	["discriminator", "a model with @discriminator"],
	["oneOf", "a body that is a union"],
	[
		"request",
		"a request that one flat input can't match, such as an optional body with required fields, or a cookie",
	],
]);

function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isReadOnly(value: unknown): boolean {
	return isJsonObject(value) && value.readOnly === true;
}

/** `{ not: {} }`, which `...Record<never>` gives for the extra fields. */
function matchesNothing(value: unknown): boolean {
	return (
		isJsonObject(value) &&
		isJsonObject(value.not) &&
		Object.keys(value.not).length === 0
	);
}

function keyOutside(
	keys: ReadonlySet<string>,
	schema: JsonObject,
): string | undefined {
	return Object.keys(schema).find(
		(key) =>
			schema[key] !== undefined &&
			!keys.has(key) &&
			!key.startsWith("x-") &&
			!matchesNothing(schema[key]),
	);
}

function child(value: unknown, key: string): JsonObject {
	const next = isJsonObject(value) ? value[key] : undefined;
	if (!isJsonObject(next)) {
		throw new Error(`OpenAPI document has no object at "${key}"`);
	}
	return next;
}

function writableProperties(schema: JsonObject): [string, unknown][] {
	return isJsonObject(schema.properties)
		? Object.entries(schema.properties).filter(
				([, property]) => !isReadOnly(property),
			)
		: [];
}

/** Reads only the places that hold a schema: a default or an example may have a field named $ref. */
function refsIn(schema: JsonObject): string[] {
	const members = [
		...SCHEMA_KEYS.map((key) => schema[key]),
		...SCHEMA_LIST_KEYS.flatMap((key) => schema[key]),
		...(isJsonObject(schema.properties)
			? Object.values(schema.properties)
			: []),
	];
	return [
		...(isString(schema.$ref) ? [schema.$ref] : []),
		...members.filter(isJsonObject).flatMap(refsIn),
	];
}

export async function getOpenApiDocuments(
	program: Program,
): Promise<Map<Namespace, JsonObject>> {
	const records = await getOpenAPI3(program, {
		"openapi-versions": ["3.1.0"],
	});
	const documents = new Map<Namespace, JsonObject>();
	for (const record of records) {
		const document = record.versioned
			? record.versions.at(-1)?.document
			: record.document;
		if (isJsonObject(document)) {
			documents.set(record.service.type, document);
		}
	}
	return documents;
}

export class SchemaFlattener {
	readonly defs = new Map<string, JsonObject>();
	/** The first keyword that can make the flattened schema miss fields. */
	uncarried: string | undefined;

	constructor(private readonly document: JsonObject) {}

	resolve(ref: string): JsonObject {
		return ref
			.replace(/^#\//, "")
			.split("/")
			.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
			.reduce<JsonObject>(
				(node, segment) => child(node, segment),
				this.document,
			);
	}

	/** Inlines every $ref, except one that leads back to itself: that one moves to `defs`. */
	flatten(schema: JsonObject): JsonObject {
		const { $ref, ...siblings } = schema;
		if (isString($ref) && this.isRecursive($ref)) {
			return {
				$ref: `#/$defs/${this.define($ref)}`,
				...this.flattenMembers(siblings),
			};
		}
		return this.unfold(schema);
	}

	/** Like `flatten`, but always inlines the schema itself, because a tool input is an object at its root. */
	unfold(schema: JsonObject): JsonObject {
		const { $ref, ...siblings } = schema;
		if (isString($ref)) {
			return {
				...this.unfold(this.resolve($ref)),
				...this.flattenMembers(siblings),
			};
		}

		const { allOf, ...rest } = siblings;
		if (Array.isArray(allOf) && allOf.length === 1 && isJsonObject(allOf[0])) {
			if (rest.type !== undefined) {
				this.uncarried ??= "allOf";
			}
			return {
				...this.unfold(allOf[0]),
				...this.flattenMembers(rest),
			};
		}

		return this.flattenMembers(siblings);
	}

	/** Whether the schema leads to a $ref that leads back to itself. Read-only properties count: 1.2.0 refused those too. */
	holdsRecursion(schema: JsonObject): boolean {
		return [...this.reach(schema)].some((ref) => this.isRecursive(ref));
	}

	private isRecursive(ref: string): boolean {
		return this.reach(this.resolve(ref)).has(ref);
	}

	private reach(schema: JsonObject): Set<string> {
		const reached = new Set(refsIn(schema));
		for (const next of reached) {
			for (const found of refsIn(this.resolve(next))) {
				reached.add(found);
			}
		}
		return reached;
	}

	private define(ref: string): string {
		const name = ref.slice(ref.lastIndexOf("/") + 1);
		if (!this.defs.has(name)) {
			this.defs.set(name, {});
			this.defs.set(name, this.unfold(this.resolve(ref)));
		}
		return name;
	}

	private flattenValue(value: unknown): unknown {
		if (Array.isArray(value)) {
			return value.map((item) => this.flattenValue(item));
		}
		if (isJsonObject(value)) {
			return this.flatten(value);
		}
		return value;
	}

	private flattenMembers(schema: JsonObject): JsonObject {
		this.uncarried ??= keyOutside(NESTED_KEYS, schema);
		if (schema.discriminator !== undefined && schema.oneOf === undefined) {
			this.uncarried ??= "discriminator";
		}
		const result: JsonObject = Object.fromEntries(Object.entries(schema));
		for (const key of SCHEMA_KEYS) {
			if (isJsonObject(schema[key])) {
				result[key] = this.flatten(schema[key]);
			}
		}
		for (const key of SCHEMA_LIST_KEYS) {
			if (Array.isArray(schema[key])) {
				result[key] = this.flattenValue(schema[key]);
			}
		}
		if (isJsonObject(schema.properties)) {
			const writable = writableProperties(schema).map(
				([name, property]): [string, unknown] => [
					name,
					this.flattenValue(property),
				],
			);
			result.properties = Object.fromEntries(writable);
			if (Array.isArray(schema.required)) {
				const names = new Set(writable.map(([name]) => name));
				result.required = schema.required.filter(
					(name) => isString(name) && names.has(name),
				);
			}
		}
		return result;
	}
}

function findOperation(
	document: JsonObject,
	httpOperation: HttpOperation,
): JsonObject {
	return child(child(document.paths, httpOperation.path), httpOperation.verb);
}

function isObjectSchema(schema: JsonObject): boolean {
	return schema.type === "object" || isJsonObject(schema.properties);
}

/** Whether the tool takes exactly the fields this operation sends, and requires none that the request can leave out. */
function matchesRequest(
	program: Program,
	{ properties, required }: InputSchema,
	{ parameters, body }: HttpOperation["parameters"],
	bodyNames: string[],
): boolean {
	const names = [
		...parameters.map((parameter) => inputNameOf(program, parameter)),
		...bodyNames,
	];
	const omittable = [
		...parameters
			.filter(({ param }) => param.optional)
			.map((parameter) => inputNameOf(program, parameter)),
		...(body?.property?.optional ? bodyNames : []),
	];
	return (
		(body === undefined || body.type.kind === "Model") &&
		isDeepStrictEqual(names.sort(), Object.keys(properties).sort()) &&
		!omittable.some((name) => required.includes(name))
	);
}

/** The name a parameter has in the tool: its name in the request, unless `@toolInputName` gives another. */
export function inputNameOf(
	program: Program,
	parameter: HttpOperationParameter,
): string {
	return getToolInputName(program, parameter.param) ?? parameter.name;
}

/**
 * The fields of the body by their name in it, also those a caller can't write.
 * The model of a `@bodyRoot` holds parameters too, and those go elsewhere in the request.
 */
export function bodyPropertiesOf(
	program: Program,
	{ parameters: { body } }: HttpOperation,
): [string, ModelProperty][] {
	if (body?.type.kind !== "Model") {
		return [];
	}
	const holdsParameters =
		body.property !== undefined && isBodyRoot(program, body.property);
	const isParameter = (property: ModelProperty) =>
		holdsParameters &&
		isMetadata(program, property) &&
		!isStatusCode(program, property);
	return [...walkPropertiesInherited(body.type)]
		.filter((property) => !isParameter(property))
		.map((property) => [
			resolveEncodedName(program, property, "application/json"),
			property,
		]);
}

export function deriveInputSchema(
	program: Program,
	document: JsonObject,
	httpOperation: HttpOperation,
): [InputSchema, readonly Diagnostic[]] {
	const diagnostics = createDiagnosticCollector();
	const operation = httpOperation.operation;
	const flattener = new SchemaFlattener(document);
	const openApiOperation = findOperation(document, httpOperation);
	const inputSchema: InputSchema = {
		type: "object",
		properties: {},
		required: [],
		additionalProperties: false,
	};

	let recursive = false;
	let bodyNames: string[] = [];
	const parameters = Array.isArray(openApiOperation.parameters)
		? openApiOperation.parameters.filter(isJsonObject)
		: [];
	const renames = httpOperation.parameters.parameters.some(
		({ param }) => getToolInputName(program, param) !== undefined,
	);
	for (const reference of parameters) {
		const parameter = isString(reference.$ref)
			? flattener.resolve(reference.$ref)
			: reference;
		if (
			!isString(parameter.name) ||
			!isString(parameter.in) ||
			!PARAMETER_LOCATIONS.has(parameter.in)
		) {
			continue;
		}
		const declared = httpOperation.parameters.parameters.find(
			({ type, name }) => type === parameter.in && name === parameter.name,
		);
		const name = declared ? inputNameOf(program, declared) : parameter.name;
		if (renames && name in inputSchema.properties) {
			diagnostics.add(
				createDiagnostic({
					code: "input-name-clash",
					target: operation,
					format: { operation: getTypeName(operation), name },
				}),
			);
			continue;
		}
		const parameterSchema = child(parameter, "schema");
		recursive ||= flattener.holdsRecursion(parameterSchema);
		const schema = flattener.flatten(parameterSchema);
		inputSchema.properties[name] = isString(parameter.description)
			? { ...schema, description: parameter.description }
			: schema;
		if (parameter.in === "path" || parameter.required === true) {
			inputSchema.required.push(name);
		}
	}

	const body = httpOperation.parameters.body;
	const declaredBody = bodyPropertiesOf(program, httpOperation);
	for (const [, property] of declaredBody) {
		if (getToolInputName(program, property) === undefined) continue;
		diagnostics.add(
			createDiagnostic({
				code: "tool-input-name-on-body",
				target: property,
				format: { operation: getTypeName(operation), name: property.name },
			}),
		);
	}
	if (body !== undefined) {
		const isJson =
			body.bodyKind === "single" &&
			body.contentTypes.every(
				(contentType) => contentType === "application/json",
			);
		if (!isJson) {
			diagnostics.add(
				createDiagnostic({
					code: "body-not-json",
					target: operation,
					format: {
						operation: getTypeName(operation),
						contentTypes: body.contentTypes.join(", "),
					},
				}),
			);
			return [inputSchema, diagnostics.diagnostics];
		}

		const requestBody = child(openApiOperation, "requestBody");
		const content = child(
			isString(requestBody.$ref)
				? flattener.resolve(requestBody.$ref)
				: requestBody,
			"content",
		);
		const mediaSchema = child(child(content, "application/json"), "schema");
		recursive ||= flattener.holdsRecursion(mediaSchema);
		const bodySchema = flattener.unfold(mediaSchema);
		if (!isObjectSchema(bodySchema)) {
			diagnostics.add(
				createDiagnostic({
					code: "body-not-object",
					target: operation,
					format: { operation: getTypeName(operation) },
				}),
			);
			return [inputSchema, diagnostics.diagnostics];
		}

		flattener.uncarried ??= keyOutside(ROOT_KEYS, bodySchema);
		if (isString(bodySchema.description)) {
			inputSchema.description = bodySchema.description;
		}
		const bodyProperties = isJsonObject(bodySchema.properties)
			? bodySchema.properties
			: {};
		bodyNames = Object.keys(bodyProperties);
		for (const [name, property] of Object.entries(bodyProperties)) {
			if (name in inputSchema.properties) {
				diagnostics.add(
					createDiagnostic({
						code: "input-name-clash",
						target: operation,
						format: { operation: getTypeName(operation), name },
					}),
				);
				continue;
			}
			if (isJsonObject(property)) {
				inputSchema.properties[name] = property;
			}
		}
		// The binding still lists the fields that the schema leaves out.
		const unlisted = declaredBody
			.map(([name]) => name)
			.filter((name) => !bodyNames.includes(name));
		for (const { type, param } of httpOperation.parameters.parameters) {
			const name = getToolInputName(program, param);
			if (
				name === undefined ||
				!PARAMETER_LOCATIONS.has(type) ||
				!unlisted.includes(name)
			) {
				continue;
			}
			diagnostics.add(
				createDiagnostic({
					code: "input-name-clash",
					target: operation,
					format: { operation: getTypeName(operation), name },
				}),
			);
		}
		if (Array.isArray(bodySchema.required)) {
			inputSchema.required.push(...bodySchema.required.filter(isString));
		}
	}

	if (recursive) {
		if (
			!matchesRequest(program, inputSchema, httpOperation.parameters, bodyNames)
		) {
			flattener.uncarried ??= "request";
		}
		const { uncarried } = flattener;
		if (uncarried !== undefined) {
			diagnostics.add(
				createDiagnostic({
					code: "recursive-input",
					target: operation,
					format: {
						operation: getTypeName(operation),
						part: UNCARRIED_PARTS.get(uncarried) ?? `"${uncarried}"`,
					},
				}),
			);
		}
	}
	if (flattener.defs.size > 0) {
		inputSchema.$defs = Object.fromEntries(flattener.defs);
	}

	return [inputSchema, diagnostics.diagnostics];
}
