#!/usr/bin/env -S deno run
/**
 * Paired live latency and field-fidelity benchmark for FlowWork's invoice models.
 *
 * Sends only a deterministic, fictitious invoice to Cloudflare Workers AI.
 * It does not call Supabase, create workflow records, approve tasks, or deploy code.
 */
const BASE_URL = "https://api.cloudflare.com/client/v4";
const MODELS = [
  { id: "@cf/cloudflare/clairic", alias: "clairic", label: "Full Clairic", strictFinancialConfidence: false },
  { id: "@cf/cloudflare/clairic-flash", alias: "clairic-flash", label: "Clairic Flash", strictFinancialConfidence: true },
] as const;
const ROUNDS = 3;
const TIMEOUT_MS = 60_000;

const EXPECTED = {
  invoiceNumber: "SYNTH-INV-0001",
  date: "2026-11-01",
  vendor: "Synthetic Supply Co",
  description: "Office stationery",
  quantity: 4,
  unitRate: 250,
  currency: "INR",
  subtotal: 1000,
  gstAmount: 180,
  amount: 1180,
} as const;
type ExpectedField = keyof typeof EXPECTED;
const FIELDS = {
  invoiceNumber: { type: "text", instructions: "Exact invoice number printed in the source. Null if absent." },
  date: { type: "date", source_only: true, instructions: "Explicit invoice issue date, never a due date." },
  vendor: { type: "text", instructions: "Primary seller or supplier name, not the billed-to customer." },
  description: { type: "text", instructions: "Main goods or services description." },
  quantity: { type: "number", source_only: true, decimals: 6, instructions: "Printed quantity; do not calculate." },
  unitRate: { type: "number", source_only: true, decimals: 6, instructions: "Printed unit rate; do not calculate." },
  currency: { type: "text", instructions: "Explicit currency as an ISO 4217 code." },
  subtotal: { type: "number", source_only: true, decimals: 2, instructions: "Printed subtotal; do not calculate." },
  gstAmount: { type: "number", source_only: true, decimals: 2, instructions: "Printed total GST/tax amount; do not calculate." },
  amount: { type: "number", source_only: true, decimals: 2, instructions: "Printed Grand Total, not balance due; do not calculate." },
} as const;
const CRITICAL_FINANCIAL_FIELDS = ["quantity", "unitRate", "subtotal", "gstAmount", "amount"] as const;

type ModelDefinition = typeof MODELS[number];
type ModelAttempt = {
  model: string;
  round: number;
  durationMs: number | null;
  matchedFields: number;
  matchedCriticalFields: number;
  strictConfidencePassed: boolean;
  truncated: boolean;
  passes: number | null;
  acceptable: boolean;
  error?: string;
};

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error("Required environment variable is missing: " + name);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readAnswer(
  answers: Record<string, unknown>,
  field: ExpectedField,
  model: ModelDefinition,
): string | number | null {
  const answer = answers[field];
  if (!isRecord(answer) || answer.valid === false || answer.complete === false) return null;
  const pNull = answer.p_null;
  const isCriticalFinancialField = CRITICAL_FINANCIAL_FIELDS.some((critical) => critical === field);
  if (model.strictFinancialConfidence && isCriticalFinancialField) {
    if (typeof pNull !== "number" || !Number.isFinite(pNull) || pNull >= 0.2) return null;
  } else if (typeof pNull === "number" && (!Number.isFinite(pNull) || pNull >= 0.5)) {
    return null;
  }
  const value = answer.value;
  if (value === null || value === undefined) return null;
  if (typeof EXPECTED[field] === "number") {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function valuesMatch(field: ExpectedField, actual: string | number | null): boolean {
  const expected = EXPECTED[field];
  if (actual === null) return false;
  if (typeof expected === "number") {
    return typeof actual === "number" && Math.abs(actual - expected) <= 0.01;
  }
  const left = String(actual).trim().replace(/\s+/g, " ");
  const right = expected.trim().replace(/\s+/g, " ");
  if (field === "vendor" || field === "description") {
    return left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US");
  }
  if (field === "currency") return left.toUpperCase() === right.toUpperCase();
  return left === right;
}

function buildState(): string {
  return [
    "Read only values explicitly printed in the fictitious invoice source.",
    "Do not infer missing values or calculate one field from another.",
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
    "Reference: routine monthly office-stationery replenishment.",
    "The items belong to one ordinary purchase and one billing cycle.",
    "The invoice has one line item and no separate commercial schedules.",
    "Source record: " + "standard office stationery purchase. ".repeat(12),
    "--- END INVOICE SOURCE ---",
  ].join("\n");
}

async function runAttempt(
  accountId: string,
  apiKey: string,
  model: ModelDefinition,
  round: number,
  state: string,
): Promise<ModelAttempt> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const startedAt = performance.now();
  try {
    const response = await fetch(
      BASE_URL + "/accounts/" + accountId + "/ai/run/" + model.id,
      {
        method: "POST",
        headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
        body: JSON.stringify({ model: model.alias, state, fields: FIELDS }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      return {
        model: model.label, round, durationMs: Math.round(performance.now() - startedAt),
        matchedFields: 0, matchedCriticalFields: 0, strictConfidencePassed: false,
        truncated: false, passes: null, acceptable: false,
        error: "HTTP " + response.status,
      };
    }
    const envelope: unknown = await response.json();
    if (!isRecord(envelope)) {
      return {
        model: model.label, round, durationMs: Math.round(performance.now() - startedAt),
        matchedFields: 0, matchedCriticalFields: 0, strictConfidencePassed: false,
        truncated: false, passes: null, acceptable: false, error: "Invalid response envelope",
      };
    }
    const resultValue = envelope.result;
    if (!isRecord(resultValue)) {
      return {
        model: model.label, round, durationMs: Math.round(performance.now() - startedAt),
        matchedFields: 0, matchedCriticalFields: 0, strictConfidencePassed: false,
        truncated: false, passes: null, acceptable: false, error: "Invalid response envelope",
      };
    }
    const answersValue = resultValue.answers;
    if (!isRecord(answersValue)) {
      return {
        model: model.label, round, durationMs: Math.round(performance.now() - startedAt),
        matchedFields: 0, matchedCriticalFields: 0, strictConfidencePassed: false,
        truncated: false, passes: null, acceptable: false, error: "Invalid response envelope",
      };
    }
    const result = resultValue;
    const answers: Record<string, unknown> = answersValue;
    const actual = Object.fromEntries(
      (Object.keys(EXPECTED) as ExpectedField[]).map((field) => [
        field,
        readAnswer(answers, field, model),
      ]),
    ) as Record<ExpectedField, string | number | null>;
    const matchedFields = (Object.keys(EXPECTED) as ExpectedField[])
      .filter((field) => valuesMatch(field, actual[field])).length;
    const matchedCriticalFields = CRITICAL_FINANCIAL_FIELDS
      .filter((field) => valuesMatch(field, actual[field])).length;
    const strictConfidencePassed = !model.strictFinancialConfidence ||
      CRITICAL_FINANCIAL_FIELDS.every((field) => {
        const answer = answers[field];
        return isRecord(answer) &&
          typeof answer.p_null === "number" &&
          Number.isFinite(answer.p_null) &&
          answer.p_null < 0.2;
      });
    const truncated = result.truncated === true;
    const passes = isRecord(result.usage) && typeof result.usage.passes === "number"
      ? result.usage.passes
      : null;
    const acceptable = !truncated && strictConfidencePassed &&
      matchedCriticalFields === CRITICAL_FINANCIAL_FIELDS.length &&
      matchedFields >= (model.strictFinancialConfidence ? 8 : 10);
    return {
      model: model.label,
      round,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      matchedFields,
      matchedCriticalFields,
      strictConfidencePassed,
      truncated,
      passes,
      acceptable,
    };
  } catch (error) {
    return {
      model: model.label, round, durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      matchedFields: 0, matchedCriticalFields: 0, strictConfidencePassed: false,
      truncated: false, passes: null, acceptable: false,
      error: error instanceof Error && error.name === "AbortError" ? "Timed out" : "Network error",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}

async function main(): Promise<void> {
  const apiKey = requiredEnv("CLOUDFLARE_API_TOKEN");
  const accountId = requiredEnv("CLOUDFLARE_ACCOUNT_ID");
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.");
  }

  const state = buildState();
  if (state.length < 250 || state.length > 5_000) {
    throw new Error("Synthetic source text is outside the simple-invoice routing range.");
  }

  const attempts: ModelAttempt[] = [];
  // Interleave the model calls to reduce the effect of provider load drift.
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const model of MODELS) {
      attempts.push(await runAttempt(accountId, apiKey, model, round, state));
    }
  }

  console.log("FlowWork invoice model-routing live benchmark");
  console.log("Dataset: deterministic synthetic one-line INR invoice; no customer or supplier data");
  console.log("Rounds per model: " + ROUNDS);
  console.log("Acceptance: Clairic 10/10 fields; Flash 8/10 fields plus all 5 financial values with p_null < 0.2");
  console.log("");
  for (const attempt of attempts) {
    console.log(
      (attempt.acceptable ? "PASS " : "FAIL ") +
      attempt.model + " round " + attempt.round +
      " | " + (attempt.durationMs === null ? "no timing" : attempt.durationMs + " ms") +
      " | fields " + attempt.matchedFields + "/10" +
      " | critical financial " + attempt.matchedCriticalFields + "/5" +
      " | strict confidence " + (attempt.strictConfidencePassed ? "pass" : "fail") +
      " | truncated " + String(attempt.truncated) +
      " | passes " + (attempt.passes === null ? "not reported" : String(attempt.passes)) +
      (attempt.error ? " | " + attempt.error : ""),
    );
  }

  const summaries = MODELS.map((model) => {
    const modelAttempts = attempts.filter((attempt) => attempt.model === model.label);
    const timings = modelAttempts.flatMap((attempt) =>
      attempt.durationMs === null || attempt.error ? [] : [attempt.durationMs]
    );
    return {
      model,
      timingMedianMs: median(timings),
      acceptableRounds: modelAttempts.filter((attempt) => attempt.acceptable).length,
      totalRounds: modelAttempts.length,
    };
  });
  console.log("");
  for (const summary of summaries) {
    console.log(
      summary.model.label + " median: " +
      (summary.timingMedianMs === null ? "unavailable" : summary.timingMedianMs + " ms") +
      " | accepted rounds: " + summary.acceptableRounds + "/" + summary.totalRounds,
    );
  }
  const clairic = summaries.find((summary) => summary.model.label === "Full Clairic");
  const flash = summaries.find((summary) => summary.model.label === "Clairic Flash");
  if (clairic?.timingMedianMs !== null && clairic?.timingMedianMs !== undefined &&
      flash?.timingMedianMs !== null && flash?.timingMedianMs !== undefined &&
      flash.timingMedianMs > 0) {
    console.log("Median latency ratio (Full Clairic / Flash): " +
      (clairic.timingMedianMs / flash.timingMedianMs).toFixed(2) + "x");
  }

  const allAccepted = summaries.every((summary) =>
    summary.acceptableRounds === ROUNDS && summary.timingMedianMs !== null
  );
  if (!allAccepted) {
    throw new Error("At least one model did not meet its synthetic field-confidence acceptance threshold.");
  }
  console.log("");
  console.log("PASS both models met the synthetic benchmark thresholds.");
  console.log("This benchmark does not establish general invoice accuracy; validate against independently human-verified invoices.");
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown invoice model benchmark failure.";
  console.error("FAIL " + message);
  Deno.exit(1);
}
