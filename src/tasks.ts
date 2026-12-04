import { github } from "./github.ts";
import type { LoadProgress, Pull, Snapshot } from "./github.ts";

type TaskPull = { repo: string; pull: Pull };

export type Task = { key: string; title: string; pulls: TaskPull[]; updated: number };

function tickets(text: string): string[] {
  // Mixed-case ERP keys occur in this organization. Other project prefixes use
  // tracker-style capitals, so branch names like release-12 stay independent.
  const found = [...text.matchAll(/(?:^|[^a-z\d])([a-z][a-z\d]{1,9})[-_ ](\d+)(?![a-z\d])/gi)]
    .filter(match => match[1].toUpperCase() === match[1] || /^erp$/i.test(match[1]))
    .map(match => match[1].toUpperCase() + "-" + match[2]);

  return [...new Set(found)];
}

function taskKey(repo: string, pull: Pull): string {
  const branch = tickets(pull.headRefName);
  const title = tickets(pull.title);
  const keys = new Set([...branch, ...title]);
  if (keys.size === 1) return [...keys][0];
  if (!keys.size && pull.closingIssuesReferences.totalCount === 1) {
    const url = new URL(pull.closingIssuesReferences.nodes[0].url);

    return url.pathname.slice(1).replace("/issues/", "#");
  }

  return repo + "#" + pull.number;
}

export function groupTasks(snapshot: Snapshot): Task[] {
  const grouped = new Map<string, Task>();
  for (const { info, pulls } of snapshot.repos) {
    for (const pull of pulls) {
      const key = taskKey(info.name, pull);
      const updated = Date.parse(pull.updatedAt);
      const task = grouped.get(key) ?? { key, title: pull.title, pulls: [], updated };
      task.pulls.push({ repo: info.name, pull });
      if (updated > task.updated) { task.title = pull.title; task.updated = updated; }
      grouped.set(key, task);
    }
  }

  return [...grouped.values()].sort((a, b) => b.updated - a.updated || a.key.localeCompare(b.key));
}

export type ChangedFile = {
  filename: string; previous_filename?: string; status: string; additions: number; deletions: number;
  patch?: string; blob_url: string; controllerPrefix?: string;
};

type Metadata = {
  title: string; body: string | null; html_url: string; changed_files: number;
  user?: { login: string; type: string };
  base: { sha: string }; head: { sha: string };
};

export type Note = { body: string | null; html_url: string; user?: { login: string; type: string } };

export type Material = {
  ref: string; repo: string; meta: Metadata; files: ChangedFile[]; notes: Note[];
};

async function rest<T>(path: string, signal?: AbortSignal): Promise<T> {
  return JSON.parse(await github([path], signal)) as T;
}

async function list<T>(path: string, signal?: AbortSignal, maximum = Infinity): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await rest<T[]>(path + "?per_page=100&page=" + page, signal);
    rows.push(...batch);
    if (batch.length < 100 || rows.length >= maximum) return rows;
  }
}

export async function collectTask(org: string, task: Task, signal?: AbortSignal, progress?: (value: LoadProgress) => void): Promise<Material[]> {
  const materials: Material[] = [];
  for (const { repo, pull } of task.pulls) {
    progress?.({ label: "Изменения PR", completed: materials.length, total: task.pulls.length, active: [repo + "#" + pull.number] });
    const root = "repos/" + encodeURIComponent(org) + "/" + encodeURIComponent(repo);
    const path = root + "/pulls/" + pull.number;
    const meta = await rest<Metadata>(path, signal);
    const [files, discussion, reviews, inline] = await Promise.all([
      list<ChangedFile>(path + "/files", signal, 3000), list<Note>(root + "/issues/" + pull.number + "/comments", signal),
      list<Note>(path + "/reviews", signal), list<Note>(path + "/comments", signal),
    ]);
    const latest = await rest<Metadata>(path, signal);
    if (latest.base.sha !== meta.base.sha || latest.head.sha !== meta.head.sha) {
      throw new Error(repo + "#" + pull.number + " изменился во время сбора. Откройте задачу повторно.");
    }

    for (const file of files) {
      if (!file.filename.endsWith(".controller.ts") || !/^\+\s*@(Get|Post|Put|Patch|Delete)\(/m.test(file.patch ?? "")) continue;
      const location = file.filename.split("/").map(encodeURIComponent).join("/");
      let source: { content?: string; encoding: string };
      try {
        source = await rest(root + "/contents/" + location + "?ref=" + meta.head.sha, signal);
      } catch (error) {
        if (error instanceof Error && /not found|forbidden|resource not accessible|HTTP (403|404)/i.test(error.message)) continue;

        throw error;
      }
      if (!source.content || source.encoding !== "base64") continue;
      const text = Buffer.from(source.content, "base64").toString("utf8");
      const prefix = /^\s*@Controller\(\s*(?:["']([^"']*)["'])?\s*\)/m.exec(text);
      if (prefix && (text.match(/^\s*@Controller\(/gm) ?? []).length === 1) file.controllerPrefix = prefix[1] ?? "";
    }

    materials.push({ ref: repo + "#" + pull.number, repo, meta, files, notes: [...discussion, ...reviews, ...inline] });
    progress?.({ label: "Изменения PR", completed: materials.length, total: task.pulls.length, active: [] });
  }

  return materials;
}
