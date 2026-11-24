import { spawn } from "node:child_process";

export interface NotificationSummary {
  fiveHourPct: number | null;
  todayCount: number | null;
}

function display(body: string) {
  // The body is argv data, never interpolated into AppleScript source.
  const child = spawn(
    "/usr/bin/osascript",
    [
      "-e",
      'on run argv\n display notification (item 1 of argv) with title "Mira Monitor"\nend run',
      body,
    ],
    { stdio: "ignore" },
  );
  child.once("error", () => process.stderr.write("[controller] macOS notifier unavailable\n"));
}

/** `sync` establishes the hello/startup level silently. Neither repeating a
 *  level nor reconnecting is a transition worth notifying. */
export function createNotifier(send: (body: string) => void = display) {
  let previous: boolean | undefined;
  return {
    sync(locked: boolean) {
      previous = locked;
    },
    transition(locked: boolean, summary: NotificationSummary) {
      if (previous === locked) return;
      previous = locked;
      const parts: string[] = [];
      if (summary.fiveHourPct !== null) parts.push(`GLM 5h 池 ${summary.fiveHourPct}%`);
      if (summary.todayCount !== null) parts.push(`今日待办 ${summary.todayCount} 项`);
      send(locked ? "面板已锁定" : `面板已解锁${parts.length ? `（${parts.join(" · ")}）` : ""}`);
    },
  };
}
