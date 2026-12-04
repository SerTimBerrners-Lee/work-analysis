export type Person = { name: string; user: { login: string } | null };

export type Commit = {
  oid: string;
  committedDate: string;
  messageHeadline: string;
  additions: number | null;
  deletions: number | null;
  authors: string[];
  parent: string | null;
};

export type Branch = {
  repo: string;
  owner: string;
  name: string;
  head: string;
  base: string | null;
  created: string | null;
  updated: string;
  ended: string | null;
  opened: string | null;
  pusher: string | null;
  senders: string[];
  sendHistory: Record<string, string[]>;
  pushHistory: Record<string, string[]>;
  commits: Commit[];
  scope: "pr" | "diff" | "period";
  pr: number | null;
  title: string | null;
  state: string;
  url: string;
  updatedByEvent: boolean;
};

export type Options = { org: string; days: number; members: string[] | null; team: string | null };

export type LoadProgress = { label: string; completed: number; total: number | null; active: string[] };

export type Snapshot = {
  org: string;
  start: number;
  end: number;
  projects: string[];
  branches: Branch[];
  members: string[] | null;
  warnings: string[];
  skippedProjects?: string[];
};

export function branchId(branch: Branch): string {
  return [branch.repo, branch.owner, branch.name].join("\0");
}

export function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export type Account = { name: string; count: number; branches: number; updated: string };

export type Report = { snapshot: Snapshot; branches: Branch[]; projects: Account[]; people: Account[] };

export function summarize(snapshot: Snapshot): Report {
  const people = new Map<string, Account>();
  const projects = new Map<string, Account>();
  const seen = new Set<string>();
  const allowed = snapshot.members ? new Set(snapshot.members.map((value) => value.toLowerCase())) : null;
  function account(name: string): Account {
    return { name, count: 0, branches: 0, updated: "" };
  }
  function person(name: string): Account | undefined {
    const key = name.toLowerCase();
    if ((allowed && !allowed.has(key)) || (key.endsWith("[bot]") && !allowed)) return;
    if (!people.has(key)) people.set(key, account(name));

    return people.get(key);
  }

  for (const repo of snapshot.projects) projects.set(repo, account(repo));
  for (const name of snapshot.members ?? []) person(name);
  const branches = [...snapshot.branches].sort(
    (a, b) => Date.parse(b.updated) - Date.parse(a.updated) || branchId(a).localeCompare(branchId(b)),
  );
  for (const branch of branches) {
    const project = projects.get(branch.repo)!;
    project.branches++;
    if (branch.updated > project.updated) project.updated = branch.updated;
    const activity = new Map<string, string>();
    for (const [login, dates] of Object.entries(branch.sendHistory)) {
      const recent = dates.find((date) => Date.parse(date) >= snapshot.start && Date.parse(date) <= snapshot.end);
      if (recent) activity.set(login, recent);
    }
    for (const commit of branch.commits) {
      const time = Date.parse(commit.committedDate);
      const id = branch.repo + "/" + commit.oid;
      if (time < snapshot.start || time > snapshot.end) continue;
      for (const name of commit.authors) {
        const key = name.toLowerCase();
        if ((activity.get(key) ?? "") < commit.committedDate) activity.set(key, commit.committedDate);
      }
      if (seen.has(id)) continue;
      seen.add(id);
      project.count++;
      for (const name of new Set(commit.authors.map((author) => author.toLowerCase()))) {
        const author = person(commit.authors.find((login) => login.toLowerCase() === name)!);
        if (author) author.count++;
      }
    }
    for (const [login, date] of activity) {
      const row = person(branch.senders.find((name) => sameLogin(name, login)) ?? login);
      if (!row) continue;
      row.branches++;
      if (date > row.updated) row.updated = date;
    }
  }

  return { snapshot, branches, projects: [...projects.values()], people: [...people.values()] };
}

export type Contribution = {
  name: string;
  commits: number;
  shared: number;
  added: number | null;
  removed: number | null;
  latest: string;
  sent: boolean;
};

export function contributions(branch: Branch): Contribution[] {
  const users = new Map<string, Contribution>();
  function get(name: string): Contribution {
    const key = name.toLowerCase();
    if (!users.has(key)) users.set(key, { name, commits: 0, shared: 0, added: 0, removed: 0, latest: "", sent: false });

    return users.get(key)!;
  }
  for (const name of branch.senders) get(name).sent = true;
  for (const commit of branch.commits) {
    for (const name of commit.authors) {
      const row = get(name);
      row.commits++;
      if (commit.authors.length > 1) row.shared++;
      row.added = row.added === null || commit.additions === null ? null : row.added + commit.additions;
      row.removed = row.removed === null || commit.deletions === null ? null : row.removed + commit.deletions;
      if (row.latest < commit.committedDate) row.latest = commit.committedDate;
    }
  }

  return [...users.values()].sort((a, b) => b.commits - a.commits || a.name.localeCompare(b.name));
}
