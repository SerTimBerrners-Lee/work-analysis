import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

const repository = "SerTimBerrners-Lee/work-analysis";
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export type Release = { version: string; sha: string };

export async function newerRelease(installed: string, request: typeof fetch = fetch): Promise<Release | undefined> {
  const signal = AbortSignal.timeout(3500);
  const head = await request("https://api.github.com/repos/" + repository + "/commits/main", {
    headers: { Accept: "application/vnd.github.sha", "User-Agent": "work-analysis" },
    signal,
  });
  if (!head.ok) throw new Error("Проверка версии на GitHub вернула HTTP " + head.status + ".");
  const sha = (await head.text()).trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("GitHub вернул неизвестную версию основной ветки.");

  const manifest = await request("https://raw.githubusercontent.com/" + repository + "/" + sha + "/package.json", {
    signal,
  });
  if (!manifest.ok) throw new Error("Не удалось прочитать номер версии на GitHub.");
  const { name, version } = await manifest.json();
  if (
    name !== "github-team-tui" ||
    typeof version !== "string" ||
    !stableVersion.test(version) ||
    !stableVersion.test(installed)
  )
    throw new Error("Некорректный номер версии приложения.");

  const current = installed.split(".").map(BigInt);
  const latest = version.split(".").map(BigInt);
  const different = latest.findIndex((part, i) => part !== current[i]);

  return different >= 0 && latest[different] > current[different] ? { version, sha } : undefined;
}

export function installedPrefix(packageDir: string): string | undefined {
  const modules = dirname(packageDir);
  if (basename(modules) !== "node_modules") return;
  const parent = dirname(modules);
  if (process.platform === "win32") return existsSync(join(parent, "work-analysis.cmd")) ? parent : undefined;
  const prefix = dirname(parent);

  return basename(parent) === "lib" && existsSync(join(prefix, "bin", "work-analysis")) ? prefix : undefined;
}

export function installRelease(prefix: string, release: Release): void {
  if (!/^[a-f0-9]{40}$/.test(release.sha)) throw new Error("Не удалось определить версию для установки.");
  const args = [
    "install",
    "--global",
    "--prefix",
    prefix,
    "https://codeload.github.com/" + repository + "/tar.gz/" + release.sha,
  ];
  let command = "npm";
  if (process.platform === "win32") {
    const dirs = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
    const npm = dirs
      .map((dir) => join(dir, "node_modules", "npm", "bin", "npm-cli.js"))
      .find((file) => existsSync(file));
    if (!npm) throw new Error("Не удалось найти npm рядом с Node.js или в PATH.");
    command = process.execPath;
    args.unshift(npm);
  }
  const result = spawnSync(command, args, { stdio: "inherit", shell: false, windowsHide: true });
  if (result.error || result.status !== 0)
    throw new Error("npm не завершил обновление. Повторите команду work-analysis --update.");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (manifest.version !== release.version) throw new Error("После установки номер версии не совпал с ожидаемым.");
}
