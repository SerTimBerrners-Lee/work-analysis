import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { collect } from "./github.ts";
import type { Options, LoadProgress } from "./github.ts";
import { analyze } from "./metrics.ts";
import type { Report } from "./metrics.ts";
import { clean, panel, stamp, tabs } from "./view.ts";
import type { Row, Selection, Tab } from "./view.ts";
import { collectTask } from "./tasks.ts";
import type { Task } from "./tasks.ts";
import { assess } from "./assessment.ts";
import type { Assessment } from "./assessment.ts";
import { reviewTask } from "./architecture-review.ts";
import { cellWidth, changedLines, Surface, wrapLine } from "./terminal.ts";
import type { Tone } from "./terminal.ts";
import { activityGraph, chrome, layout, loadingPane, taskPreview } from "./workspace.ts";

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
  1…5 или Tab/Shift+Tab разделы · ↑↓ выбор · PgUp/PgDn листать · Enter детали · Esc назад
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
  "Tab и Shift+Tab переключают разделы. Клавиша c переключает цветной и монохромный режимы.",
  "Шкала загрузки считает полностью загруженные репозитории или PR. При ожидании ответа модели движется индикатор.",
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
  let loading: LoadProgress | undefined;
  let graph = "";
  let previous: string[] = [];
  let previousWidth = 0;
  let overlayOffset = 0;
  let timer: NodeJS.Timeout | undefined;
  let tick = 0;
  let color = !process.env.NO_COLOR;
  let taskMetrics: number[] = [];
  type Reader = { title: string; lines: string[]; offset: number; assessment?: Assessment; loading: boolean;
    controller: AbortController; progress?: LoadProgress; error?: string; sourceInput?: string; source?: { lines: string[]; savedOffset: number };
    cache?: { input: string[]; width: number; text: string[]; starts: number[] } };
  let reader: Reader | undefined;
  const roster = config.team ? "команда " + config.team : config.members ? "по списку" : "все участники";

  async function openTask(task: Task): Promise<void> {
    const current: Reader = { title: task.key, lines: [], offset: 0, loading: true, controller: new AbortController(),
      progress: { label: "Изменения PR", completed: 0, total: task.pulls.length, active: [] } };
    reader = current;
    draw();
    try {
      const material = await collectTask(config.org, task, current.controller.signal, value => {
        current.progress = value;
        if (reader === current) draw();
      });
      current.assessment = assess(task, material);
      current.lines = current.assessment.lines;
    } catch (error) {
      current.error = "Разбор недоступен. " + (error instanceof Error ? error.message : String(error));
      current.lines = [current.error];
    } finally {
      current.loading = false;
      current.progress = undefined;
      if (reader === current) draw();
    }
  }

  async function requestReview(current: Reader): Promise<void> {
    if (!current.assessment || current.loading) return;
    current.loading = true;
    current.error = undefined;
    current.progress = { label: "Ожидание модели", completed: 0, total: null, active: [current.title] };
    current.offset = 0;
    current.lines = ["Модель анализирует материалы задачи…", "", ...current.assessment.lines];
    draw();
    try {
      const findings = await reviewTask(current.assessment, current.controller.signal);
      current.lines = [...findings, ...current.assessment.lines];
    } catch (error) {
      current.error = error instanceof Error ? error.message : String(error);
      current.lines = [current.error, "", ...current.assessment.lines];
    } finally {
      current.loading = false;
      current.progress = undefined;
      if (reader === current) draw();
    }
  }

  function paint(screen: Surface): void {
    const lines = screen.lines(color);
    const resized = screen.width !== previousWidth || lines.length !== previous.length;
    const frame = changedLines(previous, lines, resized);
    if (frame) output.write(frame);
    previous = lines;
    previousWidth = screen.width;
  }

  function readerText(current: Reader, width: number): NonNullable<Reader["cache"]> {
    const input = current.source?.lines ?? current.lines;
    if (current.cache?.input === input && current.cache.width === width) return current.cache;
    const text: string[] = [];
    const starts: number[] = [];
    for (const line of input) {
      starts.push(text.length);
      for (const part of wrapLine(line, width)) text.push(part);
    }
    current.cache = { input, width, text, starts };

    return current.cache;
  }

  function draw(): void {
    const width = Math.max(1, output.columns || 100);
    const lines = Math.max(1, output.rows || 30);
    const screen = new Surface(width, lines);
    const progress = reader?.progress ?? loading;
    if (progress?.total === null && !timer) {
      timer = setInterval(() => { tick++; draw(); }, 180);
      timer.unref();
    } else if (progress?.total !== null && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (width < 36 || lines < 9) {
      screen.put(0, 0, "GitHub Team TUI", "brand");
      screen.put(0, 1, "Расширьте окно до 36 × 9", "quiet");
      screen.put(0, 2, "q выход", "lilac");
      paint(screen);

      return;
    }

    const listing = tab === "Задачи" && !reader && !selection && !helpOpen && !detail;
    const regions = layout(width, lines, listing && !!report);
    const { main, body } = regions;
    height = body.h;
    const overlay = helpOpen || !!detail;
    const title = reader ? reader.title : helpOpen ? "Справка" : detail ? "Запись GitHub" : selection?.name ?? tab;
    const centerLoading = !!progress && !overlay && (reader ? reader.loading && !reader.assessment : !report);
    const searchText = (editing ? "/ " : "Фильтр · ") + search + (editing ? "▏" : "");
    const hint = reader?.sourceInput !== undefined ? "Enter открыть  Esc отмена" :
      reader?.source ? "↑↓ листать  PgDn страница  Esc к разбору  q выход" :
      reader ? "↑↓ листать  d решения  k качество  e источник  a оценка  Esc назад  q выход" :
      overlay ? "↑↓ листать  Esc назад  q выход" :
      editing ? "Enter применить  Esc очистить  ↑↓ выбор" :
      "Enter открыть  / поиск  ⇥ раздел  p период  r обновить  ? справка  q выход";
    chrome(screen, regions, { org: config.org, days: config.days, tab, title, report, graph,
      progress: centerLoading ? undefined : progress, error: reader?.error ?? message,
      notice: reader?.sourceInput !== undefined ? "Источник E" + reader.sourceInput + "▏" :
        centerLoading && !report ? "◉ github.com/" + config.org :
        !reader && !overlay && (editing || search) ? searchText : undefined, hints: hint, tick });

    if (centerLoading && progress) {
      loadingPane(screen, body, progress, tick);
    } else if (reader || overlay) {
      const wrapped = reader ? readerText(reader, body.w).text :
        (helpOpen ? legend : [detail!.title ?? detail!.text, "", detail!.url ?? ""]).flatMap(line => wrapLine(line, body.w));
      const offset = Math.max(0, Math.min(reader?.offset ?? overlayOffset, wrapped.length - body.h));
      if (reader) reader.offset = offset;
      else overlayOffset = offset;
      const label = reader ? reader.source ? "Исходный материал" : "Разбор задачи" : helpOpen ? "Обозначения" : "Источник";
      screen.put(body.x, main.y + 1, label, "quiet", body.w);
      screen.put(body.x + Math.max(0, body.w - 14), main.y + 1, (offset + 1) + " / " + wrapped.length, "faint", 14);
      for (const [i, line] of wrapped.slice(offset, offset + body.h).entries()) {
        let tone: Tone = "text";
        if (reader?.source && line.startsWith("+")) tone = "mint";
        else if (reader?.source && line.startsWith("-")) tone = "danger";
        else if (/^(Архитектур|Качество|Сложность|Полнота данных|Материалы задачи|Источники|@@)/.test(line)) tone = "lilac";
        else if (/^\[E\d+\]/.test(line)) tone = "quiet";
        screen.put(body.x, body.y + i, line, tone, body.w);
      }
    } else {
      const view = report ? panel(tab, report, body.w, selection) : { header: "", rows: [] };
      rows = search ? view.rows.filter(row => clean(row.text).toLowerCase().includes(search.toLowerCase())) : view.rows;
      index = Math.max(0, Math.min(rows.length - 1, index));
      top = Math.max(0, Math.min(top, rows.length - body.h));
      if (index < top) top = index;
      if (index >= top + body.h) top = index - body.h + 1;
      const keyWidth = Math.min(20, Math.max(10, Math.floor(body.w * 0.24)));
      const titleX = body.x + keyWidth + 2;
      if (listing) {
        if (body.y > main.y + 3) {
          const names = ["С открытым PR", "В 2+ репо", "Слито PR"];
          const tones: Tone[] = ["lilac", "amber", "mint"];
          const step = Math.floor(body.w / names.length);
          for (const [i, label] of names.entries()) {
            const x = body.x + i * step;
            if (i) screen.put(x - 1, main.y + 2, "│", "border");
            screen.put(x + 1, main.y + 1, String(taskMetrics[i]), tones[i]);
            screen.put(x + 1, main.y + 2, label, "quiet", step - 2);
          }
        }
        screen.put(body.x + 1, body.y - 2, "Ключ", "quiet");
        screen.put(titleX, body.y - 2, "Название", "quiet");
        screen.put(body.x + body.w - 3, body.y - 2, "PR", "quiet");
      } else screen.put(body.x + 1, body.y - 2, view.header, "quiet", body.w - 1);
      screen.put(body.x, body.y - 1, "─".repeat(body.w), "border");
      for (let i = top; i < Math.min(rows.length, top + body.h); i++) {
        const row = rows[i];
        const selected = i === index;
        const y = body.y + i - top;
        if (selected) {
          screen.put(body.x, y, " ".repeat(body.w), "selected");
          screen.put(body.x, y, "▎", "selected");
        }
        if (listing && row.info) {
          const task = row.info;
          const name = task.title.replace(/^#/, "");
          const label = name.toUpperCase().startsWith(task.key.toUpperCase() + " ") ? name.slice(task.key.length).trim() : task.title;
          screen.put(body.x + 1, y, task.key, selected ? "selected" : "lilac", keyWidth);
          screen.put(titleX, y, label, selected ? "selected" : "text", body.w - keyWidth - 7);
          const n = String(task.pulls.length);
          screen.put(body.x + body.w - n.length - 1, y, n, selected ? "selected" : "mint");
        } else screen.put(body.x + 1, y, row.text, selected ? "selected" : row.task ? "lilac" : "text", body.w - 1);
      }
      if (!rows.length) screen.put(body.x, body.y, report ? "По выбранным условиям записей нет." : "Нажмите r, чтобы повторить загрузку.", "quiet", body.w);
      const position = rows.length ? `${index + 1}/${rows.length}` : "0";
      const badge = tab === "Участники" && width >= 100 ? roster + " · " + position : position;
      if (main.w > cellWidth(title) + cellWidth(badge) + 10) screen.put(main.x + main.w - cellWidth(badge) - 5, main.y, " " + badge + " ", "quiet");
      if (regions.preview) {
        const task = rows[index]?.info;
        if (task) taskPreview(screen, regions.preview, task);
        else screen.box(regions.preview, "Карточка");
      }
    }
    paint(screen);
  }

  async function refresh(days: number): Promise<void> {
    if (busy) return;
    busy = true;
    message = "";
    loading = { label: "Каталог репозиториев", completed: 0, total: null, active: [config.org] };
    draw();
    try {
      const snapshot = await collect({ ...config, days }, value => { loading = value; draw(); });
      report = analyze(snapshot);
      graph = activityGraph(report);
      taskMetrics = [report.tasks.filter(task => task.pulls.some(part => part.pull.state === "OPEN")).length,
        report.tasks.filter(task => new Set(task.pulls.map(part => part.repo)).size > 1).length, report.total.merged];
      config.days = days;
      if (selection && !(selection.type === "Проекты" ? report.projects : report.people).has(selection.name)) selection = undefined;
      message = "";
    } catch (error) {
      message = "Сбор не завершён: " + (error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      loading = undefined;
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
    overlayOffset = 0;
  }

  function close(): void {
    if (timer) clearInterval(timer);
    input.setRawMode(false);
    output.write(esc + "?7h" + esc + "?25h" + esc + "?1049l");
  }

  function keypress(char: string | undefined, key: Key): void {
    if ((key.ctrl && key.name === "c") || (!editing && char === "q")) process.exit(0);
    if (char === "c" && !editing && reader?.sourceInput === undefined) {
      color = !color;
      draw();

      return;
    }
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
          const { body } = layout(output.columns || 100, output.rows || 30, false);
          if (start >= 0) reader.offset = readerText(reader, body.w).starts[start];
        }
      }
    } else if (key.name === "escape") {
      if (helpOpen) helpOpen = false;
      else if (detail) detail = undefined;
      else if (editing || search) { search = ""; editing = false; }
      else if (selection) { selection = undefined; reset(); index = sourceIndex; search = sourceSearch; }
    } else if (helpOpen || detail) {
      if (key.name === "return" || char === "?") { detail = undefined; helpOpen = false; }
      else if (key.name === "up") overlayOffset--;
      else if (key.name === "down") overlayOffset++;
      else if (key.name === "pageup") overlayOffset -= height;
      else if (key.name === "pagedown") overlayOffset += height;
      else if (key.name === "home") overlayOffset = 0;
      else if (key.name === "end") overlayOffset = Number.MAX_SAFE_INTEGER;
    } else if (editing) {
      if (key.name === "return") editing = false;
      else if (key.name === "backspace") search = Array.from(search).slice(0, -1).join("");
      else if (char && !key.ctrl && !key.meta && clean(char) === char) search += char;
      index = 0;
    } else if (char && /^[1-5]$/.test(char)) {
      tab = tabs[Number(char) - 1]; selection = undefined; reset();
    } else if (key.name === "tab") {
      tab = tabs[(tabs.indexOf(tab) + (key.shift ? -1 : 1) + tabs.length) % tabs.length];
      selection = undefined;
      reset();
    } else if (char === "r") void refresh(config.days);
    else if (char === "p") void refresh([7, 30, 90].find(days => days > config.days) ?? 7);
    else if (char === "?") { helpOpen = true; overlayOffset = 0; }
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
      else if (row?.url) { detail = row; overlayOffset = 0; }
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
