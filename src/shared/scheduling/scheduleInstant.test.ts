import { describe, expect, it } from 'vitest';
import { Temporal } from 'temporal-polyfill';
import {
  addElapsedMinutesToInstant,
  elapsedMinutesBetween,
  timedRangeFromSnappedDrop,
  wallClockRangeOnPlainDate,
} from './scheduleInstant';

describe('scheduleInstant', () => {
  it('preserves elapsed minutes when shifting start', () => {
    const start = '2026-06-15T14:00:00.000Z';
    const end = '2026-06-15T15:30:00.000Z';
    expect(elapsedMinutesBetween(start, end)).toBe(90);
    expect(addElapsedMinutesToInstant('2026-06-16T14:00:00.000Z', 90))
      .toBe(Temporal.Instant.from('2026-06-16T15:30:00.000Z').toString());
  });

  it('accepts ordinary wall clock in Chicago', () => {
    const plain = Temporal.PlainDate.from('2026-06-15');
    const result = wallClockRangeOnPlainDate(plain, 10, 0, 60, 'America/Chicago');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(elapsedMinutesBetween(result.value.startIso, result.value.endIso)).toBe(60);
    }
  });

  it('rejects spring-forward gap time in Chicago', () => {
    const plain = Temporal.PlainDate.from('2026-03-08');
    const result = wallClockRangeOnPlainDate(plain, 2, 30, 60, 'America/Chicago');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(['ambiguous', 'nonexistent']).toContain(result.error.code);
    }
  });

  it('rejects fall-back ambiguous time in Chicago', () => {
    const plain = Temporal.PlainDate.from('2026-11-01');
    const result = wallClockRangeOnPlainDate(plain, 1, 30, 60, 'America/Chicago');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ambiguous');
    }
  });

  it('accepts ordinary date in Pacific/Auckland', () => {
    const plain = Temporal.PlainDate.from('2026-07-10');
    const result = wallClockRangeOnPlainDate(plain, 9, 15, 45, 'Pacific/Auckland');
    expect(result.ok).toBe(true);
  });

  it('snaps timed drop to 15-minute increments', () => {
    const drop = new Date('2026-06-15T14:07:00.000Z');
    const result = timedRangeFromSnappedDrop(drop, 'UTC', 60);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const start = Temporal.Instant.from(result.value.startIso).toZonedDateTimeISO('UTC');
      expect(start.minute).toBe(0);
      expect(elapsedMinutesBetween(result.value.startIso, result.value.endIso)).toBe(60);
    }
  });
});