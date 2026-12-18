import { computed, ref } from "vue";
import type { TaskActionReceipt, TodayTaskAction } from "../taskAction.ts";

export function useTodayActions(unavailable: () => boolean) {
  const taskPending = ref(false);
  const taskNotice = ref<string | null>(null);
  let pageGeneration = 0;
  function leavePage() {
    pageGeneration++;
    taskNotice.value = null;
  }
  const blocked = computed(() => unavailable() || taskPending.value);

  const onTaskAction: TodayTaskAction = (...[kind, id, undoToken]) => {
    const path =
      kind === "pause" ? "/api/today/pause" : `/api/today/tasks/${encodeURIComponent(id)}/${kind}`;
    return postTaskAction(path, kind === "undo-done" ? { undoToken } : undefined);
  };

  type ReviewRequest = { startedAt: number; decision: "credit" | "ignore" };
  type ScheduleRequest = { scheduledAt: number };

  async function onReview(startedAt: number, decision: ReviewRequest["decision"]): Promise<void> {
    await postTaskAction("/api/today/review", { startedAt, decision });
  }

  async function onSchedule(
    kind: "snooze" | "clear-time",
    id: string,
    scheduledAt: number,
  ): Promise<void> {
    await postTaskAction(`/api/today/tasks/${encodeURIComponent(id)}/${kind}`, { scheduledAt });
  }

  async function postTaskAction(
    path: string,
    body?: ReviewRequest | ScheduleRequest | { undoToken: string },
  ): Promise<TaskActionReceipt | null> {
    if (blocked.value) return null;
    const generation = pageGeneration;
    taskPending.value = true;
    taskNotice.value = null;
    const review = body && "decision" in body ? body : undefined;
    const crediting = review?.decision === "credit";
    try {
      const headers: Record<string, string> = { "X-Panel-Write": "1" };
      if (body) headers["Content-Type"] = "application/json";
      const res = await fetch(path, {
        method: "POST",
        headers,
        body: body && JSON.stringify(body),
        keepalive: true,
      });
      const { result, undoToken } = (await res.json().catch(() => null)) ?? {};
      if (generation !== pageGeneration) return null;
      if (res.ok && result === "ok") return typeof undoToken === "string" ? { undoToken } : {};
      if (res.status === 403) taskNotice.value = "面板已锁定";
      else if (result === "undo-conflict") taskNotice.value = "已无法撤销，请查看 SP";
      else if (result === "credited-resume-unconfirmed")
        taskNotice.value = "工时已补记，请在 SP 确认原任务是否计时";
      else if (result === "credit-conflict") taskNotice.value = "无法补记，请核对 SP";
      else if (result === "schedule-conflict") taskNotice.value = "计划时间已更改，请核对 SP";
      else if (res.status === 409) taskNotice.value = "另一操作正在处理";
      else if (result === "save-failed")
        taskNotice.value = crediting ? "补记状态未保存，请核对 SP" : "操作已生效，但番茄状态未保存";
      else if (result === "refresh-failed") taskNotice.value = "操作已提交，状态尚未确认";
      else if (result === "uncertain")
        taskNotice.value = crediting ? "补记结果未确认，请核对 SP" : "操作结果未确认，请查看 SP";
      else taskNotice.value = review ? "无法处理该时段" : "操作失败，请检查 SP";
    } catch {
      if (generation !== pageGeneration) return null;
      taskNotice.value = crediting
        ? "补记结果未确认，请核对 SP"
        : review
          ? "无法处理该时段"
          : "操作结果未确认，请查看 SP";
    } finally {
      taskPending.value = false;
    }
    return null;
  }

  return { blocked, taskNotice, leavePage, onTaskAction, onReview, onSchedule };
}
