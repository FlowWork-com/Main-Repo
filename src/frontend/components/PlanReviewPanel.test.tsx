import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { PlanClarification } from '../../planning/planning';
import { PlanReviewPanel } from './PlanReviewPanel';

afterEach(cleanup);

const taskId = '43000000-0000-4000-8000-000000000001';

function savedPlan(
  decision: 'proposed' | 'accepted' | 'rejected' = 'proposed',
  includeClarifications = false,
  sequentialClarifications = false,
  conditionalAmount = false,
) {
  const clarifications: PlanClarification[] = includeClarifications ? [
    { id: 'finnlp-1', term: 'GST rate', question: 'What GST rate is established by the source evidence?', decision: 'pending', answer: null, applied: false, appliedAt: null },
    { id: 'finnlp-2', term: sequentialClarifications ? 'Grand Total adjustment' : 'Tax treatment', question: sequentialClarifications ? 'After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.' : 'Does source evidence establish an exemption or reverse-charge treatment?', ...(sequentialClarifications ? { dependsOn: 'finnlp-1' } : {}), ...(conditionalAmount ? { dependsOnAmount: { currency: 'INR', amount: 42700 } } : {}), decision: 'pending', answer: null, applied: false, appliedAt: null },
  ] : [];
  return {
    id: '53000000-0000-4000-8000-000000000001',
    version: 1,
    decision,
    plan: {
      id: '53000000-0000-4000-8000-000000000001',
      taskId,
      goal: 'Uppercase hello.',
      summary: 'Convert the supplied text to uppercase.',
      steps: [{
        id: 'step_1',
        title: 'Transform text',
        description: 'Apply the text transform tool.',
        toolId: 'text-transform',
        toolVersion: '1.0.0',
        input: { operation: 'uppercase', text: 'hello' },
        dependencies: [],
        expectedOutcome: 'Uppercase output.',
        verificationCriteria: 'The result is uppercase.',
      }],
      dependencies: [],
      createdAt: '2026-10-13T10:00:00.000Z',
      version: 1,
      validationStatus: 'valid',
      limitations: [],
      clarifications,
    },
  };
}

function createClient(
  initialDecision: 'proposed' | 'accepted' | 'rejected' = 'proposed',
  includeClarifications = false,
  sequentialClarifications = false,
  conditionalAmount = false,
) {
  let record: ReturnType<typeof savedPlan> | null = savedPlan(
    initialDecision, includeClarifications, sequentialClarifications, conditionalAmount,
  );
  const runId = '54000000-0000-4000-8000-000000000001';
  let hasRun = false;
  const from = vi.fn((table: string) => {
    const query = {
      select: vi.fn(() => query),
      eq: vi.fn(() => query),
      order: vi.fn(() => table === 'workflow_plan_step_runs'
        ? Promise.resolve({
          data: hasRun ? [{ step_id: 'step_1', status: 'pending' }] : [],
          error: null,
        })
        : query),
      limit: vi.fn(() => query),
      maybeSingle: vi.fn(async () => {
        if (table === 'workflow_plans') return { data: record, error: null };
        if (table === 'workflow_plan_runs' && hasRun) {
          return { data: { id: runId, workspace_id: '42000000-0000-4000-8000-000000000001', status: 'running', pause_reason: null, started_at: '2026-12-16T14:00:00.000Z', completed_at: null }, error: null };
        }
        return { data: null, error: null };
      }),
    };
    return query;
  });
  const invoke = vi.fn(async () => ({ data: null, error: null }));
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'decide_workflow_plan' && record) {
      record = { ...record, decision: args.p_decision as 'accepted' | 'rejected' };
    }
    if (name === 'decide_workflow_plan_clarification' && record) {
      const id = String(args.p_clarification_id);
      const decision = args.p_decision as 'answered' | 'ignored';
      record = {
        ...record,
        plan: {
          ...record.plan,
          clarifications: record.plan.clarifications.map((item) => item.id === id
            ? { ...item, decision, answer: typeof args.p_answer === 'string' ? args.p_answer : null, applied: false, appliedAt: null }
            : item),
        },
      };
    }
    if (name === 'apply_workflow_plan_clarifications' && record) {
      const currentClarifications = record.plan.clarifications;
      record = {
        ...record,
        plan: {
          ...record.plan,
          clarifications: currentClarifications.map((item) => {
            const prerequisite = item.dependsOn
              ? currentClarifications.find((candidate) => candidate.id === item.dependsOn)
              : undefined;
            const answerMentionsBothSourceTypes = Boolean(prerequisite?.answer &&
              /\b(?:selectable(?:[- ]+(?:pdf[- ]+)?text|[- ]+text layer)|pdf[- ]+text(?:[- ]+layer)?|text[- ]+(?:verified|verification|extraction|extracted|layer))\b/i.test(prerequisite.answer) &&
              /\b(?:rendered[- ]+(?:page|invoice)(?:[- ]+image)?|visual(?:[- ]+(?:model|observation))?|page image|image[- ]+model|vision[- ]+model)\b/i.test(prerequisite.answer));
            const conditionMatches = !item.dependsOnAmount ||
              Boolean(
                prerequisite?.answer &&
                !answerMentionsBothSourceTypes &&
                (item.dependsOnAmount.currency !== 'INR' ||
                  prerequisite.answer.includes('INR') || prerequisite.answer.includes('₹')) &&
                prerequisite.answer.replace(/,/g, '').includes(String(item.dependsOnAmount.amount)),
              );
            const skipped = prerequisite?.decision === 'ignored' ||
              (prerequisite?.decision === 'answered' && !conditionMatches);
            return {
              ...item,
              ...(skipped ? { decision: 'ignored' as const, answer: null } : {}),
              applied: true,
              appliedAt: '2026-12-30T19:00:00.000Z',
            };
          }),
        },
      };
    }
    if (name === 'start_workflow_plan_run') {
      hasRun = true;
      return { data: { id: runId, status: 'running' }, error: null };
    }
    return { data: null, error: null };
  });
  return {
    client: { from, functions: { invoke }, rpc } as unknown as SupabaseClient,
    invoke,
    rpc,
    runId,
  };
}

describe('PlanReviewPanel', () => {
  it('loads and retains the saved decision after the panel is remounted without executing tools', async () => {
    const { client, invoke, rpc } = createClient();
    const view = render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    expect(await screen.findByText('Convert the supplied text to uppercase.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Accept plan' }));
    expect(await screen.findByText('Plan v1: accepted')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith('decide_workflow_plan', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
      p_decision: 'accepted',
    });
    expect(invoke).not.toHaveBeenCalled();

    view.unmount();
    render(<PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />);
    expect(await screen.findByText('Plan v1: accepted')).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('renders persisted FinNLP questions and saves answers, ignores, and applied decisions', async () => {
    const { client, rpc } = createClient('proposed', true);
    const view = render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    expect(await screen.findByText('What GST rate is established by the source evidence?')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Answer for GST rate'), {
      target: { value: 'The purchase order states an 18% GST rate.' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save answer' })[0]);
    expect(await screen.findByText('Answer saved')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Ignore' })[1]);
    expect(await screen.findByText('Ignored — remains unresolved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply decisions' }));
    expect(await screen.findByText('Clarification decisions have been saved to this plan. Ignored items remain unresolved.')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith('decide_workflow_plan_clarification', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
      p_clarification_id: 'finnlp-1',
      p_decision: 'answered',
      p_answer: 'The purchase order states an 18% GST rate.',
    });
    expect(rpc).toHaveBeenCalledWith('decide_workflow_plan_clarification', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
      p_clarification_id: 'finnlp-2',
      p_decision: 'ignored',
      p_answer: null,
    });
    expect(rpc).toHaveBeenCalledWith('apply_workflow_plan_clarifications', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
    });
    expect(screen.getByText(/Ignored — remains unresolved/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply decisions' })).not.toBeInTheDocument();

    view.unmount();
    render(<PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />);
    expect(await screen.findByText('Clarification decisions have been saved to this plan. Ignored items remain unresolved.')).toBeInTheDocument();
    expect(screen.getByText('The purchase order states an 18% GST rate.')).toBeInTheDocument();
  });

  it('keeps dependent FinNLP follow-up hidden until the prerequisite is answered', async () => {
    const { client } = createClient('proposed', true, true);
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    expect(await screen.findByText('What GST rate is established by the source evidence?')).toBeInTheDocument();
    expect(screen.queryByText('After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.')).not.toBeInTheDocument();
    expect(screen.getByText('Follow-up available after its prerequisite is answered.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Answer for GST rate'), {
      target: { value: 'The original invoice confirms the printed Grand Total is INR 47,200.' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save answer' })[0]);

    expect(await screen.findByText('After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.')).toBeInTheDocument();
    expect(screen.queryByText('Follow-up available after its prerequisite is answered.')).not.toBeInTheDocument();
  });

  it('activates the adjustment follow-up only when the answer confirms INR 42,700', async () => {
    const { client } = createClient('proposed', true, true, true);
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    fireEvent.change(await screen.findByLabelText('Answer for GST rate'), {
      target: { value: 'The original invoice confirms the printed Grand Total is INR 42,700.' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save answer' })[0]);

    expect(await screen.findByText(
      'After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.',
    )).toBeInTheDocument();
  });

  it('does not activate the adjustment follow-up when the answer confirms INR 47,200', async () => {
    const { client } = createClient('proposed', true, true, true);
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    fireEvent.change(await screen.findByLabelText('Answer for GST rate'), {
      target: { value: 'The original invoice confirms the printed Grand Total is INR 47,200.' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save answer' })[0]);

    expect(await screen.findByText(
      'Follow-up not activated because the answer did not unambiguously confirm INR 42,700. The source conflict remains unresolved.',
    )).toBeInTheDocument();
    expect(screen.queryByText(
      'After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.',
    )).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply decisions' }));
    expect(await screen.findByText('Clarification decisions have been saved to this plan. Ignored items remain unresolved.')).toBeInTheDocument();
  });

  it('does not activate the adjustment follow-up when the answer repeats both competing source readings', async () => {
    const { client } = createClient('proposed', true, true, true);
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    fireEvent.change(await screen.findByLabelText('Answer for GST rate'), {
      target: {
        value: 'Selectable PDF text reports Grand Total INR 42,700, while the rendered page shows INR 47,200.',
      },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save answer' })[0]);

    expect(await screen.findByText(
      'Follow-up not activated because the answer did not unambiguously confirm INR 42,700. The source conflict remains unresolved.',
    )).toBeInTheDocument();
    expect(screen.queryByText(
      'After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.',
    )).not.toBeInTheDocument();
  });

  it('skips a dependent FinNLP follow-up when its prerequisite is ignored', async () => {
    const { client } = createClient('proposed', true, true);
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );

    expect(await screen.findByText('What GST rate is established by the source evidence?')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Ignore' })[0]);

    expect(await screen.findByText('Ignored — remains unresolved')).toBeInTheDocument();
    expect(screen.queryByText('After confirming the printed Grand Total, confirm whether a discount or adjustment explains the lower amount.')).not.toBeInTheDocument();
    expect(screen.getByText('Follow-up skipped because its prerequisite was ignored. The original issue remains unresolved.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply decisions' }));
    expect(await screen.findByText('Clarification decisions have been saved to this plan. Ignored items remain unresolved.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply decisions' })).not.toBeInTheDocument();
  });

  it('starts a durable run and dispatches the bounded worker after one explicit start action', async () => {
    const { client, rpc, invoke, runId } = createClient('accepted');
    render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Running" taskTitle="Task" />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Start supervised execution' }));
    expect(await screen.findByText('Run status: running')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith('start_workflow_plan_run', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
    });

    expect(invoke).toHaveBeenCalledWith('advance-plan-run', {
      body: { planRunId: runId },
    });
    expect(screen.getByText((_, element) => element?.tagName === 'LI' && element.textContent?.includes('pending') === true)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Execute step' })).not.toBeInTheDocument();
  });

  it('persists and reloads a rejected decision', async () => {
    const { client, rpc } = createClient();
    const view = render(
      <PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Reject plan' }));
    expect(await screen.findByText('Plan v1: rejected')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith('decide_workflow_plan', {
      p_plan_id: '53000000-0000-4000-8000-000000000001',
      p_decision: 'rejected',
    });
    view.unmount();
    render(<PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />);
    expect(await screen.findByText('Plan v1: rejected')).toBeInTheDocument();
  });

  it('sends only the task ID and goal and shows an honest configuration error', async () => {
    const { client, invoke } = createClient();
    invoke.mockResolvedValue({
      data: null,
      error: {
        context: new Response(JSON.stringify({ error: { code: 'PLANNER_NOT_CONFIGURED' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      },
    } as never);
    render(<PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />);
    fireEvent.change(await screen.findByLabelText('Goal'), { target: { value: 'Uppercase hello.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request plan' }));

    expect(await screen.findByText('Plan generation is not configured for this workspace.')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith('plan-workflow', {
      body: { taskId, goal: 'Uppercase hello.' },
    });
  });

  it('rejects an invalid function response without rendering model data as trusted', async () => {
    const { client, invoke } = createClient();
    invoke.mockResolvedValue({ data: { plan: { summary: '<script>unsafe</script>' } }, error: null } as never);
    render(<PlanReviewPanel client={client} canAccessWorkspace taskId={taskId} taskStatus="Planning" taskTitle="Task" />);
    fireEvent.change(await screen.findByLabelText('Goal'), { target: { value: 'Uppercase hello.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request plan' }));

    expect(await screen.findByText('The planning service returned a plan that could not be validated.')).toBeInTheDocument();
    expect(screen.queryByText('<script>unsafe</script>')).not.toBeInTheDocument();
  });
});