| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| shop/explore-placement | explore | $0.101 · 5 · 10 | $0.061 · 3 · 10 | -39% |
| shop/explore-checkout-policy | explore | $0.067 · 2 · 7.1 | $0.056 · 2 · 7.1 | -17% |
| shop/explore-budget-release | explore | $0.126 · 8 · 10 | $0.100 · 9 · 10 | -21% |
| shop/explore-approvers | explore | $0.193 · 13 · 10 | $0.267 · 17 · 7 | 38% |
| shop/bug-approved-limit-null | bug | $0.077 · 5 · 10 | $0.059 · 5 · 10 | -23% |
| shop/bug-exact-approved | bug | $0.076 · 5 · 10 | $0.065 · 6 · 10 | -15% |
| shop/bug-requester-move | bug | $0.076 · 4 · 10 | $0.086 · 7 · 10 | 13% |
| shop/edit-chain-cap | edit | $0.235 · 17 · 10 | $0.154 · 12 · 10 | -35% |
| shop/edit-placement-devices-link | edit | $0.228 · 18 · 10 | $0.193 · 13 · 0 | -16% |
| shop/refactor-approved-limit-module | refactor | $0.325 · 22 · 6.5 | $0.416 · 30 · 7.5 | 28% |

Totals — plain $1.505, mean score 9.4; sgx $1.456, mean score 8.2; judge $0.330.

Tool calls (count × mean tokens returned) — plain: Bash 33× ~247 tok, Read 20× ~1226 tok, Grep 17× ~279 tok, Edit 16× ~59 tok, Glob 2× ~4 tok, Write 1× ~59 tok
sgx: Bash 29× ~255 tok, Read 26× ~1059 tok, Grep 23× ~97 tok, Edit 14× ~58 tok, Glob 1× ~69 tok, Write 1× ~59 tok
