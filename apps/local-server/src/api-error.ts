/**
 * 本地 API 的统一业务错误：server 只按 status/reason 映射 RFC 风格错误体。
 * 错误信息用于 reason 字段，不得包含凭据或上游响应正文。
 */
export class LocalApiError extends Error {
  readonly status: number;
  readonly reason: string;
  /** 给人看的具体原因（如非法设置值），不得包含凭据或上游响应正文。 */
  readonly detail: string | undefined;

  constructor(status: number, reason: string, detail?: string) {
    super(reason);
    this.name = "LocalApiError";
    this.status = status;
    this.reason = reason;
    this.detail = detail;
  }
}
