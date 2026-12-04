import assert from "node:assert/strict";
import { createServer } from "node:http";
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

const task = { key: "feature/prices", title: "Расчёт цены" };

test("Объём, изменённый импорт, тест и сформулированное решение имеют отдельные основания", () => {
  const result = assess(task, [material]);
  const text = result.lines.join("\n");
  assert.match(text, /Файлов 3/);
  assert.match(text, /\+4 \/ -0/);
  assert.match(text, /между изменёнными файлами: 1/);
  assert.match(text, /\[E1\] Отделили расчёт/);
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
  const result = assess({ key: "c011", title: "Правка цены" }, [local]);
  assert.match(result.lines.join("\n"), /Пустой обработчик/);
  assert.doesNotMatch(result.lines.join("\n"), /Отделили расчёт/);
  assert.ok(result.evidence.every((item) => item.label.startsWith("c011")));
});

const criteria = ["Сложность", "Решение", "Качество реализации", "Проверка поведения"];

function modelResult(): {
  findings: { criterion: string; result: string; conclusion: string; citations: { id: string; quote: string }[] }[];
} {
  return {
    findings: criteria.map((criterion) => ({
      criterion,
      result: "Недостаточно данных",
      conclusion: "Нужен контекст.",
      citations: [],
    })),
  };
}

test("Выдуманная цитата и подтверждение качества только словами автора отклоняются", () => {
  const evidence = assess(task, [material]).evidence;
  const invalid = modelResult();
  invalid.findings[2] = {
    criterion: criteria[2],
    result: "Подтверждено",
    conclusion: "Реализовано.",
    citations: [{ id: "E1", quote: "несуществующий фрагмент" }],
  };
  assert.throws(() => validateReview(invalid, evidence, evidence), /цитату/);
  invalid.findings[2].citations[0].quote = "Отделили расчёт";
  assert.throws(() => validateReview(invalid, evidence, evidence), /ссылки на код/);
});

test("Оценка через совместимый HTTP-сервис отправляет материалы и отображает проверенные цитаты", async (t) => {
  const response = modelResult();
  response.findings[2] = {
    criterion: criteria[2],
    result: "Подтверждено",
    conclusion: "В реализации задана цена.",
    citations: [{ id: "E2", quote: "export const price = 2;" }],
  };
  let received = "";
  const server = createServer(async (req, res): Promise<void> => {
    for await (const chunk of req) received += chunk.toString();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const env = ["TEAM_REVIEW_API_URL", "TEAM_REVIEW_MODEL", "TEAM_REVIEW_API_KEY"];
  const previous = env.map((name) => process.env[name]);
  t.after(() => {
    for (const [i, name] of env.entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }

    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  delete process.env.TEAM_REVIEW_API_KEY;
  process.env.TEAM_REVIEW_MODEL = "fixture";
  process.env.TEAM_REVIEW_API_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  const lines = await reviewChange(assess(task, [material]));
  assert.match(received, /export const price = 2/);
  assert.match(lines.join("\n"), /Качество реализации · Подтверждено/);
});
