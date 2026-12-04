// Geometry and floor-area assumptions from Eleanor’s Manhattan handoff model.
import * as THREE from './three.module.min.js';
import earcut from './earcut.js';

const section = document.getElementById('zoning');
const canvas = document.getElementById('zoning-view');
const status = document.getElementById('zoning-status');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const neighborhoods = [
  {slug:'financial-district', name:'Financial District', lon:-74.0085, lat:40.7092, span:4400},
  {slug:'chelsea', name:'Chelsea', lon:-74.0000, lat:40.7465, span:3400},
  {slug:'greenwich-village', name:'Greenwich Village', lon:-74.0005, lat:40.7328, span:3400},
  {slug:'morningside-heights', name:'Morningside Heights', lon:-73.9638, lat:40.8085, span:3400},
  {slug:'harlem', name:'Harlem', lon:-73.9455, lat:40.8110, span:3400}
];
let selected = 3;
const requested = new URLSearchParams(location.search).get('neighborhood');
if (neighborhoods.some(n => n.slug === requested)) selected = neighborhoods.findIndex(n => n.slug === requested);
const name = document.getElementById('zoning-name');
const count = document.getElementById('zoning-count');
const progress = document.getElementById('zoning-progress');
const state = document.getElementById('zoning-state');
const previous = document.getElementById('zoning-previous');
const next = document.getElementById('zoning-next');
function showName() {
  name.textContent = neighborhoods[selected].name;
  count.textContent = `${selected + 1} of ${neighborhoods.length}`;
  canvas.setAttribute('aria-label', `Axonometric view of ${neighborhoods[selected].name}: white buildings today, red unused floor area`);
  previous.setAttribute('aria-label', `Previous neighborhood: ${neighborhoods[(selected + 4) % 5].name}`);
  next.setAttribute('aria-label', `Next neighborhood: ${neighborhoods[(selected + 1) % 5].name}`);
}
showName();

// projection: same constants as the data build (feet, rotated 29° so avenues run along +y)
const LON0 = -73.9712, LAT0 = 40.7831, FT_LAT = 364000 * 1.00167, FT_LON = FT_LAT * Math.cos(LAT0 * Math.PI / 180), ROT = 29 * Math.PI / 180;
let OFFY = 0;
const proj = (lon, lat) => { const x = (lon - LON0) * FT_LON, y = (lat - LAT0) * FT_LAT;
  return [x * Math.cos(ROT) - y * Math.sin(ROT), x * Math.sin(ROT) + y * Math.cos(ROT) - OFFY]; };

async function load() {
  const r = await fetch(new URL('./mn.txt', import.meta.url));
  if (!r.ok) throw new Error('data file returned ' + r.status);
  const rd = r.body.getReader(); const parts = []; let got = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length;
    status.textContent = 'Loading Manhattan’s buildings…'; }
  const b64 = new TextDecoder().decode(await new Blob(parts).arrayBuffer());
  const bin = atob(b64.trim()), gz = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
  if (!('DecompressionStream' in window)) throw new Error('this browser is too old to unpack the data');
  const buf = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const hl = new DataView(buf.buffer).getUint32(0, true);
  const hdr = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + hl)));
  const T = { uint8: Uint8Array, uint16: Uint16Array, int16: Int16Array, uint32: Uint32Array, int32: Int32Array, float32: Float32Array };
  const D = { hdr };
  for (const a of hdr.arrays) D[a.name] = new T[a.type](buf.buffer, 4 + hl + a.offset, a.length);
  // coordinates are stored as per-ring deltas
  for (const [nv, xy] of [[D.b_nv, D.b_xy], [D.l_nv, D.l_xy], [D.n_nv, D.n_xy]]) {
    let v = 0; for (const n of nv) { for (let i = 1; i < n; i++) { const p = 2 * (v + i); xy[p] += xy[p - 2]; xy[p + 1] += xy[p - 1]; } v += n; } }
  return D;
}

function index(nr, nv) {
  const ringStart = new Uint32Array(nv.length + 1), shapeRing = new Uint32Array(nr.length + 1);
  for (let i = 0; i < nv.length; i++) ringStart[i + 1] = ringStart[i] + nv[i];
  for (let i = 0; i < nr.length; i++) shapeRing[i + 1] = shapeRing[i] + nr[i];
  return { ringStart, shapeRing };
}

// Extrude polygons: bottom/top vertex pairs, walls + roof (earcut). attrFn(s) -> array of nAttr floats per shape.
function extrude(nr, nv, xy, unit, keep, topZ, walls, nAttr, attrFn) {
  const { ringStart, shapeRing } = index(nr, nv);
  const S = []; let V = 0;
  for (let s = 0; s < nr.length; s++) if (keep(s)) { S.push(s); V += ringStart[shapeRing[s + 1]] - ringStart[shapeRing[s]]; }
  const pos = new Float32Array(V * 6), att = new Float32Array(V * 2 * nAttr);
  let idx = new Uint32Array(V * (walls ? 9 : 3) + 64), ni = 0;
  const grow = k => { if (ni + k > idx.length) { const t = new Uint32Array(Math.ceil((ni + k) * 1.4)); t.set(idx); idx = t; } };
  const flat = [], holes = []; let vb = 0;
  for (const s of S) {
    flat.length = 0; holes.length = 0; const base = vb, z = topZ(s), a = attrFn(s);
    for (let r = shapeRing[s]; r < shapeRing[s + 1]; r++) {
      const n = nv[r], st = ringStart[r], rb = vb;
      let A = 0; for (let i = 0; i < n; i++) { const j = i + 1 < n ? i + 1 : 0; A += xy[2 * (st + i)] * xy[2 * (st + j) + 1] - xy[2 * (st + j)] * xy[2 * (st + i) + 1]; }
      const fwd = r === shapeRing[s] ? A > 0 : A < 0;
      if (r > shapeRing[s]) holes.push(flat.length / 2);
      for (let i = 0; i < n; i++) {
        const q = st + (fwd ? i : n - 1 - i), x = xy[2 * q] * unit, y = xy[2 * q + 1] * unit, p = vb * 6;
        flat.push(x, y);
        pos[p] = x; pos[p + 1] = y; pos[p + 2] = 0; pos[p + 3] = x; pos[p + 4] = y; pos[p + 5] = z;
        for (let c = 0, o = vb * 2 * nAttr; c < nAttr; c++) { att[o + c] = a[c]; att[o + nAttr + c] = a[c]; }
        vb++;
      }
      if (walls) { grow(n * 6);
        for (let i = 0; i < n; i++) { const j = i + 1 < n ? i + 1 : 0, bi = 2 * (rb + i), bj = 2 * (rb + j);
          idx[ni++] = bi; idx[ni++] = bj; idx[ni++] = bj + 1; idx[ni++] = bi; idx[ni++] = bj + 1; idx[ni++] = bi + 1; } }
    }
    const tri = earcut(flat, holes.length ? holes : null); grow(tri.length);
    let flip = false;
    if (tri.length) { const a0 = tri[0], b0 = tri[1], c0 = tri[2];
      flip = (flat[2 * b0] - flat[2 * a0]) * (flat[2 * c0 + 1] - flat[2 * a0 + 1]) - (flat[2 * b0 + 1] - flat[2 * a0 + 1]) * (flat[2 * c0] - flat[2 * a0]) < 0; }
    for (let t = 0; t < tri.length; t += 3) {
      idx[ni++] = 2 * (base + tri[t]) + 1; idx[ni++] = 2 * (base + tri[t + (flip ? 2 : 1)]) + 1; idx[ni++] = 2 * (base + tri[t + (flip ? 1 : 2)]) + 1; }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx.slice(0, ni), 1));
  return { g, att };
}


// Each neighborhood gets the same local south-to-north growth wave.
const GLSL_PROG = `uniform float uCenterY; uniform float uSpan;
float prog(float y){ float d = clamp((y-uCenterY)/uSpan+0.5,0.0,1.0);
float p=clamp((uT-d*0.35)/0.65,0.0,1.0); return p*p*(3.0-2.0*p); }\n`;

async function main() {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({canvas, antialias:true, alpha:false}); }
  catch (error) { throw new Error('This interactive view needs WebGL 2. Try a browser with graphics acceleration enabled.'); }
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setClearColor(0xffffff);
  const D = await load();
  status.textContent = 'Building the neighborhood views…';
  await new Promise(resolve => requestAnimationFrame(resolve));
  const H = D.hdr; OFFY = H.offy; const unit = H.unit;
  const nLots = D.m_bbl.length;
  const centers = neighborhoods.map(n => proj(n.lon, n.lat));
  const del = new Float32Array(nLots);
  const includedLots = new Uint8Array(nLots);
  const nearView = (x,y) => centers.some(([cx,cy]) => Math.hypot(x-cx,y-cy)<6200);
  const lotIndex = index(D.l_nr,D.l_nv);
  for (let s=0; s<D.l_nr.length; s++) {
    const j=D.l_id[s], q=lotIndex.ringStart[lotIndex.shapeRing[s]];
    const x=D.l_xy[2*q]*unit, y=D.l_xy[2*q+1]*unit;
    del[j]=y;
    if (nearView(x,y)) includedLots[j]=1;
  }
  const buildingIndex = index(D.b_nr,D.b_nv);
  const keepBuilding = s => {
    const q=buildingIndex.ringStart[buildingIndex.shapeRing[s]];
    return nearView(D.b_xy[2*q]*unit,D.b_xy[2*q+1]*unit);
  };
  const keepLot = s => !!includedLots[D.l_id[s]];
  const keepNew = s => !!includedLots[D.n_id[s]];
  const U = {uT:{value:0}, uA:{value:0.72}, uCenterY:{value:centers[selected][1]},
    uSpan:{value:neighborhoods[selected].span}, uLot:{value:new THREE.Color('#efedeb')}, uPark:{value:new THREE.Color('#e4e7df')}};
  const NEW = 64, lotOk = j => j !== 65535 && j < nLots;
  // existing buildings: [pid, added height, delay, roof height today]
  const bld = extrude(D.b_nr, D.b_nv, D.b_xy, unit, keepBuilding, s => D.b_h[s] / 4, true, 4, s => {
    const j = D.b_lot[s], ok = lotOk(j); return [s + 1, ok ? D.m_dh[j] / 4 : 0, ok ? del[j] : 0, D.b_h[s] / 4]; });
  { const ib = new THREE.InterleavedBuffer(bld.att, 4);
    bld.g.setAttribute('pid', new THREE.InterleavedBufferAttribute(ib, 1, 0)); bld.g.setAttribute('grow', new THREE.InterleavedBufferAttribute(ib, 3, 1)); }
  // new buildings on empty or nearly empty lots: [height, delay, pid]
  const nbd = extrude(D.n_nr, D.n_nv, D.n_xy, unit, keepNew, () => 1, true, 3, s => {
    const j = D.n_id[s]; return [D.m_hnew[j] / 4, del[j], 65536 + j]; });
  { const ib = new THREE.InterleavedBuffer(nbd.att, 3);
    nbd.g.setAttribute('lot', new THREE.InterleavedBufferAttribute(ib, 2, 0)); nbd.g.setAttribute('pid', new THREE.InterleavedBufferAttribute(ib, 1, 2)); }
  const gnd = extrude(D.l_nr, D.l_nv, D.l_xy, unit, keepLot, () => -0.5, false, 2, s => {
    const j = D.l_id[s]; return [D.m_flag[j] & 1, 65536 + j]; });
  { const ib = new THREE.InterleavedBuffer(gnd.att, 2);
    gnd.g.setAttribute('park', new THREE.InterleavedBufferAttribute(ib, 1, 0)); gnd.g.setAttribute('pid', new THREE.InterleavedBufferAttribute(ib, 1, 1)); }

  // shader pieces shared by the drawn model and the picking pass
  const V_GROW = 'float k = prog(grow.y); p.z = position.z + (position.z > 0.0 ? grow.x * k : 0.0);';
  const V_NEW = 'float k = prog(lot.y); p.z = position.z * lot.x * k - (k <= 0.0 ? 6.0 : 0.0);';
  // kinds: 'gray' = today's part (opaque), 'red' = additions (translucent, nearest surface only), 'depth' = additions' depth prepass
  const growMat = kind => { const add = kind !== 'gray';
    const m = new THREE.MeshLambertMaterial({ flatShading: true, transparent: kind === 'red', depthWrite: kind !== 'red', colorWrite: kind !== 'depth' });
    m.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, { uT: U.uT, uA: U.uA, uCenterY: U.uCenterY, uSpan: U.uSpan });
      sh.vertexShader = 'attribute vec3 grow;\nuniform float uT;\nvarying float vH; varying float vH0;\n' + GLSL_PROG +
        sh.vertexShader.replace('#include <begin_vertex>', `vec3 transformed = vec3(position); vec3 p = transformed; ${V_GROW} transformed = p; vH = p.z; vH0 = grow.z;`);
      sh.fragmentShader = 'uniform float uA;\nvarying float vH; varying float vH0;\n' +
        sh.fragmentShader.replace('vec4 diffuseColor = vec4( diffuse, opacity );', add
          ? 'if (vH <= vH0 + 0.3) discard; vec4 diffuseColor = vec4( diffuse, uA );'
          : 'if (vH > vH0 + 0.3) discard; vec4 diffuseColor = vec4( diffuse, opacity );');
    };
    m.customProgramCacheKey = () => 'grow-' + kind;   // the three kinds compile different shaders
    return m; };
  const newMat = depth => { const m = new THREE.MeshLambertMaterial({ flatShading: true, transparent: !depth, depthWrite: depth, colorWrite: !depth });
    m.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, { uT: U.uT, uA: U.uA, uCenterY: U.uCenterY, uSpan: U.uSpan });
      sh.vertexShader = 'attribute vec2 lot;\nuniform float uT;\n' + GLSL_PROG +
        sh.vertexShader.replace('#include <begin_vertex>', `vec3 transformed = vec3(position); vec3 p = transformed; ${V_NEW} transformed = p;`);
      sh.fragmentShader = 'uniform float uA;\n' + sh.fragmentShader.replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse, uA );');
    };
    m.customProgramCacheKey = () => 'new-' + depth;
    return m; };
  const matB = growMat('gray'), matR = growMat('red'), matRd = growMat('depth'), matT = new THREE.MeshLambertMaterial({ flatShading: true });
  const matN = newMat(false), matNd = newMat(true);
  // fine white outlines on the additions: top and bottom edges, plus vertical edges at corners
  const lineGeo = (nr, nv, xy, keep, attrFn) => {
    const { ringStart, shapeRing } = index(nr, nv); let n = 0;
    for (let s = 0; s < nr.length; s++) if (keep(s)) n += 3 * (ringStart[shapeRing[s + 1]] - ringStart[shapeRing[s]]);
    const pos = new Float32Array(n * 6), att = new Float32Array(n * 8); let v = 0;
    const put = (x, y, k, a) => { const o = 3 * v, q = 4 * v++; pos[o] = x; pos[o + 1] = y; pos[o + 2] = k; att[q] = a[0]; att[q + 1] = a[1]; att[q + 2] = a[2]; att[q + 3] = a[3]; };
    for (let s = 0; s < nr.length; s++) { if (!keep(s)) continue; const a = attrFn(s);
      { const r = shapeRing[s], m = nv[r], st = ringStart[r]; let ar = 0;   // footprint size, to fade outlines on buildings too small to see
        for (let i = 0; i < m; i++) { const j = (i + 1) % m; ar += xy[2 * (st + i)] * xy[2 * (st + j) + 1] - xy[2 * (st + j)] * xy[2 * (st + i) + 1]; }
        a[3] = Math.sqrt(Math.abs(ar) / 2) * unit; }
      for (let r = shapeRing[s]; r < shapeRing[s + 1]; r++) { const m = nv[r], st = ringStart[r], P = i => [xy[2 * (st + i)] * unit, xy[2 * (st + i) + 1] * unit];
        for (let i = 0; i < m; i++) { const [x, y] = P(i), [x2, y2] = P((i + 1) % m), [x0, y0] = P((i + m - 1) % m);
          put(x, y, 0, a); put(x2, y2, 0, a); put(x, y, 1, a); put(x2, y2, 1, a);
          const ax = x - x0, ay = y - y0, bx = x2 - x, by = y2 - y, c = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1);
          if (c < 0.9) { put(x, y, 0, a); put(x, y, 1, a); } } } }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos.slice(0, 3 * v), 3)); g.setAttribute('ln', new THREE.BufferAttribute(att.slice(0, 4 * v), 4));
    return g; };
  const lineMat = new THREE.ShaderMaterial({ uniforms: { uT: U.uT, uCenterY: U.uCenterY, uSpan: U.uSpan, uS: { value: 1 }, uC: { value: new THREE.Color(0xffffff) }, uO: { value: 0.9 } }, transparent: true, depthWrite: false,
    vertexShader: `attribute vec4 ln; uniform float uT; uniform float uS; varying float vA; ${GLSL_PROG}
      void main(){ float k = prog(ln.z); vec3 p = vec3(position.xy, ln.x + position.z * ln.y * k - (k <= 0.0 ? 30.0 : 0.0));
      vA = smoothstep(6.0, 18.0, ln.w * uS);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); gl_Position.z -= 1.0e-5 * gl_Position.w; }`,
    fragmentShader: 'uniform vec3 uC; uniform float uO; varying float vA; void main(){ if (vA < 0.02) discard; gl_FragColor = vec4(uC, uO * vA); }' });
  const grownDh = s => { const j = D.b_lot[s]; return lotOk(j) ? D.m_dh[j] / 4 : 0; };
  const lnB = lineGeo(D.b_nr, D.b_nv, D.b_xy, s => keepBuilding(s) && grownDh(s) > 0, s => [D.b_h[s] / 4, grownDh(s), del[D.b_lot[s]]]);
  const lnN = lineGeo(D.n_nr, D.n_nv, D.n_xy, keepNew, s => { const j = D.n_id[s]; return [0, D.m_hnew[j] / 4, del[j]]; });
  // today's roofs stay in place under the translucent additions
  const roofs = extrude(D.b_nr, D.b_nv, D.b_xy, unit, keepBuilding, s => D.b_h[s] / 4, false, 0, () => []);
  const matG = new THREE.MeshBasicMaterial();
  matG.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, { uLot: U.uLot, uPark: U.uPark });
    sh.vertexShader = 'attribute float park;\nvarying float vPark;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvPark = park;');
    sh.fragmentShader = 'uniform vec3 uLot; uniform vec3 uPark; varying float vPark;\n' +
      sh.fragmentShader.replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( mix(uLot, uPark, vPark), opacity );');
  };
  const scene = new THREE.Scene();
  const mk = (g, m) => { const o = new THREE.Mesh(g, m); o.frustumCulled = false; return o; };
  const meshG = mk(gnd.g, matG), meshB = mk(bld.g, matB), meshT = mk(roofs.g, matT);
  const meshRd = mk(bld.g, matRd), meshNd = mk(nbd.g, matNd), meshR = mk(bld.g, matR), meshN = mk(nbd.g, matN);
  const lines = [lnB, lnN].map(g => { const o = new THREE.LineSegments(g, lineMat); o.frustumCulled = false; o.renderOrder = 20; return o; });
  meshRd.renderOrder = meshNd.renderOrder = 5; meshR.renderOrder = meshN.renderOrder = 10;
  const adds = [meshRd, meshNd, meshR, meshN, ...lines];
  scene.add(meshG, meshB, meshT, ...adds);
  scene.add(new THREE.AmbientLight(0xffffff, Math.PI * 0.46));
  const sun = new THREE.DirectionalLight(0xffffff, Math.PI * 0.78); sun.position.set(0.35, -0.8, 1.0); scene.add(sun);


  matB.color.set('#ffffff'); matT.color.set('#ffffff');
  matR.color.set('#b0121b'); matN.color.set('#b0121b');
  const cam = new THREE.OrthographicCamera(-1,1,1,-1,1,600000);
  cam.up.set(0,0,1);
  const direction = new THREE.Vector3(1,-0.45,0.95).normalize();
  let frameID=0, t=0, playing=false, started=0, delay=650, visible=false, firstVisit=true;
  let width=0, disposed=false;
  function render() {
    if (disposed) return;
    lineMat.uniforms.uS.value = width / neighborhoods[selected].span;
    renderer.render(scene,cam);
  }
  function setT(value) {
    t=Math.max(0,Math.min(1,value)); U.uT.value=t;
    for (const mesh of adds) mesh.visible=t>0;
    progress.style.transform=`scaleX(${t})`;
    section.dataset.progress=t.toFixed(3);
    state.textContent=t===0?'Buildings today':t===1?'At the floor-area limit':'Unused floor area rising';
    render();
  }
  function stop() { cancelAnimationFrame(frameID); frameID=0; playing=false; }
  function frame(now) {
    if (!visible || disposed) { frameID=0; return; }
    if (started===null) started=now-t*4200-delay;
    setT((now-started-delay)/4200);
    if(t<1) frameID=requestAnimationFrame(frame);
    else { frameID=0; playing=false; }
  }
  function play() {
    stop(); setT(0);
    if(reduceMotion.matches) { setT(1); return; }
    playing=true; started=performance.now();
    if(visible) frameID=requestAnimationFrame(frame);
  }
  function choose(i, restart=true) {
    selected=(i+neighborhoods.length)%neighborhoods.length;
    showName(); section.dataset.neighborhood=neighborhoods[selected].slug;
    const [x,y]=centers[selected], span=neighborhoods[selected].span;
    U.uCenterY.value=y; U.uSpan.value=span;
    cam.left=-span/2; cam.right=span/2; cam.top=span/2; cam.bottom=-span/2;
    cam.position.set(x,y,160).addScaledVector(direction,200000);
    cam.lookAt(x,y,160); cam.updateProjectionMatrix();
    if(restart) play(); else setT(0);
  }
  function resize() {
    width=canvas.clientWidth;
    renderer.setSize(width,width,false); render();
  }
  const resizeObserver=new ResizeObserver(resize); resizeObserver.observe(canvas);
  previous.addEventListener('click',()=>choose(selected-1));
  next.addEventListener('click',()=>choose(selected+1));
  document.getElementById('zoning-navigation').addEventListener('keydown',event=>{
    if(event.key==='ArrowLeft'||event.key==='ArrowRight') {
      event.preventDefault(); choose(selected+(event.key==='ArrowLeft'?-1:1));
    }
  });
  const observer=new IntersectionObserver(entries=>{
    visible=entries[0].isIntersecting && !document.hidden;
    if(visible) {
      if(firstVisit) { firstVisit=false; play(); }
      else if(playing && !frameID) { started=null; frameID=requestAnimationFrame(frame); }
    } else if(frameID) { cancelAnimationFrame(frameID); frameID=0; }
  },{threshold:0.35});
  observer.observe(canvas);
  document.addEventListener('visibilitychange',()=>{
    const rect=canvas.getBoundingClientRect();
    visible=!document.hidden && rect.bottom>innerHeight*0.35 && rect.top<innerHeight*0.65;
    if(!visible && frameID) { cancelAnimationFrame(frameID); frameID=0; }
    else if(visible && playing && !frameID) { started=null; frameID=requestAnimationFrame(frame); }
  });
  reduceMotion.addEventListener('change',()=>{ if(reduceMotion.matches) {stop();setT(1);} });
  choose(selected,false); resize();
  status.hidden=true;
  previous.disabled=next.disabled=false;
  section.dataset.ready='true';
  // Readable state for verifying the interaction in development.
  window.__neighborhoodZoning={get selected(){return neighborhoods[selected].slug;},get progress(){return t;},choose,play,setT};
  addEventListener('pagehide',()=>{disposed=true;stop();observer.disconnect();resizeObserver.disconnect();renderer.dispose();},{once:true});
}

// Fetch the model only as the reader approaches this part of the story.
const preloadObserver=new IntersectionObserver(entries=>{
  if(entries.some(entry=>entry.isIntersecting)) {
    preloadObserver.disconnect();
    main().catch(error=>{ status.textContent=error.message; section.dataset.ready='error'; console.error(error); });
  }
},{rootMargin:'1000px 0px'});
preloadObserver.observe(section);



