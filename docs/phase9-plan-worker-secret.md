# Phase 9: dedicated plan-worker authentication secret

## Security boundary

The `advance-plan-run` Edge Function is configured with `verify_jwt = false` because it accepts both authenticated user requests and internal worker dispatches. The handler must continue to authenticate both paths explicitly.

Use two independent credentials with separate purposes:

- `SUPABASE_SERVICE_ROLE_KEY`: used only to create the privileged Supabase client for server-side database operations.
- `FLOWWORK_PLAN_WORKER_SECRET`: used only for the internal `x-flowwork-worker-key` header between `advance-plan-run` dispatches.

The runtime rejects a missing worker secret, a value shorter than 32 characters, surrounding whitespace, or a value equal to the service-role key. The worker secret is never returned to callers or written to logs. Both initial dispatch and next-step dispatch use the dedicated worker secret.

## Provisioning (required before deploying the updated function)

1. Generate a cryptographically random value with at least 32 random bytes (256 bits), for example `openssl rand -hex 32`.
2. Store it only in the Supabase Edge Function secrets for the target project as `FLOWWORK_PLAN_WORKER_SECRET`. Use a different random value for Staging and Production.
3. Keep `SUPABASE_SERVICE_ROLE_KEY` set independently. Never copy its value into `FLOWWORK_PLAN_WORKER_SECRET`.
4. Configure the secret before deploying the code update, because the function validates the required secret during startup.
5. Deploy the updated `advance-plan-run` function to the same project and verify a signed-in workspace member can enqueue a plan run and the internal worker can process the dispatch.

Use the Supabase Dashboard's Edge Function secrets UI or the Supabase CLI. Supabase makes newly configured Edge Function secrets available immediately; a secret-value change alone does not require a function redeploy. The code change still needs to be deployed after the secret is present. Do not put the value in source control, client-side `VITE_*` variables, issue comments, PR descriptions, deployment logs, or screenshots. Do not print secret values when checking configuration; verify presence by secret name only. See the [Supabase Edge Function secrets guide](https://supabase.com/docs/guides/functions/secrets).

## Rotation and recovery

- Generate a new independent random value per environment.
- Update the project's `FLOWWORK_PLAN_WORKER_SECRET` in Supabase. Updated Edge Function secrets are made available immediately; a code redeploy is not required solely for a value rotation.
- Confirm with a fresh invocation that a normal authenticated request can enqueue a run and that internal dispatch succeeds.
- If the secret is missing or invalid, the function should fail closed at startup. Do not work around this by reusing the service-role key.
- Keep service-role credentials confined to server-side Supabase client initialization.

## Acceptance boundary

Repository tests prove configuration validation and rejection of the service-role credential as worker authentication. They do not prove that Staging or Production has the secret provisioned, that the function has been deployed, or that a live plan run completed. Record those as separate environment-specific checks.
