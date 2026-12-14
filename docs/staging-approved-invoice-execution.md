# Execute the approved synthetic invoice in FlowWork Staging

This is a **manual GitHub Actions workflow**, not a new app or frontend. It invokes the existing Staging `execute-tool` Edge Function as the task owner, after independently verifying that the designated second workspace member approved the exact synthetic task.

## Existing prerequisites

The `staging` GitHub Actions environment must already contain the secrets used by the staging preparation workflow:

- `STAGING_SUPABASE_URL`
- `STAGING_SUPABASE_ANON_KEY`
- `STAGING_TEST_USER_EMAIL`
- `STAGING_TEST_USER_PASSWORD`

The environment variable `STAGING_SUPABASE_PROJECT_REF` must be `flfwtsxuvzyuotltfrbt`.

No service-role key, provider API key, approver password, new app, or new frontend is used by this execution workflow. It signs in as the task owner using the existing dedicated Staging test-user credentials. The task-owner ID, task, workspace, PDF, approval request, and second-member approver are pinned in the script.

## Run it

1. Confirm the separate **Approve staging synthetic invoice (second member)** workflow completed successfully.
2. Open **GitHub → Actions → Execute approved staging synthetic invoice (task owner)**.
3. Select branch `main`.
4. Set `confirm_staging_invoice_execution` to `yes`.
5. Run the workflow.

The workflow signs in as the pinned task owner and verifies:
- the project URL/ref are the dedicated FlowWork Staging project;
- the authenticated user is the task owner and a member of the pinned workspace;
- the task is the expected synthetic task and is `Running` (or `Verifying` only for a prior completed execution with the same fixed idempotency identity);
- the exact private `synthetic-invoice.pdf` attachment belongs to the task;
- the persisted approval request is approved by the distinct second workspace member;
- the event history contains the recorded approval and transition to `Running`;
- no other tool execution exists for this task.

It then invokes the actual `execute-tool` Edge Function as the owner with tool `invoice-document-extract`, version `1.0.0`, and the registered PDF's file ID. The server independently rechecks the saved workflow approval before the document is sent to the configured invoice provider.

## Idempotency and safety

The workflow uses fixed execution and request IDs. A rerun with the same IDs cannot create a second provider request: the server returns the existing execution state/result or an in-progress response. It does not generate a new request identity to bypass a timeout or ambiguous outcome. If a run reports an ambiguous invocation, inspect `task_tool_executions` and `provider_call_metrics` before deciding on further action.

The workflow is restricted to the dedicated Staging project and one synthetic task/file. It refuses Production and the separate Invoice DB. It does not invoke an additional model, send email, write invoice records, or run downstream tools.

## Acceptance checks

The synthetic fixture expects:

- Invoice number: `SYNTH-INV-0001`
- Date: `2026-11-01`
- Vendor: `Synthetic Supply Co`
- Description: `Office stationery`
- Currency: `INR`
- Subtotal: `1000`
- Tax: `180`
- Total: `1180`

The script requires all five critical fields (invoice number, date, vendor, currency, and total), at least 7 of 8 fields overall, and `reviewRequired: true`. A passing fixture does not waive human review. The successful tool execution should move the task to `Verifying`, not `Completed`.

After the workflow runs, verify the actual `provider_call_metrics` row for this task using the privileged Staging SQL editor. Record the provider ID, model ID, outcome, duration, and any usage/cost values actually returned. Do not infer provider identity from a standalone provider API smoke test. The active `execute-tool` configuration determines which provider is called.

If the field-match threshold fails, the extraction result is still saved for human review and the task remains in `Verifying`; do not rerun it with a different identity. Review the extracted fields against the synthetic PDF and record the acceptance result separately.
