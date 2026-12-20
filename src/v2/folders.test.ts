import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderPicker, listFolders, pickFolder } from "./folders.ts";

test("folder suggestions: a trailing slash lists the folder, a partial name filters, dot folders stay hidden", () => {
  const base = mkdtempSync(join(tmpdir(), "sgx-folders-"));
  try {
    for (const d of ["app/.git", "api", "docs", ".cache"]) mkdirSync(join(base, d), { recursive: true });
    writeFileSync(join(base, "apple.txt"), "");
    const all = listFolders(`${base}/`);
    expect(all.entries.map((e) => e.name)).toEqual(["api", "app", "docs"]);
    expect(all.entries.find((e) => e.name === "app")!.repo).toBe(true);
    expect(listFolders(`${base}/AP`).entries.map((e) => e.name)).toEqual(["api", "app"]);
    expect(listFolders(`${base}/.c`).entries.map((e) => e.name)).toEqual([".cache"]);
    expect(listFolders(`${base}/missing/`).entries).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the folder dialog: picked per platform, a cancel is null, a failure is an error", async () => {
  const has = (...cmds: string[]) => (c: string) => (cmds.includes(c) ? `/usr/bin/${c}` : null);
  expect(folderPicker(has("osascript"), "darwin")?.command).toBe("osascript");
  expect(folderPicker(has("kdialog"), "linux")?.command).toBe("kdialog");
  expect(folderPicker(has(), "linux")).toBeNull();
  expect(folderPicker(has("osascript"), "win32")).toBeNull();
  expect(await pickFolder({ command: "sh", args: ["-c", "echo /tmp/repo/"] })).toBe("/tmp/repo");
  expect(await pickFolder({ command: "sh", args: ["-c", "echo 'User canceled. (-128)' >&2; exit 1"] })).toBeNull();
  expect(pickFolder({ command: "sh", args: ["-c", "echo boom >&2; exit 2"] })).rejects.toThrow("boom");
});
