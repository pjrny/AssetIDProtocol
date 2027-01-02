# Next-layer integration (Phase 2)

> **Status in this repo:** the wiring below is already applied. `src/main.ts` composes the Phase 1 handler
> with `/api/visual-identify` and post-registration feature extraction (`src/visual-recognition.ts`).
> If `RECOGNIZER_URL` or `RECOGNIZER_SECRET` is unset, registration works normally and
> `/api/visual-identify` returns `503 {"available":false}`. The recognizer refuses every request
> (503) when its own `RECOGNIZER_SECRET` is empty. Apply `migrations/0002_visual_features.sql`
> with `npm run db:remote` (already applied to the remote `asset-registry`; additive).
>
> **Hosted recognizer:** the production recognizer is a separate pure-TypeScript Worker,
> [`assetidprotocolrecognizer`](https://github.com/pjrny/AssetIDProtocolRecognizer), at
> `https://assetidprotocolrecognizer.message-0ad.workers.dev` (pHash/dHash grid + HSV, model `ts-phash-grid-v1`).
> It is configured as `RECOGNIZER_URL` in `wrangler.jsonc`, and `RECOGNIZER_SECRET` is set on both Workers.
> The Python/OpenCV service in `recognizer/` remains the higher-accuracy (ORB) option for Containers or another host.
> Feature models are not interchangeable; re-extract features if you switch recognizers.
> The original manual steps are kept below for reference.

This extension adds a visual recognizer for screenshots, crops, phone/webcam photos, and printed items.
It uses complementary signals: pHash, dHash, HSV color histograms, and ORB local keypoints. ORB is the
main crop/perspective signal; the hashes handle close screen captures and resized copies.

## 1. Run the recognizer locally
```powershell
cd recognizer
py -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
$env:RECOGNIZER_SECRET="replace-this"
uvicorn app:app --reload --port 8080
```
Test `http://127.0.0.1:8080/health`.

## 2. Configure the Worker
Add to `wrangler.jsonc` vars for local testing:
```jsonc
"RECOGNIZER_URL": "http://127.0.0.1:8080"
```
Set the shared secret as a Worker secret:
```powershell
npx wrangler secret put RECOGNIZER_SECRET
```
For local development, add it to `.dev.vars` instead.

## 3. Wire the two calls into `src/index.ts`
Import:
```ts
import { extractAndStore, visualIdentify } from "./visual-recognition";
```
After the asset row is created in `register`, call:
```ts
await extractAndStore(assetId, file, env);
```
Add this route before the static-assets fallback:
```ts
if (request.method === "POST" && u.pathname === "/api/visual-identify") {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return json({error:"file is required"},400);
  const result:any = await visualIdentify(file,env);
  if (result.matched && result.best?.assetId) {
    const assetId=result.best.assetId;
    const asset=await env.DB.prepare("SELECT creator_id FROM assets WHERE id=?").bind(assetId).first<any>();
    const sightingId=id("see");
    await env.DB.prepare("INSERT INTO sightings(id,asset_id,method,confidence,source,country_code,ip_hash,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind(sightingId,assetId,"visual",result.best.score,"camera-or-upload",(request as any).cf?.country||null,await ipHash(request),now()).run();
    if(asset) await env.NOTIFICATIONS.send({creatorId:asset.creator_id,eventType:"asset.sighted",assetId,payload:{sightingId,visual:result.best}});
    result.verificationUrl=`${env.PUBLIC_BASE_URL}/verify/${assetId}`;
  }
  return json(result,result.matched?200:404);
}
```
The existing helper functions `json`, `id`, `ipHash`, and `now` are currently private in `index.ts`, so
put the route directly in that file as shown.

## 4. Apply the schema and open the camera page
```powershell
npm run db:local
npm run dev
```
Open `http://localhost:8787/camera.html`.

## 5. Recognition tests
Use at least 10 registered images and test each with:
- exact screenshot
- 25%, 50%, and 70% crop
- phone photograph of a monitor
- glossy and matte print
- oblique camera angle
- low light and glare
- partial obstruction

Record false positives and false negatives. Tune the acceptance threshold in `recognizer/app.py` against
that corpus rather than lowering it based on one image.

## Production changes
- Run the recognizer behind HTTPS in a private service/container and rotate the shared secret.
- Replace the `LIMIT 200` candidate transfer with a two-stage retrieval system. Use compact image
  embeddings in Vectorize to shortlist candidates, then run ORB/geometric verification on the shortlist.
- Generate multiple reference variants per asset: full image, four quadrants, central crop, and thumbnail.
- Add QR and robust forensic-watermark decoding before visual matching. The PatronJourney poster codec lives in `src/shared/watermark/` and is measured by `npm run test:watermark`.
- Add file-size/pixel limits, MIME validation, rate limits, authentication, audit retention, and privacy controls.
- Do not report location more precisely than necessary; disclose camera upload and sighting retention.

## Recognizer service binding & visual backfill

- The main Worker reaches the recognizer through the `RECOGNIZER` **service binding** (`wrangler.jsonc` → `services`). A plain `fetch` to another `*.workers.dev` URL on the same account is blocked by Cloudflare, so `RECOGNIZER_URL` is only a fallback.
- `POST /api/admin/backfill-visual` with `Authorization: Bearer <ADMIN_TOKEN>` extracts visual features for JPEG/PNG assets that have none (up to 25 per call; non-destructive). Unset `ADMIN_TOKEN` (`wrangler secret delete ADMIN_TOKEN`) to disable it.

## Likeness private source (contract v0)

Private, secret-gated routes for the Likeness Avatar caller. A capture becomes one opaque Asset ID. Stored rows, R2 metadata, Vectorize records, logs, and JSON responses treat it as an ordinary asset: no type, title, metadata, or URL describes the capture. Public `GET /api/assets/:id`, `/download`, and `/verify/:id` return 404 because these records never enter the public `assets` table.

| Item | Value |
|---|---|
| Worker | `assetidprotocol` |
| D1 | `asset-registry` |
| R2 | `asset-passport-files` |
| Auth header | `x-internal-secret: <LIKENESS_INTERNAL_SECRET>` |
| `externalRef` | 64 lowercase hex chars (HMAC of the hub user id, computed by the caller; never sent raw) |
| Model | `insightface-buffalo_l`, dim 512, templates as base64 float32 little-endian |
| Match threshold | `LIKENESS_MATCH_THRESHOLD`, default **0.45** cosine similarity against the user's own centroid |

Unset `LIKENESS_INTERNAL_SECRET` makes every likeness route return 404. Wrong or missing header returns 401. Until `migrations/0006_likeness.sql` is applied, routes return 503 `{"error":"migration required"}`.

### Secrets and Vectorize (create before deploy)

```bash
npx wrangler secret put LIKENESS_INTERNAL_SECRET
npx wrangler secret put LIKENESS_MASTER_KEY   # 32-byte key, base64 or 64 hex chars
npx wrangler vectorize create likeness-centroids --dimensions=512 --metric=cosine
```

`LIKENESS_MASTER_KEY` wraps a per-asset AES-GCM data key. Templates, the centroid, and reference images are sealed with that data key and stored in R2 under opaque keys (`p/<assetId>/t`, `p/<assetId>/r/<refId>`). The D1 asset row holds only id, externalRef, version, consent JSON, retainUntil, and timestamps.

Wrangler binding: `LIKENESS_VECTORS` → index `likeness-centroids` (512 dims, cosine). Centroids are upserted keyed by assetId with no metadata, and only when `consent.scopes` includes `protection.scan`. If the binding is absent, enroll still succeeds and the response includes `"vectorize":"absent"`.

### Deploy order

1. Create the Vectorize index `likeness-centroids`.
2. Put Worker secrets `LIKENESS_INTERNAL_SECRET` and `LIKENESS_MASTER_KEY`.
3. Apply D1 migration `0006_likeness.sql` (`npm run db:remote`). Safe to run before the new Worker is live.
4. Deploy the Worker (merge to `main` auto-deploys via Workers Builds). Do not merge until the index, secrets, and migration are in place.

### POST /internal/likeness/enroll

JSON `{ externalRef, model, dim, templates, consent:{version, acceptedAt, scopes}, captureMeta:{frames, poses}, retainUntil? }`.

- At least 20 templates. Bad `dim` or count → 422.
- Templates are L2-normalized; a centroid is computed and stored with them.
- Default `retainUntil` is one year from enroll.
- First enroll → 201 `{ assetId, version: 1, existing: false, vectorize }`.
- Same `externalRef` replaces templates → 200 `{ assetId, version: n+1, existing: true, vectorize }`.

Consent is recorded on the D1 row. Templates and the centroid are kept for the life of the asset.

### Licenses

The public `licenses` table is tied to downloadable assets, so this source uses `likeness_licenses`.

- `POST /internal/likeness/license/check` `{ externalRef, scope }` → 200 `{ allowed, licenseId?, expiresAt? }`
- `POST /internal/likeness/license/grant` `{ externalRef, scope, grantee, expiresAt? }` → 201 `{ licenseId }`
- `POST /internal/likeness/license/revoke` `{ externalRef, licenseId }` or `{ externalRef, scope }`

When no active `avatar.*` grant remains, revoke deletes stored reference images.

### Reference images

Kept only while an `avatar.*` grant is active.

- `POST /internal/likeness/references` multipart: `externalRef`, up to 5 PNG/JPEG `file` parts, matching `pose` labels `front` / `left` / `right`. Requires an active `avatar.*` grant, else 403. Replaces any previous set. Encrypted with the per-asset key.
- `GET /internal/likeness/references?externalRef&scope` returns `{ images: [{ pose, mime, data }] }` (`data` is base64) only while license check for that scope is allowed.

### POST /internal/likeness/delete

`{ externalRef }` → 200 `{ deleted: true, assetId | null }`. Idempotent hard delete of D1 rows, R2 template and reference blobs, the Vectorize entry, and licenses.

### POST /internal/likeness/match

`{ externalRef, probe:[base64 templates] }` → `{ match, score, threshold }`. Probe templates are L2-normalized and averaged; cosine similarity is compared with the stored centroid. Default threshold **0.45** for buffalo_l (`LIKENESS_MATCH_THRESHOLD`).

### Retention

Assets past `retainUntil` are destroyed by the daily cron (`0 4 * * *`) and lazily on later likeness requests (up to 10 per request).
