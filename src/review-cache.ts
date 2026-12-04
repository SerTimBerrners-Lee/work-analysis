import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export type CachedReview = { lines: string[]; cached: boolean };

type Entry = { body: Uint8Array | null; owner: string; touched: number };

export async function cachedReview(
  directory: string,
  key: string,
  generate: () => Promise<string[]>,
  signal?: AbortSignal,
): Promise<CachedReview> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "reviews.sqlite3"));
  const owner = randomUUID();
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA page_size=4096;
      PRAGMA max_page_count=1024;
      CREATE TABLE IF NOT EXISTS reviews (
        key TEXT PRIMARY KEY, body BLOB, owner TEXT NOT NULL, touched INTEGER NOT NULL
      ) WITHOUT ROWID;`);
    const get = db.prepare("SELECT body,owner,touched FROM reviews WHERE key=?");
    const release = db.prepare("DELETE FROM reviews WHERE key=? AND owner=? AND body IS NULL");
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      db.exec("BEGIN IMMEDIATE");
      let acquired = false;
      try {
        const row = get.get(key) as Entry | undefined;
        if (row?.body) {
          let lines: unknown;
          try {
            lines = JSON.parse(inflateRawSync(row.body, { maxOutputLength: 16_384 }).toString("utf8"));
          } catch {
            /* Regenerate just this damaged entry. */
          }
          if (Array.isArray(lines) && lines.length && lines.every((line) => typeof line === "string")) {
            db.prepare("UPDATE reviews SET touched=? WHERE key=?").run(now, key);
            db.exec("COMMIT");
            return { lines, cached: true };
          }
        }
        // Actual requests share a shorter deadline. Abandoned claims expire after a crash.
        if (!row || row.body || now - row.touched >= 150_000) {
          db.prepare("DELETE FROM reviews WHERE body IS NULL AND touched < ?").run(now - 150_000);
          db.prepare("INSERT OR REPLACE INTO reviews VALUES(?,NULL,?,?)").run(key, owner, now);
          acquired = true;
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (!acquired) {
        await delay(250, undefined, { signal });
        continue;
      }
      try {
        const lines = await generate();
        const body = deflateRawSync(Buffer.from(JSON.stringify(lines)));
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare(
            "DELETE FROM reviews WHERE key IN (SELECT key FROM reviews WHERE body IS NOT NULL ORDER BY touched DESC LIMIT -1 OFFSET 255)",
          ).run();
          db.prepare("UPDATE reviews SET body=?,touched=? WHERE key=? AND owner=?").run(body, Date.now(), key, owner);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        return { lines, cached: false };
      } finally {
        release.run(key, owner);
      }
    }
  } finally {
    db.close();
  }
}
