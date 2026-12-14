-- Phase 3.0A read-only preflight (run against staging or a backup; not destructive).
-- Identifies rows that may violate lifecycle intent after RPC migration deploy.
--
-- Deployment sequence (do not skip):
-- 1. Verify backup / PITR for the target project.
-- 2. Run this entire preflight file read-only against a production snapshot or staging clone; review all result sets.
-- 3. Apply 20261125140000_schedule_block_lifecycle_enforcement.sql on an isolated database (local supabase db reset or staging branch).
-- 4. Run supabase/tests/schedule_block_lifecycle_integration.sql on that isolated database.
-- 5. Run supabase/tests/run_schedule_block_concurrency.ps1 (two-connection race) on the isolated database.
-- 6. Deploy application build that calls ScheduleBlock RPCs; keep CALENDAR_PRODUCTION_SCHEDULING_MUTATIONS_ENABLED false until 3.0B+ approval.
-- 7. Smoke-test Task edit/complete/delete, Calendar read, focus, Google read paths against staging.
-- 8. Obtain explicit approval before live migration apply.

-- Future scheduled blocks still linked to completed tasks
SELECT b.id, b.user_id, b.task_id, b.scheduled_start_at, b.status, t.status AS task_status
FROM public.task_schedule_blocks AS b
INNER JOIN public.tasks AS t ON t.id = b.task_id
WHERE b.status = 'scheduled'::public.schedule_block_status
  AND b.scheduled_start_at > now()
  AND t.status = 'completed'::public.task_status;

-- Scheduled blocks with missing task (should be rare except historical / FK edge cases)
SELECT b.id, b.user_id, b.task_id, b.scheduled_start_at, b.status
FROM public.task_schedule_blocks AS b
WHERE b.status = 'scheduled'::public.schedule_block_status
  AND b.task_id IS NULL;

-- Cancelled rows with inconsistent metadata per table CHECK
SELECT b.id, b.user_id, b.status, b.cancel_reason, b.cancelled_at
FROM public.task_schedule_blocks AS b
WHERE (
  b.status = 'scheduled'::public.schedule_block_status
  AND (b.cancel_reason IS NOT NULL OR b.cancelled_at IS NOT NULL)
) OR (
  b.status = 'cancelled'::public.schedule_block_status
  AND (b.cancel_reason IS NULL OR b.cancelled_at IS NULL)
);

-- Historical scheduled blocks (past end) still pointing at deleted/null tasks
SELECT b.id, b.user_id, b.task_id, b.task_title_snapshot, b.scheduled_end_at, b.status
FROM public.task_schedule_blocks AS b
WHERE b.scheduled_end_at <= now()
  AND b.task_id IS NULL
  AND b.status = 'scheduled'::public.schedule_block_status;

-- Blocks cancelled for task_completed/task_deleted that still have eligible tasks (unexpected)
SELECT b.id, b.user_id, b.task_id, b.cancel_reason, t.status AS task_status
FROM public.task_schedule_blocks AS b
LEFT JOIN public.tasks AS t ON t.id = b.task_id
WHERE b.status = 'cancelled'::public.schedule_block_status
  AND b.cancel_reason IN (
    'task_completed'::public.schedule_block_cancel_reason,
    'task_deleted'::public.schedule_block_cancel_reason
  )
  AND t.status IN ('pending'::public.task_status, 'in_progress'::public.task_status);

-- Cross-owner schedule block / task association (invalid for RPC ownership model)
SELECT b.id, b.user_id, b.task_id, t.user_id AS task_owner_id
FROM public.task_schedule_blocks AS b
INNER JOIN public.tasks AS t ON t.id = b.task_id
WHERE b.user_id IS DISTINCT FROM t.user_id;

-- Active scheduled blocks with null task_id (invalid for create/move; distinct from historical archived rows)
SELECT b.id, b.user_id, b.scheduled_start_at, b.scheduled_end_at
FROM public.task_schedule_blocks AS b
WHERE b.status = 'scheduled'::public.schedule_block_status
  AND b.task_id IS NULL
  AND b.scheduled_end_at > now();

-- Historical rows with null task_id (valid after task deletion) — informational only
SELECT b.id, b.user_id, b.scheduled_end_at, b.status, b.task_title_snapshot
FROM public.task_schedule_blocks AS b
WHERE b.task_id IS NULL
  AND b.scheduled_end_at <= now();
