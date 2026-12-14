import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationDir = join(process.cwd(), 'supabase', 'migrations');

const RPC_NAMES = [
  'complete_task_and_cancel_future_blocks(uuid, timestamptz)',
  'delete_task_with_schedule_block_cleanup(uuid, timestamptz)',
] as const;

const PHASE_3_0A_MIGRATION = '20261125140000_schedule_block_lifecycle_enforcement.sql';

const SCHEDULE_BLOCK_RPCS = [
  'create_schedule_block(uuid, uuid, timestamptz, timestamptz, text)',
  'update_schedule_block_time(uuid, timestamptz, timestamptz, text, timestamptz)',
  'cancel_schedule_block_user_unscheduled(uuid, timestamptz)',
  'restore_user_unscheduled_schedule_block(uuid, timestamptz)',
] as const;

function readMigration(filename: string): string {
  return readFileSync(join(migrationDir, filename), 'utf8');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertHardenedGrants(sql: string, rpc: string): void {
  const signature = escapeRegExp(rpc);
  expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${signature} FROM PUBLIC;`));
  expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${signature} FROM anon;`));
  expect(sql).toMatch(
    new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${signature} TO authenticated;`),
  );
  expect(sql).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${signature} TO anon;`));
}

describe('ScheduleBlock task RPC EXECUTE grants (migration contract)', () => {
  const phase1Sql = readMigration('20261002140000_task_schedule_blocks.sql');
  const grantFixSql = readMigration('20261002150000_task_schedule_block_rpc_execute_grants.sql');

  for (const rpc of RPC_NAMES) {
    it(`${rpc}: Phase 1 migration denies anon and allows authenticated`, () => {
      assertHardenedGrants(phase1Sql, rpc);
    });

    it(`${rpc}: grant hardening migration matches live fix`, () => {
      assertHardenedGrants(grantFixSql, rpc);
    });
  }
});

describe('Phase 3.0A schedule block lifecycle migration contract', () => {
  const phase30aSql = readMigration(PHASE_3_0A_MIGRATION);

  it('revokes direct authenticated INSERT/UPDATE on task_schedule_blocks', () => {
    expect(phase30aSql).toMatch(
      /REVOKE INSERT, UPDATE ON TABLE public\.task_schedule_blocks FROM authenticated;/,
    );
  });

  it('removes GUC-based task lifecycle triggers in favor of privilege enforcement', () => {
    expect(phase30aSql).toContain('DROP FUNCTION IF EXISTS public.enforce_task_lifecycle_authorization()');
    expect(phase30aSql).toContain('DROP TRIGGER IF EXISTS enforce_task_lifecycle_authorization_delete_trigger');
    expect(phase30aSql).not.toMatch(
      /CREATE TRIGGER enforce_task_lifecycle_authorization_delete_trigger/,
    );
  });

  it('blocks cancelled-to-cancelled cancel_reason laundering', () => {
    expect(phase30aSql).toContain('cancelled schedule block metadata is immutable');
  });

  it('does not authorize mutations via custom session configuration variables', () => {
    expect(phase30aSql).not.toContain('set_config(');
    expect(phase30aSql).not.toContain('current_setting(');
    expect(phase30aSql).not.toMatch(/asuna\.(task_lifecycle_write|schedule_block_rpc)/);
  });

  it('revokes table-level task UPDATE then grants only approved columns', () => {
    expect(phase30aSql).toMatch(
      /REVOKE DELETE ON TABLE public\.tasks FROM authenticated;/,
    );
    expect(phase30aSql).toMatch(
      /REVOKE UPDATE ON TABLE public\.tasks FROM authenticated;/,
    );
    expect(phase30aSql).toMatch(
      /GRANT UPDATE \(title, description, priority\) ON TABLE public\.tasks TO authenticated;/,
    );
    expect(phase30aSql).not.toMatch(
      /REVOKE UPDATE \(status, completed_at\) ON TABLE public\.tasks FROM authenticated;/,
    );
  });

  it('revokes table-level task INSERT then grants only approved columns', () => {
    expect(phase30aSql).toMatch(
      /REVOKE INSERT ON TABLE public\.tasks FROM authenticated;/,
    );
    expect(phase30aSql).toMatch(
      /GRANT INSERT \(user_id, title, description, priority\) ON TABLE public\.tasks TO authenticated;/,
    );
    expect(phase30aSql).toContain('DROP TRIGGER IF EXISTS enforce_task_insert_lifecycle_defaults_trigger');
    expect(phase30aSql).not.toMatch(/CREATE TRIGGER enforce_task_insert_lifecycle_defaults_trigger/);
  });

  it('revokes direct schedule block DML from anon and PUBLIC', () => {
    expect(phase30aSql).toMatch(
      /REVOKE INSERT, UPDATE, DELETE ON TABLE public\.task_schedule_blocks FROM anon;/,
    );
    expect(phase30aSql).toMatch(
      /REVOKE INSERT, UPDATE, DELETE ON TABLE public\.task_schedule_blocks FROM PUBLIC;/,
    );
  });

  it('enforces schedule block immutability without session-variable gates', () => {
    expect(phase30aSql).toContain('enforce_task_schedule_block_immutability');
    expect(phase30aSql).toContain('OLD.task_id IS NOT NULL AND NEW.task_id IS NULL');
    expect(phase30aSql).toContain('cancelled schedule block metadata is immutable');
  });

  for (const rpc of SCHEDULE_BLOCK_RPCS) {
    it(`${rpc}: hardened EXECUTE grants`, () => {
      assertHardenedGrants(phase30aSql, rpc);
    });
  }

  for (const rpc of RPC_NAMES) {
    it(`${rpc}: Phase 3.0A re-grants hardened EXECUTE`, () => {
      assertHardenedGrants(phase30aSql, rpc);
    });
  }
});