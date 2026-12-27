#!/usr/bin/env node
/**
 * Issue 分析黄金集门禁（离线，不调用模型）。
 * 先构建：npm run build -w @apertureprism/issue-analysis
 * 用法：node scripts/issue-golden-eval.mjs --dataset cases.jsonl --predictions run.jsonl --gate gate.json
 * 退出码：0 通过；2 门禁失败；1 输入或运行错误。
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HELP = `AperturePrism Issue 黄金集评测门禁

用法：node scripts/issue-golden-eval.mjs --dataset FILE --predictions FILE [--gate FILE] [--output FILE]

  --dataset FILE      一行一个 GoldenIssueCase 的 JSONL
  --predictions FILE  一行一个 IssueAnalysisPrediction 的 JSONL
  --gate FILE         门禁阈值 JSON（IssueEvalGate）
  --output FILE       可选：写入完整 JSON 报告（否则只打印到 stdout）
  --help              显示帮助

需要先构建：npm run build -w @apertureprism/issue-analysis
`;

function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") return { help: true };
    if (!arg?.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`missing value for ${arg}`);
    values[key] = value;
    i += 1;
  }
  return values;
}

function jsonl(text, fileName) {
  const rows = [];
  for (const [index, line] of text
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      throw new Error(`${fileName}:${index + 1}: invalid JSON`);
    }
  }
  return rows;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (!args.dataset || !args.predictions) {
    console.error("--dataset and --predictions are required\n\n" + HELP);
    process.exitCode = 1;
    return;
  }

  try {
    const candidates = [
      new URL(
        "../packages/issue-analysis/dist/golden-eval.js",
        import.meta.url,
      ),
      new URL("../dist/issue-analysis/src/golden-eval.js", import.meta.url),
    ];
    const compiled = candidates.find((candidate) =>
      existsSync(fileURLToPath(candidate)),
    );
    if (!compiled)
      throw new Error(
        "golden-eval.js not found; run: npm run build -w @apertureprism/issue-analysis",
      );
    const { evaluateIssueGoldenSet } = await import(compiled.href);
    const cases = jsonl(
      await readFile(resolve(args.dataset), "utf8"),
      args.dataset,
    );
    const predictions = jsonl(
      await readFile(resolve(args.predictions), "utf8"),
      args.predictions,
    );
    const gate = args.gate
      ? JSON.parse(
          (await readFile(resolve(args.gate), "utf8")).replace(/^\uFEFF/u, ""),
        )
      : {};
    const report = evaluateIssueGoldenSet(cases, predictions, gate);
    const text = JSON.stringify(report, null, 2);
    if (args.output) await writeFile(resolve(args.output), `${text}\n`, "utf8");
    console.log(text);
    if (!report.passed) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

await main();
