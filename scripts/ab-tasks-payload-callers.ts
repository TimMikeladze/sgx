/**
 * Signature changes with callers in many files, on payload (~/workspace/ab-repos/payload at
 * 5f9bcac): the task set for verified edits (docs/superpowers/plans/2026-09-22-next-prompts.md §A).
 * Each task adds a required argument or property to a function the graph shows called from 6–12
 * files inside packages/payload, and asks for every call site to be updated. The oracle is the
 * package's type-check: an error in a file the diff did not touch is a caller the change broke.
 *
 *   bun run ab --repo ~/workspace/ab-repos/payload --tasks scripts/ab-tasks-payload-callers.ts --sgx-mode push --out docs/ab/<date>-payload-callers.jsonl
 *
 * The check needs the translations package built once (its .d.ts is a project reference); the
 * build takes ~2 s and the type-check ~2 s after it.
 */
import type { AbTask } from "./ab-tasks.ts";

const TYPECHECK = "pnpm --filter @payloadcms/translations build >/dev/null 2>&1; pnpm --filter payload exec tsc --noEmit -p tsconfig.json";
const UNIT = "pnpm vitest run --project unit";
const TAIL = "Update every call site in the repository so the type-check passes; do not weaken the type or give the new field a default. Do not change or delete tests.";

export const TASKS: AbTask[] = [
  {
    id: "callers/where-operation",
    kind: "edit",
    prompt: `The function that sanitizes a \`where\` query before it reaches the database adapter should know what the query is for. Add a required \`operation: 'read' | 'write'\` property to its options object, and pass \`'write'\` from the update and delete operations and \`'read'\` from everywhere else that calls it. ${TAIL}`,
    key: [
      "sanitizeWhereQuery in packages/payload/src/database/sanitizeWhereQuery.ts takes a required operation: 'read' | 'write' in its options type",
      "the recursive call inside sanitizeWhereQuery passes operation through",
      "update.ts and delete.ts pass 'write'; count, countVersions, find, findByID, findDistinct, findVersions and sanitizeJoinQuery pass 'read'",
      "the package type-checks",
    ],
    check: TYPECHECK,
    typecheck: TYPECHECK,
  },
  {
    id: "callers/request-collection-purpose",
    kind: "edit",
    prompt: `The helper that resolves the collection and document id from an incoming request, used by the REST endpoints, should record why it was called. Add a required \`purpose: string\` to its options object (the second argument, which today is optional with a default of \`{}\`; make the argument required), and pass a short lowercase word naming the endpoint from each caller (for example \`'find-by-id'\`, \`'delete-by-id'\`). ${TAIL}`,
    key: [
      "getRequestCollectionWithID in packages/payload/src/utilities/getRequestEntity.ts requires its options argument with a purpose: string",
      "all ten endpoint callers (collections/endpoints: deleteByID, docAccess, duplicate, findByID, findVersionByID, restoreVersion, updateByID; auth/endpoints: revealAPIKey, verifyEmail; uploads/endpoints: pasteURL) pass a purpose",
      "the package type-checks",
    ],
    check: TYPECHECK,
    typecheck: TYPECHECK,
  },
  {
    id: "callers/select-param-source",
    kind: "edit",
    prompt: `The two functions that sanitize the \`select\` and \`populate\` query-string parameters should be told where the raw value came from. Add a required second argument \`source: 'query' | 'body'\` to both, and pass \`'query'\` from every existing caller. ${TAIL}`,
    key: [
      "sanitizeSelectParam and sanitizePopulateParam in packages/payload/src/utilities/ take a required second argument source: 'query' | 'body'",
      "every caller passes 'query': parseParams/index.ts, auth/endpoints/me.ts, the globals endpoints (findOne, findVersionByID, findVersions, restoreVersion, update), and sanitizePopulateParam's own call of sanitizeSelectParam",
      "the package type-checks and the parseParams spec passes",
    ],
    check: `${TYPECHECK} && ${UNIT} packages/payload/src/utilities/parseParams/index.spec.ts`,
    typecheck: TYPECHECK,
  },
  {
    id: "callers/sort-query-depth",
    kind: "edit",
    prompt: `The function that validates a sort query against a collection or global config should take a required \`depth: number\` in its args, the query depth the caller is running at, so that later work can cap it. Pass \`0\` from every existing caller. ${TAIL}`,
    key: [
      "validateSortQuery in packages/payload/src/database/queryValidation/validateSortQuery.ts has a required depth: number in Args",
      "all six callers pass depth: collections/operations find, findDistinct, findVersions, update; database/sanitizeJoinQuery; globals/operations/findVersions",
      "the package type-checks",
    ],
    check: TYPECHECK,
    typecheck: TYPECHECK,
  },
  {
    id: "callers/internal-fields-keep",
    kind: "edit",
    prompt: `The utility that strips Payload's internal fields (the ones starting with an underscore) from a document before it is returned should accept a required second argument \`keep: readonly string[]\` naming internal fields to leave in place. Pass an empty array from every existing caller. ${TAIL}`,
    key: [
      "sanitizeInternalFields in packages/payload/src/utilities/sanitizeInternalFields.ts takes a required keep: readonly string[] and does not strip names in it",
      "all six callers pass []: auth/operations/login, collections/operations/create, collections/operations/findVersions, globals/operations/findVersions, versions/drafts/replaceWithDraftIfAvailable, versions/saveVersion",
      "the package type-checks",
    ],
    check: TYPECHECK,
    typecheck: TYPECHECK,
  },
  {
    id: "callers/version-key-field",
    kind: "edit",
    prompt: `The helper that rewrites a where query so its keys point at the \`version.\` sub-document (used when reading drafts) hard-codes that prefix. Give it a required second argument \`prefix: string\` and pass \`'version'\` from every existing caller. ${TAIL}`,
    key: [
      "appendVersionToQueryKey in packages/payload/src/versions/drafts/appendVersionToQueryKey.ts takes a required prefix: string and uses it instead of the literal 'version'",
      "all callers pass 'version': collections/operations find and update, versions/drafts/replaceWithDraftIfAvailable, versions/getLatestCollectionVersion, versions/getLatestGlobalVersion, and its own recursive call",
      "the package type-checks",
    ],
    check: TYPECHECK,
    typecheck: TYPECHECK,
  },
];
