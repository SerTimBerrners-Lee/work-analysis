import { apiRepo, github, pages, query, restPages } from "./github.ts";
import type { Page } from "./github.ts";
import type { Branch, Commit, LoadProgress, Options, Person, Snapshot } from "./domain.ts";

const pageInfo = "pageInfo { hasNextPage endCursor }";
const fields =
  "oid committedDate messageHeadline additions deletions parents(first:1){nodes{oid}} authors(first:8){" +
  pageInfo +
  " nodes{name user{login}}}";

type RawCommit = Omit<Commit, "authors" | "parent"> & { parents: { nodes: { oid: string }[] }; authors: Page<Person> };
type Ref = { name: string; target: { oid: string; committedDate: string } };
type Project = {
  name: string;
  pushedAt: string | null;
  defaultBranchRef: Ref | null;
  pullRequests: { nodes: { updatedAt: string }[] };
};
type Pull = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  state: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefOid: string;
  isCrossRepository: boolean;
  headRepository: { nameWithOwner: string } | null;
  commits: Page<{ commit: RawCommit }>;
};
export type Activity = {
  ref: string;
  timestamp: string;
  activity_type: string;
  actor: { login: string } | null;
  before: string;
  after: string;
};

export function activityInfo(events: Activity[]): {
  created: string | null;
  updated: string | null;
  pusher: string | null;
  senders: string[];
  sentAt: Record<string, string>;
} {
  const ordered = [...events].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const createdIndex = ordered.findIndex((event) => event.activity_type === "branch_creation");
  const current = createdIndex < 0 ? ordered : ordered.slice(0, createdIndex + 1);
  const changes = current.filter((event) => event.activity_type !== "branch_deletion");
  const senders = [...new Set(changes.flatMap((event) => (event.actor ? [event.actor.login] : [])))];

  const sentAt: Record<string, string> = Object.create(null);
  for (const event of changes) {
    if (event.actor) sentAt[event.actor.login.toLowerCase()] ??= event.timestamp;
  }

  return {
    sentAt,
    created: createdIndex < 0 ? null : ordered[createdIndex].timestamp,
    updated: changes[0]?.timestamp ?? null,
    pusher: changes[0]?.actor?.login ?? null,
    senders,
  };
}

async function repositoryField<T>(
  org: string,
  repo: string,
  field: string,
  vars: Record<string, string | number | null> = {},
  defs = "",
): Promise<T> {
  const data = await query<{ repository: { value: T } }>(
    "query($org:String!,$repo:String!" + defs + "){repository(owner:$org,name:$repo){value:" + field + "}}",
    { org, repo, ...vars },
  );

  return data.repository.value;
}

async function listPulls(org: string, repo: string, start: number): Promise<Pull[]> {
  const result: Pull[] = [];
  let cursor: string | null = null;
  do {
    const batch: Page<Pull> = await repositoryField(
      org,
      repo,
      "pullRequests(first:30,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){" +
        pageInfo +
        " nodes{number title url createdAt updatedAt closedAt state isDraft headRefName headRefOid baseRefOid isCrossRepository headRepository{nameWithOwner} commits(first:30){" +
        pageInfo +
        " nodes{commit{" +
        fields +
        "}}}}}",
      { cursor },
      ",$cursor:String",
    );
    for (const pull of batch.nodes) {
      if (Date.parse(pull.updatedAt) < start) return result;
      result.push(pull);
    }
    cursor = batch.pageInfo.hasNextPage ? batch.pageInfo.endCursor : null;
  } while (cursor);

  return result;
}

async function normalize(org: string, repo: string, value: RawCommit): Promise<Commit> {
  const authors = [...value.authors.nodes];
  let page = value.authors;
  while (page.pageInfo.hasNextPage) {
    const next = await repositoryField<{ authors: Page<Person> }>(
      org,
      repo,
      "object(oid:$oid){... on Commit{authors(first:100,after:$cursor){" + pageInfo + " nodes{name user{login}}}}}",
      { oid: value.oid, cursor: page.pageInfo.endCursor },
      ",$oid:GitObjectID!,$cursor:String",
    );
    page = next.authors;
    authors.push(...page.nodes);
  }
  const names = new Map<string, string>();
  for (const author of authors) {
    const name = author.user?.login ?? (author.name || "Автор") + " (Git)";
    names.set(name.toLowerCase(), name);
  }

  return {
    oid: value.oid,
    committedDate: value.committedDate,
    messageHeadline: value.messageHeadline,
    additions: value.additions,
    deletions: value.deletions,
    authors: [...names.values()],
    parent: value.parents.nodes[0]?.oid ?? null,
  };
}

async function pullCommits(org: string, repo: string, pull: Pull): Promise<RawCommit[]> {
  const result = [...pull.commits.nodes];
  let page = pull.commits;
  while (page.pageInfo.hasNextPage) {
    const data = await repositoryField<{ commits: Page<{ commit: RawCommit }> }>(
      org,
      repo,
      "pullRequest(number:$n){commits(first:100,after:$cursor){" + pageInfo + " nodes{commit{" + fields + "}}}}",
      { n: pull.number, cursor: page.pageInfo.endCursor },
      ",$n:Int!,$cursor:String",
    );
    page = data.commits;
    result.push(...page.nodes);
  }

  return result.map((node) => node.commit);
}

async function history(org: string, repo: string, oid: string, since: string, until: string): Promise<RawCommit[]> {
  return pages(async (cursor) => {
    const value = await repositoryField<{ history: Page<RawCommit> }>(
      org,
      repo,
      "object(oid:$oid){... on Commit{history(first:100,after:$cursor,since:$since,until:$until){" +
        pageInfo +
        " nodes{" +
        fields +
        "}}}}",
      { oid, cursor, since, until },
      ",$oid:GitObjectID!,$cursor:String,$since:GitTimestamp!,$until:GitTimestamp!",
    );

    return value.history;
  });
}

async function loadProject(
  options: Options,
  project: Project,
  start: number,
  end: number,
  warnings: string[],
): Promise<Branch[]> {
  const { org, days } = options;
  const repo = project.name;
  const key = org + "/" + repo;
  const root = apiRepo(org, repo);
  const since = new Date(start).toISOString();
  const until = new Date(end).toISOString();
  const baseHead = project.defaultBranchRef?.target.oid;
  const recentPull = Date.parse(project.pullRequests.nodes[0]?.updatedAt ?? "") >= start;
  if (!recentPull && Date.parse(project.pushedAt ?? "") < start) return [];

  const interval = days <= 1 ? "day" : days <= 7 ? "week" : days <= 30 ? "month" : days <= 90 ? "quarter" : "year";
  const [refs, pulls, activityPages, creations] = await Promise.all([
    pages<Ref>((cursor) =>
      repositoryField(
        org,
        repo,
        'refs(refPrefix:"refs/heads/",first:100,after:$cursor){' +
          pageInfo +
          " nodes{name target{oid ... on Commit{committedDate}}}}",
        { cursor },
        ",$cursor:String",
      ),
    ),
    recentPull ? listPulls(org, repo, start) : [],
    restPages<Activity[]>(root + "/activity?per_page=100&time_period=" + interval).catch((err: Error) => {
      if (!/403|404|409|forbidden|resource not accessible/i.test(err.message)) throw err;
      warnings.push(repo + ": журнал отправок недоступен.");
      return [];
    }),
    restPages<Activity[]>(root + "/activity?per_page=100&activity_type=branch_creation&time_period=year").catch(
      (err: Error) => {
        if (!/403|404|409|forbidden|resource not accessible/i.test(err.message)) throw err;
        return [];
      },
    ),
  ]);
  const activity = new Map<string, Activity[]>();
  for (const event of activityPages.flat()) {
    if (
      !event.ref.startsWith("refs/heads/") ||
      Date.parse(event.timestamp) > end ||
      Date.parse(event.timestamp) < start
    )
      continue;
    const name = event.ref.slice(11);
    const list = activity.get(name) ?? [];
    list.push(event);
    activity.set(name, list);
  }
  const births = new Map<string, string>();
  for (const event of creations.flat()) {
    if (!births.has(event.ref) && Date.parse(event.timestamp) <= end) births.set(event.ref, event.timestamp);
  }
  type Source = { name: string; owner: string; ref?: Ref; pull?: Pull };
  const sources = new Map<string, Source>();
  for (const ref of refs) {
    if (activity.has(ref.name) || Date.parse(ref.target.committedDate) >= start)
      sources.set(key + ":" + ref.name, { name: ref.name, owner: key, ref });
  }
  for (const name of activity.keys()) {
    if (!sources.has(key + ":" + name)) sources.set(key + ":" + name, { name, owner: key });
  }
  for (const pull of pulls) {
    const owner = pull.headRepository?.nameWithOwner ?? (pull.isCrossRepository ? "fork#" + pull.number : key);
    const id = owner + ":" + pull.headRefName;
    const source = sources.get(id) ?? { owner, name: pull.headRefName };
    // An earlier PR with the same branch name must not replace its current head.
    if (source.ref && source.ref.target.oid !== pull.headRefOid && pull.state !== "OPEN") continue;
    if (
      !source.pull ||
      (source.pull.state !== "OPEN" && pull.state === "OPEN") ||
      (source.pull.state === pull.state && pull.number > source.pull.number)
    )
      source.pull = pull;
    sources.set(id, source);
  }

  const cache = new Map<string, Commit>();
  async function remember(raw: RawCommit[]): Promise<Commit[]> {
    const list: Commit[] = [];
    for (const item of raw) {
      const commit = cache.get(item.oid) ?? (await normalize(org, repo, item));
      cache.set(commit.oid, commit);
      list.push(commit);
    }

    return list;
  }
  async function compare(base: string, head: string): Promise<Commit[]> {
    if (base === head) return [];
    const result = await restPages<{ commits: { sha: string }[] }>(
      root + "/compare/" + base + "..." + head + "?per_page=100",
    );
    const shas = [...new Set(result.flatMap((page) => page.commits.map((node) => node.sha)))];
    const missing = shas.filter((sha) => !cache.has(sha));
    async function readBatch(batch: string[]): Promise<void> {
      if (batch.some((sha) => !/^[a-f0-9]{40,64}$/.test(sha))) throw new Error("Некорректный номер коммита.");
      const aliases = batch
        .map((sha, j) => "c" + j + ':object(oid:"' + sha + '"){... on Commit{' + fields + "}}")
        .join(" ");
      const data = await query<{ repository: Record<string, RawCommit> }>(
        "query($org:String!,$repo:String!){repository(owner:$org,name:$repo){" + aliases + "}}",
        { org, repo },
      );
      await remember(Object.values(data.repository));
    }
    for (let i = 0; i < missing.length; i += 120) {
      const window = missing.slice(i, i + 120);
      await Promise.all(
        [0, 40, 80]
          .filter((offset) => offset < window.length)
          .map((offset) => readBatch(window.slice(offset, offset + 40))),
      );
    }

    return shas.map((sha) => cache.get(sha)!);
  }

  const branches: Branch[] = [];
  for (const source of [...sources.values()].sort((a, b) => Number(!!b.pull) - Number(!!a.pull))) {
    const { name, owner, ref, pull } = source;
    const events = (owner === key ? (activity.get(name) ?? []) : []).sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp),
    );
    const facts = activityInfo(events);
    const last = events[0];
    const deleted = !ref && last?.activity_type === "branch_deletion";
    const head = ref?.target.oid ?? pull?.headRefOid ?? (deleted ? last.before : last?.after);
    if (!head || /^0+$/.test(head)) continue;
    let base = baseHead ?? null;
    let scope: Branch["scope"] = "diff";
    let commits: Commit[] = [];
    if (pull && (!ref || pull.headRefOid === head) && name !== project.defaultBranchRef?.name) {
      scope = "pr";
      base = pull.baseRefOid;
      commits = await remember(await pullCommits(org, repo, pull));
    } else if (name === project.defaultBranchRef?.name && owner === key) {
      scope = "period";
      commits = await remember(await history(org, repo, head, since, until));
      base = commits.at(-1)?.parent ?? null;
    } else if (base) {
      try {
        commits = await compare(base, head);
        if (!commits.length) {
          const firstPush = [...events]
            .reverse()
            .find(
              (e) =>
                ["push", "force_push", "pr_merge", "merge_queue_merge"].includes(e.activity_type) &&
                !/^0+$/.test(e.before),
            );
          if (firstPush) {
            base = firstPush.before;
            commits = await compare(base, head);
          }
        }
      } catch (error) {
        if (!(error instanceof Error) || !/404|no common ancestor/i.test(error.message)) throw error;
        warnings.push(repo + "/" + name + ": отдельная история, показаны коммиты за период.");
        scope = "period";
        commits = await remember(await history(org, repo, head, since, until));
        base = commits.at(-1)?.parent ?? null;
      }
    }
    commits.sort((a, b) => b.committedDate.localeCompare(a.committedDate) || a.oid.localeCompare(b.oid));
    const related = scope === "pr" ? pull : undefined;
    const ended = related?.closedAt ?? (deleted ? last.timestamp : null);
    const updated =
      [facts.updated, ref?.target.committedDate, commits[0]?.committedDate, deleted ? last.timestamp : null, ended]
        .filter((s): s is string => !!s)
        .sort()
        .at(-1) ?? pull?.createdAt;
    if (!updated || Date.parse(updated) < start || Date.parse(updated) > end) continue;
    const state =
      name === project.defaultBranchRef?.name && owner === key
        ? "Основная"
        : related?.state === "MERGED"
          ? "Слита"
          : related?.state === "CLOSED"
            ? "Закрыта"
            : deleted
              ? "Удалена"
              : related?.isDraft
                ? "Черновик"
                : "В работе";
    const birth = facts.created ?? (owner === key ? births.get("refs/heads/" + name) : null) ?? null;
    branches.push({
      repo,
      owner,
      name,
      head,
      base,
      created: birth && birth <= (ended ?? updated) ? birth : null,
      updated,
      ended,
      opened: related?.createdAt ?? null,
      scope,
      pr: related?.number ?? null,
      title: related?.title ?? name,
      url: related?.url ?? "https://github.com/" + key + "/tree/" + head,
      pusher: facts.pusher,
      senders: facts.senders,
      sentAt: facts.sentAt,
      updatedByEvent: updated === facts.updated,
      commits,
      state,
    });
  }

  return branches;
}

export async function collect(options: Options, progress: (value: LoadProgress) => void): Promise<Snapshot> {
  const end = Date.now();
  const start = end - options.days * 86400000;
  progress({ label: "Список проектов", completed: 0, total: null, active: [options.org] });
  const projects = await pages<Project>(async (cursor) => {
    const data = await query<{ organization: { repositories: Page<Project> } }>(
      "query($org:String!,$cursor:String){organization(login:$org){repositories(first:100,after:$cursor){" +
        pageInfo +
        " nodes{name pushedAt defaultBranchRef{name target{oid ... on Commit{committedDate}}} pullRequests(first:1,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{updatedAt}}}}}}",
      { org: options.org, cursor },
    );

    return data.organization.repositories;
  });
  let members = options.members;
  if (options.team) {
    const data = await github([
      "--paginate",
      "--slurp",
      "orgs/" +
        encodeURIComponent(options.org) +
        "/teams/" +
        encodeURIComponent(options.team) +
        "/members?per_page=100",
    ]);
    members = (JSON.parse(data) as { login: string }[][]).flat().map((row) => row.login);
  }
  const branches: Branch[] = [];
  const warnings: string[] = [];
  const active = new Set<string>();
  let next = 0;
  let completed = 0;
  let failure: Error | undefined;
  function notify(): void {
    progress({ label: "Проекты", completed, total: projects.length, active: [...active] });
  }
  async function worker(): Promise<void> {
    while (next < projects.length && !failure) {
      const project = projects[next++];
      active.add(project.name);
      notify();
      try {
        branches.push(...(await loadProject(options, project, start, end, warnings)));
        completed++;
      } catch (err) {
        failure = new Error(project.name + ": " + (err instanceof Error ? err.message : String(err)));
      } finally {
        active.delete(project.name);
        notify();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(projects.length, 4) }, worker));
  if (failure) throw failure;

  return { org: options.org, start, end, projects: projects.map((item) => item.name), members, branches, warnings };
}
