import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createScheduleBlockService,
  ScheduleBlockConflictError,
  ScheduleBlockDuplicateIdError,
  ScheduleBlockIneligibleTaskError,
  ScheduleBlockLifecycleError,
  ScheduleBlockNotFoundError,
  ScheduleBlockServiceError,
} from './scheduleBlockService';
import type { ScheduleBlockRow } from '../../shared/scheduling/types';

const blockRow: ScheduleBlockRow = {
  id: 'block-1',
  user_id: 'user-1',
  task_id: 'task-1',
  task_title_snapshot: 'Trusted title',
  scheduled_start_at: '2026-03-10T15:00:00.000Z',
  scheduled_end_at: '2026-03-10T16:00:00.000Z',
  timezone: 'America/Chicago',
  status: 'scheduled',
  cancel_reason: null,
  cancelled_at: null,
  google_calendar_id: null,
  google_event_id: null,
  google_sync_state: 'synced',
  google_sync_error: null,
  google_sync_next_retry_at: null,
  google_last_synced_at: null,
  created_at: '2026-03-09T12:00:00.000Z',
  updated_at: '2026-03-09T12:00:00.000Z',
};

function createMockClient(): SupabaseClient & {
  _chain: Record<string, ReturnType<typeof vi.fn>>;
  rpc: ReturnType<typeof vi.fn>;
} {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    lt: vi.fn().mockReturnThis(),
    gt: vi.fn().mockReturnThis(),
    order: vi.fn(),
    limit: vi.fn(),
  };

  return {
    from: vi.fn(() => chain),
    auth: { getUser: vi.fn() },
    rpc: vi.fn(),
    _chain: chain,
  } as unknown as SupabaseClient & {
    _chain: typeof chain;
    rpc: ReturnType<typeof vi.fn>;
  };
}

describe('scheduleBlockService RPC contract', () => {
  it('create calls create_schedule_block with canonical id', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({ data: blockRow, error: null });

    const service = createScheduleBlockService(client);
    const block = await service.createScheduleBlock({
      id: 'op-uuid-1',
      taskId: 'task-1',
      scheduledStartAt: '2026-03-10T15:00:00.000Z',
      scheduledEndAt: '2026-03-10T16:00:00.000Z',
      timezone: 'America/Chicago',
    });

    expect(client.rpc).toHaveBeenCalledWith('create_schedule_block', {
      p_id: 'op-uuid-1',
      p_task_id: 'task-1',
      p_scheduled_start_at: '2026-03-10T15:00:00.000Z',
      p_scheduled_end_at: '2026-03-10T16:00:00.000Z',
      p_timezone: 'America/Chicago',
    });
    expect(block.taskTitleSnapshot).toBe('Trusted title');
  });

  it('rejects invalid time range before rpc', async () => {
    const client = createMockClient();
    const service = createScheduleBlockService(client);

    await expect(
      service.createScheduleBlock({
        id: 'op-uuid-1',
        taskId: 'task-1',
        scheduledStartAt: '2026-03-10T16:00:00.000Z',
        scheduledEndAt: '2026-03-10T15:00:00.000Z',
        timezone: 'America/Chicago',
      }),
    ).rejects.toBeInstanceOf(ScheduleBlockServiceError);

    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('maps duplicate canonical id rpc errors', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({
      data: null,
      error: { message: 'schedule block id conflict', code: 'P0001' },
    });

    const service = createScheduleBlockService(client);
    await expect(
      service.createScheduleBlock({
        id: 'op-uuid-1',
        taskId: 'task-1',
        scheduledStartAt: '2026-03-10T15:00:00.000Z',
        scheduledEndAt: '2026-03-10T16:00:00.000Z',
        timezone: 'America/Chicago',
      }),
    ).rejects.toBeInstanceOf(ScheduleBlockDuplicateIdError);
  });

  it('maps ineligible task rpc errors', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({
      data: null,
      error: { message: 'task is not eligible for scheduling', code: 'P0001' },
    });

    const service = createScheduleBlockService(client);
    await expect(
      service.createScheduleBlock({
        id: 'op-uuid-2',
        taskId: 'task-1',
        scheduledStartAt: '2026-03-10T15:00:00.000Z',
        scheduledEndAt: '2026-03-10T16:00:00.000Z',
        timezone: 'America/Chicago',
      }),
    ).rejects.toBeInstanceOf(ScheduleBlockIneligibleTaskError);
  });

  it('cancel calls cancel_schedule_block_user_unscheduled', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({
      data: { ...blockRow, status: 'cancelled', cancel_reason: 'user_unscheduled' },
      error: null,
    });

    const service = createScheduleBlockService(client);
    await service.cancelScheduleBlock('block-1', blockRow.updated_at);

    expect(client.rpc).toHaveBeenCalledWith('cancel_schedule_block_user_unscheduled', {
      p_block_id: 'block-1',
      p_expected_updated_at: blockRow.updated_at,
    });
  });

  it('restore calls restore_user_unscheduled_schedule_block', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({ data: blockRow, error: null });

    const service = createScheduleBlockService(client);
    await service.restoreScheduleBlock('block-1', blockRow.updated_at);

    expect(client.rpc).toHaveBeenCalledWith('restore_user_unscheduled_schedule_block', {
      p_block_id: 'block-1',
      p_expected_updated_at: blockRow.updated_at,
    });
  });

  it('restore rejects non user_unscheduled cancel reason client-side', async () => {
    const client = createMockClient();
    const service = createScheduleBlockService(client);

    await expect(
      service.restoreScheduleBlock('block-1', blockRow.updated_at, {
        cancelReason: 'task_completed',
      }),
    ).rejects.toBeInstanceOf(ScheduleBlockLifecycleError);

    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('move maps update conflict', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({
      data: null,
      error: { message: 'schedule block update conflict', code: 'P0001' },
    });

    const service = createScheduleBlockService(client);
    await expect(
      service.moveScheduleBlock(
        'block-1',
        {
          scheduledStartAt: '2026-03-10T16:00:00.000Z',
          scheduledEndAt: '2026-03-10T17:00:00.000Z',
          timezone: 'America/Chicago',
        },
        blockRow.updated_at,
      ),
    ).rejects.toBeInstanceOf(ScheduleBlockConflictError);
  });

  it('maps not found rpc errors', async () => {
    const client = createMockClient();
    client.rpc.mockResolvedValue({
      data: null,
      error: { message: 'schedule block not found', code: 'P0001' },
    });

    const service = createScheduleBlockService(client);
    await expect(
      service.cancelScheduleBlock('block-1', blockRow.updated_at),
    ).rejects.toBeInstanceOf(ScheduleBlockNotFoundError);
  });

  it('lists active blocks for classification via select', async () => {
    const client = createMockClient();
    client._chain.order.mockReturnValue(client._chain);
    client._chain.limit.mockResolvedValue({ data: [blockRow], error: null });

    const service = createScheduleBlockService(client);
    const blocks = await service.listActiveScheduleBlocksForClassification();

    expect(client._chain.eq).toHaveBeenCalledWith('status', 'scheduled');
    expect(blocks).toHaveLength(1);
  });
});