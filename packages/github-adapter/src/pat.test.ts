import { describe, expect, it } from "vitest";
import { createPatGithubClient } from "./pat.js";

type Call = { url: string; init: RequestInit };

function clientWith(responder: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const client = createPatGithubClient("ghp_local_pat", {
    apiBaseUrl: "https://api.github.test",
    now: () => 1_700_000_000_000,
    fetchImpl: (async (url, init) => {
      const call = { url: String(url), init: init ?? {} };
      calls.push(call);
      return responder(call);
    }) as typeof fetch,
  });
  return { client, calls };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("PAT GitHub client", () => {
  it("sends the personal access token with the `token` scheme", async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({
        number: 7,
        title: "Local issue",
        body: "Body",
        state: "open",
        html_url: "https://github.test/o/r/issues/7",
        user: { login: "alice" },
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T01:00:00Z",
        labels: [],
      }),
    );

    const issue = await client.getIssue({
      installationId: "ignored-in-pat-mode",
      owner: "o",
      name: "r",
      number: 7,
    });

    expect(issue.title).toBe("Local issue");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.github.test/repos/o/r/issues/7");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("token ghp_local_pat");
  });

  it("reuses the PAT as the installation token without a token exchange", async () => {
    const { client, calls } = clientWith(() => jsonResponse({}));

    const token = await client.getInstallationToken("42");

    expect(token.token).toBe("ghp_local_pat");
    expect(calls).toHaveLength(0);
  });
});
