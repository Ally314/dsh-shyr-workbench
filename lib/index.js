/**
 * 散户YR工作台 · 宿主端
 * 职责：池子文件读写、v1.2 打分、确定性命令（供面板）、模型工具。
 * 数据目录：~/.dsh/shyr-workbench（可用 DSH_SHyr_DIR 覆盖）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, unlinkSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureState, tracking, alerts, applyTrade, readSettings, saveSettings, readTrades, deleteTrade } from "./m1.js";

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

export function layerOf(r, total) {
  const fin = /银行|保险|证券|金融/.test(String(r.industry || ""));
  if (r.listingYears != null && r.listingYears < 1) return "剔除";
  if (Number.isNaN(r.pb) || Number.isNaN(r.pbPct)) return "剔除";
  if (total < 45) return "剔除";
  if (Number.isFinite(r.netYoy) && r.netYoy <= -80) return "观察";
  const cashCow = Number.isFinite(r.divYield) && r.divYield >= 2;
  if (cashCow) {
    if (!(total >= 60 && r.pbPct <= 40 && Number.isFinite(r.ratio) && r.ratio <= 3)) return "观察";
    if (!fin && !(isNum(r.gm) && r.gm >= 20)) return "观察";
    if (!isNum(r.roeLatest) || r.roeLatest < 5) return "观察";
    return "可买";
  }
  if (!(r.pbPct <= 20 && Number.isFinite(r.netYoy) && r.netYoy <= -20 && r.gm >= 25)) return "观察";
  if (!isNum(r.roeLatest) || r.roeLatest < 5) return "观察";
  return "可买";
}

function conclusionOf(r, total, layer) {
  if (layer === "剔除") return "剔除：未过生存/生意门槛";
  if (layer === "可买") {
    const base = `可买：ROE ${fmt(r.roe5, 0)}%、股息率 ${fmt(r.divYield, 1)}%、PB ${fmt(r.pbPct, 0)}% 分位，比值 ${fmt(r.ratio, 2)}`;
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

function reScore(rows) {
  return rows.map((r) => {
    const s = scoreRow(r);
    const total = s.total;
    const layer = layerOf(r, total);
    return { ...r, ...s.dims, total, layer, conclusion: conclusionOf(r, total, layer) };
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
  const scored = rows.map((r) => (isNum(r.total) && r.layer ? r : reScore([r])[0]));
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
    const secids = chunk.map((c) => (/^[659]/.test(c) ? "1." : "0.") + c).join(",");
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
        fins[y] = JSON.parse(readFileSync(fp, "utf8")).data || {};
        latest = fins[y];
      }
      if (latest) {
        for (const r of all) {
          const f = latest[r.code];
          if (f) {
            if (r.roeLatest == null && f.roe != null) r.roeLatest = Number(f.roe);
            if (r.gm == null && f.gm != null) r.gm = Number(f.gm);
            if (r.netYoy == null && f.netYoy != null) r.netYoy = Number(f.netYoy);
            if (r.revYoy == null && f.revYoy != null) r.revYoy = Number(f.revYoy);
            if (!r.industry && f.industry) r.industry = f.industry;
            if (r.cfoNp == null) {
              for (const y of finYears.slice().reverse()) {
                const fy = fins[y];
                const f3 = fy && fy[r.code];
                if (!f3 || !f3.eps || !f3.cfps) continue;
                const eps = Number(f3.eps), cfps = Number(f3.cfps);
                if (Number.isFinite(eps) && eps > 0 && Number.isFinite(cfps)) { r.cfoNp = Math.round((cfps / eps) * 100) / 100; break; }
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
            r.roeAnnual = r.roeLatest;
            r.roeLatest = r.ttmRoe;
          }
        }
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
    const cand = all.filter((r) => r.watch || (r.mcap >= mcapMin && (r.listingYears == null || r.listingYears >= listingMin) && r.pb > 0 && (r.gm ?? 0) >= 20 && (r.roeLatest ?? -99) >= 3 && (r.netYoy ?? -99) > -80));

    const d = snapshotDir(dir);
    const csvPath = path.join(d, `candidates-${asof}.csv`);
    const header = "代码,名称,现价,总市值亿,PB,ROE最新,营收同比,净利同比,毛利率,股息率,分红年数,PB股息比,行业,地区";
    const lines = cand.map((r) => [r.code, r.name, r.price, r.mcap, r.pb, r.roeLatest, r.revYoy, r.netYoy, r.gm, r.divYield ?? "", r.divYears ?? "", r.ratio ?? "", r.industry, r.region].join(","));
    writeFileSync(csvPath, "\uFEFF" + [header, ...lines].join("\n"), "utf8");
    const poolParams = readPoolParams(dir);
    const scored = hard.map((r) => {
      const base = Object.assign({}, r, { roeLatest: (r.roeAnnual ?? r.roeLatest) });
      const sc = scoreRow(base);
      const total = sc.total;
      let layer = layerOf(base, total);
      if (layer === "可买" && !paramGate(base, poolParams)) layer = "观察";
      return { ...r, ...sc.dims, total, layer, conclusion: conclusionOf(base, total, layer), anchor: (Number(r.divYield) >= 2 ? "牛" : "长") };
    });
    const candRows = scored.map((r) => ({
      code: r.code, name: r.name, industry: r.industry, subIndustry: r.subIndustry || "", region: r.region,
      price: r.price, mcap: r.mcap, pb: r.pb, pbPct: r.pbPct ?? null, divYield: r.divYield ?? null,
      ratio: r.ratio ?? null, roe5: r.roe5 ?? null, roeLatest: r.roeLatest, cfoNp: r.cfoNp ?? null, gm: r.gm,
      netYoy: r.netYoy, revCagr: null, divYears: r.divYears ?? null, listingYears: r.listingYears,
      debt: r.debt ?? null, ttmRoe: r.ttmRoe ?? null, roeAnnual: r.roeAnnual ?? null, pbSrc: r.pbSrc || "A", surv: r.surv, biz: r.biz, ret: r.ret, val: r.val, grow: r.grow,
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
  const snapDir = path.join(dir, "snapshots");
  const finYears = [];
  for (let i = 4; i >= 0; i -= 1) finYears.push(latestAnnualYear() - i);
  const fins = finYears.map((y) => readJsonSafe(path.join(snapDir, `fin-${y}.json`), {}).data || {});
  const latestFin = fins[fins.length - 1][row.code];
  if (latestFin) {
    if (row.roeLatest == null && latestFin.roe != null) row.roeLatest = Number(latestFin.roe);
    if (row.roeAnnual == null && latestFin.roe != null) row.roeAnnual = Number(latestFin.roe);
    if (row.gm == null && latestFin.gm != null) row.gm = Number(latestFin.gm);
    if (row.netYoy == null && latestFin.netYoy != null) row.netYoy = Number(latestFin.netYoy);
    if (row.revYoy == null && latestFin.revYoy != null) row.revYoy = Number(latestFin.revYoy);
    if (!row.industry && latestFin.industry) row.industry = latestFin.industry;
    if (row.cfoNp == null) {
      for (let i = fins.length - 1; i >= 0; i -= 1) {
        const f = fins[i][row.code];
        if (f && f.eps && f.cfps && Number(f.eps) > 0) { row.cfoNp = Math.round((Number(f.cfps) / Number(f.eps)) * 100) / 100; break; }
      }
    }
    const roes = [];
    for (const f of fins) { const x = f[row.code]; if (x && x.roe != null && Number.isFinite(Number(x.roe))) roes.push(Number(x.roe)); }
    if (roes.length >= 3) row.roe5 = Math.round((roes.reduce((a, b) => a + b, 0) / roes.length) * 10) / 10;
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
  const base = Object.assign({}, row, { roeLatest: (row.roeAnnual ?? row.roeLatest) });
  const sc = scoreRow(base);
  const total = sc.total;
  const layer = layerOf(base, total);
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
  return enrichAndScore(dir, Object.assign({}, row));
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
  const need = rows.filter((r) => !r.region && r.mcap >= 30);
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
  cash: { divYield: 2, divYears: 3, pbPct: 60, roe5: 8, roeLatest: 5, cfoNp: 0.8, gm: 20, debt: 70, listingYears: 3 },
  growth: { revCagr: 15, gm: 25, pbPct: 60, netYoy: -80 },
  out: { roeLatest: 3, pbPct: 85, ratio: 3, divYieldMin: 0 },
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
  if (p.out.divYieldMin > 0 && (r.divYield == null || Number(r.divYield) < Number(p.out.divYieldMin))) return false;
  if (r.roeLatest != null && Number(r.roeLatest) < Number(p.out.roeLatest)) return false;
  if (r.pbPct != null && r.ratio != null && Number(r.pbPct) > Number(p.out.pbPct) && Number(r.ratio) > Number(p.out.ratio)) return false;
  const cash = Number(r.divYield) >= 2;
  if (cash) {
    const c = p.cash;
    if (r.divYield != null && Number(r.divYield) < Number(c.divYield)) return false;
    if (r.divYears != null && Number(r.divYears) < Number(c.divYears)) return false;
    if (r.pbPct != null && Number(r.pbPct) > Number(c.pbPct)) return false;
    if (r.roe5 != null && Number(r.roe5) < Number(c.roe5)) return false;
    if (r.roeLatest != null && Number(r.roeLatest) < Number(c.roeLatest)) return false;
    if (r.cfoNp != null && Number(r.cfoNp) < Number(c.cfoNp)) return false;
    if (!fin && r.gm != null && Number(r.gm) < Number(c.gm)) return false;
    if (!fin && r.debt != null && Number(r.debt) >= Number(c.debt)) return false;
    if (r.listingYears != null && Number(r.listingYears) < Number(c.listingYears)) return false;
  } else {
    const g = p.growth;
    if (r.revCagr != null && Number(r.revCagr) < Number(g.revCagr)) return false;
    if (r.gm != null && Number(r.gm) < Number(g.gm)) return false;
    if (r.pbPct != null && Number(r.pbPct) > Number(g.pbPct)) return false;
    if (r.netYoy != null && Number(r.netYoy) <= Number(g.netYoy)) return false;
  }
  return true;
}


/* ---------------- 最终名单（工作台内查看/导出） ---------------- */
function finalList(dir, limitCow = 15, limitGrow = 15) {
  const rows = readPool(dir, "candidates").filter((r) => r.layer === "可买");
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
  return { cow: pick("牛", limitCow, 2), grow: pick("长", limitGrow, 3), asof: today() };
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
  const html = "<html><head><meta charset='utf-8'></head><body><h3>现金牛 " + list.cow.length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + list.cow.map(rowHtml).join("") + "</table><h3>成长 " + list.grow.length + "</h3><table border='1'><tr>" + cols.map((c) => "<th>" + c + "</th>").join("") + "</tr>" + list.grow.map(rowHtml).join("") + "</table></body></html>";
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
function basketToggle(dir, code, source, name) {
  const items = readBasket(dir);
  const i = items.findIndex((x) => x.code === code);
  if (i >= 0) items.splice(i, 1);
  else items.push({ code, source: source || "未标注", name: name || "", at: new Date().toISOString().slice(0, 10) });
  writeBasket(dir, items);
  return items;
}

/* ---------------- 慢扫全市场（3 秒/页，带重试） ---------------- */
let slowScanState = { status: "idle", text: "", count: 0, page: 0, at: 0 };

async function runSlowScan(dir) {
  const started = Date.now();
  slowScanState = { status: "running", text: "慢扫中…", count: 0, page: 0, at: started, started, retries: 0, failed: 0, pages: 0, ms: 0 };
  const rows = [];
  let retries = 0;
  let failed = 0;
  let pages = 0;
  for (let page = 1; page <= 60; page += 1) {
    let arr = null;
    for (let attempt = 0; attempt < 3 && !arr; attempt += 1) {
      const t0 = Date.now();
      try {
        const u = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=" + page + "&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page";
        const res = await fetch(u, { headers: { Referer: "https://finance.sina.com.cn/", "User-Agent": "Mozilla/5.0" } });
        arr = JSON.parse(await res.text());
        slowScanState = { status: "running", text: "第 " + page + " 页", count: rows.length, page, at: Date.now(), started, retries, failed, pages, ms: Date.now() - started, lastMs: Date.now() - t0 };
      } catch (e) {
        retries += 1;
        await sleep(1200 * (attempt + 1));
      }
    }
    if (!arr || !arr.length) { failed += 1; break; }
    rows.push(...arr);
    pages += 1;
    slowScanState = { status: "running", text: "第 " + page + " 页", count: rows.length, page, at: Date.now(), started, retries, failed, pages, ms: Date.now() - started };
    if (arr.length < 100) break;
    await sleep(3000);
  }
  const mapped = mapSina(rows, today());
  writeUniverseSnapshot(dir, today(), mapped);
  slowScanState = { status: "done", text: "慢扫完成：" + mapped.length + " 只 / " + pages + " 页", count: mapped.length, page: pages, at: Date.now(), started, retries, failed, pages, ms: Date.now() - started };
}


/* ---------------- 用当前参数给"手工池"重新打分（研究池/现金牛） ---------------- */
function rescorePools(dir) {
  const params = readPoolParams(dir);
  const out = {};
  for (const name of ["all", "cashcow"]) {
    const rows = readPool(dir, name);
    if (!rows.length) { out[name] = 0; continue; }
    const next = rows.map((r) => {
      const base = Object.assign({}, r, { roeLatest: (r.roeAnnual ?? r.roeLatest) });
      const sc = scoreRow(base);
      let layer = layerOf(base, sc.total);
      if (layer === "可买" && !paramGate(base, params)) layer = "观察";
      return Object.assign({}, r, sc.dims, { total: sc.total, layer, conclusion: conclusionOf(base, sc.total, layer), anchor: (Number(r.divYield) >= 2 ? "牛" : "长") });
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


/* ---------------- 执行方案（计划/档位/PDCA） ---------------- */
function readPlan(dir) {
  const f = path.join(dir, "plan.json");
  try {
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, "utf8"));
      return Object.assign({ capital: 100000, capCowPct: 30, capGrowPct: 12, cashFloorPct: 40, items: [] }, d);
    }
  } catch {}
  return { capital: 100000, capCowPct: 30, capGrowPct: 12, cashFloorPct: 40, items: [] };
}
function writePlan(dir, plan) { writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan), "utf8"); }

function planView(dir) {
  const plan = readPlan(dir);
  const rows = readPool(dir, "union");
  const items = (plan.items || []).map((it) => {
    const r = rows.find((x) => x.code === it.code) || {};
    const price = Number(r.price) || 0;
    const ratio = Number(r.ratio) || 0;
    const lv = price && ratio > 0 ? {
      p1: Math.round(price * Math.sqrt(1.0 / ratio) * 100) / 100,
      p2: Math.round(price * Math.sqrt(0.7 / ratio) * 100) / 100,
      p3: Math.round(price * Math.sqrt(0.3 / ratio) * 100) / 100,
    } : null;
    let stage = "";
    if (lv) stage = price <= lv.p3 ? "重仓区" : price <= lv.p2 ? "二档区" : price <= lv.p1 ? "一档区" : "等待";
    return Object.assign({}, it, { name: it.name || r.name || it.code, price, ratio, lv, stage, filled: it.filled || [] });
  });
  return { plan, items };
}

function pdcaList(dir) {
  const f = path.join(dir, "pdca.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-50);
}


/* ---------------- 选股篮 → 执行计划 ---------------- */
function addBasketToPlan(dir) {
  const items = readBasket(dir);
  const plan = readPlan(dir);
  const rows = readPool(dir, "union");
  let added = 0;
  let skipped = 0;
  for (const it of items) {
    if ((plan.items || []).some((x) => x.code === it.code)) { skipped += 1; continue; }
    const row = rows.find((r) => r.code === it.code);
    if (!row) { skipped += 1; continue; }
    const kind = Number(row.divYield) >= 2 ? "牛" : "长";
    const budget = Math.round((plan.capital || 100000) * (kind === "长" ? (plan.capGrowPct || 12) : (plan.capCowPct || 30)) / 100);
    plan.items.push({ code: it.code, name: row.name, kind, budget, filled: [] });
    added += 1;
  }
  writePlan(dir, plan);
  return { added, skipped, total: plan.items.length };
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
    name: "shyr-final",
    description: "散户YR工作台：按当前参数生成最终名单（牛15+长15）",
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
    name: "shyr-params",
    description: "散户YR工作台：保存池子参数（/shyr-params <base64 json>）",
    handler: async (inv) => {
      try {
        const raw = String(inv?.rawInput || "").trim();
        const data = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        writeFileSync(path.join(dir, "params.json"), JSON.stringify(data), "utf8");
        return { kind: "success", text: "参数已保存" };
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
      return { kind: "success", text: b64({ asof: today(), name, count: rows.length, rows }) };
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
      return { kind: "success", text: b64({ asof: today(), row }) };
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
      const rows = reScore(readPool(dir, name));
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
        return { kind: "success", text: b64({ items: basketToggle(dir, code, d.source, d.name) }) };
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
        const r = addBasketToPlan(dir);
        return { kind: "success", text: `已加入 ${r.added} 只，跳过 ${r.skipped} 只；执行计划共 ${r.total} 只` };
      } catch (e) { return { kind: "error", text: "加入失败：" + String(e) }; }
    },
  });

  ctx.commands.register({
    name: "shyr-plan",
    description: "散户YR工作台：执行计划（档位）视图",
    handler: async () => ({ kind: "success", text: b64(planView(dir)) }),
  });

  ctx.commands.register({
    name: "shyr-plan-config",
    description: "散户YR工作台：保存执行参数（/shyr-plan-config <base64 {capital,...}>）",
    handler: async (inv) => {
      try {
        const d = JSON.parse(Buffer.from(String(inv?.rawInput || ""), "base64").toString("utf8"));
        const plan = readPlan(dir);
        for (const k of ["capital", "capCowPct", "capGrowPct", "cashFloorPct"]) if (d[k] != null) plan[k] = Number(d[k]);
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
        const row = readPool(dir, "union").find((r) => r.code === code);
        if (!row) return { kind: "error", text: "池子里没有 " + code + "，先分析/加入" };
        if (plan.items.some((x) => x.code === code)) return { kind: "error", text: "已在计划里" };
        const kind = Number(row.divYield) >= 2 ? "牛" : "长";
        const autoBudget = Math.round((plan.capital || 100000) * (kind === "长" ? (plan.capGrowPct || 12) : (plan.capCowPct || 30)) / 100);
        plan.items.push({ code, name: row.name, kind, budget: Number(d.budget) || autoBudget, filled: [] });
        writePlan(dir, plan);
        return { kind: "success", text: "已加入计划：" + row.name };
      } catch (e) { return { kind: "error", text: "加入失败：" + String(e) }; }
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
        const frac = level === 1 ? 0.2 : level === 2 ? 0.3 : 0.5;
        const budget = Number(it.budget) || plan.capital * (it.kind === "长" ? plan.capGrowPct / 100 : plan.capCowPct / 100);
        const shares = Math.floor((budget * frac) / row.price / 100) * 100;
        if (shares < 100) return { kind: "error", text: "金额不足买 100 股（" + (budget * frac).toFixed(0) + " 元）" };
        applyTrade(dir, readPool, { code, side: "buy", price: row.price, shares, note: "计划-" + level + "档" });
        it.filled = Array.from(new Set([...(it.filled || []), level]));
        writePlan(dir, plan);
        return { kind: "success", text: "已买入 " + row.name + " " + shares + " 股 @" + row.price + "（" + level + "档）" };
      } catch (e) { return { kind: "error", text: "买入失败：" + String(e) }; }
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
    name: "shyr-trade-delete",
    description: "散户YR工作台：删除一笔交易并重算持仓（/shyr-trade-delete <id>）",
    handler: async (inv) => {
      const id = String(inv?.rawInput || "").trim();
      if (!id) return { kind: "error", text: "缺少交易 id" };
      try {
        const left = deleteTrade(dir, id);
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
    description: "读取用户在【可买Top30】里勾选的股票（代码与名称）。",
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
      try { const l = finalList(dir); out.push("名单生成：OK（牛 " + l.cow.length + " / 长 " + l.grow.length + "）"); } catch (e) { out.push("名单生成：FAIL " + String(e)); }
      try { out.push("扫描池：" + readPool(dir, "candidates").length + " 只"); } catch (e) { out.push("扫描池：FAIL"); }
      return out.join("\n");
    },
  });
  ctx.tools.register({
    name: "shyr_final",
    description: "生成可买Top30名单（牛15+长15）并返回文本摘要。",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },
    execute: async () => {
      const l = finalList(dir);
      return "牛 " + l.cow.length + "：" + l.cow.map((r) => r.name).join("、") + "\n长 " + l.grow.length + "：" + l.grow.map((r) => r.name).join("、");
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
      const rows = reScore(readPool(dir, name));
      writePool(dir, rows, name);
      return poolText(rows);
    },
  });
}
