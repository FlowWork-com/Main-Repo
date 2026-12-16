#!/usr/bin/env node
import process from 'node:process';
import { URL, pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const STAGING_PROJECT_REF = 'flfwtsxuvzyuotltfrbt';
const WORKSPACE_ID = '19847de2-de4e-4000-a30b-64a2b2c7d1ba';
const TASK_ID = '14b1cf31-8c14-4188-b4a9-96121ece6a3b';
const REQUESTER_USER_ID = '8e38f24d-1ad7-42bc-b31e-941389079424';
const APPROVER_USER_ID = 'a56d9b0f-9255-4124-8971-ad62be1bd1fd';
const FILE_ID = '765ff1d5-bfee-4535-83a7-764c505fe833';
const APPROVAL_REQUEST_ID = '49430d84-46aa-4b02-8556-5c7238706be4';
const TASK_TITLE = 'STAGING E2E: synthetic invoice extraction acceptance';
const TOOL_ID = 'invoice-document-extract';
const TOOL_VERSION = '1.0.0';

// Stable identities make workflow reruns idempotent at execute-tool. Never generate
// a new execution/request identity to retry an ambiguous call to the external provider.
const EXECUTION_ID = 'b017ed4e-31e5-4bc9-bd1b-347a8f826ba0';
const EXECUTION_REQUEST_ID = 'staging-invoice-extraction-acceptance-2026-12-14';
const EDGE_REQUEST_ID = 'e35fa7c1-5c29-4d62-a212-4495acb8975a';

const FORBIDDEN_PROJECT_REFS = new Set([
  'nhvmeahmwywhaxtnuehr',
  'tlhznghnfdwpilhfjyyu',
]);

const EXPECTED_FIELDS = {
  invoiceNumber: 'SYNTH-INV-0001',
  invoiceDate: '2026-11-01',
  vendor: 'Synthetic Supply Co',
  description: 'Office stationery',
  currency: 'INR',
  subtotal: 1000,
  taxAmount: 180,
  totalAmount: 1180,
};

const CRITICAL_FIELDS = [
  'invoiceNumber',
  'invoiceDate',
  'vendor',
  'currency',
  'totalAmount',
];

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('Required staging configuration is missing: ' + name);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function pass(message) {
  process.stdout.write('PASS ' + message + '\n');
}

function compareValue(actual, expected) {
  if (typeof expected === 'number') {
    return typeof actual === 'number' &&
      Number.isFinite(actual) &&
      Math.abs(actual - expected) <= 0.01;
  }
  return typeof actual === 'string' && actual.trim() === expected;
}

export function evaluateSyntheticInvoice(output) {
  if (!isRecord(output) || !isRecord(output.fields)) {
    return {
      accepted: false,
      matchedFields: 0,
      criticalMatched: 0,
      failedFields: Object.keys(EXPECTED_FIELDS),
      reason: 'The extraction output did not contain the expected fields object.',
    };
  }

  const matched = Object.entries(EXPECTED_FIELDS)
    .filter(([key, expected]) => {
      const field = output.fields[key];
      return isRecord(field) && compareValue(field.value, expected);
    })
    .map(([key]) => key);

  const failedFields = Object.keys(EXPECTED_FIELDS).filter((key) => !matched.includes(key));
  const criticalMatched = CRITICAL_FIELDS.filter((key) => matched.includes(key)).length;
  const accepted =
    output.reviewRequired === true &&
    criticalMatched === CRITICAL_FIELDS.length &&
    matched.length >= 7;

  return {
    accepted,
    matchedFields: matched.length,
    criticalMatched,
    failedFields,
    reason: accepted
      ? 'Synthetic fixture thresholds passed; human review is still required.'
      : 'The extraction did not meet the synthetic fixture acceptance thresholds.',
  };
}

export function provesPinnedSecondMemberApproval(events) {
  if (!Array.isArray(events) || events.length < 6) return false;

  const requestedEvent = events[3];
  const approvedEvent = events[4];
  const runningEvent = events[5];

  return requestedEvent?.sequence === 4 &&
    requestedEvent.event_type === 'approval.requested' &&
    requestedEvent.payload?.requestId === APPROVAL_REQUEST_ID &&
    approvedEvent?.sequence === 5 &&
    approvedEvent.event_type === 'approval.recorded' &&
    approvedEvent.actor_id === APPROVER_USER_ID &&
    approvedEvent.payload?.result?.requestId === APPROVAL_REQUEST_ID &&
    approvedEvent.payload?.result?.decision === 'approved' &&
    approvedEvent.payload?.result?.approverId === APPROVER_USER_ID &&
    runningEvent?.sequence === 6 &&
    runningEvent.event_type === 'status.changed' &&
    runningEvent.actor_id === APPROVER_USER_ID &&
    runningEvent.status_after === 'Running' &&
    runningEvent.payload?.from === 'Waiting for approval' &&
    runningEvent.payload?.to === 'Running';
}

async function main() {
  const rawUrl = requiredEnv('STAGING_SUPABASE_URL');
  const projectRef = requiredEnv('STAGING_SUPABASE_PROJECT_REF');
  const anonKey = requiredEnv('STAGING_SUPABASE_ANON_KEY');
  const requesterEmail = requiredEnv('STAGING_TEST_USER_EMAIL');
  const requesterPassword = requiredEnv('STAGING_TEST_USER_PASSWORD');

  assert(projectRef === STAGING_PROJECT_REF,
    'Refusing to execute outside the confirmed FlowWork Staging project.');
  assert(!FORBIDDEN_PROJECT_REFS.has(projectRef),
    'Production and the separate Invoice DB are forbidden targets.');

  const parsedUrl = new URL(rawUrl);
  assert(
    parsedUrl.protocol === 'https:' &&
      parsedUrl.hostname === projectRef + '.supabase.co' &&
      parsedUrl.pathname === '/' &&
      !parsedUrl.search &&
      !parsedUrl.hash,
    'Staging URL does not match the pinned project reference.',
  );

  const client = createClient(parsedUrl.origin, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });

  try {
    const signIn = await client.auth.signInWithPassword({
      email: requesterEmail,
      password: requesterPassword,
    });
    if (signIn.error) {
      const code = typeof signIn.error.code === 'string' ? signIn.error.code : 'unknown';
      throw new Error('Staging task-owner sign-in failed (' + code + '). Check the existing STAGING_TEST_USER secrets.');
    }

    const accessToken = signIn.data?.session?.access_token;
    assert(
      signIn.data?.user?.id === REQUESTER_USER_ID &&
        typeof accessToken === 'string',
      'Authenticated identity is not the pinned task owner.',
    );
    const verified = await client.auth.getUser();
    assert(!verified.error && verified.data?.user?.id === REQUESTER_USER_ID,
      'Active session identity could not be verified as the pinned task owner.');
    pass('authenticated as the pinned task owner');

    const [
      membershipResult,
      taskResult,
      fileResult,
      approvalResult,
      historyResult,
      executionsResult,
    ] = await Promise.all([
      client.from('workspace_members')
        .select('workspace_id, user_id')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('user_id', REQUESTER_USER_ID)
        .maybeSingle(),
      client.from('tasks')
        .select('id, workspace_id, owner_id, title, status, attempt')
        .eq('id', TASK_ID)
        .maybeSingle(),
      client.from('task_files')
        .select('id, file_name, content_type, uploaded_by')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID)
        .eq('id', FILE_ID)
        .maybeSingle(),
      client.from('task_approvals')
        .select('request_id, requested_by, decision, approver_id')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID)
        .eq('request_id', APPROVAL_REQUEST_ID)
        .maybeSingle(),
      client.from('task_events')
        .select('sequence, event_type, actor_id, status_after, payload')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID)
        .order('sequence', { ascending: true }),
      client.from('task_tool_executions')
        .select('execution_id, request_id, tool_id, tool_version, input, output, error, requested_by, status')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID),
    ]);

    assert(!membershipResult.error &&
      membershipResult.data?.workspace_id === WORKSPACE_ID &&
      membershipResult.data?.user_id === REQUESTER_USER_ID,
    'Pinned task owner is not a member of the pinned Staging workspace.');

    const task = taskResult.data;
    assert(!taskResult.error && task &&
      task.id === TASK_ID &&
      task.workspace_id === WORKSPACE_ID &&
      task.owner_id === REQUESTER_USER_ID &&
      task.title === TASK_TITLE &&
      (task.status === 'Running' || task.status === 'Verifying') &&
      task.attempt === 1,
    'Task identity, status, or attempt differs from the approved synthetic fixture.');

    const file = fileResult.data;
    assert(!fileResult.error && file &&
      file.id === FILE_ID &&
      file.file_name === 'synthetic-invoice.pdf' &&
      file.content_type === 'application/pdf' &&
      file.uploaded_by === REQUESTER_USER_ID,
    'The pinned private synthetic PDF is missing or does not belong to the task owner.');

    const approval = approvalResult.data;
    assert(!approvalResult.error && approval &&
      approval.request_id === APPROVAL_REQUEST_ID &&
      approval.requested_by === REQUESTER_USER_ID &&
      approval.decision === 'approved' &&
      approval.approver_id === APPROVER_USER_ID &&
      APPROVER_USER_ID !== REQUESTER_USER_ID,
    'The required independent second-member approval is not persisted.');

    const events = historyResult.data ?? [];
    assert(!historyResult.error && provesPinnedSecondMemberApproval(events),
      'The persisted event history does not prove the pinned second-member approval.');

    const executions = executionsResult.data ?? [];
    assert(!executionsResult.error, 'Could not safely inspect existing task execution identities.');
    assert(executions.length <= 1,
      'A different execution already exists for this task; refusing to make another provider call.');

    let storedExecution = null;
    if (executions.length === 1) {
      const existing = executions[0];
      assert(
        existing.execution_id === EXECUTION_ID &&
          existing.request_id === EXECUTION_REQUEST_ID &&
          existing.tool_id === TOOL_ID &&
          existing.tool_version === TOOL_VERSION &&
          existing.requested_by === REQUESTER_USER_ID &&
          isRecord(existing.input) &&
          existing.input.fileId === FILE_ID,
        'A different execution identity or input already exists; refusing to dispatch.',
      );
      assert(existing.status === 'succeeded' && task.status === 'Verifying',
        'A prior execution exists but is not safely complete; refusing to issue another provider request.');
      assert(isRecord(existing.output),
        'The pinned successful execution has no readable saved output; refusing to issue another provider request.');
      storedExecution = existing;
      pass('found the completed pinned execution; reusing its saved result without another provider request');
    } else {
      assert(task.status === 'Running',
        'A new extraction can start only from the approved Running state.');
      pass('no previous tool execution exists for this task');
    }

    pass('task, independent approval, private PDF, and execution identity verified');

    let response;
    if (storedExecution) {
      response = {
        result: { success: true, output: storedExecution.output },
        workflowStatus: task.status,
      };
    } else {
      const invocation = await client.functions.invoke('execute-tool', {
        body: {
          taskId: TASK_ID,
          executionId: EXECUTION_ID,
          requestId: EXECUTION_REQUEST_ID,
          toolId: TOOL_ID,
          toolVersion: TOOL_VERSION,
          input: { fileId: FILE_ID },
        },
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'x-flowwork-request-id': EDGE_REQUEST_ID,
        },
      });

      if (invocation.error) {
        throw new Error(
          'execute-tool did not return a verifiable response (' +
            (invocation.error.name ?? 'FunctionError') +
            '). Treat the outcome as ambiguous; inspect saved execution history and provider metrics before any further action. This workflow uses fixed idempotency IDs.',
        );
      }

      response = invocation.data;
    }
    assert(isRecord(response) && isRecord(response.result) &&
      typeof response.result.success === 'boolean' &&
      typeof response.workflowStatus === 'string',
    'execute-tool returned an invalid response; inspect saved execution history before retrying.');

    if (!response.result.success) {
      const code = isRecord(response.result.error) && typeof response.result.error.code === 'string'
        ? response.result.error.code
        : 'unknown';
      const message = isRecord(response.result.error) && typeof response.result.error.message === 'string'
        ? response.result.error.message.slice(0, 200)
        : 'No safe error message was returned.';
      process.stdout.write('EXECUTION RESULT: failed (' + code + ')\n');
      process.stdout.write('Workflow status: ' + response.workflowStatus + '\n');
      throw new Error(message);
    }

    const report = response.result.output;
    const evaluation = evaluateSyntheticInvoice(report);
    process.stdout.write('Provider tool execution: succeeded\n');
    process.stdout.write('Workflow status: ' + response.workflowStatus + '\n');
    process.stdout.write('Synthetic field matches: ' + evaluation.matchedFields + '/8\n');
    process.stdout.write('Critical field matches: ' + evaluation.criticalMatched + '/5\n');
    process.stdout.write('Fields needing comparison: ' +
      (evaluation.failedFields.length ? evaluation.failedFields.join(', ') : 'none') + '\n');
    process.stdout.write('reviewRequired: ' + String(isRecord(report) && report.reviewRequired === true) + '\n');

    assert(response.workflowStatus === 'Verifying',
      'Extraction returned successfully, but the workflow did not reach Verifying. Check saved execution history.');
    assert(isRecord(report) && report.fileId === FILE_ID,
      'Successful response did not reference the pinned synthetic PDF.');
    assert(evaluation.accepted, evaluation.reason);

    const [savedTask, savedExecution] = await Promise.all([
      client.from('tasks')
        .select('status')
        .eq('id', TASK_ID)
        .eq('workspace_id', WORKSPACE_ID)
        .maybeSingle(),
      client.from('task_tool_executions')
        .select('execution_id, request_id, status')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID)
        .eq('execution_id', EXECUTION_ID)
        .maybeSingle(),
    ]);

    assert(!savedTask.error && savedTask.data?.status === 'Verifying',
      'Saved task status could not be verified as Verifying.');
    assert(!savedExecution.error &&
      savedExecution.data?.execution_id === EXECUTION_ID &&
      savedExecution.data?.request_id === EXECUTION_REQUEST_ID &&
      savedExecution.data?.status === 'succeeded',
    'Saved execution result could not be verified as succeeded.');

    pass('saved execution and Verifying workflow state verified');
    process.stdout.write('The result still requires independent human review. No invoice record was written and no downstream action was started.\n');
    process.stdout.write('The workflow uses a fixed execution identity; rerunning it will not create a second provider request.\n');
  } finally {
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown staging invoice execution failure.';
    process.stderr.write('FAIL ' + message + '\n');
    process.exitCode = 1;
  }
}
