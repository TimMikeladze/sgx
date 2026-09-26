import { expect, test } from "bun:test";
import { join } from "node:path";
import { ApiProvider, GitHubApiError, apiEndpoint, type FetchLike } from "./api.ts";
import type { ProviderContext } from "./types.ts";

const FIXTURES = join(import.meta.dir, "..", "..", "test", "fixtures", "github");

const CTX: ProviderContext = { slug: "vercel/next.js", owner: "vercel", name: "next.js", url: "https://github.com/vercel/next.js", defaultBranch: "canary", limit: 20 };

/** Replay the recorded response that matches each request; the provider issues its passes in parallel. */
function recorded(): FetchLike {
  return async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables: { states: string[] | null } };
    const kind = body.query.includes("pullRequests(") ? "pulls" : "issues";
    const which = body.variables.states?.includes("OPEN") ? "open" : "recent";
    return new Response(await Bun.file(join(FIXTURES, `${kind}-${which}.json`)).text(), { status: 200, headers: { "content-type": "application/json" } });
  };
}

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("recorded GitHub responses map onto the stored model", async () => {
  const result = await new ApiProvider({ token: "t", fetch: recorded() }).fetch(CTX);

  expect(result.repo.slug).toBe("vercel/next.js");
  expect(result.repo.defaultBranch).toBe("canary");
  expect(result.repo.stars).toBeGreaterThan(0);
  expect(result.pulls.length).toBeGreaterThan(0);
  expect(result.issues.length).toBeGreaterThan(0);

  // States, file statuses, review states and check conclusions are all inside the stored unions.
  for (const p of result.pulls) {
    expect(["open", "merged", "closed"]).toContain(p.state);
    expect(p.number).toBeGreaterThan(0);
    expect(p.author).not.toBe("");
    expect(p.updatedTs).toBeGreaterThan(1_600_000_000);
    for (const f of p.files) expect(["added", "modified", "removed"]).toContain(f.status);
    for (const v of p.reviews) expect(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]).toContain(v.state);
    for (const c of p.checks) {
      expect(["queued", "in_progress", "completed"]).toContain(c.status);
      expect(["success", "failure", "neutral", ""]).toContain(c.conclusion);
    }
    expect(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", ""]).toContain(p.reviewDecision);
  }
  expect(result.pulls.some((p) => p.reviews.some((v) => v.state === "APPROVED"))).toBe(true);
  expect(result.pulls.some((p) => p.files.some((f) => f.status === "added"))).toBe(true);

  // `files(first: 100)` is an API page; a larger pull request is reported, not silently analysed short.
  expect(result.truncated?.length).toBeGreaterThan(0);
  const big = result.pulls.find((p) => result.truncated!.includes(p.number))!;
  expect(big.files.length).toBe(100);

  // Open pull requests are never dropped by the recent-window merge.
  const openNumbers = result.pulls.filter((p) => p.state === "open").map((p) => p.number);
  expect(new Set(openNumbers).size).toBe(openNumbers.length);
});

test("schema enum values the recording did not happen to contain still map", async () => {
  // A payload built from the documented GraphQL enums, for the values a live capture missed.
  const payload = {
    data: {
      rateLimit: { remaining: 4321, resetAt: "2026-09-20T16:16:17Z" },
      repository: {
        name: "widgets",
        description: "",
        url: "https://github.com/acme/widgets",
        stargazerCount: 3,
        defaultBranchRef: { name: "main" },
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 7,
              title: "Merged one",
              body: "",
              state: "MERGED",
              isDraft: false,
              url: "u",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
              mergedAt: "2026-01-02T00:00:00Z",
              additions: 1,
              deletions: 2,
              changedFiles: 3,
              reviewDecision: null,
              author: null,
              baseRefName: "main",
              headRefName: "f",
              labels: { nodes: [{ name: "bug" }] },
              files: { nodes: [{ path: "a.ts", additions: 1, deletions: 0, changeType: "RENAMED" }, { path: "b.ts", additions: 0, deletions: 2, changeType: "DELETED" }] },
              reviews: { nodes: [{ id: "r1", author: { login: "dana" }, state: "DISMISSED", submittedAt: "2026-01-02T00:00:00Z", body: "" }] },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "TIMED_OUT", detailsUrl: "d" },
                            { __typename: "StatusContext", context: "ci/legacy", state: "PENDING", targetUrl: "t" },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
        issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    },
  };
  // The same payload answers both queries; the issues connection is empty, which is all this checks.
  const provider = new ApiProvider({ token: "t", fetch: async () => reply(payload) });
  const r = await provider.fetch(CTX);
  const p = r.pulls[0]!;
  expect(p.state).toBe("merged");
  expect(p.mergedTs).toBeGreaterThan(0);
  expect(p.author).toBe("ghost");
  expect(p.reviewDecision).toBe("");
  expect(p.files.map((f) => f.status)).toEqual(["modified", "removed"]);
  expect(p.reviews[0]!.state).toBe("COMMENTED");
  expect(p.checks.map((c) => [c.name, c.status, c.conclusion])).toEqual([
    ["test", "completed", "failure"],
    ["ci/legacy", "in_progress", ""],
  ]);
  expect(r.rateLimit).toEqual({ remaining: 4321, resetTs: Math.floor(Date.parse("2026-09-20T16:16:17Z") / 1000) });
});

test("endpoints follow the remote's host", () => {
  expect(apiEndpoint("github.com")).toBe("https://api.github.com/graphql");
  expect(apiEndpoint("")).toBe("https://api.github.com/graphql");
  expect(apiEndpoint("github.acme.dev")).toBe("https://github.acme.dev/api/graphql");
});

/** Fetch with every request answered by `status`, returning the message and how many calls it took. */
async function failWith(status: number, headers: Record<string, string> = {}): Promise<{ message: string; calls: number }> {
  let calls = 0;
  const provider = new ApiProvider({
    token: "t",
    backoffMs: 0,
    fetch: async () => {
      calls++;
      return new Response("{}", { status, headers });
    },
  });
  try {
    await provider.fetch(CTX);
    throw new Error(`expected ${status} to fail`);
  } catch (err) {
    return { message: (err as Error).message, calls };
  }
}

test("auth, rate limits and missing repositories fail with one actionable line", async () => {
  expect((await failWith(401)).message).toMatch(/rejected the token/);
  expect((await failWith(403)).message).toMatch(/lacks the `repo` scope/);
  expect((await failWith(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1790000000" })).message).toMatch(/rate limit reached; it resets at/);
  // A missing reset header used to throw a RangeError; a secondary limit was blamed on the token's scope.
  expect((await failWith(403, { "x-ratelimit-remaining": "0" })).message).toMatch(/rate limit reached; try again later/);
  expect((await failWith(403, { "retry-after": "60", "x-ratelimit-remaining": "4000" })).message).toMatch(/secondary rate limit hit; retry in 60s/);
  expect((await failWith(404)).message).toMatch(/no such repository/);

  const bad = new ApiProvider({ token: "t", backoffMs: 0, fetch: async () => reply({ errors: [{ message: "Bad credentials" }] }) });
  await expect(bad.fetch(CTX)).rejects.toThrow(/Bad credentials/);
});

test("server errors retry and transport failures recover; a dead endpoint gives up", async () => {
  // The provider runs its passes in parallel and `Promise.all` rejects on the first failure, so the
  // comparison is directional: a retryable status costs strictly more requests than a fatal one.
  const fatal = await failWith(401);
  const retried = await failWith(503);
  expect(retried.message).toMatch(/503/);
  expect(retried.calls).toBeGreaterThan(fatal.calls);

  let calls = 0;
  const flaky = new ApiProvider({
    token: "t",
    backoffMs: 0,
    fetch: async (_url, init) => {
      calls++;
      if (calls === 1) throw new Error("ECONNRESET");
      if (calls === 2) return new Response("", { status: 502 });
      const body = JSON.parse(String(init.body)) as { query: string };
      const file = body.query.includes("pullRequests(") ? "pulls-open.json" : "issues-open.json";
      return reply(await Bun.file(join(FIXTURES, file)).json());
    },
  });
  const r = await flaky.fetch({ ...CTX, limit: 1 });
  expect(r.pulls.length).toBeGreaterThan(0);
  expect(calls).toBeGreaterThan(fatal.calls);
});
