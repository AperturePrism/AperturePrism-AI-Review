import { SlidersIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/analysis", label: "分析设置", group: "data", order: 42, icon: PageIcon, render: () => <AnalysisSettingsPage /> }];

import { navigate } from "../hooks/useHash";
import { isLocalRuntime } from "../lib/api-base";
import { SettingsSection } from "../components/SettingsSection";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";

/** Issue / PR 分析行为的全局默认，单一归属。仓库级覆盖在「已安装仓库」页。 */
export function AnalysisSettingsPage() {
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="分析设置" description="Issue 分析与 PR 审查的全局默认行为" />

      <Card>
        <CardHeader><CardTitle>审核规则</CardTitle></CardHeader>
        <CardBody className="flex flex-col items-start gap-3">
          <p className="text-xs leading-relaxed text-muted">
            全局审核规则、文件与链接导入，以及仓库规则默认开关已集中到「审核规则」页管理。
          </p>
          <Button onClick={() => navigate("/repo-rules")}>前往「审核规则」</Button>
        </CardBody>
      </Card>

      <SettingsSection
        keys={[
          "spam_handling",
          "issue_auto_assign",
          "issue_assignee",
          "issue_rewrite_title",
          "issue_deep_analysis",
          "issue_use_unified_sections",
          "issue_vision_enabled",
          "issue_reanalyze_min_change",
          "issue_prompt_version",
          "issue_prompt_mode",
          "issue_result_sections",
          "issue_result_sections_bug",
          "issue_result_sections_feature",
        ]}
        title="Issue 分析"
        desc="此处为全部 Issue 分析项的全局默认，一处配置、所有仓库生效；如需某一仓库单独覆盖，可在「已安装仓库」页针对该仓库调整"
      />

      <SettingsSection
        keys={[
          "pr_check_run",
          "pr_auto_review",
          "pr_auto_merge_enabled",
          "pr_auto_merge_method",
          "pr_auto_merge_required_checks",
          ...(isLocalRuntime() ? ["auto_fix_enabled"] : []),
        ]}
        title="PR 审查"
        desc="审查结果如何回写到 Pull Request；自动合并为全局默认，可在「已安装仓库」页按仓库覆盖"
      />

      <Card>
        <CardHeader className="justify-between gap-3">
          <CardTitle>仓库级覆盖</CardTitle>
          <span className="text-xs text-faint">按仓库粒度</span>
        </CardHeader>
        <CardBody className="flex flex-col items-start gap-3">
          <p className="text-xs leading-relaxed text-muted">
            协作仓库可能需要不同的行为（例如不自动改标题、不自动指派）。在「已安装仓库」页打开某个仓库的「分析设置」即可单独覆盖，未覆盖时跟随上面的全局默认。
          </p>
          <Button onClick={() => navigate("/repos")}>前往「已安装仓库」</Button>
        </CardBody>
      </Card>
    </div>
  );
}
