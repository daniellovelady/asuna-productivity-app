import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  DropInfo,
  EventDragStartInfo,
  EventDragStopInfo,
  EventDropInfo,
  EventResizeDoneInfo,
} from '@fullcalendar/react';
import { Temporal } from 'temporal-polyfill';
import type { AsunaScheduleBlockItem, UnifiedCalendarItem } from '../../../../shared/calendar/unifiedCalendarItem';
import {
  addElapsedMinutesToInstant,
  elapsedMinutesBetween,
  snapDateToQuarterHourInTimeZone,
  timedRangeFromSnappedDrop,
} from '../../../../shared/scheduling/scheduleInstant';
import { ScheduleBlockConflictError } from '../../../services/scheduleBlockService';
import { usePreferences } from '../../../context/PreferencesProvider';
import type { useCalendarWorkspace } from '../../../hooks/useCalendarWorkspace';
import type { Task } from '../../../types/task';
import { mountExternalTaskDraggable } from './calendarExternalDraggable';
import {
  createDragOperationId,
  isUnscheduleDropHit,
  parseTaskIdFromDraggedElement,
  plainDateFromDrop,
  resolveTaskForScheduling,
  shouldOpenQuickSchedule,
} from './calendarSchedulingController';
import { QuickSchedulePopover, type QuickScheduleDraft } from './QuickSchedulePopover';
import { SchedulingToast } from './SchedulingToast';
import {
  productionSchedulingMutationsEnabled,
  SCHEDULING_MUTATIONS_DISABLED_MESSAGE,
} from './calendarSchedulingProductionGate';
import { productionCalendarInteractionDisabled } from '../calendarToFullCalendar';

type Workspace = ReturnType<typeof useCalendarWorkspace>;

type UndoPayload = {
  blockId: string;
  expectedUpdatedAt: string;
  cancelReason: 'user_unscheduled';
  taskTitle: string;
  accountUserId: string;
};

type CalendarSchedulingContextValue = {
  interactionOptions: {
    droppable: boolean;
    editable: boolean;
    eventStartEditable: boolean;
    eventDurationEditable: boolean;
    snapDuration: string;
    eventOverlap: boolean;
  };
  dropAccept: (draggedEl: HTMLElement) => boolean;
  eventAllow: (dropInfo: unknown, draggedEvent: unknown) => boolean;
  onDrop: (info: DropInfo) => void;
  onEventDragStart: (info: EventDragStartInfo) => void;
  onEventDragStop: (info: EventDragStopInfo) => void;
  onEventDrop: (info: EventDropInfo) => void;
  onEventResize: (info: EventResizeDoneInfo) => void;
  registerDrawerContainer: (element: HTMLElement | null) => void;
  openQuickScheduleForTask: (taskId: string, anchorRect: DOMRect | null) => void;
  requestUnscheduleBlock: (blockId: string) => Promise<void>;
  unscheduleHighlighted: boolean;
  schedulingError: string | null;
  clearSchedulingError: () => void;
};

const CalendarSchedulingContext = createContext<CalendarSchedulingContextValue | null>(null);

export function useCalendarSchedulingContext(): CalendarSchedulingContextValue {
  const value = useContext(CalendarSchedulingContext);
  if (!value) {
    throw new Error('useCalendarSchedulingContext must be used within CalendarSchedulingProvider.');
  }
  return value;
}

type CalendarSchedulingProviderProps = {
  workspace: Workspace;
  tasks: readonly Task[];
  timeZone: string;
  activeViewRef: RefObject<string>;
  authUserId: string | null;
  children: ReactNode;
};

function resolveScheduleBlockItem(
  unifiedItemId: string | undefined,
  itemsById: Map<string, UnifiedCalendarItem>,
): AsunaScheduleBlockItem | null {
  if (!unifiedItemId) {
    return null;
  }
  const item = itemsById.get(unifiedItemId);
  if (!item || item.source !== 'asuna_schedule_block') {
    return null;
  }
  return item;
}

export function CalendarSchedulingProvider({
  workspace,
  tasks,
  timeZone,
  activeViewRef,
  authUserId,
  children,
}: CalendarSchedulingProviderProps): JSX.Element {
  const schedulingMutationsEnabled = productionSchedulingMutationsEnabled();
  const { preferences } = usePreferences();

  const rejectMutation = useCallback(() => {
    setSchedulingError(SCHEDULING_MUTATIONS_DISABLED_MESSAGE);
  }, []);
  const [schedulingError, setSchedulingError] = useState<string | null>(null);
  const [quickDraft, setQuickDraft] = useState<QuickScheduleDraft | null>(null);
  const [quickAnchor, setQuickAnchor] = useState<DOMRect | null>(null);
  const [quickSubmitting, setQuickSubmitting] = useState(false);
  const [undo, setUndo] = useState<UndoPayload | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [unscheduleHighlighted, setUnscheduleHighlighted] = useState(false);
  const [pendingBlockIds, setPendingBlockIds] = useState<ReadonlySet<string>>(() => new Set());

  const drawerContainerRef = useRef<HTMLElement | null>(null);
  const draggableRef = useRef<ReturnType<typeof mountExternalTaskDraggable> | null>(null);
  const handledOpsRef = useRef<Set<string>>(new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const internalDragRef = useRef<{
    blockId: string;
    updatedAt: string;
    durationMinutes: number;
    dragOpId: string;
    suppressEventDrop: boolean;
  } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const itemsById = useMemo(() => {
    const map = new Map<string, UnifiedCalendarItem>();
    for (const item of workspace.unifiedItems) {
      map.set(item.id, item);
    }
    return map;
  }, [workspace.unifiedItems]);

  const defaultDurationMinutes = preferences.defaultScheduleBlockMinutes;

  const clearUndoTimer = useCallback(() => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);

  const dismissUndo = useCallback(() => {
    clearUndoTimer();
    setUndo(null);
  }, [clearUndoTimer]);

  useEffect(() => {
    return () => {
      clearUndoTimer();
      draggableRef.current?.destroy();
    };
  }, [clearUndoTimer]);

  const setBlockPending = useCallback((blockId: string, pending: boolean) => {
    setPendingBlockIds((prev) => {
      const next = new Set(prev);
      if (pending) {
        next.add(blockId);
      } else {
        next.delete(blockId);
      }
      return next;
    });
  }, []);

  const runCreate = useCallback(async (input: {
    taskId: string;
    startIso: string;
    endIso: string;
    inFlightKey: string;
    dragOpId: string;
  }) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    if (inFlightRef.current.has(input.inFlightKey)) {
      return;
    }
    inFlightRef.current.add(input.inFlightKey);

    try {
      const block = await workspace.scheduleBlockService.createScheduleBlock({
        id: input.dragOpId,
        taskId: input.taskId,
        scheduledStartAt: input.startIso,
        scheduledEndAt: input.endIso,
        timezone: timeZone,
      });
      workspace.upsertScheduleBlock(block);
      workspace.notifyMutation();
    } catch (error) {
      try {
        const range = workspace.scheduleBlocks.length > 0
          ? {
              rangeStart: workspace.scheduleBlocks[0].scheduledStartAt,
              rangeEnd: workspace.scheduleBlocks[workspace.scheduleBlocks.length - 1].scheduledEndAt,
            }
          : null;
        if (range) {
          const existing = await workspace.scheduleBlockService.listScheduleBlocks({
            rangeStart: range.rangeStart,
            rangeEnd: range.rangeEnd,
          });
          const matches = existing.filter(
            (block) => block.taskId === input.taskId && block.scheduledStartAt === input.startIso,
          );
          if (matches.length === 1) {
            workspace.upsertScheduleBlock(matches[0]);
            workspace.notifyMutation();
            return;
          }
        }
      } catch {
        // ignore reconcile errors
      }

      setSchedulingError(
        error instanceof Error ? error.message : 'Could not create schedule block.',
      );
    } finally {
      inFlightRef.current.delete(input.inFlightKey);
      handledOpsRef.current.add(input.dragOpId);
    }
  }, [rejectMutation, schedulingMutationsEnabled, timeZone, workspace]);

  const onDrop = useCallback((info: DropInfo) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    const dragOpId = createDragOperationId();
    const taskId = parseTaskIdFromDraggedElement(info.draggedEl);
    const task = resolveTaskForScheduling(taskId, tasksById);
    if (!task) {
      setSchedulingError('This task cannot be scheduled.');
      return;
    }

    const viewType = activeViewRef.current ?? info.view.type;

    if (shouldOpenQuickSchedule(viewType, info.allDay)) {
      const plainDate = plainDateFromDrop(info.date, timeZone, info.dateStr);
      if (!plainDate) {
        setSchedulingError('Could not read the drop date.');
        return;
      }

      const zoned = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(info.date);
      const hour = Number(zoned.find((part) => part.type === 'hour')?.value ?? 9);
      const minute = Number(zoned.find((part) => part.type === 'minute')?.value ?? 0);

      setQuickDraft({
        taskId: task.id,
        taskTitle: task.title,
        plainDate,
        hour: info.allDay ? 9 : hour,
        minute: info.allDay ? 0 : minute,
        durationMinutes: defaultDurationMinutes,
      });
      setQuickAnchor(info.draggedEl.getBoundingClientRect());
      handledOpsRef.current.add(dragOpId);
      return;
    }

    const timed = timedRangeFromSnappedDrop(info.date, timeZone, defaultDurationMinutes);
    if (!timed.ok) {
      setSchedulingError(timed.error.message);
      return;
    }

    const inFlightKey = `create:${task.id}:${timed.value.startIso}`;
    void runCreate({
      taskId: task.id,
      startIso: timed.value.startIso,
      endIso: timed.value.endIso,
      inFlightKey,
      dragOpId,
    });
  }, [activeViewRef, defaultDurationMinutes, rejectMutation, runCreate, schedulingMutationsEnabled, tasksById, timeZone]);

  const dropAccept = useCallback((draggedEl: HTMLElement) => {
    if (!schedulingMutationsEnabled) {
      return false;
    }

    const taskId = parseTaskIdFromDraggedElement(draggedEl);
    return resolveTaskForScheduling(taskId, tasksById) !== null;
  }, [schedulingMutationsEnabled, tasksById]);

  const eventAllow = useCallback((_dropInfo: unknown, draggedEvent: unknown) => {
    if (!schedulingMutationsEnabled) {
      return false;
    }

    const viewType = activeViewRef.current;
    if (viewType !== 'timeGridWeek' && viewType !== 'timeGridDay') {
      return false;
    }

    const event = draggedEvent as { extendedProps?: { unifiedItemId?: string } } | null;
    const item = resolveScheduleBlockItem(event?.extendedProps?.unifiedItemId, itemsById);
    if (!item) {
      return false;
    }
    if (pendingBlockIds.has(item.scheduleBlockId)) {
      return false;
    }
    return true;
  }, [activeViewRef, itemsById, pendingBlockIds, schedulingMutationsEnabled]);

  const onEventDragStart = useCallback((info: EventDragStartInfo) => {
    if (!schedulingMutationsEnabled) {
      return;
    }

    const item = resolveScheduleBlockItem(
      info.event.extendedProps.unifiedItemId as string | undefined,
      itemsById,
    );
    if (!item) {
      return;
    }

    const block = workspace.scheduleBlocksById.get(item.scheduleBlockId);
    if (!block) {
      return;
    }

    const durationMinutes = elapsedMinutesBetween(block.scheduledStartAt, block.scheduledEndAt);
    internalDragRef.current = {
      blockId: block.id,
      updatedAt: block.updatedAt,
      durationMinutes,
      dragOpId: createDragOperationId(),
      suppressEventDrop: false,
    };
    setUnscheduleHighlighted(true);
  }, [itemsById, workspace.scheduleBlocksById]);

  const finalizeUnschedule = useCallback(async (blockId: string, expectedUpdatedAt: string) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    if (inFlightRef.current.has(`cancel:${blockId}`)) {
      return;
    }
    inFlightRef.current.add(`cancel:${blockId}`);
    setBlockPending(blockId, true);

    try {
      const cancelled = await workspace.scheduleBlockService.cancelScheduleBlock(
        blockId,
        expectedUpdatedAt,
      );
      workspace.upsertScheduleBlock(cancelled);
      workspace.notifyMutation();

      if (authUserId) {
        clearUndoTimer();
        setUndo({
          blockId: cancelled.id,
          expectedUpdatedAt: cancelled.updatedAt,
          cancelReason: 'user_unscheduled',
          taskTitle: cancelled.taskTitleSnapshot,
          accountUserId: authUserId,
        });
        undoTimerRef.current = setTimeout(() => {
          setUndo(null);
          undoTimerRef.current = null;
        }, 10_000);
      }
    } catch (error) {
      setSchedulingError(
        error instanceof Error ? error.message : 'Could not unschedule this block.',
      );
      workspace.reloadRange();
    } finally {
      inFlightRef.current.delete(`cancel:${blockId}`);
      setBlockPending(blockId, false);
      internalDragRef.current = null;
    }
  }, [authUserId, clearUndoTimer, rejectMutation, schedulingMutationsEnabled, setBlockPending, workspace]);

  const onEventDragStop = useCallback((info: EventDragStopInfo) => {
    if (!schedulingMutationsEnabled) {
      return;
    }

    setUnscheduleHighlighted(false);
    const session = internalDragRef.current;
    if (!session) {
      return;
    }

    const jsEvent = info.jsEvent as MouseEvent | undefined;
    if (jsEvent && isUnscheduleDropHit(jsEvent.clientX, jsEvent.clientY)) {
      session.suppressEventDrop = true;
      void finalizeUnschedule(session.blockId, session.updatedAt);
      return;
    }

    const captured = session;
    requestAnimationFrame(() => {
      if (internalDragRef.current === captured && !captured.suppressEventDrop) {
        internalDragRef.current = null;
      }
    });
  }, [finalizeUnschedule, schedulingMutationsEnabled]);

  const onEventDrop = useCallback(async (info: EventDropInfo) => {
    if (!schedulingMutationsEnabled) {
      info.revert();
      rejectMutation();
      return;
    }

    const session = internalDragRef.current;
    if (session?.suppressEventDrop) {
      internalDragRef.current = null;
      info.revert();
      return;
    }

    const item = resolveScheduleBlockItem(
      info.event.extendedProps.unifiedItemId as string | undefined,
      itemsById,
    );
    if (!item) {
      info.revert();
      return;
    }

    const block = workspace.scheduleBlocksById.get(item.scheduleBlockId);
    if (!block) {
      info.revert();
      return;
    }

    const viewType = activeViewRef.current;
    if (viewType !== 'timeGridWeek' && viewType !== 'timeGridDay') {
      info.revert();
      return;
    }

    const start = info.event.start;
    const end = info.event.end;
    if (!start || !end) {
      info.revert();
      return;
    }

    const durationMinutes = session?.durationMinutes
      ?? elapsedMinutesBetween(block.scheduledStartAt, block.scheduledEndAt);
    const snapped = snapDateToQuarterHourInTimeZone(start, timeZone);
    if (!snapped.ok) {
      info.revert();
      setSchedulingError(snapped.error.message);
      return;
    }

    const startIso = snapped.value.startIso;
    const endIso = addElapsedMinutesToInstant(startIso, durationMinutes);

    setBlockPending(block.id, true);
    try {
      const moved = await workspace.scheduleBlockService.moveScheduleBlock(
        block.id,
        { scheduledStartAt: startIso, scheduledEndAt: endIso, timezone: timeZone },
        block.updatedAt,
      );
      workspace.upsertScheduleBlock(moved);
      workspace.notifyMutation();
    } catch (error) {
      info.revert();
      if (error instanceof ScheduleBlockConflictError) {
        workspace.reloadRange();
        workspace.reloadActiveBlocks();
        setSchedulingError(error.message);
      } else {
        setSchedulingError(
          error instanceof Error ? error.message : 'Could not move schedule block.',
        );
      }
    } finally {
      setBlockPending(block.id, false);
      internalDragRef.current = null;
    }
  }, [activeViewRef, itemsById, rejectMutation, schedulingMutationsEnabled, setBlockPending, timeZone, workspace]);

  const onEventResize = useCallback(async (info: EventResizeDoneInfo) => {
    if (!schedulingMutationsEnabled) {
      info.revert();
      rejectMutation();
      return;
    }

    const item = resolveScheduleBlockItem(
      info.event.extendedProps.unifiedItemId as string | undefined,
      itemsById,
    );
    if (!item) {
      info.revert();
      return;
    }

    const block = workspace.scheduleBlocksById.get(item.scheduleBlockId);
    if (!block || !info.event.start || !info.event.end) {
      info.revert();
      return;
    }

    const startIso = info.event.start.toISOString();
    const endIso = info.event.end.toISOString();

    setBlockPending(block.id, true);
    try {
      const updated = await workspace.scheduleBlockService.updateScheduleBlockTime(
        block.id,
        { scheduledStartAt: startIso, scheduledEndAt: endIso, timezone: timeZone },
        block.updatedAt,
      );
      workspace.upsertScheduleBlock(updated);
      workspace.notifyMutation();
    } catch (error) {
      info.revert();
      if (error instanceof ScheduleBlockConflictError) {
        workspace.reloadRange();
        workspace.reloadActiveBlocks();
        setSchedulingError(error.message);
      } else {
        setSchedulingError(
          error instanceof Error ? error.message : 'Could not resize schedule block.',
        );
      }
    } finally {
      setBlockPending(block.id, false);
    }
  }, [itemsById, setBlockPending, timeZone, workspace]);

  const registerDrawerContainer = useCallback((element: HTMLElement | null) => {
    drawerContainerRef.current = element;
    draggableRef.current?.destroy();
    draggableRef.current = null;

    if (!element || !schedulingMutationsEnabled) {
      return;
    }

    draggableRef.current = mountExternalTaskDraggable({
      container: element,
      itemSelector: '.calendar-task-row[data-task-id]',
      defaultDurationMinutes,
      resolveTitle: (taskId) => tasksById.get(taskId)?.title ?? null,
    });
  }, [defaultDurationMinutes, schedulingMutationsEnabled, tasksById]);

  const openQuickScheduleForTask = useCallback((taskId: string, anchorRect: DOMRect | null) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    const task = resolveTaskForScheduling(taskId, tasksById);
    if (!task) {
      setSchedulingError('This task cannot be scheduled.');
      return;
    }

    const plainDate = todayPlainDateInTimeZone(timeZone);
    setQuickDraft({
      taskId: task.id,
      taskTitle: task.title,
      plainDate,
      hour: 9,
      minute: 0,
      durationMinutes: defaultDurationMinutes,
    });
    setQuickAnchor(anchorRect);
  }, [defaultDurationMinutes, rejectMutation, schedulingMutationsEnabled, tasksById, timeZone]);

  const requestUnscheduleBlock = useCallback(async (blockId: string) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    const block = workspace.scheduleBlocksById.get(blockId);
    if (!block || block.status !== 'scheduled') {
      return;
    }
    await finalizeUnschedule(block.id, block.updatedAt);
  }, [finalizeUnschedule, rejectMutation, schedulingMutationsEnabled, workspace.scheduleBlocksById]);

  const handleQuickSchedule = useCallback(async (range: { startIso: string; endIso: string }) => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    if (!quickDraft) {
      return;
    }
    setQuickSubmitting(true);
    const dragOpId = createDragOperationId();
    const inFlightKey = `create:${quickDraft.taskId}:${range.startIso}`;
    try {
      await runCreate({
        taskId: quickDraft.taskId,
        startIso: range.startIso,
        endIso: range.endIso,
        inFlightKey,
        dragOpId,
      });
      setQuickDraft(null);
      setQuickAnchor(null);
    } finally {
      setQuickSubmitting(false);
    }
  }, [quickDraft, rejectMutation, runCreate, schedulingMutationsEnabled]);

  const handleUndo = useCallback(async () => {
    if (!schedulingMutationsEnabled) {
      rejectMutation();
      return;
    }

    if (!undo || undoBusy) {
      return;
    }
    if (!authUserId || authUserId !== undo.accountUserId) {
      dismissUndo();
      return;
    }

    setUndoBusy(true);
    try {
      const restored = await workspace.scheduleBlockService.restoreScheduleBlock(
        undo.blockId,
        undo.expectedUpdatedAt,
        { cancelReason: undo.cancelReason },
      );
      workspace.upsertScheduleBlock(restored);
      workspace.notifyMutation();
      dismissUndo();
    } catch (error) {
      setSchedulingError(
        error instanceof Error ? error.message : 'Undo is no longer available.',
      );
      dismissUndo();
      workspace.reloadRange();
    } finally {
      setUndoBusy(false);
    }
  }, [
    authUserId,
    dismissUndo,
    rejectMutation,
    schedulingMutationsEnabled,
    undo,
    undoBusy,
    workspace,
  ]);

  const readOnlyInteraction = useMemo(() => productionCalendarInteractionDisabled(), []);

  const value = useMemo<CalendarSchedulingContextValue>(() => ({
    interactionOptions: schedulingMutationsEnabled
      ? {
          droppable: true,
          editable: true,
          eventStartEditable: true,
          eventDurationEditable: true,
          snapDuration: '00:15:00',
          eventOverlap: true,
        }
      : readOnlyInteraction,
    dropAccept,
    eventAllow,
    onDrop,
    onEventDragStart,
    onEventDragStop,
    onEventDrop,
    onEventResize,
    registerDrawerContainer,
    openQuickScheduleForTask,
    requestUnscheduleBlock,
    unscheduleHighlighted: unscheduleHighlighted,
    schedulingError,
    clearSchedulingError: () => setSchedulingError(null),
  }), [
    dropAccept,
    eventAllow,
    onDrop,
    onEventDragStart,
    onEventDragStop,
    onEventDrop,
    onEventResize,
    registerDrawerContainer,
    openQuickScheduleForTask,
    requestUnscheduleBlock,
    schedulingError,
    unscheduleHighlighted,
    readOnlyInteraction,
    schedulingMutationsEnabled,
  ]);

  return (
    <CalendarSchedulingContext.Provider value={value}>
      {children}
      {schedulingMutationsEnabled && quickDraft ? (
        <QuickSchedulePopover
          draft={quickDraft}
          timeZone={timeZone}
          anchorRect={quickAnchor}
          onCancel={() => {
            setQuickDraft(null);
            setQuickAnchor(null);
          }}
          onSchedule={(range) => void handleQuickSchedule(range)}
          isSubmitting={quickSubmitting}
        />
      ) : null}
      {schedulingMutationsEnabled && undo ? (
        <SchedulingToast
          message={`${undo.taskTitle} unscheduled`}
          actionLabel="Undo"
          onAction={() => void handleUndo()}
          onDismiss={dismissUndo}
        />
      ) : null}
    </CalendarSchedulingContext.Provider>
  );
}

function todayPlainDateInTimeZone(timeZone: string) {
  return Temporal.Now.zonedDateTimeISO(timeZone).toPlainDate();
}