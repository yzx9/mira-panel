import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export function stateFile(name: string, xdg = process.env.XDG_STATE_HOME, home = homedir()) {
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local/state"), "mira-panel", name);
}

export async function writePrivateJson(file: string, state: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
