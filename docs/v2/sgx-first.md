# Steering agents to sgx

A shoebox session (2026-12-19) asked "can we delete everything that isn't v2?". The agent ran six
`grep`/`find` commands for `v2`, found nothing, and asked the user what v2 meant. It never called
`sgx ask`, which searches notes, commits and past sessions, and a session 8 minutes earlier had asked
the same question.

What sgx sent it:

- The prompt pack listed five functions (`WorkspaceMap`, `RemovePersonDialog`, …) that matched
  "delete" and "everything". None were about v2. Noise teaches the agent to ignore sgx.
- The second run got `Past claude session 0eec0602, unverified excerpt: "<the same question>"`. The
  excerpt repeated the prompt and said nothing about how that session went.
- `grep -i v2` is one short word, so the search hint stayed quiet.
- The session-start guidance named `explore` and `read`, never `ask`.

## Changes

- Session start names `ask` (terms, features, decisions and earlier work you can't place in the code)
  and `find` (code by behavior), and says to reach for sgx before grep/find on the repo.
- MCP server instructions say the same in one sentence.
- Prompt pack: a short label with a digit (`v2`, `s3`, `p0`) that no path segment or symbol name in
  the index holds is "unplaced". The pack then drops its loose pointers (they matched the other
  words) and says the label isn't in the code index and to run `sgx ask "<label>"`.
- Past-session line: when the excerpt is the session's own prompt, show how it ended (its last
  answer) instead, and say how to read it (`sgx ask`).
- Search hint: a grep whose words name no symbol in the index and get no index matches gets one line,
  once per session, pointing at `sgx ask` and `sgx explore`.

## Checklist

Done: spec, session-start guidance, MCP instructions, unplaced labels, past-session outcome, grep hint, tests, docs.
