import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { collect } from "./branches.ts";
import { scanAccessId } from "./github.ts";
import { readScan, saveScan, scanScope } from "./scan-cache.ts";
import { summarize } from "./domain.ts";
import type { Branch, Commit, LoadProgress, Options, Report, Snapshot } from "./domain.ts";
import { comparisonPeriods, memberHistory, memberTopics, memberWork } from "./member.ts";
import type { MemberHistory, MemberWork } from "./member.ts";
import { collectMaterial } from "./material.ts";
import { assess } from "./assessment.ts";
import type { Assessment } from "./assessment.ts";
import { dimensions, reviewChange } from "./architecture-review.ts";
import { reviewMember } from "./member-review.ts";
import { collectAccounts, earliestCommit, rosterLists, rosterModes } from "./roster.ts";
import type { DirectorySource, Roster, RosterMode } from "./roster.ts";
import { configuredModel, dataDirectory, readSettings, setup, setupModel } from "./settings.ts";
import { SelectionCancelled } from "./picker.ts";
import type { ModelConnection } from "./model-api.ts";
import {
  accountList,
  branchFacts,
  branchList,
  commitList,
  memberPanel,
  peopleTable,
  sorts,
  stamp,
  tabs,
  words,
} from "./view.ts";
import type { Panel, Row, Sort, Tab } from "./view.ts";
import { changedLines, clean, Surface, wrapLine } from "./terminal.ts";
import { branchPreview, chrome, layout, loadingPane } from "./workspace.ts";

const help = [
  "GitHub Team TUI · Ветки организации",
  "work-analysis [--setup] [--org организация] [--days 30] [--team SLUG | --members LOGIN,LOGIN] [--report]",
  "work-analysis --branch проект:ветка [--commit SHA]",
  "work-analysis --version · work-analysis --update",
  "1…3 разделы · Tab следующий раздел · ↑↓ выбор · Enter открыть · Esc назад",
  "s сортировка · / поиск · k коммиты · e источники · a повторить при ошибке",
  "p период 7/30/90 дней · r обновить · c цвет · q выход",
  "h актуальные участники, архив и непроверенный доступ · b все ветки из профиля",
  "/model или m выбрать модель · /settings открыть настройки",
].join("\n");

type Config = Options & {
  report: boolean;
  branch: string | null;
  commit: string | null;
  ai: boolean;
  setup: boolean;
  connection?: ModelConnection;
};

function options(args: string[]): Config {
  const config: Config = {
    org: "",
    days: 30,
    members: null,
    team: null,
    report: false,
    branch: null,
    commit: null,
    ai: false,
    setup: false,
  };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--setup") {
      config.setup = true;
      continue;
    }
    if (key === "--report") {
      config.report = true;
      continue;
    }
    if (key === "--ai") {
      config.ai = true;
      continue;
    }
    if (!["--org", "--days", "--team", "--members", "--branch", "--commit"].includes(key))
      throw new Error("Неизвестный параметр " + key);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error("Укажите значение " + key);
    if (key === "--branch") config.branch = value;
    else if (key === "--commit") config.commit = value;
    else if (key === "--days") {
      config.days = Number(value);
      if (!Number.isInteger(config.days) || config.days < 1 || config.days > 365)
        throw new Error("Период от 1 до 365 дней.");
    } else if (key === "--members") {
      config.members = [...new Set(value.split(",").map((name) => name.trim()))];
      if (!config.members.every((name) => /^[a-z\d][\w-]*$/i.test(name)))
        throw new Error("Укажите логины через запятую.");
    } else {
      if (!/^[a-z\d][\w-]*$/i.test(value)) throw new Error("Недопустимое значение " + key);
      if (key === "--org") config.org = value;
      else config.team = value;
    }
  }
  if (config.team && config.members) throw new Error("Выберите один фильтр участников.");
  if (!config.branch && (config.ai || config.commit)) throw new Error("Укажите ветку через --branch проект:ветка.");

  return config;
}

async function analyze(org: string, branch: Branch, commit?: Commit, signal?: AbortSignal): Promise<Assessment> {
  const material = await collectMaterial(org, branch, commit, signal);
  return assess(
    {
      key: commit ? commit.oid : branch.name,
      kind: commit ? "Коммит" : "Ветка",
      title: commit ? material.meta.title : (branch.title ?? material.meta.title),
    },
    [material],
  );
}

async function printReport(config: Config): Promise<void> {
  const report = summarize(await collect(config, () => {}));
  const { snapshot } = report;
  const lines = ["GitHub / " + snapshot.org + "   " + stamp(snapshot.start) + " → " + stamp(snapshot.end)];
  if (config.branch) {
    const matches = report.branches.filter((b) =>
      [b.repo + ":" + b.name, b.repo + ":" + b.owner + ":" + b.name, b.pr ? b.repo + "#" + b.pr : ""].includes(
        config.branch!,
      ),
    );
    if (matches.length !== 1)
      throw new Error(
        matches.length ? "Уточните источник: проект:владелец/репозиторий:ветка." : "Ветка не найдена в этом периоде.",
      );
    const branch = matches[0];
    const found = config.commit ? branch.commits.filter((c) => c.oid.startsWith(config.commit!)) : [];
    if (config.commit && found.length !== 1) throw new Error("Укажите однозначный номер коммита этой ветки.");
    const assessment = await analyze(snapshot.org, branch, found[0]);
    lines.push(...branchFacts(branch, snapshot.end), "");
    try {
      lines.push(...(await reviewChange(assessment, config.connection!)));
    } catch (error) {
      lines.push("Разбор ИИ не получен. " + message(error));
      process.exitCode = 1;
    }
    lines.push("", ...assessment.lines);
    if (!config.commit) {
      for (const list of [peopleTable(branch, 110), commitList(branch, 110)])
        lines.push("", list.header, ...list.rows.map((r) => r.text));
    }
  } else {
    const roster = await collectAccounts(snapshot.org, snapshot.projects, "collaborators");
    report.people = rosterLists(report, roster)["Актуальные"];
    if (roster.unverified.length) lines.push("Доступ не проверен для проектов: " + roster.unverified.join(", "));
    for (const tab of tabs) {
      const list = tab === "Сводка" ? branchList(report, 116) : accountList(report, tab, "Коммиты", 116);
      lines.push("", tab, list.header, ...list.rows.map((row) => row.text));
    }
  }
  if (snapshot.warnings.length) lines.push("", "Ограничения данных", ...snapshot.warnings);
  process.stdout.write(lines.map(clean).join("\n") + "\n");
}

type PageKind = "root" | "member" | "branches" | "branch" | "commits" | "commit" | "sources" | "source" | "help";

type Page = {
  kind: PageKind;
  index: number;
  top: number;
  search: string;
  editing: boolean;
  project?: string;
  person?: string;
  work?: MemberWork;
  personalReport?: Report;
  history?: MemberHistory;
  profileHistory?: Snapshot;
  tenureProject?: string;
  firstCommit?: number;
  sentOnly?: boolean;
  branch?: Branch;
  commit?: Commit;
  assessment?: Assessment;
  model?: string[];
  source?: string[];
  loading?: LoadProgress;
  failure?: string;
  controller?: AbortController;
};

function page(kind: PageKind, values: Partial<Page> = {}): Page {
  return { kind, index: 0, top: 0, search: "", editing: false, ...values };
}

function searchable(p: Page): boolean {
  return ["root", "branches", "commits"].includes(p.kind);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type EditSettings = (command: "model" | "settings") => Promise<{ org: string; connection: ModelConnection }>;

async function interactive(config: Config, editSettings: EditSettings): Promise<boolean> {
  const input = process.stdin;
  const output = process.stdout;
  let tab: Tab = "Сводка";
  let stack = [page("root")];
  const order: Record<Tab, Sort> = { Сводка: "Коммиты", Проекты: "Коммиты", Участники: "Коммиты" };
  let report: Report | undefined;
  let scope: string | undefined;
  let restored = false;
  let loading: LoadProgress | undefined;
  let historyData: Snapshot | undefined;
  let roster: Roster | undefined;
  let contributors: Roster | undefined;
  let lists: ReturnType<typeof rosterLists> | undefined;
  let rosterMode: RosterMode = "Актуальные";
  const directoryRequests = new Map<DirectorySource, AbortController>();
  const tenure = new Map<string, Promise<number | undefined>>();
  let historyProgress: LoadProgress | undefined;
  let historyError: string | undefined;
  let historyRequest: AbortController | undefined;
  let failure: string | undefined;
  let color = process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  let tick = 0;
  let previous: string[] = [];
  let previousWidth = 0;
  let rows: Row[] = [];
  let capacity = 1;
  let stopped = false;
  let editingSettings = false;
  let typed = "";
  let beforeSearch = { search: "", index: 0, top: 0 };
  let reload = false;
  let modelNotice = "";
  const session = new AbortController();
  const runningReviews = new Set<Promise<string[]>>();
  const current = (): Page => stack[stack.length - 1];

  function title(p: Page): string {
    if (p.kind === "root")
      return tab === "Сводка" ? "Последние ветки" : tab === "Участники" ? "Участники / " + rosterMode : tab;
    if (p.kind === "member") return "Участник / " + p.person;
    if (p.kind === "branches") return (p.project ?? p.person) + (p.sentOnly ? " / Отправленные ветки" : " / Ветки");
    if (p.kind === "branch") return "Ветка / " + p.branch!.name;
    if (p.kind === "commits") return (p.person ?? p.branch!.name) + " / Коммиты";
    if (p.kind === "commit") return "Коммит / " + p.commit!.oid.slice(0, 8);
    if (p.kind === "help") return "Справка";
    return p.kind === "source" ? "Фрагмент" : "Источники";
  }

  function content(p: Page, width: number): Panel {
    const empty = { header: "", rows: [] };
    if (p.kind === "help")
      return {
        header: "Клавиши и данные",
        rows: words(
          [
            ...help.split("\n").slice(3),
            "",
            "В проектах и участниках считаются уникальные коммиты за период. В ветке видна её собственная история.",
            "Совместный коммит и его строки видны у каждого соавтора. Последняя отправка берётся из журнала GitHub.",
            "Дата создания и длительность доступны, когда GitHub показывает событие создания.",
            ...(report?.snapshot.warnings ?? []),
          ],
          width,
        ),
      };
    if (!report) return empty;
    if (p.kind === "member") {
      if (historyData) p.history ??= memberHistory(historyData, p.person!, report.snapshot);
      return memberPanel(
        p.work!,
        report.snapshot,
        width,
        p.history,
        historyError,
        Boolean(report.snapshot.warnings.length || historyData?.warnings.length),
        { analysis: p.model, failure: p.failure, firstCommit: p.firstCommit },
      );
    }
    if (p.kind === "root" && tab === "Участники") {
      if (!lists) return { header: "Проверяю текущий доступ к проектам…", rows: [] };
      const panel = accountList({ ...report, people: lists[rosterMode] }, tab, order[tab], width);
      if (!panel.rows.length)
        panel.rows.push(
          ...words(
            [
              rosterMode === "Актуальные"
                ? "Нет подтверждённых участников. Клавиша h переключает списки."
                : historyRequest || directoryRequests.has("contributors")
                  ? "Загружается история участников…"
                  : "Список пуст.",
            ],
            width,
          ),
        );
      if (
        rosterMode !== "Актуальные" &&
        (contributors?.unverified.length || historyError || historyData?.warnings.length)
      )
        panel.rows.push(...words(["История авторов получена не полностью. Клавиша r обновляет список."], width));
      return panel;
    }
    if (p.kind === "root")
      return tab === "Сводка" ? branchList(report, width) : accountList(report, tab, order[tab], width);
    if (p.kind === "branches") return branchList(p.personalReport ?? report, width, p.project, p.person, p.sentOnly);
    if (p.kind === "commits") return commitList(p.branch!, width, p.person);
    if (p.kind === "sources")
      return {
        header: "Enter открыть фрагмент",
        rows: p.assessment!.evidence.map((e) => ({ text: "[" + e.id + "] " + e.label })),
      };
    if (p.kind === "source")
      return { header: "", rows: p.source!.flatMap((line) => wrapLine(line, width).map((text) => ({ text }))) };
    const branch = p.branch!;
    const items: Row[] = [];
    if (p.commit)
      items.push(
        ...words(
          [p.commit.messageHeadline, p.commit.authors.join(", ") + "   ·   " + stamp(p.commit.committedDate)],
          width,
        ),
      );
    else items.push(...words(branchFacts(branch, report.snapshot.end), width));
    items.push({ text: "" });
    if (p.assessment) {
      if (p.model) items.push(...words(p.model, width), { text: "" });
      else if (p.loading) items.push({ text: "Готовится разбор ИИ…" });
      if (p.failure) items.push(...words(["Разбор ИИ не получен. " + p.failure], width), { text: "" });
      items.push(...words(p.assessment.lines, width));
    } else if (p.loading) items.push({ text: "Читаю изменения…" });
    if (p.failure && !p.assessment) items.push(...words([p.failure], width));
    if (!p.commit) {
      const people = peopleTable(branch, width);
      items.push(
        { text: "" },
        { text: "Вклад участников" },
        { text: people.header },
        ...people.rows,
        ...(branch.commits.some((commit) => commit.authors.length > 1)
          ? words(["Совместный коммит учтён у каждого соавтора."], width)
          : []),
        { text: "" },
        { text: "› Открыть коммиты (" + branch.commits.length + ")" },
      );
    }

    return { header: p.commit ? "Разбор коммита" : "Разбор ветки", rows: items };
  }

  function draw(): void {
    if (stopped || editingSettings) return;
    const width = Math.max(12, output.columns || 80);
    const height = Math.max(6, output.rows || 24);
    const screen = new Surface(width, height);
    const p = current();
    const isList = p.kind === "branches" || (p.kind === "root" && tab === "Сводка");
    const regions = layout(width, height, isList && Boolean(report));
    const { body } = regions;
    capacity = body.h;
    const panel = content(p, Math.max(1, body.w - 2));
    rows = panel.rows.filter(
      (row) => !p.search || (row.search ?? row.text).toLocaleLowerCase().includes(p.search.toLocaleLowerCase()),
    );
    p.index = Math.min(Math.max(0, rows.length - 1), Math.max(0, p.index));
    p.top = Math.max(0, Math.min(p.index, Math.max(p.top, p.index - capacity + 1)));
    const detail = p.kind === "commit" || p.kind === "branch";
    const hints =
      p.kind === "member"
        ? "Enter открыть  b все ветки  Esc назад  ↑↓ листать" +
          (p.failure ? "  a повторить" : "") +
          (historyError ? "  r история" : "")
        : detail
          ? (p.kind === "branch" ? "k коммиты  " : "") +
            (p.failure ? "a повторить  " : "") +
            "e источники  Esc назад  ↑↓ листать"
          : p.kind === "root" || p.kind === "branches" || p.kind === "commits"
            ? "Enter открыть  " +
              (p.kind === "root" && tab === "Участники"
                ? rosterMode === "Актуальные"
                  ? "h архив  "
                  : "h сменить список  "
                : "") +
              (p.kind === "root" && tab !== "Сводка" ? "s сортировка  " : "") +
              (p.kind === "branches" && p.person ? "f отправленные  " : "") +
              "/ поиск  m модель  Esc назад  r обновить  ? помощь  q выход"
            : "↑↓ листать  Enter открыть  Esc назад";
    const notice = p.editing
      ? "/" + (searchable(p) ? p.search : typed) + "▏"
      : p.search
        ? "/ " + p.search
        : modelNotice || undefined;
    const centralProgress = !report && p.kind !== "help" ? loading : undefined;
    chrome(screen, regions, {
      org: config.org,
      days: config.days,
      tab,
      title: title(p),
      report,
      tick,
      restored,
      progress: centralProgress
        ? undefined
        : (p.loading ?? loading ?? (p.kind === "member" ? historyProgress : undefined)),
      error: failure,
      notice:
        notice ||
        (p.kind === "root" && tab === "Участники" && roster?.unverified.length
          ? "Доступ не проверен в проектах: " + roster.unverified.length
          : undefined),
      memberCount: lists?.["Актуальные"].length ?? null,
      hints,
    });
    screen.put(body.x + 2, body.y - 2, panel.header, "quiet", body.w - 2);
    screen.put(body.x, body.y - 1, "─".repeat(body.w), "border", body.w);
    if (centralProgress) loadingPane(screen, body, centralProgress, tick);
    else if (!rows.length)
      screen.put(body.x, body.y, !report && failure ? "r повторить загрузку" : "Нет записей", "quiet", body.w);
    for (const [i, row] of rows.slice(p.top, p.top + capacity).entries()) {
      const selected = i + p.top === p.index;
      const heading = [
        ...dimensions,
        "Объём изменений",
        "Полнота",
        "Вклад участников",
        "О пользователе",
        "Последние задачи",
        "Основания грейда",
        "Сравнение периодов",
        "По месяцам",
      ].includes(row.text);
      const tone = selected ? "selected" : heading ? "accent" : "text";
      if (selected) screen.put(body.x, body.y + i, " ".repeat(body.w), tone);
      screen.put(body.x, body.y + i, selected ? "›" : " ", tone);
      screen.put(body.x + 2, body.y + i, row.text, tone, body.w - 2);
    }
    const selectedRow = rows[p.index];
    const branch = selectedRow?.branch;
    if (regions.preview && branch && report) {
      branchPreview(screen, regions.preview, branch, report.snapshot.end);
    } else if (branch?.title && !selectedRow.text.includes(clean(branch.title))) {
      const { x, y, w, h } = regions.main;
      screen.put(x + 2, y + h - 1, " Задача · " + branch.title + " ", "quiet", w - 4);
    }
    const lines = screen.lines(color);
    output.write(changedLines(previous, lines, previousWidth !== width || previous.length !== height));
    previous = lines;
    previousWidth = width;
  }

  function reset(): void {
    stack.forEach((p) => p.controller?.abort());
    stack = [page("root")];
  }

  function remember(kind: "overview" | "history", snapshot: Snapshot): void {
    if (!scope) {
      modelNotice = "Сводка не сохранена. Не удалось определить активное подключение GitHub.";
      return;
    }
    try {
      saveScan(dataDirectory(), scope, kind, snapshot);
    } catch {
      modelNotice = "Не удалось сохранить результат сканирования на диск.";
    }
  }

  async function refresh(days: number, force = false): Promise<void> {
    if (loading) return;
    failure = undefined;
    loading = { label: "Открываю сводку", completed: 0, total: null, active: [config.org] };
    try {
      const options = { ...config, days };
      const access = await scanAccessId(session.signal);
      if (stopped) return;
      const nextScope = access && scanScope(access, options);
      const cached = !force && nextScope ? readScan(dataDirectory(), nextScope, "overview") : undefined;
      const snapshot =
        cached ??
        (await collect(
          options,
          (progress) => {
            loading = progress;
            draw();
          },
          undefined,
          session.signal,
        ));
      if (stopped) return;
      const nextReport = summarize(snapshot);
      scope = nextScope;
      restored = Boolean(cached);
      if (!cached) remember("overview", snapshot);
      config.days = days;
      historyRequest?.abort();
      historyRequest = undefined;
      historyData = undefined;
      for (const request of directoryRequests.values()) request.abort();
      directoryRequests.clear();
      roster = undefined;
      contributors = undefined;
      lists = undefined;
      tenure.clear();
      historyProgress = undefined;
      historyError = undefined;
      report = nextReport;
      reset();
      if (tab === "Участники") loadMembers();
    } catch (error) {
      failure = message(error);
    } finally {
      loading = undefined;
      draw();
    }
  }

  function loadMembers(): void {
    void loadDirectory("collaborators");
    if (rosterMode !== "Актуальные") {
      void loadDirectory("contributors");
      void loadHistory();
    }
  }

  async function loadDirectory(source: DirectorySource): Promise<void> {
    if (!report || (source === "collaborators" ? roster : contributors) || directoryRequests.has(source)) return;
    const seed = report;
    const request = new AbortController();
    directoryRequests.set(source, request);
    try {
      const result = await collectAccounts(seed.snapshot.org, seed.snapshot.projects, source, request.signal);
      if (report !== seed || request.signal.aborted) return;
      if (source === "collaborators") {
        roster = result;
      } else contributors = result;
      if (roster) {
        lists = rosterLists(seed, roster, historyData, contributors);
        if (!roster.unverified.length && !lists["Доступ не проверен"].length && rosterMode === "Доступ не проверен")
          rosterMode = "Архив";
      }
    } catch (error) {
      if (!request.signal.aborted) failure = message(error);
    } finally {
      if (directoryRequests.get(source) === request) directoryRequests.delete(source);
      draw();
    }
  }

  async function loadHistory(): Promise<void> {
    if (!report || historyRequest || historyData) return;
    const seed = report.snapshot;
    const request = new AbortController();
    historyRequest = request;
    historyError = undefined;
    try {
      const saved = scope ? readScan(dataDirectory(), scope, "history", seed.end) : undefined;
      const snapshot =
        saved ??
        (await collect(
          config,
          (value) => {
            if (request.signal.aborted) return;
            historyProgress = { ...value, label: "История участников" };
            if (current().kind === "member") draw();
          },
          { from: comparisonPeriods(seed).from, seed, signal: request.signal },
        ));
      if (!request.signal.aborted) {
        historyData = snapshot;
        if (!saved) remember("history", snapshot);
        if (roster && report) lists = rosterLists(report, roster, snapshot, contributors);
      }
    } catch (error) {
      if (!request.signal.aborted) historyError = message(error);
    } finally {
      if (historyRequest === request) {
        historyRequest = undefined;
        historyProgress = undefined;
        for (const p of stack) if (p.kind === "member") void memberProfile(p);
        draw();
      }
    }
  }

  async function memberProfile(p: Page): Promise<void> {
    if (!report || !stack.includes(p) || stopped) return;
    if (historyData) p.history ??= memberHistory(historyData, p.person!, report.snapshot);
    const repo = p.work!.projects[0] ?? p.history?.known.projects[0];
    if (repo && p.tenureProject !== repo) {
      p.tenureProject = repo;
      const id = JSON.stringify([report.snapshot.org, repo, p.person!.toLowerCase()]);
      const lookup =
        tenure.get(id) ??
        earliestCommit(
          report.snapshot.org,
          repo,
          p.person!,
          AbortSignal.any([session.signal, AbortSignal.timeout(12000)]),
        ).catch(() => undefined);
      tenure.set(id, lookup);
      void lookup.then((time) => {
        if (time !== undefined && time <= report!.snapshot.end) p.firstCommit = time;
        draw();
      });
    }
    if ((!historyData && !historyError) || p.loading || (p.model && p.profileHistory === historyData)) return;
    const connection = config.connection!;
    const compared = historyData;
    p.controller = new AbortController();
    p.failure = undefined;
    p.loading = { label: "Оцениваю личные правки", completed: 0, total: null, active: [p.person!] };
    draw();
    const result = reviewMember(
      report.snapshot,
      p.person!,
      p.work!,
      p.history,
      connection,
      AbortSignal.any([p.controller.signal, session.signal]),
    );
    runningReviews.add(result);
    try {
      const lines = await result;
      if (config.connection === connection && compared === historyData) {
        p.model = lines;
        p.profileHistory = compared;
      }
    } catch (error) {
      if (!p.controller.signal.aborted && connection === config.connection) p.failure = message(error);
    } finally {
      runningReviews.delete(result);
      p.loading = undefined;
      if (stack.includes(p) && (compared !== historyData || connection !== config.connection)) void memberProfile(p);
      draw();
    }
  }

  async function review(p: Page): Promise<void> {
    if (p.loading || p.model) return;
    const connection = config.connection!;
    const controller = new AbortController();
    p.controller = controller;
    p.failure = undefined;
    p.loading = {
      label: "Читаю изменения",
      completed: 0,
      total: null,
      active: [p.branch!.name],
    };
    draw();
    try {
      p.assessment ??= await analyze(config.org, p.branch!, p.commit, controller.signal);
      controller.signal.throwIfAborted();
      p.loading.label = "Проверяю разбор ИИ";
      draw();
      // Once submitted, finish and save the review even if the user browses to another card.
      if (config.connection !== connection) return;
      const result = reviewChange(p.assessment, connection, session.signal);
      runningReviews.add(result);
      try {
        const lines = await result;
        if (config.connection === connection) p.model = lines;
      } finally {
        runningReviews.delete(result);
      }
    } catch (error) {
      if (!controller.signal.aborted && config.connection === connection) p.failure = message(error);
    } finally {
      p.loading = undefined;
      if (!stopped && current() === p && config.connection !== connection) void review(p);
      draw();
    }
  }

  function open(p: Page): void {
    stack.push(p);
    draw();
    if (p.kind === "branch" || p.kind === "commit") void review(p);
  }

  function openMemberBranches(p: Page): void {
    const branches = memberTopics(p.work!, p.history?.known).map((t) => t.branch);
    const personalReport = report && {
      ...report,
      branches,
      snapshot: { ...report.snapshot, start: historyData?.start ?? report.snapshot.start, branches },
    };
    open(page("branches", { person: p.person, personalReport }));
  }

  function enter(): void {
    const p = current();
    const row = rows[p.index];
    if (!row) return;
    if (row.account) {
      if (tab === "Проекты") return open(page("branches", { project: row.account.name }));
      const name = row.account.name;
      open(page("member", { person: name, work: memberWork(report!.branches, name, report!.snapshot) }));
      void loadHistory();
      void memberProfile(current());
      return;
    }
    if (p.kind === "member" && !row.branch) return openMemberBranches(p);
    if (row.branch) return open(page("branch", { branch: row.branch }));
    if (row.commit) return open(page("commit", { branch: p.branch, commit: row.commit }));
    if (p.kind === "branch") return open(page("commits", { branch: p.branch, person: row.person }));
    if (p.kind === "sources") {
      const source = p.assessment!.evidence[p.index];
      open(page("source", { source: [source.label, source.url, "", ...source.text.split("\n")] }));
    }
  }

  function reviewCurrent(): void {
    const p = current();
    if (p.kind === "member" && !p.failure) void memberProfile(p);
    if ((p.kind === "branch" || p.kind === "commit") && !p.failure) void review(p);
  }

  async function changeSettings(command: "model" | "settings"): Promise<void> {
    if (editingSettings) return;
    editingSettings = true;
    input.off("keypress", keypress);
    input.setRawMode(false);
    output.write("\x1b[2J\x1b[H\x1b[?25h");
    try {
      const { connection, org } = await editSettings(command);
      if (org !== config.org) {
        config.org = org;
        config.connection = connection;
        reload = true;
        finish();
        return;
      }
      if (
        connection.url !== config.connection!.url ||
        connection.model !== config.connection!.model ||
        connection.key !== config.connection!.key
      ) {
        config.connection = connection;
        for (const p of stack) {
          p.model = undefined;
          p.failure = undefined;
        }
      }
      modelNotice = "Модель · " + connection.model;
    } catch (error) {
      modelNotice = error instanceof SelectionCancelled ? "" : message(error);
    } finally {
      editingSettings = false;
      if (!stopped && !reload) {
        input.setRawMode(true);
        input.resume();
        input.on("keypress", keypress);
        output.write("\x1b[?25l");
        previous = [];
        reviewCurrent();
        draw();
      }
    }
  }

  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  function keypress(value: string | undefined, key: Key): void {
    const p = current();
    if (key.ctrl && key.name === "c") {
      finish();
      return;
    }
    modelNotice = "";
    if (p.editing) {
      if (key.name === "return") {
        p.editing = false;
        const command = typed.trim();
        if (command === "model" || command === "settings") {
          Object.assign(p, beforeSearch);
          void changeSettings(command);
          return;
        }
        if (!searchable(p)) {
          Object.assign(p, beforeSearch);
          modelNotice = "Команды · /model  /settings";
          draw();
          return;
        }
      } else if (key.name === "escape") {
        p.editing = false;
        p.search = "";
      } else if (key.name === "backspace") {
        if (searchable(p)) p.search = Array.from(p.search).slice(0, -1).join("");
        typed = Array.from(typed).slice(0, -1).join("");
      } else if (value && !key.ctrl && !key.meta) {
        if (searchable(p)) p.search += clean(value);
        typed += value;
      }
      p.index = 0;
      p.top = 0;
    } else if (value === "q") finish();
    else if (value === "m") {
      void changeSettings("model");
      return;
    } else if (key.name === "escape" || key.name === "backspace") {
      if (p.search) p.search = "";
      else if (stack.length > 1) {
        stack.pop()?.controller?.abort();
        reviewCurrent();
      }
    } else if ((value && /^[1-3]$/.test(value)) || key.name === "tab") {
      const i = key.name === "tab" ? (tabs.indexOf(tab) + (key.shift ? 2 : 1)) % 3 : Number(value) - 1;
      tab = tabs[i];
      reset();
      if (tab === "Участники") loadMembers();
    } else if (key.name === "return") enter();
    else if (key.name === "up") p.index--;
    else if (key.name === "down") p.index++;
    else if (key.name === "pageup") p.index -= capacity;
    else if (key.name === "pagedown") p.index += capacity;
    else if (key.name === "home") p.index = 0;
    else if (key.name === "end") p.index = rows.length - 1;
    else if (value === "/") {
      beforeSearch = { search: p.search, index: p.index, top: p.top };
      typed = "";
      p.editing = true;
    } else if (value === "f" && p.kind === "branches" && p.person) {
      p.sentOnly = !p.sentOnly;
      p.index = 0;
    } else if (value === "h" && p.kind === "root" && tab === "Участники") {
      const modes =
        roster?.unverified.length || lists?.["Доступ не проверен"].length ? rosterModes : rosterModes.slice(0, 2);
      rosterMode = modes[(modes.indexOf(rosterMode) + 1) % modes.length];
      p.index = 0;
      p.top = 0;
      p.search = "";
      loadMembers();
    } else if (value === "b" && p.kind === "member") openMemberBranches(p);
    else if (value === "a" && p.kind === "member" && p.failure) void memberProfile(p);
    else if (value === "s" && p.kind === "root" && tab !== "Сводка") {
      order[tab] = sorts[(sorts.indexOf(order[tab]) + 1) % sorts.length];
      p.index = 0;
    } else if (value === "c") color = !color;
    else if (value === "?") open(page("help"));
    else if (value === "r" && p.kind === "member" && historyError) void loadHistory();
    else if (value === "r") void refresh(config.days, true);
    else if (value === "p") void refresh(config.days === 7 ? 30 : config.days === 30 ? 90 : 7);
    else if (value === "k" && p.kind === "branch") open(page("commits", { branch: p.branch }));
    else if (value === "e" && p.assessment && ["branch", "commit"].includes(p.kind))
      open(page("sources", { assessment: p.assessment }));
    else if (value === "a" && p.failure && ["branch", "commit"].includes(p.kind)) void review(p);
    draw();
  }

  emitKeypressEvents(input);
  const close = (): void => finish();
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
  input.setRawMode(true);
  input.resume();
  input.on("keypress", keypress);
  output.on("resize", draw);
  output.write("\x1b[?1049h\x1b[?25l");
  const timer = setInterval(() => {
    if (loading || current().loading || (current().kind === "member" && historyProgress)) {
      tick++;
      draw();
    }
  }, 180);
  try {
    void refresh(config.days);
    await done;
  } finally {
    stopped = true;
    session.abort();
    for (const request of directoryRequests.values()) request.abort();
    historyRequest?.abort();
    clearInterval(timer);
    reset();
    input.off("keypress", keypress);
    output.off("resize", draw);
    input.setRawMode(false);
    input.pause();
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
    output.write("\x1b[0m\x1b[?25h\x1b[?1049l");
    await Promise.allSettled(runningReviews);
  }

  return reload;
}

try {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) console.log(help);
  else {
    const config = options(args);
    const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const screen = tty && !config.report && !config.branch;
    if (config.setup && !tty) throw new Error("Запустите --setup в интерактивном терминале.");
    let saved = await readSettings().catch((error) => {
      if (!config.setup) throw error;
      return undefined;
    });
    const org = config.org || process.env.TEAM_REVIEW_ORG;
    if (config.setup || (screen && !saved)) {
      const result = await setup(saved, org);
      saved = result.settings;
      config.org = result.org;
      config.connection = result.connection;
    } else config.org = org || saved?.org || "";
    if (!config.org) throw new Error("Укажите организацию через --org или запустите приложение для настройки.");
    if (screen || config.branch) config.connection ??= await configuredModel(saved, tty);
    if (!screen) await printReport(config);
    else {
      const editSettings: EditSettings = async (command) => {
        const updated =
          command === "model"
            ? { ...(await setupModel(saved?.org ?? config.org, saved, config.connection)), org: config.org }
            : await setup(saved, config.org, config.connection);
        saved = updated.settings;

        return updated;
      };
      let reload: boolean;
      do {
        reload = await interactive(config, editSettings);
      } while (reload);
      process.exit(0);
    }
  }
} catch (error) {
  console.error(clean(message(error)));
  process.exitCode = error instanceof SelectionCancelled ? 0 : 1;
}
