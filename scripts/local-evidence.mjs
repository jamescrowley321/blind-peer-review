#!/usr/bin/env node
// Bridge to the optional local evidence pipeline (local-evidence/, Python).
//
// Narrow by design: three subcommands, JSON over stdin/stdout, no shell, a
// hard timeout that kills the whole process tree, a bounded output buffer, an
// allowlisted environment with the offline flags forced on, and none of the
// parent's secrets. `setup` (the only networked command) is NOT reachable
// from here; a human runs it once.
//
// It never throws for an environment problem. If the package, uv, the venv or
// the model weights are missing, the result is `{ available: false, reason }`
// and the caller shows `skipNote(result)` and carries on without local scores.
//
// Every score it returns is ADVISORY: it ranks and pre-screens evidence and
// never blocks or clears a finding. See docs/local-evidence.md.
//
// Result shapes:
//   { available: false, reason }                     not installed / not set up
//   { available: true, ok: true, result }             the CLI's JSON object
//   { available: true, ok: false, error: { code, message } }
//     code: timeout | output_too_large | malformed_output | input_too_large
//           | input_error | failed | <code the CLI reported>

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUBCOMMANDS = Object.freeze(["retrieve", "nli", "tables"]);

export const LIMITS = Object.freeze({
  timeoutMs: 120_000, // model load + scoring on CPU; the caller may lower it
  maxBufferBytes: 16 * 1024 * 1024, // stdout; more is refused, never truncated
  maxInputBytes: 8 * 1024 * 1024, // matches the CLI's MAX_STDIN_BYTES
  maxStderrChars: 2000, // tail kept for error messages
});

// Forced on in the child whatever the parent says.
export const OFFLINE_ENV = Object.freeze({
  HF_HUB_OFFLINE: "1",
  TRANSFORMERS_OFFLINE: "1",
  HF_DATASETS_OFFLINE: "1",
  HF_HUB_DISABLE_TELEMETRY: "1",
  HF_HUB_DISABLE_IMPLICIT_TOKEN: "1",
  DO_NOT_TRACK: "1",
  UV_OFFLINE: "1",
  UV_FROZEN: "1",
  UV_NO_SYNC: "1",
  UV_NO_PROGRESS: "1",
  UV_PYTHON_DOWNLOADS: "never",
});

// The only parent variables passed through. Provider keys, GitHub tokens,
// HF_TOKEN, NODE_OPTIONS, PYTHONPATH and the like are deliberately absent.
const PASS_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "TMPDIR", "TMP", "TEMP", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  // Windows: home directory, app-data caches and executable lookup.
  "SYSTEMROOT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "PATHEXT",
  "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR",
  "LOCAL_EVIDENCE_HOME", "LOCAL_EVIDENCE_THREADS", "OMP_NUM_THREADS",
];

const SETUP_HINT = "cd local-evidence && uv sync --frozen && uv run --frozen local-evidence setup";

export function childEnv(parent = process.env) {
  const env = {};
  for (const k of PASS_ENV) if (typeof parent[k] === "string") env[k] = parent[k];
  return { ...env, ...OFFLINE_ENV };
}

export function defaultDir(env = process.env) {
  return env.BPR_LOCAL_EVIDENCE_DIR || fileURLToPath(new URL("../local-evidence", import.meta.url));
}

function findOnPath(bin, pathVar = "") {
  for (const d of pathVar.split(delimiter)) {
    if (!d || !isAbsolute(d)) continue; // never resolve uv against the cwd
    const f = join(d, bin);
    try {
      accessSync(f, constants.X_OK);
      if (statSync(f).isFile()) return f;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** Is the package installed? Never throws. */
export function detect({ dir, uv, env = process.env } = {}) {
  dir = resolve(dir || defaultDir(env));
  if (!existsSync(join(dir, "pyproject.toml")) || !existsSync(join(dir, "uv.lock"))) {
    return { available: false, reason: `local evidence package not installed (no ${join(dir, "pyproject.toml")})` };
  }
  const script = process.platform === "win32" ? join(dir, ".venv", "Scripts", "local-evidence.exe") : join(dir, ".venv", "bin", "local-evidence");
  if (!existsSync(join(dir, ".venv", "pyvenv.cfg")) || !existsSync(script)) {
    return { available: false, reason: `local evidence package not installed: run \`${SETUP_HINT}\`` };
  }
  const uvPath = uv ? resolve(uv) : findOnPath(process.platform === "win32" ? "uv.exe" : "uv", env.PATH || "");
  if (!uvPath || !existsSync(uvPath)) {
    return { available: false, reason: "local evidence needs `uv` on PATH, and it was not found" };
  }
  return { available: true, dir, uv: uvPath };
}

function checkSubcommand(subcommand) {
  if (!SUBCOMMANDS.includes(subcommand)) {
    throw new TypeError(`unknown local-evidence subcommand ${JSON.stringify(subcommand)}; expected one of ${SUBCOMMANDS.join(", ")}`);
  }
}

/** The exact process to start. Exported so the argv can be pinned by tests. */
export function buildInvocation(subcommand, { dir, uv, env, timeoutMs = LIMITS.timeoutMs, maxBufferBytes = LIMITS.maxBufferBytes }) {
  checkSubcommand(subcommand);
  return {
    file: uv,
    args: ["run", "--offline", "--frozen", "--no-sync", "--project", dir, "local-evidence", subcommand],
    options: {
      cwd: dir,
      env: childEnv(env),
      shell: false,
      windowsHide: true,
      // Own process group, so the timeout can kill uv AND the python it starts.
      detached: process.platform !== "win32",
      timeout: timeoutMs,
      maxBuffer: maxBufferBytes,
      killSignal: "SIGKILL",
    },
  };
}

function killTree(child) {
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

// Children run in their own process group (so a timeout can kill the tree),
// which also means a terminal Ctrl-C does not reach them. Take them down when
// this process exits or is signalled. A signal handler is installed only
// while a child is running, and when it is the only handler the signal is
// re-raised afterwards, so the parent's default behaviour is unchanged.
const active = new Set();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const onExit = () => { for (const c of active) killTree(c); };
const onSignal = (sig) => {
  onExit();
  if (process.listenerCount(sig) === 1) {
    unwatch();
    process.kill(process.pid, sig);
  }
};
const handlers = Object.fromEntries(SIGNALS.map((s) => [s, () => onSignal(s)]));
function watch(child) {
  if (active.size === 0) {
    process.on("exit", onExit);
    for (const s of SIGNALS) process.on(s, handlers[s]);
  }
  active.add(child);
}
function unwatch(child) {
  if (child) active.delete(child);
  if (!child || active.size === 0) {
    process.removeListener("exit", onExit);
    for (const s of SIGNALS) process.removeListener(s, handlers[s]);
  }
}

function spawnJson(inv, input) {
  return new Promise((done) => {
    const { timeout, maxBuffer, ...opts } = inv.options;
    let child;
    try {
      child = spawn(inv.file, inv.args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return done({ spawnError: e });
    }
    watch(child);
    const out = [];
    let outBytes = 0;
    let err = "";
    let reason = null; // why we killed it
    const timer = setTimeout(() => { reason = "timeout"; killTree(child); }, timeout);

    child.stdout.on("data", (c) => {
      outBytes += c.length;
      if (outBytes > maxBuffer) {
        if (!reason) { reason = "output_too_large"; killTree(child); }
        return;
      }
      out.push(c);
    });
    child.stderr.on("data", (c) => { err = (err + c.toString("utf8")).slice(-LIMITS.maxStderrChars); });
    child.stdin.on("error", () => { /* child exited before reading; reported via exit */ });
    child.on("error", (e) => { clearTimeout(timer); unwatch(child); done({ spawnError: e }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      unwatch(child);
      done({ code, signal, reason, stdout: Buffer.concat(out).toString("utf8"), stderr: err });
    });
    child.stdin.end(input);
  });
}

const fail = (code, message) => ({ available: true, ok: false, error: { code, message } });

/**
 * Run one subcommand. Resolves to one of the result shapes above. Rejects only
 * for programmer error (an unknown subcommand).
 */
export async function runLocalEvidence(subcommand, payload, opts = {}) {
  checkSubcommand(subcommand);
  const env = opts.env || process.env;
  const found = detect({ dir: opts.dir, uv: opts.uv, env });
  if (!found.available) return found;

  let input;
  try {
    input = JSON.stringify(payload);
  } catch (e) {
    return fail("input_error", `request is not JSON-serialisable: ${e.message}`);
  }
  if (typeof input !== "string") return fail("input_error", "request is not JSON-serialisable");
  if (Buffer.byteLength(input, "utf8") > LIMITS.maxInputBytes) {
    return fail("input_too_large", `request is over ${LIMITS.maxInputBytes} bytes; split it`);
  }
  const inv = buildInvocation(subcommand, {
    dir: found.dir,
    uv: found.uv,
    env,
    timeoutMs: opts.timeoutMs ?? LIMITS.timeoutMs,
    maxBufferBytes: opts.maxBufferBytes ?? LIMITS.maxBufferBytes,
  });
  const r = await spawnJson(inv, input);

  if (r.spawnError) {
    return { available: false, reason: `could not start uv: ${r.spawnError.code || r.spawnError.message}` };
  }
  if (r.reason === "timeout") return fail("timeout", `local-evidence ${subcommand} did not finish in ${inv.options.timeout} ms`);
  if (r.reason === "output_too_large") return fail("output_too_large", `local-evidence ${subcommand} wrote more than ${inv.options.maxBuffer} bytes`);

  let body = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    /* handled below */
  }
  const isObject = body !== null && typeof body === "object" && !Array.isArray(body);
  const cliError = isObject && body.error && typeof body.error === "object" ? body.error : null;

  if (r.code === 3) {
    // Models not set up, or the `tables` extra not installed: degrade, don't fail.
    return { available: false, reason: String(cliError?.message || r.stderr.trim() || "local evidence models are not set up") };
  }
  if (r.code !== 0) {
    if (cliError) return fail(String(cliError.code || "failed"), String(cliError.message || ""));
    return fail("failed", `local-evidence ${subcommand} exited ${r.code ?? r.signal}: ${r.stderr.trim()}`);
  }
  if (!isObject || cliError) return fail("malformed_output", `local-evidence ${subcommand} did not return a JSON object`);
  return { available: true, ok: true, result: body };
}

/** { queries: string[], passages: string[], top_k?, candidates? } -> ranked passage indices. */
export const retrieve = (request, opts) => runLocalEvidence("retrieve", request, opts);
/** [{ claim, passage }] -> [{ label, scores, evidence_span, considered, ... }]. */
export const nli = (pairs, opts) => runLocalEvidence("nli", pairs, opts);
/** Absolute path to a local PDF -> { tables: [{ page, index, rows }], pages_scanned }. */
export const tables = (pdfPath, opts) => runLocalEvidence("tables", { path: pdfPath }, opts);

/** The line a review prints when local evidence did not contribute. null when it did. */
export function skipNote(result) {
  if (!result) return "Local evidence scoring skipped: no result";
  if (!result.available) return `Local evidence scoring skipped: ${result.reason}`;
  if (!result.ok) return `Local evidence scoring failed (${result.error.code}): ${result.error.message}. Review continued without it.`;
  return null;
}

// CLI: `node scripts/local-evidence.mjs status` | `<subcommand> < request.json`
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [sub] = process.argv.slice(2);
  if (sub === "status" || !sub) {
    const d = detect();
    process.stdout.write(JSON.stringify(d.available ? d : { ...d, note: skipNote(d) }, null, 2) + "\n");
  } else {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
    } catch (e) {
      process.stderr.write(`stdin is not JSON: ${e.message}\n`);
      process.exit(2);
    }
    let res;
    try {
      res = await runLocalEvidence(sub, payload);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    const note = skipNote(res);
    if (note) process.stderr.write(note + "\n");
    process.exit(res.available && res.ok ? 0 : 1);
  }
}
