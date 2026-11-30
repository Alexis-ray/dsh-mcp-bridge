# REVIEW-JobStore.md

代码审查目标：`gateway/server.py` 中 `JobStore` + `JobQueue` 的租约、恢复、清理逻辑。

---

## 缺陷 1 — `_restore` 恢复 `leased` 状态任务导致重复执行

**位置**：`JobStore.unfinished`（第 287–294 行）+ `JobQueue._restore`（第 320–337 行）+ `JobQueue.poll`（第 386–396 行）

**代码片段**：

```python
# 第 287-294 行：unfinished() 把 leased 状态的任务也纳入恢复集
def unfinished(self):
    with self.lock:
        rows = self.conn.execute(
            "SELECT id, name, arguments FROM jobs "
            "WHERE status IN ('pending','leased') AND created > ? ORDER BY created",
            (time.time() - 86_400,),
        ).fetchall()
    return [{"id": row[0], "name": row[1], "arguments": row[2]} for row in rows]

# 第 334-335 行：被恢复的 Job 对象，leased 字段使用 dataclass 默认值 False
job = Job(row["id"], row["name"], arguments, now + self.call_timeout, orphan=True)
self.pending[job.id] = job

# 第 387-389 行：poll() 对 not job.leased 的任务立即再次派发
for job in self.pending.values():
    if not job.leased and job.deadline > now:
        job.leased = True
        self._persist(self.store.lease, job.id)
        return { ... }
```

**触发条件**：gateway 在某个任务已被 executor 领走（数据库 `status='leased'`）但尚未完成时重启。

**后果**：
1. `_restore` 把该任务放回内存 `pending`，`job.leased = False`（`Job` dataclass 默认值，第 230 行未从数据库读取 `leased` 字段）。
2. executor 重连后调用 `/bridge/v1/poll`，`poll()` 认为这是一个未领走的任务，再次将其派发出去。
3. 若 executor 也继续执行原有任务（其自身内存中仍有该任务），**同一任务被执行两次**，对 `dsh_write`、`dsh_edit`、`dsh_pwsh` 等 mutating 工具会产生副作用（文件被写两遍、命令被执行两遍）。

**修复方向**：`_restore` 时从数据库读取 `leased` 列，并将原本 `leased` 状态的任务的内存对象也设为 `job.leased = True`，使 `poll()` 不再重复派发它们；或在恢复时将已 `leased` 任务直接标记为 `timeout`。

---

## 缺陷 2 — `purge()` 的 `LIMIT` 裁剪语句无视 `status`，可能删除活跃任务

**位置**：`JobStore.purge`（第 296–306 行）

**代码片段**：

```python
# 第 302-305 行：按 created 倒序保留最新 500 条，不区分 status
self.conn.execute(
    "DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY created DESC LIMIT ?)",
    (keep,),  # keep=500
)
```

**触发条件**：数据库中已积累 ≥ 500 条历史记录（`done`/`timeout`），此时有新的 `pending` 或 `leased` 任务的 `created` 时间早于第 500 条历史记录（即队列中有老的 pending 任务等待处理）。

**后果**：
1. 活跃的 `pending` 或 `leased` 任务被 `purge` 从数据库中删除。
2. 任务在内存 `self.pending` 里仍然存在，executor 仍会执行并提交 `/bridge/v1/complete`，`complete()` 调用 `_persist(self.store.finish, ...)` 时对一个已不存在的 `id` 执行 `UPDATE`，行数为 0，静默成功。
3. gateway 重启后调用 `_restore` 时，这些任务在数据库中消失，**结果永久丢失**，调用方无法知晓任务曾被执行。

**修复方向**：第二条 DELETE 语句加上 `AND status IN ('done','timeout')` 条件，或将 `keep` 裁剪改为只统计已完成行数后再决定是否裁剪活跃任务。

---

## 缺陷 3 — `add()` 使用 `INSERT OR REPLACE` 会清除同 ID 任务的 `result` 和 `finished` 字段

**位置**：`JobStore.add`（第 259–266 行）

**代码片段**：

```python
# 第 262-265 行
self.conn.execute(
    "INSERT OR REPLACE INTO jobs(id,name,arguments,created,expires,leased,status) VALUES(?,?,?,?,?,0,'pending')",
    (job.id, job.name, json.dumps(job.arguments, separators=(",", ":")), now, now + call_timeout),
)
```

**触发条件**：
- 场景 A（UUID 冲突，极罕见但可能）：`uuid.uuid4().hex` 生成了与现有记录相同的 `id`。
- 场景 B（更常见）：gateway 未正常关闭时，同一个任务在内存中已被 `execute` 创建并写入数据库，但因某些原因（如网络重试、调用方重发）导致 `execute` 被再次调用并传入了相同的参数，`Job` 对象被重新生成，`uuid.uuid4().hex` 此时不同，实际上不会复用同 ID——**然而真正的风险在于**：`OR REPLACE` 在 SQLite 中等同于先 `DELETE` 再 `INSERT`，会清除原行的 `result`（NOT NULL 保护不存在，列允许 NULL）和 `finished` 字段，以及重置 `leased=0, status='pending'`，使得一个**正在执行中的任务**（`status='leased'`）被静默重置为 `pending`，`purge`/`_restore` 看到它时会将其当作新任务重新派发。
- 场景 C（实际触发路径）：`execute()` 中 `job = Job(uuid.uuid4().hex, ...)` 在极端高并发下若 UUID 实现退化，`OR REPLACE` 会覆盖一个 `done` 任务，丢失其 `result` 字段。

**后果**：已完成任务的 `result` 被设为 `NULL`，`finished` 被设为 `NULL`；若被覆盖的是 `leased` 状态任务，该任务会被重置为 `pending` 并被再次派发（与缺陷 1 形成叠加）。

**修复方向**：改为 `INSERT OR IGNORE`，或改用标准 `INSERT INTO`（依赖 `PRIMARY KEY` 唯一约束并捕获 `sqlite3.IntegrityError`），确保不会覆盖已有记录。

---

## 缺陷 4 — `poll()` 中孤儿任务超时清理与 `execute()` 超时处理的竞态导致数据库状态不一致

**位置**：`JobQueue.poll`（第 381–383 行）+ `JobQueue.execute`（第 362–369 行）

**代码片段**：

```python
# poll() 第 381-383 行：在 condition 锁内清理超时 orphan 并写 timeout 到数据库
for stale in [job for job in self.pending.values() if job.orphan and job.deadline <= now]:
    self.pending.pop(stale.id, None)
    self._persist(self.store.finish, stale.id, None, "timeout")

# execute() 第 364-369 行：普通任务超时时也写 timeout 到数据库，且不在 condition 锁内完成写入
if remaining <= 0:
    LOG.info("%s %s timeout", job.id, job.name)
    self._persist(self.store.finish, job.id, None, "timeout")
    if job.leased and name in MUTATING_TOOLS:
        return tool_error("The Windows operation timed out after delivery. ...")
    return tool_error("Windows executor call timed out.")
```

**触发条件**：一个普通任务（非 orphan）超时，同时 `poll()` 线程也在扫描；或者 executor 在任务超时窗口内提交了结果（`complete()`）。

**后果**：
1. `execute()` 超时后调用 `_persist(store.finish, job_id, None, "timeout")`，同时 `execute()` 的 `finally` 块（第 374 行）将其从 `self.pending` 中移除。
2. 若此时 executor 恰好提交了 `/bridge/v1/complete`，`complete()` 在第 403-404 行检查 `job.deadline > time.monotonic()`——由于 `execute` 已经超时，`job.deadline` 已过，`complete()` 拒绝该结果。
3. 但**数据库中此时已写入 `status='timeout', result=NULL`**，executor 提交的真实结果被丢弃，调用方收到超时错误，然而 **Windows 端任务实际上已经成功完成**——对 `dsh_write`/`dsh_edit` 等 mutating 工具，调用方无从得知操作是否真正生效，可能触发不必要的重试并产生副作用。

这与第 367–368 行的警告提示（"Check its result before retrying"）部分对应，但数据库中的 `result=NULL` 使调用方事后也无法查询到真实结果，仅凭 gateway 日志无法重建操作结果。

**修复方向**：在超时窗口内如果 `complete()` 收到合法结果，应先写入数据库 `result` 再标记 `timeout`（或引入 `completed_after_timeout` 状态），保证可审计性。

---

## 总结

| # | 缺陷 | 后果 | 严重性 |
|---|------|------|--------|
| 1 | `_restore` 丢失 `leased` 状态，导致重复执行 | Mutating 工具被执行两遍 | **高** |
| 2 | `purge` LIMIT 裁剪不过滤 `status`，删除活跃任务 | 任务结果永久丢失 | **高** |
| 3 | `INSERT OR REPLACE` 覆盖同 ID 任务，清空 `result` | 结果丢失、任务被重置为 pending | **中** |
| 4 | 超时后 executor 完成的结果被丢弃且不可查询 | Mutating 操作结果不可审计 | **中** |
