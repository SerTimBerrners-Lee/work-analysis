export function clean(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ");
}

const themeIndex = Number(process.env.COLORFGBG?.split(";").at(-1) ?? -1);
const light = themeIndex === 7 || (themeIndex >= 9 && themeIndex <= 15);
const limited = /^linux$|^vt100$|^ansi$/i.test(process.env.TERM ?? "");
const accent = limited ? "34" : light ? "38;2;27;84;153" : "38;2;99;168;248";
const highlight = limited ? "1;7" : "1;38;2;14;24;36;48;2;" + (light ? "164;205;251" : "99;168;248");

const colors = {
  text: "39",
  quiet: "2;39",
  faint: "2;39",
  border: "2;39",
  focus: accent,
  status: "32",
  accent,
  danger: "31",
  brand: "1;39",
  selected: highlight,
  nav: "1;" + accent,
} as const;

export type Tone = keyof typeof colors;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const narrow = /^[\x20-\x7e\u00a0-\u02ff\u0400-\u052f\u2000-\u25ff\u2800-\u28ff]*$/u;

function units(text: string): string[] {
  return narrow.test(text) ? text.split("") : Array.from(segmenter.segment(text), (item) => item.segment);
}

function unitWidth(unit: string): number {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(unit)) return 0;
  if (/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(unit)) return 2;
  const n = unit.codePointAt(0) ?? 0;
  const wide =
    n >= 0x1100 &&
    (n <= 0x115f ||
      n === 0x2329 ||
      n === 0x232a ||
      (n >= 0x2e80 && n <= 0xa4cf) ||
      (n >= 0xac00 && n <= 0xd7a3) ||
      (n >= 0xf900 && n <= 0xfaff) ||
      (n >= 0xfe10 && n <= 0xfe6f) ||
      (n >= 0xff01 && n <= 0xff60) ||
      (n >= 0xffe0 && n <= 0xffe6) ||
      (n >= 0x20000 && n <= 0x3fffd));

  return wide ? 2 : 1;
}

export function cellWidth(text: string): number {
  if (narrow.test(text)) return text.length;

  return units(text).reduce((sum, unit) => sum + unitWidth(unit), 0);
}

export function wrapLine(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  let used = 0;
  for (const unit of units(clean(text))) {
    const size = unitWidth(unit);
    if (!size) continue;
    if (used && used + size > width) {
      lines.push(line);
      line = "";
      used = 0;
    }
    if (size <= width) {
      line += unit;
      used += size;
    }
  }
  lines.push(line);

  return lines;
}

export type Rect = { x: number; y: number; w: number; h: number };

export class Surface {
  readonly width: number;
  readonly height: number;
  private readonly chars: string[][];
  private readonly tones: Tone[][];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.chars = Array.from({ length: height }, () => Array<string>(width).fill(" "));
    this.tones = Array.from({ length: height }, () => Array<Tone>(width).fill("text"));
  }

  put(x: number, y: number, value: string, tone: Tone = "text", maxWidth = this.width - x): void {
    if (y < 0 || y >= this.height || x < 0 || x >= this.width) return;
    const limit = Math.min(maxWidth, this.width - x);
    if (limit <= 0) return;
    const text = clean(value);
    const clipped = cellWidth(text) > limit;
    const end = x + limit - Number(clipped);
    for (const unit of units(text)) {
      const size = unitWidth(unit);
      if (!size) continue;
      if (x + size > end) break;
      this.chars[y][x] = unit;
      this.tones[y][x++] = tone;
      if (size === 2) {
        this.chars[y][x] = "";
        this.tones[y][x++] = tone;
      }
    }
    if (clipped) {
      this.chars[y][x] = "…";
      this.tones[y][x] = tone;
    }
  }

  box(rect: Rect, title: string, active = false): void {
    const { x, y, w, h } = rect;
    if (w < 4 || h < 3) return;
    const tone = active ? "focus" : "border";
    const rule = "─".repeat(w - 2);
    this.put(x, y, "╭" + rule + "╮", tone);
    this.put(x, y + h - 1, "╰" + rule + "╯", tone);
    for (let i = 1; i < h - 1; i++) {
      this.put(x, y + i, "│", tone);
      this.put(x + w - 1, y + i, "│", tone);
    }
    this.put(x + 2, y, " " + title + " ", active ? "accent" : "quiet", w - 5);
  }

  lines(color: boolean): string[] {
    return this.chars.map((chars, y) => {
      if (!color) return chars.join("");
      let line = "";
      let last: Tone | undefined;
      for (let x = 0; x < chars.length; x++) {
        const tone = this.tones[y][x];
        if (tone !== last) {
          line += "\x1b[0;" + colors[tone] + "m";
          last = tone;
        }
        line += chars[x];
      }

      return line + "\x1b[0m";
    });
  }
}

export function changedLines(previous: string[], next: string[], resized: boolean): string {
  let output = resized ? "\x1b[2J" : "";
  for (const [i, line] of next.entries()) {
    if (resized || line !== previous[i]) output += `\x1b[${i + 1};1H` + line;
  }

  return output;
}
