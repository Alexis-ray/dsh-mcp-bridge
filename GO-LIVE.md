# 运行手册（已上线）

Tailscale Funnel 已接入，网页 Gemini 可以通过 MCP 直接操作这台机器。
本文是操作手册，不是待办清单。

## 架构

```
网页 Gemini
   ↓  OAuth（issuer = https://<machine>.<tailnet>.ts.net）
Tailscale Funnel → 127.0.0.1:18746
   ↓  网关（gateway/server.py，长轮询派活）
本机 worker（DSH NEXT.exe 以 ELECTRON_RUN_AS_NODE 跑 windows/worker.mjs）
   ↓
DSH 的文件 / PowerShell / 后台任务工具
```

网关不执行任何东西，只做鉴权、排队、审计；worker 才有执行权。

## 当前状态

| 项 | 值 |
|---|---|
| gateway | `127.0.0.1:18746`，OAuth issuer 见 `config/gateway.settings.json` |
| worker 启动 | `windows/Start-Worker-Clean.ps1`（`Start-Worker.ps1` 有环境变量大小写重复的 bug，已删除） |
| 工作区 | `D:\Files\Gemini`，**临时区**，只有 `AGENTS.md` 长期保留 |
| 守则 | `D:\Files\Gemini\AGENTS.md`，`get_prompt` 每次从磁盘读，改完立即生效 |
| 配置 | `config/`（`.gitignore` 已排除，含令牌，**不要提交、不要放同步盘**） |
| 看护 | 计划任务 `DSH-MCP-Bridge Watchdog`，每分钟自查自愈 |
| 适配 | `windows/worker.mjs` 自动探测 DSH NEXT 2.0.24-next（`app.asar`）与旧版布局 |

## 怎么验证

```powershell
# 1) 网关和 worker 的真实状态（不用鉴权）
curl.exe http://127.0.0.1:18746/healthz
#    {"status":"ok","worker":"online","last_poll_seconds":3.2,"queued":0,"running":0}

# 2) 完整自检（17 项，走公网 Funnel）
cd D:\Files\Github\dsh-mcp-bridge\verification
node verify.mjs live ..\config\client.settings.json

# 3) 只查连通性
node verify.mjs online ..\config\client.settings.json
```

`/healthz` 会说实话：`status` 为 `degraded` 表示网关活着但执行器离线。
注意 `running > 0` 时（长命令执行中）也视为健康——那时 worker 本来就不在轮询。

## 运维

没有常驻看护进程（按需手动处理）。挂了就：

```powershell
& windows\start-all.ps1          # 幂等：只补齐缺的那一层
curl.exe http://127.0.0.1:18746/healthz
```

**长任务**：

`dsh_pwsh` 前台默认等 **45 秒**，超过自动转后台并返回 job id（命令不中断）。这个默认值刻意低于常见 MCP 客户端 ~60 秒的工具调用预算——否则客户端先超时，调用方永远拿不到结果。

调大用 `config/worker.settings.json` 的 `foregroundWaitMs`，或在单次调用里传 `timeoutMs`（上限是网关的 `callTimeoutSeconds`）。

后台任务记在 `config/longjobs.json`。worker 重启后，这些任务无法继续（进程随 DSH 的作业对象一起结束），但 `dsh_job_list` 会把它们标成 `interrupted` 并列出原始命令——**让丢失可见，而不是静默**。

**令牌轮换**：

```powershell
& windows\rotate-tokens.ps1
```

会重发 `mcpToken` / `bridgeToken`、备份到 `config\backup-<时间戳>\`、重启网关和 worker、重试自检 3 次。
轮换后 Gemini 那边要重新授权一次。

**日志**：

| 文件 | 内容 |
|---|---|
| `config\logs\gateway.log` | 网关请求、OAuth、超时 |
| `config\longjobs.json` | 长任务台账（7 天清理） |
| `config\logs\worker-<id>.log` | worker 每次启动一份，看护保留 7 天 |
| `config\audit.jsonl` | 每次工具调用一行，凭据脱敏，64 MB 轮转 |
| `config\jobs.sqlite3` | 任务历史，7 天 / 500 条自动清理 |

查历史任务：`python gateway\jobs.py stats|list|show <id>`。

**回滚**：仓库是 `Alexis-ray/dsh-mcp-bridge`，所有改动都有提交。回滚后跑一次 `start-all.ps1`，再跑自检。

## 安全边界

**已经放开（按用户明确要求）**：

- 文件工具接受任意绝对路径，整机可读写，跟随符号链接
- `dsh_pwsh` 无命令白名单；前台默认 45 秒，后台任务不限时
- 网关调用超时 1800 秒，认证失败不再限速

**保留的**：

- `mcpToken` / `bridgeToken` 双令牌，缺一不可
- OAuth + PKCE + 所有者码审批，`config\owner.code.txt` 不要外传
- `Origin` 校验，防浏览器跨站调用
- 只有 `127.0.0.1` 监听，公网入口只有 Funnel

**风险自述**：拿到 `mcpToken` 或完成 OAuth 授权的人，等于拿到这个账户的完整 PowerShell。
`/healthz` 和 `/image-preview/<32 位随机>` 无鉴权；后者 10 分钟过期。

## 已知问题

1. worker 是单线程串行执行：一次只跑一个工具调用。前台命令在 45 秒后转后台，所以阻塞有上限；要真并行就拆成后台任务。
2. 后台任务活在 worker 进程里，worker 重启即中断（DSH 用作业对象管理子进程，杀父即杀子）。台账只能让它可见，不能让它续命——长命令请自己把输出重定向到文件。
3. DSH 升级可能改变内部包布局，worker 启动会失败（`worker startup or shutdown failed`）。升级后先跑一次自检。
4. `_verify\` 目录由自检自动清理超过一天的子目录，但不会清空当前那次。
5. 图片预览链接无鉴权，链接进聊天记录即等于 10 分钟公开。
