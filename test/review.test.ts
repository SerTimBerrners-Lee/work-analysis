import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { checkModel, completionUrl } from "../src/model-api.ts";
import { configuredModel } from "../src/settings.ts";
import { cachedReview } from "../src/review-cache.ts";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { assess } from "../src/assessment.ts";
import { reviewChange, validateReview } from "../src/architecture-review.ts";
import type { ChangedFile, Material } from "../src/material.ts";

function file(filename: string, lines: string[], status = "added"): ChangedFile {
  return {
    filename,
    status,
    additions: lines.length,
    deletions: 0,
    blob_url: "https://example.test/" + filename,
    patch: "@@ -0,0 +1," + lines.length + " @@\n" + lines.map((line) => "+" + line).join("\n"),
  };
}

const material: Material = {
  repo: "client",
  ref: "client#1",
  notes: [],
  meta: {
    title: "ERP-100",
    body: "## Решение\nОтделили расчёт цены от представления.\n## Прочее\nЧат.",
    html_url: "https://github.com/test/client/pull/1",
    changed_files: 4,
    base: { sha: "base" },
    head: { sha: "head" },
  },
  files: [
    file("src/price.ts", ["export const price = 2;"]),
    file("src/price.spec.ts", ["import { price } from './price';", "it('uses price', () => expect(price).toBe(2));"]),
    file(".github/workflows/build.yml", ["steps:"]),
    file("Cargo.lock", ["version = 1"]),
  ],
};

const task = { kind: "Ветка" as const, key: "feature/prices", title: "Расчёт цены" };

test("Объём, изменённый импорт, тест и сформулированное решение имеют отдельные основания", () => {
  const result = assess(task, [material]);
  const text = result.lines.join("\n");
  assert.match(text, /Файлов 3/);
  assert.match(text, /\+4 \/ -0/);
  assert.match(text, /между изменёнными файлами: 1/);
  assert.ok(result.evidence.some((item) => item.kind === "Обсуждение" && item.text.includes("Отделили расчёт")));
  assert.doesNotMatch(text, /uses price/);
  assert.ok(result.evidence.some((item) => item.kind === "Тест" && item.text.includes("uses price")));
  assert.doesNotMatch(text, /build\.yml/);
  assert.ok(result.evidence.some((item) => item.kind === "Связь" && item.url.endsWith("#L1")));
});

test("Неполные изменения отмечаются, перенесённый импорт и внешняя библиотека не превращаются в новые внутренние связи", () => {
  const moved = file("src/use.ts", []);
  moved.patch = "@@ -1,1 +1,2 @@\n-import './price';\n+import './price';\n+import 'vendor';";
  moved.additions = 2;
  moved.deletions = 1;
  const result = assess(task, [{ ...material, files: [moved, { ...file("src/price.ts", ["x"]), patch: undefined }] }]);
  assert.match(result.lines.join("\n"), /подключений: 1, из них между изменёнными файлами: 0/);
  assert.match(result.lines.join("\n"), /изменений у 1 файлов. Не получено файлов: 2/);
});

test("Разбор модулей Rust, относительного импорта Python и абсолютного импорта Kotlin", () => {
  const files = [
    file("src/lib.rs", ["pub mod queue;"]),
    file("src/queue.rs", ["pub struct Queue;"]),
    file("svc/run.py", ["from .price import calculate"]),
    file("svc/price.py", ["def calculate():"]),
    file("Home.kt", ["import com.example.Queue"]),
  ];
  const text = assess(task, [{ ...material, files }]).lines.join("\n");
  assert.match(text, /подключений: 3, из них между изменёнными файлами: 2/);
});

test("Разбор одного коммита не включает решения или файлы соседних коммитов", () => {
  const local = {
    ...material,
    ref: "c011",
    notes: [],
    meta: { ...material.meta, title: "Правка цены", body: null, changed_files: 1 },
    files: [file("src/price.ts", ["try { save(); } catch {}"])],
  };
  const result = assess({ kind: "Коммит", key: "c011", title: "Правка цены" }, [local]);
  assert.ok(result.evidence.some((item) => item.text.includes("catch {}")));
  assert.doesNotMatch(result.lines.join("\n"), /Пустой обработчик|нужно прочитать код|не нашлось объяснения/);
  assert.doesNotMatch(result.lines.join("\n"), /Отделили расчёт/);
  assert.ok(result.evidence.every((item) => item.label.startsWith("c011")));
});

function modelResult(): {
  findings: { criterion: string; result: string; conclusion: string; citations: { id: string; quote: string }[] }[];
} {
  return {
    findings: [
      ["Что изменилось", "Цена вынесена в отдельное значение.", "E2", "export const price = 2;"],
      ["Сложность и связи", "Тест получает цену из того же модуля.", "E3", "import { price } from './price';"],
      ["Решение", "Автор отделил расчёт цены от представления.", "E1", "Отделили расчёт цены"],
      ["Качество реализации", "Единая константа задаёт возвращаемую цену.", "E2", "export const price = 2;"],
      ["Проверка поведения", "Тест сравнивает цену со значением два.", "E3", "expect(price).toBe(2)"],
    ].map(([criterion, conclusion, id, quote]) => ({
      criterion,
      result: "Подтверждено",
      conclusion,
      citations: [{ id, quote }],
    })),
  };
}

test("Выдуманная цитата, общие отписки и подтверждение качества словами автора отклоняются", () => {
  const { evidence } = assess(task, [material]);
  const invalid = modelResult();
  invalid.findings[3].citations = [{ id: "E1", quote: "несуществующий фрагмент" }];
  assert.throws(() => validateReview(invalid, evidence, evidence), /цитату/);
  invalid.findings[3].citations[0].quote = "Отделили расчёт";
  assert.throws(() => validateReview(invalid, evidence, evidence), /ссылки на код/);
  const empty = modelResult();
  for (const [i, f] of empty.findings.entries()) {
    f.result = "Недостаточно данных";
    f.conclusion = "Нужен контекст для вывода " + i;
    f.citations = [];
  }
  assert.throws(() => validateReview(empty, evidence, evidence));
  const result = modelResult();
  result.findings.reverse();
  assert.equal(validateReview(result, evidence, evidence)[0], "Что изменилось");
});

test("Настроенная модель получает код, один раз строит сводку и повторно используется после открытия базы", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "team-review-test-"));
  const old = process.env.TEAM_REVIEW_HOME;
  process.env.TEAM_REVIEW_HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.TEAM_REVIEW_HOME;
    else process.env.TEAM_REVIEW_HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  let calls = 0;
  let received = "";
  let invalid = false;
  const paths = new Set<string | undefined>();
  const server = createServer(async (req, res): Promise<void> => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    const body = JSON.parse(raw);
    paths.add(req.url);
    assert.equal(req.headers.authorization, "Bearer demo-key");
    const isProbe = body.messages.length === 1;
    if (!isProbe) {
      calls++;
      received = raw;
    }
    let result: unknown = { connected: true };
    if (!isProbe) {
      const fixture = modelResult();
      const { sources } = JSON.parse(body.messages[1].content) as { sources: { id: string; text: string }[] };
      for (const finding of fixture.findings) {
        for (const citation of finding.citations) {
          const source = sources.find((item) => item.text.includes(citation.quote));
          assert.ok(source);
          citation.id = source.id;
        }
      }
      result = invalid ? { findings: [] } : fixture;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const connection = {
    url: completionUrl("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/gateway/review/"),
    model: "fixture",
    key: "demo-key",
  };
  await checkModel(connection);
  const assessment = assess(task, [material]);
  const both = await Promise.all([reviewChange(assessment, connection), reviewChange(assessment, connection)]);
  assert.equal(calls, 1);
  assert.ok(both.some((lines) => lines[0].includes("из памяти")));
  assert.match(received, /export const price = 2/);
  assert.match(received, /Единый порядок карточки/);
  assert.doesNotMatch(received, /Для вывода о качестве нужно прочитать код/);
  assert.equal((await reviewChange(assessment, connection))[0].includes("из памяти"), true);
  assert.equal(calls, 1);
  const revised = assess(task, [{ ...material, meta: { ...material.meta, head: { sha: "new-head" } } }]);
  await reviewChange(revised, connection);
  assert.equal(calls, 2);
  const edited = assess(task, [
    { ...material, notes: [{ body: "Теперь цена нужна для нового заказа", html_url: "https://example.test/1" }] },
  ]);
  await reviewChange(edited, connection);
  assert.equal(calls, 3);
  invalid = true;
  const changedModel = { ...connection, model: "other" };
  await assert.rejects(reviewChange(assessment, changedModel), /не подтвердила/);
  assert.equal(calls, 5);
  invalid = false;
  await reviewChange(assessment, changedModel);
  assert.equal(calls, 6);
  assert.deepEqual([...paths], ["/gateway/review/"]);
  const path = join(home, "reviews.sqlite3");
  assert.ok((await stat(path)).size < 100_000);
  assert.ok(!(await readFile(path)).includes(Buffer.from("demo-key")));
});

test("Память ограничивает число карточек и размер файла", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "team-review-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let i = 0; i < 260; i++) await cachedReview(dir, String(i), async () => ["Вывод " + i]);
  const path = join(dir, "reviews.sqlite3");
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM reviews").get()?.n, 256);
  } finally {
    db.close();
  }
  assert.ok((await stat(path)).size <= 4 * 1024 * 1024);
});

test("Адрес модели сохраняет введённый путь и завершающий слеш", () => {
  for (const path of ["", "/", "/v1", "/api/v1/", "/ai/review", "/v1/chat/completions"]) {
    const address = "https://example.test" + path;
    assert.equal(completionUrl(address), address);
  }
  assert.throws(() => completionUrl("http://remote.test"));
});

test("Мастер подсказывает маршрут codex-lb при 405 и запрашивает ключ при 401", async (t) => {
  const requests: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(req.url === "/lb/v1/chat/completions" ? 401 : 405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const probe = (path: string): Promise<void> => checkModel({ url: origin + path, model: "fixture" });

  await assert.rejects(probe("/lb/backend-api/codex/"), {
    message: "HTTP 405. Указан базовый адрес Codex CLI. Для codex-lb введите " + origin + "/lb/v1/chat/completions",
  });
  await assert.rejects(probe("/other"), /405.*не принимает POST/);
  await assert.rejects(probe("/lb/v1/chat/completions"), /401.*ключ API/);
  assert.deepEqual(requests, ["/lb/backend-api/codex/", "/other", "/lb/v1/chat/completions"]);
});

test("Проверка подключения принимает совместимый ответ сервиса без режима JSON", async (t) => {
  const modes: boolean[] = [];
  const server = createServer(async (req, res): Promise<void> => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    modes.push(Boolean(body.response_format));
    if (body.response_format) {
      res.writeHead(400).end(JSON.stringify({ error: { message: "Unsupported parameter response_format" } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '{"connected":true}' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await checkModel({
    url: completionUrl("http://127.0.0.1:" + (server.address() as AddressInfo).port),
    model: "fixture",
  });

  assert.deepEqual(modes, [true, false]);
});

test("Ключ из окружения используется для подключения с выбранным адресом", async (t) => {
  const oldKey = process.env.TEAM_REVIEW_API_KEY;
  const oldUrl = process.env.TEAM_REVIEW_API_URL;
  const restore = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => {
    restore("TEAM_REVIEW_API_KEY", oldKey);
    restore("TEAM_REVIEW_API_URL", oldUrl);
  });
  process.env.TEAM_REVIEW_API_KEY = "test-key";
  delete process.env.TEAM_REVIEW_API_URL;
  const saved = { org: "example", url: completionUrl("https://example.test"), model: "demo", needsKey: false };
  assert.equal((await configuredModel(saved)).key, undefined);
  assert.equal((await configuredModel({ ...saved, needsKey: true })).key, "test-key");
  process.env.TEAM_REVIEW_API_URL = "https://another.test";
  const config = await configuredModel(saved);
  assert.equal(config.url, completionUrl("https://another.test"));
  assert.equal(config.key, "test-key");
});
