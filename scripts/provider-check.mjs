#!/usr/bin/env node
// One short, cancelled streaming call using the lens's output reservation.
//
// WHY. When the account is out of credit every lens job runs the agent, gets
// nothing back, and posts "agent produced no output ... Re-run this job to
// retry." That advice cannot work: a 402 is not transient, and eight jobs
// repeat it on every push while the Merge Gate fails closed as though the
// review had found defects.
//
// The provider key is ALREADY in scope for the lens job, so this adds no
// exposure — it runs in the same job, immediately before the agent, and turns a
// two-minute misleading failure into a two-second accurate one.
//
// It deliberately does NOT decide whether the review passed. It decides whether
// a review was possible at all, which is a different question and the one the
// gate has been answering wrongly.

import { readFileSync } from "node:fs";
import { validateModelsConfig, complianceFloorGap } from "./models-config.mjs";

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const limits = JSON.parse(readFileSync(new URL("./pi-openrouter-limits.json", import.meta.url), "utf8"));

// The pinned engine does not override maxTokens. pi-ai 1.7.0's
// api/simple-options.ts uses model.maxTokens, clamped down for prompt context
// with a margin of max(4096, 15% of estimated input). Reserve the ceiling after
// the fixed 4096-token margin: exact for the probe's near-zero input,
// conservative for large prompts, and
// unlike a one-token probe subject to the same output-credit reservation.
// Re-check the snapshot whenever the engine/SDK pin changes. No prices or
// account balances are stored or queried. Unknown IDs have no verified budget.
export function requestBudget(model) {
  if (!Object.hasOwn(limits.maxTokens, model)) return null;
  const cap = limits.maxTokens[model];
  const context = limits.contextWindow[model];
  return context > 0 ? Math.min(cap, Math.max(1, context - 4096)) : cap;
}

/** Classify a provider response. Fatal means: no retry, and no later lens, will fix it. */
export function classifyStatus(status, limitSource) {
  // Literal allowlist only; never interpolate provider-controlled metadata.
  // https://openrouter.ai/docs/api_reference/limits (verified 2026-10-01)
  if (status === 402) {
    if (limitSource === "openrouter_key_limit") return { fatal: true, reason: "the API key spending limit cannot cover this request (402) — raise the key limit or wait for its reset" };
    if (limitSource === "openrouter_credits") return { fatal: true, reason: "account credits or the per-request spending budget cannot cover this request (402) — add credits or reduce the request size" };
    if (limitSource === "openrouter_in_flight_budget") return { fatal: false, reason: "the in-flight spending budget is temporarily full (402) — wait for pending requests to settle before retrying" };
    return { fatal: true, reason: "provider credits or a spending limit cannot cover this request (402) — check the account balance and key limit" };
  }
  if (status === 401) return { fatal: true, reason: "the provider key is invalid or revoked (401)" };
  if (status === 403) return { fatal: true, reason: "the provider key is not permitted to use this model (403)" };
  if (status === 404) return { fatal: true, reason: "the model id is unavailable to this account (404) — ZDR or allowed-providers, see docs/model-selection.md §2" };
  return { fatal: false, reason: null };
}

function errorVerdict(status, payload) {
  return { ok: false, status, ...classifyStatus(status, payload?.error?.metadata?.limit_source), detail: "" };
}

export async function probe({ model, key, provider = "openrouter", modelsConfig = "", allowUnflooredModel = false, fetchImpl = fetch, timeoutMs = 20_000 }) {
  let routing;
  try {
    if (modelsConfig.trim()) {
      const config = validateModelsConfig(modelsConfig);
      if (!allowUnflooredModel && complianceFloorGap(config, model)) throw Error("missing routing floor");
      // Read the provider the lens actually runs. complianceFloorGap accepts an
      // entry under ANY provider key, but neither this probe nor the lens applies
      // one filed under a different provider — so that case fails closed here.
      const entries = Object.entries(config.providers || {}).filter(([, p]) => p?.modelOverrides?.[model]);
      const active = config.providers?.[provider]?.modelOverrides?.[model];
      if (!allowUnflooredModel && !active && entries.length) throw Error("routing filed under another provider");
      routing = active?.compat?.openRouterRouting;
    }
  } catch {
    return { ok: false, fatal: true, routing: true, reason: "provider routing configuration could not be verified" };
  }
  const maxTokens = requestBudget(model);
  if (!maxTokens) return { ok: false, fatal: false, reason: "the model has no verified output budget in the pinned SDK snapshot — affordability was not checked" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader;
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: controller.signal,
      // Ask for a tiny answer, disable reasoning, and cancel on the first answer
      // chunk. The reservation must be large; the generated answer need not be.
      body: JSON.stringify({ model, ...(routing ? { provider: routing } : {}), max_tokens: maxTokens, stream: true, reasoning: { enabled: false }, messages: [{ role: "user", content: "Reply exactly: ok" }] }),
    });
    if (!res.ok) {
      let payload;
      try { payload = JSON.parse(await res.text()); } catch { /* status alone is sufficient */ }
      return errorVerdict(res.status, payload);
    }
    // A streaming 200 can still carry a provider error. Wait for an actual
    // answer or a completed event, never mistake a keep-alive for success.
    reader = res.body?.getReader();
    if (!reader) return { ok: false, fatal: false, reason: "provider returned no stream — affordability was not confirmed" };
    const decoder = new TextDecoder();
    let pending = "";
    let received = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) return { ok: false, fatal: false, reason: "provider stream ended without an answer — affordability was not confirmed" };
      received += value.byteLength;
      if (received > 64 * 1024) return { ok: false, fatal: false, reason: "provider probe exceeded its response limit — affordability was not confirmed" };
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return { ok: false, fatal: false, reason: "provider stream completed without an answer — affordability was not confirmed" };
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        if (payload.error) return errorVerdict(Number.isInteger(payload.error.code) ? payload.error.code : 500, payload);
        if (payload.choices?.some((c) => c.finish_reason === "error")) return errorVerdict(500);
        if (payload.choices?.some((c) => c.delta?.content || c.finish_reason)) return { ok: true };
      }
    }
  } catch {
    // Fetch exceptions can contain URLs, headers or provider bodies. Do not
    // return their text, even when logging a non-fatal failure.
    return { ok: false, fatal: false, reason: "provider probe failed or timed out — affordability was not confirmed" };
  } finally {
    clearTimeout(timer);
    controller.abort();
    try { await reader?.cancel(); } catch { /* already aborted */ }
  }
}

/**
 * A probe result as an attempt of a fallback chain (#240): the reviewer-failure
 * class, and whether the agent should run. A fatal 402/401/403 would fail the
 * same way on every model, so it is quota/auth and stops the chain. A 404 is
 * this model being unavailable to the account (ZDR, allowed providers), which
 * another model may well not be: provider_error, and the chain moves on.
 * Anything else non-fatal lets the agent try, as before.
 */
export function probeClass(r, { strict = false } = {}) {
  if (r?.ok) return { class: "ok", run: true };
  // require_successful_probe: any non-success skips this model's agent run;
  // in a chain that is this attempt failing, so the next model is tried.
  if (!r?.fatal) return strict ? { class: "provider_error", run: false } : { class: "ok", run: true };
  if (r.status === 402) return { class: "quota", run: false };
  if (r.status === 401 || r.status === 403) return { class: "auth", run: false };
  // 404, and a fatal result with no status (this model's routing floor could
  // not be verified): this model cannot run, another may.
  return { class: "provider_error", run: false };
}

/**
 * What the CLI reports and exits with for a probe result. Strict mode
 * (`require_successful_probe: true`) stops the lens on ANY non-success, but only
 * a fatal result is an account condition a re-run cannot fix — a timeout, 5xx
 * or malformed stream may well pass next time, and saying otherwise sends the
 * operator after the wrong problem.
 */
export function probeOutcome(r, model, strict) {
  if (r.ok) return { exit: 0, message: `provider-check: ${model} reachable` };
  const why = `${r.reason || "non-fatal provider response"}${r.status ? ` (${r.status})` : ""}`;
  if (r.fatal) {
    return { exit: 3, message:
      `::error::Provider unavailable for "${model}": ${why}. ` +
      `No lens can run, so this is NOT a review result and re-running will not help. ` +
      `Fix the account condition, then re-run.` };
  }
  if (strict === "true") {
    return { exit: 3, message:
      `::error::Provider probe for "${model}" did not succeed: ${why}. ` +
      `require_successful_probe is true, so the lens stops here; this is NOT a review result. ` +
      `This may be transient — re-run the failed job.` };
  }
  // Transient: say so and let the agent try — it has its own retries.
  return { exit: 0, message: `provider-check: ${why} — continuing; the agent retries.` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const model = process.env.LENS_MODEL;
  // In a fallback-chain attempt the result is an output, not an exit code:
  // the "Validate lens output" step classifies the attempt and the chain
  // decides whether the next model runs. The step never fails the job.
  if (process.env.PROBE_CHAIN === "true") {
    const { appendFileSync, rmSync } = await import("node:fs");
    const out = (name, value) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`); };
    // This attempt's findings file, cleared before its agent can run: nothing
    // an earlier attempt (or step) wrote there is read as this attempt's
    // review. A path that cannot be cleared fails the step, and the chain.
    if (process.env.FINDINGS_PATH) {
      try { rmSync(process.env.FINDINGS_PATH, { force: true }); }
      catch (e) {
        console.log(`::error::provider-check: the findings file could not be cleared (${e.code || "error"}); the agent does not run.`);
        process.exit(1);
      }
    }
    // Strict, as outside a chain: a typo (True, yes, 1) must not quietly mean
    // non-strict. The step fails, so no attempt runs on a misread setting.
    const strictRaw = process.env.REQUIRE_SUCCESSFUL_PROBE || "false";
    if (!["true", "false"].includes(strictRaw)) {
      console.log("::error::provider-check: require_successful_probe must be true or false");
      process.exit(3);
    }
    const key = process.env.OPENROUTER_API_KEY;
    if (!key || !model) {
      console.log(`::error::provider-check: ${!key ? "OPENROUTER_API_KEY" : "LENS_MODEL"} is not set`);
      out("class", !key ? "auth" : "unknown"); out("run", "false");
      process.exit(0);
    }
    const strict = strictRaw === "true";
    const r = await probe({ model, key, provider: process.env.LENS_PROVIDER || "openrouter",
      modelsConfig: process.env.MODELS_CONFIG || "",
      allowUnflooredModel: process.env.ALLOW_UNFLOORED_MODEL === "true" });
    const c = probeClass(r, { strict });
    if (r.ok) console.log(`provider-check: ${model} reachable`);
    else if (c.run) console.log(`provider-check: ${r.reason || "non-fatal provider response"}${r.status ? ` (${r.status})` : ""} — continuing; the agent tries.`);
    else if (c.class === "provider_error") console.log(`::warning::Provider unavailable for "${model}": ${r.reason}. Trying the next model in the chain, if any.`);
    else console.log(`::error::Provider unavailable for "${model}": ${r.reason}. No model can run, so the chain stops; this is NOT a review result.`);
    out("class", c.class); out("run", c.run ? "true" : "false");
    out("status", Number.isInteger(r.status) ? String(r.status) : "");
    // A routing floor that could not be verified is a configuration error:
    // the post step must not advise a re-run for it.
    out("kind", r.routing ? "routing" : "");
    process.exit(0);
  }
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) { console.error("provider-check: OPENROUTER_API_KEY is not set"); process.exit(1); }
  if (!model) { console.error("provider-check: LENS_MODEL is not set"); process.exit(1); }
  const strict = process.env.REQUIRE_SUCCESSFUL_PROBE || "false";
  if (!["true", "false"].includes(strict)) {
    console.error("provider-check: require_successful_probe must be true or false");
    process.exit(3);
  }
  const r = await probe({ model, key, provider: process.env.LENS_PROVIDER || "openrouter",
    modelsConfig: process.env.MODELS_CONFIG || "",
    allowUnflooredModel: process.env.ALLOW_UNFLOORED_MODEL === "true" });
  const { exit, message } = probeOutcome(r, model, strict);
  (exit ? console.error : console.log)(message);
  if (exit) process.exit(exit);
}
