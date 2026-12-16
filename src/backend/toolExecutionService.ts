import {
  applyWorkflowCommand,
  type WorkflowAggregate,
} from '../workflow/workflow.ts';
import {
  isCredentialLikeString,
  isPersistableJson,
  toolFailure,
  type JsonValue,
  type ProviderCallMetric,
  type ProviderCallObservation,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from '../tools/contracts.ts';
import { ToolExecutor } from '../tools/toolExecutor.ts';
import { ToolRegistry } from '../tools/toolRegistry.ts';
import type { WorkflowRepository } from './workflowRepository.ts';
import {
  ToolExecutionStateConflictError,
  type StoredToolExecution,
  type ToolExecutionRepository,
} from './toolExecutionRepository.ts';

export interface ToolExecutionRequest {
  readonly userId: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly planRunId?: string;
  readonly stepId?: string;
  readonly executionId: string;
  readonly requestId: string;
  readonly edgeRequestId?: string;
  readonly toolId: string;
  readonly toolVersion: string;
  readonly input: unknown;
}

export interface ToolExecutionOutcome {
  readonly result: ToolExecutionResult;
  readonly workflow: WorkflowAggregate;
}

export class ToolExecutionService {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly executor: ToolExecutor,
    private readonly executionRepository: ToolExecutionRepository,
    private readonly workflowRepository: WorkflowRepository,
    private readonly recordProviderCall?: (metric: ProviderCallMetric) => Promise<void>,
  ) {}

  async execute(
    request: ToolExecutionRequest,
    aggregate: WorkflowAggregate,
    signal?: AbortSignal,
  ): Promise<ToolExecutionOutcome> {
    if (!request || typeof request !== 'object') {
      return unchanged(
        aggregate,
        toolFailure('INVALID_EXECUTION_CONTEXT', 'Execution request is invalid.'),
      );
    }
    const tool = this.registry.get(request.toolId, request.toolVersion);
    if (!tool) {
      return unchanged(
        aggregate,
        toolFailure('TOOL_NOT_FOUND', 'The requested tool version is not registered.'),
      );
    }

    let context = createContext(request, aggregate);
    if (!context) {
      return unchanged(
        aggregate,
        toolFailure(
          'INVALID_EXECUTION_CONTEXT',
          'Execution identity does not match the task and registered tool.',
        ),
      );
    }
    const providerMetrics: ProviderCallMetric[] = [];
    if (this.recordProviderCall && request.edgeRequestId && isUuid(request.edgeRequestId)) {
      context = {
        ...context,
        edgeRequestId: request.edgeRequestId,
        ...(request.planRunId ? { planRunId: request.planRunId } : {}),
        ...(request.stepId ? { stepId: request.stepId } : {}),
        recordProviderCall: (observation: ProviderCallObservation) => {
          providerMetrics.push({
            ...observation,
            workspaceId: request.workspaceId,
            taskId: request.taskId,
            edgeRequestId: request.edgeRequestId!,
            ...(request.planRunId ? { runId: request.planRunId } : {}),
            ...(request.stepId ? { stepId: request.stepId } : {}),
            executionRequestId: request.requestId,
            executionId: request.executionId,
          });
          return Promise.resolve();
        },
      };
    }
    const validInput = isValidToolInput(tool, request.input);
    if (!validInput) {
      return unchanged(
        aggregate,
        toolFailure('INVALID_TOOL_INPUT', 'Tool input is invalid or unsafe to persist.'),
      );
    }
    const approvedRequestId = tool.requiresApproval
      ? recordedApprovalRequestId(aggregate)
      : null;
    if (tool.requiresApproval && !approvedRequestId) {
      return unchanged(
        aggregate,
        toolFailure(
          'APPROVAL_REQUIRED',
          'This tool requires an approved workflow request before execution.',
        ),
      );
    }

    let authorized: boolean;
    try {
      authorized = await this.executionRepository.authorize(context);
    } catch {
      return unchanged(
        aggregate,
        toolFailure(
          'EXECUTOR_UNAVAILABLE',
          'Execution authorization is temporarily unavailable.',
          true,
        ),
      );
    }
    if (!authorized) {
      return unchanged(
        aggregate,
        toolFailure('PERMISSION_DENIED', 'Workspace access is required to execute this tool.'),
      );
    }
    if (approvedRequestId) {
      let approved: boolean;
      try {
        approved = await this.executionRepository.hasApprovedRequest(
          context,
          approvedRequestId,
        );
      } catch {
        return unchanged(
          aggregate,
          toolFailure(
            'EXECUTOR_UNAVAILABLE',
            'Workflow approval could not be confirmed.',
            true,
          ),
        );
      }
      if (!approved) {
        return unchanged(
          aggregate,
          toolFailure(
            'APPROVAL_REQUIRED',
            'An approved workflow request is required.',
          ),
        );
      }
    }

    let existing: StoredToolExecution | null;
    try {
      existing = await this.executionRepository.findExecution(context);
    } catch {
      return unchanged(
        aggregate,
        toolFailure('EXECUTOR_UNAVAILABLE', 'Execution history is temporarily unavailable.', true),
      );
    }
    if (existing) {
      if (!matchesRequest(existing, request)) {
        return unchanged(
          aggregate,
          toolFailure(
            'IDEMPOTENCY_CONFLICT',
            'The request identity was already used for a different tool input.',
          ),
        );
      }
      return this.resumeStoredExecution(aggregate, context, existing, request);
    }

    let workflow = aggregate;
    if (workflow.task.status === 'Planning') {
      try {
        workflow = await this.applyCommand(
          workflow,
          context,
          `tool-execution:${context.executionId}:start`,
          { type: 'start' },
        );
      } catch {
        return unchanged(
          aggregate,
          toolFailure(
            'EXECUTION_FAILED',
            'The workflow could not enter the Running state.',
            true,
          ),
        );
      }
    } else if (workflow.task.status !== 'Running') {
      return unchanged(
        aggregate,
        toolFailure(
          'INVALID_EXECUTION_CONTEXT',
          'Tools can execute only while the workflow is Planning or Running.',
        ),
      );
    }

    if (request.planRunId && request.stepId) {
      let step: { readonly toolId: string; readonly toolVersion: string; readonly input: unknown };
      try {
        step = await this.executionRepository.claimPlanStep(
          context,
          request.planRunId,
          request.stepId,
          request.input,
        );
      } catch {
        return unchanged(
          workflow,
          toolFailure(
            'INVALID_EXECUTION_CONTEXT',
            'The plan step is not ready to execute or its run is unavailable.',
          ),
        );
      }
      if (
        step.toolId !== request.toolId ||
        step.toolVersion !== request.toolVersion ||
        !isPersistableJson(step.input) ||
        canonicalJson(step.input) !== canonicalJson(request.input as JsonValue)
      ) {
        return unchanged(
          workflow,
          toolFailure(
            'INVALID_EXECUTION_CONTEXT',
            'The requested tool and input do not match the persisted plan step.',
          ),
        );
      }
    }

    let claimed: boolean;
    try {
      claimed = await this.executionRepository.claimExecution(context, request.input);
    } catch (error) {
      if (error instanceof ToolExecutionStateConflictError) {
        return unchanged(
          workflow,
          toolFailure(
            'INVALID_EXECUTION_CONTEXT',
            'The workflow left the Running state before the tool execution was reserved.',
          ),
        );
      }
      let racedExecution: StoredToolExecution | null;
      try {
        racedExecution = await this.executionRepository.findExecution(context);
      } catch {
        return unchanged(
          workflow,
          toolFailure(
            'EXECUTOR_UNAVAILABLE',
            'Execution history is temporarily unavailable.',
            true,
          ),
        );
      }
      if (racedExecution) {
        if (matchesRequest(racedExecution, request)) {
          return this.resumeStoredExecution(workflow, context, racedExecution, request);
        }
        return unchanged(
          workflow,
          toolFailure(
            'IDEMPOTENCY_CONFLICT',
            'The request identity was used for different input.',
          ),
        );
      }
      return unchanged(
        workflow,
        toolFailure(
          'EXECUTOR_UNAVAILABLE',
          'Execution could not be reserved safely.',
          true,
        ),
      );
    }
    if (!claimed) {
      let racedExecution: StoredToolExecution | null;
      try {
        racedExecution = await this.executionRepository.findExecution(context);
      } catch {
        return unchanged(
          workflow,
          toolFailure(
            'EXECUTOR_UNAVAILABLE',
            'Execution history is temporarily unavailable.',
            true,
          ),
        );
      }
      if (racedExecution && matchesRequest(racedExecution, request)) {
        return this.resumeStoredExecution(workflow, context, racedExecution, request);
      }
      return unchanged(
        workflow,
        toolFailure(
          'IDEMPOTENCY_CONFLICT',
          'The request identity was claimed by a different execution.',
        ),
      );
    }

    const toolExecutionStartedAt = performance.now();
    let result = await this.executor.execute(tool, context, request.input, signal);
    const toolExecutionDurationMs = Math.max(0, Math.round(performance.now() - toolExecutionStartedAt));
    if (providerMetrics.length > 0 && this.recordProviderCall) {
      await Promise.all(providerMetrics.map(async (metric) => {
        try {
          await this.recordProviderCall?.({ ...metric, toolExecutionDurationMs });
        } catch {
          // Timing persistence must never change the execution outcome.
        }
      }));
    }
    if (result.success && !isPersistableJson(result.output)) {
      result = toolFailure(
        'EXECUTION_FAILED',
        'Tool returned data that cannot be safely persisted.',
      );
    }

    await this.executionRepository.completeExecution(context, result);
    let runStatus: 'running' | 'succeeded' = 'succeeded';
    if (request.planRunId && request.stepId) {
      try {
        runStatus = await this.executionRepository.completePlanStep(
          context,
          request.planRunId,
          request.stepId,
          result,
        );
      } catch {
        return unchanged(
          workflow,
          toolFailure(
            'EXECUTOR_UNAVAILABLE',
            'The tool result was saved, but the plan step result could not be confirmed.',
            true,
          ),
        );
      }
    }
    workflow = await this.applyResultToWorkflow(workflow, context, result, runStatus);
    return { result, workflow };
  }

  private async resumeStoredExecution(
    workflow: WorkflowAggregate,
    context: ToolExecutionContext,
    execution: StoredToolExecution,
    request: ToolExecutionRequest,
  ): Promise<ToolExecutionOutcome> {
    if (execution.status === 'running') {
      return unchanged(
        workflow,
        toolFailure(
          'EXECUTION_IN_PROGRESS',
          'This execution request is already being processed.',
          true,
        ),
      );
    }
    const result =
      execution.result ??
      toolFailure('EXECUTION_FAILED', 'The stored execution result is incomplete.');
    if (workflow.task.status === 'Running') {
      let runStatus: 'running' | 'succeeded' = 'succeeded';
      if (request.planRunId && request.stepId) {
        runStatus = await this.executionRepository.completePlanStep(
          context,
          request.planRunId,
          request.stepId,
          result,
        );
      }
      workflow = await this.applyResultToWorkflow(workflow, context, result, runStatus);
    }
    return { result, workflow };
  }

  private async applyResultToWorkflow(
    aggregate: WorkflowAggregate,
    context: ToolExecutionContext,
    result: ToolExecutionResult,
    runStatus: 'running' | 'succeeded',
  ): Promise<WorkflowAggregate> {
    if (result.success) {
      if (aggregate.task.status === 'Running' && runStatus === 'succeeded') {
        return this.applyCommand(
          aggregate,
          context,
          `tool-execution:${context.executionId}:verify`,
          { type: 'begin-verification' },
        );
      }
      return aggregate;
    }
    // A failed step remains retryable inside the active plan run. Do not fail the
    // entire workflow until the plan-level recovery policy decides to stop.
    if (aggregate.task.status === 'Running' && runStatus === 'succeeded') {
      return this.applyCommand(
        aggregate,
        context,
        `tool-execution:${context.executionId}:fail`,
        { type: 'fail', reason: result.error.message },
      );
    }
    return aggregate;
  }

  private async applyCommand(
    aggregate: WorkflowAggregate,
    context: ToolExecutionContext,
    idempotencyKey: string,
    command:
      | { readonly type: 'start' }
      | { readonly type: 'begin-verification' }
      | {
          readonly type: 'fail';
          readonly reason: string;
        },
  ): Promise<WorkflowAggregate> {
    const common = {
      taskId: aggregate.task.id,
      tenantId: aggregate.task.tenantId,
      ownerId: aggregate.task.ownerId,
      actorId: context.userId,
      actorTenantId: aggregate.task.tenantId,
      idempotencyKey,
      expectedSequence: aggregate.events.length,
      occurredAt: new Date().toISOString(),
    };
    const next = applyWorkflowCommand(aggregate, { ...common, ...command });
    if (next !== aggregate) {
      await this.workflowRepository.persistEvents(aggregate, next);
    }
    return next;
  }
}

function createContext(
  request: ToolExecutionRequest,
  aggregate: WorkflowAggregate,
): ToolExecutionContext | null {
  if (
    typeof request.userId !== 'string' ||
    !request.userId.trim() ||
    typeof request.workspaceId !== 'string' ||
    request.workspaceId !== aggregate.task.tenantId ||
    typeof request.taskId !== 'string' ||
    request.taskId !== aggregate.task.id ||
    ((request.planRunId === undefined) !== (request.stepId === undefined)) ||
    (request.planRunId !== undefined && (typeof request.planRunId !== 'string' || !isUuid(request.planRunId))) ||
    (request.stepId !== undefined && (typeof request.stepId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(request.stepId))) ||
    typeof request.executionId !== 'string' ||
    !isUuid(request.executionId) ||
    typeof request.requestId !== 'string' ||
    !request.requestId.trim() ||
    request.requestId.length > 200 ||
    isCredentialLikeString(request.requestId) ||
    typeof request.toolId !== 'string' ||
    !request.toolId.trim() ||
    typeof request.toolVersion !== 'string' ||
    !request.toolVersion.trim()
  ) {
    return null;
  }
  return {
    userId: request.userId,
    workspaceId: request.workspaceId,
    taskId: request.taskId,
    executionId: request.executionId,
    toolId: request.toolId,
    toolVersion: request.toolVersion,
    requestId: request.requestId,
    signal: new AbortController().signal,
  };
}

function isValidToolInput(tool: ToolDefinition, input: unknown): boolean {
  try {
    return isPersistableJson(input) && tool.validateInput(input);
  } catch {
    return false;
  }
}

function recordedApprovalRequestId(
  aggregate: WorkflowAggregate,
): string | null {
  const request = [...aggregate.events]
    .reverse()
    .find((event) => event.type === 'approval.requested');
  if (!request || request.type !== 'approval.requested') return null;
  const approved = aggregate.events.some(
    (event) =>
      event.type === 'approval.recorded' &&
      event.result.requestId === request.requestId &&
      event.result.decision === 'approved',
  );
  return approved ? request.requestId : null;
}

function matchesRequest(
  stored: StoredToolExecution,
  request: ToolExecutionRequest,
): boolean {
  if (!isPersistableJson(stored.input) || !isPersistableJson(request.input)) return false;
  return (
    stored.requestedBy === request.userId &&
    stored.executionId === request.executionId &&
    stored.requestId === request.requestId &&
    stored.toolId === request.toolId &&
    stored.toolVersion === request.toolVersion &&
    canonicalJson(stored.input) === canonicalJson(request.input)
  );
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function unchanged(
  workflow: WorkflowAggregate,
  result: ToolExecutionResult,
): ToolExecutionOutcome {
  return { result, workflow };
}
