# Staging invoice extraction acceptance

**Purpose:** prepare a synthetic PDF invoice in FlowWork Staging and verify the real invoice-extraction provider only after a distinct workspace member explicitly approves the task in the FlowWork UI. Automated preparation is manual-only. It does not approve or execute the high-risk tool.
 
## Gemini-specific preflight (live API and adapter check)

Before changing the staging Edge Function provider, run the separate **Gemini synthetic invoice API smoke test** from GitHub Actions on `main`:

1. Add `GEMINI_API_KEY` as a secret in the repository's GitHub Actions **staging environment**. This key is used only by the manual smoke workflow; it is never printed.
2. Open **Actions → Gemini synthetic invoice API smoke test → Run workflow** and leave the model as `gemini-3.8-flash`, unless a different supported Gemini Developer API model is being evaluated.
3. The workflow sends a generated, one-page fictitious PDF through the exact `createGeminiInvoiceExtractor` implementation used by FlowWork. It locally renders the PDF with the same PDFium code, calls Gemini's native `generateContent` API, normalizes the result with FlowWork's invoice report normalizer, and prints field matches plus provider latency and token usage when returned.
4. The live API smoke passes only when all five critical fields (invoice number, date, vendor, currency, and grand total) match, at least 7 of 8 total fields match, the call succeeds, and `reviewRequired: true` remains set.

This is an **API/adapter preflight only**. It does not connect to Supabase, create a task, approve an operation, deploy an Edge Function, or prove the deployed FlowWork app is using Gemini. It sends only the generated synthetic fixture to Google. Do not use real invoices with this workflow.

For the actual FlowWork staging test, independently set the Staging `execute-tool` Edge Function secrets to the Gemini profile below and deploy only that function to Staging. The GitHub Actions `GEMINI_API_KEY` secret and the Supabase Edge Function `FLOWWORK_INVOICE_API_KEY` secret are stored separately; set each through its respective secret manager. The code workflow does not copy or rotate either secret.

```sh
FLOWWORK_INVOICE_PROVIDER=gemini-native
FLOWWORK_INVOICE_BASE_URL=https://generativelanguage.googleapis.com/v1beta
FLOWWORK_INVOICE_MODEL=gemini-3.8-flash
# FLOWWORK_INVOICE_API_KEY=<Gemini Developer API key>
```

Then continue with the existing two-person approval procedure below. Verify the resulting `provider_call_metrics` entry identifies `generativelanguage.googleapis.com` and the selected Gemini model. A successful API preflight alone is not a staging end-to-end acceptance result.


## Cloudflare Workers AI-specific preflight (live API and adapter check)

Before changing the staging Edge Function provider, run **Actions → Cloudflare Llama 4 Scout synthetic invoice API smoke test** from `main`:

1. In the GitHub Actions **staging environment**, add `CLOUDFLARE_ACCOUNT_ID` as an environment variable and `CLOUDFLARE_API_TOKEN` as an environment secret. The token should have **Account → Workers AI → Read** permission. Do not paste it into chat or commit it.
2. Run the manual workflow. It is pinned to `@cf/meta/llama-4-scout-17b-16e-instruct`; no model input is exposed.
3. The workflow sends a generated one-page fictitious PDF through FlowWork's exact `createCloudflareLlama4ScoutInvoiceExtractor` adapter, locally renders it with PDFium, and normalizes the returned result using FlowWork's invoice normalizer.
4. Acceptance requires all five critical fields (invoice number, date, vendor, currency, and grand total), at least 7 of 8 total fields, successful provider identification as `api.cloudflare.com`, and `reviewRequired: true`.

This is an **API/adapter preflight only**. It does not connect to Supabase, create a task, approve an operation, or deploy an Edge Function. It sends only the generated synthetic fixture to Cloudflare. Do not use real invoices with this workflow.

For the actual FlowWork staging test, separately set the Staging `execute-tool` Edge Function secrets to the Cloudflare profile below and deploy only that function to Staging. The GitHub Actions `CLOUDFLARE_API_TOKEN` secret and the Supabase Edge Function `FLOWWORK_INVOICE_API_KEY` secret are stored separately; set each through its respective secret manager.

```sh
FLOWWORK_INVOICE_PROVIDER=cloudflare-workers-ai
FLOWWORK_INVOICE_BASE_URL=https://api.cloudflare.com/client/v4
FLOWWORK_INVOICE_ACCOUNT_ID=<Cloudflare Account ID>
FLOWWORK_INVOICE_MODEL=@cf/meta/llama-4-scout-17b-16e-instruct
# FLOWWORK_INVOICE_API_KEY=<Cloudflare Workers AI API token>
```

The adapter sends the token only in the Authorization Bearer header and sets `cf-aig-gateway-id: default`, as required for Workers AI requests through this endpoint. The Account ID is validated as 32 hexadecimal characters and the model ID is fixed. Continue with the existing two-person approval procedure below. For Cloudflare, the expected provider metric ID is `api.cloudflare.com` and the model ID is `@cf/meta/llama-4-scout-17b-16e-instruct`.

Cloudflare Workers AI provides a 10,000-Neuron daily free allocation; requests fail after the free-plan allowance is exhausted and do not automatically become paid. The quota is shared by the account and resets at 00:00 UTC. See [Llama 4 Scout model details](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/) and [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

## Preconditions

1. Deploy the current `main` revision of `execute-tool` to the dedicated FlowWork Staging project.
2. In **Supabase → Edge Functions → Secrets** for FlowWork Staging, configure exactly one invoice profile, independently of the Groq planner/FinNLP reviewer:
   - **Existing Groq profile:** `FLOWWORK_INVOICE_PROVIDER=groq-qwen-vision`, `FLOWWORK_INVOICE_BASE_URL=https://api.groq.com/openai/v1`, `FLOWWORK_INVOICE_MODEL=qwen/qwen3.8-27b`, and the invoice-role `FLOWWORK_INVOICE_API_KEY` set to a server-side Groq key.
   - **Gemini profile:** `FLOWWORK_INVOICE_PROVIDER=gemini-native`, `FLOWWORK_INVOICE_BASE_URL=https://generativelanguage.googleapis.com/v1beta`, `FLOWWORK_INVOICE_MODEL=gemini-3.8-flash`, and the invoice-role `FLOWWORK_INVOICE_API_KEY` set to a Gemini Developer API key.
   - **Cloudflare Workers AI profile:** `FLOWWORK_INVOICE_PROVIDER=cloudflare-workers-ai`, `FLOWWORK_INVOICE_BASE_URL=https://api.cloudflare.com/client/v4`, `FLOWWORK_INVOICE_ACCOUNT_ID=<Cloudflare Account ID>`, `FLOWWORK_INVOICE_MODEL=@cf/meta/llama-4-scout-17b-16e-instruct`, and the invoice-role `FLOWWORK_INVOICE_API_KEY` set to a Cloudflare Workers AI API token.
3. The invoice adapter renders every PDF page locally with PDFium WebAssembly. Groq and Cloudflare Workers AI receive PNG `image_url` parts; Gemini receives native `inlineData` parts. JPEG/PNG attachments retain their MIME types. The existing size and three-page PDF limits remain enforced. This is a dedicated invoice profile; it does not inherit planner/FinNLP configuration.
4. Configure the GitHub Actions `staging` environment:
   - Variable `STAGING_SUPABASE_PROJECT_REF`
   - Secrets `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_ANON_KEY`
   - Secrets `STAGING_TEST_USER_EMAIL`, `STAGING_TEST_USER_PASSWORD`
5. Choose a dedicated staging workspace containing the requester and at least one other distinct workspace member. The requester and approver must be different Supabase Auth users. The second member performs the approval in FlowWork itself; do not put an approver password in GitHub Actions or simulate approval in the script.

The staging workspace previously inspected had only one member. The current app does not expose a workspace-invitation flow, and authenticated users have SELECT-only access to `workspace_members`. For this one-off staging test, a trusted staging operator must:

1. Invite/create a second dedicated test user under **Supabase → Authentication → Users** in FlowWork Staging and complete its sign-in setup.
2. Copy that user's Auth UUID from the staging Auth Users page.
3. In the **FlowWork Staging Supabase SQL Editor** (as the project database operator), add that exact user as a `member` of the staging workspace. Verify both UUIDs and the selected project before executing:

~~~sql
insert into public.workspace_members (workspace_id, user_id, role)
select
  '<STAGING_WORKSPACE_ID>'::uuid,
  u.id,
  'member'
from auth.users u
where u.id = '<SECOND_TEST_USER_AUTH_UUID>'::uuid
on conflict (workspace_id, user_id) do nothing;
~~~

4. Verify the new membership row exists for the exact workspace and Auth UUID before using the account to approve a synthetic task.

Do not grant INSERT to `authenticated`, create a broad membership RPC, or bypass the self-approval constraint for this test. The preparation workflow fails before task/file creation or provider invocation if the requester cannot authenticate or is not a member. The task remains safely pending until the second member approves it through the UI.

## Prepare the synthetic task

After this branch is merged to `main`, open **GitHub → Actions → Prepare staging synthetic invoice for human-approved extraction → Run workflow**. Supply:
- `workspace_id`: the dedicated staging workspace UUID
- `requester_user_id`: the synthetic task creator/uploader

The workflow is manual-only, requires the `staging` environment, pins the project ref to FlowWork Staging (`flfwtsxuvzyuotltfrbt`), validates the URL, and explicitly refuses the FlowWork Main DB production ref and the separate Invoice DB ref.

The workflow signs in as the requester, creates a task with a one-page fictitious invoice PDF, uploads it to the private `workflow-files` bucket, registers the attachment through `register_task_file`, and persists a pending approval request. It verifies that the task status is `Waiting for approval` and that the `task_approvals` row is still undecided. It then exits without approving or calling the invoice provider.

The output provides:
- Task ID
- Attachment file ID
- Approval request ID

After extraction, compare the provider metrics against the configured provider. For Gemini, the expected provider ID is `generativelanguage.googleapis.com`; the model ID must match the Staging Edge Function configuration. A missing metric or mismatched provider means the run is not accepted, even if the UI displays extracted values.

## Complete the real approval and provider test

1. Sign into the FlowWork staging app as a **different workspace member** from the requester.
2. Open the synthetic task and use the existing **Approve and continue** control. This records the approval under the second user's real authenticated identity and moves the task to `Running`. The database's no-self-approval rule remains active.
3. Sign into FlowWork as the task requester/owner. Open the same task's **Registered tools** panel and select **PDF/image invoice extraction**.
4. Set the JSON input to the attachment file ID printed by the preparation workflow:

~~~json
{"fileId":"<attachment-file-id-from-workflow-output>"}
~~~

5. Run the tool. The real `execute-tool` function will check the persisted approval before it sends the synthetic PDF to the configured provider.
6. Confirm the result is a structured report, `reviewRequired: true` remains set, field-level low-confidence/missing values remain flagged, and the workflow moves to `Verifying` for independent human review. Do not mark the task complete merely because extraction succeeded.

The expected synthetic values are invoice number SYNTH-INV-0001, date 2026-11-01, vendor Synthetic Supply Co, description Office stationery, currency INR, subtotal 1000, tax 180, and total 1180. Compare the returned values against the PDF. A passing fixture result requires the five critical fields (invoice number, date, vendor, currency, and total) to match and at least 7 of 8 expected fields to match. This is a fixture acceptance threshold, not a general accuracy claim.

## Safety boundaries

- The preparation workflow does not approve, impersonate a second user, or invoke the invoice provider.
- The provider call happens only after a distinct workspace member approves in the FlowWork UI and the task owner separately initiates tool execution.
- The test uses fictitious invoice information only.
- It does not alter the source PDF or write extracted values into invoice records.
- It does not send email, create a Gmail draft, or execute a downstream tool.
- JPEG/PNG live acceptance remains separate. The existing mocked adapter tests cover image request construction.

The synthetic task and private PDF are retained in staging for audit. The preparation script prints only task/attachment/approval IDs, not extracted field values or provider response bodies.

## Record the provider observation

After the manual provider run, use the task ID to inspect `provider_call_metrics` from the privileged Supabase SQL editor or another authorized operator context. Authenticated workspace users do not have direct read access to this table.

~~~sql
select
  stage,
  provider_id,
  model_id,
  outcome,
  duration_ms,
  input_tokens,
  output_tokens,
  total_tokens,
  provider_reported_cost,
  provider_reported_cost_currency,
  occurred_at
from public.provider_call_metrics
where task_id = '<synthetic task UUID>'
  and stage = 'invoice_extraction'
order by occurred_at desc;
~~~

Record the exact staging project ref, tested `execute-tool` revision, preparation workflow run URL, task ID, provider/model ID, outcome, duration, and any usage/cost values the provider actually returned. Do not infer missing usage/cost. Do not copy credentials, raw invoice content, or raw provider responses into the audit.

A live PDF pass does not certify JPEG/PNG accuracy across a representative corpus, invoice accuracy across a representative corpus, provider availability under load, model production status, or production readiness. Keep Phase 9 open until all other acceptance and owner-sign-off items are addressed.


For Cloudflare Workers AI, the provider metric should show provider ID `api.cloudflare.com` and model ID `@cf/meta/llama-4-scout-17b-16e-instruct`. The request uses `cf-aig-gateway-id: default` and a Workers AI Read-scoped token.
