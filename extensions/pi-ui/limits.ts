import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, getCapabilities, hyperlink, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { CACHE_TTL_MS, LABELS, LIMITS_LOGIN_HINT, LimitsController, buildFetchers, providerConfigured, unusedFiveHourWindow, windowResetText, windowSpentText, type LimitsProvider, type ProviderView } from "../pi-providers/quota/index.ts";

export { LimitsController } from "../pi-providers/quota/index.ts";

const METER_WIDTH = 18;
const COMPACT_METER_WIDTH = 8;
const COLUMN_GAP = 3;
const MIN_COLUMN_WIDTH = 50;
const FULL_METER_COLUMN_WIDTH = 66;
const OVERLAY_HEIGHT_PERCENT = 90;
const OVERLAY_MARGIN = 1;
// Left column: plan providers that report straight usage windows. Right column: the credit and API providers, then anything else.
const LEFT_PROVIDERS = ["google-antigravity", "anthropic", "openai", "xai"];
const RIGHT_PROVIDERS = ["opencode-go", "fireworks", "radius"];
const PROVIDER_USAGE_URLS: Record<string, string> = {
  anthropic: "https://claude.ai/settings/usage",
  openai: "https://chatgpt.com/codex/settings/usage",
  "opencode-go": "https://opencode.ai/console/go",
  xai: "https://grok.com/?s=billing",
  "google-antigravity": "https://antigravity.google.com/remote/settings?settingsScreen=Models",
  radius: "https://radius.earendil.com/o/-/billing",
};

export const OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: {
    anchor: "center" as const,
    width: "95%" as const,
    minWidth: 48,
    maxHeight: `${OVERLAY_HEIGHT_PERCENT}%` as const,
    margin: OVERLAY_MARGIN,
  },
};

export function formatAge(fetchedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - fetchedAt) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

export function meter(usedPercent: number, meterWidth = METER_WIDTH): string {
  const clamped = Math.max(0, Math.min(100, usedPercent));
  const filled = Math.round((clamped / 100) * meterWidth);
  return `${"█".repeat(filled)}${"░".repeat(meterWidth - filled)}`;
}

function tone(usedPercent: number): "error" | "warning" | "success" {
  if (usedPercent >= 90) return "error";
  return usedPercent >= 70 ? "warning" : "success";
}

export function labelColumnWidth(views: ProviderView[]): number {
  const labels = views.flatMap((view) => [
    ...view.windows.map((window) => window.label),
    ...(view.money ?? []).map((money) => money.label),
    ...(view.balance ? ["Balance"] : []),
  ]);
  return labels.length ? Math.max(...labels.map((label) => visibleWidth(label))) : 0;
}

// One meter row. When the detail parts do not fit beside the meter, the last part (the reset) moves to a line of its own under the meter.
function meterRow(label: string, usedPercent: number, parts: string[], labelWidth: number, theme: Theme, width: number, meterWidth: number): string[] {
  const percent = Math.max(0, Math.min(100, usedPercent));
  const bar = theme.fg(tone(percent), meter(percent, meterWidth));
  const padded = theme.fg("text", label.padEnd(labelWidth));
  const value = Math.round(percent);
  const row = (shown: string[]) =>
    `  ${padded}  ${bar} ${String(value).padStart(3)}%${shown.length ? theme.fg("dim", ` · ${shown.join(" · ")}`) : ""}`;
  const single = row(parts);
  if (parts.length < 2 || visibleWidth(single) <= width) return [truncateToWidth(single, width)];
  const indent = " ".repeat(2 + labelWidth + 2);
  return [truncateToWidth(row(parts.slice(0, -1)), width), truncateToWidth(`${indent}${theme.fg("dim", parts[parts.length - 1])}`, width)];
}

function moneyRow(label: string, text: string, labelWidth: number, theme: Theme, width: number): string {
  const padded = theme.fg("text", label.padEnd(labelWidth));
  return truncateToWidth(`  ${padded}  ${theme.fg("muted", text)}`, width);
}

function usageLinkRow(provider: string, theme: Theme): string | undefined {
  const url = PROVIDER_USAGE_URLS[provider];
  if (!url) return undefined;
  const label = theme.fg("muted", theme.underline("Usage"));
  return `  ${getCapabilities().hyperlinks ? hyperlink(label, url) : label}`;
}

export function renderProviderSection(view: ProviderView, width: number, theme: Theme, now: number, labelWidth = labelColumnWidth([view]), meterWidth = METER_WIDTH): string[] {
  const lines = [theme.bold(theme.fg("accent", view.label ?? LABELS[view.provider as LimitsProvider] ?? view.provider))];
  const withUsage = (section: string[]): string[] => {
    const usage = usageLinkRow(view.provider, theme);
    return usage ? [...section, usage] : section;
  };
  const hasData = view.windows.length > 0 || (view.money?.length ?? 0) > 0 || view.balance !== undefined;
  if (view.status === "loading" && !hasData) {
    lines.push(theme.fg("dim", "  loading…"));
    return withUsage(lines);
  }
  if (!hasData) {
    lines.push(theme.fg("warning", `  ${view.loginNeeded ? LIMITS_LOGIN_HINT : "usage unavailable"}`));
    return withUsage(lines);
  }

  for (const window of view.windows) {
    const notStarted = unusedFiveHourWindow(view.provider, window, view.fetchedAt, now);
    const reset = view.status === "cached" || view.provider === "opencode-go"
      ? windowResetText(window, now, view.provider === "opencode-go")
      : window.resetDescription;
    const parts = [windowSpentText(window.spent), notStarted ? "not started" : reset ? `resets ${reset}` : undefined].filter((part): part is string => Boolean(part));
    lines.push(...meterRow(window.label, window.usedPercent, parts, labelWidth, theme, width, meterWidth));
  }
  if (view.balance) {
    lines.push(...meterRow("Balance", view.balance.usedPercent, view.balance.detail ? [view.balance.detail] : [], labelWidth, theme, width, meterWidth));
  }
  for (const money of view.money ?? []) {
    lines.push(moneyRow(money.label, money.text, labelWidth, theme, width));
  }

  if (view.loginNeeded) {
    lines.push(theme.fg("warning", `  ${LIMITS_LOGIN_HINT}`));
  } else if (view.status === "loading") {
    lines.push(theme.fg("dim", "  refreshing…"));
  } else if (view.fetchedAt !== undefined) {
    const stale = view.status === "error" || now - view.fetchedAt > CACHE_TTL_MS;
    const age = formatAge(view.fetchedAt, now);
    const stamp = view.status === "cached"
      ? `observed ${now - view.fetchedAt < 60_000 ? "just now" : age}`
      : stale ? `stale · ${age}` : `updated ${age}`;
    lines.push(theme.fg(stale ? "warning" : "dim", `  ${stamp}`));
  }
  return withUsage(lines);
}

export type LimitsViewport = { rows: number; scroll: number };
export type LimitsRender = { lines: string[]; maxScroll: number };

function splitColumns(views: ProviderView[]): { left: ProviderView[]; right: ProviderView[] } {
  const rank = (order: string[], provider: string): number => {
    const index = order.indexOf(provider);
    return index < 0 ? order.length : index;
  };
  const left = views
    .filter((view) => LEFT_PROVIDERS.includes(view.provider))
    .sort((a, b) => rank(LEFT_PROVIDERS, a.provider) - rank(LEFT_PROVIDERS, b.provider));
  const right = views
    .map((view, index) => ({ view, index }))
    .filter(({ view }) => !LEFT_PROVIDERS.includes(view.provider))
    .sort((a, b) => rank(RIGHT_PROVIDERS, a.view.provider) - rank(RIGHT_PROVIDERS, b.view.provider) || a.index - b.index)
    .map(({ view }) => view);
  return { left, right };
}

function columnLines(views: ProviderView[], width: number, theme: Theme, now: number, meterWidth: number): string[] {
  return views.flatMap((view, index) => [
    ...(index ? [""] : []),
    ...renderProviderSection(view, width, theme, now, labelColumnWidth([view]), meterWidth),
  ]);
}

const fitLine = (line: string, width: number): string => truncateToWidth(line, Math.max(0, width), "…", true);

// A top or bottom border: ╭─ left ──── right ─╮. Left and right are styled text already; left is cut to fit.
function borderLine(corners: [string, string], left: string, right: string, width: number, theme: Theme): string {
  const edge = (text: string) => theme.fg("accent", text);
  const inner = Math.max(0, width - 2);
  const rightText = right ? ` ${right} ` : "";
  const leftText = left ? truncateToWidth(` ${left} `, Math.max(0, inner - 1 - visibleWidth(rightText) - 1), "…") : "";
  const fill = Math.max(0, inner - 1 - visibleWidth(leftText) - visibleWidth(rightText) - 1);
  return `${edge(corners[0] + "─")}${leftText}${edge("─".repeat(fill))}${rightText}${edge("─" + corners[1])}`;
}

export function renderLimitsView(views: ProviderView[], width: number, theme: Theme, now: number, viewport?: LimitsViewport): LimitsRender {
  const inner = Math.max(1, width - 4);
  const { left, right } = splitColumns(views);
  const twoColumns = left.length > 0 && right.length > 0 && Math.floor((inner - COLUMN_GAP) / 2) >= MIN_COLUMN_WIDTH;
  let content: string[];
  if (!views.length) {
    content = [theme.fg("warning", "  No configured providers.")];
  } else if (twoColumns) {
    const columnWidth = Math.floor((inner - COLUMN_GAP) / 2);
    const rightWidth = inner - columnWidth - COLUMN_GAP;
    const leftLines = columnLines(left, columnWidth, theme, now, columnWidth >= FULL_METER_COLUMN_WIDTH ? METER_WIDTH : COMPACT_METER_WIDTH);
    const rightLines = columnLines(right, rightWidth, theme, now, rightWidth >= FULL_METER_COLUMN_WIDTH ? METER_WIDTH : COMPACT_METER_WIDTH);
    const divider = ` ${theme.fg("borderMuted", "│")} `;
    content = Array.from({ length: Math.max(leftLines.length, rightLines.length) }, (_, row) =>
      `${fitLine(leftLines[row] ?? "", columnWidth)}${divider}${fitLine(rightLines[row] ?? "", rightWidth)}`);
  } else {
    const meterWidth = inner >= FULL_METER_COLUMN_WIDTH ? METER_WIDTH : COMPACT_METER_WIDTH;
    content = columnLines([...left, ...right], inner, theme, now, meterWidth);
  }
  const body = ["", ...content, ""];

  const view = viewport ? Math.max(1, viewport.rows - 2) : body.length;
  const maxScroll = Math.max(0, body.length - view);
  const offset = Math.max(0, Math.min(maxScroll, viewport?.scroll ?? 0));
  const above = offset;
  const below = maxScroll - offset;
  const marker = (arrow: string, count: number) => (count ? theme.fg("warning", `${arrow} ${count} more`) : "");

  const title = `${theme.bold(theme.fg("accent", "LIMITS"))}${theme.fg("dim", " · usage, all configured providers")}`;
  const hint = theme.fg("dim", `${maxScroll ? "↑↓/jk scroll · " : ""}r refresh · q/Esc close`);
  const edge = theme.fg("accent", "│");
  // The fill covers only the cells between the border glyphs. Box-drawing glyphs sit mid-cell, so a filled border cell would paint half a cell outside the frame.
  // A full reset inside a row (truncateToWidth emits one before its ellipsis) would drop the fill, so each reset reopens it.
  const fillOpen = theme.getBgAnsi("selectedBg");
  const fill = (text: string) => theme.bg("selectedBg", text.replaceAll("\x1b[0m", `\x1b[0m${fillOpen}`));
  const rows = body.slice(offset, offset + view).map((line) => `${edge}${fill(` ${fitLine(line, inner)} `)}${edge}`);
  const lines = [
    borderLine(["╭", "╮"], title, marker("▲", above), width, theme),
    ...rows,
    borderLine(["╰", "╯"], hint, marker("▼", below), width, theme),
  ];
  return { lines, maxScroll };
}

class LimitsOverlay implements Component {
  private readonly controller: LimitsController;
  private scroll = 0;
  private maxScroll = 0;
  private pageRows = 1;

  constructor(private readonly tui: TUI, private readonly theme: Theme, private readonly done: () => void, ctx: ExtensionCommandContext) {
    this.controller = new LimitsController(() => this.tui.requestRender(), {
      hasCredentials: (provider) => providerConfigured(provider, ctx),
      fetchers: buildFetchers(ctx),
    });
    this.refresh();
  }

  private refresh(): void {
    void this.controller.refresh();
  }

  handleInput(data: string): void {
    if (data === "q" || matchesKey(data, Key.escape)) {
      this.controller.abort();
      this.done();
      return;
    }
    if (data === "r") this.refresh();
    else if (matchesKey(data, Key.up) || data === "k") this.scrollBy(-1);
    else if (matchesKey(data, Key.down) || data === "j") this.scrollBy(1);
    else if (matchesKey(data, Key.pageUp)) this.scrollBy(-this.pageRows);
    else if (matchesKey(data, Key.pageDown)) this.scrollBy(this.pageRows);
  }

  private scrollBy(delta: number): void {
    const next = Math.max(0, Math.min(this.maxScroll, this.scroll + delta));
    if (next === this.scroll) return;
    this.scroll = next;
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const maxHeight = Math.max(3, Math.min(Math.floor((rows * OVERLAY_HEIGHT_PERCENT) / 100), rows - 2 * OVERLAY_MARGIN));
    const { lines, maxScroll } = renderLimitsView(this.controller.snapshot(), width, this.theme, Date.now(), { rows: maxHeight, scroll: this.scroll });
    this.maxScroll = maxScroll;
    this.scroll = Math.min(this.scroll, maxScroll);
    this.pageRows = Math.max(1, maxHeight - 3);
    return lines;
  }

  invalidate(): void {}
}

export function registerLimits(pi: ExtensionAPI): void {
  pi.registerCommand("limits", {
    description: "Show usage for configured providers",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (ctx.mode && ctx.mode !== "tui") {
        ctx.ui.notify("/limits requires interactive mode", "warning");
        return;
      }
      await ctx.ui.custom<void>(
        (tui: TUI, theme: Theme, _keybindings: unknown, done: () => void) => new LimitsOverlay(tui, theme, done, ctx),
        OVERLAY_OPTIONS,
      );
    },
  });
}
