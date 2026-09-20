/**
 * Record real judgements for the mini fixture into `test/fixtures/semantic/mini.json`, so the
 * semantic layer is tested against answers the model actually gave rather than ones we invented.
 *
 *   bun run scripts/record-semantic.ts
 *
 * Needs a TypeSafe API key. Handles are content-derived and the fixture is checked in, so the
 * recording stays valid until the fixture's code changes.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph } from "../src/db/graph.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { JevJudge } from "../src/semantic/jev.ts";
import { ambiguousGroups, judgeAmbiguous, judgeTestEdges, unjudgedTestEdges } from "../src/semantic/edges.ts";
import { pendingSubjects } from "../src/semantic/enrich.ts";
import { buildVocabulary } from "../src/semantic/taxonomy.ts";
import { fixtureWithHistory } from "../test/helpers/repo.ts";
import { project } from "./process.ts";

const repo = await fixtureWithHistory();
try {
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  const vocabulary = buildVocabulary(graph);
  const subjects = pendingSubjects(graph, { force: true });
  console.log(`judging ${subjects.length} symbols against ${vocabulary.concepts.size} concepts…`);
  const judge = new JevJudge({ concurrency: 8 });
  const { judgements, failed, usage } = await judge.judge(subjects, vocabulary);
  if (failed.length > 0) console.error(`${failed.length} failed: ${failed.slice(0, 3).map((f) => f.reason).join("; ")}`);

  // The precision pass's verdicts, recorded the same way, so tests exercise it offline.
  const groups = ambiguousGroups(graph);
  const testEdges = unjudgedTestEdges(graph);
  console.log(`judging ${groups.length} ambiguous call sites and ${testEdges.length} tests edges…`);
  const edges = [...(await judgeAmbiguous(graph, judge, groups)), ...(await judgeTestEdges(graph, judge, testEdges))];

  const dir = join(project, "test", "fixtures", "semantic");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "mini.json");
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        note: "Recorded TypeSafe System One judgements for test/fixtures/mini. Regenerate with `bun run scripts/record-semantic.ts`.",
        model: judgements[0]?.model ?? judge.model,
        vocabulary: [...vocabulary.concepts.keys()],
        judgements: judgements.sort((a, b) => (a.handle < b.handle ? -1 : 1)),
        edges: edges.sort((a, b) => (a.srcHandle + a.dstHandle < b.srcHandle + b.dstHandle ? -1 : 1)),
      },
      null,
      2,
    )}\n`,
  );
  graph.close();
  console.log(`recorded ${judgements.length} judgements and ${edges.length} edge verdicts into ${file} (${usage.inputTokens.toLocaleString("en-US")} input tokens)`);
} finally {
  await repo.cleanup();
}
