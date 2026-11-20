import {
  FOCUS_BREAK_MS,
  FOCUS_WORK_MS,
  type CurrentTask,
  type FocusState,
} from "@mira-panel/shared";
import { TaskApiError, type TaskApi } from "./data/superProductivity.ts";

export const IDLE_FOCUS: FocusState = { phase: "idle", startedAt: null, endsAt: null };
export type TaskAction = { kind: "start" | "done"; id: string } | { kind: "pause" };
export type ActionResult =
  | "ok"
  | "locked"
  | "busy"
  | "unavailable"
  | "uncertain"
  | "refresh-failed"
  | "save-failed";

interface FocusDeps {
  api: Pick<TaskApi, "start" | "stop" | "done">;
  readCurrent: () => Promise<CurrentTask | null>;
  refreshList: (id: string) => Promise<boolean>;
  canSelect: (id: string) => Promise<boolean>;
  locked: () => boolean;
  publish: () => void;
  store?: { initial: FocusState; save(state: FocusState): Promise<void> };
  now?: () => number;
  workMs?: number;
  breakMs?: number;
}

export function createFocus(deps: FocusDeps) {
  const now = deps.now ?? Date.now;
  let state = deps.store?.initial ?? IDLE_FOCUS;
  let saved = state;
  let pending: { key: string; result: Promise<ActionResult> } | undefined;

  function set(phase: FocusState["phase"], duration?: number) {
    // The target is display-only: neither it nor a refresh may change SP tracking.
    const startedAt = duration === undefined ? null : now();
    const endsAt = startedAt === null ? null : startedAt + duration!;
    state = { phase, startedAt, endsAt };
    deps.publish();
  }

  async function execute(action: TaskAction): Promise<ActionResult> {
    if (deps.locked()) return "locked";
    if ("id" in action && !(await deps.canSelect(action.id))) return "unavailable";
    if (action.kind === "pause" && state.phase === "break") {
      try {
        if (!(await deps.readCurrent())) return "ok";
      } catch {
        return "unavailable";
      }
    }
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
        if (state.phase !== "work") set("work", deps.workMs ?? FOCUS_WORK_MS);
        return "ok";
      }
      if (action.kind === "pause" && !current) {
        set("break", deps.breakMs ?? FOCUS_BREAK_MS);
        return "ok";
      }
    } catch {
      // Acknowledged writes may have landed even if their readback failed.
    }
    set("uncertain");
    return "refresh-failed";
  }

  return {
    snapshot: () => state,
    execute(action: TaskAction): Promise<ActionResult> {
      const key = `${action.kind}:${"id" in action ? action.id : ""}`;
      if (pending) return pending.key === key ? pending.result : Promise.resolve("busy");
      const result = execute(action)
        .then(async (outcome): Promise<ActionResult> => {
          if (deps.store && saved !== state) {
            try {
              await deps.store.save(state);
              saved = state;
            } catch {
              // SP may already have accepted the command; never replay it to retry a save.
              console.warn("[mira-panel] Cannot save focus snapshot");
              if (outcome === "ok") return "save-failed";
            }
          }
          return outcome;
        })
        .finally(() => {
          pending = undefined;
        });
      pending = { key, result };
      return result;
    },
  };
}

export type FocusController = ReturnType<typeof createFocus>;
