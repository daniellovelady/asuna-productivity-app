/**
 * Phase 3.0A — centralized gate for production Calendar scheduling mutations.
 *
 * When false (default), the Calendar remains read-only for ScheduleBlock lifecycle
 * actions even though Phase 3 UI/controllers may be mounted. This is not a database
 * security boundary; it only suppresses renderer mutation entry points until DB RPCs
 * and lifecycle protections are approved and deployed.
 */
export const CALENDAR_PRODUCTION_SCHEDULING_MUTATIONS_ENABLED = false;

export function productionSchedulingMutationsEnabled(): boolean {
  return CALENDAR_PRODUCTION_SCHEDULING_MUTATIONS_ENABLED;
}

export const SCHEDULING_MUTATIONS_DISABLED_MESSAGE =
  'Task scheduling is temporarily disabled while database protections are being finalized.';