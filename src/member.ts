import { branchId, sameLogin } from "./domain.ts";
import type { Branch, Snapshot } from "./domain.ts";

type Period = { start: number; end: number };

type Month = Period & { label: string };

export function comparisonPeriods(period: Period): { previous: Period; months: Month[]; from: number } {
  const end = new Date(period.end);
  const previous = { start: period.start - (period.end - period.start), end: period.start - 1 };
  const months = [1, 2, 3].map((offset) => {
    const start = new Date(end.getFullYear(), end.getMonth() - offset, 1);
    const next = new Date(start.getFullYear(), start.getMonth() + 1, 1);

    return {
      start: start.getTime(),
      end: next.getTime() - 1,
      label: start.toLocaleDateString("ru-RU", { month: "long", year: "numeric" }),
    };
  });

  return { previous, months, from: Math.min(previous.start, months[2].start) };
}

function inPeriod(date: string, period: Period): boolean {
  const time = Date.parse(date);
  return time >= period.start && time <= period.end;
}

type Topic = { branch: Branch; count: number; pushed: boolean; latest: string; headline: string | null };

export type MemberWork = {
  commits: number;
  shared: number;
  topics: Topic[];
  projects: string[];
  leadingCommits: number;
};

export function memberWork(branches: Branch[], person: string, period: Period): MemberWork {
  const projects = new Map<string, Set<string>>();
  const topics: Topic[] = [];
  let shared = 0;
  const login = person.toLowerCase();
  for (const branch of branches) {
    const sends = (branch.sendHistory[login] ?? []).filter((date) => inPeriod(date, period));
    // A branch created later cannot establish authorship on that branch in an earlier period.
    const own =
      branch.created && Date.parse(branch.created) > period.end
        ? []
        : branch.commits.filter(
            (commit) =>
              inPeriod(commit.committedDate, period) && commit.authors.some((name) => sameLogin(name, person)),
          );
    if (!own.length && !sends.length) continue;

    const seen = projects.get(branch.repo) ?? new Set<string>();
    for (const commit of own) {
      if (!seen.has(commit.oid) && commit.authors.length > 1) shared++;
      seen.add(commit.oid);
    }
    projects.set(branch.repo, seen);
    const latest = [...sends, ...own.map((commit) => commit.committedDate)].sort().at(-1)!;
    topics.push({
      branch,
      count: own.length,
      pushed: sends.length > 0,
      latest,
      headline: own[0]?.messageHeadline ?? null,
    });
  }
  topics.sort((a, b) => b.latest.localeCompare(a.latest) || branchId(a.branch).localeCompare(branchId(b.branch)));
  const ranked = [...projects].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));

  return {
    commits: ranked.reduce((total, [, ids]) => total + ids.size, 0),
    shared,
    topics,
    projects: ranked.map(([name]) => name),
    leadingCommits: ranked[0]?.[1].size ?? 0,
  };
}

export type WorkTotals = { commits: number; branches: number; projects: number };

export function totals(work: MemberWork): WorkTotals {
  return { commits: work.commits, branches: work.topics.length, projects: work.projects.length };
}

export type MemberHistory = {
  previous: WorkTotals;
  comparableNow?: WorkTotals;
  skippedProjects: string[];
  previousProjects: string[];
  months: { label: string; totals: WorkTotals }[];
};

export function memberHistory(
  history: Snapshot,
  person: string,
  period: Period & { branches: Branch[] },
): MemberHistory {
  const { previous, months } = comparisonPeriods(period);
  const before = memberWork(history.branches, person, previous);
  const skippedProjects = history.skippedProjects ?? [];
  return {
    previous: totals(before),
    comparableNow: skippedProjects.length
      ? totals(
          memberWork(
            period.branches.filter((branch) => !skippedProjects.includes(branch.repo)),
            person,
            period,
          ),
        )
      : undefined,
    skippedProjects,
    previousProjects: before.projects,
    months: months.map((month) => ({
      label: month.label,
      totals: totals(memberWork(history.branches, person, month)),
    })),
  };
}
