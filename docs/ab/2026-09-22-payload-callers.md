| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| callers/where-operation | edit | $0.397 · 28 · 10 d0 | $0.417 · 23 · 10 d0 | 5% |
| callers/request-collection-purpose | edit | $0.441 · 28 · 10 d0 | $0.390 · 40 · 10 d0 | -12% |
| callers/select-param-source | edit | $0.232 · 25 · 10 d0 | $0.347 · 34 · 9 d0 | 50% |
| callers/sort-query-depth | edit | $0.195 · 16 · 10 d0 | $0.328 · 22 · 10 d0 | 68% |
| callers/internal-fields-keep | edit | $0.199 · 18 · 10 d0 | $0.250 · 23 · 5.7 d0 | 26% |
| callers/version-key-field | edit | $0.574 · 43 · 10 d0 | $0.559 · 39 · 10 d0 | -3% |

Totals — plain $2.039, mean score 10.0; sgx $2.291, mean score 9.1; judge $0.247.

Tool calls (count × mean tokens returned) — plain: Edit 65× ~65 tok, Bash 40× ~317 tok, Grep 31× ~403 tok, Read 15× ~407 tok, Glob 1× ~44 tok
sgx: Edit 64× ~64 tok, Read 44× ~301 tok, Bash 34× ~221 tok, Grep 31× ~351 tok, Glob 2× ~24 tok
