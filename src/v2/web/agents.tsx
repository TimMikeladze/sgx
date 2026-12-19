/** Agents (docs/v2/ui.md): the session list, one session in detail, which hosts are wired, and the console that returns what a hook or tool gives an agent. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { areaOf } from "../area-key.ts";
import { api, type FullSession, type ToolName } from "./api.ts";
import { SessionItem, testedAfterEdits } from "./shared.tsx";
import { AgentText, agentName, ago, Block, Button, cn, CopyButton, Failed, field, go, href, LiveDot, Loading, Markdown, Mono, NoteKind, oneLine, plural, Toggle, type Route } from "./ui.tsx";

export function AgentsPage({ route }: { route: Route }) {
  const q = useQuery({ queryKey: ["sessions"], queryFn: api.sessions });
  const [agent, setAgent] = useState("all");
  const [state, setState] = useState<"all" | "working" | "untested" | "edited">("all");
  const [area, setArea] = useState("");
  const [text, setText] = useState("");
  const rows = q.data ?? [];
  const areas = useMemo(() => [...new Set(rows.flatMap((s) => s.edited.map((e) => areaOf(e.path))))].sort(), [rows]);
  const agents = [...new Set(rows.map((s) => s.agent))];
  const shown = rows
    .filter(
      (s) =>
        (agent === "all" || s.agent === agent) &&
        (state === "all" || (state === "working" ? s.state === "working" : state === "edited" ? s.edited.length > 0 : testedAfterEdits(s) === false)) &&
        (!area || s.edited.some((e) => areaOf(e.path) === area)) &&
        (!text.trim() || s.intent.toLowerCase().includes(text.trim().toLowerCase())),
    )
    .sort((a, b) => Number(b.state === "working") - Number(a.state === "working"));
  const working = rows.filter((s) => s.state === "working").length;
  return (
    <div className="grid h-full min-h-0 grid-cols-[340px_minmax(0,1fr)] max-[1000px]:block max-[1000px]:overflow-y-auto">
      <aside className={cn("flex min-h-0 flex-col border-r border-line bg-bg max-[1000px]:border-r-0 max-[1000px]:border-b", route.id && "max-[1000px]:hidden")}>
        <div className="flex-none border-b border-line px-4 py-3">
          <h1 className="text-[14px] font-semibold">Agents</h1>
          <p className="mt-1 text-[12.5px] text-mut">
            {plural(rows.length, "session")} read from the transcripts Claude Code and Codex write for this repository{working ? `, ${working} working now` : ""}.
          </p>
          <a href={href.session()} aria-current={!route.id ? "page" : undefined} className={cn("mt-3 block rounded-md border border-line px-3 py-2 hover:bg-raise", !route.id ? "bg-raise" : "bg-pane")}>
            <span className="block text-[13px] font-medium text-tx">What sgx gives agents</span>
            <span className="block text-[12px] text-mut">Host setup, file suggestions and hook output</span>
          </a>
          <div className="mt-3 flex flex-col gap-2">
            <Toggle label="Agent" value={agent} options={[{ id: "all", label: "All agents" }, ...agents.map((a) => ({ id: a, label: agentName(a) }))]} onChange={setAgent} />
            <Toggle
              label="State"
              value={state}
              options={[
                { id: "all", label: "All" },
                { id: "working", label: "Working" },
                { id: "edited", label: "Edited files" },
                { id: "untested", label: "Untested" },
              ]}
              onChange={setState}
            />
            <div className="flex gap-2">
              <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Area" className="h-[28px] min-w-0 flex-none rounded-md border border-line bg-pane px-1.5 text-[12.5px] text-tx">
                <option value="">Any area</option>
                {areas.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by what was asked" aria-label="Filter by what was asked" className="h-[28px] min-w-0 flex-1 rounded-md border border-line bg-pane px-2 text-[12.5px] outline-none placeholder:text-dim focus:border-mut" />
            </div>
          </div>
        </div>
        <ul className="scroll-thin min-h-0 flex-1 divide-y divide-line2 overflow-y-auto max-[1000px]:overflow-visible">
          {q.isPending && <li className="px-4 py-3 text-[12.5px] text-mut">Reading agent transcripts…</li>}
          {!q.isPending && rows.length === 0 && <li className="px-4 py-3 text-[12.5px] text-mut">No session found. sgx reads Claude Code sessions from ~/.claude/projects and Codex sessions from ~/.codex/sessions whose working directory is this repository.</li>}
          {rows.length > 0 && shown.length === 0 && <li className="px-4 py-3 text-[12.5px] text-mut">No session matches the filters.</li>}
          {shown.map((s) => (
            <li key={s.id}>
              <SessionItem s={s} selected={route.id === s.id} />
            </li>
          ))}
        </ul>
      </aside>
      <main className="scroll-thin min-h-0 overflow-y-auto bg-pane max-[1000px]:overflow-visible">{route.id ? <Session key={route.id} id={route.id} /> : <Tooling />}</main>
    </div>
  );
}

// -- what sgx gives agents

interface Mode {
  id: ToolName;
  label: string;
  /** When an agent receives this text. */
  when: string;
  input?: string;
  example?: string;
}

const HOOKS: Mode[] = [
  { id: "start", label: "Session start", when: "Added once when a session starts: other agents working here, decisions made in the last week, open questions, and the note hint. Empty in a repository with no notes and no other agent." },
  { id: "prompt", label: "A prompt", when: "Added when a person sends a prompt: up to two notes the prompt is about, and an earlier session that was asked nearly the same thing.", input: "The prompt", example: "add a retry when the relay is unreachable" },
  { id: "open", label: "Opening a file", when: "Added before an agent reads or edits a file: up to three notes anchored to it. In a session each note is shown once; here every note is listed.", input: "A file path", example: "path" },
];
const TOOLS: Mode[] = [
  { id: "ask", label: "ask", when: "The agent calls sgx ask, or the MCP tool: notes first, then areas, code, history and earlier sessions.", input: "A question", example: "how does a request get authenticated" },
  { id: "brief", label: "brief", when: "The agent calls sgx brief before changing files: notes, owners, callers outside the file, tests that reach it, recent sessions.", input: "One or more paths", example: "path" },
  { id: "graph", label: "graph", when: "The agent calls sgx graph: everything connected to one file, symbol, commit, person, note or session.", input: "A path, path#symbol, sha, area, note slug or words", example: "path" },
  { id: "trace", label: "trace", when: "Follow calls, jobs and events. Check inferred links at their source lines.", input: "Question or symbol", example: "path" },
  { id: "impact", label: "impact", when: "Find code that depends on a field, symbol or file.", input: "Field, symbol or file", example: "path" },
  { id: "review", label: "review", when: "The agent calls sgx review before it says it is done: the current change against its base.", input: "A base ref (optional)" },
];

/** A path that exists here, for the examples: a file with a note on it when there is one. */
function useExamplePath(): string {
  const tree = useQuery({ queryKey: ["tree"], queryFn: api.tree });
  const files = (tree.data ?? []).filter((f) => !f.test && f.lang);
  return (files.find((f) => f.notes > 0) ?? files[0])?.path ?? "src/index.ts";
}

function Console() {
  const path = useExamplePath();
  const [mode, setMode] = useState<Mode>(HOOKS[0]!);
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<{ id: ToolName; input: string }>({ id: "start", input: "" });
  const run = useQuery({ queryKey: ["tool", asked.id, asked.input], queryFn: () => api.tool(asked.id, asked.input), retry: false, staleTime: 30_000 });
  const pick = (m: Mode) => {
    setMode(m);
    setText("");
    if (!m.input || m.id === "review") setAsked({ id: m.id, input: "" });
  };
  const current = asked.id === mode.id;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-mut">Hooks</span>
          <Toggle label="Hook" value={mode.id} options={HOOKS.map((m) => ({ id: m.id, label: m.label }))} onChange={(id) => pick(HOOKS.find((m) => m.id === id)!)} />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-mut">Tools</span>
          <Toggle label="Tool" value={mode.id} options={TOOLS.map((m) => ({ id: m.id, label: m.label }))} onChange={(id) => pick(TOOLS.find((m) => m.id === id)!)} />
        </div>
      </div>
      <p className="mt-2 max-w-[78ch] text-[12.5px] text-mut">{mode.when}</p>
      {mode.input && (
        <form
          className="mt-2 flex max-w-[720px] gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setAsked({ id: mode.id, input: text.trim() });
          }}
        >
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={mode.example ? `${mode.input}, such as ${mode.example === "path" ? path : mode.example}` : mode.input} aria-label={mode.input} className={cn(field, "h-[30px] py-0", mode.id !== "ask" && mode.id !== "prompt" && "font-mono text-[12px]")} />
          <Button type="submit" tone="primary" disabled={mode.id !== "review" && !text.trim()}>
            Run
          </Button>
        </form>
      )}
      <div className="mt-3 max-w-[900px]">
        {!current ? (
          <p className="text-[12.5px] text-mut">Run it to see the text.</p>
        ) : run.isFetching ? (
          <p className="text-[12.5px] text-mut">Running {mode.label}…</p>
        ) : run.error ? (
          <p className="text-[12.5px] text-bad">{run.error.message}</p>
        ) : (
          <AgentText text={run.data?.text ?? ""} empty="Nothing. sgx adds no text here, so this costs the agent no tokens." />
        )}
      </div>
    </div>
  );
}

function Retrieval() {
  const q = useQuery({ queryKey: ["metrics"], queryFn: api.metrics, refetchInterval: 30_000 });
  const m = q.data;
  return (
    <Block title="File suggestions" aside={<Mono>sgx metrics</Mono>}>
      {q.isPending && <p className="text-[12.5px] text-mut">Reading local lookups…</p>}
      {q.error && <p className="text-[12.5px] text-bad">{q.error.message}</p>}
      {m && (
        <div className="space-y-2 text-[12.5px] text-mut">
          {m.lookups === 0 ? (
            <p>No prompt lookups recorded here. Send a prompt in a session with sgx hooks enabled.</p>
          ) : (
            <>
              <dl className="grid grid-cols-4 gap-3 rounded-md border border-line bg-bg px-3 py-2.5 max-[1120px]:grid-cols-2">
                {[
                  ["Prompt lookups", m.lookups],
                  ["Attempted edit targets suggested", m.edited ? `${m.hits} / ${m.edited}` : "No attempts"],
                  ["Prompts with a match", m.tasksWithEdits ? `${m.tasksWithHits} / ${m.tasksWithEdits}` : "No attempts"],
                  ["Median to first edit attempt", m.medianFirstEditMs === null ? "No attempts" : `${Math.round(m.medianFirstEditMs / 1000)}s`],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd className="mt-0.5 text-[15px] font-medium tabular-nums text-tx">{value}</dd>
                  </div>
                ))}
              </dl>
              <p>
                Of {m.lookups} lookups, {m.repeated} repeated a search and {m.empty} suggested no files.
                Each prompt counts once if an agent tried to edit a suggested file within 30 minutes, before the next prompt. Only prompts with edit attempts enter the match rate.
              </p>
              <p>
                sgx sent {m.matchedChars.toLocaleString()} characters for prompts with a match, {m.missedChars.toLocaleString()} for prompts with only misses and {m.unassessedChars.toLocaleString()} for prompts without edit attempts.
                These counts measure file overlap. They can’t establish answer correctness.
              </p>
              {m.mostMissed.length > 0 && (
                <details>
                  <summary className="cursor-pointer hover:text-tx">Missed {plural(m.misses, "edit target")}</summary>
                  <ul className="mt-1 space-y-1">
                    {m.mostMissed.map(({ path, count }) => (
                      <li key={path} className="flex gap-2">
                        <a className="truncate font-mono text-tx hover:underline" href={href.file(path)}>{path}</a>
                        <span>{count}×</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
          <p>You rated {m.helpful} files helpful and {m.irrelevant} irrelevant. Rate a search with <Mono>sgx feedback helpful &lt;path&gt; "&lt;query&gt;"</Mono> or replace <Mono>helpful</Mono> with <Mono>irrelevant</Mono>.</p>
        </div>
      )}
    </Block>
  );
}

function LocalDrafts() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ["learning"], queryFn: api.learning });
  const mutation = useMutation({
    mutationFn: ({ action, slug }: { action: "scan" | "promote" | "dismiss"; slug?: string }) => api.learn(action, slug),
    onSuccess: report => {
      client.setQueryData(["learning"], report);
      if (report.promoted) void client.invalidateQueries({ queryKey: ["notes"] });
    },
  });
  return (
    <Block title="Local drafts" aside={<Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: "scan" })}>Scan sessions</Button>}>
      <p className="text-[12.5px] text-mut">Scan finished sessions offline. Review each draft before adding a proposed note to the repository.</p>
      {(list.error || mutation.error) && <p className="text-bad">{(list.error || mutation.error)?.message}</p>}
      {mutation.data && <p role="status" className="mt-2 text-[12.5px]">{mutation.data.promoted ? "Proposed " + mutation.data.promoted.file : mutation.data.dismissed ? "Draft dismissed" : plural(mutation.data.added, "new draft", "new drafts")}</p>}
      {list.data && !!(list.data.drafts.length + list.data.findings.length) && (
        <details className="mt-2 text-[12.5px]">
          <summary className="cursor-pointer">{plural(list.data.drafts.length, "draft", "drafts")} · {plural(list.data.findings.length, "possible issue", "possible issues")}</summary>
          {list.data.drafts.map(n => (
            <div key={n.slug} className="mt-2 space-y-1.5 break-words rounded-md border border-line p-3">
              <p className="font-medium">{n.title}</p>
              <p className="whitespace-pre-wrap text-mut">{n.body}</p>
              <p className="font-mono text-[11px] text-mut">{n.anchors.map(a => a.path).join(", ")} · {n.slug}</p>
              <div className="flex gap-2">
                <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: "promote", slug: n.slug })}>Propose note</Button>
                <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: "dismiss", slug: n.slug })}>Dismiss</Button>
              </div>
            </div>
          ))}
          {list.data.findings.map((f, i) => <p key={i} className="mt-2 break-words text-mut">{f.kind} · {f.notes.join(", ")} · {f.reason}</p>)}
        </details>
      )}
    </Block>
  );
}

function Tooling() {
  const setup = useQuery({ queryKey: ["wiring"], queryFn: api.wiring });
  const opencode = setup.data?.find(h => h.host === "opencode");
  const status = useQuery({ queryKey: ["doctor"], queryFn: api.doctor, refetchInterval: 30_000 });
  const path = useExamplePath();
  return (
    <div className="flex flex-col gap-6 px-5 py-4 max-[760px]:px-4">
      <header className="max-w-[72ch]">
        <h1 className="text-[14px] font-semibold leading-[1.3]">What sgx gives agents</h1>
        <p className="mt-2 text-[14px] leading-[1.5] text-tx">
          Hooks add relevant code and notes to prompts. When an agent opens a file, it sees notes anchored to that file. Run a hook or tool below to preview its output.
        </p>
      </header>

      <Block title="Hosts" aside={<Mono>sgx doctor</Mono>}>
        {status.isPending && <p className="text-[12.5px] text-mut">Checking the hook and MCP configuration…</p>}
        {status.error && <p className="text-[12.5px] text-bad">{status.error.message}</p>}
        {status.data && (
          <div className="space-y-2 text-[12.5px]">
            <p className="text-tx">{status.data.enabled ? "Enabled" : "Disabled"} for this checkout · Index {status.data.index.status} · Model {status.data.model.status}</p>
            {status.data.hosts.map(h => (
              <div key={h.client} className="rounded-md border border-line px-3 py-2">
                <p className="font-medium">{h.client === "claude" ? "Claude Code" : "Codex"}</p>
                <p className="text-mut">MCP {[h.global.mcp && "global", h.project.mcp && "project"].filter(Boolean).join(" + ") || "missing"} · {h.missing.length ? "Missing " + h.missing.join(", ") : "All three hooks configured"}</p>
                <p className="text-mut">Tools offered by sgx mcp · {h.tools.join(", ") || "none"}</p>
              </div>
            ))}
            {opencode && <p className="text-mut">opencode · {opencode.wired ? "Project configured" : "Check project setup with sgx init --opencode --dry-run"}</p>}
            {status.data.runtime.older.length > 0 && <p className="text-warn">Older MCP processes · {status.data.runtime.older.join(", ")}</p>}
            {status.data.recommendations.map(t => <p key={t} className="text-mut">{t}</p>)}
          </div>
        )}
      </Block>

      <LocalDrafts />
      <Retrieval />

      <Block title="What an agent receives">
        <Console />
      </Block>

      <Block title="Recording what it learned">
        <p className="max-w-[78ch] text-[12.5px] text-mut">An agent writes a note from the shell or the MCP tool. It is saved as proposed in .sgx/notes and waits in Memory for a person to accept it.</p>
        <pre className="scroll-thin mt-2 max-w-[900px] overflow-x-auto rounded-md border border-line bg-bg px-3 py-2.5 font-mono text-[12px] leading-[1.5] text-tx">{`sgx note gotcha "<what surprised you>" --on ${path}#<symbol> --body "<why, and what to do about it>"\nsgx note question "<what a person has to decide>" --on ${path}`}</pre>
      </Block>
    </div>
  );
}

// -- one session

type Ev = FullSession["events"][number];

/** Events grouped under the prompt that started them: one turn of the conversation per group. */
function turns(events: Ev[]): { prompt?: Ev; items: Ev[] }[] {
  const out: { prompt?: Ev; items: Ev[] }[] = [];
  for (const e of events) {
    if (e.kind === "prompt" || !out.length) out.push(e.kind === "prompt" ? { prompt: e, items: [] } : { items: [e] });
    else out[out.length - 1]!.items.push(e);
  }
  return out;
}

function Step({ e }: { e: Ev }) {
  if (e.kind === "edit")
    return (
      <li className="flex items-baseline gap-2">
        <span className="w-[60px] flex-none text-[12px] text-mut">edited</span>
        <a href={href.file(e.path ?? "")} className="truncate font-mono text-[12px] text-tx hover:underline">
          {e.path}
        </a>
      </li>
    );
  if (e.kind === "command") {
    const test = /\b(test|vitest|jest|pytest)\b/.test(e.text);
    return (
      <li className="flex items-baseline gap-2">
        <span className={cn("w-[60px] flex-none text-[12px]", e.ok === false ? "text-bad" : test ? "text-agent" : "text-mut")}>{e.ok === false ? "failed" : test ? "tested" : "ran"}</span>
        <Mono className={cn("truncate", test || /\bsgx\b/.test(e.text) ? "text-tx" : "text-mut")}>{e.text}</Mono>
      </li>
    );
  }
  if (e.kind === "subagent")
    return (
      <li className="flex items-baseline gap-2">
        <span className="w-[60px] flex-none text-[12px] text-mut">subagent</span>
        <span className="truncate text-[12.5px] text-tx">{e.text}</span>
      </li>
    );
  return null;
}

/** Many edits and commands in a row collapse to a count; the steps are one click away. */
function Turn({ t }: { t: { prompt?: Ev; items: Ev[] } }) {
  const items = t.items.filter((i) => i.kind !== "message");
  const edits = items.filter((i) => i.kind === "edit").length;
  const commands = items.filter((i) => i.kind === "command").length;
  const failed = items.filter((i) => i.kind === "command" && i.ok === false).length;
  return (
    <li className="border-b border-line2 py-3 last:border-b-0">
      {t.prompt && <p className="max-w-[78ch] whitespace-pre-wrap text-[13px] leading-[1.5] text-tx">{t.prompt.text}</p>}
      <p className="mt-1 text-[12px] text-mut">
        {[edits ? plural(edits, "edit") : "", commands ? plural(commands, "command") : "", failed ? `${failed} failed` : ""].filter(Boolean).join(", ") || "No tool calls recorded"}
        {t.prompt ? `, ${ago(t.prompt.ts)}` : ""}
      </p>
      {items.length > 0 && (
        <details className="mt-1.5" open={items.length <= 8}>
          <summary className="cursor-pointer text-[12px] text-mut hover:text-tx">{items.length <= 8 ? "Steps" : `Show all ${items.length} steps`}</summary>
          <ul className="mt-1.5 flex flex-col gap-0.5">
            {items.map((e, i) => (
              <Step key={i} e={e} />
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/** Drafting is a model call, so it is a button a person presses, and what it writes is only proposed. */
function DraftNotes({ id, notes }: { id: string; notes: { slug: string; title: string; kind: string }[] }) {
  const qc = useQueryClient();
  const run = useMutation({ mutationFn: () => api.distill(id), onSuccess: () => void qc.invalidateQueries() });
  return (
    <div className="rounded-md border border-line px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button tone="primary" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Drafting…" : "Draft notes from this session"}
        </Button>
        <span className="min-w-[240px] flex-1 text-[12.5px] text-mut">Sends the session's prompts, edits, failed commands and last message to Claude through the claude CLI. Up to three notes come back as proposals for you to accept or reject.</span>
      </div>
      {run.error && <p className="mt-2 text-[12.5px] text-bad">{run.error.message}</p>}
      {run.data && (
        <div className="mt-3 text-[13px]">
          {run.data.written.length === 0 ? (
            <p className="text-mut">{run.data.model} found nothing worth a note.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {run.data.written.map((n) => (
                <li key={n.slug}>
                  <a href={href.note(n.slug)} className="text-tx underline underline-offset-2">
                    {n.kind}: {n.title}
                  </a>
                </li>
              ))}
            </ul>
          )}
          {run.data.rejected.length > 0 && <p className="mt-2 text-[12px] text-dim">Skipped: {run.data.rejected.join("; ")}</p>}
        </div>
      )}
      {!run.data && notes.length > 0 && <p className="mt-2 text-[12.5px] text-mut">Already from this session: {notes.map((n) => n.title).join("; ")}</p>}
    </div>
  );
}

function Session({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["session", id], queryFn: () => api.session(id) });
  if (q.isPending) return <Loading>Reading the transcript…</Loading>;
  if (q.error) return <Failed>{q.error.message}</Failed>;
  const { session: s, areas, testedAfter, shown } = q.data;
  const tests = s.commands.filter((c) => c.kind === "test");
  const sgx = s.commands.filter((c) => /(^|\s|\/)sgx\s/.test(c.cmd));
  return (
    <div className="flex flex-col gap-5 px-5 py-4 max-[760px]:px-4">
      <header>
        <a href={href.session()} className="mb-3 hidden text-[12.5px] text-mut underline underline-offset-2 max-[1000px]:inline-block">
          All sessions
        </a>
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-mut">
          <LiveDot live={s.state === "working"} />
          <span className="font-medium text-tx">{agentName(s.agent)}</span>
          {s.branch && <Mono>{s.branch}</Mono>}
          {s.worktree && <Mono>{s.worktree}</Mono>}
          <span>
            {s.state === "working" ? "working now" : `ended ${ago(s.ended)}`}, started {ago(s.started)}
          </span>
          <span className="ml-auto flex gap-2">
            <CopyButton label="Copy handoff" get={() => api.handoff(s.id)} />
            <Button onClick={() => go(href.thing(`session:${s.id}`))}>Connections</Button>
          </span>
        </div>
        <h1 className="mt-3 max-w-[72ch] text-[14px] font-medium leading-[1.45] text-tx">{oneLine(s.intent).slice(0, 260) || "No prompt recorded"}</h1>
        <p className="mt-2 text-[13px] text-mut">
          {plural(s.prompts, "prompt")}, {plural(s.edited.length, "file")} edited{areas.length ? " in " : ""}
          {areas.map((a, i) => (
            <span key={a}>
              {i > 0 && ", "}
              <a href={href.area(a)} className="font-mono text-[12px] text-tx hover:underline">
                {a}
              </a>
            </span>
          ))}
          , {plural(s.commands.length, "command")}, {plural(s.subagents, "subagent")}. {s.edited.length ? testedAfter ? <span className="text-agent">A test run passed after the last edit.</span> : <span className="text-warn">No passing test run after the last edit.</span> : null}
        </p>
      </header>

      {s.state === "ended" && (s.edited.length > 0 || s.outcome) && <DraftNotes id={s.id} notes={q.data.notes} />}

      {s.outcome && (
        <Block title="How it ended">
          <Markdown text={s.outcome.slice(0, 1800)} className="small" />
        </Block>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)_300px] gap-6 max-[1250px]:grid-cols-1">
        <Block title="What it did">
          <ul className="border-t border-line2">
            {turns(s.events).map((t, i) => (
              <Turn key={i} t={t} />
            ))}
          </ul>
        </Block>
        <div className="flex min-w-0 flex-col gap-4">
          <Block title="Notes sgx showed it">
            {shown.length === 0 ? (
              <p className="text-[12.5px] text-mut">None on record. sgx keeps this for two days, and only for sessions that ran with its hooks.</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {shown.map((n) => (
                  <li key={n.slug}>
                    <a href={href.note(n.slug)} className="block hover:underline">
                      <NoteKind kind={n.kind} /> <span className=" text-[13px] text-tx">{n.title}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          <Block title="Files it edited">
            {s.edited.length === 0 ? (
              <p className="text-[12.5px] text-mut">No edits through the edit tools. Shell edits (sed, heredocs) aren't recorded.</p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {s.edited.slice(0, 30).map((e) => (
                  <li key={e.path} className="flex items-baseline gap-2">
                    <a href={href.file(e.path)} className="truncate font-mono text-[12px] text-tx hover:underline">
                      {e.path}
                    </a>
                    <span className="ml-auto flex-none text-[11.5px] tabular-nums text-dim">{e.count}×</span>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          {s.read.length > 0 && (
            <Block title="Files it read most">
              <ul className="flex flex-col gap-0.5">
                {s.read.slice(0, 12).map((e) => (
                  <li key={e.path} className="flex items-baseline gap-2">
                    <a href={href.file(e.path)} className="truncate font-mono text-[12px] text-mut hover:text-tx hover:underline">
                      {e.path}
                    </a>
                    <span className="ml-auto flex-none text-[11.5px] tabular-nums text-dim">{e.count}×</span>
                  </li>
                ))}
              </ul>
            </Block>
          )}
          <Block title="Tests it ran">
            {tests.length === 0 ? (
              <p className="text-[12.5px] text-mut">None.</p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {tests.slice(-12).map((c, i) => (
                  <li key={i} className="flex items-baseline gap-2">
                    <span className={cn("flex-none text-[12px]", c.ok ? "text-agent" : "text-bad")}>{c.ok ? "passed" : "failed"}</span>
                    <Mono className="truncate text-mut">{c.cmd}</Mono>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          {sgx.length > 0 && (
            <Block title="sgx commands it ran">
              <ul className="flex flex-col gap-0.5">
                {sgx.slice(-12).map((c, i) => (
                  <li key={i}>
                    <Mono className="block truncate text-mut">{c.cmd}</Mono>
                  </li>
                ))}
              </ul>
            </Block>
          )}
        </div>
      </div>
    </div>
  );
}
