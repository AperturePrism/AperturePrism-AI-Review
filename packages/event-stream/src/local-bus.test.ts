import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEventBusConnection } from "./local-bus.js";

const CHANNEL = "apertureprism:task:events";
const OTHER_CHANNEL = "apertureprism:task:other";
const opened: LocalEventBusConnection[] = [];

function track(connection: LocalEventBusConnection): LocalEventBusConnection {
  opened.push(connection);
  return connection;
}

async function connected(): Promise<LocalEventBusConnection> {
  const connection = track(new LocalEventBusConnection());
  await connection.connect();
  return connection;
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((connection) => connection.quit()));
});

describe("LocalEventBusConnection", () => {
  it("delivers a published message to every subscriber of the channel", async () => {
    const first = await connected();
    const second = await connected();
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    await first.subscribe(CHANNEL);
    await second.subscribe(CHANNEL);
    first.on("message", firstHandler);
    second.on("message", secondHandler);

    const publisher = await connected();
    await publisher.publish(CHANNEL, "payload");

    expect(firstHandler).toHaveBeenCalledWith(CHANNEL, "payload");
    expect(secondHandler).toHaveBeenCalledWith(CHANNEL, "payload");
  });

  it("stops delivering after unsubscribe", async () => {
    const subscriber = await connected();
    const handler = vi.fn();
    await subscriber.subscribe(CHANNEL);
    subscriber.on("message", handler);
    const publisher = await connected();

    await subscriber.unsubscribe(CHANNEL);
    await publisher.publish(CHANNEL, "ignored");

    expect(handler).not.toHaveBeenCalled();
  });

  it("cleans up subscriptions on quit", async () => {
    const subscriber = await connected();
    const handler = vi.fn();
    await subscriber.subscribe(CHANNEL);
    subscriber.on("message", handler);
    const publisher = await connected();

    await subscriber.quit();
    const delivered = await publisher.publish(CHANNEL, "after-quit");

    expect(handler).not.toHaveBeenCalled();
    expect(delivered).toBe(0);
    expect(subscriber.status).toBe("end");
  });

  it("keeps channels isolated between connections", async () => {
    const first = await connected();
    const second = await connected();
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    await first.subscribe(CHANNEL);
    await second.subscribe(OTHER_CHANNEL);
    first.on("message", firstHandler);
    second.on("message", secondHandler);
    const publisher = await connected();

    await publisher.publish(CHANNEL, "only-first");

    expect(firstHandler).toHaveBeenCalledTimes(1);
    expect(secondHandler).not.toHaveBeenCalled();
  });

  it("returns an independent connection from duplicate()", async () => {
    const base = await connected();
    const duplicated = track(base.duplicate());
    const baseHandler = vi.fn();
    const duplicatedHandler = vi.fn();
    await base.subscribe(CHANNEL);
    await duplicated.connect();
    await duplicated.subscribe(OTHER_CHANNEL);
    base.on("message", baseHandler);
    duplicated.on("message", duplicatedHandler);
    const publisher = await connected();

    await publisher.publish(OTHER_CHANNEL, "duplicate-only");

    expect(duplicatedHandler).toHaveBeenCalledWith(
      OTHER_CHANNEL,
      "duplicate-only",
    );
    expect(baseHandler).not.toHaveBeenCalled();
    expect(duplicated).not.toBe(base);
  });
});
