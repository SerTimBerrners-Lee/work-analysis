import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const execute = promisify(execFile);

export async function scanAccessId(signal: AbortSignal): Promise<string | undefined> {
  try {
    // gh resolves the active credential locally, including environment overrides. Never persist or log it.
    const { stdout } = await execute("gh", ["auth", "token", "--hostname", "github.com"], {
      windowsHide: true,
      signal,
    });
    const token = stdout.trim();

    return token ? createHash("sha256").update(token).digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

export type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
export type { LoadProgress } from "./domain.ts";

export async function github(args: string[], signal?: AbortSignal, attempt = 0): Promise<string> {
  try {
    const result = await execute("gh", ["api", "--hostname", "github.com", ...args], {
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      signal,
    });

    return result.stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    signal?.throwIfAborted();
    if (
      attempt < 2 &&
      /\b50[234]\b|connection reset|unexpected EOF|TLS handshake timeout/i.test(failure.stderr ?? "")
    ) {
      await delay(800 * (attempt + 1), undefined, { signal });
      return github(args, signal, attempt + 1);
    }
    if (failure.code === "ENOENT") throw new Error("Установите GitHub CLI и выполните gh auth login.");
    throw new Error(failure.stderr?.trim() || "Не удалось получить ответ GitHub.");
  }
}

export async function query<T>(
  document: string,
  variables: Record<string, string | number | null>,
  signal?: AbortSignal,
): Promise<T> {
  const args = ["graphql", "-f", "query=" + document];
  for (const [key, value] of Object.entries(variables)) {
    if (value !== null) args.push(typeof value === "number" ? "-F" : "-f", key + "=" + value);
  }
  const result = JSON.parse(await github(args, signal)) as { data: T; errors?: { message: string }[] };
  if (result.errors?.length) throw new Error(result.errors.map((error) => error.message).join(", "));

  return result.data;
}

export async function pages<T>(read: (cursor: string | null) => Promise<Page<T>>): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  do {
    const page = await read(cursor);
    rows.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return rows;
}

export async function rest<T>(path: string, signal?: AbortSignal): Promise<T> {
  return JSON.parse(await github([path], signal)) as T;
}

export async function restPages<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  const result = JSON.parse(await github(["--paginate", "--slurp", path], signal)) as T[];

  return result;
}

export function apiRepo(org: string, repo: string): string {
  return "repos/" + encodeURIComponent(org) + "/" + encodeURIComponent(repo);
}
