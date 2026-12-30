import { assertEquals, assertNotEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createInvoiceExtractionProxyHandler } from "./handler.ts";

const token = "a".repeat(64);
const environment = {
  FLOWWORK_INVOICE_PROXY_TOKEN: token,
  FLOWWORK_INVOICE_API_KEY: "cloudflare-test-token",
  FLOWWORK_INVOICE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  FLOWWORK_INVOICE_MODEL: "@cf/meta/llama-4-scout-17b-16e-instruct",
  FLOWWORK_INVOICE_BASE_URL: "https://api.cloudflare.com/client/v4",
};
const input = {
  text: "Invoice # 123\nVendor: Synthetic Supply\nDescription: Office stationery\nDate: 2026-11-01\nCurrency: INR\nTotal ₹1,200",
  images: ["data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=="],
  instructions: "Extract invoice fields exactly. Do not guess missing values.",
};
const simpleInput = {
  ...input,
  text: input.text + "\\nNotes: Standard office supply purchase. No special payment, tax, or currency arrangements. " +
    "Routine purchase reference. ".repeat(18),
};

function textAnswer(value: string, state: string) {
  const start = state.indexOf(value);
  return { type: "text", p_null: 0.001, confidence: 0.999, span: [start, start + value.length], value };
}
function scalarAnswer(type: string, value: unknown) {
  return { type, p_null: 0.001, confidence: 0.999, value };
}
function clairicEnvelope(state: string) {
  return {
    success: true,
    result: {
      model: "clairic-27b",
      truncated: false,
      answers: {
        invoiceNumber: textAnswer("123", state),
        date: scalarAnswer("date", "2026-11-01"),
        vendor: textAnswer("Synthetic Supply", state),
        description: textAnswer("Office stationery", state),
        quantity: scalarAnswer("number", 3),
        unitRate: scalarAnswer("number", 400),
        billedTo: { type: "text", p_null: 1, value: null },
        dueDate: scalarAnswer("date", null),
        amount: scalarAnswer("number", 1200),
        currency: textAnswer("INR", state),
        subtotal: scalarAnswer("number", 1000),
        gstAmount: scalarAnswer("number", 200),
        visualQuantity: { type: "number", p_null: 1, confidence: 0, value: null },
        visualUnitRate: { type: "number", p_null: 1, confidence: 0, value: null },
        visualAmount: { type: "number", p_null: 1, confidence: 0, value: null },
        visualSubtotal: { type: "number", p_null: 1, confidence: 0, value: null },
        visualGstAmount: { type: "number", p_null: 1, confidence: 0, value: null },
        status: scalarAnswer("enum", "pending"),
      },
      usage: {
        state_tokens: 900,
        image_tokens: 640,
        schema_tokens: 180,
        input_tokens: 1_720,
        output_tokens: 120,
        passes: 6,
      },
    },
  };
}

Deno.test("rejects callers without the proxy token", async () => {
  const handler = createInvoiceExtractionProxyHandler(environment);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 401);
  assertEquals((await response.json()).error, "UNAUTHORIZED");
});

Deno.test("uses Clairic typed extraction and returns only normalized invoice fields", async () => {
  let capturedUrl = "";
  let capturedHeaders = new Headers();
  let capturedBody: Record<string, unknown> = {};
  const logs: unknown[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedHeaders = new Headers(init?.headers);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(capturedBody.state)));
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher, (entry) => logs.push(entry));
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 200);
  assertEquals(await response.json(), {
    invoiceNumber: "123",
    date: "2026-11-01",
    vendor: "Synthetic Supply",
    description: "Office stationery",
    quantity: 3,
    unitRate: 400,
    billedTo: null,
    dueDate: null,
    amount: 1200,
    currency: "INR",
    subtotal: 1000,
    gstAmount: 200,
    status: "pending",
    visualObservations: [],
  });
  assertEquals(capturedUrl, "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/@cf/cloudflare/clairic");
  assertEquals(capturedHeaders.get("authorization"), "Bearer cloudflare-test-token");
  assertEquals(capturedBody.model, "clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "full");
  assertEquals(response.headers.get("x-flowwork-ocr-model-selection-reason"), "weak_selectable_text");
  assertEquals(capturedBody.images, input.images);
  const fields = capturedBody.fields as Record<string, Record<string, unknown>>;
  assertEquals(fields["amount"]?.["source_only"], true);
  assertEquals(fields["visualAmount"]?.["source_only"], true);
  assertStringIncludes(String(fields["visualAmount"]?.["instructions"]), "VISUAL-ONLY");
  assertEquals(fields["date"]?.["source_only"], true);
  assertEquals((fields["status"]?.["enum"] as string[]).join(","), "pending,approved,paid");
  assertEquals(logs.length, 0);
});

Deno.test("records value-free Clairic usage and per-field completion diagnostics", async () => {
  const telemetry: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (_inputValue, init) => {
    const body = JSON.parse(String(init?.body));
    const envelope = clairicEnvelope(String(body.state));
    envelope.result.truncated = true;
    const billedTo = envelope.result.answers.billedTo as Record<string, unknown>;
    billedTo["complete"] = false;
    billedTo["decoder"] = { type: "span", code: "incomplete_answer" };
    const usage = envelope.result.usage as Record<string, unknown>;
    usage["output_tokens"] = -1;
    return Response.json(envelope);
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (event) => telemetry.push({ ...event }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(input),
  }));

  assertEquals(response.status, 200);
  const event = telemetry.find((entry) => entry.event === "invoice_extraction_completed");
  assertEquals(event?.truncated, true);
  assertEquals(event?.passes, 6);
  assertEquals(event?.usageStateTokens, 900);
  assertEquals(event?.usageImageTokens, 640);
  assertEquals(event?.usageSchemaTokens, 180);
  assertEquals(event?.usageInputTokens, 1_720);
  assertEquals(event?.usageOutputTokens, null);
  const fields = event?.primaryFieldDiagnostics as Record<
    string,
    Record<string, unknown>
  >;
  assertEquals(fields["billedTo"]?.["answerPresent"], true);
  assertEquals(fields["billedTo"]?.["complete"], false);
  assertEquals(fields["billedTo"]?.["decoderCode"], "incomplete_answer");
  assertEquals(fields["amount"]?.["pNull"], 0.001);
  assertEquals(fields["visualAmount"]?.["answerPresent"], true);

  const serialized = JSON.stringify(event);
  assertEquals(serialized.includes(input.text), false);
  assertEquals(serialized.includes(input.images[0]), false);
  assertEquals(serialized.includes("Synthetic Supply"), false);
});

Deno.test("prefers a high-confidence rendered-page total while preserving the visual observation", async () => {
  const visualInput = {
    ...input,
    text: "Invoice # 123\nSubtotal INR 40,000.00\nGrand Total INR 42,700.00",
  };
  const fetcher: typeof fetch = async (_inputValue, init) => {
    const body = JSON.parse(String(init?.body));
    const envelope = clairicEnvelope(String(body.state));
    const answers = envelope.result.answers as Record<string, unknown>;
    answers["amount"] = scalarAnswer("number", 42700);
    answers["visualAmount"] = scalarAnswer("number", 47200);
    return Response.json(envelope);
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(visualInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.amount, 47200);
  assertEquals(result.visualObservations.find((item: Record<string, unknown>) => item.field === "amount"), {
    field: "amount",
    value: 47200,
    confidence: 0.999,
    pNull: 0.001,
    pageNumber: null,
    source: "rendered_page_image",
  });
});

Deno.test("runs bounded visual recovery for image-only scans when primary visual fields are missing", async () => {
  const scannedInput = {
    ...input,
    text: "",
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = false;
      return Response.json(envelope);
    }
    return Response.json({
      result: {
        truncated: false,
        answers: {
          visualAmount: scalarAnswer("number", 1200),
        },
      },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(scannedInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(calls.length, 2);
  assertEquals(calls[1]?.body.state, [
    "VISUAL-ONLY RECOVERY PASS.",
    "Inspect only the rendered page image pixels supplied with this request.",
    "Ignore selectable PDF text, hidden text layers, prior model answers and all text extracted by other systems.",
    "Read only the printed financial values represented by the requested visual fields.",
    "Never calculate, derive, reconcile, or infer a value from another field.",
    "Return null for every absent, ambiguous, obscured or unreadable value.",
  ].join("\n"));
  assertEquals(result.amount, 1200);
  assertEquals(result.visualObservations.some((item: Record<string, unknown>) => item.field === "amount"), true);
});

Deno.test("omits image-only fields when no page images are supplied", async () => {
  const textOnlyInput = { ...input, images: [] };
  let capturedFields: Record<string, unknown> = {};
  const fetcher: typeof fetch = async (_inputValue, init) => {
    const body = JSON.parse(String(init?.body));
    capturedFields = body.fields as Record<string, unknown>;
    const envelope = clairicEnvelope(String(body.state));
    return Response.json(envelope);
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(textOnlyInput),
  }));
  assertEquals(response.status, 200);
  assertEquals((await response.json()).visualObservations, []);
  assertEquals(Object.keys(capturedFields).filter((field) => field.startsWith("visual")), []);
  assertEquals(typeof capturedFields["invoiceNumber"], "object");
  assertEquals(typeof capturedFields["quantity"], "object");
  assertEquals(typeof capturedFields["unitRate"], "object");
  assertEquals(typeof capturedFields["amount"], "object");
  assertEquals(typeof capturedFields["subtotal"], "object");
  assertEquals(typeof capturedFields["gstAmount"], "object");
  assertEquals(typeof capturedFields["status"], "object");
});

Deno.test("falls back to Llama 4 Scout only when the Clairic model is unavailable", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.includes("/ai/run/")) return new Response("model unavailable", { status: 404 });
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ invoiceNumber: "123", amount: 1200 }) } }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { invoiceNumber: "123", amount: 1200 });
  assertEquals(calls.length, 2);
  assertEquals(calls[0]?.body.model, "clairic");
  assertEquals(calls[1]?.body.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
});

Deno.test("does not log prompts, image data, or either token after provider failures", async () => {
  const logs: unknown[] = [];
  const fetcher: typeof fetch = async () => new Response("provider failure", { status: 503 });
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher, (entry) => logs.push(entry));
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 502);
  const serialized = JSON.stringify(logs);
  assertNotEquals(serialized.includes(input.text), true);
  assertNotEquals(serialized.includes(input.images[0]), true);
  assertNotEquals(serialized.includes(token), true);
  assertNotEquals(serialized.includes(environment.FLOWWORK_INVOICE_API_KEY), true);
  assertStringIncludes(serialized, "PROVIDER_HTTP_ERROR");
});

Deno.test("rejects malformed image data before making a provider request", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls += 1; return Response.json({}); };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify({ ...input, images: ["data:image/png;base64,abcd"] }),
  }));
  assertEquals(response.status, 400);
  assertEquals(calls, 0);
});

Deno.test("maps an upstream network failure to a safe 502", async () => {
  const fetcher: typeof fetch = async () => { throw new TypeError("private upstream detail"); };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 502);
  assertEquals((await response.json()).error, "PROVIDER_NETWORK_ERROR");
});

Deno.test("rejects uncertain Clairic values but accepts an explicit total from source text", async () => {
  const fetcher: typeof fetch = async (_inputValue, init) => {
    const body = JSON.parse(String(init?.body));
    const envelope = clairicEnvelope(String(body.state));
    envelope.result.answers.amount = { type: "number", p_null: 0.9, confidence: 0.1, value: 1200 };
    envelope.result.answers.quantity = { type: "number", p_null: 0.001, confidence: 0.99, value: "3" };
    envelope.result.answers.date = { type: "date", p_null: 0.001, confidence: 0.999, value: "2026-02-30" };
    return Response.json(envelope);
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.amount, 1200);
  assertEquals(result.quantity, null);
  assertEquals(result.date, null);
});

Deno.test("recovers a non-truncated missing field from a printed table row without another model call", async () => {
  const labeledInput = { ...input, text: "Invoice # 123\nQty | Unit Rate | Total\n3 | ₹400 | ₹1,200" };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      (envelope.result.answers.quantity as unknown as Record<string, unknown>)["complete"] = false;
      return Response.json(envelope);
    }
    return Response.json({
      result: {
        model: "clairic-27b",
        truncated: false,
        answers: { quantity: scalarAnswer("number", 3) },
        usage: { passes: 1 },
      },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(labeledInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.invoiceNumber, "123");
  assertEquals(result.vendor, "Synthetic Supply");
  assertEquals(result.amount, 1200);
  assertEquals(result.quantity, 3);
  assertEquals(result.unitRate, 400);
  assertEquals(calls.length, 1);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic");
});

Deno.test("recovers percentage-qualified GST from selectable text without a financial fallback call", async () => {
  for (const gstLine of [
    "GST (18%) INR 7,200.00",
    "GST @ 18% INR 7,200.00",
  ]) {
    const conflictInput = {
      ...input,
      text: [
        "Invoice # 204",
        "Subtotal INR 40,000.00",
        gstLine,
        "Grand Total INR 42,700.00",
        "Notes: Standard commercial invoice; delivery and service terms are agreed separately. ".repeat(6),
      ].join("\n"),
    };
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const telemetry: Record<string, unknown>[] = [];
    const fetcher: typeof fetch = async (inputValue, init) => {
      const url = String(inputValue);
      const body = JSON.parse(String(init?.body));
      calls.push({ url, body });
      if (calls.length === 1) {
        const envelope = clairicEnvelope(String(body.state));
        envelope.result.truncated = true;
        const answers = envelope.result.answers as Record<string, unknown>;
        answers["amount"] = scalarAnswer("number", 42700);
        answers["subtotal"] = scalarAnswer("number", 40000);
        answers["gstAmount"] = {
          ...scalarAnswer("number", null),
          p_null: 1,
          confidence: 0,
        };
        return Response.json(envelope);
      }
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: { content: JSON.stringify({ visualAmount: "₹47,200.00" }) },
        }],
      });
    };
    const handler = createInvoiceExtractionProxyHandler(
      environment,
      fetcher,
      undefined,
      (event) => telemetry.push({ ...event }),
    );
    const response = await handler(new Request("https://proxy.test/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-flowwork-invoice-proxy-token": token,
      },
      body: JSON.stringify(conflictInput),
    }));

    assertEquals(response.status, 200);
    const result = await response.json();
    assertEquals(result.gstAmount, 7200);
    assertEquals(result.amount, 42700);
    assertEquals(calls.length, 2);
    assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
    const retryMessages = calls[1]?.body.messages as Array<{
      role: string;
      content: Array<{ type: string; text?: string }>;
    }>;
    const visualPrompt = retryMessages?.find((message) => message.role === "user")
      ?.content.find((part) => part.type === "text")?.text ?? "";
    assertStringIncludes(visualPrompt, "VISUAL-ONLY SINGLE-FIELD INVOICE OCR");
    assertEquals(visualPrompt.includes("GST (18%)"), false);
    assertEquals(visualPrompt.includes("Document text"), false);
    const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
    assertEquals(completion?.textRecoveredFinancialFields, ["gstAmount"]);
    assertEquals(completion?.fallbackRecoveryAttempted, false);
    assertEquals(completion?.fallbackRecoveredFinancialFields, []);
    assertEquals(telemetry.some((event) => event.callRole === "financial_fallback"), false);
    const visualAmount = result.visualObservations.find(
      (item: Record<string, unknown>) => item.field === "amount",
    );
    assertEquals(visualAmount?.value, 47200);
    assertEquals(visualAmount?.confidence, null);
    assertEquals(visualAmount?.pNull, null);
  }
});

Deno.test("normalizes numeric fallback strings and rejects prose when source text has no matching labels", async () => {
  const fallbackInput = {
    ...input,
    text: "Invoice # 123\nVendor: Synthetic Supply\nDescription: Office stationery",
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.includes("/ai/run/")) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = true;
      (envelope.result.answers.quantity as unknown as Record<string, unknown>)["complete"] = false;
      (envelope.result.answers.unitRate as unknown as Record<string, unknown>)["complete"] = false;
      (envelope.result.answers.amount as unknown as Record<string, unknown>)["complete"] = false;
      return Response.json(envelope);
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            quantity: "3 units",
            unitRate: "₹400.00",
            amount: "about INR 1,200",
          }),
        },
      }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(fallbackInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.quantity, 3);
  assertEquals(result.unitRate, 400);
  assertEquals(result.amount, null);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
  assertEquals(calls[1]?.body.max_tokens, 512);
});

Deno.test("routes printed subtotal-plus-tax contradictions through one image-only visual total transcription", async () => {
  const conflictInput = {
    ...input,
    text: [
      "Invoice # 204",
      "Subtotal INR 40,000.00",
      "GST (18%) INR 7,200.00",
      "Grand Total INR 42,700.00",
      "Notes: Standard commercial invoice; delivery and service terms are agreed separately. ".repeat(6),
    ].join("\n"),
  };
  if (conflictInput.text.length <= 250) throw new Error("Conflict-routing test must not enter the weak-selectable-text route.");
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const telemetry: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });

    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      const answers = envelope.result.answers as Record<string, unknown>;
      answers["amount"] = scalarAnswer("number", 42700);
      answers["subtotal"] = scalarAnswer("number", 40000);
      answers["gstAmount"] = scalarAnswer("number", 7200);
      answers["visualQuantity"] = scalarAnswer("number", 5);
      return Response.json(envelope);
    }

    return Response.json({
      choices: [{
        finish_reason: "stop",
        message: { content: JSON.stringify({ visualAmount: "₹47,200.00" }) },
      }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (event) => telemetry.push({ ...event }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(conflictInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic");
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
  assertEquals(calls[1]?.body.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assertEquals(calls[1]?.body.max_tokens, 160);
  const messages = calls[1]?.body.messages as Array<{
    role: string;
    content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
  }>;
  const userParts = messages?.find((message) => message.role === "user")?.content ?? [];
  const retryPrompt = userParts.find((part) => part.type === "text")?.text ?? "";
  assertStringIncludes(retryPrompt, "VISUAL-ONLY SINGLE-FIELD INVOICE OCR");
  assertEquals(retryPrompt.includes("42,700"), false);
  assertEquals(retryPrompt.includes("Document text"), false);
  assertEquals(userParts.some((part) => part.type === "image_url"), true);
  assertEquals(
    userParts.find((part) => part.type === "image_url")?.image_url?.url,
    input.images[0],
  );

  // The image transcription remains unverified evidence and cannot overwrite
  // the selectable-text extraction candidate.
  assertEquals(result.amount, 42700);
  const visualAmount = result.visualObservations.find(
    (item: Record<string, unknown>) => item.field === "amount",
  );
  assertEquals(visualAmount?.value, 47200);
  assertEquals(visualAmount?.source, "rendered_page_image");
  assertEquals(visualAmount?.confidence, null);
  assertEquals(visualAmount?.pNull, null);

  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.visualRecoveryAttempted, false);
  assertEquals(completion?.visualRecoveryOutcome, "captured_unverified_observation_after_single_field_vision_retry");
  assertEquals(completion?.visualAmountRetryAttempted, true);
  assertEquals(completion?.visualAmountRetryModel, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assertEquals(completion?.visualAmountRetryHttpStatus, 200);
  assertEquals(completion?.visualAmountRetryOutcome, "observation_captured_unverified");
  assertEquals(completion?.visualAmountRetryTruncated, false);
  assertEquals(completion?.visualRecoveryReturnedFields, ["amount"]);
  assertEquals(completion?.visualRecoveryFieldDiagnostics, { amount: "unverified_visual_observation" });
  assertEquals(JSON.stringify(completion).includes("47,200"), false);
  assertEquals(JSON.stringify(completion).includes("47200"), false);
});

Deno.test("accepts the documented top-level Clairic answers shape during visual recovery", async () => {
  const conflictInput = {
    ...input,
    text: "Image-only invoice recovery.",
  };
  const calls: string[] = [];
  const telemetry: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    calls.push(String(inputValue));
    const body = JSON.parse(String(init?.body));
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      const answers = envelope.result.answers as Record<string, unknown>;
      answers["amount"] = scalarAnswer("number", 42700);
      answers["subtotal"] = scalarAnswer("number", 40000);
      answers["gstAmount"] = scalarAnswer("number", 7200);
      answers["visualQuantity"] = scalarAnswer("number", 5);
      return Response.json(envelope);
    }
    return Response.json({
      model: "clairic-27b",
      truncated: false,
      answers: {
        visualUnitRate: scalarAnswer("number", 8000),
        visualAmount: scalarAnswer("number", 47200),
        visualSubtotal: scalarAnswer("number", 40000),
        visualGstAmount: scalarAnswer("number", 7200),
      },
      usage: { passes: 1 },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (event) => telemetry.push({ ...event }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(conflictInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(calls.length, 2);
  assertEquals(result.visualObservations.find((item: Record<string, unknown>) => item.field === "amount")?.value, 47200);
  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.visualRecoveryOutcome, "accepted_fields");
  assertEquals(completion?.visualRecoveryResponseKeys, ["answers", "model", "truncated", "usage"]);
  assertEquals(completion?.visualRecoveryAnswerKeys, [
    "visualAmount",
    "visualGstAmount",
    "visualSubtotal",
    "visualUnitRate",
  ]);
  assertEquals(completion?.visualRecoveryReturnedFields, ["unitRate", "amount", "subtotal", "gstAmount"]);
});

Deno.test("records per-field visual recovery rejection reasons without logging extracted values", async () => {
  const conflictInput = {
    ...input,
    text: "Image-only invoice recovery.",
  };
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const fetcher: typeof fetch = async (inputValue, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body));
    if (calls === 1) {
      const envelope = clairicEnvelope(String(body.state));
      const answers = envelope.result.answers as Record<string, unknown>;
      answers["amount"] = scalarAnswer("number", 42700);
      answers["subtotal"] = scalarAnswer("number", 40000);
      answers["gstAmount"] = scalarAnswer("number", 7200);
      answers["visualQuantity"] = scalarAnswer("number", 5);
      return Response.json(envelope);
    }
    return Response.json({
      success: true,
      result: {
        truncated: true,
        answers: {
          visualUnitRate: { ...scalarAnswer("number", 8000), p_null: 0.35 },
          visualAmount: { ...scalarAnswer("number", 47200), complete: false },
          visualSubtotal: { ...scalarAnswer("number", 40000), valid: false },
        },
      },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (event) => telemetry.push({ ...event }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(conflictInput),
  }));

  assertEquals(response.status, 200);
  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.visualRecoveryOutcome, "no_fields_accepted");
  assertEquals(completion?.visualRecoveryHttpStatus, 200);
  assertEquals(completion?.visualRecoveryTruncated, true);
  assertEquals(completion?.visualRecoveryFieldDiagnostics, {
    unitRate: "confidence_rejected",
    amount: "answer_incomplete",
    subtotal: "answer_invalid",
    gstAmount: "answer_missing_or_not_object",
  });
  assertEquals(completion?.visualRecoveryFieldPNull, { unitRate: 0.35 });
  assertEquals(Object.hasOwn(completion ?? {}, "visualRecoveryRawResponse"), false);
});


Deno.test("rejects ambiguous generated visual totals and preserves the selectable-text amount", async () => {
  const conflictInput = {
    ...input,
    text: [
      "Invoice # 204",
      "Subtotal INR 40,000.00",
      "GST (18%) INR 7,200.00",
      "Grand Total INR 42,700.00",
      "Notes: Standard commercial invoice; delivery and service terms are agreed separately. ".repeat(6),
    ].join("\n"),
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const telemetry: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(inputValue), body });
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      const answers = envelope.result.answers as Record<string, unknown>;
      answers["amount"] = scalarAnswer("number", 42700);
      answers["subtotal"] = scalarAnswer("number", 40000);
      answers["gstAmount"] = scalarAnswer("number", 7200);
      answers["visualQuantity"] = scalarAnswer("number", 5);
      return Response.json(envelope);
    }
    return Response.json({
      choices: [{
        finish_reason: "stop",
        message: { content: JSON.stringify({ visualAmount: "₹47,200 / ₹42,700" }) },
      }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (event) => telemetry.push({ ...event }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(conflictInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(calls.length, 2);
  assertEquals(result.amount, 42700);
  assertEquals(
    result.visualObservations.some((item: Record<string, unknown>) => item.field === "amount"),
    false,
  );
  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.visualAmountRetryAttempted, true);
  assertEquals(completion?.visualAmountRetryModel, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assertEquals(completion?.visualAmountRetryOutcome, "text_value_not_unambiguous_money");
  assertEquals(completion?.visualAmountRetryHttpStatus, 200);
  assertEquals(completion?.visualRecoveryReturnedFields, []);
  assertEquals(JSON.stringify(completion).includes("47,200"), false);
  assertEquals(JSON.stringify(completion).includes("47200"), false);
});

Deno.test("does not mistake tax and totals summary rows for multiple invoice items", async () => {
  const singleItemWithSummary = {
    ...input,
    images: [],
    text: [
      "Invoice # 123",
      "Description\tQty\tUnit Rate\tAmount",
      "Office stationery\t4\t250.00\t1,000.00",
      "Subtotal\t1,000.00",
      "CGST\t9.00\t90.00",
      "SGST\t9.00\t90.00",
      "Other adjustment\t0.00\t0.00",
      "Grand Total\t1,180.00",
    ].join("\n"),
  };
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(capturedBody.state)));
  };
  const telemetry: Record<string, unknown>[] = [];
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(singleItemWithSummary),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic-flash");
  assertEquals(capturedBody.model, "clairic-flash");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "fast");
  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.modelSelectionReason, "clear_single_document");
});

Deno.test("routes verbose single-page invoices to Flash before guarded financial promotion", async () => {
  const verboseSinglePage = {
    ...simpleInput,
    images: input.images,
    text: simpleInput.text + " Routine administrative note. ".repeat(220),
  };
  if (verboseSinglePage.text.length <= 5_000) {
    throw new Error("The verbose single-page fixture must exceed the long-text routing threshold.");
  }
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const telemetry: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(capturedBody.state)));
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(verboseSinglePage),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic-flash");
  assertEquals(capturedBody.model, "clairic-flash");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "fast");
  const completion = telemetry.find((event) => event.event === "invoice_extraction_completed");
  assertEquals(completion?.modelSelectionReason, "single_page_verbose_text");
  assertEquals(completion?.recoveryAttempted, false);
});

Deno.test("keeps the full Clairic route for verbose text spanning multiple PDF pages", async () => {
  const verboseMultiPage = {
    ...simpleInput,
    images: [input.images[0] as string],
    text: [
      "--- PDF PAGE 1 ---",
      simpleInput.text + " Administrative page-one detail. ".repeat(120),
      "--- PDF PAGE 2 ---",
      "Continuation of invoice terms and item notes. ".repeat(120),
    ].join("\n"),
  };
  if (verboseMultiPage.text.length <= 5_000) {
    throw new Error("The verbose multi-page fixture must exceed the long-text routing threshold.");
  }
  let capturedUrl = "";
  const handler = createInvoiceExtractionProxyHandler(environment, async (inputValue, init) => {
    capturedUrl = String(inputValue);
    const body = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(body.state)));
  });
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(verboseMultiPage),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "full");
});

Deno.test("keeps the full Clairic route for long text without page-image evidence", async () => {
  const verboseTextOnly = {
    ...simpleInput,
    images: [],
    text: simpleInput.text + " Extended source notes. ".repeat(240),
  };
  if (verboseTextOnly.text.length <= 5_000) {
    throw new Error("The text-only fixture must exceed the long-text routing threshold.");
  }
  let capturedUrl = "";
  const handler = createInvoiceExtractionProxyHandler(environment, async (inputValue, init) => {
    capturedUrl = String(inputValue);
    const body = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(body.state)));
  });
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(verboseTextOnly),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "full");
});

Deno.test("keeps the full Clairic route for four actual labelled invoice item rows", async () => {
  const multiItemInvoice = {
    ...input,
    images: [],
    text: [
      "Invoice # 123",
      "Description\tQty\tUnit Rate\tAmount",
      "Office paper\t4\t250.00\t1,000.00",
      "Pens\t6\t20.00\t120.00",
      "Folders\t3\t80.00\t240.00",
      "Ink cartridges\t2\t450.00\t900.00",
      "Subtotal\t2,260.00",
      "Grand Total\t2,260.00",
    ].join("\n"),
  };
  let capturedUrl = "";
  const handler = createInvoiceExtractionProxyHandler(environment, async (inputValue, init) => {
    capturedUrl = String(inputValue);
    const body = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(body.state)));
  });
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flowwork-invoice-proxy-token": token,
    },
    body: JSON.stringify(multiItemInvoice),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "full");
});

Deno.test("routes clear single-document invoices to Flash even with the legacy model configuration", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(capturedBody.state)));
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(simpleInput),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic-flash");
  assertEquals(capturedBody.model, "clairic-flash");
  assertEquals(response.headers.get("x-flowwork-ocr-provider"), "cloudflare-workers-ai");
  assertEquals(response.headers.get("x-flowwork-ocr-primary-model"), "clairic-flash");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "fast");
  assertEquals(response.headers.get("x-flowwork-ocr-llama-fallback-used"), "false");
  assertEquals(Number(response.headers.get("x-flowwork-ocr-proxy-duration-ms")) >= 0, true);
  for (const header of [
    "x-flowwork-ocr-primary-duration-ms",
    "x-flowwork-ocr-financial-recovery-duration-ms",
    "x-flowwork-ocr-visual-recovery-duration-ms",
    "x-flowwork-ocr-visual-amount-retry-duration-ms",
    "x-flowwork-ocr-llama-fallback-duration-ms",
  ]) {
    const value = response.headers.get(header);
    assertEquals(value !== null && /^\d+$/.test(value) && Number(value) <= 60_000, true);
  }
  const headerText = [...response.headers.entries()].map(([key, value]) => key + ":" + value).join("\\n");
  assertEquals(headerText.includes(input.text), false);
});

Deno.test("routes commercial and tax edge cases to full Clairic", async () => {
  const complexInput = {
    ...simpleInput,
    text: simpleInput.text + "\\nReverse charge applies; withholding TDS is recorded separately.",
  };
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(capturedBody.state)));
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(complexInput),
  }));

  assertEquals(response.status, 200);
  assertStringIncludes(capturedUrl, "/ai/run/@cf/cloudflare/clairic");
  assertEquals(capturedBody.model, "clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-provider"), "cloudflare-workers-ai");
  assertEquals(response.headers.get("x-flowwork-ocr-primary-model"), "clairic");
  assertEquals(response.headers.get("x-flowwork-ocr-model-route"), "full");
});

Deno.test("promotes non-truncated uncertain Flash financial fields to full Clairic", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = false;
      (envelope.result.answers.unitRate as unknown as Record<string, unknown>)["complete"] = false;
      return Response.json(envelope);
    }
    return Response.json({
      result: {
        model: "clairic-27b",
        truncated: false,
        answers: { unitRate: scalarAnswer("number", 400) },
        usage: { passes: 1 },
      },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(simpleInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.quantity, 3);
  assertEquals(result.unitRate, 400);
  assertEquals(result.amount, 1200);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic-flash");
  assertEquals(calls[0]?.body.model, "clairic-flash");
  assertStringIncludes(calls[1]?.url ?? "", "/ai/run/@cf/cloudflare/clairic");
  assertEquals(calls[1]?.body.model, "clairic");
  assertEquals(Object.keys(calls[1]?.body.fields as Record<string, unknown>), ["unitRate"]);
});

Deno.test("promotes borderline Flash p_null scores for critical financial values", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (calls.length === 1) {
      const envelope = clairicEnvelope(String(body.state));
      (envelope.result.answers.unitRate as unknown as Record<string, unknown>)["p_null"] = 0.35;
      return Response.json(envelope);
    }
    return Response.json({
      result: {
        model: "clairic-27b",
        truncated: false,
        answers: { unitRate: scalarAnswer("number", 400) },
        usage: { passes: 1 },
      },
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(simpleInput),
  }));

  assertEquals(response.status, 200);
  assertEquals((await response.json()).unitRate, 400);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic-flash");
  assertStringIncludes(calls[1]?.url ?? "", "/ai/run/@cf/cloudflare/clairic");
});

Deno.test("recovers a wrapped-description table row and adjacent tax summary from selectable PDF text", async () => {
  const textRichInput = {
    ...simpleInput,
    text: [
      "Invoice # 123",
      "Vendor: Synthetic Supply",
      "Date: 2026-11-01",
      "Currency: INR",
      "ITEM DETAILS",
      "#\tDescription of Goods / Services\tHSN/SAC  Qty  Unit Rate\tAmount",
      "       Business-grade 24-port",
      "  1\t8517  5 Nos.\tINR 8,000.00\tINR 40,000.00",
      "       managed network switches",
      "TAX SUMMARY",
      "Taxable value          INR 40,000.00                                       Indian Rupees Forty-Seven Thousand Two Hundred",
      "CGST @ 9%                INR 3,600.00",
      "SGST @ 9%                INR 3,600.00",
      "Total tax                INR 7,200.00",
      "Grand total       INR 47,200.00",
    ].join("\n"),
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    const envelope = clairicEnvelope(String(body.state));
    envelope.result.truncated = true;
    const incompleteFields = ["quantity", "unitRate", "amount", "subtotal", "gstAmount"] as const;
    for (const field of incompleteFields) {
      (envelope.result.answers[field] as unknown as Record<string, unknown>)["complete"] = false;
    }
    return Response.json(envelope);
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(textRichInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  // The mixed-delimiter row explicitly prints quantity 5 and unit rate INR 8,000.
  // The invoice total, taxable value, and GST total come from their printed summary labels.
  assertEquals(result.quantity, 5);
  assertEquals(result.unitRate, 8000);
  assertEquals(result.amount, 47200);
  assertEquals(result.subtotal, 40000);
  assertEquals(result.gstAmount, 7200);
  assertEquals(calls.length, 1);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic-flash");
});

Deno.test("does not infer critical financial values from multi-row tables, balance due, or tax rates", async () => {
  const ambiguousInput = {
    ...simpleInput,
    text: [
      "Invoice # 123",
      "Qty  Unit Rate  Line Total",
      "3  ₹400.00  ₹1,200.00",
      "2  ₹500.00  ₹1,000.00",
      "Balance Due: ₹2,200.00",
      "GST Rate: 18%",
      "Routine office supply purchase. ".repeat(10),
    ].join("\n"),
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.includes("/ai/run/")) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = true;
      const incompleteFields = ["quantity", "unitRate", "amount", "subtotal", "gstAmount"] as const;
      for (const field of incompleteFields) {
        (envelope.result.answers[field] as unknown as Record<string, unknown>)["complete"] = false;
      }
      return Response.json(envelope);
    }
    return Response.json({
      choices: [{ message: { content: "{}" } }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(ambiguousInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.quantity, null);
  assertEquals(result.unitRate, null);
  assertEquals(result.amount, null);
  assertEquals(result.subtotal, null);
  assertEquals(result.gstAmount, null);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
});

Deno.test("uses targeted Llama fallback directly when a Flash response is truncated", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.includes("/ai/run/")) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = true;
      const incompleteFields = ["quantity", "unitRate", "amount", "subtotal", "gstAmount"] as const;
      for (const field of incompleteFields) {
        (envelope.result.answers[field] as unknown as Record<string, unknown>)["complete"] = false;
      }
      return Response.json(envelope);
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            quantity: "3 units",
            unitRate: "₹400.00",
            amount: "₹1,200.00",
            subtotal: "₹1,000.00",
            gstAmount: "₹200.00",
          }),
        },
      }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(simpleInput),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.quantity, 3);
  assertEquals(result.unitRate, 400);
  assertEquals(result.amount, 1200);
  assertEquals(result.subtotal, 1000);
  assertEquals(result.gstAmount, 200);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[0]?.url ?? "", "/ai/run/@cf/cloudflare/clairic-flash");
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
  assertEquals(calls[1]?.body.max_tokens, 512);
});

Deno.test("classifies Cloudflare 3036 daily quota exhaustion without retry or same-account fallback", async () => {
  const logs: unknown[] = [];
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return Response.json({
      success: false,
      errors: [{ code: 3036, message: "sensitive provider response must not be logged" }],
    }, { status: 429 });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    (entry) => logs.push(entry),
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  const body = await response.json();
  assertEquals(response.status, 429);
  assertEquals(body.error, "PROVIDER_DAILY_QUOTA_EXHAUSTED");
  assertEquals(body.providerCode, 3036);
  assertEquals(body.providerFailureClass, "daily_quota_exhausted");
  assertEquals(body.retryable, false);
  assertEquals(calls, 1);
  const invocation = telemetry.find((event) => event.event === "invoice_extraction_model_invocation");
  assertEquals(invocation?.providerCode, 3036);
  assertEquals(invocation?.providerFailureClass, "daily_quota_exhausted");
  const serialized = JSON.stringify({ logs, telemetry });
  assertEquals(serialized.includes("sensitive provider response"), false);
  assertEquals(serialized.includes(input.text), false);
  assertEquals(serialized.includes(token), false);
  assertEquals(serialized.includes(environment.FLOWWORK_INVOICE_API_KEY), false);
});

Deno.test("returns a blocked quota response when 3036 occurs during a financial recovery call", async () => {
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const recoveryInput = {
    ...input,
    text: "Invoice # 123\nDescription: Office stationery\nQty 2\nUnit Rate",
  };
  const fetcher: typeof fetch = async (_inputValue, init) => {
    calls += 1;
    if (calls === 1) {
      const requestBody = JSON.parse(String(init?.body));
      const envelope = clairicEnvelope(String(requestBody.state));
      envelope.result.truncated = false;
      const unitRate = envelope.result.answers.unitRate as unknown as Record<string, unknown>;
      unitRate["p_null"] = 1;
      unitRate["confidence"] = 0;
      unitRate["value"] = null;
      return Response.json(envelope);
    }
    return Response.json({
      success: false,
      errors: [{ code: 3036, message: "daily quota exhausted" }],
    }, { status: 429 });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(recoveryInput),
  }));
  const body = await response.json();
  assertEquals(response.status, 429, JSON.stringify({ calls, telemetry }));
  assertEquals(body.error, "PROVIDER_DAILY_QUOTA_EXHAUSTED");
  assertEquals(body.providerCode, 3036);
  assertEquals(calls, 2);
  assertEquals(telemetry.some((event) => event.callRole === "llama_fallback" || event.callRole === "financial_fallback"), false);
});

Deno.test("stops recovery and fallback calls when a secondary Cloudflare request returns 403", async () => {
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const recoveryInput = {
    ...input,
    text: "Invoice # 123\nDescription: Office stationery\nQty 2\nUnit Rate",
  };
  const fetcher: typeof fetch = async (_inputValue, init) => {
    calls += 1;
    if (calls === 1) {
      const requestBody = JSON.parse(String(init?.body));
      const envelope = clairicEnvelope(String(requestBody.state));
      envelope.result.truncated = false;
      const unitRate = envelope.result.answers.unitRate as unknown as Record<string, unknown>;
      unitRate["p_null"] = 1;
      unitRate["confidence"] = 0;
      unitRate["value"] = null;
      return Response.json(envelope);
    }
    return Response.json({
      success: false,
      errors: [{ code: 10000, message: "permission denied" }],
    }, { status: 403 });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(recoveryInput),
  }));
  const body = await response.json();
  assertEquals(response.status, 502, JSON.stringify({ calls, telemetry }));
  assertEquals(body.error, "PROVIDER_UNAUTHORIZED");
  assertEquals(body.providerFailureClass, "authentication_or_permission");
  assertEquals(body.retryable, false);
  assertEquals(calls, 2);
  assertEquals(telemetry.some((event) => event.callRole === "llama_fallback" || event.callRole === "financial_fallback"), false);
});

Deno.test("retries Cloudflare 3040 temporary capacity once and records safe usage counters", async () => {
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const fetcher: typeof fetch = async (_inputValue, init) => {
    calls += 1;
    if (calls === 1) {
      return Response.json({
        success: false,
        errors: [{ code: 3040, message: "temporary capacity" }],
      }, { status: 429, headers: { "retry-after": "0" } });
    }
    const requestBody = JSON.parse(String(init?.body));
    return Response.json(clairicEnvelope(String(requestBody.state)));
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    undefined,
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 200);
  assertEquals(calls, 2);
  const invocations = telemetry.filter((event) => event.event === "invoice_extraction_model_invocation");
  assertEquals(invocations.length, 2);
  assertEquals(invocations[0]?.attempt, 1);
  assertEquals(invocations[0]?.providerCode, 3040);
  assertEquals(invocations[0]?.providerFailureClass, "transient_capacity");
  assertEquals(invocations[1]?.attempt, 2);
  assertEquals(invocations[1]?.httpStatus, 200);
  assertEquals(invocations[1]?.stateTokens, 900);
  assertEquals(invocations[1]?.imageTokens, 640);
  assertEquals(invocations[1]?.schemaTokens, 180);
  assertEquals(invocations[1]?.inputTokens, 1_720);
  assertEquals(invocations[1]?.outputTokens, 120);
  assertEquals(invocations[1]?.passes, 6);
});

Deno.test("does not loop on a persistent Cloudflare 3040 capacity response", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return Response.json({
      success: false,
      errors: [{ code: 3040, message: "temporary capacity" }],
    }, { status: 429, headers: { "retry-after": "0" } });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  const body = await response.json();
  assertEquals(response.status, 429);
  assertEquals(body.error, "PROVIDER_TRANSIENT_CAPACITY");
  assertEquals(body.providerCode, 3040);
  assertEquals(body.providerFailureClass, "transient_capacity");
  assertEquals(body.retryable, false);
  assertEquals(calls, 2);
});

Deno.test("does not retry 3040 when Retry-After exceeds the bounded window", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return Response.json({
      success: false,
      errors: [{ code: 3040, message: "temporary capacity" }],
    }, { status: 429, headers: { "retry-after": "3" } });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  const body = await response.json();
  assertEquals(response.status, 429);
  assertEquals(body.error, "PROVIDER_TRANSIENT_CAPACITY");
  assertEquals(body.providerCode, 3040);
  assertEquals(body.retryable, false);
  assertEquals(calls, 1);
});

Deno.test("keeps an unclassified 429 conservative and does not retry", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return Response.json({
      success: false,
      errors: [{ code: 9999, message: "unknown provider limit" }],
    }, { status: 429 });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  const body = await response.json();
  assertEquals(response.status, 429);
  assertEquals(body.error, "PROVIDER_RATE_LIMITED");
  assertEquals(body.providerCode, 9999);
  assertEquals(body.providerFailureClass, "rate_limit_unclassified");
  assertEquals(body.retryable, false);
  assertEquals(calls, 1);
});

Deno.test("uses targeted Llama fallback directly when the primary response is truncated", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    const url = String(inputValue);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.includes("/ai/run/")) {
      const envelope = clairicEnvelope(String(body.state));
      envelope.result.truncated = true;
      (envelope.result.answers.unitRate as unknown as Record<string, unknown>)["complete"] = false;
      return Response.json(envelope);
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({ unitRate: "₹400.00", amount: 9999 }),
        },
      }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher);
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));

  assertEquals(response.status, 200);
  const result = await response.json();
  assertEquals(result.quantity, 3);
  assertEquals(result.unitRate, 400);
  assertEquals(result.amount, 1200);
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[1]?.url ?? "", "/ai/v1/chat/completions");
  assertEquals(calls[1]?.body.max_tokens, 512);
  const fallbackMessages = calls[1]?.body.messages as Array<{
    role: string;
    content: Array<{ type?: string; text?: string }>;
  }>;
  const fallbackPrompt = fallbackMessages?.[1]?.content?.[0]?.text ?? "";
  assertStringIncludes(fallbackPrompt, "unitRate");
  assertEquals(fallbackPrompt.includes("quantity:"), false);
  assertEquals(fallbackPrompt.includes("amount:"), false);
});


Deno.test("fails closed on primary provider 401 and 403 without starting recovery or fallback", async () => {
  for (const status of [401, 403]) {
    const logs: unknown[] = [];
    const telemetry: Record<string, unknown>[] = [];
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls += 1;
      return new Response("sensitive authorization response", { status });
    };
    const handler = createInvoiceExtractionProxyHandler(
      environment,
      fetcher,
      (entry) => logs.push(entry),
      (entry) => telemetry.push({ ...entry }),
    );
    const response = await handler(new Request("https://proxy.test/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
      body: JSON.stringify(input),
    }));
    const body = await response.json();

    assertEquals(response.status, 502);
    assertEquals(body.error, "PROVIDER_UNAUTHORIZED");
    assertEquals(body.providerFailureClass, "authentication_or_permission");
    assertEquals(body.retryable, false);
    assertEquals(calls, 1);
    assertEquals(telemetry.length, 1);
    assertEquals(telemetry[0]?.httpStatus, status);
    const serialized = JSON.stringify({ logs, telemetry, body });
    assertEquals(serialized.includes("sensitive authorization response"), false);
    assertEquals(serialized.includes(input.text), false);
    assertEquals(serialized.includes(token), false);
    assertEquals(serialized.includes(environment.FLOWWORK_INVOICE_API_KEY), false);
  }
});

Deno.test("uses one Llama fallback for primary provider 500, 502, and 503 responses", async () => {
  for (const status of [500, 502, 503]) {
    const telemetry: Record<string, unknown>[] = [];
    const calls: string[] = [];
    const fetcher: typeof fetch = async (inputValue) => {
      const url = String(inputValue);
      calls.push(url);
      if (url.includes("/ai/run/")) {
        return new Response("temporary upstream failure", { status });
      }
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({ invoiceNumber: "123", amount: 1200 }),
          },
        }],
      });
    };
    const handler = createInvoiceExtractionProxyHandler(
      environment,
      fetcher,
      undefined,
      (entry) => telemetry.push({ ...entry }),
    );
    const response = await handler(new Request("https://proxy.test/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
      body: JSON.stringify(input),
    }));
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body, { invoiceNumber: "123", amount: 1200 });
    assertEquals(calls.length, 2);
    assertStringIncludes(calls[0] ?? "", "/ai/run/");
    assertStringIncludes(calls[1] ?? "", "/ai/v1/chat/completions");
    assertEquals(response.headers.get("x-flowwork-ocr-llama-fallback-used"), "true");
    const primaryInvocation = telemetry.find((event) =>
      event.event === "invoice_extraction_model_invocation" && event.callRole === "primary"
    );
    assertEquals(primaryInvocation?.httpStatus, status);
    assertEquals(primaryInvocation?.providerFailureClass, "provider_error");
    assertEquals(telemetry.filter((event) =>
      event.event === "invoice_extraction_model_invocation"
    ).length, 2);
  }
});

Deno.test("maps an upstream provider abort to a safe 504 timeout without fallback", async () => {
  const logs: unknown[] = [];
  const telemetry: Record<string, unknown>[] = [];
  let calls = 0;
  const fetcher: typeof fetch = async (_inputValue, init) => {
    calls += 1;
    const signal = init?.signal;
    if (!signal) throw new Error("expected an abort signal");
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => reject(new DOMException("synthetic upstream timeout", "AbortError"));
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
    });
  };
  const handler = createInvoiceExtractionProxyHandler(
    environment,
    fetcher,
    (entry) => logs.push(entry),
    (entry) => telemetry.push({ ...entry }),
  );
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  const body = await response.json();

  assertEquals(response.status, 504);
  assertEquals(body.error, "PROVIDER_TIMEOUT");
  assertEquals(calls, 1);
  assertEquals(telemetry.length, 1);
  assertEquals(telemetry[0]?.failureClass, "network_or_timeout");
  const serialized = JSON.stringify({ logs, telemetry, body });
  assertEquals(serialized.includes("synthetic upstream timeout"), false);
  assertEquals(serialized.includes(input.text), false);
  assertEquals(serialized.includes(token), false);
  assertEquals(serialized.includes(environment.FLOWWORK_INVOICE_API_KEY), false);
});
