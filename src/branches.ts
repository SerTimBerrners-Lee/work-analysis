import { apiRepo, github, pages, query, restPages } from "./github.ts";
import type { Page } from "./github.ts";
import type { Branch, Commit, LoadProgress, Options, Person, Snapshot } from "./domain.ts";

const pageInfo = "pageInfo { hasNextPage endCursor }";
const compactFields =
  "oid committedDate messageHeadline parents(first:1){nodes{oid}} authors(first:8){" +
  pageInfo +
  " nodes{name user{login}}}";

type RawCommit = Omit<Commit, "authors" | "parent" | "additions" | "deletions"> & {
  additions?: number;
  deletions?: number;
  parents: { nodes: { oid: string }[] };
  authors: Page<Person>;
};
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
  closingIssuesReferences: { nodes: { title: string }[] } | null;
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

export function taskTitle(pull?: Pick<Pull, "title" | "closingIssuesReferences">): string | null {
  const issues = pull?.closingIssuesReferences?.nodes;
  const linkedTitle = issues?.length === 1 ? issues[0].title.trim() : "";

  return linkedTitle || pull?.title.trim() || null;
}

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
  sendHistory: Record<string, string[]>;
  pushHistory: Record<string, string[]>;
} {
  const ordered = [...events].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const createdIndex = ordered.findIndex((event) => event.activity_type === "branch_creation");
  const current = createdIndex < 0 ? ordered : ordered.slice(0, createdIndex + 1);
  const changes = current.filter((event) => event.activity_type !== "branch_deletion");
  const senders = [...new Set(changes.flatMap((event) => (event.actor ? [event.actor.login] : [])))];

  const sendHistory: Record<string, string[]> = Object.create(null);
  const pushHistory: Record<string, string[]> = Object.create(null);
  for (const event of ordered) {
    if (!event.actor || event.activity_type === "branch_deletion") continue;
    const login = event.actor.login.toLowerCase();
    (sendHistory[login] ??= []).push(event.timestamp);
    if (event.activity_type === "push" || event.activity_type === "force_push")
      (pushHistory[login] ??= []).push(event.timestamp);
  }
  return {
    sendHistory,
    pushHistory,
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
  signal?: AbortSignal,
): Promise<T> {
  const data = await query<{ repository: { value: T } }>(
    "query($org:String!,$repo:String!" + defs + "){repository(owner:$org,name:$repo){value:" + field + "}}",
    { org, repo, ...vars },
    signal,
  );

  return data.repository.value;
}

async function listPulls(
  org: string,
  repo: string,
  start: number,
  fields: string,
  signal?: AbortSignal,
): Promise<Pull[]> {
  const result: Pull[] = [];
  let cursor: string | null = null;
  do {
    const batch: Page<Pull> = await repositoryField(
      org,
      repo,
      "pullRequests(first:30,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){" +
        pageInfo +
        " nodes{number title closingIssuesReferences(first:2){nodes{title}} url createdAt updatedAt closedAt state isDraft headRefName headRefOid baseRefOid isCrossRepository headRepository{nameWithOwner} commits(first:30){" +
        pageInfo +
        " nodes{commit{" +
        fields +
        "}}}}}",
      { cursor },
      ",$cursor:String",
      signal,
    );
    for (const pull of batch.nodes) {
      if (Date.parse(pull.updatedAt) < start) return result;
      result.push(pull);
    }
    cursor = batch.pageInfo.hasNextPage ? batch.pageInfo.endCursor : null;
  } while (cursor);

  return result;
}

async function normalize(org: string, repo: string, value: RawCommit, signal?: AbortSignal): Promise<Commit> {
  const authors = [...value.authors.nodes];
  let page = value.authors;
  while (page.pageInfo.hasNextPage) {
    const next = await repositoryField<{ authors: Page<Person> }>(
      org,
      repo,
      "object(oid:$oid){... on Commit{authors(first:100,after:$cursor){" + pageInfo + " nodes{name user{login}}}}}",
      { oid: value.oid, cursor: page.pageInfo.endCursor },
      ",$oid:GitObjectID!,$cursor:String",
      signal,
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
    additions: value.additions ?? null,
    deletions: value.deletions ?? null,
    authors: [...names.values()],
    parent: value.parents.nodes[0]?.oid ?? null,
  };
}

async function pullCommits(
  org: string,
  repo: string,
  pull: Pull,
  fields: string,
  signal?: AbortSignal,
): Promise<RawCommit[]> {
  const result = [...pull.commits.nodes];
  let page = pull.commits;
  while (page.pageInfo.hasNextPage) {
    const data = await repositoryField<{ commits: Page<{ commit: RawCommit }> }>(
      org,
      repo,
      "pullRequest(number:$n){commits(first:100,after:$cursor){" + pageInfo + " nodes{commit{" + fields + "}}}}",
      { n: pull.number, cursor: page.pageInfo.endCursor },
      ",$n:Int!,$cursor:String",
      signal,
    );
    page = data.commits;
    result.push(...page.nodes);
  }

  return result.map((node) => node.commit);
}

async function history(
  org: string,
  repo: string,
  oid: string,
  since: string,
  until: string,
  fields: string,
  signal?: AbortSignal,
): Promise<RawCommit[]> {
  return pages(async (cursor) => {
    const value = await repositoryField<{ history: Page<RawCommit> } | null>(
      org,
      repo,
      "object(oid:$oid){... on Commit{history(first:100,after:$cursor,since:$since,until:$until){" +
        pageInfo +
        " nodes{" +
        fields +
        "}}}}",
      { oid, cursor, since, until },
      ",$oid:GitObjectID!,$cursor:String,$since:GitTimestamp!,$until:GitTimestamp!",
      signal,
    );

    if (!value) throw new Error("404: GitHub больше не возвращает историю этого коммита.");
    return value.history;
  });
}

async function recentActivity(root: string, start: number, signal?: AbortSignal): Promise<Activity[]> {
  const events: Activity[] = [];
  let path: string | undefined = root + "/activity?per_page=100&direction=desc";
  while (path) {
    const response = await github(["--include", path], signal);
    const separator = /\r?\n\r?\n/.exec(response);
    if (!separator) throw new Error("GitHub вернул неполный ответ журнала отправок.");
    const batch = JSON.parse(response.slice(separator.index + separator[0].length)) as Activity[];
    for (const event of batch) {
      if (Date.parse(event.timestamp) < start) return events;
      events.push(event);
    }
    const headers = response.slice(0, separator.index);
    path = /<https:\/\/api\.github\.com\/([^>]+)>;\s*rel="next"/i.exec(headers)?.[1];
  }
  return events;
}

async function loadProject(
  options: Options,
  project: Project,
  start: number,
  end: number,
  warnings: string[],
  seed: Branch[],
  historical: boolean,
  signal?: AbortSignal,
): Promise<Branch[]> {
  const { org } = options;
  const repo = project.name;
  const key = org + "/" + repo;
  const root = apiRepo(org, repo);
  const fields = historical ? compactFields : compactFields + " additions deletions";
  const since = new Date(start).toISOString();
  const until = new Date(end).toISOString();
  const baseHead = project.defaultBranchRef?.target.oid;
  const recentPull = Date.parse(project.pullRequests.nodes[0]?.updatedAt ?? "") >= start;
  if (!recentPull && Date.parse(project.pushedAt ?? "") < start) return [];

  const [refs, pulls, events, creations] = await Promise.all([
    pages<Ref>((cursor) =>
      repositoryField(
        org,
        repo,
        'refs(refPrefix:"refs/heads/",first:100,after:$cursor){' +
          pageInfo +
          " nodes{name target{oid ... on Commit{committedDate}}}}",
        { cursor },
        ",$cursor:String",
        signal,
      ),
    ),
    recentPull ? listPulls(org, repo, start, fields, signal) : [],
    recentActivity(root, start, signal).catch((err: Error) => {
      if (!/403|404|409|forbidden|resource not accessible/i.test(err.message)) throw err;
      warnings.push(repo + ": журнал отправок недоступен.");
      return [];
    }),
    historical
      ? []
      : restPages<Activity[]>(
          root + "/activity?per_page=100&activity_type=branch_creation&time_period=year",
          signal,
        ).catch((err: Error) => {
          if (!/403|404|409|forbidden|resource not accessible/i.test(err.message)) throw err;
          return [];
        }),
  ]);
  const activity = new Map<string, Activity[]>();
  for (const event of events) {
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
  for (const branch of seed) {
    for (const commit of branch.commits) cache.set(commit.oid, commit);
  }
  async function remember(raw: RawCommit[]): Promise<Commit[]> {
    const list: Commit[] = [];
    for (const item of raw) {
      const commit = cache.get(item.oid) ?? (await normalize(org, repo, item, signal));
      cache.set(commit.oid, commit);
      list.push(commit);
    }

    return list;
  }
  async function compare(base: string, head: string): Promise<Commit[]> {
    if (base === head) return [];
    const saved = seed.find((branch) => branch.scope === "diff" && branch.base === base && branch.head === head);
    if (saved) return [...saved.commits];
    const raw = await github(
      [
        "--paginate",
        root + "/compare/" + base + "..." + head + "?per_page=100",
        "--jq",
        ".commits[] | [.sha,.commit.committer.date] | @tsv",
      ],
      signal,
    );
    const shas = [
      ...new Set(
        raw
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => line.split("\t"))
          .filter(([, date]) => !historical || Date.parse(date) >= start)
          .map(([sha]) => sha),
      ),
    ];
    const missing = shas.filter((sha) => !cache.has(sha));
    async function readBatch(batch: string[]): Promise<void> {
      if (batch.some((sha) => !/^[a-f0-9]{40,64}$/.test(sha))) throw new Error("Некорректный номер коммита.");
      const aliases = batch
        .map((sha, j) => "c" + j + ':object(oid:"' + sha + '"){... on Commit{' + fields + "}}")
        .join(" ");
      const data = await query<{ repository: Record<string, RawCommit | null> }>(
        "query($org:String!,$repo:String!){repository(owner:$org,name:$repo){" + aliases + "}}",
        { org, repo },
        signal,
      );
      const nodes = Object.values(data.repository);
      if (nodes.some((commit) => commit === null))
        throw new Error("404: GitHub больше не возвращает один из коммитов ветки.");
      await remember(nodes.filter((commit) => commit !== null));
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
      commits = await remember(await pullCommits(org, repo, pull, fields, signal));
    } else if (name === project.defaultBranchRef?.name && owner === key) {
      scope = "period";
      commits = await remember(await history(org, repo, head, since, until, fields, signal));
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
        if (!(error instanceof Error) || !/404|no common ancestor|\b50[234]\b/i.test(error.message)) throw error;
        warnings.push(repo + "/" + name + ": сравнение недоступно, показаны коммиты за период.");
        scope = "period";
        commits = await remember(await history(org, repo, head, since, until, fields, signal));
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
      title: taskTitle(related),
      url: related?.url ?? "https://github.com/" + key + "/tree/" + head,
      pusher: facts.pusher,
      senders: facts.senders,
      sendHistory: facts.sendHistory,
      pushHistory: facts.pushHistory,
      updatedByEvent: updated === facts.updated,
      commits,
      state,
    });
  }

  return branches;
}

export async function collect(
  options: Options,
  progress: (value: LoadProgress) => void,
  history?: { from: number; seed: Snapshot; signal: AbortSignal },
  signal: AbortSignal | undefined = history?.signal,
): Promise<Snapshot> {
  const end = history?.seed.end ?? Date.now();
  const start = history?.from ?? end - options.days * 86400000;
  progress({ label: "Список проектов", completed: 0, total: null, active: [options.org] });
  const visible = await pages<Project>(async (cursor) => {
    const data = await query<{ organization: { repositories: Page<Project> } }>(
      "query($org:String!,$cursor:String){organization(login:$org){repositories(first:100,after:$cursor){" +
        pageInfo +
        " nodes{name pushedAt defaultBranchRef{name target{oid ... on Commit{committedDate}}} pullRequests(first:1,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{updatedAt}}}}}}",
      { org: options.org, cursor },
      signal,
    );

    return data.organization.repositories;
  });
  const projects = history ? visible.filter((project) => history.seed.projects.includes(project.name)) : visible;
  const skippedProjects =
    history?.seed.projects.filter((name) => !projects.some((project) => project.name === name)) ?? [];
  let members = history ? history.seed.members : options.members;
  if (options.team && !history) {
    const data = await github(
      [
        "--paginate",
        "--slurp",
        "orgs/" +
          encodeURIComponent(options.org) +
          "/teams/" +
          encodeURIComponent(options.team) +
          "/members?per_page=100",
      ],
      signal,
    );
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
      signal?.throwIfAborted();
      const project = projects[next++];
      active.add(project.name);
      notify();
      try {
        const seed = history?.seed.branches.filter((branch) => branch.repo === project.name) ?? [];
        branches.push(...(await loadProject(options, project, start, end, warnings, seed, Boolean(history), signal)));
        completed++;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (
          history &&
          !history.signal.aborted &&
          /\b(?:403|404|409|502|503|504)\b/i.test(reason) &&
          !/rate limit/i.test(reason)
        ) {
          skippedProjects.push(project.name);
          warnings.push(project.name + ": " + reason);
          completed++;
        } else failure = new Error(project.name + ": " + reason);
      } finally {
        active.delete(project.name);
        notify();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(projects.length, 4) }, worker));
  if (failure) throw failure;
  if (history && skippedProjects.length && skippedProjects.length === history.seed.projects.length)
    throw new Error("Не удалось получить историю проектов.");

  return {
    org: options.org,
    start,
    end,
    projects: projects.map((item) => item.name),
    members,
    branches,
    warnings,
    skippedProjects,
  };
}
