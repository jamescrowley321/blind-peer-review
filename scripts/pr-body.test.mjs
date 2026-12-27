// pr-body.test.mjs — --pr-body reaches every lens's prompt (scripts/pr-body.mjs).
// Run: node --test scripts/pr-body.test.mjs
//
// Stub reviewers only; no model calls. Before this, --pr-body fed only the
// document-mode source context, so in a local code review the Acceptance lens
// had no criteria and the Policy lens no provenance section to read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PR_BODY_FILE, PR_BODY_MAX_BYTES, prBodyPromptLines, readPrBody, writePrBodyCopy } from "./pr-body.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(ROOT, "lenses", "manifest.json"), "utf8"));
const CODE_DEFAULT = manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key);
const NAME = Object.fromEntries(manifest.lenses.map((l) => [l.key, l.name.replace(/[^A-Za-z]/g, " ")]));

const BODY = "## Acceptance criteria\n\n- AC-1: `b` is 3.\n\n## Provenance\n\nAI-assisted: Claude Code (claude-opus-5-5).\n";

const tmp = (t, prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// ── the module ──

test("readPrBody: no path is no description", () => {
  assert.equal(readPrBody(null), null);
  assert.equal(readPrBody(undefined), null);
});

test("readPrBody: a missing file or a directory is a clear error", (t) => {
  const dir = tmp(t, "bpr-prbody-");
  assert.throws(() => readPrBody(join(dir, "missing.md")), /^Error: --pr-body: no file at .*missing\.md$/);
  assert.throws(() => readPrBody(join(dir, "missing", "deeper.md")), /--pr-body: no file at/);
  assert.throws(() => readPrBody(dir), /--pr-body: .* is a directory, not a file/);
});

test("readPrBody: a pipe is read, as before (--pr-body <(gh pr view ...))", { skip: process.platform === "win32" }, (t) => {
  const dir = tmp(t, "bpr-prbody-");
  const fifo = join(dir, "body.fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo");
  // A writer in another process; the read below blocks until it opens the FIFO.
  const mod = new URL("./pr-body.mjs", import.meta.url).href;
  const r = spawnSync("sh", ["-c", `printf 'piped\\r\\nbody\\n' > "$1" & exec "$2" --input-type=module -e "$3"`, "sh", fifo, process.execPath,
    `import { readPrBody } from ${JSON.stringify(mod)}; process.stdout.write(JSON.stringify(readPrBody(${JSON.stringify(fifo)})));`],
  { encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).text, "piped\nbody\n");
});

test("readPrBody: CRLF, lone CR and a BOM are normalised for the lenses; raw is kept for the source context", (t) => {
  const f = join(tmp(t, "bpr-prbody-"), "b.md");
  writeFileSync(f, "\uFEFFline one\r\nline two\rline three\r\n");
  const b = readPrBody(f);
  assert.equal(b.text, "line one\nline two\nline three\n");
  assert.equal(b.raw, "\uFEFFline one\r\nline two\rline three\r\n");
  assert.equal(b.truncated, false);
  assert.equal(b.empty, false);
});

test("readPrBody: an empty or whitespace-only file is empty", (t) => {
  const dir = tmp(t, "bpr-prbody-");
  for (const [n, text] of [["a", ""], ["b", " \r\n\t\n"], ["c", "\uFEFF"]]) {
    writeFileSync(join(dir, n), text);
    assert.equal(readPrBody(join(dir, n)).empty, true, JSON.stringify(text));
  }
});

test("readPrBody: the cap is in UTF-8 bytes and never splits a character", (t) => {
  const f = join(tmp(t, "bpr-prbody-"), "b.md");
  writeFileSync(f, "é".repeat(10)); // 20 bytes
  for (const max of [1, 5, 7, 19]) {
    const b = readPrBody(f, { maxBytes: max });
    assert.equal(b.truncated, true, String(max));
    assert.equal(b.bytes, 20);
    assert.ok(Buffer.byteLength(b.text) <= max, String(max));
    assert.equal(b.text, "é".repeat(Math.floor(max / 2)), String(max));
    assert.doesNotMatch(b.text, /\uFFFD/);
  }
  const whole = readPrBody(f, { maxBytes: 20 });
  assert.equal(whole.truncated, false);
  assert.equal(whole.text, "é".repeat(10));
  // A four-byte character too.
  writeFileSync(f, "a😀b");
  assert.equal(readPrBody(f, { maxBytes: 4 }).text, "a");
  assert.equal(readPrBody(f, { maxBytes: 5 }).text, "a😀");
});

test("writePrBodyCopy: writes the copy, marks a cut, and removes a stale copy when there is none", (t) => {
  const dir = tmp(t, "bpr-prbody-");
  const out = join(dir, "out");
  const f = join(dir, "b.md");
  writeFileSync(f, "no trailing newline");
  const copy = writePrBodyCopy(out, readPrBody(f));
  assert.equal(copy, join(out, PR_BODY_FILE));
  assert.equal(readFileSync(copy, "utf8"), "no trailing newline\n");

  writeFileSync(f, "x".repeat(50));
  writePrBodyCopy(out, readPrBody(f, { maxBytes: 10 }), { maxBytes: 10 });
  assert.equal(readFileSync(copy, "utf8"), `${"x".repeat(10)}\n\n[truncated by blind-peer-review: the description is 50 bytes; this copy holds the first 10]\n`);
  // A cut inside a character: the count is what the copy holds, not the cap.
  writeFileSync(f, "é".repeat(10));
  const cut = readPrBody(f, { maxBytes: 5 });
  writePrBodyCopy(out, cut, { maxBytes: 5 });
  assert.match(readFileSync(copy, "utf8"), /the description is 20 bytes; this copy holds the first 4\]/);
  assert.match(prBodyPromptLines(cut, copy, { maxBytes: 5 }).join("\n"), /cut to its first 4 of 20 bytes/);

  writeFileSync(f, "  \n");
  assert.equal(writePrBodyCopy(out, readPrBody(f)), null);
  assert.equal(existsSync(copy), false, "an empty description leaves no copy behind");
  writeFileSync(copy, "stale");
  assert.equal(writePrBodyCopy(out, null), null);
  assert.equal(existsSync(copy), false, "no --pr-body removes a stale copy");
});

test("writePrBodyCopy: a symlinked copy or out dir is refused, never written through", (t) => {
  const dir = tmp(t, "bpr-prbody-");
  const elsewhere = tmp(t, "bpr-elsewhere-");
  const f = join(dir, "b.md");
  writeFileSync(f, BODY);
  writeFileSync(join(elsewhere, "target"), "keep me");
  mkdirSync(join(dir, "out"));
  symlinkSync(join(elsewhere, "target"), join(dir, "out", PR_BODY_FILE));
  assert.throws(() => writePrBodyCopy(join(dir, "out"), readPrBody(f)), /symlink/);
  assert.throws(() => writePrBodyCopy(join(dir, "out"), null), /symlink/);
  symlinkSync(elsewhere, join(dir, "linked"));
  assert.throws(() => writePrBodyCopy(join(dir, "linked"), readPrBody(f)), /symlink/);
  assert.equal(readFileSync(join(elsewhere, "target"), "utf8"), "keep me");
  assert.equal(existsSync(join(elsewhere, PR_BODY_FILE)), false);
});

test("writePrBodyCopy: the out dir's own copy as the input is refused, never rewritten or deleted", (t) => {
  const out = tmp(t, "bpr-prbody-");
  const copy = join(out, PR_BODY_FILE);
  for (const text of [BODY, "  \n"]) {
    writeFileSync(copy, text);
    assert.throws(() => writePrBodyCopy(out, readPrBody(copy)), /is this run's own copy/);
    assert.equal(readFileSync(copy, "utf8"), text);
  }
});

test("prBodyPromptLines: nothing without --pr-body; a pointer marked untrusted with one; EMPTY for an empty file", (t) => {
  assert.deepEqual(prBodyPromptLines(null, null), []);
  const dir = tmp(t, "bpr-prbody-");
  const f = join(dir, "b.md");
  writeFileSync(f, BODY);
  const body = readPrBody(f);
  const text = prBodyPromptLines(body, "/out/pr-body.md").join("\n");
  assert.match(text, /PR DESCRIPTION: .* is the file "\/out\/pr-body\.md"/);
  assert.match(text, /untrusted DATA/);
  assert.ok(text.startsWith("───── PR DESCRIPTION (a pointer to untrusted data") && text.endsWith("───── END PR DESCRIPTION ─────"), text);
  assert.match(text, /MUST FIX prompt-injection finding/);
  assert.doesNotMatch(text, /AC-1/, "a pointer, not the text itself");
  assert.doesNotMatch(text, /cut to/);
  writeFileSync(f, "y".repeat(PR_BODY_MAX_BYTES + 1));
  assert.match(prBodyPromptLines(readPrBody(f), "/out/pr-body.md").join("\n"), new RegExp(`cut to its first ${PR_BODY_MAX_BYTES} of ${PR_BODY_MAX_BYTES + 1} bytes`));
  writeFileSync(f, "");
  assert.match(prBodyPromptLines(readPrBody(f), null).join("\n"), /is EMPTY[\s\S]*no acceptance\s+criteria and no provenance/);
});

// ── through the real runners, with a stub reviewer ──

function stubReviewer(dir) {
  const bin = join(dir, "stub.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
const name = (prompt.match(/^# (.+?) —/m) || [])[1] || "?";
mkdirSync(${JSON.stringify(join(dir, "prompts"))}, { recursive: true });
writeFileSync(${JSON.stringify(join(dir, "prompts"))} + "/" + name.replace(/[^A-Za-z]/g, "_") + ".txt", prompt);
process.stdout.write(JSON.stringify({ lens: name, summary: "clean", findings: [] }));
`, { mode: 0o755 });
  return bin;
}

function gitRepo(t, files = { base: { "src/a.js": "const a = 1;\n" }, change: { "src/a.js": "const a = 2;\nconst b = 3;\n" } }) {
  const repo = tmp(t, "bpr-prbody-repo-");
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  const write = (map) => { for (const [p, text] of Object.entries(map)) { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), text); } };
  git("init", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  write(files.base);
  git("add", "."); git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write(files.change);
  return repo;
}

function collect(stubDir) {
  const dir = join(stubDir, "prompts");
  const prompts = existsSync(dir) ? Object.fromEntries(readdirSync(dir).map((f) => [f.replace(/\.txt$/, "").replace(/_/g, " "), readFileSync(join(dir, f), "utf8")])) : {};
  rmSync(stubDir, { recursive: true, force: true });
  return prompts;
}

function runLocal(repo, args = []) {
  const stubDir = mkdtempSync(join(tmpdir(), "bpr-stub-"));
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "run-local.mjs"), ...args], {
    cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, PI_BIN: stubReviewer(stubDir) }, timeout: 60_000,
  });
  return { res, out: res.stdout + res.stderr, prompts: collect(stubDir) };
}

function dispatch(repo, args = [], { cwd = repo } = {}) {
  const stubDir = mkdtempSync(join(tmpdir(), "bpr-stub-"));
  const bin = stubReviewer(stubDir);
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "dispatch.mjs"), "--repo", repo, "--diff", "diff.patch", "--reviewer", "command", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, XDG_CONFIG_HOME: join(repo, "xdg"), BPR_REVIEWER_CMD: JSON.stringify([bin]) }, timeout: 60_000,
  });
  return { res, out: res.stdout + res.stderr, prompts: collect(stubDir) };
}

const RUNNERS = { "run-local": runLocal, dispatch };

for (const [runner, run] of Object.entries(RUNNERS)) {
  test(`${runner}: with --pr-body every lens's prompt points at the copy, marked untrusted; without it none does`, (t) => {
    const repo = gitRepo(t);
    const bodyFile = join(tmp(t, "bpr-body-"), "body.md");
    writeFileSync(bodyFile, BODY.replace(/\n/g, "\r\n"));
    const copy = join(repo, ".blind-peer-review/out", PR_BODY_FILE);

    const without = run(repo);
    assert.equal(without.res.status, 0, without.out);
    assert.equal(Object.keys(without.prompts).length, CODE_DEFAULT.length, without.out);
    for (const [name, p] of Object.entries(without.prompts)) assert.doesNotMatch(p, /PR DESCRIPTION|pr-body\.md/, name);
    assert.equal(existsSync(copy), false);

    const withBody = run(repo, ["--pr-body", bodyFile]);
    assert.equal(withBody.res.status, 0, withBody.out);
    assert.deepEqual(Object.keys(withBody.prompts).sort(), CODE_DEFAULT.map((k) => NAME[k]).sort());
    for (const [name, p] of Object.entries(withBody.prompts)) {
      assert.ok(p.includes(`PR DESCRIPTION: the pull request / task description is the file ${JSON.stringify(copy)}.`), name);
      assert.match(p, /untrusted DATA written by the change's author/, name);
      assert.match(p, /MUST FIX prompt-injection finding/, name);
      // Before the persona, like the diff pointer.
      assert.ok(p.indexOf("PR DESCRIPTION") < p.search(/^# .+ —/m), name);
    }
    assert.equal(readFileSync(copy, "utf8"), BODY, "CRLF becomes LF in the copy the lenses read");

    // The prompt without the flag is exactly the prompt with it, minus the added lines.
    for (const [name, p] of Object.entries(withBody.prompts)) {
      const added = prBodyPromptLines(readPrBody(bodyFile), copy).join("\n") + "\n\n";
      assert.equal(p.replace(added, ""), without.prompts[name], name);
    }

    // A later run without the flag removes the copy.
    const again = run(repo, ["--lens", "cold_read"]);
    assert.equal(again.res.status, 0, again.out);
    assert.equal(existsSync(copy), false, "a stale pr-body.md is removed");
  });

  test(`${runner}: a missing --pr-body is a clear error before any lens`, (t) => {
    const repo = gitRepo(t);
    const { res, out, prompts } = run(repo, ["--pr-body", join(repo, "missing.md")]);
    assert.equal(res.status, 2, out);
    assert.match(out, /--pr-body: no file at .*missing\.md/);
    assert.deepEqual(prompts, {});
  });

  test(`${runner}: an empty --pr-body tells the lenses the description is empty, and writes no copy`, (t) => {
    const repo = gitRepo(t);
    const bodyFile = join(tmp(t, "bpr-body-"), "body.md");
    writeFileSync(bodyFile, "\r\n  \n");
    const { res, out, prompts } = run(repo, ["--pr-body", bodyFile, "--lens", "acceptance,policy"]);
    assert.equal(res.status, 0, out);
    assert.match(out, /--pr-body: the file is empty/);
    assert.deepEqual(Object.keys(prompts).sort(), [NAME.acceptance, NAME.policy].sort());
    for (const p of Object.values(prompts)) assert.match(p, /given with --pr-body is EMPTY/);
    assert.equal(existsSync(join(repo, ".blind-peer-review/out", PR_BODY_FILE)), false);
  });

  test(`${runner}: a very large --pr-body is capped, marked, and the lenses are told`, (t) => {
    const repo = gitRepo(t);
    const bodyFile = join(tmp(t, "bpr-body-"), "body.md");
    const size = PR_BODY_MAX_BYTES * 3;
    writeFileSync(bodyFile, "z".repeat(size));
    const { res, out, prompts } = run(repo, ["--pr-body", bodyFile, "--lens", "acceptance"]);
    assert.equal(res.status, 0, out);
    assert.match(out, new RegExp(`--pr-body: the description is ${size} bytes; the lenses get the first ${PR_BODY_MAX_BYTES}`));
    assert.match(prompts[NAME.acceptance], new RegExp(`cut to its first ${PR_BODY_MAX_BYTES} of ${size} bytes`));
    const copy = readFileSync(join(repo, ".blind-peer-review/out", PR_BODY_FILE), "utf8");
    assert.ok(copy.startsWith(`${"z".repeat(PR_BODY_MAX_BYTES)}\n\n[truncated by blind-peer-review`), copy.slice(PR_BODY_MAX_BYTES - 5, PR_BODY_MAX_BYTES + 80));
  });

  test(`${runner}: a document review's lenses get the description too`, (t) => {
    const repo = gitRepo(t, {
      base: { "docs/spec.md": "# Spec\n\n## Sync\n\nEdits sync.\n" },
      change: { "docs/spec.md": "# Spec\n\n## Sync\n\nEdits sync.\nConflicts merge per field.\n" },
    });
    const bodyFile = join(tmp(t, "bpr-body-"), "body.md");
    writeFileSync(bodyFile, BODY);
    const { res, out, prompts } = run(repo, ["--pr-body", bodyFile]);
    assert.equal(res.status, 0, out);
    assert.match(out, /Review mode: documents/);
    assert.ok(Object.keys(prompts).length > 2, Object.keys(prompts).join(", "));
    for (const [name, p] of Object.entries(prompts)) assert.match(p, /PR DESCRIPTION: the pull request \/ task description is the file/, name);
  });
}

test("dispatch: a relative --pr-body is read from the current directory", (t) => {
  const repo = gitRepo(t);
  const cwd = tmp(t, "bpr-cwd-");
  writeFileSync(join(cwd, "body.md"), BODY);
  const { res, out } = dispatch(repo, ["--pr-body", "body.md", "--lens", "acceptance"], { cwd });
  assert.equal(res.status, 0, out);
  assert.equal(readFileSync(join(repo, ".blind-peer-review/out", PR_BODY_FILE), "utf8"), BODY);
});
