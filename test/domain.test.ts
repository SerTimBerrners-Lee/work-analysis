import assert from "node:assert/strict";
import { test } from "node:test";
import { activityInfo, taskTitle } from "../src/branches.ts";
import type { Activity } from "../src/branches.ts";
import { branchId, contributions, summarize } from "../src/domain.ts";
import type { Branch, Commit, Snapshot } from "../src/domain.ts";
import { accountList, branchFacts, branchList, commitList, elapsed, peopleTable, sorted, tabs } from "../src/view.ts";
import { cellWidth } from "../src/terminal.ts";
import { comparisonPeriods, memberHistory, memberWork, totals } from "../src/member.ts";
import { memberPanel } from "../src/view.ts";

const early = "2026-11-02T10:00:00Z";
const late = "2026-11-03T11:00:00Z";
const c1: Commit = {
  oid: "ab12",
  authors: ["Alice", "Bob"],
  committedDate: early,
  messageHeadline: "Общий коммит",
  parent: null,
  additions: 8,
  deletions: 3,
};
const c2: Commit = { ...c1, oid: "cdef", authors: ["Bob"], committedDate: late, parent: c1.oid };
const first: Branch = {
  repo: "client",
  owner: "org/client",
  name: "feature/цены",
  head: c2.oid,
  base: null,
  created: early,
  updated: late,
  ended: null,
  opened: null,
  pusher: "Sam",
  senders: ["Sam"],
  sendHistory: { sam: [late] },
  pushHistory: { sam: [late] },
  commits: [c2, c1],
  scope: "diff",
  pr: null,
  title: "Цены",
  state: "В работе",
  url: "",
  updatedByEvent: true,
};
const other: Branch = { ...first, repo: "server", owner: "org/server", commits: [c1], updated: early };
const snap: Snapshot = {
  org: "org",
  start: Date.parse("2026-11-01"),
  end: Date.parse("2026-11-04"),
  members: null,
  projects: ["client", "server", "empty"],
  branches: [other, first, { ...first, name: "main", commits: [c1], pusher: null, senders: [], sendHistory: {} }],
  warnings: [],
};

test("Ветка определяется проектом, источником и именем, сводка упорядочена по дате", () => {
  const report = summarize(snap);
  assert.deepEqual(tabs, ["Сводка", "Проекты", "Участники"]);
  assert.notEqual(branchId(first), branchId(other));
  assert.notEqual(branchId(first), branchId({ ...first, owner: "fork/client" }));
  assert.equal(branchList(report, 112).rows.at(-1)?.branch?.repo, "server");
  assert.equal(branchList(report, 112, "client").rows.length, 2);
  assert.equal(branchList(report, 112, undefined, "sam", true).rows.length, 2);
  assert.equal(branchList(report, 112, undefined, "Alice", true).rows.length, 0);
  assert.equal(branchList(report, 112, undefined, "Alice").rows.length, 3);
  assert.equal(commitList(first, 100, "Alice").rows.length, 1);
});

test("Коммиты в одном проекте не дублируются между ветками, у соавторов есть общий вклад", () => {
  const report = summarize(snap);
  assert.deepEqual(
    sorted(report.projects, "Коммиты").map((row) => row.count),
    [2, 1, 0],
  );
  assert.deepEqual(
    sorted(report.people, "Коммиты").map((row) => [row.name, row.count]),
    [
      ["Bob", 3],
      ["Alice", 2],
      ["Sam", 0],
    ],
  );
  assert.equal(report.people.find((p) => p.name === "Alice")!.updated, early);
  assert.equal(contributions(first).find((p) => p.name === "Alice")!.shared, 1);
  assert.deepEqual(
    contributions(first).find((p) => p.name === "Sam"),
    { name: "Sam", commits: 0, shared: 0, added: 0, removed: 0, latest: "", sent: true },
  );
  assert.equal(peopleTable(first, 90).rows[0].person, "Bob");
  assert.equal(elapsed({ ...first, created: null, opened: early }, snap.end), "нет данных");
  assert.equal(elapsed({ ...first, ended: late }, snap.end), "25 ч");
});

test("Название берётся из единственной связанной задачи или запроса на слияние", () => {
  const pull = { title: "Заголовок запроса", closingIssuesReferences: { nodes: [{ title: "Название задачи" }] } };
  assert.equal(taskTitle(pull), "Название задачи");
  assert.equal(taskTitle({ ...pull, closingIssuesReferences: { nodes: [] } }), pull.title);
  assert.equal(
    taskTitle({ ...pull, closingIssuesReferences: { nodes: [{ title: "Первая" }, { title: "Вторая" }] } }),
    pull.title,
  );
  assert.equal(taskTitle(), null);
});

test("Сводка, проект и участник показывают ветку и задачу, полное название доступно в карточке и поиске", () => {
  const title = "Вернуть выбор склада после обновления заказа";
  const branch = { ...first, title };
  const report = summarize({ ...snap, branches: [branch, { ...other, title: null }] });

  for (const width of [30, 42, 74, 106]) {
    for (const panel of [
      branchList(report, width),
      branchList(report, width, "client"),
      branchList(report, width, undefined, "Alice"),
    ]) {
      const row = panel.rows.find((item) => item.branch === branch)!;
      assert.match(panel.header, /Ветка\s+Задача/);
      assert.ok(row.text.includes(branch.name));
      assert.ok(row.text.includes("Вернуть"));
      assert.ok(row.search?.includes(title));
      assert.ok(cellWidth(row.text) <= width);
    }
  }

  assert.ok(branchFacts(branch, snap.end).includes("Задача · " + title));
  assert.match(branchList(report, 106, "server").rows[0].text, /нет названия/);
});

test("Явный состав включает людей с нулём, поиск и компактная таблица сохраняют имя ветки", () => {
  const report = summarize({ ...snap, members: ["sam", "New"] });
  assert.deepEqual(
    accountList(report, "Участники", "Имя", 100).rows.map((r) => r.account!.name),
    ["New", "sam"],
  );
  for (const width of [15, 30, 50, 80, 112]) {
    const list = branchList(report, width);
    assert.ok(list.header.includes("Ветка"));
    assert.ok(list.rows.every((row) => cellWidth(row.text) <= width));
  }
});

test("Повторное создание имени отделяет прежнюю историю отправок, удаливший не становится автором", () => {
  const event = (type: string, date: string, name: string): Activity => ({
    activity_type: type,
    ref: "refs/heads/example",
    timestamp: date,
    actor: { login: name },
    before: "a",
    after: "b",
  });
  const result = activityInfo([
    event("branch_deletion", late, "Cleaner"),
    event("push", early, "Sam"),
    event("branch_creation", "2026-11-01", "Alice"),
    event("push", "2026-10-28", "Old"),
  ]);
  assert.equal(result.created, "2026-11-01");
  assert.equal(result.pusher, "Sam");
  assert.deepEqual(result.senders, ["Sam", "Alice"]);
  assert.deepEqual(result.pushHistory.sam, [early]);
  assert.equal(result.pushHistory.alice, undefined);
  assert.deepEqual(activityInfo([event("force_push", late, "Sam")]).pushHistory.sam, [late]);
  assert.equal(activityInfo([event("push", early, "Sam")]).created, null);
});

test("Обзор различает авторство и отправки и учитывает только деятельность человека в интервале", () => {
  const recent = memberWork(snap.branches, "ALICE", snap);
  assert.deepEqual(totals(recent), { commits: 2, branches: 3, projects: 2 });
  assert.equal(recent.shared, 2);
  assert.deepEqual(totals(memberWork(snap.branches, "Sam", snap)), { commits: 0, branches: 2, projects: 2 });
  const stale = { ...first, commits: [{ ...c1, committedDate: "2026-09-10" }], senders: [], sendHistory: {} };
  assert.equal(memberWork([stale], "Alice", snap).topics.length, 0);
  assert.equal(summarize({ ...snap, branches: [stale] }).people.length, 0);
  assert.equal(branchList(summarize({ ...snap, branches: [stale] }), 100, undefined, "Alice").rows.length, 0);
});

test("Предыдущий период и три завершённых месяца учитывают старые ветки, границы и каждый факт отправки", () => {
  const end = new Date(2026, 0, 7, 12).getTime();
  const period = { start: end - 7 * 86400000, end };
  const { previous, months, from } = comparisonPeriods(period);
  assert.equal(previous.end + 1, period.start);
  assert.equal(previous.start, period.start - 7 * 86400000);
  assert.deepEqual(
    months.map((m) => new Date(m.start).getMonth()),
    [11, 10, 9],
  );
  assert.equal(from, months[2].start);
  const prevDate = new Date(previous.end).toISOString();
  const nowDate = new Date(period.start).toISOString();
  const older = {
    ...first,
    created: null,
    commits: [{ ...c1, committedDate: prevDate }],
    sendHistory: { sam: [nowDate, prevDate] },
  };
  const historic = { ...snap, branches: [older, { ...older, name: "copy", sendHistory: {} }] };
  assert.equal(memberHistory(historic, "Alice", { ...period, branches: historic.branches }).previous.commits, 1);
  assert.equal(memberWork(historic.branches, "Alice", period).commits, 0);
  const history = memberHistory(historic, "sam", { ...period, branches: historic.branches });
  assert.deepEqual(history.previous, { commits: 0, projects: 1, branches: 1 });
  assert.equal(history.months[0].totals.branches, 1);
  assert.equal(history.months[1].totals.branches, 0);
  const work = memberWork(historic.branches, "sam", period);
  assert.equal(work.topics.length, 1);
  assert.ok(memberPanel(work, period, 42, history).rows.some((row) => row.text === "По месяцам"));
  const offline = memberPanel(work, period, 42, undefined, "Нет связи");
  assert.ok(offline.rows.some((row) => row.text.includes("История недоступна")));
  assert.ok(offline.rows.some((row) => row.text.includes("Открыть ветки (1)")));
  const withMissing = memberHistory({ ...historic, skippedProjects: ["server"] }, "Sam", {
    ...period,
    branches: [...historic.branches, { ...older, repo: "server" }],
  });
  assert.deepEqual(withMissing.comparableNow, { commits: 0, branches: 1, projects: 1 });
});
