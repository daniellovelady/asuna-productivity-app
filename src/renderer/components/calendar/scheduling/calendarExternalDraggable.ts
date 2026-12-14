import { Draggable } from '@fullcalendar/react/interaction';

export type ExternalTaskDraggableOptions = {
  container: HTMLElement;
  itemSelector: string;
  defaultDurationMinutes: number;
  resolveTitle: (taskId: string) => string | null;
};

export function mountExternalTaskDraggable(options: ExternalTaskDraggableOptions): Draggable {
  return new Draggable(options.container, {
    itemSelector: options.itemSelector,
    eventData: (eventEl) => {
      const taskId = eventEl.getAttribute('data-task-id') ?? '';
      const title = options.resolveTitle(taskId) ?? 'Task';
      return {
        title,
        duration: { minutes: options.defaultDurationMinutes },
        create: false,
      };
    },
  });
}