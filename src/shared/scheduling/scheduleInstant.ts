import { Temporal } from 'temporal-polyfill';
import {
  SCHEDULE_BLOCK_MAX_MINUTES,
  SCHEDULE_BLOCK_MIN_MINUTES,
  SCHEDULE_BLOCK_STEP_MINUTES,
} from '../preferences/validation';

export type ScheduleInstantFailureCode = 'nonexistent' | 'ambiguous' | 'invalid_duration' | 'invalid_time';

export interface ScheduleInstantFailure {
  code: ScheduleInstantFailureCode;
  message: string;
}

export type ScheduleInstantResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ScheduleInstantFailure };

export function isValidScheduleBlockDurationMinutes(minutes: number): boolean {
  if (!Number.isInteger(minutes)) {
    return false;
  }

  return minutes >= SCHEDULE_BLOCK_MIN_MINUTES
    && minutes <= SCHEDULE_BLOCK_MAX_MINUTES
    && minutes % SCHEDULE_BLOCK_STEP_MINUTES === 0;
}

export function elapsedMinutesBetween(startIso: string, endIso: string): number {
  const start = Temporal.Instant.from(startIso);
  const end = Temporal.Instant.from(endIso);
  return start.until(end).total({ unit: 'minutes' });
}

export function addElapsedMinutesToInstant(startIso: string, minutes: number): string {
  return Temporal.Instant.from(startIso)
    .add({ minutes })
    .toString();
}

function classifyTemporalDisambiguationError(error: unknown): ScheduleInstantFailure {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();

  if (lower.includes('ambiguous') || lower.includes('offset')) {
    return {
      code: 'ambiguous',
      message: 'This local time is ambiguous because of daylight saving time. Choose a different time.',
    };
  }

  if (lower.includes('nonexistent') || lower.includes('does not exist')) {
    return {
      code: 'nonexistent',
      message: 'This local time does not exist because of daylight saving time. Choose a different time.',
    };
  }

  return {
    code: 'invalid_time',
    message: 'This date and time is not valid in the selected timezone.',
  };
}

function zonedWallClockFromPlainDate(
  plainDate: Temporal.PlainDate,
  hour: number,
  minute: number,
  timeZone: string,
): ScheduleInstantResult<Temporal.ZonedDateTime> {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return {
      ok: false,
      error: { code: 'invalid_time', message: 'Choose a valid start time.' },
    };
  }

  const time = Temporal.PlainTime.from({ hour, minute, second: 0 }).toString();
  const input = `${plainDate.toString()}T${time}[${timeZone}]`;

  try {
    return {
      ok: true,
      value: Temporal.ZonedDateTime.from(input, { disambiguation: 'reject' }),
    };
  } catch (error) {
    return { ok: false, error: classifyTemporalDisambiguationError(error) };
  }
}

export function wallClockOnPlainDateToInstant(
  plainDate: Temporal.PlainDate,
  hour: number,
  minute: number,
  timeZone: string,
): ScheduleInstantResult<{ startIso: string; endIso: string; durationMinutes: number }> {
  const zoned = zonedWallClockFromPlainDate(plainDate, hour, minute, timeZone);
  if (!zoned.ok) {
    return zoned;
  }

  return {
    ok: true,
    value: {
      startIso: zoned.value.toInstant().toString(),
      endIso: zoned.value.toInstant().toString(),
      durationMinutes: 0,
    },
  };
}

export function wallClockRangeOnPlainDate(
  plainDate: Temporal.PlainDate,
  hour: number,
  minute: number,
  durationMinutes: number,
  timeZone: string,
): ScheduleInstantResult<{ startIso: string; endIso: string }> {
  if (!isValidScheduleBlockDurationMinutes(durationMinutes)) {
    return {
      ok: false,
      error: {
        code: 'invalid_duration',
        message: `Duration must be between ${SCHEDULE_BLOCK_MIN_MINUTES} and ${SCHEDULE_BLOCK_MAX_MINUTES} minutes in ${SCHEDULE_BLOCK_STEP_MINUTES}-minute steps.`,
      },
    };
  }

  const startZoned = zonedWallClockFromPlainDate(plainDate, hour, minute, timeZone);
  if (!startZoned.ok) {
    return startZoned;
  }

  const endZdt = startZoned.value.add({ minutes: durationMinutes });
  return {
    ok: true,
    value: {
      startIso: startZoned.value.toInstant().toString(),
      endIso: endZdt.toInstant().toString(),
    },
  };
}

export function snapDateToQuarterHourInTimeZone(
  date: Date,
  timeZone: string,
): ScheduleInstantResult<{ startIso: string }> {
  const instant = Temporal.Instant.fromEpochMilliseconds(date.getTime());
  const zdt = instant.toZonedDateTimeISO(timeZone);
  const totalMinutes = zdt.hour * 60 + zdt.minute;
  const snapped = Math.round(totalMinutes / SCHEDULE_BLOCK_STEP_MINUTES) * SCHEDULE_BLOCK_STEP_MINUTES;
  const hour = Math.floor(snapped / 60);
  const minute = snapped % 60;

  if (hour >= 24) {
    return {
      ok: false,
      error: { code: 'invalid_time', message: 'Choose an earlier time slot.' },
    };
  }

  try {
    const snappedZdt = zdt.with({
      hour,
      minute,
      second: 0,
      millisecond: 0,
      microsecond: 0,
      nanosecond: 0,
    });
    return { ok: true, value: { startIso: snappedZdt.toInstant().toString() } };
  } catch (error) {
    return { ok: false, error: classifyTemporalDisambiguationError(error) };
  }
}

export function timedRangeFromSnappedDrop(
  date: Date,
  timeZone: string,
  durationMinutes: number,
): ScheduleInstantResult<{ startIso: string; endIso: string }> {
  if (!isValidScheduleBlockDurationMinutes(durationMinutes)) {
    return {
      ok: false,
      error: {
        code: 'invalid_duration',
        message: `Duration must be between ${SCHEDULE_BLOCK_MIN_MINUTES} and ${SCHEDULE_BLOCK_MAX_MINUTES} minutes in ${SCHEDULE_BLOCK_STEP_MINUTES}-minute steps.`,
      },
    };
  }

  const snapped = snapDateToQuarterHourInTimeZone(date, timeZone);
  if (!snapped.ok) {
    return snapped;
  }

  return {
    ok: true,
    value: {
      startIso: snapped.value.startIso,
      endIso: addElapsedMinutesToInstant(snapped.value.startIso, durationMinutes),
    },
  };
}

export function plainDateIsoFromDropDate(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);
}