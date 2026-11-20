import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { FocusState } from "@mira-panel/shared";

export function defaultFocusFile(xdg = process.env.XDG_STATE_HOME, home = homedir()) {
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local/state"), "mira-panel/focus.json");
}

function decode(raw: string): FocusState {
  const { phase, startedAt, endsAt } = JSON.parse(raw);
  if (
    (phase === "work" || phase === "break") &&
    Number.isSafeInteger(startedAt) &&
    startedAt >= 0 &&
    Number.isSafeInteger(endsAt) &&
    endsAt > startedAt
  ) {
    return { phase, startedAt, endsAt };
  }
  if ((phase === "idle" || phase === "uncertain") && startedAt === null && endsAt === null) {
    return { phase, startedAt, endsAt };
  }
  throw new Error("Invalid focus snapshot");
}

export async function openFocusStore(file = defaultFocusFile()) {
  let initial: FocusState = { phase: "idle", startedAt: null, endsAt: null };
  try {
    initial = decode(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.warn("[mira-panel] Cannot restore focus snapshot; starting idle");
  }
  return {
    initial,
    async save(state: FocusState) {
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
