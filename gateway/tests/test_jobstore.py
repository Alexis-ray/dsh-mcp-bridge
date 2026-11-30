"""异常路径回归测试:崩溃恢复、清理裁剪、超时后迟到结果。

这三个用例对应 REVIEW-JobStore.md 里的缺陷 1/2/4。
修复前它们会失败,修复后必须全绿。
"""
import contextlib
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

GATEWAY = Path(__file__).resolve().parents[1]
if str(GATEWAY) not in sys.path:
    sys.path.insert(0, str(GATEWAY))

import server  # noqa: E402


@contextlib.contextmanager
def temp_db():
    """Windows 上 sqlite 句柄会锁住临时目录,清理失败属预期,忽略即可。"""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        yield os.path.join(tmp, "jobs.sqlite3")


def new_queue(db_path, call_timeout=60, poll_timeout=0):
    return server.JobQueue(call_timeout=call_timeout, poll_timeout=poll_timeout, db_path=db_path)


def status_of(target, job_id):
    """接受 JobStore 或 JobQueue。"""
    store = getattr(target, "store", target)
    row = store.conn.execute(
        "SELECT status, result FROM jobs WHERE id=?", (job_id,)).fetchone()
    return None if row is None else row[0]


def close(*targets):
    for target in targets:
        try:
            getattr(target, "store", target).conn.close()
        except Exception:  # noqa: BLE001
            pass


class RestoreTest(unittest.TestCase):
    def test_leased_job_is_not_redispatched_after_restart(self):
        """缺陷 1:重启后把已领走的任务再派一次 -> mutating 操作被执行两遍。"""
        with temp_db() as db:
            first = new_queue(db)
            job = server.Job(uuid.uuid4().hex, "dsh_write",
                             {"path": "hello.txt"}, time.monotonic() + 60)
            first.pending[job.id] = job
            first._persist(first.store.add, job, 60)
            first._persist(first.store.lease, job.id)

            restarted = new_queue(db)

            self.assertNotIn(job.id, restarted.pending,
                             "已领走(leased)的任务重启后不得重新入队")
            self.assertEqual(status_of(restarted, job.id), "abandoned")
            close(first, restarted)

    def test_pending_job_is_restored_as_orphan(self):
        """未领走的 pending 任务仍应恢复,否则重启会丢活。"""
        with temp_db() as db:
            first = new_queue(db)
            job = server.Job(uuid.uuid4().hex, "dsh_read", {"path": "a.txt"},
                             time.monotonic() + 60)
            first.pending[job.id] = job
            first._persist(first.store.add, job, 60)

            restarted = new_queue(db)

            self.assertIn(job.id, restarted.pending)
            self.assertTrue(restarted.pending[job.id].orphan)
            self.assertFalse(restarted.pending[job.id].leased)
            close(first, restarted)

    def test_old_leased_job_is_abandoned_on_startup(self):
        """复核 BUG-1:leased 行超过 1 天后既不被 restore 看见也不被 purge 清理,
        会以 leased 状态僵在库里。建库时应当无条件收尾。"""
        with temp_db() as db:
            store = server.JobStore(db)
            old_id = uuid.uuid4().hex
            two_days = time.time() - 2 * 86_400
            with store.lock:
                store.conn.execute(
                    "INSERT INTO jobs(id,name,arguments,created,expires,leased,status)"
                    " VALUES(?,?,?,?,?,1,'leased')",
                    (old_id, "dsh_write", "{}", two_days, two_days + 120),
                )
                store.conn.commit()

            reopened = server.JobStore(db)  # 模拟进程重启

            self.assertEqual(status_of(reopened, old_id), "abandoned")
            close(store, reopened)


class PurgeTest(unittest.TestCase):
    def _seed(self, store, count, status, created):
        with store.lock:
            for i in range(count):
                store.conn.execute(
                    "INSERT INTO jobs(id,name,arguments,created,expires,leased,status,finished)"
                    " VALUES(?,?,?,?,?,0,?,?)",
                    (uuid.uuid4().hex, "tool", "{}", created + i, created + 60,
                     status, created + 1),
                )
            store.conn.commit()

    def test_active_job_survives_row_cap(self):
        """缺陷 2:按 created 保留最新 500 条时,老 pending 会被静默删除。"""
        with temp_db() as db:
            store = server.JobStore(db)
            now = time.time()
            self._seed(store, 600, "done", now - 600)

            active_id = uuid.uuid4().hex
            with store.lock:
                store.conn.execute(
                    "INSERT INTO jobs(id,name,arguments,created,expires,leased,status)"
                    " VALUES(?,?,?,?,?,0,'pending')",
                    (active_id, "dsh_write", "{}", now - 5000, now + 60),
                )
                store.conn.commit()

            store.purge(days=7, keep=500)

            self.assertEqual(status_of(store, active_id), "pending",
                             "活跃任务不得因行数上限被删除")
            total = store.conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
            self.assertLessEqual(total, 501)
            close(store)

    def test_row_cap_orders_by_finished_not_created(self):
        """复核 BUG-2:done_late 的 created 很早、finished 很晚。
        行数上限若按 created 排序,会把刚拿到的迟到结果优先淘汰掉。"""
        with temp_db() as db:
            store = server.JobStore(db)
            now = time.time()
            with store.lock:
                for i in range(600):
                    store.conn.execute(
                        "INSERT INTO jobs(id,name,arguments,created,expires,leased,status,finished)"
                        " VALUES(?,?,?,?,?,0,'done',?)",
                        (uuid.uuid4().hex, "tool", "{}", now - 600 + i, now, now - 600 + i),
                    )
                late_id = uuid.uuid4().hex
                store.conn.execute(
                    "INSERT INTO jobs(id,name,arguments,created,expires,leased,status,finished)"
                    " VALUES(?,?,?,?,?,0,'done_late',?)",
                    (late_id, "tool", "{}", now - 5000, now, now + 1),
                )
                store.conn.commit()

            store.purge(days=7, keep=500)

            self.assertEqual(status_of(store, late_id), "done_late",
                             "刚拿到结果的迟到任务不得因 created 太早被裁掉")
            close(store)

    def test_stale_pending_is_removed(self):
        """超过保留窗口还卡在 pending 的任务永远不会执行,应被清理。"""
        with temp_db() as db:
            store = server.JobStore(db)
            stale_id = uuid.uuid4().hex
            with store.lock:
                store.conn.execute(
                    "INSERT INTO jobs(id,name,arguments,created,expires,leased,status)"
                    " VALUES(?,?,?,?,?,0,'pending')",
                    (stale_id, "dsh_write", "{}", time.time() - 30 * 86_400,
                     time.time() - 29 * 86_400),
                )
                store.conn.commit()

            store.purge(days=7, keep=500)

            self.assertIsNone(status_of(store, stale_id))
            close(store)


class LateResultTest(unittest.TestCase):
    def test_result_arriving_after_timeout_is_stored(self):
        """缺陷 4:调用方已超时,worker 迟到提交的结果被直接丢弃,事后不可审计。"""
        with temp_db() as db:
            queue = new_queue(db, call_timeout=0.2)
            job = server.Job(uuid.uuid4().hex, "dsh_pwsh", {"command": "echo hi"},
                             time.monotonic() + 0.2)
            queue.pending[job.id] = job
            queue._persist(queue.store.add, job, 0.2)
            queue._persist(queue.store.lease, job.id)

            # execute() 超时:写 timeout 并把任务移出内存
            queue._persist(queue.store.finish, job.id, None, "timeout")
            queue.pending.pop(job.id, None)

            queue.complete(job.id, {"content": [{"type": "text", "text": "done"}]})

            row = queue.store.conn.execute(
                "SELECT status, result FROM jobs WHERE id=?", (job.id,)).fetchone()
            self.assertEqual(row[0], "done_late")
            self.assertIsNotNone(row[1], "迟到结果必须落库,否则无法审计")
            close(queue)

    def test_unknown_job_completion_is_ignored(self):
        """陌生 id 的完成上报不得写入数据库。"""
        with temp_db() as db:
            queue = new_queue(db)
            queue.complete(uuid.uuid4().hex, {"content": []})
            total = queue.store.conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
            self.assertEqual(total, 0)
            close(queue)


if __name__ == "__main__":
    unittest.main(verbosity=2)
