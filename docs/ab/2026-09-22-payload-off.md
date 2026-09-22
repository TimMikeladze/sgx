| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| payload/explore-multipart-limit | explore | $0.150 · 10 · 9 | $0.137 · 6 · 8 | -8% |
| payload/explore-nested-read-access | explore | $0.139 · 6 · 10 | $0.098 · 4 · 10 | -30% |
| payload/explore-scoped-validation | explore | $0.247 · 11 · 10 | $0.256 · 10 · 9 | 4% |
| payload/bug-negative-request-limit | bug | $0.111 · 5 · 10 | $0.092 · 5 · 10 | -17% |
| payload/bug-mongo-contains-object | bug | $0.146 · 6 · 10 | $0.183 · 9 · 10 | 26% |
| payload/bug-validation-scope | bug | $0.193 · 9 · 10 | $0.276 · 10 · 4 | 43% |
| payload/edit-limit-message | edit | $0.164 · 9 · 10 | $0.168 · 12 · 10 | 2% |
| payload/edit-rename-scope-arg | edit | $0.223 · 14 · 10 | $0.244 · 13 · 10 | 9% |
| payload/refactor-limit-validation | refactor | $0.303 · 19 · 10 | $0.196 · 12 · 9 | -35% |

Totals — plain $1.675, mean score 9.9; sgx $1.649, mean score 8.9; judge $0.198.

Tool calls (count × mean tokens returned) — plain: Read 26× ~1365 tok, Bash 18× ~216 tok, Grep 17× ~96 tok, Edit 14× ~67 tok, Glob 3× ~555 tok, Write 2× ~68 tok
sgx: Read 25× ~1541 tok, Bash 21× ~293 tok, Grep 13× ~133 tok, Edit 11× ~67 tok, Write 2× ~67 tok
