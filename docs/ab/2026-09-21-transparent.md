| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| explore-guard-read | explore | $0.085 · 5 · 10/10 | $0.079 · 6 · 10/10 | -6% |
| explore-tool-calls-writers | explore | $0.052 · 4 · 9/10 | $0.064 · 6 · 10/10 | 24% |
| explore-always-load | explore | $0.074 · 9 · 8/8 | $0.076 · 8 · 10/10 | 4% |
| explore-session-start | explore | $0.065 · 5 · 10/8.6 | $0.096 · 9 · 8.6/10 | 47% |
| bug-heredoc | bug | $0.040 · 5 · 10/10 | $0.047 · 5 · 10/10 | 19% |
| bug-ok-since | bug | $0.079 · 8 · 10/10 | $0.090 · 9 · 10/10 | 14% |
| bug-session-reads | bug | $0.050 · 6 · 10/10 | $0.053 · 6 · 10/10 | 6% |
| edit-schema-cost | edit | $0.111 · 10 · 10/10 | $0.148 · 14 · 10/9 | 34% |
| edit-rename-twin | edit | $0.025 · 3 · 10/10 | $0.048 · 7 · 10/10 | 89% |
| edit-session-cap | edit | $0.120 · 12 · 10/10 | $0.115 · 13 · 10/10 | -4% |
| refactor-session-reads | refactor | $0.105 · 9 · 10/10 | $0.117 · 9 · 10/9 | 12% |
| refactor-shell-quote | refactor | $0.050 · 8 · 9/10 | $0.057 · 8 · 10/10 | 13% |

Totals — plain $1.710, mean score 9.7; sgx $1.982, mean score 9.9; judge $0.505.

Tool calls (count × mean tokens returned) — plain: Read 46× ~1392 tok, Grep 36× ~713 tok, Edit 34× ~65 tok, Bash 19× ~144 tok, Glob 2× ~791 tok, Write 2× ~63 tok
sgx: Read 58× ~1028 tok, Grep 41× ~579 tok, Edit 39× ~65 tok, Bash 31× ~115 tok, Glob 2× ~721 tok, Write 2× ~62 tok
