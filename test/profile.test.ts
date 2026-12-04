import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize } from "../src/domain.ts";
import type { Branch, Snapshot } from "../src/domain.ts";
import { memberHistory, memberWork, memberTopics, compareActivity } from "../src/member.ts";
import { memberPanel } from "../src/view.ts";
import { collectAccounts, rosterLists } from "../src/roster.ts";
import { sampleCommits, profileLines, reviewMember } from "../src/member-review.ts";
import type { ProfileSource } from "../src/member-review.ts";

const day = 86400000;
const ref = Date.UTC(2026, 1, 1);
const time = (d: number): string => new Date(ref + d * day).toISOString();
function branch(name: string, d: number, who = "alice", repo = "app"): Branch {
  const oid = name + d;
  return {
    repo,
    owner: "org/" + repo,
    name,
    created: null,
    updated: time(d),
    ended: null,
    opened: null,
    head: oid,
    base: "base",
    pr: null,
    title: "Задача " + name,
    state: "В работе",
    scope: "diff",
    url: "https://github.com/org/" + repo,
    pusher: who,
    senders: [who],
    sendHistory: { [who]: [time(d)] },
    pushHistory: { [who]: [time(d)] },
    updatedByEvent: true,
    commits: [
      {
        oid,
        committedDate: time(d),
        authors: [who],
        additions: 2,
        deletions: 0,
        messageHeadline: "Правка",
        parent: "base",
      },
    ],
  };
}
function snapshot(branches: Branch[]): Snapshot {
  return {
    org: "org",
    start: ref,
    end: ref + 14 * day,
    branches,
    projects: [...new Set(branches.map((b) => b.repo))],
    members: null,
    warnings: [],
  };
}

test("Сбор состава учитывает все страницы, внешних участников и частичный отказ GitHub", async () => {
  const paths: string[] = [];
  const directory = await collectAccounts("org", ["old", "hidden"], "collaborators", undefined, async (path) => {
    paths.push(path);
    if (path.includes("/hidden/")) throw new Error("HTTP 403");
    return [
      [{ login: "Alice" }, { login: "robot", type: "Bot" }],
      [{ login: "Guest" }, { login: "alice" }],
    ];
  });

  assert.deepEqual([...directory.accounts.keys()], ["alice", "guest"]);
  assert.deepEqual(directory.unverified, ["hidden"]);
  assert.ok(paths.every((path) => path.endsWith("collaborators?affiliation=all&per_page=100")));
  await collectAccounts("org", ["old"], "contributors", undefined, async (path) => {
    assert.equal(path, "repos/org/old/contributors?per_page=100");
    return [];
  });
});

test("Актуальность определяется доступом, даже когда последний коммит давно или автор приглашён извне", () => {
  const now = snapshot([branch("recent", 3), branch("left", 5, "former")]);
  const history = snapshot([branch("historic", -30, "retired")]);
  const roster = {
    accounts: new Map([
      ["alice", "Alice"],
      ["guest", "Guest"],
    ]),
    unverified: [] as string[],
  };
  const contributors = { accounts: new Map([["longago", "LongAgo"]]), unverified: [] };
  const groups = rosterLists(summarize(now), roster, history, contributors);
  assert.deepEqual(
    groups["Актуальные"].map((u) => u.name.toLowerCase()),
    ["alice", "guest"],
  );
  assert.equal(groups["Актуальные"][1].count, 0);
  assert.deepEqual(
    groups["Архив"].map((u) => u.name),
    ["former", "LongAgo", "retired"],
  );
  const unlinked = rosterLists(summarize(snapshot([branch("unlinked", 2, "Alex (Git)")])), roster);
  assert.deepEqual(
    unlinked["Доступ не проверен"].map((u) => u.name),
    ["Alex (Git)"],
  );
  const partial = rosterLists(summarize(now), { ...roster, unverified: ["private"] }, history);
  assert.equal(partial["Архив"].length, 0);
  assert.deepEqual(
    partial["Доступ не проверен"].map((u) => u.name),
    ["former", "retired"],
  );
  assert.deepEqual(
    rosterLists(summarize({ ...now, members: ["Guest"] }), roster, history)["Актуальные"].map((u) => u.name),
    ["Guest"],
  );
});

test("Профиль начинает с характеристики; три задачи идут по последней личной активности и открывают свою ветку", () => {
  const old = branch("old", 1);
  old.updated = time(13);
  const workNow = snapshot([old, branch("new", 12), branch("mid", 7), branch("next", 8)]);
  const work = memberWork(workNow.branches, "alice", workNow);
  const panel = memberPanel(work, workNow, 75, undefined, undefined, false, { firstCommit: ref - 365 * day });
  assert.equal(panel.rows[0].text, "О пользователе");
  assert.ok(panel.rows.some((row) => row.text.includes("не менее 1 г.")));
  assert.deepEqual(
    panel.rows.filter((r) => r.branch).map((r) => r.branch?.name),
    ["new", "next", "mid"],
  );
  assert.ok(
    panel.rows.findIndex((r) => r.text === "Последние задачи") <
      panel.rows.findIndex((r) => r.text === "Сравнение периодов"),
  );
  assert.equal(memberTopics(work, work).length, 4);
});

test("Динамика различает принятую работу, отправки и личные коммиты; при неполном журнале вывод о паузе скрыт", () => {
  const older = branch("prev", -2);
  older.pushHistory.alice = [-12, -10, -8, -6, -4, -2].map(time);
  const now = branch("now", 6);
  now.pushHistory = {};
  now.pr = 7;
  now.state = "Слита";
  now.ended = time(9);
  const snap = snapshot([now]);
  const hist = snapshot([older, now]);
  const result = compareActivity("alice", snap, hist);
  assert.match(result.comparison, /0 → 1/);
  assert.match(result.observations.join(" "), /16 дн.+2 дн.+коммитами за текущий период: 1/);
  assert.deepEqual(compareActivity("alice", snap, { ...hist, warnings: ["Нет журнала"] }).observations, []);
  const foreign = branch("foreign", 4, "bob");
  foreign.pr = 2;
  foreign.state = "Слита";
  foreign.ended = time(5);
  foreign.sendHistory.alice = [time(4)];
  assert.match(compareActivity("alice", snapshot([foreign]), hist).comparison, /0 → 0/);
});

test("Для оценки берутся уникальные личные коммиты своего периода, соавторство и одна отправка не дают грейд", () => {
  const shared = branch("shared", 8);
  shared.commits[0].authors.push("bob");
  const sent = branch("push", 6, "bob");
  sent.sendHistory.alice = [time(6)];
  const b = branch("mine", 5);
  const copy = { ...b, name: "main", state: "Основная" };
  const data = snapshot([shared, sent, b, copy, branch("past", -3)]);
  const selected = sampleCommits(memberWork(data.branches, "alice", data), "alice", data, "now");
  assert.deepEqual(
    selected.map((s) => s.branch.name),
    ["mine"],
  );
});

const sources: ProfileSource[] = ["first", "second", "past"].map((task, i) => ({
  task,
  id: "S" + (i + 1),
  band: i === 2 ? "previous" : "now",
  repo: "app",
  sha: "abcdef" + i,
  label: "a.ts",
  text: "+return saved;",
}));
const claim = (id: string): { text: string; citations: { id: string; quote: string }[] } => ({
  text: "Возвращает найденную запись.",
  citations: [{ id, quote: "return saved;" }],
});
function response(): Record<string, unknown> {
  return {
    focus: claim("S1"),
    strength: claim("S1"),
    growth: null,
    change: null,
    ratings: {
      scope: { ...claim("S1"), level: "Middle" },
      design: { ...claim("S2"), level: "Middle" },
      reliability: null,
    },
  };
}

test("Грейд подтверждается разными задачами, динамика требует цитаты из каждого периода", () => {
  const valid = response();
  assert.match(profileLines(valid, sources).join("\n"), /грейду · Middle/);
  assert.match(
    profileLines(
      valid,
      sources.map((s) => ({ ...s, task: "same" })),
    ).join("\n"),
    /мало подтверждений/,
  );
  assert.throws(() => profileLines({ ...valid, change: claim("S1") }, sources), /периодов/);
  assert.throws(() => profileLines({ ...valid, strength: claim("S3") }, sources), /периодов/);
  assert.throws(
    () => profileLines({ ...valid, growth: { ...claim("S1"), citations: [{ id: "S1", quote: "invented" }] } }, sources),
    /Цитата/,
  );
  const change = {
    text: "Теперь возвращает уже найденную запись.",
    citations: [...claim("S1").citations, ...claim("S3").citations],
  };
  assert.match(profileLines({ ...valid, change }, sources).join("\n"), /Характер задач/);
});

test("Профиль сохраняет подтверждённую сводку и не повторяет сбор кода и вызов модели для тех же правок", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "member-review-"));
  const old = process.env.TEAM_REVIEW_HOME;
  process.env.TEAM_REVIEW_HOME = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.TEAM_REVIEW_HOME;
    else process.env.TEAM_REVIEW_HOME = old;
    await rm(dir, { recursive: true, force: true });
  });
  let calls = 0;
  let reads = 0;
  const server = createServer(async (req, res): Promise<void> => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const payload = JSON.parse(messages[1].content);
    const current = payload.sources.filter((s: ProfileSource) => s.band === "now");
    assert.equal(current.length, 2);
    assert.ok(payload.sources.some((s: ProfileSource) => s.band === "previous"));
    calls++;
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response()) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const snap = snapshot([branch("a", 10), branch("b", 5)]);
  const work = memberWork(snap.branches, "alice", snap);
  const h = memberHistory(
    { ...snap, start: ref - 30 * day, branches: [...snap.branches, branch("c", -5)] },
    "alice",
    snap,
  );
  const model = { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, model: "test" };
  const run = (modelName: string): Promise<string[]> =>
    reviewMember(
      snap,
      "alice",
      work,
      h,
      { ...model, model: modelName },
      AbortSignal.timeout(10000),
      async (_, b, c) => {
        reads++;
        return {
          repo: b.repo,
          ref: c!.oid,
          notes: [],
          meta: {
            title: b.name,
            body: null,
            html_url: b.url,
            changed_files: 1,
            base: { sha: "base" },
            head: { sha: c!.oid },
          },
          files: [
            {
              filename: "a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -0,0 +1 @@\n+return saved;",
              blob_url: b.url,
            },
          ],
        };
      },
    );
  assert.match((await run("test")).join("\n"), /грейду · Middle/);
  await run("test");
  assert.equal(calls, 1);
  assert.equal(reads, 3);
  await run("other");
  assert.equal(calls, 2);
  assert.equal(reads, 6);
});
