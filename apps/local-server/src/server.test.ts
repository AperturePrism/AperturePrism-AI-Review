import { afterEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalServer } from "./server.js";
import type { LocalServer, LocalServerOptions } from "./server.js";

const DATA_DIR = join(tmpdir(), "aprism-local-server-test");

interface LiveBody {
  ok: boolean;
  runtime: string;
  version: string;
  pid: number;
  uptimeMs: number;
}

function baseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

describe("createLocalServer", () => {
  const servers: LocalServer[] = [];

  function makeServer(overrides: Partial<LocalServerOptions> = {}): LocalServer {
    const server = createLocalServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: DATA_DIR,
      ...overrides,
    });
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it("serves health endpoints, root and JSON 404 over real HTTP", async () => {
    const server = makeServer();
    const { port } = await server.start();
    expect(port).toBeGreaterThan(0);

    const live = await fetch(`${baseUrl(port)}/health/live`);
    expect(live.status).toBe(200);
    const liveBody = (await live.json()) as LiveBody;
    expect(liveBody.ok).toBe(true);
    expect(liveBody.runtime).toBe("local");
    expect(typeof liveBody.version).toBe("string");
    expect(liveBody.pid).toBe(process.pid);
    expect(liveBody.uptimeMs).toBeGreaterThanOrEqual(0);

    const ready = await fetch(`${baseUrl(port)}/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true, checks: { dataDir: true } });

    const root = await fetch(`${baseUrl(port)}/`);
    expect(root.status).toBe(200);
    expect(await root.json()).toEqual({
      name: "AperturePrism local server",
      apiBase: `http://127.0.0.1:${port}`,
    });

    const missing = await fetch(`${baseUrl(port)}/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      status: "error",
      reason: "not_found",
    });
  });

  it("only allows loopback CORS origins and handles OPTIONS", async () => {
    const server = makeServer();
    const { port } = await server.start();

    const loopback = `http://127.0.0.1:${port}`;
    const localhost = `http://localhost:${port}`;

    const fromLoopback = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: loopback },
    });
    expect(fromLoopback.headers.get("access-control-allow-origin")).toBe(
      loopback,
    );

    const fromLocalhost = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: localhost },
    });
    expect(fromLocalhost.headers.get("access-control-allow-origin")).toBe(
      localhost,
    );

    const fromEvil = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: "http://evil.example" },
    });
    expect(fromEvil.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await fetch(`${baseUrl(port)}/health/live`, {
      method: "OPTIONS",
      headers: { origin: loopback },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(loopback);
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "GET",
    );

    const forbiddenPreflight = await fetch(`${baseUrl(port)}/health/live`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example" },
    });
    expect(forbiddenPreflight.status).toBe(403);
    expect(
      forbiddenPreflight.headers.get("access-control-allow-origin"),
    ).toBeNull();
  });

  it("moves to the next port when the configured port is taken", async () => {
    const first = makeServer();
    const { port } = await first.start();

    const second = makeServer({ port });
    const result = await second.start();
    expect(result.port).toBeGreaterThan(port);
  });

  it("releases the port after close", async () => {
    const first = makeServer();
    const { port } = await first.start();
    await first.close();

    const second = makeServer({ port });
    const result = await second.start();
    expect(result.port).toBe(port);
  });
});
