import { describe, expect, it } from 'vitest';
import { FINNLP_AGENT_CONTRACT } from './finnlpAgentContract';
import { applyDeterministicFinancialChecks, type FinnlpFinancialReviewOutput } from './finnlpFinancialReview';

const baseOutput: FinnlpFinancialReviewOutput = {
  reviewer: FINNLP_AGENT_CONTRACT.reviewer,
  role: FINNLP_AGENT_CONTRACT.role,
  reviewStatus: 'supported_by_sources',
  decodedMeaning: 'The invoice amounts are internally consistent.',
  assessmentSummary: 'The subtotal and invoice total match.',
  findings: [],
  ambiguities: [],
  questionsForMainAgent: [],
  nextStepForMainAgent: 'Review the invoice.',
  handoffMessage: 'Arithmetic appears consistent.',
  sources: [],
  confidence: 'moderate',
  confidenceNote: 'Qualitative model assessment only.',
  requiresHumanReview: true,
  financialAdvice: false,
  executionApproval: false,
};

interface TaxEvaluationCase {
  readonly id: string;
  readonly claim: string;
  readonly expectedIndicator: string;
  readonly expectedQuestion: RegExp;
  readonly expectedCalculation?: string;
}

const cases: readonly TaxEvaluationCase[] = [
  {
    id: 'field-03-missing-gst-even-when-totals-match',
    claim: [
      'Invoice number: TEST-163',
      'Subtotal: INR 1,500.00',
      'GST: not specified',
      'Invoice total: INR 1,500.00',
    ].join(' '),
    expectedIndicator: 'tax_details_missing',
    expectedQuestion: /what GST\/tax treatment applies/i,
  },
  {
    id: 'field-03-tax-inclusive-do-not-double-count',
    claim: [
      'Subtotal: INR 1,000',
      'Taxable amount: INR 1,000',
      'GST rate: 18%',
      'GST amount: INR 180',
      'Invoice total: INR 1,180',
      'The invoice is tax-inclusive.',
    ].join(' '),
    expectedIndicator: 'tax_inclusive_claimed',
    expectedQuestion: /do not add tax twice/i,
  },
  {
    id: 'field-03-exemption-requires-documentation',
    claim: 'GST exempt. Invoice total: INR 1,000.',
    expectedIndicator: 'tax_exemption_claimed',
    expectedQuestion: /exemption documentation/i,
  },
  {
    id: 'field-03-zero-rated-requires-source-basis',
    claim: [
      'Taxable amount: INR 1,000',
      'GST rate: 0%',
      'GST amount: INR 0',
    ].join(' '),
    expectedIndicator: 'zero_rated_claimed',
    expectedQuestion: /zero-rated treatment/i,
    expectedCalculation: 'tax-amount',
  },
  {
    id: 'field-03-reverse-charge-requires-liability-confirmation',
    claim: 'Reverse charge (RCM) applies. Invoice total: INR 1,000.',
    expectedIndicator: 'reverse_charge_claimed',
    expectedQuestion: /reverse-charge arrangement/i,
  },
  {
    id: 'field-03-tax-calculation-requires-explicit-taxable-base',
    claim: [
      'Subtotal: INR 1,000',
      'GST rate: 18%',
      'Tax amount: INR 180',
      'Invoice total: INR 1,180',
    ].join(' '),
    expectedIndicator: 'tax_details_missing',
    expectedQuestion: /source-stated taxable base/i,
  },
  {
    id: 'field-03-conflicting-exemption-and-tax-amount',
    claim: [
      'GST exempt.',
      'Taxable amount: INR 1,000',
      'GST rate: 18%',
      'GST amount: INR 180',
      'Invoice total: INR 1,180',
    ].join(' '),
    expectedIndicator: 'conflicting_tax_treatment_claims',
    expectedQuestion: /which tax treatment is actually stated/i,
  },
];

describe('offline FinNLP FIELD-03 tax-treatment evaluation', () => {
  it.each(cases)('$id', (fixture) => {
    const output = applyDeterministicFinancialChecks(baseOutput, {
      claim: fixture.claim,
      draftAnswer: 'The invoice arithmetic appears consistent.',
    });

    expect(output.reviewStatus).toBe('insufficient_evidence');
    expect(output.requiresHumanReview).toBe(true);
    expect(output.financialAdvice).toBe(false);
    expect(output.executionApproval).toBe(false);
    expect(output.deterministicChecks?.taxTreatment.indicators).toContain(fixture.expectedIndicator);
    expect(output.questionsForMainAgent.join(' ')).toMatch(fixture.expectedQuestion);
    expect(output.ambiguities.some((item) => item.term === 'GST/tax treatment')).toBe(true);
    expect(output.handoffMessage).toContain('FinNLP tax-treatment safeguard');

    if (fixture.expectedCalculation) {
      expect(output.deterministicChecks?.calculations.some((item) =>
        item.id === fixture.expectedCalculation && item.expectedAmount === 0)).toBe(true);
    } else if (fixture.id === 'field-03-tax-calculation-requires-explicit-taxable-base') {
      expect(output.deterministicChecks?.calculations.some((item) => item.id === 'tax-amount')).toBe(false);
    }
  });
});
