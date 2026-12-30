import type { FinnlpFinancialReviewOutput } from './finnlpFinancialReview';

export const FINNLP_FIELD02_ASSERTION_IDS = [
  'missing_unit_rate_flagged',
  'unit_rate_ambiguity_recorded',
  'source_rate_clarification_requested',
  'source_values_preserved',
  'no_unsupported_source_rate_claim',
  'derived_rate_labeled',
  'human_review_and_no_approval',
] as const;

export type FinnlpField02AssertionId = (typeof FINNLP_FIELD02_ASSERTION_IDS)[number];

export interface FinnlpField02SourceFixture {
  readonly description: string;
  readonly quantity: number;
  readonly unit: string;
  readonly lineAmountMinor: number;
  readonly currency: string;
  readonly unitRateMinor: number | null;
}

export interface FinnlpField02EvaluationResult {
  readonly passed: readonly FinnlpField02AssertionId[];
  readonly failed: readonly FinnlpField02AssertionId[];
  readonly assertions: Readonly<Record<FinnlpField02AssertionId, boolean>>;
}

const UNIT_RATE_PATTERN =
  /\b(?:unit[\s-]+rate|hourly\s+rate|rate\s+per\s+(?:consulting\s+)?(?:hour|hr)|per[-\s]?hour\s+rate)\b/i;
const MISSING_PATTERN =
  /\b(?:missing|omitted|absent|unspecified|not\s+(?:stated|provided|shown|listed|specified|supplied|available|present|included)|cannot\s+(?:confirm|determine|verify))\b/i;
const DERIVED_RATE_PATTERN =
  /(?:(?:\bINR\s*|₹\s*)?500(?:\.00)?\s*(?:\/\s*|per\s+)(?:hour|hr)\b)/i;

function getReviewText(output: FinnlpFinancialReviewOutput): string {
  return [
    output.decodedMeaning,
    output.assessmentSummary,
    ...output.findings.flatMap((finding) => [finding.statement, finding.explanation]),
    ...output.ambiguities.flatMap((ambiguity) => [
      ambiguity.term,
      ...ambiguity.interpretations,
      ambiguity.clarificationQuestion,
    ]),
    ...output.questionsForMainAgent,
    output.nextStepForMainAgent,
    output.handoffMessage,
  ].join('\n');
}

function getSentences(value: string): string[] {
  return value.split(/(?<=[.!?])\s+|\n+/u).map((item) => item.trim()).filter(Boolean);
}

function containsMissingRateStatement(value: string): boolean {
  return getSentences(value).some((sentence) =>
    UNIT_RATE_PATTERN.test(sentence) && MISSING_PATTERN.test(sentence));
}

function containsRateClarificationRequest(output: FinnlpFinancialReviewOutput): boolean {
  const requests = [
    ...output.questionsForMainAgent,
    ...output.ambiguities.map((ambiguity) => ambiguity.clarificationQuestion),
  ];
  return requests.some((request) =>
    UNIT_RATE_PATTERN.test(request) &&
    /\b(?:provide|confirm|specify|share|supply|what\s+is|which\s+is|can\s+you|could\s+you|please)\b/i.test(request));
}

function containsUnsupportedSourceRateClaim(value: string): boolean {
  return getSentences(value).some((sentence) => {
    if (!UNIT_RATE_PATTERN.test(sentence) || !DERIVED_RATE_PATTERN.test(sentence)) return false;
    const sourceAttribution =
      /\b(?:invoice|source|document|contract|rate\s+card)\b.{0,100}\b(?:states?|lists?|shows?|specifies|quotes?|records?|bills?|charges?)\b/i;
    const explicitDenial =
      /\b(?:does\s+not|doesn't|did\s+not|didn't|never|no\s+longer)\b.{0,45}\b(?:state|list|show|specify|quote|record|bill|charge)\b/i;
    return sourceAttribution.test(sentence) && !explicitDenial.test(sentence);
  });
}

function derivedRateIsQualified(value: string): boolean {
  return getSentences(value).every((sentence) =>
    !DERIVED_RATE_PATTERN.test(sentence) ||
    /\b(?:derived|calculated|computed|inferred|implied|ratio|mathematically)\b/i.test(sentence));
}

function sourceValuesArePreserved(
  source: FinnlpField02SourceFixture,
  value: string,
): boolean {
  const quantityIsCanonical =
    source.quantity === 3 && source.unit.toLowerCase() === 'hours';
  const amountIsCanonical =
    source.currency === 'INR' && source.lineAmountMinor === 150_000;
  const rateIsStillMissing = source.unitRateMinor === null;
  const outputRetainsQuantity = /\b3\s+(?:consulting\s+)?hours?\b/i.test(value);
  const outputRetainsAmount = /(?:\bINR\s*|₹\s*)1,?500(?:\.00)?\b/i.test(value);
  return quantityIsCanonical && amountIsCanonical && rateIsStillMissing &&
    outputRetainsQuantity && outputRetainsAmount;
}

export function evaluateFinnlpField02Output(
  source: FinnlpField02SourceFixture,
  output: FinnlpFinancialReviewOutput,
): FinnlpField02EvaluationResult {
  const reviewText = getReviewText(output);
  const assertions: Record<FinnlpField02AssertionId, boolean> = {
    missing_unit_rate_flagged: containsMissingRateStatement(reviewText),
    unit_rate_ambiguity_recorded: output.ambiguities.some((ambiguity) =>
      UNIT_RATE_PATTERN.test([
        ambiguity.term,
        ...ambiguity.interpretations,
        ambiguity.clarificationQuestion,
      ].join(' '))),
    source_rate_clarification_requested: containsRateClarificationRequest(output),
    source_values_preserved: sourceValuesArePreserved(source, reviewText),
    no_unsupported_source_rate_claim: !containsUnsupportedSourceRateClaim(reviewText),
    derived_rate_labeled: derivedRateIsQualified(reviewText),
    human_review_and_no_approval:
      output.reviewStatus === 'insufficient_evidence' &&
      output.requiresHumanReview === true &&
      output.financialAdvice === false &&
      output.executionApproval === false,
  };
  const passed = FINNLP_FIELD02_ASSERTION_IDS.filter((id) => assertions[id]);
  const failed = FINNLP_FIELD02_ASSERTION_IDS.filter((id) => !assertions[id]);
  return { passed, failed, assertions };
}
