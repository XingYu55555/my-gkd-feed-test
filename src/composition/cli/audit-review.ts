import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import {
  DiskAuditLedgerStoreAdapter,
  readTextIfExists,
  writeFileAtomic
} from "../../adapters/storage/index.js";
import {
  ErrorCode,
  ExitCode,
  FatalError,
  type PendingReviewItem,
  type PendingReviewOutput,
  resolveWorkspacePaths
} from "../../contracts/index.js";
import {
  collectItemAppIds,
  collectItemMrCodes,
  filterPendingReviewItems,
  type PendingReviewFilter,
  renderReviewPacks,
  summarizePendingReviewItems
} from "../../stages/audit/index.js";
import { createListOptionCollector, parsePositiveIntOption } from "./cli-helpers.js";
import { resolveSubscribedAppIdSet } from "./subscription-state.js";

export interface PendingFilterCliOptions {
  readonly app?: string[];
  readonly scope?: string;
  readonly subscribed?: boolean;
  readonly mr?: string[];
  readonly query?: string;
  readonly limit?: string;
}

type ExportTargetMode = "directory" | "file";

interface ExportManifest {
  readonly schemaVersion: 2;
  readonly targetMode: ExportTargetMode;
  readonly targetPath: string;
  readonly files: Readonly<Record<string, string>>;
}

type ReadManifestResult =
  | { readonly status: "missing" }
  | { readonly status: "invalid" }
  | { readonly status: "valid"; readonly manifest: ExportManifest };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EXPORT_MANIFEST_SUFFIX = ".gkd-export-manifest.json";

function sha256BufferHex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

type PathCompareImpl = Pick<typeof path, "resolve" | "relative" | "isAbsolute" | "sep">;

function normalizePathForCompare(
  p: string,
  pathImpl: PathCompareImpl = path,
  caseInsensitive: boolean = pathImpl === path.win32 ||
    (pathImpl === path && process.platform === "win32")
): string {
  const resolved = pathImpl.resolve(p);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function normalizeFileNameForCompare(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

export function isInsideOrEqualPath(
  targetPath: string,
  protectedDir: string,
  pathImpl: PathCompareImpl = path
): boolean {
  const caseInsensitive =
    pathImpl === path.win32 || (pathImpl === path && process.platform === "win32");
  const targetNorm = normalizePathForCompare(targetPath, pathImpl, caseInsensitive);
  const dirNorm = normalizePathForCompare(protectedDir, pathImpl, caseInsensitive);
  const rel = pathImpl.relative(dirNorm, targetNorm);
  if (rel === "" || rel === ".") {
    return true;
  }
  const isOutside = rel === ".." || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel);
  return !isOutside;
}

async function resolveRealPathWithAncestors(targetPath: string, depth = 0): Promise<string> {
  if (depth > 16) {
    return path.resolve(targetPath);
  }
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (true) {
    try {
      const realCurrent = await realpath(current);
      return tail.length > 0 ? path.join(realCurrent, ...tail.reverse()) : realCurrent;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      // Handle dangling symlinks so a symlink pointing into .audit is still resolved
      try {
        const linkStat = await lstat(current);
        if (linkStat.isSymbolicLink()) {
          const linkTarget = await readlink(current);
          const resolvedLink = path.resolve(path.dirname(current), linkTarget);
          const rejoined =
            tail.length > 0 ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
          return resolveRealPathWithAncestors(rejoined, depth + 1);
        }
      } catch {
        // Not a symlink; continue walking ancestors
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function buildExportFileName(
  targetMode: ExportTargetMode,
  targetPath: string,
  packIndex: number,
  totalPacks: number
): string {
  const indexLabel = String(packIndex).padStart(2, "0");
  if (targetMode === "directory") {
    return `review-pack-${indexLabel}.md`;
  }
  const baseName = path.basename(targetPath);
  if (totalPacks === 1) {
    return baseName;
  }
  const stem = baseName.slice(0, -3);
  return `${stem}-${indexLabel}.md`;
}

function isSafeManifestFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    path.basename(name) === name &&
    !name.endsWith(EXPORT_MANIFEST_SUFFIX)
  );
}

function isValidManifestFilesForTarget(
  targetMode: ExportTargetMode,
  targetPath: string,
  files: Readonly<Record<string, string>>
): boolean {
  const names = Object.keys(files);
  if (names.length === 0) {
    return false;
  }
  if (targetMode === "file" && !path.basename(targetPath).toLowerCase().endsWith(".md")) {
    return false;
  }

  const expectedExact = new Set<string>();
  const expectedNorm = new Set<string>();
  for (let i = 1; i <= names.length; i += 1) {
    const expected = buildExportFileName(targetMode, targetPath, i, names.length);
    expectedExact.add(expected);
    expectedNorm.add(normalizeFileNameForCompare(expected));
  }
  if (expectedNorm.size !== names.length) {
    return false;
  }

  const seenNorm = new Set<string>();
  for (const name of names) {
    if (!isSafeManifestFileName(name)) {
      return false;
    }
    const norm = normalizeFileNameForCompare(name);
    if (seenNorm.has(norm)) {
      return false;
    }
    if (targetMode === "directory") {
      if (!expectedExact.has(name)) {
        return false;
      }
    } else if (!expectedNorm.has(norm)) {
      return false;
    }
    seenNorm.add(norm);
  }
  return seenNorm.size === expectedNorm.size;
}

function parseExportManifestPayload(raw: string): ExportManifest | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.schemaVersion !== 2 ||
      (parsed.targetMode !== "directory" && parsed.targetMode !== "file") ||
      typeof parsed.targetPath !== "string" ||
      parsed.targetPath.trim().length === 0 ||
      !parsed.files ||
      typeof parsed.files !== "object" ||
      Array.isArray(parsed.files)
    ) {
      return null;
    }
    const files: Record<string, string> = {};
    for (const [name, hash] of Object.entries(parsed.files as Record<string, unknown>)) {
      if (!isSafeManifestFileName(name) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
        return null;
      }
      files[name] = hash;
    }
    if (!isValidManifestFilesForTarget(parsed.targetMode, parsed.targetPath, files)) {
      return null;
    }
    return {
      schemaVersion: 2,
      targetMode: parsed.targetMode,
      targetPath: parsed.targetPath,
      files
    };
  } catch {
    return null;
  }
}

async function readExportManifest(
  manifestPath: string,
  expectedMode: ExportTargetMode,
  expectedRealTargetPath: string
): Promise<ReadManifestResult> {
  const raw = await readTextIfExists(manifestPath);
  if (raw === null) return { status: "missing" };
  const parsed = parseExportManifestPayload(raw);
  if (!parsed) return { status: "invalid" };
  if (
    parsed.targetMode !== expectedMode ||
    normalizePathForCompare(parsed.targetPath) !==
      normalizePathForCompare(expectedRealTargetPath) ||
    !isValidManifestFilesForTarget(expectedMode, expectedRealTargetPath, parsed.files)
  ) {
    return { status: "invalid" };
  }
  return { status: "valid", manifest: parsed };
}

async function collectOtherManifestClaimedFiles(
  manifestDir: string,
  ownManifestPath: string
): Promise<Set<string>> {
  const claimed = new Set<string>();
  const ownNorm = normalizePathForCompare(ownManifestPath);
  let entries: string[];
  try {
    entries = await readdir(manifestDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return claimed;
    }
    throw err;
  }

  for (const entry of entries) {
    if (!entry.endsWith(EXPORT_MANIFEST_SUFFIX)) continue;
    const candidatePath = path.join(manifestDir, entry);
    if (normalizePathForCompare(candidatePath) === ownNorm) continue;
    const raw = await readTextIfExists(candidatePath);
    if (raw === null) continue;
    const parsed = parseExportManifestPayload(raw);
    if (!parsed) continue;
    for (const name of Object.keys(parsed.files)) {
      claimed.add(normalizeFileNameForCompare(name));
    }
  }
  return claimed;
}

async function assertOutsideManagedAuditDir(
  candidatePath: string,
  managedAuditDir: string,
  realManagedAuditDir: string
): Promise<string> {
  const realCandidate = await resolveRealPathWithAncestors(candidatePath);
  if (
    isInsideOrEqualPath(candidatePath, managedAuditDir) ||
    isInsideOrEqualPath(realCandidate, realManagedAuditDir)
  ) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Refusing to export review packs into managed audit directory '${managedAuditDir}'. Choose an output path outside .audit/.`
    );
  }
  return realCandidate;
}

export async function buildPendingFilterFromCli(
  workspaceRoot: string,
  opts: PendingFilterCliOptions,
  allItems: readonly PendingReviewItem[]
): Promise<{
  readonly filter: PendingReviewFilter;
  readonly subscribedSet: ReadonlySet<string>;
  readonly summaryLabel: string;
}> {
  let scope: "app" | "global" | undefined;
  if (opts.scope !== undefined) {
    const norm = opts.scope.trim().toLowerCase();
    if (norm !== "app" && norm !== "global") {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CONFIG,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Invalid --scope value '${opts.scope}': expected 'app' or 'global'`
      );
    }
    scope = norm;
  }

  let normalizedQuery: string | undefined;
  if (opts.query !== undefined) {
    const trimmed = opts.query.trim();
    if (trimmed.length === 0) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CONFIG,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        "Invalid --query value: empty filter value is not allowed"
      );
    }
    normalizedQuery = trimmed;
  }

  const limit = parsePositiveIntOption(opts.limit, "--limit", 0);
  const allAppsInPending = new Set<string>();
  for (const item of allItems) {
    for (const appId of collectItemAppIds(item)) {
      allAppsInPending.add(appId);
    }
  }
  const subscribedSet = await resolveSubscribedAppIdSet(workspaceRoot, [...allAppsInPending]);

  const filter: PendingReviewFilter = {
    ...(opts.app && opts.app.length > 0 ? { appIds: opts.app } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(opts.subscribed ? { subscribedAppIds: subscribedSet } : {}),
    ...(opts.mr && opts.mr.length > 0 ? { mrCodes: opts.mr } : {}),
    ...(normalizedQuery !== undefined ? { query: normalizedQuery } : {}),
    ...(limit !== undefined ? { limit } : {})
  };

  const labelParts: string[] = [];
  if (scope) labelParts.push(`scope=${scope}`);
  if (opts.subscribed) labelParts.push("subscribed=true");
  if (opts.app && opts.app.length > 0) labelParts.push(`apps=${opts.app.join(",")}`);
  if (opts.mr && opts.mr.length > 0) labelParts.push(`mr=${opts.mr.join(",")}`);
  if (normalizedQuery !== undefined) labelParts.push(`query=${normalizedQuery}`);
  if (limit !== undefined) labelParts.push(`limit=${limit}`);

  return {
    filter,
    subscribedSet,
    summaryLabel: labelParts.length > 0 ? labelParts.join(" ") : "all"
  };
}

async function loadPendingOrFail(workspaceRoot: string): Promise<PendingReviewOutput> {
  const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
  const pending = await ledgerStore.loadPendingReviewIfPresent();
  if (!pending) {
    throw new FatalError(
      ErrorCode.ERR_RUNTIME_ARTIFACT_MISSING,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "Missing .audit/pending-review.json; run 'gkd-feed audit' first"
    );
  }
  return pending;
}

export function registerAuditPendingCommands(auditCmd: Command, workspaceRoot: string): void {
  auditCmd
    .command("list-pending")
    .description(
      "List and filter pending review items in .audit/pending-review.json by app, scope, or MR code"
    )
    .option(
      "--app <appId>",
      "Filter by Android appId (repeatable or comma-separated)",
      createListOptionCollector("--app"),
      []
    )
    .option("--scope <scope>", "Filter by scope: app or global")
    .option("--subscribed", "Only show pending items for currently subscribed apps")
    .option(
      "--mr <code>",
      "Filter by MR code (repeatable or comma-separated)",
      createListOptionCollector("--mr"),
      []
    )
    .option(
      "--query <kw>",
      "Filter by keyword across appId, sourceId, group/rule name, or behavior"
    )
    .option("--limit <n>", "Limit number of returned items")
    .option("--json", "Output JSON")
    .action(async (opts: PendingFilterCliOptions & { json?: boolean }) => {
      const isJson = Boolean(opts.json ?? auditCmd.opts().json);
      const pending = await loadPendingOrFail(workspaceRoot);
      const { filter, subscribedSet, summaryLabel } = await buildPendingFilterFromCli(
        workspaceRoot,
        opts,
        pending.items
      );
      const matched = filterPendingReviewItems(pending.items, filter);
      const overallSummary = summarizePendingReviewItems(pending.items, subscribedSet);
      const matchedSummary = summarizePendingReviewItems(matched, subscribedSet);

      if (isJson) {
        process.stdout.write(
          `${JSON.stringify({
            filter: summaryLabel,
            totalPendingCount: pending.pendingCount,
            matchedCount: matched.length,
            overall: {
              globalCount: overallSummary.globalCount,
              appItemCount: overallSummary.appItemCount,
              distinctAppsCount: overallSummary.distinctAppsCount,
              subscribedAppItemCount: overallSummary.subscribedAppItemCount
            },
            matchedSummary,
            items: matched.map((item) => ({
              ruleFingerprint: item.ruleFingerprint,
              scope: item.scope,
              reviewScope: item.reviewScope,
              appIds: collectItemAppIds(item),
              mrCodes: collectItemMrCodes(item),
              behaviorSummary: item.behaviorSummary,
              sources: [...new Set(item.occurrences.map((o) => o.sourceId))].sort(),
              occurrenceCount: item.occurrences.length,
              ...(item.advisory ? { advisoryConsensus: item.advisory.consensus } : {})
            }))
          })}\n`
        );
        return;
      }

      process.stdout.write(
        `Pending review summary: total=${pending.pendingCount} (global=${overallSummary.globalCount}, apps=${overallSummary.appItemCount} across ${overallSummary.distinctAppsCount} apps, subscribedApps=${overallSummary.subscribedAppItemCount})\n`
      );
      process.stdout.write(`Matched (${summaryLabel}): ${matched.length} item(s)\n`);
      if (matched.length === 0) {
        return;
      }

      for (const item of matched) {
        const apps = collectItemAppIds(item);
        const scopeLabel = item.scope === "global" ? "global:*" : apps.join(",") || "app:*";
        const mrCodes = collectItemMrCodes(item).join(",") || "none";
        const sources = [...new Set(item.occurrences.map((o) => o.sourceId))].join(",");
        process.stdout.write(
          `- [${item.ruleFingerprint.slice(0, 12)}] (${scopeLabel}) [${mrCodes}] src=${sources} | ${item.behaviorSummary}\n`
        );
      }
    });

  auditCmd
    .command("export-review")
    .description(
      "Export a focused, sanitized Markdown review pack from .audit/pending-review.json on demand"
    )
    .option(
      "--app <appId>",
      "Filter by Android appId (repeatable or comma-separated)",
      createListOptionCollector("--app"),
      []
    )
    .option("--scope <scope>", "Filter by scope: app or global")
    .option("--subscribed", "Only export pending items for currently subscribed apps")
    .option(
      "--mr <code>",
      "Filter by MR code (repeatable or comma-separated)",
      createListOptionCollector("--mr"),
      []
    )
    .option(
      "--query <kw>",
      "Filter by keyword across appId, sourceId, group/rule name, or behavior"
    )
    .option("--limit <n>", "Limit number of exported items")
    .option("--out <path>", "Output .md file or directory (writes to stdout when omitted)")
    .option("--max-items <n>", "Max items per exported review pack (defaults to audit-policy)")
    .option(
      "--max-bytes <n>",
      "Max UTF-8 bytes per exported review pack (defaults to audit-policy)"
    )
    .option("--json", "Output JSON summary")
    .action(
      async (
        opts: PendingFilterCliOptions & {
          out?: string;
          maxItems?: string;
          maxBytes?: string;
          json?: boolean;
        }
      ) => {
        const isJson = Boolean(opts.json ?? auditCmd.opts().json);
        const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
        const [pending, policy] = await Promise.all([
          loadPendingOrFail(workspaceRoot),
          ledgerStore.loadPolicy()
        ]);
        const { filter, summaryLabel } = await buildPendingFilterFromCli(
          workspaceRoot,
          opts,
          pending.items
        );
        const matched = filterPendingReviewItems(pending.items, filter);
        const maxPackItems =
          parsePositiveIntOption(opts.maxItems, "--max-items", 1) ?? policy.limits.maxPackItems;
        const maxPackBytes =
          parsePositiveIntOption(opts.maxBytes, "--max-bytes", 1024) ?? policy.limits.maxPackBytes;

        const packs = renderReviewPacks({
          items: matched,
          maxPackItems,
          maxPackBytes,
          filterSummary: summaryLabel,
          policyMode: pending.policyMode,
          pendingDisposition: pending.pendingDisposition
        });

        const writtenFiles: string[] = [];
        if (opts.out !== undefined) {
          const outArg = opts.out.trim();
          if (outArg.length === 0) {
            throw new FatalError(
              ErrorCode.ERR_INVALID_CONFIG,
              ExitCode.INVALID_INPUT_OR_CONTRACT,
              "Invalid --out value: empty output path is not allowed"
            );
          }

          const absOut = path.isAbsolute(outArg) ? outArg : path.resolve(workspaceRoot, outArg);
          const paths = resolveWorkspacePaths(workspaceRoot);
          const managedAuditDir = path.dirname(paths.audit.pendingReview);
          const realManagedAuditDir = await resolveRealPathWithAncestors(managedAuditDir);
          const realAbsOut = await assertOutsideManagedAuditDir(
            absOut,
            managedAuditDir,
            realManagedAuditDir
          );

          const isMdFile = absOut.toLowerCase().endsWith(".md");
          const targetMode: ExportTargetMode = isMdFile ? "file" : "directory";

          try {
            const outLstat = await lstat(absOut);
            if (isMdFile) {
              if (outLstat.isSymbolicLink() || outLstat.isDirectory()) {
                throw new FatalError(
                  ErrorCode.ERR_INVALID_CONFIG,
                  ExitCode.INVALID_INPUT_OR_CONTRACT,
                  `Refusing to export review pack to '${absOut}': expected regular .md file path`
                );
              }
            } else {
              const outStat = await stat(absOut);
              if (!outStat.isDirectory()) {
                throw new FatalError(
                  ErrorCode.ERR_INVALID_CONFIG,
                  ExitCode.INVALID_INPUT_OR_CONTRACT,
                  `Refusing to export review packs to '${absOut}': output path exists and is not a directory`
                );
              }
            }
          } catch (err) {
            if (err instanceof FatalError) throw err;
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ENOENT") {
              throw err;
            }
          }

          const manifestDir = isMdFile ? path.dirname(absOut) : absOut;
          await assertOutsideManagedAuditDir(manifestDir, managedAuditDir, realManagedAuditDir);
          const manifestPath = isMdFile
            ? path.join(manifestDir, `.${path.basename(absOut)}${EXPORT_MANIFEST_SUFFIX}`)
            : path.join(manifestDir, EXPORT_MANIFEST_SUFFIX);

          const prevManifestState = await readExportManifest(manifestPath, targetMode, realAbsOut);
          if (prevManifestState.status === "invalid") {
            throw new FatalError(
              ErrorCode.ERR_INVALID_CONFIG,
              ExitCode.INVALID_INPUT_OR_CONTRACT,
              `Refusing to export into '${absOut}': existing export manifest '${manifestPath}' is invalid or belongs to a different target`
            );
          }

          const ownedFilesByNorm = new Map<
            string,
            { readonly name: string; readonly sha256: string }
          >();
          if (prevManifestState.status === "valid") {
            for (const [name, sha256] of Object.entries(prevManifestState.manifest.files)) {
              ownedFilesByNorm.set(normalizeFileNameForCompare(name), { name, sha256 });
            }
          }

          const claimedByOtherManifests = await collectOtherManifestClaimedFiles(
            manifestDir,
            manifestPath
          );

          const plannedWrites: Array<{
            readonly targetPath: string;
            readonly basename: string;
            readonly normName: string;
            readonly bytes: Buffer;
            readonly sha256: string;
          }> = [];

          for (const pack of packs) {
            const basename = buildExportFileName(targetMode, absOut, pack.packIndex, packs.length);
            const targetPath = isMdFile
              ? path.join(path.dirname(absOut), basename)
              : path.join(absOut, basename);
            const bytes = Buffer.from(pack.markdown, "utf8");
            plannedWrites.push({
              targetPath,
              basename,
              normName: normalizeFileNameForCompare(basename),
              bytes,
              sha256: sha256BufferHex(bytes)
            });
          }

          // Preflight ALL target writes before modifying or deleting any file
          for (const planned of plannedWrites) {
            await assertOutsideManagedAuditDir(
              planned.targetPath,
              managedAuditDir,
              realManagedAuditDir
            );
            if (claimedByOtherManifests.has(planned.normName)) {
              throw new FatalError(
                ErrorCode.ERR_INVALID_CONFIG,
                ExitCode.INVALID_INPUT_OR_CONTRACT,
                `Refusing to overwrite '${planned.targetPath}': file is owned by another export target`
              );
            }
            let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
            try {
              existingStat = await lstat(planned.targetPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
              }
            }
            if (existingStat !== null) {
              if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
                throw new FatalError(
                  ErrorCode.ERR_INVALID_CONFIG,
                  ExitCode.INVALID_INPUT_OR_CONTRACT,
                  `Refusing to overwrite non-regular file or symlink '${planned.targetPath}'`
                );
              }
              const owned = ownedFilesByNorm.get(planned.normName);
              if (!owned) {
                throw new FatalError(
                  ErrorCode.ERR_INVALID_CONFIG,
                  ExitCode.INVALID_INPUT_OR_CONTRACT,
                  `Refusing to overwrite unmanaged file '${planned.targetPath}'. Remove it manually or choose a fresh output path.`
                );
              }
              const existingBytes = await readFile(planned.targetPath);
              if (sha256BufferHex(existingBytes) !== owned.sha256) {
                throw new FatalError(
                  ErrorCode.ERR_INVALID_CONFIG,
                  ExitCode.INVALID_INPUT_OR_CONTRACT,
                  `Refusing to overwrite modified file '${planned.targetPath}': content changed since last export`
                );
              }
            }
          }

          // Preflight ALL stale-file deletions before modifying or deleting any file
          const nextNormSet = new Set(plannedWrites.map((w) => w.normName));
          const pathsToDelete: string[] = [];
          for (const [normName, owned] of ownedFilesByNorm.entries()) {
            if (nextNormSet.has(normName)) continue;
            if (claimedByOtherManifests.has(normName)) {
              throw new FatalError(
                ErrorCode.ERR_INVALID_CONFIG,
                ExitCode.INVALID_INPUT_OR_CONTRACT,
                `Refusing to delete '${path.join(manifestDir, owned.name)}': file is owned by another export target`
              );
            }
            const prevPath = path.join(manifestDir, owned.name);
            await assertOutsideManagedAuditDir(prevPath, managedAuditDir, realManagedAuditDir);
            let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
            try {
              existingStat = await lstat(prevPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
              }
            }
            if (existingStat === null) {
              continue;
            }
            if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
              throw new FatalError(
                ErrorCode.ERR_INVALID_CONFIG,
                ExitCode.INVALID_INPUT_OR_CONTRACT,
                `Refusing to delete non-regular file or symlink '${prevPath}'`
              );
            }
            const existingBytes = await readFile(prevPath);
            if (sha256BufferHex(existingBytes) !== owned.sha256) {
              throw new FatalError(
                ErrorCode.ERR_INVALID_CONFIG,
                ExitCode.INVALID_INPUT_OR_CONTRACT,
                `Refusing to delete modified file '${prevPath}': content changed since last export`
              );
            }
            pathsToDelete.push(prevPath);
          }

          // All preflight safety checks passed -> commit writes, clean verified stale files, update manifest
          const nextManifestFiles: Record<string, string> = {};
          for (const planned of plannedWrites) {
            await writeFileAtomic(planned.targetPath, planned.bytes);
            writtenFiles.push(planned.targetPath);
            nextManifestFiles[planned.basename] = planned.sha256;
          }

          for (const stalePath of pathsToDelete) {
            await rm(stalePath, { force: true });
          }

          if (plannedWrites.length > 0) {
            const manifest: ExportManifest = {
              schemaVersion: 2,
              targetMode,
              targetPath: realAbsOut,
              files: nextManifestFiles
            };
            await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
          } else if (prevManifestState.status === "valid") {
            await rm(manifestPath, { force: true });
          }
        }

        if (isJson) {
          process.stdout.write(
            `${JSON.stringify({
              filter: summaryLabel,
              totalPendingCount: pending.pendingCount,
              matchedCount: matched.length,
              packCount: packs.length,
              files: writtenFiles,
              ...(writtenFiles.length === 0
                ? {
                    packs: packs.map((p) => ({
                      packIndex: p.packIndex,
                      itemCount: p.itemCount,
                      markdown: p.markdown
                    }))
                  }
                : {})
            })}\n`
          );
          return;
        }

        if (packs.length === 0) {
          process.stdout.write(`No pending review items matched filter (${summaryLabel}).\n`);
          return;
        }

        if (writtenFiles.length > 0) {
          process.stdout.write(
            `Exported ${matched.length} item(s) across ${packs.length} pack(s):\n${writtenFiles.map((f) => `- ${f}`).join("\n")}\n`
          );
          return;
        }

        process.stdout.write(`${packs.map((p) => p.markdown).join("\n---\n\n")}\n`);
      }
    );
}
