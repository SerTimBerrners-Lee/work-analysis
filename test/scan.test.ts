import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Options, Snapshot } from "../src/domain.ts";
import { readScan, saveScan, scanScope } from "../src/scan-cache.ts";

test("Сводки разделены по подключению и фильтрам, поздняя запись старого снимка не заменяет новый", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "team-scans-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options: Options = { org: "Demo", days: 30, members: ["Bob", "alice"], team: null };
  const scope = scanScope("viewer", options);
  assert.equal(scanScope("viewer", { ...options, org: "demo", members: ["Alice", "bob", "Bob"] }), scope);
  for (const other of [
    scanScope("other", options),
    scanScope("viewer", { ...options, team: "other", members: null }),
    scanScope("viewer", { ...options, org: "other" }),
    scanScope("viewer", { ...options, days: 7 }),
    scanScope("viewer", { ...options, members: null }),
  ]) {
    assert.notEqual(other, scope);
  }
  const snapshot: Snapshot = {
    org: "Demo",
    start: 0,
    end: 10,
    projects: [],
    branches: [],
    members: null,
    warnings: [],
  };
  saveScan(dir, scope, "overview", snapshot);
  saveScan(dir, scope, "history", snapshot);
  saveScan(dir, scope, "overview", { ...snapshot, end: 9 });
  assert.equal(readScan(dir, scope, "overview")?.end, 10);
  assert.equal(readScan(dir, scope, "history", 10)?.end, 10);
  assert.equal(readScan(dir, scope, "history", 11), undefined);
  const db = new DatabaseSync(join(dir, "scans.sqlite3"));
  try {
    db.prepare("UPDATE scans SET body=? WHERE kind='overview'").run(Buffer.from("broken"));
  } finally {
    db.close();
  }
  assert.equal(readScan(dir, scope, "overview"), undefined);
  assert.equal(readScan(dir, scope, "history", 10)?.end, 10);
});

test("Первый запуск показывает один индикатор, повторный читает с диска, r обновляет с сохранением при сбое", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "team-scan-tui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, "settings.json"),
    JSON.stringify({ org: "demo", url: "http://localhost/test", model: "local", needsKey: false }),
  );
  const log = join(dir, "scans.log");
  const branches = `
    import {appendFileSync} from "node:fs";
    export async function collect(options,progress) {
      appendFileSync(${JSON.stringify(log)},options.org+"\\n");
      progress({label:"Сканирование",completed:1,total:2,active:["example"]});
      await new Promise(resolve=>setTimeout(resolve,70));
      if(process.env.SCAN_TEST_FAIL==="1") throw Error("Сбой обновления");
      const end=Date.now();
      return {org:options.org,start:end-options.days*86400000,end,projects:["example"],branches:[],members:null,warnings:[]};
    }`;
  const preload = join(dir, "preload.mjs");
  await writeFile(
    preload,
    `
    import {registerHooks} from "node:module";
    registerHooks({ resolve(id,ctx,next) {
      if(id==="./branches.ts") return {url:${JSON.stringify("data:text/javascript," + encodeURIComponent(branches))},shortCircuit:true};
      if(id==="./github.ts") return {url:"data:text/javascript,"+encodeURIComponent(
        "export const scanAccessId=async()=>'same'; export const github=()=>{}; export const query=()=>{}; export const rest=()=>{}; export const restPages=()=>{}; export const apiRepo=()=>{};"
      ),shortCircuit:true};
      return next(id,ctx);
    }});
    for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true});
    process.stdin.setRawMode = mode=>{process.stdin.isRaw=mode; return process.stdin};
    Object.assign(process.stdout,{columns:120,rows:30});
  `,
  );
  async function run(refresh?: "success" | "fail"): Promise<string> {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(preload).href, fileURLToPath(new URL("../src/cli.ts", import.meta.url))],
      {
        env: {
          ...process.env,
          TEAM_REVIEW_HOME: dir,
          TEAM_REVIEW_ORG: "demo",
          TEAM_REVIEW_API_URL: "http://localhost/test",
          TEAM_REVIEW_MODEL: "local",
          NO_COLOR: "1",
          SCAN_TEST_FAIL: refresh === "fail" ? "1" : "",
        },
      },
    );
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
    async function waitFor(text: string): Promise<void> {
      const limit = Date.now() + 10000;
      while (!output.includes(text) && child.exitCode === null && Date.now() < limit) await delay(15);
      assert.ok(output.includes(text), text + " missing: " + output.slice(-800));
    }
    try {
      await waitFor(refresh ? "сохранено" : "1 реп.");
      if (refresh) {
        child.stdin.write("r");
        await waitFor(refresh === "fail" ? "Сбой обновления" : "обновлено");
      }
      child.stdin.write("q");
      assert.equal(await done, 0);

      return output;
    } finally {
      if (child.exitCode === null) child.kill();
      await done;
    }
  }
  const cold = await run();
  assert.equal(cold.match(/50%  1\/2/g)?.length, 1);
  assert.doesNotMatch(cold, /◉ Сканирование/);
  const warm = await run();
  assert.match(warm, /сохранено/);
  assert.doesNotMatch(warm, /Сканирование/);
  const fresh = await run("success");
  assert.match(fresh, /◉ Сканирование/);
  await run("fail");
  assert.match(await run(), /сохранено/);
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 3);
});
