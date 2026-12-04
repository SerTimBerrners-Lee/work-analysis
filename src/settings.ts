import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { github, query } from "./github.ts";
import { checkModel, completionUrl } from "./model-api.ts";
import type { ModelConnection } from "./model-api.ts";

export function dataDirectory(): string {
  return (
    process.env.TEAM_REVIEW_HOME ||
    join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "github-team-tui")
  );
}

export type Settings = { org: string; url: string; model: string; needsKey: boolean; protectedKey?: string };

export async function readSettings(): Promise<Settings | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(dataDirectory(), "settings.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const value = JSON.parse(raw) as Settings;
  if (
    !value ||
    typeof value.org !== "string" ||
    typeof value.model !== "string" ||
    !value.model.trim() ||
    typeof value.needsKey !== "boolean" ||
    !/^[a-z\d][\w-]*$/i.test(value.org)
  )
    throw new Error("Проверьте настройки через --setup.");
  value.url = completionUrl(value.url);

  return value;
}

async function saveSettings(settings: Settings): Promise<void> {
  const directory = dataDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(settings), { mode: 0o600, flag: "wx" });
    await rename(temp, join(directory, "settings.json"));
  } finally {
    await rm(temp, { force: true });
  }
}

// Windows protects the key for this OS account. The secret travels only through the child's pipes.
async function windowsKey(value: string, save: boolean): Promise<string> {
  const ps =
    "Add-Type -AssemblyName System.Security; $ErrorActionPreference='Stop'; $s=[Console]::In.ReadToEnd();" +
    (save
      ? "$b=[Text.Encoding]::UTF8.GetBytes($s); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser')))"
      : "$b=[Convert]::FromBase64String($s); [Console]::Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.stdin.on("error", reject);
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(output)
        : reject(new Error("Windows не смогла обработать ключ. Откройте настройки через --setup.")),
    );
    child.stdin.end(value, "utf8");
  });
}

async function ask(label: string, fallback = "", secret = false): Promise<string> {
  const mute = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: secret ? mute : process.stdout,
    terminal: true,
    historySize: 0,
  });
  const controller = new AbortController();
  rl.once("SIGINT", () => controller.abort());
  rl.once("close", () => controller.abort());
  try {
    const prompt = label + (fallback && !secret ? " [" + fallback + "]" : "") + ": ";
    if (secret) process.stdout.write(prompt);

    return (await rl.question(secret ? "" : prompt, { signal: controller.signal })).trim() || fallback;
  } finally {
    rl.close();
    if (secret) process.stdout.write("\n");
  }
}

async function login(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("gh", ["auth", "login", "--hostname", "github.com", "--web"], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error("Вход в GitHub не завершён."))));
  });
}

async function savedKey(previous: Settings | undefined, url: string): Promise<string | undefined> {
  return previous?.protectedKey && previous.url === url && process.platform === "win32"
    ? windowsKey(previous.protectedKey, false)
    : undefined;
}

function environmentKey(previous: Settings | undefined, url: string): string | undefined {
  const address = process.env.TEAM_REVIEW_API_URL;
  if (address) {
    try {
      return completionUrl(address) === url ? process.env.TEAM_REVIEW_API_KEY : undefined;
    } catch {
      return undefined;
    }
  }

  return previous?.needsKey && previous.url === url ? process.env.TEAM_REVIEW_API_KEY : undefined;
}

export async function configuredModel(previous: Settings | undefined, interactive = false): Promise<ModelConnection> {
  const address = process.env.TEAM_REVIEW_API_URL || previous?.url;
  const model = process.env.TEAM_REVIEW_MODEL || previous?.model;
  if (!address || !model) throw new Error("Подключите модель при запуске приложения или через npm start -- --setup.");
  const url = completionUrl(address);
  let key = environmentKey(previous, url) || (await savedKey(previous, url));
  if (!key && previous?.url === url && previous.needsKey) {
    if (!interactive) throw new Error("Для сервиса модели требуется TEAM_REVIEW_API_KEY.");
    key = await ask("Ключ API модели", "", true);
    if (!key) throw new Error("Сервис модели требует ключ.");
  }
  return { url, model, key };
}

export async function setup(
  previous?: Settings,
  orgHint?: string,
): Promise<{ settings: Settings; connection: ModelConnection }> {
  console.log("Подключения GitHub Team TUI");
  let user: string;
  try {
    user = (await github(["user", "--jq", ".login"])).trim();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/auth login|authentication|authenticate|401|GH_TOKEN/i.test(error.message) ||
      /Установите GitHub CLI/.test(error.message)
    )
      throw error;
    await login();
    user = (await github(["user", "--jq", ".login"])).trim();
  }
  console.log("GitHub · " + user);
  let organizations: string[] = [];
  try {
    organizations = (await github(["--paginate", "user/orgs?per_page=100", "--jq", ".[].login"]))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (error) {
    if (!(error instanceof Error) || !/403/.test(error.message)) throw error;
    console.log("GitHub ограничил список организаций. Введите название вручную.");
  }
  for (const [i, name] of organizations.entries()) console.log(String(i + 1) + ". " + name);
  let org: string;
  for (;;) {
    const choice = await ask(
      "Название или номер организации",
      orgHint || previous?.org || (organizations.length === 1 ? organizations[0] : ""),
    );
    org = /^\d+$/.test(choice) && organizations[Number(choice) - 1] ? organizations[Number(choice) - 1] : choice;
    if (!/^[a-z\d][\w-]*$/i.test(org)) {
      console.log("Укажите название организации GitHub.");
      continue;
    }
    try {
      const result = await query<{ organization: { login: string; repositories: { totalCount: number } } | null }>(
        "query($org:String!){organization(login:$org){login repositories(first:1){totalCount}}}",
        { org },
      );
      if (!result.organization) {
        console.log("Организация недоступна для этой учётной записи.");
        continue;
      }
      org = result.organization.login;
      console.log("Доступно репозиториев: " + result.organization.repositories.totalCount);
      break;
    } catch (error) {
      if (!(error instanceof Error) || !/404|403|not resolve|forbidden|not accessible/i.test(error.message))
        throw error;
      console.log("Организация недоступна для этой учётной записи.");
    }
  }
  console.log("При открытии ветки или коммита фрагменты изменений получит выбранная модель.");
  let address = process.env.TEAM_REVIEW_API_URL || previous?.url || "";
  let model = process.env.TEAM_REVIEW_MODEL || previous?.model || "";
  for (;;) {
    const input = await ask("Полный адрес для запросов к модели", address);
    let url: string;
    try {
      url = completionUrl(input);
    } catch (error) {
      console.log((error as Error).message);
      continue;
    }
    address = url;
    model = await ask("Имя модели", model);
    if (!model) {
      console.log("Введите имя модели из вашего сервиса.");
      continue;
    }
    const envKey = environmentKey(previous, url);
    const previousKey = await savedKey(previous, url).catch(() => undefined);
    const entered = await ask(
      "Ключ API" +
        (previousKey || envKey ? " (Enter сохранит текущий, минус уберёт ключ)" : " (Enter для сервиса без ключа)"),
      "",
      true,
    );
    const key = entered === "-" ? undefined : entered || envKey || previousKey;
    const connection = { url, model, key };
    try {
      await checkModel(connection);
    } catch (error) {
      console.log("Проверка модели не прошла. " + (error as Error).message);
      continue;
    }
    const settings: Settings = { org, url, model, needsKey: Boolean(key) };
    if (key && process.platform === "win32" && (Boolean(entered) || key !== envKey))
      settings.protectedKey = await windowsKey(key, true);
    await saveSettings(settings);
    console.log("Подключено · " + org + " · " + model);
    return { settings, connection };
  }
}
