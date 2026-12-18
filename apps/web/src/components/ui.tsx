import type { ReactNode } from "react";
import { Badge, type Tone } from "../ui/badge";
import { Empty, ErrorPanel, LoadingRows } from "../ui/states";

export { Empty, ErrorPanel, LoadingRows };

/** JSON 词法高亮：匹配字符串(含 key)、布尔/null、数字；避免 dangerouslySetInnerHTML。 */
const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

export function JsonBlock({ data }: { data: unknown }) {
  const text = JSON.stringify(data, null, 2) ?? "";
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = JSON_TOKEN_RE.exec(text)) !== null) {
    const [full, str, colon] = match;
    if (match.index > last) nodes.push(text.slice(last, match.index));
    if (str) {
      if (colon) {
        nodes.push(
          <span key={key++} className="text-[color:var(--j-key)]">
            {str}
          </span>,
        );
        nodes.push(
          <span key={key++} className="text-faint">
            :
          </span>,
        );
      } else {
        nodes.push(
          <span key={key++} className="text-[color:var(--j-str)]">
            {str}
          </span>,
        );
      }
    } else if (full === "true" || full === "false" || full === "null") {
      nodes.push(
        <span key={key++} className="text-[color:var(--j-bool)]">
          {full}
        </span>,
      );
    } else {
      nodes.push(
        <span key={key++} className="text-[color:var(--j-num)]">
          {full}
        </span>,
      );
    }
    last = match.index + full.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return (
    <pre className="overflow-x-auto rounded-lg border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-muted">
      {nodes}
    </pre>
  );
}

export function StatusPill({ status }: { status: string }) {
  const tone: Record<string, Tone> = {
    running: "info",
    leased: "info",
    publishing: "violet",
    queued: "warn",
    completed: "ok",
    failed: "err",
    retry_wait: "violet",
    canceled: "neutral",
  };
  return <Badge tone={tone[status] ?? "neutral"}>{status}</Badge>;
}

export function TypeChip({ type }: { type: string }) {
  const tone: Tone = type === "repository_index" ? "violet" : type === "pr_review" ? "violet" : "info";
  return <Badge tone={tone} className="rounded-md">{TYPE_LABEL[type] ?? type}</Badge>;
}

export const TYPE_LABEL: Record<string, string> = {
  issue_analysis: "Issue",
  pr_review: "PR",
  repository_index: "索引",
};

/** Pill for severity S0-S3 / unknown. */
export function SeverityPill({ value }: { value: string }) {
  const k = (value || "").toLowerCase();
  const tone: Tone = k === "s0" || k === "s1" || k === "critical" || k === "high" ? "err" : k === "s2" || k === "medium" ? "warn" : k === "s3" || k === "low" ? "info" : "neutral";
  return <Badge tone={tone}>{value}</Badge>;
}

export function PriorityPill({ value }: { value: string }) {
  const k = (value || "").toLowerCase();
  const tone: Tone = k === "p0" || k === "p1" ? "err" : k === "p2" ? "warn" : k === "p3" ? "info" : "neutral";
  return <Badge tone={tone}>{value}</Badge>;
}

export function QualityPill({ value }: { value: string }) {
  const tone: Tone = /\b(high|good|complete)\b/i.test(value) ? "ok" : /\b(low|poor)\b/i.test(value) ? "err" : "info";
  return <Badge tone={tone}>{value}</Badge>;
}

/** Compact human time, relative for <1h else absolute. */
export function timeAgo(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diff = Date.now() - d.getTime();
  if (diff < 0) return d.toLocaleString();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function shortText(value: string, max = 12): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
