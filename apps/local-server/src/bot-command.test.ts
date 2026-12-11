/**
 * 本地机器人指令解析：@ 机器人、/apertureprism 前缀、owner/repo#num、
 * GitHub 链接、非法格式与私聊/群聊的触发边界。
 */
import { describe, expect, it } from "vitest";
import {
  botHelpText,
  parseLocalBotCommand,
  stripMentionMarkers,
} from "./bot-command.js";

describe("parseLocalBotCommand", () => {
  it("parses /analyze when the bot is mentioned", () => {
    expect(
      parseLocalBotCommand({
        text: "/analyze octo/demo#3",
        addressed: true,
        scene: "group",
      }),
    ).toEqual({
      kind: "analyze",
      repositoryFullName: "octo/demo",
      number: 3,
    });
  });

  it("parses /review behind the /apertureprism prefix without a mention", () => {
    expect(
      parseLocalBotCommand({
        text: "/apertureprism /review octo/demo#7",
        addressed: false,
        scene: "group",
      }),
    ).toEqual({
      kind: "review",
      repositoryFullName: "octo/demo",
      number: 7,
    });
  });

  it("accepts a bare GitHub issue or pull URL", () => {
    expect(
      parseLocalBotCommand({
        text: "/analyze https://github.com/octo/demo/issues/12",
        addressed: true,
        scene: "group",
      }),
    ).toEqual({
      kind: "analyze",
      repositoryFullName: "octo/demo",
      number: 12,
    });
    expect(
      parseLocalBotCommand({
        text: "/apertureprism /review https://github.com/octo/demo/pull/9",
        addressed: false,
        scene: "group",
      }),
    ).toEqual({
      kind: "review",
      repositoryFullName: "octo/demo",
      number: 9,
    });
  });

  it("answers /help and a prefix without a command", () => {
    expect(
      parseLocalBotCommand({ text: "/help", addressed: true, scene: "group" }),
    ).toEqual({ kind: "help" });
    expect(
      parseLocalBotCommand({
        text: "/apertureprism",
        addressed: false,
        scene: "group",
      }),
    ).toEqual({ kind: "help" });
    expect(botHelpText()).toContain("/analyze owner/repo#123");
  });

  it("rejects malformed targets and unknown commands", () => {
    expect(
      parseLocalBotCommand({
        text: "/analyze octo/demo",
        addressed: true,
        scene: "group",
      }),
    ).toEqual({ kind: "invalid", reason: "usage" });
    expect(
      parseLocalBotCommand({
        text: "/analyze octo/demo#0",
        addressed: true,
        scene: "group",
      }),
    ).toEqual({ kind: "invalid", reason: "usage" });
    expect(
      parseLocalBotCommand({
        text: "/deploy now",
        addressed: true,
        scene: "group",
      }),
    ).toEqual({ kind: "invalid", reason: "unknown_command" });
  });

  it("stays silent for group chatter without a mention or prefix", () => {
    expect(
      parseLocalBotCommand({
        text: "/analyze octo/demo#3",
        addressed: false,
        scene: "group",
      }),
    ).toBeNull();
    expect(
      parseLocalBotCommand({
        text: "hello world",
        addressed: true,
        scene: "group",
      }),
    ).toBeNull();
  });

  it("allows private chats to send commands without an @", () => {
    expect(
      parseLocalBotCommand({
        text: "/review octo/demo#5",
        addressed: false,
        scene: "private",
      }),
    ).toEqual({
      kind: "review",
      repositoryFullName: "octo/demo",
      number: 5,
    });
    expect(
      parseLocalBotCommand({
        text: "早上好",
        addressed: false,
        scene: "private",
      }),
    ).toBeNull();
  });

  it("ignores commands inside fenced code blocks", () => {
    expect(
      parseLocalBotCommand({
        text: "```\n/analyze octo/demo#3\n```",
        addressed: true,
        scene: "group",
      }),
    ).toBeNull();
  });

  it("strips official QQ mention markers", () => {
    expect(stripMentionMarkers("<@!123456> /analyze octo/demo#3")).toBe(
      "/analyze octo/demo#3",
    );
  });
});
