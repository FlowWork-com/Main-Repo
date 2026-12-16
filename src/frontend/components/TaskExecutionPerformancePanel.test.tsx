import { render, screen } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { TaskExecutionPerformancePanel } from './TaskExecutionPerformancePanel';

const workspaceId = '42000000-0000-4000-8000-000000000001';
const taskId = '43000000-0000-4000-8000-000000000001';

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
  input_tokens: 120,
  output_tokens: 20,
  total_tokens: 140,
  occurred_at: '2026-12-16T14:00:00.000Z',
};

describe('TaskExecutionPerformancePanel', () => {
  it('shows the separate browser, preparation, provider and tool timings', async () => {
    const { client, from, query } = createClient([metric]);
    render(<TaskExecutionPerformancePanel client={client} taskId={taskId} workspaceId={workspaceId}
      refreshKey={1} requestRoundTripMs={9_420} />);
    expect(await screen.findByRole('heading', { name: 'Performance breakdown' })).toBeInTheDocument();
    expect(screen.getByText('9.42 s')).toBeInTheDocument();
    expect(screen.getByText('350 ms')).toBeInTheDocument();
    expect(screen.getByText('8.00 s')).toBeInTheDocument();
    expect(screen.getByText('8.65 s')).toBeInTheDocument();
    expect(screen.getByText('140')).toBeInTheDocument();
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
    expect(from).toHaveBeenCalledWith('provider_call_metrics');
    expect(query.eq).toHaveBeenCalledWith('workspace_id', workspaceId);
    expect(query.eq).toHaveBeenCalledWith('task_id', taskId);
    expect(query.eq).toHaveBeenCalledWith('stage', 'invoice_extraction');
    expect(query.limit).toHaveBeenCalledWith(5);
  });

  it('shows an empty state before the first invoice timing record exists', async () => {
    const { client } = createClient([]);
    render(<TaskExecutionPerformancePanel client={client} taskId={taskId} workspaceId={workspaceId}
      refreshKey={0} requestRoundTripMs={null} />);
    expect(await screen.findByText(/No invoice timing records yet/)).toBeInTheDocument();
  });

  it('does not expose raw database errors', async () => {
    const { client } = createClient([], true);
    render(<TaskExecutionPerformancePanel client={client} taskId={taskId} workspaceId={workspaceId}
      refreshKey={0} requestRoundTripMs={null} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Performance metrics could not be loaded/);
    expect(screen.getByRole('alert')).not.toHaveTextContent('private database error');
  });
});
