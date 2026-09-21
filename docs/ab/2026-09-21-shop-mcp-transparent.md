| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| shop-explore-source | explore | $0.066 · 5 · 10/10 | $0.064 · 4 · 10/10 | -2% |
| shop-explore-placement | explore | $0.062 · 3 · 10/10 | $0.060 · 3 · 10/10 | -3% |
| shop-explore-device-tokens | explore | $0.129 · 10 · 9/8.3/? | $0.098 · 10 · 9/10 | -49% |
| shop-explore-money | explore | $0.179 · 16 · 10/10 | $0.189 · 16 · 10/10 | 5% |
| shop-bug-cents | bug | $0.059 · 5 · 10/9/? | $0.061 · 6 · 9/8 | -31% |
| shop-bug-command-score | bug | $0.064 · 6 · 10/4.7 | $0.068 · 6 · 10/10 | 5% |
| shop-bug-local-placement | bug | $0.123 · 12 · 10/10 | $0.116 · 11 · 10/10 | -6% |
| shop-edit-is-free | edit | $0.078 · 8 · 10/10 | $0.084 · 8 · 10/10 | 8% |
| shop-edit-rename-split-handle | edit | $0.046 · 5 · 10/10 | $0.118 · 19 · 10/10 | 157% |
| shop-edit-blurb-limit | edit | $0.079 · 11 · 10/10/? | $0.075 · 10 · 10/10 | -37% |
| shop-refactor-handles | refactor | $0.158 · 18 · 9/10/? | $0.149 · 16 · 10/10 | -37% |
| shop-refactor-placement | refactor | $0.244 · 22 · 10/5 | $0.238 · 19 · 10/6 | -3% |

Totals — plain $2.995, mean score 8.0; sgx $2.638, mean score 9.7; judge $0.571.

Tool calls (count × mean tokens returned) — plain: Read 78× ~929 tok, Grep 71× ~369 tok, Edit 59× ~67 tok, Bash 36× ~166 tok, Glob 7× ~29 tok, Write 5× ~65 tok
sgx: Read 73× ~881 tok, Edit 63× ~67 tok, Grep 44× ~339 tok, Bash 36× ~194 tok, Glob 6× ~20 tok, Write 4× ~64 tok
