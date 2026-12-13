#!/usr/bin/env -S deno run
/**
 * Live Cloudflare Clairic invoice extraction smoke test.
 * Sends only a synthetic invoice; it does not call Supabase or touch workflow records.
 */
const BASE_URL = "https://api.cloudflare.com/client/v4";
const MODEL_ID = "@cf/cloudflare/clairic";
const EXPECTED = {
  invoiceNumber: "SYNTH-INV-0001",
  date: "2026-11-01",
  vendor: "Synthetic Supply Co",
  description: "Office stationery",
  currency: "INR",
  quantity: 4,
  unitRate: 250,
  subtotal: 1000,
  gstAmount: 180,
  amount: 1180,
} as const;

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error("Required environment variable is missing: " + name);
  return value;
}
function answerValue(answers: Record<string, unknown>, field: string): string | number | null {
  const answer = answers[field];
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const record = answer as Record<string, unknown>;
  if (typeof record.p_null === "number" && record.p_null >= 0.5) return null;
  const value = record.value;
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? value : null;
}

async function main() {
  const apiKey = requiredEnv("CLOUDFLARE_API_TOKEN");
  const accountId = requiredEnv("CLOUDFLARE_ACCOUNT_ID");
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.");
  }

  const state = [
    "Read only values explicitly printed in the synthetic invoice source.",
    "--- BEGIN INVOICE SOURCE ---",
    "INVOICE",
    "Invoice Number: " + EXPECTED.invoiceNumber,
    "Invoice Date: " + EXPECTED.date,
    "Vendor: " + EXPECTED.vendor,
    "Description: " + EXPECTED.description,
    "Quantity: 4",
    "Unit Rate: 250.00",
    "Currency: INR",
    "Subtotal: 1000.00",
    "Tax Amount (GST): 180.00",
    "Grand Total: 1180.00",
    "--- END INVOICE SOURCE ---",
  ].join("\n");

  const fields = {
    invoiceNumber: { type: "text", instructions: "Exact invoice number printed in the source." },
    date: { type: "date", source_only: true, instructions: "Explicit invoice issue date, never a due date." },
    vendor: { type: "text", instructions: "Primary seller or supplier name, not the billed-to customer." },
    description: { type: "text", instructions: "Main goods or services description." },
    quantity: { type: "number", source_only: true, decimals: 6, instructions: "Printed quantity; do not calculate." },
    unitRate: { type: "number", source_only: true, decimals: 6, instructions: "Printed unit rate; do not calculate." },
    currency: { type: "text", instructions: "Explicit currency as an ISO 4217 code." },
    subtotal: { type: "number", source_only: true, decimals: 2, instructions: "Printed subtotal; do not calculate." },
    gstAmount: { type: "number", source_only: true, decimals: 2, instructions: "Printed total GST/tax amount; do not calculate." },
    amount: { type: "number", source_only: true, decimals: 2, instructions: "Printed Grand Total, not balance due; do not calculate." },
  };

  const startedAt = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  let response: Response;
  try {
    response = await fetch(
      BASE_URL + "/accounts/" + accountId + "/ai/run/" + MODEL_ID,
      {
        method: "POST",
        headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
        body: JSON.stringify({ model: "clairic", state, fields }),
        signal: controller.signal,
      },
    );
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw new Error("Clairic returned HTTP " + response.status + ". Check Workers AI access and model availability.");
  }

  const envelope: unknown = await response.json();
  if (!envelope || typeof envelope !== "object" || !("result" in envelope)) {
    throw new Error("Clairic returned an invalid response envelope.");
  }
  const result = (envelope as { result: unknown }).result;
  if (!result || typeof result !== "object" || !("answers" in result) || ("truncated" in result && result.truncated === true)) {
    throw new Error("Clairic returned incomplete extraction results.");
  }
  const answers = (result as { answers: Record<string, unknown> }).answers;
  const actual = Object.fromEntries(Object.keys(EXPECTED).map((key) => [key, answerValue(answers, key)])) as Record<keyof typeof EXPECTED, string | number | null>;

  const checks = [
    ["Invoice number", actual.invoiceNumber === EXPECTED.invoiceNumber],
    ["Issue date", actual.date === EXPECTED.date],
    ["Vendor", actual.vendor === EXPECTED.vendor],
    ["Description", actual.description === EXPECTED.description],
    ["Currency", actual.currency === EXPECTED.currency],
    ["Quantity", actual.quantity === EXPECTED.quantity],
    ["Unit rate", actual.unitRate === EXPECTED.unitRate],
    ["Subtotal", actual.subtotal === EXPECTED.subtotal],
    ["Tax amount", actual.gstAmount === EXPECTED.gstAmount],
    ["Grand total", actual.amount === EXPECTED.amount],
  ] as const;

  const usage = "usage" in result && result.usage && typeof result.usage === "object"
    ? result.usage as Record<string, unknown>
    : {};
  console.log("Cloudflare Clairic synthetic invoice smoke test");
  console.log("Model: " + MODEL_ID);
  console.log("Latency: " + Math.round(performance.now() - startedAt) + " ms");
  console.log("Inference passes: " + (typeof usage.passes === "number" ? usage.passes : "not reported"));
  console.log("Field matches: " + checks.filter(([, passed]) => passed).length + "/" + checks.length);
  for (const [label, passed] of checks) console.log((passed ? "PASS " : "FAIL ") + label);

  if (checks.some(([, passed]) => !passed)) {
    throw new Error("Clairic synthetic invoice extraction did not meet the exact-field acceptance checks.");
  }
  console.log("PASS Clairic extracted all ten printed synthetic invoice fields.");
  console.log("This test used only synthetic data and did not call Supabase or alter any workflow.");
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown Clairic invoice smoke-test failure.";
  console.error("FAIL " + message);
  Deno.exit(1);
}
