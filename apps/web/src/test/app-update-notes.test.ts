import { describe, expect, it } from "vitest";
import { plainNotes } from "../components/AppUpdatePanel";

describe("plainNotes", () => {
  it("strips markdown marks from release notes", () => {
    const raw = "## 更新\n- **Android**: `app-arm64-debug.apk` (推荐)\n> 提示：[详情](https://x.y)\n```\ncode\n```";
    const text = plainNotes(raw);
    expect(text).not.toMatch(/[*`>#]|\]\(/);
    expect(text).toContain("Android: app-arm64-debug.apk (推荐)");
    expect(text).toContain("提示：详情");
  });
});
