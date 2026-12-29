import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function realpathIfExists(filePath: string): string | null {
  try { return fs.realpathSync(filePath); } catch { return null; }
}

function isWithinPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function piConfigProjectName(cwd: string): string | null {
  const cwdReal = realpathIfExists(cwd) || path.resolve(cwd);
  const root = realpathIfExists(path.join(os.homedir(), ".pi"));
  return root && isWithinPath(root, cwdReal) ? "pi" : null;
}

// Obsidian cannot see dot-prefixed folders, so leading dots are stripped (".pi" → "pi", ".dotfiles" → "dotfiles").
export function safeProjectId(value: string): string {
  const id = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "");
  if (!id) throw new Error(`Project ID ${JSON.stringify(value)} is empty after normalization; set pi-memory.projectId in project settings.`);
  return id;
}

// A git worktree has a `.git` file pointing at <repo>/.git/worktrees/<name>; its `commondir`
// leads to the real repository's `.git`, whose parent folder name is the repository name.
function worktreeRepoName(dir: string, gitFile: string): string | null {
  let match: RegExpMatchArray | null;
  try {
    match = fs.readFileSync(gitFile, "utf8").match(/^gitdir:\s*(.+)$/m);
  } catch { return null; }
  if (!match) return null;
  const gitDir = path.resolve(dir, match[1].trim());
  let common: string;
  try {
    const rel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (!rel) return null;
    common = path.resolve(gitDir, rel);
  } catch { return null; }
  return path.basename(common) === ".git" ? path.basename(path.dirname(common)) : path.basename(common);
}

export function projectName(cwd: string, configuredId?: string): string {
  if (configuredId) return safeProjectId(configuredId);
  const piProject = piConfigProjectName(cwd);
  if (piProject) return piProject;
  let dir = cwd;
  for (;;) {
    const git = path.join(dir, ".git");
    if (fs.existsSync(git)) {
      if (!fs.statSync(git).isDirectory()) {
        const repo = worktreeRepoName(dir, git);
        if (repo) return safeProjectId(repo);
      }
      return safeProjectId(path.basename(dir));
    }
    const parent = path.dirname(dir);
    if (parent === dir) return safeProjectId(path.basename(cwd) || "project");
    dir = parent;
  }
}
