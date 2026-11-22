export type TaskActionReceipt = { undoToken?: string };
export type TodayTaskAction = (
  ...args:
    | [kind: "start" | "done", id: string]
    | [kind: "pause"]
    | [kind: "undo-done", id: string, undoToken: string]
) => Promise<TaskActionReceipt | null>;
