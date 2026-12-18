-- Two-way external task API. Run as the database owner (postgres), after 001 and 003.
--
-- The login role `intake_writer` still gets no table privileges. Everything it
-- can do is EXECUTE on the functions in this schema, and each function works
-- only on the rows of the source whose key was presented.
--
--   intake.task_state       what an external source may read about its own tasks.
--                           Written only by scout-api, from a fixed list of fields.
--   intake.task_events      status changes of those tasks and ticked points (work times, webhook outbox).
--   intake.change_requests  changes asked by the source; scout-api applies them.

alter table intake.sources add column if not exists display_name       text    not null default '';
alter table intake.sources add column if not exists allowed_shops      jsonb   not null default '[]'::jsonb;
alter table intake.sources add column if not exists allowed_task_types jsonb   not null default '[]'::jsonb;
alter table intake.sources add column if not exists expose_comments    boolean not null default false;
alter table intake.sources add column if not exists webhook_url        text;
alter table intake.sources add column if not exists webhook_secret     text;
-- Changes (edit, deadline, priority, comment, cancel, approve, close, reopen, close a point) a source may ask for in 24 hours.
alter table intake.sources add column if not exists daily_change_limit integer not null default 1000;
-- Whether the source is also told when one point of a task is ticked or unticked
-- (webhook message "task.subtask_changed"). Off until its receiver expects that message.
alter table intake.sources add column if not exists subtask_events     boolean not null default false;

create table if not exists intake.task_state (
  task_id      text primary key,
  source       text not null references intake.sources (source),
  external_id  text,
  status       text not null default '',
  state        jsonb not null,
  row_version  bigint not null default 0,
  updated_at   timestamptz not null default now()
);
create index if not exists task_state_source_updated on intake.task_state (source, updated_at, task_id);
create index if not exists task_state_source_external on intake.task_state (source, external_id) where external_id is not null;

create table if not exists intake.task_events (
  id               bigserial primary key,
  task_id          text not null,
  source           text not null references intake.sources (source),
  from_status      text not null default '',
  to_status        text not null,
  at               timestamptz not null default now(),
  delivered_at     timestamptz,
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_error       text
);
-- 'status': the task moved from from_status to to_status. 'subtask': one point was
-- ticked or unticked; to_status is the task's status then and detail holds the point.
alter table intake.task_events add column if not exists kind   text not null default 'status';
alter table intake.task_events add column if not exists detail jsonb;
create index if not exists task_events_undelivered on intake.task_events (next_attempt_at) where delivered_at is null;
create index if not exists task_events_task on intake.task_events (task_id, id);

create table if not exists intake.change_requests (
  seq           bigserial primary key,
  source        text not null references intake.sources (source),
  task_id       text not null,
  change        jsonb not null,
  remote_ip     text,
  status        text not null default 'pending' check (status in ('pending', 'done', 'rejected', 'failed')),
  attempts      integer not null default 0,
  error         text,
  created_at    timestamptz not null default now(),
  processed_at  timestamptz
);
create index if not exists change_requests_pending on intake.change_requests (seq) where status = 'pending';
create index if not exists change_requests_source_created on intake.change_requests (source, created_at);
create index if not exists change_requests_task on intake.change_requests (task_id);

revoke all on all tables in schema intake from public;
revoke all on all sequences in schema intake from public;

-- The active source for a key hash, or null.
create or replace function intake.source_for_key(p_key_sha256 text) returns intake.sources
language sql stable security definer set search_path = pg_catalog, intake
as $$
  select s from intake.sources s
   where p_key_sha256 ~ '^[0-9a-f]{64}$' and s.key_sha256 = p_key_sha256 and s.active
$$;
revoke all on function intake.source_for_key(text) from public;

-- The values a source may use for one option. A list holding "*" means: whatever
-- the application itself currently offers (the `shops` or `taskTypes` list), so a
-- value added in the application is usable without touching this table.
create or replace function intake.allowed_values(p_list jsonb, p_app_list text) returns jsonb
language sql stable security definer set search_path = pg_catalog, intake
as $$
  select case
    when p_list @> '"*"'::jsonb then coalesce(
      (select a.data from public.app_data a where a.id = p_app_list and jsonb_typeof(a.data) = 'array'),
      '[]'::jsonb)
    else p_list
  end
$$;
revoke all on function intake.allowed_values(jsonb, text) from public;

-- Name of the first field of a task payload that the source may not use, or null.
create or replace function intake.option_problem(p_src intake.sources, p_payload jsonb) returns text
language sql stable security definer set search_path = pg_catalog, intake
as $$
  select case
    when coalesce(p_payload->>'shop', '') <> ''
         and not intake.allowed_values(p_src.allowed_shops, 'shops') @> to_jsonb(p_payload->>'shop') then 'shop'
    when coalesce(p_payload->>'task_type', '') <> ''
         and not intake.allowed_values(p_src.allowed_task_types, 'taskTypes') @> to_jsonb(p_payload->>'task_type') then 'task_type'
    else (
      -- A point of the task may name its own shop, from the same list.
      select 'subtasks[' || (s.ord - 1) || '].shop'
        from jsonb_array_elements(case when jsonb_typeof(p_payload->'subtasks') = 'array'
                                       then p_payload->'subtasks' else '[]'::jsonb end) with ordinality as s(value, ord)
       where jsonb_typeof(s.value) = 'object'
         and coalesce(s.value->>'shop', '') <> ''
         and not intake.allowed_values(p_src.allowed_shops, 'shops') @> to_jsonb(s.value->>'shop')
       order by s.ord
       limit 1)
  end
$$;
revoke all on function intake.option_problem(intake.sources, jsonb) from public;

-- Single task. The optional caller reference (p_client_ref) makes a resend safe:
-- the same reference returns the task created the first time.
create or replace function intake.submit_task(
  p_key_sha256 text,
  p_payload    jsonb,
  p_client_ref text,
  p_remote_ip  text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, intake
as $$
declare
  v_src      intake.sources;
  v_existing text;
  v_task_id  text;
  v_field    text;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  if p_payload is null
     or jsonb_typeof(p_payload) <> 'object'
     or octet_length(p_payload::text) > 16384
     or (p_client_ref is not null and p_client_ref !~ '^[A-Za-z0-9._:-]{1,64}$') then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;

  v_field := intake.option_problem(v_src, p_payload);
  if v_field is not null then
    return jsonb_build_object('result', 'invalid_option', 'source', v_src.source, 'field', v_field);
  end if;

  -- One submission at a time per source, so the counts below cannot be raced past.
  perform pg_advisory_xact_lock(hashtextextended('intake:' || v_src.source, 0));

  if p_client_ref is not null then
    select r.task_id into v_existing
      from intake.task_requests r
     where r.source = v_src.source and r.client_ref = p_client_ref;
    if found then
      return jsonb_build_object('result', 'duplicate', 'task_id', v_existing, 'source', v_src.source);
    end if;
  end if;

  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '1 minute') >= v_src.per_minute_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 60);
  end if;
  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '24 hours') >= v_src.daily_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 3600);
  end if;

  v_task_id := 'ext' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 20);
  insert into intake.task_requests (task_id, source, client_ref, payload, remote_ip)
  values (v_task_id, v_src.source, p_client_ref, p_payload, left(p_remote_ip, 64));

  return jsonb_build_object('result', 'accepted', 'task_id', v_task_id, 'source', v_src.source);
end;
$$;

-- Batch. All-or-nothing for errors. Each element may carry "external_id"; an
-- element whose reference already exists is not created again and its position
-- in the answer holds the existing task. Only new tasks count against the quotas.
create or replace function intake.submit_tasks(
  p_key_sha256 text,
  p_payloads   jsonb,
  p_remote_ip  text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, intake
as $$
declare
  v_src    intake.sources;
  v_n      integer;
  v_new    integer;
  v_max    integer;
  v_field  text;
  v_items  jsonb;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  if p_payloads is null or jsonb_typeof(p_payloads) <> 'array' then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;
  v_n := jsonb_array_length(p_payloads);
  if v_n < 1 or v_n > 50
     or exists (select 1 from jsonb_array_elements(p_payloads) as e(value)
                 where jsonb_typeof(e.value) <> 'object'
                    or octet_length(e.value::text) > 16384
                    or (e.value ? 'external_id' and coalesce(e.value->>'external_id', '') !~ '^[A-Za-z0-9._:-]{1,64}$'))
     or (select count(*) <> count(distinct e.value->>'external_id')
           from jsonb_array_elements(p_payloads) as e(value) where e.value ? 'external_id') then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;

  select 'tasks[' || (e.ord - 1) || '].' || intake.option_problem(v_src, e.value) into v_field
    from jsonb_array_elements(p_payloads) with ordinality as e(value, ord)
   where intake.option_problem(v_src, e.value) is not null
   order by e.ord limit 1;
  if v_field is not null then
    return jsonb_build_object('result', 'invalid_option', 'source', v_src.source, 'field', v_field);
  end if;

  v_max := least(50, v_src.per_minute_limit, v_src.daily_limit);
  if v_n > v_max then
    return jsonb_build_object('result', 'batch_too_large', 'source', v_src.source, 'max', v_max);
  end if;

  -- Same lock as submit_task, so single and batch submissions share the counts.
  perform pg_advisory_xact_lock(hashtextextended('intake:' || v_src.source, 0));

  select count(*) into v_new
    from jsonb_array_elements(p_payloads) as e(value)
   where not exists (select 1 from intake.task_requests r
                      where r.source = v_src.source and r.client_ref = e.value->>'external_id');

  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '1 minute') + v_new > v_src.per_minute_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 60);
  end if;
  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '24 hours') + v_new > v_src.daily_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 3600);
  end if;

  with numbered as (
    select e.value - 'external_id' as payload, e.value->>'external_id' as ref, e.ord,
           'ext' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 20) as new_id,
           (select r.task_id from intake.task_requests r
             where r.source = v_src.source and r.client_ref = e.value->>'external_id') as existing_id
      from jsonb_array_elements(p_payloads) with ordinality as e(value, ord)
  ), inserted as (
    insert into intake.task_requests (task_id, source, client_ref, payload, remote_ip)
    select n.new_id, v_src.source, n.ref, n.payload, left(p_remote_ip, 64)
      from numbered n
     where n.existing_id is null
     order by n.ord
    returning task_id
  )
  select jsonb_agg(jsonb_build_object('id', coalesce(n.existing_id, n.new_id), 'duplicate', n.existing_id is not null) order by n.ord)
    into v_items
    from numbered n left join inserted i on i.task_id = n.new_id;

  return jsonb_build_object(
    'result', 'accepted',
    'task_ids', (select jsonb_agg(x->'id') from jsonb_array_elements(v_items) x),
    'duplicates', (select count(*) from jsonb_array_elements(v_items) x where (x->>'duplicate')::boolean),
    'source', v_src.source);
end;
$$;

-- One task of the calling source, by its id or by the caller's own reference.
create or replace function intake.get_task(p_key_sha256 text, p_ref text) returns jsonb
language plpgsql stable
security definer
set search_path = pg_catalog, intake
as $$
declare
  v_src   intake.sources;
  v_state jsonb;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;
  if p_ref is null or p_ref !~ '^[A-Za-z0-9._:-]{1,64}$' then
    return jsonb_build_object('result', 'not_found', 'source', v_src.source);
  end if;
  select s.state into v_state
    from intake.task_state s
   where s.source = v_src.source and (s.task_id = p_ref or s.external_id = p_ref)
   order by (s.task_id = p_ref) desc
   limit 1;
  if v_state is null then
    -- Accepted a moment ago and not turned into a task yet.
    if exists (select 1 from intake.task_requests r
                where r.source = v_src.source and (r.task_id = p_ref or r.client_ref = p_ref) and r.status = 'pending') then
      return jsonb_build_object('result', 'pending', 'source', v_src.source);
    end if;
    return jsonb_build_object('result', 'not_found', 'source', v_src.source);
  end if;
  return jsonb_build_object('result', 'ok', 'source', v_src.source, 'task', v_state);
end;
$$;

-- Tasks of the calling source, oldest change first, so a caller can follow
-- changes with updated_since or walk everything with the cursor.
create or replace function intake.list_tasks(
  p_key_sha256    text,
  p_status        text,
  p_updated_since timestamptz,
  p_cursor        text,
  p_limit         integer
) returns jsonb
language plpgsql stable
security definer
set search_path = pg_catalog, intake
set timezone = 'UTC'
as $$
declare
  v_src      intake.sources;
  v_limit    integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_after_at timestamptz;
  v_after_id text;
  v_rows     jsonb;
  v_count    integer;
  v_next     text;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;
  if p_cursor is not null then
    if p_cursor !~ '^[0-9]{20}_ext[0-9a-f]{20}$' then
      return jsonb_build_object('result', 'invalid_cursor', 'source', v_src.source);
    end if;
    v_after_at := to_timestamp(split_part(p_cursor, '_', 1), 'YYYYMMDDHH24MISSUS');
    v_after_id := split_part(p_cursor, '_', 2);
  end if;

  select jsonb_agg(t.state order by t.updated_at, t.task_id),
         count(*),
         (array_agg(to_char(t.updated_at, 'YYYYMMDDHH24MISSUS') || '_' || t.task_id order by t.updated_at desc, t.task_id desc))[1]
    into v_rows, v_count, v_next
    from (
      select s.state, s.updated_at, s.task_id
        from intake.task_state s
       where s.source = v_src.source
         and (p_status is null or s.status = p_status)
         and (p_updated_since is null or s.updated_at >= p_updated_since)
         and (v_after_at is null or (s.updated_at, s.task_id) > (v_after_at, v_after_id))
       order by s.updated_at, s.task_id
       limit v_limit
    ) t;

  return jsonb_build_object(
    'result', 'ok',
    'source', v_src.source,
    'tasks', coalesce(v_rows, '[]'::jsonb),
    'next_cursor', case when v_count = v_limit then v_next end);
end;
$$;

-- The values the calling source may use when it creates a task.
create or replace function intake.list_options(p_key_sha256 text) returns jsonb
language plpgsql stable
security definer
set search_path = pg_catalog, intake
as $$
declare
  v_src intake.sources;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;
  return jsonb_build_object('result', 'ok', 'source', v_src.source,
    'shops', intake.allowed_values(v_src.allowed_shops, 'shops'),
    'task_types', intake.allowed_values(v_src.allowed_task_types, 'taskTypes'));
end;
$$;

-- A change to one of the source's own tasks. It is queued; scout-api applies it.
create or replace function intake.submit_change(
  p_key_sha256 text,
  p_ref        text,
  p_change     jsonb,
  p_remote_ip  text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, intake
as $$
declare
  v_src     intake.sources;
  v_task_id text;
  v_seq     bigint;
  v_field   text;
  v_status  text;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;
  if p_change is null or jsonb_typeof(p_change) <> 'object' or octet_length(p_change::text) > 16384
     or coalesce(p_change->>'kind', '') not in ('update', 'comment', 'cancel', 'approve', 'status', 'subtask') then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;
  -- The statuses a caller sets itself: "Done" closes its own task and
  -- "In Progress" reopens a closed one, with the reason in the comment.
  if p_change->>'kind' = 'status' and (
       coalesce(p_change->>'status', '') not in ('Done', 'In Progress')
       or (p_change->>'status' = 'In Progress' and btrim(coalesce(p_change->>'comment', '')) = '')) then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;
  -- Closing one point of the task, named by its id.
  if p_change->>'kind' = 'subtask' and (
       coalesce(p_change->>'subtask_id', '') !~ '^[A-Za-z0-9_-]{1,40}$'
       or p_change->'done' is distinct from 'true'::jsonb) then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;
  if p_ref is null or p_ref !~ '^[A-Za-z0-9._:-]{1,64}$' then
    return jsonb_build_object('result', 'not_found', 'source', v_src.source);
  end if;

  select r.task_id into v_task_id
    from intake.task_requests r
   where r.source = v_src.source and (r.task_id = p_ref or r.client_ref = p_ref)
   order by (r.task_id = p_ref) desc
   limit 1;
  if v_task_id is null then
    return jsonb_build_object('result', 'not_found', 'source', v_src.source);
  end if;

  perform pg_advisory_xact_lock(hashtextextended('intake:' || v_src.source, 0));
  if (select count(*) from intake.change_requests c
       where c.source = v_src.source and c.created_at > now() - interval '1 minute') >= v_src.per_minute_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 60);
  end if;
  if (select count(*) from intake.change_requests c
       where c.source = v_src.source and c.created_at > now() - interval '24 hours') >= v_src.daily_change_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 3600);
  end if;
  -- What the task asks for (title, description, links, shop, task type, subtasks) can be
  -- replaced only while it waits in "To Do"; after someone picked it up the
  -- request stays as it was. Deadline and priority alone can change at any time.
  if p_change->>'kind' = 'update'
     and p_change ?| array['title', 'description', 'links', 'shop', 'task_type', 'subtasks'] then
    v_field := intake.option_problem(v_src, p_change);
    if v_field is not null then
      return jsonb_build_object('result', 'invalid_option', 'source', v_src.source, 'field', v_field);
    end if;
    select st.status into v_status from intake.task_state st where st.task_id = v_task_id;
    if exists (select 1 from intake.change_requests c
                where c.task_id = v_task_id and c.status = 'pending' and c.change->>'kind' = 'cancel') then
      v_status := 'Anulat';
    end if;
    -- No copy yet means the task was accepted a moment ago and nobody has seen it.
    if v_status is not null and v_status <> 'To Do' then
      return jsonb_build_object('result', 'task_not_editable', 'source', v_src.source, 'status', v_status);
    end if;
  end if;
  -- A cancelled task cannot be approved, closed, reopened or have a point
  -- closed, and finished work cannot be cancelled. The copy in task_state can be
  -- a few seconds behind, so a cancel or a close that is still waiting to be
  -- applied counts as well.
  if p_change->>'kind' in ('approve', 'status', 'subtask') and (
       exists (select 1 from intake.task_state st
                where st.task_id = v_task_id and (st.status = 'Anulat' or st.state->>'cancelled' = 'true'))
       or exists (select 1 from intake.change_requests c
                   where c.task_id = v_task_id and c.status = 'pending' and c.change->>'kind' = 'cancel')) then
    return jsonb_build_object('result', 'task_cancelled', 'source', v_src.source);
  end if;
  if p_change->>'kind' = 'cancel' and (
       exists (select 1 from intake.task_state st where st.task_id = v_task_id and st.status = 'Done')
       or exists (select 1 from intake.change_requests c
                   where c.task_id = v_task_id and c.status = 'pending'
                     and c.change->>'kind' = 'status' and c.change->>'status' = 'Done')) then
    return jsonb_build_object('result', 'task_done', 'source', v_src.source);
  end if;
  -- Every change can add a comment to the task, so one task takes a bounded
  -- number of them over its whole life; refused ones do not count.
  if (select count(*) from intake.change_requests c
       where c.task_id = v_task_id and c.status in ('pending', 'done')) >= 500 then
    return jsonb_build_object('result', 'task_change_limit', 'source', v_src.source, 'max', 500);
  end if;

  insert into intake.change_requests (source, task_id, change, remote_ip)
  values (v_src.source, v_task_id, p_change, left(p_remote_ip, 64))
  returning seq into v_seq;

  return jsonb_build_object('result', 'accepted', 'source', v_src.source, 'task_id', v_task_id, 'change_id', v_seq);
end;
$$;

-- What happened to a change this key queued. An edit request waits on this, so
-- the caller hears in the same answer whether the edit was applied.
create or replace function intake.change_outcome(p_key_sha256 text, p_change_id bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, intake
as $$
declare
  v_src intake.sources;
  v_row jsonb;
begin
  v_src := intake.source_for_key(p_key_sha256);
  if v_src.source is null then
    return jsonb_build_object('result', 'invalid_key');
  end if;
  select jsonb_build_object('result', 'ok', 'status', c.status, 'error', c.error,
                            -- The status as the application has it now; the read copy can be a moment behind.
                            'task_status', coalesce(
                              (select a.data->>'status' from public.app_data a where a.id = 'task_' || c.task_id),
                              (select st.status from intake.task_state st where st.task_id = c.task_id)))
    into v_row
    from intake.change_requests c
   where c.seq = p_change_id and c.source = v_src.source;
  return coalesce(v_row, jsonb_build_object('result', 'not_found'));
end;
$$;

revoke all on function intake.submit_task(text, jsonb, text, text) from public;
revoke all on function intake.submit_tasks(text, jsonb, text) from public;
revoke all on function intake.get_task(text, text) from public;
revoke all on function intake.list_tasks(text, text, timestamptz, text, integer) from public;
revoke all on function intake.list_options(text) from public;
revoke all on function intake.submit_change(text, text, jsonb, text) from public;
revoke all on function intake.change_outcome(text, bigint) from public;

grant execute on function intake.submit_task(text, jsonb, text, text) to intake_writer;
grant execute on function intake.submit_tasks(text, jsonb, text) to intake_writer;
grant execute on function intake.get_task(text, text) to intake_writer;
grant execute on function intake.list_tasks(text, text, timestamptz, text, integer) to intake_writer;
grant execute on function intake.list_options(text) to intake_writer;
grant execute on function intake.submit_change(text, text, jsonb, text) to intake_writer;
grant execute on function intake.change_outcome(text, bigint) to intake_writer;
