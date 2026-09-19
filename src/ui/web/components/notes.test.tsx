import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fixtureWithHistory } from "../../../../test/helpers/repo.ts";
import { fileDetail, symbolDetail } from "../../api.ts";
import { addNote } from "../../../watch/notes.ts";
import { openGraph } from "../../../db/graph.ts";
import { indexRepo } from "../../../index/indexer.ts";
import { NoteList } from "./notes.tsx";

const note = (over: Partial<Parameters<typeof NoteList>[0]["notes"][number]>) => ({
  id: 1,
  handle: "@abcde",
  text: "plain",
  author: "tim",
  createdTs: 0,
  stale: false,
  orphaned: false,
  qualname: "login",
  path: "src/auth.ts",
  line: 3,
  ...over,
});

test("note text containing markup renders escaped, never as HTML", () => {
  const evil = `<img src=x onerror="alert(1)"><script>alert(2)</script> & <b>bold</b>`;
  const html = renderToStaticMarkup(<NoteList notes={[note({ text: evil })]} now={1000} />);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<b>bold");
  expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt; &amp; &lt;b&gt;bold&lt;/b&gt;");
});

test("stale notes carry a stale badge and fresh ones a fresh badge", () => {
  const html = renderToStaticMarkup(<NoteList notes={[note({ id: 1, stale: true }), note({ id: 2 })]} now={1000} />);
  expect(html).toContain(">stale<");
  expect(html).toContain(">fresh<");
});

test("a note stored through the graph reaches the symbol detail and renders escaped", async () => {
  const repo = await fixtureWithHistory();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const path = fileDetail(graph, "src/auth/login.ts").symbols[0]!;
      addNote(graph, path.handle, "<u>markup</u> in a note");
      const detail = symbolDetail(graph, path.handle);
      expect(detail.notes).toHaveLength(1);
      const html = renderToStaticMarkup(<NoteList notes={detail.notes} />);
      expect(html).toContain("&lt;u&gt;markup&lt;/u&gt; in a note");
      expect(html).not.toContain("<u>");
      const file = fileDetail(graph, detail.path);
      expect(file.notes.map((n) => n.text)).toContain("<u>markup</u> in a note");
      expect(file.ladder.map((l) => l.level)).toEqual([0, 1, 2, 3]);
    } finally {
      graph.close();
    }
  } finally {
    await repo.cleanup();
  }
});
