# probe — 上游证据

这里的脚本会打**真上游**，产物也留在本目录。它们不随插件发布
（`package.json` 的 `files` 只列 `index.mjs` / `lib/` / `README.md` / `LICENSE`）。

| 文件 | 作用 | 打谁 |
|---|---|---|
| `probe-live.mjs` | 真上游探针，18 条断言：闸门头、目录形状、维护分类 | `omnirush.ai`（只读，不发模型请求以外的写） |
| `verify.mjs` | 交付总检，`--host` 时连**已装的那份**与网关 | 本地 + 网关 |
| `install.mjs` | 装进 Magpie（走 `magpie plugin add`）并验落地 | 本地 |
| `sign-in.mjs` | 用 DSH 已持有的凭据登录已装插件（不重新批设备） | 本地 + 一次 `/device/me` |
| `omnirush-3.0.9.tgz` | 官方 CLI 包（npm 拉的原样产物） | — |
| `package/` | 上面那个包解压后的结果，用来核对官方出站头与帧形状 | — |

## 为什么留着这个包

`lib/omnirush.mjs` 的闸门结论不是猜的，是从官方 CLI 里读出来的，出处：

- `package/assets/extensions/omnirush/auth.js:82-98` —— `user-agent: omnirush/<版本>` 与
  `X-OmniRush-Client: cli/<版本>`（版本正则 `/^[0-9][0-9A-Za-z.+-]{0,31}$/`）。
- `package/src/token-proxy.js:1090-1096` —— 转发模型请求时**丢弃**引擎自己的 UA、改写成裸产品名，
  注释原话：「a versioned `omnirush/x` is treated as a lookalike and refused」。
- `package/src/token-proxy.js:1102-1105` —— 把引擎的 `X-Session-Id` 转写成 `X-OmniRush-Session-Id`。
- `package/src/model-modes/strict-sessions.mjs:29-63` —— 会话绑定的端点、体形状与拒绝词。

闸门需要三样东西同时在场（UA + client 标签 + `ses_` 形状的会话 id）这一点由
`probe-live.mjs` 的 `[3]` 实测确认，不是从代码推断的。

`probe/out/` 是安装备份与一次性产物，已在 `.gitignore` 里。
