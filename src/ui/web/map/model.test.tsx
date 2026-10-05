import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderMarkdown } from "./markdown.ts";
import { activitySummary, fromExported, goalText, indexTree, needsOf, normSession, requestState, stepsByNode, turnGroups, type AgentFeedEvent, type MapNode } from "./model.ts";
import { nowLine } from "./NowBar.tsx";
import { NeedsYou } from "./NeedsYou.tsx";
import type { MapActions } from "./actions.ts";

const node = (id: string, label: string, over: Partial<MapNode> = {}, children: MapNode[] = []): MapNode => ({
  id,
  parent: null,
  label,
  kind: "topic",
  status: "",
  note: "",
  options: [],
  chosen: "",
  flags: [],
  ownerAgent: "",
  createdBy: "agent",
  doc: "",
  mermaid: "",
  proposedNote: "",
  anchors: [],
  ...over,
  children,
});

const tree = node("root", "mini", {}, [
  node("n1", "auth", { anchors: [{ kind: "file", target: "src/auth/login.ts", bodyHash: "" }] }, [
    node("n2", "Session storage", { kind: "decision", status: "open", options: [{ label: "Cookie" }, { label: "Redis" }] }),
    node("n3", "Cache tokens", { kind: "idea", status: "proposed" }),
    node("n4", "Plaintext passwords", { kind: "risk", status: "open" }),
    node("n5", "Token cache", { flags: ["suggested"] }),
    node("n6", "Login flow", { proposedNote: "retries twice", flags: ["frozen"] }),
  ]),
]);
const t = indexTree(tree);

const ev = (id: number, kind: AgentFeedEvent["kind"], title: string, turnId = ""): AgentFeedEvent => ({ id, at: id * 1000, turnId, kind, title, body: "", mermaid: "", file: "", nodeId: "" });

test("needsOf lists what waits on the human; risks show but do not count", () => {
  const session = normSession({ status: "waiting", question: { text: "Proceed?", at: 1 }, branches: [{ req: "r1", question: "JWT?", status: "done", startedAt: 1 }] });
  const n = needsOf(t, [{ id: 1, at: 1, node: "n6", kind: "ask", text: "Edit src/auth/login.ts?", status: "pending" }], session);
  expect(n.decisions.map((x) => x.id)).toEqual(["n2"]);
  expect(n.ideas.map((x) => x.id)).toEqual(["n3"]);
  expect(n.risks.map((x) => x.id)).toEqual(["n4"]);
  expect(n.suggested.map((x) => x.id)).toEqual(["n5"]);
  expect(n.notes.map((x) => x.id)).toEqual(["n6"]);
  // decision + idea + suggested + note + ask + branch + terminal question
  expect(n.count).toBe(7);
});

test("normSession fills every list for a missing or partial session", () => {
  const s = normSession(null);
  expect(s.status).toBe("idle");
  expect(s.plan).toEqual([]);
  expect(s.branches).toEqual([]);
  expect(normSession({ status: "bogus", plan: "x" }).plan).toEqual([]);
});

test("turnGroups groups by turn, newest first, and splits loose events at each prompt", () => {
  const groups = turnGroups([ev(1, "you", "decided"), ev(2, "prompt", "fix login", "t1"), ev(3, "activity", "Reading src/a.ts", "t1"), ev(4, "answer", "done", "t1"), ev(5, "prompt", "loose"), ev(6, "prompt", "loose again")]);
  expect(groups.map((g) => g.key)).toEqual(["x-6", "x-5", "t1", "x-1"]);
  expect(groups[2]!.events.map((e) => e.id)).toEqual([2, 3, 4]);
  expect(activitySummary([{ title: "Reading a" }, { title: "Reading b" }, { title: "Running bun test" }, { title: "Editing a" }])).toBe("read 2 files, edited 1, ran 1 command");
});

test("goalText prefers the pinned goal, else the last prompt long enough to be a task", () => {
  const feed = [ev(1, "prompt", "make login retry twice on a 503 from the auth service"), ev(2, "prompt", "now what?")];
  expect(goalText({ text: "Ship retries", at: 1 }, feed)).toEqual({ text: "Ship retries", pinned: true });
  expect(goalText(null, feed).text).toBe("make login retry twice on a 503 from the auth service");
  expect(goalText(null, [ev(1, "prompt", "From the map page: explain auth please, in detail")]).text).toBe("");
});

test("plan steps mark the topic they name by label, else by an anchored file name", () => {
  const steps = stepsByNode(t, [
    { id: "1", text: "Fix Session storage choice", status: "completed" },
    { id: "2", text: "Edit login.ts to retry", status: "in_progress" },
  ]);
  expect(steps.get("n2")).toEqual({ n: 1, status: "completed" });
  expect(steps.get("n1")).toEqual({ n: 2, status: "in_progress" });
});

test("requestState follows a page request until the agent reports it done", () => {
  const p = { kind: "explain" as const, nodeId: "n1", since: 1000, mode: "side" as const };
  const idle = normSession(null);
  expect(requestState("r1", p, idle, [{ req: "r1" }], 2000)).toBe("Queued for the agent");
  expect(requestState("r1", p, normSession({ requests: { r1: { status: "running", at: 1, how: "side" } } }), [], 2000)).toBe("Answering on the side");
  expect(requestState("r1", p, normSession({ requests: { r1: { status: "done", at: 1, how: "side" } } }), [], 2000)).toBeNull();
  expect(requestState("r1", p, normSession({ last: { prompt: "", answer: "", durationMs: 1, endedAt: 1, reason: "", req: "r1" } }), [], 2000)).toBeNull();
  // Forgotten after half an hour.
  expect(requestState("r1", p, idle, [], 1000 + 31 * 60_000)).toBeNull();
});

test("the now bar reads working, waiting, offline and idle sessions", () => {
  const working = normSession({ status: "working", now: { title: "Reading src/auth/login.ts", at: 5 }, plan: [{ id: "1", text: "Fix login", status: "in_progress" }] });
  expect(nowLine(working, { live: true, agent: true, goal: "Fix login retries" })).toMatchObject({ tone: "working", what: "Fix login retries", doing: "Reading src/auth/login.ts" });
  expect(nowLine(working, { live: true, agent: false, goal: "" }).tone).toBe("idle");
  expect(nowLine(working, { live: false, agent: true, goal: "" }).tone).toBe("offline");
  expect(nowLine(normSession({ status: "waiting", question: { text: "Proceed?", at: 1 } }), { live: true, agent: true, goal: "" }).what).toBe("Proceed?");
  expect(nowLine(normSession(null), { live: true, agent: false, goal: "" }).pill).toBe("No agent");
});

test("agent write-ups render markdown with raw HTML escaped and unsafe links dropped", () => {
  const html = renderMarkdown('**bold** <img src=x onerror="alert(1)"> [ok](https://example.com) [bad](javascript:alert(1)) ![pic](https://x/y.png)');
  expect(html).toContain("<strong>bold</strong>");
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img");
  expect(html).toContain('href="https://example.com"');
  expect(html).not.toContain("javascript:");
});

test("history snapshots convert back into map nodes", () => {
  const root = fromExported({ format: 1, title: "mini", nodes: [{ id: "n1", label: "auth", children: [{ id: "n2", label: "Pick", kind: "decision", status: "open" }] }] });
  expect(root.id).toBe("root");
  expect(root.label).toBe("mini");
  expect(root.children[0]!.children[0]).toMatchObject({ id: "n2", kind: "decision", parent: "n1", anchors: [] });
});

test("the Needs you tab renders approvals and decision options as buttons", () => {
  const noop = async () => true;
  const actions = { act: noop, ask: noop, note: noop, useNote: noop, keepNote: noop, dismiss: noop, keep: noop, goal: noop, seed: noop } as unknown as MapActions;
  const needs = needsOf(t, [{ id: 1, at: 1, node: "n6", kind: "ask", text: "Edit src/auth/login.ts in \"Login flow\"?", status: "pending" }], normSession(null));
  const html = renderToStaticMarkup(<NeedsYou needs={needs} tree={t} actions={actions} readOnly={false} onSelect={() => {}} />);
  expect(html).toContain("Approvals");
  expect(html).toContain("Approve for an hour");
  expect(html).toContain(">Cookie<");
  expect(html).toContain(">Redis<");
  expect(html).toContain("Use new note");
});
