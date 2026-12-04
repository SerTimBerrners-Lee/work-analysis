import type { LoadProgress } from "./github.ts";
import type { Report } from "./metrics.ts";
import type { Task } from "./tasks.ts";
import { cellWidth, Surface, wrapLine } from "./terminal.ts";
import type { Rect, Tone } from "./terminal.ts";
import { stamp, tabs } from "./view.ts";
import type { Tab } from "./view.ts";

export function layout(width: number, height: number, preview: boolean): { nav?: Rect; main: Rect; preview?: Rect; body: Rect } {
  const rail = width >= 76 && height >= 14 ? (width >= 106 ? 23 : 18) : 0;
  const detail = preview && width >= 116 && height >= 15 ? Math.min(37, Math.floor(width / 4)) : 0;
  const y = rail ? 1 : 2;
  const x = rail ? rail + 1 : 0;
  const main: Rect = { x, y, w: width - x - (detail ? detail + 1 : 0), h: Math.max(3, height - y - 2) };
  const metrics = preview && height >= 22 && width >= 68 ? 3 : 0;

  return {
    nav: rail ? { x: 0, y, w: rail, h: main.h } : undefined,
    main, preview: detail ? { x: width - detail, y, w: detail, h: main.h } : undefined,
    body: { x: main.x + 2, y: y + 3 + metrics, w: Math.max(1, main.w - 4), h: Math.max(1, main.h - 4 - metrics) },
  };
}

export function activityGraph(report: Report): string {
  const { start, end } = report.snapshot;
  const count = Math.min(14, Math.max(1, Math.round((end - start) / 86_400_000)));
  const bins: number[] = Array(count).fill(0);
  for (const event of report.events) {
    if (event.kind === "Слит PR" && event.when >= start && event.when <= end) {
      bins[Math.min(count - 1, Math.floor((event.when - start) * count / Math.max(1, end - start)))]++;
    }
  }
  const peak = Math.max(1, ...bins);

  return bins.map(n => n ? "▁▂▃▄▅▆▇█"[Math.ceil(8 * n / peak) - 1] : "·").join("");
}

function daysLabel(days: number): string {
  const form = days % 100 >= 11 && days % 100 <= 14 ? 0 : days % 10;

  return days + " " + (form === 1 ? "день" : form >= 2 && form <= 4 ? "дня" : "дней");
}

export function progressMeter(value: LoadProgress, width: number, tick: number): { bar: string; caption: string } {
  const slots = Math.max(1, width);
  if (value.total === null) {
    const pulse = Math.min(3, slots);
    const range = slots - pulse;
    const step = Math.abs(tick % Math.max(1, 2 * range) - range);

    return { bar: "░".repeat(step) + "▓".repeat(pulse) + "░".repeat(slots - pulse - step), caption: "" };
  }
  const ratio = value.total > 0 ? Math.max(0, Math.min(1, value.completed / value.total)) : 1;
  const filled = Math.floor(ratio * slots);

  return { bar: "█".repeat(filled) + "░".repeat(slots - filled), caption: Math.floor(ratio * 100) + "%  " + value.completed + "/" + value.total };
}

export function drawMeter(screen: Surface, x: number, y: number, width: number, value: LoadProgress, tick: number): void {
  const { caption } = progressMeter(value, 1, tick);
  const barWidth = width - (caption ? cellWidth(caption) + 2 : 0);
  if (barWidth < 3) { screen.put(x, y, caption || "…", "mint", width); return; }
  const { bar } = progressMeter(value, barWidth, tick);
  for (let i = 0; i < bar.length; i++) {
    const tone = bar[i] === "░" ? "border" : i < barWidth / 2 ? "mint" : "lilac";
    screen.put(x + i, y, bar[i], tone);
  }
  if (caption) screen.put(x + barWidth + 2, y, caption, "brand");
}

type Frame = {
  org: string; days: number; tab: Tab; title: string; report?: Report; graph: string;
  progress?: LoadProgress; error?: string; notice?: string; hints: string; tick: number;
};

export function chrome(screen: Surface, regions: ReturnType<typeof layout>, frame: Frame): void {
  const { width, height } = screen;
  const { nav, main } = regions;
  const period = daysLabel(frame.days);
  const right = frame.report && width >= 88 ? stamp(frame.report.snapshot.start).slice(0, 10) + " → " +
    stamp(frame.report.snapshot.end).slice(0, 10) + "   " + period : period;
  screen.put(1, 0, "◈", "mint");
  screen.put(3, 0, "GitHub Team TUI", "brand", width - 3);
  if (width >= 37) screen.put(20, 0, "/ " + frame.org, "lilac", Math.max(8, width - right.length - 23));
  if (width >= 44) screen.put(width - right.length - 1, 0, right, "quiet");
  const counts = frame.report ? [undefined, frame.report.projects.size, frame.report.people.size,
    frame.report.total.open, frame.report.tasks.length] : [];
  if (nav) {
    screen.box(nav, "Разделы");
    for (const [i, tab] of tabs.entries()) {
      const selected = tab === frame.tab;
      const y = nav.y + 2 + i;
      if (selected) screen.put(1, y, " ".repeat(nav.w - 2), "nav");
      screen.put(1, y, selected ? "▎" : " ", selected ? "nav" : "text");
      screen.put(2, y, String(i + 1), selected ? "nav" : "faint");
      screen.put(4, y, tab, selected ? "nav" : "text");
      const count = counts[i]?.toString();
      if (count && nav.w - 2 - count.length > 4 + cellWidth(tab)) screen.put(nav.w - 2 - count.length, y, count, selected ? "nav" : "faint");
    }
    if (frame.report && nav.h >= 14) {
      const y = nav.y + nav.h - 6;
      screen.put(2, y, "─".repeat(nav.w - 4), "border");
      screen.put(2, y + 1, "Слияния · " + frame.days + " д", "quiet", nav.w - 4);
      screen.put(2, y + 2, frame.graph, "mint", nav.w - 4);
      screen.put(2, y + 3, String(frame.report.total.merged) + " за период", "text", nav.w - 4);
    }
  } else {
    let x = 1;
    const compact = width < 57;
    const labels = compact ? ["Свод", "Репо", "Люди", "PR", "Задачи"] : tabs;
    for (const [i, tab] of tabs.entries()) {
      const name = width < 42 && tab !== frame.tab ? "" : " " + labels[i];
      const label = (tab === frame.tab ? "▎" : " ") + (i + 1) + name + " ";
      screen.put(x, 1, label, tab === frame.tab ? "nav" : "quiet");
      x += cellWidth(label);
    }
  }
  screen.box(main, frame.title, true);

  const statusY = height - 2;
  if (frame.progress) {
    const value = frame.progress;
    const labelWidth = Math.min(24, Math.floor(width / 3));
    screen.put(1, statusY, "◉ " + value.label, "mint", labelWidth);
    const meterWidth = Math.min(40, width - labelWidth - 3);
    drawMeter(screen, labelWidth + 2, statusY, meterWidth, value, frame.tick);
    screen.put(labelWidth + 4 + meterWidth, statusY, value.active.join(" · "), "quiet");
  } else if (frame.error) screen.put(1, statusY, "× " + frame.error, "danger", width - 2);
  else if (frame.notice) screen.put(1, statusY, frame.notice, "mint", width - 2);
  else if (frame.report) {
    const updated = stamp(frame.report.snapshot.end).split(", ").at(-1);
    screen.put(1, statusY, "● GitHub", "mint");
    screen.put(11, statusY, `${frame.report.projects.size} реп.   ·   ${frame.report.tasks.length} задач   ·   обновлено ${updated}`, "quiet");
  }
  let x = 1;
  for (const hint of frame.hints.split("  ")) {
    const gap = hint.indexOf(" ");
    const key = gap < 0 ? hint : hint.slice(0, gap);
    if (x + cellWidth(key) > width - 1) break;
    screen.put(x, height - 1, key, "lilac");
    screen.put(x + cellWidth(key), height - 1, hint.slice(key.length), "quiet");
    x += cellWidth(hint) + 2;
  }
}

export function loadingPane(screen: Surface, body: Rect, value: LoadProgress, tick: number): void {
  const w = Math.min(58, body.w - 2);
  if (w < 8) return;
  const x = body.x + Math.floor((body.w - w) / 2);
  const y = body.y + Math.max(0, Math.floor((body.h - 3) / 2));
  screen.put(x, y, value.label, "brand", w);
  if (body.h >= 2) drawMeter(screen, x, y + 1, w, value, tick);
  if (body.h >= 3) screen.put(x, y + 2, value.active.join(" · "), "quiet", w);
}

export function taskPreview(screen: Surface, rect: Rect, task: Task): void {
  screen.box(rect, "Карточка");
  const x = rect.x + 2;
  const w = rect.w - 4;
  const end = rect.y + rect.h - 1;
  let y = rect.y + 2;
  function line(text: string, tone: Tone): void {
    if (y < end) screen.put(x, y, text, tone, w);
    y++;
  }
  line(task.key, "lilac");
  const titleLines: string[] = [];
  let title = "";
  for (const word of task.title.split(/\s+/)) {
    if (title && cellWidth(title + " " + word) > w) {
      titleLines.push(title);
      title = "";
    }
    const parts = wrapLine(word, w);
    if (parts.length > 1) titleLines.push(...parts.slice(0, -1));
    title = title ? title + " " + word : parts.at(-1) ?? "";
  }
  if (title) titleLines.push(title);
  for (const [i, titleLine] of titleLines.slice(0, 3).entries()) line(titleLine + (i === 2 && titleLines.length > 3 ? "…" : ""), "brand");
  y++;
  line("Репозитории", "faint");
  const repos = [...new Set(task.pulls.map(part => part.repo))];
  for (const repo of repos.slice(0, 4)) line("· " + repo, "text");
  if (repos.length > 4) line("+ " + (repos.length - 4), "quiet");
  y++;
  line("Авторы PR", "faint");
  const authors = [...new Set(task.pulls.map(part => part.pull.author?.login).filter(Boolean))];
  for (const name of authors.slice(0, 3)) line("@" + name, "mint");
  if (!authors.length) line("Без логина", "quiet");
  if (authors.length > 3) line("+ " + (authors.length - 3), "quiet");
  y++;
  line("Обновление", "faint");
  line(stamp(task.updated), "text");
  if (end - y >= 4) {
    y++;
    line("Запросы на слияние", "faint");
    for (const { pull } of task.pulls.slice(0, 4)) {
      const open = pull.state === "OPEN";
      const status = open ? pull.isDraft ? "черновик" : "открыт" : pull.state === "MERGED" ? "слит" : "закрыт";
      line("#" + pull.number + "  " + status, open ? pull.isDraft ? "amber" : "mint" : "quiet");
    }
  }
}
