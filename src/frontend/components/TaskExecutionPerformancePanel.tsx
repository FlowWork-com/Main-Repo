import { useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

interface ProviderMetricRow {
  readonly id: string;
  readonly stage: string;
  readonly provider_id: string;
  readonly model_id: string | null;
  readonly outcome: 'succeeded' | 'failed';
  readonly duration_ms: number;
  readonly preparation_duration_ms: number | null;
  readonly tool_execution_duration_ms: number | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly total_tokens: number | null;
  readonly occurred_at: string;
}

interface TaskExecutionPerformancePanelProps {
  readonly client: SupabaseClient;
  readonly taskId: string;
  readonly workspaceId: string;
  readonly planRunId: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly runStatus: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
}

export function TaskExecutionPerformancePanel({
  client, taskId, workspaceId, planRunId, startedAt, completedAt, runStatus,
}: TaskExecutionPerformancePanelProps) {
  const [rows, setRows] = useState<ProviderMetricRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [now, setNow] = useState(0);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const result = await client
          .from('provider_call_metrics')
          .select('id, stage, provider_id, model_id, outcome, duration_ms, preparation_duration_ms, tool_execution_duration_ms, total_tokens, occurred_at')
          .eq('workspace_id', workspaceId)
          .eq('task_id', taskId)
          .eq('run_id', planRunId)
          .order('occurred_at', { ascending: true })
          .limit(10);
        if (result.error) throw new Error('metrics unavailable');
        if (active) {
          setRows((result.data ?? []) as ProviderMetricRow[]);
          setError('');
        }
      } catch {
        if (active) setError('Provider timing details could not be loaded. Refresh the task to retry.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    if (runStatus !== 'running') return () => { active = false; };
    const timer = setInterval(() => { void load(); }, 2_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [client, planRunId, runStatus, taskId, workspaceId]);

  useEffect(() => {
    if (completedAt || (runStatus !== 'running' && runStatus !== 'paused')) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [completedAt, runStatus]);

  const startMs = Date.parse(startedAt);
  const finishMs = completedAt
    ? Date.parse(completedAt)
    : runStatus === 'running' || runStatus === 'paused' ? now : Number.NaN;
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(finishMs)
    ? Math.max(0, finishMs - startMs)
    : null;

  return (
    <section className="task-performance" aria-labelledby="task-performance-title">
      <header className="task-performance__heading">
        <div>
          <p className="eyebrow">Run Work · timing</p>
          <h3 id="task-performance-title">Performance breakdown</h3>
        </div>
      </header>
      <p className="task-performance__intro">
        Target: under 10 seconds for a short invoice. The end-to-end figure uses durable Run Work
        start and completion timestamps, not a single tool request.
      </p>
      <div className="task-performance__summary" aria-label="End-to-end workflow timing">
        <article className="task-performance__stat">
          <span>End-to-end Run Work</span>
          <strong>{elapsedMs === null ? 'Not available' : formatDuration(elapsedMs)}</strong>
          <small>{completedAt ? 'Server-recorded start to finish.' :
            runStatus === 'paused' ? 'Run is paused; elapsed wall-clock time includes the pause.' :
            'Elapsed wall-clock time; updates while the run is active.'}</small>
        </article>
      </div>
      {loading ? (
        <p className="task-performance__empty" role="status">Loading provider timing details…</p>
      ) : error ? (
        <p className="task-performance__error" role="alert">{error}</p>
      ) : rows.length === 0 ? (
        <p className="task-performance__empty">
          No provider timing records have been saved for this plan run yet.
        </p>
      ) : (
        <>
          <div className="task-performance__table-wrap">
            <table className="task-performance__table">
              <thead>
                <tr>
                  <th scope="col">Stage</th>
                  <th scope="col">Provider / model</th>
                  <th scope="col">PDF/image prep</th>
                  <th scope="col">Provider response</th>
                  <th scope="col">Tool execution total</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.stage.replaceAll('_', ' ')}</td>
                    <td>{row.provider_id}{row.model_id ? ` / ${row.model_id}` : ''}</td>
                    <td>{row.preparation_duration_ms === null ? '—' : formatDuration(row.preparation_duration_ms)}</td>
                    <td>{formatDuration(row.duration_ms)}</td>
                    <td>{row.tool_execution_duration_ms === null ? '—' : formatDuration(row.tool_execution_duration_ms)}</td>
                    <td>{row.total_tokens === null ? '—' : row.total_tokens.toLocaleString()}</td>
                    <td className={`task-performance__outcome task-performance__outcome--${row.outcome}`}>
                      {row.outcome === 'succeeded' ? 'Succeeded' : 'Failed'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="task-performance__note">
            Provider response is external model latency. PDF/image preparation covers local source
            rendering and encoding. Tool total includes file loading, preparation, provider processing
            and result normalization. The Run Work total also includes orchestration and saved workflow transitions.
          </p>
        </>
      )}
    </section>
  );
}

function formatDuration(milliseconds: number): string {
  return milliseconds >= 1_000
    ? `${(milliseconds / 1_000).toFixed(2)} s`
    : `${milliseconds} ms`;
}
