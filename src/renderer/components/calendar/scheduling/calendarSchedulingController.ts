import type { Task } from '../../../types/task';
import { isActiveTaskStatus } from '../../../../shared/scheduling/classification';
import { plainDateFromIsoDate } from '../calendarPlainDate';

const TASK_ID_ATTR = 'data-task-id';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CalendarWorkspaceViewType =
  | 'dayGridMonth'
  | 'timeGridWeek'
  | 'timeGridDay'
  | 'multiMonthYear';

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function parseTaskIdFromDraggedElement(draggedEl: HTMLElement | null): string | null {
  if (!draggedEl) {
    return null;
  }

  const fromSelf = draggedEl.getAttribute(TASK_ID_ATTR);
  if (fromSelf && isUuid(fromSelf)) {
    return fromSelf;
  }

  let parent: HTMLElement | null = draggedEl;
  while (parent) {
    if (parent.classList.contains('calendar-task-row')) {
      const fromRow = parent.getAttribute(TASK_ID_ATTR);
      if (fromRow && isUuid(fromRow)) {
        return fromRow;
      }
      break;
    }
    parent = parent.parentElement;
  }

  return null;
}

export function resolveTaskForScheduling(
  taskId: string | null,
  tasksById: ReadonlyMap<string, Task>,
): Task | null {
  if (!taskId) {
    return null;
  }

  const task = tasksById.get(taskId);
  if (!task || !isActiveTaskStatus(task.status)) {
    return null;
  }

  return task;
}

export function isTimeGridView(viewType: string): boolean {
  return viewType === 'timeGridWeek' || viewType === 'timeGridDay';
}

export function shouldOpenQuickSchedule(viewType: string, allDay: boolean): boolean {
  if (allDay) {
    return true;
  }

  return !isTimeGridView(viewType);
}

export function plainDateFromDrop(
  date: Date,
  timeZone: string,
  dateStr?: string,
): ReturnType<typeof plainDateFromIsoDate> {
  if (dateStr && /^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const iso = dateStr.slice(0, 10);
    const fromStr = plainDateFromIsoDate(iso);
    if (fromStr) {
      return fromStr;
    }
  }

  const civilIso = new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);
  return plainDateFromIsoDate(civilIso);
}

export function createDragOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `drag-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export const UNSCHEDULE_DROP_TARGET_ATTR = 'data-unschedule-drop-target';

export function isUnscheduleDropHit(clientX: number, clientY: number): boolean {
  const element = document.elementFromPoint(clientX, clientY);
  if (!element) {
    return false;
  }

  return Boolean(element.closest(`[${UNSCHEDULE_DROP_TARGET_ATTR}="true"]`));
}