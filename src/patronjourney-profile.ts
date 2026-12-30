// PatronJourney profile photos (see docs/PATRONJOURNEY_PROFILE_CONTRACT.md).
// POST /internal/patronjourney-profile/register
// POST /internal/patronjourney-profile/delete
// Private, secret-gated, idempotent on (source, externalRef, photoVersion).
// No visual features, no public download, no photo on the verify page.

import {
  type Env, type ExtraRoute, json, id, now, sha256Hex, rateLimit, tooMany, putMaster, deleteMaster, event,
} from "./index";
import { isJpeg, isPng, looksLikeSvg } from "./shared/png";

export const PJ_SOURCE = "patronjourney-profile";
export const PJ_CREATOR_ID = "cr_patronjourney_profile";
export const PJ_MAX_BYTES = 8_000_000;
const REF_RE = /^[0-9a-f]{64}$/;

async function secretsMatch(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] as number) ^ (y[i] as number);
  return diff === 0;
}

async function globalLimit(env: Env, bucket: string, limit: number): Promise<boolean> {
  const window = Math.floor(Date.now() / 60_000);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(key,window,count) VALUES(?,?,1)
     ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count`,
  ).bind(`${bucket}:global:${window}`, window).first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
}

/** Fail closed until migrations 0004 and 0005 have added photo_version and scoped sha256 uniqueness. */
async function profileSchemaReady(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT photo_version FROM assets LIMIT 1").first();
    const idx = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_assets_sha256_scoped'").first();
    return Boolean(idx);
  } catch {
    return false;
  }
}

async function gate(request: Request, env: Env): Promise<Response | null> {
  if (!env.PJ_PROFILE_INTERNAL_SECRET) return json({ error: "not found" }, 404);
  if (!(await profileSchemaReady(env))) return json({ error: "migration required" }, 503);
  const provided = request.headers.get("x-internal-secret") || "";
  if (!provided || !(await secretsMatch(provided, env.PJ_PROFILE_INTERNAL_SECRET))) {
    if (!(await rateLimit(request, env, "pj-profile-auth"))) return tooMany();
    return json({ error: "unauthorized" }, 401);
  }
  if (!(await globalLimit(env, "pj-profile", Number(env.PJ_PROFILE_INTERNAL_PER_MINUTE || 300)))) return tooMany();
  return null;
}

type Row = { id: string; watermark_id: string; r2_key: string };

async function findVersion(env: Env, ref: string, photoVersion: number): Promise<Row | null> {
  return env.DB.prepare("SELECT id, watermark_id, r2_key FROM assets WHERE source=? AND external_ref=? AND photo_version=?")
    .bind(PJ_SOURCE, ref, photoVersion).first<Row>();
}

function sniff(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (looksLikeSvg(bytes)) return null;
  if (isPng(bytes)) return "image/png";
  if (isJpeg(bytes)) return "image/jpeg";
  return null;
}

async function register(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  if (Number(request.headers.get("content-length") || 0) > PJ_MAX_BYTES + 64_000) return json({ error: "request too large" }, 413);

  let form: FormData;
  try { form = await request.formData(); } catch { return json({ error: "expected multipart/form-data" }, 400); }
  const ref = String(form.get("externalRef") || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  const versionRaw = String(form.get("photoVersion") || "").trim();
  if (!/^\d{1,9}$/.test(versionRaw)) return json({ error: "photoVersion must be an integer" }, 400);
  const photoVersion = Number(versionRaw);
  const file = form.get("file") as unknown;
  if (!(file instanceof File)) return json({ error: "file is required" }, 400);
  if (file.size === 0 || file.size > PJ_MAX_BYTES) return json({ error: "file is empty or too large" }, 400);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniff(bytes);
  if (!mime) return json({ error: "file must be a PNG or JPEG; SVG is rejected" }, 400);

  const existing = await findVersion(env, ref, photoVersion);
  if (existing) return json({ assetId: existing.id, watermarkId: existing.watermark_id, existing: true }, 200);

  const digest = await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  // Byte-identical photos are allowed across partners. Idempotency stays on (source, externalRef, photoVersion).
  // A public or Lingua Mortalis asset with the same bytes does not block this private mint.

  const assetId = id("ast");
  const watermarkId = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  const ext = mime === "image/png" ? "png" : "jpg";
  const key = `masters/${assetId}/patronjourney-profile-${ref.slice(0, 12)}-v${photoVersion}.${ext}`;
  await putMaster(env, key, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, mime, {
    assetId, watermarkId, source: PJ_SOURCE,
  });
  const t = now();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO creators(id,display_name,email,webhook_url,created_at) VALUES(?,?,NULL,NULL,?)")
        .bind(PJ_CREATOR_ID, "PatronJourney Profile", t),
      env.DB.prepare(`INSERT INTO assets(id,creator_id,title,r2_key,mime_type,sha256,watermark_id,license_code,license_url,max_downloads,expires_at,created_at,source,external_ref,external_meta,photo_version)
        VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?)`)
        .bind(assetId, PJ_CREATOR_ID, "PatronJourney profile photo", key, mime, digest, watermarkId, "ARR", `${env.PUBLIC_BASE_URL}/verify/${assetId}`, t, PJ_SOURCE, ref, JSON.stringify({ photoVersion }), photoVersion),
    ]);
  } catch (e) {
    await deleteMaster(env, key);
    const winner = await findVersion(env, ref, photoVersion);
    if (winner) return json({ assetId: winner.id, watermarkId: winner.watermark_id, existing: true }, 200);
    if (!(await profileSchemaReady(env))) return json({ error: "migration required" }, 503);
    throw e;
  }
  await event(env, assetId, "asset.registered", { source: PJ_SOURCE, photoVersion });
  return json({ assetId, watermarkId, existing: false }, 201);
}

async function hardDeleteAsset(env: Env, row: Row) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sightings WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM events WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM visual_features WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM licenses WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM assets WHERE id=?").bind(row.id),
  ]);
  await deleteMaster(env, row.r2_key);
}

async function remove(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  let body: { externalRef?: unknown; photoVersion?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  let rows: Row[];
  if (body.photoVersion === undefined || body.photoVersion === null || body.photoVersion === "") {
    rows = (await env.DB.prepare("SELECT id, watermark_id, r2_key FROM assets WHERE source=? AND external_ref=?").bind(PJ_SOURCE, ref).all<Row>()).results;
  } else {
    const v = Number(body.photoVersion);
    if (!Number.isInteger(v)) return json({ error: "photoVersion must be an integer" }, 400);
    const one = await findVersion(env, ref, v);
    rows = one ? [one] : [];
  }
  for (const row of rows) await hardDeleteAsset(env, row);
  return json({ deleted: rows.length, existing: rows.length === 0 });
}

export const patronjourneyProfileRoutes: ExtraRoute = async (request, env, u) => {
  if (u.pathname === "/internal/patronjourney-profile/register") return register(request, env);
  if (u.pathname === "/internal/patronjourney-profile/delete") return remove(request, env);
  return null;
};
