#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { spawn } from "node:child_process";

const CWD = process.cwd();
const HOME = homedir();
const CEILING = 20000;
const PAGE_SIZE = 500;
const MAX_PER_FILE = 1000;
const BIG = 10 * 1024 * 1024;
const DEFAULT_LIMIT = 50;
const TARGET_CHARS = 12000;
const TEXT_CAP = 24000;
const MAX_FILES = 100;
const NOISE = ["node_modules/", ".git/", "**/target/debug/", "**/target/release/", ".venv/", "__pycache__/"];
const INIT = { aiMode: true, disableMmapCache: true, disableContentIndexing: true, disableWatch: true, enableHomeDirScanning: true, followSymlinks: false };

class SearchError extends Error {}
type Args = { text?: string | string[]; regex?: string | string[]; files?: string | string[]; exclude?: string | string[]; in?: string | string[]; around?: number; ignored?: boolean; limit?: number; case?: "smart" | "sensitive" | "insensitive" };
type QuerySpec = { plainPatterns: string[]; regexPatterns: string[]; regexDisplay: string[]; allPatterns: string[]; effectiveCase: "sensitive" | "insensitive"; fffPatterns: string[]; fffRegex: string };
type Hit = { abs: string; canon: string; rel: string; path: string; line: number; byteOffset: number; col?: number; endCol?: number; matchStart?: number; matchEnd?: number; fallback?: string; ignored?: boolean };
type Passage = { full: string; lineText?: string; matched?: string; before: { line: number; text: string }[]; after: { line: number; text: string }[] };
type OutMatch = { path: string; line: number; text: string; matched?: string; ignored?: boolean };
type OutFile = { path: string; size: number; modified: number; ignored?: boolean };
type LeftOut = { what: string; count: number; how: string };
type FileItem = { relativePath: string; fileName: string; size: number; modified: number };
type ResolvedIn = { abs: string; isDir: boolean; raw: string };
type FileHit = { abs: string; canon: string; item: FileItem; ignored: boolean; exact: boolean };

let FileFinder: any;

function list(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x.length > 0);
}
function expandHome(p: string) { return p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p; }
function toDisplay(abs: string) { const rel = relative(CWD, abs); return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : abs; }
const canonCache = new Map<string, string>();
function canonOf(abs: string) { let c = canonCache.get(abs); if (c) return c; try { c = realpathSync(abs); } catch { c = abs; } canonCache.set(abs, c); return c; }
function resolveIn(raw: string): ResolvedIn {
  const expanded = expandHome(raw);
  let abs = isAbsolute(expanded) ? resolve(expanded) : resolve(CWD, expanded);
  if (!existsSync(abs) && !isAbsolute(expanded) && !expanded.startsWith(".")) {
    const segs = expanded.split("/").filter(Boolean);
    if (segs.length) { const cand = join(HOME, "Projects", segs[0], ...segs.slice(1)); if (existsSync(cand)) abs = cand; }
  }
  if (!existsSync(abs)) {
    let cur = abs; while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
    throw new SearchError(`Path "${raw}" does not exist. Nearest existing folder: ${cur}`);
  }
  let st; try { st = statSync(abs); } catch (e: any) { throw new SearchError(`Cannot read path "${raw}": ${e?.message ?? e}`); }
  if (!st.isDirectory() && !st.isFile()) throw new SearchError(`Path "${raw}" is not a file or folder.`);
  try { accessSync(abs, st.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK); } catch { throw new SearchError(`Cannot read ${st.isDirectory() ? "folder" : "file"} "${raw}": permission denied`); }
  return { abs, isDir: st.isDirectory(), raw };
}
function hasUpper(s: string) { return s !== s.toLowerCase(); }
function wireRegex(p: string) {
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "\\" && i + 1 < p.length) {
      const n = p[++i];
      if (n === " " || n === "/" || n === "\t" || n === "\n" || n === "\r") out += "\\x" + n.charCodeAt(0).toString(16).padStart(2, "0");
      else out += "\\" + n;
    } else if (c === " " || c === "/" || c === "\t" || c === "\n" || c === "\r") out += "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0");
    else out += c;
  }
  return out;
}
function escapeRegExp(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function stripRegexDots(p: string) {
  let s = p;
  while (s.startsWith(".*")) s = s.slice(2);
  while (s.length >= 2 && s.endsWith(".*")) {
    let bs = 0; for (let i = s.length - 3; i >= 0 && s[i] === "\\"; i--) bs++;
    if (bs % 2 === 1) break;
    s = s.slice(0, -2);
  }
  return s || p;
}
function makeSpec(args: Args): QuerySpec {
  const texts = list(args.text), regexOriginal = list(args.regex);
  if (!texts.length && !regexOriginal.length) throw new SearchError("Give text or regex to find lines, or files to find files.");
  if (texts.some((p) => p.includes("\n"))) throw new SearchError("Plain text cannot contain a newline; use regex for that.");
  const regexes = regexOriginal.map(stripRegexDots);
  const allPatterns = [...texts, ...regexOriginal];
  const mode = args.case ?? "smart";
  const allLower = allPatterns.every((p) => !hasUpper(p));
  const effectiveCase = mode === "smart" ? (allLower ? "insensitive" : "sensitive") : mode;
  const ins = effectiveCase === "insensitive";
  const fffPatterns = ins ? texts.map((p) => p.toLowerCase()) : texts;
  const inner = regexes.map((p) => `(?:${wireRegex(p)})`).join("|");
  const fffRegex = regexes.length ? (ins ? `(?i:${inner})` : `(?-i:${inner})`) : "";
  return { plainPatterns: texts, regexPatterns: regexes, regexDisplay: regexOriginal, allPatterns, effectiveCase, fffPatterns, fffRegex };
}
function findMatchInLine(line: string, spec: QuerySpec): { start: number; end: number; pattern: string } | undefined {
  const hay = spec.effectiveCase === "insensitive" ? line.toLowerCase() : line;
  for (const p of spec.plainPatterns) {
    const needle = spec.effectiveCase === "insensitive" ? p.toLowerCase() : p;
    const i = hay.indexOf(needle);
    if (i >= 0) return { start: i, end: i + needle.length, pattern: p };
  }
  const flags = spec.effectiveCase === "insensitive" ? "i" : "";
  for (let i = 0; i < spec.regexPatterns.length; i++) {
    const p = spec.regexPatterns[i];
    try { const m = new RegExp(p, flags).exec(line); if (m) return { start: m.index, end: m.index + m[0].length, pattern: spec.regexDisplay[i] ?? p }; } catch {}
  }
  return undefined;
}
function whichMatched(line: string, spec: QuerySpec) { return spec.allPatterns.length > 1 ? findMatchInLine(line, spec)?.pattern : undefined; }
function windowLineBytes(line: string, start: number, end: number, target = 300) {
  const buf = Buffer.from(line, "utf8");
  if (buf.length <= 320) return line;
  const span = Math.max(0, end - start);
  let s: number, e: number;
  if (span >= target) { s = Math.max(0, start); e = Math.min(buf.length, Math.max(end, start + 1)); }
  else { s = Math.max(0, start - Math.floor((target - span) / 2)); e = Math.min(buf.length, s + target); if (e - s < target) s = Math.max(0, e - target); }
  while (s > 0 && (buf[s] & 0xc0) === 0x80) s--;
  while (e < buf.length && (buf[e] & 0xc0) === 0x80) e++;
  return (s > 0 ? "…" : "") + buf.subarray(s, e).toString("utf8") + (e < buf.length ? "…" : "");
}
function charSpanToBytes(line: string, m: { start: number; end: number }) {
  return { start: Buffer.byteLength(line.slice(0, m.start)), end: Buffer.byteLength(line.slice(0, m.end)) };
}
function contextLine(s: string) { return s.length > 300 ? s.slice(0, 300) + "…" : s; }
function globHasMagic(p: string) { return /[*?[\]{}]/.test(p); }
function normPat(p: string) { return p.replace(/^\.\//, "").replace(/^\//, ""); }
function globMatch(pat: string, rel: string) { try { return new Bun.Glob(pat).match(rel); } catch { return false; } }
function pathMatches(rel: string, pat: string): boolean {
  pat = normPat(pat);
  if (!pat) return true;
  if (globHasMagic(pat)) {
    if (pat.includes("/")) return globMatch(pat, rel);
    const segs = rel.split("/");
    return globMatch(pat, segs[segs.length - 1]) || segs.some((s) => globMatch(pat, s));
  }
  if (pat.includes("/")) { const p = pat.replace(/\/$/, ""); return rel === p || rel.startsWith(p + "/"); }
  const segs = rel.split("/");
  return segs[segs.length - 1] === pat || segs.slice(0, -1).includes(pat);
}
function matchesFiles(rel: string, files: string[]) { return !files.length || files.some((p) => pathMatches(rel, p)); }
function matchesExclude(rel: string, exclude: string[]) { return exclude.some((p) => pathMatches(rel, p)); }
function excludeRule(e: string) { return normPat(e); }

const READ_BUF = Buffer.allocUnsafe(140000);
function readInto(fd: number, start: number, len: number): Buffer {
  let off = 0;
  while (off < len) { const n = readSync(fd, READ_BUF, off, len - off, start + off); if (n <= 0) break; off += n; }
  return READ_BUF.subarray(0, off);
}
function locateInPrefix(abs: string, byteOffset: number, spec: QuerySpec) {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r"); const size = fstatSync(fd).size;
    if (byteOffset < 0 || byteOffset >= size) return null;
    const buf = readInto(fd, byteOffset, Math.min(65536, size - byteOffset));
    let nl = -1; for (let i = 0; i < buf.length; i++) if (buf[i] === 10) { nl = i; break; }
    let text = buf.subarray(0, nl >= 0 ? nl : buf.length).toString("utf8"); if (text.endsWith("\r")) text = text.slice(0, -1);
    const m = findMatchInLine(text, spec); if (!m) return null;
    return { startByte: Buffer.byteLength(text.slice(0, m.start)), endByte: Buffer.byteLength(text.slice(0, m.end)), pattern: m.pattern };
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}
function readBoundedPassage(abs: string, lineNumber: number, matchStart: number, matchEnd: number, around: number, spec: QuerySpec, fallback?: string): Passage | null {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r"); const size = fstatSync(fd).size;
    if (matchStart < 0 || matchStart >= size) throw new Error("outside");
    const start = Math.max(0, matchStart - 65536);
    const end = Math.min(size, matchStart + 65536 + Math.min(300, Math.max(0, matchEnd - matchStart)));
    const buf = readInto(fd, start, end - start); const bufLen = buf.length;
    const matchRel = Math.max(0, Math.min(bufLen - 1, matchStart - start));
    const matchEndRel = Math.max(matchRel + 1, Math.min(bufLen, matchEnd - start));
    let lineStartRel = 0, lineStartKnown = start === 0;
    for (let i = matchRel - 1; i >= 0; i--) if (buf[i] === 10) { lineStartRel = i + 1; lineStartKnown = true; break; }
    let lineEndRel = bufLen, lineEndKnown = end === size;
    for (let i = matchEndRel; i < bufLen; i++) if (buf[i] === 10) { lineEndRel = i; lineEndKnown = true; break; }
    const target = 300, span = Math.max(0, matchEndRel - matchRel);
    let ws: number, we: number;
    if (span >= target) { ws = matchRel; we = Math.min(bufLen, matchRel + target); }
    else { ws = Math.max(0, matchRel - Math.floor((target - span) / 2)); we = Math.min(bufLen, ws + target); if (we - ws < target) ws = Math.max(0, we - target); }
    if (lineStartKnown) ws = Math.max(ws, lineStartRel);
    if (lineEndKnown) we = Math.min(we, lineEndRel);
    if (we < ws) we = ws;
    while (ws > 0 && (buf[ws] & 0xc0) === 0x80) ws--;
    while (we < bufLen && (buf[we] & 0xc0) === 0x80) we++;
    const cutBefore = !lineStartKnown || ws > lineStartRel || ws > matchRel;
    const cutAfter = !lineEndKnown || we < lineEndRel || we < matchEndRel;
    const lineText = (cutBefore ? "…" : "") + buf.subarray(ws, we).toString("utf8") + (cutAfter ? "…" : "");
    const ctxText = (a: number, b: number, leadingCut: boolean, trailingCut: boolean) => {
      const MAXC = 1300;
      const piece = buf.subarray(a, Math.min(b, a + MAXC)).toString("utf8");
      let t = contextLine(piece);
      if (leadingCut) t = "…" + t;
      if (trailingCut || b - a > MAXC) t = t + "…";
      return t;
    };
    const before: { line: number; text: string }[] = [];
    if (lineStartKnown && lineStartRel > 0 && around > 0) {
      const bounds: { start: number; end: number; cut: boolean }[] = [];
      let curEnd = lineStartRel - 1;
      for (let n = 0; n < around && curEnd >= 0; n++) {
        let ls = curEnd - 1; while (ls >= 0 && buf[ls] !== 10) ls--;
        const lineStart = ls + 1;
        const cut = ls < 0 && start > 0;
        bounds.unshift({ start: lineStart, end: curEnd, cut });
        if (ls < 0) break;
        curEnd = ls;
      }
      for (let i = 0; i < bounds.length; i++) {
        const b = bounds[i];
        before.push({ line: lineNumber - bounds.length + i, text: ctxText(b.start, b.end, b.cut, b.end - b.start > 1300) });
      }
    }
    const after: { line: number; text: string }[] = [];
    if (lineEndKnown && lineEndRel < bufLen && buf[lineEndRel] === 10 && around > 0) {
      let pos = lineEndRel + 1;
      for (let n = 0; n < around && pos < bufLen; n++) {
        let le = pos; while (le < bufLen && buf[le] !== 10) le++;
        const hasNl = le < bufLen;
        const cut = !hasNl && end < size;
        after.push({ line: lineNumber + 1 + n, text: ctxText(pos, le, false, cut || le - pos > 1300) });
        if (!hasNl) { pos = bufLen; break; }
        pos = le + 1;
      }
      if (pos >= bufLen && end < size && after.length < around) after.push({ line: lineNumber + 1 + after.length, text: "…" });
    }
    return { lineText, before, after };
  } catch {
    if (!fallback) return null;
    const m = findMatchInLine(fallback, spec);
    const span = m ? charSpanToBytes(fallback, m) : { start: 0, end: 0 };
    return { lineText: windowLineBytes(fallback, span.start, span.end), before: [], after: [] };
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

function openFinder(baseAbs: string, ignored: boolean, exclude: string[]) {
  const extraIgnore = [...(ignored ? NOISE : []), ...exclude.map(excludeRule)];
  const r = FileFinder.create({ basePath: baseAbs, ...INIT, extraIgnore, ...(ignored ? { disableGit: true, disableIgnoreFiles: true } : {}) });
  if (!r.ok) throw new SearchError(`Cannot index "${baseAbs}": ${r.error}`);
  const f = r.value;
  try { const w = f.waitForScanBlocking(60000); if (!w.ok) throw new SearchError(`Scan failed for "${baseAbs}": ${w.error}`); if (!w.value) throw new SearchError(`Scan timed out for "${baseAbs}"`); return f; }
  catch (e) { f.destroy(); throw e; }
}
function globAll(f: any, pattern: string, cb: (it: FileItem) => boolean | void) {
  let r = f.glob(pattern, { pageSize: 1000000 });
  if (!r.ok) throw new SearchError(r.error);
  if (r.value.items.length < r.value.totalMatched) {
    const r2 = f.glob(pattern, { pageSize: r.value.totalMatched + 1000 });
    if (r2.ok) r = r2;
  }
  for (const it of r.value.items) if (cb(it) === false) break;
  return { total: r.value.totalMatched, items: r.value.items.length };
}
function fileSearchAll(f: any, query: string, cb: (it: FileItem) => boolean | void) {
  let r = f.fileSearch(query, { pageSize: 1000000 });
  if (!r.ok) throw new SearchError(r.error);
  if (r.value.items.length < r.value.totalMatched) {
    const r2 = f.fileSearch(query, { pageSize: r.value.totalMatched + 1000 });
    if (r2.ok) r = r2;
  }
  for (const it of r.value.items) if (cb(it) === false) break;
  return { total: r.value.totalMatched, items: r.value.items.length };
}
function listBigAndAny(f: any, files: string[], exclude: string[]) {
  const big: string[] = []; const seenBig = new Set<string>(); let anyMatch = false;
  globAll(f, "**", (it) => {
    if (!matchesFiles(it.relativePath, files) || matchesExclude(it.relativePath, exclude)) return;
    anyMatch = true;
    if (it.size > BIG && !seenBig.has(it.relativePath)) { seenBig.add(it.relativePath); big.push(it.relativePath); }
  });
  return { big, anyMatch };
}
function rgSearch(files: string[], spec: QuerySpec, maxCount: number, onHit: (m: { abs: string; line: number; matchStart: number; matchEnd: number }) => boolean): Promise<{ skipped: number; cut: boolean }> {
  return new Promise<{ skipped: number; cut: boolean }>((resolvePromise, reject) => {
    if (!files.length) { resolvePromise({ skipped: 0, cut: false }); return; }
    const args = ["-n", "-b", "-o", "--with-filename", "--field-match-separator", "\t", "--no-config", "--color", "never", "--no-ignore", "--hidden"];
    if (spec.plainPatterns.length && !spec.regexPatterns.length) for (const p of spec.plainPatterns) args.push("-F", "-e", p);
    else {
      for (const p of spec.plainPatterns) args.push("-e", escapeRegExp(p));
      for (const p of spec.regexPatterns) args.push("-e", p);
    }
    if (spec.effectiveCase === "insensitive") args.push("-i");
    args.push("--", ...files);
    const p = spawn("rg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "", err = "", hits = 0, done = false, stopped = false;
    const finish = (res: any) => { if (done) return; done = true; resolvePromise(res); };
    p.stderr.on("data", (d) => (err += d));
    p.stdout.on("data", (chunk) => {
      if (done || stopped) return;
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        let ln = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (ln.endsWith("\r")) ln = ln.slice(0, -1);
        if (!ln) continue;
        const t1 = ln.indexOf("\t"); if (t1 < 0) continue;
        const t2 = ln.indexOf("\t", t1 + 1); if (t2 < 0) continue;
        const t3 = ln.indexOf("\t", t2 + 1); if (t3 < 0) continue;
        const pathText = ln.slice(0, t1);
        const lineNo = Number(ln.slice(t1 + 1, t2));
        const off = Number(ln.slice(t2 + 1, t3));
        const matched = ln.slice(t3 + 1);
        if (!Number.isFinite(lineNo) || !Number.isFinite(off)) continue;
        let abs = pathText; if (!isAbsolute(abs)) abs = resolve(CWD, abs);
        hits++;
        const cont = onHit({ abs, line: lineNo, matchStart: off, matchEnd: off + Buffer.byteLength(matched) });
        if (!cont || hits >= maxCount) { stopped = true; p.kill(); break; }
      }
    });
    p.on("error", (e) => { if (!done) { done = true; reject(new SearchError(`rg failed: ${e.message}`)); } });
    p.on("close", (code) => {
      if (done) return;
      if (stopped) { finish({ skipped: 0, cut: hits >= maxCount }); return; }
      if (code === 2 && /regex parse error|error parsing regex|invalid regex/i.test(err)) { done = true; reject(new SearchError(`Invalid regex: ${err.trim()}`)); return; }
      finish({ skipped: code === 2 && err.trim() && hits === 0 ? 1 : 0, cut: hits >= maxCount });
    });
  });
}
class TextCollector {
  seen = new Set<string>(); skip?: Set<string>; fileMap = new Map<string, { path: string; count: number }>(); kept: Hit[] = []; total = 0; more = false; skipped = 0; cutFiles = new Set<string>();
  constructor(public limit: number) {}
  add(h: Hit): boolean {
    if (this.total >= CEILING) { this.more = true; return false; }
    const k = h.canon + "\0" + h.line;
    if (this.skip?.has(k)) return true;
    if (this.seen.has(k)) return true;
    this.seen.add(k); this.total++;
    const f = this.fileMap.get(h.canon); if (f) f.count++; else this.fileMap.set(h.canon, { path: h.path, count: 1 });
    if (this.kept.length < this.limit) this.kept.push(h);
    if (this.total >= CEILING) { this.more = true; return false; }
    return true;
  }
}
function makeHit(item: any, baseAbs: string, ignored: boolean): Hit {
  const abs = join(baseAbs, item.relativePath);
  const range = item.matchRanges?.[0];
  return { abs, canon: canonOf(abs), rel: item.relativePath, path: toDisplay(abs), line: item.lineNumber, byteOffset: item.byteOffset, col: range?.[0] ?? item.col, endCol: range?.[1], matchStart: range ? item.byteOffset + range[0] : undefined, matchEnd: range ? item.byteOffset + range[1] : undefined, fallback: item.lineContent, ignored };
}
async function rgPositions(abs: string, spec: QuerySpec, lines: Set<number>) {
  const out = new Map<number, { start: number; end: number }>();
  try { await rgSearch([abs], spec, Number.MAX_SAFE_INTEGER, (m) => { if (lines.has(m.line) && !out.has(m.line)) out.set(m.line, { start: m.matchStart, end: m.matchEnd }); return out.size < lines.size; }); } catch {}
  return out;
}
async function scanTextIndex(f: any, baseAbs: string, ignored: boolean, spec: QuerySpec, files: string[], exclude: string[], c: TextCollector, wantNear: boolean) {
  const info = listBigAndAny(f, files, exclude);
  const runFff = (plain: boolean) => {
    let cursor: any = null;
    while (!c.more) {
      const r = plain
        ? f.multiGrep({ patterns: spec.fffPatterns, smartCase: spec.effectiveCase === "insensitive", pageSize: PAGE_SIZE, maxMatchesPerFile: MAX_PER_FILE, cursor: cursor ?? undefined })
        : f.grep(spec.fffRegex, { mode: "regex", smartCase: false, pageSize: PAGE_SIZE, maxMatchesPerFile: MAX_PER_FILE, cursor: cursor ?? undefined });
      if (!r.ok) throw new SearchError(r.error);
      if (!plain && r.value.regexFallbackError) throw new SearchError(`Invalid regex: ${r.value.regexFallbackError}`);
      const counts = new Map<string, number>();
      for (const it of r.value.items) {
        if (!matchesFiles(it.relativePath, files) || matchesExclude(it.relativePath, exclude)) continue;
        counts.set(it.relativePath, (counts.get(it.relativePath) ?? 0) + 1);
        if (!c.add(makeHit(it, baseAbs, ignored))) break;
      }
      for (const [rel, n] of counts) if (n >= MAX_PER_FILE) c.cutFiles.add(canonOf(join(baseAbs, rel)));
      if (c.more || !r.value.nextCursor) break;
      cursor = r.value.nextCursor;
    }
  };
  if (spec.plainPatterns.length) runFff(true);
  if (!c.more && spec.regexPatterns.length) runFff(false);
  if (!c.more && info.big.length) {
    const rem = CEILING - c.total;
    if (rem <= 0) c.more = true;
    else {
      const r = await rgSearch(info.big.map((rel) => join(baseAbs, rel)), spec, rem, (m) => {
        const rel = relative(baseAbs, m.abs).replaceAll("\\", "/");
        const hit: Hit = { abs: m.abs, canon: canonOf(m.abs), rel, path: toDisplay(m.abs), line: m.line, byteOffset: 0, matchStart: m.matchStart, matchEnd: m.matchEnd, ignored };
        return c.add(hit);
      });
      c.skipped += r.skipped; if (r.cut) c.more = true;
    }
  }
  let near: OutMatch[] = [];
  if (wantNear && c.total === 0) {
    const fr = f.grep(spec.allPatterns[0], { mode: "fuzzy", pageSize: 5, maxMatchesPerFile: 2, maxFileSize: BIG });
    if (fr.ok) near = fr.value.items.filter((m: any) => matchesFiles(m.relativePath, files) && !matchesExclude(m.relativePath, exclude)).slice(0, 5).map((m: any) => ({ path: toDisplay(join(baseAbs, m.relativePath)), line: m.lineNumber, text: m.lineContent }));
  }
  return { near, anyMatch: info.anyMatch };
}
function topNoise(baseAbs: string) { let n = 0; for (const p of NOISE) if (existsSync(join(baseAbs, p))) n++; return n; }
function symlinkDirs(baseAbs: string) {
  try { return readdirSync(baseAbs, { withFileTypes: true }).filter((d) => d.isSymbolicLink()).map((d) => d.name).filter((n) => { try { return statSync(join(baseAbs, n)).isDirectory(); } catch { return false; } }); } catch { return []; }
}
function homeHidden() {
  try { return readdirSync(HOME, { withFileTypes: true }).filter((d) => d.name.startsWith(".") && (d.isDirectory() || (d.isSymbolicLink() && (() => { try { return statSync(join(HOME, d.name)).isDirectory(); } catch { return false; } })()))).map((d) => d.name).sort(); } catch { return []; }
}
function addLeftOut(list: LeftOut[], e: LeftOut) { const x = list.find((y) => y.what === e.what && y.how === e.how); if (x) x.count += e.count; else list.push({ ...e }); }

function orderHits(hits: Hit[]) {
  const order: string[] = []; const map = new Map<string, Hit[]>();
  for (const h of hits) { let a = map.get(h.canon); if (!a) { a = []; map.set(h.canon, a); order.push(h.canon); } a.push(h); }
  const out: Hit[] = [];
  for (const k of order) { const a = map.get(k)!; a.sort((x, y) => x.line - y.line); const path = a[0].path; for (const h of a) { h.path = path; out.push(h); } }
  return out;
}
function defaultAround(n: number) { return n <= 3 ? 20 : n <= 10 ? 6 : n <= 25 ? 2 : 1; }
function renderPassages(hits: Hit[], passages: Map<Hit, Passage>, around: number) {
  const lines: string[] = []; let lastPath = ""; let needBlank = false;
  let i = 0;
  while (i < hits.length) {
    const path = hits[i].path; let j = i; while (j < hits.length && hits[j].path === path) j++;
    const fileHits = hits.slice(i, j);
    let k = 0;
    while (k < fileHits.length) {
      let end = k + 1;
      while (end < fileHits.length && fileHits[end].line <= fileHits[end - 1].line + Math.max(1, around * 2)) end++;
      const cluster = fileHits.slice(k, end);
      const map = new Map<number, { text: string; matched: boolean }>();
      for (const h of cluster) {
        const p = passages.get(h);
        if (!p) { map.set(h.line, { text: h.fallback ?? "", matched: true }); continue; }
        const before = around > 0 ? p.before.slice(Math.max(0, p.before.length - around)) : [];
        const after = around > 0 ? p.after.slice(0, around) : [];
        for (const b of before) if (!map.has(b.line)) map.set(b.line, { text: b.text, matched: false });
        map.set(h.line, { text: p.lineText ?? p.full, matched: true });
        for (const a of after) if (!map.has(a.line)) map.set(a.line, { text: a.text, matched: false });
      }
      const minLine = Math.min(...cluster.map((h) => h.line)) - around;
      const maxLine = Math.max(...cluster.map((h) => h.line)) + around;
      if (path !== lastPath) { if (needBlank) lines.push(""); lines.push(path + (fileHits.some((h) => h.ignored) ? "  [ignored]" : "")); lastPath = path; needBlank = false; }
      else if (needBlank) { lines.push(""); needBlank = false; }
      for (let l = minLine; l <= maxLine; l++) {
        const x = map.get(l); if (!x) continue;
        lines.push(x.matched ? `  ${l}: ${x.text}` : `  ${l}- ${x.text}`);
      }
      needBlank = true; k = end;
    }
    i = j;
  }
  return lines.join("\n");
}
function leftOutText(entries: LeftOut[]) {
  return entries.map((e) => `left out: ${e.what}${e.count > 0 ? ` (${e.count})` : ""} — ${e.how}`);
}

async function searchText(args: Args, spec: QuerySpec, inputs: ResolvedIn[], files: string[], exclude: string[], aroundArg: number | undefined, limit: number, ignoredArg: boolean | undefined) {
  const normal = new TextCollector(limit), ign = new TextCollector(limit);
  ign.skip = normal.seen;
  const includeIgnored = ignoredArg !== false;
  const leftOut: LeftOut[] = []; const nearAll: OutMatch[] = []; let anyMatch = false; let skipped = 0; let skippedIgnored = false;
  const symlinks: string[] = []; let noise = 0; let homeHiddenNames: string[] = []; const dirInputs: ResolvedIn[] = [];
  for (const inp of inputs) {
    if (!inp.isDir) {
      const rel = inp.abs.split("/").pop() ?? inp.abs;
      const ok = matchesFiles(rel, files) && !matchesExclude(rel, exclude);
      anyMatch ||= ok;
      if (ok) {
        const r = await rgSearch([inp.abs], spec, CEILING, (m) => normal.add({ abs: m.abs, canon: canonOf(m.abs), rel, path: toDisplay(m.abs), line: m.line, byteOffset: 0, matchStart: m.matchStart, matchEnd: m.matchEnd }));
        skipped += r.skipped; if (r.cut) normal.more = true;
      }
      continue;
    }
    const isHome = resolve(inp.abs) === resolve(HOME);
    if (isHome && ignoredArg === true) throw new SearchError("Refusing ignored:true on home. Name a folder in in instead, such as a sample project.");
    if (isHome) homeHiddenNames = homeHidden();
    else { noise += topNoise(inp.abs); for (const s of symlinkDirs(inp.abs)) if (!symlinks.includes(s)) symlinks.push(s); dirInputs.push(inp); }
    const f = openFinder(inp.abs, false, exclude);
    try { const r = await scanTextIndex(f, inp.abs, false, spec, files, exclude, normal, true); anyMatch ||= r.anyMatch; nearAll.push(...r.near); } finally { f.destroy(); }
  }
  if (normal.more) { if (dirInputs.length) skippedIgnored = true; }
  else {
    for (const inp of dirInputs) {
      const f2 = openFinder(inp.abs, true, exclude);
      try { const r = await scanTextIndex(f2, inp.abs, true, spec, files, exclude, ign, false); anyMatch ||= r.anyMatch; } finally { f2.destroy(); }
    }
  }
  const showIgn = includeIgnored && ign.total > 0;
  const notes: string[] = [];
  if (normal.total === 0 && showIgn) notes.push(`Nothing found in tracked files; showing ${ign.total} hit(s) from git-ignored/hidden files.`);
  if (!includeIgnored && ign.total > 0) addLeftOut(leftOut, { what: "matches in git-ignored or hidden files", count: ign.total, how: "left out because ignored: false" });
  if (skippedIgnored) addLeftOut(leftOut, { what: "git-ignored or hidden files not counted", count: 0, how: "the line ceiling was reached" });
  if (homeHiddenNames.length) addLeftOut(leftOut, { what: `hidden folders not searched: ${homeHiddenNames.join(", ")}`, count: homeHiddenNames.length, how: "name one in `in`" });
  if (skipped) addLeftOut(leftOut, { what: "files unreadable or changed while searching", count: skipped, how: "skipped" });
  const cutSet = new Set([...normal.cutFiles, ...(showIgn ? ign.cutFiles : [])]);
  const hitCeiling = normal.more || (showIgn && ign.more);
  const moreOut = hitCeiling || cutSet.size > 0;
  if (cutSet.size > 0) addLeftOut(leftOut, { what: `matches cut at ${MAX_PER_FILE} per file`, count: cutSet.size, how: "narrow with files or more text" });
  const total = normal.total + (showIgn ? ign.total : 0);
  const totalFiles = normal.fileMap.size + (showIgn ? ign.fileMap.size : 0);
  if (total === 0) {
    if (files.length && !anyMatch) { notes.push(`No indexed file fits files filter: ${files.join(", ")}.`); addLeftOut(leftOut, { what: `files filter matched no indexed files: ${files.join(", ")}`, count: 0, how: "check the files pattern" }); }
    if (noise > 0) addLeftOut(leftOut, { what: "node_modules, .git, target/debug, target/release, .venv, __pycache__", count: noise, how: "not searched; name one in `in`" });
    else addLeftOut(leftOut, { what: "node_modules, .git, target/debug, target/release, .venv, __pycache__", count: 0, how: "not searched; name one in `in`" });
    addLeftOut(leftOut, { what: "binary files", count: 0, how: "skipped by fff and rg" });
    if (symlinks.length) addLeftOut(leftOut, { what: `linked folders not followed: ${symlinks.join(", ")}`, count: symlinks.length, how: "name one in `in`" });
  }
  let nTake = normal.kept.length, iTake = showIgn ? ign.kept.length : 0;
  if (showIgn && normal.kept.length && ign.kept.length) {
    nTake = Math.min(normal.kept.length, Math.ceil(limit / 2));
    iTake = Math.min(ign.kept.length, Math.floor(limit / 2));
    let rem = limit - nTake - iTake;
    if (rem > 0) { const addI = Math.min(rem, ign.kept.length - iTake); iTake += addI; rem -= addI; const addN = Math.min(rem, normal.kept.length - nTake); nTake += addN; }
  } else if (showIgn && !normal.kept.length) { nTake = 0; iTake = Math.min(ign.kept.length, limit); }
  else { nTake = Math.min(normal.kept.length, limit); iTake = 0; }
  const kept = orderHits([...normal.kept.slice(0, nTake), ...ign.kept.slice(0, iTake)]);
  const fileCounts = new Map<string, { path: string; count: number; ignored: boolean }>();
  for (const [k, v] of normal.fileMap) fileCounts.set(k, { path: v.path, count: v.count, ignored: false });
  if (showIgn) for (const [k, v] of ign.fileMap) { const ex = fileCounts.get(k); if (ex) { ex.count += v.count; ex.ignored = false; } else fileCounts.set(k, { path: v.path, count: v.count, ignored: true }); }
  const fileList = [...fileCounts.values()].sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1)).slice(0, MAX_FILES).map((f) => ({ path: f.path, count: f.count, ...(f.ignored ? { ignored: true } : {}) }));
  const initialAround = aroundArg !== undefined ? Math.max(0, Math.floor(aroundArg)) : defaultAround(kept.length);
  const resolved = new Map<Hit, { start: number; end: number }>();
  const needRg = new Map<string, Set<number>>();
  for (const h of kept) {
    if (h.matchStart !== undefined && h.matchEnd !== undefined) { resolved.set(h, { start: h.matchStart, end: h.matchEnd }); continue; }
    const found = locateInPrefix(h.abs, h.byteOffset, spec);
    if (found) resolved.set(h, { start: h.byteOffset + found.startByte, end: h.byteOffset + found.endByte });
    else { let set = needRg.get(h.abs); if (!set) { set = new Set(); needRg.set(h.abs, set); } set.add(h.line); }
  }
  for (const [abs, linesNeeded] of needRg) {
    const pos = await rgPositions(abs, spec, linesNeeded);
    for (const h of kept) if (h.abs === abs && linesNeeded.has(h.line) && !resolved.has(h)) {
      const p = pos.get(h.line);
      if (p) resolved.set(h, { start: p.start, end: p.end });
      else resolved.set(h, { start: h.byteOffset + (h.col ?? 0), end: h.byteOffset + (h.col ?? 0) + 1 });
    }
  }
  const passages = new Map<Hit, Passage>();
  for (const h of kept) { const r = resolved.get(h)!; const p = readBoundedPassage(h.abs, h.line, r.start, r.end, initialAround, spec, h.fallback); if (p) passages.set(h, p); }
  const outMatches: OutMatch[] = kept.map((h) => {
    const p = passages.get(h);
    let text = "";
    if (!p && h.fallback) { const fm = findMatchInLine(h.fallback, spec); const fs = fm ? charSpanToBytes(h.fallback, fm) : { start: 0, end: 0 }; text = windowLineBytes(h.fallback, fs.start, fs.end); }
    let matched: string | undefined;
    if (p) { text = p.lineText; matched = findMatchInLine(p.lineText, spec)?.pattern; p.matched = matched; }
    return { path: h.path, line: h.line, text, ...(matched ? { matched } : {}), ...(h.ignored ? { ignored: true } : {}) };
  });
  const near = total === 0 && nearAll.length ? nearAll.slice(0, 5) : [];
  const truncated = total > kept.length || moreOut;
  const buildLines = (textHits: Hit[], around: number, cutNote?: string, filesMax = 30) => {
    const out: string[] = [...notes];
    if (!textHits.length) {
      out.push("No matches.");
      if (near.length) { out.push("Near matches (fuzzy, not exact):"); for (const m of near) out.push(`${m.path}:${m.line}: ${m.text}`); }
    } else {
      out.push(renderPassages(textHits, passages, around));
      if (fileCounts.size > 1 && filesMax > 0) {
        const shown = fileList.slice(0, filesMax);
        out.push("", fileCounts.size > shown.length ? `files (${shown.length} of ${fileCounts.size}, most hits first):` : "files:");
        for (const f of shown) out.push(`  ${f.path}${f.ignored ? "  [ignored]" : ""} (${f.count})`);
        if (fileCounts.size > shown.length) out.push(`  … and ${fileCounts.size - shown.length} more`);
      }
      if (truncated) {
        const totalStr = moreOut ? (hitCeiling ? `more than ${CEILING}` : `more than ${total}`) : String(total);
        out.push("", `… showing ${kept.length} of ${totalStr} matching lines in ${totalFiles} ${totalFiles === 1 ? "file" : "files"}.`);
      }
    }
    if (cutNote) out.push("", cutNote);
    if (leftOut.length) out.push("", ...leftOutText(leftOut));
    return out;
  };
  let around = initialAround;
  let lines = buildLines(kept, around);
  if (aroundArg === undefined) {
    while (around > 0 && lines.join("\n").length > TARGET_CHARS) { around = around <= 2 ? around - 1 : Math.floor(around / 2); lines = buildLines(kept, around); }
  }
  let cutNote: string | undefined;
  if (lines.join("\n").length > TEXT_CAP) {
    const originalAround = around;
    while (around > 0 && lines.join("\n").length > TEXT_CAP) { around = around <= 2 ? around - 1 : Math.floor(around / 2); lines = buildLines(kept, around); }
    if (around !== originalAround) cutNote = `… text cut: around reduced from ${originalAround} to ${around}.`;
    if (lines.join("\n").length > TEXT_CAP) {
      let lo = 1, hi = kept.length, best = 0, bestLines: string[] = [];
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const note = `… text cut: passages for ${mid} of ${kept.length} returned hits (structuredContent has all ${kept.length}; ${total} matching lines total).${cutNote ? " " + cutNote : ""}`;
        const cand = buildLines(kept.slice(0, mid), around, note);
        if (cand.join("\n").length <= TEXT_CAP) { best = mid; bestLines = cand; lo = mid + 1; } else hi = mid - 1;
      }
      if (best === 0 && kept.length > 0) {
        const note = `… text cut: passages for 1 of ${kept.length} returned hits (structuredContent has all ${kept.length}; ${total} matching lines total).`;
        bestLines = buildLines(kept.slice(0, 1), 0, note);
        if (bestLines.join("\n").length > TEXT_CAP) bestLines = buildLines(kept.slice(0, 1), 0, note, 0);
      }
      lines = bestLines;
    } else if (cutNote) {
      lines = buildLines(kept, around, cutNote);
    }
  }
  const structured: any = {
    matches: outMatches,
    files: fileList,
    total,
    totalFiles,
    ...(notes.length ? { note: notes.join(" ") } : {}),
    ...(moreOut ? { more: true } : {}),
    ...(near.length ? { near: { label: "fuzzy grep", matches: near } } : {}),
    leftOut,
  };
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: structured };
}

class FileCollector {
  seen = new Set<string>(); skip?: Set<string>; kept: FileHit[] = []; keptByCanon = new Map<string, FileHit>(); total = 0; more = false;
  constructor(public limit: number) {}
  add(abs: string, item: FileItem, ignored: boolean, exact = false): boolean {
    if (this.total >= CEILING) { this.more = true; return false; }
    const canon = canonOf(abs);
    if (this.skip?.has(canon)) return true;
    if (this.seen.has(canon)) { const k = this.keptByCanon.get(canon); if (k) { if (k.ignored && !ignored) k.ignored = false; if (exact) k.exact = true; } return true; }
    this.seen.add(canon); this.total++;
    if (this.kept.length < this.limit) { const h: FileHit = { abs, canon, item, ignored, exact }; this.kept.push(h); this.keptByCanon.set(canon, h); }
    if (this.total >= CEILING) { this.more = true; return false; }
    return true;
  }
  list() { return this.kept; }
}
function nameContains(item: FileItem, q: string, insensitive: boolean) {
  const hay = insensitive ? item.fileName.toLowerCase() + "\0" + item.relativePath.toLowerCase() : item.fileName + "\0" + item.relativePath;
  const needle = insensitive ? q.toLowerCase() : q;
  return hay.includes(needle);
}
async function searchFiles(args: Args, inputs: ResolvedIn[], files: string[], exclude: string[], limit: number, ignoredArg: boolean | undefined) {
  const normal = new FileCollector(limit), ign = new FileCollector(limit);
  ign.skip = normal.seen;
  const includeIgnored = ignoredArg !== false;
  const leftOut: LeftOut[] = []; const nearAll: OutFile[] = []; const notes: string[] = [];
  const globs = files.filter(globHasMagic); const plains = files.filter((x) => !globHasMagic(x));
  const useGlobs = files.length === 0 ? ["**"] : globs;
  let anyMatch = false; let noise = 0; let skippedIgnoredFiles = false;
  const symlinks: string[] = []; let homeHiddenNames: string[] = []; const dirInputs: ResolvedIn[] = [];
  const plainInsensitive = (args.case ?? "smart") === "insensitive" || ((args.case ?? "smart") === "smart" && plains.every((p) => !hasUpper(p)));
  const scanGlobs = (inp: ResolvedIn, ignoredIndex: boolean, target: FileCollector, mark: boolean) => {
    const f = openFinder(inp.abs, ignoredIndex, exclude);
    try {
      for (const g of useGlobs) {
        globAll(f, normPat(g), (it) => {
          anyMatch = true;
          const rel = it.relativePath; if (matchesExclude(rel, exclude)) return true;
          return target.add(join(inp.abs, rel), it, mark);
        });
        if (target.more) break;
      }
    } finally { f.destroy(); }
  };
  const scanPlain = (inp: ResolvedIn, ignoredIndex: boolean, target: FileCollector, mark: boolean, fuzzyOut: boolean) => {
    const f = openFinder(inp.abs, ignoredIndex, exclude);
    try {
      for (const q of plains) {
        fileSearchAll(f, q, (it) => {
          const rel = it.relativePath; if (matchesExclude(rel, exclude)) return true;
          const exact = it.fileName.toLowerCase() === q.toLowerCase();
          if (nameContains(it, q, plainInsensitive)) { anyMatch = true; return target.add(join(inp.abs, rel), it, mark, exact); }
          if (fuzzyOut && nearAll.length < 5) { const abs = join(inp.abs, rel); nearAll.push({ path: toDisplay(abs), size: it.size, modified: it.modified, ...(mark ? { ignored: true } : {}) }); }
          return true;
        });
        if (target.more) break;
      }
    } finally { f.destroy(); }
  };
  for (const inp of inputs) {
    if (!inp.isDir) {
      const rel = inp.abs.split("/").pop() ?? inp.abs;
      const ok = matchesFiles(rel, files) && !matchesExclude(rel, exclude); anyMatch ||= ok;
      if (ok) {
        let st; try { st = statSync(inp.abs); } catch { continue; }
        normal.add(inp.abs, { relativePath: rel, fileName: rel, size: st.size, modified: Math.floor(st.mtimeMs / 1000) }, false, plains.some((q) => nameContains({ relativePath: rel, fileName: rel, size: 0, modified: 0 }, q, plainInsensitive)));
      }
      continue;
    }
    const isHome = resolve(inp.abs) === resolve(HOME);
    if (isHome && ignoredArg === true) throw new SearchError("Refusing ignored:true on home. Name a folder in in instead, such as a sample project.");
    if (isHome) homeHiddenNames = homeHidden();
    else { noise += topNoise(inp.abs); for (const s of symlinkDirs(inp.abs)) if (!symlinks.includes(s)) symlinks.push(s); dirInputs.push(inp); }
    if (useGlobs.length) scanGlobs(inp, false, normal, false);
    if (plains.length) scanPlain(inp, false, normal, false, true);
  }
  if (normal.more) { if (dirInputs.length) skippedIgnoredFiles = true; }
  else {
    for (const inp of dirInputs) {
      if (useGlobs.length) scanGlobs(inp, true, ign, true);
      if (plains.length) scanPlain(inp, true, ign, true, false);
    }
  }
  const showIgn = includeIgnored && ign.total > 0;
  const total = normal.total + (showIgn ? ign.total : 0);
  const more = normal.more || (showIgn && ign.more);
  if (normal.total === 0 && showIgn) notes.push(`Nothing found in tracked files; showing ${ign.total} file(s) from git-ignored/hidden files.`);
  if (!includeIgnored && ign.total > 0) addLeftOut(leftOut, { what: "files in git-ignored or hidden folders", count: ign.total, how: "left out because ignored: false" });
  if (skippedIgnoredFiles) addLeftOut(leftOut, { what: "git-ignored or hidden files not counted", count: 0, how: "the file ceiling was reached" });
  if (homeHiddenNames.length) addLeftOut(leftOut, { what: `hidden folders not searched: ${homeHiddenNames.join(", ")}`, count: homeHiddenNames.length, how: "name one in `in`" });
  if (total === 0) {
    if (useGlobs.length && !anyMatch) { notes.push(`No indexed file fits files filter: ${files.join(", ")}.`); addLeftOut(leftOut, { what: `files filter matched no indexed files: ${files.join(", ")}`, count: 0, how: "check the files pattern" }); }
    addLeftOut(leftOut, { what: "node_modules, .git, target/debug, target/release, .venv, __pycache__", count: noise, how: "not searched; name one in `in`" });
    if (symlinks.length) addLeftOut(leftOut, { what: `linked folders not followed: ${symlinks.join(", ")}`, count: symlinks.length, how: "name one in `in`" });
  }
  let nTake = normal.kept.length, iTake = showIgn ? ign.kept.length : 0;
  if (showIgn && normal.kept.length && ign.kept.length) {
    nTake = Math.min(normal.kept.length, Math.ceil(limit / 2));
    iTake = Math.min(ign.kept.length, Math.floor(limit / 2));
    let rem = limit - nTake - iTake;
    if (rem > 0) { const addI = Math.min(rem, ign.kept.length - iTake); iTake += addI; rem -= addI; const addN = Math.min(rem, normal.kept.length - nTake); nTake += addN; }
  } else if (showIgn && !normal.kept.length) { nTake = 0; iTake = Math.min(ign.kept.length, limit); }
  else { nTake = Math.min(normal.kept.length, limit); iTake = 0; }
  const normalSorted = normal.kept.slice(0, nTake).sort((a, b) => (a.exact === b.exact ? 0 : a.exact ? -1 : 1));
  const ignSorted = ign.kept.slice(0, iTake).sort((a, b) => (a.exact === b.exact ? 0 : a.exact ? -1 : 1));
  const combined = [...normalSorted, ...ignSorted];
  const outFiles: OutFile[] = combined.slice(0, limit).map((f) => ({ path: toDisplay(f.abs), size: f.item.size, modified: f.item.modified, ...(f.ignored ? { ignored: true } : {}) }));
  const near = total === 0 ? nearAll.slice(0, 5) : [];
  const lines: string[] = [...notes];
  if (!outFiles.length) {
    lines.push("No files.");
    if (near.length) { lines.push("Near matches (fuzzy, not exact):"); for (const f of near) lines.push(f.path + (f.ignored ? " [ignored]" : "")); }
  } else {
    for (const f of outFiles) lines.push(`${f.path}  ${f.size}B  ${new Date(f.modified * 1000).toISOString()}${f.ignored ? "  [ignored]" : ""}`);
    if (total > outFiles.length || more) lines.push("", `… showing ${outFiles.length} of ${more ? `more than ${total}` : total} files.`);
    if (near.length) { lines.push("", "Near matches (fuzzy, not exact):", ...near.map((f) => f.path + (f.ignored ? " [ignored]" : ""))); }
  }
  if (leftOut.length) lines.push("", ...leftOutText(leftOut));
  const structured: any = { files: outFiles, total, ...(notes.length ? { note: notes.join(" ") } : {}), ...(more ? { more: true } : {}), ...(near.length ? { near: { label: "fuzzy file search", files: near } } : {}), leftOut };
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: structured };
}

async function search(args: Args) {
  const aroundArg = args.around === undefined ? undefined : Math.max(0, Math.floor(args.around));
  const limit = Math.min(1000, Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT)));
  const ignoredArg = args.ignored;
  const files = list(args.files), exclude = list(args.exclude), inList = list(args.in);
  const inputs = (inList.length ? inList : ["."]).map(resolveIn);
  const hasQuery = list(args.text).length > 0 || list(args.regex).length > 0;
  if (hasQuery) return searchText(args, makeSpec(args), inputs, files, exclude, aroundArg, limit, ignoredArg);
  return searchFiles(args, inputs, files, exclude, limit, ignoredArg);
}

async function runWorker() {
  const args = JSON.parse(readFileSync(0, "utf8") || "{}") as Args;
  try {
    const mod = await import("@ff-labs/fff-bun");
    FileFinder = mod.FileFinder;
    return await search(args);
  } catch (e: any) {
    return { isError: true, content: [{ type: "text", text: e instanceof SearchError ? e.message : `Search failed: ${e?.message ?? e}` }] };
  }
}

if (process.argv.includes("--worker")) {
  const result = await runWorker();
  const data = Buffer.from(JSON.stringify(result));
  let off = 0;
  while (off < data.length) off += writeSync(1, data, off, data.length - off);
  process.exit(0);
}

const TOOL = JSON.parse(readFileSync(new URL("./tool.json", import.meta.url), "utf8"));
const server = new Server({ name: TOOL.name, version: "3.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: TOOL.name, description: TOOL.description + " MCP: result.content has the readable passages; result.structuredContent has path, line, text, ignored, totals, per-file counts and leftOut.", inputSchema: TOOL.inputSchema, outputSchema: TOOL.outputSchema }],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "search") return { isError: true, content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }] };
  return await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["run", import.meta.path, "--worker"], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => resolvePromise({ isError: true, content: [{ type: "text", text: `Search worker failed to start: ${e.message}` }] }));
    child.on("close", (code, signal) => {
      try {
        const parsed = JSON.parse(out);
        resolvePromise(parsed);
      } catch {
        const tail = err.trim().slice(-300);
        resolvePromise({ isError: true, content: [{ type: "text", text: `Search worker failed (${signal ?? "exit " + code}): ${tail || "no output"}` }] });
      }
    });
    child.stdin.end(JSON.stringify(req.params.arguments ?? {}));
  });
});

await server.connect(new StdioServerTransport());
