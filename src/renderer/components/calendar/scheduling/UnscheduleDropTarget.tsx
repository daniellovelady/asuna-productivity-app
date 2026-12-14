import { UNSCHEDULE_DROP_TARGET_ATTR } from './calendarSchedulingController';

type UnscheduleDropTargetProps = {
  highlighted: boolean;
};

export function UnscheduleDropTarget({ highlighted }: UnscheduleDropTargetProps): JSX.Element {
  return (
    <div
      className={`calendar-unschedule-target${highlighted ? ' calendar-unschedule-target--active' : ''}`}
      {...{ [UNSCHEDULE_DROP_TARGET_ATTR]: 'true' }}
      aria-dropeffect={highlighted ? 'move' : 'none'}
    >
      Drop here to unschedule
    </div>
  );
}