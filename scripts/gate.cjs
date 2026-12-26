// Merge gate: adjudicate the lens reviews on the head commit.
//
// Extracted from action.yml's inline `script:` block. The logic lives here so it
// can be read, diffed and unit-tested as code rather than as a YAML string; the
// action calls it in two lines.
//
// The evals import this module directly, which keeps the property the old
// string-lifting harness existed to protect — there is no second copy of this
// logic to drift — and improves on it: an import cannot silently target the
// wrong step name. What an import CANNOT catch is action.yml ceasing to call
// this module at all, so a contract test asserts the step still requires it.
//
// `core`, `github` and `context` are the actions/github-script globals, passed
// in rather than reached for, so a test supplies stubs with no ceremony. `env`
// is passed for the same reason: the module never touches process.env.

const { buildReport, renderReport, parseReview } = require(__dirname + "/findings-report.cjs");
const { headSha: resolveHeadSha } = require(__dirname + "/head-sha.cjs");
const { combinedVerdict } = require(__dirname + "/reviewer-failure.cjs");
const { readLedgerDir, lensKeysFor, fallbackLabel } = require(__dirname + "/attempt-ledger.cjs");
const { gateIndependence, gapMessage, notIndependent } = require(__dirname + "/model-family.cjs");

async function run({ core, github, context, env }) {
  // Validated here, not assumed. action.yml always sets both, but a module that
  // crashes on a TypeError when it does not is a module whose failure mode is a
  // stack trace in a log nobody reads to the end — and the gate FAILS CLOSED, so
  // that trace is what stands between a PR and a merge.
  const prNumber = Number(env.PR_NUMBER);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    core.setFailed(`PR_NUMBER must be a positive integer (got ${JSON.stringify(env.PR_NUMBER)})`);
    return;
  }
  const headSha = await resolveHeadSha({ github, context, env });
  const EXPECTED = (env.EXPECTED || "").split("|").filter(Boolean);
  if (EXPECTED.length === 0) {
    // No expected lenses means every lens "reported" vacuously — a gate that
    // passes because it was asked to check nothing.
    core.setFailed("EXPECTED is empty — the gate would pass without checking any lens.");
    return;
  }

  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    pull_number: prNumber,
    per_page: 100,
  });

  const isBot = (r) =>
    r.user && (r.user.login === "github-actions[bot]" || r.user.login === "github-actions");
  // Match the EXACT "## <Lens>" header line (an empty/"null" body matches
  // nothing). Exact, not a prefix: a bare startsWith would mis-attribute a
  // review whose lens name is a prefix of another's (e.g. "Security Review" vs
  // "Security Review Plus") — same fix as the post step's `ownsReview`.
  const lensOf = (r) => {
    const first = (r.body || "").trim().split("\n")[0].trim();
    return EXPECTED.find((l) => first === `## ${l}`) || null;
  };
  const onHead = reviews.filter((r) => r.commit_id === headSha && isBot(r) && EXPECTED.includes(lensOf(r)));

  // Keep only the LATEST review per lens, so a stale CHANGES_REQUESTED (or an
  // earlier empty body) from a prior attempt on the same SHA can't block a re-run.
  const latestByLens = new Map();
  for (const r of onHead) {
    const lens = lensOf(r);
    const prev = latestByLens.get(lens);
    if (!prev || new Date(r.submitted_at) > new Date(prev.submitted_at)) latestByLens.set(lens, r);
  }
  const missing = EXPECTED.filter((l) => !latestByLens.has(l));
  // A lens blocks when it requested changes, OR when it posted a plain COMMENT
  // that still carries a MUST FIX. Only advisory_only (#203) posts the latter:
  // without this, report-only lenses would turn every BLOCK into a green gate.
  // A COMMENT body that cannot be parsed but shows a MUST FIX item line blocks
  // too, so a rendering change fails closed. Dismissing a CHANGES_REQUESTED
  // review is still a human override, as before. GitHub cannot dismiss a
  // COMMENTED review, so an advisory MUST FIX has no such override under a
  // gate: fix the finding, or run the pilot without mode=gate.
  const commentHasMustFix = (r) => {
    if (r.state !== "COMMENTED") return false;
    const body = r.body || "";
    try { return parseReview(body).some((f) => f.severity === "MUST FIX"); }
    catch { return /^- \[MUST FIX\] /m.test(body); }
  };
  const blocks = (r) => r.state === "CHANGES_REQUESTED" || commentHasMustFix(r);
  const blocked = [...latestByLens.values()].filter(blocks);

  // Model-family independence (#218): which family produced each latest
  // review, against the author. FAMILY_POLICY and AUTHOR come from the
  // author step (workflow inputs plus the PR's provenance, additive only).
  let independence;
  try { independence = gateIndependence({ policy: env.FAMILY_POLICY, author: env.AUTHOR, expected: EXPECTED, reviews: latestByLens }); }
  catch (e) { core.setFailed(e.message); return; }

  // Ledger files the lens jobs of this run uploaded (#213), for this head
  // only. Display only: they name why a lens failed or fell back and what each
  // attempt cost, but never change a verdict or the setFailed calls below.
  // Each artifact is bound to its expected lens by key; see readLedgerDir.
  let ledger = [];
  try { ledger = env.LEDGER_DIR ? readLedgerDir(env.LEDGER_DIR, { headSha, lenses: lensKeysFor(EXPECTED) }) : []; }
  catch (e) { core.warning(`Attempt ledgers could not be read: ${e.message}`); }
  const fallbackFor = (lens) => fallbackLabel(ledger.filter((a) => a.lensName === lens));

  core.info(`Lenses on ${headSha.slice(0, 12)}: ${latestByLens.size} / ${EXPECTED.length} (requesting changes: ${blocked.length})`);
  for (const [lens, r] of latestByLens) {
    const fb = fallbackFor(lens);
    core.info(`  ${r.state.padEnd(18)} ## ${lens}${fb ? ` (${fb})` : ""}`);
  }
  if (missing.length) core.info(`  MISSING: ${missing.join(", ")}`);

  // Display the exact reviews selected above. The summary cannot adjudicate or
  // change their GitHub state, even when a body is unreadable or dismissed.
  try {
    const lastFailure = (name) => ledger.filter((a) => a.lensName === name && a.outcome !== "ok").at(-1)?.outcome;
    const entries = EXPECTED.map((name) => {
      const review = latestByLens.get(name);
      // The lens job failed before posting. Its ledger says why when it
      // uploaded one; otherwise the Tooling lane says "unknown". The gate
      // still fails below (#216).
      if (!review) return { name, verdict: "FAILED", state: "MISSING", failure: { class: lastFailure(name) || "unknown" }, findings: [] };
      let findings = [], note = "";
      try { findings = parseReview(review.body || ""); }
      catch (e) { note = `Findings display unavailable: ${e.message}. Read the original review.`; }
      return { name, verdict: blocks(review) ? "BLOCK" : "PASS", state: review.state, note, findings };
    });
    // Display verdict only: a missing lens alone reads INCOMPLETE, not BLOCK.
    // The authoritative decision is the setFailed calls below, unchanged.
    const report = buildReport(entries, { verdict: combinedVerdict(entries), context: `PR #${prNumber}, head ${headSha}`, ledger, independence });
    await core.summary.addRaw(renderReport(report)).write();
  } catch (e) {
    core.warning(`Combined findings report could not be written: ${e.message}`);
  }

  if (missing.length > 0) {
    core.setFailed(
      `Missing well-formed review from: ${missing.join(", ")}. ` +
      `These lenses returned empty/malformed output — re-run their jobs to retry.`,
    );
    return;
  }
  if (blocked.length > 0) {
    const names = blocked.map((r) => (r.body || "").trim().split("\n")[0].replace(/^##\s*/, "")).join(", ");
    core.setFailed(`${blocked.length} lens(es) requested changes or reported MUST FIX (${names}) — resolve MUST FIX findings before merge`);
    return;
  }
  // Backstop under require: a completed review not shown independent (a lens
  // job run with another policy, or a review with no marker) fails the gate.
  const dependent = notIndependent(independence);
  if (dependent.length) {
    core.setFailed(`family_policy require: ${dependent.map((l) => `${l.lens} (${l.status === "same_family" ? "same family as the author" : "unverified"})`).join(", ")} — not reviewed independently of the author (${independence.coverage.lanes.length} lens(es) checked).`);
    return;
  }
  // A coverage gap is reported, never enforced: require is enforced per lens,
  // where a lens with no independent model already failed closed.
  if (independence && independence.coverage.gap) core.warning(`${gapMessage(independence)} (reported, not enforced).`);
  core.info(`All ${EXPECTED.length} lenses completed with no blocking findings. Gate passes.`);
}

module.exports = { run };
