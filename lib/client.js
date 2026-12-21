window.__ModuleLoader__.load({
	id: "dsh-shyr-workbench",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const h = react.createElement;
		const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

		/* ---------------- 影子会话（避免污染对话） ---------------- */
		const SHADOW_PREFIX = "session-shyr-panel";
		const SHADOW_TITLE = "📊 散户YR工作台 · 面板数据";
		const SHADOW_KEY = "shyr-workbench:shadow-session";
		const g = globalThis;

		function cwdTag(cwd) {
			let hash = 2166136261;
			for (let i = 0; i < cwd.length; i += 1) {
				hash ^= cwd.charCodeAt(i);
				hash = Math.imul(hash, 16777619) >>> 0;
			}
			return hash.toString(36);
		}
		function currentCwd(ctx) {
			try {
				const snap = ctx.get("sessions")?.list?.getSnapshot?.();
				if (snap === undefined) return undefined;
				const byId = snap.byId ?? {};
				const cur = snap.current ?? snap.ids?.[0];
				const direct = cur === undefined ? undefined : byId[cur]?.cwd;
				if (typeof direct === "string" && direct !== "") return direct;
				const rows = Object.values(byId).filter((r) => typeof r?.cwd === "string" && r.cwd !== "");
				rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
				return rows.length ? rows[0].cwd : undefined;
			} catch { return undefined; }
		}
		function remembered(cwd) {
			try {
				const raw = globalThis.localStorage?.getItem(SHADOW_KEY);
				if (!raw) return undefined;
				const p = JSON.parse(raw);
				return p.cwd === cwd && typeof p.sessionId === "string" ? p.sessionId : undefined;
			} catch { return undefined; }
		}
		function remember(cwd, id) {
			try { globalThis.localStorage?.setItem(SHADOW_KEY, JSON.stringify({ cwd, sessionId: id })); } catch {}
		}
		async function shadowId(ctx) {
			const cwd = currentCwd(ctx);
			if (!cwd) return undefined;
			if (g.__shyrShadowId && g.__shyrShadowCwd === cwd) return g.__shyrShadowId;
			const task = (async () => {
				const sessions = ctx.get("sessions");
				if (!sessions || typeof sessions.create !== "function") return undefined;
				const mem = remembered(cwd);
				const candidates = mem ? [mem, `${SHADOW_PREFIX}-${cwdTag(cwd)}-${Date.now().toString(36)}`]
					: [`${SHADOW_PREFIX}-${cwdTag(cwd)}-${Date.now().toString(36)}`];
				for (const id of candidates) {
					try { await sessions.create({ sessionId: id, cwd }); } catch { continue; }
					remember(cwd, id);
					try {
						const scoped = sessions.scope(id);
						await sessions.sessionOf?.(scoped)?.rename?.(SHADOW_TITLE);
					} catch {}
					return id;
				}
				return undefined;
			})();
			g.__shyrShadowId = task;
			g.__shyrShadowCwd = cwd;
			return task.then((id) => {
				if (!id) { g.__shyrShadowId = undefined; g.__shyrShadowCwd = undefined; }
				return id;
			});
		}
		async function runCommand(ctx, line) {
			try {
				const remote = ctx.get("remote");
				if (!remote?.commands?.execute) return "unavailable";
				let sid = await shadowId(ctx);
				if (!sid) {
					try {
						const snap = ctx.get("sessions")?.list?.getSnapshot?.();
						sid = snap?.current || snap?.ids?.[0];
					} catch {}
				}
				if (!sid) return "unavailable";
				const res = await remote.commands.execute(sid, line, []);
				return unwrap(res);
			} catch { return undefined; }
		}
		function unwrap(result) {
			if (result === undefined || result === null) return undefined;
			if (typeof result === "string") return result;
			if (!result.ok) return undefined;
			const value = result.value;
			if (value === null || value === undefined) return undefined;
			const inner = value.result;
			if (inner !== undefined) return inner.kind === "success" && typeof inner.text === "string" ? inner.text : undefined;
			return value.kind === "success" && typeof value.text === "string" ? value.text : undefined;
		}
		function decodeTag(text) {
			if (typeof text !== "string" || !text.startsWith("SHYR1:")) return null;
			try {
				const bin = atob(text.slice(6));
				const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
				return JSON.parse(new TextDecoder().decode(bytes));
			} catch { return null; }
		}

		/* ---------------- 简单 store ---------------- */
		function makeStore(init) {
			let value = init;
			const subs = new Set();
			return {
				get: () => value,
				set: (v) => { value = v; subs.forEach((f) => f(v)); },
				subscribe: (f) => { subs.add(f); return () => subs.delete(f); },
			};
		}
		const poolStore = makeStore({ status: "idle", asof: "", rows: [], name: "all" });
		const revStore = makeStore(0);
		const bumpRev = () => revStore.set(revStore.get() + 1);
		const stockStore = makeStore({ status: "idle", row: null });

		async function refreshPool(ctx, name = "all") {
			poolStore.set({ ...poolStore.get(), status: "loading", name });
			let text = await Promise.race([runCommand(ctx, "/shyr-pool " + name), sleepMs(12000).then(() => "__timeout__")]);
			if (text === "__timeout__") { poolStore.set({ status: "error", asof: "", rows: [], name, raw: "读取超时（12 秒）" }); return; }
			if (text === "unavailable") { await sleepMs(900); text = await runCommand(ctx, "/shyr-pool " + name); }
			const data = decodeTag(text);
			if (!data) { poolStore.set({ status: "error", asof: "", rows: [], name, raw: String(text ?? "(undefined)").slice(0, 160) }); return; }
			poolStore.set({ status: "ok", asof: data.asof || "", rows: data.rows || [], name });
		}
		async function refreshStock(ctx, code) {
			stockStore.set({ status: "loading", row: null });
			let text = await runCommand(ctx, `/shyr-stock ${code}`);
			if (text === "unavailable") { await sleepMs(900); text = await runCommand(ctx, `/shyr-stock ${code}`); }
			const data = decodeTag(text);
			stockStore.set(data?.row ? { status: "ok", row: data.row } : { status: "error", row: null });
		}
		async function rescore(ctx) {
			const t = await runCommand(ctx, "/shyr-rescore");
			if (typeof t === "string") { try { window.alert(t); } catch {} }
			bumpRev();
			await refreshPool(ctx);
		}

		/* ---------------- 样式 ---------------- */
		const CSS = `
html:has(> [data-shell-overlay]) > :nth-child(2){margin-right:min(var(--shyr-w,0px),45vw)!important;transition:margin-right .18s ease-out}
.shyr-panel button{font-family:inherit}
.shyr-tab{border:none;background:transparent;padding:8px 12px;font-size:13px;cursor:pointer;color:inherit;opacity:.55;border-bottom:2px solid transparent}
.shyr-tab.on{opacity:1;font-weight:600;border-bottom-color:#3b82f6}
.shyr-row:hover{background:rgba(127,127,127,.10)}
.shyr-btn{border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer}
.shyr-btn:hover{background:rgba(127,127,127,.12)}
`;
		function ensureCss() {
			if (document.getElementById("shyr-panel-style")) return;
			const s = document.createElement("style");
			s.id = "shyr-panel-style";
			s.textContent = CSS;
			document.head.appendChild(s);
		}

		/* ---------------- 小组件 ---------------- */
		const cardStyle = { border: "1px solid rgba(127,127,127,.28)", borderRadius: 12, padding: "12px 14px", flex: "1 1 120px", minWidth: 110 };
		const kStyle = { fontSize: 11, opacity: .6, marginBottom: 2 };
		const vStyle = { fontSize: 20, fontWeight: 600, letterSpacing: "-.01em" };
		const badge = (layer) => {
			const map = { 可买: ["#1e7b45", "rgba(30,123,69,.14)"], 观察: ["#b7791f", "rgba(183,121,31,.16)"], 剔除: ["#888", "rgba(127,127,127,.16)"], 候选: ["#3b82f6", "rgba(59,130,246,.16)"] };
			const [c, bg] = map[layer] || map["观察"];
			return h("span", { style: { color: c, background: bg, borderRadius: 999, padding: "2px 8px", fontSize: 11, whiteSpace: "nowrap" } }, layer);
		};
		const fmt = (v, n = 2) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(n) : "—");

		const RANK = { 可买: 0, 观察: 1, 剔除: 2 };
		const HEADERS = [
			{ label: "名称", key: "name", type: "s" },
			{ label: "细分", key: "subIndustry", type: "s" },
			{ label: "地区", key: "region", type: "s" },
			{ label: "锚", key: "anchor", type: "s" },
			{ label: "分层", key: "layer", type: "rank" },
			{ label: "比值", key: "ratio", type: "n" },
			{ label: "PB分位", key: "pbPct", type: "n" },
			{ label: "股息", key: "divYield", type: "n" },
			{ label: "总分", key: "total", type: "n" },
		];
		const DEFAULT_PARAMS = {
			cash: { divYield: 2, divYears: 3, pbPct: 60, roe5: 8, roeLatest: 5, cfoNp: 0.8, gm: 20, debt: 70, listingYears: 3 },
			growth: { revCagr: 15, gm: 25, pbPct: 60, netYoy: -80 },
			out: { roeLatest: 3, pbPct: 85, ratio: 3, divYieldMin: 0 },
		};
		function loadParams() {
			try {
				const raw = globalThis.localStorage?.getItem("shyr:params");
				if (!raw) return JSON.parse(JSON.stringify(DEFAULT_PARAMS));
				const d = JSON.parse(raw);
				return { cash: Object.assign({}, DEFAULT_PARAMS.cash, d.cash || {}), growth: Object.assign({}, DEFAULT_PARAMS.growth, d.growth || {}), out: Object.assign({}, DEFAULT_PARAMS.out, d.out || {}) };
			} catch { return JSON.parse(JSON.stringify(DEFAULT_PARAMS)); }
		}
		function passParams(r, p) {
			const cash = Number.isFinite(r.divYield) && r.divYield >= 2;
			if ((p.out.divYieldMin || 0) > 0 && (!Number.isFinite(r.divYield) || r.divYield < p.out.divYieldMin)) return false;
			if (Number.isFinite(r.roeLatest) && r.roeLatest < p.out.roeLatest) return false;
			if (Number.isFinite(r.pbPct) && Number.isFinite(r.ratio) && r.pbPct > p.out.pbPct && r.ratio > p.out.ratio) return false;
			if (cash) {
				const c = p.cash;
				if (Number.isFinite(r.divYield) && r.divYield < c.divYield) return false;
				if (Number.isFinite(r.divYears) && r.divYears < c.divYears) return false;
				if (Number.isFinite(r.pbPct) && r.pbPct > c.pbPct) return false;
				if (Number.isFinite(r.roe5) && r.roe5 < c.roe5) return false;
				if (Number.isFinite(r.roeLatest) && r.roeLatest < c.roeLatest) return false;
				if (Number.isFinite(r.cfoNp) && r.cfoNp < c.cfoNp) return false;
				if (!/银行|保险|证券|金融/.test(r.industry || "") && Number.isFinite(r.gm) && r.gm < c.gm) return false;
				if (!/银行|保险|证券|金融/.test(r.industry || "") && Number.isFinite(r.debt) && r.debt >= c.debt) return false;
				if (Number.isFinite(r.listingYears) && r.listingYears < c.listingYears) return false;
			} else {
				const g = p.growth;
				if (Number.isFinite(r.revCagr) && r.revCagr < g.revCagr) return false;
				if (Number.isFinite(r.gm) && r.gm < g.gm) return false;
				if (Number.isFinite(r.pbPct) && r.pbPct > g.pbPct) return false;
				if (Number.isFinite(r.netYoy) && r.netYoy <= g.netYoy) return false;
			}
			return true;
		}
		function NumField({ label, value, def, onChange, unit, step }) {
			return h("label", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "3px 0" } },
				h("span", { style: { flex: 1, opacity: .85 } }, label),
				def === undefined ? null : h("span", { style: { color: "#e6b800", fontSize: 11, width: 34, textAlign: "right" }, title: "默认值" }, String(def)),
				h("input", {
					type: "number", value, step: step || 0.1,
					onChange: (e) => onChange(e.target.value === "" ? "" : Number(e.target.value)),
					style: { width: 70, fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "1px solid rgba(127,127,127,.35)", background: "transparent", color: "inherit", textAlign: "right" },
				}),
				h("span", { style: { fontSize: 10.5, opacity: .5, width: 30 } }, unit || ""));
		}
		function ParamsModal({ params, setParams, onApply, onClose }) {
			const set = (sec, key, v) => setParams(Object.assign({}, params, { [sec]: Object.assign({}, params[sec], { [key]: v }) }));
			const [showHelp, setShowHelp] = react.useState(false);
			const secTitle = (t, hint) => h("div", { style: { margin: "8px 0 2px" } },
				h("div", { style: { fontSize: 12, fontWeight: 600, color: "#3b82f6" } }, t),
				hint ? h("div", { style: { fontSize: 10.5, opacity: .6, marginTop: 1 } }, hint) : null);
			return h("div", { style: { position: "fixed", inset: 0, zIndex: 2147483600, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center" }, onClick: onClose },
				h("div", { onClick: (e) => e.stopPropagation(), style: { width: 760, maxHeight: "82vh", overflowY: "auto", background: "#24262b", color: "#e8e8e8", borderRadius: 14, padding: 16, boxShadow: "0 20px 60px rgba(0,0,0,.5)" } },
					h("div", { style: { display: "flex", alignItems: "center" } },
						h("div", { style: { fontSize: 15, fontWeight: 600 } }, "池子参数"),
						h("span", { style: { flex: 1 } }),
						h("button", { onClick: onClose, style: { border: "none", borderRadius: 8, background: "#1e7b45", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer", marginLeft: 6 } }, "关闭")),
					h("div", { style: { fontSize: 10.5, opacity: .55, margin: "2px 0 2px" } }, "黄色数字=默认值；当前在已入池股票里筛选；市值/研发占比/ST 暂未接入。"),
					h("div", { onClick: () => setShowHelp((v) => !v), style: { cursor: "pointer", fontSize: 11, color: "#3b82f6", margin: "2px 0 6px", userSelect: "none" } }, (showHelp ? "▾ " : "▸ ") + "扫描池怎么分流？（点开看）"),
					showHelp ? h("div", { style: { fontSize: 10.5, lineHeight: 1.75, background: "rgba(127,127,127,.10)", borderRadius: 8, padding: "6px 8px", margin: "0 0 8px", opacity: .9 } },
						h("div", null, "扫描池"),
						h("div", null, " ├─ 股息 ≥2% → 现金牛线（股息率 / 连续分红 / PB分位 / ROE / CFO / 负债）"),
						h("div", null, " ├─ 股息 <2% → 研究股线（营收CAGR / 毛利 / PB分位 / 净利同比）"),
						h("div", null, " └─ 所有股票 → 出池线（全池股息率 / ROE<3 / PB分位>85 且比值>3）")) : null,
					h("div", { style: { display: "flex", gap: 18, alignItems: "flex-start" } },
						h("div", { style: { flex: 1, minWidth: 0 } },
							secTitle("现金牛线（股息 ≥2%）", "只作用于股息≥2%的股票"),
							h(NumField, { label: "股息率 ≥", def: DEFAULT_PARAMS.cash.divYield, value: params.cash.divYield, onChange: (v) => set("cash", "divYield", v), unit: "%" }),
							h(NumField, { label: "连续分红 ≥", def: DEFAULT_PARAMS.cash.divYears, value: params.cash.divYears, onChange: (v) => set("cash", "divYears", v), unit: "年", step: 1 }),
							h(NumField, { label: "PB 分位 ≤", def: DEFAULT_PARAMS.cash.pbPct, value: params.cash.pbPct, onChange: (v) => set("cash", "pbPct", v), unit: "%", step: 5 }),
							h(NumField, { label: "ROE 5y ≥", def: DEFAULT_PARAMS.cash.roe5, value: params.cash.roe5, onChange: (v) => set("cash", "roe5", v), unit: "%" }),
							h(NumField, { label: "ROE 最新 ≥", def: DEFAULT_PARAMS.cash.roeLatest, value: params.cash.roeLatest, onChange: (v) => set("cash", "roeLatest", v), unit: "%" }),
							h(NumField, { label: "CFO/净利 ≥", def: DEFAULT_PARAMS.cash.cfoNp, value: params.cash.cfoNp, onChange: (v) => set("cash", "cfoNp", v), unit: "倍" }),
							h(NumField, { label: "毛利率 ≥", def: DEFAULT_PARAMS.cash.gm, value: params.cash.gm, onChange: (v) => set("cash", "gm", v), unit: "%" }),
							h(NumField, { label: "负债率 <", def: DEFAULT_PARAMS.cash.debt, value: params.cash.debt, onChange: (v) => set("cash", "debt", v), unit: "%" }),
							h(NumField, { label: "上市 ≥", def: DEFAULT_PARAMS.cash.listingYears, value: params.cash.listingYears, onChange: (v) => set("cash", "listingYears", v), unit: "年", step: 1 })),
						h("div", { style: { flex: 1, minWidth: 0 } },
							secTitle("研究股线（股息 <2%）", "低股息/成长类走这条"),
							h(NumField, { label: "营收 CAGR ≥", def: DEFAULT_PARAMS.growth.revCagr, value: params.growth.revCagr, onChange: (v) => set("growth", "revCagr", v), unit: "%" }),
							h(NumField, { label: "毛利率 ≥", def: DEFAULT_PARAMS.growth.gm, value: params.growth.gm, onChange: (v) => set("growth", "gm", v), unit: "%" }),
							h(NumField, { label: "PB 分位 ≤", def: DEFAULT_PARAMS.growth.pbPct, value: params.growth.pbPct, onChange: (v) => set("growth", "pbPct", v), unit: "%", step: 5 }),
							h(NumField, { label: "净利同比 >", def: DEFAULT_PARAMS.growth.netYoy, value: params.growth.netYoy, onChange: (v) => set("growth", "netYoy", v), unit: "%", step: 5 }))),
					secTitle("出池线（所有股票）", "任一触发即不能进可买"),
					h("div", { style: { display: "flex", flexWrap: "wrap", gap: "0 18px" } },
						h("div", { style: { flex: "1 1 45%", minWidth: 0 } }, h(NumField, { label: "全池股息率 ≥", def: 0, value: params.out.divYieldMin, onChange: (v) => set("out", "divYieldMin", v), unit: "%" })),
						h("div", { style: { flex: "1 1 45%", minWidth: 0 } }, h(NumField, { label: "最新 ROE <", def: DEFAULT_PARAMS.out.roeLatest, value: params.out.roeLatest, onChange: (v) => set("out", "roeLatest", v), unit: "%" })),
						h("div", { style: { flex: "1 1 45%", minWidth: 0 } }, h(NumField, { label: "PB 分位 >", def: DEFAULT_PARAMS.out.pbPct, value: params.out.pbPct, onChange: (v) => set("out", "pbPct", v), unit: "%", step: 5 })),
						h("div", { style: { flex: "1 1 45%", minWidth: 0 } }, h(NumField, { label: "且 比值 >", def: DEFAULT_PARAMS.out.ratio, value: params.out.ratio, onChange: (v) => set("out", "ratio", v), unit: "" }))),
					h("div", { style: { display: "flex", gap: 8, marginTop: 14, justifyContent: "flex-end" } },
						h("button", { className: "shyr-btn", onClick: () => setParams(JSON.parse(JSON.stringify(DEFAULT_PARAMS))) }, "恢复默认"),
						h("button", { className: "shyr-btn", style: { background: "rgba(59,130,246,.18)", borderColor: "#3b82f6", color: "#3b82f6", fontWeight: 600 }, onClick: onApply }, "应用筛选"))));
		}

		function BasketModal({ items, rows, ctx, onRemove, onClear, onClose }) {
			const [outPath, setOutPath] = react.useState("");
			const exportXls = async () => {
				const t = await runCommand(ctx, "/shyr-export-basket");
				if (typeof t === "string" && t.indexOf("已导出") >= 0) setOutPath(t.replace(/^已导出：/, "").trim());
				else window.alert(typeof t === "string" ? t : "导出失败");
			};
			const openFolder = async () => {
				if (!outPath) return;
				await runCommand(ctx, "/shyr-open " + outPath);
			};
			const addToPlan = async () => {
				const t = await runCommand(ctx, "/shyr-plan-add-basket");
				window.alert(typeof t === "string" ? t : "加入失败");
			};
			const T = "20% 18% 8% 8% 9% 9% 28%";
			const head = { display: "grid", gridTemplateColumns: T, padding: "4px 2px", color: "#ff6b35", fontWeight: 700, fontSize: 11, borderBottom: "1px solid rgba(127,127,127,.28)" };
			const line = { display: "grid", gridTemplateColumns: T, padding: "4px 2px", fontSize: 11.5, alignItems: "center", borderBottom: "1px solid rgba(127,127,127,.12)" };
			const groups = {};
			for (const it of items) {
				const g = it.source || "未标注";
				(groups[g] = groups[g] || []).push(it);
			}
			const keys = Object.keys(groups);
			const cell = (r, it) => {
				const row = (rows || {})[it.code] || {};
				const name = it.name || row.name || "";
				return h("div", { key: it.code, style: line },
					h("div", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
						h("b", null, name || it.code), h("span", { style: { fontSize: 10, opacity: .45, marginLeft: 4 } }, it.code)),
					h("div", { style: { fontSize: 10.5, opacity: .8, textAlign: "center", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, row.subIndustry || row.industry || "—"),
					h("div", { style: { fontSize: 10.5, opacity: .8, textAlign: "center" } }, row.region || "—"),
					h("div", { style: { textAlign: "right" } }, fmt(row.ratio)),
					h("div", { style: { textAlign: "right" } }, row.pbPct == null ? "—" : fmt(row.pbPct, 0) + "%"),
					h("div", { style: { textAlign: "right" } }, row.divYield == null ? "—" : fmt(row.divYield, 1) + "%"),
					h("div", { style: { textAlign: "right" } }, h("button", { title: "移除", onClick: () => onRemove(it.code), style: { width: 24, height: 22, borderRadius: 11, border: "none", background: "#c0392b", color: "#fff", fontWeight: 700, fontSize: 12, cursor: "pointer", lineHeight: "22px" } }, "✕")));
			};
			return h("div", { style: { position: "fixed", inset: 0, zIndex: 2147483600, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center" }, onClick: onClose },
				h("div", { onClick: (e) => e.stopPropagation(), style: { width: 640, maxHeight: "82vh", overflowY: "auto", background: "#24262b", color: "#e8e8e8", borderRadius: 14, padding: 16, boxShadow: "0 20px 60px rgba(0,0,0,.5)", fontSize: 12.5 } },
					h("div", { style: { display: "flex", alignItems: "center" } },
						h("div", { style: { fontSize: 15, fontWeight: 600 } }, "🧺 选股篮（" + items.length + "）"),
						h("span", { style: { flex: 1 } }),
						h("button", { onClick: exportXls, style: { border: "none", borderRadius: 8, background: "#3b82f6", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer" } }, "导出为Excel"),
						h("button", { onClick: addToPlan, style: { border: "none", borderRadius: 8, background: "#1e7b45", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer" }, title: "把篮子里全部股票加入【执行】计划（已存在的跳过）" }, "加入执行"),
						outPath ? h("button", { onClick: openFolder, style: { border: "none", borderRadius: 8, background: "rgba(59,130,246,.18)", color: "#3b82f6", padding: "4px 10px", fontSize: 11.5, cursor: "pointer" } }, "打开文件夹") : null,
						h("button", { onClick: onClear, style: { border: "none", borderRadius: 8, background: "#c0392b", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer" } }, "全部取消"),
						h("button", { onClick: onClose, style: { border: "none", borderRadius: 8, background: "#1e7b45", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer", marginLeft: 6 } }, "关闭")),
					h("div", { style: { fontSize: 10.5, opacity: .6, margin: "6px 0" } }, "跨池共享；点【移除】取消单只"),
					h("div", { style: head },
						h("div", null, "名称"), h("div", { style: { textAlign: "center" } }, "细分行业"), h("div", { style: { textAlign: "center" } }, "地区"),
						h("div", { style: { textAlign: "right", cursor: "help" }, title: "PB ÷ 股息率，越高越贵" }, "比值"), h("div", { style: { textAlign: "right" } }, "PB分位"), h("div", { style: { textAlign: "right" } }, "股息"), h("div", { style: { textAlign: "right" } }, "操作")),
					keys.length === 0 ? h("div", { style: { opacity: .6, marginTop: 8 } }, "还没有勾选任何股票") :
						keys.map((k) => h("div", { key: k, style: { marginTop: 8 } },
							h("div", { style: { fontSize: 11.5, color: "#ff6b35", fontWeight: 600, marginBottom: 3 } }, k + "（" + groups[k].length + "）"),
							groups[k].map((it) => cell(null, it))))));
		}

		function ReportModal({ report, onClose }) {
			const c = report.coverage || {};
			const items = [["价格", c.price], ["PB", c.pb], ["ROE", c.roeLatest], ["毛利率", c.gm], ["净利同比", c.netYoy], ["股息率", c.divYield], ["PB 分位", c.pbPct], ["负债率", c.debt], ["地区", c.region], ["细分行业", c.subIndustry]];
			const color = (v) => (v >= 100 ? "#1e7b45" : v >= 90 ? "#b7791f" : "#c0392b");
			return h("div", { style: { position: "fixed", inset: 0, zIndex: 2147483600, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center" }, onClick: onClose },
				h("div", { onClick: (e) => e.stopPropagation(), style: { width: 460, maxHeight: "82vh", overflowY: "auto", background: "#24262b", color: "#e8e8e8", borderRadius: 14, padding: 18, boxShadow: "0 20px 60px rgba(0,0,0,.5)", fontSize: 13 } },
					h("div", { style: { display: "flex", alignItems: "center" } },
						h("div", { style: { fontSize: 16, fontWeight: 600 } }, "🩺 数据体检"),
						h("span", { style: { flex: 1 } }),
						h("button", { onClick: onClose, style: { border: "none", borderRadius: 8, background: "#1e7b45", color: "#fff", padding: "4px 10px", fontSize: 11.5, cursor: "pointer", marginLeft: 6 } }, "关闭")),
					h("div", { style: { fontSize: 12.5, opacity: .8, margin: "6px 0 10px" } }, "数据截至 " + (report.asof || "—") + " · 快照 " + report.rows + " 只"),
					h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 12.5 } },
						h("tbody", null, items.map(([k, v]) => h("tr", { key: k },
							h("td", { style: { padding: "4px 0", opacity: .8 } }, k),
							h("td", { style: { padding: "4px 0", textAlign: "right", fontWeight: 600, color: color(v) } }, v + "%"),
							h("td", { style: { padding: "4px 0", textAlign: "right", fontSize: 11, color: color(v) } }, v >= 100 ? "齐备" : v >= 90 ? "基本齐全" : "缺口"))))),
					h("div", { style: { marginTop: 12, fontSize: 12, fontWeight: 600, color: "#ff6b35" } }, "缓存文件"),
					h("div", { style: { marginTop: 4 } },
						(report.files || []).map((f, i) => h("div", { key: i, style: { display: "flex", justifyContent: "space-between", fontSize: 12, padding: "2px 0", borderBottom: "1px solid rgba(127,127,127,.12)" } },
							h("span", null, f.name),
							h("span", { style: { color: f.date ? "#1e7b45" : "#c0392b" } }, f.date || "缺失"))))));
		}

		function FinalTab({ ctx, onOpenRow, basket, onToggleBasket, onBatch, rev }) {
			const [data, setData] = react.useState({ status: "loading" });
			const [exportPath, setExportPath] = react.useState("");
			const [sort, setSort] = react.useState({ key: null, dir: 0 });
			const [busy, setBusy] = react.useState(false);
			const [msg, setMsg] = react.useState("");
			const selected = new Set((basket || []).map((x) => x.code));
			const load = async () => {
				try {
					const t = await runCommand(ctx, "/shyr-pool candidates");
					const d = decodeTag(t);
					if (!d) { setData({ status: "error", msg: "扫描池取数失败：" + String(t).slice(0, 80) }); return; }
					const rows = (d.rows || []).filter((r) => r.layer === "可买").map((r) => {
						let st = "—";
						if (r.price && r.ratio > 0) {
							const p1 = r.price * Math.sqrt(1.0 / r.ratio);
							const p2 = r.price * Math.sqrt(0.7 / r.ratio);
							const p3 = r.price * Math.sqrt(0.3 / r.ratio);
							st = r.price <= p3 ? "重仓区" : r.price <= p2 ? "二档区" : r.price <= p1 ? "一档区" : "等待 -" + ((r.price / p1 - 1) * 100).toFixed(0) + "%";
						}
						return Object.assign({}, r, { _stage: st });
					});
					const pick = (anchor, limit, cap) => {
						const pool = rows.filter((r) => (Number(r.divYield) >= 2 ? "牛" : "长") === anchor)
							.sort((a, b) => ((b.total || 0) - (a.total || 0)) || ((a.ratio ?? 9e9) - (b.ratio ?? 9e9)));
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
					const cowRows = pick("牛", 15, 2);
					const growRows = pick("长", 15, 3);
					setData({ status: "ok", cow: cowRows, grow: growRows });
					return { cow: cowRows, grow: growRows };

				} catch (e) { setData({ status: "error", msg: String(e) }); }
			};
			react.useEffect(() => { load(); }, [rev]);
			const toggleSelect = (r) => { if (onToggleBasket) onToggleBasket(r.code, "可买Top30", r.name); };
			const allCodes = ((data.cow || []).concat(data.grow || [])).map((r) => r.code);
			const allOn = allCodes.length > 0 && allCodes.every((c) => selected.has(c));
			const selectAll = () => { if (onBatch) onBatch(allCodes, allOn ? "none" : "all", "可买Top30"); };
			const rebuild = async () => {
				setBusy(true);
				try {
					const t = await runCommand(ctx, "/shyr-rescan");
					const started = typeof t === "string" && (t.indexOf("开始") >= 0 || t.indexOf("进行中") >= 0);
					if (started) {
						for (let i = 0; i < 120; i += 1) {
							await sleepMs(1500);
							const raw = await runCommand(ctx, "/shyr-rescan-status");
							let st = null; try { st = JSON.parse(raw); } catch {}
							if (!st || st.status === "running") continue;
							break;
						}
					}
					const res = await load();
					const n = ((res && res.cow) || []).length + ((res && res.grow) || []).length;
					setMsg("已生成：牛 " + ((res && res.cow) || []).length + " / 长 " + ((res && res.grow) || []).length + "（" + new Date().toLocaleTimeString() + "）");
					if (!started) setMsg((m) => m + "；重算未启动：" + String(t).slice(0, 60));
				} catch (e) { setMsg("生成失败：" + String(e)); }
				setBusy(false);
			};
			const exportXls = async () => {
				const t = await runCommand(ctx, "/shyr-export");
				if (typeof t === "string" && t.indexOf("已导出") >= 0) setExportPath(t.replace(/^已导出：/, "").trim());
				else window.alert(typeof t === "string" ? t : "导出失败");
			};
			const openFolder = async () => {
				if (!exportPath) return;
				const t = await runCommand(ctx, "/shyr-open " + exportPath);
				if (typeof t === "string" && t.indexOf("失败") >= 0) window.alert(t);
			};
			if (data.status === "loading") return h("div", { style: { fontSize: 12, opacity: .6 } }, "加载中…");
			if (data.status === "error") return h("div", { style: { fontSize: 12, color: "#c0392b" } }, "读取失败：" + (data.msg || ""));

			const HEAD = [
				{ key: "name", label: "名称", type: "s", align: "left" },
				{ key: "subIndustry", label: "细分行业", type: "s", align: "center" },
				{ key: "region", label: "地区", type: "s", align: "center" },
				{ key: "ratio", label: "比值", type: "n", align: "right" },
				{ key: "pbPct", label: "PB分位", type: "n", align: "right" },
				{ key: "divYield", label: "股息", type: "n", align: "right" },
				{ key: "total", label: "总分", type: "n", align: "right" },
				{ key: "_stage", label: "档位", type: "s", align: "right" },
			];
			const TEMPLATE = "4% 22% 15% 7% 9% 9% 8% 9% 17%";
			const cycle = (key) => setSort((prev) => prev.key !== key ? { key, dir: 1 } : { key, dir: prev.dir === 1 ? -1 : prev.dir === -1 ? 0 : 1 });
			const sorted = (rows) => {
				const list = (rows || []).slice();
				if (!sort.key || sort.dir === 0) return list;
				const hd = HEAD.find((x) => x.key === sort.key);
				list.sort((a, b) => {
					let va = a[hd.key], vb = b[hd.key];
					if (hd.type === "s") {
						va = String(va || "");
						vb = String(vb || "");
						return sort.dir * va.localeCompare(vb, "zh");
					}
					va = Number(va); vb = Number(vb);
					const na = !Number.isFinite(va), nb = !Number.isFinite(vb);
					if (na && nb) return 0;
					if (na) return 1;
					if (nb) return -1;
					return sort.dir * (va - vb);
				});
				return list;
			};
			const headStyle = { display: "grid", gridTemplateColumns: TEMPLATE, padding: "5px 4px", color: "#ff6b35", fontWeight: 700, fontSize: 11.5, borderBottom: "1px solid rgba(127,127,127,.28)" };
			const rowStyle = { display: "grid", gridTemplateColumns: TEMPLATE, padding: "5px 4px", borderBottom: "1px solid rgba(127,127,127,.12)", fontSize: 11.5, alignItems: "center" };
			const block = (title, rows) => h("div", { style: { marginBottom: 14 } },
				h("div", { style: { fontSize: 13, fontWeight: 600, margin: "6px 0" } }, title + "（" + (rows || []).length + "）"),
				h("div", { style: headStyle },
					h("div", null, ""),
					HEAD.map((x) => h("div", { key: x.key, onClick: () => cycle(x.key), style: { textAlign: x.align, cursor: "pointer", userSelect: "none" }, title: (x.key === "ratio" ? "PB ÷ 股息率，越高越贵；点击排序" : "点击排序：升序 → 降序 → 原序") },
						x.label + (sort.key === x.key && sort.dir !== 0 ? (sort.dir === 1 ? " ▲" : " ▼") : "")))),
				sorted(rows).map((r) => h("div", { key: r.code, className: "shyr-row", onClick: () => { if (onOpenRow) onOpenRow(r); }, style: Object.assign({ cursor: "pointer" }, rowStyle) },
					h("div", { onClick: (e) => e.stopPropagation() }, h("input", { type: "checkbox", checked: selected.has(r.code), onChange: () => toggleSelect(r) })),
					h("div", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, h("b", null, r.name), h("span", { style: { fontSize: 10, opacity: .45, marginLeft: 4 } }, r.code)),
					h("div", { style: { fontSize: 10.5, opacity: .75, textAlign: "center", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.subIndustry || r.industry || "—"),
					h("div", { style: { textAlign: "center", fontSize: 10.5, opacity: .75 } }, r.region || "—"),
					h("div", { style: { textAlign: "right" } }, fmt(r.ratio)),
					h("div", { style: { textAlign: "right" } }, fmt(r.pbPct, 0) + "%"),
					h("div", { style: { textAlign: "right" } }, fmt(r.divYield, 1) + "%"),
					h("div", { style: { textAlign: "right", fontWeight: 600 } }, r.total),
					h("div", { style: { textAlign: "right", fontSize: 10.5, color: r._stage === "重仓区" ? "#c0392b" : r._stage === "二档区" ? "#b7791f" : r._stage === "一档区" ? "#1e7b45" : "#666" }, title: "档位：比值≤1.0 一档 / ≤0.7 二档 / ≤0.3 重仓；等待显示还需下跌多少" }, r._stage))));
			return h("div", { style: { height: "100%", overflowY: "auto" } },
				h("div", { style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" } },
					h("button", { className: "shyr-btn", onClick: exportXls, title: "导出当前名单为 Excel" }, "导出 Excel"),
					exportPath ? h("button", { className: "shyr-btn", onClick: openFolder, title: "在资源管理器定位导出文件" }, "打开文件夹") : null,
					h("button", { className: "shyr-btn", onClick: rebuild, title: "按当前参数重算名单", style: busy ? { opacity: .6 } : null }, busy ? "生成中…" : "重新生成"),
					h("button", { className: "shyr-btn", onClick: selectAll, title: "全选/取消当前名单里的所有股票" }, allOn ? "取消全勾" : "全勾"),
					h("span", { style: { fontSize: 11, opacity: .7 } }, "已勾选 " + selected.size + " 只")),
				h("div", { style: { fontSize: 10.5, opacity: .6, marginBottom: 6 } }, "按当前参数从扫描池收敛：同行业上限 牛 2 / 长 3；总分降序" + (msg ? "　·　" + msg : "")),
				((data.cow || []).length < 15 || (data.grow || []).length < 15) ? h("div", { style: { fontSize: 11, color: "#c0392b", marginBottom: 6 } }, "⚠ 不足 15 只：当前参数偏严，可到【池子参数】放宽后再生成") : null,
				block("现金牛", data.cow || []),
				block("成长", data.grow || []));
		}

		function PlanTab({ ctx, rev }) {
			const [data, setData] = react.useState(null);
			const [cfg, setCfg] = react.useState(null);
			const [add, setAdd] = react.useState({ code: "", kind: "牛", budget: 0 });
			const [codeMap, setCodeMap] = react.useState({});
			react.useEffect(() => {
				(async () => {
					try {
						const r = await runCommand(ctx, "/shyr-pool union");
						const d = decodeTag(r);
						if (d) {
							const m = {};
							for (const x of d.rows || []) m[x.code] = x;
							setCodeMap(m);
						}
					} catch (e) {}
				})();
			}, []);
			const onCodeChange = (v) => {
				const code = String(v || "").trim();
				const row = codeMap[code];
				setAdd((prev) => Object.assign({}, prev, { code, kind: row ? (Number(row.divYield) >= 2 ? "牛" : "长") : prev.kind }));
			};
			const [log, setLog] = react.useState("");
			const [logs, setLogs] = react.useState([]);
			const load = async () => {
				const t = await runCommand(ctx, "/shyr-plan");
				const d = decodeTag(t);
				if (d) { setData(d); setCfg(Object.assign({}, d.plan)); }
				const tl = await runCommand(ctx, "/shyr-pdca");
				const dl = decodeTag(tl);
				if (dl) setLogs(dl.items || []);
			};
			react.useEffect(() => { load(); }, [rev]);
			const saveCfg = async () => {
				await runCommand(ctx, "/shyr-plan-config " + b64json({ capital: Number(cfg.capital), capCowPct: Number(cfg.capCowPct), capGrowPct: Number(cfg.capGrowPct), cashFloorPct: Number(cfg.cashFloorPct) }));
				load();
			};
			const addItem = async () => {
				if (!add.code.trim()) return;
				const t = await runCommand(ctx, "/shyr-plan-add " + b64json({ code: add.code.trim(), kind: add.kind, budget: Number(add.budget) || 0 }));
				if (typeof t === "string" && t.indexOf("失败") >= 0) window.alert(t);
				setAdd({ code: "", kind: "牛", budget: 0 });
				load();
			};
			const buy = async (code, level) => {
				const t = await runCommand(ctx, "/shyr-plan-buy " + b64json({ code, level }));
				window.alert(typeof t === "string" ? t : "失败");
				load();
			};
			const remove = async (code) => {
				await runCommand(ctx, "/shyr-plan-remove " + code);
				load();
			};
			const addLog = async () => {
				if (!log.trim()) return;
				await runCommand(ctx, "/shyr-pdca-add " + log.trim());
				setLog("");
				load();
			};
			if (!data) return h("div", { style: { fontSize: 12, opacity: .6 } }, "加载中…");
			const items = data.items || [];
			const pending = items.reduce((n, it) => n + [1, 2, 3].filter((x) => !(it.filled || []).includes(x) && it.lv && it.price <= it.lv["p" + x]).length, 0);
			const TIPS = {
				capital: "账户总资金，所有百分比和档位金额都以它为基数（默认 100000 元）",
				capCowPct: "单只『现金牛』（股息率≥2%）最多投入总资金的比例；默认 30% = 10 万里的 3 万",
				capGrowPct: "单只『成长/研究股』（股息率<2%）最多投入总资金的比例；默认 12% = 1.2 万",
				cashFloorPct: "账户至少保留的现金比例，防止满仓；默认 40% = 至少留 4 万，最多投 6 万",
			};
			const numField = (label, k, unit) => h("div", { style: { display: "flex", alignItems: "center", gap: 4, fontSize: 11.5 } },
				h("span", { style: { opacity: .7, cursor: "help", borderBottom: "1px dotted rgba(127,127,127,.5)" }, title: TIPS[k] || "" }, label),
				h("input", { type: "number", value: cfg[k], onChange: (e) => setCfg(Object.assign({}, cfg, { [k]: e.target.value })), style: { width: 80, fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "1px solid rgba(127,127,127,.35)", background: "transparent", color: "inherit", textAlign: "right" } }),
				h("span", { style: { opacity: .5, fontSize: 10.5 } }, unit));
			return h("div", { style: { height: "100%", overflowY: "auto" } },
				h("div", { style: { display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 8 } },
					numField("总资金", "capital", "元"), numField("牛上限", "capCowPct", "%"), numField("长上限", "capGrowPct", "%"), numField("现金底线", "cashFloorPct", "%"),
					h("button", { className: "shyr-btn", onClick: saveCfg }, "保存参数")),
				h("div", { style: { fontSize: 11, opacity: .65, marginBottom: 2 } }, "计划 " + items.length + " 只；目前到档可买 " + pending + " 档"),
				h("div", { title: "可买=模型认为便宜且质量过关；档位=按比值分批（比值≤1.0 一档 / ≤0.7 二档 / ≤0.3 重仓）。可买不等于立刻买，也不等于已到档。", style: { fontSize: 10.5, opacity: .55, marginBottom: 6, cursor: "help", borderBottom: "1px dotted rgba(127,127,127,.35)", display: "inline-block" } }, "可买 ≠ 到档：可买只是过了模型，真正加仓要等比值降到对应档位"),
				h("div", { style: { display: "flex", gap: 6, alignItems: "center", marginBottom: 8, flexWrap: "wrap" } },
					h("input", { value: add.code, onChange: (e) => onCodeChange(e.target.value), placeholder: "代码", style: { width: 90, fontSize: 12, padding: "4px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" } }),
					h("button", { className: "shyr-btn", onClick: () => setAdd(Object.assign({}, add, { kind: add.kind === "牛" ? "长" : "牛" })), title: "类别：股息率≥2% 为牛（现金牛），<2% 为长（成长/研究）；输入代码会自动判定" }, add.kind),
					h("input", { type: "number", value: add.budget, onChange: (e) => setAdd(Object.assign({}, add, { budget: e.target.value })), placeholder: "预算(可空)", style: { width: 100, fontSize: 12, padding: "4px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" } }),
					h("button", { className: "shyr-btn", onClick: addItem }, "加入计划")),
				items.length > 0 ? h("div", { style: { display: "flex", gap: 6, alignItems: "center", fontSize: 10.5, opacity: .6, padding: "3px 2px", marginBottom: 2, borderBottom: "1px solid rgba(127,127,127,.28)", whiteSpace: "nowrap" } },
					h("span", { style: { width: 92 } }, "名称/代码"),
					h("span", { style: { width: 28 } }, "类别"),
					h("span", { style: { width: 52, textAlign: "right" } }, "现价"),
					h("span", { style: { width: 44, textAlign: "right", cursor: "help" }, title: "PB ÷ 股息率，越高越贵" }, "比值"),
					h("span", { style: { width: 150, textAlign: "center" } }, "档位价（一 / 二 / 重）"),
					h("span", { style: { width: 70 } }, "状态"),
					h("span", { style: { width: 130 } }, "按档买入")) : null,
								items.length === 0 ? h("div", { style: { opacity: .6, fontSize: 12, marginBottom: 8 } }, "计划为空：把候选代码加进来，会自动算出三档价。") :
					items.map((it) => {
						const st = it.stage || "等待";
						const color = st === "重仓区" ? "#c0392b" : st === "二档区" ? "#b7791f" : st === "一档区" ? "#1e7b45" : "#666";
						const filled = it.filled || [];
						return h("div", { key: it.code, style: { display: "flex", gap: 6, alignItems: "center", padding: "5px 2px", borderBottom: "1px solid rgba(127,127,127,.12)", fontSize: 11.5, flexWrap: "wrap" } },
							h("span", { style: { width: 92, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, h("b", null, it.name), h("span", { style: { opacity: .45, fontSize: 10, marginLeft: 4 } }, it.code)),
							h("span", { style: { width: 28, color: it.kind === "牛" ? "#1e7b45" : "#3b82f6" } }, it.kind),
							h("span", { style: { width: 52, textAlign: "right" } }, fmt(it.price)),
							h("span", { style: { width: 44, textAlign: "right", opacity: .7 } }, fmt(it.ratio)),
							h("span", { style: { width: 150, textAlign: "center", fontSize: 10.5, opacity: .75, fontVariantNumeric: "tabular-nums" } }, it.lv ? it.lv.p1.toFixed(2) + " / " + it.lv.p2.toFixed(2) + " / " + it.lv.p3.toFixed(2) : "—"),
							h("span", { style: { width: 70, color, fontWeight: 600, cursor: "help" }, title: it.lv ? "现价 " + it.price + "，一档价 " + it.lv.p1 + "；还差 " + (it.price > it.lv.p1 ? ((it.price / it.lv.p1 - 1) * 100).toFixed(0) + "%" : "已到") : "" }, st === "等待" && it.lv && it.price > it.lv.p1 ? "等待 -" + ((it.price / it.lv.p1 - 1) * 100).toFixed(0) + "%" : st),
							[1, 2, 3].map((lv) => h("button", {
								key: lv, className: "shyr-btn", style: { padding: "1px 6px", fontSize: 10.5, opacity: (filled.includes(lv) ? .4 : 1) },
								title: "按 " + ["一", "二", "重"][lv - 1] + "档金额买入",
								onClick: () => buy(it.code, lv),
							}, filled.includes(lv) ? "已买" + lv : ["买1", "买2", "买3"][lv - 1])),
							h("button", { className: "shyr-btn", style: { padding: "1px 6px", fontSize: 10.5 }, onClick: () => remove(it.code) }, "✕"));
					}),
				h("div", { style: { marginTop: 14 } },
					h("div", { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, "PDCA 日志"),
					h("div", { style: { display: "flex", gap: 6 } },
						h("input", { value: log, onChange: (e) => setLog(e.target.value), placeholder: "记一条：P/D/C/A + 内容", style: { flex: 1, fontSize: 12, padding: "4px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" } }),
						h("button", { className: "shyr-btn", onClick: addLog }, "记录")),
					(logs.slice(-8).reverse()).map((x, i) => h("div", { key: i, style: { fontSize: 11, opacity: .75, padding: "3px 0", borderBottom: "1px solid rgba(127,127,127,.1)" } }, (x.at || "").slice(0, 10) + "  " + x.text))));
		}

		class TabBoundary extends react.Component {
			constructor(props) { super(props); this.state = { err: null }; }
			static getDerivedStateFromError(e) { return { err: e }; }
			render() {
				if (this.state.err) return h("div", { style: { padding: 12, fontSize: 12, color: "#c0392b", lineHeight: 1.6 } }, "这个页面出错了：" + String((this.state.err && this.state.err.message) || this.state.err));
				return this.props.children;
			}
		}

		function MultiPick({ label, options, selected, onChange }) {
			const [open, setOpen] = react.useState(false);
			const toggle = (v) => {
				const n = new Set(selected);
				if (n.has(v)) n.delete(v); else n.add(v);
				onChange(n);
			};
			return h("div", { style: { position: "relative" } },
				h("button", { className: "shyr-btn", onClick: () => setOpen(!open), style: { whiteSpace: "nowrap" } },
					label + (selected.size ? " (" + selected.size + ")" : "") + " ▾"),
				open ? h("div", { style: { position: "absolute", zIndex: 30, top: "100%", left: 0, marginTop: 4, background: "#24262b", color: "#e6e6e6", border: "1px solid rgba(127,127,127,.45)", borderRadius: 10, padding: 8, width: 210, maxHeight: 230, overflowY: "auto", boxShadow: "0 10px 28px rgba(0,0,0,.45)" } },
					options.length === 0 ? h("div", { style: { fontSize: 11, opacity: .6 } }, "无选项") :
						options.map((v) => h("label", { key: v, style: { display: "flex", gap: 6, alignItems: "center", fontSize: 12, padding: "3px 4px", cursor: "pointer" } },
							h("input", { type: "checkbox", checked: selected.has(v), onChange: () => toggle(v) }),
							v))) : null);
		}
		function PoolTab({ rows, onPick, onRescore, layer, setLayer, query, setQuery, sort, setSort, poolName, setPoolName, onDetach, onRescan, onSlowScan, onPackage, onAnalyze, onReport, onApplyParams, report, setReport, basket, onToggleBasket, onRemoveRow, onBatch, anchor, setAnchor, subs, setSubs, regions, setRegions, params, setParams, applied, setApplied }) {
			const [paramsOpen, setParamsOpen] = react.useState(false);
			const [codeInput, setCodeInput] = react.useState("");
			const poolLabel = ({ union: "全部池", all: "研究池", cashcow: "现金牛", candidates: "扫描池" })[poolName] || poolName;
			const subOpts = [...new Set(rows.map((r) => r.subIndustry).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), "zh"));
			const regionOpts = [...new Set(rows.map((r) => r.region).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), "zh"));
			const filtered = rows.filter((r) => (anchor === "全部" || (anchor === "牛" ? Number(r.divYield) >= 2 : !(Number(r.divYield) >= 2))) && (layer === "全部" || r.layer === layer) &&
				(subs.size === 0 || subs.has(r.subIndustry)) &&
				(regions.size === 0 || regions.has(r.region)) &&
				(query === "" || String(r.name).includes(query) || String(r.code).includes(query)) &&
				(!applied || passParams(r, applied)));
			const list = filtered.slice();
			if (sort && sort.dir !== 0) {
				const hd = HEADERS.find((x) => x.key === sort.key);
				if (hd) list.sort((a, b) => {
					if (hd.type === "s") return sort.dir * String(a[hd.key] ?? "").localeCompare(String(b[hd.key] ?? ""), "zh");
					let va = hd.type === "rank" ? (RANK[a.layer] ?? 9) : Number(a[hd.key]);
					let vb = hd.type === "rank" ? (RANK[b.layer] ?? 9) : Number(b[hd.key]);
					const na = !Number.isFinite(va), nb = !Number.isFinite(vb);
					if (na && nb) return 0;
					if (na) return 1;
					if (nb) return -1;
					return sort.dir * (va - vb);
				});
			}
			const cycle = (key) => setSort((prev) => prev.key !== key ? { key, dir: 1 } : { key, dir: prev.dir === 1 ? -1 : prev.dir === -1 ? 0 : 1 });
			const allChecked = list.length > 0 && list.every((r) => (basket || []).some((x) => x.code === r.code));
			const count = { 可买: 0, 观察: 0, 剔除: 0 };
			rows.forEach((r) => { count[r.layer] = (count[r.layer] || 0) + 1; });
			return h("div", { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 } },
				h("div", { style: { display: "flex", gap: 8, marginBottom: 10 } },
					h("div", { style: cardStyle }, h("div", { style: kStyle }, "可买"), h("div", { style: { ...vStyle, color: "#1e7b45" } }, count["可买"] || 0)),
					h("div", { style: cardStyle }, h("div", { style: kStyle }, "观察"), h("div", { style: vStyle }, count["观察"] || 0)),
					h("div", { style: cardStyle }, h("div", { style: kStyle }, "剔除"), h("div", { style: { ...vStyle, opacity: .6 } }, count["剔除"] || 0))),
				h("div", { style: { display: "flex", gap: 6, alignItems: "center", margin: "10px 0", flexWrap: "wrap" } },
					h("span", { style: { fontSize: 11, opacity: .55 } }, "池子"),
					[["union", "全部池", "三个池子合并去重（研究池优先，约 3,000 只）"], ["all", "研究池", "手工研究、持续跟踪的底池（当前 79 只）"], ["cashcow", "现金牛", "有护城河的高股息池（当前 100 只）"], ["candidates", "扫描池", "全市场扫描 + 参数筛选的结果（约 2,800 只）"]].map(([k, label, tip]) => h("button", {
						key: k, className: "shyr-btn", title: tip,
						style: poolName === k ? { background: "rgba(30,123,69,.14)", borderColor: "#1e7b45", color: "#1e7b45", fontWeight: 600 } : null,
						onClick: () => setPoolName(k),
					}, label)),
					h("span", { style: { width: 1, height: 16, background: "rgba(127,127,127,.3)", margin: "0 4px" } }),
					h("span", { style: { fontSize: 11, opacity: .55 } }, "锚"),
					[["全部", "全部"], ["牛", "牛"], ["长", "长"]].map(([k, label]) => h("button", {
						key: k, className: "shyr-btn",
						style: anchor === k ? { background: "rgba(30,123,69,.14)", borderColor: "#1e7b45", color: "#1e7b45", fontWeight: 600 } : null,
						onClick: () => setAnchor(k),
					}, label)),
					h("span", { style: { width: 1, height: 16, background: "rgba(127,127,127,.3)", margin: "0 4px" } }),
					h("span", { style: { fontSize: 11, opacity: .55 } }, "分层"),
					["全部", "可买", "观察", "剔除"].map((x) => h("button", {
						key: x, className: "shyr-btn",
						style: layer === x ? { background: "rgba(59,130,246,.14)", borderColor: "#3b82f6", color: "#3b82f6" } : null,
						onClick: () => setLayer(x),
					}, x))),
				h("div", { style: { display: "flex", gap: 6, alignItems: "center", marginBottom: 6, flexWrap: "wrap" } },
					h("span", { style: { fontSize: 11, opacity: .55, width: 30 } }, "搜索"),
					h("input", {
						value: query, onChange: (e) => setQuery(e.target.value), placeholder: "代码 / 名称",
						style: { flex: "1 1 140px", minWidth: 90, fontSize: 12, padding: "5px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" },
					}),
					h("span", { style: { width: 1, height: 16, background: "rgba(127,127,127,.3)", margin: "0 4px" } }),
					h("span", { style: { fontSize: 11, opacity: .55 } }, "单票"),
					h("input", {
						value: codeInput, onChange: (e) => setCodeInput(e.target.value), placeholder: "6 位代码",
						style: { width: 92, fontSize: 12, padding: "5px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" },
					}),
					h("button", { className: "shyr-btn", onClick: () => codeInput.trim() && onAnalyze(codeInput.trim()), title: "分析任意代码并给分" }, "分析"),
					h("span", { style: { width: 1, height: 16, background: "rgba(127,127,127,.3)", margin: "0 4px" } }),
					h("span", { style: { fontSize: 11, opacity: .55 } }, "筛选"),
					h(MultiPick, { label: "细分", options: subOpts, selected: subs, onChange: setSubs }),
					h(MultiPick, { label: "地区", options: regionOpts, selected: regions, onChange: setRegions }),
					(subs.size || regions.size) ? h("button", { className: "shyr-btn", onClick: () => { setSubs(new Set()); setRegions(new Set()); }, title: "清空细分/地区筛选" }, "清空") : null),
				h("div", { style: { display: "flex", gap: 6, alignItems: "center", marginBottom: 6, flexWrap: "wrap" } },
					h("span", { style: { fontSize: 11, opacity: .55, width: 30 } }, "刷新"),
					h("button", { className: "shyr-btn", onClick: onRescan, title: "用本地快照 + 当前参数重算打分与扫描池（不联网）" }, "⟳ 重新筛选"),
					h("button", { className: "shyr-btn", onClick: onSlowScan, title: "后台每页 3 秒抓全市场列表，避开限流" }, "⏳ 慢扫全市场"),
					h("button", { className: "shyr-btn", onClick: onPackage, title: "下载/补齐财务、分红、负债率（缺哪年下哪年）" }, "📦 更新数据包"),
					h("span", { style: { width: 1, height: 16, background: "rgba(127,127,127,.3)", margin: "0 4px" } }),
					h("span", { style: { fontSize: 11, opacity: .55 } }, "数据"),
					h("button", { className: "shyr-btn", onClick: onReport, title: "数据覆盖率与抽检" }, "🩺 数据体检"),
					h("button", { className: "shyr-btn", onClick: () => setParamsOpen(true), style: applied ? { borderColor: "#3b82f6", color: "#3b82f6" } : null, title: "调整入池/剔除阈值" }, "池子参数"),
					),
				applied ? h("div", { style: { display: "flex", alignItems: "center", gap: 8, fontSize: 10.5, color: "#3b82f6", marginBottom: 4 } },
					h("span", { title: "参数闸门只筛阈值；可买还要过打分闸门（总分≥60、PB分位≤40%、比值≤3 等）" }, "已按参数筛选：" + list.length + " 只（其中可买 " + list.filter((r) => r.layer === "可买").length + "）"),
					h("button", { className: "shyr-btn", style: { padding: "1px 7px", fontSize: 10.5 }, onClick: () => setApplied(null) }, "取消参数筛选")) : null,
				report ? h(ReportModal, { report, onClose: () => setReport(null) }) : null,
				paramsOpen ? h(ParamsModal, { params, setParams, onClose: () => setParamsOpen(false), onApply: () => { setApplied(params); try { localStorage.setItem("shyr:params", JSON.stringify(params)); } catch {} setParamsOpen(false); if (onApplyParams) onApplyParams(params); } }) : null,
				h("div", { style: { fontSize: 11, opacity: .55, marginBottom: 4 } }, `${list.length} 只 · 点列名排序 · 点行看个股`),
				h("div", { style: { flex: "1 1 0", minHeight: 0, overflowY: "auto", width: "100%", minWidth: 0 } },
					h("table", { style: { width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: 11.5 } },
						h("colgroup", null,
							[5, 18, 13, 7, 6, 8, 7, 10, 9, 9, 8].map((w, i) => h("col", { key: i, style: { width: w + "%" } }))),
						h("thead", null,
							h("tr", null,
								h("th", { style: { padding: "6px 4px", textAlign: "left", position: "sticky", top: 0, zIndex: 2, background: "Canvas" } }, h("input", { type: "checkbox", checked: allChecked, title: allChecked ? "取消全选（清出篮子）" : "全选当前列表，加入篮子", onChange: () => onBatch && onBatch(list.map((r) => r.code), allChecked ? "none" : "all", poolLabel) })),
								HEADERS.map((x) => h("th", {
									key: x.key, onClick: () => cycle(x.key),
									style: { padding: "6px 4px", textAlign: (x.key === "name" || x.type === "s") ? "left" : "right", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap", color: "#ff6b35", fontWeight: 700, position: "sticky", top: 0, zIndex: 2, background: "Canvas" },
									title: (x.key === "ratio" ? "PB ÷ 股息率，越高越贵；点击排序" : "点击切换：升序 → 降序 → 原序"),
								}, x.label + (sort.key === x.key && sort.dir !== 0 ? (sort.dir === 1 ? " ▲" : " ▼") : ""))),
								h("th", { style: { padding: "6px 4px" } }, ""))),
						h("tbody", null,
							list.map((r) => h("tr", {
								key: r.code, className: "shyr-row", onClick: () => onPick(r.code), style: { cursor: "pointer" },
							},
								h("td", { style: { padding: "5px 4px" }, onClick: (e) => e.stopPropagation() },
									h("input", { type: "checkbox", checked: (basket || []).some((x) => x.code === r.code), onChange: () => onToggleBasket(r.code, poolLabel, r.name) })),
								h("td", { style: { padding: "5px 4px", overflow: "hidden" } },
									h("div", { style: { fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, r.name),
									h("div", { style: { fontSize: 10, opacity: .5 } }, r.code)),
								h("td", { style: { padding: "5px 4px", opacity: .8, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, title: r.subIndustry || "" }, r.subIndustry || "—"),
								h("td", { style: { padding: "5px 4px", opacity: .8, whiteSpace: "nowrap" } }, r.region || "—"),
								h("td", { style: { padding: "5px 4px", textAlign: "center" } }, Number(r.divYield) >= 2 ? "牛" : "长"),
								h("td", { style: { padding: "5px 4px", textAlign: "right" } }, badge(r.layer)),
								h("td", { style: { padding: "5px 4px", textAlign: "right" } }, fmt(r.ratio)),
								h("td", { style: { padding: "5px 4px", textAlign: "right" } }, fmt(r.pbPct, 0) + "%"),
								h("td", { style: { padding: "5px 4px", textAlign: "right" } }, fmt(r.divYield, 1) + "%"),
								h("td", { style: { padding: "5px 4px", textAlign: "right", fontWeight: 600 } }, r.total ?? "—"),
								h("td", { style: { padding: "5px 4px", textAlign: "right" }, onClick: (e) => e.stopPropagation() },
									(poolName === "all" || poolName === "cashcow") ? h("button", { title: "从本池移除", onClick: () => onRemoveRow && onRemoveRow(r.code), style: { width: 16, height: 16, borderRadius: 8, border: "none", background: "#c0392b", color: "#fff", fontSize: 10, lineHeight: "16px", cursor: "pointer", padding: 0 } }, "✕") : null))))))
				,
				h("div", { style: { display: "flex", gap: 8, marginTop: 12 } },
					h("button", { className: "shyr-btn", onClick: onRescore, title: "按 v1.2 规则重算当前池子的分数与分层" }, "重新打分"),
					h("button", { className: "shyr-btn", onClick: onDetach, title: "弹出独立窗口，可拖到副屏" }, "⧉ 独立窗口"),
					h("button", { className: "shyr-btn", onClick: () => onPick(""), title: "清除个股页当前选中" }, "清空选择")),
			);
		}

		const fnum = (v, n) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(n) : "—");
		const isFinInd = (r) => /银行|保险|证券|金融/.test(r.industry || "");
		function healthRows(r) {
			const out = [];
			const add = (k, v, std, s) => out.push({ k, v, std, s });
			add("PB", fnum(r.pb, 2), "越低越好", "good");
			const pp = r.pbPct;
			add("PB 分位", Number.isFinite(pp) ? fnum(pp, 0) + "%" : "—", "≤20% 便宜 / ≤40% 合理",
				Number.isFinite(pp) ? (pp <= 20 ? "good" : pp <= 40 ? "ok" : pp <= 60 ? "warn" : "bad") : "na");
			const dy = r.divYield;
			add("股息率", Number.isFinite(dy) ? fnum(dy, 2) + "%" : "—", "≥2% 现金牛，≥4% 优秀",
				Number.isFinite(dy) ? (dy >= 4 ? "good" : dy >= 2 ? "ok" : dy >= 1 ? "warn" : "bad") : "na");
			const rt = r.ratio;
			add("PB÷股息率", Number.isFinite(rt) ? fnum(rt, 2) : "—", "<1 便宜，<0.3 重仓区",
				Number.isFinite(rt) ? (rt <= 0.3 ? "good" : rt <= 1 ? "ok" : rt <= 3 ? "warn" : "bad") : "na");
			const roe = r.roe5;
			add("ROE 5y", Number.isFinite(roe) ? fnum(roe, 1) + "%" : "—", "≥10% 合格，≥15% 优秀",
				Number.isFinite(roe) ? (roe >= 15 ? "good" : roe >= 10 ? "ok" : roe >= 8 ? "warn" : "bad") : "na");
			const rl = r.roeLatest;
			add("ROE 最新(TTM)", Number.isFinite(rl) ? fnum(rl, 2) + "%" : "—", "≥5% 入场线",
				Number.isFinite(rl) ? (rl >= 10 ? "good" : rl >= 5 ? "ok" : rl >= 3 ? "warn" : "bad") : "na");
			const ra = r.roeAnnual;
			if (Number.isFinite(ra)) add("ROE 年报", fnum(ra, 2) + "%", "年度口径，用于对照 TTM", Number.isFinite(ra) && ra >= 5 ? "ok" : "warn");
			const cfo = r.cfoNp;
			add("CFO/净利", Number.isFinite(cfo) ? fnum(cfo, 2) : "—", "≥0.8 合格，≥1 优秀",
				Number.isFinite(cfo) ? (cfo >= 1 ? "good" : cfo >= 0.8 ? "ok" : cfo >= 0.5 ? "warn" : "bad") : "na");
			const gm = r.gm;
			add("毛利率", isFinInd(r) ? "豁免" : Number.isFinite(gm) ? fnum(gm, 1) + "%" : "—", "≥20% 生存线，≥30% 好",
				isFinInd(r) ? "na" : Number.isFinite(gm) ? (gm >= 30 ? "good" : gm >= 20 ? "ok" : "bad") : "na");
			const dt = r.debt;
			add("负债率", isFinInd(r) ? "豁免" : Number.isFinite(dt) ? fnum(dt, 0) + "%" : "—", "<60% 安全，<80% 警戒",
				isFinInd(r) ? "na" : Number.isFinite(dt) ? (dt < 40 ? "good" : dt < 60 ? "ok" : dt < 80 ? "warn" : "bad") : "na");
			const ny = r.netYoy;
			add("净利同比", Number.isFinite(ny) ? fnum(ny, 1) + "%" : "—", ">−20% 正常，<−80% 崩塌",
				Number.isFinite(ny) ? (ny > 0 ? "good" : ny > -20 ? "ok" : ny > -30 ? "warn" : "bad") : "na");
			const cg = r.revCagr;
			add("营收 CAGR", Number.isFinite(cg) ? fnum(cg, 1) + "%" : "—", "≥5% 合格，≥15% 优秀",
				Number.isFinite(cg) ? (cg >= 15 ? "good" : cg >= 5 ? "ok" : cg >= 0 ? "warn" : "bad") : "na");
			const tt = r.total;
			add("总分", Number.isFinite(tt) ? String(tt) : "—", "≥60 可买线，≥45 观察线",
				Number.isFinite(tt) ? (tt >= 70 ? "good" : tt >= 60 ? "ok" : tt >= 45 ? "warn" : "bad") : "na");
			return out;
		}
		function condsOf(r) {
			return [
				{ label: "生存", ok: (r.surv || 0) >= 18, detail: "生存分 " + (r.surv ?? "—") + "/25" },
				{ label: "便宜", ok: (Number.isFinite(r.pbPct) && r.pbPct <= 40) || (Number.isFinite(r.ratio) && r.ratio <= 1), detail: "PB " + fnum(r.pbPct, 0) + "% / 比值 " + fnum(r.ratio, 2) },
				{ label: "回报", ok: Number.isFinite(r.divYield) && r.divYield >= 2, detail: "股息 " + fnum(r.divYield, 2) + "%" },
				{ label: "质量", ok: Number.isFinite(r.roe5) && r.roe5 >= 10 && (isFinInd(r) || (Number.isFinite(r.gm) && r.gm >= 20)), detail: "ROE " + fnum(r.roe5, 1) + "% / 毛利 " + (isFinInd(r) ? "豁免" : fnum(r.gm, 0) + "%") },
			];
		}
		const SCOLOR = { good: "#1e7b45", ok: "#1e7b45", warn: "#b7791f", bad: "#c0392b", na: "rgba(127,127,127,.55)" };
		function CondLights({ row, small }) {
			return h("div", { style: { display: "flex", flexWrap: "wrap", gap: small ? 8 : 10, margin: "6px 0" } },
				condsOf(row).map((c) => h("span", { key: c.label, title: c.detail, style: { fontSize: small ? 11 : 12, display: "inline-flex", alignItems: "center", gap: 4 } },
					h("span", { style: { width: 8, height: 8, borderRadius: 99, background: c.ok ? "#1e7b45" : "rgba(127,127,127,.35)" } }),
					c.label,
					h("span", { style: { fontSize: 10, opacity: .6 } }, c.detail))));
		}
		function HealthTable({ row }) {
			const rows = healthRows(row);
			const bad = rows.filter((x) => x.s === "bad").length;
			const warn = rows.filter((x) => x.s === "warn").length;
			return h("div", { style: { margin: "8px 0" } },
				h("div", { style: { fontSize: 11, opacity: .6, marginBottom: 4 } }, "体检单：12 项指标 · " + (bad ? "🔴 " + bad + " 项异常 " : "") + (warn ? "🟡 " + warn + " 项警戒" : (bad ? "" : "全部正常"))),
				h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 11.5 } },
					h("thead", null, h("tr", null,
						["指标", "数值", "标准", "状态"].map((x) => h("th", { key: x, style: { textAlign: "left", padding: "4px 4px", opacity: .55, fontWeight: 500, borderBottom: "1px solid rgba(127,127,127,.2)" } }, x)))),
					h("tbody", null, rows.map((x) => h("tr", { key: x.k },
						h("td", { style: { padding: "4px", borderBottom: "1px solid rgba(127,127,127,.1)" } }, x.k),
						h("td", { style: { padding: "4px", borderBottom: "1px solid rgba(127,127,127,.1)", fontWeight: 600, color: SCOLOR[x.s] } }, x.v),
						h("td", { style: { padding: "4px", borderBottom: "1px solid rgba(127,127,127,.1)", fontSize: 10.5, opacity: .6 } }, x.std),
						h("td", { style: { padding: "4px", borderBottom: "1px solid rgba(127,127,127,.1)", fontSize: 10.5, color: SCOLOR[x.s] } },
							x.s === "good" ? "正常" : x.s === "ok" ? "合格" : x.s === "warn" ? "警戒" : x.s === "bad" ? "异常" : "—"))))));
		}
		function AlertsFor({ ctx, code }) {
			const [list, setList] = react.useState(null);
			react.useEffect(() => {
				runCommand(ctx, "/shyr-alerts").then((t) => {
					const d = decodeTag(t);
					setList(d ? (d.alerts || []).filter((a) => a.code === code) : []);
				});
			}, [code]);
			if (list === null) return h("div", { style: { fontSize: 11, opacity: .5 } }, "跟踪提示加载中…");
			if (list.length === 0) return h("div", { style: { fontSize: 11.5, opacity: .6 } }, "跟踪提示：无（未到档位价、无持仓风险）");
			return h("div", { style: { fontSize: 11.5, margin: "6px 0" } },
				list.map((a, i) => h("div", { key: i, style: { color: a.level === "red" ? "#c0392b" : "#b7791f", margin: "2px 0" } }, (a.level === "red" ? "🔴 " : "🟡 ") + a.text)));
		}

		function StockTab({ row, ctx, onAdd }) {
			if (!row) return h("div", { style: { opacity: .6, fontSize: 13, padding: 12 } }, "在【池子】里点一行，或从对话里打开。");
			const notes = [];
			notes.push("打分口径：ROE 用最新年报、股息用最近年度、PB 用最新季 BPS；TTM 仅展示，不参与打分");
			if (Number.isFinite(row.ttmRoe) && Number.isFinite(row.roeAnnual) && Math.abs(row.roeAnnual) > 1) {
				const diff = Math.abs(row.ttmRoe - row.roeAnnual) / Math.abs(row.roeAnnual);
				if (diff > 0.3) notes.push("⚠ TTM ROE 与年报差异 " + Math.round(diff * 100) + "%，注意一次性损益/周期");
			}
			if (Number.isFinite(row.ttmRoe) && row.ttmRoe < 0) notes.push("⚠ TTM 为亏损");
			if (row.pbPct == null) notes.push("⚠ PB 分位缺失（历史不足）");
			if (!row.subIndustry) notes.push("细分行业待补");
			return h("div", { style: { height: "100%", overflowY: "auto" } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("div", { style: { fontSize: 17, fontWeight: 600 } }, row.name),
					h("div", { style: { fontSize: 11, opacity: .5 } }, row.code), badge(row.layer),
					h("span", { style: { flex: 1 } }),
					h("button", { className: "shyr-btn", onClick: () => onAdd && onAdd(row.code) }, "＋ 加入研究池")),
				h("div", { style: { fontSize: 11.5, opacity: .6, marginTop: 3 } }, [row.industry, row.subIndustry, row.region].filter(Boolean).join(" · ")),
				h("div", { style: { fontSize: 11.5, margin: "4px 0 0", lineHeight: 1.6, color: "inherit", fontWeight: 600 } },
					notes.map((n, i) => h("div", { key: i }, n))),
				h("div", { style: { fontSize: 12.5, margin: "8px 0", lineHeight: 1.6 } }, row.conclusion || ""),
				h(CondLights, { row }),
				h(HealthTable, { row }),
				h("div", { style: { fontSize: 12, opacity: .75, margin: "4px 0" } }, "触发价：比值 1.0 → " + fnum(row.ratio1Price, 2) + " ｜ 比值 0.3 → " + fnum(row.ratio03Price, 2)),
				h("div", { style: { fontSize: 12, opacity: .75, margin: "4px 0 8px" } }, "基本面风险：" + (row.risk || "无显著")),
				h(AlertsFor, { ctx, code: row.code }));
		}

				function b64json(obj) {
			try { return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))); } catch { return ""; }
		}

		function TrackingTab({ ctx, rev }) {
			const [data, setData] = react.useState({ status: "loading" });
			const [exportPath, setExportPath] = react.useState("");
			const [form, setForm] = react.useState(null);
			const [trades, setTrades] = react.useState([]);
			const load = async () => {
				const t = await runCommand(ctx, "/shyr-tracking");
				const d = decodeTag(t);
				setData(d ? Object.assign({ status: "ok" }, d) : { status: "error" });
				const tt = await runCommand(ctx, "/shyr-trades");
				const td = decodeTag(tt);
				if (td) setTrades(td.trades || []);
			};
			const del = async (id) => {
				if (!window.confirm("确定删除这笔交易？持仓会按剩余记录重算")) return;
				const r = await runCommand(ctx, "/shyr-trade-delete " + id);
				window.alert(typeof r === "string" ? r : "删除失败");
				load();
			};
			react.useEffect(() => { load(); }, [rev]);
			const submit = async () => {
				const payload = { code: form.code, side: form.side, price: Number(form.price), shares: Number(form.shares) };
				const r = await runCommand(ctx, "/shyr-trade " + b64json(payload));
				if (typeof r === "string" && r.indexOf("失败") >= 0) window.alert(r);
				setForm(null);
				load();
			};
			if (data.status === "loading") return h("div", { style: { fontSize: 12, opacity: .6 } }, "加载中…");
			if (data.status === "error") return h("div", { style: { fontSize: 12, color: "#c0392b" } }, "读取失败");
			const ps = data.positions || [];
			const money = (v) => (typeof v === "number" ? v.toLocaleString("zh-CN") : "—");
			const cards = h("div", { style: { display: "flex", gap: 8, marginBottom: 10 } },
				h("div", { style: cardStyle }, h("div", { style: kStyle }, "本金"), h("div", { style: vStyle }, money(data.capital))),
				h("div", { style: cardStyle }, h("div", { style: kStyle }, "市值"), h("div", { style: vStyle }, money(data.totalValue))),
				h("div", { style: cardStyle }, h("div", { style: kStyle }, "现金"), h("div", { style: vStyle }, money(data.cash))));
			const bar = h("div", { style: { display: "flex", gap: 8, marginBottom: 8 } },
				h("button", { className: "shyr-btn", onClick: () => setForm({ code: "", side: "buy", price: "", shares: "" }), title: "记录买入/卖出，更新持仓成本" }, "＋ 记一笔"),
				h("button", { className: "shyr-btn", onClick: load, title: "重新读取当前页数据" }, "刷新"));
			const formEl = form === null ? null : h("div", { style: { border: "1px solid rgba(127,127,127,.3)", borderRadius: 10, padding: 10, marginBottom: 10, display: "flex", flexDirection: "column", gap: 6 } },
				h("div", { style: { display: "flex", gap: 6 } },
					h("input", { placeholder: "代码 6 位", value: form.code, onChange: (e) => setForm(Object.assign({}, form, { code: e.target.value })), style: inputStyle }),
					h("select", { value: form.side, onChange: (e) => setForm(Object.assign({}, form, { side: e.target.value })), style: { flex: "0 0 72px", fontSize: 12, padding: "5px 6px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" } },
						h("option", { value: "buy" }, "买入"),
						h("option", { value: "sell" }, "卖出"))),
				h("div", { style: { display: "flex", gap: 6 } },
					h("input", { placeholder: "价格", value: form.price, onChange: (e) => setForm(Object.assign({}, form, { price: e.target.value })), style: inputStyle }),
					h("input", { placeholder: "股数", value: form.shares, onChange: (e) => setForm(Object.assign({}, form, { shares: e.target.value })), style: inputStyle })),
				h("div", { style: { display: "flex", gap: 6, justifyContent: "flex-end" } },
					h("button", { className: "shyr-btn", onClick: () => setForm(null) }, "取消"),
					h("button", { className: "shyr-btn", style: { background: "rgba(59,130,246,.14)", borderColor: "#3b82f6", color: "#3b82f6" }, onClick: submit }, "保存")));
			const card = (p) => h("div", { key: p.code, style: { border: "1px solid rgba(127,127,127,.28)", borderRadius: 12, padding: "10px 12px", marginBottom: 8 } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 6 } },
					h("span", { style: { fontWeight: 600, fontSize: 13.5 } }, p.name),
					h("span", { style: { fontSize: 10.5, opacity: .5 } }, p.code),
					h("span", { style: { flex: 1 } }),
					badge(p.layer)),
				h("div", { style: { fontSize: 11.5, opacity: .75, margin: "5px 0" } }, "成本 " + p.cost + " × " + p.shares + " 股｜现价 " + p.price),
				h(CondLights, { row: p, small: true }),
				h("div", { style: { fontSize: 10.5, margin: "2px 0", opacity: .8 } },
					healthRows(p).filter((x) => x.s === "bad" || x.s === "warn").slice(0, 3).map((x) => (x.s === "bad" ? "🔴 " : "🟡 ") + x.k + " " + x.v).join("　") || "体检：无明显异常"),
				h("div", { style: { display: "flex", gap: 10, fontSize: 12, margin: "4px 0" } },
					h("span", { style: { color: p.pnlPct >= 0 ? "#1e7b45" : "#c0392b", fontWeight: 600 } }, (p.pnlPct >= 0 ? "+" : "") + p.pnlPct + "%"),
					h("span", { style: { opacity: .7 } }, "仓位 " + p.weight + "% / " + p.capPct + "%"),
					h("span", { style: { opacity: .7 } }, "第 " + p.tranche + " 档")),
				h("div", { style: { fontSize: 12, opacity: .8, marginTop: 2 } }, "下一步：" + p.next));
			const list = ps.length === 0
				? h("div", { style: { fontSize: 12.5, opacity: .65, padding: 10, lineHeight: 1.8 } }, "还没有持仓。去【池子】挑一只，点【＋ 记一笔】记录买入。")
				: h("div", null, ps.map(card));
			const tradeList = h("div", { style: { marginTop: 12 } },
				h("div", { style: { fontSize: 12, fontWeight: 600, margin: "4px 0" } }, "交易记录（" + trades.length + "）"),
				trades.length === 0 ? h("div", { style: { fontSize: 11.5, opacity: .6 } }, "暂无交易") :
					trades.map((t) => h("div", { key: t.id, style: { display: "flex", gap: 6, alignItems: "center", fontSize: 11.5, padding: "4px 0", borderBottom: "1px solid rgba(127,127,127,.12)" } },
						h("span", { style: { width: 74, opacity: .6 } }, t.date),
						h("span", { style: { color: t.side === "buy" ? "#c0392b" : "#1e7b45", fontWeight: 600 } }, t.side === "buy" ? "买" : "卖"),
						h("span", { style: { flex: 1 } }, t.name + "  " + t.shares + " 股 @" + t.price),
						h("button", { className: "shyr-btn", style: { padding: "1px 7px", fontSize: 10.5 }, onClick: () => del(t.id) }, "删除"))));
			return h("div", { style: { height: "100%", overflowY: "auto" } }, cards, bar, formEl, list, tradeList);
		}

		function RiskTab({ ctx, onPick, rev }) {
			const [data, setData] = react.useState({ status: "loading" });
			const [exportPath, setExportPath] = react.useState("");
			const load = async () => {
				const t = await runCommand(ctx, "/shyr-alerts");
				const d = decodeTag(t);
				setData(d ? Object.assign({ status: "ok" }, d) : { status: "error" });
			};
			react.useEffect(() => { load(); }, [rev]);
			if (data.status === "loading") return h("div", { style: { fontSize: 12, opacity: .6 } }, "加载中…");
			if (data.status === "error") return h("div", { style: { fontSize: 12, color: "#c0392b" } }, "读取失败");
			const list = data.alerts || [];
			const cards = h("div", { style: { display: "flex", gap: 8, marginBottom: 10 } },
				h("div", { style: cardStyle }, h("div", { style: kStyle }, "🔴 警报"), h("div", { style: Object.assign({}, vStyle, { color: "#c0392b" }) }, data.red || 0)),
				h("div", { style: cardStyle }, h("div", { style: kStyle }, "🟡 提示"), h("div", { style: Object.assign({}, vStyle, { color: "#b7791f" }) }, data.yellow || 0)));
			const bar = h("div", { style: { display: "flex", gap: 8, marginBottom: 8 } },
				h("button", { className: "shyr-btn", onClick: load, title: "重新读取当前页数据" }, "刷新"));
			const item = (a, i) => h("div", { key: i, onClick: () => onPick && onPick(a.code), style: { display: "flex", gap: 8, alignItems: "flex-start", padding: "7px 4px", borderBottom: "1px solid rgba(127,127,127,.12)", cursor: "pointer" } },
				h("span", { style: { width: 8, height: 8, borderRadius: 99, marginTop: 4, flex: "0 0 8px", background: a.level === "red" ? "#c0392b" : "#d4a017" } }),
				h("div", null,
					h("div", { style: { fontSize: 12.5 } }, h("b", null, a.name), "  " + a.text),
					h("div", { style: { fontSize: 10.5, opacity: .5 } }, a.code)));
			const body = list.length === 0
				? h("div", { style: { fontSize: 12.5, opacity: .65, padding: 10 } }, "暂无提示。")
				: h("div", null, list.map(item));
			return h("div", { style: { height: "100%", overflowY: "auto" } }, cards, bar, body);
		}

		const inputStyle = { flex: 1, minWidth: 0, fontSize: 12, padding: "5px 8px", borderRadius: 8, border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit" };

		/* ---------------- 面板 ---------------- */
		function makePanel(ctx) {
			const OPEN_KEY = "shyr-workbench:open";
			const WIDTH_KEY = "shyr-workbench:width";
			const MIN = 380, MAX = 1000, DEF = 560;
			const clamp = (x) => Math.min(MAX, Math.max(MIN, Math.round(x)));
			const storedWidth = () => {
				try { const n = Number(globalThis.localStorage?.getItem(WIDTH_KEY)); return Number.isFinite(n) && n > 0 ? clamp(n) : DEF; } catch { return DEF; }
			};
			return function Panel() {
				const [open, setOpen] = react.useState(() => {
					try { return globalThis.localStorage?.getItem(OPEN_KEY) === "1"; } catch { return false; }
				});
				const [width, setWidth] = react.useState(storedWidth);
				const [dragging, setDragging] = react.useState(false);
				const dragX = react.useRef(0), dragW = react.useRef(0);
				const onResizeDown = (e) => {
					e.preventDefault();
					dragX.current = e.clientX;
					dragW.current = width;
					setDragging(true);
					try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
					document.body.style.userSelect = "none";
				};
				const onResizeMove = (e) => {
					if (!dragging) return;
					setWidth(clamp(dragW.current + (dragX.current - e.clientX)));
				};
				const onResizeUp = (e) => {
					if (!dragging) return;
					setDragging(false);
					try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
					document.body.style.userSelect = "";
				};
				react.useEffect(() => {
					try { localStorage.setItem(WIDTH_KEY, String(width)); } catch {}
				}, [width]);
				react.useEffect(() => {
					const onMsg = (e) => {
						const d = e.data || {};
						if (d.source !== "shyr-popup") return;
						if (d.type === "ready") { refreshPool(ctx, poolStore.get().name || "all").then(postPool); }
						else if (d.type === "pool") { refreshPool(ctx, d.name || "all").then(postPool); }
						else if (d.type === "stock") { refreshStock(ctx, d.code).then(postStock); }
					};
					window.addEventListener("message", onMsg);
					return () => window.removeEventListener("message", onMsg);
				}, []);
				const [tab, setTab] = react.useState("pool");
				const [layer, setLayer] = react.useState("全部");
				const [query, setQuery] = react.useState("");
				const [sort, setSort] = react.useState({ key: null, dir: 0 });
				const [poolName, setPoolName] = react.useState("all");
				const [subs, setSubs] = react.useState(new Set());
				const [regions, setRegions] = react.useState(new Set());
				const [params, setParams] = react.useState(loadParams);
				const [applied, setApplied] = react.useState(null);
				const [anchor, setAnchor] = react.useState("全部");
				const [report, setReport] = react.useState(null);
				const [basket, setBasket] = react.useState([]);
				const [basketOpen, setBasketOpen] = react.useState(false);
				const [basketRows, setBasketRows] = react.useState({});
				const openBasket = async () => {
					try {
						const t = await runCommand(ctx, "/shyr-pool union");
						const d = decodeTag(t);
						if (d) {
							const map = {};
							for (const r of d.rows || []) map[r.code] = r;
							setBasketRows(map);
						}
					} catch {}
					setBasketOpen(true);
				};
				const loadBasket = async () => {
					const t = await runCommand(ctx, "/shyr-selected");
					const d = decodeTag(t);
					if (d) setBasket(d.items || []);
				};
				const toggleBasket = async (code, source, name) => {
					const t = await runCommand(ctx, "/shyr-select-toggle " + b64json({ code, source, name }));
					const d = decodeTag(t);
					if (d) setBasket(d.items || []);
				};
				const removeBasket = async (code) => {
					const t = await runCommand(ctx, "/shyr-select-remove " + code);
					const d = decodeTag(t);
					if (d) setBasket(d.items || []);
				};
				const batchBasket = async (codes, mode, source) => {
					const t = await runCommand(ctx, "/shyr-select-batch " + b64json({ codes, mode, source }));
					const d = decodeTag(t);
					if (d) setBasket(d.items || []);
				};
				const clearBasket = async () => {
					const t = await runCommand(ctx, "/shyr-select-clear");
					const d = decodeTag(t);
					if (d) setBasket(d.items || []);
				};
				react.useEffect(() => { loadBasket(); }, []);
				const [slow, setSlow] = react.useState(null);
				const doSlowScan = async () => {
					const start = await runCommand(ctx, "/shyr-slowscan");
					if (typeof start !== "string" || start.indexOf("开始") < 0) { window.alert("慢扫启动失败：" + String(start)); return; }					for (let i = 0; i < 240; i += 1) {
						await sleepMs(2500);
						const raw = await runCommand(ctx, "/shyr-slowscan-status");
						let st = null; try { st = JSON.parse(raw); } catch {}
						if (!st) continue;
						setSlow(st);
						if (st.status === "running") continue;
						setSlow(null);
						if (st.status === "done") {
							const r = await runCommand(ctx, "/shyr-rescan");
							if (typeof r === "string" && r.indexOf("进行中") < 0) {
								for (let k = 0; k < 120; k += 1) {
									await sleepMs(1500);
									const sr = await runCommand(ctx, "/shyr-rescan-status");
									let ss = null; try { ss = JSON.parse(sr); } catch {}
									if (ss && ss.status === "running") continue;
									break;
								}
							}
							setPoolName("candidates");
							refreshPool(ctx, "candidates");
							bumpRev();
							window.alert(st.text + "；扫描池已按最新快照重算");
						} else window.alert(st.text || "慢扫失败");
						return;
					}
					setSlow(null);
					window.alert("慢扫超时，请稍后重试");
				};
				const doPackage = async () => {
					const start = await runCommand(ctx, "/shyr-package");
					if (typeof start !== "string" || start.indexOf("开始") < 0) { window.alert("数据包更新失败：" + String(start)); return; }
					for (let i = 0; i < 120; i += 1) {
						await sleepMs(2000);
						const raw = await runCommand(ctx, "/shyr-package-status");
						let st = null; try { st = JSON.parse(raw); } catch {}
						if (!st || st.status === "running") continue;
						window.alert(st.text || "完成");
						if (st.status === "done") {
							const r = await runCommand(ctx, "/shyr-rescan");
							if (typeof r === "string" && r.indexOf("进行中") < 0) {
								for (let k = 0; k < 120; k += 1) {
									await sleepMs(1500);
									const sr = await runCommand(ctx, "/shyr-rescan-status");
									let ss = null; try { ss = JSON.parse(sr); } catch {}
									if (ss && ss.status === "running") continue;
									break;
								}
							}
							bumpRev();
							refreshPool(ctx, poolName);
						}
						return;
					}
					window.alert("数据包更新超时");
				};
				const doAnalyze = async (code) => {
					const t = await runCommand(ctx, "/shyr-analyze " + code);
					const d = decodeTag(t);
					if (!d || !d.row) { window.alert("分析失败：" + String(t || "无返回")); return; }
					stockStore.set({ status: "ok", row: d.row });
					setTab("stock");
				};
				const doAdd = async (code) => {
					const t = await runCommand(ctx, "/shyr-add " + code);
					window.alert(typeof t === "string" ? t : "加入失败");
					refreshPool(ctx, "all");
					bumpRev();
				};
				const doReport = async () => {
					const t = await runCommand(ctx, "/shyr-report");
					const d = decodeTag(t);
					if (!d) { window.alert("体检失败：" + String(t || "")); return; }
					setReport(d);
				};
				const doApplyParams = async (p) => {
					await runCommand(ctx, "/shyr-params " + b64json(p));
					await runCommand(ctx, "/shyr-rescan");
					for (let i = 0; i < 120; i += 1) {
						await sleepMs(1000);
						const raw = await runCommand(ctx, "/shyr-rescan-status");
						let st = null; try { st = JSON.parse(raw); } catch {}
						if (!st || st.status === "running") continue;
						break;
					}
					bumpRev();
					refreshPool(ctx, poolName);
					loadBasket();
				};
				const doRemoveRow = async (code) => {
					const label = poolName === "cashcow" ? "现金牛" : "研究池";
					if (!window.confirm("从" + label + "移除 " + code + "？")) return;
					const t = await runCommand(ctx, "/shyr-remove " + b64json({ pool: poolName, code }));
					window.alert(typeof t === "string" ? t : "移除失败");
					refreshPool(ctx, poolName);
					loadBasket();
					bumpRev();
				};
				const doRescan = async () => {
					const start = await runCommand(ctx, "/shyr-rescan " + b64json({ mcapMin: 50, listingMin: params.cash.listingYears }));
					if (start !== "扫描已开始" && start !== "扫描进行中…") { window.alert("重扫失败：" + String(start || "无返回")); return; }
					for (let i = 0; i < 240; i += 1) {
						await new Promise((r) => setTimeout(r, 1500));
						const raw = await runCommand(ctx, "/shyr-rescan-status");
						let st = null;
						try { st = JSON.parse(raw); } catch {}
						if (!st || st.status === "running") continue;
						if (st.status === "done") {
							window.alert(st.text);
							setPoolName("candidates");
							refreshPool(ctx, "candidates");
							bumpRev();
						} else window.alert(st.text || "重扫失败");
						return;
					}
					window.alert("重算仍在后台运行（已超过 6 分钟），完成后会自动刷新");
				};
				const [rev, setRev] = react.useState(revStore.get());
				react.useEffect(() => revStore.subscribe(setRev), []);
				react.useEffect(() => {
					const onFocus = () => { try { refreshPool(ctx, poolName); loadBasket(); } catch (e) {} };
					window.addEventListener("focus", onFocus);
					document.addEventListener("visibilitychange", () => { if (!document.hidden) onFocus(); });
					return () => window.removeEventListener("focus", onFocus);
				}, [poolName]);
				react.useEffect(() => {
					if (rev === 0) return;
					refreshPool(ctx, poolName);
					loadBasket();
					const st = stockStore.get();
					if (st && st.row) refreshStock(ctx, st.row.code);
				}, [rev]);
				const [pool, setPool] = react.useState(poolStore.get());
				const [stock, setStock] = react.useState(stockStore.get());
				react.useEffect(() => poolStore.subscribe(setPool), []);
				react.useEffect(() => stockStore.subscribe(setStock), []);
				react.useEffect(() => {
					const onOpen = () => setOpen((v) => { const n = !v; try { localStorage.setItem(OPEN_KEY, n ? "1" : "0"); } catch {} return n; });
					window.addEventListener("shyr:open-panel", onOpen);
					return () => window.removeEventListener("shyr:open-panel", onOpen);
				}, []);
				react.useEffect(() => {
					if (open && pool.status === "idle") refreshPool(ctx, poolName);
				}, [open]);
				react.useEffect(() => {
					document.documentElement.style.setProperty("--shyr-w", open ? `${width}px` : "0px");
				}, [open, width]);
				const toggle = (next) => {
					setOpen(next);
					try { localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch {}
					if (next) { try { ctx.get("layout")?.closeDetails?.(); } catch {} }
				};
				const pick = (code) => {
					if (!code) { stockStore.set({ status: "idle", row: null }); setTab("stock"); return; }
					setTab("stock");
					refreshStock(ctx, code);
				};
				if (!open) return h("button", {
					onClick: () => toggle(true), title: "展开散户YR工作台",
					style: { position: "fixed", right: 0, top: "42%", zIndex: 2147483000, writingMode: "vertical-rl", padding: "14px 8px", fontSize: 12, fontWeight: 600, letterSpacing: 2, cursor: "pointer", color: "#fff", background: "linear-gradient(180deg,#3b82f6,#2563eb)", border: "none", borderRadius: "10px 0 0 10px", boxShadow: "0 2px 12px rgba(0,0,0,.3)" },
				}, "YR 工作台 📊");
				return h("div", {
					style: { position: "absolute", right: 0, top: 0, bottom: 0, width, maxWidth: "94vw", display: "flex", flexDirection: "column", boxSizing: "border-box", background: "Canvas", borderLeft: "1px solid rgba(127,127,127,.28)", boxShadow: "-12px 0 32px rgba(0,0,0,.10)" },
				},
					h("div", {
						role: "separator", "aria-orientation": "vertical", title: "拖动调整宽度 · 双击恢复默认",
						onPointerDown: onResizeDown, onPointerMove: onResizeMove, onPointerUp: onResizeUp, onPointerCancel: onResizeUp,
						onDoubleClick: () => setWidth(DEF),
						style: { position: "absolute", left: -4, top: 0, bottom: 0, width: 8, zIndex: 5, cursor: "col-resize", touchAction: "none", background: dragging ? "rgba(86,134,254,.4)" : "transparent", borderRadius: 4 },
					}),
					h("div", { style: { display: "flex", alignItems: "center", gap: 6, padding: "9px 10px", borderBottom: "1px solid rgba(127,127,127,.2)", flexWrap: "nowrap", overflow: "hidden" } },
						h("span", { style: { fontSize: 14, fontWeight: 600, whiteSpace: "nowrap" } }, "📊 YR工作台"),
						h("span", { style: { fontSize: 10, opacity: .45, whiteSpace: "nowrap", flexShrink: 1, overflow: "hidden", textOverflow: "ellipsis" } }, pool.asof || ""),
						h("span", { style: { flex: 1 } })),
					h("div", { style: { display: "flex", borderBottom: "1px solid rgba(127,127,127,.2)", padding: "0 6px" } },
						[["pool", "池子"], ["stock", "个股"], ["final", "可买Top30"], ["plan", "执行"], ["tracking", "跟踪"], ["risk", "风险"]].map(([k, label]) => h("button", {
							key: k, className: `shyr-tab${tab === k ? " on" : ""}`, onClick: () => setTab(k),
						}, label)),
						h("span", { style: { flex: 1 } }),
						h("button", { className: "shyr-btn", title: "选股篮：跨池已选", onClick: openBasket }, "🧺 " + basket.length),
						h("button", { className: "shyr-btn", title: "刷新", style: { padding: "2px 7px", fontSize: 12, lineHeight: 1.2 }, onClick: async () => { try { await runCommand(ctx, "/shyr-refresh"); } catch (e) {} refreshPool(ctx, poolName); } }, "⟳"),
						h("button", { className: "shyr-btn", title: "独立窗口", style: { padding: "2px 7px", fontSize: 12, lineHeight: 1.2 }, onClick: () => { toggle(false); setTimeout(() => openDetached(ctx), 60); } }, "⧉"),
						h("button", { className: "shyr-btn", title: "收起", style: { padding: "2px 7px", fontSize: 12, lineHeight: 1.2 }, onClick: () => toggle(false) }, "»")),
					
					h("div", { style: { flex: 1, minHeight: 0, overflow: "hidden", padding: 10, display: "flex", flexDirection: "column" } },
						h(TabBoundary, null,
						pool.status === "loading" ? h("div", { style: { fontSize: 12, opacity: .6 } }, "加载中…")
							 : pool.status === "error" ? h("div", { style: { fontSize: 12, color: "#c0392b" } }, "读取失败：" + (pool.raw || "无返回"))
								: tab === "pool"
									? h(PoolTab, { rows: pool.rows, onPick: pick, onRescore: () => rescore(ctx), layer, setLayer, query, setQuery, sort, setSort, poolName, setPoolName: (n) => { setPoolName(n); refreshPool(ctx, n); }, onDetach: () => { toggle(false); setTimeout(() => openDetached(ctx), 60); }, onRescan: doRescan, onSlowScan: doSlowScan, onPackage: doPackage, onAnalyze: doAnalyze, onReport: doReport, onApplyParams: doApplyParams, report, setReport, basket, onToggleBasket: toggleBasket, onRemoveRow: doRemoveRow, onBatch: batchBasket, anchor, setAnchor, subs, setSubs, regions, setRegions, params, setParams, applied, setApplied })
									: tab === "stock" ? h(StockTab, { row: stock.row, ctx, onAdd: doAdd })
										: tab === "final" ? h(FinalTab, { rev, ctx, onOpenRow: (row) => { stockStore.set({ status: "ok", row }); setTab("stock"); }, basket, onToggleBasket: toggleBasket, onBatch: batchBasket })
											: tab === "plan" ? h(PlanTab, { ctx, rev })
											: tab === "tracking" ? h(TrackingTab, { ctx, rev })
											: h(RiskTab, { ctx, onPick: pick, rev }))),
				basketOpen ? h(BasketModal, { items: basket, rows: basketRows, ctx, onRemove: removeBasket, onClear: clearBasket, onClose: () => setBasketOpen(false) }) : null,
				);
			};
		}

		/* ---------------- 独立窗口 ---------------- */
		let detachedWin = null;
		function postToDetached(msg) {
			try {
				if (detachedWin && !detachedWin.closed) detachedWin.postMessage(Object.assign({ source: "shyr-host" }, msg), "*");
			} catch {}
		}
		function postPool() {
			const p = poolStore.get();
			postToDetached({ type: "pool", payload: { rows: p.rows || [], asof: p.asof || "", name: p.name || "all" } });
		}
		function postStock() {
			const s = stockStore.get();
			postToDetached({ type: "stock", payload: { row: s.row } });
		}
		const DETACHED_HTML = "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='utf-8'><title>散户YR工作台</title><style>"
			+ "body{margin:0;font-family:-apple-system,'Microsoft YaHei',sans-serif;background:#fbfbfa;color:#1f2328;font-size:13px}"
			+ ".wrap{display:flex;height:100vh}.left{flex:1;min-width:0;display:flex;flex-direction:column}"
			+ ".head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid #e5e7eb;background:#fff}"
			+ ".head b{font-size:15px}.asof{font-size:11px;color:#888}.sp{flex:1}"
			+ ".btn{border:1px solid #d1d5db;background:#fff;border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer}"
			+ ".btn.on{background:#e6f4ea;border-color:#1e7b45;color:#1e7b45;font-weight:600}"
			+ ".table{flex:1;overflow:auto;padding:8px 12px}"
			+ "table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:6px 6px;border-bottom:1px solid #eee;text-align:right}"
			+ "th:first-child,td:first-child{text-align:left}th{position:sticky;top:0;background:#f3f4f6;cursor:pointer;user-select:none;z-index:1}"
			+ "tr:hover td{background:#f0f7ff;cursor:pointer}"
			+ ".badge{border-radius:999px;padding:1px 7px;font-size:11px}.b1{color:#1e7b45;background:#e6f4ea}.b2{color:#b7791f;background:#fff8e1}.b3{color:#888;background:#eee}"
			+ ".right{width:340px;border-left:1px solid #e5e7eb;background:#fff;padding:14px;overflow:auto}"
			+ ".k{font-size:11px;color:#888}.v{font-size:13px;font-weight:600;margin-bottom:8px}"
			+ "@media(max-width:760px){.right{display:none}}"
			+ "</style></head><body><div class='wrap'><div class='left'>"
			+ "<div class='head'><b>📊 散户YR工作台</b><span class='asof' id='asof'></span><span class='sp'></span>"
			+ "<button class='btn' id='p-all' onclick=\"switchPool('all')\">全部池</button>"
			+ "<button class='btn' id='p-cash' onclick=\"switchPool('cashcow')\">现金牛</button>"
			+ "<button class='btn' onclick='refresh()'>刷新</button></div>"
			+ "<div class='table'><table><thead><tr>"
			+ "<th onclick=\"sortBy('name')\">名称 ▲▼</th><th onclick=\"sortBy('layer')\">分层</th><th onclick=\"sortBy('ratio')\">比值</th>"
			+ "<th onclick=\"sortBy('pbPct')\">PB分位</th><th onclick=\"sortBy('divYield')\">股息</th><th onclick=\"sortBy('total')\">总分</th>"
			+ "</tr></thead><tbody id='tbody'></tbody></table></div></div>"
			+ "<div class='right' id='detail'><div class='k'>点左边一行看个股</div></div></div>"
			+ "<script>"
			+ "var rows=[],sortKey=null,sortDir=0,poolName='all';"
			+ "var RANK={可买:0,观察:1,剔除:2};"
			+ "function post(m){m.source='shyr-popup';try{window.opener.postMessage(m,'*')}catch(e){}}"
			+ "function fmt(v,n){return (typeof v==='number'&&isFinite(v))?v.toFixed(n):'—'}"
			+ "function badge(l){var c=l==='可买'?'b1':l==='观察'?'b2':'b3';return '<span class=\"badge '+c+'\">'+l+'</span>'}"
			+ "function sortBy(k){if(sortKey!==k){sortKey=k;sortDir=1}else{sortDir=sortDir===1?-1:sortDir===-1?0:1}render()}"
			+ "function render(){var list=rows.slice();if(sortKey&&sortDir!==0){list.sort(function(a,b){if(sortKey==='name')return sortDir*String(a.name).localeCompare(String(b.name),'zh');var va=sortKey==='layer'?(RANK[a.layer]||9):Number(a[sortKey]);var vb=sortKey==='layer'?(RANK[b.layer]||9):Number(b[sortKey]);if(!isFinite(va))return 1;if(!isFinite(vb))return -1;return sortDir*(va-vb)})}"
			+ "var h='';for(var i=0;i<list.length;i++){var r=list[i];h+='<tr onclick=\"pick(\\''+r.code+'\\')\"><td>'+r.name+' <span style=\"color:#aaa;font-size:10px\">'+r.code+'</span></td><td>'+badge(r.layer)+'</td><td>'+fmt(r.ratio,2)+'</td><td>'+fmt(r.pbPct,0)+'%</td><td>'+fmt(r.divYield,1)+'%</td><td><b>'+r.total+'</b></td></tr>'}"
			+ "document.getElementById('tbody').innerHTML=h;document.getElementById('asof').textContent='共 '+rows.length+' 只';"
			+ "document.getElementById('p-all').className='btn'+(poolName==='all'?' on':'');document.getElementById('p-cash').className='btn'+(poolName==='cashcow'?' on':'');}"
			+ "function switchPool(n){poolName=n;post({type:'pool',name:n})}"
			+ "function pick(c){post({type:'stock',code:c})}"
			+ "function refresh(){post({type:'pool',name:poolName})}"
			+ "window.addEventListener('message',function(e){var d=e.data||{};if(d.source!=='shyr-host')return;"
			+ "if(d.type==='pool'){rows=(d.payload&&d.payload.rows)||[];poolName=(d.payload&&d.payload.name)||poolName;render()}"
			+ "if(d.type==='stock'){showStock(d.payload&&d.payload.row)}});"
			+ "function showStock(r){if(!r){document.getElementById('detail').innerHTML='<div class=\"k\">未找到</div>';return}"
			+ "var h='<div style=\"font-size:16px;font-weight:600\">'+r.name+' <span style=\"font-size:11px;color:#999\">'+r.code+'</span></div>';"
			+ "h+='<div style=\"margin:6px 0;font-size:12px;color:#555\">'+[r.industry,r.subIndustry,r.region].filter(Boolean).join(' · ')+'</div>';"
			+ "h+='<div style=\"margin:6px 0\">'+badge(r.layer)+'</div>';"
			+ "h+='<div style=\"font-size:12px;margin:8px 0;line-height:1.6\">'+(r.conclusion||'')+'</div>';"
			+ "var items=[['PB',fmt(r.pb,2)],['PB分位',fmt(r.pbPct,0)+'%'],['股息率',fmt(r.divYield,2)+'%'],['比值',fmt(r.ratio,2)],['ROE 5y',fmt(r.roe5,1)+'%'],['ROE 最新',fmt(r.roeLatest,2)+'%'],['毛利',fmt(r.gm,1)+'%'],['负债率',fmt(r.debt,0)+'%'],['净利同比',fmt(r.netYoy,1)+'%'],['总分',r.total]];"
			+ "for(var i=0;i<items.length;i++){h+='<div class=\"k\">'+items[i][0]+'</div><div class=\"v\">'+items[i][1]+'</div>'}"
			+ "h+='<div class=\"k\">触发价（比值1.0 / 0.3）</div><div class=\"v\">'+fmt(r.ratio1Price,2)+' / '+fmt(r.ratio03Price,2)+'</div>';"
			+ "h+='<div class=\"k\">主要风险</div><div style=\"font-size:12px;color:#c0392b\">'+(r.risk||'无显著')+'</div>';"
			+ "document.getElementById('detail').innerHTML=h}"
			+ "window.addEventListener('load',function(){post({type:'ready'})});"
			+ "</script></body></html>";
		async function openDetached(ctx) {
			const text = await runCommand(ctx, "/shyr-url");
			const url = (typeof text === "string" ? text : "").trim();
			if (!url.startsWith("http")) {
				window.alert("独立窗口地址没拿到：" + String(text || "(空)"));
				return;
			}
			let w = null;
			try { w = window.open(url, "shyr-detached", "width=1020,height=820,menubar=no,toolbar=no,location=no,status=no"); } catch (e) { w = null; }
			if (!w) {
				try {
					const a = document.createElement("a");
					a.href = url; a.target = "_blank"; a.rel = "noopener";
					document.body.appendChild(a); a.click(); a.remove();
				} catch (e) {}
				setTimeout(() => { window.alert("如果浏览器没有弹出，请手动在浏览器打开：\n" + url); }, 900);
			}
		}

		/* ---------------- 快捷按钮 ---------------- */
		function makeQuickRow() {
			return function QuickRow() {
				return h("div", { style: { display: "flex", gap: 6 } },
					h("button", {
						className: "shyr-btn", onClick: () => window.dispatchEvent(new CustomEvent("shyr:open-panel")),
						title: "展开/收起散户YR工作台",
					}, "📊 YR工作台"));
			};
		}

		function ToolRow(props) {
			const name = props?.toolName || props?.name || "shyr";
			return h("div", { style: { fontSize: 12, opacity: .7, padding: "4px 0" } }, `📊 ${name}`);
		}

		const inject = ["slots", "remote", "remote.commands"];
		function apply(ctx) {
			ensureCss();
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "shyr-workbench-panel" }, makePanel(ctx)));
			for (const tool of ["shyr_pool", "shyr_stock", "shyr_score"]) {
				ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({ name: "tool.call.toolview", key: tool }, ToolRow));
			}
			ctx.slots.inject("conversation.input.left", () => ctx.slots.register({ name: "conversation.input.left", id: "shyr-quick" }, makeQuickRow()));
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = "shyr-workbench/client";
		return module.exports;
	}
});
