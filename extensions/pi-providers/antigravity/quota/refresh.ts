import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readPublishedLimits, type PublishedLimits } from "../../quota/quota-service.ts";

const publisher = fileURLToPath(new URL("./statusline.mjs", import.meta.url));

/** One idle interactive session. No user input, transcript, prompt or account selection. */
export async function refreshQuota(previous: PublishedLimits, signal: AbortSignal): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-antigravity-quota-"));
	try {
		const settings = join(dir, "settings.json");
		await writeFile(settings, JSON.stringify({ statusLine: {
			type: "command", command: `bun '${publisher.replaceAll("'", "'\\''")}' --refresh`,
		} }), { mode: 0o600 });
		signal.throwIfAborted();
		// script supplies the controlling PTY. timeout bounds agy even if Pi disappears.
		const tty = spawn("script", ["--quiet", "--return", "/dev/null", "--", "timeout", "--kill-after=1s", "6s", "agy", "--settings", settings], {
			cwd: dir, stdio: ["pipe", "ignore", "ignore"],
		});
		const stopped = new Promise<void>((resolve, reject) => {
			tty.once("error", reject);
			tty.once("close", () => resolve());
		});
		try {
			while (!signal.aborted && tty.exitCode === null && tty.signalCode === null) {
				if (readPublishedLimits().some(entry => entry.namespace === previous.namespace && entry.fetchedAt > previous.fetchedAt)) break;
				await Promise.race([stopped, delay(150, undefined, { signal })]);
			}
		} finally {
			tty.kill("SIGTERM");
			await stopped;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
