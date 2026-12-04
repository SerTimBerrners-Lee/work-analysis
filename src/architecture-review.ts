import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Assessment, Evidence } from "./assessment.ts";
import { cachedReview } from "./review-cache.ts";
import { complete } from "./model-api.ts";
import type { ModelConnection } from "./model-api.ts";
import { dataDirectory } from "./settings.ts";

export const dimensions = [
  "Что изменилось",
  "Сложность и связи",
  "Решение",
  "Качество реализации",
  "Проверка поведения",
] as const;
const outcomes = ["Подтверждено", "Есть риск", "Недостаточно данных"];
const instructions = readFileSync(new URL("./review-prompt.md", import.meta.url), "utf8");

type Excerpt = { id: string; kind: string; label: string; text: string };

function sample(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const separator = "\n[…]\n";
  const part = Math.floor((limit - 2 * separator.length) / 3);
  const mid = Math.floor((text.length - part) / 2);
  return [text.slice(0, part), text.slice(mid, mid + part), text.slice(-part)].join(separator);
}

function excerpts(items: Evidence[]): Excerpt[] {
  const groups = new Map<string, Evidence[]>();
  for (const item of items) {
    const group = groups.get(item.kind) ?? [];
    group.push(item);
    groups.set(item.kind, group);
  }
  const sources: Excerpt[] = [];
  let remaining = 60_000;
  for (let i = 0; remaining > 400; i++) {
    const next = [...groups.values()].map((group) => group[i]).filter(Boolean);
    if (!next.length) break;
    for (const item of next) {
      const room = Math.min(3500, remaining - item.label.length - 80);
      if (room < 200) continue;
      const text = sample(item.text, room);
      sources.push({ id: item.id, kind: item.kind, label: item.label, text });
      remaining -= text.length + item.label.length + 80;
    }
  }
  return sources;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Ожидался JSON-объект.");
  return value as Record<string, unknown>;
}

export function validateReview(value: unknown, supplied: Excerpt[], evidence: Evidence[]): string[] {
  const findings = object(value).findings;
  if (!Array.isArray(findings) || findings.length !== dimensions.length)
    throw new Error("Нужны пять критериев по шаблону.");
  const parts = findings.map(object);
  const summaries = new Set<string>();
  const lines: string[] = [];
  const substantive = supplied.some((item) => ["Реализация", "Схема данных"].includes(item.kind));
  if (substantive && parts.every((finding) => finding.result === "Недостаточно данных"))
    throw new Error("Опишите хотя бы одно изменение по переданному коду.");

  for (const name of dimensions) {
    const finding = parts.find((row) => row.criterion === name);
    if (!finding) throw new Error("Пропущен критерий «" + name + "».");
    const { result, conclusion, citations } = finding;
    if (
      typeof result !== "string" ||
      !outcomes.includes(result) ||
      typeof conclusion !== "string" ||
      !/[а-яё]{2}/i.test(conclusion) ||
      conclusion.trim().length < 12 ||
      conclusion.length > 300 ||
      /[\x00-\x1f\x7f]/.test(conclusion) ||
      summaries.has(conclusion.trim().toLowerCase()) ||
      !Array.isArray(citations) ||
      citations.length > 2 ||
      (!citations.length && result !== "Недостаточно данных")
    ) {
      throw new Error("Проверьте вывод, статус и подтверждение для «" + name + "».");
    }
    const ids = new Set<string>();
    const kinds = new Set<string>();
    for (const citation of citations) {
      const { id, quote } = object(citation);
      const source = supplied.find((item) => item.id === id);
      const original = evidence.find((item) => item.id === id);
      if (
        !source ||
        !original ||
        typeof quote !== "string" ||
        quote.trim().length < 4 ||
        quote.length > 200 ||
        !source.text.includes(quote) ||
        !original.text.includes(quote)
      )
        throw new Error("Не удалось подтвердить цитату для «" + name + "».");
      ids.add(source.id);
      kinds.add(original.kind);
    }
    if (name === "Что изменилось" && substantive && result === "Недостаточно данных" && !ids.size)
      throw new Error("Привяжите описание изменения к видимой строке кода.");
    if (
      name === "Качество реализации" &&
      result !== "Недостаточно данных" &&
      !(substantive ? ["Реализация", "Схема данных"] : ["Тест", "Документ", "Связь"]).some((kind) => kinds.has(kind))
    )
      throw new Error("Вывод о качестве требует ссылки на код или изменённый материал.");
    if (name === "Проверка поведения" && result === "Подтверждено" && !kinds.has("Тест"))
      throw new Error("Подтверждение проверки требует ссылки на изменённый тест.");
    summaries.add(conclusion.trim().toLowerCase());
    lines.push(
      name,
      result + " · " + conclusion.trim() + (ids.size ? " " + [...ids].map((id) => "[" + id + "]").join(" ") : ""),
    );
  }
  return lines;
}

export async function reviewChange(
  assessment: Assessment,
  connection: ModelConnection,
  signal?: AbortSignal,
): Promise<string[]> {
  const sources = excerpts(assessment.evidence);
  if (!sources.length) return ["Разбор ИИ недоступен. GitHub не предоставил текст для анализа."];
  const payload = JSON.stringify({
    subject: assessment.subject,
    revisions: assessment.revisions,
    facts: assessment.lines,
    sourceCount: assessment.evidence.length,
    sources,
  });
  const key = createHash("sha256")
    .update(JSON.stringify([2, connection.url, connection.model, instructions, payload]))
    .digest("hex");
  const result = await cachedReview(
    dataDirectory(),
    key,
    async () => {
      const timeout = AbortSignal.timeout(120_000);
      const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const messages = [
        { role: "system" as const, content: instructions },
        { role: "user" as const, content: payload },
      ];
      for (let attempt = 0; ; attempt++) {
        const answer = await complete(connection, messages, deadline);
        try {
          return validateReview(JSON.parse(answer), sources, assessment.evidence);
        } catch (error) {
          const problem = error instanceof SyntaxError ? "Ответ не является JSON." : (error as Error).message;
          if (attempt) throw new Error("Модель не подтвердила разбор. " + problem);
          messages.push({
            role: "user",
            content: "Исправь формат или основания выводов и верни полный JSON заново. " + problem,
          });
        }
      }
    },
    signal,
  );
  const shortened = sources.filter(
    (item) => item.text.length !== assessment.evidence.find((e) => e.id === item.id)!.text.length,
  ).length;
  return [
    "Разбор ИИ · " + connection.model + (result.cached ? " · из памяти" : " · сохранён"),
    ...result.lines,
    "Источников " +
      sources.length +
      "/" +
      assessment.evidence.length +
      (shortened ? ", сокращено " + shortened : "") +
      ".",
  ];
}
