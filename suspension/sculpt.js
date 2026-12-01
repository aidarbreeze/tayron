/* ============================================================
   Редактор кузова на сайте.

   Инструменты (все двигают только существующие вершины):
   1. ✎ Участок — кисть закрашивает область (бирюзовым), дальше:
        «≡ Сгладить» (диффузия по рёбрам), «▭ Выровнять» (область садится в
        плоскость), «✦ Обострить» (обратное сглаживанию), «⬆ Выдавить» /
        «⬇ Вдавить» (сдвиг вдоль нормалей).
   2. ✏ Рисовать — перо: валик по штриху (Shift — канавка).
   3. ◆ Фигура — вдавливает в кузов сферу / цилиндр / куб (Shift — купол).
     В пятне касания сетка сначала сгущается до размера кисти, потом штампует —
     работает и на грубой сетке (куб 20 мм), и на мелкой (кузов).
   4. ⌫ Ластик — удаляет точки (подсвечены красными точками), дырка зашивается
      треугольниками по своей кромке.
   5. 📏 Измерить — две точки на поверхности, расстояние в мм.

   ⇄ Симметрия повторяет правку зеркально по плоскости y = 0.
   ✓ Проверка — замкнутость, дыры, неманифолдные рёбра, объём, габариты.
   «Сетка» — триангуляция тонкими чёрными линиями, «Сечение» — разрез.

   История: 15 шагов, «↶ Отменить» / «↷ Вернуть» (Ctrl+Z / Ctrl+Shift+Z).
   Выгрузка: 3MF и STL прямо из браузера.

   Всё в единицах модели (1 ед. = 0.17 мм печати, U = 5.8824 ед./мм).
   ============================================================ */
import * as THREE from 'three';
import { meshTo3mf, meshToSTL, downloadBytes } from './export3mf.js';
import {
  buildTopology, freeMask, smoothDiffuse, boundaryFalloff, paintBall, setFalloff, FALLOFFS,
  expandToVertices, deleteAndFill, compactMesh, vertexNormals,
  pushBall, offsetRegion, imprintShape, flattenRegion, sharpenRegion, clampFlips, boundaryEdgeKeys,
  relaxRegion, growRegion, shrinkRegion, pinchRegion,
  euclidFalloff,
  mirrorDeltas, checkMesh
} from './meshops.js';
import { pathLen, smoothPath, resamplePath, tubeArrays, arcTubeArrays, cleanNormals, smoothWindow, pathTurn, pathKink, relaxPath, straightPath } from './ropes.js';

const MAXSTEPS = 60;    // итераций за одно нажатие при «Степень» 100 %
                        // (было 600: одно нажатие на 25 % утаскивало узел на 1.6 мм —
                        //  это уже не «сгладить», а вмятина)
const LAMBDA   = 0.5;   // доля шага диффузии
const SHAPE_NAMES = { sphere: 'сфера', cylinder: 'цилиндр', box: 'куб' };

export function initSculpt(opts) {
  const { mesh, material, camera, renderer, controls, U } = opts;
  const geom = mesh.geometry;
  let attr = geom.attributes.position;
  let count = attr.count;
  if (!geom.index) {
    const idx = new Uint32Array(count);
    for (let i = 0; i < count; i++) idx[i] = i;
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  let src = attr.array;                   // координаты вершин геометрии (как в файле)
  const origIndex = Int32Array.from(geom.index.array);  // индексы исходной сетки
  let liveIndex = origIndex.slice();                    // текущие индексы
  let topo = buildTopology(src, liveIndex);
  let vk = topo.vk, pos0 = topo.pos0, canon = topo.canon;
  let topoDirty = false;                  // топология правилась (добавлены точки)
  let wireDirty = false;                  // индексы сетки-оверлея устарели

  const posInit = Float32Array.from(pos0);   // исходные координаты — для «Сбросить»
  let pos = Float32Array.from(pos0);
  let reg = new Uint8Array(vk);
  let dead = new Uint8Array(vk);          // узлы, убранные ластиком
  let pending = new Uint8Array(vk);       // узлы текущего штриха (для красных точек)
  let front = new Uint8Array(vk);         // «лицевые» узлы (видны с камеры)
  let added = new Uint8Array(vk);         // узлы, добавленные инструментом «Точка»
  let delTotal = 0;
  let free = new Uint8Array(vk);
  let regionN = 0;
  let nrm = null;                         // нормали узлов, считаются по требованию

  /* ---------- подсветка области ---------- */
  const origSrc = Float32Array.from(src);   // исходная геометрия — для «Сбросить»
  const origCount = count;
  let col = new Float32Array(count * 3).fill(1);
  geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
  material.vertexColors = true;
  material.needsUpdate = true;
  let CANON_COL = new Float32Array(vk * 3).fill(1);
  function repaintColors() {
    for (let i = 0; i < count; i++) {
      const c = canon[i] * 3, o = i * 3;
      col[o] = CANON_COL[c]; col[o + 1] = CANON_COL[c + 1]; col[o + 2] = CANON_COL[c + 2];
    }
    geom.attributes.color.needsUpdate = true;
  }
  function paintMarks() {
    /* Выделение принадлежит инструменту «Участок»: пока активен другой
       инструмент, бирюзовая подсветка спрятана, но сами закрашенные узлы
       остаются — клавиша 1 вернёт их на экран вместе с выделением. */
    const showReg = !tool || tool === 'select';
    for (let v = 0; v < vk; v++) {
      const k = v * 3;
      if (reg[v] && showReg) { CANON_COL[k] = 0.34; CANON_COL[k + 1] = 1.0; CANON_COL[k + 2] = 0.80; }
      else        { CANON_COL[k] = 1;    CANON_COL[k + 1] = 1;    CANON_COL[k + 2] = 1;    }
    }
    repaintColors();
  }

  /* ---------- красные точки удаляемых вершин ---------- */
  const dotGeo = new THREE.BufferGeometry();
  let dotPos = new Float32Array(vk * 3);
  dotGeo.setAttribute('position', new THREE.BufferAttribute(dotPos, 3));
  dotGeo.setDrawRange(0, 0);
  const dots = new THREE.Points(dotGeo, new THREE.PointsMaterial({
    color: 0xff3b30, size: 5, sizeAttenuation: false,
    depthTest: false, transparent: true, opacity: 0.95
  }));
  dots.renderOrder = 10;
  dots.frustumCulled = false;
  mesh.add(dots);
  function updateDots() {
    let n = 0;
    for (let v = 0; v < vk; v++) {
      if (!pending[v]) continue;
      const o = v * 3;
      dotPos[n * 3] = pos[o]; dotPos[n * 3 + 1] = pos[o + 1]; dotPos[n * 3 + 2] = pos[o + 2];
      n++;
    }
    dotGeo.attributes.position.needsUpdate = true;
    dotGeo.setDrawRange(0, n);
    dotGeo.computeBoundingSphere();
  }
  function clearDots() {
    pending.fill(0);
    dotGeo.setDrawRange(0, 0);
    dotGeo.attributes.position.needsUpdate = true;
  }

  /* ---------- зелёные точки: вершины, добавленные на поверхность ---------- */
  const addGeo = new THREE.BufferGeometry();
  let addPos = new Float32Array(vk * 3);
  addGeo.setAttribute('position', new THREE.BufferAttribute(addPos, 3));
  addGeo.setDrawRange(0, 0);
  const addDots = new THREE.Points(addGeo, new THREE.PointsMaterial({
    color: 0x38e1c4, size: 6, sizeAttenuation: false,
    depthTest: false, transparent: true, opacity: 0.95
  }));
  addDots.renderOrder = 11;
  addDots.frustumCulled = false;
  mesh.add(addDots);
  function updateAddedDots() {
    let n = 0;
    for (let v = 0; v < vk; v++) {
      if (!added[v]) continue;
      const o = v * 3;
      addPos[n * 3] = pos[o]; addPos[n * 3 + 1] = pos[o + 1]; addPos[n * 3 + 2] = pos[o + 2];
      n++;
    }
    addGeo.attributes.position.needsUpdate = true;
    addGeo.setDrawRange(0, n);
    addGeo.computeBoundingSphere();
  }

  /* ---------- служебное: рост массивов при добавлении точек ---------- */
  function resizeNodeArrays(n) {
    /* массивы по узлам растут до n, координатные — до n * 3 */
    const grow = (a, m = n) => {
      const b = new a.constructor(m);
      b.set(a.subarray(0, Math.min(a.length, m)));
      return b;
    };
    reg = grow(reg); dead = grow(dead); pending = grow(pending);
    front = grow(front); added = grow(added); free = grow(free);
    pos = grow(pos, n * 3); pos0 = grow(pos0, n * 3);
    CANON_COL = grow(CANON_COL, n * 3);
    dotPos = grow(dotPos, n * 3);
    dotGeo.setAttribute('position', new THREE.BufferAttribute(dotPos, 3));
    addPos = grow(addPos, n * 3);
    addGeo.setAttribute('position', new THREE.BufferAttribute(addPos, 3));
  }
  function ensureTopo() {
    if (!topoDirty) return;
    const keep0 = pos0.slice();               // исходные координаты не должны теряться
    topo = buildTopology(src, liveIndex);
    if (topo.vk > reg.length) resizeNodeArrays(topo.vk);
    vk = topo.vk; canon = topo.canon;
    pos0 = new Float32Array(vk * 3);
    pos0.set(keep0.subarray(0, Math.min(keep0.length, pos0.length)));
    topo.pos0 = pos0; topo.count = count;
    free = freeMask(topo, reg);
    topoDirty = false;
  }

  /* ---------- добавление точки на поверхность ----------
     Точка ставится ровно на существующую грань (барицентрика по её вершинам) и
     делит её на три — новой поверхности не появляется, точка всегда лежит на
     кузове. Слишком близко к вершине не ставим: получились бы вырожденные
     треугольники. */
  function insertPointAt(faceIdx, p, doFlips = true) {
    if (!(faceIdx >= 0) || faceIdx * 3 + 2 >= liveIndex.length) return { ok: false, why: 'грань не найдена' };
    const b0 = faceIdx * 3;
    const i0 = liveIndex[b0], i1 = liveIndex[b0 + 1], i2 = liveIndex[b0 + 2];
    const ax = src[i0 * 3], ay = src[i0 * 3 + 1], az = src[i0 * 3 + 2];
    const bx = src[i1 * 3], by = src[i1 * 3 + 1], bz = src[i1 * 3 + 2];
    const cx = src[i2 * 3], cy = src[i2 * 3 + 1], cz = src[i2 * 3 + 2];
    const v0x = bx - ax, v0y = by - ay, v0z = bz - az;
    const v1x = cx - ax, v1y = cy - ay, v1z = cz - az;
    const v2x = p[0] - ax, v2y = p[1] - ay, v2z = p[2] - az;
    const d00 = v0x * v0x + v0y * v0y + v0z * v0z;
    const d01 = v0x * v1x + v0y * v1y + v0z * v1z;
    const d11 = v1x * v1x + v1y * v1y + v1z * v1z;
    const d20 = v2x * v0x + v2y * v0y + v2z * v0z;
    const d21 = v2x * v1x + v2y * v1y + v2z * v1z;
    const den = d00 * d11 - d01 * d01;
    if (Math.abs(den) < 1e-12) return { ok: false, why: 'вырожденная грань' };
    const v = (d11 * d20 - d01 * d21) / den;
    const w = (d00 * d21 - d01 * d20) / den;
    const u = 1 - v - w;
    const e = 0.15;                       // не ближе 15 % к вершинам грани
    if (u < e || v < e || w < e) {
      /* Клик у кромки: делить грань на три нельзя (иголка), но и отказывать
         нельзя — в настоящих редакторах точка встаёт всегда. Расщепляем
         ближайшее ребро: с каждой стороны кромки получаются два ровных
         треугольника, шов остаётся склеенным. */
      const pair = u <= v && u <= w ? [i1, i2] : (v <= w ? [i2, i0] : [i0, i1]);
      return splitEdgeAt(pair[0], pair[1], p, doFlips);
    }
    const px = ax * u + bx * v + cx * w;   // точка ровно на грани
    const py = ay * u + by * v + cy * w;
    const pz = az * u + bz * v + cz * w;

    const nv = count;                      // индекс новой вершины файла
    const newSrc = new Float32Array((count + 1) * 3);
    newSrc.set(src); newSrc[nv * 3] = px; newSrc[nv * 3 + 1] = py; newSrc[nv * 3 + 2] = pz;
    count += 1;
    applySrc(newSrc);
    const newCol = new Float32Array(count * 3).fill(1);
    newCol.set(col); col = newCol;
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));

    const ni = new Int32Array(liveIndex.length + 6);
    ni.set(liveIndex.subarray(0, b0), 0);
    ni[b0] = i0; ni[b0 + 1] = i1; ni[b0 + 2] = nv;
    ni[b0 + 3] = i1; ni[b0 + 4] = i2; ni[b0 + 5] = nv;
    ni[b0 + 6] = i2; ni[b0 + 7] = i0; ni[b0 + 8] = nv;
    ni.set(liveIndex.subarray(b0 + 3), b0 + 9);
    /* притягиваем ближайшие узлы к новой точке (перевороты по Делоне) */
    if (doFlips) attachNeighbours(nv, 8, ni);
    setIndex(ni);

    resizeNodeArrays(vk + 1);
    const node = vk;
    const nc = new Int32Array(count); nc.set(canon); nc[count - 1] = node;
    canon = nc;
    const nr = new Int32Array(vk + 1); nr.set(topo.rep); nr[node] = nv;
    vk += 1;
    topo.canon = canon; topo.rep = nr; topo.vk = vk; topo.count = count; topo.pos0 = pos0;
    pos[node * 3] = px; pos[node * 3 + 1] = py; pos[node * 3 + 2] = pz;
    pos0[node * 3] = px; pos0[node * 3 + 1] = py; pos0[node * 3 + 2] = pz;
    added[node] = 1;
    topoDirty = true; nrm = null;
    return { ok: true, node };
  }

  /** Расщепить ребро (a,b) в точке p — путь «Точки» у кромки грани.
      Обе грани, которым принадлежит ребро, делятся пополам, поэтому шов не
      расходится (никаких T-стыков) и вода не течёт. */
  function splitEdgeAt(a, b, p, doFlips = true) {
    const P = src;
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const bx = P[b * 3], by = P[b * 3 + 1], bz = P[b * 3 + 2];
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const L2 = ex * ex + ey * ey + ez * ez;
    if (L2 < 1e-12) return { ok: false, why: 'нулевое ребро' };
    let t = ((p[0] - ax) * ex + (p[1] - ay) * ey + (p[2] - az) * ez) / L2;
    t = Math.min(0.80, Math.max(0.20, t));      // не прилипаем к вершине и не режем крайность
    const px = ax + ex * t, py = ay + ey * t, pz = az + ez * t;

    const li = liveIndex, m = li.length / 3, hit = new Map();
    for (let f = 0; f < m; f++) {
      const i0 = li[f * 3], i1 = li[f * 3 + 1], i2 = li[f * 3 + 2];
      for (let k = 0; k < 3; k++) {
        const x = k === 0 ? i0 : k === 1 ? i1 : i2;
        const y = k === 0 ? i1 : k === 1 ? i2 : i0;
        const z = k === 0 ? i2 : k === 1 ? i0 : i1;
        if ((x === a && y === b) || (x === b && y === a)) hit.set(f, [x, y, z]);
      }
    }
    if (!hit.size) return { ok: false, why: 'ребро не найдено' };

    const nv = count;
    const newSrc = new Float32Array((count + 1) * 3);
    newSrc.set(src);
    newSrc[nv * 3] = px; newSrc[nv * 3 + 1] = py; newSrc[nv * 3 + 2] = pz;
    count += 1;
    applySrc(newSrc);
    const newCol = new Float32Array(count * 3).fill(1);
    newCol.set(col); col = newCol;
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));

    const ni = new Int32Array((m + hit.size) * 3);
    let o = 0;
    for (let f = 0; f < m; f++) {
      const h = hit.get(f);
      if (!h) {
        ni[o++] = li[f * 3]; ni[o++] = li[f * 3 + 1]; ni[o++] = li[f * 3 + 2];
        continue;
      }
      const [x, y, z] = h;                       // x→y — направленное ребро
      ni[o++] = x; ni[o++] = nv; ni[o++] = z;    // (x, nv, z)
      ni[o++] = nv; ni[o++] = y; ni[o++] = z;    // (nv, y, z)
    }
    setIndex(ni.subarray(0, o));
    if (doFlips) attachNeighbours(nv, 8, liveIndex);

    resizeNodeArrays(vk + 1);
    const node = vk;
    const nc = new Int32Array(count); nc.set(canon); nc[count - 1] = node;
    canon = nc;
    const nr = new Int32Array(vk + 1); nr.set(topo.rep); nr[node] = nv;
    vk += 1;
    topo.canon = canon; topo.rep = nr; topo.vk = vk; topo.count = count; topo.pos0 = pos0;
    pos[node * 3] = px; pos[node * 3 + 1] = py; pos[node * 3 + 2] = pz;
    pos0[node * 3] = px; pos0[node * 3 + 1] = py; pos0[node * 3 + 2] = pz;
    added[node] = 1;
    topoDirty = true; nrm = null;
    return { ok: true, node, split: true };
  }

  /* ---------- привязка соседей: локальные перевороты рёбер ----------
     После расщепления грани на три точка соединяется только с вершинами этой
     грани; если кликнули близко к вершине или ребру, два треугольника выходят
     «иголками» — на экране это выглядит, будто плоскость поехала. Поэтому
     сразу после вставки переворачиваем рёбра по критерию Делоне: новая точка
     «притягивает» к себе ближайшие узлы, иголки исчезают. Работаем только в
     окрестности (два кольца вокруг новой точки), чтобы не сканировать всю
     сетку на каждый переворот. */
  const crossN = (px, py, pz, qx, qy, qz) => [py * qz - pz * qy, pz * qx - px * qz, px * qy - py * qx];
  function triNormal(i0, i1, i2, P) {
    const a = i0 * 3, b = i1 * 3, c = i2 * 3;
    return crossN(P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2],
                  P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]);
  }
  function inCircle(a, b, c, d, P) {
    /* d внутри описанной окружности abc — считаем в плоскости abc */
    const e1 = [P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]];
    const e2 = [P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]];
    let n = crossN(e1[0], e1[1], e1[2], e2[0], e2[1], e2[2]);
    const ln = Math.hypot(n[0], n[1], n[2]);
    if (!ln) return false;
    n = [n[0] / ln, n[1] / ln, n[2] / ln];
    let u = e1.slice();
    const lu = Math.hypot(u[0], u[1], u[2]) || 1;
    u = [u[0] / lu, u[1] / lu, u[2] / lu];
    const v = crossN(n[0], n[1], n[2], u[0], u[1], u[2]);
    const p2 = (i) => {
      const dx = P[i * 3] - P[a * 3], dy = P[i * 3 + 1] - P[a * 3 + 1], dz = P[i * 3 + 2] - P[a * 3 + 2];
      return [dx * u[0] + dy * u[1] + dz * u[2], dx * v[0] + dy * v[1] + dz * v[2]];
    };
    const A = [0, 0], B = p2(b), C = p2(c), D = p2(d);
    const adx = A[0] - D[0], ady = A[1] - D[1];
    const bdx = B[0] - D[0], bdy = B[1] - D[1];
    const cdx = C[0] - D[0], cdy = C[1] - D[1];
    const ab = adx * bdy - bdx * ady;
    const bc = bdx * cdy - cdx * bdy;
    const ca = cdx * ady - adx * cdy;
    const al = adx * adx + ady * ady, bl = bdx * bdx + bdy * bdy, cl = cdx * cdx + cdy * cdy;
    const det = al * bc + bl * ca + cl * ab;
    const area = (B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1]);
    return (area > 0 ? det > 0 : det < 0);
  }
  /** рёбра вокруг новой вершины: переворот, если он улучшает треугольники */
  function attachNeighbours(nvFile, maxFlips = 8, idx = liveIndex) {
    const key = (a, b) => (a < b ? a * 1e6 + b : b * 1e6 + a);
    /* 1) кольцо вокруг новой точки (один проход по сетке) */
    const ring = new Set([nvFile]);
    for (let i = 0; i < idx.length; i += 3) {
      if (idx[i] === nvFile || idx[i + 1] === nvFile || idx[i + 2] === nvFile) {
        ring.add(idx[i]); ring.add(idx[i + 1]); ring.add(idx[i + 2]);
      }
    }
    /* 2) грани, задевающие это кольцо, и карта их рёбер (второй проход) */
    const faces = [];
    for (let i = 0; i < idx.length; i += 3) {
      if (ring.has(idx[i]) || ring.has(idx[i + 1]) || ring.has(idx[i + 2])) faces.push(i);
    }
    const emap = new Map();
    const addEdges = (f, sign) => {
      for (let k = 0; k < 3; k++) {
        const a = idx[f + k], b = idx[f + (k + 1) % 3];
        const kk = key(a, b);
        if (sign > 0) { const e = emap.get(kk); if (e) e.push(f); else emap.set(kk, [f]); }
        else { const e = emap.get(kk); if (e) { const j = e.indexOf(f); if (j >= 0) e.splice(j, 1); if (!e.length) emap.delete(kk); } }
      }
    };
    for (const f of faces) addEdges(f, 1);
    const setTri = (f, a, b, c) => {
      addEdges(f, -1);
      idx[f] = a; idx[f + 1] = b; idx[f + 2] = c;
      addEdges(f, 1);
    };

    let flips = 0;
    for (let round = 0; round < maxFlips * 3 && flips < maxFlips; round++) {
      let done = false;
      const mine = [];
      for (const f of faces) {
        if (idx[f] === nvFile || idx[f + 1] === nvFile || idx[f + 2] === nvFile) mine.push(f);
      }
      for (const f of mine) {
        const k = idx[f] === nvFile ? 0 : (idx[f + 1] === nvFile ? 1 : 2);
        const a = idx[f + (k + 1) % 3], b = idx[f + (k + 2) % 3];
        const near = emap.get(key(a, b)) || [];
        const other = near.find((g) => g !== f);
        if (other === undefined) continue;
        const x = idx[other], y = idx[other + 1], z = idx[other + 2];
        const c = x !== a && x !== b ? x : (y !== a && y !== b ? y : z);
        if (c === a || c === b || c === nvFile) continue;
        if (!inCircle(a, b, c, nvFile, src)) continue;
        const nb = triNormal(x, y, z, src);
        /* вторая грань должна лежать в той же плоскости (переворот через ребро
           куба/подоконник проваливал бы треугольник внутрь детали) */
        const n0 = triNormal(nvFile, a, b, src);
        const l0 = Math.hypot(...n0), lb = Math.hypot(...nb);
        if (l0 < 1e-12 || lb < 1e-12) continue;
        if ((n0[0] * nb[0] + n0[1] * nb[1] + n0[2] * nb[2]) / (l0 * lb) < 0.85) continue;
        const n1 = triNormal(nvFile, a, c, src), n2 = triNormal(nvFile, c, b, src);
        const l1 = Math.hypot(...n1), l2 = Math.hypot(...n2);
        if (l1 < 1e-12 || l2 < 1e-12) continue;             // вырожденные — не трогаем
        if (n1[0] * nb[0] + n1[1] * nb[1] + n1[2] * nb[2] <= 0) continue;
        if (n2[0] * nb[0] + n2[1] * nb[1] + n2[2] * nb[2] <= 0) continue;
        setTri(f, nvFile, a, c);
        setTri(other, nvFile, c, b);
        flips++; done = true;
        break;
      }
      if (!done) break;
    }
    return flips;
  }

  /* ---------- «лицевые» узлы: только та поверхность, что видна с камеры ---------- */
  /** клик/протяжка инструментом «Точка»: ставит узлы на существующую грань */
  function addPointsAt(clientX, clientY) {
    const h = hitFace(clientX, clientY);
    if (!h) return;
    /* Повторный клик в то же место не должен плодить узел поверх узла: получилась
       бы нулевая грань (в Blender «Insert vertex» так же упирается в вершину).
       Допуск — 20 % наименьшего ребра грани под курсором, но не мельче 0.2 % U. */
    const b3 = h.faceIndex * 3;
    if (b3 >= 0 && b3 + 2 < liveIndex.length) {
      const i0 = liveIndex[b3], i1 = liveIndex[b3 + 1], i2 = liveIndex[b3 + 2];
      const e = (a, b) => Math.hypot(src[a * 3] - src[b * 3], src[a * 3 + 1] - src[b * 3 + 1], src[a * 3 + 2] - src[b * 3 + 2]);
      const minEdge = Math.min(e(i0, i1), e(i1, i2), e(i2, i0));
      /* Допуск «уже стоит» — 8 % ребра (на кузове это 0.08 мм): он ловит
         повторный клик в ту же точку, но не запрещает ставить точку внутри
         мелкой грани — с 20 % половина кузова была в «мёртвых зонах». */
      const tol = Math.max(0.08 * minEdge, 0.02 * U);
      const v = nearestNode(h.p);
      if (v >= 0) {
        const d = Math.hypot(pos[v * 3] - h.p[0], pos[v * 3 + 1] - h.p[1], pos[v * 3 + 2] - h.p[2]);
        if (d < tol) {
          ptMsg = `точка здесь уже стоит (${(d / U).toFixed(2)} мм до вершины) — сдвиньте курсор`;
          if (info) info.textContent = ptMsg;
          return;
        }
      }
    }
    if (!ptSnap) ptSnap = snapshot();
    const res = insertPointAt(h.faceIndex, h.p);
    if (!res.ok) {
      ptMsg = `точка не поставлена: ${res.why}`;
      if (info) info.textContent = ptMsg;
      return;
    }
    ptMsg = null;
    paintMarks();               // у новой вершины цвет по умолчанию — вернуть подсветку области
    lastPt = h.p;
    addedTotal += 1;
    /* топологию пересобираем один раз — по отпусканию кнопки (см. stop) */
    nrm = null;
    flush();
    updateAddedDots();
    if (info) {
      info.textContent = `точек добавлено ${addedTotal} · узлов в сетке ${vk}, граней ${liveIndex.length / 3}`;
    }
  }

  function computeFront(center) {
    front.fill(0);
    if (!camera || !camera.position) { front.fill(1); return; }
    const cp = mesh.worldToLocal(camera.position.clone());
    /* узел «лицевой», если его нормаль смотрит на камеру; для склеенной
       (canon) сетки это точнее, чем «принадлежит лицевой грани».
       Нормали берём из общего кэша: без этого на кузове они считались дважды
       за нажатие (computeFront + перо) — лишние ~100 мс. */
    const vn = getNormals();
    /* Нормаль под курсором: кисть правит ту поверхность, куда попал луч, и не
       должна проходить сквозь тонкую стенку на её обратную сторону. */
    let hx = 0, hy = 0, hz = 0;
    if (center) {
      const hv = nearestNode(center);
      if (hv >= 0) {
        const hl = Math.hypot(vn[hv * 3], vn[hv * 3 + 1], vn[hv * 3 + 2]) || 1;
        hx = vn[hv * 3] / hl; hy = vn[hv * 3 + 1] / hl; hz = vn[hv * 3 + 2] / hl;
      }
    }
    const hasHit = hx || hy || hz;
    for (let v = 0; v < vk; v++) {
      const dx = pos[v * 3] - cp.x, dy = pos[v * 3 + 1] - cp.y, dz = pos[v * 3 + 2] - cp.z;
      const nl = Math.hypot(vn[v * 3], vn[v * 3 + 1], vn[v * 3 + 2]);
      if (!nl) { front[v] = 0; continue; }
      const nx = vn[v * 3] / nl, ny = vn[v * 3 + 1] / nl, nz = vn[v * 3 + 2] / nl;
      const dl = Math.hypot(dx, dy, dz) || 1;
      /* наклон к камере: нормаль против направления на камеру */
      const back = nx * (dx / dl) + ny * (dy / dl) + nz * (dz / dl);
      /* back = dot(нормаль, узел − камера): у поверхности, развёрнутой к камере,
         он отрицательный, у обратной стороны — около +1. Берём не «строго на
         камеру» (капот при взгляде почти по касательной даёт ≈ 0 и выпадал из
         маски), а «нормаль не отвёрнута от камеры больше 69°»: этого хватает,
         чтобы отсечь обратную сторону кузова и обратную стенку тонкой детали. */
      /* «та же сторона»: отсекаем только узлы, чья нормаль смотрит почти
         навстречу нормали под курсором (обратная сторона тонкой стенки).
         -0.6, а не 0: на грубой сетке (куб) нормали соседних граней расходятся
         на 70°, и более строгий порог отрезал бы лицевые узлы. */
      const same = !hasHit || (nx * hx + ny * hy + nz * hz) > -0.6;
      front[v] = (back < 0.35 && same) ? 1 : 0;
    }
  }
  /** Маска узлов, которые нельзя трогать в этом штрихе. */
  let block = null;      // 1 — узел трогать нельзя (этим пользуются закраска и ластик)
  let allow = null;      // 1 — можно (этим пользуются pushBall/imprintShape: у них «only»)
  function makeBlock() {
    const m = new Uint8Array(vk);
    allow = new Uint8Array(vk);
    for (let v = 0; v < vk; v++) {
      const bad = dead[v] || (frontOnly && !front[v]) ? 1 : 0;
      m[v] = bad;
      allow[v] = bad ? 0 : 1;
    }
    block = m;
    return m;
  }

  /** Область, очищенная от нелицевых узлов. Считается один раз на закраску:
      иначе после «Выдавить» нормали на бугре наклоняются и следующее действие
      трогает уже меньше вершин, чем первое. */
  let regionFront = null;
  function frontMaskedRegion() {
    if (!frontOnly) return reg;
    if (regionFront && regionFront.length === vk) return regionFront;
    let cx = 0, cy = 0, cz = 0, n = 0;
    for (let v = 0; v < vk; v++) {
      if (!reg[v]) continue;
      cx += pos[v * 3]; cy += pos[v * 3 + 1]; cz += pos[v * 3 + 2]; n++;
    }
    if (!n) return reg;
    computeFront([cx / n, cy / n, cz / n]);
    const m = new Uint8Array(vk);
    let k = 0;
    for (let v = 0; v < vk; v++) if (reg[v] && front[v]) { m[v] = 1; k++; }
    if (!k) return reg;
    if (k === n) { regionFront = reg; return reg; }   // маска совпала с областью
    regionFront = m;
    return m;
  }

  /* ---------- сетка тонкими чёрными линиями ---------- */
  let wire = null, wireOn = false;
  const wireGeo = new THREE.BufferGeometry();
  wireGeo.setAttribute('position', attr);      // общий атрибут с геометрией
  function rebuildWire() {
    if (!wireOn) return;
    const seen = new Set();
    const lines = [];
    const ix = liveIndex;
    const push = (a, b) => {
      const k = Math.min(a, b) * 1e6 + Math.max(a, b);
      if (seen.has(k)) return;
      seen.add(k); lines.push(a, b);
    };
    for (let i = 0; i < ix.length; i += 3) {
      push(ix[i], ix[i + 1]); push(ix[i + 1], ix[i + 2]); push(ix[i + 2], ix[i]);
    }
    wireGeo.setIndex(new THREE.BufferAttribute(new Uint32Array(lines), 1));
    wireGeo.attributes.position.needsUpdate = true;
    wireGeo.computeBoundingSphere();
  }
  function ensureWire() {
    if (!wire) {
      wire = new THREE.LineSegments(wireGeo, new THREE.LineBasicMaterial({
        color: 0x000000, transparent: true, opacity: 0.42
      }));
      wire.frustumCulled = false;
      mesh.add(wire);
    }
    wire.visible = wireOn;
    if (wireOn) rebuildWire();
  }

  /* ---------- измерение: линия между двумя точками ---------- */
  const measGeo = new THREE.BufferGeometry();
  measGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
  const measLine = new THREE.Line(measGeo, new THREE.LineBasicMaterial({
    color: 0x38e1c4, depthTest: false, transparent: true
  }));
  measLine.renderOrder = 11;
  measLine.frustumCulled = false;
  measLine.visible = false;
  mesh.add(measLine);
  let measPts = [];

  /* ---------- сечение ---------- */
  const secPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  let secOn = false, secBox = null;
  function applySection(v = 0) {
    if (!secOn) {
      material.clippingPlanes = null; material.needsUpdate = true;
      if (wire) { wire.material.clippingPlanes = null; wire.material.needsUpdate = true; }
      return;
    }
    if (!secBox) {
      geom.computeBoundingBox();
      if (!geom.boundingBox) return;                 // нет габаритов — резать нечем
      const bb = geom.boundingBox.clone();
      mesh.updateWorldMatrix(true, false);
      bb.applyMatrix4(mesh.matrixWorld);
      secBox = bb;
    }
    renderer.localClippingEnabled = true;
    const zMin = secBox.min.z, zMax = secBox.max.z;
    const c = zMin + (zMax - zMin) * v;
    secPlane.constant = -c;
    material.clippingPlanes = [secPlane];
    material.needsUpdate = true;
    if (wire) { wire.material.clippingPlanes = [secPlane]; wire.material.needsUpdate = true; }
  }

  /* ---------- координаты → геометрия ---------- */
  function flush(withNormals = true) {
    hitCache = null;                       // геометрия изменилась — луч заново
    expandToVertices(topo, pos, src);
    attr.needsUpdate = true;
    /* Вершин стало больше (точка, зеркальная копия) — цвет и нормали обязаны
       быть того же размера, иначе атрибуты разъезжаются и поверхность чёрная:
       flatShading/vertexColors читают их по числу вершин. computeVertexNormals
       переиспользует СТАРЫЙ буфер нормалей, поэтому его надо удалить. */
    /* Цвет тоже обязан совпадать с числом вершин: короткий буфер атрибута
       читается вне длины — новые узлы (борозда, вставка точки) становились
       чёрными. Сверяем не длину массива, а сам атрибут геометрии. */
    const cAttr = geom.attributes.color;
    if (!cAttr || cAttr.count !== attr.count || col.length !== attr.count * 3) {
      if (col.length !== attr.count * 3) {
        const next = new Float32Array(attr.count * 3).fill(1);
        next.set(col.subarray(0, Math.min(col.length, next.length)));
        col = next;
      }
      if (CANON_COL.length < vk * 3) {
        const nc = new Float32Array(vk * 3).fill(1);
        nc.set(CANON_COL.subarray(0, Math.min(CANON_COL.length, nc.length)));
        CANON_COL = nc;
      }
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
      paintMarks();                 // залить цвета по текущему выделению
    }
    if (wireOn) {
      wireGeo.attributes.position.needsUpdate = true;
      if (wireDirty) { wireDirty = false; rebuildWire(); }
    }
    if (withNormals) {
      const nAttr = geom.attributes.normal;
      if (nAttr && nAttr.count !== attr.count) geom.deleteAttribute('normal');
      geom.computeVertexNormals();
      geom.computeBoundingSphere();
      geom.computeBoundingBox();
      if (wireOn) wireGeo.computeBoundingSphere();
    }
  }

  /** Заменить координатный массив целиком и перепривязать ВСЕ атрибуты.
      Иначе у сетки-оверлея остаётся старый буфер — после вставки точки на
      экране получается мусор из линий к несуществующим вершинам. */
  function applySrc(next) {
    src = next;
    attr = new THREE.BufferAttribute(src, 3);
    geom.setAttribute('position', attr);
    wireGeo.setAttribute('position', attr);     // тот же атрибут
    wireDirty = true;                           // сетку пересоберём один раз — в flush()
  }

  /* ---------- история ---------- */
  const hist = [], redo = [];
  function snapshot() {
    return {
      pos: Float32Array.from(pos), reg: reg.slice(), dead: dead.slice(),
      added: added.slice(), n: regionN, del: delTotal, index: liveIndex,
      // массивы топологии заменяются целиком (никогда не правятся на месте),
      // поэтому ссылок достаточно — копия не нужна
      T: { src, index: liveIndex, count, vk },
      ropeOff: ropes.map(r => r.off),     // канат лежит/утоплен — тоже часть правки
      absorbed: ropes.map(r => !!r.absorbed)   // впаянные в кузов канаты (их нет в сцене)
    };
  }
  let dirty = false;                 // в правке есть несохранённое — предупредим при закрытии
  function pushHist(snap) {
    dirty = true;
    hist.push(snap || snapshot());
    if (hist.length > 15) hist.shift();
    redo.length = 0;
    if (typeof syncHistButtons === 'function') syncHistButtons();
    if (typeof syncDirtyMark === 'function') syncDirtyMark();
  }
  function setIndex(ix) {
    liveIndex = ix;
    geom.setIndex(new THREE.BufferAttribute(new Uint32Array(ix), 1));
    wireDirty = true;                       // пересоберём один раз, в flush()
  }
  function restore(s) {
    const T = s.T;
    if (T && (T.src !== src || T.count !== count || T.index !== liveIndex)) {
      /* точка вставки добавляла вершину — возвращаем и геометрию, и топологию */
      count = T.count;
      applySrc(Float32Array.from(T.src));
      col = new Float32Array(count * 3).fill(1);
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
      setIndex(Uint32Array.from(T.index));
      topo = buildTopology(src, liveIndex);
      canon = topo.canon;
      vk = topo.vk;
      /* буфер после «Упростить» короче — массивы узлов надо отрастить заново,
         иначе восстановление снимка читает за концом и в геометрию едет NaN */
      if (vk > reg.length || pos.length < vk * 3) resizeNodeArrays(vk);
      topo.vk = vk; topo.count = count; topo.pos0 = pos0;
      topoDirty = false;
    } else if (s.index !== liveIndex) {
      setIndex(s.index);
    }
    const fit = (dst, srcArr) => { dst.set(srcArr.subarray(0, Math.min(srcArr.length, dst.length))); dst.fill(0, Math.min(srcArr.length, dst.length)); };
    fit(pos, s.pos); fit(reg, s.reg); fit(dead, s.dead); fit(added, s.added);
    regionN = s.n; delTotal = s.del; regionFront = null;
    nrm = null;
    paintMarks(); free = freeMask(topo, reg);
    updateAddedDots();
    if (s.absorbed && s.absorbed.length === ropes.length) {
      ropes.forEach((rp, i) => { if (!!rp.absorbed !== !!s.absorbed[i]) setAbsorbed(rp, s.absorbed[i]); });
      ropeSel = pickRope();
      tintRopes();
    }
    if (s.ropeOff && s.ropeOff.length === ropes.length) {
      ropes.forEach((rp, i) => {
        if (Math.abs(rp.off - s.ropeOff[i]) > 1e-9) { rp.off = s.ropeOff[i]; rebuildRope(rp); syncRopeRow(); }
      });
    }
    flush(); syncInfo();
  }
  const getNormals = () => (nrm || (nrm = vertexNormals(topo, liveIndex, pos)));

  /* ---------- кисть ---------- */
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let brushMM = 0.5;        // радиус кисти в мм печати (0.1 … 20)
  let depthMM = 0.5;        // глубина лепки в мм печати
  let amount = 25;          // «степень» в процентах: сколько итераций за нажатие
  let painting = false;
  let invert = false;
  let strokeSnap = null;
  let strokeDel = 0;
  let tool = null;          // 'select' | 'erase' | 'pen' | 'shape' | 'measure'
  let shapeKind = 'sphere';
  let rectStart = null;     // рамка: экранные координаты начала протяжки
  let rectLast = null;
  let rectSel = null;       // последняя рамка: {x0,y0,x1,y1} в пикселях
  let regFromRect = false;  // выделение поставлено рамкой (а не кистью)
  let sym = false;          // симметрия по y = 0
  let frontOnly = true;     // трогать только видимую (лицевую) поверхность
  let penTicks = 0;
  let lastPt = null;        // последняя добавленная точка (для протяжки)
  let addedTotal = 0;       // сколько точек добавлено за сеанс
  let ptSnap = null;        // снимок до первой вставки точки за штрих
  let ptMsg = null;         // сообщение инструмента «Точка» (переживает отпускание кнопки)
  let boxSel = null;        // куб-рамка: {x0,x1,y0,y1,z0,z1} в координатах кузова
  let boxTo = 1;            // куда пойдёт зеркальная копия: +1 левая (y>0), −1 правая
  let boxDrag = null;       // текущее перетаскивание куба

  const brushR = () => brushMM * U;
  const depthD = () => depthMM * U;

  /* Луч по 100 000 граней кузова — 20–40 мс. За одно событие мыши его спрашивают
     трижды (кольцо кисти + точка попадания + грань), поэтому результат
     запоминаем по координатам курсора: 90 мс на движение → 45. */
  let hitCache = null;
  function rayHit(clientX, clientY) {
    if (hitCache && hitCache.x === clientX && hitCache.y === clientY) return hitCache.h;
    ndc.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hits = ray.intersectObject(mesh, false);
    let h = null;
    if (hits.length) {
      const p = mesh.worldToLocal(hits[0].point.clone());
      h = { p: [p.x, p.y, p.z], faceIndex: hits[0].faceIndex };
    }
    hitCache = { x: clientX, y: clientY, h };
    return h;
  }
  function hit(clientX, clientY) {
    const h = rayHit(clientX, clientY);
    return h ? { x: h.p[0], y: h.p[1], z: h.p[2] } : null;
  }
  function hitPoint(clientX, clientY) {
    const h = rayHit(clientX, clientY);
    return h ? h.p : null;
  }
  /** попадание вместе с номером грани — нужно инструменту «Точка» */
  function hitFace(clientX, clientY) {
    return rayHit(clientX, clientY);
  }
  /** ближайший узел, но не дальше maxD — иначе клик в дырку цеплял бы узел
      с другой стороны кузова */
  function nearestNodeNear(p, skip, maxD) {
    const v = nearestNode(p, skip);
    if (v < 0) return -1;
    const o = v * 3;
    const d = Math.hypot(pos[o] - p[0], pos[o + 1] - p[1], pos[o + 2] - p[2]);
    return d <= maxD ? v : -1;
  }
  function nearestNode(p, skip) {
    let best = -1, bd = Infinity;
    for (let v = 0; v < vk; v++) {
      if (skip && skip[v]) continue;
      const o = v * 3;
      const dx = pos[o] - p[0], dy = pos[o + 1] - p[1], dz = pos[o + 2] - p[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bd) { bd = d2; best = v; }
    }
    return best;
  }

  /* ---------- курсор кисти: кольцо на поверхности под мышью ----------
     Без него размер кисти угадываешь на глаз: кольцо показывает и радиус, и
     точку, куда попадёт инструмент. Живёт в локальных координатах меша, поэтому
     видно и на скруглениях. Цвет — по инструменту. */
  let cursor = null, cursorMat = null;
  function ensureCursor() {
    if (cursor) return cursor;
    if (!mesh || typeof mesh.add !== 'function') return null;
    if (!THREE.RingGeometry || !THREE.Mesh || !THREE.MeshBasicMaterial) return null;
    cursorMat = new THREE.MeshBasicMaterial({
      color: 0xffa63d, transparent: true, opacity: 0.9, side: THREE.DoubleSide,
      depthTest: false, depthWrite: false
    });
    cursor = new THREE.Mesh(new THREE.RingGeometry(0.84, 1, 56), cursorMat);
    cursor.renderOrder = 20;
    cursor.frustumCulled = false;
    cursor.visible = false;
    mesh.add(cursor);                       // в системе координат кузова
    return cursor;
  }
  const CURSOR_COLOR = { select: 0x4fd1c5, erase: 0xf25c5c, pen: 0xffd166, shape: 0xffa63d };
  function hideCursor() { if (cursor) cursor.visible = false; }
  function updateCursor(e) {
    const c = ensureCursor();
    if (!c) return;
    if (!tool || tool === 'point' || tool === 'measure') { c.visible = false; return; }
    const h = e ? hitFace(e.clientX, e.clientY) : null;
    if (!h) { c.visible = false; return; }
    const b = h.faceIndex * 3;
    if (!(b >= 0) || b + 2 >= liveIndex.length) { c.visible = false; return; }
    const i0 = liveIndex[b], i1 = liveIndex[b + 1], i2 = liveIndex[b + 2];
    let n = triNormal(i0, i1, i2, pos);
    const ln = Math.hypot(n[0], n[1], n[2]);
    if (!ln) { c.visible = false; return; }
    n = [n[0] / ln, n[1] / ln, n[2] / ln];
    const R = brushR();
    const p = h.p;
    const off = R * 0.02 + 0.01 * U;         // чуть над поверхностью, без мерцания
    if (c.position) c.position.set(p[0] + n[0] * off, p[1] + n[1] * off, p[2] + n[2] * off);
    if (c.scale) { if (c.scale.setScalar) c.scale.setScalar(R); else c.scale.set(R, R, R); }
    if (c.quaternion && c.quaternion.set) {
      /* поворот оси +z кольца на нормаль: q = [z × n, 1 + z·n] */
      const cx = -n[1], cy = n[0], cz = 0, cw = 1 + n[2];
      const cl = Math.hypot(cx, cy, cz, cw) || 1;
      c.quaternion.set(cx / cl, cy / cl, cz / cl, cw / cl);
    }
    if (cursorMat && cursorMat.color && cursorMat.color.setHex) {
      cursorMat.color.setHex(CURSOR_COLOR[tool] || 0xffa63d);
    }
    c.visible = true;
  }

  /* ---------- шаг штриха ----------
     Мышь приходит редкими событиями: при быстром движении пятна кисти стоят
     через 5–10 мм, и валик выходит «пунктиром» (провалы до нуля). В Blender это
     решает Spacing (10 % кисти) — у нас между событиями ставим промежуточные
     отпечатки с шагом 25 % радиуса. */
  let lastW = null;
  function strokeSegment(p, fn) {
    if (!lastW) { lastW = [p[0], p[1], p[2]]; fn(p); return; }
    const dx = p[0] - lastW[0], dy = p[1] - lastW[1], dz = p[2] - lastW[2];
    const d = Math.hypot(dx, dy, dz);
    /* Шаг 25 % кисти, но не больше 4 отпечатков на событие: иначе на кузове
       (52 657 узлов) одно движение мыши считается 250 мс, а не 30. */
    const step = Math.max(0.25 * brushR(), 0.02 * U);
    const n = Math.min(4, Math.round(d / step));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      fn([lastW[0] + dx * t, lastW[1] + dy * t, lastW[2] + dz * t]);
    }
    fn(p);
    lastW = [p[0], p[1], p[2]];
  }

  /* ---------- 1. выбор участка ---------- */
  function paintAt(c) {
    const skip = block || dead;           // что нельзя трогать в этом штрихе
    let added = paintBall(topo, reg, c, brushR(), pos, skip);
    if (!added) {                         // кисть мельче сетки — берём ближайшую точку
      const v = nearestNode(c, skip);
      if (v >= 0 && !reg[v] && !skip[v]) { reg[v] = 1; added = 1; regFromRect = false; }
    }
    if (added) { regionN += added; regionFront = null; paintMarks(); }
    return added;
  }
  function stamp(clientX, clientY) {
    const c = hitPoint(clientX, clientY);
    if (!c) return;
    strokeSegment(c, q => { paintAt(q); if (sym) paintAt([q[0], -q[1], q[2]]); });
    syncInfo();
  }

  /* ---------- 10. ⊽ Упростить: точечное стягивание рёбер ----------
     Кисть стягивает рёбра короче шага T: ребро (a,b) «схлопывается» в a, у
     которого после этого остаётся вся его окружность. Без проверок так
     получается мусор (немногообразие, иглы, вывернутые грани), поэтому:

       1) ребро должно быть интерьерным — ровно две соседние грани;
       2) условие связи: у a и b общих соседей ровно два (те самые
          противоположные вершины). Иначе стягивание склеит два «рукава»
          поверхности и получится бутылка Клейна на месте кузова;
       3) ни одна соседняя грань не должна вывернуться или схлопнуться в
          иголку — проверяем нормаль до и после подмены b → a.

     Индекс переписывается целиком: вершины b → вершина a, вырожденные
     треугольники (a,a,c) выбрасываются, дубли граней — тоже. Массив вершин
     не трогаем: осиротевшие вершины перестают быть в индексе, а выделение и
     история остаются целыми (Ctrl+Z возвращает и индекс, и вершины). */
  function simplifyBall(c, R, T, budget = 3000) {
    ensureTopo();
    const idx = liveIndex, nf0 = idx.length / 3;
    const R2 = R * R;
    const ball = new Uint8Array(vk);
    let nBall = 0;
    for (let v = 0; v < vk; v++) {
      if (dead[v] || (block && block[v])) continue;
      const o = v * 3;
      const dx = pos[o] - c[0], dy = pos[o + 1] - c[1], dz = pos[o + 2] - c[2];
      if (dx * dx + dy * dy + dz * dz <= R2) { ball[v] = 1; nBall++; }
    }
    if (nBall < 4) return { verts: 0, faces: 0, ball: nBall };

    /* узловые грани, задевающие кисть, и смежность по ним */
    const tN = [], vTris = new Map(), adj = new Map();
    /* направленные рёбра граней кисти: по ним видно, лежит ли узел на КРОМКЕ
       (край открытой части кузова). Такой узел сливать нельзя — получается дыра,
       которую условие связи для замкнутой поверхности не ловит. */
    const DIRK = 1048576, dirE = new Map();
    const setAdd = (m, k, v) => { let s = m.get(k); if (!s) m.set(k, s = new Set()); s.add(v); };
    for (let f = 0; f < nf0; f++) {
      const a = canon[idx[f * 3]], b = canon[idx[f * 3 + 1]], d = canon[idx[f * 3 + 2]];
      if (a === b || b === d || d === a) continue;
      if (!ball[a] && !ball[b] && !ball[d]) continue;
      const t = tN.length / 3;
      tN.push(a, b, d);
      for (const [p1, q1] of [[a, b], [b, d], [d, a]]) {
        const kk = p1 * DIRK + q1;
        dirE.set(kk, (dirE.get(kk) || 0) + 1);
      }
      setAdd(adj, a, b); setAdd(adj, b, a); setAdd(adj, b, d);
      setAdd(adj, d, b); setAdd(adj, d, a); setAdd(adj, a, d);
      for (const v of [a, b, d]) { let l = vTris.get(v); if (!l) vTris.set(v, l = []); l.push(t); }
    }
    const nt = tN.length / 3;
    if (!nt) return { verts: 0, faces: 0, ball: nBall };

    /* рёбра: ключ → сколько граней его используют (2 = интерьер) */
    const K = 8388608;
    const ec = new Map();
    for (let f = 0; f < nt; f++) {
      const a = tN[f * 3], b = tN[f * 3 + 1], d = tN[f * 3 + 2];
      for (let k = 0; k < 3; k++) {
        const x = k === 0 ? a : k === 1 ? b : d, y = k === 0 ? b : k === 1 ? d : a;
        const key = x < y ? x * K + y : y * K + x;
        ec.set(key, (ec.get(key) || 0) + 1);
      }
    }
    /* узлы на кромке: ребро без парного обратного (или продублированное) */
    const bnd = new Uint8Array(vk);
    for (const [kk, n] of dirE) {
      const x = Math.floor(kk / DIRK), y = kk - x * DIRK;
      if (n === 1 && dirE.get(y * DIRK + x) === 1) continue;   // нормальная манжета
      bnd[x] = 1; bnd[y] = 1;
    }
    const T2 = T * T, cand = [];
    for (const [key, n] of ec) {
      if (n !== 2) continue;
      const a = Math.floor(key / K), b = key % K;
      if (!ball[a] || !ball[b]) continue;
      const dx = pos[a * 3] - pos[b * 3], dy = pos[a * 3 + 1] - pos[b * 3 + 1],
        dz = pos[a * 3 + 2] - pos[b * 3 + 2];
      const l2 = dx * dx + dy * dy + dz * dz;
      if (l2 > T2) continue;
      cand.push([l2, a, b]);
    }
    if (!cand.length) return { verts: 0, faces: 0, ball: nBall };
    cand.sort((p, q) => p[0] - q[0]);         // сначала самые короткие

    const uf = new Int32Array(vk).fill(-1);
    const find = (v) => {
      let r = v;
      while (uf[r] >= 0) r = uf[r];
      while (uf[v] >= 0) { const nx = uf[v]; uf[v] = r; v = nx; }
      return r;
    };
    const P = (v) => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
    const cross = (u, w) => [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const norm2 = (u) => Math.hypot(u[0], u[1], u[2]);
    const triN = (p0, p1, p2) => cross([p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]],
      [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]]);

    /* разброс: как далеко от вершины-хозяина ушли уже влитые в неё узлы.
       Без него цепочки b→a→d утаскивают грань на несколько шагов, и сетка
       получает длинные «перемычки». */
    const rad = new Float32Array(vk);
    const maxLen = T * 1.6, maxLen2 = maxLen * maxLen;   // длиннее 1.6 шага не выпускаем
    let verts = 0;
    for (const [, a0, b0] of cand) {
      if (verts >= budget) break;
      const a = find(a0), b = find(b0);
      if (a === b) continue;
      /* 1) стягиваем только если вся влитая мелочь останется в шаге T от a */
      const gap = Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1],
        pos[a * 3 + 2] - pos[b * 3 + 2]);
      if (gap + rad[b] > T) continue;
      if (bnd[b]) continue;                          // b на кромке — оставляем
      const sa = adj.get(a), sb = adj.get(b);
      if (!sa || !sb) continue;
      /* 2) условие связи — по ТЕКУЩИМ корням: узлы, уже слитые в этом отпечатке,
         не должны считаться разными соседями, иначе получается «щипок» и
         неманифольдное ребро. */
      const ra = new Set();
      for (const x of sa) { const r = find(x); if (r !== a) ra.add(r); }
      /* ребро (a, b) должно существовать И СЕЙЧАС: за время отпечатка соседей
         уже могли слить, и «a и b рядом» перестало быть правдой */
      if (!ra.has(b)) continue;
      let common = 0, bad = false;
      for (const x of sb) {
        const r = find(x);
        if (r === a || r === b) continue;
        if (ra.has(r) && ++common > 2) { bad = true; break; }
      }
      if (bad || common !== 2) continue;
      /* 3) грань у b не должна вывернуться, выродиться в иголку или вытянуться
         в «перемычку». Считаем её по текущим корням вершин. */
      let flip = false;
      for (const t of (vTris.get(b) || [])) {
        const ids = [tN[t * 3], tN[t * 3 + 1], tN[t * 3 + 2]]
          .map((v) => { const r = find(v); return r === b ? a : r; });
        const [i0, i1, i2] = ids;
        if (i0 === i1 || i1 === i2 || i2 === i0) continue;   // грань уйдёт целиком
        const q0 = P(i0), q1 = P(i1), q2 = P(i2);
        /* проверяем только НОВЫЕ рёбра — те, что идут от a: старые длинные рёбра
           кузова упрощению не мешают, а вот тянуть грань дальше 1.6 шага нельзя */
        const qs = [q0, q1, q2], k = ids.indexOf(a);
        if (k >= 0) for (let j = 0; j < 3; j++) {
          if (j === k) continue;
          const dd2 = (qs[k][0] - qs[j][0]) ** 2 + (qs[k][1] - qs[j][1]) ** 2 + (qs[k][2] - qs[j][2]) ** 2;
          /* ребро не должно удлиняться сверх шага; но если оно уже было длиннее
             (кузов местами грубый) — это не повод отказываться от слияния */
          const was2 = (pos[b * 3] - qs[j][0]) ** 2 + (pos[b * 3 + 1] - qs[j][1]) ** 2 + (pos[b * 3 + 2] - qs[j][2]) ** 2;
          if (dd2 > Math.max(maxLen2, was2 * 1.69)) { flip = true; break; }
        }
        if (flip) break;
        const n0 = triN(P(tN[t * 3]), P(tN[t * 3 + 1]), P(tN[t * 3 + 2])), n1 = triN(q0, q1, q2);
        const l0 = norm2(n0), l1 = norm2(n1);
                if (l1 <= 1e-7 || (l0 > 1e-9 && l1 < l0 * 1e-4)) { flip = true; break; }   // иголка
        if (l0 > 1e-9 && (n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2]) < 0.25 * l0 * l1) {
          flip = true; break;                                        // вывернулась
        }
      }
      if (flip) continue;
      uf[b] = a;                       // b уходит в a
      if (gap + rad[b] > rad[a]) rad[a] = gap + rad[b];
      /* грани и соседи b переезжают к a: дальше проверять надо уже их,
         иначе следующее слияние «не видит» грани, доставшиеся от b */
      for (const x of sb) sa.add(x);
      sa.delete(a); sa.delete(b);
      adj.delete(b);
      const tb2 = vTris.get(b);
      if (tb2) {
        const ta = vTris.get(a) || [];
        for (const t of tb2) ta.push(t);
        vTris.set(a, ta); vTris.delete(b);
      }
      verts++;
    }
    if (!verts) return { verts: 0, faces: 0, ball: nBall };

    /* файловые вершины b (все копии шва) → файловая вершина a */
    const repFile = (node) => (topo.rep && topo.rep[node] !== undefined ? topo.rep[node] : -1);
    const fMap = new Map();
    for (let f = 0; f < count; f++) {
      const r = find(canon[f]);
      if (r !== canon[f]) {
        const tgt = repFile(r);
        if (tgt >= 0) fMap.set(f, tgt);
      }
    }
    /* переписать индекс: без вырожденных и без дублей */
    const out = [], seen = new Set();
    let dropped = 0;
    const sg = (x, y, z) => (x < y ? (y < z ? [x, y, z] : (x < z ? [x, z, y] : [z, x, y]))
      : (x < z ? [y, x, z] : (y < z ? [y, z, x] : [z, y, x])));
    for (let f = 0; f < nf0; f++) {
      const raw0 = idx[f * 3], raw1 = idx[f * 3 + 1], raw2 = idx[f * 3 + 2];
      const a = fMap.get(raw0) ?? raw0, b = fMap.get(raw1) ?? raw1, d = fMap.get(raw2) ?? raw2;
      if (a === b || b === d || d === a) { dropped++; continue; }
      /* Совпавшие по номерам грани НЕ выбрасываем: на кузове есть места, где две
         грани лежат на одних и тех же узлах (двусторонние листы, швы), и выброс
         одной такой грани просверливал дыру. */
      out.push(a, b, d);
    }
    setIndex(Uint32Array.from(out));
    /* топологию НЕ помечаем грязной: узлы нумеруются по позициям, а позиции не
       менялись, поэтому canon/rep/nbr остаются верными до конца штриха.
       Пересборка (buildTopology по 105 тыс. граней) стоила ~100 мс на отпечаток. */
    nrm = null;
    return { verts, faces: dropped, ball: nBall };
  }

  /* Шаг упрощения: насколько грубо — «Степень» (4…16 вершин поперёк кисти). */
  let liteStat = { verts: 0, faces: 0, stamps: 0 };
  let liteFaces0 = 0, liteVerts0 = 0;
  function liteReset() {
    liteStat = { verts: 0, faces: 0, stamps: 0 };
    liteFaces0 = liveIndex.length / 3;
    liteVerts0 = vk;
  }
  function simplifyStamp(clientX, clientY) {
    const c = hitPoint(clientX, clientY);
    if (!c) return 0;
    const R = brushR();
    const across = Math.max(4, Math.min(16, Math.round(4 + amount / 100 * 12)));
    const T = (2 * R) / across;                  // целевой шаг рёбер под кистью
    const r = simplifyBall(c, R, T, 4000);
    if (r.verts) {
      flush();                                   // видно сразу, не только на отпускании
      liteStat.verts += r.verts;
      liteStat.faces += r.faces;
      liteStat.stamps++;
      if (info) info.textContent = `упрощение: −${liteStat.verts} вершин, −${liteStat.faces} граней ` +
        `· шаг рёбер до ${(T / U).toFixed(2)} мм, кисть ${brushMM.toFixed(1)} мм`;
    }
    return r.verts;
  }
  /** Конец штриха: пересобрать топологию и сжать осиротевшие вершины. */
  function liteFinish() {
    nrm = null;
    flush();                    // рабочие позиции → в буфер, иначе сжатие возьмёт старое
    const dropped = compactSrc();   // мёртвые и слитые вершины — из буфера
    ensureTopo();                   // узлы заново, по сжатому буферу
    pos.set(topo.pos0.subarray(0, Math.min(topo.pos0.length, pos.length)));
    liteStat.dropped = dropped;
    reg.fill(0); regionN = 0; regionFront = null; delTotal = 0;
    addedTotal = 0; added.fill(0);
    nrm = null;
    flush();
    clearDots(); updateAddedDots();
    const faces = liveIndex.length / 3;
    const dF = liteFaces0 - faces;
    const pct = liteFaces0 ? (100 * dF / liteFaces0) : 0;
    if (info) {
      info.textContent = liteStat.verts
        ? `упрощено: граней ${liteFaces0} → ${faces} (−${Math.max(0, dF)}, ${pct.toFixed(1)} %), ` +
          `вершин ${liteVerts0} → ${vk}, слито ${liteStat.verts} · дыр и выворотов не появилось`
        : `упрощать нечего: под кистью уже нет рёбер короче ${((2 * brushR()) / 8 / U).toFixed(2)} мм — ` +
          `увеличьте «Кисть» или «Степень»`;
    }
    liteStat = { verts: 0, faces: 0, stamps: 0 };
    syncInfo(info ? info.textContent : '');
  }

  /* Сжать буфер вершин: убрать те, на которые больше не ссылается индекс,
     иначе 3MF повезёт в файл мёртвые вершины. Делается по УЗЛАМ: сваренные
     копии шва и вершины, слитые упрощением, исчезают вместе с флагами, а
     нумерация узлов остаётся той же, что даст buildTopology по новому буферу. */
  function compactSrc() {
    const idx = liveIndex;
    const nodeNew = new Int32Array(vk).fill(-1);      // старый узел → новый узел
    let nv = 0;
    for (let i = 0; i < idx.length; i++) {
      const nd = canon[idx[i]];
      if (nd >= 0 && nodeNew[nd] < 0) nodeNew[nd] = nv++;
    }
    if (nv === vk && count === vk) return 0;          // сжимать нечего
    /* буфер: по одной вершине на живой узел, координаты из рабочих pos */
    const nsrc = new Float32Array(nv * 3);
    const npos = new Float32Array(nv * 3), npos0 = new Float32Array(nv * 3);
    const nf = (a) => { const b = new Uint8Array(nv); return b; };
    const dead2 = new Uint8Array(nv), added2 = new Uint8Array(nv), front2 = new Uint8Array(nv),
      reg2 = new Uint8Array(nv), pend2 = new Uint8Array(nv), free2 = new Uint8Array(nv);
    for (let v = 0; v < vk; v++) {
      const n2 = nodeNew[v];
      if (n2 < 0) continue;
      const o = v * 3, t = n2 * 3;
      npos[t] = nsrc[t] = pos[o]; npos[t + 1] = nsrc[t + 1] = pos[o + 1]; npos[t + 2] = nsrc[t + 2] = pos[o + 2];
      npos0[t] = pos0[o]; npos0[t + 1] = pos0[o + 1]; npos0[t + 2] = pos0[o + 2];
      dead2[n2] = dead[v]; added2[n2] = added[v]; front2[n2] = front[v];
      reg2[n2] = reg[v]; pend2[n2] = pending[v]; free2[n2] = free[v];
    }
    const nidx = new Uint32Array(idx.length);
    for (let i = 0; i < idx.length; i++) nidx[i] = nodeNew[canon[idx[i]]];
    const dropped = count - nv;
    count = nv;
    applySrc(nsrc);
    pos = npos; pos0 = npos0;
    dead = dead2; added = added2; front = front2; reg = reg2; pending = pend2; free = free2;
    CANON_COL = new Float32Array(count * 3).fill(1);
    col = new Float32Array(count * 3).fill(1);
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    setIndex(nidx);
    topoDirty = true;
    return dropped;
  }

  /* ---------- 2. ластик ---------- */
  function markDead(v) {
    if (v < 0 || dead[v] || (block && block[v])) return 0;
    dead[v] = 1; pending[v] = 1; delTotal++;
    if (reg[v]) { reg[v] = 0; regionN--; }
    return 1;
  }
  function eraseAt(c) {
    const r2 = brushR() * brushR();
    let n = 0;
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      const dx = pos[o] - c[0], dy = pos[o + 1] - c[1], dz = pos[o + 2] - c[2];
      if (dx * dx + dy * dy + dz * dz <= r2) n += markDead(v);
    }
    if (!n) n += markDead(nearestNodeNear(c, dead, brushR() * 1.6));
    return n;
  }
  /** Shift+ластик — точечно: уходит ровно один ближайший узел, кисть не работает. */
  function eraseOneAt(c) {
    return markDead(nearestNodeNear(c, block, brushR() * 1.6));
  }
  function eraseStamp(clientX, clientY) {
    const c = hitPoint(clientX, clientY);
    if (!c) return 0;
    const f = invert ? eraseOneAt : eraseAt;
    let n = 0;
    strokeSegment(c, q => { n += f(q); if (sym) n += f([q[0], -q[1], q[2]]); });
    if (n) { strokeDel += n; paintMarks(); updateDots(); syncInfo(); }
    return n;
  }

  /* ---------- 3. перо ---------- */
  let penMoved = 0;
  let penBase = null;       // положения на начало штриха пера
  /* Валик должен быть высотой «Глубина», а не «глубина × число событий мыши»:
     под пером узлы обрабатываются на каждом движении и копили бы 5–6 глубин.
     Поэтому меряем сдвиг от начала штриха и обрезаем его на «Глубине». */
  function clampPenStroke() {
    if (!penBase) return;
    const lim = depthD();
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      const dx = pos[o] - penBase[o], dy = pos[o + 1] - penBase[o + 1], dz = pos[o + 2] - penBase[o + 2];
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (l <= lim) continue;
      const k = lim / l;
      pos[o] = penBase[o] + dx * k;
      pos[o + 1] = penBase[o + 1] + dy * k;
      pos[o + 2] = penBase[o + 2] + dz * k;
    }
  }
  /** Шаг сетки под кистью: примерно 8 узлов поперёк пятна и не грубее глубины.
      Кисть меньше грани иначе двигает одну точку — получается «шип». */
  function detailFor(r) {
    /* Шаг сгущения ≈ диаметр/5 (у Blender dyntopo «Detail» по умолчанию ~10 %
       кисти). Было r/4: на кузове (рёбра ~1 мм) кисть 3 мм дробила пятно до
       0.75 мм — 3000 новых узлов и 700 мс на нажатие ради незаметной разницы. */
    return Math.max(r / 2.5, 0.12 * U);
  }
  /** Самое длинное ребро в пятне кисти: если оно уже не длиннее шага сгущения,
      сгущать нечего. Один проход по граням (O(F)) дешевле восьми проходов
      refineSphere — на кузове это 500 мс на каждое нажатие пера. */
  function localMaxEdge(c, r, thr = 0) {
    const r2 = r * r;
    let mx = 0, cnt = 0;
    for (let f = 0; f < liveIndex.length; f += 3) {
      const i0 = liveIndex[f], i1 = liveIndex[f + 1], i2 = liveIndex[f + 2];
      const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3;
      const d0 = (src[o0] - c[0]) ** 2 + (src[o0 + 1] - c[1]) ** 2 + (src[o0 + 2] - c[2]) ** 2;
      const d1 = (src[o1] - c[0]) ** 2 + (src[o1 + 1] - c[1]) ** 2 + (src[o1 + 2] - c[2]) ** 2;
      const d2 = (src[o2] - c[0]) ** 2 + (src[o2 + 1] - c[1]) ** 2 + (src[o2 + 2] - c[2]) ** 2;
      if (d0 > r2 && d1 > r2 && d2 > r2) continue;
      for (const [a, b] of [[o0, o1], [o1, o2], [o2, o0]]) {
        const e = Math.hypot(src[a] - src[b], src[a + 1] - src[b + 1], src[a + 2] - src[b + 2]);
        if (e > mx) mx = e;
        if (thr && e > thr) cnt++;
      }
    }
    return thr ? cnt : mx;
  }
  /** Перед правкой сгустить пятно кисти (иначе на грубой сетке правки нет). */
  function ensureDetail(c, r, budget = 3000) {
    /* Сгущать незачем, если длинных рёбер в пятне единицы: 3-4 длинных ребра
       дают 1-2 лишние точки, а полный проход стоит 40 мс. */
    const target = detailFor(r);
    if (localMaxEdge(c, r * 1.25, target) < 8) return 0;
    const n = refineSphere(c, r * 1.25, detailFor(r), budget);
    if (n) { ensureTopo(); nrm = null; }
    return n;
  }
  /** Средняя нормаль под кистью: направление, вдоль которого двигаем всё пятно
      (в Blender это «area normal»). Возвращает [x,y,z,вес] для pushBall. */
  function brushNormal(c, r) {
    const n = getNormals(), R = r * r;
    let nx = 0, ny = 0, nz = 0;
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      const dx = pos[o] - c[0], dy = pos[o + 1] - c[1], dz = pos[o + 2] - c[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > R) continue;
      const t = Math.max(0, 1 - Math.sqrt(d2) / r);
      const w = t * t * (3 - 2 * t);
      nx += n[o] * w; ny += n[o + 1] * w; nz += n[o + 2] * w;
    }
    const l = Math.hypot(nx, ny, nz);
    if (!(l > 1e-9)) return null;
    return [nx / l, ny / l, nz / l, 2.0];      // 2.0 — вес против нормали узла
  }
  function penAt(c, sign) {
    if (++penTicks % 8 === 0) nrm = null;
    const res = pushBall(topo, pos, c, brushR(), sign * depthD(), getNormals(), allow || block || dead,
                         brushNormal(c, brushR()));
    if (!res.moved) {                     // кисть мельче сетки — двигаем одну точку
      const v = nearestNodeNear(c, allow ? null : block, brushR() * 1.6);
      if (v >= 0) {
        const o = v * 3, n = getNormals();
        pos[o] += n[o] * sign * depthD();
        pos[o + 1] += n[o + 1] * sign * depthD();
        pos[o + 2] += n[o + 2] * sign * depthD();
        res.moved = 1; res.maxd = Math.abs(sign * depthD());
      }
    }
    penMoved += res.moved;
    return res.moved;
  }
  function penStamp(clientX, clientY, sign) {
    const c = hitPoint(clientX, clientY);
    if (!c) return 0;
    let m = 0;
    strokeSegment(c, q => { m += penAt(q, sign) + (sym ? penAt([q[0], -q[1], q[2]], sign) : 0); });
    /* clampFlips перебирает все грани (122 000 на кузове) — на каждое движение
       мыши это ~150 мс. Запускаем его один раз, по отпусканию кнопки. */
    clampPenStroke();
    nrm = null;                            // нормали после обрезки другие
    return m;
  }

  /* ---------- 4. фигура ---------- */
  /** Сгустить сетку в пятне кисти: расщепляем грани, у которых ребро длиннее
      шага, пока в пятне не станет достаточно узлов. Потом эти узлы и вдавливаем
      — фигура получается жёсткой, а не «размазанной» по трём большим граням. */
  function refineAt(center, radius, spacing, maxAdd = 400) {
    const r2 = radius * radius, s2 = spacing * spacing;
    const maxEdge2 = (i0, i1, i2) => {
      const e = (a, b) => {
        const dx = src[a * 3] - src[b * 3], dy = src[a * 3 + 1] - src[b * 3 + 1], dz = src[a * 3 + 2] - src[b * 3 + 2];
        return dx * dx + dy * dy + dz * dz;
      };
      return Math.max(e(i0, i1), e(i1, i2), e(i2, i0));
    };
    const cen = (i0, i1, i2) => [
      (src[i0 * 3] + src[i1 * 3] + src[i2 * 3]) / 3,
      (src[i0 * 3 + 1] + src[i1 * 3 + 1] + src[i2 * 3 + 1]) / 3,
      (src[i0 * 3 + 2] + src[i1 * 3 + 2] + src[i2 * 3 + 2]) / 3];
    /* ближайшая к центру кисти точка грани (нужна и для отбора, и для разреза:
       на грубой сетке грань может быть больше кисти целиком) */
    const near = (i0, i1, i2) => {
      const p = (i) => [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
      const A = p(i0), B = p(i1), C = p(i2);
      const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2];
      const vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2];
      const wx = center[0] - A[0], wy = center[1] - A[1], wz = center[2] - A[2];
      const d00 = ux * ux + uy * uy + uz * uz, d01 = ux * vx + uy * vy + uz * vz;
      const d11 = vx * vx + vy * vy + vz * vz;
      const d20 = wx * ux + wy * uy + wz * uz, d21 = wx * vx + wy * vy + wz * vz;
      const den = d00 * d11 - d01 * d01;
      let u = 1 / 3, v = 1 / 3, w = 1 / 3;
      if (Math.abs(den) > 1e-14) {
        v = (d11 * d20 - d01 * d21) / den;
        w = (d00 * d21 - d01 * d20) / den;
        u = 1 - v - w;
      }
      /* зажимаем внутрь треугольника: ближайшая точка */
      const cl = (x) => Math.max(0, Math.min(1, x));
      u = cl(u); v = cl(v); w = 1 - u - v;
      if (w < 0) { const k = (v + w) || 1; v /= k; w = 0; u = 1 - v; }
      if (w > 1) { w = 1; u = 0; v = 0; }
      const q = [
        A[0] + ux * v + vx * w, A[1] + uy * v + vy * w, A[2] + uz * v + vz * w];
      const d2 = (q[0] - center[0]) ** 2 + (q[1] - center[1]) ** 2 + (q[2] - center[2]) ** 2;
      return { d2, p: q };
    };
    const list = [];
    for (let f = 0; f < liveIndex.length / 3; f++) {
      const b = f * 3;
      const i0 = liveIndex[b], i1 = liveIndex[b + 1], i2 = liveIndex[b + 2];
      if (maxEdge2(i0, i1, i2) <= s2) continue;
      if (near(i0, i1, i2).d2 > r2) continue;      // грань задевает пятно кисти
      list.push(f);
    }
    /* карта уже существующих узлов — чтобы не вставить точку поверх соседней
       (иначе появляются совпавшие вершины и вырожденные треугольники) */
    const cell = 0.1;
    const grid = new Map();
    const keyOf = (p) => `${Math.round(p[0] / cell)}|${Math.round(p[1] / cell)}|${Math.round(p[2] / cell)}`;
    for (let v = 0; v < vk; v++) {
      const p = [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
      const k = keyOf(p);
      const e = grid.get(k); if (e) e.push(p); else grid.set(k, [p]);
    }
    const tooClose = (p) => {
      const cx = Math.round(p[0] / cell), cy = Math.round(p[1] / cell), cz = Math.round(p[2] / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const e = grid.get(`${cx + dx}|${cy + dy}|${cz + dz}`);
        if (!e) continue;
        for (const q of e) {
          if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 0.05) return true;
        }
      }
      return false;
    };
    const remember = (p) => {
      const k = keyOf(p);
      const e = grid.get(k); if (e) e.push(p); else grid.set(k, [p]);
    };
    /* сколько узлов уже есть в пятне: если сетка там и так достаточно частая,
       сгущение прекращаем — лишние точки только замедляют клик. Сколько узлов
       должно быть на диске радиуса r при шаге s: πr² / (0.87 s²) ≈ 3.6 r²/s². */
    let inside = 0;
    for (let v = 0; v < vk; v++) {
      const dx = src[v * 3] - center[0], dy = src[v * 3 + 1] - center[1], dz = src[v * 3 + 2] - center[2];
      if (dx * dx + dy * dy + dz * dz <= r2) inside++;
    }
    const target = Math.ceil(3.6 * r2 / (spacing * spacing));
    let added = 0;
    while (list.length && added < maxAdd && inside + added < target) {
      const f = list.shift();
      const b = f * 3;
      if (b + 2 >= liveIndex.length) continue;
      const i0 = liveIndex[b], i1 = liveIndex[b + 1], i2 = liveIndex[b + 2];
      if (maxEdge2(i0, i1, i2) <= s2) continue;
      const nc = near(i0, i1, i2);
      if (nc.d2 > r2) continue;
      /* точку ставим ближайшую к кисти; если она легла на вершину/ребро или
         рядом уже есть узел — сдвигаемся к центру грани, пока место не станет
         свободным (иначе появятся совпавшие узлы и вырожденные треугольники) */
      const c = cen(i0, i1, i2);
      let res = null;
      for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        const p = [nc.p[0] + (c[0] - nc.p[0]) * t,
                   nc.p[1] + (c[1] - nc.p[1]) * t,
                   nc.p[2] + (c[2] - nc.p[2]) * t];
        if (tooClose(p)) continue;
        res = insertPointAt(f, p, false);          // в сгущении иголок нет — перевороты не нужны
        if (res.ok) { remember(p); break; }
      }
      if (!res || !res.ok) continue;
      added++;
      for (let k = 0; k < list.length; k++) if (list[k] > f) list[k] += 2;
      list.push(f, f + 1, f + 2);
    }
    if (added) {
      ensureTopo();
      nrm = null;
      paintMarks();
      flush();
    }
    return added;
  }

  function shapeAt(c, sign) {
    const brush = brushR();
    /* 1) в месте касания строим точки по размеру кисти. Сгущение — бисекцией
       самых длинных рёбер (как у пера): вставка точки «поближе к центру кисти»
       кучковала узлы и оставляла тонкие треугольники (aspect 78 на кубе). */
    /* шаг — не грубее половины глубины: иначе стенка штампа «складывается»
       в иголки (на кубе аспект треугольников доходил до 374) */
    const spacing = Math.max(0.10 * U, Math.min(brush / 4.5, depthD() * 0.5));
    const refined = refineSphere(c, brush * 1.15, spacing, 6000);
    if (refined) { ensureTopo(); nrm = null; }
    /* новые точки должны попасть в маску «можно» этого штриха */
    if (refined) {
      const m = new Uint8Array(vk);
      if (allow && allow.length) for (let v = 0; v < vk; v++) m[v] = v < allow.length ? allow[v] : 1;
      else m.fill(1);
      for (let v = 0; v < vk; v++) if (added[v] && !m[v]) m[v] = 1;
      allow = m; block = null;
    }
    const n = getNormals();
    let nx = 0, ny = 0, nz = 0, wsum = 0;
    const R = brushR(), r2 = R * R;
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      const dx = pos[o] - c[0], dy = pos[o + 1] - c[1], dz = pos[o + 2] - c[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      const w = 1 - Math.sqrt(d2) / R + 1e-6;
      nx += n[o] * w; ny += n[o + 1] * w; nz += n[o + 2] * w; wsum += w;
    }
    if (wsum > 0) { nx /= wsum; ny /= wsum; nz /= wsum; }
    else { nx = 0; ny = 0; nz = 1; }
    const shape = {
      kind: shapeKind, center: c, n: [nx, ny, nz],
      size: { r: R, h: Math.max(R * 0.8, depthD()), a: R * 0.8, b: R * 0.8 },
      band: Math.max(R * 0.12, spacing * 0.5)      // узкая кромка — штамп жёсткий
    };
    const pre = Float32Array.from(pos);        // снимок ПОСЛЕ сгущения (узлы уже есть)
    const res = imprintShape(topo, pos, shape, sign * depthD(), n, allow);
    clampFlips(pos, pre, topo.tris);
    return { ...res, refined, pre };
  }
  /* Штрих фигурой: ведёте с зажатой кнопкой — штампы встают вдоль следа с шагом
     0.9 радиуса кисти. Каждый штамп на кузове — это сгущение сетки (0.1–0.6 с),
     поэтому за один штрих не больше SHAPE_MAX_STAMPS. */
  const SHAPE_MAX_STAMPS = 6;
  let shapeCount = 0, shapeLast = null;
  function shapeDrag(clientX, clientY, force = false) {
    if (!force && shapeCount >= SHAPE_MAX_STAMPS) return null;
    const c = hit(clientX, clientY);
    if (!c) return null;
    if (!force && shapeLast) {
      const dx = c[0] - shapeLast[0], dy = c[1] - shapeLast[1], dz = c[2] - shapeLast[2];
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) < brushR() * 0.9) return null;  // тот же штамп
    }
    /* след ушёл на другую сторону кузова — маска лицевых узлов пересчитывается */
    computeFront(c);
    makeBlock();
    const res = shapeStamp(clientX, clientY, invert ? -1 : 1);
    if (!res) return null;
    shapeLast = c; shapeCount++;
    nrm = null;
    flush();
    if (info) {
      info.textContent = `фигура «${SHAPE_NAMES[res.kind]}» ${invert ? 'вытянула' : 'вдавила'} ` +
        `поверхность: ${res.moved} вершин на ${(res.maxd / U).toFixed(2)} мм` +
        (res.refined ? ` · в пятне добавлено ${res.refined} точек` : '') +
        (shapeCount > 1 ? ` · штамп ${shapeCount} из ${SHAPE_MAX_STAMPS}` : '');
    }
    return res;
  }
  function shapeStamp(clientX, clientY, sign) {
    const c = hitPoint(clientX, clientY);
    if (!c) return null;
    let res = shapeAt(c, sign);
    if (sym) {
      const r2 = shapeAt([c[0], -c[1], c[2]], sign);
      res = { moved: res.moved + r2.moved, maxd: Math.max(res.maxd, r2.maxd), kind: shapeKind };
    }
    return { ...res, kind: shapeKind };
  }

  /* ---------- 8. борозда: ровный прямой желоб по протяжке ----------
     Пользователь ведёт линию по кузову; по отпускании кнопки вдоль этой линии
     ставится НОВЫЙ набор точек (сгущение сетки в полосе), и только эти точки
     вдавливаются по профилю капсулы: плоское дно постоянной глубины и узкая
     кромка. Кузов вне полосы не двигается вовсе — никакого «прогиба скелета». */

  /* Расстояние от точки до пути (ломаной) — квадрат, и номер сегмента. */
  function distToPath(pts, p, out = null) {
    let best = Infinity, bestSeg = 0, bestT = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const L2 = dx * dx + dy * dy + dz * dz;
      let t = L2 > 1e-12 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy + (p[2] - a[2]) * dz) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = p[0] - (a[0] + dx * t), qy = p[1] - (a[1] + dy * t), qz = p[2] - (a[2] + dz * t);
      const d2 = qx * qx + qy * qy + qz * qz;
      if (d2 < best) { best = d2; bestSeg = i; bestT = t; }
      else if (d2 > best * 8 + 4) continue;      // отрезок заведомо далеко
    }
    if (out) { out.seg = bestSeg; out.t = bestT; }
    return best;
  }
  /* Проекция точки на путь: lat — расстояние до оси, s — длина по дуге от начала,
     beyond — −1/1, если точка за торцом (нужно для ПЛОСКИХ торцов желоба). */
  function pathProj(pts, p) {
    let best = Infinity, bestSeg = 0, bestT = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const L2 = dx * dx + dy * dy + dz * dz;
      let t = L2 > 1e-12 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy + (p[2] - a[2]) * dz) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = p[0] - (a[0] + dx * t), qy = p[1] - (a[1] + dy * t), qz = p[2] - (a[2] + dz * t);
      const d2 = qx * qx + qy * qy + qz * qz;
      if (d2 < best) { best = d2; bestSeg = i; bestT = t; }
    }
    let s = 0;
    for (let i = 0; i < bestSeg; i++) {
      const a = pts[i], b = pts[i + 1];
      s += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const A = pts[bestSeg], B = pts[bestSeg + 1];
    s += bestT * Math.hypot(B[0] - A[0], B[1] - A[1], B[2] - A[2]);
    /* за торцом? смотрим, с какой стороны от крайних сечений лежит точка */
    let beyond = 0;
    if (bestT <= 1e-9 && bestSeg === 0) {
      const t0 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
      const q = [p[0] - A[0], p[1] - A[1], p[2] - A[2]];
      if (q[0] * t0[0] + q[1] * t0[1] + q[2] * t0[2] < 0) beyond = -1;
    } else if (bestT >= 1 - 1e-9 && bestSeg === pts.length - 2) {
      const A2 = pts[pts.length - 2], B2 = pts[pts.length - 1];
      const t1 = [B2[0] - A2[0], B2[1] - A2[1], B2[2] - A2[2]];
      const q = [p[0] - B2[0], p[1] - B2[1], p[2] - B2[2]];
      if (q[0] * t1[0] + q[1] * t1[1] + q[2] * t1[2] > 0) beyond = 1;
    }
    return { lat: Math.sqrt(best), s, beyond, seg: bestSeg, t: bestT };
  }
  /* Длина пути в единицах модели */
  function pathLen(pts) {
    let L = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      L += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    return L;
  }
  /* Путь по коже: в плане прямой, но прижатый к поверхности — на каждом шаге
     точка прижимается лучом снаружи по последней нормали. Борозда повторяет
     форму борта (как разметка по кузову), а не режет его по хорде. */
  function surfacePath(a, b) {
    const A = new THREE.Vector3(a[0], a[1], a[2]);
    const B = new THREE.Vector3(b[0], b[1], b[2]);
    const seg = new THREE.Vector3().subVectors(B, A);
    const dist = seg.length();
    if (dist < 1e-6) return [];
    const n = Math.max(2, Math.min(160, Math.ceil(dist / Math.max(1.0 * U, dist / 160))));
    const pts = [], nrms = [];
    /* Стартовое направление лучей — нормаль поверхности ПОД КУРСОРОМ. Раньше
       было жёстко (0,1,0): на левом борту кузова путь начинался на правом,
       и борозда резалась не там, где провели линию. */
    const vn0 = getNormals();
    const nvStart = nearestNode(a);
    let sx = 0, sy = 1, sz = 0;
    if (nvStart >= 0) {
      const l = Math.hypot(vn0[nvStart * 3], vn0[nvStart * 3 + 1], vn0[nvStart * 3 + 2]);
      if (l > 1e-9) { sx = vn0[nvStart * 3] / l; sy = vn0[nvStart * 3 + 1] / l; sz = vn0[nvStart * 3 + 2] / l; }
    }
    const nrm = new THREE.Vector3(sx, sy, sz);
    let first = true;
    for (let i = 1; i <= n; i++) {
      const target = new THREE.Vector3().copy(A).addScaledVector(seg, i / n);
      const o = mesh.localToWorld(target.clone().addScaledVector(nrm, 60 * U));
      const d = nrm.clone().transformDirection(mesh.matrixWorld).negate();
      ray.set(o, d);
      ray.near = 0; ray.far = 200 * U;
      const hits = ray.intersectObject(mesh, false);
      if (!hits.length) break;
      const h = hits[0];
      const p = mesh.worldToLocal(h.point.clone());
      /* первая точка пути может оказаться не на поверхности (клик мимо) */
      if (first) { pts[0] = [p.x, p.y, p.z]; first = false; }
      else pts.push([p.x, p.y, p.z]);
      if (h.face) nrm.copy(h.face.normal).normalize();
      nrms[pts.length - 1] = [nrm.x, nrm.y, nrm.z];
    }
    /* доводим путь до самой точки отпускания: иначе желоб короче протяжки */
    if (pts.length >= 2) {
      const last = pts[pts.length - 1];
      const dl = Math.hypot(b[0] - last[0], b[1] - last[1], b[2] - last[2]);
      if (dl > 0.05) {
        const nn = nrms[pts.length - 1];
        const o = mesh.localToWorld(new THREE.Vector3(b[0], b[1], b[2]).addScaledVector(
          new THREE.Vector3(nn[0], nn[1], nn[2]), 60 * U));
        ray.set(o, new THREE.Vector3(nn[0], nn[1], nn[2]).transformDirection(mesh.matrixWorld).negate());
        ray.near = 0; ray.far = 200 * U;
        const h = ray.intersectObject(mesh, false);
        if (h.length) {
          const q = mesh.worldToLocal(h[0].point.clone());
          pts.push([q.x, q.y, q.z]);
          nrms.push([nn[0], nn[1], nn[2]]);
        }
      }
    }
    for (let i = 0; i < pts.length; i++) if (!nrms[i]) nrms[i] = nrms[i - 1] || [0, 0, 1];
    if (pts.length >= 2) { pts.nrms = nrms; return pts; }
    return [];
  }

  /* Сгущение вдоль полосы делением РЁБЕР (бисекция), а не вставкой точки внутрь
     грани: так треугольники остаются ровными, а не превращаются в осколки.
     Ступенями: сначала широкая и грубая зона, потом узкая и мелкая — иначе на
     краю полосы остаются длинные «веера» из больших граней и кромка рвётся. */
  function refineBand(pts, r, spacing, budget = 14000, opts = {}) {
    /* Первая ступень должна ДОТЯНУТЬСЯ до полосы: если сетка крупнее полосы
       (плита 8 мм, а желоб 1 мм), рёбра вообще не попадают в отбор, и борозда
       молча не делается. Поэтому грубая ступень шире местного ребра. */
    let eMax = spacing * 4;
    {
      let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
      for (const q of pts) {
        if (q[0] < bx0) bx0 = q[0]; if (q[0] > bx1) bx1 = q[0];
        if (q[1] < by0) by0 = q[1]; if (q[1] > by1) by1 = q[1];
        if (q[2] < bz0) bz0 = q[2]; if (q[2] > bz1) bz1 = q[2];
      }
      const pad = r * 6 + 4;
      for (let i = 0; i < liveIndex.length; i += 3) {
        const a = liveIndex[i], b = liveIndex[i + 1], c = liveIndex[i + 2];
        const inside = (v) => src[v * 3] >= bx0 - pad && src[v * 3] <= bx1 + pad &&
          src[v * 3 + 1] >= by0 - pad && src[v * 3 + 1] <= by1 + pad &&
          src[v * 3 + 2] >= bz0 - pad && src[v * 3 + 2] <= bz1 + pad;
        if (!inside(a) || !inside(b) || !inside(c)) continue;
        const e = (i1, i2) => Math.hypot(src[i1 * 3] - src[i2 * 3], src[i1 * 3 + 1] - src[i2 * 3 + 1],
                                         src[i1 * 3 + 2] - src[i2 * 3 + 2]);
        const m = Math.max(e(a, b), e(b, c), e(c, a));
        if (m > eMax) eMax = m;
      }
    }
    /* Длинное ребро в стороне от полосы (решётка, арка, внутренности бампера)
       не должно растягивать грубую ступень на пол-кузова: иначе сгущение
       переделывает поверхность далеко от канала, и затенение «плывёт» —
       на кузове это выглядело как вмятина в 10 мм вокруг желоба 4 мм. */
    /* r — радиус желоба: кромку режем по нему во всех ступенях, а отбор делаем
       шире и грубее к краю, чтобы не было «вееров» из больших граней.
       Ступени НЕ уже 3.2r: если сетка крупнее полосы (плита 8 мм, желоб 1 мм),
       грубая ступень должна дотянуться до рёбер, иначе борозда молча не
       делается — проверено стендом «борозда/плоскость 8мм». */
    /* Ступени держим у полосы (не шире 2r). Грубая сетка не страдает: бокс в
       bandPass расширен на длину ребра, поэтому ребро, ПЕРЕСЕКАЮЩЕЕ полосу,
       делится в любой ступени, даже если оба его конца далеко от пути.
       Раньше ступени были шириной 3.2r — на изогнутой панели это дробило
       длинные рёбра в 7 мм от канала, и вместо канала получалась широкая
       мятая вмятина. */
    /* Ступени — «воронка» от 3 шагов каната к каналу: если сгущение обрывается
       у кромки, крупная грань соединяет узел в стенке канала с узлом в 4 мм от
       него, и затенение рисует «лепестки» — самое заметное, что было в первом
       варианте прожига. Теперь размер грани спадает плавно. */
    const stages = [
      { r: r * 3.4, s: Math.max(spacing * 6, eMax / 2) },
      { r: r * 2.7, s: Math.max(spacing * 4.5, eMax / 4) },
      { r: r * 2.1, s: spacing * 3.5 },
      { r: r * 1.55, s: spacing * 2.2 },
      { r: r * 1.05, s: spacing },
    ];
    let total = 0;
    const padE = Math.min(Math.max(eMax, spacing * 4), r * 6);
    for (const st of stages) {
      if (total >= budget) break;
      total += bandPass(pts, st.r, st.s, budget - total, r, st.r + padE);
    }
    /* доп. проходы «до отказа»: полоса в канале должна стать ровной сеткой,
       иначе вдавливание идёт по разным по длине граням и появляются заломы */
    for (let e = 0; e < (opts.extraPass || 0) && total < budget; e++) {
      const add = bandPass(pts, r * 1.02, spacing, budget - total, r, r * 1.02 + padE);
      total += add;
      if (!add) break;
    }
    return total;
  }

  function bandPass(pts, r, spacing, room, rimR = null, pad = null) {
    const s2 = spacing * spacing, r2 = r * r;
    const rr2 = (rimR || r) * (rimR || r);
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
    for (const q of pts) {
      if (q[0] < bx0) bx0 = q[0]; if (q[0] > bx1) bx1 = q[0];
      if (q[1] < by0) by0 = q[1]; if (q[1] > by1) by1 = q[1];
      if (q[2] < bz0) bz0 = q[2]; if (q[2] > bz1) bz1 = q[2];
    }
    const padV = pad || r + 2;         // с запасом на длину ребра (см. refineBand)
    const far = (p) => p[0] < bx0 - padV || p[0] > bx1 + padV || p[1] < by0 - padV ||
      p[1] > by1 + padV || p[2] < bz0 - padV || p[2] > bz1 + padV;
    const pt = (i) => [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
    const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

    let total = 0;
    for (let pass = 0; pass < 6 && total < room; pass++) {
      /* 1) какие рёбра делим: внутри полосы — по длине, на кромке — в точке
            касания (даёт ровный край желоба) */
      const cuts = new Map();               // key → [x,y,z] новой вершины
      /* ключ по каноническим узлам: швы 3MF/GLB иначе делятся дважды */
      const keyOf = (a, b) => { const ca = canon[a], cb = canon[b]; return ca < cb ? ca * 1e6 + cb : cb * 1e6 + ca; };
      /* точки разрезов не должны совпадать с соседними — иначе нулевые рёбра */
      const cellC = 0.25;
      const clashD = 0.08;
      const cGrid = new Map();
      const cKey = (p) => `${Math.round(p[0] / cellC)}|${Math.round(p[1] / cellC)}|${Math.round(p[2] / cellC)}`;
      const clashC = (p) => {
        const cx = Math.round(p[0] / cellC), cy = Math.round(p[1] / cellC), cz = Math.round(p[2] / cellC);
        for (let d = -1; d <= 1; d++) for (let e = -1; e <= 1; e++) for (let f2 = -1; f2 <= 1; f2++) {
          const e2 = cGrid.get(`${cx + d}|${cy + e}|${cz + f2}`);
          if (!e2) continue;
          for (const q of e2) if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < clashD) return true;
        }
        return false;
      };
      const takeC = (p) => { const k = cKey(p); const e = cGrid.get(k); if (e) e.push(p); else cGrid.set(k, [p]); };
      const mark = (ia, ib) => {
        const k = keyOf(ia, ib);
        if (cuts.has(k)) return;
        const A = pt(ia), B = pt(ib);
        if (far(A) && far(B)) return;
        const da = distToPath(pts, A), db = distToPath(pts, B);
        /* ребро может целиком лежать СНАРУЖИ полосы, но пересекать её
           (крупная грань поперёк желоба): смотрим расстояние от середины
           и от четвертей ребра до пути */
        if (da > r2 && db > r2) {
          let near = Infinity;
          for (const t of [0.5, 0.25, 0.75, 0.125, 0.375, 0.625, 0.875]) {
            const q = distToPath(pts, lerp3(A, B, t));
            if (q < near) near = q;
            if (near <= r2) break;
          }
          if (near > r2) return;                            // ребро далеко от полосы
        }
        const rimA = da <= rr2, rimB = db <= rr2;          // кромка желоба
        const inA = da <= r2, inB = db <= r2;              // полоса отбора (шире)
        const len2 = (B[0] - A[0]) ** 2 + (B[1] - A[1]) ** 2 + (B[2] - A[2]) ** 2;
        /* 1) ребро пересекает кромку — режем ровно в точке касания: кромка
              становится линией рёбер, а не рваной границей */
        if (rimA !== rimB) {
          if (len2 <= s2 * 4) return;                     // у кромки уже мелко
          /* Кромку режем ПОСЕРЕДИНЕ ребра, а не в точке касания: бисекция
             ставила точку на самую кромку, и там вырастала стена из тонких
             «игл» — в затенении это выглядело как мятая бумага. */
          let lo = 0, hi = 1;
          for (let it = 0; it < 14; it++) {
            const m = (lo + hi) / 2;
            if (distToPath(pts, lerp3(A, B, m)) <= rr2) lo = m; else hi = m;
          }
          const cut = lerp3(A, B, (lo + hi) / 2);
          const guard = 0.12;
          if (Math.min(Math.hypot(cut[0] - A[0], cut[1] - A[1], cut[2] - A[2]),
                       Math.hypot(cut[0] - B[0], cut[1] - B[1], cut[2] - B[2])) < guard) return;
          if (clashC(cut)) return;
          takeC(cut); cuts.set(k, cut);
          return;
        }
        /* 2) ребро целиком в полосе (внутри кромки или в пояске вокруг неё) —
              делим, пока оно длиннее шага: и дно, и поясок становятся мелкими */
        if (len2 <= s2) return;
        /* конец снаружи, но ребро пересекает полосу — режем середину, пока
           ребро не станет короче шага (иначе на крупной сетке полоса не
           наполняется и борозда не делается вовсе) */
        const p = lerp3(A, B, 0.5);
        if (!inA || !inB) {
          if (distToPath(pts, p) > r2) return;
        }
        if (clashC(p)) return;
        takeC(p); cuts.set(k, p);
      };
      /* Красное деление: грань, которая заметно крупнее шага, но задевает
         полосу, делим ЦЕЛИКОМ (три середины), а не одно ребро. Иначе из грани
         18×18 мм получался «лепесток» 18×0.5 мм — он и рисовал мятые тени
         вокруг канала на крупной панели кузова. */
      const cutMid = (ia, ib) => {
        const k = keyOf(ia, ib);
        if (cuts.has(k)) return;
        const A = pt(ia), B = pt(ib);
        const len2 = (B[0] - A[0]) ** 2 + (B[1] - A[1]) ** 2 + (B[2] - A[2]) ** 2;
        if (len2 <= s2) return;
        const p = lerp3(A, B, 0.5);
        if (far(p) || clashC(p)) return;
        takeC(p); cuts.set(k, p);
      };
      const bigFace = opts.red ? s2 * 36 : Infinity;              // сторона больше 6 шагов
      const nf0 = liveIndex.length / 3;
      for (let f = 0; f < nf0; f++) {
        const b3 = f * 3;
        const i0 = liveIndex[b3], i1 = liveIndex[b3 + 1], i2 = liveIndex[b3 + 2];
        const A0 = pt(i0), A1 = pt(i1), A2 = pt(i2);
        const e2 = (a, b) => (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2;
        if (Math.max(e2(A0, A1), e2(A1, A2), e2(A2, A0)) > bigFace) {
          const c = [(A0[0] + A1[0] + A2[0]) / 3, (A0[1] + A1[1] + A2[1]) / 3, (A0[2] + A1[2] + A2[2]) / 3];
          if (distToPath(pts, c) <= (r * 1.8) * (r * 1.8)) {
            cutMid(i0, i1); cutMid(i1, i2); cutMid(i2, i0);
            continue;                             // этого прохода грани хватит
          }
        }
        mark(i0, i1);
        mark(i1, i2);
        mark(i2, i0);
      }
      if (!cuts.size) break;
      /* бюджет: если рёбер больше, чем осталось, берём самые короткие ребра
         в полосе (они держат кромку) — остальное подождёт до следующего захода */
      const keys = [...cuts.keys()];
      if (keys.length > room - total) break;   // целиком проход или никак
      const mid = new Map();                // key → файловый индекс новой вершины
      const out = [];
      for (const k of keys) { mid.set(k, count + out.length); out.push(cuts.get(k)); }
      if (!out.length) break;

      /* 2) новые вершины и индекс — одним пакетом */
      const kNew = out.length;
      const newSrc = new Float32Array((count + kNew) * 3);
      newSrc.set(src);
      const newCol = new Float32Array((count + kNew) * 3).fill(1);
      newCol.set(col);
      const node0 = vk;
      resizeNodeArrays(vk + kNew);
      const nc2 = new Int32Array(count + kNew);
      nc2.set(canon);
      const nr2 = new Int32Array(vk + kNew);
      nr2.set(topo.rep);
      for (let i = 0; i < kNew; i++) {
        const file = count + i, node = node0 + i;
        newSrc[file * 3] = out[i][0]; newSrc[file * 3 + 1] = out[i][1]; newSrc[file * 3 + 2] = out[i][2];
        nc2[file] = node; nr2[node] = file;
        pos[node * 3] = pos0[node * 3] = out[i][0];
        pos[node * 3 + 1] = pos0[node * 3 + 1] = out[i][1];
        pos[node * 3 + 2] = pos0[node * 3 + 2] = out[i][2];
        added[node] = 1;
      }
      count += kNew; vk += kNew;
      col = newCol;
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));

      const ni = new Int32Array(liveIndex.length + 3 * kNew * 2);
      let w = 0;
      const push = (a, b, c) => { ni[w++] = a; ni[w++] = b; ni[w++] = c; };
      for (let f = 0; f < nf0; f++) {
        const b3 = f * 3;
        const i0 = liveIndex[b3], i1 = liveIndex[b3 + 1], i2 = liveIndex[b3 + 2];
        const m01 = mid.get(keyOf(i0, i1)), m12 = mid.get(keyOf(i1, i2)), m20 = mid.get(keyOf(i2, i0));
        const n = (m01 !== undefined ? 1 : 0) + (m12 !== undefined ? 1 : 0) + (m20 !== undefined ? 1 : 0);
        if (n === 0) { push(i0, i1, i2); continue; }
        if (n === 3) {
          push(i0, m01, m20); push(i1, m12, m01); push(i2, m20, m12); push(m01, m12, m20);
          continue;
        }
        if (n === 1) {
          if (m01 !== undefined) { push(i0, m01, i2); push(m01, i1, i2); }
          else if (m12 !== undefined) { push(i1, m12, i0); push(m12, i2, i0); }
          else { push(i2, m20, i1); push(m20, i0, i1); }
          continue;
        }
        /* два ребра: отрезаем угол у общей вершины */
        if (m01 !== undefined && m12 !== undefined) {           // общая i1
          push(i1, m12, m01); push(i0, m01, m12); push(i0, m12, i2);
        } else if (m12 !== undefined && m20 !== undefined) {     // общая i2
          push(i2, m20, m12); push(i1, m12, m20); push(i1, m20, i0);
        } else {                                                 // общая i0
          push(i0, m01, m20); push(i2, m20, m01); push(i2, m01, i1);
        }
      }
      total += kNew;
      topo.canon = nc2; topo.rep = nr2; topo.vk = vk; topo.count = count; topo.pos0 = pos0;
      canon = nc2;
      applySrc(newSrc);
      setIndex(ni.subarray(0, w));
      topoDirty = true; nrm = null;
    }
    return total;
  }


  /* ---------- сгущение под кистью (dyntopo «по-простому») ----------
     Узкое место всех кистей: кисть меньше грани двигает одну точку и получается
     «шип» вместо купола. Поэтому перед правкой пятно кисти сгущается делением
     самых ДЛИННЫХ рёбер треугольника (бисекция Ривары): режем не короткое ребро,
     пока рядом длинное, иначе рядом навсегда остаются тонкие треугольники.
     Позиции и индексы вставляются пакетом, как в полосе борозды. */
  function refineSphere(c, R, target, budget = 4000, inRegion = null) {
    const R2 = R * R, s2 = target * target;
    const distC = (p) => Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]);
    const pt = (i) => [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
    const len2 = (A, B) => (B[0] - A[0]) ** 2 + (B[1] - A[1]) ** 2 + (B[2] - A[2]) ** 2;
    let total = 0;
    /* Каждый проход — полный обход граней (122 000 на кузове). Восемь проходов
       давали 700 мс; бисекция Ривары делит ребро вдвое, так что трёх проходов
       хватает (4 мм → 0.5 мм). */
    for (let pass = 0; pass < 3 && total < budget; pass++) {
      const cuts = new Map();
      /* ключ ребра — по КАНОНИЧЕСКИМ узлам: в 3MF/GLB вершины на швах
         размножены, и одно и то же ребро иначе выглядит как два разных —
         сетка рвётся трещиной (T-стык) и грани «выворачиваются». */
      const keyOf = (a, b) => { const ca = canon[a], cb = canon[b]; return ca < cb ? ca * 1e6 + cb : cb * 1e6 + ca; };
      const cellC = 0.25 * Math.max(1, target / 1);
      const cGrid = new Map();
      const cKey = (p) => `${Math.round(p[0] / cellC)}|${Math.round(p[1] / cellC)}|${Math.round(p[2] / cellC)}`;
      const clashC = (p) => {
        const cx = Math.round(p[0] / cellC), cy = Math.round(p[1] / cellC), cz = Math.round(p[2] / cellC);
        for (let d = -1; d <= 1; d++) for (let e = -1; e <= 1; e++) for (let f2 = -1; f2 <= 1; f2++) {
          const e2 = cGrid.get(`${cx + d}|${cy + e}|${cz + f2}`);
          if (!e2) continue;
          for (const q of e2) if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < target * 0.35) return true;
        }
        return false;
      };
      const takeC = (p) => { const k = cKey(p); const e = cGrid.get(k); if (e) e.push(p); else cGrid.set(k, [p]); };
      const regCut = new Set();
      const mark = (ia, ib) => {
        const k = keyOf(ia, ib);
        if (cuts.has(k)) return;
        const A = pt(ia), B = pt(ib);
        /* ребро берём, если оно задевает пятно кисти */
        const dA = distC(A), dB = distC(B);
        if (dA > R && dB > R) return;
        /* Шаг РАСТЁТ к краю пятна (graded refinement из Blender dyntopo):
           в центре режем до target, у края допускаем до 3×target. Резкая
           граница «мелко | крупно» давала длинные тонкие треугольники —
           минимальный угол падал до 2.7°. */
        const dm = Math.min(dA, dB);
        const grow = 1 + 2 * Math.min(1, dm / R);
        if (len2(A, B) <= s2 * grow * grow) return;   // уже мелко
        if (dead[canon[ia]] || dead[canon[ib]]) return; // ластик уже пометил
        const p = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2];
        if (clashC(p)) return;
        takeC(p); cuts.set(k, p);
        /* узел попадёт в закраску, только если оба конца ребра были в ней */
        if (inRegion && inRegion(ia, ib)) regCut.add(k);
      };
      const nf0 = liveIndex.length / 3;
      for (let f = 0; f < nf0; f++) {
        const b3 = f * 3;
        const i0 = liveIndex[b3], i1 = liveIndex[b3 + 1], i2 = liveIndex[b3 + 2];
        const P0 = pt(i0), P1 = pt(i1), P2 = pt(i2);
        /* грань не задевает пятно — пропускаем */
        const dmin = Math.min(distC(P0), distC(P1), distC(P2));
        if (dmin > R + Math.sqrt(Math.max(len2(P0, P1), len2(P1, P2), len2(P2, P0)))) continue;
        /* режем САМОЕ ДЛИННОЕ ребро грани (правило Ривары) */
        const e01 = len2(P0, P1), e12 = len2(P1, P2), e20 = len2(P2, P0);
        if (e01 >= e12 && e01 >= e20) mark(i0, i1);
        else if (e12 >= e20) mark(i1, i2);
        else mark(i2, i0);
      }
      if (!cuts.size) break;
      const keys = [...cuts.keys()];
      if (keys.length > budget - total) break;
      const mid = new Map();
      const out = [];
      for (const k of keys) { mid.set(k, count + out.length); out.push(cuts.get(k)); }
      const kNew = out.length;
      const newSrc = new Float32Array((count + kNew) * 3);
      newSrc.set(src);
      const newCol = new Float32Array((count + kNew) * 3).fill(1);
      newCol.set(col);
      const node0 = vk;
      resizeNodeArrays(vk + kNew);
      const nc2 = new Int32Array(count + kNew); nc2.set(canon);
      const nr2 = new Int32Array(vk + kNew); nr2.set(topo.rep);
      for (let i = 0; i < kNew; i++) {
        const file = count + i, node = node0 + i;
        newSrc[file * 3] = out[i][0]; newSrc[file * 3 + 1] = out[i][1]; newSrc[file * 3 + 2] = out[i][2];
        nc2[file] = node; nr2[node] = file;
        pos[node * 3] = pos0[node * 3] = out[i][0];
        pos[node * 3 + 1] = pos0[node * 3 + 1] = out[i][1];
        pos[node * 3 + 2] = pos0[node * 3 + 2] = out[i][2];
        added[node] = 1;
        if (inRegion && regCut.has(keys[i])) { reg[node] = 1; regionN++; }
      }
      count += kNew; vk += kNew;
      col = newCol;
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const ni = new Int32Array(liveIndex.length + 3 * kNew * 2);
      let w = 0;
      const push = (a, b, c2) => { ni[w++] = a; ni[w++] = b; ni[w++] = c2; };
      for (let f = 0; f < nf0; f++) {
        const b3 = f * 3;
        const i0 = liveIndex[b3], i1 = liveIndex[b3 + 1], i2 = liveIndex[b3 + 2];
        const m01 = mid.get(keyOf(i0, i1)), m12 = mid.get(keyOf(i1, i2)), m20 = mid.get(keyOf(i2, i0));
        const n = (m01 !== undefined ? 1 : 0) + (m12 !== undefined ? 1 : 0) + (m20 !== undefined ? 1 : 0);
        if (n === 0) { push(i0, i1, i2); continue; }
        if (n === 3) { push(i0, m01, m20); push(i1, m12, m01); push(i2, m20, m12); push(m01, m12, m20); continue; }
        if (n === 1) {
          if (m01 !== undefined) { push(i0, m01, i2); push(m01, i1, i2); }
          else if (m12 !== undefined) { push(i1, m12, i0); push(m12, i2, i0); }
          else { push(i2, m20, i1); push(m20, i0, i1); }
          continue;
        }
        if (m01 !== undefined && m12 !== undefined) { push(i1, m12, m01); push(i0, m01, m12); push(i0, m12, i2); }
        else if (m12 !== undefined && m20 !== undefined) { push(i2, m20, m12); push(i1, m12, m20); push(i1, m20, i0); }
        else { push(i0, m01, m20); push(i2, m20, m01); push(i2, m01, i1); }
      }
      total += kNew;
      topo.canon = nc2; topo.rep = nr2; topo.vk = vk; topo.count = count; topo.pos0 = pos0;
      canon = nc2;
      applySrc(newSrc);
      setIndex(ni.subarray(0, w));
      topoDirty = true; nrm = null;
    }
    return total;
  }

  /** Прорезать канал вдоль пути: сгустить полосу и вдавить профиль.
      Один и тот же резец нужен «Борозде» (путь — прямая между нажатием и
      отпусканием) и «Канату» (путь произвольной формы, привязанный к граням).
      path.nrms — нормали поверхности вдоль пути: всё сечение едет в одну сторону,
      как настоящий резец. hw — полуширина, depth — глубина в центре. */
  function carvePath(path, hw, depth, opts = {}) {
    const t0 = performance.now();
    /* 1) новые точки: густота по шагу, мелкому относительно ширины желоба */
    const sp = Math.max(0.16 * U, hw / (opts.spd || 3.5));   // шаг сгущения
    const added = refineBand(path, hw, sp, opts.limit || 14000, opts);
    ensureTopo();
    paintMarks();
    flush();
    /* «мелкие» узлы: у всех граней вокруг ребро не длиннее 2.2 шага. Вдавливаем
       только их — тогда на грубой сетке не появляются складки из больших граней. */
    const fineEdge2 = (2.2 * sp) * (2.2 * sp);
    const fine = new Uint8Array(vk);
    for (let i = 0; i < liveIndex.length; i += 3) {
      const a = liveIndex[i], b = liveIndex[i + 1], c = liveIndex[i + 2];
      const e = (i1, i2) => (src[i1 * 3] - src[i2 * 3]) ** 2 + (src[i1 * 3 + 1] - src[i2 * 3 + 1]) ** 2 +
        (src[i1 * 3 + 2] - src[i2 * 3 + 2]) ** 2;
      if (Math.max(e(a, b), e(b, c), e(c, a)) > fineEdge2) continue;
      fine[a] = 1; fine[b] = 1; fine[c] = 1;
    }
    const tRefine = performance.now();

    /* 2) вдавливание ровно по полосе. Маска «лицевых» граней здесь вредна:
       полоса уже приклеена к поверхности лучом снаружи, а из-за наклона борта
       половина желоба оказывалась «отвёрнутой» и не вдавливалась. */
    const nv = getNormals();
    const pn = path.nrms || null;      // нормали поверхности вдоль пути
    const pre = Float32Array.from(pos);
    const pressed = [];
    let moved = 0, maxd = 0, skipped = 0;
    /* Отступ бокса — от полосы, а не «2 единицы»: при широком канале (канат
       ⌀5 мм) узлы у самой кромки оказывались за боксом и оставались на месте —
       стенка канала получалась обрывом. */
    const pad = hw * 1.2 + 2 * sp;
    const bx0 = Math.min(...path.map(q => q[0])) - pad, bx1 = Math.max(...path.map(q => q[0])) + pad;
    const by0 = Math.min(...path.map(q => q[1])) - pad, by1 = Math.max(...path.map(q => q[1])) + pad;
    const bz0 = Math.min(...path.map(q => q[2])) - pad, bz1 = Math.max(...path.map(q => q[2])) + pad;
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      const px = pos[o], py = pos[o + 1], pz = pos[o + 2];
      if (px < bx0 || px > bx1 || py < by0 || py > by1 || pz < bz0 || pz > bz1) continue;
      const pr = pathProj(path, [px, py, pz]);
      if (pr.beyond !== 0) continue;        // торцы желоба плоские: за торцом не режем
      const d2 = pr.lat * pr.lat;
      if (pr.lat > hw) continue;
      /* Кто вдавливается: глубоко внутри полосы — всегда (там сгущение уже
         довело сетку), у самой кромки — только мелкие грани. Раньше требовали
         «мелких» ВЕЗДЕ, а грань на кромке всегда имеет ребро наружу — и на
         грубой сетке не вдавливалось ни одного узла (глубина 0). */
      if (!fine[v] && pr.lat > hw * 0.94) continue;
      /* Профиль — ПОЛОВИНА ЦИЛИНДРА: сечение канавки это полукруг радиуса hw,
         вдавленный на глубину depth (depth = hw — ровно половина цилиндра).
         У кромки глубина плавно уходит в ноль, край получается чистым. */
      const u = Math.sqrt(d2) / hw;
      let f = Math.sqrt(Math.max(0, 1 - u * u));
      /* последние 18 % радиуса — мягкий вход: стенка полуцилиндра у кромки
         вертикальная, и на гранях 0.2 мм кромка выглядела рваной */
      if (u > 0.93) { const q = (u - 0.93) / 0.07; f *= 1 - q * q * (3 - 2 * q); }
      const s = depth * f * (opts.sign || -1);   // sign −1: вдавить, +1: поднять
      if (s === 0) continue;
      /* Вдавливаем не по «своей» нормали узла, а по нормали поверхности в этой
         точке пути: всё сечение едет в одну сторону, как настоящий резец —
         иначе соседние узлы идут в разные стороны и появляется «рябь». */
      let ex = nv[o], ey = nv[o + 1], ez = nv[o + 2];
      if (pn && pn[pr.seg] && pn[pr.seg + 1]) {
        const A2 = pn[pr.seg], B2 = pn[pr.seg + 1], t2 = pr.t || 0;
        ex = A2[0] + (B2[0] - A2[0]) * t2;
        ey = A2[1] + (B2[1] - A2[1]) * t2;
        ez = A2[2] + (B2[2] - A2[2]) * t2;
        const le = Math.hypot(ex, ey, ez) || 1;
        ex /= le; ey /= le; ez /= le;
      }
      /* Полоса одной поверхности: если узел лежит в стороне от плоскости кожи
         (другая панель за уступом, изнанка), его не трогаем. Без этого ребро
         «перетекало» через край панели: за уступом высотой 10 мм поверхность
         поднималась на 11 мм вместо 2.5 — проверено стендом rope_half. */
      if (opts.slab && pn) {
        const A3 = path[pr.seg], B3 = path[pr.seg + 1], t3 = pr.t || 0;
        const qx = px - (A3[0] + (B3[0] - A3[0]) * t3);
        const qy = py - (A3[1] + (B3[1] - A3[1]) * t3);
        const qz = pz - (A3[2] + (B3[2] - A3[2]) * t3);
        if (Math.abs(qx * ex + qy * ey + qz * ez) > opts.slab) { skipped++; continue; }
      }
      /* Только «своя» сторона: узел, у которого нормаль смотрит против нормали
         пути, — это обратная стенка панели. Раньше её тоже вдавливало, и на
         тонком кузове она протыкала наружную стенку: на месте канала получался
         кратер с видимой изнанкой (борозда «насквозь»). */
      const nl = Math.hypot(nv[o], nv[o + 1], nv[o + 2]) || 1;
      if ((nv[o] * ex + nv[o + 1] * ey + nv[o + 2] * ez) / nl < (opts.minDot || 0.15)) { skipped++; continue; }
      pos[o] += ex * s;
      pos[o + 1] += ey * s;
      pos[o + 2] += ez * s;
      if (opts.snap) pressed.push({ v, s, ex, ey, ez });
      moved++; if (Math.abs(s) > maxd) maxd = Math.abs(s);
    }
    /* 2b) страховка от складок: если грань вывернулась или сжалась в иголку —
       подтягиваем её узлы назад (на грубой сетке это единственное, что мешает
       «сложить» панель вокруг желоба) */
    if (moved) clampFlips(pos, pre, topo.tris, 0.05, 6, 0.25);
    /* 3) разгладить поясок вокруг желоба: мелкие грани на неровной панели дают
       «рябь» в затенении. Двигаем только узлы у кромки (дна не касаемся) и только
       в касательной плоскости — глубина и форма желоба не меняются. */
    {
      const neigh = new Map();
      for (let i = 0; i < liveIndex.length; i += 3) {
        const a = liveIndex[i], b = liveIndex[i + 1], c = liveIndex[i + 2];
        const add = (x, y) => { const e = neigh.get(x); if (e) e.push(y); else neigh.set(x, [y]); };
        add(a, b); add(a, c); add(b, a); add(b, c); add(c, a); add(c, b);
      }
      const ring = [];
      const lim = 2.5 * sp;                        // сосед не дальше этого — иначе это край
      for (const [v, ns] of neigh) {
        if (!fine[v]) continue;
        const o = v * 3;
        const d = Math.sqrt(distToPath(path, [pos[o], pos[o + 1], pos[o + 2]]));
        if (d < hw * 0.55 || d > hw * 1.5) continue;      // дно и внешняя полоса
        if (ns.length < 3 || ns.length > 12) continue;
        let ok = true;
        for (const u of ns) {
          if (!fine[u] || Math.hypot(pos[u * 3] - pos[o], pos[u * 3 + 1] - pos[o + 1],
                                     pos[u * 3 + 2] - pos[o + 2]) > lim) { ok = false; break; }
        }
        if (!ok) continue;
        ring.push([v, ns]);
      }
      for (let it = 0; it < (opts.ringIters || 2); it++) {
        for (const [v, ns] of ring) {
          const o = v * 3;
          let cx = 0, cy = 0, cz = 0;
          for (const u of ns) { cx += pos[u * 3]; cy += pos[u * 3 + 1]; cz += pos[u * 3 + 2]; }
          const k = ns.length || 1;
          const dx = cx / k - pos[o], dy = cy / k - pos[o + 1], dz = cz / k - pos[o + 2];
          const nn = nv[o] * dx + nv[o + 1] * dy + nv[o + 2] * dz;   // нормальную часть убираем
          /* сдвиг не больше четверти шага — иначе сетку «поведёт» */
          const mvx = dx - nv[o] * nn, mvy = dy - nv[o + 1] * nn, mvz = dz - nv[o + 2] * nn;
          const ml = Math.hypot(mvx, mvy, mvz);
          const sc = ml > 1e-9 ? Math.min(0.5, 0.15 * sp / ml) : 0;
          pos[o] += sc * mvx; pos[o + 1] += sc * mvy; pos[o + 2] += sc * mvz;
        }
      }
    }
    /* 3b) посадка глубины: каждый вдавленный узел ставится ровно на профиль
       (s вдоль нормали пути от своего исходного места). Сетка после сгущения
       неравномерная — без этой посадки дно канала «гуляет» на доли шага и
       выглядит заломами. */
    if (opts.snap && pressed.length) {
      for (const q of pressed) {
        const o = q.v * 3;
        const meas = (pos[o] - pre[o]) * q.ex + (pos[o + 1] - pre[o + 1]) * q.ey +
          (pos[o + 2] - pre[o + 2]) * q.ez;
        const corr = q.s - meas;
        if (corr === 0) continue;
        pos[o] += q.ex * corr; pos[o + 1] += q.ey * corr; pos[o + 2] += q.ez * corr;
      }
    }

    /* 4) страховка: если какая-то грань всё же выродилась в ноль (площадь ~0),
       сдвигаем одну её вершину на 0.002 единицы вдоль нормали. Топология не
       меняется, вода-тайт не ломается, а нулевых граней в отчёте не остаётся. */
    for (let i = 0; i < liveIndex.length; i += 3) {
      const a = liveIndex[i], b2 = liveIndex[i + 1], c2 = liveIndex[i + 2];
      if (!fine[a] && !fine[b2] && !fine[c2]) continue;
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const bx = pos[b2 * 3], by = pos[b2 * 3 + 1], bz = pos[b2 * 3 + 2];
      const cx = pos[c2 * 3], cy = pos[c2 * 3 + 1], cz = pos[c2 * 3 + 2];
      const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
      const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.hypot(nx, ny, nz) * 0.5 >= 1e-9) continue;
      pos[a * 3] += nv[a * 3] * 0.002;
      pos[a * 3 + 1] += nv[a * 3 + 1] * 0.002;
      pos[a * 3 + 2] += nv[a * 3 + 2] * 0.002;
    }
    nrm = null;
    flush();
    return {
      added, moved, maxd, skipped, pre, sp, hw, depth,
      secs: (performance.now() - t0) / 1000,
      tRefine: (tRefine - t0) / 1000,
      tPress: (performance.now() - tRefine) / 1000
    };
  }

  /* Сама борозда: путь по коже a→b → новые точки в полосе → вдавливание
     профилем «полуцилиндр вдоль пути». Ширина = ползунок «Ширина», глубина =
     «Глубина». Кузов вне полосы не двигается вовсе. */
  function makeGroove(a, b) {
    const hw = Math.max(brushR() * 0.5, 0.30 * U);          // полуширина желоба
    const t0 = performance.now();
    const path = surfacePath(a, b);
    const tPath = performance.now();
    if (path.length < 3) {
      syncInfo('борозда не сделана: линия не легла на кузов — протяните по поверхности');
      return null;
    }
    const L = pathLen(path);
    if (L < hw * 6) {
      syncInfo(`борозда короткая (${(L / U).toFixed(1)} мм) — протяните линию подлиннее`);
      return null;
    }
    /* Глубина в половину цилиндра: depth = hw даёт ровно половину окружности.
       Если ползунок больше полуширины — берём полуширину, иначе срез «съест» бока. */
    const depth = Math.min(depthD(), hw);
    const st = carvePath(path, hw, depth, { limit: 14000 });
    const secs = (performance.now() - t0) / 1000;
    grooveInfo = {
      a: a.slice(), b: b.slice(), path, len: L, width: hw * 2, depth: st.maxd,
      added: st.added, moved: st.moved, skipped: st.skipped, pre: st.pre,
      vertsAfter: vk, secs,
      tPath: (tPath - t0) / 1000, tRefine: st.tRefine, tPress: st.tPress
    };
    const half = Math.abs(depth - hw) < 1e-6;
    syncInfo(`борозда ${(L / U).toFixed(1)} мм: ширина ${(hw * 2 / U).toFixed(2)} мм, ` +
      `глубина ${(st.maxd / U).toFixed(2)} мм${half ? ' (полуцилиндр)' : ''} · ` +
      `новых точек ${st.added}, вдавлено ${st.moved} · ${secs.toFixed(2)} с`);
    return grooveInfo;
  }

  let grooveInfo = null;
  let grooveA = null, grooveB = null, grooveSnap = null;

  /* ---------- 8. Канат: привязка к граням → отдельный объект → прожиг ----------
     Канат прокладывают по поверхности: каждая точка пути — попадание луча в
     грань кузова, поэтому канат лежит точно по граням и повторяет все изгибы
     (нормаль грани задаёт «верх» сечения — канат не закручивается).

     По отпусканию кнопки канат становится ОТДЕЛЬНЫМ объектом сцены: у него своя
     геометрия-трубка, свой материал, своё имя («Канат 1»). Кузов при этом не
     меняется: канат лежит сверху и его можно убрать, не тронув модель.

     «🔥 Прожечь» прорезает в кузове канал ровно под форму каната: полуэллипс
     шириной 2R + 6 % и глубиной R (R — радиус каната). Канал получается
     полукруглым, как от раскалённого ножа, а канат садится в него вровень —
     верхняя половина остаётся снаружи. Кузов вне полосы не двигается. */
  let ropeWMM = 2.5;                      // радиус каната, мм
  const ROPE_SIDES = 10;                  // граней в сечении трубки
  const ropes = [];                       // готовые канаты (каждый — отдельный объект)
  let ropeSeq = 0;                        // нумерация канатов
  let ropeSel = -1;                       // выбранный канат
  let ropePts = null, ropeNrms = null;    // путь, который ведётся сейчас
  let ropePrev = null;                    // линия-превью под курсором
  let ropeQual = 2;                       // 1 черновая / 2 точная / 3 максимум полигонов
  let ropeMoveMode = false;               // «↔ Двигать»: тянуть канат по кузову
  let ropeDrag = null;                    // { rp, hit0, path0, nrms0, off0, y0, dist }
  let rope2Mode = false;                  // «② По 2 точкам»: два клика → канат по граням
  let rope2A = null;                      // первая точка пары
  let ropeEditMode = false;               // «✥ Правка»: тянуть конец (удлинить/укоротить) или часть
  let ropeEditDrag = null;                // { rp, kind, path0, nrms0, arc, sGrab, hit0 }
  let ropeHandles = null;                 // ручки выбранного каната (начало/середина/конец)
  const ropeR = () => ropeWMM * U;

  /** нормаль поверхности в точке попадания — «верх» сечения каната */
  function normalAt(p) {
    const v = nearestNode(p);
    if (v >= 0) {
      const nv = getNormals();
      const l = Math.hypot(nv[v * 3], nv[v * 3 + 1], nv[v * 3 + 2]);
      if (l > 1e-9) return [nv[v * 3] / l, nv[v * 3 + 1] / l, nv[v * 3 + 2] / l];
    }
    return [0, 1, 0];
  }

  /* объект каната живёт в той же системе координат, что и кузов: путь снят с
     его граней, поэтому копируем матрицу кузова, а не считаем заново */
  function attachToScene(obj) {
    const parent = mesh.parent || mesh;
    if (parent && parent.add) parent.add(obj);
    if (obj && obj.matrix && mesh.matrix && obj.matrix.copy) {
      obj.matrix.copy(mesh.matrix);
      obj.matrixAutoUpdate = false;
    }
    return obj;
  }
  function detachFromScene(obj) {
    if (!obj) return;
    const parent = mesh.parent || mesh;
    if (parent && parent.remove) parent.remove(obj);
    else if (parent && parent.children) {
      const i = parent.children.indexOf(obj);
      if (i >= 0) parent.children.splice(i, 1);
    }
    if (obj.geometry && obj.geometry.dispose) obj.geometry.dispose();
    if (obj.material && obj.material.dispose) obj.material.dispose();
  }

  /* --- превью: тонкая линия по центру будущего каната --- */
  function ropePreviewLine() {
    if (ropePrev) return ropePrev;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 6000), 3));
    if (g.setDrawRange) g.setDrawRange(0, 0);
    const m = new THREE.LineBasicMaterial({ color: 0xff8a1e });
    ropePrev = new THREE.Line(g, m);
    ropePrev.frustumCulled = false;
    ropePrev.name = 'канат (превью)';
    attachToScene(ropePrev);
    return ropePrev;
  }
  function ropePreviewDraw() {
    if (!ropePts) return;
    const ln = ropePreviewLine();
    const arr = ln.geometry.attributes.position.array;
    const n = Math.min(ropePts.length, arr.length / 3);
    const off = ropeR();
    for (let i = 0; i < n; i++) {
      arr[i * 3] = ropePts[i][0] + ropeNrms[i][0] * off;
      arr[i * 3 + 1] = ropePts[i][1] + ropeNrms[i][1] * off;
      arr[i * 3 + 2] = ropePts[i][2] + ropeNrms[i][2] * off;
    }
    ln.geometry.attributes.position.needsUpdate = true;
    if (ln.geometry.setDrawRange) ln.geometry.setDrawRange(0, n);
  }

  function ropeStart(clientX, clientY) {
    const p = hitPoint(clientX, clientY);
    if (!p) { syncInfo('нажмите на кузов — канат начинается с грани под курсором'); return false; }
    ropePts = [p];
    ropeNrms = [normalAt(p)];
    ropePreviewDraw();
    syncInfo(`канат: ведите по кузову, отпустите кнопку · радиус ${ropeWMM.toFixed(1)} мм`);
    return true;
  }
  function ropeAdd(clientX, clientY) {
    if (!ropePts) return;
    const p = hitPoint(clientX, clientY);
    if (!p) return;
    const last = ropePts[ropePts.length - 1];
    const step = Math.max(0.45 * ropeR(), 0.30 * U);
    if (Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < step) return;
    if (ropePts.length >= 5900) return;                  // превью-буфер на 6000 точек
    ropePts.push(p);
    ropeNrms.push(normalAt(p));
    ropePreviewDraw();
    syncInfo(`канат ${(pathLen(ropePts) / U).toFixed(1)} мм · точек ${ropePts.length} · ` +
      `радиус ${ropeWMM.toFixed(1)} мм — отпустите кнопку`);
  }
  /** отпускание: путь сглаживается, пересаживается на ровный шаг и становится объектом */
  function ropeFinish() {
    const pts = ropePts, nrs = ropeNrms;
    ropePts = null; ropeNrms = null;
    if (ropePrev) { detachFromScene(ropePrev); ropePrev = null; }
    if (!pts || pts.length < 3) {
      syncInfo('канат не сделан: протяните линию по кузову и отпустите кнопку');
      return null;
    }
    const R = ropeR();
    const step = Math.max(0.45 * R, 0.25 * U);
    const sm = smoothPath(pts, nrs, 2);                  // убираем дрожание луча
    /* и сразу снимаем излом по граням: на крупной сетке штрих идёт по хордам,
       и без этого канат выглядит «гранёным» ещё до «Выравнять».
       Окно 1.6 радиуса — «мягко»: замысел пользователя не съедаем,
       «⌐ Выровнять» потом может снять сильнее (окно 2 радиуса, 5 кругов) */
    let cur0 = { pts: sm.pts, nrms: sm.nrms }, w0 = 1.6 * R;
    for (let round = 0; round < 3; round++) {
      const pr0 = smoothProject(cur0.pts, cur0.nrms, w0);
      cur0 = resamplePath(pr0.pts, pr0.nrms, step);
      w0 *= 0.8;
    }
    /* прибивать путь точно к граням тут нельзя: прожиг режет кожу по
       расстоянию до пути, и путь, лежащий ровно на гранях, даёт вырожденные
       треугольники у кромки (проверено обходом кузова: «стекло» перестаёт
       сходиться). Полумиллиметра над кожей не видно, а рез чистый. */
    const rs = { pts: cur0.pts, nrms: cur0.nrms };
    const L = pathLen(rs.pts);
    if (L < 4 * R) {
      syncInfo(`канат короткий (${(L / U).toFixed(1)} мм при радиусе ${ropeWMM.toFixed(1)} мм) — протяните подлиннее`);
      return null;
    }
    const rp = newRope(rs.pts, rs.nrms, R);
    syncInfo(`канат «${rp.name}»: ${(L / U).toFixed(1)} мм, радиус ${ropeWMM.toFixed(1)} мм, ` +
      `точек ${rs.pts.length} — теперь это отдельный объект · «🔥 Прожечь» встроит его в кузов`);
    return rp;
  }

  function ropeMaterial() {
    const M = THREE.MeshStandardMaterial || THREE.MeshBasicMaterial;
    return new M({ color: 0x2b2c31, roughness: 0.72, metalness: 0.08 });
  }
  /** Трубка каната: пока канат утоплен в кузов — только его наружная часть,
      остальное не существует вовсе (см. arcTubeArrays). Приподняли выше
      радиуса — снова полная трубка, скрывать нечего. */
  function ropeTube(rp) {
    return rp.off < rp.radius * 0.999
      ? arcTubeArrays(rp.path, rp.nrms, rp.radius, ROPE_SIDES, rp.off)
      : tubeArrays(rp.path, rp.nrms, rp.radius, ROPE_SIDES, rp.off);
  }
  function buildRopeMesh(rp) {
    const t = ropeTube(rp);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(t.positions, 3));
    g.setIndex(new THREE.BufferAttribute(t.index, 1));
    if (g.computeVertexNormals) g.computeVertexNormals();
    if (g.computeBoundingSphere) g.computeBoundingSphere();
    const obj = new THREE.Mesh(g, ropeMaterial());
    obj.name = rp.name;
    obj.castShadow = true;
    obj.userData = { rope: rp.name, radiusMM: rp.radius / U, rings: t.rings, tris: t.index.length / 3 };
    rp.tube = t;
    attachToScene(obj);
    return obj;
  }
  function tintRopes() {
    ropes.forEach((rp, i) => {
      const m = rp.mesh && rp.mesh.material;
      if (!m) return;
      const hex = i === ropeSel ? 0xff7a18 : 0x2b2c31;
      if (m.color && typeof m.color.setHex === 'function') m.color.setHex(hex);
      else m.color = hex;
      if (m.emissive && typeof m.emissive.setHex === 'function') m.emissive.setHex(i === ropeSel ? 0x2a1100 : 0x000000);
    });
  }
  function newRope(pts, nrms, R, off = 0) {
    const rp = { name: `Канат ${++ropeSeq}`, path: pts, nrms, radius: R, off, mesh: null, tube: null, burn: null,
      path0: pts.map(q => q.slice()), nrms0: nrms ? nrms.map(q => q.slice()) : null };
    rp.mesh = buildRopeMesh(rp);
    ropes.push(rp);
    ropeSel = ropes.length - 1;
    tintRopes();
    syncRopeRow();
    return rp;
  }
  function rebuildRope(rp) {
    const old = rp.mesh;
    rp.mesh = buildRopeMesh(rp);
    detachFromScene(old);
    tintRopes();
    updateRopeHandles();
  }
  function removeRope(i = ropeSel) {
    const rp = ropes[i];
    if (!rp) { syncInfo('канатов нет — сначала проведите канат по кузову'); return 0; }
    if (rp.absorbed) { syncInfo('канат уже впаян в кузов — убирайте его через Ctrl+Z, как обычную правку'); return ropes.filter(r => !r.absorbed).length; }
    detachFromScene(rp.mesh);
    ropes.splice(i, 1);
    ropeSel = ropes.length ? Math.min(i, ropes.length - 1) : -1;
    tintRopes();
    syncRopeRow();
    syncInfo(`канат «${rp.name}» убран из сцены — кузов не тронут`);
    return ropes.length;
  }
  function syncRopeRow() {
    const el = $('sc-ropeinfo');
    if (!el) return;
    const live = ropes.filter(r => !r.absorbed);
    if (!live.length) {
      el.textContent = ropes.length
        ? `канатов нет — все ${ropes.length} впаяны в кузов, ребро теперь часть модели`
        : 'канатов нет — проведите канат по кузову';
      return;
    }
    const rp = (ropes[ropeSel] && !ropes[ropeSel].absorbed ? ropes[ropeSel] : live[live.length - 1]);
    const L = pathLen(rp.path);
    updateRopeHandles();
    el.textContent = `канатов ${ropes.length} · «${rp.name}»: ${(L / U).toFixed(1)} мм, ` +
      `⌀${(rp.radius * 2 / U).toFixed(1)} мм · излом ${pathTurn(rp.path).toFixed(0)}°` +
      ` (макс ${pathKink(rp.path).toFixed(0)}°)` +
      (rp.burn ? ` · канал ${(rp.burn.depth / U).toFixed(2)} мм` : ' · канал не прожжён');
  }

  /* --- выравнивание и перемещение каната ---
     Канат ложится по граням, и если грани крупные, путь получается изломанным
     (по хордам граней). «Выровнять» сглаживает путь и снова привязывает его к
     кузову, «По прямой» ставит его по хорде между концами, «Двигать» тянет
     канат по поверхности мышью (Shift — приподнять/утопить). */

  /** привязать точки пути обратно к граням: луч вдоль нормали поверхности */
  /* Треугольники в окрестности пути: 110 тыс. граней кузова × сотни лучей —
     это секунды, поэтому сначала отбираем полосу вокруг каната (десятки
     миллисекунд), а лучи пускаем только по ней. */
  function trisNear(pts, pad) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      if (p[2] < z0) z0 = p[2]; if (p[2] > z1) z1 = p[2];
    }
    x0 -= pad; y0 -= pad; z0 -= pad; x1 += pad; y1 += pad; z1 += pad;
    const pos = mesh.geometry.attributes.position.array, idx = mesh.geometry.index.array;
    const out = [];
    const inBox = (i) => pos[i] >= x0 && pos[i] <= x1 && pos[i + 1] >= y0 && pos[i + 1] <= y1 && pos[i + 2] >= z0 && pos[i + 2] <= z1;
    for (let f = 0; f < idx.length; f += 3) {
      const a = idx[f] * 3, b = idx[f + 1] * 3, c = idx[f + 2] * 3;
      if (!inBox(a) || !inBox(b) || !inBox(c)) continue;
      out.push(pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2], pos[c], pos[c + 1], pos[c + 2]);
    }
    return Float64Array.from(out);
  }

  /* ближайшее попадание луча в набор треугольников (Мёллер–Трумберг) */
  function rayTris(T, f0, f1, f2, d0, d1, d2, maxT) {
    let best = -1;
    for (let i = 0; i < T.length; i += 9) {
      const ax = T[i], ay = T[i + 1], az = T[i + 2];
      const e1x = T[i + 3] - ax, e1y = T[i + 4] - ay, e1z = T[i + 5] - az;
      const e2x = T[i + 6] - ax, e2y = T[i + 7] - ay, e2z = T[i + 8] - az;
      const px = d1 * e2z - d2 * e2y, py = d2 * e2x - d0 * e2z, pz = d0 * e2y - d1 * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-12 && det < 1e-12) continue;
      const inv = 1 / det;
      const tx = f0 - ax, ty = f1 - ay, tz = f2 - az;
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const v = (d0 * qx + d1 * qy + d2 * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (t > 1e-6 && t < maxT && (best < 0 || t < best)) best = t;
    }
    return best;
  }

  /* ---------- канат как самостоятельный объект ----------

     Канат — не развёртка кузова, а свой объект: он лежит в пространстве, и его
     точки никто не обязан прибивать к граням. Нужно ровно одно: он не должен
     «проваливаться» внутрь кожи. Для этого ищем ближайшую грань и её нормаль
     (наружу — по обходу грани) и, если точка оказалась внутри или ниже
     разрешённой высоты, поднимаем её над этой гранью. Всё, что снаружи,
     остаётся ровно там, куда его поставили. */

  /** как trisNear, но вместе с номерами узлов: по ним видно, куда смотрит грань */
  function trisNearI(pts, pad) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      if (p[2] < z0) z0 = p[2]; if (p[2] > z1) z1 = p[2];
    }
    x0 -= pad; y0 -= pad; z0 -= pad; x1 += pad; y1 += pad; z1 += pad;
    const pos = mesh.geometry.attributes.position.array, idx = mesh.geometry.index.array;
    const T = [], I = [];
    const inBox = (i) => pos[i] >= x0 && pos[i] <= x1 && pos[i + 1] >= y0 && pos[i + 1] <= y1 && pos[i + 2] >= z0 && pos[i + 2] <= z1;
    for (let f = 0; f < idx.length; f += 3) {
      const va = idx[f], vb = idx[f + 1], vc = idx[f + 2];
      const a = va * 3, b = vb * 3, c = vc * 3;
      if (!inBox(a) || !inBox(b) || !inBox(c)) continue;
      T.push(pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2], pos[c], pos[c + 1], pos[c + 2]);
      I.push(va, vb, vc);
    }
    return { T: Float64Array.from(T), I };
  }

  /** ближайшая точка треугольника (Эрикссон, «Real-Time Collision Detection») */
  function closestOnTri(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, o) {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { o[0] = ax; o[1] = ay; o[2] = az; return; }
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { o[0] = bx; o[1] = by; o[2] = bz; return; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); o[0] = ax + abx * v; o[1] = ay + aby * v; o[2] = az + abz * v; return; }
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { o[0] = cx; o[1] = cy; o[2] = cz; return; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); o[0] = ax + acx * w; o[1] = ay + acy * w; o[2] = az + acz * w; return; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      o[0] = bx + (cx - bx) * w; o[1] = by + (cy - by) * w; o[2] = bz + (cz - bz) * w; return;
    }
    const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
    o[0] = ax + abx * v + acx * w; o[1] = ay + aby * v + acy * w; o[2] = az + abz * v + acz * w;
  }

  /** запрос «где ближайшая грань и с какой стороны точка» для набора точек */
  function surfNear(pts, pad) {
    const { T, I } = trisNearI(pts, pad);
    const o = [0, 0, 0];
    return function (p) {
      let bd = Infinity, bi = -1, cx = 0, cy = 0, cz = 0;
      for (let i = 0; i < T.length; i += 9) {
        closestOnTri(p[0], p[1], p[2], T[i], T[i + 1], T[i + 2], T[i + 3], T[i + 4], T[i + 5],
          T[i + 6], T[i + 7], T[i + 8], o);
        const dx = o[0] - p[0], dy = o[1] - p[1], dz = o[2] - p[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bd) { bd = d2; bi = i; cx = o[0]; cy = o[1]; cz = o[2]; }
      }
      if (bi < 0) return null;
      const ax = T[bi], ay = T[bi + 1], az = T[bi + 2];
      const e1x = T[bi + 3] - ax, e1y = T[bi + 4] - ay, e1z = T[bi + 5] - az;
      const e2x = T[bi + 6] - ax, e2y = T[bi + 7] - ay, e2z = T[bi + 8] - az;
      let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      /* обход граней кузова наружу — проверяем по нормалям узлов, на всякий случай */
      const nv = getNormals();
      const ja = I[(bi / 9) * 3] * 3, jb = I[(bi / 9) * 3 + 1] * 3, jc = I[(bi / 9) * 3 + 2] * 3;
      const ux = nv[ja] + nv[jb] + nv[jc], uy = nv[ja + 1] + nv[jb + 1] + nv[jc + 1], uz = nv[ja + 2] + nv[jb + 2] + nv[jc + 2];
      if (nx * ux + ny * uy + nz * uz < 0) { nx = -nx; ny = -ny; nz = -nz; }
      const s = (p[0] - cx) * nx + (p[1] - cy) * ny + (p[2] - cz) * nz;
      return { d: Math.sqrt(bd), s, x: cx, y: cy, z: cz, n: [nx, ny, nz] };
    };
  }

  /** держать канат снаружи кузова: поднять только те точки, что ушли внутрь.
      opts.sMin — минимальная высота над гранью, opts.keep — веса (0: не трогать) */
  function freeClamp(pts, nrms, opts = {}) {
    const outP = [], outN = [];
    if (!pts.length) return { pts: outP, nrms: outN };
    const R = ropeR();
    const sMin = opts.sMin == null ? Math.max(0.3 * R, 1e-4) : opts.sMin;
    const keep = opts.keep || null;
    const q = surfNear(pts, Math.max(8 * R, 2 * U));
    let inside = 0, moved = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const n0 = (nrms && nrms[i]) ? nrms[i].slice() : [0, 1, 0];
      if (keep && !(keep[i] > 0)) { outP.push(p.slice()); outN.push(n0); continue; }
      const h = q(p);
      if (!h) { outP.push(p.slice()); outN.push(n0); continue; }
      if (h.s < 0) inside++;
      if (h.s < sMin) {
        outP.push([h.x + h.n[0] * sMin, h.y + h.n[1] * sMin, h.z + h.n[2] * sMin]);
        outN.push(h.n.slice());
        moved++;
      } else {
        outP.push(p.slice());
        outN.push(h.n.slice());
      }
    }
    freeClamp.last = { inside, moved };
    return { pts: outP, nrms: outN };
  }
  /** точка под курсором в плоскости, перпендикулярной взгляду: канат тянется
      как обычный объект, а не «прилипает» к тому, что под мышью */
  function dragPlanePoint(clientX, clientY, anchor) {
    const w = mesh.localToWorld(new THREE.Vector3(anchor[0], anchor[1], anchor[2]));
    let dir = null;
    if (camera.getWorldDirection) dir = camera.getWorldDirection(new THREE.Vector3());
    else dir = new THREE.Vector3(0, 0, -1);
    ndc.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    const den = d.x * dir.x + d.y * dir.y + d.z * dir.z;
    if (Math.abs(den) < 1e-6) return anchor.slice();
    const t = ((w.x - o.x) * dir.x + (w.y - o.y) * dir.y + (w.z - o.z) * dir.z) / den;
    if (!(t > 0)) return anchor.slice();
    const l = mesh.worldToLocal(new THREE.Vector3(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t));
    return [l.x, l.y, l.z];
  }

  /** ровный отрезок от from к to (шаг step) с нормалями, снятыми с концов */
  function straightTo(from, to, step, nFrom, nTo) {
    const span = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
    const n = Math.max(1, Math.round(span / step));
    const pts = [], nrms = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      pts.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]);
      let nx = nFrom[0] + (nTo[0] - nFrom[0]) * t;
      let ny = nFrom[1] + (nTo[1] - nFrom[1]) * t;
      let nz = nFrom[2] + (nTo[2] - nFrom[2]) * t;
      const l = Math.hypot(nx, ny, nz) || 1;
      nrms.push([nx / l, ny / l, nz / l]);
    }
    return { pts, nrms };
  }

  function projectOnSurface(pts, nrms) {
    const outP = [], outN = [];
    if (!pts.length) return { pts: outP, nrms: outN };
    const R = ropeR();
    const reach = Math.max(6 * R, 3 * U);
    const T = trisNear(pts, reach * 1.5);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const n = (nrms && nrms[i]) ? nrms[i] : [0, 1, 0];
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      const nx = n[0] / l, ny = n[1] / l, nz = n[2] / l;
      const from = [p[0] + nx * reach, p[1] + ny * reach, p[2] + nz * reach];
      const t = rayTris(T, from[0], from[1], from[2], -nx, -ny, -nz, 2 * reach);
      if (t < 0) { outP.push(p.slice()); outN.push(n.slice()); continue; }
      outP.push([from[0] - nx * t, from[1] - ny * t, from[2] - nz * t]);
      outN.push(n.slice());
    }
    return { pts: outP, nrms: outN };
  }

  /** выровнять выбранный канат: 'smooth' — сгладить изломы, 'line' — по прямой */
  /* Проекция на грани со сглаживанием поправки: сначала путь сглаживается,
     потом считается, куда его тянет поверхность, и эта поправка тоже
     сглаживается. Так канат не «прилипает» к каждой грани (иначе на крупной
     сетке он идёт по хордам и ломается), но и не уходит от кузова. */
  function smoothProject(pts, nrms, halfW) {
    const sm = smoothWindow(pts, nrms, halfW, 2);
    const pr = projectOnSurface(sm.pts, sm.nrms);
    const disp = pr.pts.map((q, i) => [q[0] - sm.pts[i][0], q[1] - sm.pts[i][1], q[2] - sm.pts[i][2]]);
    const ds = smoothWindow(disp, null, Math.max(halfW * 0.7, U), 2);
    return {
      pts: sm.pts.map((p, i) => [p[0] + ds.pts[i][0], p[1] + ds.pts[i][1], p[2] + ds.pts[i][2]]),
      nrms: pr.nrms
    };
  }

  function ropeAlign(kind = 'smooth') {
    const rp = ropes[ropeSel];
    if (!rp) { syncInfo('каната нет — сначала проведите канат по кузову'); return null; }
    const turn0 = pathTurn(rp.path), kink0 = pathKink(rp.path);
    const step = Math.max(0.45 * rp.radius, 0.25 * U);
    let pts, nrms;
    if (kind === 'line') {
      const st = straightPath(rp.path, rp.nrms, Math.max(8, Math.round(pathLen(rp.path) / step)));
      pts = st.pts; nrms = st.nrms;
    } else {
      /* натянутая нить: круг «сгладить окном → привязать к граням → ровный
         шаг», окно сужается; 5 кругов сходятся к ровной линии на кузове.
         Окно задаётся в длине дуги (2 радиуса каната), а не числом итераций:
         ступеньки граней короче, поэтому и снимаются именно они. */
      let w = Math.max(2 * rp.radius, 3 * step);
      let cur = { pts: rp.path, nrms: rp.nrms };
      for (let round = 0; round < 5; round++) {
        const pr = smoothProject(cur.pts, cur.nrms, w);
        cur = resamplePath(pr.pts, pr.nrms, step);
        w *= 0.72;
      }
      pts = cur.pts; nrms = cur.nrms;
    }
    const pr = projectOnSurface(pts, nrms);                  // и снова на грани кузова
    const rs2 = resamplePath(pr.pts, pr.nrms, step);
    rp.path = projectOnSurface(rs2.pts, rs2.nrms).pts;       // точно на гранях
    rp.nrms = rs2.nrms || rp.nrms;
    rebuildRope(rp);
    syncRopeRow();
    const turn1 = pathTurn(rp.path), kink1 = pathKink(rp.path);
    syncInfo(`${kind === 'line' ? '➖ канат поставлен по прямой' : '⌐ канат выровнен'}: ` +
      `излом ${turn0.toFixed(0)}° → ${turn1.toFixed(0)}°, макс. залом ${kink0.toFixed(0)}° → ${kink1.toFixed(0)}° · ` +
      `длина ${(pathLen(rp.path) / U).toFixed(1)} мм, точек ${rp.path.length}`);
    return { turn0, turn1, kink0, kink1, len: pathLen(rp.path), points: rp.path.length };
  }

  /** приподнять/утопить канат над поверхностью (off в единицах модели) */
  function ropeLift(dOff) {
    const rp = ropes[ropeSel];
    if (!rp) return null;
    rp.off = Math.max(0, Math.min(rp.radius * 3, rp.off + dOff));
    rebuildRope(rp);
    syncRopeRow();
    return rp.off;
  }

  /** вернуть канат в исходный вид (как провели) */
  function ropeReset() {
    const rp = ropes[ropeSel];
    if (!rp || !rp.path0) { syncInfo('вернуть нечего — канат уже как провели'); return null; }
    rp.path = rp.path0.map(q => q.slice());
    rp.nrms = rp.nrms0 ? rp.nrms0.map(q => q.slice()) : rp.nrms;
    rp.off = 0;                                  // как провели: вполовину в кузове
    rebuildRope(rp);
    syncRopeRow();
    syncInfo(`канат «${rp.name}» возвращён к исходной линии (${(pathLen(rp.path) / U).toFixed(1)} мм)`);
    return rp.path;
  }

  /* --- перемещение: канат едет за мышью как отдельный объект --- */
  function ropeMoveStart(clientX, clientY) {
    const rp = ropes[ropeSel];
    if (!rp) { syncInfo('каната нет — проведите его по кузову'); return false; }
    const p = hitPoint(clientX, clientY) || rp.path[rp.path.length >> 1];
    const w = mesh.localToWorld(new THREE.Vector3(p[0], p[1], p[2]));
    const cp = camera.position;
    const dist = Math.hypot(cp.x - w.x, cp.y - w.y, cp.z - w.z);   // без Vector3.distanceTo (стаб)
    if (rp.off < 0.75 * rp.radius) {          // едет по кузову, а не в нём
      rp.off = 0.75 * rp.radius;
      rebuildRope(rp);
    }
    ropeDrag = {
      rp, hit0: (rp.path[rp.path.length >> 1] || p).slice(),
      path0: rp.path.map(q => q.slice()), nrms0: rp.nrms.map(q => q.slice()),
      off0: rp.off, y0: clientY, dist: Math.max(1, dist),
      sMin: 0
    };
    syncInfo(`канат «${rp.name}»: тяните — он едет как отдельный объект и не проваливается в кузов ` +
      '(Shift — приподнять/утопить)');
    return true;
  }
  function ropeMoveAt(clientX, clientY, shift) {
    const d = ropeDrag;
    if (!d) return;
    if (shift) {
      /* Shift — по нормали: перевод пикселей в единицы модели по расстоянию до камеры */
      const fovY = (camera.fov || 36) * Math.PI / 180;
      const k = (2 * Math.tan(fovY / 2) / Math.max(1, innerHeight)) * d.dist;
      d.rp.off = Math.max(0, Math.min(d.rp.radius * 3, d.off0 - (clientY - d.y0) * k));
      rebuildRope(d.rp);
      syncInfo(`канат «${d.rp.name}»: подъём ${(d.rp.off / U).toFixed(2)} мм над поверхностью`);
      return;
    }
    /* тянем в плоскости, перпендикулярной взгляду: канат не «прилипает» к
       граням и не прыгает по граням кузова под мышью */
    const p = dragPlanePoint(clientX, clientY, d.hit0);
    const dx = p[0] - d.hit0[0], dy = p[1] - d.hit0[1], dz = p[2] - d.hit0[2];
    const moved = d.path0.map(q => [q[0] + dx, q[1] + dy, q[2] + dz]);
    const cl = freeClamp(moved, d.nrms0, { sMin: d.sMin });   // внутрь кузова не пускаем
    d.rp.path = cl.pts;
    d.rp.nrms = cl.nrms;
    rebuildRope(d.rp);
    syncInfo(`канат «${d.rp.name}»: сдвинут на ${(Math.hypot(dx, dy, dz) / U).toFixed(1)} мм ` +
      `(длина ${(pathLen(d.rp.path) / U).toFixed(1)} мм)`);
  }
  function ropeMoveEnd() {
    const d = ropeDrag;
    ropeDrag = null;
    if (!d) return null;
    syncRopeRow();
    syncInfo(`канат «${d.rp.name}» на новом месте: ${(pathLen(d.rp.path) / U).toFixed(1)} мм, ` +
      `точек ${d.rp.path.length} · «🔥 Прожечь» встроит канат по новой линии`);
    return d.rp;
  }

  /* ============================================================
     Правка каната: постановка по двум точкам, удлинение конца и сдвиг
     отдельной части.

     Канат — самостоятельный элемент сцены, а не развёртка кузова: его точки
     живут в пространстве, тянутся за мышью в плоскости взгляда и ни к каким
     граням не прибиваются. Единственное, чего ему нельзя, — провалиться
     внутрь кузова: freeClamp находит ближайшую грань и поднимает над ней
     только те точки, что ушли внутрь.
     ============================================================ */

  /** таблица длин по дуге: arc[i] — сколько мм от начала до точки i */
  function arcTable(pts) {
    const a = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i++) {
      a[i] = a[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]);
    }
    return a;
  }

  /** ② канат между двумя точками: самостоятельный объект — прямой отрезок в
      пространстве, которому не дают утонуть в кузове. По граням он не
      развёртывается: это не «наклейка», а свой элемент сцены. */
  function ropeBy2Points(a, b, radiusMM) {
    if (!a || !b) return null;
    const R = (radiusMM ? Math.max(0.2, radiusMM) * U : ropeR());
    const step = Math.max(0.45 * R, 0.25 * U);
    const span = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (span < 4 * R) {
      syncInfo(`точки слишком близко (${(span / U).toFixed(1)} мм при радиусе ${(R / U).toFixed(1)} мм) — ` +
        'нажмите подальше, хотя бы на четыре радиуса');
      return null;
    }
    const na = normalAt(a), nb = normalAt(b);
    const ln = straightTo(a, b, step, na, nb);
    /* поднимаем только то, что ушло внутрь кузова; остальное — как поставили */
    const cl = freeClamp(ln.pts, ln.nrms, { sMin: 0 });
    let cur = resamplePath(cl.pts, cl.nrms, step);
    const cl2 = freeClamp(cur.pts, cur.nrms, { sMin: 0 });
    cur = cl2;
    /* концы — ровно в нажатые точки */
    cur.pts[0] = a.slice(); cur.nrms[0] = na;
    const q = cur.pts.length - 1;
    cur.pts[q] = b.slice(); cur.nrms[q] = nb;
    const L = pathLen(cur.pts);
    if (L < 4 * R) {
      syncInfo('канат по двум точкам не встал: точки почти совпали — нажмите подальше');
      return null;
    }
    /* трубка лежит на кузове, а не тонет в нём: путь — на гранях, а сама
       трубка поднята на три четверти радиуса (это off, не путь) */
    return newRope(cur.pts, cur.nrms, R, 0.75 * R);
  }

  /* --- превью второй точки: прямая от первой точки до курсора --- */
  function ropePreviewClear() {
    if (ropePrev) { detachFromScene(ropePrev); ropePrev = null; }
  }
  function rope2Preview(cx, cy) {
    if (!rope2A) return;
    const p = hitPoint(cx, cy);
    if (!p) return;
    const ln = ropePreviewLine();
    const arr = ln.geometry.attributes.position.array;
    const off = ropeR() * 1.05;
    const na = normalAt(rope2A), nb = normalAt(p);
    arr[0] = rope2A[0] + na[0] * off; arr[1] = rope2A[1] + na[1] * off; arr[2] = rope2A[2] + na[2] * off;
    arr[3] = p[0] + nb[0] * off; arr[4] = p[1] + nb[1] * off; arr[5] = p[2] + nb[2] * off;
    ln.geometry.attributes.position.needsUpdate = true;
    if (ln.geometry.setDrawRange) ln.geometry.setDrawRange(0, 2);
    const L = Math.hypot(p[0] - rope2A[0], p[1] - rope2A[1], p[2] - rope2A[2]);
    syncInfo(`канат по 2 точкам: ${(L / U).toFixed(1)} мм между точками — нажмите, и он встанет прямой линией`);
  }
  function rope2Click(cx, cy) {
    const p = hitPoint(cx, cy);
    if (!p) { syncInfo('нажмите на кузов: первая точка каната'); return null; }
    if (!rope2A) {
      rope2A = p;
      rope2Preview(cx, cy);
      syncInfo(`первая точка есть · радиус ${ropeWMM.toFixed(1)} мм — нажмите вторую, канат встанет между ними`);
      return null;
    }
    const a = rope2A;
    rope2A = null;
    ropePreviewClear();
    const rp = ropeBy2Points(a, p);
    if (!rp) return null;
    syncRopeRow();
    syncInfo(`канат «${rp.name}» по двум точкам: ${(pathLen(rp.path) / U).toFixed(1)} мм, ` +
      `точек ${rp.path.length}, радиус ${ropeWMM.toFixed(1)} мм · «✥ Правка» тянет концы и части пути`);
    return rp;
  }

  /* --- ручки: начало, середина и конец выбранного каната --- */
  function ropeHandlePositions(rp) {
    if (!rp || !rp.path || rp.path.length < 2) return null;
    const n = rp.path.length;
    const at = (i) => {
      const q = rp.path[i], nn = (rp.nrms && rp.nrms[i]) || [0, 1, 0];
      const off = rp.radius * 1.5 + rp.off;
      return [q[0] + nn[0] * off, q[1] + nn[1] * off, q[2] + nn[2] * off];
    };
    return [at(0), at(n >> 1), at(n - 1)];
  }
  function updateRopeHandles() {
    const rp = (ropeEditMode && ropes[ropeSel] && !ropes[ropeSel].absorbed) ? ropes[ropeSel] : null;
    if (!rp) {
      if (ropeHandles) {
        for (const m of ropeHandles.children || []) {
          if (m.geometry) m.geometry.dispose();
          if (m.material) m.material.dispose();
        }
        detachFromScene(ropeHandles); ropeHandles = null;
      }
      return;
    }
    const pts = ropeHandlePositions(rp);
    if (!pts) return;
    if (!ropeHandles) {
      const G = THREE.Group || THREE.Object3D;
      const grp = new G();
      const rad = Math.max(rp.radius * 0.9, 0.6 * U);
      const sg = new THREE.SphereGeometry(rad, 10, 8);
      const mt = new THREE.MeshStandardMaterial({ color: 0xff8a1e, roughness: 0.5 });
      for (let k = 0; k < 3; k++) {
        const m = new THREE.Mesh(sg, mt);
        m.name = ['начало каната', 'середина каната', 'конец каната'][k];
        grp.add(m);
      }
      grp.name = 'ручки каната';
      ropeHandles = attachToScene(grp);
    }
    ropeHandles.children.forEach((m, k) => {
      if (!m.position || !m.position.set) return;
      m.position.set(pts[k][0], pts[k][1], pts[k][2]);
    });
  }

  /** подписи и подсветка переключателей каната: линия / 2 точки / правка / двигать */
  function syncRopeModes() {
    const pair = [
      ['sc-rope-move', ropeMoveMode, '■ Двигать', '↔ Двигать'],
      ['sc-rope-2pt', rope2Mode, '■ 2 точки', '② По 2 точкам'],
      ['sc-rope-part', ropeEditMode, '■ Правка', '✥ Правка']
    ];
    for (const [id, on, yes, no] of pair) {
      const b = $(id);
      if (!b) continue;
      if (b.classList && b.classList.toggle) b.classList.toggle('on', !!on);
      b.textContent = on ? yes : no;
    }
    updateRopeHandles();
  }

  /* --- ✥ Правка: тянем конец (канат удлиняется/укорачивается) или часть пути --- */
  /** канат под курсором — по экрану, а не по кузову: канат может висеть над ним */
  function ropePickScreen(cx, cy, tolPx = 20) {
    const v = new THREE.Vector3();
    let best = -1, bestD = Infinity, bestPt = null;
    for (let i = 0; i < ropes.length; i++) {
      const rp = ropes[i];
      if (rp.absorbed || !rp.path) continue;
      for (const p of rp.path) {
        v.set(p[0], p[1], p[2]);
        mesh.localToWorld(v);
        v.project(camera);
        const sx = (v.x * 0.5 + 0.5) * innerWidth, sy = (-v.y * 0.5 + 0.5) * innerHeight;
        const d2 = (sx - cx) * (sx - cx) + (sy - cy) * (sy - cy);
        if (d2 < bestD) { bestD = d2; best = i; bestPt = p; }
      }
    }
    return best < 0 ? null : { i: best, px: Math.sqrt(bestD), p: bestPt, near: Math.sqrt(bestD) <= tolPx };
  }

  function ropeEditStart(cx, cy) {
    const hit = ropePickScreen(cx, cy);
    if (!hit) { syncInfo('канатов нет — сначала проведите канат по кузову'); return false; }
    const rp = ropes[hit.i];
    if (!hit.near) {
      if (hit.i !== ropeSel) { ropeSel = hit.i; tintRopes(); }
      syncInfo('нажмите на сам канат или на его конец (оранжевые ручки) — тянется конец или часть пути');
      return false;
    }
    if (hit.i !== ropeSel) { ropeSel = hit.i; tintRopes(); }
    const n = rp.path.length;
    const out = {};
    distToPath(rp.path, hit.p, out);
    const u = (out.seg + out.t) / Math.max(1, n - 1);
    const kind = u < 0.12 ? 'start' : u > 0.88 ? 'end' : 'mid';
    const arc = arcTable(rp.path);
    ropeEditDrag = {
      rp, kind, path0: rp.path.map(q => q.slice()), nrms0: rp.nrms.map(q => q.slice()),
      arc, sGrab: arc[Math.min(out.seg, n - 2)] + (arc[Math.min(out.seg, n - 2) + 1] - arc[Math.min(out.seg, n - 2)]) * out.t,
      hit0: hit.p.slice(), u, sMin: 0
    };
    syncRopeRow();
    syncInfo(kind === 'mid'
      ? `канат «${rp.name}»: тяните часть пути в сторону — концы останутся на месте`
      : `канат «${rp.name}»: тяните ${kind === 'end' ? 'конец' : 'начало'} — ` +
        'канат удлинится (или укоротится, если вести назад)');
    return true;
  }

  function ropeEditAt(cx, cy) {
    const d = ropeEditDrag;
    if (!d) return;
    /* канат тянется в плоскости взгляда — он самостоятельный объект, грани
       кузова его не ведут; ниже только не даём ему провалиться в кожу */
    const p = dragPlanePoint(cx, cy, d.hit0);
    if (!p) return;
    const rp = d.rp;
    const n = d.path0.length;
    const step = Math.max(0.45 * rp.radius, 0.25 * U);
    if (d.kind === 'mid') {
      /* сдвиг куска пути: поправка гасится косинусом к концам окна, поэтому
         начало и конец каната остаются ровно там, где были */
      const L = d.arc[n - 1] || 1;
      /* окно «части»: пятая часть длины, но не уже трёх радиусов — и никогда
         больше 45 % длины, иначе «часть» съест весь канат и концы поедут */
      const W = Math.min(Math.max(0.2 * L, 3 * rp.radius), 0.45 * L);
      const dx = p[0] - d.hit0[0], dy = p[1] - d.hit0[1], dz = p[2] - d.hit0[2];
      const wts = new Float64Array(n);
      const moved = d.path0.map((q, i) => {
        const dist = Math.abs(d.arc[i] - d.sGrab);
        if (dist >= W) return q.slice();
        const w = 0.5 * (1 + Math.cos(Math.PI * dist / W));
        wts[i] = w;
        return [q[0] + dx * w, q[1] + dy * w, q[2] + dz * w];
      });
      const cl = freeClamp(moved, d.nrms0, { sMin: d.sMin, keep: wts });
      rp.path = cl.pts;
      rp.nrms = cl.nrms;
      rebuildRope(rp);
      syncInfo(`канат «${rp.name}»: часть пути сдвинута на ${(Math.hypot(dx, dy, dz) / U).toFixed(1)} мм · ` +
        `концы на месте, длина ${(pathLen(rp.path) / U).toFixed(1)} мм`);
      return;
    }
    /* конец: держим большую часть каната, хвост прокладываем заново по граням */
    const isEnd = d.kind === 'end';
    const keepN = Math.max(3, Math.round(n * 0.55));
    const out = {};
    distToPath(d.path0, p, out);
    const j = out.seg + out.t;
    let pts, nrms;
    if (isEnd) {
      if (j < keepN) {                                   // ведут внутрь — укорачиваем
        const cut = Math.max(2, Math.min(n - 1, Math.round(j)));
        pts = d.path0.slice(0, cut + 1).map(q => q.slice());
        nrms = d.nrms0.slice(0, cut + 1).map(q => q.slice());
      } else {
        const head = d.path0.slice(0, keepN), headN = d.nrms0.slice(0, keepN);
        const nH = headN[keepN - 1] || normalAt(head[keepN - 1]);
        const w = straightTo(head[keepN - 1], p, step, nH, normalAt(p));
        pts = head.concat(w.pts.slice(1));
        nrms = headN.concat(w.nrms.slice(1));
      }
    } else if (j > n - keepN) {                          // ведут внутрь с начала
      const cut = Math.max(2, Math.min(n - 1, Math.round(n - j)));
      pts = d.path0.slice(n - cut - 1).map(q => q.slice());
      nrms = d.nrms0.slice(n - cut - 1).map(q => q.slice());
    } else {
      const tail = d.path0.slice(n - keepN), tailN = d.nrms0.slice(n - keepN);
      const nT = tailN[0] || normalAt(tail[0]);
      const w = straightTo(p, tail[0], step, normalAt(p), nT);
      const wp = w.pts.slice().reverse(), wn = w.nrms.slice().reverse();
      pts = wp.slice(0, -1).concat(tail);
      nrms = wn.slice(0, -1).concat(tailN);
    }
    /* неподвижную часть не трогаем вовсе (keep = вес 0), новый хвост держим
       снаружи кузова — но не привязываем к граням */
    const keep = new Float64Array(pts.length);
    if (isEnd) { for (let i = keepN; i < pts.length; i++) keep[i] = 1; }
    else { for (let i = 0; i < pts.length - keepN; i++) keep[i] = 1; }
    const cl = freeClamp(pts, nrms, { sMin: d.sMin, keep });
    const rs = resamplePath(cl.pts, cl.nrms, step);
    rp.path = rs.pts;
    rp.nrms = rs.nrms;
    rebuildRope(rp);
    syncInfo(`канат «${rp.name}»: ${isEnd ? 'конец' : 'начало'} сдвинут — ` +
      `длина ${(pathLen(rp.path) / U).toFixed(1)} мм, точек ${rp.path.length}`);
  }

  function ropeEditEnd() {
    const d = ropeEditDrag;
    ropeEditDrag = null;
    if (!d) return null;
    const rp = d.rp;
    /* напоследок выравниваем шаг и ещё раз проверяем, что внутрь кузова
       ничего не ушло; к граням канат не привязываем */
    const step = Math.max(0.45 * rp.radius, 0.25 * U);
    const rs = resamplePath(rp.path, rp.nrms, step);
    const cl = freeClamp(rs.pts, rs.nrms, { sMin: 0 });
    rp.path = cl.pts;
    rp.nrms = cl.nrms;
    rebuildRope(rp);
    syncRopeRow();
    syncInfo(`канат «${rp.name}» поправлен: ${(pathLen(rp.path) / U).toFixed(1)} мм, ` +
      `точек ${rp.path.length} · «🔥 Прожечь» встроит его по новой линии`);
    return rp;
  }

  /** 🔥 Раскалённый нож: канал в кузове ровно под форму каната, канат садится в него */
  /* Сглаживание НОРМАЛЕЙ в полосе канала: геометрию не трогает, убирает
     «мятую бумагу» в затенении на сгущённой сетке. */
  function smoothNormalsNear(path, rad, iters = 6) {
    const nAttr = geom.attributes.normal;
    const idx = geom.index && geom.index.array;
    if (!nAttr || !idx || !topo || !topo.rep) return 0;
    const n = nAttr.array, rep = topo.rep;
    const map = new Map();
    for (let i = 0; i < idx.length; i += 3) {
      const f0 = rep[idx[i]], f1 = rep[idx[i + 1]], f2 = rep[idx[i + 2]];
      const add = (a, b) => { const l = map.get(a); if (l) l.push(b); else map.set(a, [b]); };
      add(f0, f1); add(f1, f2); add(f2, f0); add(f1, f0); add(f2, f1); add(f0, f2);
    }
    const r2 = rad * rad;
    const touch = [];
    for (let v = 0; v < vk; v++) {
      const o = v * 3;
      if (distToPath(path, [pos[o], pos[o + 1], pos[o + 2]]) <= r2) touch.push(rep[v]);
    }
    if (!touch.length) return 0;
    for (let it = 0; it < iters; it++) {
      const upd = [];
      for (const f of touch) {
        const ns = map.get(f);
        if (!ns || !ns.length) continue;
        let x = n[f * 3] * 2, y = n[f * 3 + 1] * 2, z = n[f * 3 + 2] * 2, c = 2;
        for (const g of ns) { x += n[g * 3]; y += n[g * 3 + 1]; z += n[g * 3 + 2]; c++; }
        const l = Math.hypot(x, y, z) || 1;
        upd.push([f, x / l, y / l, z / l]);
      }
      for (const [f, x, y, z] of upd) { n[f * 3] = x; n[f * 3 + 1] = y; n[f * 3 + 2] = z; }
    }
    nAttr.needsUpdate = true;
    return touch.length;
  }

  function burnRope(i = ropeSel, opts = {}) {
    const rp = ropes[i];
    if (!rp) { syncInfo('прожигать нечего: сначала проведите канат по кузову'); return null; }
    if (rp.absorbed) { syncInfo(`канат «${rp.name}» уже впаян — прожигать нечего`); return null; }
    const t0 = performance.now();
    const R = rp.radius;
    rp.nrms = opts.rawNormals ? rp.nrms : cleanNormals(rp.path, rp.nrms, opts.win || 3, opts.deg || 35);
    /* канат — самостоятельный объект и может висеть над кузовом: прожигаем по
       его тени, то есть по ближайшим граням под ним, иначе резать нечего */
    {
      const q = surfNear(rp.path, Math.max(8 * R, 2 * U));
      let minS = Infinity;
      for (const p of rp.path) { const h = q(p); if (h && h.s < minS) minS = h.s; }
      /* канат, лежащий на кузове хотя бы одной точкой, режем как нарисован;
         тень нужна только тому, что висит целиком */
      const maxS = isFinite(minS) ? minS : 0;
      if (maxS > 0.3 * R) {
        const pr = projectOnSurface(rp.path, rp.nrms);
        rp.path = pr.pts; rp.nrms = pr.nrms; rp.off = 0;
        rebuildRope(rp);
        rp.reach = maxS;
        syncInfo(`канат висел над кузовом на ${(maxS / U).toFixed(2)} мм — прожигаю по его тени на кузове`);
      }
    }
    const snap0 = snapshot();
    pushHist(snap0);                  // отмена вернёт и кузов, и канат
    /* «🔥 Прожечь»: канат встраивается в кузов. Кожа внутри следа удаляется
       (её узлы не сдвигаются ни на единицу), на её место встают грани самого
       каната — полуцилиндр R и два полукруглых торца; между кромкой кожи и
       каналом зашивается узкая лента. Канат как объект сцены исчезает. */
    const Q = { 1: { spd: 2.5, limit: 30000 }, 2: { spd: 3, limit: 90000 },
                3: { spd: 4, limit: 180000 } }[ropeQual] || { spd: 3, limit: 90000 };
    let cur = rp;
    let cr = cutGrooveByRope(cur, Object.assign({}, opts, { spd: opts.spd || Q.spd, limit: Q.limit }));
    /* шов не сошёлся на одной «молнии» — откатываемся и пробуем вторую
       (лента по 3D-близости). Без откатa вторая попытка шла по уже
       разрезанной сетке и резала втрое больше. */
    if (cr.ok === false && /шов кожи и канала/.test(String(cr.why || '')) && !opts.belt) {
      restore(snap0);
      cur = ropes[i] || rp;
      cr = cutGrooveByRope(cur, Object.assign({}, opts, { belt: 'prox', spd: opts.spd || Q.spd, limit: Q.limit }));
    }
    if (cr.ok === false) {
      if (opts.dbg) console.log('[burn] отказ:', cr.why);
      restore(snap0);
      hist.pop();
      if (typeof syncHistButtons === 'function') syncHistButtons();
      syncInfo(`🔥 выжечь канал не вышло: ${cr.why} — кузов не тронут`);
      return null;
    }
    if (opts.dbg) console.log('[cut]', JSON.stringify(cr));
    const L = cr.L;
    const secs = (performance.now() - t0) / 1000;
    const name = cur.name;
    setAbsorbed(cur, true);           // канат уходит: то, что выступало, не существует
    ropeSel = pickRope();
    tintRopes();
    syncRopeRow();
    const out = { rope: name, mode: 'cut', width: (R * 2) / U, depth: R / U, len: L / U,
      removed: cr.removedFaces, stations: cr.M, belt: cr.beltFaces,
      wall: (cr.M - 1) * cr.K * 2, caps: 2 * (cr.K + cr.J) * 2, added: cr.M * (cr.K - 1) + 40,
      M: cr.M, K: cr.K, J: cr.J, ringVerts: cr.ring, vertsFrom: cr.vertsFrom, dn0: cr.dn0, cutVerts: cr.cutVerts,
      stS: cr.stS, wallFrom: cr.wallFrom,
      wallTo: cr.wallTo, sealed: cr.sealed, windFaults: cr.windFaults, secs };
    cur.burn = out;
    syncInfo(`🔥 канал по канату «${name}»: ${(R * 2 / U).toFixed(2)} мм шириной, ` +
      `${(R / U).toFixed(2)} мм глубиной, длина ${(L / U).toFixed(1)} мм · ` +
      `кожа внутри следа удалена (${cr.removedFaces} граней, ещё ${cr.cutFaces || 0} подрезано по кромке), ` +
      `на её место встали грани каната ` +
      `(${cr.M} станций × ${cr.K}, ${(cr.M - 1) * cr.K * 2} граней + торцы и лента) · ` +
      `узлы кожи не сдвинуты · самого каната нет · ${secs.toFixed(2)} с`);
    return out;
  }

  /* ---------- «Прожечь»: канат встраивается в кузов ----------
     Кожа внутри следа каната не продавливается: грани, целиком попавшие в след,
     удаляются, координаты оставшихся узлов кожи не меняются ни на единицу. На их
     место встают грани самого каната — полуцилиндр радиуса R с двумя
     полукруглыми торцами, — а между кромкой кожи и каналом зашивается узкая
     лента. Самого каната как объекта сцены после этого нет: в модели остаётся
     только он, вдавленный в кожу. */
  function cutGrooveByRope(rp, opts = {}) {
    const R = rp.radius;
    const path = rp.path, nrms = rp.nrms;
    const nSeg = path.length - 1;
    if (nSeg < 2) return { ok: false, why: 'путь каната слишком короткий' };
    const segLen = new Float64Array(nSeg), sAt = new Float64Array(nSeg + 1);
    for (let i = 0; i < nSeg; i++) {
      segLen[i] = Math.hypot(path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1],
        path[i + 1][2] - path[i][2]);
      sAt[i + 1] = sAt[i] + segLen[i];
    }
    const L = sAt[nSeg];
    const nmAt = (i, u) => {
      const a = nrms[i] || [0, 1, 0], b = nrms[i + 1] || a;
      let x = a[0] + (b[0] - a[0]) * u, y = a[1] + (b[1] - a[1]) * u, z = a[2] + (b[2] - a[2]) * u;
      const l = Math.hypot(x, y, z) || 1;
      return [x / l, y / l, z / l];
    };
    const ptAt = (i, u) => [path[i][0] + (path[i + 1][0] - path[i][0]) * u,
      path[i][1] + (path[i + 1][1] - path[i][1]) * u,
      path[i][2] + (path[i + 1][2] - path[i][2]) * u];
    const segAt = (s) => {
      const sc = s < 0 ? 0 : s > L ? L : s;
      let i = 0;
      while (i < nSeg - 1 && sAt[i + 1] < sc) i++;
      return { i, u: segLen[i] > 1e-12 ? (sc - sAt[i]) / segLen[i] : 0 };
    };
    function probe(px, py, pz) {
      let best = Infinity, bi = 0, bu = 0;
      for (let i = 0; i < nSeg; i++) {
        const a = path[i], b = path[i + 1];
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        const l2 = dx * dx + dy * dy + dz * dz;
        let u = l2 > 1e-12 ? ((px - a[0]) * dx + (py - a[1]) * dy + (pz - a[2]) * dz) / l2 : 0;
        u = u < 0 ? 0 : u > 1 ? 1 : u;
        const qx = px - (a[0] + dx * u), qy = py - (a[1] + dy * u), qz = pz - (a[2] + dz * u);
        const d2 = qx * qx + qy * qy + qz * qz;
        if (d2 < best) { best = d2; bi = i; bu = u; }
      }
      const A = ptAt(bi, bu), n = nmAt(bi, bu);
      const rx = px - A[0], ry = py - A[1], rz = pz - A[2];
      const dn = rx * n[0] + ry * n[1] + rz * n[2];
      const ix = rx - n[0] * dn, iy = ry - n[1] * dn, iz = rz - n[2] * dn;
      const t = Math.hypot(ix, iy, iz);
      let s = sAt[bi] + segLen[bi] * bu;
      if (bi === 0 && bu <= 1e-9) {
        const a = path[0], b = path[1];
        const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) || 1;
        const w = (rx * (b[0] - a[0]) + ry * (b[1] - a[1]) + rz * (b[2] - a[2])) / l;
        if (w < 0) s = w;
      } else if (bi === nSeg - 1 && bu >= 1 - 1e-9) {
        const a = path[nSeg - 1], b = path[nSeg];
        const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) || 1;
        const w = ((px - b[0]) * (b[0] - a[0]) + (py - b[1]) * (b[1] - a[1]) +
          (pz - b[2]) * (b[2] - a[2])) / l;
        if (w > 0) s = L + w;
      }
      const a = path[bi], b = path[bi + 1];
      let tx = b[0] - a[0], ty = b[1] - a[1], tz = b[2] - a[2];
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;
      const bx = ty * n[2] - tz * n[1], by = tz * n[0] - tx * n[2], bz = tx * n[1] - ty * n[0];
      const side = t > 1e-9 ? (Math.sign(ix * bx + iy * by + iz * bz) || 1) : 1;
      return { s, t, side, n, dn };
    }
    /* точка кожи в координатах каната: s вдоль, t в стороне (со знаком), h вниз */
    function atST(s, t, h) {
      const { i, u } = segAt(s);
      const A = ptAt(i, u), n = nmAt(i, u);
      const a = path[i], b = path[i + 1];
      let tx = b[0] - a[0], ty = b[1] - a[1], tz = b[2] - a[2];
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;
      let bx = ty * n[2] - tz * n[1], by = tz * n[0] - tx * n[2], bz = tx * n[1] - ty * n[0];
      const bl = Math.hypot(bx, by, bz) || 1;
      bx /= bl; by /= bl; bz /= bl;
      return [A[0] + bx * t + n[0] * h, A[1] + by * t + n[1] * h, A[2] + bz * t + n[2] * h];
    }
    const cache = new Map();
    const P = (v) => {
      let p = cache.get(v);
      if (!p) { const o = v * 3; p = probe(src[o], src[o + 1], src[o + 2]); cache.set(v, p); }
      return p;
    };
    /* след каната — «стадион»: |t| < R и 0 < s < L. Узлы других оболочек
       (изнанка, стекло за уступом) в след не попадают. */
    const slab = 1.6 * R;
    const F = (v) => {
      const p = P(v);
      if (p.dn < -slab || p.dn > slab) return 1e6;
      return Math.max(p.t - R, Math.max(-p.s, p.s - L));
    };
    function addFileVert(p) {
      const nv = count;
      const ns = new Float32Array((count + 1) * 3);
      ns.set(src); ns[nv * 3] = p[0]; ns[nv * 3 + 1] = p[1]; ns[nv * 3 + 2] = p[2];
      count += 1;
      applySrc(ns);
      const nc2 = new Float32Array(count * 3).fill(1);
      nc2.set(col); col = nc2;
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
      resizeNodeArrays(vk + 1);
      const node = vk;
      const ncanon = new Int32Array(count); ncanon.set(canon); ncanon[count - 1] = node;
      canon = ncanon;
      const nrep = new Int32Array(vk + 1); nrep.set(topo.rep); nrep[node] = nv;
      vk += 1;
      topo.canon = canon; topo.rep = nrep; topo.vk = vk; topo.count = count;
      pos[node * 3] = p[0]; pos[node * 3 + 1] = p[1]; pos[node * 3 + 2] = p[2];
      pos0[node * 3] = p[0]; pos0[node * 3 + 1] = p[1]; pos0[node * 3 + 2] = p[2];
      added[node] = 1;
      topoDirty = true; nrm = null;
      return nv;
    }
    const extraFaces = [];
    const pushFace = (a, b, c) => {
      if (a === undefined || b === undefined || c === undefined) return;
      if (a === b || b === c || c === a) return;        // вырожденный — пропускаем
      extraFaces.push(a, b, c);
    };
    const commitFaces = () => {
      if (!extraFaces.length) return;
      const li = new Int32Array(liveIndex.length + extraFaces.length);
      li.set(liveIndex); li.set(extraFaces, liveIndex.length);
      extraFaces.length = 0;
      setIndex(li);
      flush();
    };
    function rimScan() {
      const em = new Map();
      const li = liveIndex;
      for (let i = 0; i < li.length; i += 3) {
        const a = li[i], b = li[i + 1], c = li[i + 2];
        for (const [x, y] of [[a, b], [b, c], [c, a]]) {
          const key = x < y ? x + ':' + y : y + ':' + x;
          const e = em.get(key);
          if (e) e.n++; else em.set(key, { a: x, b: y, n: 1 });
        }
      }
      const rim = [];
      for (const e of em.values()) if (e.n === 1) rim.push(e);
      const adj = new Map();
      for (const e of rim) {
        if (!adj.has(e.a)) adj.set(e.a, []);
        if (!adj.has(e.b)) adj.set(e.b, []);
        adj.get(e.a).push(e.b);
        adj.get(e.b).push(e.a);
      }
      const usedE = new Set();
      const ekey = (x, y) => (x < y ? x + ':' + y : y + ':' + x);
      const loops = [];
      for (const e of rim) {
        if (usedE.has(ekey(e.a, e.b))) continue;
        const loop = [e.a];
        usedE.add(ekey(e.a, e.b));
        let prev = e.a, cur = e.b;
        for (let guard = 0; guard < rim.length + 2 && cur !== e.a; guard++) {
          loop.push(cur);
          let nxt = -1;
          for (const w of adj.get(cur) || []) {
            if (w === prev || usedE.has(ekey(cur, w))) continue;
            nxt = w; break;
          }
          if (nxt < 0) break;
          usedE.add(ekey(cur, nxt));
          prev = cur; cur = nxt;
        }
        if (cur === e.a) loops.push(loop);
      }
      return { rim, loops };
    }
    function pokeFill(loop) {
      let cx = 0, cy = 0, cz = 0;
      for (const v of loop) { cx += src[v * 3]; cy += src[v * 3 + 1]; cz += src[v * 3 + 2]; }
      const k = loop.length;
      const c = addFileVert([cx / k, cy / k, cz / k]);
      for (let i = 0; i < k; i++) {
        const a = loop[i], b = loop[(i + 1) % k];
        pushFace(b, a, c);
      }
      return c;
    }
    function dropIsland(loop) {
      const want = new Set();
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i], b = loop[(i + 1) % loop.length];
        want.add(a + '>' + b);
      }
      const keep = [];
      const li = liveIndex;
      let del = 0;
      for (let i = 0; i < li.length; i += 3) {
        const a = li[i], b = li[i + 1], c = li[i + 2];
        let hit = false;
        for (const [x, y] of [[a, b], [b, c], [c, a]]) if (want.has(x + '>' + y)) { hit = true; break; }
        if (hit) { del++; continue; }
        keep.push(a, b, c);
      }
      setIndex(Int32Array.from(keep));
      flush();
      return del;
    }

    const vol = () => {
      let v = 0;
      const li = liveIndex, p = src;
      for (let i = 0; i < li.length; i += 3) {
        const a = li[i] * 3, b = li[i + 1] * 3, c = li[i + 2] * 3;
        v += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
            - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
            + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
      }
      return v;
    };
    const vol0 = vol();

    /* 1) сгустить полосу вдоль каната (без смещения) */
    const sp = Math.max(0.5 * U, R / (opts.spd || 3));
    refineBand(path, R * 1.35, sp, opts.limit || 90000, { red: true });
    ensureTopo(); flush();
    cache.clear();

    /* 2) РЕЗ ПО ЛИНИИ КРОМКИ. Грани, целиком попавшие в след, убираем, а те,
       что лишь задевают след, разрезаем ровно по границе. Раньше такие грани
       оставались целыми и влезали в удалённую область — на рендере они висели
       «козырьками» над каналом. После разреза в следе нет ни одной грани кожи,
       а на границе остаётся ряд узлов (те самые «точечки»), к которым и
       пришивается канал: их координаты лежат точно на линии реза. */
    let removedFaces = 0, cutFaces = 0;
    const cutVerts = [];                        // узлы, добавленные резом
    {
      const gq = [(q) => q.t - R, (q) => -q.s, (q) => q.s - L];  // внутрь: ≤ 0
      const planes = gq.map(g => (v) => g(P(v)));
      const inSlab = (v) => { const q = P(v); return q.dn >= -slab && q.dn <= slab; };
      /* точка пересечения ребра a–b с плоскостью k (бисекция по самой грани) */
      const crossCache = new Map();
      const crossOn = (a, b, k) => {
        const key = (a < b ? a + ':' + b : b + ':' + a) + ':' + k;
        const hit0 = crossCache.get(key);
        if (hit0 !== undefined) return hit0;
        const ga = planes[k](a), gb = planes[k](b);
        const pa = [src[a * 3], src[a * 3 + 1], src[a * 3 + 2]];
        const pb = [src[b * 3], src[b * 3 + 1], src[b * 3 + 2]];
        let lo = 0, hi = 1;
        for (let it = 0; it < 18; it++) {
          const m = (lo + hi) / 2;
          const p = [pa[0] + (pb[0] - pa[0]) * m, pa[1] + (pb[1] - pa[1]) * m, pa[2] + (pb[2] - pa[2]) * m];
          const gm = gq[k](probe(p[0], p[1], p[2]));
          if ((gm <= 0) === (ga <= 0)) lo = m; else hi = m;
        }
        const m = (lo + hi) / 2;
        const p = [pa[0] + (pb[0] - pa[0]) * m, pa[1] + (pb[1] - pa[1]) * m, pa[2] + (pb[2] - pa[2]) * m];
        const nv = addFileVert(p);
        cutVerts.push(nv);
        crossCache.set(key, nv);
        return nv;
      };
      /* многоугольник (список узлов) обрезаем полуплоскостью: sign=+1 — оставить
         внутри (g ≤ 0), sign=−1 — оставить снаружи */
      const clip = (poly, k, sign) => {
        const out = [];
        const gv = (v) => sign * planes[k](v);
        for (let i = 0; i < poly.length; i++) {
          const A = poly[i], B = poly[(i + 1) % poly.length];
          const ga = gv(A), gb = gv(B);
          if (ga > 0 && gb > 0) continue;
          if (ga <= 0 && gb <= 0) { out.push(B); continue; }
          const X = crossOn(A, B, k);
          if (ga <= 0) { out.push(X); }
          else { out.push(X); out.push(B); }
        }
        return out;
      };
      const keep = [];
      const li = liveIndex;
      for (let i = 0; i < li.length; i += 3) {
        const a = li[i], b = li[i + 1], c = li[i + 2];
        /* чужие оболочки (изнанка, стекло за уступом) не трогаем */
        if (!inSlab(a) && !inSlab(b) && !inSlab(c)) { keep.push(a, b, c); continue; }
        const fa = F(a), fb = F(b), fc = F(c);
        if (fa <= 0 && fb <= 0 && fc <= 0) { removedFaces++; continue; }
        /* «целиком снаружи» не значит «не пересекается с границей»: грань может
           задевать ДРУГУЮ полуплоскость (например, торец). Поэтому режем все
           грани в полосе — если пересечений нет, кусок вернётся тем же. */
        /* грань задевает след: режем по трём полуплоскостям и берём то, что
           осталось СНАРУЖИ — куски не перекрываются и покрывают ровно внешнюю
           часть грани */
        let cur = [a, b, c];
        let emitted = 0;
        for (let k = 0; k < 3; k++) {
          const outPoly = clip(cur, k, -1);
          if (outPoly.length >= 3) {
            for (let t = 1; t + 1 < outPoly.length; t++) keep.push(outPoly[0], outPoly[t], outPoly[t + 1]);
            emitted++;
          }
          cur = clip(cur, k, 1);
          if (cur.length < 3) break;
        }
        if (!emitted) removedFaces++;                 // грань целиком в следе
        else if (cur.length >= 3 || emitted > 1) cutFaces++;   // подрезана по кромке
      }
      setIndex(Int32Array.from(keep));
      flush();
      cache.clear();
    }
    if (opts.dbg) console.log('[cut] рез: узлов на кромке', cutVerts.length,
      '· граней убрано', removedFaces, '· подрезано по кромке', cutFaces);

    /* 3) кромка: острова внутри следа убираем, мелкие дырки заклеиваем —
       остаётся одна петля, за которую и будем пришивать канал */
    let scan = rimScan();
    let closedHoles = 0;
    for (let pass = 0; pass < 8 && scan.loops.length > 1; pass++) {
      scan.loops.sort((x, y) => y.length - x.length);
      for (const lp of scan.loops.slice(1)) {
        let inside = true;
        for (const v of lp) if (P(v).t > R * 0.98) { inside = false; break; }
        if (inside && lp.length > 3) dropIsland(lp);
        else { pokeFill(lp); closedHoles++; }
      }
      commitFaces();
      cache.clear();
      scan = rimScan();
    }
    if (scan.loops.length !== 1) return { ok: false, why: `кромка распалась на ${scan.loops.length} кусков` };
    const ring = scan.loops[0];
    if (ring.length < 8) return { ok: false, why: 'кромка слишком короткая' };

    /* 4) станции канала и его кромка — «стадион» на коже */
    const K = 8;                                  // долей поперёк сечения
    const sideOf = ring.map(v => P(v));
    const nLeft = sideOf.filter(q => q.side < 0 && q.s > 0.2 * R && q.s < L - 0.2 * R).length;
    const nRight = sideOf.filter(q => q.side > 0 && q.s > 0.2 * R && q.s < L - 0.2 * R).length;
    const M = Math.min(400, Math.max(10, Math.round((nLeft + nRight) / 2)));
    let vertsFrom = count;                        // с этого узла начинаются грани каната
    const J = 8;                                  // долей по торцевой хорде (= K: торец сшивается 1:1)
    /* Поперечное положение кромки канала берём У ПЕТЛИ КОЖИ, а не строго ±R:
       дырка в коже зубчатая (шаг сетки 2–3 мм), и если кромка стоит на ±R,
       лента между ними выходит шириной 1–2.5 мм и торчит светлыми лоскутами
       («рваный край»). Держим её в полосе ±10 % от R. */
    const ringL = [], ringR = [];
    for (const v of ring) {
      const q = P(v);
      if (q.s > 0.05 * R && q.s < L - 0.05 * R) (q.side < 0 ? ringL : ringR).push([q.s, q.t]);
    }
    const ringT = (list, s0) => {
      let sum = 0, cnt = 0;
      for (const q of list) if (Math.abs(q[0] - s0) <= 1.2 * R) { sum += q[1]; cnt++; }
      const v = cnt ? sum / cnt : R;
      return Math.min(1.1 * R, Math.max(0.9 * R, v));
    };
    const stS = [];
    for (let i = 0; i < M; i++) stS.push((L * i) / (M - 1));
    /* высота кожи над плоскостью пути: путь висит над кожей на десятые доли
       миллиметра, и канал надо резать от КОЖИ, а не от плоскости пути */
    /* ---- настоящая кожа над точкой (s, ±R): луч по нормали в ИСХОДНЫЙ меш.
       Без этого кромка канала висит на ±1.5 мм от кожи (мерил: медиана 0.84 мм
       до ближайшего узла кожи), и грани канала вылезают гребнем наружу. ---- */
    const oPos = Float32Array.from(src.subarray(0, count * 3));
    const oIdx = Int32Array.from(liveIndex);
    const gcell = 3 * R;
    const grid = new Map();
    for (let f = 0; f < oIdx.length; f += 3) {
      const a = oIdx[f] * 3, b = oIdx[f + 1] * 3, c = oIdx[f + 2] * 3;
      const x0 = Math.floor(Math.min(oPos[a], oPos[b], oPos[c]) / gcell);
      const x1 = Math.floor(Math.max(oPos[a], oPos[b], oPos[c]) / gcell);
      const y0 = Math.floor(Math.min(oPos[a + 1], oPos[b + 1], oPos[c + 1]) / gcell);
      const y1 = Math.floor(Math.max(oPos[a + 1], oPos[b + 1], oPos[c + 1]) / gcell);
      const z0 = Math.floor(Math.min(oPos[a + 2], oPos[b + 2], oPos[c + 2]) / gcell);
      const z1 = Math.floor(Math.max(oPos[a + 2], oPos[b + 2], oPos[c + 2]) / gcell);
      for (let ix = x0; ix <= x1; ix++)
        for (let iy = y0; iy <= y1; iy++)
          for (let iz = z0; iz <= z1; iz++) {
            const k = ix + ',' + iy + ',' + iz;
            let arr = grid.get(k);
            if (!arr) grid.set(k, arr = []);
            arr.push(f);
          }
    }
    /* высота кожи (по нормали пути) в точке (s, ±R); null — не попали */
    const skinHeight = (s, tSign) => {
      const base = atST(s, tSign * R, 0);
      const sg = segAt(s);
      const n0 = nmAt(sg.i, sg.u);
      const span = 3 * R;
      let best = null;
      const seen = new Set();
      const steps = Math.ceil((2 * span) / (0.5 * R));
      for (let k = 0; k <= steps; k++) {
        const h0 = span - (2 * span * k) / steps;
        const px = base[0] + n0[0] * h0, py = base[1] + n0[1] * h0, pz = base[2] + n0[2] * h0;
        const key = Math.floor(px / gcell) + ',' + Math.floor(py / gcell) + ',' + Math.floor(pz / gcell);
        const arr = grid.get(key);
        if (!arr) continue;
        for (const f of arr) {
          if (seen.has(f)) continue;
          seen.add(f);
          const a = oIdx[f] * 3, b = oIdx[f + 1] * 3, c = oIdx[f + 2] * 3;
          const e1x = oPos[b] - oPos[a], e1y = oPos[b + 1] - oPos[a + 1], e1z = oPos[b + 2] - oPos[a + 2];
          const e2x = oPos[c] - oPos[a], e2y = oPos[c + 1] - oPos[a + 1], e2z = oPos[c + 2] - oPos[a + 2];
          const dx = -n0[0], dy = -n0[1], dz = -n0[2];
          const pvx = dy * e2z - dz * e2y, pvy = dz * e2x - dx * e2z, pvz = dx * e2y - dy * e2x;
          const det = e1x * pvx + e1y * pvy + e1z * pvz;
          if (Math.abs(det) < 1e-12) continue;
          const inv = 1 / det;
          const tvx = base[0] - oPos[a], tvy = base[1] - oPos[a + 1], tvz = base[2] - oPos[a + 2];
          const uu = (tvx * pvx + tvy * pvy + tvz * pvz) * inv;
          if (uu < -1e-6 || uu > 1 + 1e-6) continue;
          const qvx = tvy * e1z - tvz * e1y, qvy = tvz * e1x - tvx * e1z, qvz = tvx * e1y - tvy * e1x;
          const vv = (dx * qvx + dy * qvy + dz * qvz) * inv;
          if (vv < -1e-6 || uu + vv > 1 + 1e-6) continue;
          const tt = (e2x * qvx + e2y * qvy + e2z * qvz) * inv;   // вдоль −n от base
          if (Math.abs(tt) > span) continue;
          if (best === null || Math.abs(tt) < Math.abs(best)) best = tt;   // ближайшая к base
        }
      }
      return best === null ? null : -best;      // высота по n (вниз от base — минус)
    };

    /* высота кожи вдоль следа — ОТ САМОЙ КОЖИ: берём узлы кромки отдельно по
       бортам, сортируем по s и интерполируем. Раньше бралась медиана в окне 2R,
       и там, где кожа под следом гуляет по высоте, кромка канала уходила на
       миллиметр над кожей — грани канала вылезали наружу (видно на рендере). */
    const sideList = (sgn) => ring
      .map(v => P(v))
      .filter(q => (q.side > 0 ? 1 : -1) === sgn)
      .map(q => [q.s, q.dn])
      .sort((x, y) => x[0] - y[0]);
    const leftL = sideList(-1), rightL = sideList(1);
    const interpDn = (list, s0, fb) => {
      if (!list.length) return fb;
      if (list.length === 1) return list[0][1];
      if (s0 <= list[0][0]) return list[0][1];
      const last = list[list.length - 1];
      if (s0 >= last[0]) return last[1];
      let lo = 0, hi = list.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (list[m][0] <= s0) lo = m; else hi = m; }
      const k = (s0 - list[lo][0]) / ((list[hi][0] - list[lo][0]) || 1);
      return list[lo][1] + (list[hi][1] - list[lo][1]) * k;
    };
    const fallbackDn = (() => {
      const a2 = ring.map(v => P(v).dn).sort((x, y) => x - y);
      const m2 = a2.length >> 1;
      return a2.length % 2 ? a2[m2] : (a2[m2 - 1] + a2[m2]) / 2;
    })();
    /* кромка канала — на настоящей коже: высота из луча, интерполяция по
       кромке только как запасной вариант, если луч не попал */
    /* высота кожи у ближайшего узла петли этого борта: интерполяция по s через
       пропуск в петле врёт на миллиметры (мерил: кромка уходила на 2 мм над
       кожей), а ближайший узел всегда рядом */
    const ringPts = ring.map(v => ({ ...P(v), v }));
    const nearRing = (s0, sgn, list) => {
      const base = atST(s0, sgn * R, 0);
      const sg0 = segAt(s0);
      const n0 = nmAt(sg0.i, sg0.u);
      let best = null, bd = Infinity;
      for (const q of ringPts) {
        if ((q.side > 0 ? 1 : -1) !== sgn) continue;
        const d = Math.abs(q.s - s0) * 1.0 + Math.abs(q.dn) * 0.2;
        if (d < bd) { bd = d; best = q; }
      }
      if (!best) return interpDn(list, s0, fallbackDn);
      return best.dn;
    };
    let rays = 0, hits = 0, far = 0;
    const rimH = (s0, sgn, list) => {
      const h = skinHeight(s0, sgn); rays++;
      const fb = nearRing(s0, sgn, list);
      if (h === null) return fb;
      /* луч попал в другой слой панели (дальше 1.6R от плоскости пути) —
         это не кожа под канатом, берём интерполяцию по настоящей кромке */
      if (Math.abs(h) > 1.6 * R) { far++; return fb; }
      /* луч прошёл в соседний слой и вернулся «с другой стороны» складки:
         если высота расходится с настоящей кромкой больше чем на 0.6 мм,
         верим кромке — иначе кромка канала повисает над кожей на 2 мм */
      if (Math.abs(h - fb) > 0.6 * U) { far++; return fb; }
      hits++; return h;
    };
    const dnL = stS.map(s0 => rimH(s0, -1, leftL));
    const dnR = stS.map(s0 => rimH(s0, 1, rightL));
    if (opts.dbg) console.log('[cut] луч по коже: попаданий', hits, 'из', rays, '(в чужой слой', far, ')');
    /* профиль кожи поперёк следа: 5 высот на станцию. Канал должен повторять
       изгиб кожи, иначе на выпуклом/вогнутом месте получается ступенька
       между кожей и кромкой канала (мерил: до 1.2 мм). */
    const profT = [-1, -0.5, 0, 0.5, 1];
    /* высота кожи в полосе: если луч попал в другой слой панели (дальше 1.6R),
       берём интерполяцию по настоящим узлам кромки — иначе «перепад» считался
       бы по внутренней панели, а не по наружной */
    const skinNear = (s0, tSign, fb) => {
      const h = skinHeight(s0, tSign);
      if (h === null || Math.abs(h) > 1.6 * R) return fb;
      return h;
    };
    const prof = stS.map((s0, i) => profT.map((f, k) => {
      if (k === 0) return dnL[i];
      if (k === 4) return dnR[i];
      const fb = nearRing(s0, f < 0 ? -1 : 1, f < 0 ? leftL : rightL);
      return skinNear(s0, f, fb);
    }));
    const bendAt = (i, lam) => {
      const p0 = prof[i];
      const lin = p0[0] + (p0[4] - p0[0]) * lam;
      const x = lam * 4;
      const k = Math.min(3, Math.floor(x));
      const f = x - k;
      /* поправку на изгиб кожи ограничиваем: если луч попал в чужой рельеф,
         дно канала не должно проваливаться глубже R ± 0.6R */
      const b = (p0[k] + (p0[k + 1] - p0[k]) * f) - lin;
      const lim = 0.6 * R;
      return b > lim ? lim : b < -lim ? -lim : b;
    };
    /* Диагностика: насколько кожа гуляет поперёк следа. Отказом это больше не
       является — канал повторяет профиль кожи (bendAt), а настоящий предохранитель
       один: приёмка checkMesh после сшивки. Мерить полезно: на кузове перепад
       поперёк следа 0.8…5 мм при ширине 5 мм, это и есть источник «сломанных
       краёв», если сечение ставить плоско. */
    if (opts.dbg) {
      const sp = [];
      for (let i = 0; i < M; i++) {
        const p0 = prof[i];
        sp.push(Math.max(...p0) - Math.min(...p0));
      }
      sp.sort((a, b) => a - b);
      console.log('[cut] кожа поперёк следа: медиана', (sp[sp.length >> 1] / U).toFixed(2),
        'p90', (sp[Math.floor(sp.length * 0.9)] / U).toFixed(2),
        'макс', (sp[sp.length - 1] / U).toFixed(2), 'мм при R', (R / U).toFixed(2));
    }
    /* высота кожи по оси следа — для торцов канала */
    const dn0 = stS.map((s0, i) => prof[i][2]);
    const tL = stS.map(s0 => ringT(ringL, s0));
    const tR = stS.map(s0 => ringT(ringR, s0));
    /* Кромка не должна висеть над кожей: если посчитанная точка ушла от
       ближайшего узла петли дальше 0.5R (складка, пропуск в петле, блик луча
       в соседний слой), кромку ставим в сам узел петли. Так на краю канала не
       бывает лепестков, торчащих на миллиметр-два. */
    const snapRim = (p, sgn, s0) => {
      let best = null, bd = Infinity;
      for (const q of ringPts) {
        if ((q.side > 0 ? 1 : -1) !== sgn) continue;
        const v = q.v * 3;
        const d = Math.hypot(p[0] - src[v], p[1] - src[v + 1], p[2] - src[v + 2]);
        if (d < bd) { bd = d; best = q; }
      }
      if (!best) return p;
      /* высота кромки против настоящей кромки кожи: если канал выше кожи
         больше чем на 0.4 мм, опускаем точку до кожи (ширину не трогаем) */
      const hh = probe(p[0], p[1], p[2]).dn;
      if (hh <= best.dn + 0.4 * U) return p;
      const sg = segAt(s0);
      const n = nmAt(sg.i, sg.u);
      const d = best.dn - hh;
      return [p[0] + n[0] * d, p[1] + n[1] * d, p[2] + n[2] * d];
    };
    const pL = stS.map((s, i) => addFileVert(snapRim(atST(s, -tL[i], dnL[i]), -1, s)));
    const pR = stS.map((s, i) => addFileVert(snapRim(atST(s, tR[i], dnR[i]), 1, s)));
    /* торцевые хорды: концы — те же узлы, что и у бортов канала, иначе на
       углах получаются два совпадающих узла и сетка там рвётся */
    const chA = [pL[0]], chB = [pL[M - 1]];
    for (let j = 1; j < J; j++) {
      const k = (1 - Math.cos(Math.PI * j / J)) / 2;
      chA.push(addFileVert(atST(0, -tL[0] + (tR[0] + tL[0]) * k, dnL[0] + (dnR[0] - dnL[0]) * k)));
      chB.push(addFileVert(atST(L, -tL[M - 1] + (tR[M - 1] + tL[M - 1]) * k,
        dnL[M - 1] + (dnR[M - 1] - dnL[M - 1]) * k)));
    }
    chA.push(pR[0]);
    chB.push(pR[M - 1]);
    /* замкнутая кромка канала: левый борт → торец L → правый борт → торец 0 */
    const bowl = [];
    for (let i = 0; i < M; i++) bowl.push(pL[i]);
    for (let j = 1; j < J; j++) bowl.push(chB[j]);
    for (let i = M - 1; i >= 0; i--) bowl.push(pR[i]);
    for (let j = J - 1; j >= 1; j--) bowl.push(chA[j]);
    /* старт — угол (s = 0, t = −R) */
    /* петля кожи: старт с узла у того же угла */
    let start = 0, bestD = Infinity;
    const corner0 = atST(0, -R, 0);
    for (let i = 0; i < ring.length; i++) {
      const o = ring[i] * 3;
      const d = Math.hypot(src[o] - corner0[0], src[o + 1] - corner0[1], src[o + 2] - corner0[2]);
      if (d < bestD) { bestD = d; start = i; }
    }
    const ringO = ring.slice(start).concat(ring.slice(0, start));
    const posOf = (v) => [src[v * 3], src[v * 3 + 1], src[v * 3 + 2]];
    const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const uOf = (arr) => {
      let tot = 0;
      const u = [0];
      for (let i = 1; i < arr.length; i++) {
        const a = arr[i - 1] * 3, b = arr[i] * 3;
        tot += Math.hypot(src[b] - src[a], src[b + 1] - src[a + 1], src[b + 2] - src[a + 2]);
        u.push(tot);
      }
      const a0 = arr[arr.length - 1] * 3, b0 = arr[0] * 3;
      tot += Math.hypot(src[b0] - src[a0], src[b0 + 1] - src[a0 + 1], src[b0 + 2] - src[a0 + 2]);
      for (let i = 0; i < u.length; i++) u[i] /= tot;
      return u;
    };
    const patchStart = liveIndex.length / 3;
    const nA = ringO.length, nB = bowl.length;
    let ia = 0, ib = 0;
    const faces0 = extraFaces.length;
    /* Две «молнии»: по доле длины дуги (хороша на равномерной сетке) и по
       3D-близости узлов (хороша на грубой панели, где шаги дуг несоизмеримы).
       По умолчанию идём по длине дуги, а burnRope при отказе пробует вторую. */
    if (opts.belt === 'prox') {
      const A_ = (i) => posOf(ringO[i % nA]);
      const B_ = (j) => posOf(bowl[j % nB]);
      while (ia < nA - 1 || ib < nB - 1) {
        if (ib >= nB - 1) { pushFace(ringO[ia], ringO[ia + 1], bowl[ib]); ia++; continue; }
        if (ia >= nA - 1) { pushFace(ringO[ia], bowl[ib + 1], bowl[ib]); ib++; continue; }
        const dA = dist3(A_(ia + 1), B_(ib));
        const dB = dist3(A_(ia), B_(ib + 1));
        if (dA <= dB) { pushFace(ringO[ia], ringO[ia + 1], bowl[ib]); ia++; }
        else { pushFace(ringO[ia], bowl[ib + 1], bowl[ib]); ib++; }
      }
    } else {
      const uRing = uOf(ringO), uBowl = uOf(bowl);
      while (ia < nA || ib < nB) {
        const na = (ia + 1) % nA, nb = (ib + 1) % nB;
        const uaNext = ia + 1 >= nA ? uRing[na] + 1 : uRing[na];
        const ubNext = ib + 1 >= nB ? uBowl[nb] + 1 : uBowl[nb];
        if (ib >= nB || (ia < nA && uaNext <= ubNext)) {
          pushFace(ringO[ia], ringO[na], bowl[ib % nB]);
          ia++;
        } else {
          pushFace(ringO[ia % nA], bowl[nb], bowl[ib]);
          ib++;
        }
      }
    }
    const beltFaces = (extraFaces.length - faces0) / 3;

    /* 6) стенка канала: ряды поперёк, концы ряда — кромка канала */
    const rings = [], ringLat = [];
    let wallFrom = count;                     // с этого узла идут точки дуги (ряды)
    for (let i = 0; i < M; i++) {
      const paL = [src[pL[i] * 3], src[pL[i] * 3 + 1], src[pL[i] * 3 + 2]];
      const paR = [src[pR[i] * 3], src[pR[i] * 3 + 1], src[pR[i] * 3 + 2]];
      const sg = segAt(stS[i]);
      const n = nmAt(sg.i, sg.u);
      const row = [pL[i]], lat = [-tL[i]];
      for (let j = 1; j < K; j++) {
        const th = (Math.PI * j) / K;
        const lam = (1 - Math.cos(th)) / 2;
        const drop = R * Math.sin(th);
        /* хорда pL—pR лежит на коже; добавляем только изгиб кожи между
           бортами (bend) и опускаем дугу на R·sinθ — так канал повторяет
           рельеф и не даёт ступеньки по краю */
        const hh = bendAt(i, lam) - drop;                    // от кожи вниз
        const px2 = paL[0] + (paR[0] - paL[0]) * lam + n[0] * hh;
        const py2 = paL[1] + (paR[1] - paL[1]) * lam + n[1] * hh;
        const pz2 = paL[2] + (paR[2] - paL[2]) * lam + n[2] * hh;
        row.push(addFileVert([px2, py2, pz2]));
        lat.push(-R * Math.cos(th));
      }
      row.push(pR[i]);
      lat.push(tR[i]);
      rings.push(row); ringLat.push(lat);
    }
    let wallTo = count;
    for (let i = 0; i + 1 < M; i++) {
      const A = rings[i], B = rings[i + 1];
      for (let j = 0; j < K; j++) {
        pushFace(A[j], B[j], B[j + 1]);
        pushFace(A[j], B[j + 1], A[j + 1]);
      }
    }
    /* 7) торцы: полудиски между хордой и дугой торцевого ряда. Обе цепочки
       упорядочены по поперечной координате — сшиваем «молнией». */
    const capFill = (chord, latC, row, latR) => {
      let i = 0, j = 0;
      while (i < chord.length - 1 || j < row.length - 1) {
        const nC = i < latC.length - 1 ? latC[i + 1] : Infinity;
        const nR = j < latR.length - 1 ? latR[j + 1] : Infinity;
        if (nC <= nR) {
          pushFace(chord[i], chord[i + 1], row[j]);
          i++;
        } else {
          pushFace(chord[i], row[j + 1], row[j]);
          j++;
        }
      }
    };
    {
      const chALat = [], chBLat = [];
      for (let j = 0; j <= J; j++) {
        const k = (1 - Math.cos(Math.PI * j / J)) / 2;
        chALat.push(-tL[0] + (tR[0] + tL[0]) * k);
        chBLat.push(-tL[M - 1] + (tR[M - 1] + tL[M - 1]) * k);
      }
      /* Торец — веер из центра между хордой и крайним рядом канала. Раньше
         торец сшивался «молнией» по поперечной координате, и там, где шаги
         хорды и ряда не совпадают, получались грани через весь канал — это и
         были большие лоскуты на концах (видно на скриншотах). Веер всегда
         даёт плоский диск и накрест пойти не может. */
      const fan = (chord, row) => {
        const loop = chord.slice().concat(row.slice(1, -1).reverse());
        if (loop.length < 4) return;
        let cx = 0, cy = 0, cz = 0;
        for (const v of loop) { cx += src[v * 3]; cy += src[v * 3 + 1]; cz += src[v * 3 + 2]; }
        cx /= loop.length; cy /= loop.length; cz /= loop.length;
        const c = addFileVert([cx, cy, cz]);
        for (let k = 0; k < loop.length; k++)
          pushFace(c, loop[k], loop[(k + 1) % loop.length]);
      };
      /* торцевой ряд идёт слева направо: у s = 0 это rings[0], у s = L — последний */
      fan(chA, rings[0]);
      fan(chB, rings[M - 1]);
    }
    commitFaces();
    ensureTopo(); flush();

    /* 8) ориентация: канал должен уменьшать объём кузова, а не надувать его */
    /* выравнивание обхода граней: соседние грани должны обходить общее ребро в
       разные стороны. Идём от грани кузова (она заведомо правильная) и
       разворачиваем только тех, кто с ней спорит. */
    const orientMesh = () => {
      const li = liveIndex, nf = li.length / 3;
      const em = new Map();
      for (let f = 0; f < nf; f++) {
        for (let k = 0; k < 3; k++) {
          const a = li[f * 3 + k], b = li[f * 3 + (k + 1) % 3];
          const key = a < b ? a + ':' + b : b + ':' + a;
          let arr = em.get(key);
          if (!arr) em.set(key, arr = []);
          arr.push(f);
        }
      }
      const done = new Uint8Array(nf);
      const out = new Int32Array(li.length);
      let flips = 0;
      for (let f0 = 0; f0 < nf; f0++) {
        if (done[f0]) continue;
        const stack = [f0];
        done[f0] = 1;
        out[f0 * 3] = li[f0 * 3]; out[f0 * 3 + 1] = li[f0 * 3 + 1]; out[f0 * 3 + 2] = li[f0 * 3 + 2];
        while (stack.length) {
          const f = stack.pop();
          const cur = [out[f * 3], out[f * 3 + 1], out[f * 3 + 2]];
          for (let k = 0; k < 3; k++) {
            const a = cur[k], b = cur[(k + 1) % 3];
            const key = a < b ? a + ':' + b : b + ':' + a;
            for (const g of em.get(key) || []) {
              if (g === f || done[g]) continue;
              const x = li[g * 3], y = li[g * 3 + 1], z = li[g * 3 + 2];
              let same = false;
              for (const [p2, q2] of [[x, y], [y, z], [z, x]]) if (p2 === a && q2 === b) same = true;
              done[g] = 1;
              if (same) { out[g * 3] = x; out[g * 3 + 1] = z; out[g * 3 + 2] = y; flips++; }
              else { out[g * 3] = x; out[g * 3 + 1] = y; out[g * 3 + 2] = z; }
              stack.push(g);
            }
          }
        }
      }
      setIndex(out);
      flush();
      return flips;
    };
    /* страховка: если после сшивки остались мелкие дырки — заклеиваем веером */
    let sealed = 0;
    for (let pass = 0; pass < 4; pass++) {
      const sc2 = rimScan();
      if (!sc2.rim.length) break;
      let maxLen = 0;
      for (const lp of sc2.loops) maxLen = Math.max(maxLen, lp.length);
      if (pass === 0 && opts.dbg) console.log('[cut] после патча дырок', sc2.loops.length, 'крупнейшая', maxLen);
      if (maxLen > 120) break;
      for (const lp of sc2.loops) pokeFill(lp);
      sealed += sc2.loops.length;
      commitFaces();
      cache.clear();
    }
    /* локальная сварка узлов по месту: закрывает «щипки», когда грань канала
       и грань кожи делят ребро геометрически, но не по индексам */
    const weldVerts = (eps) => {
      const vk = count, inv = 1 / eps;
      const map = new Map(), remap = new Int32Array(vk).fill(-1);
      let merged = 0;
      for (let v = 0; v < vk; v++) {
        const o = v * 3;
        const k = `${Math.round(src[o] * inv)},${Math.round(src[o + 1] * inv)},${Math.round(src[o + 2] * inv)}`;
        const hit = map.get(k);
        if (hit === undefined) { map.set(k, v); remap[v] = v; } else { remap[v] = hit; merged++; }
      }
      if (!merged) return 0;
      const li = liveIndex, out = [];
      const rep = (v) => remap[v] < 0 ? v : remap[v];
      for (let f = 0; f < li.length; f += 3) {
        const a = rep(li[f]), b = rep(li[f + 1]), c = rep(li[f + 2]);
        if (a === b || b === c || c === a) continue;
        out.push(a, b, c);
      }
      setIndex(new Int32Array(out));
      flush();
      return merged;
    };
    /* приёмка по тому же критерию, что и в стендах: checkMesh не должен видеть
       ни дыр, ни щипков, ни вывернутых граней — иначе кузов не трогаем */
    /* Убрать «висячие» узлы: после реза и удаления граней часть узлов не
       принадлежит ни одной грани — в просмотрщике они видны точками, в модели
       и в 3MF это мусор. Пересобираем буфер без них и пересчитываем индексы
       (vertsFrom/wallFrom/wallTo) — грани канала остаются те же. */
    const compactVerts = () => {
      const nAll = count;
      const used = new Uint8Array(nAll);
      for (let i = 0; i < liveIndex.length; i++) used[liveIndex[i]] = 1;
      let loose = 0;
      for (let v = 0; v < nAll; v++) if (!used[v]) loose++;
      if (!loose) return 0;
      /* координаты берём из pos по canon: pos — мастер, src пересобирается
         в flush(), поэтому после реза он ещё старый */
      const remap = new Int32Array(nAll).fill(-1);
      let k = 0;
      for (let v = 0; v < nAll; v++) if (used[v]) remap[v] = k++;
      const ns = new Float32Array(k * 3);
      for (let v = 0; v < nAll; v++) {
        const r = remap[v];
        if (r < 0) continue;
        const c = canon[v] * 3;
        ns[r * 3] = pos[c]; ns[r * 3 + 1] = pos[c + 1]; ns[r * 3 + 2] = pos[c + 2];
      }
      const ni = new Int32Array(liveIndex.length);
      for (let i = 0; i < liveIndex.length; i++) ni[i] = remap[liveIndex[i]];
      const remapIdx = (v) => (v >= 0 && v < nAll && remap[v] >= 0 ? remap[v] : v);
      return { loose, ns, ni, remapIdx };
    };
    const applyCompact = (res2, refs) => {
      const { loose, ns, ni, remapIdx } = res2;
      /* нумерация узлов меняется — переносим координаты и пометки по старому
         canon (как в restore), иначе маски региона съезжают и «free» врёт */
      const oC = canon, oVk = vk, oPos = pos, oPos0 = pos0, oCnt = count;
      const oReg = reg, oDead = dead, oAdd = added, oPend = pending, oFr = front;
      applySrc(ns);
      setIndex(ni);
      count = ns.length / 3;
      topo = buildTopology(ns, ni);
      canon = topo.canon; vk = topo.vk;
      const nNodes = Math.max(vk, count);
      /* узел старой нумерации → узел новой: через пересчёт ВЕРШИН (remap),
         иначе с пометками и координатами съезжает всё, что правее дырки */
      const mapN = new Int32Array(oVk).fill(-1);
      for (let v = 0; v < oCnt; v++) {
        const r = remapIdx(v);
        if (r >= count) continue;
        mapN[oC[v]] = canon[r];
      }
      const put1 = (a, Ctor) => {
        const b = new Ctor(nNodes);
        for (let n = 0; n < oVk; n++) { const m = mapN[n]; if (m >= 0 && m < nNodes) b[m] = a[n]; }
        return b;
      };
      pos = new Float32Array(nNodes * 3);
      pos0 = new Float32Array(nNodes * 3);
      for (let n = 0; n < oVk; n++) {
        const m = mapN[n];
        if (m < 0 || m >= nNodes) continue;
        pos[m * 3] = oPos[n * 3]; pos[m * 3 + 1] = oPos[n * 3 + 1]; pos[m * 3 + 2] = oPos[n * 3 + 2];
        pos0[m * 3] = oPos0[n * 3]; pos0[m * 3 + 1] = oPos0[n * 3 + 1]; pos0[m * 3 + 2] = oPos0[n * 3 + 2];
      }
      reg = put1(oReg, Uint8Array); dead = put1(oDead, Uint8Array);
      added = put1(oAdd, Uint8Array); pending = put1(oPend, Uint8Array);
      front = put1(oFr, Uint8Array);
      CANON_COL = new Float32Array(nNodes * 3).fill(1);
      free = freeMask(topo, reg);
      nrm = null;                       // нормали узлов считаем заново
      topo.pos0 = pos0; topo.count = count;
      flush();
      cache.clear();
      for (const r of refs) r.v = remapIdx(r.v);
      return loose;
    };
    const meshFaults = () => {
      const pos = Float32Array.from(src.subarray(0, count * 3));
      const idx = Uint32Array.from(liveIndex);
      const cc = checkMesh(buildTopology(pos, idx), idx, pos, U);
      return cc.watertight ? 0 : cc.openEdges + cc.nonManifold + cc.flipEdges + cc.degenerate;
    };
    if (opts.dbg) {
      const dns = ring.map(v => P(v).dn).sort((a, b) => a - b);
      console.log('[cut] петля', ring.length, 'станций', M, 'лента', beltFaces,
        'удалено', removedFaces, 'dn кромки от', (dns[0] / U).toFixed(2), 'до', (dns[dns.length - 1] / U).toFixed(2),
        'медиана', (dns[dns.length >> 1] / U).toFixed(2), 'мм');
    }
    /* удаляем висячие узлы (точки в зоне, где канат уже удалил часть модели) */
    const refs = [{ v: vertsFrom }, { v: wallFrom }, { v: wallTo }];
    let looseVerts = 0;
    {
      const c = compactVerts();
      if (c) looseVerts = applyCompact(c, refs);
      vertsFrom = refs[0].v; wallFrom = refs[1].v; wallTo = refs[2].v;
    }
    if (opts.dbg) console.log('[cut] висячих узлов убрано', looseVerts);

    const openLeft = rimScan().rim.length;
    if (openLeft) {
      /* остались дырки — сшивка не сошлась: откатываемся целиком */
      return { ok: false, why: `не удалось зашить стык кожи и канала (${openLeft} открытых рёбер)` };
    }
    /* сварка совпавших по месту узлов: иначе сетка закрыта по индексам, но
       «щиплется» — checkMesh видит 63 ребра с одинаковым обходом (стенд) */
    const welded = 0;
    const oriented = orientMesh();
    const windFaults = meshFaults();
    if (windFaults) {
      /* грубая отдельная панель (стекло, накладка): на петле из десятков
         узлов шов не сходится в принципе — говорим это прямо, а не «дефекты» */
      return { ok: false, why: `шов кожи и канала не сошёлся (${windFaults} дефектов сетки)` };
    }

    /* orientMesh выровнял обход ВСЕХ граней по соседям, поэтому отдельный
       разворот патча больше не нужен: он ломал согласованность (стенд ловил
       63 ребра с неверным обходом) */
    const flipped = false;
    return { ok: true, removedFaces, cutFaces, closedHoles, cutVerts: cutVerts.length, ring: ring.length, M, K, J,
      beltFaces, wallFaces: (M - 1) * K * 2, stations: M, L, R, vertsFrom, dn0, sealed,
      wallFrom, wallTo, welded,
      stS: stS.slice(), windFaults,
      volume: vol(), volBefore: vol0, flipped, oriented };
  }

  /** канат перестал быть отдельным объектом (впаян в кузов) — прячем/возвращаем.
      Так отмена и возврат работают и на геометрию, и на сам канат. */
  function setAbsorbed(rp, on) {
    rp.absorbed = !!on;
    if (on) {
      if (rp.mesh) detachFromScene(rp.mesh);
    } else if (!rp.mesh || !inScene(rp.mesh)) {
      rp.mesh = buildRopeMesh(rp);
    }
  }
  function inScene(obj) {
    const par = mesh.parent || mesh;
    return !!(par && par.children && par.children.includes(obj));
  }
  function pickRope() {
    for (let i = ropes.length - 1; i >= 0; i--) if (!ropes[i].absorbed) return i;
    return -1;
  }

  /** ◍ Впаять: наружная половина каната становится частью кузова.
      Поверхность под канатом поднимается ровно на профиль полуцилиндра
      (зеркало «Прожечь»), сам канат уходит из сцены: отдельного объекта
      больше нет, есть кузов с полукруглым ребром. Всё, что было ниже
      поверхности, не появляется вовсе — этих треугольников не существует. */
  /** Влить полуканат в кузов как геометрию — без единого сдвига кожи.
      Кузов при этом не деформируется: его вершины и грани остаются байт в байт,
      к ним добавляются вершины и грани полуканата (нижней половины не
      существует — она не создаётся вовсе). Так «половина каната» становится
      частью модели: один меш, один файл, каната как объекта сцены больше нет. */
  function weldHalfRope(rp) {
    const t = rp.tube || ropeTube(rp);
    const tp = t.positions, ti = t.index;
    const nNew = tp.length / 3;
    if (!nNew || !ti.length) return { added: 0, verts: 0, tris: 0 };
    const nc0 = count, oldCol = col;
    const newSrc = new Float32Array((count + nNew) * 3);
    newSrc.set(src.subarray(0, count * 3));
    newSrc.set(tp, count * 3);
    count += nNew;
    applySrc(newSrc);
    col = new Float32Array(count * 3).fill(1);
    col.set(oldCol.subarray(0, Math.min(oldCol.length, col.length)));
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const ni = new Uint32Array(liveIndex.length + ti.length);
    ni.set(liveIndex);
    for (let k = 0; k < ti.length; k++) ni[liveIndex.length + k] = ti[k] + nc0;
    setIndex(ni);
    /* топология: пересобираем по новой сетке, но исходные координаты узлов
       (pos0 — для «Сбросить») сохраняем, иначе сброс утащил бы старый кузов */
    const keep0 = pos0.slice();
    topo = buildTopology(src, liveIndex);
    resizeNodeArrays(topo.vk);
    vk = topo.vk; canon = topo.canon;
    pos0 = new Float32Array(vk * 3);
    pos0.set(keep0.subarray(0, Math.min(keep0.length, pos0.length)));
    for (let v = 0; v < count; v++) {
      const n = canon[v] * 3, o = v * 3;
      pos[n] = src[o]; pos[n + 1] = src[o + 1]; pos[n + 2] = src[o + 2];
      if (v >= nc0) { pos0[n] = src[o]; pos0[n + 1] = src[o + 1]; pos0[n + 2] = src[o + 2]; }
    }
    const nr = new Int32Array(vk), seen = new Uint8Array(vk);
    for (let v = 0; v < count; v++) {
      const c = canon[v];
      if (!seen[c]) { seen[c] = 1; nr[c] = v; }
    }
    topo.canon = canon; topo.rep = nr; topo.vk = vk; topo.count = count; topo.pos0 = pos0;
    topoDirty = false; nrm = null; hitCache = null;
    flush();
    return { added: nNew, verts: nNew, tris: ti.length / 3, rings: t.rings };
  }

  function fuseRope(i = ropeSel, opts = {}) {
    const rp = ropes[i];
    if (!rp || rp.absorbed) { syncInfo('впаивать нечего: сначала проведите канат по кузову'); return null; }
    const t0 = performance.now();
    const R = rp.radius;
    /* Как канат становится частью модели:
         'weld' (по умолчанию) — полуканат вливается в кузов как есть: кожа не
                    двигается вовсе, кузов получает грани полуканата;
         'groove'  — кожа вдавливается, остаётся канавка (след, самого каната нет);
         'ridge'   — кожа поднимается, остаётся выпуклое ребро. */
    const mode = opts.mode === 'groove' || opts.mode === 'ridge' ? opts.mode : 'weld';
    pushHist();                                     // отмена вернёт и кузов, и канат
    let st = null, welded = null;
    if (mode === 'weld') {
      welded = weldHalfRope(rp);
    } else {
      const path = rp.path.slice();
      /* нормали без выбросов: у кромки панели одиночная боковая нормаль уводила
         след за край (проверено стендом rope_half — 11 мм вместо 2.5) */
      path.nrms = opts.rawNormals ? rp.nrms : cleanNormals(rp.path, rp.nrms, opts.win || 3, opts.deg || 35);
      const Q = { 1: { spd: 3.5, limit: 20000, snap: false },
                  2: { spd: 5, limit: 80000, snap: true },
                  3: { spd: 6.5, limit: 160000, snap: true } }[ropeQual] || { spd: 5, limit: 80000, snap: true };
      st = carvePath(path, R, R, { sign: mode === 'ridge' ? 1 : -1, limit: Q.limit, spd: opts.spd || Q.spd,
        ringIters: opts.ringIters === undefined ? 3 : opts.ringIters,
        snap: opts.snap === undefined ? Q.snap : opts.snap, red: opts.red === undefined ? true : opts.red,
        minDot: opts.minDot, slab: opts.slab === undefined ? R * 0.75 : opts.slab });
      smoothNormalsNear(path, 4 * R, 6);
    }
    const L = pathLen(rp.path);
    const secs = (performance.now() - t0) / 1000;
    const name = rp.name;
    setAbsorbed(rp, true);
    ropeSel = pickRope();
    tintRopes();
    syncRopeRow();
    const out = { rope: name, mode, width: R * 2, depth: st ? st.maxd : 0, height: st ? st.maxd : 0,
      len: L, moved: st ? st.moved : welded.verts, added: st ? st.added : welded.verts,
      tris: welded ? welded.tris : 0, secs, vertsAfter: vk };
    rp.fuse = out;
    syncInfo(mode === 'weld'
      ? `◍ канат «${name}» стал частью кузова: полуканат влит в сетку как есть — ` +
        `+${welded.verts} вершин и +${welded.tris} граней, кожа не сдвинулась ни на йоту · ` +
        `длина ${(L / U).toFixed(1)} мм, ${(R * 2 / U).toFixed(2)} мм шириной · ${secs.toFixed(2)} с`
      : mode === 'ridge'
        ? `◍ канат «${name}» впаян ребром: ребро ${(st.maxd / U).toFixed(2)} мм высотой, ` +
          `${(R * 2 / U).toFixed(2)} мм шириной, длина ${(L / U).toFixed(1)} мм · ` +
          `новых точек ${st.added}, поднято ${st.moved} · ${secs.toFixed(2)} с`
        : `◍ канат «${name}» впаян в кузов: осталась канавка ${(R * 2 / U).toFixed(2)} мм шириной и ` +
          `${(st.maxd / U).toFixed(2)} мм глубиной, длина ${(L / U).toFixed(1)} мм · ` +
          `новых точек ${st.added}, вдавлено ${st.moved} · ${secs.toFixed(2)} с`);
    return out;
  }

  /** сохранить выбранный канат отдельным файлом — он и правда отдельный объект */
  function saveRope(kind = '3mf') {
    const rp = ropes[ropeSel];
    if (!rp) { syncInfo('канатов нет — сохранять нечего'); return null; }
    const t = rp.tube || ropeTube(rp);
    let bytes, name;
    if (kind === 'stl') {
      bytes = meshToSTL(t.positions, t.index, 'канат');
      name = `${rp.name}.stl`;
    } else {
      bytes = meshTo3mf(t.positions, t.index, {
        name: rp.name,
        meta: `Канат: ${(pathLen(rp.path) / U).toFixed(1)} мм, радиус ${(rp.radius / U).toFixed(2)} мм`
      });
      name = `${rp.name}.3mf`;
    }
    const res = downloadBytes(bytes, name, kind === 'stl' ? 'model/stl' : undefined);
    if (info) {
      info.innerHTML = `канат «${rp.name}» → <a href="${res.url}" download="${name}" ` +
        `style="color:var(--acc)">скачать ${name}</a> · ${(bytes.length / 1024).toFixed(0)} КБ`;
    }
    return { name, size: bytes.length, url: res.url };
  }

  /* ---------- 7. рамка: прямоугольник по осям экрана → зеркальная копия ----------
     Рамка рисуется на экране, поэтому её стороны всегда параллельны осям.
     Внутрь попадают только видимые узлы (маска лицевых граней) и только та
     сторона кузова, которой в рамке больше: иначе зеркалить нечего.
     «⇄ Зеркально» переносит выделение на другую сторону: каждая вершина там
     встаёт ровно в зеркальную точку выделения (y → −y), если зеркальная
     поверхность ближе «Радиуса». Топология не меняется — сетка остаётся
     замкнутой. */
  let marqueeEl = null;
  const marquee = () => (marqueeEl || (marqueeEl = $('sc-marquee')));
  const projV = new THREE.Vector3();
  function showMarquee(x0, y0, x1, y1) {
    const m = marquee();
    if (!m) return;
    m.style.display = 'block';
    m.style.left = Math.min(x0, x1) + 'px';
    m.style.top = Math.min(y0, y1) + 'px';
    m.style.width = Math.abs(x1 - x0) + 'px';
    m.style.height = Math.abs(y1 - y0) + 'px';
  }
  function hideMarquee() { const m = marquee(); if (m) m.style.display = 'none'; }
  /** точка модели → экран (пиксели), out = [x, y] */
  function screenOfPoint(x, y, z, out) {
    projV.x = x; projV.y = y; projV.z = z;
    if (mesh.localToWorld) mesh.localToWorld(projV);
    projV.project(camera);
    out[0] = (projV.x * 0.5 + 0.5) * innerWidth;
    out[1] = (-projV.y * 0.5 + 0.5) * innerHeight;
    return out;
  }
  function screenOf(v, out) {
    const o = v * 3;
    return screenOfPoint(pos[o], pos[o + 1], pos[o + 2], out);
  }
  /* ---------- куб-рамка: видимый бокс с ручками ----------
     Рамка теперь превращается в 3D-куб. Его тащат за центральную ручку, тянут
     за любую из шести граней (размер) и переворачивают кнопкой «⇄ Сторона»:
     куб переезжает на другую сторону, и зеркальная копия идёт в обратном
     направлении. Выделение считается по объёму куба, зеркальная копия берёт
     из него целые грани — так же, как раньше брала их из экранной рамки. */
  const HANDLE_MM = 1.1;      // ручка: 1.1 мм печати — ~11 px на экране
  const BOX_MIN_MM = 0.4;     // минимальная сторона куба
  const BOX_EPS_MM = 0.25;    // зазор от куба до плоскости симметрии
  const AXIS = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  let boxGroup = null, boxEdge = null, boxGhost = null, boxMove = null;
  const boxHandles = [];
  const boxRay = new THREE.Raycaster();
  const boxNdc = new THREE.Vector2();

  const boxSideIs = (b) => ((b.y0 + b.y1) > 0 ? 1 : -1);
  function inBox(x, y, z) {
    const b = boxSel;
    return !!b && x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && z >= b.z0 && z <= b.z1;
  }
  function boxCenter() {
    const b = boxSel;
    return [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, (b.z0 + b.z1) / 2];
  }
  function boxSize() {
    const b = boxSel;
    return [b.x1 - b.x0, b.y1 - b.y0, b.z1 - b.z0];
  }

  function ensureBox() {
    if (boxGroup) return boxGroup;
    if (!THREE.Group || !THREE.BoxGeometry || !THREE.EdgesGeometry) return null;
    boxGroup = new THREE.Group();
    boxGroup.name = 'sc-frame-box';
    boxGroup.frustumCulled = false;
    const edge = () => new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: 0xffc94d, depthTest: false, transparent: true, opacity: 1 }));
    boxEdge = edge(); boxEdge.renderOrder = 40;
    boxGhost = edge();
    boxGhost.material.color.setHex(0x38e1c4);
    boxGhost.material.opacity = 0.55;
    boxGhost.renderOrder = 39;
    boxGroup.add(boxEdge, boxGhost);
    const boxMat = (hex, op) => new THREE.MeshBasicMaterial({
      color: hex, depthTest: false, depthWrite: false, transparent: true, opacity: op });
    for (const [axis, sign] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {
      const h = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), boxMat(0xffc94d, 0.95));
      h.userData = { boxHandle: 'face', axis, sign };
      h.renderOrder = 41;
      boxGroup.add(h);
      boxHandles.push(h);
    }
    boxMove = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), boxMat(0x38e1c4, 0.95));
    boxMove.userData = { boxHandle: 'move' };
    boxMove.renderOrder = 42;
    boxGroup.add(boxMove);
    boxHandles.push(boxMove);
    boxGroup.visible = false;
    mesh.add(boxGroup);                      // в системе координат кузова
    return boxGroup;
  }

  /** поставить куб на место и нарисовать ручки; зеркальный «призрак» показывает,
      куда ляжет копия */
  function syncBoxView() {
    if (!boxSel || tool !== 'rect') {
      if (boxGroup) boxGroup.visible = false;
      return;
    }
    const g = ensureBox();
    if (!g) return;
    g.visible = true;
    const b = boxSel;
    const [cx, cy, cz] = boxCenter();
    const [sx, sy, sz] = boxSize();
    const hs = HANDLE_MM * U;
    boxEdge.position.set(cx, cy, cz);
    boxEdge.scale.set(Math.max(sx, 1e-3), Math.max(sy, 1e-3), Math.max(sz, 1e-3));
    boxGhost.position.set(cx, -cy, cz);
    boxGhost.scale.copy(boxEdge.scale);
    boxHandles.forEach((h) => {
      const ud = h.userData;
      if (ud.boxHandle === 'move') {
        h.position.set(cx, cy, cz);
        h.scale.setScalar(hs * 1.5);
        return;
      }
      h.position.set(
        cx + (ud.axis === 0 ? ud.sign * sx / 2 : 0),
        cy + (ud.axis === 1 ? ud.sign * sy / 2 : 0),
        cz + (ud.axis === 2 ? ud.sign * sz / 2 : 0));
      h.scale.setScalar(hs);
    });
  }
  function hideBoxView() { if (boxGroup) boxGroup.visible = false; }

  function syncBoxButtons() {
    const flip = $('sc-boxflip');
    if (flip) {
      flip.textContent = boxSel
        ? (boxTo > 0 ? '⇄ Сторона: на левую' : '⇄ Сторона: на правую')
        : '⇄ Сторона';
    }
    const drop = $('sc-boxdrop');
    if (drop) drop.classList.toggle('on', false);
  }

  /** выделение по объёму куба */
  function applyBoxSelection() {
    if (!boxSel) { reg.fill(0); regionN = 0; paintMarks(); return 0; }
    const b = boxSel;
    reg.fill(0);
    let n = 0;
    for (let v = 0; v < vk; v++) {
      if (dead[v]) continue;
      const o = v * 3;
      const x = pos[o], y = pos[o + 1], z = pos[o + 2];
      if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1 || z < b.z0 || z > b.z1) continue;
      reg[v] = 1; n++;
    }
    regionN = n;
    regFromRect = true;
    regionFront = null;
    paintMarks();
    return n;
  }

  function boxText() {
    if (!boxSel) return 'куба нет — растяните рамку по кузову';
    const [sx, sy, sz] = boxSize();
    const src = boxSideIs(boxSel) > 0 ? 'левая' : 'правая';
    const dst = boxTo > 0 ? 'левая' : 'правая';
    return `куб ${(sx / U).toFixed(1)} × ${(sy / U).toFixed(1)} × ${(sz / U).toFixed(1)} мм · ` +
      `${regionN} вершин · источник ${src} → копия ${dst}`;
  }

  /** новый куб по экранной рамке: габарит видимых узлов + вся толщина стороны */
  function boxFromRect(xa, ya, xb, yb, picked, side) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const v of picked) {
      const o = v * 3;
      if (pos[o] < x0) x0 = pos[o];
      if (pos[o] > x1) x1 = pos[o];
      if (pos[o + 2] < z0) z0 = pos[o + 2];
      if (pos[o + 2] > z1) z1 = pos[o + 2];
    }
    /* по толщине куб сразу берёт всю сторону: копия должна закрыть участок
       целиком, а не только то, что видно с одной точки */
    let y0 = Infinity, y1 = -Infinity;
    for (let v = 0; v < vk; v++) {
      if (dead[v]) continue;
      const o = v * 3;
      const x = pos[o], y = pos[o + 1], z = pos[o + 2];
      if ((y > 0 ? 1 : -1) !== side) continue;
      if (x < x0 || x > x1 || z < z0 || z > z1) continue;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (!isFinite(y0)) { y0 = side > 0 ? BOX_EPS_MM * U : -BOX_EPS_MM * U; y1 = y0; }
    const eps = BOX_EPS_MM * U, minS = BOX_MIN_MM * U;
    if (side > 0) { y0 = Math.max(y0, eps); y1 = Math.max(y1, y0 + minS); }
    else { y1 = Math.min(y1, -eps); y0 = Math.min(y0, y1 - minS); }
    if (x1 - x0 < minS) x1 = x0 + minS;
    if (z1 - z0 < minS) z1 = z0 + minS;
    boxSel = { x0, x1, y0, y1, z0, z1 };
    boxTo = -side;
    applyBoxSelection();
    syncBoxView();
    syncBoxButtons();
    return boxSel;
  }

  /* --- перетаскивание: центральная ручка двигает, шесть граней меняют размер --- */
  const localInv = () => {
    const m = new THREE.Matrix4().copy(mesh.matrixWorld);
    return m.invert ? m.invert() : m.getInverse(mesh.matrixWorld);
  };
  function localRay(clientX, clientY) {
    if (!camera || !mesh.matrixWorld) return null;
    boxNdc.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
    boxRay.setFromCamera(boxNdc, camera);
    const inv = localInv();
    const o = boxRay.ray.origin.clone().applyMatrix4(inv);
    const tip = boxRay.ray.origin.clone().add(boxRay.ray.direction).applyMatrix4(inv);
    const d = tip.sub(o);
    if (d.lengthSq() < 1e-12) return null;
    return { o, d: d.normalize() };
  }
  function localCamDir() {
    const d = new THREE.Vector3();
    camera.getWorldDirection(d);
    const inv = localInv();
    const o = new THREE.Vector3(0, 0, 0).applyMatrix4(inv);
    const t = new THREE.Vector3(0, 0, 0).add(d).applyMatrix4(inv);
    return t.sub(o).normalize();
  }
  function rayPlane(lr, p, n) {
    const dn = lr.d.x * n.x + lr.d.y * n.y + lr.d.z * n.z;
    if (Math.abs(dn) < 1e-6) return null;
    const t = ((p[0] - lr.o.x) * n.x + (p[1] - lr.o.y) * n.y + (p[2] - lr.o.z) * n.z) / dn;
    if (!isFinite(t)) return null;
    return [lr.o.x + lr.d.x * t, lr.o.y + lr.d.y * t, lr.o.z + lr.d.z * t];
  }
  /** ближайшая к лучу точка прямой p + t·a → сам параметр t */
  function rayAxis(lr, p, a) {
    const wx = lr.o.x - p[0], wy = lr.o.y - p[1], wz = lr.o.z - p[2];
    const b = lr.d.x * a[0] + lr.d.y * a[1] + lr.d.z * a[2];
    const dd = lr.d.x * wx + lr.d.y * wy + lr.d.z * wz;
    const ee = a[0] * wx + a[1] * wy + a[2] * wz;
    const den = 1 - b * b;
    if (Math.abs(den) < 1e-6) return null;
    return (ee - b * dd) / den;
  }
  function boxHit(clientX, clientY) {
    if (!boxSel || tool !== 'rect' || !boxGroup || !boxGroup.visible) return null;
    const lr = localRay(clientX, clientY);
    if (!lr) return null;
    if (boxGroup.updateMatrixWorld) boxGroup.updateMatrixWorld(true);
    boxNdc.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
    boxRay.setFromCamera(boxNdc, camera);
    const hits = boxRay.intersectObjects(boxHandles, false);
    return hits.length ? hits[0] : null;
  }
  function boxDragStart(h, e, grab) {
    if (!boxSel) return false;
    const lr = localRay(e.clientX, e.clientY);
    if (!lr) return false;
    const c = grab ? grab.slice() : boxCenter();
    const b = { ...boxSel };
    const ud = h ? (h.object.userData || {}) : { boxHandle: 'move' };
    if (ud.boxHandle === 'move') {
      const n = localCamDir();
      const p = rayPlane(lr, c, n);
      if (!p) return false;
      boxDrag = { kind: 'move', start: b, p0: p, plane: c, normal: n, side: boxSideIs(b) };
    } else {
      const axis = ud.axis | 0, sign = ud.sign | 0;
      const t0 = rayAxis(lr, c, AXIS[axis]);
      if (t0 === null) return false;
      const base = axis === 0 ? (sign > 0 ? b.x1 : b.x0)
        : axis === 1 ? (sign > 0 ? b.y1 : b.y0)
          : (sign > 0 ? b.z1 : b.z0);
      boxDrag = { kind: 'face', axis, sign, start: b, center: c, base, t0, side: boxSideIs(b) };
    }
    try { cvs.setPointerCapture(e.pointerId); } catch (_) {}
    return true;
  }
  function boxClampSide(b, side) {
    const eps = BOX_EPS_MM * U;
    if (side > 0) {
      if (b.y0 < eps) { const d = eps - b.y0; b.y0 += d; b.y1 += d; }
    } else if (b.y1 > -eps) {
      const d = -eps - b.y1; b.y0 += d; b.y1 += d;
    }
    return b;
  }
  function boxDragAt(e) {
    if (!boxDrag) return false;
    const lr = localRay(e.clientX, e.clientY);
    if (!lr) return false;
    const s = boxDrag.start;
    const minS = BOX_MIN_MM * U;
    if (boxDrag.kind === 'move') {
      const p = rayPlane(lr, boxDrag.plane, boxDrag.normal);
      if (!p) return false;
      const dx = p[0] - boxDrag.p0[0], dy = p[1] - boxDrag.p0[1], dz = p[2] - boxDrag.p0[2];
      const b = { x0: s.x0 + dx, x1: s.x1 + dx, y0: s.y0 + dy, y1: s.y1 + dy, z0: s.z0 + dz, z1: s.z1 + dz };
      boxSel = boxClampSide(b, boxDrag.side);
    } else {
      const t = rayAxis(lr, boxDrag.center, AXIS[boxDrag.axis]);
      if (t === null) return false;
      const v = boxDrag.base + (t - boxDrag.t0);
      const b = { ...s };
      if (boxDrag.axis === 0) {
        if (boxDrag.sign > 0) b.x1 = Math.max(v, b.x0 + minS); else b.x0 = Math.min(v, b.x1 - minS);
      } else if (boxDrag.axis === 1) {
        if (boxDrag.sign > 0) b.y1 = Math.max(v, b.y0 + minS); else b.y0 = Math.min(v, b.y1 - minS);
        boxClampSide(b, boxDrag.side);
      } else {
        if (boxDrag.sign > 0) b.z1 = Math.max(v, b.z0 + minS); else b.z0 = Math.min(v, b.z1 - minS);
      }
      boxSel = b;
    }
    applyBoxSelection();
    syncBoxView();
    syncInfo(boxText());
    return true;
  }
  function boxDragEnd() {
    if (!boxDrag) return false;
    boxDrag = null;
    syncBoxView();
    syncInfo(boxText());
    return true;
  }
  /** перевернуть куб на другую сторону — копия пойдёт в обратном направлении */
  function flipBox() {
    if (!boxSel) { syncInfo('куба нет — растяните рамку по кузову'); return false; }
    const b = boxSel;
    boxSel = { x0: b.x0, x1: b.x1, y0: -b.y1, y1: -b.y0, z0: b.z0, z1: b.z1 };
    boxTo = -boxTo;
    applyBoxSelection();
    syncBoxView();
    syncBoxButtons();
    syncInfo(boxText());
    return true;
  }
  /** убрать куб, выделение остаётся */
  function dropBox() {
    if (!boxSel) { syncInfo('куба уже нет'); return false; }
    boxSel = null;
    boxDrag = null;
    hideBoxView();
    syncBoxButtons();
    regFromRect = false;
    syncInfo(`куб убран, выделение осталось: ${regionN} вершин`);
    return true;
  }
  function showBox() { if (boxSel) { syncBoxView(); syncBoxButtons(); } }

  function inRectScreen(x, y, z) {
    if (!rectSel) return true;
    const sc = screenOfPoint(x, y, z, [0, 0]);
    return sc[0] >= rectSel.x0 - 1 && sc[0] <= rectSel.x1 + 1 &&
      sc[1] >= rectSel.y0 - 1 && sc[1] <= rectSel.y1 + 1;
  }
  function rectSelect(x0, y0, x1, y1) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1);
    const ya = Math.min(y0, y1), yb = Math.max(y0, y1);
    if (xb - xa < 5 || yb - ya < 5) { syncInfo('рамка слишком маленькая — растяните её по кузову'); return 0; }
    const c = hit((xa + xb) / 2, (ya + yb) / 2) || [0, 0, 0];
    computeFront(c);
    const sc = [0, 0];
    const picked = [];
    let sumY = 0;
    for (let v = 0; v < vk; v++) {
      if (dead[v] || !front[v]) continue;
      screenOf(v, sc);
      if (sc[0] < xa || sc[0] > xb || sc[1] < ya || sc[1] > yb) continue;
      picked.push(v); sumY += pos[v * 3 + 1];
    }
    if (!picked.length) { syncInfo('в рамке нет видимых узлов — растяните её по кузову'); return 0; }
    const meanY = sumY / picked.length;
    let half = 0;
    for (const v of picked) half = Math.max(half, Math.abs(pos[v * 3 + 1]));
    if (Math.abs(meanY) < half * 0.12) {
      reg.fill(0); regionN = 0; regionFront = null; paintMarks();
      syncInfo('рамка захватила обе стороны кузова — выделите часть одной стороны');
      return 0;
    }
    const side = meanY > 0 ? 1 : -1;
    rectSel = { x0: xa, y0: ya, x1: xb, y1: yb };
    regFromRect = true;
    boxFromRect(xa, ya, xb, yb, picked, side);
    syncInfo(boxText());
    return regionN;
  }

  /** Убрать грани с нулевой площадью и с двойным направленным ребром, дырку
      зашить: после вставки копии на кромке остаётся десяток таких граней. */
  function repairSeam(rounds = 6) {
    let fixed = 0;
    for (let r = 0; r < rounds; r++) {
      const dir = new Map();
      const dupe = new Set();
      for (let i = 0; i < liveIndex.length; i += 3) {
        const a = canon[liveIndex[i]], b = canon[liveIndex[i + 1]], c = canon[liveIndex[i + 2]];
        for (const [p, q] of [[a, b], [b, c], [c, a]]) {
          const k = p * 1000000 + q;
          const was = dir.get(k);
          if (was) dupe.add(k);
          dir.set(k, 1);
        }
      }
      const bad = new Uint8Array(vk);
      let nbad = 0;
      for (let i = 0; i < liveIndex.length; i += 3) {
        const a = canon[liveIndex[i]], b = canon[liveIndex[i + 1]], c = canon[liveIndex[i + 2]];
        const ao = a * 3, bo = b * 3, co = c * 3;
        const e1x = pos[bo] - pos[ao], e1y = pos[bo + 1] - pos[ao + 1], e1z = pos[bo + 2] - pos[ao + 2];
        const e2x = pos[co] - pos[ao], e2y = pos[co + 1] - pos[ao + 1], e2z = pos[co + 2] - pos[ao + 2];
        let badTri = Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) * 0.5 < 1e-9;
        if (!badTri) {
          for (const [p, q] of [[a, b], [b, c], [c, a]]) {
            if (dupe.has(p * 1000000 + q)) { badTri = true; break; }
          }
        }
        if (!badTri) continue;
        for (const v of [a, b, c]) if (!bad[v]) { bad[v] = 1; nbad++; }
      }
      if (!nbad) break;
      const res = deleteAndFill(topo, liveIndex, pos, bad);
      setIndex(res.index);
      fixed += nbad;
    }
    return fixed;
  }

  /* ---------- зеркальная копия: вырезать другую сторону и вставить копию ----------
     Это не подтягивание соседних вершин к зеркалу, а замена: часть другой стороны
     внутри зеркальной рамки удаляется, на её место встаёт полная копия выделенной
     части (свои вершины и треугольники), а кромка копии привязывается к ближайшим
     оставшимся вершинам — сетка остаётся замкнутой. */
  function mirrorCopy() {
    if (!regionN) { syncInfo('сначала выделите рамкой часть одной стороны кузова'); return 0; }
    let sumY = 0, n = 0;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let v = 0; v < vk; v++) {
      if (!reg[v] || dead[v]) continue;
      const o = v * 3;
      sumY += pos[o + 1]; n++;
      if (pos[o] < minX) minX = pos[o];
      if (pos[o] > maxX) maxX = pos[o];
      if (pos[o + 2] < minZ) minZ = pos[o + 2];
      if (pos[o + 2] > maxZ) maxZ = pos[o + 2];
    }
    if (!n) { syncInfo('в рамке нет живых вершин'); return 0; }
    const side = sumY / n > 0 ? 1 : -1;

    /* 1. что копируем — все грани этой стороны, попавшие в рамку (видимые и
          скрытые: копия должна закрыть рамку целиком, а не только то, что
          видно с одной точки). Ближе 1 ед. к плоскости симметрии не берём —
          там зеркало накладывается само на себя. */
    const patch = [];
    const inPatch = new Uint8Array(count);
    const inArea = (nd) => {
      const o = nd * 3;
      if (((pos[o + 1] > 0) ? 1 : -1) !== side) return false;
      if (Math.abs(pos[o + 1]) < 1) return false;          // сама плоскость симметрии
      if (!regFromRect) return !!reg[nd];
      if (boxSel) return inBox(pos[o], pos[o + 1], pos[o + 2]);
      return inRectScreen(pos[o], pos[o + 1], pos[o + 2]);
    };
    for (let f = 0; f < liveIndex.length; f += 3) {
      const a = liveIndex[f], b = liveIndex[f + 1], c = liveIndex[f + 2];
      const na = canon[a], nb = canon[b], nc = canon[c];
      if (dead[na] || dead[nb] || dead[nc]) continue;
      if (!inArea(na) || !inArea(nb) || !inArea(nc)) continue;
      patch.push(a, b, c);
      inPatch[a] = 1; inPatch[b] = 1; inPatch[c] = 1;
    }
    if (!patch.length) { syncInfo('в выделении нет целых граней — растяните рамку'); return 0; }

    /* 2. что вырезаем — ровно «след» копии на экране: силуэт выделенного участка
          проецируется в сетку пикселей, и вершина другой стороны вырезается,
          если её зеркало попадает в этот силуэт. Тогда кромка дыры совпадает с
          кромкой копии, и щель на стыке выходит узкой. */
    const pad = Math.max(brushR(), 12);
    const CELL = 2;                       // размер клетки силуэта, px
    let sMinX = Infinity, sMaxX = -Infinity, sMinY = Infinity, sMaxY = -Infinity;
    const sp = [0, 0];
    const patchScreen = new Map();        // «клетка» → 1
    const cellOf = (x, y) => Math.floor(x / CELL) + ':' + Math.floor(y / CELL);
    for (let i = 0; i < patch.length; i += 3) {
      const A = patch[i] * 3, B = patch[i + 1] * 3, C = patch[i + 2] * 3;
      const pa = screenOfPoint(src[A], -src[A + 1], src[A + 2], [0, 0]);
      const ax = pa[0], ay = pa[1];
      const pb = screenOfPoint(src[B], -src[B + 1], src[B + 2], [0, 0]);
      const bx = pb[0], by = pb[1];
      const pc = screenOfPoint(src[C], -src[C + 1], src[C + 2], [0, 0]);
      const cx = pc[0], cy = pc[1];
      if (!isFinite(ax + ay + bx + by + cx + cy)) continue;
      if (ax < sMinX) sMinX = ax; if (ax > sMaxX) sMaxX = ax;
      if (bx < sMinX) sMinX = bx; if (bx > sMaxX) sMaxX = bx;
      if (cx < sMinX) sMinX = cx; if (cx > sMaxX) sMaxX = cx;
      if (ay < sMinY) sMinY = ay; if (ay > sMaxY) sMaxY = ay;
      if (by < sMinY) sMinY = by; if (by > sMaxY) sMaxY = by;
      if (cy < sMinY) sMinY = cy; if (cy > sMaxY) sMaxY = cy;
      const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (Math.abs(area) < 1e-9) { patchScreen.set(cellOf(ax, ay), 1); continue; }
      const inv = 1 / area;
      const gx0 = Math.floor(Math.min(ax, bx, cx) / CELL) - 1, gx1 = Math.ceil(Math.max(ax, bx, cx) / CELL) + 1;
      const gy0 = Math.floor(Math.min(ay, by, cy) / CELL) - 1, gy1 = Math.ceil(Math.max(ay, by, cy) / CELL) + 1;
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const px = gx * CELL + CELL / 2, py = gy * CELL + CELL / 2;
          const w0 = ((bx - px) * (cy - py) - (cx - px) * (by - py)) * inv;
          const w1 = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < -0.02 || w1 < -0.02 || w2 < -0.02) continue;
          patchScreen.set(gx + ':' + gy, 1);
        }
      }
    }
    const del = new Uint8Array(vk);
    let delN = 0;
    for (let v = 0; v < vk; v++) {
      if (dead[v]) continue;
      const o = v * 3;
      if (((pos[o + 1] > 0) ? 1 : -1) === side) continue;
      if (pos[o] < minX - pad || pos[o] > maxX + pad) continue;
      if (pos[o + 2] < minZ - pad || pos[o + 2] > maxZ + pad) continue;
      screenOfPoint(pos[o], pos[o + 1], pos[o + 2], sp);
      if (!patchScreen.has(cellOf(sp[0], sp[1]))) continue;
      /* нормали не фильтруем: под копией должно исчезнуть ВСЁ, иначе копия
         ложится поверх старой поверхности и на стыке остаётся сетка заплаток */
      del[v] = 1; delN++;
    }
    if (!delN) { syncInfo('на другой стороне в этой рамке нечего заменять — сдвиньте рамку'); return 0; }

    /* 3. новые вершины — зеркало вершин копируемого участка */
    const newOf = new Int32Array(count).fill(-1);
    const addPos = [];
    let nv = count;
    for (let i = 0; i < count; i++) {
      if (!inPatch[i]) continue;
      newOf[i] = nv++;
      addPos.push(src[i * 3], -src[i * 3 + 1], src[i * 3 + 2]);
    }

    /* 4. индекс: что осталось + грани копии (обход в обратную сторону — зеркало
          переворачивает ориентацию) */
    const keep = [];
    let removedFaces = 0;
    const edgeUse = new Map();        // рёбра оставшейся части: сколько раз и куда
    for (let f = 0; f < liveIndex.length; f += 3) {
      const a = liveIndex[f], b = liveIndex[f + 1], c = liveIndex[f + 2];
      if (del[canon[a]] || del[canon[b]] || del[canon[c]]) { removedFaces++; continue; }
      keep.push(a, b, c);
    }
    if (!keep.length) { syncInfo('после вырезания ничего не осталось — уменьшите рамку'); return 0; }
    const vk2 = count + 8;
    for (let i = 0; i < keep.length; i += 3) {
      const a = keep[i], b = keep[i + 1], c = keep[i + 2];
      for (const [p, q] of [[a, b], [b, c], [c, a]]) {
        const k = p * vk2 + q, kr = q * vk2 + p;
        if (edgeUse.has(kr)) edgeUse.delete(kr); else edgeUse.set(k, 1);
      }
    }
    /* кромка дыры: рёбра, оставшиеся без пары */
    const hole = [];
    const holeSeen = new Set();
    for (const k of edgeUse.keys()) {
      const p = Math.floor(k / vk2), q = k - p * vk2;
      for (const v of [p, q]) if (!holeSeen.has(v)) { holeSeen.add(v); hole.push(v); }
    }

    /* граничные вершины копии: рёбра, встречающиеся в ней один раз */
    const pEdge = new Map();
    for (let i = 0; i < patch.length; i += 3) {
      const a = patch[i], b = patch[i + 1], c = patch[i + 2];
      for (const [p, q] of [[a, b], [b, c], [c, a]]) {
        const k = p * vk2 + q, kr = q * vk2 + p;
        if (pEdge.has(kr)) pEdge.delete(kr); else pEdge.set(k, 1);
      }
    }
    const pBound = [];
    const pSeen = new Set();
    for (const k of pEdge.keys()) {
      const p = Math.floor(k / vk2), q = k - p * vk2;
      for (const v of [p, q]) if (!pSeen.has(v)) { pSeen.add(v); pBound.push(v); }
    }

    /* 5. привязка кромки копии к ближайшим вершинам кромки дыры (1:1) */
    const cell = Math.max(pad, 12);
    const grid = new Map();
    const key = (x, y, z) => (Math.floor(x / cell) + 500) * 1000000 +
      (Math.floor(y / cell) + 500) * 1000 + Math.floor(z / cell) + 500;
    for (const v of hole) {
      const o = canon[v] * 3;
      const k = key(pos[o], pos[o + 1], pos[o + 2]);
      const a = grid.get(k); if (a) a.push(v); else grid.set(k, [v]);
    }
    /* медиана длины ребра — насколько близко должна лежать пара, чтобы её
       можно было сварить: далёкую сварку не делаем, иначе копия растягивается */
    const es = [];
    for (let f = 0; f < liveIndex.length; f += 3) {
      const a = canon[liveIndex[f]] * 3, b = canon[liveIndex[f + 1]] * 3;
      es.push(Math.hypot(pos[a] - pos[b], pos[a + 1] - pos[b + 1], pos[a + 2] - pos[b + 2]));
    }
    es.sort((a, b) => a - b);
    const edgeMed = es.length ? es[es.length >> 1] : 2;
    const weldMax = Math.max(edgeMed * 1.5, 1);
    const pairs = [];
    for (const v of pBound) {
      const i = newOf[v];
      if (i < 0) continue;
      const o = (i - count) * 3;
      const px = addPos[o], py = addPos[o + 1], pz = addPos[o + 2];
      const ix = Math.floor(px / cell), iy = Math.floor(py / cell), iz = Math.floor(pz / cell);
      let bd = Infinity, bv = -1;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const a = grid.get((ix + dx + 500) * 1000000 + (iy + dy + 500) * 1000 + (iz + dz + 500));
        if (!a) continue;
        for (const h of a) {
          const q = canon[h] * 3;
          const d = (pos[q] - px) ** 2 + (pos[q + 1] - py) ** 2 + (pos[q + 2] - pz) ** 2;
          if (d < bd) { bd = d; bv = h; }
        }
      }
      if (bv >= 0 && bd <= weldMax * weldMax) pairs.push([bd, i, bv]);
    }
    pairs.sort((a, b) => a[0] - b[0]);
    const weldOf = new Map();       // новый индекс → вершина оставшейся части
    const usedHole = new Set();
    for (const [d, i, h] of pairs) {
      if (usedHole.has(h) || weldOf.has(i)) continue;
      weldOf.set(i, h); usedHole.add(h);
    }

    /* 6. грани копии */
    for (let i = 0; i < patch.length; i += 3) {
      const a = newOf[patch[i]], b = newOf[patch[i + 1]], c = newOf[patch[i + 2]];
      if (a < 0 || b < 0 || c < 0) continue;
      const A = weldOf.has(a) ? weldOf.get(a) : a;
      const B = weldOf.has(c) ? weldOf.get(c) : c;
      const C = weldOf.has(b) ? weldOf.get(b) : b;
      if (A === B || B === C || C === A) continue;
      keep.push(A, B, C);
    }

    /* 7. применить: координаты, индекс, топология заново */
    pushHist();
    const nextPos = new Float32Array((count + addPos.length / 3) * 3);
    nextPos.set(src);
    nextPos.set(addPos, count * 3);
    count += addPos.length / 3;
    applySrc(nextPos);
    col = new Float32Array(count * 3).fill(1);
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    setIndex(Int32Array.from(keep));
    topo = buildTopology(src, liveIndex);
    vk = topo.vk; canon = topo.canon; pos0 = topo.pos0;
    topo.vk = vk; topo.count = count; topo.pos0 = pos0; topoDirty = false;
    resizeNodeArrays(Math.max(vk, reg.length, dead.length, added.length));
    pos = Float32Array.from(pos0);
    reg.fill(0); dead.fill(0); added.fill(0); pending.fill(0); front.fill(1);
    regionN = 0; delTotal = 0; regionFront = null; block = null; allow = null; nrm = null;

    /* 8. остатки кромки (где привязка не нашлась) зашиваем треугольниками */
    const res = deleteAndFill(topo, liveIndex, pos, new Uint8Array(vk));
    setIndex(res.index);
    const fixedV = repairSeam();

    free = freeMask(topo, reg);
    clearDots(); paintMarks(); updateAddedDots();
    flush();
    const m = checkMesh(topo, liveIndex, pos, U);
    const bad = m.openEdges + m.flipEdges + m.nonManifold + m.degenerate;
    const sideName = side > 0 ? ['левая', 'правая'] : ['правая', 'левая'];
    if (info) {
      info.innerHTML = `скопировано с ${sideName[0]} на ${sideName[1]}: <b>${removedFaces}</b> граней ` +
        `(${delN} вершин) заменено копией из <b>${patch.length / 3}</b> граней, ` +
        `новых вершин ${addPos.length / 3}, привязано к ближайшим ${weldOf.size}` +
        (res.addedFaces ? `, зашито кромкой ${res.addedFaces}` : '') +
        (fixedV ? `, подчищено ${fixedV}` : '') + ' · сетка ' +
        (bad ? `<span style="color:var(--warn)">⚠ дыр ${m.openEdges}, перевёрнутых ${m.flipEdges}, ` +
          `вырожденных ${m.degenerate}</span>` : 'цела (0 дыр, 0 перевёрнутых, 0 вырожденных)');
    }
    return patch.length / 3;
  }

  /* ---------- 5. измерение ---------- */
  function addMeasurePoint(clientX, clientY) {
    const c = hitPoint(clientX, clientY);
    if (!c) return;
    if (measPts.length >= 2) measPts = [];
    measPts.push(c);
    const arr = measGeo.attributes.position.array;
    if (measPts.length === 1) {
      measLine.visible = false;
      if (info) info.textContent = 'измерение: поставьте вторую точку';
    } else {
      const [a, b] = measPts;
      arr[0] = a[0]; arr[1] = a[1]; arr[2] = a[2];
      arr[3] = b[0]; arr[4] = b[1]; arr[5] = b[2];
      measGeo.attributes.position.needsUpdate = true;
      measGeo.computeBoundingSphere();
      measLine.visible = true;
      const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / U;
      const dx = Math.abs(b[0] - a[0]) / U, dy = Math.abs(b[1] - a[1]) / U, dz = Math.abs(b[2] - a[2]) / U;
      if (info) {
        info.innerHTML = `расстояние <b>${d.toFixed(2)} мм</b> · по осям ` +
          `${dx.toFixed(2)} × ${dy.toFixed(2)} × ${dz.toFixed(2)} мм ` +
          `<span style="color:var(--dim)">(клик — новая пара)</span>`;
      }
    }
  }

  /* ---------- зашивка дырки ---------- */
  function applyErase(n) {
    if (!n) return;
    /* кромка, которая была ДО ластика: её нельзя зашивать (край открытой части) */
    ensureTopo();
    const preBoundary = boundaryEdgeKeys(topo, liveIndex);
    const res = deleteAndFill(topo, liveIndex, pos, dead, null, preBoundary);
    setIndex(res.index);
    clearDots();
    let regNow = 0, delNow = 0;
    for (let v = 0; v < vk; v++) { if (reg[v]) regNow++; if (dead[v]) delNow++; }
    regionN = regNow; delTotal = delNow; regionFront = null;
    nrm = null;
    paintMarks();
    flush();
    if (info) {
      info.textContent = `удалено точек: ${n}` +
        (res.extraDeleted ? ` (+${res.extraDeleted} на кромке)` : '') +
        ` · убрано граней ${res.removedFaces} · зашито дырок: ${res.holes} ` +
        `(${res.addedFaces} треугольников) · поверхность снова замкнута`;
    } else {
      syncInfo();
    }
    return res;
  }

  /* ---------- снять выделение ---------- */
  function deselect() {
    if (!regionN) { syncInfo('выделения нет — закрасьте участок кистью'); return 0; }
    const n = regionN;
    pushHist();                       // выделение можно вернуть через Ctrl+Z
    reg.fill(0); regionN = 0; regionFront = null; rectSel = null; regFromRect = false;
    boxSel = null; boxDrag = null; hideBoxView(); syncBoxButtons();
    paintMarks();
    syncInfo(`выделение снято: ${n} вершин`);
    return n;
  }

  /* ---------- действия с закрашенной областью ---------- */
  function needRegion() {
    if (regionN) return true;
    syncInfo('сначала закрасьте участок кистью');
    return false;
  }
  function symAfter(before) {
    if (!sym || !before) return 0;
    const m = mirrorDeltas(topo, pos, before, 2.5);
    nrm = null;
    return m.moved;
  }

  /** Центр и радиус закрашенной области. */
  function regionBall() {
    let cx = 0, cy = 0, cz = 0, n = 0;
    for (let v = 0; v < vk; v++) if (reg[v]) { cx += pos[v * 3]; cy += pos[v * 3 + 1]; cz += pos[v * 3 + 2]; n++; }
    if (!n) return null;
    cx /= n; cy /= n; cz /= n;
    let R = 0;
    for (let v = 0; v < vk; v++) {
      if (!reg[v]) continue;
      const d = Math.hypot(pos[v * 3] - cx, pos[v * 3 + 1] - cy, pos[v * 3 + 2] - cz);
      if (d > R) R = d;
    }
    return { c: [cx, cy, cz], R, n };
  }
  /** Сгустить закрашенную область перед действием: иначе «Выдавить» на грубой
      сетке поднимает 3 узла — получается шип, а не плоскость/купол. */
  function refineRegion(extra = 0) {
    const rb = regionBall();
    if (!rb) return 0;
    const r = rb.R + extra;
    const target = Math.max(r / 4, detailFor(r) * 0.6, 0.1 * U);
    const inRegion = (ia, ib) => reg[canon[ia]] === 1 && reg[canon[ib]] === 1;
    const n = refineSphere(rb.c, r * 1.15, target, 4000, inRegion);
    if (n) { ensureTopo(); regionFront = null; nrm = null; }
    return n;
  }
  function smoothOnce() {
    if (!needRegion()) return;
    const steps = Math.max(4, Math.round(amount / 100 * MAXSTEPS));
    pushHist();
    refineRegion();
    const before = sym ? Float32Array.from(pos) : null;
    const before0 = Float32Array.from(pos);
    free = freeMask(topo, reg);
    const rg = frontMaskedRegion();
    const w = boundaryFalloff(topo, rg, 4);
    const p = smoothDiffuse(topo, freeMask(topo, rg), steps, LAMBDA, pos);
    for (let v = 0; v < vk; v++) {
      if (w[v] >= 1) continue;
      const o = v * 3;
      for (let c = 0; c < 3; c++) p[o + c] = pos[o + c] + (p[o + c] - pos[o + c]) * w[v];
    }
    clampFlips(p, before0, topo.tris);
    pos.set(p);
    const mirrored = symAfter(before);
    nrm = null;
    flush();
    let dmax = 0, moved = 0;
    for (let v = 0; v < vk; v++) {
      if (!rg[v]) continue;
      const o = v * 3;
      const d = Math.hypot(pos[o] - before0[o], pos[o + 1] - before0[o + 1], pos[o + 2] - before0[o + 2]);
      if (d > 1e-9) moved++;
      if (d > dmax) dmax = d;
    }
    if (info) {
      info.textContent = `сглажено: ${moved} вершин из ${regionN}, макс. сдвиг ${(dmax / U).toFixed(3)} мм` +
        (mirrored ? ` · зеркально повторено на ${mirrored}` : '');
    }
  }

  function flattenOnce() {
    if (!needRegion()) return;
    pushHist();
    refineRegion();
    const before = sym ? Float32Array.from(pos) : null;
    const soft = Math.max(1, Math.min(3, Math.round(Math.sqrt(regionN) / 3)));
    const preF = Float32Array.from(pos);
    const res = flattenRegion(topo, pos, frontMaskedRegion(), liveIndex, 1, soft);
    clampFlips(pos, preF, topo.tris, 0.05, 6, 0.15);
    symAfter(before);
    nrm = null;
    flush();
    if (info) {
      info.textContent = res.moved
        ? `выровнено: ${res.moved} вершин легли в плоскость (макс. ${(res.maxd / U).toFixed(2)} мм)`
        : 'область слишком узкая — закрасьте участок пошире';
    }
  }

  function sharpenOnce() {
    if (!needRegion()) return;
    pushHist();
    refineRegion();
    const before = sym ? Float32Array.from(pos) : null;
    const soft = Math.max(1, Math.min(3, Math.round(Math.sqrt(regionN) / 3)));
    const pre = Float32Array.from(pos);
    const res = sharpenRegion(topo, pos, frontMaskedRegion(), liveIndex, 0.5, 3, soft);
    clampFlips(pos, pre, topo.tris);
    symAfter(before);
    nrm = null;
    flush();
    if (info) info.textContent = `обострено: ${res.moved} вершин (макс. ${(res.maxd / U).toFixed(3)} мм)`;
  }

  /** ⇢ Расслабить: узлы ровнее, форма та же. */
  function relaxOnce() {
    if (!needRegion()) return;
    pushHist();
    const before = sym ? Float32Array.from(pos) : null;
    const pre = Float32Array.from(pos);
    const steps = Math.max(2, Math.round(amount / 100 * 12));
    const res = relaxRegion(topo, pos, frontMaskedRegion(), steps, 0.5);
    clampFlips(pos, pre, topo.tris, 0.05, 6, 0.15);
    symAfter(before);
    nrm = null;
    flush();
    if (info) info.textContent = `расслаблено: ${res.moved} вершин, макс. сдвиг ${(res.maxd / U).toFixed(3)} мм (форма не меняется)`;
  }

  /** ⇤ Защемить: стянуть область к её центру вдоль поверхности. */
  function pinchOnce() {
    if (!needRegion()) return;
    pushHist();
    const before = sym ? Float32Array.from(pos) : null;
    const pre = Float32Array.from(pos);
    const amt = Math.max(0.05, Math.min(0.6, amount / 200));
    const res = pinchRegion(topo, pos, frontMaskedRegion(), amt, 2);
    clampFlips(pos, pre, topo.tris, 0.05, 6, 0.15);
    symAfter(before);
    nrm = null;
    flush();
    if (info) info.textContent = `защемлено: ${res.moved} вершин, к центру на ${(res.maxd / U).toFixed(2)} мм`;
  }

  /** ＋ Шире / － Уже: выделение растёт или сжимается по кольцам рёбер. */
  function growOnce(k) {
    if (!needRegion()) return;
    pushHist();
    ensureTopo();
    const n = k > 0 ? growRegion(topo, reg, k) : shrinkRegion(topo, reg, -k);
    regionN = 0;
    for (let v = 0; v < vk; v++) if (reg[v]) regionN++;
    regionFront = null;
    paintMarks();
    flush();
    if (info) info.textContent = `${k > 0 ? 'выделение шире' : 'выделение уже'} на ${Math.abs(n)} вершин · всего ${regionN}`;
  }

  /** ⇋ Инверсия: всё видимое, кроме закрашенного. */
  function invertRegion() {
    pushHist();
    ensureTopo();
    /* центр — по текущей закраске (или по габариту сетки, если пусто): по нему
       строится маска «видимых граней», чтобы инверсия не залезла на изнанку */
    let cx = 0, cy = 0, cz = 0, n = 0;
    for (let v = 0; v < vk; v++) if (reg[v]) { cx += pos[v * 3]; cy += pos[v * 3 + 1]; cz += pos[v * 3 + 2]; n++; }
    if (n) { cx /= n; cy /= n; cz /= n; }
    else {
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      for (let v = 0; v < vk; v++) {
        mnx = Math.min(mnx, pos[v * 3]); mxx = Math.max(mxx, pos[v * 3]);
        mny = Math.min(mny, pos[v * 3 + 1]); mxy = Math.max(mxy, pos[v * 3 + 1]);
        mnz = Math.min(mnz, pos[v * 3 + 2]); mxz = Math.max(mxz, pos[v * 3 + 2]);
      }
      cx = (mnx + mxx) / 2; cy = (mny + mxy) / 2; cz = (mnz + mxz) / 2;
    }
    if (frontOnly) computeFront([cx, cy, cz]);
    let k = 0;
    const nr = new Uint8Array(vk);
    for (let v = 0; v < vk; v++) if ((!frontOnly || front[v]) && !reg[v]) { nr[v] = 1; k++; }
    reg = nr; regionN = k; regionFront = null;
    paintMarks();
    flush();
    if (info) info.textContent = `инверсия: выделено ${k} вершин`;
  }

  function extrude(sign) {
    if (!needRegion()) return;
    pushHist();
    refineRegion();
    const before = sym ? Float32Array.from(pos) : null;
    const soft = Math.max(1, Math.min(4, Math.round(Math.sqrt(regionN) / 3)));
    const pre = Float32Array.from(pos);
    const res = offsetRegion(topo, pos, frontMaskedRegion(), sign * depthD(), getNormals(), soft);
    clampFlips(pos, pre, topo.tris);
    const mirrored = symAfter(before);
    nrm = null;
    flush();
    if (info) {
      info.textContent = res.moved
        ? `${sign > 0 ? 'выдавлено' : 'вдавлено'} на ${depthMM.toFixed(2)} мм · ` +
          `сдвинуто ${res.moved} из ${regionN} вершин` +
          (mirrored ? ` · зеркально ${mirrored}` : '')
        : 'область слишком узкая — закрасьте участок пошире';
    }
  }

  function runCheck() {
    const r = checkMesh(topo, liveIndex, pos, U);
    const ok = r.watertight;
    if (info) {
      info.innerHTML =
        `<b style="color:${ok ? 'var(--acc)' : 'var(--warn)'}">` +
        (ok ? 'сетка замкнута — печатать можно' : 'есть дефекты сетки') + '</b><br>' +
        `граней ${r.faces.toLocaleString('ru-RU')}, вершин ${r.vertices.toLocaleString('ru-RU')} · ` +
        `дыр ${r.openEdges}, несогласованных рёбер ${r.flipEdges}, неманифолдных ${r.nonManifold}, вырожденных ${r.degenerate}<br>` +
        `объём ${(r.volumeMM3 / 1000).toFixed(1)} см³ · габарит ` +
        `${r.sizeMM.map(x => x.toFixed(1)).join(' × ')} мм · мин. ребро ` +
        (r.minEdgeMM < 0.01 ? `${(r.minEdgeMM * 1000).toFixed(1)} мкм` : `${r.minEdgeMM.toFixed(3)} мм`);
    }
    return r;
  }

  /* ---------- интерфейс ---------- */
  const $ = (id) => document.getElementById(id);
  const btnMode  = $('sc-mode');
  const btnDel   = $('sc-del');
  const btnPen   = $('sc-pen');
  const btnShape = $('sc-shape');
  const btnMeas  = $('sc-measure');
  const btnRect  = $('sc-rect');
  const btnGroove = $('sc-groove');
  const btnRope   = $('sc-rope');
  const btnLite   = $('sc-lite');
  const ropeW     = $('sc-ropew');
  const btnPoint = $('sc-point');
  const btnSym   = $('sc-sym');
  const rows     = Array.from(document.querySelectorAll('.sc-row'));
  const hint     = $('sc-hint');
  const info     = $('sc-info');
  const chip     = $('sc-toolchip');
  const TOOL_NAMES = { select: 'участок', erase: 'ластик', pen: 'перо', shape: 'фигура',
    point: 'точка', measure: 'измерение', rect: 'рамка', groove: 'борозда', rope: 'канат',
    lite: 'упрощение' };
  function syncChip() {
    if (!chip) return;
    if (!tool) { chip.textContent = 'просмотр'; chip.classList.add('idle'); return; }
    chip.classList.remove('idle');
    chip.textContent = TOOL_NAMES[tool] || tool;
  }
  const HINTS = {
    select: hint ? hint.innerHTML : '',
    erase: 'Левой кнопкой <b>сотрите</b> лишние точки: они подсвечиваются красными ' +
      'точками и уходят по отпусканию кнопки, а дырка зашивается треугольниками по ' +
      'своей кромке — поверхность сама соединится с ближайшими оставшимися точками. ' +
      'С зажатым <b>Shift</b> — точечно: уходит один ближайший узел, кисть не работает.',
    pen: 'Левой кнопкой <b>ведите по поверхности</b>: под пером остаётся валик ' +
      'высотой «Глубина» и шириной «Кисть» — высота не копится за штрих, сколько ' +
      'бы вы ни водили мышью. С зажатым <b>Shift</b> — канавка (внутрь).',
    shape: 'Левой кнопкой <b>поставьте фигуру</b> на кузов (● сфера / ▮ цилиндр / ' +
      '■ куб, размер — «Кисть», глубина — «Глубина»). В пятне касания сетка сначала ' +
      'сгущается — добавляются точки по размеру кисти, — а потом эти точки ' +
      'вдавливаются на полную глубину: штамп получается жёстким, с плоским дном и ' +
      'резкой кромкой. Сгущение работает и на грубой сетке (куб с рёбрами 20 мм), ' +
      'и на мелочи: грань отбирается по расстоянию до треугольника, а не до его ' +
      'центра. С зажатым <b>Shift</b> — купол наружу.',
    measure: 'Два клика по поверхности — расстояние в мм (и разница по осям). ' +
      'Третий клик начинает новую пару.',
    rect: '<b>Растяните рамку</b> по кузову — на её месте встанет <b>куб</b> (жёлтый), ' +
      'а бирюзовый рядом показывает, куда ляжет копия. Куб можно <b>тащить за центр</b> ' +
      '(зелёная ручка) или <b>Shift + протяжка внутри куба</b>, ' +
      'и <b>тянуть за шесть граней</b> (жёлтые ручки) — размер меняется по ' +
      'осям кузова. Кнопка «<b>⇄ Сторона</b>» переворачивает куб на другую сторону, то есть ' +
      'меняет направление зеркалирования. Дальше «<b>⇄ Зеркально</b>» — часть другой ' +
      'стороны под кубом <b>вырезается</b>, а на её место встаёт <b>полная копия</b> ' +
      'выделенного (свои вершины и грани, зеркало y → −y); кромка копии привязывается к ' +
      'ближайшим оставшимся вершинам, щели зашиваются треугольниками — сетка остаётся ' +
      'замкнутой. «Радиус» — в каких пределах искать эти ближайшие вершины. ' +
      'Копия отменяется Ctrl+Z, «✕ Убрать куб» оставляет выделение.',
    groove: '<b>Протяните линию по кузову</b> — вдоль неё, на всю длину протяжки, ' +
      'встанет <b>канавка сечением в половину цилиндра</b> (ширина = ползунок «Ширина», ' +
      'глубина = «Глубина»; глубина, равная половине ширины, даёт ровный полукруг). ' +
      'Торцы плоские, кромка плавная. ' +
      'Сначала в полосе появляется <b>новый набор точек</b> (сетка сгущается), и только ' +
      'эти точки вдавливаются: дно плоское, глубина одинаковая по всей длине, стенки ' +
      'резкие. Кузов вне полосы <b>не двигается</b> — скелет модели остаётся на месте. ' +
      '<b>Кисть</b> задаёт ширину желоба, <b>Глубина</b> — глубину. Протяжка всегда ' +
      'прямая: линия проводится между точкой нажатия и точкой отпускания — так контуры ' +
      'дверей получаются ровными.',
    lite: '<b>Точечное упрощение сетки</b>: ведите кистью по участку, где граней слишком ' +
      'много, — под ней стягиваются рёбра короче шага. Шаг задаёт «<b>Степень</b>»: 4…16 ' +
      'вершин поперёк кисти (25 % ≈ 7, 100 % ≈ 16), то есть чем больше степень, тем грубее ' +
      'сетка остаётся после штриха. Работают только <b>интерьерные</b> рёбра (ровно две ' +
      'смежные грани), с условием связи и проверкой выворотов — дыр, игл и немногообразных ' +
      'кромок не появляется; кузов вне кисти не меняется. Отменяется <b>Ctrl+Z</b>.',
    rope: '<b>Проведите по кузову</b> — канат ложится по граням (каждая его ' +
      'точка это попадание в треугольник), радиус — ползунок «Толщина». По отпусканию ' +
      'кнопки канат становится <b>отдельным объектом</b> сцены: своя трубка, свой ' +
      'материал, своё имя «Канат N»; кузов при этом не меняется. Кнопка ' +
      '«<b>🔥 Прожечь</b>» <b>встраивает канат в кузов</b>: грани кожи внутри ' +
      'следа удаляются, на их место встают грани самого каната (полуцилиндр ' +
      'радиуса R — ширина 2R, глубина R, плюс два полукруглых торца), между ' +
      'кромкой кожи и каналом зашивается лента. Узлы кожи не двигаются ни на ' +
      'единицу, каната как объекта сцены не остаётся — кузов и канал в одном ' +
      'меше. Отменяется <b>Ctrl+Z</b> (вернёт и кузов, и канат); ' +
      '«⌫ Убрать» убирает канат, не трогая кузов. ' +
      '«<b>② По 2 точкам</b>» — канат ставится двумя кликами. «<b>✥ Правка</b>» — ' +
      'тянете оранжевую ручку на конце: канат удлиняется или укорачивается; ' +
      'тянете середину: сдвигается только часть пути, а концы остаются на месте. ' +
      'При правке канат — <b>самостоятельный объект</b>: он идёт за мышью в ' +
      'плоскости взгляда, ни к каким граням не прибит и в кузов не проваливается ' +
      '(внутрь его не пускает только проверка «не ниже кожи»). «🔥 Прожечь» у ' +
      'висящего каната режет по его тени на кузове.',
    point: '<b>Клик или протяжка по кузову</b> — новая точка ровно на существующей ' +
      'грани (грань делится на три, новой поверхности не появляется). Сразу после ' +
      'вставки ближайшие узлы притягиваются к новой точке (перевороты рёбер по ' +
      'Делоне), поэтому «иголок» не остаётся. Появляются зелёные метки. Ближе 15 % ' +
      'к вершинам грани точка не ставится — иначе получились бы вырожденные ' +
      'треугольники.'
  };

  function syncInfo(note) {
    syncChip();
    const regRow = $('sc-regrow');
    if (regRow) {
      regRow.classList.toggle('hd', !regionN);
      const btn = $('sc-deselect');
      if (btn && regionN) btn.textContent = `✕ Снять выделение · ${regionN}`;
    }
    if (!info) return;
    if (note) { info.textContent = note; return; }
    const faces = liveIndex.length / 3;
    if (tool === 'erase') {
      info.textContent = `ластик ${brushMM.toFixed(1)} мм · в сетке ${faces} граней`;
    } else if (tool === 'point') {
      info.textContent = `точек добавлено ${addedTotal} · узлов ${vk}, граней ${faces}` +
        (frontOnly ? ' · только видимые грани' : '');
    } else if (tool === 'pen') {
      info.textContent = `перо ${brushMM.toFixed(1)} мм, высота ${depthMM.toFixed(2)} мм` +
        ` · в сетке ${faces} граней`;
    } else if (tool === 'shape') {
      info.textContent = `фигура «${SHAPE_NAMES[shapeKind]}»: радиус ${brushMM.toFixed(1)} мм, ` +
        `глубина ${depthMM.toFixed(2)} мм`;
    } else if (tool === 'groove') {
      info.textContent = `борозда: ширина ${brushMM.toFixed(2)} мм, глубина ` +
        `${depthMM.toFixed(2)} мм · протяните линию по кузову` + (grooveInfo
          ? ` · прошлая: ${(grooveInfo.len / U).toFixed(0)} мм` : '');
    } else if (tool === 'lite') {
      const across = Math.max(4, Math.min(16, Math.round(4 + amount / 100 * 12)));
      info.textContent = `упрощение: кисть ${brushMM.toFixed(1)} мм, шаг рёбер до ` +
        `${(2 * brushR() / across / U).toFixed(2)} мм (${across} вершин поперёк) · в сетке ${faces} граней`;
    } else if (tool === 'measure') {
      info.textContent = 'измерение: два клика по поверхности';
    } else if (regionN) {
      const pct = (100 * regionN / vk).toFixed(0);
      info.textContent = `выбрано ${regionN} вершин (${pct} %), ` +
        `за нажатие ${Math.max(4, Math.round(amount / 100 * MAXSTEPS))} итераций`;
    } else {
      info.textContent = 'область не выбрана — закрасьте участок кистью';
    }
  }

  function syncRows() {
    const on = !!tool;
    rows.forEach(r => r.classList.toggle('hd', !on));
    if (hint) hint.classList.toggle('hd', !on);
    if (!on) return;
    const show = (id, v) => { const e = $(id); if (e) e.classList.toggle('hd', !v); };
    show('sc-amtrow', tool === 'select' || tool === 'lite');
    show('sc-actions', tool === 'select' || tool === 'rect');
    show('sc-boxrow', tool === 'rect');
    show('sc-extrude-row', tool === 'select' || tool === 'rect');
    show('sc-pinchrow', tool === 'select' || tool === 'rect');
    show('sc-shaperow', tool === 'shape');
    show('sc-roperow', tool === 'rope' || ropes.length > 0);
    show('sc-fallrow', tool !== 'measure' && tool !== 'point' && tool !== 'erase' && tool !== 'rope');
    const depthRow = $('sc-depthrow');
    if (depthRow) depthRow.classList.toggle('hd',
      tool === 'erase' || tool === 'measure' || tool === 'point' || tool === 'lite');
    /* у рамки ползунок — не кисть, а радиус поиска зеркальной пары */
    const brushRow = $('sc-brushrow');
    if (brushRow) brushRow.classList.toggle('hd', tool === 'measure' || tool === 'point' || tool === 'rope');
    const btag = $('sc-brushtag');
    if (btag) btag.textContent = tool === 'rect' ? 'Радиус' : tool === 'groove' ? 'Ширина' : 'Кисть';
  }

  function syncControls() {
    const on = !!tool;
    const MB = THREE.MOUSE;
    if (on) {
      controls.mouseButtons = { LEFT: null, MIDDLE: MB.DOLLY, RIGHT: MB.ROTATE };
      controls.touches = { ONE: null, TWO: MB.DOLLY_ROTATE };
    } else {
      controls.mouseButtons = { LEFT: MB.ROTATE, MIDDLE: MB.DOLLY, RIGHT: MB.PAN };
      controls.touches = { ONE: MB.ROTATE, TWO: MB.DOLLY_PAN };
    }
    renderer.domElement.style.cursor = !on ? ''
      : tool === 'erase' || tool === 'lite' ? 'cell' : tool === 'shape' ? 'copy'
      : tool === 'measure' ? 'crosshair' : tool === 'rope' ? 'copy' : 'crosshair';
  }

  /* подписи кнопок кистей: цифра = горячая клавиша */
  function syncToolButtons() {
    const tag = (btn, v, onText, offText) => {
      if (!btn) return;
      btn.classList.toggle('on', v);
      btn.textContent = v ? onText : offText;
    };
    tag(btnMode, tool === 'select', '■ Готово (участок)', '1 ✎ Участок');
    tag(btnDel, tool === 'erase', '■ Готово (ластик)', '2 ⌫ Ластик');
    tag(btnPen, tool === 'pen', '■ Готово (перо)', '3 ✏ Рисовать');
    tag(btnShape, tool === 'shape', '■ Готово (фигура)', '4 ◆ Фигура');
    tag(btnPoint, tool === 'point', '■ Готово (точка)', '5 ✚ Точка');
    tag(btnMeas, tool === 'measure', '■ Готово (измерение)', '6 📏 Измерить');
    tag(btnRect, tool === 'rect', '■ Готово (рамка)', '7 ▭ Рамка');
    tag(btnGroove, tool === 'groove', '■ Готово (борозда)', '8 ╱ Борозда');
    tag(btnRope, tool === 'rope', '■ Готово (канат)', '9 ╱ Канат');
    tag(btnLite, tool === 'lite', '■ Готово (упрощение)', '− ⊽ Упростить');
  }

  /* ---------- у каждого инструмента свои настройки ----------
     Кисть, глубина и степень были общими: выставив ширину борозды 4 мм,
     вы возвращались к «Участку» с кистью 4 мм, а рамка брала ту же четвёрку
     как радиус поиска пары. Теперь каждый инструмент помнит своё и возвращает
     ползунки на место при переключении. */
  const TOOL_CFG = Object.create(null);
  /* «Кисть» у лепки, ластика, пера, фигуры и точки — одна и та же величина:
     настроил один раз — остальные видят её же. А «Ширина» борозды, «Радиус»
     рамки и «Степень» упрощения — свои: это разные числа в одном ползунке. */
  const BRUSH_TOOLS = ['select', 'erase', 'pen', 'shape', 'point'];
  const cfgKey = (t) => (BRUSH_TOOLS.indexOf(t) >= 0 ? 'brush' : t);
  let fallNow = 'smooth';
  /* у нового инструмента настроек ещё нет — берём текущие ползунки: так
     «Упростить», впервые включённая с кистью 6 мм, начнёт с тех же 6 мм,
     а дальше уже помнит своё */

  const readCfg = () => ({ brush: brushMM, depth: depthMM, amount, fall: fallNow });
  function writeCfg(c) {
    if (!c) return;
    brushMM = c.brush; depthMM = c.depth; amount = c.amount; fallNow = c.fall;
    const setVal = (id, v, text) => {
      const el = $(id); if (el) el.value = v;
      const lab = $(id + 'v'); if (lab) lab.textContent = text;
    };
    setVal('sc-brush', String(brushMM), brushMM.toFixed(1) + ' мм');
    setVal('sc-depth', String(depthMM), depthMM.toFixed(2) + ' мм');
    setVal('sc-amt', String(amount), Math.round(amount) + '%');
    const f = $('sc-fall'); if (f) f.value = fallNow;
    setFalloff(fallNow);
  }
  /** настроек какого инструмента не хватает — заводим из текущих ползунков */
  function toolCfg(t) {
    const k = cfgKey(t);
    if (!TOOL_CFG[k]) TOOL_CFG[k] = readCfg();
    return TOOL_CFG[k];
  }

  function setTool(t) {
    if (t !== tool && tool) TOOL_CFG[cfgKey(tool)] = readCfg();   // уходящий инструмент помнит своё
    if (t !== tool) hideCursor();
    const wasSelect = tool === 'select' && regionN > 0;
    tool = (tool === t) ? null : t;
    const keepRegion = wasSelect && tool && tool !== 'select';
    syncToolButtons();
    if (hint) hint.innerHTML = HINTS[tool] || HINTS.select;
    if (tool !== 'measure') { measPts = []; measLine.visible = false; }
    if (!tool) hideCursor();
    if (tool !== 'rect') { rectStart = null; rectLast = null; hideMarquee(); hideBoxView(); }
    else showBox();
    block = null; allow = null;   // маска лицевых граней считается заново на каждом штрихе
    if (tool !== 'point') { ptSnap = null; lastPt = null; }
    if (tool) writeCfg(toolCfg(tool));      // свои ползунки у каждого инструмента
    syncRows();
    clearDots();
    syncControls();
    paintMarks();
    if (tool !== 'rope') {
      rope2A = null;
      ropeEditDrag = null;
      ropeDrag = null;
      ropePreviewClear();
    }
    updateRopeHandles();
    if (keepRegion) {
      syncInfo(`выделение сохранено: ${regionN} вершин — клавиша 1 вернёт к нему, 0 снимет`);
    } else {
      syncInfo();
    }
  }

  const cvs = renderer.domElement;
  cvs.addEventListener('contextmenu', e => { if (tool) e.preventDefault(); });
  cvs.addEventListener('pointerdown', e => {
    if (!tool || e.button !== 0) return;
    updateCursor(e);
    if (tool === 'measure') { addMeasurePoint(e.clientX, e.clientY); return; }
    painting = true;
    invert = e.shiftKey;
    lastW = null;                            // новый штрих — новый отсчёт шага
    try { cvs.setPointerCapture(e.pointerId); } catch (_) {}
    if (tool === 'rect') {
      const bh = boxHit(e.clientX, e.clientY);
      if (bh && boxDragStart(bh, e)) return;      // тянем ручку куба, а не новую рамку
      if (boxSel && e.shiftKey) {                 // Shift + протяжка внутри куба — перенос
        const c0 = hitPoint(e.clientX, e.clientY);
        if (c0 && inBox(c0[0], c0[1], c0[2]) && boxDragStart(null, e, c0)) return;
      }
      rectStart = [e.clientX, e.clientY];
      rectLast = [e.clientX, e.clientY];
      showMarquee(e.clientX, e.clientY, e.clientX, e.clientY);
    } else if (tool === 'point') {
      lastPt = null;
      addPointsAt(e.clientX, e.clientY);
    } else if (tool === 'erase') {
      strokeDel = 0; clearDots(); strokeSnap = snapshot();
      const c0 = hitPoint(e.clientX, e.clientY);
      if (c0) computeFront(c0);
      makeBlock();
      eraseStamp(e.clientX, e.clientY);
    } else if (tool === 'pen') {
      pushHist(); nrm = null; penMoved = 0; penBase = Float32Array.from(pos);
      const c0 = hitPoint(e.clientX, e.clientY);
      if (c0) computeFront(c0);
      makeBlock();
      const r0 = brushR();
      if (c0) ensureDetail(c0, r0, 3000);
      penBase = Float32Array.from(pos);       // отсчёт — уже по сгущённой сетке
      ensureTopo(); nrm = null;
      penStamp(e.clientX, e.clientY, invert ? -1 : 1);
      flush();
    } else if (tool === 'groove') {
      grooveSnap = snapshot();
      grooveA = hitPoint(e.clientX, e.clientY);
      grooveB = null;
      if (grooveA) syncInfo('борозда: ведите до конца контура и отпустите кнопку');
      else syncInfo('нажмите на кузов — с поверхности начинается борозда');
    } else if (tool === 'shape') {
      pushHist(); nrm = null;
      shapeCount = 0; shapeLast = null;
      const c0 = hitPoint(e.clientX, e.clientY);
      if (c0) computeFront(c0);
      makeBlock();
      shapeDrag(e.clientX, e.clientY, true);
    } else if (tool === 'lite') {
      pushHist(); nrm = null; liteReset();
      const c0 = hitPoint(e.clientX, e.clientY);
      if (c0) computeFront(c0);
      makeBlock();
      simplifyStamp(e.clientX, e.clientY);
    } else if (tool === 'rope') {
      if (ropeEditMode && pickRope() >= 0) {
        if (!ropeEditStart(e.clientX, e.clientY)) painting = false;   // мимо каната — не штрих
      } else if (rope2Mode) {
        rope2Click(e.clientX, e.clientY);
        painting = false;                                             // клики, а не протяжка
      } else if (ropeMoveMode && ropes[ropeSel]) ropeMoveStart(e.clientX, e.clientY);
      else ropeStart(e.clientX, e.clientY);
    } else {
      const c0 = hitPoint(e.clientX, e.clientY);
      if (c0) computeFront(c0);
      makeBlock();
      stamp(e.clientX, e.clientY);
    }
  });
  cvs.addEventListener('pointermove', e => {
    updateCursor(e);                         // кольцо кисти видно до нажатия
    /* канат по 2 точкам: между кликами тянем превью — кнопку не держим */
    if (tool === 'rope' && !painting && rope2Mode && rope2A) { rope2Preview(e.clientX, e.clientY); return; }
    if (!painting || !tool) return;
    if (tool === 'rect') {
      if (boxDrag) { boxDragAt(e); return; }
      if (rectStart) { rectLast = [e.clientX, e.clientY]; showMarquee(rectStart[0], rectStart[1], e.clientX, e.clientY); }
    }
    else if (tool === 'point') addPointsAt(e.clientX, e.clientY);
    else if (tool === 'erase') eraseStamp(e.clientX, e.clientY);
    /* Во время штриха нормали не пересчитываем: computeVertexNormals на
       100 000 граней — это ~200 мс на каждое движение мыши. Пересчёт один раз,
       по отпусканию кнопки (см. stop). */
    else if (tool === 'pen') { penStamp(e.clientX, e.clientY, invert ? -1 : 1); flush(false); }
    else if (tool === 'groove') {
      if (!grooveA) return;
      const p = hitPoint(e.clientX, e.clientY);
      if (!p) return;
      grooveB = p;
      const L = Math.hypot(p[0] - grooveA[0], p[1] - grooveA[1], p[2] - grooveA[2]);
      syncInfo(`борозда ${(L / U).toFixed(1)} мм · ширина ${brushMM.toFixed(2)} мм, ` +
        `глубина ${depthMM.toFixed(2)} мм — отпустите кнопку`);
    }
    else if (tool === 'shape') shapeDrag(e.clientX, e.clientY);
    else if (tool === 'rope') {
      if (ropeEditDrag) ropeEditAt(e.clientX, e.clientY);
      else if (ropeDrag) ropeMoveAt(e.clientX, e.clientY, e.shiftKey);
      else ropeAdd(e.clientX, e.clientY);
    }
    else if (tool === 'lite') simplifyStamp(e.clientX, e.clientY);
    else if (tool === 'select') stamp(e.clientX, e.clientY);
  });
  const stop = () => {
    if (!painting) return;
    painting = false;
    if (tool === 'erase' && strokeDel) {
      const n = strokeDel;
      strokeDel = 0;
      pushHist(strokeSnap);
      strokeSnap = null;
      applyErase(n);
    } else if (tool === 'pen') {
      if (penBase) clampFlips(pos, penBase, topo.tris, 0.05, 6, 0.15);   // страховка от выворотов — один раз на штрих
      nrm = null;
      penBase = null;
      flush();                             // нормали и габарит — один раз на штрих
      paintMarks();
      if (info) info.textContent = `перо: сдвинуто ${penMoved} вершин, высота до ${depthMM.toFixed(2)} мм` +
        (invert ? ' (канавка)' : '');
    } else if (tool === 'lite') {
      liteFinish();
    } else if (tool === 'point') {
      ensureTopo(); nrm = null;
      if (ptSnap) { hist.push(ptSnap); if (hist.length > 15) hist.shift(); redo.length = 0; ptSnap = null; }
      flush();
      updateAddedDots();
      if (ptMsg) { const m = ptMsg; ptMsg = null; syncInfo(m); }
      else syncInfo();
    }
  };
  cvs.addEventListener('pointerup', (e) => {
    if (tool === 'rect' && boxDrag) {
      boxDragAt(e);
      boxDragEnd();
      painting = false;
      try { cvs.releasePointerCapture(e.pointerId); } catch (_) {}
      return;
    }
    if (tool === 'rect' && rectStart) {
      const [x0, y0] = rectStart;
      const [x1, y1] = rectLast || [e.clientX, e.clientY];
      rectStart = null; rectLast = null; painting = false;
      hideMarquee();
      rectSelect(x0, y0, x1, y1);
      return;
    }
    if (tool === 'groove' && grooveA) {
      const b = hitPoint(e.clientX, e.clientY) || grooveB;
      const a = grooveA;
      const snap = grooveSnap;
      grooveA = null; grooveB = null; grooveSnap = null; painting = false;
      if (b) {
        if (snap) pushHist(snap);
        makeGroove(a, b);
      } else syncInfo('борозда не сделана: отпустите кнопку на кузове');
      return;
    }
    if (tool === 'rope' && ropeEditDrag) {
      ropeEditAt(e.clientX, e.clientY);
      ropeEditEnd();
      painting = false;
      try { cvs.releasePointerCapture(e.pointerId); } catch (_) {}
      return;
    }
    if (tool === 'rope' && ropeDrag) {
      ropeMoveAt(e.clientX, e.clientY, e.shiftKey);
      ropeMoveEnd();
      painting = false;
      return;
    }
    if (tool === 'rope' && ropePts) {
      ropeAdd(e.clientX, e.clientY);
      painting = false;
      try { cvs.releasePointerCapture(e.pointerId); } catch (_) {}
      ropeFinish();
      return;
    }
    const nothing = tool === 'erase' && painting && !strokeDel;
    stop(e);
    if (nothing) syncInfo('здесь нечего стирать — под кистью нет точек');
  });
  cvs.addEventListener('pointercancel', stop);
  cvs.addEventListener('pointerleave', (e) => {
    /* при захвате указателя уход за холст не должен обрывать штрих */
    if (cvs.hasPointerCapture && cvs.hasPointerCapture(e.pointerId)) return;
    hideCursor();
    stop(e);
  });

  if (btnMode) btnMode.addEventListener('click', () => setTool('select'));
  if (btnDel) btnDel.addEventListener('click', () => setTool('erase'));
  if (btnPen) btnPen.addEventListener('click', () => setTool('pen'));
  if (btnShape) btnShape.addEventListener('click', () => setTool('shape'));
  if (btnMeas) btnMeas.addEventListener('click', () => setTool('measure'));
  if (btnPoint) btnPoint.addEventListener('click', () => setTool('point'));
  if (btnRect) btnRect.addEventListener('click', () => setTool('rect'));
  if (btnGroove) btnGroove.addEventListener('click', () => setTool('groove'));
  if (btnRope) btnRope.addEventListener('click', () => setTool('rope'));
  if (btnLite) btnLite.addEventListener('click', () => setTool('lite'));
  if (ropeW) {
    const ropeWv = $('sc-ropewv');
    const showW = () => {
      ropeWMM = Math.min(12, Math.max(0.4, +ropeW.value || 2.5));
      if (ropeWv) ropeWv.textContent = `${ropeWMM.toFixed(1)} мм`;
      syncRopeRow();
      if (ropePrev) ropePreviewDraw();
    };
    ropeW.value = String(ropeWMM);
    showW();
    ropeW.addEventListener('input', showW);
  }
  const btnAlign = $('sc-rope-align');
  if (btnAlign) btnAlign.addEventListener('click', () => ropeAlign('smooth'));
  const btnLine = $('sc-rope-line');
  if (btnLine) btnLine.addEventListener('click', () => ropeAlign('line'));
  const btnMove = $('sc-rope-move');
  if (btnMove) btnMove.addEventListener('click', () => {
    ropeMoveMode = !ropeMoveMode;
    if (ropeMoveMode) { rope2Mode = false; ropeEditMode = false; rope2A = null; }
    syncRopeModes();
    syncInfo(ropeMoveMode
      ? 'канат: тяните мышью — он едет как отдельный объект и не проваливается в кузов (Shift — приподнять/утопить)'
      : 'канат: снова прокладывается линией по кузову');
  });
  const btn2pt = $('sc-rope-2pt');
  if (btn2pt) btn2pt.addEventListener('click', () => {
    if (tool !== 'rope') setTool('rope');        // канат — активный инструмент
    rope2Mode = !rope2Mode;
    if (rope2Mode) { ropeMoveMode = false; ropeEditMode = false; rope2A = null; ropePreviewClear(); }
    syncRopeModes();
    syncInfo(rope2Mode
      ? 'канат по 2 точкам: нажмите начало, затем конец — между ними встанет прямая'
      : 'канат: снова прокладывается линией по кузову');
  });
  const btnPart = $('sc-rope-part');
  if (btnPart) btnPart.addEventListener('click', () => {
    if (tool !== 'rope') setTool('rope');
    ropeEditMode = !ropeEditMode;
    if (ropeEditMode) { ropeMoveMode = false; rope2Mode = false; rope2A = null; ropePreviewClear(); }
    syncRopeModes();
    syncInfo(ropeEditMode
      ? 'правка каната: тяните конец (оранжевая ручка) — удлинить/укоротить; тяните середину — сдвинется только часть'
      : 'канат: снова прокладывается линией по кузову');
  });
  syncRopeModes();
  const btnFuse = $('sc-fuse');
  if (btnFuse) btnFuse.addEventListener('click', (e) => fuseRope(undefined, { mode: e && e.shiftKey ? 'groove' : 'weld' }));
  const btnReset = $('sc-rope-reset');
  if (btnReset) btnReset.addEventListener('click', () => ropeReset());
  const ropeQEl = $('sc-ropeq');
  if (ropeQEl) {
    const showQ = () => { ropeQual = Math.max(1, Math.min(3, +ropeQEl.value || 2)); syncRopeRow(); };
    showQ();
    ropeQEl.addEventListener('change', showQ);
  }
  const btnBurn = $('sc-burn');
  if (btnBurn) btnBurn.addEventListener('click', () => burnRope());
  const btnRopeDel = $('sc-rope-del');
  if (btnRopeDel) btnRopeDel.addEventListener('click', () => removeRope());
  const btnRopeSave = $('sc-rope-save');
  if (btnRopeSave) btnRopeSave.addEventListener('click', () => saveRope('3mf'));
  syncRopeRow();

  /* ограничение правок лицевыми гранями */
  const chkFront = $('sc-front');
  if (chkFront) {
    chkFront.checked = frontOnly;
    chkFront.addEventListener('change', () => {
      frontOnly = chkFront.checked;
      chkFront.classList.toggle('on', frontOnly);
      chkFront.textContent = frontOnly ? '◐ Видимые грани' : '◐ Все грани';
      block = null; allow = null; regionFront = null; front.fill(frontOnly ? 0 : 1);
      syncInfo(frontOnly
        ? 'правки касаются только граней, видимых с камеры'
        : 'ограничение снято: кисть проходит кузов насквозь');
    });
  }

  /* симметрия */
  if (btnSym) btnSym.addEventListener('click', () => {
    sym = !sym;
    btnSym.classList.toggle('on', sym);
    btnSym.textContent = sym ? '⇄ Симметрия вкл' : '⇄ Симметрия';
    syncInfo(sym ? 'симметрия включена: правки повторяются зеркально по плоскости y = 0'
                 : 'симметрия выключена');
  });

  /* проверка сетки */
  const checkBtn = $('sc-check');
  if (checkBtn) checkBtn.addEventListener('click', runCheck);

  /* фигуры */
  ['sphere', 'cylinder', 'box'].forEach((k) => {
    const b = $('sc-fig-' + k);
    if (b) b.addEventListener('click', () => {
      shapeKind = k;
      ['sphere', 'cylinder', 'box'].forEach((k2) => {
        const b2 = $('sc-fig-' + k2);
        if (b2) b2.classList.toggle('on', k2 === k);
      });
      syncInfo();
    });
    if (b && k === shapeKind) b.classList.add('on');
  });

  const brushEl = $('sc-brush');
  if (brushEl) brushEl.addEventListener('input', () => {
    brushMM = +brushEl.value;
    $('sc-brushv').textContent = brushMM.toFixed(1) + ' мм';
    syncInfo();
  });
  const depthEl = $('sc-depth');
  if (depthEl) depthEl.addEventListener('input', () => {
    depthMM = +depthEl.value;
    $('sc-depthv').textContent = depthMM.toFixed(2) + ' мм';
    syncInfo();
  });
  const fallEl = $('sc-fall');
  if (fallEl) fallEl.addEventListener('change', () => { fallNow = setFalloff(fallEl.value); syncInfo(); });
  const amtEl = $('sc-amt');
  if (amtEl) amtEl.addEventListener('input', () => {
    amount = +amtEl.value;
    $('sc-amtv').textContent = Math.round(amount) + '%';
    syncInfo();
  });
  const on = (id, fn, ev = 'click') => { const e = $(id); if (e) e.addEventListener(ev, fn); };
  /* последнее действие над участком — Enter или пробел повторяют его,
     не переставляя курсор в панель */
  let lastAct = null;
  const act = (label, fn) => () => { lastAct = { label, fn }; fn(); };
  function repeatAction() {
    if (!lastAct) { syncInfo('повторять нечего — сначала «Сгладить», «Выдавить» и т. п.'); return false; }
    lastAct.fn();
    return true;
  }
  on('sc-go', act('Сгладить', smoothOnce));
  on('sc-flat', act('Выровнять', flattenOnce));
  on('sc-sharp', act('Обострить', sharpenOnce));
  on('sc-out', act('Выдавить', () => extrude(1)));
  on('sc-in', act('Вдавить', () => extrude(-1)));
  on('sc-relax', act('Расслабить', relaxOnce));
  on('sc-pinch', act('Защемить', pinchOnce));
  on('sc-grow', () => growOnce(1));
  on('sc-shrink', () => growOnce(-1));
  on('sc-invert', invertRegion);

  /* сетка */
  const wireBtn = $('wire');
  if (wireBtn) wireBtn.addEventListener('click', () => {
    wireOn = !wireOn;
    wireBtn.classList.toggle('on', wireOn);
    wireBtn.textContent = wireOn ? '▦ Сетка вкл' : '▦ Сетка';
    ensureWire();
    if (wireOn && wire) rebuildWire();
  });

  /* сечение */
  const secBtn = $('sec');
  const secRow = $('secrow');
  const secEl = $('sec-pos');
  function syncSection() {
    if (secRow) secRow.classList.toggle('hd', !secOn);
    applySection(secEl ? +secEl.value / 100 : 0);
  }
  if (secBtn) secBtn.addEventListener('click', () => {
    secOn = !secOn;
    secBtn.classList.toggle('on', secOn);
    secBtn.textContent = secOn ? '◧ Сечение вкл' : '◧ Сечение';
    syncSection();
  });
  if (secEl) secEl.addEventListener('input', () => {
    const v = +secEl.value;
    const e = $('secv'); if (e) e.textContent = v + '%';
    applySection(v / 100);
  });

  /* отмена / возврат / сброс */
  function syncHistButtons() {
    const u = $('sc-undo'), r = $('sc-redo');
    if (u) { u.disabled = hist.length === 0; u.classList.toggle('off', hist.length === 0); }
    if (r) { r.disabled = redo.length === 0; r.classList.toggle('off', redo.length === 0); }
  }
  /** точка на «Сохранить», пока правка не сохранена в проект */
  function syncDirtyMark() {
    const b = $('sc-proj-save');
    if (!b) return;
    b.textContent = dirty ? '💾 Сохранить ●' : '💾 Сохранить';
    b.classList.toggle('dirty', dirty);
    b.title = dirty ? 'Есть несохранённые правки (Ctrl+S) — сохранить в .json'
      : 'Сохранить правку в .json — чтобы продолжить позже';
  }

  function undoOnce() {
    const h = hist.pop();
    if (!h) { syncInfo('отменять нечего'); return false; }
    redo.push(snapshot());
    restore(h);
    syncHistButtons();
    return true;
  }
  function redoOnce() {
    const r = redo.pop();
    if (!r) { syncInfo('возвращать нечего'); return false; }
    hist.push(snapshot());
    restore(r);
    syncHistButtons();
    return true;
  }
  on('sc-undo', undoOnce);
  on('sc-redo', redoOnce);
  on('sc-deselect', deselect);
  on('sc-mirror', mirrorCopy);
  on('sc-boxflip', () => { if (!flipBox()) return; });
  on('sc-boxdrop', () => { dropBox(); });
  on('sc-proj-save', saveProject);
  on('sc-proj-load', () => { const f = $('sc-file'); if (f) f.click(); });
  on('sc-file', (e) => {
    const file = e && e.target && e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { loadProject(String(reader.result)); if (e.target) e.target.value = ''; };
    reader.readAsText(file);
  }, 'change');
  on('sc-clear', () => {
    pushHist();
    if (count !== origCount || liveIndex.length !== origIndex.length) {
      /* точки добавлялись — возвращаем исходную геометрию целиком */
      count = origCount;
      applySrc(Float32Array.from(origSrc));
      col = new Float32Array(count * 3).fill(1);
      geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
      setIndex(origIndex.slice());
      topo = buildTopology(src, liveIndex);
      canon = topo.canon; vk = Math.min(topo.vk, reg.length);
      topo.vk = vk; topo.count = count; topo.pos0 = pos0; topoDirty = false;
    }
    pos0.fill(0); pos0.set(posInit.subarray(0, Math.min(posInit.length, pos0.length)));
    pos.fill(0); pos.set(posInit.subarray(0, Math.min(posInit.length, pos.length)));
    reg.fill(0); regionN = 0; regionFront = null;
    boxSel = null; boxDrag = null; rectSel = null; regFromRect = false; hideBoxView(); syncBoxButtons();
    dead.fill(0); delTotal = 0;
    added.fill(0); addedTotal = 0; front.fill(1); block = null; allow = null;
    setIndex(origIndex.slice());
    nrm = null;
    dirty = false; syncDirtyMark(); syncHistButtons();
    paintMarks(); updateAddedDots(); flush(); syncInfo();
  });
  /* ---------- сохранение и загрузка правки ----------
     В 3MF/STL уходит готовая печать, а этот файл — чтобы продолжить работу:
     смещения вершин от исходного кузова, маски (выделение, удалённые,
     добавленные узлы) и индексы, если топология менялась. Файл маленький:
     пишутся только те вершины, которые действительно сдвинуты. */
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  /* Индексы после правки топологии отличаются от исходных локально: храним
     только середину между общим началом и общим концом. Один вставленный узел
     даёт вместо 2 МБ чисел несколько десятков. */
  function indexPacked() {
    const a = liveIndex, b = origIndex;
    const n = Math.min(a.length, b.length);
    let p = 0;
    while (p < n && a[p] === b[p]) p++;
    let s = 0;
    while (s < n - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    return { base: b.length, p, s, ins: Array.from(a.subarray(p, a.length - s)) };
  }
  function indexUnpacked(pack) {
    if (!pack || !(pack.base === origIndex.length) || pack.p < 0 || pack.s < 0 ||
        pack.p + pack.s > origIndex.length || !Array.isArray(pack.ins)) return null;
    const out = new Int32Array(pack.p + pack.ins.length + pack.s);
    out.set(origIndex.subarray(0, pack.p), 0);
    out.set(Int32Array.from(pack.ins), pack.p);
    out.set(origIndex.subarray(origIndex.length - pack.s), pack.p + pack.ins.length);
    return out;
  }
  function projectData() {
    flush();                                  // pos → src, чтобы сохранить актуальное
    const sameIndex = liveIndex.length === origIndex.length &&
      liveIndex.every((x, i) => x === origIndex[i]);
    const delta = [];
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      if (i < origCount) {
        if (src[o] === origSrc[o] && src[o + 1] === origSrc[o + 1] && src[o + 2] === origSrc[o + 2]) continue;
      }
      delta.push(i, r4(src[o]), r4(src[o + 1]), r4(src[o + 2]));
    }
    const list = (m) => { const a = []; for (let v = 0; v < vk; v++) if (m[v]) a.push(v); return a; };
    return {
      app: 'tayron-sculpt', v: 1, when: new Date().toISOString(), U,
      count, vk, origCount, sameIndex,
      index: sameIndex ? null : indexPacked(),
      verts: delta, reg: list(reg), dead: list(dead), added: list(added),
      regionN, delTotal, addedTotal
    };
  }
  function saveProject() {
    const data = projectData();
    const json = JSON.stringify(data);
    const name = 'Tayron_body_edit.json';
    const res = downloadBytes(new TextEncoder().encode(json), name, 'application/json');
    dirty = false; syncDirtyMark(); syncHistButtons();
    if (info) {
      info.innerHTML = `правка сохранена: <a href="${res.url}" download="${name}" style="color:var(--acc)">` +
        `скачать ${name}</a> · ${(json.length / 1024).toFixed(1)} КБ · сдвинуто вершин ` +
        `${data.verts.length / 4}` + (data.sameIndex ? '' : ' · с новой топологией');
    }
    return data;
  }
  function loadProject(text) {
    let d = null;
    try { d = JSON.parse(text); } catch (_) { d = null; }
    if (!d || d.app !== 'tayron-sculpt') {
      syncInfo('это не правка Tayron: нужен файл, сохранённый кнопкой «Сохранить»');
      return false;
    }
    if (!Array.isArray(d.verts) || !(d.count >= origCount) || (d.index && !d.index.ins)) {
      syncInfo('файл неполный или сохранён от другой модели');
      return false;
    }
    if (d.U && Math.abs(d.U - U) > 1e-6) {
      syncInfo(`файл от модели с другим масштабом (${d.U} против ${U})`);
      return false;
    }
    const useIndex = d.index ? indexUnpacked(d.index) : origIndex.slice();
    if (!useIndex) { syncInfo('файл правки от другой топологии — не могу восстановить индексы'); return false; }
    pushHist();
    count = d.count | 0;
    const next = new Float32Array(count * 3);
    next.set(origSrc.subarray(0, Math.min(origSrc.length, next.length)));
    for (let k = 0; k + 3 < d.verts.length; k += 4) {
      const i = d.verts[k] | 0, o = i * 3;
      if (i < 0 || o + 2 >= next.length) continue;
      next[o] = d.verts[k + 1]; next[o + 1] = d.verts[k + 2]; next[o + 2] = d.verts[k + 3];
    }
    applySrc(next);
    col = new Float32Array(count * 3).fill(1);
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    setIndex(useIndex);
    topo = buildTopology(src, liveIndex);
    vk = topo.vk; canon = topo.canon; pos0 = topo.pos0;
    topo.vk = vk; topo.count = count; topo.pos0 = pos0; topoDirty = false;
    resizeNodeArrays(Math.max(vk, reg.length, dead.length, added.length));
    pos = Float32Array.from(pos0);
    reg.fill(0); dead.fill(0); added.fill(0); pending.fill(0); front.fill(1);
    const mark = (m, arr) => { let n = 0; if (Array.isArray(arr)) for (const v of arr) { if (v >= 0 && v < vk) { m[v] = 1; n++; } } return n; };
    regionN = mark(reg, d.reg);
    delTotal = mark(dead, d.dead);
    addedTotal = mark(added, d.added);
    block = null; allow = null; regionFront = null; nrm = null;
    free = freeMask(topo, reg);
    clearDots(); paintMarks(); updateAddedDots(); flush();
    dirty = false; syncDirtyMark(); syncHistButtons();
    if (d.vk && d.vk !== vk) {
      syncInfo(`правка загружена, но узлов стало ${vk} вместо ${d.vk} — маски пересчитаны`);
    } else {
      syncInfo(`правка загружена: ${count} верт. · сдвинуто ${d.verts.length / 4} · ` +
        `удалено ${delTotal} · добавлено ${addedTotal}`);
    }
    return true;
  }

  /* ---------- горячие клавиши: 1…6 — кисти, Esc — выход, [ ] — размер кисти ---------- */
  const TOOL_KEYS = { '1': 'select', '2': 'erase', '3': 'pen', '4': 'shape', '5': 'point',
    '6': 'measure', '7': 'rect', '8': 'groove', '9': 'rope' };
  function stepBrush(d) {
    brushMM = Math.min(20, Math.max(0.1, Math.round((brushMM + d) * 10) / 10));
    /* клавиша работает и в режиме просмотра: размер запоминаем той группе,
       которую потом включат первой */
    const k = tool ? cfgKey(tool) : 'brush';
    TOOL_CFG[k] = { ...(TOOL_CFG[k] || readCfg()), brush: brushMM };
    if (brushEl) brushEl.value = String(brushMM);
    const l = $('sc-brushv');
    if (l) l.textContent = brushMM.toFixed(1) + ' мм';
    syncInfo();
  }
  /* e.key зависит от раскладки: на русской Ctrl+Z приходит как «я», а [ и ] —
     как «х» и «ъ». Поэтому физические клавиши ловим по e.code, а e.key оставляем
     запасным путём (старые браузеры, экранные клавиатуры). */
  const codeOrKey = (e, code, ...keys) => (e.code === code) || keys.indexOf(e.key) >= 0;
  globalThis.addEventListener && globalThis.addEventListener('keydown', (e) => {
    const tn = e.target && e.target.tagName;
    if (tn === 'INPUT' || tn === 'TEXTAREA' || tn === 'SELECT') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;       // Ctrl+Z — ниже
    if (TOOL_KEYS[e.key]) { setTool(TOOL_KEYS[e.key]); e.preventDefault(); return; }
    if (e.key === 'Escape' && tool) { setTool(tool); e.preventDefault(); return; }
    if (codeOrKey(e, 'BracketLeft', '[')) { stepBrush(-0.5); e.preventDefault(); return; }
    if (codeOrKey(e, 'BracketRight', ']')) { stepBrush(0.5); e.preventDefault(); return; }
    if (e.key === '0' || e.code === 'Digit0') { deselect(); e.preventDefault(); return; }
    if (codeOrKey(e, 'Minus', '-', '_')) { setTool('lite'); e.preventDefault(); return; }
    if (e.key === 'Enter' || e.key === 'NumpadEnter' || e.key === ' ' || e.code === 'Space') {
      /* на кнопке пробел — это её нажатие; повторяем только с холста/панели */
      const el = e.target;
      const onBtn = el && (el.tagName === 'BUTTON' || el.tagName === 'A' ||
        (typeof el.closest === 'function' && el.closest('button,a')));
      if (onBtn) return;
      repeatAction();
      e.preventDefault();
      return;
    }
  });
  /* закрывать вкладку с несохранённой правкой без предупреждения нельзя */
  globalThis.addEventListener && globalThis.addEventListener('beforeunload', (e) => {
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = 'в правке есть несохранённые изменения — сохраните её (💾)';
    return e.returnValue;
  });
  globalThis.addEventListener && globalThis.addEventListener('keydown', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    const tn = e.target && e.target.tagName;
    if (tn === 'INPUT' || tn === 'TEXTAREA' || tn === 'SELECT') return;
    const z = codeOrKey(e, 'KeyZ', 'z', 'Z', 'я', 'Я');
    const y = codeOrKey(e, 'KeyY', 'y', 'Y', 'н', 'Н');
    const sKey = codeOrKey(e, 'KeyS', 's', 'S', 'ы', 'Ы');
    if (sKey) { e.preventDefault(); saveProject(); return; }        // Ctrl+S — сохранить правку
    if (z && !e.shiftKey) { e.preventDefault(); undoOnce(); return; }
    if ((z && e.shiftKey) || y) { e.preventDefault(); redoOnce(); return; }
  });

  /* выгрузка: либо файл на скачивание, либо — в студии — версия на сервере */
  function save(kind) {
    const cmp = compactMesh(src, liveIndex);
    let bytes, name;
    if (kind === 'stl') {
      bytes = meshToSTL(cmp.positions, cmp.index, 'кузов');
      name = 'Tayron_body.stl';
    } else {
      bytes = meshTo3mf(cmp.positions, cmp.index, {
        name: 'Кузов',
        meta: 'VW Tayron: кузов после правки в браузере (печать 17 %)'
      });
      name = 'Tayron_body_smooth.3mf';
    }
    const tail = cmp.dropped ? ` · ${cmp.dropped} вершин без граней выкинуто` : '';
    if (typeof opts.saveBytes === 'function') {
      /* студия (studio.py): сохраняем версию в проект, ничего не качаем */
      if (info) info.textContent = `сохраняю ${name} …`;
      Promise.resolve(opts.saveBytes(kind, bytes, name, cmp))
        .then((text) => {
          dirty = false;
          if (info) info.textContent = (text || `сохранено: ${name}`) + tail;
        })
        .catch((err) => {
          if (info) info.innerHTML = `<b>не сохранилось</b>: ${String(err && err.message || err)}`;
        });
      return;
    }
    const res = kind === 'stl' ? downloadBytes(bytes, name, 'model/stl') : downloadBytes(bytes, name);
    if (info) {
      info.innerHTML = `готово: <a href="${res.url}" download="${name}" style="color:var(--acc)">` +
        `скачать ${name}</a> · ${(bytes.length / 1048576).toFixed(1)} МБ${tail}` +
        '. Если браузер не начал скачивание сам — нажмите ссылку.';
    }
  }
  on('sc-save', () => save('3mf'));
  on('sc-stl', () => save('stl'));

  syncInfo();

  syncToolButtons();   // подписи кнопок не ждут первого клика
  syncHistButtons();
  syncDirtyMark();
  syncInfo();

  return {
    get mode() { return !!tool; },
    get tool() { return tool; },
    get erasing() { return tool === 'erase'; },
    setTool,
    deselect,
    mirrorCopy,
    makeGroove,
    get groove() { return grooveInfo; },
    grooveAt(clientX, clientY) { const p = hitPoint(clientX, clientY); return p; },
    rectSelect,
    /* куб-рамка: состояние и ручное управление (то же, что мышью) */
    get box() { return boxSel ? { ...boxSel, to: boxTo, side: boxSideIs(boxSel) } : null; },
    get boxPtr() { return boxSel ? boxCenter() : null; },
    get boxSizeMM() { return boxSel ? boxSize().map(v => v / U) : null; },
    boxFlip: flipBox,
    boxDrop: dropBox,
    boxMoveBy(dx, dy, dz) {          // сдвиг куба в единицах кузова
      if (!boxSel) return null;
      const b = boxSel, side = boxSideIs(b);
      boxSel = boxClampSide({ x0: b.x0 + dx, x1: b.x1 + dx, y0: b.y0 + dy, y1: b.y1 + dy, z0: b.z0 + dz, z1: b.z1 + dz }, side);
      applyBoxSelection(); syncBoxView(); syncBoxButtons(); syncInfo(boxText());
      return regionN;
    },
    boxResize(axis, sign, delta) {   // подвинуть грань куба
      if (!boxSel) return null;
      const b = { ...boxSel }, minS = BOX_MIN_MM * U, side = boxSideIs(b);
      if (axis === 0) { if (sign > 0) b.x1 = Math.max(b.x1 + delta, b.x0 + minS); else b.x0 = Math.min(b.x0 - delta, b.x1 - minS); }
      else if (axis === 1) {
        if (sign > 0) b.y1 = Math.max(b.y1 + delta, b.y0 + minS); else b.y0 = Math.min(b.y0 - delta, b.y1 - minS);
        boxClampSide(b, side);
      } else { if (sign > 0) b.z1 = Math.max(b.z1 + delta, b.z0 + minS); else b.z0 = Math.min(b.z0 - delta, b.z1 - minS); }
      boxSel = b;
      applyBoxSelection(); syncBoxView(); syncBoxButtons(); syncInfo(boxText());
      return regionN;
    },
    /** экранные координаты ручки — тестам, чтобы «взять» её мышью */
    boxHandleAt(kind, axis, sign) {
      const g = ensureBox();
      if (!g || !boxSel) return null;
      const h = kind === 'move' ? boxMove
        : boxHandles.find(x => x.userData.boxHandle === 'face' && x.userData.axis === axis && x.userData.sign === sign);
      if (!h) return null;
      syncBoxView();
      if (boxGroup && boxGroup.updateMatrixWorld) boxGroup.updateMatrixWorld(true);
      const v = h.position.clone();
      mesh.localToWorld(v);
      v.project(camera);
      return [(v.x * 0.5 + 0.5) * innerWidth, (-v.y * 0.5 + 0.5) * innerHeight];
    },
    get boxVisible() { return !!(boxGroup && boxGroup.visible); },
    get boxGhost() {
      if (!boxSel || !boxGhost) return null;
      const b = boxSel;
      return { x0: b.x0, x1: b.x1, y0: -b.y1, y1: -b.y0, z0: b.z0, z1: b.z1 };
    },
    saveProject,
    loadProject,
    /** текущая сетка как есть — для сервера, миниатюр и своих выгрузок */
    get mesh() {
      const cmp = compactMesh(src, liveIndex);
      return { positions: cmp.positions, index: cmp.index, dropped: cmp.dropped,
        faces: cmp.index.length / 3, verts: cmp.positions.length / 3 };
    },
    /** сохранить/скачать через свой обработчик (студия пишет файл на диск) */
    setSaveHandler(fn) { opts.saveBytes = fn; },
    get dirty() { return dirty; },
    projectData,
    get projectJSON() { return JSON.stringify(projectData()); },
    get regionCount() { return regionN; },
    get deletedCount() { return delTotal; },
    get symmetrical() { return sym; },
    /* канат: отдельные объекты сцены и прожиг канала под их форму */
    get ropeCount() { return ropes.filter(r => !r.absorbed).length; },
    get ropeSelected() { return ropeSel; },
    get ropeDrawing() { return !!ropePts; },
    ropeList: () => ropes.map((rp, i) => ({
      i, name: rp.name, len: pathLen(rp.path), radius: rp.radius, off: rp.off, burn: rp.burn,
      absorbed: !!rp.absorbed, fuse: rp.fuse || null,
      verts: rp.tube ? rp.tube.verts : 0, tris: rp.tube ? rp.tube.index.length / 3 : 0,
      inScene: (() => {
        const par = mesh.parent || mesh;
        return !!(rp.mesh && par && par.children && par.children.includes(rp.mesh));
      })()
    })),
    ropeMesh: (i = ropeSel) => (ropes[i] ? ropes[i].mesh : null),
    ropePath: (i = ropeSel) => (ropes[i] ? ropes[i].path : null),
    ropeNormals: (i = ropeSel) => (ropes[i] && ropes[i].nrms ? ropes[i].nrms : null),
    addRope(pts, nrms, radiusMM) {
      if (!pts || pts.length < 2) return null;
      const R = Math.max(0.2, (radiusMM || ropeWMM)) * U;
      const sm = smoothPath(pts.map(q => q.slice()), nrms ? nrms.map(q => q.slice()) : null, 1);
      const rs = resamplePath(sm.pts, sm.nrms, Math.max(0.45 * R, 0.25 * U));
      if (pathLen(rs.pts) < 4 * R) return null;
      return newRope(rs.pts, rs.nrms, R);
    },
    burnRope: (i = ropeSel, opts) => burnRope(i, opts || {}),
    fuseRope: (i = ropeSel, opts) => fuseRope(i, opts || {}),
    get ropeAbsorbed() { return ropes.filter(r => r.absorbed).length; },
    ropeAlign: (kind) => ropeAlign(kind),
    ropeLift: (d) => ropeLift(d),
    ropeReset: () => ropeReset(),
    ropeHealth: (i = ropeSel) => {
      const rp = ropes[i];
      if (!rp) return null;
      return { turn: pathTurn(rp.path), kink: pathKink(rp.path), len: pathLen(rp.path),
        points: rp.path.length, off: rp.off, radius: rp.radius };
    },
    /** Точечное упрощение: стянуть рёбра короче T в шаре (c, R). */
    simplifyAt: (c, R, T) => simplifyBall(c, R, T > 0 ? T : (2 * R) / 8, 4000),
    simplifyFinish: () => { liteFinish(); return { vk, faces: liveIndex.length / 3 }; },
    simplifyReset: () => { liteReset(); return liteFaces0; },
    get tool() { return tool; },
    get ropeMoveMode() { return ropeMoveMode; },
    get rope2Mode() { return rope2Mode; },
    setRope2Mode(v) { rope2Mode = !!v; if (rope2Mode) { ropeMoveMode = false; ropeEditMode = false; } else rope2A = null; syncRopeModes(); return rope2Mode; },
    get ropeEditMode() { return ropeEditMode; },
    setRopeEditMode(v) { ropeEditMode = !!v; if (ropeEditMode) { ropeMoveMode = false; rope2Mode = false; rope2A = null; } syncRopeModes(); return ropeEditMode; },
    /** ручки выбранного каната: начало, середина, конец (null — не в правке) */
    ropeHandles: () => ropeHandlePositions(ropes[ropeSel]),
    /** канат по двум точкам: путь прокладывается по граням кузова */
    ropeBy2Points: (a, b, radiusMM) => {
      const rp = ropeBy2Points(a, b, radiusMM);
      return rp ? { name: rp.name, len: pathLen(rp.path), points: rp.path.length, radius: rp.radius } : null;
    },
    /** удлинить/укоротить конец программно (то же, что тянуть ручку мышью) */
    ropeExtendTo: (p, end = true) => {
      const rp = ropes[ropeSel];
      if (!rp || rp.absorbed) return null;
      const n = rp.path.length;
      const out = {};
      distToPath(rp.path, p, out);
      const arc = arcTable(rp.path);
      ropeEditDrag = { rp, kind: end ? 'end' : 'start', path0: rp.path.map(q => q.slice()),
        nrms0: rp.nrms.map(q => q.slice()), arc, sGrab: arc[out.seg], hit0: p, u: (out.seg + out.t) / Math.max(1, n - 1) };
      const step = Math.max(0.45 * rp.radius, 0.25 * U);
      const keepN = Math.max(3, Math.round(n * 0.55));
      if (end) {
        const head = rp.path.slice(0, keepN), headN = rp.nrms.slice(0, keepN);
        const w = straightTo(head[keepN - 1], p, step, headN[keepN - 1] || normalAt(head[keepN - 1]), normalAt(p));
        rp.path = head.concat(w.pts.slice(1));
        rp.nrms = headN.concat(w.nrms.slice(1));
      } else {
        const tail = rp.path.slice(n - keepN), tailN = rp.nrms.slice(n - keepN);
        const w = straightTo(p, tail[0], step, normalAt(p), tailN[0] || normalAt(tail[0]));
        rp.path = w.pts.slice().reverse().slice(0, -1).concat(tail);
        rp.nrms = w.nrms.slice().reverse().slice(0, -1).concat(tailN);
      }
      ropeEditEnd();
      return { len: pathLen(rp.path), points: rp.path.length };
    },
    /** сдвинуть часть пути: u — доля длины, d — сдвиг в единицах модели */
    ropeShiftPart: (u = 0.5, d = [0, 0, 0]) => {
      const rp = ropes[ropeSel];
      if (!rp || rp.absorbed) return null;
      const arc = arcTable(rp.path);
      const L = arc[arc.length - 1] || 1;
      const sGrab = Math.max(0, Math.min(L, u * L));
      const W = Math.min(Math.max(0.2 * L, 3 * rp.radius), 0.45 * L);
      const nrs = rp.nrms.map(q => q.slice());
      const wts = new Float64Array(rp.path.length);
      const moved = rp.path.map((q, i) => {
        const dist = Math.abs(arc[i] - sGrab);
        if (dist >= W) return q.slice();
        const w = 0.5 * (1 + Math.cos(Math.PI * dist / W));
        wts[i] = w;
        return [q[0] + d[0] * w, q[1] + d[1] * w, q[2] + d[2] * w];
      });
      const cl = freeClamp(moved, nrs, { sMin: 0, keep: wts });
      rp.path = cl.pts;
      rp.nrms = cl.nrms;
      rebuildRope(rp);
      syncRopeRow();
      return { len: pathLen(rp.path), points: rp.path.length };
    },
    setRopeMoveMode(v) {
      ropeMoveMode = !!v;
      if (ropeMoveMode) { rope2Mode = false; ropeEditMode = false; rope2A = null; }
      syncRopeModes();
      return ropeMoveMode;
    },
    setRopeQuality(q) { ropeQual = Math.max(1, Math.min(3, +q || 2)); if (ropeQEl) ropeQEl.value = String(ropeQual); syncRopeRow(); return ropeQual; },
    get ropeQuality() { return ropeQual; },
    removeRope: (i = ropeSel) => removeRope(i),
    saveRope: (kind) => saveRope(kind),
    setRopeThickness(mm) {
      ropeWMM = Math.min(12, Math.max(0.4, +mm || 2.5));
      if (ropeW) { ropeW.value = String(ropeWMM); }
      const v = $('sc-ropewv');
      if (v) v.textContent = `${ropeWMM.toFixed(1)} мм`;
      syncRopeRow();
      return ropeWMM;
    },
    selectRope(i) {
      if (i < 0 || i >= ropes.length) return -1;
      ropeSel = i; tintRopes(); syncRopeRow();
      return ropeSel;
    },
    runCheck,
    toggleWire() { wireOn = !wireOn; ensureWire(); },
    setSection(v) { secOn = v !== null; if (v === null) { applySection(0); } else applySection(v); },
    stats: () => ({
      vertices: vk, faces: liveIndex.length / 3,
      sourceVertices: count, welded: topo.welded,
      deleted: delTotal, facesNow: liveIndex.length / 3
    })
  };
}
