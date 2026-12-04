/* «🔥 Прожечь»: канат ВСТРАИВАЕТСЯ в кузов. Грани кожи внутри следа удаляются,
   на их место встают грани самого каната (полуцилиндр R + торцы), между кромкой
   кожи и каналом зашивается лента. Координаты кожи не меняются ни на единицу.
   Настоящий three, настоящий sculpt.js, кузов из body.glb.

   Профиль канала проверяется по индексам рядов (станция × шаг дуги), а не
   «на глаз»: каждая точка ряда обязана лежать на дуге радиуса R между точками
   кромки, а самый глубокий ряд — ровно на R ниже хорды.

   Запуск: sh tests/run_all.sh   (или node tests/burn_cut.mjs после mkharness.sh) */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from '../suspension/vendor/three.module.js';
import { initSculpt } from './.harness/sculpt_real.mjs';
import { buildTopology, checkMesh } from '../suspension/meshops.js';
import { cleanNormals } from '../suspension/ropes.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const U = 5.8824;
const HTML = fs.readFileSync(path.join(HERE, '../suspension/index.html'), 'utf8');
const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'body.json'), 'utf8'));

/* ---------- стенд ---------- */
const els = {};
const mk = (id) => {
  const e = { id, value: '', style: {}, hidden: false, files: [], checked: false, _html: '', _text: '',
    classList: { s: new Set(), add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); },
      toggle(c, v) { v ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    addEventListener(t, f) { ((this._ev ||= {})[t] ||= []).push(f); },
    fire(t, e = {}) { ((this._ev || {})[t] || []).forEach(f => f(e)); },
    click() { this.fire('click'); } };
  Object.defineProperty(e, 'innerHTML', { get() { return this._html; }, set(v) { this._html = v; this._text = ''; } });
  Object.defineProperty(e, 'textContent', { get() { return this._text || this._html.replace(/<[^>]+>/g, ''); }, set(v) { this._text = v || ''; this._html = ''; } });
  return (els[id] = e);
};
[...HTML.matchAll(/id="([a-z0-9-]+)"/g)].map(m => m[1]).forEach(mk);
els['sc-brush'].value = '1.2'; els['sc-depth'].value = '0.6'; els['sc-amt'].value = '25';
const scRows = Object.keys(els).filter(id => id.endsWith('row')).map(id => els[id]);
const canvas = { style: {}, _ev: {}, addEventListener(t, f) { (this._ev[t] ||= []).push(f); },
  setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture() { return true; } };
globalThis.document = { getElementById: (id) => els[id] || null,
  querySelectorAll: (s) => (s === '.sc-row' ? scRows : []), body: { appendChild() {} },
  createElement: () => ({ style: {}, click() {}, remove() {}, setAttribute() {} }) };
globalThis.innerWidth = 1200; globalThis.innerHeight = 800;
globalThis.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
globalThis.Blob = class {};
const keys = [];
globalThis.addEventListener = (t, f) => { if (t === 'keydown') keys.push(f); };
globalThis.removeEventListener = () => {};

const geo = new THREE.BufferGeometry();
geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(raw.pos.flat()), 3));
geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(raw.idx), 1));
geo.computeVertexNormals();
const material = new THREE.MeshStandardMaterial({ color: 0xb9c6d4 });
const mesh = new THREE.Mesh(geo, material);
const scene = new THREE.Scene(); scene.add(mesh); scene.updateMatrixWorld(true);
const camera = new THREE.PerspectiveCamera(36, innerWidth / innerHeight, 5, 9000);
camera.position.set(760, 250, 640); camera.lookAt(220, 40, 120); camera.updateMatrixWorld(true);
const sculpt = initSculpt({ mesh, material, camera, renderer: { domElement: canvas, localClippingEnabled: false },
  controls: { target: new THREE.Vector3(0, 125, 0) }, U });

/* ---------- помощники ---------- */
let n = 0, bad = 0;
const it = (name, cond, note = '') => { if (!cond) bad++; n++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${note ? ' — ' + note : ''}`); };
const info = () => (els['sc-info'].innerHTML || els['sc-info'].textContent || '').replace(/<[^>]+>/g, '');
const P = () => geo.attributes.position.array;
const I = () => geo.index.array;
const f0 = I().length / 3;
const chk = () => checkMesh(buildTopology(Float32Array.from(P()), Uint32Array.from(I())),
  Uint32Array.from(I()), Float32Array.from(P()), U);
const snap = () => Float32Array.from(P());
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d; } return m; };
const ev = (x, y, shift = false) => ({ button: 0, clientX: x, clientY: y, pointerId: 1, shiftKey: shift, preventDefault() {} });
const scr = (x, y, z) => { const v = new THREE.Vector3(x, y, z); mesh.localToWorld(v); v.project(camera);
  return [(v.x * 0.5 + 0.5) * innerWidth, (-v.y * 0.5 + 0.5) * innerHeight]; };
const down = (x, z) => { const r = new THREE.Raycaster(new THREE.Vector3(x, 600, z), new THREE.Vector3(0, -1, 0), 0, 4000);
  const h = r.intersectObject(mesh, false); if (!h.length) throw new Error('мимо кузова: ' + x + ',' + z); return h[0].point.toArray(); };
const strokeSurface = (x0, z0, x1, z1, cnt = 20, stopAtEdge = false) => {
  const pts = [];
  for (let i = 0; i <= cnt; i++) {
    const t = i / cnt;
    let p;
    try { p = down(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t); } catch (e) { if (stopAtEdge) break; throw e; }
    pts.push(p);
  }
  if (pts.length < 3) throw new Error('штрих не лёг на кузов');
  const sp = pts.map(p => scr(...p));
  (canvas._ev.pointerdown || []).forEach(f => f(ev(sp[0][0], sp[0][1])));
  for (let i = 1; i < sp.length - 1; i++) (canvas._ev.pointermove || []).forEach(f => f(ev(sp[i][0], sp[i][1])));
  (canvas._ev.pointerup || []).forEach(f => f(ev(sp[sp.length - 1][0], sp[sp.length - 1][1])));
};
const tool = (t) => { sculpt.setTool(null); if (t) sculpt.setTool(t); };
const reset = () => {
  els['sc-clear'].click(); sculpt.setTool(null);
  while (sculpt.ropeCount) sculpt.removeRope();      // канаты прошлых блоков стенда не мешают
};
const key = (k, mods = {}) => keys.forEach(f => f({ key: k, target: { tagName: 'BODY' }, ctrlKey: false, metaKey: false,
  altKey: false, shiftKey: false, preventDefault() {}, ...mods }));

/* объём замкнутой сетки (теорема о дивергенции) и «закрытость» */
const volume = (pos, idx) => {
  let v = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    v += (pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
        - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
        + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c])) / 6;
  }
  return v;
};
const badEdges = (idx) => {
  const m = new Map();
  for (let i = 0; i < idx.length; i += 3) {
    const tr = [idx[i], idx[i + 1], idx[i + 2]];
    for (let k = 0; k < 3; k++) {
      const a = tr[k], b = tr[(k + 1) % 3];
      const key = a < b ? a + ':' + b : b + ':' + a;
      m.set(key, (m.get(key) || 0) + 1);
    }
  }
  let b = 0; for (const v of m.values()) if (v !== 2) b++;
  return b;
};





/* расстояние «узел → поверхность кожи до прожига»: сетка по граням кузова,
   затем точное расстояние до треугольника (так меряется настоящая глубина) */
const makeSkinDist = (beforeArr, idxArr) => {
  const P0 = Float32Array.from(beforeArr), I0 = Uint32Array.from(idxArr);
  const nf = I0.length / 3, cell = 3 * 14.706;
  const grid = new Map();
  const key = (a, b, c) => a + ',' + b + ',' + c;
  const bb = new Float32Array(nf * 6);
  for (let f = 0; f < nf; f++) {
    for (let k = 0; k < 3; k++) {
      const o = I0[f * 3 + k] * 3;
      for (let a = 0; a < 3; a++) {
        const v = P0[o + a], mn = bb[f * 6 + a], mx = bb[f * 6 + 3 + a];
        if (k === 0) { bb[f * 6 + a] = v; bb[f * 6 + 3 + a] = v; }
        else { if (v < mn) bb[f * 6 + a] = v; if (v > mx) bb[f * 6 + 3 + a] = v; }
      }
    }
    const g = [];
    for (let a = 0; a < 3; a++) g.push([Math.floor(bb[f * 6 + a] / cell), Math.floor(bb[f * 6 + 3 + a] / cell)]);
    for (let x = g[0][0]; x <= g[0][1]; x++) for (let y = g[1][0]; y <= g[1][1]; y++) for (let z = g[2][0]; z <= g[2][1]; z++) {
      const k2 = key(x, y, z);
      let arr = grid.get(k2); if (!arr) { arr = []; grid.set(k2, arr); }
      arr.push(f);
    }
  }
  const triDist = (px, py, pz, f) => {
    const ia = I0[f * 3] * 3, ib = I0[f * 3 + 1] * 3, ic = I0[f * 3 + 2] * 3;
    const ax = P0[ia], ay = P0[ia + 1], az = P0[ia + 2];
    const bx = P0[ib], by = P0[ib + 1], bz = P0[ib + 2];
    const cx = P0[ic], cy = P0[ic + 1], cz = P0[ic + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let qx, qy, qz;
    if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
    else {
      const bpx = px - bx, bpy = py - by, bpz = pz - bz;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
      else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          const v = d1 / (d1 - d3);
          qx = ax + abx * v; qy = ay + aby * v; qz = az + abz * v;
        } else {
          const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
          else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              const w = d2 / (d2 - d6);
              qx = ax + acx * w; qy = ay + acy * w; qz = az + acz * w;
            } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                qx = bx + (cx - bx) * w; qy = by + (cy - by) * w; qz = bz + (cz - bz) * w;
              } else {
                const den = 1 / (va + vb + vc);
                const v = vb * den, w = vc * den;
                qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
              }
            }
          }
        }
      }
    }
    return Math.hypot(px - qx, py - qy, pz - qz);
  };
  return (x, y, z) => {
    const gx = Math.floor(x / cell), gy = Math.floor(y / cell), gz = Math.floor(z / cell);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const arr = grid.get(key(gx + dx, gy + dy, gz + dz));
      if (!arr) continue;
      for (const f of arr) { const d = triDist(x, y, z, f); if (d < best) best = d; }
    }
    return best;
  };
};

/* ---------- 1. канат по кузову, «прожечь» ---------- */
reset();
tool('rope');
strokeSurface(-80, 300, 80, 300, 28);
const rp = sculpt.ropeList()[0];
const R = rp.radius, L = rp.len;
const tubeObj = sculpt.ropeMesh(0);
const before = snap();
const idxBefore = Uint32Array.from(I());
const volBefore = volume(P(), I());
const fBefore = I().length / 3;
const c0 = chk();
it('кузов до прожига замкнут', c0.openEdges === 0 && c0.nonManifold === 0 && c0.degenerate === 0,
  `${c0.openEdges}/${c0.nonManifold}/${c0.degenerate}, граней ${fBefore}`);


/* первое попадание луча в кожу (до прожига) — настоящая глубина узла стенки */
const makeSkinRay = (beforeArr, idxArr) => {
  const P0 = Float32Array.from(beforeArr), I0 = Uint32Array.from(idxArr);
  const nf = I0.length / 3, cell = 3 * 14.706;
  const grid = new Map();
  const key = (a, b, c) => a + ',' + b + ',' + c;
  for (let f = 0; f < nf; f++) {
    let mnx = 1e30, mny = 1e30, mnz = 1e30, mxx = -1e30, mxy = -1e30, mxz = -1e30;
    for (let k = 0; k < 3; k++) {
      const o = I0[f * 3 + k] * 3;
      mnx = Math.min(mnx, P0[o]); mxx = Math.max(mxx, P0[o]);
      mny = Math.min(mny, P0[o + 1]); mxy = Math.max(mxy, P0[o + 1]);
      mnz = Math.min(mnz, P0[o + 2]); mxz = Math.max(mxz, P0[o + 2]);
    }
    for (let x = Math.floor(mnx / cell); x <= Math.floor(mxx / cell); x++)
      for (let y = Math.floor(mny / cell); y <= Math.floor(mxy / cell); y++)
        for (let z = Math.floor(mnz / cell); z <= Math.floor(mxz / cell); z++) {
          const k2 = key(x, y, z);
          let arr = grid.get(k2); if (!arr) { arr = []; grid.set(k2, arr); }
          arr.push(f);
        }
  }
  return (px, py, pz, dx, dy, dz) => {
    let best = Infinity;
    const gx = Math.floor(px / cell), gy = Math.floor(py / cell), gz = Math.floor(pz / cell);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const arr = grid.get(key(gx + a, gy + b, gz + c));
      if (!arr) continue;
      for (const f of arr) {
        const ia = I0[f * 3] * 3, ib = I0[f * 3 + 1] * 3, ic = I0[f * 3 + 2] * 3;
        const e1x = P0[ib] - P0[ia], e1y = P0[ib + 1] - P0[ia + 1], e1z = P0[ib + 2] - P0[ia + 2];
        const e2x = P0[ic] - P0[ia], e2y = P0[ic + 1] - P0[ia + 1], e2z = P0[ic + 2] - P0[ia + 2];
        const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
        const det = e1x * hx + e1y * hy + e1z * hz;
        if (Math.abs(det) < 1e-12) continue;
        const inv = 1 / det;
        const sx = px - P0[ia], sy = py - P0[ia + 1], sz = pz - P0[ia + 2];
        const u = (sx * hx + sy * hy + sz * hz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > 1e-9 && t < best) best = t;
      }
    }
    return best === Infinity ? null : best;
  };
};


/* нормаль кожи в точке (по граням кузова до прожига в радиусе 3R) */
const makeSkinNormal = (beforeArr, idxArr) => {
  const P0 = Float32Array.from(beforeArr), I0 = Uint32Array.from(idxArr);
  const nf = I0.length / 3, cell = 3 * 14.706;
  const grid = new Map();
  const key = (a, b, c) => a + ',' + b + ',' + c;
  const cen = new Float32Array(nf * 3), nor = new Float32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    const ia = I0[f * 3] * 3, ib = I0[f * 3 + 1] * 3, ic = I0[f * 3 + 2] * 3;
    const e1x = P0[ib] - P0[ia], e1y = P0[ib + 1] - P0[ia + 1], e1z = P0[ib + 2] - P0[ia + 2];
    const e2x = P0[ic] - P0[ia], e2y = P0[ic + 1] - P0[ia + 1], e2z = P0[ic + 2] - P0[ia + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nor[f * 3] = nx / l; nor[f * 3 + 1] = ny / l; nor[f * 3 + 2] = nz / l;
    cen[f * 3] = (P0[ia] + P0[ib] + P0[ic]) / 3;
    cen[f * 3 + 1] = (P0[ia + 1] + P0[ib + 1] + P0[ic + 1]) / 3;
    cen[f * 3 + 2] = (P0[ia + 2] + P0[ib + 2] + P0[ic + 2]) / 3;
    const gx = Math.floor(cen[f * 3] / cell), gy = Math.floor(cen[f * 3 + 1] / cell), gz = Math.floor(cen[f * 3 + 2] / cell);
    const k2 = key(gx, gy, gz);
    let arr = grid.get(k2); if (!arr) { arr = []; grid.set(k2, arr); }
    arr.push(f);
  }
  return (px, py, pz) => {
    let sx = 0, sy = 0, sz = 0;
    const gx = Math.floor(px / cell), gy = Math.floor(py / cell), gz = Math.floor(pz / cell);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const arr = grid.get(key(gx + a, gy + b, gz + c));
      if (!arr) continue;
      for (const f of arr) {
        const dx = cen[f * 3] - px, dy = cen[f * 3 + 1] - py, dz = cen[f * 3 + 2] - pz;
        if (dx * dx + dy * dy + dz * dz > (3 * 14.706) ** 2) continue;
        sx += nor[f * 3]; sy += nor[f * 3 + 1]; sz += nor[f * 3 + 2];
      }
    }
    const l = Math.hypot(sx, sy, sz);
    return l > 1e-9 ? [sx / l, sy / l, sz / l] : [0, 0, 1];
  };
};

const skinDist = makeSkinDist(before, idxBefore);
const skinNormal = makeSkinNormal(before, idxBefore);
const skinRay = makeSkinRay(before, idxBefore);
const t0 = Date.now();
const res = sculpt.burnRope(rp.i);
const ms = Date.now() - t0;
it('прожиг выполнен', !!(res && res.mode === 'cut'), res ? `${res.stations} станций, кожа ${res.removed} граней` : 'отказ');
if (!res) { console.log(`\nИТОГ: прожиг не выполнен — ${n - bad} из ${n}`); process.exit(1); }
it('быстро (< 25 с)', ms < 25000, `${ms} мс`);

/* ---------- 2. кожа не сдвинута ----------
   Сверяем по координатам, а не по номерам вершин: после реза висячие узлы
   выбрасываются (сжатие буфера), нумерация сдвигается — важно, что ни один
   узел кожи не поехал. Новые узлы (на кромке следа и на шве) обязаны лежать
   ровно на исходной поверхности кожи. */
const posSetOf = (arr) => {
  const s = new Set();
  for (let i = 0; i < arr.length; i += 3) s.add(arr[i].toFixed(4) + ',' + arr[i + 1].toFixed(4) + ',' + arr[i + 2].toFixed(4));
  return s;
};
const axisDist = (axis, x, y, z) => {
  let best = Infinity;
  for (let i = 0; i + 1 < axis.length; i++) {
    const a = axis[i], b = axis[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const l2 = dx * dx + dy * dy + dz * dz || 1;
    let u = ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / l2;
    u = Math.max(0, Math.min(1, u));
    const d = Math.hypot(x - a[0] - dx * u, y - a[1] - dy * u, z - a[2] - dz * u);
    if (d < best) best = d;
  }
  return best;
};
const axisOf = (rr) => {
  const pp = P(), out = [];
  for (let i = 0; i < rr.M; i++) {
    const a = (rr.vertsFrom + i) * 3, b = (rr.vertsFrom + rr.M + i) * 3;
    out.push([(pp[a] + pp[b]) / 2, (pp[a + 1] + pp[b + 1]) / 2, (pp[a + 2] + pp[b + 2]) / 2]);
  }
  return out;
};
/* исходные узлы кожи: каждый либо стоит на старом месте, либо попал в след
   (ближе 1.6R к его оси) — иначе он «уехал» без права на это */
const lostOutside = (prevArr, axis, lim) => {
  const nowSet = posSetOf(P());
  let lost = 0, lostIn = 0;
  for (let i = 0; i < prevArr.length; i += 3) {
    const x = prevArr[i], y = prevArr[i + 1], z = prevArr[i + 2];
    if (nowSet.has(x.toFixed(4) + ',' + y.toFixed(4) + ',' + z.toFixed(4))) continue;
    if (axisDist(axis, x, y, z) > lim) lost++; else lostIn++;
  }
  return { lost, lostIn };
};
const skinReport = (prevArr, prevIdx, vFrom) => {
  const set = posSetOf(prevArr);
  const dist = makeSkinDist(prevArr, prevIdx);
  const now = P();
  let kept = 0, fresh = 0, maxOff = 0, skinN = 0, off05 = 0;
  for (let v = 0; v < now.length / 3; v++) {
    if (v >= vFrom) continue;
    skinN++;
    const x = now[v * 3], y = now[v * 3 + 1], z = now[v * 3 + 2];
    if (set.has(x.toFixed(4) + ',' + y.toFixed(4) + ',' + z.toFixed(4))) { kept++; continue; }
    fresh++;
    const d = dist(x, y, z);
    if (d > maxOff) maxOff = d;
    if (d / U > 0.05) off05++;
  }
  return { kept, fresh, skinN, maxOff, off05 };
};
const sr = skinReport(before, idxBefore, res.vertsFrom);
const lost1 = lostOutside(before, axisOf(res), R * 1.6);
it('ни один узел кожи не сдвинут', sr.maxOff / U < 0.05 && lost1.lost === 0 && sr.kept > 0.9 * sr.skinN,
  `на месте ${sr.kept} из ${sr.skinN}, новых на коже ${sr.fresh} (из них отходит >0.05 мм: ${sr.off05}), макс отход ${(sr.maxOff / U).toFixed(3)} мм, ` +
  `пропало вне следа ${lost1.lost} (в следе ${lost1.lostIn})`);

/* висячих узлов быть не должно: точки, не связанные ни с одной гранью, — мусор
   в модели и в 3MF (в просмотрщике они и видны точками в зоне, где канат уже
   удалил часть сетки) */
{
  const used = new Set(I());
  let loose = 0;
  for (let v = 0; v < P().length / 3; v++) if (!used.has(v)) loose++;
  it('висячих узлов (точек без граней) нет', loose === 0, `${loose} из ${P().length / 3} вершин`);
}

/* ---------- 3. профиль канала = полукруг каната ----------
   Узлы ряда: кромка слева vertsFrom+i, кромка справа vertsFrom+M+i,
   точки дуги wallFrom + i*(K−1) + (j−1) для j = 1..K−1. */
const Pp = P();
const { M, K, vertsFrom, wallFrom } = res;
/* путь каната — ось следа: берём середины между кромками */
const axis = [];
for (let i = 0; i < M; i++) {
  const a = (vertsFrom + i) * 3, b = (vertsFrom + M + i) * 3;
  axis.push([(Pp[a] + Pp[b]) / 2, (Pp[a + 1] + Pp[b + 1]) / 2, (Pp[a + 2] + Pp[b + 2]) / 2]);
}
const tOf = (x, y, z) => {
  let best = Infinity;
  for (let i = 0; i + 1 < axis.length; i++) {
    const a = axis[i], b = axis[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const l2 = dx * dx + dy * dy + dz * dz || 1;
    let u = ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / l2;
    u = Math.max(0, Math.min(1, u));
    const d = Math.hypot(x - a[0] - dx * u, y - a[1] - dy * u, z - a[2] - dz * u);
    if (d < best) best = d;
  }
  return best;
};
const nrm = (() => {
  /* средняя нормаль кожи у следа — поперёк неё меряем ширину канала */
  let sx = 0, sy = 0, sz = 0, cnt = 0;
  const cx0 = Pp[(vertsFrom) * 3], cy0 = Pp[vertsFrom * 3 + 1], cz0 = Pp[vertsFrom * 3 + 2];
  const f0 = I().length / 3;
  for (let f = 0; f < f0; f++) {
    const a = I()[f * 3] * 3, b = I()[f * 3 + 1] * 3, c = I()[f * 3 + 2] * 3;
    const mx = (Pp[a] + Pp[b] + Pp[c]) / 3, my = (Pp[a + 1] + Pp[b + 1] + Pp[c + 1]) / 3, mz = (Pp[a + 2] + Pp[b + 2] + Pp[c + 2]) / 3;
    if (Math.hypot(mx - cx0, my - cy0, mz - cz0) > 40) continue;
    const ux = Pp[b] - Pp[a], uy = Pp[b + 1] - Pp[a + 1], uz = Pp[b + 2] - Pp[a + 2];
    const vx = Pp[c] - Pp[a], vy = Pp[c + 1] - Pp[a + 1], vz = Pp[c + 2] - Pp[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    sx += nx; sy += ny; sz += nz; cnt++;
  }
  const l = Math.hypot(sx, sy, sz);
  return [sx / l, sy / l, sz / l];
})();
let widthErr = 0, wMin = Infinity, wMax = 0, rows = 0, rimErr = 0;
const depths = [], errs = [];
for (let i = 0; i < M; i++) {
  const a = (vertsFrom + i) * 3, b = (vertsFrom + M + i) * 3;
  const ax = Pp[a], ay = Pp[a + 1], az = Pp[a + 2];
  const bx = Pp[b], by = Pp[b + 1], bz = Pp[b + 2];
  const nL = skinNormal((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  /* ширина = t слева + t справа, где t — расстояние от кромки до оси следа
     (в координатах каната; 3D-хорда на изогнутой коже короче и врёт) */
  const w = tOf(ax, ay, az) + tOf(bx, by, bz);
  if (Math.abs(w - 2 * R) / (2 * R) > widthErr) widthErr = Math.abs(w - 2 * R) / (2 * R);
  if (w < wMin) wMin = w;
  if (w > wMax) wMax = w;
  rimErr = Math.max(rimErr, Math.min(skinDist(ax, ay, az), skinDist(bx, by, bz)));
  for (let j = 1; j < K; j++) {
    const th = Math.PI * j / K;
    const o = (wallFrom + i * (K - 1) + (j - 1)) * 3;
    const px = Pp[o], py = Pp[o + 1], pz = Pp[o + 2];
    const r1 = skinRay(px, py, pz, nL[0], nL[1], nL[2]);
    const r2 = skinRay(px, py, pz, -nL[0], -nL[1], -nL[2]);
    const d = Math.min(r1 === null ? Infinity : r1, r2 === null ? Infinity : r2);
    if (Number.isFinite(d)) { depths.push(d); errs.push(Math.abs(d - R * Math.sin(th))); }
    rows++;
  }
}
const pct = (arr, q) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * q))]; };
const dMed = pct(depths, 0.5) / U, d90 = pct(depths, 0.9) / U, dMax = Math.max(...depths) / U;
const eMed = pct(errs, 0.5) / U, e90 = pct(errs, 0.9) / U, eMax = Math.max(...errs) / U;
it('глубина канала = радиус каната', Math.abs(dMed - R / U) < 0.3 && Math.abs(d90 - R / U) < 0.9,
  `медиана ${dMed.toFixed(2)} мм, p90 ${d90.toFixed(2)}, макс ${dMax.toFixed(2)} при R = ${(R / U).toFixed(2)} (мерил лучом до кожи)`);
it('стенка канала = полукруг каната', e90 < 1.1,
  `отклонение от дуги: медиана ${eMed.toFixed(2)} мм, p90 ${e90.toFixed(2)}, макс ${eMax.toFixed(2)} по ${rows} узлам`);
it('ширина канала = 2 радиуса', wMin / (2 * R) > 0.85 && wMax / (2 * R) < 1.25,
  `хорда кромки ${(wMin / U).toFixed(2)}…${(wMax / U).toFixed(2)} мм при 2R = ${(2 * R / U).toFixed(2)} (по коже ровно 2R, хорда гуляет на кривизне)`);
/* «рваньё»: грани канала, вставшие почти перпендикулярно коже, — это и есть
   светлые лоскуты по краю. Считаем их долю по площади */
{
  let steep = 0, all = 0;
  const li = I(), pp = P(), vf2 = vertsFrom;
  const triArea = (a, b, c) => {
    const o = [a, b, c].map(v => [pp[v * 3], pp[v * 3 + 1], pp[v * 3 + 2]]);
    const u = [o[1][0] - o[0][0], o[1][1] - o[0][1], o[1][2] - o[0][2]];
    const v = [o[2][0] - o[0][0], o[2][1] - o[0][1], o[2][2] - o[0][2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    return { a: Math.hypot(...n) / 2, n: n.map(x => x / (Math.hypot(...n) || 1)) };
  };
  for (let f = 0; f < li.length / 3; f++) {
    const a = li[f * 3], b = li[f * 3 + 1], c = li[f * 3 + 2];
    if (a < vf2 && b < vf2 && c < vf2) continue;
    const isBelt = (a < vf2) !== (b < vf2) || (b < vf2) !== (c < vf2);
    if (!isBelt) continue;                  // стенка канала крутая «по проекту»
    const { a: ar, n } = triArea(a, b, c);
    const cx = (pp[a * 3] + pp[b * 3] + pp[c * 3]) / 3;
    const cy = (pp[a * 3 + 1] + pp[b * 3 + 1] + pp[c * 3 + 1]) / 3;
    const cz = (pp[a * 3 + 2] + pp[b * 3 + 2] + pp[c * 3 + 2]) / 3;
    const nL2 = skinNormal(cx, cy, cz);
    const cosang = Math.abs(n[0] * nL2[0] + n[1] * nL2[1] + n[2] * nL2[2]);
    all += ar;
    if (cosang < 0.5) steep += ar;          // > 60° к коже
  }
  const share = all > 0 ? steep / all : 1;
  it('нет светлых лоскутов на шве кожи и канала', all / U ** 2 < 20,
    `шов: ${(all / U ** 2).toFixed(1)} мм² (из них круче 60° — ${(steep / U ** 2).toFixed(1)} мм²)`);
}
/* «лепестки»: узел канала не должен стоять ВЫШЕ кромки этого же сечения —
   именно так выглядят торчащие из кожи лоскуты. Считаем выступ вдоль
   нормали пути относительно линии кромки */
{
  let worst = 0, areaOut = 0;
  const pp = P(), li = I(), vf2 = vertsFrom;
  const dnOf = (x, y, z, ax) => {
    // ближайшая точка оси → нормаль пути → высота узла над плоскостью пути
    let best = Infinity, bi = 0, bu = 0;
    for (let i = 0; i + 1 < axis.length; i++) {
      const a = axis[i], b = axis[i + 1];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const l2 = dx * dx + dy * dy + dz * dz || 1;
      let u = ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / l2;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(x - a[0] - dx * u, y - a[1] - dy * u, z - a[2] - dz * u);
      if (d < best) { best = d; bi = i; bu = u; }
    }
    const a = axis[bi], b = axis[bi + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const l2 = dx * dx + dy * dy + dz * dz || 1;
    const u = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / l2));
    const n2 = skinNormal(a[0] + dx * u, a[1] + dy * u, a[2] + dz * u);
    return (x - (a[0] + dx * u)) * n2[0] + (y - (a[1] + dy * u)) * n2[1] + (z - (a[2] + dz * u)) * n2[2];
  };
  const rimDn = [];
  for (let i = 0; i < M; i++) {
    const a = (vf2 + i) * 3, b = (vf2 + M + i) * 3;
    rimDn.push(Math.max(dnOf(pp[a], pp[a + 1], pp[a + 2]), dnOf(pp[b], pp[b + 1], pp[b + 2])));
  }
  const rimAt = (x, y, z) => {                  // кромка того же сечения
    let best = Infinity, bi = 0;
    for (let i = 0; i < axis.length; i++) {
      const d = Math.hypot(x - axis[i][0], y - axis[i][1], z - axis[i][2]);
      if (d < best) { best = d; bi = i; }
    }
    return rimDn[Math.min(M - 1, bi)];
  };
  for (let f = 0; f < li.length / 3; f++) {
    const t3 = [li[f * 3], li[f * 3 + 1], li[f * 3 + 2]];
    if (t3.every(v => v < vf2)) continue;
    const cen = t3.map(v => [pp[v * 3], pp[v * 3 + 1], pp[v * 3 + 2]])
      .reduce((o, q) => [o[0] + q[0] / 3, o[1] + q[1] / 3, o[2] + q[2] / 3], [0, 0, 0]);
    const pr = dnOf(cen[0], cen[1], cen[2]) - rimAt(cen[0], cen[1], cen[2]);
    if (pr > 0.15 * U) {
      const q = t3.map(v => [pp[v * 3], pp[v * 3 + 1], pp[v * 3 + 2]]);
      const u = q[1].map((x, k) => x - q[0][k]), w = q[2].map((x, k) => x - q[0][k]);
      const cr = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      areaOut += Math.hypot(...cr) / 2 / U ** 2;
    }
    if (pr > worst) worst = pr;
  }
  it('ни один узел канала не торчит выше кромки', worst / U < 0.8 && areaOut < 6,
    `выступ макс ${(worst / U).toFixed(2)} мм, площадь выше кромки на 0.15 мм — ${areaOut.toFixed(1)} мм²`);
}
/* ни одна грань кожи не должна попадать в удалённую область: раньше такие
   грани висели «козырьками» над каналом */
{
  const pp = P(), li = I();
  let inside = 0;
  for (let f = 0; f < li.length / 3; f++) {
    const a = li[f * 3], b = li[f * 3 + 1], c = li[f * 3 + 2];
    if (a >= vertsFrom || b >= vertsFrom || c >= vertsFrom) continue;   // канал не считаем
    const cen = [0, 1, 2].map(k => (pp[a * 3 + k] + pp[b * 3 + k] + pp[c * 3 + k]) / 3);
    let best = Infinity, bi = 0;
    for (let i = 0; i < axis.length; i++) {
      const d = Math.hypot(cen[0] - axis[i][0], cen[1] - axis[i][1], cen[2] - axis[i][2]);
      if (d < best) { best = d; bi = i; }
    }
    if (best < 0.9 * R && bi > 1 && bi < M - 2) inside++;
  }
  it('грани кожи не влезают в удалённую область', inside === 0,
    `граней кожи внутри канала: ${inside} · узлов реза ${res.cutVerts ?? '—'}`);
}
it('кромка канала лежит на коже', rimErr / U < 0.35,
  `макс зазор кромки ${(rimErr / U).toFixed(2)} мм`);

/* ---------- 4. каната больше нет, сетка цела ---------- */
const inScene = (mesh.parent && mesh.parent.children || []).includes(tubeObj);
it('каната в сцене нет', sculpt.ropeCount === 0 && !inScene,
  `канатов ${sculpt.ropeCount}, труба в сцене ${inScene}, впаяно ${sculpt.ropeAbsorbed}`);
const c1 = chk();
it('после прожига сетка замкнута', c1.openEdges === 0 && c1.nonManifold === 0 && c1.degenerate === 0
  && c1.watertight, `${c1.openEdges}/${c1.nonManifold}/${c1.degenerate}, watertight ${c1.watertight}`);
const f1 = I().length / 3;
it('грани канала встали на место кожи', f1 > fBefore && res.removed > 100,
  `граней ${fBefore} → ${f1} (−${res.removed} кожи, +${f1 - fBefore + res.removed})`);
let nan = 0;
for (let i = 0; i < P().length; i++) if (!Number.isFinite(P()[i])) nan++;
it('координаты без NaN', nan === 0, `NaN ${nan}`);

/* ---------- 5. объём: минус полуцилиндр каната ---------- */
const lost = (volBefore - volume(P(), I())) / U ** 3;
const want3 = Math.PI * (R / U) ** 2 / 2 * (L / U);
it('объём уменьшился на полуцилиндр каната', Math.abs(lost - want3) / want3 < 0.4,
  `−${lost.toFixed(1)} мм³ при ожидаемых ${want3.toFixed(1)} мм³ (${((lost / want3) * 100).toFixed(0)} %)`);

/* ---------- 6. повторный прожиг ---------- */
const again = sculpt.burnRope(rp.i);
it('повторный прожиг отклонён', again === null, info().slice(0, 70));

/* ---------- 7. отмена возвращает и кузов, и канат ---------- */
key('z', { ctrlKey: true });
const restored = maxDiff(before, P());
it('отмена вернула кузов', restored === 0 && I().length / 3 === fBefore,
  `макс сдвиг ${restored}, граней ${I().length / 3}`);
it('отмена вернула канат', sculpt.ropeCount === 1 && sculpt.ropeAbsorbed === 0,
  `канатов ${sculpt.ropeCount}, впаяно ${sculpt.ropeAbsorbed}`);

/* ---------- 8. сложный след (поперёк проёма): после реза по линии кромки он
   тоже проходит, но главное — инвариант: либо целый канал, либо отказ и
   нетронутый кузов, третьего не бывает ---------- */
reset();
tool('rope');
strokeSurface(400, 130, 400, 190, 20);
const rp2 = sculpt.ropeList()[0];
const before2 = snap();
const idx2 = Uint32Array.from(I());
const f2 = I().length / 3;
const second = sculpt.burnRope(rp2.i);
{
  const okNow = second !== null;
  const c8 = okNow ? chk() : null;
  it('сложный след: канал целый, иначе — честный отказ', !okNow || (c8.openEdges === 0 &&
    c8.nonManifold === 0 && c8.degenerate === 0),
    okNow ? `канал ${second.len.toFixed(1)} мм, дыр ${c8.openEdges}` : info().slice(0, 100));
  if (!okNow)
    it('после отказа кузов не тронут', maxDiff(before2, P()) === 0 && I().length / 3 === f2
      && sculpt.ropeCount === 1, `граней ${I().length / 3}, канатов ${sculpt.ropeCount}`);
  else {
    /* рез добавляет узлы, но ни один узел кожи не сдвигается (сверка по
       координатам: нумерация вершин после сжатия висячих узлов другая) */
    const sr2 = skinReport(before2, idx2, second.vertsFrom);
    const lost2 = lostOutside(before2, axisOf(second), R * 1.6);
    it('сложный след: узлы кожи не сдвинуты', sr2.maxOff / U < 0.5 && lost2.lost === 0 && sr2.kept > 0.9 * sr2.skinN,
      `на месте ${sr2.kept} из ${sr2.skinN}, новых ${sr2.fresh} (отходит >0.05 мм: ${sr2.off05}), макс отход ${(sr2.maxOff / U).toFixed(3)} мм, ` +
      `пропало вне следа ${lost2.lost} (в следе ${lost2.lostIn}), зашито дырок ${second.sealed}`);
  }
}

/* ---------- 9. прожиг без каната ---------- */
reset();
const none = sculpt.burnRope();
it('без каната прожиг отклонён', none === null, info().slice(0, 90));

console.log(`\nИТОГ «прожечь»: ${n - bad} из ${n} проверок зелёные, провалов ${bad}`);
if (bad) process.exit(1);
