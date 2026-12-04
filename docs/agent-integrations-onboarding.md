# AI agent onboarding and integration

**Status:** staged integration work; not a production runtime-agent expansion.  
**Principle:** preserve the current runtime roles and keep application-owned authorization, approval, deterministic calculation, and execution controls outside model authority.

## 1. What this stage adds

This feature branch adds a manually triggered GitHub Actions workflow named **Manual AI-assisted PR review**. It runs an independent review of an open pull request against main using Groq, Claude, DeepSeek, or both, and publishes an advisory comment on that PR.

It is an engineering review checkpoint, not a new FlowWork runtime agent. It does not change the main planner, FinNLP, invoice-extractor role names or assignments.

### Current provider onboarding status

| Provider / tool | Intended checkpoint | Current state |
|---|---|---|
| Groq | Existing main planner | Existing model-backed role; staging configuration and release acceptance remain governed by the AI roster and Phase 9 gates. |
| Groq / Qwen | Existing FinNLP financial verifier | Existing model-backed core specialist stage; remains advisory, bounded, and non-authoritative. |
| Groq / Qwen vision | Existing invoice document extractor | Dedicated adapter exists in the repository. Live synthetic invoice acceptance and preview-model risk remain open. |
| Groq | Independent review of selected PR diffs using the existing Groq account | Manual review option added. Requires GROQ_API_KEY in repository Actions secrets. Uses the Groq OpenAI-compatible Chat Completions API. |
| Claude | Independent review of selected high-impact PR diffs | Manual review workflow added in this branch. Requires ANTHROPIC_API_KEY and a successful manual test after merge. |
| DeepSeek | Independent cost-conscious review of selected low/medium-risk PR diffs | Manual review workflow added in this branch. Requires DEEPSEEK_API_KEY and a successful manual test after merge. |
| ChatGPT | Requirements clarification, architecture discussion, and decision synthesis | Human-operated development checkpoint; not a FlowWork production runtime dependency. |
| Codex | Issue-scoped implementation and test work | Development tool. Continue requiring a dedicated branch, CI, review, and human merge. No self-merge or deployment authority. |
| Devin | Issue-scoped implementation that produces a reviewable branch / PR | Not integrated with FlowWork yet. Requires Devin V3 service-user setup and a deliberately scoped repository connection. |
| Gemini | Optional alternative for the existing invoice-extraction role | A separate native Gemini Developer API adapter is implemented. It remains opt-in; staging configuration and synthetic PDF/image acceptance are still required before changing the active provider. |
| Cloudflare Workers AI / Llama 4 Scout | Optional alternative for the existing invoice-extraction role | A dedicated account-scoped adapter and manual synthetic invoice API smoke test are added in this branch. It remains opt-in; staging preflight and human-approved fixture acceptance are required before selection. |

The implementation deliberately does not fan every request out to every model. The selected reviewer(s) are invoked only when a maintainer manually dispatches the workflow.

## 2. Configure Groq, Claude, and DeepSeek

Create API keys with the relevant provider accounts. Add them as **GitHub repository Actions secrets**:

1. Open the Main-Repo GitHub repository.
2. Go to Settings → Secrets and variables → Actions.
3. Under Repository secrets, add GROQ_API_KEY, ANTHROPIC_API_KEY, and/or DEEPSEEK_API_KEY.
4. Do not place provider keys in source files, workflow YAML literals, frontend environment variables, or committed environment files.

The workflow defaults are:

| Provider | Model | API endpoint |
|---|---|---|
| Groq | openai/gpt-oss-120b | https://api.groq.com/openai/v1/chat/completions (see [Groq Chat Completions API](https://console.groq.com/docs/api-reference) and [supported models](https://console.groq.com/docs/models)) |
| Claude | claude-sonnet-5-5 | https://api.anthropic.com/v1/messages (see [Claude Messages API](https://platform.claude.com/docs/en/api/messages) and [Sonnet 5.5 model details](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)) |
| DeepSeek | deepseek-flash | https://api.deepseek.com/chat/completions (see [DeepSeek Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)) |

Models are explicit workflow settings and can be updated after a reviewed model/version change. Provider account billing and rate limits still apply. Selecting both calls both APIs and may incur charges from each provider.

### Optional Gemini invoice-extraction provider (separate from PR review)

This provider is configured on the **FlowWork Staging Supabase Edge Function**, not in GitHub Actions. Create a Gemini Developer API key in [Google AI Studio](https://aistudio.google.com/app/apikey), then add these values to the staging Edge Function secrets:

```sh
FLOWWORK_INVOICE_PROVIDER=gemini-native
FLOWWORK_INVOICE_BASE_URL=https://generativelanguage.googleapis.com/v1beta
FLOWWORK_INVOICE_MODEL=gemini-3.8-flash
# FLOWWORK_INVOICE_API_KEY=<Gemini Developer API key>
```

The model ID is explicit and configurable; the example uses Google's currently documented `gemini-3.8-flash` model. The adapter calls the native `models/{model}:generateContent` endpoint with the API key in the `x-goog-api-key` header. It sends image data using Gemini `inlineData` parts and requests JSON output with `generationConfig.responseMimeType`. See the [Gemini API getting-started guide](https://ai.google.dev/gemini-api/docs/get-started), [Generate Content API](https://ai.google.dev/api/generate-content), and [structured output guide](https://ai.google.dev/gemini-api/docs/structured-output).

The adapter reuses FlowWork's local PDF-to-PNG renderer and existing document-size/page limits. The eight-field result still passes through FlowWork's existing normalizer; missing or uncertain values remain null/flagged, and `reviewRequired: true` remains mandatory. Before changing the deployed invoice provider, run **Actions → Gemini synthetic invoice API smoke test** on `main`; it uses only a generated invoice and checks the live Gemini API plus this exact adapter. The test is an API/adapter preflight, not a Supabase approval or deployment test; see [staging invoice extraction acceptance](staging-invoice-extraction-acceptance.md) for the separate two-person FlowWork staging procedure. The existing high-risk approval gate runs before any invoice bytes are sent to a model, and successful extraction does not complete the workflow.

This is an API-key integration only: it does not add Google sign-in, OAuth, profile access, or a new runtime role. However, invoice content is transmitted to Google's Gemini API after the user-approved execution. Use synthetic staging invoices until your organization has reviewed the applicable data-handling terms and approved the provider for the intended data.

Do not set the Gemini provider secrets on production or replace the current Groq staging settings as part of this code PR. After merge, configure only the staging Edge Function secrets, redeploy the `execute-tool` function to staging, and follow [the synthetic invoice acceptance procedure](staging-invoice-extraction-acceptance.md). Record the model ID, provider observation, critical-field matches, and overall fixture result. There is no automatic fallback between Gemini and Groq: an incomplete or unsupported provider configuration fails closed.

### Optional Cloudflare Workers AI invoice-extraction provider (separate from PR review)

Cloudflare Workers AI hosts the vision-capable Meta Llama 4 Scout model. The FlowWork adapter pins the model ID to `@cf/meta/llama-4-scout-17b-16e-instruct` and calls the account-scoped OpenAI-compatible Chat Completions endpoint. It sends the Cloudflare token only through the Authorization Bearer header and includes `cf-aig-gateway-id: default`.

For the manual synthetic API preflight, add these values to the GitHub Actions **staging environment**:
- Variable: `CLOUDFLARE_ACCOUNT_ID`.
- Secret: `CLOUDFLARE_API_TOKEN`, with Account → Workers AI → Read permission.

Then run **Actions → Cloudflare Llama 4 Scout synthetic invoice API smoke test** on `main`. This sends only a generated, one-page fictitious PDF and checks all five critical fields, at least seven of eight total fields, the provider/model identity, and `reviewRequired: true`. It does not call Supabase, create a task, approve a task, or deploy an Edge Function.

Only after the API preflight passes should you separately set the FlowWork **Staging** `execute-tool` Edge Function secrets:

```sh
FLOWWORK_INVOICE_PROVIDER=cloudflare-workers-ai
FLOWWORK_INVOICE_BASE_URL=https://api.cloudflare.com/client/v4
FLOWWORK_INVOICE_ACCOUNT_ID=<Cloudflare Account ID>
FLOWWORK_INVOICE_MODEL=@cf/meta/llama-4-scout-17b-16e-instruct
# FLOWWORK_INVOICE_API_KEY=<Cloudflare Workers AI API token>
```

The existing PDFium rendering, three-page cap, result normalizer, null/low-confidence behavior, and two-person approval gate remain unchanged. The model cannot approve extracted data, bypass human review, or execute tools. Do not set these values on production.

Cloudflare's Workers AI Free plan allocates 10,000 Neurons per day per account. Requests fail after the daily allowance is exhausted; they do not automatically become paid. The account quota resets at 00:00 UTC. See [Llama 4 Scout model documentation](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/) and [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

## 3. Run a review

After this PR is merged:

1. Open the repository's Actions tab.
2. Select **Manual AI-assisted PR review**.
3. Choose Run workflow from the main branch.
4. Enter the open PR number.
5. Select Groq, Claude, DeepSeek, or both.
6. Run the workflow and read its comment on the selected PR.

The workflow only reviews PRs that belong to this repository, are open, and target main. If a selected provider secret is missing, the run fails with a setup message.

A review result is posted as a normal PR issue comment. Re-running the workflow updates its existing marked comment when available instead of repeatedly adding new review comments.

## 4. Security and data handling

The workflow is deliberately manual. A maintainer chooses which PR diff is sent to an external model provider.

The workflow:
- checks out trusted code from main; it never checks out or runs code from the PR branch;
- uses only GitHub token permissions for contents: read, pull-requests: read, and issues: write (the latter is only for publishing the comment);
- has no contents: write, actions: write, deployment, merge, or PR-approval permission;
- only includes patched text/code files from src, supabase/functions, supabase/migrations, scripts, docs, and .github/workflows;
- skips environment files, secret/credential directories, fixtures/sample-data directories, lockfiles, binaries, invoice/spreadsheet data files, and files without a patch;
- caps review at 60 files, 100,000 total patch characters, and 18,000 patch characters per file;
- redacts common API-key, OAuth-token, bearer-token, private-key, and credential-assignment patterns before transmission and before publishing the report;
- treats the diff as untrusted content and instructs the reviewer to ignore embedded instructions;
- records the model and file counts in the comment.

Automated redaction is not a guarantee that every sensitive value will be detected. **Do not dispatch a review for a diff that contains confidential customer information, real invoice contents, credentials, or code that your organization is not permitted to share with the selected provider.** Inspect the selected PR diff first. Skipped or truncated patches are not reviewed; the comment reports those counts.

The AI reviewer is advisory. It does not run the project's CI, inspect live secrets, verify deployment state, create commits, approve PRs, merge PRs, or deploy software. Findings must be checked against source code, tests, and current project policy by a human reviewer.

## 5. Integration sequence after this PR

1. **Groq / Claude / DeepSeek PR review:** select one configured provider, add its corresponding repository Actions secret, run against a small non-sensitive PR, verify the comment, model ID, and returned input/output token counts, then confirm usage in the provider console.
2. **Gemini invoice adapter:** configure the optional native adapter in staging and run the same synthetic PDF/image fixture acceptance used for the Groq adapter. Compare critical-field matches, missing-value behavior, latency, and usage before changing any active assignment.
3. **Devin implementation service:** connect a dedicated Devin service user using its V3 API key and a narrowly scoped GitHub repository connection. It should receive one bounded issue, produce a branch/PR, and stop for existing CI and human review. It must not receive production secrets, self-merge, change branch protection, or deploy.
4. **Codex development integration:** retain the current dedicated-branch coding workflow. A later SDK/app-server integration should preserve explicit approval events and keep the agent separate from repository merge/deployment authority.
5. **Runtime model expansion:** only consider additional providers for existing planner, FinNLP reviewer, or invoice extractor checkpoints after provider-specific request/response adapters, schema validation, compatibility tests, synthetic evaluations, latency/cost observations, and staging acceptance exist.

Do not turn this into a model-voting loop. The primary planner remains the plan owner; FinNLP remains the core specialist reviewer; the server remains authoritative for tool allowlists, authorization, human approvals, execution state, recovery, and evidence.

## 6. Relationship to Phase 9

The current Phase 9 production-readiness audit remains open. This PR does not close live invoice acceptance, a staging recovery drill, owner approval and implementation of SLOs/alerts, retention approval, dependency-risk review, leaked-password risk acceptance, or optional live integration acceptance. Provider onboarding can proceed as a separate workstream, but no production-readiness claim follows from a successful code-review workflow.
