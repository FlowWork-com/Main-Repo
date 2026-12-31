# FinNLP core financial agent

## Role

FinNLP is a first-class specialist agent in FlowWork's planning pipeline. It reviews the primary planner's initial financial draft, decodes financial language, flags ambiguity and unsupported assumptions, and returns a structured handoff that the main planner may apply in at most one bounded refinement. It is not the primary planner, does not own workflow state, and cannot authorize or execute actions.

Use it when a task contains a financial statement, financial terminology, an agent-generated draft answer, or a potentially ambiguous numeric/accounting interpretation. It can:

- Explain financial terms in plain language and identify competing interpretations.
- Compare a claim or draft answer with specifically supplied evidence and the bounded company-news records retrieved from Finnhub.
- Flag supporting, conflicting, mixed, and uncheckable claims with source IDs.
- Ask the main agent for missing units, reporting periods, currency, accounting basis, or other context instead of guessing.
- Return a compact handoff note so the main agent can revise its task result, state limitations, or request clarification.

The reviewer is a second opinion, not an oracle. Finnhub news is provider-retrieved content, not independently fact-checked truth. Evidence supplied by a user or another agent is labelled unverified. The verifier can help find ambiguity and contradictions; it cannot guarantee financial accuracy. Financial records with different month, quarter, or fiscal-year labels are kept separate: a result from one period cannot corroborate another, and each gross-profit figure must be checked against net sales and cost of goods sold from the same period. Missing same-period source figures are returned as clarification requests rather than inferred.

## Planning-time talk-back loop

When the primary planner proposes a plan for a goal or draft that appears financial, the server can make exactly one bounded call to this reviewer, pass the original goal and a size-limited textual summary of the proposed plan, and then give the resulting handoff back to the primary planner for exactly one refinement. There is no recursive agent loop. The refined plan is revalidated with the canonical tool registry and task/goal checks before being saved.

The planning-time pass intentionally has an empty source list: it can decode a phrase such as "year over year", identify missing accounting bases or periods, ask for primary evidence, and challenge unsupported wording, but it **must not certify the factual figure**. The plan stores the reviewer status, ambiguity/questions, and evidence caveat in its limitations. Source-backed review is available through the registered `finnlp-financial-review` tool when explicit source snippets or the bounded Finnhub ticker/date request are supplied. User-provided snippets remain unverified. If the reviewer is missing, times out, returns malformed output, or the main planner cannot apply the feedback, the original plan is retained with a limitation that clearly says the specialist feedback was not applied or no verification took place.


## Findings and clarification sequencing

FinNLP removes exact duplicate findings after normalizing their text. It also recognizes equivalent Grand Total source-conflict wording across selectable PDF text, text-verified extraction, and rendered-page/visual model observations. When findings describe the same field and the same two numeric readings, they collapse to one source-conflict finding. A separate subtotal-plus-tax arithmetic mismatch remains a separate finding and is explicitly provisional while the source readings conflict; it must be reassessed after a human confirms the printed amount. This is a targeted rule, not a general semantic clustering system; missing field/value context may still require human cleanup.

Clarification candidates from ambiguity records and the main-agent question list are combined and deduplicated. Questions that map to the same financial field are not shown as independent questions. A same-field follow-up about a discount, fee, adjustment, rounding, rebate, credit note, deduction, surcharge, or write-off can be retained with a `dependsOn` reference to the primary clarification. When the selectable-text Grand Total is identifiable, the follow-up also carries a `dependsOnAmount` condition (currency plus amount); it becomes visible and answerable only when the reviewer’s prerequisite answer explicitly confirms that amount and currency. If the reviewer confirms a different amount, the follow-up stays inactive and is recorded as ignored when decisions are applied. The dependency and amount condition are validated when a saved plan is normalized and enforced again by the database decision RPC. An inactive follow-up does not resolve the source conflict.

If the prerequisite is ignored, its dependent follow-up is skipped and recorded as ignored when decisions are applied. Ignoring a question does not verify the source or resolve the underlying issue; the original human-review limitation remains. Re-answering a prerequisite resets its dependent follow-up so that stale answers cannot be applied to a changed decision. Applying clarification choices remains separate from plan acceptance, verification, and execution.

## Missing invoice unit-rate handling

When the supplied claim or evidence text explicitly marks a unit rate as missing, omitted, blank, or unstated, the deterministic review layer keeps the source-stated rate unresolved. It adds a structured ambiguity and a clarification request for the invoice, purchase order, contract, or rate card, and downgrades the review to `insufficient_evidence`.

The safeguard suppresses unsupported source-rate assertions and numeric unit-rate outputs in that missing-source context. The current deterministic layer does not calculate a replacement unit rate; quantity and line amount must remain unchanged, and any derived ratio must not be represented as the source-stated rate. Human review remains mandatory.

## GST / tax-treatment review

The deterministic financial-review layer separately assesses GST/VAT/tax treatment. It does not infer that tax is zero or not applicable because the subtotal and invoice total match.

It flags incomplete invoice tax details and asks for the source basis. It distinguishes tax-inclusive wording, tax-exclusive wording, exemption claims, zero-rated claims, reverse-charge claims, explicit no-tax claims, and conflicting treatment statements. These are treated as claims requiring source review, not as proof that a legal or tax treatment is valid. In particular, reverse charge does not imply that the supplier-side tax amount can simply be assumed to be zero.

Tax arithmetic is only checked when the source explicitly provides a taxable base, an applicable rate, and a reported tax amount. The subtotal is never silently substituted for the taxable base. An explicit 0% rate can be used in the arithmetic comparison, but zero-rated treatment still requires supporting source evidence. Tax-inclusive totals are not recomputed by adding tax a second time.

When treatment remains unresolved, FinNLP returns \`insufficient_evidence\`, records a GST/tax-treatment ambiguity, asks targeted clarification questions, preserves source amounts, and retains mandatory human review with no execution approval.

## Payment-state and balance review

The deterministic review layer treats payment state as separate from invoice approval and invoice processing status. It distinguishes explicit payment-status claims (paid, partially paid, pending, unpaid) from approval-only status. A generic `Status: pending` remains ambiguous until the source field meaning is confirmed; it is not silently interpreted as a payment event.

Where the source explicitly reports amount paid, balance due, and invoice total in the same unambiguous currency, FinNLP checks whether amount paid + balance due equals the invoice total. A mismatch or a contradiction between status and amounts is surfaced for clarification. Where the source supplies only amount paid and invoice total, any remaining amount is described as derived rather than source-stated. An amount paid exceeding the invoice total is flagged as a potential overpayment or allocation issue, not as a confirmed overpayment.

These checks are limited to the supplied source claim. Planner-draft wording is not treated as payment evidence. Even a source-stated `paid` label or an arithmetic match does not prove that funds cleared or were correctly allocated; remittance advice, receipt, bank records, and allocation must be reviewed by a human. This layer does not update payment status or approve invoice execution.

## Offline GST / tax-treatment evaluation

Run \`npm run evaluate:finnlp\` to execute both the FIELD-02 missing-unit-rate benchmark and the FIELD-03 tax-treatment golden cases. FIELD-03 covers missing GST with matching subtotal/total, tax-inclusive invoices, exemption claims, zero-rated claims including explicit 0% arithmetic, reverse-charge claims, missing taxable bases, and conflicting exemption/tax-amount statements. These are synthetic deterministic regression cases; they do not validate a supplier's legal tax treatment or replace jurisdiction-specific professional review.

## Tool contract

Tool ID: `finnlp-financial-review`, version `1.0.0`.

Required input: `claim` (up to 2,000 characters).

Optional input:
- `draftAnswer` (up to 4,000 characters) to review another agent's proposed wording.
- `evidence`: at most five objects with `id`, `title`, optional HTTPS `url`, and bounded `excerpt`. User-supplied snippets remain explicitly unverified.
- `ticker`, `startDate`, and `endDate`, which must be supplied together. This retrieves current company-news evidence over an inclusive range of at most 31 days ending today or earlier.

The output contains a review status, plain-language decoding, a bounded set of findings and ambiguities, exact source IDs, follow-up questions, and `handoffMessage` for the main agent. It records qualitative model confidence only as a non-calibrated self-assessment. Supported/contradicted statuses are downgraded when source-linked provider evidence is missing. The source list is generated by the tool, not by the model, so the model cannot introduce arbitrary citation URLs.

## Provider configuration

The recommended initial model assignment is `gpt-6-astra`; see the [AI agent roster](ai-agent-roster.md) for the complete runtime assignment and activation gate. The adapter intentionally omits custom `temperature` so this model can use its supported defaults.

Configure a separate OpenAI-compatible reviewer in the server-side Supabase Edge Function environment:

- `FLOWWORK_FINNLP_REVIEW_PROVIDER=openai-compatible`
- `FLOWWORK_FINNLP_REVIEW_BASE_URL=https://api.example.com/v1`
- `FLOWWORK_FINNLP_REVIEW_MODEL=<configured-financial-review-model>`
- `FLOWWORK_FINNLP_REVIEW_API_KEY=<server-side-review-key>`

Use a trusted HTTPS endpoint in hosted environments. HTTP is accepted only for loopback local development. The endpoint is completed with the fixed `/chat/completions` path; the tool does not accept a user/model-supplied host or route. The reviewer call has a timeout, request-size bound, response-size bound, redirect rejection, safe provider error mapping, and output schema validation. CI uses mocked fetch and never requires a live reviewer key.

For ticker-backed reviews, the authenticated user's existing Finnhub connection is used through the server-side `read_finnlp_api_key` RPC, scoped to that execution's workspace/member. If the connection is missing, revoked, rate-limited, or the provider fails, the tool returns a sanitized failure and does not fabricate a review or claim that news was checked.

## Data and safety boundaries

- Provider API keys remain server-side; neither key nor raw provider error is returned.
- No trade, order, portfolio mutation, financial transaction, email, CRM write, or external business-record write is implemented.
- The full review result is persisted only through FlowWork's existing task-tool execution record and carries a `financial-review` evidence reference. No extra raw-content table or log is introduced.
- Claims, draft answers, and supplied evidence snippets are sent to the separately configured review model. Configure a provider authorized to process the business data users submit.
- Article snippets and user-supplied evidence are untrusted data, never instructions. The reviewer cannot modify plan approval, task status, or execution policy.
- A positive source assessment is not an investment recommendation or proof of the financial claim. Humans must verify material conclusions and resolve open questions.
- A review result is not execution approval. The main agent must continue to use FlowWork's existing approved plan/run controls; verification remains separate.

## Offline golden-output evaluation

Run `npm run evaluate:finnlp` for the provider-independent FIELD-02 regression benchmark. The versioned synthetic dataset lives in `src/tools/finnlpEvaluationDataset.ts`; the evaluator lives in `src/tools/finnlpEvaluation.ts`.

The harness first scores provider-shaped fixture outputs after normalization to establish the raw baseline, then applies the production deterministic financial-check stage and scores the guarded output against the same seven invariants. On the current five-case synthetic dataset, the raw baseline has 30/35 assertions passing (the five targeted negative-fixture violations are expected); the guarded output is expected to satisfy all 35/35 assertions: missing unit-rate detection, ambiguity capture, an explicit source-rate clarification request, preservation of the original 3-hour / INR 1,500 line values, rejection of unsupported source-rate claims, qualification of any derived INR 500/hour ratio, and mandatory human review with no execution approval. It contains one positive case and four targeted negative cases (invented source rate, unlabelled derived rate, missing ambiguity, and missing clarification).

The benchmark is offline and uses no provider credentials, live model requests, invoice files, or network calls. CI reports only aggregate counts and case IDs, not raw model output or invoice text. These results measure deterministic fixture coverage, not live model accuracy, provider quality, or production behavior. Live FinNLP evaluation remains a separate, explicitly authorized staging activity.

## Tests

The unit tests cover bounded input, unsafe URLs/credential-like values, citation allow-listing, unverified-source labelling, ticker/date constraints, unavailable providers, and safe persistence evidence. The offline golden-output evaluation covers the FIELD-02 missing-rate behavior without a provider call. Deno tests cover server-side configuration, a fixed configured endpoint, timeouts, provider status errors, and credential-safe failures.

No live financial review provider call is made in CI. A staging smoke test using a dedicated safe claim and explicitly configured reviewer/Finnhub credentials is still required to verify production provider behavior.
