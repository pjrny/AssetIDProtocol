# Lingua Mortalis ↔ Asset ID contract (v1)

When someone mints a Codex key on Lingua Mortalis, the app renders a PNG "passport card" and registers it with Asset ID.
This file is the exact contract between the two Workers. Nothing here ever carries key material.

| Item | Value |
|---|---|
| Asset ID Worker | `assetidprotocol` (live: https://assetidprotocol.message-0ad.workers.dev) |
| Caller | Worker `lingua-mortalis` (never the browser: the browser has no secret and its CSP only allows its own origin) |
| Service binding (add to lingua-mortalis `wrangler.jsonc`) | `{ "binding": "ASSET_ID", "service": "assetidprotocol" }` |
| Shared secret | Worker secret `ASSET_ID_INTERNAL_SECRET` on lingua-mortalis = `LM_INTERNAL_SECRET` on assetidprotocol. Set with `wrangler secret put`; never commit or log it. |
| Why a binding | Same-account `workers.dev` to `workers.dev` fetches are blocked by Cloudflare. |

## Fingerprint (computed in the browser, sent as `externalRef`)

```
fingerprint = lowercase_hex( SHA-256( UTF8("lingua-mortalis-asset-image-v1") || 0x00 || rawKey32 ) )   // 64 chars
```

`rawKey32` is the 32-byte Layer A master key (`k` in the `.lmkey.json`, base64url-decoded). Test vector: rawKey = bytes 0x00..0x1f
(hex `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`) gives
`866446e60b80c560762fb59480378ec2f225fee5676660eef2b06fed0e239236`.
Asset ID cannot verify the derivation; it only validates the format (exactly 64 lowercase hex characters). The fingerprint is one-way and public by design.

## QR target

The QR in the card MUST encode exactly:

```
https://assetidprotocol.message-0ad.workers.dev/lm/<fingerprint>
```

It must never encode the `lmkey://` URI, the JSON, `k` or `s`. Registered images are downloadable by anyone with the link, so anything printed on the card is public.

## Register: POST /internal/lingua-mortalis/register

From the lingua-mortalis Worker (build a fresh request; do not forward the browser's headers):

```ts
const form = new FormData();
form.set("file", new File([pngBytes], "card.png", { type: "image/png" }));
form.set("externalRef", fingerprint);       // required, 64 lowercase hex
form.set("keyVersion", String(version));    // optional, integer 1..255
const res = await env.ASSET_ID.fetch("https://assetidprotocol.internal/internal/lingua-mortalis/register", {
  method: "POST",
  headers: { "x-internal-secret": env.ASSET_ID_INTERNAL_SECRET },   // do NOT set content-type; FormData sets the boundary
  body: form,
  signal: AbortSignal.timeout(20_000),      // Asset ID may spend up to ~15 s on the recognizer
});
```

The host in the URL is ignored (only the path matters). Asset ID builds all returned links from its own `PUBLIC_BASE_URL`.

| Field | Required | Rules |
|---|---|---|
| `x-internal-secret` header | yes | Must equal `LM_INTERNAL_SECRET` (constant-time compare) |
| `file` | yes | PNG only: content-type `image/png`, real PNG signature and IHDR, 256 to 4096 px per side, max 3,000,000 bytes |
| `externalRef` | yes | `^[0-9a-f]{64}$` |
| `keyVersion` | no | Integer 1 to 255; stored in `external_meta` and shown as "v<n>" in the title |

Anything else sent (creator, email, webhook, license, title, download limits) is ignored. Asset ID forces: shared creator "Lingua Mortalis"
(`cr_lingua_mortalis`, no email, no webhook), `source='lingua-mortalis'`, license `ARR`, no expiry,
**downloads unlimited** (`max_downloads` is NULL; the public download route keeps its per-IP limit of `RATE_LIMIT_PER_MINUTE`/min).
Visual features are extracted through the recognizer service binding as for any image.

### Responses

`201` (new) and `200` (already registered for this fingerprint, `existing: true`):

```json
{
  "assetId": "ast_<32 hex>",
  "existing": false,
  "externalRef": "<fingerprint>",
  "keyVersion": 2,
  "visualFeatures": "stored",
  "verificationUrl": "https://assetidprotocol.message-0ad.workers.dev/verify/ast_...",
  "lookupUrl": "https://assetidprotocol.message-0ad.workers.dev/lm/<fingerprint>",
  "downloadUrl": "https://assetidprotocol.message-0ad.workers.dev/api/assets/ast_.../download"
}
```

`visualFeatures` is `stored`, `failed` (recognizer error; registration still succeeded; a later repeat call retries it) or `disabled`.
The response never contains the SHA-256 of the image, the watermark ID or the storage key.

| Status | Meaning |
|---|---|
| 400 | Bad `externalRef`, `keyVersion`, missing/invalid PNG, or body is not multipart form data (`error` says which) |
| 401 | Missing or wrong secret |
| 404 | Secret not configured on assetidprotocol (feature off) |
| 405 | Not POST |
| 409 | `duplicate_image`: the identical PNG bytes are already registered under a different reference |
| 413 | Request over 3 MB |
| 429 | Global cap (`LM_INTERNAL_PER_MINUTE`, default 300/min) or too many failed-auth attempts from one IP; retry after 60 s |
| 5xx | Storage/DB error: nothing for that fingerprint is committed; safe to retry |

### Idempotency and retries

Registration is idempotent on (`source`, `externalRef`). Retrying, re-minting, or importing the same key returns the existing asset with
`200` and the original stored image (a different PNG in the retry is ignored). The caller should treat 200 and 201 the same and keep `assetId`.
If Asset ID is unreachable, the caller keeps the local card and key file and retries later; retries cannot create duplicates.

## Public lookup (QR target)

| Request | Result |
|---|---|
| `GET /lm/<fingerprint>` | 302 to `/verify/<assetId>` (the passport page, with the download link). 404 page if not registered, 400 page if malformed. |
| `GET /lm/<fingerprint>.json` or `GET /api/lm/<fingerprint>` | `{ registered, assetId, source, title, keyVersion, status, createdAt, verificationUrl, downloadUrl }`; 404 `{ registered:false }`; 400 if malformed |

Public per-IP rate limit applies (`RATE_LIMIT_PER_MINUTE`). These responses never include the image hash, watermark ID, storage key or creator contact.

## Operations

- Secret rotation: generate a new value, `wrangler secret put LM_INTERNAL_SECRET` on assetidprotocol, then `wrangler secret put ASSET_ID_INTERNAL_SECRET` on lingua-mortalis. Calls fail with 401 between the two steps.
- Disable the feature: `wrangler secret delete LM_INTERNAL_SECRET` (the route then returns 404).
- The public `workers.dev` URL can reach the internal route too, so the secret is the only gate. Treat it like a password.
- Alerts: set a `webhook_url` on the `cr_lingua_mortalis` creator row to receive signed `asset.sighted` notices when cards are identified (not configured by default).
- Known limit: `/api/visual-identify` compares against the first 200 stored feature rows; with many minted cards it needs an index or candidate pre-filter.
