/**
 * Query expansion for the keyword search (docs/v2/prompt-context.md): requests describe behaviour in
 * words the code rarely uses. "the cap on how many" is `MAX_*` or `limit` in code, "two days" is
 * `2 * 86_400_000`, "at the same time" is a lock. The expanded words go to a second keyword list
 * that counts less than the request's own words.
 */

/** Words a request uses → words code uses for the same thing. General programming vocabulary only. */
const SAME: [RegExp, string[]][] = [
  [/\b(cap|caps|capped|maximum|at most|how many|upper bound|too many)\b/i, ["max", "limit", "cap"]],
  [/\b(minimum|at least|lower bound)\b/i, ["min", "least"]],
  [/\b(forgets?|remembers?|expires?|expiry|retention|keeps? .{0,20}for|how long)\b/i, ["ttl", "expire", "prune", "age", "retention"]],
  [/\b(twice|duplicates?|already (seen|shown|sent|given|pushed|delivered)|once per|more than once)\b/i, ["seen", "dedup", "already", "shown"]],
  [/\b(same time|concurrent(ly)?|simultaneous(ly)?|in parallel|race|at once)\b/i, ["lock", "mutex", "acquire", "concurrent"]],
  [/\b(crash(ed|es)?|died|dead|left behind|stale lock|still running)\b/i, ["alive", "pid", "stale", "kill"]],
  [/\b(reconnects?|connection (drops|lost|closes)|disconnect(s|ed)?)\b/i, ["reconnect", "ping", "close", "socket", "retry"]],
  [/\b(retr(y|ies)|tries again|try again)\b/i, ["retry", "attempt", "backoff"]],
  [/\b(time ?out|hangs?|takes too long)\b/i, ["timeout", "deadline", "abort"]],
  [/\b(out of date|outdated|stale|changed since|no longer matches)\b/i, ["stale", "fresh", "freshness", "hash", "changed"]],
  [/\b(file ?name|slug)\b/i, ["slug", "filename", "basename"]],
  [/\b(opens?|reads?|touch(es)?) (a|the|that|this) file\b/i, ["read", "open", "touch"]],
  [/\b(full (page )?reload|reloads? the (whole )?page)\b/i, ["reload", "full", "invalidate"]],
  [/\b(environment variables?|env vars?|\.env)\b/i, ["env", "environment", "prefix"]],
  [/\b(rebuilt|rebuild|out of date|invalidated?)\b/i, ["invalidate", "hash", "stale", "rebuild"]],
  // How people describe accounts and access, against how auth code names it.
  [/\b((sign|log)(ged)?[ -]?in|login|signed in|authenticat(e|ed|ion))\b/i, ["login", "signin", "auth", "session", "authenticate"]],
  [/\b((sign|log)[ -]?in again|re-?(login|log in|sign in|auth|authenticate)|fresh (login|sign[ -]?in|session)|recently signed)\b/i, ["recent", "fresh", "reauth", "age", "authenticated"]],
  [/\b((sign|log)(ged)?[ -]?out|logout)\b/i, ["logout", "signout", "revoke", "session"]],
  [/\b(2fa|two[- ]factor|mfa|otp|authenticator app|one[- ]time code)\b/i, ["mfa", "totp", "otp", "twofactor"]],
  [/\b(who can|allowed to|not allowed|permissions?|only (admins?|owners?|members?)|access control|forbidden)\b/i, ["role", "permission", "authorize", "access", "assert", "guard"]],
  [/\b(delet(e|es|ed|ing)|remov(e|es|ed|ing)|eras(e|es|ed|ing)|wipe)\b/i, ["delete", "remove", "destroy", "erase", "drop"]],
  [/\b(too many requests|throttl(e|ed|ing)|rate[- ]limit(s|ed)?|spam)\b/i, ["rate", "limit", "throttle", "quota"]],
  [/\b(secrets?|encrypt(ed|ion)?|api keys?|credentials?)\b/i, ["secret", "encrypt", "seal", "key", "credential"]],
  [/\b(background (job|task)|cron|scheduled?|every (minute|hour|day|night)|nightly)\b/i, ["cron", "schedule", "tick", "job", "queue"]],
  [/\b(pay(s|ing|ment)?|billing|subscri(be|ption)|charg(e|ed|ing)|invoices?|checkout)\b/i, ["billing", "subscription", "plan", "checkout", "invoice"]],
  [/\b(translat(e|ed|ion)|languages?|locales?|localiz(e|ed|ation))\b/i, ["i18n", "locale", "translate", "language"]],
  [/\b(colou?rs?|dark mode|light mode|themes?|palette)\b/i, ["theme", "color", "palette", "dark"]],
  [/\b(e-?mails?|notif(y|ies|ication|ications)|push messages?)\b/i, ["email", "notify", "notification", "send", "push"]],
];

const NUMBER: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90 };
const UNIT_MS: [RegExp, number][] = [
  [/^(weeks?)$/, 7 * 86_400_000],
  [/^(days?)$/, 86_400_000],
  [/^(hours?|hrs?)$/, 3_600_000],
  [/^(minutes?|mins?)$/, 60_000],
  [/^(seconds?|secs?)$/, 1000],
];
/** `86_400_000` as the keyword index has it: digit groups split at underscores. */
const grouped = (n: number): string => n.toLocaleString("en-US").replaceAll(",", " ");

/**
 * Phrases for the durations a request names (`two days`, `30 seconds`, `a week`): the unit in
 * milliseconds and seconds, as code writes them (`86_400_000`, `86400000`, `86400`).
 */
export function durationPhrases(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/\b(\d+|one|a|an|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|sixty|ninety)[ -](weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/g)) {
    const unit = UNIT_MS.find(([re]) => re.test(m[2]!))?.[1];
    if (!unit) continue;
    const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : NUMBER[m[1]!]!;
    for (const v of [unit, unit / 1000, n * unit, (n * unit) / 1000]) {
      if (v < 1000 || !Number.isInteger(v)) continue;
      out.add(grouped(v));
      out.add(String(v));
    }
  }
  return [...out];
}

/** Code words for what the request describes, besides its own words. */
export function expandQuery(text: string, own: string[]): string[] {
  const out = new Set<string>();
  for (const [re, words] of SAME) if (re.test(text)) for (const w of words) if (!own.includes(w)) out.add(w);
  return [...out];
}
