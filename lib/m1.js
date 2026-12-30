/**
 * 散户YR工作台 · M1 状态层：持仓、交易、风险提示。
 * 纯本地文件，无网络。
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const DEFAULT_SETTINGS = {
  capital: 100000,
  singleCapCash: 0.3,
  singleCapGrowth: 0.12,
  twoCapCash: 0.6,
  twoCapGrowth: 0.25,
  cashFloor: 0.4,
};

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const r2 = (v) => Math.round(v * 100) / 100;

function missingCore(r) {
  if (!r) return ['row'];
  const fin = /银行|保险|证券|金融/.test(String(r.industry || ''));
  const req = ['price', 'pb', 'pbPct', 'divYield', 'divYears', 'roe5', 'roeLatest', 'cfoNp', 'revCagr', 'listingYears'];
  if (!r.pePctNa) req.push('pePct');
  if (!fin) req.push('gm', 'gmStd', 'debt');
  const out = [];
  for (const k of req) {
    const v = r[k];
    if (v == null || v === '' || (k === 'price' && !(Number(v) > 0))) out.push(k);
  }
  return out;
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

export function settingsFile(dir) { return path.join(dir, "settings.json"); }
export function positionsFile(dir) { return path.join(dir, "positions.json"); }
export function tradesFile(dir) { return path.join(dir, "trades.jsonl"); }

export function ensureState(dir) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(settingsFile(dir))) writeJson(settingsFile(dir), DEFAULT_SETTINGS);
  if (!existsSync(positionsFile(dir))) writeJson(positionsFile(dir), { positions: [] });
  if (!existsSync(tradesFile(dir))) writeFileSync(tradesFile(dir), "", "utf8");
}

export function readSettings(dir) {
  return { ...DEFAULT_SETTINGS, ...readJson(settingsFile(dir), {}) };
}

export function saveSettings(dir, patch) {
  const s = { ...readSettings(dir), ...patch };
  writeJson(settingsFile(dir), s);
  return s;
}

export function readPositions(dir) {
  const d = readJson(positionsFile(dir), { positions: [] });
  return Array.isArray(d.positions) ? d.positions : [];
}

function savePositions(dir, positions) {
  writeJson(positionsFile(dir), { positions });
}

export function readTrades(dir, limit = 100) {
  try {
    const raw = readFileSync(tradesFile(dir), "utf8").trim();
    if (!raw) return [];
    return raw.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean).slice(-limit).reverse();
  } catch { return []; }
}

function poolRow(dir, code, readPool) {
  return readPool(dir, "all").find((r) => r.code === code)
    || readPool(dir, "cashcow").find((r) => r.code === code)
    || null;
}

/** 档位：现价相对 比值1.0价 / 0.3价 的位置 */
function trancheOf(row, price) {
  if (!row || !isNum(price)) return 0;
  if (isNum(row.ratio03Price) && price <= row.ratio03Price) return 3;
  if (isNum(row.ratio1Price) && price <= row.ratio1Price) return 2;
  return 1;
}

export function tracking(dir, readPool) {
  const s = readSettings(dir);
  let _plan = null;
  try {
    _plan = JSON.parse(readFileSync(path.join(dir, "plan.json"), "utf8"));
    if (isNum(Number(_plan.capital)) && Number(_plan.capital) > 0) s.capital = Number(_plan.capital);
    if (_plan.mode) s.mode = _plan.mode;
  } catch {}
  const positions = readPositions(dir).map((p) => {
    const row = poolRow(dir, p.code, readPool);
    const price = row && isNum(row.price) ? row.price : p.cost;
    const value = r2(price * p.shares);
    const pnlPct = p.cost > 0 ? (price - p.cost) / p.cost : 0;
    const weight = s.capital > 0 ? value / s.capital : 0;
    const cashCow = row ? isNum(row.divYield) && row.divYield >= 2 : true;
    const _pi = ((_plan && _plan.items) || []).find((x) => x.code === p.code);
    const _grp = _pi && _pi.group ? _pi.group : (cashCow ? "B" : "A");
    const _slot = Number((((_plan && _plan.slotCaps) || {})[_grp])) / 100;
    const cap = Number.isFinite(_slot) && _slot > 0 ? _slot : (cashCow ? s.singleCapCash : s.singleCapGrowth);
    const tranche = trancheOf(row, price);
    let next = "持有";
    if (row && row.layer === "可买" && tranche === 3) next = "可加第三档（重仓区）";
    else if (row && row.layer === "可买" && tranche === 2) next = "可建首档 / 加第二档";
    else if (row && row.layer === "可买") next = "等回落至一档价";
    else if (row && row.layer === "观察") next = "观察，不追加";
    return {
      code: p.code,
      name: p.name || (row && row.name) || p.code,
      cost: r2(p.cost),
      shares: p.shares,
      price: r2(price),
      value,
      pnlPct: Math.round(pnlPct * 1000) / 10,
      pnl: r2((price - p.cost) * p.shares),
      weight: Math.round(weight * 1000) / 10,
      capPct: Math.round(cap * 1000) / 10,
      overCap: weight > cap + 1e-9,
      layer: row ? row.layer : "—",
      tranche,
      next,
      ratio: row ? row.ratio : null,
      pbPct: row ? row.pbPct : null,
      roe5: row ? row.roe5 : null,
      roeLatest: row ? row.roeLatest : null,
      cfoNp: row ? row.cfoNp : null,
      total: row ? row.total : null,
      surv: row ? row.surv : null,
      ratio1Price: row ? row.ratio1Price : null,
      ratio03Price: row ? row.ratio03Price : null,
      netYoy: row ? row.netYoy : null,
      gm: row ? row.gm : null,
      debt: row ? row.debt : null,
      industry: row ? row.industry : "",
      subIndustry: row ? row.subIndustry : "",
      region: row ? row.region : "",
      divYield: row ? row.divYield : null,
    };
  });
  const totalValue = r2(positions.reduce((a, p) => a + p.value, 0));
  let cash = Number(s.capital) || 0;
  for (const t of readTrades(dir, 5000)) {
    const amt = Number(t.price || 0) * Number(t.shares || 0);
    if (t.side === "buy") cash -= amt;
    else if (t.side === "sell") cash += amt;
  }
  return {
    asof: new Date().toISOString().slice(0, 10),
    capital: s.capital,
    mode: s.mode || "paper",
    cash: r2(cash),
    totalValue,
    equity: r2(cash + totalValue),
    positions,
  };
}

export function alerts(dir, readPool) {
  const s = readSettings(dir);
  let _plan = null;
  try {
    _plan = JSON.parse(readFileSync(path.join(dir, "plan.json"), "utf8"));
    if (isNum(Number(_plan.capital)) && Number(_plan.capital) > 0) s.capital = Number(_plan.capital);
  } catch {}
  const out = [];
  const held = new Set(readPositions(dir).map((p) => p.code));
  const t = tracking(dir, readPool);
  let _bank = {};
  try { _bank = (JSON.parse(readFileSync(path.join(dir, "snapshots", "bank-metrics.json"), "utf8")).data) || {}; } catch {}
  const _targetOf = (code) => {
    try {
      const it = ((_plan && _plan.items) || []).find((x) => x.code === code);
      if (!it) return 0;
      const cap = Number((_plan && _plan.capital) || 0);
      const floor = Number((_plan && _plan.cashFloorPct) ?? 40);
      const eFloor = Number((_plan && _plan.eCashFloorPct) ?? 20);
      const invest = cap * (1 - floor / 100);
      const alloc = Object.assign({ A: 33.33, B: 33.33, D: 33.34, E: 0 }, (_plan && _plan.allocPct) || {});
      const sum = ["A", "B", "D", "E"].reduce((s, k) => s + Math.max(0, Number(alloc[k]) || 0), 0) || 1;
      const g = it.group || "C";
      const w = g === "C" ? 0 : (Math.max(0, Number(alloc[g]) || 0) / sum);
      const hl = Math.max(1, Number(((_plan && _plan.holdLimits) || {})[g]) || 3);
      const slot = Number(((_plan && _plan.slotCaps) || {})[g]) || 100;
      const budget = g === "E" ? cap * (1 - eFloor / 100) * w : invest * w;
      return Math.round(Math.min(budget / hl, cap * slot / 100));
    } catch { return 0; }
  };
  for (const p of t.positions) {
    const _it = ((_plan && _plan.items) || []).find((x) => x.code === p.code);
    const _isE = !!( _it && (_it.group === "E" || (!_it.group && _plan && _plan.mode === "paper")));
    if (p.pnlPct <= -20) out.push({ level: "red", code: p.code, name: p.name, text: `浮亏 ${p.pnlPct.toFixed(1)}%（成本 ${p.cost} / 现价 ${p.price}）——触发强制复核（基本面/公告/分红）` });
    if (!_isE && p.pnlPct <= -35) out.push({ level: "red", code: p.code, name: p.name, text: `浮亏 ${p.pnlPct.toFixed(1)}% ≥35%——硬止损触发：按规则减仓/退出（不等季报）` });
    if (p.overCap) out.push({ level: "red", code: p.code, name: p.name, text: `仓位 ${p.weight}% 超上限 ${p.capPct}%（${p.divYield >= 2 ? "现金牛" : "成长股"}）` });
    if (isNum(p.netYoy) && p.netYoy <= -30) out.push({ level: "red", code: p.code, name: p.name, text: `净利同比 ${p.netYoy.toFixed(0)}%` });
    if (isNum(p.gm) && p.gm < 20 && !/银行|保险|证券|金融/.test(p.industry || "")) out.push({ level: "yellow", code: p.code, name: p.name, text: `毛利率 ${p.gm.toFixed(1)}% 低于 20%` });
    if (isNum(p.debt) && p.debt > 70 && !/银行|保险|证券|金融/.test(p.industry || "")) out.push({ level: "yellow", code: p.code, name: p.name, text: `负债率 ${p.debt.toFixed(0)}%` });
    const r = (() => { try { return readPool(dir, "union").find((x) => x.code === p.code) || {}; } catch { return {}; } })();
    if (r.layer === "剔除") out.push({ level: "red", code: p.code, name: p.name, text: "已跌出模型（剔除）——按规则应卖出/换马复核" });
    if (isNum(r.roeLatest) && r.roeLatest < 5) out.push({ level: "red", code: p.code, name: p.name, text: `ROE最新 ${r.roeLatest.toFixed(1)}% < 5%——按规则应卖出复核` });
    if (isNum(r.ratio) && r.ratio > 3) out.push({ level: "red", code: p.code, name: p.name, text: `比值 ${r.ratio.toFixed(2)} > 3——按规则应卖出复核` });
    if (isNum(r.pbPct) && r.pbPct > 85) out.push({ level: "yellow", code: p.code, name: p.name, text: `PB分位 ${r.pbPct.toFixed(0)}% > 85%（高估）` });
    const _bm = _bank[p.code];
    if (_bm && /银行/.test(r.industry || "")) {
      const _parts = [];
      if (_bm.npl != null) _parts.push("不良率" + _bm.npl + "%");
      if (_bm.provision != null) _parts.push("拨备" + _bm.provision + "%");
      if (_bm.nim != null) _parts.push("净息差" + _bm.nim + "%");
      if (_bm.cet1 != null) _parts.push("核心一级" + _bm.cet1 + "%");
      const _bad = (_bm.npl != null && _bm.npl > 1.8) || (_bm.provision != null && _bm.provision < 130) || (_bm.nim != null && _bm.nim < 1.3) || (_bm.cet1 != null && _bm.cet1 < 9);
      if (_bad) out.push({ level: "yellow", code: p.code, name: p.name, text: "银行指标偏弱：" + _parts.join(" / ") });
    }
    if (isNum(r.roe5) && isNum(r.roeLatest) && r.roeLatest < r.roe5 * 0.75) out.push({ level: "yellow", code: p.code, name: p.name, text: `ROE最新 ${r.roeLatest.toFixed(1)}% 明显低于 5 年均值 ${r.roe5.toFixed(1)}%（盈利下滑）` });
    const dh = r.div5Years || {};
    const yrs = Object.keys(dh).filter((k) => /^\d{4}$/.test(k)).map(Number).sort((a, b) => a - b);
    if (yrs.length >= 2) {
      const y1 = yrs[yrs.length - 1], y0 = yrs[yrs.length - 2];
      const d1 = Number(dh[String(y1)]) || 0, d0 = Number(dh[String(y0)]) || 0;
      if (d1 <= 0) out.push({ level: "red", code: p.code, name: p.name, text: `${y1} 年度未分红（分红取消/暂停）——按规则应卖出复核` });
      else if (d0 > 0 && d1 < d0 * 0.7) out.push({ level: "red", code: p.code, name: p.name, text: `每股分红 ${y0}→${y1} 从 ${d0} 降至 ${d1}（${((d1 / d0 - 1) * 100).toFixed(0)}%）——分红下降，卖出复核` });
    }
    const _tgt = _targetOf(p.code);
    if (_tgt > 0 && p.value > _tgt * 1.5) out.push({ level: "red", code: p.code, name: p.name, text: `市值 ${p.value} 超单票目标 ${_tgt} 的 ${Math.round((p.value / _tgt - 1) * 100)}%（>150%）——按规则应减到目标` });
    else if (_tgt > 0 && p.value > _tgt * 1.2) out.push({ level: "yellow", code: p.code, name: p.name, text: `市值 ${p.value} 超单票目标 ${_tgt} 的 ${Math.round((p.value / _tgt - 1) * 100)}%——停止加仓` });
    const _fin = /银行|保险|证券|金融/.test(r.industry || "");
    if (isNum(r.payoutTTM) && r.payoutTTM > 100) out.push({ level: "red", code: p.code, name: p.name, text: `派息率TTM ${r.payoutTTM}% > 100%——分红超过盈利，不可持续` });
    if (_fin && isNum(r.payoutTTM) && r.payoutTTM > 80) out.push({ level: "yellow", code: p.code, name: p.name, text: `金融股派息率TTM ${r.payoutTTM}% > 80%` });
    if (!_fin && r.cfoNp != null && Number(r.cfoNp) < 0.8) out.push({ level: "yellow", code: p.code, name: p.name, text: `CFO/净利 ${Number(r.cfoNp).toFixed(2)} < 0.8（现金含量弱）` });
    if (r.landmine && r.landmine.flags) {
      for (const f of r.landmine.flags) {
        out.push({ level: (f.id === "P1" || f.id === "P2" || f.id === "P3") ? "red" : "yellow", code: p.code, name: p.name, text: "财报排雷：" + f.label + " — " + (f.detail || "") });
      }
    }
  }
  // 执行计划中、尚未持仓的标的也要出风险提示
  let planCount = 0;
  try {
    const _u = readPool(dir, "union");
    const _seen = new Set();
    for (const it of ((_plan && _plan.items) || [])) {
      const code = it.code;
      if (!code || held.has(code) || _seen.has(code)) continue;
      _seen.add(code);
      planCount += 1;
      const r = _u.find((x) => x.code === code) || {};
      const name = it.name || r.name || code;
      const fin = /银行|保险|证券|金融/.test(r.industry || "");
      if (isNum(r.netYoy) && r.netYoy <= -30) out.push({ level: "red", code, name, text: `净利同比 ${r.netYoy.toFixed(0)}%` });
      if (!fin && isNum(r.gm) && r.gm < 20) out.push({ level: "yellow", code, name, text: `毛利率 ${r.gm.toFixed(1)}% 低于 20%` });
      if (!fin && isNum(r.debt) && r.debt > 70) out.push({ level: "yellow", code, name, text: `负债率 ${r.debt.toFixed(0)}%` });
      if (r.layer === "剔除") out.push({ level: "red", code, name, text: "已跌出模型（剔除）——执行计划内不宜买入（已持仓则复核卖出）" });
      if (isNum(r.roeLatest) && r.roeLatest < 5) out.push({ level: "red", code, name, text: `ROE最新 ${r.roeLatest.toFixed(1)}% < 5%——执行计划内不宜买入（已持仓则复核卖出）` });
      if (isNum(r.ratio) && r.ratio > 3) out.push({ level: "red", code, name, text: `比值 ${r.ratio.toFixed(2)} > 3——执行计划内不宜买入（已持仓则复核卖出）` });
      if (isNum(r.pbPct) && r.pbPct > 85) out.push({ level: "yellow", code, name, text: `PB分位 ${r.pbPct.toFixed(0)}% > 85%（高估）` });
      const _bm = _bank[code];
      if (_bm && /银行/.test(r.industry || "")) {
        const _parts = [];
        if (_bm.npl != null) _parts.push("不良率" + _bm.npl + "%");
        if (_bm.provision != null) _parts.push("拨备" + _bm.provision + "%");
        if (_bm.nim != null) _parts.push("净息差" + _bm.nim + "%");
        if (_bm.cet1 != null) _parts.push("核心一级" + _bm.cet1 + "%");
        const _bad = (_bm.npl != null && _bm.npl > 1.8) || (_bm.provision != null && _bm.provision < 130) || (_bm.nim != null && _bm.nim < 1.3) || (_bm.cet1 != null && _bm.cet1 < 9);
        if (_bad) out.push({ level: "yellow", code, name, text: "银行指标偏弱：" + _parts.join(" / ") });
      }
      if (isNum(r.roe5) && isNum(r.roeLatest) && r.roeLatest < r.roe5 * 0.75) out.push({ level: "yellow", code, name, text: `ROE最新 ${r.roeLatest.toFixed(1)}% 明显低于 5 年均值 ${r.roe5.toFixed(1)}%（盈利下滑）` });
      const dh = r.div5Years || {};
      const yrs = Object.keys(dh).filter((k) => /^\d{4}$/.test(k)).map(Number).sort((a, b) => a - b);
      if (yrs.length >= 2) {
        const y1 = yrs[yrs.length - 1], y0 = yrs[yrs.length - 2];
        const d1 = Number(dh[String(y1)]) || 0, d0 = Number(dh[String(y0)]) || 0;
        if (d1 <= 0) out.push({ level: "red", code, name, text: `${y1} 年度未分红（分红取消/暂停）——执行计划内不宜买入（已持仓则复核卖出）` });
        else if (d0 > 0 && d1 < d0 * 0.7) out.push({ level: "red", code, name, text: `每股分红 ${y0}→${y1} 从 ${d0} 降至 ${d1}（${((d1 / d0 - 1) * 100).toFixed(0)}%）——执行计划内不宜买入（已持仓则复核卖出）` });
      }
      if (isNum(r.payoutTTM) && r.payoutTTM > 100) out.push({ level: "red", code, name, text: `派息率TTM ${r.payoutTTM}% > 100%——分红超过盈利，不可持续` });
      if (fin && isNum(r.payoutTTM) && r.payoutTTM > 80) out.push({ level: "yellow", code, name, text: `金融股派息率TTM ${r.payoutTTM}% > 80%` });
      if (!fin && r.cfoNp != null && Number(r.cfoNp) < 0.8) out.push({ level: "yellow", code, name, text: `CFO/净利 ${Number(r.cfoNp).toFixed(2)} < 0.8（现金含量弱）` });
      if (r.landmine && r.landmine.flags) {
        for (const f of r.landmine.flags) out.push({ level: (f.id === "P1" || f.id === "P2" || f.id === "P3") ? "red" : "yellow", code, name, text: "财报排雷：" + f.label + " — " + (f.detail || "") });
      }
    }
  } catch {}

  // 组合浮亏
  try {
    const tb = t.positions.reduce((a, p) => a + p.cost * p.shares, 0);
    const tv = t.positions.reduce((a, p) => a + p.value, 0);
    if (tb > 0 && (tv - tb) / tb <= -0.2) out.push({ level: "red", code: "", name: "组合", text: `组合浮亏 ${((tv - tb) / tb * 100).toFixed(0)}% ≥20%——暂停加仓、复核规则（不是自动止损）` });
  } catch {}
  const rows = [...readPool(dir, "all"), ...readPool(dir, "cashcow")];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.code)) continue;
    seen.add(r.code);
    if (r.layer !== "可买" || held.has(r.code)) continue;
    if (isNum(r.ratio1Price) && isNum(r.price) && r.price <= r.ratio1Price) {
      const atHeavy = isNum(r.ratio03Price) && r.price <= r.ratio03Price;
      out.push({ level: "yellow", code: r.code, name: r.name, text: `到档位价（机会）：现价 ${r.price} ≤ ${atHeavy ? "重仓价 " + r.ratio03Price : "一档价 " + r.ratio1Price}` });
    }
  }
  const _dataMap = new Map(rows.map((r) => [r.code, r]));
  for (const a of out) {
    const _r = a.code ? _dataMap.get(a.code) : null;
    a.dataMissing = _r ? missingCore(_r) : [];
  }
  const order = { red: 0, yellow: 1 };
  out.sort((a, b) => order[a.level] - order[b.level]);
  return { asof: new Date().toISOString().slice(0, 10), alerts: out, red: out.filter((x) => x.level === "red").length, yellow: out.filter((x) => x.level === "yellow").length, positionCount: t.positions.length, planCount, settings: s };
}

export function applyTrade(dir, readPool, t) {
  const code = String(t.code || "").padStart(6, "0");
  const side = t.side === "sell" ? "sell" : "buy";
  const price = Number(t.price);
  const shares = Math.round(Number(t.shares));
  if (!/^\d{6}$/.test(code)) throw new Error("代码需 6 位数字");
  if (!isNum(price) || price <= 0) throw new Error("价格必须为正数");
  if (!Number.isFinite(shares) || shares <= 0) throw new Error("股数必须为正整数");
  const row = poolRow(dir, code, readPool);
  if (!row) throw new Error(`池子里没有 ${code}`);
  const positions = readPositions(dir);
  const idx = positions.findIndex((p) => p.code === code);
  const date = t.date?.trim() || new Date().toISOString().slice(0, 10);
  if (side === "buy") {
    if (idx >= 0) {
      const old = positions[idx];
      const total = old.shares + shares;
      positions[idx] = { ...old, cost: (old.cost * old.shares + price * shares) / total, shares: total };
    } else {
      positions.push({ code, name: row.name, cost: price, shares, openedAt: date });
    }
  } else {
    if (idx < 0) throw new Error(`没有持仓 ${code}`);
    const left = positions[idx].shares - shares;
    if (left < 0) throw new Error(`卖出股数超过持仓（${positions[idx].shares}）`);
    if (left === 0) positions.splice(idx, 1);
    else positions[idx] = { ...positions[idx], shares: left };
  }
  savePositions(dir, positions);
  const rec = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, date, code, name: row.name, side, price, shares, note: t.note || "" };
  for (const k of ["strategy", "group", "rule", "reason", "deviation", "paper", "fees", "slippage", "planId"]) {
    if (t[k] !== undefined && t[k] !== null && t[k] !== "") rec[k] = t[k];
  }
  appendFileSync(tradesFile(dir), JSON.stringify(rec) + "\n", "utf8");
  return { trade: rec, position: positions.find((p) => p.code === code) || null };
}


export function editTrade(dir, id, patch) {
  const raw = readFileSync(tradesFile(dir), "utf8").trim();
  const all = raw ? raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const i = all.findIndex((t) => t.id === id);
  if (i < 0) throw new Error("找不到这笔交易");
  const t = all[i];
  if (patch.price != null) { const v = Number(patch.price); if (!Number.isFinite(v) || v <= 0) throw new Error("价格无效"); t.price = v; }
  if (patch.shares != null) { const v = Math.round(Number(patch.shares)); if (!Number.isFinite(v) || v <= 0) throw new Error("股数无效"); t.shares = v; }
  if (patch.date != null && /^\d{4}-\d{2}-\d{2}$/.test(String(patch.date))) t.date = String(patch.date);
  if (patch.note != null) t.note = String(patch.note);
  writeFileSync(tradesFile(dir), all.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  const map = new Map();
  for (const x of all) {
    const cur = map.get(x.code);
    if (x.side === "buy") {
      if (cur) { const total = cur.shares + x.shares; cur.cost = (cur.cost * cur.shares + x.price * x.shares) / total; cur.shares = total; }
      else map.set(x.code, { code: x.code, name: x.name, cost: x.price, shares: x.shares, openedAt: x.date });
    } else if (cur) { cur.shares -= x.shares; if (cur.shares <= 0) map.delete(x.code); }
  }
  savePositions(dir, [...map.values()]);
  return t;
}

export function deleteTrade(dir, id) {
  const raw = readFileSync(tradesFile(dir), "utf8").trim();
  const all = raw ? raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const left = all.filter((t) => t.id !== id);
  writeFileSync(tradesFile(dir), left.map((t) => JSON.stringify(t)).join("\n") + (left.length ? "\n" : ""), "utf8");
  const map = new Map();
  for (const t of left) {
    const cur = map.get(t.code);
    if (t.side === "buy") {
      if (cur) {
        const total = cur.shares + t.shares;
        cur.cost = (cur.cost * cur.shares + t.price * t.shares) / total;
        cur.shares = total;
      } else map.set(t.code, { code: t.code, name: t.name, cost: t.price, shares: t.shares, openedAt: t.date });
    } else if (cur) {
      cur.shares -= t.shares;
      if (cur.shares <= 0) map.delete(t.code);
    }
  }
  savePositions(dir, [...map.values()]);
  return left.length;
}
