"""Stateless MCP Streamable HTTP gateway for one Windows DSH executor."""

import argparse
import base64
import hmac
import json
import logging
import re
import secrets
import socket
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from oauth import OAuthService


LOG = logging.getLogger("dsh-gateway")
SUPPORTED_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9._~+/-]{32,256}={0,2}")
JOB_ID_PATTERN = re.compile(r"[a-f0-9]{32}")
MCP_TIMEOUT_SECONDS = 1800
MAX_CALL_TIMEOUT_SECONDS = 86_400
# The executor aborts its long-poll fetch after 27 s, so this must stay below it.
# At 30 s every idle cycle ended in a client-side timeout, a reconnect and an
# "HTTP request handler failed" warning in the gateway log.
POLL_TIMEOUT_SECONDS = 25
MAX_PENDING = 256
MAX_HTTP_REQUESTS = 64
MAX_MCP_BYTES = 8_388_608
MAX_COMPLETE_BYTES = 67_108_864
MCP_METHODS = {"initialize", "notifications/initialized", "ping", "tools/list", "tools/call"}
IMAGE_MIME_TYPES = {"image/png", "image/jpeg", "image/webp"}
PREVIEW_PATH = re.compile(r"/image-preview/([A-Za-z0-9_-]{32})")
PREVIEW_TTL_SECONDS = 600
MAX_IMAGE_PREVIEWS = 24

START_INSTRUCTIONS = (
    "At the start of each workspace task, call get_prompt with empty arguments. "
    "It retrieves the current workspace instructions directly from Windows. "
    "File tools accept either a workspace-relative path or an absolute Windows path; the whole machine is in scope. "
    "Use dsh_write to create or replace a file. "
    "For targeted edits, first call dsh_read and supply its sha256 as expected_sha256 to dsh_edit. "
    "Use dsh_read_image for local images. Mode metadata returns JPEG dimensions and checksum. "
    "Mode base64_chunks returns JSON text with jpeg_base64_parts to join and decode. "
    "Use dsh_pwsh to run PowerShell on Windows and the dsh_job tools for long-running commands."
)


def string(description, maximum=1024, minimum=1):
    return {
        "type": "string",
        "description": description,
        "minLength": minimum,
        "maxLength": maximum,
    }


def tool(name, description, properties, required=(), read_only=True):
    return {
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": list(required),
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": not read_only,
            "openWorldHint": False,
        },
    }


SEARCH_PATH = string("Search path. Relative paths resolve against the workspace root; absolute Windows paths reach the whole machine. Defaults to the workspace root.")
FILE_PATH = string("Path to a UTF-8 text file. Relative paths resolve against the workspace root; absolute Windows paths reach the whole machine.")
JOB_ID = string("Job ID returned by dsh_pwsh.", 128)
MUTATING_TOOLS = {"dsh_edit", "dsh_write", "dsh_pwsh", "dsh_job_kill"}
TOOLS = {
    item["name"]: item
    for item in (
        tool(
            "get_prompt",
            "Call at the start of a workspace task. Fetch current workspace rules and MCP usage directly from Windows.",
            {},
        ),
        tool(
            "dsh_glob",
            "Find files whose paths match a glob. Returns one page of paths; the footer reports the offset for the next page.",
            {
                "pattern": string("Glob pattern, for example **/*.md."),
                "path": SEARCH_PATH,
                "offset": {"type": "integer", "minimum": 0, "maximum": 1_048_576,
                           "description": "Number of paths to skip. Defaults to 0."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 20000,
                          "description": "Paths to return in this call. Defaults to 100."},
            },
            ("pattern",),
        ),
        tool(
            "dsh_grep",
            "Find lines that match a ripgrep regular expression in the Windows workspace.",
            {
                "pattern": string("Ripgrep regular expression."),
                "path": SEARCH_PATH,
                "include": string("Optional file glob filter."),
                "offset": {"type": "integer", "minimum": 0, "maximum": 1_048_576,
                           "description": "Number of matches to skip. Defaults to 0."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 20000,
                          "description": "Matches to return in this call. Defaults to 100."},
            },
            ("pattern",),
        ),
        tool(
            "dsh_read",
            "Read lines from a UTF-8 text file and return its SHA-256 version for guarded edits.",
            {
                "file_path": FILE_PATH,
                "offset": {"type": "integer", "minimum": 1, "maximum": 1_048_576},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200000,
                          "description": "Lines to return. Defaults to 2000; the result reports the offset for the next page."},
            },
            ("file_path",),
        ),
        tool(
            "dsh_read_image",
            "Read a local PNG, JPEG, WebP, or GIF. For code execution in text-only hosts, use mode=base64_chunks and join jpeg_base64_parts before decoding. "
            "Mode metadata returns JPEG dimensions and checksum without image data.",
            {
                "file_path": string("Path to the image. Relative paths resolve against the workspace root; absolute Windows paths reach the whole machine."),
                "mode": {**string("auto returns the usual image result. base64 returns the JPEG Base64 string. "
                                  "base64_json returns JSON text with jpeg_base64. base64_chunks returns JSON text with jpeg_base64_parts. "
                                  "metadata returns only JPEG dimensions, encoded length, and SHA-256.", 13),
                         "enum": ["auto", "base64", "base64_json", "base64_chunks", "metadata"]},
                "max_edge": {"type": "integer", "minimum": 1, "maximum": 4096,
                             "description": "Maximum width or height in pixels. Defaults to 1800 in auto mode and 768 for JPEG text modes."},
                "max_chars": {"type": "integer", "minimum": 512, "maximum": 2_000_000,
                              "description": "Base64 data budget for JPEG text modes. Defaults to 24000 characters."},
            },
            ("file_path",),
        ),
        tool(
            "dsh_edit",
            "Replace text in an existing UTF-8 text file after checking its SHA-256 version.",
            {
                "file_path": FILE_PATH,
                "old_string": string("Exact text to replace. It must be unique in the file unless replace_all is true.", 4_194_304),
                "new_string": string("Replacement text. An empty string removes the matched text.", 4_194_304, 0),
                "expected_sha256": {
                    **string("SHA-256 version returned by dsh_read.", 64, 64),
                    "pattern": "^[A-Fa-f0-9]{64}$",
                },
                "replace_all": {"type": "boolean",
                                "description": "Replace every occurrence instead of exactly one."},
            },
            ("file_path", "old_string", "new_string", "expected_sha256"),
            read_only=False,
        ),
        tool(
            "dsh_write",
            "Create a UTF-8 text file or replace its entire contents. Creates missing parent directories.",
            {"file_path": FILE_PATH, "content": string("Complete text to write, including any final newline.", MAX_MCP_BYTES, 0)},
            ("file_path", "content"),
            read_only=False,
        ),
        tool(
            "dsh_pwsh",
            "Run a PowerShell command on the local Windows computer. Use workdir to choose the command's directory. "
            "For long commands, set run_in_background and use the returned job ID.",
            {
                "description": string("Short description of what the command does."),
                "command": string("PowerShell command or script to execute.", MAX_MCP_BYTES),
                "workdir": string("Any Windows directory, absolute or relative to the workspace. Defaults to the workspace root."),
                "timeoutMs": {"type": "integer", "minimum": 1, "maximum": MAX_CALL_TIMEOUT_SECONDS * 1000,
                              "description": "Foreground wait in milliseconds. Longer execution continues as a background job."},
                "run_in_background": {"type": "boolean", "description": "Start a background job and return its ID."},
            },
            ("command",),
            read_only=False,
        ),
        tool("dsh_job_list", "List running and finished DSH background jobs with their IDs and states.", {}),
        tool(
            "dsh_job_output",
            "Read new output and the current state of a DSH background job.",
            {
                "job_id": JOB_ID,
                "wait": {"type": "boolean", "description": "Wait for completion or the requested timeout."},
                "timeout_ms": {"type": "integer", "minimum": 1, "maximum": MAX_CALL_TIMEOUT_SECONDS * 1000,
                               "description": "Maximum wait in milliseconds when wait is true."},
            },
            ("job_id",),
        ),
        tool(
            "dsh_job_kill",
            "Stop a DSH background job by its ID.",
            {"job_id": JOB_ID, "reason": string("Optional reason for stopping the job.")},
            ("job_id",),
            read_only=False,
        ),
    )
}


def valid_arguments(name, arguments):
    schema = TOOLS[name]["inputSchema"]
    properties = schema["properties"]
    if not isinstance(arguments, dict) or not set(schema["required"]) <= arguments.keys():
        return False
    if not arguments.keys() <= properties.keys():
        return False
    for key, value in arguments.items():
        field = properties[key]
        if field["type"] == "integer":
            if type(value) is not int or not field["minimum"] <= value <= field["maximum"]:
                return False
        elif field["type"] == "boolean":
            if type(value) is not bool:
                return False
        elif not isinstance(value, str) or not field["minLength"] <= len(value) <= field["maxLength"]:
            return False
        elif "pattern" in field and re.fullmatch(field["pattern"], value) is None:
            return False
        elif "enum" in field and value not in field["enum"]:
            return False
    return True


def tool_error(message):
    return {"content": [{"type": "text", "text": message}], "isError": True}


@dataclass
class Job:
    id: str
    name: str
    arguments: dict
    deadline: float
    leased: bool = False
    result: dict | None = None
    orphan: bool = False


SECRET_ARG = re.compile(r"(secret|token|password|passwd|key|credential|authorization|code)", re.I)


def summarize_arguments(arguments):
    """Describe a tool call without copying file contents or credentials into the log."""
    summary = {}
    for key, value in arguments.items():
        if SECRET_ARG.search(str(key)):
            summary[key] = "<redacted>"
        elif isinstance(value, str):
            summary[key] = value if len(value) <= 160 else value[:160] + "...(%d chars)" % len(value)
        elif isinstance(value, (int, float, bool)) or value is None:
            summary[key] = value
        elif isinstance(value, list):
            summary[key] = "[%d items]" % len(value)
        elif isinstance(value, dict):
            summary[key] = "{%d keys}" % len(value)
        else:
            summary[key] = str(value)[:40]
    return summary


class AuditLog:
    """Append-only record of every tool call, kept beside the gateway settings."""

    def __init__(self, path, max_bytes=64 * 1024 * 1024):
        self.path = Path(path) if path else None
        self.max_bytes = max_bytes
        self.lock = threading.Lock()

    def write(self, record):
        if self.path is None:
            return
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        with self.lock:
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                if self.path.exists() and self.path.stat().st_size >= self.max_bytes:
                    rotated = self.path.with_name(self.path.name + ".1")
                    try:
                        if rotated.exists():
                            rotated.unlink()
                        self.path.rename(rotated)
                    except OSError:
                        LOG.warning("Could not rotate the audit log", exc_info=True)
                with open(self.path, "a", encoding="utf-8") as handle:
                    handle.write(line)
            except OSError:
                LOG.exception("Could not append an audit record")


class FailureLimiter:
    """Optional per-window cap on failed authentication attempts.

    Off by default (`authFailureLimit` 0 or less). Every request arrives from
    127.0.0.1 because Tailscale Funnel proxies to the local port, so the counter is
    necessarily global: one noisy client can throttle everyone. Since the MCP token
    is 43 random characters, brute force is already hopeless, and the only thing this
    could reliably break is the operator's own access. Enable it deliberately with
    `authFailureLimit` in the gateway settings.
    """

    def __init__(self, limit=0, window=300.0, cooldown=60.0):
        self.limit = int(limit)
        self.window = float(window)
        self.cooldown = float(cooldown)
        self.lock = threading.Lock()
        self.failures = {}

    def blocked_for(self, key):
        if self.limit <= 0:
            return 0.0
        with self.lock:
            _, until, _ = self.failures.get(key, (0, 0.0, 0.0))
        remaining = until - time.monotonic()
        return remaining if remaining > 0 else 0.0

    def record_failure(self, key):
        if self.limit <= 0:
            return
        now = time.monotonic()
        with self.lock:
            hits, _, last = self.failures.get(key, (0, 0.0, 0.0))
            if now - last > self.window:
                hits = 0
            hits += 1
            until = now + self.cooldown if hits >= self.limit else 0.0
            self.failures[key] = (hits, until, now)

    def record_success(self, key):
        with self.lock:
            self.failures.pop(key, None)


class JobStore:
    """Persists queued jobs so a gateway restart does not silently drop work."""

    def __init__(self, path):
        self.path = str(path)
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(self.path, check_same_thread=False)
        self.conn.execute(
            """CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                arguments TEXT NOT NULL,
                created REAL NOT NULL,
                expires REAL NOT NULL,
                leased INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending',
                result TEXT,
                finished REAL
            )"""
        )
        self.conn.execute("CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status)")
        self.conn.commit()
        self.purge()
        self.abandon_leased()

    def abandon_leased(self):
        """A fresh store means a fresh gateway, so nothing can still be in flight.

        Anything left in 'leased' was handed to an executor that can no longer report
        back through this process. Marking it now keeps the audit trail honest and
        stops a row from sitting in 'leased' for days.
        """
        with self.lock:
            cursor = self.conn.execute(
                "UPDATE jobs SET status='abandoned', finished=? WHERE status='leased'",
                (time.time(),),
            )
            self.conn.commit()
            return cursor.rowcount

    def add(self, job, call_timeout):
        now = time.time()
        with self.lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO jobs(id,name,arguments,created,expires,leased,status) VALUES(?,?,?,?,?,0,'pending')",
                (job.id, job.name, json.dumps(job.arguments, separators=(",", ":")), now, now + call_timeout),
            )
            self.conn.commit()

    def lease(self, job_id):
        with self.lock:
            self.conn.execute("UPDATE jobs SET leased=1, status='leased' WHERE id=?", (job_id,))
            self.conn.commit()

    @staticmethod
    def _result_payload(result):
        if result is None:
            return None
        text = json.dumps(result, separators=(",", ":"))
        if len(text) > 1_048_576:
            text = json.dumps({"truncated": True, "bytes": len(text)}, separators=(",", ":"))
        return text

    def finish(self, job_id, result, status):
        payload = self._result_payload(result)
        with self.lock:
            self.conn.execute(
                "UPDATE jobs SET result=?, status=?, finished=? WHERE id=?",
                (payload, status, time.time(), job_id),
            )
            self.conn.commit()

    def finish_late(self, job_id, result):
        """Record a result that arrived after the caller already timed out.

        The executor did the work either way; keeping it makes the outcome
        auditable instead of leaving a NULL result behind.
        """
        payload = self._result_payload(result)
        with self.lock:
            cursor = self.conn.execute(
                "UPDATE jobs SET result=?, status='done_late', finished=? "
                "WHERE id=? AND status IN ('timeout','abandoned')",
                (payload, time.time(), job_id),
            )
            self.conn.commit()
            return cursor.rowcount

    def unfinished(self):
        with self.lock:
            rows = self.conn.execute(
                "SELECT id, name, arguments, leased FROM jobs "
                "WHERE status IN ('pending','leased') AND created > ? ORDER BY created",
                (time.time() - 86_400,),
            ).fetchall()
        return [
            {"id": row[0], "name": row[1], "arguments": row[2], "leased": bool(row[3])}
            for row in rows
        ]

    def purge(self, days=7, keep=500):
        cutoff = time.time() - days * 86_400
        finished = "('done','timeout','abandoned','done_late')"
        with self.lock:
            self.conn.execute(
                "DELETE FROM jobs WHERE status IN " + finished + " AND finished < ?",
                (cutoff,),
            )
            # Only finished rows count against the row cap, and "recent" means finished
            # recently: a done_late row was created early but resolved just now.
            self.conn.execute(
                "DELETE FROM jobs WHERE status IN " + finished
                + " AND id NOT IN (SELECT id FROM jobs WHERE status IN " + finished
                + " ORDER BY COALESCE(finished, created) DESC LIMIT ?)",
                (keep,),
            )
            # A job stuck in pending/leased past the retention window can never run.
            self.conn.execute(
                "DELETE FROM jobs WHERE status IN ('pending','leased') AND created < ?",
                (cutoff,),
            )
            self.conn.commit()


class JobQueue:
    def __init__(self, call_timeout=MCP_TIMEOUT_SECONDS, poll_timeout=POLL_TIMEOUT_SECONDS, db_path=None):
        self.call_timeout = call_timeout
        self.poll_timeout = poll_timeout
        self.condition = threading.Condition()
        self.pending = {}
        self.last_poll = None
        self.store = JobStore(db_path) if db_path else None
        if self.store is not None:
            self._restore()

    def _restore(self):
        try:
            rows = self.store.unfinished()
        except (sqlite3.Error, OSError):
            LOG.exception("Could not restore persisted jobs")
            return
        now = time.monotonic()
        restored = 0
        abandoned = 0
        for row in rows:
            try:
                arguments = json.loads(row["arguments"])
            except ValueError:
                continue
            if not isinstance(arguments, dict):
                continue
            if row.get("leased"):
                # The executor may already have run this job before the restart.
                # Re-dispatching it would duplicate mutating side effects (a file written
                # twice, a command executed twice), so record it as abandoned instead.
                self._persist(self.store.finish, row["id"], None, "abandoned")
                LOG.warning("abandoned leased job %s after restart", row["id"])
                abandoned += 1
                continue
            job = Job(row["id"], row["name"], arguments, now + self.call_timeout, orphan=True)
            self.pending[job.id] = job
            restored += 1
        if restored or abandoned:
            LOG.info("restored %d unfinished jobs and abandoned %d leased jobs from %s",
                     restored, abandoned, self.store.path)

    def _persist(self, write, *args):
        if self.store is None:
            return None
        try:
            return write(*args)
        except (sqlite3.Error, OSError):
            LOG.exception("Could not persist job state")
            return None

    def execute(self, name, arguments):
        started = time.monotonic()
        with self.condition:
            active_job = any(job.leased and job.deadline > started for job in self.pending.values())
            executor_fresh = self.last_poll is not None and started - self.last_poll <= self.poll_timeout + 5
            if not executor_fresh and not active_job:
                return tool_error("Windows executor is offline. Try again once it has reconnected.")
            if len(self.pending) >= MAX_PENDING:
                return tool_error("Windows executor queue is full. Try again later.")

            job = Job(uuid.uuid4().hex, name, arguments, started + self.call_timeout)
            self.pending[job.id] = job
            self._persist(self.store.add, job, self.call_timeout)
            self.condition.notify_all()
            try:
                while job.result is None:
                    remaining = job.deadline - time.monotonic()
                    if remaining <= 0:
                        LOG.info("%s %s timeout", job.id, job.name)
                        self._persist(self.store.finish, job.id, None, "timeout")
                        if job.leased and name in MUTATING_TOOLS:
                            return tool_error("The Windows operation timed out after delivery. Check its result before retrying.")
                        return tool_error("Windows executor call timed out.")
                    self.condition.wait(remaining)
                LOG.info("%s %s %s", job.id, job.name, "error" if job.result.get("isError") else "ok")
                return job.result
            finally:
                self.pending.pop(job.id, None)

    def poll(self):
        deadline = time.monotonic() + self.poll_timeout
        with self.condition:
            self.last_poll = time.monotonic()
            now = time.monotonic()
            for stale in [job for job in self.pending.values() if job.orphan and job.deadline <= now]:
                self.pending.pop(stale.id, None)
                self._persist(self.store.finish, stale.id, None, "timeout")
            while True:
                now = time.monotonic()
                for job in self.pending.values():
                    if not job.leased and job.deadline > now:
                        job.leased = True
                        self._persist(self.store.lease, job.id)
                        # The executor uses the gateway's remaining budget for this lease.
                        return {
                            "id": job.id,
                            "name": job.name,
                            "arguments": job.arguments,
                            "remaining_ms": max(1, int((job.deadline - now) * 1000)),
                        }
                if now >= deadline:
                    return None
                self.condition.wait(deadline - now)

    def snapshot(self):
        """What the gateway can honestly report about the executor right now.

        A long tool call keeps the worker busy instead of polling, so a stale
        `last_poll` alone does not mean the executor is gone: any job currently
        leased and inside its deadline proves it is still working.
        """
        now = time.monotonic()
        with self.condition:
            last = self.last_poll
            queued = sum(1 for job in self.pending.values()
                         if not job.leased and job.deadline > now)
            running = sum(1 for job in self.pending.values()
                          if job.leased and job.deadline > now)
        idle = None if last is None else round(now - last, 1)
        online = running > 0 or (idle is not None and idle <= self.poll_timeout + 5)
        return {
            "worker": "online" if online else "offline",
            "last_poll_seconds": idle,
            "queued": queued,
            "running": running,
        }

    def complete(self, job_id, result):
        late = False
        with self.condition:
            job = self.pending.get(job_id)
            if job is not None and job.leased and job.result is None and job.deadline > time.monotonic():
                job.result = result
                self._persist(self.store.finish, job.id, result, "done")
                if job.orphan:
                    self.pending.pop(job.id, None)
                self.condition.notify_all()
            else:
                late = True
        if late and self.store is not None:
            # The caller already got a timeout, but the executor still did the work.
            # Keep the result so the outcome stays auditable instead of being dropped.
            stored = self._persist(self.store.finish_late, job_id, result)
            if stored:
                LOG.info("%s stored late result after timeout", job_id)
            elif stored == 0:
                LOG.warning("%s result arrived for an unknown or already resolved job", job_id)
            # stored is None only when the write itself failed; _persist logged it already.


def validate_result(result):
    if not isinstance(result, dict):
        return False
    if not {"content", "structuredContent", "isError", "_meta"} >= result.keys():
        return False
    content = result.get("content")
    if not isinstance(content, list) or not 1 <= len(content) <= 64:
        return False
    if "isError" in result and type(result["isError"]) is not bool:
        return False
    if "structuredContent" in result and not isinstance(result["structuredContent"], dict):
        return False
    if "_meta" in result and not isinstance(result["_meta"], dict):
        return False
    for item in content:
        if not isinstance(item, dict):
            return False
        if item.get("type") == "text" and isinstance(item.get("text"), str):
            continue
        mime_type = item.get("mimeType")
        if (item.get("type") != "image" or not isinstance(mime_type, str)
                or mime_type not in IMAGE_MIME_TYPES or not isinstance(item.get("data"), str)):
            return False
        try:
            if not base64.b64decode(item["data"], validate=True):
                return False
        except ValueError:
            return False
    return True


@dataclass(frozen=True)
class ImagePreview:
    data: bytes
    mime_type: str
    expires: float


class ImagePreviews:
    def __init__(self):
        self.items = {}
        self.lock = threading.Lock()

    def add(self, data, mime_type):
        now = time.monotonic()
        token = secrets.token_urlsafe(24)
        with self.lock:
            while self.items:
                oldest = next(iter(self.items))
                if self.items[oldest].expires > now and len(self.items) < MAX_IMAGE_PREVIEWS:
                    break
                del self.items[oldest]
            self.items[token] = ImagePreview(data, mime_type, now + PREVIEW_TTL_SECONDS)
        return token

    def get(self, token):
        with self.lock:
            image = self.items.get(token)
            if image is not None and image.expires <= time.monotonic():
                del self.items[token]
                return None
            return image


class Gateway(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, address, settings):
        self.settings = settings
        self.oauth = OAuthService(settings["oauth"]) if "oauth" in settings else None
        self.image_previews = ImagePreviews()
        self.audit = AuditLog(settings.get("auditPath"))
        self.failures = FailureLimiter(
            settings.get("authFailureLimit", 0),
            settings.get("authFailureWindowSeconds", 300),
            settings.get("authFailureCooldownSeconds", 60),
        )
        self.jobs = JobQueue(
            settings.get("callTimeoutSeconds", MCP_TIMEOUT_SECONDS),
            settings.get("pollTimeoutSeconds", POLL_TIMEOUT_SECONDS),
            settings.get("jobsDbPath"),
        )
        self.request_slots = threading.BoundedSemaphore(MAX_HTTP_REQUESTS)
        super().__init__(address, Handler)

    def process_request(self, request, address):
        if not self.request_slots.acquire(blocking=False):
            try:
                request.settimeout(1)
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.request_slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.request_slots.release()

    def handle_error(self, request, address):
        LOG.warning("HTTP request handler failed")


def reject_constant(_):
    raise ValueError("non-JSON numeric constant")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "DSHMCP/1"
    sys_version = ""
    mcp_auth = "unchecked"
    mcp_method = "unparsed"
    mcp_error = "-"

    def setup(self):
        self.request.settimeout(15)
        super().setup()

    def log_message(self, *_):
        pass

    def is_google_request(self):
        return self.headers.get("User-Agent", "").lower().partition("/")[0] == "google"

    def respond(self, status, value=None, headers=None):
        data = b"" if value is None else json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        if self.path == "/mcp":
            google = self.is_google_request()
            if google or self.mcp_auth == "oauth":
                LOG.info("MCP %s %s %s %s %d %s", "google" if google else "other", self.command,
                         self.mcp_method, self.mcp_auth, status, self.mcp_error)
        self.respond_bytes(status, data, "application/json" if data else None, headers)

    def respond_bytes(self, status, data, content_type, headers=None):
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if content_type is not None:
                self.send_header("Content-Type", content_type)
            for key, val in (headers or {}).items():
                self.send_header(key, val)
            self.end_headers()
            if data and self.command != "HEAD":
                self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            pass

    def authorize(self, token_key):
        oauth = self.server.oauth if token_key == "mcpToken" else None
        limiter = self.server.failures
        remote = self.client_address[0]
        headers = self.headers.get_all("Authorization", [])
        if len(headers) == 1:
            scheme, _, value = headers[0].partition(" ")
            if scheme.lower() == "bearer" and TOKEN_PATTERN.fullmatch(value):
                if hmac.compare_digest(value, self.server.settings[token_key]):
                    self.mcp_auth = "fixed"
                    limiter.record_success(remote)
                    return True
                if oauth is not None and oauth.accepts(value):
                    self.mcp_auth = "oauth"
                    limiter.record_success(remote)
                    return True
        # A valid credential always wins: the throttle only ever applies to attempts
        # that already failed, so a burst of junk requests cannot lock the operator
        # out of their own bridge.
        self.mcp_auth = "rejected"
        limiter.record_failure(remote)
        throttled = limiter.blocked_for(remote)
        challenge = oauth.challenge if oauth is not None else 'Bearer realm="dsh-mcp"'
        if throttled:
            self.respond(429, {"error": "Too many failed attempts"},
                         {"WWW-Authenticate": challenge,
                          "Retry-After": str(int(throttled) + 1)})
            return False
        self.respond(401, {"error": "Unauthorized"}, {"WWW-Authenticate": challenge})
        return False

    def handle_oauth(self):
        oauth = self.server.oauth
        if oauth is None or not self.path.startswith(("/.well-known/", "/oauth/")):
            return False
        try:
            target = urlsplit(self.path)
        except ValueError:
            self.respond(400, {"error": "Invalid request target"})
            return True
        return oauth.handle(self, self.command, target)

    def allow_origin(self):
        origins = self.headers.get_all("Origin", [])
        if not origins or (
            len(origins) == 1 and origins[0] in self.server.settings.get("allowedOrigins", [])
        ):
            return True
        self.respond(403, {"error": "Origin not allowed"})
        return False

    def read_chunked(self, maximum):
        chunks = []
        total = 0
        while True:
            line = self.rfile.readline(1024)
            if not line:
                raise ValueError("incomplete chunk header")
            size_text = line.split(b";", 1)[0].strip()
            try:
                size = int(size_text, 16)
            except ValueError:
                raise ValueError("invalid chunk size")
            if size == 0:
                while True:
                    trailer = self.rfile.readline(1024)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            total += size
            if total > maximum:
                raise ValueError("body too large")
            chunk = self.rfile.read(size)
            if len(chunk) != size:
                raise ValueError("incomplete chunk")
            chunks.append(chunk)
            self.rfile.read(2)
        return b"".join(chunks)

    def body(self, maximum):
        transfer = self.headers.get("Transfer-Encoding")
        if transfer is not None and transfer.strip().lower() != "chunked":
            self.respond(400, {"error": "Unsupported transfer encoding"})
            return None
        if transfer is None:
            lengths = self.headers.get_all("Content-Length", [])
            if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,9}", lengths[0]):
                self.respond(400, {"error": "Content-Length is required"})
                return None
            length = int(lengths[0])
            if length > maximum:
                self.respond(413, {"error": "Request body too large"})
                return None
            try:
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError("incomplete body")
            except (ValueError, OSError):
                self.respond(400, {"error": "Invalid body"})
                return None
        else:
            try:
                raw = self.read_chunked(maximum)
            except (ValueError, OSError):
                self.respond(400, {"error": "Invalid chunked body"})
                return None
        if self.headers.get_content_type() != "application/json":
            self.respond(415, {"error": "Expected application/json"})
            return None
        try:
            return (json.loads(raw.decode("utf-8"), parse_constant=reject_constant),)
        except (ValueError, RecursionError):
            self.respond(400, {"error": "Invalid JSON body"})
            return None

    def do_GET(self):
        if self.serve_image_preview():
            return
        if self.handle_oauth():
            return
        if self.path == "/healthz":
            # Unauthenticated on purpose: an external watchdog has no credential.
            # It answers about the executor, not just about this process, so a
            # gateway that is up but cannot run anything reports degraded.
            snapshot = self.server.jobs.snapshot()
            healthy = snapshot["worker"] == "online"
            self.respond(200, {"status": "ok" if healthy else "degraded", **snapshot})
        elif self.path == "/mcp":
            if self.allow_origin() and self.authorize("mcpToken"):
                self.respond(405, headers={"Allow": "POST"})
        else:
            self.respond(404, {"error": "Not found"})

    def do_HEAD(self):
        if not self.serve_image_preview():
            self.respond(404, {"error": "Not found"})

    def serve_image_preview(self):
        match = PREVIEW_PATH.fullmatch(self.path)
        if match is None:
            return False
        preview = self.server.image_previews.get(match.group(1))
        if preview is None:
            self.respond(404, {"error": "Image preview missing or expired"})
        else:
            self.respond_bytes(200, preview.data, preview.mime_type, {
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
                "X-Robots-Tag": "noindex, nofollow, noarchive",
            })
        return True

    def do_DELETE(self):
        if self.path == "/mcp" and self.allow_origin() and self.authorize("mcpToken"):
            self.respond(405, headers={"Allow": "POST"})
        elif self.path != "/mcp":
            self.respond(404, {"error": "Not found"})

    def do_POST(self):
        if self.handle_oauth():
            return
        if self.path == "/mcp":
            if self.allow_origin() and self.authorize("mcpToken"):
                self.handle_mcp()
        elif self.path in {"/bridge/v1/poll", "/bridge/v1/complete"}:
            if self.authorize("bridgeToken"):
                self.handle_bridge()
        else:
            self.respond(404, {"error": "Not found"})

    def rpc_result(self, request_id, result):
        self.respond(200, {"jsonrpc": "2.0", "id": request_id, "result": result})

    def rpc_error(self, request_id, code, message):
        self.mcp_error = code
        self.respond(200, {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})

    def google_image_result(self, result):
        if result.get("isError"):
            return result
        image = next((item for item in result["content"] if item.get("type") == "image"), None)
        if image is None:
            return result
        metadata = result.get("structuredContent", {})
        lines = [f"Image: {metadata.get('path', 'workspace image')}"]
        if isinstance(metadata.get("width"), int) and isinstance(metadata.get("height"), int):
            lines.append(f"Size: {metadata['width']} × {metadata['height']} pixels ({image['mimeType']})")
        if self.server.oauth is not None:
            token = self.server.image_previews.add(base64.b64decode(image["data"]), image["mimeType"])
            url = f"{self.server.oauth.issuer}/image-preview/{token}"
            lines.append(f"Image preview URL (available for up to 10 minutes): {url}")
        if isinstance(metadata.get("pixelPreview"), str):
            lines.extend(["", metadata["pixelPreview"]])
        return {"content": [{"type": "text", "text": "\n".join(lines)}], "isError": False}

    def trace_google_image(self, arguments, result):
        blocks = result["content"]
        first = blocks[0]
        output = first.get("text", first.get("data", ""))
        LOG.info("MCP image google auth=%s mode=%s max_edge=%s max_chars=%s blocks=%d first=%s chars=%d error=%s",
                 self.mcp_auth, arguments.get("mode", "auto"), arguments.get("max_edge", "default"),
                 arguments.get("max_chars", "default"), len(blocks), first["type"], len(output), result.get("isError", False))

    def handle_mcp(self):
        version = self.headers.get("MCP-Protocol-Version")
        if version is not None and version not in SUPPORTED_VERSIONS:
            self.mcp_error = "protocol_version"
            self.respond(400, {"error": "Unsupported MCP protocol version"})
            return
        body = self.body(MAX_MCP_BYTES)
        if body is None:
            return
        (message,) = body
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
            self.rpc_error(None, -32600, "Invalid Request")
            return
        method = message["method"]
        self.mcp_method = method if method in MCP_METHODS else "other"
        if "id" not in message:
            self.respond(202)
            return
        request_id = message["id"]
        params = message.get("params", {})
        if type(request_id) not in {int, str}:
            self.rpc_error(None, -32600, "Invalid request ID")
        elif not isinstance(params, dict):
            self.rpc_error(request_id, -32602, "Invalid params")
        elif method == "initialize":
            wanted = params.get("protocolVersion")
            if not isinstance(wanted, str):
                self.rpc_error(request_id, -32602, "protocolVersion must be a string")
                return
            self.rpc_result(request_id, {
                "protocolVersion": wanted if wanted in SUPPORTED_VERSIONS else SUPPORTED_VERSIONS[0],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "dsh-mcp-bridge", "version": "1.5.0"},
                "instructions": START_INSTRUCTIONS,
            })
        elif method == "ping":
            self.rpc_result(request_id, {})
        elif method == "tools/list":
            self.rpc_result(request_id, {"tools": list(TOOLS.values())})
        elif method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments", {})
            if not isinstance(name, str) or name not in TOOLS:
                self.rpc_error(request_id, -32602, "Unknown tool")
            elif not valid_arguments(name, arguments):
                self.rpc_error(request_id, -32602, "Arguments do not match the tool schema")
            else:
                started = time.monotonic()
                result = self.server.jobs.execute(name, arguments)
                if name == "dsh_read_image" and self.is_google_request():
                    result = self.google_image_result(result)
                    self.trace_google_image(arguments, result)
                self.rpc_result(request_id, result)
                self.record_audit(name, arguments, result, started)
        else:
            self.rpc_error(request_id, -32601, "Method not found")

    def record_audit(self, name, arguments, result, started):
        audit = getattr(self.server, "audit", None)
        if audit is None:
            return
        try:
            size = len(json.dumps(result, separators=(",", ":")))
        except (TypeError, ValueError):
            size = -1
        audit.write({
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "tool": name,
            "ok": not (isinstance(result, dict) and bool(result.get("isError"))),
            "ms": int((time.monotonic() - started) * 1000),
            "bytes": size,
            "auth": getattr(self, "mcp_auth", ""),
            "args": summarize_arguments(arguments),
        })

    def handle_bridge(self):
        polling = self.path == "/bridge/v1/poll"
        body = self.body(1024 if polling else MAX_COMPLETE_BYTES)
        if body is None:
            return
        (data,) = body
        if polling:
            if data != {}:
                self.respond(400, {"error": "Expected an empty object"})
                return
            job = self.server.jobs.poll()
            self.respond(204 if job is None else 200, job)
            return

        if not isinstance(data, dict) or set(data) != {"id", "result"}:
            self.respond(400, {"error": "Expected id and result"})
            return
        job_id, result = data["id"], data["result"]
        if not isinstance(job_id, str) or not JOB_ID_PATTERN.fullmatch(job_id) or not validate_result(result):
            self.respond(400, {"error": "Invalid completion"})
            return
        self.server.jobs.complete(job_id, result)
        self.respond(204)


def read_settings(path):
    settings = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(settings, dict):
        raise ValueError("Settings must be an object")
    for key in ("mcpToken", "bridgeToken"):
        token = settings.get(key)
        if not isinstance(token, str) or not TOKEN_PATTERN.fullmatch(token):
            raise ValueError(f"{key} must be a random token with at least 32 URL-safe characters")
    if hmac.compare_digest(settings["mcpToken"], settings["bridgeToken"]):
        raise ValueError("MCP and executor tokens must differ")
    if "oauth" in settings and not isinstance(settings["oauth"], dict):
        raise ValueError("oauth must be a settings object")
    origins = settings.get("allowedOrigins", [])
    if not isinstance(origins, list) or not all(isinstance(origin, str) for origin in origins):
        raise ValueError("allowedOrigins must be a list of origin strings")
    for key, maximum in (("callTimeoutSeconds", MAX_CALL_TIMEOUT_SECONDS),
                         ("pollTimeoutSeconds", POLL_TIMEOUT_SECONDS)):
        value = settings.get(key, maximum)
        if type(value) is not int or not 1 <= value <= maximum:
            raise ValueError(f"{key} must be an integer between 1 and {maximum}")
    return settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--settings", required=True, type=Path)
    parser.add_argument("--port", type=int, default=18746)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        settings = read_settings(args.settings)
        settings["jobsDbPath"] = str(args.settings.parent / "jobs.sqlite3")
        settings.setdefault("auditPath", str(args.settings.parent / "audit.jsonl"))
        with Gateway(("127.0.0.1", args.port), settings) as gateway:
            LOG.info("Listening on 127.0.0.1:%s", gateway.server_port)
            gateway.serve_forever()
    except (OSError, ValueError) as error:
        LOG.error("Gateway startup failed: %s", error)
        return 1
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
