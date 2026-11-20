import {
  FOCUS_BREAK_MS,
  FOCUS_WORK_MS,
  type CurrentTask,
  type FocusState,
} from "@mira-panel/shared";
import { TaskApiError, type TaskApi } from "./data/superProductivity.ts";

export const IDLE_FOCUS: FocusState = { phase: "idle", startedAt: null, endsAt: null };
export type TaskAction =
  | { kind: "start" | "done"; id: string }
  | { kind: "pause" | "resume" | "stop" };
export type ActionResult =
  | "ok"
  | "locked"
  | "busy"
  | "unavailable"
  | "not-resumable"
  | "uncertain"
  | "refresh-failed";

interface FocusDeps {
  api: Pick<TaskApi, "start" | "stop" | "done" | "resumable">;
  readCurrent: () => Promise<CurrentTask | null>;
  refreshList: (id: string) => Promise<boolean>;
  canSelect: (id: string) => Promise<boolean>;
  locked: () => boolean;
  publish: () => void;
  now?: () => number;
  workMs?: number;
  breakMs?: number;
}

export function createFocus(deps: FocusDeps) {
  const now = deps.now ?? Date.now;
  let state = IDLE_FOCUS;
  let pending: { key: string; result: Promise<ActionResult> } | undefined;

  function set(phase: FocusState["phase"], duration?: number, resumeTask?: CurrentTask) {
    // The target is display-only: neither it nor a refresh may change SP tracking.
    const startedAt = duration === undefined ? null : now();
    const endsAt = startedAt === null ? null : startedAt + duration!;
    state = { phase, startedAt, endsAt, ...(resumeTask ? { resumeTask } : {}) };
    deps.publish();
  }

  async function execute(action: TaskAction): Promise<ActionResult> {
    if (deps.locked()) return "locked";
    if (action.kind === "pause" && state.phase !== "work") {
      return state.phase === "break" ? "ok" : "unavailable";
    }
    if ("id" in action && !(await deps.canSelect(action.id))) return "unavailable";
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

    let startId = action.kind === "start" ? action.id : undefined;
    let pausedTask: CurrentTask | undefined;
    try {
      if (action.kind === "pause") pausedTask = (await deps.readCurrent()) ?? undefined;
      if (action.kind === "resume") {
        if (state.phase !== "break" || !state.resumeTask) return "not-resumable";
        startId = state.resumeTask.id;
        if (!(await deps.api.resumable(startId))) {
          state = { phase: "break", startedAt: state.startedAt, endsAt: state.endsAt };
          deps.publish();
          return "not-resumable";
        }
      }
    } catch {
      // No write has happened; leave the current phase intact so the user can retry.
      return "unavailable";
    }
    if (deps.locked()) return "locked";

    try {
      if (startId !== undefined) await deps.api.start(startId);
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
        startId !== undefined &&
        current &&
        (current.id === startId || current.parentId === startId)
      ) {
        if (state.phase !== "work") set("work", deps.workMs ?? FOCUS_WORK_MS);
        return "ok";
      }
      if (startId === undefined && !current) {
        if (action.kind === "pause") set("break", deps.breakMs ?? FOCUS_BREAK_MS, pausedTask);
        else set("idle");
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
      const result = execute(action).finally(() => {
        pending = undefined;
      });
      pending = { key, result };
      return result;
    },
  };
}

export type FocusController = ReturnType<typeof createFocus>;
