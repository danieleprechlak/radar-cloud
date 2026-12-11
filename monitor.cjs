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
  minDropPct: 10,                 // alerta se o preço caiu pelo menos isto (%) desde a coleta anterior
  minDiscountIncreasePP: 10,      // ...ou se o desconto anunciado subiu pelo menos isto (pontos percentuais)
  alertOnDiscountIncrease: true,  // false = só alerta por queda de preço
  maxAlertsPerRun: 15,            // teto de mensagens por execução (os melhores primeiro)
  cooldownHours: 48,              // não repete o mesmo produto neste prazo, a menos que caia mais 5%
  minRating: 4.0,                 // ignora produtos com nota menor (se a nota for conhecida)
  minSales: 10,                   // ignora produtos com menos vendas (se as vendas forem conhecidas)
  alertDelayMs: 3200,             // intervalo entre mensagens (o Telegram limita ~20/min em grupos)
  keywordDelayMs: 600,            // intervalo entre keywords (respeita o limite da API)
  rateLimitWaitMs: 60000,
  sendSummary: false,             // true = manda um resumo ao fim de cada execução
  keepDays: 21, keepPoints: 30, heartbeatHours: 48   // retenção do histórico (mantém o arquivo pequeno)
};
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } };
const CFG = Object.assign({}, DEFAULTS, readJson(path.join(ROOT, 'config.json'), {}));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ chat_id: process.env.TELEGRAM_CHAT_ID }, body))
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) return j;
    if (j.error_code === 429 && j.parameters && j.parameters.retry_after) { await sleep((j.parameters.retry_after + 1) * 1000); continue; }  // limite do Telegram: espera e repete
    return j;
  }
  return { ok: false, description: 'Telegram: limite de envio excedido' };
}
const sendText = (text) => tg('sendMessage', { text: text.slice(0, 4000), disable_web_page_preview: true });

// ---------- coleta por keyword ----------
async function runKeyword(w) {
  const total = { total: 0, newItems: 0 }, events = [];
  const items = await RadarAPI.searchPages({
    keyword: w.keyword, want: w.pages * 60, sortType: 1,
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
  if (dropPctOf(e) >= CFG.minDropPct) return { kind: 'queda', from: e.prevPrice };
  if (CFG.alertOnDiscountIncrease && discUpOf(e) >= CFG.minDiscountIncreasePP && e.price <= e.prevPrice + 0.005 && e.disc > 0) {
    const from = Math.round(e.price / (1 - e.disc / 100) * 100) / 100;
    if (from > e.price) return { kind: 'desconto', from };
  }
  return null;
}
// Pontuação transparente: quanto mais cai/desconta e mais ganha por venda, mais cedo é enviado.
const gain = (e) => dropPctOf(e) * 3 + Math.max(0, discUpOf(e)) + (e.atMin ? 20 : 0) + Math.min(30, e.commission || 0);

function selectAlerts(events) {
  const cat = db.radarPetCatalog || {}, sent = db.radarPetAlerts || {}, now = Date.now(), out = [];
  for (const e of events) {
    const k = alertKind(e); if (!k) continue;
    const c = cat[e.url] || {};
    if (Number.isFinite(c.rating) && c.rating < CFG.minRating) continue;
    if (Number.isFinite(c.sales) && c.sales < CFG.minSales) continue;
    const last = sent[e.url];
    if (last && now - last.t < CFG.cooldownHours * 3600e3 && e.price > last.price * 0.95) continue;   // já avisado há pouco
    out.push(Object.assign({}, e, k, { image: e.image || c.image || '' }));
  }
  return out.sort((a, b) => gain(b) - gain(a)).slice(0, CFG.maxAlertsPerRun);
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
      sent++; db.radarPetAlerts[a.url] = { t: Date.now(), price: a.price, keyword: a.keyword };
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
  const watch = loadWatch();
  console.log(`Radar: ${watch.length} keywords | alerta: queda ≥ ${CFG.minDropPct}%${CFG.alertOnDiscountIncrease ? ` ou desconto +${CFG.minDiscountIncreasePP} p.p.` : ''} | máx. ${CFG.maxAlertsPerRun}/execução`);
  const events = new Map(), failures = [], empties = [];
  let analyzed = 0, newItems = 0, aborted = false;

  for (let i = 0; i < watch.length; i++) {
    const w = watch[i];
    try {
      let r, waited = false;
      for (;;) {
        try { r = await runKeyword(w); break; }
        catch (e) { if (e.code === 10030 && !waited) { waited = true; console.log(`[limite da API] aguardando ${CFG.rateLimitWaitMs / 1000}s…`); await sleep(CFG.rateLimitWaitMs); continue; } throw e; }
      }
      analyzed += r.count; newItems += r.newItems;
      if (r.empty) { empties.push(w.keyword); console.log(`[${w.keyword}] sem resultados na Shopee`); }
      for (const e of r.events) { const p = events.get(e.url); if (!p || gain(e) > gain(p)) events.set(e.url, Object.assign({ keyword: w.keyword }, e)); }
    } catch (e) {
      failures.push({ keyword: w.keyword, code: e.code, message: String(e.message) });
      console.error(`[${w.keyword}] ERRO: ${e.message}`);
      if (FATAL.includes(e.code)) { aborted = true; break; }      // credencial/conta: não adianta insistir nas outras
    }
    if ((i + 1) % 20 === 0) saveDb(false);
    await sleep(CFG.keywordDelayMs);
  }
  saveDb(false);
  if (RadarAPI.notes.length) console.log('[aviso] a API precisou de contorno: ' + RadarAPI.notes.splice(0).join(' | '));

  // Se a maioria das keywords volta vazia, algo está errado (ex.: API devolvendo vazio): isso SIM é falha.
  const massEmpty = empties.length > watch.length * 0.5;
  if (massEmpty) failures.push({ keyword: empties[0], code: 'EMPTY', message: `A API devolveu zero produtos para ${empties.length} de ${watch.length} keywords.` });

  // Alertas: produto por produto.
  let sent = 0;
  const alerts = aborted ? [] : selectAlerts([...events.values()]);
  console.log(`Analisados ${analyzed} produtos em ${watch.length - failures.length - empties.length} keywords${empties.length ? ` (${empties.length} sem resultados)` : ''}; ${events.size} mudaram; ${alerts.length} viram alerta.`);
  if (alerts.length) sent = await sendAlerts(alerts);

  // Falhas: UMA mensagem só (não uma por keyword).
  if (failures.length) {
    let diag = '';
    const first = failures[0];
    if (!FATAL.includes(first.code) && first.code !== 'NETWORK') { try { diag = await RadarAPI.diagnose(first.keyword); } catch (e) {} }
    if (diag) console.error('--- DIAGNÓSTICO ---\n' + diag);
    await sendText(`⚠️ Radar Shopee (nuvem): ${failures.length} de ${watch.length} keyword(s) com falha.\nPrimeira: "${first.keyword}" — ${first.message.slice(0, 250)}${diag ? '\n\nDiagnóstico:\n' + diag : ''}`);
  }
  if (CFG.sendSummary && !failures.length) await sendText(`✅ Radar Shopee: ${analyzed} produtos em ${watch.length} keywords · ${sent} alerta(s) enviado(s).`);

  const log = db.radarPetRunLog || [];
  log.unshift({ t: Date.now(), keyword: '(todas)', ok: !aborted && !massEmpty && failures.length < Math.max(1, watch.length * 0.2), source: 'nuvem', message: `${watch.length} keywords · ${analyzed} produtos · ${sent} alerta(s) · ${empties.length} sem resultados · ${failures.length} falha(s)` });
  db.radarPetRunLog = log.slice(0, 30);
  saveDb(true);
  console.log(`Concluído: ${sent} alerta(s) enviado(s), ${empties.length} keyword(s) sem resultados, ${failures.length} falha(s).`);
  if (aborted || massEmpty || failures.length > watch.length * 0.2) process.exitCode = 1;   // poucas falhas isoladas não derrubam a execução
})();
