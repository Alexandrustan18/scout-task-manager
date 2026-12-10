-- Several tasks in one request. Run as the database owner (postgres), after 001.
--
-- intake.submit_tasks is the batch twin of intake.submit_task: same key check,
-- same quotas, same queue. A batch is all-or-nothing: either every task is
-- appended to intake.task_requests, in the order given, or none is.
--
-- Returns jsonb: {"result": "accepted" | "invalid_key" | "quota_exceeded" |
-- "batch_too_large" | "invalid_payload", "task_ids", "source", "retry_after", "max"}.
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
  v_src  intake.sources%rowtype;
  v_n    integer;
  v_max  integer;
  v_ids  text[];
begin
  if p_key_sha256 is null or p_key_sha256 !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  select * into v_src from intake.sources s where s.key_sha256 = p_key_sha256 and s.active;
  if not found then
    return jsonb_build_object('result', 'invalid_key');
  end if;

  if p_payloads is null or jsonb_typeof(p_payloads) <> 'array' then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;
  v_n := jsonb_array_length(p_payloads);
  if v_n < 1 or v_n > 50
     or exists (select 1 from jsonb_array_elements(p_payloads) as e(value)
                 where jsonb_typeof(e.value) <> 'object' or octet_length(e.value::text) > 16384) then
    return jsonb_build_object('result', 'invalid_payload', 'source', v_src.source);
  end if;

  -- A batch larger than the source's own limits could never be accepted;
  -- say so instead of asking the caller to retry forever.
  v_max := least(50, v_src.per_minute_limit, v_src.daily_limit);
  if v_n > v_max then
    return jsonb_build_object('result', 'batch_too_large', 'source', v_src.source, 'max', v_max);
  end if;

  -- Same lock as submit_task, so single and batch submissions share the counts.
  perform pg_advisory_xact_lock(hashtextextended('intake:' || v_src.source, 0));

  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '1 minute') + v_n > v_src.per_minute_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 60);
  end if;
  if (select count(*) from intake.task_requests r
       where r.source = v_src.source and r.created_at > now() - interval '24 hours') + v_n > v_src.daily_limit then
    return jsonb_build_object('result', 'quota_exceeded', 'source', v_src.source, 'retry_after', 3600);
  end if;

  with numbered as (
    select e.value as payload, e.ord,
           'ext' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 20) as task_id
      from jsonb_array_elements(p_payloads) with ordinality as e(value, ord)
  ), inserted as (
    insert into intake.task_requests (task_id, source, payload, remote_ip)
    select n.task_id, v_src.source, n.payload, left(p_remote_ip, 64)
      from numbered n
     order by n.ord
    returning task_id
  )
  select array_agg(n.task_id order by n.ord) into v_ids
    from numbered n join inserted i on i.task_id = n.task_id;

  return jsonb_build_object('result', 'accepted', 'task_ids', to_jsonb(v_ids), 'source', v_src.source);
end;
$$;

revoke all on function intake.submit_tasks(text, jsonb, text) from public;
grant execute on function intake.submit_tasks(text, jsonb, text) to intake_writer;
