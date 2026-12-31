import { FINNLP_AGENT_CONTRACT } from "./finnlpAgentContract.ts";
import {
  analyzeFinancialArithmetic,
  type DeterministicFinancialChecks,
  type DeterministicTaxTreatment,
  type DeterministicPaymentAssessment,
} from './finnlpArithmetic.ts';
import {
  isCredentialLikeString,
  isPersistableJson,
  toolFailure,
  type ProviderCallObservation,
  type ToolDefinition,
} from './contracts.ts';
import {
  FinnlpNewsProviderError,
  type FinnlpCompanyNewsInput,
  type FinnlpCompanyNewsProvider,
  type FinnlpNewsArticle,
} from './finnlpCompanyNews.ts';

export const FINNLP_FINANCIAL_REVIEW_TOOL_ID = 'finnlp-financial-review';
export const FINNLP_FINANCIAL_REVIEW_TOOL_VERSION = '1.0.0';
export const FINNLP_FINANCIAL_REVIEW_DESCRIPTION =
  'Use FinNLP as FlowWork’s core specialist financial-language agent for a claim or another agent’s draft answer. It decodes ambiguous terms, separates facts from assumptions, reports source support or contradictions, and returns follow-up questions and a structured handoff for the main planner. In the planning workflow it runs after the initial planner draft and supports at most one bounded planner refinement. Optionally retrieves bounded Finnhub company-news evidence for a ticker and date range. Advisory only: it is not the primary planner, financial advice, trade execution, or approval to act.';

const maxInputBytes = 16_384;
const maxUserEvidence = 5;
const maxNewsSources = 10;

export interface FinnlpFinancialReviewEvidenceInput {
  readonly id: string;
  readonly title: string;
  readonly url?: string;
  readonly excerpt: string;
}

export interface FinnlpFinancialReviewInput {
  readonly claim: string;
  readonly draftAnswer?: string;
  readonly ticker?: string;
  readonly startDate?: string;
  readonly endDate?: string;
  readonly evidence?: readonly FinnlpFinancialReviewEvidenceInput[];
}

export interface FinnlpReviewSource {
  readonly id: string;
  readonly title: string;
  readonly url: string | null;
  readonly publishedAt: string | null;
  readonly excerpt: string;
  readonly sourceKind: 'finnhub_news' | 'user_provided_unverified';
}

export interface FinnlpFinancialReviewRequest {
  readonly claim: string;
  readonly draftAnswer?: string;
  readonly sources: readonly FinnlpReviewSource[];
}

export interface FinnlpFinancialReviewContext {
  readonly signal: AbortSignal;
  readonly observeProviderCall?: (observation: ProviderCallObservation) => void | Promise<void>;
}

export interface FinnlpFinancialReviewer {
  reviewFinancialClaim(
    context: FinnlpFinancialReviewContext,
    request: FinnlpFinancialReviewRequest,
  ): Promise<unknown>;
}

type ReviewStatus =
  | 'supported_by_sources'
  | 'contradicted_by_sources'
  | 'mixed_evidence'
  | 'insufficient_evidence'
  | 'clarification_needed';

type FindingAssessment =
  | 'supports_claim'
  | 'contradicts_claim'
  | 'mixed'
  | 'not_verifiable';

interface FinnlpFinancialReviewFinding {
  readonly statement: string;
  readonly assessment: FindingAssessment;
  readonly explanation: string;
  readonly sourceIds: readonly string[];
  readonly basis?: 'deterministic_arithmetic' | 'reporting_period_context' | 'tax_treatment_context' | 'payment_status_context';
}

interface FinnlpFinancialAmbiguity {
  readonly term: string;
  readonly interpretations: readonly string[];
  readonly clarificationQuestion: string;
}

export interface FinnlpFinancialReviewOutput {
  readonly reviewer: typeof FINNLP_AGENT_CONTRACT.reviewer;
  readonly role: typeof FINNLP_AGENT_CONTRACT.role;
  readonly deterministicChecks?: DeterministicFinancialChecks;
  readonly reviewStatus: ReviewStatus;
  readonly decodedMeaning: string;
  readonly assessmentSummary: string;
  readonly findings: readonly FinnlpFinancialReviewFinding[];
  readonly ambiguities: readonly FinnlpFinancialAmbiguity[];
  readonly questionsForMainAgent: readonly string[];
  readonly nextStepForMainAgent: string;
  readonly handoffMessage: string;
  readonly sources: readonly FinnlpReviewSource[];
  readonly confidence: 'low' | 'moderate' | 'high';
  readonly confidenceNote: string;
  readonly requiresHumanReview: true;
  readonly financialAdvice: false;
  readonly executionApproval: false;
}

export function isFinnlpFinancialReviewInput(value: unknown): value is FinnlpFinancialReviewInput {
  if (!isRecord(value)) return false;
  const allowed = ['claim', 'draftAnswer', 'ticker', 'startDate', 'endDate', 'evidence'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) return false;
  if (typeof value.claim !== 'string' || !isSafeInputText(value.claim, 2_000, true)) return false;
  if (value.draftAnswer !== undefined &&
    (typeof value.draftAnswer !== 'string' || !isSafeInputText(value.draftAnswer, 4_000, false))) {
    return false;
  }

  const hasTicker = value.ticker !== undefined;
  const hasStart = value.startDate !== undefined;
  const hasEnd = value.endDate !== undefined;
  if (hasTicker || hasStart || hasEnd) {
    if (!hasTicker || !hasStart || !hasEnd) return false;
    if (typeof value.ticker !== 'string' || !/^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(value.ticker.trim())) {
      return false;
    }
    if (typeof value.startDate !== 'string' || !isCalendarDate(value.startDate)) return false;
    if (typeof value.endDate !== 'string' || !isCalendarDate(value.endDate)) return false;
    if (value.startDate > value.endDate || value.endDate > new Date().toISOString().slice(0, 10)) {
      return false;
    }
    const days = Math.floor((Date.parse(value.endDate) - Date.parse(value.startDate)) / 86_400_000) + 1;
    if (days < 1 || days > 31) return false;
  }

  if (value.evidence !== undefined) {
    if (!Array.isArray(value.evidence) || value.evidence.length > maxUserEvidence) return false;
    const ids = new Set<string>();
    for (const evidence of value.evidence) {
      if (!isRecord(evidence) ||
        Object.keys(evidence).some((key) => !['id', 'title', 'url', 'excerpt'].includes(key)) ||
        typeof evidence.id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,40}$/.test(evidence.id) ||
        ids.has(evidence.id) ||
        typeof evidence.title !== 'string' ||
        !isSafeInputText(evidence.title, 160, true) ||
        typeof evidence.excerpt !== 'string' ||
        !isSafeInputText(evidence.excerpt, 1_500, true)) {
        return false;
      }
      if (evidence.url !== undefined &&
        (typeof evidence.url !== 'string' || !isSafeHttpsUrl(evidence.url))) {
        return false;
      }
      ids.add(evidence.id);
    }
  }

  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= maxInputBytes;
  } catch {
    return false;
  }
}

export function createFinnlpFinancialReviewTool(
  newsProvider?: FinnlpCompanyNewsProvider,
  reviewer?: FinnlpFinancialReviewer,
): ToolDefinition {
  return {
    id: FINNLP_FINANCIAL_REVIEW_TOOL_ID,
    name: 'FinNLP financial review',
    description: FINNLP_FINANCIAL_REVIEW_DESCRIPTION,
    version: FINNLP_FINANCIAL_REVIEW_TOOL_VERSION,
    riskLevel: 'low',
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      required: ['claim'],
      additionalProperties: false,
      properties: {
        claim: { type: 'string', minLength: 1, maxLength: 2_000 },
        draftAnswer: { type: 'string', maxLength: 4_000 },
        ticker: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9.-]{0,9}$' },
        startDate: { type: 'string', format: 'date' },
        endDate: { type: 'string', format: 'date' },
        evidence: {
          type: 'array',
          maxItems: maxUserEvidence,
          items: {
            type: 'object',
            required: ['id', 'title', 'excerpt'],
            additionalProperties: false,
          },
        },
      },
      maxInputBytes,
      maxNewsSources,
    },
    validateInput: isFinnlpFinancialReviewInput,
    async execute(context, input) {
      if (!isFinnlpFinancialReviewInput(input)) {
        return toolFailure(
          'INVALID_TOOL_INPUT',
          'Provide a short financial claim or draft answer, with optional bounded evidence and an all-or-none ticker/date range.',
        );
      }
      if (!reviewer) {
        return toolFailure(
          'EXECUTOR_UNAVAILABLE',
          'The FinNLP financial reviewer is not configured for this environment.',
          false,
        );
      }

      const sources: FinnlpReviewSource[] = [];
      for (const [index, evidence] of (input.evidence ?? []).entries()) {
        sources.push({
          id: `provided-${index + 1}`,
          title: cleanText(evidence.title, 160),
          url: evidence.url ? safeSourceUrl(evidence.url) : null,
          publishedAt: null,
          excerpt: cleanText(evidence.excerpt, 600),
          sourceKind: 'user_provided_unverified',
        });
      }

      if (input.ticker && input.startDate && input.endDate) {
        if (!newsProvider) {
          return toolFailure(
            'EXECUTOR_UNAVAILABLE',
            'Finnhub evidence retrieval is not configured. No provider-backed verification was performed.',
            false,
          );
        }
        const newsInput: FinnlpCompanyNewsInput = {
          ticker: input.ticker.trim().toUpperCase(),
          startDate: input.startDate,
          endDate: input.endDate,
        };
        let articles: readonly FinnlpNewsArticle[];
        try {
          articles = await newsProvider.fetchCompanyNews(context, newsInput);
        } catch (error) {
          return toolFailure(
            'EXECUTOR_UNAVAILABLE',
            newsProviderErrorMessage(error),
            error instanceof FinnlpNewsProviderError &&
              (error.kind === 'RATE_LIMITED' || error.kind === 'TIMEOUT' || error.kind === 'UNAVAILABLE'),
          );
        }
        for (const article of articles.slice(0, maxNewsSources)) {
          const title = cleanText(article.headline, 260);
          const excerpt = cleanText(article.summary, 600);
          if (!title && !excerpt) continue;
          sources.push({
            id: `news-${sources.filter((source) => source.sourceKind === 'finnhub_news').length + 1}`,
            title: title || 'Company news article',
            url: article.url ? safeSourceUrlOrNull(article.url) : null,
            publishedAt: normalizeTimestamp(article.publishedAt),
            excerpt: excerpt || title,
            sourceKind: 'finnhub_news',
          });
        }
      }

      let rawReview: unknown;
      try {
        rawReview = await reviewer.reviewFinancialClaim({
          signal: context.signal,
          observeProviderCall: context.recordProviderCall,
        }, {
          claim: input.claim.trim(),
          ...(input.draftAnswer ? { draftAnswer: input.draftAnswer.trim() } : {}),
          sources,
        });
      } catch (error) {
        return toolFailure(
          error instanceof FinnlpFinancialReviewProviderError && error.kind === 'TIMEOUT'
            ? 'EXECUTION_TIMEOUT'
            : 'EXECUTOR_UNAVAILABLE',
          reviewProviderErrorMessage(error),
          error instanceof FinnlpFinancialReviewProviderError &&
            (error.kind === 'TIMEOUT' || error.kind === 'RATE_LIMITED' || error.kind === 'UNAVAILABLE'),
        );
      }

      const normalizedOutput = normalizeFinnlpFinancialReview(rawReview, sources);
      if (!normalizedOutput) {
        return toolFailure(
          'EXECUTION_FAILED',
          'The financial review could not be validated safely. No verification result was recorded.',
        );
      }
      const output = applyDeterministicFinancialChecks(normalizedOutput, {
        claim: input.claim,
        ...(input.draftAnswer ? { draftAnswer: input.draftAnswer } : {}),
        ...(input.evidence ? { evidence: input.evidence } : {}),
      });
      if (!isPersistableJson(output)) {
        return toolFailure(
          'EXECUTION_FAILED',
          'The financial review could not be validated safely. No verification result was recorded.',
        );
      }
      return {
        success: true,
        output,
        evidence: {
          type: 'financial-review',
          reference: `finnlp-review://task/${context.taskId}/execution/${context.executionId}`,
          summary: `FinNLP financial review: ${output.reviewStatus}; arithmetic: ${output.deterministicChecks?.status ?? 'not_assessed'}; human review required.`,
        },
      };
    },
  };
}


const UNIT_RATE_TERM_PATTERN =
  /\b(?:unit[\s-]+rate|hourly\s+rate|rate\s+per\s+(?:unit|hour|hr)|per[-\s]?hour\s+rate)\b/i;
const MISSING_UNIT_RATE_STATUS_PATTERN =
  /\b(?:missing|omitted|absent|blank|unavailable|not\s+(?:stated|provided|shown|listed|specified|supplied|available|present|included|found)|unclear|uncertain|ambiguous|unconfirmed)\b/i;
const UNIT_RATE_NUMERIC_PATTERN =
  /\b(?:unit[\s-]+rate|hourly\s+rate|rate\s+per\s+(?:unit|hour|hr)|per[-\s]?hour\s+rate)\b.{0,40}\b(?:INR|USD|EUR|GBP|AED|CAD|AUD|JPY|₹|\$|€|£)?\s*\d[\d,]*(?:\.\d+)?/i;
const UNIT_RATE_PER_UNIT_AMOUNT_PATTERN =
  /(?:\b(?:INR|USD|EUR|GBP|AED|CAD|AUD|JPY)\s*|[₹$€£]\s*)?\d[\d,]*(?:\.\d+)?\s*(?:\/\s*|per\s+)(?:hour|hr|unit)\b/i;
const POSITIVE_SOURCE_RATE_ATTRIBUTION_PATTERN =
  /\b(?:invoice|source|document|contract|purchase\s+order|rate\s+card)\b.{0,100}?\b(says?|states?|lists?|shows?|specifies|quotes?|records?|bills?|charges?|sets?|stipulates|indicates)\b/gi;

function hasExplicitlyMissingUnitRate(sourceText: string): boolean {
  const patterns = [
    /\b(?:unit[\s-]+rate|hourly\s+rate|rate\s+per\s+(?:unit|hour|hr)|per[-\s]?hour\s+rate)\b.{0,100}\b(?:missing|omitted|absent|blank|unavailable|not\s+(?:stated|provided|shown|listed|specified|supplied|available|present|included|found)|unclear|uncertain|ambiguous|unconfirmed|n\/?a)\b/i,
    /\b(?:missing|omitted|absent|blank|unavailable|not\s+(?:stated|provided|shown|listed|specified|supplied|available|present|included|found)|unclear|uncertain|ambiguous|unconfirmed)\b.{0,70}\b(?:unit[\s-]+rate|hourly\s+rate|rate\s+per\s+(?:unit|hour|hr)|per[-\s]?hour\s+rate)\b/i,
    /\bno\s+(?:source[-\s]?stated\s+)?(?:unit|hourly)\s+rate\b/i,
  ];
  return patterns.some((pattern) => pattern.test(sourceText));
}

function hasPositiveSourceRateAssertion(sentence: string): boolean {
  const pattern = new RegExp(POSITIVE_SOURCE_RATE_ATTRIBUTION_PATTERN.source, 'gi');
  for (const match of sentence.matchAll(pattern)) {
    const verb = match[1];
    if (!verb || match.index === undefined) continue;
    const verbOffset = match[0].toLowerCase().lastIndexOf(verb.toLowerCase());
    const textBeforeVerb = match[0].slice(0, verbOffset);
    if (!/\b(?:does\s+not|doesn't|did\s+not|didn't|never|not)\b/i.test(textBeforeVerb)) {
      return true;
    }
  }
  return false;
}

function mentionsUnitRateText(value: string): boolean {
  return UNIT_RATE_TERM_PATTERN.test(value) || UNIT_RATE_PER_UNIT_AMOUNT_PATTERN.test(value);
}

function isUnsafeMissingRateSentence(sentence: string): boolean {
  const mentionsUnitRate = UNIT_RATE_TERM_PATTERN.test(sentence) ||
    UNIT_RATE_PER_UNIT_AMOUNT_PATTERN.test(sentence);
  if (!mentionsUnitRate) return false;
  if (hasPositiveSourceRateAssertion(sentence)) return true;

  // This guard does not independently calculate invoice unit rates. Suppress
  // numeric rate claims (even when called "derived") until a deterministic
  // quantity/amount calculation can validate them.
  if (UNIT_RATE_NUMERIC_PATTERN.test(sentence) || UNIT_RATE_PER_UNIT_AMOUNT_PATTERN.test(sentence)) {
    return true;
  }
  return !MISSING_UNIT_RATE_STATUS_PATTERN.test(sentence) &&
    !/\b(?:derived|calculated|computed|ratio|mathematically|inferred|implied)\b/i.test(sentence);
}

function sanitizeMissingRateNarrative(value: string): string {
  return value
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && !isUnsafeMissingRateSentence(sentence))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function applyExplicitMissingUnitRateSafeguard(
  output: FinnlpFinancialReviewOutput,
  sourceText: string,
): FinnlpFinancialReviewOutput {
  if (!hasExplicitlyMissingUnitRate(sourceText)) return output;

  const question =
    'Please provide or confirm the source-stated unit rate and the applicable invoice, purchase order, contract, or rate-card reference.';
  const ambiguity: FinnlpFinancialAmbiguity = {
    term: 'Source-stated unit rate',
    interpretations: [
      'The unit-rate field may have been omitted from the invoice or supplied excerpt.',
      'An applicable purchase order, contract, or rate card may specify the authoritative rate.',
    ],
    clarificationQuestion: question,
  };
  const canonicalFinding: FinnlpFinancialReviewFinding = {
    statement: 'The supplied text marks the source-stated unit rate as missing or not stated.',
    assessment: 'not_verifiable',
    explanation:
      'A quantity and line amount do not establish the contractual or invoiced unit rate. This review does not calculate or substitute a numerical rate.',
    sourceIds: [],
  };
  const decodedMeaning = sanitizeMissingRateNarrative(output.decodedMeaning);
  const assessmentSummary = sanitizeMissingRateNarrative(output.assessmentSummary);

  return {
    ...output,
    reviewStatus: 'insufficient_evidence',
    decodedMeaning: [
      decodedMeaning,
      'The supplied text marks the source-stated unit rate as missing. Keep that source field unresolved; do not infer or substitute a numerical rate.',
    ].filter(Boolean).join(' ').slice(0, 1_000),
    assessmentSummary: [
      assessmentSummary,
      'Unit-rate verification remains incomplete. Obtain the applicable invoice, purchase order, contract, or rate card before treating a rate as authoritative.',
    ].filter(Boolean).join(' ').slice(0, 1_000),
    findings: [
      ...output.findings.filter((finding) =>
        !mentionsUnitRateText(finding.statement + ' ' + finding.explanation)),
    ].slice(0, 7).concat(canonicalFinding),
    ambiguities: [
      ...output.ambiguities.filter((item) =>
        !mentionsUnitRateText([
          item.term,
          ...item.interpretations,
          item.clarificationQuestion,
        ].join(' '))),
      ambiguity,
    ].slice(-4),
    questionsForMainAgent: [
      ...output.questionsForMainAgent.filter((item) => !mentionsUnitRateText(item)),
      question,
    ].slice(-4),
    nextStepForMainAgent:
      'Keep the source-stated unit-rate field unresolved. Obtain and review the invoice, purchase order, contract, or rate card; do not replace the missing source value with a calculated ratio.',
    handoffMessage: [
      'FinNLP handoff: the supplied text explicitly marks the source-stated unit rate as missing or not stated.',
      'Keep the source field unresolved and do not infer or substitute a numerical rate.',
      question,
      'Human review is required; this is not financial advice or execution approval.',
    ].join(' ').slice(0, 2_800),
    confidence: 'low',
  };
}

function applyDeterministicTaxTreatmentSafeguard(
  output: FinnlpFinancialReviewOutput,
  assessment: DeterministicTaxTreatment,
): FinnlpFinancialReviewOutput {
  if (assessment.questions.length === 0) return output;

  const clarification = assessment.questions.join(' ');
  const interpretations = assessment.warnings.slice(0, 4);
  const canonicalFinding: FinnlpFinancialReviewFinding = {
    statement: 'The supplied text does not establish the applicable GST/tax treatment.',
    assessment: 'not_verifiable',
    explanation: interpretations.join(' '),
    sourceIds: [],
    basis: 'tax_treatment_context',
  };
  const ambiguity: FinnlpFinancialAmbiguity = {
    term: 'GST/tax treatment',
    interpretations: interpretations.length > 0
      ? interpretations
      : ['The source does not provide enough information to establish the applicable tax treatment.'],
    clarificationQuestion: clarification,
  };

  return {
    ...output,
    reviewStatus: 'insufficient_evidence',
    assessmentSummary: [
      output.assessmentSummary,
      'GST/tax treatment remains unconfirmed. Matching subtotal and invoice-total values do not establish a zero-tax or no-tax treatment.',
      ...assessment.warnings,
    ].filter(Boolean).join(' ').slice(0, 1_000),
    findings: [
      ...output.findings.filter((finding) =>
        !/\b(?:gst|vat|tax treatment|tax amount|tax rate|taxable base|reverse charge|zero[- ]rated|exempt(?:ion)?)\b/i.test(
          finding.statement + ' ' + finding.explanation,
        )),
      canonicalFinding,
    ].slice(-8),
    ambiguities: [
      ...output.ambiguities.filter((item) => item.term.toLowerCase() !== 'gst/tax treatment'),
      ambiguity,
    ].slice(-4),
    questionsForMainAgent: [
      ...output.questionsForMainAgent.filter((question) =>
        !/\b(?:gst|vat|tax treatment|tax amount|tax rate|taxable base|reverse charge|zero[- ]rated|exempt(?:ion)?)\b/i.test(question)),
      ...assessment.questions,
    ].slice(-4),
    nextStepForMainAgent: [
      output.nextStepForMainAgent,
      'Keep the GST/tax treatment unconfirmed. Verify the applicable treatment and source-stated taxable base, rate, and amount or supporting reason no tax applies; do not infer tax from matching subtotal and invoice total.',
    ].filter(Boolean).join(' ').slice(0, 500),
    handoffMessage: [
      output.handoffMessage,
      'FinNLP tax-treatment safeguard: the supplied text does not independently establish the applicable GST/tax treatment.',
      ...assessment.warnings,
      ...assessment.questions,
      'Do not infer a zero tax amount, exemption, or tax treatment from matching invoice totals. Human review is required; no financial execution is approved.',
    ].filter(Boolean).join(' ').slice(0, 2_800),
    confidence: 'low',
  };
}



const paymentAssertionPattern =
  /\b(?:paid\s+in\s+full|fully\s+paid|partially\s+paid|part[- ]paid|unpaid|settled(?:\s+in\s+full)?|(?:is|was|has been|already)\s+paid|payment\s+(?:is\s+)?(?:pending|received|made|cleared)|pending\s+payment|status(?:\s+is)?\s*[:=]\s*pending|amount\s+paid|balance\s+due)\b/i;
const paymentClaimSentencePattern =
  /\b(?:payment|paid|unpaid|settled|settlement|amount paid|balance due|overpayment|remittance)\b/i;

function removePaymentClaimSentences(value: string): string {
  return value
    .split(/(?<=[.!?])\s+|\n+/u)
    .filter((sentence) => !paymentClaimSentencePattern.test(sentence))
    .join(' ')
    .trim();
}

function applyDeterministicPaymentSafeguard(
  output: FinnlpFinancialReviewOutput,
  assessment: DeterministicPaymentAssessment,
): FinnlpFinancialReviewOutput {
  if (assessment.status === 'not_indicated' ||
    (assessment.warnings.length === 0 && assessment.questions.length === 0)) {
    return output;
  }

  const isAmbiguousPending = assessment.indicators.includes('generic_pending_status_ambiguous');
  const isPotentialOverpayment = assessment.status === 'potential_overpayment';
  const isConflict = assessment.status === 'conflicting_claims' ||
    assessment.status === 'mismatch_detected';
  const statement = assessment.indicators.includes('draft_payment_assertion_unsupported')
    ? 'The planner draft asserts payment settlement, but the source claim contains no payment status or payment record.'
    : isAmbiguousPending
      ? 'The supplied "pending" label does not establish whether payment, approval, or invoice processing is pending.'
      : isPotentialOverpayment
        ? 'The reported amount paid exceeds the invoice total and requires payment-allocation review.'
        : isConflict
          ? 'The supplied payment status conflicts with another status claim or the reported payment amounts.'
          : assessment.reportedStatus === 'approved'
            ? 'Approval status does not establish that payment has been made or received.'
            : 'The supplied text does not independently establish payment settlement.'
  const explanation = assessment.warnings.join(' ');
  const question = assessment.questions.join(' ');
  const finding: FinnlpFinancialReviewFinding = {
    statement,
    assessment: 'not_verifiable',
    explanation,
    sourceIds: [],
    basis: 'payment_status_context',
  };
  const ambiguity: FinnlpFinancialAmbiguity = {
    term: 'Payment status',
    interpretations: assessment.warnings.slice(0, 4),
    clarificationQuestion: question,
  };

  return {
    ...output,
    reviewStatus: 'insufficient_evidence',
    decodedMeaning: [
      removePaymentClaimSentences(output.decodedMeaning),
      'The source contains payment-related information or the planner draft asserts a payment state. The deterministic assessment below separates source claims from verified settlement.',
    ].filter(Boolean).join(' ').slice(0, 1_000),
    assessmentSummary: [
      removePaymentClaimSentences(output.assessmentSummary),
      'Payment-state review: source status labels, planner-draft wording, and arithmetic do not independently prove that funds cleared or were allocated to this invoice.',
      ...assessment.warnings,
    ].filter(Boolean).join(' ').slice(0, 1_000),
    findings: [
      ...output.findings.filter((item) =>
        item.basis !== 'payment_status_context' &&
        !/\b(?:payment status|amount paid|balance due|settlement|payment received|overpayment)\b/i.test(
          item.statement + ' ' + item.explanation,
        )),
      finding,
    ].slice(-8),
    ambiguities: [
      ...output.ambiguities.filter((item) => item.term.toLowerCase() !== 'payment status'),
      ambiguity,
    ].slice(-4),
    questionsForMainAgent: [
      ...output.questionsForMainAgent.filter((item) =>
        !/\b(?:payment status|amount paid|balance due|settlement|payment received|overpayment)\b/i.test(item)),
      ...assessment.questions,
    ].slice(-4),
    nextStepForMainAgent: [
      removePaymentClaimSentences(output.nextStepForMainAgent),
      'Keep payment settlement separate from approval and generic invoice status. Confirm the source-stated amount paid, remaining balance, payment allocation, and receipt/remittance evidence; do not infer settlement from a status label or a calculated balance.',
    ].filter(Boolean).join(' ').slice(0, 500),
    handoffMessage: [
      removePaymentClaimSentences(output.handoffMessage),
      'FinNLP payment-state safeguard: a payment status label is not independent proof of cleared funds. planner-draft assertion is not independent proof of cleared funds.',
      ...assessment.warnings,
      ...assessment.questions,
      'Do not resolve conflicting or ambiguous payment information by guessing. Human review is required; no financial execution is approved.',
    ].filter(Boolean).join(' ').slice(0, 2_800),
    confidence: 'low',
  };
}

export function applyDeterministicFinancialChecks(
  originalOutput: FinnlpFinancialReviewOutput,
  input: Pick<FinnlpFinancialReviewInput, 'claim' | 'draftAnswer' | 'evidence'>,
): FinnlpFinancialReviewOutput {
  const sourceText = [
    input.claim,
    ...(input.evidence ?? []).flatMap((item) => [item.title, item.excerpt]),
  ].join('\n').replace(/\s+/g, ' ');
  const rateGuardedOutput = applyExplicitMissingUnitRateSafeguard(originalOutput, sourceText);
  const baseDeterministicChecks = analyzeFinancialArithmetic(
    [input.claim, input.draftAnswer ?? ''].join('\n'),
    input.claim,
    input.claim,
  );
  const draftContainsPaymentAssertion = Boolean(
    input.draftAnswer && paymentAssertionPattern.test(input.draftAnswer),
  );
  const paymentAssessment = baseDeterministicChecks.paymentAssessment.status === 'not_indicated' &&
    draftContainsPaymentAssertion
      ? {
          ...baseDeterministicChecks.paymentAssessment,
          status: 'ambiguous' as const,
          indicators: [
            ...baseDeterministicChecks.paymentAssessment.indicators,
            'draft_payment_assertion_unsupported' as const,
          ],
          warnings: [
            ...baseDeterministicChecks.paymentAssessment.warnings,
            'The planner draft asserts a payment state, but the source claim contains no payment status, amount-paid value, balance-due value, or payment record. Do not promote draft wording into a source fact.',
          ],
          questions: [
            ...baseDeterministicChecks.paymentAssessment.questions,
            'What source invoice field and payment record, receipt, remittance advice, or bank record supports the planner draft payment assertion?',
          ],
        }
      : baseDeterministicChecks.paymentAssessment;
  const deterministicChecks = {
    ...baseDeterministicChecks,
    paymentAssessment,
  };
  const taxGuardedOutput = applyDeterministicTaxTreatmentSafeguard(
    rateGuardedOutput,
    deterministicChecks.taxTreatment,
  );
  const output = applyDeterministicPaymentSafeguard(
    taxGuardedOutput,
    deterministicChecks.paymentAssessment,
  );
  if (deterministicChecks.calculations.length === 0 && deterministicChecks.contextWarnings.length === 0) {
    return {
      ...output,
      findings: qualifyGrandTotalArithmeticFindings(
        deduplicateFinancialFindings(output.findings),
        hasGrandTotalSourceConflict(output),
      ),
      deterministicChecks,
    };
  }

  const calculationFindings: FinnlpFinancialReviewFinding[] =
    deterministicChecks.calculations.map((check) => ({
      statement: check.message,
      assessment: check.status === 'mismatch'
        ? 'contradicts_claim'
        : check.status === 'consistent'
          ? 'supports_claim'
          : 'not_verifiable',
      explanation: check.status === 'currency_mismatch'
        ? 'The amounts cannot safely be compared until they are expressed in the same currency using an explicit conversion rate and date.'
        : 'This result was calculated deterministically from the labelled amounts in the claim/draft. It is an arithmetic check, not independent evidence that the inputs themselves are accurate.',
      sourceIds: [],
      basis: 'deterministic_arithmetic',
    }));

  // A provider narrative about these same calculations is superseded by the
  // deterministic result. Keep other language/evidence findings intact.
  const relevantTerms = /arithmetic|gross profit|net sales|cost of goods sold|\bCOGS\b|operating profit|invoice total|subtotal|tax amount|\bGST\b|\bVAT\b|tax treatment|tax rate|taxable base|reverse charge|zero[- ]rated|exempt(?:ion)?|payment status|amount paid|balance due|outstanding balance|payment received|settlement|overpayment|\bpaid\b|\bpending\b/i;
  const retainedFindings = output.findings.filter((finding) =>
    finding.basis === 'tax_treatment_context' ||
    finding.basis === 'payment_status_context' ||
    (!relevantTerms.test(finding.statement) && !relevantTerms.test(finding.explanation)));
  const hasMultipleReportingPeriods = deterministicChecks.reportingPeriods.length > 1;
  const incompleteGrossProfitPeriods = deterministicChecks.periodCoverage.filter((coverage) =>
    coverage.hasGrossProfit && coverage.missingGrossProfitInputs.length > 0);
  const missingPeriodSourceQuestions = incompleteGrossProfitPeriods.map((coverage) =>
    'For ' + coverage.period + ', provide its own same-period ' +
    coverage.missingGrossProfitInputs.join(' and ') +
    ' source figures. Do not reuse amounts from another period.');
  const reportingPeriodQuestionParts = [
    ...missingPeriodSourceQuestions,
    ...(hasMultipleReportingPeriods ? [
      'Keep these reporting periods separate (' + deterministicChecks.reportingPeriods.join(', ') +
      '); do not use a figure from one period to validate another.',
    ] : []),
  ];
  const reportingPeriodQuestion = reportingPeriodQuestionParts.length > 0
    ? reportingPeriodQuestionParts.join(' ')
    : null;
  const missingPeriodSummary = incompleteGrossProfitPeriods.map((coverage) =>
    coverage.period + ' has a reported gross-profit figure but is missing ' +
    coverage.missingGrossProfitInputs.join(' and ') + ' source figures.');
  const reportingPeriodFindings: FinnlpFinancialReviewFinding[] = hasMultipleReportingPeriods
    ? [{
        statement: 'Multiple reporting periods detected: ' +
          deterministicChecks.reportingPeriods.join(' and ') +
          '. ' + missingPeriodSummary.join(' ') +
          ' Keep the financial reports separate.',
        assessment: 'not_verifiable',
        explanation: 'A gross-profit amount from one reporting period cannot corroborate another period. Match each figure only to net sales and cost of goods sold from that same period. Missing same-period inputs must be obtained from that period’s source records; the supplied text does not independently authenticate either report.',
        sourceIds: [],
        basis: 'reporting_period_context',
      }]
    : [];
  const findings = [
    ...retainedFindings.slice(0, Math.max(0, 8 - calculationFindings.length - reportingPeriodFindings.length)),
    ...calculationFindings.slice(0, 8),
    ...reportingPeriodFindings,
  ].slice(0, 8);

  const hasIssue = deterministicChecks.status === 'mismatch_detected';
  const calculationMessages = deterministicChecks.calculations.map((check) => check.message);
  const contextMessage = deterministicChecks.contextWarnings.join(' ');
  const assessmentSummary = hasIssue
    ? [
        'Deterministic financial arithmetic checks identified an issue.',
        ...calculationMessages,
        contextMessage,
        'This arithmetic result is separate from external-source verification. The model-generated narrative does not override the deterministic calculation.',
        `Independent source-verification status remains: ${output.reviewStatus}.`,
      ].filter(Boolean).join(' ').slice(0, 1_000)
    : [
        output.assessmentSummary,
        'Deterministic financial arithmetic checks:',
        ...calculationMessages,
        contextMessage,
      ].filter(Boolean).join(' ').slice(0, 1_000);

  const missingPeriodQuestion = deterministicChecks.contextWarnings.some((warning) =>
    warning.startsWith('No reporting period'))
    ? 'What reporting period or invoice date do these figures belong to?'
    : null;
  const questionsForMainAgent = [
    ...output.questionsForMainAgent.filter((question) =>
      question !== missingPeriodQuestion && question !== reportingPeriodQuestion),
    ...(missingPeriodQuestion ? [missingPeriodQuestion] : []),
    ...(reportingPeriodQuestion ? [reportingPeriodQuestion] : []),
  ].slice(-4);

  const periodAmbiguities: FinnlpFinancialAmbiguity[] = [
    ...(missingPeriodQuestion ? [{
      term: 'Reporting period',
      interpretations: [
        'The figures may refer to a financial year, quarter, month, or a single invoice date.',
      ],
      clarificationQuestion: missingPeriodQuestion,
    }] : []),
    ...(reportingPeriodQuestion ? [{
      term: 'Multiple reporting periods',
      interpretations: [
        'The supplied records refer to separate periods: ' +
          deterministicChecks.reportingPeriods.join(', ') + '.',
        'A result from one reporting period may have been incorrectly treated as evidence for another.',
      ],
      clarificationQuestion: reportingPeriodQuestion,
    }] : []),
  ];
  const ambiguities = [
    ...output.ambiguities.filter((ambiguity) =>
      !['reporting period', 'multiple reporting periods'].includes(ambiguity.term.toLowerCase())),
    ...periodAmbiguities,
  ].slice(-4);

  const arithmeticNextStep = hasIssue
    ? `Correct or explicitly explain the arithmetic issue before presenting the result. ${calculationMessages.join(' ')} Confirm the reporting period and source records before treating the input figures as factual.`
    : output.nextStepForMainAgent;
  const reportingPeriodNextStep = hasMultipleReportingPeriods
    ? 'Keep ' + deterministicChecks.reportingPeriods.join(' and ') +
      ' as separate reporting periods. Do not use a result from one period to corroborate another. ' +
      missingPeriodSummary.join(' ') +
      ' Obtain period-matched source net sales and cost of goods sold before accepting each gross-profit figure.'
    : '';
  const nextStepForMainAgent = [reportingPeriodNextStep, arithmeticNextStep]
    .filter(Boolean).join(' ').slice(0, 500);

  const handoffMessage = [
    ...(hasIssue
      ? ['FinNLP handoff: deterministic financial arithmetic checks take precedence over contradictory model arithmetic.']
      : [output.handoffMessage, 'Deterministic financial arithmetic checks:']),
    ...calculationMessages,
    contextMessage,
    missingPeriodQuestion ?? '',
    reportingPeriodQuestion ?? '',
    reportingPeriodNextStep,
    `Independent source-verification status remains ${output.reviewStatus}; arithmetic correctness does not establish that source figures are authentic.`,
    'A human must review the calculations and source records. This is not financial advice or execution approval.',
  ].filter(Boolean).join(' ').slice(0, 2_800);

  return {
    ...output,
    deterministicChecks,
    assessmentSummary,
    findings: qualifyGrandTotalArithmeticFindings(
      deduplicateFinancialFindings(findings),
      hasGrandTotalSourceConflict(output),
    ),
    ambiguities,
    questionsForMainAgent,
    nextStepForMainAgent,
    handoffMessage,
  };
}

export class FinnlpFinancialReviewProviderError extends Error {
  constructor(
    readonly kind: 'NOT_CONFIGURED' | 'UNAUTHORIZED' | 'RATE_LIMITED' | 'TIMEOUT' | 'UNAVAILABLE' | 'INVALID_RESPONSE',
  ) {
    super(kind);
  }
}

function deduplicateFinancialFindings(
  findings: readonly FinnlpFinancialReviewFinding[],
): FinnlpFinancialReviewFinding[] {
  const result: FinnlpFinancialReviewFinding[] = [];
  const seen = new Set<string>();

  for (const finding of findings) {
    const conflictKey = sourceRepresentationConflictKey(finding);
    const exactKey = normalizeFindingText(finding.statement + ' ' + finding.explanation);
    const key = conflictKey ?? `finding:${exactKey}`;
    if (!exactKey || seen.has(key)) continue;
    seen.add(key);
    result.push(finding);
  }

  return result;
}

function sourceRepresentationConflictKey(finding: FinnlpFinancialReviewFinding): string | null {
  return sourceRepresentationConflictKeyFromText(finding.statement + ' ' + finding.explanation);
}

function sourceRepresentationConflictKeyFromText(text: string): string | null {
  const describesGrandTotal = /\b(?:grand total|invoice total|final total|total amount)\b/i.test(text);
  const describesTextRepresentation =
    /\b(?:selectable(?:[- ]+(?:pdf[- ]+)?text|[- ]+text layer)|pdf[- ]+text(?:[- ]+layer)?|text[- ]+(?:verified|verification|extraction|extracted|layer))\b/i.test(text);
  const describesVisualRepresentation =
    /\b(?:visual(?:[- ]+model|[- ]+observation)?|rendered[- ]+(?:page|invoice)(?:[- ]+image)?|page image|image[- ]+model|vision[- ]+model)\b/i.test(text);
  if (!describesGrandTotal || !describesTextRepresentation || !describesVisualRepresentation) return null;

  const amounts = [...text.matchAll(/\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b|\b\d{4,}(?:\.\d{1,2})?\b/g)]
    .map((match) => Number(match[0].replace(/,/g, '')))
    .filter((amount) => Number.isFinite(amount) && amount > 0)
    .map((amount) => String(amount))
    .filter((amount, index, all) => all.indexOf(amount) === index)
    .sort((left, right) => Number(left) - Number(right));
  if (amounts.length < 2) return null;

  return `grand-total-source-conflict:${amounts.join(':')}`;
}

function isGrandTotalAmbiguity(text: string): boolean {
  return /\b(?:grand total|invoice total|final total|total payable|amount payable|total amount)\b/i.test(text);
}

function isGrandTotalAdjustmentFollowUp(text: string): boolean {
  return /\b(?:discount|fee|adjustment|rounding|rebate|credit note|deduction|surcharge|write[- ]?off)\b/i.test(text);
}

function deduplicateGrandTotalAmbiguities(
  ambiguities: readonly FinnlpFinancialAmbiguity[],
): FinnlpFinancialAmbiguity[] {
  const result: FinnlpFinancialAmbiguity[] = [];
  const seenExact = new Set<string>();
  let primarySeen = false;
  let adjustmentSeen = false;

  for (const ambiguity of ambiguities) {
    const text = [ambiguity.term, ...ambiguity.interpretations, ambiguity.clarificationQuestion].join(' ');
    const exactKey = normalizeFindingText(text);
    if (!exactKey || seenExact.has(exactKey)) continue;
    seenExact.add(exactKey);

    if (!isGrandTotalAmbiguity(text)) {
      result.push(ambiguity);
      continue;
    }
    if (isGrandTotalAdjustmentFollowUp(ambiguity.term + ' ' + ambiguity.clarificationQuestion)) {
      if (adjustmentSeen) continue;
      adjustmentSeen = true;
      result.push(ambiguity);
      continue;
    }
    if (primarySeen) continue;
    primarySeen = true;
    result.push(ambiguity);
  }

  return result;
}

function deduplicateGrandTotalQuestions(questions: readonly string[]): string[] {
  const result: string[] = [];
  const seenExact = new Set<string>();
  let primarySeen = false;
  let adjustmentSeen = false;

  for (const question of questions) {
    const exactKey = normalizeFindingText(question);
    if (!exactKey || seenExact.has(exactKey)) continue;
    seenExact.add(exactKey);
    if (!isGrandTotalAmbiguity(question)) {
      result.push(question);
      continue;
    }
    if (isGrandTotalAdjustmentFollowUp(question)) {
      if (adjustmentSeen) continue;
      adjustmentSeen = true;
      result.push(question);
      continue;
    }
    if (primarySeen) continue;
    primarySeen = true;
    result.push(question);
  }
  return result;
}

function hasGrandTotalSourceConflict(output: FinnlpFinancialReviewOutput): boolean {
  return output.findings.some((finding) => sourceRepresentationConflictKey(finding) !== null) ||
    output.ambiguities.some((ambiguity) => sourceRepresentationConflictKeyFromText(
      [ambiguity.term, ...ambiguity.interpretations, ambiguity.clarificationQuestion].join(' '),
    ) !== null);
}

function qualifyGrandTotalArithmeticFindings(
  findings: readonly FinnlpFinancialReviewFinding[],
  sourceConflictOpen: boolean,
): FinnlpFinancialReviewFinding[] {
  if (!sourceConflictOpen) return [...findings];
  const note = 'Provisional pending human source review: the Grand Total has conflicting selectable-text and rendered-page readings. Reassess this arithmetic mismatch after the printed amount is confirmed.';
  return findings.map((finding) => {
    const text = finding.statement + ' ' + finding.explanation;
    const isGrandTotalArithmetic = /\b(?:grand total|invoice total|final total)\b/i.test(text) &&
      /\b(?:subtotal|gst|vat|tax|arithmetic)\b/i.test(text);
    if (!isGrandTotalArithmetic || finding.explanation.includes(note)) return finding;
    return { ...finding, explanation: `${note} ${finding.explanation}`.slice(0, 700) };
  });
}

function normalizeFindingText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function normalizeFinnlpFinancialReview(
  value: unknown,
  sources: readonly FinnlpReviewSource[],
): FinnlpFinancialReviewOutput | null {
  if (!isRecord(value)) return null;
  const statuses: readonly ReviewStatus[] = [
    'supported_by_sources',
    'contradicted_by_sources',
    'mixed_evidence',
    'insufficient_evidence',
    'clarification_needed',
  ];
  const assessments: readonly FindingAssessment[] = [
    'supports_claim',
    'contradicts_claim',
    'mixed',
    'not_verifiable',
  ];
  const confidenceLevels = ['low', 'moderate', 'high'] as const;
  if (typeof value.reviewStatus !== 'string' || !statuses.includes(value.reviewStatus as ReviewStatus)) {
    return null;
  }

  const knownSourceIds = new Set(sources.map((source) => source.id));
  const rawFindings = value.findings === undefined ? [] : value.findings;
  if (!Array.isArray(rawFindings) || rawFindings.length > 8) return null;
  const findings: FinnlpFinancialReviewFinding[] = [];
  for (const finding of rawFindings) {
    if (!isRecord(finding) ||
      typeof finding.statement !== 'string' ||
      typeof finding.assessment !== 'string' ||
      !assessments.includes(finding.assessment as FindingAssessment) ||
      typeof finding.explanation !== 'string' ||
      !Array.isArray(finding.sourceIds) ||
      finding.sourceIds.length > 6 ||
      !finding.sourceIds.every((id) => typeof id === 'string' && knownSourceIds.has(id))) {
      return null;
    }
    const statement = safeOutputText(finding.statement, 400);
    const explanation = safeOutputText(finding.explanation, 700);
    if (!statement || !explanation) return null;
    const sourceIds = [...new Set(finding.sourceIds as string[])];
    findings.push({
      statement,
      assessment: sourceIds.length ? finding.assessment as FindingAssessment : 'not_verifiable',
      explanation,
      sourceIds,
    });
  }

  const rawAmbiguities = value.ambiguities === undefined ? [] : value.ambiguities;
  if (!Array.isArray(rawAmbiguities) || rawAmbiguities.length > 4) return null;
  const ambiguities: FinnlpFinancialAmbiguity[] = [];
  for (const ambiguity of rawAmbiguities) {
    if (!isRecord(ambiguity) ||
      typeof ambiguity.term !== 'string' ||
      !Array.isArray(ambiguity.interpretations) ||
      ambiguity.interpretations.length > 4 ||
      !ambiguity.interpretations.every((item) => typeof item === 'string') ||
      typeof ambiguity.clarificationQuestion !== 'string') return null;
    const term = safeOutputText(ambiguity.term, 100);
    const interpretations = ambiguity.interpretations.map((item) => safeOutputText(item, 260));
    const clarificationQuestion = safeOutputText(ambiguity.clarificationQuestion, 400);
    if (!term || !clarificationQuestion || interpretations.some((item) => !item)) return null;
    ambiguities.push({
      term,
      interpretations: interpretations.filter(Boolean) as string[],
      clarificationQuestion,
    });
  }

  const deduplicatedAmbiguities = deduplicateGrandTotalAmbiguities(ambiguities);
  const rawQuestionsForMainAgent = readTextList(value.questionsForMainAgent, 4, 320);
  const questionsForMainAgent = rawQuestionsForMainAgent
    ? deduplicateGrandTotalQuestions(rawQuestionsForMainAgent)
    : null;
  const decodedMeaning = safeOutputText(value.decodedMeaning, 1_000);
  const assessmentSummaryCandidate = safeOutputText(value.assessmentSummary, 1_000);
  const nextStepForMainAgent = safeOutputText(value.nextStepForMainAgent, 500);
  if (!decodedMeaning || !assessmentSummaryCandidate || !nextStepForMainAgent ||
    !questionsForMainAgent) return null;

  let reviewStatus = value.reviewStatus as ReviewStatus;
  const providerSourceIds = new Set(
    sources.filter((source) => source.sourceKind === 'finnhub_news').map((source) => source.id),
  );
  const hasProviderSource = providerSourceIds.size > 0;
  const hasLinkedProviderFinding = findings.some((finding) =>
    finding.sourceIds.some((id) => providerSourceIds.has(id)));
  if (reviewStatus !== 'clarification_needed' && (!hasProviderSource || !hasLinkedProviderFinding)) {
    reviewStatus = 'insufficient_evidence';
  }
  for (let index = 0; index < findings.length; index += 1) {
    const hasProviderCitation = findings[index].sourceIds.some((id) => providerSourceIds.has(id));
    if (!hasProviderCitation) {
      findings[index] = { ...findings[index], assessment: 'not_verifiable' };
    }
  }
  const assessmentSummary = hasLinkedProviderFinding
    ? assessmentSummaryCandidate
    : `No independently retrieved source is linked to a finding; language decoding only. ${assessmentSummaryCandidate}`.slice(0, 1_000);

  const confidence = confidenceLevels.includes(value.confidence as typeof confidenceLevels[number])
    ? value.confidence as typeof confidenceLevels[number]
    : 'low';
  const handoffMessage = [
    `FinNLP review status: ${reviewStatus}.`,
    assessmentSummary,
    deduplicatedAmbiguities.length ? `Ambiguities to resolve: ${deduplicatedAmbiguities.map((item) => item.term).join(', ')}.` : '',
    questionsForMainAgent.length ? `Questions: ${questionsForMainAgent.join(' ')}` : '',
    `Next step: ${nextStepForMainAgent}`,
    'Advisory evidence triage only; not financial advice, execution approval, or proof of factual correctness.',
  ].filter(Boolean).join(' ');

  return {
    reviewer: FINNLP_AGENT_CONTRACT.reviewer,
    role: FINNLP_AGENT_CONTRACT.role,
    reviewStatus,
    decodedMeaning,
    assessmentSummary,
    findings: deduplicateFinancialFindings(findings),
    ambiguities: deduplicatedAmbiguities,
    questionsForMainAgent,
    nextStepForMainAgent,
    handoffMessage: safeOutputText(handoffMessage, 2_800) ?? 'FinNLP provided a structured review. Human review remains required; do not treat it as financial advice or execution approval.',
    sources: sources.slice(0, maxUserEvidence + maxNewsSources),
    confidence,
    confidenceNote: 'Qualitative model estimate, not a calibrated probability. Source citations do not independently establish truth.',
    requiresHumanReview: true,
    financialAdvice: false,
    executionApproval: false,
  };
}

function readTextList(value: unknown, maxItems: number, maxLength: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems || !value.every((item) => typeof item === 'string')) {
    return null;
  }
  const values: string[] = [];
  for (const item of value) {
    const safe = safeOutputText(item, maxLength);
    if (!safe) return null;
    values.push(safe);
  }
  return values;
}

function newsProviderErrorMessage(error: unknown): string {
  if (!(error instanceof FinnlpNewsProviderError)) {
    return 'Company-news evidence could not be retrieved. No provider-backed review was performed.';
  }
  switch (error.kind) {
    case 'NOT_CONNECTED':
      return 'Connect FinNLP/Finnhub for this workspace before requesting provider-backed review.';
    case 'UNAUTHORIZED':
      return 'The connected news credential was rejected. Reconnect or rotate it before retrying.';
    case 'RATE_LIMITED':
      return 'The news provider is rate limiting requests. Try again shortly.';
    case 'TIMEOUT':
      return 'Company-news retrieval timed out. No provider-backed review was performed.';
    case 'INVALID_RESPONSE':
      return 'The news provider returned an invalid response. No provider-backed review was performed.';
    case 'UNAVAILABLE':
      return 'The news provider is temporarily unavailable. No provider-backed review was performed.';
  }
}

function reviewProviderErrorMessage(error: unknown): string {
  if (!(error instanceof FinnlpFinancialReviewProviderError)) {
    return 'The FinNLP financial reviewer is temporarily unavailable.';
  }
  switch (error.kind) {
    case 'NOT_CONFIGURED':
      return 'Configure the server-side FinNLP review provider before using this tool.';
    case 'UNAUTHORIZED':
      return 'The configured FinNLP review provider rejected its server-side credential.';
    case 'RATE_LIMITED':
      return 'The FinNLP review provider is rate limiting requests. Try again shortly.';
    case 'TIMEOUT':
      return 'The FinNLP financial review timed out. Try again with a shorter claim or less evidence.';
    case 'INVALID_RESPONSE':
      return 'The FinNLP review provider returned an invalid response.';
    case 'UNAVAILABLE':
      return 'The FinNLP review provider is temporarily unavailable.';
  }
}

function isSafeInputText(value: string, maxLength: number, required: boolean): boolean {
  if (value.length > maxLength || (required && !value.trim()) || isCredentialLikeString(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
    if (code === 0x7f) return false;
  }
  return true;
}

function safeOutputText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || isCredentialLikeString(value)) {
    return null;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return null;
    if (code === 0x7f) return null;
  }
  return value.trim();
}

function cleanText(value: string, maxLength: number): string {
  if (isCredentialLikeString(value)) return '[source text redacted]';
  let safe = '';
  for (let index = 0; index < value.length && safe.length < maxLength; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20 && code !== 0x7f) {
      safe += value[index];
    } else {
      safe += ' ';
    }
  }
  return safe.trim();
}

function safeSourceUrl(value: string): string {
  if (!isSafeHttpsUrl(value)) throw new Error('Invalid source URL');
  return new URL(value).toString();
}

function safeSourceUrlOrNull(value: string): string | null {
  try {
    return safeSourceUrl(value);
  } catch {
    return null;
  }
}

function isSafeHttpsUrl(value: string): boolean {
  if (value.length > 512 || isCredentialLikeString(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
    for (const key of url.searchParams.keys()) {
      if (/(token|secret|api.?key|auth|credential|password)/i.test(key)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeTimestamp(value: string | null): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}