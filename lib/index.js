/**
 * 散户YR工作台 · 宿主端
 * 职责：池子文件读写、v1.2 打分、确定性命令（供面板）、模型工具。
 * 数据目录：~/.dsh/shyr-workbench（可用 DSH_SHyr_DIR 覆盖）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, unlinkSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { exec, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureState, tracking, alerts, applyTrade, readSettings, saveSettings, readTrades, deleteTrade, editTrade, readPositions } from "./m1.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "SHYR1:";

export function resolveDataDir() {
  const env = process.env.DSH_SHyr_DIR || process.env.DSH_SHYR_DIR;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), ".dsh", "shyr-workbench");
}

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/* ---------------- CSV ---------------- */
function parseCsv(text) {
  const s = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; } else q = false;
      } else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch === "\r") { /* skip */ }
    else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ""));
}

const COLS = {
  代码: "code", 名称: "name", 行业: "industry", 细分行业: "subIndustry", 地区: "region", 上市年: "listingYears", 现价: "price", PB: "pb",
  PB分位: "pbPct", "股息率%": "divYield", "PB÷股息率": "ratio", "ROE5y%": "roe5",
  "CFO÷净利": "cfoNp", "毛利率%": "gm", 毛利波动: "gmStd", "负债率%": "debt",
  "净利同比%": "netYoy", "营收CAGR%": "revCagr", "ROE最新%": "roeLatest", 生存分: "surv", 生意分: "biz",
  回报分: "ret", 估值分: "val", 成长分: "grow", 总分: "total", 分层: "layer",
  "比值1.0价": "ratio1Price", "比值0.3价": "ratio03Price", 一句话结论: "conclusion",
  主要风险: "risk", 加入原因: "role", 最近财报: "reportDate", 分红年数: "divYears",
};

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function num(v) {
  if (v === null || v === undefined || v === "") return NaN;
  const x = Number(String(v).replace(/[%％,，]/g, "").trim());
  return Number.isFinite(x) ? x : NaN;
}

function missingCore(r) {
  if (!r) return ['row'];
  const fin = /银行|保险|证券|金融/.test(String(r.industry || ''));
  const req = ['price', 'pb', 'pbPct', 'divYield', 'divYears', 'roe5', 'roeLatest', 'cfoNp', 'revCagr', 'listingYears'];
  if (!fin) req.push('gm', 'gmStd', 'debt');
  if (!r.pePctNa) req.push('pePct');
  const out = [];
  for (const k of req) {
    const v = r[k];
    if (v == null || v === '' || (k === 'price' && !(Number(v) > 0))) out.push(k);
  }
  return out;
}

function annualEpsPair(dir) {
  try {
    const y = latestAnnualYear();
    const sd = path.join(dir, 'snapshots');
    const cur = readJsonSafe(path.join(sd, `fin-${y}.json`), {}).data || {};
    const prev = readJsonSafe(path.join(sd, `fin-${y - 1}.json`), {}).data || {};
    const out = {};
    for (const c of Object.keys(cur)) {
      const a = cur[c] && cur[c].eps, b = prev[c] && prev[c].eps;
      if (a != null && b != null) out[c] = { cur: Number(a), prev: Number(b) };
    }
    return out;
  } catch { return {}; }
}

function applyInnov(r, epsPair) {
  if (!r) return r;
  const ind = `${r.industry || ''} ${r.subIndustry || ''}`;
  const isMed = /化学制药|生物制品|生物制药|创新药/.test(ind);
  const p = (epsPair || {})[r.code];
  const turned = !!(isMed && p && p.cur > 0 && p.prev < 0);
  const qual = turned && Number(r.revCagr || 0) >= 20 && Number(r.gm || 0) >= 60 && Number(r.roeLatest || 0) >= 3 && Number(r.cfoNp || 0) >= 0.8 && Number(r.listingYears || 0) >= 3;
  r.innovTurn = qual;
  r.innovReason = turned ? (qual ? '年报扭亏，且营收/毛利/ROE/现金流达标；仅作转盈观察，不是D' : '年报扭亏，但未过成长/质量门槛') : '';
  return r;
}

function missingOptional(r) {
  if (!r) return [];
  return ['ttmYield', 'payoutTTM', 'divGrow5', 'div5Years'].filter((k) => r[k] == null);
}

function normalizeRow(raw) {
  const r = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = COLS[k] || COLS[String(k).trim()] || k;
    r[key] = typeof v === "string" ? v.trim() : v;
  }
  r.code = String(r.code ?? "").padStart(6, "0");
  for (const k of ["listingYears", "price", "pb", "pbPct", "divYield", "ratio", "roe5", "cfoNp",
    "gm", "gmStd", "debt", "netYoy", "revCagr", "surv", "biz", "ret", "val", "grow", "total",
    "ratio1Price", "ratio03Price", "divYears", "roeLatest"]) {
    if (r[k] !== undefined) r[k] = num(r[k]);
  }
  if (!r.layer) r.layer = "观察";
  return r;
}

const poolFile = (name) => (name === "cashcow" ? "pool-cashcow.json" : name === "candidates" ? "pool-candidates.json" : "pool.json");
function readPool(dir, name = "all") {
  if (name === "union") {
    const map = new Map();
    for (const n of ["all", "cashcow", "candidates"]) {
      for (const r of readPool(dir, n)) {
        const prev = map.get(r.code);
        if (!prev) map.set(r.code, r);
        else if ((r.total != null ? 1 : 0) > (prev.total != null ? 1 : 0)) map.set(r.code, r);
      }
    }
    return [...map.values()];
  }
  const p = path.join(dir, poolFile(name));
  if (!existsSync(p)) return [];
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(data) ? data : data.rows || [];
  } catch { return []; }
}

function writePool(dir, rows, name = "all") {
  ensureDir(dir);
  writeFileSync(path.join(dir, poolFile(name)), JSON.stringify({ asof: today(), rows }, null, 2), "utf8");
}

function today() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

/* ---------------- v1.2 打分 ---------------- */
const isFin = (industry) => /银行|保险|证券|金融/.test(String(industry || ""));


function indTop30Set(rows) {
  const m = {};
  for (const r of rows || []) {
    if (!r || !r.code || !(Number(r.mcap) > 0)) continue;
    const ind = r.industry || "其他";
    (m[ind] = m[ind] || []).push(r);
  }
  const out = new Set();
  for (const ind of Object.keys(m)) {
    const arr = m[ind].sort((a, b) => Number(b.mcap) - Number(a.mcap));
    const n = Math.max(1, Math.ceil(arr.length * 0.3));
    for (const r of arr.slice(0, n)) out.add(r.code);
  }
  return out;
}
function dFlags(r, topSet, layer) {
  const indTop30 = topSet.has(r.code);
  const dQual = indTop30 && Number(r.divYears || 0) >= 5 && Number(r.roe5 || 0) >= 10 && Number(r.divYield || 0) >= 2;
  const dBuy = dQual && layer === "该买" && r.ratio != null && Number(r.ratio) <= 0.7;
  return { indTop30, dQual, dBuy };
}

export function scoreRow(r) {
  const fin = isFin(r.industry);
  let surv = 0, biz = 0, ret = 0, val = 0, grow = 0;
  const d = r.debt;
  if (fin) surv += 8;
  else if (!isNum(d)) surv += 4;
  else if (d < 40) surv += 10;
  else if (d < 60) surv += 7;
  else if (d < 80) surv += 3;
  const c = r.cfoNp;
  if (isNum(c)) surv += c >= 1 ? 8 : c >= 0.8 ? 6 : c >= 0.5 ? 3 : 0;
  const ly = r.listingYears;
  if (isNum(ly)) surv += ly >= 5 ? 4 : ly >= 3 ? 3 : ly >= 1 ? 1 : 0;
  const dy = isNum(r.divYears) ? r.divYears : 2;
  surv += dy >= 4 ? 3 : dy >= 2 ? 2 : dy >= 1 ? 1 : 0;

  const roe = r.roe5;
  if (isNum(roe)) biz += roe >= 15 ? 10 : roe >= 10 ? 7 : roe >= 8 ? 4 : 0;
  const gm = r.gm;
  if (fin) biz += 5;
  else if (isNum(gm)) biz += gm >= 40 ? 8 : gm >= 30 ? 6 : gm >= 20 ? 4 : 1;
  const gs = r.gmStd;
  if (fin) biz += 4;
  else if (isNum(gs)) biz += gs <= 3 ? 7 : gs <= 5 ? 5 : gs <= 8 ? 2 : 0;

  const y = r.divYield;
  if (isNum(y)) ret += y >= 5 ? 10 : y >= 3 ? 8 : y >= 2 ? 6 : y >= 1 ? 3 : 0;
  ret += dy >= 4 ? 10 : dy === 3 ? 7 : dy === 2 ? 4 : dy === 1 ? 2 : 0;

  const pp = r.pbPct;
  if (isNum(pp)) val += pp <= 20 ? 10 : pp <= 40 ? 7 : pp <= 60 ? 4 : pp <= 80 ? 2 : 0;
  const rt = r.ratio;
  if (!Number.isFinite(rt)) val += 0;
  else if (rt <= 0.3) val += 10;
  else if (rt <= 0.6) val += 8;
  else if (rt <= 1) val += 6;
  else if (rt <= 3) val += 4;
  else if (rt <= 10) val += 1;

  const cg = r.revCagr;
  if (isNum(cg)) grow += cg >= 25 ? 6 : cg >= 15 ? 4 : cg >= 5 ? 2 : 0;
  const ny = r.netYoy;
  if (isNum(ny)) grow += ny > 0 ? 4 : ny > -20 ? 2 : 0;

  return {
    surv, biz, ret, val, grow,
    total: surv + biz + ret + val + grow,
    dims: { surv, biz, ret, val, grow },
  };
}

export function layerOf(r, total, params) {
  const P = params || DEFAULT_POOL_PARAMS;
  const o = P.out || {};
  if (r.listingYears != null && r.listingYears < 1) return "剔除";
  if (Number.isNaN(r.pb) || Number.isNaN(r.pbPct)) return "剔除";
  if (total < 45) return "剔除";
  if (r.netYoy != null && Number(r.netYoy) <= Number(o.netYoyBelow ?? -80)) return "剔除";
  if (r.roeLatest != null && Number(r.roeLatest) < Number(o.roeLatest ?? 3)) return "剔除";
  if (r.pbPct != null && r.ratio != null && Number(r.pbPct) > Number(o.pbPct ?? 85) && Number(r.ratio) > Number(o.ratio ?? 3)) return "剔除";
  if ((o.pePctMax || 0) > 0 && r.pbPct != null && r.pePct != null && Number(r.pbPct) > Number(o.pbPct ?? 85) && Number(r.pePct) > Number(o.pePctMax)) return "剔除";
  if ((o.divYieldMin || 0) > 0 && (r.divYield == null || Number(r.divYield) < Number(o.divYieldMin))) return "剔除";
  const cashCow = Number.isFinite(r.divYield) && r.divYield >= 2;
  if (cashCow) {
    if (!(total >= 60)) return "观察";
    if (r.ratio != null && Number(r.ratio) > 3) return "观察";
    return Number.isFinite(r.ratio) && r.ratio <= 1.0 ? "该买" : "可买";
  }
  return r.pbPct <= 20 ? "该买" : "可买";
}

function conclusionOf(r, total, layer) {
  if (layer === "剔除") return "剔除：未过生存/生意门槛";
  if (layer === "该买") {
    if (r.innovTurn) return `该买（创新药转盈观察）：PB ${fmt(r.pbPct, 0)}% 分位、ROE(TTM) ${fmt(r.ttmRoe ?? r.roeLatest, 1)}%、年报ROE ${fmt(r.roeAnnual, 1)}%、毛利率 ${fmt(r.gm, 1)}%；不是D（无股息），必须先看盈利持续性，再分批`;
    if (!(Number(r.divYield) >= 2)) return `该买：ROE ${fmt(r.roe5, 0)}%、PB ${fmt(r.pbPct, 0)}% 分位；长线已到 PB 20% 买点，可按档买入`;
    return `该买：ROE ${fmt(r.roe5, 0)}%、股息率 ${fmt(r.divYield, 1)}%、PB ${fmt(r.pbPct, 0)}% 分位，比值 ${fmt(r.ratio, 2)}；已到买点，可按档买入`;
  }
  if (layer === "可买") {
    if (r.innovTurn) return `可买（创新药转盈观察）：2025年报扭亏，ROE(TTM) ${fmt(r.ttmRoe ?? r.roeLatest, 1)}%、年报ROE ${fmt(r.roeAnnual, 1)}%、毛利率 ${fmt(r.gm, 1)}%、营收CAGR ${fmt(r.revCagr, 0)}%；PB ${fmt(r.pbPct, 0)}% 分位，PE N/A（历史亏损）；不是D（无股息），等盈利/估值验证`;
    const base = `可买：ROE ${fmt(r.roe5, 0)}%、股息率 ${fmt(r.divYield, 1)}%、PB ${fmt(r.pbPct, 0)}% 分位，比值 ${fmt(r.ratio, 2)}`;
    if (!(Number(r.divYield) >= 2)) return `可买：ROE5y ${fmt(r.roe5, 0)}%、PB ${fmt(r.pbPct, 0)}% 分位；等 PB 回到 20% 以下`;
    if (Number.isFinite(r.ratio) && r.ratio <= 0.3) return `${base}；已在重仓区，可建首档 20%，剩余分批`;
    if (Number.isFinite(r.ratio) && r.ratio <= 1) return `${base}；便宜区，可建首档`;
    return `${base}；等比值回到 1.0 以下`;
  }
  const why = [];
  if (Number.isFinite(r.pbPct) && r.pbPct > 40) why.push(`PB ${fmt(r.pbPct, 0)}% 分位不便宜`);
  if (Number.isFinite(r.ratio) && r.ratio > 3) why.push(`比值 ${fmt(r.ratio, 1)} 偏高`);
  if (Number.isFinite(r.netYoy) && r.netYoy <= -80) why.push("利润崩塌，分红存疑");
  return why.length ? `观察：${why.join("；")}` : `观察：总分 ${total}，等更好的价格`;
}

function fmt(v, n) {
  return Number.isFinite(v) ? v.toFixed(n) : "—";
}

function reScore(rows, params) {
  return rows.map((r) => {
    const base = Object.assign({}, r, { roeLatest: (r.roeAnnual ?? r.roeLatest) });
    const s = scoreRow(base);
    const total = s.total;
    let layer = layerOf(base, total, params);
    if ((layer === "可买" || layer === "该买") && !paramGate(base, params)) layer = "观察";
    return { ...r, ...s.dims, total, layer, conclusion: conclusionOf(base, total, layer) };
  });
}

/* ---------------- 导入 ---------------- */
function importFile(dir, file, name = "all") {
  const abs = path.resolve(file.trim());
  if (!existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  const text = readFileSync(abs, "utf8");
  let rows = [];
  if (abs.toLowerCase().endsWith(".json")) {
    const data = JSON.parse(text);
    rows = (Array.isArray(data) ? data : data.rows || []).map(normalizeRow);
  } else {
    const table = parseCsv(text);
    if (table.length < 2) throw new Error("CSV 至少需要表头 + 一行数据");
    const header = table[0].map((h) => h.trim());
    rows = table.slice(1).map((line) => {
      const raw = {};
      header.forEach((h, i) => { raw[h] = line[i]; });
      return normalizeRow(raw);
    }).filter((r) => /^\d{6}$/.test(r.code));
  }
  if (!rows.length) throw new Error("没有解析到有效行（代码需为 6 位数字）");
  const scored = rows.map((r) => (isNum(r.total) && r.layer ? r : reScore([r], params)[0]));
  writePool(dir, scored, name);
  return { count: scored.length, path: abs };
}

const b64 = (obj) => TAG + Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

/* ---------------- 工具文本 ---------------- */
function poolText(rows) {
  const c = { 可买: 0, 观察: 0, 剔除: 0 };
  rows.forEach((r) => { c[r.layer] = (c[r.layer] || 0) + 1; });
  const top = rows.filter((r) => r.layer === "可买").slice(0, 12)
    .map((r) => `- ${r.name}(${r.code}) 比值 ${fmt(r.ratio, 2)}｜PB分位 ${fmt(r.pbPct, 0)}%｜股息率 ${fmt(r.divYield, 1)}%｜${r.conclusion}`)
    .join("\n");
  return `池子 ${rows.length} 只：可买 ${c["可买"] || 0} / 观察 ${c["观察"] || 0} / 剔除 ${c["剔除"] || 0}\n${top || "（暂无可买）"}`;
}

function stockText(r) {
  if (!r) return "未找到该代码";
  return [
    `${r.name}（${r.code}）｜${r.industry || ""}${r.subIndustry ? " · " + r.subIndustry : ""}${r.region ? " · " + r.region : ""}｜分层：${r.layer}`,
    r.conclusion || "",
    `PB ${fmt(r.pb, 2)}（分位 ${fmt(r.pbPct, 0)}%）｜股息率 ${fmt(r.divYield, 2)}%｜比值 ${fmt(r.ratio, 2)}`,
    `ROE 5y ${fmt(r.roe5, 1)}%｜ROE 最新 ${fmt(r.roeLatest, 2)}%｜CFO/净利 ${fmt(r.cfoNp, 2)}｜毛利 ${fmt(r.gm, 1)}%｜负债率 ${fmt(r.debt, 0)}%｜净利同比 ${fmt(r.netYoy, 1)}%`,
    `触发价：比值1.0 ${fmt(r.ratio1Price, 2)}｜比值0.3 ${fmt(r.ratio03Price, 2)}`,
    `风险：${r.risk || "无显著"}`,
  ].join("\n");
}


/* ---------------- 本地只读页面（独立窗口用） ---------------- */
let serverState = null;
const PAGE_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>散户YR工作台</title><style>
body{margin:0;font-family:-apple-system,'Microsoft YaHei',sans-serif;background:#fbfbfa;color:#1f2328;font-size:13px}
.wrap{display:flex;height:100vh}.left{flex:1;min-width:0;display:flex;flex-direction:column}
.head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #e5e7eb;background:#fff}
.head b{font-size:15px}.asof{font-size:11px;color:#888}.sp{flex:1}
.btn{border:1px solid #d1d5db;background:#fff;border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer}
.btn.on{background:#e6f4ea;border-color:#1e7b45;color:#1e7b45;font-weight:600}
.table{flex:1;overflow:auto;padding:8px 12px}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:6px;border-bottom:1px solid #eee;text-align:right}
th:first-child,td:first-child{text-align:left}th{position:sticky;top:0;background:#f3f4f6;cursor:pointer;user-select:none}
tr:hover td{background:#f0f7ff;cursor:pointer}
.badge{border-radius:999px;padding:1px 7px;font-size:11px}.b1{color:#1e7b45;background:#e6f4ea}.b2{color:#b7791f;background:#fff8e1}.b3{color:#888;background:#eee}
.right{width:340px;border-left:1px solid #e5e7eb;background:#fff;padding:14px;overflow:auto}
.k{font-size:11px;color:#888}.v{font-size:13px;font-weight:600;margin-bottom:8px}
</style></head><body><div class="wrap"><div class="left">
<div class="head"><b>📊 散户YR工作台</b><span class="asof" id="asof"></span><span class="sp"></span>
<button class="btn" id="p-all" onclick="switchPool('all')">全部池</button>
<button class="btn" id="p-cash" onclick="switchPool('cashcow')">现金牛</button>
<button class="btn" onclick="load()">刷新</button></div>
<div class="table"><table><thead><tr>
<th onclick="sortBy('name')">名称 ▲▼</th><th onclick="sortBy('layer')">分层</th><th onclick="sortBy('ratio')">比值</th>
<th onclick="sortBy('pbPct')">PB分位</th><th onclick="sortBy('divYield')">股息</th><th onclick="sortBy('total')">总分</th>
</tr></thead><tbody id="tbody"></tbody></table></div></div>
<div class="right" id="detail"><div class="k">点左边一行看个股</div></div></div>
<script>
var rows=[],sortKey=null,sortDir=0,poolName='all';var RANK={可买:0,观察:1,剔除:2};
function fmt(v,n){return (typeof v==='number'&&isFinite(v))?v.toFixed(n):'—'}
function badge(l){var c=l==='可买'?'b1':l==='观察'?'b2':'b3';return '<span class="badge '+c+'">'+l+'</span>'}
function sortBy(k){if(sortKey!==k){sortKey=k;sortDir=1}else{sortDir=sortDir===1?-1:sortDir===-1?0:1}render()}
function switchPool(n){poolName=n;load()}
function load(){fetch('/api/pool?name='+poolName).then(function(r){return r.json()}).then(function(d){rows=d.rows||[];document.getElementById('asof').textContent='共 '+rows.length+' 只';render()})}
function render(){var list=rows.slice();if(sortKey&&sortDir!==0){list.sort(function(a,b){if(sortKey==='name')return sortDir*String(a.name).localeCompare(String(b.name),'zh');var va=sortKey==='layer'?(RANK[a.layer]||9):Number(a[sortKey]);var vb=sortKey==='layer'?(RANK[b.layer]||9):Number(b[sortKey]);if(!isFinite(va))return 1;if(!isFinite(vb))return -1;return sortDir*(va-vb)})}
var h='';for(var i=0;i<list.length;i++){var r=list[i];h+='<tr onclick="pick(\\''+r.code+'\\')"><td>'+r.name+' <span style="color:#aaa;font-size:10px">'+r.code+'</span></td><td>'+badge(r.layer)+'</td><td>'+fmt(r.ratio,2)+'</td><td>'+fmt(r.pbPct,0)+'%</td><td>'+fmt(r.divYield,1)+'%</td><td><b>'+r.total+'</b></td></tr>'}
document.getElementById('tbody').innerHTML=h;
document.getElementById('p-all').className='btn'+(poolName==='all'?' on':'');document.getElementById('p-cash').className='btn'+(poolName==='cashcow'?' on':'');}
function pick(c){fetch('/api/stock?code='+c).then(function(r){return r.json()}).then(function(d){showStock(d.row)})}
function showStock(r){if(!r){document.getElementById('detail').innerHTML='<div class="k">未找到</div>';return}
var h='<div style="font-size:16px;font-weight:600">'+r.name+' <span style="font-size:11px;color:#999">'+r.code+'</span></div>';
h+='<div style="margin:6px 0;font-size:12px;color:#555">'+[r.industry,r.subIndustry,r.region].filter(Boolean).join(' · ')+'</div>';
h+='<div style="margin:6px 0">'+badge(r.layer)+'</div>';
h+='<div style="font-size:12px;margin:8px 0;line-height:1.6">'+(r.conclusion||'')+'</div>';
var items=[['PB',fmt(r.pb,2)],['PB分位',fmt(r.pbPct,0)+'%'],['股息率',fmt(r.divYield,2)+'%'],['比值',fmt(r.ratio,2)],['ROE 5y',fmt(r.roe5,1)+'%'],['ROE 最新',fmt(r.roeLatest,2)+'%'],['毛利',fmt(r.gm,1)+'%'],['负债率',fmt(r.debt,0)+'%'],['净利同比',fmt(r.netYoy,1)+'%'],['总分',r.total]];
for(var i=0;i<items.length;i++){h+='<div class="k">'+items[i][0]+'</div><div class="v">'+items[i][1]+'</div>'}
h+='<div class="k">触发价（比值1.0 / 0.3）</div><div class="v">'+fmt(r.ratio1Price,2)+' / '+fmt(r.ratio03Price,2)+'</div>';
h+='<div class="k">主要风险</div><div style="font-size:12px;color:#c0392b">'+(r.risk||'无显著')+'</div>';
document.getElementById('detail').innerHTML=h}
load();
</script></body></html>`;

function ensureServer(dir) {
  if (serverState) return serverState;
  serverState = new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(PAGE_HTML);
          return;
        }
        if (u.pathname === "/api/pool") {
          const name = u.searchParams.get("name") === "cashcow" ? "cashcow" : "all";
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ asof: today(), name, rows: readPool(dir, name) }));
          return;
        }
        if (u.pathname === "/api/stock") {
          const code = String(u.searchParams.get("code") || "").padStart(6, "0");
          const row = readPool(dir, "all").find((r) => r.code === code) || readPool(dir, "cashcow").find((r) => r.code === code) || readPool(dir, "candidates").find((r) => r.code === code);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ row: row || null }));
          return;
        }
        res.writeHead(404); res.end("not found");
      } catch (e) {
        res.writeHead(500); res.end(String(e));
      }
    });
    srv.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${srv.address().port}/` }));
  });
  return serverState;
}


/* ---------------- M1 文本 ---------------- */
function trackingText(t) {
  if (!t.positions.length) return `还没有持仓。本金 ${t.capital.toLocaleString("zh-CN")} 元，现金 ${t.cash.toLocaleString("zh-CN")} 元。`;
  const lines = t.positions.map((p) => `- ${p.name}(${p.code}) 成本 ${p.cost} × ${p.shares} 股｜现价 ${p.price}｜浮动 ${p.pnlPct > 0 ? "+" : ""}${p.pnlPct}%｜仓位 ${p.weight}%（上限 ${p.capPct}%）｜第 ${p.tranche} 档｜${p.next}`);
  return `持仓 ${t.positions.length} 只：市值 ${t.totalValue.toLocaleString("zh-CN")}｜本金 ${t.capital.toLocaleString("zh-CN")}｜现金 ${t.cash.toLocaleString("zh-CN")}\n${lines.join("\n")}`;
}

function alertsText(a) {
  const red = a.alerts.filter((x) => x.level === "red");
  const yellow = a.alerts.filter((x) => x.level === "yellow");
  const fmt = (x) => `- 【${x.name} ${x.code}】${x.text}`;
  return [`🔴 警报 ${red.length} 条`, ...red.map(fmt), `🟡 提示 ${yellow.length} 条`, ...yellow.map(fmt)].join("\n");
}


/* ---------------- 行情刷新（腾讯批量报价） ---------------- */
async function fetchQuotes(codes) {
  const out = {};
  const chunks = [];
  for (let i = 0; i < codes.length; i += 50) chunks.push(codes.slice(i, i + 50));
  for (const ch of chunks) {
    const q = ch.map((c) => (/^[659]/.test(c) ? "sh" : "sz") + c).join(",");
    const res = await fetch("https://qt.gtimg.cn/q=" + q, { headers: { Referer: "https://gu.qq.com/" } });
    const text = await res.text();
    for (const line of text.split(";")) {
      const m = line.match(/v_(sh|sz|bj)(\d{6})="([^"]*)"/);
      if (!m) continue;
      const f = m[3].split("~");
      const price = Number(f[3]);
      if (Number.isFinite(price) && price > 0) out[m[2]] = price;
    }
  }
  return out;
}

function applyQuotes(dir, quotes) {
  let updated = 0;
  const stamp = today();
  for (const name of ["all", "cashcow"]) {
    const rows = readPool(dir, name);
    for (const r of rows) {
      const p = quotes[r.code];
      if (!Number.isFinite(p) || !isNum(r.price) || !isNum(r.pb) || !isNum(r.divYield) || r.pb <= 0) continue;
      const bps = r.price / r.pb;
      const dps = (r.price * r.divYield) / 100;
      const pb = p / bps;
      const dy = dps / p * 100;
      const ratio = dy > 0 ? pb / dy : Infinity;
      r.price = Math.round(p * 100) / 100;
      r.pb = Math.round(pb * 100) / 100;
      r.divYield = Math.round(dy * 100) / 100;
      r.ratio = Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null;
      if (Number.isFinite(ratio) && ratio > 0) {
        r.ratio1Price = Math.round(p * Math.sqrt(1 / ratio) * 100) / 100;
        r.ratio03Price = Math.round(p * Math.sqrt(0.3 / ratio) * 100) / 100;
      }
      updated += 1;
    }
    writePool(dir, rows, name);
  }
  return { updated, stamp };
}




/* ---------------- 新浪全市场列表（价格/PB/市值，免东财限流） ---------------- */
async function fetchSinaUniverse() {
  const rows = [];
  for (let page = 1; page <= 60; page += 1) {
    let arr = null;
    for (let attempt = 0; attempt < 3 && !arr; attempt += 1) {
      try {
        const u = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page`;
        const res = await fetch(u, { headers: { Referer: "https://finance.sina.com.cn/", "User-Agent": "Mozilla/5.0" } });
        const t = await res.text();
        arr = JSON.parse(t);
      } catch (e) { await sleep(600 * (attempt + 1)); }
    }
    if (!arr || !arr.length) break;
    rows.push(...arr);
    if (arr.length < 100) break;
    await sleep(250);
  }
  return rows;
}

function mapSina(rows, asof) {
  const out = [];
  for (const r of rows) {
    const code = String(r.code || "");
    if (!/^\d{6}$/.test(code)) continue;
    const price = Number(r.trade);
    const mcap = Number(r.mktcap) / 1e4;
    const pb = Number(r.pb);
    out.push({
      code, name: String(r.name || ""), price,
      mcap: Number.isFinite(mcap) ? Math.round(mcap * 10) / 10 : null,
      pb: Number.isFinite(pb) ? Math.round(pb * 100) / 100 : null,
      roeLatest: null, revYoy: null, netYoy: null, gm: null,
      industry: "", region: "", listingYears: null, asof,
    });
  }
  return out;
}

/* ---------------- 通达信本地价格 + 手工观察名单 ---------------- */
function tdxPrices() {
  const roots = ["C:\\goldsun\\vipdoc\\sh\\lday", "C:\\goldsun\\vipdoc\\sz\\lday", "C:\\goldsun\\vipdoc\\bj\\lday"];
  const out = {};
  for (const root of roots) {
    let files = [];
    try { files = readdirSync(root); } catch { continue; }
    for (const f of files) {
      if (!/\.day$/i.test(f)) continue;
      const code = f.slice(2, 8);
      if (!/^\d{6}$/.test(code)) continue;
      try {
        const buf = readFileSync(path.join(root, f));
        if (buf.length < 32) continue;
        const base = buf.length - 32;
        const dnum = buf.readInt32LE(base);
        const dt = new Date(Math.floor(dnum / 10000), Math.floor((dnum % 10000) / 100) - 1, dnum % 100);
        if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) continue;
        if (Date.now() - dt.getTime() > 7 * 24 * 3600 * 1000) continue;
        const close = buf.readInt32LE(base + 16) / 100;
        if (Number.isFinite(close) && close > 0) out[code] = close;
      } catch {}
    }
  }
  return out;
}

async function fetchByCodes(codes) {
  const out = {};
  for (let i = 0; i < codes.length; i += 50) {
    const chunk = codes.slice(i, i + 50);
    const secids = chunk.map((c) => (/^[659]/.test(c) && !/^920/.test(c) ? "1." : "0.") + c).join(",");
    const u = `https://82.push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&secids=${secids}&fields=${UNIVERSE_FIELDS}&ut=bd1d9ddb04089700cf9c27f6f7426281`;
    try {
      const res = await fetch(u, { headers: { Referer: "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0" } });
      const js = await res.json();
      for (const r of (js.data || {}).diff || []) {
        const c = String(r.f12 || "");
        if (/^\d{6}$/.test(c)) out[c] = r;
      }
    } catch {}
    await sleep(400);
  }
  return out;
}

function readWatchlist(dir) {
  try {
    const f = path.join(dir, "watchlist.json");
    if (!existsSync(f)) return [];
    const j = JSON.parse(readFileSync(f, "utf8"));
    return Array.isArray(j) ? j : j.codes || [];
  } catch { return []; }
}

/* ---------------- 全市场/宽基重扫（多源分区 + 抽检） ---------------- */
const UNIVERSE_FIELDS = "f12,f14,f2,f20,f23,f26,f37,f41,f46,f49,f100,f102";
const BOARDS = ["BK0500", "BK0700", "BK0800", "BK0611"];
const HOSTS = ["https://82.push2.eastmoney.com", "https://push2.eastmoney.com"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchList(fsExpr) {
  const out = [];
  let page = 1;
  while (page <= 30) {
    let js = null;
    for (let attempt = 0; attempt < 3 && !js; attempt += 1) {
      const host = HOSTS[(page + attempt) % HOSTS.length];
      try {
        const u = `${host}/api/qt/clist/get?pn=${page}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(fsExpr)}&fields=${UNIVERSE_FIELDS}&ut=bd1d9ddb04089700cf9c27f6f7426281`;
        const res = await fetch(u, { headers: { Referer: "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0" } });
        js = await res.json();
      } catch (e) {
        await sleep(700 * (attempt + 1));
      }
    }
    if (!js) break;
    const d = js.data || {};
    const diff = d.diff || [];
    if (!diff.length) break;
    out.push(...diff);
    const total = d.total || 0;
    page += 1;
    if (page * 100 > total) break;
    await sleep(900);
  }
  return out;
}

async function fetchUniverse(mode = "index") {
  const seen = new Set();
  const rows = [];
  const groups = mode === "all"
    ? ["m:1+t:2,m:1+t:23", "m:0+t:6,m:0+t:80", "m:0+t:81+s:2048"]
    : BOARDS.map((b) => "b:" + b);
  for (const g of groups) {
    let part = [];
    try { part = await fetchList(g); } catch (e) { part = []; }
    for (const r of part) {
      const c = String(r.f12 || "");
      if (!/^\d{6}$/.test(c) || seen.has(c)) continue;
      seen.add(c);
      rows.push(r);
    }
  }
  return { total: rows.length, rows };
}

function mapUniverse(diff, asof) {
  const out = [];
  for (const r of diff) {
    const code = String(r.f12 || "");
    if (!/^\d{6}$/.test(code)) continue;
    const name = String(r.f14 || "");
    const price = Number(r.f2);
    const mcap = Number(r.f20) / 1e8;
    const pb = Number(r.f23);
    const listNum = Number(r.f26);
    let years = NaN;
    if (Number.isFinite(listNum) && listNum > 19000000) {
      const y = Math.floor(listNum / 10000), m = Math.floor((listNum % 10000) / 100), d = listNum % 100;
      const dt = new Date(y, m - 1, d);
      years = (Date.now() - dt.getTime()) / (365.25 * 24 * 3600 * 1000);
    }
    out.push({
      code, name, price,
      mcap: Math.round(mcap * 10) / 10,
      pb: Number.isFinite(pb) ? Math.round(pb * 100) / 100 : null,
      roeLatest: Number(r.f37),
      revYoy: Number(r.f41),
      netYoy: Number(r.f46),
      gm: Number(r.f49),
      industry: String(r.f100 || ""),
      region: String(r.f102 || "").replace(/板块$/, ""),
      listingYears: Number.isFinite(years) ? Math.round(years * 10) / 10 : null,
      asof,
    });
  }
  return out;
}

function snapshotDir(dir) {
  const d = path.join(dir, "snapshots");
  mkdirSync(d, { recursive: true });
  return d;
}

function writeUniverseSnapshot(dir, asof, rows) {
  const d = snapshotDir(dir);
  const file = path.join(d, `universe-${asof}.json`);
  let all = rows;
  if (existsSync(file)) {
    try {
      const old = JSON.parse(readFileSync(file, "utf8")).rows || [];
      const map = new Map(old.map((r) => [r.code, r]));
      for (const r of rows) map.set(r.code, r);
      all = [...map.values()];
    } catch {}
  }
  writeFileSync(file, JSON.stringify({ asof, count: all.length, rows: all }), "utf8");
  writeFileSync(path.join(d, "universe-latest.json"), JSON.stringify({ asof, count: all.length }), "utf8");
  const files = readdirSync(d).filter((f) => /^universe-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  while (files.length > 15) {
    try { unlinkSync(path.join(d, files.shift())); } catch {}
  }
  return { file, rows: all };
}

function latestSnapshot(dir) {
  try {
    const d = snapshotDir(dir);
    const files = readdirSync(d).filter((f) => /^universe-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    if (!files.length) return null;
    const f = files[files.length - 1];
    const j = JSON.parse(readFileSync(path.join(d, f), "utf8"));
    const ageDays = (Date.now() - new Date(j.asof).getTime()) / (24 * 3600 * 1000);
    return { file: path.join(d, f), asof: j.asof, count: j.count, rows: j.rows, ageDays };
  } catch { return null; }
}

let rescanState = { status: "idle", text: "", at: 0 };

function recentQuarters(n) {
  const out = [];
  const now = new Date();
  for (let y = now.getFullYear(); y >= now.getFullYear() - 3 && out.length < n; y -= 1) {
    for (const md of [[11, 31], [8, 30], [5, 30], [2, 31]]) {
      const dt = new Date(y, md[0], md[1]);
      if (dt <= now) out.push(dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0"));
      if (out.length >= n) break;
    }
  }
  return out.slice(0, n);
}

function latestAnnualYear() {
  const d = new Date();
  const y = d.getFullYear();
  return (d.getMonth() > 3 || (d.getMonth() === 3 && d.getDate() >= 30)) ? y - 1 : y - 2;
}

function rescan(dir, opts = {}) {
  const mode = opts.mode === "all" ? "all" : opts.mode === "sina" ? "sina" : "index";
  const staleDays = Number.isFinite(opts.staleDays) ? opts.staleDays : 7;
  const mcapMin = Number.isFinite(opts.mcapMin) ? opts.mcapMin : 50;
  const listingMin = Number.isFinite(opts.listingMin) ? opts.listingMin : 3;
  const snap = latestSnapshot(dir);
  const useCache = !opts.force && snap && snap.ageDays <= staleDays;
  const asof = today();
  const load = useCache
    ? Promise.resolve({ total: snap.count, rows: null })
    : mode === "sina"
      ? fetchSinaUniverse().then((rows) => ({ total: rows.length, rows }))
      : fetchUniverse(mode).then(({ total, rows }) => ({ total, rows }));
  return load.then(async ({ total, rows }) => {
    const mapped = rows ? (mode === "sina" ? mapSina(rows, asof) : mapUniverse(rows, asof)) : snap.rows;
    const merged = writeUniverseSnapshot(dir, asof, mapped);
    const all = merged.rows;

    // 通达信本地最新价（7 天内）
    try {
      const tdx = tdxPrices();
      for (const r of all) {
        if (tdx[r.code]) { r.price = Math.round(tdx[r.code] * 100) / 100; r.priceSrc = "tdx"; }
      }
    } catch {}

    // 观察名单（缺失的用 ulist 补齐）
    const watch = readWatchlist(dir);
    if (watch.length) {
      const missing = watch.filter((c) => !all.some((r) => r.code === c));
      if (missing.length) {
        const extra = await fetchByCodes(missing);
        for (const c of missing) {
          const r = extra[c];
          if (!r) continue;
          all.push({
            code: c, name: r.f14, price: Number(r.f2), mcap: Math.round((Number(r.f20) / 1e8) * 10) / 10,
            pb: Number(r.f23), roeLatest: Number(r.f37), revYoy: Number(r.f41), netYoy: Number(r.f46),
            gm: Number(r.f49), industry: r.f100, region: String(r.f102 || "").replace(/板块$/, ""),
            listingYears: null, asof, watch: true,
          });
        }
      }
      for (const r of all) if (watch.includes(r.code)) r.watch = true;
    }

    // 地区补全只在快照本身缺字段时做（已有地区就不再联网；纯本地重筛不联网）
    try {
      const needR = all.filter((r) => !r.region && r.mcap >= mcapMin);
      const haveAny = all.some((r) => r.region);
      if (needR.length && !haveAny) {
        const ex = await fetchByCodes(needR.map((r) => r.code));
        for (const r of needR) {
          const e = ex[r.code];
          if (e && e.f102) r.region = String(e.f102).replace(/板块$/, "");
        }
      }
    } catch {}

    // 批量财务（2021-2025 年报；文件缓存，缺年才下载）
    try {
      const fins = {};
      let latest = null;
      const finYears = [];
      for (let i = 4; i >= 0; i -= 1) finYears.push(latestAnnualYear() - i);
      for (const y of finYears) {
        const fp = path.join(dir, "snapshots", `fin-${y}.json`);
        if (!existsSync(fp)) continue;
        const fd = JSON.parse(readFileSync(fp, "utf8")).data || {};
        const q4p = path.join(dir, "snapshots", `fin-q-${y}-12-31.json`);
        if (existsSync(q4p)) {
          const q4d = JSON.parse(readFileSync(q4p, "utf8")).data || {};
          for (const c of Object.keys(q4d)) {
            const a = fd[c] || (fd[c] = {});
            for (const k of ["eps", "cfps", "roe", "bps", "gm", "netYoy", "revYoy", "industry"]) {
              if ((a[k] == null || a[k] === "") && q4d[c][k] != null) a[k] = q4d[c][k];
            }
          }
        }
        fins[y] = fd;
        latest = fins[y];
      }
      let listing = {};
      try { listing = JSON.parse(readFileSync(path.join(dir, "snapshots", "listing.json"), "utf8")).data || {}; } catch {}
      if (latest) {
        for (const r of all) {
          const f = latest[r.code];
          if (listing[r.code] != null) r.listingYears = listing[r.code];
          if (f) {
            if (f.roe != null) r.roeAnnual = Number(f.roe);
            if (r.roeLatest == null && f.roe != null) r.roeLatest = Number(f.roe);
            if (r.gm == null && f.gm != null) r.gm = Number(f.gm);
            if (r.netYoy == null && f.netYoy != null) r.netYoy = Number(f.netYoy);
            if (r.revYoy == null && f.revYoy != null) r.revYoy = Number(f.revYoy);
            if (!r.industry && f.industry) r.industry = f.industry;
            {
              const fy = fins[finYears[finYears.length - 1]];
              const f3 = fy && fy[r.code];
              if (f3 && f3.eps && f3.cfps) {
                const eps = Number(f3.eps), cfps = Number(f3.cfps);
                r.cfoNp = (Number.isFinite(eps) && eps > 0 && Number.isFinite(cfps)) ? Math.round((cfps / eps) * 100) / 100 : null;
              } else {
                r.cfoNp = null; // 不允许静默回退到上一年
              }
            }
          }
          const roes = [];
          for (const y of finYears) {
            const fy = fins[y];
            const f2 = fy && fy[r.code];
            if (f2 && f2.roe != null && Number.isFinite(Number(f2.roe))) roes.push(Number(f2.roe));
          }
          if (roes.length >= 3) r.roe5 = Math.round((roes.reduce((a, b) => a + b, 0) / roes.length) * 10) / 10;
          const gms = [];
          const revs = [];
          for (const y of finYears) {
            const fy = fins[y];
            const f2 = fy && fy[r.code];
            if (!f2) continue;
            if (f2.gm != null && Number.isFinite(Number(f2.gm))) gms.push(Number(f2.gm));
            if (f2.revYoy != null && Number.isFinite(Number(f2.revYoy))) revs.push(Number(f2.revYoy));
          }
          if (gms.length >= 2) {
            const mean = gms.reduce((a, b) => a + b, 0) / gms.length;
            const v = gms.reduce((a, b) => a + (b - mean) * (b - mean), 0) / gms.length;
            r.gmStd = Math.round(Math.sqrt(v) * 100) / 100;
          }
          if (revs.length) {
            let prod = 1;
            for (const v of revs) prod *= 1 + v / 100;
            if (prod > 0) r.revCagr = Math.round((Math.pow(prod, 1 / revs.length) - 1) * 1000) / 10;
          }
        }
      }
    } catch {}

    // 最新季报（覆盖最新 ROE/毛利/净利同比）
    try {
      const qs = readdirSync(path.join(dir, "snapshots")).filter((f) => /^fin-q-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      if (qs.length) {
        const qf = JSON.parse(readFileSync(path.join(dir, "snapshots", qs[qs.length - 1]), "utf8"));
        const qd = qf.data || {};
        for (const r of all) {
          const q = qd[r.code];
          if (!q) continue;
          if (q.gm != null) r.gm = Number(q.gm);
          if (q.netYoy != null) r.netYoy = Number(q.netYoy);
          if (q.revYoy != null) r.revYoy = Number(q.revYoy);
          if (!r.industry && q.industry) r.industry = q.industry;
        }
      }
    } catch {}

    // 最新季报：TTM ROE、季度 BPS 重算 PB、细分/地区补全
    try {
      const qdir = path.join(dir, "snapshots");
      const qs = readdirSync(qdir).filter((f) => /^fin-q-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      let subregion = {};
      const srPath = path.join(qdir, "subregion.json");
      if (existsSync(srPath)) subregion = JSON.parse(readFileSync(srPath, "utf8")).data || {};
      if (qs.length) {
        const qf = JSON.parse(readFileSync(path.join(qdir, qs[qs.length - 1]), "utf8"));
        const qd = qf.data || {};
        const period = String(qf.period || "");
        const y = Number(period.slice(0, 4));
        const pqFile = path.join(qdir, "fin-q-" + (y - 1) + period.slice(4) + ".json");
        const pq = existsSync(pqFile) ? JSON.parse(readFileSync(pqFile, "utf8")).data || {} : {};
        const apFile = path.join(qdir, "fin-" + (y - 1) + ".json");
        const ap = existsSync(apFile) ? JSON.parse(readFileSync(apFile, "utf8")).data || {} : {};
        for (const r of all) {
          const sr = subregion[r.code];
          if (sr) {
            if (!r.subIndustry && sr.sub) r.subIndustry = sr.sub;
            if (!r.region && sr.region) r.region = sr.region;
          }
          const q = qd[r.code];
          if (!q) continue;
          if (q.gm != null) r.gm = Number(q.gm);
          if (q.netYoy != null) r.netYoy = Number(q.netYoy);
          if (q.revYoy != null) r.revYoy = Number(q.revYoy);
          if (q.bps > 0 && r.price) {
            r.pb = Math.round((r.price / q.bps) * 100) / 100;
            r.pbSrc = "Q";
            if (r.divYield > 0) {
              const ratio = r.pb / r.divYield;
              r.ratio = Math.round(ratio * 100) / 100;
              r.ratio1Price = Math.round(r.price * Math.sqrt(1 / ratio) * 100) / 100;
              r.ratio03Price = Math.round(r.price * Math.sqrt(0.3 / ratio) * 100) / 100;
            }
          }
          const qRoe = Number(q.roe);
          const aRoe = ap[r.code] ? Number(ap[r.code].roe) : NaN;
          const pRoe = pq[r.code] ? Number(pq[r.code].roe) : NaN;
          if (Number.isFinite(qRoe) && Number.isFinite(aRoe) && Number.isFinite(pRoe)) {
            r.ttmRoe = Math.round((qRoe + aRoe - pRoe) * 10) / 10;
            if (r.roeAnnual == null || !Number.isFinite(Number(r.roeAnnual))) r.roeAnnual = aRoe;
            r.roeLatest = r.ttmRoe;
          }
          const qBpsE = Number(q.bps), aBpsE = ap[r.code] ? Number(ap[r.code].bps) : NaN, pBpsE = pq[r.code] ? Number(pq[r.code].bps) : NaN;
          if (Number.isFinite(qRoe) && Number.isFinite(aRoe) && Number.isFinite(pRoe) && Number.isFinite(qBpsE) && Number.isFinite(aBpsE) && Number.isFinite(pBpsE)) {
            const ttmEps = (qRoe / 100) * qBpsE + (aRoe / 100) * aBpsE - (pRoe / 100) * pBpsE;
            r.epsTTM = Math.round(ttmEps * 1000) / 1000;
            r.profitTTM = ttmEps > 0;
          }
        }
      }
    } catch {}

    // TTM 股息率 + PE 分位（div-ttm.json / pehist.json）
    try {
      const sd = path.join(dir, "snapshots");
      const dt = existsSync(path.join(sd, "div-ttm.json")) ? (JSON.parse(readFileSync(path.join(sd, "div-ttm.json"), "utf8")).data || {}) : {};
      const ph = existsSync(path.join(sd, "pehist.json")) ? (JSON.parse(readFileSync(path.join(sd, "pehist.json"), "utf8")).data || {}) : {};
      const d5 = existsSync(path.join(sd, "div5.json")) ? (JSON.parse(readFileSync(path.join(sd, "div5.json"), "utf8")).data || {}) : {};
      const lm = existsSync(path.join(sd, "landmine.json")) ? (JSON.parse(readFileSync(path.join(sd, "landmine.json"), "utf8")).data || {}) : {};
      const lmp = existsSync(path.join(sd, "landmine-pdf.json")) ? (JSON.parse(readFileSync(path.join(sd, "landmine-pdf.json"), "utf8")).data || {}) : {};
      for (const r of all) {
        const dps = dt[r.code];
        if (dps > 0 && r.price > 0) r.ttmYield = Math.round((dps / r.price) * 10000) / 100;
        const pe = ph[r.code];
        if (pe) { r.pePct = pe.pct; r.pe = pe.pe; r.pePctNa = !!pe.na; r.peReason = pe.reason || ""; }
        if (d5[r.code]) { r.divGrow5 = !!d5[r.code].grow; r.div5Years = d5[r.code].years; }
        r.landmine = lm[r.code] || { score: 0, flags: [] };
        if (lmp[r.code] && lmp[r.code].flags && lmp[r.code].flags.length) {
          const b = r.landmine || { score: 0, flags: [] };
          const fl = (b.flags || []).concat(lmp[r.code].flags).slice(0, 5);
          r.landmine = { score: fl.length, flags: fl };
        }
        if (r.ttmYield > 0 && r.epsTTM > 0) r.payoutTTM = Math.round((dt[r.code] / r.epsTTM) * 100);
      }
    } catch {}

    // 批量分红（2020-2025）
    try {
      const divPath = path.join(dir, "snapshots", "div.json");
      if (existsSync(divPath)) {
        const div = JSON.parse(readFileSync(divPath, "utf8")).data || {};
        for (const r of all) {
          const d = div[r.code];
          if (!d || !d.dps || !r.price) continue;
          r.divYield = Math.round((d.dps / r.price) * 10000) / 100;
          r.divYears = d.divYears;
          if (r.pb != null && r.divYield > 0) {
            const ratio = r.pb / r.divYield;
            r.ratio = Math.round(ratio * 100) / 100;
            r.ratio1Price = Math.round(r.price * Math.sqrt(1 / ratio) * 100) / 100;
            r.ratio03Price = Math.round(r.price * Math.sqrt(0.3 / ratio) * 100) / 100;
          }
        }
      }
    } catch {}

    // PB 分位（本地日线 + 年报 BPS）与负债率
    try {
      const pbPath = path.join(dir, "snapshots", "pbhist.json");
      if (existsSync(pbPath)) {
        const pb = JSON.parse(readFileSync(pbPath, "utf8")).data || {};
        for (const r of all) {
          const p = pb[r.code];
          if (p && p.pct != null) r.pbPct = Number(p.pct);
        }
      }
      const debtPath = path.join(dir, "snapshots", `debt-${latestAnnualYear()}.json`);
      if (existsSync(debtPath)) {
        const debt = JSON.parse(readFileSync(debtPath, "utf8")).data || {};
        for (const r of all) {
          if (debt[r.code] != null) r.debt = Number(debt[r.code]);
        }
      }
    } catch {}

    // 创新药转盈标记（2025 年报扭亏，且成长/质量达标）：不按 D 处理，只作转盈观察
    try {
      const epsPair = annualEpsPair(dir);
      for (const r of all) applyInnov(r, epsPair);
    } catch {}

    // 价格刷新 + 抽检
    try {
      const q0 = await fetchQuotes(all.map((r) => r.code));
      for (const r of all) if (q0[r.code]) r.price = Math.round(q0[r.code] * 100) / 100;
    } catch {}
    let mismatched = 0, checked = 0;
    try {
      const step = Math.max(1, Math.floor(all.length / 12));
      const sample = all.filter((_, i) => i % step === 0).slice(0, 12);
      const q = await fetchQuotes(sample.map((r) => r.code));
      for (const r of sample) {
        if (q[r.code] && r.price) {
          checked += 1;
          if (Math.abs(q[r.code] - r.price) / r.price > 0.01) mismatched += 1;
        }
      }
    } catch {}

    const hard = all.filter((r) => r.mcap >= mcapMin && (r.listingYears == null || r.listingYears >= listingMin) && r.pb > 0 && !/ST|退/.test(r.name));
    const poolParams = readPoolParams(dir);
    const cand = all.filter((r) => r.watch || (r.mcap >= mcapMin && (r.listingYears == null || r.listingYears >= listingMin) && r.pb > 0 && (r.gm ?? 0) >= 20 && (r.roeLatest ?? -99) >= 3 && (r.netYoy ?? -99) > (poolParams.out.netYoyBelow ?? -80)));

    const d = snapshotDir(dir);
    const csvPath = path.join(d, `candidates-${asof}.csv`);
    const header = "代码,名称,现价,总市值亿,PB,ROE最新,营收同比,净利同比,毛利率,股息率,分红年数,PB股息比,行业,地区";
    const lines = cand.map((r) => [r.code, r.name, r.price, r.mcap, r.pb, r.roeLatest, r.revYoy, r.netYoy, r.gm, r.divYield ?? "", r.divYears ?? "", r.ratio ?? "", r.industry, r.region].join(","));
    writeFileSync(csvPath, "\uFEFF" + [header, ...lines].join("\n"), "utf8");
    const topD = indTop30Set(all);
    const scored = hard.map((r) => {
      const base = Object.assign({}, r, { roeLatest: (r.roeAnnual ?? r.roeLatest) });
      const sc = scoreRow(base);
      const total = sc.total;
      let layer = layerOf(base, total, poolParams);
      if ((layer === "可买" || layer === "该买") && !paramGate(base, poolParams)) layer = "观察";
      return { ...r, ...sc.dims, total, layer, conclusion: conclusionOf(base, total, layer), anchor: (Number(r.divYield) >= 2 ? "牛" : "长"), ...dFlags(r, topD, layer) };
    });
    const candRows = scored.map((r) => ({
      code: r.code, name: r.name, industry: r.industry, subIndustry: r.subIndustry || "", region: r.region,
      price: r.price, mcap: r.mcap, pb: r.pb, pbPct: r.pbPct ?? null, divYield: r.divYield ?? null,
      ratio: r.ratio ?? null, roe5: r.roe5 ?? null, roeLatest: r.roeLatest, cfoNp: r.cfoNp ?? null, gm: r.gm,
      netYoy: r.netYoy, revCagr: r.revCagr ?? null, gmStd: r.gmStd ?? null, divYears: r.divYears ?? null, listingYears: r.listingYears,
      debt: r.debt ?? null, ttmRoe: r.ttmRoe ?? null, roeAnnual: r.roeAnnual ?? null, pbSrc: r.pbSrc || "A", ttmYield: r.ttmYield ?? null, pePct: r.pePct ?? null, pe: r.pe ?? null, pePctNa: !!r.pePctNa, peReason: r.peReason || "", innovTurn: !!r.innovTurn, innovReason: r.innovReason || "", payoutTTM: r.payoutTTM ?? null, epsTTM: r.epsTTM ?? null, profitTTM: r.profitTTM ?? null, landmine: r.landmine ?? null, divGrow5: r.divGrow5 ?? null, div5Years: r.div5Years ?? null, indTop30: r.indTop30 ?? null, dQual: r.dQual ?? null, dBuy: r.dBuy ?? null, surv: r.surv, biz: r.biz, ret: r.ret, val: r.val, grow: r.grow,
      layer: r.layer, total: r.total, conclusion: r.conclusion, anchor: r.anchor,
      ratio1Price: r.ratio1Price ?? null, ratio03Price: r.ratio03Price ?? null,
      watch: !!r.watch,
    }));
    writePool(dir, candRows, "candidates");
    try { writeUniverseSnapshot(dir, asof, all); } catch {}
    try { rescorePools(dir); } catch {}
    const mkCsv = (name, rows) => {
      const h = "代码,名称,现价,PB,PB分位,股息率,比值,ROE5y,ROE最新,CFO/净利,毛利率,负债率,净利同比,总分,分层,结论";
      const sorted = rows.slice().sort((a, b) => String(a.industry || "").localeCompare(String(b.industry || ""), "zh") || (b.total || 0) - (a.total || 0));
      const body = sorted.map((r) => [r.code, r.name, r.price, r.pb, r.pbPct ?? "", r.divYield ?? "", r.ratio ?? "", r.roe5 ?? "", r.roeLatest ?? "", r.cfoNp ?? "", r.gm ?? "", r.debt ?? "", r.netYoy ?? "", r.total, r.layer, r.conclusion].join(","));
      const f = path.join(d, `${name}-${asof}.csv`);
      writeFileSync(f, "\uFEFF" + [h, ...body].join("\n"), "utf8");
      return f;
    };
    const cashCsv = mkCsv("candidates-cashcow", candRows.filter((r) => r.anchor === "牛"));
    const growthCsv = mkCsv("candidates-growth", candRows.filter((r) => r.anchor === "长"));
    return { total, mapped: all.length, hard: hard.length, cand: scored.filter((r) => r.layer === "可买").length, snap: merged.file, csvPath, cashCsv, growthCsv, asof, cached: useCache, mode, checked, mismatched };
  });
}


/* ---------------- 数据包更新（财务/分红/负债率，按年缓存，缺失才下载） ---------------- */
let packageState = { status: "idle", text: "", at: 0 };

async function fetchReportPages(reportName, filterExpr, pageSize = 500, maxPages = 40) {
  const out = [];
  for (let page = 1; page <= maxPages; page += 1) {
    let js = null;
    for (let attempt = 0; attempt < 3 && !js; attempt += 1) {
      try {
        const flt = encodeURIComponent(filterExpr);
        const u = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=${reportName}&columns=ALL&filter=${flt}&pageSize=${pageSize}&pageNumber=${page}`;
        const res = await fetch(u, { headers: { Referer: "https://data.eastmoney.com/", "User-Agent": "Mozilla/5.0" } });
        js = await res.json();
      } catch (e) { await sleep(1500 * (attempt + 1)); }
    }
    if (!js) break;
    const res = js.result || {};
    const rows = res.data || [];
    if (!rows.length) break;
    out.push(...rows);
    const pages = res.pages || 1;
    if (page >= pages) break;
    await sleep(700);
  }
  return out;
}

async function runPackage(dir) {
  const snapDir = path.join(dir, "snapshots");
  mkdirSync(snapDir, { recursive: true });
  packageState = { status: "running", text: "检查数据包…", at: Date.now() };
  try {
    const latest = latestAnnualYear();
    const yearList = [];
    for (let i = 4; i >= 0; i -= 1) yearList.push(latest - i);
    for (const y of yearList) {
      const f = path.join(snapDir, `fin-${y}.json`);
      if (existsSync(f)) {
        const ageDays = (Date.now() - statSync(f).mtimeMs) / 86400000;
        if (y !== latest || ageDays <= 30) continue;
      }
      packageState = { status: "running", text: `下载 ${y} 年报…`, at: Date.now() };
      const rows = await fetchReportPages("RPT_LICO_FN_CPD", `(REPORTDATE='${y}-12-31')`);
      const data = {};
      for (const d of rows) {
        const c = String(d.SECURITY_CODE || "");
        if (!/^\d{6}$/.test(c)) continue;
        data[c] = { roe: d.WEIGHTAVG_ROE, gm: d.XSMLL, revYoy: d.YSTZ, netYoy: d.SJLTZ, bps: d.BPS, eps: d.BASIC_EPS, cfps: d.MGJYXJJE, industry: String(d.BOARD_NAME || "").replace("板块", ""), notice: String(d.NOTICE_DATE || "").slice(0, 10) };
      }
      writeFileSync(f, JSON.stringify({ year: y, count: Object.keys(data).length, data }), "utf8");
    }
    for (const q of recentQuarters(6)) {
      const fq = path.join(snapDir, `fin-q-${q}.json`);
      if (existsSync(fq)) {
        const ageDays = (Date.now() - statSync(fq).mtimeMs) / 86400000;
        if (q !== recentQuarters(1)[0] || ageDays <= 30) continue;
      }
      packageState = { status: "running", text: `下载 ${q} 季报…`, at: Date.now() };
      const rowsQ = await fetchReportPages("RPT_LICO_FN_CPD", `(REPORTDATE='${q}')`);
      if (!rowsQ.length) continue;
      const dataQ = {};
      for (const d of rowsQ) {
        const c = String(d.SECURITY_CODE || "");
        if (!/^\d{6}$/.test(c)) continue;
        dataQ[c] = { roe: d.WEIGHTAVG_ROE, gm: d.XSMLL, revYoy: d.YSTZ, netYoy: d.SJLTZ, bps: d.BPS, eps: d.BASIC_EPS, cfps: d.MGJYXJJE, industry: String(d.BOARD_NAME || "").replace("板块", ""), notice: String(d.NOTICE_DATE || "").slice(0, 10) };
      }
      writeFileSync(fq, JSON.stringify({ period: q, count: Object.keys(dataQ).length, data: dataQ }), "utf8");
    }
    const divFile = path.join(snapDir, "div.json");
    const divStale = !existsSync(divFile) || (Date.now() - statSync(divFile).mtimeMs) / 86400000 > 30;
    if (divStale) {
      packageState = { status: "running", text: "下载分红…", at: Date.now() };
      const byCode = {};
      for (const y of [2020, 2021, 2022, 2023, 2024, 2025]) {
        const rows = await fetchReportPages("RPT_SHAREBONUS_DET", `(REPORT_DATE='${y}-12-31')`);
        for (const d of rows) {
          const c = String(d.SECURITY_CODE || "");
          if (!/^\d{6}$/.test(c)) continue;
          const dps = Number(d.PRETAX_BONUS_RMB || 0) / 10;
          if (!(dps > 0)) continue;
          byCode[c] = byCode[c] || {};
          byCode[c][y] = (byCode[c][y] || 0) + dps;
        }
      }
      const out = {};
      for (const [c, years] of Object.entries(byCode)) {
        const latest = Math.max(...Object.keys(years).map(Number));
        out[c] = { dps: Math.round((years[latest] || 0) * 10000) / 10000, year: latest, divYears: Object.keys(years).length };
      }
      writeFileSync(divFile, JSON.stringify({ count: Object.keys(out).length, data: out }), "utf8");
    }
    const debtFile = path.join(snapDir, `debt-${latest}.json`);
    if (!existsSync(debtFile)) {
      packageState = { status: "running", text: "下载负债率…", at: Date.now() };
      const rows = await fetchReportPages("RPT_DMSK_FN_BALANCE", `(REPORT_DATE='${latest}-12-31')`);
      const data = {};
      for (const d of rows) {
        const c = String(d.SECURITY_CODE || "");
        if (/^\d{6}$/.test(c) && d.DEBT_ASSET_RATIO != null) data[c] = Math.round(Number(d.DEBT_ASSET_RATIO) * 100) / 100;
      }
      writeFileSync(debtFile, JSON.stringify({ count: Object.keys(data).length, data }), "utf8");
    }
    packageState = { status: "done", text: `数据包已是最新（财务 ${yearList[0]}-${yearList[yearList.length - 1]} / 分红 / 负债率）`, at: Date.now() };
  } catch (e) {
    packageState = { status: "error", text: `数据包更新失败：${e instanceof Error ? e.message : String(e)}`, at: Date.now() };
  }
}


/* ---------------- 单票分析 / 加入研究池 / 数据体检 ---------------- */
function readJsonSafe(file, fallback) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback; } catch { return fallback; }
}

function enrichAndScore(dir, row) {
  const poolParams = readPoolParams(dir);
  const snapDir = path.join(dir, "snapshots");
  const finYears = [];
  for (let i = 4; i >= 0; i -= 1) finYears.push(latestAnnualYear() - i);
  const fins = finYears.map((y) => {
    const fd = readJsonSafe(path.join(snapDir, `fin-${y}.json`), {}).data || {};
    const q4d = readJsonSafe(path.join(snapDir, `fin-q-${y}-12-31.json`), {}).data || {};
    for (const c of Object.keys(q4d)) {
      const a = fd[c] || (fd[c] = {});
      for (const k of ["eps", "cfps", "roe", "bps", "gm", "netYoy", "revYoy", "industry"]) {
        if ((a[k] == null || a[k] === "") && q4d[c][k] != null) a[k] = q4d[c][k];
      }
    }
    return fd;
  });
  const latestFin = fins[fins.length - 1][row.code];
  const _listing = readJsonSafe(path.join(snapDir, "listing.json"), {}).data || {};
  if (_listing[row.code] != null) row.listingYears = _listing[row.code];
  if (latestFin) {
    if (latestFin.roe != null) row.roeAnnual = Number(latestFin.roe);
    if (row.roeLatest == null && latestFin.roe != null) row.roeLatest = Number(latestFin.roe);
    if (row.gm == null && latestFin.gm != null) row.gm = Number(latestFin.gm);
    if (row.netYoy == null && latestFin.netYoy != null) row.netYoy = Number(latestFin.netYoy);
    if (row.revYoy == null && latestFin.revYoy != null) row.revYoy = Number(latestFin.revYoy);
    if (!row.industry && latestFin.industry) row.industry = latestFin.industry;
    {
      const f = fins[fins.length - 1][row.code];
      row.cfoNp = (f && f.eps && f.cfps && Number(f.eps) > 0) ? Math.round((Number(f.cfps) / Number(f.eps)) * 100) / 100 : null;
    }
    const roes = [];
    const gms = [];
    const revs = [];
    for (const f of fins) {
      const x = f[row.code];
      if (!x) continue;
      if (x.roe != null && Number.isFinite(Number(x.roe))) roes.push(Number(x.roe));
      if (x.gm != null && Number.isFinite(Number(x.gm))) gms.push(Number(x.gm));
      if (x.revYoy != null && Number.isFinite(Number(x.revYoy))) revs.push(Number(x.revYoy));
    }
    if (roes.length >= 3) row.roe5 = Math.round((roes.reduce((a, b) => a + b, 0) / roes.length) * 10) / 10;
    if (gms.length >= 2) {
      const mean = gms.reduce((a, b) => a + b, 0) / gms.length;
      const v = gms.reduce((a, b) => a + (b - mean) * (b - mean), 0) / gms.length;
      row.gmStd = Math.round(Math.sqrt(v) * 100) / 100;
    }
    if (revs.length) {
      let prod = 1;
      for (const v of revs) prod *= 1 + v / 100;
      if (prod > 0) row.revCagr = Math.round((Math.pow(prod, 1 / revs.length) - 1) * 1000) / 10;
    }
  }
  // 最新季报：TTM / 季报 BPS
  const qs = readdirSync(snapDir).filter((f) => /^fin-q-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (qs.length) {
    const qf = readJsonSafe(path.join(snapDir, qs[qs.length - 1]), {});
    const q = (qf.data || {})[row.code];
    if (q) {
      if (q.bps > 0 && row.price) row.pb = Math.round((row.price / q.bps) * 100) / 100;
      if (q.gm != null) row.gm = Number(q.gm);
      if (q.netYoy != null) row.netYoy = Number(q.netYoy);
      if (q.revYoy != null) row.revYoy = Number(q.revYoy);
      const period = String(qf.period || "");
      const y = Number(period.slice(0, 4));
      const pq = readJsonSafe(path.join(snapDir, "fin-q-" + (y - 1) + period.slice(4) + ".json"), {}).data || {};
      const ap = readJsonSafe(path.join(snapDir, "fin-" + (y - 1) + ".json"), {}).data || {};
      const qr = Number(q.roe), ar = ap[row.code] ? Number(ap[row.code].roe) : NaN, pr = pq[row.code] ? Number(pq[row.code].roe) : NaN;
      if (Number.isFinite(qr) && Number.isFinite(ar) && Number.isFinite(pr)) row.ttmRoe = Math.round((qr + ar - pr) * 10) / 10;
      const qb = Number(q.bps), ab = ap[row.code] ? Number(ap[row.code].bps) : NaN, pb2 = pq[row.code] ? Number(pq[row.code].bps) : NaN;
      if (Number.isFinite(qr) && Number.isFinite(ar) && Number.isFinite(pr) && Number.isFinite(qb) && Number.isFinite(ab) && Number.isFinite(pb2)) {
        const te = (qr / 100) * qb + (ar / 100) * ab - (pr / 100) * pb2;
        row.epsTTM = Math.round(te * 1000) / 1000;
        row.profitTTM = te > 0;
      }
    }
  }
  const div = readJsonSafe(path.join(snapDir, "div.json"), {}).data || {};
  const d = div[row.code];
  if (d && d.dps && row.price) {
    row.divYield = Math.round((d.dps / row.price) * 10000) / 100;
    row.divYears = d.divYears;
  }
  const pb = readJsonSafe(path.join(snapDir, "pbhist.json"), {}).data || {};
  if (pb[row.code] && pb[row.code].pct != null) row.pbPct = Number(pb[row.code].pct);
  try {
    const dt = readJsonSafe(path.join(snapDir, "div-ttm.json"), {}).data || {};
    const ph = readJsonSafe(path.join(snapDir, "pehist.json"), {}).data || {};
    const d5 = readJsonSafe(path.join(snapDir, "div5.json"), {}).data || {};
    if (d5[row.code]) { row.divGrow5 = !!d5[row.code].grow; row.div5Years = d5[row.code].years; }
    const lm = readJsonSafe(path.join(snapDir, "landmine.json"), {}).data || {};
    row.landmine = lm[row.code] || { score: 0, flags: [] };
    const lmp = readJsonSafe(path.join(snapDir, "landmine-pdf.json"), {}).data || {};
    if (lmp[row.code] && lmp[row.code].flags && lmp[row.code].flags.length) {
      const b = row.landmine || { score: 0, flags: [] };
      const fl = (b.flags || []).concat(lmp[row.code].flags).filter((f, i, a) => a.findIndex((x) => x.id === f.id && x.detail === f.detail) === i).slice(0, 5);
      row.landmine = { score: fl.length, flags: fl };
    }
    const dps = dt[row.code];
    if (dps > 0 && row.price > 0) row.ttmYield = Math.round((dps / row.price) * 10000) / 100;
    if (ph[row.code]) { row.pePct = ph[row.code].pct; row.pe = ph[row.code].pe; row.pePctNa = !!ph[row.code].na; row.peReason = ph[row.code].reason || ""; }
    if (row.ttmYield > 0 && row.epsTTM > 0 && dps) row.payoutTTM = Math.round((dps / row.epsTTM) * 100);
  } catch {}
  const debt = readJsonSafe(path.join(snapDir, `debt-${latestAnnualYear()}.json`), {}).data || {};
  if (debt[row.code] != null) row.debt = Number(debt[row.code]);
  const sr = readJsonSafe(path.join(snapDir, "subregion.json"), {}).data || {};
  if (sr[row.code]) {
    if (!row.subIndustry) row.subIndustry = sr[row.code].sub || "";
    if (!row.region) row.region = sr[row.code].region || "";
  }
  if (row.pb != null && row.divYield > 0) {
    const ratio = row.pb / row.divYield;
    row.ratio = Math.round(ratio * 100) / 100;
    row.ratio1Price = Math.round(row.price * Math.sqrt(1 / ratio) * 100) / 100;
    row.ratio03Price = Math.round(row.price * Math.sqrt(0.3 / ratio) * 100) / 100;
  }
  applyInnov(row, annualEpsPair(dir));
  const base = Object.assign({}, row, { roeLatest: (row.roeAnnual ?? row.roeLatest) });
  const sc = scoreRow(base);
  const total = sc.total;
  let layer = layerOf(base, total, poolParams);
  if ((layer === "可买" || layer === "该买") && !paramGate(base, poolParams)) layer = "观察";
  return { ...row, ...sc.dims, total, layer, conclusion: conclusionOf(base, total, layer), anchor: (Number(row.divYield) >= 2 ? "牛" : "长") };
}

async function analyzeCode(dir, code) {
  const c = String(code || "").replace(/\D/g, "").padStart(6, "0");
  if (!/^\d{6}$/.test(c)) throw new Error("代码需 6 位数字");
  let row = readPool(dir, "union").find((r) => r.code === c) || null;
  if (!row) {
    const ex = await fetchByCodes([c]);
    const r = ex[c];
    if (!r) throw new Error("取不到 " + c + " 的行情");
    row = {
      code: c, name: r.f14, price: Number(r.f2), mcap: Math.round((Number(r.f20) / 1e8) * 10) / 10,
      pb: Number(r.f23), roeLatest: Number(r.f37), revYoy: Number(r.f41), netYoy: Number(r.f46),
      gm: Number(r.f49), industry: r.f100, region: String(r.f102 || "").replace(/板块$/, ""), listingYears: null,
    };
  }
  const out = enrichAndScore(dir, Object.assign({}, row));
  try { out.holders = await fetchHolders(dir, c); } catch {}
  return out;
}

function dataReport(dir) {
  const snapDir = path.join(dir, "snapshots");
  const snap = latestSnapshot(dir);
  const rows = snap ? snap.rows : [];
  const n = rows.length || 1;
  const pct = (k) => Math.round((rows.filter((r) => r[k] != null && r[k] !== "").length / n) * 1000) / 10;
  const statDate = (f) => { try { return new Date(statSync(f).mtimeMs).toISOString().slice(0, 10); } catch { return ""; } };
  const finYears = [];
  for (let i = 4; i >= 0; i -= 1) finYears.push(latestAnnualYear() - i);
  const files = [];
  for (const y of finYears) {
    const f = path.join(snapDir, `fin-${y}.json`);
    files.push({ name: `年报 ${y}`, date: existsSync(f) ? statDate(f) : "" });
  }
  const qs = readdirSync(snapDir).filter((f) => /^fin-q-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  for (const q of qs.slice(-2)) files.push({ name: "季报 " + q.slice(6, 16), date: statDate(path.join(snapDir, q)) });
  for (const [name, f] of [["分红", "div.json"], ["PB 分位", "pbhist.json"], ["细分/地区", "subregion.json"], ["负债率 " + latestAnnualYear(), "debt-" + latestAnnualYear() + ".json"]]) {
    const fp = path.join(snapDir, f);
    files.push({ name, date: existsSync(fp) ? statDate(fp) : "" });
  }
  return { asof: snap ? snap.asof : "", rows: rows.length, coverage: { price: pct("price"), pb: pct("pb"), roeLatest: pct("roeLatest"), gm: pct("gm"), netYoy: pct("netYoy"), divYield: pct("divYield"), pbPct: pct("pbPct"), debt: pct("debt"), region: pct("region"), subIndustry: pct("subIndustry") }, files };
}


/* ---------------- 补数据缺口 ---------------- */
let fillState = { status: "idle", text: "", done: 0, total: 0, at: 0 };

async function runFill(dir) {
  const snap = latestSnapshot(dir);
  if (!snap) { fillState = { status: "error", text: "没有快照", done: 0, total: 0, at: Date.now() }; return; }
  const rows = snap.rows;
  const need = rows.filter((r) => !r.region);
  fillState = { status: "running", text: "补地区…", done: 0, total: need.length, at: Date.now() };
  let filled = 0;
  for (let i = 0; i < need.length; i += 50) {
    const chunk = need.slice(i, i + 50);
    try {
      const ex = await fetchByCodes(chunk.map((r) => r.code));
      for (const r of chunk) {
        const e = ex[r.code];
        if (e && e.f102) { r.region = String(e.f102).replace(/板块$/, ""); filled += 1; }
      }
    } catch (e) { /* 单批失败跳过 */ }
    fillState = { status: "running", text: "已补 " + filled + "/" + need.length, done: i + 50, total: need.length, at: Date.now() };
    await sleep(400);
  }
  writeUniverseSnapshot(dir, snap.asof, rows);
  fillState = { status: "done", text: "补齐完成：地区 " + filled + " 条", done: need.length, total: need.length, at: Date.now() };
}


/* ---------------- 池子参数（宿主持久化 + 全量筛选） ---------------- */
const DEFAULT_POOL_PARAMS = {
  cash: { divYield: 2, divYears: 3, pbPct: 60, roe5: 8, roeLatest: 5, cfoNp: 0.8, gm: 20, debt: 70, listingYears: 3, ttmYieldMin: 0, pePctMax: 0, payoutMax: 0, payoutMin: 0 },
  growth: { revCagr: 15, gm: 25, pbPct: 60, pePctMax: 0 },
  out: { roeLatest: 3, pbPct: 85, ratio: 3, divYieldMin: 0, pePctMax: 0, netYoyBelow: -80 },
};

function readPoolParams(dir) {
  const f = path.join(dir, "params.json");
  try {
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, "utf8"));
      return { cash: Object.assign({}, DEFAULT_POOL_PARAMS.cash, d.cash || {}), growth: Object.assign({}, DEFAULT_POOL_PARAMS.growth, d.growth || {}), out: Object.assign({}, DEFAULT_POOL_PARAMS.out, d.out || {}) };
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_POOL_PARAMS));
}

function paramGate(r, p) {
  const fin = /银行|保险|证券|金融/.test(String(r.industry || ""));
  // 数据缺失不允许通过入池闸门（避免“没数据所以没触发”）
  if (r.pbPct == null || r.roeLatest == null || r.listingYears == null) return false;
  // 创新药转盈（无股息）：没有 ratio 是正常现象，不能用“比值缺失”把它挡回观察
  const innovNoDiv = !!r.innovTurn && !(Number(r.divYield) >= 2);
  if (!innovNoDiv && r.ratio == null) return false;
  if (p.out.divYieldMin > 0 && (r.divYield == null || Number(r.divYield) < Number(p.out.divYieldMin))) return false;
  if (r.roeLatest != null && Number(r.roeLatest) < Number(p.out.roeLatest)) return false;
  if (r.pbPct != null && r.ratio != null && Number(r.pbPct) > Number(p.out.pbPct) && Number(r.ratio) > Number(p.out.ratio)) return false;
  if ((p.out.pePctMax || 0) > 0 && r.pbPct != null && r.pePct != null && Number(r.pbPct) > Number(p.out.pbPct) && Number(r.pePct) > Number(p.out.pePctMax)) return false;
  const cash = Number(r.divYield) >= 2;
  if (cash) {
    const c = p.cash;
    if (r.divYield != null && Number(r.divYield) < Number(c.divYield)) return false;
    if (r.divYears != null && Number(r.divYears) < Number(c.divYears)) return false;
    if (r.pbPct != null && Number(r.pbPct) > Number(c.pbPct)) return false;
    if (r.roe5 == null || Number(r.roe5) < Number(c.roe5)) return false;
    if (Number(r.roeLatest) < Number(c.roeLatest)) return false;
    if ((c.ttmYieldMin || 0) > 0 && (r.ttmYield == null || Number(r.ttmYield) < Number(c.ttmYieldMin))) return false;
    if ((c.pePctMax || 0) > 0 && r.pePct != null && Number(r.pePct) > Number(c.pePctMax)) return false;
    if ((c.payoutMax || 0) > 0 && r.payoutTTM != null && Number(r.payoutTTM) > Number(c.payoutMax)) return false;
    if ((c.payoutMin || 0) > 0 && r.payoutTTM != null && Number(r.payoutTTM) < Number(c.payoutMin)) return false;
    if (r.cfoNp == null || Number(r.cfoNp) < Number(c.cfoNp)) return false;
    if (!fin && (r.gm == null || Number(r.gm) < Number(c.gm))) return false;
    if (!fin && (r.debt == null || Number(r.debt) >= Number(c.debt))) return false;
    if (r.listingYears != null && Number(r.listingYears) < Number(c.listingYears)) return false;
  } else {
    const g = p.growth;
    if (r.revCagr == null || Number(r.revCagr) < Number(g.revCagr)) return false;
    if (r.gm == null || Number(r.gm) < Number(g.gm)) return false;
    const pbCap = r.innovTurn ? Math.max(Number(g.pbPct) || 60, 80) : Number(g.pbPct) || 60;
    if (r.pbPct != null && Number(r.pbPct) > pbCap) return false;
    if ((g.pePctMax || 0) > 0 && r.pePct != null && Number(r.pePct) > Number(g.pePctMax)) return false;
  }
  return true;
}


/* ---------------- 最终名单（工作台内查看/导出） ---------------- */
function finalList(dir, limitCow = 10, limitGrow = 10) {
  const rows = readPool(dir, "candidates").filter((r) => r.layer === "该买");
  const researchRows = readPool(dir, "all").filter((r) => r.layer === "该买" && Number(r.divYield) < 2)
    .slice().sort((a, b) => ((a.pbPct ?? 9e9) - (b.pbPct ?? 9e9)) || ((a.ratio ?? 9e9) - (b.ratio ?? 9e9))).slice(0, limitGrow);
  const pick = (anchor, limit, cap) => {
    const pool = rows.filter((r) => r.anchor === anchor).slice().sort((a, b) => ((b.total || 0) - (a.total || 0)) || ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)));
    const used = {};
    const out = [];
    for (const r of pool) {
      const ind = r.industry || "其他";
      if ((used[ind] || 0) >= cap) continue;
      used[ind] = (used[ind] || 0) + 1;
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  };
  let snapAsof = today(), snapshotRows = 0;
  try { const sn = latestSnapshot(dir); if (sn) { snapAsof = sn.asof; snapshotRows = (sn.rows || []).length; } } catch {}
  let metricAsof = "";
  try { const lm = readJsonSafe(path.join(snapshotDir(dir), "landmine.json"), {}); metricAsof = lm.asof || ""; } catch {}
  const dRows = rows.filter((r) => r.dBuy === true).slice().sort((a, b) => ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)) || ((b.total || 0) - (a.total || 0))).slice(0, 10);
  const eRows = rows.filter((r) => r.dBuy === true).slice().sort((a, b) => ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)) || ((b.total || 0) - (a.total || 0))).slice(0, 10);
  const cowRows = rows.filter((r) => Number(r.divYield) >= 2).slice().sort((a, b) => ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)) || ((b.total || 0) - (a.total || 0))).slice(0, limitCow);
  return { cow: cowRows, grow: researchRows, d: dRows, e: eRows, asof: snapAsof, generatedAt: new Date().toISOString(), canned: rows.length, snapshotRows, metricAsof };
}

/* ---------------- xls 单元格格式化 ---------------- */
function xlsEsc(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
}
function xlsCells(values, fmts) {
  return values.map((v, i) => {
    const e = xlsEsc(v);
    const f = fmts[i] || "";
    if (f === "t") return "<td style=\"mso-number-format:'\\@'\">" + e + "</td>";
    if (f === "p") return "<td style=\"mso-number-format:'0.0\\%'\">" + e + "</td>";
    if (f === "i") return "<td style=\"mso-number-format:'0'\">" + e + "</td>";
    if (f === "n") return "<td style=\"mso-number-format:'0.00'\">" + e + "</td>";
    return "<td>" + e + "</td>";
  }).join("");
}

const FINAL_FMTS = ["t", "t", "t", "t", "t", "n", "n", "p", "p", "n", "n", "i", "n", "n", "t"];
const BASKET_FMTS = ["t", "t", "t", "t", "t", "t", "n", "n", "p", "p", "n", "i", "t"];

function exportFinal(dir, list) {
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const cols = ["代码", "名称", "行业", "细分", "地区", "现价", "PB", "PB分位", "股息率", "比值", "ROE5y", "总分", "一档价", "重仓价", "结论"];
  const rowHtml = (r) => "<tr>" + xlsCells([r.code, r.name, r.industry, r.subIndustry, r.region, r.price, r.pb, r.pbPct, r.divYield, r.ratio, r.roe5, r.total, r.ratio1Price, r.ratio03Price, r.conclusion], FINAL_FMTS) + "</tr>";
  const html = "<html><head><meta charset='utf-8'></head><body><h3>现金牛 " + list.cow.length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + list.cow.map(rowHtml).join("") + "</table><h3>A 研究池（成长） " + list.grow.length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + list.grow.map(rowHtml).join("") + "</table><h3>D 龙头该买 " + (list.d || []).length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + (list.d || []).map(rowHtml).join("") + "</table><h3>E 进取·D-aggr " + (list.e || []).length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + (list.e || []).map(rowHtml).join("") + "</table></body></html>";
  const outDir = path.join(dir, "export");
  mkdirSync(outDir, { recursive: true });
  const f = path.join(outDir, "最终名单-" + today() + ".xls");
  writeFileSync(f, "\uFEFF" + html, "utf8");
  return f;
}


/* ---------------- 选股篮（跨池、跨会话） ---------------- */
function readBasket(dir) {
  try {
    const f = path.join(dir, "selected.json");
    if (!existsSync(f)) return [];
    const d = JSON.parse(readFileSync(f, "utf8"));
    if (Array.isArray(d.items)) return d.items;
    if (Array.isArray(d.codes)) return d.codes.map((c) => ({ code: c, source: "未标注", at: "" }));
    return [];
  } catch { return []; }
}
function writeBasket(dir, items) {
  writeFileSync(path.join(dir, "selected.json"), JSON.stringify({ items }), "utf8");
}
function basketToggle(dir, code, source, name, group) {
  const items = readBasket(dir);
  const i = items.findIndex((x) => x.code === code);
  if (i >= 0) items.splice(i, 1);
  else items.push({ code, source: source || "未标注", name: name || "", group: group || "", at: new Date().toISOString().slice(0, 10) });
  writeBasket(dir, items);
  return items;
}

/* ---------------- 慢扫全市场（3 秒/页，带重试） ---------------- */
let slowScanState = { status: "idle", text: "", count: 0, page: 0, at: 0 };

async function runSlowScan(dir) {
  const started = Date.now();
  const progFile = path.join(dir, "slowscan-progress.json");
  let rows = [];
  let startPage = 1;
  let retries = 0;
  try {
    if (existsSync(progFile)) {
      const pr = JSON.parse(readFileSync(progFile, "utf8"));
      if (pr && pr.page >= 1 && Date.now() - (pr.at || 0) < 3 * 3600 * 1000) {
        rows = pr.rows || [];
        startPage = pr.page + 1;
        retries = pr.retries || 0;
      }
    }
  } catch {}
  slowScanState = { status: "running", text: "慢扫中…", count: rows.length, page: startPage - 1, at: started, started, retries, failed: 0, pages: 0, ms: 0, eta: 0, resumed: startPage > 1 };
  let failed = 0;
  let pages = startPage - 1;
  const totalPages = 56;
  for (let page = startPage; page <= 60; page += 1) {
    let arr = null;
    for (let attempt = 0; attempt < 3 && !arr; attempt += 1) {
      try {
        const u = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=" + page + "&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page";
        const res = await fetch(u, { headers: { Referer: "https://finance.sina.com.cn/", "User-Agent": "Mozilla/5.0" } });
        arr = JSON.parse(await res.text());
      } catch (e) {
        retries += 1;
        await sleep(1200 * (attempt + 1));
      }
    }
    if (!arr || !arr.length) { failed += 1; break; }
    rows.push(...arr);
    pages += 1;
    const elapsed = Date.now() - started;
    const avg = elapsed / Math.max(pages - (startPage - 1), 1);
    const eta = Math.max(0, Math.round((avg * (totalPages - page)) / 1000));
    slowScanState = { status: "running", text: "第 " + page + " 页", count: rows.length, page, at: Date.now(), started, retries, failed, pages, ms: elapsed, eta, resumed: startPage > 1 };
    try { writeFileSync(progFile, JSON.stringify({ at: Date.now(), page, rows, retries }), "utf8"); } catch {}
    if (arr.length < 100) break;
    await sleep(3000);
  }
  let mapped = mapSina(rows, today());
  try {
    const prev = latestSnapshot(dir);
    if (prev && prev.rows && prev.rows.length) {
      const pm = new Map(prev.rows.map((r) => [r.code, r]));
      mapped = mapped.map((r) => Object.assign({}, pm.get(r.code) || {}, r));
    }
  } catch {}
  writeUniverseSnapshot(dir, today(), mapped);
  try { writeFileSync(progFile, JSON.stringify({ at: Date.now(), page: 0, rows: [], retries, done: true }), "utf8"); } catch {}
  slowScanState = { status: "done", text: "慢扫完成：" + mapped.length + " 只 / " + pages + " 页", count: mapped.length, page: pages, at: Date.now(), started, retries, failed, pages, ms: Date.now() - started, eta: 0, resumed: startPage > 1 };
}


/* ---------------- 用当前参数给"手工池"重新打分（研究池/现金牛） ---------------- */
function rescorePools(dir) {
  const params = readPoolParams(dir);
  let snapMap = new Map();
  try {
    const latest = latestSnapshot(dir);
    if (latest) snapMap = new Map(latest.rows.map((r) => [r.code, r]));
  } catch {}
  const epsPair = annualEpsPair(dir);
  const MERGE = ["price", "pb", "pbPct", "region", "subIndustry", "industry", "pePct", "pe", "pePctNa", "peReason", "innovTurn", "innovReason", "divYield", "divYears", "ttmYield", "payoutTTM", "epsTTM", "profitTTM", "ttmRoe", "divGrow5", "div5Years", "landmine", "dQual", "dBuy", "indTop30", "ratio", "ratio1Price", "ratio03Price", "roe5", "roeLatest", "roeAnnual", "gm", "gmStd", "revCagr", "listingYears", "netYoy", "debt", "cfoNp"];
  const out = {};
  for (const name of ["all", "cashcow"]) {
    const rows = readPool(dir, name);
    if (!rows.length) { out[name] = 0; continue; }
    const next = rows.map((r) => {
      const sn = snapMap.get(r.code);
      let merged = r;
      if (sn) { merged = Object.assign({}, r); for (const k of MERGE) if (sn[k] != null) merged[k] = sn[k]; }
      else { try { merged = Object.assign({}, r, enrichAndScore(dir, Object.assign({}, r))); } catch {} }
      applyInnov(merged, epsPair);
      const base = Object.assign({}, merged, { roeLatest: (merged.roeAnnual ?? merged.roeLatest) });
      const sc = scoreRow(base);
      let layer = layerOf(base, sc.total, params);
      if ((layer === "可买" || layer === "该买") && !paramGate(base, params)) layer = "观察";
      const topD2 = indTop30Set([...snapMap.values()]);
      return Object.assign({}, merged, sc.dims, { total: sc.total, layer, conclusion: conclusionOf(base, sc.total, layer), anchor: (Number(merged.divYield) >= 2 ? "牛" : "长"), ...dFlags(base, topD2, layer) });
    });
    writePool(dir, next, name);
    out[name] = next.length;
  }
  return out;
}


/* ---------------- 导出选股篮 ---------------- */
function exportBasket(dir) {
  const items = readBasket(dir);
  const map = new Map(readPool(dir, "union").map((r) => [r.code, r]));
  const cols = ["代码", "名称", "来源", "行业", "细分", "地区", "现价", "PB", "PB分位", "股息率", "比值", "总分", "结论"];
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const rows = items.map((it) => {
    const r = map.get(it.code) || {};
    return [it.code, it.name || r.name, it.source, r.industry, r.subIndustry, r.region, r.price, r.pb, r.pbPct, r.divYield, r.ratio, r.total, r.conclusion];
  });
  const html = "<html><head><meta charset='utf-8'></head><body><h3>选股篮（" + items.length + "）</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + rows.map((r) => "<tr>" + xlsCells(r, BASKET_FMTS) + "</tr>").join("") + "</table></body></html>";
  const outDir = path.join(dir, "export");
  mkdirSync(outDir, { recursive: true });
  const d = new Date();
  const z = (n) => String(n).padStart(2, "0");
  const f = path.join(outDir, "选股篮-" + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + "-" + z(d.getHours()) + z(d.getMinutes()) + ".xls");
  writeFileSync(f, "\uFEFF" + html, "utf8");
  return f;
}


function positionsCost(dir) {
  try {
    const d = JSON.parse(readFileSync(path.join(dir, "positions.json"), "utf8"));
    return (d.positions || []).reduce((n, x) => n + Number(x.cost || 0) * Number(x.shares || 0), 0);
  } catch { return 0; }
}

/* ---------------- 执行方案（计划/档位/PDCA） ---------------- */
function readPlan(dir) {
  const f = path.join(dir, "plan.json");
  try {
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, "utf8"));
      const base = Object.assign({ capital: 100000, capCowPct: 30, capGrowPct: 12, cashFloorPct: 40, eCashFloorPct: 20, mode: "paper", items: [], holdLimits: { A: 3, B: 3, C: 2, D: 3, E: 2 }, slotCaps: { A: 20, B: 30, C: 30, D: 20, E: 40 }, allocPct: { A: 0, B: 0, D: 0, E: 100 }, indCap: 2 }, d);
      base.holdLimits = Object.assign({ A: 3, B: 3, C: 2, D: 3, E: 2 }, base.holdLimits || {});
      base.slotCaps = Object.assign({ A: 20, B: 30, C: 30, D: 20, E: 40 }, base.slotCaps || {});
      base.allocPct = Object.assign({ A: 0, B: 0, D: 0, E: 100 }, base.allocPct || {});
      if (base.indCap == null) base.indCap = 2;
      return base;
    }
  } catch {}
  return { capital: 100000, capCowPct: 30, capGrowPct: 12, cashFloorPct: 40, eCashFloorPct: 20, mode: "paper", items: [], holdLimits: { A: 3, B: 3, C: 2, D: 3, E: 2 }, slotCaps: { A: 20, B: 30, C: 30, D: 20, E: 40 }, allocPct: { A: 0, B: 0, D: 0, E: 100 }, indCap: 2 };
}
function writePlan(dir, plan) { writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan), "utf8"); }

function syncPlanFilled(dir) {
  let trades = [];
  try { trades = readTrades(dir) || []; } catch {}
  const map = new Map();
  for (const t of trades) {
    if (t.side !== "buy") continue;
    const m = /^计划-(\d)档$/.exec(String(t.note || ""));
    if (m) {
      if (!map.has(t.code)) map.set(t.code, new Set());
      map.get(t.code).add(Number(m[1]));
    }
  }
  const plan = readPlan(dir);
  let changed = false;
  for (const it of plan.items || []) {
    const nf = Array.from(map.get(it.code) || []).sort((a, b) => a - b);
    const of = (it.filled || []).slice().sort((a, b) => a - b);
    if (JSON.stringify(nf) !== JSON.stringify(of)) { it.filled = nf; changed = true; }
  }
  if (changed) writePlan(dir, plan);
}

function btRoot() {
  const roots = [path.resolve(PKG_ROOT, "..", ".."), path.resolve(PKG_ROOT, "..", "..", "..", ".."), "D:\\deepseek\\00 A股投资", process.cwd()];
  for (const b of roots) {
    if (existsSync(path.join(b, "01_研究", "散户乙复刻", "22-ABC回测", "backtest_summary.json"))) return b;
  }
  return null;
}
function btStateFile(dir) { return path.join(dir, "backtest-run.json"); }
function btPython() {
  const cands = [process.env.DSH_PYTHON, path.join(os.homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "python.exe"), "python"];
  for (const c of cands) if (c && (c === "python" || existsSync(c))) return c;
  return "python";
}
function startBacktest(dir) {
  try {
    const st = JSON.parse(readFileSync(btStateFile(dir), "utf8"));
    if (st && st.status === "running") return "running";
  } catch {}
  const root = btRoot();
  if (!root) return "no-root";
  const runner = path.join(root, "01_研究", "散户乙复刻", "源码", "run_backtest.py");
  if (!existsSync(runner)) return "no-runner";
  try { writeFileSync(btStateFile(dir), JSON.stringify({ status: "running", step: "starting", at: Date.now() }), "utf8"); } catch {}
  try {
    const child = spawn(btPython(), [runner], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return "started";
  } catch (e) { return "spawn-failed: " + String(e); }
}


function groupOfRow(dir, row) {
  if (!row) return "C";
  if (row.dBuy === true) return "D";
  let inResearch = false;
  try { inResearch = readPool(dir, "all").some((x) => x.code === row.code); } catch {}
  if (inResearch && Number(row.divYield) < 2) return "A";
  if (Number(row.divYield) >= 2) return "B";
  return "C";
}

async function annCheck(dir, code, force) {
  const c = String(code).replace(/\D/g, "").padStart(6, "0");
  const cf = path.join(dir, "anncheck-" + c + ".json");
  if (!force) {
    try {
      const j = JSON.parse(readFileSync(cf, "utf8"));
      if (Date.now() - (j.at || 0) < 7 * 86400000) return j;
    } catch {}
  }
  const out = { at: Date.now(), code: c, checked: 0, hits: [], blocker: [], warn: [], verdict: "unknown" };
  try {
    const list = [];
    for (let pi = 1; pi <= 3; pi += 1) {
      const u = "https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=100&page_index=" + pi + "&ann_type=A&client_source=web&stock_list=" + c;
      const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://data.eastmoney.com/" }, signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      const part = (j.data && j.data.list) || [];
      for (const x of part) list.push(x);
      if (part.length < 100) break;
    }
    out.checked = list.length;
    for (const x of list) {
      const title = String(x.title || "");
      const date = String(x.notice_date || "").slice(0, 10);
      let kind = "";
      if (/立案|留置/.test(title)) kind = "block";
      else if (/调查|处罚|监管措施|警示函|纪律处分|公开谴责|违规/.test(title)) kind = "warn";
      if (!kind) continue;
      const recent = date ? (Date.now() - new Date(date + "T00:00:00").getTime() <= 730 * 86400000) : false;
      const hit = { date, title, kind, recent, url: "https://data.eastmoney.com/notices/detail/" + c + "/" + String(x.art_code || "") + ".html" };
      out.hits.push(hit);
      if (kind === "block" && recent) out.blocker.push(hit);
      else out.warn.push(hit);
    }
    out.verdict = out.blocker.length ? "block" : "clear";
    out.source = "东方财富公告（近 " + list.length + " 条，标题关键词）";
  } catch (e) {
    out.verdict = "error";
    out.error = String(e && e.message || e);
  }
  try { writeFileSync(cf, JSON.stringify(out), "utf8"); } catch {}
  return out;
}

function planAlloc(dir, plan) {
  const cap = Number(plan.capital || 100000);
  const cashFloor = Number(plan.cashFloorPct ?? 40);
  const invest = cap * (1 - cashFloor / 100);
  const keys = ["A", "B", "D", "E"];
  const alloc = Object.assign({ A: 0, B: 0, D: 0, E: 100, C: 0 }, plan.allocPct || {});
  const sum = keys.reduce((t, k) => t + Math.max(0, Number(alloc[k]) || 0), 0) || 1;
  let rows = [];
  try { rows = readPool(dir, "union"); } catch {}
  const rmap = new Map((rows || []).map((r) => [r.code, r]));
  const counts = {};
  for (const it of plan.items || []) {
    const g = it.group || groupOfRow(dir, rmap.get(it.code));
    counts[g] = (counts[g] || 0) + 1;
  }
  const groups = {};
  for (const k of ["A", "B", "C", "D", "E"]) {
    const w = k === "C" ? 0 : (Math.max(0, Number(alloc[k]) || 0) / sum);
    const eFloor = Number(plan.eCashFloorPct ?? 20);
    const budget = k === "E" ? cap * (1 - eFloor / 100) * w : invest * w;
    const hl = Math.max(1, Number((plan.holdLimits || {})[k]) || 3);
    const capPct = Number((plan.slotCaps || {})[k]) || 100;
    const per = Math.max(0, Math.min(budget / hl, cap * capPct / 100));
    groups[k] = { weightPct: Math.round(w * 1000) / 10, budget: Math.round(budget), holdLimit: hl, slotCapPct: capPct, perStock: Math.round(per), selected: counts[k] || 0 };
  }
  return { capital: cap, cashFloorPct: cashFloor, investable: Math.round(invest), allocSum: Math.round(sum * 100) / 100, groups };
}

function planView(dir) {
  const plan = readPlan(dir);
  const rows = readPool(dir, "union");
  const alloc = planAlloc(dir, plan);
  const trades = (() => { try { return readTrades(dir) || []; } catch { return []; } })();
  const fmap = new Map();
  for (const t of trades) {
    if (t.side !== "buy") continue;
    const m = /^计划-(\d)档$/.exec(String(t.note || ""));
    if (m) { if (!fmap.has(t.code)) fmap.set(t.code, new Set()); fmap.get(t.code).add(Number(m[1])); }
  }
  const items = (plan.items || []).map((it) => {
    const r = rows.find((x) => x.code === it.code) || {};
    const price = Number(r.price) || 0;
    const ratio = (Number(r.pb) > 0 && Number(r.divYield) > 0) ? (Number(r.pb) / Number(r.divYield)) : (Number(r.ratio) || 0);
    const lv = price && ratio > 0 ? {
      p1: Math.round(price * Math.sqrt(1.0 / ratio) * 100) / 100,
      p2: Math.round(price * Math.sqrt(0.7 / ratio) * 100) / 100,
      p3: Math.round(price * Math.sqrt(0.3 / ratio) * 100) / 100,
    } : null;
    let stage = "";
    if (lv) stage = price <= lv.p3 ? "重仓区" : price <= lv.p2 ? "二档区" : price <= lv.p1 ? "一档区" : "等待";
    const group = it.group || (r.code ? groupOfRow(dir, r) : "C");
    const target = (alloc.groups[group] || {}).perStock || 0;
    return Object.assign({}, it, { group, target, layer: r.layer || it.layer || "", name: it.name || r.name || it.code, subIndustry: r.subIndustry || it.subIndustry || "", region: r.region || it.region || "", industry: r.industry || it.industry || "", price, ratio, lv, stage, landmine: r.landmine || null, pePct: r.pePct ?? null, pe: r.pe ?? null, pePctNa: !!r.pePctNa, peReason: r.peReason || "", innovTurn: !!r.innovTurn, innovReason: r.innovReason || "", dataMissing: missingCore(r), missingOptional: missingOptional(r), filled: Array.from(fmap.get(it.code) || []).sort((a, b) => a - b) });
  });
  return { plan, items, allocation: alloc };
}

function tdxSeries(code) {
  const c = String(code).padStart(6, "0");
  const roots = ["C:\\goldsun\\vipdoc\\sh\\lday", "C:\\goldsun\\vipdoc\\sz\\lday", "C:\\goldsun\\vipdoc\\bj\\lday"];
  const pre = /^[639]/.test(c) ? "sh" : "sz";
  const file = roots.find((r) => r.includes(pre)) + "\\" + pre + c + ".day";
  const out = new Map();
  try {
    const buf = readFileSync(file);
    for (let i = 0; i + 32 <= buf.length; i += 32) {
      const n = buf.readInt32LE(i);
      const d = String(n);
      if (d.length !== 8) continue;
      const date = d.slice(0, 4) + "-" + d.slice(4, 6) + "-" + d.slice(6, 8);
      const close = buf.readInt32LE(i + 16) / 100;
      if (close > 0) out.set(date, close);
    }
  } catch {}
  return out;
}

async function emDaily(secid, beg, end) {
  const out = new Map();
  try {
    const u = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=0&beg=${beg.replace(/-/g, "")}&end=${end.replace(/-/g, "")}&ut=fa5fd1943c7b386f172d6893dbfba10b`;
    const res = await fetch(u, { headers: { Referer: "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(9000) });
    const js = await res.json();
    for (const line of ((js.data || {}).klines || [])) {
      const p = String(line).split(",");
      const close = Number(p[2]);
      if (p[0] && close > 0) out.set(p[0], close);
    }
  } catch {}
  return out;
}

function benchTrMap() {
  const out = new Map();
  try {
    const rows = parseCsv(readFileSync(path.join(OUT_BT_DIR(), "bench-tr-2014-2026.csv"), "utf8"));
    const head = rows.shift().map((x) => String(x).trim());
    const ix = Object.fromEntries(head.map((x, i) => [x, i]));
    for (const r of rows) if (r[ix.date]) out.set(String(r[ix.date]), { div_tr: Number(r[ix.div_tr]), hs300_tr: Number(r[ix.hs300_tr]), div_price: Number(r[ix.div_price]), hs300_price: Number(r[ix.hs300_price]) });
  } catch {}
  return out;
}

async function navView(dir) {
  const plan = readPlan(dir);
  const cap = Number(plan.capital || 100000);
  const trades = readTrades(dir, 5000).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (!trades.length) return { status: "empty", asof: today(), message: "尚无成交，先在跟踪页记录模拟买入" };
  const from = String(trades[0].date).slice(0, 10);
  const to = today();
  const codes = Array.from(new Set(trades.map((t) => String(t.code).padStart(6, "0"))));
  const stockMaps = {};
  for (const c of codes) {
    const secid = (/^[695]/.test(c) ? "1." : "0.") + c;
    const em = await emDaily(secid, from, to);
    const td = tdxSeries(c);
    stockMaps[c] = new Map([...td, ...em]);
  }
  const tr = benchTrMap();
  const trDates = Array.from(tr.keys()).sort();
  const lastTrDate = trDates.length ? trDates[trDates.length - 1] : "";
  const idxFrom = lastTrDate && lastTrDate < from ? lastTrDate : from;
  const hs300 = new Map([...tdxSeries("000300"), ...(await emDaily("1.000300", idxFrom, to))]);
  const div = new Map([...tdxSeries("000922"), ...(await emDaily("1.000922", idxFrom, to))]);
  const dates = new Set(trades.map((t) => String(t.date).slice(0, 10)));
  for (const c of codes) for (const d of stockMaps[c].keys()) if (d >= from && d <= to) dates.add(d);
  for (const d of hs300.keys()) if (d >= from && d <= to) dates.add(d);
  for (const d of div.keys()) if (d >= from && d <= to) dates.add(d);
  for (const d of trDates) if (d >= from && d <= to) dates.add(d);
  const ds = Array.from(dates).filter((d) => d >= from && d <= to).sort();
  if (!ds.length) ds.push(from);
  const byDate = new Map();
  for (const t of trades) {
    const d = String(t.date).slice(0, 10);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(t);
  }
  const shares = {};
  let cash = cap;
  const portfolio = [];
  let base = null;
  const equitySeries = [], cashSeries = [];
  for (const d of ds) {
    for (const t of (byDate.get(d) || [])) {
      const code = String(t.code).padStart(6, "0");
      const qty = Number(t.shares) || 0;
      const px = Number(t.price) || 0;
      const fee = Number(t.fees) || 0;
      if (t.side === "buy") { shares[code] = (shares[code] || 0) + qty; cash -= px * qty + fee; }
      else { shares[code] = (shares[code] || 0) - qty; cash += px * qty - fee; }
    }
    let value = 0;
    for (const [c, q] of Object.entries(shares)) {
      if (!q) continue;
      const m = stockMaps[c] || new Map();
      const known = Array.from(m.keys()).filter((x) => x <= d).sort();
      const px = known.length ? m.get(known[known.length - 1]) : 0;
      value += q * px;
    }
    const eq = cash + value;
    if (base == null) base = eq || cap;
    equitySeries.push(eq); cashSeries.push(cash);
    portfolio.push(eq / base);
  }
  const last = (m, d) => { const a = Array.from(m.keys()).filter((x) => x <= d).sort(); return a.length ? m.get(a[a.length - 1]) : null; };
  const trLast = lastTrDate ? tr.get(lastTrDate) : null;
  const trAt = (which, priceMap) => (d) => {
    const row = tr.get(d);
    if (row && Number(row[which]) > 0) return Number(row[which]);
    if (trLast && trLast[which] > 0) {
      const p0 = last(priceMap, lastTrDate);
      const p1 = last(priceMap, d);
      if (p0 && p1) return Number(trLast[which]) * p1 / p0;
      return Number(trLast[which]);
    }
    return null;
  };
  const hsTrAt = trAt("hs300_tr", hs300), divTrAt = trAt("div_tr", div);
  const norm = (arr) => { const b = arr[0] || 1; return arr.map((x) => x == null ? null : x / b); };
  const hsPrice = ds.map((d) => last(hs300, d));
  const divPrice = ds.map((d) => last(div, d));
  return {
    status: "ok", from, to, asof: today(), source: "组合=成交价+现金+持仓收盘；指数=东财日线；全收益=bench-tr代理延伸（12/18后按价格指数延伸）",
    dates: ds, equity: equitySeries, cash: cashSeries, capital: cap, series: [
      { key: "portfolio", name: "我的组合", values: portfolio },
      { key: "hs300", name: "沪深300", values: norm(hsPrice) },
      { key: "div", name: "中证红利", values: norm(divPrice) },
      { key: "hs300_tr", name: "沪深300全收益", values: norm(ds.map(hsTrAt)) },
      { key: "div_tr", name: "中证红利全收益", values: norm(ds.map(divTrAt)) },
    ],
    latest: { date: ds[ds.length - 1], equity: cash + Object.entries(shares).reduce((n, [c, q]) => { if (!q) return n; const m = stockMaps[c] || new Map(); const d = ds[ds.length - 1]; const p = last(m, d) || 0; return n + q * p; }, 0), cash, positions: Object.entries(shares).filter(([, q]) => q).map(([code, q]) => ({ code, shares: q })) },
  };
}

async function ensureAutoSnapshots(dir, pre) {
  try {
    const v = pre || await navView(dir);
    if (!v || v.status !== "ok") return 0;
    const plan = readPlan(dir);
    const old = readPaperSnapshots(dir);
    const curMonth = today().slice(0, 7);
    const byMonth = new Map();
    for (let i = 0; i < v.dates.length; i += 1) {
      const d = v.dates[i];
      const m = String(d).slice(0, 7);
      if (m >= curMonth) continue;
      byMonth.set(m, { date: d, equity: v.equity[i], cash: v.cash[i] });
    }
    let added = 0;
    for (const [m, r] of byMonth) {
      const idx = old.findIndex((x) => x.kind === "month_end" && String(x.date).slice(0, 7) === m);
      if (idx >= 0) {
        if (String(old[idx].date) >= r.date) continue;
        old.splice(idx, 1);
      }
      const same = old.find((x) => String(x.date) === r.date);
      if (same) {
        same.kind = "month_end"; same.auto = true; same.equity = r.equity; same.cash = r.cash; same.totalValue = r.equity - r.cash; same.note = "自动月末补录（错过也会补）";
        added += 1;
        continue;
      }
      old.push({ date: r.date, kind: "month_end", auto: true, mode: plan.mode || "paper", capital: Number(plan.capital || v.capital || 0), equity: r.equity, cash: r.cash, totalValue: r.equity - r.cash, positions: [], note: "自动月末补录（错过也会补）" });
      added += 1;
    }
    if (added) writeFileSync(path.join(dir, "paper-snapshots.jsonl"), old.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return added;
  } catch { return 0; }
}

function readPaperSnapshots(dir) {
  try {
    const f = path.join(dir, "paper-snapshots.jsonl");
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { const x = JSON.parse(l); return x && !x.kind ? Object.assign({ kind: "manual" }, x) : x; } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function actionView(dir) {
  const plan = readPlan(dir);
  const alloc = planAlloc(dir, plan);
  const eG = (alloc.groups || {}).E || {};
  const cap = Number(plan.capital || 100000);
  const eFloorPct = Number(plan.eCashFloorPct ?? 20);
  const targetPer = Number(eG.perStock) || Math.round(cap * (1 - eFloorPct / 100) / Math.max(1, Number((plan.holdLimits || {}).E) || 2));
  const union = readPool(dir, "union");
  const t = tracking(dir, readPool);
  const positions = t.positions || [];
  const cash0 = Number(t.cash ?? cap);
  const equity0 = Number(t.equity ?? (cash0 + (t.totalValue || 0)));
  const eRows = (finalList(dir).e || []).filter((r) => r.dBuy === true).slice().sort((a, b) => ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)) || ((b.total || 0) - (a.total || 0)));
  const held = new Map(positions.map((p) => [p.code, p]));
  const actions = [];
  const sold = new Set();
  let cashAfter = cash0;
  const saleWhy = (p) => {
    const r = union.find((x) => x.code === p.code) || {};
    const why = [];
    if (r.layer === "剔除") why.push("剔除");
    if (r.roe5 != null && Number(r.roe5) < 10) why.push("ROE5y<10");
    if (r.divYears != null && Number(r.divYears) < 5) why.push("连分<5年");
    if (r.ratio != null && Number(r.ratio) > 3) why.push("比值>3");
    if (r.roeLatest != null && Number(r.roeLatest) < 5) why.push("ROE最新<5");
    return why;
  };
  const sellList = [];
  for (const p of positions) {
    const why = saleWhy(p);
    if (!why.length) continue;
    const price = Number(p.price) || 0;
    const val = Math.round(price * p.shares);
    sellList.push({ type: "sell", code: p.code, name: p.name, price, shares: p.shares, amount: val, current: val, target: 0, reason: why.join("、"), rule: "E 卖出" });
    sold.add(p.code); cashAfter += val;
  }
  actions.push(...sellList);
  const remain0 = positions.filter((p) => !sold.has(p.code));
  const candidates = eRows.filter((r) => !held.has(r.code) && !sold.has(r.code));
  const addBuy = (r, reason, rule) => {
    const price = Number(r.price) || 0;
    if (!price || price <= 0) return;
    const budget = Math.max(0, Math.min(targetPer, cashAfter - cap * eFloorPct / 100));
    const shares = Math.floor(budget / price / 100) * 100;
    if (shares < 100) return;
    const amount = Math.round(shares * price);
    cashAfter -= amount;
    actions.push({ type: "buy", code: r.code, name: r.name, price, shares, amount, current: 0, target: targetPer, reason, rule });
  };
  let remain = remain0.slice();
  if (remain.length >= 2) {
    const worst = remain.slice().sort((a, b) => ((b.ratio ?? 9e9) - (a.ratio ?? 9e9)))[0];
    const wr = union.find((x) => x.code === worst.code) || {};
    const top = candidates[0];
    if (top && (wr.layer === "可买" || wr.layer === "观察") && Number(top.ratio || 9e9) <= 0.7 * Number(wr.ratio || 9e9)) {
      const price = Number(worst.price) || 0;
      const val = Math.round(price * worst.shares);
      actions.push({ type: "sell", code: worst.code, name: worst.name, price, shares: worst.shares, amount: val, current: val, target: 0, reason: "换马：候选比值≤0.7×最差持仓", rule: "E 换马" });
      sold.add(worst.code); cashAfter += val;
      remain = remain.filter((p) => p.code !== worst.code);
      addBuy(top, "换马买入：候选比值≤0.7×最差持仓", "E 换马");
    }
  }
  for (const r of candidates) {
    if (remain.length >= 2) break;
    if (r.code === (actions.find((a) => a.type === "buy") || {}).code) { remain = remain.concat([r]); continue; }
    if (sold.has(r.code)) continue;
    addBuy(r, "E 该买：D合格/比值≤0.7，H2建仓或补足", "E 建仓");
    remain = remain.concat([r]);
  }
  if (!actions.length) actions.push({ type: "none", code: "", name: "本月无操作", price: 0, shares: 0, amount: 0, current: 0, target: 0, reason: "没有满足 E 规则的买卖/换马条件", rule: "E 月度复核" });
  const top2 = eRows.slice(0, 2);
  const missing = [];
  for (const r of top2) { const m = missingCore(r); if (m.length) missing.push({ code: r.code, name: r.name, fields: m }); }
  for (const p of positions) {
    const r = union.find((x) => x.code === p.code);
    if (r) { const m = missingCore(r); if (m.length) missing.push({ code: p.code, name: p.name, fields: m }); }
  }
  const nonE = (plan.items || []).filter((x) => x.group !== "E").length;
  const snapshots = readPaperSnapshots(dir);
  const peak = Math.max(cap, equity0, ...snapshots.map((x) => Number(x.equity) || 0));
  const dd = peak > 0 ? equity0 / peak - 1 : 0;
  const riskStatus = dd <= -0.30 ? "red" : dd <= -0.20 ? "yellow" : dd <= -0.15 ? "watch" : "normal";
  const me = snapshots.filter((x) => x.kind === "month_end").sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const lastSnap = me.length ? me[me.length - 1] : null;
  const prevSnap = me.length >= 2 ? me[me.length - 2] : null;
  const monthReturn = lastSnap && prevSnap && Number(prevSnap.equity) > 0 ? (Number(lastSnap.equity) / Number(prevSnap.equity) - 1) * 100 : null;
  const checks = [
    { id: "data", label: "数据完整", ok: missing.length === 0, detail: missing.length ? missing.map((x) => x.name + "缺" + x.fields.join("/")).join("；") : "E 前2只 + 持仓关键字段完整" },
    { id: "e", label: "E 候选", ok: eRows.length >= 2, detail: "E 该买池 " + eRows.length + " 只；H2 取前 2" },
    { id: "hold", label: "持有只数", ok: positions.length <= 2, detail: "当前 " + positions.length + " / 2 只" },
    { id: "cash", label: "现金底线", ok: cashAfter + 1 >= cap * eFloorPct / 100, detail: "交易后现金 " + Math.round(cashAfter) + " 元；要求≥" + Math.round(cap * eFloorPct / 100) + " 元" },
    { id: "plan", label: "计划清理", ok: nonE === 0, detail: nonE ? "计划里还有 " + nonE + " 只非 E 组" : "计划仅 E 组" },
  ];
  const eRow = (() => { try { const s = JSON.parse(readFileSync(path.join(OUT_BT_DIR(), "backtest_summary.json"), "utf8")); return (s.v2b || []).find((x) => x.key === "E") || null; } catch { return null; } })();
  return {
    asof: new Date().toISOString().slice(0, 10), mode: plan.mode || "paper",
    capital: cap, cash: cash0, equity: equity0, totalValue: Number(t.totalValue || 0),
    targetPer, holdLimit: Number((plan.holdLimits || {}).E) || 2, slotCapPct: Number((plan.slotCaps || {}).E) || 40, eCashFloorPct: eFloorPct,
    positions, actions, checks, eRows: eRows.slice(0, 10), missing,
    riskBudget: { drawdownPct: Math.round(dd * 1000) / 10, status: riskStatus, thresholds: [-15, -20, -30], cashPct: Math.round((cash0 / cap) * 1000) / 10, exposurePct: Math.round(((equity0 - cash0) / cap) * 1000) / 10 },
    attribution: { paperReturnPct: Math.round((equity0 / cap - 1) * 1000) / 10, monthReturnPct: monthReturn == null ? null : Math.round(monthReturn * 100) / 100, snapshots: snapshots.slice(-8), eBacktest: eRow },
  };
}

function OUT_BT_DIR() { const r = btRoot(); return r ? path.join(r, "01_研究", "散户乙复刻", "22-ABC回测") : path.join(os.homedir(), ".dsh", "shyr-workbench", "backtest"); }

function writePaperSnapshot(dir) {
  const v = actionView(dir);
  const rec = { date: new Date().toISOString().slice(0, 10), mode: v.mode, capital: v.capital, equity: v.equity, cash: v.cash, totalValue: v.totalValue, positions: (v.positions || []).map((p) => ({ code: p.code, name: p.name, shares: p.shares, price: p.price, value: p.value })), note: "本月模拟收盘" };
  const old = readPaperSnapshots(dir).filter((x) => x.date !== rec.date);
  old.push(rec);
  writeFileSync(path.join(dir, "paper-snapshots.jsonl"), old.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  return rec;
}

function pdcaList(dir) {
  const f = path.join(dir, "pdca.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-50);
}


/* ---------------- 选股篮 → 执行计划 ---------------- */
async function refreshExecutionCodes(dir, codes) {
  const uniq = [...new Set((codes || []).map((c) => String(c).padStart(6, '0')).filter((c) => /^\d{6}$/.test(c)))];
  let quoteCount = 0;
  try {
    const q = await fetchQuotes(uniq);
    quoteCount = Object.keys(q || {}).length;
    applyQuotes(dir, q);
  } catch {}
  let pkg = false;
  try {
    // 每次都检查数据包：文件过期才会下载；保证执行页使用最新财务/分红/负债率
    pkg = true;
    await runPackage(dir);
    try { rescorePools(dir); } catch {}
  } catch {}
  return { quoteCount, pkg };
}

function addBasketToPlan(dir) {
  const items = readBasket(dir);
  const plan = readPlan(dir);
  const rows = readPool(dir, "union");
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const it of items) {
    const row = rows.find((r) => r.code === it.code);
    if (!row) { skipped += 1; continue; }
    const kind = Number(row.divYield) >= 2 ? "牛" : "长";
    const group = (it.group && ["A", "B", "C", "D", "E"].includes(it.group)) ? it.group : groupOfRow(dir, row);
    const budget = planAlloc(dir, plan).groups[group].perStock || Math.round((plan.capital || 100000) * (kind === "长" ? (plan.capGrowPct || 12) : (plan.capCowPct || 30)) / 100);
    const existing = (plan.items || []).find((x) => x.code === it.code);
    if (existing) {
      if (existing.group !== group) {
        existing.group = group;
        existing.budget = budget;
        existing.auto = true;
        updated += 1;
      } else skipped += 1;
      continue;
    }
    plan.items.push({ code: it.code, name: row.name, kind, group, subIndustry: row.subIndustry || "", region: row.region || "", industry: row.industry || "", budget, auto: true, filled: [] });
    added += 1;
  }
  writePlan(dir, plan);
  return { added, updated, skipped, total: plan.items.length };
}


/* ---------------- 股东户数（东财 F10，最近 8 期；30 天缓存） ---------------- */
async function fetchHolders(dir, code) {
  const c = String(code).padStart(6, "0");
  const dirH = path.join(dir, "holders");
  try { mkdirSync(dirH, { recursive: true }); } catch {}
  const f = path.join(dirH, c + ".json");
  try {
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, "utf8"));
      if (d && d.at && Date.now() - d.at < 30 * 86400000) return d.holders;
    }
  } catch {}
  const sec = (/^920/.test(c) || c.startsWith("4") || c.startsWith("8") ? "BJ" : c.startsWith("6") || c.startsWith("9") ? "SH" : "SZ");
  const q = new URLSearchParams({
    reportName: "RPT_F10_EH_HOLDERNUM",
    columns: "ALL",
    filter: '(SECUCODE="' + c + "." + sec + '")',
    pageNumber: "1",
    pageSize: "8",
    sortColumns: "END_DATE",
    sortTypes: "-1",
    source: "HSF10",
    client: "PC",
  });
  const url = "https://datacenter.eastmoney.com/securities/api/data/v1/get?" + q.toString();
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://emweb.securities.eastmoney.com/" } });
  const d = await res.json();
  const rows = (d && d.result && d.result.data) || [];
  const holders = rows.map((r) => ({
    end: String(r.END_DATE || "").slice(0, 10),
    total: r.HOLDER_TOTAL_NUM,
    changePct: r.TOTAL_NUM_RATIO,
    aNum: r.HOLDER_A_NUM,
    focus: r.HOLD_FOCUS,
    price: r.PRICE,
  })).filter((r) => r.end);
  try { writeFileSync(f, JSON.stringify({ at: Date.now(), holders }), "utf8"); } catch {}
  return holders;
}

/* ---------------- 插件入口 ---------------- */
export const name = "shyr-workbench";
export const inject = ["tools", "commands"];

export function apply(ctx) {
  const dir = resolveDataDir();
  ensureDir(dir);
  ensureState(dir);
  if (!existsSync(path.join(dir, "watchlist.json"))) {
    const wl = path.join(PKG_ROOT, "data", "watchlist.json");
    if (existsSync(wl)) copyFileSync(wl, path.join(dir, "watchlist.json"));
  }
  for (const [name, csv, json] of [["all", "pool.csv", "pool.json"], ["cashcow", "pool-cashcow.csv", "pool-cashcow.json"]]) {
    if (existsSync(path.join(dir, json))) continue;
    const seed = path.join(PKG_ROOT, "data", csv);
    if (!existsSync(seed)) continue;
    try {
      copyFileSync(seed, path.join(dir, `pool-${name}.seed.csv`));
      importFile(dir, path.join(dir, `pool-${name}.seed.csv`), name);
    } catch (e) {
      ctx.logger?.warn?.(`[shyr] 种子池(${name})导入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  ensureServer(dir).then((x) => ctx.logger?.info?.(`[shyr-workbench] 独立窗口：${x.url}`));
  ctx.logger?.info?.(`[shyr-workbench] 数据目录：${dir}`);



  ctx.commands.register({
    name: "shyr-fill",
    description: "散户YR工作台：后台补齐快照缺口（地区等）",
    handler: async () => {
      if (fillState.status === "running") return { kind: "success", text: JSON.stringify(fillState) };
      runFill(dir);
      return { kind: "success", text: "补数据已开始" };
    },
  });

  ctx.commands.register({
    name: "shyr-fill-status",
    description: "散户YR工作台：查询补数据进度",
    handler: async () => ({ kind: "success", text: JSON.stringify(fillState) }),
  });



  ctx.commands.register({
    name: "shyr-remove",
    description: "散户YR工作台：从研究池/现金牛移除一只（/shyr-remove <base64 {pool,code}>）",
    handler: async (inv) => {
      try {
        const raw = String(inv?.rawInput || "").trim();
        const d = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const pool = d.pool === "cashcow" ? "cashcow" : "all";
        const code = String(d.code || "").padStart(6, "0");
        const rows = readPool(dir, pool);
        const hit = rows.find((r) => r.code === code);
        if (!hit) return { kind: "error", text: "池子里没有这只" };
        const left = rows.filter((r) => r.code !== code);
        writePool(dir, left, pool);
        const basketBefore = readBasket(dir);
        const inBasket = basketBefore.some((x) => x.code === code);
        writeBasket(dir, basketBefore.filter((x) => x.code !== code));
        try {
          writeFileSync(path.join(dir, "removed.jsonl"), JSON.stringify({ at: new Date().toISOString(), pool, code, name: hit.name }) + "\n", { flag: "a" });
        } catch {}
        return { kind: "success", text: "已从" + (pool === "all" ? "研究池" : "现金牛") + "移除 " + hit.name + "，剩余 " + left.length + " 只" + (inBasket ? "（已同步移出选股篮）" : "") };
      } catch (e) { return { kind: "error", text: "移除失败：" + String(e) }; }
    },
  });


  ctx.commands.register({
    name: "shyr-holders",
    description: "散户YR工作台：股东户数（最近 8 期）",
    handler: async (inv) => {
      const code = String(inv?.rawInput || "").replace(/\D/g, "").padStart(6, "0");
      try {
        const holders = await fetchHolders(dir, code);
        return { kind: "success", text: b64({ code, holders }) };
      } catch (e) { return { kind: "error", text: "取数失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-analyze",
    description: "散户YR工作台：分析任意代码（/shyr-analyze 600036）",
    handler: async (inv) => {
      try {
        const row = await analyzeCode(dir, String(inv?.rawInput || ""));
        return { kind: "success", text: b64({ row }) };
      } catch (e) { return { kind: "error", text: `分析失败：${e instanceof Error ? e.message : String(e)}` }; }
    },
  });

  ctx.commands.register({
    name: "shyr-add",
    description: "散户YR工作台：把代码加入研究池（/shyr-add 600036）",
    handler: async (inv) => {
      try {
        const row = await analyzeCode(dir, String(inv?.rawInput || ""));
        const rows = readPool(dir, "all");
        const idx = rows.findIndex((r) => r.code === row.code);
        if (idx >= 0) rows[idx] = Object.assign({}, rows[idx], row);
        else rows.push(row);
        writePool(dir, rows, "all");
        return { kind: "success", text: `已加入研究池：${row.name}（当前 ${rows.length} 只）` };
      } catch (e) { return { kind: "error", text: `加入失败：${e instanceof Error ? e.message : String(e)}` }; }
    },
  });

  ctx.commands.register({
    name: "shyr-report",
    description: "散户YR工作台：数据体检（覆盖率/文件/抽检）",
    handler: async () => ({ kind: "success", text: b64(dataReport(dir)) }),
  });




  ctx.commands.register({
    name: "shyr-open",
    description: "散户YR工作台：在资源管理器中定位导出文件（/shyr-open <路径>）",
    handler: async (inv) => {
      const f = String(inv?.rawInput || "").trim();
      const base = path.join(dir, "export");
      if (!f || !path.resolve(f).startsWith(path.resolve(base))) return { kind: "error", text: "路径不在导出目录" };
      try {
        exec('explorer.exe /select,"' + f + '"');
        return { kind: "success", text: "已在资源管理器中定位" };
      } catch (e) { return { kind: "error", text: "打开失败：" + String(e) }; }
    },
  });


  ctx.commands.register({
    name: "shyr-backtest",
    description: "散户YR工作台：最新回测摘要（ABC v2b + 敏感性 + 样本外 + 曲线图）",
    handler: async () => {
      const roots = [path.resolve(PKG_ROOT, "..", ".."), path.resolve(PKG_ROOT, "..", "..", "..", ".."), "D:\\deepseek\\00 A股投资", process.cwd()];
      let dir22 = null;
      for (const b0 of roots) {
        const d0 = path.join(b0, "01_研究", "散户乙复刻", "22-ABC回测");
        if (existsSync(path.join(d0, "backtest_summary.json"))) { dir22 = d0; break; }
      }
      if (!dir22) dir22 = path.join(dir, "backtest");
      let summary = null;
      try { summary = JSON.parse(readFileSync(path.join(dir22, "backtest_summary.json"), "utf8")); } catch {}
      if (!summary) { try { summary = JSON.parse(readFileSync(path.join(dir, "backtest", "backtest_summary.json"), "utf8")); } catch {} }
      if (!summary) return { kind: "error", text: "找不到回测汇总 backtest_summary.json" };
      const img = (f) => {
        for (const p0 of [path.join(dir22, f), path.join(dir, "backtest", f)]) {
          try { return "data:image/png;base64," + readFileSync(p0).toString("base64"); } catch {}
        }
        return "";
      };
      try {
        for (const p0 of [path.join(dir22, "backtest_prev.json"), path.join(dir, "backtest", "backtest_prev.json")]) {
          if (existsSync(p0)) { summary.prev = JSON.parse(readFileSync(p0, "utf8")); break; }
        }
      } catch {}
      try {
        for (const p0 of [path.join(dir22, "backtest_validation.json"), path.join(dir, "backtest", "backtest_validation.json")]) {
          if (existsSync(p0)) { summary.validation = JSON.parse(readFileSync(p0, "utf8")); break; }
        }
      } catch {}
      try {
        const pf = path.join(dir22, "backtest_params.json");
        if (existsSync(pf)) summary.paramsCur = JSON.parse(readFileSync(pf, "utf8"));
        const ppf = path.join(dir22, "backtest_params_prev.json");
        if (existsSync(ppf)) summary.paramsPrev = JSON.parse(readFileSync(ppf, "utf8"));
        summary.paramsLive = readPoolParams(dir);
        for (const [k, f] of [["metaCur", "backtest_meta.json"], ["metaPrev", "backtest_meta_prev.json"]]) {
          const p0 = path.join(dir22, f);
          if (existsSync(p0)) { try { summary[k] = JSON.parse(readFileSync(p0, "utf8")); } catch {} }
        }
      } catch {}
      summary.chartNav = img((summary.charts && summary.charts.nav) || "abcv2b_nav.png");
      summary.chartSens = img((summary.charts && summary.charts.sensitivity) || "sensitivity_H.png");
      try {
        const bd = path.join(dir, "backtest"); mkdirSync(bd, { recursive: true });
        for (const f of ["backtest_summary.json", "backtest_validation.json", "backtest_params.json", "backtest_params_prev.json", "backtest_meta.json", "backtest_meta_prev.json", "abcv2b_nav.png", "sensitivity_H.png", "abcv2b_metrics.md", "sensitivity_H.csv", "abcv2b_nav.csv", "abcv2b_trades.csv"]) {
          try { copyFileSync(path.join(dir22, f), path.join(bd, f)); } catch {}
        }
      } catch {}
      return { kind: "success", text: b64(summary) };
    },
  });


  ctx.commands.register({
    name: "shyr-backtest-run",
    description: "散户YR工作台：后台一键回测（v2b + 敏感性 + 汇总 + Excel）",
    handler: async () => { const r = startBacktest(dir); return { kind: "success", text: r === "running" ? "回测已在运行中" : r === "started" ? "已开始后台回测（约 6–8 分钟）" : ("回测启动失败：" + r) }; },
  });
  ctx.commands.register({
    name: "shyr-backtest-status",
    description: "散户YR工作台：查询后台回测状态",
    handler: async () => {
      try { return { kind: "success", text: readFileSync(btStateFile(dir), "utf8") }; } catch { return { kind: "success", text: JSON.stringify({ status: "idle" }) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-backtest-export",
    description: "散户YR工作台：导出回测 Excel 报告到导出目录",
    handler: async () => {
      try {
        const roots = [path.resolve(PKG_ROOT, "..", ".."), path.resolve(PKG_ROOT, "..", "..", "..", ".."), "D:\\deepseek\\00 A股投资", process.cwd()];
        let src = null;
        for (const b0 of roots) {
          const f = path.join(b0, "06_交付", "ABCv2b_回测_2020-2026_2026-12-18.xlsx");
          if (existsSync(f)) { src = f; break; }
        }
        const src2 = path.join(dir, "backtest", "ABCv2b_回测_2020-2026_2026-12-18.xlsx");
        if (!src && existsSync(src2)) src = src2;
        if (!src) return { kind: "error", text: "没找到回测 Excel（06_交付/ABCv2b_回测_2020-2026_2026-12-18.xlsx）" };
        const outDir = path.join(dir, "export"); mkdirSync(outDir, { recursive: true });
        const dst = path.join(outDir, "回测报告_ABCv2b_" + today() + ".xlsx");
        copyFileSync(src, dst);
        try { copyFileSync(src, path.join(dir, "backtest", "ABCv2b_回测_2020-2026_2026-12-18.xlsx")); } catch {}
        return { kind: "success", text: "已导出：" + dst };
      } catch (e) { return { kind: "error", text: "导出失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-final",
    description: "散户YR工作台：按当前参数生成最终名单（A10+B10+D10+E10）",
    handler: async () => ({ kind: "success", text: b64(finalList(dir)) }),
  });


  ctx.commands.register({
    name: "shyr-export-basket",
    description: "散户YR工作台：把选股篮导出为 Excel",
    handler: async () => {
      try { return { kind: "success", text: "已导出：" + exportBasket(dir) }; }
      catch (e) { return { kind: "error", text: "导出失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-export",
    description: "散户YR工作台：导出最终名单（Excel 可打开）",
    handler: async () => {
      try {
        const f = exportFinal(dir, finalList(dir));
        return { kind: "success", text: "已导出：" + f };
      } catch (e) { return { kind: "error", text: "导出失败：" + String(e) }; }
    },
  });


  ctx.commands.register({
    name: "shyr-params-get",
    description: "散户YR工作台：读取当前池子参数",
    handler: async () => ({ kind: "success", text: b64({ params: readPoolParams(dir) }) }),
  });

  ctx.commands.register({
    name: "shyr-params",
    description: "散户YR工作台：保存池子参数（/shyr-params <base64 json>）",
    handler: async (inv) => {
      try {
        const raw = String(inv?.rawInput || "").trim();
        const data = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        let oldTxt = "";
        try { oldTxt = readFileSync(path.join(dir, "params.json"), "utf8"); } catch {}
        writeFileSync(path.join(dir, "params.json"), JSON.stringify(data), "utf8");
        let bt = "";
        try {
          if (oldTxt.replace(/\s+/g, "") !== JSON.stringify(data).replace(/\s+/g, "")) bt = startBacktest(dir);
        } catch {}
        return { kind: "success", text: "参数已保存" + (bt ? "；策略变化，已自动启动后台回测（" + bt + "）" : "") };
      } catch (e) { return { kind: "error", text: "参数保存失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-pool",
    description: "散户YR工作台：返回池子打分表（确定性计算，不经模型）",
    handler: async (inv) => {
      const raw = String(inv?.rawInput || "").toLowerCase();
      const name = raw.includes("union") ? "union" : raw.includes("candidate") ? "candidates" : raw.includes("cash") ? "cashcow" : "all";
      const rows = readPool(dir, name);
      let snapAsof = "", snapshotRows = 0, metricAsof = "";
      try { const sn = latestSnapshot(dir); if (sn) { snapAsof = sn.asof; snapshotRows = (sn.rows || []).length; } } catch {}
      try { const lm = readJsonSafe(path.join(snapshotDir(dir), "landmine.json"), {}); metricAsof = lm.asof || ""; } catch {}
      return { kind: "success", text: b64({ asof: today(), snapAsof, snapshotRows, metricAsof, name, count: rows.length, rows }) };
    },
  });

  ctx.commands.register({
    name: "shyr-stock",
    description: "散户YR工作台：返回单只个股详情（/shyr-stock 600036）",
    input: { hint: "6 位代码" },
    handler: async (inv) => {
      const code = String(inv?.rawInput || "").trim().padStart(6, "0");
      const row = readPool(dir, "all").find((r) => r.code === code) || readPool(dir, "cashcow").find((r) => r.code === code) || readPool(dir, "candidates").find((r) => r.code === code);
      if (!row) return { kind: "error", text: `池子里没有 ${code}` };
      let out = row;
      try { out = Object.assign({}, row, { holders: await fetchHolders(dir, code) }); } catch {}
      return { kind: "success", text: b64({ asof: today(), row: out }) };
    },
  });

  ctx.commands.register({
    name: "shyr-url",
    description: "散户YR工作台：返回独立窗口地址（本地只读页面）",
    handler: async () => {
      const x = await ensureServer(dir);
      return { kind: "success", text: x.url };
    },
  });

  ctx.commands.register({
    name: "shyr-import",
    description: "散户YR工作台：导入池子 CSV/JSON（/shyr-import C:\\path\\pool.csv）",
    input: { hint: "文件路径" },
    handler: async (inv) => {
      const raw = String(inv?.rawInput || "").trim();
      const cash = /\scashcow\s*$/i.test(raw);
      const file = cash ? raw.replace(/\s*cashcow\s*$/i, "") : raw;
      if (!file) return { kind: "error", text: "用法：/shyr-import <csv 路径> [cashcow]" };
      try {
        const { count, path: p } = importFile(dir, file, cash ? "cashcow" : "all");
        return { kind: "success", text: `已导入 ${count} 只：${p}` };
      } catch (e) {
        return { kind: "error", text: `导入失败：${e instanceof Error ? e.message : String(e)}` };
      }
    },
  });

  ctx.commands.register({
    name: "shyr-score",
    description: "散户YR工作台：按 v1.2 规则重算池子分数与分层（/shyr-score [cashcow]）",
    handler: async (inv) => {
      const name = String(inv?.rawInput || "").toLowerCase().includes("cash") ? "cashcow" : "all";
      const rows = reScore(readPool(dir, name), readPoolParams(dir));
      writePool(dir, rows, name);
      return { kind: "success", text: `已重算 ${name === "cashcow" ? "现金牛" : "全池"} ${rows.length} 只` };
    },
  });






  ctx.commands.register({
    name: "shyr-slowenrich",
    description: "散户YR工作台：后台慢速补全财务（每批 50 只，2.5 秒）",
    handler: async () => {
      if (slowEnrichState.status === "running") return { kind: "success", text: JSON.stringify(slowEnrichState) };
      runSlowEnrich(dir).catch((e) => { slowEnrichState = { status: "error", text: String(e), done: 0, total: 0, at: Date.now() }; });
      return { kind: "success", text: "财务补全已开始" };
    },
  });

  ctx.commands.register({
    name: "shyr-slowenrich-status",
    description: "散户YR工作台：查询财务补全进度",
    handler: async () => ({ kind: "success", text: JSON.stringify(slowEnrichState) }),
  });


  ctx.commands.register({
    name: "shyr-package",
    description: "散户YR工作台：更新数据包（财务/分红/负债率，缺失才下载）",
    handler: async () => {
      if (packageState.status === "running") return { kind: "success", text: JSON.stringify(packageState) };
      runPackage(dir);
      return { kind: "success", text: "数据包更新已开始" };
    },
  });

  ctx.commands.register({
    name: "shyr-package-status",
    description: "散户YR工作台：查询数据包更新进度",
    handler: async () => ({ kind: "success", text: JSON.stringify(packageState) }),
  });

  ctx.commands.register({
    name: "shyr-slowscan",
    description: "散户YR工作台：后台慢扫全市场（新浪，每页 3 秒，累积快照）",
    handler: async () => {
      if (slowScanState.status === "running") return { kind: "success", text: JSON.stringify(slowScanState) };
      runSlowScan(dir).catch((e) => { slowScanState = { status: "error", text: String(e), count: 0, page: 0, at: Date.now() }; });
      return { kind: "success", text: "慢扫已开始" };
    },
  });

  ctx.commands.register({
    name: "shyr-slowscan-status",
    description: "散户YR工作台：查询慢扫进度",
    handler: async () => ({ kind: "success", text: JSON.stringify(slowScanState) }),
  });


  ctx.commands.register({
    name: "shyr-rescore",
    description: "散户YR工作台：按当前参数给研究池/现金牛重新打分",
    handler: async () => {
      try {
        const r = rescorePools(dir);
        return { kind: "success", text: `已重算：研究池 ${r.all} 只、现金牛 ${r.cashcow} 只` };
      } catch (e) { return { kind: "error", text: "重算失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-rescan",
    description: "散户YR工作台：启动全市场重扫（异步；当天已有快照则只重筛不联网）",
    handler: async (inv) => {
      if (rescanState.status === "running") return { kind: "success", text: "扫描进行中…" };
      let opts = {};
      try {
        const raw = String(inv?.rawInput || "").trim();
        if (raw) opts = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
      } catch {}
      rescanState = { status: "running", text: "正在扫描…", at: Date.now() };
      rescan(dir, opts).then((r) => {
        rescanState = { status: "done", at: Date.now(), text: `${r.mode === "all" ? "全市场" : "宽基成分"} ${r.total} 只 → 合并 ${r.mapped} → 硬门槛 ${r.hard} → 粗筛 ${r.cand}${r.cached ? "（读本地快照）" : "（联网更新）"}；抽检 ${r.checked} 只/偏差 ${r.mismatched}；已写入【扫描池】` };
      }).catch((e) => {
        rescanState = { status: "error", at: Date.now(), text: `重扫失败：${e instanceof Error ? e.message : String(e)}` };
      });
      return { kind: "success", text: "扫描已开始" };
    },
  });

  ctx.commands.register({
    name: "shyr-rescan-status",
    description: "散户YR工作台：查询重扫进度",
    handler: async () => ({ kind: "success", text: JSON.stringify(rescanState) }),
  });

  ctx.commands.register({
    name: "shyr-refresh",
    description: "散户YR工作台：拉最新行情并更新池子价格/估值（腾讯批量报价）",
    handler: async () => {
      const codes = [...new Set([...readPool(dir, "all"), ...readPool(dir, "cashcow")].map((r) => r.code))];
      try {
        const quotes = await fetchQuotes(codes);
        const r = applyQuotes(dir, quotes);
        return { kind: "success", text: `已刷新 ${r.updated} 只（${Object.keys(quotes).length} 个报价，${r.stamp}）` };
      } catch (e) {
        return { kind: "error", text: `刷新失败：${e instanceof Error ? e.message : String(e)}` };
      }
    },
  });






  ctx.commands.register({
    name: "shyr-selected",
    description: "散户YR工作台：读取选股篮（跨池）",
    handler: async () => ({ kind: "success", text: b64({ items: readBasket(dir) }) }),
  });

  ctx.commands.register({
    name: "shyr-select-toggle",
    description: "散户YR工作台：勾选/取消（/shyr-select-toggle <base64 {code,source}>）",
    handler: async (inv) => {
      try {
        const raw = String(inv?.rawInput || "").trim();
        const d = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const code = String(d.code || "").replace(/\D/g, "").padStart(6, "0");
        if (!/^\d{6}$/.test(code)) return { kind: "error", text: "代码需 6 位" };
        return { kind: "success", text: b64({ items: basketToggle(dir, code, d.source, d.name, d.group) }) };
      } catch (e) { return { kind: "error", text: "勾选失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-select-remove",
    description: "散户YR工作台：从选股篮移除一只（/shyr-select-remove 600036）",
    handler: async (inv) => {
      const code = String(inv?.rawInput || "").replace(/\D/g, "").padStart(6, "0");
      const items = readBasket(dir).filter((x) => x.code !== code);
      writeBasket(dir, items);
      return { kind: "success", text: b64({ items }) };
    },
  });


  ctx.commands.register({
    name: "shyr-select-batch",
    description: "散户YR工作台：批量勾选/取消（/shyr-select-batch <base64 {codes,mode,source}>）",
    handler: async (inv) => {
      try {
        const raw = String(inv?.rawInput || "").trim();
        const d = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const codes = Array.isArray(d.codes) ? d.codes.map((c) => String(c).padStart(6, "0")) : [];
        let items = readBasket(dir);
        if (d.mode === "none") items = items.filter((x) => !codes.includes(x.code));
        else for (const c of codes) { if (!items.find((x) => x.code === c)) items.push({ code: c, source: d.source || "批量", at: new Date().toISOString().slice(0, 10) }); }
        writeBasket(dir, items);
        return { kind: "success", text: b64({ items }) };
      } catch (e) { return { kind: "error", text: "批量勾选失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-select-clear",
    description: "散户YR工作台：清空选股篮",
    handler: async () => { writeBasket(dir, []); return { kind: "success", text: b64({ items: [] }) }; },
  });

  ctx.commands.register({
    name: "shyr-trades",
    description: "散户YR工作台：交易记录列表",
    handler: async () => ({ kind: "success", text: b64({ trades: readTrades(dir, 200) }) }),
  });



  ctx.commands.register({
    name: "shyr-plan-add-basket",
    description: "散户YR工作台：把选股篮全部加入执行计划",
    handler: async () => {
      try {
        const b = readBasket(dir);
        await refreshExecutionCodes(dir, b.map((x) => x.code));
        const r = addBasketToPlan(dir);
        return { kind: "success", text: `已加入 ${r.added} 只，改组 ${r.updated || 0} 只，跳过 ${r.skipped} 只；执行计划共 ${r.total} 只` };
      } catch (e) { return { kind: "error", text: "加入失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-plan",
    description: "散户YR工作台：执行计划（档位）视图",
    handler: async () => ({ kind: "success", text: b64(planView(dir)) }),
  });

  ctx.commands.register({
    name: "shyr-action",
    description: "散户YR工作台：每月行动单（E 策略 + 硬闸门 + 模拟盘归因）",
    handler: async () => { try { await ensureAutoSnapshots(dir); } catch {} return { kind: "success", text: b64(actionView(dir)) }; },
  });
  ctx.commands.register({
    name: "shyr-action-close",
    description: "散户YR工作台：记录本月模拟收盘快照",
    handler: async () => {
      try { const r = writePaperSnapshot(dir); return { kind: "success", text: "已记录模拟收盘：" + r.date + " 权益 " + r.equity.toFixed(2) }; }
      catch (e) { return { kind: "error", text: "记录失败：" + String(e) }; }
    },
  });
  ctx.commands.register({
    name: "shyr-nav",
    description: "散户YR工作台：模拟组合净值曲线（持仓市值+现金）与4个参考指数",
    handler: async () => {
      try { const v = await navView(dir); try { await ensureAutoSnapshots(dir, v); } catch {} return { kind: "success", text: b64(v) }; }
      catch (e) { return { kind: "error", text: "净值曲线失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-plan-config",
    description: "散户YR工作台：保存执行参数（/shyr-plan-config <base64 {capital,...}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        const plan = readPlan(dir);
        for (const k of ["capital", "capCowPct", "capGrowPct", "cashFloorPct", "eCashFloorPct"]) if (d[k] != null) plan[k] = Number(d[k]);
        if (d.mode) plan.mode = d.mode === "live" ? "live" : "paper";
        plan.holdLimits = Object.assign({ A: 3, B: 3, C: 2, D: 3, E: 2 }, plan.holdLimits || {});
        plan.slotCaps = Object.assign({ A: 20, B: 30, C: 30, D: 20, E: 40 }, plan.slotCaps || {});
        if (d.holdLimits) for (const k of ["A", "B", "C", "D", "E"]) if (d.holdLimits[k] != null) plan.holdLimits[k] = Number(d.holdLimits[k]);
        if (d.slotCaps) for (const k of ["A", "B", "C", "D", "E"]) if (d.slotCaps[k] != null) plan.slotCaps[k] = Number(d.slotCaps[k]);
        plan.allocPct = Object.assign({ A: 0, B: 0, D: 0, E: 100 }, plan.allocPct || {});
        if (d.indCap != null) plan.indCap = Math.max(1, Number(d.indCap) || 2);
        if (d.allocPct) for (const k of ["A", "B", "D", "E"]) if (d.allocPct[k] != null) plan.allocPct[k] = Number(d.allocPct[k]);
        const alloc = planAlloc(dir, plan);
        for (const it of plan.items || []) {
          const row = readPool(dir, "union").find((r) => r.code === it.code);
          it.group = it.group || groupOfRow(dir, row);
          const per = (alloc.groups[it.group] || {}).perStock || 0;
          if (per > 0) it.budget = per;
          else if (it.auto) it.budget = Math.round(plan.capital * (it.kind === "长" ? plan.capGrowPct : plan.capCowPct) / 100);
        }
        writePlan(dir, plan);
        return { kind: "success", text: "执行参数已保存" };
      } catch (e) { return { kind: "error", text: "保存失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-plan-add",
    description: "散户YR工作台：把标的加入执行计划（/shyr-plan-add <base64 {code,kind,budget}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        const code = String(d.code || "").padStart(6, "0");
        const plan = readPlan(dir);
        let row = readPool(dir, "union").find((r) => r.code === code);
        if (!row) return { kind: "error", text: "池子里没有 " + code + "，先分析/加入" };
        const existing = plan.items.find((x) => x.code === code);
        if (existing) {
          const g0 = (d.group && ["A", "B", "C", "D", "E"].includes(d.group)) ? d.group : null;
          if (g0 && existing.group !== g0) {
            existing.group = g0;
            const per = (planAlloc(dir, plan).groups[g0] || {}).perStock || 0;
            if (per > 0) existing.budget = per;
            writePlan(dir, plan);
            return { kind: "success", text: "已在计划里，改组为 " + g0 + "：" + row.name };
          }
          return { kind: "error", text: "已在计划里" };
        }
        await refreshExecutionCodes(dir, [code]);
        row = readPool(dir, "union").find((r) => r.code === code) || row;
        const kind = Number(row.divYield) >= 2 ? "牛" : "长";
        const group = (d.group && ["A", "B", "C", "D", "E"].includes(d.group)) ? d.group : groupOfRow(dir, row);
        const autoBudget = planAlloc(dir, plan).groups[group].perStock || Math.round((plan.capital || 100000) * (kind === "长" ? (plan.capGrowPct || 12) : (plan.capCowPct || 30)) / 100);
        plan.items.push({ code, name: row.name, kind, group, subIndustry: row.subIndustry || "", region: row.region || "", industry: row.industry || "", budget: Number(d.budget) || autoBudget, auto: !Number(d.budget), filled: [] });
        writePlan(dir, plan);
        const miss = missingCore(row);
        return { kind: "success", text: "已加入计划：" + row.name + (miss.length ? "（数据不全：" + miss.join("、") + "）" : "（已刷新行情/财务）") };
      } catch (e) { return { kind: "error", text: "加入失败：" + String(e) }; }
    },
  });


  ctx.commands.register({
    name: "shyr-plan-group",
    description: "散户YR工作台：修改执行计划某只的分组（/shyr-plan-group <base64 {code,group}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        const code = String(d.code || "").replace(/\D/g, "").padStart(6, "0");
        const group = String(d.group || "").toUpperCase();
        if (!["A", "B", "C", "D", "E"].includes(group)) return { kind: "error", text: "分组必须是 A/B/C/D/E" };
        const plan = readPlan(dir);
        const it = (plan.items || []).find((x) => x.code === code);
        if (!it) return { kind: "error", text: "不在计划里" };
        it.group = group;
        const per = (planAlloc(dir, plan).groups[group] || {}).perStock || 0;
        if (per > 0) it.budget = per;
        writePlan(dir, plan);
        return { kind: "success", text: "已改为 " + group + " 组" + (per > 0 ? "（每只目标 ¥" + per.toLocaleString() + "）" : "（该组无资金分配）") };
      } catch (e) { return { kind: "error", text: "改组失败：" + String(e) }; }
    },
  });


  ctx.commands.register({
    name: "shyr-anncheck",
    description: "散户YR工作台：公告核查（东财公告标题关键词：立案/留置/处罚等）",
    handler: async (inv) => {
      const raw = String(inv?.rawInput || "").trim().split(/\s+/)[0];
      const code = raw.replace(/\D/g, "").padStart(6, "0");
      const out = await annCheck(dir, code, true);
      return { kind: "success", text: b64(out) };
    },
  });

  ctx.commands.register({
    name: "shyr-plan-remove",
    description: "散户YR工作台：从执行计划移除（/shyr-plan-remove 600036）",
    handler: async (inv) => {
      const code = String(inv?.rawInput || "").replace(/\D/g, "").padStart(6, "0");
      const plan = readPlan(dir);
      plan.items = plan.items.filter((x) => x.code !== code);
      writePlan(dir, plan);
      return { kind: "success", text: "已从计划移除 " + code };
    },
  });

  ctx.commands.register({
    name: "shyr-plan-buy",
    description: "散户YR工作台：按档位记一笔买入（/shyr-plan-buy <base64 {code,level}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        const code = String(d.code || "").padStart(6, "0");
        const level = Number(d.level) || 1;
        const plan = readPlan(dir);
        const it = plan.items.find((x) => x.code === code);
        if (!it) return { kind: "error", text: "不在计划里" };
        const row = readPool(dir, "union").find((r) => r.code === code);
        if (!row || !row.price) return { kind: "error", text: "取不到现价" };
        try {
          const ann = await annCheck(dir, code, false);
          if (ann && ann.blocker && ann.blocker.length) {
            return { kind: "error", text: "公告核查阻止买入：近 2 年发现立案/留置公告：" + ann.blocker.map((x) => x.date + " " + x.title).join("；") };
          }
        } catch {}
        const frac = level === 1 ? 0.2 : level === 2 ? 0.3 : 0.5;
        const grp = it.group || groupOfRow(dir, row);
        if (grp === "E") {
          const miss = missingCore(row);
          if (miss.length) return { kind: "error", text: "E 闸门未过：数据不全（" + miss.join("、") + "），先刷新/补数据" };
          if (!row.dBuy || row.layer !== "该买" || row.ratio == null || Number(row.ratio) > 0.7) return { kind: "error", text: "E 闸门未过：必须 D 合格 + 该买 + 比值≤0.7" };
          const heldE = readPositions(dir).filter((x) => ((plan.items || []).find((y) => y.code === x.code) || {}).group === "E").length;
          const already = readPositions(dir).some((x) => x.code === code);
          if (!already && heldE >= (Number((plan.holdLimits || {}).E) || 2)) return { kind: "error", text: "E 闸门未过：已持有 " + heldE + " 只，达到 H2 上限" };
        }
        const allocG = (planAlloc(dir, plan).groups || {})[grp] || {};
        const budget = Number(allocG.perStock) > 0 ? Number(allocG.perStock) : (Number(it.budget) || plan.capital * (it.kind === "长" ? plan.capGrowPct / 100 : plan.capCowPct / 100));
        const shares = Math.floor((budget * frac) / row.price / 100) * 100;
        if (shares < 100) return { kind: "error", text: "金额不足买 100 股（" + (budget * frac).toFixed(0) + " 元）" };
        const amount = shares * row.price;
        const capPct = it.kind === "长" ? (plan.capGrowPct || 12) : (plan.capCowPct || 30);
        const cap = Number(plan.capital || 100000) * capPct / 100;
        const cost = positionsCost(dir);
        const _floor = it.group === "E" ? Number(plan.eCashFloorPct ?? 20) : Number(plan.cashFloorPct || 40);
        if (cost + amount > Number(plan.capital || 100000) * (1 - _floor / 100) + 1) {
          return { kind: "error", text: "超过现金底线：已投入 " + cost.toFixed(0) + "，再买 " + amount.toFixed(0) + " 会超过上限 " + (Number(plan.capital || 100000) * (1 - _floor / 100)).toFixed(0) + "，请先减仓或降低买入金额" };
        }
        if (amount > cap) {
          return { kind: "error", text: "超过单票上限：该票上限 " + cap.toFixed(0) + " 元，本次 " + amount.toFixed(0) + " 元" };
        }
        applyTrade(dir, readPool, { code, side: "buy", price: row.price, shares, note: "计划-" + level + "档", strategy: grp, rule: "计划-" + level + "档", paper: plan.mode !== "live" });
        it.filled = Array.from(new Set([...(it.filled || []), level]));
        writePlan(dir, plan);
        return { kind: "success", text: "已买入 " + row.name + " " + shares + " 股 @" + row.price + "（" + level + "档）" };
      } catch (e) { return { kind: "error", text: "买入失败：" + String(e) }; }
    },
  });



  ctx.commands.register({
    name: "shyr-audit",
    description: "散户YR工作台：口径自检（参数分组/四层分层/计数）",
    handler: async () => {
      const p = readPoolParams(dir);
      const out = {};
      for (const name of ["all", "cashcow", "candidates"]) {
        const rows = readPool(dir, name);
        const c = { 该买: 0, 可买: 0, 观察: 0, 剔除: 0, other: 0 };
        for (const r of rows) { if (c[r.layer] != null) c[r.layer] += 1; else c.other += 1; }
        out[name] = c;
      }
      return { kind: "success", text: JSON.stringify({ params: { cash: Object.keys(p.cash), growth: Object.keys(p.growth), out: Object.keys(p.out) }, layers: out }) };
    },
  });

  ctx.commands.register({
    name: "shyr-pdca-template",
    description: "散户YR工作台：读取 PDCA 模板文档（19-PDCA模板.md）",
    handler: async () => {
      try {
        const f = "D:\\deepseek\\00 A股投资\\01_研究\\散户乙复刻\\19-PDCA模板.md";
        const md = existsSync(f) ? readFileSync(f, "utf8") : "";
        return { kind: "success", text: b64({ path: f, md }) };
      } catch (e) { return { kind: "error", text: String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-pdca-add",
    description: "散户YR工作台：记一条 PDCA 日志（/shyr-pdca-add <文本>）",
    handler: async (inv) => {
      const text = String(inv?.rawInput || "").trim();
      if (!text) return { kind: "error", text: "内容为空" };
      writeFileSync(path.join(dir, "pdca.jsonl"), JSON.stringify({ at: new Date().toISOString(), text }) + "\n", { flag: "a" });
      return { kind: "success", text: "已记录" };
    },
  });

  ctx.commands.register({
    name: "shyr-pdca",
    description: "散户YR工作台：读取 PDCA 日志",
    handler: async () => ({ kind: "success", text: b64({ items: pdcaList(dir) }) }),
  });


  ctx.commands.register({
    name: "shyr-trade-edit",
    description: "散户YR工作台：编辑一笔交易（/shyr-trade-edit <base64 {id,price?,shares?,date?,note?}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        if (!d.id) return { kind: "error", text: "缺少交易 id" };
        editTrade(dir, d.id, d);
        try { syncPlanFilled(dir); } catch {}
        return { kind: "success", text: "已修改并重算持仓" };
      } catch (e) { return { kind: "error", text: "修改失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-trade-delete",
    description: "散户YR工作台：删除一笔交易并重算持仓（/shyr-trade-delete <id>）",
    handler: async (inv) => {
      const id = String(inv?.rawInput || "").trim();
      if (!id) return { kind: "error", text: "缺少交易 id" };
      try {
        const left = deleteTrade(dir, id);
        try { syncPlanFilled(dir); } catch {}
        return { kind: "success", text: `已删除，剩余 ${left} 笔` };
      } catch (e) { return { kind: "error", text: "删除失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-tracking",
    description: "散户YR工作台：持仓、成本、浮盈、仓位、档位与下一步",
    handler: async () => ({ kind: "success", text: b64(tracking(dir, readPool)) }),
  });

  ctx.commands.register({
    name: "shyr-alerts",
    description: "散户YR工作台：风险提示（持仓风险 + 到档位价）",
    handler: async () => ({ kind: "success", text: b64(alerts(dir, readPool)) }),
  });

  ctx.commands.register({
    name: "shyr-trade",
    description: "散户YR工作台：记一笔（/shyr-trade <base64 json>）",
    handler: async (inv) => {
      const raw = String(inv?.rawInput || "").trim();
      if (!raw) return { kind: "error", text: "用法：/shyr-trade <base64(json)>" };
      try {
        const data = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const r = applyTrade(dir, readPool, data);
        return { kind: "success", text: `已记录：${r.trade.side === "buy" ? "买入" : "卖出"} ${r.trade.name} ${r.trade.shares} 股 @ ${r.trade.price}` };
      } catch (e) {
        return { kind: "error", text: `记一笔失败：${e instanceof Error ? e.message : String(e)}` };
      }
    },
  });

  ctx.commands.register({
    name: "shyr-settings",
    description: "散户YR工作台：读取/更新本金与仓位参数（/shyr-settings <base64 json>）",
    handler: async (inv) => {
      const raw = String(inv?.rawInput || "").trim();
      if (!raw) return { kind: "success", text: JSON.stringify(readSettings(dir)) };
      try {
        const patch = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        const next = saveSettings(dir, patch);
        return { kind: "success", text: JSON.stringify(next) };
      } catch (e) {
        return { kind: "error", text: `设置失败：${e instanceof Error ? e.message : String(e)}` };
      }
    },
  });



  ctx.tools.register({
    name: "shyr_fill",
    description: "补齐快照缺口（地区等缺失字段）。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      if (fillState.status !== "running") runFill(dir);
      return JSON.stringify(fillState);
    },
  });

  ctx.tools.register({
    name: "shyr_analyze",
    description: "用散户乙模型分析任意 A 股代码，返回指标、五维分、分层与结论。",
    parameters: { type: "object", properties: { code: { type: "string", description: "6 位代码" } }, required: ["code"] },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      const row = await analyzeCode(dir, args.code);
      return `${row.name}（${row.code}）｜${row.anchor}｜${row.layer}｜总分 ${row.total}\n${row.conclusion}\nPB ${row.pb}｜PB分位 ${row.pbPct ?? "—"}%｜股息 ${row.divYield ?? "—"}%｜比值 ${row.ratio ?? "—"}｜ROE5y ${row.roe5 ?? "—"}%｜ROE年报 ${row.roeAnnual ?? "—"}%｜TTM ${row.ttmRoe ?? "—"}%`;
    },
  });

  ctx.tools.register({
    name: "shyr_add",
    description: "把一只股票加入研究池（自动分析后再加入）。",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      const row = await analyzeCode(dir, args.code);
      const rows = readPool(dir, "all");
      const idx = rows.findIndex((r) => r.code === row.code);
      if (idx >= 0) rows[idx] = Object.assign({}, rows[idx], row); else rows.push(row);
      writePool(dir, rows, "all");
      return `已加入研究池：${row.name}（${row.code}），共 ${rows.length} 只`;
    },
  });


  ctx.tools.register({
    name: "shyr_selected",
    description: "读取用户在【可买Top40】里勾选的股票（代码与名称）。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const items = readBasket(dir);
      if (!items.length) return "用户还没有勾选任何股票";
      const rows = readPool(dir, "union");
      const groups = {};
      for (const it of items) {
        const r = rows.find((x) => x.code === it.code);
        const label = it.source || "未标注";
        (groups[label] = groups[label] || []).push(it.code + " " + (r ? r.name : ""));
      }
      return Object.keys(groups).map((k) => k + "（" + groups[k].length + "）：\n  " + groups[k].join("\n  ")).join("\n");
    },
  });


  ctx.tools.register({
    name: "shyr_selftest",
    description: "自检：勾选读写、名单生成、扫描池是否正常。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const out = [];
      try {
        const before = readBasket(dir);
        writeBasket(dir, before);
        const after = readBasket(dir);
        out.push("选股篮读写：" + (JSON.stringify(before) === JSON.stringify(after) ? "OK" : "FAIL") + "（" + after.length + " 只）");
      } catch (e) { out.push("勾选读写：FAIL " + String(e)); }
      try { const l = finalList(dir); out.push("名单生成：OK（牛 " + l.cow.length + " / 长 " + l.grow.length + " / D " + (l.d || []).length + " / E " + (l.e || []).length + "）"); } catch (e) { out.push("名单生成：FAIL " + String(e)); }
      try { out.push("扫描池：" + readPool(dir, "candidates").length + " 只"); } catch (e) { out.push("扫描池：FAIL"); }
      return out.join("\n");
    },
  });
  ctx.tools.register({
    name: "shyr_final",
    description: "生成可买Top40名单（A10+B10+D10+E10）并返回文本摘要。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const l = finalList(dir);
      return "牛 " + l.cow.length + "：" + l.cow.map((r) => r.name).join("、") + "\n长 " + l.grow.length + "：" + l.grow.map((r) => r.name).join("、") + "\nD " + (l.d || []).length + "：" + (l.d || []).map((r) => r.name).join("、") + "\nE " + (l.e || []).length + "：" + (l.e || []).map((r) => r.name).join("、");
    },
  });

  ctx.tools.register({
    name: "shyr_plan",
    description: "读取执行计划：每只标的的三档价与当前所处档位。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const v = planView(dir);
      const lines = v.items.map((it) => it.code + " " + it.name + "｜现价 " + it.price + "｜比值 " + it.ratio + "｜档位 " + (it.lv ? it.lv.p1 + "/" + it.lv.p2 + "/" + it.lv.p3 : "-") + "｜" + it.stage);
      return "资金 " + v.plan.capital + "｜牛上限 " + v.plan.capCowPct + "%｜长上限 " + v.plan.capGrowPct + "%｜现金底线 " + v.plan.cashFloorPct + "%\n" + (lines.join("\n") || "计划为空");
    },
  });
  ctx.tools.register({
    name: "shyr_report",
    description: "数据体检：快照覆盖率、缓存文件、抽检结果。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => JSON.stringify(dataReport(dir)),
  });

  ctx.tools.register({
    name: "shyr_pool",
    description: "读取散户YR池子的打分与分层（可买/观察/剔除），返回摘要与可买名单。分析池子前先调用。",
    parameters: { type: "object", properties: { pool: { type: "string", enum: ["all", "cashcow"], description: "all=全池，cashcow=现金牛" } } },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => poolText(readPool(dir, args?.pool === "cashcow" ? "cashcow" : "all")),
  });

  ctx.tools.register({
    name: "shyr_stock",
    description: "查询池子里单只股票的 12 项指标、分层、结论与触发价。",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "6 位代码，如 600036" } },
      required: ["code"],
    },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      const code = String(args.code || "").padStart(6, "0");
      return stockText(readPool(dir, "all").find((r) => r.code === code) || readPool(dir, "cashcow").find((r) => r.code === code) || readPool(dir, "candidates").find((r) => r.code === code));
    },
  });

  ctx.tools.register({
    name: "shyr_url",
    description: "返回散户YR工作台独立窗口的本地只读地址（127.0.0.1）",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => (await ensureServer(dir)).url,
  });






  ctx.tools.register({
    name: "shyr_slowenrich",
    description: "后台慢速补全财务（ulist 50 只/批）：action=start 启动，status 查进度。",
    parameters: { type: "object", properties: { action: { type: "string", enum: ["start", "status"] } } },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      if (args && args.action === "start" && slowEnrichState.status !== "running") {
        runSlowEnrich(dir).catch((e) => { slowEnrichState = { status: "error", text: String(e), done: 0, total: 0, at: Date.now() }; });
        return "财务补全已开始";
      }
      return JSON.stringify(slowEnrichState);
    },
  });


  ctx.tools.register({
    name: "shyr_package",
    description: "更新数据包（财务 2021-2025 / 分红 / 负债率，缺失才下载）：action=start 启动，status 查进度。",
    parameters: { type: "object", properties: { action: { type: "string", enum: ["start", "status"] } } },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      if (args && args.action === "start" && packageState.status !== "running") { runPackage(dir); return "数据包更新已开始"; }
      return JSON.stringify(packageState);
    },
  });

  ctx.tools.register({
    name: "shyr_slowscan",
    description: "后台慢扫全市场（新浪，每页 3 秒）：action=start 启动，status 查进度。",
    parameters: { type: "object", properties: { action: { type: "string", enum: ["start", "status"] } } },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      if (args && args.action === "start" && slowScanState.status !== "running") {
        runSlowScan(dir).catch((e) => { slowScanState = { status: "error", text: String(e), count: 0, page: 0, at: Date.now() }; });
        return "慢扫已开始";
      }
      return JSON.stringify(slowScanState);
    },
  });

  ctx.tools.register({
    name: "shyr_rescan",
    description: "全市场重扫：拉东财全市场快照（5500 只），过硬门槛与粗筛，生成扫描池 CSV 并落盘快照。",
    parameters: {
      type: "object",
      properties: {
        mcapMin: { type: "number", description: "最小总市值（亿），默认 50" },
        listingMin: { type: "number", description: "最少上市年数，默认 3" },
        mode: { type: "string", enum: ["index", "all"], description: "index=宽基成分（约1300），all=全市场" },
        staleDays: { type: "number", description: "快照多少天内复用，默认 7" },
        force: { type: "boolean", description: "强制联网刷新" },
      },
    },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      const r = await rescan(dir, args || {});
      return `${r.mode === "all" ? "全市场" : "宽基成分"} ${r.total} 只 → 合并 ${r.mapped} → 硬门槛 ${r.hard} → 粗筛 ${r.cand}${r.cached ? "（本地快照）" : "（联网）"}；抽检 ${r.checked} 只/偏差 ${r.mismatched}；名单 ${r.csvPath}`;
    },
  });

  ctx.tools.register({
    name: "shyr_refresh",
    description: "拉取最新行情（腾讯批量报价），更新池子里的现价、PB、股息率、比值与触发价。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const codes = [...new Set([...readPool(dir, "all"), ...readPool(dir, "cashcow")].map((r) => r.code))];
      const quotes = await fetchQuotes(codes);
      const r = applyQuotes(dir, quotes);
      return `已刷新 ${r.updated} 只（${Object.keys(quotes).length} 个报价，${r.stamp}）`;
    },
  });

  ctx.tools.register({
    name: "shyr_track",
    description: "散户YR工作台：查看持仓（list）或记一笔买卖（action=buy/sell，需 code/price/shares）。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "buy", "sell"], description: "默认 list" },
        code: { type: "string", description: "6 位代码" },
        price: { type: "number", description: "成交价" },
        shares: { type: "number", description: "股数" },
        note: { type: "string", description: "备注" },
      },
    },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      if (args.action === "buy" || args.action === "sell") {
        try {
          const r = applyTrade(dir, readPool, { ...args, side: args.action });
          return trackingText(tracking(dir, readPool)) + `\n已记录：${r.trade.side === "buy" ? "买入" : "卖出"} ${r.trade.name} ${r.trade.shares} 股 @ ${r.trade.price}`;
        } catch (e) {
          return `记一笔失败：${e instanceof Error ? e.message : String(e)}`;
        }
      }
      return trackingText(tracking(dir, readPool));
    },
  });

  ctx.tools.register({
    name: "shyr_alerts",
    description: "散户YR工作台：持仓风险提示与到档位价提醒（红=警报，黄=提示）。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => alertsText(alerts(dir, readPool)),
  });

  ctx.tools.register({
    name: "shyr_score",
    description: "按 v1.2 规则重算池子分数与分层，并返回新的分布。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async (args) => {
      const name = args?.pool === "cashcow" ? "cashcow" : "all";
      const rows = reScore(readPool(dir, name), readPoolParams(dir));
      writePool(dir, rows, name);
      return poolText(rows);
    },
  });
}
