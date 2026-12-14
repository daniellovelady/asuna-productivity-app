type SchedulingToastProps = {
  message: string;
  actionLabel: string;
  onAction: () => void;
  onDismiss: () => void;
};

export function SchedulingToast({
  message,
  actionLabel,
  onAction,
  onDismiss,
}: SchedulingToastProps): JSX.Element {
  return (
    <div className="calendar-scheduling-toast" role="status">
      <span>{message}</span>
      <button type="button" className="calendar-scheduling-toast__action" onClick={onAction}>
        {actionLabel}
      </button>
      <button
        type="button"
        className="calendar-scheduling-toast__dismiss"
        onClick={onDismiss}
        aria-label="Dismiss"
      >
        ×
      </button>
    </div>
  );
}