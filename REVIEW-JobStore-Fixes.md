# REVIEW-JobStore-Fixes.md

复核提交：`201c9ca` — "gateway: never re-dispatch a leased job, never purge active jobs, keep late results"

---

## 修复概要

本次提交修复了四类缺陷：

| # | 修复内容 | 涉及方法 |
|---|---------|---------|
| F1 | 重启后 leased 任务被标记 `abandoned`，不再二次派发 | `_restore` |
| F2 | 行数上限只裁已完成行，不再误删活跃 pending/leased | `purge` |
| F3 | 超时后迟到的结果以 `done_late` 保存，可审计 | `finish_late` / `complete` |
| F4 | `_persist` 现在返回底层返回值，`rowcount` 可被调用方使用 | `_persist` |

---

## 新引入的缺陷

### BUG-1 — `abandoned` 任务永不被 `unfinished()` 识别为已终结，但在 1–7 天窗口内也不被 `purge` 清理（僵尸 leased 行）

**触发条件：** 一个任务被 lease 后，gateway 在 **1 天 < 存活时间 < 7 天** 之间重启。

**根因：**

- `unfinished()`（第 307–317 行）的过滤条件是 `created > time.time() - 86_400`，即只返回 **1 天内**创建的未完成行。
- `purge()` 对 `pending/leased` 行的清理（第 336–339 行）使用 7 天截止（`days=7` 默认值），即只删除 **7 天以上**的行。
- 在 1–7 天之间创建的 leased 行：`unfinished()` 看不见它（不会调用 `store.finish` 将其标记 abandoned），`purge()` 也不删除它，该行永远以 `leased` 状态残留在数据库，直到满 7 天才被清理。

**相关代码：**

```python
# server.py 第 309–312 行 — unfinished() 只看 1 天内的行
rows = self.conn.execute(
    "SELECT id, name, arguments, leased FROM jobs "
    "WHERE status IN ('pending','leased') AND created > ? ORDER BY created",
    (time.time() - 86_400,),          # ← 1 天截止
).fetchall()

# server.py 第 336–339 行 — purge() 对 pending/leased 使用 7 天截止
self.conn.execute(
    "DELETE FROM jobs WHERE status IN ('pending','leased') AND created < ?",
    (cutoff,),                         # ← cutoff = time.time() - 7*86400
)
```

**影响：** 在 1–7 天窗口内重启，旧 leased 行不会被 `abandoned`，也不会被重新派发，属于静默僵尸行，直到 7 天后才自动清理。如果数据库审计依赖"每条 leased 行最终都有 done/abandoned/done_late 结果"，该假设会被打破。

> **注：** 本提交之前，`purge()` 的行数上限是对全表无差别执行的（`DELETE … id NOT IN (SELECT id … ORDER BY created DESC LIMIT ?)`），这会把老的 leased/pending 行通过行数淘汰删除，反而遮掩了该问题。本提交把行数上限限制到 finished 行后，这些僵尸行就永远不被触碰了。

---

### BUG-2 — `purge()` 行数上限按 `created` 排序而非 `finished` 排序，导致 `done_late` 结果被优先淘汰

**触发条件：** 数据库中超过 `keep=500` 条 finished 行，其中存在 `done_late` 行（创建时间早、finished 时间晚）。

**根因：** 第 331–333 行的内层子查询保留最新的 `keep` 条记录，排序键是 `created`，而非 `finished`：

```python
# server.py 第 329–333 行
self.conn.execute(
    "DELETE FROM jobs WHERE status IN " + finished
    + " AND id NOT IN (SELECT id FROM jobs WHERE status IN " + finished
    + " ORDER BY created DESC LIMIT ?)",   # ← 按 created 排序，不是 finished
    (keep,),
)
```

**影响：** `done_late` 行的 `created` 是任务最初入队的时间（早），但 `finished` 是迟到结果落库的时间（晚）。按 `created DESC` 排序时，它会被视为"旧行"优先删除，而实际上这条 `done_late` 结果刚刚写入不久。这直接违背了"保留最近 500 条已完成记录"的意图：一条刚完成的 `done_late` 记录可能在下次 `purge()` 时立即被删掉，而一条更早完成的 `done` 记录反而留了下来。

---

### BUG-3 — `complete()` 迟到分支中 `stored` 的日志语义不准确（可观测性缺陷）

**触发条件：** `store.finish_late` 被调用时发生 SQLite 异常（磁盘满、数据库锁等）。

**根因：**

```python
# server.py 第 458–462 行
stored = self._persist(self.store.finish_late, job_id, result)
if stored:
    LOG.info("%s stored late result after timeout", job_id)
else:
    LOG.warning("%s result arrived for an unknown or already stored job", job_id)
```

`_persist` 在捕获异常后返回 `None`（第 386–387 行），`if stored:` 对 `None` 求值为 `False`，落入 `else` 分支，日志打印"未知 job 或已存储"，而实际原因是 DB 异常（已由 `_persist` 内部的 `LOG.exception` 单独记录）。两条日志同时出现会产生误导：运维人员看到"unknown or already stored"时会去排查业务逻辑，而真正原因是存储层错误。

---

### BUG-4 — `_restore()` 的日志计数包含了被 abandoned 的 leased 任务

**触发条件：** 重启时存在 leased 任务（即任何正常重启场景）。

**根因：**

```python
# server.py 第 377–378 行
if rows:
    LOG.info("restored %d unfinished jobs from %s", len(rows), self.store.path)
```

`rows` 是 `unfinished()` 返回的所有未完成行，包括 leased（将被 abandoned）和 pending（将被恢复入队）两类。leased 行不进入 `self.pending`，不算"已恢复"，但被计入了日志数字，导致日志数量虚高。

---

## 未发现新缺陷的方面

| 方面 | 结论 |
|------|------|
| `complete()` 锁顺序 | late 分支在 `with self.condition` 释放后调用 `store.finish_late`（取 `store.lock`），与 normal 分支持 `condition` 时调用 `_persist`（取 `store.lock`）的锁序一致，无死锁风险。 |
| `finish_late` 状态条件 | `AND status IN ('timeout','abandoned')` 正确拒绝 `done`/`leased` 状态的重复提交，防止覆盖正常结果。 |
| `purge` 对 `abandoned` 的清理 | `store.finish(id, None, "abandoned")` 写入 `finished=time.time()`；`purge` 对 `abandoned` 按年龄和行数上限清理，逻辑正确。 |
| `done_late` 在 `purge` 状态集合中 | 第 321 行 `finished` 变量包含 `'done_late'`，`done_late` 行会参与年龄删除和行数裁剪。 |
| `validate_result` 对空 `content` 的拒绝 | `len(content) >= 1` 检查防止空列表，测试 `test_unknown_job_completion_is_ignored` 传入 `{"content": []}` 实际上会被 `validate_result` 拦截，不会调用 `complete()`，测试侧重的是 HTTP 层，逻辑无误。 |

---

## 汇总

| 编号 | 严重程度 | 类型 | 位置（行号） |
|------|---------|------|------------|
| BUG-1 | 中 | 功能缺陷：僵尸 leased 行不清理 | 第 311 行（`unfinished` 1-day 过滤）vs. 第 337 行（`purge` 7-day 截止） |
| BUG-2 | 低 | 语义缺陷：行数淘汰不按 finished 排序 | 第 331–333 行 |
| BUG-3 | 低 | 可观测性缺陷：DB 异常被误报为 unknown job | 第 459–462 行 |
| BUG-4 | 低 | 日志计数虚高 | 第 377–378 行 |
