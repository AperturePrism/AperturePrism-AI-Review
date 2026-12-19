import { describe, expect, it } from "vitest";
import { formatProgress } from "../lib/download-progress";

describe("formatProgress", () => {
  it("describes each stage of a download", () => {
    expect(formatProgress(null)).toBe("正在准备下载…");
    expect(formatProgress({ active: true, received: 5 * 1048576, total: null })).toBe("已下载 5.0 MB");
    expect(formatProgress({ active: true, received: 10 * 1048576, total: 40 * 1048576 })).toBe(
      "已下载 10.0 / 40.0 MB（25%）",
    );
  });
});
