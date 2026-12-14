# Staging synthetic invoice approval

This is a one-off, manual-only approval control for the existing synthetic invoice task in FlowWork Staging. It is not a general approval endpoint and must not be copied to production.

## Pinned fixture

- Project: `flfwtsxuvzyuotltfrbt` (FlowWork Staging only)
- Workspace: `19847de2-de4e-4000-a30b-64a2b2c7d1ba`
- Task: `14b1cf31-8c14-4188-b4a9-96121ece6a3b`
- Requester: `8e38f24d-1ad7-42bc-b31e-941389079424`
- Distinct approver: `a56d9b0f-9255-4124-8971-ad62be1bd1fd`
- PDF attachment: `765ff1d5-bfee-4535-83a7-764c505fe833`
- Pending approval request: `49430d84-46aa-4b02-8556-5c7238706be4`

The workflow contains no user-supplied task or workspace IDs. It refuses every project other than the pinned staging project, checks the full task/request/file identities, requires the approver's authenticated Supabase user ID to equal the pinned second member, and uses the existing `persist_workflow_events` RPC. The RPC continues enforcing workspace membership, the no-self-approval constraint, event sequencing, and the Waiting-for-approval → Running transition. The workflow does not use the service-role key.

## One-time setup

In the repository's GitHub **staging** environment, add:

- Secret `STAGING_APPROVER_EMAIL`: sign-in email for the dedicated second staging member.
- Secret `STAGING_APPROVER_PASSWORD`: password for that dedicated second staging member.

Use a dedicated staging-only account and a unique temporary password. Do not use a personal or production account password. These values are consumed only by the manual workflow, never printed, uploaded as artifacts, or included in workflow inputs. Rotate the temporary password after the acceptance test.

The existing task requester credentials remain separate and are not used by this approval workflow.

## Run the approval

After this branch is merged, open **Actions → Approve staging synthetic invoice (second member) → Run workflow**:

1. Select branch `main`.
2. Set `confirm_staging_approval` to `yes`.
3. Run the workflow.

A passing run verifies the task is still pending, records the approval under the second member's real authenticated identity, moves the task to `Running`, and prints the pinned task and attachment IDs. It deliberately does not invoke the invoice provider or create a tool execution.

## Next step

The task owner must separately initiate `invoice-document-extract` with:

```json
{"fileId":"765ff1d5-bfee-4535-83a7-764c505fe833"}
```

Use the normal high-risk tool-execution path. Verify the provider/model through `provider_call_metrics`. A successful standalone Clairic API smoke test does not prove that the normal `execute-tool` invoice extractor is using Clairic: the current `execute-tool` provider selector is separate from the deployed `invoice-extraction-proxy`. Do not claim Clairic is active in the end-to-end pipeline until that wiring is implemented and the observed metric confirms it.
