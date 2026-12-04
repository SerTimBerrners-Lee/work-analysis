import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { listModels } from "../src/model-api.ts";
import type { Settings } from "../src/settings.ts";

test("Мастер исправляет только ключ, /model меняет модель, /settings переключает организацию", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "team-settings-"));
  const requests: string[] = [];
  const probes: string[] = [];
  const secret = "local-test-credential";
  const server = createServer(async (req, res): Promise<void> => {
    requests.push(req.method + " " + req.url);
    if (req.headers.authorization !== "Bearer " + secret) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    probes.push(JSON.parse(raw).model);
    res.end(JSON.stringify({ choices: [{ message: { content: '{"connected":true}' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const github = `
    export const scanAccessId = async () => 'test-access';
    export const github = async (args) => args[0] === 'user' ? 'tester' : 'alpha\\nbeta';
    export const query = async (_, {org}) => ({organization:{login:org,repositories:{totalCount:0,nodes:[]}}});
    export const pages = async () => [];
    export const rest = async () => ({});
    export const restPages = async () => [];
    export const apiRepo = () => '';
  `;
  // Feed real key sequences through the CLI; replace only the TTY flags and remote GitHub repository list.
  const preload = `
    import {registerHooks} from 'node:module';
    registerHooks({ resolve(id, ctx, next) {
      return id === './github.ts' ? {url:${JSON.stringify("data:text/javascript," + encodeURIComponent(github))},shortCircuit:true} : next(id,ctx);
    }});
    for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream,'isTTY',{value:true});
    process.stdin.setRawMode = mode => {process.stdin.isRaw=mode; return process.stdin};
    Object.assign(process.stdout,{columns:110,rows:30});
  `;
  const env: NodeJS.ProcessEnv = { ...process.env, TEAM_REVIEW_HOME: home, NO_COLOR: "1" };
  for (const name of ["TEAM_REVIEW_API_URL", "TEAM_REVIEW_API_KEY", "TEAM_REVIEW_ORG", "TEAM_REVIEW_MODEL"])
    delete env[name];
  const child = spawn(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
    ],
    { env, stdio: "pipe" },
  );
  const exit = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exit;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { force: true, recursive: true });
  });
  let output = "";
  let offset = 0;
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
  async function waitFor(text: string): Promise<void> {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      const shown = stripVTControlCharacters(output.slice(offset));
      if (shown.includes(text)) {
        offset = output.length;
        return;
      }
      if (child.exitCode !== null) break;
      await delay(15);
    }
    assert.fail(
      "Ожидался экран «" + text + "». " + stripVTControlCharacters(output.slice(-1000)).replaceAll(secret, "***"),
    );
  }
  async function respond(prompt: string, keys: string): Promise<void> {
    await waitFor(prompt);
    child.stdin.write(keys);
  }
  const settings = async (): Promise<Settings> => JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
  await respond("Организация GitHub", "alp\r");
  await respond("Полный адрес", address + "/backend-api/codex\r");
  await respond("Куда отправлять запросы", "\r");
  await respond("Ключ API", "wrong\r");
  await respond("Что изменить", "\r");
  await respond("Ключ API", secret + "\r");
  await respond("Модель для анализа", "\x1b[B\r");
  await respond("Последние ветки", "/model\r");
  assert.equal((await settings()).model, "model-b");
  await respond("Модель для анализа", "model-a\r");
  await respond("Последние ветки", "/settings\r");
  await respond("Настройки", "Организация\r");
  await respond("Организация GitHub", "beta\r");
  await respond("Последние ветки", "m");
  await respond("Модель для анализа", "\x1b");
  await respond("Последние ветки", "q");
  assert.equal(await exit, 0);

  const saved = await settings();
  assert.equal(saved.org, "beta");
  assert.equal(saved.url, address + "/v1/chat/completions");
  assert.equal(saved.model, "model-a");
  assert.deepEqual(probes, ["model-b", "model-a"]);
  assert.ok(requests.every((path) => ["GET /v1/models", "POST /v1/chat/completions"].includes(path)));
  assert.equal(output.includes(secret), false);
  assert.equal(JSON.stringify(saved).includes(secret), false);
});

test("Каталог сохраняет префикс сервиса и не обращается к произвольному пути модели", async (t) => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    if (req.url === "/redirect/models") {
      res.writeHead(302, { Location: "/unselected/models" }).end();
      return;
    }
    res.end(JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "b" }, null, { id: "" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const host = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  assert.deepEqual(await listModels({ url: host + "/custom/review" }), []);
  assert.deepEqual(await listModels({ url: host + "/service/v1/chat/completions/" }), ["a", "b"]);
  await assert.rejects(listModels({ url: host + "/redirect/chat/completions", key: "test-key" }));
  assert.deepEqual(paths, ["/service/v1/models", "/redirect/models"]);
});
