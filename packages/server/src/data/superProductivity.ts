import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { fmtTime, taskEffortLabel, type CurrentTask, type TodayTask } from "@mira-panel/shared";
import { panelSecret } from "../secrets.ts";

export interface TodayBody {
  rows: TodayTask[] | null;
  count: number | null;
}

export interface TaskApi {
  list(): Promise<TodayBody>;
  current(): Promise<CurrentTask | null>;
  start(id: string): Promise<void>;
  stop(mayDispatch?: () => boolean): Promise<void>;
  done(id: string): Promise<void>;
  daySpent(id: string, date: string): Promise<number | null>;
  addTime(id: string, date: string, duration: number, mayDispatch?: () => boolean): Promise<number>;
}

export class TaskApiError extends Error {
  readonly uncertain: boolean;
  constructor(message: string, uncertain = false) {
    super(message);
    this.uncertain = uncertain;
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

const MAX_DAY_MS = 24 * 60 * 60 * 1000;

function validateDate(date: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith("0000-")) {
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return;
  }
  throw new TaskApiError("工时日期无效");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TaskApiError("SP 返回了无法识别的数据");
  }
  return value as Record<string, unknown>;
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

/** Today membership comes from /tasks; the virtual tag carries only rank. */
export function orderToday(tasks: unknown, tags: unknown): TodayBody {
  if (!Array.isArray(tasks) || !Array.isArray(tags)) {
    throw new TaskApiError("SP 返回了无法识别的清单");
  }
  const order = tags.map(record).find((tag) => tag.id === "TODAY")?.taskIds;
  const byId = new Map(
    tasks.map((item) => {
      const { id, title } = identity(item);
      const t = record(item);
      const due = t.dueWithTime;
      const scheduledAt =
        typeof due === "number" && Number.isFinite(due) && due > 0 && due <= 8.64e15 ? due : null;
      return [
        id,
        {
          id,
          title,
          scheduledAt,
          when: scheduledAt === null ? "" : fmtTime(new Date(scheduledAt)),
          effort: taskEffortLabel(t.timeSpent, t.timeEstimate),
          done: t.isDone === true,
          parent: validTaskId(t.parentId) ? t.parentId : null,
          children: Array.isArray(t.subTaskIds) ? t.subTaskIds.filter(validTaskId) : [],
        },
      ] as const;
    }),
  );
  const rows: TodayTask[] = [];
  const visited = new Set<string>();
  const ids = [...(Array.isArray(order) ? order.filter(validTaskId) : []), ...byId.keys()];
  function append(id: string, depth: number) {
    const t = byId.get(id);
    if (!t || visited.has(id)) return;
    visited.add(id);
    if (!t.done)
      rows.push({
        id,
        title: t.title,
        scheduledAt: t.scheduledAt,
        when: t.when,
        effort: t.effort,
        depth,
      });
    for (const child of t.children)
      if (byId.get(child)?.parent === id) append(child, Math.min(depth + 1, 1));
  }
  for (const id of ids) {
    const parent = byId.get(id)?.parent;
    if (!parent || !byId.has(parent)) append(id, 0);
  }
  // Broken or missing child links must not hide a Today task.
  for (const id of ids) append(id, 0);
  return { rows, count: rows.length };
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
      throw new TaskApiError(message, method !== "GET" && response.status >= 500);
    }
    try {
      const envelope = record(await response.json());
      if (envelope.ok === true && "data" in envelope) return envelope.data;
    } catch {
      // Never surface the URL, response body, or fetch cause to the panel.
    }
    throw new TaskApiError("SP 返回了无法识别的数据", method !== "GET");
  }
  const taskPath = (id: string) => {
    if (!validTaskId(id)) throw new TaskApiError("任务 ID 无效");
    return `/tasks/${encodeURIComponent(id)}`;
  };
  return {
    async list() {
      const [tasks, tags] = await Promise.all([
        call("/tasks?tagId=TODAY&includeDone=true"),
        call("/tags"),
      ]);
      return orderToday(tasks, tags);
    },
    async current() {
      const task = await call("/task-control/current");
      return task === null ? null : identity(task);
    },
    async start(id) {
      await call(`${taskPath(id)}/start`, "POST");
    },
    async stop(mayDispatch) {
      await call("/task-control/stop", "POST", undefined, mayDispatch);
    },
    async done(id) {
      await call(taskPath(id), "PATCH", { isDone: true });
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
