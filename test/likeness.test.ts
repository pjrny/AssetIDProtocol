import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/index.ts";
import { likenessRoutes, purgeExpiredLikeness } from "../src/likeness.ts";
import { loadSql, memoryD1, memoryR2 } from "./d1-memory.ts";
import { encodePng } from "../src/shared/png.ts";

const SECRET = "likeness-secret-test";
const MASTER = Buffer.alloc(32, 7).toString("base64");
const REF = "c".repeat(64);
const FORBIDDEN = /face|body|biometric/i;

function env(opts: { vectors?: boolean } = {}) {
  const vectors = opts.vectors === false ? undefined : memoryVectors();
  return {
    DB: memoryD1(loadSql(new URL("../schema.sql", import.meta.url).pathname)),
    ASSET_FILES: memoryR2(),
    ASSETS: { fetch: async () => new Response("asset") },
    NOTIFICATIONS: { send: async () => {} },
    PUBLIC_BASE_URL: "https://example.test",
    NOTIFICATION_MODE: "webhook",
    LIKENESS_INTERNAL_SECRET: SECRET,
    LIKENESS_MASTER_KEY: MASTER,
    LIKENESS_MATCH_THRESHOLD: "0.45",
    LIKENESS_VECTORS: vectors,
    RATE_LIMIT_PER_MINUTE: "1000",
    _vectors: vectors,
  } as any;
}

function memoryVectors() {
  const store = new Map<string, number[]>();
  return {
    upsert: async (rows: { id: string; values: number[]; metadata?: unknown }[]) => {
      for (const row of rows) {
        if (row.metadata) throw new Error("metadata not allowed");
        store.set(row.id, row.values);
      }
      return { ids: rows.map((r) => r.id), count: rows.length };
    },
    deleteByIds: async (ids: string[]) => {
      for (const id of ids) store.delete(id);
      return { ids, count: ids.length };
    },
    getByIds: async (ids: string[]) => ids.filter((id) => store.has(id)).map((id) => ({ id, values: store.get(id) })),
    _store: store,
  };
}

const handler = createHandler({ extraRoutes: [likenessRoutes] });

function templateB64(seed: number, dim = 512): string {
  const f = new Float32Array(dim);
  for (let i = 0; i < dim; i++) f[i] = Math.sin(seed * 0.17 + i * 0.01);
  return Buffer.from(f.buffer).toString("base64");
}

function templates(n: number, seed = 1, dim = 512): string[] {
  return Array.from({ length: n }, (_, i) => templateB64(seed + i, dim));
}

function enrollBody(over: Record<string, unknown> = {}) {
  return {
    externalRef: REF,
    model: "insightface-buffalo_l",
    dim: 512,
    templates: templates(20),
    consent: { version: "v1", acceptedAt: "2027-01-02T00:00:00.000Z", scopes: ["avatar.still", "protection.scan"] },
    captureMeta: { frames: 24, poses: ["front", "left", "right"] },
    ...over,
  };
}

async function post(e: any, path: string, body: unknown, secret = SECRET) {
  return handler.fetch(new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "x-internal-secret": secret, "content-type": "application/json" },
    body: JSON.stringify(body),
  }), e);
}

async function pngFile() {
  const data = new Uint8Array(8 * 8 * 4);
  data.fill(120);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return new File([await encodePng({ width: 8, height: 8, data })], "r.png", { type: "image/png" });
}

function assertClean(label: string, value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(FORBIDDEN.test(text), false, `${label} contained a forbidden word: ${text}`);
}

async function dumpStored(e: any) {
  const assets = (await e.DB.prepare("SELECT * FROM likeness_assets").all()).results;
  const licenses = (await e.DB.prepare("SELECT * FROM likeness_licenses").all()).results;
  const refs = (await e.DB.prepare("SELECT * FROM likeness_refs").all()).results;
  return { assets, licenses, refs };
}

describe("likeness internal routes", () => {
  it("returns 404 when the secret is unset", async () => {
    const e = env();
    e.LIKENESS_INTERNAL_SECRET = undefined;
    const res = await post(e, "/internal/likeness/enroll", enrollBody());
    assert.equal(res.status, 404);
  });

  it("enrolls, replaces templates, and keeps the same asset id", async () => {
    const e = env();
    const first = await post(e, "/internal/likeness/enroll", enrollBody());
    assert.equal(first.status, 201);
    const body = await first.json() as any;
    assert.equal(body.existing, false);
    assert.equal(body.version, 1);
    assert.match(body.assetId, /^ast_/);
    assert.equal(body.vectorize, "stored");
    assert.equal(e._vectors._store.has(body.assetId), true);
    assert.equal(e._vectors._store.get(body.assetId).length, 512);
    assertClean("enroll", body);

    const again = await post(e, "/internal/likeness/enroll", enrollBody({ templates: templates(22, 9) }));
    assert.equal(again.status, 200);
    const againBody = await again.json() as any;
    assert.equal(againBody.existing, true);
    assert.equal(againBody.assetId, body.assetId);
    assert.equal(againBody.version, 2);
    assertClean("replace", againBody);

    const row = await e.DB.prepare("SELECT version, consent_json, retain_until FROM likeness_assets WHERE id=?").bind(body.assetId).first();
    assert.equal(row.version, 2);
    assertClean("d1", await dumpStored(e));

    const dl = await handler.fetch(new Request(`https://example.test/api/assets/${body.assetId}/download`), e);
    assert.equal(dl.status, 404);
    const verify = await handler.fetch(new Request(`https://example.test/verify/${body.assetId}`), e);
    assert.equal(verify.status, 404);
    const info = await handler.fetch(new Request(`https://example.test/api/assets/${body.assetId}`), e);
    assert.equal(info.status, 404);
  });

  it("returns 422 for a bad dim or template count", async () => {
    const e = env();
    const dim = await post(e, "/internal/likeness/enroll", enrollBody({ dim: 256, templates: templates(20, 1, 256) }));
    assert.equal(dim.status, 422);
    const count = await post(e, "/internal/likeness/enroll", enrollBody({ templates: templates(19) }));
    assert.equal(count.status, 422);
    assertClean("422 dim", await dim.json());
    assertClean("422 count", await count.json());
  });

  it("skips Vectorize when the binding is absent and reports that", async () => {
    const e = env({ vectors: false });
    const res = await post(e, "/internal/likeness/enroll", enrollBody());
    assert.equal(res.status, 201);
    const body = await res.json() as any;
    assert.equal(body.vectorize, "absent");
  });

  it("does not upsert Vectorize unless protection.scan is in consent.scopes", async () => {
    const e = env();
    const res = await post(e, "/internal/likeness/enroll", enrollBody({
      consent: { version: "v1", acceptedAt: "2027-01-02T00:00:00.000Z", scopes: ["avatar.still"] },
    }));
    const body = await res.json() as any;
    assert.equal(body.vectorize, "removed");
    assert.equal(e._vectors._store.has(body.assetId), false);
  });

  it("gates reference images on an active avatar license and purges them on revoke", async () => {
    const e = env();
    const enrolled = await (await post(e, "/internal/likeness/enroll", enrollBody())).json() as any;

    const deniedForm = new FormData();
    deniedForm.set("externalRef", REF);
    deniedForm.set("file", await pngFile());
    deniedForm.set("pose", "front");
    const denied = await handler.fetch(new Request("https://example.test/internal/likeness/references", {
      method: "POST", headers: { "x-internal-secret": SECRET }, body: deniedForm,
    }), e);
    assert.equal(denied.status, 403);

    const grant = await post(e, "/internal/likeness/license/grant", {
      externalRef: REF, scope: "avatar.still", grantee: "likeness-avatar",
    });
    assert.equal(grant.status, 201);
    const { licenseId } = await grant.json() as any;
    assert.match(licenseId, /^lic_/);

    const check = await (await post(e, "/internal/likeness/license/check", { externalRef: REF, scope: "avatar.still" })).json() as any;
    assert.equal(check.allowed, true);
    assert.equal(check.licenseId, licenseId);

    const form = new FormData();
    form.set("externalRef", REF);
    form.append("file", await pngFile());
    form.append("pose", "front");
    form.append("file", await pngFile());
    form.append("pose", "left");
    const stored = await handler.fetch(new Request("https://example.test/internal/likeness/references", {
      method: "POST", headers: { "x-internal-secret": SECRET }, body: form,
    }), e);
    assert.equal(stored.status, 201);
    assertClean("refs post", await stored.json());

    const got = await handler.fetch(new Request(
      `https://example.test/internal/likeness/references?externalRef=${REF}&scope=avatar.still`,
      { headers: { "x-internal-secret": SECRET } },
    ), e);
    assert.equal(got.status, 200);
    const images = await got.json() as any;
    assert.equal(images.images.length, 2);
    assert.equal(images.images[0].pose, "front");
    assert.ok(images.images[0].data.length > 10);
    assertClean("refs get", images);

    const blocked = await handler.fetch(new Request(
      `https://example.test/internal/likeness/references?externalRef=${REF}&scope=avatar.motion`,
      { headers: { "x-internal-secret": SECRET } },
    ), e);
    assert.equal(blocked.status, 403);

    const revoked = await post(e, "/internal/likeness/license/revoke", { externalRef: REF, licenseId });
    assert.equal(revoked.status, 200);
    const refs = (await e.DB.prepare("SELECT id FROM likeness_refs").all()).results;
    assert.equal(refs.length, 0);
    const after = await handler.fetch(new Request(
      `https://example.test/internal/likeness/references?externalRef=${REF}&scope=avatar.still`,
      { headers: { "x-internal-secret": SECRET } },
    ), e);
    assert.equal(after.status, 403);
    assertClean("stored after revoke", await dumpStored(e));
    assert.equal(enrolled.assetId.startsWith("ast_"), true);
  });

  it("hard-deletes D1 rows, R2 blobs, Vectorize entries, and licenses", async () => {
    const e = env();
    const enrolled = await (await post(e, "/internal/likeness/enroll", enrollBody())).json() as any;
    await post(e, "/internal/likeness/license/grant", { externalRef: REF, scope: "avatar.still", grantee: "app" });
    const form = new FormData();
    form.set("externalRef", REF);
    form.set("file", await pngFile());
    form.set("pose", "right");
    await handler.fetch(new Request("https://example.test/internal/likeness/references", {
      method: "POST", headers: { "x-internal-secret": SECRET }, body: form,
    }), e);

    const del = await post(e, "/internal/likeness/delete", { externalRef: REF });
    assert.equal(del.status, 200);
    const delBody = await del.json() as any;
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.assetId, enrolled.assetId);
    assertClean("delete", delBody);

    assert.equal((await e.DB.prepare("SELECT id FROM likeness_assets").all()).results.length, 0);
    assert.equal((await e.DB.prepare("SELECT id FROM likeness_licenses").all()).results.length, 0);
    assert.equal((await e.DB.prepare("SELECT id FROM likeness_refs").all()).results.length, 0);
    assert.equal(await e.ASSET_FILES.get(`p/${enrolled.assetId}/t`), null);
    assert.equal(e._vectors._store.has(enrolled.assetId), false);

    const again = await (await post(e, "/internal/likeness/delete", { externalRef: REF })).json() as any;
    assert.equal(again.deleted, true);
    assert.equal(again.assetId, null);
  });

  it("fails closed when the likeness migration is not applied", async () => {
    const e = env();
    e.DB = memoryD1(`
      CREATE TABLE rate_limits (key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL);
    `);
    const res = await post(e, "/internal/likeness/enroll", enrollBody());
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as any).error, "migration required");
    const health = await handler.fetch(new Request("https://example.test/api/health"), e);
    assert.equal(health.status, 200);
  });

  it("matches a probe against the stored centroid", async () => {
    const e = env();
    await post(e, "/internal/likeness/enroll", enrollBody());
    const hitRes = await post(e, "/internal/likeness/match", { externalRef: REF, probe: templates(20, 1) });
    assert.equal(hitRes.status, 200);
    const hit = await hitRes.json() as any;
    assert.equal(hit.match, true);
    assert.ok(hit.score > 0.99);
    assert.equal(hit.threshold, 0.45);
    assertClean("match", hit);
  });

  it("purges assets past retainUntil", async () => {
    const e = env();
    const enrolled = await (await post(e, "/internal/likeness/enroll", enrollBody({
      retainUntil: "2020-01-01T00:00:00.000Z",
    }))).json() as any;
    const n = await purgeExpiredLikeness(e);
    assert.equal(n, 1);
    assert.equal(await e.DB.prepare("SELECT id FROM likeness_assets WHERE id=?").bind(enrolled.assetId).first(), null);
    assert.equal(e._vectors._store.has(enrolled.assetId), false);
  });

  it("rejects a bad secret", async () => {
    const e = env();
    const res = await post(e, "/internal/likeness/enroll", enrollBody(), "wrong");
    assert.equal(res.status, 401);
  });
});
