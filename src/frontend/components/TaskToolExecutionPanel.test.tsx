import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteToolResponse } from '../../backend/toolExecutionClient';
import type { PersistedTask } from '../../backend/workflowRepository';
import type { JsonValue } from '../../tools/contracts';
import {
  applyWorkflowCommand,
  createWorkflow,
  type WorkflowStatus,
} from '../../workflow/workflow';
import { TaskToolExecutionPanel } from './TaskToolExecutionPanel';

vi.mock('../../backend/toolExecutionClient', () => ({
  executeTool: vi.fn(),
}));

import { executeTool } from '../../backend/toolExecutionClient';

const taskId = '43000000-0000-4000-8000-000000000001';
const workspaceId = '42000000-0000-4000-8000-000000000001';
const ownerId = '41000000-0000-4000-8000-000000000001';

interface HistoryQuery {
  readonly select: ReturnType<typeof vi.fn>;
  readonly eq: ReturnType<typeof vi.fn>;
  readonly order: ReturnType<typeof vi.fn>;
  readonly limit: ReturnType<typeof vi.fn>;
}

function createClient(rows: readonly Record<string, unknown>[] = []) {
  const query: HistoryQuery = {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.order.mockResolvedValue({ data: rows, error: null });
  query.limit.mockResolvedValue({ data: [], error: null });
  const metricsQuery: HistoryQuery = {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
  };
  metricsQuery.select.mockReturnValue(metricsQuery);
  metricsQuery.eq.mockReturnValue(metricsQuery);
  metricsQuery.order.mockReturnValue(metricsQuery);
  metricsQuery.limit.mockResolvedValue({ data: [], error: null });
  const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
  const from = vi.fn((table: string) => table === 'provider_call_metrics' ? metricsQuery : query);
  const client = { from, rpc } as unknown as SupabaseClient;
  return { client, query, metricsQuery, rpc };
}

function taskWithStatus(status: WorkflowStatus): PersistedTask {
  const createdAt = '2026-10-11T10:00:00.000Z';
  let workflow = createWorkflow({
    task: { id: taskId, tenantId: workspaceId, ownerId },
    actorId: ownerId,
    actorTenantId: workspaceId,
    idempotencyKey: 'create-task',
    occurredAt: createdAt,
  });
  if (status === 'Running' || status === 'Verifying') {
    workflow = applyWorkflowCommand(workflow, {
      taskId,
      tenantId: workspaceId,
      ownerId,
      actorId: ownerId,
      actorTenantId: workspaceId,
      idempotencyKey: 'start-task',
      expectedSequence: workflow.events.length,
      occurredAt: '2026-10-11T10:01:00.000Z',
      type: 'start',
    });
  }
  if (status === 'Verifying') {
    workflow = applyWorkflowCommand(workflow, {
      taskId,
      tenantId: workspaceId,
      ownerId,
      actorId: ownerId,
      actorTenantId: workspaceId,
      idempotencyKey: 'begin-verification',
      expectedSequence: workflow.events.length,
      occurredAt: '2026-10-11T10:02:00.000Z',
      type: 'begin-verification',
    });
  }
  return {
    id: taskId,
    workspaceId,
    ownerId,
    title: 'Example task',
    details: '',
    workflow,
    createdAt,
    updatedAt: createdAt,
  };
}

function PanelHarness({
  client,
  initialStatus = 'Running',
  onRefresh = vi.fn(async () => taskWithStatus('Running')),
  onExecutionBusyChange,
  onRecordVerification = vi.fn(async () => undefined),
  verificationBusy = false,
}: {
  readonly client: SupabaseClient;
  readonly initialStatus?: WorkflowStatus;
  readonly onRefresh?: () => Promise<PersistedTask>;
  readonly onExecutionBusyChange?: (busy: boolean) => void;
  readonly onRecordVerification?: (result: {
    readonly passed: boolean;
    readonly evidenceReference: string;
    readonly summary: string;
  }) => Promise<void>;
  readonly verificationBusy?: boolean;
}) {
  const [task, setTask] = useState(() => taskWithStatus(initialStatus));
  return (
    <TaskToolExecutionPanel
      canAccessWorkspace
      client={client}
      onExecutionBusyChange={onExecutionBusyChange}
      onRecordVerification={onRecordVerification}
      verificationBusy={verificationBusy}
      onTaskRefresh={async () => {
        const refreshed = await onRefresh();
        setTask(refreshed);
        return refreshed;
      }}
      task={task}
    />
  );
}

function successfulResponse(output: JsonValue = { value: 'done' }): ExecuteToolResponse {
  return {
    result: { success: true, output },
    workflowStatus: 'Verifying',
  };
}

function inProgressResponse(): ExecuteToolResponse {
  return {
    result: {
      success: false,
      error: {
        code: 'EXECUTION_IN_PROGRESS',
        message: 'This execution request is already being processed.',
        retryable: true,
      },
    },
    workflowStatus: 'Running',
  };
}

describe('TaskToolExecutionPanel', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows eligible tools, validates JSON locally, and changes examples when selected', async () => {
    const { client } = createClient();
    render(<PanelHarness client={client} />);

    expect(await screen.findByRole('combobox', { name: 'Tool' })).toBeInTheDocument();
    expect(screen.getByText('Return a JSON value without changing it. Version 1.0.0.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Tool' }), {
      target: { value: 'text-transform' },
    });
    expect(screen.getByText(/"operation":"uppercase"/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Input (JSON)' })).toHaveValue(
      '{\n  "operation": "uppercase",\n  "text": "hello, FlowWork"\n}',
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Input (JSON)' }), {
      target: { value: '{broken' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Run Text transform' }));

    expect(screen.getByRole('alert')).toHaveTextContent('Enter valid JSON');
    expect(executeTool).not.toHaveBeenCalled();
  });

  it('executes through the adapter, refreshes persisted task state, and shows the result', async () => {
    const { client } = createClient();
    const onRefresh = vi.fn(async () => taskWithStatus('Verifying'));
    vi.mocked(executeTool).mockResolvedValueOnce(successfulResponse({ value: { greeting: 'hi' } }));
    render(<PanelHarness client={client} onRefresh={onRefresh} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));

    expect(await screen.findByRole('heading', { name: 'Latest result' })).toBeInTheDocument();
    expect(screen.getByText(/"greeting": "hi"/)).toBeInTheDocument();
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Saved workflow status: Verifying.',
    );
    expect(onRefresh).toHaveBeenCalledOnce();
    const [, request] = vi.mocked(executeTool).mock.calls[0];
    expect(Object.keys(request).sort()).toEqual([
      'executionId', 'input', 'requestId', 'taskId', 'toolId', 'toolVersion',
    ]);
    expect(request).toMatchObject({ taskId, toolId: 'echo', toolVersion: '1.0.0' });
    expect(screen.queryByRole('button', { name: 'Run Echo' })).not.toBeInTheDocument();
  });

  it('disables repeat submission while one request is pending', async () => {
    const { client } = createClient();
    let finish!: (response: ExecuteToolResponse) => void;
    vi.mocked(executeTool).mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    render(<PanelHarness client={client} />);
    const runButton = await screen.findByRole('button', { name: 'Run Echo' });
    fireEvent.click(runButton);
    fireEvent.click(runButton);

    expect(vi.mocked(executeTool)).toHaveBeenCalledOnce();
    expect(runButton).toBeDisabled();
    finish(successfulResponse());
    await screen.findByRole('heading', { name: 'Latest result' });
  });

  it('retries an ambiguous request with the exact same execution and request IDs', async () => {
    const { client } = createClient();
    vi.mocked(executeTool)
      .mockRejectedValueOnce(new Error('database secret details'))
      .mockResolvedValueOnce(inProgressResponse());
    render(<PanelHarness client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to confirm tool execution');
    expect(screen.getByRole('alert')).not.toHaveTextContent('database secret details');
    fireEvent.click(screen.getByRole('button', { name: 'Retry same request' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('still in progress'),
    );

    const calls = vi.mocked(executeTool).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toEqual(calls[0][1]);
    expect(screen.getByRole('button', { name: 'Retry same request' })).toBeInTheDocument();
  });

  it('notifies the workspace while a tool request is in flight', async () => {
    const { client } = createClient();
    const onExecutionBusyChange = vi.fn();
    let finish!: (response: ExecuteToolResponse) => void;
    vi.mocked(executeTool).mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    render(
      <PanelHarness
        client={client}
        onExecutionBusyChange={onExecutionBusyChange}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));
    expect(onExecutionBusyChange).toHaveBeenNthCalledWith(1, true);

    finish(successfulResponse());
    await screen.findByRole('heading', { name: 'Latest result' });
    await waitFor(() => {
      expect(onExecutionBusyChange).toHaveBeenLastCalledWith(false);
    });
  });

  it('loads scoped persisted history through the authenticated client and hides execution controls when ineligible', async () => {
    const { client, query } = createClient([{
      execution_id: '44000000-0000-4000-8000-000000000001',
      tool_id: 'echo',
      tool_version: '1.0.0',
      status: 'succeeded',
      input: { greeting: 'hello' },
      output: { value: 'saved' },
      error: null,
      created_at: '2026-10-11T10:03:00.000Z',
      started_at: '2026-10-11T10:03:00.000Z',
      completed_at: '2026-10-11T10:03:01.000Z',
    }]);
    render(<PanelHarness client={client} initialStatus="Verifying" />);

    const historySection = screen.getByRole('region', { name: 'Saved execution history' });
    const echoLabel = await within(historySection).findByText('Echo');
    expect(echoLabel).toBeInTheDocument();
    expect(echoLabel.parentElement).toHaveTextContent(/v\s*1\.0\.0/);
    expect(within(historySection).getByText(/"value": "saved"/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tool execution' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Tool' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run Echo' })).not.toBeInTheDocument();
    expect(client.from).toHaveBeenCalledWith('task_tool_executions');
    expect(query.select).toHaveBeenCalledWith(
      'execution_id, tool_id, tool_version, status, input, output, error, created_at, started_at, completed_at',
    );
    expect(query.eq).toHaveBeenNthCalledWith(1, 'workspace_id', workspaceId);
    expect(query.eq).toHaveBeenNthCalledWith(2, 'task_id', taskId);
    expect(query.order).toHaveBeenCalledWith('created_at', { ascending: false });
  });

  it('offers a saved PDF extraction for field review in task history', async () => {
    const { client, rpc } = createClient([{
      execution_id: 'a6000000-0000-4000-8000-000000000001',
      tool_id: 'invoice-document-extract',
      tool_version: '1.0.0',
      status: 'succeeded',
      input: { fileId: 'a4000000-0000-4000-8000-000000000001' },
      output: {
        fileId: 'a4000000-0000-4000-8000-000000000001',
        fileName: 'invoice.pdf',
        fields: {
          invoiceNumber: { value: 'INV-1', confidenceEstimate: 0.72, needsReview: true },
          invoiceDate: { value: '2026-10-22', confidenceEstimate: 0.96, needsReview: false },
          vendor: { value: 'Acme Ltd', confidenceEstimate: 0.94, needsReview: false },
          description: { value: 'Services', confidenceEstimate: 0.91, needsReview: false },
          currency: { value: 'INR', confidenceEstimate: 0.99, needsReview: false },
          subtotal: { value: 1000, confidenceEstimate: 0.95, needsReview: false },
          taxAmount: { value: 180, confidenceEstimate: 0.92, needsReview: false },
          totalAmount: { value: 1180, confidenceEstimate: 0.98, needsReview: false },
        },
        warnings: [],
        interpretationNotes: [],
      },
      error: null,
      created_at: '2026-10-11T10:03:00.000Z',
      started_at: '2026-10-11T10:03:00.000Z',
      completed_at: '2026-10-11T10:03:01.000Z',
    }]);
    render(<PanelHarness client={client} initialStatus="Verifying" />);

    const saveReviewButton = await screen.findByRole('button', { name: 'Save field review' });
    const input = screen.getByRole('textbox', { name: 'Invoice number' });
    expect(input).toHaveValue('INV-1');
    fireEvent.change(input, { target: { value: 'INV-1-CORRECTED' } });
    fireEvent.click(saveReviewButton);

    await waitFor(() => expect(rpc).toHaveBeenCalledWith(
      'record_invoice_extraction_feedback',
      expect.objectContaining({
        p_task_id: taskId,
        p_execution_id: 'a6000000-0000-4000-8000-000000000001',
        p_file_id: 'a4000000-0000-4000-8000-000000000001',
      }),
    ));
  });

  it('records human verification from inside the execution workflow after source comparison', async () => {
    const { client } = createClient([{
      execution_id: 'a6000000-0000-4000-8000-000000000001',
      tool_id: 'invoice-document-extract',
      tool_version: '1.0.0',
      status: 'succeeded',
      input: { fileId: 'a4000000-0000-4000-8000-000000000001' },
      output: {
        fileId: 'a4000000-0000-4000-8000-000000000001',
        fileName: 'invoice.pdf',
        reviewRequired: true,
        fields: {
          invoiceNumber: { value: 'INV-1', confidenceEstimate: 0.9, needsReview: false },
          invoiceDate: { value: '2026-10-22', confidenceEstimate: 0.9, needsReview: false },
          vendor: { value: 'Acme Ltd', confidenceEstimate: 0.9, needsReview: false },
          description: { value: 'Services', confidenceEstimate: 0.9, needsReview: false },
          currency: { value: 'INR', confidenceEstimate: 0.9, needsReview: false },
          subtotal: { value: 1000, confidenceEstimate: 0.9, needsReview: false },
          taxAmount: { value: 180, confidenceEstimate: 0.9, needsReview: false },
          totalAmount: { value: 1180, confidenceEstimate: 0.9, needsReview: false },
        },
      },
      error: null,
      created_at: '2026-10-11T10:03:00.000Z',
      started_at: '2026-10-11T10:03:00.000Z',
      completed_at: '2026-10-11T10:03:01.000Z',
    }]);
    const onRecordVerification = vi.fn(async () => undefined);
    render(
      <PanelHarness
        client={client}
        initialStatus="Verifying"
        onRecordVerification={onRecordVerification}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'Human verification' })).toBeInTheDocument();
    const verificationSection = screen.getByRole('region', { name: 'Human verification' });
    const verification = within(verificationSection);
    const comparisonCheckbox = verification.getByRole('checkbox', {
      name: 'I compared the saved result with the original source evidence.',
    });
    await waitFor(() => expect(comparisonCheckbox).toBeEnabled());
    expect(verification.getByText(/Source file: invoice\.pdf/)).toBeInTheDocument();
    expect(verification.getByRole('cell', { name: 'INV-1' })).toBeInTheDocument();

    const confirmButton = verification.getByRole('button', { name: 'Confirm and complete task' });
    expect(confirmButton).toBeDisabled();
    fireEvent.click(comparisonCheckbox);
    fireEvent.change(verification.getByRole('textbox', { name: 'Evidence reference' }), {
      target: { value: 'invoice.pdf, page 1' },
    });
    expect(confirmButton).toBeEnabled();
    fireEvent.click(confirmButton);

    await waitFor(() => expect(onRecordVerification).toHaveBeenCalledWith({
      passed: true,
      evidenceReference: 'invoice.pdf, page 1',
      summary: '',
    }));
  });

  it('requires a failure note before recording a failed human verification', async () => {
    const { client } = createClient([{
      execution_id: 'a7000000-0000-4000-8000-000000000001',
      tool_id: 'echo',
      tool_version: '1.0.0',
      status: 'succeeded',
      input: { value: 'source' },
      output: { value: 'saved result' },
      error: null,
      created_at: '2026-10-11T10:04:00.000Z',
      started_at: '2026-10-11T10:04:00.000Z',
      completed_at: '2026-10-11T10:04:01.000Z',
    }]);
    const onRecordVerification = vi.fn(async () => undefined);
    render(
      <PanelHarness
        client={client}
        initialStatus="Verifying"
        onRecordVerification={onRecordVerification}
      />,
    );

    await screen.findByRole('heading', { name: 'Human verification' });
    const comparisonCheckbox = screen.getByRole('checkbox', {
      name: 'I compared the saved result with the original source evidence.',
    });
    await waitFor(() => expect(comparisonCheckbox).toBeEnabled());
    fireEvent.click(comparisonCheckbox);
    fireEvent.change(screen.getByRole('textbox', { name: 'Evidence reference' }), {
      target: { value: 'source.pdf, page 1' },
    });
    const failedButton = screen.getByRole('button', { name: 'Mark verification failed' });
    expect(failedButton).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: /Verification notes/ }), {
      target: { value: 'The total does not match the source document.' },
    });
    expect(failedButton).toBeEnabled();
    fireEvent.click(failedButton);

    await waitFor(() => expect(onRecordVerification).toHaveBeenCalledWith({
      passed: false,
      evidenceReference: 'source.pdf, page 1',
      summary: 'The total does not match the source document.',
    }));
  });

  it('does not allow human verification without a successful saved execution', async () => {
    const { client } = createClient();
    const onRecordVerification = vi.fn(async () => undefined);
    render(
      <PanelHarness
        client={client}
        initialStatus="Verifying"
        onRecordVerification={onRecordVerification}
      />,
    );

    await screen.findByRole('heading', { name: 'Human verification' });
    const verification = within(screen.getByRole('region', { name: 'Human verification' }));
    await waitFor(() => expect(verification.getByRole('checkbox', {
      name: 'I compared the saved result with the original source evidence.',
    })).toBeDisabled());
    expect(verification.getByRole('button', { name: 'Confirm and complete task' })).toBeDisabled();
    expect(verification.getByRole('button', { name: 'Mark verification failed' })).toBeDisabled();
    expect(onRecordVerification).not.toHaveBeenCalled();
  });

  it('shows a safe message for an invalid Edge Function response', async () => {
    const { client } = createClient();
    vi.mocked(executeTool).mockRejectedValueOnce(
      new Error('The tool execution service returned an invalid response.'),
    );
    render(<PanelHarness client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('response could not be verified'),
    );
    expect(screen.getByRole('button', { name: 'Retry same request' })).toBeInTheDocument();
  });

  it('guides users to inspect history after a timeout or recovered stale run', async () => {
    const { client } = createClient();
    vi.mocked(executeTool).mockResolvedValueOnce({
      result: {
        success: false,
        error: {
          code: 'EXECUTION_TIMEOUT',
          message: 'internal recovery details',
          retryable: true,
        },
      },
      workflowStatus: 'Running',
    });
    render(<PanelHarness client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Check task history before deciding whether a new attempt is safe/);
    expect(screen.getByRole('alert')).not.toHaveTextContent('internal recovery details');
  });

  it('displays tool failures using safe messages instead of raw server text', async () => {
    const { client } = createClient();
    vi.mocked(executeTool).mockResolvedValueOnce({
      result: {
        success: false,
        error: {
          code: 'INVALID_TOOL_INPUT',
          message: 'Internal parser details with secret data',
          retryable: false,
        },
      },
      workflowStatus: 'Failed',
    });
    render(<PanelHarness client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Echo' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The input does not match this tool’s requirements.',
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('Internal parser details');
    expect(screen.getByRole('alert')).not.toHaveTextContent('secret data');
  });
});