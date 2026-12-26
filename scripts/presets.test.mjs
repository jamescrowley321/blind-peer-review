// presets.test.mjs — named model presets (presets/*.json): validation, coverage,
// evidence, and override precedence. Offline: no model or network call.
// Run: node --test scripts/presets.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import {
  PRESET_NAME,
  listPresets,
  readPreset,
  loadPreset,
  loadCatalogue,
  validatePreset,
  presetModelIds,
  presetModelFor,
  checkEvidence,
  documentLensKeys,
  lensModelsText,
  resolveModelInputs,
  envFileEntries,
  localModelChooser,
  lensModeNote,
  lensPresetWiringNote,
} from "./presets.mjs";
import { readRegistry, buildMatrix } from "./lens-matrix.mjs";
import { validateModelsConfig, complianceFloorGap, floorModelIds } from "./models-config.mjs";

const ROOT = join(import.meta.dirname, "..");
const NAMES = readRegistry(ROOT);
const CATALOGUE = loadCatalogue(ROOT);
const SHIPPED = listPresets(ROOT);

const floor = { compat: { openRouterRouting: { zdr: true, data_collection: "deny" } } };
const preset = (over = {}) => ({
  name: "t",
  summary: "test preset",
  default_model: "google/gemini-3.8-flash",
  lens_models: { cold_read: "z-ai/glm-5.2" },
  models_config: { providers: { openrouter: { modelOverrides: {
    "google/gemini-3.8-flash": structuredClone(floor),
    "z-ai/glm-5.2": structuredClone(floor),
  } } } },
  evidence: {},
  ...over,
});
const validate = (p) => validatePreset(p, { names: NAMES, catalogue: CATALOGUE });

// ── The shipped set ───────────────────────────────────────────────────────────

test("the budget preset ships", () => {
  assert.ok(SHIPPED.includes("budget"), `shipped: ${SHIPPED.join(", ")}`);
});

test("every file in presets/ is a preset the loader lists", () => {
  // A stray file the loader skips would be a preset nobody's tests ever read.
  const files = readdirSync(join(ROOT, "presets"));
  for (const f of files) assert.match(f, /^[a-z0-9][a-z0-9-]*\.json$/, `unexpected file presets/${f}`);
  assert.equal(files.length, SHIPPED.length);
});

for (const name of SHIPPED) {
  test(`${name}: loads, and its file name is its name`, () => {
    const p = loadPreset(name, ROOT);
    assert.equal(p.name, name);
  });

  test(`${name}: models_config passes the action's strict allowlist`, () => {
    const raw = readPreset(name, ROOT);
    assert.doesNotThrow(() => validateModelsConfig(JSON.stringify(raw.models_config)));
  });

  test(`${name}: every model it can emit has a routing entry (no floor gap on any lens)`, () => {
    const p = loadPreset(name, ROOT);
    const matrix = buildMatrix({
      enabled: Object.keys(NAMES).join("\n"),
      lensModels: lensModelsText(p.lens_models),
      defaultModel: p.default_model,
      names: NAMES,
    });
    for (const { lens, model } of matrix.include) {
      assert.equal(complianceFloorGap(p.models_config, model), null, `${lens} runs ${model} unfloored`);
      assert.ok(p.models_config.providers.openrouter.modelOverrides[model], `${lens}: ${model} has no entry`);
    }
  });

  test(`${name}: every model is in pi's OpenRouter catalogue`, () => {
    const p = loadPreset(name, ROOT);
    for (const m of presetModelIds(p)) assert.ok(CATALOGUE.has(m), `${m} is not in pi-openrouter-limits.json`);
  });

  test(`${name}: every model is backed by eval results for every lens it runs`, () => {
    const p = readPreset(name, ROOT);
    assert.deepEqual(checkEvidence(p, { names: NAMES, root: ROOT }), []);
  });
}

test("no shipped preset sorts by price (that turns off OpenRouter's Auto Exacto tool-call routing)", () => {
  for (const name of SHIPPED) {
    const p = loadPreset(name, ROOT);
    for (const [id, ov] of Object.entries(p.models_config.providers.openrouter.modelOverrides)) {
      const sort = ov.compat.openRouterRouting.sort;
      assert.ok(sort !== "price" && sort?.by !== "price", `${name}: ${id} sorts by price`);
    }
  }
});

test("validatePreset rejects a price sort, in either form", () => {
  for (const sort of ["price", { by: "price" }]) {
    const p = preset();
    p.models_config.providers.openrouter.modelOverrides["z-ai/glm-5.2"].compat.openRouterRouting.sort = sort;
    assert.throws(() => validate(p), /sort.*price.*Auto Exacto/);
  }
});

test("budget: open-weight glm-5.2 gets quantization and require_parameters floors, no sort", () => {
  const r = loadPreset("budget", ROOT).models_config.providers.openrouter.modelOverrides["z-ai/glm-5.2"].compat.openRouterRouting;
  assert.deepEqual(r, { data_collection: "deny", quantizations: ["fp8", "fp16", "bf16", "fp32"], require_parameters: true });
});

test("budget: closed first-party gemini-3.8-flash gets deny only", () => {
  // Its quantization reports "unknown", so a quantization filter finds no
  // endpoint; require_parameters has broken tool_choice on a closed model.
  const r = loadPreset("budget", ROOT).models_config.providers.openrouter.modelOverrides["google/gemini-3.8-flash"].compat.openRouterRouting;
  assert.deepEqual(r, { data_collection: "deny" });
});

test("budget floors every entry with data_collection:deny and requests no ZDR", () => {
  // ZDR was dropped on 2026-12-26: gemini-3.8-flash had no ZDR endpoint
  // (docs/model-selection.md section 9). Deny stays as the privacy floor.
  const p = loadPreset("budget", ROOT);
  for (const [id, ov] of Object.entries(p.models_config.providers.openrouter.modelOverrides)) {
    assert.equal(ov.compat.openRouterRouting.data_collection, "deny", id);
    assert.equal(ov.compat.openRouterRouting.zdr, undefined, id);
  }
  assert.deepEqual(floorModelIds(p.models_config).sort(), presetModelIds(p).sort());
});

test("every preset records what is known about each model's routing", () => {
  for (const name of SHIPPED) {
    const p = readPreset(name, ROOT);
    for (const m of presetModelIds(p)) assert.ok(p.evidence[m]?.zdr, `${name}: ${m} has no routing note`);
  }
});

// ── Validation: each failure a preset file could have ─────────────────────────

test("a well-formed preset validates", () => {
  assert.doesNotThrow(() => validate(preset()));
});

test("a model missing from pi's catalogue fails", () => {
  const p = preset({ default_model: "nobody/no-such-model" });
  p.models_config.providers.openrouter.modelOverrides["nobody/no-such-model"] = floor;
  assert.throws(() => validate(p), /not in pi's OpenRouter catalogue.*nobody\/no-such-model/);
});

test("a model with no models_config entry fails (coverage)", () => {
  const p = preset({ lens_models: { cold_read: "anthropic/claude-sonnet-5" } });
  assert.throws(() => validate(p), /no models_config entry.*anthropic\/claude-sonnet-5/);
});

test("the default model needs an entry too", () => {
  const p = preset();
  delete p.models_config.providers.openrouter.modelOverrides["google/gemini-3.8-flash"];
  assert.throws(() => validate(p), /no models_config entry.*google\/gemini-3\.8-flash/);
});

test("a models_config outside the allowlist fails, with the allowlist's own message", () => {
  const p = preset();
  p.models_config.providers.openrouter.baseUrl = "https://attacker.example";
  assert.throws(() => validate(p), /rejected key 'providers\.openrouter\.baseUrl'/);
});

test("an unknown lens key fails", () => {
  assert.throws(() => validate(preset({ lens_models: { cold_reed: "z-ai/glm-5.2" } })), /unknown lens: cold_reed/);
});

test("a lens model is a slug or a list of slugs (a fallback chain, #212); anything else fails", () => {
  assert.doesNotThrow(() => validate(preset({ lens_models: { cold_read: ["z-ai/glm-5.2"] } })));
  assert.throws(() => validate(preset({ lens_models: { cold_read: 5 } })), /lens_models\.cold_read/);
  assert.throws(() => validate(preset({ lens_models: { cold_read: "z-ai/glm-5.2, google/gemini-3.8-flash" } })), /lens_models\.cold_read.*JSON list/);
});

test("a missing default_model fails", () => {
  assert.throws(() => validate(preset({ default_model: "" })), /default_model/);
});

test("an unknown top-level key fails rather than being ignored", () => {
  assert.throws(() => validate(preset({ model: "x" })), /unknown key 'model'/);
});

test("a reserved key in lens_models fails", () => {
  const p = preset();
  p.lens_models = JSON.parse('{"__proto__": "z-ai/glm-5.2"}');
  assert.throws(() => validate(p), /lens/);
});

test("a lens_models that is not an object fails", () => {
  for (const bad of ["x", [], 1, ["z-ai/glm-5.2"]]) {
    assert.throws(() => validate(preset({ lens_models: bad })), /lens_models must be an object of <lens>: <model or list>/, JSON.stringify(bad));
  }
});

test("a preset that is not an object fails before any field is read", () => {
  for (const bad of [null, [], "budget", 1, undefined]) {
    assert.throws(() => validate(bad), /^Error: preset must be an object$/, String(bad));
  }
});

test("a non-object models_config fails", () => {
  for (const bad of ["x", [], null, 1]) {
    assert.throws(() => validate(preset({ models_config: bad })), /models_config must be an object/, JSON.stringify(bad));
  }
});

test("a name that is not a preset slug fails", () => {
  for (const bad of ["Bad Name", "../x", "", 7]) {
    assert.throws(() => validate(preset({ name: bad })), /'name' must be a preset slug/, String(bad));
  }
});

// ── Names: the input is a file name, so it is a path guard ────────────────────

test("preset names are a strict slug — no traversal, no separators", () => {
  for (const bad of ["../x", "a/b", "A", "x.json", "", ".hidden", "-x", "a b"]) {
    assert.equal(PRESET_NAME.test(bad), false, bad);
    assert.throws(() => readPreset(bad, ROOT), /not a valid preset name/);
  }
});

test("an unknown preset fails and lists the shipped ones", () => {
  assert.throws(() => readPreset("no-such-preset", ROOT), /unknown preset 'no-such-preset'.*budget/);
});

test("a file whose name disagrees with its 'name' fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "presets-"));
  mkdirSync(join(dir, "presets"));
  writeFileSync(join(dir, "presets", "one.json"), JSON.stringify(preset({ name: "two" })));
  assert.throws(() => readPreset("one", dir), /declares name 'two'/);
});

test("a preset file that is not valid JSON fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "presets-"));
  mkdirSync(join(dir, "presets"));
  writeFileSync(join(dir, "presets", "one.json"), "{ not json");
  assert.throws(() => readPreset("one", dir), /presets\/one\.json is not valid JSON/);
});

test("a preset file that is not a JSON object fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "presets-"));
  mkdirSync(join(dir, "presets"));
  for (const body of ["[]", "null", '"budget"', "3"]) {
    writeFileSync(join(dir, "presets", "one.json"), body);
    assert.throws(() => readPreset("one", dir), /presets\/one\.json must be a JSON object/, body);
  }
});

// ── Evidence: the check itself must be able to fail ───────────────────────────

// A throwaway results tree, so each evidence rule can be isolated with runs
// built to pass or fail exactly one check. Real results cannot do that: the
// only failing lens there fails every rule at once.
const T = { mustBlockRecall: 0.8, jsonValidity: 0.95, falsePositiveRate: 0 };
const PASS = { recall: 1, falsePositiveRate: 0, jsonValidityRate: 1 };
const MISS = { recall: 0.5, falsePositiveRate: 0, jsonValidityRate: 1 };
const ONE = { cold_read: "Cold Read" };
function evidenceRoot(runs) {
  // runs: [{ dir, id, lenses, model? }] -> { root, rels }
  const root = mkdtempSync(join(tmpdir(), "bpr-evidence-"));
  const rels = runs.map(({ dir, id, lenses, model = "m/x" }) => {
    mkdirSync(join(root, "evals", "results", dir), { recursive: true });
    const rel = `evals/results/${dir}/m__x.${id}.json`;
    writeFileSync(join(root, rel), JSON.stringify({ meta: { model, thresholds: T }, lenses, fixtures: [] }));
    return rel;
  });
  return { root, rels };
}
const onePreset = (results) => ({ default_model: "m/x", lens_models: {}, evidence: { "m/x": { results } } });
const evidence = (results, root) => checkEvidence(onePreset(results), { names: ONE, root });

test("evidence: the most-recent-run rule alone catches a lens that has stopped clearing", () => {
  // 2 of 3 runs clear (majority holds) but the newest does not.
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: PASS } },
    { dir: "2026-11-02-ceiling-32000", id: 20, lenses: { cold_read: PASS } },
    { dir: "2026-11-03-ceiling-32000", id: 30, lenses: { cold_read: MISS } },
  ]);
  const problems = evidence(rels, root);
  assert.ok(problems.some((x) => /cold_read does not clear the scorecard in its most recent run .*\.30\.json/.test(x)), problems.join("\n"));
  assert.ok(!problems.some((x) => /clears the scorecard in only/.test(x)), problems.join("\n"));
});

test("evidence: the majority rule alone catches a lens whose newest run is its only clear one", () => {
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: MISS } },
    { dir: "2026-11-02-ceiling-32000", id: 20, lenses: { cold_read: MISS } },
    { dir: "2026-11-03-ceiling-32000", id: 30, lenses: { cold_read: PASS } },
  ]);
  const problems = evidence(rels, root);
  assert.ok(problems.some((x) => /cold_read clears the scorecard in only 1 of 3 runs/.test(x)), problems.join("\n"));
  assert.ok(!problems.some((x) => /most recent run/.test(x)), problems.join("\n"));
});

test("evidence: a tie is not a majority", () => {
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: MISS } },
    { dir: "2026-11-02-ceiling-32000", id: 20, lenses: { cold_read: PASS } },
  ]);
  assert.ok(evidence(rels, root).some((x) => /only 1 of 2 runs/.test(x)));
});

test("evidence: the most recent run is chosen by date and run id, not by the rest of the directory name", () => {
  // Same date, two ceilings: as whole strings 'ceiling-8000' sorts after
  // 'ceiling-32000', which would make run 100 look newer than run 200.
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 50, lenses: { cold_read: PASS } },
    { dir: "2026-12-01-ceiling-8000", id: 100, lenses: { cold_read: PASS } },
    { dir: "2026-12-01-ceiling-32000", id: 200, lenses: { cold_read: MISS } },
  ]);
  const problems = evidence(rels, root);
  assert.ok(problems.some((x) => /most recent run .*ceiling-32000\/m__x\.200\.json/.test(x)), problems.join("\n"));
});

test("evidence: a later date beats a larger run id from an earlier date", () => {
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 900, lenses: { cold_read: PASS } },
    { dir: "2026-11-02-ceiling-32000", id: 950, lenses: { cold_read: PASS } },
    { dir: "2026-12-01-ceiling-32000", id: 5, lenses: { cold_read: MISS } },
  ]);
  assert.ok(evidence(rels, root).some((x) => /most recent run .*m__x\.5\.json/.test(x)));
});

test("evidence: a clean synthetic model passes, so the rules above are not always-on", () => {
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: PASS } },
    { dir: "2026-11-02-ceiling-32000", id: 20, lenses: { cold_read: PASS } },
  ]);
  assert.deepEqual(evidence(rels, root), []);
});

test("evidence: citing one run twice cannot pad the majority", () => {
  // One failing run and one passing run, the passing one cited three times:
  // counted as cited, that is 3 of 4; it is really 1 of 2.
  const { root, rels } = evidenceRoot([
    { dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: MISS } },
    { dir: "2026-11-02-ceiling-32000", id: 20, lenses: { cold_read: PASS } },
  ]);
  const problems = evidence([rels[0], rels[1], rels[1], `./${rels[1]}`], root);
  assert.ok(problems.some((x) => /cites .*m__x\.20\.json more than once/.test(x)), problems.join("\n"));
  assert.ok(problems.some((x) => /only 1 of 2 runs/.test(x)), problems.join("\n"));
});

test("evidence: a cited file that does not exist under evals/results fails", () => {
  const { root, rels } = evidenceRoot([{ dir: "2026-11-01-ceiling-32000", id: 10, lenses: { cold_read: PASS } }]);
  const problems = evidence([...rels, "evals/results/2026-11-01-ceiling-32000/m__x.99.json"], root);
  assert.ok(problems.some((x) => /m__x\.99\.json does not exist/.test(x)), problems.join("\n"));
});

test("evidence: a lens no cited run scored fails", () => {
  const { root, rels } = evidenceRoot([{ dir: "2026-11-01-ceiling-32000", id: 10, lenses: { security: PASS } }]);
  const problems = evidence(rels, root);
  assert.ok(problems.some((x) => /no cited run scored lens cold_read/.test(x)), problems.join("\n"));
});

test("evidence: a model with no cited results fails", () => {
  const problems = checkEvidence(preset({ evidence: {} }), { names: NAMES, root: ROOT });
  assert.ok(problems.some((p) => /google\/gemini-3\.8-flash.*no eval results/.test(p)), problems.join("\n"));
});

test("evidence: a cited file for another model fails", () => {
  const p = preset({ evidence: {
    "google/gemini-3.8-flash": { results: ["evals/results/2026-10-14-ceiling-32000/z-ai__glm-5.2.38512407750.json"] },
  } });
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /is a result for 'z-ai\/glm-5\.2'/.test(x)), problems.join("\n"));
});

test("evidence: a void run (upstream failures) is not a measurement", () => {
  const p = preset({ lens_models: {}, default_model: "z-ai/glm-5.2", evidence: {
    "z-ai/glm-5.2": { results: ["evals/results/2026-09-14-ceiling-24000/z-ai__glm-5.2.34804436286.json"] },
  } });
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /upstream/.test(x)), problems.join("\n"));
});

test("evidence: a lens the model false-positived on in any run fails", () => {
  // The former default's 50% cold_read false-positive rate (model-selection §5).
  const p = preset({ default_model: "google/gemini-2.5-pro", lens_models: {}, evidence: {
    "google/gemini-2.5-pro": { results: ["evals/results/2026-09-14-ceiling-24000/google__gemini-2.5-pro.34802992000.json"] },
  } });
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /cold_read false positive/.test(x)), problems.join("\n"));
});

test("evidence: leaving out a valid run for the model fails (no cherry-picking)", () => {
  const p = preset({ lens_models: {}, evidence: {
    "google/gemini-3.8-flash": { results: ["evals/results/2026-10-14-ceiling-32000/google__gemini-3.8-flash.38512405769.json"] },
  } });
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /does not cite.*34805964732/.test(x)), problems.join("\n"));
});

test("evidence: a lens the model did not clear in most of its runs fails", () => {
  // glm-5.2's security lens missed the JSON-validity threshold in all three of
  // its valid runs, with no false positive — so only the clearance rule catches it.
  const p = preset({ default_model: "google/gemini-3.8-flash", lens_models: { security: "z-ai/glm-5.2" } });
  p.evidence = JSON.parse(JSON.stringify(readPreset("budget", ROOT).evidence));
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /z-ai\/glm-5\.2.*security/.test(x)), problems.join("\n"));
});

test("evidence: a cited path outside evals/results is refused", () => {
  const p = preset({ lens_models: {}, evidence: { "google/gemini-3.8-flash": { results: ["../../etc/passwd"] } } });
  const problems = checkEvidence(p, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /outside evals\/results/.test(x)), problems.join("\n"));
});

// ── Precedence: explicit inputs override the preset, field by field ──────────

test("no preset: inputs pass through untouched", () => {
  const r = resolveModelInputs({ preset: "", lensModels: "a = b", defaultModel: "c/d", modelsConfig: "{}", actionPath: ROOT });
  assert.deepEqual(r, { preset: null, lensModels: "a = b", defaultModel: "c/d", modelsConfig: "{}", fromPreset: [] });
});

test("a preset fills all three when nothing explicit is set", () => {
  const r = resolveModelInputs({ preset: "budget", lensModels: "", defaultModel: "", modelsConfig: "", actionPath: ROOT });
  const p = loadPreset("budget", ROOT);
  assert.equal(r.preset, "budget");
  assert.equal(r.defaultModel, p.default_model);
  assert.equal(r.lensModels, lensModelsText(p.lens_models));
  assert.deepEqual(JSON.parse(r.modelsConfig), p.models_config);
  assert.deepEqual(r.fromPreset.sort(), ["default_model", "lens_models", "models_config"]);
});

test("explicit lens_models replaces the preset's, whole", () => {
  const r = resolveModelInputs({ preset: "budget", lensModels: "security = anthropic/claude-sonnet-5", defaultModel: "", modelsConfig: "", actionPath: ROOT });
  assert.equal(r.lensModels, "security = anthropic/claude-sonnet-5");
  assert.ok(!r.fromPreset.includes("lens_models"));
  assert.ok(r.fromPreset.includes("models_config"));
});

test("explicit models_config replaces the preset's", () => {
  const mine = '{"providers":{"openrouter":{"modelOverrides":{}}}}';
  const r = resolveModelInputs({ preset: "budget", lensModels: "", defaultModel: "", modelsConfig: mine, actionPath: ROOT });
  assert.equal(r.modelsConfig, mine);
  assert.ok(!r.fromPreset.includes("models_config"));
});

test("explicit default_model replaces the preset's", () => {
  const r = resolveModelInputs({ preset: "budget", lensModels: "", defaultModel: "z-ai/glm-5.2", modelsConfig: "", actionPath: ROOT });
  assert.equal(r.defaultModel, "z-ai/glm-5.2");
});

test("overriding the models away from the preset's floor fails at the lens step, not silently", () => {
  // The preset's models_config still applies; a model it does not cover has a
  // floor gap, which models-config.mjs fails on.
  const r = resolveModelInputs({ preset: "budget", lensModels: "", defaultModel: "anthropic/claude-sonnet-5", modelsConfig: "", actionPath: ROOT });
  assert.notEqual(complianceFloorGap(validateModelsConfig(r.modelsConfig), r.defaultModel), null);
});

test("an unknown preset fails resolution", () => {
  assert.throws(() => resolveModelInputs({ preset: "nope", actionPath: ROOT }), /unknown preset/);
});

test("whitespace around the preset name is tolerated; case is not", () => {
  assert.equal(resolveModelInputs({ preset: " budget\n", actionPath: ROOT }).preset, "budget");
  assert.throws(() => resolveModelInputs({ preset: "Budget", actionPath: ROOT }), /not a valid preset name/);
});

// ── Local runs ────────────────────────────────────────────────────────────────

test("presetModelFor: the lens's own entry, else the default", () => {
  const p = loadPreset("budget", ROOT);
  for (const k of Object.keys(NAMES)) {
    assert.equal(presetModelFor(p, k), p.lens_models[k] || p.default_model);
  }
});

test("local: no preset means one model everywhere, as before", () => {
  const c = localModelChooser({ preset: "", model: null, fallback: "z-ai/glm-5.2", root: ROOT });
  assert.equal(c.preset, null);
  assert.equal(c.modelFor("security"), "z-ai/glm-5.2");
});

test("local: a preset picks each lens's model", () => {
  const c = localModelChooser({ preset: "budget", model: null, fallback: "x/y", root: ROOT });
  const p = loadPreset("budget", ROOT);
  assert.equal(c.preset.name, "budget");
  assert.equal(c.modelFor("cold_read"), p.lens_models.cold_read);
  assert.equal(c.modelFor("security"), p.default_model);
});

test("local: an explicit --model / MODEL overrides the preset's models", () => {
  const c = localModelChooser({ preset: "budget", model: "anthropic/claude-sonnet-5", fallback: "x/y", root: ROOT });
  assert.equal(c.modelFor("cold_read"), "anthropic/claude-sonnet-5");
});

test("local: an unknown preset fails", () => {
  assert.throws(() => localModelChooser({ preset: "nope", fallback: "x/y", root: ROOT }), /unknown preset/);
});

// End to end through the real runner with a fake pi that records its argv.
function runLocal(args, env = {}) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-preset-local-"));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "a.txt"), "base\n"); git("add", "."); git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  writeFileSync(join(repo, "a.txt"), "changed\n");
  const log = join(repo, "argv.log");
  writeFileSync(log, "");
  const fakePi = join(repo, "fake-pi.mjs");
  writeFileSync(fakePi, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
// The persona's title line names the lens: "# Cold Read — ...".
const lens = ((prompt.match(/^# (.+?) —/m) || [])[1] || "?").replace(/ /g, "_");
appendFileSync(${JSON.stringify(log)}, "lens=" + lens + " " + process.argv.slice(2).join(" ") + "\\n");
// The routing floors pi was given: the private sandbox's models.json, if any.
let floors = "none";
try { floors = readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json", "utf8").replace(/\\s+/g, ""); } catch {}
appendFileSync(${JSON.stringify(log + ".floors")}, floors + "\\n");
process.stdout.write(JSON.stringify({ lens: process.env.FAKE_LENS || "x", findings: [] }));
`);
  spawnSync("chmod", ["+x", fakePi]);
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "run-local.mjs"), ...args], {
    cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, PI_BIN: fakePi, ...env },
  });
  const argv = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  let floors = [];
  try { floors = readFileSync(log + ".floors", "utf8").trim().split("\n").filter(Boolean); } catch { /* pi never ran */ }
  return { res, argv, floors, out: res.stdout + res.stderr };
}

// Lenses run in parallel, so the log is in completion order: key it by lens.
const KEY_BY_NAME = Object.fromEntries(Object.entries(NAMES).map(([k, n]) => [n.replace(/ /g, "_"), k]));
const lensModels = (argv) => Object.fromEntries(argv.map((l) => [KEY_BY_NAME[l.match(/^lens=(\S+)/)[1]] ?? l, l.match(/--model (\S+)/)[1]]));

const DENY = { compat: { openRouterRouting: { data_collection: "deny" } } };
const cfg = (...ids) => JSON.stringify({ providers: { openrouter: { modelOverrides: Object.fromEntries(ids.map((i) => [i, DENY])) } } });

test("run-local --preset: a MODELS_CONFIG that floors only glm-5.2 stops the run before pi when a lens uses gemini", () => {
  const { res, argv, out } = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"], { MODELS_CONFIG: cfg("z-ai/glm-5.2") });
  assert.notEqual(res.status, 0, out);
  assert.match(out, /runs 'google\/gemini-3\.8-flash', which has no entry/);
  assert.equal(argv.length, 0, "pi must not run");
});

test("run-local --preset: a MODELS_CONFIG covering every model the lenses use passes", () => {
  const { res, argv, out } = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"], { MODELS_CONFIG: cfg("z-ai/glm-5.2", "google/gemini-3.8-flash") });
  // The fake pi's output is not a contract object, so the run itself ends
  // INCOMPLETE; what matters is that the floor check let pi start.
  assert.doesNotMatch(out, /^error:/m, out);
  assert.deepEqual(lensModels(argv), { cold_read: "z-ai/glm-5.2", security: "google/gemini-3.8-flash" });
});

test("run-local --preset: a model no lens uses is not checked (the fallback MODEL is not a false failure)", () => {
  // security alone runs gemini-3.8-flash; the runner's fallback (glm-5.2) is unused.
  const { res, argv, out } = runLocal(["--preset", "budget", "--lens", "security"], { MODELS_CONFIG: cfg("google/gemini-3.8-flash") });
  // The fake pi's output is not a contract object, so the run itself ends
  // INCOMPLETE; what matters is that the floor check let pi start.
  assert.doesNotMatch(out, /^error:/m, out);
  assert.deepEqual(lensModels(argv), { security: "google/gemini-3.8-flash" });
});

test("run-local --preset: ALLOW_UNFLOORED_MODEL=true runs past a gap, with a warning naming it", () => {
  const { res, argv, out } = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"], { MODELS_CONFIG: cfg("z-ai/glm-5.2"), ALLOW_UNFLOORED_MODEL: "true" });
  // The fake pi's output is not a contract object, so the run itself ends
  // INCOMPLETE; what matters is that the floor check let pi start.
  assert.doesNotMatch(out, /^error:/m, out);
  assert.equal(argv.length, 2);
  assert.match(out, /warning: .*'google\/gemini-3\.8-flash'/);
});

test("run-local --preset banner: names each lens's model and which floors apply", () => {
  const none = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"]);
  assert.match(none.out, /preset 'budget': cold_read → z-ai\/glm-5\.2, security → google\/gemini-3\.8-flash/);
  assert.match(none.out, /routing floors from preset 'budget' models_config, checked for z-ai\/glm-5\.2, google\/gemini-3\.8-flash/);
  assert.doesNotMatch(none.out, /carry none|#239/);
  const some = runLocal(["--preset", "budget", "--lens", "cold_read"], { MODELS_CONFIG: cfg("z-ai/glm-5.2") });
  assert.match(some.out, /routing floors from MODELS_CONFIG \(in place of preset 'budget' floors\), checked for z-ai\/glm-5\.2/);
});

test("run-local --preset with no MODELS_CONFIG: pi gets the preset's own routing floors", () => {
  const { argv, floors, out } = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"]);
  assert.equal(argv.length, 2, out);
  const expected = JSON.stringify(loadPreset("budget", ROOT).models_config.providers.openrouter.modelOverrides["z-ai/glm-5.2"]);
  for (const f of floors) {
    assert.notEqual(f, "none", "pi ran with no routing floors");
    assert.ok(f.includes(expected), `glm-5.2's preset floor (quantizations, require_parameters) reaches pi: ${f}`);
  }
});

test("run-local --preset with MODELS_CONFIG: MODELS_CONFIG wins over the preset's floors", () => {
  const { floors, out } = runLocal(["--preset", "budget", "--lens", "cold_read"], { MODELS_CONFIG: cfg("z-ai/glm-5.2") });
  assert.equal(floors.length, 1, out);
  assert.doesNotMatch(floors[0], /quantizations|require_parameters/);
  assert.match(floors[0], /"data_collection":"deny"/);
});

test("run-local --preset: a model the preset's floors do not cover fails closed with no MODELS_CONFIG", () => {
  const { res, argv, out } = runLocal(["--preset", "budget", "--model", "anthropic/claude-sonnet-5", "--lens", "cold_read"]);
  assert.notEqual(res.status, 0, out);
  assert.match(out, /anthropic\/claude-sonnet-5/);
  assert.equal(argv.length, 0, "pi must not run");
});

test("run-local with no preset and no MODELS_CONFIG says the requests carry no routing floor", () => {
  const { out } = runLocal(["--lens", "cold_read"]);
  assert.match(out, /no routing floors: these requests carry none/);
});

test("run-local --preset runs each lens on the preset's model", () => {
  const { argv, out } = runLocal(["--preset", "budget", "--lens", "cold_read", "--lens", "security"]);
  assert.deepEqual(lensModels(argv), { cold_read: "z-ai/glm-5.2", security: "google/gemini-3.8-flash" }, out);
  assert.match(out, /preset 'budget'/);
});

test("run-local BPR_PRESET runs each lens on the preset's model", () => {
  const { argv, out } = runLocal(["--lens", "cold_read", "--lens", "security"], { BPR_PRESET: "budget" });
  assert.deepEqual(lensModels(argv), { cold_read: "z-ai/glm-5.2", security: "google/gemini-3.8-flash" }, out);
  assert.match(out, /preset 'budget'/);
});

test("run-local --preset overrides BPR_PRESET", () => {
  const { res, out } = runLocal(["--preset", "nope", "--lens", "cold_read"], { BPR_PRESET: "budget" });
  assert.equal(res.status, 2, out);
  assert.match(out, /unknown preset 'nope'/);
});

test("run-local --preset with no value is an error, not a silent no-preset run", () => {
  for (const args of [["--lens", "cold_read", "--preset"], ["--preset", "", "--lens", "cold_read"]]) {
    const { res, argv, out } = runLocal(args);
    assert.equal(res.status, 1, out);
    assert.match(out, /--preset requires a value/);
    assert.equal(argv.length, 0, "pi must not run");
  }
});

test("run-local --preset or BPR_PRESET that is only whitespace is an error", () => {
  for (const [args, env, re] of [
    [["--preset", "  ", "--lens", "cold_read"], {}, /--preset requires a value/],
    [["--lens", "cold_read"], { BPR_PRESET: " \t" }, /BPR_PRESET is set but blank/],
  ]) {
    const { res, argv, out } = runLocal(args, env);
    assert.equal(res.status, 1, out);
    assert.match(out, re);
    assert.equal(argv.length, 0, "pi must not run");
  }
});

test("run-local --model with no value is an error, not 'every lens runs undefined'", () => {
  for (const args of [["--preset", "budget", "--lens", "cold_read", "--model"], ["--lens", "cold_read", "--model", ""], ["--model", " ", "--lens", "cold_read"]]) {
    const { res, argv, out } = runLocal(args);
    assert.equal(res.status, 1, out);
    assert.match(out, /--model requires a value/);
    assert.doesNotMatch(out, /undefined/);
    assert.equal(argv.length, 0, "pi must not run");
  }
});

test("run-local: an exported MODEL overriding a preset says so, and names the model every lens runs", () => {
  // The preset's floors still apply (#215) and do not cover this model, so the
  // run states that running it unfloored is intended.
  const { argv, out } = runLocal(["--lens", "cold_read", "--lens", "security"], { BPR_PRESET: "budget", MODEL: "anthropic/claude-sonnet-5", ALLOW_UNFLOORED_MODEL: "true" });
  assert.equal(argv.length, 2, out);
  assert.doesNotMatch(out, /cold_read →/);
  for (const a of argv) assert.match(a, /--model anthropic\/claude-sonnet-5/);
  assert.match(out, /MODEL=anthropic\/claude-sonnet-5 overrides preset 'budget'/);
  assert.doesNotMatch(out, /per-lens models from presets/);
});

test("run-local: --model overriding a preset says so too", () => {
  const { argv, out } = runLocal(["--preset", "budget", "--model", "anthropic/claude-sonnet-5", "--lens", "cold_read"], { ALLOW_UNFLOORED_MODEL: "true" });
  assert.match(argv[0], /--model anthropic\/claude-sonnet-5/);
  assert.match(out, /--model anthropic\/claude-sonnet-5 overrides preset 'budget'/);
});

// ── mode=lens: the model comes from `model` (the matrix entry), not the preset ─

test("lens mode: no note when the lens runs the preset's model for it", () => {
  assert.equal(lensModeNote({ preset: "budget", lens: "cold_read", model: "z-ai/glm-5.2", actionPath: ROOT }), null);
  assert.equal(lensModeNote({ preset: "budget", lens: "security", model: "google/gemini-3.8-flash", actionPath: ROOT }), null);
});

test("lens mode: no preset, no note", () => {
  assert.equal(lensModeNote({ preset: "", lens: "cold_read", model: "x/y", actionPath: ROOT }), null);
});

test("lens mode: a model other than the preset's for that lens is named, not silently run", () => {
  // The action's own default model with preset=budget on cold_read: the case
  // where a caller forgot `model: ${{ matrix.model }}`.
  const note = lensModeNote({ preset: "budget", lens: "cold_read", model: "google/gemini-3.8-flash", actionPath: ROOT });
  assert.match(note, /cold_read runs google\/gemini-3\.8-flash.*preset 'budget' gives it z-ai\/glm-5\.2/);
  assert.match(note, /matrix\.model/);
});

test("lens mode: a matrix entry carrying a preset the lens job was not given is named", () => {
  assert.match(lensPresetWiringNote({ preset: "", matrixPreset: "budget" }), /matrix entry carries preset 'budget' but this lens job was given no `preset`.*preset: \$\{\{ matrix\.preset \}\}/);
  assert.match(lensPresetWiringNote({ preset: "other", matrixPreset: "budget" }), /carries preset 'budget' but this lens job was given 'other'/);
  assert.equal(lensPresetWiringNote({ preset: "budget", matrixPreset: "budget" }), null);
  assert.equal(lensPresetWiringNote({ preset: "", matrixPreset: "" }), null);
  assert.equal(lensPresetWiringNote({ preset: "budget", matrixPreset: "" }), null);
});

test("CLI, mode=lens: warns when the matrix carries a preset the lens job was not given", () => {
  const dir = mkdtempSync(join(tmpdir(), "preset-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "presets.mjs")], {
    env: { PATH: process.env.PATH, ACTION_PATH: ROOT, GITHUB_ENV: envFile, PRESET: "", MATRIX_PRESET: "budget", MODE: "lens", LENS: "cold_read", MODEL: "z-ai/glm-5.2" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning::.*matrix entry carries preset 'budget'/);
  const cfgMode = spawnSync(process.execPath, [join(ROOT, "scripts", "presets.mjs")], {
    env: { PATH: process.env.PATH, ACTION_PATH: ROOT, GITHUB_ENV: envFile, PRESET: "", MATRIX_PRESET: "budget", MODE: "config" },
    encoding: "utf8",
  });
  assert.doesNotMatch(cfgMode.stdout, /::warning::/);
});

test("action.yml passes the matrix entry's preset to the resolve step", () => {
  const y = readFileSync(join(ROOT, "action.yml"), "utf8");
  const step = y.slice(y.indexOf("- name: Resolve the model preset"), y.indexOf("- name: Resolve the lens matrix"));
  assert.match(step, /MATRIX_PRESET: \$\{\{ matrix\.preset \}\}/);
});

test("CLI, mode=lens: warns when the lens's model differs from the preset's, and still succeeds", () => {
  const dir = mkdtempSync(join(tmpdir(), "preset-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  const run = (extra) => spawnSync(process.execPath, [join(ROOT, "scripts", "presets.mjs")], {
    env: { PATH: process.env.PATH, ACTION_PATH: ROOT, GITHUB_ENV: envFile, PRESET: "budget", MODE: "lens", LENS: "cold_read", ...extra },
    encoding: "utf8",
  });
  const off = run({ MODEL: "google/gemini-3.8-flash" });
  assert.equal(off.status, 0, off.stdout + off.stderr);
  assert.match(off.stdout, /::warning::.*cold_read runs google\/gemini-3\.8-flash/);
  const on = run({ MODEL: "z-ai/glm-5.2" });
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.doesNotMatch(on.stdout, /::warning::/);
});

// ── GITHUB_ENV writing ────────────────────────────────────────────────────────

test("env entries are heredoc-delimited and survive multi-line values", () => {
  const txt = envFileEntries({ A: "x = y\nz = w", B: "" });
  const m = txt.match(/^A<<(\S+)\nx = y\nz = w\n\1\nB<<(\S+)\n\n\2\n$/);
  assert.ok(m, txt);
});

// GitHub's GITHUB_ENV reader, for the heredoc form: NAME<<DELIM, lines, DELIM.
function parseEnvFile(txt) {
  const out = {};
  const lines = txt.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([^<=]+)<<(.+)$/);
    if (m) {
      const body = [];
      for (i++; lines[i] !== m[2]; i++) {
        if (i >= lines.length) throw new Error(`unterminated ${m[1]}`);
        body.push(lines[i]);
      }
      out[m[1]] = body.join("\n");
    } else if (lines[i].includes("=")) {
      const k = lines[i].slice(0, lines[i].indexOf("="));
      out[k] = lines[i].slice(k.length + 1);
    }
  }
  return out;
}

test("a value with delimiter-like and NAME=value lines cannot end its entry early or add a variable", () => {
  // A value shaped like an attack on a fixed delimiter: it closes a heredoc
  // with a guessable token, then sets a variable of its own.
  const hostile = "x = y\nEOF\nEOF_000000000000000000000000\nINJECTED=1\nB<<EOF\nforged\nEOF";
  const txt = envFileEntries({ A: hostile, C: "ok" });
  assert.deepEqual(parseEnvFile(txt), { A: hostile, C: "ok" });
});

test("the delimiter is random per entry, so a value cannot predict it", () => {
  const delims = new Set();
  for (let i = 0; i < 20; i++) delims.add(envFileEntries({ A: "v" }).split("\n")[0]);
  assert.equal(delims.size, 20);
});

test("CLI: writes EFFECTIVE_* for the action and fails loudly on a bad preset", () => {
  const dir = mkdtempSync(join(tmpdir(), "preset-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  const run = (extra) => spawnSync(process.execPath, [join(ROOT, "scripts", "presets.mjs")], {
    env: { PATH: process.env.PATH, ACTION_PATH: ROOT, GITHUB_ENV: envFile, LENS_MODELS: "", DEFAULT_MODEL: "", MODELS_CONFIG: "", ...extra },
    encoding: "utf8",
  });
  const ok = run({ PRESET: "budget" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const written = readFileSync(envFile, "utf8");
  for (const k of ["EFFECTIVE_LENS_MODELS", "EFFECTIVE_DEFAULT_MODEL", "EFFECTIVE_MODELS_CONFIG"]) {
    assert.match(written, new RegExp(`^${k}<<`, "m"));
  }
  assert.match(written, /"data_collection":"deny"/);
  const bad = run({ PRESET: "../../etc/passwd" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /::error::/);
});

test("document lenses are held out of preset evidence, and only they are", () => {
  // #233: the document lenses have fixtures but no scored run, so a preset
  // makes no evidence claim for them. A code lens must never be held out.
  const held = documentLensKeys(ROOT);
  const manifest = JSON.parse(readFileSync(join(ROOT, "lenses", "manifest.json"), "utf8"));
  assert.deepEqual([...held], manifest.lenses.filter((l) => l.mode === "documents").map((l) => l.key));
  for (const l of manifest.lenses.filter((x) => x.default_enabled)) assert.ok(!held.has(l.key), `${l.key} is a code lens`);
});
