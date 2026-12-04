#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { choose, SelectionCancelled } from "./picker.ts";
import { installedPrefix, installRelease, newerRelease } from "./update.ts";

const version: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const args = process.argv.slice(2);

async function update(prefix: string, manual: boolean): Promise<boolean> {
  let release;
  try {
    release = await newerRelease(version);
  } catch (error) {
    if (manual) throw error;

    return false;
  }
  if (!release) {
    if (manual) console.log("Установлена версия " + version + ". Более новой версии в main пока нет.");

    return false;
  }
  if (!manual) {
    try {
      const answer = await choose("Доступна версия " + release.version + " · установлена " + version, [
        "Обновить",
        "Позже",
      ]);
      if (answer !== "Обновить") return false;
    } catch (error) {
      if (error instanceof SelectionCancelled) return false;
      throw error;
    }
  }
  try {
    installRelease(prefix, release);
  } catch (error) {
    if (manual) throw error;
    console.error(error instanceof Error ? error.message : String(error));

    return false;
  }
  console.log("Установлена версия " + release.version + ".");

  return true;
}

async function start(): Promise<void> {
  if (args.length === 1 && ["--version", "-v"].includes(args[0])) {
    console.log("work-analysis " + version);
    return;
  }
  const manual = args.length === 1 && args[0] === "--update";
  const prefix = installedPrefix(dirname(fileURLToPath(new URL("../package.json", import.meta.url))));
  const interactive =
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    !args.some((arg) => ["-h", "--help", "--report", "--branch"].includes(arg));
  if (manual && !prefix) throw new Error("Для обновления установите команду work-analysis по инструкции в README.");
  if (prefix && (manual || interactive)) {
    const changed = await update(prefix, manual);
    if (manual) return;
    if (changed) {
      const entry = fileURLToPath(new URL("../bin/work-analysis.mjs", import.meta.url));
      const child = spawnSync(process.execPath, [entry, ...args], { stdio: "inherit" });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      return;
    }
  }
  await import("./cli.ts");
}

try {
  await start();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
