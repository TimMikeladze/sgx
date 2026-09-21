| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| wide-env | explore | $0.249 · 15 · 10/10 | $0.202 · 12 · 10/9 | -19% |
| wide-opengraph | explore | $0.054 · 3 · 9/10 | $0.057 · 3 · 10/10 | 5% |
| wide-sgx-dir | explore | $0.321 · 27 · 7.6/7.6 | $0.285 · 17 · 7.6/7.6 | -11% |
| wide-spawn | explore | $0.215 · 14 · 9/9 | $0.204 · 13 · 10/10 | -5% |

Totals — plain $1.679, mean score 9.0; sgx $1.497, mean score 9.3; judge $0.237.

Tool calls (count × mean tokens returned) — plain: Read 53× ~697 tok, Grep 42× ~1485 tok, Glob 6× ~655 tok, Bash 6× ~997 tok
sgx: sgx:search 49× ~1444 tok, sgx:show 19× ~761 tok, Grep 6× ~166 tok, Bash 3× ~124 tok, Read 2× ~310 tok, sgx:outline 1× ~253 tok
