import { useCallback, useRef } from 'react';
import type { Task, TaskPriority } from '../../types/task';
import { useCalendarSchedulingContext } from './scheduling/CalendarSchedulingProvider';
import { productionSchedulingMutationsEnabled } from './scheduling/calendarSchedulingProductionGate';

const PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

type TaskScheduleDrawerRowProps = {
  task: Task;
  activeBlockCount?: number;
  variant: 'unscheduled' | 'scheduled';
  primaryBlockId?: string | null;
};

export function TaskScheduleDrawerRow({
  task,
  activeBlockCount = 0,
  variant,
  primaryBlockId = null,
}: TaskScheduleDrawerRowProps): JSX.Element {
  const schedulingMutationsEnabled = productionSchedulingMutationsEnabled();
  const rowRef = useRef<HTMLDivElement>(null);
  const scheduling = useCalendarSchedulingContext();

  const openSchedule = useCallback(() => {
    const rect = rowRef.current?.getBoundingClientRect() ?? null;
    scheduling.openQuickScheduleForTask(task.id, rect);
  }, [scheduling, task.id]);

  const unschedule = useCallback(() => {
    if (!primaryBlockId) {
      return;
    }
    void scheduling.requestUnscheduleBlock(primaryBlockId);
  }, [primaryBlockId, scheduling]);

  return (
    <div
      ref={rowRef}
      className="calendar-task-row"
      data-variant={variant}
      data-task-id={task.id}
      data-scheduling-mutations-enabled={schedulingMutationsEnabled ? 'true' : 'false'}
    >
      {schedulingMutationsEnabled ? (
        <span className="calendar-task-row__drag" aria-hidden="true" title="Drag to calendar">
          ⋮⋮
        </span>
      ) : null}
      <div className="calendar-task-row__main">
        <div className="calendar-task-row__title">{task.title}</div>
        <div className="calendar-task-row__meta">
          <span className={`calendar-task-row__priority calendar-task-row__priority--${task.priority}`}>
            {PRIORITY_LABELS[task.priority]}
          </span>
          {variant === 'scheduled' ? (
            <span className="calendar-task-row__blocks">
              {activeBlockCount} scheduled block{activeBlockCount === 1 ? '' : 's'}
            </span>
          ) : null}
        </div>
      </div>
      <div className="calendar-task-row__actions">
        {variant === 'unscheduled' ? (
          <button
            type="button"
            className="calendar-task-row__action"
            onClick={openSchedule}
            disabled={!schedulingMutationsEnabled}
          >
            Schedule
          </button>
        ) : (
          <button
            type="button"
            className="calendar-task-row__action"
            onClick={unschedule}
            disabled={!schedulingMutationsEnabled || !primaryBlockId}
          >
            Unschedule
          </button>
        )}
      </div>
    </div>
  );
}