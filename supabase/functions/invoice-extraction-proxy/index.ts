import { createInvoiceExtractionProxyHandler } from "./handler.ts";

const handler = createInvoiceExtractionProxyHandler({
  FLOWWORK_INVOICE_PROXY_TOKEN: Deno.env.get("FLOWWORK_INVOICE_PROXY_TOKEN"),
  FLOWWORK_INVOICE_API_KEY: Deno.env.get("FLOWWORK_INVOICE_API_KEY"),
  FLOWWORK_INVOICE_ACCOUNT_ID: Deno.env.get("FLOWWORK_INVOICE_ACCOUNT_ID"),
  FLOWWORK_INVOICE_MODEL: Deno.env.get("FLOWWORK_INVOICE_MODEL"),
  FLOWWORK_INVOICE_BASE_URL: Deno.env.get("FLOWWORK_INVOICE_BASE_URL"),
});

Deno.serve(handler);
