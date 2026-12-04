import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assess } from "./assessment.ts";
import { branchId, sameLogin } from "./domain.ts";
import type { Branch, Commit, Snapshot } from "./domain.ts";
import { collectMaterial } from "./material.ts";
import { comparisonPeriods } from "./member.ts";
import type { MemberWork, MemberHistory } from "./member.ts";
import { complete } from "./model-api.ts";
import type { ModelConnection } from "./model-api.ts";
import { cachedReview } from "./review-cache.ts";
import { dataDirectory } from "./settings.ts";

const rubric = readFileSync(new URL("./member-matrix.md", import.meta.url), "utf8");
const levels = ["Junior", "Middle", "Senior"];
const criteria = { scope: "Масштаб", design: "Связи", reliability: "Надёжность" };
type Band = "now" | "previous";
export type Sample = { band: Band; branch: Branch; commit: Commit };
export type ProfileSource = {
  id: string;
  band: Band;
  task: string;
  repo: string;
  sha: string;
  label: string;
  text: string;
};

export function sampleCommits(
  work: MemberWork,
  person: string,
  period: { start: number; end: number },
  band: Band,
): Sample[] {
  const seen = new Set<string>();
  const samples: Sample[] = [];
  const topics = [...work.topics].sort(
    (a, b) =>
      Number(a.branch.state === "Основная") - Number(b.branch.state === "Основная") || b.latest.localeCompare(a.latest),
  );
  for (const { branch } of topics) {
    const commit = branch.commits
      .filter((c) => {
        const date = Date.parse(c.committedDate);
        return (
          c.authors.length === 1 &&
          sameLogin(c.authors[0], person) &&
          date >= period.start &&
          date <= period.end &&
          !seen.has(branch.repo + "/" + c.oid)
        );
      })
      .sort((a, b) => b.committedDate.localeCompare(a.committedDate) || a.oid.localeCompare(b.oid))[0];
    if (!commit) continue;
    // A copy in the default branch cannot provide evidence of a second task.
    for (const included of branch.commits) seen.add(branch.repo + "/" + included.oid);
    samples.push({ band, branch, commit });
    if (samples.length === 3) break;
  }

  return samples;
}

type Supported = { text: string; refs: ProfileSource[] };

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Нужен объект по шаблону профиля.");

  return raw as Record<string, unknown>;
}

function supported(raw: unknown, sources: ProfileSource[], both = false): Supported | undefined {
  if (raw === null) return;
  const { text, citations } = record(raw);
  if (
    typeof text !== "string" ||
    !/[а-яё]{2}/i.test(text) ||
    text.length > 180 ||
    /\p{Cc}/u.test(text) ||
    !Array.isArray(citations) ||
    !citations.length ||
    citations.length > 2
  )
    throw new Error("Для каждого наблюдения нужен короткий вывод и цитата.");
  const refs = citations.map((c) => {
    const { id, quote } = record(c);
    const ref = sources.find((s) => s.id === id);
    if (
      !ref ||
      typeof quote !== "string" ||
      quote.trim().length < 4 ||
      quote.length > 200 ||
      !ref.text.split("\n").some((l) => /^[+-]/.test(l) && l.includes(quote))
    )
      throw new Error("Цитата не найдена в изменённой строке.");
    return ref;
  });
  const bands = new Set(refs.map((s) => s.band));
  if (!bands.has("now") || bands.has("previous") !== both)
    throw new Error("Используйте источники соответствующих периодов.");

  return { text: text.trim(), refs };
}

function cited(value: Supported): string {
  const labels = [...new Set(value.refs.map((s) => s.repo + "@" + s.sha.slice(0, 8)))];
  return value.text + " [" + labels.join(", ") + "]";
}

export function profileLines(raw: unknown, sources: ProfileSource[]): string[] {
  const result = record(raw);
  const focus = supported(result.focus, sources);
  if (!focus) throw new Error("Укажите подтверждённое направление работы по текущему коду.");
  const strength = supported(result.strength, sources);
  const growth = supported(result.growth, sources);
  const change = supported(result.change, sources, true);
  const ratings = record(result.ratings);
  const axes: { axis: string; rank: number; value: Supported }[] = [];
  for (const [key, axis] of Object.entries(criteria)) {
    const value = supported(ratings[key], sources);
    if (!value) continue;
    const rank = levels.indexOf(String(record(ratings[key]).level));
    if (rank < 0) throw new Error("Неизвестный грейд.");
    axes.push({ axis, rank, value });
  }
  const observations = axes.flatMap(({ axis, rank, value }) => value.refs.map((ref) => ({ axis, rank, ref })));
  let gradeRank = -1;
  for (const a of observations) {
    for (const b of observations) {
      const sameCommit = a.ref.repo === b.ref.repo && a.ref.sha === b.ref.sha;
      if (a.axis === b.axis || a.ref.task === b.ref.task || sameCommit) continue;
      gradeRank = Math.max(gradeRank, Math.min(a.rank, b.rank));
    }
  }
  const grade = levels[gradeRank] ?? "мало подтверждений по разным задачам";

  return [
    "Чем занимается · " + cited(focus),
    "Сильная сторона · " + (strength ? cited(strength) : "в выборке мало оснований для вывода."),
    "Что улучшить · " + (growth ? cited(growth) : "конкретный риск в этой выборке не подтверждён."),
    "Ориентир по грейду · " + grade + ".",
    ...(change ? ["Характер задач · " + cited(change)] : []),
    ...axes.map((a) => a.axis + " · " + levels[a.rank] + " · " + cited(a.value)),
    "Выборка · личных коммитов сейчас: " +
      new Set(sources.filter((s) => s.band === "now").map((s) => s.repo + "/" + s.sha)).size +
      ", раньше: " +
      new Set(sources.filter((s) => s.band === "previous").map((s) => s.repo + "/" + s.sha)).size +
      ".",
  ];
}

export async function reviewMember(
  snapshot: Snapshot,
  person: string,
  work: MemberWork,
  history: MemberHistory | undefined,
  connection: ModelConnection,
  signal: AbortSignal,
  readMaterial: typeof collectMaterial = collectMaterial,
): Promise<string[]> {
  const now = sampleCommits(work, person, snapshot, "now");
  if (!now.length) return ["Для оценки сильных сторон, зон роста и грейда за период нет отдельных авторских коммитов."];
  const before =
    history && !snapshot.warnings.length && !history.skippedProjects.length && history.comparableHistory
      ? sampleCommits(history.before, person, comparisonPeriods(snapshot).previous, "previous")
      : [];
  const samples = [...now, ...before];
  const identity = samples.map(({ band, branch, commit }) => [band, branchId(branch), branch.title, commit.oid]);
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        "profile-v1",
        snapshot.org,
        person.toLowerCase(),
        snapshot.end - snapshot.start,
        connection.url,
        connection.model,
        rubric,
        identity,
      ]),
    )
    .digest("hex");
  const result = await cachedReview(
    dataDirectory(),
    key,
    async () => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(115_000)]);
      const sources: ProfileSource[] = [];
      for (const { band, branch, commit } of samples) {
        const material = await readMaterial(snapshot.org, branch, commit, deadline);
        if (material.mergeCommit) continue;
        const assessment = assess({ kind: "Коммит", key: commit.oid, title: commit.messageHeadline }, [material]);
        const evidence = assessment.evidence.filter((e) =>
          ["Реализация", "Тест", "Схема данных", "Документ"].includes(e.kind),
        );
        const firstKinds = [...new Set(evidence.map((e) => e.kind))].map(
          (kind) => evidence.find((e) => e.kind === kind)!,
        );
        for (const e of [...new Set([...firstKinds, ...evidence])].slice(0, 4)) {
          const text = e.text
            .split("\n")
            .filter((l) => /^[+-]/.test(l))
            .join("\n")
            .slice(0, 1400);
          if (!text.trim()) continue;
          sources.push({
            id: "S" + (sources.length + 1),
            band,
            task: branchId(branch),
            repo: branch.repo,
            sha: commit.oid,
            label: e.label,
            text,
          });
        }
      }
      if (!sources.some((s) => s.band === "now"))
        return ["В доступных личных коммитах нет текста изменений для оценки навыков."];
      const payload = { tasks: samples.map((s) => ({ task: branchId(s.branch), title: s.branch.title })), sources };
      const messages = [
        { role: "system" as const, content: rubric },
        { role: "user" as const, content: JSON.stringify(payload) },
      ];
      for (let i = 0; ; i++) {
        const response = await complete(connection, messages, deadline);
        try {
          return profileLines(JSON.parse(response), sources);
        } catch (error) {
          if (i) throw new Error("Модель не подтвердила оценку личными изменениями.");
          messages.push({
            role: "user",
            content:
              "Исправь JSON и подтверждения: " +
              (error instanceof SyntaxError ? "нужен JSON" : (error as Error).message),
          });
        }
      }
    },
    signal,
  );

  return result.lines;
}
