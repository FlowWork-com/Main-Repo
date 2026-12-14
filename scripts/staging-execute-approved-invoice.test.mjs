import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSyntheticInvoice } from './staging-execute-approved-invoice.mjs';

const expectedFields = {
  invoiceNumber: { value: 'SYNTH-INV-0001', confidenceEstimate: 0.99 },
  invoiceDate: { value: '2026-11-01', confidenceEstimate: 0.99 },
  vendor: { value: 'Synthetic Supply Co', confidenceEstimate: 0.99 },
  description: { value: 'Office stationery', confidenceEstimate: 0.98 },
  currency: { value: 'INR', confidenceEstimate: 0.99 },
  subtotal: { value: 1000, confidenceEstimate: 0.99 },
  taxAmount: { value: 180, confidenceEstimate: 0.99 },
  totalAmount: { value: 1180, confidenceEstimate: 0.99 },
};

test('accepts all eight exact synthetic fields while keeping review required', () => {
  const result = evaluateSyntheticInvoice({
    fileId: '765ff1d5-bfee-4535-83a7-764c505fe833',
    reviewRequired: true,
    fields: expectedFields,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.matchedFields, 8);
  assert.equal(result.criticalMatched, 5);
  assert.deepEqual(result.failedFields, []);
});

test('accepts one non-critical mismatch when all critical fields and seven total match', () => {
  const fields = {
    ...expectedFields,
    description: { value: 'Office supplies', confidenceEstimate: 0.98 },
  };
  const result = evaluateSyntheticInvoice({ reviewRequired: true, fields });
  assert.equal(result.accepted, true);
  assert.equal(result.matchedFields, 7);
  assert.equal(result.criticalMatched, 5);
  assert.deepEqual(result.failedFields, ['description']);
});

test('rejects a critical-field mismatch even when seven fields match', () => {
  const fields = {
    ...expectedFields,
    invoiceNumber: { value: 'SYNTH-INV-9999', confidenceEstimate: 0.99 },
  };
  const result = evaluateSyntheticInvoice({ reviewRequired: true, fields });
  assert.equal(result.accepted, false);
  assert.equal(result.matchedFields, 7);
  assert.equal(result.criticalMatched, 4);
});

test('rejects output that does not keep human review required', () => {
  const result = evaluateSyntheticInvoice({
    reviewRequired: false,
    fields: expectedFields,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.matchedFields, 8);
  assert.equal(result.criticalMatched, 5);
});

test('rejects malformed output', () => {
  const result = evaluateSyntheticInvoice({ reviewRequired: true, fields: null });
  assert.equal(result.accepted, false);
  assert.equal(result.matchedFields, 0);
});
