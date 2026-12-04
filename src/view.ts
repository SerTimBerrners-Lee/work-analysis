import type { Account, Branch, Commit, Report } from "./domain.ts";
import { contributions, participated, sameLogin } from "./domain.ts";
import { cellWidth, clean, wrapLine } from "./terminal.ts";

export const tabs = ["Сводка", "Проекты", "Участники"] as const;

export type Tab = (typeof tabs)[number];

export const sorts = ["Коммиты", "Обновление", "Имя"] as const;

export type Sort = (typeof sorts)[number];

export function sorted(accounts: Account[], sort: Sort): Account[] {
  return [...accounts].sort(
    (a, b) =>
      (sort === "Коммиты" ? b.count - a.count : sort === "Обновление" ? b.updated.localeCompare(a.updated) : 0) ||
      a.name.localeCompare(b.name, "ru"),
  );
}

const formatter = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function stamp(value: number | string | null): string {
  return value !== null && value !== "" ? formatter.format(new Date(value)).replace(",", "") : "нет данных";
}

export function elapsed(branch: Branch, end: number): string {
  if (!branch.created) return "нет данных";
  const hours = Math.max(0, ((branch.ended ? Date.parse(branch.ended) : end) - Date.parse(branch.created)) / 3600000);
  return hours < 1 ? "<1 ч" : hours < 48 ? Math.floor(hours) + " ч" : Math.floor(hours / 24) + " д";
}

export type Row = {
  text: string;
  account?: Account;
  branch?: Branch;
  commit?: Commit;
  person?: string;
  search?: string;
};

export type Panel = { header: string; rows: Row[] };

type Column = { title: string; size: number; priority: number; grow?: boolean; right?: boolean };

export function table(width: number, columns: Column[]): (values: string[]) => string {
  const visible = new Set(columns.map((_, i) => i));
  const size = (): number => [...visible].reduce((n, i) => n + columns[i].size + 2, -2);
  for (const i of [...visible].sort((a, b) => columns[b].priority - columns[a].priority)) {
    if (size() <= width || visible.size === 1) break;
    visible.delete(i);
  }
  const flex = [...visible].filter((i) => columns[i].grow);
  const extra = Math.max(0, width - size());
  const sizes = new Map(
    [...visible].map((i) => [
      i,
      Math.min(
        width,
        columns[i].size +
          (flex.includes(i) ? Math.floor(extra / flex.length) + Number(flex.indexOf(i) < extra % flex.length) : 0),
      ),
    ]),
  );

  return (values) =>
    [...visible]
      .map((i) => {
        const value = clean(values[i] ?? "");
        const max = sizes.get(i)!;
        const clipped = cellWidth(value) > max ? (max > 1 ? wrapLine(value, max - 1)[0] : "") + "…" : value;
        const pad = " ".repeat(Math.max(0, max - cellWidth(clipped)));
        return columns[i].right ? pad + clipped : clipped + pad;
      })
      .join("  ")
      .trimEnd();
}

export function branchList(report: Report, width: number, project?: string, person?: string, sentOnly = false): Panel {
  const context = project ? "Отправил" : "Проект";
  const cols = [
    { title: "Ветка", size: 16, priority: 0, grow: true },
    { title: context, size: 13, priority: 2, grow: true },
    { title: "Коммиты", size: 7, priority: 1, right: true },
    { title: "Обновлена ↓", size: 16, priority: 3 },
    { title: "Создана", size: 16, priority: 5 },
    { title: "В работе", size: 10, priority: 4 },
  ];
  const format = table(width, cols);
  const rows = report.branches
    .filter(
      (branch) =>
        (!project || branch.repo === project) &&
        (!person ||
          (sentOnly ? branch.senders.some((login) => sameLogin(login, person)) : participated(branch, person))),
    )
    .map((branch) => ({
      branch,
      search: [branch.name, branch.repo, branch.owner, branch.pusher, branch.title].join(" "),
      text: format([
        branch.name,
        project ? (branch.pusher ?? "неизвестно") : branch.repo,
        String(branch.commits.length),
        stamp(branch.updated),
        stamp(branch.created),
        elapsed(branch, report.snapshot.end),
      ]),
    }));

  return { header: format(cols.map((col) => col.title)), rows };
}

export function accountList(report: Report, tab: Tab, sort: Sort, width: number): Panel {
  const cols = [
    { title: tab === "Проекты" ? "Проект" : "Участник", size: 14, priority: 0, grow: true },
    { title: "Коммиты", size: 9, priority: 1, right: true },
    { title: "Ветки", size: 6, priority: 3, right: true },
    { title: "Обновление", size: 16, priority: 2 },
  ];
  cols[sort === "Имя" ? 0 : sort === "Коммиты" ? 1 : 3].title += sort === "Имя" ? " ↑" : " ↓";
  const format = table(width, cols);

  return {
    header: format(cols.map((col) => col.title)),
    rows: sorted(tab === "Участники" ? report.people : report.projects, sort).map((account) => ({
      text: format([account.name, String(account.count), String(account.branches), stamp(account.updated)]),
      account,
      search: account.name,
    })),
  };
}

export function commitList(branch: Branch, width: number, person?: string): Panel {
  const cols = [
    { title: "Коммит", size: 8, priority: 1 },
    { title: "Изменение", size: 14, priority: 0, grow: true },
    { title: "Автор", size: 15, priority: 2 },
    { title: "Дата ↓", size: 16, priority: 3 },
  ];
  const format = table(width, cols);

  return {
    header: format(cols.map((col) => col.title)),
    rows: branch.commits
      .filter((c) => !person || c.authors.some((name) => name.toLowerCase() === person.toLowerCase()))
      .map((commit) => ({
        text: format([
          commit.oid.slice(0, 8),
          commit.messageHeadline,
          commit.authors.join(", "),
          stamp(commit.committedDate),
        ]),
        commit,
        search: [commit.oid, commit.messageHeadline, ...commit.authors].join(" "),
      })),
  };
}

export function peopleTable(branch: Branch, width: number): Panel {
  const cols = [
    { title: "Участник", size: 12, priority: 0, grow: true },
    { title: "Коммиты", size: 7, priority: 1, right: true },
    { title: "Совместно", size: 9, priority: 4, right: true },
    { title: "+ строк", size: 8, priority: 2, right: true },
    { title: "− строк", size: 8, priority: 3, right: true },
    { title: "Отправлял", size: 9, priority: 5 },
  ];
  const format = table(width, cols);

  return {
    header: format(cols.map((col) => col.title)),
    rows: contributions(branch).map((person) => ({
      text: format([
        person.name,
        String(person.commits),
        String(person.shared),
        String(person.added),
        String(person.removed),
        person.sent ? "да" : "нет данных",
      ]),
      person: person.name,
    })),
  };
}

export function branchFacts(branch: Branch, end: number): string[] {
  return [
    branch.repo + " / " + branch.name,
    branch.state +
      (branch.pr ? " · PR #" + branch.pr : "") +
      (branch.owner !== branch.url.split("/").slice(3, 5).join("/") ? " · " + branch.owner : ""),
    "Создана " +
      stamp(branch.created) +
      "   ·   Обновлена " +
      stamp(branch.updated) +
      (!branch.updatedByEvent && branch.commits[0]?.committedDate === branch.updated ? " (по коммиту)" : "") +
      "   ·   В работе " +
      elapsed(branch, end),
    "Последняя отправка: " + (branch.pusher ?? "автор неизвестен") + "   ·   Коммитов " + branch.commits.length,
    ...(!branch.created && branch.opened ? ["Запрос на слияние открыт " + stamp(branch.opened)] : []),
    ...(branch.scope === "period" ? ["Показаны изменения за выбранный период"] : []),
  ];
}
