"""审计日志、失败限速、参数脱敏的单元测试。"""
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

GATEWAY = Path(__file__).resolve().parents[1]
if str(GATEWAY) not in sys.path:
    sys.path.insert(0, str(GATEWAY))

import server  # noqa: E402


class SummarizeTest(unittest.TestCase):
    def test_secret_keys_are_redacted(self):
        summary = server.summarize_arguments({
            "token": "abcdef",
            "expected_sha256": "deadbeef",
            "path": "notes/a.md",
        })
        self.assertEqual(summary["token"], "<redacted>")
        self.assertEqual(summary["path"], "notes/a.md")

    def test_long_values_are_truncated(self):
        summary = server.summarize_arguments({"content": "x" * 500})
        self.assertIn("500 chars", summary["content"])
        self.assertLess(len(summary["content"]), 200)

    def test_large_json_entirely_redacted(self):
        summary = server.summarize_arguments({"api_key": "sk-live-123"})
        self.assertEqual(summary["api_key"], "<redacted>")


class LimiterTest(unittest.TestCase):
    def test_blocks_after_limit(self):
        limiter = server.FailureLimiter(limit=3, window=60, cooldown=5)
        for _ in range(3):
            limiter.record_failure("x")
        self.assertGreater(limiter.blocked_for("x"), 0)
        limiter.record_success("x")
        self.assertEqual(limiter.blocked_for("x"), 0)

    def test_window_resets_counter(self):
        limiter = server.FailureLimiter(limit=2, window=0.05, cooldown=5)
        limiter.record_failure("x")
        time.sleep(0.06)
        limiter.record_failure("x")
        self.assertEqual(limiter.blocked_for("x"), 0,
                         "窗口外的旧失败不应累计")

    def test_unknown_key_is_never_blocked(self):
        self.assertEqual(server.FailureLimiter().blocked_for("nobody"), 0)


class AuditTest(unittest.TestCase):
    def test_appends_one_json_line_per_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audit.jsonl"
            log = server.AuditLog(str(path))
            log.write({"tool": "dsh_read", "ok": True})
            log.write({"tool": "dsh_write", "ok": False})
            lines = path.read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(json.loads(lines[1])["tool"], "dsh_write")

    def test_rotates_when_oversized(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audit.jsonl"
            log = server.AuditLog(str(path), max_bytes=16)
            for index in range(3):
                log.write({"n": index})
            self.assertTrue(path.exists())
            self.assertTrue((Path(tmp) / "audit.jsonl.1").exists(),
                            "超过上限后应轮转为 .1")

    def test_disabled_when_no_path(self):
        server.AuditLog(None).write({"tool": "noop"})  # 不应抛异常


if __name__ == "__main__":
    unittest.main(verbosity=2)
