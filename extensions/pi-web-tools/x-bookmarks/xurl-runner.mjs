// The only process x_bookmarks starts under fnox (see xurl.ts): `fnox … exec -- node xurl-runner.mjs`.
// fnox resolves the xurl app credentials once and puts them in this process's environment; every request
// below runs `xurl` as a child that inherits them. Protocol, one JSON object per line:
//   stdin  {"id":1,"args":["whoami"],"timeout":30000}
//   stdout {"id":1,"code":0,"stdout":"…","stderr":"…","killed":false}
// Requests arrive one at a time and are answered in order. xurl output only ever travels inside those JSON
// strings; this process prints nothing else and never reads or prints its environment.
// It ends at stdin EOF (the host is done or gone), on SIGTERM (fnox forwards the host's abort) or when stdout
// is gone; an in-flight xurl is killed first.
import { execFile } from "node:child_process";

// Read-only allowlist: whoami, or an explicit GET of an X API v2 path. Anything else never reaches xurl.
const PATH = /^\/2\/[A-Za-z0-9_/]+(?:\?[A-Za-z0-9_.,=&%~!*'()-]*)?$/;
const MAX_OUTPUT = 64 * 1024 * 1024;

function allowed(args) {
	if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return false;
	if (args.length === 1) return args[0] === "whoami";
	return args.length === 3 && args[0] === "-X" && args[1] === "GET" && PATH.test(args[2]);
}

let current;

function stop() {
	current?.kill("SIGTERM");
	process.exit(0);
}

function reply(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(line) {
	let request;
	try {
		request = JSON.parse(line);
	} catch {
		return reply({ id: null, code: 2, stdout: "", stderr: "runner: malformed request", killed: false });
	}
	const { id, args, timeout } = request;
	if (!allowed(args)) return reply({ id, code: 2, stdout: "", stderr: "runner: request is not an allowed read-only xurl call", killed: false });
	current = execFile("xurl", args, { timeout: Number.isFinite(timeout) ? timeout : 30_000, maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
		current = undefined;
		const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
		const detail = error !== null && typeof error.code !== "number" ? `runner: ${error.code ?? "xurl failed to run"}` : "";
		reply({ id, code, stdout, stderr: detail || stderr, killed: error?.killed === true });
	});
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		if (line.trim()) handle(line);
	}
});
process.stdin.on("end", stop);
process.stdout.on("error", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
