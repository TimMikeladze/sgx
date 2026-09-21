/**
 * Secrets out before anything is stored (docs/recall.md, Privacy). Transcripts carry pasted
 * credentials, connection strings and tokens; recall keeps the prose around them, never the value.
 */

const PATTERNS: RegExp[] = [
  // user:password@ in any URL: postgres://u:p@host, https://u:p@host
  /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi,
  // Authorization / bearer headers
  /\b(authorization|bearer|x-api-key|api[_-]?key|secret|token|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
  // Well-known key shapes
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const MARK = "[redacted]";

/** `text` with every recognised secret replaced, plus any literal `extra` values (a repo's `.env`). */
export function redact(text: string, extra: readonly string[] = []): string {
  let out = text;
  out = out.replace(PATTERNS[0]!, (_m, scheme: string) => `${scheme}${MARK}@`);
  out = out.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme: string) => `${scheme} ${MARK}`);
  out = out.replace(PATTERNS[1]!, (_m, key: string, sep: string) => `${key}${sep}${MARK}`);
  for (const p of PATTERNS.slice(2)) out = out.replace(p, MARK);
  for (const v of extra) if (v.length >= 8) out = out.split(v).join(MARK);
  return out;
}

/** Values from the repository's `.env*` files, so a secret the patterns miss is still caught. */
export async function envValues(root: string): Promise<string[]> {
  const { readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const values: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root).filter((f) => /^\.env(\..+)?$/.test(f) && !f.endsWith(".example"));
  } catch {
    return values;
  }
  for (const name of names) {
    try {
      for (const line of (await Bun.file(join(root, name)).text()).split("\n")) {
        const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*["']?(.*?)["']?\s*$/.exec(line);
        if (m && m[1] && m[1].length >= 8) values.push(m[1]);
      }
    } catch {}
  }
  return values;
}
