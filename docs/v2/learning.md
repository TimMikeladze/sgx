# Review what sgx learned from sessions

```sh
sgx learn --dry-run
sgx learn
sgx learn --json
```

`sgx learn` reads the latest Claude Code and Codex sessions for this repository. It prints local drafts with their IDs, anchors and evidence, followed by possible issues in existing notes. `--dry-run` previews the drafts without saving them. The index and transcript cache can still refresh.

The SessionStart hook runs the same scan when the repository has an index. It skips the current session and transcripts updated in the last five minutes. Set `SGX_LEARN=0` in the host environment to disable automatic learning and draft suggestions in the hook. Neither path calls a model. `sgx distill` is the separate command for model-generated proposals.

## Promote or dismiss a draft

```sh
sgx learn --promote <draft-id>
sgx learn --dismiss <draft-id>
```

Pick one action using the ID printed by `sgx learn`. Promotion writes a Markdown note with `status: proposed` in `.sgx/notes/` and refreshes the notes index. Review the wording, session ID and file paths before promoting. Use `sgx accept <slug>` after reviewing the proposed note. Promoting or dismissing a draft also remembers its claim by title, so it isn't drafted again when the same session is scanned with different anchors.

Draft Markdown lives in `.sgx/v2/learn/` with its own `.gitignore`. Neither the shared notes index nor an automatic scan publishes a draft. Both review actions remove the local draft and leave an empty `.dismissed` file keyed by the normalized statement and paths. Deleting that marker allows the same suggestion to return.

## Check the evidence

Each session can contribute one decision, one rule and one gotcha. The scan looks for explicit wording such as “we chose”, “must” and “fixed by” in prompts and recent assistant messages. A request to fix something doesn't count as evidence that it was fixed. Progress reports make no draft: “Mobile fixed.” (fixed with no cause or fix named), step counters (“Step 4 of 4 done”), first-person narration (“I'm verifying…”) and sentences that lean on earlier text (“That's fixed by the ignore rules above.”). Incidents make no draft either: an outage, an exceeded quota or a server that rejects every connection is a moment, not something the code keeps true. A decision needs a reason (because, so that, to avoid, could, would…); without one it is a changelog line. Quoted text and code spans are ignored when picking the kind, so a quoted error such as “Cannot verify…” doesn't make a rule. A draft is anchored to the edited files whose path shares a word with it, code before tests, and otherwise to the file edited nearest in time. The session reader retains up to 24 recent assistant messages alongside prompts and edits.

An anchor must be an indexed file the session edited. A named file takes priority. If a statement names no file, the scan uses the edited paths for sessions with up to three eligible files and the nearest edit by time for larger changes. These links are inferences. The session ID and timestamp identify the source.

A failed test or check followed by an edit and a successful rerun of the same command can produce a gotcha on its own. Both results must be recorded. The order of events doesn't establish which change fixed the problem. The draft omits shell command text and output. A filter drops fenced code and lines that look like credentials, email addresses, URLs or absolute paths. It can miss private text.

## Review maintenance findings

A scan skips repeated titles on overlapping anchors when adding drafts. It also checks active notes and drafts for possible issues.

| Finding | Evidence |
| --- | --- |
| duplicate | Normalized titles match on overlapping anchors. |
| conflict | The title or a sentence in the body uses opposite wording with similar terms on overlapping anchors. |
| obsolete | A file or symbol is missing from the index, or a pinned symbol changed. |

These checks can miss paraphrases and flag valid instructions. They leave existing notes untouched.
