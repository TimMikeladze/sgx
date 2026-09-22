| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |
|---|---|---|---|---|
| hard/jwt-reserved-claims | bug | $0.269 · 14 · 10 | $0.238 · 9 · 10 | -11% |
| hard/sqlite-update-ignores-where | bug | $0.348 · 14 · 10 | $0.141 · 7 · 10 | -59% |
| hard/dotted-key-prototype | bug | $0.249 · 14 · 10 | $0.593 · 26 · 10 | 138% |
| hard/preview-url-scheme | bug | $0.189 · 13 · 10 | $0.212 · 11 · 10 | 12% |
| hard/negative-upload-limit | bug | $0.215 · 12 · 10 | $0.239 · 12 · 10 | 11% |
| hard/mongo-text-operator-object | bug | $0.298 · 13 · 10 | $0.302 · 11 · 10 | 1% |
| hard/partial-update-validates-all | bug | $0.425 · 22 · 10 | $0.594 · 25 · 10 | 40% |

Totals — plain $1.992, mean score 10.0; sgx $2.319, mean score 10.0; judge $0.087.

Tool calls (count × mean tokens returned) — plain: Read 31× ~1087 tok, Bash 31× ~509 tok, Grep 17× ~225 tok, Edit 13× ~64 tok, Glob 3× ~26 tok
sgx: Read 31× ~1365 tok, Bash 30× ~314 tok, Grep 21× ~262 tok, Edit 11× ~64 tok, Write 1× ~60 tok
