begin;

create or replace function public.workflow_clarification_answer_matches_amount(
  p_answer text,
  p_condition jsonb
)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog, public, pg_temp
as $
declare
  v_currency text;
  v_amount text;
  v_normalized_answer text;
begin
  if p_condition is null then
    return true;
  end if;
  if jsonb_typeof(p_condition) is distinct from 'object'
    or coalesce(p_condition->>'currency', '') !~ '^[A-Z]{3}create or replace function public.decide_workflow_plan_clarification(
  p_plan_id uuid,
  p_clarification_id text,
  p_decision text,
  p_answer text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_answer text := nullif(trim(coalesce(p_answer, '')), '');
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null
    or p_clarification_id is null
    or char_length(trim(p_clarification_id)) not between 1 and 80
    or p_decision is null
    or p_decision not in ('answered', 'ignored')
    or (p_decision = 'answered' and (v_answer is null or char_length(v_answer) > 2000))
    or (p_decision = 'ignored' and v_answer is not null) then
    raise exception 'A valid clarification decision is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be edited before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array'
    or not exists (
      select 1
      from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
      where item.value->>'id' = p_clarification_id
    ) then
    raise exception 'Clarification was not found on this plan.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and nullif(item.value->>'dependsOn', '') is not null
      and not exists (
        select 1
        from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
        where parent.value->>'id' = item.value->>'dependsOn'
          and parent.value->>'decision' = 'answered'
      )
  ) then
    raise exception 'A dependent clarification is available only after its prerequisite is answered.'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and item.value->'dependsOnAmount' is not null
      and not exists (
        select 1
        from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
        where parent.value->>'id' = item.value->>'dependsOn'
          and parent.value->>'decision' = 'answered'
          and public.workflow_clarification_answer_matches_amount(
            parent.value->>'answer', item.value->'dependsOnAmount'
          )
      )
  ) then
    raise exception 'A conditional clarification is available only when its prerequisite confirms the required amount.'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and coalesce((item.value->>'applied')::boolean, false)
  ) then
    raise exception 'Applied clarification decisions cannot be changed.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        case
          when item.value->>'id' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', p_decision,
              'answer', v_answer,
              'applied', false,
              'appliedAt', null
            )
          when item.value->>'dependsOn' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', 'pending',
              'answer', null,
              'applied', false,
              'appliedAt', null
            )
          else item.value
        end
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.apply_workflow_plan_clarifications(
  p_plan_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_applied_at text := clock_timestamp()::text;
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null then
    raise exception 'A valid plan is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be applied before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array' then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if jsonb_array_length(v_plan.plan->'clarifications') = 0 then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
      and not (
        nullif(item.value->>'dependsOn', '') is not null
        and exists (
          select 1
          from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
          where parent.value->>'id' = item.value->>'dependsOn'
            and (
              parent.value->>'decision' = 'ignored'
              or (
                item.value->'dependsOnAmount' is not null
                and parent.value->>'decision' = 'answered'
                and not public.workflow_clarification_answer_matches_amount(
                  parent.value->>'answer', item.value->'dependsOnAmount'
                )
              )
            )
        )
      )
  ) then
    raise exception 'Every active clarification must be answered or ignored before applying decisions.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        (
          case
            when nullif(item.value->>'dependsOn', '') is not null
              and exists (
                select 1
                from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
                where parent.value->>'id' = item.value->>'dependsOn'
                  and (
                    parent.value->>'decision' = 'ignored'
                    or (
                      item.value->'dependsOnAmount' is not null
                      and parent.value->>'decision' = 'answered'
                      and not public.workflow_clarification_answer_matches_amount(
                        parent.value->>'answer', item.value->'dependsOnAmount'
                      )
                    )
                  )
              )
            then item.value || jsonb_build_object('decision', 'ignored', 'answer', null)
            else item.value
          end
        ) || jsonb_build_object(
          'applied', true,
          'appliedAt', coalesce(item.value->>'appliedAt', v_applied_at)
        )
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.enforce_workflow_plan_clarifications_before_accept()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.decision = 'accepted'
    and old.decision is distinct from 'accepted'
    and jsonb_typeof(new.plan->'clarifications') = 'array'
    and exists (
      select 1
      from jsonb_array_elements(new.plan->'clarifications') as item(value)
      where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
        or coalesce((item.value->>'applied')::boolean, false) is not true
    ) then
    raise exception 'Plan clarifications must be applied before acceptance.'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

drop trigger if exists workflow_plans_require_applied_clarifications on public.workflow_plans;

create trigger workflow_plans_require_applied_clarifications
before update of decision on public.workflow_plans
for each row
execute function public.enforce_workflow_plan_clarifications_before_accept();

revoke all on function public.enforce_workflow_plan_clarifications_before_accept()
  from public, anon, authenticated;
revoke all on function public.workflow_clarification_answer_matches_amount(text, jsonb)
  from public, anon, authenticated;

revoke all on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  from public, anon;
revoke all on function public.apply_workflow_plan_clarifications(uuid)
  from public, anon;
grant execute on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  to authenticated;
grant execute on function public.apply_workflow_plan_clarifications(uuid)
  to authenticated;

commit;

    or jsonb_typeof(p_condition->'amount') is distinct from 'number'
    or (p_condition->>'amount')::numeric <= 0 then
    return false;
  end if;

  v_currency := p_condition->>'currency';
  v_amount := regexp_replace(p_condition->>'amount', '(\.0+)create or replace function public.decide_workflow_plan_clarification(
  p_plan_id uuid,
  p_clarification_id text,
  p_decision text,
  p_answer text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_answer text := nullif(trim(coalesce(p_answer, '')), '');
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null
    or p_clarification_id is null
    or char_length(trim(p_clarification_id)) not between 1 and 80
    or p_decision is null
    or p_decision not in ('answered', 'ignored')
    or (p_decision = 'answered' and (v_answer is null or char_length(v_answer) > 2000))
    or (p_decision = 'ignored' and v_answer is not null) then
    raise exception 'A valid clarification decision is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be edited before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array'
    or not exists (
      select 1
      from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
      where item.value->>'id' = p_clarification_id
    ) then
    raise exception 'Clarification was not found on this plan.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and nullif(item.value->>'dependsOn', '') is not null
      and not exists (
        select 1
        from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
        where parent.value->>'id' = item.value->>'dependsOn'
          and parent.value->>'decision' = 'answered'
      )
  ) then
    raise exception 'A dependent clarification is available only after its prerequisite is answered.'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and coalesce((item.value->>'applied')::boolean, false)
  ) then
    raise exception 'Applied clarification decisions cannot be changed.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        case
          when item.value->>'id' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', p_decision,
              'answer', v_answer,
              'applied', false,
              'appliedAt', null
            )
          when item.value->>'dependsOn' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', 'pending',
              'answer', null,
              'applied', false,
              'appliedAt', null
            )
          else item.value
        end
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.apply_workflow_plan_clarifications(
  p_plan_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_applied_at text := clock_timestamp()::text;
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null then
    raise exception 'A valid plan is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be applied before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array' then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if jsonb_array_length(v_plan.plan->'clarifications') = 0 then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
      and not (
        nullif(item.value->>'dependsOn', '') is not null
        and exists (
          select 1
          from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
          where parent.value->>'id' = item.value->>'dependsOn'
            and parent.value->>'decision' = 'ignored'
        )
      )
  ) then
    raise exception 'Every active clarification must be answered or ignored before applying decisions.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        (
          case
            when nullif(item.value->>'dependsOn', '') is not null
              and exists (
                select 1
                from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
                where parent.value->>'id' = item.value->>'dependsOn'
                  and parent.value->>'decision' = 'ignored'
              )
            then item.value || jsonb_build_object('decision', 'ignored', 'answer', null)
            else item.value
          end
        ) || jsonb_build_object(
          'applied', true,
          'appliedAt', coalesce(item.value->>'appliedAt', v_applied_at)
        )
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.enforce_workflow_plan_clarifications_before_accept()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.decision = 'accepted'
    and old.decision is distinct from 'accepted'
    and jsonb_typeof(new.plan->'clarifications') = 'array'
    and exists (
      select 1
      from jsonb_array_elements(new.plan->'clarifications') as item(value)
      where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
        or coalesce((item.value->>'applied')::boolean, false) is not true
    ) then
    raise exception 'Plan clarifications must be applied before acceptance.'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

drop trigger if exists workflow_plans_require_applied_clarifications on public.workflow_plans;

create trigger workflow_plans_require_applied_clarifications
before update of decision on public.workflow_plans
for each row
execute function public.enforce_workflow_plan_clarifications_before_accept();

revoke all on function public.enforce_workflow_plan_clarifications_before_accept()
  from public, anon, authenticated;

revoke all on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  from public, anon;
revoke all on function public.apply_workflow_plan_clarifications(uuid)
  from public, anon;
grant execute on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  to authenticated;
grant execute on function public.apply_workflow_plan_clarifications(uuid)
  to authenticated;

commit;
, '');
  v_normalized_answer := regexp_replace(coalesce(p_answer, ''), '[,[:space:]]', '', 'g');

  if v_currency = 'INR' then
    if v_normalized_answer !~ '(^|[^A-Za-z])INR([^A-Za-z]|$)|₹' then
      return false;
    end if;
  elsif v_normalized_answer !~ ('(^|[^A-Za-z])' || v_currency || '([^A-Za-z]|$)') then
    return false;
  end if;

  return v_normalized_answer ~ (
    '(^|[^0-9.])' ||
    replace(v_amount, '.', '[.]') ||
    '([.]0{1,2})?([^0-9.]|$)'
  );
end;
$;

create or replace function public.decide_workflow_plan_clarification(
  p_plan_id uuid,
  p_clarification_id text,
  p_decision text,
  p_answer text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_answer text := nullif(trim(coalesce(p_answer, '')), '');
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null
    or p_clarification_id is null
    or char_length(trim(p_clarification_id)) not between 1 and 80
    or p_decision is null
    or p_decision not in ('answered', 'ignored')
    or (p_decision = 'answered' and (v_answer is null or char_length(v_answer) > 2000))
    or (p_decision = 'ignored' and v_answer is not null) then
    raise exception 'A valid clarification decision is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be edited before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array'
    or not exists (
      select 1
      from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
      where item.value->>'id' = p_clarification_id
    ) then
    raise exception 'Clarification was not found on this plan.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and nullif(item.value->>'dependsOn', '') is not null
      and not exists (
        select 1
        from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
        where parent.value->>'id' = item.value->>'dependsOn'
          and parent.value->>'decision' = 'answered'
      )
  ) then
    raise exception 'A dependent clarification is available only after its prerequisite is answered.'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where item.value->>'id' = p_clarification_id
      and coalesce((item.value->>'applied')::boolean, false)
  ) then
    raise exception 'Applied clarification decisions cannot be changed.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        case
          when item.value->>'id' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', p_decision,
              'answer', v_answer,
              'applied', false,
              'appliedAt', null
            )
          when item.value->>'dependsOn' = p_clarification_id then
            (item.value - 'appliedAt') || jsonb_build_object(
              'decision', 'pending',
              'answer', null,
              'applied', false,
              'appliedAt', null
            )
          else item.value
        end
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.apply_workflow_plan_clarifications(
  p_plan_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.workflow_plans%rowtype;
  v_task_status text;
  v_applied_at text := clock_timestamp()::text;
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_plan_id is null then
    raise exception 'A valid plan is required.' using errcode = '22023';
  end if;

  select p.* into v_plan
  from public.workflow_plans p
  where p.id = p_plan_id
  for update;
  if not found or not public.is_workspace_member(v_plan.workspace_id) then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;

  select t.status into v_task_status
  from public.tasks t
  where t.id = v_plan.task_id and t.workspace_id = v_plan.workspace_id
  for update;
  if not found then
    raise exception 'Plan access is required.' using errcode = '42501';
  end if;
  if v_plan.decision <> 'proposed' or v_task_status <> 'Planning' then
    raise exception 'Clarifications can only be applied before plan acceptance.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_plan.plan->'clarifications') is distinct from 'array' then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if jsonb_array_length(v_plan.plan->'clarifications') = 0 then
    raise exception 'This plan has no structured clarifications.' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_plan.plan->'clarifications') as item(value)
    where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
      and not (
        nullif(item.value->>'dependsOn', '') is not null
        and exists (
          select 1
          from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
          where parent.value->>'id' = item.value->>'dependsOn'
            and parent.value->>'decision' = 'ignored'
        )
      )
  ) then
    raise exception 'Every active clarification must be answered or ignored before applying decisions.' using errcode = '22023';
  end if;

  update public.workflow_plans p
  set plan = jsonb_set(
    p.plan,
    '{clarifications}',
    (
      select jsonb_agg(
        (
          case
            when nullif(item.value->>'dependsOn', '') is not null
              and exists (
                select 1
                from jsonb_array_elements(v_plan.plan->'clarifications') as parent(value)
                where parent.value->>'id' = item.value->>'dependsOn'
                  and parent.value->>'decision' = 'ignored'
              )
            then item.value || jsonb_build_object('decision', 'ignored', 'answer', null)
            else item.value
          end
        ) || jsonb_build_object(
          'applied', true,
          'appliedAt', coalesce(item.value->>'appliedAt', v_applied_at)
        )
        order by item.ordinality
      )
      from jsonb_array_elements(v_plan.plan->'clarifications')
        with ordinality as item(value, ordinality)
    ),
    true
  )
  where p.id = p_plan_id
  returning p.* into v_plan;

  return jsonb_build_object(
    'id', v_plan.id,
    'version', v_plan.version,
    'decision', v_plan.decision,
    'plan', v_plan.plan
  );
end;
$$;

create or replace function public.enforce_workflow_plan_clarifications_before_accept()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.decision = 'accepted'
    and old.decision is distinct from 'accepted'
    and jsonb_typeof(new.plan->'clarifications') = 'array'
    and exists (
      select 1
      from jsonb_array_elements(new.plan->'clarifications') as item(value)
      where coalesce(item.value->>'decision', 'pending') not in ('answered', 'ignored')
        or coalesce((item.value->>'applied')::boolean, false) is not true
    ) then
    raise exception 'Plan clarifications must be applied before acceptance.'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

drop trigger if exists workflow_plans_require_applied_clarifications on public.workflow_plans;

create trigger workflow_plans_require_applied_clarifications
before update of decision on public.workflow_plans
for each row
execute function public.enforce_workflow_plan_clarifications_before_accept();

revoke all on function public.enforce_workflow_plan_clarifications_before_accept()
  from public, anon, authenticated;

revoke all on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  from public, anon;
revoke all on function public.apply_workflow_plan_clarifications(uuid)
  from public, anon;
grant execute on function public.decide_workflow_plan_clarification(uuid, text, text, text)
  to authenticated;
grant execute on function public.apply_workflow_plan_clarifications(uuid)
  to authenticated;

commit;
