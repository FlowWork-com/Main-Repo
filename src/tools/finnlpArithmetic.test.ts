import { describe, expect, it } from 'vitest';
import { analyzeFinancialArithmetic } from './finnlpArithmetic';

describe('deterministic FinNLP financial arithmetic', () => {
  it('detects an overstated gross profit even when all amounts are labelled', () => {
    const result = analyzeFinancialArithmetic([
      'Net sales: INR 96,000',
      'Cost of goods sold: INR 58,000',
      'Reported gross profit: INR 42,000',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('mismatch_detected');
    expect(result.calculations).toMatchObject([{
      id: 'gross-profit',
      status: 'mismatch',
      expectedAmount: 38_000,
      reportedAmount: 42_000,
      difference: 4_000,
      currency: 'INR',
    }]);
    expect(result.calculations[0].message).toContain('4,000 overstated');
  });

  it('accepts a correct gross-profit calculation and recognizes its reporting period', () => {
    const result = analyzeFinancialArithmetic([
      'Net sales are INR 96,000',
      'Cost of goods sold is INR 58,000',
      'Reported gross profit is INR 38,000',
      'FY 2025-26',
    ].join('; '));

    expect(result.status).toBe('no_mismatch_detected');
    expect(result.calculations[0]).toMatchObject({
      id: 'gross-profit',
      status: 'consistent',
      expectedAmount: 38_000,
      reportedAmount: 38_000,
    });
    expect(result.reportingPeriodProvided).toBe(true);
  });

  it('detects net-sales, gross-profit, and operating-profit differences', () => {
    const result = analyzeFinancialArithmetic([
      'Gross sales: INR 110,000',
      'Returns and refunds: INR 14,000',
      'Net sales: INR 96,000',
      'Cost of goods sold: INR 58,000',
      'Reported gross profit: INR 42,000',
      'Operating expenses: INR 20,000',
      'Reported operating profit: INR 22,000',
      'Quarter ended 2026-09-30',
    ].join(String.fromCharCode(10)));

    expect(result.calculations.map((item) => item.id)).toEqual([
      'net-sales',
      'gross-profit',
      'operating-profit',
    ]);
    expect(result.calculations).toMatchObject([
      { id: 'net-sales', expectedAmount: 96_000, reportedAmount: 96_000, status: 'consistent' },
      { id: 'gross-profit', expectedAmount: 38_000, reportedAmount: 42_000, status: 'mismatch' },
      { id: 'operating-profit', expectedAmount: 18_000, reportedAmount: 22_000, status: 'mismatch' },
    ]);
  });

  it('recalculates tax only when both a tax rate and taxable base are explicit', () => {
    const valid = analyzeFinancialArithmetic([
      'Taxable amount: INR 1,000',
      'GST rate: 18%',
      'Tax amount: INR 180',
      'Invoice date: 2026-11-01',
    ].join(String.fromCharCode(10)));
    expect(valid.calculations).toMatchObject([{
      id: 'tax-amount',
      status: 'consistent',
      expectedAmount: 180,
      reportedAmount: 180,
    }]);

    const mismatch = analyzeFinancialArithmetic([
      'Taxable amount: INR 1,000',
      'GST rate: 18%',
      'Tax amount: INR 200',
    ].join(String.fromCharCode(10)));
    expect(mismatch.calculations).toMatchObject([{
      id: 'tax-amount',
      status: 'mismatch',
      expectedAmount: 180,
      reportedAmount: 200,
      difference: 20,
    }]);

    const missingBase = analyzeFinancialArithmetic([
      'GST rate: 18%',
      'Tax amount: INR 180',
    ].join(String.fromCharCode(10)));
    expect(missingBase.calculations).toEqual([]);
    expect(missingBase.contextWarnings.join(' ')).toContain('no explicit taxable base');
  });

  it('checks invoice totals including tax, discount, and shipping', () => {
    const result = analyzeFinancialArithmetic([
      'Subtotal: INR 1,000',
      'Tax amount: INR 180',
      'Discount: INR 20',
      'Shipping: INR 40',
      'Grand total: INR 1,200',
      'Invoice date: 2026-11-01',
    ].join(String.fromCharCode(10)));

    expect(result.calculations).toMatchObject([{
      id: 'invoice-total',
      status: 'consistent',
      expectedAmount: 1_200,
      reportedAmount: 1_200,
    }]);
  });

  it('keeps GST unconfirmed when invoice subtotal and total match without tax details', () => {
    const result = analyzeFinancialArithmetic([
      'Invoice number: TEST-163',
      'Subtotal: INR 1,500.00',
      'GST: not specified',
      'Invoice total: INR 1,500.00',
    ].join(String.fromCharCode(10)));

    expect(result.taxTreatment).toMatchObject({
      status: 'details_incomplete',
      indicators: ['tax_details_missing'],
    });
    expect(result.taxTreatment.warnings.join(' ')).toContain(
      'does not prove that tax is zero or not applicable',
    );
    expect(result.taxTreatment.questions.join(' ')).toContain(
      'What GST/tax treatment applies',
    );
    expect(result.calculations.some((item) => item.id === 'tax-amount')).toBe(false);
  });

  it('keeps tax-inclusive totals from being taxed twice and asks for the source breakout', () => {
    const result = analyzeFinancialArithmetic([
      'Subtotal: INR 1,000',
      'Taxable amount: INR 1,000',
      'GST rate: 18%',
      'GST amount: INR 180',
      'Invoice total: INR 1,180',
      'The invoice amount is inclusive of GST.',
    ].join(String.fromCharCode(10)));

    expect(result.taxTreatment.indicators).toContain('tax_inclusive_claimed');
    expect(result.taxTreatment.questions.join(' ')).toContain('do not add tax twice');
    expect(result.calculations.some((item) => item.id === 'invoice-total')).toBe(false);
    expect(result.calculations).toMatchObject([{
      id: 'tax-amount',
      status: 'consistent',
      expectedAmount: 180,
      reportedAmount: 180,
    }]);
  });

  it('treats exemption, zero-rated, and reverse-charge wording as claims needing source verification', () => {
    const exemption = analyzeFinancialArithmetic('GST exempt. Invoice total: INR 1,000.');
    expect(exemption.taxTreatment.indicators).toContain('tax_exemption_claimed');
    expect(exemption.taxTreatment.questions.join(' ')).toContain('exemption documentation');

    const zeroRated = analyzeFinancialArithmetic('This invoice is zero-rated. Invoice total: INR 1,000.');
    expect(zeroRated.taxTreatment.indicators).toContain('zero_rated_claimed');
    expect(zeroRated.taxTreatment.questions.join(' ')).toContain('zero-rated treatment');

    const reverseCharge = analyzeFinancialArithmetic('Reverse charge (RCM) applies. Invoice total: INR 1,000.');
    expect(reverseCharge.taxTreatment.indicators).toContain('reverse_charge_claimed');
    expect(reverseCharge.taxTreatment.questions.join(' ')).toContain('reverse-charge arrangement');
  });

  it('does not substitute invoice subtotal for an explicitly missing taxable base', () => {
    const result = analyzeFinancialArithmetic([
      'Subtotal: INR 1,000',
      'GST rate: 18%',
      'Tax amount: INR 180',
      'Invoice total: INR 1,180',
    ].join(String.fromCharCode(10)));

    expect(result.calculations.some((item) => item.id === 'tax-amount')).toBe(false);
    expect(result.taxTreatment.warnings.join(' ')).toContain(
      'A subtotal is not silently substituted for the taxable base',
    );
    expect(result.taxTreatment.questions.join(' ')).toContain('source-stated taxable base');
  });

  it('accepts an explicit zero-percent rate for arithmetic without treating it as independently verified', () => {
    const result = analyzeFinancialArithmetic([
      'Taxable amount: INR 1,000',
      'GST rate: 0%',
      'Tax amount: INR 0',
    ].join(String.fromCharCode(10)));

    expect(result.taxTreatment.indicators).toContain('zero_rated_claimed');
    expect(result.calculations).toMatchObject([{
      id: 'tax-amount',
      status: 'consistent',
      expectedAmount: 0,
      reportedAmount: 0,
    }]);
    expect(result.taxTreatment.questions.join(' ')).toContain('zero-rated treatment');
  });

  it('refuses to calculate across explicitly different currencies', () => {
    const result = analyzeFinancialArithmetic([
      'Net sales: INR 96,000',
      'Cost of goods sold: USD 58,000',
      'Reported gross profit: INR 38,000',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('mismatch_detected');
    expect(result.calculations[0]).toMatchObject({
      id: 'gross-profit',
      status: 'currency_mismatch',
      expectedAmount: null,
      difference: null,
    });
    expect(result.calculations[0].message).toContain('Do not compare or add');
  });

  it('fails closed when currency symbols are ambiguous or a labelled operand omits currency', () => {
    const ambiguous = analyzeFinancialArithmetic([
      'Net sales: $96,000',
      'Cost of goods sold: $58,000',
      'Reported gross profit: $38,000',
    ].join(String.fromCharCode(10)));
    expect(ambiguous.calculations[0]).toMatchObject({
      id: 'gross-profit',
      status: 'currency_mismatch',
      expectedAmount: null,
      difference: null,
    });
    expect(ambiguous.calculations[0].message).toContain('ambiguous');

    const missing = analyzeFinancialArithmetic([
      'Net sales: INR 96,000',
      'Cost of goods sold: 58,000',
      'Reported gross profit: INR 38,000',
    ].join(String.fromCharCode(10)));
    expect(missing.calculations[0]).toMatchObject({
      id: 'gross-profit',
      status: 'currency_mismatch',
      expectedAmount: null,
      difference: null,
    });
    expect(missing.calculations[0].message).toContain('no explicit currency');
  });

  it('does not derive operating profit from a cross-currency gross-profit calculation', () => {
    const result = analyzeFinancialArithmetic([
      'Net sales: INR 96,000',
      'Cost of goods sold: USD 58,000',
      'Operating expenses: INR 20,000',
      'Reported operating profit: INR 18,000',
    ].join(String.fromCharCode(10)));

    expect(result.calculations).toMatchObject([{
      id: 'gross-profit',
      status: 'currency_mismatch',
      expectedAmount: null,
      reportedAmount: null,
    }]);
    expect(result.calculations.some((item) => item.id === 'operating-profit')).toBe(false);
  });

  it('detects multiple named month/year periods and prevents cross-period corroboration', () => {
    const result = analyzeFinancialArithmetic([
      'October 2026 sales register: Net sales of INR 96,000 and COGS of INR 58,000.',
      'Manager report: October 2026 gross profit as INR 42,000.',
      'Finance department report: gross profit of INR 38,000, but its report is for September 2026.',
    ].join(' '));

    expect(result.status).toBe('mismatch_detected');
    expect(result.calculations).toMatchObject([{
      id: 'gross-profit',
      status: 'mismatch',
      expectedAmount: 38_000,
      reportedAmount: 42_000,
      difference: 4_000,
    }]);
    expect(result.reportingPeriodProvided).toBe(true);
    expect(result.reportingPeriods).toEqual(['October 2026', 'September 2026']);
    expect(result.contextWarnings.join(' ')).toContain('Multiple reporting periods');
    expect(result.contextWarnings.join(' ')).toContain('a figure from one period is not evidence for another');
  });

  it('warns when financial amounts have no identifiable reporting period', () => {
    const result = analyzeFinancialArithmetic([
      'Net sales: INR 96,000',
      'Cost of goods sold: INR 58,000',
      'Reported gross profit: INR 38,000',
    ].join(String.fromCharCode(10)));

    expect(result.reportingPeriodProvided).toBe(false);
    expect(result.contextWarnings.join(' ')).toContain('No reporting period');
  });

  it('does not calculate an invoice total when tax inclusion or extra charges are ambiguous', () => {
    const inclusive = analyzeFinancialArithmetic([
      'Subtotal: INR 1,000',
      'Tax amount: INR 180',
      'Grand total: INR 1,180',
      'Tax inclusive invoice',
    ].join(String.fromCharCode(10)));
    expect(inclusive.calculations).toEqual([]);
    expect(inclusive.contextWarnings.join(' ')).toContain('tax may already be included');

    const extraCharges = analyzeFinancialArithmetic([
      'Subtotal: INR 1,000',
      'Tax amount: INR 180',
      'Other charges apply',
      'Grand total: INR 1,180',
    ].join(String.fromCharCode(10)));
    expect(extraCharges.calculations).toEqual([]);
    expect(extraCharges.contextWarnings.join(' ')).toContain('additional charges');
  });

  it('validates a source-stated invoice line amount against quantity times unit price', () => {
    const result = analyzeFinancialArithmetic([
      'Invoice number: TEST-LINE-01',
      'Line item 1',
      'Description: Administrative services',
      'Quantity: 2',
      'Unit price: INR 5,000.00',
      'Line total: INR 10,000.00',
      'Subtotal: INR 10,000.00',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('no_mismatch_detected');
    expect(result.calculations).toMatchObject([
      {
        id: 'line-item-1',
        status: 'consistent',
        expectedAmount: 10_000,
        reportedAmount: 10_000,
      },
      {
        id: 'line-items-subtotal',
        status: 'consistent',
        expectedAmount: 10_000,
        reportedAmount: 10_000,
      },
    ]);
    expect(result.calculations[0].formula).toContain('quantity (2) × unit price');
  });

  it('flags a line amount that does not equal quantity times unit price', () => {
    const result = analyzeFinancialArithmetic([
      'Invoice number: TEST-LINE-02',
      'Line item 1',
      'Description: Administrative services',
      'Quantity: 2',
      'Unit price: INR 5,000.00',
      'Line total: INR 9,000.00',
      'Subtotal: INR 9,000.00',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('mismatch_detected');
    expect(result.calculations).toMatchObject([
      {
        id: 'line-item-1',
        status: 'mismatch',
        expectedAmount: 10_000,
        reportedAmount: 9_000,
        difference: -1_000,
      },
      {
        id: 'line-items-subtotal',
        status: 'mismatch',
        expectedAmount: 10_000,
        reportedAmount: 9_000,
      },
    ]);
    expect(result.calculations[0].message).toContain('1,000 understated');
  });

  it('reconciles multiple explicitly bounded line items to the invoice subtotal', () => {
    const result = analyzeFinancialArithmetic([
      'Invoice number: TEST-LINE-03',
      'Line item 1: Administrative services',
      'Quantity: 2',
      'Unit price: INR 5,000.00',
      'Line total: INR 10,000.00',
      'Line item 2: Support services',
      'Quantity: 1',
      'Unit price: INR 2,500.00',
      'Line total: INR 2,500.00',
      'Subtotal: INR 12,500.00',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('no_mismatch_detected');
    expect(result.calculations.map((item) => item.id)).toEqual([
      'line-item-1',
      'line-item-2',
      'line-items-subtotal',
    ]);
    expect(result.calculations).toMatchObject([
      { status: 'consistent', expectedAmount: 10_000, reportedAmount: 10_000 },
      { status: 'consistent', expectedAmount: 2_500, reportedAmount: 2_500 },
      { status: 'consistent', expectedAmount: 12_500, reportedAmount: 12_500 },
    ]);
  });

  it('calculates a derived line amount without presenting it as a source-reported amount', () => {
    const result = analyzeFinancialArithmetic([
      'Line item 1',
      'Description: Administrative services',
      'Quantity: 2',
      'Unit price: INR 5,000.00',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('not_assessed');
    expect(result.calculations).toEqual([]);
    expect(result.contextWarnings.join(' ')).toContain(
      'quantity 2 × source-stated unit price INR 5,000 = INR 10,000',
    );
    expect(result.contextWarnings.join(' ')).toContain(
      'no separately reported line amount was available for comparison',
    );
  });

  it('does not reverse-calculate or invent a missing source-stated unit price', () => {
    const result = analyzeFinancialArithmetic([
      'Line item 1',
      'Description: Administrative services',
      'Quantity: 2',
      'Line total: INR 10,000.00',
      'Subtotal: INR 10,000.00',
    ].join(String.fromCharCode(10)));

    expect(result.calculations).toEqual([]);
    expect(result.contextWarnings.join(' ')).toContain(
      'does not contain one unambiguous positive quantity and source-stated unit price',
    );
    expect(result.contextWarnings.join(' ')).toContain(
      'line-item subtotal was not reconciled',
    );
  });

  it('does not cross-pair multiple quantities and unit prices without clear item boundaries', () => {
    const result = analyzeFinancialArithmetic([
      'Quantity: 2; Unit price: INR 5,000.00',
      'Quantity: 1; Unit price: INR 2,500.00',
      'Subtotal: INR 12,500.00',
    ].join(' '));

    expect(result.calculations).toEqual([]);
    expect(result.contextWarnings.join(' ')).toContain(
      'without unambiguous line-item boundaries',
    );
  });

  it('does not invent a calculation when required labelled operands are absent', () => {
    const result = analyzeFinancialArithmetic('The company reported good profitability and improved margins.');

    expect(result.status).toBe('not_assessed');
    expect(result.calculations).toEqual([]);
  });

  it('reconciles explicitly reported amount paid and balance due without treating arithmetic as proof of settlement', () => {
    const result = analyzeFinancialArithmetic([
      'Payment status: Partially paid',
      'Amount paid: INR 500.00',
      'Balance due: INR 680.00',
      'Invoice total: INR 1,180.00',
    ].join(String.fromCharCode(10)));

    expect(result.calculations).toMatchObject([{
      id: 'payment-reconciliation',
      status: 'consistent',
      expectedAmount: 1_180,
      reportedAmount: 1_180,
    }]);
    expect(result.paymentAssessment).toMatchObject({
      status: 'amounts_reconciled',
      reportedStatus: 'partially_paid',
    });
    expect(result.paymentAssessment.indicators).toContain('payment_amounts_reconciled');
    expect(result.paymentAssessment.warnings.join(' ')).toContain(
      'does not prove payment receipt, clearance, or correct allocation',
    );
  });

  it('flags a paid status that conflicts with a positive balance due', () => {
    const result = analyzeFinancialArithmetic([
      'Payment status: Paid',
      'Amount paid: INR 500.00',
      'Balance due: INR 680.00',
      'Invoice total: INR 1,180.00',
    ].join(String.fromCharCode(10)));

    expect(result.status).toBe('mismatch_detected');
    expect(result.paymentAssessment.status).toBe('conflicting_claims');
    expect(result.paymentAssessment.indicators).toContain('payment_status_amount_conflict');
    expect(result.paymentAssessment.questions.join(' ')).toContain(
      'Which payment status and amounts are authoritative',
    );
  });

  it('surfaces a potential overpayment without assuming the excess belongs to this invoice', () => {
    const result = analyzeFinancialArithmetic([
      'Amount paid: INR 1,500.00',
      'Invoice total: INR 1,180.00',
    ].join(String.fromCharCode(10)));

    expect(result.paymentAssessment.status).toBe('potential_overpayment');
    expect(result.paymentAssessment.indicators).toContain('potential_overpayment');
    expect(result.paymentAssessment.warnings.join(' ')).toContain(
      'not a confirmed overpayment',
    );
    expect(result.paymentAssessment.questions.join(' ')).toContain(
      'another invoice, an advance, or a credit balance',
    );
  });

  it('does not treat a generic pending status as a payment conclusion', () => {
    const result = analyzeFinancialArithmetic([
      'Invoice number: INV-204',
      'Status: pending',
      'Invoice total: INR 1,180.00',
    ].join(String.fromCharCode(10)));

    expect(result.paymentAssessment).toMatchObject({
      status: 'ambiguous',
      reportedStatus: null,
    });
    expect(result.paymentAssessment.indicators).toContain('generic_pending_status_ambiguous');
    expect(result.paymentAssessment.questions.join(' ')).toContain(
      'payment, approval, or invoice processing',
    );
  });

  it('distinguishes approval from payment and refuses payment arithmetic without matching explicit currencies', () => {
    const approved = analyzeFinancialArithmetic('Approval status: approved. Invoice total: INR 1,180.00.');
    expect(approved.paymentAssessment).toMatchObject({
      status: 'reported_unverified',
      reportedStatus: 'approved',
    });
    expect(approved.paymentAssessment.indicators).toContain('payment_approval_only');
    expect(approved.paymentAssessment.warnings.join(' ')).toContain(
      'Approval is not payment settlement',
    );

    const missingCurrency = analyzeFinancialArithmetic([
      'Amount paid: 500.00',
      'Invoice total: INR 1,180.00',
    ].join(String.fromCharCode(10)));
    expect(missingCurrency.calculations.some((item) => item.id === 'payment-reconciliation')).toBe(false);
    expect(missingCurrency.paymentAssessment.warnings.join(' ')).toContain(
      'same explicit, unambiguous currency',
    );
  });


  it('does not treat an amount-due label as a complete invoice-total source for payment reconciliation', () => {
    const result = analyzeFinancialArithmetic([
      'Amount paid: INR 500.00',
      'Amount due: INR 680.00',
    ].join(String.fromCharCode(10)));

    expect(result.calculations.some((item) => item.id === 'payment-reconciliation')).toBe(false);
    expect(result.paymentAssessment.status).toBe('reported_unverified');
    expect(result.paymentAssessment.warnings.join(' ')).toContain(
      'without a source-stated invoice total',
    );
  });

  it('does not request a reporting period merely because payment amounts are present', () => {
    const result = analyzeFinancialArithmetic('Amount paid: INR 500.00');

    expect(result.contextWarnings.join(' ')).not.toContain('No reporting period');
  });


  it('uses the explicit invoice total instead of an earlier amount-due field', () => {
    const result = analyzeFinancialArithmetic([
      'Amount due: INR 680.00',
      'Amount paid: INR 500.00',
      'Invoice total: INR 1,180.00',
      'Balance due: INR 680.00',
    ].join(String.fromCharCode(10)));

    expect(result.calculations).toMatchObject([{
      id: 'payment-reconciliation',
      status: 'consistent',
      expectedAmount: 1_180,
      reportedAmount: 1_180,
    }]);
    expect(result.paymentAssessment.status).toBe('amounts_reconciled');
  });

});
