| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| payload/explore-multipart-limit | explore | $0.150 · 10 · 8 | $0.103 · 5 · 8 | -31% |
| payload/explore-nested-read-access | explore | $0.139 · 6 · 9 | $0.228 · 14 · 10 | 64% |
| payload/explore-scoped-validation | explore | $0.247 · 11 · 10 | $0.300 · 17 · 10 | 21% |
| payload/bug-negative-request-limit | bug | $0.111 · 5 · 10 | $0.095 · 5 · 10 | -15% |
| payload/bug-mongo-contains-object | bug | $0.146 · 6 · 10 | $0.182 · 13 · 10 | 25% |
| payload/bug-validation-scope | bug | $0.193 · 9 · 9 | $0.213 · 13 · 10 | 11% |
| payload/edit-limit-message | edit | $0.164 · 9 · 10 | $0.165 · 11 · 10 | 1% |
| payload/edit-rename-scope-arg | edit | $0.223 · 14 · 10 | $0.633 · 41 · 0 | 184% |
| payload/refactor-limit-validation | refactor | $0.303 · 19 · 10 | $0.292 · 18 · 10 | -3% |

Totals — plain $1.675, mean score 9.6; sgx $2.212, mean score 8.7; judge $0.283.

Tool calls (count × mean tokens returned) — plain: Read 26× ~1365 tok, Bash 18× ~216 tok, Grep 17× ~96 tok, Edit 14× ~67 tok, Glob 3× ~555 tok, Write 2× ~68 tok
sgx: Read 38× ~713 tok, Bash 31× ~301 tok, Edit 30× ~69 tok, Grep 24× ~124 tok, Glob 3× ~128 tok, Write 2× ~67 tok
