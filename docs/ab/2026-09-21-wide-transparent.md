| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| wide-env | explore | $0.249 · 15 · 10/10 | $0.207 · 13 · 10/10 | -17% |
| wide-opengraph | explore | $0.054 · 3 · 9/10 | $0.048 · 3 · 10/10 | -12% |
| wide-sgx-dir | explore | $0.321 · 27 · 7.6/9 | $0.402 · 28 · 7.6/10 | 25% |
| wide-spawn | explore | $0.215 · 14 · 9/10 | $0.264 · 21 · 10/9 | 23% |

Totals — plain $1.679, mean score 9.3; sgx $1.841, mean score 9.6; judge $0.234.

Tool calls (count × mean tokens returned) — plain: Read 53× ~697 tok, Grep 42× ~1485 tok, Glob 6× ~655 tok, Bash 6× ~997 tok
sgx: Read 57× ~716 tok, Grep 45× ~1230 tok, Bash 14× ~912 tok, Glob 4× ~690 tok
