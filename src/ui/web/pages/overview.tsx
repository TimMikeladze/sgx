import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Dot, Empty, ErrorNote, FileLink, HandlePill, Meter, Panel, Sparkline, tableClasses as t, Val, type Tone } from "@/components/bits";
import { Kbd } from "@/components/ui/kbd";
import { api, type FeedEvent, type Overview } from "@/lib/api";
import { ago, bytes, clock, compact, fmt } from "@/lib/format";
import { useLive } from "@/lib/live";
import { cn } from "@/lib/utils";
import { languageMeta } from "../../../parse/language-meta";

/** "+12 today" line; absent (not blank) when there is no history to compare. */
function delta(n: number | undefined): { text: string; tone: "ok" | "bad" | undefined } | undefined {
  if (n === undefined) return undefined;
  return { text: `${n > 0 ? "+" : n < 0 ? "−" : "±"}${fmt(Math.abs(n))} today`, tone: n > 0 ? "ok" : n < 0 ? "bad" : undefined };
}

function Tile({ label, value, unit, note, tone, change, spark }: { label: string; value: string; unit?: string; note?: React.ReactNode; tone?: "warn" | "bad" | "ok"; change?: { text: string; tone: "ok" | "bad" | undefined }; spark?: number[] }) {
  return (
    <div className="border-b border-r border-line px-3 pb-[9px] pt-[11px] [&:nth-child(4n)]:border-r-0 [&:nth-last-child(-n+4)]:border-b-0 max-[760px]:[&:nth-child(2n)]:border-r-0 max-[760px]:[&:nth-child(4n)]:border-r max-[760px]:[&:nth-last-child(-n+4)]:border-b max-[760px]:[&:nth-last-child(-n+2)]:border-b-0">
      <div className="text-[11.5px] text-mut">{label}</div>
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <div className="font-mono text-[24px] font-medium leading-[1.2] tracking-[-0.03em] tabular-nums max-[760px]:text-[20px]">
          {value}
          {unit && <small className="ml-[3px] text-[12px] tracking-normal text-dim">{unit}</small>}
        </div>
        {spark && <Sparkline values={spark} label={`${label} over the last ${spark.length} epochs`} className="max-[760px]:hidden" />}
      </div>
      {change && <div className={cn("mt-0.5 font-mono text-[11px] leading-[1.35] text-mut", change.tone === "ok" && "text-ok", change.tone === "bad" && "text-bad")}>{change.text}</div>}
      {note && <div className={cn("mt-0.5 font-mono text-[11px] leading-[1.35] text-mut", tone === "warn" && "text-warn", tone === "bad" && "text-bad", tone === "ok" && "text-ok")}>{note}</div>}
    </div>
  );
}

function Stats({ o }: { o: Overview }) {
  const s = o.stats;
  const kind = (k: string) => s.edgeKinds.find((e) => e.kind === k)?.count ?? 0;
  const unlinked = o.testsLinked.total - o.testsLinked.linked;
  const li = s.lastIndex;
  const pts = o.trend.points;
  const today = o.trend.today;
  return (
    <Panel
      title="Repository"
      sub={<>graph at epoch <span className="data-mono">{s.epoch}</span>{li && <> · indexed <span className="data-mono">{ago(li.ts)}</span> ago</>}</>}
      meta={<span className="font-mono">bun:sqlite · {bytes(o.dbBytes)}</span>}
    >
      <div className="grid grid-cols-4 max-[760px]:grid-cols-2">
        <Tile label="Files" value={fmt(s.files)} note={`${fmt(s.loc)} lines`} change={delta(today?.files)} spark={pts.map((p) => p.files)} />
        <Tile label="Symbols" value={fmt(s.symbols)} note={`${fmt(s.refs)} refs`} change={delta(today?.symbols)} spark={pts.map((p) => p.symbols)} />
        <Tile label="Edges" value={fmt(s.edges)} change={delta(today?.edges)} spark={pts.map((p) => p.edges)} note={<span className="flex flex-wrap gap-x-1"><span className="whitespace-nowrap">{compact(kind("calls"))} calls</span><span className="whitespace-nowrap">· {compact(kind("imports"))} imports</span></span>} />
        <Tile
          label="Tests linked"
          value={fmt(o.testsLinked.linked)}
          unit={`/ ${fmt(o.testsLinked.total)}`}
          note={unlinked > 0 ? `${unlinked} unlinked` : "all linked"}
          tone={unlinked > 0 ? "warn" : "ok"}
        />
        <Tile label="Files with history" value={fmt(s.git.churnFiles)} note={s.git.head ? `HEAD ${s.git.head.slice(0, 7)}` : "no git history"} />
        <Tile label="Co-change pairs" value={fmt(s.git.cochangePairs)} note="support ≥ 0.3 reported" />
        <Tile label="Dead exports" value={fmt(o.findings.deadExports)} note={o.findings.deadExports > 0 ? "never imported" : "none"} tone={o.findings.deadExports > 0 ? "warn" : "ok"} />
        <Tile label="Cycles" value={fmt(o.findings.cycles)} note={o.findings.cycles > 0 ? "import cycles" : "none"} tone={o.findings.cycles > 0 ? "bad" : "ok"} />
      </div>
    </Panel>
  );
}

function Activity({ o }: { o: Overview }) {
  const a = o.activity;
  const li = o.stats.lastIndex;
  const batches = a.buckets.filter((b) => b.batch);
  const edits = a.buckets.some((b) => b.files > 0 && !b.batch);
  return (
    <Panel
      title="Index activity"
      sub={`files re-indexed per minute · last ${a.minutes} min`}
      meta={li && (
        <>
          <span>last index <Val>{li.ms} ms</Val></span>
          <span>parse <Val>{li.parseMs} ms</Val></span>
        </>
      )}
    >
      <div className="px-3 pb-2 pt-2.5">
        <div role="img" aria-label={`Files re-indexed per minute over the last ${a.minutes} minutes, peak ${a.peak}`} className="chart-grid relative flex h-[88px] items-end gap-0.5 border-b border-line">
          {a.peak === 0 && (
            <span className="absolute inset-0 flex items-center justify-center bg-panel/70 text-[11.5px] text-mut">
              No files re-indexed in the last {a.minutes} min. Edits land here while the watcher runs.
            </span>
          )}
          {a.buckets.map((b, i) => (
            <i
              key={b.minute}
              title={`${b.files} file${b.files === 1 ? "" : "s"}`}
              className={cn("block min-w-0 flex-1 rounded-t-[1px]", b.batch ? "bg-warn opacity-90" : "bg-acc opacity-55", i >= a.buckets.length - 5 && !b.batch && "opacity-100")}
              style={{ height: `${a.peak === 0 ? 0 : (b.files / a.peak) * 100}%` }}
            />
          ))}
        </div>
        <div className="flex justify-between pt-1 font-mono text-[10.5px] text-dim">
          <span>−{a.minutes}m</span>
          <span>−{Math.round((a.minutes * 3) / 4)}m</span>
          <span>−{a.minutes / 2}m</span>
          <span>−{a.minutes / 4}m</span>
          <span>now</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-3.5 gap-y-1.5 px-3 pb-2.5 text-[11.5px] text-mut">
        {edits && <span className="flex items-center gap-1.5"><i className="size-2 rounded-[2px] bg-acc opacity-60" />edits (watcher)</span>}
        {batches.length > 0 && (
          <span className="flex items-center gap-1.5">
            <i className="size-2 rounded-[2px] bg-warn opacity-90" />
            batch of 20+ files · {batches.map((b) => b.files).join(", ")}
          </span>
        )}
        <span className="text-dim">peak {a.peak} files/min</span>
      </div>
    </Panel>
  );
}

/** Language names as the mockup writes them; anything else shows as reported. */
const languageName = (lang: string): string => lang === "other" ? "Other" : languageMeta(lang)?.label ?? lang;

/** Indigo and neutral categorical tokens retain contrast at small sizes. */
const shade = (i: number) => `language-marker language-marker-${i % 6}`;

function Languages({ o }: { o: Overview }) {
  const [expanded, setExpanded] = useState(false);
  const langs = o.stats.languages;
  const visible = expanded ? langs : langs.slice(0, 5);
  const total = Math.max(1, langs.reduce((n, l) => n + l.loc, 0));
  // Keep small categories in the table, but combine their slivers in the bar.
  const major = langs.filter((l) => l.loc / total >= 0.03);
  const minor = langs.filter((l) => l.loc / total < 0.03);
  const minorLines = minor.reduce((sum, l) => sum + l.loc, 0);
  return (
    <Panel title="Languages" sub="by lines">
      <div className="m-3 flex h-2.5 gap-px overflow-hidden rounded-[2px]" role="img" aria-label="Lines by language">
        {major.map((l) => (
          <i key={l.lang} title={`${languageName(l.lang)}: ${fmt(l.loc)} lines`} className={cn("block", shade(langs.indexOf(l)))} style={{ flex: `${l.loc / total} 1 0` }} />
        ))}
        {minorLines > 0 && <i title={`Other languages: ${minor.map((l) => `${languageName(l.lang)} (${fmt(l.loc)} lines)`).join(", ")}`} className="block bg-mut" style={{ flex: `${minorLines / total} 1 0` }} />}
      </div>
      {minorLines > 0 && <p className="px-3 pb-2 text-[11px] text-mut">Languages under <span className="data-mono">3%</span> share are grouped in the bar; individual counts appear below.</p>}
      <table className={t.table}>
        <thead>
          <tr>
            <th className={t.th}>Language</th>
            <th className={cn(t.th, "text-right")}>Files</th>
            <th className={cn(t.th, "text-right")}>Lines</th>
            <th className={cn(t.th, "text-right")}>Share</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((l, i) => (
            <tr key={l.lang} className="group/row hover:bg-hov">
              <td className={t.td}>
                <span className="inline-flex items-center gap-1.5">
                  <i aria-hidden className={cn("inline-block size-[7px] flex-none rounded-full bg-acc", shade(i))} />
                  {languageName(l.lang)}
                </span>
              </td>
              <td className={cn(t.td, t.num)}>{fmt(l.files)}</td>
              <td className={cn(t.td, t.num)}>{fmt(l.loc)}</td>
              <td className={cn(t.td, t.num, "text-mut")}>{l.loc / total < 0.001 ? "<0.1" : ((l.loc / total) * 100).toFixed(1)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      {langs.length > 5 && <button type="button" className="w-full border-t border-line px-3 py-1.5 text-left text-[11.5px] text-mut hover:bg-hov" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer languages" : <>Show all <span className="data-mono">{langs.length}</span> languages</>}</button>}
    </Panel>
  );
}

function Confidence({ o }: { o: Overview }) {
  const c = o.stats.confidence;
  const rows: { label: string; note: string; n: number; warn?: boolean }[] = [
    { label: "1.00", note: "exact", n: c.certain },
    { label: "≥0.90", note: "import", n: c.high },
    { label: "≥0.50", note: "member", n: c.medium },
    { label: "<0.50", note: "by name", n: c.low, warn: true },
  ];
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <Panel title="Edge confidence" sub="resolved calls & imports" className="self-start">
      <table className={t.table}>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="group/row hover:bg-hov">
              <td className={cn(t.td, "w-[92px] font-mono text-[12px]")}>
                {r.label} <span className="text-dim">{r.note}</span>
              </td>
              <td className={t.td}>
                <Meter value={(r.n / max) * 100} warn={r.warn} />
              </td>
              <td className={cn(t.td, t.num)}>{fmt(r.n)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

function Fidelity({ o }: { o: Overview }) {
  const f = o.fidelity;
  const max = Math.max(1, ...f.levels.map((l) => l.tokens));
  return (
    <Panel
      title="Tokens per symbol by fidelity"
      sub={<>mean over <span className="data-mono">{fmt(f.sampled)}</span> of <span className="data-mono">{fmt(f.symbols)}</span> symbols · estimates (bytes ÷ <span className="data-mono">4</span>)</>}
      meta={<span className="font-mono text-ok">L1 is {f.l1SavingPct}% smaller than L3</span>}
    >
      <table className={t.table}>
        <thead>
          <tr>
            <th className={t.th}>Level</th>
            <th className={t.th}>Renders</th>
            <th className={cn(t.th, "w-[44%] max-[760px]:hidden")} />
            <th className={cn(t.th, "text-right")}>Tokens (est.)</th>
          </tr>
        </thead>
        <tbody>
          {f.levels.map((l) => (
            <tr key={l.level} className="group/row hover:bg-hov">
              <td className={cn(t.td, "font-mono text-[12px]")}>L{l.level}</td>
              <td className={cn(t.td, "text-mut")}>{l.renders}</td>
              <td className={cn(t.td, "max-[760px]:hidden")}>
                <Meter value={(l.tokens / max) * 100} />
              </td>
              <td className={cn(t.td, t.num)}>{fmt(l.tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

const SEVERITY_TONE = { error: "bad", warn: "warn", info: "info" } as const;

function Findings({ o }: { o: Overview }) {
  const { counts, top } = o.findings;
  return (
    <Panel title="Findings" sub="check --all: cycles, rules, dead exports" meta={<span className="font-mono"><Val>{counts.error}</Val> {counts.error === 1 ? "error" : "errors"} · <Val>{counts.warn}</Val> {counts.warn === 1 ? "warning" : "warnings"} · <Val>{counts.info}</Val> info</span>}>
      {top.length === 0 ? (
        <Empty>No cycles or rule violations.</Empty>
      ) : (
        <ul>
          {top.map((f, i) => (
            <li key={i} className="grid grid-cols-[12px_1fr] items-start gap-x-2 border-b border-line2 px-3 py-[7px] last:border-b-0">
              <Dot tone={SEVERITY_TONE[f.severity]} className="mt-[6px]" />
              <div className="min-w-0">
                <div className="flex h-[18px] items-center gap-2 leading-none">
                  <span className="font-mono text-[12px] text-tx">{f.rule}</span>
                  {f.handle && <HandlePill handle={f.handle} />}
                </div>
                <div className="truncate data-mono text-[11.5px] text-mut" title={f.message}>{f.handle ? f.message.replace(`${f.handle} `, "") : f.message}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Hotspots({ o }: { o: Overview }) {
  const rows = o.hotspots;
  const maxChurn = Math.max(1, ...rows.map((r) => r.churn90d));
  return (
    <Panel title="Hotspots" sub="churn × complexity × fan-in, 90 days" meta={<Link to="/hotspots" className="font-mono hover:text-tx">g h →</Link>}>
      {rows.length === 0 ? (
        <Empty>No files yet.</Empty>
      ) : (
        <table className={t.table}>
          <thead>
            <tr>
              <th className={t.th}>File</th>
              <th className={cn(t.th, "w-[26%] max-[760px]:hidden")}>Churn</th>
              <th className={cn(t.th, "text-right")}>Commits</th>
              <th className={cn(t.th, "text-right max-[760px]:hidden")}>Fan-in</th>
              <th className={cn(t.th, "text-right")}>Score</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.path} className="group/row hover:bg-hov">
                <td className={cn(t.td, "w-full max-w-0 overflow-hidden text-ellipsis")}>
                  <FileLink path={r.path} />
                </td>
                <td className={cn(t.td, "max-[760px]:hidden")}>
                  <Meter value={(r.churn90d / maxChurn) * 100} />
                </td>
                <td className={cn(t.td, t.num)}>{r.commits}</td>
                <td className={cn(t.td, t.num, "max-[760px]:hidden")}>{r.fanIn}</td>
                <td className={cn(t.td, t.num)}>{r.score.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

type FeedFilter = "all" | "edits" | "added" | "removed" | "signature";
const FILTERS: { id: FeedFilter; label: string; match: (e: FeedEvent) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "edits", label: "Edits", match: (e) => e.changed > 0 },
  { id: "signature", label: "Signature", match: (e) => e.signature > 0 },
  { id: "added", label: "Added", match: (e) => e.added > 0 },
  { id: "removed", label: "Removed", match: (e) => e.removed > 0 },
];
const FEED_ROWS = 40;

function IndexedRow({ e, fresh }: { e: FeedEvent; fresh: boolean }) {
  const i = e.indexed!;
  return (
    <li className={cn("grid grid-cols-[52px_12px_1fr] items-start gap-x-2 border-b border-line2 px-3.5 py-[7px] hover:bg-hov max-[760px]:grid-cols-[44px_12px_1fr] max-[760px]:px-3", fresh && "tint-new")}>
      <span className="pt-px font-mono text-[11px] text-dim">{clock(e.ts)}</span>
      <Dot tone="acc" className="mt-[5px]" />
      <span className="min-w-0 font-mono text-[12px] text-tx">
        indexed {fmt(i.files)} files · {fmt(i.symbols)} symbols
        <span className="ml-2 text-[10.5px] text-dim">e{e.epoch}</span>
      </span>
    </li>
  );
}

function FeedRow({ e, fresh }: { e: FeedEvent; fresh: boolean }) {
  if (e.indexed) return <IndexedRow e={e} fresh={fresh} />;
  const tone: Tone = e.signature > 0 ? "warn" : e.removed > 0 && e.added === 0 && e.changed === 0 ? "info" : "ok";
  return (
    <li className={cn("grid grid-cols-[52px_12px_1fr_auto] items-start gap-x-2 border-b border-line2 px-3.5 py-[7px] hover:bg-hov max-[760px]:grid-cols-[44px_12px_1fr] max-[760px]:px-3", fresh && "tint-new")}>
      <span className="pt-px font-mono text-[11px] text-dim">{clock(e.ts)}</span>
      <Dot tone={tone} className="mt-[5px]" />
      <span className="min-w-0"><FileLink path={e.path} /></span>
      <span className="whitespace-nowrap font-mono text-[11px] max-[760px]:col-start-3">
        {e.added > 0 && <span className="text-ok">+{e.added} </span>}
        {e.changed > 0 && <span className="text-warn">~{e.changed} </span>}
        {e.removed > 0 && <span className="text-bad">−{e.removed}</span>}
      </span>
      <div className="col-[3/5] mt-px flex flex-wrap gap-x-2 text-[11.5px] text-mut max-[760px]:col-start-3">
        <span className="font-mono text-[10.5px] text-dim">e{e.epoch}</span>
        {e.signature > 0 && <b className="font-medium text-warn">signature changed</b>}
        {e.symbols.slice(0, 2).map((s) => (
          <span key={s.handle} className="inline-flex items-center gap-1">
            <HandlePill handle={s.handle} />
            <span className="max-w-[140px] truncate font-mono text-[11px]">{s.qualname}</span>
          </span>
        ))}
        {e.symbols.length > 2 && <span className="text-dim">+{e.symbols.length - 2} more</span>}
      </div>
    </li>
  );
}

function ChangeFeed({ o }: { o: Overview }) {
  const [filter, setFilter] = useState<FeedFilter>("all");
  const live = useLive();
  const feed = useQuery({ queryKey: ["feed"], queryFn: () => api.feed() });
  const events = feed.data?.events ?? [];
  const shown = events.filter(FILTERS.find((f) => f.id === filter)!.match);
  const newest = events[0]?.epoch ?? 0;
  const l = o.ledger;
  return (
    <section aria-label="Change feed" className="sticky top-11 flex h-[calc(100vh-44px)] flex-col border-l border-line bg-panel max-[1240px]:static max-[1240px]:h-auto max-[1240px]:border-l-0 max-[1240px]:border-t">
      <div className="flex h-11 items-center gap-2 border-b border-line px-3.5 text-[12.5px] font-semibold">
        <Dot tone={live.connected ? "ok" : "warn"} live={live.connected} />
        Change feed
        <span className="ml-auto flex items-center gap-2 text-[11.5px] font-normal text-mut">
          <span className="font-mono">e{live.epoch ?? o.stats.epoch}</span>
          <Kbd>f</Kbd>
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5 border-b border-line px-3.5 py-2 text-[11.5px]" role="group" aria-label="Filter changes">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
            className={cn("rounded-[10px] border border-line px-2 py-px text-mut", filter === f.id && "border-transparent bg-accbg text-acc")}
          >
            {f.label}{events.length > 0 && <span className="data-mono"> {events.filter(f.match).length}</span>}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-[1fr_auto] gap-x-2.5 gap-y-0.5 border-b border-line bg-bg px-3.5 py-[9px] text-[11.5px] text-mut">
        <span>Ledger · unchanged bodies skipped</span>
        <span className="text-right">bodies not re-sent</span>
        <b className="font-mono text-[12px] font-medium text-tx">{fmt(l.refs)} references · {bytes(l.bytes)}</b>
        <b className="text-right font-mono text-[12px] font-medium text-tx">≈ {compact(l.tokens)} tok saved (est.)</b>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {feed.isError ? (
          <ErrorNote error={feed.error} />
        ) : shown.length === 0 ? (
          feed.isPending ? (
            <Empty>Loading…</Empty>
          ) : (
            <div className="px-3.5 py-4 text-[11.5px] leading-[1.5] text-mut">
              <p className="text-[12px] font-medium text-tx">Nothing has changed since the index was built.</p>
              <p className="mt-1">The watcher is running. Save a file in this repository and one row per changed file lands here, with its added, changed and removed symbols and their handles.</p>
              <p className="mt-3 text-[10.5px] font-medium uppercase tracking-[0.06em] text-dim">What a row shows</p>
              <ul className="mt-1.5 space-y-1 font-mono text-[11px]">
                <li><span className="text-ok">+n</span> symbols added</li>
                <li><span className="text-warn">~n</span> symbols changed, <span className="text-warn">signature changed</span> when callers may break</li>
                <li><span className="text-bad">−n</span> symbols removed</li>
              </ul>
            </div>
          )
        ) : (
          <ul>
            {shown.slice(0, FEED_ROWS).map((e) => (
              <FeedRow key={`${e.epoch}:${e.path}`} e={e} fresh={e.epoch === newest} />
            ))}
          </ul>
        )}
      </div>
      <div className="flex justify-between border-t border-line px-3.5 py-2 text-[11.5px] text-dim">
        <span>
          {Math.min(FEED_ROWS, shown.length)} of {shown.length} loaded · scroll for more · SSE
        </span>
        <span className="font-mono">{live.connected ? "live" : "offline"}</span>
      </div>
    </section>
  );
}

export function OverviewPage() {
  const q = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  if (q.isError) return <ErrorNote error={q.error} />;
  if (!q.data) return <Empty>Loading the graph…</Empty>;
  const o = q.data;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_452px] max-[1240px]:grid-cols-1">
      <main className="flex min-w-0 flex-col gap-3.5 px-5 pb-8 pt-4 max-[760px]:p-3">
        <Stats o={o} />
        <Activity o={o} />
        <div className="grid grid-cols-2 gap-3.5 max-[760px]:grid-cols-1">
          <Languages o={o} />
          <Confidence o={o} />
        </div>
        <Fidelity o={o} />
        <Findings o={o} />
        <Hotspots o={o} />
      </main>
      <ChangeFeed o={o} />
    </div>
  );
}
