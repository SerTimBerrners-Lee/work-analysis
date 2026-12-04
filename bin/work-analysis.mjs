#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

// Node's default loader skips TypeScript inside node_modules. Only handle this app's own source.
const source = new URL("../src/", import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(source) || !url.endsWith(".ts")) return nextLoad(url, context);

    return {
      format: "module",
      source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
      shortCircuit: true,
    };
  },
});

await import("../src/launcher.ts");
