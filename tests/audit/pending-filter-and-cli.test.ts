import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { isInsideOrEqualPath } from "../../src/composition/cli/audit-review.js";
import { buildCli } from "../../src/composition/cli/index.js";
import { createAggregateDeps, createAuditDeps } from "../../src/composition/container.js";
import { ErrorCode, type VerifiedSourcesOutput } from "../../src/contracts/index.js";
import { sha256Hex } from "../../src/domain/index.js";
import { runAggregate } from "../../src/stages/aggregate/index.js";
import {
  filterPendingReviewItems,
  renderReviewPacks,
  runAudit
} from "../../src/stages/audit/index.js";
import { makeDefaultSubscribeConfig } from "../aggregate/helpers.js";
import { InMemoryAuditHarness } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-review-export-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let buf = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
}

const MULTI_APP_SUB = `{
  id: 901,
  name: "Multi App Review Fixture",
  version: 1,
  globalGroups: [
    {
      key: 0,
      name: "Global Skip",
      matchTime: 5000,
      rules: [{ key: 1, matches: '[text="跳过"]' }]
    }
  ],
  apps: [
    {
      id: "com.example.alpha",
      name: "Alpha App",
      groups: [
        {
          key: 0,
          name: "Splash",
          activityIds: ".Main",
          rules: [
            { key: 1, matches: '[text="跳过"]' },
            { key: 2, position: { left: 10, top: 20 }, matches: '[id="com.example.alpha:id/skip_box"]' }
          ]
        }
      ]
    },
    {
      id: "com.example.beta",
      name: "Beta App",
      groups: [
        {
          key: 0,
          name: "Popup ![img](https://evil.test/x.png)",
          activityIds: ".Home",
          rules: [
            { key: 1, matches: '[text="关闭"]' },
            { key: 2, matches: '[text~="^广告[0-9]+秒$"]' }
          ]
        }
      ]
    }
  ]
}`;

async function setupWorkspaceWithPending(ws: string): Promise<void> {
  const rawBytes = new TextEncoder().encode(MULTI_APP_SUB);
  const rawSha = sha256Hex(rawBytes);
  const blobRel = `.cache/discover/blobs/${rawSha}.blob`;
  await writeFileAtomic(path.join(ws, blobRel), rawBytes);

  const verified: VerifiedSourcesOutput = {
    schemaVersion: 1,
    generatedAt: "2026-12-16T00:00:00.000Z",
    discoverMode: "auto",
    partialRun: false,
    warnings: [],
    stats: {
      totalProbed: 1,
      verifiedCount: 1,
      changedSinceLastDiscoverCount: 1,
      degradedCachedCount: 0,
      redundantSkippedCount: 0,
      deadCount: 0,
      pendingApprovalCount: 0
    },
    sources: [
      {
        sourceId: "gh:example-owner/multi-sub",
        tier: "pinned",
        kind: "original",
        repo: "example-owner/multi-sub",
        defaultBranch: "main",
        resolvedUrl:
          "https://raw.githubusercontent.com/example-owner/multi-sub/main/dist/gkd.json5",
        mirrorUrls: [],
        locateLevel: 1,
        cachedBlobPath: blobRel,
        rawFileSha256: rawSha,
        byteSize: rawBytes.byteLength,
        subscriptionMeta: {
          id: 901,
          name: "Multi App Review Fixture",
          version: 1,
          appCount: 2,
          globalGroupCount: 1,
          validRuleCount: 5
        },
        fingerprints: {
          contentHash: rawSha,
          metadataHash: rawSha,
          totalRuleCount: 5,
          novelRuleCount: 5,
          novelAppCount: 2,
          novelGlobalRuleCount: 1,
          overlapRatio: 0,
          fingerprintIndexPath: `.cache/discover/fingerprints/${rawSha}.json`
        },
        liveness: {
          status: "ALIVE",
          changeSignal: "FIRST_SEEN",
          changedSinceLastDiscover: true,
          lastSubstantiveChangeAt: "2026-12-16T00:00:00.000Z",
          emptyBumpStreak: 0,
          consecutiveFailures: 0,
          lastVerifiedAt: "2026-12-16T00:00:00.000Z"
        },
        federation: {
          hasFeedMeta: false,
          hop: 0,
          upstreams: [],
          cycleWarning: false
        }
      }
    ]
  };

  await writeFileAtomic(
    path.join(ws, ".cache/discover/verified-sources.json"),
    JSON.stringify(verified, null, 2)
  );
  await writeFileAtomic(
    path.join(ws, "config/subscribe.json"),
    JSON.stringify(
      makeDefaultSubscribeConfig({
        apps: {
          mode: "allowlist",
          allowlist: ["com.example.alpha"]
        }
      }),
      null,
      2
    )
  );

  await runAudit(createAuditDeps(ws, { silentLogger: true }));
  await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
}

describe("Focused audit review pack rendering, export manifest safety, and .audit path protection", () => {
  it("renders sanitized focused review packs and enforces strict UTF-8 byte budget without dropping items", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({ sourceId: "gh:example-owner/multi-sub", rawJson5: MULTI_APP_SUB });
    const res = await runAudit(h.createDeps());

    expect(res.pending.pendingCount).toBe(3);
    const mr03Only = filterPendingReviewItems(res.pending.items, { mrCodes: ["mr-03"] });
    expect(mr03Only).toHaveLength(1);

    const packs = renderReviewPacks({
      items: mr03Only,
      maxPackItems: 10,
      maxPackBytes: 16384,
      filterSummary: "app=com.example.beta"
    });
    expect(packs).toHaveLength(1);
    expect(packs[0]?.markdown).toContain("Export filter: app=com.example.beta");
    // External image link inside untrusted group name must be stripped by sanitizer
    expect(packs[0]?.markdown).not.toContain("![img](https://evil.test/x.png)");

    // Strict UTF-8 byte budget enforcement: every rendered pack <= maxPackBytes without dropping any pending item
    for (const limit of [1024, 1500]) {
      const tightPacks = renderReviewPacks({
        items: res.pending.items,
        maxPackItems: 10,
        maxPackBytes: limit,
        filterSummary: "all"
      });
      expect(tightPacks.length).toBeGreaterThanOrEqual(res.pending.items.length);
      for (const pack of tightPacks) {
        const byteLen = Buffer.byteLength(pack.markdown, "utf8");
        expect(byteLen).toBeLessThanOrEqual(limit);
        expect(pack.markdown).toContain("SECURITY NOTICE FOR AI / HUMAN REVIEWERS:");
      }
      const combined = tightPacks.map((p) => p.markdown).join("\n");
      for (const pendingItem of res.pending.items) {
        expect(combined).toContain(pendingItem.ruleFingerprint);
      }
    }
  });

  it("exports focused review pack to a single file via CLI audit export-review", async () => {
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);
    const cli = buildCli(ws);

    const exportPath = path.join(ws, "exports/alpha-review.md");
    const exportOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        exportPath,
        "--json"
      ]);
    });
    const exportJson = JSON.parse(exportOut) as {
      matchedCount: number;
      packCount: number;
      files: string[];
    };
    expect(exportJson.matchedCount).toBe(1);
    expect(exportJson.packCount).toBe(1);
    expect(exportJson.files).toEqual([exportPath]);
    expect(existsSync(exportPath)).toBe(true);
    const exportedMd = readFileSync(exportPath, "utf8");
    expect(exportedMd).toContain("com.example.alpha");
    expect(exportedMd).not.toContain("com.example.beta");
  });

  it("rejects exporting into .audit, cleans only manifest-owned files on re-export/zero-match, and rejects empty filter arguments", async () => {
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);

    const managedPackPath = path.join(ws, ".audit/review-pack-01.md");
    expect(existsSync(managedPackPath)).toBe(true);
    const originalManagedContent = readFileSync(managedPackPath, "utf8");

    // 1) Reject exporting into .audit or a file inside .audit
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "export-review", "--out", ".audit"])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--out",
        ".audit/review-pack-01.md"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(readFileSync(managedPackPath, "utf8")).toBe(originalManagedContent);

    // 2) Multi-pack -> single-pack -> zero-match cleanup in a directory with an unrelated user file
    const exportDir = path.join(ws, "user-exports");
    const unrelatedFile = path.join(exportDir, "my-notes.md");
    await writeFileAtomic(unrelatedFile, "keep me");

    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--max-items",
        "1",
        "--out",
        exportDir,
        "--json"
      ]);
    });
    expect(existsSync(path.join(exportDir, "review-pack-01.md"))).toBe(true);
    expect(existsSync(path.join(exportDir, "review-pack-02.md"))).toBe(true);
    expect(existsSync(path.join(exportDir, "review-pack-03.md"))).toBe(true);
    expect(existsSync(unrelatedFile)).toBe(true);

    // Narrow to 1 pack -> stale pack-02 and pack-03 are removed, user file stays
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        exportDir,
        "--json"
      ]);
    });
    expect(existsSync(path.join(exportDir, "review-pack-01.md"))).toBe(true);
    expect(existsSync(path.join(exportDir, "review-pack-02.md"))).toBe(false);
    expect(existsSync(path.join(exportDir, "review-pack-03.md"))).toBe(false);
    expect(readFileSync(unrelatedFile, "utf8")).toBe("keep me");

    // Zero-match -> prior pack-01 and manifest are removed, user file stays
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.nonexistent",
        "--out",
        exportDir,
        "--json"
      ]);
    });
    expect(existsSync(path.join(exportDir, "review-pack-01.md"))).toBe(false);
    expect(existsSync(path.join(exportDir, ".gkd-export-manifest.json"))).toBe(false);
    expect(readFileSync(unrelatedFile, "utf8")).toBe("keep me");

    // 3) Reject explicit empty filter values instead of silently widening scope
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--app", ","])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--mr", "   "])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "list-pending", "--query", "   "])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "export-review", "--out", "   "])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
  });

  it("refuses to overwrite or delete user-modified slices, preserves standalone exports on directory --limit 0, and rejects symlinked .audit paths", async () => {
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);

    const managedPackPath = path.join(ws, ".audit/review-pack-01.md");
    const originalManagedContent = readFileSync(managedPackPath, "utf8");

    // (a) Export 3 slices, manually edit slice 2, then narrow to 1 slice -> MUST refuse without deleting user edits
    const editedDir = path.join(ws, "edited-exports");
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--max-items",
        "1",
        "--out",
        editedDir,
        "--json"
      ]);
    });
    const slice1Path = path.join(editedDir, "review-pack-01.md");
    const slice2Path = path.join(editedDir, "review-pack-02.md");
    const slice3Path = path.join(editedDir, "review-pack-03.md");
    const originalSlice1 = readFileSync(slice1Path, "utf8");
    const editedSlice2Content = `${readFileSync(slice2Path, "utf8")}\n<!-- user draft note -->\n`;
    writeFileSync(slice2Path, editedSlice2Content, "utf8");

    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        editedDir,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });

    // User's edited slice 2 AND untouched sibling slices must remain intact (zero partial writes/deletes)
    expect(existsSync(slice2Path)).toBe(true);
    expect(readFileSync(slice2Path, "utf8")).toBe(editedSlice2Content);
    expect(readFileSync(slice1Path, "utf8")).toBe(originalSlice1);
    expect(existsSync(slice3Path)).toBe(true);

    // Also refuse to overwrite when slice 1 itself was edited by the user
    const editedDirOverwrite = path.join(ws, "edited-overwrite");
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        editedDirOverwrite,
        "--json"
      ]);
    });
    const overwriteTarget = path.join(editedDirOverwrite, "review-pack-01.md");
    const userDraft1 = `${readFileSync(overwriteTarget, "utf8")}\n<!-- edited slice 1 -->\n`;
    writeFileSync(overwriteTarget, userDraft1, "utf8");
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.beta",
        "--out",
        editedDirOverwrite,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(readFileSync(overwriteTarget, "utf8")).toBe(userDraft1);

    // (b) Standalone file export preserved when a directory --limit 0 export runs in the same directory
    const sharedDir = path.join(ws, "shared-exports");
    const standaloneFile = path.join(sharedDir, "review-pack-01.md");
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        standaloneFile,
        "--json"
      ]);
    });
    expect(existsSync(standaloneFile)).toBe(true);
    const standaloneContent = readFileSync(standaloneFile, "utf8");

    // Directory --limit 0 must NOT delete the standalone export
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--limit",
        "0",
        "--out",
        sharedDir,
        "--json"
      ]);
    });
    expect(existsSync(standaloneFile)).toBe(true);
    expect(readFileSync(standaloneFile, "utf8")).toBe(standaloneContent);

    // Directory export producing review-pack-01.md must also refuse to clobber the standalone-owned file
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.beta",
        "--out",
        sharedDir,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(readFileSync(standaloneFile, "utf8")).toBe(standaloneContent);

    // (c) Symlink / junction pointing to .audit must be rejected
    const auditLink = path.join(ws, "audit-symlink");
    symlinkSync(
      path.join(ws, ".audit"),
      auditLink,
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(
      buildCli(ws).parseAsync(["node", "gkd-feed", "audit", "export-review", "--out", auditLink])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--out",
        path.join(auditLink, "review-pack-01.md")
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    // Also reject paths inside .audit starting with ".." like .audit/..draft (direct and via symlink)
    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--out",
        ".audit/..draft"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(existsSync(path.join(ws, ".audit/..draft"))).toBe(false);

    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--out",
        path.join(auditLink, "..draft")
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(existsSync(path.join(ws, ".audit/..draft"))).toBe(false);
    expect(readFileSync(managedPackPath, "utf8")).toBe(originalManagedContent);
  });

  it("rejects manifests with non-export filenames or non-contiguous slice numbers without filesystem side effects", async () => {
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);

    // (a) Directory manifest tampered to include my-notes.md with a valid SHA-256 hash
    const dirOut = path.join(ws, "tampered-dir");
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        dirOut,
        "--json"
      ]);
    });
    const pack1Path = path.join(dirOut, "review-pack-01.md");
    const pack1Original = readFileSync(pack1Path, "utf8");
    const userNotesPath = path.join(dirOut, "my-notes.md");
    const userNotesContent = "# Personal review notes\nDo not delete me.\n";
    writeFileSync(userNotesPath, userNotesContent, "utf8");

    const manifestPath = path.join(dirOut, ".gkd-export-manifest.json");
    const manifestObj = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      schemaVersion: number;
      targetMode: string;
      targetPath: string;
      files: Record<string, string>;
    };
    const tamperedNotesManifest = {
      ...manifestObj,
      files: {
        ...manifestObj.files,
        "my-notes.md": sha256Hex(Buffer.from(userNotesContent, "utf8"))
      }
    };
    const tamperedNotesRaw = `${JSON.stringify(tamperedNotesManifest, null, 2)}\n`;
    writeFileSync(manifestPath, tamperedNotesRaw, "utf8");

    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--limit",
        "0",
        "--out",
        dirOut,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });

    // Zero filesystem side effects: my-notes.md, review-pack-01.md, and manifest stay intact
    expect(existsSync(userNotesPath)).toBe(true);
    expect(readFileSync(userNotesPath, "utf8")).toBe(userNotesContent);
    expect(existsSync(pack1Path)).toBe(true);
    expect(readFileSync(pack1Path, "utf8")).toBe(pack1Original);
    expect(readFileSync(manifestPath, "utf8")).toBe(tamperedNotesRaw);

    // (b) Directory manifest with non-contiguous numbering (01 and 03, missing 02)
    const pack3Path = path.join(dirOut, "review-pack-03.md");
    writeFileSync(pack3Path, "stray pack 03", "utf8");
    const gapManifest = {
      ...manifestObj,
      files: {
        ...manifestObj.files,
        "review-pack-03.md": sha256Hex(Buffer.from("stray pack 03", "utf8"))
      }
    };
    writeFileSync(manifestPath, `${JSON.stringify(gapManifest, null, 2)}\n`, "utf8");

    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--limit",
        "0",
        "--out",
        dirOut,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(existsSync(pack1Path)).toBe(true);
    expect(existsSync(pack3Path)).toBe(true);

    // (c) Single-file manifest tampered to claim an unrelated file or invalid single split name
    const fileDir = path.join(ws, "tampered-file");
    const singleFileOut = path.join(fileDir, "focused.md");
    await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        singleFileOut,
        "--json"
      ]);
    });
    const singleManifestPath = path.join(fileDir, ".focused.md.gkd-export-manifest.json");
    const singleManifest = JSON.parse(readFileSync(singleManifestPath, "utf8")) as {
      schemaVersion: number;
      targetMode: string;
      targetPath: string;
      files: Record<string, string>;
    };
    const extraFile = path.join(fileDir, "focused-01.md");
    writeFileSync(extraFile, "unrelated slice", "utf8");
    writeFileSync(
      singleManifestPath,
      `${JSON.stringify(
        {
          ...singleManifest,
          files: {
            "focused-01.md": sha256Hex(Buffer.from("unrelated slice", "utf8"))
          }
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    await expect(
      buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--limit",
        "0",
        "--out",
        singleFileOut,
        "--json"
      ])
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CONFIG });
    expect(existsSync(singleFileOut)).toBe(true);
    expect(existsSync(extraFile)).toBe(true);
  });

  it("uses path.sep cleanly in isInsideOrEqualPath for POSIX and Windows path semantics", async () => {
    // On POSIX, backslash is a valid filename character, NOT a path separator:
    // .audit/..\draft is INSIDE .audit (must be rejected), while ..draft outside .audit is permitted.
    expect(isInsideOrEqualPath("/ws/.audit/..\\draft", "/ws/.audit", path.posix)).toBe(true);
    expect(isInsideOrEqualPath("/ws/.audit/..draft", "/ws/.audit", path.posix)).toBe(true);
    expect(isInsideOrEqualPath("/ws/.audit", "/ws/.audit", path.posix)).toBe(true);
    expect(isInsideOrEqualPath("/ws/..draft", "/ws/.audit", path.posix)).toBe(false);
    expect(isInsideOrEqualPath("/ws/.audit/../draft", "/ws/.audit", path.posix)).toBe(false);
    expect(isInsideOrEqualPath("/ws", "/ws/.audit", path.posix)).toBe(false);

    // On Windows, backslash IS the path separator:
    // .audit\..draft stays inside .audit, while .audit\..\draft escapes outside .audit.
    expect(isInsideOrEqualPath("C:\\ws\\.audit\\..draft", "C:\\ws\\.audit", path.win32)).toBe(true);
    expect(isInsideOrEqualPath("C:\\WS\\.AUDIT\\sub.md", "c:\\ws\\.audit", path.win32)).toBe(true);
    expect(isInsideOrEqualPath("C:\\ws\\.audit\\..\\draft", "C:\\ws\\.audit", path.win32)).toBe(
      false
    );
    expect(isInsideOrEqualPath("C:\\ws\\..draft", "C:\\ws\\.audit", path.win32)).toBe(false);
    expect(isInsideOrEqualPath("D:\\other\\out.md", "C:\\ws\\.audit", path.win32)).toBe(false);

    // End-to-end CLI check: exporting to ..draft outside .audit is permitted
    const ws = makeTempDir();
    await setupWorkspaceWithPending(ws);
    const outsideDraftDir = path.join(ws, "..draft");
    const out = await captureStdout(async () => {
      await buildCli(ws).parseAsync([
        "node",
        "gkd-feed",
        "audit",
        "export-review",
        "--app",
        "com.example.alpha",
        "--out",
        outsideDraftDir,
        "--json"
      ]);
    });
    const parsed = JSON.parse(out) as { matchedCount: number; files: string[] };
    expect(parsed.matchedCount).toBe(1);
    expect(parsed.files).toEqual([path.join(outsideDraftDir, "review-pack-01.md")]);
    expect(existsSync(path.join(outsideDraftDir, "review-pack-01.md"))).toBe(true);
  });
});
