# Dsh MCP Bridge

Dsh MCP Bridge exposes a Windows DSH workspace to remote MCP clients over Streamable HTTP. A Python gateway presents the tools. A Windows worker runs them through a separately installed DeepSeek Harness desktop app and polls the gateway over an outbound connection.

```text
MCP client → gateway ← Windows worker → DSH workspace
```

| Tools | Purpose |
| --- | --- |
| `get_prompt` | Read the configured workspace instructions. |
| `dsh_glob`, `dsh_grep`, `dsh_read` | Find files, search text, and read lines with a SHA-256 version. |
| `dsh_edit`, `dsh_write` | Replace one occurrence with a version check, or create or rewrite a text file. |
| `dsh_read_image` | Retrieve images, previews, JPEG metadata, or JPEG bytes as Base64 text. |
| `dsh_pwsh`, `dsh_job_list`, `dsh_job_output`, `dsh_job_kill` | Run PowerShell and manage background jobs. |

The selected instructions are returned to authenticated MCP clients. PowerShell commands run with the Windows worker account's permissions.

## Requirements

- Python 3.10 or later for the gateway. It uses the Python standard library.
- Windows with PowerShell and DeepSeek Harness desktop installed. The worker was tested against DSH NEXT `2.0.32-next` (`@deepseek-ai/dsh-*` `0.4.0-rc.2`, with backward compatibility for earlier `0.2.x` releases) and uses the tool packages bundled with DSH.
- Node.js 22 or later for the optional verification scripts.

## Run on one machine

1. Make copies of the two files in [examples](examples/). In the gateway settings, set distinct, random `mcpToken` and `bridgeToken` values of at least 32 characters. Omit the `oauth` section for a Bearer-token-only local test.
2. In the worker settings, set `baseUrl` to `http://localhost:18746`, copy the gateway's `bridgeToken`, and fill in the paths to your workspace, instructions, DSH executable, and `app.asar`. Create a text instructions file such as `AGENTS.md` in the workspace.
3. Start the gateway and then the worker. Pass the paths to your actual settings files.

```powershell
python gateway/server.py --settings C:/path/to/gateway.settings.json
```

```powershell
./windows/Start-Worker-Clean.ps1 -SettingsPath C:/path/to/worker.settings.json -LogDirectory C:/path/to/worker-logs
```

Connect your MCP client to `http://localhost:18746/mcp` with the Streamable HTTP transport and the `Authorization: Bearer <mcpToken>` request header. The worker authenticates separately with `bridgeToken`. `GET /healthz` is unauthenticated and reports the executor, not just this process: `{"status":"ok","worker":"online","last_poll_seconds":3.2,"queued":0,"running":0}`, with `status` switching to `degraded` when the worker is gone.

## Deploy remotely

The gateway binds to loopback. Use an HTTPS reverse proxy to route the MCP, OAuth, health, worker, and preview paths. [The Nginx template](deploy/nginx.conf.example) uses `mcp.example.com` as a placeholder for your hostname and certificate paths. [The systemd template](deploy/dsh-mcp-bridge.service) expects the gateway source in `/opt/dsh-mcp-bridge/current` and a gateway settings file in `/etc/dsh-mcp-bridge/`.

Set the Windows worker's `baseUrl` to your HTTPS origin without a path. It connects to the gateway for work.

For OAuth clients, set `oauth.issuer` to the same public origin, set `oauth.dbPath` to a persistent database location writable by the gateway, and set `oauth.ownerCodeSha256` to the SHA-256 of a high-entropy owner approval code. Keep the code with your own local configuration and enter it on the bridge's authorization page. The OAuth implementation supports S256 PKCE and Google callbacks for custom Connected Apps.

## Verify

The [verification instructions](verification/README.md) cover authenticated MCP discovery, file creation and editing, PowerShell and background jobs, image transport, and simulated Google OAuth. For the full suite, use a temporary workspace for the fixtures.

When a client can consume MCP image content, `dsh_read_image` in `auto` mode can return an image block. Google requests receive an image summary and a short-lived preview link. Use `metadata` for JPEG dimensions and a checksum. `base64`, `base64_json`, and `base64_chunks` are available for clients that can pass image data to code as text. Check the actual tool response when a client renders images differently from the raw MCP payload.

## License

[MIT](LICENSE). DeepSeek Harness and the verification dependencies are installed separately and retain their own licenses.
