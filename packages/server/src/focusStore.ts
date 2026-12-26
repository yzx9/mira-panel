import { readFile } from "node:fs/promises";
import { stateFile, writePrivateJson } from "./stateFile.ts";
import type { FocusState } from "@mira-panel/shared";
import { validTaskId } from "./data/superProductivity.ts";

export const MAX_DAY_MS = 24 * 60 * 60_000;
export type ReviewCredit = {
  taskId: string;
  date: string;
  baseline: number;
  round?: { startedAt: number; endsAt: number };
  attempted?: true;
};
export type FocusReview = Omit<NonNullable<FocusState["review"]>, "canCredit"> & {
  credit?: ReviewCredit;
};
export type FocusSnapshot = Omit<FocusState, "review"> & { reviews?: [FocusReview] };

export function defaultFocusFile(xdg?: string, home?: string) {
  return stateFile("focus.json", xdg, home);
}

function decodeCredit(raw: unknown, stoppedAt: number): ReviewCredit | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { taskId, date, baseline, attempted, round } = raw as Record<string, unknown>;
  if (
    !validTaskId(taskId) ||
    typeof date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    typeof baseline !== "number" ||
    !Number.isSafeInteger(baseline) ||
    baseline < 0 ||
    baseline > MAX_DAY_MS ||
    (attempted !== undefined && attempted !== true)
  )
    return undefined;
  const credit: ReviewCredit = { taskId, date, baseline, ...(attempted ? { attempted } : {}) };
  if (round && typeof round === "object") {
    const { startedAt, endsAt } = round as Record<string, unknown>;
    if (
      typeof startedAt === "number" &&
      Number.isSafeInteger(startedAt) &&
      startedAt >= 0 &&
      startedAt <= stoppedAt &&
      typeof endsAt === "number" &&
      Number.isSafeInteger(endsAt) &&
      endsAt > startedAt &&
      endsAt <= 8.64e15
    ) {
      credit.round = { startedAt, endsAt };
    }
  }
  return credit;
}

function decodeReview(raw: unknown): FocusReview | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const {
    startedAt,
    endedAt,
    status,
    taskTitle,
    credit: rawCredit,
  } = raw as Record<string, unknown>;
  if (
    typeof startedAt !== "number" ||
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0 ||
    startedAt > 8.64e15 ||
    !(
      endedAt === null ||
      (typeof endedAt === "number" &&
        Number.isSafeInteger(endedAt) &&
        endedAt <= 8.64e15 &&
        endedAt >= startedAt)
    ) ||
    (status !== "pending" && status !== "check-sp")
  )
    return undefined;
  const credit = endedAt === null ? undefined : decodeCredit(rawCredit, startedAt);
  return {
    startedAt,
    endedAt,
    status: endedAt === null || credit?.attempted ? "check-sp" : status,
    ...(credit ? { credit } : {}),
    ...(typeof taskTitle === "string" && taskTitle ? { taskTitle: taskTitle.slice(0, 500) } : {}),
  };
}

function decode(raw: string): FocusSnapshot {
  const { phase, startedAt, endsAt, waitingSince, reviews: rawReviews } = JSON.parse(raw);
  // Older snapshots stored a FIFO queue, oldest first. Never revive superseded prompts.
  const latest = Array.isArray(rawReviews) ? decodeReview(rawReviews.at(-1)) : undefined;
  const pending: Pick<FocusSnapshot, "reviews"> = latest ? { reviews: [latest] } : {};
  if (
    (phase === "work" || phase === "break") &&
    Number.isSafeInteger(startedAt) &&
    startedAt >= 0 &&
    Number.isSafeInteger(endsAt) &&
    endsAt > startedAt
  ) {
    if (phase === "work" && Number.isSafeInteger(waitingSince) && waitingSince >= startedAt) {
      return { phase, startedAt, endsAt, waitingSince, ...pending };
    }
    return { phase, startedAt, endsAt, ...pending };
  }
  if ((phase === "idle" || phase === "uncertain") && startedAt === null && endsAt === null) {
    return { phase, startedAt, endsAt, ...pending };
  }
  throw new Error("Invalid focus snapshot");
}

export async function openFocusStore(file = defaultFocusFile()) {
  let initial: FocusSnapshot = { phase: "idle", startedAt: null, endsAt: null };
  try {
    initial = decode(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.warn("[mira-panel] Cannot restore focus snapshot; starting idle");
  }
  return {
    initial,
    save: (state: FocusSnapshot) => writePrivateJson(file, state),
  };
}
