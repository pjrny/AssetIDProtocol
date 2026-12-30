/** A6 portrait print PDF. Page size is a constant so A5 is a one-line change. */
import { decodePng } from "../../../src/shared/png";

export const PRINT_PAGE_MM = { w: 105, h: 148 }; // A6 portrait. Switch to A5 with { w: 148, h: 210 }.

const MM_TO_PT = 72 / 25.4;

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  void writer.write(data);
  void writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

export async function posterPdf(png: Uint8Array): Promise<Uint8Array> {
  const img = await decodePng(png);
  const rgb = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, p = 0, q = 0; i < img.width * img.height; i++, p += 4) {
    rgb[q++] = img.data[p]!;
    rgb[q++] = img.data[p + 1]!;
    rgb[q++] = img.data[p + 2]!;
  }
  const compressed = await deflate(rgb);
  const pageW = PRINT_PAGE_MM.w * MM_TO_PT;
  const pageH = PRINT_PAGE_MM.h * MM_TO_PT;
  const enc = new TextEncoder();
  const objs: Uint8Array[] = [];
  const add = (s: string) => objs.push(enc.encode(s));
  add("1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n");
  add("2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n");
  add(`3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}]/Contents 4 0 R/Resources<</XObject<</Im0 5 0 R>>>>>>endobj\n`);
  const content = `q ${pageW.toFixed(2)} 0 0 ${pageH.toFixed(2)} 0 0 cm /Im0 Do Q`;
  add(`4 0 obj<</Length ${content.length}>>stream\n${content}\nendstream\nendobj\n`);
  const imgHead = enc.encode(`5 0 obj<</Type/XObject/Subtype/Image/Width ${img.width}/Height ${img.height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode/Length ${compressed.length}>>stream\n`);
  const imgTail = enc.encode("\nendstream\nendobj\n");
  const imgObj = new Uint8Array(imgHead.length + compressed.length + imgTail.length);
  imgObj.set(imgHead, 0);
  imgObj.set(compressed, imgHead.length);
  imgObj.set(imgTail, imgHead.length + compressed.length);
  objs.push(imgObj);

  const header = enc.encode("%PDF-1.4\n");
  const offsets = [0];
  let pos = header.length;
  for (const o of objs) {
    offsets.push(pos);
    pos += o.length;
  }
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${pos}\n%%EOF\n`;
  const tail = enc.encode(xref + trailer);
  const out = new Uint8Array(pos + tail.length);
  out.set(header, 0);
  let o = header.length;
  for (const obj of objs) {
    out.set(obj, o);
    o += obj.length;
  }
  out.set(tail, o);
  return out;
}
