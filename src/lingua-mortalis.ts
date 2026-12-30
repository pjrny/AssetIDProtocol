// Lingua Mortalis integration (see docs/LINGUA_MORTALIS_CONTRACT.md).
//  - POST /internal/lingua-mortalis/register : private register route (shared secret, called over a service binding)
//  - GET  /lm/<fingerprint>[.json], /api/lm/<fingerprint> : public lookup by the key's public fingerprint
// No key material is ever accepted or stored: only a PNG card and a SHA-256 fingerprint of the key.

import {
  type Env, type ExtraRoute, json, id, now, sha256Hex, rateLimit, tooMany, putMaster, getMaster, event, isExpired,
} from "./index";
import { extractAndStore } from "./visual-recognition";

export const LM_SOURCE = "lingua-mortalis";
export const LM_CREATOR_ID = "cr_lingua_mortalis";
export const LM_MAX_PNG_BYTES = 3_000_000;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Constant-time string comparison: hash both sides to a fixed length, then compare without early exit. */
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

/** One shared fixed-window counter for a bucket (not per IP). Returns true when allowed. */
async function globalLimit(env: Env, bucket: string, limit: number): Promise<boolean> {
  const window = Math.floor(Date.now() / 60_000);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(key,window,count) VALUES(?,?,1)
     ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count`,
  ).bind(`${bucket}:global:${window}`, window).first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
}

/** Returns an error string, or null when bytes are a real PNG within the size and dimension limits. */
export function validatePng(file: File, head: Uint8Array): string | null {
  if (file.size === 0) return "file is empty";
  if (file.size > LM_MAX_PNG_BYTES) return `file too large (max ${LM_MAX_PNG_BYTES} bytes)`;
  if (file.type !== "image/png") return "file must be image/png";
  if (head.length < 24 || !PNG_SIGNATURE.every((v, i) => head[i] === v)) return "file content is not a PNG";
  if (String.fromCharCode(head[12]!, head[13]!, head[14]!, head[15]!) !== "IHDR") return "PNG header (IHDR) missing";
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const w = view.getUint32(16), h = view.getUint32(20);
  if (w < 256 || h < 256 || w > 4096 || h > 4096) return "PNG dimensions must be between 256 and 4096 pixels";
  return null;
}

type LmRow = {
  id: string; title: string; status: string; expires_at: string | null; max_downloads: number | null;
  download_count: number; external_meta: string | null; created_at: string;
};
const LM_COLUMNS = "id, title, status, expires_at, max_downloads, download_count, external_meta, created_at";

async function findByRef(env: Env, ref: string): Promise<LmRow | null> {
  return env.DB.prepare(`SELECT ${LM_COLUMNS} FROM assets WHERE source=? AND external_ref=?`).bind(LM_SOURCE, ref).first<LmRow>();
}
const keyVersionOf = (meta: string | null): number | null => {
  try { const v = (JSON.parse(meta ?? "null") as { keyVersion?: unknown } | null)?.keyVersion; return typeof v === "number" ? v : null; } catch { return null; }
};
const urls = (env: Env, assetId: string, ref: string) => ({
  verificationUrl: `${env.PUBLIC_BASE_URL}/verify/${assetId}`,
  lookupUrl: `${env.PUBLIC_BASE_URL}/lm/${ref}`,
  downloadUrl: `${env.PUBLIC_BASE_URL}/api/assets/${assetId}/download`,
});

/** If an earlier recognizer call failed, retry it from the stored master (best effort, never fails the request). */
async function ensureVisualFeatures(env: Env, row: LmRow): Promise<string> {
  try {
    const has = await env.DB.prepare("SELECT 1 AS x FROM visual_features WHERE asset_id=?").bind(row.id).first();
    if (has) return "stored";
    const key = await env.DB.prepare("SELECT r2_key FROM assets WHERE id=?").bind(row.id).first<{ r2_key: string }>();
    const obj = key ? await getMaster(env, key.r2_key) : null;
    if (!obj) return "failed";
    const buf = await new Response(obj.body).arrayBuffer();
    const r = await extractAndStore(row.id, new File([buf], "card.png", { type: "image/png" }), env);
    return r.visualFeatures;
  } catch { return "failed"; }
}

async function internalRegister(request: Request, env: Env): Promise<Response> {
  // Unset secret = feature off. The public workers.dev URL can reach this route, so the secret is the gate.
  if (!env.LM_INTERNAL_SECRET) return json({ error: "not found" }, 404);
  const provided = request.headers.get("x-internal-secret") || "";
  if (!provided || !(await secretsMatch(provided, env.LM_INTERNAL_SECRET))) {
    // Slow down guessing from the public edge (per-IP, failed attempts only).
    if (!(await rateLimit(request, env, "lm-internal-auth"))) return tooMany();
    return json({ error: "unauthorized" }, 401);
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  if (!(await globalLimit(env, "lm-internal", Number(env.LM_INTERNAL_PER_MINUTE || 300)))) return tooMany();
  if (Number(request.headers.get("content-length") || 0) > LM_MAX_PNG_BYTES + 64_000) return json({ error: "request too large" }, 413);

  let form: FormData;
  try { form = await request.formData(); } catch { return json({ error: "expected multipart/form-data" }, 400); }
  const ref = String(form.get("externalRef") || "").trim();
  if (!FINGERPRINT_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters (SHA-256 fingerprint)" }, 400);
  const versionRaw = String(form.get("keyVersion") || "").trim();
  let keyVersion: number | null = null;
  if (versionRaw) {
    keyVersion = /^\d{1,3}$/.test(versionRaw) ? Number(versionRaw) : NaN;
    if (!(keyVersion >= 1 && keyVersion <= 255)) return json({ error: "keyVersion must be an integer from 1 to 255" }, 400);
  }
  const file = form.get("file") as unknown;
  if (!(file instanceof File)) return json({ error: "file is required" }, 400);
  const bad = validatePng(file, new Uint8Array(await file.slice(0, 32).arrayBuffer()));
  if (bad) return json({ error: bad }, 400);

  // Idempotent on (source, external_ref): a retry or re-mint of the same key returns the existing asset.
  const existing = await findByRef(env, ref);
  if (existing) {
    const visualFeatures = await ensureVisualFeatures(env, existing);
    return json({ assetId: existing.id, existing: true, externalRef: ref, keyVersion: keyVersionOf(existing.external_meta), visualFeatures, ...urls(env, existing.id, ref) }, 200);
  }

  const bytes = await file.arrayBuffer();
  const digest = await sha256Hex(bytes);
  const dup = await env.DB.prepare("SELECT id FROM assets WHERE sha256=? AND source != 'patronjourney-profile'").bind(digest).first();
  if (dup) return json({ error: "an identical image is already registered under another reference", code: "duplicate_image" }, 409);

  const assetId = id("ast");
  const watermarkId = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  const key = `masters/${assetId}/lingua-mortalis-${ref.slice(0, 12)}.png`;
  const title = `Lingua Mortalis Codex Key${keyVersion ? " v" + keyVersion : ""} - ${ref.slice(0, 12)}`;
  await putMaster(env, key, bytes, "image/png", { assetId, watermarkId, source: LM_SOURCE });
  const t = now();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO creators(id,display_name,email,webhook_url,created_at) VALUES(?,?,NULL,NULL,?)")
        .bind(LM_CREATOR_ID, "Lingua Mortalis", t),
      env.DB.prepare(`INSERT INTO assets(id,creator_id,title,r2_key,mime_type,sha256,watermark_id,license_code,license_url,max_downloads,expires_at,created_at,source,external_ref,external_meta)
        VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?)`)
        .bind(assetId, LM_CREATOR_ID, title, key, "image/png", digest, watermarkId, "ARR", `${env.PUBLIC_BASE_URL}/verify/${assetId}`, t, LM_SOURCE, ref, keyVersion === null ? null : JSON.stringify({ keyVersion })),
    ]);
  } catch (e) {
    // Lost a race on the unique (source, external_ref) index: discard our object and return the winner.
    if (env.ASSET_FILES) await env.ASSET_FILES.delete(key).catch(() => {});
    const winner = await findByRef(env, ref);
    if (winner) return json({ assetId: winner.id, existing: true, externalRef: ref, keyVersion: keyVersionOf(winner.external_meta), visualFeatures: await ensureVisualFeatures(env, winner), ...urls(env, winner.id, ref) }, 200);
    throw e;
  }
  await event(env, assetId, "asset.registered", { digest, watermarkId, source: LM_SOURCE });
  const post = await extractAndStore(assetId, file, env);
  return json({ assetId, existing: false, externalRef: ref, keyVersion, visualFeatures: post.visualFeatures, ...urls(env, assetId, ref) }, 201);
}

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" };
const page = (status: number, title: string, body: string) =>
  new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:16px system-ui;max-width:640px;margin:40px auto;padding:20px;color:#172033}</style><h1>${title}</h1><p>${body}</p></html>`, { status, headers: HTML_HEADERS });

async function lookup(request: Request, env: Env, ref: string, wantJson: boolean): Promise<Response> {
  if (!(await rateLimit(request, env, "lm-lookup"))) return tooMany();
  if (!FINGERPRINT_RE.test(ref)) {
    return wantJson ? json({ error: "fingerprint must be 64 lowercase hex characters" }, 400) : page(400, "Invalid link", "This Lingua Mortalis link is not valid.");
  }
  const row = await findByRef(env, ref);
  if (!row) {
    return wantJson ? json({ registered: false, error: "not found" }, 404) : page(404, "Not registered", "No Asset ID passport is registered for this Lingua Mortalis key image.");
  }
  const u = urls(env, row.id, ref);
  if (!wantJson) return new Response(null, { status: 302, headers: { location: u.verificationUrl, "cache-control": "no-store" } });
  // Public fields only: never sha256, watermarkId, r2 key, creator contact or webhook.
  return json({
    registered: true, assetId: row.id, source: LM_SOURCE, title: row.title, keyVersion: keyVersionOf(row.external_meta),
    status: isExpired(row) ? "expired" : row.status, createdAt: row.created_at,
    verificationUrl: u.verificationUrl, downloadUrl: u.downloadUrl,
  });
}

export const linguaMortalisRoutes: ExtraRoute = async (request, env, u) => {
  if (u.pathname === "/internal/lingua-mortalis/register") return internalRegister(request, env);
  const m = u.pathname.match(/^\/(?:api\/)?lm\/([^/.]+)(\.json)?$/);
  if (!m) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD" });
  const wantJson = u.pathname.startsWith("/api/") || Boolean(m[2]);
  return lookup(request, env, m[1] as string, wantJson);
};
