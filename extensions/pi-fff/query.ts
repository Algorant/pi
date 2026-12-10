import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export function clamp(n: unknown, def: number, min: number, max: number): number {
  const value = Number(n ?? def);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : def;
}

function expandHome(value: string): string {
  return value.replace(/^~(?=\/|$)/, homedir());
}

function safeRealpath(value: string): string | null {
  try {
    return realpathSync.native(value);
  } catch {
    return null;
  }
}

function slash(value: string): string {
  return value.replace(/\\/g, "/");
}

function insideRelative(base: string, target: string): string | null {
  const rel = relative(base, target);
  if (!rel) return ".";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return slash(rel);
}

/** Convert logical, realpath, and project-prefixed paths to workspace-relative form. */
export function normalizePathFilter(value: string, cwd = process.cwd()): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;

  const expanded = expandHome(trimmed);
  const workspace = resolve(cwd);

  if (isAbsolute(expanded)) {
    const realTarget = safeRealpath(expanded);
    const bases = [workspace, safeRealpath(workspace)].filter((base): base is string => Boolean(base));
    for (const base of [...new Set(bases)]) {
      const rel = insideRelative(base, expanded);
      if (rel) return rel;
      if (realTarget) {
        const realRel = insideRelative(base, realTarget);
        if (realRel) return realRel;
      }
    }
    return slash(expanded);
  }

  // Agents often copy "repo-name/path" from prompts even though FFF indexes
  // paths relative to cwd. Strip that prefix only when it names this workspace.
  const rootName = basename(workspace);
  if (expanded === rootName) return ".";
  if (expanded.startsWith(`${rootName}/`)) return expanded.slice(rootName.length + 1) || ".";

  return slash(expanded);
}

export function normalizePathConstraint(pathConstraint: string, cwd = process.cwd()): string | null {
  let normalized = normalizePathFilter(pathConstraint, cwd).trim();
  if (!normalized) return null;

  if (isAbsolute(normalized)) {
    throw new Error(`Path constraint must be relative to the workspace: ${pathConstraint}`);
  }

  if (normalized === "." || normalized === "./") return null;
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized === "**" || normalized === "**/" || normalized === "**/*") return null;

  const recursiveDir = normalized.match(/^(.*)\/\*\*(?:\/\*)?$/);
  if (recursiveDir) {
    const directory = recursiveDir[1];
    if (directory && !/[*?[{]/.test(directory)) return `${directory}/`;
  }

  if (normalized.startsWith("/") || normalized.endsWith("/")) return normalized;
  if (/[*?[{]/.test(normalized)) return normalized;

  // Existing paths settle ambiguous names (for example a directory containing a dot).
  try {
    if (statSync(resolve(cwd, normalized)).isDirectory()) return `${normalized}/`;
  } catch {
    // FFF deliberately accepts fuzzy/nonexistent constraints.
  }

  const lastSegment = normalized.split("/").pop() ?? "";
  const looksLikeFile = /\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(lastSegment);
  return looksLikeFile ? normalized : `${normalized}/`;
}

export function normalizeExcludes(exclude: string | string[] | undefined, cwd = process.cwd()): string[] {
  if (!exclude) return [];
  const values = Array.isArray(exclude) ? exclude : [exclude];
  const result: string[] = [];
  for (const value of values) {
    for (const part of value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean)) {
      const stripped = part.startsWith("!") ? part.slice(1) : part;
      const normalized = normalizePathConstraint(stripped, cwd);
      if (normalized) result.push(`!${normalized}`);
    }
  }
  return result;
}

export function buildQuery(pattern: string, path?: string, exclude?: string | string[], cwd = process.cwd()): string {
  const parts: string[] = [];
  if (path?.trim()) {
    const pathConstraint = normalizePathConstraint(path, cwd);
    if (pathConstraint) parts.push(pathConstraint);
  }
  parts.push(...normalizeExcludes(exclude, cwd));
  if (pattern.trim()) parts.push(pattern.trim());
  return parts.join(" ").trim();
}

// fff-query-parser (AiGrepConfig, fff-bun 0.11) reads whitespace-separated grep
// query tokens as file filters: `*`/`!`/`/`-leading tokens, a trailing `/`, a
// `/` with glob characters, `{a,b}` braces, `type:` and, beside other words,
// `name.ext`. Its documented escape is a leading `\`, stripped only before `*`,
// `!` or `/`. A regex is sent as one filter-free token (nativePatternText); a
// fuzzy text cannot be rewritten, so it is sent only when FFF reads it as text
// (fuzzyPatternText).
const FILE_NAME = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;

const WHITESPACE_ESCAPES: Record<string, string> = { " ": "\\x20", "\t": "\\t", "\n": "\\n", "\r": "\\r" };

// Always lowercase: FFF's smart-case reads capitals in the wire text, so `\x2F`
// would turn a case-insensitive search case-sensitive.
function whitespaceEscape(char: string): string {
  return WHITESPACE_ESCAPES[char] ?? `\\x{${char.codePointAt(0)!.toString(16)}}`;
}

/**
 * Rewrite a regex into one filter-free token with the same meaning: every
 * whitespace character and `/` becomes a hex or letter escape (valid inside
 * character classes too), a leading `\*`, `\!`, `*`, `!` or `type:` is made safe,
 * and every other backslash pair is kept as written. `scoped` is true when a
 * path or exclude token precedes the pattern.
 */
export function nativePatternText(pattern: string, scoped: boolean): { ok: true; text: string } | { ok: false; reason: string } {
  // In (?x) mode a bare space is not a literal, so \x20 would change the match.
  if (/\(\?[a-zA-Z-]*x/.test(pattern) && /\s/.test(pattern)) {
    return { ok: false, reason: "(?x) verbose mode ignores spaces, so they cannot be sent as \\x20; drop (?x) or write each space as \\s" };
  }
  const chars = Array.from(pattern);
  let text = "";
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\\" && i + 1 < chars.length) {
      const next = chars[++i];
      if (!text && next === "*") text += "\\x2a";
      else if (!text && next === "!") text += "\\x21";
      else if (next === "/") text += "\\x2f";
      else if (/\s/.test(next)) text += whitespaceEscape(next);
      else text += char + next;
    } else if (char === "/") text += "\\x2f";
    else if (/\s/.test(char)) text += whitespaceEscape(char);
    else if (!text && char === "!") text += "\\x21";
    else if (!text && char === "*") text += "\\*";
    else text += char;
  }
  if (text.startsWith("type:")) text = `type\\x3a${text.slice(5)}`;
  // FFF's brace-glob test, applied to the whole token once a scope token sits
  // beside it: a comma and an ASCII letter between the first { and the last }.
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  const inner = open !== -1 && open < close ? text.slice(open + 1, close) : "";
  if (scoped && inner.includes(",") && /[A-Za-z]/.test(inner)) {
    return { ok: false, reason: `beside the path or exclude tokens FFF reads the {...,...} span (a comma and a letter between the first { and the last }) as a brace glob, and no escape keeps both the quantifier and the letters. ${braceRewrite(pattern)}` };
  }
  return { ok: true, text };
}

// The pattern split at its top-level `|` (outside groups, classes and escapes).
function topLevelAlternatives(pattern: string): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") i++;
    else if (inClass) inClass = char !== "]";
    else if (char === "[") inClass = true;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "|" && depth === 0) {
      pieces.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  pieces.push(pattern.slice(start));
  return pieces;
}

// The exact rewrite for a refused brace pattern: its top-level alternatives as
// separate searches (a leading `(?flags)` group repeated on each) when every one
// passes the brace test, else the same search without path and exclude.
function braceRewrite(pattern: string): string {
  const flags = pattern.match(/^\(\?[a-zA-Z]+(?:-[a-zA-Z]+)?\)/)?.[0] ?? "";
  const pieces = topLevelAlternatives(pattern.slice(flags.length)).map((piece) => flags + piece);
  if (pieces.length > 1 && pieces.every((piece) => piece && nativePatternText(piece, true).ok)) {
    return `Rewrite: run these ${pieces.length} patterns as separate greps with the same path and exclude: ${pieces.map((piece, i) => `${i + 1}) \`${piece}\``).join(" ")}`;
  }
  return "Rewrite: repeat the same grep with no path and no exclude";
}

/**
 * The text as FFF's grep query will read it when it is plain search words
 * (leading `*`, `!` or `/` words carry FFF's `\` escape), else null: fuzzy
 * text cannot be rewritten, so such a pattern is not retried as fuzzy.
 */
export function fuzzyPatternText(pattern: string): string | null {
  if (/^\s|\s$|\s\s|[^\S ]/.test(pattern)) return null;
  const tokens = pattern.split(" ");
  const text: string[] = [];
  for (const token of tokens) {
    if (/^\\[*!/]/.test(token) || token.endsWith("/") || token.startsWith("type:")) return null;
    if (/^[*!/]/.test(token)) {
      text.push(`\\${token}`);
      continue;
    }
    if (token.includes("/") && /[*?[{]/.test(token)) return null;
    const open = token.indexOf("{");
    const close = token.lastIndexOf("}");
    const inner = open !== -1 && open < close ? token.slice(open + 1, close) : "";
    if (inner.includes(",") && /[A-Za-z]/.test(inner)) return null;
    if (tokens.length > 1 && !/[*?[{]/.test(token) && FILE_NAME.test(token.slice(token.lastIndexOf("/") + 1))) return null;
    text.push(token);
  }
  return text.join(" ");
}

export function pageFromCursor(cursor?: string): number {
  const value = Number(cursor || 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function isWeak(pattern: string, total: number, returned: number): boolean {
  return pattern.trim().length < 2 && total > Math.max(50, returned * 5);
}

export function grepMode(pattern: string): "plain" | "regex" {
  return /[\\^$.*+?()[\]{}|]/.test(pattern) ? "regex" : "plain";
}

export function dangerousGrep(pattern: string): boolean {
  return /^(?:\.?\*|\.\+|\^?\.?\*\$?)$/.test(pattern.trim());
}
