# AI Chat · Cloudflare Workers + D1

一个极简的 AI 对话站：前端 Pages 静态资源，后端 Worker 代理，配置存 D1。
**上下文可调** —— 默认带回最近 4 轮对话（可在输入框下方切换 0/2/4/6/8 轮），
切成 0 就退化为「无记忆」：请求只发「系统提示 + 当前这一句」，最省 Token。
后端另有轮数与字数硬上限，前端调大也突破不了。
被输出上限截断时，气泡下方有「继续生成」，从断点接着写并拼回同一条回复。
输入框正下方的工具栏里有一枚「剩余 N%」胶囊（云端真实数据），点开是当日用量明细 —— 向上弹出，始终在视野内，不用滚回顶部。

```
.
├─ wrangler.toml          # Worker + 静态资源 + D1 绑定 + 上下文上限
├─ schema.sql             # D1 建表
├─ src/index.js           # 全部后端逻辑（路由 / D1 / 上下文裁剪 / SSE 转发 / 错误翻译）
├─ public/
│  ├─ index.html          # 聊天界面 + 上下文选择 + 设置抽屉
│  └─ app.js              # SSE 打字机 / Markdown / 上下文拼装 / 配置保存
├─ update.bat             # 一键更新：git push + wrangler deploy（勿删）
└─ scripts/selftest.mjs   # 离线自测（不部署、不耗额度）
```

---

## 一、部署（3 条命令）

```bash
npm install

# 1. 建表（远程库）
npx wrangler d1 execute ai_chat_db --remote --file=./schema.sql

# 2. 部署
npx wrangler deploy
```

首次使用先 `npx wrangler login`。如果 `wrangler.toml` 里的 `database_name` 和你账号下的库名不一致，
跑 `npx wrangler d1 list` 看一眼，把 `database_name` 改成实际值（`database_id` 保持你现在这个即可）。

部署完打开你的域名（`update.bat` 里写的 `https://home.itcc.dpdns.org`），点右上角齿轮 → 填 Account ID + API Token → 保存 → 开聊。

**之后每次改完代码，双击 `update.bat` 即可**（自动 `git add/commit/push` + `wrangler deploy`）。首次部署仍需上面的建表命令。

本地调试：

```bash
npx wrangler d1 execute ai_chat_db --local --file=./schema.sql
npm run dev          # http://localhost:8787
node scripts/selftest.mjs   # 纯逻辑自测，78 项
```

### 可选：给配置页加把锁

不设置的话，任何打开你站点的人都能改配置（Token 仍然是打码返回的，但能被覆盖）。
建议加一个管理口令：

```bash
npx wrangler secret put ADMIN_TOKEN     # 输入一个随机串
```

设置后 `POST /api/config` 必须带 `x-admin-token` 头，设置页会自动出现「管理口令」输入框。

---

## 二、D1 表结构

```sql
CREATE TABLE IF NOT EXISTS sys_config (
  id          INTEGER PRIMARY KEY CHECK (id = 1),  -- 单行约束
  account_id  TEXT NOT NULL,
  api_token   TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
```

写入用 UPSERT，保证永远只有 `id = 1` 这一行：

```sql
INSERT INTO sys_config (id, account_id, api_token, updated_at)
VALUES (1, ?1, ?2, datetime('now'))
ON CONFLICT(id) DO UPDATE SET
  account_id = excluded.account_id,
  api_token  = excluded.api_token,
  updated_at = excluded.updated_at;
```

---

## 三、接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/models` | 模型列表（含默认模型） |
| GET | `/api/usage` | 今日已用 Neurons + 剩余百分比（GraphQL Analytics，账号级真实数据） |
| GET | `/api/config` | 是否已配置；`account_id` 明文返回，**Token 打码** |
| POST | `/api/config` | 保存/更新；`api_token` 传空串表示沿用旧值 |
| POST | `/api/chat` | 对话（可带最近 N 轮上下文），返回 `text/event-stream` |
| POST | `/api/debate` | 双模型辩论单轮发言 / 裁判点评，返回 SSE |
| GET | `/api/media/models` | 图片 / 视频生成模型清单（与对话模型分开） |
| POST | `/api/media` | 文生图 / 文生视频，**0 对话 token** |

### POST /api/media（图片 / 视频）

「创作台」用的独立通道。三条硬规矩，都是为了省额度：

1. **不读对话上下文**：请求只带一段 `prompt`，不带 `messages`、不带 system prompt —— 对话 token 恒为 0，只消耗 Neurons（按张 / 按秒计费）。
2. **prompt 上限 600 字**：再长也不会更准，只是白烧。
3. **结果不回写历史**：图片以 `data_url`、远程视频以 `url` 返回，只存在浏览器里，不占任何上下文。

```json
{
  "kind": "image",
  "model": "@cf/black-forest-labs/flux-1-schnell",
  "prompt": "黄昏的东京街头，霓虹倒映在湿漉漉的柏油路上，电影质感",
  "size": "1024x1024",
  "steps": 4
}
```

返回：

```json
{ "ok": true, "kind": "image", "tokens": 0, "mime": "image/png",
  "data_url": "data:image/png;base64,...", "bytes": 482113, "ms": 1840 }
```

上游三种返回形态都会被归一化：二进制 PNG（SDXL / Lightning）、JSON `result.image`（flux-1-schnell）、远程 `result.video`（统一接口的视频模型）。模型 schema 不接受额外字段时，会自动降级成「只发 prompt」重试一次。

**视频怎么来的？** 两条路：

- **分镜动画（默认，稳定）**：同一 prompt 连出 N 张分镜 → 浏览器 canvas + MediaRecorder 合成 WebM（带推拉与交叉淡入）。成本 = N 张图，不需要账号开通任何视频模型。
- **原生文生视频（实验）**：`lightricks/ltx-2-5-fast`，走统一 `/ai/run`，**按秒计费**且多数免费账号跑不通，失败会提示改用分镜动画。

### POST /api/config

```json
{ "account_id": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", "api_token": "cfut_xxx" }
```

> Account ID 会校验 32 位十六进制；Token 按需求校验 `cfut_` 前缀，但**不硬拦**（真实 Token 形态可能不同），只会回一条 `warning`。

### POST /api/chat

```json
{
  "message": "那它和 WebSocket 有什么区别？",
  "model": "@cf/meta/llama-3.1-8b-instruct",
  "context_rounds": 4,
  "history": [
    { "role": "user", "content": "什么是 SSE？" },
    { "role": "assistant", "content": "服务端推送事件……" }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `message` | 是 | 当前提问，上限 `MAX_INPUT_CHARS` |
| `model` | 否 | 不在白名单则回落默认模型 |
| `context_rounds` | 否 | 想带几轮上下文，缺省取服务端上限；`0` = 无记忆 |
| `history` | 否 | 历史消息，只取**最近**部分；`system`/`tool` 角色一律丢弃 |

后端转发到

```
https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions
```

最终请求体的消息顺序固定为 **system → 裁剪后的历史 → 当前提问**：

```js
{
  model,
  messages: [{role:'system',...}, ...ctx.messages, {role:'user', content: message}],
  stream: true, temperature: 0.7, max_tokens: 2048   // 推理模型走 4096，见下文
}
```

上下文裁剪在 Worker 里做，规则见 `buildContext()`：按轮数切最近 N 轮 → 按字数预算从最新往回累加 → 保证以 `user` 开头 → 单条超 `MAX_CONTEXT_MSG_CHARS` 时**保头保尾**截断（中间标「此处省略 N 字」）。**最新一轮无论超没超预算都保留**，否则"接着上一问"会失忆。前端多要也压回 `MAX_CONTEXT_ROUNDS`，传 `context_rounds: 0` 就是纯无记忆。

返回的 SSE 已经归一化，前端只需要认 7 种帧：

```
data: {"context":{"enabled":true,"rounds":4,"chars":312,"trimmed":false,"limit_rounds":6}}   // 首帧，本次实际带了多少
data: {"limits":{"max_output":4096,"reasoning":false}}      // 本次输出上限（按模型自动分配）
data: {"reasoning":"先分析题意…"}                     // 推理模型的思考增量（gpt-oss）
data: {"delta":"你"}                                  // 正文增量
data: {"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}
data: {"done":true,"finish_reason":"stop"}            // 截断/只思考不回答时附带 notice 中文提示
data: {"error":{"code":"QUOTA_EXCEEDED","message":"...","detail":"..."}}
```

归一化的意义：Cloudflare 的 `@cf/*` 模型有时回 OpenAI 兼容格式 `choices[0].delta.content`，
有时回原生格式 `{response:"..."}`，`content` 还可能是 `[{type:"text",text:"..."}]` 数组；
推理模型（gpt-oss）的思考走 `delta.reasoning_content`，**不解析它就会得到"空气泡"** ——
模型把 max_tokens 全用在思考上，正文一个字都没有。Worker 把这些形态全部收敛成上面 7 种帧。

### 被输出上限截断时（`finish_reason: "length"`）

推理模型的思考也计入 `max_tokens`，长代码题顶到上限是常态。现在有两层兜底：

1. **输出预算分层**：`MAX_OUTPUT_TOKENS`（普通模型，默认 2048）与 `MAX_OUTPUT_TOKENS_REASONING`（gpt-oss，默认 4096）分开；gpt-oss 另外自动带 `reasoning_effort: low`，少想一点、多写一点。
2. **「继续生成」按钮**：被截断的气泡 meta 行会出现「继续生成」。点一下把已生成内容当上文，让模型从断点接着写，**拼回同一个气泡**；历史里也只保留一条 assistant（不会多出一轮"请继续"白占上下文），再截断就再点一次。

判定依据是 `done` 帧里的 `finish_reason === "length"`，不是前端自己数 token。
代码块被截在中间也没关系：渲染时会自动补一个收尾 ` ``` `，续写后仍是同一个 `<pre>`。

---

### GET /api/usage（「剩余 N%」胶囊的数据源）

```json
{
  "ok": true,
  "day": "2026-12-05",
  "used": 4123.5,
  "limit": 10000,
  "remaining": 5876.5,
  "percent_used": 41.2,
  "percent_left": 58.8,
  "calls": 27,
  "models": [{ "model": "@cf/meta/llama-3.1-8b-instruct", "neurons": 3123.5, "calls": 21 }],
  "over_quota": false
}
```

数据来自 GraphQL Analytics 的 `aiInferenceAdaptiveGroups`（dashboard 上的「Neurons used today」就是这张表），
窗口是 **UTC 当天 00:00 → 现在**，额度按 UTC 日重置（北京时间早上 8 点）。

三个前提，缺一个就查不到：

1. **Token 要有 `Account Analytics: Read` 权限**。没有时 Cloudflare 返回的是 HTTP 200 + `errors`，Worker 会翻译成 `USAGE_UNAVAILABLE`，弹层里直接点名该权限 —— **绝不会编一个数字**。
2. Analytics **有 5~15 分钟延迟**，刚聊完不一定立刻上涨，别以为是没扣。
3. 这是**免费额度参考值**，不是账单：Paid 计划超过 10000 仍继续计费，`percent_left` 会停在 0（`over_quota: true`）。

**额度只认云端真实数据，不做任何本机估算**：查不到时胶囊显示「额度 --」，点开写明具体原因（权限 / Account ID / 未配置），
不会用一个估算值顶替真实值。

`not authorized for that account` 这种报错有两种根因，Worker 会用同一个 Token 额外查一次 `GET /accounts` 来自动分辨：

- **Token 能看到所填的 Account ID** → 确实是缺 `Account Analytics: Read`，引导重新生成 Token 加权限；
- **Token 看不到所填的 Account ID** → 是账号不匹配（Account ID 填错，或 Token 建在了另一个 Cloudflare 账号下），引导改 Account ID，而不是去加权限。

## 四、错误处理（前端中文提示对照）

| code | HTTP | 触发场景 | 用户看到 |
|---|---|---|---|
| `NOT_CONFIGURED` | 412 | D1 里没有 Token | 提示去设置，气泡里带「去设置」按钮 |
| `AUTH_FAILED` | 401 | Token 失效 / 无 Workers AI 权限 / 10000 | "API Token 无效或权限不足…" |
| `QUOTA_EXCEEDED` | 402 | 余额不足、免费额度（Neurons）用尽、配额超限 | "账户额度已用尽或超出免费配额…" |
| `MAX_TOKENS` | 413 | `max_tokens`/`context_length`/prompt too long | "内容超出模型上限，请缩短问题、把上下文轮数调小" |
| `MODEL_UNAVAILABLE` | 400 | 模型未开通 / 名字变更 | "该模型当前不可用，请切换模型" |
| `RATE_LIMITED` | 429 | 触发限流 | "请求太频繁，等几秒再发" |
| `BAD_ACCOUNT` | 404 | Account ID 填错 | "Account ID 可能填错了…" |
| `UPSTREAM_ERROR` | 5xx | 上游故障 | "Cloudflare 上游服务暂时异常" |
| `STREAM_BREAK` | — | 流中途断开 | "流式连接中断了，请重试" |
| `EMPTY_RESPONSE` | — | 上游 200 但零正文零思考 | "模型没有返回任何内容，请重试或换模型" |
| `TOO_LONG` | 400 | 输入超 4000 字 | "输入过长，请分段提问" |

另外两个细节：

- **流内报错**也能捕获：有些错误是混在 200 的流里的（`{"error":...}` 或 `success:false`），`pipeSSE` 会识别并转成 `error` 帧。
- **`max_tokens` 不被支持时**：上游返回 400 且提到 `max_tokens`，会自动去掉该字段重试一次。
- 所有错误都带 `detail`（截断后的上游原文），前端折叠在「查看上游详情」里，方便排查又不吓用户。

### 省额度 / 调输出长度的开关（`wrangler.toml` 的 `[vars]`）

| 变量 | 默认 | 作用 |
|---|---|---|
| `MAX_OUTPUT_TOKENS` | `2048` | 普通模型单次回复上限，调小最省 |
| `MAX_OUTPUT_TOKENS_REASONING` | `4096` | 推理模型（gpt-oss）上限；思考 token 也算在里面，低于 2048 基本等于"只想不写" |
| `MAX_INPUT_CHARS` | `4000` | 单次提问字数上限 |
| `MAX_CONTEXT_ROUNDS` | `8` | 最多回带几轮；前端选择器最高 8 轮，超出被服务端压回 |
| `MAX_CONTEXT_CHARS` | `12000` | 历史总字符预算，超出从最旧的开始丢（最新一轮必留） |
| `MAX_CONTEXT_MSG_CHARS` | `4000` | 单条历史消息上限，超长时保头保尾截断 |
| `REASONING_EFFORT` | `low` | 仅对 gpt-oss 生效（low/medium/high，留空=不发送）；档位越高越聪明但越吃额度 |
| `NEURON_DAILY_LIMIT` | `10000` | 免费 Neurons 额度，用来把用量换算成「剩余百分比」；Paid 计划可以按实际配额改 |

改完 `wrangler.toml` 要重新部署才生效（双击 `update.bat` 或 `npx wrangler deploy`）。
上下文每多一轮，token 大约多一倍本轮问答量——觉得额度紧张就把默认轮数调到 2，或者直接切「无记忆」。

---

## 五、如果你坚持要「Pages + 独立 Worker」

当前方案是 Workers 静态资源托管 `public/`，和 Pages 效果等价，但同源、无 CORS、一条命令部署。
真要拆成 Pages 项目，加一个文件即可（Pages Functions 本身就是 Worker）：

```js
// functions/api/[[path]].js
import worker from '../../src/index.js';
export const onRequest = (ctx) => worker.fetch(ctx.request, ctx.env, ctx);
```

`wrangler.toml` 改成 Pages 版本（`main` 换成 `pages_build_output_dir`，D1 绑定不变），部署用 `npx wrangler pages deploy public`。
如果前端和后端域名不同，记得把 Worker 里 `corsHeaders()` 的 Origin 收紧到你的 Pages 域名，并**务必**设置 `ADMIN_TOKEN`。

---

## 六、常见问题

**Q: `GET /api/config` 为什么能返回完整 account_id，Token 却打码？**
设置页需要回显 Account ID 才能改；Token 只在 Worker 内部使用，任何接口都不返回明文。若页面显示已保存，改配置时 Token 留空即可。

**Q: 换模型后回复变差？**
70B fp8 在免费额度下消耗更高但推理更强；日常问答用 8B，复杂任务切 70B。`gpt-oss-20b` 是均衡档。

**Q: 为什么 gpt-oss 的回复是空的 / 只有一坨"思考过程"？**
它是推理模型，思考也占 `max_tokens`。旧版卡 1024 token 时，一道长题目光思考就烧完额度，正文为空 —— 界面表现为只有一个头像的空气泡。
现在做了三件事：思考流单独走 `reasoning` 帧并渲染成可折叠的「思考过程」；推理模型默认 `MAX_OUTPUT_TOKENS_REASONING=4096`；给 gpt-oss 自动带 `reasoning_effort: low`。
如果仍出现这种情况，把 `MAX_OUTPUT_TOKENS_REASONING` 调到 8192，或直接换 Llama 3.3 70B —— 长题写代码它更稳。

**Q: 回答写到一半被截断了（`输出 4096` 顶满）？**
点气泡下方「继续生成」，会从断点接着写并拼回同一条回复，不用重新提问、也不会多占一轮上下文。治本则是调大 `MAX_OUTPUT_TOKENS_REASONING`（代价是更多 Neurons），或对长代码题换 Llama 3.3 70B。

**Q: 长题目贴进去，用户气泡占满整屏怎么办？**
这是 `whitespace-pre-wrap` 原样显示你的输入，`max-w-[85%]` 已经限宽。只是内容太长，滚动看即可，不是渲染问题。

**Q: 额度胶囊显示「额度 --」怎么办？**
额度只取云端真实数据，查不到就显示「--」，不会用估算值顶替。点开胶囊会写明具体原因，九成是 Token 少了
`Account Analytics: Read` 权限（建 Token 时在 Account 那一栏勾上，不影响 Workers AI 推理权限），
也可能是 Account ID 填错或还没配置。改完 Token 在设置里保存一次，会自动重新查询。

**Q: 剩余百分比和 Cloudflare 控制台对不上？**
口径是 UTC 当天、且 Analytics 有 5~15 分钟延迟；控制台可能按你本地时区展示，也可能已经包含了刚发生的调用。这是参考值，不是账单余额。

**Q: 报 429/额度不足但控制台看起来没用多少？**
Workers AI 免费额度按 Neurons 计，70B 模型消耗远高于 8B。可在控制台 Workers AI 页面看当日用量；代码里 `MAX_OUTPUT_TOKENS` 也是主要开关。

**Q: 历史记录存在哪？**
`localStorage`（key `cfchat.history`），最多 60 条，用于界面展示和拼装上下文；轮数偏好存在 `cfchat.context`。后端不落库、不持久化。点「新对话」会清空界面历史，下一条消息自然就没有上下文了。

**Q: 会不会因为带上下文把额度烧光？**
不会失控：轮数有 `MAX_CONTEXT_ROUNDS`、字数有 `MAX_CONTEXT_CHARS` 双保险，超出自动从最旧的丢。默认 4 轮、12000 字，普通对话每次多几百到一两千 token。想更省就切「无记忆」。

**Q: 带上下文后模型好像"记错了"？**
`history` 是从界面历史里取的，如果你中途删改过某条消息，或切过模型，历史仍然是原样传递的。排查时看气泡上的 `上下文 2/6 轮 · 已裁剪` 标记（前面是实际带上的轮数、后面是你选的轮数），再对照 `MAX_CONTEXT_CHARS` 是否把关键那轮裁掉了。

**Q: 想加会话统计？**
`schema.sql` 底部有注释掉的 `chat_log` 表，取消注释后建表，在 `chat()` 里插一条即可（注意别把用户内容明文长期存，按需脱敏）。
