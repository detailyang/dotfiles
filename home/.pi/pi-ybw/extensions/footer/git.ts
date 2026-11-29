import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Count commits to push and pull against the configured upstream, using local refs only. */
export async function readDivergence(cwd: string): Promise<{ ahead: number; behind: number } | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-list", "--left-right", "--count", "HEAD...@{upstream}"], {
      timeout: 1_000,
      maxBuffer: 1_024,
    });
    const [ahead, behind] = stdout.trim().split(/\s+/).map(Number);
    return Number.isInteger(ahead) && Number.isInteger(behind) ? { ahead, behind } : undefined;
  } catch {
    // No repository, no upstream, or a slow Git: the footer omits the counts.
    return undefined;
  }
}
