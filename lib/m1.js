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
  const positions = readPositions(dir).map((p) => {
    const row = poolRow(dir, p.code, readPool);
    const price = row && isNum(row.price) ? row.price : p.cost;
    const value = r2(price * p.shares);
    const pnlPct = p.cost > 0 ? (price - p.cost) / p.cost : 0;
    const weight = s.capital > 0 ? value / s.capital : 0;
    const cashCow = row ? isNum(row.divYield) && row.divYield >= 2 : true;
    const cap = cashCow ? s.singleCapCash : s.singleCapGrowth;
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
  return {
    asof: new Date().toISOString().slice(0, 10),
    capital: s.capital,
    cash: r2(s.capital - totalValue),
    totalValue,
    positions,
  };
}

export function alerts(dir, readPool) {
  const s = readSettings(dir);
  const out = [];
  const held = new Set(readPositions(dir).map((p) => p.code));
  const t = tracking(dir, readPool);
  for (const p of t.positions) {
    if (p.pnlPct <= -20) out.push({ level: "red", code: p.code, name: p.name, text: `浮亏 ${p.pnlPct.toFixed(1)}%（成本 ${p.cost} / 现价 ${p.price}）` });
    if (p.overCap) out.push({ level: "red", code: p.code, name: p.name, text: `仓位 ${p.weight}% 超上限 ${p.capPct}%（${p.divYield >= 2 ? "现金牛" : "成长股"}）` });
    if (isNum(p.netYoy) && p.netYoy <= -30) out.push({ level: "red", code: p.code, name: p.name, text: `净利同比 ${p.netYoy.toFixed(0)}%` });
    if (isNum(p.gm) && p.gm < 20 && !/银行|保险|证券|金融/.test(p.industry || "")) out.push({ level: "yellow", code: p.code, name: p.name, text: `毛利率 ${p.gm.toFixed(1)}% 低于 20%` });
    if (isNum(p.debt) && p.debt > 70 && !/银行|保险|证券|金融/.test(p.industry || "")) out.push({ level: "yellow", code: p.code, name: p.name, text: `负债率 ${p.debt.toFixed(0)}%` });
  }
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
  const order = { red: 0, yellow: 1 };
  out.sort((a, b) => order[a.level] - order[b.level]);
  return { asof: new Date().toISOString().slice(0, 10), alerts: out, red: out.filter((x) => x.level === "red").length, yellow: out.filter((x) => x.level === "yellow").length, settings: s };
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
  appendFileSync(tradesFile(dir), JSON.stringify(rec) + "\n", "utf8");
  return { trade: rec, position: positions.find((p) => p.code === code) || null };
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
