# PatronJourney profile ↔ Asset ID contract (v1)

Private registration of an Odoo profile photo. The photo is never a public download. The poster lives on `pj-profile-asset`.

| Item | Value |
|---|---|
| Asset ID Worker | `assetidprotocol` |
| Caller | Worker `pj-profile-asset` over service binding `ASSET_ID` |
| Secret | `PJ_PROFILE_INTERNAL_SECRET` on both Workers, header `x-internal-secret` |
| Source | `patronjourney-profile` |

## externalRef

```
externalRef = lowercase_hex( HMAC-SHA256(PARTNER_REF_PEPPER, UTF8(String(partnerId))) )
```

The caller never sends a raw partner id. Asset ID only checks `^[0-9a-f]{64}$`.

## Register: POST /internal/patronjourney-profile/register

Multipart fields:

| Field | Rules |
|---|---|
| `file` | PNG or JPEG, magic-byte checked. SVG is rejected. |
| `externalRef` | 64 lowercase hex |
| `photoVersion` | integer |

Idempotent on (`source`, `externalRef`, `photoVersion`). A retry returns the existing asset.

Byte-identical photos from different partners are allowed. `sha256` stays the real file hash. Duplicate-image protection remains for every other source through a partial unique index. Public identify-by-hash ignores this source.

Response `201` (new) or `200` (existing):

```json
{ "assetId": "ast_...", "watermarkId": "<20 hex>", "existing": false }
```

Visual-feature extraction is skipped. No perceptual or face features are stored.

| Status | Meaning |
|---|---|
| 400 | Bad fields, SVG, or non PNG/JPEG |
| 401 | Missing or wrong secret |
| 404 | Secret unset |
| 429 | Failed-auth per-IP limit or global cap |
| 503 | D1 migrations 0004/0005 are not applied yet |

## Delete: POST /internal/patronjourney-profile/delete

JSON `{ "externalRef": "...", "photoVersion": 2 }`. Omit `photoVersion` to delete every version for that ref.

Hard delete: assets row, sightings, events, visual_features, licenses, and the R2/D1 master. Idempotent.

## Public surface

- `GET /api/assets/:id/download` returns 404 for this source.
- `GET /api/assets/:id` and `/verify/:id` show only asset id, status, and created time. Never the photo, creator email, or externalRef.
