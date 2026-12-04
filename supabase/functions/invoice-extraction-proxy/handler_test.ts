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
  text: "Invoice # 123\nTotal ₹1,200",
  images: ["data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=="],
  instructions: "Extract invoice fields exactly.",
};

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

Deno.test("calls Cloudflare from the Supabase Edge Function and returns only parsed invoice JSON", async () => {
  let capturedUrl = "";
  let capturedHeaders = new Headers();
  let capturedBody: Record<string, unknown> = {};
  const logs: unknown[] = [];
  const fetcher: typeof fetch = async (inputValue, init) => {
    capturedUrl = String(inputValue);
    capturedHeaders = new Headers(init?.headers);
    capturedBody = JSON.parse(String(init?.body));
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ invoiceNumber: "123", amount: 1200 }) } }],
    });
  };
  const handler = createInvoiceExtractionProxyHandler(environment, fetcher, (entry) => logs.push(entry));
  const response = await handler(new Request("https://proxy.test/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-flowwork-invoice-proxy-token": token },
    body: JSON.stringify(input),
  }));
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { invoiceNumber: "123", amount: 1200 });
  assertEquals(capturedUrl, "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1/chat/completions");
  assertEquals(capturedHeaders.get("authorization"), "Bearer cloudflare-test-token");
  assertEquals(capturedHeaders.get("cf-aig-gateway-id"), "default");
  assertEquals(capturedBody.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assertEquals(logs.length, 0);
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
