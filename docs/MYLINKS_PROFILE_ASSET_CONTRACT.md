# MyLinks ↔ pj-profile-asset contract (v2, QR target update)

All routes require `x-internal-secret: MYLINKS_INTERNAL_SECRET`. Mismatch returns `401 { "error": "unauthorized" }`. JSON is camelCase. Errors are `{ error, message }`.

The Worker has `workers_dev: false` and no public routes. Call it over the `PROFILE_ASSET` service binding.

## QR target change from the MyLinks mock at 5782002

The mock used `qrTarget: "odoo_profile"` and `https://patronjourney.odoo.com/profile/users/<id>` before a claim. Oscar changed that:

| State | qrTarget | targetUrl | Poster QR |
|---|---|---|---|
| Claimed slug | `mylinks` | `https://mylinks.patronjourney.com/<slug>` | Full seal, label CONNECT |
| Reserved, unclaimed | `claim` | `https://mylinks.patronjourney.com/<reservedSlug>` | Smaller seal, label Claim this page |
| No reserved slug | `directory` | `https://mylinks.patronjourney.com/` | Smaller seal, label Claim this page |

The QR never points at `/verify/:id` or Odoo `/profile/users/`. Tests may still mention the old `odoo_profile` value; this Worker does not emit it.

## GET /internal/mylinks/status?partnerId=123

Unknown partner: `200` with `state: "none"`, never 404.

```json
{
  "partnerId": 123,
  "state": "none|pending|minted|failed|opted_out",
  "optedIn": true,
  "slug": null,
  "photoVersion": null,
  "posterReady": false,
  "assetId": null,
  "qrTarget": "mylinks|claim|directory",
  "targetUrl": "https://mylinks.patronjourney.com/",
  "formats": ["png", "pdf"],
  "updatedAt": null,
  "error": null
}
```

`assetId` is present only when `state` is `minted`.

## POST /internal/mylinks/poster/download

Body `{ partnerId, slug, format: "png"|"pdf" }`. `slug` may be null before a claim.

- 200: bytes, `content-disposition: attachment`, `cache-control: no-store`, `x-asset-id`, `x-photo-version`
- 404 `not_ready`
- 403 `opted_out`
- 409 `slug_mismatch` with `currentSlug`

## POST /internal/mylinks/poster/regenerate

Body `{ partnerId, slug }`. Returns 202. Limit 3 per hour per partner, then 429 `rate_limited` with `retryAfter`. Re-renders without re-minting unless the photo changed.

## POST /internal/mylinks/events

Body `{ eventId, type, partnerId, occurredAt, data }`.

| Type | Data |
|---|---|
| `page.claimed` | `{ slug }` |
| `page.renamed` | `{ oldSlug, newSlug }` |
| `page.primary_changed` | `{ slug }` |
| `page.deleted` | `{ slug }` — falls back to claim/directory |
| `page.reserved` | `{ slug }` — reserved slug for the claim QR |
| `minting.opted_in` | `{}` |
| `minting.opted_out` | `{ deleteExisting }` — always a full delete |

Idempotent on `eventId` (`duplicate: true`). Older `occurredAt` than the last applied event for that partner is ignored. Unknown type: 400 `invalid_event`. Slug changes re-render the poster.

Minting is on by default. Users see a notice at upload and can opt out.
