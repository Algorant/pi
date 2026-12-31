// One memory operation's configuration and the whole-note write paths. The memory_write and
// memory_edit tools all go through here, so they share the backend choice,
// path confinement and OKF check.

import { execFile } from "node:child_process";
import { createObsidianClient, type ObsidianExec } from "../extensions/lib/obsidian-cli.ts";
import { DiskStore, type MemoryStore } from "./disk.ts";
import { projectName, safeProjectId } from "./identity.ts";
import { okfReasons } from "./okf.ts";
import { globalRoot, projectRoot, resolveNotePath, scopeRoot, type NoteScope } from "./paths.ts";
import { loadMemoryConfig } from "./settings.ts";

export type MemorySession = ReturnType<typeof openSession>;

const execObsidian: ObsidianExec = (command, args, options) => new Promise((resolve, reject) => {
	execFile(command, args, { encoding: "utf8", timeout: options?.timeout, signal: options?.signal }, (error, stdout, stderr) => {
		if (!error) return resolve({ stdout, stderr, code: 0 });
		const failure = error as { code?: string | number | null; killed?: boolean; signal?: string | null };
		if (typeof failure.code === "string" && failure.code !== "ABORT_ERR") return reject(error);
		resolve({
			stdout,
			stderr,
			code: typeof failure.code === "number" ? failure.code : 1,
			killed: failure.killed === true || failure.signal != null || failure.code === "ABORT_ERR",
		});
	});
});

/** One operation: fresh config, fresh store (so the vault identity is verified once per call). `project` targets another project's memory. */
export function openSession(cwd: string, project?: string) {
	const config = loadMemoryConfig(cwd);
	const projectId = project === undefined ? projectName(cwd, config.projectId) : safeProjectId(project);
	const client: MemoryStore = config.vaultPath
		? new DiskStore(config.vaultPath)
		: createObsidianClient({ exec: execObsidian, vault: config.vault });
	return { projectId, client, project: projectRoot(projectId), global: globalRoot() };
}

/** Create a note (fails if it exists). `okf` lists why the text is not a valid OKF concept. */
export async function writeNote(s: MemorySession, scope: NoteScope, relativePath: string, content: string, signal?: AbortSignal) {
	const vaultPath = resolveNotePath(scopeRoot(scope, s.projectId), relativePath);
	await s.client.create(vaultPath, content, signal);
	return { vaultPath, okf: okfReasons(relativePath, content) };
}

/** Replace one exact, unique occurrence of oldText. Returns the vault path. */
export async function editNote(s: MemorySession, scope: NoteScope, relativePath: string, oldText: string, newText: string, signal?: AbortSignal): Promise<string> {
	const vaultPath = resolveNotePath(scopeRoot(scope, s.projectId), relativePath);
	await s.client.replaceOnce(vaultPath, oldText, newText, signal);
	return vaultPath;
}
