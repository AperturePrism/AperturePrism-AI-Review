import { DownloadIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本地单机模式的数据导出页（SARIF 2.1.0）。 */
export const consolePages: ConsolePage[] = [
  {
    path: "/exports",
    label: "数据导出",
    group: "data",
    order: 62,
    icon: PageIcon,
    render: () => <LocalExportsPage />,
  },
];

import { useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { useToast } from "../components/Toast";
import { authHeaders, notifyUnauthorized } from "../lib/auth";
import { isLocalRuntime } from "../lib/api-base";
import { attachmentFileName, saveBlob } from "../lib/api/download";

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * 把本机已持久化的 PR 审查结果导出为 SARIF 2.1.0。
 * 单条结果的导出在「PR 审查」页的结果卡片上（文件名带 owner-repo-pr-number）。
 */
export function LocalExportsPage() {
  const local = isLocalRuntime();
  const toast = useToast();
  const [repository, setRepository] = useState("");
  const [limit, setLimit] = useState("1000");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const exportSarif = async (event: FormEvent) => {
    event.preventDefault();
    const repo = repository.trim();
    if (repo !== "" && !REPOSITORY_PATTERN.test(repo)) {
      setError("仓库需为 owner/name 形式");
      return;
    }
    const parsedLimit = Number(limit.trim());
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 5000) {
      setError("条数需为 1-5000 的整数");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        type: "pr",
        format: "sarif",
        limit: String(parsedLimit),
      });
      if (repo !== "") params.set("repository", repo);
      const response = await fetch(`/exports/results?${params.toString()}`, {
        headers: { accept: "application/sarif+json", ...authHeaders() },
      });
      if (response.status === 401) {
        notifyUnauthorized();
        throw new Error("unauthorized");
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          reason?: string;
          detail?: string;
        };
        throw new Error(
          body.detail ?? body.reason ?? `导出失败（${response.status}）`,
        );
      }
      const findings = response.headers.get("x-findings") ?? "?";
      saveBlob(
        await response.blob(),
        attachmentFileName(
          response.headers.get("content-disposition"),
          "aperture-pr-results.sarif",
        ),
      );
      toast.success(`已导出 SARIF（${findings} 条发现）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "导出失败");
    } finally {
      setBusy(false);
    }
  };

  if (!local) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          title="数据导出"
          description="导出本机分析结果；服务器模式的工作台支持同样的 SARIF 报告。"
        />
        <Card>
          <CardBody>
            <p className="text-[13px] text-faint">
              本页仅 APP 内嵌本地服务模式可用；服务器模式的工作台支持同样的 SARIF 报告。
            </p>
          </CardBody>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="数据导出"
        description="将本机已持久化的 PR 审查发现导出为 SARIF 2.1.0，可直接上传到 GitHub Code Scanning。"
      />

      <Card>
        <CardHeader><CardTitle>SARIF 导出</CardTitle></CardHeader>
        <CardBody>
          <form className="flex max-w-md flex-col gap-3" onSubmit={exportSarif}>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="sarif-repository" className="text-xs font-medium text-muted">
                仓库（可选，owner/name）
              </label>
              <Input
                id="sarif-repository"
                type="text"
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
                placeholder="留空导出全部仓库"
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="sarif-limit" className="text-xs font-medium text-muted">
                条数上限
              </label>
              <Input
                id="sarif-limit"
                type="number"
                min={1}
                max={5000}
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
              />
            </div>
            {error ? (
              <p role="alert" className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err">
                {error}
              </p>
            ) : null}
            <div>
              <Button variant="primary" type="submit" disabled={busy}>
                <Download className="size-3.5" aria-hidden="true" />
                {busy ? "导出中…" : "导出 SARIF"}
              </Button>
            </div>
          </form>
          <p className="mt-3 text-xs leading-relaxed text-faint">
            单条 PR 结果的 SARIF（文件名 owner-repo-pr-number.sarif.json）可在「PR 审查」页的结果卡片上导出。
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
