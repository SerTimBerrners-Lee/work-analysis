import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { cellWidth, changedLines, Surface, wrapLine } from "../src/terminal.ts";
import { chrome, layout, loadingPane, progressMeter } from "../src/workspace.ts";
import type { LoadProgress } from "../src/github.ts";

test("Процент определяется завершёнными объектами, неполная загрузка не достигает 100%", () => {
  const load: LoadProgress = { label: "Репозитории", completed: 2, total: 4, active: ["third", "fourth"] };
  assert.deepEqual(progressMeter(load, 8, 1), { bar: "████░░░░", caption: "50%  2/4" });
  assert.equal(progressMeter({ ...load, completed: 999, total: 1000 }, 8, 1).caption, "99%  999/1000");
  assert.equal(progressMeter({ ...load, completed: 4 }, 8, 1).bar, "████████");
  assert.equal(progressMeter({ ...load, completed: 0, total: 0 }, 8, 1).caption, "100%  0/0");
});

test("До получения общего количества индикатор движется без вымышленного процента", () => {
  const load = { label: "Каталог", completed: 0, total: null, active: [] };
  assert.equal(progressMeter(load, 8, 1).caption, "");
  assert.notEqual(progressMeter(load, 8, 1).bar, progressMeter(load, 8, 2).bar);
});

test("Компоновка широкого терминала, панели Herdr и компактного окна укладывается в сетку", () => {
  for (const [width, height] of [
    [168, 32],
    [132, 30],
    [80, 24],
    [48, 16],
    [36, 9],
  ]) {
    const regions = layout(width, height, true);
    assert.equal(!!regions.nav, width >= 98);
    assert.equal(!!regions.preview, width >= 158);
    const { main, body } = regions;
    assert.ok(body.y + body.h <= main.y + main.h - 1);
    const screen = new Surface(width, height);
    chrome(screen, regions, {
      org: "pksep",
      days: 30,
      tab: "Сводка",
      title: "Последние ветки",
      tick: 0,
      hints: "Enter открыть  q выход",
    });
    loadingPane(screen, body, { label: "Репозитории", completed: 12, total: 37, active: ["пример"] }, 0);
    const plain = screen.lines(false);
    assert.equal(plain.length, height);
    assert.ok(plain.every((line) => cellWidth(line) === width));
    assert.deepEqual(screen.lines(true).map(stripVTControlCharacters), plain);
  }
});

test("Широкие символы и emoji сохраняют границы панели, управляющие коды остаются текстом", () => {
  const screen = new Surface(9, 1);
  screen.put(0, 0, "A界👩‍💻e\u0301", "accent");
  screen.put(7, 0, "XYZ", "quiet", 2);
  assert.equal(cellWidth(screen.lines(false)[0]), 9);
  assert.deepEqual(wrapLine("界👩‍💻e\u0301", 2), ["界", "👩‍💻", "e\u0301"]);
  assert.ok(!wrapLine("x\x1b[2J", 12).join("").includes("\x1b"));
});

test("Перерисовка меняет только затронутую строку, при изменении размера очищает старую область", () => {
  assert.equal(changedLines(["a", "b"], ["a", "c"], false), "\x1b[2;1Hc");
  assert.equal(changedLines(["a"], ["a"], false), "");
  assert.match(changedLines(["a", "b"], ["c"], true), /^\x1b\[2J/);
});
