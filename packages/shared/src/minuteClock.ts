/** Read wall time afresh after every wakeup; timer drift or a suspended browser
 * must not leave the clock one minute (or one day) behind. */
export function startMinuteClock(paint: (now: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function tick(): void {
    const now = Date.now();
    paint(now);
    timer = setTimeout(tick, 60_000 - (now % 60_000));
  }
  tick();
  return () => clearTimeout(timer);
}
