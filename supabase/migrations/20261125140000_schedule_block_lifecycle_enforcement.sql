-- Phase 3.0A: ScheduleBlock lifecycle RPCs, task-first locking, task lifecycle bypass prevention.
-- Replaces the previously drafted trigger-only enforcement in this same filename (never applied).

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.asuna_assert_valid_schedule_timezone(p_timezone text)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF btrim(p_timezone) = '' THEN
    RAISE EXCEPTION 'invalid IANA timezone';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_timezone_names AS tz
    WHERE tz.name = p_timezone
  ) THEN
    RAISE EXCEPTION 'invalid IANA timezone';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.asuna_assert_task_eligible_for_scheduling(p_status public.task_status)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF p_status NOT IN (
    'pending'::public.task_status,
    'in_progress'::public.task_status
  ) THEN
    RAISE EXCEPTION 'task is not eligible for scheduling';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.asuna_assert_schedule_block_time_order(
  p_scheduled_start_at timestamptz,
  p_scheduled_end_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF p_scheduled_end_at <= p_scheduled_start_at THEN
    RAISE EXCEPTION 'scheduled_end_at must be after scheduled_start_at';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Task lifecycle: privilege enforcement (no session-variable authorization)
-- Column-level REVOKE does not remove a table-level UPDATE grant; revoke
-- table-wide DML first, then grant only approved columns.
-- ---------------------------------------------------------------------------

REVOKE DELETE ON TABLE public.tasks FROM authenticated;
REVOKE UPDATE ON TABLE public.tasks FROM authenticated;
GRANT UPDATE (title, description, priority) ON TABLE public.tasks TO authenticated;

REVOKE INSERT ON TABLE public.tasks FROM authenticated;
GRANT INSERT (user_id, title, description, priority) ON TABLE public.tasks TO authenticated;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.tasks FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.tasks FROM PUBLIC;

DROP TRIGGER IF EXISTS enforce_task_lifecycle_authorization_delete_trigger ON public.tasks;
DROP TRIGGER IF EXISTS enforce_task_lifecycle_authorization_update_trigger ON public.tasks;
DROP TRIGGER IF EXISTS enforce_task_insert_lifecycle_defaults_trigger ON public.tasks;
DROP FUNCTION IF EXISTS public.enforce_task_insert_lifecycle_defaults();
DROP FUNCTION IF EXISTS public.enforce_task_lifecycle_authorization();

-- ---------------------------------------------------------------------------
-- Replace task lifecycle RPCs (task lock first, then schedule blocks)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.complete_task_and_cancel_future_blocks(
  p_task_id uuid,
  p_expected_updated_at timestamptz
)
RETURNS public.tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_task public.tasks;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT t.*
  INTO STRICT v_task
  FROM public.tasks AS t
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id
  FOR UPDATE;

  IF v_task.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Task update conflict or not found';
  END IF;

  IF v_task.status = 'completed'::public.task_status THEN
    RETURN v_task;
  END IF;

  UPDATE public.tasks AS t
  SET
    status = 'completed',
    completed_at = now()
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id
    AND t.status IS DISTINCT FROM 'completed'::public.task_status
  RETURNING t.* INTO v_task;

  UPDATE public.task_schedule_blocks AS b
  SET
    status = 'cancelled',
    cancel_reason = 'task_completed',
    cancelled_at = now()
  WHERE b.user_id = v_user_id
    AND b.task_id = p_task_id
    AND b.status = 'scheduled'
    AND b.scheduled_start_at > now();

  RETURN v_task;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_task_with_schedule_block_cleanup(
  p_task_id uuid,
  p_expected_updated_at timestamptz
)
RETURNS public.tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_task public.tasks;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT t.*
  INTO STRICT v_task
  FROM public.tasks AS t
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id
  FOR UPDATE;

  IF v_task.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Task update conflict or not found';
  END IF;

  UPDATE public.task_schedule_blocks AS b
  SET
    status = 'cancelled',
    cancel_reason = 'task_deleted',
    cancelled_at = now()
  WHERE b.user_id = v_user_id
    AND b.task_id = p_task_id
    AND b.status = 'scheduled'
    AND b.scheduled_end_at > now();

  DELETE FROM public.tasks AS t
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id;

  RETURN v_task;
END;
$$;

-- ---------------------------------------------------------------------------
-- Remove legacy trigger-only schedule block enforcement (never applied live)
-- ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS enforce_task_schedule_block_on_insert_trigger ON public.task_schedule_blocks;
DROP TRIGGER IF EXISTS enforce_task_schedule_block_on_update_trigger ON public.task_schedule_blocks;

-- ---------------------------------------------------------------------------
-- Schedule block immutability (authorization is table privilege + SECURITY DEFINER RPCs)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_task_schedule_block_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'schedule block id is immutable';
    END IF;
    IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'schedule block user_id is immutable';
    END IF;
    IF NEW.task_title_snapshot IS DISTINCT FROM OLD.task_title_snapshot THEN
      RAISE EXCEPTION 'task_title_snapshot is immutable';
    END IF;
    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'schedule block created_at is immutable';
    END IF;

    IF NEW.task_id IS DISTINCT FROM OLD.task_id THEN
      IF NOT (OLD.task_id IS NOT NULL AND NEW.task_id IS NULL) THEN
        RAISE EXCEPTION 'schedule block task_id is immutable';
      END IF;
    END IF;

    IF NEW.google_calendar_id IS DISTINCT FROM OLD.google_calendar_id
      OR NEW.google_event_id IS DISTINCT FROM OLD.google_event_id
      OR NEW.google_sync_state IS DISTINCT FROM OLD.google_sync_state
      OR NEW.google_sync_error IS DISTINCT FROM OLD.google_sync_error
      OR NEW.google_sync_next_retry_at IS DISTINCT FROM OLD.google_sync_next_retry_at
      OR NEW.google_last_synced_at IS DISTINCT FROM OLD.google_last_synced_at THEN
      RAISE EXCEPTION 'schedule block google synchronization metadata is immutable from lifecycle RPCs';
    END IF;

    IF OLD.status = 'cancelled' AND NEW.status = 'cancelled' THEN
      IF NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
        OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
        RAISE EXCEPTION 'cancelled schedule block metadata is immutable';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_task_schedule_block_rpc_write_trigger ON public.task_schedule_blocks;
DROP TRIGGER IF EXISTS enforce_task_schedule_block_immutability_trigger ON public.task_schedule_blocks;
CREATE TRIGGER enforce_task_schedule_block_immutability_trigger
  BEFORE INSERT OR UPDATE ON public.task_schedule_blocks
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_task_schedule_block_immutability();

DROP FUNCTION IF EXISTS public.enforce_task_schedule_block_rpc_write();

-- ---------------------------------------------------------------------------
-- create_schedule_block (canonical client UUID, idempotent same payload)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_schedule_block(
  p_id uuid,
  p_task_id uuid,
  p_scheduled_start_at timestamptz,
  p_scheduled_end_at timestamptz,
  p_timezone text
)
RETURNS public.task_schedule_blocks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_task public.tasks;
  v_title text;
  v_existing public.task_schedule_blocks;
  v_row public.task_schedule_blocks;
  v_trimmed_timezone text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  v_trimmed_timezone := btrim(p_timezone);
  PERFORM public.asuna_assert_schedule_block_time_order(p_scheduled_start_at, p_scheduled_end_at);
  PERFORM public.asuna_assert_valid_schedule_timezone(v_trimmed_timezone);

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_id::text));

  SELECT t.*
  INTO STRICT v_task
  FROM public.tasks AS t
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id
  FOR UPDATE;

  PERFORM public.asuna_assert_task_eligible_for_scheduling(v_task.status);
  v_title := v_task.title;

  SELECT b.*
  INTO v_existing
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id IS DISTINCT FROM v_user_id THEN
      RAISE EXCEPTION 'schedule block not found';
    END IF;

    IF v_existing.task_id IS NOT DISTINCT FROM p_task_id
      AND v_existing.scheduled_start_at = p_scheduled_start_at
      AND v_existing.scheduled_end_at = p_scheduled_end_at
      AND v_existing.timezone = v_trimmed_timezone
      AND v_existing.status = 'scheduled'::public.schedule_block_status THEN
      RETURN v_existing;
    END IF;

    RAISE EXCEPTION 'schedule block id conflict';
  END IF;

  BEGIN
    INSERT INTO public.task_schedule_blocks (
      id,
      user_id,
      task_id,
      task_title_snapshot,
      scheduled_start_at,
      scheduled_end_at,
      timezone,
      status,
      google_sync_state
    )
    VALUES (
      p_id,
      v_user_id,
      p_task_id,
      v_title,
      p_scheduled_start_at,
      p_scheduled_end_at,
      v_trimmed_timezone,
      'scheduled',
      'synced'
    )
    RETURNING * INTO v_row;
  EXCEPTION
    WHEN unique_violation THEN
      SELECT b.*
      INTO v_existing
      FROM public.task_schedule_blocks AS b
      WHERE b.id = p_id
      FOR UPDATE;

      IF NOT FOUND OR v_existing.user_id IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'schedule block not found';
      END IF;

      IF v_existing.task_id IS NOT DISTINCT FROM p_task_id
        AND v_existing.scheduled_start_at = p_scheduled_start_at
        AND v_existing.scheduled_end_at = p_scheduled_end_at
        AND v_existing.timezone = v_trimmed_timezone
        AND v_existing.status = 'scheduled'::public.schedule_block_status THEN
        RETURN v_existing;
      END IF;

      RAISE EXCEPTION 'schedule block id conflict';
  END;

  RETURN v_row;
END;
$$;

-- ---------------------------------------------------------------------------
-- update_schedule_block_time (move + resize)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.update_schedule_block_time(
  p_block_id uuid,
  p_scheduled_start_at timestamptz,
  p_scheduled_end_at timestamptz,
  p_timezone text,
  p_expected_updated_at timestamptz
)
RETURNS public.task_schedule_blocks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_block public.task_schedule_blocks;
  v_task_id uuid;
  v_task_status public.task_status;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public.asuna_assert_schedule_block_time_order(p_scheduled_start_at, p_scheduled_end_at);
  PERFORM public.asuna_assert_valid_schedule_timezone(p_timezone);

  SELECT b.task_id
  INTO v_task_id
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block not found';
  END IF;

  IF v_task_id IS NULL THEN
    RAISE EXCEPTION 'schedule block task association is required';
  END IF;

  SELECT t.status
  INTO STRICT v_task_status
  FROM public.tasks AS t
  WHERE t.id = v_task_id
    AND t.user_id = v_user_id
  FOR UPDATE;

  PERFORM public.asuna_assert_task_eligible_for_scheduling(v_task_status);

  SELECT b.*
  INTO STRICT v_block
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
  FOR UPDATE;

  IF v_block.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  IF v_block.status IS DISTINCT FROM 'scheduled'::public.schedule_block_status THEN
    RAISE EXCEPTION 'only scheduled blocks may be updated';
  END IF;

  IF v_block.task_id IS DISTINCT FROM v_task_id THEN
    RAISE EXCEPTION 'schedule block task association changed';
  END IF;

  SELECT t.status
  INTO STRICT v_task_status
  FROM public.tasks AS t
  WHERE t.id = v_task_id
    AND t.user_id = v_user_id;

  PERFORM public.asuna_assert_task_eligible_for_scheduling(v_task_status);

  UPDATE public.task_schedule_blocks AS b
  SET
    scheduled_start_at = p_scheduled_start_at,
    scheduled_end_at = p_scheduled_end_at,
    timezone = btrim(p_timezone)
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
    AND b.status = 'scheduled'::public.schedule_block_status
    AND b.updated_at = p_expected_updated_at
  RETURNING b.* INTO v_block;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  RETURN v_block;
END;
$$;

-- ---------------------------------------------------------------------------
-- cancel_schedule_block_user_unscheduled
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cancel_schedule_block_user_unscheduled(
  p_block_id uuid,
  p_expected_updated_at timestamptz
)
RETURNS public.task_schedule_blocks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_block public.task_schedule_blocks;
  v_task_status public.task_status;
  v_expected_task_id uuid;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT b.*
  INTO v_block
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block not found';
  END IF;

  IF v_block.status IS DISTINCT FROM 'scheduled'::public.schedule_block_status THEN
    RAISE EXCEPTION 'only scheduled blocks may be cancelled';
  END IF;

  v_expected_task_id := v_block.task_id;

  IF v_expected_task_id IS NOT NULL THEN
    SELECT t.status
    INTO STRICT v_task_status
    FROM public.tasks AS t
    WHERE t.id = v_expected_task_id
      AND t.user_id = v_user_id
    FOR UPDATE;
  END IF;

  SELECT b.*
  INTO STRICT v_block
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
  FOR UPDATE;

  IF v_block.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  IF v_block.status IS DISTINCT FROM 'scheduled'::public.schedule_block_status THEN
    RAISE EXCEPTION 'only scheduled blocks may be cancelled';
  END IF;

  IF v_block.task_id IS DISTINCT FROM v_expected_task_id THEN
    RAISE EXCEPTION 'schedule block task association changed';
  END IF;

  UPDATE public.task_schedule_blocks AS b
  SET
    status = 'cancelled',
    cancel_reason = 'user_unscheduled',
    cancelled_at = now()
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
    AND b.status = 'scheduled'::public.schedule_block_status
    AND b.updated_at = p_expected_updated_at
  RETURNING b.* INTO v_block;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  RETURN v_block;
END;
$$;

-- ---------------------------------------------------------------------------
-- restore_user_unscheduled_schedule_block
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.restore_user_unscheduled_schedule_block(
  p_block_id uuid,
  p_expected_updated_at timestamptz
)
RETURNS public.task_schedule_blocks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_block public.task_schedule_blocks;
  v_task_status public.task_status;
  v_expected_task_id uuid;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT b.*
  INTO v_block
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block not found';
  END IF;

  IF v_block.status IS DISTINCT FROM 'cancelled'::public.schedule_block_status
    OR v_block.cancel_reason IS DISTINCT FROM 'user_unscheduled'::public.schedule_block_cancel_reason THEN
    RAISE EXCEPTION 'schedule block cannot be restored from this cancellation reason';
  END IF;

  IF v_block.task_id IS NULL THEN
    RAISE EXCEPTION 'task_id is required when restoring a schedule block';
  END IF;

  v_expected_task_id := v_block.task_id;

  SELECT t.status
  INTO STRICT v_task_status
  FROM public.tasks AS t
  WHERE t.id = v_expected_task_id
    AND t.user_id = v_user_id
  FOR UPDATE;

  PERFORM public.asuna_assert_task_eligible_for_scheduling(v_task_status);

  SELECT b.*
  INTO STRICT v_block
  FROM public.task_schedule_blocks AS b
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
  FOR UPDATE;

  IF v_block.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  IF v_block.status IS DISTINCT FROM 'cancelled'::public.schedule_block_status
    OR v_block.cancel_reason IS DISTINCT FROM 'user_unscheduled'::public.schedule_block_cancel_reason THEN
    RAISE EXCEPTION 'schedule block cannot be restored from this cancellation reason';
  END IF;

  IF v_block.task_id IS DISTINCT FROM v_expected_task_id THEN
    RAISE EXCEPTION 'schedule block task association changed';
  END IF;

  SELECT t.status
  INTO STRICT v_task_status
  FROM public.tasks AS t
  WHERE t.id = v_expected_task_id
    AND t.user_id = v_user_id;

  PERFORM public.asuna_assert_task_eligible_for_scheduling(v_task_status);

  UPDATE public.task_schedule_blocks AS b
  SET
    status = 'scheduled',
    cancel_reason = NULL,
    cancelled_at = NULL
  WHERE b.id = p_block_id
    AND b.user_id = v_user_id
    AND b.status = 'cancelled'::public.schedule_block_status
    AND b.cancel_reason = 'user_unscheduled'::public.schedule_block_cancel_reason
    AND b.updated_at = p_expected_updated_at
  RETURNING b.* INTO v_block;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule block update conflict';
  END IF;

  RETURN v_block;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: direct authenticated writes revoked; RPC EXECUTE grants
-- ---------------------------------------------------------------------------

REVOKE INSERT, UPDATE ON TABLE public.task_schedule_blocks FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.task_schedule_blocks FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.task_schedule_blocks FROM PUBLIC;

REVOKE ALL ON FUNCTION public.create_schedule_block(uuid, uuid, timestamptz, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_schedule_block(uuid, uuid, timestamptz, timestamptz, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.create_schedule_block(uuid, uuid, timestamptz, timestamptz, text) TO authenticated;

REVOKE ALL ON FUNCTION public.update_schedule_block_time(uuid, timestamptz, timestamptz, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_schedule_block_time(uuid, timestamptz, timestamptz, text, timestamptz) FROM anon;
GRANT EXECUTE ON FUNCTION public.update_schedule_block_time(uuid, timestamptz, timestamptz, text, timestamptz) TO authenticated;

REVOKE ALL ON FUNCTION public.cancel_schedule_block_user_unscheduled(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_schedule_block_user_unscheduled(uuid, timestamptz) FROM anon;
GRANT EXECUTE ON FUNCTION public.cancel_schedule_block_user_unscheduled(uuid, timestamptz) TO authenticated;

REVOKE ALL ON FUNCTION public.restore_user_unscheduled_schedule_block(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.restore_user_unscheduled_schedule_block(uuid, timestamptz) FROM anon;
GRANT EXECUTE ON FUNCTION public.restore_user_unscheduled_schedule_block(uuid, timestamptz) TO authenticated;

REVOKE ALL ON FUNCTION public.complete_task_and_cancel_future_blocks(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_task_and_cancel_future_blocks(uuid, timestamptz) FROM anon;
GRANT EXECUTE ON FUNCTION public.complete_task_and_cancel_future_blocks(uuid, timestamptz) TO authenticated;

REVOKE ALL ON FUNCTION public.delete_task_with_schedule_block_cleanup(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_task_with_schedule_block_cleanup(uuid, timestamptz) FROM anon;
GRANT EXECUTE ON FUNCTION public.delete_task_with_schedule_block_cleanup(uuid, timestamptz) TO authenticated;