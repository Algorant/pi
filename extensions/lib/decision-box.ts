import { createHash } from "node:crypto";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { blendOver, fgCopper, fgOchre, rgbOf } from "./colors.ts";

/**
 * Quiet Decision box.
 *
 * The question and options of a `## Decision` section are drawn as a thin
 * outlined box. Display only: the stored reply and the model context are
 * unchanged, and the authoring form reads as ordinary Markdown on every other
 * surface:
 *
 *   ## Decision
 *
 *   Whatever he needs to know first: text, lists, a table, `### Background`.
 *
 *   How do you want to try the quiet style?
 *
 *   - **A. One temporary sample tab** (recommended) — Close it to undo.
 *   - **B. Turn it on for all desktop Pis** — One revert undoes it.
 *
 * The options start at the first bullet lettered A; two or more lettered
 * bullets make a box, each taking the letter of its place. They are read by letter, title and dash, and whatever else
 * is in the words is simply shown. The question is the last paragraph before
 * option A; what stands before it stays ordinary text. A section without
 * options keeps its ordinary meaning (the quiet `## Decision` heading).
 *
 * Box rows are exactly `width` cells (non-breaking spaces plus Markdown hard
 * breaks, the same method as the `## Word` rule), so Pi never re-wraps them.
 *
 * The same parser makes the card in Review (../pi-tools/decisions.ts), and the
 * box shows what became of it (./decision-state.ts).
 */

const HEADING_RE = /^##[ \t]+Decision[ \t]*$/;
// A heading that ends the section; `###` and below belong to it.
const SECTION_END_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;
const ANY_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
// A fence-like line at a Markdown heading's indent. Full fence pairing is
// handled by scanMarkdownCode, not by matching one delimiter at a time.
const FENCE_LIKE_RE = /^ {0,3}(?:`{3,}|~{3,})/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4,}|\t)/;
const LIST_RE = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]/;
const BULLET_RE = /^[-*+][ \t]/;
// `- **A. Title** rest`, or without the bold around the title.
const BOLD_OPTION_RE = /^[-*+][ \t]+\*\*([A-Z])[.)][ \t]+(.+?)\*\*(.*)$/;
const BARE_OPTION_RE = /^[-*+][ \t]+(\*\*)?([A-Z])[.)]\1[ \t]+(.*)$/;
const RECOMMENDED_RE = /[*_]*\(recommended\)[*_]*/i;
const RECOMMENDED_AT_END_RE = /[*_]*\(recommended\)[*_]*\.?$/i;
const DASH_RE = /—|[ \t](?:–|--?)(?=[ \t])/;
const LEADING_DASH_RE = /^[ \t]*(?:—|–|--?(?=[ \t])|[:,])?[ \t]*/;
const NO_QUESTION = "Which one?";
// Code, escape, pill, link, autolink, bold, strike, italic: what is drawn without its marks.
const INLINE_RE =
  /(`+)(.+?)\1|\\([!-/:-@[-`{-~])|\[\[([^\]\n]+)\]\]|!?\[((?:[^[\]\n]|\[[^\]\n]*\])*)\]\((?:[^()\s]|\([^()\s]*\))*(?:[ \t]+"[^"\n]*")?\)|<((?:https?:\/\/|mailto:)[^>\s]+)>|\*\*(?=\S)(.+?)(?<=\S)\*\*|~~(?=\S)(.+?)(?<=\S)~~|(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![\w*])|(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g;
const MIN_WIDTH = 24;
const NBSP = "\u00A0";
// Also what would turn a bare address into a link, whose URL Pi may print beside it.
const MD_SPECIAL_RE = /[\\`*_\[\]<>&~]|(?<=https?|ftp):|(?<=www)\.|@/gi;

interface Option {
  letter: string;
  title: string;
  recommended: boolean;
  consequence: string;
}

interface Block {
  start: number; // the heading
  ask: number; // first line of the question; what stands before it is ordinary text
  end: number; // exclusive
  question: string;
  options: Option[];
}

export interface Paragraph {
  kind: "text" | "list" | "table" | "code" | "heading" | "quote";
  start: number;
  end: number; // exclusive
}

/** The paragraphs of `lines`; a list, table, fence or heading is one of its own. */
export function paragraphs(lines: string[]): Paragraph[] {
  const { code } = scanMarkdownCode(lines);
  const found: Paragraph[] = [];
  let gap = true;
  lines.forEach((line, at) => {
    if (!code[at] && !line.trim()) {
      gap = true;
      return;
    }
    const last = found.at(-1);
    let kind: Paragraph["kind"] = code[at]
      ? "code"
      : ANY_HEADING_RE.test(line)
        ? "heading"
        : LIST_RE.test(line)
          ? "list"
          : /^ {0,3}\|/.test(line)
            ? "table"
            : /^ {0,3}>/.test(line)
              ? "quote"
              : "text";
    // Indented or glued lines go on with the list item above.
    if (last?.kind === "list" && (/^[ \t]/.test(line) || (!gap && kind === "text"))) kind = "list";
    if (last && last.kind === kind && kind !== "heading" && (!gap || kind === "list")) last.end = at + 1;
    else found.push({ kind, start: at, end: at + 1 });
    gap = false;
  });
  return found;
}

/** The option a bullet line holds, when it is lettered. */
function readOption(line: string): Option | undefined {
  const bold = BOLD_OPTION_RE.exec(line);
  let letter: string, title: string, rest: string;
  if (bold) [, letter, title, rest] = bold;
  else {
    const bare = BARE_OPTION_RE.exec(line);
    if (!bare) return undefined;
    letter = bare[2];
    const dash = DASH_RE.exec(bare[3]);
    title = dash ? bare[3].slice(0, dash.index) : bare[3];
    rest = dash ? bare[3].slice(dash.index) : "";
  }
  const after = RECOMMENDED_RE.exec(rest);
  const marked = after !== null && !rest.slice(0, after.index).trim();
  if (marked) rest = rest.slice(after.index + after[0].length);
  const recommended = marked || RECOMMENDED_RE.test(title);
  title = title.replace(RECOMMENDED_RE, "").replace(/[ \t]*[—–:]?[ \t]*$/, "").trim();
  if (!title) return undefined;
  return { letter, title, recommended, consequence: rest.replace(LEADING_DASH_RE, "").trim() };
}

/** The line after the section that starts at lines[start]. */
function sectionEnd(lines: string[], code: boolean[], start: number): number {
  let end = start + 1;
  while (end < lines.length && (code[end] || !SECTION_END_RE.test(lines[end]))) end++;
  return end;
}

/** The options of the list that starts at lines[first], a bullet lettered A. */
function optionsFrom(lines: string[], code: boolean[], first: number, limit: number): { options: Option[]; end: number } {
  const options: Option[] = [];
  let end = first;
  let gap = false;
  // Other bullets of the same list, part of it only when a lettered one follows.
  let between: string[] = [];
  for (let i = first; i < limit; i++) {
    const line = lines[i];
    if (!line.trim()) {
      gap = true;
      continue;
    }
    const option = code[i] ? undefined : readOption(line);
    const last = options.at(-1);
    // Every further lettered bullet is the next option, whatever its letter says.
    if (option && (last || option.letter === "A")) {
      if (between.length) last!.consequence = [last!.consequence, ...between].join(" ").trim();
      between = [];
      options.push({ ...option, letter: String.fromCharCode(65 + options.length) });
    }
    // Indented lines, and lines glued to an option, are more of it.
    else if (last && !between.length && (/^[ \t]{2,}/.test(line) || (!gap && !LIST_RE.test(line) && !ANY_HEADING_RE.test(line) && !FENCE_LIKE_RE.test(line))))
      last.consequence = `${last.consequence} ${line.trim()}`.trim();
    else if (last && (BULLET_RE.test(line) || (between.length && /^[ \t]/.test(line)))) {
      between.push(line.trim());
      gap = false;
      continue;
    } else break;
    gap = false;
    end = i + 1;
  }
  return { options, end };
}

/** Parse the Decision block that starts at lines[start], or undefined when it has no options. */
function parseBlock(lines: string[], code: boolean[], start: number): Block | undefined {
  const limit = sectionEnd(lines, code, start);
  // A bullet that only happens to begin "A." has no second option after it: go on to the next.
  let first = start + 1;
  let options: Option[] = [];
  let end = first;
  for (; first < limit; first++) {
    if (code[first] || readOption(lines[first])?.letter !== "A") continue;
    ({ options, end } = optionsFrom(lines, code, first, limit));
    if (options.length > 1) break;
  }
  if (options.length < 2) return undefined;
  for (const option of options) {
    const marked = RECOMMENDED_AT_END_RE.exec(option.consequence);
    if (!marked) continue;
    option.consequence = option.consequence.slice(0, marked.index).trim();
    option.recommended = true;
  }

  const above = lines.slice(start + 1, first);
  const asked = paragraphs(above).at(-1);
  const question = asked?.kind === "text" ? asked : undefined;
  return {
    start,
    ask: question ? start + 1 + question.start : first,
    end,
    question: question ? above.slice(question.start, question.end).map((line) => line.trim()).join(" ") : NO_QUESTION,
    options,
  };
}

function findBlock(lines: string[]): Block | undefined {
  const { code } = scanMarkdownCode(lines);
  for (let i = 0; i < lines.length; i++) {
    if (code[i] || !HEADING_RE.test(lines[i])) continue;
    const block = parseBlock(lines, code, i);
    if (block) return block;
  }
  return undefined;
}

export interface ReadDecision {
  question: string;
  options: { title: string; why: string; recommended?: true }[];
  /** Lines of the whole section, heading included. */
  start: number;
  end: number;
  /** First line of the question; the lines between the heading and it are the card's own text. */
  ask: number;
  /** False when it has no options: no buttons, no box. */
  readable: boolean;
}

/** Every `## Decision` of a reply, also one without options. */
export function readDecisions(markdown: string): ReadDecision[] {
  const lines = markdown.split("\n");
  const { code } = scanMarkdownCode(lines);
  const found: ReadDecision[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (code[i] || !HEADING_RE.test(lines[i])) continue;
    const block = parseBlock(lines, code, i);
    if (block) {
      const options = block.options.map((o) => ({
        title: o.title,
        why: o.consequence,
        ...(o.recommended ? { recommended: true as const } : {}),
      }));
      found.push({ question: block.question, options, start: i, end: block.end, ask: block.ask, readable: true });
      continue;
    }
    const end = sectionEnd(lines, code, i);
    const first = lines.slice(i + 1, end).find((line) => line.trim() && !FENCE_LIKE_RE.test(line) && !ANY_HEADING_RE.test(line));
    const question = first?.trim().replace(/^(?:[>*+-]|\d+[.)])\s+/, "");
    if (question) found.push({ question, options: [], start: i, end, ask: end, readable: false });
  }
  return found;
}

/** What names one decision, in the chat and on its card. */
export function decisionKey(question: string, options: { title: string }[]): string {
  return createHash("sha1").update(JSON.stringify([question, options.map((o) => o.title)])).digest("hex").slice(0, 16);
}

export interface DecisionState {
  card: number;
  state: "open" | "answered" | "closed";
  letter?: string | null;
  text?: string;
  where?: "chat" | "review";
  /** How the agent took an answer from the chat that is none of the options. */
  read?: string;
  reason?: string;
}

let stateOf: (key: string) => DecisionState | null | undefined = () => undefined;
export function useDecisionStates(lookup: typeof stateOf): void {
  stateOf = lookup;
}

/** Per-line code state from one real fence scan, plus whether the fence structure is ambiguous. */
export interface MarkdownCodeScan {
  code: boolean[];
  ambiguous: boolean;
}

/**
 * CommonMark-style fence scan for the Decision box. A fence opens on an
 * unindented-enough run of three or more backticks or tildes (backtick info
 * strings may not contain backticks) and closes only on the same character with
 * at least the opening run's length. A line inside an open fence is code even
 * when it looks like a smaller fence; four-space indentation is indented code and
 * never opens one. An unclosed fence leaves the structure ambiguous.
 */
export function scanMarkdownCode(lines: string[]): MarkdownCodeScan {
  const code = new Array<boolean>(lines.length).fill(false);
  let fence: { character: string; length: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      code[i] = true;
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1][0] === fence.character && close[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (INDENTED_CODE_RE.test(line)) {
      code[i] = true;
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (!open) continue;
    const marker = open[1];
    // CommonMark: a backtick fence's info string may not contain a backtick.
    if (marker[0] === "`" && open[2].includes("`")) continue;
    fence = { character: marker[0], length: marker.length };
    code[i] = true;
  }
  return { code, ambiguous: fence !== undefined };
}

// ---- drawing -------------------------------------------------------------

interface Token {
  text: string;
  kind: "plain" | "bold" | "code";
  space: boolean; // whitespace before this token
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let pendingSpace = false;
  const push = (chunk: string, kind: Token["kind"]) => {
    if (/^\s/.test(chunk)) pendingSpace = true;
    chunk
      .split(/\s+/)
      .filter(Boolean)
      .forEach((word, at) => {
        tokens.push({ text: word, kind, space: at > 0 || pendingSpace });
        pendingSpace = false;
      });
    if (/\s$/.test(chunk)) pendingSpace = true;
  };
  const spans = (part: string, kind: Token["kind"]) => {
    let last = 0;
    for (const m of part.matchAll(INLINE_RE)) {
      if (m.index > last) push(part.slice(last, m.index), kind);
      const [, , code, escaped, pill, link, address, bold, strike, star, underscore] = m;
      if (code !== undefined) push(code, "code");
      else if (escaped !== undefined || address !== undefined) push(escaped ?? address, kind);
      else spans(bold ?? pill ?? link ?? strike ?? star ?? underscore, bold !== undefined ? "bold" : kind);
      last = m.index + m[0].length;
    }
    if (last < part.length) push(part.slice(last), kind);
  };
  spans(text, "plain");
  return tokens;
}

/** The words alone, as a card shows them: no Markdown marks, links as their text. */
export function plainText(text: string): string {
  return tokenize(text)
    .map((token) => (token.space ? ` ${token.text}` : token.text))
    .join("")
    .trim();
}

/** Greedy word wrap of styled tokens to `width` cells; each row is [visible width, painted text]. */
function wrap(theme: Theme, text: string, width: number, base: (s: string) => string): [number, string][] {
  const rows: [number, string][] = [];
  let cur = "";
  let curW = 0;
  const flush = () => {
    if (curW > 0) rows.push([curW, cur]);
    cur = "";
    curW = 0;
  };
  const esc = (s: string) => s.replace(MD_SPECIAL_RE, (c) => `\\${c}`);
  for (const token of tokenize(text)) {
    const paint = (s: string) => (token.kind === "code" ? theme.fg("mdCode", s) : token.kind === "bold" ? theme.bold(base(s)) : base(s));
    let word = token.text;
    let gap = token.space && curW > 0 ? 1 : 0;
    while (visibleWidth(word) + gap > width - curW) {
      if (curW > 0 && visibleWidth(word) <= width) {
        flush();
        gap = 0;
        continue;
      }
      // Longer than a whole row: break it by characters.
      let take = "";
      for (const ch of Array.from(word)) {
        if (visibleWidth(take + ch) + gap > width - curW) break;
        take += ch;
      }
      if (take === "") {
        flush();
        gap = 0;
        continue;
      }
      cur += (gap ? " " : "") + paint(esc(take));
      curW += gap + visibleWidth(take);
      flush();
      gap = 0;
      word = word.slice(take.length);
    }
    cur += (gap ? " " : "") + paint(esc(word));
    curW += gap + visibleWidth(word);
  }
  flush();
  return rows;
}

/** A settled box is framed in the success color, mixed half and half into the panel. */
function settledEdge(theme: Theme): (text: string) => string {
  const fg = rgbOf(theme.getFgAnsi("success"));
  const bg = rgbOf(theme.getBgAnsi("selectedBg"));
  const blended = fg && bg && blendOver(fg, bg, 0.5);
  return (text) => (blended ? `\x1b[38;2;${blended.join(";")}m${text}\x1b[39m` : theme.fg("muted", text));
}

function renderBox(theme: Theme, block: Block, width: number, copper: (text: string) => string): string {
  const text = (s: string) => theme.fg("text", s);
  const inner = width - 4;
  const hang = 3;
  const state = stateOf(decisionKey(block.question, block.options));
  const settled = state && state.state !== "open" ? state : undefined;
  const edge = settled ? settledEdge(theme) : copper;
  const out: string[] = [];
  const emit = (painted: string, w: number) =>
    out.push(`${edge("│")}${NBSP}${painted.replaceAll(" ", NBSP)}${NBSP.repeat(Math.max(0, inner - w))}${NBSP}${edge("│")}`);
  const paragraph = (s: string, paint: (s: string) => string) => {
    for (const [w, painted] of wrap(theme, s, inner, paint)) emit(painted, w);
  };

  let label = "Decision";
  if (settled?.state === "closed") label = "Decision · no longer needed";
  else if (settled) label = `✓ Decision · answered${settled.where === "review" ? " in Review" : ""}`;
  if (visibleWidth(label) > width - 6) label = settled ? "✓ Decision" : "Decision";
  const title = settled ? (settled.state === "closed" ? theme.fg("muted", label) : theme.fg("success", label)) : fgCopper(label);
  out.push(`${edge("╭─")}${NBSP}${theme.bold(title).replaceAll(" ", NBSP)}${NBSP}${edge(`${"─".repeat(width - 5 - visibleWidth(label))}╮`)}`);
  if (settled) {
    paragraph(block.question, text);
    const chosen = block.options.find((option) => option.letter === settled.letter);
    if (settled.state === "closed") {
      if (settled.reason) paragraph(settled.reason, (s) => theme.fg("muted", s));
    } else {
      // Never his whole chat message; own words from Review are only the answer.
      const own = settled.read ?? (settled.where === "review" ? settled.text : "");
      paragraph(chosen ? `${chosen.letter}. ${chosen.title}` : (own ?? ""), (s) => theme.bold(text(s)));
    }
    out.push(edge(`╰${"─".repeat(width - 2)}╯`));
    return out.join("  \n");
  }
  paragraph(block.question, (s) => theme.bold(text(s)));
  emit("", 0);
  for (const option of block.options) {
    const lead = `${theme.bold(fgCopper(`${option.letter}.`))} `;
    const titleRows = wrap(theme, option.title, inner - hang, (s) => theme.bold(text(s)));
    if (option.recommended) {
      // The label stays on the last title row when it fits; otherwise it gets its own row.
      const tag = "(recommended)";
      const last = titleRows.length - 1;
      const [w, painted] = titleRows[last];
      if (w + 1 + tag.length <= inner - hang) titleRows[last] = [w + 1 + tag.length, `${painted} ${theme.fg("accent", tag)}`];
      else titleRows.push([tag.length, theme.fg("accent", tag)]);
    }
    titleRows.forEach(([w, painted], at) => emit(at === 0 ? `${lead}${painted}` : `${" ".repeat(hang)}${painted}`, hang + w));
    for (const [w, painted] of wrap(theme, option.consequence, inner - hang, (s) => theme.fg("muted", s))) emit(`${" ".repeat(hang)}${painted}`, hang + w);
  }
  if (state) {
    emit("", 0);
    paragraph("Also in Review", fgOchre);
  }
  out.push(edge(`╰${"─".repeat(width - 2)}╯`));
  return out.join("  \n");
}

/**
 * Replace the question and options of each Decision with its box, running `decorate` on the
 * Markdown before and after it. A streaming message, a missing width or one under
 * MIN_WIDTH draws no box; the whole text goes through `decorate` unchanged.
 */
export function decorateDecisionBoxes(
  markdown: string,
  theme: Theme,
  width: number,
  isStreaming: boolean,
  edge: (text: string) => string,
  decorate: (text: string) => string,
): string {
  if (isStreaming || width < MIN_WIDTH) return decorate(markdown);
  let lines = markdown.split("\n");
  const parts: string[] = [];
  for (let block = findBlock(lines); block; block = findBlock(lines)) {
    // The box is titled Decision, so the heading over its own text is not drawn.
    for (const before of [lines.slice(0, block.start), lines.slice(block.start + 1, block.ask)].map((part) => part.join("\n"))) {
      if (before.trim()) parts.push(decorate(before));
    }
    parts.push(renderBox(theme, block, width, edge));
    lines = lines.slice(block.end);
  }
  if (parts.length === 0) return decorate(markdown);
  const rest = lines.join("\n");
  if (rest.trim()) parts.push(decorate(rest));
  return parts.join("\n\n");
}
