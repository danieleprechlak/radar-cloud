'use strict';
/* Radar Shopee — monitor de nuvem (GitHub Actions).
 * Para cada keyword de watch.json: busca na API oficial, grava preço/desconto/comissão no histórico (data/db.json),
 * e manda no Telegram as melhores oportunidades já com link curto de afiliado.
 * Reaproveita o mesmo código da extensão (lib/lib.js, lib/store.js, lib/api.js). */
const fs = require('fs'), path = require('path');
const DB_FILE = path.join(__dirname, 'data', 'db.json');
const TOP_N = Number(process.env.TOP_N) || 5;

let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { db = {}; }
const creds = { appId: process.env.SHOPEE_APP_ID || '', secret: process.env.SHOPEE_SECRET || '' };

// Adaptador: faz o "browser.storage.local" da extensão ler/gravar data/db.json.
// As credenciais vêm só de variáveis de ambiente e NUNCA são gravadas no arquivo.
globalThis.browser = { storage: { local: {
  get: async (k) => { const o = {}; for (const x of (Array.isArray(k) ? k : [k])) { if (x === 'radarPetAff') o[x] = creds; else if (x in db) o[x] = JSON.parse(JSON.stringify(db[x])); } return o; },
  set: async (o) => { for (const [k, v] of Object.entries(o)) if (k !== 'radarPetAff') db[k] = v; },
  remove: async (k) => { delete db[k]; }
} } };
require('./lib/lib.js'); require('./lib/store.js'); require('./lib/api.js');

const brl = (n) => 'R$ ' + Number(n).toFixed(2).replace('.', ',');
const yymmdd = () => { const d = new Date(); return String(d.getUTCFullYear()).slice(2) + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0'); };

function saveDb() {
  // Não guarda o link de afiliado completo no repositório (o link curto é gerado na hora, no alerta).
  for (const c of Object.values(db.radarPetCatalog || {})) delete c.offerLink;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
}

async function telegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) { console.log('[telegram] não configurado; mensagem não enviada.'); return false; }
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true })
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error('[telegram] falhou:', j.description || r.status);
  return !!j.ok;
}

// Pontuação simples e transparente para escolher o que vale avisar.
function gain(e) {
  const dropPct = e.prevPrice ? Math.max(0, (e.prevPrice - e.price) / e.prevPrice * 100) : 0;
  const discUp = (e.disc !== null && e.prevDisc !== null) ? Math.max(0, e.disc - e.prevDisc) : 0;
  return dropPct * 3 + discUp + (e.atMin ? 20 : 0) + (e.commUp ? 10 : 0) + Math.min(30, e.commission || 0);
}
function reasons(e) {
  const r = [];
  if (e.prevPrice && e.price < e.prevPrice - 0.005) r.push(`▼ ${((e.prevPrice - e.price) / e.prevPrice * 100).toFixed(0)}% no preço`);
  if (e.disc !== null && e.prevDisc !== null && e.disc > e.prevDisc) r.push(`desconto +${e.disc - e.prevDisc} p.p.`);
  if (e.atMin) r.push('menor preço registrado');
  if (e.commUp) r.push('comissão maior');
  return r.join(' · ');
}

async function runKeyword(w) {
  const total = { total: 0, newItems: 0, priceDown: 0, priceUp: 0, discUp: 0, discDown: 0, origUp: 0, origDown: 0, commUp: 0, commDown: 0 };
  const events = [];
  const pages = Math.max(1, Math.min(5, Number(w.pages) || 1));
  let count = 0;
  const got = await RadarAPI.searchPages({
    keyword: w.keyword, want: pages * 60, sortType: 1,
    onPage: async (items) => {
      const rec = await RadarStore.record(items, w.keyword);
      for (const k of Object.keys(total)) total[k] += rec.changes[k] || 0;
      events.push(...rec.events);
    }
  });
  count = got.length;
  if (!count) throw new Error('A API não retornou produtos para esta keyword.');
  const part = [];
  if (total.priceDown) part.push(`${total.priceDown} caíram de preço`);
  if (total.priceUp) part.push(`${total.priceUp} subiram`);
  if (total.discUp) part.push(`${total.discUp} com desconto maior`);
  if (total.commUp) part.push(`${total.commUp} com comissão maior`);
  if (total.newItems && total.total !== total.newItems) part.push(`${total.newItems} novos`);
  const summary = `${count} produtos · ${part.length ? part.join(' · ') : 'sem mudanças relevantes'}`;

  // Melhores oportunidades, já com link curto de afiliado (sub-IDs: telegram + keyword + data).
  const top = events.sort((a, b) => gain(b) - gain(a)).slice(0, TOP_N);
  const lines = [`📊 Radar Shopee — ${w.keyword}`, summary];
  if (top.length) lines.push('', '🔥 Melhores oportunidades:');
  let n = 0;
  for (const e of top) {
    n++;
    let link = '';
    try { const id = RadarLib.itemKey(e.url); const [s, i] = id.split('.'); link = await RadarAPI.shortLink(RadarAPI.canonUrl(s, i), ['telegram', w.keyword, yymmdd()]); }
    catch (err) { link = '(link indisponível: ' + String(err.message).slice(0, 60) + ')'; }
    const cat = (db.radarPetCatalog || {})[e.url] || {};
    lines.push(`${n}) ${(e.title || cat.title || '').slice(0, 70)}`,
      `   ${brl(e.price)} (antes ${brl(e.prevPrice)})${e.disc ? ` · desc. ${e.disc}%` : ''}${e.commission ? ` · comissão ≈ ${brl(e.commission)}` : ''}`,
      `   ${reasons(e)}`, `   🛒 ${link}`);
  }
  return { summary, text: lines.join('\n'), changes: total };
}

(async () => {
  const watch = JSON.parse(fs.readFileSync(path.join(__dirname, 'watch.json'), 'utf8'));
  if (!creds.appId || !creds.secret) {
    console.error('Faltam os segredos SHOPEE_APP_ID e SHOPEE_SECRET (Settings > Secrets and variables > Actions).');
    await telegram('⚠️ Radar Shopee (nuvem): faltam os segredos SHOPEE_APP_ID/SHOPEE_SECRET no GitHub.');
    process.exit(1);
  }
  let failed = 0;
  for (const w of watch) {
    if (!w.keyword || w.enabled === false) continue;
    try {
      const r = await runKeyword(w);
      console.log(`[${w.keyword}] ${r.summary}`);
      await telegram(r.text);
      const log = (db.radarPetRunLog || []); log.unshift({ t: Date.now(), keyword: w.keyword, ok: true, message: r.summary, source: 'nuvem' });
      db.radarPetRunLog = log.slice(0, 30);
    } catch (e) {
      failed++;
      console.error(`[${w.keyword}] ERRO: ${e.message}`);
      // Erro que não é de credencial/limite: roda o diagnóstico para descobrir o que a API não aceita.
      let diag = '';
      if (!['NO_CREDS', 'NETWORK', 10020, 10030, 10031, 10032, 10033, 10034, 10035].includes(e.code)) {
        try { diag = await RadarAPI.diagnose(w.keyword); } catch (x) { diag = '(diagnóstico falhou: ' + x.message + ')'; }
        console.error('--- DIAGNÓSTICO (envie estas linhas para quem está ajudando) ---\n' + diag);
      }
      await telegram(`⚠️ Radar Shopee (nuvem) — falha em "${w.keyword}":\n${String(e.message).slice(0, 300)}${diag ? '\n\nDiagnóstico:\n' + diag : ''}`);
    }
    if (RadarAPI.notes.length) { console.log('[aviso] a API precisou de contorno: ' + RadarAPI.notes.splice(0).join(' | ')); }
    saveDb();   // salva a cada keyword: nada se perde se uma falhar
  }
  saveDb();
  if (failed) process.exitCode = 1;
})();
