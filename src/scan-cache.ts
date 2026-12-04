import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import type { Options, Snapshot } from "./domain.ts";

type Kind = "overview" | "history";

export function scanScope(access: string, options: Options): string {
  const members = options.members && [...new Set(options.members.map((name) => name.toLowerCase()))].sort();
  const key = [1, access, options.org.toLowerCase(), options.days, options.team?.toLowerCase() ?? null, members];

  return createHash("sha256").update(JSON.stringify(key)).digest("hex");
}

function openCache(directory: string): DatabaseSync {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "scans.sqlite3");
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS scans (
        scope TEXT NOT NULL, kind TEXT NOT NULL, asof INTEGER NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY (scope, kind)
      ) WITHOUT ROWID;`);
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}

export function readScan(directory: string, scope: string, kind: Kind, end?: number): Snapshot | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = openCache(directory);
    const row = db.prepare("SELECT asof,body FROM scans WHERE scope=? AND kind=?").get(scope, kind);
    if (!row || !(row.body instanceof Uint8Array) || (end !== undefined && row.asof !== end)) return;
    const snapshot: Snapshot = JSON.parse(gunzipSync(row.body).toString("utf8"));
    if (
      snapshot.end !== row.asof ||
      !Array.isArray(snapshot.branches) ||
      !Array.isArray(snapshot.projects) ||
      !Array.isArray(snapshot.warnings)
    )
      return;
    const projects = new Set(snapshot.projects);
    for (const branch of snapshot.branches) {
      if (!projects.has(branch.repo) || !Array.isArray(branch.commits) || !Array.isArray(branch.senders)) return;
      // GitHub logins can coincide with Object.prototype properties.
      branch.sendHistory = Object.assign(Object.create(null), branch.sendHistory);
      branch.pushHistory = Object.assign(Object.create(null), branch.pushHistory);
    }

    return snapshot;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export function saveScan(directory: string, scope: string, kind: Kind, snapshot: Snapshot): void {
  const body = gzipSync(JSON.stringify(snapshot), { level: 1 });
  const db = openCache(directory);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO scans (scope,kind,asof,body) VALUES (?,?,?,?)
      ON CONFLICT(scope,kind) DO UPDATE SET asof=excluded.asof, body=excluded.body
      WHERE excluded.asof>=scans.asof`,
    ).run(scope, kind, snapshot.end, body);
    db.exec(`DELETE FROM scans WHERE scope IN (
      SELECT scope FROM scans GROUP BY scope ORDER BY max(asof) DESC,scope LIMIT -1 OFFSET 12
    ); COMMIT;`);
  } finally {
    db.close();
  }
}
