/* RadarStore — tudo que lê/grava no storage, compartilhado por scanner, robô (background), popup e histórico.
 *
 * Observação do histórico (priceHistory[url][i]):
 *   p = preço atual · t = momento · o = preço original (riscado) · d = % de desconto · e = 1 se o original é ESTIMADO
 * Uma nova observação é gravada quando algo muda (preço, original ou desconto) ou após 5 h sem registro.
 */
(function (root) {
  'use strict';
  let HEARTBEAT = 5 * 3600e3, KEEP_MS = 120 * 86400e3, KEEP_POINTS = 240;
  // Permite ajustar a retenção (a nuvem usa valores menores para o arquivo não crescer com centenas de keywords).
  function configure(o) { o = o || {}; if (o.heartbeatMs) HEARTBEAT = o.heartbeatMs; if (o.keepMs) KEEP_MS = o.keepMs; if (o.keepPoints) KEEP_POINTS = o.keepPoints; }
  const get = (k) => browser.storage.local.get(k);
  const set = (o) => browser.storage.local.set(o);

  // Fila: gravações do mesmo contexto nunca se sobrepõem.
  const queues = {};
  const enqueue = (name, fn) => {
    const job = (queues[name] || Promise.resolve()).then(fn);
    queues[name] = job.catch(() => {});
    return job;
  };

  const dropRel = (a, b, tol) => { const r = (a - b) / b; return Math.abs(r) > tol ? r : 0; };

  // ---------- gravação de uma leva de produtos ----------
  function record(batch, keyword) { return enqueue('hist', () => doRecord(batch, keyword)); }

  async function doRecord(batch, keyword) {
    const d = await get(['radarPetPriceHistory', 'radarPetCatalog']);
    const hist = d.radarPetPriceHistory || {}, cat = d.radarPetCatalog || {};
    const now = Date.now(), iso = new Date(now).toISOString();
    const ch = { total: 0, newItems: 0, priceDown: 0, priceUp: 0, discUp: 0, discDown: 0, origUp: 0, origDown: 0, commUp: 0, commDown: 0 };
    // O mesmo produto pode chegar pelo navegador (-i.LOJA.ITEM) e pela API (/product/LOJA/ITEM): usa a chave que já existe.
    const events = [];   // itens que mudaram de forma relevante (usado nos alertas)
    const idToKey = new Map();
    for (const k of Object.keys(hist)) { const id = RadarLib.itemKey(k); if (id) idToKey.set(id, k); }

    for (const i of batch || []) {
      const p = RadarLib.parsePrice(i.price);
      if (!i.url || !Number.isFinite(p) || p <= 0) continue;
      ch.total++;
      const id = RadarLib.itemKey(i.url);
      const key = (id && idToKey.get(id)) || i.url;
      if (id && !idToKey.has(id)) idToKey.set(id, key);

      let o = RadarLib.parsePrice(i.oldPrice); o = Number.isFinite(o) && o > p ? o : null;
      let dd = parseInt(String(i.claimedDiscount || '').replace(/[^\d]/g, ''), 10);
      dd = Number.isFinite(dd) && dd > 0 && dd < 100 ? dd : null;
      let est = 0;
      if (o && dd === null) dd = Math.round((1 - p / o) * 100);
      if (!o && dd) { o = Math.round(p / (1 - dd / 100) * 100) / 100; est = 1; } // card só mostrou o "-35%"

      const obs = { p, t: now };
      if (o) { obs.o = o; if (est) obs.e = 1; }
      if (dd) obs.d = dd;

      const old = cat[key] || {};
      const rate = Number.isFinite(i.commissionRate) ? i.commissionRate : (Number.isFinite(old.commissionRate) ? old.commissionRate : null);
      if (rate !== null) obs.c = Math.round(rate * 10000) / 10000;   // taxa de comissão no momento

      const h = hist[key] || [], last = h[h.length - 1];
      if (!last) ch.newItems++;
      else {
        const prevMin = Math.min(...h.map(x => x.p)), prevMax = Math.max(...h.map(x => x.p));
        if (p < last.p - 0.005) ch.priceDown++; else if (p > last.p + 0.005) ch.priceUp++;
        const ld = Number.isFinite(last.d) ? last.d : (Number.isFinite(last.o) && last.o > last.p ? Math.round((1 - last.p / last.o) * 100) : null);
        if (dd !== null && ld !== null) { if (dd > ld) ch.discUp++; else if (dd < ld) ch.discDown++; }
        // Original só é comparado quando os DOIS são exatos (estimado muda junto com o preço e geraria falso alarme).
        if (o && !est && last.o && !last.e) { const r = dropRel(o, last.o, 0.005); if (r > 0) ch.origUp++; else if (r < 0) ch.origDown++; }
        if (obs.c !== undefined && Number.isFinite(last.c)) { if (obs.c > last.c + 1e-6) ch.commUp++; else if (obs.c < last.c - 1e-6) ch.commDown++; }
        const commUpNow = obs.c !== undefined && Number.isFinite(last.c) && obs.c > last.c + 1e-6;
        if (p < last.p - 0.005 || (dd !== null && ld !== null && dd > ld) || commUpNow) {
          events.push({
            url: key, title: i.title || '', image: i.image || '', price: p, prevPrice: last.p, disc: dd, prevDisc: ld,
            rate, prevRate: Number.isFinite(last.c) ? last.c : null, commUp: commUpNow,
            commission: rate !== null ? p * rate : null, shopName: i.shopName || '',
            atMin: h.length >= 3 && p <= prevMin + 0.005 && prevMax > prevMin + 0.005
          });
        }
      }
      const cChanged = last && obs.c !== undefined && Number.isFinite(last.c) && Math.abs(obs.c - last.c) > 1e-6;
      const changed = !last || last.p !== p || (last.o || null) !== (obs.o || null) || (last.d || null) !== (obs.d || null) || cChanged;
      if (changed || now - last.t >= HEARTBEAT) h.push(obs);
      hist[key] = h.filter(x => now - x.t <= KEEP_MS).slice(-KEEP_POINTS);

      const num = (v, d) => Number.isFinite(v) ? v : (d === undefined ? null : d);
      const kws = [...new Set([...(old.keywords || []), keyword || i.keyword].filter(Boolean))].slice(-12);
      cat[key] = {
        title: i.title || old.title || '', image: i.image || old.image || '', keywords: kws, price: p,
        oldPrice: o && !est ? o : null, claimedDiscount: dd ? dd + '%' : '', rating: i.rating ?? old.rating ?? null,
        firstSeen: old.firstSeen || iso, lastSeen: iso,
        // dados de afiliado (vêm da API oficial; o navegador não os conhece, então preserva os anteriores)
        commissionRate: rate, sellerRate: num(i.sellerRate, old.sellerRate), shopeeRate: num(i.shopeeRate, old.shopeeRate),
        sales: num(i.sales, old.sales), shopName: i.shopName || old.shopName || '', shopType: i.shopType || old.shopType || null,
        offerLink: i.offerLink || old.offerLink || '', itemId: i.itemId || old.itemId || null, shopId: i.shopId || old.shopId || null
      };
    }
    await set({ radarPetPriceHistory: hist, radarPetCatalog: cat, radarPetLastScanAt: iso });
    return { history: hist, catalog: cat, changes: ch, events };
  }

  // ---------- trava manual x automático ----------
  async function setBusy(by, text) { await set({ radarPetBusy: { by, t: Date.now(), text: text || '' } }); }
  async function clearBusy(by) { const b = (await get('radarPetBusy')).radarPetBusy; if (b && b.by === by) await browser.storage.local.remove('radarPetBusy'); }
  async function getBusy() { const b = (await get('radarPetBusy')).radarPetBusy; return b && Date.now() - b.t < 30 * 60e3 ? b : null; }

  // ---------- monitores (lista de keywords vigiadas) ----------
  async function getWatch() { return (await get('radarPetWatch')).radarPetWatch || []; }
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  function addWatch(keyword, opts) {
    return enqueue('watch', async () => {
      const kw = String(keyword || '').trim();
      if (!kw) throw new Error('Digite uma keyword.');
      opts = opts || {};
      const list = await getWatch(), key = kw.toLowerCase();
      let w = list.find(x => x.keyword.toLowerCase() === key), created = false;
      if (w) { w.enabled = true; if (opts.pages) w.pages = opts.pages; if (opts.everyHours) w.everyHours = opts.everyHours; if (opts.source) w.source = opts.source; }
      else {
        created = true;
        w = { id: newId(), keyword: kw, pages: opts.pages || 1, everyHours: opts.everyHours || 12, source: opts.source || 'auto', enabled: true, createdAt: Date.now(), lastRun: null, nextRun: null, lastOk: null, lastMessage: '', lastSummary: null };
        list.push(w);
      }
      await set({ radarPetWatch: list });
      return { watch: w, created };
    });
  }
  function updateWatch(id, patch) {
    return enqueue('watch', async () => {
      const list = await getWatch(), w = list.find(x => x.id === id);
      if (!w) return null;
      Object.assign(w, patch);
      await set({ radarPetWatch: list });
      return w;
    });
  }
  function removeWatch(id) {
    return enqueue('watch', async () => set({ radarPetWatch: (await getWatch()).filter(x => x.id !== id) }));
  }
  function logRun(entry) {
    return enqueue('log', async () => {
      const log = [entry, ...((await get('radarPetRunLog')).radarPetRunLog || [])].slice(0, 30);
      await set({ radarPetRunLog: log });
    });
  }
  // Atualiza campos do catálogo (ex.: comissão buscada em lote pela API) sem criar histórico.
  function patchCatalog(patches) {
    return enqueue('hist', async () => {
      const cat = (await get('radarPetCatalog')).radarPetCatalog || {};
      for (const k of Object.keys(patches)) if (cat[k]) Object.assign(cat[k], patches[k]);
      await set({ radarPetCatalog: cat });
    });
  }
  // ---------- backup e sincronização ----------
  async function exportDb() {
    const d = await get(['radarPetPriceHistory', 'radarPetCatalog']);
    return { version: 1, exportedAt: new Date().toISOString(), radarPetPriceHistory: d.radarPetPriceHistory || {}, radarPetCatalog: d.radarPetCatalog || {} };
  }
  // Junta um histórico externo (nuvem/backup) ao local: une as observações por horário, sem apagar nada.
  function mergeDb(remote) {
    return enqueue('hist', async () => {
      if (!remote || typeof remote !== 'object' || !remote.radarPetPriceHistory) throw new Error('Arquivo inválido: não contém radarPetPriceHistory.');
      const d = await get(['radarPetPriceHistory', 'radarPetCatalog']);
      const hist = d.radarPetPriceHistory || {}, cat = d.radarPetCatalog || {};
      const rcat = remote.radarPetCatalog || {};
      const idToKey = new Map();
      for (const k of Object.keys(hist)) { const id = RadarLib.itemKey(k); if (id) idToKey.set(id, k); }
      let added = 0, newProducts = 0;
      for (const [rk, robs] of Object.entries(remote.radarPetPriceHistory)) {
        if (!Array.isArray(robs)) continue;
        const id = RadarLib.itemKey(rk), key = (id && idToKey.get(id)) || rk;
        if (!hist[key]) newProducts++;
        if (id && !idToKey.has(id)) idToKey.set(id, key);
        const merged = (hist[key] || []).slice(), seen = new Set(merged.map(o => o.t));
        for (const o of robs) if (o && Number.isFinite(o.t) && Number.isFinite(o.p) && !seen.has(o.t)) { merged.push(o); seen.add(o.t); added++; }
        merged.sort((a, b) => a.t - b.t);
        hist[key] = merged.slice(-KEEP_POINTS);
        const rc = rcat[rk], lc = cat[key];
        if (rc) {
          // O registro mais recente vence campo a campo, mas campos vazios são completados pelo outro lado
          // (ex.: a comissão que só a nuvem conhece não se perde porque o registro local é mais novo).
          const remoteNewer = !lc || Date.parse(rc.lastSeen || 0) > Date.parse(lc.lastSeen || 0);
          const filled = (x) => Object.fromEntries(Object.entries(x || {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));
          const kws = [...new Set([...((lc && lc.keywords) || []), ...(rc.keywords || [])])].slice(-12);
          cat[key] = Object.assign({}, remoteNewer ? filled(lc) : filled(rc), remoteNewer ? filled(rc) : filled(lc), { keywords: kws });
        }
      }
      await set({ radarPetPriceHistory: hist, radarPetCatalog: cat });
      return { added, newProducts, products: Object.keys(remote.radarPetPriceHistory).length };
    });
  }
  async function getSettings() { return Object.assign({ foreground: true }, (await get('radarPetSettings')).radarPetSettings || {}); }

  root.RadarStore = { configure, exportDb, mergeDb, patchCatalog, record, setBusy, clearBusy, getBusy, getWatch, addWatch, updateWatch, removeWatch, logRun, getSettings };
})(typeof window !== 'undefined' ? window : globalThis);
