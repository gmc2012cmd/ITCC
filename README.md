# AI Chat · Cloudflare Workers + D1

一个极简的 AI 对话站：前端 Pages 静态资源，后端 Worker 代理，配置存 D1。
**无记忆对话** —— 界面保留历史，但每次请求只发送「系统提示 + 当前这一句」，省 Token。

```
.
├─ wrangler.toml          # Worker + 静态资源 + D1 绑定
├─ schema.sql             # D1 建表
├─ src/index.js           # 全部后端逻辑（路由 / D1 / SSE 转发 / 错误翻译）
├─ public/
│  ├─ index.html          # 聊天界面 + 设置抽屉
│  └─ app.js              # SSE 打字机 / Markdown / 配置保存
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

部署完打开 `https://cf-ai-chat.<你的子域>.workers.dev`，点右上角齿轮 → 填 Account ID + API Token → 保存 → 开聊。

本地调试：

```bash
npx wrangler d1 execute ai_chat_db --local --file=./schema.sql
npm run dev          # http://localhost:8787
node scripts/selftest.mjs   # 纯逻辑自测，34 项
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
| GET | `/api/config` | 是否已配置；`account_id` 明文返回，**Token 打码** |
| POST | `/api/config` | 保存/更新；`api_token` 传空串表示沿用旧值 |
| POST | `/api/chat` | 无记忆对话，返回 `text/event-stream` |

### POST /api/config

```json
{ "account_id": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", "api_token": "cfut_xxx" }
```

> Account ID 会校验 32 位十六进制；Token 按需求校验 `cfut_` 前缀，但**不硬拦**（真实 Token 形态可能不同），只会回一条 `warning`。

### POST /api/chat

```json
{ "message": "你好", "model": "@cf/meta/llama-3.1-8b-instruct" }
```

后端转发到

```
https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions
```

请求体固定为两条消息，**不带任何历史**：

```js
{ model, messages: [{role:'system',...},{role:'user',content: message}], stream: true, temperature: .7, max_tokens: 1024 }
```

返回的 SSE 已经归一化，前端只需要认 4 种帧：

```
data: {"delta":"你"}                                  // 增量文本
data: {"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}
data: {"done":true,"finish_reason":"stop"}            // finish_reason=length 时附带 notice 中文提示
data: {"error":{"code":"QUOTA_EXCEEDED","message":"...","detail":"..."}}
```

归一化的意义：Cloudflare 的 `@cf/*` 模型有时回 OpenAI 兼容格式 `choices[0].delta.content`，
有时回原生格式 `{response:"..."}`，Worker 两种都兼容，前端不用写两套解析。

---

## 四、错误处理（前端中文提示对照）

| code | HTTP | 触发场景 | 用户看到 |
|---|---|---|---|
| `NOT_CONFIGURED` | 412 | D1 里没有 Token | 提示去设置，气泡里带「去设置」按钮 |
| `AUTH_FAILED` | 401 | Token 失效 / 无 Workers AI 权限 / 10000 | "API Token 无效或权限不足…" |
| `QUOTA_EXCEEDED` | 402 | 余额不足、免费额度（Neurons）用尽、配额超限 | "账户额度已用尽或超出免费配额…" |
| `MAX_TOKENS` | 413 | `max_tokens`/`context_length`/prompt too long | "内容超出模型上限（MAX_TOKENS），请缩短问题" |
| `MODEL_UNAVAILABLE` | 400 | 模型未开通 / 名字变更 | "该模型当前不可用，请切换模型" |
| `RATE_LIMITED` | 429 | 触发限流 | "请求太频繁，等几秒再发" |
| `BAD_ACCOUNT` | 404 | Account ID 填错 | "Account ID 可能填错了…" |
| `UPSTREAM_ERROR` | 5xx | 上游故障 | "Cloudflare 上游服务暂时异常" |
| `STREAM_BREAK` | — | 流中途断开 | "流式连接中断了，请重试" |
| `TOO_LONG` | 400 | 输入超 4000 字 | "输入过长，请分段提问" |

另外两个细节：

- **流内报错**也能捕获：有些错误是混在 200 的流里的（`{"error":...}` 或 `success:false`），`pipeSSE` 会识别并转成 `error` 帧。
- **`max_tokens` 不被支持时**：上游返回 400 且提到 `max_tokens`，会自动去掉该字段重试一次。
- 所有错误都带 `detail`（截断后的上游原文），前端折叠在「查看上游详情」里，方便排查又不吓用户。

调 Token 数：改 `wrangler.toml` 的 `[vars]`，`MAX_OUTPUT_TOKENS` 调小最省额度；`MAX_INPUT_CHARS` 控制单次输入长度。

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

**Q: 报 429/额度不足但控制台看起来没用多少？**
Workers AI 免费额度按 Neurons 计，70B 模型消耗远高于 8B。可在控制台 Workers AI 页面看当日用量；代码里 `MAX_OUTPUT_TOKENS` 也是主要开关。

**Q: 历史记录存在哪？**
`localStorage`（key `cfchat.history`），最多 60 条，只用于界面展示，「新对话」按钮清空。后端不落库、不读历史。

**Q: 想加会话统计？**
`schema.sql` 底部有注释掉的 `chat_log` 表，取消注释后建表，在 `chat()` 里插一条即可（注意别把用户内容明文长期存，按需脱敏）。
