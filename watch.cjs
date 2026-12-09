// 他店の見張り(GitHub Actions で 毎時:00から5分おきに確認 / 本物のブラウザで開く)
// 購入はしない。通知先は環境変数 DISCORD_WEBHOOK(GitHubのSecretsに入れる)
const fs = require('fs');
const { chromium } = require('playwright');

const CONFIG = JSON.parse(fs.readFileSync(process.env.CONFIG || 'config.json', 'utf8'));
const STATE_FILE = process.env.STATE_FILE || 'state.json';
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
const jst = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
const sent = [];

async function notify(text) {
  console.log('[通知]', text.replace(/\n/g, ' / '));
  sent.push(text);
  const hook = process.env.DISCORD_WEBHOOK;
  if (!hook) return;
  try {
    await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1900) }) });
  } catch (e) { console.log('Discord送信に失敗', String(e)); }
}

const count = (low, ws) => [...new Set(ws.map((w) => w.toLowerCase()))].reduce((a, w) => a + low.split(w).length - 1, 0);

async function load(ctx, url) {
  const page = await ctx.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const text = await page.evaluate(() => document.body ? document.body.innerText : '');
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: (a.innerText || a.getAttribute('title') || '').replace(/\s+/g, ' ').trim() })));
    return { status: resp ? resp.status() : 0, text, links, title: await page.title() };
  } finally { await page.close(); }
}

function errorStep(id, name, url, detail) {
  const s = state[id] || {};
  const errors = (s.errors || 0) + 1;
  state[id] = { ...s, errors };
  console.log(`× ${name}: 読めません(${detail}) 連続${errors}回`);
  return errors === CONFIG.alertErrorsAfter ? notify(`⚠️ ${name} を ${errors} 回続けて確認できません(${detail})。\n${url}`) : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIZE_RE = /^(FREE|ONE|X{0,3}[SML]|\d{2}(\.\d)?)(\b|\(|$)/i;
// 色ごとの在庫を読む(色名 → サイズ → 在庫表示 の並び)。{ 色名: 'sold' | 'stock' }
function readColors(text) {
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (let k = 0; k < lines.length - 2; k++) {
    const name = lines[k];
    if (!SIZE_RE.test(lines[k + 1]) || SIZE_RE.test(name) || name in out || name.length > 40) continue;
    const st = lines.slice(k + 1, k + 4).join(' ').toLowerCase();
    if (count(st, CONFIG.soldWords)) out[name] = 'sold';
    else if (count(st, CONFIG.cartWords) || /在庫|残り|カート|cart/i.test(st)) out[name] = 'stock';
  }
  return out;
}

async function checkColors(p, r) {
  const now = readColors(r.text);
  const names = Object.keys(now);
  console.log(`${p.name}: status=${r.status} 色数=${names.length} ` + names.map((n) => `${n}=${now[n] === 'sold' ? '在庫なし' : '在庫あり?'}`).join(' / '));
  if (r.status >= 400 || !names.length) return errorStep(p.id, p.name, p.url, `status=${r.status} 色が読めません`);
  const prev = state[p.id] && state[p.id].colors;
  state[p.id] = { errors: 0, colors: now };
  if (!prev) {
    const ok = names.filter((n) => now[n] === 'stock');
    return notify(`👀 見張り開始: ${p.name}(全${names.length}色 / 在庫あり ${ok.length}色${ok.length ? ': ' + ok.join('、') : ''})。どの色でも在庫が戻ったら通知します\n${p.url}`);
  }
  for (const n of names) {
    if (now[n] === 'stock' && prev[n] !== 'stock') await notify(`🟢 在庫が戻った可能性: ${p.name}\n色: ${n}${prev[n] ? '' : '(新色)'}\n今すぐ確認 → ${p.url}\n確認時刻(日本時間): ${jst()}`);
    else if (CONFIG.notifySoldAgain && now[n] === 'sold' && prev[n] === 'stock') await notify(`🔴 売り切れました: ${p.name}\n色: ${n}\n確認時刻(日本時間): ${jst()}`);
  }
}

// ---- 楽天ブックスなど: 検索結果に並ぶ商品を JAN ごとに見る ----
const SOLD_RE = /ご注文できない|売り切れ|品切れ|販売終了|在庫なし|在庫切れ/;
async function checkJanList(ctx, l) {
  const r = await load(ctx, l.url);
  const lines = r.text.split('\n').map((s) => s.trim()).filter(Boolean);
  const idx = []; lines.forEach((s, i) => { const m = s.match(/JAN[：:]\s*(\d{13})/); if (m) idx.push([i, m[1]]); });
  const now = {}, title = {};
  idx.forEach(([i, jan], k) => {
    const stop = k + 1 < idx.length ? idx[k + 1][0] - 2 : i + 8;
    const st = lines.slice(i, Math.max(i + 1, stop)).join(' ');
    now[jan] = SOLD_RE.test(st) ? 'sold' : 'stock';
    title[jan] = (lines[i - 2] || jan).replace(/^(CD|DVD|LP)\s*/, '').slice(0, 60);
  });
  const jans = Object.keys(now);
  console.log(`${l.name}: status=${r.status} 商品数=${jans.length} ` + jans.map((j) => `${title[j]}=${now[j] === 'sold' ? '注文不可' : '注文できる?'}`).join(' / '));
  if (r.status >= 400 || !jans.length) return errorStep(l.id, l.name, l.url, `status=${r.status} 商品が読めません`);
  const prev = state[l.id] && state[l.id].items;
  state[l.id] = { errors: 0, items: { ...(prev || {}), ...now } };
  if (!prev) {
    const ok = jans.filter((j) => now[j] === 'stock');
    return notify(`👀 見張り開始: ${l.name}(${jans.length}商品 / 注文できる ${ok.length}${ok.length ? ': ' + ok.map((j) => title[j]).join('、') : ''})\n${l.url}`);
  }
  for (const j of jans) {
    if (now[j] === 'stock' && prev[j] !== 'stock') await notify(`🟢 注文できるようになった可能性: ${l.name}\n${title[j]}\n今すぐ確認 → ${l.url}\n確認時刻(日本時間): ${jst()}`);
    else if (CONFIG.notifySoldAgain && now[j] === 'sold' && prev[j] === 'stock') await notify(`🔴 注文不可に戻りました: ${l.name}\n${title[j]}\n確認時刻(日本時間): ${jst()}`);
  }
}

// ---- HMV: オンラインの注文可否 と 店頭(取り置き)在庫 ----
async function checkHmv(ctx, h) {
  const id = `hmv-${h.product}`;
  const url = `https://www.hmv.co.jp/product/detail/${h.product}`;
  const stockUrl = `https://www.hmv.co.jp/productitemstock/stock/${h.product}`;
  const r = await load(ctx, url);
  const online = /注文不可|ご注文いただけません|販売終了/.test(r.text) ? 'sold' : /カートに入れる|予約する|カートへ/.test(r.text) ? 'stock' : 'unknown';
  const page = await ctx.newPage();
  let stores = null;
  try {
    const resp = await page.goto(stockUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(1500);
    if (resp && resp.status() < 400) stores = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('tr')].filter((tr) => /HMV/.test(tr.innerText) && tr.querySelector('img'));
      if (!rows.length) return null;
      return rows.filter((tr) => !/×/.test([...tr.querySelectorAll('img')].map((i) => i.alt).join('')) || /取り置きする|取り寄せする/.test(tr.innerText))
        .map((tr) => tr.innerText.replace(/取り置きする|取り寄せする/g, '').replace(/\s+/g, ' ').trim().slice(0, 40));
    });
  } catch (e) { stores = null; } finally { await page.close(); }
  console.log(`HMV ${h.name}: status=${r.status} オンライン=${online} 店頭在庫=${stores ? stores.length + '店' + (stores.length ? '(' + stores.slice(0, 5).join('、') + ')' : '') : '読めず'}`);
  if (r.status >= 400 || online === 'unknown' || stores === null) return errorStep(id, `HMV ${h.name}`, url, `status=${r.status} online=${online} stores=${stores === null ? '読めず' : 'ok'}`);
  const prev = state[id];
  state[id] = { errors: 0, online, stores };
  if (!prev || !prev.online) return `${h.name}: オンライン${online === 'sold' ? '注文不可' : '注文できる'} / 店頭 ${stores.length}店`;
  if (online === 'stock' && prev.online !== 'stock') await notify(`🟢 HMVオンラインで注文できる可能性: ${h.name}\n今すぐ確認 → ${url}\n確認時刻(日本時間): ${jst()}`);
  else if (CONFIG.notifySoldAgain && online === 'sold' && prev.online === 'stock') await notify(`🔴 HMVオンラインが注文不可に戻りました: ${h.name}\n確認時刻(日本時間): ${jst()}`);
  const fresh = stores.filter((s) => !(prev.stores || []).includes(s));
  if (fresh.length) await notify(`🏬 HMV店頭に在庫(取り置き可)が出ました: ${h.name}\n店舗: ${fresh.slice(0, 15).join('、')}${fresh.length > 15 ? ` ほか${fresh.length - 15}店` : ''}\n取り置き → ${stockUrl}\n確認時刻(日本時間): ${jst()}`);
  return null;
}

async function round(ctx) {
  for (const p of CONFIG.pages) {
    try {
      const r = await load(ctx, p.url);
      if (p.colors) { await checkColors(p, r); continue; }
      let low = r.text.toLowerCase();
      if (p.focus) {
        // 色ごとの行だけを見る(例: 「ウルティマ/アクアカルチャー」→「FREE(ONE)」→「在庫なし」)
        const lines = r.text.split('\n').map((s) => s.trim()).filter(Boolean);
        const i = lines.findIndex((s, k) => s === p.focus && /^(FREE|ONE|X{0,3}[SML]|\d{2}(\.\d)?)(\b|\(|$)/i.test(lines[k + 1] || ''));
        if (i < 0) { await errorStep(p.id, p.name, p.url, `「${p.focus}」の行が見つかりません`); continue; }
        low = lines.slice(i, i + 4).join('\n').toLowerCase();
        if (!count(low, CONFIG.soldWords) && !count(low, CONFIG.cartWords)) low += '\nカートに入れる'; // 売り切れ表示が消えたら在庫ありとみなす
      }
      const sold = count(low, CONFIG.soldWords), cart = count(low, CONFIG.cartWords);
      console.log(`${p.name}: status=${r.status} 文字数=${r.text.length} 売り切れ表示=${sold} カート表示=${cart} title=${r.title}`);
      if (r.status >= 400 || (!sold && !cart)) { await errorStep(p.id, p.name, p.url, `status=${r.status} 文字数=${r.text.length}`); continue; }
      const prev = state[p.id] && state[p.id].counts;
      state[p.id] = { errors: 0, counts: { sold, cart } };
      if (!prev) { await notify(`👀 見張り開始: ${p.name}(売り切れ表示 ${sold} / カート表示 ${cart}。増減があれば通知します)\n${p.url}`); continue; }
      if (cart > prev.cart || sold < prev.sold) await notify(`🟢 在庫が戻った可能性: ${p.name}\n売り切れ表示 ${prev.sold}→${sold} / カート表示 ${prev.cart}→${cart}\n今すぐ確認 → ${p.url}\n確認時刻(日本時間): ${jst()}`);
      else if (CONFIG.notifySoldAgain && (sold > prev.sold || cart < prev.cart)) await notify(`🔴 売り切れが増えました: ${p.name}\n売り切れ表示 ${prev.sold}→${sold} / カート表示 ${prev.cart}→${cart}\n確認時刻(日本時間): ${jst()}`);
    } catch (e) { await errorStep(p.id, p.name, p.url, String(e).split('\n')[0].slice(0, 80)); }
  }
  for (const l of CONFIG.lists || []) {
    try {
      const r = await load(ctx, l.url);
      const ws = l.words.map((w) => w.toLowerCase());
      const hits = new Map();
      for (const a of r.links) if (a.text && ws.some((w) => a.text.toLowerCase().includes(w)) && !hits.has(a.href)) hits.set(a.href, a.text);
      console.log(`${l.name}: status=${r.status} 文字数=${r.text.length} ヒット=${hits.size}`);
      if (r.status >= 400 || r.text.length < 200) { await errorStep(l.id, l.name, l.url, `status=${r.status} 文字数=${r.text.length}`); continue; }
      const prev = state[l.id] && state[l.id].seen;
      const urls = [...hits.keys()];
      if (!prev) { state[l.id] = { errors: 0, seen: urls }; await notify(`👀 見張り開始: ${l.name}(いま ${urls.length} 件ヒット。新しく出たものを通知します)\n${l.url}`); continue; }
      const fresh = urls.filter((u) => !prev.includes(u));
      for (const u of fresh.slice(0, 5)) await notify(`🆕 新しく出ました: ${l.name}\n${hits.get(u)}\n→ ${u}\n確認時刻(日本時間): ${jst()}`);
      state[l.id] = { errors: 0, seen: [...prev, ...fresh].slice(-300) };
    } catch (e) { await errorStep(l.id, l.name, l.url, String(e).split('\n')[0].slice(0, 80)); }
  }
  for (const l of CONFIG.janLists || []) {
    try { await checkJanList(ctx, l); } catch (e) { await errorStep(l.id, l.name, l.url, String(e).split('\n')[0].slice(0, 80)); }
  }
  const starts = [];
  for (const h of CONFIG.hmv || []) {
    try { const s = await checkHmv(ctx, h); if (s) starts.push(s); } catch (e) { await errorStep(`hmv-${h.product}`, `HMV ${h.name}`, `https://www.hmv.co.jp/product/detail/${h.product}`, String(e).split('\n')[0].slice(0, 80)); }
  }
  if (starts.length) await notify(`👀 見張り開始: HMV(オンライン注文と店頭在庫)\n${starts.join('\n')}`);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
}

const RUN_MIN = Number(process.env.RUN_MIN || 0);     // この分数のあいだ動き続ける(0なら1回だけ確認して終わる)
const ALIGN_MIN = Number(process.env.ALIGN_MIN || 5); // 毎時 :00, :05, :10 … のように、この分きざみの時刻に確認する

// 確認のたびに記録(state.json)を GitHub に保存する(途中で止まっても通知が重ならないように)
function saveToGit() {
  if (!process.env.SAVE_GIT) return;
  try {
    const { execSync } = require('child_process');
    execSync('git add state.json && (git diff --cached --quiet || (git commit -q -m state && git pull -q --rebase && git push -q))', { stdio: 'inherit', shell: '/bin/bash' });
  } catch (e) { console.log('記録の保存に失敗(次回やり直します)', String(e).split('\n')[0]); }
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } });
  const end = Date.now() + RUN_MIN * 60000;
  const step = ALIGN_MIN * 60000;
  let n = 0;
  do {
    if (RUN_MIN) {
      const next = Math.ceil((Date.now() + 1000) / step) * step; // 次のきざみ時刻
      if (next > end) break;
      await sleep(next - Date.now());
    }
    n++;
    console.log(`--- ${n}回目 ${jst()} ---`);
    await round(ctx);
    saveToGit();
  } while (RUN_MIN);
  await browser.close();
})();
