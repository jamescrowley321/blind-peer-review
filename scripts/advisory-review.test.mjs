import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { runParseStep, runGateStep, botReview, HEAD_SHA } from "../evals/lib/harness.mjs";
const { parseReview } = createRequire(import.meta.url)("./findings-report.cjs");

const response = JSON.stringify({ lens: "Security Review", summary: "A real defect.", findings: [{
  severity: "MUST FIX", location: "src/app.js:2", detail: "Unscoped lookup.", recommendation: "Check the tenant.",
}] });

for (const advisoryOnly of [undefined, "false"]) {
  test(`default enforcement remains blocking (${advisoryOnly})`, async () => {
    const result = await runParseStep({ lensName: "Security Review", agentResponse: response, advisoryOnly });
    assert.equal(result.failed, null);
    assert.equal(result.event, "REQUEST_CHANGES");
    assert.equal(result.comments.length, 1);
  });
}

test("advisory retains MUST FIX findings but creates no blocking review or inline threads", async () => {
  const result = await runParseStep({ lensName: "Security Review", agentResponse: response, advisoryOnly: "true" });
  assert.equal(result.failed, null);
  assert.equal(result.event, "COMMENT");
  assert.deepEqual(result.comments, []);
  assert.match(result.body, /MUST FIX/);
  assert.match(result.body, /Unscoped lookup/);
  assert.match(result.body, /Check the tenant/);
  assert.match(result.body, /Advisory only/);
});

for (const advisoryOnly of ["yes", "1", "", "tru"]) {
  test(`invalid advisory configuration cannot silently post enforcement (${advisoryOnly})`, async () => {
    const result = await runParseStep({ lensName: "Security Review", agentResponse: response, advisoryOnly });
    assert.match(result.failed, /advisory_only/);
    assert.equal(result.posted, false);
  });
}

test("advisory does not turn malformed findings into a clean review", async () => {
  const result = await runParseStep({ lensName: "Security Review", agentResponse: "not JSON", advisoryOnly: "true" });
  assert.ok(result.failed);
  assert.equal(result.posted, false);
});

test("advisory cannot dismiss an earlier enforcing review", async () => {
  const review = botReview({ lens: "Security Review", state: "CHANGES_REQUESTED", commit_id: HEAD_SHA });
  const result = await runParseStep({ lensName: "Security Review", agentResponse: response,
    advisoryOnly: "true", dismissSuperseded: "true", reviews: [review] });
  assert.equal(result.failed, null);
  assert.deepEqual(result.github.dismissed, []);
});

// The gate must fail closed on advisory reviews (#203): advisory_only changes
// how a lens posts, never whether a configured merge gate blocks.
const posted = async (agentResponse) => {
  const result = await runParseStep({ lensName: "Security Review", agentResponse, advisoryOnly: "true" });
  assert.equal(result.failed, null);
  return result.github.created.at(-1);
};

test("a merge gate still blocks on an advisory MUST FIX", async () => {
  const review = await posted(response);
  assert.equal(review.state, "COMMENTED");
  const gate = await runGateStep({ expected: ["Security Review"], reviews: [review] });
  assert.equal(gate.passed, false, "advisory_only turned a BLOCK into a passing gate");
  assert.match(gate.failed, /MUST FIX/);
});

test("an advisory review with no MUST FIX passes the gate", async () => {
  const review = await posted(JSON.stringify({ lens: "Security Review", summary: "Minor.", findings: [{
    severity: "SHOULD FIX", location: "src/app.js:2", detail: "Naming.", recommendation: "Rename.",
  }] }));
  const gate = await runGateStep({ expected: ["Security Review"], reviews: [review] });
  assert.equal(gate.passed, true, gate.failed);
});

test("the advisory note does not break the canonical findings parser", async () => {
  const review = await posted(response);
  assert.match(review.body, /Advisory only/);
  assert.deepEqual(parseReview(review.body).map((f) => f.severity), ["MUST FIX"]);
});

test("an unparseable COMMENT body that shows a MUST FIX item fails the gate closed", async () => {
  const review = botReview({ lens: "Security Review", body: "## Security Review\n\n<!-- blind-peer-review:rendered-v1 -->\n\n- [MUST FIX] <code>x</code> — y\nstray line" });
  const gate = await runGateStep({ expected: ["Security Review"], reviews: [review] });
  assert.equal(gate.passed, false);
});

test("dismissing an enforcing review is still a human override", async () => {
  const enforcing = await runParseStep({ lensName: "Security Review", agentResponse: response });
  const review = { ...enforcing.github.created.at(-1), state: "DISMISSED" };
  const gate = await runGateStep({ expected: ["Security Review"], reviews: [review] });
  assert.equal(gate.passed, true, gate.failed);
});
