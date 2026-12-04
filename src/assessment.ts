import { posix } from "node:path";
import type { Material } from "./material.ts";

export type Evidence = { id: string; kind: string; label: string; text: string; url: string };

export type Assessment = { lines: string[]; evidence: Evidence[] };

type DiffLine = { sign: "+" | "-"; line: number; text: string };

function diffLines(patch: string): DiffLine[] {
  const rows: DiffLine[] = [];
  let before = 0;
  let after = 0;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      continue;
    }
    if (text.startsWith("+")) rows.push({ sign: "+", line: after++, text: text.slice(1) });
    else if (text.startsWith("-")) rows.push({ sign: "-", line: before++, text: text.slice(1) });
    else if (text.startsWith(" ")) {
      before++;
      after++;
    }
  }

  return rows;
}

function fileKind(name: string): string {
  if (
    /(?:^|\/)(?:node_modules|vendor|dist|build|generated|__snapshots__)(?:\/|$)|(?:\.min\.(?:js|css)|\.snap|\.generated\.\w+)$|(?:^|\/)(?:[\w-]+\.lock|package-lock\.json|pnpm-lock\.yaml|go\.sum)$/i.test(
      name,
    )
  )
    return "Артефакт";
  if (
    /(?:^|\/)(?:__tests__|tests?|specs?|e2e|[^/]+-test)(?:\/|$)|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.\w+$|\.(?:test|spec)\.[^/]+$/i.test(
      name,
    )
  )
    return "Тест";
  if (/\.(?:mdx?|rst|adoc)$/i.test(name)) return "Документ";
  if (/(?:^|\/)(?:migrations?|schemas?|proto)(?:\/|$)|\.(?:proto|graphql|gql|sql|prisma)$/i.test(name))
    return "Схема данных";

  return "Реализация";
}

function narrative(text: string): string[] {
  let generatedSummary = false;

  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (/^#{1,2}\s/.test(line)) generatedSummary = /^#{1,2}\s+Summary by CodeRabbit/i.test(line);

      return (
        !!line &&
        !generatedSummary &&
        !/^(?:[-*]\s*)?\[ \]/.test(line) &&
        !/github\s+actions|github\.com\/[^/]+\/[^/]+\/actions\/|\.github\/(?:workflows|actions)\//i.test(line)
      );
    });
}

const rationale =
  /потому что|поэтому|чтобы|поскольку|вместо|выбра(?:н|ли)|решили|отказались|альтернатив|использован.{0,30}существующ|повторно использу|обратн\S* совместим|trade.?off|because|instead of|we chose|reuse existing|in order to|backward.compatib/i;

function decisions(lines: string[]): string[] {
  let section = false;
  const selected: string[] = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      section = /архитектур|обоснование|варианты|^#+\s*(?:решение|decision|rationale|trade.?offs?)\s*$/i.test(line);
    } else if (section || rationale.test(line)) selected.push(line);
  }

  return selected;
}

const assertion =
  /\b(?:expect\s*\(|assert(?:[.(]|_[\w]+\()|assert[A-Z]\w*\(|assert(?:_eq|_ne)?!\(|t\.(?:equal|ok|deepEqual)\()/;

function dependencies(rows: DiffLine[], sign: "+" | "-", path: string): Map<string, DiffLine> {
  const result = new Map<string, DiffLine>();
  let pattern = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\(\s*)["']([^"']+)["']/g;
  if (path.endsWith(".rs")) pattern = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:use\s+([\w:]+)\s*;|mod\s+(\w+)\s*;)/g;
  else if (/\.kts?$/.test(path)) pattern = /^\s*import\s+([\w.*]+)/g;
  else if (path.endsWith(".py")) pattern = /^\s*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+))/g;
  for (const row of rows) {
    if (row.sign !== sign || /^\s*(?:\/\/|\/\*|\*)/.test(row.text)) continue;
    for (const match of row.text.matchAll(pattern)) {
      const specifier = path.endsWith(".rs") && match[2] ? "mod " + match[2] : (match[1] ?? match[2]);
      result.set(specifier, row);
    }
  }

  return result;
}

function resolveTarget(source: string, specifier: string, names: Set<string>): string | undefined {
  if (source.endsWith(".rs") && specifier.startsWith("mod ")) {
    const root = /^(?:lib|main|mod)\.rs$/.test(posix.basename(source)) ? posix.dirname(source) : source.slice(0, -3);
    const target = posix.join(root, specifier.slice(4));
    const matches = [target + ".rs", target + "/mod.rs"].filter((path) => names.has(path));

    return matches.length === 1 ? matches[0] : undefined;
  }
  if (source.endsWith(".py")) {
    const relative = /^(\.+)([\w.]+)$/.exec(specifier);
    if (!relative) return;
    const target = posix.join(
      posix.dirname(source),
      "../".repeat(relative[1].length - 1),
      relative[2].replaceAll(".", "/"),
    );
    const matches = [target + ".py", target + "/__init__.py"].filter((path) => names.has(path));

    return matches.length === 1 ? matches[0] : undefined;
  }
  if (!specifier.startsWith(".")) return;
  const base = posix.normalize(posix.join(posix.dirname(source), specifier));
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".json"];
  const paths = [base, ...extensions.map((ext) => base + ext), ...extensions.map((ext) => base + "/index" + ext)];
  const matched = paths.filter((candidate) => names.has(candidate));

  return matched.length === 1 ? matched[0] : undefined;
}

export function assess(task: { key: string; title: string }, materials: Material[]): Assessment {
  const evidence: Evidence[] = [];
  const paths = new Set<string>();
  const schemas = new Set<string>();
  const folders = new Set<string>();
  const confirmed = new Set<string>();
  const changedImports = new Set<string>();
  const reasons: string[] = [];
  const findings: string[] = [];
  let plus = 0;
  let minus = 0;
  let unavailable = 0;
  let notReturned = 0;
  let assertions = 0;

  function cite(kind: string, label: string, text: string, url: string): string {
    const id = "E" + (evidence.length + 1);
    evidence.push({ id, kind, label, text, url });

    return id;
  }

  for (const material of materials) {
    const { repo, ref, files, meta } = material;
    const omitted = Math.max(0, meta.changed_files - files.length);
    notReturned += omitted;
    const notes = [{ body: meta.body, html_url: meta.html_url, user: meta.user }, ...material.notes];
    for (const note of notes) {
      const body = narrative(note.body ?? "").join("\n");
      if (!body) continue;
      const bot = note.user?.type === "Bot" || note.user?.login.endsWith("[bot]");
      const source =
        note.html_url === meta.html_url ? "описание изменения" : "комментарий " + (note.user?.login ?? "GitHub");
      const id = cite("Обсуждение", ref + " · " + source + (bot ? " (бот)" : ""), body, note.html_url);
      if (!bot) {
        for (const line of decisions(body.split("\n"))) reasons.push(`[${id}] ${line}`);
      }
    }

    const included = files.filter((file) => !/^\.github\/(actions|workflows)\//i.test(file.filename));
    const before = new Set(
      included.filter((file) => file.status !== "added").map((file) => file.previous_filename ?? file.filename),
    );
    const after = new Set(included.filter((file) => file.status !== "removed").map((file) => file.filename));
    for (const file of included) {
      const path = file.filename;
      const kind = fileKind(path);
      const qualified = repo + "/" + path;
      paths.add(qualified);
      plus += file.additions;
      minus += file.deletions;
      if (kind === "Артефакт") continue;
      if (kind === "Схема данных") schemas.add(qualified);
      if (kind === "Реализация" || kind === "Схема данных") {
        folders.add(repo + "/" + posix.dirname(path));
      }

      const rows = diffLines(file.patch ?? "");
      const added = rows.filter((row) => row.sign === "+");
      if (
        added.length < file.additions ||
        rows.length - added.length < file.deletions ||
        (!file.patch && file.status !== "renamed" && !file.additions && !file.deletions)
      )
        unavailable++;
      if (!rows.length) continue;
      const fileUrl = file.blob_url || meta.html_url + "/files";
      const fileId = cite(kind, ref + " " + path, file.patch!, fileUrl);
      if (kind === "Документ") {
        if (/(?:^|\/)(?:adr|decisions?|architecture)(?:\/|\.|$)/i.test(path)) {
          for (const row of added.filter((item) => rationale.test(item.text)))
            reasons.push(`[${fileId}] ${row.text.trim()}`);
        }
        continue;
      }
      if (kind === "Тест" && added.some((row) => assertion.test(row.text))) {
        assertions++;
      }
      if (kind === "Реализация") {
        const silent = added.find((row) => /\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}/.test(row.text));
        if (silent)
          findings.push(
            `[${fileId}] Пустой обработчик исключения в ${path}, строка ${silent.line}. Проверьте, как вызывающий код узнаёт о сбое.`,
          );
      }
      if (kind === "Схема данных") {
        const drop = added.find((row) =>
          /^\s*(?:DROP (?:TABLE|COLUMN)\b|ALTER TABLE\b.*\bDROP COLUMN\b)/i.test(row.text),
        );
        if (drop)
          findings.push(
            `[${fileId}] Удаление структуры данных в ${path}, строка ${drop.line}. Проверьте миграцию старых данных и порядок обновления потребителей.`,
          );
      }
      if (!/\.(?:[cm]?[jt]sx?|vue|svelte|rs|kts?|py)$/i.test(path)) continue;
      const oldDeps = dependencies(rows, "-", file.previous_filename ?? path);
      const newDeps = dependencies(rows, "+", path);
      for (const sign of ["+", "-"] as const) {
        const deps = sign === "+" ? newDeps : oldDeps;
        const other = sign === "+" ? oldDeps : newDeps;
        const source = sign === "-" ? (file.previous_filename ?? path) : path;
        for (const [specifier, line] of deps) {
          if (other.has(specifier)) continue;
          changedImports.add(`${sign} ${repo}/${source} → ${specifier}`);
          const target = resolveTarget(source, specifier, sign === "+" ? after : before);
          if (!target) continue;
          confirmed.add(`${sign} ${repo}/${source} → ${target}`);
          const sha = sign === "+" ? meta.head.sha : meta.base.sha;
          const anchor =
            meta.html_url.split(/\/(?:pull|compare|commit|tree)\//)[0] +
            "/blob/" +
            sha +
            "/" +
            source.split("/").map(encodeURIComponent).join("/") +
            "#L" +
            line.line;
          cite("Связь", ref + " " + source + " → " + target, sign + " " + line.text.trim(), anchor);
        }
      }
    }
  }

  const areas = [...folders].map((folder) => folder.slice(folder.indexOf("/") + 1)).sort();
  const reason = reasons.find((line) => /[а-яё]{3}/i.test(line));
  const shortReason = reason
    ? reason.slice(0, 170)
    : reasons.length
      ? "Обоснование есть в исходных материалах."
      : "В материалах не нашлось объяснения выбора.";
  const risk = findings[0]?.split(". ")[0];
  const headline = materials
    .map((item) => item.meta.title.trim())
    .find((title) => /[а-яё]{3}/i.test(title) && title !== task.key);
  const delta = materials.some((item) => item.unknownLineCounts)
    ? "Объём строк неизвестен."
    : "+" + plus + " / -" + minus + " строк.";
  const lines = [
    task.key,
    "Что изменилось",
    (headline ? headline.slice(0, 120) + ". " : "") +
      "Файлов " +
      paths.size +
      " · " +
      delta +
      (areas.length
        ? " Где: " + areas.slice(0, 2).join(", ") + (areas.length > 2 ? " и ещё " + (areas.length - 2) : "") + "."
        : ""),
    "Сложность",
    (folders.size > 1
      ? "Правки в нескольких частях проекта (" + folders.size + " каталогов)."
      : folders.size
        ? "Правки кода в одном каталоге."
        : "Правок кода в доступных файлах не видно.") +
      " Изменений подключений: " +
      changedImports.size +
      ", из них между изменёнными файлами: " +
      confirmed.size +
      "." +
      (schemas.size ? " Меняется структура данных." : ""),
    "Решение",
    shortReason,
    "Качество",
    risk
      ? risk + "."
      : assertions
        ? "Добавлены проверки в тестах. Файлов с такими проверками: " + assertions + ". Результат запуска неизвестен."
        : "В изменениях не видно новых проверок поведения. Для вывода о качестве нужно прочитать код.",
  ];
  if (unavailable || notReturned)
    lines.push(
      "Полнота",
      "Неполный текст изменений у " + unavailable + " файлов. Не получено файлов: " + notReturned + ".",
    );
  lines.push(...materials.flatMap((item) => (item.limitation ? [item.limitation] : [])));

  return { lines, evidence };
}
