import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestHost, createTestWrapper } from "@typespec/compiler/testing";
import { HttpTestLibrary } from "@typespec/http/testing";
import { OpenAPITestLibrary } from "@typespec/openapi/testing";
import { getOpenAPI3 } from "@typespec/openapi3";
import { OpenAPI3TestLibrary } from "@typespec/openapi3/testing";
import { annotationsForVerb, deriveCatalogues, toSnakeCase } from "./derive.js";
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

async function compileCatalogues(code: string) {
	const runner = await createRunner();
	await runner.compile(code);
	const [catalogues] = await deriveCatalogues(runner.program);
	return { runner, catalogues };
}

async function diagnosticCodes(code: string): Promise<string[]> {
	const runner = await createRunner();
	const diagnostics = await runner.diagnose(code, {
		emit: ["@kattebak/typespec-mcp-emitter"],
	});
	return diagnostics.map((diagnostic) => diagnostic.code);
}

describe("toSnakeCase", () => {
	it("splits words and acronyms", () => {
		assert.equal(toSnakeCase("listWorkspaces"), "list_workspaces");
		assert.equal(toSnakeCase("batchDispatch"), "batch_dispatch");
		assert.equal(toSnakeCase("getHTTPStatus"), "get_http_status");
		assert.equal(toSnakeCase("listGitHubRepos"), "list_git_hub_repos");
	});
});

describe("annotationsForVerb", () => {
	it("derives the hints for every verb", () => {
		assert.deepEqual(annotationsForVerb("get"), {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
		});
		assert.deepEqual(annotationsForVerb("head"), {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
		});
		assert.deepEqual(annotationsForVerb("put"), {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
		});
		assert.deepEqual(annotationsForVerb("delete"), {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
		});
		assert.deepEqual(annotationsForVerb("post"), {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
		});
		assert.deepEqual(annotationsForVerb("patch"), {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
		});
	});
});

describe("deriveCatalogues", () => {
	it("lets @toolEffect and @toolIdempotent win over the verb", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @doc("Search pets.") @toolEffect(ToolEffect.Read)
      @post @route("/pets/search") op searchPets(): void;

      @doc("Stop syncing.") @toolEffect(ToolEffect.Change)
      @delete @route("/sync") op disableSync(): void;

      @doc("Purge pets.") @toolEffect(ToolEffect.Destroy)
      @get @route("/purge") op purgePets(): void;

      @doc("Feed a pet.") @toolIdempotent(true)
      @post @route("/feed") op feedPet(): void;

      @doc("Replace a pet.") @toolIdempotent(false)
      @put @route("/pets") op replacePet(): void;
    `);

		const annotations = Object.fromEntries(
			catalogues[0].tools.map((tool) => [tool.name, tool.annotations]),
		);
		assert.deepEqual(annotations, {
			search_pets: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
			},
			disable_sync: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
			},
			purge_pets: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
			},
			feed_pet: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
			},
			replace_pet: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
			},
		});
	});

	it("takes the closest @toolOpenWorld, and leaves the hint out without one", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      @toolOpenWorld(false)
      namespace PetStore {
        @doc("List pets.") @get @route("/pets") op listPets(): void;

        @doc("Order food.") @toolOpenWorld(true) @post @route("/orders")
        op orderFood(): void;

        @toolOpenWorld(true) @route("/vets")
        interface Vets {
          @doc("Call the vet.") @post call(): void;
        }
      }

      @service(#{ title: "Toy Store" })
      @route("/toys")
      namespace ToyStore {
        @doc("List toys.") @get op listToys(): void;
      }
    `);

		assert.deepEqual(
			catalogues.flatMap(({ tools }) =>
				tools.map(({ name, annotations }) => [name, annotations.openWorldHint]),
			),
			[
				["list_pets", false],
				["order_food", true],
				["call", true],
				["list_toys", undefined],
			],
		);
		assert.ok(!("openWorldHint" in catalogues[1].tools[0].annotations));
	});

	it("makes a tool of every preset, in their order, in place of the operation's own", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      enum Mood { Calm, Wild }
      model PetChange { mood: Mood; note?: string; }

      @doc("Change a pet.")
      @toolPreset("calm_pet", #{ mood: "Calm" }, "Calm a pet.")
      @toolPreset("release_pet", #{ mood: "Wild", note: "Bye" }, "Let a pet go.")
      @patch(#{ implicitOptionality: false }) @route("/pets/{petId}")
      op updatePet(@path petId: string, @body change: PetChange): void;
    `);

		const binding = {
			operationId: "updatePet",
			method: "PATCH",
			path: "/pets/{petId}",
			pathParameters: ["petId"],
			queryParameters: [],
			headerParameters: [],
			bodyProperties: ["mood", "note"],
		};
		const annotations = annotationsForVerb("patch");
		assert.deepEqual(catalogues[0].tools, [
			{
				name: "calm_pet",
				description: "Calm a pet.",
				inputSchema: {
					type: "object",
					properties: { petId: { type: "string" }, note: { type: "string" } },
					required: ["petId"],
					additionalProperties: false,
				},
				annotations,
				binding: { ...binding, fixedInputs: { mood: "Calm" } },
			},
			{
				name: "release_pet",
				description: "Let a pet go.",
				inputSchema: {
					type: "object",
					properties: { petId: { type: "string" } },
					required: ["petId"],
					additionalProperties: false,
				},
				annotations,
				binding: { ...binding, fixedInputs: { mood: "Wild", note: "Bye" } },
			},
		]);
	});

	it("gives a preset with its own effect the hints of that effect", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @toolEffect(ToolEffect.Change)
      @toolPreset("lock_page", #{ locked: true }, "Lock it.", ToolEffect.Destroy)
      @toolPreset("unlock_page", #{ locked: false }, "Unlock it.")
      @put @route("/page")
      op lockPage(locked: boolean): void;
    `);

		assert.deepEqual(
			catalogues[0].tools.map(({ annotations }) => annotations),
			[
				{ readOnlyHint: false, destructiveHint: true, idempotentHint: true },
				{ readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			],
		);
	});

	it("writes the fixed inputs as JSON, also inside a list or a model", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      enum Mood { Calm, Wild: "wild" }
      model Wish { mood: Mood; }

      @toolPreset("preset", #{
        plain: Mood.Calm,
        nullable: Mood.Wild,
        text: Mood.Calm,
        list: #[Mood.Calm, "wild"],
        nested: #{ mood: Mood.Wild },
        since: utcDateTime.fromISO("2026-01-02T03:04:05Z"),
        none: null,
      }, "Fix it all.")
      @post @route("/pets")
      op change(plain: Mood, nullable: Mood | null, text: string, list: Mood[], nested: Wish, since: utcDateTime, none: Mood | null): void;
    `);

		assert.deepEqual(catalogues[0].tools[0].binding.fixedInputs, {
			plain: "Calm",
			nullable: "wild",
			text: "Calm",
			list: ["Calm", "wild"],
			nested: { mood: "wild" },
			since: "2026-01-02T03:04:05Z",
			none: null,
		});
	});

	it("encodes a fixed date or duration as its input says, also inside a list or a model", async () => {
		const { catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @encode("seconds", int32) scalar Seconds extends duration;
      model Walk {
        @encodedName("application/json", "max") @encode("seconds", float32) longest: duration;
      }

      @toolPreset("preset", #{
        since: utcDateTime.fromISO("2026-01-02T03:04:05Z"),
        until: utcDateTime.fromISO("2026-01-02T03:04:05Z"),
        nap: duration.fromISO("PT1H"),
        naps: #[duration.fromISO("PT1M")],
        walk: #{ max: duration.fromISO("PT0.5S") },
        plain: duration.fromISO("PT1H"),
      }, "Fix it all.")
      @post @route("/pets")
      op change(
        @toolInputName("since") @header("If-Modified-Since") modified: utcDateTime,
        @encode("unixTimestamp", int32) @query until: utcDateTime,
        @encode("seconds", int32) nap: duration | null,
        naps: Seconds[],
        walk: Walk | null,
        plain: duration,
      ): void;
    `);

		assert.deepEqual(catalogues[0].tools[0].binding.fixedInputs, {
			since: "Fri, 02 Jan 2026 03:04:05 GMT",
			until: 1767323045,
			nap: 3600,
			naps: [60],
			walk: { max: 0.5 },
			plain: "PT1H",
		});
	});

	for (const [input, value] of [
		["input: int8", "-128"],
		["input: uint8", "255"],
		["input: uint32", "4294967295"],
		["input: plainTime", 'plainTime.fromISO("12:00:00")'],
		["@header input: utcDateTime", '"Fri, 02 Jan 2026 03:04:05 GMT"'],
		// Unicode mode refuses the first pattern, and only unicode mode can read the second.
		['@pattern("^\\\\d{4}\\\\-\\\\d{2}$") input: string', '"2026-01"'],
		['@pattern("^\\\\p{L}+$") input: string', '"Zoë"'],
	]) {
		it(`takes the preset value ${value} for ${input}`, async () => {
			const codes = await diagnosticCodes(`
        @service(#{ title: "Pet Store" })
        namespace PetStore;

        @toolPreset("preset", #{ input: ${value} }, "Fix it.")
        @post @route("/pets")
        op change(${input}): void;
      `);

			assert.deepEqual(codes, []);
		});
	}

	for (const [input, value] of [
		["input: Mood | null", '"Clam"'],
		["input: Mood[]", '#["Clam"]'],
		["input: boolean", '"false"'],
		["input: int32", '"many"'],
		["input: int8", "-129"],
		["input: int16", "32768"],
		["input: uint8", "300"],
		["input: uint16", "65536"],
		["input: uint32", "4294967296"],
		["input: uint64", "-1"],
		["input: utcDateTime", '"yesterday"'],
		["@header input: utcDateTime", '"yesterday"'],
		["@header input: utcDateTime", '"2026-01-02T03:04:05Z"'],
		["input: plainTime", '"noon"'],
		['@encode("seconds", int32) input: duration', 'duration.fromISO("PT0.5S")'],
		["input: int32", 'Seconds.fromISO("PT0.5S")'],
		["input: string", 'HttpDate.fromISO("2026-01-02T03:04:05.5Z")'],
		["input: unixTimestamp32", 'plainDate.fromISO("2026-01-02")'],
		["input: unixTimestamp32", 'utcDateTime.fromISO("2026-01-02T03:04:05.5Z")'],
		[
			"@header input: utcDateTime",
			'utcDateTime.fromISO("2026-01-02T03:04:05.5Z")',
		],
		['@pattern("^\\\\d{4}\\\\-\\\\d{2}$") input: string', '"2026"'],
		["input: Family", '#{ children: #[#{ children: "none" }] }'],
	]) {
		it(`reports invalid-tool-preset for ${value} as ${input}`, async () => {
			const codes = await diagnosticCodes(`
        @service(#{ title: "Pet Store" })
        namespace PetStore;

        enum Mood { Calm, Wild }
        model Family { children: Family[]; }
        @encode("seconds", int32) scalar Seconds extends duration;
        @encode("rfc7231") scalar HttpDate extends utcDateTime;

        @toolPreset("preset", #{ input: ${value} }, "Fix it.")
        @post @route("/pets")
        op change(${input}): void;
      `);

			assert.deepEqual(codes, [
				"@kattebak/typespec-mcp-emitter/invalid-tool-preset",
			]);
		});
	}

	it("reports invalid-tool-preset for an input the operation lacks, or a value it refuses", async () => {
		const codes = await diagnosticCodes(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @doc("List pets.") @get @route("/pets")
      @toolPreset("list_cats", #{ species: "Cat" }, "List cats.")
      @toolPreset("list_calm_pets", #{ mood: "Clam" }, "List calm pets.")
      op listPets(@query mood?: "Calm" | "Wild"): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/invalid-tool-preset",
			"@kattebak/typespec-mcp-emitter/invalid-tool-preset",
		]);
	});

	it("reports duplicate-tool-name across two interfaces in one service", async () => {
		const codes = await diagnosticCodes(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @route("/pets") interface Pets {
        @doc("List pets.") @get list(): void;
      }

      @route("/owners") interface Owners {
        @doc("List owners.") @get list(): void;
      }
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/duplicate-tool-name",
		]);
	});

	it("allows the same tool name in two services", async () => {
		const codes = await diagnosticCodes(`
      @service(#{ title: "Pet Store" })
      namespace PetStore {
        @doc("List pets.") @get @route("/pets") op list(): void;
      }

      @service(#{ title: "Owner Registry" })
      namespace OwnerRegistry {
        @doc("List owners.") @get @route("/owners") op list(): void;
      }
    `);

		assert.deepEqual(codes, []);
	});

	it("compiles a contract that only uses the marks, whatever its operations look like", async () => {
		const runner = await createRunner();
		const diagnostics = await runner.diagnose(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @toolEffect(ToolEffect.Change) @post @route("/tags")
      op tagPets(@body tags: string[]): void;

      @post @route("/notes")
      op uploadNotes(@header contentType: "text/plain", @body notes: string): void;

      model Pet { name: string; }
      @put @route("/pets") op renamePet(@query name: string, @body pet: Pet): void;

      @route("/owners") interface Owners { @get list(): void; }
      @route("/visits") interface Visits { @get list(): void; }
    `);

		assert.deepEqual(diagnostics, []);
	});

	it("writes no file when an operation can't be a tool", async () => {
		const runner = await createRunner();
		await runner.diagnose(
			`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @doc("List pets.") @get @route("/pets") op listPets(): void;
      @get @route("/owners") op listOwners(): void;
    `,
			{ emit: ["@kattebak/typespec-mcp-emitter"] },
		);

		assert.deepEqual(
			[...runner.fs.keys()].filter((path) => path.endsWith(".mcp-tools.json")),
			[],
		);
	});

	it("reports missing-tool-description", async () => {
		const codes = await diagnosticCodes(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @get @route("/pets") op listPets(): void;
    `);

		assert.deepEqual(codes, [
			"@kattebak/typespec-mcp-emitter/missing-tool-description",
		]);
	});

	it("binds the operationId the openapi3 emitter writes", async () => {
		const { runner, catalogues } = await compileCatalogues(`
      @service(#{ title: "Pet Store" })
      namespace PetStore;

      @doc("List pets.") @get @route("/pets") op listPets(): void;

      @route("/owners") interface Owners {
        @doc("List owners.") @get listOwners(): void;
      }

      namespace Clinic {
        namespace Visits {
          @doc("List visits.") @get @route("/visits") op listVisits(): void;
        }
      }
    `);

		const [record] = await getOpenAPI3(runner.program);
		assert.ok(record !== undefined && !record.versioned);
		const openApiIds = Object.entries(record.document.paths).map(
			([path, item]) => [path, item.get?.operationId],
		);
		const toolIds = catalogues[0].tools.map((tool) => [
			tool.binding.path,
			tool.binding.operationId,
		]);

		assert.deepEqual(toolIds, openApiIds);
		assert.deepEqual(toolIds, [
			["/pets", "listPets"],
			["/visits", "Visits_listVisits"],
			["/owners", "Owners_listOwners"],
		]);
	});
});
