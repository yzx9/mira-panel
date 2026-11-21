import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { FocusState } from "@mira-panel/shared";
import { validTaskId } from "./data/superProductivity.ts";

export const MAX_DAY_MS = 24 * 60 * 60_000;
export type ReviewCredit = { taskId: string; date: string; baseline: number; attempted?: true };
export type FocusReview = Omit<NonNullable<FocusState["review"]>, "canCredit"> & {
  credit?: ReviewCredit;
};
export type FocusSnapshot = Omit<FocusState, "review"> & { reviews?: FocusReview[] };

export function defaultFocusFile(xdg = process.env.XDG_STATE_HOME, home = homedir()) {
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local/state"), "mira-panel/focus.json");
}

function decodeCredit(raw: unknown): ReviewCredit | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { taskId, date, baseline, attempted } = raw as Record<string, unknown>;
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
  return { taskId, date, baseline, ...(attempted ? { attempted } : {}) };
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
  const credit = endedAt === null ? undefined : decodeCredit(rawCredit);
  return {
    startedAt,
    endedAt,
    status: endedAt === null || credit?.attempted ? "check-sp" : status,
    ...(credit ? { credit } : {}),
    ...(typeof taskTitle === "string" && taskTitle ? { taskTitle: taskTitle.slice(0, 500) } : {}),
  };
}

function decode(raw: string): FocusSnapshot {
  const { phase, startedAt, endsAt, reviews: rawReviews } = JSON.parse(raw);
  const reviews = Array.isArray(rawReviews)
    ? rawReviews.map(decodeReview).filter((review): review is FocusReview => !!review)
    : [];
  const pending = reviews.length ? { reviews } : {};
  if (
    (phase === "work" || phase === "break") &&
    Number.isSafeInteger(startedAt) &&
    startedAt >= 0 &&
    Number.isSafeInteger(endsAt) &&
    endsAt > startedAt
  ) {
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
    async save(state: FocusSnapshot) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}
