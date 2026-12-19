# Measure file suggestions

```sh
sgx metrics
sgx metrics --json
sgx feedback helpful src/v2/brief.ts "which notes has an agent seen"
sgx feedback irrelevant src/v2/relay.ts "which notes has an agent seen"
```

Open **Agents** in `sgx ui` to see the same counts and the five files most often missed.
The dashboard refreshes every 30 seconds. The project selector changes the checkout being measured.

## Read the counts

The prompt hook records a lookup when prompt context is enabled and the checkout has an index.
A lookup with no suggested paths counts as empty. Sending the same search terms in the same
session within 30 minutes counts as a repeat.

Each edit attempt belongs to the latest lookup in that session, up to 30 minutes after the prompt.
The hook sees `Edit`, `Write`, `MultiEdit`, `NotebookEdit` and `apply_patch` before they run.
It can't confirm success or see edits made by shell commands. Without a session ID, a lookup
counts toward volume only.

- A hit means the prompt context suggested a file the agent tried to edit. A miss means it didn't.
  Repeated edits of the same file count once per prompt.
- The prompt match rate counts prompts with at least one hit among those with edit attempts.
  The median delay measures time from the prompt to the first attempt.
- Context size counts characters in the index response. The whole response goes into one of
  three groups, depending on whether the prompt had a hit, only misses or no edit attempts.
  A file can help answer a question without being edited. Measuring answer correctness or token
  savings requires a separate evaluation.

## Change the ranking

An attempted edit raises that file's ranking weight for the same search by 10% per prompt,
up to 30%. This includes missed files. `helpful` adds 45% and `irrelevant` subtracts 45%
in place of the automatic adjustment. The newest rating for a query and path replaces the previous one.
An indexed file missed by search can enter the shortlist after an edit or a positive rating. Exact symbol matches stay first.

sgx compares up to 40 distinct search terms from the first 8,192 characters, ignoring case,
word order and stop words. When there are no search terms it compares the trimmed, lowercased input.
Set `SGX_FEEDBACK=0` to skip automatic recording and ranking adjustments.

## Local storage

The checkout keeps `feedback.db` beside `graph.db`, usually in `.git/sgx/`. Linked worktrees
each use their own Git directory. Outside Git the files live in `.sgx/`.
The database retains 500 lookups and 250 ratings. Each lookup stores up to 32 suggested and
32 targeted repository-relative paths, timestamps, character counts and keyed hashes of the
search and session ID. The key stays in the same database. Treat the file as private.
It contains no raw prompts or session IDs. If the database is busy or unreadable, hooks skip
recording and search uses the ordinary ranking.
