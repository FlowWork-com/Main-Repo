begin;

-- This migration tightens the invoice-file/task association without rewriting existing rows.
-- Fail closed before DDL if any existing association does not have matching ownership.
do $$
begin
  if exists (
    select 1
    from public.task_files f
    join public.tasks t on t.workspace_id = f.workspace_id and t.id = f.task_id
    where f.uploaded_by is distinct from t.owner_id
  ) then
    raise exception 'Cannot enforce task-file ownership: existing task_files rows have mismatched uploader and task owner. Review and explicitly resolve those rows before retrying.';
  end if;

  if exists (
    select 1
    from public.invoice_extraction_feedback f
    join public.tasks t on t.workspace_id = f.workspace_id and t.id = f.task_id
    where f.submitted_by is distinct from t.owner_id
  ) then
    raise exception 'Cannot enforce invoice-review ownership: existing feedback rows have mismatched submitter and task owner. Review and explicitly resolve those rows before retrying.';
  end if;
end;
$$;

-- Re-runs are safe only when an existing same-named constraint has the exact intended definition.
do $$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition
  from pg_constraint
  where conrelid = 'public.tasks'::regclass
    and conname = 'tasks_workspace_task_owner_key';
  if definition is null then
    alter table public.tasks
      add constraint tasks_workspace_task_owner_key unique (workspace_id, id, owner_id);
  elsif position('UNIQUE (workspace_id, id, owner_id)' in definition) = 0 then
    raise exception 'Constraint tasks_workspace_task_owner_key exists with an unexpected definition.';
  end if;

  select pg_get_constraintdef(oid) into definition
  from pg_constraint
  where conrelid = 'public.task_files'::regclass
    and conname = 'task_files_task_owner_fkey';
  if definition is null then
    alter table public.task_files
      add constraint task_files_task_owner_fkey
      foreign key (workspace_id, task_id, uploaded_by)
      references public.tasks (workspace_id, id, owner_id)
      on delete cascade;
  elsif position('FOREIGN KEY (workspace_id, task_id, uploaded_by) REFERENCES tasks(workspace_id, id, owner_id)' in definition) = 0 then
    raise exception 'Constraint task_files_task_owner_fkey exists with an unexpected definition.';
  end if;

  select pg_get_constraintdef(oid) into definition
  from pg_constraint
  where conrelid = 'public.invoice_extraction_feedback'::regclass
    and conname = 'invoice_feedback_task_owner_fkey';
  if definition is null then
    alter table public.invoice_extraction_feedback
      add constraint invoice_feedback_task_owner_fkey
      foreign key (workspace_id, task_id, submitted_by)
      references public.tasks (workspace_id, id, owner_id)
      on delete cascade;
  elsif position('FOREIGN KEY (workspace_id, task_id, submitted_by) REFERENCES tasks(workspace_id, id, owner_id)' in definition) = 0 then
    raise exception 'Constraint invoice_feedback_task_owner_fkey exists with an unexpected definition.';
  end if;
end;
$$;

create or replace function public.register_task_file(
  p_workspace_id uuid,
  p_task_id uuid,
  p_file_name text,
  p_storage_path text,
  p_content_type text
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, storage, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_task public.tasks%rowtype;
  v_object storage.objects%rowtype;
  v_folders text[];
  v_file_id uuid;
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for share;

  if not found
    or v_task.workspace_id is distinct from p_workspace_id
    or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(p_workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;

  if v_task.status is distinct from 'Planning' then
    raise exception 'Only Planning tasks accept attachments.' using errcode = '22023';
  end if;

  if p_file_name is null
    or char_length(trim(p_file_name)) not between 1 and 255
    or p_file_name ~ '[[:cntrl:]/]'
    or position(chr(92) in p_file_name) > 0
    or p_storage_path is null
    or p_content_type is null
    or lower(p_content_type) not in (
      'application/pdf',
      'text/plain',
      'text/csv',
      'text/tab-separated-values',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'image/jpeg',
      'image/png'
    ) then
    raise exception 'Invalid task file metadata.' using errcode = '22023';
  end if;

  if not (
    (p_file_name ~* '[.]pdf$' and lower(p_content_type) = 'application/pdf')
    or (p_file_name ~* '[.]txt$' and lower(p_content_type) = 'text/plain')
    or (p_file_name ~* '[.]csv$' and lower(p_content_type) = 'text/csv')
    or (p_file_name ~* '[.]tsv$' and lower(p_content_type) = 'text/tab-separated-values')
    or (p_file_name ~* '[.]xls$' and lower(p_content_type) = 'application/vnd.ms-excel')
    or (p_file_name ~* '[.]xlsx$' and lower(p_content_type) = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    or (p_file_name ~* '[.](jpg|jpeg)$' and lower(p_content_type) = 'image/jpeg')
    or (p_file_name ~* '[.]png$' and lower(p_content_type) = 'image/png')
  ) then
    raise exception 'Invalid task file metadata.' using errcode = '22023';
  end if;

  v_folders := storage.foldername(p_storage_path);
  if coalesce(array_length(v_folders, 1), 0) <> 3
    or v_folders[1] is distinct from p_workspace_id::text
    or v_folders[2] is distinct from p_task_id::text
    or v_folders[3] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or storage.filename(p_storage_path) is distinct from p_file_name then
    raise exception 'Invalid task file path.' using errcode = '22023';
  end if;

  select o.* into v_object
  from storage.objects o
  where o.bucket_id = 'workflow-files'
    and o.name = p_storage_path
    and o.owner_id = v_user_id::text;

  if not found then
    raise exception 'Uploaded task file not found or not owned by the uploader.' using errcode = '42501';
  end if;

  if lower(coalesce(v_object.metadata->>'mimetype', '')) is distinct from lower(p_content_type)
    or coalesce(v_object.metadata->>'size', '') !~ '^[0-9]+$'
    or (v_object.metadata->>'size')::bigint > 10485760 then
    raise exception 'Uploaded task file metadata is invalid.' using errcode = '22023';
  end if;

  insert into public.task_files (
    workspace_id, task_id, file_name, storage_path, content_type, uploaded_by
  ) values (
    p_workspace_id, p_task_id, p_file_name, p_storage_path, lower(p_content_type), v_user_id
  )
  returning id into v_file_id;

  return v_file_id;
end;
$$;

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'application/pdf')
    or (p_file_name ~* '[.]txt

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'text/plain')
    or (p_file_name ~* '[.]csv

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'text/csv')
    or (p_file_name ~* '[.]tsv

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'text/tab-separated-values')
    or (p_file_name ~* '[.]xls

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'application/vnd.ms-excel')
    or (p_file_name ~* '[.]xlsx

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    or (p_file_name ~* '[.](jpg|jpeg)

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'image/jpeg')
    or (p_file_name ~* '[.]png

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
 and lower(p_content_type) = 'image/png')
  ) then
    raise exception 'Invalid task file metadata.' using errcode = '22023';
  end if;

  v_folders := storage.foldername(p_storage_path);
  if coalesce(array_length(v_folders, 1), 0) <> 3
    or v_folders[1] is distinct from p_workspace_id::text
    or v_folders[2] is distinct from p_task_id::text
    or v_folders[3] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;

    or storage.filename(p_storage_path) is distinct from p_file_name then
    raise exception 'Invalid task file path.' using errcode = '22023';
  end if;

  select o.* into v_object
  from storage.objects o
  where o.bucket_id = 'workflow-files'
    and o.name = p_storage_path
    and o.owner_id = v_user_id::text;

  if not found then
    raise exception 'Uploaded task file not found or not owned by the uploader.' using errcode = '42501';
  end if;

  if lower(coalesce(v_object.metadata->>'mimetype', '')) is distinct from lower(p_content_type)
    or coalesce(v_object.metadata->>'size', '') !~ '^[0-9]+

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;

    or (v_object.metadata->>'size')::bigint > 10485760 then
    raise exception 'Uploaded task file metadata is invalid.' using errcode = '22023';
  end if;

  insert into public.task_files (
    workspace_id, task_id, file_name, storage_path, content_type, uploaded_by
  ) values (
    p_workspace_id, p_task_id, p_file_name, p_storage_path, lower(p_content_type), v_user_id
  )
  returning id into v_file_id;

  return v_file_id;
end;
$$;

create or replace function public.record_invoice_extraction_feedback(
  p_task_id uuid,
  p_execution_id uuid,
  p_file_id uuid,
  p_submission_id uuid,
  p_reviewed_values jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace_id uuid;
  v_execution public.task_tool_executions%rowtype;
  v_task public.tasks%rowtype;
  v_file public.task_files%rowtype;
  v_submission_fingerprint text;
  v_existing_fingerprint text;
  v_existing_submission_id uuid;
  v_existing_count integer := 0;
  v_key_count integer := 0;
  v_field text;
  v_field_json jsonb;
  v_extracted jsonb;
  v_confidence_json jsonb;
  v_confidence numeric;
  v_tool_version text;
  v_max_length integer;
  v_inserted_count integer := 0;
  v_required_fields constant text[] := array[
    'invoiceNumber', 'invoiceDate', 'vendor', 'description',
    'currency', 'subtotal', 'taxAmount', 'totalAmount'
  ];
begin
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  if p_task_id is null or p_execution_id is null or p_file_id is null
    or p_submission_id is null or p_reviewed_values is null
    or jsonb_typeof(p_reviewed_values) is distinct from 'object'
    or pg_column_size(p_reviewed_values) > 16384
    or public.tool_data_contains_credentials(p_reviewed_values) then
    raise exception 'Invalid invoice extraction review.' using errcode = '22023';
  end if;
  select count(*) into v_key_count from jsonb_object_keys(p_reviewed_values);
  if v_key_count <> 8
    or not (p_reviewed_values ?& v_required_fields)
    or exists (
      select 1 from jsonb_object_keys(p_reviewed_values) as keys(value)
      where not (keys.value = any(v_required_fields))
    ) then
    raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.tasks t
  where t.id = p_task_id
  for update;
  if not found or v_task.owner_id is distinct from v_user_id
    or not public.is_workspace_member(v_task.workspace_id) then
    raise exception 'Task access is required.' using errcode = '42501';
  end if;
  v_workspace_id := v_task.workspace_id;

  select e.* into v_execution
  from public.task_tool_executions e
  where e.workspace_id = v_workspace_id
    and e.task_id = p_task_id
    and e.execution_id = p_execution_id
    and e.tool_id = 'invoice-document-extract'
    and e.status = 'succeeded'
  for update;
  if not found
    or v_execution.input->>'fileId' is distinct from p_file_id::text
    or v_execution.output->>'fileId' is distinct from p_file_id::text
    or jsonb_typeof(v_execution.output->'fields') is distinct from 'object' then
    raise exception 'A successful invoice extraction for this file is required.' using errcode = '22023';
  end if;

  select f.* into v_file
  from public.task_files f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.id = p_file_id
    and f.uploaded_by = v_user_id
    and (
      (f.file_name ~* '[.]pdf$' and lower(coalesce(f.content_type, '')) = 'application/pdf')
      or (f.file_name ~* '[.](jpg|jpeg)$' and lower(coalesce(f.content_type, '')) = 'image/jpeg')
      or (f.file_name ~* '[.]png$' and lower(coalesce(f.content_type, '')) = 'image/png')
    );
  if not found then
    raise exception 'Invoice attachment access is required.' using errcode = '42501';
  end if;

  v_submission_fingerprint := encode(extensions.digest(p_reviewed_values::text, 'sha256'), 'hex');
  select count(*), min(f.submission_fingerprint), min(f.submission_id::text)::uuid
    into v_existing_count, v_existing_fingerprint, v_existing_submission_id
  from public.invoice_extraction_feedback f
  where f.workspace_id = v_workspace_id
    and f.task_id = p_task_id
    and f.execution_id = p_execution_id;

  if v_existing_count > 0 then
    if v_existing_count = 8
      and v_existing_submission_id = p_submission_id
      and v_existing_fingerprint = v_submission_fingerprint then
      return jsonb_build_object(
        'submissionId', p_submission_id,
        'recordedFieldCount', v_existing_count,
        'idempotentReplay', true
      );
    end if;
    if v_existing_submission_id = p_submission_id then
      raise exception 'Invoice feedback submission ID was reused with different values.' using errcode = '23505';
    end if;
    raise exception 'This invoice extraction has already been reviewed.' using errcode = '23505';
  end if;

  v_tool_version := v_execution.tool_version;
  foreach v_field in array v_required_fields loop
    v_field_json := v_execution.output->'fields'->v_field;
    if jsonb_typeof(v_field_json) is distinct from 'object'
      or jsonb_typeof(v_field_json->'value') not in ('string', 'number', 'null')
      or jsonb_typeof(v_field_json->'confidenceEstimate') is distinct from 'number' then
      raise exception 'The saved extraction contains an invalid field report.' using errcode = '22023';
    end if;

    v_extracted := v_field_json->'value';
    v_confidence_json := v_field_json->'confidenceEstimate';
    v_confidence := (v_confidence_json #>> '{}')::numeric;
    if v_confidence < 0 or v_confidence > 1 then
      raise exception 'The saved extraction contains invalid confidence.' using errcode = '22023';
    end if;

    v_field_json := p_reviewed_values->v_field;
    if v_field_json is null then
      raise exception 'All eight supported invoice fields must be reviewed.' using errcode = '22023';
    end if;

    if v_field in ('invoiceNumber', 'invoiceDate', 'vendor', 'description', 'currency') then
      if jsonb_typeof(v_field_json) not in ('string', 'null') then
        raise exception 'A reviewed invoice text field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'string' and char_length(v_field_json #>> '{}') > 500 then
        raise exception 'A reviewed invoice text field is too long.' using errcode = '22023';
      end if;
      if v_field = 'invoiceDate' and jsonb_typeof(v_field_json) = 'string' then
        if (v_field_json #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          raise exception 'Invoice date must use YYYY-MM-DD or be marked missing.' using errcode = '22023';
        end if;
        begin
          perform (v_field_json #>> '{}')::date;
        exception when others then
          raise exception 'Invoice date must be a valid calendar date or be marked missing.' using errcode = '22023';
        end;
      end if;
      if v_field = 'currency' and jsonb_typeof(v_field_json) = 'string'
        and (v_field_json #>> '{}') !~ '^[A-Za-z]{3}$' then
        raise exception 'Currency must be a three-letter code or be marked missing.' using errcode = '22023';
      end if;
    else
      if jsonb_typeof(v_field_json) not in ('number', 'null') then
        raise exception 'A reviewed invoice amount field has the wrong type.' using errcode = '22023';
      end if;
      if jsonb_typeof(v_field_json) = 'number'
        and abs((v_field_json #>> '{}')::numeric) > 1000000000000 then
        raise exception 'A reviewed invoice amount is out of range.' using errcode = '22023';
      end if;
    end if;

    insert into public.invoice_extraction_feedback (
      workspace_id, task_id, execution_id, file_id, submission_id,
      submission_fingerprint, field_name, extracted_value, reviewed_value,
      confidence_estimate, tool_version, is_correction, submitted_by
    ) values (
      v_workspace_id, p_task_id, p_execution_id, p_file_id, p_submission_id,
      v_submission_fingerprint, v_field, v_extracted, v_field_json,
      v_confidence, v_tool_version, v_extracted is distinct from v_field_json, v_user_id
    );
    v_inserted_count := v_inserted_count + 1;
  end loop;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'recordedFieldCount', v_inserted_count,
    'idempotentReplay', false
  );
end;
$$;

comment on constraint tasks_workspace_task_owner_key on public.tasks is
  'Target key for enforcing that uploaded invoice files and review submissions belong to the task owner.';
comment on constraint task_files_task_owner_fkey on public.task_files is
  'A task attachment uploader must own the task; prevents cross-user invoice/workbook associations.';
comment on constraint invoice_feedback_task_owner_fkey on public.invoice_extraction_feedback is
  'A human invoice-review submission must be made by the owner of the associated task.';

commit;
