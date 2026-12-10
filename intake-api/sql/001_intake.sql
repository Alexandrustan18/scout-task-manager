-- External task intake: a queue that the separate intake-api service can only
-- append to, through one function. Run as the database owner (postgres).
--
-- The login role `intake_writer` gets no table privileges at all. Its single
-- capability is EXECUTE on intake.submit_task, which checks the API key, the
-- quotas and the size, and appends one row to intake.task_requests.
-- scout-api (connected as postgres) reads that queue and creates the real task.
--
-- The role's password is NOT set here; it is set at deploy time.

create schema if not exists intake;
revoke all on schema intake from public;

create table if not exists intake.sources (
  source            text primary key check (source ~ '^[a-z0-9_-]{2,32}$'),
  key_sha256        text not null unique check (key_sha256 ~ '^[0-9a-f]{64}$'),
  assignee          text not null,
  title_prefix      text not null default '',
  tag               text not null default '',
  per_minute_limit  integer not null default 20 check (per_minute_limit > 0),
  daily_limit       integer not null default 300 check (daily_limit > 0),
  active            boolean not null default true,
  created_at        timestamptz not null default now()
);

create table if not exists intake.task_requests (
  seq           bigserial primary key,
  task_id       text not null unique,
  source        text not null references intake.sources (source),
  client_ref    text,
  payload       jsonb not null,
  remote_ip     text,
  status        text not null default 'pending' check (status in ('pending', 'done', 'rejected', 'failed')),
  attempts      integer not null default 0,
  error         text,
  created_at    timestamptz not null default now(),
  processed_at  timestamptz
);

create unique index if not exists task_requests_source_client_ref
  on intake.task_requests (source, client_ref) where client_ref is not null;
create index if not exists task_requests_pending
  on intake.task_requests (seq) where status = 'pending';
create index if not exists task_requests_source_created
  on intake.task_requests (source, created_at);

revoke all on all tables in schema intake from public;
revoke all on all sequences in schema intake from public;

-- Returns jsonb: {"result": "accepted" | "duplicate" | "invalid_key" |
-- "quota_exceeded" | "invalid_payload", "task_id", "source", "retry_after"}.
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
  v_src      intake.sources%rowtype;
  v_existing text;
  v_task_id  text;
begin
  if p_key_sha256 is null or p_key_sha256 !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  select * into v_src from intake.sources s where s.key_sha256 = p_key_sha256 and s.active;
  if not found then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  if p_payload is null
     or jsonb_typeof(p_payload) <> 'object'
     or octet_length(p_payload::text) > 16384
     or (p_client_ref is not null and p_client_ref !~ '^[A-Za-z0-9._:-]{1,64}$') then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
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

revoke all on function intake.submit_task(text, jsonb, text, text) from public;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'intake_writer') then
    create role intake_writer login noinherit connection limit 5;
  end if;
end
$$;

alter role intake_writer set statement_timeout = '5s';
alter role intake_writer set idle_in_transaction_session_timeout = '10s';
alter role intake_writer set search_path = pg_catalog;

grant usage on schema intake to intake_writer;
grant execute on function intake.submit_task(text, jsonb, text, text) to intake_writer;
