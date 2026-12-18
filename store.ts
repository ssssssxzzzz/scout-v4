/**
 * Durable store for Scout v2.
 * Production: Postgres (Railway DATABASE_URL) — one kv table.
 * Local/test without DATABASE_URL: in-memory store (state resets on restart;
 * logged loudly so it is never mistaken for production persistence).
 */
import pg from "pg";
import type { DurableJson, DurableStore } from "./lib/durable-store.ts";

export class MemoryStore implements DurableStore {
  private map = new Map<string, DurableJson>();
  async get(key: string): Promise<DurableJson | undefined> {
    return this.map.get(key);
  }
  async put(key: string, value: DurableJson): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async listKeys(prefix: string): Promise<string[]> {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }
}

export class PgStore implements DurableStore {
  private pool: pg.Pool;
  private ready: Promise<void>;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
    this.ready = this.pool
      .query(
        `CREATE TABLE IF NOT EXISTS scout_kv (
           key TEXT PRIMARY KEY,
           value JSONB NOT NULL,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      )
      .then(() => undefined);
  }

  async get(key: string): Promise<DurableJson | undefined> {
    await this.ready;
    const r = await this.pool.query("SELECT value FROM scout_kv WHERE key = $1", [key]);
    if (r.rowCount === 0) return undefined;
    return r.rows[0].value as DurableJson;
  }

  async put(key: string, value: DurableJson): Promise<void> {
    await this.ready;
    await this.pool.query(
      `INSERT INTO scout_kv (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  async delete(key: string): Promise<void> {
    await this.ready;
    await this.pool.query("DELETE FROM scout_kv WHERE key = $1", [key]);
  }

  async listKeys(prefix: string): Promise<string[]> {
    await this.ready;
    const r = await this.pool.query("SELECT key FROM scout_kv WHERE key LIKE $1", [`${prefix}%`]);
    return r.rows.map((row: { key: string }) => row.key);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createStore(): { store: DurableStore; kind: "postgres" | "memory" } {
  const url = (process.env.DATABASE_URL ?? "").trim();
  if (url !== "") {
    return { store: new PgStore(url), kind: "postgres" };
  }
  console.warn(
    "[scout] DATABASE_URL unset — using IN-MEMORY store. Watchlist/suppression/lead state will reset on restart. Set DATABASE_URL (Railway Postgres) for production.",
  );
  return { store: new MemoryStore(), kind: "memory" };
}
