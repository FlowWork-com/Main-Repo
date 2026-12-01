#!/usr/bin/env -S deno run
/**
 * Live Cloudflare Llama 4 Scout Developer API smoke test for FlowWork's existing invoice adapter.
 *
 * Sends only a synthetic one-page PDF to Cloudflare Llama 4 Scout. This is an API/adapter check;
 * it does not call Supabase, create a task, approve a task, or change deployment config.
 */
import { createCloudflareLlama4ScoutInvoiceExtractor } from '../supabase/functions/execute-tool/invoiceProvider.ts';
import {
  normalizeInvoiceExtraction,
  type InvoiceDocumentExtractionReport,
} from '../src/tools/invoiceDocumentExtraction.ts';
import type { TaskFileContent } from '../src/tools/mvpTools.ts';
import type { ProviderCallObservation } from '../src/tools/contracts.ts';

const BASE_URL = 'https://api.cloudflare.com/client/v4';
const DEFAULT_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const EXPECTED = {
  invoiceNumber: 'SYNTH-INV-0001',
  invoiceDate: '2026-11-01',
  vendor: 'Synthetic Supply Co',
  description: 'Office stationery',
  currency: 'INR',
  subtotal: 1000,
  taxAmount: 180,
  totalAmount: 1180,
} as const;

type ExpectedField = keyof typeof EXPECTED;

const CRITICAL_FIELDS = [
  'invoiceNumber',
  'invoiceDate',
  'vendor',
  'currency',
  'totalAmount',
] as const satisfies readonly ExpectedField[];

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error('Required environment variable is missing: ' + name);
  return value;
}

function makeSyntheticInvoicePdf(): TaskFileContent {
  const lines = [
    'INVOICE',
    'Invoice Number: ' + EXPECTED.invoiceNumber,
    'Invoice Date: ' + EXPECTED.invoiceDate,
    'Vendor: ' + EXPECTED.vendor,
    'Description: ' + EXPECTED.description,
    'Currency: ' + EXPECTED.currency,
    'Subtotal: 1000.00',
    'Tax Amount (GST): 180.00',
    'Grand Total: 1180.00',
  ];
  const stream = [
    'BT',
    '/F1 12 Tf',
    '50 750 Td',
    ...lines.flatMap((line) => [ '(' + pdfEscape(line) + ') Tj', '0 -24 Td' ]),
    'ET',
    '',
  ].join('\n');
  const firstPageObject = 3;
  const fontObject = firstPageObject + 1;
  const contentObject = fontObject + 1;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${new TextEncoder().encode(stream).byteLength} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(new TextEncoder().encode(pdf).byteLength);
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = new TextEncoder().encode(pdf).byteLength;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) {
    pdf += String(offsets[index]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return {
    id: '85000000-0000-4000-8000-000000000101',
    fileName: 'synthetic-cloudflare-invoice.pdf',
    contentType: 'application/pdf',
    bytes: new TextEncoder().encode(pdf),
  };
}

function pdfEscape(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

function readValue(
  report: InvoiceDocumentExtractionReport,
  key: ExpectedField,
): string | number | null {
  return report.fields[key].value;
}

async function main(): Promise<void> {
  const apiKey = requiredEnv('CLOUDFLARE_API_TOKEN');
  const accountId = requiredEnv('CLOUDFLARE_ACCOUNT_ID');
  const modelName = DEFAULT_MODEL;
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.');
  }

  const startedAt = performance.now();
  let observation: ProviderCallObservation | undefined;
  const extractor = createCloudflareLlama4ScoutInvoiceExtractor({
    baseUrl: BASE_URL,
    accountId,
    modelName,
    apiKey,
    timeoutMs: 60_000,
  });

  const syntheticFile = makeSyntheticInvoicePdf();
  const raw = await extractor(
    syntheticFile,
    undefined,
    (value) => { observation = value; },
  );
  const report = normalizeInvoiceExtraction(syntheticFile, raw);
  const durationMs = observation?.durationMs ??
    Math.max(0, Math.round(performance.now() - startedAt));

  const matchedFields = (Object.keys(EXPECTED) as ExpectedField[])
    .filter((key) => readValue(report, key) === EXPECTED[key]);
  const matchedCriticalFields = CRITICAL_FIELDS
    .filter((key) => readValue(report, key) === EXPECTED[key]);

  const checks = [
    ['All five critical fields match', matchedCriticalFields.length === CRITICAL_FIELDS.length],
    ['At least 7 of 8 total fields match', matchedFields.length >= 7],
    ['Mandatory human review remains enabled', report.reviewRequired === true],
    ['Provider metric identifies Cloudflare Llama 4 Scout', observation?.providerId === 'api.cloudflare.com'],
    ['Provider call succeeded', observation?.outcome === 'succeeded'],
  ] as const;

  console.log('Cloudflare Llama 4 Scout synthetic invoice API smoke test');
  console.log('Provider: ' + (observation?.providerId ?? 'not reported'));
  console.log('Model: ' + modelName);
  console.log('Latency: ' + durationMs + ' ms');
  console.log('Input tokens: ' + (observation?.inputTokens ?? 'not reported'));
  console.log('Output tokens: ' + (observation?.outputTokens ?? 'not reported'));
  console.log('Total tokens: ' + (observation?.totalTokens ?? 'not reported'));
  console.log('Field matches: ' + matchedFields.length + '/8');
  console.log('Critical field matches: ' + matchedCriticalFields.length + '/5');
  console.log('Human review required: ' + String(report.reviewRequired));
  console.log('');
  for (const [label, passed] of checks) {
    console.log((passed ? 'PASS ' : 'FAIL ') + label);
  }

  // Values reported here belong only to the fictitious fixture.
  for (const key of Object.keys(EXPECTED) as ExpectedField[]) {
    console.log(
      (readValue(report, key) === EXPECTED[key] ? 'MATCH ' : 'MISMATCH ') +
      key + ': expected=' + String(EXPECTED[key]) +
      ', actual=' + String(readValue(report, key)),
    );
  }

  if (checks.some(([, passed]) => !passed)) {
    throw new Error('Cloudflare Llama 4 Scout synthetic invoice acceptance thresholds were not met.');
  }

  console.log('');
  console.log('PASS Cloudflare Llama 4 Scout API and FlowWork invoice-adapter smoke test.');
  console.log('This test used only the synthetic PDF and did not call Supabase or approve a workflow task.');
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error
    ? error.message
    : 'Unknown Cloudflare Llama 4 Scout invoice smoke-test failure.';
  console.error('FAIL ' + message);
  Deno.exit(1);
}
