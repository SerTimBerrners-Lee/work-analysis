import type { Account, Branch, Commit, Report } from "./domain.ts";
import { contributions } from "./domain.ts";
import { comparisonPeriods, memberWork, totals } from "./member.ts";
import type { MemberHistory, MemberWork } from "./member.ts";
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

export function words(lines: string[], width: number): Row[] {
  return lines.flatMap((line) => {
    if (cellWidth(line) <= width) return [{ text: line }];
    const rows: Row[] = [];
    let text = "";
    for (const word of line.split(/\s+/)) {
      if (text && cellWidth(text + " " + word) > width) {
        rows.push({ text });
        text = "";
      }
      const parts = wrapLine(word, width);
      if (parts.length > 1) rows.push(...parts.slice(0, -1).map((part) => ({ text: part })));
      text = text ? text + " " + word : parts.at(-1)!;
    }
    rows.push({ text });
    return rows;
  });
}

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
    { title: "Ветка", size: 12, priority: 0, grow: true },
    { title: "Задача", size: width < 40 ? 12 : 19, priority: 1, grow: true },
    { title: context, size: 14, priority: 3 },
    { title: "Коммиты", size: 7, priority: 2, right: true },
    { title: "Обновлена ↓", size: 16, priority: 4 },
    { title: "Создана", size: 16, priority: 6 },
    { title: "В работе", size: 10, priority: 5 },
  ];
  const format = table(width, cols);
  const personal = person
    ? new Set(
        memberWork(report.branches, person, report.snapshot)
          .topics.filter((topic) => !sentOnly || topic.pushed)
          .map((topic) => topic.branch),
      )
    : null;
  const rows = report.branches
    .filter((branch) => (!project || branch.repo === project) && (!personal || personal.has(branch)))
    .map((branch) => ({
      branch,
      search: [branch.name, branch.repo, branch.owner, branch.pusher, branch.title].join(" "),
      text: format([
        branch.name,
        branch.title ?? "нет названия",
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
        String(person.added ?? "·"),
        String(person.removed ?? "·"),
        person.sent ? "да" : "нет данных",
      ]),
      person: person.name,
    })),
  };
}

export function memberPanel(
  work: MemberWork,
  period: { start: number; end: number },
  width: number,
  history?: MemberHistory,
  error?: string,
  warnings = false,
): Panel {
  const rows: Row[] = [];
  function lines(...values: string[]): void {
    rows.push(...words(values, width));
  }
  const { previous } = comparisonPeriods(period);
  const range = (p: { start: number; end: number }): string => stamp(p.start) + " → " + stamp(p.end);
  lines("Чем занимался");
  if (!work.topics.length) lines("За этот период в доступных ветках нет коммитов и отправок участника.");
  else {
    if (work.commits)
      lines(
        "В " + work.projects[0] + " учтено " + work.leadingCommits + " из " + work.commits + " коммитов участника.",
      );
    else
      lines(
        "Отправлял изменения в " +
          work.projects.slice(0, 3).join(", ") +
          (work.projects.length > 3 ? " и ещё " + (work.projects.length - 3) : "") +
          ".",
      );
    const ordered = [...work.topics].sort(
      (a, b) =>
        Number(a.branch.state === "Основная") - Number(b.branch.state === "Основная") ||
        b.count - a.count ||
        b.latest.localeCompare(a.latest),
    );
    for (const { branch, count, headline } of ordered.slice(0, 3)) {
      const subject = branch.title ?? (headline ? "Коммит «" + headline + "»" : branch.name);
      lines("• " + subject + " · " + branch.repo + (count ? " · коммитов " + count : " · отправлял изменения"));
    }
    if (work.shared) lines("Совместных коммитов: " + work.shared + ".");
  }
  lines("", "Сравнение периодов", "Сейчас   " + range(period), "Раньше   " + range(previous));
  const statsWidth = Math.min(width, 53);
  const fmt = table(statsWidth, [
    { title: "", size: 8, priority: 0, grow: true },
    { title: "", size: 6, priority: 1, right: true },
    { title: "", size: 6, priority: 2, right: true },
    { title: "", size: 7, priority: 3, right: true },
  ]);
  rows.push({ text: fmt(["", "Сейчас", "Раньше", "Разница"]) });
  const now = history?.comparableNow ?? totals(work);
  for (const [label, key] of [
    ["Коммиты", "commits"],
    ["Ветки", "branches"],
    ["Проекты", "projects"],
  ] as const) {
    const before = history?.previous[key];
    const delta = before === undefined ? null : now[key] - before;
    rows.push({
      text: fmt([
        label,
        String(now[key]),
        before === undefined ? "·" : String(before),
        delta === null ? "·" : (delta > 0 ? "+" : "") + delta,
      ]),
    });
  }
  if (history) {
    if (history.skippedProjects.length)
      lines("Из обоих периодов исключены проекты без истории: " + history.skippedProjects.join(", ") + ".");
    const added = work.projects.filter(
      (project) => !history.skippedProjects.includes(project) && !history.previousProjects.includes(project),
    );
    if (added.length)
      lines(
        "В этом периоде появились проекты: " +
          added.slice(0, 3).join(", ") +
          (added.length > 3 ? " и ещё " + (added.length - 3) : "") +
          ".",
      );
    else if (
      !history.skippedProjects.length &&
      history.previous.commits &&
      work.commits &&
      history.previousProjects[0] !== work.projects[0]
    ) {
      lines(
        "В прошлом периоде больше всего коммитов было в " +
          history.previousProjects[0] +
          ", в этом в " +
          work.projects[0] +
          ".",
      );
    }
    lines("", "По месяцам");
    const monthly = table(statsWidth, [
      { title: "", size: 12, priority: 0, grow: true },
      { title: "", size: 7, priority: 1, right: true },
      { title: "", size: 5, priority: 2, right: true },
      { title: "", size: 7, priority: 3, right: true },
    ]);
    rows.push({ text: monthly(["Месяц", "Коммиты", "Ветки", "Проекты"]) });
    for (const month of history.months) {
      const { commits, branches, projects } = month.totals;
      rows.push({ text: monthly([month.label, String(commits), String(branches), String(projects)]) });
    }
  } else lines(error ? "История недоступна. " + error + " · r повторить" : "Загружается история предыдущих периодов…");
  if (warnings) lines("Часть истории может быть неполной.");
  lines("", "› Открыть ветки (" + work.topics.length + ")");

  return { header: "Обзор участника", rows };
}

export function branchFacts(branch: Branch, end: number): string[] {
  return [
    branch.repo + " / " + branch.name,
    "Задача · " + (branch.title ?? "нет названия"),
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
