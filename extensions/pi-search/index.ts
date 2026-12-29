import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

const HERE = dirname(fileURLToPath(import.meta.url));
const SEARCH_DIR = resolve(HERE, "../../search");
const SERVER = join(SEARCH_DIR, "server.ts");
const TOOL = JSON.parse(readFileSync(join(SEARCH_DIR, "tool.json"), "utf8"));
const HOME = homedir();
const DIR_TEXT = SEARCH_DIR.startsWith(HOME + "/") ? "~/" + SEARCH_DIR.slice(HOME.length + 1) : SEARCH_DIR;
const INSTALL = `cd ${DIR_TEXT} && bun install --frozen-lockfile`;
const outputSchema = {
  ...TOOL.outputSchema,
  properties: { output: { type: "string" }, ...TOOL.outputSchema.properties },
  required: ["output", ...(TOOL.outputSchema.required ?? [])],
};

function startError(reason?: string): Error {
  return new Error(`Search is not installed or could not start${reason ? ` (${reason})` : ""}; run: ${INSTALL}`);
}

export default function registerSearch(pi: ExtensionAPI) {
  pi.registerTool({
    name: TOOL.name,
    label: "search",
    description: TOOL.description + " `output` is the readable passages.",
    promptSnippet: TOOL.promptSnippet,
    exposure: "direct",
    parameters: Type.Unsafe(TOOL.inputSchema),
    outputSchema: Type.Unsafe(outputSchema),
    execute(_toolCallId: string, args: any, signal?: AbortSignal, _onUpdate?: any, ctx?: any) {
      return new Promise((resolvePromise, reject) => {
        if (!existsSync(SERVER) || !existsSync(join(SEARCH_DIR, "node_modules"))) { reject(startError()); return; }
        if (signal?.aborted) { reject(new Error("Search aborted")); return; }
        const child = spawn("bun", ["run", SERVER, "--worker"], { cwd: ctx?.cwd || process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
        let out = "", err = "", done = false;
        const finish = (fn: () => void) => {
          if (done) return; done = true;
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => { child.kill(); finish(() => reject(new Error("Search aborted"))); };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("error", (e) => finish(() => reject(startError(e.message))));
        child.on("close", (code, sig) => finish(() => {
          try {
            const r = JSON.parse(out);
            if (r.isError) { reject(new Error(r.content?.[0]?.text ?? "Search failed")); return; }
            const data = { output: r.content?.[0]?.text ?? "", ...(r.structuredContent ?? {}) };
            resolvePromise({ content: r.content, structuredContent: data, details: data });
          } catch {
            const reason = sig ?? (code ? `exit ${code}` : "no output");
            reject(startError(err.trim().split(/\r?\n/)[0]?.slice(0, 120) || reason));
          }
        }));
        child.stdin.end(JSON.stringify(args ?? {}));
      });
    },
  });
}
