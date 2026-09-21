| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| explore-guard-read | explore | $0.085 · 5 · 10/10 | $0.077 · 8 · 10/10 | -9% |
| explore-tool-calls-writers | explore | $0.052 · 4 · 9/10 | $0.068 · 5 · 9/9 | 31% |
| explore-always-load | explore | $0.074 · 9 · 10/8 | $0.067 · 8 · 10/10 | -9% |
| explore-session-start | explore | $0.065 · 5 · 10/10 | $0.071 · 7 · 10/10 | 9% |
| bug-heredoc | bug | $0.040 · 5 · 10/10 | $0.036 · 5 · 10/10 | -8% |
| bug-ok-since | bug | $0.079 · 8 · 10/10 | $0.093 · 9 · 10/10 | 18% |
| bug-session-reads | bug | $0.050 · 6 · 10/10 | $0.051 · 6 · 10/10 | 3% |
| edit-schema-cost | edit | $0.111 · 10 · 10/10 | $0.116 · 10 · 9/9 | 5% |
| edit-rename-twin | edit | $0.025 · 3 · 10/10 | $0.026 · 4 · 10/10 | 1% |
| edit-session-cap | edit | $0.120 · 12 · 10/10 | $0.116 · 14 · 10/10 | -4% |
| refactor-session-reads | refactor | $0.105 · 9 · 10/10 | $0.094 · 10 · 10/10 | -11% |
| refactor-shell-quote | refactor | $0.050 · 8 · 9/10 | $0.051 · 8 · 10/10 | 1% |

Totals — plain $1.710, mean score 9.8; sgx $1.731, mean score 9.8; judge $0.501.

Tool calls (count × mean tokens returned) — plain: Read 46× ~1392 tok, Grep 36× ~713 tok, Edit 34× ~65 tok, Bash 19× ~144 tok, Glob 2× ~791 tok, Write 2× ~63 tok
sgx: Read 51× ~935 tok, Grep 48× ~701 tok, Edit 29× ~63 tok, Bash 27× ~163 tok, Glob 4× ~363 tok, Write 2× ~62 tok
