import type { RouteReport } from "./routes.ts";
import type { DetectedFlavor, FlavorReport } from "./types.ts";

function displayVersion(version: string | null): string {
  if (!version) return "";
  return version.replace(/^(?:workspace:|npm:)?[\s~^<>=]*/, "");
}

export function flavorText(flavor: DetectedFlavor): string {
  const version = displayVersion(flavor.version);
  const traits = flavor.traits.length > 0 ? ` [${flavor.traits.join(", ")}]` : "";
  return `${flavor.label}${version ? ` ${version}` : ""}${traits}`;
}

/** Render package-scoped flavors compactly, with opt-in evidence detail. */
export function renderFlavors(report: FlavorReport, evidence = false): string {
  const lines: string[] = [];
  for (const pkg of report.packages) {
    if (pkg.flavors.length === 0) continue;
    lines.push(`${pkg.root} · ${pkg.flavors.map(flavorText).join(" · ")}`);
    if (evidence) {
      for (const flavor of pkg.flavors) {
        for (const item of flavor.evidence) lines.push(`  ${item.kind} ${item.source} · ${item.detail} · ${item.weight}`);
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : "no flavors detected";
}

/** Routes with their caller counts, then the endpoint references no route serves. */
export function renderRoutes(report: RouteReport): string {
  if (report.routes.length === 0 && report.dangling.length === 0) return "no framework routes or endpoint references indexed";
  const lines = report.routes.map((r) => `${r.route} · ${r.path}:${r.line} · ${r.callers === 0 ? "no callers" : `${r.callers} caller${r.callers === 1 ? "" : "s"}`} · ${r.handle}`);
  if (report.dangling.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`unmatched endpoint references (${report.dangling.length}):`);
    for (const d of report.dangling) lines.push(`  ${d.ref} · ${d.path}:${d.line}`);
  }
  return lines.join("\n");
}
