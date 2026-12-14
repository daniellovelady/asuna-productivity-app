import { useEffect, useId, useMemo, useState } from 'react';
import { Temporal } from 'temporal-polyfill';
import {
  SCHEDULE_BLOCK_MAX_MINUTES,
  SCHEDULE_BLOCK_MIN_MINUTES,
  SCHEDULE_BLOCK_STEP_MINUTES,
} from '../../../../shared/preferences/validation';
import {
  elapsedMinutesBetween,
  isValidScheduleBlockDurationMinutes,
  wallClockRangeOnPlainDate,
} from '../../../../shared/scheduling/scheduleInstant';

export type QuickScheduleDraft = {
  taskId: string;
  taskTitle: string;
  plainDate: Temporal.PlainDate;
  hour: number;
  minute: number;
  durationMinutes: number;
};

type QuickSchedulePopoverProps = {
  draft: QuickScheduleDraft;
  timeZone: string;
  anchorRect: DOMRect | null;
  onCancel: () => void;
  onSchedule: (input: { startIso: string; endIso: string }) => void;
  isSubmitting: boolean;
};

function durationOptions(): number[] {
  const values: number[] = [];
  for (
    let minutes = SCHEDULE_BLOCK_MIN_MINUTES;
    minutes <= SCHEDULE_BLOCK_MAX_MINUTES;
    minutes += SCHEDULE_BLOCK_STEP_MINUTES
  ) {
    values.push(minutes);
  }
  return values;
}

function timeOptions(): Array<{ hour: number; minute: number; label: string }> {
  const options: Array<{ hour: number; minute: number; label: string }> = [];
  for (let hour = 0; hour < 24; hour += 1) {
    for (let minute = 0; minute < 60; minute += SCHEDULE_BLOCK_STEP_MINUTES) {
      const label = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      options.push({ hour, minute, label });
    }
  }
  return options;
}

export function QuickSchedulePopover({
  draft,
  timeZone,
  anchorRect,
  onCancel,
  onSchedule,
  isSubmitting,
}: QuickSchedulePopoverProps): JSX.Element | null {
  const titleId = useId();
  const [hour, setHour] = useState(draft.hour);
  const [minute, setMinute] = useState(draft.minute);
  const [durationMinutes, setDurationMinutes] = useState(draft.durationMinutes);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setHour(draft.hour);
    setMinute(draft.minute);
    setDurationMinutes(draft.durationMinutes);
    setError(null);
  }, [draft.durationMinutes, draft.hour, draft.minute, draft.plainDate, draft.taskId]);

  const preview = useMemo(
    () => wallClockRangeOnPlainDate(draft.plainDate, hour, minute, durationMinutes, timeZone),
    [draft.plainDate, durationMinutes, hour, minute, timeZone],
  );

  const style = anchorRect
    ? {
        top: `${Math.min(anchorRect.bottom + 8, window.innerHeight - 280)}px`,
        left: `${Math.min(anchorRect.left, window.innerWidth - 320)}px`,
      }
    : { top: '20%', left: '50%', transform: 'translateX(-50%)' };

  if (!anchorRect && typeof window === 'undefined') {
    return null;
  }

  return (
    <div className="calendar-quick-schedule" style={style} role="dialog" aria-labelledby={titleId}>
      <h4 id={titleId} className="calendar-quick-schedule__title">
        Schedule: {draft.taskTitle}
      </h4>
      <p className="calendar-quick-schedule__date">{draft.plainDate.toString()}</p>

      <label className="calendar-quick-schedule__field">
        Start time
        <select
          value={`${hour}:${minute}`}
          onChange={(event) => {
            const [h, m] = event.target.value.split(':').map((part) => Number(part));
            setHour(h);
            setMinute(m);
            setError(null);
          }}
        >
          {timeOptions().map((option) => (
            <option key={option.label} value={`${option.hour}:${option.minute}`}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label className="calendar-quick-schedule__field">
        Duration (minutes)
        <select
          value={durationMinutes}
          onChange={(event) => {
            setDurationMinutes(Number(event.target.value));
            setError(null);
          }}
        >
          {durationOptions().map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>

      {preview.ok ? (
        <p className="calendar-quick-schedule__preview">
          Ends at {Temporal.Instant.from(preview.value.endIso).toZonedDateTimeISO(timeZone).toPlainTime().toString()}{' '}
          ({elapsedMinutesBetween(preview.value.startIso, preview.value.endIso)} min)
        </p>
      ) : (
        <p className="settings-error" role="alert">{preview.error.message}</p>
      )}

      {error ? <p className="settings-error" role="alert">{error}</p> : null}

      <div className="calendar-quick-schedule__actions">
        <button type="button" onClick={onCancel} disabled={isSubmitting}>
          Cancel
        </button>
        <button
          type="button"
          className="refresh-button"
          disabled={isSubmitting || !preview.ok}
          onClick={() => {
            if (!preview.ok) {
              setError(preview.error.message);
              return;
            }
            if (!isValidScheduleBlockDurationMinutes(durationMinutes)) {
              setError('Choose a valid duration.');
              return;
            }
            onSchedule(preview.value);
          }}
        >
          Schedule
        </button>
      </div>
    </div>
  );
}