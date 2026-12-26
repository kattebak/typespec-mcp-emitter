import {
	type EncodeData,
	getEncode,
	isValue,
	type Model,
	type ModelProperty,
	type Program,
	resolveEncodedName,
	type Scalar,
	type ScalarValue,
	serializeValueAsJson,
	type Type,
	type Union,
	type Value,
	walkPropertiesInherited,
} from "@typespec/compiler";
import { isHeader } from "@typespec/http";

function rootScalar(scalar: Scalar): Scalar {
	return scalar.baseScalar ? rootScalar(scalar.baseScalar) : scalar;
}

function scalarEncode(
	program: Program,
	scalar: Scalar,
): EncodeData | undefined {
	return (
		getEncode(program, scalar) ??
		(scalar.baseScalar && scalarEncode(program, scalar.baseScalar))
	);
}

function propertyEncode(
	program: Program,
	property: ModelProperty,
): EncodeData | undefined {
	const { checker } = program;
	const encode = getEncode(program, property);
	// The OpenAPI document gives a date in a header the format `http-date`, without an @encode.
	const isHeaderDate =
		isHeader(program, property) &&
		property.type.kind === "Scalar" &&
		(checker.isStdType(property.type, "utcDateTime") ||
			checker.isStdType(property.type, "offsetDateTime"));
	return encode === undefined && isHeaderDate
		? { encoding: "rfc7231", type: checker.getStdType("string") }
		: encode;
}

function isArrayModel(type: Type): type is Model {
	return type.kind === "Model" && type.indexer?.key.name === "integer";
}

function unionMembers(union: Union): Type[] {
	return [...union.variants.values()].flatMap(({ type }) =>
		type.kind === "Union" ? unionMembers(type) : [type],
	);
}

/** The member of the union that can hold the value, unless several can. */
function memberFor(union: Union, value: object): Type | undefined {
	const typed = value as Value;
	const members = unionMembers(union).filter((type) => {
		if (Array.isArray(value)) {
			return isArrayModel(type);
		}
		if (isValue(typed)) {
			return (
				typed.valueKind === "ScalarValue" &&
				type.kind === "Scalar" &&
				rootScalar(type) === rootScalar(typed.scalar)
			);
		}
		return type.kind === "Model" && !isArrayModel(type);
	});
	return members.length === 1 ? members[0] : undefined;
}

/** The compiler rounds to whole units without a word. This keeps what doesn't fit, so the schema refuses it. */
function scalarToJson(
	program: Program,
	value: ScalarValue,
	encode: EncodeData | undefined,
): unknown {
	const write = (encodeAs: EncodeData | undefined) =>
		serializeValueAsJson(program, value, value.type, encodeAs);
	if (encode === undefined) {
		return write(undefined);
	}
	if (encode.encoding === "unixTimestamp" || encode.encoding === "rfc7231") {
		const iso = String(write({ ...encode, encoding: "rfc3339" }));
		const seconds = Date.parse(iso) / 1000;
		if (encode.encoding === "unixTimestamp") {
			// Only a `utcDateTime` gets a Unix time here. Any other date stays text, and is refused.
			return typeof write(encode) === "number" ? seconds : iso;
		}
		return Number.isInteger(seconds) ? write(encode) : seconds;
	}
	return write({ ...encode, type: program.checker.getStdType("float64") });
}

/**
 * The JSON of a value that TypeSpec gave a decorator: plain JSON already, except for a value such as an
 * enum member or a date. A date or duration gets the encoding of the place it goes to, when `target` gives that.
 */
export function toJson(
	program: Program,
	value: unknown,
	target?: Type,
	encode?: EncodeData,
): unknown {
	if (typeof value !== "object" || value === null) {
		return value;
	}
	if (target?.kind === "ModelProperty") {
		return toJson(program, value, target.type, propertyEncode(program, target));
	}
	if (target?.kind === "Union") {
		return toJson(program, value, memberFor(target, value), encode);
	}

	const typed = value as Value;
	if (isValue(typed)) {
		if (typed.valueKind !== "ScalarValue") {
			return serializeValueAsJson(program, typed, typed.type);
		}
		const targetEncode =
			target?.kind === "Scalar" ? scalarEncode(program, target) : undefined;
		return scalarToJson(
			program,
			typed,
			encode ?? targetEncode ?? scalarEncode(program, typed.scalar),
		);
	}

	const model = target?.kind === "Model" ? target : undefined;
	if (Array.isArray(value)) {
		return value.map((item) => toJson(program, item, model?.indexer?.value));
	}
	const properties = new Map(
		(model ? [...walkPropertiesInherited(model)] : []).map((property) => [
			resolveEncodedName(program, property, "application/json"),
			property,
		]),
	);
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			toJson(program, item, properties.get(key) ?? model?.indexer?.value),
		]),
	);
}
