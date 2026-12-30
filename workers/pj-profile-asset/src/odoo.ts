/** Odoo client interface. Live JSON-2 and an in-memory mock for tests. */

export type OdooAttachment = {
  id: number;
  res_id: number;
  mimetype: string;
  write_date: string;
  file_size: number;
  datas?: string;
};

export type PartnerRecord = {
  id: number;
  name: string;
  seo_name: string | false | null;
  additional_identifiers: Record<string, unknown> | false | null;
};

export type ProfileStatusJson = {
  state: string;
  photoVersion: number | null;
  qrTarget: string;
  optedOut: boolean;
};

export interface OdooClient {
  searchProfileAttachments(after: { write_date: string; id: number } | null, limit: number): Promise<OdooAttachment[]>;
  latestProfileAttachment(): Promise<OdooAttachment | null>;
  readAttachment(id: number): Promise<OdooAttachment | null>;
  currentProfileAttachment(partnerId: number): Promise<OdooAttachment | null>;
  readPartner(partnerId: number): Promise<PartnerRecord | null>;
  writeAssetId(partnerId: number, assetId: string | null): Promise<void>;
  mergeStatus(partnerId: number, status: ProfileStatusJson): Promise<void>;
  replacePosterAttachments(partnerId: number, png: Uint8Array, pdf: Uint8Array): Promise<void>;
  deletePosterAttachments(partnerId: number): Promise<void>;
}

export function isSvgAttachment(a: { mimetype?: string; file_size?: number; datas?: string }): boolean {
  const mime = (a.mimetype || "").toLowerCase();
  if (mime.includes("svg")) return true;
  if (a.datas) {
    try {
      const head = atob(a.datas.slice(0, 80));
      if (head.trimStart().toLowerCase().includes("<svg") || head.trimStart().startsWith("<?xml")) return true;
    } catch { /* ignore */ }
  }
  return (a.file_size ?? 0) > 0 && (a.file_size ?? 0) <= 400 && mime.includes("svg");
}

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
