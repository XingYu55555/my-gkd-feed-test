import http from "node:http";
import type net from "node:net";
import { describe, expect, it } from "vitest";
import { GitHubRestAdapter } from "../../src/adapters/github/index.js";
import { ErrorCode, type RepoSlug } from "../../src/contracts/index.js";

describe("GitHubRestAdapter JSON payload validation", () => {
  it("isolates malformed JSON and unexpected payload shapes from GitHub API as IsolatedError(ERR_INVALID_JSON5)", async () => {
    let nextBody = "{not valid json";
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(nextBody);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const adapter = new GitHubRestAdapter({ apiBaseUrl: `http://127.0.0.1:${addr.port}` });
    const repo = "example/broken" as RepoSlug;

    try {
      // 1) Invalid JSON syntax
      nextBody = "{not valid json";
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 2) null root payload across endpoints
      nextBody = "null";
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 3) items: [null] in searchRepositories
      nextBody = JSON.stringify({ items: [null] });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });

      // 4) assets: [null] in getLatestReleaseAssets
      nextBody = JSON.stringify({ assets: [null] });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 5) String "false" for boolean archived field must be rejected, not coerced to true
      nextBody = JSON.stringify({ full_name: "example/broken", archived: "false" });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      nextBody = JSON.stringify({
        items: [{ full_name: "example/broken", archived: "false" }]
      });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });

      // 6) Empty object {} must be rejected instead of passing with defaults
      nextBody = "{}";
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(
        adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_JSON5 });
      await expect(adapter.getLatestReleaseAssets(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 7) Fractional stargazers_count / size and invalid pushed_at must be rejected as IsolatedError
      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 1.5,
        size: 10
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 10,
        size: 2.5
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify({
        full_name: "example/broken",
        archived: false,
        stargazers_count: 10,
        size: 10,
        pushed_at: "not-a-valid-iso-date"
      });
      await expect(adapter.getRepoMeta(repo)).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      // 8) listContents rejects non-object entry or invalid type, while single file object returns []
      nextBody = JSON.stringify([null]);
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify([{ name: "gkd.json5", path: "dist/gkd.json5", type: "unknown" }]);
      await expect(adapter.listContents(repo, "dist")).rejects.toMatchObject({
        code: ErrorCode.ERR_INVALID_JSON5
      });

      nextBody = JSON.stringify({ type: "file", name: "gkd.json5", path: "dist/gkd.json5" });
      await expect(adapter.listContents(repo, "dist")).resolves.toEqual([]);

      // 9) Valid payload with null pushed_at and non-negative safe ints succeeds
      nextBody = JSON.stringify({
        full_name: "example/ok",
        archived: false,
        disabled: false,
        default_branch: "main",
        stargazers_count: 42,
        size: 100,
        pushed_at: null
      });
      const okMeta = await adapter.getRepoMeta(repo);
      expect(okMeta.notModified).toBe(false);
      if (!okMeta.notModified) {
        expect(okMeta.meta.fullName).toBe("example/ok");
        expect(okMeta.meta.stars).toBe(42);
        expect(okMeta.meta.size).toBe(100);
        expect(okMeta.meta.pushedAt).toBeUndefined();
      }
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
