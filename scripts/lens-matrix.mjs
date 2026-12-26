// lens-matrix.mjs — resolve the enabled lens set (and each lens's model) into
// the job matrix the caller's review job fans out over. `mode: config`.
//
// This lives in the action, not in the caller's workflow, for two reasons.
//
// 1. The caller's config job used to carry ~60 lines of inline Node, so every
//    consumer pasted a copy and none of them could be tested or fixed centrally.
// 2. That copy hardcoded a lens key -> display name table. lenses/manifest.json
//    is the one list — action.yml is forbidden from growing a second copy by a
//    lint check written after the registry sat wrong ("Compliance" for the policy
//    lens) through a whole release. The example carried exactly the duplicate
//    that check exists to prevent, just outside its reach.
//
// Env in:  ACTION_PATH, ENABLED, LENS_MODELS, DEFAULT_MODEL, PRESET, GITHUB_OUTPUT
//          (LENS_MODELS / DEFAULT_MODEL arrive already resolved against PRESET by
//          scripts/presets.mjs; PRESET is only carried through to the lens jobs.)
//          MODELS_CONFIG, ALLOW_UNFLOORED_MODEL: optional; when the config job
//          is given models_config, every model of every chain is checked
//          against its floors here, as the lens step checks the one it runs.
// Out:     matrix={"include":[{lens,name,model[,models][,preset]}, ...]}
//
// A model is a fallback chain (#212): `<lens> = a/b, c/d`, and default_model
// takes the same list. `model` is the chain's first entry, which is what the
// lens job runs; `models` (only for a chain of more than one) is the whole
// chain. A lens job given the entry's `models` falls back along it, up to 3
// attempts (#240); one given only `model` runs that model. See
// docs/model-selection.md, "Fallback chains".

import { readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import { parseModelChain } from "./lens-chain.mjs";
import { complianceFloorGap, modelKeyMismatch, validateModelsConfig } from "./models-config.mjs";

/** key -> display name, from the shipped registry. */
export function readRegistry(actionPath) {
  const p = join(actionPath, "lenses", "manifest.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`Could not read the lens registry at ${p}: ${e.message}`);
  }
  // Valid JSON that is not a registry (`{}`, an array, a renamed key) would
  // otherwise surface as "Cannot read properties of undefined (reading 'map')",
  // which names neither the file nor what is wrong with it.
  if (!Array.isArray(parsed?.lenses)) {
    throw new Error(`The lens registry at ${p} has no "lenses" array`);
  }
  const bad = parsed.lenses.filter((l) => !l?.key || !l?.name);
  if (bad.length) {
    throw new Error(`The lens registry at ${p} has ${bad.length} entr(y/ies) missing "key" or "name"`);
  }
  return Object.fromEntries(parsed.lenses.map((l) => [l.key, l.name]));
}

/** One item per line, `#` comments stripped. */
export function parseList(raw) {
  return String(raw || "")
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter(Boolean);
}

/**
 * `<lens> = <model>[, <model>...]` per line: an ordered fallback chain (#212).
 * Returns { <lens>: [models] }.
 *
 * An unknown lens key is an ERROR, not a skip. Ignoring it would leave the lens
 * quietly running on the default while the config claims a tiering that is not
 * in force — the same class of silent-detach as routing overrides keyed to a
 * model nobody runs.
 */
export function parseLensModels(raw, names) {
  const out = {};
  for (const row of parseList(raw)) {
    const eq = row.indexOf("=");
    if (eq === -1) throw new Error(`lens_models line is not "<lens> = <model>": ${row}`);
    const lens = row.slice(0, eq).trim();
    const model = row.slice(eq + 1).trim();
    if (!Object.prototype.hasOwnProperty.call(names, lens)) {
      throw new Error(`lens_models names an unknown lens: ${lens} (known: ${Object.keys(names).join(", ")})`);
    }
    if (!model) throw new Error(`lens_models has no model for lens: ${lens}`);
    if (Object.prototype.hasOwnProperty.call(out, lens)) throw new Error(`lens_models names lens ${lens} more than once`);
    out[lens] = parseModelChain(model, `lens_models.${lens}`);
  }
  return out;
}

/** The matrix the review job fans out over. */
export function buildMatrix({ enabled, lensModels, defaultModel, names, preset = "" }) {
  const keys = parseList(enabled);
  if (keys.length === 0) throw new Error("At least one review lens must be enabled");
  const unknown = keys.filter((k) => !Object.prototype.hasOwnProperty.call(names, k));
  if (unknown.length > 0) {
    throw new Error(`Unknown review lenses: ${unknown.join(", ")} (known: ${Object.keys(names).join(", ")})`);
  }
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (dupes.length > 0) {
    // Two matrix entries with the same lens post two reviews for one lens on one
    // commit, and the gate resolves duplicates by latest started_at — so the
    // second silently decides the verdict.
    throw new Error(`Review lens enabled more than once: ${[...new Set(dupes)].join(", ")}`);
  }
  const models = parseLensModels(lensModels, names);
  const dflt = parseModelChain(String(defaultModel || ""), "default_model");
  // The preset rides on each entry so the lens job resolves the same
  // models_config the config job resolved the models from — named once.
  const p = String(preset || "").trim();
  return {
    include: keys.map((k) => {
      const chain = models[k] || dflt;
      return { lens: k, name: names[k], model: chain[0] || "", ...(chain.length > 1 ? { models: chain } : {}), ...(p ? { preset: p } : {}) };
    }),
  };
}

/** Every model of every entry's chain. */
export const entryChain = (entry) => entry.models || (entry.model ? [entry.model] : []);

/**
 * Check every chain entry against the models_config floors: the same
 * complianceFloorGap (an error unless allowUnflooredModel, then a warning) and
 * modelKeyMismatch (a warning) the lens step applies to the model it runs.
 * @returns {{errors: string[], warnings: string[]}}
 */
export function chainFloorProblems(matrix, modelsConfig, { allowUnflooredModel = false } = {}) {
  const errors = [], warnings = [];
  if (!String(modelsConfig || "").trim()) return { errors, warnings };
  const config = validateModelsConfig(modelsConfig);
  for (const entry of matrix.include) {
    for (const model of entryChain(entry)) {
      const gap = complianceFloorGap(config, model);
      if (gap) { (allowUnflooredModel ? warnings : errors).push(`${entry.lens} chain: ${gap}`); continue; }
      const mismatch = modelKeyMismatch(config, model);
      if (mismatch) warnings.push(`${entry.lens} chain: ${mismatch}`);
    }
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const names = readRegistry(process.env.ACTION_PATH || ".");
    const matrix = buildMatrix({
      enabled: process.env.ENABLED,
      lensModels: process.env.LENS_MODELS,
      defaultModel: process.env.DEFAULT_MODEL,
      names,
      preset: process.env.PRESET,
    });
    const floors = chainFloorProblems(matrix, process.env.MODELS_CONFIG, { allowUnflooredModel: process.env.ALLOW_UNFLOORED_MODEL === "true" });
    for (const w of floors.warnings) console.log(`::warning::${w}`);
    if (floors.errors.length) {
      for (const e of floors.errors) console.log(`::error::${e}`);
      process.exit(1);
    }
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
    const shown = matrix.include
      .map((i) => `${i.lens}=${entryChain(i).join(" > ") || "<action default>"}`)
      .join(", ");
    console.log(`Lenses: ${shown}`);
    const chained = matrix.include.filter((i) => i.models);
    if (chained.length) {
      console.log(`::notice::Fallback chains are set for ${chained.map((i) => i.lens).join(", ")}. ` +
        "Pass each matrix entry's models to mode=lens (as examples/caller-workflow.yml does) and the lens job falls back along the chain, up to 3 attempts; " +
        "a lens job given only model runs the chain's first model. See docs/model-selection.md, \"Fallback chains\".");
    }
    const used = [...new Set(matrix.include.flatMap(entryChain))].filter(Boolean);
    console.log(
      `Distinct models: ${used.join(", ") || "<action default>"} — ` +
      `each needs a models_config entry, or its routing floor is not in force.`,
    );
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exit(1);
  }
}
