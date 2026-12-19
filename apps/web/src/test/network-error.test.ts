import { describe, expect, it } from "vitest";
import { friendlyNetworkMessage, isNetworkError, isTransientUnavailable } from "../lib/network-error";

describe("network error classification", () => {
  it("recognizes browser fetch failures as network errors", () => {
    for (const message of [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
      "Load failed",
      "fetch failed",
      "net::ERR_CONNECTION_REFUSED",
    ]) {
      expect(isNetworkError(new TypeError(message))).toBe(true);
      expect(isTransientUnavailable(new Error(message))).toBe(true);
    }
    expect(isNetworkError(new Error("update apply 403"))).toBe(false);
    expect(isNetworkError(new Error("registry_unreachable"))).toBe(false);
  });

  it("treats gateway 502/503/504 as transient unavailable", () => {
    expect(isTransientUnavailable(new Error("request failed with 503"))).toBe(true);
    expect(isTransientUnavailable(new Error("更新请求失败（HTTP 502）"))).toBe(true);
    expect(isTransientUnavailable(new Error("update apply 409"))).toBe(false);
    expect(isTransientUnavailable(new Error("服务暂时不可达，可能正在重启，请稍后重试"))).toBe(true);
  });

  it("maps raw errors to readable Chinese without leaking English browser text", () => {
    expect(friendlyNetworkMessage(new TypeError("Failed to fetch"), "检查更新失败"))
      .toBe("服务暂时不可达，可能正在重启，请稍后重试");
    expect(friendlyNetworkMessage(new Error("request failed with 500"), "检查更新失败"))
      .toBe("检查更新失败");
    expect(friendlyNetworkMessage(new Error("需要管理员权限（403）"), "更新失败"))
      .toBe("需要管理员权限（403）");
    expect(friendlyNetworkMessage(undefined, "更新失败")).toBe("更新失败");
  });
});