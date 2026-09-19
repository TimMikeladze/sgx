import type { Graph } from "../db/graph.ts";
import { detectFlavors } from "./detect.ts";
import type { DetectedFlavor, FlavorEvidence, FlavorId, FlavorReport, FlavorScan } from "./types.ts";

function reportKey(report: FlavorReport): string {
  return JSON.stringify(report);
}

/** Read the stored package/flavor report in deterministic order. */
export function listFlavors(graph: Graph, options: { evidence?: boolean } = {}): FlavorReport {
  const packages = graph.stmt<{ root: string; manifest_path: string | null; name: string | null }, []>(
    "SELECT root, manifest_path, name FROM packages ORDER BY root",
  ).all().map((pkg) => {
    const flavors = graph.stmt<{ flavor: FlavorId; label: string; version: string | null; confidence: number; traits_json: string }, [string]>(
      "SELECT flavor, label, version, confidence, traits_json FROM flavors WHERE package_root = ? ORDER BY flavor",
    ).all(pkg.root).map((row): DetectedFlavor => {
      let traits: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.traits_json);
        if (Array.isArray(parsed)) traits = parsed.filter((x): x is string => typeof x === "string");
      } catch {}
      const evidence: FlavorEvidence[] = options.evidence
        ? graph.stmt<FlavorEvidence, [string, string]>(
            "SELECT kind, source, detail, weight FROM flavor_evidence WHERE package_root = ? AND flavor = ? ORDER BY CASE kind WHEN 'dependency' THEN 0 WHEN 'config' THEN 1 WHEN 'convention' THEN 2 WHEN 'import' THEN 3 ELSE 4 END, source, detail",
          ).all(pkg.root, row.flavor)
        : [];
      return { id: row.flavor, label: row.label, version: row.version, confidence: row.confidence, traits, evidence };
    });
    return { root: pkg.root, manifestPath: pkg.manifest_path, name: pkg.name, flavors };
  });
  return { packages };
}

/** Recompute and transactionally reconcile flavors from the complete indexed inventory. */
export function refreshFlavors(graph: Graph, files?: readonly string[]): FlavorScan {
  void files; // The complete inventory is intentionally cheap and keeps partial indexing safe.
  const context = {
    root: graph.root,
    files: graph.stmt<{ path: string; lang: string }, []>("SELECT path, lang FROM files ORDER BY path").all(),
    imports: graph.stmt<{ path: string; source: string }, []>(
      "SELECT DISTINCT f.path, i.source FROM imports i JOIN files f ON f.id = i.file_id ORDER BY f.path, i.source",
    ).all(),
  };
  const scan = detectFlavors(context);
  if (reportKey(listFlavors(graph, { evidence: true })) === reportKey(scan)) return scan;
  graph.tx(() => {
    graph.stmt("DELETE FROM packages").run();
    const insertPackage = graph.stmt("INSERT INTO packages (root, manifest_path, name) VALUES (?, ?, ?)");
    const insertFlavor = graph.stmt("INSERT INTO flavors (package_root, flavor, label, version, confidence, traits_json) VALUES (?, ?, ?, ?, ?, ?)");
    const insertEvidence = graph.stmt("INSERT INTO flavor_evidence (package_root, flavor, kind, source, detail, weight) VALUES (?, ?, ?, ?, ?, ?)");
    for (const pkg of scan.packages) {
      insertPackage.run(pkg.root, pkg.manifestPath, pkg.name);
      for (const flavor of pkg.flavors) {
        insertFlavor.run(pkg.root, flavor.id, flavor.label, flavor.version, flavor.confidence, JSON.stringify(flavor.traits));
        for (const evidence of flavor.evidence) insertEvidence.run(pkg.root, flavor.id, evidence.kind, evidence.source, evidence.detail, evidence.weight);
      }
    }
  });
  return scan;
}

