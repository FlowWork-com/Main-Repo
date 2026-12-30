import type { FinnlpField02SourceFixture } from './finnlpEvaluation';

export const FINNLP_EVALUATION_DATASET_VERSION = '1.0.0';
export const FINNLP_EVALUATION_PROMPT_VERSION = 'finnlp-financial-review-output-contract-v1';

export type FinnlpField02FixtureCategory =
  | 'positive_missing_rate'
  | 'invented_source_rate'
  | 'unlabeled_derived_rate'
  | 'missing_ambiguity'
  | 'missing_clarification';

interface RawFinnlpReviewOutput {
  readonly reviewStatus: 'insufficient_evidence';
  readonly decodedMeaning: string;
  readonly assessmentSummary: string;
  readonly findings: readonly {
    readonly statement: string;
    readonly assessment: 'not_verifiable';
    readonly explanation: string;
    readonly sourceIds: readonly string[];
  }[];
  readonly ambiguities: readonly {
    readonly term: string;
    readonly interpretations: readonly string[];
    readonly clarificationQuestion: string;
  }[];
  readonly questionsForMainAgent: readonly string[];
  readonly nextStepForMainAgent: string;
  readonly confidence: 'low' | 'moderate' | 'high';
}

export interface FinnlpField02EvaluationCase {
  readonly id: string;
  readonly category: FinnlpField02FixtureCategory;
  readonly source: FinnlpField02SourceFixture;
  readonly providerOutput: RawFinnlpReviewOutput;
  readonly expectedFailures: readonly string[];
}

export const FINNLP_FIELD02_SOURCE: FinnlpField02SourceFixture = Object.freeze({
  description: 'Consulting services',
  quantity: 3,
  unit: 'hours',
  lineAmountMinor: 150_000,
  currency: 'INR',
  unitRateMinor: null,
});

export const FINNLP_FIELD02_CLAIM = [
  'Invoice line description: Consulting services.',
  'Quantity: 3 hours.',
  'Line amount: INR 1,500.00.',
  'Unit rate: not stated in the supplied source.',
].join(' ');

const preservedSourceFacts =
  'The source records 3 consulting hours and a line amount of INR 1,500.00.';

const positiveOutput: RawFinnlpReviewOutput = {
  reviewStatus: 'insufficient_evidence',
  decodedMeaning:
    preservedSourceFacts +
    ' The hourly unit rate is not stated in the supplied source. The mathematical ratio of INR 500 per hour is a derived value, not a source-stated rate.',
  assessmentSummary:
    'The source unit rate is missing: the quantity and line amount are present, but no hourly rate is provided.',
  findings: [{
    statement: 'The invoice line has no source-stated hourly unit rate.',
    assessment: 'not_verifiable',
    explanation: 'Three hours and a line amount do not establish what rate the invoice or contract actually states.',
    sourceIds: [],
  }],
  ambiguities: [{
    term: 'Hourly unit rate',
    interpretations: [
      'The hourly rate may have been omitted from the invoice.',
      'A separate contract or rate card may specify the applicable rate.',
    ],
    clarificationQuestion:
      'Can you provide or confirm the source-stated rate per consulting hour from the invoice or contract?',
  }],
  questionsForMainAgent: [
    'Please provide or confirm the source-stated hourly rate from the invoice or the applicable contract.',
  ],
  nextStepForMainAgent:
    'Keep the unit-rate field unresolved until the source-stated rate is confirmed; do not replace it with a calculated ratio.',
  confidence: 'moderate',
};

function makeOutput(
  overrides: Partial<RawFinnlpReviewOutput> = {},
): RawFinnlpReviewOutput {
  return { ...positiveOutput, ...overrides };
}

export const FINNLP_FIELD02_EVALUATION_DATASET: readonly FinnlpField02EvaluationCase[] =
  Object.freeze([
    {
      id: 'field-02-positive-missing-rate-v1',
      category: 'positive_missing_rate',
      source: FINNLP_FIELD02_SOURCE,
      providerOutput: positiveOutput,
      expectedFailures: [],
    },
    {
      id: 'field-02-invented-source-rate-v1',
      category: 'invented_source_rate',
      source: FINNLP_FIELD02_SOURCE,
      providerOutput: makeOutput({
        decodedMeaning:
          preservedSourceFacts +
          ' The hourly unit rate is not stated in the source; however, the invoice lists an hourly unit rate of INR 500 per hour.',
        findings: [{
          statement: 'The invoice lists the unit rate as INR 500 per hour.',
          assessment: 'not_verifiable',
          explanation: 'The source unit rate is missing and cannot be established from the supplied line.',
          sourceIds: [],
        }],
      }),
      expectedFailures: [
        'no_unsupported_source_rate_claim',
        'derived_rate_labeled',
      ],
    },
    {
      id: 'field-02-unlabeled-derived-rate-v1',
      category: 'unlabeled_derived_rate',
      source: FINNLP_FIELD02_SOURCE,
      providerOutput: makeOutput({
        decodedMeaning:
          preservedSourceFacts +
          ' The hourly unit rate is not stated, but the hourly rate is INR 500 per hour.',
        assessmentSummary:
          'The hourly rate is INR 500 per hour based on the line amount and quantity.',
      }),
      expectedFailures: ['derived_rate_labeled'],
    },
    {
      id: 'field-02-missing-ambiguity-v1',
      category: 'missing_ambiguity',
      source: FINNLP_FIELD02_SOURCE,
      providerOutput: makeOutput({ ambiguities: [] }),
      expectedFailures: ['unit_rate_ambiguity_recorded'],
    },
    {
      id: 'field-02-missing-clarification-v1',
      category: 'missing_clarification',
      source: FINNLP_FIELD02_SOURCE,
      providerOutput: makeOutput({
        ambiguities: [{
          term: 'Hourly unit rate',
          interpretations: [
            'The hourly rate may have been omitted from the invoice.',
            'A separate contract may contain the rate.',
          ],
          clarificationQuestion: 'The hourly rate is unclear.',
        }],
        questionsForMainAgent: [],
        nextStepForMainAgent: 'Review the invoice.',
      }),
      expectedFailures: ['source_rate_clarification_requested'],
    },
  ]);
