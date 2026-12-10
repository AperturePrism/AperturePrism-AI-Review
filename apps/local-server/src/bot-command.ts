/**
 * 本地机器人统一指令解析。
 *
 * 只接受两种触发方式：
 * - 群聊里 @ 机器人（`addressed`，各协议自己判断 at/mention 段）；
 * - 任意聊天的 `/apertureprism` 前缀（大小写不敏感）。
 * 私聊没有 @ 的概念，允许直接发送 `/analyze` 等命令。
 *
 * 支持的命令：
 *   /analyze <owner/repo>#<number>
 *   /review  <owner/repo>#<number>
 *   /help
 * 同时兼容粘贴 GitHub Issue/PR 链接。
 */

export const BOT_COMMAND_PREFIX = "/apertureprism";

export type BotCommandScene = "group" | "private" | "temp";

export type ParsedBotCommand =
  | {
      kind: "analyze" | "review";
      repositoryFullName: string;
      number: number;
    }
  | { kind: "help" }
  | { kind: "invalid"; reason: "usage" | "unknown_command" };

export type BotCommandInput = {
  text: string;
  /** 各协议识别出的 @ 机器人。 */
  addressed: boolean;
  scene: BotCommandScene;
};

const REPOSITORY_REFERENCE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const GITHUB_REFERENCE =
  /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)/i;

/** 取第一条有效内容行；跳过空行、代码块和引用，避免粘贴内容误触。 */
function firstMeaningfulLine(text: string): string {
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.length === 0 || line.startsWith(">")) continue;
    return line;
  }
  return "";
}

function parseTarget(argument: string): {
  repositoryFullName: string;
  number: number;
} | null {
  const trimmed = argument.trim();
  const direct = REPOSITORY_REFERENCE.exec(trimmed);
  if (direct) {
    const number = Number(direct[3]);
    if (Number.isSafeInteger(number) && number > 0) {
      return {
        repositoryFullName: `${direct[1]}/${direct[2]}`,
        number,
      };
    }
    return null;
  }
  const url = GITHUB_REFERENCE.exec(trimmed);
  if (url) {
    const number = Number(url[3]);
    if (Number.isSafeInteger(number) && number > 0) {
      return {
        repositoryFullName: `${url[1]}/${url[2]}`,
        number,
      };
    }
  }
  return null;
}

/**
 * 解析一条入站消息。返回 null 表示不是机器人指令（应保持沉默）。
 */
export function parseLocalBotCommand(
  input: BotCommandInput,
): ParsedBotCommand | null {
  const line = firstMeaningfulLine(input.text);
  if (line.length === 0) return null;

  let body = line;
  const prefixMatch = /^\/apertureprism(?:\s+|$)/i.exec(line);
  if (prefixMatch) {
    body = line.slice(prefixMatch[0].length).trim();
  } else if (!line.startsWith("/")) {
    // 群聊必须 @ 机器人或使用前缀；被 @ 后的普通聊天也不触发任务。
    return null;
  } else if (!input.addressed && input.scene === "group") {
    // 群聊必须 @ 机器人或使用前缀，避免普通聊天触发任务。
    return null;
  }

  if (body.length === 0) return { kind: "help" };

  const [rawName, ...rest] = body.split(/\s+/);
  const name = (rawName ?? "").replace(/^\/+/, "").toLowerCase();
  if (name === "help" || name === "prism") return { kind: "help" };
  if (name !== "analyze" && name !== "review") {
    return { kind: "invalid", reason: "unknown_command" };
  }

  const target = parseTarget(rest.join(" "));
  if (!target) return { kind: "invalid", reason: "usage" };
  return {
    kind: name,
    repositoryFullName: target.repositoryFullName,
    number: target.number,
  };
}

export function botHelpText(): string {
  return [
    "AperturePrism 本地机器人可用命令：",
    "  /analyze owner/repo#123  分析一个 GitHub Issue",
    "  /review owner/repo#123   审查一个 GitHub Pull Request",
    "  /help                    显示本帮助",
    "",
    "群聊需 @ 机器人或使用 /apertureprism 前缀，例如：",
    "  @机器人 /analyze octo/demo#3",
    "  /apertureprism /review octo/demo#7",
  ].join("\n");
}

export function botUsageText(): string {
  return [
    "命令格式不正确。",
    "用法：/analyze owner/repo#123 或 /review owner/repo#123",
    "也可以直接粘贴 GitHub Issue / PR 链接。",
  ].join("\n");
}

/** 去掉 QQ 官方消息里的 `<@!123>` / `<@123>` 提及标记。 */
export function stripMentionMarkers(text: string): string {
  return text.replace(/<@!?\d+>/g, " ").trim();
}
