// Gera assets/fonts/MikasaIcons2.ttf: o passarinho do Mikasa (U+F8F0) e a
// marca do OpenBuild (U+F8F1).
import fs from "node:fs";

// Contornos traçados de mikasa-bird.png (coordenadas da imagem). [x,y] é ponto
// na curva; [cx,cy,x,y] é uma curva quadrática até (x,y).
const shapes = [
  // asa de cima
  [[318, 190], [400, 270, 515, 305], [612, 345, 662, 452], [590, 468, 505, 462], [462, 455, 420, 430], [455, 440, 498, 438], [390, 410, 345, 315], [400, 355, 458, 365], [350, 300, 318, 190]],
  // cabeça e bico
  [[682, 448], [730, 398, 800, 402], [840, 405, 858, 437], [895, 458], [855, 466, 832, 498], [815, 520], [760, 480, 682, 448]],
  // cachecol
  [[168, 450], [270, 385, 372, 425], [490, 510, 622, 500], [695, 470, 765, 520], [815, 540], [800, 592, 755, 590], [690, 585, 620, 550], [505, 515, 440, 565], [350, 570, 300, 505], [262, 498, 222, 522], [238, 480, 212, 452], [190, 444, 168, 450]],
  // corpo e cauda
  [[590, 562], [690, 605, 772, 612], [715, 715, 520, 722], [552, 690, 576, 642], [500, 760, 400, 752], [330, 748, 290, 715], [370, 690, 442, 655], [360, 660, 326, 625], [470, 610, 590, 562]],
];

const UPM = 1000, ADVANCE = 600, X0 = 168, Y0 = 190, W = 727, H = 570;
const scale = 1000 / W;
const fx = (x) => Math.round((x - X0) * scale);
const fy = (y) => Math.round(650 - (y - Y0) * scale);

const u16 = (...v) => Buffer.from(v.flatMap((n) => [(n >> 8) & 255, n & 255]));
const u32 = (...v) => Buffer.from(v.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]));

// Marca do OpenBuild numa grade 1000×1000 (y para baixo): moldura aberta no
// canto, um ">", o cursor e uma faísca. Os mesmos pontos de assets/logo.svg.
const mark = [
  [[180, 100], [560, 100], [560, 210], [210, 210], [210, 790], [790, 790], [790, 440], [900, 440], [900, 820], [900, 900, 820, 900], [180, 900], [100, 900, 100, 820], [100, 180], [100, 100, 180, 100]],
  [[300, 330], [390, 290], [590, 500], [390, 710], [300, 670], [460, 500]],
  [[580, 620], [730, 620], [730, 710], [580, 710]],
  [[760, 90], [800, 200], [910, 240], [800, 280], [760, 390], [720, 280], [610, 240], [720, 200]],
];

function outline(shape, mx, my) {
  const pts = [];
  shape.forEach((s) => {
    if (s.length === 4) pts.push([mx(s[0]), my(s[1]), 0], [mx(s[2]), my(s[3]), 1]);
    else pts.push([mx(s[0]), my(s[1]), 1]);
  });
  const first = pts[0], last = pts[pts.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) pts.pop();
  // TrueType pede os contornos externos em sentido horário.
  const area = pts.reduce((a, p, i) => { const q = pts[(i + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0);
  return area > 0 ? pts.reverse() : pts;
}

function build(contours) {
  const all = contours.flat();
  const box = [Math.min(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1])), Math.max(...all.map((p) => p[0])), Math.max(...all.map((p) => p[1]))];
  let end = -1;
  const ends = contours.map((c) => (end += c.length));
  const deltas = (k) => u16(...all.map((p, i) => (p[k] - (i ? all[i - 1][k] : 0)) & 0xffff));
  let data = Buffer.concat([u16(contours.length, ...box.map((v) => v & 0xffff), ...ends, 0), Buffer.from(all.map((p) => p[2])), deltas(0), deltas(1)]);
  data = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  return { data, box, points: all.length, contours: contours.length };
}

const glyphs = [
  build(shapes.map((s) => outline(s, fx, fy))),
  build(mark.map((s) => outline(s, (x) => x - 100, (y) => 850 - y))),
];
const box = [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...glyphs.map((g) => g.box[i])));
const points = Math.max(...glyphs.map((g) => g.points));
const contourMax = Math.max(...glyphs.map((g) => g.contours));
const glyf = Buffer.concat(glyphs.map((g) => g.data));

function name() {
  const records = [[1, "Mikasa Icons"], [2, "Regular"], [3, "MikasaIcons-1"], [4, "Mikasa Icons"], [5, "Version 1.0"], [6, "MikasaIcons-Regular"]];
  const strings = records.map(([, s]) => Buffer.from(s, "utf16le").swap16());
  let at = 0;
  const head = records.map(([id], i) => { const r = u16(3, 1, 0x409, id, strings[i].length, at); at += strings[i].length; return r; });
  return Buffer.concat([u16(0, records.length, 6 + 12 * records.length), ...head, ...strings]);
}

const CODE = 0xf8f0, LAST = 0xf8f1;
// cmap formato 4 com um segmento para U+F8F0 e o terminador.
const sub = Buffer.concat([u16(4, 32, 0, 4, 4, 1, 0), u16(LAST, 0xffff, 0, CODE, 0xffff), u16((1 - CODE) & 0xffff, 1, 0, 0)]);
const os2 = Buffer.alloc(96);
u16(4, ADVANCE, 400, 5, 0).copy(os2, 0);
os2.write("MIKA", 58, "latin1");
u16(0x40, CODE, LAST, 800, -200 & 0xffff, 0, 800, 200).copy(os2, 62);

const tables = {
  "OS/2": os2,
  cmap: Buffer.concat([u16(0, 1, 3, 1), u32(12), sub]),
  glyf,
  head: Buffer.concat([u32(0x00010000, 0x00010000, 0, 0x5f0f3cf5), u16(3, UPM), u32(0, 0, 0, 0), u16(...box.map((v) => v & 0xffff), 0, 8, 2, 0, 0)]),
  hhea: Buffer.concat([u32(0x00010000), u16(800, -200 & 0xffff, 0, box[2], 0, 0, box[2], 1, 0, 0, 0, 0, 0, 0, 0, 3)]),
  hmtx: u16(ADVANCE, 0, ADVANCE, glyphs[0].box[0], ADVANCE, glyphs[1].box[0]),
  loca: u16(0, 0, glyphs[0].data.length / 2, glyf.length / 2),
  maxp: Buffer.concat([u32(0x00010000), u16(3, points, contourMax, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)]),
  name: name(),
  post: Buffer.concat([u32(0x00030000, 0), u16(-100 & 0xffff, 50), u32(1, 0, 0, 0, 0)]),
};

const sum = (b) => { const p = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]); let s = 0; for (let i = 0; i < p.length; i += 4) s = (s + p.readUInt32BE(i)) >>> 0; return s; };
const tags = Object.keys(tables).sort();
const pow = 2 ** Math.floor(Math.log2(tags.length));
let offset = 12 + 16 * tags.length;
const dir = [], body = [];
for (const tag of tags) {
  const t = tables[tag];
  dir.push(Buffer.concat([Buffer.from(tag, "latin1"), u32(sum(t), offset, t.length)]));
  const padded = Buffer.concat([t, Buffer.alloc((4 - (t.length % 4)) % 4)]);
  body.push(padded);
  offset += padded.length;
}
const font = Buffer.concat([u32(0x00010000), u16(tags.length, pow * 16, Math.log2(pow), tags.length * 16 - pow * 16), ...dir, ...body]);
const headAt = font.readUInt32BE(12 + 16 * tags.indexOf("head") + 8);
font.writeUInt32BE((0xb1b0afba - sum(font)) >>> 0, headAt + 8);
fs.writeFileSync(new URL("../assets/fonts/MikasaIcons2.ttf", import.meta.url), font);
console.log("MikasaIcons2.ttf", font.length, "bytes");
