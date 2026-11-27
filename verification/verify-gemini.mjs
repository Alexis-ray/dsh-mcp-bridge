import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { CheckFailure, openClient, requireCheck, verifyFileTools, verifyImagesAndSearch, verifyPrompt, verifyShellTools, verifyUnknownTool } from './verify.mjs';

const CALLBACK = 'https://oauth-redirect.googleusercontent.com/r/dsh-mcp-verification';
const INVALID_CALLBACK = 'https://oauth-redirect.googleusercontent.com.invalid/r/dsh-mcp-verification';
const SCOPE = 'mcp';

async function readSettings(path, exerciseFiles) {
  const raw = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const base = new URL(raw.baseUrl);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  requireCheck(base.protocol === 'https:' || (base.protocol === 'http:' && loopback),
    'baseUrl must use HTTPS except for loopback verification');
  requireCheck(base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash,
    'baseUrl must identify the origin with no credentials, path, query, or fragment');
  requireCheck(typeof raw.ownerCode === 'string' && raw.ownerCode.length >= 24 && !/\s/.test(raw.ownerCode),
    'A protected settings file must contain ownerCode');
  const instructionsPath = raw.instructionsPath ?? (typeof raw.workspaceRoot === 'string'
    ? join(raw.workspaceRoot, 'AGENTS.md') : undefined);
  if (exerciseFiles) {
    requireCheck(typeof raw.workspaceRoot === 'string' && isAbsolute(raw.workspaceRoot), 'workspaceRoot must be absolute');
    requireCheck(typeof instructionsPath === 'string' && isAbsolute(instructionsPath), 'instructionsPath must be absolute');
  }
  return { base, ownerCode: raw.ownerCode, workspaceRoot: raw.workspaceRoot, fixtureDirectory: raw.fixtureDirectory, instructionsPath };
}

function safeEndpoint(value, base, label) {
  requireCheck(typeof value === 'string', label + ' is missing');
  const url = new URL(value);
  requireCheck(url.origin === base.origin && !url.username && !url.password && !url.search && !url.hash,
    label + ' must be a canonical URL on the configured origin');
  return url;
}

async function request(url, options = {}) {
  try {
    return await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new CheckFailure(error.name === 'TimeoutError' ? 'HTTPS request timed out' : 'HTTP request failed');
  }
}

async function assertStatus(response, expected, label) {
  if (response.status === expected) return;
  await response.body?.cancel();
  throw new CheckFailure(label + ' expected HTTP ' + expected + ', received ' + response.status);
}

async function jsonResponse(response, status, label) {
  await assertStatus(response, status, label);
  requireCheck(response.headers.get('content-type')?.includes('application/json'), label + ' must return JSON');
  return response.json();
}

function sendJSON(url, body, headers) {
  return request(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function sendForm(url, fields, headers) {
  return request(url, { method: 'POST', headers, body: new URLSearchParams(fields) });
}

function bearer(token) {
  return { Authorization: 'Bearer ' + token };
}

function rpcProbe(resource, headers) {
  return sendJSON(resource, { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Accept: 'application/json, text/event-stream', ...headers });
}

async function discover(base) {
  const resource = new URL('/mcp', base);
  const challenge = await rpcProbe(resource);
  await assertStatus(challenge, 401, 'Anonymous MCP request');
  const authenticate = challenge.headers.get('www-authenticate') ?? '';
  requireCheck(/^Bearer\b/i.test(authenticate), 'MCP must challenge with Bearer authentication');
  const metadataUrl = safeEndpoint(authenticate.match(/\bresource_metadata="([^"]+)"/i)?.[1], base,
    'RFC 9728 protected-resource metadata URL');
  await challenge.body?.cancel();
  const resourceMetadata = await jsonResponse(await request(metadataUrl), 200, 'Protected-resource discovery');
  requireCheck(resourceMetadata.resource === resource.href, 'Protected-resource metadata must identify the exact MCP URL');
  requireCheck(resourceMetadata.bearer_methods_supported?.includes('header'), 'Protected resource must advertise bearer headers');
  requireCheck(resourceMetadata.authorization_servers?.includes(base.origin), 'Protected resource must advertise its issuer');
  requireCheck(resourceMetadata.scopes_supported?.includes(SCOPE), 'Protected resource must advertise the MCP scope');

  const result = await jsonResponse(await request(new URL('/.well-known/oauth-authorization-server', base)),
    200, 'Authorization-server discovery');
  requireCheck(result.issuer === base.origin, 'OAuth issuer does not match the configured origin');
  requireCheck(result.response_types_supported?.includes('code') &&
    result.grant_types_supported?.includes('authorization_code') && result.grant_types_supported?.includes('refresh_token'),
    'Authorization server must advertise authorization code and refresh grants');
  requireCheck(result.code_challenge_methods_supported?.includes('S256') && result.scopes_supported?.includes(SCOPE),
    'Authorization server must advertise S256 PKCE and the MCP scope');
  requireCheck(result.token_endpoint_auth_methods_supported?.includes('client_secret_post'),
    'Authorization server must advertise confidential client authentication');
  return {
    resource,
    registration: safeEndpoint(result.registration_endpoint, base, 'Registration endpoint'),
    authorize: safeEndpoint(result.authorization_endpoint, base, 'Authorization endpoint'),
    token: safeEndpoint(result.token_endpoint, base, 'Token endpoint'),
    revoke: safeEndpoint(result.revocation_endpoint, base, 'Revocation endpoint'),
  };
}

function registration(url, callback, method = 'client_secret_post') {
  return sendJSON(url, {
    client_name: 'Gemini MCP verification',
    redirect_uris: [callback],
    response_types: ['code'],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: method,
    scope: SCOPE,
  });
}

async function register(endpoints) {
  const rejected = await registration(endpoints.registration, INVALID_CALLBACK);
  await assertStatus(rejected, 400, 'Non-Google callback registration');
  requireCheck(!rejected.headers.get('location'), 'Invalid registration must not redirect');
  await rejected.body?.cancel();

  const client = await jsonResponse(await registration(endpoints.registration, CALLBACK), 201, 'Gemini-style dynamic registration');
  requireCheck(typeof client.client_id === 'string' && client.client_id &&
    typeof client.client_secret === 'string' && client.client_secret &&
    client.token_endpoint_auth_method === 'client_secret_post' && client.redirect_uris?.includes(CALLBACK),
    'Dynamic registration must return a confidential client with its registered callback');
  return { client_id: client.client_id, client_secret: client.client_secret };
}

function createAuthorization(endpoints, clientId, overrides = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: SCOPE,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: endpoints.resource.href,
    ...overrides,
  });
  return { url, verifier, state };
}

async function openConsent(endpoints, clientId) {
  const authorization = createAuthorization(endpoints, clientId);
  const page = await request(authorization.url);
  await assertStatus(page, 200, 'Consent form');
  requireCheck(page.headers.get('content-type')?.includes('text/html'), 'Authorization must render an HTML consent form');
  requireCheck(page.headers.get('cache-control')?.includes('no-store'), 'Consent page must disable caching');
  const policy = page.headers.get('content-security-policy') ?? '';
  const formAction = policy.split(';').map((part) => part.trim().split(/\s+/)).find(([name]) => name === 'form-action');
  requireCheck(formAction?.includes("'self'") &&
    formAction.slice(1).every((target) => ["'self'", new URL(CALLBACK).origin].includes(target)),
    'Consent CSP must restrict form submission to the server and its registered callback');
  const html = await page.text();
  const input = html.match(/<input\b[^>]*\bname=["']transaction["'][^>]*>/i)?.[0];
  const transaction = input?.match(/\bvalue=["']([a-z0-9_-]+)["']/i)?.[1];
  requireCheck(transaction && /\bname=["']owner_code["']/i.test(html), 'Consent form fields are missing');
  return { ...authorization, transaction };
}

async function submitConsent(endpoints, consent, ownerCode, browser = false) {
  return sendForm(endpoints.authorize, { transaction: consent.transaction, owner_code: ownerCode },
    {
      Origin: endpoints.authorize.origin,
      'Sec-Fetch-Site': 'same-origin',
      Accept: browser ? 'text/html' : 'application/json',
    });
}

async function continuationLocation(response, ownerCode) {
  await assertStatus(response, 200, 'Browser approval continuation');
  requireCheck(response.headers.get('content-type')?.includes('text/html') &&
    response.headers.get('cache-control')?.includes('no-store') &&
    response.headers.get('referrer-policy') === 'no-referrer' && !response.headers.get('location'),
    'Browser approval must return a private continuation page');
  const html = await response.text();
  const link = html.match(/<a\b[^>]*\bhref=(["'])([^"'<>]+)\1/i)?.[2]?.replaceAll('&amp;', '&');
  const meta = html.match(/<meta\b[^>]*\bhttp-equiv=(["'])refresh\1[^>]*>/i)?.[0];
  const refresh = meta?.match(/\bcontent=(["'])0\s*;\s*url=([^"'<>]+)\1/i)?.[2]?.replaceAll('&amp;', '&');
  requireCheck(link && link === refresh && !html.includes(ownerCode),
    'Browser continuation must expose the same callback as a link and an automatic refresh, without the owner code');
  return link;
}

async function acceptConsent(endpoints, consent, ownerCode, browser = false) {
  const response = await submitConsent(endpoints, consent, ownerCode, browser);
  let location;
  if (browser) {
    location = await continuationLocation(response, ownerCode);
  } else {
    await assertStatus(response, 303, 'Owner approval');
    location = response.headers.get('location');
    await response.body?.cancel();
  }
  requireCheck(location, 'Owner approval did not return a callback');
  const callback = new URL(location);
  const code = callback.searchParams.get('code');
  requireCheck(callback.origin + callback.pathname === CALLBACK && !callback.username && !callback.password &&
    !callback.hash && callback.searchParams.get('state') === consent.state && code && !callback.searchParams.has('error'),
    'OAuth callback is missing the expected code, state, or registered Google URL');
  return code;
}

async function assertOAuthError(response, status, error, label) {
  requireCheck(!response.headers.get('location'), label + ' must not issue a callback');
  const result = await jsonResponse(response, status, label);
  requireCheck(result.error === error, label + ' did not produce the expected OAuth error');
}

async function assertBrowserDenial(response, ownerCode, label) {
  await assertStatus(response, 403, label);
  requireCheck(response.headers.get('content-type')?.includes('text/html') && !response.headers.get('location'),
    label + ' must render a browser denial page');
  const html = await response.text();
  requireCheck(!html.includes(CALLBACK) && !html.includes(ownerCode), label + ' must withhold the callback and owner code');
}

function codeGrant(client, consent, code, resource) {
  return {
    ...client,
    grant_type: 'authorization_code',
    code,
    code_verifier: consent.verifier,
    redirect_uri: CALLBACK,
    resource: resource.href,
  };
}

async function verifyToken(response, label) {
  await assertStatus(response, 200, label);
  requireCheck(response.headers.get('cache-control')?.includes('no-store'), label + ' must disable caching');
  const grant = await jsonResponse(response, 200, label);
  requireCheck(typeof grant.access_token === 'string' && grant.access_token.length >= 32 &&
    typeof grant.refresh_token === 'string' && grant.refresh_token.length >= 32 &&
    grant.access_token !== grant.refresh_token && grant.token_type?.toLowerCase() === 'bearer' &&
    Number.isSafeInteger(grant.expires_in) && grant.expires_in > 0 && grant.expires_in <= 7200,
    label + ' did not return distinct bearer tokens and a bounded expiry');
  if (grant.scope !== undefined) requireCheck(grant.scope === SCOPE, label + ' returned the wrong scope');
  return grant;
}

async function approveAuthorization(endpoints, client, ownerCode) {
  const invalidMethod = createAuthorization(endpoints, client.client_id, { code_challenge_method: 'plain' });
  const invalidResource = createAuthorization(endpoints, client.client_id,
    { resource: new URL('/bridge/v1/poll', endpoints.resource).href });
  const invalidCallback = createAuthorization(endpoints, client.client_id, { redirect_uri: INVALID_CALLBACK });
  const unregisteredCallback = createAuthorization(endpoints, client.client_id, { redirect_uri: CALLBACK + '-unregistered' });
  await Promise.all([
    request(invalidMethod.url).then((response) => assertOAuthError(response, 400, 'invalid_request', 'Non-S256 PKCE')),
    request(invalidResource.url).then((response) => assertOAuthError(response, 400, 'invalid_target', 'Authorization for a different resource')),
    request(invalidCallback.url).then((response) => assertOAuthError(response, 400, 'invalid_request', 'Authorization with foreign callback host')),
    request(unregisteredCallback.url).then((response) => assertOAuthError(response, 400, 'invalid_request', 'Authorization to an unregistered Google callback')),
  ]);
  const rejected = await openConsent(endpoints, client.client_id);
  const incorrectOwner = randomBytes(32).toString('base64url');
  await assertBrowserDenial(await submitConsent(endpoints, rejected, incorrectOwner, true),
    incorrectOwner, 'Incorrect owner approval code');

  const consent = await openConsent(endpoints, client.client_id);
  const code = await acceptConsent(endpoints, consent, ownerCode, true);
  const repeated = await acceptConsent(endpoints, consent, ownerCode, true);
  requireCheck(repeated === code, 'Repeated browser approval before exchange must return the same authorization code');
  const grantRequest = codeGrant(client, consent, code, endpoints.resource);
  await assertOAuthError(await sendForm(endpoints.token, {
    ...grantRequest, code_verifier: randomBytes(32).toString('base64url'),
  }), 400, 'invalid_grant', 'Incorrect PKCE verifier');
  return { consent, grantRequest };
}

function refreshGrant(client, refreshToken, resource) {
  return { ...client, grant_type: 'refresh_token', refresh_token: refreshToken, resource: resource.href };
}

async function exerciseRefresh(endpoints, client, grant) {
  const wrongResource = new URL('/bridge/v1/poll', endpoints.resource);
  await assertOAuthError(await sendForm(endpoints.token, refreshGrant(client, grant.refresh_token, wrongResource)),
    400, 'invalid_target', 'Refresh for a different resource');
  const wrongSecret = { ...client, client_secret: 'dsh_cs_' + randomBytes(32).toString('base64url') };
  await assertOAuthError(await sendForm(endpoints.token, refreshGrant(wrongSecret, grant.refresh_token, endpoints.resource)),
    401, 'invalid_client', 'Refresh with the wrong client secret');
  const renewed = await verifyToken(await sendForm(endpoints.token, refreshGrant(client, grant.refresh_token, endpoints.resource)),
    'Confidential client token refresh');
  requireCheck(renewed.refresh_token === grant.refresh_token && renewed.access_token !== grant.access_token,
    'Gemini persistent linking must retain the confidential refresh token and issue a new access token');
  return renewed;
}

async function verifyBridgeIsolation(base, grant) {
  const bridge = await sendJSON(new URL('/bridge/v1/poll', base), {}, bearer(grant.access_token));
  await assertStatus(bridge, 401, 'MCP OAuth access token at the worker endpoint');
  await bridge.body?.cancel();
}

async function revokeGrant(endpoints, client, grant) {
  const response = await sendForm(endpoints.revoke, { ...client, token: grant.refresh_token, token_type_hint: 'refresh_token' });
  await assertStatus(response, 200, 'Test grant revocation');
  await response.body?.cancel();
}

async function verifyRevocation(endpoints, client, grant) {
  const rejected = await rpcProbe(endpoints.resource, bearer(grant.access_token));
  await assertStatus(rejected, 401, 'Revoked access token');
  await rejected.body?.cancel();
  await assertOAuthError(await sendForm(endpoints.token, refreshGrant(client, grant.refresh_token, endpoints.resource)),
    400, 'invalid_grant', 'Revoked refresh token');
}

async function verifyPublicClient(endpoints, ownerCode) {
  const registrationResponse = await registration(endpoints.registration, CALLBACK, 'none');
  const metadata = await jsonResponse(registrationResponse, 201, 'Public-client registration');
  requireCheck(metadata.token_endpoint_auth_method === 'none' && typeof metadata.client_id === 'string' &&
    !metadata.client_secret, 'Public-client registration returned invalid metadata');
  const client = { client_id: metadata.client_id };
  const consent = await openConsent(endpoints, client.client_id);
  const code = await acceptConsent(endpoints, consent, ownerCode);
  let grant;
  try {
    grant = await verifyToken(await sendForm(endpoints.token, codeGrant(client, consent, code, endpoints.resource)),
      'Public client code exchange');
    const originalRefresh = grant.refresh_token;
    grant = await verifyToken(await sendForm(endpoints.token, refreshGrant(client, originalRefresh, endpoints.resource)),
      'Public client token refresh');
    requireCheck(grant.refresh_token !== originalRefresh, 'Public-client refresh token must rotate');
    await jsonResponse(await rpcProbe(endpoints.resource, bearer(grant.access_token)), 200, 'Rotated public token');
    await assertOAuthError(await sendForm(endpoints.token, refreshGrant(client, originalRefresh, endpoints.resource)),
      400, 'invalid_grant', 'Reused public refresh token');
    await verifyRevocation(endpoints, client, grant);
    grant = undefined;
    console.log('PASS public-client refresh rotation and grant invalidation on reuse');
  } finally {
    if (grant) await revokeGrant(endpoints, client, grant).catch(() => {});
  }
}

async function main() {
  const [mode, configPath, ...extra] = process.argv.slice(2);
  if (!['oauth', 'live'].includes(mode) || !configPath || extra.length) {
    console.error('Usage: node verify-gemini.mjs <oauth|live> <settings.json>');
    process.exitCode = 2;
    return;
  }

  const mcp = new Client({ name: 'gemini-oauth-verification', version: '1.0.0' });
  let stage = 'Read verification settings';
  let endpoints;
  let client;
  let grant;
  try {
    const settings = await readSettings(configPath, mode === 'live');
    stage = 'Discover MCP OAuth from the URL';
    endpoints = await discover(settings.base);
    console.log('PASS URL-only bearer challenge and OAuth metadata discovery');
    stage = 'Register a Gemini-style OAuth client';
    client = await register(endpoints);
    console.log('PASS dynamic registration and callback allowlist');
    stage = 'Approve and exchange the authorization code';
    const { consent, grantRequest } = await approveAuthorization(endpoints, client, settings.ownerCode);
    grant = await verifyToken(await sendForm(endpoints.token, grantRequest), 'Authorization code exchange');
    await assertBrowserDenial(await submitConsent(endpoints, consent, settings.ownerCode, true),
      settings.ownerCode, 'Repeated browser approval after exchange');
    await assertOAuthError(await sendForm(endpoints.token, grantRequest), 400, 'invalid_grant', 'Reused authorization code');
    console.log('PASS browser continuation, approval retries, S256 PKCE, and one-time code exchange');
    stage = 'Refresh the OAuth grant';
    grant = await exerciseRefresh(endpoints, client, grant);
    await verifyBridgeIsolation(settings.base, grant);
    console.log('PASS stable confidential refresh, resource binding, and worker endpoint isolation');
    stage = 'Initialize MCP with the OAuth-issued token';
    await openClient({ base: settings.base, mcpToken: grant.access_token }, mcp);
    if (mode === 'live') {
      stage = 'Verify OAuth-authorized Windows tools';
      await verifyPrompt(mcp, settings.instructionsPath);
      await verifyUnknownTool(mcp);
      const fixture = await verifyFileTools(mcp, settings);
      stage = 'Verify OAuth-authorized images and search';
      await verifyImagesAndSearch(mcp, fixture, { ...settings, mcpToken: grant.access_token });
      stage = 'Verify OAuth-authorized PowerShell and background jobs';
      await verifyShellTools(mcp, settings, fixture);
    }
    stage = 'Revoke the test authorization';
    await revokeGrant(endpoints, client, grant);
    await verifyRevocation(endpoints, client, grant);
    grant = undefined;
    console.log('PASS revocation rejects the former access and refresh tokens');
    stage = 'Verify public-client refresh rotation';
    await verifyPublicClient(endpoints, settings.ownerCode);
  } catch (error) {
    const detail = error instanceof CheckFailure ? ' — ' + error.message : '';
    const code = error instanceof McpError ? ' (MCP ' + error.code + ')' : '';
    console.error('FAIL ' + stage + code + detail);
    process.exitCode = 1;
  } finally {
    await mcp.close().catch(() => {});
    if (endpoints && client && grant) await revokeGrant(endpoints, client, grant).catch(() => {});
  }
}

await main();
