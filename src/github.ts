import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

type Page<T> = {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

type Actor = { login: string; __typename: string } | null;

export type Review = { author: Actor; submittedAt: string | null; state: string };

export type Pull = {
  number: number;
  title: string;
  url: string;
  author: Actor;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  state: string;
  isDraft: boolean;
  reviews: Page<Review>;
  headRefName: string;
  closingIssuesReferences: { totalCount: number; nodes: { url: string }[] };
};

export type Issue = Pick<Pull, "number" | "title" | "url" | "author" | "createdAt" | "updatedAt" | "state"> & {
  closedAt: string | null;
};

export type Commit = {
  oid: string;
  committedDate: string;
  messageHeadline: string;
  url: string;
  author: { user: Actor } | null;
};

type RepoInfo = {
  name: string;
  isArchived: boolean;
  isPrivate: boolean;
  defaultBranchRef: { name: string; target: { oid: string } } | null;
  recentPR: { nodes: { updatedAt: string }[] };
  recentIssue: { nodes: { updatedAt: string }[] };
  openPR: { totalCount: number };
  openIssue: { totalCount: number };
};

export type Repo = { info: RepoInfo; pulls: Pull[]; issues: Issue[]; commits: Commit[] };

export type Snapshot = { org: string; start: number; end: number; repos: Repo[]; members: string[] | null };

export type Options = { org: string; days: number; members: string[] | null; team: string | null };

export type LoadProgress = { label: string; completed: number; total: number | null; active: string[] };

type Variables = Record<string, string | number | null>;

export async function github(args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const result = await execute("gh", ["api", "--hostname", "github.com", ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true, signal });

    return result.stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "ENOENT") throw new Error("Установите GitHub CLI (gh) и выполните gh auth login.");

    throw new Error(failure.stderr?.trim() || "Ошибка вызова GitHub CLI. Проверьте gh auth status и доступ к организации.");
  }
}

async function query<T>(document: string, variables: Variables): Promise<T> {
  const args = ["graphql", "-f", "query=" + document];
  for (const [key, value] of Object.entries(variables)) {
    if (value !== null) args.push(typeof value === "number" ? "-F" : "-f", key + "=" + value);
  }
  const result = JSON.parse(await github(args)) as { data: T; errors?: { message: string }[] };
  if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join(", "));

  return result.data;
}

const page = "pageInfo { hasNextPage endCursor }";
const actor = "author { login __typename }";
const shared = `number title url ${actor} createdAt updatedAt state`;
const reviewFields = `${actor} submittedAt state`;
const pullFields = `${shared} mergedAt isDraft headRefName closingIssuesReferences(first:2) { totalCount nodes { url } } reviews(first:30) { ${page} nodes { ${reviewFields} } }`;

async function pages<T>(read: (cursor: string | null) => Promise<Page<T>>): Promise<T[]> {
  const values: T[] = [];
  let cursor: string | null = null;
  do {
    const result = await read(cursor);
    values.push(...result.nodes);
    cursor = result.pageInfo.hasNextPage ? result.pageInfo.endCursor : null;
  } while (cursor);

  return values;
}

async function inventory(org: string): Promise<RepoInfo[]> {
  return pages(async cursor => {
    const data = await query<{ organization: { repositories: Page<RepoInfo> } | null }>(`
      query($org:String!, $cursor:String) {
        organization(login:$org) {
          repositories(first:100, after:$cursor, orderBy:{field:NAME,direction:ASC}) {
            ${page}
            nodes {
              name isArchived isPrivate defaultBranchRef { name target { oid } }
              recentPR:pullRequests(first:1,orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { updatedAt } }
              recentIssue:issues(first:1,orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { updatedAt } }
              openPR:pullRequests(states:OPEN) { totalCount }
              openIssue:issues(states:OPEN) { totalCount }
            }
          }
        }
      }`, { org, cursor });
    if (!data.organization) throw new Error("Организация недоступна для текущей учётной записи.");

    return data.organization.repositories;
  });
}

async function workItems<T extends Pull | Issue>(
  org: string, info: RepoInfo, kind: "pullRequests" | "issues", since: string,
): Promise<T[]> {
  const isPull = kind === "pullRequests";
  const recent = (isPull ? info.recentPR : info.recentIssue).nodes[0];
  const openCount = (isPull ? info.openPR : info.openIssue).totalCount;
  const fields = isPull ? pullFields : shared + " closedAt";
  const items = new Map<number, T>();

  async function read(cursor: string | null, onlyOpen: boolean): Promise<Page<T>> {
    const state = onlyOpen ? "states:OPEN," : "";
    const data = await query<{ repository: { items: Page<T> } }>(`
      query($org:String!, $repo:String!, $cursor:String) {
        repository(owner:$org,name:$repo) {
          items:${kind}(first:60,after:$cursor,${state} orderBy:{field:UPDATED_AT,direction:DESC}) {
            ${page} nodes { ${fields} }
          }
        }
      }`, { org, repo: info.name, cursor });

    return data.repository.items;
  }

  if (recent && Date.parse(recent.updatedAt) >= Date.parse(since)) {
    let cursor: string | null = null;
    do {
      const batch = await read(cursor, false);
      for (const item of batch.nodes) {
        if (item.state === "OPEN" || Date.parse(item.updatedAt) >= Date.parse(since)) items.set(item.number, item);
      }
      const last = batch.nodes.at(-1);
      cursor = last && Date.parse(last.updatedAt) >= Date.parse(since) && batch.pageInfo.hasNextPage
        ? batch.pageInfo.endCursor : null;
    } while (cursor);
  }

  if ([...items.values()].filter(item => item.state === "OPEN").length < openCount) {
    for (const item of await pages(cursor => read(cursor, true))) items.set(item.number, item);
  }

  return [...items.values()];
}

async function completeReviews(org: string, repo: string, pull: Pull): Promise<void> {
  let cursor = pull.reviews.pageInfo.endCursor;
  while (pull.reviews.pageInfo.hasNextPage && cursor) {
    const data: { repository: { pullRequest: { reviews: Page<Review> } } } = await query(`
      query($org:String!, $repo:String!, $number:Int!, $cursor:String!) {
        repository(owner:$org,name:$repo) { pullRequest(number:$number) {
          reviews(first:100,after:$cursor) { ${page} nodes { ${reviewFields} } }
        } }
      }`, { org, repo, number: pull.number, cursor });
    const next = data.repository.pullRequest.reviews;
    pull.reviews.nodes.push(...next.nodes);
    pull.reviews.pageInfo = next.pageInfo;
    cursor = next.pageInfo.endCursor;
  }
}

async function commits(org: string, info: RepoInfo, since: string, until: string): Promise<Commit[]> {
  const head = info.defaultBranchRef?.target.oid;
  if (!head) return [];

  return pages(async cursor => {
    const data = await query<{ repository: { object: { history: Page<Commit> } } }>(`
      query($org:String!, $repo:String!, $head:GitObjectID!, $since:GitTimestamp!, $until:GitTimestamp!, $cursor:String) {
        repository(owner:$org,name:$repo) { object(oid:$head) { ... on Commit {
          history(first:100,after:$cursor,since:$since,until:$until) {
            ${page} nodes { oid committedDate messageHeadline url author { user { login __typename } } }
          }
        } } }
      }`, { org, repo: info.name, head, since, until, cursor });

    return data.repository.object.history;
  });
}

export async function collect(options: Options, progress: (value: LoadProgress) => void, pullsOnly = false): Promise<Snapshot> {
  const { org, days, team } = options;
  const end = Date.now();
  const start = end - days * 86_400_000;
  const since = new Date(start).toISOString();
  let members = options.members;
  if (team) {
    progress({ label: "Состав команды", completed: 0, total: null, active: [team] });
    const response = await github(["--paginate", "--slurp",
      `orgs/${org}/teams/${team}/members?per_page=100`]);
    members = (JSON.parse(response) as { login: string }[][]).flat().map(user => user.login);
  }

  progress({ label: "Каталог репозиториев", completed: 0, total: null, active: [org] });
  const repos = await inventory(org);
  const result: Repo[] = [];
  const active = new Set<string>();
  let next = 0;
  let failure: Error | undefined;

  function notify(): void {
    progress({ label: "Репозитории", completed: result.length, total: repos.length, active: [...active] });
  }

  notify();

  async function worker(): Promise<void> {
    while (!failure && next < repos.length) {
      const info = repos[next++];
      try {
        active.add(info.name);
        notify();
        const pulls = await workItems<Pull>(org, info, "pullRequests", since);
        for (const pull of pulls) {
          if (pull.reviews.pageInfo.hasNextPage) await completeReviews(org, info.name, pull);
        }
        const issues = pullsOnly ? [] : await workItems<Issue>(org, info, "issues", since);
        const history = pullsOnly ? [] : await commits(org, info, since, new Date(end).toISOString());
        result.push({ info, pulls, issues, commits: history });
      } catch (error) {
        failure = new Error(info.name + ": " + (error instanceof Error ? error.message : String(error)));
      } finally {
        active.delete(info.name);
        notify();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(4, repos.length) }, worker));
  if (failure) throw failure;
  result.sort((a, b) => a.info.name.localeCompare(b.info.name));

  return { org, start, end, repos: result, members };
}
