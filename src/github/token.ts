/**
 * Finding a GitHub token. It is never written to the database, never logged and never printed —
 * not even redacted, because a redaction is one bug away from not being one.
 */
import { which } from "bun";

export const TOKEN_ENV = ["SGX_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] as const;

export interface TokenSource {
  token: string;
  /** Where it came from, for diagnostics. Never contains the token. */
  from: string;
}

export class TokenError extends Error {}

/** `gh auth token --hostname <host>`, when the CLI is installed and logged in. */
function fromGhCli(host: string): TokenSource | null {
  if (!which("gh")) return null;
  const r = Bun.spawnSync(["gh", "auth", "token", "--hostname", host], { stdout: "pipe", stderr: "pipe" });
  const token = r.stdout.toString().trim();
  return r.exitCode === 0 && token ? { token, from: `gh auth token --hostname ${host}` } : null;
}

/** The first token that resolves, else `null`. */
export function findToken(host = "github.com"): TokenSource | null {
  for (const name of TOKEN_ENV) {
    const token = process.env[name]?.trim();
    if (token) return { token, from: `$${name}` };
  }
  return fromGhCli(host);
}

/** The token, or a `TokenError` naming every place sgx looked. */
export function requireToken(host = "github.com"): TokenSource {
  const found = findToken(host);
  if (found) return found;
  throw new TokenError(
    `no GitHub token for ${host}. sgx looked at ${TOKEN_ENV.map((e) => `$${e}`).join(", ")} and \`gh auth token\`.\n` +
      `Run \`gh auth login\`, or export one of those variables.`,
  );
}
