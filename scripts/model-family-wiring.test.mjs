// Model-family independence (#218) wired into the runners, the CI lens job and
// the gate. Offline: a stub pi, canned attempt records and a fake GitHub
// client. No model calls.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { applyCiFamilyPolicy, resolveCiChain } from "./ci-chain.mjs";

const require = createRequire(import.meta.url);
const { runChainPost } = require("./parse-and-post.cjs");
const { writeChainAttempt } = require("./attempt-ledger.cjs");
const { buildReport, renderReport, renderReview } = require("./findings-report.cjs");
const gate = require("./gate.cjs");
const fam = require("./model-family.cjs");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHA = "b".repeat(40);
const LENS = "Cold Read";
const HEADING = "Cold Read — Zero-Context Adversarial Agent";
const CLAUDE_TRAILER = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
const authorJson = (o) => fam.authorToJson(fam.resolveAuthor(o));

// ── CI lens job: the chain under the policy ──────────────────────────────────

describe("the CI chain under family_policy", () => {
  // A workflow that declares a human author; the PR's trailer adds anthropic.
  const anthropic = authorJson({ declared: "human", untrustedText: CLAUDE_TRAILER });

  test("require skips the author's family and runs the next independent entry", () => {
    const r = applyCiFamilyPolicy(resolveCiChain({ model: "anthropic/claude-sonnet-5", models: '["anthropic/claude-sonnet-5","google/gemini-3.8-flash","z-ai/glm-5.3"]' }),
      { policy: "require", author: anthropic, maxAttempts: "" });
    assert.deepEqual(r.attempted, ["google/gemini-3.8-flash", "z-ai/glm-5.3"]);
    assert.equal(r.limit, 2);
    assert.equal(r.blocked, null);
    assert.match(r.warnings.join("\n"), /anthropic\/claude-sonnet-5 is the same family as the author \(anthropic\): skipped/);
  });

  test("require with no independent entry runs nothing and names the class", () => {
    const r = applyCiFamilyPolicy(resolveCiChain({ model: "anthropic/claude-sonnet-5" }), { policy: "require", author: anthropic });
    assert.deepEqual(r.attempted, []);
    assert.equal(r.limit, 0);
    assert.equal(r.blocked.class, "same_family");
    // An undeclared author is never assumed independent.
    const unknown = applyCiFamilyPolicy(resolveCiChain({ model: "google/gemini-3.8-flash" }), { policy: "require", author: "" });
    assert.equal(unknown.blocked.class, "family_unverified");
    // A forged trailer naming another family does not make the author known (review of #259).
    const forged = applyCiFamilyPolicy(resolveCiChain({ model: "anthropic/claude-sonnet-5" }),
      { policy: "require", author: authorJson({ untrustedText: "Co-authored-by: Gemini <x@google.com>" }) });
    assert.equal(forged.blocked.class, "family_unverified");
    assert.deepEqual(forged.attempted, []);
  });

  test("warn runs the whole chain and says same family as the author", () => {
    const r = applyCiFamilyPolicy(resolveCiChain({ model: "anthropic/claude-sonnet-5" }), { policy: "warn", author: anthropic });
    assert.deepEqual(r.attempted, ["anthropic/claude-sonnet-5"]);
    assert.equal(r.blocked, null);
    assert.match(r.warnings.join("\n"), /same family as the author \(anthropic\)/);
    const off = applyCiFamilyPolicy(resolveCiChain({ model: "anthropic/claude-sonnet-5" }), { policy: "off", author: anthropic });
    assert.deepEqual(off.warnings, []);
  });

  test("the resolve CLI writes no model outputs and the block when every entry is the author's family", () => {
    const d = mkdtempSync(join(tmpdir(), "bpr-family-"));
    try {
      const out = join(d, "out");
      writeFileSync(out, "");
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/ci-chain.mjs"), "resolve"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, CHAIN_DIR: join(d, "chain"), MODEL: "anthropic/claude-sonnet-5", MODELS: "", FAMILY_POLICY: "require", AUTHOR: anthropic },
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const o = readFileSync(out, "utf8");
      assert.match(o, /^model_1=$/m);
      assert.match(o, /^limit=0$/m);
      assert.match(o, /^independence_block=same_family$/m);
      assert.match(o, /^independence_reason=every model in the chain/m);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

// ── CI lens job: the posted review ───────────────────────────────────────────

function fakeGitHub({ body = "", commits = [], reviews = [], commitCount } = {}) {
  const calls = { createReview: [] };
  const github = {
    paginate: async (fn, args) => (await fn(args)).data,
    graphql: async () => ({}),
    rest: {
      pulls: {
        get: async () => ({ data: { head: { sha: SHA }, body, commits: commitCount ?? commits.length } }),
        listCommits: async () => ({ data: commits.map((message) => ({ commit: { message } })) }),
        listFiles: async () => ({ data: [{ filename: "src/app.js", status: "modified", patch: "@@ -1,3 +1,4 @@\n a\n+b\n c\n d" }] }),
        listReviews: async () => ({ data: reviews }),
        listReviewComments: async () => ({ data: [] }),
        createReview: async (args) => {
          calls.createReview.push(args);
          const r = { id: reviews.length + 1, submitted_at: "2026-01-01T00:00:00Z", commit_id: args.commit_id, body: args.body, state: args.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED", user: { login: "github-actions[bot]" } };
          reviews.push(r);
          return { data: r };
        },
        dismissReview: async () => ({}),
      },
      issues: { listComments: async () => ({ data: [] }), deleteComment: async () => ({}) },
    },
  };
  return { github, calls };
}
const fakeCore = () => {
  const c = { failed: null, infos: [], warnings: [], outputs: {} };
  let summary = "";
  return Object.assign(c, {
    setFailed: (m) => { c.failed = m; }, info: (m) => c.infos.push(m), warning: (m) => c.warnings.push(m),
    setOutput: (k, v) => { c.outputs[k] = v; },
    summary: { addRaw(v) { summary += v; return this; }, async write() { c.summaryText = summary; } },
  });
};
const context = { repo: { owner: "o", repo: "r" }, payload: { pull_request: { number: 7, head: { sha: SHA } } } };
const okRecord = (model) => ({ attempt: 1, model, class: "ok", advance: false, review: { summary: "fine", findings: [] }, carried: [], leads: [], ledger: { requestedModel: model, outcome: "ok" } });

async function post(records, env) {
  const d = mkdtempSync(join(tmpdir(), "bpr-family-post-"));
  try {
    for (const r of records) writeChainAttempt(d, r);
    const core = fakeCore();
    const { github, calls } = fakeGitHub();
    await runChainPost({ core, github, context, env: { LENS_NAME: LENS, LENS_HEADING: HEADING, PR_NUMBER: "7", CHAIN_DIR: d, DISMISS_SUPERSEDED: "false", CLEANUP_AGENT_COMMENTS: "false", ...env } });
    return { core, calls };
  } finally { rmSync(d, { recursive: true, force: true }); }
}

describe("the posted lens review", () => {
  test("a require block fails the lens closed with the class, and posts nothing", async () => {
    const { core, calls } = await post([], { CHAIN: "", LIMIT: "0", FAMILY_POLICY: "require", INDEPENDENCE_BLOCK: "same_family", INDEPENDENCE_REASON: "every model in the chain (anthropic/claude-sonnet-5) is the author's family (anthropic) or unverified" });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /model-family independence.*same_family/);
    assert.match(core.failed, /anthropic\/claude-sonnet-5/);
  });

  test("the review carries the model marker, and says same family as the author under warn", async () => {
    const { core, calls } = await post([okRecord("anthropic/claude-sonnet-5")], { CHAIN: "anthropic/claude-sonnet-5", LIMIT: "1", FAMILY_POLICY: "warn", AUTHOR: authorJson({ declared: "human", untrustedText: CLAUDE_TRAILER }) });
    assert.equal(core.failed, null);
    const body = calls.createReview[0].body;
    assert.match(body, /^<!-- bpr-model:v1 model=anthropic\/claude-sonnet-5 family=anthropic independence=same_family complete=true -->$/m);
    // The summary is entity-encoded by renderReview.
    assert.match(body, /same family as the author &#40;anthropic&#41;/);
    assert.deepEqual(fam.parseReviewMarker(body).model, "anthropic/claude-sonnet-5");
  });

  test("an independent reviewer has the marker and no note", async () => {
    const { calls } = await post([okRecord("google/gemini-3.8-flash")], { CHAIN: "google/gemini-3.8-flash", LIMIT: "1", FAMILY_POLICY: "warn", AUTHOR: authorJson({ declared: "human", untrustedText: CLAUDE_TRAILER }) });
    const body = calls.createReview[0].body;
    assert.match(body, /independence=independent/);
    assert.doesNotMatch(body, /same family as the author/);
  });
});

// ── the gate ─────────────────────────────────────────────────────────────────

const bot = (lens, model, { state = "COMMENTED", complete = true, author } = {}) => ({
  id: Math.floor(Math.random() * 1e9), state, commit_id: SHA, submitted_at: "2026-01-01T00:00:00Z", user: { login: "github-actions[bot]" },
  body: renderReview(lens, "s", [], { marker: model ? fam.reviewMarker({ model, status: fam.independenceOf(model, author).status, completed: complete }) : null }),
});

async function driveGate(reviews, env) {
  const core = fakeCore();
  const { github } = fakeGitHub({ reviews });
  await gate.run({ core, github, context, env: { PR_NUMBER: "7", EXPECTED: "Cold Read|Edge Cases", ...env } });
  return core;
}

describe("the gate", () => {
  const author = fam.resolveAuthor({ declared: "human", untrustedText: CLAUDE_TRAILER });
  const AUTHOR = fam.authorToJson(author);

  test("records the families and reports a coverage gap under warn without failing", async () => {
    const core = await driveGate([bot("Cold Read", "anthropic/claude-sonnet-5", { author }), bot("Edge Cases", "google/gemini-3.8-flash", { author })], { FAMILY_POLICY: "warn", AUTHOR });
    assert.equal(core.failed, null);
    assert.match(core.summaryText, /## Model independence/);
    assert.match(core.summaryText, /Cold Read \| anthropic\/claude-sonnet-5 \| anthropic \| same family as the author/);
    assert.match(core.summaryText, /\*\*Coverage gap\*\*/);
    assert.match(core.summaryText, /<!-- bpr-models:v1 author=anthropic reviewers=anthropic,google -->/);
    assert.ok(core.warnings.some((w) => /coverage gap/i.test(w)));
  });

  test("under require, a completed review of the author's family, or with no marker, fails the gate (backstop)", async () => {
    const same = await driveGate([bot("Cold Read", "anthropic/claude-sonnet-5", { author }), bot("Edge Cases", "z-ai/glm-5.3", { author })], { FAMILY_POLICY: "require", AUTHOR });
    assert.match(same.failed || "", /require: Cold Read \(same family as the author\)/);
    const unmarked = await driveGate([bot("Cold Read", null), bot("Edge Cases", "z-ai/glm-5.3", { author })], { FAMILY_POLICY: "require", AUTHOR });
    assert.match(unmarked.failed || "", /Cold Read \(unverified\)/);
  });

  test("a coverage gap is reported under require too, never enforced; two independent families close it", async () => {
    const gap = await driveGate([bot("Cold Read", "google/gemini-3.8-flash", { author }), bot("Edge Cases", "google/gemini-3.8-pro", { author })], { FAMILY_POLICY: "require", AUTHOR });
    assert.equal(gap.failed, null);
    assert.ok(gap.warnings.some((w) => /coverage gap.*not enforced/i.test(w)));
    assert.match(gap.summaryText, /\*\*Coverage gap\*\*: 1 independent reviewer family \(google\)/);
    const ok = await driveGate([bot("Cold Read", "google/gemini-3.8-flash", { author }), bot("Edge Cases", "z-ai/glm-5.3", { author })], { FAMILY_POLICY: "require", AUTHOR });
    assert.equal(ok.failed, null);
    assert.match(ok.summaryText, /reviewers=google,zhipu/);
    assert.ok(!ok.warnings.some((w) => /coverage gap/i.test(w)));
  });

  test("an undeclared author is reported as unknown, not assumed independent", async () => {
    const core = await driveGate([bot("Cold Read", "google/gemini-3.8-flash"), bot("Edge Cases", "z-ai/glm-5.3")], { FAMILY_POLICY: "warn", AUTHOR: "" });
    assert.match(core.summaryText, /Author: unknown \(undeclared; not assumed independent\)/);
    assert.match(core.summaryText, /author=unknown/);
    assert.match(core.summaryText, /\*\*Coverage gap\*\*: 0 independent/);
  });

  test("only a lane's completed review counts; a review with no marker is unverified", async () => {
    const core = await driveGate([bot("Cold Read", "google/gemini-3.8-flash", { author, complete: false, state: "CHANGES_REQUESTED" }), bot("Edge Cases", null)], { FAMILY_POLICY: "warn", AUTHOR });
    assert.match(core.summaryText, /did not complete; not counted/);
    assert.match(core.summaryText, /Edge Cases \| unknown \| unknown \| unverified/);
  });

  test("off reports nothing", async () => {
    const core = await driveGate([bot("Cold Read", "google/gemini-3.8-flash", { author }), bot("Edge Cases", "google/gemini-3.8-pro", { author })], { FAMILY_POLICY: "off", AUTHOR });
    assert.equal(core.failed, null);
    assert.doesNotMatch(core.summaryText, /Model independence/);
  });
});

// ── the CI author step ───────────────────────────────────────────────────────

describe("resolving the author in CI", () => {
  test("trailers and the provenance section add families; without a declaration the author stays unknown", async () => {
    const core = fakeCore();
    const { github } = fakeGitHub({ body: "## AI provenance\nClaude Code, Claude Opus 5.5", commits: ["fix: x\n\n" + CLAUDE_TRAILER] });
    await fam.run({ core, github, context, env: { FAMILY_POLICY: "", AUTHOR_MODEL: "", PR_NUMBER: "7" } });
    assert.equal(core.outputs.policy, "warn");
    assert.deepEqual(JSON.parse(core.outputs.author), { status: "unknown", families: ["anthropic"] });
    const declared = fakeCore();
    await fam.run({ core: declared, github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.deepEqual(JSON.parse(declared.outputs.author), { status: "declared", families: ["anthropic"] });
  });

  test("a PR body claiming a human author cannot clear the trusted declaration", async () => {
    const core = fakeCore();
    const { github } = fakeGitHub({ body: "Author-Model: human" });
    await fam.run({ core, github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "z-ai/glm-5.3", PR_NUMBER: "7" } });
    assert.deepEqual(JSON.parse(core.outputs.author), { status: "declared", families: ["zhipu"] });
  });

  test("unread commits: require fails closed and warn warns only when the PR has more than were listed", async () => {
    const commits = Array.from({ length: 250 }, (_, i) => `c${i}`);
    const go = async (policy, commitCount) => {
      const core = fakeCore();
      await fam.run({ core, github: fakeGitHub({ commits, commitCount }).github, context, env: { FAMILY_POLICY: policy, AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
      return core;
    };
    // Exactly 250: every commit was listed, nothing is unread.
    const exact = await go("require", 250);
    assert.equal(exact.failed, null);
    assert.ok(!exact.warnings.some((w) => /commits/.test(w)));
    // 251: GitHub listed 250, one is unread.
    assert.match((await go("require", 251)).failed || "", /require.*251 commits.*250/);
    const warn = await go("warn", 251);
    assert.equal(warn.failed, null);
    assert.ok(warn.warnings.some((w) => /251 commits/.test(w)));
  });

  test("the 4 MiB total cut: require fails closed, warn warns", async () => {
    // 80 messages of 60 KiB each: every one is under the per-message cap, together over 4 MiB.
    const commits = Array.from({ length: 80 }, (_, i) => `c${i}\n\n${"x ".repeat(30 * 1024)}`);
    const req = fakeCore();
    await fam.run({ core: req, github: fakeGitHub({ commits }).github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.match(req.failed || "", /require.*4 MiB/);
    const warn = fakeCore();
    await fam.run({ core: warn, github: fakeGitHub({ commits }).github, context, env: { FAMILY_POLICY: "warn", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.equal(warn.failed, null);
    assert.ok(warn.warnings.some((w) => /4 MiB/.test(w)));
  });

  test("a commit message over 64 KiB: the trailer at its end is kept, and the cut is reported (require fails closed)", async () => {
    const huge = "feat: big\n\n" + "filler line\n".repeat(20_000) + "\n" + CLAUDE_TRAILER;
    assert.ok(huge.length > 64 * 1024);
    const warn = fakeCore();
    await fam.run({ core: warn, github: fakeGitHub({ commits: [huge] }).github, context, env: { FAMILY_POLICY: "warn", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.equal(warn.failed, null);
    assert.deepEqual(JSON.parse(warn.outputs.author), { status: "declared", families: ["anthropic"] });
    assert.ok(warn.warnings.some((w) => /64 KiB/.test(w)));
    const req = fakeCore();
    await fam.run({ core: req, github: fakeGitHub({ commits: [huge] }).github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.match(req.failed || "", /require.*64 KiB/);
  });

  test("a scanned line over 4 KiB and a provenance section over 16 KiB: require fails closed, warn warns", async () => {
    for (const [body, re] of [["Co-Authored-By: " + "x".repeat(5000), /4 KiB/], ["## AI provenance\n" + "some words\n".repeat(2000), /16 KiB/]]) {
      const req = fakeCore();
      await fam.run({ core: req, github: fakeGitHub({ body }).github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
      assert.match(req.failed || "", re);
      const warn = fakeCore();
      await fam.run({ core: warn, github: fakeGitHub({ body }).github, context, env: { FAMILY_POLICY: "warn", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
      assert.equal(warn.failed, null);
      assert.ok(warn.warnings.some((w) => re.test(w)), String(re));
    }
  });

  test("an invalid trusted input fails the step", async () => {
    const core = fakeCore();
    await fam.run({ core, github: fakeGitHub().github, context, env: { FAMILY_POLICY: "strict", PR_NUMBER: "7" } });
    assert.match(core.failed, /family_policy must be off, warn or require/);
  });

  test("under require, a PR that cannot be read fails closed", async () => {
    const core = fakeCore();
    const { github } = fakeGitHub();
    github.rest.pulls.get = async () => { throw new Error("boom"); };
    await fam.run({ core, github, context, env: { FAMILY_POLICY: "require", AUTHOR_MODEL: "human", PR_NUMBER: "7" } });
    assert.match(core.failed, /require.*could not read/);
  });
});

// ── action.yml: the setting comes from the workflow, never the PR head ───────

// The composite's steps, indentation-based (the same reader as ci-chain.test.mjs).
function actionSteps(yml) {
  const lines = yml.split("\n");
  const at = lines.findIndex((l) => l === "  steps:");
  const steps = [];
  let cur = null, section = null, block = null;
  for (const l of lines.slice(at + 1)) {
    if (/^    - name: /.test(l)) { cur = { name: l.slice(12).trim(), env: {}, with: {} }; steps.push(cur); section = null; block = null; continue; }
    if (!cur || /^\s*#/.test(l) || !l.trim()) continue;
    const top = l.match(/^      ([a-z-]+):\s?(.*)$/);
    if (top) {
      section = null; block = null;
      const [, k, v] = top;
      if (k === "env" || k === "with") { section = k; continue; }
      cur[k] = v.trim();
      continue;
    }
    if (block && block.indent.test(l)) { block.target[block.key] += l.trim() + "\n"; continue; }
    const kv = section && l.match(/^        ([A-Za-z_][A-Za-z0-9_-]*):\s?(.*)$/);
    if (kv) {
      block = null;
      cur[section][kv[1]] = kv[2].trim();
      if (kv[2].trim() === "|") { cur[section][kv[1]] = ""; block = { target: cur[section], key: kv[1], indent: /^          / }; }
    }
  }
  return steps;
}

describe("action.yml wiring", () => {
  const text = readFileSync(join(ROOT, "action.yml"), "utf8");
  const steps = actionSteps(text);
  const byId = (id) => steps.find((s) => s.id === id);

  test("family_policy defaults to warn and author_model to empty", () => {
    const input = (name) => text.match(new RegExp(`^  ${name}:\\n(?:    .*\\n|\\s*\\n)*?    default: '([^']*)'`, "m"))?.[1];
    assert.equal(input("family_policy"), "warn");
    assert.equal(input("author_model"), "");
  });

  test("the author step reads only workflow inputs and runs for lens and gate", () => {
    const s = byId("family");
    assert.ok(s, "a step with id family");
    assert.match(s.if, /inputs\.mode == 'lens'/);
    assert.match(s.if, /inputs\.mode == 'gate'/);
    assert.equal(s.env.FAMILY_POLICY, "${{ inputs.family_policy }}");
    assert.equal(s.env.AUTHOR_MODEL, "${{ inputs.author_model }}");
    assert.match(s.with.script, /model-family\.cjs/);
    // Runs before the chain is resolved, and before the PR head is checked out.
    const at = (id) => steps.indexOf(byId(id));
    assert.ok(at("family") < at("chain"));
    assert.ok(at("family") < steps.findIndex((x) => x.name === "Checkout PR head"));
  });

  test("the chain, post and gate steps take the policy and author from the author step", () => {
    for (const s of [byId("chain"), byId("post"), steps.find((x) => x.name === "Aggregate lens results")]) {
      assert.equal(s.env.FAMILY_POLICY, "${{ steps.family.outputs.policy }}", s.name);
      assert.equal(s.env.AUTHOR, "${{ steps.family.outputs.author }}", s.name);
    }
    assert.equal(byId("post").env.INDEPENDENCE_BLOCK, "${{ steps.chain.outputs.independence_block }}");
  });

  test("a lens blocked under require skips the models.json floor check (review of #259)", () => {
    const write = steps.find((s) => s.name.startsWith("Write pi models.json"));
    assert.match(write.if, /inputs\.mode == 'lens'/);
    assert.match(write.if, /steps\.chain\.outputs\.independence_block == ''/);
    const text = readFileSync(join(ROOT, "action.yml"), "utf8");
    assert.doesNotMatch(text, /Runs for every lens so an empty\/omitted input/, "the stale-file comment names the blocked-lens exception");
  });
});

// ── local runners ────────────────────────────────────────────────────────────

const SECURITY = "Security Review";
const review = (findings = []) => ({ lens: SECURITY, summary: "s", findings });

function repoWithChange(t, message = "feature") {
  const repo = mkdtempSync(join(tmpdir(), "bpr-family-local-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a + b;\n}\n");
  git("add", "."); git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a - b;\n}\n");
  git("commit", "-qam", message);
  return repo;
}

function stubPi(repo) {
  const bin = join(repo, "stub-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1];
appendFileSync(process.env.STUB_LOG, model + "\\n");
process.stdout.write(JSON.stringify(${JSON.stringify(review())}));
`);
  chmodSync(bin, 0o755);
  return bin;
}

function runLocal(t, { args, env = {}, message, messages = [] }) {
  const repo = repoWithChange(t, message);
  // Extra commits on the branch, one per message (for the commit-text caps).
  for (const [i, m] of messages.entries()) {
    writeFileSync(join(repo, `extra-${i}.txt`), String(i));
    writeFileSync(join(repo, ".msg"), m);
    spawnSync("git", ["add", `extra-${i}.txt`], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-F", ".msg"], { cwd: repo });
  }
  const log = join(repo, "calls.log");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), "--base", "main", ...args], {
    cwd: repo, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: repo, TMPDIR: tmpdir(), PI_BIN: stubPi(repo), STUB_LOG: log, ...env },
  });
  const summary = join(repo, ".blind-peer-review/out/review-summary.json");
  const md = join(repo, ".blind-peer-review/out/review-summary.md");
  return { ...r, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [],
    report: existsSync(summary) ? JSON.parse(readFileSync(summary, "utf8")) : null, md: existsSync(md) ? readFileSync(md, "utf8") : "" };
}

describe("run-local.mjs", () => {
  test("require skips the author's family detected from the commit trailers", (t) => {
    const r = runLocal(t, { message: `feat: x\n\n${CLAUDE_TRAILER}`,
      args: ["--lens", "security", "--family-policy", "require", "--author-model", "human", "--model", "anthropic/claude-sonnet-5, google/gemini-3.8-flash"] });
    assert.deepEqual(r.calls, ["google/gemini-3.8-flash"], r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /anthropic\/claude-sonnet-5 is the same family as the author \(anthropic\): skipped/);
  });

  test("require with no independent model fails the lens closed with its class", (t) => {
    const r = runLocal(t, { message: `feat: x\n\n${CLAUDE_TRAILER}`,
      args: ["--lens", "security", "--model", "anthropic/claude-sonnet-5"], env: { BPR_FAMILY_POLICY: "require" } });
    assert.equal(r.status, 1);
    assert.deepEqual(r.calls, []);
    assert.equal(r.report.tooling.find((x) => x.name === SECURITY).class, "same_family");
  });

  test("warn runs every model, and the report says same family as the author", (t) => {
    const r = runLocal(t, { args: ["--lens", "security", "--author-model", "claude-opus-5-5", "--model", "anthropic/claude-sonnet-5"] });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls, ["anthropic/claude-sonnet-5"]);
    assert.match(r.md, /Security Review \| anthropic\/claude-sonnet-5 \| anthropic \| same family as the author/);
    assert.match(r.md, /<!-- bpr-models:v1 author=anthropic reviewers=anthropic -->/);
    assert.equal(r.report.independence.coverage.gap, true);
  });

  test("require checks routing floors against the filtered chain only (review of #259)", (t) => {
    const floor = (m) => JSON.stringify({ providers: { openrouter: { modelOverrides: { [m]: { compat: { openRouterRouting: { data_collection: "deny" } } } } } } });
    // The floors cover only the independent model; the skipped one is never checked.
    const r = runLocal(t, { args: ["--lens", "security", "--family-policy", "require", "--author-model", "claude-opus-5-5", "--model", "anthropic/claude-sonnet-5, google/gemini-3.8-flash"],
      env: { MODELS_CONFIG: floor("google/gemini-3.8-flash") } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls, ["google/gemini-3.8-flash"]);
    // Every entry blocked: the class is reported, not a floor error, and no pi runs.
    const blocked = runLocal(t, { args: ["--lens", "security", "--family-policy", "require", "--author-model", "claude-opus-5-5", "--model", "anthropic/claude-sonnet-5"],
      env: { MODELS_CONFIG: floor("google/gemini-3.8-flash") } });
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    assert.deepEqual(blocked.calls, []);
    assert.doesNotMatch(blocked.stderr, /^error:/m, "no floor error hides the class");
    assert.equal(blocked.report.tooling.find((x) => x.name === SECURITY).class, "same_family");
  });

  test("commit text over the 4 MiB cap: require fails closed before pi starts, warn warns", (t) => {
    // 70 messages of 62 KiB: each under the per-message cap, together over 4 MiB.
    const messages = Array.from({ length: 70 }, (_, i) => `c${i}\n\n${"x ".repeat(31 * 1024)}`);
    const args = ["--lens", "security", "--author-model", "human", "--model", "google/gemini-3.8-flash"];
    const req = runLocal(t, { messages, args: [...args, "--family-policy", "require"] });
    assert.equal(req.status, 1, req.stdout + req.stderr);
    assert.match(req.stderr, /error: family_policy require:.*4 MiB/);
    assert.deepEqual(req.calls, []);
    const warn = runLocal(t, { messages, args });
    assert.equal(warn.status, 0, warn.stdout + warn.stderr);
    assert.match(warn.stderr, /warning:.*4 MiB/);
  });

  test("a commit message over 64 KiB: its trailer is kept, and the cut fails require / warns", (t) => {
    const huge = "feat: big\n\n" + "filler line\n".repeat(20_000) + "\n" + CLAUDE_TRAILER;
    const args = ["--lens", "security", "--author-model", "human", "--model", "anthropic/claude-sonnet-5"];
    const warn = runLocal(t, { messages: [huge], args });
    assert.equal(warn.status, 0, warn.stdout + warn.stderr);
    assert.match(warn.stderr, /warning:.*64 KiB/);
    assert.match(warn.md, /same family as the author/, "the trailer at the end of the huge message was read");
    const req = runLocal(t, { messages: [huge], args: [...args, "--family-policy", "require"] });
    assert.equal(req.status, 1);
    assert.match(req.stderr, /error: family_policy require:.*64 KiB/);
    assert.deepEqual(req.calls, []);
  });

  test("an invalid policy or author is refused before pi starts", (t) => {
    const bad = runLocal(t, { args: ["--family-policy", "strict"] });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /off, warn or require/);
    const author = runLocal(t, { args: ["--author-model", "human, claude-opus-5-5"] });
    assert.equal(author.status, 2);
    assert.deepEqual(author.calls, []);
  });
});

describe("dispatch.mjs", () => {
  function dispatch(t, args, env = {}) {
    const repo = repoWithChange(t);
    const log = join(repo, "calls.log");
    writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
    writeFileSync(join(repo, "pi"), readFileSync(stubPi(repo)));
    chmodSync(join(repo, "pi"), 0o755);
    // A repo config may not set the policy: the repo under review is the PR head.
    spawnSync("mkdir", ["-p", join(repo, ".blind-peer-review")]);
    writeFileSync(join(repo, ".blind-peer-review/config.json"), JSON.stringify({ familyPolicy: "off" }));
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch", "--lens", "security", "--reviewer", "pi", ...args], {
      encoding: "utf8", env: { PATH: `${repo}:${process.env.PATH}`, HOME: repo, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(repo, "xdg"), STUB_LOG: log, ...env },
    });
    return { ...r, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [],
      md: existsSync(join(repo, ".blind-peer-review/out/review-summary.md")) ? readFileSync(join(repo, ".blind-peer-review/out/review-summary.md"), "utf8") : "" };
  }

  test("require skips same-family entries; the repo config cannot turn the policy off", (t) => {
    const r = dispatch(t, ["--model", "anthropic/claude-sonnet-5,google/gemini-3.8-flash", "--author-model", "claude-opus-5-5", "--family-policy", "require"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls, ["google/gemini-3.8-flash"]);
    assert.match(r.md, /## Model independence/);
    assert.match(r.stderr, /anthropic\/claude-sonnet-5 is the same family as the author \(anthropic\): skipped \(family_policy require\)/);
    assert.match(r.stderr, /warning: the repo config's "familyPolicy" is ignored/);
  });

  test("require with no independent entry fails closed", (t) => {
    const r = dispatch(t, ["--model", "anthropic/claude-sonnet-5"], { BPR_AUTHOR_MODEL: "claude-opus-5-5", BPR_FAMILY_POLICY: "require" });
    assert.equal(r.status, 1);
    assert.deepEqual(r.calls, []);
    assert.match(r.stdout, /Tooling \(same_family\)/);
    // Routing floors set: a blocked run starts no sandbox, so it still reports the class.
    const floored = dispatch(t, ["--model", "anthropic/claude-sonnet-5"], { BPR_AUTHOR_MODEL: "claude-opus-5-5", BPR_FAMILY_POLICY: "require",
      MODELS_CONFIG: JSON.stringify({ providers: { openrouter: { modelOverrides: { "google/gemini-3.8-flash": { compat: { openRouterRouting: { data_collection: "deny" } } } } } } }) });
    assert.equal(floored.status, 1, floored.stdout + floored.stderr);
    assert.match(floored.stdout, /Tooling \(same_family\)/);
  });
});

// ── the report's Tooling lane ────────────────────────────────────────────────

test("a lens that failed closed on independence shows its class in the Tooling lane", () => {
  const report = buildReport([{ name: SECURITY, verdict: "FAILED", state: "FAILED", note: "x", independence: { class: "same_family" } }], { verdict: "INCOMPLETE" });
  assert.equal(report.tooling[0].class, "same_family");
  assert.match(renderReport(report), /\| same\\_family \|/);
});

// ── the in-host skill follows the code's rule (review of #259) ───────────────

test("SKILL.md: an undeclared author can only yield same family or unverified, never independent", () => {
  const skill = readFileSync(join(ROOT, "skills/check/SKILL.md"), "utf8");
  const section = skill.slice(skill.indexOf("Then add one structured line"), skill.indexOf("This is a real limitation"));
  assert.match(section, /undeclared/i);
  assert.match(section, /never `independent`/);
  assert.match(section, /`same family as the author`/);
  assert.match(section, /`unverified \(author unknown\)`/);
  assert.match(section, /untrusted/i);
});
