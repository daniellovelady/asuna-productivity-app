-- Companion notes for run_schedule_block_concurrency.ps1 (isolated DB only).
-- Scenarios are executed via psql subprocesses with independent connections.
SELECT 1 AS concurrency_helper_ok;
