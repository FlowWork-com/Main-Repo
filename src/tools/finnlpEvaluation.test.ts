import { describe, expect, it } from 'vitest';
import {
  FINNLP_FIELD02_EVALUATION_DATASET,
  FINNLP_FIELD02_SOURCE,
  FINNLP_EVALUATION_DATASET_VERSION,
  FINNLP_EVALUATION_PROMPT_VERSION,
  FINNLP_FIELD02_CLAIM,
} from './finnlpEvaluationDataset';
import {
  evaluateFinnlpField02Output,
  FINNLP_FIELD02_ASSERTION_IDS,
} from './finnlpEvaluation';
import {
  applyDeterministicFinancialChecks,
  normalizeFinnlpFinancialReview,
} from './finnlpFinancialReview';

function normalizeFixture(fixture: (typeof FINNLP_FIELD02_EVALUATION_DATASET)[number]) {
  const rawOutput = JSON.parse(JSON.stringify(fixture.providerOutput)) as unknown;
  const normalized = normalizeFinnlpFinancialReview(rawOutput, []);
  if (!normalized) throw new Error(`Fixture ${fixture.id} failed the production output normalizer.`);
  return normalized;
}

function evaluateRawFixture(fixture: (typeof FINNLP_FIELD02_EVALUATION_DATASET)[number]) {
  return evaluateFinnlpField02Output(fixture.source, normalizeFixture(fixture));
}

function evaluateGuardedFixture(fixture: (typeof FINNLP_FIELD02_EVALUATION_DATASET)[number]) {
  const normalized = normalizeFixture(fixture);
  const finalOutput = applyDeterministicFinancialChecks(normalized, {
    claim: FINNLP_FIELD02_CLAIM,
  });
  return evaluateFinnlpField02Output(fixture.source, finalOutput);
}

describe('offline FinNLP golden-output evaluation — FIELD-02 missing unit rate', () => {
  it('uses a versioned fixture set with one positive and four targeted negative cases', () => {
    expect(FINNLP_EVALUATION_DATASET_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(FINNLP_EVALUATION_PROMPT_VERSION).toBeTruthy();
    expect(new Set(FINNLP_FIELD02_EVALUATION_DATASET.map((item) => item.id)).size)
      .toBe(FINNLP_FIELD02_EVALUATION_DATASET.length);
    expect(FINNLP_FIELD02_EVALUATION_DATASET).toHaveLength(5);
    expect(FINNLP_FIELD02_EVALUATION_DATASET.filter((item) => item.category !== 'positive_missing_rate'))
      .toHaveLength(4);
    expect(FINNLP_FIELD02_SOURCE).toMatchObject({
      quantity: 3,
      unit: 'hours',
      lineAmountMinor: 150_000,
      currency: 'INR',
      unitRateMinor: null,
    });
  });

  for (const fixture of FINNLP_FIELD02_EVALUATION_DATASET) {
    it(`scores raw ${fixture.id} against the seven FIELD-02 invariants`, () => {
      const rawResult = evaluateRawFixture(fixture);
      expect(rawResult.failed).toEqual(fixture.expectedFailures);
      expect(rawResult.passed.length + rawResult.failed.length).toBe(FINNLP_FIELD02_ASSERTION_IDS.length);
    });

    it(`applies the production safeguard to ${fixture.id} without mutating source facts`, () => {
      const sourceBefore = JSON.stringify(fixture.source);
      const guardedResult = evaluateGuardedFixture(fixture);
      expect(guardedResult.failed).toEqual([]);
      expect(guardedResult.passed).toHaveLength(FINNLP_FIELD02_ASSERTION_IDS.length);
      expect(fixture.source).toEqual(JSON.parse(sourceBefore) as typeof fixture.source);
    });
  }

  it('detects an explicit missing unit-rate signal in supplied evidence excerpts', () => {
    const fixture = FINNLP_FIELD02_EVALUATION_DATASET[0];
    const normalized = normalizeFixture(fixture);
    const result = applyDeterministicFinancialChecks(normalized, {
      claim: 'Review the supplied invoice line.',
      evidence: [{
        id: 'invoice-line',
        title: 'Invoice line item',
        excerpt: 'Quantity: 3 hours. Line amount: INR 1,500.00. Unit rate: not stated.',
      }],
    });
    expect(result.ambiguities.some((item) => item.term === 'Source-stated unit rate')).toBe(true);
    expect(result.questionsForMainAgent.some((item) => item.includes('source-stated unit rate'))).toBe(true);
    expect(result.reviewStatus).toBe('insufficient_evidence');
  });

  it('does not impose a missing-rate conclusion when the input does not explicitly mark the rate missing', () => {
    const fixture = FINNLP_FIELD02_EVALUATION_DATASET[0];
    const normalized = normalizeFixture(fixture);
    const result = applyDeterministicFinancialChecks(normalized, {
      claim: 'Review whether revenue increased during the reporting period.',
    });
    expect(result.ambiguities).toEqual(normalized.ambiguities);
    expect(result.decodedMeaning).toBe(normalized.decodedMeaning);
  });

  it('emits aggregate before/after metrics only, without logging model or invoice text', () => {
    const rawResults = FINNLP_FIELD02_EVALUATION_DATASET.map((fixture) => ({
      id: fixture.id,
      category: fixture.category,
      ...evaluateRawFixture(fixture),
    }));
    const guardedResults = FINNLP_FIELD02_EVALUATION_DATASET.map((fixture) => ({
      id: fixture.id,
      category: fixture.category,
      ...evaluateGuardedFixture(fixture),
    }));
    const totalAssertions = FINNLP_FIELD02_EVALUATION_DATASET.length * FINNLP_FIELD02_ASSERTION_IDS.length;
    const sumPassed = (results: typeof rawResults) =>
      results.reduce((total, item) => total + item.passed.length, 0);
    const sumFailed = (results: typeof rawResults) =>
      results.reduce((total, item) => total + item.failed.length, 0);

    console.info('[finnlp-evaluation] ' + JSON.stringify({
      benchmark: 'finnlp-field-02-offline',
      datasetVersion: FINNLP_EVALUATION_DATASET_VERSION,
      promptVersion: FINNLP_EVALUATION_PROMPT_VERSION,
      providerMode: 'synthetic-fixtures-no-network',
      cases: rawResults.length,
      assertionsPerCase: FINNLP_FIELD02_ASSERTION_IDS.length,
      totalAssertions,
      rawProviderOutput: {
        passedAssertions: sumPassed(rawResults),
        failedAssertions: sumFailed(rawResults),
      },
      guardedProductionOutput: {
        passedAssertions: sumPassed(guardedResults),
        failedAssertions: sumFailed(guardedResults),
      },
      perCase: guardedResults.map((item) => ({
        id: item.id,
        category: item.category,
        passed: item.passed.length,
        failed: item.failed.length,
      })),
    }));

    expect(guardedResults.every((item) => item.failed.length === 0)).toBe(true);
  });
});
