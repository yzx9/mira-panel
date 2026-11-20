import {
  FOCUS_BREAK_MS,
  FOCUS_WORK_MS,
  type CurrentTask,
  type FocusState,
} from "@mira-panel/shared";
import { TaskApiError, type TaskApi } from "./data/superProductivity.ts";

export const IDLE_FOCUS: FocusState = { phase: "idle", startedAt: null, endsAt: null };
export type TaskAction = { kind: "start" | "done"; id: string } | { kind: "stop" };
export type ActionResult =
  | "ok"
  | "locked"
  | "busy"
  | "unavailable"
  | "uncertain"
  | "refresh-failed";

interface FocusDeps {
  api: Pick<TaskApi, "start" | "stop" | "done">;
  readCurrent: () => Promise<CurrentTask | null>;
  refreshList: (id: string) => Promise<boolean>;
  canSelect: (id: string) => Promise<boolean>;
  locked: () => boolean;
  publish: () => void;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => () => void;
  workMs?: number;
  breakMs?: number;
}

export function createFocus(deps: FocusDeps) {
  const now = deps.now ?? Date.now;
  const schedule =
    deps.schedule ??
    ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref();
      return () => clearTimeout(timer);
    });
  let state = IDLE_FOCUS;
  let generation = 0;
  let cancel: (() => void) | undefined;
  let owner: string | null = null;
  let tail = Promise.resolve();
  let pending: { key: string; result: Promise<ActionResult> } | undefined;

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function set(phase: FocusState["phase"], duration?: number) {
    cancel?.();
    const version = ++generation;
    const startedAt = duration === undefined ? null : now();
    const endsAt = startedAt === null ? null : startedAt + duration!;
    state = { phase, startedAt, endsAt };
    if (endsAt !== null) {
      cancel = schedule(
        () => {
          void serialize(() => expire(version));
        },
        Math.max(0, endsAt - now()),
      );
    }
    deps.publish();
  }

  async function expire(version: number): Promise<void> {
    if (version !== generation) return;
    if (state.phase === "break") {
      set("idle");
      return;
    }
    if (state.phase !== "work") return;
    try {
      const current = await deps.readCurrent();
      // SP has no conditional stop. Check ownership immediately before the
      // single attempt and never stop a task started independently in SP.
      if (owner && current?.id === owner) {
        await deps.api.stop();
        if (await deps.readCurrent()) {
          set("uncertain");
          return;
        }
      }
      set("break", deps.breakMs ?? FOCUS_BREAK_MS);
    } catch {
      set("uncertain");
    } finally {
      owner = null;
    }
  }

  async function execute(action: TaskAction): Promise<ActionResult> {
    if (deps.locked()) return "locked";
    if (state.endsAt !== null && state.endsAt <= now()) await expire(generation);
    if (action.kind !== "stop" && !(await deps.canSelect(action.id))) return "unavailable";
    if (deps.locked()) return "locked";
    if (action.kind === "done") {
      try {
        await deps.api.done(action.id);
      } catch (err) {
        return err instanceof TaskApiError && err.uncertain ? "uncertain" : "unavailable";
      }
      const [ok] = await Promise.all([
        deps.refreshList(action.id),
        deps.readCurrent().catch(() => null),
      ]);
      return ok ? "ok" : "refresh-failed";
    }

    try {
      if (action.kind === "start") await deps.api.start(action.id);
      else await deps.api.stop();
    } catch (err) {
      if (!(err instanceof TaskApiError) || err.uncertain) {
        owner = null;
        set("uncertain");
        await deps.readCurrent().catch(() => null);
        return "uncertain";
      }
      return "unavailable";
    }

    try {
      const current = await deps.readCurrent();
      if (
        action.kind === "start" &&
        current &&
        (current.id === action.id || current.parentId === action.id)
      ) {
        owner = current.id;
        if (state.phase !== "work") set("work", deps.workMs ?? FOCUS_WORK_MS);
        return "ok";
      }
      if (action.kind === "stop" && !current) {
        owner = null;
        set("idle");
        return "ok";
      }
    } catch {
      // Acknowledged writes may have landed even if their readback failed.
    }
    owner = null;
    set("uncertain");
    return "refresh-failed";
  }

  return {
    snapshot: () => state,
    execute(action: TaskAction): Promise<ActionResult> {
      const key = `${action.kind}:${"id" in action ? action.id : ""}`;
      if (pending) return pending.key === key ? pending.result : Promise.resolve("busy");
      const result = serialize(() => execute(action)).finally(() => {
        pending = undefined;
      });
      pending = { key, result };
      return result;
    },
  };
}

export type FocusController = ReturnType<typeof createFocus>;
