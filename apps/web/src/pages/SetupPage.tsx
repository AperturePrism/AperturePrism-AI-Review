import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchModels,
  fetchSetupStatus,
  genWebhookSecret,
  saveEmbedding,
  saveOAuth,
  saveProvider,
  setupInit,
  type SetupInitResult,
  type SetupStatus,
} from "../lib/api";
import { navigate } from "../hooks/useHash";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input, Select } from "../ui/input";
import { NoticeBanner } from "../ui/notice-banner";
import { CheckCircle2, Settings2, RefreshCw, XCircle } from "lucide-react";

const STEPS = [
  "欢迎",
  "环境检测",
  "LLM 模型接入",
  "Embedding 接入",
  "GitHub 接入",
  "一键初始化",
  "完成",
] as const;

export function SetupPage() {
  const [step, setStep] = useState(0);
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [initResult, setInitResult] = useState<SetupInitResult | null>(null);
  const [busy, setBusy] = useState(false);
  // Captured from /setup/status while uninitialized; after init the API stops
  // exposing it, so keep the value locally to display on the completion page.
  const [webuiToken, setWebuiToken] = useState<string>("");

  const check = useCallback(() => {
    setError(null);
    fetchSetupStatus()
      .then((s) => {
        setStatus(s);
        if (s.webuiToken) setWebuiToken(s.webuiToken);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "检测失败"));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const runInit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await setupInit();
      setInitResult(result);
      setStep(STEPS.length - 1);
      const fresh = await fetchSetupStatus();
      setStatus(fresh);
      if (fresh.webuiToken) setWebuiToken(fresh.webuiToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : "初始化失败");
    } finally {
      setBusy(false);
    }
  };

  /* ---------- LLM provider form ---------- */
  const [llmProvider, setLlmProvider] = useState("newapi");
  const [llmBaseUrl, setLlmBaseUrl] = useState("");
  const [llmApiKey, setLlmApiKey] = useState("");
  const [llmModel, setLlmModel] = useState("");
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [llmBusy, setLlmBusy] = useState(false);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmMsg, setLlmMsg] = useState<string | null>(null);

  const fetchLlmModels = async () => {
    if (!llmBaseUrl || !llmApiKey) {
      setLlmMsg("请先填写 Base URL 和 API Key 再拉取模型列表");
      return;
    }
    setLlmBusy(true);
    setLlmMsg(null);
    try {
      const models = await fetchModels(llmBaseUrl, llmApiKey);
      setLlmModels(models);
      setLlmMsg(models.length > 0 ? `拉取到 ${models.length} 个模型` : "该端点未返回模型列表");
      if (models.length > 0 && !llmModel) setLlmModel(models[0]!);
    } catch (err) {
      setLlmMsg(err instanceof Error ? err.message : "拉取模型列表失败");
    } finally {
      setLlmBusy(false);
    }
  };

  const saveLlm = async () => {
    if (!llmProvider || !llmBaseUrl || !llmApiKey || !llmModel) {
      setLlmMsg("请完整填写提供商名称、Base URL、API Key 和模型");
      return;
    }
    setLlmSaving(true);
    setLlmMsg(null);
    try {
      const r = await saveProvider({
        provider: llmProvider,
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        model: llmModel,
      });
      setLlmMsg(`已保存 ${r.provider}/${r.accountName}（${r.model}），已写入 ${r.policiesUpdated} 个角色策略`);
      await check();
    } catch (err) {
      setLlmMsg(err instanceof Error ? err.message : "保存失败");
    } finally {
      setLlmSaving(false);
    }
  };

  /* ---------- Embedding form ---------- */
  const [embBaseUrl, setEmbBaseUrl] = useState("");
  const [embApiKey, setEmbApiKey] = useState("");
  const [embModel, setEmbModel] = useState("");
  const [embModels, setEmbModels] = useState<string[]>([]);
  const [embBusy, setEmbBusy] = useState(false);
  const [embSaving, setEmbSaving] = useState(false);
  const [embMsg, setEmbMsg] = useState<string | null>(null);

  const fetchEmbModels = async () => {
    if (!embBaseUrl || !embApiKey) {
      setEmbMsg("请先填写 Base URL 和 API Key 再拉取模型列表");
      return;
    }
    setEmbBusy(true);
    setEmbMsg(null);
    try {
      const models = await fetchModels(embBaseUrl, embApiKey);
      setEmbModels(models);
      setEmbMsg(models.length > 0 ? `拉取到 ${models.length} 个模型` : "该端点未返回模型列表");
      if (models.length > 0 && !embModel) setEmbModel(models[0]!);
    } catch (err) {
      setEmbMsg(err instanceof Error ? err.message : "拉取模型列表失败");
    } finally {
      setEmbBusy(false);
    }
  };

  const saveEmb = async () => {
    if (!embBaseUrl || !embApiKey || !embModel) {
      setEmbMsg("请完整填写 Base URL、API Key 和模型");
      return;
    }
    setEmbSaving(true);
    setEmbMsg(null);
    try {
      await saveEmbedding({ baseUrl: embBaseUrl, apiKey: embApiKey, model: embModel });
      setEmbMsg(`已保存 Embedding 配置（${embModel}），索引任务将自动使用`);
      await check();
    } catch (err) {
      setEmbMsg(err instanceof Error ? err.message : "保存失败");
    } finally {
      setEmbSaving(false);
    }
  };

  /* ---------- GitHub auto-generate ---------- */
  const [whSecret, setWhSecret] = useState("");
  const [whBusy, setWhBusy] = useState(false);
  const [whMsg, setWhMsg] = useState<string | null>(null);
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthSecret, setOauthSecret] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthMsg, setOauthMsg] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");

  const genWh = async () => {
    setWhBusy(true);
    setWhMsg(null);
    try {
      const secret = await genWebhookSecret();
      setWhSecret(secret);
      setWhMsg("已生成 Webhook 密钥，请粘贴到 GitHub 仓库的 Webhook 配置中");
      await check();
    } catch (err) {
      setWhMsg(err instanceof Error ? err.message : "生成失败");
    } finally {
      setWhBusy(false);
    }
  };

  const genOAuth = async () => {
    setOauthBusy(true);
    setOauthMsg(null);
    try {
      const r = await saveOAuth({ clientId: oauthClientId || undefined });
      setOauthClientId(r.clientId);
      setOauthSecret(r.clientSecret);
      setCallbackUrl(`${window.location.origin}${r.callbackPath}`);
      setOauthMsg("已生成 Client Secret，请填入 GitHub OAuth App 并保存");
      await check();
    } catch (err) {
      setOauthMsg(err instanceof Error ? err.message : "生成失败");
    } finally {
      setOauthBusy(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const ok = status?.initialized ?? false;

  return (
    <div className="mx-auto flex max-w-[820px] flex-col gap-5">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            <img src="/aprism-logo.png" alt="AperturePrism" className="size-8 rounded-lg object-contain" />
            安装向导
          </span>
        }
        description="环境检测、模型接入与 GitHub 接入，一步步完成部署"
      />

      <div className="flex flex-wrap gap-1.5">
        {STEPS.map((s, i) => (
          <Badge key={s} tone={step === i ? "accent" : "neutral"}>
            {i + 1}. {s}
          </Badge>
        ))}
      </div>

      {error ? (
        <NoticeBanner tone="err" title="错误">
          <span>{error}</span>
        </NoticeBanner>
      ) : null}

      {step === 0 && (
        <Card>
          <CardHeader><CardTitle>欢迎使用 AperturePrism</CardTitle></CardHeader>
          <CardBody className="flex flex-col gap-3">
            <p className="text-[13px] leading-relaxed text-muted">
              向导将依次完成：环境检测（数据库 / 核心表 / 模型账户与策略）→ 配置 LLM 模型接入
              （API Key 加密入库，自动写入角色策略）→ 配置 Embedding 模型 → 自动生成 GitHub
              Webhook / OAuth 密钥 → 一键初始化 → 保存访问密钥。
            </p>
            {status ? (
              <Badge tone={ok ? "ok" : "warn"} dot className="w-fit">
                {ok ? "系统已初始化，各步骤可直接查看或按需调整。" : "检测到系统尚未完全初始化，建议按步骤完成配置。"}
              </Badge>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => { bumpCache(); check(); }}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                重新检测
              </Button>
              <Button variant="primary" onClick={() => setStep(1)}>开始 →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {step === 1 && (
        <Card>
          <CardHeader className="justify-between gap-3">
            <CardTitle className="flex items-center gap-2">
              <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
              环境检测
            </CardTitle>
            <Button size="sm" variant="ghost" onClick={() => { bumpCache(); check(); }}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              重新检测
            </Button>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {!status ? (
              <p className="text-xs text-faint">正在检测…</p>
            ) : (
              <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
                <CheckRow ok={status.database.ok} label="数据库连接" hint={status.database.ok ? "已连通" : "无法连接 DATABASE_URL"} />
                <CheckRow ok={status.database.tablesReady === status.database.tablesTotal} label="核心表就绪" hint={`${status.database.tablesReady}/${status.database.tablesTotal} 张核心表`} />
                <CheckRow ok={status.provider.count > 0} label="模型账户" hint={status.provider.count > 0 ? `${status.provider.count} 个账户（${status.provider.providerKey}）` : "请配置模型接入"} />
                <CheckRow ok={status.policies.count >= status.policies.required} label="模型策略" hint={`${status.policies.count}/${status.policies.required} 个角色策略`} />
                <CheckRow ok={status.githubWebhookConfigured} label="GitHub Webhook" hint="自动生成密钥或 GITHUB_WEBHOOK_SECRET" />
                <CheckRow ok={status.githubAppConfigured} label="GitHub App" hint="GITHUB_APP_ID + 私钥" />
                <CheckRow ok={status.embeddingConfigured} label="Embedding" hint="EMBEDDING_BASE_URL / KEY" />
                <CheckRow ok={status.oauthConfigured} label="GitHub OAuth" hint="GITHUB_OAUTH_CLIENT_ID / SECRET" />
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(0)}>← 上一步</Button>
              <Button variant="primary" onClick={() => setStep(2)}>下一步：模型接入 →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {step === 2 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
              LLM 模型接入
            </CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <p className="text-[13px] leading-relaxed text-muted">
              填写 OpenAI 兼容网关的地址与密钥，点击「拉取模型列表」选择模型；保存后 API Key 会用
              CREDENTIAL_MASTER_KEY 加密入库，并自动写入全部角色策略（原有提供商保留为备选）。
            </p>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="llm-provider" className="text-xs font-medium text-muted">提供商名称</label>
              <Input id="llm-provider" value={llmProvider} onChange={(e) => setLlmProvider(e.target.value)} placeholder="如 newapi" />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="llm-base" className="text-xs font-medium text-muted">Base URL</label>
              <Input id="llm-base" value={llmBaseUrl} onChange={(e) => setLlmBaseUrl(e.target.value)} placeholder="https://你的网关地址/v1" />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="llm-key" className="text-xs font-medium text-muted">API Key</label>
              <Input id="llm-key" type="password" value={llmApiKey} onChange={(e) => setLlmApiKey(e.target.value)} placeholder="sk-..." />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-muted">模型</label>
              <div className="flex flex-wrap items-center gap-2">
                {llmModels.length > 0 ? (
                  <Select className="min-w-[200px] flex-1" value={llmModel} onChange={(e) => setLlmModel(e.target.value)}>
                    {llmModels.map((m) => <option key={m} value={m}>{m}</option>)}
                  </Select>
                ) : (
                  <Input className="min-w-[200px] flex-1" value={llmModel} onChange={(e) => setLlmModel(e.target.value)} placeholder="如 gpt-4o" />
                )}
                <Button onClick={fetchLlmModels} disabled={llmBusy}>
                  {llmBusy ? "拉取中…" : "拉取模型列表"}
                </Button>
              </div>
            </div>
            {llmMsg ? (
              <p className={`text-xs ${llmMsg.startsWith("已保存") ? "text-ok" : "text-warn"}`}>{llmMsg}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(1)}>← 上一步</Button>
              <Button onClick={saveLlm} disabled={llmSaving}>
                {llmSaving ? "保存中…" : "保存模型接入"}
              </Button>
              <Button variant="primary" onClick={() => setStep(3)}>下一步：Embedding →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {step === 3 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
              Embedding 接入
            </CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <p className="text-[13px] leading-relaxed text-muted">
              配置用于重复检测 / RAG 的 Embedding 模型。保存后索引任务会热加载该配置，无需重启。
            </p>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="emb-base" className="text-xs font-medium text-muted">Embedding Base URL</label>
              <Input id="emb-base" value={embBaseUrl} onChange={(e) => setEmbBaseUrl(e.target.value)} placeholder="https://你的网关地址/v1" />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="emb-key" className="text-xs font-medium text-muted">API Key</label>
              <Input id="emb-key" type="password" value={embApiKey} onChange={(e) => setEmbApiKey(e.target.value)} placeholder="sk-..." />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-muted">模型</label>
              <div className="flex flex-wrap items-center gap-2">
                {embModels.length > 0 ? (
                  <Select className="min-w-[200px] flex-1" value={embModel} onChange={(e) => setEmbModel(e.target.value)}>
                    {embModels.map((m) => <option key={m} value={m}>{m}</option>)}
                  </Select>
                ) : (
                  <Input className="min-w-[200px] flex-1" value={embModel} onChange={(e) => setEmbModel(e.target.value)} placeholder="nvidia/nv-embed-v1" />
                )}
                <Button onClick={fetchEmbModels} disabled={embBusy}>
                  {embBusy ? "拉取中…" : "拉取模型列表"}
                </Button>
              </div>
            </div>
            {embMsg ? (
              <p className={`text-xs ${embMsg.startsWith("已保存") ? "text-ok" : "text-warn"}`}>{embMsg}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(2)}>← 上一步</Button>
              <Button onClick={saveEmb} disabled={embSaving}>
                {embSaving ? "保存中…" : "保存 Embedding"}
              </Button>
              <Button variant="primary" onClick={() => setStep(4)}>下一步：GitHub 接入 →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {step === 4 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
              GitHub 接入
            </CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <div className="rounded-xl border border-dashed border-line bg-surface-2/40 p-3">
              <h3 className="text-sm font-semibold text-text">Webhook 密钥（自动生成）</h3>
              <p className="mt-1.5 text-xs leading-relaxed text-muted">
                生成后请到 GitHub 仓库 Settings → Webhooks 新建 Webhook，Payload URL 填
                <MonoTag>{window.location.origin}/github/webhook</MonoTag>，Secret 粘贴下面密钥，Content type 选 application/json。
              </p>
              {whSecret ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-[260px] flex-1 rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-xs break-all text-text">{whSecret}</code>
                  <Button size="sm" onClick={() => { void copy(whSecret); setWhMsg("已复制 Webhook 密钥"); }}>复制</Button>
                </div>
              ) : null}
              {whMsg ? <p className="mt-2 text-xs text-warn">{whMsg}</p> : null}
              <div className="mt-2">
                <Button size="sm" onClick={genWh} disabled={whBusy}>{whBusy ? "生成中…" : "生成 Webhook 密钥"}</Button>
              </div>
            </div>

            <div className="rounded-xl border border-dashed border-line bg-surface-2/40 p-3">
              <h3 className="text-sm font-semibold text-text">GitHub OAuth（自动生成 Client Secret）</h3>
              <p className="mt-1.5 text-xs leading-relaxed text-muted">
                在 GitHub Settings → Developer settings → OAuth Apps 新建应用，回调地址填
                <MonoTag>{window.location.origin}/auth/callback</MonoTag>；把应用的 Client ID 填到下面，点「生成并保存 Client Secret」。
              </p>
              <div className="mt-2 flex flex-col gap-1.5">
                <label htmlFor="oauth-cid" className="text-xs font-medium text-muted">Client ID</label>
                <Input id="oauth-cid" value={oauthClientId} onChange={(e) => setOauthClientId(e.target.value)} placeholder="Iv1.xxxx" />
              </div>
              {oauthSecret ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-[260px] flex-1 rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-xs break-all text-text">{oauthSecret}</code>
                  <Button size="sm" onClick={() => { void copy(oauthSecret); setOauthMsg("已复制 Client Secret"); }}>复制</Button>
                </div>
              ) : null}
              {callbackUrl ? (
                <p className="mt-2 text-xs text-muted">回调地址：<MonoTag>{callbackUrl}</MonoTag></p>
              ) : null}
              {oauthMsg ? <p className="mt-2 text-xs text-warn">{oauthMsg}</p> : null}
              <div className="mt-2">
                <Button size="sm" onClick={genOAuth} disabled={oauthBusy}>{oauthBusy ? "生成中…" : "生成并保存 Client Secret"}</Button>
              </div>
            </div>

            <div className="rounded-xl border border-dashed border-line bg-surface-2/40 p-3">
              <h3 className="text-sm font-semibold text-text">GitHub App</h3>
              <p className="mt-1.5 text-xs leading-relaxed text-muted">
                GitHub App 需要在 GitHub 开发者设置里手动创建（获取 App ID 并下载私钥 PEM），无法通过 API 自动创建。
                创建后在部署环境设置 <MonoTag>GITHUB_APP_ID</MonoTag> 与 <MonoTag>GITHUB_APP_PRIVATE_KEY_PATH</MonoTag>。
                {status?.githubAppConfigured
                  ? <span className="text-ok"> 当前：已配置 ✓</span>
                  : <span className="text-warn"> 当前：未配置</span>}
              </p>
              <div className="mt-2">
                <Button size="sm" onClick={() => { bumpCache(); check(); }}>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  重新检测
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(3)}>← 上一步</Button>
              <Button variant="primary" onClick={() => setStep(5)}>下一步：初始化 →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {step === 5 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
              一键初始化
            </CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {ok ? (
              <p className="text-xs text-ok">系统已就绪，可跳过初始化直接进入完成页。</p>
            ) : (
              <p className="text-[13px] leading-relaxed text-muted">
                将根据已保存的模型接入，为 4 个默认角色写入模型策略（issue_analysis / pr_review /
                duplicate_judgment / memory_consolidation）。请先在上一步完成模型接入。
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(4)}>← 上一步</Button>
              {ok ? (
                <Button variant="primary" onClick={() => setStep(6)}>下一步 →</Button>
              ) : (
                <Button variant="primary" onClick={runInit} disabled={busy || !status?.database.ok}>
                  {busy ? "正在初始化…" : "一键初始化 →"}
                </Button>
              )}
            </div>
          </CardBody>
        </Card>
      )}

      {step === 6 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-3.5 text-ok" aria-hidden="true" />
              完成
            </CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {initResult ? (
              <>
                <p className="text-xs text-ok">
                  初始化成功：{initResult.created > 0 ? `已创建 ${initResult.created} 条模型策略（${initResult.roles?.join(", ") ?? ""}）` : "无需变更"}
                </p>
                {initResult.skipped ? <p className="text-xs text-warn">{initResult.skipped}</p> : null}
              </>
            ) : (
              <p className="text-xs text-ok">系统已就绪。</p>
            )}

            {webuiToken ? (
              <div className="rounded-xl border border-dashed border-warn/40 bg-warn/5 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-text">请保存你的访问密钥</h3>
                  <MonoTag>WEBUI_API_TOKEN</MonoTag>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-warn">
                  密钥只在本次安装期间显示一次，之后登录控制台都需要它。请立即复制并妥善保存。
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-[260px] flex-1 rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-xs break-all text-text">
                    {webuiToken}
                  </code>
                  <Button size="sm" onClick={() => { void copy(webuiToken); }}>
                    复制密钥
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-xs text-warn">
                未检测到 WEBUI_API_TOKEN（未配置访问令牌）。请确认部署环境已设置该变量，否则控制台无法鉴权。
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setStep(5)}>← 返回初始化</Button>
              <Button variant="primary" onClick={() => navigate("/")}>进入系统 →</Button>
            </div>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle>手动部署（可选）</CardTitle></CardHeader>
        <CardBody>
          <pre className="overflow-x-auto rounded-lg border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-muted">
{`npm install
npm run build
npm run db:migrate        # 应用数据库迁移
node apps/api/dist/apps/api/src/main.js
node apps/analysis-worker/dist/apps/analysis-worker/src/main.js
cd apps/web && npm run dev # WebUI`}
          </pre>
        </CardBody>
      </Card>
    </div>
  );
}

function CheckRow({ ok, label, hint }: { ok: boolean; label: string; hint: string }) {
  return (
    <div className="flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:gap-3">
      <span className="w-[132px] shrink-0 text-xs text-faint">{label}</span>
      <span className="flex flex-1 items-center gap-2 text-xs text-muted">
        {ok ? <CheckCircle2 className="size-3.5 text-ok" aria-hidden="true" /> : <XCircle className="size-3.5 text-err" aria-hidden="true" />}
        <span className="font-mono">{hint}</span>
      </span>
      <span className="text-xs font-mono text-muted">{ok ? "✓" : "✗"}</span>
    </div>
  );
}
