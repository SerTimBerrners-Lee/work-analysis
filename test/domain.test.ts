import assert from "node:assert/strict";
import { test } from "node:test";
import { activityInfo } from "../src/branches.ts";
import type { Activity } from "../src/branches.ts";
import { branchId, contributions, summarize } from "../src/domain.ts";
import type { Branch, Commit, Snapshot } from "../src/domain.ts";
import { accountList, branchList, commitList, elapsed, peopleTable, sorted, tabs } from "../src/view.ts";
import { cellWidth } from "../src/terminal.ts";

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
  sentAt: { sam: late },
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
  branches: [other, first, { ...first, name: "main", commits: [c1], pusher: null, senders: [], sentAt: {} }],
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
  assert.equal(activityInfo([event("push", early, "Sam")]).created, null);
});
