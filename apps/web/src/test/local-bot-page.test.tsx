/**
 * 本地机器人页面：渲染、协议切换、保存（留空凭据不覆盖）与启停调用。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/Toast";
import { bumpCache } from "../lib/api";
import { LocalBotPanel } from "../pages/LocalBotPage";
import type {
  LocalBotConfigView,
  LocalBotStatusView,
} from "../lib/api/local-bot";

const fetchMock = vi.fn<typeof fetch>();

const baseConfig: LocalBotConfigView = {
  protocol: "onebot11",
  protocolSupported: true,
  unsupportedReason: null,
  supportedProtocols: ["onebot11", "officialqq", "satori", "milky"],
  enabled: false,
  gatewayUrl: "ws://127.0.0.1:3001",
  baseUrl: "",
  selfId: "10001",
  allowedRepositories: [],
  allowedUsers: [],
  officialAppId: "",
  officialIntents: 33554432,
  accessTokenConfigured: true,
  officialAppSecretConfigured: false,
};

const baseStatus: LocalBotStatusView = {
  protocol: "onebot11",
  protocolSupported: true,
  unsupportedReason: null,
  enabled: false,
  state: "disabled",
  connected: false,
  reconnecting: false,
  lastError: null,
  lastEventAt: null,
  lastConnectedAt: null,
  reconnects: 0,
  selfId: "10001",
  gatewayUrl: "ws://127.0.0.1:3001",
};

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type Captured = {
  saved: Record<string, unknown> | null;
  toggled: Record<string, unknown> | null;
};

function installFetch(
  config: LocalBotConfigView,
  status: LocalBotStatusView,
  isAdmin = true,
): Captured {
  const captured: Captured = { saved: null, toggled: null };
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/auth/me") {
      return response({
        login: "local",
        displayName: "本地用户",
        isAdmin,
        isReadOnly: false,
        hasPassword: false,
        authMethod: "bearer",
      });
    }
    if (path === "/bot/config" && method === "GET") return response(config);
    if (path === "/bot/status" && method === "GET") return response(status);
    if (path === "/bot/config" && method === "PUT") {
      captured.saved = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return response({ ...config, ...captured.saved });
    }
    if (path === "/bot/enable") {
      captured.toggled = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return response({ ...status, enabled: false, state: "disabled" });
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  });
  return captured;
}

beforeEach(() => {
  localStorage.clear();
  bumpCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPanel() {
  render(
    <ToastProvider>
      <LocalBotPanel />
    </ToastProvider>,
  );
}

describe("LocalBotPanel", () => {
  it("renders the OneBot fields and the current connection state", async () => {
    installFetch(baseConfig, baseStatus);
    renderPanel();
    expect(await screen.findByLabelText("机器人协议")).toHaveValue("onebot11");
    expect(screen.getByLabelText("网关地址")).toHaveValue(
      "ws://127.0.0.1:3001",
    );
    expect(screen.getByLabelText("访问令牌")).toHaveValue("");
    expect(screen.getByText("已停用")).toBeInTheDocument();
  });

  it("switches to official QQ fields and saves the draft without clearing the secret", async () => {
    const captured = installFetch(baseConfig, baseStatus);
    renderPanel();
    await screen.findByLabelText("机器人协议");

    await userEvent.selectOptions(
      screen.getByLabelText("机器人协议"),
      "officialqq",
    );
    expect(screen.getByLabelText("官方 AppID")).toBeInTheDocument();
    expect(screen.queryByLabelText("访问令牌")).not.toBeInTheDocument();

    await userEvent.type(
      screen.getByLabelText("官方 AppID"),
      "app-123",
    );
    await userEvent.type(
      screen.getByLabelText("官方 AppSecret"),
      "secret-123",
    );
    await userEvent.clear(screen.getByLabelText("网关地址"));
    await userEvent.type(
      screen.getByLabelText("网关地址"),
      "wss://api.sgroup.qq.com/websocket",
    );
    await userEvent.type(
      screen.getByLabelText("允许操作的仓库"),
      "octo/demo",
    );
    await userEvent.click(screen.getByLabelText("启用机器人"));
    await userEvent.click(
      screen.getByRole("button", { name: "保存配置" }),
    );

    await waitFor(() => expect(captured.saved).not.toBeNull());
    expect(captured.saved).toMatchObject({
      protocol: "officialqq",
      enabled: true,
      officialAppId: "app-123",
      officialAppSecret: "secret-123",
      gatewayUrl: "wss://api.sgroup.qq.com/websocket",
      allowedRepositories: ["octo/demo"],
    });
    expect(captured.saved).not.toHaveProperty("accessToken");
  });

  it("posts the disabled state when stopping a running bot", async () => {
    const captured = installFetch(
      { ...baseConfig, enabled: true },
      {
        ...baseStatus,
        enabled: true,
        state: "connected",
        connected: true,
      },
    );
    renderPanel();
    await screen.findByText("已连接");
    await userEvent.click(
      screen.getByRole("button", { name: "停用机器人" }),
    );
    await waitFor(() => expect(captured.toggled).toEqual({ enabled: false }));
  });

  it("hides write actions for non-admins and shows the default-deny note", async () => {
    installFetch(baseConfig, baseStatus, false);
    renderPanel();
    expect(
      await screen.findByText(/默认拒绝：启用前必须配置至少一个允许仓库/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "保存配置" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "启用机器人" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "停用机器人" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("允许用户")).toBeDisabled();
  });
});
