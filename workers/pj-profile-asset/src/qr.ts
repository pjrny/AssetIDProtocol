export const MYLINKS_BASE = "https://mylinks.patronjourney.com";

export type QrTarget = "mylinks" | "claim" | "directory";

export function resolveQr(opts: { slug: string | null; reservedSlug: string | null }): { qrTarget: QrTarget; targetUrl: string } {
  if (opts.slug) return { qrTarget: "mylinks", targetUrl: `${MYLINKS_BASE}/${opts.slug}` };
  if (opts.reservedSlug) return { qrTarget: "claim", targetUrl: `${MYLINKS_BASE}/${opts.reservedSlug}` };
  return { qrTarget: "directory", targetUrl: `${MYLINKS_BASE}/` };
}
