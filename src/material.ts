import type { Branch, Commit } from "./domain.ts";
import { apiRepo, rest, restPages } from "./github.ts";

export type ChangedFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  blob_url: string;
};

type Metadata = {
  title: string;
  body: string | null;
  html_url: string;
  changed_files: number;
  user?: { login: string; type: string };
  base: { sha: string };
  head: { sha: string };
};

export type Note = { body: string | null; html_url: string; user?: { login: string; type: string } };

export type Material = {
  ref: string;
  repo: string;
  limitation?: string;
  unknownLineCounts?: boolean;
  mergeCommit?: boolean;
  meta: Metadata;
  files: ChangedFile[];
  notes: Note[];
};

type CommitPage = {
  sha: string;
  commit: { message: string };
  html_url: string;
  files?: ChangedFile[];
  parents: { sha: string }[];
};

async function commitMaterial(root: string, branch: Branch, commit: Commit, signal?: AbortSignal): Promise<Material> {
  const pages = await restPages<CommitPage>(root + "/commits/" + commit.oid + "?per_page=100", signal);
  const first = pages[0];
  const files = pages.flatMap((page) => page.files ?? []);

  return {
    repo: branch.repo,
    ref: commit.oid.slice(0, 8),
    mergeCommit: first.parents.length > 1,
    limitation:
      files.length >= 3000 ? "GitHub показывает до 3000 файлов одного коммита. Разбор может быть неполным." : undefined,
    files,
    notes: [],
    meta: {
      title: commit.messageHeadline,
      body: first.commit.message,
      html_url: first.html_url,
      changed_files: files.length,
      base: { sha: first.parents[0]?.sha ?? "" },
      head: { sha: commit.oid },
    },
  };
}

export async function collectMaterial(
  org: string,
  branch: Branch,
  commit?: Commit,
  signal?: AbortSignal,
): Promise<Material> {
  const root = apiRepo(org, branch.repo);
  if (commit) return commitMaterial(root, branch, commit, signal);
  if (branch.scope === "pr" && branch.pr !== null) {
    const path = root + "/pulls/" + branch.pr;
    const meta = await rest<Metadata>(path, signal);
    const changed = (): Error => new Error("Состав ветки изменился. Обновите список клавишей r.");
    if (meta.head.sha !== branch.head) throw changed();
    const [files, discussion, reviews, inline] = await Promise.all([
      restPages<ChangedFile[]>(path + "/files?per_page=100", signal),
      restPages<Note[]>(root + "/issues/" + branch.pr + "/comments?per_page=100", signal),
      restPages<Note[]>(path + "/reviews?per_page=100", signal),
      restPages<Note[]>(path + "/comments?per_page=100", signal),
    ]);
    const latest = await rest<Metadata>(path, signal);
    if (latest.base.sha !== meta.base.sha || latest.head.sha !== meta.head.sha) throw changed();

    return {
      repo: branch.repo,
      ref: branch.name,
      meta,
      files: files.flat(),
      notes: [...discussion.flat(), ...reviews.flat(), ...inline.flat()],
    };
  }
  if (!branch.base && branch.commits.length === 1) return commitMaterial(root, branch, branch.commits[0], signal);
  let files: ChangedFile[];
  let url: string;
  if (!branch.base && branch.scope === "period" && branch.commits.some((item) => item.parent === null)) {
    // All reachable commits are in this period, including the root. Compare the tree to the empty tree.
    const tree = await rest<{ truncated: boolean; tree: { path: string; type: string }[] }>(
      root + "/git/trees/" + branch.head + "?recursive=1",
      signal,
    );
    if (tree.truncated) throw new Error("GitHub вернул неполное дерево файлов для новой основной ветки.");
    files = tree.tree
      .filter((item) => item.type === "blob")
      .map((item) => ({
        filename: item.path,
        status: "added",
        additions: 0,
        deletions: 0,
        blob_url: "https://github.com/" + org + "/" + branch.repo + "/blob/" + branch.head + "/" + item.path,
      }));
    url = branch.url;
    return {
      repo: branch.repo,
      ref: branch.name,
      files,
      notes: [],
      unknownLineCounts: true,
      limitation: "Доступен список файлов. Размер и содержимое изменений смотрите по коммитам.",
      meta: {
        title: branch.name,
        body: null,
        html_url: url,
        changed_files: files.length,
        base: { sha: "" },
        head: { sha: branch.head },
      },
    };
  }
  if (!branch.base) throw new Error("GitHub не дал точку сравнения. Откройте отдельный коммит.");
  const pair = branch.base + "..." + branch.head;
  url = "https://github.com/" + org + "/" + branch.repo + "/compare/" + pair;
  const comparison = await rest<{ files?: ChangedFile[] }>(root + "/compare/" + pair + "?per_page=1", signal);
  files = comparison.files ?? [];

  return {
    repo: branch.repo,
    ref: branch.name,
    files,
    notes: [],
    limitation: files.length >= 300 ? "GitHub показывает до 300 файлов. Разбор может быть неполным." : undefined,
    meta: {
      title: branch.name,
      body: null,
      html_url: url,
      changed_files: files.length,
      base: { sha: branch.base },
      head: { sha: branch.head },
    },
  };
}
