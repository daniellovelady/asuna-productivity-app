-- Phase 3.0A executable integration (isolated Postgres only; NOT production).
-- psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/schedule_block_lifecycle_integration.sql

SET client_min_messages = warning;
SET statement_timeout = '60s';

CREATE OR REPLACE FUNCTION pg_temp.integration_set_auth(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user_id::text, true);
END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.integration_fail(p_message text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'integration_test_failure: %', p_message;
END;
$$;

\echo '=== catalog effective privileges ==='
DO $priv$
BEGIN
  IF has_column_privilege('authenticated', 'public.tasks', 'status', 'UPDATE') THEN
    PERFORM pg_temp.integration_fail('authenticated has UPDATE on tasks.status');
  END IF;
  IF has_column_privilege('authenticated', 'public.tasks', 'completed_at', 'UPDATE') THEN
    PERFORM pg_temp.integration_fail('authenticated has UPDATE on tasks.completed_at');
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.tasks', 'title', 'UPDATE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing UPDATE on tasks.title');
  END IF;
  IF has_table_privilege('authenticated', 'public.tasks', 'DELETE') THEN
    PERFORM pg_temp.integration_fail('authenticated has DELETE on tasks');
  END IF;
  IF has_table_privilege('authenticated', 'public.task_schedule_blocks', 'INSERT')
    OR has_table_privilege('authenticated', 'public.task_schedule_blocks', 'UPDATE') THEN
    PERFORM pg_temp.integration_fail('authenticated has direct DML on task_schedule_blocks');
  END IF;
  IF has_table_privilege('anon', 'public.task_schedule_blocks', 'INSERT')
    OR has_table_privilege('anon', 'public.task_schedule_blocks', 'UPDATE') THEN
    PERFORM pg_temp.integration_fail('anon has direct DML on task_schedule_blocks');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.create_schedule_block(uuid, uuid, timestamptz, timestamptz, text)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing create_schedule_block EXECUTE');
  END IF;
  IF has_function_privilege('anon', 'public.create_schedule_block(uuid, uuid, timestamptz, timestamptz, text)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('anon has create_schedule_block EXECUTE');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.update_schedule_block_time(uuid, timestamptz, timestamptz, text, timestamptz)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing update_schedule_block_time EXECUTE');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.cancel_schedule_block_user_unscheduled(uuid, timestamptz)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing cancel RPC EXECUTE');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.restore_user_unscheduled_schedule_block(uuid, timestamptz)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing restore RPC EXECUTE');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.complete_task_and_cancel_future_blocks(uuid, timestamptz)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing complete task RPC EXECUTE');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.delete_task_with_schedule_block_cleanup(uuid, timestamptz)', 'EXECUTE') THEN
    PERFORM pg_temp.integration_fail('authenticated missing delete task RPC EXECUTE');
  END IF;
END;
$priv$;

\echo '=== forged GUC + authenticated role: direct lifecycle bypass denied ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_rows int;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'priv', 'pending', 'medium');

  PERFORM set_config('asuna.task_lifecycle_write', '1', true);
  PERFORM set_config('asuna.schedule_block_rpc', '1', true);
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE public.tasks SET status = 'completed', completed_at = now() WHERE id = v_task;
    PERFORM pg_temp.integration_fail('direct status update succeeded');
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.tasks WHERE id = v_task;
    PERFORM pg_temp.integration_fail('direct delete succeeded');
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  SELECT count(*) INTO v_rows FROM public.tasks WHERE id = v_task AND status = 'pending';
  IF v_rows <> 1 THEN
    PERFORM pg_temp.integration_fail('task row mutated under privilege denial test');
  END IF;
END;
$t$;
ROLLBACK;

\echo '=== authenticated task create + lifecycle defaults ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_row public.tasks;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.tasks (id, user_id, title, description, priority)
  VALUES (v_task, v_user, 'Created', 'body', 'medium')
  RETURNING * INTO v_row;
  RESET ROLE;
  IF v_row.status IS DISTINCT FROM 'pending' OR v_row.completed_at IS NOT NULL THEN
    PERFORM pg_temp.integration_fail('insert lifecycle defaults wrong');
  END IF;
  IF v_row.created_at IS NULL OR v_row.updated_at IS NULL THEN
    PERFORM pg_temp.integration_fail('server timestamps missing on task insert');
  END IF;
END;
$t$;
ROLLBACK;

\echo '=== legitimate task edit + completion RPC ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_title text;
  v_updated timestamptz;
  v_completed public.tasks;
  v_rows int;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'Edit me', 'pending', 'medium');

  SET LOCAL ROLE authenticated;
  UPDATE public.tasks SET title = 'Edited', description = 'd', priority = 'high'::public.task_priority WHERE id = v_task;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RESET ROLE;
  IF v_rows <> 1 THEN PERFORM pg_temp.integration_fail('title update affected 0 rows'); END IF;

  SELECT title, updated_at INTO v_title, v_updated FROM public.tasks WHERE id = v_task;
  IF v_title <> 'Edited' THEN PERFORM pg_temp.integration_fail('title not persisted'); END IF;

  PERFORM pg_temp.integration_set_auth(v_user);
  v_completed := public.complete_task_and_cancel_future_blocks(v_task, v_updated);
  IF v_completed.status <> 'completed' OR v_completed.completed_at IS NULL THEN
    PERFORM pg_temp.integration_fail('complete RPC failed');
  END IF;
END;
$t$;
ROLLBACK;

\echo '=== conflicting canonical UUID payload ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_block uuid := gen_random_uuid();
  v_row public.task_schedule_blocks;
  v_saw boolean;
  v_start timestamptz;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'Uuid', 'pending', 'medium');
  PERFORM pg_temp.integration_set_auth(v_user);
  v_row := public.create_schedule_block(
    v_block, v_task,
    '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  v_start := v_row.scheduled_start_at;
  v_saw := false;
  BEGIN
    PERFORM public.create_schedule_block(
      v_block, v_task,
      '2026-08-01T18:00:00+00'::timestamptz, '2026-08-01T19:00:00+00'::timestamptz,
      'America/Chicago'
    );
    PERFORM pg_temp.integration_fail('conflicting canonical uuid create succeeded');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%schedule block id conflict%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('conflicting uuid not rejected'); END IF;
  SELECT scheduled_start_at INTO v_start FROM public.task_schedule_blocks WHERE id = v_block;
  IF v_start IS DISTINCT FROM v_row.scheduled_start_at THEN
    PERFORM pg_temp.integration_fail('block times changed on conflict attempt');
  END IF;
END;
$t$;
ROLLBACK;

\echo '=== schedule block lifecycle happy path + guards ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_done uuid := gen_random_uuid();
  v_block uuid := gen_random_uuid();
  v_row public.task_schedule_blocks;
  v_other_row public.task_schedule_blocks;
  v_moved public.task_schedule_blocks;
  v_cancelled public.task_schedule_blocks;
  v_restored public.task_schedule_blocks;
  v_ts timestamptz;
  v_saw boolean;
  v_cnt int;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO auth.users (id) VALUES (v_other);
  INSERT INTO public.tasks (id, user_id, title, status, priority) VALUES
    (v_task, v_user, 'Active', 'pending', 'medium'),
    (v_done, v_user, 'Done', 'completed', 'medium');

  PERFORM pg_temp.integration_set_auth(v_user);
  v_row := public.create_schedule_block(
    v_block, v_task,
    '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  IF v_row.task_title_snapshot <> 'Active' THEN
    PERFORM pg_temp.integration_fail('snapshot not taken from task title');
  END IF;

  v_saw := false;
  BEGIN
    PERFORM public.create_schedule_block(
      v_block, v_done,
      '2026-08-02T15:00:00+00'::timestamptz, '2026-08-02T16:00:00+00'::timestamptz,
      'America/Chicago'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%task is not eligible%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('completed task create should fail'); END IF;

  PERFORM pg_temp.integration_set_auth(v_other);
  v_saw := false;
  BEGIN
    PERFORM public.create_schedule_block(
      v_block, v_task,
      '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
      'America/Chicago'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%schedule block not found%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('cross-account uuid should not disclose'); END IF;

  PERFORM pg_temp.integration_set_auth(v_user);
  v_other_row := public.create_schedule_block(
    v_block, v_task,
    '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  IF v_other_row.id <> v_row.id THEN PERFORM pg_temp.integration_fail('idempotent retry returned different row'); END IF;

  v_ts := v_row.updated_at;
  v_moved := public.update_schedule_block_time(
    v_block,
    '2026-08-01T16:00:00+00'::timestamptz, '2026-08-01T17:00:00+00'::timestamptz,
    'America/Chicago', v_ts
  );
  IF v_moved.scheduled_start_at IS DISTINCT FROM '2026-08-01T16:00:00+00'::timestamptz THEN
    PERFORM pg_temp.integration_fail('move not persisted');
  END IF;

  v_ts := v_moved.updated_at;
  v_cancelled := public.cancel_schedule_block_user_unscheduled(v_block, v_ts);
  IF v_cancelled.status <> 'cancelled' OR v_cancelled.cancel_reason <> 'user_unscheduled' THEN
    PERFORM pg_temp.integration_fail('cancel state wrong');
  END IF;
  IF v_cancelled.task_id IS DISTINCT FROM v_task THEN
    PERFORM pg_temp.integration_fail('cancel changed task association');
  END IF;

  v_ts := v_cancelled.updated_at;
  v_restored := public.restore_user_unscheduled_schedule_block(v_block, v_ts);
  IF v_restored.status <> 'scheduled' THEN PERFORM pg_temp.integration_fail('restore failed'); END IF;

  v_ts := v_restored.updated_at;
  v_cancelled := public.cancel_schedule_block_user_unscheduled(v_block, v_ts);
  v_ts := v_cancelled.updated_at;

  SELECT updated_at INTO v_ts FROM public.tasks WHERE id = v_task;
  PERFORM public.complete_task_and_cancel_future_blocks(v_task, v_ts);

  v_saw := false;
  BEGIN
    PERFORM public.restore_user_unscheduled_schedule_block(v_block, v_cancelled.updated_at);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%cannot be restored%' OR SQLERRM LIKE '%update conflict%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('restore after task completion should fail'); END IF;

  SELECT count(*) INTO v_cnt FROM public.task_schedule_blocks WHERE id = v_block;
  IF v_cnt <> 1 THEN PERFORM pg_temp.integration_fail('block row missing after restore attempts'); END IF;
END;
$t$;
ROLLBACK;

\echo '=== canonical uuid conflict after cancel (state check) ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_block uuid := gen_random_uuid();
  v_row public.task_schedule_blocks;
  v_ts timestamptz;
  v_saw boolean;
  v_status public.schedule_block_status;
  v_reason public.schedule_block_cancel_reason;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'C', 'pending', 'medium');
  PERFORM pg_temp.integration_set_auth(v_user);
  v_row := public.create_schedule_block(
    v_block, v_task,
    '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  v_ts := v_row.updated_at;
  PERFORM public.cancel_schedule_block_user_unscheduled(v_block, v_ts);

  v_saw := false;
  BEGIN
    PERFORM public.create_schedule_block(
      v_block, v_task,
      '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
      'America/Chicago'
    );
    PERFORM pg_temp.integration_fail('create after cancel succeeded unexpectedly');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%schedule block id conflict%' THEN
      v_saw := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('did not observe id conflict'); END IF;

  SELECT status, cancel_reason INTO v_status, v_reason
  FROM public.task_schedule_blocks WHERE id = v_block;
  IF NOT FOUND THEN PERFORM pg_temp.integration_fail('cancelled block missing'); END IF;
  IF v_status <> 'cancelled' OR v_reason <> 'user_unscheduled' THEN
    PERFORM pg_temp.integration_fail('block mutated on conflict attempt');
  END IF;
END;
$t$;
ROLLBACK;

\echo '=== optimistic concurrency + cancel reason laundering ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_block uuid := gen_random_uuid();
  v_row public.task_schedule_blocks;
  v_ts timestamptz;
  v_saw boolean;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'Occ', 'pending', 'medium');
  PERFORM pg_temp.integration_set_auth(v_user);
  v_row := public.create_schedule_block(
    v_block, v_task,
    '2026-08-01T15:00:00+00'::timestamptz, '2026-08-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  v_ts := v_row.updated_at;
  v_saw := false;
  BEGIN
    PERFORM public.update_schedule_block_time(
      v_block,
      '2026-08-01T17:00:00+00'::timestamptz, '2026-08-01T18:00:00+00'::timestamptz,
      'America/Chicago', v_ts - interval '1 second'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%update conflict%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('stale updated_at should conflict'); END IF;

  PERFORM public.cancel_schedule_block_user_unscheduled(v_block, v_row.updated_at);
  v_saw := false;
  BEGIN
    UPDATE public.task_schedule_blocks
    SET cancel_reason = 'task_completed'
    WHERE id = v_block;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%immutable%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN PERFORM pg_temp.integration_fail('cancel reason laundering should fail'); END IF;
END;
$t$;
ROLLBACK;

\echo '=== delete task: historical SET NULL + active cleanup ==='
BEGIN;
DO $t$
DECLARE
  v_user uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_future uuid := gen_random_uuid();
  v_past uuid := gen_random_uuid();
  v_ts timestamptz;
  v_future_status public.schedule_block_status;
  v_past_exists boolean;
  v_past_task uuid;
BEGIN
  INSERT INTO auth.users (id) VALUES (v_user);
  INSERT INTO public.tasks (id, user_id, title, status, priority)
  VALUES (v_task, v_user, 'Life', 'pending', 'medium');
  PERFORM pg_temp.integration_set_auth(v_user);
  PERFORM public.create_schedule_block(
    v_future, v_task,
    '2099-01-01T15:00:00+00'::timestamptz, '2099-01-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  PERFORM public.create_schedule_block(
    v_past, v_task,
    '2020-01-01T15:00:00+00'::timestamptz, '2020-01-01T16:00:00+00'::timestamptz,
    'America/Chicago'
  );
  SELECT updated_at INTO v_ts FROM public.tasks WHERE id = v_task;
  PERFORM public.delete_task_with_schedule_block_cleanup(v_task, v_ts);

  SELECT status INTO v_future_status FROM public.task_schedule_blocks WHERE id = v_future;
  IF NOT FOUND THEN PERFORM pg_temp.integration_fail('future block missing'); END IF;
  IF v_future_status <> 'cancelled' THEN PERFORM pg_temp.integration_fail('future block should be cancelled'); END IF;

  SELECT EXISTS (SELECT 1 FROM public.task_schedule_blocks WHERE id = v_past) INTO v_past_exists;
  IF NOT v_past_exists THEN PERFORM pg_temp.integration_fail('historical block must still exist'); END IF;
  SELECT task_id INTO v_past_task FROM public.task_schedule_blocks WHERE id = v_past;
  IF v_past_task IS NOT NULL THEN PERFORM pg_temp.integration_fail('historical block task_id should be SET NULL'); END IF;
END;
$t$;
ROLLBACK;

\echo 'integration.sql complete';
