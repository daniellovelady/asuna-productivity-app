import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';

import { mapScheduleBlockRow } from '../../shared/scheduling/mapScheduleBlock';

import type { ScheduleBlock, ScheduleBlockRow } from '../../shared/scheduling/types';

import { isValidScheduleBlockTimeRange } from '../../shared/scheduling/validation';
import { supabase } from './supabaseClient';

export interface ListScheduleBlocksOptions {

  rangeStart: string;

  rangeEnd: string;

  includeCancelled?: boolean;

}



const ACTIVE_BLOCKS_LIST_LIMIT = 2000;



export interface CreateScheduleBlockInput {

  /** Canonical creation UUID (generated before the first create request). */

  id: string;

  taskId: string;

  scheduledStartAt: string;

  scheduledEndAt: string;

  timezone: string;

}



export interface MoveScheduleBlockInput {

  scheduledStartAt: string;

  scheduledEndAt: string;

  timezone?: string;

}



export class ScheduleBlockServiceError extends Error {

  constructor(message: string) {

    super(message);

    this.name = 'ScheduleBlockServiceError';

  }

}



export class ScheduleBlockConflictError extends Error {

  constructor(message = 'This schedule block was updated elsewhere.') {

    super(message);

    this.name = 'ScheduleBlockConflictError';

  }

}



export class ScheduleBlockNotFoundError extends Error {

  constructor(message = 'Schedule block not found.') {

    super(message);

    this.name = 'ScheduleBlockNotFoundError';

  }

}



export class ScheduleBlockDuplicateIdError extends Error {

  constructor(message = 'This scheduling operation ID is already in use with different data.') {

    super(message);

    this.name = 'ScheduleBlockDuplicateIdError';

  }

}



export class ScheduleBlockIneligibleTaskError extends Error {

  constructor(message = 'This task cannot be scheduled in its current state.') {

    super(message);

    this.name = 'ScheduleBlockIneligibleTaskError';

  }

}



export class ScheduleBlockLifecycleError extends Error {

  constructor(message = 'This schedule block cannot be changed in its current state.') {

    super(message);

    this.name = 'ScheduleBlockLifecycleError';

  }

}



function isConflictMessage(message: string): boolean {

  return message.includes('schedule block update conflict')

    || message.includes('Task update conflict');

}



function isNotFoundMessage(message: string): boolean {

  return message.includes('schedule block not found');

}



function isDuplicateIdMessage(message: string): boolean {

  return message.includes('schedule block id conflict');

}



function isIneligibleTaskMessage(message: string): boolean {

  return message.includes('task is not eligible for scheduling');

}



function isLifecycleMessage(message: string): boolean {

  return message.includes('only scheduled blocks may be')

    || message.includes('cannot be restored')

    || message.includes('schedule block task association is required')

    || message.includes('schedule block mutations must use approved RPCs');

}



function throwMappedRpcError(error: PostgrestError): never {

  const message = error.message ?? 'An unexpected error occurred.';



  if (error.code === 'PGRST116') {

    throw new ScheduleBlockConflictError();

  }



  if (isConflictMessage(message)) {

    throw new ScheduleBlockConflictError();

  }



  if (isNotFoundMessage(message)) {

    throw new ScheduleBlockNotFoundError();

  }



  if (isDuplicateIdMessage(message)) {

    throw new ScheduleBlockDuplicateIdError();

  }



  if (isIneligibleTaskMessage(message)) {

    throw new ScheduleBlockIneligibleTaskError();

  }



  if (isLifecycleMessage(message)) {

    throw new ScheduleBlockLifecycleError(message);

  }



  if (message.includes('Not authenticated')) {

    throw new ScheduleBlockServiceError('You must be signed in to manage schedule blocks.');

  }



  throw new ScheduleBlockServiceError(message);

}



function assertValidTimeRange(scheduledStartAt: string, scheduledEndAt: string): void {

  if (!isValidScheduleBlockTimeRange(scheduledStartAt, scheduledEndAt)) {

    throw new ScheduleBlockServiceError('Schedule end must be after schedule start.');

  }

}



function assertTimezone(timezone: string): void {

  const trimmed = timezone.trim();

  if (!trimmed) {

    throw new ScheduleBlockServiceError('Timezone is required.');

  }

}



function mapRpcRow(data: unknown): ScheduleBlock {

  return mapScheduleBlockRow(data as ScheduleBlockRow);

}



export function createScheduleBlockService(client: SupabaseClient) {

  return {

    listScheduleBlocks: async (

      options: ListScheduleBlocksOptions,

    ): Promise<ScheduleBlock[]> => {

      let query = client

        .from('task_schedule_blocks')

        .select('*')

        .lt('scheduled_start_at', options.rangeEnd)

        .gt('scheduled_end_at', options.rangeStart);



      if (!options.includeCancelled) {

        query = query.eq('status', 'scheduled');

      }



      const { data, error } = await query.order('scheduled_start_at', { ascending: true });



      if (error) {

        throw new ScheduleBlockServiceError(error.message);

      }



      return (data as ScheduleBlockRow[]).map(mapScheduleBlockRow);

    },



    listActiveScheduleBlocksForClassification: async (): Promise<ScheduleBlock[]> => {

      const nowIso = new Date().toISOString();



      const { data, error } = await client

        .from('task_schedule_blocks')

        .select('*')

        .eq('status', 'scheduled')

        .gt('scheduled_end_at', nowIso)

        .order('scheduled_end_at', { ascending: true })

        .limit(ACTIVE_BLOCKS_LIST_LIMIT);



      if (error) {

        throw new ScheduleBlockServiceError(error.message);

      }



      return (data as ScheduleBlockRow[]).map(mapScheduleBlockRow);

    },



    createScheduleBlock: async (

      input: CreateScheduleBlockInput,

    ): Promise<ScheduleBlock> => {

      assertTimezone(input.timezone);

      assertValidTimeRange(input.scheduledStartAt, input.scheduledEndAt);



      const { data, error } = await client.rpc('create_schedule_block', {

        p_id: input.id,

        p_task_id: input.taskId,

        p_scheduled_start_at: input.scheduledStartAt,

        p_scheduled_end_at: input.scheduledEndAt,

        p_timezone: input.timezone.trim(),

      });



      if (error) {

        throwMappedRpcError(error);

      }



      return mapRpcRow(data);

    },



    moveScheduleBlock: async (

      id: string,

      input: MoveScheduleBlockInput,

      expectedUpdatedAt: string,

    ): Promise<ScheduleBlock> => {

      return updateScheduleBlockTimeRpc(client, id, input, expectedUpdatedAt);

    },



    updateScheduleBlockTime: async (

      id: string,

      input: MoveScheduleBlockInput,

      expectedUpdatedAt: string,

    ): Promise<ScheduleBlock> => {

      return updateScheduleBlockTimeRpc(client, id, input, expectedUpdatedAt);

    },



    cancelScheduleBlock: async (

      id: string,

      expectedUpdatedAt: string,

    ): Promise<ScheduleBlock> => {

      const { data, error } = await client.rpc('cancel_schedule_block_user_unscheduled', {

        p_block_id: id,

        p_expected_updated_at: expectedUpdatedAt,

      });



      if (error) {

        throwMappedRpcError(error);

      }



      return mapRpcRow(data);

    },



    restoreScheduleBlock: async (

      id: string,

      expectedUpdatedAt: string,

      options?: { cancelReason?: ScheduleBlock['cancelReason'] },

    ): Promise<ScheduleBlock> => {

      if (

        options?.cancelReason !== undefined

        && options.cancelReason !== 'user_unscheduled'

      ) {

        throw new ScheduleBlockLifecycleError(

          'Only blocks you unscheduled can be restored.',

        );

      }



      const { data, error } = await client.rpc('restore_user_unscheduled_schedule_block', {

        p_block_id: id,

        p_expected_updated_at: expectedUpdatedAt,

      });



      if (error) {

        throwMappedRpcError(error);

      }



      return mapRpcRow(data);

    },

  };

}



async function updateScheduleBlockTimeRpc(

  client: SupabaseClient,

  id: string,

  input: MoveScheduleBlockInput,

  expectedUpdatedAt: string,

): Promise<ScheduleBlock> {

  assertValidTimeRange(input.scheduledStartAt, input.scheduledEndAt);



  const timezone = input.timezone?.trim();

  if (!timezone) {

    throw new ScheduleBlockServiceError('Timezone is required.');

  }

  assertTimezone(timezone);



  const { data, error } = await client.rpc('update_schedule_block_time', {

    p_block_id: id,

    p_scheduled_start_at: input.scheduledStartAt,

    p_scheduled_end_at: input.scheduledEndAt,

    p_timezone: timezone,

    p_expected_updated_at: expectedUpdatedAt,

  });



  if (error) {

    throwMappedRpcError(error);

  }



  return mapRpcRow(data);
}

export const scheduleBlockService = createScheduleBlockService(supabase);
