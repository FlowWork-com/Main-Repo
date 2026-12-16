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
  readonly refreshKey: number;
  readonly requestRoundTripMs: number | null;
}

export function TaskExecutionPerformancePanel({
  client, taskId, workspaceId, refreshKey, requestRoundTripMs,
}: TaskExecutionPerformancePanelProps) {
  const [rows, setRows] = useState<ProviderMetricRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError('');
      try {
        const result = await client
          .from('provider_call_metrics')
          .select('id, stage, provider_id, model_id, outcome, duration_ms, preparation_duration_ms, tool_execution_duration_ms, input_tokens, output_tokens, total_tokens, occurred_at')
          .eq('workspace_id', workspaceId)
          .eq('task_id', taskId)
          .eq('stage', 'invoice_extraction')
          .order('occurred_at', { ascending: false })
          .limit(5);
        if (result.error) throw new Error('metrics unavailable');
        if (active) setRows((result.data ?? []) as ProviderMetricRow[]);
      } catch {
        if (active) {
          setRows([]);
          setError('Performance metrics could not be loaded. Refresh after the database update is applied.');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [client, refreshKey, taskId, workspaceId]);

  return (
    <section className="task-performance" aria-labelledby="task-performance-title">
      <header className="task-performance__heading">
        <div>
          <p className="eyebrow">Invoice processing</p>
          <h3 id="task-performance-title">Performance breakdown</h3>
        </div>
      </header>
      <p className="task-performance__intro">
        Target: under 10 seconds for a short invoice. These timings show where the time is spent;
        they do not imply a speed improvement until measured on real runs.
      </p>
      <div className="task-performance__summary" aria-label="Latest request timing">
        <article className="task-performance__stat">
          <span>Browser round trip</span>
          <strong>{requestRoundTripMs === null ? '—' : formatDuration(requestRoundTripMs)}</strong>
          <small>Run button request to server response; current browser session only.</small>
        </article>
      </div>
      {loading ? (
        <p className="task-performance__empty" role="status">Loading invoice timing records…</p>
      ) : error ? (
        <p className="task-performance__error" role="alert">{error}</p>
      ) : rows.length === 0 ? (
        <p className="task-performance__empty">
          No invoice timing records yet. Run an invoice extraction to collect the first breakdown.
        </p>
      ) : (
        <>
          <div className="task-performance__table-wrap">
            <table className="task-performance__table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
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
                    <td>{new Date(row.occurred_at).toLocaleString()}</td>
                    <td>{row.provider_id}{row.model_id ? ` / ${row.model_id}` : ''}</td>
                    <td>{row.preparation_duration_ms === null ? 'Not captured' : formatDuration(row.preparation_duration_ms)}</td>
                    <td>{formatDuration(row.duration_ms)}</td>
                    <td>{row.tool_execution_duration_ms === null ? 'Not captured' : formatDuration(row.tool_execution_duration_ms)}</td>
                    <td>{row.total_tokens === null ? 'Not reported' : row.total_tokens.toLocaleString()}</td>
                    <td className={`task-performance__outcome task-performance__outcome--${row.outcome}`}>
                      {row.outcome === 'succeeded' ? 'Succeeded' : 'Failed'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="task-performance__note">
            PDF/image prep includes local PDF rendering and image encoding. Provider response is the
            external model request. Tool execution total includes file loading, preparation, provider
            processing and result normalization; it excludes later workflow persistence and refresh.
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
