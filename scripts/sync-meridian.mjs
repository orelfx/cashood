#!/usr/bin/env node
/*
 * cashood — snapshot dana Meridian (DLMM Meteora di Solana).
 *
 *   MERIDIAN_HOME=/root/main/meridian node scripts/sync-meridian.mjs
 *
 * Angkanya diambil dari CLI bot itu sendiri (`balance` dan `positions`), yang
 * sudah memegang rantai RPC dan sumber harganya sendiri. Situs tidak pernah
 * menyentuh chain, jadi alamat wallet tidak perlu ikut terbit ke mana pun.
 *
 * Catatan penting soal dua skala angka: keluaran bot memuat `*_usd` dan
 * `*_true_usd`. Kode bot sendiri selalu memakai `true` lebih dulu — versi polos
 * meleset ketika bot berjalan dalam mode SOL — jadi script ini mengikuti urutan
 * yang sama, `true_usd ?? usd`.
 */

import { buildPeakDrawdown } from './lib/peak-drawdown.mjs';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

import Core from '../assets/core.js';
import { atomicJSON, lock, readJSON } from './lib/io.mjs';
import { treasury, parseTransfers } from './lib/treasury.mjs';
import { saveSnapshot } from './lib/snapshot.mjs';
import { cashoodSolanaEnv } from './lib/rpc-env.mjs';
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(process.env.CASHOOD_DATA_DIR || resolve(HERE, '..', 'data'), 'meridian');
const release = lock(resolve(OUT_DIR, 'sync.lock.local'));
const HOME = process.env.MERIDIAN_HOME || '/root/main/meridian';
const WIB = 7 * 3600e3;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const trueUsd = (row, name) => Core.number(row[`${name}_true_usd`] ?? row[`${name}_usd`], name);

/**
 * Jalankan CLI bot dan ambil JSON-nya.
 *
 * Dua hal yang perlu ditoleransi: bot menulis baris log sebelum JSON, dan ia
 * keluar dengan status bukan-nol meski datanya lengkap. Yang menentukan sukses
 * di sini adalah JSON yang bisa dibaca, bukan kode keluar.
 */
function cli(command) {
  // The bot installs cache setIntervals. Exit only after its awaited read command
  // has returned and stdout is flushed, rather than waiting for those timers.
  const entry = resolve(HOME, 'cli.js');
  const wrapper = `process.argv = ${JSON.stringify([process.execPath, entry, command])}; await import(${JSON.stringify(pathToFileURL(entry).href)}); await new Promise(r => process.stdout.write('', r)); process.exit(0);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], {
    cwd: HOME, env: cashoodSolanaEnv(), encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024,
  });
  if (run.error || run.signal) throw new Error(`CLI ${command} terputus`);
  const out = run.stdout || '';
  const start = out.indexOf('{');
  if (start === -1) {
    throw new Error(`keluaran '${command}' tanpa JSON (status ${run.status}): ${(run.stderr || '').slice(0, 200)}`);
  }
  return JSON.parse(out.slice(start));
}

const balance = cli('balance');
const book = cli('positions');
if (!Array.isArray(book.positions) || balance.error || book.error) throw new Error('CLI mengembalikan data parsial');
if (balance.tokens_unavailable === true || !Array.isArray(balance.tokens)) throw new Error('Daftar saldo token tidak tersedia; snapshot lama dipertahankan');
const solPrice = Core.number(balance.sol_price, 'Harga SOL', .01);
for (const key of ['sol','sol_usd','usdc']) Core.number(balance[key], key, 0);
// Helius repeats its SOL summary in the token list. RPC fallback instead reads
// native SOL with getBalance: an SPL wSOL account there is a separate asset.
const wrappedSolMint = 'So11111111111111111111111111111111111111112';
const mainMints = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v']);
if (balance.degraded !== 'helius_unavailable_rpc_fallback') mainMints.add(wrappedSolMint);
const extraTokens = (balance.tokens || []).filter(t => !mainMints.has(t.mint));
const unpricedTokens = extraTokens.filter(t => Core.number(t.balance,'Saldo token',0)>0 && t.usd == null);

// ─── rekonsiliasi token tanpa harga ─────────────────────────────────────
//
// Sumber saldo bot tidak memberi harga untuk sebagian token — sisa koin dari
// posisi DLMM yang sudah ditutup. Menganggapnya nol diam-diam bisa
// menyembunyikan uang sungguhan; menolak memperbarui NAV selamanya membekukan
// dana. Jadi tiap token tanpa harga ditanyakan ke dua pasar lain:
//
//   - ada harga di Jupiter atau DexScreener  -> dinilai dengan harga itu
//   - kedua sumber menjawab dan tidak ada pasar sama sekali -> $0, dicatat
//     sebagai "tanpa pasar" di snapshot (koin mati, tidak bisa dijual)
//   - salah satu sumber tidak bisa dihubungi -> TETAP menolak, seperti
//     sebelumnya: diam bukan bukti tidak ada pasar
//
// Pada 2026-09-26 enam token masuk golongan kedua: tidak ada harga di Jupiter,
// tidak ada satu pun pair di DexScreener.
const deadTokens = [];
// Bot memberi potongan alamat mint sebagai simbol token tak dikenal; alamat (atau potongannya) tidak terbit.
const tokenName = (t) => { const sym = String(t.symbol || ''); return !sym || String(t.mint || '').startsWith(sym) ? 'token tanpa nama' : sym; };
if (unpricedTokens.length) {
  const tanya = async (url) => {
    const res = await fetch(url, { headers: { 'user-agent': 'cashood' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const mints = unpricedTokens.map((t) => t.mint).filter(Boolean);
  const jup = await tanya(`https://lite-api.jup.ag/price/v3?ids=${mints.join(',')}`)
    .catch(async (e) => { if (!/HTTP 429/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 5000)); return tanya(`https://lite-api.jup.ag/price/v3?ids=${mints.join(',')}`); });
  // Cache hasil quote jual per mint: 2026-10-24 sekitar 30% siklus gagal karena
  // 8 koin sisa di-quote ulang tiap 5 menit dan kena batas 429. Token tanpa
  // rute dicek ulang tiap 6 jam; quote berhasil dipakai ulang 30 menit, dan
  // kalau API sedang 429, quote terakhir (maks 6 jam, saldo sama) jadi cadangan.
  const quoteCacheFile = resolve(OUT_DIR, 'token-quotes.local.json');
  const quoteCache = readJSON(quoteCacheFile, {}) || {};
  const QUOTE_FRESH_MS = 30 * 60 * 1000, QUOTE_MAX_MS = 6 * 60 * 60 * 1000;
  let quoteFail = null;
  for (const t of unpricedTokens) {
    const hargaJup = Number(jup?.[t.mint]?.usdPrice);
    let harga = Number.isFinite(hargaJup) && hargaJup > 0 ? hargaJup : null;
    let sumber = harga ? 'jupiter' : null;
    // Tanpa harga Jupiter, nilai token = hasil jual SEMUA saldonya menurut quote
    // Jupiter (bisa dieksekusi), bukan harga DexScreener. 2026-10-20: pair palsu
    // di DexScreener ("likuiditas $177 jt", volume 24 jam $14) membuat koin sisa
    // yang tidak bisa dijual sama sekali dinilai $10.329 — NAV Meridian melompat
    // +145% dan ikut menggelembungkan Cashood Index dan bunga Safe Box.
    let unsellable = false;
    if (harga == null) {
      const dec = Number.isInteger(Number(t.decimals)) ? Number(t.decimals) : null;
      const units = dec == null ? null : BigInt(Math.floor(Core.number(t.balance, 'Saldo token', 0) * 10 ** Math.min(dec, 12))) * 10n ** BigInt(Math.max(0, dec - 12));
      const cached = quoteCache[t.mint];
      const cacheAge = cached && cached.units === String(units) ? Date.now() - Number(cached.at) : Infinity;
      if (units && units > 0n && cacheAge < QUOTE_FRESH_MS && cached.outLamports > 0) {
        t.usd = Number((cached.outLamports / 1e9 * solPrice).toFixed(2)); t.priceSource = 'jupiter-quote'; continue;
      }
      if (units && units > 0n && cacheAge < QUOTE_MAX_MS && cached.unsellable) unsellable = true;
      else if (units && units > 0n) {
        // API quote membatasi permintaan beruntun: jeda antar token, sekali coba ulang kalau 429.
        const quoteUrl = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${t.mint}&outputMint=${wrappedSolMint}&amount=${units}&slippageBps=5000`;
        let res;
        for (let i = 0; i < 3; i += 1) {
          await new Promise((r) => setTimeout(r, i ? 4000 : 1200));
          res = await fetch(quoteUrl, { headers: { 'user-agent': 'cashood' }, signal: AbortSignal.timeout(15000) });
          if (res.status !== 429) break;
        }
        const q = await res.json().catch(() => null);
        if (Number(q?.outAmount) > 0) {
          quoteCache[t.mint] = { at: Date.now(), units: String(units), outLamports: Number(q.outAmount) };
          t.usd = Number((Number(q.outAmount) / 1e9 * solPrice).toFixed(2)); t.priceSource = 'jupiter-quote'; continue;
        }
        if (q?.errorCode === 'NO_ROUTES_FOUND' || q?.errorCode === 'COULD_NOT_FIND_ANY_ROUTE' || q?.errorCode === 'TOKEN_NOT_TRADABLE') {
          unsellable = true;
          quoteCache[t.mint] = { at: Date.now(), units: String(units), unsellable: true };
        } else if (cacheAge < QUOTE_MAX_MS && cached.outLamports > 0) {
          t.usd = Number((cached.outLamports / 1e9 * solPrice).toFixed(2)); t.priceSource = 'jupiter-quote-cache'; continue;
        } else { quoteFail = `quote jual token tidak terbaca (HTTP ${res.status})`; continue; }
      }
    }
    if (harga != null) {
      t.usd = Number((Core.number(t.balance, 'Saldo token', 0) * harga).toFixed(2));
      t.priceSource = sumber;
    } else {
      // Tidak ada harga Jupiter dan tidak ada rute jual: tidak bisa diuangkan.
      t.usd = 0;
      t.noMarket = true;
      deadTokens.push({ symbol: tokenName(t), amount: Number(t.balance) });   // tanpa potongan alamat mint (tidak terbit)
    }
  }
  try { atomicJSON(quoteCacheFile, quoteCache); } catch (e) { console.warn(`[meridian] cache quote tidak tersimpan: ${e.message}`); }
  // Token lain tetap di-quote dulu supaya cache terisi; snapshot tetap ditolak.
  if (quoteFail) throw new Error(quoteFail);
  if (deadTokens.length) console.warn(`[meridian] ${deadTokens.length} token tanpa pasar dinilai $0 (bukan kurang harga — tidak ada pair sama sekali)`);
}
for (const t of extraTokens) if (t.balance>0) Core.number(t.usd, 'Nilai token', 0);

// ─── isi dompet ───────────────────────────────────────────────────────────
const holdings = [
  { symbol: 'SOL', amount: num(balance.sol), price: solPrice, usd: num(balance.sol_usd) },
  { symbol: 'USDC', amount: num(balance.usdc), price: 1, usd: num(balance.usdc) },
  ...extraTokens.filter(t=>t.balance>0).map((t) => ({
    symbol: t.mint === wrappedSolMint ? 'wSOL' : tokenName(t),
    amount: num(t.balance), price: null, usd: num(t.usd),
  })),
].filter((h) => h.usd > 0);

// ─── posisi terbuka ───────────────────────────────────────────────────────
//
// SATU POSISI TIDAK BISA BERNILAI LEBIH BESAR DARI DANANYA.
//
// Pada 2026-09-21 pukul 21:53 WIB, posisi CATE-USDC terbaca $48.590 pada dana
// bermodal $3.250, dan nilai dana ikut melompat 1.392% menjadi $51.647. Pool
// itu ber-quote USDC, bukan SOL; harganya tidak terbaca benar dan angkanya
// masuk apa adanya. Nilai yang tidak mungkin dicapai sebuah posisi adalah
// bacaan yang salah, bukan kabar baik.
//
// Batasnya diturunkan dari modal dana: sebuah posisi tidak boleh melebihi
// seluruh setoran dikali `maxPositionMultiple` (bawaan 1,5). Yang melewatinya
// memakai nilai terakhir yang pernah terbaca benar, dan kalau belum pernah,
// snapshot dibatalkan agar NAV tidak diam-diam kehilangan posisi.
const cfgFund = (() => {
  try { return JSON.parse(readFileSync(resolve(OUT_DIR, 'config.json'), 'utf8')); }
  catch { throw new Error('Konfigurasi dana tidak terbaca'); }
})();
const setoran = (cfgFund.events || [])
  .filter((e) => e.type === 'deposit')
  .reduce((t, e) => t + num(e.usd), 0);
const batasPosisi = Math.max(
  num(cfgFund.fund?.maxPositionUsd),
  (setoran || num(cfgFund.fund?.capacityUsd) || 10000) * (num(cfgFund.fund?.maxPositionMultiple) || 1.5),
);
const prevLive = readJSON(resolve(OUT_DIR, 'snapshot.local.json')) || readJSON(resolve(OUT_DIR, 'live.json'));
const prevPos = new Map((prevLive?.positions || []).map((x) => [String(x.tokenId), x]));
const ditolak = [];

const positions = (book.positions || []).map((p) => {
  // The bot reports principal and claimable fees separately. Its book report
  // adds them; total_value_true_usd is not fee-inclusive (tools/pnl.js).
  const principal = trueUsd(p, 'total_value');
  const unclaimed = trueUsd(p, 'unclaimed_fees');
  const collected = trueUsd(p, 'collected_fees');
  const pnl = trueUsd(p, 'pnl');
  const value = principal + unclaimed;
  const span = num(p.upper_bin) - num(p.lower_bin);
  const through = span > 0 ? ((num(p.active_bin) - num(p.lower_bin)) / span) * 100 : null;
  return {
    tokenId: String(p.position || ''),
    symbol: p.pair || p.pool_name || '—',
    strategy: p.strategy || 'dlmm',
    inRange: p.in_range === true,
    valueUsd: Number(value.toFixed(2)),
    // Net contributed basis = current equity + claimed fees - lifecycle PnL.
    // Claimed fees already sit in the wallet; do not add them to LP equity.
    investedUsd: Number((value + collected - pnl).toFixed(2)),
    principalUsd: Number(principal.toFixed(2)),
    feesUsd: Number(unclaimed.toFixed(2)),
    collectedFeesUsd: Number(collected.toFixed(2)),
    totalFeesUsd: Number((collected + unclaimed).toFixed(2)),
    pnlUsd: Number(pnl.toFixed(2)),
    pnlPct: Number(num(p.pnl_pct).toFixed(2)),
    feePct: null,
    ageMinutes: Math.round(num(p.age_minutes)),
    outOfRangeMinutes: Math.round(num(p.minutes_out_of_range)),
    throughBandPct: through == null ? null : Number(through.toFixed(1)),
  };

}).map((pos) => {
  if (pos.valueUsd < 0) throw new Error('Nilai posisi negatif');
  if (pos.valueUsd <= batasPosisi) return pos;
  const before = prevPos.get(String(pos.tokenId));
  ditolak.push(`${pos.symbol} terbaca $${pos.valueUsd.toFixed(2)} (batas $${batasPosisi.toFixed(0)})`);
  if (before && Number(before.valueUsd) > 0 && Number(before.valueUsd) <= batasPosisi) {
    return { ...pos, ...before, stale: true, staleReason: 'nilai tidak masuk akal, memakai bacaan terakhir' };
  }
  throw new Error('Nilai posisi tidak masuk akal dan tidak ada cadangan');
});

const walletUsd = holdings.reduce((t, h) => t + h.usd, 0);
const lpUsd = positions.reduce((t, p) => t + p.valueUsd, 0);
const totalUsd = walletUsd + lpUsd;
if (ditolak.length) console.warn(`[meridian] nilai posisi ditolak — ${ditolak.join('; ')}`);

// ─── riwayat posisi yang sudah ditutup ────────────────────────────────────
//
// Bot menyimpan HASIL DALAM PERSEN, bukan dolar. Dolarnya diperkirakan dari
// ukuran posisi saat dibuka (SOL) dikali harga SOL hari ini — jadi ini
// perkiraan, dan situs menyebutnya begitu.
const readJson = (name) => {
  const p = resolve(HOME, name);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
};
const state = readJson('state.json') || { positions: {} };
const tracking = readJson('post-close-tracking.json') || { entries: [] };
// Bot hanya menyimpan 200 posisi tertutup terakhir. Supaya riwayat dan jumlah
// posisi di situs terus bertambah, tiap entri yang pernah terlihat diarsipkan
// di server (berkas lokal, tidak terbit) dan digabung kembali di sini. Ukuran
// posisi dan waktu buka ikut disimpan karena state bot juga dibersihkan.
const ARSIP = resolve(OUT_DIR, 'closed.local.json');
const arsip = readJSON(ARSIP, { rows: {} });
for (const e of tracking.entries || []) {
  if (!e.position || !e.close_ts) continue;
  const st0 = state.positions?.[e.position];
  const old = arsip.rows[e.position] || {};
  arsip.rows[e.position] = { ...old, ...e, outcomes: undefined, lesson: undefined,
    _amountSol: st0?.amount_sol ?? old._amountSol ?? null, _deployedAt: st0?.deployed_at ?? old._deployedAt ?? null, _book: st0?.book ?? old._book ?? null };
}
tracking.entries = Object.values(arsip.rows).sort((a, b) => Date.parse(a.close_ts) - Date.parse(b.close_ts));
for (const e of tracking.entries) {
  if (!state.positions) state.positions = {};
  if (!state.positions[e.position] && (e._amountSol != null || e._deployedAt)) state.positions[e.position] = { amount_sol: e._amountSol, deployed_at: e._deployedAt, book: e._book };
}

const startAt = Math.min(...cfgFund.events.map(Core.eventTime));
let unpricedCloses = 0;
const closes = (tracking.entries || []).filter(e => {
  const at = Date.parse(e.close_ts);
  return Number.isFinite(at) && at >= startAt;
}).map(e => {
  const net = e.realized_pnl_usd ?? e.close_pnl_usd;
  if (net == null || !Number.isFinite(Number(net))) { unpricedCloses++; return null; }
  const opened = state.positions?.[e.position]?.deployed_at;
  return { symbol: e.pool_name || '—', strategy: e.mode || null, netUsd: Core.money(Number(net)),
    netPct: e.close_pnl_pct == null ? null : num(e.close_pnl_pct), sizeUsd: num(e.entry_value_usd),
    openedAt: opened ? Date.parse(opened) : null, closedAt: Date.parse(e.close_ts),
    holdMinutes: opened ? Math.round((Date.parse(e.close_ts)-Date.parse(opened))/60000) : null,
    reason: (e.exit_detail ? String(e.exit_detail).split(/[,(]/)[0].trim().slice(0, 60) : '') || String(e.close_reason || '').split(':')[0] || null };
}).filter(Boolean).sort((a,b)=>a.closedAt-b.closedAt);

const byDay = new Map();
for (const c of closes) {
  const day = new Date(c.closedAt + WIB).toISOString().slice(0, 10);
  const row = byDay.get(day) || { date: day, usd: 0, closes: 0, wins: 0, losses: 0, winUsd: 0, lossUsd: 0 };
  row.usd += c.netUsd;
  row.closes += 1;
  // Sama dengan ambang win rate di bawah (±0,05%): di dalamnya dihitung impas.
  if (c.netPct > 0.05) { row.wins += 1; row.winUsd += c.netUsd; }
  else if (c.netPct < -0.05) { row.losses += 1; row.lossUsd += c.netUsd; }
  byDay.set(day, row);
}
const history = [...byDay.values()]
  .map((r) => ({ ...r, usd: Number(r.usd.toFixed(2)), winUsd: Number(r.winUsd.toFixed(2)), lossUsd: Number(r.lossUsd.toFixed(2)) }))
  .sort((a, b) => a.date.localeCompare(b.date));

const wins = closes.filter((c) => c.netPct > 0.05).length;
const losses = closes.filter((c) => c.netPct < -0.05).length;
const best = history.reduce((a, r) => (a == null || r.usd > a.usd ? r : a), null);
const worst = history.reduce((a, r) => (a == null || r.usd < a.usd ? r : a), null);
const sizes = closes.map((c) => c.sizeUsd).filter((s) => s > 0);

const lossPcts = closes.map((c) => c.netPct).filter((v) => Number.isFinite(v));
const countBelow = (limit) => lossPcts.filter((v) => v <= limit).length;

const losers = lossPcts.filter((v) => v < 0);
const winners = lossPcts.filter((v) => v > 0);
const avg = (list) => (list.length ? Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(2)) : null);


const stats = {
  closedCount: closes.length,
  graded: lossPcts.length,
  worstClosePct: lossPcts.length ? Number(Math.min(...lossPcts).toFixed(2)) : null,
  avgLossPct: avg(losers),
  avgWinPct: avg(winners),
  losersCount: losers.length,
  lossBuckets: { below50: countBelow(-50), below80: countBelow(-80), below90: countBelow(-90), below99: countBelow(-99) },
  winRate: closes.length ? Number(((wins / closes.length) * 100).toFixed(2)) : null,
  wins,
  losses,
  avgInvestedUsd: sizes.length ? Number((sizes.reduce((a, b) => a + b, 0) / sizes.length).toFixed(2)) : null,
  realisedUsd: Number(closes.reduce((t, c) => t + c.netUsd, 0).toFixed(2)),
  bestDay: best ? { date: best.date, usd: best.usd } : null,
  worstDay: worst ? { date: worst.date, usd: worst.usd } : null,
  openCount: positions.length,
  openFeesUsd: Number(positions.reduce((t, p) => t + p.feesUsd, 0).toFixed(2)),
  estimated: false,
  unpricedCloses,
  historyComplete: unpricedCloses === 0,
  timezone: 'Asia/Jakarta (UTC+7)',
};

// ─── kurs rupiah, cadangan kalau browser tidak bisa menghubungi CoinGecko ──
let usdIdr = null;
try {
  const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd,idr',
    { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  const u = num(j?.solana?.usd), i = num(j?.solana?.idr);
  if (u > 0 && i > 0) usdIdr = Number((i / u).toFixed(2));
} catch { /* situs mencarinya sendiri */ }

const cashFile = resolve(OUT_DIR, 'treasury.jsonl');
const cash = treasury(cfgFund, [], existsSync(cashFile) ? parseTransfers(readFileSync(cashFile,'utf8')) : []);
const snapshot = {
  // Token yang dinilai $0 karena memang tidak punya pasar — dicatat supaya
  // angka nolnya bisa diperiksa, bukan hilang diam-diam.
  noMarketTokens: deadTokens,
  ...cash,
  fund: 'meridian',
  historyNote: unpricedCloses ? `${unpricedCloses} posisi tertutup belum memiliki nilai realisasi USD; tidak dihitung sebagai nol.` : null,
  updatedAt: Date.now(),
  usdIdr,
  totalUsd: Number(totalUsd.toFixed(2)),
  botWalletUsd: Number(walletUsd.toFixed(2)),

  solPrice,
  ethPrice: null,
  nativeSymbol: 'SOL',
  nativePrice: solPrice,
  holdings: holdings.map((h) => ({ ...h, usd: Number(h.usd.toFixed(2)) })),
  positions,
  history,
  stats,
  closedRecent: [...closes].reverse().slice(0, 10),
};

// Bot menyimpan hasil posisi tertutup dalam PERSEN saja. Statistik kinerja
// memakai semua posisi sejak dana dicatat, dengan persennya; nilai dolar hanya
// dipakai kalau memang tersedia, tidak pernah diperkirakan.
const closesForPerformance = (tracking.entries || []).filter((e) => Date.parse(e.close_ts) >= startAt).map((e) => {
  const priced = closes.find((c) => c.closedAt === Date.parse(e.close_ts) && c.symbol === (e.pool_name || '—'));
  const opened = state.positions?.[e.position]?.deployed_at;
  return {
    netUsd: priced ? Number(priced.netUsd) : NaN,
    netPct: e.close_pnl_pct == null ? NaN : Number(e.close_pnl_pct),
    closedAt: Date.parse(e.close_ts),
    holdMinutes: opened ? Math.round((Date.parse(e.close_ts) - Date.parse(opened)) / 60000) : null,
    symbol: e.pool_name || null,
  };
});
snapshot.performanceInput = { closes: closesForPerformance, flatBand: 0.05 };

// Tabel "Posisi terakhir ditutup": SEMUA posisi tertutup, bukan hanya yang
// punya nilai dolar. Persennya dari bot (pasti); dolarnya, kalau bot tidak
// mencatatnya, diperkirakan dari ukuran posisi saat dibuka (SOL) × persen ×
// harga SOL sekarang, dan ditandai sebagai perkiraan (estUsd), bukan netUsd.
const r2 = (n) => Number(Number(n).toFixed(2));
const closedAll = (tracking.entries || []).filter((e) => Number.isFinite(Date.parse(e.close_ts)) && Date.parse(e.close_ts) >= startAt).map((e) => {
  const at = Date.parse(e.close_ts), pct = Number(e.close_pnl_pct);
  const st = state.positions?.[e.position];
  const priced = closes.find((c) => c.closedAt === at && c.symbol === (e.pool_name || '—'));
  // Perkiraan dolar dibekukan saat posisi pertama kali diarsipkan; kalau dihitung
  // ulang dengan harga SOL terbaru, riwayat hari-hari lama berubah tiap siklus.
  if (e._estUsd == null && !priced && Number(st?.amount_sol) > 0 && Number.isFinite(pct)) e._estUsd = Number((Number(st.amount_sol) * pct / 100 * solPrice).toFixed(2));
  const est = priced ? null : (e._estUsd ?? null);
  const opened = st?.deployed_at ? Date.parse(st.deployed_at) : null;
  return {
    symbol: e.pool_name || '—',
    strategy: [st?.book, e.mode].filter(Boolean).join(' · ').toLowerCase() || null,
    netUsd: priced ? priced.netUsd : null,
    estUsd: est == null ? null : r2(est),
    netPct: Number.isFinite(pct) ? r2(pct) : null,
    holdMinutes: opened ? Math.round((at - opened) / 60000) : null,
    // Alasan singkat: kalimat bot sendiri (exit_detail) sampai koma/kurung
    // pertama — "Target untung tercapai" — kalau ada; kalau tidak, kode lama.
    reason: (e.exit_detail ? String(e.exit_detail).split(/[,(]/)[0].trim().slice(0, 60) : '') || String(e.close_reason || '').split(':')[0].replace(/_/g, ' ') || null,
    // Rincian sesudah titik dua (kalau bot menulisnya); alamat dipangkas oleh lib/trades.mjs.
    ...(String(e.close_reason || '').includes(':') ? { reasonDetail: String(e.close_reason).split(':').slice(1).join(':').replace(/\b[1-9A-HJ-NP-Za-km-z]{32,}\b/g, '…').trim().slice(0, 240) || undefined } : {}),
    ...(e.exit_detail ? { reasonDetail: String(e.exit_detail).replace(/\b[1-9A-HJ-NP-Za-km-z]{32,}\b/g, '…').slice(0, 240) } : {}),
    closedAt: at,
  };
}).sort((a, b) => b.closedAt - a.closedAt);
snapshot.closedRecent = closedAll.slice(0, 20);
// Puncak & titik terendah tiap posisi (bot mencatatnya sejak 6 Okt 2026); dari
// arsip Cashood, jadi tidak terbatas 200 penutupan terakhir di berkas bot.
snapshot.peakDrawdown = buildPeakDrawdown(tracking.entries || [], (e) => {
  const opened = state.positions?.[e.position]?.deployed_at;
  return opened ? Date.parse(opened) : null;
});
snapshot.tradesAll = closedAll;
snapshot.tradesFlatBand = 0.05;
snapshot.stats.closedCount = closedAll.length;
snapshot.stats.wins = closedAll.filter((c) => c.netPct > 0.05).length;
snapshot.stats.losses = closedAll.filter((c) => c.netPct < -0.05).length;
snapshot.stats.winRate = closedAll.length ? r2((snapshot.stats.wins / closedAll.length) * 100) : null;
atomicJSON(ARSIP, { updatedAt: Date.now(), rows: arsip.rows });
saveSnapshot(resolve(OUT_DIR,'live.json'), snapshot, cfgFund);
console.log(`[meridian] total=$${snapshot.totalUsd} positions=${positions.length} complete=${snapshot.quality.complete} unpricedCloses=${unpricedCloses}`);
release();
process.exit(0);
