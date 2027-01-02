// Private likeness source. Internal routes only; public download and /verify stay 404
// because these records never enter the public assets table.
// POST /internal/likeness/enroll
// POST /internal/likeness/license/check|grant|revoke
// POST|GET /internal/likeness/references
// POST /internal/likeness/delete
// POST /internal/likeness/match

import {
  type Env, type ExtraRoute, json, id, now, rateLimit, tooMany,
} from "./index";
import { isJpeg, isPng, looksLikeSvg } from "./shared/png";

export const LIKENESS_SOURCE = "likeness";
export const LIKENESS_MODEL = "insightface-buffalo_l";
export const LIKENESS_DIM = 512;
export const LIKENESS_MIN_TEMPLATES = 20;
export const LIKENESS_MAX_TEMPLATES = 200;
export const LIKENESS_MAX_REFS = 5;
export const LIKENESS_REF_MAX_BYTES = 8_000_000;
export const LIKENESS_DEFAULT_THRESHOLD = 0.45;
const REF_RE = /^[0-9a-f]{64}$/;
const POSES = new Set(["front", "left", "right"]);
const MAGIC = new Uint8Array([0x4c, 0x4b, 0x31, 0x00]); // LK1
const IV_LEN = 12;
const DEK_LEN = 32;
const GCM_TAG = 16;

type AssetRow = {
  id: string; external_ref: string; version: number; consent_json: string;
  retain_until: string; created_at: string; updated_at: string;
};
type LicenseRow = {
  id: string; asset_id: string; scope: string; grantee: string;
  expires_at: string | null; status: string; created_at: string;
};
type RefRow = { id: string; asset_id: string; pose: string; mime_type: string; r2_key: string };
type Consent = { version: string; acceptedAt: string; scopes: string[] };
type VectorizeStatus = "stored" | "skipped" | "absent" | "failed" | "removed";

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

async function likenessSchemaReady(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT id, external_ref, version, consent_json, retain_until FROM likeness_assets LIMIT 1").first();
    await env.DB.prepare("SELECT id FROM likeness_licenses LIMIT 1").first();
    await env.DB.prepare("SELECT id FROM likeness_refs LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

function decodeMasterKey(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  try {
    const bin = atob(trimmed);
    if (bin.length !== 32) return null;
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

async function aesEncrypt(key: CryptoKey, plain: Uint8Array): Promise<{ iv: Uint8Array; ct: Uint8Array }> {
  const iv = randomBytes(IV_LEN);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  return { iv, ct };
}

async function aesDecrypt(key: CryptoKey, iv: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct));
}

async function wrapDek(master: CryptoKey, dek: Uint8Array): Promise<{ iv: Uint8Array; wrapped: Uint8Array }> {
  const { iv, ct } = await aesEncrypt(master, dek);
  return { iv, wrapped: ct };
}

async function unwrapDek(master: CryptoKey, iv: Uint8Array, wrapped: Uint8Array): Promise<Uint8Array> {
  return aesDecrypt(master, iv, wrapped);
}

function packEnvelope(wrapIv: Uint8Array, wrapped: Uint8Array, dataIv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const out = new Uint8Array(MAGIC.length + IV_LEN + wrapped.length + IV_LEN + ciphertext.length);
  let o = 0;
  out.set(MAGIC, o); o += MAGIC.length;
  out.set(wrapIv, o); o += IV_LEN;
  out.set(wrapped, o); o += wrapped.length;
  out.set(dataIv, o); o += IV_LEN;
  out.set(ciphertext, o);
  return out;
}

function unpackEnvelope(buf: Uint8Array): { wrapIv: Uint8Array; wrapped: Uint8Array; dataIv: Uint8Array; ciphertext: Uint8Array } | null {
  const wrappedLen = DEK_LEN + GCM_TAG;
  const min = MAGIC.length + IV_LEN + wrappedLen + IV_LEN + GCM_TAG;
  if (buf.length < min) return null;
  for (let i = 0; i < MAGIC.length; i++) if (buf[i] !== MAGIC[i]) return null;
  let o = MAGIC.length;
  const wrapIv = buf.slice(o, o + IV_LEN); o += IV_LEN;
  const wrapped = buf.slice(o, o + wrappedLen); o += wrappedLen;
  const dataIv = buf.slice(o, o + IV_LEN); o += IV_LEN;
  const ciphertext = buf.slice(o);
  return { wrapIv, wrapped, dataIv, ciphertext };
}

async function seal(master: CryptoKey, dek: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const dekKey = await importAesKey(dek);
  const { iv: wrapIv, wrapped } = await wrapDek(master, dek);
  const { iv: dataIv, ct } = await aesEncrypt(dekKey, plain);
  return packEnvelope(wrapIv, wrapped, dataIv, ct);
}

async function openSealed(master: CryptoKey, packed: Uint8Array): Promise<{ dek: Uint8Array; plain: Uint8Array } | null> {
  const parts = unpackEnvelope(packed);
  if (!parts) return null;
  try {
    const dek = await unwrapDek(master, parts.wrapIv, parts.wrapped);
    const dekKey = await importAesKey(dek);
    const plain = await aesDecrypt(dekKey, parts.dataIv, parts.ciphertext);
    return { dek, plain };
  } catch {
    return null;
  }
}

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] as number);
  return btoa(s);
}

function b64ToBytes(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeTemplate(b64: unknown, dim: number): Float32Array | null {
  if (typeof b64 !== "string" || !b64) return null;
  const bytes = b64ToBytes(b64);
  if (!bytes || bytes.byteLength !== dim * 4) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] as number) * (v[i] as number);
  const n = Math.sqrt(sum) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] as number) / n;
  return out;
}

function centroidOf(templates: Float32Array[]): Float32Array {
  const dim = templates[0]?.length ?? 0;
  const acc = new Float32Array(dim);
  for (const t of templates) {
    for (let i = 0; i < dim; i++) acc[i] = (acc[i] as number) + (t[i] as number);
  }
  for (let i = 0; i < dim; i++) acc[i] = (acc[i] as number) / templates.length;
  return l2normalize(acc);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] as number) * (b[i] as number);
  return dot;
}

function encodeTemplates(templates: Float32Array[], centroid: Float32Array): Uint8Array {
  const dim = centroid.length;
  const out = new Uint8Array(4 + 4 + templates.length * dim * 4 + dim * 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, templates.length, true);
  view.setUint32(4, dim, true);
  let o = 8;
  const write = (v: Float32Array) => {
    for (let i = 0; i < v.length; i++) {
      view.setFloat32(o, v[i] as number, true);
      o += 4;
    }
  };
  for (const t of templates) write(t);
  write(centroid);
  return out;
}

function decodeStored(plain: Uint8Array): { templates: Float32Array[]; centroid: Float32Array } | null {
  if (plain.byteLength < 8) return null;
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const count = view.getUint32(0, true);
  const dim = view.getUint32(4, true);
  if (dim !== LIKENESS_DIM || count < 1) return null;
  const need = 8 + (count + 1) * dim * 4;
  if (plain.byteLength !== need) return null;
  const templates: Float32Array[] = [];
  let o = 8;
  const read = () => {
    const v = new Float32Array(dim);
    for (let i = 0; i < dim; i++) {
      v[i] = view.getFloat32(o, true);
      o += 4;
    }
    return v;
  };
  for (let i = 0; i < count; i++) templates.push(read());
  return { templates, centroid: read() };
}

function templatesKey(assetId: string): string {
  return `p/${assetId}/t`;
}
function referenceKey(assetId: string, refId: string): string {
  return `p/${assetId}/r/${refId}`;
}

async function putBlob(env: Env, key: string, bytes: Uint8Array): Promise<void> {
  if (!env.ASSET_FILES) throw new Error("storage required");
  await env.ASSET_FILES.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream" } });
}

async function getBlob(env: Env, key: string): Promise<Uint8Array | null> {
  if (!env.ASSET_FILES) return null;
  const obj = await env.ASSET_FILES.get(key);
  if (!obj) return null;
  return new Uint8Array(await obj.arrayBuffer());
}

async function deleteBlob(env: Env, key: string): Promise<void> {
  if (env.ASSET_FILES) await env.ASSET_FILES.delete(key).catch(() => {});
}

async function masterKey(env: Env): Promise<CryptoKey | null> {
  if (!env.LIKENESS_MASTER_KEY) return null;
  const raw = decodeMasterKey(env.LIKENESS_MASTER_KEY);
  if (!raw) return null;
  return importAesKey(raw);
}

function plusOneYear(iso: string): string {
  const d = new Date(iso);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString();
}

function parseIso(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

function parseConsent(raw: unknown): Consent | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { version?: unknown; acceptedAt?: unknown; scopes?: unknown };
  if (typeof c.version !== "string" || !c.version.trim()) return null;
  const acceptedAt = parseIso(c.acceptedAt);
  if (!acceptedAt) return null;
  if (!Array.isArray(c.scopes) || c.scopes.length === 0) return null;
  const scopes = c.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim());
  if (scopes.length !== c.scopes.length) return null;
  return { version: c.version.trim(), acceptedAt, scopes };
}

function licenseActive(row: LicenseRow, at = Date.now()): boolean {
  if (row.status !== "active") return false;
  if (row.expires_at && Date.parse(row.expires_at) <= at) return false;
  return true;
}

async function findAsset(env: Env, ref: string): Promise<AssetRow | null> {
  return env.DB.prepare(
    "SELECT id, external_ref, version, consent_json, retain_until, created_at, updated_at FROM likeness_assets WHERE external_ref=?",
  ).bind(ref).first<AssetRow>();
}

async function listLicenses(env: Env, assetId: string): Promise<LicenseRow[]> {
  return (await env.DB.prepare(
    "SELECT id, asset_id, scope, grantee, expires_at, status, created_at FROM likeness_licenses WHERE asset_id=?",
  ).bind(assetId).all<LicenseRow>()).results;
}

async function listRefs(env: Env, assetId: string): Promise<RefRow[]> {
  return (await env.DB.prepare(
    "SELECT id, asset_id, pose, mime_type, r2_key FROM likeness_refs WHERE asset_id=?",
  ).bind(assetId).all<RefRow>()).results;
}

async function activeGrant(env: Env, assetId: string, scope: string): Promise<LicenseRow | null> {
  const rows = await listLicenses(env, assetId);
  return rows.find((r) => r.scope === scope && licenseActive(r)) ?? null;
}

async function hasAvatarGrant(env: Env, assetId: string): Promise<boolean> {
  const rows = await listLicenses(env, assetId);
  return rows.some((r) => r.scope.startsWith("avatar.") && licenseActive(r));
}

async function loadDek(env: Env, master: CryptoKey, assetId: string): Promise<Uint8Array | null> {
  const packed = await getBlob(env, templatesKey(assetId));
  if (!packed) return null;
  const opened = await openSealed(master, packed);
  return opened?.dek ?? null;
}

async function syncVector(env: Env, assetId: string, centroid: Float32Array | null, scopes: string[]): Promise<VectorizeStatus> {
  const wants = scopes.includes("protection.scan");
  if (!env.LIKENESS_VECTORS) return "absent";
  try {
    if (!wants || !centroid) {
      await env.LIKENESS_VECTORS.deleteByIds([assetId]);
      return wants ? "failed" : "removed";
    }
    await env.LIKENESS_VECTORS.upsert([{ id: assetId, values: Array.from(centroid) }]);
    return "stored";
  } catch {
    return "failed";
  }
}

async function dropVector(env: Env, assetId: string): Promise<void> {
  if (!env.LIKENESS_VECTORS) return;
  await env.LIKENESS_VECTORS.deleteByIds([assetId]).catch(() => {});
}

async function purgeReferences(env: Env, assetId: string): Promise<void> {
  const refs = await listRefs(env, assetId);
  for (const row of refs) await deleteBlob(env, row.r2_key);
  await env.DB.prepare("DELETE FROM likeness_refs WHERE asset_id=?").bind(assetId).run();
}

async function hardDeleteAsset(env: Env, row: AssetRow): Promise<void> {
  const refs = await listRefs(env, row.id);
  for (const ref of refs) await deleteBlob(env, ref.r2_key);
  await deleteBlob(env, templatesKey(row.id));
  await dropVector(env, row.id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM likeness_refs WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM likeness_licenses WHERE asset_id=?").bind(row.id),
    env.DB.prepare("DELETE FROM likeness_assets WHERE id=?").bind(row.id),
  ]);
}

/** Destroy records whose retainUntil has passed. Safe to call when the schema or secrets are missing. */
export async function purgeExpiredLikeness(env: Env, limit = 50): Promise<number> {
  if (!(await likenessSchemaReady(env))) return 0;
  const t = now();
  const rows = (await env.DB.prepare(
    "SELECT id, external_ref, version, consent_json, retain_until, created_at, updated_at FROM likeness_assets WHERE retain_until <= ? LIMIT ?",
  ).bind(t, limit).all<AssetRow>()).results;
  for (const row of rows) await hardDeleteAsset(env, row);
  return rows.length;
}

async function gate(request: Request, env: Env): Promise<Response | null> {
  if (!env.LIKENESS_INTERNAL_SECRET) return json({ error: "not found" }, 404);
  if (!(await likenessSchemaReady(env))) return json({ error: "migration required" }, 503);
  const provided = request.headers.get("x-internal-secret") || "";
  if (!provided || !(await secretsMatch(provided, env.LIKENESS_INTERNAL_SECRET))) {
    if (!(await rateLimit(request, env, "likeness-auth"))) return tooMany();
    return json({ error: "unauthorized" }, 401);
  }
  if (!(await globalLimit(env, "likeness", Number(env.LIKENESS_INTERNAL_PER_MINUTE || 300)))) return tooMany();
  await purgeExpiredLikeness(env, 10);
  return null;
}

async function requireMaster(env: Env): Promise<CryptoKey | Response> {
  const key = await masterKey(env);
  if (!key) return json({ error: "encryption key required" }, 503);
  if (!env.ASSET_FILES) return json({ error: "storage required" }, 503);
  return key;
}

function sniffImage(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (looksLikeSvg(bytes)) return null;
  if (isPng(bytes)) return "image/png";
  if (isJpeg(bytes)) return "image/jpeg";
  return null;
}

async function enroll(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  const master = await requireMaster(env);
  if (master instanceof Response) return master;

  let body: {
    externalRef?: unknown; model?: unknown; dim?: unknown; templates?: unknown;
    consent?: unknown; captureMeta?: unknown; retainUntil?: unknown;
  };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }

  const ref = String(body.externalRef || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  if (body.model !== LIKENESS_MODEL) return json({ error: "unsupported model" }, 400);
  if (body.dim !== LIKENESS_DIM) return json({ error: "dim must be 512" }, 422);
  if (!Array.isArray(body.templates) || body.templates.length < LIKENESS_MIN_TEMPLATES) {
    return json({ error: "templates must contain at least 20 items" }, 422);
  }
  if (body.templates.length > LIKENESS_MAX_TEMPLATES) return json({ error: "too many templates" }, 422);

  const decoded: Float32Array[] = [];
  for (const item of body.templates) {
    const vec = decodeTemplate(item, LIKENESS_DIM);
    if (!vec) return json({ error: "each template must be base64 float32 LE of length 512" }, 422);
    decoded.push(l2normalize(vec));
  }
  const consent = parseConsent(body.consent);
  if (!consent) return json({ error: "consent.version, consent.acceptedAt and consent.scopes are required" }, 400);

  const capture = body.captureMeta && typeof body.captureMeta === "object"
    ? body.captureMeta as { frames?: unknown; poses?: unknown }
    : null;
  if (!capture || typeof capture.frames !== "number" || !Number.isFinite(capture.frames) || !Array.isArray(capture.poses)) {
    return json({ error: "captureMeta.frames and captureMeta.poses are required" }, 400);
  }

  const existing = await findAsset(env, ref);
  const t = now();
  let retainUntil = existing?.retain_until ?? plusOneYear(t);
  if (body.retainUntil !== undefined && body.retainUntil !== null && body.retainUntil !== "") {
    const parsed = parseIso(body.retainUntil);
    if (!parsed) return json({ error: "retainUntil must be an ISO timestamp" }, 400);
    retainUntil = parsed;
  }

  const centroid = centroidOf(decoded);
  const plain = encodeTemplates(decoded, centroid);
  let dek = existing ? await loadDek(env, master, existing.id) : null;
  if (!dek) dek = randomBytes(DEK_LEN);
  const packed = await seal(master, dek, plain);

  const assetId = existing?.id ?? id("ast");
  const version = existing ? existing.version + 1 : 1;
  await putBlob(env, templatesKey(assetId), packed);

  try {
    if (existing) {
      await env.DB.prepare(
        "UPDATE likeness_assets SET version=?, consent_json=?, retain_until=?, updated_at=? WHERE id=?",
      ).bind(version, JSON.stringify(consent), retainUntil, t, assetId).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO likeness_assets(id,external_ref,version,consent_json,retain_until,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
      ).bind(assetId, ref, version, JSON.stringify(consent), retainUntil, t, t).run();
    }
  } catch (e) {
    if (!existing) {
      const winner = await findAsset(env, ref);
      if (winner) {
        return json({ assetId: winner.id, version: winner.version, existing: true }, 200);
      }
      await deleteBlob(env, templatesKey(assetId));
    }
    if (!(await likenessSchemaReady(env))) return json({ error: "migration required" }, 503);
    throw e;
  }

  const vectorize = await syncVector(env, assetId, centroid, consent.scopes);
  return json({ assetId, version, existing: Boolean(existing), vectorize }, existing ? 200 : 201);
}

async function licenseCheck(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  let body: { externalRef?: unknown; scope?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  const scope = String(body.scope || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  if (!scope) return json({ error: "scope is required" }, 400);
  const asset = await findAsset(env, ref);
  if (!asset) return json({ allowed: false });
  const grant = await activeGrant(env, asset.id, scope);
  if (!grant) return json({ allowed: false });
  return json({ allowed: true, licenseId: grant.id, expiresAt: grant.expires_at });
}

async function licenseGrant(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  let body: { externalRef?: unknown; scope?: unknown; grantee?: unknown; expiresAt?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  const scope = String(body.scope || "").trim();
  const grantee = String(body.grantee || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  if (!scope) return json({ error: "scope is required" }, 400);
  if (!grantee) return json({ error: "grantee is required" }, 400);
  let expiresAt: string | null = null;
  if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
    expiresAt = parseIso(body.expiresAt);
    if (!expiresAt) return json({ error: "expiresAt must be an ISO timestamp" }, 400);
  }
  const asset = await findAsset(env, ref);
  if (!asset) return json({ error: "not found" }, 404);
  const licenseId = id("lic");
  await env.DB.prepare(
    "INSERT INTO likeness_licenses(id,asset_id,scope,grantee,expires_at,status,created_at) VALUES(?,?,?,?,?,'active',?)",
  ).bind(licenseId, asset.id, scope, grantee, expiresAt, now()).run();
  return json({ licenseId }, 201);
}

async function licenseRevoke(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  let body: { externalRef?: unknown; licenseId?: unknown; scope?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  const licenseId = typeof body.licenseId === "string" ? body.licenseId.trim() : "";
  const scope = typeof body.scope === "string" ? body.scope.trim() : "";
  if (!licenseId && !scope) return json({ error: "licenseId or scope is required" }, 400);
  const asset = await findAsset(env, ref);
  if (!asset) return json({ revoked: 0 });
  if (licenseId) {
    await env.DB.prepare("UPDATE likeness_licenses SET status='revoked' WHERE id=? AND asset_id=?").bind(licenseId, asset.id).run();
  } else {
    await env.DB.prepare("UPDATE likeness_licenses SET status='revoked' WHERE asset_id=? AND scope=? AND status='active'").bind(asset.id, scope).run();
  }
  if (!(await hasAvatarGrant(env, asset.id))) await purgeReferences(env, asset.id);
  return json({ revoked: true });
}

async function putReferences(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  const master = await requireMaster(env);
  if (master instanceof Response) return master;
  if (Number(request.headers.get("content-length") || 0) > LIKENESS_MAX_REFS * LIKENESS_REF_MAX_BYTES + 64_000) {
    return json({ error: "request too large" }, 413);
  }
  let form: FormData;
  try { form = await request.formData(); } catch { return json({ error: "expected multipart/form-data" }, 400); }
  const ref = String(form.get("externalRef") || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  const asset = await findAsset(env, ref);
  if (!asset) return json({ error: "not found" }, 404);
  if (!(await hasAvatarGrant(env, asset.id))) return json({ error: "active avatar license required" }, 403);

  const files = (form.getAll("file") as unknown[]).filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f);
  const poses = (form.getAll("pose") as unknown[]).map((p) => String(p).trim());
  if (files.length === 0) return json({ error: "at least one file is required" }, 400);
  if (files.length > LIKENESS_MAX_REFS) return json({ error: "at most 5 files" }, 400);
  if (poses.length !== files.length) return json({ error: "each file needs a pose label" }, 400);

  const dek = await loadDek(env, master, asset.id);
  if (!dek) return json({ error: "stored templates missing" }, 500);

  const prepared: { pose: string; mime: string; bytes: Uint8Array }[] = [];
  for (let i = 0; i < files.length; i++) {
    const pose = poses[i] as string;
    if (!POSES.has(pose)) return json({ error: "pose must be front, left, or right" }, 400);
    const file = files[i];
    if (!file) return json({ error: "file is required" }, 400);
    if (file.size === 0 || file.size > LIKENESS_REF_MAX_BYTES) return json({ error: "file is empty or too large" }, 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mime = sniffImage(bytes);
    if (!mime) return json({ error: "file must be a PNG or JPEG" }, 400);
    prepared.push({ pose, mime, bytes });
  }

  await purgeReferences(env, asset.id);
  const stored: { id: string; pose: string }[] = [];
  const t = now();
  for (const item of prepared) {
    const refId = id("ref");
    const key = referenceKey(asset.id, refId);
    const header = new TextEncoder().encode(JSON.stringify({ mime: item.mime, pose: item.pose }));
    const plain = new Uint8Array(4 + header.length + item.bytes.length);
    new DataView(plain.buffer).setUint32(0, header.length, true);
    plain.set(header, 4);
    plain.set(item.bytes, 4 + header.length);
    await putBlob(env, key, await seal(master, dek, plain));
    await env.DB.prepare(
      "INSERT INTO likeness_refs(id,asset_id,pose,mime_type,r2_key,created_at) VALUES(?,?,?,?,?,?)",
    ).bind(refId, asset.id, item.pose, item.mime, key, t).run();
    stored.push({ id: refId, pose: item.pose });
  }
  return json({ stored: stored.length, poses: stored.map((s) => s.pose) }, 201);
}

async function getReferences(request: Request, env: Env, url: URL): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { allow: "GET" });
  const master = await requireMaster(env);
  if (master instanceof Response) return master;
  const ref = String(url.searchParams.get("externalRef") || "").trim();
  const scope = String(url.searchParams.get("scope") || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  if (!scope) return json({ error: "scope is required" }, 400);
  const asset = await findAsset(env, ref);
  if (!asset) return json({ error: "not found" }, 404);
  const grant = await activeGrant(env, asset.id, scope);
  if (!grant) return json({ error: "license check failed" }, 403);

  const rows = await listRefs(env, asset.id);
  const images: { pose: string; mime: string; data: string }[] = [];
  for (const row of rows) {
    const packed = await getBlob(env, row.r2_key);
    if (!packed) continue;
    const opened = await openSealed(master, packed);
    if (!opened || opened.plain.byteLength < 4) continue;
    const headerLen = new DataView(opened.plain.buffer, opened.plain.byteOffset, opened.plain.byteLength).getUint32(0, true);
    if (4 + headerLen > opened.plain.byteLength) continue;
    const bytes = opened.plain.slice(4 + headerLen);
    images.push({ pose: row.pose, mime: row.mime_type, data: bytesToB64(bytes) });
  }
  return json({ images });
}

async function remove(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  let body: { externalRef?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  const asset = await findAsset(env, ref);
  if (!asset) return json({ deleted: true, assetId: null });
  await hardDeleteAsset(env, asset);
  return json({ deleted: true, assetId: asset.id });
}

async function match(request: Request, env: Env): Promise<Response> {
  const denied = await gate(request, env);
  if (denied) return denied;
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
  const master = await requireMaster(env);
  if (master instanceof Response) return master;
  let body: { externalRef?: unknown; probe?: unknown };
  try { body = await request.json(); } catch { return json({ error: "expected JSON body" }, 400); }
  const ref = String(body.externalRef || "").trim();
  if (!REF_RE.test(ref)) return json({ error: "externalRef must be 64 lowercase hex characters" }, 400);
  if (!Array.isArray(body.probe) || body.probe.length < 1) return json({ error: "probe must contain at least one template" }, 422);
  const decoded: Float32Array[] = [];
  for (const item of body.probe) {
    const vec = decodeTemplate(item, LIKENESS_DIM);
    if (!vec) return json({ error: "each probe template must be base64 float32 LE of length 512" }, 422);
    decoded.push(l2normalize(vec));
  }
  const asset = await findAsset(env, ref);
  if (!asset) return json({ error: "not found" }, 404);
  const packed = await getBlob(env, templatesKey(asset.id));
  if (!packed) return json({ error: "stored templates missing" }, 500);
  const opened = await openSealed(master, packed);
  if (!opened) return json({ error: "stored templates unreadable" }, 500);
  const stored = decodeStored(opened.plain);
  if (!stored) return json({ error: "stored templates unreadable" }, 500);
  const probe = centroidOf(decoded);
  const score = cosine(probe, stored.centroid);
  const threshold = Number(env.LIKENESS_MATCH_THRESHOLD || LIKENESS_DEFAULT_THRESHOLD);
  const cut = Number.isFinite(threshold) ? threshold : LIKENESS_DEFAULT_THRESHOLD;
  return json({ match: score >= cut, score, threshold: cut });
}

export const likenessRoutes: ExtraRoute = async (request, env, u) => {
  if (u.pathname === "/internal/likeness/enroll") return enroll(request, env);
  if (u.pathname === "/internal/likeness/license/check") return licenseCheck(request, env);
  if (u.pathname === "/internal/likeness/license/grant") return licenseGrant(request, env);
  if (u.pathname === "/internal/likeness/license/revoke") return licenseRevoke(request, env);
  if (u.pathname === "/internal/likeness/references") {
    return request.method === "GET" ? getReferences(request, env, u) : putReferences(request, env);
  }
  if (u.pathname === "/internal/likeness/delete") return remove(request, env);
  if (u.pathname === "/internal/likeness/match") return match(request, env);
  return null;
};
