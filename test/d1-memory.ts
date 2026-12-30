import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

type Stmt = {
  bind: (...args: unknown[]) => Stmt;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ meta: { changes: number } }>;
};

export function memoryD1(schemaSql: string): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const wrap = (sql: string, args: unknown[] = []): Stmt => ({
    bind: (...next: unknown[]) => wrap(sql, next),
    first: async <T>() => {
      const row = db.prepare(sql).get(...args as never[]) as T | undefined;
      return row ?? null;
    },
    all: async <T>() => ({ results: db.prepare(sql).all(...args as never[]) as T[] }),
    run: async () => {
      const info = db.prepare(sql).run(...args as never[]);
      return { meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (stmts: Stmt[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    exec: async (sql: string) => { db.exec(sql); return { count: 0, duration: 0 }; },
  } as unknown as D1Database;
}

export function loadSql(path: string): string {
  return readFileSync(path, "utf8");
}

export function memoryR2(): R2Bucket {
  const store = new Map<string, { bytes: Uint8Array; type: string }>();
  return {
    put: async (key: string, value: ArrayBuffer | Uint8Array | string) => {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);
      store.set(key, { bytes, type: "application/octet-stream" });
    },
    get: async (key: string) => {
      const hit = store.get(key);
      if (!hit) return null;
      return {
        body: hit.bytes,
        arrayBuffer: async () => hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength),
        httpMetadata: { contentType: hit.type },
        httpEtag: "etag",
      };
    },
    delete: async (key: string) => { store.delete(key); },
  } as unknown as R2Bucket;
}
