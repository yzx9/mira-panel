# mira-panel

BOOX Mira 电子纸面板（树莓派 kiosk 的落地页），一个**全高双栏（左侧 30% 页签与操作、右侧详情）**的应用。

- **服务地址：** `http://<panel-host>:15932`（面板主机，监听 `0.0.0.0:15932`）
- **树莓派侧：** Firefox 直接打开面板 URL，不需要树莓派本地服务。
- **防火墙：** 仅向可信局域网开放面板端口；SP Desktop REST 仅绑定回环地址。

## 仓库结构（npm workspaces monorepo）

```
mira-panel/
├── flake.nix / .envrc        # nix flake devShell（nodejs_24 + chromium）+ direnv
├── package.json              # workspaces 根：dev / build / start / typecheck / test / fmt
├── tsconfig.base.json        # strict + erasableSyntaxOnly + verbatimModuleSyntax + noEmit
└── packages/
    ├── shared/   # @mira-panel/shared — PanelState 视图模型、WS 订阅契约（topic/消息）、格式化器、常量
    ├── server/   # @mira-panel/server — Hono 应用 + 订阅 hub + 四个纯取数数据层 + SSR 外壳拼装
    ├── companion/ # macOS 屏幕事件、系统通知与分机上报入口
    └── web/      # @mira-panel/web  — Vue 3.6 RC，服务端 SSR + 客户端全 Vapor 水合
```

技术栈：**Vue 3.6.0-rc.19 + Vue Router 5（客户端全 Vapor）+ Vite 8 + Hono 4 + TypeScript（全仓）**。
格式化只用 oxfmt（`.ts/.json/.css/.vue/.md` 全覆盖，默认配置零 rc 文件）。

## 开发环境（Nix flake + direnv）

```bash
direnv allow              # 首次进入目录时放行 .envrc（use flake）
                          # 首次会生成 flake.lock 并拉取 nixpkgs
```

devShell 提供 `nodejs_24`（原生 type-stripping 跑 `.ts`，无需编译）与 `chromium`
（截图验收用）。没有 direnv 时 `nix develop` 等价。

## 常用命令

| 命令                        | 作用                                                                      |
| --------------------------- | ------------------------------------------------------------------------- |
| `npm run dev`               | 开发：单进程 = node:http + Vite 中间件（SSR/HMR）+ Hono（API/静态兜底）   |
| `npm run build`             | 产出 `packages/web/dist/{client,server}`（浏览器资源和 SSR bundle）       |
| `npm start`                 | 生产：Hono 直接跑（需先 `npm run build`）                                 |
| `npm run typecheck`         | 三个包串联的 tsc / vue-tsc 检查（运行时不做类型检查，这是唯一门禁）       |
| `npm test`                  | shared 格式化器 + server 数据层解析 + hub 订阅行为的黄金用例（node:test） |
| `npm run fmt` / `fmt:check` | oxfmt 全仓格式化 / 校验                                                   |

Linux 和 macOS 从源码运行时，主 checkout 的服务进程管理走 `justfile`：`just status`（监听 + 健康检查）、`just restart`（重启）、
`just deploy`（构建 + 重启，merge 之后用它）、`just logs`。Home Manager 托管的服务仍由 launchd 管理。
`scripts/restart-service.sh` 用 `lsof` 找到监听端口的进程，只停止同一仓库的面板服务；新 Node PID 持有端口且 `/healthz` 成功才算重启成功。
脚本会在 git worktree 里直接拒绝重启——从 worktree 起的服务在 worktree
被删后会变成幽灵进程（2026-10-15 的事故）；要看未合并分支的效果用**预览部署**：
`just restart force`（等价于 `restart-service.sh --force` / `FORCE=1`；预览自动经
`PANEL_ENV_FILE` 继承主 checkout 的 `.env`，见「安全」节），合并后记得从
主 checkout `just deploy` 替换掉它。

## Mac 主服务与树莓派显示

**Mac（Home Manager）：** 在已登录的图形会话运行主服务，和 Super Productivity Desktop 同机。主服务自己监听屏幕状态、发通知，不要再启动同一台 Mac 上的 companion。登录前、睡眠时和离开家时不要求主服务可达。

```nix
imports = [ mira-panel.homeManagerModules.panelHost ];
services.mira-panel-host = {
  enable = true;
  envFile = "${config.home.homeDirectory}/.config/mira-panel/panel.env";
};
```

`envFile` 是自行提供的私有文件的绝对路径（权限 0600），不是 Nix path。设好本机 `SUPER_PRODUCTIVITY_API`、Desktop REST token、`PANEL_PIN` 和所需数据源；Codex 需要该登录用户的 CLI 登录态及可找到的 `CODEX_BIN`。本机监听不需要 `PANEL_CONTROLLER_KEY`。`notifications = false` 仅静音；`localController = false` 关闭本机控制器。源码方式仍可 `npm run build` 后 `npm start`；Darwin 默认监听，若未提供编译好的 `PANEL_SCREEN_HELPER` 则需要系统 Swift 工具链。预览实例可用**进程环境变量** `PANEL_LOCAL_CONTROLLER=0` 禁用；`PANEL_NOTIFICATIONS=0` 仅静音。Linux 继续支持服务端 + 独立 Mac companion。

**树莓派：** Firefox 直接打开 Mac 上的面板地址。页面加载后由浏览器读取树莓派系统时间，断网不影响走时；其他数据允许过期，不补发离线操作。Mac 回来后，原页面自动重连，按服务端确认的锁态和订阅更新。离线时无需刷新，也不支持重新加载页面或重启浏览器后离线打开。

**切换和回退：** 停旧服务和重复 companion，再启用 Mac 主服务并将 Firefox 指向它。要接续专注状态，请在停止写入后迁移 `focus.json`，不要复制租约或把 `.env` 放入 Nix store。保持页面打开，测试带走 Mac 后分钟继续变化、带回已解锁的 Mac 后自动恢复，以及此前手动锁定时不误开。回退时先停新写入者，再恢复原服务、companion 与面板 URL。

## 页面结构

```
rail  │  detail（当前 tab 的完整内容）
30%   │  70%
      │
 时钟 │  /        大号 HH:MM（分钟走动）+ 日期墙（日期 · 星期 · 年份）
──────│
 今天  │ /today  500px 番茄钟、当前计时和到点提醒；待办卡底部一行统计与导航
      │         「待办 / 稍后」分别分页，每页最多 8 项
──────│
 LLM  │  /glm     GLM 汇总卡（5 小时已用 + 本周已用；重置时间常显；今日 Token
 用量 │            与 MCP 本月两个紧凑计数，旁边按钮打开明细弹窗）、
      │            OpenAI·Codex 卡（本周已用 + 5 小时已用，重置、credits、更新时间常显）、
      │            DeepSeek 余额、Tavily 积分
      │
 状态  │  更新时间跟随各数据卡；时钟页没有取数时间
 操作  │  [刷新数据] [刷新页面] [锁定 / 解锁] 固定在左栏底部
```

**面板上只放数据，不放开发者说明或操作提示** —— 密钥怎么来、缓存多少秒这类文字只属于
README，出现在电子纸上就是噪声。

- **首屏 SSR，切页不重载**：`/`、`/today`、`/glm` 都有真实链接，直接打开、刷新和禁用 JS 时由服务器返回完整页面。水合后由 Vue Router 切换，侧栏和 WebSocket 留在原处；前进、后退与在新标签打开仍可用。
- **rail 里的预览刻意极简**：时钟只显示当前时间，LLM 标题下两列并排显示 GLM 5 小时、
  OpenAI 本周的**已用百分比**，厂商名加粗、窗口名常规字重且同一行；「今天」把未完成数与本轮专注／休息时长并排。解锁时，待确认时段优先显示。锁定时仍显示本轮计时，但不显示待确认时段或任务名。时钟页的日期下方也显示本轮已用分钟和目标分钟；没有进行中的专注或休息时不显示。
- **LLM 页固定一屏，不上下滚动**：不再使用行内折叠。今日 Token、MCP 的明细按钮打开
  白底弹窗（每页 8 行，翻页零请求），支持关闭、Esc、点击空白处关闭，焦点限制在弹窗内、
  关闭后回到原按钮。弹窗位于缩放画布内，不改变底层布局；无 JavaScript 时摘要、重置与
  更新时间仍直接可读，明细弹窗需要 JavaScript
- **三个栏目等高**，选中页只在标题左侧显示短黑条，背景和文字位置不变

## 架构要点

- **视图模型单一契约**：`stateFor()` 从 hub 组装 `PanelState`
  （`packages/shared/src/types.ts`），SSR 渲染它、页面内嵌同 JSON 供水合；
  WS 推送与 SSR 嵌入走**同一份投影**（hub 的 `payloadFor`）—— 客户端不做任何
  取数归一化，保证水合与后续推送显示一致。
- **服务端渲染，客户端全 Vapor**：服务端用 `createSSRApp` 和 Vue Router 自动注册的普通版
  `RouterView` 输出 HTML；浏览器用 `createVaporSSRApp` 和手动注册的 Vapor 版 `RouterView`
  水合。客户端不需要 VDOM 渲染器或 `vaporInteropPlugin`。
  每个 SSR 请求各建一份路由和状态；浏览器根组件提供一份 `panel.ts` 状态，三页读取它，不各自取数。
  三页共用 `PanelLayout.vue`，它把侧栏和 `<main>`
  渲染为 `.screen` 网格的直接子元素，悬浮层是同级元素但不参与排版。今天页组合专注卡和任务清单，
  写请求由 `useTodayActions` 处理；初始状态经 `app.provide(takeBootstrapKey)` 交给根组件一次性消费。
- **样式是全局 `<link>`**（`epaper.css`），绝不从 JS import —— 无 JS 的访客拿到的
  页面必须可读**且带样式**。
- **build id 是唯一整页重载触发器**：启动时对三个包的源码 + web 构建产物做
  size+mtime 哈希，客户端在 WS `hello` 里发现变化就自重载。旧的 signature 机制已随
  vanilla 打补丁脚本一起退役（Vue 响应式本来就能补结构变化；**绝不要**把每次取数
  都变的字段加进重载判断，那会退化成每分钟自触发的 reload 循环）。
- **倒计时是 `(resetMs, state.now)` 的纯函数**：数据层只携带 `resetMs`（epoch ms），
  展示串由 shared 格式化器在渲染/推送时现算 —— 比旧版在归一化时预计算更新鲜。

### 路由

| 路径                                                                                                            | 作用                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`、`/clock`、`/index.html`                                                                                    | 时钟页（SSR，首页，bootstrap 只嵌 rail 所需的瘦切片）                                                                                                          |
| `/glm`                                                                                                          | LLM 面板（SSR，bootstrap 含 GLM quota/usage、Codex、DeepSeek、Tavily）                                                                                         |
| `/today`（旧 `/vikunja` 重定向）                                                                                | 今日待办与番茄钟（SSR）                                                                                                                                        |
| `/ws`                                                                                                           | **稳态数据通道**（WebSocket，见「刷新契约」）：页面声明当前 tab 的 topic，hub 按各源自有节奏推送；锁/解锁转移也在这条通道广播                                  |
| `/api/raw`                                                                                                      | hub 里每个源的缓存状态（ok/stale/error/原始 payload）+ 客户端视口（调试用）                                                                                    |
| `/api/today/tasks/:id/done`、`/api/today/tasks/:id/undo-done`、`/api/today/tasks/:id/start`、`/api/today/pause` | POST 完成任务、凭本次回执撤销完成、开始或切换计时、停止计时并进入休息。需要 `X-Panel-Write: 1`，锁定态 403                                                     |
| `/api/today/tasks/:id/snooze`、`/api/today/tasks/:id/clear-time`                                                | POST `{"scheduledAt":…}`：按当前计划时间核对，推迟 15 分钟或取消具体开始时间。需要 `X-Panel-Write: 1`，锁定态 403，计划已变 409                                |
| `/api/today/review`                                                                                             | POST `{"startedAt":…, "decision":"credit" 或 "ignore"}`：补记锁屏时段并继续原任务，或忽略提醒。需要 `X-Panel-Write: 1`，锁定态 403；省略 `decision` 等同于忽略 |
| `/api/lock`                                                                                                     | 写路径（POST）：锁定面板（清空全部租约）。要求 `X-Panel-Write: 1` 头                                                                                           |
| `/api/unlock`                                                                                                   | 写路径（POST）：`{"pin":"…"}` 校验通过后签发 30 分钟解锁租约。要求 `X-Panel-Write: 1` 头；错 PIN 403（连败指数退避）、未配置 503                               |
| `/api/presence`                                                                                                 | 远端主控设备握手、报告屏幕事件或当前快照；真实锁屏清租约，解锁按手动锁状态签发或续期。需要 `X-Panel-Write: 1` 与设备钥；错 key 403、未配置 503。               |
| `/healthz`                                                                                                      | `ok`                                                                                                                                                           |
| `/<file>`                                                                                                       | 静态文件（`packages/server/public/` 与 web 构建产物）                                                                                                          |

浏览器的读取和写入都要求验证（见「首次访问」）。`POST /api/browser/enroll` 签发 Cookie，`GET /api/browser/status` 查询凭证是否有效。远端 companion 只连接 `/ws/controller`，不使用浏览器 Cookie。

`/api/state`（及 `/api/usage` 别名）已随 60 秒轮询一起退役：稳态数据全部走 `/ws` 推送。

## 数据来源

### GLM Coding Plan（`/glm`）

官方文档：`zai-org/ZCode` → `docs/bigmodel-coding-plan-usage-quota.md`

```
GET <host>/api/monitor/usage/quota/limit        # 无查询参数
GET <host>/api/monitor/usage/model-usage?startTime=&endTime=
GET <host>/api/monitor/usage/tool-usage?startTime=&endTime=
```

- `Authorization: <完整 API key>` —— **不要加 `Bearer` 前缀，加了会鉴权失败**
- 凭据来源：**面板自管 `.env`**（`GLM_API_KEY` + `GLM_BASE_URL`，见「安全」节的
  密钥管理）；未配置时 GLM 请求直接报错
- 额度项按 `type + unit + number` 识别，**不能按下标兜底**：
  - `TOKENS_LIMIT unit=3 number=5` → 5 小时池
  - `TOKENS_LIMIT unit=6 number=1` → 周池（部分账号不返回 → 隐藏该项）
  - `TIME_LIMIT unit=5 number=1` → MCP / 工具月额度
- `percentage` 是**已用**百分比；LLM 主卡、进度条与左侧概览统一直接显示已用
- 时间窗 = **今天 00:00:00 → 23:59:59**（不是滚动 24 小时）。已验证 `totalUsage`
  完全按请求窗口统计，所以"今天"的数字是当天真实累计。
- 逐小时的 `tokensUsage` / `x_time` 仍保留在 `/api/raw` 里（将来若做趋势图直接用）

### Codex 订阅额度（`/glm` 的 OpenAI 卡）

```
codex app-server --stdio        # JSON-RPC：initialize → initialized
  → account/rateLimits/read     # 无模型消息，纯额度读取
```

- 凭据**不经过面板**：Codex CLI 自己的登录态（面板主机上的 `~/.codex`）提供认证，
  本源只 spawn `codex app-server` 做一次 stdio 往返；`.env` 里可选 `CODEX_BIN`
  覆盖可执行文件（默认 PATH 里的 `codex`）
- 窗口按**时长**识别（`windowDurationMins`：300 → 5 小时、10080 → 本周），不按
  primary/secondary 槽位名兜底；未知时长保留原值、由界面如实标注
- `usedPercent` 是已用；`resetsAt` 是**秒**，入站统一转毫秒；坏百分比钳到 0-100
- `credits` 余额与免费重置次数（`rateLimitResetCredits`）只展示，**面板不提供
  消耗入口**；它们与订阅窗口百分比不混算
- 这是 ChatGPT 订阅的 rate-limit 面，**不是** OpenAI platform 的美元余额（那个
  没有官方查询接口）
- `/api/raw` 里的原始副本已剥离 `accountId`（原始转储只留结构，不带身份）
- 每次取数 spawn 一个新进程（节奏 5 分钟，开销可忽略），无守护进程可泄漏

### Super Productivity（`/today`）

1. 在正在运行的 SP 桌面端打开 **Settings → Misc → Enable local REST API**，取得本机 REST token（不是 SuperSync token）。
2. 确保面板服务所在机器能连接该接口。如果桌面与面板分机运行，使用仅绑定面板回环地址的 SSH 隧道；不要把完整 REST 接口或 token 暴露给局域网。
3. 在面板 `.env` 配置 `SUPER_PRODUCTIVITY_API`（同机时为 SP 的回环 HTTP(S) origin，分机时为隧道入口，**不带路径**）和 `SUPER_PRODUCTIVITY_TOKEN`。无默认地址；每次请求读取，token 不进浏览器，也不会经环境代理或重定向转发。

- `GET /tasks?tagId=TODAY&includeDone=true` 按 SP 的逻辑日确定成员。「待办」用 `GET /tags` 的 `TODAY.taskIds` 手排，漏排项补到末尾；「稍后」按 SP 默认规则列出今天还没到点的定时任务，按父项与子项中的最早计划时间排序。子项在组内按父项顺序缩进；因子项排在稍后，父项可能出现在两组。两组独立翻页，每页最多 8 项，左侧总数不重复计数。项目名来自 `GET /projects`，标题显示为 `+项目 任务名`；Inbox 和没有项目的任务只显示任务名。任务名、勾选框和计时按钮始终在行内垂直居中；`#标签` 和 `@截止` 仅显示在标题下方原有的留白里，不改变行高或标题位置。虚拟 `TODAY` 标签不显示。计划开始时间仍在原列。右侧的 `20m/1h` 是累计用时／预计用时，未估时为 `—`。勾选会立即提交；成功后该行显示 ✓，保留 15 秒。看到「可撤销」时，再点同一勾号即可恢复为未完成，不会重新开始计时。翻页不重置这 15 秒；离开「今天」、刷新整页或超时后，需在桌面 App 撤销。如果 SP 未提供可核对的完成记录，勾号仅作回执。
- 在列表点 ▶ 或在计划开始提醒中点「立刻开始」，确认开始计时后，面板回到「待办」第一页。今天在本浏览器最近开始的待办排在最前，暂停后仍保留位置；子任务连同父项一起提前。刷新页面保留当天顺序，工作日结束后恢复手排。「稍后」仍按计划时间排序，不改动 SP 桌面端的顺序。
- **清单底栏**左侧显示「剩余 19 / 26 项」：大字是未完成数，小字是 SP Today 清单的总数（含仍在清单里的已完成项），不单列今日完成数。计时圆盘表示今天已记的工时，沙漏表示剩余预计用时。右侧是「待办 / 稍后」和上一页、下一页按钮，不显示页码；可翻页时是实线框和实心箭头，到达边界后变为虚线框和空心箭头。切换类别或翻页都不改变统计。
- **工时口径**：「已记」汇总当天各叶任务的 `timeSpentOnDay`（含已归档和补记），不叠加父项汇总或本轮番茄钟。`GET /tasks?source=all&includeDone=true` 的历史记录仅在服务端聚合，不进浏览器或 `/api/raw`。「预计剩余」将未完成任务的预计用时扣掉已用工时，逐项最低为零；父项用子任务的剩余量，未估时与缺少记录单独提示，不计休息。同日读取失败保留上次数字并标陈旧，跨日不沿用旧日数字。
- **统计工作日**使用面板服务时区，应与 SP 桌面端对齐。如果 SP 自定义了 **Start time of next day**，在 `.env` 设 `SUPER_PRODUCTIVITY_DAY_START=HH:MM`（默认 `00:00`）；不影响已有番茄钟和锁屏补记。
- `GET /task-control/current` 显示实际计时任务。点 `▶` 开始计时；中途换任务只切换 SP 工时归属，不重置本轮目标。25 分钟仅提示「建议休息」，不会停止 SP 或重置时钟。点「休息一下」会停止 SP 记工时并进入休息。休息满 5 分钟只提示「可以开始下一轮」，不自动恢复。想开始时直接在清单里点任务的 `▶`。日常工时由 SP 累计。
- **等待下一项**：专注中一旦确认 SP 没有计时任务，就冻结本轮分钟数，不再提示「建议休息」。不到 60 秒就从面板开始任务，沿用本轮目标，空档计入专注，并在确认开始后把空档补记到实际计时的任务。跨日、锁屏或服务重启不补记；补记失败不重试，也不撤销开始。其他客户端开始的任务只按面板发现的时间判断是否延续本轮，不补记。
- 空档满 60 秒且再次确认无任务，自动进入休息，**从空档开始算**，不向 SP 发送停止命令。读取失败或缓存过期不视为无任务，等下次确认；满 60 秒后才发现或开始的任务另起一轮。手动点「休息一下」立即进入休息，不等宽限期。
- **锁定后等 3 分钟再停表**：手动锁定或收到 Mac companion 经验证的 `present:false` 后，面板立即锁定，但 SP 继续计时。3 分钟内解锁不产生待确认时段；到期仍锁着且原任务仍在计时，才尝试停表。租约到期、断网和重启不触发停表；重启不续跑未完成的宽限。解锁不自动恢复 SP 计时。
- **锁屏时段**：解锁后可点「补记并继续原任务」或「忽略」。忽略只清除提醒，不写 SP。补记从收到停表确认算到解锁，不重复记宽限期；只追加至同一日的原任务，不覆盖已有工时。面板和 SP 应使用一致的本地日期。跨日、无可靠日累计、任务正在计时或工时已被改动时，不一键补记。网络结果不明也不重试；SP 只提供按天累计，不支持精确区间或跨客户端防重。只保留最近一次锁屏的提醒；再次锁屏即忽略上一条，即使本次没有产生可补记时段。补记确认成功后继续原任务计时，并接回锁屏前的番茄钟：补记时段计入同一轮，解锁后等待点击的时间不计入。若没有原轮次记录（包括升级前的旧提醒），则从续计时刻开新一轮；如果另一个任务正在计时，不打断它。
- 番茄钟由服务端原子写入 `${XDG_STATE_HOME:-$HOME/.local/state}/mira-panel/focus.json`，保存本轮时间和待确认时段（含补记所需的任务 ID、日期、日累计基线及尝试标记，不含凭据；补记元数据仅存服务端）。刷新、换设备和重启均沿用，不重放 SP 操作。如果没有已保存的专注轮次，但 SP 有活动任务，Mira 从首次确认计时的时刻开始本地番茄钟。桌面 REST 不提供任务本次开始计时的时间，不用累计工时反推，也不重新启动 SP 计时。预览实例需单独状态时，请使用独立的 `XDG_STATE_HOME`。
- 任务的计划开始时间按面板服务器时区显示。番茄区从开始前 10 分钟提示，到点后仍显示，优先显示最早到点的未处理任务；它不受当前页签或分页影响。任务开始计时、完成、重新排程或离开 SP 的逻辑日后移除该次提示。「推迟 15 分钟」将 SP 的计划开始时间改为点击后 15 分钟，面板静默到新时间；「取消时间」改为当天无具体开始时间的待办。两个操作都不改截止时间，需要桌面 REST `/status` 返回的 `todayStr`；面板服务重启不恢复短期提醒状态。外部会议日历未接入。

### DeepSeek 余额（`/glm` 的余额卡）

```
GET https://api.deepseek.com/user/balance
```

- `Authorization: Bearer <key>`，**直连**（不走代理）；金额是**字符串**（CNY/USD，
  多币种时取 CNY 条目）；官方只有余额端点、**没有用量端点**
- key 由**面板自管 `.env`** 解析（`DEEPSEEK_API_KEY`，环境变量同名覆盖）；401 清空缓存
  胜者、下次取数重新解析——换 key 改文件即可生效，无需重启
- `balance_infos` 为空 → 卡片显示空态；`is_available:false` → 标「不可用」tag
- hub 刷新节奏 **30 分钟**（余额变化慢），出错保旧值标陈旧

### Tavily 积分（`/glm` 的积分卡）

```
GET https://api.tavily.com/usage
```

- `Authorization: Bearer <tvly-…>`；展示**账户级**月度积分池（`current_plan` /
  `plan_usage` / `plan_limit`）+ 本 key 计数；`plan_limit` 为 null（无限额）时不画进度条
- 本机直连超时，请求经**本地 HTTP 代理**走 undici `ProxyAgent`（per-request
  dispatcher，其余数据源不受影响）。代理解析顺序：`TAVILY_PROXY` → `HTTPS_PROXY` →
  `ALL_PROXY`（进程 env）→ `.env` 里的 `ALL_PROXY`/`HTTPS_PROXY` → 直连兜底
- 端点限频 **10 次/10 分钟** → hub 刷新节奏 **30 分钟**（只在 GLM 页被订阅时才取），
  远在限频窗口之内。撞到 429 只会标陈旧，自愈
- **月度重置时间是推导值**：响应里没有时间戳，卡片在渲染时按 `state.now` 算下月 1 日
  （`nextMonthStart`），随推送自动推进
- key 由**面板自管 `.env`** 解析（`TAVILY_API_KEY`，环境变量同名覆盖）；401 轮换语义
  同 DeepSeek

### 已知限制

- **GLM「重置次数」拿不到。** 重置走 ZCode Server 的 `/api/v1/coding-plan/reset/{status,opportunity,use,history/read}`：
  在 bigmodel / api.z.ai 上该路径 `404 NOT_FOUND`，只有 `zcode.z.ai` 有（401）。它需要
  `Authorization: zcode <zcodejwtoken>` **加** `X-Bigmodel-Authorization: <MaaS OAuth JWT>`
  （Team 还要 organization/project 头），Coding Plan 的 API key 不够。
- GLM `modelSummaryList` 各模型 tokens 之和 ≠ `totalUsage.totalTokensUsage`（曾观察到差约
  19%），两个数字不要互相印证。
- DeepSeek 官方**没有用量端点**（只有余额）；Tavily 的月度重置时间不在响应里，按"下月 1 日"
  推导展示。
- Tavily `/usage` 与其他 Tavily 消费者**共享同 key 的 10 次/10 分钟限频**；若出现 429，把
  `hub.ts` 里 tavily 源的 `intervalMs` 抬高即可（当前 30 分钟，余量很大）。
- **首屏**：服务端渲染真实数字，**没有 JavaScript 也能读且带样式**。bootstrap 按 tab
  瘦身：时钟页只嵌 GLM 5 小时池、OpenAI 周窗口和「今天」的左栏概览；锁定时番茄钟只传阶段、开始时间、目标结束时间与等待起点（如有）。
  Today 清单、统计、当前计时和待确认时段的任务标题仅在解锁的 `/today` 页出现。
- **稳态 = WebSocket 声明订阅**：页面挂载后连 `/ws`，发送
  `{"type":"subscribe","tab":…,"subscriptionId":…,"vw":…,"vh":…,"dpr":…}`。切页立即显示目标页，并在同一连接上替换订阅；重连按当前页订阅。
  客户端按 topic 记住访问过的详情，冷数据先显示「正在加载」，各卡独立填充；回访先展示缓存，待本轮清单、番茄与计时状态到齐才开放写操作。
  `hello` 回显订阅编号以隔开前后两页的推送，手动刷新的 `ack` 按请求编号匹配。服务端 hub 把
  topic 映射到上游取数单元（source），**只有被声明的 source 才有定时器**——深夜
  无人看屏时上游调用为零，时钟页也永远不会去调 GLM 的 model/tool-usage 端点。
  客户端不再申报锁定：`hello` 携带当前 `locked`（电平，重连对齐），每次锁定/
  解锁转移广播 `{"type":"locked","locked":…,"now":…}`（边沿，零载荷——解锁
  永不为数据等：页面从缓存快照起步，新鲜数字随后按节奏以普通 update 到达）
- **topic 粒度刻意细**（`packages/shared/src/topics.ts` 的 `TOPICS_FOR_TAB`）：

  | tab  | 声明的 topic                                                                                      |
  | ---- | ------------------------------------------------------------------------------------------------- |
  | 时钟 | `glm:rail`（仅 5 小时池）、`codex:rail`（仅周窗口）、`today:counts`（仅计数）、`today:focus-rail` |
  | GLM  | `glm:quota`、`glm:usage`、`codex:full`、`today:counts`、`today:focus-rail`、`deepseek`、`tavily`  |
  | 今天 | `glm:rail`、`codex:rail`、`today:full`、`today:stats`、`today:tracker`、`today:focus`             |

- **服务端节奏**（hub.ts 的 `createPanelHub`，锁定态取 locked 列；锁定是**全局**的，
  所有连接一起换档）：

  | source                        | 活跃节奏    | 锁定节奏 | 上游下限（floor）                          |
  | ----------------------------- | ----------- | -------- | ------------------------------------------ |
  | glm-quota / glm-usage / today | 60 秒       | 10 分钟  | = 节奏                                     |
  | tracker（「今天」直接订阅）   | 15 秒       | 10 分钟  | = 节奏；用户计时操作后单独回读             |
  | focus（所有页面）             | 60 秒       | 10 分钟  | 解锁时与等待到期时核对 tracker，遵守其下限 |
  | today-stats（仅「今天」）     | 60 秒       | 停止     | = 节奏；完成或撤销后立即回读               |
  | codex                         | **5 分钟**  | 15 分钟  | **1 分钟**                                 |
  | deepseek                      | **30 分钟** | 30 分钟  | **5 分钟**                                 |
  | tavily                        | **30 分钟** | 30 分钟  | = 节奏                                     |

  floor 是上游 API 自己的重复查询下限：**所有取数路径**（周期 tick、`refresh`、
  解锁触发的刷新、SSR 读取）在 max(节奏, floor) 窗口内一律回缓存——反复解锁/锁定、
  狂点刷新都打不穿 DeepSeek 的 5 分钟一次限额；唯一豁免是完成任务或撤销完成后的强制刷新
  （必须看见自己的写入）。多个订阅者共享同一定时器（一次上游取数、按 topic 投影后
  各自推送）；hub 统一持有缓存、in-flight 去重与 stale-on-error（数据层本身是纯取数函数）

- **更新即推送**：`{"type":"update","topic":…,"now":…,"data":…}`，载荷是**该 topic 的
  瘦切片**（rail 几十字节；hourly 序列、level、api 原文等 raw-only 字段永不上线）。
  Vue 只重绘变化的节点（电子纸上 = 只有变化的数字重刷）
- **手动**：断线时点 `刷新数据` 会跳过退避等待，立即尝试重连，不重载页面。若已连上但订阅尚未确认，则重新订阅当前页；确认后恢复推送，不补发离线刷新。
  连接和订阅正常时，`刷新数据` 发 `{"type":"refresh"}`；取数或命中上游限频缓存后
  回 `ack`，按钮上方显示「已检查数据」或提示部分数据过期。各来源的「更新于」才代表上次
  成功取数，GLM 额度与今日用量分别计时。`刷新页面` 整页重载（电子纸会闪一次）；
  `锁定/解锁` 见下节。
- **自动整页重载只有一个触发器**：`build` id 变化——重连后首条 `hello` 携带，与旧
  轮询的部署检测同契约
- **断线**：左栏底部标「⚠ 连接断开」，退避重连（1s 起指数翻倍、封顶 30s，浏览器
  `online` 事件立即重试）；**没有 HTTP 轮询回退**——WS 是唯一稳态通道，设计如此
- **保活**：服务端每 30 秒发一条 JSON `ping`（浏览器对 WS ping 帧的应答不会唤醒 JS，
  看门狗只能看到应用层消息）；120 秒无消息判定半开、断开重连。ping 刻意不带
  `now`——锁定态的倒计时文字不因保活而重绘
- **取数失败时**：保留上一次数值 + 标「⚠ 数据陈旧」；**首次就失败**的源也会推送
  错误形状（空切片 + stale 标记），而不是永远沉默——面板绝不整页空白

## 首次访问：验证浏览器（30 天）

先在服务端私有配置中设置 `PANEL_PIN`。每个新的浏览器配置文件（包括树莓派 kiosk）首次打开任意面板页面，只会收到验证页，不会收到面板数据，即使 Mac 此刻已解锁。输入 PIN 后回到原地址，浏览器用仅限当前主机的 `HttpOnly; SameSite=Strict` Cookie 记住这次验证，固定 30 天，不因访问续期。清 Cookie、换浏览器或到期都需重新验证；未配置 PIN 不开放首次访问。

浏览器保存的是随机令牌，不是 PIN、PIN 的摘要或 JWT。服务端只把令牌摘要及到期时间保存在 `${XDG_STATE_HOME:-~/.local/state}/mira-panel/browser-trust.json`（0600）；服务或机器重启不丢失信任。更换 PIN 不会清除已签发的凭证。**验证浏览器不等于解锁面板**：验证不发放解锁租约，日常锁屏也不会让浏览器忘记凭证。

## 锁定模式（服务端租约 + PIN 解锁）

锁是**服务端权威的租约表**（`packages/server/src/lock.ts`），不是 cookie、也不是客户端
申报——「解锁」的定义是**存在未过期的租约**，谁上锁、谁解锁、租约何时到期，全部只有
服务器知道，页面上没有可清除或可伪造的状态。

- **锁定**（左下角按钮 → `POST /api/lock`）：清空全部租约，跳到时钟页。锁定态下
  rail 预览照常渲染，但点击静默无效；**直接访问 `/glm`、`/today` 被服务端 302 回
  时钟页**（锁在 URL 层成立）；`刷新数据` 留在原位，以虚线框和删除线表示禁用、`刷新页面` 保留——重载只会落回锁定
  的时钟页，是卡死页面（电子纸残影、WS 卡死）时不碰锁的安全恢复；勾选写路径 403
- **解锁**（锁屏中央的数字键盘输入 4 位 PIN → `POST /api/unlock`）：校验通过签发
  **30 分钟租约**（从解锁起算，不因活动延长；再解锁再签）。前端先解锁页面、从缓存
  快照起步，新鲜数据随后按 floor 节奏到达——**永不为数据等解锁**
- **自动回锁**：租约到期无人续 → 静默回锁并广播（无倒计时，电纸少刷一次）；数据页
  的 kiosk 立即清除私有详情缓存、关闭弹窗并回到时钟；`localStorage` 只记锁定前的数据页路径，解锁后自动返回
- **远程转移即时生效**：锁/解锁的每次转移在 `/ws` 广播；主控设备 companion、其他浏览器
  都在同一时刻对齐（重连则由 `hello.locked` 补齐电平）
- **主控设备在场租约**（`POST /api/presence`，`{"key":…,"present":…}`）：主控设备（`"controller"`）的
  **5 分钟租约**（`PRESENCE_LEASE_MS`），设备屏幕解锁即签/续（companion 每
  `PRESENCE_RENEW_MS`=2 分钟一续，解锁事件即时发不等周期）；屏幕锁定 → companion 发
  `present:false` **立即清空全部租约**（kiosk 的 PIN 租约一并作废）——**屏幕锁定事件是
  唯一能提前终结 PIN 租约的 presence 事件**。`present:false` 丢失（合盖/睡眠/断网）由
  5 分钟 TTL 兜底：主控租约超时**只回收它自己**，kiosk 的 PIN 租约照常走完自己的
  30 分钟（PIN 解锁的时长承诺只有显式 goodbye、锁定按钮或到期才能终结）。key 为
  `PANEL_CONTROLLER_KEY` 明文比对（长随机钥即防线，无退避梯），每次请求现读。
  手动锁定单独记录在服务端。租约自然到期后，一次新的「Mac 已解锁」快照即可恢复；手动锁定后则必须输入 PIN 或确实观察到新的屏幕锁定→解锁周期。启动、唤醒、重连或旧请求本身不能解除手动锁。
- **PIN**：4 位，存**面板自管 `.env`** 的 `PANEL_PIN=…`（环境变量同名优先；每次尝试
  现读，补配后无需重启即可解锁）。未配置时锁定
  按钮只闪「未配置解锁 PIN」不真锁（防把自己锁在门外；bootstrap 的 `pinConfigured`
  即此防呆位）
- **防穷举**：1 万空间靠**连败指数退避**兜底（400ms × 2^(n-1)、封顶 10 分钟；成功或
  15 分钟无尝试清零）——真正的防线是退避而不是比较本身
- **持久化**：Linux 使用 `${XDG_RUNTIME_DIR}/mira-panel/leases.json`；Mac 使用私有缓存目录并校验系统启动标识。进程重启保留同次系统启动的有效状态，机器重启不恢复旧租约。本机控制器需重新采样才可签发在场租约。忘 PIN 可修改服务端私有配置。
- **传输安全**：仅在可信局域网保留 HTTP 兼容；明文链路可泄露 PIN 和可重放的浏览器凭证。如果在反代终止 HTTPS，请设置 `PANEL_SECURE_COOKIE=1`，让反代保留原始 `Host` 并转发 WebSocket，确保后端端口不能被绕过。不要单靠四位 PIN 对公网开放，远程使用建议走 VPN 或另加身份认证。

### 主控设备 companion（通知器 + 在场传感器）

`packages/companion`——零 npm 依赖的 Node 脚本（Node ≥ 22 的全局 WebSocket），常驻
连接面板 `/ws/controller`（由 `panelUrl` 自动定位），先验证设备钥再接收通知：收 `locked:true` 弹「面板已锁定」，收 `locked:false` 弹
「面板已解锁（GLM 5h 池 N% · 今日待办 N 项）」（摘要来自缓存更新，尽力而为、
不强绑）。断线退避重连 + 看门狗，与面板页同契约。

配置 `enablePresence` 后它同时是**在场传感器**。Mac 的 Swift helper 区分屏幕锁定/解锁事件和当前状态快照；启动、唤醒、网络恢复以及续租时重新查询。未知状态不自动解锁。远端 companion 使用设备钥握手，将本次报告与服务端的手动锁定版本绑定；重复快照不会再触发离开宽限。升级服务端后，旧式客户端仍可上报在场，但不能用普通续租撤销手动锁定。

`controllerKeyFile` 是单行私有文件，重连及上报时现读；即使只要通知也需要正确设备钥。本机 Mac 控制器不经过这个网络入口，不需要配置它。

本仓库 flake 带两个等价模块（同一组选项，两边都生成 GUI 会话的 launchd 用户级
agent）——系统层的 nix-darwin 模块，或家庭目录层的 home-manager 模块：

```nix
imports = [ mira-panel.darwinModules.panelCompanion ];      # 或 homeManagerModules.panelCompanion
services.mira-panel-companion = {
  enable = true;
  panelUrl = "ws://<面板主机>:15932/ws";
  controllerKeyFile = "/Users/<你>/.config/mira-panel/controller.key";  # 通知也必需，chmod 600
  enablePresence = true;  # 可选，在场自动解锁
};
```

（launchd 用户级 agent：通知与屏幕分布式通知都依赖 GUI 登录会话；脚本直接从 flake
store 路径运行，无需 node_modules。`controllerKeyFile` 刻意是 `types.str` 而非
`types.path`——后者会把密钥拷进全局可读的 nix store。HM 层若用 agenix 供密，注意
其默认 `path` 内嵌 `$(getconf DARWIN_USER_TEMP_DIR)`，launchd 的
`EnvironmentVariables` 不做 shell 替换——须显式钉一个字面路径；darwin 层的 agenix
默认 root 属主，用户 agent 读不到——须 `owner` 设为该用户。）

## 电子纸约束（改设计时请遵守）

1. 正文与主要数据用纯黑 `#000` / 纯白 `#fff`；Today 任务元数据及禁用控件可用灰度区分层级。不用阴影或渐变
2. **零动画**：`transition` / `animation` 全部禁用，触摸反馈用瞬时反色（`:active`）
3. 数字用 `tabular-nums` + 稳定宽度，避免数字变化引起重排
4. 页面按 2200 × 1650 设计（1 CSS px = 1 物理 px），Today 的紧凑按钮触摸目标不小于 44 px
5. 只做增量文字更新，不做无意义的整页重载
6. **只框独立内容**：LLM 页四个来源各一框；今天页的专注区和待办清单各一框。用 2px 细线、12px 圆角和白色间距分组，不给单条待办、时钟或左侧栏目套框。
   进度条保留轨道轮廓。按钮用小圆角，只有按下可用按钮时才反色；当前页不用大面积黑底。

### 布局排版的三条硬规矩（都是踩过的坑）

1. **固定画布 + 按视口缩放**：`.screen` 是 2200 × 1650 的固定画布，用
   `transform: scale(min(vw/2200, vh/1650))` 适配。首屏前（`<head>` 里的内联脚本）
   就把 `--fit` 算好，避免闪一下再缩。
2. **卡片上绝不能写 `min-height: 0`**：那会让网格行高被同一行里**更矮**的那张卡决定，
   于是高卡的内容会溢出自己的网格位、压进下一块。行高必须由最高内容决定。
3. **进度条 / 图表必须 `flex: none`**：卡片是 flex 列容器，一旦卡盒比内容矮，
   默认 `flex-shrink: 1` 会把进度条压成一条线。同时卡片**不要**加 `overflow: hidden`，
   宁可看见溢出也不要静默丢内容。
4. **网格行填满高度**：`main` 不加 `align-content: start`，让 auto 行拉伸铺满。
5. **开发者说明只进 README**：全局状态放在操作区，数据状态和操作反馈就近显示。

### Vue/Vapor 侧的坑（本次重构新踩的）

- **表格必须显式 `<tbody>`**：vapor 会把 v-for / v-else 的 fragment 锚点以 HTML 注释
  形式输出；裸 `<tr>` 会被解析器包上隐式 tbody，锚点与行的归属关系就被破坏 ——
  水合时行文本会漏出卡片、后续卡片直接消失。所有 `<tr>` 一律包 `<tbody>`。
- **共享布局保持两列的直接子元素**：`.screen` 是 30% / 70% 的全高网格；不要用一个 DOM
  元素把左栏和 `<main>` 包起来，否则只会生成一个网格项。
- **水合一致性**：展示串一律出自 shared 格式化器（`toLocaleString` 显式 `'en-US'`、
  时间串服务端预格式化）；操作回执在 SSR 时为空。
- **SSR bundle 必须内联整个 Vue runtime**：`@vue/runtime-vapor` 只有 esm-bundler 构建，
  `vue` 的 node 入口是预打包单文件且没有 vapor 导出 —— 外部化会得到跑不起来的混搭。
  见 `vite.config.ts` 的 `ssr.noExternal + resolve.conditions`。
- **`RouterView` 按注册名使用**：Vue Router 5.7 起支持 [Vapor 路由出口水合](https://router.vuejs.org/experimental/vapor.html#Server-Side-Rendering)。
  `App.vue` 只写 `<RouterView />`，让两端各自解析。只在 `entry-client.ts` 从
  `vue-router/experimental/vapor` 导入并注册；在共享组件里直接导入会让服务端执行
  依赖 DOM 的实现，报 `document is not defined`。
- **Vue 版本只钉在根 `package.json` 一处**（`devDependencies.vue`）：`overrides.vue` 用
  `"$vue"` 引用它，`packages/web` 只声明 `vue: "*"`。升级改根目录的版本号，再跑
  `npm install` 和截图验收。
- **别改回"只在工作区钉版本"**：编译器插件提升在根目录、从根目录解析 Vue。只改工作区的
  版本号时，npm 会为它保留旧版、把新版嵌套进 `packages/web/node_modules` —— 编译器与
  运行时静默错位，`npm ls` 未必报错。根依赖变了 npm 才会替换根节点（已实测 rc.19 → rc.18）。
- **回调不要当根 prop 传**：Vapor 收集属性时把函数值的原始 prop 当作取值器直接调用
  （`readSource`），组件拿到的是调用结果。`takeBootstrap` 因此走 `provide/inject`。

诊断手段：WS 的 subscribe 消息会把 `vw/vh/dpr` 一起报给服务端，服务端日志与 `/api/raw`
的 `client` 字段都能看到真实视口 —— 布局问题时先查这个，不要靠猜。

## 验收工作流（改动后照跑一遍）

```bash
npm run typecheck && npm test
npm run build && npm start          # 或 npm run dev
```

本地用无头 Chromium 截图对比新旧（devShell 里已有 chromium）：

```bash
chromium --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
  --user-data-dir=/tmp/chrome --window-size=2200,1650 --virtual-time-budget=6000 \
  --screenshot=/tmp/shot.png http://127.0.0.1:15932/glm
```

LLM 布局与弹窗另有**离线浏览器验收**，只用合成状态和 mock WebSocket，不启动服务、不读取凭据：

```bash
npm run build
# 使用 Nix 环境里现有的 Playwright / Chromium；不需要安装 npm 包
PLAYWRIGHT_MODULE='<Playwright index.mjs 的绝对路径>' \
CHROMIUM_BIN='<Chromium 可执行文件绝对路径>' \
ARTIFACT_DIR="$TMPDIR/mira-llm-layout" node scripts/check-llm-layout.mjs
```

覆盖三页全高布局、2200×1650／半尺寸／宽屏缩放、0/100% 与缺失/过期数据；
验证锁屏按钮位置、重载、PIN 与任务回执、断线重连、各来源更新时间、明细分页和焦点返回，
并要求无 JS 首屏可读、零水合告警、主区和弹窗无滚动溢出。

验收要点：截图符合目标布局、没有非预期变化；浏览器控制台零水合告警；
携带已验证的测试 Cookie 请求 `/glm`，无 JS 也能读到真实数字；不带 Cookie 则只有验证页。`curl -I` 无 body，
已验证但不支持的方法返回 405（例外见路由表中的写路径，均要求 `X-Panel-Write: 1`；任务写路径锁定态 403）。用模拟任务验收勾选、开始、切换、到点提醒、休息后手动重新开始与断线，避免影响真实工时。

## 安全

### 密钥管理（面板自管 `.env`）

密钥由**面板自己管理**，不再依赖 Nix/agenix 侧：仓库根的 **`.env`**（git-ignored，
模板见 `.env.example`）是唯一密钥文件，由你本机的密钥机制（gopass 等）负责填充与轮换。
解析在 `packages/server/src/secrets.ts`：**同名环境变量 → `PANEL_ENV_FILE` 指定文件 →
仓库根 `.env`**，且**每次使用现读**——配新 key、换 key 都不需要重启服务。

**预览部署**（worktree 起 `--force` 服务）没有自己的 `.env`（git-ignored），
`restart-service.sh` 会从 worktree 指针解析出主 checkout，把主 `.env` 的路径经
`PANEL_ENV_FILE` 显式传给预览服务——密钥原地不动，业务代码不感知 worktree。

- 收录的键：`PANEL_PIN`、`PANEL_CONTROLLER_KEY`（主控设备钥，可选）、`SUPER_PRODUCTIVITY_API`、`SUPER_PRODUCTIVITY_TOKEN`、
  `DEEPSEEK_API_KEY`、`TAVILY_API_KEY`、
  代理 `HTTPS_PROXY`/`ALL_PROXY`，以及可选的 GLM 对（`GLM_API_KEY` + `GLM_BASE_URL`；
  未配置时 GLM 数据源报错，面板其余部分不受影响）
- 值只在服务端内存中转：直达上游请求头或 PIN 比对，不落码、不写日志、不回发、
  不进 `/api/raw`；`leases.json` 只含设备名与到期时间戳
- **`.env` 绝不进仓库**（已 git-ignore）；也不要把值内联进命令行/prompt——
  Hermes 会把工具调用参数原文写进 `state.db`（显示层的 `***` 只是显示层）

### 信任层级

- **浏览器准入与面板锁独立**：浏览器先通过 `/api/browser/enroll`（POST）验证 PIN，再访问页面、API 与 `/ws`。`/api/browser/status` 只返回 204（已验证）或 401；`/healthz` 不含业务信息，不要求凭证。只有已验证的浏览器才能操作面板，任务写入还需面板处于解锁状态。
  `X-Panel-Write: 1` 自定义头迫使跨站写入先走 CORS 预检，而本服务永不
  应答预检，跨站表单/fetch 因此写不进来；解锁路径额外由 PIN + 连败指数退避把守，
  presence 路径由长随机设备钥把守（它刻意**不受锁定态 403 拦截**——它正是解锁通道）；
  任务写路径与数据 tab 在锁定态被服务端直接拒绝（读的是租约表，不是任何客户端状态）

## TODO

- [x] npm workspaces monorepo + 全仓 TS + Hono + Vue 3.6 Vapor 重构
- [x] WebSocket 声明式订阅改造（hub 统一节奏/缓存/投影，`/api/state` 轮询退役，
      2026-10 已落地）
- [x] 锁定改为**服务端租约 + PIN 解锁**（cookie 君子协定退役；WS 广播锁转移、
      上游 floor、主控设备 companion 通知器，2026-10 已落地）
- [ ] 主控设备 companion 的**远程控制**（`companion lock` / `unlock <pin>` 子命令——
      路由已就绪，加个 CLI 即可）
- [x] 主控设备 companion 的**在场自动解锁**：`/api/presence` + `screen-watch.swift`
      （屏幕事件驱动的 5 分钟可续租约，离场清全部租约；`enablePresence` +
      `controllerKeyFile` 模块选项；2026-10 已落地——设备侧 swiftc 编译与真实屏幕事件
      的首验仍待上机）
- [ ] 持久化：**已决定先保持现状**（Hermes 后台拉起的进程；gateway 重启后需手动重启）
- [ ] 还能接哪些数据源（Readeck / FreshRSS / HN）
- [x] Super Productivity 今日待办、手排顺序、任务计时与本地番茄钟
- [ ] 是否把 Pi 的字体改动（`noto-fonts-cjk-sans`）固化进 nix-config 仓库
- [ ] GLM 错误消息里的上游响应体做一次 key 脱敏（一行加固，待确认）
- [x] 客户端用 `createVaporSSRApp` 和官方 Vapor `RouterView` 水合，客户端 JS
      gzip 85.5 KB → 60.6 KB
- [ ] Vue 3.6 稳定发布后：RC → stable

## 重启服务（掉线时）

```bash
cd ~/git/mira-panel
npm install          # 仅在依赖变化后需要（如新增 undici 那次）
npm run build        # 若 web 构建产物不存在
npm start            # 密钥与 Tavily 代理读仓库根 .env（环境变量同名覆盖）；
                     # 要临时覆盖就 TAVILY_PROXY=… npm start
```

kiosk 只在**服务器重启后拿到新 build id** 才整页自刷新 —— 光 build 不重启，面板不会变。
