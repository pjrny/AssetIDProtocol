import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createProfileWorker, pollOdoo, processPartnerPhoto, type Env } from "../src/index.ts";
import { MockOdooClient } from "../src/odoo-mock.ts";
import { encodePng } from "../../../src/shared/png.ts";
import { memoryD1, memoryR2, loadSql } from "../../../test/d1-memory.ts";

const SECRET = "mylinks-secret";

async function photo() {
  const data = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 120; data[i + 1] = 80; data[i + 2] = 70; data[i + 3] = 255; }
  return encodePng({ width: 64, height: 64, data });
}

function setup() {
  const odoo = new MockOdooClient();
  odoo.seedPartner(123, "Oscar Voigt");
  const assets = new Map<string, { assetId: string; watermarkId: string }>();
  const env = {
    DB: memoryD1(loadSql(new URL("../schema.sql", import.meta.url).pathname)),
    POSTERS: memoryR2(),
    MYLINKS_INTERNAL_SECRET: SECRET,
    PJ_PROFILE_INTERNAL_SECRET: "pj",
    PARTNER_REF_PEPPER: "pepper",
    RATE_LIMIT_PER_MINUTE: "1000",
    ASSET_ID: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        if (url.pathname.endsWith("/register")) {
          const form = await req.formData();
          const key = `${form.get("externalRef")}:${form.get("photoVersion")}`;
          const existing = assets.get(key);
          if (existing) return Response.json({ ...existing, existing: true });
          const minted = { assetId: "ast_" + key.slice(0, 8), watermarkId: "0123456789abcdefabcd" };
          assets.set(key, minted);
          return Response.json({ ...minted, existing: false }, { status: 201 });
        }
        return Response.json({ deleted: 1 });
      },
    },
  } as unknown as Env;
  const worker = createProfileWorker(() => odoo);
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("x-internal-secret")) headers.set("x-internal-secret", SECRET);
    return worker.fetch(new Request("https://pj-profile-asset" + path, { ...init, headers }), env);
  };
  return { odoo, env, worker, call };
}

describe("MyLinks contract v2", () => {
  it("rejects a bad secret with 401", async () => {
    const { call } = setup();
    const res = await call("/internal/mylinks/status?partnerId=123", { headers: { "x-internal-secret": "nope" } });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  });

  it("unknown partner returns state none, never 404", async () => {
    const { call } = setup();
    const res = await call("/internal/mylinks/status?partnerId=999");
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.state, "none");
    assert.equal(body.optedIn, true);
    assert.equal(body.qrTarget, "directory");
    assert.equal(body.targetUrl, "https://mylinks.patronjourney.com/");
    assert.deepEqual(body.formats, ["png", "pdf"]);
    assert.equal(body.assetId, null);
  });

  it("mints after launch, serves poster, and follows claim/reserve QR rules", async () => {
    const { odoo, env, call } = setup();
    odoo.putPhoto(50, await photo(), "image/png", "2026-01-01 00:00:00");
    const launch = await pollOdoo(env, odoo);
    assert.equal(launch.launched, true);

    odoo.putPhoto(123, await photo(), "image/png", "2026-12-30 00:00:00");
    await pollOdoo(env, odoo);
    let status = await (await call("/internal/mylinks/status?partnerId=123")).json() as any;
    assert.equal(status.state, "minted");
    assert.equal(status.posterReady, true);
    assert.ok(status.assetId);
    assert.equal(status.qrTarget, "directory");
    assert.equal(odoo.partners.get(123)?.seo_name, status.assetId);
    const ids = odoo.partners.get(123)?.additional_identifiers as any;
    assert.equal(ids.keep, "yes");
    assert.equal(ids.state, "minted");

    const reserved = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "e1", type: "page.reserved", partnerId: 123, occurredAt: "2026-12-30T01:00:00Z", data: { slug: "oscar-reserved" } }),
    });
    assert.equal(reserved.status, 200);
    status = await (await call("/internal/mylinks/status?partnerId=123")).json() as any;
    assert.equal(status.qrTarget, "claim");
    assert.equal(status.targetUrl, "https://mylinks.patronjourney.com/oscar-reserved");

    const claimed = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "e2", type: "page.claimed", partnerId: 123, occurredAt: "2026-12-30T02:00:00Z", data: { slug: "oscar-voigt" } }),
    });
    assert.equal(claimed.status, 200);
    status = await (await call("/internal/mylinks/status?partnerId=123")).json() as any;
    assert.equal(status.qrTarget, "mylinks");
    assert.equal(status.slug, "oscar-voigt");
    assert.equal(status.targetUrl, "https://mylinks.patronjourney.com/oscar-voigt");

    const dl = await call("/internal/mylinks/poster/download", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ partnerId: 123, slug: "oscar-voigt", format: "png" }),
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("cache-control"), "no-store");
    assert.match(dl.headers.get("content-disposition") || "", /attachment/);
    assert.equal(dl.headers.get("x-asset-id"), status.assetId);
    const png = new Uint8Array(await dl.arrayBuffer());
    assert.equal(png[0], 0x89);

    const mismatch = await call("/internal/mylinks/poster/download", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ partnerId: 123, slug: "other", format: "png" }),
    });
    assert.equal(mismatch.status, 409);
    assert.equal(((await mismatch.json()) as any).error, "slug_mismatch");

    const replay = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "e2", type: "page.claimed", partnerId: 123, occurredAt: "2026-12-30T02:00:00Z", data: { slug: "oscar-voigt" } }),
    });
    assert.equal(((await replay.json()) as any).duplicate, true);

    const badType = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "e3", type: "nope", partnerId: 123, occurredAt: "2026-12-30T03:00:00Z", data: {} }),
    });
    assert.equal(badType.status, 400);
    assert.equal(((await badType.json()) as any).error, "invalid_event");
  });

  it("opt-out deletes and regenerate is limited to 3 per hour", async () => {
    const { odoo, env, call } = setup();
    await pollOdoo(env, odoo);
    odoo.putPhoto(123, await photo(), "image/png", "2026-12-30 00:00:00");
    await processPartnerPhoto(env, odoo, 123);
    await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "c1", type: "page.claimed", partnerId: 123, occurredAt: "2026-12-30T02:00:00Z", data: { slug: "oscar-voigt" } }),
    });
    for (let i = 0; i < 3; i++) {
      const r = await call("/internal/mylinks/poster/regenerate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ partnerId: 123, slug: "oscar-voigt" }),
      });
      assert.equal(r.status, 202);
    }
    const limited = await call("/internal/mylinks/poster/regenerate", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ partnerId: 123, slug: "oscar-voigt" }),
    });
    assert.equal(limited.status, 429);
    const lim = await limited.json() as any;
    assert.equal(lim.error, "rate_limited");
    assert.equal(typeof lim.retryAfter, "number");

    const out = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "out1", type: "minting.opted_out", partnerId: 123, occurredAt: "2026-12-30T04:00:00Z", data: { deleteExisting: true } }),
    });
    assert.equal(out.status, 200);
    const status = await (await call("/internal/mylinks/status?partnerId=123")).json() as any;
    assert.equal(status.state, "opted_out");
    const dl = await call("/internal/mylinks/poster/download", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ partnerId: 123, slug: "oscar-voigt", format: "png" }),
    });
    assert.equal(dl.status, 403);
    const leftover = await env.POSTERS!.get("posters/123/connect-with-me.png");
    assert.equal(leftover, null);
    const posterRow = await env.DB.prepare("SELECT r2_key FROM posters WHERE partner_id=?").bind(123).first();
    assert.equal(posterRow, null);
  });

  it("retries an incomplete opt-out instead of reporting a duplicate", async () => {
    const { odoo, env, call } = setup();
    await pollOdoo(env, odoo);
    odoo.putPhoto(123, await photo(), "image/png", "2026-12-30 00:00:00");
    await processPartnerPhoto(env, odoo, 123);
    let failDelete = true;
    const original = env.ASSET_ID.fetch.bind(env.ASSET_ID);
    env.ASSET_ID = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        if (new URL(req.url).pathname.endsWith("/delete") && failDelete) return new Response("no", { status: 429 });
        return original(input, init);
      },
    } as Fetcher;
    const first = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "out-retry", type: "minting.opted_out", partnerId: 123, occurredAt: "2026-12-30T04:00:00Z", data: { deleteExisting: true } }),
    });
    assert.equal(first.status, 500);
    const mid = await env.DB.prepare("SELECT asset_id, state FROM partners WHERE partner_id=?").bind(123).first<{ asset_id: string; state: string }>();
    assert.ok(mid?.asset_id);
    failDelete = false;
    const second = await call("/internal/mylinks/events", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "out-retry", type: "minting.opted_out", partnerId: 123, occurredAt: "2026-12-30T04:00:00Z", data: { deleteExisting: true } }),
    });
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as any).duplicate, false);
    const done = await (await call("/internal/mylinks/status?partnerId=123")).json() as any;
    assert.equal(done.state, "opted_out");
  });

  it("still mints when Odoo drops additional_identifiers status keys", async () => {
    const { odoo, env } = setup();
    odoo.dropStatusKeys = true;
    await pollOdoo(env, odoo);
    odoo.putPhoto(123, await photo(), "image/png", "2026-12-30 00:00:00");
    await processPartnerPhoto(env, odoo, 123);
    const row = await env.DB.prepare("SELECT state, asset_id FROM partners WHERE partner_id=?").bind(123).first<{ state: string; asset_id: string }>();
    assert.equal(row?.state, "minted");
    assert.ok(row?.asset_id);
    const ids = odoo.partners.get(123)?.additional_identifiers as Record<string, unknown>;
    assert.equal(ids.keep, "yes");
    assert.equal(ids.state, undefined);
  });

  it("treats SVG default avatars as no photo and does not backfill", async () => {
    const { odoo, env } = setup();
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    odoo.putPhoto(123, svg, "image/svg+xml", "2026-01-01 00:00:00");
    const launch = await pollOdoo(env, odoo);
    assert.equal(launch.processed, 0);
    const later = await pollOdoo(env, odoo);
    assert.equal(later.processed, 0);
  });
});
