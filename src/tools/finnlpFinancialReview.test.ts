import { describe, expect, it, vi } from 'vitest';
import type { ToolExecutionContext } from './contracts';
import {
  applyDeterministicFinancialChecks,
  createFinnlpFinancialReviewTool,
  isFinnlpFinancialReviewInput,
  normalizeFinnlpFinancialReview,
  type FinnlpFinancialReviewInput,
  type FinnlpFinancialReviewOutput,
} from './finnlpFinancialReview';
import { FinnlpNewsProviderError } from './finnlpCompanyNews';

const context: ToolExecutionContext = {
  userId: 'user-1',
  workspaceId: 'workspace-1',
  taskId: '33000000-0000-4000-8000-000000000001',
  executionId: '44000000-0000-4000-8000-000000000001',
  toolId: 'finnlp-financial-review',
  toolVersion: '1.0.0',
  requestId: '55000000-0000-4000-8000-000000000001',
  signal: new AbortController().signal,
};

const validInput: FinnlpFinancialReviewInput = {
  claim: 'Revenue increased 8% year over year. Does the draft explain that correctly?',
  draftAnswer: 'The company experienced year-over-year revenue growth.',
};

function reviewResult(sourceIds: string[] = ['provided-1']) {
  return {
    reviewStatus: 'supported_by_sources',
    decodedMeaning: 'Year over year compares a period with the same period one year earlier.',
    assessmentSummary: 'The phrasing is consistent with the supplied evidence, but the excerpt has not been independently verified.',
    findings: [{
      statement: 'The percentage compares comparable annual periods.',
      assessment: 'supports_claim',
      explanation: 'The supplied description states a year-over-year comparison.',
      sourceIds,
    }],
    ambiguities: [{
      term: 'Revenue increased',
      interpretations: ['Nominal revenue increased.', 'Revenue increased after currency or inflation adjustment.'],
      clarificationQuestion: 'Does the claim mean reported nominal revenue or a currency-adjusted figure?',
    }],
    questionsForMainAgent: ['Confirm the accounting basis and reporting period.'],
    nextStepForMainAgent: 'Keep the limitation in the final result until the reporting basis is confirmed.',
    confidence: 'moderate',
  };
}

describe('FinNLP core financial agent', () => {
  it('deduplicates repeated visual-versus-selectable Grand Total findings but preserves distinct arithmetic mismatches', () => {
    const normalized = normalizeFinnlpFinancialReview({
      ...reviewResult([]),
      findings: [
        {
          statement: 'Grand Total has conflicting source readings: rendered-page observation INR 47,200 versus selectable-text value INR 42,700.',
          assessment: 'not_verifiable',
          explanation: 'The visual reading is a rendered-page model observation, while the selectable PDF text layer reports INR 42,700.',
          sourceIds: [],
        },
        {
          statement: 'Source conflict between selectable-text and visual amount readings for the same Grand Total: INR 42,700 versus INR 47,200.',
          assessment: 'not_verifiable',
          explanation: 'The rendered-page visual amount conflicts with the selectable-text amount.',
          sourceIds: [],
        },
        {
          statement: 'Source conflict on Grand Total amount',
          assessment: 'not_verifiable',
          explanation: 'Text-verified extraction reports Grand Total 42,700 INR, while visual model observation reports 47,200 INR for the same field.',
          sourceIds: [],
        },
        {
          statement: 'Subtotal INR 40,000 plus GST INR 7,200 equals INR 47,200, but the recorded Grand Total is INR 42,700.',
          assessment: 'not_verifiable',
          explanation: 'The arithmetic discrepancy is INR 4,500 and remains distinct from the source-representation conflict.',
          sourceIds: [],
        },
      ],
      ambiguities: [
        {
          term: 'Grand Total',
          interpretations: ['Rendered-page model observation INR 47,200', 'Selectable-text reading INR 42,700'],
          clarificationQuestion: 'Inspect the original invoice page and confirm the printed Grand Total: rendered-page observation INR 47,200 versus selectable-text value INR 42,700.',
        },
        {
          term: 'Grand Total amount',
          interpretations: ['INR 42,700 from selectable text', 'INR 47,200 from rendered image'],
          clarificationQuestion: 'Which Grand Total figure—INR 42,700 from selectable text or INR 47,200 from the rendered image—is correct?',
        },
        {
          term: 'Potential discounts or fees',
          interpretations: ['A discount reducing the total', 'An additional fee increasing the total', 'No adjustment'],
          clarificationQuestion: 'Does the invoice include any discount, surcharge, or rounding adjustment explaining why subtotal plus GST of INR 47,200 differs from Grand Total INR 42,700?',
        },
      ],
      questionsForMainAgent: [
        'Inspect the original invoice page and confirm the printed Grand Total.',
        'Which Grand Total amount is correct: INR 42,700 or INR 47,200?',
      ],
    }, []);

    expect(normalized).not.toBeNull();
    expect(normalized?.findings).toHaveLength(2);
    expect(normalized?.findings[0].statement).toContain('conflicting source readings');
    expect(normalized?.findings[1].statement).toContain('Subtotal INR 40,000');
    expect(normalized?.ambiguities).toHaveLength(2);
    expect(normalized?.ambiguities[0].term).toBe('Grand Total');
    expect(normalized?.ambiguities[1].term).toBe('Potential discounts or fees');
    expect(normalized?.questionsForMainAgent).toHaveLength(1);
  });

  it('marks the Grand Total arithmetic mismatch provisional while source readings conflict', () => {
    const normalized = normalizeFinnlpFinancialReview({
      ...reviewResult([]),
      reviewStatus: 'clarification_needed',
      findings: [
        {
          statement: 'Rendered-page and selectable-text Grand Total readings conflict.',
          assessment: 'not_verifiable',
          explanation: 'Selectable PDF text reports INR 42,700, while the visual model observation is INR 47,200.',
          sourceIds: [],
        },
        {
          statement: 'Subtotal plus GST does not match the Grand Total.',
          assessment: 'not_verifiable',
          explanation: 'INR 40,000 plus INR 7,200 equals INR 47,200, not the text-verified INR 42,700.',
          sourceIds: [],
        },
      ],
      ambiguities: [],
      questionsForMainAgent: [],
    }, []);
    expect(normalized).not.toBeNull();
    if (!normalized) return;
    const checked = applyDeterministicFinancialChecks(normalized, {
      claim: 'Subtotal INR 40,000; GST INR 7,200; Grand Total INR 42,700.',
    });
    expect(checked.findings.some((finding) =>
      finding.explanation.includes('Provisional pending human source review'))).toBe(true);
  });

  it('validates the narrow input contract and rejects arbitrary URLs or keys', () => {
    expect(isFinnlpFinancialReviewInput(validInput)).toBe(true);
    expect(isFinnlpFinancialReviewInput({ ...validInput, endpoint: 'https://attacker.test' })).toBe(false);
    expect(isFinnlpFinancialReviewInput({ ...validInput, ticker: 'AAPL' })).toBe(false);
    expect(isFinnlpFinancialReviewInput({
      claim: 'Is this statement supported?',
      evidence: [{
        id: 'source-1',
        title: 'Article',
        excerpt: 'Snippet',
        url: 'javascript:alert(1)',
      }],
    })).toBe(false);
    expect(isFinnlpFinancialReviewInput({ claim: 'Use key Bearer abcdefghijklmnop to inspect this.' })).toBe(false);
    expect(isFinnlpFinancialReviewInput({
      claim: 'Is the report clear?',
      ticker: 'AAPL',
      startDate: '2026-09-30',
      endDate: '2026-10-31',
    })).toBe(false);
    expect(isFinnlpFinancialReviewInput({
      claim: 'Is this supported?',
      evidence: Array.from({ length: 6 }, (_, i) => ({
        id: String(i),
        title: 'Evidence',
        excerpt: 'Content',
      })),
    })).toBe(false);
  });

  it('returns a durable advisory handoff and labels user-supplied sources as unverified', async () => {
    const reviewer = {
      reviewFinancialClaim: vi.fn(async (_ctx, request) => {
        expect(request.sources[0]).toMatchObject({
          id: 'provided-1',
          sourceKind: 'user_provided_unverified',
          url: 'https://example.test/source',
        });
        return reviewResult();
      }),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, reviewer);
    const result = await tool.execute(context, {
      ...validInput,
      evidence: [{
        id: 'source-1',
        title: 'Quarterly report excerpt',
        url: 'https://example.test/source',
        excerpt: 'Revenue grew 8% year over year.',
      }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toMatchObject({
        reviewer: 'FinNLP core financial agent',
        role: 'core_financial_agent',
        reviewStatus: 'insufficient_evidence',
        requiresHumanReview: true,
        financialAdvice: false,
        executionApproval: false,
      });
      expect(result.output).toHaveProperty('handoffMessage');
      expect(result.evidence?.type).toBe('financial-review');
      expect(result.evidence?.reference).toContain(context.taskId);
    }
    expect(reviewer.reviewFinancialClaim).toHaveBeenCalledTimes(1);
  });

  it('uses company news only when a ticker and complete bounded date range are supplied', async () => {
    const news = {
      fetchCompanyNews: vi.fn(async (_ctx, input) => {
        expect(input.ticker).toBe('AAPL');
        return [{
          id: 'article-1',
          headline: 'Reported revenue rises',
          summary: 'A source report discusses quarterly revenue.',
          source: 'Example News',
          url: 'https://news.example.test/item',
          publishedAt: '2026-10-20T00:00:00.000Z',
        }];
      }),
    };
    const reviewer = {
      reviewFinancialClaim: vi.fn(async (_ctx, request) => {
        expect(request.sources).toHaveLength(1);
        expect(request.sources[0]).toMatchObject({
          id: 'news-1',
          sourceKind: 'finnhub_news',
          url: 'https://news.example.test/item',
        });
        return reviewResult(['news-1']);
      }),
    };
    const tool = createFinnlpFinancialReviewTool(news, reviewer);
    const result = await tool.execute(context, {
      claim: 'Did the source support the revenue statement?',
      ticker: 'aapl',
      startDate: '2026-10-01',
      endDate: '2026-10-26',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toMatchObject({
        reviewStatus: 'supported_by_sources',
        sources: [{ id: 'news-1', sourceKind: 'finnhub_news' }],
      });
    }
    expect(news.fetchCompanyNews).toHaveBeenCalledTimes(1);
  });

  it('fails closed when provider citations are invented or provider retrieval fails', async () => {
    const fakeReviewer = {
      reviewFinancialClaim: vi.fn(async () => reviewResult(['invented-source-id'])),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, fakeReviewer);
    await expect(tool.execute(context, {
      ...validInput,
      evidence: [{ id: 'source-1', title: 'Report', excerpt: 'A bounded source excerpt.' }],
    })).resolves.toMatchObject({
      success: false,
      error: { code: 'EXECUTION_FAILED' },
    });

    const news = { fetchCompanyNews: vi.fn(async () => { throw new FinnlpNewsProviderError('NOT_CONNECTED'); }) };
    const reviewer = { reviewFinancialClaim: vi.fn() };
    const withNews = createFinnlpFinancialReviewTool(news, reviewer);
    await expect(withNews.execute(context, {
      claim: 'Check this financial claim.',
      ticker: 'AAPL',
      startDate: '2026-10-01',
      endDate: '2026-10-26',
    })).resolves.toMatchObject({
      success: false,
      error: { code: 'EXECUTOR_UNAVAILABLE' },
    });
    expect(reviewer.reviewFinancialClaim).not.toHaveBeenCalled();
  });

  it('overrides contradictory model arithmetic with deterministic financial checks', async () => {
    const reviewer = {
      reviewFinancialClaim: vi.fn(async () => ({
        ...reviewResult([]),
        assessmentSummary: 'The draft answer correctly states the arithmetic result: INR 96,000 minus INR 58,000 equals INR 42,000.',
        findings: [{
          statement: 'The figures are internally consistent arithmetically.',
          assessment: 'supports_claim',
          explanation: 'The reported gross profit is correct.',
          sourceIds: [],
        }],
      })),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, reviewer);
    const result = await tool.execute(context, {
      claim: [
        'Net sales: INR 96,000',
        'Cost of goods sold: INR 58,000',
        'Reported gross profit: INR 42,000',
      ].join(String.fromCharCode(10)),
      draftAnswer: 'The reported gross profit is correct at INR 42,000.',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toMatchObject({
        reviewStatus: 'insufficient_evidence',
        deterministicChecks: {
          status: 'mismatch_detected',
          calculations: [{
            id: 'gross-profit',
            status: 'mismatch',
            expectedAmount: 38_000,
            reportedAmount: 42_000,
            difference: 4_000,
          }],
        },
      });
      const output = result.output as {
        findings: Array<{ statement: string; assessment: string; basis?: string }>;
        assessmentSummary: string;
        handoffMessage: string;
        questionsForMainAgent: string[];
      };
      expect(output.findings.some((finding) =>
        finding.basis === 'deterministic_arithmetic' &&
        finding.assessment === 'contradicts_claim' &&
        finding.statement.includes('4,000 overstated'))).toBe(true);
      expect(output.findings.some((finding) =>
        finding.statement.includes('internally consistent arithmetically'))).toBe(false);
      expect(output.assessmentSummary).toContain('deterministic');
      expect(output.handoffMessage).toContain('INR 38,000');
      expect(output.handoffMessage).toContain('INR 42,000');
      expect(output.questionsForMainAgent).toContain(
        'What reporting period or invoice date do these figures belong to?',
      );
    }
  });

  it('surfaces separate reporting periods and requests period-matched source figures', async () => {
    const claim = [
      'October 2026 sales register: Net sales of INR 96,000 and COGS of INR 58,000.',
      'Manager report: October 2026 gross profit as INR 42,000.',
      'Finance department report: gross profit of INR 38,000, but its report is for September 2026.',
    ].join(' ');
    const reviewer = {
      reviewFinancialClaim: vi.fn(async () => reviewResult([])),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, reviewer);
    const result = await tool.execute(context, { claim });

    expect(result.success).toBe(true);
    if (result.success) {
      const output = result.output as {
        deterministicChecks: {
          reportingPeriods: string[];
          periodCoverage: Array<{
            period: string;
            hasGrossProfit: boolean;
            hasNetSales: boolean;
            hasCostOfGoodsSold: boolean;
            missingGrossProfitInputs: string[];
          }>;
          contextWarnings: string[];
          calculations: Array<{ id: string; expectedAmount: number | null; reportedAmount: number | null }>;
        };
        findings: Array<{ basis?: string; statement: string; assessment: string }>;
        ambiguities: Array<{ term: string; clarificationQuestion: string }>;
        questionsForMainAgent: string[];
        nextStepForMainAgent: string;
        handoffMessage: string;
      };
      expect(output.deterministicChecks.reportingPeriods).toEqual(['October 2026', 'September 2026']);
      expect(output.deterministicChecks.periodCoverage).toEqual([
        {
          period: 'October 2026',
          hasGrossProfit: true,
          hasNetSales: true,
          hasCostOfGoodsSold: true,
          missingGrossProfitInputs: [],
        },
        {
          period: 'September 2026',
          hasGrossProfit: true,
          hasNetSales: false,
          hasCostOfGoodsSold: false,
          missingGrossProfitInputs: ['net sales', 'cost of goods sold'],
        },
      ]);
      expect(output.deterministicChecks.contextWarnings.join(' ')).toContain(
        'September 2026 has a reported gross-profit figure but is missing period-matched net sales and cost of goods sold',
      );
      expect(output.deterministicChecks.calculations).toMatchObject([{
        id: 'gross-profit',
        expectedAmount: 38_000,
        reportedAmount: 42_000,
      }]);
      expect(output.findings.some((finding) =>
        finding.basis === 'reporting_period_context' &&
        finding.assessment === 'not_verifiable')).toBe(true);
      expect(output.ambiguities.some((ambiguity) =>
        ambiguity.term === 'Multiple reporting periods' &&
        ambiguity.clarificationQuestion.includes('September 2026') &&
        ambiguity.clarificationQuestion.includes('October 2026'))).toBe(true);
      expect(output.questionsForMainAgent.some((question) =>
        question.includes('September 2026') &&
        question.includes('October 2026') &&
        question.includes('same-period'))).toBe(true);
      expect(output.nextStepForMainAgent).toContain('separate reporting periods');
      expect(output.nextStepForMainAgent).toContain('corroborate another');
      expect(output.handoffMessage).toContain('do not use a figure from one period to validate another');
      expect(output.handoffMessage).toContain('September 2026');
    }
  });

  it('fails closed when no reviewer provider is configured', async () => {
    const tool = createFinnlpFinancialReviewTool();
    await expect(tool.execute(context, validInput)).resolves.toMatchObject({
      success: false,
      error: { code: 'EXECUTOR_UNAVAILABLE' },
    });
  });

  it('keeps generic pending status ambiguous and does not let a planner draft turn it into payment evidence', async () => {
    const reviewer = {
      reviewFinancialClaim: vi.fn(async () => ({
        ...reviewResult([]),
        assessmentSummary: 'The invoice is paid.',
        findings: [{
          statement: 'The invoice has been paid.',
          assessment: 'supports_claim',
          explanation: 'The draft describes it as paid.',
          sourceIds: [],
        }],
      })),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, reviewer);
    const result = await tool.execute(context, {
      claim: [
        'Invoice number: INV-204',
        'Status: pending',
        'Invoice total: INR 1,180.00',
      ].join(String.fromCharCode(10)),
      draftAnswer: 'The invoice is paid and settled.',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      const output = result.output as unknown as FinnlpFinancialReviewOutput;
      expect(output.reviewStatus).toBe('insufficient_evidence');
      expect(output.deterministicChecks?.paymentAssessment).toMatchObject({
        status: 'ambiguous',
        reportedStatus: null,
      });
      expect(output.ambiguities.some((item) =>
        item.term === 'Payment status' &&
        item.clarificationQuestion.includes('payment, approval, or invoice processing'))).toBe(true);
      expect(output.findings.some((item) =>
        item.basis === 'payment_status_context' &&
        item.assessment === 'not_verifiable')).toBe(true);
      expect(output.handoffMessage).toContain(
        'a payment status label is not independent proof of cleared funds',
      );
      expect(output.handoffMessage).not.toContain(
        'payment status was confirmed as paid',
      );
    }
  });


  it('rejects a payment conclusion introduced only by the planner draft', async () => {
    const reviewer = {
      reviewFinancialClaim: vi.fn(async () => ({
        ...reviewResult([]),
        decodedMeaning: 'The invoice has been fully paid.',
        assessmentSummary: 'The invoice is paid and settled.',
        handoffMessage: 'The payment has cleared. Mark the invoice paid.',
      })),
    };
    const tool = createFinnlpFinancialReviewTool(undefined, reviewer);
    const result = await tool.execute(context, {
      claim: 'Invoice total: INR 1,180.00.',
      draftAnswer: 'The invoice has been paid.',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      const output = result.output as unknown as FinnlpFinancialReviewOutput;
      expect(output.reviewStatus).toBe('insufficient_evidence');
      expect(output.deterministicChecks?.paymentAssessment.indicators).toContain(
        'draft_payment_assertion_unsupported',
      );
      expect(output.findings.some((item) =>
        item.basis === 'payment_status_context' &&
        item.statement.includes('source claim contains no payment status'))).toBe(true);
      expect(output.decodedMeaning).not.toContain('fully paid');
      expect(output.assessmentSummary).not.toContain('invoice is paid and settled');
      expect(output.handoffMessage).not.toContain('Mark the invoice paid');
      expect(output.handoffMessage).toContain(
        'planner-draft assertion is not independent proof of cleared funds',
      );
    }
  });

});
