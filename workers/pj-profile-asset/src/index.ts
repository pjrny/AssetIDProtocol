import { isSvgAttachment, b64decode, type OdooClient } from "./odoo";
import { LiveOdooClient } from "./odoo-live";
import { partnerExternalRef, secretsMatch } from "./hmac";
import { resolveQr } from "./qr";
import { renderPoster } from "./poster";
import { posterPdf } from "./pdf";

export interface Env {
  DB: D1Database;
  POSTERS?: R2Bucket;
  ASSET_ID: Fetcher;
  MYLINKS_INTERNAL_SECRET?: string;
  PJ_PROFILE_INTERNAL_SECRET?: string;
  PARTNER_REF_PEPPER?: string;
  ODOO_API_KEY?: string;
  ODOO_URL?: string;
  RATE_LIMIT_PER_MINUTE?: string;
}

type PartnerRow = {
  partner_id: number; state: string; opted_in: number; slug: string | null; reserved_slug: string | null;
  photo_version: number | null; poster_ready: number; asset_id: string | null; watermark_id: string | null;
  qr_target: string; target_url: string | null; updated_at: string | null; error: string | null;
  regen_count: number; regen_window_start: number; last_event_at: string | null; display_name: string | null;
};

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const err = (error: string, message: string, status: number, extra: Record<string, unknown> = {}) =>
  json({ error, message, ...extra }, status);
const now = () => new Date().toISOString();

async function rateLimit(request: Request, env: Env, bucket: string): Promise<boolean> {
  const limit = Number(env.RATE_LIMIT_PER_MINUTE || 60);
  const window = Math.floor(Date.now() / 60_000);
  const ip = request.headers.get("CF-Connecting-IP") || "binding";
  const key = `${bucket}:${ip}:${window}`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(key,window,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count`,
  ).bind(key, window).first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
}

async function getPartner(env: Env, id: number): Promise<PartnerRow | null> {
  return env.DB.prepare("SELECT * FROM partners WHERE partner_id=?").bind(id).first<PartnerRow>();
}

async function upsertPartner(env: Env, id: number, patch: Partial<PartnerRow>): Promise<PartnerRow> {
  const t = now();
  await env.DB.prepare("INSERT OR IGNORE INTO partners(partner_id, opted_in, updated_at) VALUES(?,1,?)").bind(id, t).run();
  const cur = (await getPartner(env, id))!;
  const next = { ...cur, ...patch, updated_at: t };
  await env.DB.prepare(`UPDATE partners SET state=?, opted_in=?, slug=?, reserved_slug=?, photo_version=?, poster_ready=?, asset_id=?, watermark_id=?, qr_target=?, target_url=?, updated_at=?, error=?, regen_count=?, regen_window_start=?, last_event_at=?, display_name=? WHERE partner_id=?`)
    .bind(next.state, next.opted_in, next.slug, next.reserved_slug, next.photo_version, next.poster_ready, next.asset_id, next.watermark_id, next.qr_target, next.target_url, next.updated_at, next.error, next.regen_count, next.regen_window_start, next.last_event_at, next.display_name, id)
    .run();
  return (await getPartner(env, id))!;
}

function statusPayload(id: number, p: PartnerRow | null) {
  const optedIn = p ? !!p.opted_in : true;
  const qr = resolveQr({ slug: p?.slug ?? null, reservedSlug: p?.reserved_slug ?? null });
  const state = p?.state ?? "none";
  return {
    partnerId: id,
    state,
    optedIn,
    slug: p?.slug ?? p?.reserved_slug ?? null,
    photoVersion: p?.photo_version ?? null,
    posterReady: !!p?.poster_ready,
    assetId: state === "minted" ? p?.asset_id ?? null : null,
    qrTarget: qr.qrTarget,
    targetUrl: qr.targetUrl,
    formats: ["png", "pdf"],
    updatedAt: p?.updated_at ?? null,
    error: p?.error ?? null,
  };
}

async function putPoster(env: Env, partnerId: number, format: "png" | "pdf", bytes: Uint8Array, photoVersion: number | null) {
  const key = `posters/${partnerId}/connect-with-me.${format}`;
  if (env.POSTERS) await env.POSTERS.put(key, bytes, { httpMetadata: { contentType: format === "png" ? "image/png" : "application/pdf" } });
  else memoryPosters.set(key, bytes);
  await env.DB.prepare("INSERT OR REPLACE INTO posters(partner_id, format, r2_key, photo_version) VALUES(?,?,?,?)")
    .bind(partnerId, format, key, photoVersion).run();
}

async function clearPosters(env: Env, partnerId: number) {
  for (const format of ["png", "pdf"] as const) {
    const key = `posters/${partnerId}/connect-with-me.${format}`;
    memoryPosters.delete(key);
    if (env.POSTERS) await env.POSTERS.delete(key);
  }
  await env.DB.prepare("DELETE FROM posters WHERE partner_id=?").bind(partnerId).run();
}

async function getPosterBytes(env: Env, partnerId: number, format: "png" | "pdf"): Promise<Uint8Array | null> {
  const key = `posters/${partnerId}/connect-with-me.${format}`;
  if (env.POSTERS) {
    const obj = await env.POSTERS.get(key);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
  }
  return memoryPosters.get(key) ?? null;
}

const memoryPosters = new Map<string, Uint8Array>();

async function mintAsset(env: Env, partnerId: number, photoVersion: number, bytes: Uint8Array, mime: string) {
  if (!env.PJ_PROFILE_INTERNAL_SECRET || !env.PARTNER_REF_PEPPER) throw new Error("mint secrets missing");
  const externalRef = await partnerExternalRef(env.PARTNER_REF_PEPPER, partnerId);
  const form = new FormData();
  form.set("file", new File([bytes], mime === "image/png" ? "photo.png" : "photo.jpg", { type: mime }));
  form.set("externalRef", externalRef);
  form.set("photoVersion", String(photoVersion));
  const res = await env.ASSET_ID.fetch("https://assetidprotocol.internal/internal/patronjourney-profile/register", {
    method: "POST",
    headers: { "x-internal-secret": env.PJ_PROFILE_INTERNAL_SECRET },
    body: form,
  });
  if (!res.ok) throw new Error(`asset register ${res.status}`);
  return res.json() as Promise<{ assetId: string; watermarkId: string; existing: boolean }>;
}

async function deleteAsset(env: Env, partnerId: number, photoVersion?: number) {
  if (!env.PJ_PROFILE_INTERNAL_SECRET || !env.PARTNER_REF_PEPPER) return;
  const externalRef = await partnerExternalRef(env.PARTNER_REF_PEPPER, partnerId);
  const res = await env.ASSET_ID.fetch("https://assetidprotocol.internal/internal/patronjourney-profile/delete", {
    method: "POST",
    headers: { "x-internal-secret": env.PJ_PROFILE_INTERNAL_SECRET, "content-type": "application/json" },
    body: JSON.stringify(photoVersion === undefined ? { externalRef } : { externalRef, photoVersion }),
  });
  if (!res.ok) throw new Error(`asset delete ${res.status}`);
}

export async function renderAndStore(env: Env, odoo: OdooClient, partnerId: number, photoBytes: Uint8Array, photoVersion: number, watermarkId: string, assetId: string) {
  const partner = await odoo.readPartner(partnerId);
  const row = await getPartner(env, partnerId);
  const qr = resolveQr({ slug: row?.slug ?? null, reservedSlug: row?.reserved_slug ?? null });
  const { png } = await renderPoster({
    photoBytes, name: partner?.name || row?.display_name || "Member", qrUrl: qr.targetUrl, qrMode: qr.qrTarget, watermarkId,
  });
  const pdf = await posterPdf(png);
  await putPoster(env, partnerId, "png", png, photoVersion);
  await putPoster(env, partnerId, "pdf", pdf, photoVersion);
  await odoo.writeAssetId(partnerId, assetId);
  await odoo.mergeStatus(partnerId, { state: "minted", photoVersion, qrTarget: qr.qrTarget, optedOut: false });
  await odoo.replacePosterAttachments(partnerId, png, pdf);
  await upsertPartner(env, partnerId, {
    state: "minted", poster_ready: 1, photo_version: photoVersion, asset_id: assetId, watermark_id: watermarkId,
    qr_target: qr.qrTarget, target_url: qr.targetUrl, error: null, display_name: partner?.name ?? null,
  });
}

export async function processPartnerPhoto(env: Env, odoo: OdooClient, partnerId: number) {
  const row = await getPartner(env, partnerId);
  if (row && (!row.opted_in || row.state === "opted_out")) return;
  const att = await odoo.currentProfileAttachment(partnerId);
  if (!att || isSvgAttachment(att) || !att.datas) {
    if (row?.asset_id) await deleteAsset(env, partnerId);
    await odoo.deletePosterAttachments(partnerId);
    await odoo.writeAssetId(partnerId, null);
    await odoo.mergeStatus(partnerId, { state: "none", photoVersion: null, qrTarget: resolveQr({ slug: row?.slug ?? null, reservedSlug: row?.reserved_slug ?? null }).qrTarget, optedOut: false });
    await clearPosters(env, partnerId);
    await upsertPartner(env, partnerId, { state: "none", poster_ready: 0, asset_id: null, watermark_id: null, photo_version: null, error: null });
    return;
  }
  const bytes = b64decode(att.datas);
  const mime = att.mimetype.includes("png") ? "image/png" : "image/jpeg";
  const nextVersion = (row?.photo_version ?? 0) + 1;
  const oldVersion = row?.photo_version ?? null;
  await upsertPartner(env, partnerId, { state: "pending", error: null });
  try {
    const minted = await mintAsset(env, partnerId, nextVersion, bytes, mime);
    await renderAndStore(env, odoo, partnerId, bytes, nextVersion, minted.watermarkId, minted.assetId);
    if (oldVersion && oldVersion !== nextVersion) await deleteAsset(env, partnerId, oldVersion);
  } catch (e) {
    await upsertPartner(env, partnerId, { state: "failed", error: "mint_failed" });
    throw e;
  }
}

export async function pollOdoo(env: Env, odoo: OdooClient) {
  const cursor = await env.DB.prepare("SELECT write_date, attachment_id FROM cursors WHERE key='launch'").first<{ write_date: string; attachment_id: number }>();
  if (!cursor) {
    const latest = await odoo.latestProfileAttachment();
    await env.DB.prepare("INSERT OR REPLACE INTO cursors(key, write_date, attachment_id) VALUES('launch', ?, ?)")
      .bind(latest?.write_date ?? "1970-01-01 00:00:00", latest?.id ?? 0).run();
    await env.DB.prepare("INSERT OR REPLACE INTO cursors(key, write_date, attachment_id) VALUES('poll', ?, ?)")
      .bind(latest?.write_date ?? "1970-01-01 00:00:00", latest?.id ?? 0).run();
    return { launched: true, processed: 0 };
  }
  const poll = await env.DB.prepare("SELECT write_date, attachment_id FROM cursors WHERE key='poll'").first<{ write_date: string; attachment_id: number }>();
  const after = poll ?? cursor;
  const changed = await odoo.searchProfileAttachments({ write_date: after.write_date, id: after.attachment_id }, 50);
  const seen = new Set<number>();
  for (const att of changed) {
    if (seen.has(att.res_id)) continue;
    seen.add(att.res_id);
    try {
      await processPartnerPhoto(env, odoo, att.res_id);
    } catch {
      await upsertPartner(env, att.res_id, { state: "failed", error: "mint_failed" });
    }
    await env.DB.prepare("INSERT OR REPLACE INTO cursors(key, write_date, attachment_id) VALUES('poll', ?, ?)")
      .bind(att.write_date, att.id).run();
  }
  // Removals: partners we already track whose current photo is gone or SVG.
  const tracked = await env.DB.prepare("SELECT partner_id FROM partners WHERE asset_id IS NOT NULL").all<{ partner_id: number }>();
  for (const t of tracked.results) {
    if (seen.has(t.partner_id)) continue;
    const att = await odoo.currentProfileAttachment(t.partner_id);
    if (!att || isSvgAttachment(att)) {
      try { await processPartnerPhoto(env, odoo, t.partner_id); }
      catch { await upsertPartner(env, t.partner_id, { state: "failed", error: "delete_failed" }); }
    }
  }
  const failed = await env.DB.prepare("SELECT partner_id FROM partners WHERE state='failed' AND opted_in=1").all<{ partner_id: number }>();
  for (const t of failed.results) {
    if (seen.has(t.partner_id)) continue;
    try { await processPartnerPhoto(env, odoo, t.partner_id); }
    catch { /* keep failed; next cron retries */ }
  }
  return { launched: false, processed: seen.size };
}

async function rerender(env: Env, odoo: OdooClient, partnerId: number) {
  const row = await getPartner(env, partnerId);
  if (!row?.asset_id || !row.watermark_id || !row.photo_version) return;
  const att = await odoo.currentProfileAttachment(partnerId);
  if (!att?.datas || isSvgAttachment(att)) return;
  await renderAndStore(env, odoo, partnerId, b64decode(att.datas), row.photo_version, row.watermark_id, row.asset_id);
}

const EVENT_TYPES = new Set([
  "page.claimed", "page.renamed", "page.primary_changed", "page.deleted",
  "minting.opted_in", "minting.opted_out", "page.reserved",
]);

async function handle(request: Request, env: Env, odoo: OdooClient): Promise<Response> {
  const url = new URL(request.url);
  if (!(await rateLimit(request, env, "all"))) return err("rate_limited", "Too many requests", 429, { retryAfter: 60 });
  const expected = env.MYLINKS_INTERNAL_SECRET || "";
  const provided = request.headers.get("x-internal-secret") || "";
  if (!expected || !(await secretsMatch(provided, expected))) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/internal/mylinks/status") {
    const id = Number(url.searchParams.get("partnerId"));
    if (!Number.isInteger(id)) return err("invalid_request", "partnerId must be an integer", 400);
    const p = await getPartner(env, id);
    return json(statusPayload(id, p));
  }

  if (request.method === "POST" && url.pathname === "/internal/mylinks/poster/download") {
    let body: { partnerId?: unknown; slug?: unknown; format?: unknown };
    try { body = await request.json(); } catch { return err("invalid_request", "JSON body required", 400); }
    const id = body.partnerId;
    const slug = body.slug ?? null;
    const format = body.format ?? "png";
    if (!Number.isInteger(id) || !(slug === null || typeof slug === "string")) return err("invalid_request", "partnerId required", 400);
    if (format !== "png" && format !== "pdf") return err("invalid_request", "format must be png or pdf", 400);
    const p = await getPartner(env, id as number);
    if (p && (!p.opted_in || p.state === "opted_out")) return err("opted_out", "Poster minting is opted out", 403);
    const currentSlug = p?.slug ?? p?.reserved_slug ?? null;
    if (currentSlug !== slug) return err("slug_mismatch", "Slug does not match", 409, { currentSlug });
    if (!p || !p.poster_ready) return err("not_ready", "Poster is not ready", 404, { state: p?.state ?? "none" });
    const bytes = await getPosterBytes(env, id as number, format);
    if (!bytes) return err("not_ready", "Poster is not ready", 404, { state: p.state });
    const fileSlug = currentSlug ?? `profile-${id}`;
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": format === "pdf" ? "application/pdf" : "image/png",
        "content-disposition": `attachment; filename="connect-with-me-${fileSlug}.${format}"`,
        "cache-control": "no-store",
        "x-asset-id": p.asset_id ?? "",
        "x-photo-version": String(p.photo_version ?? ""),
      },
    });
  }

  if (request.method === "POST" && url.pathname === "/internal/mylinks/poster/regenerate") {
    let body: { partnerId?: unknown; slug?: unknown };
    try { body = await request.json(); } catch { return err("invalid_request", "JSON body required", 400); }
    const id = body.partnerId;
    const slug = body.slug ?? null;
    if (!Number.isInteger(id) || !(slug === null || typeof slug === "string")) return err("invalid_request", "partnerId required", 400);
    const p = await getPartner(env, id as number);
    if (p && (!p.opted_in || p.state === "opted_out")) return err("opted_out", "Poster minting is opted out", 403);
    const currentSlug = p?.slug ?? p?.reserved_slug ?? null;
    if (currentSlug !== slug) return err("slug_mismatch", "Slug does not match", 409, { currentSlug });
    const nowMs = Date.now();
    const inWindow = p && nowMs - p.regen_window_start < 3600_000;
    const count = inWindow ? p!.regen_count : 0;
    if (count >= 3) {
      const retryAfter = Math.ceil((p!.regen_window_start + 3600_000 - nowMs) / 1000);
      return err("rate_limited", "Too many regenerations", 429, { retryAfter });
    }
    await upsertPartner(env, id as number, { state: "pending", regen_count: count + 1, regen_window_start: inWindow ? p!.regen_window_start : nowMs });
    try { await rerender(env, odoo, id as number); } catch { await upsertPartner(env, id as number, { state: "failed", error: "render_failed" }); }
    return json({ state: "pending" }, 202);
  }

  if (request.method === "POST" && url.pathname === "/internal/mylinks/events") {
    let body: Record<string, unknown>;
    try { body = await request.json(); } catch { return err("invalid_event", "Malformed event", 400); }
    if (typeof body.eventId !== "string" || typeof body.type !== "string" || !EVENT_TYPES.has(body.type) || !Number.isInteger(body.partnerId) || typeof body.occurredAt !== "string" || typeof body.data !== "object" || body.data === null) {
      return err("invalid_event", "Malformed event", 400);
    }
    const id = body.partnerId as number;
    const data = body.data as Record<string, unknown>;
    const prior = await env.DB.prepare("SELECT completed FROM events WHERE event_id=?").bind(body.eventId).first<{ completed: number }>();
    const p0 = await getPartner(env, id);
    if (prior?.completed) return json({ ok: true, duplicate: true, state: p0?.state ?? "none" });
    if ((body.type === "page.claimed" || body.type === "page.primary_changed" || body.type === "page.deleted" || body.type === "page.reserved") && typeof data.slug !== "string") {
      return err("invalid_event", "data.slug required", 400);
    }
    if (body.type === "page.renamed" && (typeof data.oldSlug !== "string" || typeof data.newSlug !== "string")) {
      return err("invalid_event", "oldSlug/newSlug required", 400);
    }
    if (body.type === "minting.opted_out" && typeof data.deleteExisting !== "boolean") {
      return err("invalid_event", "deleteExisting required", 400);
    }
    if (!prior && p0?.last_event_at && String(body.occurredAt) < p0.last_event_at) {
      await env.DB.prepare("INSERT INTO events(event_id, partner_id, type, occurred_at, body_json, created_at, completed) VALUES(?,?,?,?,?,?,1)")
        .bind(body.eventId, id, body.type, body.occurredAt, JSON.stringify(body), now()).run();
      return json({ ok: true, duplicate: false, ignored: true, state: p0.state });
    }
    if (!prior) {
      await env.DB.prepare("INSERT INTO events(event_id, partner_id, type, occurred_at, body_json, created_at, completed) VALUES(?,?,?,?,?,?,0)")
        .bind(body.eventId, id, body.type, body.occurredAt, JSON.stringify(body), now()).run();
    }

    let p = p0 ?? await upsertPartner(env, id, {});
    try {
    switch (body.type) {
      case "page.reserved":
        p = await upsertPartner(env, id, { reserved_slug: data.slug as string, last_event_at: body.occurredAt as string });
        if (p.poster_ready) await rerender(env, odoo, id);
        break;
      case "page.claimed":
      case "page.primary_changed":
        p = await upsertPartner(env, id, { slug: data.slug as string, last_event_at: body.occurredAt as string });
        if (p.poster_ready) await rerender(env, odoo, id);
        break;
      case "page.renamed":
        if (p.slug === data.oldSlug) {
          p = await upsertPartner(env, id, { slug: data.newSlug as string, last_event_at: body.occurredAt as string });
          if (p.poster_ready) await rerender(env, odoo, id);
        } else {
          p = await upsertPartner(env, id, { last_event_at: body.occurredAt as string });
        }
        break;
      case "page.deleted":
        if (!p.slug || p.slug === data.slug) {
          p = await upsertPartner(env, id, { slug: null, last_event_at: body.occurredAt as string });
          if (p.poster_ready) await rerender(env, odoo, id);
        }
        break;
      case "minting.opted_in":
        p = await upsertPartner(env, id, { opted_in: 1, state: "none", last_event_at: body.occurredAt as string });
        await processPartnerPhoto(env, odoo, id).catch(() => {});
        p = (await getPartner(env, id))!;
        break;
      case "minting.opted_out":
        await deleteAsset(env, id);
        await odoo.deletePosterAttachments(id);
        await odoo.writeAssetId(id, null);
        await odoo.mergeStatus(id, { state: "opted_out", photoVersion: null, qrTarget: "directory", optedOut: true });
        await clearPosters(env, id);
        p = await upsertPartner(env, id, { opted_in: 0, state: "opted_out", poster_ready: 0, asset_id: null, watermark_id: null, photo_version: null, last_event_at: body.occurredAt as string });
        break;
      default:
        return err("invalid_event", "Unknown type", 400);
    }
    await env.DB.prepare("UPDATE events SET completed=1 WHERE event_id=?").bind(body.eventId).run();
    return json({ ok: true, duplicate: false, state: p?.state ?? "none" });
    } catch {
      return err("event_failed", "Event processing failed; retry the same eventId", 500);
    }
  }

  return err("not_found", "Unknown route", 404);
}

export function createProfileWorker(odooFactory?: (env: Env) => OdooClient) {
  const client = (env: Env) => odooFactory ? odooFactory(env) : new LiveOdooClient(env.ODOO_URL || "https://patronjourney.odoo.com", env.ODOO_API_KEY || "");
  return {
    fetch: (request: Request, env: Env) => handle(request, env, client(env)),
    scheduled: async (_event: ScheduledEvent, env: Env) => { await pollOdoo(env, client(env)); },
  };
}

export default createProfileWorker();
