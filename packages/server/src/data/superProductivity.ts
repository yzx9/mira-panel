import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import {
  fmtDate,
  fmtTime,
  taskEffortLabel,
  type CurrentTask,
  type TodayPlan,
  type TodayStats,
  type TodayTask,
} from "@mira-panel/shared";
import { panelSecret } from "../secrets.ts";
import { aggregateTodayStats, estimateRemaining, spWorkday, type Workday } from "./todayStats.ts";

export interface TodayBody {
  rows: TodayTask[] | null;
  count: number | null;
  todayStr?: string | null;
  plan?: TodayPlan | null;
}

export interface TaskApi {
  list(): Promise<TodayBody>;
  stats(mayDispatch: () => boolean): Promise<TodayStats>;
  current(): Promise<CurrentTask | null>;
  start(id: string, mayDispatch?: () => boolean): Promise<void>;
  stop(mayDispatch?: () => boolean): Promise<void>;
  done(id: string, mayDispatch?: () => boolean): Promise<number | null>;
  undoDone(
    id: string,
    doneOn: number,
    mayDispatch: () => boolean,
  ): Promise<"conflict" | "restored" | "unverified">;
  updateSchedule(
    id: string,
    expectedScheduledAt: number,
    expectedTodayStr: string,
    target: number | null,
    mayDispatch?: () => boolean,
  ): Promise<"conflict" | { scheduledAt: number | null; when: string }>;
  daySpent(id: string, date: string): Promise<number | null>;
  addTime(id: string, date: string, duration: number, mayDispatch?: () => boolean): Promise<number>;
}

export class TaskApiError extends Error {
  readonly uncertain: boolean;
  readonly status: number | undefined;
  constructor(message: string, uncertain = false, status?: number) {
    super(message);
    this.uncertain = uncertain;
    this.status = status;
  }
}

export class DispatchCancelled extends TaskApiError {
  constructor() {
    super("SP 请求已取消");
    this.name = "DispatchCancelled";
  }
}

export const validTaskId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

export const validScheduledAt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;

const MAX_DAY_MS = 24 * 60 * 60 * 1000;
const DEADLINE_FIELDS = ["deadlineDay", "deadlineWithTime", "deadlineRemindAt"] as const;

function validDate(date: unknown): date is string {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000-")) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function validateDate(date: string) {
  if (!validDate(date)) throw new TaskApiError("工时日期无效");
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function record(value: unknown): Record<string, unknown> {
  const data = optionalRecord(value);
  if (!data) throw new TaskApiError("SP 返回了无法识别的数据");
  return data;
}

function scheduleView(scheduledAt: number | null) {
  return { scheduledAt, when: scheduledAt === null ? "" : fmtTime(new Date(scheduledAt)) };
}

const taskIds = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? [...new Set(value.filter(validTaskId))] : undefined;

function logicalDate(status: unknown): string | undefined {
  const date = optionalRecord(status)?.todayStr;
  return validDate(date) ? date : undefined;
}

function isTracking(status: unknown, id: string): boolean {
  const s = optionalRecord(status);
  return (
    s?.currentTaskId === id ||
    optionalRecord(s?.currentTask)?.id === id ||
    optionalRecord(s?.trackingOnOtherDevice)?.taskId === id
  );
}

function identity(value: unknown): CurrentTask {
  const { id, title, parentId } = record(value);
  if (!validTaskId(id) || typeof title !== "string") {
    throw new TaskApiError("SP 返回了无法识别的任务");
  }
  return { id, title, ...(validTaskId(parentId) ? { parentId } : {}) };
}

function dayTotal(value: unknown, id: string, date: string): number | null {
  const task = record(value);
  if (task.id !== id) throw new TaskApiError("SP 返回了不同的任务");
  // Only a confirmed leaf with a supported day ledger can receive time.
  if (!Array.isArray(task.subTaskIds) || task.subTaskIds.length !== 0) return null;
  const ledger = task.timeSpentOnDay;
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) return null;
  if (!Object.hasOwn(ledger, date)) return 0;
  const total = (ledger as Record<string, unknown>)[date];
  return typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    total <= MAX_DAY_MS
    ? total
    : null;
}

function todayTaskMap(tasks: unknown) {
  if (!Array.isArray(tasks)) throw new TaskApiError("SP 返回了无法识别的清单");
  return new Map(
    tasks.map((item, sourceRank) => {
      const task = identity(item);
      const data = record(item);
      return [
        task.id,
        {
          ...task,
          ...scheduleView(validScheduledAt(data.dueWithTime) ? data.dueWithTime : null),
          effort: taskEffortLabel(data.timeSpent, data.timeEstimate),
          done: data.isDone === true,
          childIds: taskIds(data.subTaskIds),
          sourceRank,
          data,
        },
      ] as const;
    }),
  );
}

type TodayTaskMap = ReturnType<typeof todayTaskMap>;
type TodayExtras = { projects?: unknown; outsideTasks?: unknown; status?: unknown; day?: Workday };

function missingTodayChildren(byId: TodayTaskMap): Set<string> {
  const missing = new Set<string>();
  for (const task of byId.values()) {
    if (task.done) continue;
    for (const child of task.childIds ?? []) if (!byId.has(child)) missing.add(child);
  }
  return missing;
}

function names(items: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (Array.isArray(items)) {
    for (const item of items) {
      const data = optionalRecord(item);
      if (validTaskId(data?.id) && typeof data.title === "string" && data.title.trim()) {
        result.set(data.id, data.title.trim());
      }
    }
  }
  return result;
}

function taskMeta(task: Record<string, unknown>, tags: Map<string, string>): string {
  const parts: string[] = [];
  for (const tagId of taskIds(task.tagIds) ?? []) {
    const tag = tagId === "TODAY" ? undefined : tags.get(tagId);
    if (tag) parts.push(`#${tag}`);
  }
  if (validScheduledAt(task.deadlineWithTime)) {
    const deadline = new Date(task.deadlineWithTime);
    parts.push(`@${fmtDate(deadline)} ${fmtTime(deadline)}`);
  } else if (validDate(task.deadlineDay)) {
    parts.push(`@${task.deadlineDay}`);
  }
  return parts.join(" ");
}

/** Today membership comes from /tasks; the virtual tag carries only rank. */
export function orderToday(tasks: unknown, tags: unknown, extras: TodayExtras = {}): TodayBody {
  return projectToday(todayTaskMap(tasks), tags, extras);
}

function projectToday(byId: TodayTaskMap, tags: unknown, extras: TodayExtras): TodayBody {
  if (!Array.isArray(tags)) throw new TaskApiError("SP 返回了无法识别的清单");
  const order = tags.map(optionalRecord).find((tag) => tag?.id === "TODAY")?.taskIds;
  const projectNames = names(extras.projects);
  const tagNames = names(tags);
  const todayStr = logicalDate(extras.status);
  const missing = missingTodayChildren(byId);
  const outside = new Map<string, Record<string, unknown>>();
  if (Array.isArray(extras.outsideTasks)) {
    for (const item of extras.outsideTasks) {
      const data = optionalRecord(item);
      if (validTaskId(data?.id) && missing.has(data.id)) outside.set(data.id, data);
    }
  }
  function outsideChildTime(task: NonNullable<ReturnType<TodayTaskMap["get"]>>) {
    let earliest: number | null = null;
    let hasOutside = false;
    let hasMissing = false;
    for (const id of task.childIds ?? []) {
      const todayChild = byId.get(id);
      if (todayChild && !todayChild.done) continue;
      const child = todayChild?.data ?? outside.get(id);
      if (validTaskId(child?.parentId) && child.parentId !== task.id) continue;
      hasOutside = true;
      if (!child) hasMissing = true;
      const time = child?.dueWithTime;
      if (validScheduledAt(time) && (earliest === null || time < earliest)) earliest = time;
    }
    return earliest ?? (hasOutside && !hasMissing ? null : undefined);
  }
  const rows: TodayTask[] = [];
  const visited = new Set<string>();
  const ids = [...(taskIds(order) ?? []), ...byId.keys()];
  function append(id: string, depth: number) {
    const t = byId.get(id);
    if (!t || visited.has(id)) return;
    visited.add(id);
    if (!t.done) {
      const projectName = validTaskId(t.data.projectId)
        ? projectNames.get(t.data.projectId)
        : undefined;
      const meta = taskMeta(t.data, tagNames);
      const outsideTime = outsideChildTime(t);
      rows.push({
        id,
        title: t.title,
        scheduledAt: t.scheduledAt,
        when: t.when,
        effort: t.effort,
        depth,
        sourceRank: t.sourceRank,
        ...(t.parentId ? { parentId: t.parentId } : {}),
        ...(t.childIds ? { childIds: t.childIds } : {}),
        ...(projectName ? { projectName } : {}),
        ...(meta ? { meta } : {}),
        ...(outsideTime !== undefined ? { outsideChildTime: outsideTime } : {}),
      });
    }
    for (const child of t.childIds ?? [])
      if (byId.get(child)?.parentId === id) append(child, Math.min(depth + 1, 1));
  }
  for (const id of ids) {
    const parent = byId.get(id)?.parentId;
    if (!parent || !byId.has(parent)) append(id, 0);
  }
  // Broken or missing child links must not hide a Today task.
  for (const id of ids) append(id, 0);
  const { day } = extras;
  // The list may already report the new day if it crossed a rollover in flight.
  const plan =
    day && (!todayStr || todayStr === day.key)
      ? {
          scheduled: byId.size,
          validUntil: day.end,
          estimate: estimateRemaining(
            new Map([...outside, ...Array.from(byId, ([id, task]) => [id, task.data] as const)]),
            rows.map(({ id }) => id),
          ),
        }
      : null;
  return { rows, count: rows.length, ...(todayStr ? { todayStr } : {}), ...(plan ? { plan } : {}) };
}

type Transport = (
  url: URL,
  opts: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: "error";
  },
) => Promise<Response>;

// Unlike global fetch, explicit agents never send this device token via an
// environment HTTP proxy. Native requests also never follow redirects.
const httpAgent = new HttpAgent();
const httpsAgent = new HttpsAgent();
const directRequest: Transport = (url, opts) =>
  new Promise((resolve, reject) => {
    const tls = url.protocol === "https:";
    const req = (tls ? httpsRequest : httpRequest)(
      url,
      {
        agent: tls ? httpsAgent : httpAgent,
        method: opts.method,
        signal: opts.signal,
        headers:
          opts.body === undefined
            ? opts.headers
            : { ...opts.headers, "Content-Length": Buffer.byteLength(opts.body) },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        res.on("error", reject);
        if (status < 200 || status >= 300 || status === 204 || status === 205) {
          res.resume();
          resolve(new Response(null, { status: status < 200 ? 502 : status }));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 16 * 1024 * 1024) req.destroy(new Error("SP response too large"));
          else chunks.push(chunk);
        });
        res.on("end", () =>
          resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status })),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });

export function createTaskApi(secret = panelSecret, request: Transport = directRequest): TaskApi {
  async function call(
    path: string,
    method = "GET",
    body?: unknown,
    mayDispatch?: () => boolean,
    allowEmptyAck = false,
  ): Promise<unknown> {
    const [base, token] = await Promise.all([
      secret("SUPER_PRODUCTIVITY_API"),
      secret("SUPER_PRODUCTIVITY_TOKEN"),
    ]);
    if (!base || !token) throw new TaskApiError("未配置 SP 地址或凭据");
    let url: URL;
    try {
      url = new URL(base);
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/"
      )
        throw new Error();
      url = new URL(path, url);
    } catch {
      throw new TaskApiError("SP 地址配置无效");
    }
    // Configuration reads above can yield while a previously authorized action
    // goes stale. Check again with no async work before the transport starts.
    if (mayDispatch && !mayDispatch()) throw new DispatchCancelled();
    let response: Response;
    try {
      response = await request(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new TaskApiError("无法连接 SP 桌面端", method !== "GET");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const message =
        response.status === 401 || response.status === 403
          ? "SP 拒绝了凭据"
          : `SP 请求失败（${response.status}）`;
      throw new TaskApiError(message, method !== "GET" && response.status >= 500, response.status);
    }
    try {
      if (allowEmptyAck && (response.status === 204 || response.status === 205)) return null;
      const envelope = record(await response.json());
      if (envelope.ok === true && ("data" in envelope || allowEmptyAck)) return envelope.data;
    } catch {
      // Never surface the URL, response body, or fetch cause to the panel.
    }
    throw new TaskApiError("SP 返回了无法识别的数据", method !== "GET");
  }
  const taskPath = (id: string) => {
    if (!validTaskId(id)) throw new TaskApiError("任务 ID 无效");
    return `/tasks/${encodeURIComponent(id)}`;
  };
  // PATCH normally returns the updated task in data; tolerate a task wrapper
  // or an acknowledgement without a marker. Never invent a timestamp.
  function taskRecord(data: unknown) {
    const value = optionalRecord(data);
    return optionalRecord(value?.task) ?? value;
  }
  const readActive = async (path: string, mayDispatch?: () => boolean) =>
    taskRecord(await call(`${path}?source=active`, "GET", undefined, mayDispatch));
  function marker(task: Record<string, unknown> | undefined, id: string) {
    return task?.id === id &&
      task.isDone === true &&
      validScheduledAt(task.doneOn) &&
      task.doneOn !== task.wontDoOn
      ? task.doneOn
      : null;
  }
  async function workday() {
    const now = Date.now();
    return spWorkday(now, await secret("SUPER_PRODUCTIVITY_DAY_START"));
  }
  // Optional enrichment failures do not hide the authenticated Today list.
  const enrichment = (path: string) => call(path).catch(() => undefined);
  return {
    async list() {
      const [tasks, tags, projects, status, day] = await Promise.all([
        call("/tasks?tagId=TODAY&includeDone=true"),
        call("/tags"),
        enrichment("/projects"),
        enrichment("/status"),
        workday().catch(() => undefined),
      ]);
      const byId = todayTaskMap(tasks);
      const outsideTasks = missingTodayChildren(byId).size
        ? await enrichment("/tasks?source=active&includeDone=true")
        : undefined;
      return projectToday(byId, tags, { projects, outsideTasks, status, day });
    },
    async stats(mayDispatch) {
      const day = await workday();
      const tasks = await call("/tasks?source=all&includeDone=true", "GET", undefined, mayDispatch);
      return aggregateTodayStats(tasks, day);
    },
    async current() {
      const task = await call("/task-control/current");
      return task === null ? null : identity(task);
    },
    async start(id, mayDispatch) {
      await call(`${taskPath(id)}/start`, "POST", undefined, mayDispatch);
    },
    async stop(mayDispatch) {
      await call("/task-control/stop", "POST", undefined, mayDispatch);
    },
    async done(id, mayDispatch) {
      const path = taskPath(id);
      // Today membership may be cached. A stale row must not grant a receipt
      // for somebody else's already-completed task.
      const before = await readActive(path, mayDispatch);
      if (before?.id !== id || before.isDone !== false) throw new TaskApiError("任务已更改");
      let after = taskRecord(await call(path, "PATCH", { isDone: true }, mayDispatch, true));
      if ((after?.id !== undefined && after.id !== id) || after?.isDone === false) {
        throw new TaskApiError("SP 返回了无法核对的完成状态", true);
      }
      if (after?.doneOn == null || after?.id === undefined || after?.isDone === undefined) {
        // One active-task read for a partial acknowledgement; failure loses
        // only the undo capability, not the accepted completion.
        const ackMarker = after?.doneOn;
        after = await readActive(path, mayDispatch).catch(() => undefined);
        if (ackMarker != null && ackMarker !== after?.doneOn) return null;
      }
      const doneOn = marker(after, id);
      return doneOn !== before.doneOn ? doneOn : null;
    },
    async undoDone(id, doneOn, mayDispatch) {
      const path = taskPath(id);
      if (!validScheduledAt(doneOn)) return "conflict";
      let ack;
      try {
        if (marker(await readActive(path, mayDispatch), id) !== doneOn) return "conflict";
        ack = taskRecord(await call(path, "PATCH", { isDone: false }, mayDispatch, true));
      } catch (error) {
        if (error instanceof TaskApiError && (error.status === 404 || error.status === 409))
          return "conflict";
        throw error;
      }
      // Expiry gates dispatch, not readback of an already-dispatched write.
      const after = await readActive(path).catch(() => undefined);
      if ((ack?.id !== undefined && ack.id !== id) || ack?.isDone === true) return "unverified";
      return after?.id === id && after.isDone === false ? "restored" : "unverified";
    },
    async updateSchedule(id, expectedScheduledAt, expectedTodayStr, target, mayDispatch) {
      const path = taskPath(id);
      if (
        !validScheduledAt(expectedScheduledAt) ||
        (target !== null && !validScheduledAt(target))
      ) {
        throw new TaskApiError("计划时间无效");
      }
      if (!validDate(expectedTodayStr)) return "conflict";
      let before: Record<string, unknown> | undefined;
      try {
        before = optionalRecord(await call(`${path}?source=active`, "GET", undefined, mayDispatch));
      } catch (error) {
        if (error instanceof TaskApiError && error.status === 404) return "conflict";
        throw error;
      }
      if (
        before?.id !== id ||
        before.isDone !== false ||
        before.dueWithTime !== expectedScheduledAt
      ) {
        return "conflict";
      }
      const status = await call("/status", "GET", undefined, mayDispatch);
      const todayStr = logicalDate(status);
      if (todayStr !== expectedTodayStr || isTracking(status, id)) return "conflict";
      const changes =
        target === null ? { dueWithTime: null, dueDay: todayStr } : { dueWithTime: target };
      const updated = optionalRecord(await call(path, "PATCH", changes, mayDispatch));
      if (
        updated?.id !== id ||
        updated.isDone !== false ||
        (updated.dueWithTime ?? null) !== target ||
        (target === null && updated.dueDay !== todayStr) ||
        DEADLINE_FIELDS.some((field) => (updated[field] ?? null) !== (before[field] ?? null))
      ) {
        throw new TaskApiError("SP 返回了无法核对的计划时间", true);
      }
      return scheduleView(target);
    },
    async daySpent(id, date) {
      validateDate(date);
      return dayTotal(await call(`${taskPath(id)}?source=active`), id, date);
    },
    async addTime(id, date, duration, mayDispatch) {
      validateDate(date);
      if (!Number.isSafeInteger(duration) || duration <= 0 || duration > MAX_DAY_MS) {
        throw new TaskApiError("工时时长无效");
      }
      const data = await call(`${taskPath(id)}/time`, "POST", { date, duration }, mayDispatch);
      try {
        const total = dayTotal(data, id, date);
        if (total !== null && total >= duration) return total;
      } catch {
        // An invalid acknowledgement does not prove the write was rejected.
      }
      throw new TaskApiError("SP 返回了无法核对的工时", true);
    },
  };
}

export const taskApi = createTaskApi();
