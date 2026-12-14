#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { URL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const STAGING_PROJECT_REF = 'flfwtsxuvzyuotltfrbt';
const WORKSPACE_ID = '19847de2-de4e-4000-a30b-64a2b2c7d1ba';
const TASK_ID = '14b1cf31-8c14-4188-b4a9-96121ece6a3b';
const REQUESTER_USER_ID = '8e38f24d-1ad7-42bc-b31e-941389079424';
const APPROVER_USER_ID = 'a56d9b0f-9255-4124-8971-ad62be1bd1fd';
const FILE_ID = '765ff1d5-bfee-4535-83a7-764c505fe833';
const APPROVAL_REQUEST_ID = '49430d84-46aa-4b02-8556-5c7238706be4';
const TASK_TITLE = 'STAGING E2E: synthetic invoice extraction acceptance';
const FORBIDDEN_PROJECT_REFS = new Set([
  'nhvmeahmwywhaxtnuehr',
  'tlhznghnfdwpilhfjyyu',
]);

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('Required staging configuration is missing: ' + name);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function pass(message) {
  process.stdout.write('PASS ' + message + '\n');
}

async function main() {
  const rawUrl = requiredEnv('STAGING_SUPABASE_URL');
  const projectRef = requiredEnv('STAGING_SUPABASE_PROJECT_REF');
  const anonKey = requiredEnv('STAGING_SUPABASE_ANON_KEY');
  const approverEmail = requiredEnv('STAGING_APPROVER_EMAIL');
  const approverPassword = requiredEnv('STAGING_APPROVER_PASSWORD');

  assert(projectRef === STAGING_PROJECT_REF, 'Refusing to approve outside the confirmed FlowWork Staging project.');
  assert(!FORBIDDEN_PROJECT_REFS.has(projectRef), 'Production and Invoice DB targets are forbidden.');
  const parsedUrl = new URL(rawUrl);
  assert(
    parsedUrl.protocol === 'https:' &&
      parsedUrl.hostname === projectRef + '.supabase.co' &&
      parsedUrl.pathname === '/' &&
      !parsedUrl.search &&
      !parsedUrl.hash,
    'Staging URL does not match the pinned staging project reference.',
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
      email: approverEmail,
      password: approverPassword,
    });
    if (signIn.error) {
      const authCode = typeof signIn.error.code === 'string' ? signIn.error.code : 'unknown';
      const authMessage = typeof signIn.error.message === 'string'
        ? signIn.error.message.slice(0, 240)
        : 'No error message was returned.';
      throw new Error(
        'Supabase rejected the staging approver sign-in (' + authCode + '): ' +
          authMessage +
          '. Check that both staging approver secrets belong to the designated account.',
      );
    }
    const signedInUserId = signIn.data?.user?.id;
    assert(
      typeof signIn.data?.session?.access_token === 'string' && typeof signedInUserId === 'string',
      'Supabase returned no authenticated user session for the staging approver.',
    );
    if (signedInUserId !== APPROVER_USER_ID) {
      throw new Error(
        'Supabase sign-in succeeded as user ' + signedInUserId +
          ', but the designated second staging workspace member is ' + APPROVER_USER_ID +
          '. Update STAGING_APPROVER_EMAIL to the designated member account.',
      );
    }
    const verified = await client.auth.getUser();
    if (verified.error) {
      throw new Error(
        'Supabase sign-in succeeded, but getUser verification failed (' +
          (typeof verified.error.code === 'string' ? verified.error.code : 'unknown') +
          '): ' +
          (typeof verified.error.message === 'string' ? verified.error.message.slice(0, 240) : 'Unknown auth error.'),
      );
    }
    if (verified.data?.user?.id !== APPROVER_USER_ID) {
      throw new Error(
        'The active Supabase session resolved to user ' +
          (verified.data?.user?.id ?? 'unknown') +
          ', not the designated second staging workspace member ' + APPROVER_USER_ID + '.',
      );
    }
    assert(APPROVER_USER_ID !== REQUESTER_USER_ID, 'Self-approval is forbidden.');
    pass('authenticated as the designated second workspace member');

    const membership = await client.from('workspace_members')
      .select('workspace_id, user_id, role')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('user_id', APPROVER_USER_ID)
      .maybeSingle();
    assert(!membership.error && membership.data?.workspace_id === WORKSPACE_ID &&
      membership.data?.user_id === APPROVER_USER_ID,
    'The designated approver is not a member of the pinned staging workspace.');

    const taskResult = await client.from('tasks')
      .select('id, workspace_id, owner_id, title, status, attempt')
      .eq('id', TASK_ID)
      .maybeSingle();
    const task = taskResult.data;
    assert(!taskResult.error && task && task.id === TASK_ID &&
      task.workspace_id === WORKSPACE_ID &&
      task.owner_id === REQUESTER_USER_ID &&
      task.title === TASK_TITLE &&
      task.status === 'Waiting for approval' &&
      task.attempt === 1,
    'The task is not the expected pending synthetic invoice task.');

    const fileResult = await client.from('task_files')
      .select('id, file_name, content_type')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('task_id', TASK_ID)
      .eq('id', FILE_ID)
      .maybeSingle();
    assert(!fileResult.error && fileResult.data?.id === FILE_ID &&
      fileResult.data.file_name === 'synthetic-invoice.pdf' &&
      fileResult.data.content_type === 'application/pdf',
    'The expected private synthetic PDF attachment is missing.');

    const approvalResult = await client.from('task_approvals')
      .select('request_id, requested_by, decision, approver_id')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('task_id', TASK_ID)
      .eq('request_id', APPROVAL_REQUEST_ID)
      .maybeSingle();
    assert(!approvalResult.error && approvalResult.data?.request_id === APPROVAL_REQUEST_ID &&
      approvalResult.data.requested_by === REQUESTER_USER_ID &&
      approvalResult.data.decision === null &&
      approvalResult.data.approver_id === null,
    'The designated approval is not pending or does not belong to the expected requester.');

    const historyResult = await client.from('task_events')
      .select('sequence, event_type, payload')
      .eq('workspace_id', WORKSPACE_ID)
      .eq('task_id', TASK_ID)
      .order('sequence', { ascending: true });
    const history = historyResult.data ?? [];
    assert(!historyResult.error && history.length === 4 &&
      history[3]?.sequence === 4 &&
      history[3]?.event_type === 'approval.requested' &&
      history[3]?.payload?.requestId === APPROVAL_REQUEST_ID,
    'Task history changed; refusing to approve a different or modified request.');
    pass('task, PDF, workspace membership, and pending request verified');

    const occurredAt = new Date().toISOString();
    const approvalEvent = {
      sequence: 5,
      eventType: 'approval.recorded',
      actorId: APPROVER_USER_ID,
      occurredAt,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'staging-synthetic-invoice-approval:' + TASK_ID + ':' + randomUUID(),
      statusAfter: 'Waiting for approval',
      attempt: 1,
      payload: {
        result: {
          requestId: APPROVAL_REQUEST_ID,
          decision: 'approved',
          approverId: APPROVER_USER_ID,
          decidedAt: occurredAt,
          reason: 'Approved by the distinct staging member for synthetic invoice acceptance.',
        },
      },
    };
    const transitionEvent = {
      sequence: 6,
      eventType: 'status.changed',
      actorId: APPROVER_USER_ID,
      occurredAt: new Date(Date.now() + 1).toISOString(),
      idempotencyKey: randomUUID(),
      requestFingerprint: 'staging-synthetic-invoice-transition:' + TASK_ID + ':' + randomUUID(),
      statusAfter: 'Running',
      attempt: 1,
      payload: {
        from: 'Waiting for approval',
        to: 'Running',
      },
    };

    const persisted = await client.rpc('persist_workflow_events', {
      p_task_id: TASK_ID,
      p_expected_sequence: 4,
      p_status: 'Running',
      p_attempt: 1,
      p_events: [approvalEvent, transitionEvent],
    });
    assert(!persisted.error, 'The existing approval policy rejected the staging approval event.');

    const [savedTask, savedApproval] = await Promise.all([
      client.from('tasks')
        .select('id, status')
        .eq('id', TASK_ID)
        .maybeSingle(),
      client.from('task_approvals')
        .select('decision, approver_id, request_id')
        .eq('workspace_id', WORKSPACE_ID)
        .eq('task_id', TASK_ID)
        .eq('request_id', APPROVAL_REQUEST_ID)
        .maybeSingle(),
    ]);
    assert(!savedTask.error && savedTask.data?.status === 'Running',
      'Approval was submitted, but the expected Running status was not persisted.');
    assert(!savedApproval.error && savedApproval.data?.decision === 'approved' &&
      savedApproval.data.approver_id === APPROVER_USER_ID &&
      savedApproval.data.request_id === APPROVAL_REQUEST_ID,
    'Approval was submitted, but the approver identity did not verify.');

    pass('approval recorded by the second authenticated member; task is Running');
    process.stdout.write('Task ID: ' + TASK_ID + '\n');
    process.stdout.write('Attachment file ID: ' + FILE_ID + '\n');
    process.stdout.write('Approval request ID: ' + APPROVAL_REQUEST_ID + '\n');
    process.stdout.write('No tool execution was started and no invoice provider was called.\n');
    process.stdout.write('Next: the task owner must initiate the separate invoice extraction action.\n');
  } finally {
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown staging approval failure.';
  process.stderr.write('FAIL ' + message + '\n');
  process.exitCode = 1;
}
