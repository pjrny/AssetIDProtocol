import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/index.ts";
import { patronjourneyProfileRoutes } from "../src/patronjourney-profile.ts";
import { loadSql, memoryD1, memoryR2 } from "./d1-memory.ts";
import { encodePng } from "../src/shared/png.ts";

const SECRET = "pj-secret-test";
const REF = "a".repeat(64);

function pngBytes() {
  const data = new Uint8Array(16 * 16 * 4);
  data.fill(180);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return encodePng({ width: 16, height: 16, data });
}

function env() {
  return {
    DB: memoryD1(loadSql(new URL("../schema.sql", import.meta.url).pathname)),
    ASSET_FILES: memoryR2(),
    ASSETS: { fetch: async () => new Response("asset") },
    NOTIFICATIONS: { send: async () => {} },
    PUBLIC_BASE_URL: "https://example.test",
    NOTIFICATION_MODE: "webhook",
    PJ_PROFILE_INTERNAL_SECRET: SECRET,
    RATE_LIMIT_PER_MINUTE: "1000",
  } as any;
}

const handler = createHandler({ extraRoutes: [patronjourneyProfileRoutes] });

async function register(e: any, version: number, secret = SECRET) {
  const form = new FormData();
  form.set("file", new File([await pngBytes()], "p.png", { type: "image/png" }));
  form.set("externalRef", REF);
  form.set("photoVersion", String(version));
  return handler.fetch(new Request("https://example.test/internal/patronjourney-profile/register", {
    method: "POST", headers: { "x-internal-secret": secret }, body: form,
  }), e);
}

describe("patronjourney profile asset routes", () => {
  it("returns 404 when the secret is unset", async () => {
    const e = env();
    e.PJ_PROFILE_INTERNAL_SECRET = undefined;
    const res = await register(e, 1);
    assert.equal(res.status, 404);
  });

  it("registers, is idempotent, hides download and private fields", async () => {
    const e = env();
    const first = await register(e, 1);
    assert.equal(first.status, 201);
    const body = await first.json() as any;
    assert.equal(body.existing, false);
    assert.match(body.assetId, /^ast_/);
    assert.match(body.watermarkId, /^[0-9a-f]{20}$/);

    const again = await register(e, 1);
    assert.equal(again.status, 200);
    const againBody = await again.json() as any;
    assert.equal(againBody.existing, true);
    assert.equal(againBody.assetId, body.assetId);

    const dl = await handler.fetch(new Request(`https://example.test/api/assets/${body.assetId}/download`), e);
    assert.equal(dl.status, 404);

    const meta = await (await handler.fetch(new Request(`https://example.test/api/assets/${body.assetId}`), e)).json() as any;
    assert.equal(meta.source, "patronjourney-profile");
    assert.equal(meta.external_ref, undefined);
    assert.equal(meta.creator_name, undefined);

    const page = await (await handler.fetch(new Request(`https://example.test/verify/${body.assetId}`), e)).text();
    assert.equal(page.includes(REF), false);
    assert.equal(page.includes("Download"), false);
    assert.equal(page.includes("@"), false);

    const features = await e.DB.prepare("SELECT asset_id FROM visual_features WHERE asset_id=?").bind(body.assetId).first();
    assert.equal(features, null);
  });

  it("rejects SVG and bad secrets", async () => {
    const e = env();
    const form = new FormData();
    form.set("file", new File([new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")], "a.svg", { type: "image/svg+xml" }));
    form.set("externalRef", REF);
    form.set("photoVersion", "1");
    const svg = await handler.fetch(new Request("https://example.test/internal/patronjourney-profile/register", {
      method: "POST", headers: { "x-internal-secret": SECRET }, body: form,
    }), e);
    assert.equal(svg.status, 400);

    const bad = await register(e, 1, "wrong");
    assert.equal(bad.status, 401);
  });

  it("lets two partners mint the same photo bytes", async () => {
    const e = env();
    const bytes = await pngBytes();
    const mint = async (ref: string) => {
      const form = new FormData();
      form.set("file", new File([bytes], "p.png", { type: "image/png" }));
      form.set("externalRef", ref);
      form.set("photoVersion", "1");
      return handler.fetch(new Request("https://example.test/internal/patronjourney-profile/register", {
        method: "POST", headers: { "x-internal-secret": SECRET }, body: form,
      }), e);
    };
    const a = await mint("a".repeat(64));
    const b = await mint("b".repeat(64));
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const aj = await a.json() as any;
    const bj = await b.json() as any;
    assert.notEqual(aj.assetId, bj.assetId);

    const pub = new FormData();
    pub.set("file", new File([bytes], "p.png", { type: "image/png" }));
    pub.set("title", "same bytes");
    const firstPublic = await handler.fetch(new Request("https://example.test/api/assets", { method: "POST", body: pub }), e);
    assert.equal(firstPublic.status, 201);
    const again = new FormData();
    again.set("file", new File([bytes], "p.png", { type: "image/png" }));
    const secondPublic = await handler.fetch(new Request("https://example.test/api/assets", { method: "POST", body: again }), e);
    assert.equal(secondPublic.status, 409);
  });

  it("fails closed when the profile migrations are not applied", async () => {
    const e = env();
    e.DB = memoryD1(`
      CREATE TABLE creators (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, email TEXT, webhook_url TEXT, created_at TEXT NOT NULL);
      CREATE TABLE assets (
        id TEXT PRIMARY KEY, creator_id TEXT NOT NULL, title TEXT NOT NULL, r2_key TEXT NOT NULL, mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL UNIQUE, watermark_id TEXT NOT NULL UNIQUE, c2pa_status TEXT NOT NULL DEFAULT 'pending',
        license_code TEXT NOT NULL DEFAULT 'ARR', license_url TEXT, max_downloads INTEGER, download_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'web', external_ref TEXT, external_meta TEXT
      );
      CREATE TABLE rate_limits (key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE visual_features (asset_id TEXT PRIMARY KEY, feature_json TEXT NOT NULL, model_version TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    const res = await register(e, 1);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as any).error, "migration required");
    const health = await handler.fetch(new Request("https://example.test/api/health"), e);
    assert.equal(health.status, 200);
  });

  it("hard-deletes every version and is idempotent", async () => {
    const e = env();
    const a = await (await register(e, 1)).json() as any;
    // second version needs different bytes
    const form = new FormData();
    const data = new Uint8Array(16 * 16 * 4); data.fill(90);
    form.set("file", new File([await encodePng({ width: 16, height: 16, data })], "p.png", { type: "image/png" }));
    form.set("externalRef", REF);
    form.set("photoVersion", "2");
    const second = await handler.fetch(new Request("https://example.test/internal/patronjourney-profile/register", {
      method: "POST", headers: { "x-internal-secret": SECRET }, body: form,
    }), e);
    assert.equal(second.status, 201);

    const del = await handler.fetch(new Request("https://example.test/internal/patronjourney-profile/delete", {
      method: "POST", headers: { "x-internal-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: REF }),
    }), e);
    assert.equal(del.status, 200);
    assert.equal(((await del.json()) as any).deleted, 2);
    const gone = await handler.fetch(new Request(`https://example.test/api/assets/${a.assetId}`), e);
    assert.equal(gone.status, 404);

    const again = await handler.fetch(new Request("https://example.test/internal/patronjourney-profile/delete", {
      method: "POST", headers: { "x-internal-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: REF }),
    }), e);
    assert.equal(((await again.json()) as any).deleted, 0);
  });
});
