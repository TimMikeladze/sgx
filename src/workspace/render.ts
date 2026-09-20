/** Text for federated answers: the same lines as the single-repo renderers, prefixed by the repo. */
import type { Hotspot } from "../analysis/hotspots.ts";
import type { IndexResult } from "../index/indexer.ts";
import { renderIndexResult } from "../index/cli.ts";
import { kindLabel, l1Signature } from "../render/find.ts";
import type { ChangeRow } from "../watch/feed.ts";
import type { FederatedFind, FederatedImpact, FederatedStats, OfRepo } from "./federate.ts";

const n = (x: number) => x.toLocaleString("en-US");
const pad = <T>(rows: T[], get: (r: T) => string): number => Math.max(0, ...rows.map((r) => get(r).length));

export function renderFederatedFind(r: FederatedFind): string {
  if (r.hits.length === 0) return `no matches in ${r.repos} repositories`;
  const rw = pad(r.hits, (h) => h.repo);
  const kinds = r.hits.map((h) => kindLabel(h.kind));
  const sigs = r.hits.map((h) => l1Signature(h.kind, h.qualname, h.signature, h.name));
  const kw = Math.max(...kinds.map((k) => k.length));
  const sw = Math.max(...sigs.map((s) => s.length));
  return r.hits.map((h, i) => `${h.repo.padEnd(rw)}  ${h.handle} ${kinds[i]!.padEnd(kw)} ${sigs[i]!.padEnd(sw)}   ${h.path}:${h.line}`).join("\n");
}

export function renderFederatedStats(s: FederatedStats): string {
  const rw = pad(s.repos, (r) => r.repo);
  return [
    `workspace ${s.workspace} · ${s.totals.repos} repositories · ${n(s.totals.files)} files · ${n(s.totals.loc)} lines · ${n(s.totals.symbols)} symbols · ${n(s.totals.edges)} edges`,
    ...s.repos.map((r) => `  ${r.repo.padEnd(rw)}  epoch ${String(r.epoch).padStart(4)} · ${String(n(r.files)).padStart(6)} files · ${String(n(r.symbols)).padStart(7)} symbols · ${String(n(r.edges)).padStart(7)} edges`),
    `languages ${s.languages.slice(0, 8).map((l) => `${l.lang} ${l.files}`).join(" · ") || "none"}`,
  ].join("\n");
}

export function renderFederatedHotspots(rows: OfRepo<Hotspot>[]): string {
  if (rows.length === 0) return "no hotspots";
  const rw = pad(rows, (r) => r.repo);
  return rows.map((h) => `${h.repo.padEnd(rw)}  ${h.score.toFixed(3).padStart(8)}  churn ${String(h.churn90d).padStart(3)} · cx ${String(h.complexity).padStart(4)} · fan-in ${String(h.fanIn).padStart(3)}  ${h.path}`).join("\n");
}

export function renderFederatedIndex(rows: OfRepo<IndexResult>[]): string {
  const rw = pad(rows, (r) => r.repo);
  return rows.map((r) => `${r.repo.padEnd(rw)}  ${renderIndexResult(r)}`).join("\n");
}

export function renderFederatedChanges(rows: OfRepo<ChangeRow>[]): string {
  if (rows.length === 0) return "no changes";
  const rw = pad(rows, (r) => r.repo);
  const MARK: Record<ChangeRow["kind"], string> = { added: "+", removed: "-", body: "M", signature: "M sig", moved: "→" };
  return rows.map((c) => `${c.repo.padEnd(rw)}  ${MARK[c.kind].padEnd(5)} ${c.handle} ${c.qualname || c.path}  ${c.path}${c.line ? `:${c.line}` : ""}`).join("\n");
}

export function renderFederatedImpact(rows: FederatedImpact[]): string {
  if (rows.length === 0) return "no symbol or file matched in any repository";
  const out: string[] = [];
  for (const r of rows) {
    out.push(`${r.repo} · ${r.result.summary}`);
    for (const c of r.result.callers.slice(0, 12)) out.push(`  ${c.confidence < 1 ? "~" : " "}${c.handle} ${c.qualname} ${c.path}:${c.line} (${c.via}, depth ${c.depth})`);
    if (r.result.tests.length > 0) out.push(`  tests ${r.result.tests.join(" ")}`);
    for (const l of r.consumers) out.push(`  downstream ${l.fromRepo} imports ${l.package} in ${l.count} file${l.count === 1 ? "" : "s"}`);
  }
  return out.join("\n");
}
