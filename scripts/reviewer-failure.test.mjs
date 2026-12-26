// Reviewer failure classification (#216). Offline; no model calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const {
  FAILURE_CLASSES, LANES, classifyFailure, describeFailure, isFailedRow, combinedVerdict, salvageLeads, evidenceGapOf,
} = require("./reviewer-failure.cjs");

const SENTINEL = "RAW_PROVIDER_SENTINEL_7f3a";

test("the failure classes are a closed, documented set", () => {
  assert.deepEqual(FAILURE_CLASSES, ["auth", "quota", "rate_limit", "timeout", "invalid_output", "provider_error", "unknown"]);
  assert.ok(Object.isFrozen(FAILURE_CLASSES));
  assert.deepEqual(LANES, { TOOLING: "tooling", EVIDENCE_GAP: "evidence_gap" });
  for (const c of FAILURE_CLASSES) assert.ok(describeFailure(c).length > 10, c);
  assert.equal(describeFailure("not-a-class"), describeFailure("unknown"));
});

test("provider error text is classified, not echoed", () => {
  const cases = [
    [{ text: "Error: 401 Unauthorized" }, "auth"],
    [{ text: "No API key for provider openrouter" }, "auth"],
    [{ text: "invalid_api_key: Incorrect API key provided" }, "auth"],
    [{ text: "403 Forbidden" }, "auth"],
    [{ text: "402 Payment Required: insufficient credits" }, "quota"],
    [{ text: "This request requires more credits, or fewer max_tokens" }, "quota"],
    [{ text: "You exceeded your current quota, please check your plan and billing details. (429)" }, "quota"],
    [{ text: "budget exceeded for key" }, "quota"],
    [{ text: "429 Too Many Requests" }, "rate_limit"],
    [{ text: "Rate limit reached for requests" }, "rate_limit"],
    [{ killed: true, signal: "SIGTERM" }, "timeout"],
    [{ text: "connect ETIMEDOUT 1.2.3.4:443" }, "timeout"],
    [{ text: "request timed out after 600s" }, "timeout"],
    [{ kind: "invalid_output", text: "429 in the model's own prose" }, "invalid_output"],
    [{ text: "final message is not JSON (Unexpected token)" }, "invalid_output"],
    [{ text: "503 Service Unavailable" }, "provider_error"],
    [{ text: "upstream provider overloaded" }, "provider_error"],
    [{ text: "socket hang up ECONNRESET" }, "provider_error"],
    [{ text: "spawn pi ENOENT" }, "provider_error"],
    [{ text: "something odd happened", exitCode: 1 }, "unknown"],
    [{}, "unknown"],
    [undefined, "unknown"],
  ];
  for (const [input, expected] of cases) {
    const f = classifyFailure(input && { ...input, text: input.text && `${input.text} ${SENTINEL}` });
    assert.equal(f.class, expected, JSON.stringify(input));
    assert.equal(f.lane, LANES.TOOLING);
    assert.equal(f.summary, describeFailure(expected));
    assert.ok(!JSON.stringify(f).includes(SENTINEL), "classification must not carry the input text");
  }
});

test("only a kill by the runner's own time limit is a timeout", () => {
  // execFile's timeout: the parent killed the child (killed: true).
  assert.equal(classifyFailure({ killed: true, signal: "SIGTERM" }).class, "timeout");
  assert.equal(classifyFailure({ timedOut: true }).class, "timeout");
  // spawnSync's timeout surfaces as an ETIMEDOUT error code.
  assert.equal(classifyFailure({ code: "ETIMEDOUT", signal: "SIGTERM" }).class, "timeout");
  // A crash, an OOM kill or a user's Ctrl-C is not a timeout.
  for (const signal of ["SIGSEGV", "SIGABRT", "SIGKILL", "SIGINT", "SIGTERM"]) {
    assert.equal(classifyFailure({ signal }).class, "provider_error", signal);
  }
  // A signal death still reads stderr first.
  assert.equal(classifyFailure({ signal: "SIGTERM", text: "429 Too Many Requests" }).class, "rate_limit");
});

test("a maxBuffer overflow is invalid_output, not a timeout", () => {
  // execFile: the parent kills the child and reports ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
  assert.equal(classifyFailure({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true, signal: "SIGTERM" }).class, "invalid_output");
  // spawnSync reports ENOBUFS.
  assert.equal(classifyFailure({ code: "ENOBUFS", signal: "SIGTERM" }).class, "invalid_output");
  // A launch failure code is a provider_error, whatever the text says.
  assert.equal(classifyFailure({ code: "ENOENT", text: "spawn /home/u/billing/pi ENOENT" }).class, "provider_error");
});

test("a real OpenRouter rejection of an invalid model ID is a provider_error", () => {
  // Shape captured from one live pi call with a deliberately invalid slug
  // (2026-12-26); the slug is a placeholder and nothing account-specific is kept.
  const stderr = 'Warning: Model "x/invalid" not found for provider "openrouter". Using custom model id.\n' +
    '400: {"message":"x/invalid is not a valid model ID","code":400}';
  assert.equal(classifyFailure({ text: stderr, exitCode: 1 }).class, "provider_error");
});

test("an explicit known kind wins; an unknown kind falls back to the text", () => {
  assert.equal(classifyFailure({ kind: "auth", text: "503" }).class, "auth");
  assert.equal(classifyFailure({ kind: "bogus", text: "503" }).class, "provider_error");
});

test("a failed lens alone makes the run INCOMPLETE, never BLOCK, and never PASS", () => {
  assert.equal(combinedVerdict([{ verdict: "FAILED" }]), "INCOMPLETE");
  assert.equal(combinedVerdict([{ verdict: "PASS" }, { verdict: "FAILED", state: "MISSING" }]), "INCOMPLETE");
  assert.equal(combinedVerdict([{ verdict: "PASS" }, { verdict: "BLOCK" }, { verdict: "FAILED" }]), "BLOCK");
  assert.equal(combinedVerdict([{ verdict: "PASS" }, { verdict: "PASS" }]), "PASS");
  assert.throws(() => combinedVerdict([]), /no lenses/);
  // Anything that is not an explicit PASS or BLOCK is treated as a failure.
  assert.equal(combinedVerdict([{ verdict: "WAT" }]), "INCOMPLETE");
  assert.ok(isFailedRow({ verdict: "PASS", state: "MISSING" }));
  assert.ok(isFailedRow({ verdict: "FAILED" }));
  assert.ok(!isFailedRow({ verdict: "BLOCK", state: "CHANGES_REQUESTED" }));
});

test("leads are salvaged only from well-formed findings and are bounded", () => {
  const good = { severity: "MUST FIX", location: "a.js:1", detail: "d", recommendation: "r" };
  assert.deepEqual(salvageLeads({ findings: [good, null, { ...good, severity: "must fix" }, { ...good, detail: "" }, { ...good, extra: 1 }] }),
    [good, { severity: "MUST FIX", location: "a.js:1", detail: "d", recommendation: "r" }]);
  assert.deepEqual(salvageLeads(null), []);
  assert.deepEqual(salvageLeads("not JSON"), []);
  assert.deepEqual(salvageLeads({ findings: "x" }), []);
  assert.equal(salvageLeads({ findings: Array(500).fill(good) }).length, 50);
});

test("evidence gaps are recognised from the lenses' couldn't-check labels", () => {
  assert.equal(evidenceGapOf({ detail: "AC-2 [UNVERIFIED]: the file is not in the diff" }), "UNVERIFIED");
  assert.equal(evidenceGapOf({ detail: "[UNVERIFIED LOCATION: line-out-of-range] x" }), "UNVERIFIED LOCATION: line-out-of-range");
  assert.equal(evidenceGapOf({ detail: "[EVIDENCE GAP] diff was truncated" }), "EVIDENCE GAP");
  assert.equal(evidenceGapOf({ detail: "AC-1 [PASS]: verified" }), null);
  assert.equal(evidenceGapOf({ detail: "mentions [UNVERIFIED] later" }), null);
  assert.equal(evidenceGapOf({}), null);
});
