/** Which area a path belongs to. Pure, so the browser bundle and the server share it. */
const CONTAINERS = new Set(["src", "packages", "apps", "libs", "lib", "services", "crates", "internal", "pkg", "cmd", "modules"]);

/** `src/index/indexer.ts` → `src/index`; `mod/src/x.ts` → `mod`; a top-level file → `(root)`. */
export function areaOf(path: string): string {
  const segs = path.split("/");
  if (segs.length === 1) return "(root)";
  if (CONTAINERS.has(segs[0]!) && segs.length > 2) return `${segs[0]}/${segs[1]}`;
  return segs[0]!;
}
