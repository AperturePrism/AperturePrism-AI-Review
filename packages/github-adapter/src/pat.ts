/**
 * local 单机模式统一入口：用个人访问令牌（PAT）构造 GitHub 客户端。
 * server 模式仍由现有 GitHub App / 安装令牌链路负责，本函数不参与。
 */
import { createGitHubClient, type GitHubClient } from "./client.js";

export type PatGithubClientOptions = {
  apiBaseUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => number) | undefined;
};

/**
 * 内部复用 createGitHubClient({ personalAccessToken })：PAT 模式下请求使用
 * `Authorization: token <pat>`，也不会读取私钥或签发 App JWT。
 */
export function createPatGithubClient(
  token: string,
  options: PatGithubClientOptions = {},
): GitHubClient {
  if (token.trim().length === 0)
    throw new RangeError("personal access token must not be empty");
  return createGitHubClient({
    personalAccessToken: token,
    ...(options.apiBaseUrl === undefined
      ? {}
      : { apiBaseUrl: options.apiBaseUrl }),
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}
