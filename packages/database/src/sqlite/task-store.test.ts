import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDatabase, type SqliteClient } from "./client.js";
import { migrateSqlite } from "./migrate.js";
import { analysisTasks } from "./schema.js";
import {
  createSqliteTaskStore,
  decodeEventCursor,
  encodeEventCursor,
  type SqliteTaskStore,
} from "./task-store.js";

const baseInput = {
  taskType: "issue_analysis",
  subjectRevision: "rev-1",
  policyVersion: "policy-1",
  payload: { issueNumber: 1 },
};

describe("sqlite 任务存储", () => {
  let client: SqliteClient;
  let store: SqliteTaskStore;

  beforeEach(() => {
    client = createSqliteDatabase(":memory:");
    migrateSqlite(client.raw);
    store = createSqliteTaskStore(client.db);
  });

  afterEach(() => {
    client.close();
  });

  it("按 dedupe_key 去重入队，重复入队返回已有任务 id", async () => {
    const first = await store.enqueue({
      ...baseInput,
      dedupeKey: "repo:1:issue:7:rev-1",
    });
    expect(first.outcome).toBe("created");
    expect(first.task.status).toBe("queued");
    expect(first.task.attemptCount).toBe(0);

    const duplicate = await store.enqueue({
      ...baseInput,
      dedupeKey: "repo:1:issue:7:rev-1",
      payload: { issueNumber: 7 },
    });
    expect(duplicate.outcome).toBe("duplicate");
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.task.id).toBe(first.id);

    const rows = await client.db.select().from(analysisTasks);
    expect(rows).toHaveLength(1);
  });

  it("claim 只领取一个任务，重复 claim 不会拿到同一任务", async () => {
    const now = Date.UTC(2026, 0, 1);
    const one = await store.enqueue({
      ...baseInput,
      dedupeKey: "task-1",
      now,
    });
    const two = await store.enqueue({
      ...baseInput,
      dedupeKey: "task-2",
      now,
    });

    const claimedByA = await store.claimNext("worker-a", 1000, now);
    const claimedByB = await store.claimNext("worker-b", 1000, now);
    const none = await store.claimNext("worker-c", 1000, now);

    expect(claimedByA).not.toBeNull();
    expect(claimedByB).not.toBeNull();
    expect(none).toBeNull();
    expect(claimedByA?.id).not.toBe(claimedByB?.id);
    expect(new Set([claimedByA?.id, claimedByB?.id])).toEqual(
      new Set([one.id, two.id]),
    );
    expect(claimedByA?.status).toBe("leased");
    expect(claimedByA?.attemptCount).toBe(1);
    expect(claimedByA?.attemptNumber).toBe(1);
    expect(claimedByA?.leaseOwner).toBe("worker-a");
  });

  it("heartbeat 续租，等待过期后回收，complete 清空租约", async () => {
    const now = Date.UTC(2026, 0, 1);
    const enqueued = await store.enqueue({
      ...baseInput,
      dedupeKey: "hb",
      now,
    });
    const claimed = await store.claimNext("worker-a", 1000, now);
    expect(claimed?.id).toBe(enqueued.id);

    // 其他 worker 不能续租。
    expect(
      await store.heartbeat(enqueued.id, "worker-b", 5000, now + 100),
    ).toBe(false);
    // 原 worker 续租到 now + 500 + 5000。
    expect(
      await store.heartbeat(enqueued.id, "worker-a", 5000, now + 500),
    ).toBe(true);

    // 原租约已在 now + 1000 到期，但续租后不应被回收。
    expect(await store.reclaimExpired(now + 2000)).toBe(0);

    expect(await store.complete(enqueued.id, "worker-a", now + 2000)).toBe(
      true,
    );
    expect(await store.complete(enqueued.id, "worker-a", now + 3000)).toBe(
      false,
    );

    const [row] = await client.db
      .select()
      .from(analysisTasks)
      .where(eq(analysisTasks.id, enqueued.id));
    expect(row?.status).toBe("completed");
    expect(row?.leaseOwner).toBeNull();
    expect(row?.leaseExpiresAt).toBeNull();
  });

  it("过期回收：可重试回到 retry_wait，超过最大次数落 failed", async () => {
    const now = Date.UTC(2026, 0, 1);
    const retryable = await store.enqueue({
      ...baseInput,
      dedupeKey: "reclaim-retry",
      maxAttempts: 3,
      now,
    });
    await store.claimNext("worker-a", 1000, now);

    expect(await store.reclaimExpired(now + 1001)).toBe(1);

    const [reclaimed] = await client.db
      .select()
      .from(analysisTasks)
      .where(eq(analysisTasks.id, retryable.id));
    expect(reclaimed?.status).toBe("retry_wait");
    expect(reclaimed?.leaseOwner).toBeNull();
    expect(reclaimed?.leaseExpiresAt).toBeNull();

    // 回收后的任务在 next_attempt_at 到期后可以再次领取。
    const again = await store.claimNext("worker-b", 1000, now + 1001);
    expect(again?.id).toBe(retryable.id);
    expect(again?.attemptCount).toBe(2);
    // 结束第二次租约，避免它干扰下面对 exhausted 任务的回收计数。
    expect(await store.complete(retryable.id, "worker-b", now + 1500)).toBe(
      true,
    );

    const exhausted = await store.enqueue({
      ...baseInput,
      dedupeKey: "reclaim-failed",
      maxAttempts: 1,
      now: now + 2000,
    });
    await store.claimNext("worker-a", 1000, now + 2000);
    expect(await store.reclaimExpired(now + 3001)).toBe(1);

    const [failed] = await client.db
      .select()
      .from(analysisTasks)
      .where(eq(analysisTasks.id, exhausted.id));
    expect(failed?.status).toBe("failed");
    expect(failed?.lastErrorCategory).toBe("lease_expired");
    expect(failed?.leaseOwner).toBeNull();
  });

  it("失败退避：retry_wait 到期前不可 claim，到期后可再次领取", async () => {
    const now = Date.UTC(2026, 0, 1);
    const enqueued = await store.enqueue({
      ...baseInput,
      dedupeKey: "fail-backoff",
      now,
    });
    const claimed = await store.claimNext("worker-a", 1000, now);
    expect(claimed?.id).toBe(enqueued.id);

    const result = await store.fail(
      enqueued.id,
      "worker-a",
      { category: "transient", message: "x".repeat(600) },
      true,
      50,
      now,
    );
    expect(result?.status).toBe("retry_wait");
    expect(result?.nextAttemptAt?.getTime()).toBe(now + 50);

    expect(await store.claimNext("worker-b", 1000, now + 10)).toBeNull();
    const retried = await store.claimNext("worker-b", 1000, now + 50);
    expect(retried?.id).toBe(enqueued.id);
    expect(retried?.attemptCount).toBe(2);
  });

  it("不可重试的失败直接落 failed", async () => {
    const now = Date.UTC(2026, 0, 1);
    const enqueued = await store.enqueue({
      ...baseInput,
      dedupeKey: "fail-fatal",
      now,
    });
    await store.claimNext("worker-a", 1000, now);

    const result = await store.fail(
      enqueued.id,
      "worker-a",
      "fatal",
      false,
      0,
      now,
    );
    expect(result?.status).toBe("failed");
    expect(result?.nextAttemptAt).toBeNull();

    const [row] = await client.db
      .select()
      .from(analysisTasks)
      .where(eq(analysisTasks.id, enqueued.id));
    expect(row?.status).toBe("failed");
    expect(row?.lastErrorCategory).toBe("fatal");
  });

  it("ignoreAttemptLimit：连接类失败不消耗重试预算，次数用尽后仍可继续领取", async () => {
    const now = Date.UTC(2026, 0, 1);
    const enqueued = await store.enqueue({
      ...baseInput,
      dedupeKey: "fail-ignore-limit",
      maxAttempts: 1,
      now,
    });
    await store.claimNext("worker-a", 1000, now);

    const result = await store.fail(
      enqueued.id,
      "worker-a",
      "model_connection_failed",
      true,
      0,
      now,
      { ignoreAttemptLimit: true },
    );
    expect(result?.status).toBe("retry_wait");
    expect(result?.nextAttemptAt?.getTime()).toBe(now);

    const [row] = await client.db
      .select()
      .from(analysisTasks)
      .where(eq(analysisTasks.id, enqueued.id));
    // max_attempts 顺延到本次次数之后，claimNext 的 attempt_count < max_attempts 才仍成立。
    expect(row?.maxAttempts).toBe(2);
    expect(row?.attemptCount).toBe(1);

    const retried = await store.claimNext("worker-b", 1000, now);
    expect(retried?.id).toBe(enqueued.id);
    expect(retried?.attemptNumber).toBe(2);
  });

  it("事件按 (created_at,id) keyset 分页，游标与 /events/poll 一致", async () => {
    const now = Date.UTC(2026, 0, 1);
    const enqueued = await store.enqueue({
      ...baseInput,
      dedupeKey: "events",
      now,
    });
    // enqueue 已写入 task.created，再追加 4 条同一毫秒的事件。
    for (let index = 0; index < 4; index += 1) {
      await store.appendEvent(enqueued.id, `custom.${index}`, { index }, now);
    }

    const expected = await store.listEvents({ limit: 500 });
    expect(expected.events).toHaveLength(5);

    const collected: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await store.listEvents({
        ...(cursor ? { after: cursor } : {}),
        limit: 2,
      });
      collected.push(...result.events.map((event) => event.id));
      cursor = result.nextCursor;
      if (!result.hasMore) break;
    }

    expect(collected).toEqual(expected.events.map((event) => event.id));
    expect(new Set(collected).size).toBe(5);

    const first = expected.events[0];
    expect(first).toBeDefined();
    if (!first) throw new Error("missing event");
    const encoded = encodeEventCursor({ at: first.createdAt, id: first.id });
    expect(decodeEventCursor(encoded)).toEqual({
      at: first.createdAt,
      id: first.id,
    });
    expect(decodeEventCursor("not-a-cursor")).toBeNull();
    await expect(store.listEvents({ after: "not-a-cursor" })).rejects.toThrow(
      RangeError,
    );
  });
});
