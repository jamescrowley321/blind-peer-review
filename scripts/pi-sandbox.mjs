// pi-sandbox.mjs — a private, temporary pi config for one local review run (#215).
//
// Local runs used to start the user's own `pi`, with their interactive
// ~/.pi/agent settings. Two of those change what a review does and costs:
// pi's built-in retries (a failed request is silently re-sent, and re-billed)
// and automatic compaction (a long review is summarised mid-run, so the lens no
// longer sees the diff it was asked to review). And a run could not add routing
// floors without editing the user's own ~/.pi/agent/models.json.
//
// So each run gets its own agent directory under the OS temp dir:
//
//   <tmp>/bpr-pi-XXXXXX/            0700, from mkdtemp
//     .pi/agent/settings.json       PI_SANDBOX_SETTINGS below
//     .pi/agent/models.json         validated routing floors (only if any)
//
// and pi is pointed at it with PI_CODING_AGENT_DIR. Nothing is written to the
// user's ~/.pi. No credential is written either: the key stays in the
// environment, which pi reads after (empty) auth.json and models.json.
//
// Verified against pi 1.10.0 (@earendil-works/pi-coding-agent):
//   - PI_CODING_AGENT_DIR: docs/environment-variables.md, docs/configuration.md;
//     dist/config.js getAgentDir() reads it on every call. Set it in the child's
//     environment rather than passing --agent-dir: config.js warns that the flag
//     is applied after modules load, so the variable is the more robust route.
//   - retry.enabled, retry.provider.maxRetries, compaction.enabled:
//     docs/settings.md ("Compaction", "Network" tables), schemas/settings.schema.json;
//     dist/core/agent-session.js gates agent retries (_prepareRetry,
//     _willRetryAfterAgentEnd) on retry.enabled and every compaction path
//     (_checkCompaction, shouldCompact) on compaction.enabled.
//   - Project .pi/settings.json overrides agent-dir settings (docs/settings.md),
//     so callers must also pass --no-approve to stop a repo under review from
//     turning retries back on (docs/security.md, "Project trust").
//
// Which floors apply (MODELS_CONFIG, a preset, or the user's
// ~/.config/blind-peer-review/models.json) is decided by routing-floors.mjs.
// Routing floors are written by models-config.mjs's writeModelsConfig — the same
// function and the same allowlist the action uses in CI — and the compliance
// floor check fails here exactly as it fails the CI step.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  complianceFloorGap, floorModelIds, modelKeyMismatch, validateModelsConfig, writeModelsConfig,
} from "./models-config.mjs";

/**
 * pi settings for a review run. The fallback chain owns retries (#212), so pi's
 * own agent-level retry and provider-level retry are both off, and automatic
 * compaction (threshold and overflow recovery) is off.
 */
export const PI_SANDBOX_SETTINGS = Object.freeze({
  retry: Object.freeze({ enabled: false, provider: Object.freeze({ maxRetries: 0 }) }),
  compaction: Object.freeze({ enabled: false }),
});

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Create the sandbox. Throws — leaving nothing on disk — if models_config is
 * outside the allowlist, or sets a compliance floor that misses `model`.
 *
 * @param {object}  [opts]
 * @param {string}  [opts.modelsConfig]         raw models_config JSON ("" / undefined: none)
 * @param {string}  [opts.model]                model this run uses, for the floor check
 * @param {string[]} [opts.models]              every model this run may use (one per lens
 *                                              under a preset, and every entry of each lens's
 *                                              fallback chain, #212); checked with `model`
 * @param {boolean} [opts.allowUnflooredModel]  the CI `allow_unfloored_model` escape hatch
 * @param {string}  [opts.tmpRoot]              parent dir (default os.tmpdir())
 * @param {boolean} [opts.cleanupOnExit]        also delete on process exit and SIGINT/SIGTERM/SIGHUP
 * @returns {{root: string, agentDir: string, warnings: string[],
 *            env: (base?: object) => object, cleanup: () => void}}
 */
export function createPiSandbox({
  modelsConfig = "", model = "", models = [], allowUnflooredModel = false, tmpRoot = tmpdir(), cleanupOnExit = false,
} = {}) {
  // Validate before touching the filesystem, so a rejected config leaves nothing.
  const warnings = [];
  // Every distinct model the run sends a request to. A floor is checked against
  // each: one lens on an uncovered model is enough to send the diff unfloored.
  const used = [...new Set([model, ...(models || [])].map((m) => (m || "").trim()).filter(Boolean))];
  if ((modelsConfig || "").trim()) {
    const config = validateModelsConfig(modelsConfig);
    if (!allowUnflooredModel) {
      // complianceFloorGap has nothing to compare when no model is pinned, but
      // then pi runs its own default model, which no floor entry is known to
      // cover. Fail closed rather than send the diff with the floor unapplied.
      const floored = floorModelIds(config);
      if (!used.length && floored.length) {
        throw new Error(
          `The routing floors (MODELS_CONFIG, or the preset's models_config) set a zdr/data_collection floor for ${floored.map((i) => `'${i}'`).join(", ")} ` +
          `but no model is pinned, so pi would run its default model with none of that floor ` +
          `in force. Pin the model (--model / MODEL / BPR_MODEL), or set ALLOW_UNFLOORED_MODEL=true ` +
          `to state that running unfloored is intended.`,
        );
      }
      for (const m of used) {
        const gap = complianceFloorGap(config, m);
        if (gap) throw new Error(gap);
      }
    }
    for (const m of used) {
      const warning = modelKeyMismatch(config, m);
      if (warning) warnings.push(warning);
    }
  }

  const root = mkdtempSync(join(tmpRoot, "bpr-pi-"));
  const agentDir = join(root, ".pi", "agent");
  let removed = false;
  const onExit = () => cleanup();
  const onSignal = (sig) => {
    cleanup();
    // Re-raise with the default disposition, so the process still dies by the
    // signal (exit status 128+n) instead of carrying on with the review.
    process.kill(process.pid, sig);
  };
  function cleanup() {
    if (cleanupOnExit) {
      process.removeListener("exit", onExit);
      for (const s of SIGNALS) process.removeListener(s, onSignal);
    }
    if (removed) return;
    removed = true;
    rmSync(root, { recursive: true, force: true });
  }

  try {
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(PI_SANDBOX_SETTINGS, null, 2) + "\n", { mode: 0o600 });
    // writeModelsConfig takes a HOME and writes <home>/.pi/agent/models.json —
    // the sandbox root is that HOME. Empty input is a no-op on a fresh dir.
    writeModelsConfig(modelsConfig || "", root);
  } catch (e) {
    cleanup();
    throw e;
  }

  if (cleanupOnExit) {
    process.on("exit", onExit);
    for (const s of SIGNALS) process.once(s, onSignal);
  }

  return {
    root,
    agentDir,
    warnings,
    /** The child's environment: `base` with pi pointed at the sandbox. */
    env(base = process.env) {
      const env = { ...base, PI_CODING_AGENT_DIR: agentDir };
      // Would send session files (the full prompt and diff) outside the sandbox.
      delete env.PI_CODING_AGENT_SESSION_DIR;
      return env;
    },
    cleanup,
  };
}

/** Run `fn(sandbox)` and always delete the sandbox afterwards. */
export async function withPiSandbox(opts, fn) {
  const box = createPiSandbox(opts);
  try {
    return await fn(box);
  } finally {
    box.cleanup();
  }
}

/**
 * Sandbox options from the environment, named as the action's step env is.
 * `model` may be one model or every model of the run's chains (#212).
 * `floors` is routing-floors.mjs's resolveFloors() result (MODELS_CONFIG, then
 * a preset's models_config, then the user file, #238); when given, its
 * models_config is used as is. Without it, `fallbackConfig` is a preset's
 * models_config, used when MODELS_CONFIG is unset: an explicit value wins,
 * field by field, as in the action.
 */
export function sandboxOptionsFromEnv(env, model, { fallbackConfig = "", floors = null } = {}) {
  const models = Array.isArray(model) ? model.filter(Boolean) : [];
  return {
    modelsConfig: floors ? floors.modelsConfig : (env.MODELS_CONFIG || "").trim() ? env.MODELS_CONFIG : fallbackConfig || "",
    model: Array.isArray(model) ? models[0] || "" : model || "",
    models,
    allowUnflooredModel: env.ALLOW_UNFLOORED_MODEL === "true",
  };
}
