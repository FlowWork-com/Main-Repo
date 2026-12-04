export type InvoiceProxyEnvironment = Readonly<Record<string, string | undefined>>;

type ExtractInput = {
  readonly text: string;
  readonly images: readonly string[];
  readonly instructions: string;
};

const PROVIDER = "cloudflare-workers-ai";
const BASE_URL = "https://api.cloudflare.com/client/v4";
const MODEL_ID = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_CHARS = 50_000;
const MAX_IMAGE_CHARS = 2_500_000;
const MAX_RESPONSE_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 55_000;

type SafeFailure = {
  readonly event: "invoice_extraction_proxy_failure";
  readonly provider: typeof PROVIDER;
  readonly diagnosticId: string;
  readonly stage: "configuration" | "authentication" | "request_validation" | "provider_request" | "provider_response";
  readonly code: string;
  readonly httpStatus?: number;
  readonly durationMs: number;
};

export function createInvoiceExtractionProxyHandler(
  env: InvoiceProxyEnvironment,
  fetcher: typeof fetch = fetch,
  logger: (entry: SafeFailure) => void = (entry) => console.error("[invoice-proxy] " + JSON.stringify(entry)),
) {
  return async (request: Request): Promise<Response> => {
    const diagnosticId = crypto.randomUUID();
    const startedAt = performance.now();
    let stage: SafeFailure["stage"] = "configuration";
    let httpStatus: number | undefined;

    const fail = (status: number, code: string) => {
      const entry: SafeFailure = {
        event: "invoice_extraction_proxy_failure",
        provider: PROVIDER,
        diagnosticId,
        stage,
        code,
        ...(httpStatus === undefined ? {} : { httpStatus }),
        durationMs: Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10),
      };
      try { logger(entry); } catch { /* logging must not mask the safe response */ }
      return json({ error: code, diagnosticId }, status);
    };

    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

    const proxyToken = env.FLOWWORK_INVOICE_PROXY_TOKEN?.trim();
    const apiKey = env.FLOWWORK_INVOICE_API_KEY?.trim();
    const accountId = env.FLOWWORK_INVOICE_ACCOUNT_ID?.trim();
    const modelId = env.FLOWWORK_INVOICE_MODEL?.trim();
    const baseUrl = env.FLOWWORK_INVOICE_BASE_URL?.trim().replace(/\/+$/, "");
    if (!proxyToken || proxyToken.length < 32 || !apiKey || apiKey.length > 4096 ||
        !accountId || !/^[a-f0-9]{32}$/i.test(accountId) ||
        modelId !== MODEL_ID || baseUrl !== BASE_URL) {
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

    stage = "provider_request";
    const endpoint = BASE_URL + "/accounts/" + accountId + "/ai/v1/chat/completions";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          headers: {
            authorization: "Bearer " + apiKey,
            "cf-aig-gateway-id": "default",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: MODEL_ID,
            max_tokens: 1800,
            temperature: 0.1,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: input.instructions },
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Extract one invoice. Return JSON with invoiceNumber, date (YYYY-MM-DD if clear), vendor, description, quantity (printed quantity/qty), unitRate (printed unit price/rate, as a number), billedTo (customer name under Bill To/Billed To/Invoice To, including address if shown), dueDate (printed due date, YYYY-MM-DD if clear), amount (grand total, not balance due), currency (ISO 4217), subtotal, gstAmount (total tax), category, status (pending, approved, or paid). Use null for missing or ambiguous fields. Document text:\\n" + input.text,
                  },
                  ...input.images.map((url) => ({ type: "image_url", image_url: { url } })),
                ],
              },
            ],
          }),
          signal: controller.signal,
        });
      } catch {
        return fail(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? "PROVIDER_TIMEOUT" : "PROVIDER_NETWORK_ERROR");
      }

      httpStatus = response.status;
      stage = "provider_response";
      if (!response.ok) {
        if (response.status === 429) return fail(429, "PROVIDER_RATE_LIMITED");
        if (response.status === 401 || response.status === 403) return fail(502, "PROVIDER_UNAUTHORIZED");
        return fail(502, "PROVIDER_HTTP_ERROR");
      }

      let envelope: unknown;
      try {
        envelope = await readBoundedJson(response, MAX_RESPONSE_BYTES);
      } catch {
        return fail(502, "PROVIDER_INVALID_RESPONSE");
      }
      const content = readCompletionContent(envelope);
      if (!content) return fail(502, "PROVIDER_EMPTY_CONTENT");

      let extracted: unknown;
      try { extracted = JSON.parse(content); } catch { return fail(502, "PROVIDER_INVALID_MODEL_JSON"); }
      if (!isRecord(extracted)) return fail(502, "PROVIDER_INVALID_MODEL_SHAPE");
      return json(extracted, 200);
    } finally {
      clearTimeout(timeout);
    }
  };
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

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
