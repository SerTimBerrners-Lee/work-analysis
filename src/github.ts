import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
export type { LoadProgress } from "./domain.ts";

export async function github(args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const result = await execute("gh", ["api", "--hostname", "github.com", ...args], {
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      signal,
    });

    return result.stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "ENOENT") throw new Error("Установите GitHub CLI и выполните gh auth login.");
    throw new Error(failure.stderr?.trim() || "Не удалось получить ответ GitHub.");
  }
}

export async function query<T>(document: string, variables: Record<string, string | number | null>): Promise<T> {
  const args = ["graphql", "-f", "query=" + document];
  for (const [key, value] of Object.entries(variables)) {
    if (value !== null) args.push(typeof value === "number" ? "-F" : "-f", key + "=" + value);
  }
  const result = JSON.parse(await github(args)) as { data: T; errors?: { message: string }[] };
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
