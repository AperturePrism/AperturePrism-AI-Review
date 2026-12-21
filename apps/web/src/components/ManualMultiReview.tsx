/**
 * 单机模式（APP 内嵌本地服务）的多选审查：勾选同一仓库的多个对象，
 * 逐个加入本地审查队列。服务器模式用持久批次（ManualReviewBatch），
 * 单机模式没有批次 worker，直接走 `/tasks/manual` 才不会创建永远不执行的批次。
 */
import { useEffect, useState } from "react";
import type { RepoSubjectItem } from "../lib/api/repository";
import {
  MAX_MANUAL_REVIEW_BATCH_ITEMS,
  type ManualReviewType,
} from "../lib/api/review-batch";
import { triggerManualTask } from "../lib/api/task";
import { explainUnknown } from "../lib/errors";
import { useToast } from "./Toast";

type Failure = { number: number; message: string };

export function ManualMultiReview({
  repository,
  type,
  subjects,
  loading,
  listError,
  disabled = false,
  onBusyChange,
}: {
  repository: string;
  type: ManualReviewType;
  subjects: RepoSubjectItem[];
  loading: boolean;
  listError: string | null;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const toast = useToast();
  const [selection, setSelection] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<Failure[]>([]);
  const scope = `${repository}:${type}`;
  const [selectionScope, setSelectionScope] = useState(scope);
  const selected = selectionScope === scope ? selection : new Set<number>();
  const available = [
    ...new Map(
      subjects
        .filter((item) => Number.isSafeInteger(item.number) && item.number > 0)
        .map((item) => [item.number, item]),
    ).values(),
  ].slice(0, MAX_MANUAL_REVIEW_BATCH_ITEMS);
  const noun = type === "issue" ? "Issue" : "PR";

  useEffect(() => {
    setSelection(new Set());
    setSelectionScope(scope);
    setError(null);
    setFailures([]);
  }, [scope]);

  const changeBusy = (value: boolean) => {
    setBusy(value);
    onBusyChange?.(value);
  };

  const submit = async () => {
    if (!repository || selected.size === 0 || busy || disabled) return;
    const numbers = [...selected].sort((left, right) => left - right);
    changeBusy(true);
    setError(null);
    setFailures([]);
    let created = 0;
    let duplicate = 0;
    const failed: Failure[] = [];
    // 逐个入队：本地队列按对象去重，某个对象失败不影响其余对象。
    for (const number of numbers) {
      try {
        const result = await triggerManualTask({
          type,
          repositoryFullName: repository,
          subjectNumber: number,
        });
        if (result.outcome === "duplicate") duplicate += 1;
        else created += 1;
      } catch (reason) {
        failed.push({ number, message: explainUnknown(reason) });
      }
    }
    const parts: string[] = [];
    if (created > 0) parts.push(`新创建 ${created} 个`);
    if (duplicate > 0) parts.push(`已在队列或已审查 ${duplicate} 个`);
    if (failed.length === 0) {
      toast.success(`已加入审查队列：${parts.join("、")}`);
      setSelection(new Set());
    } else {
      const detail = failed
        .slice(0, 3)
        .map((item) => `#${item.number} ${item.message}`)
        .join("；");
      setError(
        `已成功 ${parts.length > 0 ? parts.join("、") : 0} 个，失败 ${failed.length} 个：${detail}${
          failed.length > 3 ? "…" : ""
        }`,
      );
      // 只保留失败项的勾选，方便直接重试。
      setSelectionScope(scope);
      setSelection(new Set(failed.map((item) => item.number)));
    }
    setFailures(failed);
    changeBusy(false);
  };

  return (
    <div className="mt-4 border-t border-line pt-4">
      <h3 className="text-sm font-semibold text-text">多选审查</h3>
      <p className="mt-1 text-xs leading-relaxed text-faint">
        勾选同一仓库的多个 {noun}，一次性加入审查队列。每个对象单独排队，
        关闭页面也会继续执行。
      </p>
      {!repository ? (
        <p className="mt-2 text-xs text-faint">请先选择仓库。</p>
      ) : loading ? (
        <p className="mt-2 text-xs text-faint" role="status">
          正在加载可选对象…
        </p>
      ) : listError ? (
        <p className="mt-2 text-xs text-err" role="alert">
          无法读取可选对象：{listError}
        </p>
      ) : available.length === 0 ? (
        <p className="mt-2 text-xs text-faint">
          当前列表没有可选的 {noun}，仍可在上方输入单个编号。
        </p>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface-2 px-3 text-[13px] font-medium text-text transition-colors hover:border-line-strong hover:bg-raised disabled:pointer-events-none disabled:opacity-50"
              disabled={busy || disabled}
              onClick={() => {
                setSelectionScope(scope);
                setSelection(new Set(available.map((item) => item.number)));
              }}
            >
              选择当前列表
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface-2 px-3 text-[13px] font-medium text-text transition-colors hover:border-line-strong hover:bg-raised disabled:pointer-events-none disabled:opacity-50"
              disabled={busy || disabled || selected.size === 0}
              onClick={() => setSelection(new Set())}
            >
              清空选择
            </button>
            <span className="text-xs text-faint">
              已选 {selected.size} / {MAX_MANUAL_REVIEW_BATCH_ITEMS}
            </span>
          </div>
          <div
            className="mt-2 flex flex-col gap-2 overflow-y-auto py-1"
            style={{ maxHeight: 280 }}
            role="group"
            aria-label={`选择多个 ${noun}`}
          >
            {available.map((item) => (
              <label
                key={item.number}
                className="flex items-start gap-2.5 rounded-lg border border-line px-2.5 py-2 text-[13px] text-text"
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-accent"
                  checked={selected.has(item.number)}
                  disabled={busy || disabled}
                  aria-label={`选择 ${noun} #${item.number}`}
                  onChange={(event) => {
                    setSelectionScope(scope);
                    const next = new Set(selected);
                    if (event.target.checked) next.add(item.number);
                    else next.delete(item.number);
                    setSelection(next);
                  }}
                />
                <span>
                  <strong>#{item.number}</strong> {item.title}
                </span>
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-accent px-3 text-[13px] font-medium text-accent-fg transition-colors hover:bg-accent/90 disabled:pointer-events-none disabled:opacity-50"
              disabled={busy || disabled || selected.size === 0}
              onClick={() => void submit()}
            >
              {busy ? "提交中…" : `审查选中的 ${selected.size} 项`}
            </button>
          </div>
        </>
      )}
      {error ? (
        <p className="mt-2 text-xs text-err" role="alert">
          {error}
        </p>
      ) : null}
      {failures.length > 0 ? (
        <p className="mt-1 text-[11px] leading-relaxed text-faint">
          失败对象保持勾选，可直接再次点「审查选中的 N 项」重试。
        </p>
      ) : null}
    </div>
  );
}
