import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stateFile, writePrivateJson } from "./stateFile.ts";

const NAME = "mira_browser";
const LIFETIME = 30 * 24 * 60 * 60;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export interface BrowserTrust {
  issue(): Promise<string>;
  deadline(cookie: string | undefined): number | null;
}

export function trustCookie(token: string, secure: boolean): string {
  return `${NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${LIFETIME}${secure ? "; Secure" : ""}`;
}

export async function openBrowserTrust(
  file = stateFile("browser-trust.json"),
  now = Date.now,
): Promise<BrowserTrust> {
  let entries = new Map<string, number>();
  let readable = true;
  try {
    const raw: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid store");
    for (const [hash, expiry] of Object.entries(raw)) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(expiry))
        throw new Error("Invalid entry");
      if (expiry > now()) entries.set(hash, expiry);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      entries.clear();
      readable = false; // Do not overwrite an unreadable existing store.
      console.warn("[mira-panel] Cannot restore browser trust; repair the state file and restart");
    }
  }
  let pending = Promise.resolve();
  return {
    issue() {
      const save = pending.then(async () => {
        if (!readable) throw new Error("Browser trust unavailable");
        const ts = now();
        const next = new Map([...entries].filter(([, expiry]) => expiry > ts));
        const token = randomBytes(32).toString("base64url");
        next.set(digest(token), ts + LIFETIME * 1000);
        await writePrivateJson(file, Object.fromEntries(next));
        entries = next;
        return token;
      });
      pending = save.then(
        () => {},
        () => {},
      );
      return save;
    },
    deadline(cookie) {
      const fields = cookie
        ?.split(";")
        .map((s) => s.trim())
        .filter((s) => s.startsWith(`${NAME}=`));
      if (fields?.length !== 1) return null;
      const token = fields[0]!.slice(NAME.length + 1);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const expiry = entries.get(digest(token));
      return expiry !== undefined && expiry > now() ? expiry : null;
    },
  };
}
