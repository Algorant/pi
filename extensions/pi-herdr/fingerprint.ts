import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * One cheap stamp of the sources a Pi actually loads, for the self-reload in `reload.ts`.
 *
 * When the agent dir sits in a git work tree, its shared loaded paths are stamped from the committed
 * HEAD tree (one `git ls-tree` per call), so saved-but-uncommitted files never change the stamp and
 * one commit changes it once. A loaded path that is not in HEAD and that git ignores (machine-local
 * `settings.json`, an ignored local extension or skill) is stamped by mtime and size as before; a
 * non-ignored untracked path is a pending commit and changes nothing until it is committed. Everything
 * outside that work tree, including the project's `.pi`, is stamped by path, mtime and size. It never
 * reads a file's contents, so one turn-start check costs one directory walk plus two git calls, no
 * timer or watcher. A Pi that compares it with what it recorded at its last session_start knows whether a
 * turn would run on code that is no longer on disk. If HEAD cannot be read it returns one stable
 * error stamp and warns once, never falling back to mtime (which would reload every turn); a manual
 * `/pi-reload` still works.
 */
export type SourceFingerprint = { fingerprint: string; entries: number; ms: number };

/** Directories under the agent dir whose files Pi loads (and reloads). */
export const AGENT_DIRS = ["extensions", "skills", "prompts", "themes"] as const;
/** Files under the agent dir that change what loads, which models exist, or the keybindings a reload replaces. */
export const AGENT_FILES = ["settings.json", "config-manifest.json", "model-roles.json", "models.json", "keybindings.json", "mcp.json"] as const;
/** The current project's own `.pi` resources; Pi loads these per session too. */
export const PROJECT_DIRS = ["extensions", "skills", "prompts", "themes"] as const;
export const PROJECT_FILES = ["settings.json", "AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md"] as const;
/** A symlinked tree deeper than this is not a source layout Pi loads; the guard only stops a link loop. */
const MAX_DEPTH = 12;

/** The agent dir this Pi loads; `PI_CODING_AGENT_DIR` is Pi's own override, the same one its runtime uses. */
export const agentDir = (): string => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** The stamp while the committed tree cannot be read: constant for every call and every process, so it cannot reload-loop. */
const GIT_ERROR_FINGERPRINT = createHash("sha1").update("pi-herdr:git-error").digest("hex").slice(0, 16);
let gitWarned = false;

const walk = (dir: string, out: string[], depth: number, skip?: ReadonlySet<string>): void => {
  if (depth > MAX_DEPTH) return;
  let entries;
  // A source that is not there is simply absent from the fingerprint, not an error.
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (skip?.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { walk(path, out, depth + 1, skip); continue; }
    // stat() follows a link: a symlinked source directory is walked and a symlinked file is stamped by its target.
    if (entry.isSymbolicLink() && statSync(path, { throwIfNoEntry: false })?.isDirectory()) { walk(path, out, depth + 1, skip); continue; }
    out.push(path);
  }
};

const collect = (root: string, dirs: readonly string[], files: readonly string[], out: string[]): void => {
  for (const dir of dirs) walk(join(root, dir), out, 0);
  for (const file of files) out.push(join(root, file));
};

/** Trees a declared extension directory never loads its own code from; skipped so a dependency install does not dominate the walk. */
const DECLARED_SKIP: ReadonlySet<string> = new Set(["node_modules", ".git"]);
const GLOB = /[*?[\]{}()]/;

/**
 * The local extension paths a project's `.pi/settings.json` declares, resolved as Pi resolves them:
 * relative to the project `.pi` directory, `~` and absolute allowed, `+path` an exact inclusion. `-path`,
 * `!pattern` and `builtin:` entries load nothing of their own and are skipped. A glob entry stamps the
 * directory its pattern starts in (a superset of what it matches, still only the declared tree). A file
 * entry is stamped as that file; a directory entry as every file under it, since the directory's own
 * imports are what Pi loads. Only the `extensions` field is read; trust and package sources are not touched.
 */
const declaredExtensions = (projectPi: string, out: string[]): void => {
  let entries: unknown;
  try { entries = JSON.parse(readFileSync(join(projectPi, "settings.json"), "utf8"))?.extensions; } catch { return; }
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    if (typeof raw !== "string") continue;
    let entry = raw.startsWith("+") ? raw.slice(1) : raw;
    if (entry.startsWith("-") || entry.startsWith("!") || entry.startsWith("builtin:")) continue;
    if (entry === "~" || entry.startsWith("~/")) entry = join(homedir(), entry.slice(1));
    const segments = resolve(projectPi, entry).split("/");
    const plain = segments.findIndex((segment) => GLOB.test(segment));
    const path = plain < 0 ? segments.join("/") : segments.slice(0, plain).join("/") || "/";
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isDirectory()) walk(path, out, 0, DECLARED_SKIP);
    else out.push(path); // a file, or one that is not there yet: a missing path stamps as absent
  }
};

/** The work-tree root the agent dir sits in, or `undefined` when git says it is not a work tree. */
const gitRootOf = (agent: string): string | undefined => {
  const root = execFileSync("git", ["-C", agent, "rev-parse", "--show-toplevel"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return root || undefined;
};

/** Whether the dir has git metadata at or above it, which separates a broken repo from a plain non-git dir. */
const gitMetadataAbove = (dir: string): boolean => {
  let current = resolve(dir);
  for (;;) {
    if (statSync(join(current, ".git"), { throwIfNoEntry: false })) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
};

/** The committed blob hash of every loaded path under the shared work tree, keyed by absolute path. */
const headBlobs = (root: string, agent: string): Map<string, string> => {
  const base = relative(root, agent).split(sep).join("/");
  const prefixes = [...AGENT_DIRS, ...AGENT_FILES].map((name) => (base ? `${base}/${name}` : name));
  const listing = execFileSync("git", ["-C", root, "ls-tree", "-r", "-z", "HEAD", "--", ...prefixes],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const blobs = new Map<string, string>();
  for (const record of listing.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, type, hash] = record.slice(0, tab).split(" ");
    if (type !== "blob" || !hash) continue; // a tree or a submodule gitlink carries no loaded content of its own
    blobs.set(resolve(root, record.slice(tab + 1)), hash);
  }
  return blobs;
};

/**
 * The path git can test for this loaded file: a path reached through a symlinked directory
 * (`agent/skills/omarchy/...`) is checked at the symlink itself, because `git check-ignore`
 * refuses a path beyond a symlink; the symlink's ignore rule covers everything it loads.
 */
const ignoreCandidate = (root: string, path: string): string => {
  const rel = relative(root, path);
  const parts = rel.split(sep);
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]!);
    try {
      if (lstatSync(current).isSymbolicLink()) return parts.slice(0, index + 1).join("/");
    } catch { break; }
  }
  return parts.join("/");
};

/** The loaded paths under the work tree that git ignores: machine-local state, which keeps the mtime:size stamp. */
const ignoredPaths = (root: string, paths: readonly string[]): ReadonlySet<string> => {
  if (!paths.length) return new Set();
  const candidates = paths.map((path) => ignoreCandidate(root, path));
  const uniqueCandidates = [...new Set(candidates)];
  const result = spawnSync("git", ["-C", root, "check-ignore", "-z", "--stdin"], {
    input: `${uniqueCandidates.join("\0")}\0`,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (result.error) throw result.error;
  // 0 means some paths are ignored, 1 means none are; anything else is a git failure.
  if (result.status !== 0 && result.status !== 1) throw new Error(`git check-ignore exited ${result.status}`);
  const ignored = new Set((result.stdout ?? "").split("\0").filter(Boolean));
  return new Set(paths.filter((_, index) => ignored.has(candidates[index]!)));
};

/**
 * The stamp of the agent dir's sources plus `projectDir`'s `.pi` sources and the local extension paths its `.pi/settings.json` declares. `fingerprint` is 16 hex
 * characters; the short form callers show is its first 8. Two Pis on the same machine compute the
 * same value for the same files, which is the point: it names the set, not a moment.
 *
 * A shared work tree's loaded paths carry their committed blob hash, so a dirty working tree never
 * changes the stamp. A loaded path that is not in HEAD changes it only when git ignores it (local
 * state, stamped by mtime:size); a non-ignored untracked path stays a pending commit until committed.
 * Non-git agent dirs and the project's own `.pi` keep the mtime:size stamp exactly as before.
 */
export function sourceFingerprint(projectDir: string, agent = agentDir()): SourceFingerprint {
  const started = performance.now();
  // The same physical agent dir for every path: a symlinked agent dir must match git's real root.
  let agentRoot: string;
  try { agentRoot = realpathSync(agent); } catch { agentRoot = resolve(agent); }
  const paths: string[] = [];
  collect(agentRoot, AGENT_DIRS, AGENT_FILES, paths);
  collect(join(projectDir, ".pi"), PROJECT_DIRS, PROJECT_FILES, paths);
  declaredExtensions(join(projectDir, ".pi"), paths);
  paths.sort();

  const gitError = (reason: string): SourceFingerprint => {
    if (!gitWarned) {
      gitWarned = true;
      console.error(`[pi-herdr] source fingerprint: cannot read the committed tree (${reason}); using one stable stamp until this process restarts`);
    }
    return { fingerprint: GIT_ERROR_FINGERPRINT, entries: 0, ms: performance.now() - started };
  };

  let head: Map<string, string> | undefined;
  let root: string | undefined;
  try {
    root = gitRootOf(agentRoot);
    if (root) head = headBlobs(root, agentRoot);
  } catch (error) {
    // Not a git work tree at all keeps today's mtime stamping; git metadata that cannot be read does not.
    if (gitMetadataAbove(agentRoot)) return gitError((error as Error).message);
  }

  const stamps = new Map<string, string>();
  const underRoot = (path: string) => path.startsWith(`${agentRoot}${sep}`);
  let ignored: ReadonlySet<string> | undefined;
  if (head && root) {
    const local = [...new Set(paths)].filter((path) => underRoot(path) && !head!.has(path));
    try { ignored = ignoredPaths(root, local); }
    catch (error) { return gitError((error as Error).message); }
  }
  for (const path of [...new Set(paths)]) { // a declared directory may also sit under a scanned one
    const blob = head?.get(path);
    if (blob) { stamps.set(path, blob); continue; }
    // A non-ignored untracked loaded path is a pending commit: it changes nothing until committed.
    if (ignored && underRoot(path) && !ignored.has(path)) continue;
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isDirectory()) continue; // a symlinked directory listed twice; its files carry the stamp
    stamps.set(path, stats ? `${Math.round(stats.mtimeMs)}:${stats.size}` : "-");
  }
  // A tracked loaded file deleted in the working tree is still part of the committed set.
  if (head) for (const [path, blob] of head) if (!stamps.has(path)) stamps.set(path, blob);

  const hash = createHash("sha1");
  for (const path of [...stamps.keys()].sort()) hash.update(`${path}\0${stamps.get(path)}\n`);
  return { fingerprint: hash.digest("hex").slice(0, 16), entries: stamps.size, ms: performance.now() - started };
}
