import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubClient,
  GitHubApiError,
  githubRetryDelay,
  type GitHubRetryPolicy,
} from "./client.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

type Call = { url: string; init: RequestInit };

function clientWith(
  responder: (call: Call) => Promise<Response> | Response,
  retry: GitHubRetryPolicy | false = false,
) {
  const calls: Call[] = [];
  const client = createGitHubClient({
    appId: "12345",
    privateKeyPem: privateKey,
    apiBaseUrl: "https://api.github.test",
    now: () => 1_700_000_000_000,
    retry,
    fetchImpl: (async (url, init) => {
      const call = { url: String(url), init: init ?? {} };
      calls.push(call);
      return responder(call);
    }) as typeof fetch,
  });
  return { client, calls };
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

/** Routes the mandatory installation-token exchange then hands off. */
function withToken(next: (call: Call) => Response) {
  return (call: Call): Response => {
    if (call.url.endsWith("/app/installations/42/access_tokens"))
      return jsonResponse({
        token: "installation-token",
        expires_at: "2026-08-18T00:00:00Z",
      });
    return next(call);
  };
}

describe("GitHub API client", () => {
  it("exchanges an app JWT for an installation token", async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({ token: "installation-token" }),
    );

    const token = await client.getInstallationToken("42");

    expect(token.token).toBe("installation-token");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.github.test/app/installations/42/access_tokens",
    );
    expect(calls[0]?.init.method).toBe("POST");
    const authorization = String(
      (calls[0]?.init.headers as Record<string, string>).authorization,
    );
    expect(authorization).toMatch(
      /^Bearer [a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+$/i,
    );
  });

  it("fetches and maps an issue using the installation token", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse({
          number: 7,
          title: "App crashes",
          body: "It crashes.",
          state: "open",
          html_url: "https://github.test/o/r/issues/7",
          user: { login: "alice" },
          created_at: "2026-08-17T00:00:00Z",
          updated_at: "2026-08-17T01:00:00Z",
          labels: [{ name: "bug" }, { name: "priority:high" }],
        }),
      ),
    );

    const issue = await client.getIssue({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 7,
    });

    expect(issue).toEqual({
      number: 7,
      title: "App crashes",
      body: "It crashes.",
      state: "open",
      htmlUrl: "https://github.test/o/r/issues/7",
      author: "alice",
      createdAt: "2026-08-17T00:00:00Z",
      updatedAt: "2026-08-17T01:00:00Z",
      labels: ["bug", "priority:high"],
    });
    expect(calls[1]?.url).toBe("https://api.github.test/repos/o/r/issues/7");
    expect(calls[1]?.init.method).toBe("GET");
    expect(
      (calls[1]?.init.headers as Record<string, string>).authorization,
    ).toBe("Bearer installation-token");
  });

  it("lists issue comments", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse([
          {
            id: 11,
            body: "me too",
            user: { login: "bob" },
            author_association: "MEMBER",
          },
        ]),
      ),
    );

    const comments = await client.listIssueComments({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 7,
    });

    expect(comments).toEqual([
      expect.objectContaining({
        id: 11,
        body: "me too",
        author: "bob",
        authorAssociation: "MEMBER",
      }),
    ]);
    expect(calls[1]?.url).toBe(
      "https://api.github.test/repos/o/r/issues/7/comments",
    );
  });

  it("treats an unknown author association as unknown instead of guessing", async () => {
    const { client } = clientWith(
      withToken(() =>
        jsonResponse([
          {
            id: 12,
            body: "hi",
            user: { login: "bob" },
            author_association: "FUTURE_ROLE",
          },
        ]),
      ),
    );

    const comments = await client.listIssueComments({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 7,
    });

    expect(comments[0]?.authorAssociation).toBeNull();
  });

  it("creates and updates comments with the right method and body", async () => {
    let created = false;
    const { client, calls } = clientWith(
      withToken((call) => {
        if (call.url.endsWith("/issues/7/comments")) {
          created = true;
          return jsonResponse({ id: 21, html_url: "https://github.test/c/21" });
        }
        return jsonResponse({ id: 21, html_url: "https://github.test/c/21" });
      }),
    );

    const createdComment = await client.createIssueComment({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 7,
      body: "placeholder",
    });
    expect(createdComment).toEqual(
      expect.objectContaining({ id: 21, htmlUrl: "https://github.test/c/21" }),
    );
    expect(created).toBe(true);

    const updatedComment = await client.updateIssueComment({
      installationId: "42",
      owner: "o",
      name: "r",
      commentId: 21,
      body: "final",
    });
    expect(updatedComment.id).toBe(21);
    const updateCall = calls.at(-1);
    expect(updateCall?.url).toBe(
      "https://api.github.test/repos/o/r/issues/comments/21",
    );
    expect(updateCall?.init.method).toBe("PATCH");
    expect(JSON.parse(String(updateCall?.init.body))).toEqual({
      body: "final",
    });
  });

  it("maps HTTP statuses to stable error categories", async () => {
    const cases: [number, string, number | null][] = [
      [429, "rate_limited", 429],
      [401, "authentication_failed", 401],
      [403, "authentication_failed", 403],
      [404, "not_found", 404],
      [500, "server_error", 500],
      [422, "invalid_request", 422],
    ];
    for (const [status, category, reportedStatus] of cases) {
      const { client } = clientWith(
        withToken(() => new Response("failure", { status })),
      );
      try {
        await client.getIssue({
          installationId: "42",
          owner: "o",
          name: "r",
          number: 7,
        });
        throw new Error("expected the request to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(GitHubApiError);
        expect((error as GitHubApiError).category).toBe(category);
        expect((error as GitHubApiError).status).toBe(reportedStatus);
      }
    }
  });

  it("honors Retry-After on rate limits", async () => {
    const { client } = clientWith(
      withToken(
        () =>
          new Response("slow", {
            status: 429,
            headers: { "retry-after": "5" },
          }),
      ),
    );
    try {
      await client.getIssue({
        installationId: "42",
        owner: "o",
        name: "r",
        number: 7,
      });
      throw new Error("expected the request to fail");
    } catch (error) {
      expect((error as GitHubApiError).retryAfterMs).toBe(5_000);
    }
  });

  it("distinguishes a 403 secondary rate limit from an authorization failure", async () => {
    const { client } = clientWith(
      withToken(
        () =>
          new Response("slow", {
            status: 403,
            headers: {
              "retry-after": "30",
              "x-ratelimit-remaining": "0",
            },
          }),
      ),
    );
    try {
      await client.getIssue({
        installationId: "42",
        owner: "o",
        name: "r",
        number: 7,
      });
      throw new Error("expected the request to fail");
    } catch (error) {
      expect((error as GitHubApiError).category).toBe("rate_limited");
      expect((error as GitHubApiError).retryAfterMs).toBe(30_000);
    }
  });

  it("reports network failures and caller cancellation distinctly", async () => {
    const broken = clientWith(() => {
      throw new Error("ECONNRESET");
    });
    try {
      await broken.client.getInstallationToken("42");
      throw new Error("expected the request to fail");
    } catch (error) {
      expect((error as GitHubApiError).category).toBe("network");
    }

    const controller = new AbortController();
    const canceled = clientWith(() => {
      controller.abort();
      throw new Error("aborted");
    });
    try {
      await canceled.client.getInstallationToken("42", controller.signal);
      throw new Error("expected the request to fail");
    } catch (error) {
      expect((error as GitHubApiError).category).toBe("canceled");
    }
  });

  it.each(["deadline", "caller abort"])(
    "cancels a stalled comment write response body on %s without retrying",
    async (mode) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        let transportSignal: AbortSignal | null | undefined;
        let readingBody = false;
        const { client, calls } = clientWith(
          withToken(({ init }) => {
            transportSignal = init.signal;
            const encoder = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(stream) {
                  stream.enqueue(encoder.encode('{"id":'));
                  init.signal?.addEventListener(
                    "abort",
                    () => stream.error(init.signal?.reason),
                    { once: true },
                  );
                },
                pull() {
                  readingBody = true;
                },
              }),
            );
          }),
        );
        const pending = client.createIssueComment(
          {
            installationId: "42",
            owner: "o",
            name: "r",
            number: 7,
            body: "placeholder",
          },
          controller.signal,
        );
        const result = expect(pending).rejects.toMatchObject(
          mode === "deadline"
            ? { category: "network", message: "GitHub request timed out" }
            : { category: "canceled" },
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(readingBody).toBe(true);
        expect(transportSignal?.aborted).toBe(false);
        if (mode === "deadline") await vi.advanceTimersByTimeAsync(15_000);
        else controller.abort();

        await result;
        expect(transportSignal?.aborted).toBe(true);
        expect(calls).toHaveLength(2);
        expect(calls[1]?.init.method).toBe("POST");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("fetches and maps a pull request", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse({
          number: 9,
          title: "modernize imports",
          body: "migrate",
          state: "open",
          head: { sha: "abc123", ref: "feature/x" },
          changed_files: 3,
          additions: 12,
          deletions: 4,
        }),
      ),
    );
    const pullRequest = await client.getPullRequest({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 9,
    });
    expect(pullRequest).toEqual({
      number: 9,
      title: "modernize imports",
      body: "migrate",
      state: "open",
      headSha: "abc123",
      headRef: "feature/x",
      changedFiles: 3,
      additions: 12,
      deletions: 4,
    });
    expect(calls[1]?.url).toBe("https://api.github.test/repos/o/r/pulls/9");
  });

  it("fetches the pull request diff as text with a diff accept header", async () => {
    const { client, calls } = clientWith(
      withToken(() => new Response("diff --git a/x b/x\n", { status: 200 })),
    );
    const diff = await client.getPullRequestDiff({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 9,
    });
    expect(diff.startsWith("diff --git")).toBe(true);
    const headers = calls[1]?.init.headers as Record<string, string>;
    expect(headers.accept).toBe("application/vnd.github.diff");
  });

  it("submits a pull request review with head commit and event", async () => {
    const { client, calls } = clientWith(
      withToken(() => jsonResponse({ id: 77 })),
    );
    const review = await client.createPullRequestReview({
      installationId: "42",
      owner: "o",
      name: "r",
      pullNumber: 9,
      commitId: "abc123",
      body: "looks good",
      event: "APPROVE",
    });
    expect(review.id).toBe(77);
    const call = calls.at(-1);
    expect(call?.url).toBe("https://api.github.test/repos/o/r/pulls/9/reviews");
    expect(call?.init.method).toBe("POST");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      commit_id: "abc123",
      body: "looks good",
      event: "APPROVE",
    });
  });

  it("lists collaborator logins and drops malformed entries", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse([
          { login: "owner-user" },
          { login: "collab-user" },
          { id: 3 },
          { login: "" },
        ]),
      ),
    );

    const logins = await client.listCollaborators({
      installationId: "42",
      owner: "o",
      name: "r",
    });

    expect(logins).toEqual(["owner-user", "collab-user"]);
    expect(calls.at(-1)?.url).toBe(
      "https://api.github.test/repos/o/r/collaborators?per_page=100",
    );
  });

  it("writeFileContents PUTs a new file with base64 content and returns true", async () => {
    const { client, calls } = clientWith(
      withToken(() => jsonResponse({ content: { name: "README.md" } })),
    );
    const ok = await client.writeFileContents({
      installationId: "42",
      owner: "o",
      name: "r",
      path: ".apertureprism/rules/README.md",
      ref: "main",
      content: "# rules",
    });
    expect(ok).toBe(true);
    const last = calls.at(-1)!;
    expect(last.url).toBe(
      "https://api.github.test/repos/o/r/contents/.apertureprism/rules/README.md",
    );
    expect(last.init.method).toBe("PUT");
    const body = JSON.parse(String(last.init.body));
    expect(body.branch).toBe("main");
    expect(body.sha).toBeUndefined();
    expect(Buffer.from(body.content, "base64").toString("utf8")).toBe(
      "# rules",
    );
  });

  it("writeFileContents with sha sends an update body (update mode)", async () => {
    const { client, calls } = clientWith(
      withToken(() => jsonResponse({ content: { name: "a.md" } })),
    );
    const ok = await client.writeFileContents({
      installationId: "42",
      owner: "o",
      name: "r",
      path: ".apertureprism/rules/a.md",
      ref: "main",
      content: "v2",
      sha: "abc123",
    });
    expect(ok).toBe(true);
    const body = JSON.parse(String(calls.at(-1)!.init.body));
    expect(body.sha).toBe("abc123");
  });

  it("deleteFileContents DELETEs with the blob sha", async () => {
    const { client, calls } = clientWith(
      withToken(() => jsonResponse({ content: null })),
    );
    const ok = await client.deleteFileContents({
      installationId: "42",
      owner: "o",
      name: "r",
      path: ".apertureprism/rules/a.md",
      ref: "main",
      sha: "abc123",
    });
    expect(ok).toBe(true);
    const last = calls.at(-1)!;
    expect(last.init.method).toBe("DELETE");
    expect(last.url).toBe(
      "https://api.github.test/repos/o/r/contents/.apertureprism/rules/a.md",
    );
    const body = JSON.parse(String(last.init.body));
    expect(body.sha).toBe("abc123");
    expect(body.branch).toBe("main");
  });

  it("writeFileContents reports false when the file already exists", async () => {
    const { client } = clientWith(
      withToken(() =>
        jsonResponse({ message: "already exists" }, { status: 422 }),
      ),
    );
    const ok = await client.writeFileContents({
      installationId: "42",
      owner: "o",
      name: "r",
      path: ".apertureprism/rules/README.md",
      ref: "main",
      content: "# rules",
    });
    expect(ok).toBe(false);
  });
});

describe("installation repository pagination", () => {
  const repository = (id: number) => ({
    id,
    owner: { login: "o" },
    name: `r${id}`,
    full_name: `o/r${id}`,
  });
  const fullPage = Array.from({ length: 100 }, (_, index) =>
    repository(index + 1),
  );

  it("returns repositories beyond the first page and forwards cancellation", async () => {
    const { client, calls } = clientWith(
      withToken((call) => {
        const page = new URL(call.url).searchParams.get("page");
        return jsonResponse({
          total_count: 101,
          repositories: page === "2" ? [repository(101)] : fullPage,
        });
      }),
    );
    const controller = new AbortController();
    const repos = await client.listInstallationRepositories(
      "42",
      controller.signal,
    );
    expect(repos).toHaveLength(101);
    expect(repos.at(-1)).toEqual({
      id: 101,
      owner: "o",
      name: "r101",
      fullName: "o/r101",
    });
    const requests = calls.filter((call) =>
      call.url.includes("/installation/repositories"),
    );
    expect(requests.map((call) => new URL(call.url).search)).toEqual([
      "?per_page=100&page=1",
      "?per_page=100&page=2",
    ]);
    expect(requests.every((call) => call.init.signal?.aborted === false)).toBe(
      true,
    );
    controller.abort();
    expect(requests.every((call) => call.init.signal?.aborted)).toBe(true);
  });

  it("stops after an empty first page", async () => {
    const { client, calls } = clientWith(
      withToken(() => jsonResponse({ repositories: [] })),
    );
    expect(await client.listInstallationRepositories("42")).toEqual([]);
    expect(
      calls.filter((call) => call.url.includes("/installation/repositories")),
    ).toHaveLength(1);
  });

  it("does not report partial synchronization as success when a later page fails", async () => {
    const { client } = clientWith(
      withToken((call) => {
        if (new URL(call.url).searchParams.get("page") === "2")
          return jsonResponse({ message: "unavailable" }, { status: 503 });
        return jsonResponse({ repositories: fullPage });
      }),
    );
    await expect(
      client.listInstallationRepositories("42"),
    ).rejects.toMatchObject({ category: "server_error", status: 503 });
  });
});

describe("personal access token mode", () => {
  const NOW = 1_700_000_000_000;

  function patClient(responder: (call: Call) => Response) {
    const calls: Call[] = [];
    const client = createGitHubClient({
      personalAccessToken: "ghp_personal",
      apiBaseUrl: "https://api.github.test",
      now: () => NOW,
      fetchImpl: (async (url, init) => {
        const call = { url: String(url), init: init ?? {} };
        calls.push(call);
        return responder(call);
      }) as typeof fetch,
    });
    return { client, calls };
  }

  it("returns the PAT directly without exchanging an installation token", async () => {
    const { client, calls } = patClient(() => jsonResponse({}));

    const token = await client.getInstallationToken("42");

    expect(token.token).toBe("ghp_personal");
    expect(token.expiresAt).toBe(
      new Date(NOW + 365 * 24 * 60 * 60 * 1_000).toISOString(),
    );
    expect(calls).toHaveLength(0);
  });

  it("sends repository API requests with the token authorization scheme", async () => {
    const { client, calls } = patClient(() =>
      jsonResponse({
        number: 7,
        title: "App crashes",
        body: "It crashes.",
        state: "open",
        html_url: "https://github.test/o/r/issues/7",
        user: { login: "alice" },
        created_at: "2026-08-17T00:00:00Z",
        updated_at: "2026-08-17T01:00:00Z",
        labels: [],
      }),
    );

    const issue = await client.getIssue({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 7,
    });

    expect(issue.number).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.github.test/repos/o/r/issues/7");
    expect(
      (calls[0]?.init.headers as Record<string, string>).authorization,
    ).toBe("token ghp_personal");
  });

  it("rejects App-only methods", async () => {
    const { client, calls } = patClient(() => jsonResponse({}));
    const appOnlyCalls = [
      () => client.getAppMetadata(),
      () => client.getWebhookConfig(),
      () => client.pingAppWebhook(),
      () => client.listRecentWebhookDeliveries(),
    ];

    for (const call of appOnlyCalls) {
      const error = await call().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error).toMatchObject({
        category: "invalid_request",
        message: "not available with personal access token",
        status: null,
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("searches repository code and maps text-match fragments", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse({
          items: [
            {
              path: "src/a.ts",
              text_matches: [{ fragment: "const needle = 42;" }],
            },
          ],
        }),
      ),
    );
    expect(client.searchCode).toBeTypeOf("function");
    const hits = await client.searchCode!({
      installationId: "42",
      owner: "o",
      name: "r",
      query: "needle",
      pathPrefix: "src",
      limit: 5,
    });
    expect(hits).toEqual([
      { path: "src/a.ts", fragments: ["const needle = 42;"] },
    ]);
    const searchUrl = calls[1]?.url ?? "";
    expect(searchUrl).toContain("/search/code?q=");
    expect(decodeURIComponent(searchUrl)).toContain("needle repo:o/r path:src");
    expect((calls[1]?.init.headers as Record<string, string>).accept).toContain(
      "text-match+json",
    );
  });

  it("lists recent commits for a path", async () => {
    const { client, calls } = clientWith(
      withToken(() =>
        jsonResponse([
          {
            sha: "abcdef1234567890",
            html_url: "https://github.test/o/r/commit/abcdef1",
            commit: {
              message: "fix: handle missing config\n\nLonger body",
              author: { name: "Alice", date: "2026-01-02T03:04:05Z" },
            },
          },
        ]),
      ),
    );
    expect(client.listCommits).toBeTypeOf("function");
    const commits = await client.listCommits!({
      installationId: "42",
      owner: "o",
      name: "r",
      ref: "main",
      path: "src/a.ts",
      limit: 2,
    });
    expect(commits).toEqual([
      {
        sha: "abcdef1234567890",
        message: "fix: handle missing config",
        date: "2026-01-02T03:04:05Z",
        author: "Alice",
        htmlUrl: "https://github.test/o/r/commit/abcdef1",
      },
    ]);
    expect(calls[1]?.url).toContain(
      "/repos/o/r/commits?sha=main&per_page=2&path=src%2Fa.ts",
    );
  });
});

describe("GitHub API client retries", () => {
  const sleeps: number[] = [];
  const policy: GitHubRetryPolicy = {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
  };
  const reset = () => {
    sleeps.length = 0;
  };
  const getPull = (client: ReturnType<typeof clientWith>["client"]) =>
    client.getPullRequest({
      installationId: "42",
      owner: "o",
      name: "r",
      number: 1,
    });
  const pullBody = {
    number: 1,
    title: "t",
    body: "",
    state: "open",
    draft: false,
    html_url: "https://github.test/o/r/pull/1",
    user: { login: "u" },
    head: { sha: "abc", ref: "b" },
    base: { ref: "main" },
    changed_files: 1,
    additions: 1,
    deletions: 0,
    updated_at: "2026-01-01T00:00:00Z",
  };

  it("retries a GET after a 503 with exponential backoff, then succeeds", async () => {
    reset();
    let hits = 0;
    const { client } = clientWith(
      withToken(() =>
        ++hits < 3
          ? new Response("", { status: 503 })
          : jsonResponse(pullBody),
      ),
      policy,
    );
    await getPull(client);
    expect(hits).toBe(3);
    expect(sleeps).toEqual([500, 1_000]);
  });

  it("gives up after the attempt limit and reports the last error", async () => {
    reset();
    let hits = 0;
    const { client } = clientWith(
      withToken(() => {
        hits += 1;
        return new Response("", { status: 502 });
      }),
      { ...policy, maxAttempts: 3 },
    );
    await expect(getPull(client)).rejects.toMatchObject({
      category: "server_error",
    });
    expect(hits).toBe(3);
  });

  it("does not retry authorization failures or missing objects", async () => {
    reset();
    for (const status of [401, 404]) {
      let hits = 0;
      const { client } = clientWith(
        withToken(() => {
          hits += 1;
          return new Response("", { status });
        }),
        policy,
      );
      await expect(getPull(client)).rejects.toBeInstanceOf(GitHubApiError);
      expect(hits).toBeLessThanOrEqual(2); // 401 允许原有的换 token 重试一次
    }
    expect(sleeps).toEqual([]);
  });

  it("waits for Retry-After on a rate limit, and refuses a wait that is too long", async () => {
    reset();
    let hits = 0;
    const { client } = clientWith(
      withToken(() =>
        ++hits === 1
          ? new Response("", { status: 429, headers: { "retry-after": "2" } })
          : jsonResponse(pullBody),
      ),
      policy,
    );
    await getPull(client);
    expect(sleeps).toEqual([2_000]);

    const tooLong = new GitHubApiError("rate_limited", "x", 429, 120_000);
    expect(githubRetryDelay(tooLong, "GET", 1, policy)).toBeNull();
  });

  it("only retries write requests when GitHub explicitly rejected them", () => {
    const network = new GitHubApiError("network", "reset", null);
    const unavailable = new GitHubApiError("server_error", "x", 503);
    const limited = new GitHubApiError("rate_limited", "x", 429, 1_000);
    expect(githubRetryDelay(network, "POST", 1, policy)).toBeNull();
    expect(githubRetryDelay(unavailable, "POST", 1, policy)).toBeNull();
    expect(githubRetryDelay(limited, "POST", 1, policy)).toBe(1_000);
    expect(githubRetryDelay(network, "GET", 1, policy)).toBe(500);
  });

  it("stops waiting when the caller cancels", async () => {
    const controller = new AbortController();
    const { client } = clientWith(
      withToken(() => new Response("", { status: 503 })),
      {
        sleep: async () => {
          controller.abort();
          throw new Error("aborted");
        },
      },
    );
    await expect(
      client.getPullRequest(
        { installationId: "42", owner: "o", name: "r", number: 1 },
        controller.signal,
      ),
    ).rejects.toMatchObject({ category: "canceled" });
  });
});

describe("GitHub API client large pull request diff", () => {
  const diffInput = { installationId: "42", owner: "o", name: "r", number: 9 };
  const entry = (n: number) => ({
    filename: `src/f${n}.ts`,
    status: "modified",
    patch: `@@ -1 +1 @@\n-a${n}\n+b${n}`,
  });

  it("returns the whole diff directly when GitHub serves it", async () => {
    const { client, calls } = clientWith(
      withToken(() => new Response("diff --git a/x b/x\n", { status: 200 })),
    );
    expect(await client.getPullRequestDiff(diffInput)).toBe("diff --git a/x b/x\n");
    expect(calls.filter((c) => c.url.includes("/files"))).toHaveLength(0);
  });

  it("falls back to paged file listing when the diff is too large (406)", async () => {
    const { client, calls } = clientWith(
      withToken((call) => {
        if (call.url.includes("/pulls/9/files?per_page=100&page=1"))
          return jsonResponse(Array.from({ length: 100 }, (_, i) => entry(i)));
        if (call.url.includes("/pulls/9/files?per_page=100&page=2"))
          return jsonResponse([
            entry(100),
            { filename: "new.ts", status: "added", patch: "@@ -0,0 +1 @@\n+x" },
            { filename: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-y" },
            { filename: "b.png", previous_filename: "a.png", status: "renamed" },
          ]);
        return new Response("too large", { status: 406 });
      }),
    );
    const diff = await client.getPullRequestDiff(diffInput);
    expect(calls.filter((c) => c.url.includes("/files"))).toHaveLength(2);
    expect(calls.some((c) => c.url.includes("/git/trees/"))).toBe(false);
    expect(diff.match(/^diff --git /gmu)).toHaveLength(104);
    expect(diff).toContain("diff --git a/src/f0.ts b/src/f0.ts\n--- a/src/f0.ts\n+++ b/src/f0.ts\n@@ -1 +1 @@");
    expect(diff).toContain("new file mode 100644\n--- /dev/null\n+++ b/new.ts");
    expect(diff).toContain("deleted file mode 100644\n--- a/gone.ts\n+++ /dev/null");
    expect(diff).toContain("rename from a.png\nrename to b.png\nBinary files a/a.png and b/b.png differ");
  });

  it("does not hide other errors behind the fallback", async () => {
    const { client } = clientWith(withToken(() => new Response("", { status: 404 })));
    await expect(client.getPullRequestDiff(diffInput)).rejects.toMatchObject({
      category: "not_found",
    });
  });

  it("lists the files GitHub drops beyond its 3000-file window", async () => {
    const { client, calls } = clientWith(
      withToken((call) => {
        if (call.url.includes("/pulls/9/files?per_page=100&page="))
          return jsonResponse(Array.from({ length: 100 }, (_, i) => entry(i)));
        if (call.url.endsWith("/pulls/9")) {
          const accept = String(
            (call.init.headers as Record<string, string>).accept ?? "",
          );
          if (accept.includes("diff")) return new Response("too large", { status: 406 });
          return jsonResponse({
            number: 9,
            changed_files: 3003,
            base: { sha: "base-sha" },
            head: { sha: "head-sha" },
          });
        }
        if (call.url.includes("/git/trees/base-sha?recursive=1"))
          return jsonResponse({
            truncated: false,
            tree: [
              { path: "src/f0.ts", type: "blob", sha: "same" },
              { path: "src/removed.ts", type: "blob", sha: "r1" },
              { path: "src/extra.ts", type: "blob", sha: "e1" },
            ],
          });
        if (call.url.includes("/git/trees/head-sha?recursive=1"))
          return jsonResponse({
            truncated: false,
            tree: [
              { path: "src/f0.ts", type: "blob", sha: "same" },
              { path: "src/extra.ts", type: "blob", sha: "e2" },
              { path: "src/added.ts", type: "blob", sha: "a1" },
            ],
          });
        return new Response("too large", { status: 406 });
      }),
    );
    const diff = await client.getPullRequestDiff(diffInput);
    expect(diff.match(/^diff --git /gmu)).toHaveLength(3003);
    expect(diff).toContain(
      "diff --git a/src/extra.ts b/src/extra.ts\n# apertureprism: patch-not-available",
    );
    expect(diff).toContain(
      "diff --git a/src/removed.ts b/src/removed.ts\ndeleted file mode 100644\n# apertureprism: patch-not-available",
    );
    expect(diff).toContain(
      "diff --git a/src/added.ts b/src/added.ts\nnew file mode 100644\n# apertureprism: patch-not-available",
    );
    expect(calls.some((call) => call.url.includes("/git/trees/"))).toBe(true);
  });

  it("keeps the paged diff when the tree completion fails", async () => {
    const { client } = clientWith(
      withToken((call) => {
        if (call.url.includes("/pulls/9/files?per_page=100&page="))
          return jsonResponse(Array.from({ length: 100 }, (_, i) => entry(i)));
        if (call.url.includes("/git/trees/"))
          return new Response("boom", { status: 500 });
        if (call.url.endsWith("/pulls/9")) {
          const accept = String(
            (call.init.headers as Record<string, string>).accept ?? "",
          );
          if (accept.includes("diff")) return new Response("too large", { status: 406 });
          return jsonResponse({
            number: 9,
            base: { sha: "base-sha" },
            head: { sha: "head-sha" },
          });
        }
        return new Response("too large", { status: 406 });
      }),
    );
    const diff = await client.getPullRequestDiff(diffInput);
    expect(diff.match(/^diff --git /gmu)).toHaveLength(3000);
  });
});
