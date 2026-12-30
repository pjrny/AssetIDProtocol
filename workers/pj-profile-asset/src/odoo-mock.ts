import { b64encode, type OdooAttachment, type OdooClient, type PartnerRecord, type ProfileStatusJson } from "./odoo";

export class MockOdooClient implements OdooClient {
  attachments: OdooAttachment[] = [];
  partners = new Map<number, PartnerRecord>();
  posters = new Map<number, { png: Uint8Array; pdf: Uint8Array }>();
  nextId = 1;
  /** When true, mimic Odoo 19.3 dropping unknown additional_identifiers keys. */
  dropStatusKeys = false;

  seedPartner(id: number, name: string) {
    this.partners.set(id, { id, name, seo_name: null, additional_identifiers: { keep: "yes" } });
  }

  putPhoto(partnerId: number, bytes: Uint8Array, mimetype: string, write_date: string) {
    const existing = this.attachments.filter((a) => a.res_id === partnerId);
    for (const a of existing) this.attachments = this.attachments.filter((x) => x.id !== a.id);
    const att: OdooAttachment = {
      id: this.nextId++, res_id: partnerId, mimetype, write_date, file_size: bytes.length, datas: b64encode(bytes),
    };
    this.attachments.push(att);
    return att;
  }

  removePhoto(partnerId: number, write_date: string) {
    this.attachments = this.attachments.filter((a) => a.res_id !== partnerId);
    // A tombstone attachment is not required: poller treats missing/SVG as no photo when it sees a change.
    // Tests call processPartner directly or insert an SVG.
    void write_date;
  }

  async searchProfileAttachments(after: { write_date: string; id: number } | null, limit: number): Promise<OdooAttachment[]> {
    return this.attachments
      .filter((a) => !after || a.write_date > after.write_date || (a.write_date === after.write_date && a.id > after.id))
      .sort((a, b) => a.write_date.localeCompare(b.write_date) || a.id - b.id)
      .slice(0, limit)
      .map(({ datas, ...rest }) => rest);
  }
  async latestProfileAttachment(): Promise<OdooAttachment | null> {
    const rows = [...this.attachments].sort((a, b) => b.write_date.localeCompare(a.write_date) || b.id - a.id);
    return rows[0] ? { ...rows[0], datas: undefined } : null;
  }
  async readAttachment(id: number): Promise<OdooAttachment | null> {
    return this.attachments.find((a) => a.id === id) ?? null;
  }
  async currentProfileAttachment(partnerId: number): Promise<OdooAttachment | null> {
    const rows = this.attachments.filter((a) => a.res_id === partnerId).sort((a, b) => b.write_date.localeCompare(a.write_date) || b.id - a.id);
    return rows[0] ?? null;
  }
  async readPartner(partnerId: number): Promise<PartnerRecord | null> {
    return this.partners.get(partnerId) ?? null;
  }
  async writeAssetId(partnerId: number, assetId: string | null): Promise<void> {
    const p = this.partners.get(partnerId);
    if (p) p.seo_name = assetId;
  }
  async mergeStatus(partnerId: number, status: ProfileStatusJson): Promise<void> {
    const p = this.partners.get(partnerId);
    if (!p) return;
    const current = p.additional_identifiers && typeof p.additional_identifiers === "object" ? { ...p.additional_identifiers } : {};
    if (this.dropStatusKeys) {
      p.additional_identifiers = current;
      console.warn("odoo additional_identifiers dropped status keys", { partnerId, missing: Object.keys(status) });
      return;
    }
    p.additional_identifiers = { ...current, ...status };
    const missing = (Object.keys(status) as (keyof ProfileStatusJson)[]).filter((key) => (p.additional_identifiers as Record<string, unknown>)[key] !== status[key]);
    if (missing.length) console.warn("odoo additional_identifiers dropped status keys", { partnerId, missing });
  }
  async replacePosterAttachments(partnerId: number, png: Uint8Array, pdf: Uint8Array): Promise<void> {
    this.posters.set(partnerId, { png, pdf });
  }
  async deletePosterAttachments(partnerId: number): Promise<void> {
    this.posters.delete(partnerId);
  }
}
