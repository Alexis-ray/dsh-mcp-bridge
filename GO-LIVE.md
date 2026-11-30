# 公网接入清单（等域名/服务器）

本地 loopback 验证已完成（2026-11-29）：`verify.mjs` online+live、`verify-gemini.mjs` oauth+live 全绿。

## 当前状态

| 项 | 值 |
|---|---|
| gateway | `127.0.0.1:18746`，OAuth issuer `http://localhost:18746` |
| worker 启动 | `windows/Start-Worker-Clean.ps1`（原脚本有环境变量大小写重复 bug） |
| 工作区 | `D:\Files\Gemini`（`AGENTS.md` 已配置） |
| 配置 | `config/`（已加入 `.gitignore`，勿提交） |
| DSH 适配 | `windows/worker.mjs` 自动探测 2.0.18 与旧版布局 |

## 方案 A：Tailscale Funnel（免费，建议先试）

1. 安装 Tailscale 并登录；
2. 启用 Funnel：`tailscale funnel --bg 18746`；
3. 记下 `https://<machine>.<tailnet>.ts.net`；
4. 改 `config/gateway.settings.json` 的 `oauth.issuer` 为该地址；
5. 改 `config/worker.settings.json` 的 `baseUrl` 为该地址；
6. 重启 gateway 和 worker；
7. 外网验证：
   - `curl https://<host>/healthz`
   - `curl https://<host>/.well-known/oauth-authorization-server`
8. Gemini → Settings → Connected Apps → Add custom app → `https://<host>/mcp` → OAuth 授权。

## 方案 B：海外服务器 + 域名

1. 买域名，DNS A 记录指向服务器；
2. 服务器装 Python 3.10+，用 `deploy/nginx.conf.example` 配反代；
3. gateway 绑服务器 loopback，worker 在本地把 `baseUrl` 改为 `https://<host>`；
4. Let's Encrypt 签发证书；
5. 按方案 A 的第 7、8 步验证。

## 安全清单

- `mcpToken` / `bridgeToken` 已随机生成，只存本地；
- `config/owner.code.txt` 是 OAuth 所有者码，**不要提交、不要贴到对话**；
- 上公网前决定 `dsh_pwsh` 是否保留：保留 = 网页 Gemini 拥有 worker 账户的整机执行权限；
- 日志在 `config/logs/`，定期归档；
- `D:\Files\Gemini` 建议用 git 管理，便于回滚。

## 已知问题

1. `windows/Start-Worker.ps1` 在本机会因 `NO_PROXY` / `no_proxy`（及 HTTPS/HTTP 代理变量）大小写重复而报错；用 `windows/Start-Worker-Clean.ps1` 代替。
2. worker 适配 DSH 2.0.18 的改动是增量的：旧布局（`dsh/node_modules`）仍然优先。
3. `config/` 已在 `.gitignore`，仍建议不要把该目录放进任何同步盘。
