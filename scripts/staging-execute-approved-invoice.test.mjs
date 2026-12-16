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

 
test('proves approval from the original six-event prefix when later task events exist', async () => {
  const { provesPinnedSecondMemberApproval } = await import('./staging-execute-approved-invoice.mjs');
  const events = [
    { sequence: 1, event_type: 'task.created' },
    { sequence: 2, event_type: 'status.changed' },
    { sequence: 3, event_type: 'status.changed' },
    {
      sequence: 4,
      event_type: 'approval.requested',
      payload: { requestId: '49430d84-46aa-4b02-8556-5c7238706be4' },
    },
    {
      sequence: 5,
      event_type: 'approval.recorded',
      actor_id: 'a56d9b0f-9255-4124-8971-ad62be1bd1fd',
      payload: {
        result: {
          requestId: '49430d84-46aa-4b02-8556-5c7238706be4',
          decision: 'approved',
          approverId: 'a56d9b0f-9255-4124-8971-ad62be1bd1fd',
        },
      },
    },
    {
      sequence: 6,
      event_type: 'status.changed',
      actor_id: 'a56d9b0f-9255-4124-8971-ad62be1bd1fd',
      status_after: 'Running',
      payload: { from: 'Waiting for approval', to: 'Running' },
    },
    {
      sequence: 7,
      event_type: 'status.changed',
      actor_id: '8e38f24d-1ad7-42bc-b31e-941389079424',
      status_after: 'Verifying',
      payload: { from: 'Running', to: 'Verifying' },
    },
  ];

  assert.equal(provesPinnedSecondMemberApproval(events), true);
  assert.equal(provesPinnedSecondMemberApproval(events.slice(0, 5)), false);
  events[4].actor_id = '8e38f24d-1ad7-42bc-b31e-941389079424';
  assert.equal(provesPinnedSecondMemberApproval(events), false);
});
