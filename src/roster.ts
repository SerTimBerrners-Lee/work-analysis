import type { Account, Report, Snapshot } from "./domain.ts";
import { apiRepo, restPages, rest } from "./github.ts";

export type DirectorySource = "collaborators" | "contributors";

export type Roster = { accounts: Map<string, string>; unverified: string[] };
export type RosterMode = "Актуальные" | "Архив" | "Доступ не проверен";
export const rosterModes: RosterMode[] = ["Актуальные", "Архив", "Доступ не проверен"];

type AccountPages = (path: string, signal?: AbortSignal) => Promise<{ login: string; type?: string }[][]>;

export async function collectAccounts(
  org: string,
  projects: string[],
  source: DirectorySource,
  signal?: AbortSignal,
  readPages: AccountPages = restPages,
): Promise<Roster> {
  const result: Roster = { accounts: new Map(), unverified: [] };
  const path =
    source === "collaborators" ? "/collaborators?affiliation=all&per_page=100" : "/contributors?per_page=100";
  let next = 0;
  async function worker(): Promise<void> {
    while (next < projects.length) {
      signal?.throwIfAborted();
      const repo = projects[next++];
      try {
        const pages = await readPages(apiRepo(org, repo) + path, signal);
        for (const user of pages.flat())
          if (user?.login && user.type !== "Bot" && !user.login.endsWith("[bot]"))
            result.accounts.set(user.login.toLowerCase(), user.login);
      } catch {
        signal?.throwIfAborted();
        result.unverified.push(repo);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(projects.length, 3) }, worker));

  return result;
}

export function rosterLists(
  report: Report,
  roster: Roster,
  history?: Snapshot,
  contributors?: Roster,
): Record<RosterMode, Account[]> {
  const allowed = report.snapshot.members && new Set(report.snapshot.members.map((s) => s.toLowerCase()));
  const known = new Map(
    report.people
      .filter(
        (a) =>
          !a.name.toLowerCase().endsWith("[bot]") &&
          (a.count || a.branches || roster.accounts.has(a.name.toLowerCase())),
      )
      .map((a) => [a.name.toLowerCase(), a]),
  );
  function add(name: string): void {
    const key = name.toLowerCase();
    if ((!allowed || allowed.has(key)) && !key.endsWith("[bot]") && !known.has(key))
      known.set(key, { name, count: 0, branches: 0, updated: "" });
  }
  for (const name of roster.accounts.values()) add(name);
  for (const name of contributors?.accounts.values() ?? []) add(name);
  if (history)
    for (const b of history.branches) {
      for (const c of b.commits) for (const name of c.authors) add(name);
      for (const name of [...b.senders, ...Object.keys(b.sendHistory)]) add(name);
    }
  const lists: Record<RosterMode, Account[]> = { Актуальные: [], Архив: [], "Доступ не проверен": [] };
  for (const [key, account] of known) {
    const group = roster.accounts.has(key)
      ? "Актуальные"
      : roster.unverified.length || key.endsWith(" (git)")
        ? "Доступ не проверен"
        : "Архив";
    lists[group].push(account);
  }

  return lists;
}

export async function earliestCommit(
  org: string,
  repo: string,
  login: string,
  signal: AbortSignal,
): Promise<number | undefined> {
  if (!/^[a-z\d][a-z\d-]*$/i.test(login)) return;
  const query = new URLSearchParams({
    q: "repo:" + org + "/" + repo + " author:" + login,
    sort: "committer-date",
    order: "asc",
    per_page: "1",
  });
  const result = await rest<{ items: { commit: { committer: { date: string } } }[] }>(
    "search/commits?" + query,
    signal,
  );
  const time = Date.parse(result.items[0]?.commit.committer.date ?? "");

  return Number.isFinite(time) ? time : undefined;
}
