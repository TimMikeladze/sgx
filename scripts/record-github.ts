/**
 * Record real GitHub GraphQL responses into `test/fixtures/github/`, so the response-to-model
 * mapping is tested against payloads the API actually returns rather than ones we imagined.
 *
 *   bun run scripts/record-github.ts [owner/name]
 *
 * Needs a token (see src/github/token.ts). Records a public repository on purpose: the fixture is
 * committed, so it must contain nothing private.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUES_QUERY, PULLS_QUERY, apiEndpoint } from "../src/github/api.ts";
import { requireToken } from "../src/github/token.ts";
import { project } from "./process.ts";

const slug = process.argv[2] ?? "cli/cli";
const [owner, name] = slug.split("/");
if (!owner || !name) throw new Error(`usage: bun run scripts/record-github.ts <owner/name> (got '${slug}')`);

const dir = join(project, "test", "fixtures", "github");
mkdirSync(dir, { recursive: true });
const endpoint = apiEndpoint("github.com");
const token = requireToken().token;

async function record(file: string, query: string, states: string[] | null, first: number): Promise<void> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "sgx" },
    body: JSON.stringify({ query, variables: { owner, name, first, after: null, states } }),
  });
  const body = (await res.json()) as { data?: { repository?: Record<string, unknown> }; errors?: unknown };
  if (body.errors) throw new Error(`GitHub: ${JSON.stringify(body.errors)}`);
  // One page only: the fixture replays a single response per query.
  for (const field of ["pullRequests", "issues"]) {
    const conn = body.data?.repository?.[field] as { pageInfo?: Record<string, unknown> } | undefined;
    if (conn?.pageInfo) conn.pageInfo = { hasNextPage: false, endCursor: null };
  }
  writeFileSync(join(dir, file), `${JSON.stringify(body, null, 2)}\n`);
  console.log(`recorded ${file}`);
}

await record("pulls-open.json", PULLS_QUERY, ["OPEN"], 3);
await record("pulls-recent.json", PULLS_QUERY, null, 5);
await record("issues-open.json", ISSUES_QUERY, ["OPEN"], 3);
await record("issues-recent.json", ISSUES_QUERY, null, 3);
console.log(`recorded ${slug} into test/fixtures/github/`);
