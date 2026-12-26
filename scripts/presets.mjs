// presets.mjs — named model presets: lens_models + default_model + models_config
// set together from one committed, tested file under presets/.
//
// Why: getting OpenRouter routing right meant hand-writing models_config for
// every model a matrix can emit and keeping it in step with lens_models by hand.
// Miss one slug and that lens runs without its zdr/data_collection floor (or the
// job fails). A preset carries all three, and scripts/presets.test.mjs proves for
// each shipped file that the three agree, that every model is in pi's catalogue,
// and that every model is backed by eval results for each lens it is given.
//
// Precedence is per field: an explicit `lens_models`, `default_model` or
// `models_config` replaces the preset's value for that field only. Replacing the
// models but keeping the preset's floors fails at the lens step (complianceFloorGap)
// rather than running unfloored — the same rule a hand-written config gets.
//
// SECURITY: the preset's models_config goes through validateModelsConfig — the
// same strict allowlist as a caller's — at load time and again in the lens step.
// The preset name becomes a file name, so it is held to a slug and resolved only
// inside <action>/presets/.
//
// File format (presets/<name>.json):
//   {
//     "name": "<name>",                       // must equal the file name
//     "summary": "<one line>",
//     "default_model": "<slug>" | ["<slug>", ...],
//     "lens_models": { "<lens>": "<slug>" | ["<slug>", ...] },   // a fallback chain (#212)
//     "models_config": { "providers": { "openrouter": { "modelOverrides": { ... } } } },
//     "evidence": { "<slug>": { "results": ["evals/results/.../<run>.json"], "zdr": "<what is known about its ZDR / data-policy routing>" } }
//   }
//
// CLI (action step): reads PRESET, LENS_MODELS, DEFAULT_MODEL, MODELS_CONFIG,
// ACTION_PATH; appends EFFECTIVE_LENS_MODELS / EFFECTIVE_DEFAULT_MODEL /
// EFFECTIVE_MODELS_CONFIG to GITHUB_ENV.

import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

import { validateModelsConfig, overriddenModelIds } from "./models-config.mjs";
import { readRegistry } from "./lens-matrix.mjs";
import { parseModelChain } from "./lens-chain.mjs";

export const PRESET_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEYS = ["name", "summary", "default_model", "lens_models", "models_config", "evidence"];
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function presetsDir(actionPath) {
  return join(actionPath, "presets");
}

/** Names of the shipped presets, sorted. */
export function listPresets(actionPath) {
  const dir = presetsDir(actionPath);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .filter((n) => PRESET_NAME.test(n))
    .sort();
}

/** Model slugs pi's pinned OpenRouter catalogue knows. */
export function loadCatalogue(actionPath) {
  const p = join(actionPath, "scripts", "pi-openrouter-limits.json");
  const j = JSON.parse(readFileSync(p, "utf8"));
  return new Set([...Object.keys(j.maxTokens || {}), ...Object.keys(j.contextWindow || {})]);
}

/** Parse presets/<name>.json. Structural checks only; see loadPreset for the rest. */
export function readPreset(name, actionPath) {
  if (typeof name !== "string" || !PRESET_NAME.test(name)) {
    throw new Error(`preset: '${name}' is not a valid preset name (lowercase letters, digits and '-')`);
  }
  const file = join(presetsDir(actionPath), `${name}.json`);
  if (!existsSync(file)) {
    throw new Error(`preset: unknown preset '${name}' (shipped: ${listPresets(actionPath).join(", ") || "none"})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`preset: presets/${name}.json is not valid JSON: ${e.message}`);
  }
  if (!isObj(parsed)) throw new Error(`preset: presets/${name}.json must be a JSON object`);
  if (parsed.name !== name) {
    throw new Error(`preset: presets/${name}.json declares name '${parsed.name}' — the file name and its name must match`);
  }
  return parsed;
}

/**
 * Validate a parsed preset. Returns { name, summary, default_model, lens_models,
 * models_config } with models_config normalized by validateModelsConfig.
 * Throws on the first problem.
 */
export function validatePreset(p, { names, catalogue }) {
  const where = `preset '${p?.name}'`;
  if (!isObj(p)) throw new Error("preset must be an object");
  for (const k of Object.keys(p)) {
    if (!KEYS.includes(k)) throw new Error(`${where}: unknown key '${k}' (allowed: ${KEYS.join(", ")})`);
  }
  if (typeof p.name !== "string" || !PRESET_NAME.test(p.name)) throw new Error(`${where}: 'name' must be a preset slug`);
  // A model is a slug or a fallback chain of them (#212); a string stays a
  // string, so a one-model preset reads as it always did.
  // A JSON string is one slug, a JSON array is a chain; the comma form is only
  // the text that lens-matrix parses.
  const model = (v, field) => {
    if (typeof v === "string") {
      const chain = parseModelChain(v, `${where}: ${field}`);
      if (chain.length !== 1) throw new Error(`${where}: ${field} must be one model slug, or a JSON list for a chain`);
      return chain[0];
    }
    if (!Array.isArray(v)) throw new Error(`${where}: ${field} must be a model slug or a list of them`);
    const chain = parseModelChain(v, `${where}: ${field}`);
    if (!chain.length) throw new Error(`${where}: ${field} must name at least one model`);
    return chain;
  };
  const dm = model(p.default_model, "default_model");
  const lensModels = p.lens_models ?? {};
  if (!isObj(lensModels)) throw new Error(`${where}: lens_models must be an object of <lens>: <model or list>`);
  const lm = {};
  for (const [lens, m] of Object.entries(lensModels)) {
    if (RESERVED.has(lens) || !own(names, lens)) {
      throw new Error(`${where}: lens_models names an unknown lens: ${lens} (known: ${Object.keys(names).join(", ")})`);
    }
    lm[lens] = model(m, `lens_models.${lens}`);
  }
  if (!isObj(p.models_config)) throw new Error(`${where}: models_config must be an object`);
  let config;
  try {
    config = validateModelsConfig(JSON.stringify(p.models_config));
  } catch (e) {
    throw new Error(`${where}: ${e.message}`);
  }
  // A price sort turns off OpenRouter's Auto Exacto, which by default sends
  // tool-calling requests to the providers most reliable at tool calls. Every
  // lens is a tool call (submit_findings), so a preset must never trade that
  // for price. A caller's own models_config may still choose to.
  for (const [id, ov] of Object.entries(config.providers?.openrouter?.modelOverrides ?? {})) {
    const sort = ov?.compat?.openRouterRouting?.sort;
    if (sort === "price" || sort?.by === "price") {
      throw new Error(`${where}: ${id} sets sort by price, which disables Auto Exacto tool-call routing; presets must not sort by price`);
    }
  }
  const out = { name: p.name, summary: p.summary ?? "", default_model: dm, lens_models: lm, models_config: config };

  const models = presetModelIds(out);
  const unknown = models.filter((m) => !catalogue.has(m));
  if (unknown.length) {
    throw new Error(`${where}: not in pi's OpenRouter catalogue (scripts/pi-openrouter-limits.json): ${unknown.join(", ")}`);
  }
  const covered = new Set(overriddenModelIds(config));
  const uncovered = models.filter((m) => !covered.has(m));
  if (uncovered.length) {
    throw new Error(`${where}: no models_config entry for a model it can emit: ${uncovered.join(", ")}`);
  }
  return out;
}

/** readPreset + validatePreset against the shipped registry and catalogue. */
export function loadPreset(name, actionPath) {
  return validatePreset(readPreset(name, actionPath), {
    names: readRegistry(actionPath),
    catalogue: loadCatalogue(actionPath),
  });
}

/** A preset model value (slug or list) as a chain. */
const asChain = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? parseModelChain(v) : []);

/** Every model the preset can emit, deduped: every entry of default_model and of each lens's chain. */
export function presetModelIds(p) {
  return [...new Set([p.default_model, ...Object.values(p.lens_models ?? {})].flatMap(asChain).filter(Boolean))];
}

/** The chain the preset gives one lens: its own entry, else default_model. */
export function presetChainFor(p, lens) {
  const own_ = own(p.lens_models ?? {}, lens) ? asChain(p.lens_models[lens]) : [];
  return own_.length ? own_ : asChain(p.default_model);
}

/** The first model the preset gives one lens (what CI runs; #212). */
export function presetModelFor(p, lens) {
  return presetChainFor(p, lens)[0];
}

/** lens_models object -> the `<lens> = <model>[, <model>...]` text lens-matrix.mjs parses. */
export function lensModelsText(lensModels) {
  return Object.entries(lensModels ?? {}).map(([k, v]) => `${k} = ${asChain(v).join(", ")}`).join("\n");
}

// ── Evidence ─────────────────────────────────────────────────────────────────

function upstreamFailures(result) {
  return (result.fixtures || []).filter((f) => /UPSTREAM/i.test(f.reason || "")).length;
}

function clears(lensScore, t) {
  return lensScore.recall >= t.mustBlockRecall
    && lensScore.falsePositiveRate <= t.falsePositiveRate
    && lensScore.jsonValidityRate >= t.jsonValidity;
}

/**
 * Sort key, compared as a string: the results directory's date prefix, then the
 * zero-padded run id. Only the date is taken from the directory name: the rest
 * of it ('ceiling-8000' vs 'ceiling-32000') does not order runs in time.
 */
function recency(rel) {
  const m = rel.match(/results\/(\d{4}-\d{2}-\d{2})[^/]*\/.*\.(\d+)\.json$/);
  return m ? `${m[1]}#${m[2].padStart(20, "0")}` : `0000-00-00#${rel}`;
}

/**
 * Check a preset against evals/results. Returns a list of problems (empty = OK).
 *
 * For each model, over the result files it cites:
 *   - each file must exist under evals/results/ and be a result for that model;
 *   - a run with any upstream (provider) failure is not a measurement;
 *   - every valid result for the model in evals/results/ must be cited, so a
 *     preset cannot be backed by its best run alone;
 *   - for every lens the preset gives the model: no false positive in ANY run
 *     (the axis that replicates), and the lens clears every scorecard threshold
 *     in the most recent run and in a majority of runs (recall does not
 *     replicate at n=1 — docs/model-selection.md §6).
 *
 * Document lenses (`"mode": "documents"` in the manifest, #233) are held out:
 * they have fixtures but no scored run yet, so a preset makes no evidence
 * claim for them and routes them to its default_model unmeasured, as
 * docs/document-review.md says. They are skipped, not given invented evidence.
 */
export function documentLensKeys(root) {
  try {
    const m = JSON.parse(readFileSync(join(root, "lenses", "manifest.json"), "utf8"));
    return new Set((m.lenses || []).filter((l) => l.mode === "documents").map((l) => l.key));
  } catch { return new Set(); }
}

export function checkEvidence(p, { names, root }) {
  const problems = [];
  const resultsRoot = resolve(root, "evals", "results");
  const lensesFor = {};
  const unmeasured = documentLensKeys(root);
  // Every entry of a lens's chain can end up reviewing it, so each must be
  // backed by evidence for that lens — a fallback is not exempt.
  for (const lens of Object.keys(names).filter((k) => !unmeasured.has(k))) {
    for (const m of presetChainFor(p, lens)) (lensesFor[m] ??= []).push(lens);
  }
  // Every valid result per model, for the no-cherry-picking rule.
  const allValid = {};
  for (const d of readdirSync(resultsRoot)) {
    const dir = join(resultsRoot, d);
    let files;
    try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (!r?.meta?.model || upstreamFailures(r) > 0) continue;
      (allValid[r.meta.model] ??= []).push(`evals/results/${d}/${f}`);
    }
  }

  for (const [model, lenses] of Object.entries(lensesFor)) {
    const cited = p.evidence?.[model]?.results ?? [];
    if (!cited.length) {
      problems.push(`${model}: no eval results cited — a preset cannot list an unmeasured model`);
      continue;
    }
    const runs = [];
    const seen = new Set();
    for (const rel of cited) {
      const abs = resolve(root, rel);
      // One run cited twice would count twice towards the majority rule.
      if (seen.has(abs)) { problems.push(`${model}: cites ${rel} more than once`); continue; }
      seen.add(abs);
      if (!abs.startsWith(resultsRoot + sep)) { problems.push(`${model}: ${rel} is outside evals/results/`); continue; }
      if (!existsSync(abs)) { problems.push(`${model}: ${rel} does not exist`); continue; }
      const r = JSON.parse(readFileSync(abs, "utf8"));
      if (r?.meta?.model !== model) { problems.push(`${model}: ${rel} is a result for '${r?.meta?.model}'`); continue; }
      const up = upstreamFailures(r);
      if (up > 0) { problems.push(`${model}: ${rel} has ${up} upstream-failed fixture(s) — not a measurement`); continue; }
      runs.push({ rel, r });
    }
    for (const rel of allValid[model] ?? []) {
      if (!seen.has(resolve(root, rel))) problems.push(`${model}: does not cite valid run ${rel}`);
    }
    if (!runs.length) continue;
    runs.sort((a, b) => (recency(a.rel) < recency(b.rel) ? 1 : -1));
    for (const lens of lenses) {
      const scored = runs.filter(({ r }) => r.lenses?.[lens]);
      if (!scored.length) { problems.push(`${model}: no cited run scored lens ${lens}`); continue; }
      const fp = scored.filter(({ r }) => r.lenses[lens].falsePositiveRate > r.meta.thresholds.falsePositiveRate);
      if (fp.length) problems.push(`${model}: ${lens} false positive in ${fp.map((x) => x.rel).join(", ")}`);
      const ok = scored.filter(({ r }) => clears(r.lenses[lens], r.meta.thresholds));
      if (!clears(scored[0].r.lenses[lens], scored[0].r.meta.thresholds)) {
        problems.push(`${model}: ${lens} does not clear the scorecard in its most recent run ${scored[0].rel}`);
      }
      if (ok.length * 2 <= scored.length) {
        problems.push(`${model}: ${lens} clears the scorecard in only ${ok.length} of ${scored.length} runs`);
      }
    }
  }
  return problems;
}

// ── Resolution ───────────────────────────────────────────────────────────────

/**
 * Effective model inputs. With no preset, the inputs pass through untouched.
 * With one, each of lens_models / default_model / models_config comes from the
 * preset unless the caller set it explicitly (non-blank).
 * @returns {{preset: string|null, lensModels: string, defaultModel: string, modelsConfig: string, fromPreset: string[]}}
 */
export function resolveModelInputs({ preset = "", lensModels = "", defaultModel = "", modelsConfig = "", actionPath }) {
  const name = String(preset || "").trim();
  if (!name) return { preset: null, lensModels, defaultModel, modelsConfig, fromPreset: [] };
  const p = loadPreset(name, actionPath);
  const fromPreset = [];
  const pick = (explicit, field, value) => {
    if (String(explicit || "").trim()) return explicit;
    fromPreset.push(field);
    return value;
  };
  return {
    preset: name,
    lensModels: pick(lensModels, "lens_models", lensModelsText(p.lens_models)),
    defaultModel: pick(defaultModel, "default_model", asChain(p.default_model).join(", ")),
    modelsConfig: pick(modelsConfig, "models_config", JSON.stringify(p.models_config)),
    fromPreset,
  };
}

/**
 * Local runs (scripts/run-local.mjs): which model each lens runs on.
 * An explicit model (--model / MODEL) wins over the preset; with neither, the
 * runner's fallback. Each may be a chain ("a/b, c/d"; #212). Returns
 * { preset, chainFor(lens), modelFor(lens) } — `preset` is the validated
 * preset (or null), whose models_config the isolated local pi config (#215)
 * writes; this module never touches ~/.pi.
 */
export function localModelChooser({ preset = "", model = null, fallback, root }) {
  const name = String(preset || "").trim();
  const p = name ? loadPreset(name, root) : null;
  const explicit = model ? parseModelChain(model, "--model / MODEL") : [];
  const dflt = parseModelChain(fallback, "--model / MODEL");
  const chainFor = (lens) => (explicit.length ? explicit : p ? presetChainFor(p, lens) : dflt);
  return {
    preset: p,
    chainFor,
    modelFor: (lens) => chainFor(lens)[0],
  };
}

/**
 * mode=lens: the lens runs the action's `model` input, which in the documented
 * setup is the config job's matrix entry (`model: ${{ matrix.model }}`). The
 * preset does not choose it here, for two reasons: `model` has a non-empty
 * default, so the action cannot tell "unset" from "set to the default"; and a
 * config job may have overridden the preset's lens_models, which the lens job
 * never sees. The preset's part in mode=lens is models_config. This returns a
 * warning when the model differs from the preset's choice for the lens, or null.
 */
export function lensModeNote({ preset = "", lens, model, actionPath }) {
  const name = String(preset || "").trim();
  if (!name) return null;
  const want = presetModelFor(loadPreset(name, actionPath), lens);
  if (!model || model === want) return null;
  return `${lens} runs ${model}, but preset '${name}' gives it ${want}. In mode=lens the model comes from the ` +
    "`model` input, not the preset: pass `model: ${{ matrix.model }}` from the config job, or ignore this if " +
    "the config job overrode lens_models or default_model on purpose.";
}

/**
 * mode=lens: the config job puts `preset` on every matrix entry. A lens job
 * that does not pass it on runs with no preset models_config, so with no
 * models_config of its own the diff goes out with no routing floor. Returns a
 * warning when the matrix entry's preset and the lens job's differ, or null.
 */
export function lensPresetWiringNote({ preset = "", matrixPreset = "" }) {
  const mine = String(preset || "").trim();
  const theirs = String(matrixPreset || "").trim();
  if (!theirs || mine === theirs) return null;
  return mine
    ? `This matrix entry carries preset '${theirs}' but this lens job was given '${mine}'. The lens runs with '${mine}'.`
    : `This matrix entry carries preset '${theirs}' but this lens job was given no \`preset\`, so the preset's ` +
      "models_config (its routing floors) does not apply here. Add `preset: ${{ matrix.preset }}` to the lens job.";
}

/** GITHUB_ENV text for {NAME: value}, each heredoc-delimited with a random token. */
export function envFileEntries(vars) {
  let out = "";
  for (const [k, v] of Object.entries(vars)) {
    const value = String(v ?? "");
    let delim;
    do { delim = `EOF_${randomBytes(12).toString("hex")}`; } while (value.includes(delim));
    out += `${k}<<${delim}\n${value}\n${delim}\n`;
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const r = resolveModelInputs({
      preset: process.env.PRESET,
      lensModels: process.env.LENS_MODELS,
      defaultModel: process.env.DEFAULT_MODEL,
      modelsConfig: process.env.MODELS_CONFIG,
      actionPath: process.env.ACTION_PATH || ".",
    });
    if (!process.env.GITHUB_ENV) throw new Error("GITHUB_ENV is not set");
    appendFileSync(process.env.GITHUB_ENV, envFileEntries({
      EFFECTIVE_LENS_MODELS: r.lensModels,
      EFFECTIVE_DEFAULT_MODEL: r.defaultModel,
      EFFECTIVE_MODELS_CONFIG: r.modelsConfig,
    }));
    if (process.env.MODE === "lens") {
      const wiring = lensPresetWiringNote({ preset: process.env.PRESET, matrixPreset: process.env.MATRIX_PRESET });
      if (wiring) console.log(`::warning::${wiring}`);
      const note = lensModeNote({ preset: r.preset ?? "", lens: process.env.LENS, model: process.env.MODEL, actionPath: process.env.ACTION_PATH || "." });
      if (note) console.log(`::warning::${note}`);
    }
    if (!r.preset) console.log("No preset: lens_models, default_model and models_config are used as given.");
    else {
      const explicit = ["lens_models", "default_model", "models_config"].filter((f) => !r.fromPreset.includes(f));
      console.log(`Preset '${r.preset}': ${r.fromPreset.join(", ") || "nothing"} from the preset` +
        (explicit.length ? `; ${explicit.join(", ")} set explicitly and override it.` : "."));
    }
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exit(1);
  }
}
