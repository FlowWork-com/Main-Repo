function assertEquals(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

import {
  createAdvancePlanRunHandler,
  parseAllowedOrigins,
  requireDedicatedWorkerSecret,
} from './handler.ts';

const runId = '54000000-0000-4000-8000-000000000001';
const userId = '41000000-0000-4000-8000-000000000001';
const otherUserId = '41000000-0000-4000-8000-000000000002';
const otherRunId = '54000000-0000-4000-8000-000000000002';
const workspaceId = '42000000-0000-4000-8000-000000000001';
const otherWorkspaceId = '42000000-0000-4000-8000-000000000002';

function createHarness(authorized = true, processError?: Error, sharedMembership = false) {
  const scheduled: (() => Promise<void>)[] = [];
  const dispatched: string[] = [];
  const processed: string[] = [];
  const loggedFailures: string[] = [];
  const runWorkspace = new Map([[runId, workspaceId], [otherRunId, otherWorkspaceId]]);
  const memberships = new Map<string, Set<string>>([
    [userId, new Set([workspaceId])],
    [otherUserId, new Set([otherWorkspaceId, ...(sharedMembership ? [workspaceId] : [])])],
  ]);
  const handler = createAdvancePlanRunHandler({
    origins: parseAllowedOrigins('https://app.example.test'),
    workerSecret: 'worker-only-secret-with-at-least-32-chars',
    authenticate: async (token: string) => token === 'valid-user-token'
      ? { userId, context: { token } }
      : token === 'valid-other-user-token'
      ? { userId: otherUserId, context: { token } }
      : null,
    authorizeRun: async (actorId: string, requestedRunId: string) => {
      const targetWorkspace = runWorkspace.get(requestedRunId);
      return authorized && targetWorkspace !== undefined && memberships.get(actorId)?.has(targetWorkspace) === true;
    },
    scheduleBackground: (task: () => Promise<void>) => { scheduled.push(task); },
    dispatchWorker: async (requestedRunId: string) => { dispatched.push(requestedRunId); },
    processRun: async (requestedRunId: string) => {
      processed.push(requestedRunId);
      if (processError) throw processError;
    },
    logFailure: (code: string) => { loggedFailures.push(code); },
  });
  return { handler, scheduled, dispatched, processed, loggedFailures, memberships, runWorkspace };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://functions.example.test/advance-plan-run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

Deno.test('requires a well-formed run ID', async () => {
  const { handler } = createHarness();
  const response = await handler(post({ planRunId: 'not-a-uuid' }, {
    authorization: 'Bearer valid-user-token',
  }));
  assertEquals(response.status, 400);
});

Deno.test('authenticated workspace member queues background dispatch without waiting for worker', async () => {
  const { handler, scheduled, dispatched } = createHarness();
  const response = await handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-user-token',
  }));
  assertEquals(response.status, 202);
  assertEquals(scheduled.length, 1);
  assertEquals(dispatched.length, 0);
  await scheduled[0]();
  assertEquals(dispatched, [runId]);
});

Deno.test('denies a caller without run membership', async () => {
  const { handler, scheduled } = createHarness(false);
  const response = await handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-user-token',
  }));
  assertEquals(response.status, 403);
  assertEquals(scheduled.length, 0);
});

Deno.test('internal dispatch requires the server-only worker credential', async () => {
  const { handler, scheduled, processed } = createHarness();
  const denied = await handler(post({ planRunId: runId }, {
    'x-flowwork-worker-key': 'wrong-secret',
  }));
  assertEquals(denied.status, 401);
  assertEquals(scheduled.length, 0);

  const accepted = await handler(post({ planRunId: runId }, {
    'x-flowwork-worker-key': 'worker-only-secret-with-at-least-32-chars',
  }));
  assertEquals(accepted.status, 202);
  assertEquals(scheduled.length, 1);
  await scheduled[0]();
  assertEquals(processed, [runId]);
});

Deno.test('rejects disallowed origins', async () => {
  const { handler } = createHarness();
  const response = await handler(post({ planRunId: runId }, {
    origin: 'https://attacker.example',
    authorization: 'Bearer valid-user-token',
  }));
  assertEquals(response.status, 403);
});

Deno.test('requires a dedicated high-entropy worker secret', () => {
  const serviceRoleKey = 'service-role-key-that-is-not-the-worker-key';
  const workerSecret = 'worker-only-secret-with-at-least-32-chars';

  assertEquals(requireDedicatedWorkerSecret(workerSecret, serviceRoleKey), workerSecret);

  for (const [candidate, expectedMessage] of [
    [undefined, 'FLOWWORK_PLAN_WORKER_SECRET'],
    ['', 'FLOWWORK_PLAN_WORKER_SECRET'],
    ['short-worker-secret', 'at least 32 characters'],
    [serviceRoleKey, 'distinct from SUPABASE_SERVICE_ROLE_KEY'],
    ['  worker-only-secret-with-at-least-32-chars  ', 'surrounding whitespace'],
  ] as const) {
    let message = '';
    try {
      requireDedicatedWorkerSecret(candidate, serviceRoleKey);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    if (!message.includes(expectedMessage)) {
      throw new Error(`Expected error containing "${expectedMessage}", got "${message}"`);
    }
  }
});

Deno.test('service-role credential cannot authenticate an internal worker request', async () => {
  const { handler, scheduled, processed } = createHarness();
  const serviceRoleKey = 'service-role-key-that-is-not-the-worker-key';

  const denied = await handler(post({ planRunId: runId }, {
    'x-flowwork-worker-key': serviceRoleKey,
  }));
  assertEquals(denied.status, 401);
  assertEquals(scheduled.length, 0);
  assertEquals(await denied.text(), JSON.stringify({
    error: { code: 'INVALID_WORKER_AUTH', message: 'Worker authentication is invalid.' },
  }));

  const accepted = await handler(post({ planRunId: runId }, {
    'x-flowwork-worker-key': 'worker-only-secret-with-at-least-32-chars',
  }));
  assertEquals(accepted.status, 202);
  await scheduled[0]();
  assertEquals(processed, [runId]);
});

Deno.test('worker failure logs use fixed codes and never expose credentials', async () => {
  const workerSecret = 'worker-only-secret-with-at-least-32-chars';
  const serviceRoleKey = 'service-role-key-that-is-not-the-worker-key';
  const { handler, scheduled, loggedFailures } = createHarness(
    true,
    new Error(`provider failure sentinel: ${workerSecret} ${serviceRoleKey}`),
  );

  const response = await handler(post({ planRunId: runId }, {
    'x-flowwork-worker-key': workerSecret,
  }));
  assertEquals(response.status, 202);
  assertEquals(await response.text(), JSON.stringify({ accepted: true }));
  await scheduled[0]();

  assertEquals(loggedFailures, ['PLAN_WORKER_FAILED']);
  if (loggedFailures.some((entry) => entry.includes(workerSecret) || entry.includes(serviceRoleKey))) {
    throw new Error('A credential was exposed to the failure logger.');
  }
});


Deno.test('two authenticated accounts cannot dispatch each other user\'s queued run', async () => {
  const { handler, scheduled, dispatched } = createHarness();

  const userADispatchesUserB = await handler(post({ planRunId: otherRunId }, {
    authorization: 'Bearer valid-user-token',
  }));
  const userBDispatchesUserA = await handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-other-user-token',
  }));
  assertEquals(userADispatchesUserB.status, 403);
  assertEquals(userBDispatchesUserA.status, 403);
  assertEquals(scheduled.length, 0);

  const userBDispatchesOwnRun = await handler(post({ planRunId: otherRunId }, {
    authorization: 'Bearer valid-other-user-token',
  }));
  assertEquals(userBDispatchesOwnRun.status, 202);
  assertEquals(scheduled.length, 1);
  await scheduled[0]();
  assertEquals(dispatched, [otherRunId]);
});

Deno.test('explicit workspace sharing authorizes access while cross-workspace access is denied', async () => {
  const shared = createHarness(true, undefined, true);
  const sharedAccess = await shared.handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-other-user-token',
  }));
  assertEquals(sharedAccess.status, 202);
  await shared.scheduled[0]();
  assertEquals(shared.dispatched, [runId]);

  const isolated = createHarness();
  const crossWorkspace = await isolated.handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-other-user-token',
  }));
  assertEquals(crossWorkspace.status, 403);
  assertEquals(isolated.scheduled.length, 0);
});

Deno.test('missing authentication and forged worker headers are rejected', async () => {
  const { handler, scheduled } = createHarness();
  const missing = await handler(post({ planRunId: runId }));
  const forged = await handler(post({ planRunId: runId }, {
    authorization: 'Bearer valid-user-token',
    'x-flowwork-worker-key': 'attacker-controlled-value',
  }));
  assertEquals(missing.status, 401);
  assertEquals(forged.status, 401);
  assertEquals(scheduled.length, 0);
});
