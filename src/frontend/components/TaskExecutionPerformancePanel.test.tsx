import { render, screen } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { TaskExecutionPerformancePanel } from './TaskExecutionPerformancePanel';

const workspaceId = '42000000-0000-4000-8000-000000000001';
const taskId = '43000000-0000-4000-8000-000000000001';
const planRunId = '54000000-0000-4000-8000-000000000001';

function createClient(rows: readonly Record<string, unknown>[] = [], shouldFail = false) {
  const query = { select: vi.fn(), eq: vi.fn(), order: vi.fn(), limit: vi.fn() };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.order.mockReturnValue(query);
  query.limit.mockResolvedValue({
    data: shouldFail ? null : rows,
    error: shouldFail ? { message: 'private database error' } : null,
  });
  const from = vi.fn(() => query);
  return { client: { from } as unknown as SupabaseClient, from, query };
}

const metric = {
  id: 'metric-1',
  stage: 'invoice_extraction',
  provider_id: 'api.groq.com',
  model_id: 'qwen-vision-model',
  outcome: 'succeeded',
  duration_ms: 8_000,
  preparation_duration_ms: 350,
  tool_execution_duration_ms: 8_650,
  total_tokens: 140,
  occurred_at: '2026-12-16T14:00:08.000Z',
};

const props = {
  taskId,
  workspaceId,
  planRunId,
  startedAt: '2026-12-16T14:00:00.000Z',
  completedAt: '2026-12-16T14:00:10.000Z',
  runStatus: 'succeeded' as const,
};

describe('TaskExecutionPerformancePanel', () => {
  it('shows durable end-to-end Run Work time and correlated provider stage timings', async () => {
    const { client, from, query } = createClient([metric]);
    render(<TaskExecutionPerformancePanel client={client} {...props} />);
    expect(await screen.findByRole('heading', { name: 'Performance breakdown' })).toBeInTheDocument();
    expect(screen.getByText('10.00 s')).toBeInTheDocument();
    expect(screen.getByText('350 ms')).toBeInTheDocument();
    expect(screen.getByText('8.00 s')).toBeInTheDocument();
    expect(screen.getByText('8.65 s')).toBeInTheDocument();
    expect(screen.getByText('invoice extraction')).toBeInTheDocument();
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
    expect(from).toHaveBeenCalledWith('provider_call_metrics');
    expect(query.eq).toHaveBeenCalledWith('workspace_id', workspaceId);
    expect(query.eq).toHaveBeenCalledWith('task_id', taskId);
    expect(query.eq).toHaveBeenCalledWith('run_id', planRunId);
  });

  it('shows an empty state when the plan run has no provider timing record yet', async () => {
    const { client } = createClient([]);
    render(<TaskExecutionPerformancePanel client={client} {...props} />);
    expect(await screen.findByText(/No provider timing records have been saved/)).toBeInTheDocument();
  });

  it('does not expose raw database errors', async () => {
    const { client } = createClient([], true);
    render(<TaskExecutionPerformancePanel client={client} {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Provider timing details could not be loaded/);
    expect(screen.getByRole('alert')).not.toHaveTextContent('private database error');
  });
});
