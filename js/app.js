/**
 * FubonE01 冰火圖／現貨力道圖 前端主控腳本
 * 支援：
 * 1. 依 chart_spec.md 繪製圖表 1（口差）、圖表 2（筆差）、圖表 3（散戶）
 * 2. Bar 與 Line 皆使用 markPoint 標示最高與最低點
 * 3. 左 Y 軸啟用 scale: true 自動貼合縮放，並以 markLine 標示昨收線
 * 4. 每 60 秒背景自動更新（不整頁重載）
 * 5. 日間／夜間模式切換並儲存於 localStorage
 */
(function () {
	"use strict";

	const THEME_STORAGE_KEY = "fdde_theme";
	const SYMBOL_STORAGE_KEY = "fdde_symbol";
	const LAYOUT_STORAGE_KEY = "fdde_forsb_chart_layout_v1";
	const DEFAULT_SYMBOL = "FITX*1";
	const REFRESH_INTERVAL_SEC = 60;
	const MIN_CARD_WIDTH = 280;
	const MIN_CARD_HEIGHT = 220;
	const DRAG_THRESHOLD_PX = 4;
	const KEYBOARD_STEP_PX = 16;
	// 資料來源已改由 window.SUPABASE_CONFIG（js/supabase_config.js）提供
	// 固定盤中時間軸起迄（08:45 ~ 13:45，每分鐘 1 格，跨度 300 分鐘）
	const MARKET_START_MIN = 8 * 60 + 45;
	const MARKET_END_MIN = 13 * 60 + 45;
	const FIXED_SLOT_COUNT = MARKET_END_MIN - MARKET_START_MIN; // 300 格

	const SYMBOL_LABELS = {
		"FITX*1": "台指期",
		"FIMTX*1": "小型台指",
		"FITM*1": "微型台指"
	};

	/** 三張圖表定義（對應 chart_spec.md） */
	const CHART_DEFS = [
		{
			domId: "chartVolumeDiff",
			barField: "volumeDiff",
			barName: "口差",
			titleSuffix: "口差",
			isPrimaryHighlight: true
		},
		{
			domId: "chartTickDiff",
			barField: "tickDiff",
			barName: "成交筆差",
			titleSuffix: "筆差",
			isPrimaryHighlight: false
		},
		{
			domId: "chartRetailDiff",
			barField: "retailDiff",
			barName: "散戶",
			titleSuffix: "散戶",
			isPrimaryHighlight: false
		}
	];

	const state = {
		theme: "dark",
		selectedSymbol: DEFAULT_SYMBOL,
		selectedDate: "",
		countdown: REFRESH_INTERVAL_SEC,
		lastPayload: null,
		charts: {},
		layoutMode: "default", // "default" | "free"
		layoutZCounter: 10,
		layoutItems: {},
		liveRegionTimerId: null
	};

	const els = {};

	/** 初始化 DOM 參照與防呆檢查 */
	function initElements() {
		els.statusBadge = document.getElementById("statusBadge");
		els.symbolBtns = document.querySelectorAll(".symbol-btn");
		els.tradeDateSelect = document.getElementById("tradeDateSelect");
		els.tradeDateInput = document.getElementById("tradeDateInput");
		els.countdownText = document.getElementById("countdownText");
		els.refreshBtn = document.getElementById("refreshBtn");
		els.resetLayoutBtn = document.getElementById("resetLayoutBtn");
		els.themeToggleBtn = document.getElementById("themeToggleBtn");
		els.chartsGrid = document.getElementById("chartsGrid");
		els.layoutLiveRegion = document.getElementById("layoutLiveRegion");
		els.errorBanner = document.getElementById("errorBanner");
		els.kpiPriceLabel = document.getElementById("kpiPriceLabel");
		els.kpiTxPrice = document.getElementById("kpiTxPrice");
		els.kpiTxDiff = document.getElementById("kpiTxDiff");
		els.kpiVolumeDiff = document.getElementById("kpiVolumeDiff");
		els.kpiLatestTime = document.getElementById("kpiLatestTime");
		els.kpiTickDiff = document.getElementById("kpiTickDiff");
		els.kpiRecordCount = document.getElementById("kpiRecordCount");
		els.kpiRetailDiff = document.getElementById("kpiRetailDiff");
		els.kpiVix = document.getElementById("kpiVix");
		els.kpiTseIndex = document.getElementById("kpiTseIndex");
	}

	/** 顯示或隱藏頂部錯誤提示橫幅 */
	function showError(message) {
		if (!message) {
			els.errorBanner.hidden = true;
			els.errorBanner.textContent = "";
			return;
		}
		els.errorBanner.hidden = false;
		els.errorBanner.textContent = message;
	}

	/** 取得目前主題對應的 ECharts 色彩方案 */
	function getThemePalette(theme, isPrimaryHighlight) {
		if (theme === "light") {
			return {
				backgroundColor: "#ffffff",
				titleColor: isPrimaryHighlight ? "#dc2626" : "#334155",
				axisLabelColor: "#334155",
				axisLineColor: "#94a3b8",
				gridLineColor: "#e2e8f0",
				txLineColor: "#1d4ed8",
				preCloseColor: "#334155",
				txMaxLabelColor: "#dc2626",
				txMinLabelColor: "#059669",
				barPosColor: "#ef4444",
				barNegColor: "#10b981",
				barMaxLabelColor: "#b91c1c",
				barMinLabelColor: "#047857",
				tooltipBg: "rgba(255, 255, 255, 0.96)",
				tooltipBorder: "#cbd5e1",
				tooltipText: "#0f172a"
			};
		}

		// 夜間模式：還原 Excel 黑底（#000000）與高對比黃／紅／綠配色，前日收盤線使用亮白色
		return {
			backgroundColor: "#000000",
			titleColor: isPrimaryHighlight ? "#ff0000" : "#b0b8c4",
			axisLabelColor: "#ffffff",
			axisLineColor: "#52525b",
			gridLineColor: "#2e2e36",
			txLineColor: "#ffff00",
			preCloseColor: "#ffffff",
			txMaxLabelColor: "#ffffff",
			txMinLabelColor: "#ffffff",
			barPosColor: "#ff0000",
			barNegColor: "#00b050",
			barMaxLabelColor: "#ff4d4f",
			barMinLabelColor: "#00ff6a",
			tooltipBg: "rgba(18, 22, 30, 0.94)",
			tooltipBorder: "#3f3f46",
			tooltipText: "#f8fafc"
		};
	}

	/** 套用日間或夜間模式並寫入 localStorage */
	function applyTheme(theme, persist) {
		const validTheme = theme === "light" ? "light" : "dark";
		state.theme = validTheme;
		document.documentElement.setAttribute("data-theme", validTheme);
		els.themeToggleBtn.textContent =
			validTheme === "dark" ? "切換日間模式" : "切換夜間模式";

		if (persist) {
			try {
				localStorage.setItem(THEME_STORAGE_KEY, validTheme);
			} catch (err) {
				console.warn("無法寫入 localStorage 主題設定：", err);
			}
		}

		if (state.lastPayload) {
			renderAllCharts(state.lastPayload);
		}
	}

	/** 讀取 localStorage 保存的主題，預設為夜間模式 */
	function loadSavedTheme() {
		try {
			const saved = localStorage.getItem(THEME_STORAGE_KEY);
			if (saved === "light" || saved === "dark") {
				return saved;
			}
		} catch (err) {
			console.warn("無法讀取 localStorage 主題設定：", err);
		}
		return "dark";
	}

	/** 讀取 localStorage 保存的商品代碼，預設為 FITX*1 */
	function loadSavedSymbol() {
		try {
			const saved = localStorage.getItem(SYMBOL_STORAGE_KEY);
			if (saved && SYMBOL_LABELS[saved]) {
				return saved;
			}
		} catch (err) {
			console.warn("無法讀取 localStorage 商品設定：", err);
		}
		return DEFAULT_SYMBOL;
	}

	/** 設定目前選中商品，更新按鈕狀態並選擇性存進 localStorage */
	function applySymbolSelection(symbol, persist) {
		const validSymbol = SYMBOL_LABELS[symbol] ? symbol : DEFAULT_SYMBOL;
		state.selectedSymbol = validSymbol;
		const symbolName = SYMBOL_LABELS[validSymbol];

		if (els.kpiPriceLabel) {
			els.kpiPriceLabel.textContent = symbolName + "近月";
		}

		if (els.symbolBtns) {
			els.symbolBtns.forEach(function (btn) {
				if (btn.getAttribute("data-symbol") === validSymbol) {
					btn.classList.add("active");
				} else {
					btn.classList.remove("active");
				}
			});
		}

		if (persist) {
			try {
				localStorage.setItem(SYMBOL_STORAGE_KEY, validSymbol);
			} catch (err) {
				console.warn("無法寫入 localStorage 商品設定：", err);
			}
		}
	}

	/** 取得今日 yyyy-MM-dd 字串 */
	function getTodayString() {
		const now = new Date();
		const yyyy = now.getFullYear();
		const mm = String(now.getMonth() + 1).padStart(2, "0");
		const dd = String(now.getDate()).padStart(2, "0");
		return yyyy + "-" + mm + "-" + dd;
	}

	/** 格式化數字（千分位） */
	function formatNumber(val, decimals) {
		if (val === null || val === undefined || isNaN(val)) {
			return "--";
		}
		return Number(val).toLocaleString("zh-TW", {
			minimumFractionDigits: decimals,
			maximumFractionDigits: decimals
		});
	}

	/** 套用正負紅綠色彩類別至 KPI 元素 */
	function setSignedClass(el, val) {
		el.classList.remove("val-up", "val-down");
		if (val === null || val === undefined || isNaN(val)) {
			return;
		}
		if (Number(val) > 0) {
			el.classList.add("val-up");
		} else if (Number(val) < 0) {
			el.classList.add("val-down");
		}
	}

	/** 找出最後一筆非空欄位值 */
	function findLatestValidRecord(records) {
		if (!records || records.length === 0) {
			return null;
		}
		for (let i = records.length - 1; i >= 0; i--) {
			const r = records[i];
			if (
				r.txNearMonth !== null ||
				r.volumeDiff !== null ||
				r.tickDiff !== null ||
				r.retailDiff !== null
			) {
				return r;
			}
		}
		return records[records.length - 1];
	}

	/** 更新上方即時數據摘要 KPI 卡片 */
	function updateKpiStrip(payload) {
		const records = payload.records || [];
		const latest = findLatestValidRecord(records);
		const preClose = payload.txPreClose;
		const symbolName = payload.symbolName || SYMBOL_LABELS[state.selectedSymbol] || "台指期";

		if (els.kpiPriceLabel) {
			els.kpiPriceLabel.textContent = symbolName + "近月";
		}
		els.kpiRecordCount.textContent = "總筆數：" + (payload.count || 0);

		if (!latest) {
			els.kpiTxPrice.textContent = "--";
			els.kpiTxDiff.textContent = preClose !== null ? "昨收：" + formatNumber(preClose, 0) : "昨收：--";
			els.kpiVolumeDiff.textContent = "--";
			els.kpiTickDiff.textContent = "--";
			els.kpiRetailDiff.textContent = "--";
			els.kpiVix.textContent = "--";
			els.kpiLatestTime.textContent = "時間：無資料";
			els.kpiTseIndex.textContent = "加權：--";
			setSignedClass(els.kpiTxPrice, null);
			setSignedClass(els.kpiVolumeDiff, null);
			setSignedClass(els.kpiTickDiff, null);
			setSignedClass(els.kpiRetailDiff, null);
			return;
		}

		els.kpiTxPrice.textContent = formatNumber(latest.txNearMonth, 0);
		if (latest.txNearMonth !== null && preClose !== null) {
			const delta = Number(latest.txNearMonth) - Number(preClose);
			const sign = delta > 0 ? "+" : "";
			els.kpiTxDiff.textContent =
				"昨收 " + formatNumber(preClose, 0) + "（" + sign + formatNumber(delta, 0) + "）";
			setSignedClass(els.kpiTxPrice, delta);
		} else {
			els.kpiTxDiff.textContent = preClose !== null ? "昨收：" + formatNumber(preClose, 0) : "昨收：--";
			setSignedClass(els.kpiTxPrice, null);
		}

		els.kpiVolumeDiff.textContent = formatNumber(latest.volumeDiff, 0);
		setSignedClass(els.kpiVolumeDiff, latest.volumeDiff);
		els.kpiLatestTime.textContent = "最新時間：" + (latest.time || "--");

		els.kpiTickDiff.textContent = formatNumber(latest.tickDiff, 0);
		setSignedClass(els.kpiTickDiff, latest.tickDiff);

		els.kpiRetailDiff.textContent = formatNumber(latest.retailDiff, 0);
		setSignedClass(els.kpiRetailDiff, latest.retailDiff);

		els.kpiVix.textContent = formatNumber(latest.vixIndex, 2);
		els.kpiTseIndex.textContent = "加權：" + formatNumber(latest.tseIndex, 2);
	}

	/** 同步交易日期下拉選單與日期輸入框 */
	function syncDateControls(payload) {
		const dates = payload.availableDates || [];
		const current = payload.date || state.selectedDate;

		els.tradeDateSelect.innerHTML = "";
		const mergedDates = dates.slice();
		if (current && mergedDates.indexOf(current) === -1) {
			mergedDates.unshift(current);
		}
		if (mergedDates.length === 0) {
			mergedDates.push(getTodayString());
		}

		mergedDates.forEach(function (d) {
			const opt = document.createElement("option");
			opt.value = d;
			opt.textContent = d;
			if (d === current) {
				opt.selected = true;
			}
			els.tradeDateSelect.appendChild(opt);
		});

		els.tradeDateInput.value = current;
		state.selectedDate = current;
	}

	/** 格式化總分鐘數為 HH:mm 字串 */
	function formatMinutesToHhmm(totalMinutes) {
		const normalized = ((totalMinutes % 1440) + 1440) % 1440;
		const hh = String(Math.floor(normalized / 60)).padStart(2, "0");
		const mm = String(normalized % 60).padStart(2, "0");
		return hh + ":" + mm;
	}

	/** 產生標準盤中 08:45 ~ 13:45（共 301 格，300 分鐘）時間標籤陣列 */
	function buildTradingTimeSlots() {
		const slots = [];
		for (let mins = MARKET_START_MIN; mins <= MARKET_END_MIN; mins += 1) {
			slots.push(formatMinutesToHhmm(mins));
		}
		return slots;
	}

	/** 將 HH:mm 轉為自 00:00 起的總分鐘數 */
	function parseTimeToMinutes(hhmm) {
		if (!hhmm || typeof hhmm !== "string") {
			return null;
		}
		const parts = hhmm.split(":");
		if (parts.length < 2) {
			return null;
		}
		const h = Number(parts[0]);
		const m = Number(parts[1]);
		if (isNaN(h) || isNaN(m)) {
			return null;
		}
		return h * 60 + m;
	}

	/** 判斷單筆紀錄是否含任何有效核心報價欄位 */
	function hasRecordPayloadValue(rec) {
		if (!rec) {
			return false;
		}
		return (
			(rec.txNearMonth !== null && rec.txNearMonth !== undefined) ||
			(rec.volumeDiff !== null && rec.volumeDiff !== undefined) ||
			(rec.tickDiff !== null && rec.tickDiff !== undefined) ||
			(rec.retailDiff !== null && rec.retailDiff !== undefined) ||
			(rec.tseIndex !== null && rec.tseIndex !== undefined) ||
			(rec.tseInNo !== null && rec.tseInNo !== undefined) ||
			(rec.tseOutNo !== null && rec.tseOutNo !== undefined) ||
			(rec.tseNwInNo !== null && rec.tseNwInNo !== undefined) ||
			(rec.tseNwOutNo !== null && rec.tseNwOutNo !== undefined) ||
			(rec.txSpread !== null && rec.txSpread !== undefined)
		);
	}

	/** 判斷時間標籤是否已進入現貨開盤後（>= 09:00） */
	function isAfterTseOpenSlot(hhmm) {
		const mins = parseTimeToMinutes(hhmm);
		return mins !== null && mins >= 9 * 60;
	}

	/** 取得 09:00 後才有效的數值；開盤前槽位一律回傳 null */
	function getAfterOpenNumericValue(slot, fieldName) {
		if (!slot || !slot.record || !isAfterTseOpenSlot(slot.time)) {
			return null;
		}
		const val = slot.record[fieldName];
		if (val === null || val === undefined || isNaN(Number(val))) {
			return null;
		}
		return Number(val);
	}

	/** 為前後皆為 null 的孤立單點補上圓點標記，避免斷線期間單點隱形 */
	function decorateIsolatedPoints(rawValues) {
		return rawValues.map(function (v, idx) {
			if (v === null || v === undefined) {
				return null;
			}
			const prevNull = idx === 0 || rawValues[idx - 1] === null || rawValues[idx - 1] === undefined;
			const nextNull =
				idx === rawValues.length - 1 ||
				rawValues[idx + 1] === null ||
				rawValues[idx + 1] === undefined;
			if (prevNull && nextNull) {
				return {
					value: v,
					showSymbol: true,
					symbol: "circle",
					symbolSize: 6
				};
			}
			return v;
		});
	}

	/** 依有效加權指數資料計算自動貼合縮放之 Y 軸設定 */
	function buildTseAxisConfig(rawValues, position, palette, showSplitLine) {
		const vals = rawValues.filter(function (v) {
			return v !== null && v !== undefined && !isNaN(Number(v));
		}).map(Number);

		const cfg = {
			type: "value",
			position: position,
			axisLine: {
				show: position === "right",
				lineStyle: { color: palette.axisLineColor }
			},
			axisTick: { show: position === "right" },
			axisLabel: {
				color: palette.axisLabelColor,
				fontSize: 11
			},
			splitLine: showSplitLine
				? { show: true, lineStyle: { color: palette.gridLineColor, width: 1 } }
				: { show: false }
		};

		if (vals.length > 0) {
			const dataMin = Math.min.apply(null, vals);
			const dataMax = Math.max.apply(null, vals);
			const span = Math.max(dataMax - dataMin, 50);
			const pad = Math.ceil(span * 0.08);
			cfg.min = Math.floor((dataMin - pad) / 50) * 50;
			cfg.max = Math.ceil((dataMax + pad) / 50) * 50;
		} else {
			cfg.scale = true;
		}
		return cfg;
	}

	/** 建立統一格式的最高／最低 markPoint 設定 */
	function buildMinMaxMarkPoint(opts) {
		const decimals = opts.decimals !== undefined ? opts.decimals : 0;
		const formatter = function (param) {
			return formatNumber(param.value, decimals);
		};
		return {
			symbolSize: opts.symbolSize || 38,
			data: [
				{
					type: "max",
					name: opts.namePrefix + "最高",
					symbol: opts.maxSymbol || "circle",
					symbolSize: opts.markerSize || 10,
					itemStyle: { color: opts.maxMarkerColor || "#ff0000" },
					label: {
						show: true,
						position: "top",
						color: opts.maxLabelColor,
						fontWeight: "bold",
						fontSize: 11,
						formatter: formatter
					}
				},
				{
					type: "min",
					name: opts.namePrefix + "最低",
					symbol: opts.minSymbol || "circle",
					symbolSize: opts.markerSize || 10,
					itemStyle: { color: opts.minMarkerColor || "#00ff00" },
					label: {
						show: true,
						position: "bottom",
						color: opts.minLabelColor,
						fontWeight: "bold",
						fontSize: 11,
						formatter: formatter
					}
				}
			]
		};
	}

	/** 建立共用時間軸與 Tooltip 格式化器 */
	function buildCommonAxisTooltip(palette, decimalsBySeries) {
		return {
			trigger: "axis",
			axisPointer: { type: "cross" },
			backgroundColor: palette.tooltipBg,
			borderColor: palette.tooltipBorder,
			textStyle: { color: palette.tooltipText, fontSize: 12 },
			formatter: function (params) {
				if (!params || params.length === 0) {
					return "";
				}
				const timeLabel = params[0].axisValue || "--";
				const lines = ["<div style='font-weight:bold;margin-bottom:4px'>" + timeLabel + "</div>"];
				let hasValueInSlot = false;
				params.forEach(function (p) {
					const rawVal = p.data && typeof p.data === "object" ? p.data.value : p.value;
					if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
						hasValueInSlot = true;
						const dec = decimalsBySeries && decimalsBySeries[p.seriesName] !== undefined
							? decimalsBySeries[p.seriesName]
							: 0;
						lines.push(p.marker + p.seriesName + "：" + formatNumber(rawVal, dec));
					}
				});
				if (!hasValueInSlot) {
					lines.push("<span style='opacity:0.75'>無資料（尚未開盤或無報價）</span>");
				}
				return lines.join("<br/>");
			}
		};
	}

	/** 建立共用 X 軸與空資料提示文字 */
	function buildCommonXAxis(xTimes, palette) {
		return [
			{
				type: "category",
				data: xTimes,
				boundaryGap: true,
				axisLine: { lineStyle: { color: palette.axisLineColor } },
				axisTick: { show: false },
				axisLabel: {
					color: palette.axisLabelColor,
					fontSize: 11,
					interval: function (index, value) {
						return value !== "" && index % 30 === 0;
					}
				},
				splitLine: { show: false }
			}
		];
	}

	function buildEmptyGraphic(hasAnyData, message, palette) {
		if (hasAnyData) {
			return [];
		}
		return [
			{
				type: "text",
				left: "center",
				top: "middle",
				style: {
					text: message,
					fill: palette.axisLabelColor,
					fontSize: 14,
					opacity: 0.65
				}
			}
		];
	}

	/**
	 * 將後端資料精準對齊至固定「每分鐘 1 格」時間軸（08:45 ~ 13:45，共 301 格），確保：
	 * 1. 狀況一：若開盤前段（如 08:45~09:00）斷線無資料，左側保留對應分鐘數空白，09:01 畫在 X 軸 09:01 位置；
	 * 2. 狀況二：若盤中（如 09:51~10:00）斷線缺漏，中間保留對應分鐘數空白，10:01 畫在 X 軸 10:01 位置且折線不跨空連線；
	 * 3. 純盤外測試資料：同樣依每分鐘 1 格展開（中間若跳分鐘亦保留空白），固定總寬至少 300 格向右留白。
	 */
	function alignRecordsToTimeline(records) {
		const hasIntraday = records.some(function (r) {
			const m = parseTimeToMinutes(r.time);
			return m !== null && m >= MARKET_START_MIN && m <= MARKET_END_MIN;
		});

		if (hasIntraday) {
			const timeSlots = buildTradingTimeSlots();
			const slotMap = {};
			const extraAfterHours = [];

			records.forEach(function (r) {
				const m = parseTimeToMinutes(r.time);
				if (m !== null && m >= MARKET_START_MIN && m <= MARKET_END_MIN) {
					const existing = slotMap[r.time];
					// 同分鐘若同時存在空白列與有效報價列，保留有效報價列
					if (!existing || hasRecordPayloadValue(r)) {
						slotMap[r.time] = r;
					}
				} else {
					extraAfterHours.push(r);
				}
			});

			const aligned = timeSlots.map(function (t) {
				return {
					time: t,
					record: slotMap[t] || null
				};
			});

			// 盤後若有少數測試筆（如 18:52），附加於時間軸最後以保留完整性
			extraAfterHours.forEach(function (r) {
				aligned.push({
					time: r.time || "",
					record: r
				});
			});

			return aligned;
		}

		// 純盤外測試資料模式（例：僅晚間測試紀錄）：以首筆分鐘為起點，每分鐘 1 格展開至至少 300 格
		const minuteList = records
			.map(function (r) { return parseTimeToMinutes(r.time); })
			.filter(function (m) { return m !== null; });

		if (minuteList.length === 0) {
			const emptySlots = [];
			for (let i = 0; i < FIXED_SLOT_COUNT; i += 1) {
				emptySlots.push({ time: "", record: null });
			}
			return emptySlots;
		}

		const firstMin = minuteList[0];
		const lastMin = minuteList[minuteList.length - 1];
		const slotCount = Math.max(FIXED_SLOT_COUNT, lastMin - firstMin + 1);
		const afterMap = {};

		records.forEach(function (r) {
			const m = parseTimeToMinutes(r.time);
			if (m !== null) {
				const existing = afterMap[m];
				if (!existing || hasRecordPayloadValue(r)) {
					afterMap[m] = r;
				}
			}
		});

		const aligned = [];
		for (let offset = 0; offset < slotCount; offset += 1) {
			const curMin = firstMin + offset;
			const rec = afterMap[curMin] || null;
			aligned.push({
				time: rec ? (rec.time || formatMinutesToHhmm(curMin)) : formatMinutesToHhmm(curMin),
				record: rec
			});
		}
		return aligned;
	}

	/** 建立單張 ECharts 雙 Y 軸組合圖設定 */
	function buildChartOption(def, payload) {
		const palette = getThemePalette(state.theme, def.isPrimaryHighlight);
		const records = payload.records || [];
		const displayDate = (payload.date || "").replace(/-/g, "/");
		const symbolName = payload.symbolName || SYMBOL_LABELS[state.selectedSymbol] || "台指期";

		const aligned = alignRecordsToTimeline(records);
		const xTimes = aligned.map(function (slot) { return slot.time; });
		const rawTxValues = aligned.map(function (slot) {
			return slot.record ? slot.record.txNearMonth : null;
		});
		const barSeriesData = aligned.map(function (slot) {
			return slot.record ? slot.record[def.barField] : null;
		});

		// 為前後皆為 null 的孤立單點顯示小圓點（避免因 connectNulls: false 導致單點完全看不見）
		const txSeriesData = rawTxValues.map(function (v, idx) {
			if (v === null || v === undefined) {
				return null;
			}
			const prevNull = idx === 0 || rawTxValues[idx - 1] === null || rawTxValues[idx - 1] === undefined;
			const nextNull =
				idx === rawTxValues.length - 1 ||
				rawTxValues[idx + 1] === null ||
				rawTxValues[idx + 1] === undefined;
			if (prevNull && nextNull) {
				return {
					value: v,
					showSymbol: true,
					symbol: "circle",
					symbolSize: 6
				};
			}
			return v;
		});

		const hasAnyData = records.length > 0;

		const hasPreClose =
			payload.txPreClose !== null &&
			payload.txPreClose !== undefined &&
			!isNaN(Number(payload.txPreClose));
		const preCloseVal = hasPreClose ? Number(payload.txPreClose) : null;

		// 收集目前所有左 Y 軸有效數值（台指近月 + 前日收盤），自動計算合適顯示區間
		const leftValues = [];
		rawTxValues.forEach(function (v) {
			if (v !== null && v !== undefined && !isNaN(Number(v))) {
				leftValues.push(Number(v));
			}
		});
		if (preCloseVal !== null) {
			leftValues.push(preCloseVal);
		}

		// 左 Y 軸範圍：依目前所擁有的數據（含前日收盤線）自動調適合適的上下界
		const leftYAxisConfig = {
			type: "value",
			position: "left",
			axisLine: { show: false },
			axisTick: { show: false },
			axisLabel: {
				color: palette.axisLabelColor,
				fontSize: 11
			},
			splitLine: {
				show: true,
				lineStyle: { color: palette.gridLineColor, width: 1 }
			}
		};
		if (leftValues.length > 0) {
			const dataMin = Math.min.apply(null, leftValues);
			const dataMax = Math.max.apply(null, leftValues);
			const span = Math.max(dataMax - dataMin, 50);
			const pad = Math.ceil(span * 0.08);
			leftYAxisConfig.min = Math.floor((dataMin - pad) / 50) * 50;
			leftYAxisConfig.max = Math.ceil((dataMax + pad) / 50) * 50;
		} else {
			leftYAxisConfig.scale = true;
		}

		// 前日收盤價（TxPreClose）亮白色水平參考線，基準為左邊 Y 軸
		const txMarkLine = preCloseVal !== null
			? {
				symbol: ["none", "none"],
				silent: true,
				lineStyle: {
					color: palette.preCloseColor,
					width: 2,
					type: "solid"
				},
				label: {
					show: true,
					position: "insideEndTop",
					formatter: "前日收盤 " + formatNumber(preCloseVal, 0),
					color: palette.preCloseColor,
					fontWeight: "bold",
					fontSize: 11
				},
				data: [{ yAxis: preCloseVal }]
			}
			: undefined;

		return {
			backgroundColor: palette.backgroundColor,
			animationDuration: 300,
			title: {
				text: displayDate + " " + symbolName + " " + def.titleSuffix,
				left: "center",
				top: 8,
				textStyle: {
					color: palette.titleColor,
					fontSize: 16,
					fontWeight: "bold"
				}
			},
			graphic: !hasAnyData
				? [
					{
						type: "text",
						left: "center",
						top: "middle",
						style: {
							text: "目前尚無 " + symbolName + " 當日紀錄",
							fill: palette.axisLabelColor,
							fontSize: 14,
							opacity: 0.65
						}
					}
				]
				: [],
			tooltip: {
				trigger: "axis",
				axisPointer: { type: "cross" },
				backgroundColor: palette.tooltipBg,
				borderColor: palette.tooltipBorder,
				textStyle: { color: palette.tooltipText, fontSize: 12 },
				formatter: function (params) {
					if (!params || params.length === 0) {
						return "";
					}
					const timeLabel = params[0].axisValue || "--";
					const lines = ["<div style='font-weight:bold;margin-bottom:4px'>" + timeLabel + "</div>"];
					let hasValueInSlot = false;
					params.forEach(function (p) {
						const rawVal = p.data && typeof p.data === "object" ? p.data.value : p.value;
						if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
							hasValueInSlot = true;
							lines.push(p.marker + p.seriesName + "：" + formatNumber(rawVal, 0));
						}
					});
					if (!hasValueInSlot) {
						lines.push("<span style='opacity:0.75'>無資料（斷線或尚未開盤）</span>");
					}
					return lines.join("<br/>");
				}
			},
			legend: { show: false },
			grid: {
				left: 66,
				right: 66,
				top: 56,
				bottom: 36,
				containLabel: false
			},
			xAxis: [
				{
					type: "category",
					data: xTimes,
					boundaryGap: true,
					axisLine: { lineStyle: { color: palette.axisLineColor } },
					axisTick: { show: false },
					axisLabel: {
						color: palette.axisLabelColor,
						fontSize: 11,
						interval: function (index, value) {
							return value !== "" && index % 30 === 0;
						}
					},
					splitLine: { show: false }
				}
			],
			yAxis: [
				leftYAxisConfig,
				{
					type: "value",
					position: "right",
					axisLine: { show: true, lineStyle: { color: palette.axisLineColor } },
					axisTick: { show: true, inside: false },
					axisLabel: {
						color: palette.axisLabelColor,
						fontSize: 11
					},
					splitLine: { show: false }
				}
			],
			series: [
				{
					name: def.barName,
					type: "bar",
					yAxisIndex: 1,
					data: barSeriesData,
					barMaxWidth: 8,
					itemStyle: {
						color: function (params) {
							const v = params.value;
							if (v === null || v === undefined) {
								return "transparent";
							}
							return Number(v) >= 0 ? palette.barPosColor : palette.barNegColor;
						}
					},
					markPoint: {
						symbolSize: 38,
						data: [
							{
								type: "max",
								name: def.barName + "最高",
								symbol: "triangle",
								symbolSize: 12,
								itemStyle: { color: "#ff0000" },
								label: {
									show: true,
									position: "top",
									color: palette.barMaxLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							},
							{
								type: "min",
								name: def.barName + "最低",
								symbol: "diamond",
								symbolSize: 12,
								itemStyle: { color: "#00ff00" },
								label: {
									show: true,
									position: "bottom",
									color: palette.barMinLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							}
						]
					},
					z: 2
				},
				{
					name: symbolName + "近月",
					type: "line",
					yAxisIndex: 0,
					data: txSeriesData,
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: {
						color: palette.txLineColor,
						width: 2.2
					},
					itemStyle: {
						color: palette.txLineColor
					},
					markPoint: {
						data: [
							{
								type: "max",
								name: symbolName + "最高",
								symbol: "circle",
								symbolSize: 10,
								itemStyle: { color: "#ff0000" },
								label: {
									show: true,
									position: "top",
									color: palette.txMaxLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							},
							{
								type: "min",
								name: symbolName + "最低",
								symbol: "circle",
								symbolSize: 10,
								itemStyle: { color: "#66ff33" },
								label: {
									show: true,
									position: "bottom",
									color: palette.txMinLabelColor,
									fontWeight: "bold",
									fontSize: 11,
									formatter: "{c}"
								}
							}
						]
					},
					markLine: txMarkLine,
					z: 4
				}
			]
		};
	}

	/** 建立 01. 內外盤家數線-A 圖表設定（全市場 TSE.TW-InNo / OutNo） */
	function buildInOutAChartOption(payload) {
		const palette = getThemePalette(state.theme, false);
		const isDark = state.theme === "dark";
		const inColor = isDark ? "#00ff00" : "#059669";
		const outColor = isDark ? "#ff0000" : "#dc2626";
		const records = payload.records || [];
		const displayDate = (payload.date || "").replace(/-/g, "/");
		const aligned = alignRecordsToTimeline(records);
		const xTimes = aligned.map(function (slot) { return slot.time; });

		const rawIn = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseInNo"); });
		const rawOut = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseOutNo"); });
		const hasAnyData = rawIn.some(function (v) { return v !== null; }) ||
			rawOut.some(function (v) { return v !== null; });

		return {
			backgroundColor: palette.backgroundColor,
			animationDuration: 300,
			title: {
				text: displayDate + " 內外盤家數線-A",
				left: "center",
				top: 8,
				textStyle: { color: palette.titleColor, fontSize: 16, fontWeight: "bold" }
			},
			graphic: buildEmptyGraphic(hasAnyData, "目前尚無 09:00 後內外盤家數(全)紀錄", palette),
			tooltip: buildCommonAxisTooltip(palette, { "內盤家(全)": 0, "外盤家(全)": 0 }),
			legend: { show: false },
			grid: { left: 66, right: 28, top: 56, bottom: 36, containLabel: false },
			xAxis: buildCommonXAxis(xTimes, palette),
			yAxis: [
				{
					type: "value",
					position: "left",
					axisLine: { show: false },
					axisTick: { show: false },
					axisLabel: { color: palette.axisLabelColor, fontSize: 11 },
					splitLine: { show: true, lineStyle: { color: palette.gridLineColor, width: 1 } }
				}
			],
			series: [
				{
					name: "內盤家(全)",
					type: "line",
					data: decorateIsolatedPoints(rawIn),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: inColor, width: 2.2 },
					itemStyle: { color: inColor },
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "內盤家(全)",
						maxLabelColor: palette.barMinLabelColor,
						minLabelColor: palette.barMinLabelColor,
						maxMarkerColor: inColor,
						minMarkerColor: inColor
					}),
					z: 3
				},
				{
					name: "外盤家(全)",
					type: "line",
					data: decorateIsolatedPoints(rawOut),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: outColor, width: 2.2 },
					itemStyle: { color: outColor },
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "外盤家(全)",
						maxLabelColor: palette.barMaxLabelColor,
						minLabelColor: palette.barMaxLabelColor,
						maxMarkerColor: outColor,
						minMarkerColor: outColor
					}),
					z: 4
				}
			]
		};
	}

	/** 建立 02. 內外盤家數線-B 圖表設定（剔除權值 TSE.TW-NWInNo/NWOutNo + 525 參考線 + 黃色加權指數） */
	function buildInOutBChartOption(payload) {
		const palette = getThemePalette(state.theme, false);
		const isDark = state.theme === "dark";
		const inColor = isDark ? "#00ff00" : "#059669";
		const outColor = isDark ? "#ff0000" : "#dc2626";
		const refColor = isDark ? "#ffc000" : "#d97706";
		const records = payload.records || [];
		const displayDate = (payload.date || "").replace(/-/g, "/");
		const aligned = alignRecordsToTimeline(records);
		const xTimes = aligned.map(function (slot) { return slot.time; });

		const rawNwIn = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseNwInNo"); });
		const rawNwOut = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseNwOutNo"); });
		const rawTse = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseIndex"); });
		const hasAnyData = rawNwIn.some(function (v) { return v !== null; }) ||
			rawNwOut.some(function (v) { return v !== null; }) ||
			rawTse.some(function (v) { return v !== null; });

		return {
			backgroundColor: palette.backgroundColor,
			animationDuration: 300,
			title: {
				text: displayDate + " 內外盤家數線-B",
				left: "center",
				top: 8,
				textStyle: { color: palette.titleColor, fontSize: 16, fontWeight: "bold" }
			},
			graphic: buildEmptyGraphic(hasAnyData, "目前尚無 09:00 後內外盤家數與加權紀錄", palette),
			tooltip: buildCommonAxisTooltip(palette, { "內盤家": 0, "外盤家": 0, "加權指數": 2 }),
			legend: { show: false },
			grid: { left: 66, right: 66, top: 56, bottom: 36, containLabel: false },
			xAxis: buildCommonXAxis(xTimes, palette),
			yAxis: [
				{
					type: "value",
					position: "left",
					axisLine: { show: false },
					axisTick: { show: false },
					axisLabel: { color: palette.axisLabelColor, fontSize: 11 },
					splitLine: { show: true, lineStyle: { color: palette.gridLineColor, width: 1 } }
				},
				buildTseAxisConfig(rawTse, "right", palette, false)
			],
			series: [
				{
					name: "內盤家",
					type: "line",
					yAxisIndex: 0,
					data: decorateIsolatedPoints(rawNwIn),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: inColor, width: 2.2 },
					itemStyle: { color: inColor },
					markLine: {
						symbol: ["none", "none"],
						silent: true,
						lineStyle: { color: refColor, width: 1.5, type: "solid" },
						label: {
							show: true,
							position: "insideEndTop",
							formatter: "525",
							color: refColor,
							fontSize: 10,
							fontWeight: "bold"
						},
						data: [{ yAxis: 525 }]
					},
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "內盤家",
						maxLabelColor: palette.barMinLabelColor,
						minLabelColor: palette.barMinLabelColor,
						maxMarkerColor: inColor,
						minMarkerColor: inColor
					}),
					z: 2
				},
				{
					name: "外盤家",
					type: "line",
					yAxisIndex: 0,
					data: decorateIsolatedPoints(rawNwOut),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: outColor, width: 2.2 },
					itemStyle: { color: outColor },
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "外盤家",
						maxLabelColor: palette.barMaxLabelColor,
						minLabelColor: palette.barMaxLabelColor,
						maxMarkerColor: outColor,
						minMarkerColor: outColor
					}),
					z: 3
				},
				{
					name: "加權指數",
					type: "line",
					yAxisIndex: 1,
					data: decorateIsolatedPoints(rawTse),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: palette.txLineColor, width: 1.8 },
					itemStyle: { color: palette.txLineColor },
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "加權指數",
						maxLabelColor: palette.txMaxLabelColor,
						minLabelColor: palette.txMinLabelColor,
						maxMarkerColor: "#ff0000",
						minMarkerColor: "#66ff33",
						decimals: 2
					}),
					z: 4
				}
			]
		};
	}

	/** 建立 03. 台指價差圖表設定（台指價差柱狀圖 + 黃色加權指數折線） */
	function buildTxSpreadChartOption(payload) {
		const palette = getThemePalette(state.theme, false);
		const records = payload.records || [];
		const displayDate = (payload.date || "").replace(/-/g, "/");
		const aligned = alignRecordsToTimeline(records);
		const xTimes = aligned.map(function (slot) { return slot.time; });

		const rawTse = aligned.map(function (slot) { return getAfterOpenNumericValue(slot, "tseIndex"); });
		const rawSpread = aligned.map(function (slot) {
			const stored = getAfterOpenNumericValue(slot, "txSpread");
			if (stored !== null) {
				return stored;
			}
			const txVal = getAfterOpenNumericValue(slot, "txNearMonth");
			const tseVal = getAfterOpenNumericValue(slot, "tseIndex");
			if (txVal !== null && tseVal !== null) {
				return Number((txVal - tseVal).toFixed(2));
			}
			return null;
		});

		const hasAnyData = rawSpread.some(function (v) { return v !== null; }) ||
			rawTse.some(function (v) { return v !== null; });

		return {
			backgroundColor: palette.backgroundColor,
			animationDuration: 300,
			title: {
				text: displayDate + " 台指價差圖",
				left: "center",
				top: 8,
				textStyle: { color: palette.titleColor, fontSize: 16, fontWeight: "bold" }
			},
			graphic: buildEmptyGraphic(hasAnyData, "目前尚無 09:00 後台指價差與加權紀錄", palette),
			tooltip: buildCommonAxisTooltip(palette, { "台指價差": 2, "加權指數": 2 }),
			legend: { show: false },
			grid: { left: 66, right: 66, top: 56, bottom: 36, containLabel: false },
			xAxis: buildCommonXAxis(xTimes, palette),
			yAxis: [
				buildTseAxisConfig(rawTse, "left", palette, true),
				{
					type: "value",
					position: "right",
					axisLine: { show: true, lineStyle: { color: palette.axisLineColor } },
					axisTick: { show: true, inside: false },
					axisLabel: { color: palette.axisLabelColor, fontSize: 11 },
					splitLine: { show: false }
				}
			],
			series: [
				{
					name: "台指價差",
					type: "bar",
					yAxisIndex: 1,
					data: rawSpread,
					barMaxWidth: 8,
					itemStyle: {
						color: function (params) {
							const v = params.value;
							if (v === null || v === undefined) {
								return "transparent";
							}
							return Number(v) >= 0 ? palette.barPosColor : palette.barNegColor;
						}
					},
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "台指價差",
						maxSymbol: "triangle",
						minSymbol: "diamond",
						markerSize: 12,
						maxMarkerColor: "#ff0000",
						minMarkerColor: "#00ff00",
						maxLabelColor: palette.barMaxLabelColor,
						minLabelColor: palette.barMinLabelColor,
						decimals: 2
					}),
					z: 2
				},
				{
					name: "加權指數",
					type: "line",
					yAxisIndex: 0,
					data: decorateIsolatedPoints(rawTse),
					showSymbol: false,
					connectNulls: false,
					smooth: false,
					lineStyle: { color: palette.txLineColor, width: 2.2 },
					itemStyle: { color: palette.txLineColor },
					markPoint: buildMinMaxMarkPoint({
						namePrefix: "加權指數",
						maxLabelColor: palette.txMaxLabelColor,
						minLabelColor: palette.txMinLabelColor,
						maxMarkerColor: "#ff0000",
						minMarkerColor: "#66ff33",
						decimals: 2
					}),
					z: 4
				}
			]
		};
	}

	const EXTRA_CHART_BUILDERS = [
		{ domId: "chartInOutA", buildOption: buildInOutAChartOption },
		{ domId: "chartInOutB", buildOption: buildInOutBChartOption },
		{ domId: "chartTxSpread", buildOption: buildTxSpreadChartOption }
	];

	/** 重新渲染全部 6 張 ECharts 圖表 */
	function renderAllCharts(payload) {
		CHART_DEFS.forEach(function (def) {
			const chart = state.charts[def.domId];
			if (!chart) {
				return;
			}
			const option = buildChartOption(def, payload);
			chart.setOption(option, true);
		});

		EXTRA_CHART_BUILDERS.forEach(function (item) {
			const chart = state.charts[item.domId];
			if (!chart) {
				return;
			}
			chart.setOption(item.buildOption(payload), true);
		});
	}

	/** 組裝 Supabase REST API 標頭（相容新版 Publishable Key 與舊版 JWT anon key） */
	function buildSupabaseHeaders(anonKey) {
		const headers = {
			apikey: anonKey,
			Accept: "application/json"
		};
		if (anonKey.startsWith("eyJ")) {
			headers.Authorization = "Bearer " + anonKey;
		}
		return headers;
	}

	/** 取得目前本地時間字串（yyyy-MM-dd HH:mm:ss） */
	function formatNowTimeString() {
		const now = new Date();
		const yyyy = now.getFullYear();
		const mm = String(now.getMonth() + 1).padStart(2, "0");
		const dd = String(now.getDate()).padStart(2, "0");
		const hh = String(now.getHours()).padStart(2, "0");
		const mi = String(now.getMinutes()).padStart(2, "0");
		const ss = String(now.getSeconds()).padStart(2, "0");
		return yyyy + "-" + mm + "-" + dd + " " + hh + ":" + mi + ":" + ss;
	}

	/** 將 Supabase 回傳的 TIMESTAMP 字串正規化為 yyyy-MM-dd HH:mm:ss */
	function normalizeFullTime(rawTime) {
		if (!rawTime || typeof rawTime !== "string") {
			return null;
		}
		return rawTime.replace("T", " ").slice(0, 19);
	}

	/** 解析 Supabase REST API 錯誤訊息 */
	async function parseSupabaseError(resp, fallbackMsg) {
		try {
			const errJson = await resp.json();
			if (errJson && (errJson.message || errJson.hint || errJson.details)) {
				return errJson.message || errJson.hint || errJson.details;
			}
		} catch (ignoreErr) {
			// 回應非 JSON 格式時維持預設訊息
		}
		return fallbackMsg + "（HTTP " + resp.status + "）";
	}

	/** 將 Supabase snake_case 資料列轉換為前端圖表共用 camelCase 格式 */
	function mapSupabaseRowToRecord(row) {
		const fullTime = normalizeFullTime(row.record_time);
		const hhmm = row.time_hhmm || (fullTime ? fullTime.slice(11, 16) : "");
		return {
			id: row.id,
			dailySeq: row.daily_seq !== undefined ? row.daily_seq : null,
			time: hhmm,
			fullTime: fullTime,
			tseIndex: row.tse_index !== undefined ? row.tse_index : null,
			txNearMonth: row.tx_near_month !== undefined ? row.tx_near_month : null,
			volumeDiff: row.volume_diff !== undefined ? row.volume_diff : null,
			tickDiff: row.tick_diff !== undefined ? row.tick_diff : null,
			retailDiff: row.retail_diff !== undefined ? row.retail_diff : null,
			vixIndex: row.vix_index !== undefined ? row.vix_index : null,
			tseInNo: row.tse_in_no !== undefined ? row.tse_in_no : null,
			tseOutNo: row.tse_out_no !== undefined ? row.tse_out_no : null,
			tseNwInNo: row.tse_nw_in_no !== undefined ? row.tse_nw_in_no : null,
			tseNwOutNo: row.tse_nw_out_no !== undefined ? row.tse_nw_out_no : null,
			txSpread: row.tx_spread !== undefined ? row.tx_spread : null
		};
	}

	/** 呼叫 Supabase 唯讀 REST API 取得指定日期與商品之盤中資料 */
	async function fetchRecords(targetDate, targetSymbol) {
		const queryDate = targetDate || state.selectedDate || getTodayString();
		const querySymbol = targetSymbol || state.selectedSymbol || DEFAULT_SYMBOL;
		const cfg = window.SUPABASE_CONFIG || {};
		const baseUrl = (cfg.url || "").trim().replace(/\/+$/, "");
		const anonKey = (cfg.anonKey || "").trim();

		if (!baseUrl || !anonKey || anonKey.indexOf("請填入") !== -1) {
			els.statusBadge.textContent = "尚未設定金鑰";
			showError("請先於 js/supabase_config.js 填入有效的 Supabase URL 與 Publishable / anon 公開金鑰。");
			state.countdown = REFRESH_INTERVAL_SEC;
			els.countdownText.textContent = state.countdown + " 秒後更新";
			return;
		}

		const selectCols = [
			"id", "daily_seq", "record_time", "time_hhmm", "tse_index",
			"tx_near_month", "volume_diff", "tick_diff", "retail_diff",
			"vix_index", "tx_pre_close", "tse_in_no", "tse_out_no",
			"tse_nw_in_no", "tse_nw_out_no", "tx_spread"
		].join(",");

		const recordsUrl =
			baseUrl +
			"/rest/v1/market_records?select=" + selectCols +
			"&symbol=eq." + encodeURIComponent(querySymbol) +
			"&trade_date=eq." + encodeURIComponent(queryDate) +
			"&order=record_time.asc,id.asc&limit=2000";

		const datesUrl = baseUrl + "/rest/v1/rpc/get_available_trade_dates";
		const headers = buildSupabaseHeaders(anonKey);

		els.statusBadge.textContent = "更新中...";
		try {
			const responses = await Promise.all([
				fetch(recordsUrl, { headers: headers, cache: "no-store" }),
				fetch(datesUrl, { headers: headers, cache: "no-store" })
			]);
			const recordsResp = responses[0];
			const datesResp = responses[1];

			if (!recordsResp.ok) {
				throw new Error(await parseSupabaseError(recordsResp, "讀取盤中資料失敗"));
			}
			if (!datesResp.ok) {
				throw new Error(await parseSupabaseError(datesResp, "讀取交易日清單失敗"));
			}

			const rawRows = await recordsResp.json();
			const rawDates = await datesResp.json();

			let txPreClose = null;
			let latestTime = null;
			const records = (Array.isArray(rawRows) ? rawRows : []).map(function (row) {
				if (row.tx_pre_close !== null && row.tx_pre_close !== undefined) {
					txPreClose = row.tx_pre_close;
				}
				const mapped = mapSupabaseRowToRecord(row);
				if (mapped.fullTime) {
					latestTime = mapped.fullTime;
				}
				return mapped;
			});

			const availableDates = (Array.isArray(rawDates) ? rawDates : [])
				.map(function (item) {
					return typeof item === "string" ? item : item && item.trade_date;
				})
				.filter(function (d) { return Boolean(d); });

			const data = {
				success: true,
				symbol: querySymbol,
				symbolName: SYMBOL_LABELS[querySymbol] || querySymbol,
				date: queryDate,
				count: records.length,
				txPreClose: txPreClose,
				latestTime: latestTime,
				serverTime: formatNowTimeString(),
				availableDates: availableDates,
				records: records
			};

			showError("");
			state.lastPayload = data;
			if (data.symbol) {
				applySymbolSelection(data.symbol, false);
			}
			syncDateControls(data);
			updateKpiStrip(data);
			renderAllCharts(data);

			els.statusBadge.textContent = "最後同步：" + (data.serverTime || "--");
		} catch (err) {
			els.statusBadge.textContent = "同步失敗";
			showError("無法取得 Supabase 報價資料：" + err.message);
		} finally {
			state.countdown = REFRESH_INTERVAL_SEC;
			els.countdownText.textContent = state.countdown + " 秒後更新";
		}
	}

	// =========================================================================
	// 圖表自由拖曳、縮放與 localStorage 版面記憶管理
	// =========================================================================

	/** 透過 aria-live 公告版面變更（輔助科技友善） */
	function announceLayoutStatus(message) {
		if (!els.layoutLiveRegion) {
			return;
		}
		els.layoutLiveRegion.textContent = message;
		if (state.liveRegionTimerId !== null) {
			window.clearTimeout(state.liveRegionTimerId);
		}
		state.liveRegionTimerId = window.setTimeout(function () {
			if (els.layoutLiveRegion) {
				els.layoutLiveRegion.textContent = "";
			}
			state.liveRegionTimerId = null;
		}, 1200);
	}

	/** 取得畫布中全部圖表卡片元素 */
	function getChartCards() {
		if (!els.chartsGrid) {
			return [];
		}
		return Array.from(els.chartsGrid.querySelectorAll(".chart-card[data-chart-id]"));
	}

	/** 重繪所有已初始化的 ECharts 實例 */
	function resizeAllCharts() {
		Object.keys(state.charts).forEach(function (k) {
			if (state.charts[k]) {
				state.charts[k].resize();
			}
		});
	}

	/** 單張圖表重繪（以 rAF 節流避免高頻重繪卡頓） */
	function scheduleChartResize(chartId) {
		const chart = state.charts[chartId];
		if (!chart || chart._resizeRafId) {
			return;
		}
		chart._resizeRafId = window.requestAnimationFrame(function () {
			chart._resizeRafId = null;
			chart.resize();
		});
	}

	/** 夾制卡片座標，確保左上角不超出畫布左／上界且永遠可抓回 */
	function clampCardPosition(left, top, width) {
		const canvasWidth = els.chartsGrid ? els.chartsGrid.clientWidth : window.innerWidth;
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
		if (!els.chartsGrid || state.layoutMode !== "free") {
			return;
		}
		let maxBottom = 480;
		Object.keys(state.layoutItems).forEach(function (id) {
			const item = state.layoutItems[id];
			if (item) {
				const bottom = item.top + item.height;
				if (bottom > maxBottom) {
					maxBottom = bottom;
				}
			}
		});
		els.chartsGrid.style.minHeight = maxBottom + 24 + "px";
	}

	/** 將卡片視覺樣式與座標／尺寸同步至 DOM */
	function applyItemToCard(card, item) {
		card.style.left = item.left + "px";
		card.style.top = item.top + "px";
		card.style.width = item.width + "px";
		card.style.height = item.height + "px";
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

	/** 由預設 Grid 無縫切換至自由定位畫布（先擷取當下全部卡片精準座標） */
	function ensureFreeLayoutMode() {
		if (state.layoutMode === "free" || !els.chartsGrid) {
			return;
		}
		const gridRect = els.chartsGrid.getBoundingClientRect();
		const cards = getChartCards();
		const snapshot = {};

		cards.forEach(function (card, index) {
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
		els.chartsGrid.classList.add("is-free-layout");

		cards.forEach(function (card) {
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
		if (!els.chartsGrid) {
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

		const cards = getChartCards();
		const gridRect = els.chartsGrid.getBoundingClientRect();
		const fallbackSnapshots = {};
		cards.forEach(function (card, idx) {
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
		cards.forEach(function (card) {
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
				zIndex: zIndex
			};
		});

		state.layoutItems = appliedItems;
		state.layoutZCounter = maxZ;
		state.layoutMode = "free";
		els.chartsGrid.classList.add("is-free-layout");

		cards.forEach(function (card) {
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
		getChartCards().forEach(function (card) {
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

	/** 還原所有圖表至預設兩欄格線位置與原始大小，並清除 localStorage 設定 */
	function resetChartLayout() {
		try {
			localStorage.removeItem(LAYOUT_STORAGE_KEY);
		} catch (err) {
			console.warn("無法清除 localStorage 圖表版面設定：", err);
		}

		state.layoutMode = "default";
		state.layoutItems = {};
		state.layoutZCounter = 10;

		if (els.chartsGrid) {
			els.chartsGrid.classList.remove("is-free-layout");
			els.chartsGrid.style.minHeight = "";
		}

		getChartCards().forEach(function (card) {
			card.classList.remove("is-dragging", "is-resizing");
			card.style.left = "";
			card.style.top = "";
			card.style.width = "";
			card.style.height = "";
			card.style.zIndex = "";
			card.style.transform = "";
		});

		window.requestAnimationFrame(function () {
			resizeAllCharts();
		});
		announceLayoutStatus("所有圖表已還原至預設版面");
	}

	/** 為單張圖表卡片綁定拖曳、縮放與鍵盤微調事件 */
	function bindCardLayoutInteractions(card) {
		const chartId = card.getAttribute("data-chart-id");
		const chartTitle = card.getAttribute("data-chart-title") || chartId;
		const toolbar = card.querySelector(".chart-card-toolbar");
		const dragHandle = card.querySelector(".chart-drag-handle");
		const resizeHandles = card.querySelectorAll(".chart-resize-handle");

		if (!chartId || !toolbar || !dragHandle) {
			return;
		}

		toolbar.hidden = false;

		card.addEventListener("pointerdown", function () {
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
			const gridRect = els.chartsGrid.getBoundingClientRect();
			const cardRect = card.getBoundingClientRect();

			dragState = {
				pointerId: event.pointerId,
				captureTarget: captureTarget,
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
			card.style.transform = "translate3d(" + offsetX + "px, " + offsetY + "px, 0)";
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

		toolbar.addEventListener("pointerdown", function (event) {
			startDragFromElement(toolbar, event);
		});
		toolbar.addEventListener("pointermove", moveDrag);
		toolbar.addEventListener("lostpointercapture", finishDrag);
		toolbar.addEventListener("pointerup", function (event) {
			if (dragState && event.pointerId === dragState.pointerId) {
				if (toolbar.hasPointerCapture && toolbar.hasPointerCapture(event.pointerId)) {
					toolbar.releasePointerCapture(event.pointerId);
				} else {
					finishDrag();
				}
			}
		});

		dragHandle.addEventListener("keydown", function (event) {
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
			announceLayoutStatus(chartTitle + "圖表已" + dirLabel + "移動");
		});

		resizeHandles.forEach(function (handle) {
			const dir = handle.getAttribute("data-resize-dir") || "se";
			let resizeState = null;

			handle.addEventListener("pointerdown", function (event) {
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

			handle.addEventListener("pointermove", function (event) {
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
				card.style.width = item.width + "px";
				card.style.height = item.height + "px";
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
			handle.addEventListener("pointerup", function (event) {
				if (resizeState && event.pointerId === resizeState.pointerId) {
					if (handle.hasPointerCapture && handle.hasPointerCapture(event.pointerId)) {
						handle.releasePointerCapture(event.pointerId);
					} else {
						finishResize();
					}
				}
			});

			if (dir === "se") {
				handle.addEventListener("keydown", function (event) {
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
					announceLayoutStatus(chartTitle + "圖表尺寸已調整");
				});
			}
		});
	}

	/** 初始化所有圖表卡片的自由版面功能並自動套用 localStorage 紀錄 */
	function initChartLayoutManager() {
		getChartCards().forEach(bindCardLayoutInteractions);
		applySavedLayout();
	}

	/** 綁定頁面事件與 60 秒自動背景更新計時器 */
	function bindEvents() {
		if (els.symbolBtns) {
			els.symbolBtns.forEach(function (btn) {
				btn.addEventListener("click", function () {
					const sym = btn.getAttribute("data-symbol");
					if (!sym || sym === state.selectedSymbol) {
						return;
					}
					applySymbolSelection(sym, true);
					fetchRecords(state.selectedDate, state.selectedSymbol);
				});
			});
		}

		els.refreshBtn.addEventListener("click", function () {
			fetchRecords(state.selectedDate, state.selectedSymbol);
		});

		if (els.resetLayoutBtn) {
			els.resetLayoutBtn.addEventListener("click", function () {
				resetChartLayout();
			});
		}

		els.tradeDateSelect.addEventListener("change", function () {
			state.selectedDate = els.tradeDateSelect.value;
			fetchRecords(state.selectedDate, state.selectedSymbol);
		});

		els.tradeDateInput.addEventListener("change", function () {
			if (els.tradeDateInput.value) {
				state.selectedDate = els.tradeDateInput.value;
				fetchRecords(state.selectedDate, state.selectedSymbol);
			}
		});

		els.themeToggleBtn.addEventListener("click", function () {
			const nextTheme = state.theme === "dark" ? "light" : "dark";
			applyTheme(nextTheme, true);
		});

		window.addEventListener("resize", function () {
			reclampFreeLayoutCards();
			resizeAllCharts();
		});

		// 每 60 秒自動局部更新圖表，不重新載入整個頁面
		window.setInterval(function () {
			state.countdown -= 1;
			if (state.countdown <= 0) {
				fetchRecords(state.selectedDate, state.selectedSymbol);
			} else {
				els.countdownText.textContent = state.countdown + " 秒後更新";
			}
		}, 1000);
	}

	/** 應用程式啟動入口 */
	function bootstrap() {
		initElements();

		// 檢查本機 ECharts 資源是否成功載入
		if (typeof echarts === "undefined") {
			showError("ECharts 本機腳本 (js/echarts.min.js) 載入失敗，請確認檔案路徑後重新整理頁面。");
			els.statusBadge.textContent = "資源載入失敗";
			return;
		}

		// 套用儲存於 localStorage 的日／夜模式、商品選擇與圖表自由版面
		applyTheme(loadSavedTheme(), false);
		applySymbolSelection(loadSavedSymbol(), false);
		initChartLayoutManager();

		// 初始化全部 6 張圖表實例
		CHART_DEFS.forEach(function (def) {
			const container = document.getElementById(def.domId);
			if (container) {
				state.charts[def.domId] = echarts.init(container);
			}
		});
		EXTRA_CHART_BUILDERS.forEach(function (item) {
			const container = document.getElementById(item.domId);
			if (container) {
				state.charts[item.domId] = echarts.init(container);
			}
		});

		bindEvents();
		window.requestAnimationFrame(resizeAllCharts);
		state.selectedDate = getTodayString();
		fetchRecords(state.selectedDate, state.selectedSymbol);
	}

	document.addEventListener("DOMContentLoaded", bootstrap);
})();
