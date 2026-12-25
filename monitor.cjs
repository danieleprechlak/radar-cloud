'use strict';
/* Radar Shopee — monitor de nuvem (GitHub Actions).
 *
 * 1) Para cada keyword de watch.json: busca na API oficial e grava preço/desconto/comissão no histórico (data/db.json).
 * 2) Junta o que MUDOU em todas as keywords e escolhe os melhores alertas: queda de preço OU desconto maior (config.json).
 * 3) Envia ao Telegram UM PRODUTO POR MENSAGEM (foto + texto pronto para colar no WhatsApp, com link de afiliado).
 *
 * Reaproveita o mesmo código da extensão (lib/lib.js, lib/store.js, lib/api.js). */
const fs = require('fs'), path = require('path');
const ROOT = __dirname, DB_FILE = path.join(ROOT, 'data', 'db.json');

const DEFAULTS = {
  minDropPct: 1,                  // alerta se o preço caiu pelo menos isto (%) desde a coleta anterior (0 = qualquer queda)
  minDiscountIncreasePP: 10,      // ...ou se o desconto anunciado subiu pelo menos isto (pontos percentuais)
  alertOnDiscountIncrease: true,  // false = só alerta por queda de preço
  maxAlertsPerRun: 40,            // teto de mensagens por execução (os melhores primeiro); o excedente vai para a FILA
  queueMaxAgeHours: 6,            // alerta que ficou na fila por mais que isto é descartado (preço já pode ter mudado)
  cooldownHours: 168,             // não repete o mesmo produto por 7 dias...
  repeatMinDropPct: 3,            // ...a menos que ele fique pelo menos 3% mais barato que no último aviso (novo preço mínimo)
  concurrency: 3,                 // keywords consultadas ao mesmo tempo (a API demora ~segundos por chamada); cai para 1 se a Shopee limitar o ritmo
  minDiscountPct: 30,             // SÓ envia produtos cujo desconto anunciado pela Shopee (a etiqueta "-30%") seja pelo menos este (0 = sem filtro)
  deSource: 'anterior',           // texto "De:": 'anterior' = preço da coleta anterior; 'shopee' = preço original implícito no desconto da Shopee
  minRating: 4.0,                 // ignora produtos com nota menor (se a nota for conhecida)
  minSales: 10,                   // ignora produtos com menos vendas (se as vendas forem conhecidas)
  alertDelayMs: 3200,             // intervalo entre mensagens (o Telegram limita ~20/min em grupos)
  keywordDelayMs: 300,            // intervalo entre keywords (respeita o limite da API)
  rateLimitWaitMs: 60000,
  failAlertAfterRuns: 3,          // falha isolada é normal nesta API: só avisa se a MESMA keyword falhar em 3 execuções seguidas
  retryPauseMs: 20000,            // pausa antes da "segunda chance" das keywords que falharam
  maxRateLimitWaits: 3,           // se a API limitar a taxa mais que isto numa execução, para e continua na próxima
  maxRunMinutes: 35,              // orçamento de tempo: ao estourar, salva, envia alertas e retoma de onde parou na próxima execução
  maxApiPagesPerKeyword: 3,       // teto de chamadas por keyword (a API limita o tamanho da página)
  maxConsecutiveFailures: 8,      // 8 falhas seguidas = API instável: interrompe em vez de insistir
  sendSummary: false,             // true = manda um resumo ao fim de cada execução
  keepDays: 21, keepPoints: 30, heartbeatHours: 48   // retenção do histórico (mantém o arquivo pequeno)
};
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } };
const CFG = Object.assign({}, DEFAULTS, readJson(path.join(ROOT, 'config.json'), {}));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const elapsed = () => { const s = Math.round((Date.now() - T0) / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const log = (...a) => console.log(`[${elapsed()}]`, ...a);
const apiStats = () => { const s = RadarAPI.stats; return `chamadas ${s.calls} · latência média ${s.calls ? (s.ms / s.calls / 1000).toFixed(1) : '0'}s · limite de taxa ${s.e10030}x · erro interno ${s.e10000}x · tempo esgotado ${s.timeouts}x`; };

let db = readJson(DB_FILE, {});
const creds = { appId: process.env.SHOPEE_APP_ID || '', secret: process.env.SHOPEE_SECRET || '' };

// Adaptador: faz o "browser.storage.local" da extensão ler/gravar data/db.json.
// As credenciais vêm só de variáveis de ambiente e NUNCA são gravadas no arquivo.
globalThis.browser = { storage: { local: {
  get: async (k) => { const o = {}; for (const x of (Array.isArray(k) ? k : [k])) { if (x === 'radarPetAff') o[x] = creds; else if (x in db) o[x] = JSON.parse(JSON.stringify(db[x])); } return o; },
  set: async (o) => { for (const [k, v] of Object.entries(o)) if (k !== 'radarPetAff') db[k] = v; },
  remove: async (k) => { delete db[k]; }
} } };
require('./lib/lib.js'); require('./lib/store.js'); require('./lib/api.js');
RadarStore.configure({ heartbeatMs: CFG.heartbeatHours * 3600e3, keepMs: CFG.keepDays * 86400e3, keepPoints: CFG.keepPoints });

// ---------- utilidades ----------
const money = (n) => 'R$' + Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const yymmdd = () => { const d = new Date(); return String(d.getUTCFullYear()).slice(2) + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0'); };
const FATAL = ['NO_CREDS', 10020, 10031, 10032, 10033, 10034, 10035];

function loadWatch() {
  const raw = readJson(path.join(ROOT, 'watch.json'), []), out = [], seen = new Set();
  const push = (x, defPages) => {
    const o = typeof x === 'string' ? { keyword: x } : x;
    if (!o || !o.keyword || o.enabled === false || seen.has(o.keyword.toLowerCase())) return;
    seen.add(o.keyword.toLowerCase());
    out.push({ keyword: o.keyword, pages: Math.max(1, Math.min(5, Number(o.pages) || defPages)) });
  };
  if (Array.isArray(raw)) raw.forEach((x) => push(x, 1));
  else {
    const dp = Number(raw.pages) || 1;
    (raw.keywords || []).forEach((x) => push(x, dp));
    for (const g of Object.values(raw.groups || {})) (g || []).forEach((x) => push(x, dp));
  }
  return out;
}

function saveDb(final) {
  const cat = db.radarPetCatalog || {};
  for (const c of Object.values(cat)) delete c.offerLink;      // não guarda link de afiliado no repositório
  if (final) {                                                  // remove o que não aparece há muito tempo
    const hist = db.radarPetPriceHistory || {}, cutoff = Date.now() - CFG.keepDays * 864e5;
    for (const k of Object.keys(hist)) {
      const seen = (cat[k] && Date.parse(cat[k].lastSeen)) || ((hist[k][hist[k].length - 1] || {}).t || 0);
      if (seen < cutoff) { delete hist[k]; delete cat[k]; }
    }
    for (const [k, a] of Object.entries(db.radarPetAlerts || {})) if (Date.now() - a.t > 30 * 864e5) delete db.radarPetAlerts[k];
  }
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
}

// ---------- Telegram ----------
async function tg(method, body) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !process.env.TELEGRAM_CHAT_ID) return { ok: false, description: 'Telegram não configurado' };
  for (let attempt = 0; attempt < 3; attempt++) {
    let j;
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify(Object.assign({ chat_id: process.env.TELEGRAM_CHAT_ID }, body))
      });
      j = await r.json().catch(() => ({}));
    } catch (e) { return { ok: false, description: 'Telegram não respondeu (' + ((e && e.name) || e) + ')' }; }
    if (j.ok) return j;
    if (j.error_code === 429 && j.parameters && j.parameters.retry_after) { await sleep((j.parameters.retry_after + 1) * 1000); continue; }  // limite do Telegram: espera e repete
    return j;
  }
  return { ok: false, description: 'Telegram: limite de envio excedido' };
}
const sendText = (text) => tg('sendMessage', { text: text.slice(0, 4000), disable_web_page_preview: true });

async function notifyOnce(key, text, hours) {
  const n = db.radarPetNotices = db.radarPetNotices || {};
  if (n[key] && Date.now() - n[key] < hours * 3600e3) return;
  n[key] = Date.now(); await sendText(text);
}

// ---------- coleta por keyword ----------
async function runKeyword(w) {
  const total = { total: 0, newItems: 0 }, events = [];
  const items = await RadarAPI.searchPages({
    keyword: w.keyword, want: w.pages * 50, sortType: 1, maxPages: CFG.maxApiPagesPerKeyword,
    onPage: async (batch) => { const rec = await RadarStore.record(batch, w.keyword); events.push(...rec.events); total.total += rec.changes.total; total.newItems += rec.changes.newItems; }
  });
  // Keyword sem resultado na Shopee NÃO é erro (é comum em buscas muito específicas): apenas fica registrada como "sem resultados".
  return { count: items.length, events, newItems: total.newItems, empty: items.length === 0 };
}

// ---------- escolha dos alertas ----------
const dropPctOf = (e) => (e.prevPrice > 0 ? (e.prevPrice - e.price) / e.prevPrice * 100 : 0);
const discUpOf = (e) => (e.disc !== null && e.prevDisc !== null ? e.disc - e.prevDisc : 0);

// "De" do texto: o preço anterior observado (queda) ou, se só o desconto subiu, o original que a própria Shopee exibe (preço ÷ (1 − desconto)).
function alertKind(e) {
  if (e.price < e.prevPrice - 0.005 && dropPctOf(e) >= CFG.minDropPct) {   // só queda REAL de preço
    let from = e.prevPrice;
    if (CFG.deSource === 'shopee' && e.disc > 0) { const o = Math.round(e.price / (1 - e.disc / 100) * 100) / 100; if (o > e.price) from = o; }
    return { kind: 'queda', from };
  }
  if (CFG.alertOnDiscountIncrease && discUpOf(e) >= CFG.minDiscountIncreasePP && e.price <= e.prevPrice + 0.005 && e.disc > 0) {
    const from = Math.round(e.price / (1 - e.disc / 100) * 100) / 100;
    if (from > e.price) return { kind: 'desconto', from };
  }
  return null;
}
// Pontuação transparente: quanto mais cai/desconta e mais ganha por venda, mais cedo é enviado.
const gain = (e) => dropPctOf(e) * 3 + Math.max(0, discUpOf(e)) + (e.atMin ? 20 : 0) + Math.min(30, e.commission || 0);

function selectAlerts(events) {
  const cat = db.radarPetCatalog || {}, sent = db.radarPetAlerts || {}, now = Date.now(), maxAge = CFG.queueMaxAgeHours * 3600e3;
  const pool = new Map();
  const add = (a) => { const p = pool.get(a.url); if (!p || gain(a) > gain(p)) pool.set(a.url, a); };

  for (const e of events) {                                          // mudanças desta execução
    const k = alertKind(e); if (!k) continue;
    add(Object.assign({}, e, k, { image: e.image || (cat[e.url] || {}).image || '', t: now }));
  }
  let stale = 0;
  for (const q of (db.radarPetQueue || [])) {                        // pendentes de execuções anteriores
    const c = cat[q.url] || {};
    if (now - q.t > maxAge || (Number.isFinite(c.price) && c.price > q.price * 1.005)) { stale++; continue; }   // velho, ou o preço já subiu de novo
    add(Object.assign({}, q, { price: Number.isFinite(c.price) && c.price < q.price ? c.price : q.price }));
  }

  const ok = []; let lowDisc = 0;
  for (const a of pool.values()) {
    const c = cat[a.url] || {};
    // Desconto anunciado mínimo (desconto desconhecido também fica de fora, pois não dá para garantir que é >= mínimo).
    if (CFG.minDiscountPct > 0 && !(a.disc >= CFG.minDiscountPct)) { lowDisc++; continue; }
    if (Number.isFinite(c.rating) && c.rating < CFG.minRating) continue;
    if (Number.isFinite(c.sales) && c.sales < CFG.minSales) continue;
    const last = sent[a.url];
    // Já avisado há pouco? Só avisa de novo se agora estiver pelo menos repeatMinDropPct% MAIS BARATO que no último aviso
    // (evita repetir produtos cujo preço fica oscilando: 100 → 70 → 100 → 70...).
    if (last && now - last.t < CFG.cooldownHours * 3600e3 && a.price > last.price * (1 - CFG.repeatMinDropPct / 100)) continue;
    ok.push(a);
  }
  ok.sort((x, y) => gain(y) - gain(x));
  const send = ok.slice(0, CFG.maxAlertsPerRun), rest = ok.slice(CFG.maxAlertsPerRun);
  db.radarPetQueue = rest.slice(0, 500);                             // o que não coube espera a próxima execução
  return { send, queued: rest.length, stale, lowDisc };
}

// ---------- mensagem (formato do WhatsApp: *negrito* e ~riscado~) ----------
function alertText(a, link) {
  const title = String(a.title || '').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return [
    '🚨 *CORRE! ESSE PREÇO NÃO VAI DURAR!*',
    '',
    `➡️ ${title}`,
    '',
    `De: ~${money(a.from)}~`,
    `📉 Por: *${money(a.price)}*`,
    '',
    `🛒 GARANTA JÁ: ${link}`
  ].join('\n');
}

async function sendAlerts(alerts) {
  let sent = 0;
  db.radarPetAlerts = db.radarPetAlerts || {};
  for (const a of alerts) {
    let link;
    try {
      const [shop, item] = RadarLib.itemKey(a.url).split('.');
      link = await RadarAPI.shortLink(RadarAPI.canonUrl(shop, item), ['whatsapp', a.keyword, yymmdd()]);   // sub-ID "whatsapp": você vai colar lá
    } catch (e) { console.error(`[alerta] sem link para "${a.title.slice(0, 40)}": ${e.message}`); continue; }

    const text = alertText(a, link);
    let r = a.image ? await tg('sendPhoto', { photo: a.image, caption: text }) : { ok: false };
    if (!r.ok) r = await sendText(text);                          // sem foto (ou foto recusada): manda só o texto
    if (r.ok) {
      sent++; db.radarPetAlerts[a.url] = { t: Date.now(), price: a.price, keyword: a.keyword }; saveDb(false);
      console.log(`[alerta] enviado (${a.kind}): ${a.title.slice(0, 50)} ${money(a.from)} → ${money(a.price)}`);
    } else console.error(`[alerta] Telegram recusou: ${r.description || '?'}`);
    await sleep(CFG.alertDelayMs);
  }
  return sent;
}

// ---------- execução ----------
(async () => {
  if (!creds.appId || !creds.secret) {
    console.error('Faltam os segredos SHOPEE_APP_ID e SHOPEE_SECRET (Settings > Secrets and variables > Actions).');
    await sendText('⚠️ Radar Shopee (nuvem): faltam os segredos SHOPEE_APP_ID/SHOPEE_SECRET no GitHub.');
    process.exit(1);
  }
  const all = loadWatch();
  // Rodízio: se a execução anterior parou no meio (tempo/limite da API), esta recomeça de onde parou.
  const start = all.length ? (Number(db.radarPetCursor) || 0) % all.length : 0;
  const watch = all.slice(start).concat(all.slice(0, start));
  log(`Radar: ${all.length} keywords${start ? ` (retomando da nº ${start + 1})` : ''} | alerta: desconto ≥ ${CFG.minDiscountPct}% e queda ${CFG.minDropPct > 0 ? '≥ ' + CFG.minDropPct + '%' : 'de qualquer valor'}${CFG.alertOnDiscountIncrease ? ` ou desconto +${CFG.minDiscountIncreasePP} p.p.` : ''} | máx. ${CFG.maxAlertsPerRun}/execução | orçamento ${CFG.maxRunMinutes} min`);
  const events = new Map(), failures = [], empties = [], okKeywords = new Set();
  let analyzed = 0, newItems = 0, aborted = false, done = 0, consecutive = 0, rateHits = 0, delay = CFG.keywordDelayMs, stopReason = '';

  // Vários trabalhadores consultam keywords ao mesmo tempo (o gargalo é a espera pela API, não o processamento).
  let next = 0, completed = 0, concNow = Math.max(1, CFG.concurrency), pauseUntil = 0;
  const pending = new Set();                                    // keywords despachadas e ainda NÃO concluídas (para retomar sem pular nenhuma)
  const gate = async () => { while (Date.now() < pauseUntil) await sleep(Math.min(1000, pauseUntil - Date.now())); };
  const halted = () => !!stopReason || aborted;

  async function worker(id) {
    for (;;) {
      if (halted()) return;
      if (Date.now() - T0 > CFG.maxRunMinutes * 60e3) { stopReason = stopReason || 'tempo'; return; }
      if (id >= concNow) return;                                // a API limitou o ritmo: trabalhadores extras se aposentam
      const i = next++; if (i >= watch.length) return;
      const w = watch[i]; pending.add(i);
      try {
        let r;
        for (;;) {
          await gate();
          try { r = await runKeyword(w); break; }
          catch (e) {
            if (e.code !== 10030) throw e;
            if (++rateHits > CFG.maxRateLimitWaits) { e.stopRun = true; throw e; }
            concNow = 1; delay = Math.min(5000, Math.max(delay * 2, 1000));
            pauseUntil = Math.max(pauseUntil, Date.now() + CFG.rateLimitWaitMs);
            log(`[limite da API] pausa de ${CFG.rateLimitWaitMs / 1000}s (${rateHits}/${CFG.maxRateLimitWaits}); passando a 1 keyword por vez e reduzindo o ritmo…`);
          }
        }
        consecutive = 0; analyzed += r.count; newItems += r.newItems; okKeywords.add(w.keyword);
        if (r.empty) { empties.push(w.keyword); log(`[${w.keyword}] sem resultados na Shopee`); }
        for (const e of r.events) { const p = events.get(e.url); if (!p || gain(e) > gain(p)) events.set(e.url, Object.assign({ keyword: w.keyword }, e)); }
      } catch (e) {
        if (e.stopRun) { stopReason = stopReason || 'limite'; return; }          // esta keyword continua "pendente": será refeita na próxima execução
        consecutive++;
        failures.push({ keyword: w.keyword, code: e.code, message: String(e.message) });
        log(`[${w.keyword}] ERRO: ${e.message}`);
        if (FATAL.includes(e.code)) { aborted = true; pending.delete(i); return; }   // credencial/conta: não adianta insistir nas outras
        if (consecutive >= CFG.maxConsecutiveFailures) { stopReason = stopReason || 'instavel'; pending.delete(i); return; }   // API instável: para em vez de gastar o tempo todo
      }
      pending.delete(i); completed++;
      if (completed % 25 === 0) { log(`[progresso] ${completed}/${watch.length} keywords · ${apiStats()}`); saveDb(false); }
      await sleep(delay);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, CFG.concurrency) }, (_, k) => worker(k)));
  done = completed;
  // Segunda chance: o erro "10000 System Error" é instabilidade da Shopee e costuma passar. Se ainda há tempo, repete UMA vez as que falharam.
  if (failures.length && !aborted && !stopReason && Date.now() - T0 < (CFG.maxRunMinutes - 3) * 60e3) {
    log(`[segunda chance] repetindo ${failures.length} keyword(s) que falharam, depois de ${CFG.retryPauseMs / 1000}s de pausa…`);
    await sleep(CFG.retryPauseMs);
    const again = failures.splice(0);
    for (const f of again) {
      const w = watch.find((x) => x.keyword === f.keyword);
      if (!w || Date.now() - T0 > CFG.maxRunMinutes * 60e3) { failures.push(f); continue; }
      try {
        const r = await runKeyword(w);
        analyzed += r.count; newItems += r.newItems; okKeywords.add(w.keyword);
        if (r.empty) { empties.push(w.keyword); }
        for (const e of r.events) { const p = events.get(e.url); if (!p || gain(e) > gain(p)) events.set(e.url, Object.assign({ keyword: w.keyword }, e)); }
        log(`[${w.keyword}] recuperada na segunda chance`);
      } catch (e) {
        failures.push({ keyword: w.keyword, code: e.code, message: String(e.message) });
        log(`[${w.keyword}] continua falhando: ${e.message}`);
        if (FATAL.includes(e.code)) { aborted = true; break; }
      }
      await sleep(delay);
    }
  }

  // Se parou antes do fim, a próxima execução continua daqui; se terminou, volta ao início.
  const resumeAt = pending.size ? Math.min(...pending) : Math.min(next, watch.length);   // primeira keyword não concluída
  db.radarPetCursor = (stopReason || aborted) ? (start + resumeAt) % all.length : 0;
  saveDb(false);
  log(`Coleta ${stopReason || aborted ? 'INTERROMPIDA (' + (aborted ? 'credencial' : stopReason) + ')' : 'concluída'}: ${done}/${watch.length} keywords · ${apiStats()}`);
  if (RadarAPI.notes.length) log('[aviso] a API precisou de contorno: ' + RadarAPI.notes.splice(0).join(' | '));
  if (stopReason === 'tempo' || stopReason === 'limite') {
    const why = stopReason === 'tempo' ? `a varredura passou de ${CFG.maxRunMinutes} min` : 'a API da Shopee limitou a taxa de chamadas';
    const cycles = Math.max(1, Math.ceil(watch.length / Math.max(1, done)));
    const cobertura = done > 0
      ? `Esta execução cobriu ${done} de ${watch.length} keywords; a próxima continua de onde parou. Cada keyword é revisada a cada ~${cycles} execuções. Para cobrir tudo em cada execução: reduza as keywords em watch.json ou aumente o intervalo.`
      : `Nenhuma keyword pôde ser concluída nesta execução; a próxima tenta de novo do mesmo ponto. Se isso se repetir, reduza "concurrency" no config.json ou aumente o intervalo entre execuções.`;
    await notifyOnce('partial', `⏱️ Radar Shopee (nuvem): ${why}. ${cobertura}`, 24);
  }

  // Se a maioria das keywords volta vazia, algo está errado (ex.: API devolvendo vazio): isso SIM é falha.
  const massEmpty = done >= 10 && empties.length > done * 0.5;
  if (massEmpty) failures.push({ keyword: empties[0], code: 'EMPTY', message: `A API devolveu zero produtos para ${empties.length} de ${done} keywords.` });

  // Alertas: produto por produto.
  let sent = 0;
  const sel = aborted ? { send: [], queued: 0, stale: 0, lowDisc: 0 } : selectAlerts([...events.values()]);
  const alerts = sel.send;
  log(`Analisados ${analyzed} produtos em ${done - failures.length - empties.length} keywords${empties.length ? ` (${empties.length} sem resultados)` : ''}; ${events.size} mudaram; ${alerts.length} alertas a enviar${sel.queued ? `, ${sel.queued} na fila para a próxima execução` : ''}${sel.stale ? `, ${sel.stale} descartados da fila (preço já mudou/expirou)` : ''}${sel.lowDisc ? `, ${sel.lowDisc} ignorados por desconto anunciado abaixo de ${CFG.minDiscountPct}%` : ''}.`);
  if (alerts.length) sent = await sendAlerts(alerts);

  // Falhas. A Shopee derruba parte das chamadas ao acaso, então uma keyword falhando de vez em quando é NORMAL e não merece aviso.
  // Avisa (UMA mensagem) só se: (a) muitas keywords falharam de uma vez / a API ficou instável / credencial, ou
  // (b) a mesma keyword falhou em várias execuções seguidas (problema crônico).
  const streak = db.radarPetFailStreak = db.radarPetFailStreak || {};
  for (const k of okKeywords) delete streak[k];
  for (const f of failures) streak[f.keyword] = (streak[f.keyword] || 0) + 1;
  if (failures.length) {
    const chronic = failures.filter((f) => streak[f.keyword] >= CFG.failAlertAfterRuns);
    const broad = aborted || massEmpty || stopReason === 'instavel' || failures.length > Math.max(5, done * 0.05);
    const first = broad ? failures[0] : (chronic[0] || failures[0]);
    if (broad || chronic.length) {
      let diag = '';
      if (broad && !FATAL.includes(first.code) && first.code !== 'NETWORK') { try { diag = await RadarAPI.diagnose(first.keyword); } catch (e) {} }
      if (diag) console.error('--- DIAGNÓSTICO ---\n' + diag);
      const lista = (broad ? failures : chronic).slice(0, 8).map((f) => `• ${f.keyword}${streak[f.keyword] > 1 ? ` (${streak[f.keyword]} execuções seguidas)` : ''}`).join('\n');
      await notifyOnce(broad ? 'fail-broad' : 'fail-chronic', `⚠️ Radar Shopee (nuvem): ${broad ? `${failures.length} de ${Math.max(done, failures.length)} keyword(s) com falha${stopReason === 'instavel' ? ' — INTERROMPIDO: a API está instável' : ''}` : `keyword(s) falhando em ${CFG.failAlertAfterRuns}+ execuções seguidas`}.\n${lista}\nÚltimo erro: ${first.message.slice(0, 220)}${diag ? '\n\nDiagnóstico:\n' + diag : ''}`, broad ? 1 : 12);
    } else {
      log(`[falhas isoladas] ${failures.length} keyword(s) falharam (${failures.map((f) => f.keyword).join(', ')}): normal nesta API; sem aviso no Telegram. Aviso só após ${CFG.failAlertAfterRuns} execuções seguidas.`);
    }
  }
  if (CFG.sendSummary && !failures.length) await sendText(`✅ Radar Shopee: ${analyzed} produtos em ${watch.length} keywords · ${sent} alerta(s) enviado(s).`);

  const runLog = db.radarPetRunLog || [];
  runLog.unshift({ t: Date.now(), keyword: '(todas)', ok: !aborted && !massEmpty && stopReason !== 'instavel' && failures.length <= Math.max(3, done * 0.2), source: 'nuvem', message: `${done}/${watch.length} keywords${stopReason ? ' (parou: ' + stopReason + ')' : ''} · ${analyzed} produtos · ${sent} alerta(s) · ${empties.length} sem resultados · ${failures.length} falha(s)` });
  db.radarPetRunLog = runLog.slice(0, 30);
  saveDb(true);
  log(`Concluído em ${elapsed()}: ${sent} alerta(s) enviado(s), ${empties.length} keyword(s) sem resultados, ${failures.length} falha(s).`);
  if (aborted || massEmpty || stopReason === 'instavel' || failures.length > Math.max(3, done * 0.2)) process.exitCode = 1;   // poucas falhas isoladas não derrubam a execução
})();
