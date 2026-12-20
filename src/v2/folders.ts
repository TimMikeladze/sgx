/**
 * Finding a repository to open in the web UI's project menu (docs/v2/project-switcher.md):
 * directory suggestions for a half-typed path, and the operating system's folder dialog.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface FolderEntry {
  name: string;
  /** Absolute. */
  path: string;
  /** It has a `.git`, so opening it opens that repository. */
  repo: boolean;
}

const LIMIT = 100;

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const expand = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/**
 * Subdirectories for a path being typed. `~/work/` lists `~/work`; `~/work/sg` lists the entries
 * of `~/work` starting with `sg`. Hidden directories show only once the typed name starts with a dot.
 */
export function listFolders(typed: string): { dir: string; entries: FolderEntry[]; more: boolean } {
  const raw = expand(typed.trim() || "~/");
  const abs = resolve(raw);
  const [dir, prefix] = raw.endsWith("/") ? [abs, ""] : [dirname(abs), basename(abs)];
  let names: string[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || (d.isSymbolicLink() && isDir(join(dir, d.name))))
      .map((d) => d.name);
  } catch {
    return { dir, entries: [], more: false };
  }
  const lower = prefix.toLowerCase();
  const matching = names.filter((n) => (prefix.startsWith(".") || !n.startsWith(".")) && n.toLowerCase().startsWith(lower));
  const entries = matching
    .sort((a, b) => a.localeCompare(b))
    .slice(0, LIMIT)
    .map((name) => {
      const path = join(dir, name);
      return { name, path, repo: existsSync(join(path, ".git")) };
    });
  return { dir, entries, more: matching.length > LIMIT };
}

type Picker = { command: string; args: string[] };

/** The folder dialog this machine has: AppleScript on macOS, zenity or kdialog on Linux. */
export function folderPicker(which: (cmd: string) => string | null = (c) => Bun.which(c), platform = process.platform): Picker | null {
  if (platform === "darwin" && which("osascript")) {
    return { command: "osascript", args: ["-e", 'POSIX path of (choose folder with prompt "Open a repository in sgx")'] };
  }
  if (platform === "linux") {
    if (which("zenity")) return { command: "zenity", args: ["--file-selection", "--directory", "--title=Open a repository in sgx"] };
    if (which("kdialog")) return { command: "kdialog", args: ["--getexistingdirectory", homedir()] };
  }
  return null;
}

/** Show the dialog and wait. Null when it was cancelled. */
export function pickFolder(picker: Picker): Promise<string | null> {
  return new Promise((done, fail) => {
    const child = spawn(picker.command, picker.args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", fail);
    child.on("close", (code) => {
      const path = out.trim().replace(/(.)\/$/, "$1");
      if (code === 0 && path) return done(path);
      // osascript says "User canceled. (-128)"; zenity and kdialog exit 1 with nothing on stderr.
      if (/-128|cancel/i.test(err) || (code === 1 && !err.trim())) return done(null);
      fail(new Error(err.trim() || `${picker.command} exited ${code}`));
    });
  });
}
