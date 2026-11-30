"""OAuth authorization for the shared MCP endpoint and its single workspace owner."""

import base64
import binascii
import hashlib
import hmac
import json
import logging
import re
import secrets
import socket
import sqlite3
import threading
import time
from contextlib import contextmanager
from html import escape
from urllib.parse import parse_qsl, urlencode, urlsplit


SCOPE = "mcp"
LOG = logging.getLogger("dsh-gateway")
RESOURCE_METADATA = "/.well-known/oauth-protected-resource"
SERVER_METADATA = "/.well-known/oauth-authorization-server"
AUTHORIZE = "/oauth/authorize"
REGISTER = "/oauth/register"
TOKEN = "/oauth/token"
REVOKE = "/oauth/revoke"
METHODS = ("client_secret_post", "client_secret_basic", "none")
GOOGLE_CALLBACK = re.compile(
    r"https://oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com/[ra]/"
    r"[A-Za-z0-9_~.-]{1,512}"
)
PKCE_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")
PKCE_VERIFIER = re.compile(r"[A-Za-z0-9_.~-]{43,128}")
MAX_BODY = 16_384
MAX_CLIENTS = 512
MAX_PENDING = 128
MAX_PENDING_PER_CLIENT = 4
MAX_CODES = 128
MAX_GRANTS = 32
MAX_ACCESS_PER_GRANT = 12
MAX_PUBLIC_ROTATIONS = 1024
CLIENT_IDLE = 7 * 24 * 3600
TRANSACTION_TTL = 10 * 60
CODE_TTL = 120
ACCESS_TTL = 3600
REFRESH_TTL = 30 * 24 * 3600
SCHEMA = """
CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY, secret_hash TEXT, method TEXT NOT NULL,
    redirects TEXT NOT NULL, allow_refresh INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending (
    id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    redirect TEXT NOT NULL, state TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS codes (
    hash TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    redirect TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS approved_consents (
    pending_id TEXT PRIMARY KEY REFERENCES pending(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    refresh_hash TEXT UNIQUE, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS access_tokens (
    hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS retired_refresh_tokens (
    hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS retired_refresh_grant ON retired_refresh_tokens(grant_id);
"""


class OAuthError(Exception):
    def __init__(self, error, status=400, headers=None):
        self.error = error
        self.status = status
        self.headers = headers


def random_value(prefix):
    return prefix + secrets.token_urlsafe(32)


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def is_token(value, prefix):
    return isinstance(value, str) and value.startswith(prefix) and PKCE_CHALLENGE.fullmatch(
        value[len(prefix):]
    ) is not None


def allowed_redirect(value):
    return (
        isinstance(value, str)
        and GOOGLE_CALLBACK.fullmatch(value) is not None
        and value.rsplit("/", 1)[1] not in (".", "..")
    )


def issuer_from_config(raw):
    if not isinstance(raw, str) or not re.fullmatch(r"https?://[a-zA-Z0-9.-]+(?::[0-9]+)?", raw):
        raise ValueError("OAuth issuer must be an origin without a path")
    parsed = urlsplit(raw)
    if parsed.scheme == "http" and not (parsed.hostname in {"127.0.0.1", "localhost"} and parsed.port):
        raise ValueError("An HTTP OAuth issuer is permitted only on loopback for integration tests")
    return raw


def unique_pairs(pairs):
    data = {}
    for key, value in pairs:
        if key in data:
            raise ValueError("duplicate fields")
        data[key] = value
    return data


def form(text):
    try:
        return unique_pairs(parse_qsl(
            text, keep_blank_values=True, strict_parsing=True, errors="strict", max_num_fields=32
        ))
    except ValueError as error:
        raise OAuthError("invalid_request") from error


def body(handler, media_type):
    lengths = handler.headers.get_all("Content-Length", [])
    if handler.headers.get_all("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,8}", lengths[0]):
        raise OAuthError("invalid_request")
    length = int(lengths[0])
    if length > MAX_BODY:
        raise OAuthError("invalid_request", 413)
    if handler.headers.get_content_type() != media_type:
        raise OAuthError("invalid_request", 415)
    try:
        raw = handler.rfile.read(length)
        if len(raw) != length:
            raise ValueError("incomplete request body")
        return raw.decode("utf-8")
    except (OSError, ValueError) as error:
        raise OAuthError("invalid_request") from error


def read_json(handler):
    try:
        data = json.loads(body(handler, "application/json"), object_pairs_hook=unique_pairs)
    except (ValueError, RecursionError) as error:
        raise OAuthError("invalid_client_metadata") from error
    if not isinstance(data, dict):
        raise OAuthError("invalid_client_metadata")
    return data


def consent_page(handler, nonce, redirect):
    # The callback has already passed the Google URL allowlist and exact
    # registration check. Chromium also applies form-action to the 303 redirect.
    callback = urlsplit(redirect)
    form_targets = f"'self' {callback.scheme}://{callback.netloc}"
    # The page only interpolates the server-generated transaction value.
    page = f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权 Gemini 使用 DSH</title>
<main>
<h1>授权 Gemini 使用 DSH</h1>
<p>仅在你刚刚从 Gemini 发起连接时继续。授权后，Gemini 可在允许的 Windows 目录内搜索、读取和就地修改文本文件，也可读取工作区守则。</p>
<form method="post" action="{AUTHORIZE}">
<input type="hidden" name="transaction" value="{nonce}">
<label>本机授权口令 <input name="owner_code" type="password" autocomplete="off" maxlength="128" required></label>
<button type="submit">授权</button>
</form>
</main>
</html>"""
    html_response(handler, 200, page, form_targets, "strict-origin")


def browser_navigation(handler):
    return handler.headers.get("Sec-Fetch-Mode") == "navigate" or "text/html" in handler.headers.get("Accept", "")


def continue_page(handler, location):
    # A fresh document keeps the form's CSP from applying to redirects made by
    # Google's callback. Escape OAuth state before placing the URL in HTML.
    target = escape(location, quote=True)
    page = f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url={target}">
<title>返回 Gemini</title>
<main><h1>已确认授权</h1><p><a href="{target}">返回 Gemini</a></p></main>
</html>"""
    html_response(handler, 200, page)


def denied_page(handler):
    html_response(handler, 403, """<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>DSH 授权未完成</title>
<main><h1>授权未完成</h1><p>请从 Gemini 重新打开授权页，再粘贴本机授权口令。</p></main>
</html>""")


def html_response(handler, status, page, form_targets="'none'", referrer_policy="no-referrer"):
    data = page.encode("utf-8")
    handler.close_connection = True
    try:
        handler.send_response(status)
        handler.send_header("Connection", "close")
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Content-Type", "text/html; charset=utf-8")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Referrer-Policy", referrer_policy)
        handler.send_header("X-Content-Type-Options", "nosniff")
        handler.send_header("Content-Security-Policy", (
            f"default-src 'none'; form-action {form_targets}; frame-ancestors 'none'; base-uri 'none'"
        ))
        handler.end_headers()
        handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError, socket.timeout):
        pass


class OAuthService:
    """Dispatch the OAuth routes and validate access to the sole configured resource."""

    def __init__(self, config):
        self.issuer = issuer_from_config(config.get("issuer"))
        self.resource = self.issuer + "/mcp"
        self.owner_code_hash = config.get("ownerCodeSha256")
        if not isinstance(self.owner_code_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", self.owner_code_hash):
            raise ValueError("Invalid OAuth owner approval code hash")
        self.consent_key = secrets.token_bytes(32)
        self.register_limit = int(config.get("registrationsPerHour", 600))
        self.register_log = {}
        self.register_lock = threading.Lock()
        self.db_path = config.get("dbPath")
        if not isinstance(self.db_path, str) or not self.db_path or self.db_path == ":memory:":
            raise ValueError("OAuth requires a persistent database path")
        self.challenge = f'Bearer resource_metadata="{self.issuer}{RESOURCE_METADATA}/mcp", scope="{SCOPE}"'
        with self.db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)

    @contextmanager
    def db(self, write=False):
        db = sqlite3.connect(self.db_path, timeout=3)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def clean(self, db, now):
        for table in ("pending", "codes", "access_tokens", "grants"):
            db.execute(f"DELETE FROM {table} WHERE expires <= ?", (now,))
        db.execute("""
            DELETE FROM clients WHERE updated <= ?
            AND NOT EXISTS (SELECT 1 FROM grants WHERE client = clients.id)
        """, (now - CLIENT_IDLE,))

    def check_resource(self, data):
        if "resource" in data and data["resource"] != self.resource:
            raise OAuthError("invalid_target")

    def accepts(self, token):
        if not is_token(token, "dsh_at_"):
            return False
        now = int(time.time())
        try:
            with self.db() as db:
                return db.execute("""
                    SELECT 1 FROM access_tokens JOIN grants ON access_tokens.grant_id = grants.id
                    WHERE access_tokens.hash = ? AND access_tokens.expires > ? AND grants.expires > ?
                """, (digest(token), now, now)).fetchone() is not None
        except sqlite3.Error:
            return False

    def handle(self, handler, method, target):
        routes = {
            RESOURCE_METADATA: {"GET": self.resource_metadata},
            RESOURCE_METADATA + "/mcp": {"GET": self.resource_metadata},
            SERVER_METADATA: {"GET": self.server_metadata},
            REGISTER: {"POST": self.register},
            AUTHORIZE: {"GET": self.request_consent, "POST": self.approve},
            TOKEN: {"POST": self.token},
            REVOKE: {"POST": self.revoke},
        }
        route = routes.get(target.path)
        if route is None:
            return False
        try:
            if method not in route:
                raise OAuthError("invalid_request", 405, {"Allow": ", ".join(route)})
            if target.query and (target.path != AUTHORIZE or method != "GET"):
                raise OAuthError("invalid_request")
            route[method](handler, target)
        except OAuthError as error:
            LOG.info("OAuth %s %s %d %s", method, target.path, error.status, error.error)
            if target.path == AUTHORIZE and error.error == "access_denied" and browser_navigation(handler):
                denied_page(handler)
            else:
                handler.respond(error.status, {"error": error.error}, error.headers)
        except sqlite3.Error:
            LOG.warning("OAuth %s %s database unavailable", method, target.path)
            handler.respond(503, {"error": "temporarily_unavailable"})
        return True

    def resource_metadata(self, handler, _):
        handler.respond(200, {
            "resource": self.resource,
            "authorization_servers": [self.issuer],
            "scopes_supported": [SCOPE],
            "bearer_methods_supported": ["header"],
        })

    def server_metadata(self, handler, _):
        handler.respond(200, {
            "issuer": self.issuer,
            "authorization_endpoint": self.issuer + AUTHORIZE,
            "token_endpoint": self.issuer + TOKEN,
            "registration_endpoint": self.issuer + REGISTER,
            "revocation_endpoint": self.issuer + REVOKE,
            "response_types_supported": ["code"],
            "response_modes_supported": ["query"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_methods_supported": list(METHODS),
            "revocation_endpoint_auth_methods_supported": list(METHODS),
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": [SCOPE],
        })

    def throttle_registration(self, handler):
        """Optionally bound how fast one address can mint clients.

        Set `registrationsPerHour` to 0 to disable. The cap exists because a burst
        can reach MAX_CLIENTS and evict a client that is already linked, breaking a
        working caller; it is not a way to restrict what a linked client may do.
        """
        if self.register_limit <= 0:
            return
        address = handler.client_address[0]
        now = int(time.time())
        with self.register_lock:
            recent = [stamp for stamp in self.register_log.get(address, []) if now - stamp < 3600]
            if len(recent) >= self.register_limit:
                raise OAuthError("temporarily_unavailable", 429)
            recent.append(now)
            self.register_log[address] = recent
            if len(self.register_log) > 1024:
                self.register_log = {
                    key: stamps for key, stamps in self.register_log.items()
                    if stamps and stamps[-1] > now - 3600
                }

    def register(self, handler, _):
        data = read_json(handler)
        self.throttle_registration(handler)
        redirects = data.get("redirect_uris")
        if (
            not isinstance(redirects, list) or not 1 <= len(redirects) <= 6
            or not all(allowed_redirect(uri) for uri in redirects) or len(set(redirects)) != len(redirects)
        ):
            raise OAuthError("invalid_redirect_uri")
        method = data.get("token_endpoint_auth_method", "client_secret_basic")
        grants = data.get("grant_types", ["authorization_code", "refresh_token"])
        if (
            method not in METHODS or data.get("response_types", ["code"]) != ["code"]
            or not isinstance(grants, list) or len(grants) not in (1, 2)
            or "authorization_code" not in grants
            or any(grant not in ("authorization_code", "refresh_token") for grant in grants)
            or (len(grants) == 2 and "refresh_token" not in grants)
            or data.get("scope", SCOPE) not in ("", SCOPE)
        ):
            raise OAuthError("invalid_client_metadata")
        secret = None if method == "none" else random_value("dsh_cs_")
        identifier = random_value("dsh_ci_")
        now = int(time.time())
        with self.db(write=True) as db:
            self.clean(db, now)
            if db.execute("SELECT COUNT(*) FROM clients").fetchone()[0] >= MAX_CLIENTS:
                db.execute("""
                    DELETE FROM clients WHERE id = (SELECT id FROM clients AS existing
                    WHERE NOT EXISTS (SELECT 1 FROM grants WHERE client = existing.id)
                    AND NOT EXISTS (SELECT 1 FROM pending WHERE client = existing.id)
                    AND NOT EXISTS (SELECT 1 FROM codes WHERE client = existing.id)
                    ORDER BY updated LIMIT 1)
                """)
                if db.execute("SELECT COUNT(*) FROM clients").fetchone()[0] >= MAX_CLIENTS:
                    raise OAuthError("temporarily_unavailable", 503)
            db.execute("INSERT INTO clients VALUES (?, ?, ?, ?, ?, ?)", (
                identifier, digest(secret) if secret else None, method, json.dumps(redirects),
                "refresh_token" in grants, now,
            ))
        result = {
            "client_id": identifier, "client_id_issued_at": now, "redirect_uris": redirects,
            "token_endpoint_auth_method": method, "grant_types": grants, "response_types": ["code"],
            "scope": SCOPE,
        }
        if secret:
            result.update(client_secret=secret, client_secret_expires_at=0)
        handler.respond(201, result)

    def request_consent(self, handler, target):
        if len(target.query) > MAX_BODY:
            raise OAuthError("invalid_request")
        data = form(target.query)
        self.check_resource(data)
        client = data.get("client_id", "")
        redirect = data.get("redirect_uri", "")
        state = data.get("state", "")
        code_challenge = data.get("code_challenge", "")
        if (
            not is_token(client, "dsh_ci_") or not allowed_redirect(redirect)
            or not 1 <= len(state) <= 2048 or not PKCE_CHALLENGE.fullmatch(code_challenge)
            or data.get("code_challenge_method") != "S256" or data.get("response_type") != "code"
            or data.get("scope", SCOPE) not in ("", SCOPE) or data.get("response_mode", "query") != "query"
            or any(key in data for key in ("request", "request_uri"))
        ):
            raise OAuthError("invalid_request")
        nonce = random_value("dsh_tx_")
        now = int(time.time())
        with self.db(write=True) as db:
            self.clean(db, now)
            row = db.execute("SELECT redirects FROM clients WHERE id = ?", (client,)).fetchone()
            if row is None or redirect not in json.loads(row["redirects"]):
                raise OAuthError("invalid_request")
            if db.execute("SELECT COUNT(*) FROM pending").fetchone()[0] >= MAX_PENDING:
                raise OAuthError("temporarily_unavailable", 503)
            if db.execute(
                "SELECT COUNT(*) FROM pending WHERE client = ?", (client,)
            ).fetchone()[0] >= MAX_PENDING_PER_CLIENT:
                raise OAuthError("temporarily_unavailable", 429)
            db.execute("INSERT INTO pending VALUES (?, ?, ?, ?, ?, ?)", (
                digest(nonce), client, redirect, state, code_challenge, now + TRANSACTION_TTL,
            ))
        consent_page(handler, nonce, redirect)

    def approve(self, handler, _):
        origins = handler.headers.get_all("Origin", [])
        if (origins and origins != [self.issuer]) or handler.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
            raise OAuthError("access_denied", 403)
        data = form(body(handler, "application/x-www-form-urlencoded"))
        nonce = data.get("transaction", "")
        owner = data.get("owner_code", "")
        if not is_token(nonce, "dsh_tx_") or not 1 <= len(owner) <= 128:
            raise OAuthError("access_denied", 403)
        now = int(time.time())
        # Deriving the code from the transaction permits a retry of the same
        # approval without storing its plaintext or issuing a second code.
        proof = hmac.digest(self.consent_key, nonce.encode("ascii"), "sha256")
        code = "dsh_ac_" + base64.urlsafe_b64encode(proof).decode("ascii").rstrip("=")
        pending_id, code_hash = digest(nonce), digest(code)
        verified = hmac.compare_digest(digest(owner), self.owner_code_hash)
        with self.db(write=True) as db:
            self.clean(db, now)
            row = db.execute("""
                SELECT pending.*, approved_consents.code_hash AS issued_hash, codes.hash AS live_code
                FROM pending LEFT JOIN approved_consents ON pending.id = approved_consents.pending_id
                LEFT JOIN codes ON approved_consents.code_hash = codes.hash
                WHERE pending.id = ?
            """, (pending_id,)).fetchone()
            if row is not None and not verified and row["issued_hash"] is None:
                db.execute("DELETE FROM pending WHERE id = ?", (pending_id,))
            if row is not None and verified and row["issued_hash"] is None:
                if db.execute("SELECT COUNT(*) FROM codes").fetchone()[0] >= MAX_CODES:
                    raise OAuthError("temporarily_unavailable", 503)
                db.execute("INSERT INTO codes VALUES (?, ?, ?, ?, ?)", (
                    code_hash, row["client"], row["redirect"], row["challenge"], now + CODE_TTL,
                ))
                db.execute("INSERT INTO approved_consents VALUES (?, ?)", (pending_id, code_hash))
        if row is None or not verified:
            raise OAuthError("access_denied", 403)
        if row["issued_hash"] is not None and row["live_code"] != code_hash:
            raise OAuthError("access_denied", 403)
        location = f'{row["redirect"]}?' + urlencode({"code": code, "state": row["state"]})
        LOG.info("OAuth consent accepted (%s)", "repeat" if row["issued_hash"] else "first")
        if browser_navigation(handler):
            continue_page(handler, location)
        else:
            handler.respond(303, headers={"Location": location, "Referrer-Policy": "no-referrer"})

    def client(self, db, handler, data):
        identifier, secret = data.get("client_id", ""), data.get("client_secret", "")
        method = "client_secret_post" if "client_secret" in data else "none"
        authorization = handler.headers.get_all("Authorization", [])
        error = OAuthError("invalid_client", 401, {"WWW-Authenticate": 'Basic realm="dsh-mcp-oauth"'})
        if authorization:
            if len(authorization) != 1 or "client_id" in data or "client_secret" in data:
                raise error
            scheme, _, encoded = authorization[0].partition(" ")
            if scheme.lower() != "basic" or not 1 <= len(encoded) <= 384:
                raise error
            try:
                identifier, _, secret = base64.b64decode(encoded, validate=True).decode("ascii").partition(":")
            except (ValueError, binascii.Error):
                raise error from None
            method = "client_secret_basic"
        if not is_token(identifier, "dsh_ci_") or (method != "none" and not is_token(secret, "dsh_cs_")):
            raise error
        row = db.execute("SELECT * FROM clients WHERE id = ?", (identifier,)).fetchone()
        if row is None or row["method"] != method:
            raise error
        if method != "none" and not hmac.compare_digest(row["secret_hash"], digest(secret)):
            raise error
        return row

    def token(self, handler, _):
        data = form(body(handler, "application/x-www-form-urlencoded"))
        self.check_resource(data)
        grant_type = data.get("grant_type")
        if grant_type not in {"authorization_code", "refresh_token"}:
            raise OAuthError("unsupported_grant_type")
        if data.get("scope", SCOPE) not in ("", SCOPE):
            raise OAuthError("invalid_scope")
        now = int(time.time())
        with self.db(write=True) as db:
            self.clean(db, now)
            client = self.client(db, handler, data)
            if grant_type == "authorization_code":
                grant, refresh = self.exchange_code(db, data, client, now)
            else:
                grant, refresh = self.exchange_refresh(db, data, client, now)
            if grant is not None:
                access = random_value("dsh_at_")
                db.execute("INSERT INTO access_tokens VALUES (?, ?, ?)", (digest(access), grant, now + ACCESS_TTL))
                db.execute("""
                    DELETE FROM access_tokens WHERE grant_id = ? AND hash NOT IN (
                        SELECT hash FROM access_tokens WHERE grant_id = ?
                        ORDER BY expires DESC, rowid DESC LIMIT ?
                    )
                """, (grant, grant, MAX_ACCESS_PER_GRANT))
                db.execute("UPDATE clients SET updated = ? WHERE id = ?", (now, client["id"]))
        if grant is None:
            raise OAuthError("invalid_grant")
        result = {"access_token": access, "token_type": "Bearer", "expires_in": ACCESS_TTL, "scope": SCOPE}
        if refresh is not None:
            result["refresh_token"] = refresh
        LOG.info("OAuth token issued (%s)", grant_type)
        handler.respond(200, result, {"Pragma": "no-cache"})

    def exchange_code(self, db, data, client, now):
        code = data.get("code", "")
        verifier = data.get("code_verifier", "")
        if not is_token(code, "dsh_ac_") or not PKCE_VERIFIER.fullmatch(verifier):
            raise OAuthError("invalid_grant")
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode().rstrip("=")
        code_hash = digest(code)
        row = db.execute("SELECT * FROM codes WHERE hash = ? AND client = ?", (code_hash, client["id"])).fetchone()
        if row is None or row["redirect"] != data.get("redirect_uri") or not hmac.compare_digest(row["challenge"], challenge):
            raise OAuthError("invalid_grant")
        if db.execute("SELECT COUNT(*) FROM grants").fetchone()[0] >= MAX_GRANTS:
            raise OAuthError("temporarily_unavailable", 503)
        db.execute("DELETE FROM codes WHERE hash = ?", (code_hash,))
        db.execute("DELETE FROM pending WHERE id IN (SELECT pending_id FROM approved_consents WHERE code_hash = ?)", (code_hash,))
        grant = random_value("dsh_g_")
        refresh = random_value("dsh_rt_") if client["allow_refresh"] else None
        db.execute("INSERT INTO grants VALUES (?, ?, ?, ?)", (
            grant, client["id"], digest(refresh) if refresh else None, now + (REFRESH_TTL if refresh else ACCESS_TTL),
        ))
        return grant, refresh

    def exchange_refresh(self, db, data, client, now):
        refresh = data.get("refresh_token", "")
        if not is_token(refresh, "dsh_rt_"):
            raise OAuthError("invalid_grant")
        refresh_hash = digest(refresh)
        row = db.execute("""
            SELECT id FROM grants WHERE refresh_hash = ? AND client = ?
        """, (refresh_hash, client["id"])).fetchone()
        if row is None:
            previous = db.execute("""
                SELECT grants.id FROM retired_refresh_tokens AS retired
                JOIN grants ON retired.grant_id = grants.id
                WHERE retired.hash = ? AND grants.client = ?
            """, (refresh_hash, client["id"])).fetchone()
            if previous is not None:
                db.execute("DELETE FROM grants WHERE id = ?", (previous["id"],))
            return None, None
        # Gemini persistent linking reuses the same refresh token. This is limited
        # to confidential clients that prove possession of their client secret.
        if client["method"] == "none":
            count = db.execute(
                "SELECT COUNT(*) FROM retired_refresh_tokens WHERE grant_id = ?", (row["id"],)
            ).fetchone()[0]
            if count >= MAX_PUBLIC_ROTATIONS:
                db.execute("DELETE FROM grants WHERE id = ?", (row["id"],))
                return None, None
            db.execute("INSERT INTO retired_refresh_tokens VALUES (?, ?)", (refresh_hash, row["id"]))
            refresh = random_value("dsh_rt_")
        db.execute("UPDATE grants SET refresh_hash = ?, expires = ? WHERE id = ?", (
            digest(refresh), now + REFRESH_TTL, row["id"],
        ))
        return row["id"], refresh

    def revoke(self, handler, _):
        data = form(body(handler, "application/x-www-form-urlencoded"))
        token = data.get("token", "")
        if not 1 <= len(token) <= 256:
            raise OAuthError("invalid_request")
        with self.db(write=True) as db:
            client = self.client(db, handler, data)
            db.execute("""
                DELETE FROM grants WHERE client = ? AND (refresh_hash = ? OR id IN (
                    SELECT grant_id FROM access_tokens WHERE hash = ?
                ))
            """, (client["id"], digest(token), digest(token)))
        handler.respond(200)
