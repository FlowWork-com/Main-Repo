import { buildToolCatalogForPlanner, createPlannerError, validatePlan, type PlannerAdapter, type PlannerRequest, type PlanClarification, type WorkflowPlan } from '../../../src/planning/planning.ts';
import { createPlannerAdapterFromEnvironment, type PlannerEnvironment } from '../../../src/planning/provider.ts';
import { isCredentialLikeString } from '../../../src/tools/contracts.ts';
import { FINNLP_FINANCIAL_REVIEW_TOOL_ID, applyDeterministicFinancialChecks, normalizeFinnlpFinancialReview, type FinnlpFinancialReviewer } from '../../../src/tools/finnlpFinancialReview.ts';
import { analyzeFinancialArithmetic } from '../../../src/tools/finnlpArithmetic.ts';
import { FINANCIAL_ARITHMETIC_TOOL_ID, FINANCIAL_ARITHMETIC_TOOL_VERSION } from '../../../src/tools/financialArithmetic.ts';
import type { JsonValue, ProviderCallMetric, ProviderCallObservation } from '../../../src/tools/contracts.ts';
import { createMvpTools } from '../../../src/tools/mvpTools.ts';
import { ToolRegistry } from '../../../src/tools/toolRegistry.ts';

const maxRequestBytes = 65_536;
const allowedRequestKeys = new Set(['taskId', 'goal']);

export interface AuthenticatedCaller<Context> {
  readonly userId: string;
  readonly context: Context;
}

export interface PlanWorkflowPayload {
  readonly taskId: string;
  readonly goal: string;
}

export interface PlanWorkflowDependencies<Context> {
  readonly origins: ReadonlySet<string>;
  readonly plannerEnvironment?: PlannerEnvironment;
  readonly createPlannerAdapter?: (environment: PlannerEnvironment) => PlannerAdapter | null;
  readonly financialReviewer?: FinnlpFinancialReviewer;
  readonly authenticate: (
    accessToken: string,
  ) => Promise<AuthenticatedCaller<Context> | null>;
  readonly loadTask: (
    caller: AuthenticatedCaller<Context>,
    taskId: string,
  ) => Promise<{
    readonly id: string;
    readonly workspaceId: string;
    readonly ownerId: string;
    readonly title: string;
    readonly details: string;
    readonly availableAttachments?: readonly {
      readonly id: string;
      readonly fileName: string;
      readonly contentType: string | null;
    }[];
  } | null>;
  readonly persistPlan: (
    caller: AuthenticatedCaller<Context>,
    task: { readonly id: string; readonly workspaceId: string },
    plan: WorkflowPlan,
  ) => Promise<WorkflowPlan>;
  readonly recordProviderCalls?: (metrics: readonly ProviderCallMetric[]) => Promise<void>;
  readonly logFailure?: (code: string) => void;
}

export class PlanRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly publicMessage: string,
  ) {
    super(publicMessage);
  }
}

export function parseAllowedOrigins(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

export function createPlanWorkflowHandler<Context>(
  dependencies: PlanWorkflowDependencies<Context>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const origin = request.headers.get('origin');
    if (origin && !dependencies.origins.has(origin)) {
      return jsonResponse(403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin is not allowed.' } });
    }
    const corsHeaders = origin ? createCorsHeaders(origin) : {};

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== 'POST') {
      return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST requests are supported.', corsHeaders);
    }

    let payload: PlanWorkflowPayload;
    try {
      payload = await readPayload(request);
    } catch (error) {
      const failure = error instanceof PlanRequestError ? error : new PlanRequestError(400, 'INVALID_REQUEST', 'Request body is invalid.');
      return errorResponse(failure.status, failure.code, failure.publicMessage, corsHeaders);
    }

    const authorization = request.headers.get('authorization');
    const match = authorization?.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) {
      return errorResponse(401, 'AUTHENTICATION_REQUIRED', 'A valid sign-in is required.', corsHeaders);
    }

    let caller: AuthenticatedCaller<Context> | null;
    try {
      caller = await dependencies.authenticate(match[1]);
    } catch {
      dependencies.logFailure?.('AUTHENTICATION_UNAVAILABLE');
      return errorResponse(503, 'AUTHENTICATION_UNAVAILABLE', 'Authentication is temporarily unavailable.', corsHeaders);
    }
    if (!caller || !isUuid(caller.userId)) {
      return errorResponse(401, 'INVALID_AUTHENTICATION', 'A valid sign-in is required.', corsHeaders);
    }

    let task: {
      readonly id: string;
      readonly workspaceId: string;
      readonly ownerId: string;
      readonly title: string;
      readonly details: string;
      readonly availableAttachments?: readonly {
        readonly id: string;
        readonly fileName: string;
        readonly contentType: string | null;
      }[];
    } | null;
    try {
      task = await dependencies.loadTask(caller, payload.taskId);
    } catch {
      return errorResponse(403, 'PERMISSION_DENIED', 'Workspace access is required to generate a plan.', corsHeaders);
    }
    if (!task || task.id !== payload.taskId) {
      return errorResponse(403, 'PERMISSION_DENIED', 'Workspace access is required to generate a plan.', corsHeaders);
    }

    const registry = new ToolRegistry();
    for (const tool of createMvpTools({ async getTaskFileMetadata() { return null; } })) {
      // FinNLP is a core workflow agent stage, not a planner-selectable execution step.
      // Keep its registered executor available to execute-tool, but do not expose it
      // in the planner catalog or allow the model to schedule it as a normal tool.
      if (tool.id === FINNLP_FINANCIAL_REVIEW_TOOL_ID) continue;
      registry.register(tool);
    }

    const plannerEnvironment = dependencies.plannerEnvironment ?? {};
    const plannerAdapter = dependencies.createPlannerAdapter
      ? dependencies.createPlannerAdapter(plannerEnvironment)
      : createPlannerAdapterFromEnvironment(plannerEnvironment);
    if (!plannerAdapter) {
      return errorResponse(503, 'PLANNER_NOT_CONFIGURED', 'The planner is not configured.', corsHeaders);
    }

    const edgeRequestId = request.headers.get('x-flowwork-request-id');
    const providerObservations: ProviderCallObservation[] = [];
    const requestBody: PlannerRequest = {
      taskId: task.id,
      goal: payload.goal,
      toolCatalog: buildToolCatalogForPlanner(registry),
      availableAttachments: task.availableAttachments ?? [],
      ...(isUuid(edgeRequestId) ? {
        providerCallStage: 'planning' as const,
        observeProviderCall: (observation: ProviderCallObservation) => {
          providerObservations.push(observation);
        },
      } : {}),
    };
    let metricPlanId: string | undefined;

    try {
      const providerResponse = await plannerAdapter.generatePlan(requestBody);
      if (!providerResponse.success) {
        return errorResponse(502, providerResponse.error.code, providerResponse.error.message, corsHeaders);
      }
      let plan = validatePlan(providerResponse.plan, registry, { taskId: task.id, goal: payload.goal });
      if (isFinanciallyRelevant(payload.goal, plan)) {
        plan = await applyFinnlpReviewAndRefinePlan(
          dependencies,
          plannerAdapter,
          requestBody,
          registry,
          plan,
          payload.goal,
        );
      }
      plan = ensureDeterministicGrossProfitStep(plan, payload.goal);
      plan = validatePlan(plan, registry, { taskId: task.id, goal: payload.goal });
      if (new TextEncoder().encode(JSON.stringify(plan)).byteLength > maxRequestBytes) {
        throw createPlannerError('INVALID_PLAN', 'The proposed plan is too large to save.');
      }
      let persistedPlan: WorkflowPlan;
      try {
        persistedPlan = await dependencies.persistPlan(caller, {
          id: task.id,
          workspaceId: task.workspaceId,
        }, plan);
      } catch {
        dependencies.logFailure?.('PLAN_PERSISTENCE_FAILED');
        return errorResponse(503, 'PLAN_PERSISTENCE_FAILED', 'Unable to save the proposed plan. Try again.', corsHeaders);
      }
      metricPlanId = persistedPlan.id;
      return jsonResponse(200, { plan: persistedPlan }, corsHeaders);
    } catch (error) {
      if (error instanceof Error && error.name === 'PlannerError') {
        const plannerError = error as Error & { code?: string; details?: string };
        return errorResponse(400, plannerError.code ?? 'INVALID_PLAN', plannerError.message, corsHeaders);
      }
      dependencies.logFailure?.('PLAN_PROVIDER_UNAVAILABLE');
      return errorResponse(503, 'PROVIDER_UNAVAILABLE', 'The planner provider is temporarily unavailable.', corsHeaders);
    } finally {
      if (isUuid(edgeRequestId) && providerObservations.length && dependencies.recordProviderCalls) {
        try {
          await dependencies.recordProviderCalls(providerObservations.map((observation) => ({
            ...observation,
            workspaceId: task.workspaceId,
            taskId: task.id,
            edgeRequestId,
            ...(metricPlanId ? { planId: metricPlanId } : {}),
          })));
        } catch {
          dependencies.logFailure?.('PROVIDER_METRICS_PERSISTENCE_FAILED');
        }
      }
    }
  };
}

function isFinanciallyRelevant(goal: string, plan: WorkflowPlan): boolean {
  const reviewText = [
    goal,
    plan.summary,
    ...plan.steps.map((step) => `${step.title} ${step.description} ${step.expectedOutcome}`),
  ].join(' ');
  if (plan.steps.some((step) => step.toolId === 'finnlp-financial-review')) return true;
  return /\b(?:financial|finance|accounting|accountant|invoice|revenue|sales|earnings|profit|loss|cash flow|balance sheet|income statement|ebitda|net income|gross margin|operating margin|fiscal|quarterly|year.over.year|yoy|eps|roi|roe|debt|credit|interest rate|yield|currency|exchange rate|forex|stock|share price|market cap|valuation|dividend|portfolio|accounts payable|accounts receivable)\b/i.test(reviewText);
}

async function applyFinnlpReviewAndRefinePlan<Context>(
  dependencies: PlanWorkflowDependencies<Context>,
  plannerAdapter: PlannerAdapter,
  requestBody: PlannerRequest,
  registry: ToolRegistry,
  initialPlan: WorkflowPlan,
  goal: string,
): Promise<WorkflowPlan> {
  if (!dependencies.financialReviewer) {
    return appendPlanLimitations(initialPlan, [
      'FinNLP core agent is not configured; the initial planner draft was retained without specialist feedback or financial verification.',
    ]);
  }

  const draftAnswer = [
    `Initial plan summary: ${initialPlan.summary}`,
    ...initialPlan.steps.slice(0, 10).map((step, index) =>
      `${index + 1}. ${step.title}: ${step.description}. Expected outcome: ${step.expectedOutcome}`),
    ...initialPlan.limitations.slice(0, 3).map((limitation) => `Existing limitation: ${limitation}`),
  ].join('\n').slice(0, 3_500);
  if (isCredentialLikeString(goal) || isCredentialLikeString(draftAnswer)) {
    return appendPlanLimitations(initialPlan, [
      'FinNLP core-agent review was skipped because credential-like text was detected; no specialist feedback or financial verification was performed.',
    ]);
  }

  let review: ReturnType<typeof normalizeFinnlpFinancialReview>;
  try {
    const rawReview = await dependencies.financialReviewer.reviewFinancialClaim(
      {
        signal: new AbortController().signal,
        observeProviderCall: requestBody.observeProviderCall,
      },
      { claim: goal, draftAnswer, sources: [] },
    );
    const normalizedReview = normalizeFinnlpFinancialReview(rawReview, []);
    review = normalizedReview
      ? applyDeterministicFinancialChecks(normalizedReview, { claim: goal, draftAnswer })
      : null;
  } catch {
    dependencies.logFailure?.('FINNLP_REVIEW_UNAVAILABLE');
    return appendPlanLimitations(initialPlan, [
      'FinNLP core agent could not complete its review; the original plan was retained without specialist feedback and no financial verification was performed.',
    ]);
  }
  if (!review) {
    dependencies.logFailure?.('FINNLP_REVIEW_INVALID');
    return appendPlanLimitations(initialPlan, [
      'FinNLP core agent returned an invalid review; the original plan was retained and no financial verification was performed.',
    ]);
  }

  const reviewNotes = createFinNlpPlanNotes(review);
  const clarifications = createFinNlpClarifications(review);
  try {
    const refinedResponse = await plannerAdapter.generatePlan({
      ...requestBody,
      providerCallStage: 'planning_refinement',
      reviewerFeedback: review.handoffMessage,
    });
    if (!refinedResponse.success) {
      dependencies.logFailure?.('FINNLP_PLAN_REFINEMENT_FAILED');
      return withFinNlpClarifications(appendPlanLimitations(
        applyDeterministicFinancialCorrections(initialPlan, review),
        [
          'FinNLP supplied feedback, but the main planner could not revise its draft; the original plan structure was retained and deterministic arithmetic findings were applied. Human review remains required.',
          ...reviewNotes,
        ],
      ), clarifications);
    }
    const refinedPlan = validatePlan(refinedResponse.plan, registry, {
      taskId: requestBody.taskId,
      goal: requestBody.goal,
    });
    return withFinNlpClarifications(appendPlanLimitations(
      applyDeterministicFinancialCorrections(refinedPlan, review),
      reviewNotes,
    ), clarifications);
  } catch {
    dependencies.logFailure?.('FINNLP_PLAN_REFINEMENT_INVALID');
    return withFinNlpClarifications(appendPlanLimitations(
      applyDeterministicFinancialCorrections(initialPlan, review),
      [
        'FinNLP supplied feedback, but the main planner produced an invalid or unavailable revision; the original plan structure was retained and deterministic arithmetic findings were applied. Human review remains required.',
        ...reviewNotes,
      ],
    ), clarifications);
  }
}

function createFinNlpClarifications(
  review: NonNullable<ReturnType<typeof normalizeFinnlpFinancialReview>>,
): readonly PlanClarification[] {
  const candidates = [
    ...review.ambiguities.map((item) => ({
      term: item.term,
      question: item.clarificationQuestion,
      context: item.interpretations.join(' '),
    })),
    ...review.questionsForMainAgent.map((question) => ({
      term: 'Additional financial review',
      question,
      context: question,
    })),
  ];
  const clarifications: PlanClarification[] = [];
  const seenQuestions = new Set<string>();
  const primaryByTopic = new Map<string, string>();
  const primaryContextByTopic = new Map<string, string>();
  const followUpTopics = new Set<string>();

  for (const item of candidates) {
    const question = item.question.trim();
    const questionKey = normalizeClarificationQuestion(question);
    if (!question || seenQuestions.has(questionKey)) continue;

    const topic = clarificationTopic(`${item.term} ${question}`);
    const prerequisiteId = topic ? primaryByTopic.get(topic) : undefined;
    if (topic && prerequisiteId) {
      // A second question about the same financial field should not be presented
      // alongside the first. Keep it only when it is a genuine conditional
      // follow-up (for example, asking about an adjustment after the printed
      // grand total has been confirmed).
      if (!isConditionalFinancialFollowUp(question) || followUpTopics.has(topic)) continue;

      const id = `finnlp-${clarifications.length + 1}`;
      clarifications.push({
        id,
        term: item.term.trim().slice(0, 120) || 'Financial review follow-up',
        question: question.slice(0, 600),
        dependsOn: prerequisiteId,
        ...(topic === 'invoice-total'
          ? (() => {
              const condition = selectableTextGrandTotalAmount(primaryContextByTopic.get(topic) ?? '');
              return condition ? { dependsOnAmount: condition } : {};
            })()
          : {}),
        decision: 'pending',
        answer: null,
        applied: false,
        appliedAt: null,
      });
      seenQuestions.add(questionKey);
      followUpTopics.add(topic);
    } else {
      const id = `finnlp-${clarifications.length + 1}`;
      clarifications.push({
        id,
        term: item.term.trim().slice(0, 120) || 'Financial review',
        question: question.slice(0, 600),
        decision: 'pending',
        answer: null,
        applied: false,
        appliedAt: null,
      });
      seenQuestions.add(questionKey);
      if (topic) {
        primaryByTopic.set(topic, id);
        primaryContextByTopic.set(topic, `${item.term} ${item.question} ${item.context ?? ''}`);
      }
    }

    if (clarifications.length >= 8) break;
  }

  return clarifications;
}

function normalizeClarificationQuestion(question: string): string {
  return question.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function clarificationTopic(question: string): string | null {
  if (/\b(?:grand total|invoice total|final total|total payable|amount payable|total amount)\b/i.test(question)) {
    return 'invoice-total';
  }
  if (/\b(?:subtotal|sub-total|taxable base)\b/i.test(question)) return 'subtotal';
  if (/\b(?:gst|vat|tax rate|tax amount|tax treatment|reverse charge)\b/i.test(question)) return 'tax';
  if (/\b(?:payment status|amount paid|balance due|outstanding balance|settlement|payment received)\b/i.test(question)) {
    return 'payment';
  }
  if (/\b(?:unit rate|unit price|quantity|line item)\b/i.test(question)) return 'line-item';
  if (/\b(?:invoice date|due date|payment terms)\b/i.test(question)) return 'invoice-dates-terms';
  return null;
}

function isConditionalFinancialFollowUp(question: string): boolean {
  return /\b(?:discount|fee|adjustment|rounding|rebate|credit note|deduction|surcharge|write[- ]?off)\b/i.test(question);
}

function selectableTextGrandTotalAmount(
  context: string,
): { readonly currency: string; readonly amount: number } | undefined {
  const label = /\b(?:selectable(?:[- ]+(?:pdf[- ]+)?text)?|text[- ]+verified(?:[- ]+extraction)?|pdf[- ]+text(?:[- ]+layer)?)\b/i.exec(context);
  if (!label) return undefined;
  const sourceText = context.slice(label.index, label.index + 180);
  if (!/\bINR\b|₹/i.test(sourceText)) return undefined;
  const match = /(?:INR|₹)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:INR|₹)/i.exec(sourceText);
  const rawAmount = match?.[1] ?? match?.[2];
  if (!rawAmount) return undefined;
  const amount = Number(rawAmount.replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  return { currency: 'INR', amount };
}

function withFinNlpClarifications(
  plan: WorkflowPlan,
  clarifications: readonly PlanClarification[],
): WorkflowPlan {
  return { ...plan, clarifications };
}

function createFinNlpPlanNotes(
  review: NonNullable<ReturnType<typeof normalizeFinnlpFinancialReview>>,
): string[] {
  const clarificationSummary = createFinNlpClarifications(review)
    .map((item) => `${item.term}: ${item.question}${item.dependsOn ? ' (ask only after the prerequisite is answered)' : ''}`)
    .join(' | ');
  const arithmeticNotes = (review.deterministicChecks?.calculations ?? [])
    .filter((check) => check.status !== 'consistent')
    .slice(0, 3)
    .map((check) => `FinNLP deterministic arithmetic: ${formatFinancialCheck(check.message)}`);
  return [
    `FinNLP review status: ${review.reviewStatus}. Human review is still required; model confidence is a qualitative self-assessment only.`,
    `FinNLP decoded meaning: ${review.decodedMeaning}`,
    ...arithmeticNotes,
    `FinNLP evidence assessment: ${review.assessmentSummary}`,
    clarificationSummary
      ? `FinNLP clarification: ${clarificationSummary}`
      : 'FinNLP clarification: no specific ambiguity was returned; verify material financial claims against primary evidence.',
    `FinNLP next step: ${review.nextStepForMainAgent}.`,
    'No independent source snippets were supplied during planning review, so this is not factual verification.',
  ];
}

/**
 * Promote a gross-profit calculation from a descriptive/echo step into a real,
 * deterministic executable tool step. This server-side guard means a planner
 * refinement cannot accidentally leave arithmetic as a non-computing Echo task.
 */
function ensureDeterministicGrossProfitStep(plan: WorkflowPlan, goal: string): WorkflowPlan {
  const check = analyzeFinancialArithmetic(goal).calculations.find((item) => item.id === 'gross-profit');
  if (!check) return plan;

  if (check.status === 'currency_mismatch') {
    const steps = plan.steps.filter((step) =>
      !stepMatchesFinancialCheck(
        [step.title, step.description, step.expectedOutcome, step.verificationCriteria].join(' '),
        'gross-profit',
      ));
    return appendPlanLimitations({
      ...plan,
      steps,
    }, [
      'No executable gross-profit calculation step was created because the supplied amounts use different, missing, or ambiguous currencies. Normalize the figures to one explicit currency before calculating.',
    ]);
  }

  const netSales = check.operands.find((operand) => operand.label === 'net sales');
  const costOfGoodsSold = check.operands.find((operand) => operand.label === 'cost of goods sold');
  if (!netSales || !costOfGoodsSold || check.reportedAmount === null ||
    [netSales.amount, costOfGoodsSold.amount, check.reportedAmount]
      .some((amount) => !Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000)) {
    return appendPlanLimitations(plan, [
      'The gross-profit figures could not be mapped safely into the deterministic calculator input; no calculation tool step was substituted.',
    ]);
  }

  const input: Record<string, JsonValue> = {
    calculation: 'gross-profit',
    netSales: netSales.amount,
    costOfGoodsSold: costOfGoodsSold.amount,
    reportedGrossProfit: check.reportedAmount,
    ...(check.currency ? { currency: check.currency } : {}),
  };
  const matchingIndex = plan.steps.findIndex((step) =>
    stepMatchesFinancialCheck(
      [step.title, step.description, step.expectedOutcome, step.verificationCriteria].join(' '),
      'gross-profit',
    ));
  const existing = matchingIndex >= 0 ? plan.steps[matchingIndex] : null;
  const arithmeticStep = {
    ...(existing ?? {
      id: uniquePlanStepId(plan, 'financial-arithmetic-gross-profit'),
      dependencies: [],
    }),
    title: existing?.title || 'Calculate and compare gross profit',
    description:
      'Run the deterministic Financial arithmetic tool using the supplied net sales and cost of goods sold. This calculation does not authenticate the source figures.',
    toolId: FINANCIAL_ARITHMETIC_TOOL_ID,
    toolVersion: FINANCIAL_ARITHMETIC_TOOL_VERSION,
    input,
    expectedOutcome: formatFinancialCheck(check.message),
    verificationCriteria:
      `Confirm the calculator output. ${formatFinancialCheck(check.message)} Separately review the source records and reporting period before treating the figures as factual.`,
    validation: { valid: true, blockingReasons: [] },
  };

  const steps = [...plan.steps];
  if (matchingIndex >= 0) {
    steps[matchingIndex] = arithmeticStep;
  } else if (steps.length < 10) {
    steps.push(arithmeticStep);
  } else {
    return appendPlanLimitations(plan, [
      'A deterministic gross-profit calculation was identified, but the plan already uses the maximum 10 steps and has no matching arithmetic step to replace.',
    ]);
  }

  return appendPlanLimitations({
    ...plan,
    steps,
  }, [
    'The Financial arithmetic tool calculates gross profit from supplied figures only. It does not authenticate source records or perform factual financial verification; human review remains required.',
  ]);
}

function uniquePlanStepId(plan: WorkflowPlan, base: string): string {
  const existing = new Set(plan.steps.map((step) => step.id));
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function applyDeterministicFinancialCorrections(
  plan: WorkflowPlan,
  review: NonNullable<ReturnType<typeof normalizeFinnlpFinancialReview>>,
): WorkflowPlan {
  const mismatches = (review.deterministicChecks?.calculations ?? [])
    .filter((check) => check.status === 'mismatch' || check.status === 'currency_mismatch');
  if (!mismatches.length) return plan;

  const formattedMessages = mismatches.map((check) => formatFinancialCheck(check.message));
  const correctionText = formattedMessages.join(' ');
  const summary = `Deterministic financial arithmetic: ${correctionText} ${plan.summary}`.slice(0, 400);
  const steps = plan.steps.map((step) => {
    const searchable = [
      step.title,
      step.description,
      step.expectedOutcome,
      step.verificationCriteria,
    ].join(' ');
    const relevantMessages = mismatches
      .filter((check) => stepMatchesFinancialCheck(searchable, check.id))
      .map((check) => formatFinancialCheck(check.message));
    if (!relevantMessages.length) return step;

    const finding = `FinNLP deterministic arithmetic finding: ${relevantMessages.join(' ')}`;
    const toolCaveat =
      ' This is a deterministic arithmetic check of the supplied values, not independent verification of the underlying financial inputs.';
    return {
      ...step,
      description: appendBoundedText(step.description, `${finding}${toolCaveat}`, 1_000),
      expectedOutcome: appendBoundedText(step.expectedOutcome, relevantMessages.join(' '), 1_000),
      verificationCriteria: appendBoundedText(step.verificationCriteria, relevantMessages.join(' '), 1_000),
    };
  });

  return {
    ...plan,
    summary,
    steps,
  };
}

function stepMatchesFinancialCheck(stepText: string, checkId: string): boolean {
  switch (checkId) {
    case 'gross-profit':
      return /gross profit|net sales|cost of goods sold|\bCOGS\b/i.test(stepText);
    case 'net-sales':
      return /net sales|gross sales|returns and refunds|sales returns/i.test(stepText);
    case 'operating-profit':
      return /operating profit|gross profit|operating expenses/i.test(stepText);
    case 'tax-amount':
      return /taxable amount|taxable base|tax amount|\bGST\b|\bVAT\b/i.test(stepText);
    case 'invoice-total':
      return /invoice total|grand total|amount due|subtotal/i.test(stepText);
    default:
      return false;
  }
}

function formatFinancialCheck(message: string): string {
  return message.replace(/\bINR\s+/g, '₹');
}

function appendBoundedText(existing: string, addition: string, maximum: number): string {
  const suffix = ` ${addition}`.slice(0, maximum);
  const prefix = existing.slice(0, Math.max(0, maximum - suffix.length));
  return `${prefix}${suffix}`;
}

function appendPlanLimitations(plan: WorkflowPlan, notes: readonly string[]): WorkflowPlan {
  const noEvidenceCaveat =
    'No independent source snippets were supplied during planning review, so this is not factual verification.';
  const normalizedNotes = notes
    .map((note) => note.replace(/\s+/g, ' ').trim().slice(0, 390))
    .filter(Boolean);
  const includesMandatoryCaveat = normalizedNotes.includes(noEvidenceCaveat);
  const mandatoryNotes = includesMandatoryCaveat ? [noEvidenceCaveat] : [];
  const reviewerNotes = normalizedNotes.filter((note) => note !== noEvidenceCaveat);
  const regularNoteLimit = 5 - mandatoryNotes.length;
  const deterministicArithmeticNote = reviewerNotes.find((note) =>
    note.startsWith('FinNLP deterministic arithmetic:'));
  const nextStepNote = reviewerNotes.find((note) => note.startsWith('FinNLP next step:'));
  const prioritizedNotes = [
    ...new Set([deterministicArithmeticNote, nextStepNote].filter((note): note is string => Boolean(note))),
  ];
  const supportingNotes = reviewerNotes.filter((note) => !prioritizedNotes.includes(note));
  const additions = [
    ...supportingNotes.slice(0, Math.max(0, regularNoteLimit - prioritizedNotes.length)),
    ...prioritizedNotes,
  ].slice(0, regularNoteLimit);
  let limitations = [...plan.limitations];
  if (limitations.length + additions.length + mandatoryNotes.length > 20) {
    const keep = Math.max(0, 20 - additions.length - mandatoryNotes.length - 1);
    limitations = [
      ...limitations.slice(0, keep),
      'Some original plan limitations were omitted to preserve the bounded FinNLP review handoff.',
    ];
  }
  return {
    ...plan,
    limitations: [...limitations, ...additions, ...mandatoryNotes].slice(0, 20),
  };
}

async function readPayload(request: Request): Promise<PlanWorkflowPayload> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength && Number(declaredLength) > maxRequestBytes) {
    throw new PlanRequestError(413, 'REQUEST_TOO_LARGE', 'Request body is too large.');
  }
  if (!request.body) {
    throw new PlanRequestError(400, 'INVALID_REQUEST', 'Request body is required.');
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxRequestBytes) {
        await reader.cancel();
        throw new PlanRequestError(413, 'REQUEST_TOO_LARGE', 'Request body is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new PlanRequestError(400, 'INVALID_REQUEST', 'Request body is invalid.');
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PlanRequestError(400, 'INVALID_REQUEST', 'Request body is invalid.');
  }
  if (!isRecord(value) || Object.keys(value).some((key) => !allowedRequestKeys.has(key))) {
    throw new PlanRequestError(400, 'INVALID_REQUEST', 'Request fields are invalid.');
  }
  const taskId = value.taskId;
  const goal = value.goal;
  if (!isUuid(taskId) || typeof goal !== 'string' || !goal.trim() || goal.length > 2000) {
    throw new PlanRequestError(400, 'INVALID_REQUEST', 'Request fields are invalid.');
  }
  return { taskId, goal: goal.trim() };
}

function errorResponse(status: number, code: string, message: string, headers: HeadersInit): Response {
  return jsonResponse(status, { error: { code, message } }, headers);
}

function jsonResponse(status: number, body: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

function createCorsHeaders(origin: string): HeadersInit {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
