import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { createLocalServer } from "./server.js";

const DATA_DIR = join(tmpdir(), "aprism-local-server-auth-test");

function baseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** 用原始 TCP 发请求：fetch 无法伪造 Host 头。 */
function rawRequest(port: number, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET /health/live HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      );
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
    socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
  });
}

describe("createLocalServer 安全边界", () => {
  it("配置 token 后除 /health/live 外都要求 Bearer", async () => {
    const server = createLocalServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: DATA_DIR,
      token: "secret-token",
    });
    const { port } = await server.start();
    try {
      expect((await fetch(`${baseUrl(port)}/health/live`)).status).toBe(200);

      const denied = await fetch(`${baseUrl(port)}/`);
      expect(denied.status).toBe(401);

      const allowed = await fetch(`${baseUrl(port)}/`, {
        headers: { authorization: "Bearer secret-token" },
      });
      expect(allowed.status).toBe(200);

      const wrong = await fetch(`${baseUrl(port)}/`, {
        headers: { authorization: "Bearer wrong-token" },
      });
      expect(wrong.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("Host 不是回环地址时返回 403（防 DNS rebinding）", async () => {
    const server = createLocalServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: DATA_DIR,
    });
    const { port } = await server.start();
    try {
      const rebound = await rawRequest(port, `evil.example:${port}`);
      expect(rebound.startsWith("HTTP/1.1 403")).toBe(true);

      const loopback = await rawRequest(port, `127.0.0.1:${port}`);
      expect(loopback.startsWith("HTTP/1.1 200")).toBe(true);
    } finally {
      await server.close();
    }
  });
});
