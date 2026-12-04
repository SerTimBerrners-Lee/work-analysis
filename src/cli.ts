import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { collect } from "./github.ts";
import type { Options } from "./github.ts";
import { analyze } from "./metrics.ts";
import type { Report } from "./metrics.ts";
import { clean, panel, shorten, stamp, tabs } from "./view.ts";
import type { Row, Selection, Tab } from "./view.ts";
import { collectTask } from "./tasks.ts";
import type { Task } from "./tasks.ts";
import { assess } from "./assessment.ts";
import type { Assessment } from "./assessment.ts";
import { reviewTask } from "./architecture-review.ts";

const help = `GitHub Team TUI · Личное рабочее место для разбора задач

  npm start -- [--org pksep] [--days 30] [--team SLUG | --members LOGIN,LOGIN] [--report]
  npm start -- --task ERP-959 [--days 30] [--ai]

  --days     Период за последние 1…365 суток. По умолчанию 30.
  --team     Состав GitHub-команды для вкладки «Участники».
  --members  Явно заданные логины для той же вкладки, включая людей без событий.
  --report   Текстовый отчёт. При перенаправлении вывода включается автоматически.
  --task     Разбор задачи в выбранном периоде. Принимает ключ задачи или repo#PR.
  --ai       Дополнить разбор оценкой через настроенный сервис модели.

  Для доступа используется действующая авторизация gh на github.com.
  1…5 вкладки · ↑↓ выбор · PgUp/PgDn листать · Enter детали · Esc назад
  / поиск · p период 7/30/90 дней · r обновить · ? обозначения · q выход`;

type Config = Options & { report: boolean; task: string | null; ai: boolean };

function options(args: string[]): Config {
  const parsed: Config = { org: "pksep", days: 30, team: null, members: null, report: false, task: null, ai: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--report") { parsed.report = true; continue; }
    if (flag === "--ai") { parsed.ai = true; continue; }
    if (!["--org", "--days", "--team", "--members", "--task"].includes(flag)) throw new Error("Неизвестный параметр " + flag);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error("Укажите значение " + flag);
    if (flag === "--task") parsed.task = value;
    else if (flag === "--days") {
      parsed.days = Number(value);
      if (!Number.isInteger(parsed.days) || parsed.days < 1 || parsed.days > 365) throw new Error("--days допускает целое число от 1 до 365.");
    } else if (flag === "--members") {
      const logins = value.split(",").map(login => login.trim());
      if (!logins.every(login => /^[a-z\d][a-z\d-]*$/i.test(login))) throw new Error("Укажите GitHub-логины через запятую.");
      parsed.members = [...new Set(logins)];
    } else {
      if (!/^[a-z\d][a-z\d-]*$/i.test(value)) throw new Error("Недопустимое значение " + flag);
      if (flag === "--org") parsed.org = value;
      else parsed.team = value;
    }
  }
  if (parsed.team && parsed.members) throw new Error("Выберите один фильтр состава: --team или --members.");
  if (parsed.ai && !parsed.task) throw new Error("--ai применяется вместе с --task. В панели откройте задачу и нажмите a.");

  return parsed;
}

const legend = [
  "PR означает запрос на слияние изменений. PR+ показывает открытия за период.",
  "Слито означает PR автора, принятые за период. Слить их мог другой человек.",
  "Ревью считает отправленные ревью чужих PR от аккаунтов пользователей.",
  "Несколько отправленных ревью одного PR учитываются по отдельности.",
  "Без ревью: открытый PR вне черновика без отправленного ревью другого пользователя.",
  "Возраст PR отсчитывается от открытия, включая время в черновике.",
  "Задачи объединяют PR по ключу из ветки и названия или общей закрываемой GitHub issue.",
  "Enter на задаче загружает изменения и обсуждение. Клавиша a запрашивает разбор у настроенной модели.",
  "Коммиты: история основной ветки репозитория по дате коммита, включая слияния.",
  "В истории коммита учитывается основной автор. Привязка к логину может отсутствовать.",
  "Issues* означает открытые сейчас задачи GitHub. ¹ В деталях указан автор задачи.",
  "Закрытия задач считаются по последней дате закрытия. Источник задач: GitHub Issues.",
  "Вкладка участников показывает логины с событиями или открытой работой.",
  "Фильтр команды применяется к участникам. Сводка и проекты охватывают организацию.",
  "Даты отображаются в часовом поясе компьютера. Очередь актуальна на момент сбора.",
];

function textReport(report: Report): string {
  const { snapshot } = report;
  const lines = [`GitHub · ${snapshot.org} · ${stamp(snapshot.start)} → ${stamp(snapshot.end)}`];
  for (const tab of tabs) {
    const view = panel(tab, report, 120);
    lines.push("", tab, view.header, ...view.rows.map(row => clean(row.text)));
  }

  return lines.join("\n");
}

async function interactive(config: Options): Promise<void> {
  const input = process.stdin;
  const output = process.stdout;
  const esc = "\x1b[";
  let tab: Tab = "Задачи";
  let selection: Selection | undefined;
  let detail: Row | undefined;
  let search = "";
  let editing = false;
  let index = 0;
  let top = 0;
  let sourceIndex = 0;
  let sourceSearch = "";
  let helpOpen = false;
  let report: Report | undefined;
  let rows: Row[] = [];
  let height = 12;
  let busy = false;
  let message = "";
  type Reader = { title: string; lines: string[]; offset: number; assessment?: Assessment; loading: boolean;
    controller: AbortController; sourceInput?: string; source?: { lines: string[]; savedOffset: number } };
  let reader: Reader | undefined;
  const roster = config.team ? "команда " + config.team : config.members ? "по списку" : "все участники";

  async function openTask(task: Task): Promise<void> {
    const current: Reader = { title: task.key, lines: ["Загрузка изменений и обсуждения…"], offset: 0,
      loading: true, controller: new AbortController() };
    reader = current;
    draw();
    try {
      const material = await collectTask(config.org, task, current.controller.signal);
      current.assessment = assess(task, material);
      current.lines = current.assessment.lines;
    } catch (error) {
      current.lines = ["Разбор недоступен. " + (error instanceof Error ? error.message : String(error))];
    } finally {
      current.loading = false;
      if (reader === current) draw();
    }
  }

  async function requestReview(current: Reader): Promise<void> {
    if (!current.assessment || current.loading) return;
    current.loading = true;
    current.offset = 0;
    current.lines = ["Модель анализирует материалы задачи…", "", ...current.assessment.lines];
    draw();
    try {
      const findings = await reviewTask(current.assessment, current.controller.signal);
      current.lines = [...findings, ...current.assessment.lines];
    } catch (error) {
      current.lines = [error instanceof Error ? error.message : String(error), "", ...current.assessment.lines];
    } finally {
      current.loading = false;
      if (reader === current) draw();
    }
  }

  function draw(): void {
    const width = Math.max(12, (output.columns || 100) - 1);
    const limit = Math.max(1, (output.rows || 30) - 7);
    const scope = report ? `${stamp(report.snapshot.start)} → ${stamp(report.snapshot.end)}` : "Подключение к GitHub";
    const display = (text: string): string => shorten(text, width);
    const lines = [
      esc + "1;36m" + display(`GitHub  /  ${config.org}    ${scope}`) + esc + "0m",
      display(tabs.map((value, i) => value === tab ? `[${i + 1} ${value}]` : `${i + 1} ${value}`).join("   ")),
    ];
    if (reader) {
      const wrapped = (reader.source?.lines ?? reader.lines).flatMap(line => {
        const chars = Array.from(clean(line));
        const chunks = Math.max(1, Math.ceil(chars.length / width));

        return Array.from({ length: chunks }, (_, i) => chars.slice(i * width, (i + 1) * width).join(""));
      });
      height = limit;
      reader.offset = Math.max(0, Math.min(reader.offset, wrapped.length - limit));
      const hint = reader.sourceInput !== undefined ? "Номер источника E" + reader.sourceInput + "▏   Enter открыть   Esc отмена" :
        reader.source ? "↑↓ PgUp/PgDn листать   Esc к разбору" : "↑↓ PgDn  d решения  k качество  e источник  a оценка ИИ  Esc назад";
      lines.push(display(reader.title), ...wrapped.slice(reader.offset, reader.offset + limit),
        display(`${reader.offset + 1}/${wrapped.length}  ${hint}`));
      output.write(esc + "H" + lines.map(line => esc + "2K" + line).join("\r\n") + esc + "J");

      return;
    }
    const view = report ? panel(tab, report, width, selection) : { header: "", rows: [] };
    rows = search ? view.rows.filter(row => clean(row.text).toLowerCase().includes(search.toLowerCase())) : view.rows;
    index = Math.max(0, Math.min(rows.length - 1, index));
    height = limit;
    top = Math.max(0, Math.min(top, Math.max(0, rows.length - limit)));
    if (index < top) top = index;
    if (index >= top + limit) top = index - limit + 1;
    const title = helpOpen ? "Обозначения" : detail ? "Запись GitHub" : view.header;
    lines.push(esc + "1m" + display("  " + title) + esc + "0m");
    if (helpOpen || detail) {
      const body = helpOpen ? legend : [detail!.title ?? detail!.text, "", detail!.url ?? ""];
      const wrapped = body.flatMap(line => {
        const chars = Array.from(clean(line));
        const count = Math.max(1, Math.ceil(chars.length / width));

        return Array.from({ length: count }, (_, n) => chars.slice(n * width, (n + 1) * width).join(""));
      });
      lines.push(...wrapped.slice(0, limit));
    } else if (rows.length) {
      for (let i = top; i < Math.min(rows.length, top + limit); i++) {
        const line = display((i === index ? "› " : "  ") + rows[i].text);
        lines.push(i === index ? esc + "7m" + line + esc + "0m" : line);
      }
    } else {
      lines.push(!report ? " " : "  По выбранным условиям записей нет.");
    }
    lines.push(display(message || (editing ? "Поиск › " + search + "▏" :
      [tab === "Участники" ? roster : "", search ? "Фильтр: " + search : "", rows.length ? `${index + 1}/${rows.length}` : ""].filter(Boolean).join("   "))));
    lines.push(display(helpOpen || detail ? "Esc назад   q выход" :
      "1…5 вкладки  ↑↓  Enter детали  / поиск  p период  r обновить  ? помощь  q выход"));
    // Disable automatic wrapping so wide glyphs at a terminal edge do not shift the footer.
    output.write(esc + "H" + lines.map(line => esc + "2K" + line).join("\r\n") + esc + "J");
  }

  async function refresh(days: number): Promise<void> {
    if (busy) return;
    busy = true;
    message = "Загрузка данных GitHub…";
    draw();
    try {
      const snapshot = await collect({ ...config, days }, value => { message = value; draw(); });
      report = analyze(snapshot);
      config.days = days;
      if (selection && !(selection.type === "Проекты" ? report.projects : report.people).has(selection.name)) selection = undefined;
      message = "";
    } catch (error) {
      message = "Сбор не завершён: " + (error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      draw();
    }
  }

  function reset(): void {
    index = 0;
    top = 0;
    search = "";
    editing = false;
    detail = undefined;
    helpOpen = false;
  }

  function close(): void {
    input.setRawMode(false);
    output.write(esc + "?7h" + esc + "?25h" + esc + "?1049l");
  }

  function keypress(char: string | undefined, key: Key): void {
    if ((key.ctrl && key.name === "c") || (!editing && char === "q")) process.exit(0);
    if (reader) {
      if (reader.sourceInput !== undefined) {
        if (key.name === "escape") delete reader.sourceInput;
        else if (key.name === "backspace") reader.sourceInput = reader.sourceInput.slice(0, -1);
        else if (char && /^\d$/.test(char)) reader.sourceInput = (reader.sourceInput + char).slice(0, 7);
        else if (key.name === "return") {
          const item = reader.assessment?.evidence.find(source => source.id === "E" + reader!.sourceInput);
          if (item) {
            reader.source = { lines: [item.id + " · " + item.label, item.url, "", ...item.text.split("\n")], savedOffset: reader.offset };
            reader.offset = 0;
            delete reader.sourceInput;
          }
        }
      } else if (key.name === "escape" && reader.source) {
        reader.offset = reader.source.savedOffset;
        delete reader.source;
      } else if (key.name === "escape") { reader.controller.abort(); reader = undefined; }
      else if (key.name === "up") reader.offset--;
      else if (key.name === "down") reader.offset++;
      else if (key.name === "pageup") reader.offset -= height;
      else if (key.name === "pagedown") reader.offset += height;
      else if (key.name === "home") reader.offset = 0;
      else if (key.name === "end") reader.offset = Number.MAX_SAFE_INTEGER;
      else if (!reader.source && reader.assessment && !reader.loading) {
        if (char === "a") void requestReview(reader);
        else if (char === "e") reader.sourceInput = "";
        else if (char === "d" || char === "k") {
          const start = reader.lines.findIndex(line => char === "k" ? line.startsWith("Качество реализации ·") :
            line.startsWith("Архитектурный выбор ·") || line.startsWith("Архитектурные решения ·"));
          const width = Math.max(12, (output.columns || 100) - 1);
          if (start >= 0) reader.offset = reader.lines.slice(0, start).reduce((sum, line) =>
            sum + Math.max(1, Math.ceil(Array.from(clean(line)).length / width)), 0);
        }
      }
    } else if (key.name === "escape") {
      if (helpOpen) helpOpen = false;
      else if (detail) detail = undefined;
      else if (editing || search) { search = ""; editing = false; }
      else if (selection) { selection = undefined; reset(); index = sourceIndex; search = sourceSearch; }
    } else if (helpOpen || detail) {
      if (key.name === "return" || char === "?") { detail = undefined; helpOpen = false; }
    } else if (editing) {
      if (key.name === "return") editing = false;
      else if (key.name === "backspace") search = Array.from(search).slice(0, -1).join("");
      else if (char && !key.ctrl && !key.meta && clean(char) === char) search += char;
      index = 0;
    } else if (char && /^[1-5]$/.test(char)) {
      tab = tabs[Number(char) - 1]; selection = undefined; reset();
    } else if (char === "r") void refresh(config.days);
    else if (char === "p") void refresh([7, 30, 90].find(days => days > config.days) ?? 7);
    else if (char === "?") helpOpen = true;
    else if (char === "/") { editing = true; if (!busy) message = ""; }
    else if (key.name === "up") index--;
    else if (key.name === "down") index++;
    else if (key.name === "pageup") index -= height;
    else if (key.name === "pagedown") index += height;
    else if (key.name === "home") index = 0;
    else if (key.name === "end") index = rows.length - 1;
    else if (key.name === "return") {
      const row = rows[index];
      if (row?.task) {
        const task = report?.tasks.find(item => item.key === row.task);
        if (task) void openTask(task);
      } else if (row?.key) { sourceIndex = index; sourceSearch = search; selection = row.key; reset(); }
      else if (row?.url) detail = row;
    }
    draw();
  }

  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  input.on("keypress", keypress);
  process.once("exit", close);
  process.once("SIGTERM", () => process.exit(0));
  output.on("resize", draw);
  output.write(esc + "?1049h" + esc + "?25l" + esc + "?7l");
  await refresh(config.days);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { console.log(help); return; }
  const config = options(args);
  if (config.task || config.report || !process.stdin.isTTY || !process.stdout.isTTY) {
    const snapshot = await collect(config, () => {}, !!config.task);
    const report = analyze(snapshot);
    if (config.task) {
      const key = config.task.toLowerCase();
      const task = report.tasks.find(item => item.key.toLowerCase() === key ||
        item.pulls.some(part => (part.repo + "#" + part.pull.number).toLowerCase() === key));
      if (!task) throw new Error("Задача отсутствует в снимке. Проверьте ключ и период --days.");
      const assessment = assess(task, await collectTask(config.org, task));
      console.log(assessment.lines.map(clean).join("\n"));
      if (config.ai) console.log((await reviewTask(assessment)).map(clean).join("\n"));
    } else console.log(textReport(report));

    return;
  }

  await interactive(config);
}

main().catch((error: Error) => {
  console.error(clean(error.message));
  process.exitCode = 1;
});
