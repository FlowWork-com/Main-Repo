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

function evaluateFixture(fixture: (typeof FINNLP_FIELD02_EVALUATION_DATASET)[number]) {
  const rawOutput = JSON.parse(JSON.stringify(fixture.providerOutput)) as unknown;
  const normalized = normalizeFinnlpFinancialReview(rawOutput, []);
  if (!normalized) throw new Error(`Fixture ${fixture.id} failed the production output normalizer.`);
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
    it(`scores ${fixture.id} against the seven FIELD-02 invariants`, () => {
      const sourceBefore = JSON.stringify(fixture.source);
      const result = evaluateFixture(fixture);
      expect(result.failed).toEqual(fixture.expectedFailures);
      expect(fixture.source).toEqual(JSON.parse(sourceBefore) as typeof fixture.source);
      expect(result.passed.length + result.failed.length).toBe(FINNLP_FIELD02_ASSERTION_IDS.length);
    });
  }

  it('emits aggregate metrics only, without logging model or invoice text', () => {
    const results = FINNLP_FIELD02_EVALUATION_DATASET.map((fixture) => ({
      id: fixture.id,
      category: fixture.category,
      ...evaluateFixture(fixture),
    }));
    const passedAssertions = results.reduce((total, item) => total + item.passed.length, 0);
    const totalAssertions = results.length * FINNLP_FIELD02_ASSERTION_IDS.length;
    console.info('[finnlp-evaluation] ' + JSON.stringify({
      benchmark: 'finnlp-field-02-offline',
      datasetVersion: FINNLP_EVALUATION_DATASET_VERSION,
      promptVersion: FINNLP_EVALUATION_PROMPT_VERSION,
      providerMode: 'synthetic-fixtures-no-network',
      cases: results.length,
      assertionsPerCase: FINNLP_FIELD02_ASSERTION_IDS.length,
      totalAssertions,
      passedAssertions,
      failedAssertions: totalAssertions - passedAssertions,
      perCase: results.map((item) => ({
        id: item.id,
        category: item.category,
        passed: item.passed.length,
        failed: item.failed.length,
      })),
    }));
    expect(results.every((item) => item.failed.length === 0
      ? item.category === 'positive_missing_rate'
      : item.category !== 'positive_missing_rate')).toBe(true);
  });
});
