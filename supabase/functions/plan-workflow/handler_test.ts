import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createPlanWorkflowHandler } from './handler.ts';
import type { PlannerRequest, PlannerResponse, WorkflowPlan } from '../../../src/planning/planning.ts';
import type { ProviderCallMetric } from '../../../src/tools/contracts.ts';
import { withRequestObservability } from '../_shared/observability.ts';

const taskId = '43000000-0000-4000-8000-000000000001';
const userId = '41000000-0000-4000-8000-000000000001';

function createHandler(overrides: Record<string, unknown> = {}) {
  return createPlanWorkflowHandler({
    origins: new Set(['https://app.example.test']),
    authenticate: async (token: string) => token === 'valid-token'
      ? { userId, context: {} }
      : null,
    loadTask: async (_caller: unknown, id: string) => id === taskId
      ? { id, workspaceId: '42000000-0000-4000-8000-000000000001', ownerId: userId, title: 'Test task', details: '' }
      : null,
    persistPlan: async (_caller, _task, plan) => plan,
    ...overrides,
  });
}

function post(body: BodyInit, headers: HeadersInit = {}) {
  return new Request('https://edge.example.test/plan-workflow', {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token', ...headers },
    body,
  });
}

Deno.test('plan-workflow parses normal JSON request bodies', async () => {
  const handler = createHandler();
  const response = await handler(post(JSON.stringify({ taskId, goal: 'Summarize the task.' })));
  assertEquals(response.status, 503);
  assertEquals((await response.json()).error.code, 'PLANNER_NOT_CONFIGURED');
});

Deno.test('plan-workflow copies multiple streamed body chunks before parsing', async () => {
  const encoded = new TextEncoder().encode(JSON.stringify({ taskId, goal: 'Summarize the task.' }));
  const request = new Request('https://edge.example.test/plan-workflow', {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, 13));
        controller.enqueue(encoded.slice(13, 27));
        controller.enqueue(encoded.slice(27));
        controller.close();
      },
    }),
    duplex: 'half',
  } as RequestInit);
  const response = await createHandler()(request);
  assertEquals(response.status, 503);
  assertEquals((await response.json()).error.code, 'PLANNER_NOT_CONFIGURED');
});

Deno.test('plan-workflow rejects malformed and unknown request fields', async () => {
  const handler = createHandler();
  const malformed = await handler(post('{'));
  assertEquals(malformed.status, 400);
  const unknownField = await handler(post(JSON.stringify({ taskId, goal: 'Goal', actorId: userId })));
  assertEquals(unknownField.status, 400);
  const invalidTask = await handler(post(JSON.stringify({ taskId: 'not-a-uuid', goal: 'Goal' })));
  assertEquals(invalidTask.status, 400);
});

Deno.test('plan-workflow enforces streamed body limits without Content-Length', async () => {
  const request = new Request('https://edge.example.test/plan-workflow', {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40_000));
        controller.enqueue(new Uint8Array(30_000));
        controller.close();
      },
    }),
    duplex: 'half',
  } as RequestInit);
  const response = await createHandler()(request);
  assertEquals(response.status, 413);
});

Deno.test('plan-workflow enforces streamed limits despite an inaccurate Content-Length', async () => {
  const request = new Request('https://edge.example.test/plan-workflow', {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token', 'content-length': '1' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(66_000));
        controller.close();
      },
    }),
    duplex: 'half',
  } as RequestInit);
  assertEquals((await createHandler()(request)).status, 413);
});

Deno.test('plan-workflow rejects missing, invalid, or expired authentication', async () => {
  const handler = createHandler();
  const body = JSON.stringify({ taskId, goal: 'Goal' });
  assertEquals((await handler(post(body, { authorization: '' }))).status, 401);
  assertEquals((await handler(post(body, { authorization: 'Bearer expired-token' }))).status, 401);
});

Deno.test('plan-workflow rejects forbidden origins and inaccessible tasks', async () => {
  const handler = createHandler();
  const body = JSON.stringify({ taskId, goal: 'Goal' });
  assertEquals((await handler(post(body, { origin: 'https://evil.example.test' }))).status, 403);
  const mismatch = await createHandler({ loadTask: async () => null })(post(body));
  assertEquals(mismatch.status, 403);
  const membershipFailure = await createHandler({ loadTask: async () => { throw new Error('database failure'); } })(post(body));
  assertEquals(membershipFailure.status, 403);
});

Deno.test('plan-workflow only supports POST and OPTIONS', async () => {
  const response = await createHandler()(new Request('https://edge.example.test/plan-workflow', {
    method: 'GET',
  }));
  assertEquals(response.status, 405);
});

Deno.test('plan-workflow persists an explicitly enabled development mock only in tests', async () => {
  let persisted = false;
  const handler = createPlanWorkflowHandler({
    origins: new Set(),
    plannerEnvironment: {
      FLOWWORK_PLANNER_PROVIDER: 'mock',
      FLOWWORK_PLANNER_ALLOW_MOCK: 'true',
    },
    authenticate: async () => ({ userId, context: {} }),
    loadTask: async () => ({
      id: taskId,
      workspaceId: '42000000-0000-4000-8000-000000000001',
      ownerId: userId,
      title: 'Task',
      details: '',
    }),
    persistPlan: async (_caller, _task, plan) => {
      persisted = true;
      return plan;
    },
  });
  const response = await handler(post(JSON.stringify({ taskId, goal: 'Summarize this task.' })));
  assertEquals(response.status, 200);
  assertEquals(persisted, true);
});


Deno.test('financial plans get one FinNLP handoff and one main-planner refinement without claiming factual verification', async () => {
  const requests: PlannerRequest[] = [];
  let reviewerCalls = 0;
  let persistedPlan: WorkflowPlan | null = null;

  const makePlan = (request: PlannerRequest): WorkflowPlan => ({
    id: '66000000-0000-4000-8000-000000000001',
    taskId: request.taskId,
    goal: request.goal,
    summary: 'Review the supplied revenue statement with explicit limitations.',
    steps: [{
      id: 'step-one',
      title: 'Summarize financial request',
      description: 'Summarize the request without inventing accounting data.',
      toolId: 'echo',
      toolVersion: '1.0.0',
      input: { label: request.goal },
      dependencies: [],
      expectedOutcome: 'The request is represented as structured data.',
      verificationCriteria: 'The output preserves the supplied request.',
      validation: { valid: true, blockingReasons: [] },
    }],
    dependencies: [],
    createdAt: '2026-10-26T00:00:00.000Z',
    version: 1,
    validationStatus: 'valid',
    limitations: [],
  });

  const adapter = {
    providerName: 'test-main-planner',
    async generatePlan(request: PlannerRequest): Promise<PlannerResponse> {
      requests.push(request);
      return { success: true, plan: makePlan(request) };
    },
  };

  const reviewer = {
    async reviewFinancialClaim(_context: { signal: AbortSignal }, input: { claim: string; draftAnswer?: string; sources: readonly unknown[] }) {
      reviewerCalls += 1;
      assertEquals(input.sources.length, 0);
      assertEquals(input.claim, 'Explain whether revenue grew 8% year over year.');
      return {
        reviewStatus: 'supported_by_sources',
        decodedMeaning: 'Year over year compares the period with the same period in the previous year.',
        assessmentSummary: 'No independent financial evidence was supplied, so the numeric claim cannot be source-verified.',
        findings: [{
          statement: 'Revenue grew by 8%.',
          assessment: 'supports_claim',
          explanation: 'The draft repeats the claim but no independent source was supplied.',
          sourceIds: [],
        }],
        ambiguities: [{
          term: 'revenue grew',
          interpretations: ['Reported nominal revenue', 'Inflation- or currency-adjusted revenue'],
          clarificationQuestion: 'Which reporting basis and comparable periods apply?',
        }],
        questionsForMainAgent: ['Request the filing or source that supports the 8% figure.'],
        nextStepForMainAgent: 'Do not state that the 8% figure is verified until primary evidence is checked. ' + 'Additional primary-source review remains required. '.repeat(7),
        confidence: 'moderate',
      };
    },
  };

  const handler = createPlanWorkflowHandler({
    origins: new Set(),
    plannerEnvironment: {},
    createPlannerAdapter: () => adapter,
    financialReviewer: reviewer,
    authenticate: async () => ({ userId, context: {} }),
    loadTask: async () => ({
      id: taskId,
      workspaceId: '42000000-0000-4000-8000-000000000001',
      ownerId: userId,
      title: 'Revenue review',
      details: '',
    }),
    persistPlan: async (_caller, _task, plan) => {
      persistedPlan = plan;
      return plan;
    },
  });

  const response = await handler(post(JSON.stringify({
    taskId,
    goal: 'Explain whether revenue grew 8% year over year.',
  })));
  assertEquals(response.status, 200);
  assertEquals(requests.length, 2);
  assertEquals(reviewerCalls, 1);
  assertEquals(
    requests.every((request) => !request.toolCatalog.some((tool) => tool.id === 'finnlp-financial-review')),
    true,
  );
  assertEquals(typeof requests[1].reviewerFeedback, 'string');
  assertEquals(requests[1].reviewerFeedback?.includes('No independent financial evidence'), true);

  const body = await response.json();
  const plan = body.plan as WorkflowPlan;
  assertEquals(persistedPlan !== null, true);
  assertEquals(plan.limitations.some((item) => item.includes('FinNLP review status: insufficient_evidence')), true);
  assertEquals(
    plan.limitations.some((item) =>
      item === 'No independent source snippets were supplied during planning review, so this is not factual verification.'),
    true,
  );
  assertEquals(
    plan.limitations.some((item) => item.startsWith('FinNLP next step: Do not state that the 8% figure is verified')),
    true,
  );
  assertEquals(
    plan.clarifications,
    [
      {
        id: 'finnlp-1',
        term: 'revenue grew',
        question: 'Which reporting basis and comparable periods apply?',
        decision: 'pending',
        answer: null,
        applied: false,
        appliedAt: null,
      },
      {
        id: 'finnlp-2',
        term: 'Additional financial review',
        question: 'Request the filing or source that supports the 8% figure.',
        decision: 'pending',
        answer: null,
        applied: false,
        appliedAt: null,
      },
    ],
  );
});

Deno.test('FinNLP deduplicates same-field questions and makes adjustment clarification conditional', async () => {
  const taskId = '43000000-0000-4000-8000-000000000001';
  const makePlan = (request: PlannerRequest): WorkflowPlan => ({
    id: '66000000-0000-4000-8000-000000000003',
    taskId: request.taskId,
    goal: request.goal,
    summary: 'Review the invoice total and supporting source evidence.',
    steps: [{
      id: 'step-one',
      title: 'Review the invoice',
      description: 'Inspect the invoice source and preserve unresolved discrepancies.',
      toolId: 'echo',
      toolVersion: '1.0.0',
      input: { label: request.goal },
      dependencies: [],
      expectedOutcome: 'The source discrepancy remains visible for human review.',
      verificationCriteria: 'No ambiguous invoice total is silently selected.',
      validation: { valid: true, blockingReasons: [] },
    }],
    dependencies: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    version: 1,
    validationStatus: 'valid',
    limitations: [],
  });
  const adapter = {
    providerName: 'test-main-planner',
    async generatePlan(request: PlannerRequest): Promise<PlannerResponse> {
      return { success: true, plan: makePlan(request) };
    },
  };
  const handler = createHandler({
    plannerEnvironment: {
      FLOWWORK_PLANNER_PROVIDER: 'mock',
      FLOWWORK_PLANNER_ALLOW_MOCK: 'true',
    },
    createPlannerAdapter: () => adapter,
    financialReviewer: {
      async reviewFinancialClaim() {
        return {
          reviewStatus: 'clarification_needed',
          decodedMeaning: 'Two source representations report different invoice totals.',
          assessmentSummary: 'The correct printed total requires human source inspection.',
          findings: [],
          ambiguities: [
            {
              term: 'Grand Total',
              interpretations: ['Rendered-page observation INR 47,200', 'Selectable-text reading INR 42,700'],
              clarificationQuestion: 'Inspect the original invoice page and confirm Grand Total: rendered-page observation INR 47,200 versus selectable-text value INR 42,700.',
            },
            {
              term: 'Grand Total adjustment',
              interpretations: ['A discount, fee, or adjustment may explain the lower amount.'],
              clarificationQuestion: 'After confirming the printed Grand Total, confirm whether a discount, fee, or adjustment explains INR 42,700.',
            },
          ],
          questionsForMainAgent: [
            'Please inspect the original invoice and confirm the Grand Total: rendered-page observation INR 47,200 versus selectable-text value INR 42,700.',
            'Please confirm the correct Grand Total and any discount or adjustment applied to arrive at INR 42,700.',
          ],
          nextStepForMainAgent: 'Preserve both readings until the original printed amount is confirmed.',
          confidence: 'moderate',
        };
      },
    },
  });

  const response = await handler(post(JSON.stringify({
    taskId,
    goal: 'Review the invoice Grand Total and verify the amount payable.',
  })));
  assertEquals(response.status, 200);
  const body = await response.json();
  const plan = body.plan as WorkflowPlan;
  assertEquals(plan.clarifications?.length, 2);
  assertEquals(plan.clarifications?.[0], {
    id: 'finnlp-1',
    term: 'Grand Total',
    question: 'Inspect the original invoice page and confirm Grand Total: rendered-page observation INR 47,200 versus selectable-text value INR 42,700.',
    decision: 'pending',
    answer: null,
    applied: false,
    appliedAt: null,
  });
  assertEquals(plan.clarifications?.[1], {
    id: 'finnlp-2',
    term: 'Grand Total adjustment',
    question: 'After confirming the printed Grand Total, confirm whether a discount, fee, or adjustment explains INR 42,700.',
    dependsOn: 'finnlp-1',
    dependsOnAmount: { currency: 'INR', amount: 42700 },
    decision: 'pending',
    answer: null,
    applied: false,
    appliedAt: null,
  });
});

Deno.test('planning-time FinNLP handoff applies deterministic gross-profit corrections to the saved plan', async () => {
  const requests: PlannerRequest[] = [];
  const goal = [
    'Net sales: INR 96,000',
    'Cost of goods sold: INR 58,000',
    'Reported gross profit: INR 42,000',
  ].join(String.fromCharCode(10));
  const makePlan = (request: PlannerRequest): WorkflowPlan => ({
    id: '66000000-0000-4000-8000-000000000002',
    taskId: request.taskId,
    goal: request.goal,
    summary: 'Review the financial figures.',
    steps: [{
      id: 'step-one',
      title: 'Calculate Gross Profit',
      description: 'Calculate gross profit using net sales minus cost of goods sold.',
      toolId: 'echo',
      toolVersion: '1.0.0',
      input: { label: request.goal },
      dependencies: [],
      expectedOutcome: 'Computed gross profit equals net sales minus cost of goods sold.',
      verificationCriteria: 'Confirm gross profit equals net sales minus cost of goods sold.',
      validation: { valid: true, blockingReasons: [] },
    }],
    dependencies: [],
    createdAt: '2026-11-17T00:00:00.000Z',
    version: 1,
    validationStatus: 'valid',
    limitations: [],
  });
  const adapter = {
    providerName: 'test-main-planner',
    async generatePlan(request: PlannerRequest): Promise<PlannerResponse> {
      requests.push(request);
      return { success: true, plan: makePlan(request) };
    },
  };
  const reviewer = {
    async reviewFinancialClaim() {
      return {
        reviewStatus: 'supported_by_sources',
        decodedMeaning: 'The claim compares net sales and cost of goods sold with gross profit.',
        assessmentSummary: 'The figures are arithmetically consistent: INR 96,000 minus INR 58,000 equals INR 42,000.',
        findings: [{
          statement: 'The figures are internally consistent arithmetically.',
          assessment: 'supports_claim',
          explanation: 'The supplied draft states that gross profit is INR 42,000.',
          sourceIds: [],
        }],
        ambiguities: [],
        questionsForMainAgent: [],
        nextStepForMainAgent: 'Check the reporting period and source records.',
        confidence: 'moderate',
      };
    },
  };

  const handler = createHandler({
    plannerEnvironment: {
      FLOWWORK_PLANNER_PROVIDER: 'mock',
      FLOWWORK_PLANNER_ALLOW_MOCK: 'true',
    },
    createPlannerAdapter: () => adapter,
    financialReviewer: reviewer,
  });
  const response = await handler(post(JSON.stringify({ taskId, goal })));
  assertEquals(response.status, 200);
  assertEquals(requests.length, 2);
  assertEquals(requests[1].reviewerFeedback?.includes('INR 38,000'), true);
  assertEquals(requests[1].reviewerFeedback?.includes('INR 4,000'), true);
  assertEquals(requests[1].reviewerFeedback?.includes('overstated'), true);
  assertEquals(requests[1].reviewerFeedback?.includes('internally consistent arithmetically'), false);

  const body = await response.json();
  const plan = body.plan as WorkflowPlan;
  assertEquals(plan.summary.includes('₹38,000'), true);
  assertEquals(plan.summary.includes('₹42,000'), true);
  assertEquals(plan.summary.includes('₹4,000'), true);
  assertEquals(plan.steps[0].toolId, 'financial-arithmetic');
  assertEquals(plan.steps[0].toolVersion, '1.0.0');
  assertEquals(plan.steps[0].input, {
    calculation: 'gross-profit',
    netSales: 96000,
    costOfGoodsSold: 58000,
    reportedGrossProfit: 42000,
    currency: 'INR',
  });
  assertEquals(plan.steps[0].expectedOutcome.includes('₹38,000'), true);
  assertEquals(plan.steps[0].verificationCriteria.includes('₹4,000'), true);
  assertEquals(plan.steps[0].description.includes('Echo tool only records or echoes'), false);
  assertEquals(plan.limitations.some((item) => item.includes('₹38,000') && item.includes('₹4,000')), true);
  assertEquals(plan.steps.some((step) => step.toolId === 'finnlp-financial-review'), false);
});

Deno.test('deterministic financial findings are applied when the main planner refinement fails', async () => {
  const goal = [
    'Net sales: INR 96,000',
    'Cost of goods sold: INR 58,000',
    'Reported gross profit: INR 42,000',
  ].join(String.fromCharCode(10));
  const basePlan: WorkflowPlan = {
    id: '66000000-0000-4000-8000-000000000003',
    taskId,
    goal,
    summary: 'Review the supplied financial figures.',
    steps: [{
      id: 'gross-profit',
      title: 'Calculate Gross Profit',
      description: 'Calculate gross profit from net sales and COGS.',
      toolId: 'echo',
      toolVersion: '1.0.0',
      input: { label: goal },
      dependencies: [],
      expectedOutcome: 'Computed gross profit equals the supplied calculation.',
      verificationCriteria: 'Confirm the gross profit calculation.',
      validation: { valid: true, blockingReasons: [] },
    }],
    dependencies: [],
    createdAt: '2026-11-18T00:00:00.000Z',
    version: 1,
    validationStatus: 'valid',
    limitations: [],
  };
  let plannerCalls = 0;
  const adapter = {
    providerName: 'test-main-planner',
    async generatePlan(): Promise<PlannerResponse> {
      plannerCalls += 1;
      if (plannerCalls === 2) {
        return {
          success: false,
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: 'The simulated refinement request was unavailable.',
          },
        };
      }
      return { success: true, plan: basePlan };
    },
  };
  const reviewer = {
    async reviewFinancialClaim() {
      return {
        reviewStatus: 'insufficient_evidence',
        decodedMeaning: 'Gross profit is net sales minus cost of goods sold.',
        assessmentSummary: 'No independent source snippets were supplied; this is a deterministic arithmetic check only.',
        findings: [],
        ambiguities: [],
        questionsForMainAgent: [],
        nextStepForMainAgent: 'Use the corrected arithmetic result and require human review of source records.',
        confidence: 'moderate',
      };
    },
  };
  const response = await createHandler({
    createPlannerAdapter: () => adapter,
    financialReviewer: reviewer,
  })(post(JSON.stringify({ taskId, goal })));

  assertEquals(response.status, 200);
  assertEquals(plannerCalls, 2);
  const body = await response.json();
  const plan = body.plan as WorkflowPlan;
  assertEquals(plan.summary.includes('₹38,000'), true);
  assertEquals(plan.summary.includes('₹42,000'), true);
  assertEquals(plan.summary.includes('₹4,000'), true);
  assertEquals(plan.steps[0].toolId, 'financial-arithmetic');
  assertEquals(plan.steps[0].input, {
    calculation: 'gross-profit',
    netSales: 96000,
    costOfGoodsSold: 58000,
    reportedGrossProfit: 42000,
    currency: 'INR',
  });
  assertEquals(plan.steps[0].expectedOutcome.includes('₹38,000'), true);
  assertEquals(plan.steps[0].verificationCriteria.includes('₹4,000'), true);
  assertEquals(plan.limitations.some((item) => item.includes('original plan structure was retained')), true);
  assertEquals(plan.limitations.some((item) => item.includes('₹38,000') && item.includes('₹4,000')), true);
  assertEquals(plan.steps.some((step) => step.toolId === 'finnlp-financial-review'), false);
});

Deno.test('financial planning explicitly records when the FinNLP core agent is not configured', async () => {
  const handler = createPlanWorkflowHandler({
    origins: new Set(),
    plannerEnvironment: {
      FLOWWORK_PLANNER_PROVIDER: 'mock',
      FLOWWORK_PLANNER_ALLOW_MOCK: 'true',
    },
    authenticate: async () => ({ userId, context: {} }),
    loadTask: async () => ({
      id: taskId,
      workspaceId: '42000000-0000-4000-8000-000000000001',
      ownerId: userId,
      title: 'Revenue review',
      details: '',
    }),
    persistPlan: async (_caller, _task, plan) => plan,
  });
  const response = await handler(post(JSON.stringify({
    taskId,
    goal: 'Explain revenue growth.',
  })));
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(
    body.plan.limitations.some((item: string) => item.includes('FinNLP core agent is not configured')),
    true,
  );
});

Deno.test('provider metrics persist with the server request ID and saved plan ID', async () => {
  const recorded: ProviderCallMetric[] = [];
  const plan: WorkflowPlan = {
    id: '66000000-0000-4000-8000-000000000001',
    taskId,
    goal: 'Summarize this task safely.',
    summary: 'No external action is required.',
    steps: [],
    dependencies: [],
    createdAt: '2026-11-04T00:00:00.000Z',
    version: 1,
    validationStatus: 'valid',
    limitations: ['No registered tool is required for this request.'],
  };
  const handler = createPlanWorkflowHandler({
    origins: new Set(),
    createPlannerAdapter: () => ({
      providerName: 'test-provider',
      async generatePlan(request: PlannerRequest): Promise<PlannerResponse> {
        await request.observeProviderCall?.({
          stage: request.providerCallStage ?? 'planning',
          providerId: 'provider.example.test',
          modelId: 'test-model',
          outcome: 'succeeded',
          durationMs: 42,
          retryCount: 0,
        });
        return { success: true, plan };
      },
    }),
    authenticate: async () => ({ userId, context: {} }),
    loadTask: async () => ({
      id: taskId,
      workspaceId: '42000000-0000-4000-8000-000000000001',
      ownerId: userId,
      title: 'Metric correlation',
      details: '',
    }),
    persistPlan: async (_caller, _task, proposedPlan) => proposedPlan,
    recordProviderCalls: async (metrics) => { recorded.push(...metrics); },
  });
  const response = await withRequestObservability('plan-workflow', handler)(post(
    JSON.stringify({ taskId, goal: plan.goal }),
    { 'x-flowwork-request-id': 'spoofed-request-id' },
  ));

  assertEquals(response.status, 200);
  assertEquals(recorded.length, 1);
  assertEquals(recorded[0].workspaceId, '42000000-0000-4000-8000-000000000001');
  assertEquals(recorded[0].taskId, taskId);
  assertEquals(recorded[0].planId, plan.id);
  assertEquals(recorded[0].edgeRequestId, response.headers.get('x-request-id'));
  assertEquals(recorded[0].edgeRequestId === 'spoofed-request-id', false);
  assertEquals(recorded[0].providerId, 'provider.example.test');
  assertEquals('goal' in recorded[0], false);
});
