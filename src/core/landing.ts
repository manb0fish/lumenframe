/**
 * Where a seek lands when the software decoder would take too long to reach the exact target:
 * the nearest of the places it can reach in time, on the same side of the current position as the target,
 * so that "back" never moves forward and "forward" never moves back.
 * A target within a second of the current position has no direction worth keeping:
 * then the nearest place wins, which may be the current position itself.
 * Returns null when none fits; the seek is then exact.
 */
export function keyFrameLanding(time: number, from: number, keys: number[]): number | null {
  const near = Math.abs(time - from) < 1;
  const ok = (t: number) => near || (time >= from ? t > from + 0.1 : t < from - 0.1);
  const options = keys.filter(ok).sort((a, b) => Math.abs(a - time) - Math.abs(b - time));
  return options.length ? options[0] : null;
}
