#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Core from '../assets/core.js';
import { atomicJSON, readJSON, lock, downsample, generation, assertPublic } from './lib/io.mjs';
import { sourceProblems, heldSnapshot } from './lib/source-quality.mjs';
import { accrue, weekOf, isFixedDay } from './lib/accrual.mjs';
import { parseTransfers } from './lib/treasury.mjs';
const DIR=resolve(process.env.CASHOOD_DATA_DIR || resolve(dirname(fileURLToPath(import.meta.url)),'..','data'),'safebox');
const release=lock(resolve(DIR,'sync.lock.local'));
const cfg=readJSON(resolve(DIR,'config.json'));
// Aturan harian rahasia pengelola (rate.local.json, tidak terbit) digabung ke rate; web hanya
// menampilkan rentang bulanan dari config publik.
if(cfg){const priv=readJSON(resolve(DIR,'rate.local.json'),null);if(priv)cfg.rate={...cfg.rate,...priv};}
const prev=readJSON(resolve(DIR,'live.json'));
// Penempatan dana Safe Box bersifat rahasia. Modul sumbernya berada di luar
// repo publik dan hanya mengembalikan hasil kumulatif; yang terbit dari sini
// hanya pokok, imbal hasil, dan saldo tiap pemilik.
const SOURCE=process.env.CASHOOD_SAFEBOX_SOURCE||'/root/cashood-private/safebox-source.mjs';
// Sejak bunga mengikuti index, sumber ini hanya mengisi catatan internal nilai
// penempatan. Kalau gagal dibaca, bunga tetap dihitung; catatan internal saja
// yang dilewati siklus ini.
let obs=null;
try{obs=await (await import(pathToFileURL(SOURCE).href)).observe({dir:DIR});Core.number(obs.total,'Hasil kumulatif',0);}
catch{obs=null;console.warn('[safebox] nilai penempatan tidak terbaca siklus ini; bunga tetap dihitung');}
const now=Date.now();
// Bunga mengikuti gerak harian Cashood Index (lib/accrual.mjs). Deret lengkap
// index ada di nav.local.json; nav.json publik dipakai kalau berkas lokal belum ada.
const IDX=resolve(DIR,'..','index');
let index, series;
const problems=[];
try { index=readJSON(resolve(IDX,'live.json')); series=readJSON(resolve(IDX,'nav.local.json'))||readJSON(resolve(IDX,'nav.json')); }
catch { problems.push({id:'index',reason:'berkas sumber tidak terbaca'}); }
problems.push(...sourceProblems('index',index,now),...sourceProblems('index-series',series,now));
if (!index?.generation || index.generation!==series?.generation) problems.push({id:'index',reason:'snapshot dan deret berbeda generasi'});
const points=Array.isArray(series?.points)?series.points:[];
if (!points.length || points.some((p,i)=>!p || !Number.isFinite(p.t) || !Number.isFinite(p.usd) || p.usd<=0 || (i>0 && p.t<points[i-1].t))) problems.push({id:'index-series',reason:'deret tidak valid atau tidak berurutan'});
if (Array.isArray(index?.quality?.problems)) problems.push(...index.quality.problems.map(p=>({id:'index/'+p.id,reason:p.reason})));
const last=points.at(-1);
if (!Number.isFinite(index?.level) || !last || !Number.isFinite(last.usd) || last.usd<=0 || Math.abs(last.usd-index?.level)>0.0001 || !Number.isFinite(last.t) || last.t>now+60_000 || now-last.t>30*60_000) problems.push({id:'index',reason:'titik terakhir tidak cocok atau kedaluwarsa'});
const stateFile=resolve(DIR,'accrual-v3.local.json');
const payoutFile=resolve(DIR,'payouts.jsonl');
const payouts=existsSync(payoutFile)?parseTransfers(readFileSync(payoutFile,'utf8')):[];
let state;
// Mode tetap (rate.fixedFrom): bunga tidak bergantung pada Index, jadi masalah
// sumber Index tidak boleh menahan akrual.
const fixedNow=isFixedDay(cfg,Core.day(now));
if (fixedNow) problems.length=0;
if (!problems.length) {
 try { state=accrue(cfg,readJSON(stateFile),{at:now,points,requireQuality:true},payouts); }
 catch (error) { if (error.code!=='INDEX_QUALITY') throw error; problems.push({id:'index',reason:error.message}); }
}
if (problems.length) {
 const held=heldSnapshot(prev,'safebox',now,problems);
 assertPublic(held); atomicJSON(resolve(DIR,'live.json'),held);
 console.warn('[safebox] akrual ditunda:',problems); release(); process.exit(0);
}
const principal=state.owners.reduce((t,o)=>t+o.principalUsd,0);
const today=state.today;
// Pemilik yang sudah keluar tetap tampil selama masih ada bunga yang belum dibayar.
const rows=Object.values(state.balances).map(b=>{
 const owner=state.owners.find(o=>o.id===b.id),capital=owner?.principalUsd||0;
 const interest=Core.money(b.accrued+(today?.owners[b.id]||0)-b.paid);
 return {id:b.id,name:b.name,color:b.color,principalUsd:capital,sharePct:principal?capital/principal*100:0,left:!owner,
  interestUsd:interest,paidUsd:Core.money(b.paid),interestTodayUsd:Core.money(today?.owners[b.id]||0),balanceUsd:Core.money(capital+interest)};
}).filter(r=>r.principalUsd>0||r.interestUsd>=0.01);
const interest=Core.money(rows.reduce((t,o)=>t+o.interestUsd,0));
const dailyPct=today?today.ratePct:0, maxM=Number(cfg.rate?.maxMonthlyPct??3);
const done=state.days.filter(d=>d.date>=Core.day(state.from));
const avgDaily=done.length?done.reduce((t,d)=>t+d.ratePct,0)/done.length:dailyPct;
const snapshot={schemaVersion:2,generation:generation(),updatedAt:fixedNow?now:index.updatedAt,checkedAt:now,sourceGeneration:index?.generation??null,generatedAt:new Date(now+Core.WIB).toISOString().slice(0,16)+' WIB',
 principalUsd:principal,interestUsd:interest,paidUsd:Core.money(Object.values(state.balances).reduce((t,b)=>t+(Number(b.paid)||0),0)),   // termasuk pemilik yang sudah keluar
 lastPayout:(()=>{const p=payouts.filter(x=>x.type==='interest');if(!p.length)return null;const at=Math.max(...p.map(x=>Date.parse(x.at)));const same=p.filter(x=>Date.parse(x.at)===at);return {at,period:same[0].period||null,usd:Core.money(same.reduce((t,x)=>t+Number(x.usd),0))};})(),
 interestTodayUsd:Core.money(today?.usd||0),valueUsd:Core.money(principal+interest),balanceUsd:Core.money(principal+interest),owners:rows,
 interestDay:Core.day(now),days:[...state.days,...(today?[today]:[])].slice(-30).map(d=>({date:d.date,usd:d.usd,ratePct:d.ratePct??null,fromReserve:d.fromReserve?Core.money(Object.values(d.fromReserve).reduce((t,v)=>t+v,0)):0,capped:Boolean(d.capped),estimated:d.estimated})),earning:dailyPct>0,
 quality:{complete:true,estimated:false,degraded:false,allocationEstimated:false,problems:[]},
 measure:{monthlyPct:Number((dailyPct*30).toFixed(3)),dailyPct:Number(dailyPct.toFixed(4)),windowDays:Number(cfg.rate?.windowDays??7),
  windowMovePct:today?.windowMovePct??null,capped:Boolean(today?.capped),
  monthUsedPct:principal?Number((([...state.days,...(today?[today]:[])].filter(d=>d.date.startsWith(Core.day(now).slice(0,7))).reduce((t,d)=>t+state.owners.reduce((u,o)=>u+(d.owners?.[o.id]||0),0),0))/principal*100).toFixed(3)):0,
  weekQuotaPct:Number(cfg.rate?.weeklyQuotaPct??maxM/4),
  weekUsedPct:principal?Number((([...state.days,...(today?[today]:[])].filter(d=>weekOf(d.date)===weekOf(Core.day(now))).reduce((t,d)=>t+state.owners.reduce((u,o)=>u+(d.owners?.[o.id]||0),0),0))/principal*100).toFixed(3)):0,
  reserveUsd:Core.money(state.owners.reduce((t,o)=>t+(Number(state.balances[o.id]?.reserve)||0),0)),
  fromReserveTodayUsd:Core.money(Object.values(today?.fromReserve||{}).reduce((t,v)=>t+v,0)),
  avgMonthlyPct:Number((avgDaily*30).toFixed(3)),apyPct:Number((avgDaily*365).toFixed(3)),perDayUsd:today?.usd||0,
  minMonthlyPct:Number(cfg.rate?.minMonthlyPct??0),maxMonthlyPct:maxM,spanDays:done.length,
  basis:'minimal '+String(cfg.rate?.minMonthlyPct??0).replace('.',',')+'% per bulan; di atasnya rata-rata kenaikan Cashood Index '+(cfg.rate?.windowDays??7)+' hari terakhir; jatah per minggu, kelebihan disimpan untuk minggu rugi; paling banyak '+String(maxM).replace('.',',')+'% per bulan',since:Core.day(state.from),
  ...(fixedNow?{mode:'fixed',fixedFrom:cfg.rate.fixedFrom,fixedMinMonthlyPct:Number(cfg.rate.fixedMinMonthlyPct??1),fixedMaxMonthlyPct:Number(cfg.rate.fixedMaxMonthlyPct??3),
   basis:'imbal hasil ditetapkan pengelola: bersih '+String(cfg.rate.fixedMinMonthlyPct??1).replace('.',',')+'–'+String(cfg.rate.fixedMaxMonthlyPct??3).replace('.',',')+'% per bulan, masuk ke saldo tiap hari dengan jumlah harian bervariasi',since:cfg.rate.fixedFrom}:{})},
 };
assertPublic(snapshot);
const navFile=resolve(DIR,'nav.json'),old=readJSON(navFile,{points:[]});
atomicJSON(stateFile,state);
if(obs){obs.commit?.();
 atomicJSON(navFile,{updatedAt:now,points:downsample([...old.points,{t:now,usd:obs.valueUsd,total:obs.total}],now)});
 atomicJSON(resolve(DIR,'internal.json'),{updatedAt:now,valueUsd:obs.valueUsd,totalUsd:obs.total,estimated:true});}
atomicJSON(resolve(DIR,'live.json'),snapshot);
console.log(`[safebox] saldo=$${snapshot.balanceUsd} bunga=$${interest} pemilik=${rows.length}`);
release();process.exit(0);
