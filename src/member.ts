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

export type Topic = { branch: Branch; count: number; pushed: boolean; latest: string; headline: string | null };

export type MemberWork = {
  commits: number;
  shared: number;
  topics: Topic[];
  projects: string[];
  leadingCommits: number;
  firstSeen: Record<string, number>;
};

export function memberWork(branches: Branch[], person: string, period: Period): MemberWork {
  const projects = new Map<string, Set<string>>();
  const topics: Topic[] = [];
  let shared = 0;
  const firstSeen: Record<string, number> = Object.create(null);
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
    const dates = [...sends, ...own.map((commit) => commit.committedDate)].map(Date.parse);
    let latestTime = -Infinity;
    for (const date of dates) {
      firstSeen[branch.repo] = Math.min(firstSeen[branch.repo] ?? Infinity, date);
      latestTime = Math.max(latestTime, date);
    }
    const latest = new Date(latestTime).toISOString();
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
    firstSeen,
  };
}

export type WorkTotals = { commits: number; branches: number; projects: number };

export function totals(work: MemberWork): WorkTotals {
  return { commits: work.commits, branches: work.topics.length, projects: work.projects.length };
}

export type MemberHistory = {
  previous: WorkTotals;
  comparableHistory: boolean;
  before: MemberWork;
  known: MemberWork;
  comparison: string;
  observations: string[];
  comparableNow?: WorkTotals;
  skippedProjects: string[];
  previousProjects: string[];
  months: { label: string; totals: WorkTotals }[];
};

export function memberHistory(
  history: Snapshot,
  person: string,
  period: Period & { branches: Branch[]; warnings?: string[] },
): MemberHistory {
  const { previous, months } = comparisonPeriods(period);
  const before = memberWork(history.branches, person, previous);
  const skippedProjects = history.skippedProjects ?? [];
  const signals = compareActivity(person, period, history);
  return {
    previous: totals(before),
    comparableHistory: !history.warnings.length,
    before,
    known: memberWork(history.branches, person, { start: history.start, end: period.end }),
    ...signals,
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

const dayMs = 86_400_000;

function activity(
  branches: Branch[],
  person: string,
  period: Period,
): { merged: number; pushes: number[]; authors: number; commits: number } {
  const days = new Set<number>();
  const authors = new Set<number>();
  const commits = new Set<string>();
  const merged = new Set<string>();
  for (const b of branches) {
    for (const date of b.pushHistory[person.toLowerCase()] ?? []) {
      if (inPeriod(date, period)) days.add(Math.floor(Date.parse(date) / dayMs));
    }
    const mine = b.commits.filter((c) => c.authors.some((name) => sameLogin(name, person)));
    for (const c of mine)
      if (inPeriod(c.committedDate, period)) {
        authors.add(Math.floor(Date.parse(c.committedDate) / dayMs));
        commits.add(b.repo + "/" + c.oid);
      }
    if (
      b.state === "Слита" &&
      b.pr !== null &&
      b.ended &&
      inPeriod(b.ended, period) &&
      mine.some((c) => Date.parse(c.committedDate) <= Date.parse(b.ended!))
    )
      merged.add(b.repo + "#" + b.pr);
  }

  return { merged: merged.size, pushes: [...days].sort((a, b) => a - b), authors: authors.size, commits: commits.size };
}

export function compareActivity(
  person: string,
  period: Period & { branches: Branch[]; warnings?: string[] },
  history: Snapshot,
): { comparison: string; observations: string[] } {
  if (period.warnings?.length || history.warnings.length || history.skippedProjects?.length)
    return {
      comparison: "История неполная. Уверенно сравнить результат за два периода пока нельзя.",
      observations: [],
    };
  const previous = comparisonPeriods(period).previous;
  const now = activity(period.branches, person, period);
  const before = activity(history.branches, person, previous);
  const evidence =
    "Ветки с участием автора, принятые в проект: " +
    before.merged +
    " → " +
    now.merged +
    ". Дни с отправками: " +
    before.pushes.length +
    " → " +
    now.pushes.length +
    ".";
  let verdict = "Число принятых веток сохранилось.";
  if (!before.merged && !now.merged) verdict = "По этим периодам пока не видно изменения темпа поставки.";
  else if (now.merged > before.merged) verdict = "В этом периоде принято больше веток с его изменениями.";
  else if (now.merged < before.merged) verdict = "В этом периоде принято меньше веток с его изменениями.";
  const observations: string[] = [];
  if (before.pushes.length >= 4) {
    const gaps = before.pushes
      .slice(1)
      .map((d, i) => d - before.pushes[i])
      .sort((a, b) => a - b);
    const median = (gaps[Math.floor((gaps.length - 1) / 2)] + gaps[Math.floor(gaps.length / 2)]) / 2;
    const last = now.pushes.at(-1) ?? before.pushes.at(-1)!;
    const quiet = Math.floor(period.end / dayMs) - last;
    if (quiet >= Math.max(7, median * 3)) {
      observations.push(
        "Последняя видимая отправка " +
          new Date(last * dayMs).toLocaleDateString("ru-RU", { timeZone: "UTC" }) +
          ", с тех пор прошло " +
          quiet +
          " дн. Раньше обычный промежуток составлял " +
          median.toLocaleString("ru-RU") +
          " дн. Дней с авторскими коммитами за текущий период: " +
          now.authors +
          ".",
      );
    }
  }
  const morePushesFewerMerges = now.pushes.length > before.pushes.length && now.merged < before.merged;
  if (morePushesFewerMerges)
    observations.push(
      "Отправки стали чаще, а принятых веток с авторскими изменениями стало меньше. Стоит посмотреть оставшиеся открытые ветки.",
    );

  if (
    before.commits > 0 &&
    now.commits >= Math.max(6, 2 * before.commits) &&
    now.merged <= before.merged &&
    !morePushesFewerMerges
  ) {
    observations.push(
      "Авторских коммитов стало больше (" +
        before.commits +
        " → " +
        now.commits +
        "), а число принятых веток не выросло. Часть работы может оставаться в открытых ветках.",
    );
  }

  return { comparison: verdict + " " + evidence, observations };
}

export function memberTopics(work: MemberWork, known?: MemberWork): Topic[] {
  const byBranch = new Map<string, Topic>();
  for (const t of [...work.topics, ...(known?.topics ?? [])]) {
    const key = branchId(t.branch);
    const found = byBranch.get(key);
    if (!found || t.latest > found.latest) byBranch.set(key, t);
  }

  return [...byBranch.values()].sort(
    (a, b) => b.latest.localeCompare(a.latest) || branchId(a.branch).localeCompare(branchId(b.branch)),
  );
}
