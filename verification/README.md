# Verification

From the project root, install the verification client dependencies.

```powershell
npm ci --prefix verification
```

## Bearer-token MCP client

Prepare a local client settings JSON file with `baseUrl`, `mcpToken`, `bridgeToken`, and `workspaceRoot`. The optional `instructionsPath` defaults to `AGENTS.md` under `workspaceRoot`. Use a temporary workspace or set `fixtureDirectory` inside the configured workspace to keep test files separate.

```powershell
node verification/verify.mjs online C:/path/to/client.settings.json
node verification/verify.mjs live C:/path/to/client.settings.json
```

`online` checks discovery and reads the workspace instructions. `live` also creates fixture files, exercises image responses and native PowerShell, and starts and stops its own background jobs. `offline` checks the gateway response when the worker is stopped.

## Simulated Google OAuth client

Configure the gateway's OAuth settings and prepare a local settings JSON file with `baseUrl` and `ownerCode`. For `live` mode, also supply `workspaceRoot` and optionally `instructionsPath` and `fixtureDirectory` as above.

```powershell
node verification/verify-gemini.mjs oauth C:/path/to/gemini.settings.json
node verification/verify-gemini.mjs live C:/path/to/gemini.settings.json
```

The script exercises authorization, code exchange, a client connection over MCP, and token revocation. `live` also runs the workspace tool tests using the OAuth access token. The verification script uses a simulated client to test the gateway protocol. Actual Gemini rendering and cloud-code file access can be tested in the product UI.
