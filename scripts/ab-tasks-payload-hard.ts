/**
 * Symptom-only bugs on payload (~/workspace/ab-repos/payload at 5f9bcac): seven real fixes from
 * 2026 reverted by one edit, with their unit specs kept. Unlike scripts/ab-tasks-payload.ts, no
 * prompt names a file, a function or a test: the agent gets what a user would report, and the
 * check is the spec the fix shipped with. This is the task shape the graph should help with —
 * the target has to be found, not grepped (docs/superpowers/plans/2026-09-21-agent-harness.md §4).
 *
 *   bun run ab --repo ~/workspace/ab-repos/payload --tasks scripts/ab-tasks-payload-hard.ts --sgx-mode push --out docs/ab/<date>-payload-hard.jsonl
 *
 * The full unit project runs in ~14 s and has four specs failing at this commit for unrelated
 * reasons (getImageSize, typescript-plugin, update-payload-in-project, build); checks name the
 * fix's own spec so those do not count.
 */
import type { AbTask } from "./ab-tasks.ts";

const UNIT = "pnpm vitest run --project unit";
const FIX = "Find the cause and fix it with the smallest change that is right. Verify with the repository's unit tests (`pnpm vitest run --project unit <spec>`); do not change or delete any test.";

export const TASKS: AbTask[] = [
  {
    id: "hard/jwt-reserved-claims",
    kind: "bug",
    prompt: `Security report: in a Payload app whose users collection has a custom field named \`collection\` (and another named \`email\`) marked to be saved in the login token, the value of that field ends up as the token's \`collection\` claim, so a user can present a token that claims to belong to a different collection. The identity claims in the token must always come from the server, never from a user's own field values. ${FIX}`,
    seed: { file: "packages/payload/src/auth/getFieldsToSign.ts", from: "  for (const fieldName of reservedJWTFields) {\n    delete fieldsToSign[fieldName]\n  }\n", to: "" },
    key: ["getFieldsToSign in packages/payload/src/auth/getFieldsToSign.ts deletes every reservedJWTFields key (collection, email, exp, iat, id, sid) collected from the user's fields before setting id, collection, email and sid itself", "no test changed"],
    check: `${UNIT} packages/payload/src/auth/getFieldsToSign.spec.ts`,
  },
  {
    id: "hard/sqlite-update-ignores-where",
    kind: "bug",
    prompt: `On the SQLite (drizzle) adapter, \`payload.db.updateOne\` called with a \`where\` clause updates the row even when the row no longer matches the clause: two concurrent updates that each check a status field both win, and the second silently overwrites the first. The where clause has to be part of the UPDATE statement itself when it can be (a where that needs joins still has to resolve the id first). ${FIX}`,
    seed: { file: "packages/drizzle/src/updateOne.ts", from: "    whereToUpdate = joins.length === 0 ? where : undefined", to: "    whereToUpdate = undefined" },
    key: ["updateOne in packages/drizzle/src/updateOne.ts passes the built where to upsertRow when the query needs no joins (whereToUpdate = joins.length === 0 ? where : undefined)", "upsertRow applies it with and(eq(id), where)", "no test changed"],
    check: `${UNIT} packages/drizzle/src/updateOne.spec.ts`,
  },
  {
    id: "hard/dotted-key-prototype",
    kind: "bug",
    prompt: `Sending update data with a dotted key such as \`"__proto__.polluted": true\` or \`"constructor.prototype.x": 1\` is accepted, and the nested object gets created on the way to the database instead of the key being dropped. Dotted keys whose segments name prototype internals must be discarded, not expanded. ${FIX}`,
    seed: { file: "packages/payload/src/utilities/fieldPath.ts", from: "}): boolean => segments.some((segment) => unsupportedFieldPathSegments.has(segment))", to: "}): boolean => segments.length > 0 && unsupportedFieldPathSegments.has(segments[0]!)" },
    key: ["hasUnsupportedFieldPathSegment in packages/payload/src/utilities/fieldPath.ts rejects a path when any segment — not only the first — is a prototype internal (__proto__, constructor, prototype)", "no test changed"],
    check: `${UNIT} packages/payload/src/utilities/fieldPath.spec.ts`,
  },
  {
    id: "hard/preview-url-scheme",
    kind: "bug",
    prompt: `In the admin UI, a live-preview or preview URL of \`javascript:alert(1)\` or \`data:text/html,...\` is accepted: the helper that makes preview URLs absolute returns it as a usable URL and the preview frame tries to load it. Only http and https URLs may come back; anything else must yield no URL at all, and a malformed URL must not throw. ${FIX}`,
    seed: { file: "packages/ui/src/utilities/formatAbsoluteURL.ts", from: "    if (isHttpURL(parsedURL)) {", to: "    if (parsedURL) {" },
    key: ["formatAbsoluteURL in packages/ui/src/utilities/formatAbsoluteURL.ts returns parsedURL.href only when isHttpURL(parsedURL), and undefined otherwise", "no test changed"],
    check: `${UNIT} packages/ui/src/utilities/formatAbsoluteURL.spec.ts`,
  },
  {
    id: "hard/negative-upload-limit",
    kind: "bug",
    prompt: `A deployment configured the upload request-size cap to a negative number by mistake, and Payload accepted it and started up; every multipart upload then fails with a size error. A negative or fractional cap must be rejected at configuration time with a clear error, the same way a NaN one already is. ${FIX}`,
    seed: { file: "packages/payload/src/uploads/fetchAPI-multipart/index.ts", from: "(!Number.isSafeInteger(requestSizeLimit) || requestSizeLimit < 0)", to: "!Number.isSafeInteger(requestSizeLimit)" },
    key: ["processMultipartFormdata in packages/payload/src/uploads/fetchAPI-multipart/index.ts throws the TypeError for a requestSizeLimit that is negative as well as one that is not a safe integer (Infinity allowed)", "no test changed"],
    check: `${UNIT} packages/payload/src/uploads/fetchAPI-multipart/processMultipart.spec.ts`,
  },
  {
    id: "hard/mongo-text-operator-object",
    kind: "bug",
    prompt: `Against MongoDB, a REST query like \`where[title][contains][foo]=bar\` — an object where a string is expected for \`contains\` (and likewise \`like\` / \`not_like\`) — is passed through to the database instead of being rejected as a 400. The adapter must refuse an object or an array containing an object as the value of those three text operators. ${FIX}`,
    seed: { file: "packages/db-mongodb/src/queries/buildSearchParams.ts", from: "    (operator === 'contains' || operator === 'like' || operator === 'not_like') &&\n    (isNestedRelationshipQuery(val) ||", to: "    false &&\n    (isNestedRelationshipQuery(val) ||" },
    key: ["buildSearchParam in packages/db-mongodb/src/queries/buildSearchParams.ts throws APIError 400 when the operator is contains, like or not_like and the value (or an array entry) is a nested query object", "no test changed"],
    check: `${UNIT} packages/db-mongodb/src/queries/buildSearchParams.spec.ts`,
  },
  {
    id: "hard/partial-update-validates-all",
    kind: "bug",
    prompt: `Updating a single field of a document through the API fails with validation errors on unrelated required fields the request never sent: a partial update that names which top-level fields it submits is still validating every field. Fields outside the submitted set must be skipped (and everything nested under a submitted field still validated). ${FIX}`,
    seed: { file: "packages/payload/src/fields/hooks/beforeChange/promise.ts", from: "    !submittedTopLevelFieldNames.has(pathSegments[0]!)", to: "    false" },
    key: ["promise.ts in packages/payload/src/fields/hooks/beforeChange: a data-affecting field whose first path segment is not in submittedTopLevelFieldNames is outside the submitted scope and skips validation", "no test changed"],
    check: `${UNIT} packages/payload/src/fields/hooks/beforeChange/index.spec.ts`,
  },
];
