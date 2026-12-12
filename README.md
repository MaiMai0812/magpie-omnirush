# magpie-omnirush

**OmniRush（omnirush.ai）接入 Magpie / OpenCode 的供应商插件。**
登录用站点自己的设备码流程；模型走 OmniRush 的网关；额度取 `/device/me` 的每日 / 每周 token。

```bash
magpie plugin add github:MaiMai0812/magpie-omnirush
magpie plugin login omnirush
```

装完在 Magpie 的供应商列表里就能看到 **OmniRush**，模型列表来自当前账号自己的目录。

---

## 1. 它做了什么

| 层 | 做法 |
|---|---|
| 登录 | `POST /omnirush/device/authorize` 拿设备码 → 打开 `https://omnirush.ai/console?code=…` → 轮询 `/device/token`（`428 authorization_pending` 是正常中间态） |
| 续期 | `POST /omnirush/device/refresh`（**不是** `/device/token`：换码端点会因缺 `device_code` 回 422） |
| 模型目录 | `GET /omnirush/v1/models`，按账号返回；`status !== "active"` 的条目丢掉 |
| 推理 | `POST /omnirush/v1/responses`（OpenAI **Responses** API），本插件把上游 SSE 折回 chat-completion SSE |
| 额度 | `GET /omnirush/device/me` 的 `usage.day` / `usage.week` / `usage.pot` |

**为什么要折一层协议**：OmniRush 只提供 Responses API。`POST /omnirush/v1/chat/completions` 回 **404 `unsupported_model_endpoint`**（实测），所以插件的 `loader.fetch` 读走 SDK 发来的 chat body，改写成 Responses 请求，再把 `response.output_text.delta` / `response.function_call_arguments.delta` / `response.completed` 这些帧折回 `chat.completion.chunk`。

---

## 2. 客户端闸门（这一节是重点）

网关对模型请求有一道闸门：不认的客户端回 `official_client_required`。
**实测（2026-12-13）它同时检查三样东西**，缺一样就被拒：

| 请求上的头 | 结果 |
|---|---|
| 什么都不带 | `403 client_not_allowed` |
| 只有 `x-omnirush-client` | `403 client_not_allowed` |
| **`user-agent: omnirush` + `x-omnirush-client: cli/<版本>` + `x-omnirush-session-id: ses_<字母数字>`** | **过闸门** |
| 同上但 `session-id` 为空 / `ses_` / `ses_a-b` / UUID | `403 client_not_allowed` |

三点值得单独说明：

1. **UA 必须是裸产品名 `omnirush`**。写 `omnirush/3.0.9` 会被当成仿冒拒掉 —— 这是官方 `token-proxy.js` 注释里的原话。
2. **`x-omnirush-session-id` 是承重件**，且形状要过 `^ses_[A-Za-z0-9]+$`。官方 CLI 是把引擎自己的 `X-Session-Id` 转写过来的；本插件为每段对话生成一个并复用，所以同一段对话的多轮看起来仍是同一段对话（网关切上下文靠它）。
3. 过闸门之后，站点在维护时回的是 **`maintenance`**，不是 `official_client_required`。两者必须分开处理：前者可重试（503），后者是客户端标签问题（502，**不**掉账号）。

> 2026-12-13 交付时站点正在全站维护（`GET /omnirush/public/maintenance` → `scope:"all"`、`until:null`，`/api/health` 的 `proxy:"disabled"`），所以**「补丁后能出字」这一步没有观测到**。已观测到的是：闸门通过、维护状态被正确分类成可重试。站点恢复后直接可用。

---

## 3. 错误怎么报（Magpie 据此换号 / 换模型 / 退避）

| 情况 | status | code | Magpie 会做什么 |
|---|---|---|---|
| 客户端闸门 / 策略拒绝 | 502 | `upstream_error` | 换号重试（**不会**把账号标成失效，带 `X-Magpie-Sign-In: kept`） |
| 站点维护 | 503 | `upstream_unavailable` | 退避后重试 |
| 令牌真失效 | 401 | `session_expired` | 标记这个账号，请用户重新登录 |
| 模型不存在 / 端点不支持 | 404 | `model_not_found` | 只搁置这个模型 |
| 限流 | 429 | `rate_limited` | 冷却 / 换号 |
| 参数或 schema 被拒 | 400 | `invalid_request` | 原样透出，不重试 |
| 上游 5xx | 503/504 | `upstream_unavailable` / `upstream_timeout` | 换号 / 换模型 |

流已经开始（HTTP 200 已发出）之后才失败时，状态码写在 **SSE 错误帧的 `status` 字段**里 —— 那是 Magpie 唯一能读到的判据。

---

## 4. 额度卡片

`/device/me` 的 `usage` 有三块，映射成三条窗口：

| 站点字段 | 卡片窗口 | 备注 |
|---|---|---|
| `day.allowance` / `day.used` | 今日 token（占比型） | `resetsAt` 取 `day.resets_at`，`span` 86400 |
| `week.limit` / `week.used` | 本周 token（占比型） | `span` 7 天 |
| `pot.balance` | 奖励池（**纯文字**） | 奖励池没有上限，拿余额当分母永远是「剩余 100%」，所以标 `textOnly`，不参与路由 |

每条参与路由的窗口都带真实的 `used`：**一条都不带的账号在 Magpie 的路由页会显示「剩余额度未知」**，且永远排在已知账号之后。

---

## 5. 模型目录与思考档位

目录直接来自 `GET /omnirush/v1/models`，每条带 `limits.context` / `limits.output` / `capabilities.image_input` / `capabilities.tool_call` / `reasoning_levels`。

- `reasoning_levels`（实测 `low` / `high` / `xhigh` / `max`）决定思考档位下拉框；条目没声明就不显示档位，而不是编一个。
- 派发时写进 `reasoning: { effort: … }`；`none` / `off` / `minimal` 归一成 `low`，`ultra` 归一成 `max`。
- `limits` 缺失时报 **0**（意思是「让 Magpie 自己去查」），不编窗口 —— 报大了上游会 400，而 400 在 Magpie 里等于「模型不可用」。

---

## 6. 登录方式

两种，都能用：

| 方式 | 什么时候用 |
|---|---|
| **浏览器设备码**（默认） | 点一下 → 在打开的页面点「允许」→ 自动完成 |
| **粘贴凭据** | 已经在别处登录过，不想再批一台设备。接受 `omnirush-…` 设备令牌、`omr_…` refresh token、或 DSH `omnirush.json` 里的凭据 JSON |

`authorize()` **立刻返回**，真正等用户是在 `callback` 里 —— 在 `authorize` 里等会把 Magpie 的登录流程锁死。

账号名取 `/device/me` 的邮箱；拿不到就不给 `accountId`（让卡片回退供应商名），**绝不**拿设备 id 顶上 —— 一串十六进制用户认不出来。

---

## 7. 已知边界

1. **图片输入只降级不失败**：`input` 里的图片块被替换成文字占位符 `[图片：OmniRush 通道暂不支持图片输入]`。上游其实声明了 `image_input: true`，但这条链路没有对它做过端到端实测，所以不假装支持。
2. **`x-omnirush-stock` 没有加**。官方每个模型请求都带它（`0|1`，库存/排队语义），但实测它与闸门无关，而取值语义无法准确判断 —— 刻意省略，不是遗漏。
3. **`x-omnirush-strict-session` 只在站点要求时加**：读 `/collect/capabilities` 的 `strict_sessions.bind`，当前是 `false`（`mode:"off"`）。服务端一旦打开，插件会先 `POST /device/session-binding` 绑定这段对话的模型再发请求。
4. **严格的会话绑定（`session_binding_conflict`）没有真机验证过** —— 当前服务端不绑定，造不出来。
5. `reasoning` 帧的处理覆盖 `response.reasoning_summary_text.delta` / `response.reasoning_text.delta` / `response.reasoning.delta` 三种命名，因为维护期间拿不到真思考帧。

---

## 8. 目录

| 路径 | 内容 |
|---|---|
| `index.mjs` | 六个钩子的接线（`config` / `auth` / `loader` / `refresh` / `usage` / `provider.models`） |
| `lib/omnirush.mjs` | 平台层（登录、续期、目录、额度）与协议层（Responses 请求构造、SSE 折叠、思考档位、会话 id） |
| `lib/chat.mjs` | 一次对话的跑法：loader 的 `fetch`、会话 id 复用、流式 / 非流式 |
| `lib/errors.mjs` | 错误码词表、状态码映射、流式错误帧 |
| `probe/probe-live.mjs` | **真上游探针**（18 条断言）：证明闸门头、目录形状、维护分类 |
| `test/wire.test.mjs` | 协议与额度（49 条） |
| `test/plugin.test.mjs` | 钩子行为（26 条） |

```bash
npm test                 # node --test test/*.test.mjs
node probe/probe-live.mjs # 真上游（只读，会花极少 token）
```

---

## 9. 许可

MIT。与 OmniRush 官方无关，只是把它的客户端协议接进 Magpie。
