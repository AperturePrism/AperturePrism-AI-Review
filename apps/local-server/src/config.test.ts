import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LOCAL_SERVER_PORT,
  resolveLocalServerConfig,
} from "./config.js";

describe("resolveLocalServerConfig", () => {
  it("uses defaults when nothing is configured", () => {
    const config = resolveLocalServerConfig({});
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(DEFAULT_LOCAL_SERVER_PORT);
    expect(config.dataDir).toBe(join(homedir(), ".apertureprism"));
  });

  it("reads AP_PORT and AP_DATA_DIR", () => {
    const config = resolveLocalServerConfig({
      AP_PORT: "37905",
      AP_DATA_DIR: "/tmp/aprism-data",
    });
    expect(config.port).toBe(37905);
    expect(config.dataDir).toBe("/tmp/aprism-data");
  });

  it("prefers AP_PORT over LOCAL_SERVER_PORT", () => {
    expect(
      resolveLocalServerConfig({ AP_PORT: "38000", LOCAL_SERVER_PORT: "39000" })
        .port,
    ).toBe(38000);
    expect(resolveLocalServerConfig({ LOCAL_SERVER_PORT: "39000" }).port).toBe(
      39000,
    );
  });

  it("allows port 0 for tests", () => {
    expect(resolveLocalServerConfig({ AP_PORT: "0" }).port).toBe(0);
  });

  it("does not let the host be overridden", () => {
    expect(
      resolveLocalServerConfig({ AP_HOST: "0.0.0.0", HOST: "0.0.0.0" }).host,
    ).toBe("127.0.0.1");
  });

  it("rejects malformed ports", () => {
    for (const value of ["abc", "-1", "65536", "1.5", "37901x"]) {
      expect(() => resolveLocalServerConfig({ AP_PORT: value })).toThrow();
    }
  });

  it("uses default worker intervals", () => {
    expect(resolveLocalServerConfig({}).intervals).toEqual({
      analysis: 5000,
      scan: 60000,
      index: 300000,
    });
  });

  it("overrides worker intervals from env", () => {
    expect(
      resolveLocalServerConfig({
        AP_ANALYSIS_INTERVAL_MS: "1000",
        AP_SCAN_INTERVAL_MS: "2000",
        AP_INDEX_INTERVAL_MS: "3000",
      }).intervals,
    ).toEqual({ analysis: 1000, scan: 2000, index: 3000 });
  });

  it("rejects invalid worker intervals", () => {
    for (const value of ["0", "-1", "1.5", "abc", "999999999999999999999"]) {
      expect(() =>
        resolveLocalServerConfig({ AP_ANALYSIS_INTERVAL_MS: value }),
      ).toThrow();
      expect(() =>
        resolveLocalServerConfig({ AP_SCAN_INTERVAL_MS: value }),
      ).toThrow();
      expect(() =>
        resolveLocalServerConfig({ AP_INDEX_INTERVAL_MS: value }),
      ).toThrow();
    }
  });
});
