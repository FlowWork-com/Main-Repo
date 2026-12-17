begin;

alter table public.provider_call_metrics
  add column preparation_duration_ms integer
    check (preparation_duration_ms is null or preparation_duration_ms between 0 and 600000),
  add column tool_execution_duration_ms integer
    check (tool_execution_duration_ms is null or tool_execution_duration_ms between 0 and 600000);

grant select on public.provider_call_metrics to authenticated;

create policy "workspace members can read provider call metrics"
  on public.provider_call_metrics for select to authenticated
  using (public.is_workspace_member(workspace_id));

commit;
