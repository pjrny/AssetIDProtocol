import { b64encode, type OdooAttachment, type OdooClient, type PartnerRecord, type ProfileStatusJson } from "./odoo";

const POSTER_NAMES = ["connect-with-me.png", "connect-with-me.pdf"];

export class LiveOdooClient implements OdooClient {
  constructor(private baseUrl: string, private apiKey: string) {}

  private async call<T>(model: string, method: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/json/2/${model}/${method}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `bearer ${this.apiKey}`,
        "content-type": "application/json; charset=utf-8",
        "user-agent": "pj-profile-asset",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`odoo ${model}.${method} ${res.status}`);
    return res.json() as Promise<T>;
  }

  async searchProfileAttachments(after: { write_date: string; id: number } | null, limit: number): Promise<OdooAttachment[]> {
    const domain: unknown[] = [["res_model", "=", "res.partner"], ["res_field", "=", "image_1920"]];
    if (after) {
      domain.push("|", ["write_date", ">", after.write_date], "&", ["write_date", "=", after.write_date], ["id", ">", after.id]);
    }
    return this.call("ir.attachment", "search_read", {
      domain, fields: ["id", "res_id", "mimetype", "write_date", "file_size"],
      order: "write_date asc, id asc", limit,
    });
  }

  async latestProfileAttachment(): Promise<OdooAttachment | null> {
    const rows = await this.call<OdooAttachment[]>("ir.attachment", "search_read", {
      domain: [["res_model", "=", "res.partner"], ["res_field", "=", "image_1920"]],
      fields: ["id", "res_id", "mimetype", "write_date", "file_size"],
      order: "write_date desc, id desc", limit: 1,
    });
    return rows[0] ?? null;
  }

  async readAttachment(id: number): Promise<OdooAttachment | null> {
    const rows = await this.call<OdooAttachment[]>("ir.attachment", "read", {
      ids: [id], fields: ["id", "res_id", "mimetype", "write_date", "file_size", "datas"],
    });
    return rows[0] ?? null;
  }

  async currentProfileAttachment(partnerId: number): Promise<OdooAttachment | null> {
    const rows = await this.call<OdooAttachment[]>("ir.attachment", "search_read", {
      domain: [["res_model", "=", "res.partner"], ["res_field", "=", "image_1920"], ["res_id", "=", partnerId]],
      fields: ["id", "res_id", "mimetype", "write_date", "file_size", "datas"],
      order: "write_date desc, id desc", limit: 1,
    });
    return rows[0] ?? null;
  }

  async readPartner(partnerId: number): Promise<PartnerRecord | null> {
    const rows = await this.call<PartnerRecord[]>("res.partner", "read", {
      ids: [partnerId], fields: ["id", "name", "seo_name", "additional_identifiers"],
    });
    return rows[0] ?? null;
  }

  async writeAssetId(partnerId: number, assetId: string | null): Promise<void> {
    await this.call("res.partner", "write", { ids: [partnerId], vals: { seo_name: assetId || false } });
  }

  async mergeStatus(partnerId: number, status: ProfileStatusJson): Promise<void> {
    try {
      const partner = await this.readPartner(partnerId);
      const current = partner?.additional_identifiers && typeof partner.additional_identifiers === "object"
        ? { ...partner.additional_identifiers } : {};
      await this.call("res.partner", "write", {
        ids: [partnerId],
        vals: { additional_identifiers: { ...current, ...status } },
      });
      const after = await this.readPartner(partnerId);
      const stored = after?.additional_identifiers && typeof after.additional_identifiers === "object"
        ? after.additional_identifiers : {};
      const missing = (Object.keys(status) as (keyof ProfileStatusJson)[]).filter((key) => stored[key] !== status[key]);
      if (missing.length) console.warn("odoo additional_identifiers dropped status keys", { partnerId, missing });
    } catch {
      console.warn("odoo additional_identifiers status write failed", { partnerId });
    }
  }

  async replacePosterAttachments(partnerId: number, png: Uint8Array, pdf: Uint8Array): Promise<void> {
    await this.deletePosterAttachments(partnerId);
    await this.call("ir.attachment", "create", {
      vals_list: [
        { name: "connect-with-me.png", res_model: "res.partner", res_id: partnerId, mimetype: "image/png", datas: b64encode(png) },
        { name: "connect-with-me.pdf", res_model: "res.partner", res_id: partnerId, mimetype: "application/pdf", datas: b64encode(pdf) },
      ],
    });
  }

  async deletePosterAttachments(partnerId: number): Promise<void> {
    const rows = await this.call<{ id: number }[]>("ir.attachment", "search_read", {
      domain: [["res_model", "=", "res.partner"], ["res_id", "=", partnerId], ["name", "in", POSTER_NAMES]],
      fields: ["id"],
    });
    if (rows.length) await this.call("ir.attachment", "unlink", { ids: rows.map((r) => r.id) });
  }
}
