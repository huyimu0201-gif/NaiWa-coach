// Reuse the desktop track without loading the Motion runtime in offline Pocket.
export function StudyProgressTrack({ value, max, label }: { value: number; max: number; label: string }) {
  const total = Math.max(1, max);
  const count = Math.max(0, Math.min(value, total));
  return (
    <div className="cc-bar-track cc-bar-track--thin" role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuenow={count} aria-valuemax={total}>
      <div className="cc-bar-fill" style={{ transform: `scaleX(${count / total})` }} />
    </div>
  );
}
