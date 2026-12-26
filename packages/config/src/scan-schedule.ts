/**
 * 定时扫描的每日时刻：设置为 "HH:MM"（服务所在机器的本地时间）后，每个仓库每天
 * 在该时刻之后扫描一次；留空则沿用各仓库的间隔分钟数。
 * 调用：scanDailyDue(new Date(), parseScanDailyTime(raw), lastRunAt)
 */

/** 只接受 00:00 到 23:59；其他输入一律视为未设置。 */
export function parseScanDailyTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(raw.trim());
  return match ? `${match[1]}:${match[2]}` : null;
}

/** 未设置每日时刻时不限制，由调用方按间隔判断；设置后每天只在时刻之后扫一次。 */
export function scanDailyDue(
  now: Date,
  dailyTime: string | null,
  lastRunAt: Date | null,
): boolean {
  if (dailyTime === null) return true;
  const [hours, minutes] = dailyTime.split(":").map(Number) as [number, number];
  const slot = new Date(now);
  slot.setHours(hours, minutes, 0, 0);
  if (now.getTime() < slot.getTime()) return false;
  return lastRunAt === null || lastRunAt.getTime() < slot.getTime();
}
