# typespec-mcp-emitter

A TypeSpec emitter that writes an MCP tool catalogue for each HTTP service. Every HTTP operation becomes one tool. The emitter derives the tool's name, description, input schema and hints from the operation itself, so an operation needs no decorator to become a tool. Decorators exist only to override a derived value or to keep an operation off MCP with a reason.

## Install

```sh
npm install --save-dev @kattebak/typespec-mcp-emitter @typespec/openapi3
```

`@typespec/openapi3` is a peer dependency. The emitter builds each input schema from the OpenAPI 3.1 document of the same compile, so a tool's input always matches the REST contract.

## Configure

```yaml
emit:
  - "@kattebak/typespec-mcp-emitter"
options:
  "@kattebak/typespec-mcp-emitter":
    emitter-output-dir: "{cwd}/build/mcp-tools"
    package-name: "@acme/mcp-tools"
    package-version: "1.0.0"
```

| Option               | Effect                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `emitter-output-dir` | Directory the files land in.                                                                                                    |
| `package-name`       | When set, the emitter also writes `package.json`, `index.js` and `index.d.ts`, so the output works as an npm workspace package. |
| `package-version`    | Version in that `package.json`. Defaults to `0.0.1`.                                                                            |

Import the library in the TypeSpec source that uses a decorator:

```tsp
import "@kattebak/typespec-mcp-emitter";

using Kattebak.Mcp;
```

A contract can also use only the decorators, for example because another emitter or a check of your own reads them. Leave this emitter out of `emit` then: every operation compiles, also one that can't be a tool.

## Derivation

| Value             | Derived from                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool name         | The operation name in snake case: `listWorkspaces` gives `list_workspaces`, `getHTTPStatus` gives `get_http_status`, and `listGitHubRepos` gives `list_git_hub_repos`. |
| Description       | `@doc` on the operation.                                                                                                                                               |
| Input schema      | Path, query and header parameters and the JSON body properties, merged into one flat object schema.                                                                    |
| `readOnlyHint`    | `true` for GET and HEAD, otherwise `false`.                                                                                                                            |
| `destructiveHint` | `true` for DELETE, otherwise `false`.                                                                                                                                  |
| `idempotentHint`  | `true` for GET, HEAD, PUT and DELETE; `false` for POST and PATCH.                                                                                                      |
| Binding           | The operationId the OpenAPI 3 emitter gives the operation, the HTTP method, the path template, and which inputs are path, query, header and body.                      |

The input schema follows these rules:

1. Every `$ref` and single-member `allOf` is inlined, so each schema stands alone. A model that refers to itself, such as a rule that holds other rules, can't be inlined. It goes in the schema's own `$defs`, and a `$ref` points to it there.
2. A parameter's own `@doc` replaces the description of the scalar it refers to.
3. `@doc` on the body model becomes the schema's top-level `description`.
4. `required` lists the path parameters, the required query and header parameters, and the body's required properties.
5. Visibility applies as it does in the REST contract: a Create-only property appears in the POST input and not in the PATCH input. Read-only properties never appear.
6. A `@secret` property keeps `format: "password"`, so a client can mask it.

Only namespaces marked `@service` get a catalogue.

## Decorators

All decorators live in `Kattebak.Mcp`. Each one is an override; none is required.

```tsp
extern dec toolName(target: Operation, name: valueof string);
extern dec toolDescription(target: Operation, text: valueof string);
extern dec toolEffect(target: Operation, effect: ToolEffect);
extern dec toolIdempotent(target: Operation, idempotent: valueof boolean);
extern dec toolOpenWorld(target: Operation | Interface | Namespace, openWorld: valueof boolean);
extern dec toolInputName(target: ModelProperty, name: valueof string);
extern dec toolPreset(target: Operation, name: valueof string, inputs: valueof Record<unknown>, description: valueof string, effect?: ToolEffect);
extern dec notTool(target: Operation | Interface | Namespace, reason: valueof string);

enum ToolEffect { Read, Change, Destroy }
```

| Decorator                                          | Effect                                                                                                                                                                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@toolName("name")`                                | Replaces the derived name. The name must match `^[A-Za-z0-9_.-]{1,128}$`.                                                                                                                                                                                           |
| `@toolDescription("text")`                         | Replaces `@doc` as the tool description. Use it for text written for a model. `@doc` stays the API documentation.                                                                                                                                                   |
| `@toolEffect(ToolEffect.Read)`                     | Replaces the effect the verb gives. `Read` sets `readOnlyHint: true, destructiveHint: false`. `Change` sets both to `false`. `Destroy` sets `readOnlyHint: false, destructiveHint: true`.                                                                           |
| `@toolIdempotent(true)`                            | Replaces the derived `idempotentHint`.                                                                                                                                                                                                                              |
| `@toolOpenWorld(false)`                            | Sets `openWorldHint`: whether the tool reaches anything outside the service. On an interface or a namespace it holds for every operation in it, and the closest one wins. Without it the hint is left out, and MCP clients then read it as `true`.                  |
| `@toolInputName("name")`                           | Gives a path, query or header parameter another name in the tool than in the request, such as `ifMatch` for the header `If-Match`. The name must match `^[A-Za-z0-9_.-]{1,64}$`.                                                                                    |
| `@toolPreset("name", #{ field: "value" }, "text")` | Makes a tool that fills in some inputs itself. Repeat it for more tools. They take the place of the operation's own tool, so `@toolName` and `@toolDescription` then do nothing. A fourth argument, such as `ToolEffect.Destroy`, is the effect of this tool alone. |
| `@notTool("reason")`                               | Keeps an operation off MCP, or every operation in an interface or namespace, including nested namespaces. The reason is required and lands in the catalogue.                                                                                                        |

```tsp
@service(#{ title: "Pet Store" })
@toolOpenWorld(false)
namespace PetStore;

@notTool("Runs from the scheduler, not from an agent.")
interface Maintenance {
  @doc("Rebuild the search index.")
  @post
  @route("/internal/reindex")
  reindex(): void;
}

@doc("Turn off settings sync.")
@toolEffect(ToolEffect.Change)
@delete
@route("/settings/sync")
op disableSettingSync(): void;

@doc("Change whether a pet can be adopted.")
@toolPreset("reserve_pet", #{ status: "Reserved" }, "Keep a pet for somebody.")
@toolPreset("release_pet", #{ status: "Available" }, "Offer a pet for adoption again.")
@put
@route("/pets/{petId}/status")
op setPetStatus(@path petId: string, status: "Available" | "Reserved"): void;

@doc("Mail the owner of a pet.")
@toolOpenWorld(true)
@post
@route("/pets/{petId}/mail")
op mailOwner(@path petId: string, @toolInputName("ifMatch") @header("If-Match") etag?: string): void;
```

## Diagnostics

Every operation is a tool unless `@notTool` covers it. These mistakes in a decorator always fail compilation:

| Code                      | Cause                                                        |
| ------------------------- | ------------------------------------------------------------ |
| `invalid-tool-name`       | A `@toolName` breaks the name rule.                          |
| `invalid-tool-input-name` | A `@toolInputName` breaks the name rule.                     |
| `empty-not-tool-reason`   | `@notTool("")`.                                              |
| `not-tool-with-override`  | An operation carries `@notTool` and a tool override at once. |

These fail when the emitter runs, and then it writes no files. `tsp compile --no-emit` doesn't report them:

| Code                       | Cause                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `duplicate-tool-name`      | Two tools in one service have the same name. The message names both operations. Give one of them a `@toolName`.                                                                                                                                                                                                                                          |
| `missing-tool-description` | A tool has neither `@toolDescription` nor `@doc`.                                                                                                                                                                                                                                                                                                        |
| `body-not-json`            | The request body is not `application/json`, for example multipart, bytes or text.                                                                                                                                                                                                                                                                        |
| `body-not-object`          | The body is an array or a scalar, so it cannot merge into one object.                                                                                                                                                                                                                                                                                    |
| `input-name-clash`         | A path, query or header parameter has the same name as a body property, or `@toolInputName` gives a name that another input or a read-only body property has.                                                                                                                                                                                            |
| `invalid-tool-preset`      | A `@toolPreset` fixes an input the operation doesn't take, or to a value its schema refuses.                                                                                                                                                                                                                                                             |
| `tool-input-name-on-body`  | `@toolInputName` is on a property of the body. A path, query or header parameter inside a `@bodyRoot` model can be renamed.                                                                                                                                                                                                                              |
| `recursive-input`          | The input refers to itself, and has a part that could make the tool miss fields: a body that is a union or takes extra fields (`...Record<>`), or a model with `extends` or `@discriminator`. Or its request doesn't match one flat input: an optional body with required fields, an optional path parameter, a cookie, or two parameters with one name. |

## Output

The emitter writes `<service namespace>.mcp-tools.json` for each service, for example `PetStore.mcp-tools.json`. A service whose every operation is excluded writes no file.

```json
{
	"service": "Pet Store",
	"tools": [
		{
			"name": "delete_pet",
			"description": "Remove a pet from the store.",
			"inputSchema": {
				"type": "object",
				"properties": { "petId": { "type": "string" } },
				"required": ["petId"],
				"additionalProperties": false
			},
			"annotations": {
				"readOnlyHint": false,
				"destructiveHint": true,
				"idempotentHint": true
			},
			"binding": {
				"operationId": "Pets_deletePet",
				"method": "DELETE",
				"path": "/pets/{petId}",
				"pathParameters": ["petId"],
				"queryParameters": [],
				"headerParameters": [],
				"bodyProperties": []
			}
		}
	],
	"excluded": [
		{
			"operationId": "Maintenance_reindex",
			"reason": "Runs from the scheduler, not from an agent."
		}
	]
}
```

When `@toolInputName` renames an input, the lists in `binding` hold its name in the tool, and `binding.wireNames` gives the name in the request, for example `{ "ifMatch": "If-Match" }`.

The tool of a `@toolPreset` lacks the fixed inputs in its `inputSchema`. The lists in `binding` still hold them, and `binding.fixedInputs` gives their values, for example `{ "status": "Reserved" }`. A server puts these over what the caller gave, so a fixed input always has its fixed value.

A fixed value written as TypeSpec gets the `@encode` of its input: `duration.fromISO("PT1H")` on an input with `@encode("seconds", int32)` becomes `3600`. A value that the encoding can't hold, such as half a second in whole seconds, gives `invalid-tool-preset`. In a header whose type is `utcDateTime` or `offsetDateTime` itself, a date becomes an HTTP date, such as `Fri, 02 Jan 2026 03:04:05 GMT`. A plain number or text is taken as it is, so write it the way the request needs it: `3600`. Do that too when the input is a union in which more than one member could hold the value.

The tools of one operation share its hints. Where one of them does more or less harm than the operation's effect says, give it its own effect, or it tells the assistant something wrong:

```tsp
@toolEffect(ToolEffect.Change)
@toolPreset("lock_pet_page", #{ locked: true }, "Lock the page and delete its comments.", ToolEffect.Destroy)
@toolPreset("unlock_pet_page", #{ locked: false }, "Unlock the page.")
```

With `package-name` set, `index.js` exports `catalogues`, an object that holds each service's catalogue under its namespace. `index.d.ts` declares the entry types and a union of tool names per service, so a lookup by name is type-checked:

```ts
import { catalogues, type ToolName } from "@acme/mcp-tools";

const name: ToolName<"PetStore"> = "delete_pet";
const tool = catalogues.PetStore.tools.find((entry) => entry.name === name);
```
