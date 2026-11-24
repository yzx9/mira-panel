import { fresh, type ScreenObservation } from "./watcher.ts";

type Report =
  | { kind: "handshake"; reset?: true }
  | { kind: "edge" | "snapshot"; present: boolean; generation: string };

/** One ordered, authenticated HTTP stream. A generation belongs to the time
 *  of observation, never the time a queued POST happens to be dispatched. */
export function createRemotePresence(
  post: (report: Report, signal: AbortSignal) => Promise<string | null>,
  sample: () => void,
  now: () => number = Date.now,
) {
  let session: AbortController | undefined;
  let generation: string | null = null;
  let learnedAt = 0;
  let sensorEpoch = 0;
  let queue = Promise.resolve();

  function disconnect() {
    session?.abort();
    session = undefined;
    generation = null;
  }
  function enqueue(report: Report, reading?: ScreenObservation) {
    const owner = session;
    const epoch = sensorEpoch;
    if (!owner) return queue;
    queue = queue.then(async () => {
      if (owner.signal.aborted) return;
      if (reading && (sensorEpoch !== epoch || !fresh(reading.observedAt, now()))) return;
      if (report.kind !== "handshake" && report.generation !== generation) return;
      // A timeout/abort does not prove the server discarded the previous
      // request. Rotate its stream token before reporting a new reading.
      const next = await post(
        report.kind === "handshake" && !generation ? { ...report, reset: true } : report,
        owner.signal,
      );
      if (owner.signal.aborted) return;
      if (next === null) {
        // Uncertain delivery: discard pending samples, including buffered
        // edges. Handshake again on the next real reading, not a retry loop.
        generation = null;
        sensorEpoch++;
      } else if (generation !== next) {
        generation = next;
        learnedAt = now();
        sample(); // never relabel the reading which learned the new fence
      } else if (report.kind === "handshake") {
        sample();
      }
    });
    return queue;
  }
  return {
    disconnect,
    connect() {
      disconnect();
      session = new AbortController();
      return enqueue({ kind: "handshake" });
    },
    reconcile: () => enqueue({ kind: "handshake" }),
    observe(reading: ScreenObservation) {
      if (reading.state === "unknown") {
        // A sleep or helper failure withdraws only our lease, never a PIN or
        // focus session. Cancel queued positive readings, then reconcile the
        // controller grant after any already-dispatched POST. If offline the
        // server's TTL is still the fallback.
        sensorEpoch++;
        return generation
          ? enqueue({ kind: "snapshot", present: false, generation }, reading)
          : queue;
      }
      if (!generation) return enqueue({ kind: "handshake" });
      if (
        reading.observedAt < learnedAt ||
        (reading.kind === "edge" && reading.observedAt === learnedAt)
      )
        return queue;
      return enqueue(
        { kind: reading.kind, present: reading.state === "unlocked", generation },
        reading,
      );
    },
  };
}
