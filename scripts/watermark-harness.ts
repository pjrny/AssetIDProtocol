import { writeFileSync } from "node:fs";
import { extract, psnr, W, H, type Img } from "../src/shared/watermark/codec.ts";
import { decodeImage, encodeJpeg, scaleImage, cropPercent } from "../src/shared/image.ts";
import { encodePng } from "../src/shared/png.ts";
import { rectifyPoster, warpPerspective } from "../src/shared/watermark/rectify.ts";
import { renderPoster } from "../workers/pj-profile-asset/src/poster.ts";

function photoBytes(seed: number): Promise<Uint8Array> {
  const w = 320, h = 400;
  const data = new Uint8Array(w * h * 4);
  const skin = [
    [196, 148, 122], [168, 112, 86], [122, 78, 58], [92, 58, 44], [214, 176, 148], [150, 104, 92],
  ][seed % 6]!;
  const bg = [
    [48, 62, 78], [72, 54, 46], [36, 48, 42], [88, 80, 70], [40, 40, 52], [64, 72, 68],
  ][seed % 6]!;
  const cx = 140 + (seed * 7) % 40;
  const cy = 130 + (seed * 11) % 36;
  const rx = 58 + (seed % 18);
  const ry = 78 + (seed % 22);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    const face = Math.exp(-(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2));
    const hair = y < cy - ry * 0.35 && Math.abs(x - cx) < rx * 1.05 ? 0.55 : 0;
    const n = (x * (11 + seed % 5) + y * (7 + seed % 3) + seed * 13) % 17;
    data[p] = Math.min(255, Math.round(bg[0]! * (1 - face) + skin[0]! * face * (1 - hair) + 28 * hair + n));
    data[p + 1] = Math.min(255, Math.round(bg[1]! * (1 - face) + skin[1]! * face * (1 - hair) + 22 * hair + n));
    data[p + 2] = Math.min(255, Math.round(bg[2]! * (1 - face) + skin[2]! * face * (1 - hair) + 18 * hair + n));
    data[p + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
}

function unmarkedPhotoLike(seed: number, w: number, h: number): Img {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    const face = Math.exp(-(((x - w * 0.5) / (w * 0.22)) ** 2 + ((y - h * 0.38) / (h * 0.2)) ** 2));
    const n = (x * 17 + y * 31 + seed * 13) % 23;
    data[p] = Math.min(255, 70 + face * 120 + n);
    data[p + 1] = Math.min(255, 50 + face * 80 + n);
    data[p + 2] = Math.min(255, 40 + face * 60 + n);
    data[p + 3] = 255;
  }
  return { width: w, height: h, data };
}

function unmarkedPosterLike(seed: number): Img {
  const img = unmarkedPhotoLike(seed, W, H);
  for (let y = 36; y < H - 36; y++) for (let x = 36; x < W - 36; x++) {
    if (x < 40 || y < 40 || x >= W - 40 || y >= H - 40) {
      const p = (y * W + x) * 4;
      img.data[p] = 244; img.data[p + 1] = 239; img.data[p + 2] = 230;
    }
  }
  return img;
}

async function printPhoto(img: Img): Promise<Img> {
  const warped = warpPerspective(img, [
    { x: 80, y: 40 }, { x: 980, y: 90 }, { x: 1040, y: 1380 }, { x: 40, y: 1320 },
  ], 1120, 1480);
  // lighting + noise
  for (let i = 0; i < warped.data.length; i += 4) {
    const shade = 0.82 + ((i / 4) % 97) / 400;
    warped.data[i] = Math.max(0, Math.min(255, Math.round(warped.data[i]! * shade + ((i * 13) % 7) - 3)));
    warped.data[i + 1] = Math.max(0, Math.min(255, Math.round(warped.data[i + 1]! * shade)));
    warped.data[i + 2] = Math.max(0, Math.min(255, Math.round(warped.data[i + 2]! * shade)));
  }
  return warped;
}

const N = 30;
const ids = Array.from({ length: N }, (_, i) => (0x1000000000n + BigInt(i) * 0x111111111n).toString(16).padStart(20, "0").slice(0, 20));

type Row = { name: string; ok: number; total: number };
const rows: Row[] = [];
let psnrSum = 0;

const posters: { id: string; rgba: Img; png: Uint8Array }[] = [];
for (let i = 0; i < N; i++) {
  const rendered = await renderPoster({
    photoBytes: await photoBytes(i + 1),
    name: "Oscar Voigt",
    qrUrl: "https://mylinks.patronjourney.com/oscar-voigt",
    qrMode: "mylinks",
    watermarkId: ids[i]!,
  });
  posters.push({ id: ids[i]!, rgba: rendered.rgba, png: rendered.png });
  psnrSum += psnr(rendered.clean, rendered.rgba);
}
psnrSum /= N;

async function score(name: string, fn: (p: { id: string; rgba: Img; png: Uint8Array }) => Promise<boolean>) {
  let ok = 0;
  for (const p of posters) if (await fn(p)) ok++;
  rows.push({ name, ok, total: posters.length });
  console.log(name, `${ok}/${posters.length}`);
}

await score("png-resave", async (p) => {
  const img = await decodeImage(await encodePng(p.rgba));
  const r = extract(img);
  return r.ok && r.hex === p.id;
});
await score("jpeg-q85", async (p) => {
  const img = await decodeImage(encodeJpeg(p.rgba, 85));
  const r = extract(img);
  return r.ok && r.hex === p.id;
});
await score("jpeg-q70", async (p) => {
  const img = await decodeImage(encodeJpeg(p.rgba, 70));
  const r = extract(img);
  return r.ok && r.hex === p.id;
});
await score("downscale-50", async (p) => {
  const small = scaleImage(p.rgba, W / 2, H / 2);
  const r = extract(small);
  return r.ok && r.hex === p.id;
});
await score("crop-10", async (p) => {
  const r = extract(cropPercent(p.rgba, 0.1));
  return r.ok && r.hex === p.id;
});
await score("print-photo-raw", async (p) => {
  const shot = await printPhoto(p.rgba);
  const r = extract(shot);
  return r.ok && r.hex === p.id;
});
await score("print-photo-rectified", async (p) => {
  const shot = await printPhoto(p.rgba);
  const rect = rectifyPoster(shot);
  if (!rect) return false;
  const r = extract(rect);
  return r.ok && r.hex === p.id;
});

let fp = 0;
const FP_N = 500;
for (let i = 0; i < FP_N; i++) {
  const img = i % 2 === 0 ? unmarkedPhotoLike(1000 + i, W, H) : unmarkedPosterLike(2000 + i);
  const r = extract(img);
  if (r.ok) {
    fp++;
    console.log("false positive", i, r.hex);
  }
}
rows.push({ name: "false-positives-unmarked", ok: fp, total: FP_N });
console.log("false positives", fp, "/", FP_N);
console.log("psnr", psnrSum);

const table = [
  "| Test | Result |",
  "|---|---|",
  ...rows.map((r) => r.name === "false-positives-unmarked" ? `| ${r.name} | ${r.ok} / ${r.total} |` : `| ${r.name} | ${r.ok}/${r.total} |`),
  `| PSNR (dB) | ${psnrSum.toFixed(2)} |`,
].join("\n");
writeFileSync("/tmp/watermark-results.md", table);
console.log(table);
if (fp !== 0) process.exit(1);
