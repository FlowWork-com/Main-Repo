export type InvoiceProxyEnvironment = Readonly<Record<string, string | undefined>>;

type ExtractInput = {
  readonly text: string;
  readonly images: readonly string[];
  readonly instructions: string;
};

const PROVIDER = "cloudflare-workers-ai";
const BASE_URL = "https://api.cloudflare.com/client/v4";
const LEGACY_MODEL_ID = "@cf/meta/llama-4-scout-17b-16e-instruct";
const CLAIRIC_MODEL_ID = "@cf/cloudflare/clairic";
const CLAIRIC_FLASH_MODEL_ID = "@cf/cloudflare/clairic-flash";
const CLAIRIC_FALLBACK_STATUSES = new Set([400, 404, 410, 500, 502, 503]);
const CLAIRIC_FIELDS = {
  invoiceNumber: {
    type: "text",
    instructions: "Exact invoice number or invoice ID printed on the document. Null if absent. Do not substitute a PO, reference, phone, or account number.",
  },
  date: {
    type: "date",
    source_only: true,
    instructions: "Invoice issue date explicitly printed as invoice date, date, or issued date. Never calculate from terms or use the due date.",
  },
  vendor: {
    type: "text",
    instructions: "Primary seller or supplier business name. Do not return the billed-to customer, address, phone, or unrelated logo text.",
  },
  description: {
    type: "text",
    instructions: "Main goods or services description from the invoice line items. Do not return totals, tax, terms, or party addresses. Null if no clear description.",
  },
  quantity: {
    type: "number",
    source_only: true,
    decimals: 6,
    instructions: "Quantity or Qty explicitly printed beside the matching invoice line item. Never derive it from an amount or rate.",
  },
  unitRate: {
    type: "number",
    source_only: true,
    decimals: 6,
    instructions: "Unit Rate, Unit Price, or Rate explicitly printed for the matching invoice line item. Never calculate it from totals.",
  },
  billedTo: {
    type: "text",
    instructions: "Customer or recipient block explicitly labelled Bill To, Billed To, Invoice To, or Customer. Do not return the seller.",
  },
  dueDate: {
    type: "date",
    source_only: true,
    instructions: "Payment due date explicitly printed on the invoice. Never calculate it from net terms or use the issue date.",
  },
  amount: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "Explicitly printed Total, Grand Total, or Invoice Total for the whole invoice. Do not use Balance Due, subtotal, a line amount, or a calculated total.",
  },
  currency: {
    type: "text",
    instructions: "Explicit invoice currency as an ISO 4217 code. Convert a clearly printed currency symbol to its unambiguous ISO code. Null if not clear; do not assume a currency.",
  },
  subtotal: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "Subtotal or taxable subtotal explicitly printed on the invoice. Do not calculate it.",
  },
  gstAmount: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "Total tax, GST, VAT, or sales tax amount explicitly printed on the invoice. Do not calculate it or return a tax rate.",
  },
  visualQuantity: {
    type: "number",
    source_only: true,
    decimals: 6,
    instructions: "VISUAL-ONLY: read the printed quantity from the rendered invoice page image pixels. Ignore the selectable text in state. Return null if no image clearly shows this value; never derive it.",
  },
  visualUnitRate: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "VISUAL-ONLY: read the printed unit rate from the rendered invoice page image pixels. Ignore the selectable text in state. Return null if no image clearly shows this value; never derive it.",
  },
  visualAmount: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "VISUAL-ONLY: read the printed Grand Total or Invoice Total from the rendered invoice page image pixels. Ignore the selectable text in state, including any hidden or conflicting PDF text. Do not use Balance Due or calculate a total. Return null if the visible page does not clearly show the total.",
  },
  visualSubtotal: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "VISUAL-ONLY: read the printed Subtotal or Taxable Value from the rendered invoice page image pixels. Ignore the selectable text in state. Never calculate it; return null if unreadable.",
  },
  visualGstAmount: {
    type: "number",
    source_only: true,
    decimals: 2,
    instructions: "VISUAL-ONLY: read the printed total tax amount from the rendered invoice page image pixels. Preserve the printed generic tax label; do not infer that it is GST. Ignore the selectable text in state and never calculate the amount.",
  },
  status: {
    type: "enum",
    enum: ["pending", "approved", "paid"],
    instructions: "Explicit payment status only. Map unpaid, open, or outstanding to pending; paid or settled to paid; approved to approved. Null if no payment status is printed. Never infer status from due dates or balance.",
  },
};
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_CHARS = 50_000;
const MAX_IMAGE_CHARS = 2_500_000;
const MAX_RESPONSE_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 55_000;
const CRITICAL_FINANCIAL_FIELDS = ["quantity", "unitRate", "amount", "subtotal", "gstAmount"] as const;
type CriticalFinancialField = typeof CRITICAL_FINANCIAL_FIELDS[number];

type ProviderFailureClass =
  | "daily_quota_exhausted"
  | "transient_capacity"
  | "rate_limit_unclassified"
  | "authentication_or_permission"
  | "provider_error";

type SafeProviderFailure = {
  readonly providerCode?: number;
  readonly providerFailureClass: ProviderFailureClass;
  readonly retryable: boolean;
};

type ProviderCallRole =
  | "primary"
  | "financial_recovery"
  | "visual_recovery"
  | "visual_amount_retry"
  | "llama_fallback"
  | "financial_fallback";

type ProviderCallResult = {
  readonly response: Response;
  readonly providerCode: number | null;
  readonly failureClass: ProviderFailureClass | null;
};

type SafeFailure = {
  readonly event: "invoice_extraction_proxy_failure";
  readonly provider: typeof PROVIDER;
  readonly diagnosticId: string;
  readonly stage: "configuration" | "authentication" | "request_validation" | "provider_request" | "provider_response";
  readonly code: string;
  readonly httpStatus?: number;
  readonly providerCode?: number;
  readonly providerFailureClass?: ProviderFailureClass;
  readonly retryable?: boolean;
  readonly durationMs: number;
};


type InvoiceModelSelection = {
  readonly modelId: string;
  readonly modelName: "clairic" | "clairic-flash";
  readonly route: "fast" | "full";
  readonly reason: string;
};

/**
 * Detect a printed arithmetic contradiction only when each amount is uniquely
 * identified by an explicit source label. This is a routing signal, not a
 * declaration that the invoice is wrong: discounts, fees or adjustments may
 * explain the difference and still require a more capable review.
 */
function hasPrintedFinancialArithmeticMismatch(text: string): boolean {
  const subtotal = parseUniqueLabeledFinancialNumber(
    text,
    "subtotal",
    "(?:(?:taxable\\s+(?:value|amount))|(?:taxable\\s+)?sub\\s*total)",
  );
  const tax = parseUniqueLabeledFinancialNumber(
    text,
    "gstAmount",
    "(?:(?:total\\s+)?(?:gst|vat|tax|sales\\s+tax)(?:\\s*\\([^)]*\\)|\\s*@\\s*\\d+(?:\\.\\d+)?\\s*%)?(?:\\s+(?:amount|value|total))?)",
  );
  const total = parseUniqueLabeledFinancialNumber(
    text,
    "amount",
    "(?:grand\\s+total|invoice\\s+total|total\\s+(?:amount|payable|due)|total)",
  );
  if (subtotal === null || tax === null || total === null) return false;
  return Math.abs(subtotal + tax - total) > 0.01;
}

/**
 * A single selected image can still represent one searchable PDF page.
 * Keep long text as a full-model signal when the text explicitly contains
 * multiple PDF page blocks, even if only one sparse page image was selected.
 */
function hasMultiplePdfPageTextBlocks(text: string): boolean {
  const pageBlocks = text.match(/^---\s*PDF\s+PAGE\s+\d+\s*---$/gim);
  return (pageBlocks?.length ?? 0) > 1;
}

function selectInvoiceModel(
  input: Pick<ExtractInput, "text" | "images">,
): InvoiceModelSelection {
  const text = input.text.trim();
  const normalized = text.toLowerCase();
  const complexitySignals: string[] = [];

  if (input.images.length > 1) complexitySignals.push("multiple_visual_pages");
  const singleVisualPage = input.images.length === 1 && !hasMultiplePdfPageTextBlocks(text);
  if (text.length > 5_000 && !singleVisualPage) {
    complexitySignals.push("long_document_text");
  }
  if (input.images.length > 0 && text.length < 250) {
    complexitySignals.push("weak_selectable_text");
  }
  if (hasPrintedFinancialArithmeticMismatch(text)) {
    complexitySignals.push("printed_financial_arithmetic_mismatch");
  }
  if (countInvoiceLineItemRows(text) >= 4) {
    complexitySignals.push("multiple_line_items");
  }
  if (/\b(?:credit note|debit note|pro\s*forma|reverse charge|withholding|tds|tcs|retention|foreign currency|exchange rate|multi[- ]currency|multiple currencies|partial payment|installments?|customs duty|tax exempt|tax exemption|mixed tax)\b/i.test(normalized)) {
    complexitySignals.push("commercial_or_tax_edge_case");
  }
  const currencyMarkers = normalized.match(/\b(?:inr|usd|eur|gbp|cad|aud|jpy)\b|[₹$€£]/g) ?? [];
  const currencyKinds = new Set(currencyMarkers.map((marker) => {
    if (marker === "₹" || marker === "inr") return "INR";
    if (marker === "$" || marker === "usd") return "USD";
    if (marker === "€" || marker === "eur") return "EUR";
    if (marker === "£" || marker === "gbp") return "GBP";
    return marker.toUpperCase();
  }));
  if (currencyKinds.size > 1) complexitySignals.push("multiple_currency_markers");

  // FLOWWORK_INVOICE_MODEL remains a validated compatibility setting, but it
  // must not pin the primary model. Route every invoice by document requirements
  // so older deployments also use Flash for clear, low-complexity invoices.
  if (complexitySignals.length > 0) {
    return {
      modelId: CLAIRIC_MODEL_ID,
      modelName: "clairic",
      route: "full",
      reason: complexitySignals.join(","),
    };
  }
  return {
    modelId: CLAIRIC_FLASH_MODEL_ID,
    modelName: "clairic-flash",
    route: "fast",
    reason: text.length > 5_000 ? "single_page_verbose_text" : "clear_single_document",
  };
}



/**
 * Count actual invoice item rows under an explicit Description/Qty/Unit Rate
 * header. Generic numeric table rows also include tax and totals summaries;
 * counting those as line items can route an ordinary invoice to the slower
 * full model. A row must align with the labelled quantity and unit-rate
 * columns, and totals/tax summary rows are excluded.
 */
function countInvoiceLineItemRows(text: string): number {
  const lines = text.split(/\r?\n/);
  let totalRows = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const header = splitInvoiceTableCells(lines[index] ?? "");
    if (!header) continue;

    const descriptionIndex = header.findIndex(isDescriptionHeader);
    const quantityIndex = header.findIndex((cell) =>
      /^(?:qty\.?(?:\s*\([^)]*\))?|quantity(?:\s*\([^)]*\))?)$/i.test(cell)
    );
    const rateIndex = header.findIndex((cell) =>
      /^(?:unit\s*(?:rate|price)|rate\s+per\s+unit|price\s+per\s+unit)(?:\s*\([^)]*\))?$/i.test(cell)
    );
    if (descriptionIndex < 0 || quantityIndex < 0 || rateIndex < 0) continue;

    const supportsWrappedDescription = descriptionIndex > 0 &&
      descriptionIndex < quantityIndex &&
      isInvoiceRowNumberHeader(header[0] ?? "");

    for (let rowIndex = index + 1; rowIndex < lines.length; rowIndex += 1) {
      const cells = splitInvoiceTableCells(lines[rowIndex] ?? "");
      if (!cells) continue;

      const firstCell = cells[0] ?? "";
      const isSummaryRow =
        /^(?:sub\s*total|taxable\s+(?:value|amount)|grand\s*total|invoice\s*total|total(?:\s+(?:amount|payable|due))?|discount|round(?:ing)?\s*off|amount\s+in\s+words)\b/i.test(firstCell) ||
        /^(?:cgst|sgst|igst|gst|vat|tax)(?:\s*\([^)]*\))?(?:\s*@\s*\d+(?:\.\d+)?\s*%)?$/i.test(firstCell);
      if (isSummaryRow) break;

      let alignedQuantityIndex = quantityIndex;
      let alignedRateIndex = rateIndex;
      if (cells.length !== header.length) {
        // PDF.js can omit one wrapped description cell while retaining the
        // numeric item columns. Mirror the conservative alignment used by
        // recoverSingleRowQuantityAndRate; do not guess other missing cells.
        const isSingleWrappedDescription = supportsWrappedDescription &&
          cells.length === header.length - 1 &&
          /^\d{1,4}$/.test(firstCell);
        if (!isSingleWrappedDescription) continue;
        if (descriptionIndex < quantityIndex) alignedQuantityIndex -= 1;
        if (descriptionIndex < rateIndex) alignedRateIndex -= 1;
      }

      if (cells.length <= Math.max(alignedQuantityIndex, alignedRateIndex)) continue;
      const quantity = parseFallbackFinancialNumber("quantity", cells[alignedQuantityIndex]);
      const unitRate = parseFallbackFinancialNumber("unitRate", cells[alignedRateIndex]);
      if (quantity !== null && unitRate !== null) totalRows += 1;
    }
  }

  return totalRows;
}

/**
 * Image-only fields cannot be grounded when no page pixels were supplied.
 * Omitting them avoids asking the provider to emit guaranteed-null answers
 * while retaining the full visual schema for scanned and image-backed invoices.
 */
function selectInvoiceFields(input: Pick<ExtractInput, "images">): Record<string, unknown> {
  if (input.images.length > 0) return CLAIRIC_FIELDS;

  const fields: Record<string, unknown> = { ...CLAIRIC_FIELDS };
  for (const fieldName of Object.keys(fields)) {
    if (fieldName.startsWith("visual")) delete fields[fieldName];
  }
  return fields;
}


type SafeClairicAnswerDiagnostics = {
  valid: boolean | null;
  complete: boolean | null;
  confidence: number | null;
  pNull: number | null;
  failureReason: string | null;
  decoderType: string | null;
  decoderCode: string | null;
  decoderKeys: string[];
};

function safeDiagnosticCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const candidate = value.trim();
  if (!/^[a-z][a-z0-9_.:-]{0,63}$/i.test(candidate)) return null;
  return candidate.toLowerCase();
}

/** Retain only non-content model metadata; never log answer values, raw decoder payloads, token sequences, or spans. */
function readSafeClairicAnswerDiagnostics(
  answer: Record<string, unknown>,
): SafeClairicAnswerDiagnostics {
  const decoder = answer["decoder"];
  const decoderRecord = isRecord(decoder) ? decoder : null;
  const boundedProbability = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
      ? Math.round(value * 10_000) / 10_000
      : null;
  return {
    valid: typeof answer["valid"] === "boolean" ? answer["valid"] : null,
    complete: typeof answer["complete"] === "boolean" ? answer["complete"] : null,
    confidence: boundedProbability(answer["confidence"]),
    pNull: boundedProbability(answer["p_null"]),
    failureReason: safeDiagnosticCode(answer["failure_reason"]) ??
      safeDiagnosticCode(answer["failureReason"]),
    decoderType: safeDiagnosticCode(decoderRecord?.["type"]) ??
      safeDiagnosticCode(answer["decoder_type"]),
    decoderCode: safeDiagnosticCode(decoderRecord?.["code"]) ??
      safeDiagnosticCode(decoderRecord?.["reason"]) ??
      safeDiagnosticCode(decoder),
    decoderKeys: decoderRecord ? Object.keys(decoderRecord).sort().slice(0, 12) : [],
  };
}

function readSafeClairicUsageCount(
  usage: Record<string, unknown>,
  key: string,
): number | null {
  const value = usage[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function summarizeSafeProviderDiagnostics(
  envelope: unknown,
  result: Record<string, unknown> | null,
): { codes: string[]; messageCategories: string[] } {
  const codes = new Set<string>();
  const messageCategories = new Set<string>();
  const messageRules: Array<[string, RegExp]> = [
    ["decoder_failure", /decoder|decode|decoding/i],
    ["invalid_answer", /invalid|validation|rejected|reject/i],
    ["incomplete_answer", /incomplete|truncated|partial/i],
    ["schema_error", /schema|field definition|unsupported field|wrong type/i],
    ["image_input_error", /image|vision|media|rendered page/i],
    ["context_limit", /context|token limit|too many tokens|length limit/i],
    ["timeout", /timeout|timed out|deadline/i],
    ["rate_limit", /rate limit|too many requests|\b429\b/i],
    ["provider_error", /internal error|upstream|unavailable|service error/i],
  ];
  const classifyMessage = (message: string) => {
    for (const [category, pattern] of messageRules) {
      if (pattern.test(message)) messageCategories.add(category);
    }
  };
  const collect = (candidate: unknown) => {
    const values = Array.isArray(candidate) ? candidate.slice(0, 12) : [candidate];
    for (const value of values) {
      if (typeof value === "string") {
        classifyMessage(value);
        continue;
      }
      if (!isRecord(value)) continue;
      for (const key of ["code", "error_code", "name", "type"]) {
        const code = safeDiagnosticCode(value[key]);
        if (code) codes.add(code);
      }
      if (typeof value["message"] === "string") classifyMessage(value["message"]);
    }
  };
  if (isRecord(envelope)) {
    collect(envelope["errors"]);
    collect(envelope["messages"]);
  }
  if (result) {
    collect(result["errors"]);
    collect(result["messages"]);
  }
  return {
    codes: [...codes].sort().slice(0, 12),
    messageCategories: [...messageCategories].sort().slice(0, 12),
  };
}

export function createInvoiceExtractionProxyHandler(
  env: InvoiceProxyEnvironment,
  fetcher: typeof fetch = fetch,
  logger: (entry: SafeFailure) => void = (entry) => console.error("[invoice-proxy] " + JSON.stringify(entry)),
  telemetry: (entry: Readonly<Record<string, unknown>>) => void = (entry) => console.info("[invoice-proxy] " + JSON.stringify(entry)),
) {
  return async (request: Request): Promise<Response> => {
    const diagnosticId = crypto.randomUUID();
    const startedAt = performance.now();
    let stage: SafeFailure["stage"] = "configuration";
    let httpStatus: number | undefined;

    const fail = (status: number, code: string, providerFailure?: SafeProviderFailure) => {
      const safeProviderDetails = providerFailure
        ? {
            ...(providerFailure.providerCode === undefined ? {} : { providerCode: providerFailure.providerCode }),
            providerFailureClass: providerFailure.providerFailureClass,
            retryable: providerFailure.retryable,
          }
        : {};
      const entry: SafeFailure = {
        event: "invoice_extraction_proxy_failure",
        provider: PROVIDER,
        diagnosticId,
        stage,
        code,
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...safeProviderDetails,
        durationMs: Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10),
      };
      try { logger(entry); } catch { /* logging must not mask the safe response */ }
      return json({ error: code, diagnosticId, ...safeProviderDetails }, status);
    };

    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

    const proxyToken = env.FLOWWORK_INVOICE_PROXY_TOKEN?.trim();
    const apiKey = env.FLOWWORK_INVOICE_API_KEY?.trim();
    const accountId = env.FLOWWORK_INVOICE_ACCOUNT_ID?.trim();
    const modelId = env.FLOWWORK_INVOICE_MODEL?.trim();
    const baseUrl = env.FLOWWORK_INVOICE_BASE_URL?.trim().replace(/\/+$/, "");
    if (!proxyToken || proxyToken.length < 32 || !apiKey || apiKey.length > 4096 ||
        !accountId || !/^[a-f0-9]{32}$/i.test(accountId) ||
        ![LEGACY_MODEL_ID, CLAIRIC_MODEL_ID, CLAIRIC_FLASH_MODEL_ID].includes(modelId ?? "") ||
        baseUrl !== BASE_URL) {
      return fail(503, "PROXY_CONFIGURATION_INVALID");
    }

    stage = "authentication";
    const suppliedToken = request.headers.get("x-flowwork-invoice-proxy-token") ?? "";
    if (!constantTimeEqual(suppliedToken, proxyToken)) return fail(401, "UNAUTHORIZED");

    stage = "request_validation";
    let bodyText: string;
    try {
      bodyText = await readBoundedText(request, MAX_BODY_BYTES);
    } catch {
      return fail(413, "REQUEST_TOO_LARGE");
    }

    let input: ExtractInput;
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isRecord(parsed) ||
          typeof parsed.text !== "string" || parsed.text.length > MAX_TEXT_CHARS ||
          typeof parsed.instructions !== "string" || parsed.instructions.length < 1 || parsed.instructions.length > 12_000 ||
          !Array.isArray(parsed.images) || parsed.images.length > 4 ||
          !parsed.images.every((image) => typeof image === "string" &&
            image.length <= MAX_IMAGE_CHARS &&
            /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) ||
          (!parsed.text.trim() && parsed.images.length === 0)) {
        return fail(400, "INVALID_REQUEST");
      }
      input = { text: parsed.text, images: parsed.images as string[], instructions: parsed.instructions };
    } catch {
      return fail(400, "INVALID_REQUEST");
    }

    const modelSelection = selectInvoiceModel(input);
    const primaryClairicModelId = modelSelection.modelId;
    const primaryClairicModelName = modelSelection.modelName;
    let primaryInferenceDurationMs = 0;
    let financialRecoveryDurationMs = 0;
    let visualRecoveryDurationMs = 0;
    let visualAmountRetryDurationMs = 0;
    let llamaFallbackDurationMs = 0;
    let llamaFallbackUsed = false;
    let primaryRequestStartedAt = 0;
    const recordPrimaryInferenceDuration = () => {
      if (primaryRequestStartedAt > 0) {
        primaryInferenceDurationMs = Math.max(0, Math.round(performance.now() - primaryRequestStartedAt));
      }
    };
    const safeDurationHeader = (durationMs: number) =>
      String(Math.min(60_000, Math.max(0, Math.round(durationMs))));
    const diagnosticHeaders = (proxyDurationMs: number, fallbackUsed: boolean) => ({
      "x-flowwork-ocr-provider": PROVIDER,
      "x-flowwork-ocr-primary-model": primaryClairicModelName,
      "x-flowwork-ocr-model-route": modelSelection.route,
      "x-flowwork-ocr-model-selection-reason": modelSelection.reason,
      "x-flowwork-ocr-proxy-duration-ms": String(proxyDurationMs),
      "x-flowwork-ocr-llama-fallback-used": fallbackUsed ? "true" : "false",
      "x-flowwork-ocr-primary-duration-ms": safeDurationHeader(primaryInferenceDurationMs),
      "x-flowwork-ocr-financial-recovery-duration-ms": safeDurationHeader(financialRecoveryDurationMs),
      "x-flowwork-ocr-visual-recovery-duration-ms": safeDurationHeader(visualRecoveryDurationMs),
      "x-flowwork-ocr-visual-amount-retry-duration-ms": safeDurationHeader(visualAmountRetryDurationMs),
      "x-flowwork-ocr-llama-fallback-duration-ms": safeDurationHeader(llamaFallbackDurationMs),
    });

    let dailyQuotaExhausted = false;
    let dailyQuotaProviderCode: number | null = null;
    let providerAuthFailure: ProviderCallResult | null = null;
    let transientCapacityRetryUsed = false;
    const requestModel = async (
      url: string,
      init: RequestInit,
      model: string,
      callRole: ProviderCallRole,
    ): Promise<ProviderCallResult> => {
      const invoke = async (attempt: 1 | 2): Promise<ProviderCallResult> => {
        const callStartedAt = performance.now();
        let providerResponse: Response;
        try {
          providerResponse = await fetcher(url, init);
        } catch {
          try {
            telemetry({
              event: "invoice_extraction_model_invocation",
              provider: PROVIDER,
              diagnosticId,
              model,
              modelRoute: modelSelection.route,
              callRole,
              attempt,
              durationMs: Math.max(0, Math.round(performance.now() - callStartedAt)),
              imageCount: input.images.length,
              failureClass: "network_or_timeout",
            });
          } catch { /* safe telemetry must never interrupt extraction */ }
          throw new TypeError("provider request failed");
        }

        // Read only numeric usage fields and numeric upstream error codes from a
        // bounded clone. The original response remains available to the caller.
        const envelope = await readBoundedJson(providerResponse.clone(), MAX_RESPONSE_BYTES)
          .catch(() => null);
        const providerCode = providerResponse.ok ? null : readCloudflareProviderCode(envelope);
        const failureClass = providerResponse.ok
          ? null
          : classifyCloudflareProviderFailure(providerResponse.status, providerCode);
        const usage = readSafeModelUsage(envelope);
        try {
          telemetry({
            event: "invoice_extraction_model_invocation",
            provider: PROVIDER,
            diagnosticId,
            model,
            modelRoute: modelSelection.route,
            callRole,
            attempt,
            durationMs: Math.max(0, Math.round(performance.now() - callStartedAt)),
            httpStatus: providerResponse.status,
            imageCount: input.images.length,
            ...usage,
            ...(providerCode === null ? {} : { providerCode }),
            ...(failureClass === null ? {} : {
              providerFailureClass: failureClass,
              retryable: failureClass === "transient_capacity" && !transientCapacityRetryUsed,
            }),
          });
        } catch { /* safe telemetry must never interrupt extraction */ }

        if (failureClass === "daily_quota_exhausted") {
          dailyQuotaExhausted = true;
          dailyQuotaProviderCode = providerCode;
        }
        if (failureClass === "authentication_or_permission") {
          providerAuthFailure = { response: providerResponse, providerCode, failureClass };
        }
        return { response: providerResponse, providerCode, failureClass };
      };

      const firstAttempt = await invoke(1);
      if (firstAttempt.failureClass !== "transient_capacity" || transientCapacityRetryUsed) {
        return firstAttempt;
      }

      // One retry is shared across the entire extraction request, not each
      // recovery stage. Respect Retry-After only within the two-second ceiling.
      transientCapacityRetryUsed = true;
      const retryDelayMs = boundedRetryAfterMs(firstAttempt.response.headers);
      if (retryDelayMs === null) return firstAttempt;
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      return await invoke(2);
    };

    const failProviderResponse = (result: ProviderCallResult): Response => {
      const failureClass = result.failureClass ??
        classifyCloudflareProviderFailure(result.response.status, result.providerCode);
      const providerFailure: SafeProviderFailure = {
        ...(result.providerCode === null ? {} : { providerCode: result.providerCode }),
        providerFailureClass: failureClass,
        retryable: failureClass === "transient_capacity" && !transientCapacityRetryUsed,
      };
      if (result.response.status === 429) {
        if (failureClass === "daily_quota_exhausted") {
          return fail(429, "PROVIDER_DAILY_QUOTA_EXHAUSTED", providerFailure);
        }
        if (failureClass === "transient_capacity") {
          return fail(429, "PROVIDER_TRANSIENT_CAPACITY", providerFailure);
        }
        return fail(429, "PROVIDER_RATE_LIMITED", providerFailure);
      }
      if (result.response.status === 401 || result.response.status === 403) {
        return fail(502, "PROVIDER_UNAUTHORIZED", providerFailure);
      }
      return fail(502, "PROVIDER_HTTP_ERROR", providerFailure);
    };

    stage = "provider_request";
    const state = [
      input.instructions,
      "",
      "Extract only values supported by the invoice source between the delimiters.",
      "--- BEGIN INVOICE SOURCE ---",
      input.text || "[No selectable text. Read the supplied page images.]",
      "--- END INVOICE SOURCE ---",
    ].join("\n");
    const endpoint = BASE_URL + "/accounts/" + accountId + "/ai/run/" + primaryClairicModelId;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const fallbackToLlama = async (
      reason: string,
      recoveryFields?: readonly CriticalFinancialField[],
    ): Promise<Response> => {
      const requestedFields = recoveryFields ? [...recoveryFields] : null;
      const fallbackStartedAt = performance.now();
      const fallbackController = new AbortController();
      const fallbackTimeout = setTimeout(() => fallbackController.abort(), REQUEST_TIMEOUT_MS);
      stage = "provider_request";
      try {
        let legacyResponse: Response;
        let fallbackCall: ProviderCallResult;
        try {
          fallbackCall = await requestModel(
            BASE_URL + "/accounts/" + accountId + "/ai/v1/chat/completions",
            {
              method: "POST",
              redirect: "error",
              cache: "no-store",
              headers: {
                authorization: "Bearer " + apiKey,
                "cf-aig-gateway-id": "default",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: LEGACY_MODEL_ID,
                // A financial recovery only needs a handful of numeric values. Keep the
                // full extraction budget for primary-provider outages, but bound this
                // targeted completion so the fallback does not regenerate the whole invoice.
                max_tokens: requestedFields ? 512 : 1800,
                temperature: 0.1,
                response_format: { type: "json_object" },
                messages: [
                  { role: "system", content: input.instructions },
                  {
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text: requestedFields
                          ? [
                              "Recover only these explicitly printed financial fields from this invoice: " + requestedFields.join(", ") + ".",
                              ...requestedFields.map((field) => field + ": " + CLAIRIC_FIELDS[field].instructions),
                              "Return one JSON object containing only these keys. Numeric fields must be JSON numbers, not strings; omit currency symbols and unit labels. Use null for any value that is absent, ambiguous, or unreadable. Never calculate, derive, or infer a value.",
                              "Document text:\\n" + input.text,
                            ].join("\\n")
                          : "Extract one invoice. Return JSON with invoiceNumber, date (YYYY-MM-DD if clear), vendor, description, quantity (printed quantity/qty), unitRate (printed unit price/rate, as a number), billedTo (customer name under Bill To/Billed To/Invoice To, including address if shown), dueDate (printed due date, YYYY-MM-DD if clear), amount (grand total, not balance due), currency (ISO 4217), subtotal, gstAmount (total tax), category, status (pending, approved, or paid). Use null for missing or ambiguous fields. Document text:\\n" + input.text,
                      },
                      ...input.images.map((url) => ({ type: "image_url", image_url: { url } })),
                    ],
                  },
                ],
              }),
              signal: fallbackController.signal,
            },
            LEGACY_MODEL_ID,
            requestedFields ? "financial_fallback" : "llama_fallback",
          );
          legacyResponse = fallbackCall.response;
        } catch {
          return fail(
            fallbackController.signal.aborted ? 504 : 502,
            fallbackController.signal.aborted ? "PROVIDER_TIMEOUT" : "PROVIDER_NETWORK_ERROR",
          );
        }

        httpStatus = legacyResponse.status;
        stage = "provider_response";
        if (!legacyResponse.ok) return failProviderResponse(fallbackCall);

        let legacyEnvelope: unknown;
        try {
          legacyEnvelope = await readBoundedJson(legacyResponse, MAX_RESPONSE_BYTES);
        } catch {
          return fail(502, "PROVIDER_INVALID_RESPONSE");
        }
        const content = readCompletionContent(legacyEnvelope);
        if (!content) return fail(502, "PROVIDER_EMPTY_CONTENT");

        let extracted: unknown;
        try {
          extracted = JSON.parse(content);
        } catch {
          return fail(502, "PROVIDER_INVALID_MODEL_JSON");
        }
        if (!isRecord(extracted)) return fail(502, "PROVIDER_INVALID_MODEL_SHAPE");

        llamaFallbackDurationMs = Math.max(0, Math.round(performance.now() - fallbackStartedAt));
        if (!requestedFields) llamaFallbackUsed = true;
        try {
          console.warn("[invoice-proxy] " + JSON.stringify({
            event: "invoice_extraction_fallback_completed",
            provider: PROVIDER,
            primaryModel: primaryClairicModelId,
            fallbackModel: LEGACY_MODEL_ID,
            reason,
            requestedFields,
            returnedFields: requestedFields
              ? requestedFields.filter((field) => parseFallbackFinancialNumber(field, extracted[field]) !== null)
              : null,
            clairicDurationMs: Math.max(0, Math.round((fallbackStartedAt - startedAt) * 10) / 10),
            fallbackDurationMs: llamaFallbackDurationMs,
            textChars: input.text.length,
            imageCount: input.images.length,
          }));
        } catch { /* safe metrics must never interrupt extraction */ }
        const proxyDurationMs = Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10);
        return json(extracted, 200, diagnosticHeaders(proxyDurationMs, llamaFallbackUsed));
      } finally {
        clearTimeout(fallbackTimeout);
      }
    };

    try {
      let response: Response;
      let primaryCall: ProviderCallResult;
      primaryRequestStartedAt = performance.now();
      try {
        primaryCall = await requestModel(endpoint, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          headers: {
            authorization: "Bearer " + apiKey,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: primaryClairicModelName,
            state,
            images: input.images,
            fields: selectInvoiceFields(input),
          }),
          signal: controller.signal,
        }, primaryClairicModelId, "primary");
        response = primaryCall.response;
      } catch {
        return fail(
          controller.signal.aborted ? 504 : 502,
          controller.signal.aborted ? "PROVIDER_TIMEOUT" : "PROVIDER_NETWORK_ERROR",
        );
      }

      httpStatus = response.status;
      stage = "provider_response";
      if (!response.ok) {
        recordPrimaryInferenceDuration();
        if (response.status === 429 || response.status === 401 || response.status === 403) {
          return failProviderResponse(primaryCall);
        }
        if (CLAIRIC_FALLBACK_STATUSES.has(response.status)) {
          clearTimeout(timeout);
          httpStatus = undefined;
          return await fallbackToLlama("clairic_http_" + response.status);
        }
        return fail(502, "PROVIDER_HTTP_ERROR");
      }

      let envelope: unknown;
      try {
        envelope = await readBoundedJson(response, MAX_RESPONSE_BYTES);
      } catch {
        recordPrimaryInferenceDuration();
        clearTimeout(timeout);
        httpStatus = undefined;
        return await fallbackToLlama("clairic_invalid_response");
      }
      const extracted = parseClairicResponse(
        envelope,
        primaryClairicModelId === CLAIRIC_FLASH_MODEL_ID ? 0.2 : 0.5,
        primaryClairicModelId === CLAIRIC_FLASH_MODEL_ID,
      );
      recordPrimaryInferenceDuration();
      if (!extracted) {
        clearTimeout(timeout);
        httpStatus = undefined;
        return await fallbackToLlama("clairic_incomplete_response");
      }

      const result = isRecord(envelope) && isRecord(envelope["result"]) ? envelope["result"] : {};
      const usage = isRecord(result["usage"]) ? result["usage"] : {};
      const primaryAnswers = isRecord(result["answers"]) ? result["answers"] : {};
      const primaryFieldDiagnostics: Record<
        string,
        SafeClairicAnswerDiagnostics & { answerPresent: boolean }
      > = {};
      for (const fieldName of Object.keys(selectInvoiceFields(input))) {
        const answer = primaryAnswers[fieldName];
        primaryFieldDiagnostics[fieldName] = isRecord(answer)
          ? { answerPresent: true, ...readSafeClairicAnswerDiagnostics(answer) }
          : {
              answerPresent: false,
              valid: null,
              complete: null,
              confidence: null,
              pNull: null,
              failureReason: "answer_missing_or_not_object",
              decoderType: null,
              decoderCode: null,
              decoderKeys: [],
            };
      }
      const finalExtracted: Record<string, unknown> = { ...extracted };
      const visualObservations: Record<string, unknown>[] =
        input.images.length > 0 && Array.isArray(finalExtracted["visualObservations"])
          ? finalExtracted["visualObservations"].filter(isRecord)
          : [];
      finalExtracted["visualObservations"] = visualObservations;
      const visualFieldDefinitions = [
        { field: "quantity", answerKey: "visualQuantity" },
        { field: "unitRate", answerKey: "visualUnitRate" },
        { field: "amount", answerKey: "visualAmount" },
        { field: "subtotal", answerKey: "visualSubtotal" },
        { field: "gstAmount", answerKey: "visualGstAmount" },
      ] as const;
      const existingVisualFields = new Set(
        visualObservations
          .map((observation) => observation["field"])
          .filter((field): field is string => typeof field === "string"),
      );
      const missingVisualDefinitions = visualFieldDefinitions.filter(
        (definition) => !existingVisualFields.has(definition.field),
      );
      const visualRecoveryFields = missingVisualDefinitions.map((definition) => definition.field);
      const shouldUseVisualAmountVisionRetry = input.images.length > 0 &&
        modelSelection.reason.includes("printed_financial_arithmetic_mismatch") &&
        missingVisualDefinitions.some((definition) => definition.field === "amount");
      // A total contradiction gets one focused image-only visual transcription.
      // Avoid spending a broad multi-field visual pass before that same total retry.
      const shouldAttemptVisualRecovery = input.images.length > 0 &&
        missingVisualDefinitions.length > 0 &&
        !shouldUseVisualAmountVisionRetry &&
        input.text.trim().length < 40;
      let visualRecoveryAttempted = false;
      let visualRecoveryHttpStatus: number | null = null;
      let visualRecoveryOutcome = shouldAttemptVisualRecovery
        ? "not_started"
        : shouldUseVisualAmountVisionRetry
          ? "deferred_to_visual_amount_vision_retry"
          : "not_attempted";
      let visualRecoveryResponseKeys: string[] = [];
      let visualRecoveryResultKeys: string[] = [];
      let visualRecoveryAnswerKeys: string[] = [];
      let visualRecoveryTruncated: boolean | null = null;
      let visualRecoveryErrorName: string | null = null;
      const visualRecoveryFieldDiagnostics: Record<string, string> = {};
      const visualRecoveryFieldPNull: Record<string, number> = {};
      const visualRecoveryFieldMetadata: Record<string, SafeClairicAnswerDiagnostics> = {};
      const visualRecoveryProviderErrorCodes: string[] = [];
      const visualRecoveryProviderMessageCategories: string[] = [];
      let visualRecoveryPasses: number | null = null;
      let visualAmountRetryAttempted = false;
      let visualAmountRetryModel: string | null = null;
      let visualAmountRetryHttpStatus: number | null = null;
      let visualAmountRetryOutcome = "not_attempted";
      let visualAmountRetryTruncated: boolean | null = null;
      let visualAmountRetryErrorName: string | null = null;
      const visualRecoveryReturnedFields: string[] = [];
      if (shouldAttemptVisualRecovery) {
        visualRecoveryAttempted = true;
        const visualRecoveryStartedAt = performance.now();
        const visualRecoveryController = new AbortController();
        const visualRecoveryTimeout = setTimeout(
          () => visualRecoveryController.abort(),
          REQUEST_TIMEOUT_MS,
        );
        try {
          const visualOnlyFields = Object.fromEntries(
            missingVisualDefinitions.map((definition) => [
              definition.answerKey,
              CLAIRIC_FIELDS[definition.answerKey],
            ]),
          );
          const visualOnlyState = [
            "VISUAL-ONLY RECOVERY PASS.",
            "Inspect only the rendered page image pixels supplied with this request.",
            "Ignore selectable PDF text, hidden text layers, prior model answers and all text extracted by other systems.",
            "Read only the printed financial values represented by the requested visual fields.",
            "Never calculate, derive, reconcile, or infer a value from another field.",
            "Return null for every absent, ambiguous, obscured or unreadable value.",
          ].join("\n");
          const visualRecoveryEndpoint = BASE_URL + "/accounts/" + accountId + "/ai/run/" + CLAIRIC_MODEL_ID;
          const visualRecoveryCall = await requestModel(visualRecoveryEndpoint, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: {
              authorization: "Bearer " + apiKey,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "clairic",
              state: visualOnlyState,
              images: input.images,
              fields: visualOnlyFields,
            }),
            signal: visualRecoveryController.signal,
          }, CLAIRIC_MODEL_ID, "visual_recovery");
          const visualRecoveryResponse = visualRecoveryCall.response;
          visualRecoveryHttpStatus = visualRecoveryResponse.status;
          if (!visualRecoveryResponse.ok) {
            visualRecoveryOutcome = "provider_http_error";
          } else {
            const visualRecoveryEnvelope = await readBoundedJson(
              visualRecoveryResponse,
              MAX_RESPONSE_BYTES,
            );
            visualRecoveryResponseKeys = isRecord(visualRecoveryEnvelope)
              ? Object.keys(visualRecoveryEnvelope).sort().slice(0, 20)
              : [];
            // REST responses wrap model output in result; the direct model
            // contract exposes answers at the top level. Accept either shape.
            const visualRecoveryResult = isRecord(visualRecoveryEnvelope) &&
                isRecord(visualRecoveryEnvelope["result"])
              ? visualRecoveryEnvelope["result"]
              : isRecord(visualRecoveryEnvelope)
                ? visualRecoveryEnvelope
                : null;
            visualRecoveryResultKeys = visualRecoveryResult
              ? Object.keys(visualRecoveryResult).sort().slice(0, 20)
              : [];
            visualRecoveryTruncated = visualRecoveryResult?.["truncated"] === true;
            const visualRecoveryAnswers = visualRecoveryResult &&
                isRecord(visualRecoveryResult["answers"])
              ? visualRecoveryResult["answers"]
              : null;
            visualRecoveryAnswerKeys = visualRecoveryAnswers
              ? Object.keys(visualRecoveryAnswers).sort().slice(0, 20)
              : [];
            const recoveryUsage = visualRecoveryResult && isRecord(visualRecoveryResult["usage"])
              ? visualRecoveryResult["usage"]
              : isRecord(visualRecoveryEnvelope) && isRecord(visualRecoveryEnvelope["usage"])
                ? visualRecoveryEnvelope["usage"]
                : null;
            visualRecoveryPasses = typeof recoveryUsage?.["passes"] === "number" &&
                Number.isFinite(recoveryUsage["passes"])
              ? recoveryUsage["passes"] as number
              : null;
            const providerDiagnostics = summarizeSafeProviderDiagnostics(
              visualRecoveryEnvelope,
              visualRecoveryResult,
            );
            visualRecoveryProviderErrorCodes.push(...providerDiagnostics.codes);
            visualRecoveryProviderMessageCategories.push(...providerDiagnostics.messageCategories);
            if (!visualRecoveryResult) {
              visualRecoveryOutcome = "result_shape_missing";
            } else if (!visualRecoveryAnswers) {
              visualRecoveryOutcome = "answers_shape_missing";
            } else {
              for (const definition of missingVisualDefinitions) {
                const answer = visualRecoveryAnswers[definition.answerKey];
                if (!isRecord(answer)) {
                  visualRecoveryFieldDiagnostics[definition.field] = "answer_missing_or_not_object";
                  continue;
                }
                const answerMetadata = readSafeClairicAnswerDiagnostics(answer);
                visualRecoveryFieldMetadata[definition.field] = answerMetadata;
                if (answer["valid"] === false) {
                  visualRecoveryFieldDiagnostics[definition.field] = "answer_invalid";
                  continue;
                }
                if (answer["complete"] === false) {
                  visualRecoveryFieldDiagnostics[definition.field] = "answer_incomplete";
                  continue;
                }
                if (typeof answer["p_null"] !== "number" ||
                    !Number.isFinite(answer["p_null"]) ||
                    answer["p_null"] < 0 ||
                    answer["p_null"] > 1) {
                  visualRecoveryFieldDiagnostics[definition.field] = "p_null_missing_or_invalid";
                  continue;
                }
                visualRecoveryFieldPNull[definition.field] =
                  Math.round(answer["p_null"] * 10_000) / 10_000;
                if (answer["p_null"] > 0.2) {
                  visualRecoveryFieldDiagnostics[definition.field] = "confidence_rejected";
                  continue;
                }
                if (typeof answer["value"] !== "number" || !Number.isFinite(answer["value"])) {
                  visualRecoveryFieldDiagnostics[definition.field] = "value_missing_or_non_numeric";
                  continue;
                }
                visualRecoveryFieldDiagnostics[definition.field] = "accepted";
                visualObservations.push({
                  field: definition.field,
                  value: answer["value"],
                  confidence: typeof answer["confidence"] === "number"
                    ? answer["confidence"]
                    : null,
                  pNull: answer["p_null"],
                  pageNumber: null,
                  source: "rendered_page_image",
                });
                visualRecoveryReturnedFields.push(definition.field);
              }
              visualRecoveryOutcome = visualRecoveryReturnedFields.length > 0
                ? "accepted_fields"
                : "no_fields_accepted";
            }
          }
        } catch (error) {
          visualRecoveryOutcome = visualRecoveryController.signal.aborted
            ? "request_timeout"
            : "response_processing_error";
          visualRecoveryErrorName = error instanceof Error ? error.name : "UnknownError";
        } finally {
          clearTimeout(visualRecoveryTimeout);
          visualRecoveryDurationMs = Math.max(
            0,
            Math.round((performance.now() - visualRecoveryStartedAt) * 10) / 10,
          );
        }
      }
      const shouldRetryVisualAmount = shouldUseVisualAmountVisionRetry &&
        !dailyQuotaExhausted &&
        providerAuthFailure === null &&
        visualRecoveryFieldDiagnostics["amount"] !== "accepted";
      if (shouldRetryVisualAmount) {
        visualAmountRetryAttempted = true;
        visualAmountRetryOutcome = "started";
        const retryStartedAt = performance.now();
        const retryController = new AbortController();
        const retryTimeout = setTimeout(() => retryController.abort(), REQUEST_TIMEOUT_MS);
        try {
          visualAmountRetryModel = LEGACY_MODEL_ID;
          const retryPrompt = [
            "VISUAL-ONLY SINGLE-FIELD INVOICE OCR.",
            "Inspect only visible pixels in the attached invoice page images.",
            "Ignore selectable PDF text, hidden text layers and all prior extracted values; none are provided in this request.",
            "Transcribe only the printed Grand Total or Invoice Total. Do not use Balance Due.",
            "Do not calculate, derive, reconcile or infer a value from subtotal, tax, line items or any other field.",
            "Preserve the printed currency symbol or code, digit grouping and decimal places.",
            "Return exactly one JSON object with only the key visualAmount and its exact printed monetary value as a string, for example ₹47,200.00.",
            "Return visualAmount as null when the total is absent, ambiguous, obscured or unreadable. Never return multiple candidates or explanatory prose.",
          ].join("\n");
          const retryEndpoint = BASE_URL + "/accounts/" + accountId + "/ai/v1/chat/completions";
          const visualAmountRetryCall = await requestModel(retryEndpoint, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: {
              authorization: "Bearer " + apiKey,
              "cf-aig-gateway-id": "default",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: LEGACY_MODEL_ID,
              max_tokens: 160,
              temperature: 0.1,
              response_format: { type: "json_object" },
              messages: [
                {
                  role: "system",
                  content: "You are a strict visual invoice OCR extractor. Use only the attached image pixels as evidence. Do not use outside knowledge or calculate financial amounts.",
                },
                {
                  role: "user",
                  content: [
                    { type: "text", text: retryPrompt },
                    ...input.images.map((url) => ({ type: "image_url", image_url: { url } })),
                  ],
                },
              ],
            }),
            signal: retryController.signal,
          }, LEGACY_MODEL_ID, "visual_amount_retry");
          const retryResponse = visualAmountRetryCall.response;
          visualAmountRetryHttpStatus = retryResponse.status;
          if (!retryResponse.ok) {
            visualAmountRetryOutcome = "provider_http_error";
          } else {
            const retryEnvelope = await readBoundedJson(retryResponse, MAX_RESPONSE_BYTES);
            const firstChoice = isRecord(retryEnvelope) && Array.isArray(retryEnvelope["choices"])
              ? retryEnvelope["choices"][0]
              : null;
            const finishReason = isRecord(firstChoice) ? firstChoice["finish_reason"] : null;
            visualAmountRetryTruncated = finishReason === "length";
            const retryContent = readCompletionContent(retryEnvelope);
            if (visualAmountRetryTruncated) {
              visualAmountRetryOutcome = "response_truncated";
            } else if (!retryContent) {
              visualAmountRetryOutcome = "no_text_completion";
            } else {
              let retryJson: unknown = null;
              try {
                retryJson = JSON.parse(retryContent);
              } catch {
                visualAmountRetryOutcome = "invalid_json";
              }
              if (isRecord(retryJson)) {
                const visualAmountText = retryJson["visualAmount"];
                if (visualAmountText === null) {
                  visualAmountRetryOutcome = "visual_total_not_readable";
                } else if (typeof visualAmountText !== "string") {
                  visualAmountRetryOutcome = "value_not_text";
                } else {
                  const visualAmount = parseVisualAmountText(visualAmountText);
                  if (visualAmount === null) {
                    visualAmountRetryOutcome = "text_value_not_unambiguous_money";
                  } else {
                    // This is a generated OCR transcription, not a calibrated Clairic
                    // answer. Preserve it as unverified image evidence; do not promote
                    // it over the selectable-text source value.
                    visualAmountRetryOutcome = "observation_captured_unverified";
                    visualRecoveryFieldDiagnostics["amount"] = "unverified_visual_observation";
                    visualRecoveryReturnedFields.push("amount");
                    visualObservations.push({
                      field: "amount",
                      value: visualAmount,
                      confidence: null,
                      pNull: null,
                      pageNumber: null,
                      source: "rendered_page_image",
                    });
                    visualRecoveryOutcome = "captured_unverified_observation_after_single_field_vision_retry";
                  }
                }
              } else if (visualAmountRetryOutcome === "started") {
                visualAmountRetryOutcome = "invalid_json_object";
              }
            }
          }
        } catch (error) {
          visualAmountRetryOutcome = retryController.signal.aborted
            ? "request_timeout"
            : "response_processing_error";
          visualAmountRetryErrorName = error instanceof Error ? error.name : "UnknownError";
        } finally {
          clearTimeout(retryTimeout);
          visualAmountRetryDurationMs = Math.max(
            0,
            Math.round((performance.now() - retryStartedAt) * 10) / 10,
          );
        }
      }
      finalExtracted["visualObservations"] = visualObservations;
      const visualFieldMap: Record<string, CriticalFinancialField> = {
        quantity: "quantity",
        unitRate: "unitRate",
        amount: "amount",
        subtotal: "subtotal",
        gstAmount: "gstAmount",
      };
      // When a high-confidence image-only reading exists, use the rendered page as
      // the canonical value. The original selectable-text reading is retained in
      // the separate source-evidence event by the FlowWork caller.
      if (input.images.length > 0) {
        for (const observation of visualObservations) {
          const field = typeof observation["field"] === "string"
            ? visualFieldMap[observation["field"]]
            : undefined;
          const value = observation["value"];
          const pNull = observation["pNull"];
          if (
            field &&
            typeof value === "number" &&
            Number.isFinite(value) &&
            typeof pNull === "number" &&
            Number.isFinite(pNull) &&
            pNull <= 0.2
          ) {
            finalExtracted[field] = value;
          }
        }
      }
      let missingFinancialFields = missingCriticalFinancialFields(finalExtracted);
      const textRecoveryAttempted = input.text.trim().length > 0 && missingFinancialFields.length > 0;
      const textRecoveredFinancialFields: CriticalFinancialField[] = [];
      const textRecovery = recoverCriticalFinancialFieldsFromText(input.text, missingFinancialFields);
      for (const field of missingFinancialFields) {
        const value = textRecovery[field];
        if (finalExtracted[field] === null && value !== undefined && Number.isFinite(value)) {
          finalExtracted[field] = value;
          textRecoveredFinancialFields.push(field);
        }
      }
      missingFinancialFields = missingCriticalFinancialFields(finalExtracted);
      const hasVisualEvidence = input.images.length > 0;
      const hasPrintedFinancialLabels = /\b(?:qty|quantity|unit\s*(?:rate|price)|rate\s*(?:per|\/)\s*unit|price\s*(?:per|\/)\s*unit)\b/i.test(input.text);
      let recoveryAttempted = false;
      let recoveryDurationMs = 0;
      const recoveredFinancialFields: string[] = [];
      let fallbackRecoveryAttempted = false;
      let fallbackRecoveryUsed = false;
      let fallbackRecoveryFields: CriticalFinancialField[] = [];
      const fallbackRecoveredFinancialFields: CriticalFinancialField[] = [];

      const isTruncated = result["truncated"] === true;
      const isFlashPrimary = primaryClairicModelId === CLAIRIC_FLASH_MODEL_ID;
      // Flash handles straightforward invoices first. If it leaves any critical
      // financial value uncertain, promote only those fields to full Clairic.
      // Full Clairic keeps the existing direct Llama path for truncated responses:
      // repeating the same model after truncation is an avoidable extra request.
      // A truncated primary response already proves that the model could not
      // complete its answer. Avoid paying for another Clairic call before the
      // targeted numeric recovery; preserve Clairic promotion for complete but
      // uncertain Flash answers.
      const shouldAttemptClairicRecovery = !dailyQuotaExhausted && providerAuthFailure === null && missingFinancialFields.length > 0 && !isTruncated && (
        isFlashPrimary
          ? hasVisualEvidence || hasPrintedFinancialLabels || input.text.trim().length > 0
          : hasPrintedFinancialLabels
      );
      const recoveryModelId = isFlashPrimary ? CLAIRIC_MODEL_ID : primaryClairicModelId;
      const recoveryModelName = recoveryModelId === CLAIRIC_FLASH_MODEL_ID ? "clairic-flash" : "clairic";
      const recoveryStrategy =
        isTruncated && missingFinancialFields.length > 0
          ? "direct_targeted_fallback"
          : shouldAttemptClairicRecovery
            ? isFlashPrimary ? "flash_then_clairic_targeted" : "clairic_targeted_recovery"
            : "none";

      if (shouldAttemptClairicRecovery) {
        recoveryAttempted = true;
        const recoveryStartedAt = performance.now();
        const recoveryFields = Object.fromEntries(
          missingFinancialFields.map((field) => [field, CLAIRIC_FIELDS[field]]),
        );
        const recoveryState = state + "\n\nFocused recovery: re-read only these explicitly printed financial values from the invoice. Use the same row and column labels, prioritize supplied page images for table layout, never calculate or infer a value, and return null if the printed value is not legible. Recover only: " +
          missingFinancialFields.join(", ") + ".";

        const recoveryController = new AbortController();
        const recoveryTimeout = setTimeout(() => recoveryController.abort(), REQUEST_TIMEOUT_MS);
        try {
          const recoveryEndpoint = BASE_URL + "/accounts/" + accountId + "/ai/run/" + recoveryModelId;
          const recoveryCall = await requestModel(recoveryEndpoint, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: {
              authorization: "Bearer " + apiKey,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: recoveryModelName,
              state: recoveryState,
              images: input.images,
              fields: recoveryFields,
            }),
            signal: recoveryController.signal,
          }, recoveryModelId, "financial_recovery");
          const recoveryResponse = recoveryCall.response;
          if (recoveryResponse.ok) {
            const recoveryEnvelope = await readBoundedJson(recoveryResponse, MAX_RESPONSE_BYTES);
            if (isRecord(recoveryEnvelope) &&
                isRecord(recoveryEnvelope["result"]) &&
                isRecord(recoveryEnvelope["result"]["answers"])) {
              const answers = recoveryEnvelope["result"]["answers"] as Record<string, unknown>;
              for (const field of missingFinancialFields) {
                const value = readClairicNumber(answers[field]);
                if (value !== null) {
                  finalExtracted[field] = value;
                  recoveredFinancialFields.push(field);
                }
              }
            }
          }
        } catch {
          // Keep the validated primary answer set and proceed to the guarded Llama fallback.
        } finally {
          clearTimeout(recoveryTimeout);
          recoveryDurationMs = Math.max(0, Math.round((performance.now() - recoveryStartedAt) * 10) / 10);
          financialRecoveryDurationMs = Math.max(0, Math.round(recoveryDurationMs));
        }
      }

      const stillMissing = missingCriticalFinancialFields(finalExtracted);
      const shouldAttemptFallback = !dailyQuotaExhausted && providerAuthFailure === null && stillMissing.length > 0 && (
        isTruncated ||
        (recoveryAttempted && (hasVisualEvidence || hasPrintedFinancialLabels))
      );
      if (shouldAttemptFallback) {
        fallbackRecoveryAttempted = true;
        httpStatus = undefined;
        fallbackRecoveryFields = [...stillMissing];
        const fallbackReason = isTruncated
          ? (isFlashPrimary ? "clairic_flash_truncated_financial_fields" : "clairic_truncated_financial_fields")
          : "clairic_labeled_financial_fields";
        const fallbackResponse = await fallbackToLlama(fallbackReason, fallbackRecoveryFields);
        if (fallbackResponse.ok) {
          try {
            const fallbackExtracted = await readBoundedJson(fallbackResponse, MAX_RESPONSE_BYTES);
            if (isRecord(fallbackExtracted)) {
              for (const field of stillMissing) {
                const value = parseFallbackFinancialNumber(field, fallbackExtracted[field]);
                if (finalExtracted[field] === null && value !== null) {
                  finalExtracted[field] = value;
                  recoveredFinancialFields.push(field);
                  fallbackRecoveredFinancialFields.push(field);
                  fallbackRecoveryUsed = true;
                  llamaFallbackUsed = true;
                }
              }
            }
          } catch {
            // Keep null for any value that could not be safely recovered.
          }
        }
      }

      if (dailyQuotaExhausted) {
        stage = "provider_response";
        httpStatus = 429;
        return fail(429, "PROVIDER_DAILY_QUOTA_EXHAUSTED", {
          ...(dailyQuotaProviderCode === null ? {} : { providerCode: dailyQuotaProviderCode }),
          providerFailureClass: "daily_quota_exhausted",
          retryable: false,
        });
      }
      if (providerAuthFailure !== null) {
        return failProviderResponse(providerAuthFailure);
      }

      const proxyDurationMs = Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10);
      try {
        telemetry({
          event: "invoice_extraction_completed",
          provider: PROVIDER,
          model: primaryClairicModelId,
          modelRoute: modelSelection.route,
          modelSelectionReason: modelSelection.reason,
          recoveryModel: recoveryAttempted ? recoveryModelId : null,
          durationMs: proxyDurationMs,
          primaryInferenceDurationMs,
          financialRecoveryDurationMs,
          llamaFallbackDurationMs,
          passes: readSafeClairicUsageCount(usage, "passes"),
          usageStateTokens: readSafeClairicUsageCount(usage, "state_tokens"),
          usageImageTokens: readSafeClairicUsageCount(usage, "image_tokens"),
          usageSchemaTokens: readSafeClairicUsageCount(usage, "schema_tokens"),
          usageInputTokens: readSafeClairicUsageCount(usage, "input_tokens"),
          usageOutputTokens: readSafeClairicUsageCount(usage, "output_tokens"),
          primaryFieldDiagnostics,
          truncated: result["truncated"] === true,
          nullFieldCount: Object.values(finalExtracted).filter((field) => field === null).length,
          missingCriticalFinancialFields: missingCriticalFinancialFields(finalExtracted),
          recoveryAttempted,
          recoveryStrategy,
          recoveryDurationMs,
          recoveredFinancialFields,
          textRecoveryAttempted,
          textRecoveredFinancialFields,
          fallbackRecoveryAttempted,
          fallbackRecoveryFields,
          fallbackRecoveredFinancialFields,
          textChars: input.text.length,
          imageCount: input.images.length,
          fallbackUsed: fallbackRecoveryUsed,
          visualObservationFields: visualObservations.map((observation) => observation["field"]),
          visualRecoveryAttempted,
          visualRecoveryFields,
          visualRecoveryReturnedFields,
          visualRecoveryDurationMs,
          visualRecoveryHttpStatus,
          visualRecoveryOutcome,
          visualRecoveryResponseKeys,
          visualRecoveryResultKeys,
          visualRecoveryAnswerKeys,
          visualRecoveryTruncated,
          visualRecoveryFieldDiagnostics,
          visualRecoveryFieldPNull,
          visualRecoveryFieldMetadata,
          visualRecoveryProviderErrorCodes: [...new Set(visualRecoveryProviderErrorCodes)].sort(),
          visualRecoveryProviderMessageCategories: [...new Set(visualRecoveryProviderMessageCategories)].sort(),
          visualRecoveryPasses,
          visualAmountRetryAttempted,
          visualAmountRetryModel,
          visualAmountRetryHttpStatus,
          visualAmountRetryDurationMs,
          visualAmountRetryOutcome,
          visualAmountRetryTruncated,
          visualAmountRetryErrorName,
          visualRecoveryErrorName,
          dailyQuotaExhausted,
          transientCapacityRetryUsed,
        });
      } catch { /* safe metrics must never interrupt extraction */ }
      return json(finalExtracted, 200, diagnosticHeaders(proxyDurationMs, llamaFallbackUsed));
    } finally {
      clearTimeout(timeout);
    }
  };
}


function parseClairicResponse(
  value: unknown,
  maxFinancialNullProbability = 0.5,
  requireFinancialNullProbability = false,
): Record<string, unknown> | null {
  if (!isRecord(value) || !isRecord(value["result"])) return null;
  const result = value["result"];
  // The top-level flag is an aggregate: one incomplete answer marks the whole response as truncated.
  // Keep independently valid fields; field readers null out invalid/incomplete answers.
  if (!isRecord(result["answers"])) return null;
  const answers = result["answers"];
  return {
    invoiceNumber: readClairicText(answers["invoiceNumber"]),
    date: readClairicDate(answers["date"]),
    vendor: readClairicText(answers["vendor"]),
    description: readClairicText(answers["description"]),
    quantity: readClairicNumber(answers["quantity"], maxFinancialNullProbability, requireFinancialNullProbability),
    unitRate: readClairicNumber(answers["unitRate"], maxFinancialNullProbability, requireFinancialNullProbability),
    billedTo: readClairicText(answers["billedTo"]),
    dueDate: readClairicDate(answers["dueDate"]),
    amount: readClairicNumber(answers["amount"], maxFinancialNullProbability, requireFinancialNullProbability),
    currency: readClairicText(answers["currency"]),
    subtotal: readClairicNumber(answers["subtotal"], maxFinancialNullProbability, requireFinancialNullProbability),
    gstAmount: readClairicNumber(answers["gstAmount"], maxFinancialNullProbability, requireFinancialNullProbability),
    status: readClairicStatus(answers["status"]),
    visualObservations: [
      ["quantity", "visualQuantity"],
      ["unitRate", "visualUnitRate"],
      ["amount", "visualAmount"],
      ["subtotal", "visualSubtotal"],
      ["gstAmount", "visualGstAmount"],
    ].flatMap(([field, answerKey]) => {
      const answer = answers[answerKey];
      if (!isRecord(answer) ||
          answer["valid"] === false ||
          answer["complete"] === false ||
          typeof answer["p_null"] !== "number" ||
          answer["p_null"] > 0.2 ||
          typeof answer["value"] !== "number" ||
          !Number.isFinite(answer["value"])) {
        return [];
      }
      return [{
        field,
        value: answer["value"],
        confidence: typeof answer["confidence"] === "number" ? answer["confidence"] : null,
        pNull: answer["p_null"],
        pageNumber: null,
        source: "rendered_page_image",
      }];
    }),
  };
}

function usableClairicAnswer(
  value: unknown,
  maxNullProbability = 0.5,
  requireNullProbability = false,
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (value["valid"] === false || value["complete"] === false) return false;
  const pNull = value["p_null"];
  if (requireNullProbability && typeof pNull !== "number") return false;
  return typeof pNull !== "number" || (Number.isFinite(pNull) && pNull < maxNullProbability);
}

function readClairicText(value: unknown): string | null {
  if (!usableClairicAnswer(value)) return null;
  const result = value["value"];
  return typeof result === "string" && result.trim().length > 0 ? result.trim() : null;
}

function readClairicNumber(
  value: unknown,
  maxNullProbability = 0.5,
  requireNullProbability = false,
): number | null {
  if (!usableClairicAnswer(value, maxNullProbability, requireNullProbability)) return null;
  const result = value["value"];
  return typeof result === "number" && Number.isFinite(result) ? result : null;
}

function readClairicDate(value: unknown): string | null {
  if (!usableClairicAnswer(value)) return null;
  const result = value["value"];
  if (typeof result !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(result)) return null;
  const parsed = new Date(result + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === result ? result : null;
}

function readClairicStatus(value: unknown): "pending" | "approved" | "paid" | null {
  if (!usableClairicAnswer(value)) return null;
  const result = value["value"];
  return result === "pending" || result === "approved" || result === "paid" ? result : null;
}

function missingCriticalFinancialFields(value: Readonly<Record<string, unknown>>): CriticalFinancialField[] {
  return CRITICAL_FINANCIAL_FIELDS.filter((field) => value[field] === null || value[field] === undefined);
}

type TextFinancialRecovery = Partial<Record<CriticalFinancialField, number>>;

function parseUniqueLabeledFinancialNumber(
  text: string,
  field: CriticalFinancialField,
  labelPattern: string,
): number | null {
  const linePattern = new RegExp("^\\s*(?:" + labelPattern + ")\\s*(?::|=|\\s)\\s*(.*?)\\s*$", "i");
  const matches: number[] = [];

  for (const line of text.split(/\r?\n/)) {
    const match = line.match(linePattern);
    if (!match?.[1]) continue;

    // Some invoice PDFs place a second table beside the tax summary (for
    // example, "Amount in Words"). Only inspect the first value cell after
    // the explicit label; unrelated adjacent-column text must not poison it.
    const valueCell = match[1].split(/\s{2,}|\t+/).map((cell) => cell.trim()).find(Boolean);
    const parsed = parseFallbackFinancialNumber(field, valueCell ?? match[1]);
    if (parsed !== null) matches.push(parsed);
  }

  // Repeated or conflicting labels are ambiguous; leave them to the model review.
  return matches.length === 1 ? matches[0] ?? null : null;
}

function splitInvoiceTableCells(line: string): string[] | null {
  if (line.includes("|")) return line.split("|").map((cell) => cell.trim());

  // preservePdfTextLayout can mix tabs (large column gaps) and two spaces
  // (moderate gaps) on the same PDF.js line. Split on both delimiters; only
  // ordinary single spaces inside labels such as "Unit Rate" stay intact.
  const alignedCells = line.trim().split(/(?:\t+|\s{2,})/);
  return alignedCells.length > 1 ? alignedCells.map((cell) => cell.trim()) : null;
}

function isInvoiceRowNumberHeader(cell: string): boolean {
  return /^(?:#|no\.?|sr\.?\s*(?:no\.?)?|item\s*no\.?)$/i.test(cell.trim());
}

function isDescriptionHeader(cell: string): boolean {
  return /\b(?:description|particulars)\b|^(?:item|goods(?:\s*\/\s*services)?|product|service)$/i.test(cell.trim());
}

function recoverSingleRowQuantityAndRate(text: string): TextFinancialRecovery {
  const lines = text.split(/\r?\n/);
  const candidateRows: Array<{ quantity: number; unitRate: number }> = [];
  let matchingHeaderCount = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const header = splitInvoiceTableCells(lines[index] ?? "");
    if (!header) continue;

    const quantityIndex = header.findIndex((cell) =>
      /^(?:qty\.?(?:\s*\([^)]*\))?|quantity(?:\s*\([^)]*\))?)$/i.test(cell)
    );
    const rateIndex = header.findIndex((cell) =>
      /^(?:unit\s*(?:rate|price)|rate\s+per\s+unit|price\s+per\s+unit)(?:\s*\([^)]*\))?$/i.test(cell)
    );
    if (quantityIndex < 0 || rateIndex < 0) continue;
    matchingHeaderCount += 1;

    const descriptionIndex = header.findIndex(isDescriptionHeader);
    const supportsWrappedDescription = descriptionIndex > 0 &&
      descriptionIndex < quantityIndex &&
      isInvoiceRowNumberHeader(header[0] ?? "");

    for (let rowIndex = index + 1; rowIndex < lines.length; rowIndex += 1) {
      const cells = splitInvoiceTableCells(lines[rowIndex] ?? "");
      if (!cells) continue;

      let quantityCellIndex = quantityIndex;
      let rateCellIndex = rateIndex;
      if (cells.length !== header.length) {
        // PDF.js omits empty cells. When the description wraps onto its own
        // line, the item row can contain every table value except that one
        // descriptive cell: "# | HSN/SAC | Qty | Rate | Amount".
        const isSingleWrappedDescription = supportsWrappedDescription &&
          cells.length === header.length - 1 &&
          /^\d{1,4}$/.test(cells[0] ?? "");
        if (!isSingleWrappedDescription) continue;
        if (descriptionIndex < quantityIndex) quantityCellIndex -= 1;
        if (descriptionIndex < rateIndex) rateCellIndex -= 1;
      }

      if (cells.length <= Math.max(quantityCellIndex, rateCellIndex)) continue;
      const quantity = parseFallbackFinancialNumber("quantity", cells[quantityCellIndex]);
      const unitRate = parseFallbackFinancialNumber("unitRate", cells[rateCellIndex]);
      if (quantity !== null && unitRate !== null) {
        candidateRows.push({ quantity, unitRate });
      }
    }
  }

  // Only trust a single clearly column-labelled item row. Never aggregate rows.
  if (matchingHeaderCount !== 1 || candidateRows.length !== 1) return {};
  return {
    quantity: candidateRows[0]?.quantity,
    unitRate: candidateRows[0]?.unitRate,
  };
}

function recoverCriticalFinancialFieldsFromText(
  text: string,
  missingFields: readonly CriticalFinancialField[],
): TextFinancialRecovery {
  if (!text.trim() || missingFields.length === 0) return {};
  const recovered: TextFinancialRecovery = {};
  const labels: Record<CriticalFinancialField, string> = {
    quantity: "(?:qty|quantity)",
    unitRate: "(?:unit\\s*(?:rate|price)|rate\\s+(?:per|/)\\s+unit|price\\s+(?:per|/)\\s+unit)",
    amount: "(?:grand\\s+total|invoice\\s+total|total\\s+(?:amount|payable|due)|total)",
    subtotal: "(?:(?:taxable\\s+(?:value|amount))|(?:taxable\\s+)?sub\\s*total)",
    gstAmount: "(?:(?:total\\s+)?(?:gst|vat|tax|sales\\s+tax)(?:\\s*(?:\\(\\s*\\d+(?:\\.\\d+)?\\s*%\\s*\\)|@\\s*\\d+(?:\\.\\d+)?\\s*%))?(?:\\s+(?:amount|value|total))?)",
  };

  for (const field of missingFields) {
    const value = parseUniqueLabeledFinancialNumber(text, field, labels[field]);
    if (value !== null) recovered[field] = value;
  }

  if (missingFields.includes("quantity") || missingFields.includes("unitRate")) {
    const rowValues = recoverSingleRowQuantityAndRate(text);
    if (recovered.quantity === undefined && rowValues.quantity !== undefined) {
      recovered.quantity = rowValues.quantity;
    }
    if (recovered.unitRate === undefined && rowValues.unitRate !== undefined) {
      recovered.unitRate = rowValues.unitRate;
    }
  }

  return recovered;
}

function parseVisualAmountText(value: unknown): number | null {
  // Accept only one bounded currency/number token from the image-only vision response.
  if (typeof value !== "string") return null;
  const text = value.trim();
  // A field-level transcription must be one bounded monetary token, not prose
  // or a line containing multiple candidate totals.
  if (!text || text.length > 64) return null;
  return parseFallbackFinancialNumber("amount", text);
}

function parseFallbackFinancialNumber(
  field: CriticalFinancialField,
  value: unknown,
): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  let text = value.trim();
  if (!text) return null;

  // Quantity may include a printed unit suffix. Accept only common unit labels;
  // reject prose such as "about five" rather than treating any string as a value.
  if (field === "quantity") {
    const match = text.match(/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}|\d+)(?:\.\d+)?)(?:\s*(?:units?|nos?\.?|pcs?\.?|pieces?|each))?$/i);
    if (!match) return null;
    const parsed = Number(match[1].replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Monetary recovery accepts explicit currency decorations, not arbitrary prose.
  text = text
    .replace(/^(?:(?:INR|USD|EUR|GBP|CAD|AUD|JPY|RS\.?)\s*|[₹$€£]\s*)/i, "")
    .replace(/\s*(?:INR|USD|EUR|GBP|CAD|AUD|JPY)\s*$/i, "")
    .trim();

  const parenthesizedNegative = /^\(.*\)$/.test(text);
  if (parenthesizedNegative) text = text.slice(1, -1).trim();
  const numericPattern = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}|\d+)(?:\.\d+)?$/;
  if (!numericPattern.test(text)) return null;

  // Keep ambiguous three-decimal monetary strings null, matching the app's
  // locale-aware amount normalization rather than guessing decimal vs grouping.
  if (/^\d+\.\d{3}$/.test(text.replace(/,/g, ""))) return null;

  const parsed = Number(text.replace(/,/g, "")) * (parenthesizedNegative ? -1 : 1);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readBoundedText(
  source: { readonly body: ReadableStream<Uint8Array> | null; readonly headers: Headers },
  limit: number,
): Promise<string> {
  const declaredLength = Number(source.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) throw new Error("too large");
  if (!source.body) throw new Error("empty");
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const text = await readBoundedText(response, limit);
  return JSON.parse(text);
}

function readCloudflareProviderCode(value: unknown): number | null {
  if (!isRecord(value) || !Array.isArray(value["errors"])) return null;
  for (const error of value["errors"].slice(0, 8)) {
    if (!isRecord(error)) continue;
    const rawCode = error["code"];
    const code = typeof rawCode === "number"
      ? rawCode
      : typeof rawCode === "string" && /^\d{1,8}$/.test(rawCode)
        ? Number(rawCode)
        : null;
    if (code !== null && Number.isSafeInteger(code) && code > 0 && code <= 99_999_999) {
      return code;
    }
  }
  return null;
}

function classifyCloudflareProviderFailure(
  status: number,
  providerCode: number | null,
): ProviderFailureClass {
  if (status === 429 && providerCode === 3036) return "daily_quota_exhausted";
  if (status === 429 && providerCode === 3040) return "transient_capacity";
  if (status === 429) return "rate_limit_unclassified";
  if (status === 401 || status === 403) return "authentication_or_permission";
  return "provider_error";
}

function boundedRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter === null) return 250;
  const trimmed = retryAfter.trim();
  if (!trimmed) return null;
  const seconds = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : null;
  const delayMs = seconds === null ? Date.parse(trimmed) - Date.now() : seconds * 1_000;
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 2_000) return null;
  return Math.ceil(delayMs);
}

function readSafeModelUsage(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const result = isRecord(value["result"]) ? value["result"] : value;
  const usage = isRecord(result["usage"])
    ? result["usage"]
    : isRecord(value["usage"])
      ? value["usage"]
      : null;
  if (!usage) return {};
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["stateTokens", "state_tokens"],
    ["imageTokens", "image_tokens"],
    ["schemaTokens", "schema_tokens"],
    ["inputTokens", "input_tokens"],
    ["outputTokens", "output_tokens"],
    ["passes", "passes"],
    ["promptTokens", "prompt_tokens"],
    ["completionTokens", "completion_tokens"],
    ["totalTokens", "total_tokens"],
  ];
  const safeUsage: Record<string, number> = {};
  for (const [outputName, sourceName] of fields) {
    const counter = usage[sourceName];
    if (typeof counter === "number" && Number.isSafeInteger(counter) && counter >= 0 && counter <= 1_000_000_000) {
      safeUsage[outputName] = counter;
    }
  }
  return safeUsage;
}

function readCompletionContent(value: unknown): string | null {
  if (!isRecord(value) || !Array.isArray(value.choices)) return null;
  const first = value.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;
  const content = first.message.content;
  if (typeof content === "string") return content.length <= 60_000 ? content : null;
  if (Array.isArray(content)) {
    const text = content.filter(isRecord).map((part) => part.text)
      .filter((part): part is string => typeof part === "string").join("");
    return text.length > 0 && text.length <= 60_000 ? text : null;
  }
  return null;
}

function constantTimeEqual(actual: string, expected: string): boolean {
  if (actual.length === 0 || actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function json(value: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  new Headers(extraHeaders).forEach((headerValue, name) => headers.set(name, headerValue));
  return new Response(JSON.stringify(value), { status, headers });
}
