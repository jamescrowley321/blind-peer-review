// Model-family independence between author and reviewers (#218). Offline; no model calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fam = require("./model-family.cjs");
const {
  FAMILIES, UNKNOWN, POLICIES, DEFAULT_POLICY, INDEPENDENCE_CLASSES,
  familyOf, parsePolicy, parseAuthorDeclaration, detectAuthorFamilies, resolveAuthor,
  independenceOf, applyFamilyPolicy, coverage, modelsMarker, reviewMarker, parseReviewMarker,
  renderIndependence, describeAuthor, addFamilies, scanProvenance, capMessages,
} = fam;

test("the vocabulary is closed and frozen", () => {
  assert.ok(Object.isFrozen(FAMILIES));
  assert.ok(FAMILIES.includes("anthropic") && FAMILIES.includes("google") && FAMILIES.includes("zhipu"));
  assert.ok(!FAMILIES.includes(UNKNOWN), "unknown is not a family");
  assert.equal(UNKNOWN, "unknown");
  assert.deepEqual(POLICIES, ["off", "warn", "require"]);
  assert.equal(DEFAULT_POLICY, "warn");
  assert.deepEqual(Object.keys(INDEPENDENCE_CLASSES).sort(), ["family_unverified", "same_family"]);
});

test("familyOf normalises provider prefixes, :suffix variants and case", () => {
  const cases = [
    ["anthropic/claude-sonnet-5", "anthropic"],
    ["Anthropic/Claude-Opus-5.5", "anthropic"],
    ["anthropic/claude-opus-5.5:thinking", "anthropic"],
    ["openrouter/anthropic/claude-haiku-5", "anthropic"],
    ["openai/gpt-5.2", "openai"],
    ["openai/gpt-oss-120b:free", "openai"],
    ["google/gemini-3.8-flash", "google"],
    ["google/gemma-4-27b-it:free", "google"],
    ["z-ai/glm-5.3", "zhipu"],
    ["thudm/glm-4-32b", "zhipu"],
    ["deepseek/deepseek-v4-flash", "deepseek"],
    ["meta-llama/llama-4-maverick", "meta"],
    ["mistralai/devstral-medium", "mistral"],
    ["qwen/qwen3-coder:nitro", "qwen"],
    ["x-ai/grok-5", "xai"],
    ["moonshotai/kimi-k3", "moonshot"],
    ["minimax/minimax-m3", "minimax"],
  ];
  for (const [id, want] of cases) assert.equal(familyOf(id), want, id);
});

test("familyOf maps bare and subscription model ids, including claude.yml's", () => {
  const cases = [
    ["claude-opus-5-5", "anthropic"],
    ["claude-sonnet-5", "anthropic"],
    ["claude-opus-4-1-20250805", "anthropic"],
    ["us.anthropic.claude-sonnet-4-5-v1:0", "anthropic"],
    ["claude-opus-4@20250514", "anthropic"],
    ["gpt-5.2-codex", "openai"],
    ["o3-mini", "openai"],
    ["gemini-3.8-pro", "google"],
    ["glm-5.2", "zhipu"],
    ["deepseek-chat", "deepseek"],
    ["grok-4", "xai"],
    ["kimi-k2", "moonshot"],
  ];
  for (const [id, want] of cases) assert.equal(familyOf(id), want, id);
});

test("unknown ids map to unknown, never a guess", () => {
  for (const id of [
    "", null, undefined, 42, "a/b", "acme/widget", "openrouter/auto", "nvidia/llama-3.1-nemotron-70b",
    "some-model", "anthropic", "openrouter/", "/claude-opus-5", "x/claude-opus-5", "claudette-1",
  ]) {
    assert.equal(familyOf(id), UNKNOWN, String(id));
  }
});

test("a reviewer with no model id maps by its harness only where the harness fixes the family", () => {
  assert.equal(familyOf(null, { reviewer: "codex" }), "openai");
  assert.equal(familyOf(null, { reviewer: "pi" }), UNKNOWN);
  assert.equal(familyOf(null, { reviewer: "command" }), UNKNOWN);
  // An explicit model wins over the harness.
  assert.equal(familyOf("google/gemini-3.8-flash", { reviewer: "codex" }), "google");
});

test("parsePolicy accepts off|warn|require, defaults to warn and rejects anything else", () => {
  assert.equal(parsePolicy(""), "warn");
  assert.equal(parsePolicy(undefined), "warn");
  assert.equal(parsePolicy(" Require "), "require");
  assert.equal(parsePolicy("off"), "off");
  assert.throws(() => parsePolicy("strict", "family_policy"), /family_policy.*off, warn or require/);
});

test("parseAuthorDeclaration reads a trusted declaration: models, families, or human", () => {
  assert.deepEqual(parseAuthorDeclaration(""), { declared: false, human: false, families: [] });
  assert.deepEqual(parseAuthorDeclaration("human"), { declared: true, human: true, families: [] });
  assert.deepEqual(parseAuthorDeclaration("anthropic/claude-opus-5.5"), { declared: true, human: false, families: ["anthropic"] });
  assert.deepEqual(parseAuthorDeclaration("claude-opus-5-5, openai/gpt-5.2"), { declared: true, human: false, families: ["anthropic", "openai"] });
  assert.deepEqual(parseAuthorDeclaration("google"), { declared: true, human: false, families: ["google"] });
  // An id no family is known for is kept as unknown: independence cannot be shown.
  assert.deepEqual(parseAuthorDeclaration("acme/widget"), { declared: true, human: false, families: [UNKNOWN] });
  assert.throws(() => parseAuthorDeclaration("human, anthropic/claude-sonnet-5", "author_model"), /author_model.*human.*alone/);
  assert.throws(() => parseAuthorDeclaration("bad model; rm -rf", "author_model"), /author_model/);
});

test("detectAuthorFamilies reads Co-Authored-By trailers", () => {
  const text = [
    "feat: thing",
    "",
    "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
    "co-authored-by: Jane Dev <jane@example.com>",
  ].join("\n");
  assert.deepEqual(detectAuthorFamilies(text), ["anthropic"]);
  assert.deepEqual(detectAuthorFamilies("Co-authored-by: Codex <codex@openai.com>"), ["openai"]);
  assert.deepEqual(detectAuthorFamilies("Co-Authored-By: Gemini <gemini-code-assist@google.com>"), ["google"]);
  // A human co-author is not an AI family.
  assert.deepEqual(detectAuthorFamilies("Co-authored-by: Sam Smith <sam@gmail.com>"), []);
  // A tool that can run any family is an unknown AI author, not a guess.
  assert.deepEqual(detectAuthorFamilies("Co-authored-by: Copilot <copilot@github.com>"), [UNKNOWN]);
});

test("detectAuthorFamilies reads the PR body's provenance section and Author-Model field", () => {
  const body = [
    "## Summary", "Mentions gemini in passing, outside provenance.", "",
    "## AI provenance", "- Harness: Claude Code", "- Model: Claude Opus 5.5", "",
    "## Test plan", "- ran tests",
  ].join("\n");
  assert.deepEqual(detectAuthorFamilies(body), ["anthropic"]);
  assert.deepEqual(detectAuthorFamilies("Author-Model: z-ai/glm-5.3"), ["zhipu"]);
  assert.deepEqual(detectAuthorFamilies("🤖 Generated with [Claude Code](https://claude.com/claude-code)"), ["anthropic"]);
  assert.deepEqual(detectAuthorFamilies("**AI provenance:** written with openai/gpt-5.2 and deepseek-v4"), ["deepseek", "openai"]);
  assert.deepEqual(detectAuthorFamilies("nothing here"), []);
  assert.deepEqual(detectAuthorFamilies(null), []);
});

test("PR text can only make the check stricter, never relax it", () => {
  // Untrusted text claiming a human author never clears a declared model family.
  const a = resolveAuthor({ declared: "anthropic/claude-opus-5.5", untrustedText: "Author-Model: human\n## AI provenance\nnone, human-written" });
  assert.deepEqual(a.families, ["anthropic"]);
  assert.equal(a.status, "declared");
  // Untrusted text adds families on top of the trusted declaration.
  const b = resolveAuthor({ declared: "human", untrustedText: "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" });
  assert.deepEqual(b.families, ["anthropic"]);
  assert.equal(b.human, false);
  assert.equal(b.status, "declared");
  // Untrusted "human" alone does not make an undeclared author known.
  const c = resolveAuthor({ declared: "", untrustedText: "Author-Model: human" });
  assert.equal(c.status, "unknown");
  assert.deepEqual(c.families, []);
  // The trusted declaration of a human author, with nothing detected.
  const d = resolveAuthor({ declared: "human", untrustedText: "" });
  assert.equal(d.status, "human");
  assert.deepEqual(d.families, []);
  // Trailers alone never make the author known: they only widen its families.
  const e = resolveAuthor({ untrustedText: "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" });
  assert.equal(e.status, "unknown");
  assert.deepEqual(e.families, ["anthropic"]);
  assert.equal(independenceOf("anthropic/claude-sonnet-5", e).status, "same_family");
  assert.equal(independenceOf("google/gemini-3.8-flash", e).status, "unverified");
  // A family set is only ever a superset of the declared one.
  for (const text of ["", "Author-Model: human", "Co-authored-by: Codex <c@openai.com>", "## AI provenance\nGemini"]) {
    const r = resolveAuthor({ declared: "z-ai/glm-5.3", untrustedText: text });
    assert.ok(r.families.includes("zhipu"), text);
  }
});

test("a forged provenance line cannot pick the reviewers of an undeclared author (review of #259)", () => {
  // A Claude-written PR drops its trailer and claims another family.
  for (const text of ["Author-Model: google", "Co-authored-by: Gemini <x@google.com>", "Author-Model: google/gemini-3.8-flash"]) {
    const author = resolveAuthor({ declared: "", untrustedText: text });
    assert.equal(author.status, "unknown", text);
    const r = applyFamilyPolicy(["anthropic/claude-sonnet-5"], author, { policy: "require" });
    assert.deepEqual(r.run, [], text);
    assert.equal(r.blocked.class, "family_unverified", text);
    // The named family still counts against its own reviewers.
    assert.equal(applyFamilyPolicy(["google/gemini-3.8-flash"], author, { policy: "require" }).blocked.class, "same_family", text);
  }
});

test("provenance detection skips headings that only mention the word, human first names and placeholders", () => {
  assert.deepEqual(detectAuthorFamilies("## Policy & Provenance lens changes\nTuned for gemini and cursor handling."), []);
  assert.deepEqual(detectAuthorFamilies("Co-authored-by: Devin Smith <devin@example.com>\nCo-authored-by: Gemma Lee <g@example.com>"), []);
  assert.deepEqual(detectAuthorFamilies("Author-Model: Claude Opus 5.5"), ["anthropic"]);
  assert.deepEqual(detectAuthorFamilies("Author-Model: none\nAuthor-Model: n/a"), []);
  assert.deepEqual(detectAuthorFamilies("Author-Model: Some Bot 9"), [UNKNOWN]);
  assert.deepEqual(detectAuthorFamilies("### Provenance\n- gemma-4 assisted"), ["google"]);
});

test("independenceOf: same family, independent, or unverified", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  assert.equal(independenceOf("anthropic/claude-sonnet-5", author).status, "same_family");
  assert.equal(independenceOf("claude-opus-5-5", author).status, "same_family");
  assert.equal(independenceOf("google/gemini-3.8-flash", author).status, "independent");
  assert.equal(independenceOf("acme/widget", author).status, "unverified");
  // An undeclared author is never assumed independent.
  const unknownAuthor = resolveAuthor({});
  assert.equal(independenceOf("google/gemini-3.8-flash", unknownAuthor).status, "unverified");
  // A human author: any known family is independent.
  const human = resolveAuthor({ declared: "human" });
  assert.equal(independenceOf("anthropic/claude-sonnet-5", human).status, "independent");
  assert.equal(independenceOf("acme/widget", human).status, "unverified");
  // An author with an unknown family: nothing can be shown independent of it.
  const unknownFamily = resolveAuthor({ declared: "acme/widget" });
  assert.equal(independenceOf("google/gemini-3.8-flash", unknownFamily).status, "unverified");
});

test("applyFamilyPolicy off and warn run the whole chain; warn says same family as the author", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  const chain = ["anthropic/claude-sonnet-5", "google/gemini-3.8-flash"];
  const off = applyFamilyPolicy(chain, author, { policy: "off" });
  assert.deepEqual(off.run, chain);
  assert.deepEqual(off.warnings, []);
  assert.equal(off.blocked, null);
  const warn = applyFamilyPolicy(chain, author, { policy: "warn" });
  assert.deepEqual(warn.run, chain);
  assert.equal(warn.blocked, null);
  assert.equal(warn.warnings.length, 1);
  assert.match(warn.warnings[0], /anthropic\/claude-sonnet-5.*same family as the author \(anthropic\)/);
  assert.deepEqual(warn.entries.map((e) => e.status), ["same_family", "independent"]);
});

test("applyFamilyPolicy require skips same-family entries in favour of an independent one", () => {
  const author = resolveAuthor({ declared: "human", untrustedText: "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" });
  const r = applyFamilyPolicy(["anthropic/claude-sonnet-5", "acme/widget", "z-ai/glm-5.3", "google/gemini-3.8-flash"], author, { policy: "require" });
  assert.deepEqual(r.run, ["z-ai/glm-5.3", "google/gemini-3.8-flash"]);
  assert.deepEqual(r.skipped.map((s) => [s.model, s.status]), [["anthropic/claude-sonnet-5", "same_family"], ["acme/widget", "unverified"]]);
  assert.equal(r.blocked, null);
  // Order is kept, and every skip has a visible reason.
  for (const s of r.skipped) assert.match(s.reason, /skipped/);
});

test("applyFamilyPolicy require fails closed when no entry is independent", () => {
  const author = resolveAuthor({ declared: "google/gemini-3.8-flash" });
  const same = applyFamilyPolicy(["google/gemini-3.8-flash", "google/gemini-3.8-pro"], author, { policy: "require" });
  assert.deepEqual(same.run, []);
  assert.equal(same.blocked.class, "same_family");
  assert.match(same.blocked.reason, /every model in the chain/);
  // Mixed same-family and unverified entries: same_family wins, it is the stronger reason.
  const mixed = applyFamilyPolicy(["google/gemini-3.8-flash", "acme/widget"], author, { policy: "require" });
  assert.equal(mixed.blocked.class, "same_family");
  // An undeclared author under require: nothing can be shown independent.
  const unknown = applyFamilyPolicy(["z-ai/glm-5.3"], resolveAuthor({}), { policy: "require" });
  assert.equal(unknown.blocked.class, "family_unverified");
  assert.match(unknown.blocked.reason, /author.*unknown/i);
  // A reviewer harness with no model id and no fixed family.
  const noModel = applyFamilyPolicy([null], resolveAuthor({ declared: "human" }), { policy: "require", reviewer: "pi" });
  assert.equal(noModel.blocked.class, "family_unverified");
  const codex = applyFamilyPolicy([null], resolveAuthor({ declared: "anthropic/claude-opus-5.5" }), { policy: "require", reviewer: "codex" });
  assert.deepEqual(codex.run, [null]);
  assert.throws(() => applyFamilyPolicy(["a/b"], resolveAuthor({}), { policy: "strict" }), /off, warn or require/);
});

test("coverage counts distinct independent families among completed lanes only", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  const lanes = [
    { lens: "Cold Read", model: "google/gemini-3.8-flash", completed: true },
    { lens: "Edge Cases", model: "google/gemini-3.8-pro", completed: true },   // same family as Cold Read: counts once
    { lens: "Security Review", model: "anthropic/claude-sonnet-5", completed: true },
    { lens: "Red Team", model: "z-ai/glm-5.3", completed: false },            // did not complete: does not count
    { lens: "Policy & Provenance", model: "acme/widget", completed: true },
  ];
  const c = coverage(lanes, author);
  assert.deepEqual(c.reviewers, ["anthropic", "google", UNKNOWN]);
  assert.deepEqual(c.independent, ["google"]);
  assert.equal(c.gap, true);
  assert.deepEqual(c.sameFamily, ["Security Review"]);
  assert.deepEqual(c.unverified, ["Policy & Provenance"]);
  const ok = coverage([...lanes.slice(0, 2), { lens: "Red Team", model: "z-ai/glm-5.3", completed: true }], author);
  assert.equal(ok.gap, false);
  assert.deepEqual(ok.independent, ["google", "zhipu"]);
  // An undeclared author: nothing is verified, so the run has a gap.
  assert.equal(coverage(lanes.slice(0, 2), resolveAuthor({})).gap, true);
});

test("modelsMarker records the families in one parseable comment", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  const c = coverage([{ lens: "A", model: "google/gemini-3.8-flash", completed: true }, { lens: "B", model: "z-ai/glm-5.3", completed: true }], author);
  assert.equal(modelsMarker(author, c), "<!-- bpr-models:v1 author=anthropic reviewers=google,zhipu -->");
  assert.equal(modelsMarker(resolveAuthor({}), coverage([], resolveAuthor({}))), "<!-- bpr-models:v1 author=unknown reviewers= -->");
  assert.equal(modelsMarker(resolveAuthor({ declared: "human" }), coverage([], resolveAuthor({}))), "<!-- bpr-models:v1 author=human reviewers= -->");
});

test("a lens review's marker round-trips, and a forged or malformed one reads as unknown", () => {
  const m = reviewMarker({ model: "google/gemini-3.8-flash", status: "independent", completed: true });
  assert.equal(m, "<!-- bpr-model:v1 model=google/gemini-3.8-flash family=google independence=independent complete=true -->");
  assert.deepEqual(parseReviewMarker(`## Cold Read\n\n${m}\n\nNo findings.`),
    { model: "google/gemini-3.8-flash", family: "google", status: "independent", completed: true });
  // The family is recomputed from the model, never read from the marker.
  const forged = "<!-- bpr-model:v1 model=anthropic/claude-sonnet-5 family=google independence=independent complete=true -->";
  assert.equal(parseReviewMarker(forged).family, "anthropic");
  assert.equal(parseReviewMarker("## Cold Read\n\nNo findings."), null);
  assert.equal(parseReviewMarker("<!-- bpr-model:v1 model=bad;model family=x independence=y complete=true -->"), null);
  assert.equal(reviewMarker({ model: "a/b--c", status: "unverified", completed: false }), null, "no `--` inside an HTML comment");
});

test("renderIndependence says same family as the author, and the coverage gap, in a structured section", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  const c = coverage([
    { lens: "Cold Read", model: "anthropic/claude-sonnet-5", completed: true },
    { lens: "Edge Cases", model: "google/gemini-3.8-flash", completed: true },
  ], author);
  const md = renderIndependence({ policy: "warn", author, coverage: c }).join("\n");
  assert.match(md, /^## Model independence/m);
  assert.match(md, /Policy: `warn`/);
  assert.match(md, /Author: anthropic \(declared/);
  assert.match(md, /Cold Read.*same family as the author/);
  assert.match(md, /\*\*Coverage gap\*\*: 1 independent reviewer family \(google\); at least 2 are needed \(reported, not enforced\)/);
  assert.match(md, /<!-- bpr-models:v1 author=anthropic reviewers=anthropic,google -->/);
  const unknown = renderIndependence({ policy: "warn", author: resolveAuthor({}), coverage: coverage([], resolveAuthor({})) }).join("\n");
  assert.match(unknown, /Author: unknown \(undeclared; not assumed independent\)/);
  assert.equal(renderIndependence({ policy: "off", author, coverage: c }).length, 0);
  assert.equal(describeAuthor(resolveAuthor({ declared: "human" })), "human (declared)");
});

test("addFamilies widens the author for a verifier (#220, #237): never narrower, never more trusted", () => {
  const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5" });
  const both = addFamilies(author, ["google/gemini-3.8-flash", "acme/widget"]);
  assert.deepEqual(both.families, ["anthropic", "google", UNKNOWN]);
  assert.equal(independenceOf("google/gemini-3.8-pro", both).status, "same_family");
  assert.deepEqual(author.families, ["anthropic"], "the input is not changed");
  // A human author with a reviewer added is no longer "human".
  const human = addFamilies(resolveAuthor({ declared: "human" }), ["z-ai/glm-5.3"]);
  assert.equal(human.status, "declared");
  assert.equal(independenceOf("google/gemini-3.8-flash", human).status, "independent");
  // An unknown author stays unknown: adding a reviewer does not make it known.
  const unknown = addFamilies(resolveAuthor({}), ["z-ai/glm-5.3"]);
  assert.equal(unknown.status, "unknown");
  assert.equal(independenceOf("google/gemini-3.8-flash", unknown).status, "unverified");
  assert.equal(independenceOf("z-ai/glm-5.3", unknown).status, "same_family");
});

// ── review of #259: bounded work on hostile PR text ──────────────────────────

test("hostile provenance text is scanned in linear time (ReDoS, CWE-1333)", () => {
  // Each shape at n and 2n characters (2n is a few MB). Linear work doubles;
  // the old quadratic slug regex quadrupled, and at this size never finished.
  // A growth ratio, not a wall-clock budget, so a slow runner does not flake.
  const shapes = [
    (n) => "## Provenance\n" + "a-".repeat(n / 2),            // no `/`: the old slug regex backtracked
    (n) => "Provenance: " + "a.".repeat(n / 2),
    (n) => "Author-Model: " + "a-".repeat(n / 2),
    (n) => "Author-Model: " + ",".repeat(n),
    (n) => "Co-Authored-By: " + "a-".repeat(n / 2),
    (n) => "\n".repeat(n) + " ".repeat(n / 4),
    (n) => "## Provenance\n" + "x/".repeat(n / 2),
    (n) => "## Provenance\n" + "a=b,".repeat(n / 4),
    (n) => ("## Provenance\n" + "a-".repeat(2000) + "\n").repeat(Math.ceil(n / 4016)),
    (n) => "## Provenance\n" + ("a/b" + "-".repeat(1000) + " ").repeat(Math.ceil(n / 1004)),   // the name's trailing-punctuation trim
    (n) => "## Provenance\n" + ("~".repeat(500) + "/x ").repeat(Math.ceil(n / 503)),          // the prefix's leading-punctuation strip
  ];
  const time = (text) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) { const t0 = performance.now(); detectAuthorFamilies(text); best = Math.min(best, performance.now() - t0); }
    return best;
  };
  const N = 1.5 * 1024 * 1024;
  for (const shape of shapes) {
    const small = time(shape(N)), big = time(shape(2 * N));
    const label = JSON.stringify(shape(64).slice(0, 20));
    assert.ok(big < 3 * small + 50, `${label}: ${Math.round(small)} ms at n, ${Math.round(big)} ms at 2n — not linear`);
    assert.ok(big < 10_000, `${label}: ${Math.round(big)} ms`);
  }
});

test("model ids are found in comma lists, key=value, key: value, Markdown links and URLs (no regression from #259)", () => {
  // Opaque model names, so only the slug's prefix can name the family (the
  // word list would otherwise find "claude" or "gemini" on its own).
  const cases = [
    ["## AI provenance\nanthropic/opaque-1,google/opaque-2", ["anthropic", "google"]],
    ["## AI provenance\nmodel=anthropic/opaque-1", ["anthropic"]],
    ["## AI provenance\nmodel:z-ai/opaque-3", ["zhipu"]],
    ["## AI provenance\nmodel: x-ai/opaque-4", ["xai"]],
    ["## AI provenance\n[mistralai/opaque-5](https://example.com)", ["mistral"]],
    ["## AI provenance\nSee [the model](https://openrouter.ai/moonshotai/opaque-6).", ["moonshot"]],
    ["## AI provenance\n| Model | x-ai/opaque-4 |", ["xai"]],
    ["## AI provenance\n`google/opaque-2`;", ["google"]],
    ["## AI provenance\nopenrouter/mistralai/opaque-5.", ["mistral"]],
    ["## AI provenance\n(anthropic/opaque-1)/(google/opaque-2)", ["anthropic", "google"]],
    ["## AI provenance\n~x-ai/opaque-4", ["xai"]],
    ["## AI provenance\n-mistralai/opaque-5", ["mistral"]],
    ["## AI provenance\n...anthropic/opaque-1", ["anthropic"]],
    ["## AI provenance\nanthropic/opaque-1_.", ["anthropic"]],
    ["## AI provenance\ndocs/notes.md, src/app.js", []],
  ];
  for (const [text, want] of cases) assert.deepEqual(detectAuthorFamilies(text), want, text);
});

test("the caps keep what matters: trailers at the end of a huge message, a family named early in a long section", () => {
  const huge = "feat: x\n\n" + "filler ".repeat(200_000) + "\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
  assert.deepEqual(detectAuthorFamilies(huge), ["anthropic"]);
  assert.deepEqual(detectAuthorFamilies("## AI provenance\nModel: z-ai/glm-5.3\n" + "y ".repeat(500_000)), ["zhipu"]);
  assert.deepEqual(detectAuthorFamilies("## AI provenance\n(google/gemini-3.8-flash)."), ["google"], "a slug in punctuation still counts");
});

// ── review of #262: every cut is reported, none is silent ────────────────────

test("scanProvenance reports each cut that drops scanned text: line, section and total", () => {
  const none = scanProvenance("Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>");
  assert.deepEqual(none, { families: ["anthropic"], cuts: [] });
  // A scanned line over 4 KiB: a trailer, an Author-Model field, a Provenance label, a line in a section.
  for (const text of ["Co-Authored-By: " + "x".repeat(5000), "Author-Model: " + "x".repeat(5000), "Provenance: " + "x".repeat(5000),
    "## AI provenance\n" + "y".repeat(5000)]) {
    assert.match(scanProvenance(text).cuts.join("\n"), /4 KiB/, text.slice(0, 20));
  }
  // A long line nothing scans loses nothing: no cut. "Generated with Claude Code" is read on the whole line.
  const prose = scanProvenance("A long paragraph " + "z".repeat(5000) + " Generated with Claude Code");
  assert.deepEqual(prose, { families: ["anthropic"], cuts: [] });
  // A provenance section over 16 KiB.
  assert.match(scanProvenance("## AI provenance\n" + "some words\n".repeat(2000)).cuts.join("\n"), /16 KiB/);
  // The whole text over 4 MiB.
  assert.match(scanProvenance("x\n".repeat(2.5 * 1024 * 1024)).cuts.join("\n"), /4 MiB/);
  // detectAuthorFamilies and resolveAuthor carry the same scan.
  assert.match(resolveAuthor({ declared: "human", untrustedText: "Provenance: " + "x".repeat(5000) }).cuts.join(""), /4 KiB/);
});

test("capMessages keeps head and tail of a message over 64 KiB and reports the cut", () => {
  const small = capMessages(["a", "b"]);
  assert.deepEqual(small.cuts, []);
  const huge = "feat: big\n\n" + "filler line\n".repeat(20_000) + "\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
  const r = capMessages(["body", huge]);
  assert.equal(r.cuts.length, 1);
  assert.match(r.cuts[0], /64 KiB/);
  assert.ok(r.text.length < 70 * 1024);
  assert.deepEqual(detectAuthorFamilies(r.text), ["anthropic"], "the trailer at the end survives");
});
