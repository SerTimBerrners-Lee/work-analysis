import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { newerRelease } from "../src/update.ts";

const sha = "a".repeat(40);

test("Обновление сравнивает номера версий по частям и читает манифест выбранного коммита", async () => {
  const request: typeof fetch = async (url) => {
    if (String(url).endsWith("/commits/main")) return new Response(sha);
    assert.equal(
      String(url),
      "https://raw.githubusercontent.com/SerTimBerrners-Lee/work-analysis/" + sha + "/package.json",
    );
    return Response.json({ name: "github-team-tui", version: "0.10.0" });
  };
  assert.deepEqual(await newerRelease("0.9.9", request), { version: "0.10.0", sha });
  assert.equal(await newerRelease("0.10.0", request), undefined);
  assert.equal(await newerRelease("1.0.0", request), undefined);
  await assert.rejects(
    newerRelease("0.2.0", async () => new Response("../other")),
    /неизвестную версию/,
  );
  await assert.rejects(
    newerRelease("0.2.0", async () => new Response(null, { status: 503 })),
    /503/,
  );
});

test("Установленная команда предлагает обновление, продолжает после отказа и перезапускает принятую версию", async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), "work analysis update "));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const packageDir = join(prefix, windows ? "" : "lib", "node_modules", "github-team-tui");
  await mkdir(join(prefix, "bin"), { recursive: true });
  await mkdir(packageDir, { recursive: true });
  await writeFile(windows ? join(prefix, "work-analysis.cmd") : join(prefix, "bin", "work-analysis"), "");
  await cp(new URL("../src/", import.meta.url), join(packageDir, "src"), { recursive: true });
  await cp(new URL("../bin/", import.meta.url), join(packageDir, "bin"), { recursive: true });
  const manifest = join(packageDir, "package.json");
  await writeFile(manifest, JSON.stringify({ name: "github-team-tui", type: "module", version: "0.2.0" }));
  await writeFile(
    join(packageDir, "src", "cli.ts"),
    'import {readFileSync} from "node:fs"; console.log("OPEN",JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8")).version,...process.argv.slice(2));',
  );
  // Use real keyboard handling, prefix detection and restart. Stand in for the two external services.
  const preload = join(prefix, "updates.mjs");
  await writeFile(
    preload,
    `
    import cp from "node:child_process";
    import {syncBuiltinESMExports} from "node:module";
    import {writeFileSync} from "node:fs";
    const original = cp.spawnSync;
    cp.spawnSync = (cmd,args,opts) => {
      if (!args.includes("install")) return original(cmd,args,opts);
      if (args.at(-1)!==${JSON.stringify("https://codeload.github.com/SerTimBerrners-Lee/work-analysis/tar.gz/" + sha)} || args[args.indexOf("--prefix")+1]!==${JSON.stringify(prefix)})
        throw Error("wrong installation target");
      writeFileSync(${JSON.stringify(manifest)},JSON.stringify({name:"github-team-tui",type:"module",version:"0.3.0"}));
      return {status:0};
    };
    syncBuiltinESMExports();
    globalThis.fetch = async url=>{
      console.log("CHECK");
      if (process.env.TEST_RELEASE_OFFLINE) throw Error("offline");
      return String(url).endsWith("/main") ? new Response("${sha}") : Response.json({name:"github-team-tui",version:"0.3.0"});
    };
    for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true});
    process.stdin.setRawMode = mode=>{process.stdin.isRaw=mode; return process.stdin};
  `,
  );
  function run(args: string[], input = "", offline = false): string {
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, join(packageDir, "bin", "work-analysis.mjs"), ...args],
      {
        input,
        encoding: "utf8",
        timeout: 12000,
        env: { ...process.env, NO_COLOR: "1", TEST_RELEASE_OFFLINE: offline ? "1" : "" },
      },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);

    return result.stdout;
  }
  assert.doesNotMatch(run(["--version"]), /CHECK/);
  assert.doesNotMatch(run(["--report"]), /CHECK/);
  assert.match(run(["--org", "demo"], "", true), /OPEN 0\.2\.0 --org demo/);
  assert.match(run(["--org", "demo"], "\x1b[B\r"), /OPEN 0\.2\.0 --org demo/);
  assert.match(run(["--org", "demo"], "\r"), /OPEN 0\.3\.0 --org demo/);
  assert.match(run(["--update"]), /Более новой версии/);
});
