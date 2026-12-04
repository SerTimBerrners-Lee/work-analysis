import type { Pull, Repo, Snapshot } from "./github.ts";
import { groupTasks } from "./tasks.ts";
import type { Task } from "./tasks.ts";

export type Stats = {
  opened: number; merged: number; open: number; waiting: number; drafts: number; reviews: number;
  commits: number; openIssues: number; newIssues: number; closedIssues: number; mergeHours: number[];
};

export type Event = {
  repo: string; who: string | null; kind: string; when: number; title: string; ref: string; url: string;
};

export type QueueItem = { repo: string; pull: Pull; status: string };

export type Report = {
  snapshot: Snapshot; total: Stats; projects: Map<string, Stats>; people: Map<string, Stats>;
  events: Event[]; queue: QueueItem[]; unlinkedCommits: number; tasks: Task[];
};

function empty(): Stats {
  return { opened: 0, merged: 0, open: 0, waiting: 0, drafts: 0, reviews: 0,
    commits: 0, openIssues: 0, newIssues: 0, closedIssues: 0, mergeHours: [] };
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

export function duration(hours: number | null): string {
  if (hours === null) return "·";
  if (hours < 1) return Math.round(hours * 60) + " мин";
  if (hours < 48) return Math.round(hours * 10) / 10 + " ч";

  return Math.round(hours / 24 * 10) / 10 + " д";
}

export function analyze(snapshot: Snapshot): Report {
  const { start, end, repos, members } = snapshot;
  const total = empty();
  const projects = new Map<string, Stats>();
  const people = new Map<string, Stats>();
  const canonical = new Map((members ?? []).map(login => [login.toLowerCase(), login]));
  const events: Event[] = [];
  const queue: QueueItem[] = [];
  let unlinkedCommits = 0;
  for (const login of canonical.values()) people.set(login, empty());

  function inPeriod(when: string | null): boolean {
    const time = when ? Date.parse(when) : NaN;

    return time >= start && time <= end;
  }

  function person(login: string | null, bot: boolean): Stats | undefined {
    if (!login || bot) return;
    const key = canonical.get(login.toLowerCase()) ?? login;
    if (members && !canonical.has(login.toLowerCase())) return;
    if (!people.has(key)) people.set(key, empty());

    return people.get(key);
  }

  function analyzeRepo(repo: Repo): void {
    const name = repo.info.name;
    const stats = empty();
    projects.set(name, stats);

    function count(key: Exclude<keyof Stats, "mergeHours">, user?: Stats): void {
      total[key]++;
      stats[key]++;
      if (user) user[key]++;
    }

    function record(who: string | null, kind: string, when: string, title: string, ref: string, url: string): void {
      events.push({ repo: name, who, kind, when: Date.parse(when), title, ref, url });
    }

    for (const pull of repo.pulls) {
      const login = pull.author?.login ?? null;
      const ref = "#" + pull.number;
      const reviews = pull.reviews.nodes.filter(r => r.submittedAt && r.state !== "PENDING" &&
        r.author?.__typename === "User" && r.author.login !== login);
      const isOpen = pull.state === "OPEN";
      const opened = inPeriod(pull.createdAt);
      const merged = inPeriod(pull.mergedAt);
      const user = (isOpen || opened || merged) ? person(login, pull.author?.__typename === "Bot") : undefined;

      if (opened) {
        count("opened", user);
        record(login, "Открыт PR", pull.createdAt, pull.title, ref, pull.url);
      }
      if (merged && pull.mergedAt) {
        count("merged", user);
        const hours = (Date.parse(pull.mergedAt) - Date.parse(pull.createdAt)) / 3_600_000;
        stats.mergeHours.push(hours);
        total.mergeHours.push(hours);
        user?.mergeHours.push(hours);
        record(login, "Слит PR", pull.mergedAt, pull.title, ref, pull.url);
      }
      if (isOpen) {
        count("open", user);
        if (pull.isDraft) count("drafts", user);
        else if (!reviews.length) count("waiting", user);
        const status = pull.isDraft ? "Черновик" : reviews.length ? "Есть ревью" : "Без ревью";
        queue.push({ repo: name, pull, status });
      }
      for (const review of reviews) {
        if (!review.author || !review.submittedAt || !inPeriod(review.submittedAt)) continue;
        count("reviews", person(review.author.login, false));
        record(review.author.login, "Ревью", review.submittedAt, pull.title, ref, pull.url);
      }
    }

    for (const issue of repo.issues) {
      const login = issue.author?.login ?? null;
      const opened = inPeriod(issue.createdAt);
      const closed = inPeriod(issue.closedAt);
      const user = (opened || closed || issue.state === "OPEN") ? person(login, issue.author?.__typename === "Bot") : undefined;
      if (issue.state === "OPEN") count("openIssues", user);
      if (opened) {
        count("newIssues", user);
        record(login, "Открыта issue", issue.createdAt, issue.title, "#" + issue.number, issue.url);
      }
      if (closed && issue.closedAt) {
        count("closedIssues", user);
        record(login, "Закрыта issue¹", issue.closedAt, issue.title, "#" + issue.number, issue.url);
      }
    }

    for (const commit of repo.commits) {
      if (!inPeriod(commit.committedDate)) continue;
      const author = commit.author?.user;
      if (!author) unlinkedCommits++;
      count("commits", person(author?.login ?? null, author?.__typename === "Bot" || !!author?.login.endsWith("[bot]")));
      record(author?.login ?? null, "Коммит", commit.committedDate, commit.messageHeadline, commit.oid.slice(0, 7), commit.url);
    }
  }

  for (const repo of repos) analyzeRepo(repo);
  events.sort((a, b) => b.when - a.when);
  queue.sort((a, b) => Date.parse(a.pull.createdAt) - Date.parse(b.pull.createdAt));

  return { snapshot, total, projects, people, events, queue, unlinkedCommits, tasks: groupTasks(snapshot) };
}
