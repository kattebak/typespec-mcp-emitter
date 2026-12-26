import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestHost, createTestWrapper } from "@typespec/compiler/testing";
import { HttpTestLibrary } from "@typespec/http/testing";
import { OpenAPITestLibrary } from "@typespec/openapi/testing";
import { OpenAPI3TestLibrary } from "@typespec/openapi3/testing";
import Ajv2020 from "ajv/dist/2020.js";
import { deriveCatalogues, type Tool } from "./derive.js";
import { SchemaFlattener } from "./input-schema.js";
import { McpEmitterTestLibrary } from "./testing/index.js";

async function createRunner() {
	const host = await createTestHost({
		libraries: [
			HttpTestLibrary,
			OpenAPITestLibrary,
			OpenAPI3TestLibrary,
			McpEmitterTestLibrary,
		],
	});
	return createTestWrapper(host, {
		autoImports: ["@typespec/http", "@kattebak/typespec-mcp-emitter"],
		autoUsings: ["TypeSpec.Http", "Kattebak.Mcp"],
	});
}

function service(code: string): string {
	return `
    @service(#{ title: "Pet Store" })
    namespace PetStore;
    ${code}
  `;
}

async function compileTools(code: string): Promise<Map<string, Tool>> {
	const runner = await createRunner();
	await runner.compile(service(code));
	const [catalogues] = await deriveCatalogues(runner.program);
	return new Map(catalogues[0].tools.map((tool) => [tool.name, tool]));
}

async function diagnosticCodes(code: string): Promise<string[]> {
	const runner = await createRunner();
	const diagnostics = await runner.diagnose(service(code), {
		emit: ["@kattebak/typespec-mcp-emitter"],
	});
	return diagnostics.map((diagnostic) => diagnostic.code);
}

describe("SchemaFlattener", () => {
	it("flattens $ref and single-member allOf into one schema", () => {
		const document = {
			components: {
				schemas: {
					Owner: { type: "object", properties: { name: { type: "string" } } },
					Tag: { type: "string", description: "A label." },
					Pet: {
						type: "object",
						properties: {
							owner: {
								allOf: [{ $ref: "#/components/schemas/Owner" }],
								description: "Who looks after the pet.",
							},
							tags: {
								type: "array",
								items: { $ref: "#/components/schemas/Tag" },
							},
						},
					},
				},
			},
		};
		const flattener = new SchemaFlattener(document);

		const schema = flattener.flatten({ $ref: "#/components/schemas/Pet" });

		assert.deepEqual(schema, {
			type: "object",
			properties: {
				owner: {
					type: "object",
					properties: { name: { type: "string" } },
					description: "Who looks after the pet.",
				},
				tags: {
					type: "array",
					items: { type: "string", description: "A label." },
				},
			},
		});
		assert.equal(flattener.defs.size, 0);
		assert.equal(flattener.uncarried, undefined);
	});

	it("notes a keyword it doesn't know, because it can hold a schema", () => {
		const flattener = new SchemaFlattener({});

		flattener.flatten({ type: "array", contains: { type: "string" } });

		assert.equal(flattener.uncarried, "contains");
	});

	it("knows the keyword that Record<never> gives from TypeSpec 1.19 on", () => {
		const flattener = new SchemaFlattener({});

		flattener.flatten({ type: "object", unevaluatedProperties: { not: {} } });

		assert.equal(flattener.uncarried, undefined);
	});
});

describe("input schemas", () => {
	it("replaces the scalar's description with the parameter's own @doc", async () => {
		const tools = await compileTools(`
      @doc("Identifier of a pet.") scalar PetId extends string;

      @doc("Read a pet.") @get @route("/pets/{petId}")
      op getPet(@doc("The pet to read.") @path petId: PetId): void;
    `);

		assert.deepEqual(tools.get("get_pet")?.inputSchema.properties.petId, {
			type: "string",
			description: "The pet to read.",
		});
	});

	it("uses the body model's @doc as the top-level description", async () => {
		const tools = await compileTools(`
      @doc("A new pet.") model PetCreate { name: string; }

      @doc("Add a pet.") @post @route("/pets")
      op createPet(@body pet: PetCreate): void;
    `);

		assert.equal(
			tools.get("create_pet")?.inputSchema.description,
			"A new pet.",
		);
	});

	it("collects required from path, required query and body", async () => {
		const tools = await compileTools(`
      model Visit { reason: string; notes?: string; }

      @doc("Book a visit.") @post @route("/pets/{petId}/visits")
      op bookVisit(
        @path petId: string,
        @query clinic: string,
        @query urgent?: boolean,
        @body visit: Visit,
      ): void;
    `);

		assert.deepEqual(tools.get("book_visit")?.inputSchema.required, [
			"petId",
			"clinic",
			"reason",
		]);
	});

	it("keeps a Create-only property in the POST input and out of the PATCH input", async () => {
		const tools = await compileTools(`
      model Pet {
        name: string;
        @visibility(Lifecycle.Create) microchipCode: string;
      }

      @doc("Add a pet.") @post @route("/pets")
      op createPet(@body pet: Pet): void;

      @doc("Change a pet.") @patch @route("/pets/{petId}")
      op updatePet(@path petId: string, @body pet: Pet): void;
    `);

		assert.ok(
			"microchipCode" in
				(tools.get("create_pet")?.inputSchema.properties ?? {}),
		);
		assert.ok(
			!(
				"microchipCode" in
				(tools.get("update_pet")?.inputSchema.properties ?? {})
			),
		);
	});

	it("keeps format password on a @secret property", async () => {
		const tools = await compileTools(`
      model Credentials { @secret apiKey: string; }

      @doc("Store credentials.") @put @route("/credentials")
      op putCredentials(@body credentials: Credentials): void;
    `);

		assert.deepEqual(
			tools.get("put_credentials")?.inputSchema.properties.apiKey,
			{ type: "string", format: "password" },
		);
	});

	it("reports body-not-json for a text body", async () => {
		const codes = await diagnosticCodes(`
      @doc("Upload notes.") @post @route("/notes")
      op uploadNotes(@header contentType: "text/plain", @body notes: string): void;
    `);

		assert.deepEqual(codes, ["@kattebak/typespec-mcp-emitter/body-not-json"]);
	});

	it("reports body-not-object for an array body", async () => {
		const codes = await diagnosticCodes(`
      @doc("Tag pets.") @post @route("/tags")
      op tagPets(@body tags: string[]): void;
    `);

		assert.deepEqual(codes, ["@kattebak/typespec-mcp-emitter/body-not-object"]);
	});

	it("reports input-name-clash for a parameter and body property of one name", async () => {
		const codes = await diagnosticCodes(`
      model Pet { name: string; }

      @doc("Rename a pet.") @put @route("/pets")
      op renamePet(@query name: string, @body pet: Pet): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/input-name-clash",
		]);
	});

	it("names a parameter as @toolInputName says, and keeps its name in the request", async () => {
		const tools = await compileTools(`
      @doc("Rename a pet.") @put
      @route("/pets/{petId}")
      op renamePet(
        @path petId: string,
        @doc("The etag you read.") @toolInputName("ifMatch")
        @header("If-Match") ifMatch: string,
        @body pet: { name: string },
      ): void;
      @doc("Get a pet.") @get @route("/pets/{petId}")
      op getPet(@path petId: string, @header("If-Match") ifMatch?: string): void;
    `);

		const renamed = tools.get("rename_pet");
		assert.deepEqual(renamed?.inputSchema.required, [
			"petId",
			"ifMatch",
			"name",
		]);
		assert.deepEqual(renamed?.inputSchema.properties.ifMatch, {
			type: "string",
			description: "The etag you read.",
		});
		assert.deepEqual(renamed?.binding.headerParameters, ["ifMatch"]);
		assert.deepEqual(renamed?.binding.wireNames, { ifMatch: "If-Match" });

		const kept = tools.get("get_pet");
		assert.deepEqual(kept?.binding.headerParameters, ["If-Match"]);
		assert.ok(kept && !("wireNames" in kept.binding));
	});

	it("reports input-name-clash when @toolInputName gives a taken name", async () => {
		const codes = await diagnosticCodes(`
      @doc("Get a pet.") @get @route("/pets/{etag}")
      op getPet(
        @path etag: string,
        @toolInputName("etag") @header("If-Match") ifMatch?: string,
      ): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/input-name-clash",
		]);
	});

	it("reports input-name-clash when @toolInputName gives the name of a read-only body property", async () => {
		const codes = await diagnosticCodes(`
      model Pet { name: string; @visibility(Lifecycle.Read) etag: string; }

      @doc("Change a pet.") @put @route("/pets")
      op changePet(
        @toolInputName("etag") @header("If-Match") ifMatch?: string,
        @body pet: Pet,
      ): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/input-name-clash",
		]);
	});

	it("keeps the parameters in a @bodyRoot out of the body, and renames them", async () => {
		const tools = await compileTools(`
      model Pet {
        @visibility(Lifecycle.Read, Lifecycle.Update) @toolInputName("pet") @path petId: string;
        @toolInputName("ifMatch") @header("If-Match") etag?: string;
        name: string;
      }

      @doc("Add a pet.") @post @route("/pets")
      op addPet(@bodyRoot pet: Pet): void;
      @doc("Change a pet.") @patch(#{ implicitOptionality: false }) @route("/pets")
      op changePet(@bodyRoot pet: Pet): void;
    `);

		const added = tools.get("add_pet")?.binding;
		assert.deepEqual(added?.pathParameters, []);
		assert.deepEqual(added?.headerParameters, ["ifMatch"]);
		assert.deepEqual(added?.bodyProperties, ["name"]);

		const changed = tools.get("change_pet")?.binding;
		assert.deepEqual(changed?.pathParameters, ["pet"]);
		assert.deepEqual(changed?.headerParameters, ["ifMatch"]);
		assert.deepEqual(changed?.bodyProperties, ["name"]);
		assert.deepEqual(changed?.wireNames, { pet: "petId", ifMatch: "If-Match" });
	});

	it("reports tool-input-name-on-body for a body property", async () => {
		const codes = await diagnosticCodes(`
      @doc("Add a pet.") @post @route("/pets")
      op addPet(@body pet: { @toolInputName("title") name: string }): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/tool-input-name-on-body",
		]);
	});

	it("describes rules inside rules with $defs and checks them at every depth", async () => {
		const tools = await compileTools(`
      model AllOf { test: "allof"; tests: Test[]; }
      model Not { test: "not"; operand: Test; }
      model HasWords { test: "hasWords"; words: string[]; }
      union Test { AllOf, Not, HasWords }
      model Filter {
        name: string;
        @doc("The rule as a tree.") rule?: Test;
      }

      @doc("Create a filter.") @post @route("/filters")
      op createFilter(@body filter: Filter): void;
    `);

		const schema = tools.get("create_filter")?.inputSchema;
		assert.ok(schema !== undefined);
		assert.equal(schema.properties.rule.description, "The rule as a tree.");

		const accepts = new Ajv2020().compile(schema);
		const nest = (leaf: unknown) => ({
			name: "Work",
			rule: { test: "allof", tests: [{ test: "not", operand: leaf }] },
		});
		assert.equal(accepts(nest({ test: "hasWords", words: ["invoice"] })), true);
		assert.equal(accepts(nest({ test: "hasWords", words: [1] })), false);
	});

	it("keeps the root an object when the body itself is recursive", async () => {
		const tools = await compileTools(`
      model Category { name: string; children: Category[]; }

      @doc("Add a category.") @post @route("/categories")
      op createCategory(@body category: Category): void;
    `);

		const schema = tools.get("create_category")?.inputSchema;
		assert.ok(schema !== undefined);
		assert.equal(schema.type, "object");

		const accepts = new Ajv2020().compile(schema);
		const nest = (name: unknown) => ({
			name: "Books",
			children: [{ name, children: [] }],
		});
		assert.equal(accepts(nest("Poetry")), true);
		assert.equal(accepts(nest(1)), false);
	});

	it("leaves a default value with a field named $ref alone", async () => {
		const tools = await compileTools(`
      model Link { \`$ref\`: string; }
      model Item { link: Link = #{ \`$ref\`: "manual" }; }
      model Order { item: Item; }

      @doc("Place an order.") @post @route("/orders")
      op placeOrder(@body order: Order): void;
    `);

		assert.deepEqual(tools.get("place_order")?.inputSchema.properties.item, {
			type: "object",
			properties: {
				link: {
					type: "object",
					properties: { $ref: { type: "string" } },
					required: ["$ref"],
					default: { $ref: "manual" },
				},
			},
			required: ["link"],
		});
	});

	it("takes a recursive body that is closed with Record<never>", async () => {
		const tools = await compileTools(`
      model Tree { child?: Tree; ...Record<never>; }

      @doc("Plant a tree.") @post @route("/trees")
      op plantTree(@body tree: Tree): void;
    `);

		const schema = tools.get("plant_tree")?.inputSchema;
		assert.ok(schema !== undefined);
		const accepts = new Ajv2020().compile(schema);
		assert.equal(accepts({ child: { child: {} } }), true);
		assert.equal(accepts({ child: { other: {} } }), false);
		assert.equal(accepts({ other: {} }), false);
	});

	for (const [shape, models] of [
		["a record of itself", "model Tree { ...Record<Tree>; }"],
		[
			"extra fields beside a recursive one",
			"model Tree { child?: Tree; ...Record<string>; }",
		],
		[
			"a record in a variant",
			`model Branch { kind: "branch"; ...Record<Tree | string>; }
       model Leaf { kind: "leaf"; name: string; }
       @discriminated(#{ envelope: "none" }) union Tree { branch: Branch, leaf: Leaf }`,
		],
		[
			"a model with @discriminator",
			`@discriminator("kind") model Tree { child?: Tree; }
       model Oak extends Tree { kind: "oak"; acorns: int32; }`,
		],
		[
			"a model that extends another",
			"model Base { id: string; } model Tree extends Base { child?: Tree; }",
		],
		[
			"a base model, recursive only in a read-only property",
			"model Base { id: string; } model Tree extends Base { @visibility(Lifecycle.Read) children: Tree[]; }",
		],
	]) {
		it(`reports recursive-input for a body with ${shape}`, async () => {
			const codes = await diagnosticCodes(`
        ${models}

        @doc("Plant a tree.") @post @route("/trees")
        op plantTree(@body tree: Tree): void;
      `);

			assert.deepEqual(codes, [
				"@kattebak/typespec-mcp-emitter/recursive-input",
			]);
		});
	}

	for (const [shape, parameters] of [
		["an optional body with required fields", "@body tree?: Tree"],
		["an optional path parameter", "@path id?: string, @body tree: Tree"],
		["a cookie", "@cookie session: string, @body tree: Tree"],
		[
			"two parameters with one name",
			'@query id: string, @header("id") other: string, @body tree: Tree',
		],
		["a body that the binding can't name", "@body tree: Garden.tree"],
	]) {
		it(`reports recursive-input for a recursive input with ${shape}`, async () => {
			const codes = await diagnosticCodes(`
        model Tree { name: string; child?: Tree; }
        model Garden { tree: Tree; }

        @doc("Plant a tree.") @post @route("/trees")
        op plantTree(${parameters}): void;
      `);

			assert.deepEqual(codes, [
				"@kattebak/typespec-mcp-emitter/recursive-input",
			]);
		});
	}

	it("takes an optional recursive body when a call without it fits", async () => {
		const tools = await compileTools(`
      model Tree { name?: string; child?: Tree; }

      @doc("Plant a tree.") @post @route("/trees")
      op plantTree(@body tree?: Tree): void;
    `);

		const schema = tools.get("plant_tree")?.inputSchema;
		assert.ok(schema !== undefined);
		const accepts = new Ajv2020().compile(schema);
		assert.equal(accepts({}), true);
		assert.equal(accepts({ child: { name: "Oak" } }), true);
	});

	it("keeps the tool of an optional body that is not recursive", async () => {
		const codes = await diagnosticCodes(`
      model Pet { name: string; }

      @doc("Add a pet.") @post @route("/pets")
      op createPet(@body pet?: Pet): void;
    `);

		assert.deepEqual(codes, []);
	});

	it("needs no $defs when only a read-only property is recursive", async () => {
		const tools = await compileTools(`
      model Category {
        name: string;
        @visibility(Lifecycle.Read) children: Category[];
      }

      @doc("Add a category.") @post @route("/categories")
      op createCategory(@body category: Category): void;
    `);

		assert.deepEqual(tools.get("create_category")?.inputSchema, {
			type: "object",
			properties: { name: { type: "string" } },
			required: ["name"],
			additionalProperties: false,
		});
	});
});
