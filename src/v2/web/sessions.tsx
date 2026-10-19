import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { areaOf } from "../area-key.ts";
import { api, type SessionRow } from "./api.ts";
import { SessionCard } from "./now.tsx";
import { Empty, Toggle } from "./ui.tsx";

const CODE = /\.(ts|tsx|js|jsx|mjs|py|go|rs|java|cs|php|rb|lua)$/;

/** Did a test pass after the session's last code edit: the question a reviewer asks first. */
const tested = (s: SessionRow): boolean | null => {
  const code = s.edited.filter((e) => CODE.test(e.path));
  if (!code.length) return null;
  const last = Math.max(...code.map((e) => e.ts));
  return s.commands.some((c) => c.kind === "test" && c.ok && c.ts >= last);
};

export function SessionsPage() {
  const q = useQuery({ queryKey: ["sessions"], queryFn: api.sessions });
  const [agent, setAgent] = useState("all");
  const [state, setState] = useState<"all" | "working" | "untested" | "edited">("all");
  const [area, setArea] = useState("");
  const [text, setText] = useState("");
  const rows = q.data ?? [];
  const areas = useMemo(() => [...new Set(rows.flatMap((s) => s.edited.map((e) => areaOf(e.path))))].sort(), [rows]);
  const agents = [...new Set(rows.map((s) => s.agent))];
  const shown = rows.filter(
    (s) =>
      (agent === "all" || s.agent === agent) &&
      (state === "all" || (state === "working" ? s.state === "working" : state === "edited" ? s.edited.length > 0 : tested(s) === false)) &&
      (!area || s.edited.some((e) => areaOf(e.path) === area)) &&
      (!text.trim() || s.intent.toLowerCase().includes(text.trim().toLowerCase())),
  );
  if (q.isPending) return <p className="p-6 text-mut">Reading agent transcripts…</p>;
  return (
    <div className="mx-auto flex max-w-[1000px] flex-col gap-4 px-6 py-6 max-[760px]:px-4">
      <div>
        <h1 className="text-[15px] font-semibold">Agent sessions</h1>
        <p className="mt-1 text-[12.5px] text-mut">Every Claude Code and Codex session sgx found for this repository, newest first, read from the agents' own transcripts.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Toggle label="Agent" value={agent} options={[{ id: "all", label: "All agents" }, ...agents.map((a) => ({ id: a, label: a === "claude" ? "Claude Code" : a === "codex" ? "Codex" : a }))]} onChange={setAgent} />
        <Toggle label="State" value={state} options={[{ id: "all", label: "All" }, { id: "working", label: "Working now" }, { id: "edited", label: "Edited files" }, { id: "untested", label: "No passing test after edits" }]} onChange={setState} />
        <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Area" className="h-[30px] rounded-md border border-line bg-panel px-2 text-[12.5px] text-tx">
          <option value="">Any area</option>
          {areas.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by what was asked" aria-label="Filter by intent" className="h-[30px] min-w-[220px] flex-1 rounded-md border border-line bg-panel px-2.5 text-[12.5px] outline-none focus:border-acc" />
      </div>
      <p className="text-[12px] text-dim">
        {shown.length} of {rows.length}
      </p>
      {rows.length === 0 ? (
        <Empty title="No agent sessions found for this repository">sgx reads Claude Code sessions from ~/.claude/projects and Codex sessions from ~/.codex/sessions whose working directory is this repository. Run an agent here and its session shows up within a few seconds.</Empty>
      ) : shown.length === 0 ? (
        <Empty title="No session matches">Change the filters.</Empty>
      ) : (
        <ul className="grid grid-cols-2 gap-2 max-[900px]:grid-cols-1">
          {shown.map((s) => (
            <SessionCard key={s.id} s={s} />
          ))}
        </ul>
      )}
    </div>
  );
}
