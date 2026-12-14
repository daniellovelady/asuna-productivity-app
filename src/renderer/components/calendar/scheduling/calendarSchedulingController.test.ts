/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it } from 'vitest';
import type { Task } from '../../../types/task';
import {
  parseTaskIdFromDraggedElement,
  resolveTaskForScheduling,
  shouldOpenQuickSchedule,
} from './calendarSchedulingController';

const task: Task = {
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  title: 'Essay',
  status: 'pending',
  priority: 'medium',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  description: null,
  completedAt: null,
};

describe('calendarSchedulingController', () => {
  it('parses task id from row element', () => {
    const row = document.createElement('div');
    row.className = 'calendar-task-row';
    row.setAttribute('data-task-id', task.id);
    const handle = document.createElement('span');
    row.append(handle);

    expect(parseTaskIdFromDraggedElement(handle)).toBe(task.id);
  });

  it('rejects completed tasks', () => {
    const map = new Map([[task.id, { ...task, status: 'completed' as const }]]);
    expect(resolveTaskForScheduling(task.id, map)).toBeNull();
  });

  it('routes month drops to quick schedule', () => {
    expect(shouldOpenQuickSchedule('dayGridMonth', false)).toBe(true);
    expect(shouldOpenQuickSchedule('timeGridWeek', false)).toBe(false);
    expect(shouldOpenQuickSchedule('timeGridWeek', true)).toBe(true);
  });
});