| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| shop/explore-placement | explore | $0.091 · 4 · 8.3/10/8.3 | $0.152 · 9 · 5.7/10/8.3 | 67% |
| shop/explore-checkout-policy | explore | $0.069 · 2 · 10/10/10 | $0.063 · 2 · 10/10/10 | -9% |
| shop/explore-budget-release | explore | $0.117 · 7 · 10/8.3/8.3 | $0.123 · 8 · 10/8.3/8.3 | 5% |
| shop/explore-approvers | explore | $0.178 · 12 · 10/10/10 | $0.190 · 13 · 10/10/10 | 7% |
| shop/bug-approved-limit-null | bug | $0.077 · 5 · 10/10/10 | $0.076 · 5 · 10/10/10 | -2% |
| shop/bug-exact-approved | bug | $0.082 · 6 · 10/10/10 | $0.078 · 6 · 10/10/10 | -4% |
| shop/bug-requester-move | bug | $0.085 · 4 · 10/10/10 | $0.139 · 8 · 10/10/0 | 64% |
| shop/edit-chain-cap | edit | $0.199 · 14 · 10/10/10 | $0.180 · 14 · 10/10/10 | -10% |
| shop/edit-placement-devices-link | edit | $0.231 · 15 · 10/10/10 | $0.221 · 13 · 10/10/10 | -4% |
| shop/refactor-approved-limit-module | refactor | $0.348 · 23 · 6.5/3/4 | $0.356 · 26 · 7.5/3/4 | 2% |

Totals — plain $4.427, mean score 9.2; sgx $4.730, mean score 8.8; judge $0.778.

Tool calls (count × mean tokens returned) — plain: Bash 77× ~196 tok, Read 68× ~1222 tok, Grep 52× ~207 tok, Edit 46× ~59 tok, Glob 5× ~5 tok, Write 3× ~59 tok
sgx: Bash 94× ~225 tok, Read 78× ~1166 tok, Grep 58× ~169 tok, Edit 45× ~58 tok, Write 3× ~59 tok, Glob 1× ~72 tok
