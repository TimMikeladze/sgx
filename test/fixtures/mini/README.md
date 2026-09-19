# mini

Fixture repository for cairn's tests. Known facts:

- `login` (src/auth/login.ts) calls `SessionStore.set` and `validate`.
- `src/core/a.ts` and `src/core/b.ts` import each other (a cycle).
- `unusedHelper` in src/util/format.ts is exported and never used (dead export).
- Test files: tests/login.ts, py/app/service_test.py, go/greeter/greeter_test.go.
