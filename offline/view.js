// Offline recommendation view: the screen for reco.js (docs/interfaces.md section 8).
// Loads offline_map_<carrier>.json (or a file chosen on the phone), keeps it in IndexedDB (localStorage as a fallback)
// so it works with no network, follows the phone's position and shows the top 3 spots on cards and a canvas map.
// The position stays in this page: it is never uploaded, stored or logged.
//
//   <link rel="stylesheet" href="view.css">
//   <div data-qoe-offline-reco data-maps="maps/"></div>      <!-- maps/offline_map_466-92.json, ... -->
//   <script type="module" src="view.js"></script>
//   window.qoeOfflineReco.reportTestResult(ok)               // after every finished latency or throughput test
//
// Modes: robust (default, ranks by throughput or latency) and connect (after FAILS_TO_CONNECT failed tests in a row or
// the outage button). No dependencies, no build step; the only request is the map file, from the page's own origin.

import { DEFAULTS, latLonToXY, prepareMap, recommend, walkTimes, xyToLatLon } from "./reco.js";

export const CARRIERS = [
  { code: "466-92", name: "中華電信" }, { code: "466-97", name: "台灣大哥大" }, { code: "466-01", name: "遠傳電信" },
];
const OTHER_NAMES = { "001-01": "測試網路" };
export const FAILS_TO_CONNECT = 3;   // failed tests in a row that switch to connect mode
export const RECOMPUTE_M = 10;       // recompute after the position moves this far
const FETCH_TIMEOUT_MS = 20000;
const DB_NAME = "qoe-offline-reco", STORE = "maps", LS = "qoeOfflineReco.";
const CARRIER_RE = /^\d{3}-\d{2,3}$/;

export const carrierName = (code) => (CARRIERS.find((c) => c.code === code) || {}).name || OTHER_NAMES[code] || code;

// ---------- text ----------

export function fmtWalk(walkS) { return walkS < 60 ? "不到 1 分鐘" : `約 ${Math.round(walkS / 60)} 分鐘`; }
export function fmtDist(m) { return m < 1000 ? `${Math.round(m)} 公尺` : `${(m / 1000).toFixed(1)} 公里`; }

// What the cards show for a cell: { main, unit, note } or null when the cell has no value for this mode.
export function fmtValue(cell, mode, metric) {
  if (mode === "connect") {
    const p = cell.connect && cell.connect.p_ok;
    return p == null ? null : { main: String(Math.round(p * 100)), unit: "%", note: "連線成功機率" };
  }
  const r = cell.robust || {};
  if (metric === "rtt") {
    if (r.rtt_ms == null) return null;
    return { main: String(Math.round(r.rtt_ms)), unit: "ms", note: r.rtt_std == null ? "延遲" : `波動 ± ${Math.round(r.rtt_std)}` };
  }
  if (r.tput_mbps == null) return null;
  return { main: r.tput_mbps.toFixed(1), unit: "Mbps", note: r.tput_std == null ? "網速" : `波動 ± ${r.tput_std.toFixed(1)}` };
}

// The number the map colours by (for latency lower is better; draw() flips it).
function cellNumber(cell, mode, metric) {
  if (mode === "connect") return cell.connect ? cell.connect.p_ok : null;
  return metric === "rtt" ? cell.robust.rtt_ms : cell.robust.tput_mbps;
}

// ---------- map file and its cache on the phone ----------

export function parseMap(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error("這個檔案不是 JSON"); }
  const c0 = doc && Array.isArray(doc.cells) ? doc.cells[0] : null;
  const ok = c0 && c0.robust && c0.connect && Number(doc.grid_m) > 0 && doc.origin && Number.isFinite(doc.origin.lat)
    && Number.isFinite(doc.origin.lon) && typeof doc.carrier === "string";
  if (!ok) throw new Error("這個檔案不是離線地圖（缺 cells、grid_m、origin 或 carrier）");
  return doc;
}

function idbRun(mode, op) {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error("no IndexedDB")); return; }
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "carrier" });
    open.onblocked = () => reject(new Error("IndexedDB blocked"));
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(STORE, mode), rq = op(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(rq.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error("IndexedDB failed")); };
    };
  });
}

// Entries: { carrier, version, generated, synthetic, tput_source, cached_at (epoch ms), text (the file as is) }.
export const mapStore = {
  async get(carrier) {
    try { const e = await idbRun("readonly", (s) => s.get(carrier)); if (e) return { ...e, store: "indexeddb" }; } catch { /* next */ }
    try { const t = localStorage.getItem(`${LS}map.${carrier}`); if (t) return { ...JSON.parse(t), store: "localstorage" }; } catch { /* none */ }
    return null;
  },
  async put(entry) {
    try { await idbRun("readwrite", (s) => s.put(entry)); return "indexeddb"; } catch { /* next */ }
    try {   // localStorage keeps one map only: a map is about 1.5 MB and the quota is about 5 MB per site
      for (const k of Object.keys(localStorage)) if (k.startsWith(`${LS}map.`)) localStorage.removeItem(k);
      localStorage.setItem(`${LS}map.${entry.carrier}`, JSON.stringify(entry));
      return "localstorage";
    } catch { return null; }
  },
};

const entryOf = (doc, text) => ({
  carrier: doc.carrier, version: doc.version ?? null, generated: doc.generated ?? null, synthetic: doc.synthetic === true,
  tput_source: doc.tput_source ?? null, cached_at: Date.now(), text,
});

function loadPrefs() { try { return JSON.parse(localStorage.getItem(`${LS}prefs`)) || {}; } catch { return {}; } }
function savePrefs(p) { try { localStorage.setItem(`${LS}prefs`, JSON.stringify(p)); } catch { /* private mode */ } }

// ---------- colours (blue sequential ramp, light to dark; colour-blind safe because only lightness carries value) ----------

const RAMP = ["#9dc8f7", "#84b9f3", "#6aabf1", "#519ced", "#338ced", "#257de0", "#2370cd", "#1b64be", "#1757ac",
  "#0f4a96", "#0e3d7e"].map((h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)));
const THEMES = {
  light: { surface: "#ffffff", far: [233, 237, 241], building: [163, 172, 182], ink: "#141c24", casing: "#ffffff",
    marker: "#ffffff", user: "#e8590c", ramp: RAMP },
  dark: { surface: "#161d24", far: [32, 40, 49], building: [74, 85, 97], ink: "#e3e8ed", casing: "#0e1318",
    marker: "#161d24", user: "#ff8a4c", ramp: [...RAMP].reverse() },   // dark: the anchor flips, better is lighter
};
function rampColor(ramp, t) {
  const u = Math.min(1, Math.max(0, t)) * (ramp.length - 1), i = Math.min(ramp.length - 2, Math.floor(u)), f = u - i;
  return ramp[i].map((v, k) => Math.round(v + (ramp[i + 1][k] - v) * f));
}
const css = (rgb) => `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const u = (sorted.length - 1) * q, i = Math.floor(u);
  return sorted[i] + (sorted[Math.min(i + 1, sorted.length - 1)] - sorted[i]) * (u - i);
}

// Walking route to a spot, rebuilt from the Dijkstra times of walkTimes(): cell indices from the start to the spot.
export function routeTo(map, reach, i, j) {
  const g = map.gridM, walk = (a, b) => { const c = map.cells.get(`${a},${b}`); return !!(c && c.walkable); };
  const cells = [[i, j]];
  let t = reach.get(`${i},${j}`);
  for (let n = 0; t !== undefined && n < 5000; n++) {
    let prev = null;
    for (const di of [-1, 0, 1]) for (const dj of [-1, 0, 1]) {
      const pi = i - di, pj = j - dj, tp = reach.get(`${pi},${pj}`);
      if ((!di && !dj) || tp === undefined || (prev && tp >= prev[2])) continue;
      if (di && dj && (!walk(i, pj) || !walk(pi, j))) continue;   // same no-corner-cutting rule as walkTimes()
      if (Math.abs(tp + (g * Math.hypot(di, dj)) / DEFAULTS.walk_mps - t) < 1e-6) prev = [pi, pj, tp];
    }
    if (!prev) break;   // a start cell
    [i, j, t] = prev;
    cells.push([i, j]);
  }
  return cells.reverse();
}

// ---------- the view ----------

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 11h5.5v11h5V11H20z"/></svg>';
const ZOOMS = { near: "附近", walk: "走路範圍", all: "全圖" };

const HTML = `
<header class="qor-top">
  <h2 class="qor-title">網路不好時，往哪走？</h2>
  <select class="qor-carrier" data-ref="carrier" aria-label="電信商"><option value="">選電信商</option></select>
</header>
<div class="qor-badges">
  <span class="qor-badge qor-badge-synth" data-ref="synth" hidden>示意資料（合成）</span>
  <span class="qor-badge" data-ref="placeholder" hidden>網速是暫定估計</span>
</div>
<div class="qor-banner" data-ref="banner" role="alert" hidden>
  <span>測速連續失敗 ${FAILS_TO_CONNECT} 次，已改找最容易連上的地方。</span>
  <button type="button" class="qor-link" data-ref="bannerBack">回到平常模式</button>
</div>
<button type="button" class="qor-outage" data-ref="outage" aria-pressed="false">
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>
  <span><b data-ref="outageMain">停電／基地台故障</b><small data-ref="outageSub">按這裡改找最容易連上的地方</small></span>
</button>
<div class="qor-seg" data-ref="seg" role="group" aria-label="平常模式比較什麼">
  <button type="button" data-metric="tput" aria-pressed="true">比網速</button>
  <button type="button" data-metric="rtt" aria-pressed="false">比延遲</button>
</div>
<p class="qor-mode" data-ref="modeLine"></p>
<p class="qor-status" data-ref="status" aria-live="polite"></p>
<section class="qor-result" aria-label="推薦地點">
  <p class="qor-here" data-ref="here" hidden></p>
  <div class="qor-msg" data-ref="msg" hidden><b data-ref="msgMain"></b><span data-ref="msgSub"></span></div>
  <ol class="qor-cards" data-ref="cards"></ol>
  <p class="qor-fewer" data-ref="fewer" hidden>其他方向沒有明顯比較好的地方。</p>
</section>
<figure class="qor-mapbox" data-ref="mapbox">
  <div class="qor-mapbar">
    <div class="qor-zoom" data-ref="zoom" role="group" aria-label="地圖範圍">
      <button type="button" data-zoom="near" aria-pressed="true">${ZOOMS.near}</button>
      <button type="button" data-zoom="walk" aria-pressed="false">${ZOOMS.walk}</button>
      <button type="button" data-zoom="all" aria-pressed="false">${ZOOMS.all}</button>
    </div>
    <button type="button" class="qor-small" data-ref="gps" hidden>用 GPS 定位</button>
  </div>
  <canvas data-ref="canvas" role="img" aria-label="地圖"></canvas>
  <figcaption class="qor-legend" data-ref="legend">
    <span class="qor-ramp"><b data-ref="rampName"></b><span data-ref="lo"></span><i data-ref="rampBar"></i><span data-ref="hi"></span></span>
    <span class="qor-keys">
      <span><i class="qor-sw qor-sw-building"></i>建築物</span>
      <span data-ref="keyFar"><i class="qor-sw qor-sw-far"></i><span data-ref="keyFarText">10 分鐘走不到</span></span>
      <span><i class="qor-sw qor-sw-user"></i>你</span>
      <span><i class="qor-sw qor-sw-spot">1</i>推薦</span>
    </span>
    <span>點地圖可以手動設定你的位置。</span>
  </figcaption>
</figure>
<footer class="qor-foot">
  <p data-ref="mapInfo"></p>
  <p class="qor-note" data-ref="synthNote" hidden>這是假城市的測試地圖（synthetic），不是宜蘭大學的真實資料。</p>
  <p class="qor-note" data-ref="placeholderNote" hidden>這張地圖的網速是用模擬的訊號品質（SINR）粗估的暫定值，還不是模型預測。</p>
  <label class="qor-file"><input type="file" accept=".json,application/json" data-ref="file"><span>從手機選地圖檔</span></label>
  <p class="qor-error" data-ref="err" role="alert" hidden></p>
  <p class="qor-privacy">推薦在這支手機上計算；這個畫面不會上傳或記錄你的位置。</p>
</footer>`;


export function mount(root, opts = {}) {
  if (root.qoeOfflineReco) return root.qoeOfflineReco;
  const o = { maps: "maps/", carrier: null, geolocation: true, sw: null, ...opts };
  root.classList.add("qor");
  root.setAttribute("lang", "zh-Hant");
  root.innerHTML = HTML;
  const $ = {};
  for (const el of root.querySelectorAll("[data-ref]")) $[el.dataset.ref] = el;

  const prefs = loadPrefs();
  const st = {
    carrier: null, map: null, entry: null, source: null, loading: false, error: null, refreshNote: null,
    mode: "robust", metric: prefs.metric === "rtt" ? "rtt" : "tput", failStreak: 0, autoSwitched: false,
    pos: null, posSource: "gps", gps: null, ext: null, geoError: null, calc: null, selected: 0, zoom: "near", frame: null,
  };
  let loadToken = 0, watchId = null, mapId = 0;

  // Maps come from the page's own origin only, so a crafted link cannot make the page call anyone else.
  let mapsBase = new URL(o.maps, document.baseURI);
  if (mapsBase.origin !== location.origin) mapsBase = new URL("maps/", document.baseURI);
  if (!mapsBase.pathname.endsWith("/")) mapsBase.pathname += "/";   // data-maps="maps" means the folder maps/
  const mapUrl = (carrier) => new URL(`offline_map_${carrier}.json`, mapsBase).href;

  function addCarrierOption(code) {
    if ([...$.carrier.options].some((op) => op.value === code)) return;
    const op = document.createElement("option");
    op.value = code;
    op.textContent = OTHER_NAMES[code] ? `${OTHER_NAMES[code]} ${code}` : code;
    $.carrier.append(op);
  }
  for (const c of CARRIERS) {
    const op = document.createElement("option");
    op.value = c.code;
    op.textContent = c.name;
    $.carrier.append(op);
  }

  // ----- map -----

  function useEntry(entry, source) {
    const doc = JSON.parse(entry.text);
    const map = prepareMap(doc);
    let gx0 = Infinity, gx1 = -Infinity, gy0 = Infinity, gy1 = -Infinity;
    for (const c of doc.cells) { gx0 = Math.min(gx0, c.gx); gx1 = Math.max(gx1, c.gx); gy0 = Math.min(gy0, c.gy); gy1 = Math.max(gy1, c.gy); }
    map.bounds = { gx0, gx1, gy0, gy1 };
    st.map = map;
    st.entry = entry;
    st.source = source;
    st.error = null;
    mapId += 1;
    compute();
  }

  async function loadCarrier(carrier) {
    if (!CARRIER_RE.test(carrier || "")) throw new Error(`電信商代碼要像 466-92：${carrier}`);
    const token = ++loadToken;
    st.carrier = carrier;
    savePrefs({ ...loadPrefs(), carrier });
    addCarrierOption(carrier);
    $.carrier.value = carrier;
    if (st.map && st.map.carrier !== carrier) { st.map = null; st.entry = null; st.calc = null; }
    st.loading = true;
    st.error = null;
    st.refreshNote = null;
    render();
    let cached = await mapStore.get(carrier);
    if (token !== loadToken) return;
    try { if (cached) useEntry(cached, "cache"); } catch { cached = null; }   // a damaged copy counts as none
    try {
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
      let text;
      try {
        const res = await fetch(mapUrl(carrier), { cache: "no-cache", signal: ac.signal });
        if (!res.ok) throw new Error(res.status === 404 ? "伺服器上還沒有這家電信商的離線地圖" : `下載失敗（HTTP ${res.status}）`);
        text = await res.text();
      } finally { clearTimeout(timer); }
      if (token !== loadToken) return;
      if (cached && cached.text === text) { st.refreshNote = "已是最新"; return; }
      const doc = parseMap(text);
      if (doc.carrier !== carrier) throw new Error(`檔案裡的電信商是 ${doc.carrier}，不是 ${carrier}`);
      const entry = entryOf(doc, text);
      entry.store = await mapStore.put(entry);
      if (token !== loadToken) return;
      useEntry(entry, "network");
    } catch (err) {
      if (token !== loadToken) return;
      // fetch() rejects with a TypeError when there is no network; anything else is a bad answer (404, broken file)
      if (cached) st.refreshNote = err instanceof TypeError || err.name === "AbortError" ? "沒連上網路" : `沒能更新：${err.message}`;
      else st.error = err.name === "AbortError" ? "下載逾時" : err.message || "下載失敗";
    } finally {
      if (token === loadToken) { st.loading = false; render(); }
    }
  }

  async function loadFile(file) {
    try {
      const text = await file.text();
      const doc = parseMap(text);
      if (!CARRIER_RE.test(doc.carrier)) throw new Error(`檔案裡的電信商代碼不對：${doc.carrier}`);
      loadToken += 1;   // a download still running must not replace this file
      const entry = entryOf(doc, text);
      entry.store = await mapStore.put(entry);
      st.carrier = doc.carrier;
      savePrefs({ ...loadPrefs(), carrier: doc.carrier });
      addCarrierOption(doc.carrier);
      $.carrier.value = doc.carrier;
      st.loading = false;
      st.refreshNote = null;
      useEntry(entry, "file");
    } catch (err) {
      st.error = err.message || "讀不到這個檔案";
      render();
    }
  }

  // ----- position -----

  function startGps() {
    if (!o.geolocation) return;
    if (!("geolocation" in navigator)) { st.geoError = "unsupported"; render(); return; }
    if (watchId !== null) return;
    watchId = navigator.geolocation.watchPosition(onFix, onGeoError, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
  }
  function onFix(p) {
    st.gps = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
    st.geoError = null;
    if (st.posSource === "gps") setPos(st.gps, "gps");
    else render();
  }
  function onGeoError(e) {
    if (e.code === 1) {
      st.geoError = window.isSecureContext === false ? "insecure" : "denied";
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    } else st.geoError = e.code === 2 ? "unavailable" : "timeout";
    render();
  }

  function setPos(p, source) {
    const acc = Number.isFinite(p.acc) ? p.acc : null;
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) st.pos = { x: p.x, y: p.y, acc };
    else if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) st.pos = { lat: p.lat, lon: p.lon, acc };
    else throw new TypeError("setPosition needs {lat, lon} or {x, y}");
    st.posSource = source;
    compute();
  }
  // Local metres on the current map (positions given in lat/lon are converted with the map's origin).
  const posXY = () => (st.pos.lat !== undefined ? latLonToXY(st.pos.lat, st.pos.lon, st.map.origin) : [st.pos.x, st.pos.y]);
  function positionOut() {
    const [x, y] = st.map ? posXY() : [st.pos.x ?? null, st.pos.y ?? null];
    const [lat, lon] = st.pos.lat !== undefined ? [st.pos.lat, st.pos.lon] : st.map ? xyToLatLon(x, y, st.map.origin) : [null, null];
    return { lat, lon, x, y, acc: st.pos.acc, source: st.posSource };
  }

  // ----- recommendation -----

  function compute() {
    if (!st.map || !st.pos) { st.calc = null; render(); return; }
    const [x, y] = posXY();
    const key = `${mapId}|${st.mode}|${st.metric}`;
    if (st.calc && st.calc.key === key && Math.hypot(x - st.calc.x, y - st.calc.y) <= RECOMPUTE_M) { render(); return; }
    const reach = walkTimes(st.map, x, y, DEFAULTS.max_walk_s, DEFAULTS.walk_mps);
    const res = reach.size ? recommend(st.map, { x, y }, { mode: st.mode, metric: st.metric }) : null;
    st.calc = { key, x, y, reach, res };
    st.selected = 0;
    render();
  }

  function setMode(mode) {
    if (mode !== "robust" && mode !== "connect") throw new TypeError(`unknown mode ${mode}`);
    st.mode = mode;
    if (mode === "robust") { st.autoSwitched = false; st.failStreak = 0; }
    compute();
  }
  function setMetric(metric) {
    if (metric !== "tput" && metric !== "rtt") throw new TypeError(`unknown metric ${metric}`);
    st.metric = metric;
    savePrefs({ ...loadPrefs(), metric });
    compute();
  }
  function reportTestResult(ok) {
    if (ok) st.failStreak = 0;
    else {
      st.failStreak += 1;
      if (st.failStreak >= FAILS_TO_CONNECT && st.mode !== "connect") { st.autoSwitched = true; setMode("connect"); return; }
    }
    render();
  }

  function status() {
    if (!st.map) return st.loading ? "loading" : "no-map";
    if (!st.pos) return "no-position";
    if (!st.calc.reach.size) return inside() ? "unreachable" : "outside";
    return st.calc.res.stay ? "stay" : "ok";
  }
  function inside() {
    const b = st.map.bounds, g = st.map.gridM, [x, y] = posXY();
    return x >= b.gx0 * g && x < (b.gx1 + 1) * g && y >= b.gy0 * g && y < (b.gy1 + 1) * g;
  }
  function outsideBy() {
    const b = st.map.bounds, g = st.map.gridM, [x, y] = posXY();
    const dx = Math.max(b.gx0 * g - x, 0, x - (b.gx1 + 1) * g), dy = Math.max(b.gy0 * g - y, 0, y - (b.gy1 + 1) * g);
    return Math.hypot(dx, dy);
  }

  // ----- drawing the page -----

  function render() {
    const s = status(), e = st.entry, res = st.calc && st.calc.res;
    $.synth.hidden = $.synthNote.hidden = !(e && e.synthetic);
    const placeholder = !!(e && e.tput_source === "twin_sinr_placeholder");
    $.placeholder.hidden = $.placeholderNote.hidden = !placeholder || st.mode === "connect";

    const connect = st.mode === "connect";
    $.outage.setAttribute("aria-pressed", String(connect));
    $.outageMain.textContent = connect ? "停電／故障模式中" : "停電／基地台故障";
    $.outageSub.textContent = connect ? "按這裡回到平常模式" : "按這裡改找最容易連上的地方";
    $.banner.hidden = !(connect && st.autoSwitched);
    $.seg.hidden = connect;
    for (const b of $.seg.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.metric === st.metric));
    $.modeLine.textContent = connect ? "找最容易連上網路的地方（不管網速）。"
      : st.metric === "rtt" ? "找延遲低又穩定、走得到的地方。" : "找網速快又穩定、走得到的地方。";

    $.status.textContent = statusText(s);
    $.status.classList.toggle("qor-warn", ["denied", "insecure", "unavailable", "timeout", "unsupported"].includes(st.geoError) && !st.pos);

    // where you are now
    const [hx, hy] = st.map && st.pos ? posXY() : [0, 0];
    const hereCell = st.map && st.pos ? st.map.cells.get(`${Math.floor(hx / st.map.gridM)},${Math.floor(hy / st.map.gridM)}`) : null;
    const hv = hereCell && ["ok", "stay"].includes(s) ? fmtValue(hereCell, st.mode, st.metric) : null;
    $.here.hidden = !hv;
    if (hv) $.here.textContent = connect ? `你這格：連線成功機率 ${hv.main}%` : `你這格：${hv.main} ${hv.unit}（${hv.note}）`;
    $.err.hidden = !(st.error && st.map);
    $.err.textContent = st.error || "";

    const msg = messageFor(s);
    $.msg.hidden = !msg;
    $.msg.dataset.kind = s;
    if (msg) { $.msgMain.textContent = msg[0]; $.msgSub.textContent = msg[1]; }

    $.cards.replaceChildren(...(s === "ok" ? res.spots.map(card) : []));
    $.fewer.hidden = !(s === "ok" && res.spots.length < DEFAULTS.k);

    $.gps.hidden = !(o.geolocation ? st.posSource !== "gps" : st.posSource === "manual" && st.ext);
    $.mapbox.hidden = !st.map && !st.loading;   // no empty frame while there is no map to draw
    $.zoom.hidden = !(st.calc && st.calc.reach.size);   // with nothing in walking range the whole map is shown
    for (const b of $.zoom.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.zoom === st.zoom));
    $.mapInfo.textContent = mapInfoText();
    draw();
  }

  function statusText(s) {
    const geo = {
      denied: "沒有定位權限", insecure: "這個網址不能用定位（要 https）", unavailable: "暫時抓不到定位",
      timeout: "定位逾時", unsupported: "這個瀏覽器不能定位",
    }[st.geoError];
    if (!st.pos) {
      if (!st.map) return geo ? `${geo}。` : "";
      return geo ? `${geo}：可以在地圖上點你的位置。` : "等待定位中…也可以直接在地圖上點你的位置。";
    }
    const acc = st.pos.acc;
    const head = st.posSource === "manual" ? "手動設定的位置" : st.posSource === "external" ? "量測網頁給的位置" : "GPS 定位";
    const accText = acc == null ? "" : `，精度 ±${Math.round(acc)} 公尺`;
    const warn = acc != null && acc > 50 ? "（誤差大，結果僅供參考）" : "";
    return `${head}${accText}${warn}`;
  }

  function messageFor(s) {
    if (s === "loading") return ["下載離線地圖中…", "第一次要有網路；存到手機後就不用了。"];
    if (s === "no-map") {
      if (st.error) return ["沒有可用的離線地圖", `${st.error}。手機裡也還沒存過這家的地圖；可以從手機選地圖檔。`];
      return ["還沒有離線地圖", "先選電信商（第一次要有網路），或從手機選地圖檔。"];
    }
    if (s === "outside") {
      const b = st.map.bounds, g = st.map.gridM, w = ((b.gx1 + 1 - b.gx0) * g) / 1000, h = ((b.gy1 + 1 - b.gy0) * g) / 1000;
      return ["你不在離線地圖的範圍內", `這張地圖只涵蓋以宜蘭大學為中心的 ${w.toFixed(1)} × ${h.toFixed(1)} 公里；你離範圍約 ${fmtDist(outsideBy())}。`];
    }
    if (s === "unreachable") return ["附近找不到走得到的地方", "200 公尺內沒有能走的格子（可能在大樓裡）。"];
    if (s === "stay") return ["留在原地就好", "走 10 分鐘內，沒有明顯比這裡好的地方。"];
    if (s === "ok" && !inside()) return ["你在地圖範圍外", `離範圍約 ${fmtDist(outsideBy())}，只看得到邊緣附近的地方。`];
    return null;
  }

  function card(spot, k) {
    const v = fmtValue(spot, st.mode, st.metric) || { main: "–", unit: "", note: "" };
    const li = document.createElement("li");
    li.className = "qor-card";
    Object.assign(li.dataset, { rank: k + 1, gx: spot.gx, gy: spot.gy, walkS: spot.walk_s, distM: spot.dist_m, direction: spot.direction });
    li.innerHTML = `<button type="button" class="qor-card-btn" aria-pressed="${k === st.selected}">
      <span class="qor-rank">${k + 1}</span>
      <span class="qor-card-body"><span class="qor-dir"><span class="qor-arrow">${ARROW}</span><b></b><span></span></span>
        <span class="qor-walk"></span></span>
      <span class="qor-val"><span><b></b><small></small></span><small class="qor-val-note"></small></span></button>`;
    li.querySelector(".qor-arrow").style.transform = `rotate(${spot.bearing_deg}deg)`;
    li.querySelector(".qor-dir b").textContent = `${spot.direction}方`;
    li.querySelector(".qor-dir > span:last-child").textContent = `直線 ${fmtDist(spot.dist_m)}`;
    li.querySelector(".qor-walk").textContent = `走路${fmtWalk(spot.walk_s)}`;
    li.querySelector(".qor-val b").textContent = v.main;
    li.querySelector(".qor-val small").textContent = v.unit === "%" ? v.unit : ` ${v.unit}`;
    li.querySelector(".qor-val-note").textContent = v.note;
    li.querySelector("button").addEventListener("click", () => { st.selected = k; render(); });
    return li;
  }

  function mapInfoText() {
    const e = st.entry;
    if (!e) return st.carrier ? `離線地圖：${carrierName(st.carrier)}（${st.carrier}）還沒有存到手機。` : "";
    const when = new Date(e.cached_at).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
    const from = { network: "剛下載", cache: "手機裡存的", file: "從檔案讀的" }[st.source] || "";
    const parts = [`離線地圖：${carrierName(e.carrier)}（${e.carrier}）`];
    if (e.generated) parts.push(`產生於 ${e.generated}`);
    parts.push(`${e.store ? "存到手機" : "沒能存到手機"} ${when}`);
    if (from) parts.push(from);
    if (st.refreshNote) parts.push(st.refreshNote);
    return parts.join(" · ");
  }

  // ----- canvas map -----

  const theme = () => (matchMedia("(prefers-color-scheme: dark)").matches ? THEMES.dark : THEMES.light);

  function draw() {
    const cv = $.canvas, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext("2d"), th = theme(), font = getComputedStyle(root).fontFamily;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = th.surface;
    ctx.fillRect(0, 0, w, h);
    st.frame = null;
    $.legend.hidden = !st.map;
    if (!st.map) return;

    const m = st.map, g = m.gridM, b = m.bounds, calc = st.calc, zoom = calc && calc.reach.size ? st.zoom : "all";
    const near = zoom !== "all";   // cells you cannot reach in 10 minutes stay uncoloured
    // what is shown: you and the spots, the area you can walk to, or the whole map
    let x0, x1, y0, y1;
    if (zoom === "near") {
      const pts = [[calc.x, calc.y], ...(calc.res.stay ? [] : calc.res.spots.map((sp) => [sp.x_m, sp.y_m]))];
      x0 = Math.min(...pts.map((p) => p[0])); x1 = Math.max(...pts.map((p) => p[0]));
      y0 = Math.min(...pts.map((p) => p[1])); y1 = Math.max(...pts.map((p) => p[1]));
      const half = Math.max(150, Math.max(x1 - x0, y1 - y0) / 2 + 50), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      x0 = cx - half; x1 = cx + half; y0 = cy - half; y1 = cy + half;
    } else if (zoom === "walk") {
      x0 = y0 = Infinity; x1 = y1 = -Infinity;
      for (const k of calc.reach.keys()) {
        const [i, j] = k.split(",").map(Number);
        x0 = Math.min(x0, i * g); x1 = Math.max(x1, (i + 1) * g); y0 = Math.min(y0, j * g); y1 = Math.max(y1, (j + 1) * g);
      }
      x0 = Math.min(x0, calc.x) - g; x1 = Math.max(x1, calc.x) + g; y0 = Math.min(y0, calc.y) - g; y1 = Math.max(y1, calc.y) + g;
    } else { x0 = b.gx0 * g; x1 = (b.gx1 + 1) * g; y0 = b.gy0 * g; y1 = (b.gy1 + 1) * g; }
    const s = Math.min(w / (x1 - x0), h / (y1 - y0)), ox = (w - (x1 - x0) * s) / 2, oy = (h - (y1 - y0) * s) / 2;
    const X = (x) => ox + (x - x0) * s, Y = (y) => oy + (y1 - y) * s;
    st.frame = { x0, y1, s, ox, oy };

    // colour scale: 5th to 95th percentile of the coloured cells
    const vals = [];
    for (const c of m.cells.values()) {
      if (!c.walkable || (near && !calc.reach.has(`${c.gx},${c.gy}`))) continue;
      const v = cellNumber(c, st.mode, st.metric);
      if (v != null) vals.push(v);
    }
    vals.sort((p, q) => p - q);
    let lo = quantile(vals, 0.05), hi = quantile(vals, 0.95);
    if (lo === null) lo = hi = 0;
    if (hi - lo < 1e-9) { lo -= st.mode === "connect" ? 0.01 : 1; hi += st.mode === "connect" ? 0 : 1; }
    // values past either end take the end colour; the legend then says "<=" or ">="
    const clip = { lo: vals.length > 0 && vals[0] < lo - 1e-9, hi: vals.length > 0 && vals[vals.length - 1] > hi + 1e-9 };
    const lowerBetter = st.mode === "robust" && st.metric === "rtt";
    const goodness = (v) => (lowerBetter ? (hi - v) / (hi - lo) : (v - lo) / (hi - lo));

    // cells, one pixel each, scaled up without smoothing. A walkable cell with no value for this mode gets the
    // "cannot reach" colour; when one is on screen the legend key says "or no data".
    const nx = b.gx1 - b.gx0 + 1, ny = b.gy1 - b.gy0 + 1, img = new ImageData(nx, ny), px = img.data;
    const onScreen = (c) => X((c.gx + 1) * g) > 0 && X(c.gx * g) < w && Y(c.gy * g) > 0 && Y((c.gy + 1) * g) < h;
    let noValue = false;
    for (const c of m.cells.values()) {
      let rgb;
      if (!c.walkable) rgb = th.building;
      else if (near && !calc.reach.has(`${c.gx},${c.gy}`)) rgb = th.far;
      else {
        const v = cellNumber(c, st.mode, st.metric);
        rgb = v == null ? th.far : rampColor(th.ramp, goodness(v));
        if (v == null && !noValue) noValue = onScreen(c);
      }
      const q = ((b.gy1 - c.gy) * nx + (c.gx - b.gx0)) * 4;
      px[q] = rgb[0]; px[q + 1] = rgb[1]; px[q + 2] = rgb[2]; px[q + 3] = 255;
    }
    const off = document.createElement("canvas");
    off.width = nx; off.height = ny;
    off.getContext("2d").putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, X(b.gx0 * g), Y((b.gy1 + 1) * g), nx * g * s, ny * g * s);

    if (calc) {
      const [px0, py0] = posXY(), ux = X(px0), uy = Y(py0), spots = calc.res && !calc.res.stay ? calc.res.spots : [];
      // accuracy circle
      if (st.pos.acc) {
        ctx.beginPath();
        ctx.arc(ux, uy, Math.max(st.pos.acc * s, 9), 0, 2 * Math.PI);
        ctx.fillStyle = "rgba(232, 89, 12, 0.12)";
        ctx.strokeStyle = "rgba(232, 89, 12, 0.55)";
        ctx.lineWidth = 1;
        ctx.fill();
        ctx.stroke();
      }
      // walking route to the selected spot
      const sel = spots[st.selected];
      if (sel) {
        const route = routeTo(m, calc.reach, sel.gx, sel.gy).map(([i, j]) => [X((i + 0.5) * g), Y((j + 0.5) * g)]);
        route.unshift([ux, uy]);
        for (const [width, color] of [[6, th.casing], [3, th.ink]]) {
          ctx.beginPath();
          route.forEach(([a, c], n) => (n ? ctx.lineTo(a, c) : ctx.moveTo(a, c)));
          ctx.lineWidth = width;
          ctx.lineJoin = ctx.lineCap = "round";
          ctx.strokeStyle = color;
          ctx.stroke();
        }
      }
      // spots, the selected one last so it is on top
      const order = spots.map((sp, k) => k).sort((p, q) => (p === st.selected) - (q === st.selected));
      for (const k of order) {
        const sp = spots[k], cx = X(sp.x_m), cy = Y(sp.y_m), on = k === st.selected, r = on ? 12 : 10;
        ctx.beginPath();
        ctx.arc(cx, cy, r + 2, 0, 2 * Math.PI);
        ctx.fillStyle = th.casing;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.fillStyle = on ? th.ink : th.marker;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = th.ink;
        ctx.stroke();
        ctx.fillStyle = on ? th.marker : th.ink;
        ctx.font = `700 ${on ? 13 : 12}px ${font}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(k + 1), cx, cy + 0.5);
      }
      // you
      ctx.beginPath();
      ctx.arc(ux, uy, 7, 0, 2 * Math.PI);
      ctx.fillStyle = th.user;
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = th.casing;
      ctx.stroke();
    }
    drawNorth(ctx, w, th, font);
    drawScale(ctx, h, s, th, font);
    legend(lo, hi, clip, th, near, noValue);
    $.canvas.setAttribute("aria-label", calc && calc.res && !calc.res.stay
      ? `地圖：橘點是你，數字是 ${calc.res.spots.length} 個推薦地點，線是走到第 ${st.selected + 1} 個的路。點地圖可以改位置。`
      : `地圖：顏色越${th === THEMES.dark ? "淺" : "深"}的地方越好，灰色是建築物。點地圖可以設定你的位置。`);
  }

  function drawNorth(ctx, w, th, font) {
    const x = w - 22, y = 24;
    ctx.fillStyle = th.casing;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.arc(x, y, 15, 0, 2 * Math.PI);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = th.ink;
    ctx.beginPath();
    ctx.moveTo(x, y - 12); ctx.lineTo(x + 5, y - 3); ctx.lineTo(x - 5, y - 3);
    ctx.closePath();
    ctx.fill();
    ctx.font = `700 11px ${font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("北", x, y + 5);
  }

  function drawScale(ctx, h, s, th, font) {
    const len = [10, 20, 50, 100, 200, 500, 1000].filter((L) => L * s <= 110).pop() || 10, px = len * s, x = 12, y = h - 14;
    ctx.fillStyle = th.casing;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x - 6, y - 20, px + 12, 28);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = th.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, y - 5); ctx.lineTo(x, y); ctx.lineTo(x + px, y); ctx.lineTo(x + px, y - 5);
    ctx.stroke();
    ctx.fillStyle = th.ink;
    ctx.font = `600 11px ${font}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(len >= 1000 ? `${len / 1000} 公里` : `${len} 公尺`, x, y - 8);
  }

  function legend(lo, hi, clip, th, near, noValue) {
    const f = st.mode === "connect" ? (v) => `${Math.round(v * 100)}%`
      : st.metric === "rtt" ? (v) => `${Math.round(v)} ms` : (v) => `${v.toFixed(0)} Mbps`;
    const low = `${clip.lo ? "≤" : ""}${f(lo)}`, high = `${clip.hi ? "≥" : ""}${f(hi)}`;
    const lowerBetter = st.mode === "robust" && st.metric === "rtt";
    const [name, worse, better] = st.mode === "connect" ? ["連線成功機率", "較低", "較高"]
      : lowerBetter ? ["延遲", "較高", "較低"] : ["網速", "較慢", "較快"];
    $.rampName.textContent = name;
    $.lo.textContent = `${worse} ${lowerBetter ? high : low}`;
    $.hi.textContent = `${lowerBetter ? low : high} ${better}`;
    $.rampBar.style.background = `linear-gradient(to right, ${th.ramp.map(css).join(", ")})`;
    $.keyFar.hidden = !near && !noValue;
    $.keyFarText.textContent = noValue ? "10 分鐘走不到或沒有資料" : "10 分鐘走不到";
  }

  // ----- events -----

  $.carrier.addEventListener("change", () => { if ($.carrier.value) loadCarrier($.carrier.value).catch(() => {}); });
  $.file.addEventListener("change", () => { if ($.file.files[0]) loadFile($.file.files[0]); $.file.value = ""; });
  $.outage.addEventListener("click", () => setMode(st.mode === "connect" ? "robust" : "connect"));
  $.bannerBack.addEventListener("click", () => setMode("robust"));
  for (const b of $.seg.querySelectorAll("button")) b.addEventListener("click", () => setMetric(b.dataset.metric));
  for (const b of $.zoom.querySelectorAll("button")) b.addEventListener("click", () => { st.zoom = b.dataset.zoom; render(); });
  $.gps.addEventListener("click", () => {
    if (!o.geolocation) { if (st.ext) setPos(st.ext, "external"); return; }   // back to the host page's position
    st.posSource = "gps";
    if (st.gps) setPos(st.gps, "gps"); else { st.pos = null; compute(); }
    startGps();
  });
  $.canvas.addEventListener("click", (ev) => {
    const f = st.frame;
    if (!f) return;
    const r = $.canvas.getBoundingClientRect();
    if (st.zoom === "all") st.zoom = "near";
    setPos({ x: f.x0 + (ev.clientX - r.left - f.ox) / f.s, y: f.y1 - (ev.clientY - r.top - f.oy) / f.s }, "manual");
  });
  if (globalThis.ResizeObserver) new ResizeObserver(() => draw()).observe($.canvas);
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => draw());

  // ----- start -----

  const api = {
    reportTestResult,
    setCarrier: (carrier) => loadCarrier(String(carrier || "").trim()),
    setPosition(p) {   // a tap on the map wins over the host page's positions until the GPS button is pressed
      if (st.posSource !== "manual") { setPos(p || {}, "external"); st.ext = p; return; }
      if (!((Number.isFinite(p?.x) && Number.isFinite(p?.y)) || (Number.isFinite(p?.lat) && Number.isFinite(p?.lon)))) {
        throw new TypeError("setPosition needs {lat, lon} or {x, y}");
      }
      st.ext = p;
      render();
    },
    setMode,
    setMetric,
    getState() {
      const r = st.calc && st.calc.res;
      return JSON.parse(JSON.stringify({
        carrier: st.carrier, mode: st.mode, metric: st.metric, failStreak: st.failStreak, autoSwitched: st.autoSwitched,
        status: status(), error: st.error,
        map: st.entry ? { carrier: st.entry.carrier, version: st.entry.version, generated: st.entry.generated,
          synthetic: st.entry.synthetic, tput_source: st.entry.tput_source, cached_at: st.entry.cached_at,
          store: st.entry.store || null, source: st.source, cells: st.map.cells.size } : null,
        position: st.pos ? positionOut() : null,
        result: r ? { stay: r.stay, here_score: r.here_score, spots: r.spots } : null,
      }));
    },
  };
  root.qoeOfflineReco = api;
  window.qoeOfflineReco = api;

  if (o.sw && "serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register(new URL(o.sw, document.baseURI)).catch(() => { /* the page works without it */ });
  }
  render();
  startGps();
  const first = CARRIER_RE.test(o.carrier || "") ? o.carrier : prefs.carrier;
  if (CARRIER_RE.test(first || "")) loadCarrier(first).catch(() => {});
  window.dispatchEvent(new CustomEvent("qoeofflinereco:ready", { detail: api }));
  return api;
}

// Auto-mount on <div data-qoe-offline-reco>. data-maps: folder of the map files; data-carrier: MCC-MNC;
// data-sw: service worker to register; data-geolocation="off": the host page passes positions with setPosition().
// data-url-params: also read ?carrier= and ?maps= from the address (the standalone view.html does).
if (typeof document !== "undefined") {
  const start = () => {
    for (const el of document.querySelectorAll("[data-qoe-offline-reco]")) {
      const d = el.dataset, q = new URLSearchParams(d.urlParams !== undefined ? location.search : "");
      mount(el, {
        maps: q.get("maps") || d.maps || "maps/", carrier: q.get("carrier") || d.carrier || null,
        geolocation: d.geolocation !== "off", sw: d.sw || null,
      });
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
}
