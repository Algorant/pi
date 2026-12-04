import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SOURCE = process.env.PI_OMARCHY_PI_SOURCE ?? "/usr/share/omarchy/default/agents/pi";
const REVIEWED = new URL("../omarchy/reviewed.json", import.meta.url);

function inventory(dir: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name), name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return Object.entries(inventory(path, name));
    return [[name, createHash("sha256").update(readFileSync(path)).digest("hex")]];
  }));
}

export function registerOmarchyPiNotice(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || !existsSync(SOURCE)) return;
    const reviewed = JSON.parse(readFileSync(REVIEWED, "utf8")) as { package: string; files: Record<string, string> };
    const current = inventory(SOURCE);
    const delta: string[] = [];
    for (const path of [...new Set([...Object.keys(reviewed.files), ...Object.keys(current)])].sort()) {
      const name = path.split("/").at(-1)!;
      if (!(path in current)) delta.push(`removed ${name}`);
      else if (!(path in reviewed.files)) delta.push(`new ${name}`);
      else if (reviewed.files[path] !== current[path]) delta.push(`changed ${name}`);
    }
    if (!delta.length) return;
    const version = execFileSync("pacman", ["-Q", "omarchy-settings-dev"], { encoding: "utf8" }).trim();
    const details = delta.map((item) => item.replace(/^(new|changed|removed) /, "$1 ")).join(", ");
    ctx.ui.notify(`Omarchy changed its Pi extensions (${version}): ${details}. None are loaded. Review: omarchy-pi diff`, "warning");
  });
}
