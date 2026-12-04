import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Pull, Repo, Snapshot } from "../src/github.ts";
import { assess } from "../src/assessment.ts";
import { reviewTask, validateReview } from "../src/architecture-review.ts";
import { groupTasks } from "../src/tasks.ts";
import type { ChangedFile, Material } from "../src/tasks.ts";

function pull(number: number, title: string, branch: string, issue?: string): Pull {
  return { number, title, headRefName: branch, state: "OPEN", createdAt: "2026-01-01", updatedAt: "2026-01-01",
    author: null, reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    isDraft: false, url: "", mergedAt: null, closingIssuesReferences: { totalCount: issue ? 1 : 0, nodes: issue ? [{ url: issue }] : [] } };
}

function repo(name: string, pulls: Pull[]): Repo {
  return { info: { name, isArchived: false, isPrivate: false, defaultBranchRef: null, openPR: { totalCount: 0 },
    openIssue: { totalCount: 0 }, recentIssue: { nodes: [] }, recentPR: { nodes: [] } }, pulls, issues: [], commits: [] };
}

const snapshot: Snapshot = { org: "test", start: 0, end: Date.now(), members: null, repos: [
  repo("client", [pull(1, "ERP 100", "erp-100_fix"), pull(2, "ERP-2 / ERP-3", "work"), pull(3, "update", "release-42")]),
  repo("server", [pull(1, "ERP-100", "feature"), pull(2, "task", "work", "https://github.com/x/y/issues/3")]),
] };

function file(filename: string, lines: string[], status = "added"): ChangedFile {
  return { filename, status, additions: lines.length, deletions: 0, blob_url: "https://example.test/" + filename,
    patch: "@@ -0,0 +1," + lines.length + " @@\n" + lines.map(line => "+" + line).join("\n") };
}

const material: Material = {
  repo: "client", ref: "client#1", notes: [],
  meta: { title: "ERP-100", body: "## Решение\nОтделили расчёт цены от представления.\n## Прочее\nЧат.",
    html_url: "https://github.com/test/client/pull/1", changed_files: 4, base: { sha: "base" }, head: { sha: "head" } },
  files: [file("src/price.ts", ["export const price = 2;"]),
    file("src/price.spec.ts", ["import { price } from './price';", "it('uses price', () => expect(price).toBe(2));"]),
    file(".github/workflows/build.yml", ["steps:"]), file("Cargo.lock", ["version = 1"])],
};

const task = groupTasks(snapshot).find(item => item.key === "ERP-100")!;

test("Общий ключ объединяет репозитории, неоднозначные и служебные ветки остаются раздельными", () => {
  assert.equal(task.pulls.length, 2);
  assert.deepEqual(groupTasks(snapshot).map(item => item.key).sort(), ["ERP-100", "client#2", "client#3", "x/y#3"].sort());
});

test("Объём, изменённый импорт, тест и сформулированное решение имеют отдельные основания", () => {
  const result = assess(task, [material]);
  const text = result.lines.join("\n");
  assert.match(text, /Уникальных путей: 3/);
  assert.match(text, /\+4 \/ -0/);
  assert.match(text, /между изменёнными файлами: 1/);
  assert.match(text, /\[E1\] Отделили расчёт/);
  assert.match(text, /uses price/);
  assert.doesNotMatch(text, /build\.yml/);
  assert.ok(result.evidence.some(item => item.kind === "Связь" && item.url.endsWith("#L1")));
});

test("Неполные изменения отмечаются, перенесённый импорт и внешняя библиотека не превращаются в новые внутренние связи", () => {
  const moved = file("src/use.ts", []);
  moved.patch = "@@ -1,1 +1,2 @@\n-import './price';\n+import './price';\n+import 'vendor';";
  moved.additions = 2;
  moved.deletions = 1;
  const result = assess(task, [{ ...material, files: [moved, { ...file("src/price.ts", ["x"]), patch: undefined }] }]);
  assert.match(result.lines.join("\n"), /импортов и модулей: 1. Из них разрешены между изменёнными файлами: 0/);
  assert.match(result.lines.join("\n"), /текстом изменений: 1. Файлы сверх ответа GitHub: 2/);
});

test("Разбор модулей Rust, относительного импорта Python и абсолютного импорта Kotlin", () => {
  const files = [file("src/lib.rs", ["pub mod queue;"]), file("src/queue.rs", ["pub struct Queue;"]),
    file("svc/run.py", ["from .price import calculate"]), file("svc/price.py", ["def calculate():"]),
    file("Home.kt", ["import com.example.Queue"])];
  const text = assess(task, [{ ...material, files }]).lines.join("\n");
  assert.match(text, /импортов и модулей: 3. Из них разрешены между изменёнными файлами: 2/);
});

test("Связь клиента и сервера требует полного совпадения метода и пути в разных репозиториях", () => {
  const caller = file("src/api.ts", ["  const r = await serverApi.put(", "    '/queue/reset',", "    body);"]);
  const handler = { ...file("src/queue.controller.ts", ["  @Put('reset')", "  @Post('reset')"]), controllerPrefix: "queue" };
  const client = { ...material, files: [caller] };
  const server = { ...material, ref: "server#1", repo: "server", files: [handler] };
  const text = assess(task, [client, server]).lines.join("\n");
  assert.match(text, /полному пути: 1/);
  assert.match(text, /PUT \/queue\/reset · \[E\d+\] client\/src\/api.ts → \[E\d+\] server/);
  assert.match(assess(task, [client, { ...server, files: [{ ...handler, controllerPrefix: undefined }] }]).lines.join("\n"), /полному пути: 0/);
});

const criteria = ["Сложность задачи", "Архитектурный выбор", "Качество реализации", "Проверка поведения"];

function modelResult(): { findings: { criterion: string; result: string; conclusion: string; citations: { id: string; quote: string }[] }[] } {
  return { findings: criteria.map(criterion => ({ criterion, result: "Недостаточно данных", conclusion: "Нужен контекст.",
    citations: [] })) };
}

test("Выдуманная цитата и подтверждение качества только словами автора отклоняются", () => {
  const evidence = assess(task, [material]).evidence;
  const invalid = modelResult();
  invalid.findings[2] = { criterion: criteria[2], result: "Подтверждено", conclusion: "Реализовано.",
    citations: [{ id: "E1", quote: "несуществующий фрагмент" }] };
  assert.throws(() => validateReview(invalid, evidence, evidence), /цитату/);
  invalid.findings[2].citations[0].quote = "Отделили расчёт";
  assert.throws(() => validateReview(invalid, evidence, evidence), /ссылки на код/);
});

test("Оценка через совместимый HTTP-сервис отправляет материалы и отображает проверенные цитаты", async t => {
  const response = modelResult();
  response.findings[2] = { criterion: criteria[2], result: "Подтверждено", conclusion: "В реализации задана цена.",
    citations: [{ id: "E2", quote: "export const price = 2;" }] };
  let received = "";
  const server = createServer(async (req, res): Promise<void> => {
    for await (const chunk of req) received += chunk.toString();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const env = ["TEAM_REVIEW_API_URL", "TEAM_REVIEW_MODEL", "TEAM_REVIEW_API_KEY"];
  const previous = env.map(name => process.env[name]);
  t.after(() => {
    for (const [i, name] of env.entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }

    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  delete process.env.TEAM_REVIEW_API_KEY;
  process.env.TEAM_REVIEW_MODEL = "fixture";
  process.env.TEAM_REVIEW_API_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  const lines = await reviewTask(assess(task, [material]));
  assert.match(received, /export const price = 2/);
  assert.match(lines.join("\n"), /Качество реализации · Подтверждено/);
});
