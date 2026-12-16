import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ErrorCode, type GitIdentityPort, IsolatedError } from "../../contracts/index.js";

const execFileAsync = promisify(execFile);

export class ReadonlyGitCliAdapter implements GitIdentityPort {
  private readonly cwd: string;

  constructor(workspaceRoot: string) {
    this.cwd = workspaceRoot;
  }

  async getOriginRemoteUrl(signal?: AbortSignal): Promise<string | null> {
    return this.runGit(["remote", "get-url", "origin"], signal);
  }

  async getCurrentBranch(signal?: AbortSignal): Promise<string | null> {
    return this.runGit(["rev-parse", "--abbrev-ref", "HEAD"], signal);
  }

  private async runGit(args: string[], signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new IsolatedError(ErrorCode.BUDGET_EXHAUSTED, "Git command aborted before start");
    }
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd: this.cwd,
        timeout: 3000,
        windowsHide: true,
        ...(signal ? { signal } : {})
      });
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & {
        killed?: boolean;
        signal?: string | null;
        name?: string;
        code?: string | number;
      };
      if (signal?.aborted || e.name === "AbortError" || e.code === "ABORT_ERR") {
        throw signal?.reason instanceof Error ? signal.reason : err;
      }
      if (e.killed === true || e.code === "ETIMEDOUT") {
        throw new IsolatedError(
          ErrorCode.ERR_TIMEOUT,
          `Git command timed out: git ${args.join(" ")}`,
          undefined,
          err
        );
      }
      return null;
    }
  }
}
