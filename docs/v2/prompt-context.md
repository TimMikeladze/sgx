# Spec: answer at prompt time

Follows [agent-speed.md](agent-speed.md). There, the best an sgx tool could do was two turns: Claude
calls `find`, then answers. Context that arrives with the prompt can make it one turn, and spare the
agent its first searches on an edit. Both hosts deliver `UserPromptSubmit` context to the model:
Claude Code always has; Codex 0.174 was checked with a canary hook on 2026-12-06 (told through the
hook to end its reply with a word, it did).

## What the pack holds

`UserPromptSubmit` runs `promptContext(graph, prompt)` and adds the result to the notes it already
adds. Sections, in this order, each only when it has something:

- **Named code.** Identifiers in the prompt that the index has as symbols (`openGraph`,
  `touchBrief`, `store.set`): where each is defined, its signature, its body when it is short, and
  every use from `refs` (path, line, enclosing symbol), tests counted apart. Answers "who calls X"
  and gives a rename its edit list without a grep.
- **Rename.** For `rename X to Y` where the index has `X`: every line `git grep -w X` finds in
  tracked and untracked files, code line by line (tests after), docs and data files as counts, and
  whether `Y` already appears. Agents grepped for both names before editing; this is that grep. It
  ends with a `perl -pi -e 's/\bX\b/Y/g'` command over the code files listed, since BSD sed has no
  `\b` and agents that tried it retried ([edit-cost.md](edit-cost.md)). The named section then shows
  `X`'s definition line only, and no matches are searched.
- **Code that matches.** `find` on the prompt with the embedding model: the top symbols, the first
  two with their whole body when it is short (about 40 lines), the rest with the lines where the
  words are. Quoted strings and file names the index doesn't have are example values and are left
  out of the search. A change request (no question mark, a verb like fix, make or add) gets one body,
  cut to the lines around its words or a duration it spells out (`two days` finds `86_400_000`): the
  agent reads the file before editing anyway.
- **Files named.** For each repository path in the prompt: its top-level symbols with lines, and its
  last commits when the prompt asks who, when or why.
- **History.** When the prompt asks who, when, which commit or why: the commits whose message
  matches, with the files they added.
- **Names the code index doesn't have.** A short label with a digit (`v2`, `s3`, `p0`) that no path
  segment or symbol name holds names work rather than code. The matches on the prompt's other words
  are dropped (for "delete everything that isn't v2" they were every delete dialog) and the section
  says to run `sgx ask "<label>"`, which reads notes, commits and past sessions. See
  [sgx-first.md](sgx-first.md).

When an earlier session had the same request, the line about it shows that session's last answer
rather than repeating the request.

The pack has a character budget (5,000 by default, about 1,300 tokens). Over it, the matches lose
their bodies, then go; what is still over is cut. A pack that has nothing confident is empty. Symbols the pack showed are recorded in the
session's ledger, so the grep hook doesn't send them again.

## Speed

The hook embeds the request with the model if it is already on disk, never downloads it and never
embeds the index. The model loads only when the request passes the gate below, so `continue` doesn't
pay for it. The old full index pass at the start of the hook is gone: files the pack quotes are checked
against the size and mtime the index read, and only those that moved are re-indexed. Median of five
cold runs of `sgx hook` on an idle machine, Bun start included, no daemon:

| Repository | Request with a pack | `continue` |
|---|---|---|
| this one (281 files) | 228 ms | 132 ms |
| Vite (3,000 files) | 289 ms | 131 ms |

A rename prompt runs two `git grep` calls instead of the search: 155 ms here, 224 ms on Vite.

Before, the hook on Vite took 720 ms, 405 ms of it the index pass.

## Ranking on whole prompts

Agents sent `find` short queries; the hook gets the whole prompt. `scripts/context-eval.ts` renders
the pack for each request and checks that the strings an answer needs are in it, over the benchmark
prompts, held-out prompts written the same way, prompts with nothing to find (`continue`, `run the
tests and commit`), and a fresh set written after the ranking was frozen (`--set fresh`). What
changed, in the order it was measured (packs that carry the answer, this repository then Vite):

| Change | Tuned set | Note |
|---|---|---|
| `find` on the whole prompt, as phase 1 left it | 11 of 18, 4 of 8 | |
| Functions over 28 lines also indexed as 20-line windows, folded into the function | 11 of 18, 7 of 8 | Vite's answers sit deep in long functions (`updateModules` decides the full reload at line 50 of 111) |
| Markdown and config out of the embedding list | (with the above) | they took the top vector ranks for most prompts |
| Code words for described behaviour (`cap`: `max`, `limit`), durations as code writes them (`two days`: `86_400_000`), a second keyword list at weight 0.5 | 14 of 18, 7 of 8 | fixed `week` and the `slugify` question; two entries that cost a question each were dropped |
| Account, access and product words (`sign in again`: `recent`, `fresh`; `who can`: `role`, `permission`; `delete`: `remove`, `destroy`), and the same words bridge note matching at a third of a word's weight | 15 of 18, 8 of 12 fresh (MRR 0.479 to 0.491) | in chattable "why does admin need to sign in again" missed `recent-auth.ts` and its note; it now gets the note |

Tried and not kept: the 12 rarest words instead of the first 12 (no change, kept for long prompts as
it costs nothing), embedding each sentence separately (no change), vector weight 0.6 or 1 (no
better), and four other models. On the tuned set `jina-embeddings-v2-base-code` (162 MB) carried 16
of 18 against 14, `arctic-embed-s`, `arctic-embed-m-v1.5` and `mxbai-embed-xsmall-v1` no more than
the current 23 MB model. On the fresh set the current model, the code model and keywords alone each
carried 16 of 20. The code model embeds 3.5 times slower and adds 0.1 s to every prompt, so the small
model stays.

## The gate

A pack is empty unless the request has two words besides the ones that say what to do in the session
(`run`, `tests`, `commit`, `fix`, `undo`, `thanks` and so on). A hit is shown when it holds two
of the request's words or the request names it; session words don't count toward the two, so "swap
db to fly and push to main" doesn't match a doc that says "deployment or push occurred". A request that
says `sgx` in a repository with no sgx code ("how does sgx learn") is about the tool and gets no code:
its other words only matched by chance. A request to start or run the app ("start app", "run the dev
server on a free port") gets nothing. A review of the whole project ("security review", "are we ready
for production", "flaws, shortcomings") gets one line pointing at `sgx areas` and `sgx ask` instead of
the few files its words happened to match; in chattable that was 2,900 characters of partly related
code. Bodies are shown when the request has three such
words and one of the top three hits holds three, and the request names no code; otherwise one line
per hit, at most three beside named code. A rename skips the search. On the eval the 8
prompts with nothing to find get 0 characters, and the packs average 2,000 to 3,000 characters
(500 to 750 tokens).

## Index location

The index moves from `.sgx/graph.db` to `sgx/graph.db` in the git directory (`.git/`, or a linked
worktree's own git directory; `.sgx/` outside git), and an index in the old place is renamed there
on the next open. Agents rename with `grep -rl name . | xargs sed -i`; the database holds every
symbol name, so it was listed, and sed stopped on it. Agents already leave `.git` out of searches.
Notes and caches stay in `.sgx/`.

## Benchmark changes

- Codex's isolated home turns off `plugins`, `remote_plugin` and `apps`: Codex synced OpenAI's
  curated plugins into it and read their skills in both arms.
- Two more Vite concept tasks, answers checked in the pinned clone.
- Both arms in one invocation.

## Targets

On the concept tasks, against plain, both agents: pass rate equal or better; Claude at least 40%
fewer input tokens and a median of 2 turns or fewer on the question tasks; Codex at least 20% fewer
turns and input tokens. Daily tasks: no more than 5% extra tokens. Memory suite: 3 of 3.

## Results

`--suite daily` after all of the above, three runs per task
([agents.md](agents.md#prompt-context-2026-12-05) has every row). The daily target is against the
four daily tasks it was written for (callers, history, bugfix, rename); the question rows are the
eight tasks that ask where or what.

| Target | Result |
|---|---|
| Pass rate equal or better | 132 of 132, both arms, both agents |
| Claude: 40% fewer input tokens on questions | 44% fewer (17,229 against 30,590) |
| Claude: median 2 turns or fewer on questions | 2 (plain 3) |
| Codex: 20% fewer tool calls and input tokens on questions | 92% fewer tool calls (0.29 against 3.42), 65% fewer tokens |
| Daily tasks: no more than 5% extra tokens | Claude 5% fewer (30,355 against 32,005), Codex 21% fewer (143,437 against 181,768) |
| Memory suite 3 of 3 | Claude 3 of 3 on all three; Codex 2 of 3 on no-retry (3 of 3 in the run before) |

The daily rows pass as a whole, not task by task. Claude's bug fix was 8% over plain. Rename was over
on both agents: in that run, before the rename section, Claude 42,384 against 25,601 and Codex
184,661 against 172,267; with the rename section as shipped, Claude 28,173 against 25,549 and Codex
208,599 against 156,159 (a separate run). `week` carries the edit savings (Claude 42,161 against
106,247). The memory miss is Codex reading the note and adding the retry anyway.
