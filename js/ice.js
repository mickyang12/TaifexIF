/**
 * 冰火圖現貨力道圖（分類散佈圖）前端控制邏輯（Supabase 靜態網頁版）
 * 負責：
 * 1. 透過 Supabase 唯讀 RPC 讀取 get_ice_times、get_ice_latest、get_ice_snapshot
 * 2. 繪製電子 / 金融 / 傳產三張 ECharts 分類散佈圖（Excel 原版配色與形狀）
 * 3. 支援黑暗/日間模式切換與 localStorage 記憶
 * 4. 支援 60 秒即時自動更新、Slider 歷史回放與滑鼠離開 60 秒自動恢復即時
 */

(function () {
	"use strict";

	const THEME_STORAGE_KEY = "fdde_ice_theme";
	const BASIS_STORAGE_KEY = "fdde_ice_basis";
	const LAYOUT_STORAGE_KEY = "fdde_forsb_ice_chart_layout_v1";
	const REFRESH_INTERVAL_SEC = 60;
	const SLIDER_DEBOUNCE_MS = 120;
	const MIN_CARD_WIDTH = 300;
	const MIN_CARD_HEIGHT = 360;
	const DRAG_THRESHOLD_PX = 4;
	const KEYBOARD_STEP_PX = 16;

	const CATEGORY_CONFIGS = [
		{ key: "電子", chartDomId: "chartElec", statsDomId: "statsElec", tableBodyDomId: "tableBodyElec", highlightMaxRank: 10 },
		{ key: "金融", chartDomId: "chartFin", statsDomId: "statsFin", tableBodyDomId: "tableBodyFin", highlightMaxRank: 5 },
		{ key: "傳產", chartDomId: "chartTrad", statsDomId: "statsTrad", tableBodyDomId: "tableBodyTrad", highlightMaxRank: 5 }
	];

	const state = {
		theme: "dark",
		pctBasis: "open", // "open" (今日開盤價) | "prevClose" (昨日收盤價)
		mode: "live", // "live" | "history"
		times: [],
		currentQuoteTime: null,
		currentItems: [],
		lastFetchText: "--",
		countdownSec: REFRESH_INTERVAL_SEC,
		isPointerOnSlider: false,
		isDraggingSlider: false,
		sliderTimerId: null,
		tickTimerId: null,
		requestSeq: 0,
		queryDate: "",
		charts: {},
		pointLookup: {
			"電子": new Map(),
			"金融": new Map(),
			"傳產": new Map()
		},
		activeHighlight: {
			category: null,
			stockCode: null
		},
		sortState: {
			"電子": { field: "rank", dir: "asc" },
			"金融": { field: "rank", dir: "asc" },
			"傳產": { field: "rank", dir: "asc" }
		},
		layoutMode: "default", // "default" | "free"
		layoutZCounter: 10,
		layoutItems: {},
		liveRegionTimerId: null
	};

	const dom = {};

	/**
	 * 將 HTML 特殊字元轉義，避免 Tooltip XSS 風險。
	 * @param {unknown} raw
	 * @returns {string}
	 */
	function escapeHtml(raw) {
		const text = raw === null || raw === undefined ? "" : String(raw);
		return text
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	/**
	 * 讀取網址列 date 參數（供測試或指定日期檢視），僅接受 yyyy-MM-dd。
	 * @returns {string}
	 */
	function readQueryDateParam() {
		const params = new URLSearchParams(window.location.search);
		const rawDate = (params.get("date") || "").trim();
		if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
			return rawDate;
		}
		return "";
	}

	/**
	 * 取得今日 yyyy-MM-dd 字串。
	 * @returns {string}
	 */
	function getTodayDateString() {
		const now = new Date();
		const yyyy = now.getFullYear();
		const mm = String(now.getMonth() + 1).padStart(2, "0");
		const dd = String(now.getDate()).padStart(2, "0");
		return `${yyyy}-${mm}-${dd}`;
	}

	/**
	 * 取得並驗證 window.SUPABASE_CONFIG 公開連線設定。
	 * @returns {{ url: string, anonKey: string }}
	 */
	function getSupabaseConfig() {
		const cfg = window.SUPABASE_CONFIG || {};
		const url = String(cfg.url || "").trim().replace(/\/+$/, "");
		const anonKey = String(cfg.anonKey || "").trim();
		if (!url || !anonKey || anonKey.indexOf("請填入") !== -1) {
			throw new Error("請先於 js/supabase_config.js 填入有效的 Supabase URL 與 Publishable / anon 公開金鑰。");
		}
		return { url: url, anonKey: anonKey };
	}

	/**
	 * 組裝 Supabase REST API 標頭（相容新版 Publishable Key 與舊版 JWT anon key）。
	 * @param {string} anonKey
	 * @returns {Record<string, string>}
	 */
	function buildSupabaseHeaders(anonKey) {
		const headers = {
			apikey: anonKey,
			"Content-Type": "application/json",
			Accept: "application/json"
		};
		if (anonKey.startsWith("eyJ")) {
			headers.Authorization = `Bearer ${anonKey}`;
		}
		return headers;
	}

	/**
	 * 將 Supabase 唯讀 RPC 回傳的 snake_case 資料列轉換為前端元件期望的欄位格式。
	 * @param {any} row
	 * @returns {any}
	 */
	function mapIceRow(row) {
		return {
			Category: row.category,
			CategoryRank: Number(row.category_rank),
			StockCode: row.stock_code,
			StockName: row.stock_name,
			ChangePct: row.change_pct !== undefined ? row.change_pct : null,
			PriceChangeRatio: row.price_change_ratio !== undefined ? row.price_change_ratio : null,
			InSize: row.in_size !== undefined ? row.in_size : null,
			OutSize: row.out_size !== undefined ? row.out_size : null
		};
	}

	/**
	 * 依股票代號產生固定不變的 X 軸橫向散開位置（6 ~ 94 區間）。
	 * 使用確定性雜湊確保同一檔股票每分鐘刷新都不會左右亂跳。
	 * @param {string} stockCode
	 * @returns {number}
	 */
	function computeStableX(stockCode) {
		const code = String(stockCode || "");
		let hash = 2166136261;
		for (let i = 0; i < code.length; i += 1) {
			hash ^= code.charCodeAt(i);
			hash = Math.imul(hash, 16777619);
		}
		const normalized = (hash >>> 0) / 4294967295;
		return Number((6 + normalized * 88).toFixed(2));
	}

	/**
	 * 依分類與權重排名回傳 Excel 原版（方案 B）資料點樣式與層級設定。
	 * @param {string} category
	 * @param {number} rank
	 * @returns {{ symbol: string, size: number, fill: string, border: string, borderWidth: number, isHighlight: boolean }}
	 */
	function getPointStyle(category, rank) {
		if (category === "電子") {
			if (rank === 1) {
				return { symbol: "rect", size: 14, fill: "#FFFF00", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			if (rank === 2) {
				return { symbol: "diamond", size: 13, fill: "#66CCFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			if (rank === 4) {
				return { symbol: "diamond", size: 13, fill: "#00FF00", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			if (rank >= 3 && rank <= 10) {
				return { symbol: "circle", size: 10, fill: "#FFFFFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			return { symbol: "circle", size: 9, fill: "#FF9900", border: "#FF9900", borderWidth: 1, isHighlight: false };
		}

		if (category === "金融") {
			if (rank === 1) {
				return { symbol: "rect", size: 13, fill: "#FFFF00", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			if (rank === 2) {
				return { symbol: "rect", size: 13, fill: "#66CCFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			if (rank >= 3 && rank <= 5) {
				return { symbol: "rect", size: 10, fill: "#FFFFFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
			}
			return { symbol: "rect", size: 9, fill: "#9966FF", border: "#9966FF", borderWidth: 1, isHighlight: false };
		}

		// 傳產
		if (rank === 1) {
			return { symbol: "rect", size: 13, fill: "#66CCFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
		}
		if (rank === 2) {
			return { symbol: "triangle", size: 13, fill: "#FFFF00", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
		}
		if (rank >= 3 && rank <= 5) {
			return { symbol: "triangle", size: 11, fill: "#FFFFFF", border: "#FF0000", borderWidth: 1.5, isHighlight: true };
		}
		return { symbol: "triangle", size: 10, fill: "#008080", border: "#008080", borderWidth: 1, isHighlight: false };
	}

	/**
	 * 依目前或指定基準取出個股漲跌百分比數值（無效則回傳 null）。
	 * @param {any} item
	 * @param {"open" | "prevClose"} basis
	 * @returns {number | null}
	 */
	function getItemPct(item, basis = state.pctBasis) {
		if (!item) {
			return null;
		}
		const raw = basis === "prevClose" ? item.PriceChangeRatio : item.ChangePct;
		if (raw === null || raw === undefined || raw === "") {
			return null;
		}
		const num = Number(raw);
		return Number.isFinite(num) ? num : null;
	}

	/**
	 * 回傳漲跌幅計算基準之中文名稱。
	 * @param {"open" | "prevClose"} basis
	 * @returns {string}
	 */
	function getBasisLabel(basis = state.pctBasis) {
		return basis === "prevClose" ? "昨日收盤價" : "今日開盤價";
	}

	/**
	 * 讀取並套用儲存於 localStorage 的漲跌幅基準設定。
	 * @param {boolean} shouldRender
	 */
	function loadSavedBasis(shouldRender = false) {
		let saved = "open";
		try {
			const stored = window.localStorage.getItem(BASIS_STORAGE_KEY);
			if (stored === "open" || stored === "prevClose") {
				saved = stored;
			}
		} catch (_err) {
			saved = "open";
		}
		applyBasis(saved, false, shouldRender);
	}

	/**
	 * 切換漲跌幅計算基準（今日開盤價 / 昨日收盤價）並視需要重繪圖表與表格。
	 * @param {"open" | "prevClose"} basis
	 * @param {boolean} persist
	 * @param {boolean} shouldRender
	 */
	function applyBasis(basis, persist = true, shouldRender = true) {
		state.pctBasis = basis === "prevClose" ? "prevClose" : "open";
		document.querySelectorAll(".basis-btn").forEach((btn) => {
			const active = btn.dataset.basis === state.pctBasis;
			btn.classList.toggle("active", active);
			btn.setAttribute("aria-pressed", active ? "true" : "false");
		});
		if (persist) {
			try {
				window.localStorage.setItem(BASIS_STORAGE_KEY, state.pctBasis);
			} catch (_err) {
				// 瀏覽器停用儲存時略過寫入
			}
		}
		if (shouldRender) {
			CATEGORY_CONFIGS.forEach((cfg) => {
				clearHighlightOnChart(cfg.key);
			});
			renderAllCharts();
		}
	}

	/**
	 * 讀取並套用儲存於 localStorage 的黑暗/日間主題偏好。
	 */
	function loadSavedTheme() {
		let saved = "dark";
		try {
			const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
			if (stored === "light" || stored === "dark") {
				saved = stored;
			}
		} catch (_err) {
			saved = "dark";
		}
		applyTheme(saved, false);
	}

	/**
	 * 套用主題配色至 HTML 根元素並同步重繪圖表。
	 * @param {"dark" | "light"} themeName
	 * @param {boolean} persist
	 */
	function applyTheme(themeName, persist = true) {
		state.theme = themeName === "light" ? "light" : "dark";
		document.documentElement.dataset.theme = state.theme;
		if (dom.themeToggleBtn) {
			dom.themeToggleBtn.textContent = state.theme === "dark" ? "切換日間模式" : "切換黑暗模式";
		}
		if (persist) {
			try {
				window.localStorage.setItem(THEME_STORAGE_KEY, state.theme);
			} catch (_err) {
				// 瀏覽器停用儲存時略過寫入
			}
		}
		renderAllCharts();
	}

	/**
	 * 顯示或隱藏上方狀態提示橫幅。
	 * @param {string} message
	 * @param {"info" | "error" | ""} level
	 */
	function showStatusBanner(message, level = "info") {
		if (!dom.statusBanner) {
			return;
		}
		if (!message) {
			dom.statusBanner.hidden = true;
			dom.statusBanner.textContent = "";
			dom.statusBanner.className = "status-banner";
			return;
		}
		dom.statusBanner.hidden = false;
		dom.statusBanner.textContent = message;
		dom.statusBanner.className = `status-banner ${level}`.trim();
	}

	/**
	 * 格式化現在時間為 HH:mm:ss。
	 * @returns {string}
	 */
	function formatNowClock() {
		const now = new Date();
		const hh = String(now.getHours()).padStart(2, "0");
		const mm = String(now.getMinutes()).padStart(2, "0");
		const ss = String(now.getSeconds()).padStart(2, "0");
		return `${hh}:${mm}:${ss}`;
	}

	/**
	 * 格式化漲跌百分比顯示字串。
	 * @param {number} val
	 * @returns {string}
	 */
	function formatPctText(val) {
		const num = Number(val);
		const prefix = num > 0 ? "+" : "";
		return `${prefix}${num.toFixed(2)}%`;
	}

	/**
	 * 格式化整數為千分位字串。
	 * @param {number} val
	 * @returns {string}
	 */
	function formatIntComma(val) {
		return Math.round(Number(val)).toLocaleString("en-US");
	}

	/**
	 * 計算個股內外盤量統計與百分比（無效或總和為 0 回傳 null）。
	 * @param {any} item
	 * @returns {{ inSize: number, outSize: number, total: number, inPct: number, outPct: number } | null}
	 */
	function computeInOutStats(item) {
		if (!item || item.InSize === null || item.InSize === undefined || item.OutSize === null || item.OutSize === undefined) {
			return null;
		}
		const inSize = Number(item.InSize);
		const outSize = Number(item.OutSize);
		if (!Number.isFinite(inSize) || !Number.isFinite(outSize) || inSize < 0 || outSize < 0) {
			return null;
		}
		const total = inSize + outSize;
		if (total <= 0) {
			return null;
		}
		const inPct = (inSize / total) * 100;
		const outPct = 100 - inPct;
		return {
			inSize: inSize,
			outSize: outSize,
			total: total,
			inPct: inPct,
			outPct: outPct
		};
	}

	/**
	 * 渲染內外盤比儲存格 HTML（上排數據＋下排左綠右紅雙色比例條）。
	 * @param {{ inSize: number, outSize: number, total: number, inPct: number, outPct: number } | null} stats
	 * @returns {string}
	 */
	function renderInOutCellHtml(stats) {
		if (!stats) {
			return "<span class=\"pct-flat\">--</span>";
		}
		const inStr = formatIntComma(stats.inSize);
		const outStr = formatIntComma(stats.outSize);
		const inPctStr = stats.inPct.toFixed(2);
		const outPctStr = stats.outPct.toFixed(2);

		const barSegments = [];
		if (stats.inPct > 0) {
			barSegments.push(`<span class="inout-bar-in" style="width:${inPctStr}%"></span>`);
		}
		if (stats.outPct > 0) {
			barSegments.push(`<span class="inout-bar-out" style="width:${outPctStr}%"></span>`);
		}

		return [
			"<div class=\"inout-cell\">",
			"<div class=\"inout-labels\">",
			`<span class="inout-in">內盤 <strong>${escapeHtml(inStr)}(${escapeHtml(inPctStr)}%)</strong></span>`,
			`<span class="inout-out"><strong>${escapeHtml(outStr)}(${escapeHtml(outPctStr)}%)</strong> 外盤</span>`,
			"</div>",
			`<div class="inout-bar">${barSegments.join("")}</div>`,
			"</div>"
		].join("");
	}

	/**
	 * 建構 ECharts Tooltip HTML（含雙基準數值對照、內外盤比與 Yahoo 股市外部連結按鈕）。
	 * @param {object} params
	 * @returns {string}
	 */
	function formatPointTooltip(params) {
		const data = params && params.data ? params.data : null;
		if (!data || !data.stock) {
			return "";
		}
		const stock = data.stock;
		const rawPct = data.rawPct;
		const isClamped = data.isClamped;
		const isDark = state.theme === "dark";
		const pctColor = rawPct > 0
			? (isDark ? "#ff4d4f" : "#dc2626")
			: (rawPct < 0 ? (isDark ? "#00d26a" : "#059669") : (isDark ? "#cbd5e1" : "#475569"));
		const clampHint = isClamped ? " (貼齊邊界)" : "";
		const altBasis = state.pctBasis === "open" ? "prevClose" : "open";
		const altPct = getItemPct(stock, altBasis);
		const altText = altPct !== null ? formatPctText(altPct) : "--";
		const inOutStats = computeInOutStats(stock);
		const inOutRow = inOutStats
			? `<div class="ice-tooltip-row"><span>內外盤比</span><span>內 ${escapeHtml(inOutStats.inPct.toFixed(2))}% / 外 ${escapeHtml(inOutStats.outPct.toFixed(2))}%</span></div>`
			: "";
		const yahooUrl = `https://tw.stock.yahoo.com/quote/${encodeURIComponent(stock.StockCode)}.TW`;

		return [
			"<div class=\"ice-tooltip\">",
			`<div class="ice-tooltip-title">${escapeHtml(stock.StockCode)} ${escapeHtml(stock.StockName)}</div>`,
			`<div class="ice-tooltip-row"><span>分類／排名</span><span>${escapeHtml(stock.Category)} #${escapeHtml(stock.CategoryRank)}</span></div>`,
			`<div class="ice-tooltip-row"><span>漲跌（${escapeHtml(getBasisLabel())}）</span><span class="ice-tooltip-pct" style="color:${pctColor}">${escapeHtml(formatPctText(rawPct))}${escapeHtml(clampHint)}</span></div>`,
			`<div class="ice-tooltip-row"><span>${escapeHtml(getBasisLabel(altBasis))}對照</span><span>${escapeHtml(altText)}</span></div>`,
			inOutRow,
			"<div class=\"ice-tooltip-actions\">",
			`<a class="tooltip-yahoo-btn" href="${yahooUrl}" target="_blank" rel="noopener noreferrer">Yahoo 股市報價 ↗</a>`,
			"</div>",
			"</div>"
		].join("");
	}

	/**
	 * 清除指定分類圖表與表格列的凸顯選取狀態。
	 * @param {string} category
	 */
	function clearHighlightOnChart(category) {
		if (!category) {
			return;
		}
		const cfg = CATEGORY_CONFIGS.find((item) => item.key === category);
		if (cfg) {
			const tbody = document.getElementById(cfg.tableBodyDomId);
			if (tbody) {
				tbody.querySelectorAll("tr.is-highlighted").forEach((row) => {
					row.classList.remove("is-highlighted");
				});
			}
		}

		const chart = state.charts[category];
		if (chart) {
			chart.setOption({
				series: [
					{
						name: `${category}-選取凸顯`,
						data: []
					}
				]
			});
			chart.dispatchAction({ type: "downplay", seriesIndex: [0, 1] });
			chart.dispatchAction({ type: "hideTip" });
		}

		if (state.activeHighlight.category === category) {
			state.activeHighlight.category = null;
			state.activeHighlight.stockCode = null;
		}
	}

	/**
	 * 依表格列股票代號在對應散佈圖上凸顯該資料點並彈出 Tooltip。
	 * @param {string} category
	 * @param {string} stockCode
	 * @param {HTMLElement | null} targetRow
	 */
	function highlightStockOnChart(category, stockCode, targetRow) {
		if (state.activeHighlight.category === category && state.activeHighlight.stockCode === stockCode) {
			return;
		}

		if (state.activeHighlight.category && state.activeHighlight.category !== category) {
			clearHighlightOnChart(state.activeHighlight.category);
		}

		const cfg = CATEGORY_CONFIGS.find((item) => item.key === category);
		if (cfg) {
			const tbody = document.getElementById(cfg.tableBodyDomId);
			if (tbody) {
				tbody.querySelectorAll("tr.is-highlighted").forEach((row) => {
					row.classList.remove("is-highlighted");
				});
			}
		}
		if (targetRow) {
			targetRow.classList.add("is-highlighted");
		}

		const pointMap = state.pointLookup[category];
		const info = pointMap ? pointMap.get(stockCode) : null;
		const chart = state.charts[category];
		if (!info || !chart) {
			if (chart) {
				chart.setOption({ series: [{ name: `${category}-選取凸顯`, data: [] }] });
				chart.dispatchAction({ type: "downplay", seriesIndex: [0, 1] });
				chart.dispatchAction({ type: "hideTip" });
			}
			state.activeHighlight.category = category;
			state.activeHighlight.stockCode = stockCode;
			return;
		}

		const isDark = state.theme === "dark";
		chart.dispatchAction({ type: "downplay", seriesIndex: [0, 1] });
		chart.setOption({
			series: [
				{
					name: `${category}-選取凸顯`,
					data: [
						{
							value: info.pointObj.value,
							symbol: info.pointObj.symbol,
							symbolSize: Math.max(16, info.pointObj.symbolSize + 6),
							itemStyle: {
								color: "#FFFFFF",
								borderColor: "#FF0000",
								borderWidth: 2.5,
								shadowBlur: 16,
								shadowColor: isDark ? "#FFFF00" : "#EF4444"
							}
						}
					]
				}
			]
		});
		chart.dispatchAction({
			type: "highlight",
			seriesIndex: info.seriesIndex,
			dataIndex: info.dataIndex
		});
		chart.dispatchAction({
			type: "showTip",
			seriesIndex: info.seriesIndex,
			dataIndex: info.dataIndex
		});

		state.activeHighlight.category = category;
		state.activeHighlight.stockCode = stockCode;
	}

	/**
	 * 依目前雙向排序狀態與漲跌幅基準，渲染單一分類下方之 5 欄個股清單表格。
	 * @param {{ key: string, tableBodyDomId: string }} cfg
	 * @param {Array<any>} categoryItems
	 */
	function renderCategoryTable(cfg, categoryItems) {
		const tbody = document.getElementById(cfg.tableBodyDomId);
		if (!tbody) {
			return;
		}

		if (!categoryItems || categoryItems.length === 0) {
			tbody.innerHTML = "<tr class=\"table-empty-row\"><td class=\"table-empty-cell\" colspan=\"5\">尚無資料</td></tr>";
			return;
		}

		const sortCfg = state.sortState[cfg.key] || { field: "rank", dir: "asc" };
		const factor = sortCfg.dir === "desc" ? -1 : 1;

		const sorted = categoryItems.slice().sort((a, b) => {
			if (sortCfg.field === "rank") {
				const diff = (Number(a.CategoryRank) - Number(b.CategoryRank)) * factor;
				return diff !== 0 ? diff : String(a.StockCode).localeCompare(String(b.StockCode), "zh-Hant");
			}
			if (sortCfg.field === "code") {
				return String(a.StockCode).localeCompare(String(b.StockCode), "zh-Hant") * factor;
			}
			if (sortCfg.field === "name") {
				const diff = String(a.StockName).localeCompare(String(b.StockName), "zh-Hant") * factor;
				return diff !== 0 ? diff : Number(a.CategoryRank) - Number(b.CategoryRank);
			}
			if (sortCfg.field === "inRatio") {
				const aStats = computeInOutStats(a);
				const bStats = computeInOutStats(b);
				if (!aStats && !bStats) {
					return Number(a.CategoryRank) - Number(b.CategoryRank);
				}
				if (!aStats) {
					return 1;
				}
				if (!bStats) {
					return -1;
				}
				const diff = (aStats.inPct - bStats.inPct) * factor;
				return diff !== 0 ? diff : Number(a.CategoryRank) - Number(b.CategoryRank);
			}

			// field === "pct"：缺值永遠排在最後，不受升冪或降冪影響
			const aPct = getItemPct(a);
			const bPct = getItemPct(b);
			if (aPct === null && bPct === null) {
				return Number(a.CategoryRank) - Number(b.CategoryRank);
			}
			if (aPct === null) {
				return 1;
			}
			if (bPct === null) {
				return -1;
			}
			const diff = (aPct - bPct) * factor;
			return diff !== 0 ? diff : Number(a.CategoryRank) - Number(b.CategoryRank);
		});

		const rowsHtml = sorted.map((item) => {
			const num = getItemPct(item);
			const hasPoint = num !== null;
			let pctText = "--";
			let pctClass = "pct-flat";
			if (hasPoint) {
				pctText = formatPctText(num);
				if (num > 0) {
					pctClass = "pct-up";
				} else if (num < 0) {
					pctClass = "pct-down";
				}
			}
			const inOutStats = computeInOutStats(item);
			const inOutTooltip = inOutStats
				? `內盤 ${formatIntComma(inOutStats.inSize)}(${inOutStats.inPct.toFixed(2)}%) / 外盤 ${formatIntComma(inOutStats.outSize)}(${inOutStats.outPct.toFixed(2)}%)`
				: "尚無內外盤資料";
			const rowClass = hasPoint ? "" : " class=\"row-null\"";
			return [
				`<tr${rowClass} data-category="${escapeHtml(cfg.key)}" data-code="${escapeHtml(item.StockCode)}" data-has-point="${hasPoint ? "1" : "0"}">`,
				`<td class="col-rank">${escapeHtml(item.CategoryRank)}</td>`,
				`<td class="col-code">${escapeHtml(item.StockCode)}</td>`,
				`<td class="col-name">${escapeHtml(item.StockName)}</td>`,
				`<td class="col-pct ${pctClass}">${escapeHtml(pctText)}</td>`,
				`<td class="col-inout" title="${escapeHtml(inOutTooltip)}">${renderInOutCellHtml(inOutStats)}</td>`,
				"</tr>"
			].join("");
		}).join("");

		tbody.innerHTML = rowsHtml;
	}

	/**
	 * 繪製單一分類散佈圖、統計摘要與下方個股表格。
	 * @param {{ key: string, chartDomId: string, statsDomId: string, tableBodyDomId: string, highlightMaxRank: number }} cfg
	 */
	function renderCategoryChart(cfg) {
		const chart = state.charts[cfg.key];
		if (!chart) {
			return;
		}

		if (state.activeHighlight.category === cfg.key) {
			state.activeHighlight.category = null;
			state.activeHighlight.stockCode = null;
		}

		const isDark = state.theme === "dark";
		const categoryItems = state.currentItems.filter((item) => item.Category === cfg.key);
		const normalPoints = [];
		const highlightPoints = [];
		const pointMap = new Map();
		let upCount = 0;
		let downCount = 0;
		let flatCount = 0;
		let nullCount = 0;

		categoryItems.forEach((item) => {
			const rawPct = getItemPct(item);
			if (rawPct === null) {
				nullCount += 1;
				return;
			}
			if (rawPct > 0) {
				upCount += 1;
			} else if (rawPct < 0) {
				downCount += 1;
			} else {
				flatCount += 1;
			}

			const clampedY = Math.max(-10, Math.min(10, rawPct));
			const isClamped = rawPct > 10 || rawPct < -10;
			const style = getPointStyle(cfg.key, Number(item.CategoryRank));
			const pointObj = {
				value: [computeStableX(item.StockCode), clampedY],
				stock: item,
				rawPct: rawPct,
				isClamped: isClamped,
				symbol: style.symbol,
				symbolSize: style.size,
				itemStyle: {
					color: style.fill,
					borderColor: style.border,
					borderWidth: style.borderWidth,
					opacity: 0.95
				}
			};

			if (style.isHighlight) {
				highlightPoints.push(pointObj);
				pointMap.set(String(item.StockCode), {
					seriesIndex: 1,
					dataIndex: highlightPoints.length - 1,
					pointObj: pointObj
				});
			} else {
				normalPoints.push(pointObj);
				pointMap.set(String(item.StockCode), {
					seriesIndex: 0,
					dataIndex: normalPoints.length - 1,
					pointObj: pointObj
				});
			}
		});

		state.pointLookup[cfg.key] = pointMap;

		const statsEl = document.getElementById(cfg.statsDomId);
		if (statsEl) {
			if (categoryItems.length === 0) {
				statsEl.textContent = "尚無資料";
			} else {
				const nullNote = nullCount > 0 ? ` · 缺 ${nullCount}` : "";
				statsEl.innerHTML = `<span class="stat-up">▲${upCount}</span> / <span class="stat-flat">${flatCount}</span> / <span class="stat-down">▼${downCount}</span>${escapeHtml(nullNote)}`;
			}
		}

		const axisLineColor = isDark ? "#334155" : "#94a3b8";
		const axisLabelColor = isDark ? "#cbd5e1" : "#334155";
		const gridLineColor = isDark ? "#1e293b" : "#e2e8f0";
		const zeroLineColor = isDark ? "#FFFF00" : "#EAB308";

		const option = {
			animation: false,
			backgroundColor: "transparent",
			grid: {
				left: 48,
				right: 16,
				top: 18,
				bottom: 18
			},
			tooltip: {
				trigger: "item",
				enterable: true,
				confine: true,
				hideDelay: 250,
				backgroundColor: isDark ? "rgba(15, 23, 42, 0.96)" : "rgba(255, 255, 255, 0.98)",
				borderColor: isDark ? "#334155" : "#cbd5e1",
				borderWidth: 1,
				textStyle: {
					color: isDark ? "#f1f5f9" : "#0f172a"
				},
				formatter: formatPointTooltip
			},
			xAxis: {
				type: "value",
				min: 0,
				max: 100,
				axisLine: { show: false },
				axisTick: { show: false },
				axisLabel: { show: false },
				splitLine: { show: false }
			},
			yAxis: {
				type: "value",
				min: -10,
				max: 10,
				interval: 2,
				axisLine: {
					show: true,
					lineStyle: { color: axisLineColor }
				},
				axisTick: {
					show: true,
					lineStyle: { color: axisLineColor }
				},
				axisLabel: {
					color: axisLabelColor,
					fontSize: 11,
					formatter: (val) => {
						if (val > 0) {
							return `+${val}%`;
						}
						return `${val}%`;
					}
				},
				splitLine: {
					show: true,
					lineStyle: {
						color: gridLineColor,
						type: "dashed"
					}
				}
			},
			series: [
				{
					name: `${cfg.key}-一般個股`,
					type: "scatter",
					z: 2,
					data: normalPoints,
					emphasis: {
						scale: 1.35
					},
					markLine: {
						silent: true,
						symbol: "none",
						animation: false,
						label: { show: false },
						lineStyle: {
							color: zeroLineColor,
							width: 2,
							type: "solid"
						},
						data: [{ yAxis: 0 }]
					}
				},
				{
					name: `${cfg.key}-重點權值`,
					type: "scatter",
					z: 10,
					data: highlightPoints,
					emphasis: {
						scale: 1.35
					}
				},
				{
					name: `${cfg.key}-選取凸顯`,
					type: "effectScatter",
					z: 30,
					silent: true,
					rippleEffect: {
						brushType: "stroke",
						scale: 3.8,
						period: 2.0
					},
					symbolSize: 16,
					data: []
				}
			]
		};

		chart.setOption(option, true);
		renderCategoryTable(cfg, categoryItems);
	}

	/**
	 * 重繪三張分類散佈圖。
	 */
	function renderAllCharts() {
		CATEGORY_CONFIGS.forEach((cfg) => {
			renderCategoryChart(cfg);
		});
	}

	/**
	 * 更新頂部模式徽章、最後更新時間與倒數文字。
	 */
	function updateStatusUi() {
		const isHistory = state.mode === "history";
		if (dom.modeBadge) {
			dom.modeBadge.textContent = isHistory
				? `歷史 ${state.currentQuoteTime || "--:--"}`
				: "即時";
			dom.modeBadge.className = `mode-badge ${isHistory ? "history" : "live"}`;
		}

		if (dom.lastUpdateText) {
			const qt = state.currentQuoteTime || "--:--";
			dom.lastUpdateText.textContent = `資料時間：${qt} ｜ 更新時間：${state.lastFetchText}`;
		}

		if (dom.backToLiveBtn) {
			dom.backToLiveBtn.hidden = !isHistory;
		}

		if (dom.countdownText) {
			if (isHistory) {
				if (state.isPointerOnSlider || state.isDraggingSlider) {
					dom.countdownText.textContent = "回放操作中（放開後倒數）";
				} else {
					dom.countdownText.textContent = `歷史回放：${state.countdownSec} 秒後回即時`;
				}
			} else {
				dom.countdownText.textContent = `${state.countdownSec} 秒後更新`;
			}
		}
	}

	/**
	 * 同步時間滑桿範圍與目前位置；於即時模式時自動對齊最新一分鐘。
	 * @param {string[]} timesList
	 * @param {string | null} targetTime
	 */
	function syncSliderUi(timesList, targetTime) {
		state.times = Array.isArray(timesList) ? timesList : [];
		const count = state.times.length;

		if (count === 0) {
			dom.timeSlider.disabled = true;
			dom.timeSlider.min = "0";
			dom.timeSlider.max = "0";
			dom.timeSlider.value = "0";
			dom.replayStartTime.textContent = "--:--";
			dom.replayEndTime.textContent = "--:--";
			dom.replayCurrentTime.textContent = "--:--";
			return;
		}

		dom.timeSlider.disabled = false;
		dom.timeSlider.min = "0";
		dom.timeSlider.max = String(count - 1);
		dom.replayStartTime.textContent = state.times[0];
		dom.replayEndTime.textContent = state.times[count - 1];

		let activeIdx = count - 1;
		if (state.mode === "history" && targetTime) {
			const foundIdx = state.times.indexOf(targetTime);
			if (foundIdx >= 0) {
				activeIdx = foundIdx;
			}
		}
		dom.timeSlider.value = String(activeIdx);
		dom.replayCurrentTime.textContent = state.times[activeIdx];
	}

	/**
	 * 呼叫 Supabase 唯讀 RPC 函式並回傳解析後的 JSON 陣列。
	 * @param {string} rpcName
	 * @param {Record<string, unknown>} payload
	 * @returns {Promise<any[]>}
	 */
	async function callSupabaseRpc(rpcName, payload) {
		const cfg = getSupabaseConfig();
		const endpoint = `${cfg.url}/rest/v1/rpc/${rpcName}`;
		const resp = await window.fetch(endpoint, {
			method: "POST",
			headers: buildSupabaseHeaders(cfg.anonKey),
			body: JSON.stringify(payload || {}),
			cache: "no-store"
		});
		const data = await resp.json();
		if (!resp.ok) {
			const msg = data && (data.message || data.hint || data.details)
				? (data.message || data.hint || data.details)
				: `HTTP ${resp.status}`;
			throw new Error(msg);
		}
		return Array.isArray(data) ? data : [];
	}

	/**
	 * 進入即時模式，同步載入分鐘清單與最新資料並重設 60 秒倒數。
	 */
	async function loadLiveData() {
		const seq = ++state.requestSeq;
		const tradeDate = state.queryDate || getTodayDateString();
		try {
			const [timesRows, latestRows] = await Promise.all([
				callSupabaseRpc("get_ice_times", { p_trade_date: tradeDate }),
				callSupabaseRpc("get_ice_latest", { p_trade_date: tradeDate })
			]);
			if (seq !== state.requestSeq) {
				return;
			}

			const timesList = timesRows
				.map((row) => (typeof row === "string" ? row : row && row.quote_time))
				.filter((qt) => Boolean(qt));

			state.mode = "live";
			state.currentQuoteTime = latestRows.length > 0 ? (latestRows[0].quote_time || null) : null;
			state.currentItems = latestRows.map(mapIceRow);
			state.lastFetchText = formatNowClock();
			state.countdownSec = REFRESH_INTERVAL_SEC;

			syncSliderUi(timesList, state.currentQuoteTime);
			renderAllCharts();
			updateStatusUi();

			if (state.currentItems.length === 0) {
				showStatusBanner("今日目前尚無盤中紀錄（盤前或尚未開盤），系統將每 60 秒自動檢查最新資料。", "info");
			} else {
				showStatusBanner("", "");
			}
		} catch (err) {
			if (seq !== state.requestSeq) {
				return;
			}
			showStatusBanner(`讀取即時資料失敗：${err.message}`, "error");
			updateStatusUi();
		}
	}

	/**
	 * 載入指定歷史分鐘快照並進入歷史回放模式。
	 * @param {string} targetTime
	 */
	async function loadHistorySnapshot(targetTime) {
		const seq = ++state.requestSeq;
		const tradeDate = state.queryDate || getTodayDateString();
		try {
			const snapRows = await callSupabaseRpc("get_ice_snapshot", {
				p_trade_date: tradeDate,
				p_quote_time: `${targetTime}:00`
			});
			if (seq !== state.requestSeq) {
				return;
			}

			state.mode = "history";
			state.currentQuoteTime = targetTime;
			state.currentItems = snapRows.map(mapIceRow);
			state.lastFetchText = formatNowClock();
			state.countdownSec = REFRESH_INTERVAL_SEC;

			syncSliderUi(state.times, state.currentQuoteTime);
			renderAllCharts();
			updateStatusUi();

			if (state.currentItems.length === 0) {
				showStatusBanner(`時間 ${targetTime} 目前無快照資料。`, "info");
			} else {
				showStatusBanner("", "");
			}
		} catch (err) {
			if (seq !== state.requestSeq) {
				return;
			}
			showStatusBanner(`讀取歷史快照 (${targetTime}) 失敗：${err.message}`, "error");
			updateStatusUi();
		}
	}

	/**
	 * 處理 Slider 滑動輸入與選取變更。
	 * @param {boolean} immediate
	 */
	function handleSliderSelection(immediate) {
		if (state.times.length === 0) {
			return;
		}
		const idx = Math.max(0, Math.min(state.times.length - 1, Number(dom.timeSlider.value)));
		const selectedTime = state.times[idx];
		dom.replayCurrentTime.textContent = selectedTime;

		if (state.sliderTimerId !== null) {
			window.clearTimeout(state.sliderTimerId);
			state.sliderTimerId = null;
		}

		const isLatestSlot = idx === state.times.length - 1;
		const runFetch = () => {
			if (isLatestSlot) {
				loadLiveData();
			} else {
				loadHistorySnapshot(selectedTime);
			}
		};

		if (immediate) {
			runFetch();
		} else {
			state.sliderTimerId = window.setTimeout(runFetch, SLIDER_DEBOUNCE_MS);
		}
	}

	/**
	 * 啟動全域每秒計時器，控制即時更新與歷史回放 60 秒自動回歸。
	 */
	function startCountdownTicker() {
		if (state.tickTimerId !== null) {
			window.clearInterval(state.tickTimerId);
		}
		state.tickTimerId = window.setInterval(() => {
			if (state.mode === "history" && (state.isPointerOnSlider || state.isDraggingSlider)) {
				updateStatusUi();
				return;
			}

			state.countdownSec -= 1;
			if (state.countdownSec <= 0) {
				state.countdownSec = REFRESH_INTERVAL_SEC;
				loadLiveData();
				return;
			}
			updateStatusUi();
		}, 1000);
	}

	// =========================================================================
	// 類股卡片自由拖曳、縮放與 localStorage 版面記憶管理
	// =========================================================================

	/** 透過 aria-live 公告版面變更（輔助科技友善） */
	function announceLayoutStatus(message) {
		if (!dom.layoutLiveRegion) {
			return;
		}
		dom.layoutLiveRegion.textContent = message;
		if (state.liveRegionTimerId !== null) {
			window.clearTimeout(state.liveRegionTimerId);
		}
		state.liveRegionTimerId = window.setTimeout(() => {
			if (dom.layoutLiveRegion) {
				dom.layoutLiveRegion.textContent = "";
			}
			state.liveRegionTimerId = null;
		}, 1200);
	}

	/** 取得畫布中全部類股卡片元素 */
	function getScatterCards() {
		if (!dom.scatterGrid) {
			return [];
		}
		return Array.from(dom.scatterGrid.querySelectorAll(".scatter-card[data-chart-id]"));
	}

	/** 重繪所有已初始化的 ECharts 實例 */
	function resizeAllCharts() {
		CATEGORY_CONFIGS.forEach((cfg) => {
			const chart = state.charts[cfg.key];
			if (chart) {
				chart.resize();
			}
		});
	}

	/** 單張圖表重繪（以 rAF 節流避免高頻重繪卡頓） */
	function scheduleChartResize(chartId) {
		const chart = state.charts[chartId];
		if (!chart || chart._resizeRafId) {
			return;
		}
		chart._resizeRafId = window.requestAnimationFrame(() => {
			chart._resizeRafId = null;
			chart.resize();
		});
	}

	/** 夾制卡片座標，確保左上角不超出畫布左／上界且永遠可抓回 */
	function clampCardPosition(left, top, width) {
		const canvasWidth = dom.scatterGrid ? dom.scatterGrid.clientWidth : window.innerWidth;
		const minVisibleWidth = Math.min(width || MIN_CARD_WIDTH, 120);
		const maxLeft = Math.max(0, canvasWidth - minVisibleWidth);
		return {
			left: Math.round(Math.max(0, Math.min(left, maxLeft))),
			top: Math.round(Math.max(0, top))
		};
	}

	/** 夾制卡片尺寸，避免縮到無法閱讀 */
	function clampCardSize(width, height) {
		return {
			width: Math.round(Math.max(MIN_CARD_WIDTH, width)),
			height: Math.round(Math.max(MIN_CARD_HEIGHT, height))
		};
	}

	/** 依所有自由定位卡片的最底端，動態更新畫布高度以支援頁面捲動 */
	function updateCanvasHeight() {
		if (!dom.scatterGrid || state.layoutMode !== "free") {
			return;
		}
		let maxBottom = 600;
		Object.keys(state.layoutItems).forEach((id) => {
			const item = state.layoutItems[id];
			if (item) {
				const bottom = item.top + item.height;
				if (bottom > maxBottom) {
					maxBottom = bottom;
				}
			}
		});
		dom.scatterGrid.style.minHeight = `${maxBottom + 24}px`;
	}

	/** 將卡片視覺樣式與座標／尺寸同步至 DOM */
	function applyItemToCard(card, item) {
		card.style.left = `${item.left}px`;
		card.style.top = `${item.top}px`;
		card.style.width = `${item.width}px`;
		card.style.height = `${item.height}px`;
		card.style.zIndex = String(item.zIndex || 1);
	}

	/** 將指定卡片移至最上層 */
	function bringCardToFront(card) {
		const chartId = card.getAttribute("data-chart-id");
		if (!chartId || state.layoutMode !== "free") {
			return;
		}
		state.layoutZCounter += 1;
		card.style.zIndex = String(state.layoutZCounter);
		if (state.layoutItems[chartId]) {
			state.layoutItems[chartId].zIndex = state.layoutZCounter;
		}
	}

	/** 將目前自由版面配置寫入 localStorage */
	function saveLayoutToStorage() {
		if (state.layoutMode !== "free") {
			return;
		}
		try {
			const payload = {
				version: 1,
				mode: "free",
				items: state.layoutItems
			};
			localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(payload));
		} catch (err) {
			console.warn("無法寫入 localStorage 圖表版面設定：", err);
		}
	}

	/** 由預設三欄 Grid 無縫切換至自由定位畫布（先擷取當下全部卡片精準座標） */
	function ensureFreeLayoutMode() {
		if (state.layoutMode === "free" || !dom.scatterGrid) {
			return;
		}
		const gridRect = dom.scatterGrid.getBoundingClientRect();
		const cards = getScatterCards();
		const snapshot = {};

		cards.forEach((card, index) => {
			const chartId = card.getAttribute("data-chart-id");
			if (!chartId) {
				return;
			}
			const rect = card.getBoundingClientRect();
			const size = clampCardSize(rect.width, rect.height);
			const pos = clampCardPosition(rect.left - gridRect.left, rect.top - gridRect.top, size.width);
			snapshot[chartId] = {
				left: pos.left,
				top: pos.top,
				width: size.width,
				height: size.height,
				zIndex: index + 1
			};
		});

		state.layoutItems = snapshot;
		state.layoutZCounter = cards.length + 1;
		state.layoutMode = "free";
		dom.scatterGrid.classList.add("is-free-layout");

		cards.forEach((card) => {
			const chartId = card.getAttribute("data-chart-id");
			if (chartId && state.layoutItems[chartId]) {
				applyItemToCard(card, state.layoutItems[chartId]);
			}
		});

		updateCanvasHeight();
		resizeAllCharts();
	}

	/** 開啟頁面時從 localStorage 還原上次儲存的自由版面 */
	function applySavedLayout() {
		if (!dom.scatterGrid) {
			return;
		}
		let saved = null;
		try {
			const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
			if (!raw) {
				return;
			}
			saved = JSON.parse(raw);
		} catch (err) {
			console.warn("無法讀取 localStorage 圖表版面設定：", err);
			return;
		}

		if (!saved || saved.version !== 1 || saved.mode !== "free" || !saved.items) {
			return;
		}

		const cards = getScatterCards();
		const gridRect = dom.scatterGrid.getBoundingClientRect();
		const fallbackSnapshots = {};
		cards.forEach((card, idx) => {
			const chartId = card.getAttribute("data-chart-id");
			if (!chartId) {
				return;
			}
			const rect = card.getBoundingClientRect();
			fallbackSnapshots[chartId] = {
				left: Math.max(0, Math.round(rect.left - gridRect.left)),
				top: Math.max(0, Math.round(rect.top - gridRect.top)),
				width: Math.max(MIN_CARD_WIDTH, Math.round(rect.width)),
				height: Math.max(MIN_CARD_HEIGHT, Math.round(rect.height)),
				zIndex: idx + 1
			};
		});

		let maxZ = 10;
		const appliedItems = {};
		cards.forEach((card) => {
			const chartId = card.getAttribute("data-chart-id");
			if (!chartId) {
				return;
			}
			const rawItem = saved.items[chartId];
			const base = rawItem && typeof rawItem === "object" ? rawItem : fallbackSnapshots[chartId];
			if (!base) {
				return;
			}
			const size = clampCardSize(Number(base.width), Number(base.height));
			const pos = clampCardPosition(Number(base.left), Number(base.top), size.width);
			const zIndex = Number(base.zIndex) > 0 ? Math.round(Number(base.zIndex)) : 1;
			if (zIndex > maxZ) {
				maxZ = zIndex;
			}
			appliedItems[chartId] = {
				left: pos.left,
				top: pos.top,
				width: size.width,
				height: size.height,
				zIndex
			};
		});

		state.layoutItems = appliedItems;
		state.layoutZCounter = maxZ;
		state.layoutMode = "free";
		dom.scatterGrid.classList.add("is-free-layout");

		cards.forEach((card) => {
			const chartId = card.getAttribute("data-chart-id");
			if (chartId && state.layoutItems[chartId]) {
				applyItemToCard(card, state.layoutItems[chartId]);
			}
		});

		updateCanvasHeight();
		window.requestAnimationFrame(resizeAllCharts);
	}

	/** 視窗寬度變更時，重新夾制自由版面座標確保所有卡片皆可觸及 */
	function reclampFreeLayoutCards() {
		if (state.layoutMode !== "free") {
			return;
		}
		getScatterCards().forEach((card) => {
			const chartId = card.getAttribute("data-chart-id");
			const item = chartId ? state.layoutItems[chartId] : null;
			if (!item) {
				return;
			}
			const pos = clampCardPosition(item.left, item.top, item.width);
			item.left = pos.left;
			item.top = pos.top;
			applyItemToCard(card, item);
		});
		updateCanvasHeight();
	}

	/** 還原所有類股卡片至預設三欄位置與原始大小，並清除 localStorage 設定 */
	function resetChartLayout() {
		try {
			localStorage.removeItem(LAYOUT_STORAGE_KEY);
		} catch (err) {
			console.warn("無法清除 localStorage 圖表版面設定：", err);
		}

		state.layoutMode = "default";
		state.layoutItems = {};
		state.layoutZCounter = 10;

		if (dom.scatterGrid) {
			dom.scatterGrid.classList.remove("is-free-layout");
			dom.scatterGrid.style.minHeight = "";
		}

		getScatterCards().forEach((card) => {
			card.classList.remove("is-dragging", "is-resizing");
			card.style.left = "";
			card.style.top = "";
			card.style.width = "";
			card.style.height = "";
			card.style.zIndex = "";
			card.style.transform = "";
		});

		window.requestAnimationFrame(() => {
			resizeAllCharts();
		});
		announceLayoutStatus("所有圖表已還原至預設版面");
	}

	/** 為單張類股卡片綁定拖曳、縮放與鍵盤微調事件 */
	function bindCardLayoutInteractions(card) {
		const chartId = card.getAttribute("data-chart-id");
		const chartTitle = card.getAttribute("data-chart-title") || chartId;
		const header = card.querySelector(".card-header");
		const dragHandle = card.querySelector(".chart-drag-handle");
		const resizeHandles = card.querySelectorAll(".chart-resize-handle");

		if (!chartId || !header || !dragHandle) {
			return;
		}

		dragHandle.hidden = false;
		header.classList.add("is-draggable-header");

		card.addEventListener("pointerdown", () => {
			if (state.layoutMode === "free") {
				bringCardToFront(card);
				saveLayoutToStorage();
			}
		});

		let dragState = null;

		function startDragFromElement(captureTarget, event) {
			const control = event.target.closest("button, input, select, textarea, a");
			if (event.button !== 0 || (control && control !== dragHandle)) {
				return;
			}
			const gridRect = dom.scatterGrid.getBoundingClientRect();
			const cardRect = card.getBoundingClientRect();

			dragState = {
				pointerId: event.pointerId,
				captureTarget,
				startClientX: event.clientX,
				startClientY: event.clientY,
				originLeft:
					state.layoutMode === "free" && state.layoutItems[chartId]
						? state.layoutItems[chartId].left
						: Math.round(cardRect.left - gridRect.left),
				originTop:
					state.layoutMode === "free" && state.layoutItems[chartId]
						? state.layoutItems[chartId].top
						: Math.round(cardRect.top - gridRect.top),
				cardWidth: Math.round(cardRect.width),
				active: false,
				finalLeft: null,
				finalTop: null
			};

			try {
				captureTarget.setPointerCapture(event.pointerId);
			} catch (err) {
				// 忽略 capture 例外
			}
		}

		function moveDrag(event) {
			if (!dragState || event.pointerId !== dragState.pointerId) {
				return;
			}
			const dx = event.clientX - dragState.startClientX;
			const dy = event.clientY - dragState.startClientY;

			if (!dragState.active) {
				if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
					return;
				}
				ensureFreeLayoutMode();
				bringCardToFront(card);
				const item = state.layoutItems[chartId];
				if (item) {
					dragState.originLeft = item.left;
					dragState.originTop = item.top;
					dragState.cardWidth = item.width;
				}
				dragState.active = true;
				dragHandle.classList.add("dragging");
				card.classList.add("is-dragging");
				document.body.classList.add("is-layout-interacting");
			}

			const clamped = clampCardPosition(
				dragState.originLeft + dx,
				dragState.originTop + dy,
				dragState.cardWidth
			);
			dragState.finalLeft = clamped.left;
			dragState.finalTop = clamped.top;

			const offsetX = clamped.left - dragState.originLeft;
			const offsetY = clamped.top - dragState.originTop;
			card.style.transform = `translate3d(${offsetX}px, ${offsetY}px, 0)`;
		}

		function finishDrag() {
			if (!dragState) {
				return;
			}
			const finished = dragState;
			dragState = null;

			dragHandle.classList.remove("dragging");
			card.classList.remove("is-dragging");
			document.body.classList.remove("is-layout-interacting");
			card.style.transform = "";

			if (finished.active && finished.finalLeft !== null && finished.finalTop !== null) {
				const item = state.layoutItems[chartId];
				if (item) {
					item.left = finished.finalLeft;
					item.top = finished.finalTop;
					applyItemToCard(card, item);
				}
				updateCanvasHeight();
				saveLayoutToStorage();
			}
		}

		header.addEventListener("pointerdown", (event) => {
			startDragFromElement(header, event);
		});
		header.addEventListener("pointermove", moveDrag);
		header.addEventListener("lostpointercapture", finishDrag);
		header.addEventListener("pointerup", (event) => {
			if (dragState && event.pointerId === dragState.pointerId) {
				if (header.hasPointerCapture && header.hasPointerCapture(event.pointerId)) {
					header.releasePointerCapture(event.pointerId);
				} else {
					finishDrag();
				}
			}
		});

		dragHandle.addEventListener("keydown", (event) => {
			const step = event.shiftKey ? KEYBOARD_STEP_PX * 3 : KEYBOARD_STEP_PX;
			let dx = 0;
			let dy = 0;
			let dirLabel = "";

			if (event.key === "ArrowLeft") {
				dx = -step;
				dirLabel = "向左";
			} else if (event.key === "ArrowRight") {
				dx = step;
				dirLabel = "向右";
			} else if (event.key === "ArrowUp") {
				dy = -step;
				dirLabel = "向上";
			} else if (event.key === "ArrowDown") {
				dy = step;
				dirLabel = "向下";
			} else {
				return;
			}

			event.preventDefault();
			ensureFreeLayoutMode();
			bringCardToFront(card);
			const item = state.layoutItems[chartId];
			if (!item) {
				return;
			}
			const clamped = clampCardPosition(item.left + dx, item.top + dy, item.width);
			item.left = clamped.left;
			item.top = clamped.top;
			applyItemToCard(card, item);
			updateCanvasHeight();
			saveLayoutToStorage();
			announceLayoutStatus(`${chartTitle}圖表已${dirLabel}移動`);
		});

		resizeHandles.forEach((handle) => {
			const dir = handle.getAttribute("data-resize-dir") || "se";
			let resizeState = null;

			handle.addEventListener("pointerdown", (event) => {
				if (event.button !== 0) {
					return;
				}
				event.stopPropagation();
				ensureFreeLayoutMode();
				bringCardToFront(card);

				const item = state.layoutItems[chartId];
				if (!item) {
					return;
				}
				resizeState = {
					pointerId: event.pointerId,
					startClientX: event.clientX,
					startClientY: event.clientY,
					startWidth: item.width,
					startHeight: item.height
				};

				card.classList.add("is-resizing");
				document.body.classList.add("is-layout-interacting");
				try {
					handle.setPointerCapture(event.pointerId);
				} catch (err) {
					// 忽略 capture 例外
				}
			});

			handle.addEventListener("pointermove", (event) => {
				if (!resizeState || event.pointerId !== resizeState.pointerId) {
					return;
				}
				const item = state.layoutItems[chartId];
				if (!item) {
					return;
				}
				const dx = event.clientX - resizeState.startClientX;
				const dy = event.clientY - resizeState.startClientY;

				const targetWidth = dir === "s" ? resizeState.startWidth : resizeState.startWidth + dx;
				const targetHeight = dir === "e" ? resizeState.startHeight : resizeState.startHeight + dy;
				const clamped = clampCardSize(targetWidth, targetHeight);

				item.width = clamped.width;
				item.height = clamped.height;
				card.style.width = `${item.width}px`;
				card.style.height = `${item.height}px`;
				updateCanvasHeight();
				scheduleChartResize(chartId);
			});

			function finishResize() {
				if (!resizeState) {
					return;
				}
				resizeState = null;
				card.classList.remove("is-resizing");
				document.body.classList.remove("is-layout-interacting");
				updateCanvasHeight();
				if (state.charts[chartId]) {
					state.charts[chartId].resize();
				}
				saveLayoutToStorage();
			}

			handle.addEventListener("lostpointercapture", finishResize);
			handle.addEventListener("pointerup", (event) => {
				if (resizeState && event.pointerId === resizeState.pointerId) {
					if (handle.hasPointerCapture && handle.hasPointerCapture(event.pointerId)) {
						handle.releasePointerCapture(event.pointerId);
					} else {
						finishResize();
					}
				}
			});

			if (dir === "se") {
				handle.addEventListener("keydown", (event) => {
					const step = event.shiftKey ? KEYBOARD_STEP_PX * 3 : KEYBOARD_STEP_PX;
					let dw = 0;
					let dh = 0;

					if (event.key === "ArrowRight") {
						dw = step;
					} else if (event.key === "ArrowLeft") {
						dw = -step;
					} else if (event.key === "ArrowDown") {
						dh = step;
					} else if (event.key === "ArrowUp") {
						dh = -step;
					} else {
						return;
					}

					event.preventDefault();
					ensureFreeLayoutMode();
					bringCardToFront(card);
					const item = state.layoutItems[chartId];
					if (!item) {
						return;
					}
					const clamped = clampCardSize(item.width + dw, item.height + dh);
					item.width = clamped.width;
					item.height = clamped.height;
					applyItemToCard(card, item);
					updateCanvasHeight();
					scheduleChartResize(chartId);
					saveLayoutToStorage();
					announceLayoutStatus(`${chartTitle}圖表尺寸已調整`);
				});
			}
		});
	}

	/** 初始化全部類股卡片的自由版面功能並自動套用 localStorage 紀錄 */
	function initChartLayoutManager() {
		getScatterCards().forEach(bindCardLayoutInteractions);
		applySavedLayout();
	}

	/**
	 * 綁定所有 DOM 控制項與視窗事件。
	 */
	function bindEvents() {
		dom.themeToggleBtn.addEventListener("click", () => {
			const nextTheme = state.theme === "dark" ? "light" : "dark";
			applyTheme(nextTheme, true);
		});

		dom.refreshNowBtn.addEventListener("click", () => {
			if (state.mode === "history" && state.currentQuoteTime) {
				loadHistorySnapshot(state.currentQuoteTime);
			} else {
				loadLiveData();
			}
		});

		if (dom.resetLayoutBtn) {
			dom.resetLayoutBtn.addEventListener("click", () => {
				resetChartLayout();
			});
		}

		dom.backToLiveBtn.addEventListener("click", () => {
			loadLiveData();
		});

		dom.timeSlider.addEventListener("input", () => {
			handleSliderSelection(false);
		});

		dom.timeSlider.addEventListener("change", () => {
			handleSliderSelection(true);
		});

		// 滑鼠進入或按住滑桿時暫停倒數；離開並放開後重新開始 60 秒倒數回即時
		dom.replayBar.addEventListener("mouseenter", () => {
			state.isPointerOnSlider = true;
			if (state.mode === "history") {
				updateStatusUi();
			}
		});

		dom.replayBar.addEventListener("mouseleave", () => {
			state.isPointerOnSlider = false;
			if (state.mode === "history" && !state.isDraggingSlider) {
				state.countdownSec = REFRESH_INTERVAL_SEC;
				updateStatusUi();
			}
		});

		dom.timeSlider.addEventListener("pointerdown", () => {
			state.isDraggingSlider = true;
			if (state.mode === "history") {
				updateStatusUi();
			}
		});

		window.addEventListener("pointerup", () => {
			if (!state.isDraggingSlider) {
				return;
			}
			state.isDraggingSlider = false;
			if (state.mode === "history" && !state.isPointerOnSlider) {
				state.countdownSec = REFRESH_INTERVAL_SEC;
				updateStatusUi();
			}
		});

		window.addEventListener("resize", () => {
			reclampFreeLayoutCards();
			resizeAllCharts();
		});

		// 綁定三張下方表格列 hover 與表頭排序互動
		CATEGORY_CONFIGS.forEach((cfg) => {
			const tbody = document.getElementById(cfg.tableBodyDomId);
			if (tbody) {
				tbody.addEventListener("mouseover", (evt) => {
					const row = evt.target ? evt.target.closest("tr[data-code]") : null;
					if (!row) {
						return;
					}
					const code = row.dataset.code || "";
					if (!code) {
						return;
					}
					highlightStockOnChart(cfg.key, code, row);
				});

				tbody.addEventListener("mouseleave", () => {
					clearHighlightOnChart(cfg.key);
				});
			}
		});

		// 綁定漲跌幅計算基準切換按鈕（今日開盤價 / 昨日收盤價）
		document.querySelectorAll(".basis-btn").forEach((btn) => {
			btn.addEventListener("click", () => {
				const targetBasis = btn.dataset.basis || "open";
				if (targetBasis !== state.pctBasis) {
					applyBasis(targetBasis, true, true);
				}
			});
		});

		document.querySelectorAll(".stock-table th.sortable").forEach((th) => {
			th.addEventListener("click", () => {
				const table = th.closest("table.stock-table");
				const category = table ? table.dataset.category : "";
				const sortField = th.dataset.sort || "";
				const cfg = CATEGORY_CONFIGS.find((item) => item.key === category);
				if (!cfg || !sortField) {
					return;
				}

				const prev = state.sortState[category] || { field: "rank", dir: "asc" };
				let nextDir = (sortField === "pct" || sortField === "inRatio") ? "desc" : "asc";
				if (prev.field === sortField) {
					nextDir = prev.dir === "asc" ? "desc" : "asc";
				}
				state.sortState[category] = { field: sortField, dir: nextDir };

				table.querySelectorAll("th.sortable").forEach((header) => {
					const isCurrent = header === th;
					header.classList.toggle("is-sorted", isCurrent);
					const indicator = header.querySelector(".sort-indicator");
					if (indicator) {
						indicator.textContent = isCurrent ? (nextDir === "asc" ? "▲" : "▼") : "⇅";
					}
				});

				clearHighlightOnChart(category);
				const categoryItems = state.currentItems.filter((item) => item.Category === category);
				renderCategoryTable(cfg, categoryItems);
			});
		});
	}

	/**
	 * 初始化頁面元件、ECharts 實例與首次資料載入。
	 */
	function init() {
		dom.modeBadge = document.getElementById("modeBadge");
		dom.lastUpdateText = document.getElementById("lastUpdateText");
		dom.countdownText = document.getElementById("countdownText");
		dom.backToLiveBtn = document.getElementById("backToLiveBtn");
		dom.refreshNowBtn = document.getElementById("refreshNowBtn");
		dom.resetLayoutBtn = document.getElementById("resetLayoutBtn");
		dom.themeToggleBtn = document.getElementById("themeToggleBtn");
		dom.scatterGrid = document.getElementById("scatterGrid");
		dom.layoutLiveRegion = document.getElementById("layoutLiveRegion");
		dom.replayBar = document.getElementById("replayBar");
		dom.replayStartTime = document.getElementById("replayStartTime");
		dom.replayEndTime = document.getElementById("replayEndTime");
		dom.replayCurrentTime = document.getElementById("replayCurrentTime");
		dom.timeSlider = document.getElementById("timeSlider");
		dom.statusBanner = document.getElementById("statusBanner");

		if (typeof echarts === "undefined") {
			showStatusBanner("ECharts 函式庫未載入成功，請確認 js/echarts.min.js 是否存在並重新整理頁面。", "error");
			return;
		}

		state.queryDate = readQueryDateParam();
		initChartLayoutManager();
		CATEGORY_CONFIGS.forEach((cfg) => {
			const container = document.getElementById(cfg.chartDomId);
			if (container) {
				state.charts[cfg.key] = echarts.init(container);
			}
		});

		loadSavedBasis(false);
		loadSavedTheme();
		bindEvents();
		window.requestAnimationFrame(resizeAllCharts);
		loadLiveData();
		startCountdownTicker();
	}

	document.addEventListener("DOMContentLoaded", init);
})();
