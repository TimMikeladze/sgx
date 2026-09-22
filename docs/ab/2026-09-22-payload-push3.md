| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| payload/explore-multipart-limit | explore | $0.145 · 8 · 10/10/10 | $0.157 · 7 · 10/10/10 | 8% |
| payload/explore-nested-read-access | explore | $0.132 · 5 · 10/10/10 | $0.135 · 6 · 10/10/10 | 2% |
| payload/explore-scoped-validation | explore | $0.258 · 11 · 10/9/10 | $0.260 · 11 · 10/9/10 | 1% |
| payload/bug-negative-request-limit | bug | $0.111 · 5 · 10/10/10 | $0.112 · 6 · 10/10/10 | 1% |
| payload/bug-mongo-contains-object | bug | $0.146 · 6 · 10/4/10 | $0.158 · 7 · 10/10/10 | 9% |
| payload/bug-validation-scope | bug | $0.345 · 15 · 10/3/9 | $0.301 · 10 · 1/10/10 | -13% |
| payload/edit-limit-message | edit | $0.172 · 10 · 10/10/10 | $0.180 · 12 · 10/10/10 | 5% |
| payload/edit-rename-scope-arg | edit | $0.381 · 22 · 10/10/10 | $0.602 · 31 · 0.5/10/0.5 | 58% |
| payload/refactor-limit-validation | refactor | $0.291 · 19 · 10/10/6.5 | $0.248 · 14 · 10/10/10 | -15% |

Totals — plain $5.947, mean score 9.3; sgx $6.456, mean score 8.9; judge $0.834.

Tool calls (count × mean tokens returned) — plain: Read 88× ~1348 tok, Edit 68× ~67 tok, Grep 53× ~164 tok, Bash 53× ~214 tok, Glob 9× ~413 tok, Write 6× ~68 tok
sgx: Read 92× ~1468 tok, Edit 67× ~66 tok, Grep 61× ~219 tok, Bash 52× ~176 tok, Glob 8× ~62 tok, Write 6× ~67 tok
