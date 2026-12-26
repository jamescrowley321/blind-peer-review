// models-config.mjs — validate + normalize caller-supplied pi models.json config.
//
// Extracted from action.yml so the security-relevant validation is unit-tested
// (scripts/models-config.test.mjs) and reusable. The action's "Write pi
// models.json" step calls `writeModelsConfig(raw, home)`.
//
// SECURITY: this config is written to ~/.pi/agent/models.json and consumed by pi
// to configure the provider requests that carry the caller's API key (e.g.
// OPENROUTER_API_KEY). A models.json that overrides a provider `baseUrl` /
// `endpoint` / `headers` / `apiKey` could redirect those key-bearing requests to
// an attacker-controlled host. This is a public reusable action — we cannot
// control how a caller sources `models_config` — so we enforce a STRICT
// ALLOWLIST and reject anything outside it, loudly. Only the shape the action is
// meant to support is accepted: per-model OpenRouter routing preferences under
// providers.<provider>.modelOverrides.<model>.compat.openRouterRouting.

import { mkdirSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";

// Cap input size so a runaway/abusive value can't OOM JSON.parse or fill disk.
// models.json for routing preferences is a few hundred bytes; 64 KiB is generous.
export const MAX_BYTES = 64 * 1024;

// Allowed keys at each level of the accepted shape. Anything else is rejected.
// The security boundary is two-fold: (1) only this key set is accepted, and
// (2) provider-level endpoint/credential fields (baseUrl, apiKey, headers,
// endpoint) are never on the allowlist, so they are rejected — that blocks the
// secret-exfiltration path where a models.json redirects the key-bearing request.
// The openRouterRouting values are OpenRouter provider-selection hints (slugs,
// prices, booleans) sent as-is to OpenRouter's `provider` field — never URLs —
// so order/only/max_price/etc. are safe to pass through (verified against pi's
// docs/models.md `openRouterRouting` table).
const ALLOWED = {
  top: ["providers"],
  provider: ["modelOverrides"],
  model: ["compat"],
  compat: ["openRouterRouting"],
  openRouterRouting: [
    "zdr",
    "sort",
    "quantizations",
    "ignore",
    "order",
    "allow_fallbacks",
    "max_price",
    "only",
    "require_parameters",
    "data_collection",
    "enforce_distillable_text",
    "preferred_min_throughput",
  ],
};

// Reserved names that are legal JSON object keys but would mutate the prototype
// chain if used as bracket-assignment keys on a plain {} (CWE-1321). Reject them
// loudly so a caller can't silently lose a guardrail branch via {"__proto__":...}.
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
function assertSafeKey(key, where) {
  if (RESERVED.has(key)) {
    throw new Error(`models_config: rejected reserved key '${key}' at ${where}`);
  }
}

function isObj(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isStr(v) {
  return typeof v === "string";
}
function isArr(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}
// Routing-preference values: OpenRouter accepts booleans, strings, numbers,
// arrays of slugs, and plain objects (sort: {by,partition}, max_price: {prompt,completion}).
// All are safe to pass through; none are endpoints.
function isRouteVal(v) {
  if (v === null) return false;
  const t = typeof v;
  return t === "boolean" || t === "string" || t === "number" || Array.isArray(v) || isObj(v);
}

/**
 * Validate caller-supplied JSON for pi's models.json against the strict allowlist.
 * Returns a normalized plain object safe to write. Throws Error on any violation.
 * @param {string} raw - the raw models_config input
 */
export function validateModelsConfig(raw) {
  if (typeof raw !== "string") {
    throw new Error("models_config is not a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("models_config is empty");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_BYTES) {
    throw new Error(
      `models_config exceeds ${MAX_BYTES} bytes (got ${Buffer.byteLength(trimmed, "utf8")})`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(`models_config is not valid JSON: ${e.message}`);
  }
  if (!isObj(parsed)) {
    throw new Error(
      `models_config must be a JSON object (got ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed})`,
    );
  }

  // Walk and reject any key outside the allowlist. We rebuild a clean object so
  // nothing unexpected is ever written, even if a future pi field looks safe.
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!ALLOWED.top.includes(k)) {
      throw new Error(`models_config: rejected top-level key '${k}' (allowed: ${ALLOWED.top.join(", ")})`);
    }
    if (!isObj(v)) {
      throw new Error(`models_config: '${k}' must be an object`);
    }
    out[k] = {};
    for (const [provName, provVal] of Object.entries(v)) {
      if (!isStr(provName) || !provName) {
        throw new Error(`models_config: provider name must be a non-empty string`);
      }
      assertSafeKey(provName, `providers.<provider>`);
      if (!isObj(provVal)) {
        throw new Error(`models_config: providers.${provName} must be an object`);
      }
      out[k][provName] = {};
      for (const [pk, pv] of Object.entries(provVal)) {
        if (!ALLOWED.provider.includes(pk)) {
          throw new Error(
            `models_config: rejected key 'providers.${provName}.${pk}' (allowed: ${ALLOWED.provider.join(", ")})`,
          );
        }
        if (!isObj(pv)) {
          throw new Error(`models_config: providers.${provName}.${pk} must be an object`);
        }
        out[k][provName][pk] = {};
        // pv is a map of modelId -> { compat: {...} }. modelId is arbitrary
        // (e.g. "anthropic/claude-sonnet-5"), NOT allowlisted — only the keys
        // inside its value are.
        for (const [modelId, modelVal] of Object.entries(pv)) {
          if (!isStr(modelId) || !modelId) {
            throw new Error(`models_config: model id must be a non-empty string`);
          }
          assertSafeKey(modelId, `providers.${provName}.modelOverrides.<model>`);
          if (!isObj(modelVal)) {
            throw new Error(`models_config: providers.${provName}.${pk}.${modelId} must be an object`);
          }
          out[k][provName][pk][modelId] = {};
          for (const [mk, mv] of Object.entries(modelVal)) {
            if (!ALLOWED.model.includes(mk)) {
              throw new Error(
                `models_config: rejected key 'providers.${provName}.${pk}.${modelId}.${mk}' (allowed: ${ALLOWED.model.join(", ")})`,
              );
            }
            if (!isObj(mv)) {
              throw new Error(`models_config: providers.${provName}.${pk}.${modelId}.${mk} must be an object`);
            }
            out[k][provName][pk][modelId][mk] = {};
            for (const [ck, cv] of Object.entries(mv)) {
              if (!ALLOWED.compat.includes(ck)) {
                throw new Error(
                  `models_config: rejected key 'providers.${provName}.${pk}.${modelId}.${mk}.${ck}' (allowed: ${ALLOWED.compat.join(", ")})`,
                );
              }
              if (!isObj(cv)) {
                throw new Error(`models_config: ...${ck} must be an object`);
              }
              out[k][provName][pk][modelId][mk][ck] = {};
              for (const [rk, rv] of Object.entries(cv)) {
                if (!ALLOWED.openRouterRouting.includes(rk)) {
                  throw new Error(
                    `models_config: rejected routing key '...${ck}.${rk}' (allowed: ${ALLOWED.openRouterRouting.join(", ")})`,
                  );
                }
                if (!isRouteVal(rv)) {
                  throw new Error(`models_config: ${ck}.${rk} must be a boolean, string, number, array, or object`);
                }
                out[k][provName][pk][modelId][mk][ck][rk] = rv;
              }
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Resolve the pi models.json path for a given home directory.
 * @param {string|undefined} home
 */
export function modelsJsonPath(home) {
  if (!home || typeof home !== "string") {
    throw new Error("HOME is not set; cannot locate ~/.pi/agent/models.json");
  }
  return join(home, ".pi", "agent", "models.json");
}

/**
 * Write validated models_config to ~/.pi/agent/models.json, or — when raw is
 * empty/whitespace — remove any pre-existing file so behavior never depends on
 * stale runner state (matters on non-ephemeral runners). Throws on any error.
 * @param {string} raw - the raw models_config input
 * @param {string|undefined} home - process.env.HOME
 * @returns {{path: string, action: "wrote"|"removed"|"noop"}} info
 */
export function writeModelsConfig(raw, home) {
  const trimmed = (raw || "").trim();
  // Empty/omitted input: opt-out. Do NOT require HOME here — a caller who never
  // set models_config must not fail just because this step always runs. If HOME
  // is available, clean any stale file from a prior run on a persistent runner;
  // if HOME is unset, there's nothing we can locate to clean, so no-op.
  if (!trimmed) {
    if (home) {
      const file = modelsJsonPath(home);
      if (existsSync(file)) {
        unlinkSync(file);
        return { path: file, action: "removed" };
      }
    }
    return { path: home ? modelsJsonPath(home) : "<unset>", action: "noop" };
  }
  // Non-empty: validate first (cheap, no FS), then require HOME to write.
  const validated = validateModelsConfig(raw);
  const file = modelsJsonPath(home);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(file, JSON.stringify(validated, null, 2) + "\n", { mode: 0o600 });
  return { path: file, action: "wrote" };
}

/**
 * Model ids a validated models_config carries routing overrides for.
 * `providers.<provider>.modelOverrides.<model>` — the <model> keys, deduped.
 */
export function overriddenModelIds(config) {
  const ids = new Set();
  for (const provider of Object.values(config?.providers ?? {})) {
    for (const id of Object.keys(provider?.modelOverrides ?? {})) ids.add(id);
  }
  return [...ids];
}

/**
 * Warn when the routing overrides name no model the lens will actually use.
 *
 * The overrides are keyed BY MODEL ID, so a config written for one slug applies
 * to nothing once `model:` moves to another. Nothing else notices: the JSON is
 * still structurally valid, pi still starts, the lens still reviews — and a
 * `zdr: true` / `data_collection: deny` floor that the caller believes is in
 * force is simply not applied to any request. A silently dropped privacy control
 * is worth a loud warning even though it cannot fail the job: failing would break
 * every caller who deliberately pins overrides for a model set wider than one
 * lens run (the per-lens model matrix does exactly that).
 *
 * Returns the warning string, or null when the config covers this model.
 */
export function modelKeyMismatch(config, model) {
  const active = (model || "").trim();
  if (!active) return null;               // no model pinned: the default applies, nothing to check
  const ids = overriddenModelIds(config);
  if (ids.length === 0) return null;      // overrides for nothing in particular
  if (ids.includes(active)) return null;
  return (
    `models_config has routing overrides for ${ids.map((i) => `'${i}'`).join(", ")} ` +
    `but this lens runs '${active}', so NONE of them apply to this request — any ` +
    `zdr/data_collection floor they set is silently not in force. Add a ` +
    `'${active}' entry under providers.<provider>.modelOverrides (the keys are ` +
    `model ids; changing 'model:' does not change them).`
  );
}

/**
 * Model ids whose overrides set an actual compliance floor.
 *
 * `zdr: true` and `data_collection: "deny"` are the two routing keys that are
 * privacy controls rather than preferences — price-sort or maker-ignore being
 * dropped costs money or quality, but a dropped ZDR floor sends the diff to a
 * provider the caller wrote the config specifically to exclude.
 */
export function floorModelIds(config) {
  const ids = new Set();
  for (const provider of Object.values(config?.providers ?? {})) {
    for (const [id, ov] of Object.entries(provider?.modelOverrides ?? {})) {
      const routing = ov?.compat?.openRouterRouting ?? {};
      if (routing.zdr === true || routing.data_collection === "deny") ids.add(id);
    }
  }
  return [...ids];
}

/**
 * The narrow case that must FAIL rather than warn (#75).
 *
 * `modelKeyMismatch` below warns whenever the overrides name no model this lens
 * runs, and stays a warning on purpose: under the per-lens model matrix a caller
 * legitimately pins a wider model set than any single run uses, so "no entry for
 * this run's model" is not by itself a mistake.
 *
 * But when the overrides set a compliance floor AND this lens's model has no
 * entry at all, the build is green while the diff routes to a provider the floor
 * was written to exclude. Warnings do not stop a merge, and someone who can edit
 * the caller workflow can arrange that silence deliberately. So this one fails.
 *
 * Deliberately NOT triggered when the running model HAS an entry — a caller may
 * floor some models and not others, and that config keeps working. The single
 * config this rejects is "a floor is in force somewhere, and this run is outside
 * it entirely", which is the one that is silent about losing the control. A
 * caller who really means it says so with `allow_unfloored_model: true`, so the
 * silence is chosen rather than inherited.
 *
 * Returns the error string, or null when there is nothing to fail on.
 */
export function complianceFloorGap(config, model) {
  const active = (model || "").trim();
  if (!active) return null;
  const floored = floorModelIds(config);
  if (floored.length === 0) return null;          // no floor set: nothing to lose
  if (overriddenModelIds(config).includes(active)) return null; // this run is covered
  return (
    `models_config sets a zdr/data_collection floor for ${floored.map((i) => `'${i}'`).join(", ")} ` +
    `but this lens runs '${active}', which has no entry at all — so the diff would be sent ` +
    `with none of that floor in force, on a green build. Add a '${active}' entry under ` +
    `providers.<provider>.modelOverrides, or set 'allow_unfloored_model: true' to state ` +
    `that running this model unfloored is intended.`
  );
}

// CLI entrypoint for the action step: `node models-config.mjs` reads MODELS_CONFIG,
// MODEL and HOME from env, writes (or cleans), and prints a GitHub Actions summary.
// Exits non-zero on any validation error (loud failure).
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const raw = process.env.MODELS_CONFIG || "";
    const { path: p, action } = writeModelsConfig(raw, process.env.HOME);
    if (action === "wrote") console.log(`Wrote ${p}`);
    else if (action === "removed") console.log(`Removed stale ${p}`);
    else console.log(`No models_config supplied; no ${p} to remove.`);
    if (action === "wrote") {
      const config = validateModelsConfig(raw);
      // CHAIN: every model this lens job's fallback chain may run (#240),
      // comma-separated, from the "Resolve the fallback chain" step. Each
      // entry gets the same floor check as a single MODEL.
      const chain = String(process.env.CHAIN || "").split(",").map((m) => m.trim()).filter(Boolean);
      const models = chain.length ? chain : [process.env.MODEL];
      for (const model of models) {
        // A dropped compliance floor fails the step; a merely-inapplicable override
        // set stays a warning. Opt-out is explicit and has to be spelled in the
        // caller workflow, where it is reviewable, not inferred from the config.
        if (process.env.ALLOW_UNFLOORED_MODEL !== "true") {
          const gap = complianceFloorGap(config, model);
          if (gap) {
            console.log(`::error::${gap}`);
            process.exit(1);
          }
        }
        const warning = modelKeyMismatch(config, model);
        if (warning) console.log(`::warning::${warning}`);
      }
    }
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exit(1);
  }
}
