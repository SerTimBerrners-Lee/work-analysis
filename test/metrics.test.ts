import assert from "node:assert/strict";
import test from "node:test";
import type { Pull, Repo, Snapshot } from "../src/github.ts";
import { analyze, median } from "../src/metrics.ts";
import { clean, panel } from "../src/view.ts";

const now = Date.parse("2026-03-10T12:00:00Z");
const day = 86_400_000;

function ago(days: number): string {
  return new Date(now - days * day).toISOString();
}

function pull(number: number, patch: Partial<Pull> = {}): Pull {
  return { number, title: "Задача", url: "https://github.com/test/repo/pull/" + number,
    author: { login: "Alice", __typename: "User" }, state: "OPEN", createdAt: ago(40),
    updatedAt: ago(35), mergedAt: null, isDraft: false,
    headRefName: "feature", closingIssuesReferences: { totalCount: 0, nodes: [] },
    reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, ...patch };
}

function sample(pulls: Pull[], members: string[] | null = null): Snapshot {
  const repo: Repo = { info: { name: "repo", isArchived: false, isPrivate: true,
    defaultBranchRef: null, recentPR: { nodes: [] }, recentIssue: { nodes: [] },
    openPR: { totalCount: 0 }, openIssue: { totalCount: 0 } }, pulls, issues: [], commits: [] };

  return { org: "test", start: now - 7 * day, end: now, repos: [repo], members };
}

test("Старые открытые PR входят в очередь, слияния считаются по дате слияния", () => {
  const report = analyze(sample([pull(1), pull(2, { isDraft: true }), pull(3, { state: "MERGED", mergedAt: ago(2) }),
    pull(4, { createdAt: ago(7), state: "CLOSED" })]));
  assert.deepEqual([report.total.opened, report.total.merged, report.total.open, report.total.waiting, report.total.drafts], [1, 1, 2, 1, 1]);
  assert.equal(median(report.total.mergeHours), 38 * 24);
  assert.equal(median([]), null);
});

test("Фильтр команды сохраняет общие итоги, учитывает ревью и показывает участников без событий", () => {
  const item = pull(1);
  for (const [login, type, state, days] of [
    ["Alice", "User", "COMMENTED", 2], ["auto", "Bot", "APPROVED", 2],
    ["Bob", "User", "PENDING", 2], ["Bob", "User", "COMMENTED", 2],
    ["Bob", "User", "APPROVED", 1], ["Carol", "User", "DISMISSED", 8],
  ] as const) {
    item.reviews.nodes.push({ author: { login, __typename: type }, state, submittedAt: ago(days) });
  }
  const report = analyze(sample([item], ["bob", "Inactive"]));
  assert.deepEqual([...report.people.keys()], ["bob", "Inactive"]);
  assert.equal(report.people.get("bob")?.reviews, 2);
  assert.equal(report.people.get("Inactive")?.reviews, 0);
  assert.equal(report.total.open, 1);
  assert.equal(report.total.waiting, 0);
  assert.equal(panel("Участники", report, 100, { type: "Участники", name: "bob" }).rows.length, 2);
});

test("Ревью бота и самопроверка оставляют запрос в очереди первого ревью", () => {
  const item = pull(1);
  item.reviews.nodes.push({ author: item.author, state: "COMMENTED", submittedAt: ago(1) },
    { author: { login: "robot", __typename: "Bot" }, state: "APPROVED", submittedAt: ago(1) });
  const report = analyze(sample([item]));
  assert.equal(report.total.waiting, 1);
  assert.match(panel("Очередь PR", report, 80).rows[0].text, /Без ревью/);
});

test("Коммит без логина входит в итог проекта, открытие PR после конца периода исключено", () => {
  const snapshot = sample([pull(1, { createdAt: ago(-1), state: "CLOSED" })]);
  snapshot.repos[0].commits.push({ oid: "c1", url: "", messageHeadline: "fix", author: null, committedDate: ago(1) });
  const report = analyze(snapshot);
  assert.equal(report.total.commits, 1);
  assert.equal(report.unlinkedCommits, 1);
  assert.equal(report.total.opened, 0);
  assert.equal(report.people.size, 0);
});

test("Управляющие символы из заголовков GitHub очищаются перед выводом", () => {
  assert.equal(clean("a\x1b[2J\nb"), "a [2J b");
});
