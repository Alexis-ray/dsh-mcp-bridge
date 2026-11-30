#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""查询网关持久化的任务记录。

调用方中途断开时任务仍会执行完,但原来那条 MCP 响应已经没了。
这个工具直接读 jobs.sqlite3(只读),回答"那次调用到底成没成"。

  python gateway/jobs.py stats
  python gateway/jobs.py list --limit 10
  python gateway/jobs.py list --status done_late
  python gateway/jobs.py show <id 前缀>
"""
import argparse
import json
import sqlite3
import sys
import time
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

DEFAULT_DB = Path(__file__).resolve().parents[1] / "config" / "jobs.sqlite3"
FINISHED = ("done", "timeout", "abandoned", "done_late")


def open_db(path):
    """只读打开:避免在网关正在写入时把它锁住。"""
    try:
        uri = "file:%s?mode=ro" % Path(path).as_posix()
        return sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error:
        return sqlite3.connect(str(path), timeout=3)


def parse_since(text):
    units = {"m": 60, "h": 3600, "d": 86400}
    text = str(text).strip().lower()
    if text and text[-1] in units:
        return time.time() - float(text[:-1]) * units[text[-1]]
    return time.time() - float(text)


def clock(epoch, empty="-"):
    if not epoch:
        return empty
    return time.strftime("%m-%d %H:%M:%S", time.localtime(epoch))


def human_size(size):
    if size is None:
        return "-"
    if size < 1024:
        return "%d B" % size
    if size < 1024 * 1024:
        return "%.1f KB" % (size / 1024)
    return "%.1f MB" % (size / 1024 / 1024)


def cmd_stats(db, args):
    rows = db.execute(
        "SELECT status, COUNT(*), COALESCE(SUM(LENGTH(result)), 0) FROM jobs GROUP BY status"
    ).fetchall()
    total = sum(row[1] for row in rows)
    print("数据库 %s" % args.db)
    print("总计 %d 条\n" % total)
    print("%-12s %8s %12s" % ("状态", "数量", "结果体积"))
    for status, count, size in sorted(rows, key=lambda r: -r[1]):
        print("%-12s %8d %12s" % (status, count, human_size(size)))
    waiting = [row for row in rows if row[0] in ("pending", "leased")]
    if not waiting:
        print("\n队列空闲")
    else:
        print("\n仍有 %d 条未完成" % sum(row[1] for row in waiting))


def cmd_list(db, args):
    where, params = [], []
    if args.status:
        where.append("status = ?")
        params.append(args.status)
    if args.since:
        where.append("created >= ?")
        params.append(parse_since(args.since))
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    rows = db.execute(
        "SELECT id, name, status, created, finished, LENGTH(result) FROM jobs"
        + clause + " ORDER BY created DESC LIMIT ?",
        (*params, int(args.limit)),
    ).fetchall()
    if not rows:
        print("(没有匹配的记录)")
        return
    print("%-16s %-10s %-9s %-15s %-15s %7s" % ("id", "工具", "状态", "入队", "结束", "结果"))
    for job_id, name, status, created, finished, size in rows:
        print("%-16s %-10s %-9s %-15s %-15s %7s" % (
            job_id[:16], name, status, clock(created), clock(finished), human_size(size)))
    print("\n共 %d 条(新到旧)" % len(rows))
    if any(row[2] == "done_late" for row in rows):
        print("提示:done_late = 调用方已超时,但执行端后来完成了,结果保存在这里")


def cmd_show(db, args):
    rows = db.execute(
        "SELECT id, name, status, created, expires, leased, finished, arguments, result"
        " FROM jobs WHERE id LIKE ? ORDER BY created DESC LIMIT 5",
        (args.id + "%",),
    ).fetchall()
    if not rows:
        print("没有匹配 %s 的任务" % args.id)
        return 1
    for row in rows:
        job_id, name, status, created, expires, leased, finished, arguments, result = row
        record = {
            "id": job_id,
            "tool": name,
            "status": status,
            "created": clock(created),
            "expires": clock(expires),
            "leased": bool(leased),
            "finished": clock(finished),
            "arguments": json.loads(arguments) if arguments else None,
            "result": json.loads(result) if result else None,
        }
        print(json.dumps(record, ensure_ascii=False, indent=2))
    return 0


def main():
    parser = argparse.ArgumentParser(description="查询网关持久化任务")
    parser.add_argument("--db", default=str(DEFAULT_DB))
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("stats")
    listing = sub.add_parser("list")
    listing.add_argument("--status")
    listing.add_argument("--since", default="")
    listing.add_argument("--limit", default="20")
    showing = sub.add_parser("show")
    showing.add_argument("id")
    args = parser.parse_args()

    path = Path(args.db)
    if not path.exists():
        print("找不到数据库: %s" % path)
        return 2
    db = open_db(path)
    try:
        command = args.cmd or "list"
        if command == "stats":
            cmd_stats(db, args)
            return 0
        if command == "show":
            return cmd_show(db, args)
        if not hasattr(args, "limit"):
            args.limit = "20"
            args.status = None
            args.since = ""
        cmd_list(db, args)
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
