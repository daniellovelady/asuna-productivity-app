import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from 'react';
import { logCalendarMemoryCounters } from '../diagnostics/calendarMemoryDiag';
import { shouldReplaceVisibleRange, visibleRangeKey } from './calendarVisibleRange';
import { buildUnifiedCalendarFeed, type SourceVisibilityState } from '../../shared/calendar/unifiedCalendarItem';
import type { CalendarEvent, CalendarListEntry } from '../../shared/calendar/types';
import type { ScheduleBlock } from '../../shared/scheduling/types';
import { isActiveScheduleBlock } from '../../shared/scheduling/classification';
import { calendarBridgeService } from '../services/calendarBridgeService';
import { resolveAuthContextTimeZone } from '../services/authContextTimeZone';
import { createScheduleBlockService } from '../services/scheduleBlockService';
import { supabase } from '../services/supabaseClient';
import { useAgenda } from './useAgenda';
import { useAuth } from './useAuth';

const scheduleBlockService = createScheduleBlockService(supabase);

export type VisibleRange = {
  rangeStart: string;
  rangeEnd: string;
};

function upsertBlock(list: ScheduleBlock[], block: ScheduleBlock): ScheduleBlock[] {
  const index = list.findIndex((entry) => entry.id === block.id);
  if (index === -1) {
    return [...list, block].sort((a, b) => a.scheduledStartAt.localeCompare(b.scheduledStartAt));
  }

  const next = list.slice();
  next[index] = block;
  return next;
}

function removeBlock(list: ScheduleBlock[], blockId: string): ScheduleBlock[] {
  return list.filter((entry) => entry.id !== blockId);
}

export function useCalendarWorkspace() {
  const agenda = useAgenda();
  const { user, authContextReady } = useAuth();
  const [timeZone, setTimeZone] = useState('UTC');
  const [timeZoneReady, setTimeZoneReady] = useState(false);
  const [visibleRange, setVisibleRange] = useState<VisibleRange | null>(null);
  const [googleEvents, setGoogleEvents] = useState<CalendarEvent[]>([]);
  const [calendarList, setCalendarList] = useState<CalendarListEntry[]>([]);
  const [scheduleBlocks, setScheduleBlocks] = useState<ScheduleBlock[]>([]);
  const [activeScheduleBlocks, setActiveScheduleBlocks] = useState<ScheduleBlock[]>([]);
  const [blocksLoading, setBlocksLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [mutationEpoch, setMutationEpoch] = useState(0);

  const lastRangeKey = useRef<string | null>(null);
  const rangeRequestIdRef = useRef(0);
  const classificationRequestIdRef = useRef(0);
  const authGenerationRef = useRef(0);
  const workspaceAliveRef = useRef(true);
  const activeExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [visibility, setVisibility] = useState<SourceVisibilityState>({
    showAsunaBlocks: true,
    showGoogleCalendars: true,
    hiddenGoogleCalendarIds: new Set<string>(),
  });

  useEffect(() => {
    workspaceAliveRef.current = true;
    return () => {
      workspaceAliveRef.current = false;
      if (activeExpiryTimerRef.current) {
        clearTimeout(activeExpiryTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!authContextReady) {
      setTimeZoneReady(false);
      return;
    }

    authGenerationRef.current += 1;
    setTimeZoneReady(false);
    void resolveAuthContextTimeZone(user?.id ?? null).then((resolved) => {
      if (!workspaceAliveRef.current) {
        return;
      }
      setTimeZone(resolved);
      setTimeZoneReady(true);
      if (import.meta.env.DEV) {
        console.info('[calendar-timezone]', {
          boundary: 'useCalendarWorkspace',
          profileTimeZone: resolved,
          userId: user?.id ?? null,
        });
      }
    });
  }, [authContextReady, user?.id]);

  const scheduleActiveExpiryRefresh = useCallback((blocks: readonly ScheduleBlock[]) => {
    if (activeExpiryTimerRef.current) {
      clearTimeout(activeExpiryTimerRef.current);
      activeExpiryTimerRef.current = null;
    }

    const nowMs = Date.now();
    const nextEndMs = blocks.reduce<number | null>((min, block) => {
      const endMs = new Date(block.scheduledEndAt).getTime();
      if (!Number.isFinite(endMs) || endMs <= nowMs) {
        return min;
      }
      if (min === null || endMs < min) {
        return endMs;
      }
      return min;
    }, null);

    if (nextEndMs === null) {
      return;
    }

    const delay = Math.max(0, nextEndMs - nowMs + 250);
    activeExpiryTimerRef.current = setTimeout(() => {
      if (!workspaceAliveRef.current) {
        return;
      }
      void loadActiveBlocksRef.current(true);
    }, delay);
  }, []);

  const loadActiveBlocks = useCallback(async (fromExpiryTimer = false) => {
    const requestId = ++classificationRequestIdRef.current;
    const authGen = authGenerationRef.current;

    try {
      const blocks = await scheduleBlockService.listActiveScheduleBlocksForClassification();
      if (!workspaceAliveRef.current) {
        return;
      }
      if (authGen !== authGenerationRef.current) {
        return;
      }
      if (requestId !== classificationRequestIdRef.current) {
        return;
      }

      setActiveScheduleBlocks(blocks);
      if (!fromExpiryTimer) {
        scheduleActiveExpiryRefresh(blocks);
      } else {
        scheduleActiveExpiryRefresh(blocks);
      }
    } catch {
      if (requestId === classificationRequestIdRef.current && workspaceAliveRef.current) {
        setActiveScheduleBlocks([]);
      }
    }
  }, [scheduleActiveExpiryRefresh]);

  const loadActiveBlocksRef = useRef(loadActiveBlocks);
  loadActiveBlocksRef.current = loadActiveBlocks;

  useEffect(() => {
    if (!authContextReady || !user?.id) {
      setActiveScheduleBlocks([]);
      return;
    }

    void loadActiveBlocks();
  }, [authContextReady, loadActiveBlocks, user?.id, mutationEpoch]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadActiveBlocksRef.current(true);
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const loadRange = useCallback(async (range: VisibleRange, force = false) => {
    const key = visibleRangeKey(range);
    if (!force && lastRangeKey.current === key) {
      return;
    }
    lastRangeKey.current = key;

    const requestId = ++rangeRequestIdRef.current;
    const authGen = authGenerationRef.current;

    setGoogleLoading(true);
    setBlocksLoading(true);

    void window.diagnosticsApi?.reportRendererMemoryDetail?.('range-fetch-before');

    try {
      const [feed, blocks] = await Promise.all([
        calendarBridgeService.getWorkspaceFeed(range.rangeStart, range.rangeEnd),
        scheduleBlockService.listScheduleBlocks({
          rangeStart: range.rangeStart,
          rangeEnd: range.rangeEnd,
          includeCancelled: false,
        }),
      ]);

      if (!workspaceAliveRef.current) {
        return;
      }
      if (authGen !== authGenerationRef.current) {
        return;
      }
      if (requestId !== rangeRequestIdRef.current) {
        return;
      }

      setGoogleEvents(feed.events);
      setCalendarList(feed.calendarList);
      setScheduleBlocks(blocks);

      logCalendarMemoryCounters({
        reason: 'schedule-block-range-fetch-complete',
        visibleStart: range.rangeStart,
        visibleEnd: range.rangeEnd,
        scheduleBlockCount: blocks.length,
        googleEventCount: feed.events.length,
      });
      void window.diagnosticsApi?.reportRendererMemoryDetail?.('range-fetch-after');
    } finally {
      if (requestId === rangeRequestIdRef.current && workspaceAliveRef.current) {
        setGoogleLoading(false);
        setBlocksLoading(false);
      }
    }
  }, []);

  const setVisibleRangeStable = useCallback((update: SetStateAction<VisibleRange | null>) => {
    setVisibleRange((current) => {
      const next = typeof update === 'function' ? update(current) : update;
      if (next === null) {
        rangeRequestIdRef.current += 1;
        return null;
      }
      if (!shouldReplaceVisibleRange(current, next)) {
        return current;
      }
      rangeRequestIdRef.current += 1;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!visibleRange) {
      return;
    }

    void loadRange(visibleRange);
  }, [loadRange, visibleRange]);

  const unifiedItems = useMemo(() => {
    if (!visibleRange) {
      return [];
    }

    return buildUnifiedCalendarFeed({
      scheduleBlocks,
      googleEvents,
      visibility,
      rangeStart: visibleRange.rangeStart,
      rangeEnd: visibleRange.rangeEnd,
    });
  }, [googleEvents, scheduleBlocks, visibility, visibleRange]);

  const scheduleBlocksById = useMemo(() => {
    const map = new Map<string, ScheduleBlock>();
    for (const block of activeScheduleBlocks) {
      map.set(block.id, block);
    }
    for (const block of scheduleBlocks) {
      map.set(block.id, block);
    }
    return map;
  }, [activeScheduleBlocks, scheduleBlocks]);

  const notifyMutation = useCallback(() => {
    setMutationEpoch((value) => value + 1);
    lastRangeKey.current = null;
    classificationRequestIdRef.current += 1;
    rangeRequestIdRef.current += 1;
    if (visibleRange) {
      void loadRange(visibleRange, true);
    }
    void loadActiveBlocks();
  }, [loadActiveBlocks, loadRange, visibleRange]);

  useEffect(() => {
    scheduleActiveExpiryRefresh(activeScheduleBlocks);
  }, [activeScheduleBlocks, scheduleActiveExpiryRefresh]);

  const upsertScheduleBlock = useCallback((block: ScheduleBlock) => {
    const nowMs = Date.now();
    setScheduleBlocks((prev) => upsertBlock(prev, block));
    setActiveScheduleBlocks((prev) => {
      if (!isActiveScheduleBlock(block, nowMs)) {
        return removeBlock(prev, block.id);
      }
      return upsertBlock(prev, block);
    });
  }, []);

  const removeScheduleBlockFromState = useCallback((blockId: string) => {
    setScheduleBlocks((prev) => removeBlock(prev, blockId));
    setActiveScheduleBlocks((prev) => removeBlock(prev, blockId));
  }, []);

  return {
    agenda,
    timeZone,
    timeZoneReady,
    setVisibleRange: setVisibleRangeStable,
    unifiedItems,
    scheduleBlocks,
    activeScheduleBlocks,
    scheduleBlocksById,
    googleEvents,
    calendarList,
    visibility,
    setVisibility,
    blocksLoading,
    googleLoading,
    mutationEpoch,
    reloadRange: () => {
      lastRangeKey.current = null;
      rangeRequestIdRef.current += 1;
      if (visibleRange) {
        void loadRange(visibleRange, true);
      }
    },
    reloadActiveBlocks: () => {
      classificationRequestIdRef.current += 1;
      void loadActiveBlocks();
    },
    notifyMutation,
    upsertScheduleBlock,
    removeScheduleBlockFromState,
    scheduleBlockService,
  };
}