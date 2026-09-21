| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| shop-explore-source | explore | $0.066 · 5 · 10/10 | $0.059 · 5 · 10/10 | -11% |
| shop-explore-placement | explore | $0.062 · 3 · 10/10 | $0.056 · 3 · 10/10 | -10% |
| shop-explore-device-tokens | explore | $0.121 · 9 · 10/8.3 | $0.107 · 11 · 9/10 | -12% |
| shop-explore-money | explore | $0.179 · 16 · 10/10 | $0.184 · 17 · 9/10 | 3% |
| shop-bug-cents | bug | $0.060 · 6 · 10/9 | $0.050 · 5 · 10/10 | -18% |
| shop-bug-command-score | bug | $0.064 · 6 · 6.7/9 | $0.058 · 6 · 6.7/9 | -9% |
| shop-bug-local-placement | bug | $0.123 · 12 · 10/10 | $0.092 · 8 · 10/10 | -25% |
| shop-edit-is-free | edit | $0.078 · 8 · 10/10 | $0.079 · 8 · 10/10 | 1% |
| shop-edit-rename-split-handle | edit | $0.046 · 5 · 10/10 | $0.045 · 5 · 10/10 | -1% |
| shop-edit-blurb-limit | edit | $0.081 · 11 · 10/10 | $0.068 · 10 · 10/10 | -16% |
| shop-refactor-handles | refactor | $0.160 · 18 · 9/10 | $0.166 · 20 · 10/10 | 4% |
| shop-refactor-placement | refactor | $0.244 · 22 · 10/10 | $0.228 · 19 · 10/10 | -6% |

Totals — plain $2.569, mean score 9.7; sgx $2.383, mean score 9.7; judge $0.543.

Tool calls (count × mean tokens returned) — plain: Read 64× ~959 tok, Grep 61× ~369 tok, Edit 49× ~68 tok, Bash 30× ~176 tok, Glob 6× ~29 tok, Write 4× ~65 tok
sgx: Read 73× ~769 tok, Grep 41× ~466 tok, Edit 41× ~67 tok, Bash 40× ~255 tok, Glob 6× ~26 tok, Write 3× ~64 tok
