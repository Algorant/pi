#!/usr/bin/env node
/**
 * One-time bootstrap for a fresh or repaired native ~/.pi checkout.
 *
 * It enforces only the operational package-manager setting and the required Pi
 * package registrations declared in agent/config-manifest.json, then
 * materializes missing required packages through the public `pi install`
 * command. Unrelated machine-local settings and package entries are preserved;
 * credentials, trust decisions, sessions, and caches are never read or copied.
 *
 * The settings read, merge and write is one short synchronous transaction under
 * Pi's own settings.json.lock directory lock; it is released before any
 * `pi install` runs.
 *
 * This is not a routine settings synchronizer. A checkout that already has the
 * required registrations and artifacts causes no settings write and no `pi`
 * invocation, so rerunning it is safe.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIAGNOSTIC_LIMIT = 4000;

export function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => jsonEqual(value, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    return Object.keys(a).length === Object.keys(b).length
      && Object.keys(a).every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

/** The source string of a settings package entry, in string or object form. */
export function packageSource(entry) {
  if (typeof entry === "string") return entry;
  return isRecord(entry) && typeof entry.source === "string" ? entry.source : undefined;
}

function packageName(source) {
  const name = source?.replace(/^npm:/, "");
  if (!name) return undefined;
  return name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("@")[0];
}

/**
 * A registered entry satisfies a required source when it is the same source or
 * a version-pinned equivalent (`npm:pkg` is satisfied by `npm:pkg@1.2.3`).
 * Unrelated sources never match, so equivalent registrations are not duplicated.
 */
function sourceMatches(actual, required) {
  if (actual === required) return true;
  if (!actual || !required) return false;
  return actual.startsWith(`${required}@`);
}

function artifactPresent(agentDir, source) {
  if (typeof source !== "string" || !source.startsWith("npm:")) return true;
  const name = packageName(source);
  if (!name) return false;
  return existsSync(path.join(agentDir, "npm", "node_modules", ...name.split("/"), "package.json"));
}

function writeSettings(settingsPath, value) {
  const info = existsSync(settingsPath) ? statSync(settingsPath) : { mode: 0o600 };
  const temporary = path.join(path.dirname(settingsPath), `.${path.basename(settingsPath)}.${process.pid}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: info.mode });
    chmodSync(temporary, info.mode);
    renameSync(temporary, settingsPath);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

const LOCK_ATTEMPTS = 20;
const LOCK_DELAY_MS = 20;
const LOCK_DELAY_MAX_MS = 200;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `transaction` while holding the same lock Pi takes around settings.json:
 * the proper-lockfile directory protocol (realpath: false), i.e. an exclusive
 * mkdir of the literal `<settings.json>.lock`. Every failed attempt, held
 * directory or race, counts against one bound; a held directory also backs
 * off. Anything else at that path (a regular file, a symlink) is not a lock:
 * it is refused and left for inspection. Another holder's lock is never
 * removed, and no extra file is created inside it. The transaction is
 * synchronous and short. On release the path must still be the very directory
 * this process created (same type, dev and ino); a replaced lock is refused,
 * not removed. A transaction failure is never masked by a release failure.
 */
function withSettingsLock(settingsPath, transaction) {
  const lockPath = `${settingsPath}.lock`;
  let acquired;
  for (let attempt = 1; !acquired; attempt += 1) {
    try {
      mkdirSync(lockPath);
      acquired = lstatSync(lockPath, { bigint: true });
      if (!acquired.isDirectory()) throw new Error("not a directory after mkdir");
      break;
    } catch (error) {
      if (acquired !== undefined || error?.code !== "EEXIST") throw new Error(`could not take settings lock ${lockPath}: ${error.message}`);
    }
    let held;
    try {
      held = lstatSync(lockPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error(`could not inspect settings lock ${lockPath}: ${error.message}`);
    }
    if (held && !held.isDirectory()) throw new Error(`${lockPath} exists and is not a lock directory (${held.isSymbolicLink() ? "symlink" : "regular file"}); it was left untouched, inspect it before doing anything`);
    if (attempt >= LOCK_ATTEMPTS) throw new Error(`could not take settings lock ${lockPath} after ${attempt} attempts; it is held by another process or kept changing`);
    if (held) sleepSync(Math.min(LOCK_DELAY_MS * attempt, LOCK_DELAY_MAX_MS));
  }

  const release = () => {
    const current = lstatSync(lockPath, { bigint: true });
    if (!current.isDirectory() || current.dev !== acquired.dev || current.ino !== acquired.ino) {
      throw new Error(`settings lock ${lockPath} was replaced while held; left untouched, inspect it`);
    }
    rmdirSync(lockPath);
  };
  let failure;
  try {
    return transaction();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      release();
    } catch (releaseError) {
      if (failure === undefined) throw new Error(`could not release settings lock ${lockPath}: ${releaseError.message}`);
      throw new AggregateError([failure, releaseError], `${failure.message}; also could not release settings lock: ${releaseError.message}`);
    }
  }
}

/** Run a Pi CLI command with the selected agent directory as its scope. */
export function runPi(pi, args, agentDir) {
  const result = spawnSync(pi, args, {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
  });
  if (result.error) throw new Error(`${pi} ${args.join(" ")}: ${result.error.message}`);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const detail = output.trim().slice(-DIAGNOSTIC_LIMIT);
    throw new Error(`${pi} ${args.join(" ")} exited with status ${result.status}${detail ? `: ${detail}` : ""}`);
  }
  return { output };
}

export async function bootstrap({
  agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  pi = process.env.PI_BIN || "pi",
  run = runPi,
} = {}) {
  const manifestPath = path.join(agentDir, "config-manifest.json");
  const settingsPath = path.join(agentDir, "settings.json");

  if (!existsSync(manifestPath)) throw new Error(`missing ${manifestPath}; run this from the native ~/.pi checkout`);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`could not parse ${manifestPath}: ${error.message}`);
  }
  if (!isRecord(manifest)) throw new Error(`${manifestPath} must contain a JSON object`);
  if (manifest.settings !== undefined && !isRecord(manifest.settings)) throw new Error(`${manifestPath}: settings must be a JSON object`);
  if (manifest.packages !== undefined && !Array.isArray(manifest.packages)) throw new Error(`${manifestPath}: packages must be an array`);
  for (const source of manifest.packages ?? []) {
    if (typeof source !== "string" || !source.trim()) throw new Error(`${manifestPath}: package entries must be non-empty strings`);
  }

  // The settings read, merge and write is one short synchronous transaction
  // under Pi's settings lock; nothing slow runs while it is held.
  const { next, settingsChanged } = withSettingsLock(settingsPath, () => {
    let settings;
    if (existsSync(settingsPath)) {
      try {
        settings = JSON.parse(readFileSync(settingsPath, "utf8"));
      } catch (error) {
        throw new Error(`could not parse ${settingsPath}: ${error.message}`);
      }
    } else {
      settings = {};
    }
    if (!isRecord(settings)) throw new Error(`${settingsPath} must contain a JSON object`);
    if (settings.packages !== undefined && !Array.isArray(settings.packages)) throw new Error(`${settingsPath}: packages must be an array`);
    for (const entry of settings.packages ?? []) {
      if (packageSource(entry) === undefined) throw new Error(`${settingsPath}: each packages entry must be a string or an object with a string source`);
    }

    // Apply only the manifest's operational settings leaves. Object values merge
    // into existing objects; every unrelated leaf is left untouched.
    const next = structuredClone(settings);
    const settingsChanged = [];
    const apply = (target, source, prefix = []) => {
      for (const [key, value] of Object.entries(source)) {
        const settingPath = [...prefix, key].join(".");
        if (isRecord(value)) {
          if (target[key] !== undefined && !isRecord(target[key])) throw new Error(`${settingsPath}: cannot set ${settingPath}; existing value is not an object`);
          if (!isRecord(target[key])) target[key] = {};
          apply(target[key], value, [...prefix, key]);
        } else if (!jsonEqual(target[key], value)) {
          settingsChanged.push(settingPath);
          target[key] = value;
        }
      }
    };
    apply(next, manifest.settings ?? {});

    if (settingsChanged.length > 0) writeSettings(settingsPath, next);
    return { next, settingsChanged };
  });

  const registrations = (next.packages ?? []).map((entry) => ({ entry, source: packageSource(entry) }));
  const required = (manifest.packages ?? []).map((source) => ({ source, name: packageName(source) }));
  const missing = required.filter(({ source }) => {
    const registered = registrations.some(({ source: actual }) => sourceMatches(actual, source));
    return !registered || !artifactPresent(agentDir, source);
  });

  const installed = [];
  for (const { source } of missing) {
    await run(pi, ["install", source], agentDir);
    installed.push(source);
  }

  return {
    agentDir,
    settingsPath,
    settingsChanged,
    required: required.map(({ source }) => source),
    installed,
    missing: missing.map(({ source }) => source),
  };
}

async function main() {
  const result = await bootstrap();
  if (result.settingsChanged.length > 0) console.log(`Updated ${result.settingsPath}: ${result.settingsChanged.join(", ")}`);
  if (result.installed.length > 0) console.log(`Installed required Pi packages: ${result.installed.join(", ")}`);
  if (result.settingsChanged.length === 0 && result.installed.length === 0) {
    console.log("Pi bootstrap already current.");
    return;
  }
  console.log("Pi bootstrap complete. Restart Pi fully.");
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`bootstrap-pi: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
