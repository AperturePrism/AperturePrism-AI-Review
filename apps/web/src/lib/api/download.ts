/**
 * 附件下载的公共处理：解析 Content-Disposition 文件名并触发浏览器保存。
 * 备份下载与 SARIF 导出共用，避免两处各写一套 blob 逻辑。
 */

/** 从 Content-Disposition 中取出文件名；缺失或非法时回落到 fallback。 */
export function attachmentFileName(
  header: string | null,
  fallback: string,
): string {
  if (!header) return fallback;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      // 编码非法时继续尝试普通 filename。
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  const name = plain?.[1]?.trim();
  return name && name.length > 0 ? name : fallback;
}

/** 用临时 <a download> 保存 Blob，避免再发一次请求。 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 立即回收会让部分浏览器取消下载，延后释放。
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
