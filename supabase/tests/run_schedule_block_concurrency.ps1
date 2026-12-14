# Phase 3.0A concurrency runner (isolated Postgres ONLY). Requires psql in PATH.
param(
  [string]$DatabaseUrl = $env:DATABASE_URL
)

$ErrorActionPreference = 'Stop'
if (-not $DatabaseUrl) { throw 'Set DATABASE_URL to an isolated test database.' }
if ($DatabaseUrl -match 'supabase\.co' -and $DatabaseUrl -notmatch 'localhost') {
  throw 'Refusing to run against a remote Supabase URL.'
}

function Invoke-Psql {
  param([string]$Sql, [int]$ExpectedExit = 0)
  $tmp = [System.IO.Path]::GetTempFileName() + '.sql'
  [System.IO.File]::WriteAllText($tmp, $Sql, [System.Text.UTF8Encoding]::new($false))
  try {
    & psql $DatabaseUrl -v ON_ERROR_STOP=1 -f $tmp
    $code = $LASTEXITCODE
  } finally {
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  }
  if ($code -ne $ExpectedExit) {
    throw "psql exit code $code (expected $ExpectedExit)"
  }
  return $code
}

function New-Ids {
  $line = (& psql $DatabaseUrl -v ON_ERROR_STOP=1 -t -A -c "SELECT gen_random_uuid()::text || '|' || gen_random_uuid()::text || '|' || gen_random_uuid()::text;").Trim()
  return $line.Split('|')
}

function Cleanup {
  param($UserId, $TaskId, $BlockId)
  $sql = @"
DELETE FROM public.task_schedule_blocks WHERE id = '$BlockId'::uuid;
DELETE FROM public.tasks WHERE id = '$TaskId'::uuid;
DELETE FROM auth.users WHERE id = '$UserId'::uuid;
"@
  Invoke-Psql -Sql $sql -ExpectedExit 0 | Out-Null
}

Write-Output 'Scenario: duplicate canonical UUID (two connections)'
$ids = New-Ids
$userId, $taskId, $blockId = $ids
$setup = @"
INSERT INTO auth.users (id) VALUES ('$userId'::uuid);
INSERT INTO public.tasks (id, user_id, title, status, priority)
VALUES ('$taskId'::uuid, '$userId'::uuid, 'Conc', 'pending', 'medium');
"@
Invoke-Psql -Sql $setup

$sessionA = @"
BEGIN;
SELECT set_config('request.jwt.claim.sub', '$userId', true);
SELECT pg_advisory_lock(hashtext('$blockId'));
SELECT pg_sleep(3);
SELECT public.create_schedule_block(
  '$blockId'::uuid, '$taskId'::uuid,
  '2026-09-01T15:00:00+00'::timestamptz, '2026-09-01T16:00:00+00'::timestamptz,
  'America/Chicago'
);
SELECT pg_advisory_unlock(hashtext('$blockId'));
COMMIT;
"@

$sessionB = @"
SET lock_timeout = '10s';
SET statement_timeout = '30s';
SELECT set_config('request.jwt.claim.sub', '$userId', true);
SELECT public.create_schedule_block(
  '$blockId'::uuid, '$taskId'::uuid,
  '2026-09-01T15:00:00+00'::timestamptz, '2026-09-01T16:00:00+00'::timestamptz,
  'America/Chicago'
) AS block_id;
"@

$jobA = Start-Job -ArgumentList $DatabaseUrl, $sessionA -ScriptBlock {
  param($Url, $Sql)
  $tmp = [System.IO.Path]::GetTempFileName() + '.sql'
  [System.IO.File]::WriteAllText($tmp, $Sql, [System.Text.UTF8Encoding]::new($false))
  & psql $Url -v ON_ERROR_STOP=1 -f $tmp
  return $LASTEXITCODE
}

Start-Sleep -Milliseconds 400
$codeB = Invoke-Psql -Sql $sessionB
Wait-Job $jobA | Out-Null
$codeA = Receive-Job $jobA
Remove-Job $jobA -Force

if ($codeA -ne 0 -or $codeB -ne 0) { throw "duplicate UUID scenario failed: A=$codeA B=$codeB" }

$count = (& psql $DatabaseUrl -v ON_ERROR_STOP=1 -t -A -c "SELECT count(*)::int FROM public.task_schedule_blocks WHERE id='$blockId'::uuid;").Trim()
if ($count -ne '1') { throw "expected 1 block row, found $count" }

Cleanup -UserId $userId -TaskId $taskId -BlockId $blockId

Write-Output 'Scenario: conflicting canonical UUID payload (single connection state check)'
$ids2 = New-Ids
$user2, $task2, $block2 = $ids2
$sqlConflict = @"
INSERT INTO auth.users (id) VALUES ('$user2'::uuid);
INSERT INTO public.tasks (id, user_id, title, status, priority)
VALUES ('$task2'::uuid, '$user2'::uuid, 'C2', 'pending', 'medium');
SELECT set_config('request.jwt.claim.sub', '$user2', true);
DO $do$
DECLARE v_saw boolean := false;
BEGIN
  PERFORM public.create_schedule_block('$block2'::uuid, '$task2'::uuid,
    '2026-09-01T15:00:00+00'::timestamptz, '2026-09-01T16:00:00+00'::timestamptz, 'America/Chicago');
  BEGIN
    PERFORM public.create_schedule_block('$block2'::uuid, '$task2'::uuid,
      '2026-09-01T18:00:00+00'::timestamptz, '2026-09-01T19:00:00+00'::timestamptz, 'America/Chicago');
    RAISE EXCEPTION 'integration_test_failure: conflict create succeeded';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%schedule block id conflict%' THEN v_saw := true; ELSE RAISE; END IF;
  END;
  IF NOT v_saw THEN RAISE EXCEPTION 'integration_test_failure: conflict not observed'; END IF;
END;
$do$;
DELETE FROM public.task_schedule_blocks WHERE id='$block2'::uuid;
DELETE FROM public.tasks WHERE id='$task2'::uuid;
DELETE FROM auth.users WHERE id='$user2'::uuid;
"@
Invoke-Psql -Sql $sqlConflict | Out-Null

Write-Output 'Scenario: task completion vs block creation (task row lock held)'
$ids3 = New-Ids
$user3, $task3, $block3 = $ids3
Invoke-Psql -Sql @"
INSERT INTO auth.users (id) VALUES ('$user3'::uuid);
INSERT INTO public.tasks (id, user_id, title, status, priority)
VALUES ('$task3'::uuid, '$user3'::uuid, 'C3', 'pending', 'medium');
"@ | Out-Null
$hold = @"
BEGIN;
SELECT set_config('request.jwt.claim.sub', '$user3', true);
PERFORM 1 FROM public.tasks WHERE id='$task3'::uuid FOR UPDATE;
SELECT pg_sleep(4);
COMMIT;
"@
$createWhileLocked = @"
SET lock_timeout = '8s';
SET statement_timeout = '20s';
SELECT set_config('request.jwt.claim.sub', '$user3', true);
SELECT public.create_schedule_block(
  '$block3'::uuid, '$task3'::uuid,
  '2026-10-01T15:00:00+00'::timestamptz, '2026-10-01T16:00:00+00'::timestamptz,
  'America/Chicago'
);
"@
$jobHold = Start-Job -ArgumentList $DatabaseUrl, $hold -ScriptBlock {
  param($Url,$Sql)
  $tmp = [System.IO.Path]::GetTempFileName() + '.sql'
  [System.IO.File]::WriteAllText($tmp,$Sql,[System.Text.UTF8Encoding]::new($false))
  & psql $Url -v ON_ERROR_STOP=1 -f $tmp
  return $LASTEXITCODE
}
Start-Sleep -Milliseconds 300
$codeCreate = Invoke-Psql -Sql $createWhileLocked
Wait-Job $jobHold | Out-Null
$codeHold = Receive-Job $jobHold
Remove-Job $jobHold -Force
if ($codeHold -ne 0 -or $codeCreate -ne 0) { throw "complete-vs-create scenario failed hold=$codeHold create=$codeCreate" }
Cleanup -UserId $user3 -TaskId $task3 -BlockId $block3

Write-Output 'Concurrency runner finished successfully.'
