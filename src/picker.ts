import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { clean, Surface } from "./terminal.ts";

export class SelectionCancelled extends Error {
  constructor() {
    super("Настройка отменена.");
  }
}

export async function choose(title: string, choices: readonly string[], current = "", manual = false): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  let query = "";
  let index = Math.max(0, choices.indexOf(current));
  let rows = 0;
  let visible: string[] = [];
  const color = process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";

  function draw(): void {
    visible = choices.filter((name) => name.toLowerCase().includes(query.toLowerCase()));
    if (manual) visible.push("");
    index = Math.max(0, Math.min(index, visible.length - 1));
    const limit = Math.max(1, Math.min(8, (output.rows || 24) - 5, visible.length || 1));
    const offset = Math.max(0, index - limit + 1);
    const screen = new Surface(Math.max(8, (output.columns || 80) - 1), limit + 2);
    screen.put(0, 0, title + (query ? "  / " + query : ""), "accent");
    for (const [i, name] of visible.slice(offset, offset + limit).entries()) {
      const active = offset + i === index;
      const label = name || (query ? "Использовать «" + query + "»" : "Ввести вручную…");
      screen.put(
        0,
        i + 1,
        (active ? "› " : "  ") + label + (name && name === current ? "  ✓" : ""),
        active ? "selected" : "text",
      );
    }
    if (!visible.length) screen.put(2, 1, "Совпадений нет", "quiet");
    screen.put(
      0,
      limit + 1,
      "↑↓ выбор · Enter принять · Esc отмена" + (manual || choices.length > 4 ? " · печатайте для поиска" : ""),
      "quiet",
    );
    output.write((rows ? "\r\x1b[" + (rows - 1) + "A" : "") + "\x1b[J" + screen.lines(color).join("\r\n"));
    rows = limit + 2;
  }

  emitKeypressEvents(input);
  let onKey: (value: string | undefined, key: Key) => void = () => {};
  try {
    input.setRawMode(true);
    output.write("\x1b[?25l");
    return await new Promise<string>((resolve, reject) => {
      onKey = (value, key) => {
        if (key.name === "escape" || (key.ctrl && key.name === "c")) return reject(new SelectionCancelled());
        if (key.name === "return") {
          if (visible.length) resolve(visible[index] || query.trim());
          return;
        }
        if (key.name === "up") index--;
        else if (key.name === "down") index++;
        else if (key.name === "home") index = 0;
        else if (key.name === "end") index = visible.length - 1;
        else if (key.name === "backspace") {
          query = [...query].slice(0, -1).join("");
          index = 0;
        } else if (value && !key.ctrl && !key.meta && !/\p{Cc}/u.test(value)) {
          query += clean(value);
          index = 0;
        } else return;
        draw();
      };
      input.on("keypress", onKey);
      output.on("resize", draw);
      input.resume();
      draw();
    });
  } finally {
    input.off("keypress", onKey);
    output.off("resize", draw);
    input.setRawMode(Boolean(wasRaw));
    if (wasPaused) input.pause();
    output.write("\r" + (rows ? "\x1b[" + (rows - 1) + "A" : "") + "\x1b[J\x1b[?25h");
  }
}
