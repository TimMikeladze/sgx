| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| shop-explore-source | explore | $0.066 · 5 · 10/10 | $0.063 · 6 · 10/10 | -4% |
| shop-explore-placement | explore | $0.062 · 3 · 10/10 | $0.055 · 3 · 10/10 | -11% |
| shop-explore-device-tokens | explore | $0.121 · 9 · 9/9 | $0.110 · 11 · 9/10 | -10% |
| shop-explore-money | explore | $0.179 · 16 · 9/10 | $0.157 · 15 · 9/10 | -13% |
| shop-bug-cents | bug | $0.060 · 6 · 10/9 | $0.054 · 6 · 10/8 | -10% |
| shop-bug-command-score | bug | $0.064 · 6 · 6.7/9 | $0.060 · 6 · 6.7/10 | -7% |
| shop-bug-local-placement | bug | $0.123 · 12 · 10/10 | $0.110 · 12 · 10/10 | -11% |
| shop-edit-is-free | edit | $0.078 · 8 · 10/10 | $0.074 · 8 · 10/10 | -5% |
| shop-edit-rename-split-handle | edit | $0.046 · 5 · 9/10 | $0.053 · 7 · 10/10 | 16% |
| shop-edit-blurb-limit | edit | $0.081 · 11 · 10/10 | $0.067 · 10 · 10/10 | -18% |
| shop-refactor-handles | refactor | $0.160 · 18 · 9/10 | $0.171 · 18 · 10/10 | 7% |
| shop-refactor-placement | refactor | $0.244 · 22 · 10/9 | $0.253 · 21 · 10/9 | 4% |

Totals — plain $2.569, mean score 9.5; sgx $2.453, mean score 9.7; judge $0.554.

Tool calls (count × mean tokens returned) — plain: Read 64× ~959 tok, Grep 61× ~369 tok, Edit 49× ~68 tok, Bash 30× ~176 tok, Glob 6× ~29 tok, Write 4× ~65 tok
sgx: Read 64× ~907 tok, Grep 51× ~383 tok, Edit 48× ~67 tok, Bash 39× ~230 tok, Glob 8× ~24 tok, Write 4× ~64 tok
