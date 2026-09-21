# Where agents still go around sgx

An audit of one Claude Code session (2026-09-20, the `bun-app` greenfield fix) plus `sgx improve`
over the last 20 sessions. What leaked, why the guard let it, what the telemetry miscounts, a prompt
for re-running the audit, and the fixes ranked.

## 1. Findings from the session

Probed afterwards with `sgx guard` (`{"tool","input","cwd"}` on stdin), so the causes below are
checked, not guessed.

| call that ran | sgx equivalent | why the guard allowed it |
| --- | --- | --- |
| `./dist/sgx find greenfield; git grep -n greenfield -- src` | `find` (already in the same line) | chained after a "work" segment |
| `python3 -c …state.json; ls …; git grep -ln "harness.json\|CONFIG_FILE ="` | `find CONFIG_FILE` | chained after `python3` |
| `./dist/sgx show …; git grep -n "jev-port\|\"port\"" -- src/harness` | `where` | chained after `sgx` |
| `./dist/sgx outline …; grep -n … bun-app.test.ts` | `outline` | chained after `sgx` |
| `python3 - <<EOF … EOF; grep -n "^test(" harness.test.ts` | `outline` | chained after a heredoc |
| `grep -n "^test(" plugin.test.ts` (after a heredoc) | `outline` | same |
| `grep -n builtIn src/harness/plugin.ts` (after a heredoc) | `find builtIn` | same |

Alone, every one of those greps — `git grep` included — is denied. **The single hole is
`decide()`'s rule that one non-read segment makes the whole line "work"** (`src/claude/guard.ts`,
`decide`). It is right for `bun test && grep …` in spirit, but it also whitelists `sgx` itself,
`python3`, `jq`, `awk` — anything not in the verb sets — so an agent that prefixes a grep with an
sgx call is never stopped.

Read tool, all ranged (ranged reads are allowed by design):

- `bun-app.ts`, `checks.ts` ×2, `run.ts`: source already seen through `show`, re-read only to copy
  exact anchors for `python3` edits, which need no Read. Pure waste, ~3k tok.
- `bun-app.test.ts`, `harness.test.ts`: `outline` of a bun test file lists only helpers
  (`plugin.test.ts`: 2 symbols, 234 lines) — `test("…")` cases are not symbols, so there was no
  sgx way to see what tests exist. An indexing gap, not agent habit.
- `plugin.test.ts` before `Edit`: required by the Edit tool. Legitimate.

Blocked and not run (the guard working): `grep -rn` over `src`, `sed -n 400,450p bun-app.ts`,
`sed -n 20,35p checks.ts; grep …`, one more grep.

Not a bypass: `ls`/`cat` under `.sgx/harness/` (unindexed run state), edit scripts, `git diff`,
`bun test`, `tsc`, `--help | grep`.

## 2. Findings across sessions (`sgx improve`, 20 sessions, 2,184 tool calls)

- whole-file reads 442× ~360k tok; grep 377× ~96k tok (254/call vs `where` 89); `ls` 37× ~18k.
- `hook` usage errors 49×, `hunt` usage errors 23×.
- `hook post-edit` returned the same answer ~200×, never deduplicated.
- p95: `build` 392 s, `enrich` 38 s, `hunt` 11 s.

**`improve` overcounts.** Its examples include calls that never cost anything or were not
displaceable:

- calls the guard **denied** are counted as displaced tokens (`sed -n 400,450p`, `grep -rn`);
- `python3 -c json.load(".sgx/harness/…/state.json")` is counted as a grep — unindexed path;
- `python3 - <<'PY' …` edit scripts are counted as tree walks — words inside the heredoc matched;
- a Read immediately followed by an Edit of the same file is counted as a whole-file read.

## 3. Prompt: re-run this audit and find more

Paste into a fresh agent session at the repository root.

```text
Audit how agents bypass sgx in this repository. Evidence only; every claim needs a reproduced
command and its output.

1. Inventory. Run `sgx improve --json` and `sgx usage --json`. List each displaced/failing/slow/
   repeat finding with its count and token cost.
2. Verify each example is real. For every example call `improve` prints, decide:
   a) did it actually run? Replay it through the guard:
      echo '{"tool":"Bash","input":{"command":"<cmd>"},"cwd":"<root>"}' | sgx guard
      A "deny" means it never ran and must not be counted.
   b) does it touch indexed code? Check the path with `sgx status <path>`; `.sgx/`, `node_modules`,
      `dist`, and run state are not displaceable.
   c) was it required? A Read directly before an Edit of the same file is required by the client.
   d) is it an edit script (heredoc, `python3 -`, `sed -i`) misread as a search or walk?
   Report the false-positive rate per category.
3. Hunt for guard holes. Feed `sgx guard` variants of each blocked command and record which are
   allowed: chained after `sgx …;`, `python3 -c …;`, `jq …;`, `awk`, `node -e`, `bun -e`;
   `xargs grep`, `bash -c "grep …"`, `sh -c`, `$(grep …)`, backticks, `env grep`, `command grep`,
   `\grep`, absolute `/usr/bin/grep`, `rg` via `npx`, `git log -S`, `git show HEAD:path`,
   `awk '/x/' file`, `perl -ne`, `python3 -c "open('src/…').read()"`, `cat file | grep`,
   `less`, `view`, `vim -es`, MCP filesystem tools, Glob with `**`.
   One table: command → decision → should be.
4. Hunt for index gaps that force a bypass. For each whole-file or ranged Read in recent
   transcripts (`sgx usage --traces`), check whether `outline`/`show` could have answered:
   test cases (`test("…")`, `describe`), top-level statements, config/JSON keys, CSS, SQL,
   Markdown tables, generated files. Name what the outline was missing.
5. Hunt for sgx failures that push agents back to grep: usage errors (`hook`, `hunt`, `impact`),
   `where` returning "no concept matches", empty `find` for a name grep would hit (constants,
   `const X = new Set(...)`), stale index after edits, latency over 1 s.
6. Output: a findings table (finding, evidence command, count, tokens, cause) and a ranked fix list
   (impact × tokens saved ÷ effort). Do not fix anything in this pass.
```

## 4. Improvements, highest to lowest

1. **Close the chaining hole in the guard.** In `decide()`, a line is "work" only if a segment
   actually writes/tests/builds, not merely because a verb is unknown. Treat `sgx`, `python3 -c`
   (no write), `jq`, `awk`, `node -e`, `bash -c`/`sh -c` (recurse into the string), `xargs <verb>`,
   `env`/`command` prefixes as transparent; deny if any segment is a search/read of indexed code.
   Largest leak, small change, tests in `src/claude/guard.test.ts`.
2. **Index bun/jest/vitest test cases as symbols** (`test`, `it`, `describe` with their titles), so
   `outline` of a test file shows its cases and `find "<case name>"` works. Removes the one Read
   an agent cannot avoid today, and `hunt` already reasons in cases.
3. **Stop `improve` overcounting**: drop guard-denied calls, unindexed paths, Read-before-Edit, and
   heredoc/edit scripts from "displaced". Otherwise every later priority is set on inflated numbers.
4. **Constants and module-level sets in `find`.** `find SEARCH_VERBS` / `find NEUTRAL` returned no
   match for `const X = new Set(...)` in `guard.ts`; a name grep would have hit. Every miss here is
   a reason to grep.
5. **Fix the `hook` and `hunt` usage failures** (72 errors): `hook` without stdin should print what
   it needs and exit 0 when run by an agent; `hunt` with no symptom should say so in its tool
   description.
6. **Deduplicate `hook post-edit`** through the ledger (~200 identical answers).
7. **Show-then-edit without re-reading.** `show` output is exact source; document (instructions +
   guard nudge on a ranged Read of a range already shown this session) that it is a valid edit
   anchor, so agents stop re-reading to copy text.
8. **Latency**: `hunt` p95 11 s, `enrich` 38 s. An agent that waits falls back to grep.
9. **`sgx guard` CLI payload.** It silently allows `{"tool_name","tool_input"}` (the Claude hook
   shape) because it only reads `{"tool","input"}`; accept both, or error, so manual probes do not
   report a false "allow".
