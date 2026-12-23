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

	for (const [shape, models] of [
		["a record of itself", "model Tree { ...Record<Tree>; }"],
		[
			"extra fields beside a recursive one",
			"model Tree { child?: Tree; ...Record<string>; }",
		],
		[
			"a model that extends another",
			"model Base { id: string; } model Tree extends Base { child?: Tree; }",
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
