/**
 * 网络层 / 网关临时不可用的识别与文案统一。
 *
 * 浏览器在请求发不出去、或连接被掐断时抛的是 TypeError（message 形如
 * "Failed to fetch" / "NetworkError when attempting to fetch resource." /
 * "Load failed"），网关在容器重建时则会回 502/503/504。
 * 在线更新期间 api/web 容器会被重建，但页面本身并没有离开 —— 这不是用户的网络断了，
 * 直接把原始英文弹出来会让用户以为"网络错误"。这里统一识别并转成中文提示。
 */
const NETWORK_ERROR_PATTERN =
  /failed to fetch|networkerror|network error|load failed|fetch failed|connection (?:reset|refused|closed)|net::err_|socket (?:closed|hang up)|err_connection/i;
const TRANSIENT_STATUS_PATTERN = /\b(?:502|503|504)\b|服务暂时不可达/;
const BARE_STATUS_PATTERN = /^request failed with \d+$/;

export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true; // fetch 在传输层失败时统一是 TypeError
  if (error instanceof DOMException) return error.name === "NetworkError";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return NETWORK_ERROR_PATTERN.test(message);
}

/** 请求失败是否源于服务/网关临时不可用（重建中、刚重启、还没就绪）。 */
export function isTransientUnavailable(error: unknown): boolean {
  if (isNetworkError(error)) return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return TRANSIENT_STATUS_PATTERN.test(message);
}

/**
 * 把底层异常转成用户能看懂的中文：
 * - 网络层失败或 502/503/504 → 统一的"服务暂时不可达，可能正在重启"；
 * - 只有 `request failed with 500` 之类裸状态码 → 使用场景兜底文案；
 * - 其余（已本地化的报错）原样保留。
 */
export function friendlyNetworkMessage(
  error: unknown,
  fallback: string,
  unavailableMessage = "服务暂时不可达，可能正在重启，请稍后重试",
): string {
  if (isTransientUnavailable(error)) return unavailableMessage;
  const message = error instanceof Error ? error.message.trim() : "";
  if (!message || BARE_STATUS_PATTERN.test(message)) return fallback;
  return message;
}