/**
 * Which symbols each commit changed, for the graph's commit and symbol neighbourhoods. A commit's
 * hunks (new-side line ranges from `git show -U0`) are mapped onto the innermost symbols they overlap
 * in today's index, the same approximation v1's recall made, into the same `recall_docs` and
 * `recall_links` rows. Incremental: a commit already linked is skipped.
 */
import type { Graph } from "../db/graph.ts";
import { git } from "../git/git.ts";
import { withIndexLock } from "../index/lock.ts";
import { remoteFor } from "../index/remote.ts";

/** Commits mapped to symbols per run; the rest link by file until the next run. */
export const LINK_COMMITS = 200;

/** New-side line ranges of each file each commit touched, from one `git show -U0` over many commits. */
export async function commitHunks(root: string, shas: string[]): Promise<Map<string, Map<string, [number, number][]>>> {
  const out = new Map<string, Map<string, [number, number][]>>();
  if (shas.length === 0) return out;
  const r = await git(root, ["show", "-U0", "--no-color", "--no-renames", "--format=%x00%H", ...shas]);
  if (r.code !== 0) return out;
  let sha = "";
  let path = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("\0")) {
      sha = line.slice(1).trim();
      out.set(sha, new Map());
    } else if (line.startsWith("+++ ")) {
      path = line.startsWith("+++ b/") ? line.slice(6) : "";
    } else if (line.startsWith("@@") && sha && path) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const len = m[2] === undefined ? 1 : Number(m[2]);
      const files = out.get(sha)!;
      if (!files.has(path)) files.set(path, []);
      files.get(path)!.push([start, start + Math.max(len, 1) - 1]);
    }
  }
  return out;
}

/** Under the index lock: two processes linking at once would insert the same commits twice. */
export async function linkCommits(graph: Graph, lockWaitMs?: number): Promise<number> {
  const remote = remoteFor(graph);
  if (remote) return remote.run({ op: "link", lockWaitMs }) as Promise<number>;
  return withIndexLock(graph.root, () => linkUnlocked(graph), lockWaitMs);
}

async function linkUnlocked(graph: Graph): Promise<number> {
  const fresh = graph
    .stmt<{ sha: string; subject: string; body: string; author_ts: number }, []>(
      "SELECT sha, subject, body, author_ts FROM commits WHERE merge = 0 AND sha NOT IN (SELECT ref FROM recall_docs WHERE kind = 'commit') ORDER BY author_ts DESC",
    )
    .all()
    .slice(0, LINK_COMMITS);
  if (fresh.length === 0) return 0;
  const hunks = await commitHunks(graph.root, fresh.map((c) => c.sha));
  const files = graph.stmt<{ path: string }, [string]>("SELECT path FROM commit_files WHERE sha = ?");
  // The innermost symbols a hunk overlaps; hunk lines are the commit's, the symbols today's.
  const overlap = graph.stmt<{ handle: string; body_hash: string }, [string, number, number]>(
    "SELECT s.handle, s.body_hash FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.start_line <= ? AND s.end_line >= ? ORDER BY (s.end_line - s.start_line) LIMIT 2",
  );
  const doc = graph.stmt<{ id: number }, [string, number, string, number, string]>(
    "INSERT INTO recall_docs (kind, ref, agent, session, ts, head, epoch, excerpt) VALUES ('commit', ?, '', '', ?, ?, ?, ?) RETURNING id",
  );
  const fts = graph.stmt("INSERT INTO recall_fts (rowid, body) VALUES (?, ?)");
  const link = graph.stmt("INSERT INTO recall_links (doc, path, handle, body_hash) VALUES (?, ?, ?, ?)");
  const head = fresh[0]!.sha;
  graph.tx(() => {
    for (const c of fresh) {
      const paths = files.all(c.sha).map((f) => f.path);
      // `commits` keeps git's seconds; these rows keep milliseconds like the transcripts.
      const id = doc.get(c.sha, c.author_ts * 1000, head, graph.epoch(), `${c.sha.slice(0, 7)} ${c.subject.replace(/\s+/g, " ").slice(0, 230)}`)!.id;
      fts.run(id, [c.subject, c.body, paths.join(" ")].join("\n"));
      const seen = new Set<string>();
      for (const path of paths) {
        seen.add(`${path}\0`);
        link.run(id, path, "", "");
      }
      for (const [path, ranges] of hunks.get(c.sha) ?? []) {
        for (const [a, b] of ranges) {
          for (const s of overlap.all(path, b, a)) {
            const handle = `@${s.handle.replace(/^@/, "")}`;
            if (seen.has(`${path}\0${handle}`) || seen.size >= 200) continue;
            seen.add(`${path}\0${handle}`);
            link.run(id, path, handle, s.body_hash);
          }
        }
      }
    }
  });
  return fresh.length;
}
