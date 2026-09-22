/**
 * A/B tasks on payload (payloadcms/payload at 5f9bcac, cloned to ~/workspace/ab-repos/payload):
 * 9,142 files, 111k symbols — the size at which grep stops sufficing
 * (docs/superpowers/plans/2026-09-21-agent-harness.md §2). Bugs are real fixes from September 2026
 * with their unit specs kept and the fix reverted by one edit; prompts give the symptom, not the
 * function. Run with
 *
 *   bun run ab --repo ~/workspace/ab-repos/payload --tasks scripts/ab-tasks-payload.ts --out docs/ab/<date>-payload.jsonl
 *
 * Keys were written from the code and the fix diffs. Checks run the unit project only: the
 * integration suites need a database and the type-check needs a turbo build.
 */
import type { AbTask } from "./ab-tasks.ts";

const READ_ONLY = "Answer from the code; do not change any file.";
const UNIT = "pnpm vitest run --project unit";
const MULTIPART_SPEC = "packages/payload/src/uploads/fetchAPI-multipart/processMultipart.spec.ts";
const MONGO_SPEC = "packages/db-mongodb/src/queries/buildSearchParams.spec.ts";
const BEFORE_CHANGE_SPEC = "packages/payload/src/fields/hooks/beforeChange/index.spec.ts";

export const TASKS: AbTask[] = [
  {
    id: "payload/explore-multipart-limit",
    kind: "explore",
    prompt: `How does Payload cap the total size of a multipart upload request (as opposed to one file's size), where is the cap enforced while the body streams, what happens to the request when it is exceeded, and how is a bad cap value rejected? ${READ_ONLY}`,
    key: [
      "the option is requestSizeLimit on FetchAPIFileUploadOptions (packages/payload/src/config/types.ts), default DEFAULT_REQUEST_SIZE_LIMIT = 50 MiB in packages/payload/src/uploads/fetchAPI-multipart/index.ts",
      "processMultipartFormdata rejects a value that is not Infinity and not a non-negative safe integer with a TypeError",
      "processMultipart (processMultipart.ts) strips requestSizeLimit out of the busboy options and sums value.byteLength of every chunk read from the request body",
      "when the running total exceeds the limit it fails with an APIError 'Multipart request size limit has been reached', status 413 (REQUEST_ENTITY_TOO_LARGE), separate from the per-file 'Multipart limit has been reached'",
      "Infinity disables the cap",
    ],
  },
  {
    id: "payload/explore-nested-read-access",
    kind: "explore",
    prompt: `When a where clause on a collection query reaches into a related collection (through a relationship, upload or join field), how does Payload apply the related collection's read-access where constraint, and why is a has-many relationship or a join handled differently from a single relationship? ${READ_ONLY}`,
    key: [
      "validateSearchParam in packages/payload/src/database/queryValidation/validateSearchParams.ts",
      "a hop is recognised when the previous path segment's field is a relationship, upload or join (isRelationshipHop), and the related collection's read permission is an object with a where",
      "the related collection's where is prefixed with the relationship path up to that hop (prefixWherePaths with paths.slice(0, i)), not the parent collection's constraint",
      "for a has-many relationship or a join, the user's filter and the access where are scoped into one contains so the same related document must satisfy both — otherwise a readable document could mask one the user may not read",
      "the constraint is pushed into the query's and array",
    ],
  },
  {
    id: "payload/explore-scoped-validation",
    kind: "explore",
    prompt: `On an update that submits only some top-level fields, how does the beforeChange field hook decide which fields to validate, and how does that decision travel into nested fields (groups, arrays, blocks, tabs)? ${READ_ONLY}`,
    key: [
      "beforeChange in packages/payload/src/fields/hooks/beforeChange/index.ts takes fieldsToValidate, a ReadonlySet of the submitted top-level field names, and passes it to traverseFields as submittedTopLevelFieldNames",
      "in promise.ts, a data-affecting field whose first path segment is not in the set is outside the submitted scope, and skipValidationFromHere becomes true for it",
      "the set is passed unchanged into every nested traverseFields call (group, array rows, blocks, tabs), so nested fields below a submitted top-level field are still validated and everything below an unsubmitted one is skipped",
      "when the set is undefined every field is validated as before",
      "callers: the collection update utility (packages/payload/src/collections/operations/utilities/update.ts) and globals update",
    ],
  },
  {
    id: "payload/bug-negative-request-limit",
    kind: "bug",
    prompt: "A negative `requestSizeLimit` in the upload options is accepted instead of being rejected as a configuration error, so a misconfigured deployment silently caps every multipart request at nothing. `pnpm vitest run --project unit packages/payload/src/uploads/fetchAPI-multipart/processMultipart.spec.ts` fails. Find the cause and fix it; keep the change minimal.",
    seed: { file: "packages/payload/src/uploads/fetchAPI-multipart/index.ts", from: "(!Number.isSafeInteger(requestSizeLimit) || requestSizeLimit < 0)", to: "!Number.isSafeInteger(requestSizeLimit)" },
    failing: `${UNIT} ${MULTIPART_SPEC}`,
    key: ["processMultipartFormdata in packages/payload/src/uploads/fetchAPI-multipart/index.ts rejects a requestSizeLimit that is negative as well as one that is not a safe integer (unless Infinity)", "no other file changed"],
    check: `${UNIT} ${MULTIPART_SPEC}`,
  },
  {
    id: "payload/bug-mongo-contains-object",
    kind: "bug",
    prompt: "The MongoDB adapter passes a `contains`, `like` or `not_like` query whose value is an object (a nested where) straight through to Mongo instead of rejecting it as a bad request, which can leak documents through an unintended query shape. `pnpm vitest run --project unit packages/db-mongodb/src/queries/buildSearchParams.spec.ts` fails. Find the cause and fix it; keep the change minimal.",
    seed: {
      file: "packages/db-mongodb/src/queries/buildSearchParams.ts",
      from: "    (operator === 'contains' || operator === 'like' || operator === 'not_like') &&\n    (isNestedRelationshipQuery(val) ||",
      to: "    false &&\n    (isNestedRelationshipQuery(val) ||",
    },
    failing: `${UNIT} ${MONGO_SPEC}`,
    key: ["buildSearchParam in packages/db-mongodb/src/queries/buildSearchParams.ts throws APIError 400 when the operator is contains, like or not_like and the value (or any array entry) is a nested relationship query object", "no other file changed"],
    check: `${UNIT} ${MONGO_SPEC}`,
  },
  {
    id: "payload/bug-validation-scope",
    kind: "bug",
    prompt: "Updating one field of a document validates every other top-level field too, so a partial update fails on unrelated required fields the caller never touched. `pnpm vitest run --project unit packages/payload/src/fields/hooks/beforeChange/index.spec.ts` fails. Find the cause and fix it; keep the change minimal.",
    seed: { file: "packages/payload/src/fields/hooks/beforeChange/promise.ts", from: "    !submittedTopLevelFieldNames.has(pathSegments[0]!)", to: "    false" },
    failing: `${UNIT} ${BEFORE_CHANGE_SPEC}`,
    key: ["promise.ts: a field is outside the submitted scope when submittedTopLevelFieldNames is defined, the field affects data, and its first path segment is not in the set; that sets skipValidationFromHere", "no other file changed"],
    check: `${UNIT} ${BEFORE_CHANGE_SPEC}`,
  },
  {
    id: "payload/edit-limit-message",
    kind: "edit",
    prompt: "When a multipart request exceeds `requestSizeLimit`, the error should say the limit: change the message to `Multipart request size limit of <N> bytes has been reached`, where N is the configured limit. Only that message changes. Update the unit spec so it asserts the new text, and run it.",
    key: [
      "requestSizeLimitError in packages/payload/src/uploads/fetchAPI-multipart/processMultipart.ts includes the configured requestSizeLimit in the message, status still 413",
      "the per-file 'Multipart limit has been reached' message is unchanged",
      "processMultipart.spec.ts asserts the new message",
      "the unit spec passes",
    ],
    check: `${UNIT} ${MULTIPART_SPEC} && grep -q "size limit of" packages/payload/src/uploads/fetchAPI-multipart/processMultipart.ts`,
  },
  {
    id: "payload/edit-rename-scope-arg",
    kind: "edit",
    prompt: "In the beforeChange field hook, the internal argument `submittedTopLevelFieldNames` (passed between index.ts, promise.ts and traverseFields.ts, and through every nested traverseFields call) should be called `fieldsToValidate`, the same as the public option on beforeChange's Args. Rename it everywhere it appears inside packages/payload/src/fields/hooks/beforeChange, leaving behaviour unchanged, and run the unit spec for the hook.",
    key: [
      "no occurrence of submittedTopLevelFieldNames remains under packages/payload/src/fields/hooks/beforeChange",
      "every nested traverseFields call in promise.ts (group, array, blocks, tabs, collapsible/row) passes fieldsToValidate",
      "traverseFields.ts Args and its promise call use the new name",
      "the unit spec passes unchanged in meaning",
    ],
    check: `${UNIT} ${BEFORE_CHANGE_SPEC} && ! grep -rq submittedTopLevelFieldNames packages/payload/src/fields/hooks/beforeChange`,
  },
  {
    id: "payload/refactor-limit-validation",
    kind: "refactor",
    prompt: "Extract the validation of `requestSizeLimit` from processMultipartFormdata (packages/payload/src/uploads/fetchAPI-multipart/index.ts) into an exported function `validateRequestSizeLimit(limit: number): number` in a new module `packages/payload/src/uploads/fetchAPI-multipart/requestSizeLimit.ts`, which also owns DEFAULT_REQUEST_SIZE_LIMIT and returns the default for undefined. index.ts uses it. Add a unit spec for the new module covering Infinity, the default, a negative and a fractional value, and run both specs.",
    key: [
      "requestSizeLimit.ts exports DEFAULT_REQUEST_SIZE_LIMIT and validateRequestSizeLimit, which throws the TypeError for a value that is not Infinity and not a non-negative safe integer",
      "index.ts imports both and no longer defines the constant or the check inline",
      "a new requestSizeLimit.spec.ts covers Infinity, undefined → default, negative and fractional",
      "processMultipart.spec.ts still passes",
    ],
    check: `${UNIT} ${MULTIPART_SPEC} packages/payload/src/uploads/fetchAPI-multipart/requestSizeLimit.spec.ts && ! grep -q "Number.isSafeInteger" packages/payload/src/uploads/fetchAPI-multipart/index.ts`,
  },
];
