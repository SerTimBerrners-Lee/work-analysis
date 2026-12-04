import { duration, median } from "./metrics.ts";
import type { Report, Stats } from "./metrics.ts";
import type { Task } from "./tasks.ts";

export type Tab = "Сводка" | "Проекты" | "Участники" | "Очередь PR" | "Задачи";
export const tabs: Tab[] = ["Сводка", "Проекты", "Участники", "Очередь PR", "Задачи"];

export type Selection = { type: "Проекты" | "Участники"; name: string };
export type Row = { text: string; key?: Selection; url?: string; title?: string; task?: string; info?: Task };
export type Panel = { header: string; rows: Row[] };

export function clean(text: string): string {
  // Remote titles are plain text. Strip terminal controls and bidi overrides.
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ");
}

export function shorten(text: string, width: number): string {
  const chars = Array.from(clean(text));
  if (width <= 0) return "";
  if (chars.length > width) return chars.slice(0, width - 1).join("") + "…";

  return chars.join("");
}

export function stamp(time: number): string {
  return new Date(time).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit" });
}

function overview(report: Report): Panel {
  const { snapshot, total, queue } = report;
  const active = new Set(report.events.map(row => row.repo)).size;
  const rows: Row[] = [
    { text: `Задачи с PR: ${report.tasks.length}. Вкладка 5 открывает разбор сложности, связей и решений.` },
    { text: `Репозитории     ${snapshot.repos.length} видно   ·   ${active} с событиями за период` },
    { text: `Запросы на слияние (PR)     ${total.opened} открыто за период   ·   ${total.merged} слито` },
    { text: `Ревью           ${total.reviews} отправлено   ·   ${duration(median(total.mergeHours))} медиана от открытия PR до слияния` },
    { text: `Основные ветки  ${total.commits} коммитов   ·   ${report.unlinkedCommits} без привязки к логину` },
    { text: `Задачи GitHub   ${total.newIssues} создано   ·   ${total.closedIssues} закрыто   ·   ${total.openIssues} открыто сейчас` },
    { text: "" },
    { text: `Очередь сейчас   ${total.open} открытых PR   ·   ${total.drafts} черновиков   ·   ${total.waiting} без первого ревью` },
  ];
  for (const row of queue.filter(item => item.status === "Без ревью").slice(0, 3)) {
    const age = Math.max(0, snapshot.end - Date.parse(row.pull.createdAt)) / 3_600_000;
    rows.push({ text: `  ${duration(age)} с открытия   ${row.repo}#${row.pull.number}   ${row.pull.title}`,
      title: row.pull.title, url: row.pull.url });
  }

  rows.push({ text: "" }, { text: "Слияния по неделям периода" });
  const week = 7 * 86_400_000;
  const buckets = Array.from({ length: Math.ceil((snapshot.end - snapshot.start) / week) }, () => 0);
  for (const event of report.events) {
    if (event.kind === "Слит PR") buckets[Math.min(buckets.length - 1, Math.floor((event.when - snapshot.start) / week))]++;
  }
  const max = Math.max(1, ...buckets);
  for (const [index, count] of buckets.entries()) {
    const from = snapshot.start + index * week;
    const to = Math.min(snapshot.end, from + week);
    rows.push({ text: `  ${stamp(from).slice(0, 5)} → ${stamp(to).slice(0, 5)}   ${String(count).padStart(4)}  ${"▇".repeat(Math.round(count / max * 20))}` });
  }

  return { header: "Организация", rows };
}

function table(tab: "Проекты" | "Участники", report: Report, width: number): Panel {
  const projects = tab === "Проекты";
  const source = projects ? report.projects : report.people;
  const columns: [string, keyof Omit<Stats, "mergeHours">][] = [["PR+", "opened"], ["Слито", "merged"]];
  if (width >= 42) columns.push(["Ревью", "reviews"], ["Коммиты", "commits"]);
  if (width >= 60) columns.push(["Откр.PR", "open"], ["Без рев.", "waiting"]);
  if (width > 95 && projects) columns.push(["Issues*", "openIssues"]);
  const nameWidth = Math.max(12, Math.min(42, width - columns.reduce((n, [label]) => n + label.length + 2, 0) - 5));
  const rows = [...source.keys()].sort((a, b) => a.localeCompare(b)).map(name => {
    const stats = source.get(name)!;
    const cells = columns.map(([label, key]) => String(stats[key]).padStart(label.length));

    return { text: shorten(name, nameWidth).padEnd(nameWidth) + "  " + cells.join("  "),
      key: { type: tab, name } };
  });

  return { header: (projects ? "Репозиторий" : "Логин").padEnd(nameWidth) + "  " + columns.map(([label]) => label).join("  "), rows };
}

function details(report: Report, selection: Selection): Panel {
  const project = selection.type === "Проекты";
  const name = selection.name;
  const repo = project ? report.snapshot.repos.find(value => value.info.name === name) : null;
  const stats = (project ? report.projects : report.people).get(name)!;
  const rows: Row[] = [];
  function match(repoName: string, who: string | null): boolean {
    return project ? repoName === name : who?.toLowerCase() === name.toLowerCase();
  }
  for (const task of report.tasks) {
    if (task.pulls.some(({ repo, pull }) => match(repo, pull.author?.login ?? null))) {
      rows.push({ text: `Задача   ${task.key} · ${task.title}`, task: task.key });
    }
  }
  const pending = report.queue.filter(item => match(item.repo, item.pull.author?.login ?? null));
  for (const item of pending) {
    rows.push({ text: `Сейчас   ${item.status.padEnd(12)} ${item.repo}#${item.pull.number}  ${item.pull.title}`,
      title: item.pull.title, url: item.pull.url });
  }
  for (const source of report.snapshot.repos) {
    for (const issue of source.issues) {
      if (issue.state !== "OPEN" || !match(source.info.name, issue.author?.login ?? null)) continue;
      rows.push({ text: `Сейчас   Открыта issue  ${source.info.name}#${issue.number}  ${issue.title}`, title: issue.title, url: issue.url });
    }
  }
  for (const event of report.events.filter(item => match(item.repo, item.who))) {
    const owner = project ? (event.who ?? "без логина") : event.repo;
    rows.push({ text: `${stamp(event.when)}  ${event.kind.padEnd(14)} ${owner} ${event.ref}  ${event.title}`,
      title: event.title, url: event.url });
  }
  const branch = repo ? ` · ${repo.info.defaultBranchRef?.name ?? "без ветки"}${repo.info.isArchived ? " · архив" : ""}` : "";

  return { header: `${name}${branch} · ${stats.merged} слито · ${stats.reviews} ревью · ${stats.commits} коммитов`, rows };
}

export function panel(tab: Tab, report: Report, width: number, selection?: Selection): Panel {
  if (selection) return details(report, selection);
  if (tab === "Сводка") return overview(report);
  if (tab === "Задачи") {
    const rows = report.tasks.map(task => {
      const repos = [...new Set(task.pulls.map(part => part.repo))];
      const authors = [...new Set(task.pulls.map(part => part.pull.author?.login).filter(Boolean))];

      return { text: `${task.key}  ·  ${task.pulls.length} PR / ${repos.length} реп.  ·  ${task.title}  ·  ${repos.join(", ")}  ·  ${authors.join(", ")}`, task: task.key, info: task };
    });

    return { header: "Задача   ·   Объём координации   ·   Название   ·   Репозитории и авторы", rows };
  }
  if (tab !== "Очередь PR") return table(tab, report, width);
  const rows = report.queue.map(({ repo, pull, status }) => {
    const age = Math.max(0, report.snapshot.end - Date.parse(pull.createdAt)) / 3_600_000;

    return { text: `${duration(age).padStart(7)}  ${status.padEnd(11)} ${repo}#${pull.number}  ${pull.author?.login ?? "без логина"}  ${pull.title}`,
      url: pull.url, title: pull.title };
  });

  return { header: "Возраст  Ревью       Репозиторий и PR   Автор   Название", rows };
}
