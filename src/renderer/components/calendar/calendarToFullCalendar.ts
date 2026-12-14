import type { UnifiedCalendarItem } from '../../../shared/calendar/unifiedCalendarItem';
import { productionSchedulingMutationsEnabled } from './scheduling/calendarSchedulingProductionGate';

const ASUNA_CLASS = 'calendar-fc-event--asuna';
const GOOGLE_CLASS = 'calendar-fc-event--google';

export function unifiedItemToFullCalendarEvent(item: UnifiedCalendarItem): Record<string, unknown> {
  const className = item.source === 'asuna_schedule_block' ? ASUNA_CLASS : GOOGLE_CLASS;
  const mutationsEnabled = productionSchedulingMutationsEnabled();
  const capabilities = mutationsEnabled
    ? item.capabilities
    : { canEdit: false, canDrag: false, canResize: false };
  const editable = capabilities.canDrag || capabilities.canResize;
  const core = {
    id: item.id,
    title: item.title,
    start: item.start,
    end: item.end,
    editable,
    startEditable: capabilities.canDrag,
    durationEditable: capabilities.canResize,
    classNames: [className],
    extendedProps: { unifiedItemId: item.id },
  };

  if (item.allDay) {
    return { ...core, allDay: true };
  }

  return { ...core, allDay: false };
}

export function productionCalendarInteractionDisabled(): {
  editable: boolean;
  eventStartEditable: boolean;
  eventDurationEditable: boolean;
  droppable: boolean;
  selectable: boolean;
} {
  return {
    editable: false,
    eventStartEditable: false,
    eventDurationEditable: false,
    droppable: false,
    selectable: false,
  };
}

export function productionCalendarSchedulingInteraction(): {
  editable: boolean;
  eventStartEditable: boolean;
  eventDurationEditable: boolean;
  droppable: boolean;
  selectable: boolean;
  snapDuration: string;
  eventOverlap: boolean;
} {
  return {
    editable: true,
    eventStartEditable: true,
    eventDurationEditable: true,
    droppable: true,
    selectable: false,
    snapDuration: '00:15:00',
    eventOverlap: true,
  };
}