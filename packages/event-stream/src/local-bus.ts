/**
 * 进程内事件总线：local 单机模式替代 Redis pub/sub。
 * 与 ioredis 使用到的子集保持一致（duplicate/connect/subscribe/publish/on/quit），
 * 让上层事件流无需区分传输实现。
 */

export type LocalBusStatus = "wait" | "ready" | "end";

export type LocalBusMessageHandler = (channel: string, message: string) => void;

export type LocalBusErrorHandler = (error: Error) => void;

/** 每个连接独立维护订阅与回调，publish 只投递给订阅了该频道的连接。 */
type BusConnection = {
  channels: Set<string>;
  messageHandlers: Set<LocalBusMessageHandler>;
  errorHandlers: Set<LocalBusErrorHandler>;
  status: LocalBusStatus;
};

/** 模块级共享 hub：channel → 订阅连接集合；仅存在于当前进程内。 */
const hub = new Map<string, Set<BusConnection>>();

function detach(connection: BusConnection): void {
  for (const channel of [...connection.channels]) {
    const subscribers = hub.get(channel);
    if (!subscribers) continue;
    subscribers.delete(connection);
    if (subscribers.size === 0) hub.delete(channel);
  }
  connection.channels.clear();
  connection.messageHandlers.clear();
  connection.errorHandlers.clear();
}

export class LocalEventBusConnection {
  private readonly connection: BusConnection = {
    channels: new Set(),
    messageHandlers: new Set(),
    errorHandlers: new Set(),
    status: "wait",
  };

  get status(): LocalBusStatus {
    return this.connection.status;
  }

  /** 每个 duplicate() 都是独立连接，互不共享订阅和回调。 */
  duplicate(): LocalEventBusConnection {
    return new LocalEventBusConnection();
  }

  async connect(): Promise<void> {
    this.connection.status = "ready";
  }

  async subscribe(channel: string): Promise<void> {
    this.connection.channels.add(channel);
    let subscribers = hub.get(channel);
    if (!subscribers) {
      subscribers = new Set();
      hub.set(channel, subscribers);
    }
    subscribers.add(this.connection);
  }

  async unsubscribe(channel: string): Promise<void> {
    this.connection.channels.delete(channel);
    const subscribers = hub.get(channel);
    if (!subscribers) return;
    subscribers.delete(this.connection);
    if (subscribers.size === 0) hub.delete(channel);
  }

  /** 同步投递给当前进程内所有订阅者；返回收到的连接数。 */
  async publish(channel: string, message: string): Promise<number> {
    const subscribers = hub.get(channel);
    if (!subscribers) return 0;
    let delivered = 0;
    // 快照避免回调中 unsubscribe 修改集合导致遍历跳过连接。
    for (const connection of [...subscribers]) {
      if (connection.status === "end") continue;
      for (const handler of [...connection.messageHandlers])
        handler(channel, message);
      delivered += 1;
    }
    return delivered;
  }

  on(event: "message", handler: LocalBusMessageHandler): this;
  on(event: "error", handler: LocalBusErrorHandler): this;
  on(
    event: "message" | "error",
    handler: LocalBusMessageHandler | LocalBusErrorHandler,
  ): this {
    if (event === "message") {
      this.connection.messageHandlers.add(handler as LocalBusMessageHandler);
    } else {
      this.connection.errorHandlers.add(handler as LocalBusErrorHandler);
    }
    return this;
  }

  async quit(): Promise<void> {
    detach(this.connection);
    this.connection.status = "end";
  }

  disconnect(): void {
    detach(this.connection);
    this.connection.status = "end";
  }
}
