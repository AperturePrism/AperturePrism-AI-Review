import { describe, expect, it } from "vitest";
import { parseScanDailyTime, scanDailyDue } from "./scan-schedule.js";

const at = (h: number, m = 0) => new Date(2026, 11, 26, h, m);

describe("scan daily time", () => {
  it("只接受 HH:MM", () => {
    expect(parseScanDailyTime("02:30")).toBe("02:30");
    expect(parseScanDailyTime(" 23:59 ")).toBe("23:59");
    for (const bad of ["24:00", "2:30", "", "abc", null, 5])
      expect(parseScanDailyTime(bad)).toBeNull();
  });
  it("未设置时不限制", () => {
    expect(scanDailyDue(at(1), null, at(0))).toBe(true);
  });
  it("没到时刻不扫描，过了时刻且今天没扫过才扫描", () => {
    expect(scanDailyDue(at(1, 59), "02:00", null)).toBe(false);
    expect(scanDailyDue(at(2), "02:00", null)).toBe(true);
    expect(scanDailyDue(at(5), "02:00", new Date(2026, 11, 25, 2, 1))).toBe(true);
    expect(scanDailyDue(at(5), "02:00", at(2, 1))).toBe(false);
  });
});
