"use strict";
/* Station Trading Advisor — vanilla JS, no framework, no build step.
   All calls go browser -> login.eveonline.com / esi.evetech.net directly.
   Nothing is sent to any third party besides CCP. */

const ESI = "https://esi.evetech.net";
const SDE = "https://sde.evetech.net/tranquility/latest";
const SSO_TOKEN = "https://login.eveonline.com/v2/oauth/token";
/* Pinned ESI compatibility date. At this date ESI dropped the static
   /universe routes (systems, stations, types, factions...); that data
   now comes from the SDE API above. See sdeRecord(). */
const COMPAT = "2026-11-19";
const LS_KEY = "sta.session." + COMPAT + ".v1";

const FEE_RATES = {
	brokerBase: 0.03,
	brokerPerLevel: 0.003,
	salesTaxBase: 0.075,
	salesTaxPerLevel: 0.11,
	relistBaseDiscount: 0.5,
	relistPerLevel: 0.06,
	relistCap: 0.8,
	/* Share of the wallet kept back for repricing fees (the relist fee,
	   plus the escrow top-up to raise a buy price). New trades must not
	   use this share; a needed reprice still can. The share is capped
	   at each open order's full reprice cost, summed per order, so a
	   small wallet can still trade (see repriceReserve). */
	repriceReserveShare: 0.05,
	slotsTrade: 4,
	slotsRetail: 8,
	slotsWholesale: 16,
	slotsTycoon: 32,
	brokerFacStanding: 0.0003,
	brokerCorpStanding: 0.0002,
	brokerFloor: 0.01,
	brokerMinIsk: 100,
	upwellScc: 0.005,
	upwellDefaultOwner: 0.01,
	slotsBase: 5,
};
const fee = () => FEE_RATES;

/* Skill type IDs this tool needs, hardcoded (verified against ESI
   /universe/ids and the SDE records at types/{id}.json). */
const SKILL = {
	trade: 3443,
	retail: 3444,
	wholesale: 16596,
	tycoon: 18580,
	brokerRelations: 3446,
	advancedBrokerRelations: 16597,
	accounting: 16622,
	connections: 3359,
	// Reprocessing: ore/ice use the first two plus one ore-family skill;
	// modules, ships and ammo ("scrap") use Scrapmetal Processing only.
	// IDs verified against SDE types/{id}.json (group 1218).
	reprocessing: 3385,
	reprocessingEfficiency: 3389,
	scrapmetal: 12196,
	iceProcessing: 18025,
	mercoxit: 12189,
	simpleOre: 60377,
	coherentOre: 60378,
	variegatedOre: 60379,
	complexOre: 60380,
	ableOre: 60381,
	erraticOre: 90040,
	moonUbiquitous: 46152,
	moonCommon: 46153,
	moonUncommon: 46154,
	moonRare: 46155,
	moonExceptional: 46156,
};

const state = {
	accessToken: null,
	refreshToken: null,
	clientId: "",
	expiresAt: 0,
	charId: 0,
	charName: "",
	scopes: [],
	skills: {},
	factionByCorp: null,
	hubOwnerCorp: null,
	standings: { corp: {}, faction: {} },
	stationOwner: null,
	wallet: null,
	corpId: 0,
	corpName: "",
	corpWallets: null,
	corpAssets: null, // null = not loaded or not allowed; [] = loaded, corp holds nothing
	corpAssetsError: "", // set when the scope/role blocks the load, so the UI can say why
	openOrders: [],
	orderHistory: [],
	assets: [],
	transactions: [],
	hubId: 0,
	regionId: 0,
	hubIsUpwell: false,
	hubName: "",
	locationId: 0,
	solarSystemId: 0,
	docked: null,
	locationError: "",
	hubIsCharacterLocation: false,
	rows: [],
	names: new Map(),
	nameCats: new Map(),
	myTypes: new Set(),
	histCache: new Map(),
	byType: null,
	analyzePending: false,
	reproc: null, // typeId -> reprocessing info for held types (loadReprocessing)
	meltBonus: null, // skill key -> yield bonus per level, percent, from SDE (loadReprocessing); null = use fallback numbers
	adjPrices: null, // material typeId -> CCP adjusted price (ESI /markets/prices/), for the reprocessing tax; null = not loaded
	histMap: new Map(),
	// True while the history for the shown candidates is still loading.
	// While true the table shows no actions (see renderTable): a row
	// built from stored or partial history can change once the missing
	// history arrives (volume, quantities, slot/capital ranking).
	histPending: false,
	marketKey: "",
	analyzing: false,
	sortKey: "score",
	sortDir: -1,
};

/* ---------- tiny DOM helpers ---------- */
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
};
/* Built-in number formatting (Intl.NumberFormat). Create each formatter
   once and reuse it: making a new one on every call is slow. Numbers on
   screen use the browser's own language and format (no locale given),
   so a German user sees 1.234.568 and a US user sees 1,234,568.
   Percent formatters are cached per digit count, as fmtPct is called
   with 0, 1 and 2. */
const nfInt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
/* Prices on screen keep two decimal places in the browser's format.
   Use one formatter for the before and after price in an action, so
   both sides read the same (1.234,50 \u2192 1.234,60 for a German user). */
const nfPrice = new Intl.NumberFormat(undefined, {
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});
const plainFormatters = new Map();
function plainFormatter(d) {
	let f = plainFormatters.get(d);
	if (!f) {
		f = new Intl.NumberFormat("en-US", {
			minimumFractionDigits: d,
			maximumFractionDigits: d,
			useGrouping: false, // no comma: for copy/paste (1234.50)
		});
		plainFormatters.set(d, f);
	}
	return f;
}
const fmtPlain = (n, d = 0) => plainFormatter(d).format(n);
/* Material amounts: whole units when the batch rounds to them, else up to 2 decimals. */
const fmNum2 = (n) =>
	n == null || !isFinite(n)
		? "—"
		: Math.abs(n - Math.round(n)) < 0.005
			? nfInt.format(Math.round(n))
			: plainFormatter(2).format(n);
const pctFormatters = new Map();
function pctFormatter(d) {
	let f = pctFormatters.get(d);
	if (!f) {
		f = new Intl.NumberFormat(undefined, {
			style: "percent",
			minimumFractionDigits: d,
			maximumFractionDigits: d,
		});
		pctFormatters.set(d, f);
	}
	return f;
}
const fmtIsk = (n) =>
	n == null || !isFinite(n) ? "—" : nfInt.format(Math.round(n)) + " ISK";
const fmtPrice = (n) => (n == null || !isFinite(n) ? "—" : nfPrice.format(n));
const fmtNum = (n) =>
	n == null || !isFinite(n) ? "—" : nfInt.format(Math.round(n));
const fmtPct = (n, d = 1) =>
	n == null || !isFinite(n) ? "—" : pctFormatter(d).format(n);
let toastTimer = 0;
function toast(msg, ms = 4200) {
	const t = $("toast");
	t.textContent = msg;
	t.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		t.hidden = true;
	}, ms);
}
function setStatus(msg, kind) {
	const s = $("statusLine");
	s.textContent = msg;
	s.className = "muted small" + (kind ? " " + kind : "");
	const p = $("progressText");
	p.textContent = msg;
	p.className = "msg" + (kind === "err" ? " err" : kind === "ok" ? " ok" : "");
}
/* Progress bar state. Two modes share one bar:
   - determinate: progress(pct) from analyze() (region pages, history…)
   - busy: an animated bar while any fetch() is in flight (trackedFetch),
     or while withRetry waits between retries (retryHolds).
   Every network call goes through trackedFetch, so the bar is visible
   for the whole request — including the loadCharacterData burst and the
   token exchange, which run before analyze() starts and previously
   showed requests in DevTools with no bar at all. */
let netFlights = 0,
	progPct = null,
	retryHolds = 0,
	progSeq = 0;
function renderProgressBar(force = false) {
	const b = $("progressBar");
	if (!b) return;
	const busy = netFlights > 0 || retryHolds > 0;
	// While a determinate progress shows (progPct != null), progress()
	// owns the bar: netStart/netEnd must not touch the DOM per request.
	// Before, each history request rewrote hidden/value/max twice
	// (start + end), forcing a style pass per request and freezing
	// the page during the load. Counters still track; the determinate
	// bar updates on each progress batch instead.
	if (progPct != null && !force) return;
	b.hidden = progPct == null && !busy;
	// No value attribute while busy: the browser draws an indeterminate bar.
	// Keep the exact fraction (max 1, no rounding to whole percents): history
	// updates move the bar by ~0.16/300 each, so rounding to Math.round(pct*100)
	// left the value unchanged for ~19 updates in a row and the bar looked stuck.
	b.max = 1;
	if (progPct != null) b.value = progPct;
	else b.removeAttribute("value");
}
function progress(pct, label) {
	progSeq++; // invalidates any delayed clear scheduled by an earlier run
	progPct = pct == null ? null : Math.min(1, Math.max(0, pct));
	if (label) $("progressText").textContent = label;
	renderProgressBar(true);
}
function netStart(label) {
	netFlights++;
	// While analyze() drives a determinate bar, its label (page n/total…) wins.
	if (label && progPct == null) $("progressText").textContent = label;
	renderProgressBar();
}
function netEnd() {
	netFlights = Math.max(0, netFlights - 1);
	renderProgressBar();
}
/* fetch() with the progress bar held up for the whole request (the
   browser's CORS preflight, when one happens, is part of that wait). */
async function trackedFetch(url, opts, label) {
	netStart(label);
	try {
		return await fetch(url, opts);
	} finally {
		netEnd();
	}
}
function esiLabel(path) {
	// Hottest path first: history is called thousands of times per load.
	// Before, it fell through ~15 includes() checks on every call.
	if (path.includes("/history/")) return "Loading market history…";
	if (path.includes("/wallet/transactions"))
		return "Loading your wallet transactions…";
	if (path.includes("/orders/history")) return "Loading your order history…";
	if (path.includes("/orders/")) return "Loading your open orders…";
	if (path.includes("/wallet/")) return "Loading your wallet…";
	if (path.includes("/corporations/") && path.includes("/assets"))
		return "Loading corporation assets (including deliveries)…";
	if (path.includes("/assets/")) return "Loading your assets…"; // char assets: /characters/{id}/assets/
	if (path.includes("/skills/")) return "Loading your skills…";
	if (path.includes("/standings/")) return "Loading your standings…";
	if (path.includes("/location/")) return "Loading your current location…";
	if (path.includes("/characters/")) return "Loading your character…";
	if (path.includes("/wallets/")) return "Loading your corporation wallet…";
	if (path.includes("/corporations/")) return "Loading corporation details…";
	if (path.includes("/universe/names")) return "Resolving item names…";
	if (path.includes("/universe/structures/")) return "Loading your structure…";
	if (path.includes("/markets/") && path.includes("/orders/"))
		return "Loading region orders…";
	if (path.includes("/ui/openwindow/")) return "Opening the item in your game…";
	return "Loading data from EVE…";
}

/* ---------- fees ---------- */
function skillLvl(id) {
	const s = state.skills[id];
	return s ? s.trained_skill_level || 0 : 0;
}
function feesFor(isUpwell) {
	const F = fee();
	const acc = state.hasAuth ? skillLvl(SKILL.accounting) : 0;
	const br = state.hasAuth ? skillLvl(SKILL.brokerRelations) : 0;
	const abr = state.hasAuth ? skillLvl(SKILL.advancedBrokerRelations) : 0;
	const salesTax = F.salesTaxBase * (1 - F.salesTaxPerLevel * acc);
	let broker;
	if (isUpwell) {
		broker = F.upwellScc + F.upwellDefaultOwner;
	} else {
		let fac = 0,
			corp = 0;
		if (state.hasAuth && state.stationOwner) {
			fac = state.standings.faction[state.stationOwner.factionId] || 0;
			corp = state.standings.corp[state.stationOwner.corpId] || 0;
		}
		broker = Math.max(
			F.brokerFloor,
			F.brokerBase -
				F.brokerPerLevel * br -
				F.brokerFacStanding * fac -
				F.brokerCorpStanding * corp,
		);
	}
	const relistDiscount = Math.min(
		F.relistCap,
		F.relistBaseDiscount + F.relistPerLevel * abr,
	);
	return {
		broker,
		salesTax,
		relistDiscount,
		accLvl: acc,
		brLvl: br,
		abrLvl: abr,
		brokerMinIsk: F.brokerMinIsk,
	};
}
function orderSlots() {
	if (!state.hasAuth) return null;
	const F = fee();
	return (
		F.slotsBase +
		F.slotsTrade * skillLvl(SKILL.trade) +
		F.slotsRetail * skillLvl(SKILL.retail) +
		F.slotsWholesale * skillLvl(SKILL.wholesale) +
		F.slotsTycoon * skillLvl(SKILL.tycoon)
	);
}
function freeOrderSlots() {
	const total = orderSlots();
	return total == null ? null : Math.max(0, total - state.openOrders.length);
}
/* CCP price tick: the grid keeps at most 4 significant figures (e.g. at
   ~1,000,000 ISK the tick is 1,000 ISK, but just below it is 100 ISK,
   so 999,900 is one tick under 1,000,000). Minimum tick is 0.01 ISK. */
function tickOf(p) {
	if (!(p > 0)) return 0.01;
	const mag = Math.floor(Math.log10(p)); // 10^mag <= p < 10^(mag+1)
	return Math.max(0.01, Math.pow(10, mag - 3));
}
const round2 = (v) => Number(v.toFixed(2));
function isPowerOfTen(p) {
	const pow = Math.pow(10, Math.floor(Math.log10(p)));
	return Math.abs(p - pow) <= pow * 1e-9;
}
const overbid = (p) => round2(p + tickOf(p)); // one tick above p (p is on-grid from ESI)
function undercut(p) {
	let t = tickOf(p);
	if (isPowerOfTen(p)) t = tickOf(p * 0.999); // step below a power of ten uses the finer tick below it
	return Math.max(0.01, round2(p - t));
}

/* Static data (solar systems, NPC stations, item types, factions)
   moved off ESI at compatibility date 2026-11-19 to the SDE API
   (sde.evetech.net). Records are CORS-open and immutable per release,
   so a plain fetch plus a memory cache is enough. SDE responses never
   feed the ESI auto-refresh clocks. Table/record names come from the
   live SDE root document (sdeRecord asks the latest release). */
const sdeCache = new Map(); // "table/key" or "table.jsonl" -> parsed data
async function sdeRecord(table, key) {
	const ck = table + "/" + key;
	if (sdeCache.has(ck)) return sdeCache.get(ck);
	const r = await trackedFetch(
		`${SDE}/${table}/${key}.json`,
		{},
		"Loading static data…",
	);
	if (!r.ok) throw await esiError(r);
	const data = await r.json();
	sdeCache.set(ck, data);
	return data;
}
async function sdeTable(table) {
	const ck = table + ".jsonl";
	if (sdeCache.has(ck)) return sdeCache.get(ck);
	const r = await trackedFetch(
		`${SDE}/${table}.jsonl`,
		{},
		"Loading static data…",
	);
	if (!r.ok) throw await esiError(r);
	const text = await r.text();
	const rows = text
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter(Boolean);
	sdeCache.set(ck, rows);
	return rows;
}
async function solarSystemRegion(systemId) {
	if (!systemId) return 0;
	try {
		const s = await sdeRecord("mapSolarSystems", systemId);
		return s.regionID || 0;
	} catch {
		return 0;
	}
}
/* Station-owner corporation -> faction, from the live SDE factions
   table (each faction record names its corporation). This replaces
   the corporations/{id}/ lookup, whose faction field was renamed /
   removed by the newer compatibility dates. The table is small
   (a few dozen factions) and fetched once per session. */
async function factionIdForCorp(corpId) {
	if (!corpId) return null;
	if (state.factionByCorp && state.factionByCorp.has(corpId))
		return state.factionByCorp.get(corpId);
	try {
		const rows = await sdeTable("factions");
		state.factionByCorp = new Map();
		for (const f of rows)
			if (f.corporationID)
				state.factionByCorp.set(f.corporationID, f.factionID);
		return state.factionByCorp.get(corpId) || null;
	} catch {
		return null;
	}
}
/* Player structures are not static data: ESI still serves them, and
   the call needs your token. Returns name/owner/system from ESI. */
async function structureInfo(structureId) {
	const s = await esi("/universe/structures/" + structureId + "/", {
		auth: true,
	});
	return {
		name: s.name || "",
		ownerId: s.owner_id || null,
		systemId: s.solar_system_id || 0,
	};
}
/* ESI fetch layer. Deliberately NO custom User-Agent / Accept headers:
   browsers ignore a custom User-Agent in fetch anyway, and any non-simple
   header forces a CORS preflight (OPTIONS) before the actual request.
   Public GETs therefore send no headers at all; the only ESI header ever
   set is Authorization (authenticated calls), which inherently preflights
   once per distinct URL and is then cached by the browser (ESI returns
   Access-Control-Max-Age: 86400). The /universe/names/ POST uses
   text/plain (a CORS-safelisted content type) instead of
   application/json so it also avoids a preflight.
   Hand-setting If-None-Match would reintroduce a preflight on public
   calls (e.g. /corporations/{id}/): that header is not CORS-safelisted,
   unlike the conditional headers the browser adds itself when it
   revalidates its own HTTP cache. So public calls never set it: while
   the in-memory copy is fresh (ESI's Cache-Control max-age) they return
   it with no request at all, and once stale they send a plain GET and
   let the browser cache serve or revalidate the response. Only
   authenticated calls set If-None-Match, where Authorization has
   already made the request non-simple. */
/* Which clock a response feeds (see dueAtByGroup). Location joins no
   clock: ESI gives it a very short Expires, and where you are does not
   change often. The location request still runs inside the character
   load (loadCharacterData), so your hub is re-read whenever your data
   refreshes at its own Expires time — just not every few seconds. */
function kindOfPath(path) {
	if (path.includes("/location/")) return "other";
	if (path.includes("/markets/") && path.includes("/history/"))
		return "history";
	if (path.includes("/markets/") && path.includes("/orders/")) return "market";
	if (path.includes("/universe/structures/")) return "structure";
	if (path.startsWith("/corporations/")) return "corp";
	// Your open orders get their own clock: they used to share the
	// "char" clock and only redraw the table after the whole character
	// load (assets, corp assets, names) had finished, so a new order
	// showed up minutes after EVE had already sent it.
	if (
		path.startsWith("/characters/") &&
		path.includes("/orders/") &&
		!path.includes("/orders/history/")
	)
		return "orders";
	if (path.startsWith("/characters/")) return "char";
	return "other";
}
async function esi(path, { auth = false, paginateAll = false } = {}) {
	const url = (p) =>
		ESI + p + (p.includes("?") ? "&" : "?") + "compatibility_date=" + COMPAT;
	const headers = {}; // no UA/Accept: keeps public GETs CORS-simple (no OPTIONS preflight)
	if (auth) {
		if (!state.accessToken || Date.now() > state.expiresAt - 30000)
			await refreshAccess();
		if (state.accessToken)
			headers.Authorization = "Bearer " + state.accessToken;
	}
	const fullUrl = url(path);
	const kind = kindOfPath(path);
	const cached = esiCache.get(fullUrl);
	// Still inside ESI's own cache lifetime (the Expires/max-age stored
	// with the last response): answer from memory, no request at all.
	// This now covers authenticated calls too. Previously they always
	// revalidated with If-None-Match on every refresh tick, so e.g.
	// /orders/history/, /assets/ and /wallet/transactions/ (all cached by
	// ESI for an hour) showed up as a fresh request in the network tab on
	// every tick. Stale calls fall through as before: public ones as a
	// plain GET, authenticated ones with If-None-Match.
	if (cached && cached.data != null && cached.expiresAt > Date.now()) {
		noteExpiryAt(cached.expiresAt, kind);
		return cached.data;
	}
	if (auth && cached && cached.etag) headers["If-None-Match"] = cached.etag;
	// Transient 5xx (esp. 504 on the cached region-orders route) succeed on
	// a retry 2-8s later; retry here so one timeout cannot kill the analysis.
	const r = await withRetry(
		async () => {
			const rr = await trackedFetch(fullUrl, { headers }, esiLabel(path));
			noteRateHeaders(rr);
			noteExpires(rr, kind);
			if (rr.status === 304 || rr.ok || rr.status === 401) return rr;
			throw await esiError(rr);
		},
		{ tries: 4, label: "Loading your data" },
	);
	if (r.status === 304 && cached) {
		noteRateHeaders(r);
		noteExpires(r, kind);
		return cached.data;
	} // unchanged: keep what we have
	if (!r.ok && r.status !== 401) throw await esiError(r);
	if (r.status === 401 && auth) {
		// one retry after a forced refresh
		await refreshAccess(true);
		headers.Authorization = "Bearer " + state.accessToken;
		const r2 = await withRetry(
			async () => {
				const rr = await trackedFetch(fullUrl, { headers }, esiLabel(path));
				noteRateHeaders(rr);
				noteExpires(rr, kind);
				if (rr.status === 304 || rr.ok) return rr;
				throw await esiError(rr);
			},
			{ tries: 3, label: "Loading your data" },
		);
		if (r2.status === 304 && cached) return cached.data;
		if (!r2.ok) throw await esiError(r2);
		return parseBody(r2, paginateAll, path, headers, fullUrl);
	}
	return parseBody(r, paginateAll, path, headers, fullUrl);
}
async function parseBody(r, paginateAll, path, headers, fullUrl) {
	noteRateHeaders(r);
	noteExpires(r, fullUrl ? kindOfPath(path) : "other");
	const data = await r.json();
	if (!paginateAll) {
		if (fullUrl)
			esiCache.set(fullUrl, {
				etag: r.headers.get("ETag"),
				expiresAt: expiresOf(r),
				data,
			});
		return data;
	}
	const pages = parseInt(r.headers.get("X-Pages") || "1", 10);
	if (pages <= 1) {
		// One page is the whole list. Keep it in cache like any other
		// result: before, a one-page list was never cached, so every
		// refresh brought it down fresh from EVE instead of answering
		// from memory while EVE's own cache time still ran.
		if (fullUrl)
			esiCache.set(fullUrl, {
				etag: r.headers.get("ETag"),
				expiresAt: expiresOf(r),
				data,
			});
		return data;
	}
	const out = [...data];
	const pageNums = [];
	for (let p = 2; p <= pages; p++) pageNums.push(p);
	// Extra pages load together (capped), not one after the other. The
	// cap stays low when EVE says to slow down or tokens run low, so a
	// big asset list cannot burst into a rate limit.
	const conc = refreshConcurrency(4);
	let done = 1;
	const chunks = await mapOrdered(pageNums, conc, async (p) => {
		const sep = path.includes("?") ? "&" : "?";
		const pageData = await withRetry(
			async () => {
				const rr = await trackedFetch(
					ESI + path + sep + "page=" + p + "&compatibility_date=" + COMPAT,
					{ headers },
					esiLabel(path),
				);
				noteRateHeaders(rr);
				noteExpires(rr, kindOfPath(path));
				if (!rr.ok) throw await esiError(rr);
				return rr.json();
			},
			{ tries: 3, label: "Loading page " + p + " of your data" },
		);
		setStatus(`Loading page ${++done} of ${pages} of your data…`);
		return pageData;
	});
	for (const chunk of chunks) out.push(...chunk);
	// cache the full list under the page-1 URL so a later 304 returns every page, not just page 1
	if (fullUrl)
		esiCache.set(fullUrl, {
			etag: r.headers.get("ETag"),
			expiresAt: expiresOf(r),
			data: out,
		});
	return out;
}
/* Header-driven auto-refresh, one clock per kind of data (see
   dueAtByGroup below). Loads revalidate with ETag/If-None-Match, so
   unchanged data costs a 304 instead of a full download. A Retry-After
   header (420) pushes that kind's next load out instead of hammering
   ESI. This replaces the old manual "Reload my data" button. */
const esiCache = new Map(); // url -> { etag, expiresAt, data }
let autoRefreshTimer = 0,
	nextRefreshAt = 0,
	refreshInFlight = false,
	autoRefreshWanted = true;
const CHEAP_POLL_MS = 3600000; // fallback for resources that send no usable Expires
/* One clock per kind of data. ESI sends an Expires (or a Cache-Control
   max-age) on every response: the moment new data for that resource
   becomes available. We keep the earliest Expires seen per kind and
   wake up at the earliest one. When a kind is due, only that kind
   loads again (see refreshGroup). The load asks ESI for each of its
   URLs; esi() serves still-fresh URLs from its cache with no request
   and refetches only the stale ones, so every URL refreshes at its
   own Expires time, even inside a group load. A response with no
   usable Expires joins no clock. "other" joins none either: it is
   for one-shot calls (opening a window in game) that hold no data.
   Item names and SDE records are not clocked: a name for an ID and an
   SDE record for a release never change, so there is no later data
   to load. */
const GROUP_LABEL = {
	char: "your data",
	orders: "your orders",
	corp: "corp wallet and assets",
	structure: "hub structure",
	market: "market orders",
	history: "market history",
};
const dueAtByGroup = new Map(); // group -> earliest Expires (ms) among its resources
function expiresOf(r) {
	const cc = r.headers.get("Cache-Control") || "";
	const m = cc.match(/max-age=(\d+)/i);
	if (m) return Date.now() + parseInt(m[1], 10) * 1000;
	const exp = r.headers.get("Expires");
	if (exp) {
		const t = Date.parse(exp);
		if (!isNaN(t) && t > Date.now()) return t;
	}
	return 0;
}
function noteExpires(r, kind) {
	// Skip the work when this group already has an earlier clock: every
	// history response used to parse its Expires header and re-walk the
	// groups for the pill text. The earliest expiry wins, so a later
	// one changes nothing.
	if (kind && kind !== "other") {
		const cur = dueAtByGroup.get(kind);
		if (cur != null) {
			const t = expiresOf(r);
			if (t > 0 && t >= cur) return;
		}
	}
	noteExpiryAt(expiresOf(r), kind);
}
function noteExpiryAt(t, kind) {
	if (t > 0 && kind && kind !== "other") {
		const cur = dueAtByGroup.get(kind);
		if (cur == null || t < cur) {
			dueAtByGroup.set(kind, t);
			updateRefreshPill();
			scheduleAutoRefresh();
		}
		return;
	}
	updateRefreshPill();
}
function updateRefreshPill() {
	const pill = $("autoRefreshPill");
	if (!pill) return;
	if (!dueAtByGroup.size) {
		nextRefreshAt = 0;
		pill.textContent = "auto-refresh: —";
		return;
	}
	let min = Infinity,
		groups = [];
	for (const [g, t] of dueAtByGroup) {
		if (t < min) {
			min = t;
			groups = [g];
		} else if (t === min) groups.push(g);
	}
	nextRefreshAt = min;
	pill.textContent =
		"auto-refresh at " +
		new Date(min).toLocaleTimeString([], {
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		}) +
		" (" +
		groups.map((g) => GROUP_LABEL[g] || g).join(", ") +
		")";
}
function scheduleAutoRefresh() {
	clearTimeout(autoRefreshTimer);
	if (!autoRefreshWanted) return;
	const wait = nextRefreshAt
		? Math.max(0, nextRefreshAt - Date.now())
		: CHEAP_POLL_MS;
	autoRefreshTimer = setTimeout(autoRefreshTick, Math.min(wait, 2147483647));
}
/* Load one due kind of data. */
async function refreshGroup(group) {
	if (group === "orders") {
		if (!state.charId) return;
		// Only your open orders: the one list that changes when you
		// place, reprice or cancel an order in game. Fetching the
		// other character lists too made the table wait for assets
		// and corp data that have nothing to do with the order.
		const openOrders = await esi(`/characters/${state.charId}/orders/`, {
			auth: true,
			paginateAll: true,
		});
		state.openOrders = Array.isArray(openOrders) ? openOrders : [];
		for (const o of state.openOrders) state.myTypes.add(o.type_id);
		await resolveNames(state.openOrders.map((o) => o.type_id));
		updateSessionUI();
		if (state.byType) applyFilters();
		return;
	}
	if (group === "char") {
		await refreshAccess(); // renews only when the access token itself is due
		const { hubChanged } = (await loadCharacterData()) || {};
		await resolveNames(
			[
				...state.openOrders.map((o) => o.type_id),
				...state.assets.map((a) => a.type_id),
				...(state.corpAssets || []).map((a) => a.type_id),
			],
			(done, total) =>
				progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
		);
		updateSessionUI();
		if (hubChanged) {
			state.marketKey = "";
			await analyze();
		} // new hub: load its market now
		else if (state.byType) applyFilters();
		return;
	}
	if (group === "corp") {
		if (!state.corpId) return;
		// Wallet and assets show different data, so they load together
		// instead of one after the other.
		await Promise.all([
			loadCorporationWallets(state.corpId),
			loadCorporationAssets(state.corpId),
		]);
		// Resolve names for any new corp types/locations so the rebuilt rows
		// and the detail dialog never show a bare id for a delivery item.
		if (state.corpAssets && state.corpAssets.length)
			await resolveNames(
				[
					...state.corpAssets.map((a) => a.type_id),
					...state.corpAssets.map((a) => a.location_id),
				],
				(done, total) =>
					progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
			);
		updateSessionUI();
		if (state.byType) applyFilters();
		return;
	}
	if (group === "structure") {
		if (!state.hubIsUpwell || !state.hubId) return;
		const st = await structureInfo(state.hubId);
		if (st.name) state.hubName = st.name;
		updateHubUI();
		return;
	}
	if (group === "market") {
		await analyze();
		return;
	}
	if (group === "history") {
		await refreshHistories();
		return;
	}
}
/* Market history on its own: refetch the candidates' history at its
   Expires time and rebuild the rows. analyze() is not used here (a
   304 on region orders would stop it before it touched history). */
async function refreshHistories() {
	if (!state.regionId || !state.byType || state.analyzing) return; // analyze() loads history itself
	const candIds = [
		...new Set([
			...prefilterCandidates(state.byType),
			...heldTypeIds(state.byType),
		]),
	];
	if (!candIds.length) return;
	noteHistPriority(candIds); // current candidates win a full-store prune
	// No actions until the missing history has loaded (see
	// histPending): rows from the store alone would change once the
	// live history arrives. The rest loads in the foreground
	// (awaited), so no second history load runs at the same time as
	// this one and fights it over the one progress bar.
	seedHistoryFromStore(state.regionId, candIds);
	await fetchMissingHistory(state.regionId, candIds);
}
async function autoRefreshTick() {
	if (!autoRefreshWanted) return;
	if (refreshInFlight) {
		scheduleAutoRefresh();
		return;
	}
	// Hidden tab: wait. The visibilitychange handler runs this at once
	// when the tab is seen again, if anything is due by then.
	if (document.hidden) {
		autoRefreshTimer = setTimeout(autoRefreshTick, 60000);
		return;
	}
	refreshInFlight = true;
	try {
		const now = Date.now();
		const due = [];
		for (const [g, t] of dueAtByGroup) if (now >= t) due.push(g);
		if (!due.length) return;
		// Clear first: each load re-registers its kind from the Expires it
		// gets back, or from the cache entry that is still fresh.
		for (const g of due) dueAtByGroup.delete(g);
		updateRefreshPill();
		// Pricing data first: a slow character or corporation load must
		// not sit in front of new order and market prices. The character
		// load rebuilds the table when it lands, so rows still end up
		// with the fresh wallet and assets.
		for (const g of [
			"orders",
			"market",
			"history",
			"char",
			"corp",
			"structure",
		].filter((x) => due.includes(x))) {
			try {
				await refreshGroup(g);
			} catch (e) {
				const waitSec = e && e.retryAfter ? e.retryAfter : 60;
				dueAtByGroup.set(g, Date.now() + Math.max(waitSec * 1000, 60000));
				toast(
					"Auto-refresh failed for " +
						(GROUP_LABEL[g] || g) +
						" (" +
						(e.message || e.status || "error") +
						"); will retry at the next header time.",
					8000,
				);
			}
			updateRefreshPill();
		}
	} finally {
		refreshInFlight = false;
		updateRefreshPill();
		scheduleAutoRefresh();
	}
}
const TRANSIENT_5XX = new Set([500, 502, 503, 504]);
async function esiError(r) {
	noteRateHeaders(r);
	noteExpires(r);
	let detail = "";
	try {
		detail = (await r.text()).slice(0, 300);
	} catch {
		/* ignore */
	}
	const label = r.status === 504 ? "ESI timed out (504)" : "ESI " + r.status;
	const e = new Error(
		label + (r.status === 403 ? " (missing scope?) " : " ") + detail,
	);
	e.status = r.status;
	e.retryAfter = parseInt(r.headers.get("Retry-After") || "0", 10) || 0;
	e.transient = TRANSIENT_5XX.has(r.status) || r.status === 429;
	return e;
}
/* Retry a transient ESI failure (504/502/503/500, 429) with backoff.
   fn is async () => value and may throw an esiError. Returns fn's result,
   or rethrows the last error after maxTries. Honors Retry-After. */
async function withRetry(
	fn,
	{ tries = 4, label = "ESI request", onRetry = null } = {},
) {
	let last = null;
	for (let k = 1; k <= tries; k++) {
		try {
			return await fn();
		} catch (e) {
			last = e;
			const transient =
				e && (e.transient || TRANSIENT_5XX.has(e.status) || e.status === 429);
			if (!transient || k === tries) throw e;
			const waitSec =
				e.retryAfter && e.retryAfter > 0
					? e.retryAfter
					: Math.min(30, 2 * Math.pow(2, k - 1)); // 2,4,8...
			const waitMs = Math.max(500, waitSec * 1000);
			if (onRetry) onRetry(k, tries, e, waitMs);
			setStatus(
				label +
					" failed with " +
					(e.status || "error") +
					" — retrying in " +
					Math.round(waitMs / 1000) +
					"s (" +
					k +
					"/" +
					(tries - 1) +
					")…",
			);
			retryHolds++;
			renderProgressBar(true); // keep the bar up during the wait, when no request is in flight
			try {
				await sleep(waitMs);
			} finally {
				retryHolds--;
				renderProgressBar(true);
			}
		}
	}
	throw last;
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
let esiErrorRemain = 100,
	esiErrorResetAt = 0,
	esiLimitedUntil = 0;
/* New per-group token bucket (developers.eveonline.com/docs/services/esi/rate-limiting):
   X-Ratelimit-Remaining tokens left in the group bucket, X-Ratelimit-Limit like
   "150/15m" (window), X-Ratelimit-Group names the bucket. Tokens trickle back
   over the window (2 per 2xx, 1 per 3xx), so a stored value expires with its
   window. Buckets are per group, so the effective remaining is the lowest
   bucket we have seen recently: conservative, but safe for every route.
   A small set of requests may run at the same time, first load or
   refresh, as long as the remaining tokens cover the burst plus a
   reserve; EVE's slow-down signals cut it back to one. See
   refreshConcurrency() below. */
const rateBuckets = new Map(); // group -> { remaining, at, windowMs }
const BURST_RESERVE_TOKENS = 10;
function rateWindowMs(r) {
	const m = (r.headers.get("X-Ratelimit-Limit") || "").match(
		/\/\s*(\d+)\s*([mh])/i,
	);
	if (!m) return 15 * 60 * 1000;
	return parseInt(m[1], 10) * (m[2].toLowerCase() === "h" ? 3600000 : 60000);
}
function noteRateHeaders(r) {
	try {
		const rem = r.headers.get("X-Esi-Error-Limit-Remain");
		if (rem != null) esiErrorRemain = parseInt(rem, 10);
		const reset = r.headers.get("X-Esi-Error-Limit-Reset");
		if (reset != null)
			esiErrorResetAt = Date.now() + parseInt(reset, 10) * 1000;
		const rlRemain = r.headers.get("X-Ratelimit-Remaining");
		if (rlRemain != null && !isNaN(parseInt(rlRemain, 10))) {
			const grp = r.headers.get("X-Ratelimit-Group") || "(default)";
			rateBuckets.set(grp, {
				remaining: parseInt(rlRemain, 10),
				at: Date.now(),
				windowMs: rateWindowMs(r),
			});
		}
		if (r.status === 420) {
			const wait = Math.max(
				parseInt(r.headers.get("Retry-After") || "0", 10) || 0,
				parseInt(reset || "0", 10) || 0,
				30,
			);
			esiLimitedUntil = Date.now() + wait * 1000;
		}
		if (r.status === 429) {
			const wait = Math.max(
				parseInt(r.headers.get("Retry-After") || "0", 10) || 0,
				30,
			);
			esiLimitedUntil = Math.max(esiLimitedUntil, Date.now() + wait * 1000);
		}
	} catch {
		/* headers unavailable */
	}
}
function rateRemainingNow() {
	const now = Date.now();
	let worst = null;
	for (const [grp, b] of rateBuckets) {
		if (now - b.at > b.windowMs) {
			rateBuckets.delete(grp);
			continue;
		} // tokens have trickled back
		if (worst == null || b.remaining < worst) worst = b.remaining;
	}
	return worst;
}
function lowOnTokens() {
	const rem = rateRemainingNow();
	return rem != null && rem <= BURST_RESERVE_TOKENS;
}
/* How many requests may run at the same time. Refreshes used to run
   one at a time, so each wait added up: one request after the other,
   page after page. Now a refresh uses a small set number, cut to 1
   only when EVE asks to slow down, when the error budget runs low,
   or when too few tokens remain for the burst. That check happened
   for the first load only before; now it happens every time, so a
   refresh still stays safe but does not wait in a queue. */
function refreshConcurrency(maxConc) {
	if (Date.now() < esiLimitedUntil) return 1;
	if (esiErrorRemain <= 20 && Date.now() < esiErrorResetAt) return 1;
	const rem = rateRemainingNow();
	if (rem != null && rem < BURST_RESERVE_TOKENS + maxConc * 2) return 1;
	return maxConc;
}
function burstConcurrency(maxConc) {
	return refreshConcurrency(maxConc);
}

/* ---------- SSO token exchange ---------- */
function jwtPayload(tok) {
	try {
		const p = tok.split(".")[1];
		return JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/")));
	} catch {
		return null;
	}
}
async function tokenPost(params, { clientId } = {}) {
	const body = new URLSearchParams(params);
	const headers = { "Content-Type": "application/x-www-form-urlencoded" };
	if (clientId || state.clientId)
		body.set("client_id", clientId || state.clientId);
	const r = await trackedFetch(
		SSO_TOKEN,
		{ method: "POST", headers, body },
		body.get("grant_type") === "refresh_token"
			? "Renewing your sign-in…"
			: "Signing in…",
	);
	const text = await r.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		/* HTML error page from SSO */
	}
	if (!r.ok) {
		const why =
			json?.error_description ||
			json?.error ||
			(r.status === 401
				? "SSO rejected the client credentials / token binding (401). See the help text above: an Explorer refresh token may only be redeemable by the Explorer itself."
				: "SSO error " + r.status);
		const err = new Error(why);
		err.status = r.status;
		throw err;
	}
	return json;
}
async function applyTokenResponse(json, clientId) {
	state.accessToken = json.access_token;
	if (json.refresh_token) state.refreshToken = json.refresh_token;
	state.clientId = clientId || state.clientId;
	state.expiresAt = Date.now() + ((json.expires_in || 1199) - 60) * 1000;
	const p = jwtPayload(state.accessToken);
	if (p) {
		state.charId = Number(p.sub?.split(":").pop()) || state.charId;
		state.scopes = p.scp || [];
		state.charName = p.name || state.charName;
	}
	persistSession(true);
	return p;
}
function persistSession() {
	const data = {
		refreshToken: state.refreshToken,
		clientId: state.clientId,
		accessToken: null,
		expiresAt: 0,
		charId: state.charId,
		charName: state.charName,
	};
	// Never persist an access token; only the refresh token, in this browser only.
	try {
		if (state.refreshToken) localStorage.setItem(LS_KEY, JSON.stringify(data));
		else localStorage.removeItem(LS_KEY);
	} catch {
		/* storage blocked */
	}
}
async function refreshAccess(force = false) {
	if (!state.refreshToken) {
		if (force) throw new Error("No token yet — paste one above.");
		return;
	}
	if (!force && state.accessToken && Date.now() < state.expiresAt - 30000)
		return;
	const json = await tokenPost(
		{ grant_type: "refresh_token", refresh_token: state.refreshToken },
		{ clientId: state.clientId },
	);
	await applyTokenResponse(json, state.clientId);
}
async function connectWithRefreshToken(refresh, clientId) {
	state.clientId = clientId || "";
	state.refreshToken = refresh.trim();
	const json = await tokenPost(
		{ grant_type: "refresh_token", refresh_token: state.refreshToken },
		{ clientId },
	);
	await applyTokenResponse(json, clientId);
}
function corpWalletTotal() {
	if (!Array.isArray(state.corpWallets)) return null;
	let t = 0;
	for (const w of state.corpWallets) t += w.balance || 0;
	return t;
}
function useCorpWallet() {
	return corpWalletTotal() != null;
} // automatic: count the corp wallet whenever ESI returns it
function tradingCapital(baseWallet) {
	let cap = (baseWallet ?? state.wallet ?? 0) || 0;
	if (useCorpWallet()) cap += corpWalletTotal() || 0;
	return cap;
}
async function loadCorporationWallets(corpId) {
	state.corpWallets = null;
	state.corpName = "";
	if (!corpId) return null;
	if (!state.scopes.includes("esi-wallet.read_corporation_wallets.v1"))
		return null;
	try {
		const corp = await esi(`/corporations/${corpId}/`);
		state.corpName = corp.name || "";
	} catch {
		/* optional */
	}
	try {
		const wallets = await esi(`/corporations/${corpId}/wallets/`, {
			auth: true,
		});
		state.corpWallets = Array.isArray(wallets) ? wallets : [];
		return state.corpWallets;
	} catch (e) {
		// 403 = no Accountant/Junior Accountant role (or scope); treat as unavailable, not a hard failure
		if (e.status !== 403)
			toast("Corporation wallet unavailable: " + (e.message || e.status), 7000);
		state.corpWallets = null;
		return null;
	}
}
/* Corporations/{id}/assets/:
   GET /corporations/{corporation_id}/assets/ (paginated, auth).
   Scope: esi-assets.read_corporation_assets.v1. Role: Director.
   Each asset has: item_id, type_id, quantity, location_id,
   location_flag, location_type, is_singleton[, is_blueprint_copy].
   location_flag = "CorpDeliveries" means the item is in Corporation
   deliveries at that location_id. CorpSAG1..7 are the corp hangar
   divisions; Hangar/HangarAll is the corp hangar at a station.
   Delivery units count as sellable stock at the hub, like corp hangar
   units: the sell steps include them. The trader moves them to a
   hangar himself; the tool does not need a step for that.
   This function only loads and stores the list. It does not merge it
   into state.assets: held quantities read both lists (see below), so
   the detail dialog can tell your items apart from corp items.
   403 (no scope or not Director/CEO) is treated as unavailable, not a
   hard failure, exactly like the corp wallet above. */
async function loadCorporationAssets(corpId) {
	state.corpAssets = null;
	state.corpAssetsError = "";
	if (!corpId) return null;
	if (!state.scopes.includes("esi-assets.read_corporation_assets.v1")) {
		state.corpAssetsError =
			"missing scope esi-assets.read_corporation_assets.v1";
		return null;
	}
	try {
		const assets = await esi(`/corporations/${corpId}/assets/`, {
			auth: true,
			paginateAll: true,
		});
		state.corpAssets = Array.isArray(assets) ? assets : [];
		return state.corpAssets;
	} catch (e) {
		// 403 = no Director role (or scope); treat as unavailable, not a hard failure
		if (e.status !== 403)
			toast("Corporation assets unavailable: " + (e.message || e.status), 7000);
		state.corpAssetsError =
			e.status === 403
				? "forbidden (needs Director role and esi-assets.read_corporation_assets.v1)"
				: e.message || "failed to load";
		state.corpAssets = null;
		return null;
	}
}
/* The same counts for every type at this hub, built in one pass.
   buildRows asked heldQtyAtHub per candidate type: with thousands of
   assets and thousands of candidates that is assets x candidates
   comparisons per rebuild, and rebuilds ran between every history
   batch. Counts match heldQtyAtHub exactly. */
let heldIndexCache = null; // { hubId, assets, corpAssets, map }
function heldQtyIndexAtHub() {
	const assets = state.assets || [],
		corpAssets = state.corpAssets || [];
	if (
		heldIndexCache &&
		heldIndexCache.hubId === state.hubId &&
		heldIndexCache.assets === assets &&
		heldIndexCache.corpAssets === corpAssets
	)
		return heldIndexCache.map;
	const map = new Map();
	const add = (tid, mine, corpHangar, corpDeliveries) => {
		const cur = map.get(tid);
		if (cur) {
			cur.mine += mine;
			cur.corpHangar += corpHangar;
			cur.corpDeliveries += corpDeliveries;
		} else map.set(tid, { mine, corpHangar, corpDeliveries });
	};
	for (const a of assets)
		if (a.location_id === state.hubId) add(a.type_id, a.quantity || 0, 0, 0);
	for (const a of corpAssets) {
		if (a.location_id !== state.hubId) continue;
		if (a.location_flag === "CorpDeliveries")
			add(a.type_id, 0, 0, a.quantity || 0);
		else add(a.type_id, 0, a.quantity || 0, 0);
	}
	heldIndexCache = { hubId: state.hubId, assets, corpAssets, map };
	return map;
}
/* Reload your personal and corporation assets so held quantities
   reflect recent in-game buys (e.g. instant buys) without waiting
   for the slower character-data refresh. ESI answers from its cache
   when the data is still fresh, so this is cheap. */
async function refreshAssets() {
	if (!state.charId) return;
	try {
		const assets = await esi(`/characters/${state.charId}/assets/`, {
			auth: true,
			paginateAll: true,
		});
		state.assets = Array.isArray(assets) ? assets : state.assets;
	} catch {
		/* keep the last good assets */
	}
	if (state.corpId) {
		try {
			await loadCorporationAssets(state.corpId);
		} catch {
			/* keep the last good corp assets */
		}
	}
	for (const a of state.assets || []) state.myTypes.add(a.type_id);
	for (const a of state.corpAssets || []) state.myTypes.add(a.type_id);
	heldIndexCache = null;
}
/* Types with stock at this hub (your items, corp hangar, or corp
   deliveries): history is fetched for them too, so the sell guard can
   apply even when the item is no buy flip. */
function heldTypeIdsAtHub() {
	const ids = new Set();
	for (const a of state.assets || [])
		if (a.location_id === state.hubId) ids.add(a.type_id);
	for (const a of state.corpAssets || [])
		if (a.location_id === state.hubId) ids.add(a.type_id);
	return ids;
}

/* ---------- current character location (the hub) ---------- */
/* ESI /characters/{id}/location/ needs esi-location.read_location.v1 and
   returns { station_id?, structure_id?, solar_system_id }.
   A station id (< 100M) or a structure id (>= 100M) is the trading hub.
   In space there is no station/structure: fall back to the solar system
   id so market orders can still load, and tell the user to dock. */
async function resolveLocationHub(loc) {
	if (!loc) return null;
	if (loc.station_id) {
		const hubId = loc.station_id;
		let systemId = loc.solar_system_id || 0,
			owner = null;
		try {
			const st = await sdeRecord("npcStations", hubId);
			owner = st.ownerID || null;
			systemId = st.solarSystemID || systemId;
		} catch {
			/* names/region may still resolve below */
		}
		return {
			hubId,
			regionId: await solarSystemRegion(systemId),
			name: state.names.get(hubId) || "",
			isUpwell: false,
			docked: true,
			solarSystemId: systemId || 0,
			owner,
		};
	}
	if (loc.structure_id) {
		const hubId = loc.structure_id;
		let name = state.names.get(hubId) || "",
			systemId = loc.solar_system_id || 0,
			owner = null;
		try {
			const st = await structureInfo(hubId);
			name = st.name || name;
			owner = st.ownerId;
			systemId = st.systemId || systemId;
		} catch {
			/* name may come from /universe/names later */
		}
		return {
			hubId,
			regionId: await solarSystemRegion(systemId),
			name,
			isUpwell: true,
			docked: true,
			solarSystemId: systemId || 0,
			owner,
		};
	}
	// In space (no station_id / structure_id): use the solar system as a
	// placeholder hub so orders still load; docking fixes it.
	return {
		hubId: loc.solar_system_id || 0,
		regionId: 0,
		name: "",
		isUpwell: false,
		docked: false,
		solarSystemId: loc.solar_system_id || 0,
	};
}
async function regionOfSolarSystem(solarSystemId) {
	return solarSystemRegion(solarSystemId);
}
/* Set state.hubId/regionId from the character location. Returns true when
   the hub (or region) changed, so callers re-run the market analysis. */
async function applyCharacterLocation(loc) {
	if (!loc) {
		state.locationError =
			"no location data (authorize esi-location.read_location.v1)";
		updateHubUI();
		return false;
	}
	state.locationId =
		loc.station_id || loc.structure_id || loc.solar_system_id || 0;
	state.solarSystemId = loc.solar_system_id || 0;
	const hub = await resolveLocationHub(loc);
	if (!hub || !hub.hubId) {
		state.locationError = "could not read your current station";
		updateHubUI();
		return false;
	}
	const wasHub = state.hubId,
		wasRegion = state.regionId;
	state.hubId = hub.hubId;
	state.hubIsUpwell = !!hub.isUpwell;
	state.docked = hub.docked !== false;
	state.hubOwnerCorp = hub.owner || null;
	if (hub.name) state.hubName = hub.name;
	if (hub.regionId) state.regionId = hub.regionId;
	else if (!state.regionId || state.hubId !== wasHub) {
		// No region yet (structure or system fallback): derive it from the system.
		const reg = await regionOfSolarSystem(state.solarSystemId);
		if (reg) state.regionId = reg;
	}
	state.hubIsCharacterLocation = true;
	state.locationError = state.docked ? "" : "in space";
	updateHubUI();
	return wasHub !== state.hubId || wasRegion !== state.regionId;
}
function updateHubUI() {
	const elHub = $("hubNameText"),
		elLoc = $("locationText");
	if (elHub)
		elHub.textContent =
			state.hubName || (state.hubId ? String(state.hubId) : "—");
	if (elLoc) {
		elLoc.textContent =
			state.docked === false
				? "In space — dock to trade."
				: state.locationError
					? state.locationError
					: state.hubIsUpwell
						? "Structure"
						: "Station";
	}
	const pill = $("locationPill");
	if (pill)
		pill.textContent = state.hubId
			? "hub: " + (state.hubName || state.hubId)
			: "hub: —";
}

async function loadCharacterData() {
	if (!state.charId) {
		// the token itself carries the character ID (JWT sub)
		throw new Error(
			"This token did not carry a character ID. Paste a fresh token from the API Explorer.",
		);
	}
	const id = state.charId;
	const thunks = [
		() => esi(`/characters/${id}/`, {}),
		() => esi(`/characters/${id}/skills/`, { auth: true }),
		() => esi(`/characters/${id}/wallet/`, { auth: true }),
		// paginateAll: an open-order list over one page (1000 per page) would
		// under-count your open orders and over-state free slots, so a new
		// SELL/BUY order showed up even with 0 slots free. Assets already
		// paginate the same way. The .then applies the orders and redraws
		// the table at once (on a refresh, when a table already exists), so
		// your orders no longer wait for the slowest list in this load.
		() =>
			esi(`/characters/${id}/orders/`, { auth: true, paginateAll: true }).then(
				(openOrders) => {
					state.openOrders = openOrders;
					for (const o of openOrders) state.myTypes.add(o.type_id);
					if (state.hasAuth && state.byType && !state.analyzing) applyFilters();
					return openOrders;
				},
			),
		() => esi(`/characters/${id}/orders/history/`, { auth: true }),
		() => esi(`/characters/${id}/assets/`, { auth: true, paginateAll: true }),
		() => esi(`/characters/${id}/standings/`, { auth: true }),
		() => esi(`/characters/${id}/wallet/transactions/`, { auth: true }),
		() => esi(`/characters/${id}/location/`, { auth: true }),
	];
	// Your data loads together (capped by refreshConcurrency). Before,
	// a refresh fetched the nine lists one after the other.
	const [char, skillsRes, wallet, open, hist, assets, standings, txns, locRes] =
		await settleThunks(thunks, burstConcurrency(thunks.length, "char"));
	const failed = [];
	const grab = (r, name, fallback) => {
		if (r.status === "fulfilled") return r.value;
		failed.push(
			name + " (" + (r.reason?.status || r.reason?.message || "failed") + ")",
		);
		return fallback;
	};
	const charInfo = grab(char, "character", {});
	state.charName = charInfo.name || state.charName;
	state.corpId = charInfo.corporation_id || 0;
	// Wallet and assets show different data, so they load together
	// instead of one after the other.
	await Promise.all([
		loadCorporationWallets(state.corpId),
		loadCorporationAssets(state.corpId),
	]);
	const sk = grab(skillsRes, "skills", { skills: [] });
	state.skills = {};
	for (const s of sk.skills || []) state.skills[s.skill_id] = s;
	state.wallet = grab(wallet, "wallet", null);
	state.openOrders = grab(open, "open orders", []);
	state.orderHistory = grab(hist, "order history", []);
	state.assets = grab(assets, "assets", []);
	const st = grab(standings, "standings", []);
	state.standings = { corp: {}, faction: {} };
	// ESI gives from_type "npc_corp" or "faction" (and "agent") and the
	// owner id in from_id. corp holds your personal standing with NPC
	// corporations, which the reprocessing tax and broker fee use.
	for (const s of st || []) {
		if (s.from_type === "npc_corp")
			state.standings.corp[s.from_id] = s.standing;
		if (s.from_type === "faction")
			state.standings.faction[s.from_id] = s.standing;
	}
	state.transactions = grab(txns, "transactions", []);
	// --- current character location: the hub is where you are now ---
	const loc = grab(locRes, "current location", null);
	const hubChanged = await applyCharacterLocation(loc);
	// expand assets that sit inside other containers are returned too; keep location-hub items mainly
	state.myTypes = new Set();
	for (const a of state.assets) state.myTypes.add(a.type_id);
	for (const a of state.corpAssets || []) state.myTypes.add(a.type_id);
	for (const o of state.openOrders) state.myTypes.add(o.type_id);
	for (const t of state.transactions) state.myTypes.add(t.type_id);
	// Names for every place an item sits or is going, so rows never show a bare id.
	await resolveNames(
		[
			...state.assets.map((a) => a.location_id),
			...(state.corpAssets || []).map((a) => a.location_id),
		],
		(done, total) =>
			progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
	);

	// station owner for broker-fee standings term (NPC stations only):
	// owner corporation from the SDE station record, its faction from
	// the live SDE factions table.
	state.stationOwner = null;
	if (state.hubId && !state.hubIsUpwell) {
		try {
			const stn = await sdeRecord("npcStations", state.hubId);
			state.stationOwner = {
				corpId: stn.ownerID || state.hubOwnerCorp || null,
				factionId: null,
			};
			if (state.stationOwner.corpId)
				state.stationOwner.factionId = await factionIdForCorp(
					state.stationOwner.corpId,
				);
			if (stn.solarSystemID && !state.solarSystemId)
				state.solarSystemId = stn.solarSystemID;
		} catch {
			/* structure or unknown: no standings term */
		}
	}
	state.hasAuth = true;
	updateSessionUI();
	if (failed.length)
		toast(
			"Connected, but some data failed (usually a missing scope): " +
				failed.join(", ") +
				". Re-authorize with the scopes listed in the help.",
			9000,
		);
	return { failed, hubChanged };
}
/* Types you hold at this hub (your items, corp hangar, or corp
   deliveries) or have a sell order on here: their 30-day
   history is fetched too, so the SELL step in the action list can apply
   the not-below-average guard even when the item is no buy flip. */
function heldTypeIds(byType) {
	if (!state.hasAuth || !byType) return [];
	const ids = heldTypeIdsAtHub();
	for (const o of state.openOrders || [])
		if (!o.is_buy_order && o.location_id === state.hubId) ids.add(o.type_id);
	return [...ids].filter((t) => byType.has(t));
}
function updateSessionUI() {
	const has = !!state.accessToken;
	$("charBox").hidden = !has;
	for (const pid of ["scopesPill", "feePill", "slotPill", "tokenPill"]) {
		const pp = $(pid);
		if (pp) pp.hidden = !has;
	}
	if (!has) return;
	$("charPortrait").src =
		`https://images.evetech.net/characters/${state.charId}/portrait?size=64`;
	$("charName").textContent = state.charName || "Character " + state.charId;
	const f = feesFor(state.hubIsUpwell);
	$("charMeta").textContent =
		state.wallet != null
			? "Wallet " + fmtIsk(state.wallet)
			: "wallet scope missing";
	const ct = corpWalletTotal();
	if (ct != null)
		$("charMeta").textContent +=
			` · Corp (${state.corpName || state.corpId}) ${fmtIsk(ct)}${useCorpWallet() ? " (counted)" : ""}`;
	if (Array.isArray(state.corpAssets)) {
		const del = state.corpAssets.filter(
			(a) => a.location_flag === "CorpDeliveries",
		).length;
		$("charMeta").textContent +=
			` · Corp items ${fmtNum(state.corpAssets.length)}` +
			(del ? ` (${fmtNum(del)} in deliveries)` : "");
	} else if (state.corpAssetsError)
		$("charMeta").textContent +=
			" · Corp items not checked: " + state.corpAssetsError;
	$("scopesPill").textContent =
		"scopes: " +
		(state.scopes.length
			? state.scopes
					.map((s) => s.replace("esi-", "").replace(".v1", ""))
					.join(" ")
			: "(auth only)");
	$("feePill").textContent =
		`broker ${fmtPct(f.broker, 2)} · sales tax ${fmtPct(f.salesTax, 2)} · relist −${fmtPct(f.relistDiscount, 0)}` +
		(() => {
			const res = repriceReserve(f, tradingCapital());
			return res > 0 ? ` · ${fmtIsk(res)} kept for repricing` : "";
		})();
	$("feePill").className = "pill";
	const totalSlots = orderSlots();
	const openOrders = state.openOrders.length;
	const freeSlotsNow =
		totalSlots == null ? null : Math.max(0, totalSlots - openOrders);
	$("slotPill").textContent =
		"free slots: " +
		(freeSlotsNow ?? "—") +
		` (${openOrders} of ${totalSlots ?? "—"} used)`;
	$("slotPill").title =
		"Slots = 5 base + 4/level Trade (II? level " +
		skillLvl(SKILL.trade) +
		") + 8/level Retail (level " +
		skillLvl(SKILL.retail) +
		") + 16/level Wholesale (level " +
		skillLvl(SKILL.wholesale) +
		") + 32/level Tycoon (level " +
		skillLvl(SKILL.tycoon) +
		"). Open orders counted: " +
		state.openOrders.length +
		".";
	const mins = Math.max(0, (state.expiresAt - Date.now()) / 60000);
	$("tokenPill").textContent = state.refreshToken
		? `access token renews in ${Math.round(mins)} min`
		: `access token expires in ${Math.round(mins)} min`;
	$("tokenPill").className = "pill" + (mins < 3 ? " warn" : "");
	$("forgetBtn").hidden = false;
}
function forgetSession() {
	clearTimeout(autoRefreshTimer);
	clearTimeout(delayTimer);
	delayWakeAt = 0;
	dueAtByGroup.clear();
	nextRefreshAt = 0;
	esiCache.clear();
	rateBuckets.clear();
	const pill = $("autoRefreshPill");
	if (pill) pill.textContent = "auto-refresh: —";
	renderListInfo(0);
	state.accessToken = state.refreshToken = null;
	state.hasAuth = false;
	state.wallet = null;
	state.corpId = 0;
	state.corpName = "";
	state.corpWallets = null;
	state.corpAssets = null;
	state.corpAssetsError = "";
	state.openOrders = [];
	state.orderHistory = [];
	state.assets = [];
	state.transactions = [];
	state.skills = {};
	state.myTypes = new Set();
	state.nameCats.clear();
	state.factionByCorp = null;
	state.hubOwnerCorp = null;
	state.byType = null;
	state.histMap.clear();
	state.histPending = false;
	state.histCache.clear();
	// Market history stays: it is public game data, not character data.
	// A new token reuses the same saved history.
	state.marketKey = "";
	state.rows = [];
	state.hubId = 0;
	state.regionId = 0;
	state.hubName = "";
	state.locationId = 0;
	state.solarSystemId = 0;
	state.docked = null;
	state.locationError = "";
	state.hubIsCharacterLocation = false;
	updateHubUI();
	try {
		localStorage.removeItem(LS_KEY);
	} catch {
		/* */
	}
	$("refreshToken").value = "";
	updateSessionUI();
	$("charBox").hidden = true;
	toast(
		"Token forgotten in this browser. Revoke the app on CCP's site if you want it dead everywhere.",
	);
}

/* ---------- names / types ---------- */
/* Item names in the browser store (localStorage), so a page refresh
   does not ask EVE for the same names again. One entry per ID:
   {id: [name, category?]}. Names come from EVE and do not change in
   practice, so entries have no expiry. Only real names are saved,
   never the "Type {id}" fallback resolveNames uses after a failed
   request: a saved fallback would block a later real lookup. The
   store is capped. When it is full, the oldest entries drop first
   (Map order is insertion order), except IDs asked for in the
   current load, which are re-inserted newest here (see touchName).
   Nothing here carries a token, and forgetting the token does not
   clear it: names are public game data, not character data. If the
   browser blocks storage or the store is full, resolveNames falls
   back to the in-memory map only, as before. */
const NAMES_LS_KEY = "sta.names." + COMPAT + ".v1";
const NAMES_STORE_MAX = 4200000; // about 4 MB of text; the browser stops near 5 MB
let namesStoreLoaded = false;
function loadNamesStore() {
	if (namesStoreLoaded) return;
	namesStoreLoaded = true;
	try {
		const raw = localStorage.getItem(NAMES_LS_KEY);
		if (!raw) return;
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return;
		for (const [id, v] of Object.entries(parsed)) {
			const n = Number(id);
			if (!isFinite(n) || !Array.isArray(v) || typeof v[0] !== "string")
				continue;
			if (state.names.has(n)) continue;
			state.names.set(n, v[0]);
			if (v[1]) state.nameCats.set(n, v[1]);
		}
	} catch {
		/* blocked or bad data: start empty, in-memory only */
	}
}
function saveNamesStore() {
	try {
		const out = {};
		for (const [id, name] of state.names) {
			if (typeof name !== "string" || name.length === 0) continue;
			if (name === "Type " + id) continue; // fallback, not a real name
			const cat = state.nameCats.get(id);
			out[id] = cat ? [name, cat] : [name];
		}
		let text = JSON.stringify(out);
		// Over the cap: drop oldest entries (insertion order) until it fits.
		while (text.length > NAMES_STORE_MAX && state.names.size) {
			const oldest = state.names.keys().next().value;
			if (oldest === undefined) break;
			state.names.delete(oldest);
			state.nameCats.delete(oldest);
			delete out[oldest];
			text = JSON.stringify(out);
		}
		localStorage.setItem(NAMES_LS_KEY, text);
	} catch {
		/* storage blocked or full: keep the in-memory cache only */
	}
}
/* Mark a saved name as used now, so the cap drops truly unused names
   first. Re-inserting moves it to the newest end of the Map. */
function touchName(id) {
	if (!state.names.has(id)) return;
	const name = state.names.get(id),
		cat = state.nameCats.get(id);
	state.names.delete(id);
	state.names.set(id, name);
	if (cat) {
		state.nameCats.delete(id);
		state.nameCats.set(id, cat);
	}
}
async function resolveNames(ids, onProgress) {
	// /universe/names only takes 32-bit IDs; larger IDs (structures) are
	// named by their detail endpoints instead (see structureInfo).
	loadNamesStore();
	for (const i of new Set(ids)) touchName(i);
	const missing = [...new Set(ids)].filter(
		(i) => !state.names.has(i) && i <= 2147483647,
	);
	const total = missing.length;
	if (onProgress && total) onProgress(0, total);
	for (let k = 0; k < total; k += 1000) {
		const chunk = missing.slice(k, k + 1000);
		try {
			const data = await withRetry(
				async () => {
					const r = await trackedFetch(
						ESI + "/universe/names/?compatibility_date=" + COMPAT,
						{
							method: "POST",
							headers: { "Content-Type": "text/plain" },
							body: JSON.stringify(chunk),
						},
						"Resolving item names…",
					);
					noteRateHeaders(r);
					if (!r.ok) throw await esiError(r);
					return r.json();
				},
				{ tries: 3, label: "Resolving item names" },
			);
			for (const n of data) {
				state.names.set(n.id, n.name);
				if (n.category) state.nameCats.set(n.id, n.category);
			}
			saveNamesStore();
			if (onProgress) onProgress(Math.min(total, k + chunk.length), total);
		} catch {
			/* fall back to ids */
			if (onProgress) onProgress(Math.min(total, k + chunk.length), total);
		}
	}
	for (const i of missing)
		if (!state.names.has(i)) state.names.set(i, "Type " + i);
	return state.names;
}
/* ---------- market analysis ---------- */
async function fetchRegionOrders(regionId, onProgress, forceFresh = false) {
	const path = `/markets/${regionId}/orders/`;
	// header-aware pagination (esi() hides headers for single pages, so do it explicitly here)
	const headers = {}; // see esi(): no custom headers, so no preflight
	const p1Url = `${ESI}${path}?page=1&compatibility_date=${COMPAT}`;
	const p1Cache = esiCache.get(p1Url);
	if (!forceFresh && p1Cache && p1Cache.etag)
		headers["If-None-Match"] = p1Cache.etag; // forceFresh: new hub, a 304 would keep the old hub's rows
	// A 504 here is common (the route is huge and ESI-cache-bound) and is
	// transient: retry page 1 (4x) and each later page (3x) with backoff, and
	// keep concurrency low so we do not pile requests onto a slow cache.
	// If page 1 still fails we rethrow; analyze() then keeps the old rows on
	// screen and schedules a retry instead of showing a dead-end error.
	async function fetchPage(pageNum, first) {
		return withRetry(
			async () => {
				const u = `${ESI}${path}?page=${pageNum}&compatibility_date=${COMPAT}`;
				const rr = await trackedFetch(
					u,
					{ headers: first ? headers : {} },
					"Loading region orders (page " + pageNum + ")…",
				);
				noteRateHeaders(rr);
				noteExpires(rr, "market");
				if (first && rr.status === 304 && p1Cache) return { notModified: true };
				if (!rr.ok) throw await esiError(rr);
				return { r: rr, data: await rr.json() };
			},
			{
				tries: first ? 4 : 3,
				label: "Loading region orders (page " + pageNum + ")",
			},
		);
	}
	const firstRes = await fetchPage(1, true);
	if (firstRes.notModified) return null; // unchanged since last load: caller keeps the screen as-is
	const r1 = firstRes.r;
	esiCache.set(p1Url, {
		etag: r1.headers.get("ETag"),
		expiresAt: expiresOf(r1),
		data: null,
	});
	const total = parseInt(r1.headers.get("X-Pages") || "1", 10);
	const all = [...firstRes.data];
	// Extra pages load together, capped. A refresh no longer waits
	// for one page to finish before it asks for the next.
	const conc = burstConcurrency(4, "market");
	const pageNums = [];
	for (let p = 2; p <= total; p++) pageNums.push(p);
	let paged = 1;
	const chunks = await mapOrdered(pageNums, conc, async (q) => {
		const data = (await fetchPage(q, false)).data;
		if (onProgress) onProgress(++paged, total);
		return data;
	});
	for (const chunk of chunks) all.push(...chunk);
	return all;
}
function medianOf(arr) {
	if (!arr.length) return null;
	const s = [...arr].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/* History stats over real calendar windows, not entry counts: ESI returns
   only days with trades, so slicing the last 30 entries of a rare item can
   span a year and inflate volume/day (e.g. 1 trade in December counted as
   ~100/day when it is only 7 entries spread over 11 months). */
function histStats(h) {
	// One pass over the rows. Before, each row was filtered twice and
	// its date parsed twice (30-day window, then 90-day window), and
	// statsEntry asked for these numbers again for the same rows.
	const DAY = 86400000,
		now = Date.now(),
		cut30 = now - 30 * DAY,
		cut90 = now - 90 * DAY;
	let vol30 = 0,
		wsum30 = 0,
		days30 = 0;
	const vols30 = [];
	const last90Avgs = [],
		allAvgs = [];
	for (const d of h || []) {
		if (!d || !(d.average > 0)) continue;
		const when = Date.parse(d.date + "T00:00:00Z");
		if (!(when >= cut90)) continue; // older than 90 days: not in either window (NaN date lands here too)
		allAvgs.push(d.average);
		if (when >= cut90) last90Avgs.push(d.average);
		if (when >= cut30) {
			const v = d.volume || 0;
			vol30 += v;
			wsum30 += d.average * v;
			vols30.push(v);
			if (v > 0) days30++;
		}
	}
	const refMedian = medianOf(last90Avgs.length ? last90Avgs : allAvgs);
	// Steady volume: the median day-like volume over the last 30 days
	// (days with no trade count as zero). A burst item (one huge day,
	// then silence) has a high volDay but a low steadyVol, so the
	// expected daily sales use the steady number, not the burst.
	while (vols30.length < 30) vols30.push(0);
	return {
		volDay: vol30 / 30,
		steadyVol: medianOf(vols30),
		activeDays30: days30,
		avgDay: vol30 > 0 ? wsum30 / vol30 : refMedian,
		refMedian,
	};
}
/* A wide spread is information, not a reason to hide a row. Flag it in
   the table, but keep the row. Extreme = lowest sell is >3x the best buy
   AND far from prices that actually traded recently (median daily
   average, last 90 days). One odd sell order (Strange Matter Component
   Z-167: a single 1,000,000,000 ISK sell vs a 100,000 ISK buy and
   ~50,000 ISK trades) would present as a ~900M ISK/unit profit, so the
   row gets a "wide spread" badge instead of being cut. A junk sell
   stays junk even with no trade history to check it against, and even
   when a skimpy buy is what makes the spread wide (Vargur Yoiul Star
   SKIN: a 299M sell order over a tiny buy — nobody buys at 299M). */
/* A junk sell order is not a sell price. A sell price more than 3x the
   price that actually traded pay (the 90-day median daily average)
   is an odd order nobody will pay, whatever the spread to the buy
   side (Vargur Yoiul Star SKIN: one 299M sell order, no trades at
   that price). With no traded price to check, only the spread is
   checked. With a traded price, the sell order must sit near it.
   A junk buy is the mirror case: a buy far below the traded price
   is a junk order no seller will fill (see buyFarBelowAvg). */
function sellPriceIsJunk(bestSell, buyBid, refMedian) {
	if (!(bestSell > 0)) return false;
	if (refMedian > 0)
		return bestSell > 3 * refMedian;
	return buyBid > 0 && bestSell > 3 * buyBid;
}
/* Mirror case: a best buy far below the traded price is a junk buy
   order no seller will fill, so it is not a price you can sell
   instantly for. With no traded price to check, only the spread to
   the sell side is checked. */
function buyPriceIsJunk(bestBuy, sellAsk, refMedian) {
	if (!(bestBuy > 0)) return false;
	if (refMedian > 0)
		return bestBuy < refMedian / 3;
	return sellAsk > 0 && bestBuy < sellAsk / 3;
}
function isExtremeSpread(buyBid, sellAsk, refMedian) {
	if (!(buyBid > 0) || !(sellAsk > 0)) return false;
	if (sellAsk / buyBid <= 3) return false;
	if (!refMedian)
		return true; // no traded price to trust: a >3x spread is not usable
	if (sellAsk <= 3 * refMedian && buyBid >= refMedian / 3)
		return false;
	return true;
}
/* No margin, volume, ISK/day, spread or capital cut is made. Every item
   with an action you can do now is listed, cancels first (freeing a slot
   or escrow before new orders), then buy-to-melt, then melt or sell of
   stock you hold, which frees capital, then best ISK/day (the default
   sort) — except for your order slots: new placed orders use the slots
   free now, slots freed by cancelling losing/dead buy orders, and slots
   freed by cancelling an existing buy order that is expected to make less
   ISK/day than the new buy order (see applySlotBudget). A placed buy wins
   a slot over a new sell of held stock. An instant buy-to-melt fulfills
   an existing sell order, so it needs no slot. A held-stock melt needs no
   slot. Reprice and cancel steps need no new slot, so they are always
   shown. */
function renderListInfo(count, rows) {
	const t = $("autoFilterText");
	if (!t) return;
	if (!count) {
		t.textContent = "";
		return;
	}
	const free = freeOrderSlots();
	const replaced = rows
		? rows.reduce(
				(n, r) =>
					n + (r._replacementCancels ? r._replacementCancels.size : 0),
				0,
			)
		: 0;
	const slotText =
		free == null
			? ""
			: ` New placed buys win slots over new sells; ${free} free slot${free === 1 ? "" : "s"} now.` +
				(replaced > 0
					? ` The plan cancels ${replaced} existing buy order${replaced === 1 ? "" : "s"} expected to make less ISK/day to free ${replaced === 1 ? "a slot" : "slots"} for the new order${replaced === 1 ? "" : "s"} shown: cancel first, then place the new order${replaced === 1 ? "" : "s"} (cancelling returns the escrowed ISK, not stock).`
					: " When no slot is free, the plan may still suggest cancelling an existing buy order if the new order is expected to make more ISK/day.") +
				" Instant buy-to-melt needs no slot.";
	t.textContent = `All ${count} item(s) with an action you can do now within your order slots (instant buy-to-melt needs none) and your wallet. Order: cancels first (so new orders can use the freed slot and ISK), then buy-to-melt, then melt or sell of stock you hold, then best ISK/day. Placed buys use only the wallet left after buy-to-melt and held stock, and new placed trades keep back cash for repricing fees.${slotText}`;
}
function prefilterCandidates(byType) {
	const fees = feesFor(state.hubIsUpwell);
	const myHubTypes = new Set(
		state.openOrders
			.filter((o) => o.location_id === state.hubId)
			.map((o) => o.type_id),
	);
	const heldHubTypes = heldTypeIdsAtHub();
	const cand = [];
	for (const [tid, book] of byType) {
		const bestBuy = bestOf(book.buys, true),
			bestSell = bestOf(book.sells, false);
		if (bestBuy == null && bestSell == null) continue;
		const buyBid = bestBuy == null ? (bestSell ?? 0) : overbid(bestBuy);
		const sellAsk = bestSell == null ? buyBid : undercut(bestSell);
		const buyCost = buyBid * (1 + fees.broker);
		const profitUnit =
			bestSell == null
				? -Infinity
				: sellAsk * (1 - fees.salesTax - fees.broker) - buyCost;
		const mineOrHeld = myHubTypes.has(tid) || heldHubTypes.has(tid);
		const meltGain = meltBuyGainFor(byType, tid, fees);
		const meltHeldGain = mineOrHeld ? meltHeldGainFor(byType, tid, fees) : null;
		const meltOk =
			(meltGain != null && meltGain > 0) ||
			(meltHeldGain != null && meltHeldGain > 0);
		// Not a profit test: a row you hold or have an order on can still have
		// a sell, reprice or cancel action even when the fresh-buy flip does
		// not pay. Only a row with neither a paying flip nor your own
		// stock/order here can have no action at all, so only that one is
		// left out of the (expensive) history fetch. buildRows still decides
		// with buildActions() whether a row is shown.
		if (profitUnit <= 0 && !mineOrHeld && !meltOk) continue;
		cand.push({
			tid,
			profitUnit: meltOk
				? Math.max(profitUnit, meltGain || 0, meltHeldGain || 0)
				: profitUnit,
			prio: mineOrHeld ? 1 : 0,
		});
	}
	// History is fetched best-first, so if ESI rate limits stop the fetch
	// early, the strongest candidates are the ones already ranked.
	cand.sort((a, b) => b.prio - a.prio || b.profitUnit - a.profitUnit);
	return cand.map((c) => c.tid);
}
/* Market-history validity. Primary source is ESI's own Expires /
   max-age for that history URL (kept in esiCache by esi()); the old
   11:05 UTC guess stays only as a fallback when no usable expiry was
   stored (e.g. a 404 with no history). */
function esiCacheExpiryFor(path) {
	const sep = path.includes("?") ? "&" : "?";
	const c = esiCache.get(ESI + path + sep + "compatibility_date=" + COMPAT);
	return c && c.expiresAt > Date.now() ? c.expiresAt : 0;
}
function nextHistoryExpiry() {
	const d = new Date();
	d.setUTCHours(11, 5, 0, 0);
	if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1);
	return d.getTime();
}
/* Market history in the browser store, so a page refresh does not fetch
   and parse it all again. The store keeps only the four numbers the
   table needs (volDay, avgDay, refMedian, trend). It does not keep the
   full ESI rows, and it does not keep the 30-day chart points either:
   those points were about 90% of each entry (about 1,000 bytes each
   with the spark, about 75 bytes without), so only about 4,000 of
   12,000 candidates fit under the store cap and the rest were fetched
   again on every refresh. The chart now loads its one item on demand
   when the detail dialog opens (see showDetail).
   ESI rebuilds market history once a day
   at 11:05 UTC, so an entry is valid only until the next 11:05 UTC
   (the ESI Expires header, when present, sets that time). After
   that time the entry is stale: fetchHistory drops it and fetches
   fresh data, and expired entries are removed on the next save.
   Nothing here carries a token, and forgetting the token does not
   clear it: history is public market data for the game, not for a
   character. */
const HIST_LS_KEY = "sta.history." + COMPAT + ".v3"; // v3: entries carry steadyVol/activeDays30; v2 entries had neither and made bad-volume items pass
// One region per store: a refresh loses every other region's history.
// The key carries the region, so items in regions you visit stay cached.
const histKey = (regionId) => HIST_LS_KEY + "." + regionId;
const HIST_STORE_MAX = 4200000; // about 4 MB of text; the browser stops near 5 MB
let histStore = null; // { tid: { u: until, d: data } } for histRegionId; one region at a time
let histRegionId = 0;
let histStoreDirty = false;
function compactHistory(h) {
	if (!Array.isArray(h)) return [];
	const out = [];
	for (const x of h) {
		if (x && x.date && isFinite(x.average))
			out.push({ date: x.date, average: x.average, volume: x.volume || 0 });
	}
	return out;
}
/* One small entry per item: the computed numbers plus the last 30 days
   for the chart. Old saved format {d:[...]} is read by histFromStore. */
function statsEntry(h) {
	// One pass for the numbers. Before, this ran histStats (two passes,
	// each row's date parsed twice), trendOf and compactHistory over
	// the same rows, and buildRows then ran all three again. The trend
	// is computed inline so the last 14 rows stay in hand. No spark
	// (chart points) is stored: see the store comment above.
	const DAY = 86400000,
		now = Date.now(),
		cut30 = now - 30 * DAY,
		cut90 = now - 90 * DAY;
	const rows = Array.isArray(h) ? h : [];
	let vol30 = 0,
		wsum30 = 0,
		days30 = 0;
	const vols30 = [];
	const last90Avgs = [],
		allAvgs = [];
	for (const d of rows) {
		if (!d || !(d.average > 0)) continue;
		const when = Date.parse(d.date + "T00:00:00Z");
		if (!(when >= cut90)) continue;
		allAvgs.push(d.average);
		last90Avgs.push(d.average);
		if (when >= cut30) {
			const v = d.volume || 0;
			vol30 += v;
			wsum30 += d.average * v;
			vols30.push(v);
			if (v > 0) days30++;
		}
	}
	const refMedian = medianOf(last90Avgs.length ? last90Avgs : allAvgs);
	const last14 = rows.slice(-14);
	let trend = 0;
	if (rows.length >= 14) {
		const a = last14.slice(0, 7).reduce((s, d) => s + (d.average || 0), 0) / 7;
		const b = last14.slice(7).reduce((s, d) => s + (d.average || 0), 0) / 7;
		if (a) {
			const chg = (b - a) / a;
			trend = chg > 0.02 ? 1 : chg < -0.02 ? -1 : 0;
		}
	}
	while (vols30.length < 30) vols30.push(0);
	return {
		volDay: vol30 / 30,
		steadyVol: medianOf(vols30),
		activeDays30: days30,
		avgDay: vol30 > 0 ? wsum30 / vol30 : refMedian,
		refMedian,
		trend,
	};
}
function histFromStore(e) {
	if (!e) return null;
	if (Array.isArray(e.d)) {
		const hs = histStats(e.d);
		return {
			u: e.u,
			volDay: hs.volDay,
			steadyVol: hs.steadyVol,
			activeDays30: hs.activeDays30,
			avgDay: hs.avgDay,
			refMedian: hs.refMedian,
			trend: trendOf(e.d),
			spark: e.d.slice(-30).map((x) => [x.date, x.average, x.volume || 0]),
		};
	}
	// Stats entry as saved. Entries without steady numbers (saved
	// before steady volume existed) are rejected: buildRows would
	// otherwise fall back to mean volume and let bad-volume items
	// like Compressed Moissanite Z-Grade pass the buy test.
	if (isFinite(e.volDay) && isFinite(e.steadyVol) && isFinite(e.activeDays30)) return e;
	return null;
}
function loadHistStore(regionId) {
	if (histStore && histRegionId === regionId) return histStore;
	// Save the region you leave before you lose it from memory.
	if (histStore && histRegionId && histStoreDirty) saveHistStore();
	histStore = {};
	histRegionId = regionId;
	histStoreDirty = false;
	try {
		const raw = localStorage.getItem(histKey(regionId));
		if (raw) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object") histStore = parsed;
		}
	} catch {
		/* blocked or bad data: start empty */
	}
	return histStore;
}
/* Rank of each type in the current candidate list (lower is better:
   held and profitable items come first). A full store keeps these
   first. Every entry used to share the same daily expiry, so the old
   tie-break (earliest expiry) deleted items at random and about
   8,000 of 12,000 candidates had to be fetched again on each refresh.
   Set on every load (see noteHistPriority); empty on the first load
   from a saved store, where the saved rank in each entry is used. */
let histPriority = new Map(); // tid -> rank in the current candidate list
function noteHistPriority(typeIds) {
	histPriority = new Map((typeIds || []).map((tid, i) => [tid, i]));
}
function pruneHistStore(store, now) {
	let total = 0;
	const entries = [];
	const sizes = {}; // tid -> bytes, so the size loop runs once per save
	for (const tid of Object.keys(store)) {
		const e = store[tid];
		if (!e || !(e.u > now)) {
			delete store[tid];
			continue;
		}
		const size = histEntryBytes(e);
		total += size;
		sizes[tid] = size;
		const live = histPriority.get(Number(tid));
		const rank = live != null ? live : e.p;
		entries.push({
			tid,
			u: e.u,
			// Current candidates first, then the rank they had when
			// saved (or no rank: last), then soonest expiry.
			g: live != null ? 0 : 1,
			r: isFinite(rank) ? rank : Infinity,
		});
	}
	// Drop order, worst first: non-candidates before current ones,
	// worse rank before better, soonest expiry first among equals.
	entries.sort((a, b) => {
		if (a.g !== b.g) return b.g - a.g;
		if (a.r !== b.r) return a.r > b.r ? -1 : 1;
		return a.u - b.u;
	});
	for (const e of entries) {
		if (total <= HIST_STORE_MAX) break;
		delete store[e.tid];
		total -= sizes[e.tid] || 0;
	}
}
function histEntryBytes(e) {
	if (e && e.s) return e.s.length;
	return JSON.stringify(e).length;
}
function saveHistStore(regionId, prune = true) {
	const rid = regionId || histRegionId;
	if (!histStore || !rid) return;
	const store = rid === histRegionId ? histStore : loadHistStore(rid);
	try {
		// Prune walks the whole store and stringifies each entry once.
		// Mid-load batch saves (every 500 items) skip it: they write a
		// superset, and the final save of the load prunes once. Before,
		// every save pruned, and this function also re-stringified the
		// whole store after deleting each single entry while it was
		// over the size cap: a freeze at large candidate counts.
		if (prune) pruneHistStore(store, Date.now());
		const text = JSON.stringify(store);
		if (text.length <= HIST_STORE_MAX) {
			localStorage.setItem(histKey(rid), text);
			if (rid === histRegionId) histStoreDirty = false;
			return;
		}
		// Over the cap after prune (prune already sizes entries; this
		// is only the store overhead). Delete by tracked size without
		// re-stringifying: drop by the same rank order prune uses.
		const order = Object.keys(store).sort((x, y) => {
			const ex = store[x],
				ey = store[y];
			const lx = histPriority.get(Number(x)),
				ly = histPriority.get(Number(y));
			const rx = lx != null ? lx : isFinite(ex.p) ? ex.p : Infinity;
			const ry = ly != null ? ly : isFinite(ey.p) ? ey.p : Infinity;
			const gx = lx != null ? 0 : 1,
				gy = ly != null ? 0 : 1;
			if (gx !== gy) return gy - gx;
			if (rx !== ry) return rx > ry ? -1 : 1;
			return (ex.u || 0) - (ey.u || 0);
		});
		let estimate = text.length;
		for (const tid of order) {
			if (estimate <= HIST_STORE_MAX) break;
			estimate -= histEntryBytes(store[tid]) + tid.length + 3;
			delete store[tid];
		}
		localStorage.setItem(histKey(rid), JSON.stringify(store));
		if (rid === histRegionId) histStoreDirty = false;
	} catch {
		/* storage blocked or full: keep the in-memory cache only */
	}
}
function storeHistoryEntry(regionId, tid, until, data) {
	const store = loadHistStore(regionId);
	const st = statsEntry(data);
	const rank = histPriority.get(Number(tid));
	store[tid] = { u: until, ...st, ...(isFinite(rank) ? { p: rank } : {}) };
	histStoreDirty = true;
	// The stats entry itself: { volDay, avgDay, refMedian, trend }.
	// buildRows reads it directly instead of recomputing the numbers
	// from the full rows. Before, this returned compactHistory(data),
	// so every fresh item paid for the stats twice.
	return st;
}
function loadStoredHistory(regionId) {
	const out = new Map();
	const byTid = loadHistStore(regionId);
	const now = Date.now();
	for (const tid of Object.keys(byTid)) {
		const e = byTid[tid];
		// One histFromStore call. Before, the check called it, then the
		// caller called it again per item (old {d:[...]} entries were
		// re-summed twice on every load).
		if (e && e.u > now) {
			const st = histFromStore(e);
			if (st) out.set(Number(tid), st);
		}
	}
	return out;
}
let histLoadActive = null;
async function fetchHistory(regionId, typeIds, onProgress) {
	// One history load at a time, whatever the caller. Before, two
	// loads at once asked EVE for the same items twice and both wrote
	// to the one progress bar, so it flickered between them. A new
	// call waits for the active one, then re-checks the cache (the
	// first load fills it, so the wait usually costs no request).
	while (histLoadActive) await histLoadActive.catch(() => {});
	let release;
	histLoadActive = new Promise((res) => (release = res));
	try {
		return await fetchHistoryInner(regionId, typeIds, onProgress);
	} finally {
		histLoadActive = null;
		release();
	}
}
async function fetchHistoryInner(regionId, typeIds, onProgress) {
	if (!histPriority.size) noteHistPriority(typeIds); // direct calls: rank what is being fetched
	// 12 history requests at a time. Before, 4 at a time capped the
	// load at roughly 1,000 items a second while each request took a
	// quarter of a second. The rate-limit guards below still stop the
	// queue at once when EVE says to slow down or tokens run low, and
	// a 420/429 drops every worker to the slow path. More in flight
	// only asks EVE for the same IDs sooner; it does not add calls.
	const CONC = burstConcurrency(12, "market");
	const out = new Map(),
		todo = [],
		todoSeen = new Set();
	const now = Date.now();
	const stored = loadStoredHistory(regionId);
	for (const tid of typeIds) {
		const c = state.histCache.get(tid);
		const fromMap = state.histMap.get(tid);
		if (c && c.regionId === regionId && now < c.until) out.set(tid, c.data);
		else if (stored.has(tid)) {
			const st = stored.get(tid); // stats entry, with its expiry in .u
			state.histCache.set(tid, {
				regionId,
				until: st.u,
				data: st,
			});
			out.set(tid, st);
		} else if (
			fromMap &&
			(fromMap.length || isFinite(fromMap.volDay)) &&
			!(c && c.regionId === regionId)
		)
			out.set(tid, fromMap); // no expiry record: keep this session's data. An expired record falls through and refetches
		else if (!todoSeen.has(tid)) {
			todoSeen.add(tid);
			todo.push(tid);
		}
	}
	let done = 0,
		limited = false,
		lastProgressAt = 0,
		sinceSave = 0;
	const total = todo.length;
	if (total) onProgress && onProgress(0, total);
	const queue = todo; // every candidate, best first; the rate-limit guard below stops the fetch if ESI says slow down
	await mapLimit(queue, CONC, async (tid) => {
		if (limited) return;
		if (Date.now() < esiLimitedUntil || lowOnTokens()) {
			limited = true;
			return;
		}
		if (esiErrorRemain <= 20 && Date.now() < esiErrorResetAt) {
			limited = true;
			return;
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const hp = "/markets/" + regionId + "/history/?type_id=" + tid;
				const h = await esi(hp);
				const until = esiCacheExpiryFor(hp) || nextHistoryExpiry();
				const d = storeHistoryEntry(regionId, tid, until, h);
				state.histCache.set(tid, {
					regionId,
					until,
					data: d,
				});
				out.set(tid, d);
				break;
			} catch (e) {
				if (e.status === 420) {
					limited = true;
					break;
				}
				if (e.status === 404) {
					out.set(tid, []);
					const until = nextHistoryExpiry();
					storeHistoryEntry(regionId, tid, until, []);
					state.histCache.set(tid, {
						regionId,
						until,
						data: [],
					});
					break;
				}
				if (attempt === 0) await sleep(600);
				else {
					out.set(tid, []);
					break;
				}
			}
		}
		done++;
		// Progress text at most every 200 ms or 250 items: writing it
		// per item was a layout pass per item at high candidate counts.
		if (
			onProgress &&
			(done === total || done % 250 === 0 || Date.now() - lastProgressAt >= 200)
		) {
			lastProgressAt = Date.now();
			onProgress(Math.min(done, total), total);
		}
		// Save the browser store in batches of 500, not after every item:
		// one save re-reads and rewrites the whole ~4 MB store.
		if (++sinceSave >= 500) {
			sinceSave = 0;
			saveHistStore(regionId, false);
		}
	});
	if (limited)
		toast(
			"ESI rate limit near (X-Ratelimit-Remaining / error limit / HTTP 420) — stopped history fetches for this run. Wait for tokens to refill and re-run; cached history will be reused.",
			10000,
		);
	if (todo.length && (done || !limited)) saveHistStore(regionId);
	return out;
}
/* History from the browser store, synchronous: no wait. It sets
   histMap for every valid entry and returns how many items it filled
   and how many still need a fetch. Callers render the table from
   this first, then fetch the rest in the foreground. */
function seedHistoryFromStore(regionId, typeIds) {
	const stored = loadStoredHistory(regionId);
	let filled = 0;
	for (const tid of typeIds) {
		if (state.histMap.has(tid)) {
			filled++;
			continue;
		}
		const st = stored.get(tid); // stats entry, with its expiry in .u
		if (st) {
			state.histCache.set(tid, { regionId, until: st.u, data: st });
			state.histMap.set(tid, st);
			filled++;
		}
	}
	return { filled, missing: typeIds.length - filled };
}
/* Fetch the history still missing, write it into histMap, then rebuild
   the table. Callers await this in the foreground, so only one
   history load runs at a time and it alone owns the progress bar. */
async function fetchMissingHistory(regionId, typeIds) {
	const missing = typeIds.filter((tid) => !state.histMap.has(tid));
	if (!missing.length) {
		// History already complete: if a caller hid the actions for
		// this load (histPending), build them now from the full map.
		if (state.histPending) {
			state.histPending = false;
			if (state.byType) {
				state.rows = buildRows(state.byType, state.histMap);
				renderTable();
			}
		}
		return;
	}
	// No actions until this load ends (see histPending in state): the
	// caller may already have built rows from stored history, and the
	// rebuild below replaces them once every candidate has history.
	// Progress only: no table rebuild while history loads. Before, each
	// batch rebuilt every row and re-rendered the whole table, so with
	// ~1,000 arrivals a second the page spent its core on table work
	// instead of loading history. The one rebuild below runs once,
	// when the load ends.
	state.histPending = true;
	state.rows = [];
	renderTable();
	try {
		const hist = await fetchHistory(regionId, missing, (done, total) =>
			progress(
				0.72 + 0.16 * (total ? done / total : 1),
				`Market history: ${done}/${total}…`,
			),
		);
		if (!state.byType) return;
		for (const [tid, h] of hist) state.histMap.set(tid, h);
		state.histPending = false;
		state.rows = buildRows(state.byType, state.histMap);
		renderTable();
		progress(1, "Done.");
		const doneSeq = progSeq;
		setTimeout(() => {
			if (progSeq === doneSeq) progress(null);
		}, 1200);
	} finally {
		// Also on error or a missing byType: rows stay empty (above),
		// and the table must leave the loading state so it does not
		// claim history is loading when it is not.
		if (state.histPending) {
			state.histPending = false;
			renderTable();
		}
	}
}
async function analyze() {
	if (state.analyzing) {
		state.analyzePending = true;
		return;
	}
	state.analyzing = true;
	const reprocessQueued = state.analyzePending;
	state.analyzePending = false;
	try {
		readHubControls();
		// Refresh your held stock so quantities reflect recent buys
		// (e.g. an instant buy) before the rows are rebuilt.
		if (state.hasAuth) await refreshAssets();
		if (!state.hubId || !state.regionId) {
			progress(null);
			setStatus(
				state.hasAuth
					? "No trading hub yet: " +
							(state.locationError || "waiting for your current location") +
							". Dock at a station or structure, then it reloads itself."
					: "Connect with a token so the tool can use your current station or structure as the hub.",
				"err",
			);
			if (!state.hasAuth) {
				state.rows = [];
				renderTable();
			}
			return;
		}
		const key = state.hubId + ":" + state.regionId;
		const freshHub = state.marketKey !== key; // first load, or the hub (or region) changed since the last market load
		if (freshHub) {
			state.byType = null;
			state.histMap.clear();
			state.histPending = false;
			state.marketKey = key;
		}
		progress(0.02, "Resolving hub station…");
		await resolveNames([state.hubId], (done, total) =>
			progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
		);
		state.hubName = state.names.get(state.hubId) || "";
		// Hub kind comes from the character-location answer (station_id vs
		// structure_id), kept from when the hub was resolved. The ESI name
		// category is only a fallback — never an ID range.
		const hubCat = state.nameCats.get(state.hubId);
		if (hubCat === "station") state.hubIsUpwell = false;
		else if (hubCat === "structure") state.hubIsUpwell = true;
		if (!state.hubIsUpwell) {
			try {
				const st = await sdeRecord("npcStations", state.hubId);
				state.stationOwner = {
					corpId: st.ownerID || state.hubOwnerCorp || null,
					factionId: null,
				};
				if (state.stationOwner.corpId)
					state.stationOwner.factionId = await factionIdForCorp(
						state.stationOwner.corpId,
					);
			} catch {
				/* keep the location-derived owner, if any */
			}
		} else if (!state.hubName) {
			try {
				state.hubName =
					(await structureInfo(state.hubId)).name || state.hubName;
			} catch {
				/* name stays unknown */
			}
		}
		progress(
			0.05,
			`Loading region orders for ${state.hubName || state.hubId}… (this is the big one)`,
		);
		const orders = await fetchRegionOrders(
			state.regionId,
			(done, total) =>
				progress(
					0.05 + 0.55 * (done / total),
					`Region orders: page ${done}/${total}…`,
				),
			freshHub || reprocessQueued,
		);
		if (orders === null) {
			// ETag revalidation: 304, nothing changed
			progress(null);
			setStatus(
				`Data unchanged since last load (ESI 304). Next auto-refresh follows the Expires header.`,
				"ok",
			);
			scheduleAutoRefresh();
			return;
		}
		progress(0.62, "Filtering to your hub station…");
		const hubOrders = orders.filter((o) => o.location_id === state.hubId);
		const byType = new Map();
		for (const o of hubOrders) {
			if (!byType.has(o.type_id))
				byType.set(o.type_id, { buys: [], sells: [] });
			(o.is_buy_order
				? byType.get(o.type_id).buys
				: byType.get(o.type_id).sells
			).push(o);
		}
		// Items you already hold at this hub keep a row even when their
		// market orders are gone (e.g. after an instant buy), so the tool
		// can still offer reprocessing the stock you now own.
		if (state.hasAuth) {
			for (const tid of heldTypeIdsAtHub())
				if (!byType.has(tid)) byType.set(tid, { buys: [], sells: [] });
		}
		const typeIds = [...byType.keys()];
		progress(0.66, `Resolving ${typeIds.length} item names…`);
		await resolveNames(typeIds, (done, total) =>
			progress(
				0.66 + 0.06 * (total ? done / total : 1),
				`Item names: ${done}/${total}…`,
			),
		);
		if (state.hasAuth) {
			const add = [...state.myTypes].filter((t) => !byType.has(t));
			if (add.length)
				await resolveNames(add, (done, total) =>
					progress(0.72, `Item names: ${done}/${total}…`),
				); // same step, still loading names
		}
		await loadAdjustedPrices();
		await loadReprocessing(byType); // melt data each load; names above feed the compressed check
		const candIds = [
			...new Set([...prefilterCandidates(byType), ...heldTypeIds(byType)]),
		];
		progress(
			0.72,
			"Fetching 30-day market history for " +
				candIds.length +
				" candidate(s) (volume/day)…",
		);
		state.histPending = true;
		state.rows = [];
		renderTable();
		// No actions until the missing history has loaded (see
		// histPending): rows from the browser store alone would change
		// once the live history arrives. Fetch only the rest
		// (fetchHistory re-checks the store, so a hit costs no request).
		// The missing history then loads in the foreground (awaited),
		// so it cannot run beside a second load and fight over the bar.
		const seeded = seedHistoryFromStore(state.regionId, candIds);
		noteHistPriority(candIds); // current candidates win a full-store prune
		const hadCachedRows = seeded.filled > 0;
		if (hadCachedRows) {
			state.byType = byType;
			// Foreground (awaited): the bar stays on this one load
			// instead of jumping to Done and back for a background load.
			await fetchMissingHistory(state.regionId, candIds);
			progress(
				1,
				`Done: ${state.rows.length} actions at ${state.hubName || state.hubId}.`,
			);
			const doneSeq = progSeq;
			setTimeout(() => {
				if (progSeq === doneSeq) progress(null);
			}, 1200);
			scheduleAutoRefresh();
			return;
		}
		state.histPending = true;
		state.rows = [];
		renderTable();
		const hist = await fetchHistory(state.regionId, candIds, (done, total) =>
			progress(
				0.72 + 0.16 * (total ? done / total : 1),
				"Market history: " + done + "/" + total + "…",
			),
		);
		for (const [tid, h] of hist) state.histMap.set(tid, h);
		state.histPending = false;
		state.byType = byType;
		progress(0.9, "Building fee-accurate actions…");
		state.rows = buildRows(byType, state.histMap);
		progress(0.97, "Rendering…");
		renderTable();
		progress(
			1,
			`Done: ${state.rows.length} actions at ${state.hubName || state.hubId}.`,
		);
		const doneSeq = progSeq;
		setTimeout(() => {
			if (progSeq === doneSeq) progress(null);
		}, 1200);
		scheduleAutoRefresh(); // next reload at the earliest Expires header ESI sent
	} catch (e) {
		if (state.histPending) {
			// History never finished loading: keep no actions on screen
			// (the pending rows were cleared above). Leave the loading
			// state too, so the table does not claim history is loading.
			state.histPending = false;
			renderTable();
		}
		progress(null);
		const transient = e && (e.transient || TRANSIENT_5XX.has(e.status));
		if (transient && state.rows.length) {
			// Keep the last good table up; do not blank the screen for one timeout.
			setStatus(
				"ESI timed out — showing your last results. It will retry by itself.",
				"err",
			);
			toast(
				"ESI timed out (504). Your last results stay on screen; retrying shortly.",
				8000,
			);
			noteExpiryAt(Date.now() + 30000, "market");
			scheduleAutoRefresh();
		} else if (transient) {
			setStatus(
				"ESI timed out — no results yet. It will retry by itself in 30 seconds.",
				"err",
			);
			toast(
				"ESI timed out (504) before any results loaded. Retrying in 30 seconds.",
				8000,
			);
			noteExpiryAt(Date.now() + 30000, "market");
			scheduleAutoRefresh();
		} else {
			setStatus("Analysis failed: " + e.message, "err");
			toast("Analysis failed: " + e.message, 8000);
		}
	} finally {
		state.analyzing = false;
		if (state.analyzePending) analyze();
	}
}
/* Rebuild the table from already-loaded market data, with no
   re-download. History still missing is fetched next, in the
   foreground, and the table rebuilds when it arrives. */
let analyzeTimer = 0;
async function applyFilters() {
	if (!state.byType) {
		scheduleAnalyze();
		return;
	}
	// Refresh melt data with the same cycle as market data. analyze() does
	// this on a full load; this path covers token/location rebuilds.
	if (state.hasAuth) {
		await loadAdjustedPrices();
		await loadReprocessing(state.byType);
	}
	// Items you hold at this hub keep a row even when their market
	// orders are gone, so reprocessing your stock stays on offer.
	if (state.hasAuth && state.byType) {
		for (const tid of heldTypeIdsAtHub())
			if (!state.byType.has(tid))
				state.byType.set(tid, { buys: [], sells: [] });
	}
	const wanted = new Set([
		...prefilterCandidates(state.byType),
		...heldTypeIds(state.byType),
	]);
	noteHistPriority([...wanted]); // current candidates win a full-store prune
	if (state.analyzing) {
		// analyze() owns the table now and hides actions until its
		// history has loaded; do not rebuild rows over it.
		if (state.hasAuth) updateSessionUI();
		return;
	}
	if ([...wanted].some((tid) => !state.histMap.has(tid))) {
		// No actions until the missing history has loaded (see
		// histPending): fetchMissingHistory clears the table and
		// rebuilds it once, when the load ends.
		if (state.hasAuth) updateSessionUI();
		await fetchMissingHistory(state.regionId, [...wanted]);
		return;
	}
	state.rows = buildRows(state.byType, state.histMap);
	renderTable();
	if (state.hasAuth) updateSessionUI();
}
function scheduleAnalyze() {
	clearTimeout(analyzeTimer);
	analyzeTimer = setTimeout(() => {
		if (state.analyzing) scheduleAnalyze();
		else analyze();
	}, 350);
}
async function mapLimit(items, n, fn) {
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (i < items.length) {
				const cur = items[i++];
				try {
					await fn(cur);
				} catch {
					/* per-item */
				}
			}
		}),
	);
}
/* Like mapLimit but keeps input order in the output and lets errors throw. */
async function mapOrdered(items, n, fn) {
	const out = new Array(items.length);
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(Math.max(1, n), items.length) }, async () => {
			while (i < items.length) {
				const cur = i++;
				out[cur] = await fn(items[cur], cur);
			}
		}),
	);
	return out;
}
/* Promise.allSettled over thunks, sequential when conc is 1 (refresh path). */
async function settleThunks(thunks, conc) {
	if (conc > 1) return Promise.allSettled(thunks.map((t) => t()));
	const out = [];
	for (const t of thunks) {
		try {
			out.push({ status: "fulfilled", value: await t() });
		} catch (reason) {
			out.push({ status: "rejected", reason });
		}
	}
	return out;
}
function bestOf(list, buy) {
	if (!list.length) return null;
	return buy
		? Math.max(...list.map((o) => o.price))
		: Math.min(...list.map((o) => o.price));
}
/* Units ahead of you in the queue at your target price: competitor
   orders priced better than you, plus competitor volume at your exact
   price (orders at the same price fill first, in time order). Your own
   orders never count. Daily sales cannot exceed what this queue and
   the day's steady volume leave for you. */
function queueAheadOf(book, isBuy, myPrice, myIds) {
	let q = 0;
	for (const o of book) {
		if (myIds && myIds.has(o.order_id)) continue;
		if (isBuy ? o.price > myPrice : o.price < myPrice) q += o.volume_remain || 0;
		else if (o.price === myPrice) q += o.volume_remain || 0;
	}
	return q;
}
/* Steady-volume score 0..1: how even the last 30 days were. One huge
   day gives a low score; most days trading at a similar size gives a
   high one. Used to prefer decent, consistent volume when money and
   slots are handed out. */
function steadyScoreOf(volDay, steadyVol, activeDays30) {
	if (!(volDay > 0)) return 0;
	const even = Math.min(1, (steadyVol || 0) / volDay);
	const active = Math.min(1, (activeDays30 || 0) / 20);
	return 0.6 * even + 0.4 * active;
}
/* Bad volume for a fresh buy: the item does not trade most days, or
   the steady daily volume is under 1 unit. Ranking alone is not
   enough here: a rare moon ore such as Compressed Moissanite Z-Grade
   can still show a large one-off profit and take a slot and wallet
   money, then sit unsold for weeks. Fresh buys and buy-to-melt buys
   are blocked when volume is bad. Held stock and your own open
   orders are not blocked: you still need sell, melt, reprice and
   cancel steps for them. */
const MIN_ACTIVE_DAYS_FOR_BUY = 10; // traded on at least 10 of the last 30 days
// Minimum total gain (ISK) for a buy-to-melt action to be suggested.
// Buying and reprocessing for a tiny gain is not worth the effort and
// the capital, so such actions are dropped.
const MIN_MELT_GAIN_ISK = 50000;
const MIN_STEADY_VOL_FOR_BUY = 1; // at least 1 unit on a steady (median) day
function hasBadVolumeForBuy(r) {
	if (r.steadyVol == null || r.activeDays30 == null) return true; // unknown volume blocks a fresh buy
	return r.steadyVol < MIN_STEADY_VOL_FOR_BUY || r.activeDays30 < MIN_ACTIVE_DAYS_FOR_BUY;
}
/* True when you already have an open buy order for this item. Checked
   against the live order list, not only the row snapshot: a row built
   before your orders loaded (or shown again without a rebuild) has an
   empty myBuyOrders, and its fresh-buy step then asked you to buy an
   item you had already ordered (Compressed Flawed Kangite). Any open
   buy order for the item, at this hub or not, blocks a fresh placed
   buy; an instant buy-to-melt fills now at the lowest sell order, so it
   is not blocked, but reprice and cancel steps for your own orders stay. */
function hasOpenBuyOrder(r) {
	if (r.myBuyOrders && r.myBuyOrders.length) return true;
	if (!state.hasAuth || !state.openOrders) return false;
	return state.openOrders.some(
		(o) => o.is_buy_order && Number(o.type_id) === Number(r.typeId),
	);
}
/* Expected units sold (or bought, for a melt) per day for a row:
   capped by the steady daily volume, left after the queue ahead,
   and by the quantity you actually plan to trade. This replaces the
   old profit x whole-market-volume estimate, which assumed every
   sale in the market was yours. */
function expectedUnitsPerDay(r, planQty) {
	const steady = Math.max(0, r.steadyVol != null ? r.steadyVol : r.volDay || 0);
	if (!(steady > 0)) return 0;
	const ahead = r.queueAhead || 0;
	const qty =
		planQty != null
			? planQty
			: r.heldHubQty > 0
				? r.heldHubQty
				: r.buyQtyPlan || 0;
	const afterQueue = Math.max(0, steady - ahead);
	// If the queue ahead exceeds one steady day, you still get some
	// sales once it clears and on later days; take a quarter share of
	// a day so a long queue lowers, but does not erase, the estimate.
	const share = ahead > 0 ? Math.max(afterQueue, steady * 0.25) : steady;
	// An instant sell fills the buy orders at the best price now: only
	// the volume resting there can go at that price, so cap the units.
	const cap = r.instantSellCap != null ? r.instantSellCap : Infinity;
	return qty > 0 ? Math.min(share, qty, cap) : Math.min(share, cap);
}
function buildRows(byType, hist) {
	if (!state.hasAuth || state.docked !== true) return []; // no connected character docked here: no action you can perform
	const fees = feesFor(state.hubIsUpwell);
	const capPool = state.hasAuth ? tradingCapital() : 0;
	// Cash a fresh buy may plan with: the wallet minus the cash kept back
	// for repricing fees (see repriceReserve). The full wallet still caps
	// reprice steps inside applyCapitalBudget / buildActions.
	const tradeCapPool = Math.max(0, capPool - repriceReserve(fees, capPool));
	const myOpenTypes = new Set(state.openOrders.map((o) => o.type_id));
	// Types currently held (assets/corp assets), not merely traded in the
	// past: transaction history still feeds myTypes for names, but it must
	// not keep the "you hold" badge on an item you no longer own.
	const ownedTypes = new Set();
	if (state.hasAuth) {
		for (const a of state.assets || []) ownedTypes.add(a.type_id);
		for (const a of state.corpAssets || []) ownedTypes.add(a.type_id);
	}
	// Held quantities and your open orders grouped once, not rescanned
	// per candidate type (before: one full scan of your assets and one
	// of your orders per type, on every rebuild between history batches).
	const heldIndex = state.hasAuth ? heldQtyIndexAtHub() : null;
	const myOrdersByType = new Map();
	if (state.hasAuth) {
		for (const o of state.openOrders) {
			if (o.location_id !== state.hubId) continue;
			let g = myOrdersByType.get(o.type_id);
			if (!g) myOrdersByType.set(o.type_id, (g = { buys: [], sells: [] }));
			(o.is_buy_order ? g.buys : g.sells).push(o);
		}
	}
	const rows = [];
	const matNetCache = new Map(); // material price after fees, per type, this build
	for (const [tid, book] of byType) {
		const name = state.names.get(tid) || "Type " + tid;
		const bestBuy = bestOf(book.buys, true);
		const bestSell = bestOf(book.sells, false);
		const isHeldType =
			state.hasAuth && heldTypeIdsAtHub().has(tid);
		if (bestBuy == null && bestSell == null && !isHeldType) continue;
		const buyBid = bestBuy == null ? (bestSell ?? 0) : overbid(bestBuy); // beat the top buy by a tick; no buy order: fall back to lowest sell so a buy-to-melt row can still form
		const sellAskRaw = bestSell == null ? null : undercut(bestSell); // beat the lowest sell by a tick; no sell order: null (no known sell price)
		// Round-trip economics for 1 unit: buy at buyBid (pay broker on buy order), sell at sellAsk (sales tax + broker on sell order? broker is paid on order creation)
		const buyCost = buyBid * (1 + fees.broker);
		const h = hist.get(tid);
		// h is either raw ESI rows (fresh fetch) or a stored stats entry.
		// Stored entries carry the numbers; raw rows compute them here.
		let hs, trend, sparkPts;
		if (h && isFinite(h.volDay)) {
			// Stored numbers-only entry: no chart points are saved (see
			// the history store comment), so the chart stays empty here
			// and loads on demand when the detail dialog opens.
			hs = h;
			trend = h.trend || 0;
			sparkPts = h.spark || [];
		} else {
			hs = histStats(h || []);
			trend = trendOf(h || []);
			sparkPts = compactHistory(h || [])
				.slice(-30)
				.map((x) => [x.date, x.average, x.volume]);
		}
		const volDay = hs.volDay;
		// A junk sell order is not a sell price: a best sell over 3x the
		// traded price (or 3x the buy bid when there is no history) is
		// an odd order nobody will pay, so the row keeps the order in
		// its book but the tool plans no sale at that price.
		const junkSell = sellPriceIsJunk(bestSell, buyBid, hs.refMedian);
		const junkBuy = buyPriceIsJunk(bestBuy, sellAskRaw, hs.refMedian);
		const sellAsk = junkSell ? null : sellAskRaw;
		const sellNet =
			sellAsk == null ? null : sellAsk * (1 - fees.salesTax - fees.broker);
		const profitUnit = sellNet == null ? -Infinity : sellNet - buyCost;
		const margin = buyBid > 0 ? profitUnit / buyCost : 0;
		// Saved entries from before this change have no steady numbers:
		// fall back to the mean volume, so old rows still rank sanely.
		// Unknown steady numbers count as bad volume, never as good:
		// an old saved entry (or a missing history) must not let a
		// rare item pass the fresh-buy test on mean volume alone.
		const steadyVol = hs.steadyVol != null ? hs.steadyVol : 0;
		const activeDays30 = hs.activeDays30 != null ? hs.activeDays30 : 0;
		const steadyScore = steadyScoreOf(volDay, steadyVol, activeDays30);
		const avgDay =
			hs.avgDay != null
				? hs.avgDay
				: bestSell == null
					? buyBid
					: bestBuy == null
						? bestSell
						: (bestBuy + bestSell) / 2;
		const competition = book.buys.length + book.sells.length;
		const mine = myOpenTypes.has(tid);
		const held = state.hasAuth && ownedTypes.has(tid);
		// --- actual-action data: your orders/stock at this hub, and the price
		//     you must beat is the best competitor price (not your own order) ---
		const myGroup = state.hasAuth ? myOrdersByType.get(tid) : null;
		const myBuyOrders = myGroup ? myGroup.buys : [];
		const mySellOrders = myGroup ? myGroup.sells : [];
		const myBuyIds = new Set(myBuyOrders.map((o) => o.order_id));
		const mySellIds = new Set(mySellOrders.map((o) => o.order_id));
		const bestBuyExMe = bestOf(
			book.buys.filter((o) => !myBuyIds.has(o.order_id)),
			true,
		);
		const bestSellExMe = bestOf(
			book.sells.filter((o) => !mySellIds.has(o.order_id)),
			false,
		);
		const buyTargetExMe = bestBuyExMe != null ? overbid(bestBuyExMe) : null;
		// Junk competitor sell target: a best competitor sell over 3x
		// the traded price is not a price to undercut. A junk sell
		// target would make the tool price your own sell at 299M.
		const competitorSellJunk = sellPriceIsJunk(bestSellExMe, buyBid, hs.refMedian);
		// Junk instant sell: the best competitor buy is not a price you
		// can sell instantly for when it is a junk buy (see
		// buyPriceIsJunk). Walk competitor buys best price first and
		// take the first non-junk price, so one junk buy at the top does
		// not hide a real buy order below it. Your own open buy orders
		// do not count: the game fills your order, it does not pay you a
		// second time.
		const competitorBuyJunk = buyPriceIsJunk(bestBuyExMe, sellAskRaw, hs.refMedian);
		const instantSell = (() => {
			const byPrice = new Map();
			for (const o of book.buys) {
				if (myBuyIds.has(o.order_id)) continue;
				const p = o.price;
				if (!(p > 0) || !(o.volume_remain > 0)) continue;
				byPrice.set(p, (byPrice.get(p) || 0) + (o.volume_remain || 0));
			}
			for (const p of [...byPrice.keys()].sort((a, b) => b - a)) {
				if (buyPriceIsJunk(p, sellAskRaw, hs.refMedian)) continue;
				return { price: p, depth: byPrice.get(p) || 0 };
			}
			return { price: null, depth: 0 };
		})();
		const instantSellPrice = instantSell.price; // best usable competitor buy: price of an instant sell; null = no usable buy order to take
		const instantSellDepth = instantSell.depth;
		// Instant buy ladder: competitor sell orders, cheapest first,
		// grouped by price. Each ladder step is one price you can buy at
		// now. A junk price (sellPriceIsJunk) is dropped: nobody sells
		// at that price. Your own sell orders are dropped: you cannot
		// buy from yourself. A junk price at the top is skipped, so the
		// next sane price still shows. INSTABUY walks this list and
		// stops when the next price no longer pays (see instantBuyLadder).
		const instantBuyLadderList = (() => {
			const byPrice = new Map();
			for (const o of book.sells) {
				if (mySellIds.has(o.order_id)) continue;
				const p = o.price;
				if (!(p > 0) || !(o.volume_remain > 0)) continue;
				if (sellPriceIsJunk(p, buyBid, hs.refMedian)) continue;
				byPrice.set(p, (byPrice.get(p) || 0) + (o.volume_remain || 0));
			}
			return [...byPrice.entries()]
				.map(([price, qty]) => ({ price, qty }))
				.sort((a, b) => a.price - b.price);
		})();
		const sellTargetExMe = competitorSellJunk || bestSellExMe == null ? null : undercut(bestSellExMe);
		const myTopBuy = myBuyOrders.length
			? Math.max(...myBuyOrders.map((o) => o.price))
			: null;
		const myLowSell = mySellOrders.length
			? Math.min(...mySellOrders.map((o) => o.price))
			: null;
		const buyPriceForMe =
			myTopBuy == null
				? (buyTargetExMe ?? buyBid)
				: buyTargetExMe == null
					? myTopBuy
					: Math.max(myTopBuy, buyTargetExMe);
		const sellPriceForMe =
			myLowSell != null
				? sellTargetExMe == null
					? myLowSell
					: Math.min(myLowSell, sellTargetExMe)
				: sellTargetExMe; // null when no sell order exists, or the only sell order is junk: no known sell price
		const heldParts = state.hasAuth
			? heldIndex.get(tid) || { mine: 0, corpHangar: 0, corpDeliveries: 0 }
			: { mine: 0, corpHangar: 0, corpDeliveries: 0 };
		// Units you can list: your items, corp hangar items, and corp
		// delivery items here. The trader moves delivery items himself.
		const heldHubQty =
			heldParts.mine + heldParts.corpHangar + heldParts.corpDeliveries;
		const corpDeliveryQty = heldParts.corpDeliveries;
		// Buy quantity for the flip step: one day's volume, capped at 50 units
		// (same cap as the Capital column), and capped by what the wallet can pay
		// after the repricing reserve is kept back.
		let buyQtyPlan =
			volDay > 0 ? Math.max(1, Math.min(50, Math.round(volDay))) : 1;
		if (tradeCapPool > 0 && buyCost > 0)
			buyQtyPlan = Math.min(buyQtyPlan, Math.floor(tradeCapPool / buyCost)); // 0 = cannot afford even 1 unit
		const sellQtyPlan = heldHubQty > 0 ? heldHubQty : 0; // units here you can sell
		const row = {
			typeId: tid,
			name,
			bestBuy,
			bestSell,
			buyBid,
			sellAsk,
			profitUnit,
			margin,
			volDay,
			steadyVol,
			activeDays30,
			steadyScore,
			avgDay,
			trend,
			competition,
			// Capital tied up by the planned buy (or by held stock's
			// buy cost), used for profit per ISK tied up. Filled fully
			// below, once planned quantities are final.
			capital: 0,
			mine,
			held,
			buyOrders: book.buys.length,
			sellOrders: book.sells.length,
			topBuyVol: book.buys
				.filter((o) => o.price === bestBuy)
				.reduce((a, o) => a + o.volume_remain, 0),
			topSellVol: book.sells
				.filter((o) => o.price === bestSell)
				.reduce((a, o) => a + o.volume_remain, 0),
			fees,
			book,
			hist: sparkPts,
			myBuyOrders,
			mySellOrders,
			heldHubQty,
			corpDeliveryQty,
			buyPriceForMe,
			sellPriceForMe,
			sellKnown: myLowSell != null || (!junkSell && bestSell != null),
			junkSell: junkSell || competitorSellJunk,
			junkBuy: junkBuy || competitorBuyJunk,
			instantSellPrice,
			instantSellDepth,
			instantBuyLadderList,
			instantBuyPrice: instantBuyLadderList.length ? instantBuyLadderList[0].price : null, // lowest usable competitor sell: price of an instant buy (fulfilling that order); null = no usable sell order to take
			buyTargetExMe,
			sellTargetExMe,
			buyQtyPlan,
			sellQtyPlan,
			bestBuyExMe,
			bestSellExMe,
			wideSpread: false,
			iskPerDay: profitUnit * volDay,
			reprocess: null, // filled below when melting beats selling/buying
			actionText: "", // filled just below, once the row exists
		};
		// Average unit cost of an instant buy for up to qty units: walk
		// the instant buy ladder (cheapest sell orders first) with the
		// same price guards as the action step. Null when no unit pays.
		const instantBuyAvg = (perUnit, qty) => {
			const lad = instantBuyLadder(row, perUnit, tradeCapPool, Math.max(1, qty || 1), {
				maxPrice: row.avgDay != null ? row.avgDay : undefined,
				minPrice: row.avgDay != null ? row.avgDay / 3 : undefined,
			});
			return lad ? lad.avgPrice : null;
		};
		// Reprocessing question, settled once per row: melted value
		// (materials sold instantly to existing buy orders, after sales
		// tax) against sell-as-is net for
		// stock you hold, and against the buy cost for a fresh buy.
		// buildActions shows both choices for held stock: sell as-is, or
		// reprocess. The held comparison below uses the better of a
		// placed sell and an instant sell, so buy-to-melt is still
		// judged on its own merit.
		const rv = reprocessValue(row, byType, matNetCache);
		if (rv && rv.perUnit > 0) {
			// Instant buy cost: walk the sell ladder cheapest first (no
			// broker fee and no slot: fulfilling a sell order creates
			// none). Junk sell orders are skipped by the ladder, so one
			// odd sell does not hide the melt.
			const instantBuyCost = instantBuyAvg(rv.perUnit, row.buyQtyPlan);
			// Held stock: a placed sell pays its ask after sales tax and
			// the broker fee. An instant sell to the best buy pays that
			// buy after sales tax only (no broker fee, no slot). The
			// held comparison uses the better of the two nets; whichever
			// one the tool picks, buildActions shows that one only.
			const heldBase =
				sellNet == null && instantSellPrice == null
					? 0
					: Math.max(
							sellNet == null ? -Infinity : sellNet,
							instantSellPrice == null
								? -Infinity
								: instantSellPrice * (1 - fees.salesTax),
						);
			// Buy-to-melt gain uses the better buy: instant at the lowest
			// sell (top price only here, no fee) or placed at buyCost (bid
			// plus broker fee). Ties go to placed, as everywhere else.
			const placedMeltGain = rv.perUnit - buyCost;
			const instMeltGainRow = instantBuyCost == null ? null : rv.perUnit - instantBuyCost;
			const bestMeltGain =
				instMeltGainRow != null && instMeltGainRow > placedMeltGain ? instMeltGainRow : placedMeltGain;
			row.reprocess = {
				...rv,
				netPerUnit: heldBase, // best sell net for held stock (placed sell or instant sell, whichever pays more); falls back to buy cost when neither exists
				gainHeld: rv.perUnit - heldBase,
				gainBuy: bestMeltGain,
				placedGainBuy: placedMeltGain,
				bestMeltInstant: instMeltGainRow != null && instMeltGainRow > placedMeltGain,
				buyCost,
				instantBuyCost,
			};
		}
		// Buy-to-melt buys whole batches only. The plain buy cap (50 units)
		// can be below one batch (100 for ore), so resize here: at least
		// one batch if the wallet can pay for it, else 0, capped by one
		// day of volume rounded up to whole batches and by the wallet.
		if (
			row.reprocess &&
			row.reprocess.gainBuy > 0 &&
			row.reprocess.gainBuy * Math.max(1, row.buyQtyPlan || 1) >= MIN_MELT_GAIN_ISK
		) {
			const b = Math.max(1, row.reprocess.portion || 1);
			const wantByVol = volDay > 0 ? Math.ceil(volDay / b) * b : b;
			let q = Math.max(row.buyQtyPlan, wantByVol);
			q = Math.ceil(q / b) * b;
			const meltUnitCost = row.reprocess.bestMeltInstant ? (row.reprocess.instantBuyCost ?? buyCost) : buyCost;
			if (tradeCapPool > 0 && meltUnitCost > 0)
				q = Math.min(q, Math.floor(tradeCapPool / meltUnitCost / b) * b);
			row.buyQtyPlan = q; // 0 = cannot afford one full batch
		}
		// The depth cap in reprocessValue depends on the planned quantity,
		// which was just resized for whole batches. Recompute once with
		// the new quantity so gain and rank use the capped value.
		if (
			row.reprocess &&
			row.reprocess.gainBuy > 0 &&
			row.reprocess.gainBuy * Math.max(1, row.buyQtyPlan || 1) >= MIN_MELT_GAIN_ISK &&
			row.buyQtyPlan > 0
		) {
			const rv2 = reprocessValue(row, byType, new Map(matNetCache));
			if (rv2 && rv2.perUnit > 0) {
				const instantBuyCost2 = instantBuyAvg(rv2.perUnit, row.buyQtyPlan);
				const placedMeltGain2 = rv2.perUnit - buyCost;
				const instMeltGainRow2 = instantBuyCost2 == null ? null : rv2.perUnit - instantBuyCost2;
				row.reprocess = {
					...rv2,
					netPerUnit: row.reprocess.netPerUnit,
					gainHeld: rv2.perUnit - row.reprocess.netPerUnit,
					gainBuy: instMeltGainRow2 != null && instMeltGainRow2 > placedMeltGain2 ? instMeltGainRow2 : placedMeltGain2,
					placedGainBuy: placedMeltGain2,
					bestMeltInstant: instMeltGainRow2 != null && instMeltGainRow2 > placedMeltGain2,
					buyCost,
					instantBuyCost: instantBuyCost2,
				};
			}
		}
		// Buy-to-melt rows rank by the melt gain, not by the (often negative)
		// sell-as-is flip, so they sort and size like other paying buys.
		if (
			row.reprocess &&
			row.reprocess.gainBuy != null &&
			row.reprocess.gainBuy > profitUnit &&
			row.reprocess.gainBuy * Math.max(1, row.buyQtyPlan || 1) >= MIN_MELT_GAIN_ISK
		) {
			row.profitUnit = row.reprocess.gainBuy;
			const meltUnitCost = row.reprocess.bestMeltInstant ? (row.reprocess.instantBuyCost ?? buyCost) : buyCost;
			row.margin = meltUnitCost > 0 ? row.reprocess.gainBuy / meltUnitCost : 0;
		}
		// Placed buy + best sell side. An instant sell (to the best buy)
		// can pay more than a placed sell, so it counts. An instant buy
		// (at the lowest sell) cannot be part of a plain flip: you
		// would pay that sell price and then sell one tick below it.
		// Instant buy only pays for a melt, where the melt value is a
		// different number. Ties go to the placed side.
		const placedBuyUnitCost = buyBid * (1 + fees.broker);
		const placedSellNetUnit = sellNet; // null when no usable placed sell price
		const instSellNetUnitRow =
			instantSellPrice == null ? null : instantSellPrice * (1 - fees.salesTax);
		const bestSellNetUnit =
			placedSellNetUnit == null && instSellNetUnitRow == null
				? null
				: Math.max(
						placedSellNetUnit == null ? -Infinity : placedSellNetUnit,
						instSellNetUnitRow == null ? -Infinity : instSellNetUnitRow,
					);
		let instantSellCap = null;
		if (bestSellNetUnit != null) {
			const bestFlip = bestSellNetUnit - placedBuyUnitCost;
			if (bestFlip > row.profitUnit) {
				row.profitUnit = bestFlip;
				row.margin = placedBuyUnitCost > 0 ? bestFlip / placedBuyUnitCost : 0;
				// When the best sell plan is an instant sell to the best
				// buy, only the buy volume resting there can go at that
				// price: cap the daily units so a thin buy order cannot
				// rank as a big daily profit.
				const instantSellWinsRow =
					instSellNetUnitRow != null &&
					(placedSellNetUnit == null || instSellNetUnitRow >= placedSellNetUnit);
				if (instantSellWinsRow) instantSellCap = instantSellDepth;
			}
		}
		// --- Expected daily profit, steady volume, and time to sell ---
		// A placed order waits behind the queue at its price. An instant
		// order fills now, so it has no queue. The row takes the better
		// plan for its side: for a flip, the better of placed and instant
		// on each side; for held stock, the better sell (see heldBase).
		// With no sell order and no instant sell there is no sell queue
		// (0 = nothing ahead). Holding stock does not hide a profitable
		// fresh-buy plan: when buying pays, rank on that buy plan; only
		// fall back to the held-stock plan when no buy pays.
		const badVolume = hasBadVolumeForBuy({ steadyVol, activeDays30 });
		const heldPlan = heldHubQty > 0;
		const useBuyPlan = !heldPlan || (row.profitUnit > 0 && !mySellOrders.length);
		const instSellNetUnitHeld =
			instantSellPrice == null
				? null
				: instantSellPrice * (1 - fees.salesTax);
		const placedSellNetUnitHeld = sellNet; // null when no usable placed sell price
		const heldInstantWins =
			heldPlan &&
			instSellNetUnitHeld != null &&
			(placedSellNetUnitHeld == null || instSellNetUnitHeld >= placedSellNetUnitHeld);
		row.instantSellCap = useBuyPlan
			? instantSellCap
			: heldInstantWins
				? instantSellDepth
				: null;
		// Fresh buy whose best plan is an instant melt fills now too:
		// no buy queue. The placed flip still waits in queue.
		const freshInstantMeltWins =
			useBuyPlan &&
			row.reprocess &&
			row.reprocess.bestMeltInstant &&
			row.reprocess.gainBuy > 0;
		row.queueAhead = useBuyPlan
			? freshInstantMeltWins
				? 0 // instant buy: fills now, no queue
				: queueAheadOf(book.buys, true, buyPriceForMe, myBuyIds)
			: heldInstantWins
				? 0 // instant sell: fills now, no queue
				: heldPlan && sellPriceForMe != null
					? queueAheadOf(book.sells, false, sellPriceForMe, mySellIds)
					: 0;
		const rankPlanQty = useBuyPlan ? row.buyQtyPlan || 0 : heldHubQty;
		row.expectedUnitsDay = expectedUnitsPerDay(row, rankPlanQty);
		row.iskPerDay = row.profitUnit * row.expectedUnitsDay;
		// Steady-volume preference: scale expected profit by the score
		// (0.5..1), so a bursty item with the same mean volume ranks
		// below an even one. A fresh buy with bad volume is blocked
		// outright in buildActions (see hasBadVolumeForBuy).
		row.score = row.iskPerDay * (0.5 + 0.5 * steadyScore);
		// ISK tied up: planned buy cost, or held stock at buy cost.
		const planQtyForCapital = useBuyPlan
			? Math.max(1, row.buyQtyPlan || 1)
			: heldHubQty;
		row.capital = buyCost * planQtyForCapital;
		row.profitPerCapital =
			row.capital > 0 ? row.iskPerDay / row.capital : 0;
		// Days to clear the planned quantity at the steady daily rate.
		const clearQty = useBuyPlan ? row.buyQtyPlan || 0 : heldHubQty;
		row.daysToSell =
			clearQty > 0 && steadyVol > 0 ? clearQty / steadyVol : Infinity;
		row.slowStock = row.daysToSell > 7;
		row.badVolume = badVolume;
		// Profit after one likely reprice. Flag only; never hide a row
		// for this. A sell reprice costs the relist fee on the sell
		// value; use the broker rate net of the relist discount.
		const relistPerUnit =
			sellAsk == null
				? 0
				: Math.max(0, sellAsk) * fees.broker * (1 - fees.relistDiscount);
		row.profitAfterReprice = row.profitUnit - relistPerUnit;
		row.thinProfit =
			row.profitUnit > 0 && row.profitAfterReprice <= 0;
		// Discover slot-needing steps even when no slot is free now: the
		// slot budget can free one by cancelling a less profitable order.
		const rowSteps = buildActions(row, { discoverSlots: true });
		row.actionText = rowSteps.map((a) => `${a.text}`).join(" Then: ");
		row.wideSpread = junkSell || isExtremeSpread(buyBid, sellAsk, hs.refMedian); // flagged, not hidden
		// Keep rows that own an open order even if they have no action yet:
		// the slot budget may suggest cancelling that order for a better one.
		if (!rowSteps.length && !row.myBuyOrders.length && !row.mySellOrders.length)
			continue;
		rows.push(row);
	}
	reconcileBudgets(rows); // slots then wallet, until every granted slot is used by a step in the plan
	// Default order is cancels first (freeing a slot/escrow before new
	// orders), then buy-to-melt, then melt or sell of stock you hold,
	// then best ISK/day: the user can still re-sort by any column.
	const ranks = new Map(rows.map((r) => [r, rowStepRank(r)]));
	rows.sort((a, b) => {
		const av = a[state.sortKey],
			bv = b[state.sortKey];
		const keyCmp =
			(av < bv ? -1 : av > bv ? 1 : 0) * (state.sortDir === 1 ? 1 : -1);
		if (state.sortKey === "score" || state.sortKey === "iskPerDay")
			return (
				ranks.get(a) - ranks.get(b) ||
				keyCmp ||
				(b.profitPerCapital || 0) - (a.profitPerCapital || 0) ||
				b.profitUnit - a.profitUnit
			);
		return keyCmp || ranks.get(a) - ranks.get(b) || b.iskPerDay - a.iskPerDay;
	});
	renderListInfo(rows.length, rows);
	return rows;
}
function trendOf(h) {
	if (!h || h.length < 14) return 0;
	const a = h.slice(-14, -7).reduce((s, d) => s + (d.average || 0), 0) / 7;
	const b = h.slice(-7).reduce((s, d) => s + (d.average || 0), 0) / 7;
	if (!a) return 0;
	const chg = (b - a) / a;
	return chg > 0.02 ? 1 : chg < -0.02 ? -1 : 0;
}
/* The hub is no longer picked by hand: it is the station/structure where
   your character is docked now (see applyCharacterLocation). In public
   mode there is no location, so analyze() asks the user to connect. */
function readHubControls() {
	updateHubUI();
}

function daysOld(iso) {
	return (Date.now() - new Date(iso).getTime()) / 86400000;
}

/* ---------- actual actions ----------
   Returns only steps the trader can perform now (see buildActions):
     { kind: "buy"|"sell"|"reprice-buy"|"reprice-sell"|"cancel", qty, price, ... }
   The competitor price is the best price that is not your own order. */
/* === Reprocessing ===
   Half melts back at a plain station (50% base yield). Ore and ice
   gain +3%/level from Reprocessing, +2%/level from Reprocessing
   Efficiency, and +2%/level from one ore-family skill. Modules,
   ships and ammo gain only +2%/level (max 55%) from Scrapmetal
   Processing. Upwell structures give a better base (50-52%); we do
   not know your structure's rigs, so we assume 50% and say so.
   YIELD here is the share of the SDE material list you get back:
   yieldFactor = 0.5 * skill multipliers (NOT (50+rig)*... percent
   points). Material quantities in SDE typeMaterials are per
   portionSize units (100 for ore and compressed ore, 1 for Batch Compressed and for ice), so
   per inventory unit = quantity / portionSize. Materials are valued
   at an instant sale: the hub's highest buy price minus your sales
   tax (no broker fee, because fulfilling an existing buy order is
   not a new order). If any material has no buy order at this hub we
   give up: a half-known value could suggest a loss.
   NPC stations also charge a reprocessing tax: an ISK cost, not lost
   materials. It is a percent of the value of the materials you get
   back, priced at CCP's adjusted price (ESI /markets/prices/), not
   at your sell price. The rate starts at 5% with 0 standing and
   falls 0.75% per standing point to 0% at 6.67, using the higher of
   your personal and your corporation standing with the station
   owner. Player structures set their own tax; we do not know it, so
   we assume 0% there and say so. */
const ORE_SKILL_BY_GROUP = {
	450: "complexOre",
	451: "complexOre",
	461: "complexOre",
	452: "variegatedOre",
	453: "variegatedOre",
	467: "variegatedOre",
	454: "coherentOre",
	455: "coherentOre",
	456: "coherentOre",
	457: "coherentOre",
	469: "coherentOre",
	458: "simpleOre",
	459: "simpleOre",
	460: "simpleOre",
	462: "simpleOre",
	4513: "simpleOre",
	4514: "coherentOre",
	4515: "complexOre",
	4516: "complexOre",
	4029: "abyssalOre",
	4030: "abyssalOre",
	4031: "abyssalOre",
	4915: "erraticOre",
	468: "mercoxit",
	4755: "variegatedOre",
	4756: "coherentOre",
	4757: "complexOre",
	4758: "complexOre",
	4759: "coherentOre",
	1884: "moonUbiquitous",
	1920: "moonCommon",
	1921: "moonUncommon",
	1922: "moonRare",
	1923: "moonExceptional",
};
const ICE_GROUP = 465;
let reprocLoadSeq = 0;
async function loadReprocessing(byType) {
	if (!state.hasAuth || !byType) return;
	const seq = ++reprocLoadSeq;
	try {
		const [tmRows, typeRows, dogmaRows] = await Promise.all([
			sdeTable("typeMaterials"),
			sdeTable("types"),
			sdeTable("typeDogma").catch(() => null), // melt bonuses; fallback numbers if this fails
		]);
		if (seq !== reprocLoadSeq) return; // a newer load owns the state
		const tm = new Map(tmRows.map((r) => [r.typeID, r.materials || []]));
		const typeById = new Map(typeRows.map((r) => [r.typeID, r]));
		// Melt bonus per skill level (percent) from the SDE: attribute 379
		// (refiningYieldMutator) on each melt skill's typeDogma row.
		// Reprocessing is 3, every other melt skill is 2 today. Read as
		// data so a CCP change to a bonus flows in without a code edit.
		if (dogmaRows) {
			const bonusByType = new Map();
			for (const r of dogmaRows) {
				const a = (r.dogmaAttributes || []).find((x) => x.attributeID === 379);
				if (a && Number.isFinite(a.value)) bonusByType.set(r.typeID, a.value);
			}
			const mb = {};
			for (const [key, id] of Object.entries(SKILL)) {
				const v = bonusByType.get(id);
				if (Number.isFinite(v) && v > 0) mb[key] = v;
			}
			if (mb.reprocessing != null && mb.scrapmetal != null)
				state.meltBonus = mb;
		}
		const fees0 = feesFor(state.hubIsUpwell);
		const feeFactor = 1 - fees0.salesTax - fees0.broker;
		const matFactor = 1 - fees0.salesTax; // instant sale of materials: sales tax only, no broker fee
		const matNet = new Map();
		const matSrcOk = (tid) => {
			let net = matNet.get(tid);
			if (net === undefined) {
				net = null;
				const sale = materialInstantBook(byType, tid);
				if (sale.price != null && sale.price > 0) net = sale.price * matFactor;
				matNet.set(tid, net);
			}
			return net;
		};
		const held = new Set(heldTypeIdsAtHub());
		const wanted = new Set(held);
		for (const [tid, book] of byType) {
			const mats = tm.get(tid);
			if (!mats || !mats.length) continue;
			const rec = typeById.get(tid);
			if (!rec) continue;
			const skillKey = ORE_SKILL_BY_GROUP[rec.groupID]
				? ORE_SKILL_BY_GROUP[rec.groupID]
				: rec.groupID === ICE_GROUP
					? "iceProcessing"
					: null;
			const name = state.names.get(tid) || rec.name?.en || "";
			const portion = /^batch compressed /i.test(name)
				? 1
				: rec.portionSize || 1;
			const y = reprocYield(skillKey);
			let perUnit = 0;
			let ok = true;
			for (const m of mats) {
				const net = matSrcOk(m.materialTypeID);
				if (net == null) {
					ok = false;
					break;
				}
				perUnit += ((m.quantity || 0) / portion) * y * net;
			}
			if (!ok || !(perUnit > 0)) continue;
			perUnit = Math.max(
				0,
				perUnit - reprocessTaxPerUnit({ materials: mats, portion }, y, perUnit),
			);
						const bs = bestOf(book.sells, false);
			const bb = bestOf(book.buys, true);
			if (bs == null && bb == null) continue;
			// Either melt buy may win: instant at the lowest sell order
			// (no fee), or placed at one tick above the best buy plus
			// the broker fee. Held types are already in wanted.
			const instCost = bs != null && bs > 0 ? bs : null;
			const placedCost =
				bb != null && bb > 0 ? overbid(bb) * (1 + fees0.broker) : null;
			const bestCost =
				instCost != null && placedCost != null
					? Math.min(instCost, placedCost)
					: instCost != null
						? instCost
						: placedCost;
			const sellNet = bs != null ? undercut(bs) * feeFactor : null;
			if (
				(bestCost != null && perUnit > bestCost) ||
				(sellNet != null && perUnit > sellNet)
			) wanted.add(tid);
		}
		const info = new Map();
		const matIds = new Set();
		for (const tid of wanted) {
			const mats = tm.get(tid);
			if (!mats || !mats.length) continue;
			const rec = typeById.get(tid);
			if (!rec) continue;
			const name = state.names.get(tid) || rec.name?.en || "";
			const portion = /^batch compressed /i.test(name)
				? 1
				: rec.portionSize || 1;
			const skillKey = ORE_SKILL_BY_GROUP[rec.groupID]
				? ORE_SKILL_BY_GROUP[rec.groupID]
				: rec.groupID === ICE_GROUP
					? "iceProcessing"
					: null;
			for (const m of mats) matIds.add(m.materialTypeID);
			info.set(tid, { materials: mats, portion, skillKey });
		}
		if (matIds.size)
			await resolveNames([...matIds].filter((t) => !state.names.has(t)));
		if (seq !== reprocLoadSeq) return;
		state.reproc = info;
	} catch {
		/* keep the last good melt data; a later refresh retries */
	}
}
/* Buy-to-melt screen and history: a type with no sell order here can still
   pay when the melted materials beat the buy cost. Held stock needs no such
   test. Unknown material prices mean no candidate here; reprocessValue
   re-checks exactly per row in buildRows.
   Buy-to-melt picks the better buy: instant at the lowest existing
   sell order (no broker fee, no slot), or placed at one tick above
   the best buy plus the broker fee (one slot). The materials are
   then sold instantly to existing buy orders (sales tax only), or
   sold with a placed sell order when that pays more. */
function meltBuyGainFor(byType, tid, fees) {
	const info = state.reproc && state.reproc.get(tid);
	const book = byType && byType.get(tid);
	if (!info || !book) return null;
	const bs = bestOf(book.sells, false);
	const bb = bestOf(book.buys, true);
	if (bs == null && bb == null) return null;
	const feeFactor = 1 - fees.salesTax; // instant sale of materials: sales tax only
	const y = reprocYield(info.skillKey);
	let perUnit = 0;
	for (const m of info.materials) {
		const best = materialInstantBook(byType, m.materialTypeID).price;
		if (best == null || !(best > 0)) return null;
		perUnit += ((m.quantity || 0) / info.portion) * y * best * feeFactor;
	}
	perUnit = Math.max(0, perUnit - reprocessTaxPerUnit(info, y, perUnit));
	// Better of the two melt buys: instant at the lowest sell order
	// (no fee, no slot), or placed at one tick above the best buy
	// plus the broker fee. Ties go to placed, as with a plain flip.
	const instGain = bs != null && bs > 0 ? perUnit - bs : null;
	const placedGain =
		bb != null && bb > 0 ? perUnit - overbid(bb) * (1 + fees.broker) : null;
	if (instGain == null) return placedGain;
	if (placedGain == null) return instGain;
	return instGain > placedGain ? instGain : placedGain;
}
function meltHeldGainFor(byType, tid, fees) {
	const info = state.reproc && state.reproc.get(tid);
	const book = byType && byType.get(tid);
	if (!info || !book) return null;
	const bs = bestOf(book.sells, false);
	if (bs == null) return null;
	const feeFactor = 1 - fees.salesTax - fees.broker; // selling as-is: a placed sell order
	const matFactor = 1 - fees.salesTax; // instant sale of materials: sales tax only
	const y = reprocYield(info.skillKey);
	let perUnit = 0;
	for (const m of info.materials) {
		const best = materialInstantBook(byType, m.materialTypeID).price;
		if (best == null || !(best > 0)) return null;
		perUnit += ((m.quantity || 0) / info.portion) * y * best * matFactor;
	}
	perUnit = Math.max(0, perUnit - reprocessTaxPerUnit(info, y, perUnit));
	return perUnit - undercut(bs) * feeFactor;
}
/* NPC reprocessing tax rate (0 to 0.05) at this hub, or 0 for a
   player structure (owner-set tax; we assume 0 and say so) or when
   no authenticated standings/owner are known. Rate = 5% minus
   0.75% per standing point, floored at 0, using your personal
   standing with the station owner (corporation standing, which the
   game may use instead when higher, needs a corporation role).
   ESI returns modified standings, which already include the
   Connections bonus. */
function reprocessTaxRate() {
	if (state.hubIsUpwell || !state.stationOwner || !state.hasAuth) return 0;
	// The character standings endpoint gives your personal standing
	// with each NPC corporation. The game uses the higher of your
	// personal and corporation standing with the owner; corporation
	// standing needs a corporation role, so personal standing is used
	// here. Clamp: negative standing cannot raise the rate above 5%,
	// and 6.67+ brings it to 0.
	const corp = state.standings.corp[state.stationOwner.corpId] || 0;
	return Math.min(0.05, Math.max(0, 0.05 - 0.0075 * corp));
}
/* CCP adjusted prices (typeId -> price) for material types, loaded
   once from ESI /markets/prices/ (public, cached 1h). Used only for
   the reprocessing tax value. Failure keeps last good data. */
async function loadAdjustedPrices() {
	try {
		const rows = await esi("/markets/prices/");
		if (!Array.isArray(rows) || !rows.length) return;
		const m = new Map();
		for (const r of rows)
			if (r.type_id && Number.isFinite(r.adjusted_price))
				m.set(r.type_id, r.adjusted_price);
		if (m.size) state.adjPrices = m;
	} catch {
		/* keep the last good prices; tax then uses instant net value */
	}
}
/* Reprocessing tax per unit melted, in ISK. Tax is charged on the
   value of the materials you get back at CCP adjusted prices; when
   a material has no adjusted price, fall back to its instant net
   value (the pre-tax perUnit share). Returns 0 when the rate is 0. */
function reprocessTaxPerUnit(info, y, perUnitGrossInstantNet) {
	const rate = reprocessTaxRate();
	if (!(rate > 0)) return 0;
	let adjValue = 0;
	let ok = true;
	for (const m of info.materials) {
		const adj = state.adjPrices && state.adjPrices.get(m.materialTypeID);
		if (adj == null || !(adj > 0)) {
			ok = false;
			break;
		}
		adjValue += ((m.quantity || 0) / info.portion) * y * adj;
	}
	if (!ok) adjValue = perUnitGrossInstantNet;
	return rate * adjValue;
}
/* Your yield share for one held type, from your skill levels. */
function reprocYield(skillKey) {
	// Bonus per level, percent. The SDE numbers (loadReprocessing) win;
	// the fixed numbers below are only a fallback if that load failed.
	const bonus = (key, fallback) => {
		const v = state.meltBonus && state.meltBonus[key];
		return Number.isFinite(v) && v > 0 ? v : fallback;
	};
	if (!skillKey)
		return (
			0.5 * (1 + (bonus("scrapmetal", 2) / 100) * skillLvl(SKILL.scrapmetal))
		); // scrap: max 55%
	const oreSkill = skillLvl(SKILL[skillKey] || 0);
	return (
		0.5 *
		(1 + (bonus("reprocessing", 3) / 100) * skillLvl(SKILL.reprocessing)) *
		(1 +
			(bonus("reprocessingEfficiency", 2) / 100) *
				skillLvl(SKILL.reprocessingEfficiency)) *
		(1 + (bonus(skillKey, 2) / 100) * oreSkill)
	);
}
/* Material value per unit of r, when the materials are sold instantly
   to existing buy orders at this hub (highest buy price, after sales
   tax, no broker fee), or null when a material has no buy order at
   this hub or the type cannot melt.
   byType is this hub's order book; prices are per unit. */
let _matOwnCache = { orders: null, hubId: null, buyIds: new Set(), sellIds: new Set() };
/* Best competitor buy for one material and the volume at that price.
   Your own buy orders never count. A junk price (spread test only) is
   skipped, not fatal: the next price down may still be a real one. */
function materialInstantBook(byType, tid) {
	const book = byType && byType.get(tid);
	if (!book) return { price: null, depth: 0 };
	if (_matOwnCache.orders !== state.openOrders || _matOwnCache.hubId !== state.hubId) {
		const buyIds = new Set(), sellIds = new Set();
		for (const o of state.openOrders || []) {
			if (o.location_id !== state.hubId) continue;
			(o.is_buy_order ? buyIds : sellIds).add(o.order_id);
		}
		_matOwnCache = { orders: state.openOrders, hubId: state.hubId, buyIds, sellIds };
	}
	// Group competitor orders by price, best first. A junk best order
	// (best buy under a third of the best sell ask, or best sell over
	// 3x the best buy bid; spread test only) is skipped, not fatal:
	// the next price down/up may still be a real price. Without this,
	// one junk order at the top of a material book hid the whole
	// material (e.g. Tritanium from a 350mm melt).
	const buyByPrice = new Map(), sellByPrice = new Map();
	for (const o of book.buys) {
		if (_matOwnCache.buyIds.has(o.order_id) || !(o.price > 0) || !(o.volume_remain > 0)) continue;
		buyByPrice.set(o.price, (buyByPrice.get(o.price) || 0) + (o.volume_remain || 0));
	}
	for (const o of book.sells) {
		if (_matOwnCache.sellIds.has(o.order_id) || !(o.price > 0) || !(o.volume_remain > 0)) continue;
		sellByPrice.set(o.price, (sellByPrice.get(o.price) || 0) + (o.volume_remain || 0));
	}
	const buyPrices = [...buyByPrice.keys()].sort((a, b) => b - a);
	const sellPrices = [...sellByPrice.keys()].sort((a, b) => a - b);
	const rawBestBuy = buyPrices.length ? buyPrices[0] : null;
	// Usable sell ask for the junk test: the lowest sell within 3x of
	// the best buy. A lone junk sell (e.g. 299M over a 100k buy) must
	// not make every buy look junk, so when no sell sits within 3x of
	// the best buy there is no usable sell reference and the buy test
	// passes the best buy as-is. Accepting that buy can only understate
	// the melt value (a junk buy sits far below the traded price), so
	// the error stays on the safe side.
	let usableSellAsk = null;
	for (const pr of sellPrices) {
		if (rawBestBuy == null || !sellPriceIsJunk(pr, overbid(rawBestBuy), null)) { usableSellAsk = undercut(pr); break; }
	}
	let price = null, depth = 0;
	for (const pr of buyPrices) {
		if (!buyPriceIsJunk(pr, usableSellAsk, null)) { price = pr; depth = buyByPrice.get(pr) || 0; break; }
	}
	return { price, depth };
}
function reprocessValue(r, byType, matNetCache) {
	const info = state.reproc && state.reproc.get(r.typeId);
	if (!info) return null;
	const y = reprocYield(info.skillKey);
	const feeFactor = 1 - r.fees.salesTax; // instant sale: sales tax only, no broker fee
	const refQty = Math.max(1, r.buyQtyPlan || 0, r.heldHubQty || 0);
	let perUnit = 0;
	const list = [];
	for (const m of info.materials) {
		let sale = matNetCache.get(m.materialTypeID);
		if (sale === undefined) {
			sale = materialInstantBook(byType, m.materialTypeID);
			matNetCache.set(m.materialTypeID, sale);
		}
		if (sale.price == null || !(sale.price > 0)) return null; // no usable buy order: do not guess
		const qtyUnit = ((m.quantity || 0) / info.portion) * y;
		// Depth cap for the planned quantity (buyQtyPlan or held stock;
		// 1 for a per-unit caller such as the cancel test). Units past
		// the best-buy depth earn 0 here: meltSaleSteps may show a placed
		// sell for the rest, but the gain must not count a sale the plan
		// does not show (it may lose its slot grant). Safe side: never
		// overstate the melt value.
		const outQty = qtyUnit * refQty;
		const instQty = Math.min(outQty, sale.depth);
		const net =
			outQty > 0
				? (instQty * sale.price * feeFactor) / outQty
				: 0;
		perUnit += qtyUnit * net;
		list.push({
			tid: m.materialTypeID,
			name: state.names.get(m.materialTypeID) || "Type " + m.materialTypeID,
			qtyPerUnit: qtyUnit,
			net,
			price: sale.price,
			depth: sale.depth,
		});
	}
	const taxPerUnit = reprocessTaxPerUnit(info, y, perUnit);
	perUnit = Math.max(0, perUnit - taxPerUnit);
	return {
		perUnit,
		taxPerUnit,
		taxRate: reprocessTaxRate(),
		taxKnown: state.adjPrices != null,
		yieldPct: y * 100,
		list,
		scrap: !info.skillKey,
		portion: info.portion || 1,
	};
}
/* Average price = the 30-day volume-weighted average from market history
   (histStats.avgDay). Never suggest a buy above it or a sell below it.
   No history (avgDay null) means no guard: nothing is blocked. */
function aboveAvg(r, price) {
	return r.avgDay != null && price > r.avgDay;
}
function belowAvg(r, price) {
	return r.avgDay != null && price < r.avgDay;
}
/* A buy far below the traded average is not a bargain. It is a junk
   buy order that no seller will fill (Karura at Jita: top buy
   1,299,000 ISK against ~14B ISK trades). aboveAvg blocks a buy
   above the average; this blocks the mirror case, with the same 3x
   factor isExtremeSpread uses. No average means no guard, as above. */
function buyFarBelowAvg(r, price) {
	return r.avgDay != null && price > 0 && price < r.avgDay / 3;
}
/* Cash a step needs from your wallet right now, before any sale money
   comes back. A fresh buy locks the full price in escrow plus the
   broker fee. A fresh sell pays the broker fee now. A buy reprice pays
   the escrow top-up for the price rise plus the relist fee. A sell
   reprice pays the relist fee. Cancel is free. */
function relistFee(fees, totalValue) {
	return Math.max(
		fees.brokerMinIsk,
		totalValue * fees.broker * (1 - fees.relistDiscount),
	);
}
/* Cash kept back for repricing fees. Each open order at this hub may
   need one reprice: the relist fee on its remaining value, plus, for a
   buy, the escrow top-up to raise its price by one tick. The top-up is
   one tick at the order price, the smallest rise that can win the top
   spot; repricing by more costs more and is the trader's choice in
   game. The reserve is that sum, capped at repriceReserveShare of the
   wallet, so a small wallet is not locked out of all trades. Orders
   at other hubs are not counted: you act only at this hub. */
function repriceReserve(fees, cap) {
	const F = fee();
	const f = fees || feesFor(state.hubIsUpwell);
	if (!(cap > 0) || !state.hasAuth) return 0;
	let need = 0;
	for (const o of state.openOrders) {
		if (o.location_id !== state.hubId) continue;
		const value = (o.price || 0) * (o.volume_remain || 0);
		if (!(value > 0)) continue;
		need += relistFee(f, value);
		if (o.is_buy_order) need += tickOf(o.price) * (o.volume_remain || 0);
	}
	return need > 0 ? Math.min(need, cap * F.repriceReserveShare) : 0;
}
/* Cash a new trade (buy, buy-to-melt, fresh sell) may use: the wallet
   minus the repricing reserve. Reprice and cancel steps are not new
   trades and still use the full wallet (see applyCapitalBudget). */
function tradeCapital() {
	const cap = tradingCapital();
	return Math.max(0, cap - repriceReserve(feesFor(state.hubIsUpwell), cap));
}
/* Reprocessing works in full batches: portion units at a time (100 for ore and compressed ore, 1 for Batch Compressed, ice and most scrap). A buy-to-melt quantity that is not a full
   batch leaves units you cannot melt. Round down to full batches; if
   the wallet cannot pay for one full batch, give 0 (no step). */
function batchQty(portion, qty, canAffordQty) {
	const b = Math.max(1, portion || 1);
	let q = Math.floor((qty || 0) / b) * b;
	if (canAffordQty != null) q = Math.min(q, Math.floor(canAffordQty / b) * b);
	return q > 0 ? q : 0;
}
function actionUpfrontCost(r, a) {
	const F = r.fees;
	if (a.kind === "reprocess" && a.buyToMelt && !a.instant)
		return a.qty * a.price + Math.max(F.brokerMinIsk, a.qty * a.price * F.broker); // placed buy to melt: new order, broker fee paid
	if (a.kind === "reprocess" && a.buyToMelt)
		return a.instantCost != null ? a.instantCost : a.qty * a.price; // instant buy: fulfil sell orders, cheapest first, no broker fee; instantCost is the true ladder total when set
	if (a.kind === "buy") {
		if (a.instant)
			return a.instantCost != null ? a.instantCost : a.qty * a.price; // instant buy: fulfil sell orders, cheapest first, no broker fee
		return (
			a.qty * a.price + Math.max(F.brokerMinIsk, a.qty * a.price * F.broker)
		);
	}
	if (a.kind === "sell") {
		if (a.instant) return 0; // instant sell: fulfil a buy order, no broker fee
		return Math.max(F.brokerMinIsk, a.qty * a.price * F.broker);
	}
	if (a.kind === "reprice-buy")
		return (
			Math.max(0, (a.price - a.from) * a.qty) + relistFee(F, a.qty * a.price)
		);
	if (a.kind === "reprice-sell") return relistFee(F, a.qty * a.price);
	return 0; // cancel
}
function stepKey(a) {
	return a.kind + ":" + (a.orderId ?? "") + (a.matTypeId != null ? ":m" + a.matTypeId : "") + (a.instant ? ":i" : "");
}
/* Walk the instant buy ladder (cheapest sell orders first) and take
   as many units as pay. One ladder step is one price with a quantity.
   sellNetPerUnit is what one unit brings back (net sale price, or
   melt value per unit). cashLimit is the wallet money for this trade;
   pass a very large number for no limit. Stops at the first price
   that does not pay (price >= sellNetPerUnit) because every later
   price is higher and also does not pay. Returns null when not even
   one unit pays. avgPrice is the true mean price paid, cost is the
   true total, worstPrice is the highest price taken, gainPerUnit is
   sellNetPerUnit minus avgPrice, totalGain is the gain for all units.
   maxQty optionally caps the units (for example a buy plan).
   opts.maxPrice drops prices above it, opts.minPrice skips prices
   below it (the aboveAvg and buyFarBelowAvg guards, as a walk).
   picks lists {price, qty} taken at each price used. */
function instantBuyLadder(r, sellNetPerUnit, cashLimit, maxQty, opts) {
	const list = r.instantBuyLadderList || [];
	if (!list.length || !(sellNetPerUnit > 0)) return null;
	const maxPrice = opts && opts.maxPrice != null ? opts.maxPrice : Infinity;
	const minPrice = opts && opts.minPrice != null ? opts.minPrice : 0;
	let remainingCash = cashLimit == null ? Infinity : cashLimit;
	let left = maxQty == null ? Infinity : maxQty;
	let qty = 0;
	let cost = 0;
	let worstPrice = 0;
	let levelsUsed = 0;
	const picks = [];
	for (const step of list) {
		if (step.price < minPrice) continue; // far below the traded average: skip this price, higher ones may still pay
		if (step.price > maxPrice) break; // above the traded average: this price and all above are blocked
		if (step.price >= sellNetPerUnit) break; // this price and all above do not pay
		if (left <= 0 || remainingCash <= 0) break;
		const afford = remainingCash === Infinity ? Infinity : Math.floor(remainingCash / step.price);
		const take = Math.min(step.qty, left, afford);
		if (!(take > 0)) break;
		qty += take;
		cost += take * step.price;
		remainingCash -= take * step.price;
		left -= take;
		worstPrice = step.price;
		levelsUsed++;
		picks.push({ price: step.price, qty: take });
		if (take < step.qty) break; // cash or plan ran out mid-level
	}
	if (!(qty > 0) || !(cost > 0)) return null;
	const avgPrice = cost / qty;
	return {
		qty,
		cost,
		avgPrice,
		worstPrice,
		levelsUsed,
		gainPerUnit: sellNetPerUnit - avgPrice,
		totalGain: sellNetPerUnit * qty - cost,
		picks,
	};
}
/* Largest quantity (down from qty) whose fee fits the cash given. */
function qtyWithinCash(r, kind, qty, price, cash) {
	// Direct answer, no step-by-step walk. The walk froze the page:
	// fee = max(brokerMinIsk, qty*price*broker), so cost has a kink.
	// The two lines meet where qty*price*broker = brokerMinIsk, i.e.
	// value V* = brokerMinIsk / broker. Below V* the fee is the flat
	// minimum; above it the fee is the percent. So the largest q with
	// cost(q) <= cash comes from the line that applies at that q:
	// - percent line: q <= cash / (price*(1+broker)) for a buy,
	//   q <= cash / (price*broker) for a sell.
	// - flat line: q <= (cash-minFee)/price for a buy,
	//   any q with q*price <= V* for a sell (cost is just minFee).
	// A line's answer counts only if it falls in that line's region.
	// Take the valid one; if neither is valid, the kink point V* is
	// the answer (cost is continuous there). One division and two
	// checks per case, no loops, so no freeze is possible.
	const F = r.fees;
	if (!(qty > 0) || !(price > 0) || !(cash > 0)) return 0;
	if (kind === "buy-to-melt-instant")
		return Math.min(qty, Math.floor(cash / price)); // no broker fee: price alone
	if (kind === "buy-to-melt")
		kind = "buy"; // placed buy to melt: same fee maths as a placed buy
	if (kind === "buy-instant")
		return Math.min(qty, Math.floor(cash / price)); // no broker fee: price alone
	if (kind === "sell-instant")
		return qty; // no broker fee: nothing upfront, any quantity sells now
	if (actionUpfrontCost(r, { kind, qty, price }) <= cash) return qty;
	const minFee = F.brokerMinIsk;
	const vStar = minFee / F.broker; // order value where the two fee lines meet
	const qKink = Math.floor(vStar / price); // largest q in the flat region
	let q;
	if (kind === "sell") {
		if (cash < minFee) return 0; // cannot pay even the flat fee
		const qPct = Math.floor(cash / (price * F.broker));
		if (qPct * price > vStar)
			q = qPct; // percent region answer
		else q = Math.min(qKink, qty); // flat region: fee is minFee <= cash
	} else if (kind === "buy") {
		const qPct = Math.floor(cash / (price * (1 + F.broker)));
		if (qPct * price > vStar)
			q = qPct; // percent region answer
		else {
			// flat region: q*price + minFee <= cash, and q within the kink
			q = Math.min(Math.floor((cash - minFee) / price), qKink, qty);
		}
	} else {
		return 0; // other kinds never size a step
	}
	if (!(q > 0)) return 0;
	if (q > qty) q = qty;
	// At most one correction (division rounding only). Never walk:
	// the checks above are exact for integer q, so this runs at most
	// once and cannot freeze the page.
	if (actionUpfrontCost(r, { kind, qty: q, price }) > cash) q--;
	else if (q < qty && actionUpfrontCost(r, { kind, qty: q + 1, price }) <= cash)
		q++;
	return q > 0 ? q : 0;
}

/* Buy-to-melt first, then melt or sell stock you hold, buy last: buying
   an item only to reprocess it (buyToMelt) is shown first. Next comes
   melting or selling stock you already hold, which frees capital; it
   must never lose a free slot or wallet money to a fresh buy. Lower
   priority number = do it earlier. A WAIT step ranks by the step it
   is waiting to become. */
const STEP_PRIORITY = {
	reprocess: 1,
	sell: 1,
	"reprice-sell": 2,
	cancel: 3,
	"reprice-buy": 4,
	buy: 5,
};
function stepPriority(a) {
	const k = a.kind === "wait" ? a.intendedKind : a.kind;
	if (k === "reprocess" && a.buyToMelt) return 0; // buy only to reprocess it: shown first
	return STEP_PRIORITY[k] ?? 4;
}
/* Plan/display order for rows, used by the default sort and by the
   default order of the action list. A CANCEL is done first: it frees
   the order slot (or escrow) a new order later in the list may use.
   Then buy-to-melt, melt or sell stock you hold, reprices, and buys
   last. A WAIT step keeps the priority of the step it is waiting to
   become (a WAIT cancel is not doable yet, so it does not jump ahead). */
function rowStepRank(r) {
	const steps = buildActions(r);
	if (!steps.length) return 6;
	return Math.min(
		...steps.map((a) => (a.kind === "cancel" ? -1 : stepPriority(a))),
	);
}
function sellFirstCmp(a, b, ranks) {
	const ra = ranks ? ranks.get(a) : rowStepRank(a);
	const rb = ranks ? ranks.get(b) : rowStepRank(b);
	// Within a tier: score (daily profit shaped by steady volume),
	// then profit per ISK tied up, then daily profit, then profit
	// per unit. Slow, bursty stock therefore loses wallet money to
	// even, fast stock with the same headline margin.
	return (
		ra - rb ||
		(b.score != null ? b.score : b.iskPerDay) -
			(a.score != null ? a.score : a.iskPerDay) ||
		(b.profitPerCapital || 0) - (a.profitPerCapital || 0) ||
		b.iskPerDay - a.iskPerDay ||
		b.profitUnit - a.profitUnit
	);
}
/* Split your wallet over the steps, buy-to-melt first — the same
   rule as applySlotBudget. A buy or sell that does not fully fit
   shrinks to the units that fit (0 drops the step). A reprice that
   does not fit is dropped. Cancel steps are free and always stay.
   New trades (buy, buy-to-melt, fresh sell) may not use the cash kept
   back for repricing fees (see repriceReserve); reprice steps may,
   so a needed reprice is never starved by a fresh trade.
   The result is kept on the row (_buyQtyCap, _sellQtyCap,
   _unaffordSteps), so the detail view shows the same steps. */
function applyCapitalBudget(rows) {
	const fullCap = tradingCapital();
	const reserve = repriceReserve(null, fullCap);
	let remaining = fullCap; // full wallet: reprice steps draw on this
	let tradeRemaining = Math.max(0, fullCap - reserve); // new trades only
	// Steps built once per row, before any budget field is set. Before,
	// buildActions ran once per tier per row (5x), again for the rank,
	// again for actionText and again for the final sweep.
	const stepsOf = new Map(rows.map((r) => [r, buildActions(r)]));
	const ranks = new Map(
		rows.map((r) => [
			r,
			stepsOf.get(r).length ? Math.min(...stepsOf.get(r).map(stepPriority)) : 6,
		]),
	);
	const ordered = [...rows].sort((a, b) => sellFirstCmp(a, b, ranks));
	for (const r of ordered) {
		r._buyQtyCap = null;
		r._sellQtyCap = null;
		r._unaffordSteps = null;
		r._cashCancels = null;
	}
	const deniedOf = (r) => {
		if (!r._unaffordSteps) r._unaffordSteps = new Set();
		return r._unaffordSteps;
	};
	// Credit the escrow returned by buy orders this plan already cancels
	// (losing/dead buys and replacement cancels chosen for a slot). A
	// cancel returns the escrowed ISK, so that cash is available for the
	// sell-side steps funded below.
	for (const r of rows) {
		for (const o of r.myBuyOrders || []) {
			const info = buyOrderCancelInfo(r, o);
			const dead = isDeadBuyOrder(o);
			const isAuto = info.loses || dead;
			const isReplacement = !!(
				r._replacementCancels && r._replacementCancels.has(o.order_id)
			);
			if (!(isAuto || isReplacement)) continue;
			const escrow = (o.price || 0) * (o.volume_remain || 0);
			if (!(escrow > 0)) continue;
			remaining += escrow;
			tradeRemaining += escrow;
		}
	}
	// Free one buy order's escrow when cash is short for a sell or
	// reprice step. Cancelling returns the escrowed ISK; pick the least
	// valuable buy order still open. Returns true when an order was
	// cancelled (and its escrow credited).
	function freeOneBuyEscrow() {
		const cands = [];
		for (const rr of rows) {
			for (const o of rr.myBuyOrders || []) {
				const info = buyOrderCancelInfo(rr, o);
				const dead = isDeadBuyOrder(o);
				const already =
					(info.loses || dead) ||
					(rr._replacementCancels &&
						rr._replacementCancels.has(o.order_id)) ||
					(rr._cashCancels && rr._cashCancels.has(o.order_id));
				if (already) continue;
				const escrow = (o.price || 0) * (o.volume_remain || 0);
				if (!(escrow > 0)) continue;
				cands.push({
					row: rr,
					order: o,
					escrow,
					value: existingOrderIskPerDay(rr, o),
				});
			}
		}
		if (!cands.length) return false;
		cands.sort(
			(a, b) =>
				a.value - b.value ||
				a.escrow - b.escrow ||
				(a.order.order_id || 0) - (b.order.order_id || 0),
		);
		const pick = cands[0];
		remaining += pick.escrow;
		tradeRemaining += pick.escrow;
		if (!pick.row._cashCancels) pick.row._cashCancels = new Map();
		pick.row._cashCancels.set(pick.order.order_id, {
			escrow: pick.escrow,
		});
		return true;
	}
	// Pass 1 (tier 0): buy-to-melt steps, shown first. Pass 2 (tiers
	// 1-3): cash-freeing steps — melts of held stock, sells, sell reprices
	// and cancels — across every row. Pass 3 (tiers 4-5): buy reprices,
	// then fresh buys, sized only with the wallet left after passes 1-2.
	// A held-stock melt is free and always stays. Sale money is NOT
	// credited early: it reaches the wallet only when the item actually
	// sells, so a buy is never sized on money you do not have yet.
	// New trades draw on tradeRemaining (wallet minus the repricing
	// reserve); reprice steps draw on remaining (the full wallet).
	// Fund sell-side steps (sells and sell reprices) before buy-to-melt
	// and buy-side steps, so placing/repricing sell orders is never
	// starved by a buy that runs earlier in the same plan. Buy-to-melt
	// and buys still rank first for display (stepPriority is unchanged);
	// only the order in which cash is handed out changes here.
	for (const tier of [1, 2, 3, 0, 4, 5]) {
		for (const r of ordered) {
			const rawSteps = stepsOf
				.get(r)
				.filter((a) => stepPriority(a) === tier && a.kind !== "wait");
			for (const a of rawSteps) {
				if ((r.badVolume || hasOpenBuyOrder(r)) && a.kind === "buy") continue; // instant flip also blocked (plain flip, not melt); instant buy-to-melt is a reprocess step and stays
				if (a.kind === "buy" || (a.kind === "reprocess" && a.buyToMelt)) {
					const isMeltBuy = a.kind === "reprocess" && a.buyToMelt;
					// Instant melt buys fulfil sell orders (no broker fee).
					// Placed melt buys open a new order: broker fee applies,
					// so size them like a placed buy ("buy-to-melt").
					const isInstantBuy = a.instant;
					const meltCashKind = isMeltBuy ? (isInstantBuy ? "buy-to-melt-instant" : "buy-to-melt") : null;
					let q = qtyWithinCash(r, meltCashKind || (isInstantBuy ? "buy-instant" : "buy"), a.qty, a.price, tradeRemaining);
					if (isMeltBuy) q = batchQty(r.reprocess && r.reprocess.portion, q);
					// Instant steps may span several sell prices: qty * price
					// with the average price overstates cheap-first walks.
					// Re-walk the ladder with this row's trade cash left so
					// the cap and the deducted cost are the true totals.
					let ladCost = null;
					if (isInstantBuy && q > 0) {
						const ladNet = isMeltBuy && r.reprocess ? r.reprocess.perUnit : (a.instant ? Math.max(r.sellKnown && r.sellPriceForMe != null ? r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker) : -Infinity, r.instantSellPrice != null ? r.instantSellPrice * (1 - r.fees.salesTax) : -Infinity) : null);
						if (ladNet != null && ladNet > 0) {
							const lad = instantBuyLadder(r, ladNet, tradeRemaining, q, {
								maxPrice: r.avgDay != null ? r.avgDay : undefined,
								minPrice: r.avgDay != null ? r.avgDay / 3 : undefined,
							});
							q = lad ? lad.qty : 0;
							if (isMeltBuy && q > 0) {
								const lad2 = instantBuyLadder(r, ladNet, tradeRemaining, batchQty(r.reprocess && r.reprocess.portion, q), {
									maxPrice: r.avgDay != null ? r.avgDay : undefined,
									minPrice: r.avgDay != null ? r.avgDay / 3 : undefined,
								});
								ladCost = lad2 ? lad2.cost : null;
								q = lad2 ? lad2.qty : 0;
							} else ladCost = lad ? lad.cost : null;
						}
					}
					r._buyQtyCap = q;
					if (q > 0) {
						const cost = isInstantBuy
							? (ladCost != null ? ladCost : q * a.price)
							: actionUpfrontCost(r, {
									...(isMeltBuy ? { kind: "reprocess", buyToMelt: true } : { kind: "buy" }),
									qty: q,
									price: a.price,
								});
						remaining -= cost;
						tradeRemaining -= cost;
						if (q !== a.qty) r.buyQtyPlan = q;
					}
				} else if (a.kind === "sell") {
					let q = qtyWithinCash(r, a.instant ? "sell-instant" : "sell", a.qty, a.price, tradeRemaining);
					// If no cash for even one unit, free cash by cancelling a
					// buy order (its escrow returns) and retry.
					while (q === 0 && freeOneBuyEscrow()) {
						q = qtyWithinCash(r, a.instant ? "sell-instant" : "sell", a.qty, a.price, tradeRemaining);
					}
					if (!a.forMaterial) r._sellQtyCap = q;
					if (q > 0) {
						const cost = actionUpfrontCost(r, {
							kind: "sell",
							instant: !!a.instant,
							qty: q,
							price: a.price,
						});
						remaining -= cost;
						tradeRemaining -= cost;
						if (q !== a.qty && !a.forMaterial) r.sellQtyPlan = q;
					}
				} else if (a.kind !== "cancel") {
					let cost = actionUpfrontCost(r, a);
					while (cost > remaining && freeOneBuyEscrow()) cost = actionUpfrontCost(r, a);
					if (cost <= remaining) remaining -= cost;
					else deniedOf(r).add(stepKey(a));
				}
			}
		}
	}
	// Drop cash-driven cancels whose sell/reprice step did not survive
	// the funding pass, so a cancel is never suggested for nothing.
	for (const r of rows) {
		if (r._cashCancels) {
			const live = buildActions(r).some(
				(a) =>
					a.kind === "sell" ||
					a.kind === "reprice-sell" ||
					a.kind === "reprice-buy",
			);
			if (!live) r._cashCancels = null;
		}
		if (r._cashCancels && !r._cashCancels.size) r._cashCancels = null;
	}
	for (const r of ordered) {
		if (r._unaffordSteps && !r._unaffordSteps.size) r._unaffordSteps = null;
		// Rebuilt fresh on purpose: the tiers above set _buyQtyCap /
		// _sellQtyCap / _unaffordSteps, and buildActions reads those caps
		// to size and drop steps. The list built at the top of this
		// function (before the caps) must not be reused here.
		r.actionText = buildActions(r)
			.map((a) => `${a.text}`)
			.join(" Then: ");
	}
	for (let i = rows.length - 1; i >= 0; i--)
		if (!buildActions(rows[i]).length) rows.splice(i, 1);
}
/* A step needs a new order slot only if it opens a new order: a fresh
   buy, or a sell of held stock with no sell order open yet for it.
   Reprice and cancel steps reuse an order you already have. */
function actionNeedsSlot(r, a) {
	// An instant step fulfils an existing order: it opens no new order,
	// so it needs no free slot.
	if (a.instant) return false;
	if (a.kind === "buy") return true;
	// A placed buy-to-melt opens a new buy order, so it needs a free
	// slot. An instant buy-to-melt fulfills an existing sell order and
	// was already excluded above (a.instant).
	if (a.kind === "reprocess" && a.buyToMelt) return true;
	if (a.kind === "sell") {
		if (a.forMaterial) {
			const mine = a.matTypeId != null && (state.openOrders || []).some((o) => !o.is_buy_order && o.location_id === state.hubId && o.type_id === a.matTypeId);
			return !mine;
		}
		return !r.mySellOrders.length;
	}
	return false;
}
/* Stable key for a new-order step, used by applySlotBudget to grant or
   deny it and to match a replacement cancel with the step that used its
   freed slot after the capital budget runs. */
function slotStepKey(r, a) {
	return (
		r.typeId +
		":" +
		a.kind +
		":" +
		(a.orderId ?? "") +
		(a.matTypeId != null ? ":m" + a.matTypeId : "") +
		(a.instant ? ":i" : "")
	);
}
/* Give your order slots to new placed orders, placed buys first: a
   fresh placed buy wins a slot over a new sell of stock you hold.
   Slots free now are used first. Next, slots freed by cancelling buy
   orders that already must be cancelled (losing or dead) count as
   available, provided the cancel can be done now (no operation delay).
   When those are not enough, the plan may cancel one more existing buy
   order for a new order that is expected to make more ISK/day than that
   order does. The cancel is shown on the existing order's row and the
   new order is granted the freed slot only in the same plan: cancel
   first, then place the new order. Sell orders are never cancelled just
   to free a slot: the game returns the item to your hangar, and the
   freed slot goes to the new order, leaving that stock with no slot to
   relist. Material sell orders never take a slot this way either; they
   use free/freed slots or fall back to an instant sale. Within the same
   kind the best score wins. Rows past the limit lose only their
   new-order steps: a row with a reprice or cancel step stays, a row
   with nothing left is dropped. Rows keep their result in slotGranted
   and _slotDeniedSteps, so the detail view (which calls buildActions
   again) shows the same steps. */
function applySlotBudget(rows) {
	const free = freeOrderSlots();
	if (free == null) return;
	for (const r of rows) {
		r.slotGranted = true;
		r._slotDeniedSteps = null;
		r._slotBudgeted = true;
		r._replacementCancels = null;
	}
	if (!rows.length) return;
	// Existing hub buy orders: split into ones this plan already cancels
	// now (losing/dead buys, which free their slot without a special
	// reason) and profitable-looking ones sorted by what they make per
	// day, cheapest first, as replacement candidates. Only buy orders
	// qualify: cancelling a sell order returns stock to the hangar with
	// no slot left to sell it again.
	const existing = [];
	for (const r of rows) {
		for (const o of r.myBuyOrders || []) {
			const waitMs = operationWaitMs(o);
			const info = buyOrderCancelInfo(r, o);
			const autoCancel = info.loses || isDeadBuyOrder(o);
			existing.push({
				r,
				o,
				isBuy: true,
				autoCancel,
				immediate: waitMs <= 0,
				value: existingOrderIskPerDay(r, o),
			});
		}
	}
	const autoFreed = existing.filter((e) => e.autoCancel && e.immediate).length;
	const totalSlots = orderSlots();
	const openAfterAuto = Math.max(0, state.openOrders.length - autoFreed);
	let available =
		totalSlots == null ? free : Math.max(0, totalSlots - openAfterAuto);
	const victims = existing
		.filter((e) => e.immediate && !e.autoCancel)
		.sort(
			(a, b) =>
				a.value - b.value || (a.o.order_id || 0) - (b.o.order_id || 0),
		);
	for (const e of victims) e.used = false;

	const denied = new Set();
	// Rank every new-order step, best first: placed buys win over new
	// sells (step priority), then best score. Grant the first available
	// slots; for the rest, cancel a lower-ISK/day existing order only
	// when the new row's expected ISK/day is strictly higher.
	const cands = [];
	for (const r of rows) {
		for (const a of buildActions(r, { discoverSlots: true })) {
			if (!actionNeedsSlot(r, a)) continue;
			const slotPrio =
				a.kind === "buy" && !a.instant
					? 0
					: a.kind === "reprocess" && a.buyToMelt && !a.instant
						? 0
						: stepPriority(a);
			cands.push({
				r,
				a,
				key: slotStepKey(r, a),
				prio: slotPrio,
				canReplace: !a.forMaterial,
			});
		}
	}
	cands.sort(
		(x, y) =>
			x.prio - y.prio ||
			(y.r.score != null ? y.r.score : y.r.iskPerDay) -
				(x.r.score != null ? x.r.score : x.r.iskPerDay) ||
			(y.r.profitPerCapital || 0) - (x.r.profitPerCapital || 0) ||
			y.r.iskPerDay - x.r.iskPerDay ||
			y.r.profitUnit - x.r.profitUnit,
	);
	// Free/freed slots go to the best-ranked steps first. For the rest,
	// group by slot priority (placed buys still win over new sells) and
	// take the highest ISK/day first against the cheapest existing order.
	// That maximizes the ISK/day gained from the cancellations: a
	// higher-ISK/day new order never loses its victim to a lower one.
	let next = 0;
	while (available > 0 && next < cands.length) {
		available--;
		next++;
	}
	const byPriority = new Map();
	for (let i = next; i < cands.length; i++) {
		const c = cands[i];
		let group = byPriority.get(c.prio);
		if (!group) byPriority.set(c.prio, (group = []));
		group.push(c);
	}
	for (const prio of [...byPriority.keys()].sort((a, b) => a - b)) {
		const group = byPriority.get(prio).sort(
			(x, y) =>
				(y.r.iskPerDay || 0) - (x.r.iskPerDay || 0) ||
				(y.r.score != null ? y.r.score : y.r.iskPerDay) -
					(x.r.score != null ? x.r.score : x.r.iskPerDay) ||
				(y.r.profitPerCapital || 0) - (x.r.profitPerCapital || 0) ||
				(y.r.profitUnit || 0) - (x.r.profitUnit || 0),
		);
		const replacedRows = new Set();
		for (const c of group) {
			const newValue = c.r.iskPerDay || 0;
			const victim = victims.find((v) => !v.used) || null;
			if (
				!c.canReplace ||
				newValue <= 0 ||
				replacedRows.has(c.r) ||
				!(victim && victim.value < newValue)
			) {
				denied.add(c.key);
				continue;
			}
			victim.used = true;
			replacedRows.add(c.r);
			if (!victim.r._replacementCancels)
				victim.r._replacementCancels = new Map();
			victim.r._replacementCancels.set(victim.o.order_id, {
				newName: c.r.name,
				newTypeId: c.r.typeId,
				newIskPerDay: newValue,
				oldIskPerDay: victim.value,
				targetRow: c.r,
				targetKey: c.key,
			});
		}
	}
	for (const r of rows) {
		// Per-row keys: the same step shape on two rows must not deny
		// each other. slotGranted stays as the row-level flag for the
		// placed-buy gate; the step set decides all other new orders.
		const mine = new Set(
			[...denied].filter((k) => k.startsWith(r.typeId + ":")),
		);
		r._slotDeniedSteps = mine.size ? mine : null;
		const buyDenied = mine.has(r.typeId + ":buy:");
		const meltDenied = [...mine].some((k) =>
			k.startsWith(r.typeId + ":reprocess:"),
		);
		r.slotGranted = !(buyDenied || meltDenied);
		r.actionText = buildActions(r)
			.map((a) => `${a.text}`)
			.join(" Then: ");
	}
	for (let i = rows.length - 1; i >= 0; i--)
		if (!buildActions(rows[i]).length) rows.splice(i, 1);
}
/* The slot budget runs before the wallet budget. If a replacement new
   order is later shrunk to zero or dropped because the wallet cannot
   fund it, its cancel must not stay: cancelling the old order for a new
   order that is no longer in the plan would only lose the old order.
   Check each replacement against the final actions and drop the cancel
   mapping when the target step did not survive. */
function pruneOrphanReplacementCancels(rows) {
	const live = new Set(rows);
	let changed = false;
	for (const r of rows) {
		if (!r._replacementCancels) continue;
		let rowChanged = false;
		for (const [orderId, repl] of [...r._replacementCancels]) {
			const target = repl.targetRow;
			const stillThere =
				live.has(target) &&
				buildActions(target).some(
					(a) =>
						actionNeedsSlot(target, a) &&
						slotStepKey(target, a) === repl.targetKey,
				);
			if (!stillThere) {
				r._replacementCancels.delete(orderId);
				rowChanged = true;
				changed = true;
			}
		}
		if (r._replacementCancels && !r._replacementCancels.size)
			r._replacementCancels = null;
		if (rowChanged)
			r.actionText = buildActions(r)
				.map((a) => `${a.text}`)
				.join(" Then: ");
	}
	if (changed)
		for (let i = rows.length - 1; i >= 0; i--)
			if (!buildActions(rows[i]).length) rows.splice(i, 1);
}
/* The slot budget runs before the wallet budget, so it can grant a slot
   to a new order the wallet then cannot fund, or to a row that ends up
   with no steps at all. That slot is lost: the next new order is denied
   and the plan cancels an existing buy order to free a slot that is
   already free, which is exactly the advice to avoid. Re-run the slot
   budget after the wallet budget (and the orphan-cancel prune) until
   every granted slot is used by a step that is still in the plan. The
   later passes see the quantities and rows the wallet budget left, so
   the candidate list only shrinks and the loop ends after one or two
   passes in practice. */
function reconcileBudgets(rows) {
	for (let pass = 0; pass < 4; pass++) {
		applySlotBudget(rows); // place new orders within free slots, cancelling lower-ISK/day orders when needed
		// New-order steps the slot budget just granted a slot.
		const granted = new Map();
		for (const r of rows) {
			const keys = new Set();
			for (const a of buildActions(r, { discoverSlots: true }))
				if (actionNeedsSlot(r, a)) keys.add(slotStepKey(r, a));
			if (keys.size) granted.set(r, keys);
		}
		applyCapitalBudget(rows); // steps only up to your wallet balance; sell-side steps funded before buy-to-melt and buys
		pruneOrphanReplacementCancels(rows); // keep a cancel only if its replacement order still fits the wallet
		// A granted step the wallet budget dropped (or shrank away) was
		// not really a new order: give its slot to the next candidate
		// instead of cancelling an existing order for it.
		let wasted = false;
		for (const [r, keys] of granted) {
			const live = new Set(
				buildActions(r)
					.filter((a) => actionNeedsSlot(r, a))
					.map((a) => slotStepKey(r, a)),
			);
			for (const k of keys)
				if (!live.has(k)) {
					wasted = true;
					break;
				}
			if (wasted) break;
		}
		if (!wasted) break;
	}
}
/* Operation delay: an order can be changed or cancelled only 5 minutes
   after you place or change it (the in-game "Operation Delay" dialog).
   ESI has no last-modified field, but changing a price resets the
   order's issued date, so issued + 5 minutes is the earliest time the
   game accepts the next change. A blocked reprice/cancel becomes a
   WAIT step that names the intended change and the time left; it costs
   nothing and needs no slot, and it flips to the real step at expiry. */
const OPERATION_DELAY_MS = 5 * 60 * 1000;
function operationWaitMs(o, now = Date.now()) {
	if (!o || !o.issued) return 0;
	const issued = new Date(o.issued).getTime();
	if (!isFinite(issued)) return 0;
	return Math.max(0, issued + OPERATION_DELAY_MS - now);
}
function fmtWait(ms, compact = false) {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const m = Math.floor(totalSec / 60),
		s = totalSec % 60;
	if (compact) return (m ? m + "m " : "") + s + "s";
	const parts = [];
	if (m) parts.push(m + " minute" + (m === 1 ? "" : "s"));
	if (s || !parts.length) parts.push(s + " second" + (s === 1 ? "" : "s"));
	return parts.join(" and ");
}
function waitStep(o, intendedKind, text, waitMs) {
	return {
		kind: "wait",
		intendedKind,
		qty: o.volume_remain,
		from: o.price,
		price: o.price,
		orderId: o.order_id,
		waitMs,
		expiresAt: Date.now() + waitMs,
		text,
	};
}
let delayTimer = 0,
	delayWakeAt = 0;
function scheduleDelayRefresh(expiresAt) {
	if (!expiresAt) return;
	if (delayWakeAt && delayWakeAt <= expiresAt) return; // an earlier wake rebuilds every row
	delayWakeAt = expiresAt;
	clearTimeout(delayTimer);
	delayTimer = setTimeout(
		() => {
			delayTimer = 0;
			delayWakeAt = 0;
			if (state.byType && !state.analyzing) applyFilters();
			else scheduleAnalyze();
		},
		Math.max(250, expiresAt - Date.now() + 250),
	);
}
/* A buy order is dead when it has had no fill for DEAD_ORDER_DAYS.
   Fills are proven from the order itself: volume_total above
   volume_remain means it filled at least once. A dead buy traps
   wallet money and one order slot even when today's price looks
   fine, so buildActions cancels it, which frees its slot for a new
   order. */
const DEAD_ORDER_DAYS = 10;
function isDeadBuyOrder(o) {
	if (!o || !o.is_buy_order) return false;
	if ((o.volume_total | 0) !== (o.volume_remain | 0)) return false; // filled at least once
	return daysOld(o.issued) >= DEAD_ORDER_DAYS;
}
/* Economics of an existing buy order: the same sell/melt test
   buildActions uses to decide a buy order must be cancelled, returned
   with the per-unit net so both callers agree. The broker fee paid when
   the order was placed is sunk: cancelling does not refund it, and
   keeping the order does not pay it again. Compare the future exit
   against the escrow at o.price, which is what cancelling returns. */
function buyOrderCancelInfo(r, o) {
	const escrowPerUnit = o.price;
	const instSellNet =
		r.instantSellPrice != null
			? r.instantSellPrice * (1 - r.fees.salesTax)
			: null;
	const placedSellNet = r.sellKnown
		? r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker)
		: null;
	const net =
		placedSellNet == null && instSellNet == null
			? -Infinity
			: Math.max(
					placedSellNet == null ? -Infinity : placedSellNet,
					instSellNet == null ? -Infinity : instSellNet,
				) - escrowPerUnit;
	const meltNet =
		r.reprocess && r.reprocess.portion === 1
			? r.reprocess.perUnit - escrowPerUnit
			: null; // melt only in full batches; a leftover buy cannot melt
	return {
		escrowPerUnit,
		net,
		meltNet,
		loses: net < 0 && !(meltNet != null && meltNet > 0),
	};
}
/* Expected ISK/day of keeping an existing buy order, used only to decide
   whether cancelling it for a new order frees a slot that earns more.
   The order's buy broker fee was paid when it was placed and cancelling
   does not refund it, so it is sunk and NOT charged again here: keep
   compares the exit net against the escrow at o.price (what cancelling
   returns). The new order's ISK/day includes its own new broker fee, so
   the comparison charges the replacement setup fee once and does not
   double-charge the old order's sunk one. Uses the order's place in the
   buy queue. Zero when the order is not expected to pay. */
function existingOrderIskPerDay(r, o) {
	const F = r.fees;
	const steady = Math.max(0, r.steadyVol != null ? r.steadyVol : r.volDay || 0);
	if (!(steady > 0)) return 0;
	const myIds = new Set(r.myBuyOrders.map((x) => x.order_id));
	const escrowPerUnit = o.price; // old buy broker fee is sunk; cancel returns escrow
	const placedSellNet =
		r.sellKnown && r.sellPriceForMe != null
			? r.sellPriceForMe * (1 - F.salesTax - F.broker)
			: null;
	const instSellNet =
		r.instantSellPrice != null
			? r.instantSellPrice * (1 - F.salesTax)
			: null;
	const bestExit =
		placedSellNet == null && instSellNet == null
			? null
			: Math.max(
					placedSellNet == null ? -Infinity : placedSellNet,
					instSellNet == null ? -Infinity : instSellNet,
				);
	let unitGain = bestExit == null ? -Infinity : bestExit - escrowPerUnit;
	if (r.reprocess && r.reprocess.perUnit > 0) {
		const portion = Math.max(1, r.reprocess.portion || 1);
		if (batchQty(portion, o.volume_remain) > 0)
			unitGain = Math.max(unitGain, r.reprocess.perUnit - escrowPerUnit);
	}
	if (!(unitGain > 0)) return 0;
	const ahead = queueAheadOf(r.book.buys, true, o.price, myIds);
	const afterQueue = Math.max(0, steady - ahead);
	const share = ahead > 0 ? Math.max(afterQueue, steady * 0.25) : steady;
	const qty = Math.min(share, o.volume_remain || 0);
	return unitGain * Math.max(0, qty);
}
/* Text for cancelling an existing buy order only because a new order is
   expected to make more ISK/day, freeing its slot for that order. */
function replacementCancelText(o, repl) {
	const oldPart =
		repl.oldIskPerDay > 0
			? `more than this order's ${fmtIsk(repl.oldIskPerDay)}/day`
			: "while this order is not expected to make a profit";
	return `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units to free one order slot for ${repl.newName}: that new order is expected to make ${fmtIsk(repl.newIskPerDay)}/day after its own broker fee, ${oldPart} (the cancelled order's already-paid broker fee is not refunded). Cancelling returns the escrowed ISK; cancel this first, then place the new order.`;
}
/* Sales for the materials a reprocess step gives back. For each
   material, pick the better net per unit: instant sale to the best
   competitor buy order (sales tax only, no slot, capped by that
   order's volume) or a placed sell order one tick below the lowest
   competitor sell (sales tax plus broker fee; needs a free slot
   unless you already have a sell order for that material, in which
   case the step only joins it). Placed wins ties. A material with
   no usable sale gets no step. Materials the user already holds a
   sell order for join that order only when the step price is that
   order's price; a cheaper competitor sell means no step here (the
   material's own row carries the reprice step). The instant depth
   is the total volume of competitor buy orders at the best price. */
function meltSaleSteps(r, list, slotOk, tradeCap) {
	const out = [];
	const byType = state.byType;
	if (!byType || !list || !list.length) return out;
	const F = r.fees;
	const mySellByType = new Map();
	const myBuyByType = new Map();
	for (const o of state.openOrders || []) {
		if (o.location_id !== state.hubId) continue;
		const tgt = o.is_buy_order ? myBuyByType : mySellByType;
		const arr = tgt.get(o.type_id) || [];
		arr.push(o);
		tgt.set(o.type_id, arr);
	}
	for (const m of list) {
		const matQty = Math.floor(m.qty || 0);
		if (!(matQty > 0)) continue;
		const book = byType.get(m.tid);
		if (!book) continue;
		const mySells = mySellByType.get(m.tid) || [];
		const mySellIds = new Set(mySells.map((o) => o.order_id));
		const myLow = mySells.length ? Math.min(...mySells.map((o) => o.price)) : null;
		const myBuyIdsMat = new Set((myBuyByType.get(m.tid) || []).map((o) => o.order_id));
		const compBuyList = book.buys.filter((o) => !myBuyIdsMat.has(o.order_id));
		const compSellList = book.sells.filter((o) => !mySellIds.has(o.order_id));
		// No material history is loaded per row here, so the junk test
		// uses the spread only. Walk prices, best first, and take the
		// first non-junk price on each side. One junk order at the top
		// of the book must not hide the whole material.
		const buyByPriceM = new Map(), sellByPriceM = new Map();
		for (const o of compBuyList) {
			if (!(o.price > 0) || !(o.volume_remain > 0)) continue;
			buyByPriceM.set(o.price, (buyByPriceM.get(o.price) || 0) + (o.volume_remain || 0));
		}
		for (const o of compSellList) {
			if (!(o.price > 0) || !(o.volume_remain > 0)) continue;
			sellByPriceM.set(o.price, (sellByPriceM.get(o.price) || 0) + (o.volume_remain || 0));
		}
		const buyPricesM = [...buyByPriceM.keys()].sort((a, b) => b - a);
		const sellPricesM = [...sellByPriceM.keys()].sort((a, b) => a - b);
		const rawBestBuyM = buyPricesM.length ? buyPricesM[0] : null;
		const rawBestSellM = sellPricesM.length ? sellPricesM[0] : null;
		const rawSellAskM = (() => {
			for (const pr of sellPricesM) {
				if (rawBestBuyM == null || !sellPriceIsJunk(pr, overbid(rawBestBuyM), null)) return undercut(pr);
			}
			return null;
		})();
		let instPrice = null, instDepth = 0;
		for (const pr of buyPricesM) {
			if (!buyPriceIsJunk(pr, rawSellAskM, null)) { instPrice = pr; instDepth = buyByPriceM.get(pr) || 0; break; }
		}
		let bestCompSell = null;
		for (const pr of sellPricesM) {
			const bidM = instPrice != null ? overbid(instPrice) : rawBestBuyM != null ? overbid(rawBestBuyM) : null;
			if (!sellPriceIsJunk(pr, bidM, null)) { bestCompSell = pr; break; }
		}
		const junkSellMat = rawBestSellM != null && bestCompSell == null;
		const sellAskRaw = bestCompSell != null ? undercut(bestCompSell) : null;
		// Placed sell price: join your own low sell when it is not beaten
		// by a usable competitor sell; otherwise skip (your reprice step
		// on the material row handles it). No own sell: one tick below
		// the lowest usable competitor sell.
		let placedPrice = null;
		let joinsMine = false;
		if (myLow != null) {
			if (bestCompSell == null || junkSellMat || myLow <= sellAskRaw) {
				placedPrice = myLow;
				joinsMine = true;
			}
		} else if (bestCompSell != null && !junkSellMat) {
			placedPrice = sellAskRaw;
		}
		const instNet = instPrice != null ? instPrice * (1 - F.salesTax) : null;
		const placedNet = placedPrice != null ? placedPrice * (1 - F.salesTax - F.broker) : null;
		// A placed sell that pays more still needs a granted slot (or
		// joins your own order). Without one it cannot be shown, so the
		// instant sale must fall back and show for the part the best
		// buy orders take. Before, placed winning on price suppressed
		// the instant step and the slot gate suppressed the placed
		// step, so the material vanished entirely.
		const matSlotKey = `${r.typeId}:sell::m${m.tid}`;
		const slotDeniedMat = r._slotDeniedSteps || null;
		const placedAvailable =
			placedPrice != null &&
			(joinsMine || (slotOk && !(slotDeniedMat && slotDeniedMat.has(matSlotKey))));
		const useInstant =
			instNet != null &&
			instDepth > 0 &&
			(!placedAvailable || placedNet == null || instNet > placedNet);
		if (useInstant) {
			const qty = Math.min(matQty, instDepth);
			if (!(qty > 0)) continue;
			out.push({
				kind: "sell",
				instant: true,
				forMaterial: m.name,
				matTypeId: m.tid,
				qty,
				price: instPrice,
				short: `${m.name} ${fmtNum(qty)} × ${fmtPrice(instPrice)}`,
				text: `Sell ${fmtNum(qty)} ${m.name} from the melt instantly for ${fmtIsk(instPrice)} each (total ${fmtIsk(qty * instPrice)}), to the highest buy order here. No broker fee, no order slot.${placedNet != null && placedAvailable ? ` A placed sell pays ${fmtIsk(placedNet)} per unit after fees; this instant sell pays ${fmtIsk(instNet)} per unit, so it wins.` : placedNet != null ? ` A placed sell pays ${fmtIsk(placedNet)} per unit after fees, but it needs a free order slot you do not have for this material now; this instant sell pays ${fmtIsk(instNet)} per unit.` : ""} Only buy orders at the best price are used; units past their volume stay for a placed sell.`,
			});
		} else if (placedAvailable) {
			let qty = matQty;
			qty = qtyWithinCash(r, "sell", qty, placedPrice, tradeCap);
			if (!(qty > 0)) continue;
			out.push({
				kind: "sell",
				forMaterial: m.name,
				matTypeId: m.tid,
				qty,
				price: placedPrice,
				short: `${m.name} ${fmtNum(qty)} × ${fmtPrice(placedPrice)}`,
				text: joinsMine
					? `Sell ${fmtNum(qty)} ${m.name} from the melt at ${fmtIsk(placedPrice)} each (total ${fmtIsk(qty * placedPrice)}), joining your sell order here for ${m.name}. No new slot needed.`
					: `Sell ${fmtNum(qty)} ${m.name} from the melt for ${fmtIsk(placedPrice)} each (total ${fmtIsk(qty * placedPrice)}), by placing a sell order here. It needs one free order slot. One tick below the lowest sell of ${fmtIsk(bestCompSell)}.`,
			});
		}
		// When the instant sale wins but only covers part of the melt
		// output, and a placed sell is also usable, the remainder still
		// needs a home: add the placed step for the rest.
		if (useInstant && placedAvailable) {
			const rest = matQty - Math.min(matQty, instDepth);
			if (rest > 0) {
				let qty2 = qtyWithinCash(r, "sell", rest, placedPrice, tradeCap);
				if (qty2 > 0)
					out.push({
						kind: "sell",
						forMaterial: m.name,
						matTypeId: m.tid,
						qty: qty2,
						price: placedPrice,
						short: `${m.name} ${fmtNum(qty2)} × ${fmtPrice(placedPrice)} · rest`,
						text: `Sell the other ${fmtNum(qty2)} ${m.name} from the melt for ${fmtIsk(placedPrice)} each (total ${fmtIsk(qty2 * placedPrice)}), placing them after the instant sale above.${myLow != null && joinsMine ? " They join your sell order here." : " It needs one free order slot."}`,
					});
			}
		}
	}
	return out;
}
function buildActions(r, opts) {
	const discoverSlots = !!(opts && opts.discoverSlots);
	/* Only actions the user can perform right now are returned:
	 * - buy: docked + connected, a free order slot, wallet covers the full
	 *   quantity at the target price plus the broker fee, and the flip
	 *   still pays after fees at that price.
	 * - sell: units are already in the hangar at this hub (no sell order yet
	 *   also needs a free slot) and the wallet covers the broker fee.
	 *   Never a future sale of units not yet bought.
	 * - reprice: only for the user's own open orders at this hub, only when
	 *   the order is beaten, and only when the wallet covers the escrow
	 *   top-up (buy) or relist fee it costs now. Cancel: free, always shown.
	 * - wait: the same reprice/cancel, but the order is still inside its
	 *   5-minute operation delay, so the game would refuse it now. Shown
	 *   with the time left instead of as an action you can do now. */
	const steps = [];
	if (!state.hasAuth || state.docked !== true || !state.hubId) return steps;
	const freeSlots = freeOrderSlots() ?? 0;
	// Discovery (buildRows / applySlotBudget) asks what new orders could
	// use a slot, even when all slots are full, so the budget can compare
	// them with existing orders to cancel. After the budget ran, a row's
	// granted/denied steps decide; an unbudgeted call still needs a slot
	// free now.
	const slotGateOpen = discoverSlots || !!r._slotBudgeted || freeSlots > 0;
	// Row-level gate for the placed buy and placed melt buy. Other
	// new orders (placed sells) are granted one by one in
	// applySlotBudget; their denial set is checked at push time.
	const slotOk = slotGateOpen && r.slotGranted !== false;
	// A sell with no sell order open yet is a NEW order: it needs a slot,
	// even if slotGranted was never set (a row built before applySlotBudget).
	const sellNeedsSlot = !r.mySellOrders.length;
	const cap = tradingCapital();
	const tradeCap = tradeCapital(); // new buys/sells: wallet minus the repricing reserve
	const deniedSteps = r._unaffordSteps || null;
	// New orders past the free-slot limit, set by applySlotBudget.
	// The row flag slotGranted still gates the plain and melt placed
	// buys; this set gates every other new-order step (placed sells
	// of held stock and of melt materials).
	const slotDenied = r._slotDeniedSteps || null;
	// Placed held-stock sell: join your own order needs no slot. A new
	// order needs one granted slot for this step (or, before any
	// grant ran, at least one free slot now).
	const sellSlotOk =
		!sellNeedsSlot ||
		(slotDenied == null
			? slotGateOpen
			: !(slotDenied && slotDenied.has(r.typeId + ":sell:")));
	const payableOk = (a) =>
		cap > 0 &&
		actionUpfrontCost(r, a) <= cap &&
		!(deniedSteps && deniedSteps.has(stepKey(a)));

	// Your buy orders: reprice only if beaten; cancel if it loses money
	// on every plan (sell as-is AND buy-to-melt), if it is dead, or when
	// the slot budget picked it to free a slot for a better ISK/day new
	// order. A buy placed for the melt (Synth X-Instinct Booster) can
	// lose on the sell flip yet pay after melting, so a sell-only test
	// told the user to cancel the order the tool itself had just told
	// him to place.
	for (const o of r.myBuyOrders) {
		const { net, loses } = buyOrderCancelInfo(r, o);
		const dead = isDeadBuyOrder(o);
		const waitMs = operationWaitMs(o);
		const repl =
			r._replacementCancels && r._replacementCancels.get(o.order_id);
		if (o.is_buy_order && (loses || dead)) {
			const text = dead && !loses
				? `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units. It has had no fills for ${Math.round(daysOld(o.issued))} days, so it ties up ${fmtIsk(o.price * o.volume_remain)} and one order slot.`
				: !isFinite(net)
					? `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units. No usable sale price is known here, so the melt test decides this cancel.`
					: `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units. Selling at ${fmtIsk(r.sellKnown ? r.sellPriceForMe : null)} would return ${fmtIsk(Math.abs(net))} less per unit than cancelling returns in escrow; the broker fee already paid is not refunded either way.`;
			if (waitMs > 0) {
				scheduleDelayRefresh(Date.now() + waitMs);
				steps.push(
					waitStep(
						o,
						"cancel",
						`${text} You cannot do this yet: the operation delay ends in ${fmtWait(waitMs)}.`,
						waitMs,
					),
				);
			} else {
				steps.push({
					kind: "cancel",
					qty: o.volume_remain,
					price: o.price,
					orderId: o.order_id,
					text,
				});
			}
		} else if (repl) {
			const text = replacementCancelText(o, repl);
			if (waitMs > 0) {
				scheduleDelayRefresh(Date.now() + waitMs);
				steps.push(
					waitStep(
						o,
						"cancel",
						`${text} You cannot do this yet: the operation delay ends in ${fmtWait(waitMs)}.`,
						waitMs,
					),
				);
			} else {
				steps.push({
					kind: "cancel",
					qty: o.volume_remain,
					price: o.price,
					orderId: o.order_id,
					short: `${fmtNum(o.volume_remain)} × ${fmtPrice(o.price)} → frees slot for ${repl.newName}`,
					text,
				});
			}
		} else if (r._cashCancels && r._cashCancels.has(o.order_id)) {
			const cc = r._cashCancels.get(o.order_id);
			const text = `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units to free ${fmtIsk(cc.escrow)} in escrow for placing or repricing sell orders (the broker fee already paid is not refunded). Cancel this first, then place or reprice the sell order.`;
			if (waitMs > 0) {
				scheduleDelayRefresh(Date.now() + waitMs);
				steps.push(
					waitStep(
						o,
						"cancel",
						`${text} You cannot do this yet: the operation delay ends in ${fmtWait(waitMs)}.`,
						waitMs,
					),
				);
			} else {
				steps.push({
					kind: "cancel",
					qty: o.volume_remain,
					price: o.price,
					orderId: o.order_id,
					short: `${fmtNum(o.volume_remain)} × ${fmtPrice(o.price)} → frees ISK for sells`,
					text,
				});
			}
		} else if (
			r.buyTargetExMe != null &&
			o.price < r.buyTargetExMe &&
			!aboveAvg(r, r.buyPriceForMe) &&
			!buyFarBelowAvg(r, r.buyPriceForMe)
		) {
			const st = {
				kind: "reprice-buy",
				qty: o.volume_remain,
				from: o.price,
				price: r.buyPriceForMe,
				orderId: o.order_id,
				text: `Reprice your buy: change ${fmtIsk(o.price)} to ${fmtIsk(r.buyPriceForMe)} for ${fmtNum(o.volume_remain)} units. You are beaten by ${fmtIsk(r.buyTargetExMe)}.`,
			};
			if (waitMs > 0) {
				scheduleDelayRefresh(Date.now() + waitMs);
				steps.push(
					waitStep(
						o,
						"reprice-buy",
						`${st.text} You cannot do this yet: the operation delay ends in ${fmtWait(waitMs)}.`,
						waitMs,
					),
				);
			} else if (payableOk(st)) steps.push(st);
		}
	}

	// Fresh buy: only with a free slot, enough wallet for the minimum (1 unit),
	// decent steady volume (see hasBadVolumeForBuy), and a target price that
	// still pays after fees (one tick above the best
	// competitor buy may not). Stock you already hold at this hub does not
	// block a fresh buy when buying still pays: the held sell/melt step and
	// the buy step can both appear, and you pick what to do with each unit.
	// Fresh buy (placed order) needs a free slot. An instant buy-to-melt
	// (fulfils the lowest sell order) needs no slot, no open-buy block,
	// and no steady volume.
	const instantBuyPrice = r.instantBuyPrice ?? null;
	const instantMeltPays =
		instantBuyPrice != null &&
		instantBuyPrice > 0 &&
		r.reprocess &&
		r.reprocess.instantBuyCost != null &&
		r.reprocess.perUnit - r.reprocess.instantBuyCost > 0 &&
		!r.mySellOrders.length &&
		r.buyQtyPlan > 0;
	const placedBuyOk =
		!hasOpenBuyOrder(r) &&
		!r.mySellOrders.length &&
		slotOk &&
		r.buyQtyPlan > 0 &&
		!r.badVolume;
	// No placed-buy path (no slot, open buy, bad volume): the
	// instant melt can still show. The placed melt cannot, as it is
	// a placed buy. When the placed path exists, the choice below
	// picks between the two sides. A plain instant flip is not offered:
	// buying at the lowest sell and selling one tick below it never pays.
	if (instantMeltPays && !placedBuyOk) {
		// Instant buy-to-melt with no placed-buy path (no free slot, or
		// no placed flip): still showable. Sized by the wallet alone,
		// in whole batches, walking the sell orders cheapest first.
		const rp0 = r.reprocess;
		const meltUnitGain0 = rp0.perUnit - rp0.instantBuyCost;
		let want0 =
			r._buyQtyCap != null
				? Math.min(r.buyQtyPlan, r._buyQtyCap)
				: r.buyQtyPlan;
		// One batch must fit: seed the walk with full batches, then trim
		// to whole batches after (batchQty), so no unit is left unmeltable.
		const portion0 = Math.max(1, rp0.portion || 1);
		const seed0 = r._buyQtyCap != null ? want0 : Math.max(want0, portion0);
		const walk0 = instantBuyLadder(r, rp0.perUnit, tradeCap, seed0, {
			maxPrice: r.avgDay != null ? r.avgDay : undefined,
			minPrice: r.avgDay != null ? r.avgDay / 3 : undefined,
		});
		const qty0 = walk0 ? batchQty(portion0, walk0.qty) : 0;
		const lad0 = walk0 && qty0 > 0 ? instantBuyLadder(r, rp0.perUnit, tradeCap, qty0, {
			maxPrice: r.avgDay != null ? r.avgDay : undefined,
			minPrice: r.avgDay != null ? r.avgDay / 3 : undefined,
		}) : null;
		if (lad0 && lad0.totalGain >= MIN_MELT_GAIN_ISK) {
			const taxTxt0 =
				rp0.taxRate > 0
					? ` Reprocessing tax here: ${fmtPct(rp0.taxRate, 2)} of the melt value (${fmtIsk(rp0.taxPerUnit)} per unit${rp0.taxKnown ? "" : ", estimated from instant buy prices"}).`
					: state.hubIsUpwell
						? ` Player-structure reprocessing tax is set by the owner; assumed 0% here.`
						: "";
			const outTxt0 = rp0.list.map((m) => `${fmNum2(m.qtyPerUnit * qty0)} ${m.name}`).join(", ");
			const lvlTxt0 = lad0.levelsUsed > 1 ? ` Prices paid: ${lad0.picks.map((p) => `${fmtNum(p.qty)} at ${fmtIsk(p.price)}`).join(", ")}.` : "";
			const gainTxt0 = lad0.levelsUsed > 1 ? fmtIsk(lad0.gainPerUnit) : fmtIsk(meltUnitGain0);
			steps.push({
				kind: "reprocess",
				buyToMelt: true,
				instant: true,
				qty: qty0,
				price: lad0.avgPrice,
				instantCost: lad0.cost,
				short: `${fmtNum(qty0)} × ${fmtPrice(lad0.avgPrice)} · +${fmtIsk(lad0.totalGain)} melt${rp0.portion > 1 ? ` · batches of ${fmtNum(rp0.portion)}` : ""}`,
				text: `Buy ${fmtNum(qty0)} instantly for ${fmtIsk(lad0.avgPrice)} each on average (total ${fmtIsk(lad0.cost)}), by taking the cheapest sell orders here first. No broker fee, no order slot.${lvlTxt0} Then reprocess them: you get ${outTxt0}, worth ${fmtIsk(rp0.perUnit * qty0)} when sold instantly to existing buy orders, after sales tax and reprocessing tax, at ${fmtPct(rp0.yieldPct / 100, 0)} yield, ${gainTxt0} more per unit than the instant buy cost.${taxTxt0} (Yield assumes a 50% base: a plain station, or an Upwell structure with no rig counted.)`,
				list: rp0.list.map((m) => ({ ...m, qty: m.qtyPerUnit * qty0 })),
				gain: lad0.totalGain,
			});
			for (const ms of meltSaleSteps(r, steps[steps.length - 1].list, slotOk, tradeCap))
				if (!(slotDenied && slotDenied.has(slotStepKey(r, ms)))) steps.push(ms);
		}
	}
	// Fresh buy: placed buy to melt or placed flip. The instant melt
	// inside this block still needs no slot; it only runs here when a
	// placed path exists, so the block can pick the better side.
	if (placedBuyOk) {
		let qty = r.buyQtyPlan;
		if (r._buyQtyCap != null) qty = Math.min(qty, r._buyQtyCap);
		qty = qtyWithinCash(r, "buy", qty, r.buyPriceForMe, tradeCap);
		// Reprocessing needs full batches. If melt pays, size the buy to
		// whole batches only, so no bought unit is left unmeltable.
		// Melt pays is judged on the instant (lowest sell) cost, and the
		// quantity is re-sized on that price: the placed-buy quantity
		// above used the buy price plus broker fee, which would under-
		// or over-size an instant buy. Plain buy sizing stays as-is.
		// Best melt buy pays (either side, per r.reprocess.gainBuy). The
		// branch below picks instant or placed by true per-unit gain; qty
		// here is the placed batch size and only gates that branch, as
		// the instant branch uses its own ladder quantity.
		const meltPaysEarly =
			r.reprocess &&
			r.reprocess.gainBuy > 0 &&
			r.reprocess.gainBuy * Math.max(1, r.buyQtyPlan || 1) >= MIN_MELT_GAIN_ISK;
		if (meltPaysEarly) {
			let mq =
				r._buyQtyCap != null
					? Math.min(r.buyQtyPlan, r._buyQtyCap)
					: r.buyQtyPlan;
			// Placed batch size (bid plus broker fee). Seed with one batch
			// when no budget cap is set, so a small plan still sizes to a
			// full batch; a set cap (even 0) is never exceeded.
			const portionE = Math.max(1, r.reprocess.portion || 1);
			const seedE = r._buyQtyCap != null ? mq : Math.max(mq, portionE);
			const qPlacedE = qtyWithinCash(r, "buy", seedE, r.buyPriceForMe, tradeCap);
			qty = batchQty(portionE, qPlacedE);
		}
		const placedUnitCost = r.buyPriceForMe * (1 + r.fees.broker);
		const placedSellNet = r.sellKnown && r.sellPriceForMe != null
			? r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker)
			: null;
		const instantSellNetF =
			r.instantSellPrice != null
				? r.instantSellPrice * (1 - r.fees.salesTax)
				: null;
		const bestSellNetF =
			placedSellNet == null && instantSellNetF == null
				? null
				: Math.max(
						placedSellNet == null ? -Infinity : placedSellNet,
						instantSellNetF == null ? -Infinity : instantSellNetF,
					);
		const unitCost = placedUnitCost;
		const unitNet =
			bestSellNetF == null ? -Infinity : bestSellNetF - unitCost;
		const hasSell = r.sellKnown;
		const sellPays = bestSellNetF != null && unitNet > 0;
		const meltPays =
			r.reprocess &&
			r.reprocess.gainBuy > 0 &&
			r.reprocess.gainBuy * Math.max(1, r.buyQtyPlan || 1) >= MIN_MELT_GAIN_ISK; // either buy side pays; the winner is picked below by true gain
		// Ladder walk for the instant melt option in this block. It stops
		// at the first sell price that does not pay, so units never go
		// past the orders that pay. The walk is repeated at the capped
		// quantity in the branch, so the price, total, and gain shown
		// are always true.
		const ladderOpts = {
			maxPrice: r.avgDay != null ? r.avgDay : undefined,
			minPrice: r.avgDay != null ? r.avgDay / 3 : undefined,
		};
		const meltWant = r._buyQtyCap != null ? Math.min(r.buyQtyPlan, r._buyQtyCap) : r.buyQtyPlan;
		const meltWalk = meltPays ? instantBuyLadder(r, r.reprocess.perUnit, tradeCap, r._buyQtyCap != null ? meltWant : Math.max(meltWant, Math.max(1, r.reprocess.portion || 1)), ladderOpts) : null;
		const meltLad = meltWalk ? instantBuyLadder(r, r.reprocess.perUnit, tradeCap, batchQty(r.reprocess.portion, meltWalk.qty), ladderOpts) : null;
		// Placed buy-to-melt: buy at buyPriceForMe plus the broker fee
		// (unitCost), whole batches in qty above. It needs a free slot
		// and the placed-buy blocks (placedBuyOk); the instant melt
		// needs neither. Either side wins only if it pays more per
		// unit; ties go to placed, as with a plain flip.
		const placedMeltUsable = placedBuyOk && qty > 0 && !aboveAvg(r, r.buyPriceForMe) && !buyFarBelowAvg(r, r.buyPriceForMe); // qty>0: a full placed batch fits the wallet; else the instant melt can still win
		const placedMeltGain = meltPays ? r.reprocess.perUnit - unitCost : null;
		const meltInstantUsable = !!(meltLad && meltLad.gainPerUnit > 0);
		const useInstantMelt = meltInstantUsable && (!placedMeltUsable || meltLad.gainPerUnit > placedMeltGain);
		const usePlacedMelt = placedMeltUsable && placedMeltGain > 0 && !useInstantMelt;
		const bestMeltGainUnit = useInstantMelt ? meltLad.gainPerUnit : usePlacedMelt ? placedMeltGain : null;
		const meltTotalGain = useInstantMelt
			? meltLad.totalGain
			: usePlacedMelt
				? placedMeltGain * Math.max(1, qty || 1)
				: 0;
		if (
			bestMeltGainUnit != null &&
			(useInstantMelt || qty > 0) &&
			(!sellPays || bestMeltGainUnit > unitNet) &&
			meltTotalGain >= MIN_MELT_GAIN_ISK
		) {
			// Buy before reprocessing. If selling as-is also pays, the
			// text says so; the buy step stays the comparison, not a
			// second order to place.
			const rp = r.reprocess;
			const meltUnitGain = meltLad ? meltLad.gainPerUnit : placedMeltGain;
			const taxTxt =
				rp.taxRate > 0
					? ` Reprocessing tax here: ${fmtPct(rp.taxRate, 2)} of the melt value (${fmtIsk(rp.taxPerUnit)} per unit${rp.taxKnown ? "" : ", estimated from instant buy prices"}).`
					: state.hubIsUpwell
						? ` Player-structure reprocessing tax is set by the owner; assumed 0% here.`
						: "";
			const outTxt = rp.list
				.map((m) => `${fmNum2(m.qtyPerUnit * (usePlacedMelt ? qty : meltLad.qty))} ${m.name}`)
				.join(", ");
			if (usePlacedMelt) {
				// Placed buy to melt wins: a new buy order at buyPriceForMe.
				// Broker fee is paid on the order; one free slot is needed.
				const tickTxtM = r.buyTargetExMe != null ? " One tick above the best buy of " + fmtIsk(r.bestBuyExMe != null ? r.bestBuyExMe : r.bestBuy) + "." : "";
				const compTxtM = meltLad ? ` An instant buy pays ${fmtIsk(meltLad.gainPerUnit)} per unit; this placed buy pays ${fmtIsk(placedMeltGain)} per unit, so it wins.` : ` No instant buy pays here; this placed buy pays ${fmtIsk(placedMeltGain)} per unit, so it wins.`;
				steps.push({
					kind: "reprocess",
					buyToMelt: true,
					qty,
					price: r.buyPriceForMe,
					short: `${fmtNum(qty)} × ${fmtPrice(r.buyPriceForMe)} · +${fmtIsk(placedMeltGain * qty)} melt${rp.portion > 1 ? ` · batches of ${fmtNum(rp.portion)}` : ""}`,
					text: `Buy ${fmtNum(qty)} for ${fmtIsk(r.buyPriceForMe)} each (total ${fmtIsk(qty * r.buyPriceForMe)} plus the broker fee), by placing a buy order here. It needs one free order slot.${tickTxtM} Then reprocess them: you get ${outTxt}, worth ${fmtIsk(rp.perUnit * qty)} when sold instantly to existing buy orders, after sales tax and reprocessing tax, at ${fmtPct(rp.yieldPct / 100, 0)} yield, ${fmtIsk(placedMeltGain)} more per unit than the placed buy cost${compTxtM}${sellPays ? ` (selling as-is pays ${fmtIsk(unitNet)} per unit)` : hasSell ? `. Selling as-is does not pay here` : `. No sell order for this item here`}.${taxTxt} (Yield assumes a 50% base: a plain station, or an Upwell structure with no rig counted.)`,
					list: rp.list.map((m) => ({ ...m, qty: m.qtyPerUnit * qty })),
					gain: placedMeltGain * qty,
				});
				// No material sell steps for a placed buy-to-melt: its buy
				// order must fill first, so the melt output cannot be obtained
				// or sold now. Result sale steps are listed only for an
				// instant buy-to-melt (the other branch) or for stock already
				// held (the held-melt block below).
			} else {
			qty = meltLad.qty;
			const lvlTxtM = meltLad.levelsUsed > 1 ? ` Prices paid: ${meltLad.picks.map((p) => `${fmtNum(p.qty)} at ${fmtIsk(p.price)}`).join(", ")}.` : "";
			steps.push({
				kind: "reprocess",
				buyToMelt: true,
				instant: true,
				qty,
				price: meltLad.avgPrice,
				instantCost: meltLad.cost,
				short: `${fmtNum(qty)} × ${fmtPrice(meltLad.avgPrice)} · +${fmtIsk(meltLad.totalGain)} melt${rp.portion > 1 ? ` · batches of ${fmtNum(rp.portion)}` : ""}`,
				text: `Buy ${fmtNum(qty)} instantly for ${fmtIsk(meltLad.avgPrice)} each on average (total ${fmtIsk(meltLad.cost)}), by taking the cheapest sell orders here first. No broker fee, no order slot.${lvlTxtM}${placedMeltUsable ? ` A placed buy to melt pays ${fmtIsk(placedMeltGain)} per unit; this instant buy pays ${fmtIsk(meltLad.gainPerUnit)} per unit, so it wins.` : ""} Then reprocess them: you get ${outTxt}, worth ${fmtIsk(rp.perUnit * qty)} when sold instantly to existing buy orders, after sales tax and reprocessing tax, at ${fmtPct(rp.yieldPct / 100, 0)} yield, ${fmtIsk(meltUnitGain)} more per unit than the instant buy cost${sellPays ? ` (selling as-is pays ${fmtIsk(unitNet)} per unit)` : hasSell ? `. Selling as-is does not pay here` : `. No sell order for this item here`}.${taxTxt} (Yield assumes a 50% base: a plain station, or an Upwell structure with no rig counted.)`,
				list: rp.list.map((m) => ({ ...m, qty: m.qtyPerUnit * qty })),
				gain: meltLad.totalGain,
			});
			for (const ms of meltSaleSteps(r, steps[steps.length - 1].list, slotOk, tradeCap))
				if (!(slotDenied && slotDenied.has(slotStepKey(r, ms)))) steps.push(ms);
			}
		} else if (
			qty > 0 &&
			sellPays &&
			!aboveAvg(r, r.buyPriceForMe) &&
			!buyFarBelowAvg(r, r.buyPriceForMe)
		) {
			steps.push({
				kind: "buy",
				qty,
				price: r.buyPriceForMe,
				text: `Buy ${fmtNum(qty)} for ${fmtIsk(r.buyPriceForMe)} each (total ${fmtIsk(qty * r.buyPriceForMe)}).${r.buyTargetExMe != null ? " One tick above the best buy of " + fmtIsk(r.bestBuyExMe != null ? r.bestBuyExMe : r.bestBuy) + "." : ""}`,
			});
		}
	}

	// meltHeld is set below when melting stock you hold beats selling
	// it as-is.
	const meltHeld =
		r.heldHubQty > 0 &&
		!r.mySellOrders.length &&
		r.reprocess &&
		r.reprocess.gainHeld > 0 &&
		batchQty(r.reprocess.portion, r.heldHubQty) > 0; // at least one full batch held
	// When reprocessing pays more, only suggest selling the units that
	// cannot form a full reprocessing batch (the leftovers). Full batches
	// are offered as reprocess only, so the two options never overlap.
	const heldSellQty = meltHeld
		? r.heldHubQty - batchQty(r.reprocess.portion, r.heldHubQty)
		: r.heldHubQty;
	// Sell stock already held here (yours, the corp hangar, or corp
	// deliveries): only when you have no sell order open for this item.
	// If an order is open, it already sells the item; extra held units
	// join it only when the game asks for more. A new sell order also
	// needs a free slot.
	if (heldSellQty > 0 && !r.mySellOrders.length) {
		const placedNetUnit =
			r.sellKnown && r.sellPriceForMe != null
				? r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker)
				: null;
		const instantNetUnit =
			r.instantSellPrice != null
				? r.instantSellPrice * (1 - r.fees.salesTax)
				: null;
		const instantWin =
			instantNetUnit != null &&
			(placedNetUnit == null || instantNetUnit >= placedNetUnit);
		const depth =
			r.instantSellDepth != null
				? Math.min(r.instantSellDepth, heldSellQty)
				: heldSellQty;
		if (instantWin && depth > 0) {
			let qty =
				r._sellQtyCap != null
					? Math.min(heldSellQty, depth, r._sellQtyCap)
					: Math.min(heldSellQty, depth);
			qty = qtyWithinCash(r, "sell-instant", qty, r.instantSellPrice, tradeCap);
			if (qty > 0 && instantNetUnit > 0 && !belowAvg(r, r.instantSellPrice)) {
				const meltTxt =
					meltHeld && heldSellQty === r.heldHubQty
						? ` Or reprocess the full batches below (${fmtNum(batchQty(r.reprocess.portion, r.heldHubQty))} of your ${fmtNum(r.heldHubQty)}) for ${fmtIsk(r.reprocess.gainHeld * batchQty(r.reprocess.portion, r.heldHubQty))} more. Pick one for a given unit.`
						: "";
				steps.push({
					kind: "sell",
					instant: true,
					qty,
					price: r.instantSellPrice,
					text: `Sell ${fmtNum(qty)} you already hold here instantly for ${fmtIsk(r.instantSellPrice)} each (total ${fmtIsk(qty * r.instantSellPrice)}), to the highest buy order here. No broker fee, no order slot. ${placedNetUnit == null ? "No placed sell pays here." : `The placed sell pays ${fmtIsk(placedNetUnit)} per unit; this instant sell pays ${fmtIsk(instantNetUnit)} per unit, so it wins.`} Only buy orders at the best price are used; units past their volume are not sold.${meltTxt}`,
				});
			}
		} else if (r.sellKnown && r.sellPriceForMe != null && sellSlotOk && !(slotDenied && slotDenied.has(slotStepKey(r, { kind: "sell" })))) {
			const netUnit = r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker);
			let qty =
				r._sellQtyCap != null
					? Math.min(heldSellQty, r._sellQtyCap)
					: heldSellQty;
			qty = qtyWithinCash(r, "sell", qty, r.sellPriceForMe, tradeCap);
			if (qty > 0 && netUnit > 0 && !belowAvg(r, r.sellPriceForMe)) {
				steps.push({
					kind: "sell",
					qty,
					price: r.sellPriceForMe,
					text: meltHeld && heldSellQty === r.heldHubQty
						? `Sell ${fmtNum(qty)} you already hold here for ${fmtIsk(r.sellPriceForMe)} each (total ${fmtIsk(qty * r.sellPriceForMe)}), or reprocess the full batches below (${fmtNum(batchQty(r.reprocess.portion, r.heldHubQty))} of your ${fmtNum(r.heldHubQty)}) for ${fmtIsk(r.reprocess.gainHeld * batchQty(r.reprocess.portion, r.heldHubQty))} more. Pick one for a given unit.${r.sellTargetExMe != null ? " One tick below the lowest sell of " + fmtIsk(r.bestSellExMe != null ? r.bestSellExMe : r.sellTargetExMe) + "." : ""}`
						: `Sell ${fmtNum(qty)} you already hold here for ${fmtIsk(r.sellPriceForMe)} each (total ${fmtIsk(qty * r.sellPriceForMe)}).${r.sellTargetExMe != null ? " One tick below the lowest sell of " + fmtIsk(r.bestSellExMe != null ? r.bestSellExMe : r.sellTargetExMe) + "." : ""}`,
				});
			}
		}
	}
	if (meltHeld) {
		const rp = r.reprocess;
		// Only full batches melt. units left over stay for the sell step.
		const qty = batchQty(rp.portion, r.heldHubQty);
		const outTxt = rp.list
			.map((m) => `${fmNum2(m.qtyPerUnit * qty)} ${m.name}`)
			.join(", ");
		const taxTxt =
			rp.taxRate > 0
				? ` Reprocessing tax here: ${fmtPct(rp.taxRate, 2)} of the melt value (${fmtIsk(rp.taxPerUnit)} per unit${rp.taxKnown ? "" : ", estimated from instant buy prices"}).`
				: state.hubIsUpwell
					? ` Player-structure reprocessing tax is set by the owner; assumed 0% here.`
					: "";
		// Only an instant buy-to-melt already lists the material sales that
		// would otherwise be duplicated here. A placed buy-to-melt lists none
		// (its order must fill first), so it must not suppress the held
		// stock's own immediate material sales.
		const hasInstantMelt = steps.some(
			(a) => a.kind === "reprocess" && a.buyToMelt && a.instant,
		);
		if (qty > 0)
			steps.push({
				kind: "reprocess",
				qty,
				price: rp.perUnit,
				short: `+${fmtIsk(rp.gainHeld * qty)} more`,
				text: `Reprocess ${fmtNum(qty)} you hold here${rp.netPerUnit > 0 ? ` instead of selling as-is for ${fmtIsk(rp.netPerUnit)} each` : ""}: you get ${outTxt}, worth ${fmtIsk(rp.perUnit * qty)} when sold instantly to existing buy orders, after sales tax and reprocessing tax, at ${fmtPct(rp.yieldPct / 100, 0)} yield${rp.netPerUnit > 0 ? `, ${fmtIsk(rp.gainHeld)} more per unit than selling as-is` : ""}.${taxTxt} (Yield assumes a 50% base: a plain station, or an Upwell structure with no rig counted.)`,
				list: rp.list.map((m) => ({ ...m, qty: m.qtyPerUnit * qty })),
				gain: rp.gainHeld * qty,
			});
		// If an instant buy-to-melt step already listed material sales, do
		// not list the same materials again for the held units: those sale
		// steps would collide in the slot budget and show duplicate buttons.
		// A placed buy-to-melt adds none, so the held sales still show below
		// it for the stock you can melt now.
		if (qty > 0 && !hasInstantMelt)
			for (const ms of meltSaleSteps(r, steps[steps.length - 1].list, slotOk, tradeCap))
				if (!(slotDenied && slotDenied.has(slotStepKey(r, ms)))) steps.push(ms);
	}
	// Final guard: no placed buy step may survive bad volume or an open
	// buy order for this item, even if a budget pass rebuilt the step.
	// Buy-to-melt is instant (fulfils a sell order now): it needs no
	// steady volume and no buy-order block, so it stays. Selling or
	// melting stock you already hold is not a buy and stays allowed.
	if (r.badVolume || hasOpenBuyOrder(r)) {
		for (let i = steps.length - 1; i >= 0; i--) {
			const a = steps[i];
			if (a.kind === "buy" && !a.instant) steps.splice(i, 1);
			// A placed buy-to-melt is a placed buy: same blocks apply.
			// An instant buy-to-melt fills now and stays.
			if (a.kind === "reprocess" && a.buyToMelt && !a.instant) steps.splice(i, 1);
		}
	}
	for (const o of r.mySellOrders) {
		const waitMs = operationWaitMs(o);
		if (
			r.sellTargetExMe != null &&
			o.price > r.sellTargetExMe &&
			!belowAvg(r, r.sellPriceForMe)
		) {
			const st = {
				kind: "reprice-sell",
				qty: o.volume_remain,
				from: o.price,
				price: r.sellPriceForMe,
				orderId: o.order_id,
				text: `Reprice your sell: change ${fmtIsk(o.price)} to ${fmtIsk(r.sellPriceForMe)} for ${fmtNum(o.volume_remain)} units. ${fmtIsk(r.sellTargetExMe)} is lower than you.`,
			};
			if (waitMs > 0) {
				scheduleDelayRefresh(Date.now() + waitMs);
				steps.push(
					waitStep(
						o,
						"reprice-sell",
						`${st.text} You cannot do this yet: the operation delay ends in ${fmtWait(waitMs)}.`,
						waitMs,
					),
				);
			} else if (payableOk(st)) steps.push(st);
		}
	}
	// Slot guard for every rebuild. A step that opens a new order is
	// shown only if applySlotBudget granted it a free slot (or if the
	// budget never ran, freeOrderSlots still applies: with no slot
	// free, no new order shows). This also covers the rerun-time
	// resurrection in applyCapitalBudget: it rebuilds from caps
	// alone and would otherwise restore plain BUY / placed sells on
	// rows whose slot was denied.
	{
		const deniedSet = r._slotDeniedSteps || null;
		for (let i = steps.length - 1; i >= 0; i--) {
			const a = steps[i];
			if (a.instant) continue;
			if ((a.kind === "buy" || (a.kind === "reprocess" && a.buyToMelt) || a.kind === "sell") && actionNeedsSlot(r, a)) {
				if (deniedSet && deniedSet.has(slotStepKey(r, a))) steps.splice(i, 1);
				else if (!discoverSlots && !r._slotBudgeted && !deniedSet && freeSlots <= 0) steps.splice(i, 1);
			}
		}
	}
	return steps;
}
const ACTION_VERB = {
	buy: "BUY",
	sell: "SELL",
	reprocess: "REPROCESS",
	"reprice-buy": "REPRICE BUY",
	"reprice-sell": "REPRICE SELL",
	cancel: "CANCEL",
	wait: "WAIT",
};
function actionVerb(a) {
	if (a && a.kind === "reprocess" && a.buyToMelt) return a.instant ? "INSTABUY THEN REPROCESS" : "BUY THEN REPROCESS";
	if (a && a.instant && a.kind === "buy") return "INSTABUY";
	if (a && a.instant && a.kind === "sell") return "INSTASELL";
	return ACTION_VERB[a?.kind] || (a?.kind || "").toUpperCase();
}
function actionShort(a) {
	if (!a) return "—";
	if (a.short) return a.short;
	if (a.kind === "wait") return fmtWait(a.waitMs, true);
	const q = a.qty ? fmtNum(a.qty) + " × " : "";
	const p = fmtPrice(a.price);
	if (a.kind === "reprice-buy" || a.kind === "reprice-sell")
		return q + fmtPrice(a.from) + " → " + p;
	return q + p;
}
/* ---------- table ---------- */
const COLS = [
	{ key: "name", label: "Item", sortable: true },
	{ key: "actionText", label: "Do this now", sortable: true },
	{ key: "__act", label: "", sortable: false },
];
function buildHead() {
	const tr = $("theadRow");
	[...tr.children].forEach((th, i) => {
		const c = COLS[i];
		if (!c) return;
		const b = th.querySelector("button");
		if (b) {
			b.textContent =
				c.label +
				(state.sortKey === c.key ? (state.sortDir === 1 ? " ▲" : " ▼") : "");
			b.setAttribute("aria-label", "Sort by " + c.label);
			if (!b.dataset.bound) {
				b.dataset.bound = "1";
				b.onclick = () => {
					if (state.sortKey === c.key)
						state.sortDir = state.sortDir === 1 ? -1 : 1;
					else {
						state.sortKey = c.key;
						state.sortDir = -1;
					}
					state.rows.sort((a, b2) => {
						const av = a[state.sortKey],
							bv = b2[state.sortKey];
						return (
							(av < bv ? -1 : av > bv ? 1 : 0) * (state.sortDir === 1 ? 1 : -1)
						);
					});
					buildHead();
					renderTable();
				};
			}
		} else th.textContent = c.label;
		if (c.sortable && state.sortKey === c.key)
			th.setAttribute(
				"aria-sort",
				state.sortDir === 1 ? "ascending" : "descending",
			);
		else th.removeAttribute("aria-sort");
	});
}
function emptyRow(text) {
	const tr = $("emptyRowTpl").content.firstElementChild.cloneNode(true);
	tr.querySelector("td").textContent = text;
	return tr;
}
function makeActionStep(a, r, mode) {
	const isStatic = a.kind === "wait";
	const line = el(isStatic ? "div" : "button", "actstep " + a.kind + (a.instant ? " instant" : "") + (a.forMaterial ? " mat" : ""));
	if (!isStatic) {
		line.type = "button";
		line.onclick = () => onActionClick(r, a);
	}
	line.appendChild(el("span", "actverb " + a.kind + (a.instant ? " instant" : ""), actionVerb(a)));
	if (mode === "dlg") {
		line.appendChild(document.createTextNode(" " + a.text));
		line.title =
			a.kind === "wait"
				? a.text
				: a.kind === "reprocess"
					? a.text +
						" " +
						(a.buyToMelt
							? "Click to copy the buy price and open the item."
							: "Click to copy what you get back.")
					: "Copy " +
						fmtPriceCopy(a.price) +
						" ISK and open " +
						(a.forMaterial || r.name) +
						" in your in-game market window";
	} else {
		line.appendChild(el("span", "actdetail", actionShort(a)));
		line.title =
			isStatic || a.kind === "reprocess"
				? a.text +
					(a.kind === "reprocess"
						? " — " +
							(a.buyToMelt
								? "Click to copy the buy price and open the item in game."
								: "Click to copy what you get back.")
						: "")
				: a.text +
					" — Copy " +
					fmtPriceCopy(a.price) +
					" ISK and open " +
					(a.forMaterial || r.name) +
					" in your in-game market window";
	}
	line.setAttribute("aria-label", line.title);
	return line;
}
function renderTable() {
	const tb = $("actionsBody");
	tb.replaceChildren();
	// While market history is still loading, show no actions: rows
	// built from stored or partial history would change once the
	// missing history arrives.
	if (state.histPending) {
		$("actionsSub").textContent = "";
		tb.appendChild(emptyRow("Loading market history…"));
		return;
	}
	$("actionsSub").textContent = state.rows.length
		? `— ${state.rows.length} item(s) at ${state.hubName || state.hubId}`
		: "";
	if (!state.rows.length) {
		tb.appendChild(
			emptyRow(
				state.hasAuth && state.docked === true
					? "No action you can do now at this hub: a buy needs a free slot, enough ISK for 1 unit and a price that pays after your fees; a sell needs stock here; a reprice or cancel needs one of your orders here. Nothing is hidden — there is just nothing to do."
					: "No actions to show. Connect with a token and dock at a station or structure — only actions you can perform now are listed.",
			),
		);
		return;
	}
	const frag = document.createDocumentFragment();
	for (const r of state.rows) {
		const tr = $("rowTpl").content.firstElementChild.cloneNode(true);
		const img = tr.querySelector(".itemcell img");
		img.src = `https://images.evetech.net/types/${r.typeId}/icon?size=32`;
		img.onerror = () => {
			img.style.visibility = "hidden";
		};
		tr.querySelector(".nm").textContent = r.name;
		tr.querySelector(".badge.mine").hidden = !r.mine;
		tr.querySelector(".badge.hold").hidden = r.mine || !r.held;
		tr.querySelector(".badge.upwell").hidden = !state.hubIsUpwell;
		tr.querySelector(".badge.stale").hidden = !r.wideSpread;
		tr.querySelector(".badge.thin").hidden = !r.thinProfit;
		tr.querySelector(".badge.slow").hidden = !r.slowStock;
		tr.querySelector(".badge.badvol").hidden = !r.badVolume;
		const myNote = [];
		if (r.myBuyOrders.length)
			myNote.push(
				"your buy " +
					fmtIsk(Math.max(...r.myBuyOrders.map((o) => o.price))) +
					" ×" +
					fmtNum(r.myBuyOrders.reduce((sg, o) => sg + o.volume_remain, 0)),
			);
		if (r.mySellOrders.length)
			myNote.push(
				"your sell " +
					fmtIsk(Math.min(...r.mySellOrders.map((o) => o.price))) +
					" ×" +
					fmtNum(r.mySellOrders.reduce((sg, o) => sg + o.volume_remain, 0)),
			);
		if (r.heldHubQty > 0) myNote.push("in hangar ×" + fmtNum(r.heldHubQty));
		if (r.corpDeliveryQty > 0)
			myNote.push("in corp deliveries ×" + fmtNum(r.corpDeliveryQty));
		tr.querySelector(".itemsub").textContent = myNote.join(" · ");
		const actBox = tr.querySelector(".actsteps");
		for (const a of buildActions(r))
			actBox.appendChild(makeActionStep(a, r, "cell"));
		tr.querySelector(".actbtns .btn").onclick = () => showDetail(r);
		frag.appendChild(tr);
	}
	tb.appendChild(frag);
}

/* Click an action: copy that step's suggested price, then open the item
   in the in-game market window. ESI POST /ui/openwindow/marketdetails/
   needs scope esi-ui.open_window.v1 and a logged-in character; it returns
   204 with no body. Without that scope/login the price is still copied
   and the user is told to open the market in game. */
function fmtPriceCopy(n) {
	return fmtPlain(Number(n) || 0, 2);
}
async function copyText(txt) {
	if (navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(txt);
			return true;
		} catch {
			/* fall through */
		}
	}
	return new Promise((res) => {
		const ta = el("textarea");
		ta.value = txt;
		document.body.appendChild(ta);
		ta.select();
		try {
			document.execCommand("copy");
			res(true);
		} catch {
			res(false);
		}
		ta.remove();
	});
}
async function esiPost(path) {
	if (!state.accessToken || Date.now() > state.expiresAt - 30000)
		await refreshAccess();
	const headers = {}; // Authorization forces one preflight, then cached (see esi())
	if (state.accessToken) headers.Authorization = "Bearer " + state.accessToken;
	const fullUrl =
		ESI +
		path +
		(path.includes("?") ? "&" : "?") +
		"compatibility_date=" +
		COMPAT;
	const r = await trackedFetch(
		fullUrl,
		{ method: "POST", headers },
		"Opening the item in your game…",
	);
	noteRateHeaders(r);
	noteExpires(r, "other");
	if (r.status === 204 || r.ok) return true;
	throw await esiError(r);
}
async function openMarketDetails(typeId) {
	if (!state.hasAuth || !state.accessToken)
		return { ok: false, reason: "no-login" };
	if (
		state.scopes &&
		state.scopes.length &&
		!state.scopes.includes("esi-ui.open_window.v1")
	)
		return { ok: false, reason: "no-scope" };
	try {
		await refreshAccess();
		await esiPost(
			"/ui/openwindow/marketdetails/?type_id=" + encodeURIComponent(typeId),
		);
		return { ok: true };
	} catch (e) {
		return { ok: false, reason: "error", error: e };
	}
}
async function onActionClick(r, a) {
	if (a && a.kind === "wait") {
		toast(a.text, 9000);
		return;
	}
	if (a && a.kind === "reprocess" && !a.buyToMelt) {
		const txt = (a.list || [])
			.map((m) => `${m.name} x${fmNum2(m.qty)}`)
			.join("\n");
		const copied = await copyText(txt);
		toast(
			(copied
				? "Copied what you get back from " + r.name + ": "
				: "You get back: ") +
				txt.split("\n").join(", ") +
				". Sell the materials instantly to existing buy orders at this hub after you melt.",
			9000,
		);
		return;
	}
	// Suggested price for THIS step (buy/sell/reprice/cancel all carry it).
	const price =
		a && a.price != null
			? a.price
			: a && a.kind && a.kind.includes("buy")
				? r.buyBid
				: r.sellKnown
					? r.sellAsk
					: r.bestBuy;
	const copied = await copyText(fmtPriceCopy(price));
	// A melt-sale step is for one material: open that material, and
	// name it in the messages below.
	const clickTypeId = a && a.matTypeId != null ? a.matTypeId : r.typeId;
	const clickName = a && a.forMaterial ? a.forMaterial : r.name;
	const opened = await openMarketDetails(clickTypeId);
	if (opened.ok) {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + clickName + ". "
				: "") +
				"Opened " +
				clickName +
				" in your in-game market window.",
		);
	} else if (opened.reason === "no-scope") {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + clickName + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"To open the market window from here, re-connect with scope esi-ui.open_window.v1. Or open the market in game.",
			9000,
		);
	} else if (opened.reason === "no-login") {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + clickName + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"Connect with a token to open it in your in-game market window.",
			9000,
		);
	} else {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + clickName + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"Could not open the in-game market window (" +
				((opened.error && (opened.error.status || opened.error.message)) ||
					"error") +
				"). Open the market in game.",
			9000,
		);
	}
}

/* ---------- detail panel ---------- */
function showDetail(r) {
	const dlg = $("itemDialog");
	const fees = r.fees;
	const acts = buildActions(r);
	const myOrders = state.openOrders.filter((o) => o.type_id === r.typeId);
	const myHist = state.orderHistory
		.filter((o) => o.type_id === r.typeId)
		.slice(0, 5);
	const mySales = state.transactions
		.filter((t) => t.type_id === r.typeId && !t.is_buy)
		.slice(0, 5);
	const custody = state.assets.filter((a) => a.type_id === r.typeId);
	const corpCustody = (state.corpAssets || []).filter(
		(a) => a.type_id === r.typeId,
	);
	const buyCostUnit = r.buyBid * (1 + fees.broker);
	const sellFeesUnit = r.sellKnown
		? r.sellAsk * (fees.salesTax + fees.broker)
		: null;
	const relistCost = (amt) =>
		Math.max(fees.brokerMinIsk, amt * fees.broker * (1 - fees.relistDiscount));

	const fillBook = (listEl, list, buy) => {
		const sorted = [...list]
			.sort((a, b) => (buy ? b.price - a.price : a.price - b.price))
			.slice(0, 6);
		listEl.replaceChildren();
		if (!sorted.length) {
			listEl.appendChild(el("li", "", "none at this hub"));
			return;
		}
		for (const o of sorted)
			listEl.appendChild(
				el(
					"li",
					"",
					`${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)} (${o.duration}d)`,
				),
			);
	};
	fillBook($("dlgTopBuys"), r.book.buys, true);
	fillBook($("dlgTopSells"), r.book.sells, false);

	// Your position list: create only the <li> items that exist.
	const posList = $("dlgPositionList");
	posList.replaceChildren();
	const addLi = (nodes) => {
		const li = el("li");
		for (const n of nodes)
			li.appendChild(typeof n === "string" ? document.createTextNode(n) : n);
		posList.appendChild(li);
	};
	if (state.hasAuth) {
		$("dlgNotConnected").hidden = true;
		posList.hidden = false;
		if (!myOrders.length) addLi(["No open order of yours on this item."]);
		for (const o of myOrders) {
			const nodes = [
				`${o.is_buy_order ? "BUY" : "SELL"} ${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)} — issued ${o.issued.slice(0, 10)} (${Math.round(daysOld(o.issued))}d ago). Suggested: ${o.is_buy_order ? (aboveAvg(r, r.buyBid) ? "— (above the average price)" : buyFarBelowAvg(r, r.buyBid) ? "— (far below the average price)" : fmtIsk(r.buyBid)) : !r.sellKnown ? (r.junkSell ? "— (only a junk sell order)" : "— (no usable sell order)") : belowAvg(r, r.sellAsk) ? "— (below the average price)" : fmtIsk(r.sellAsk)}.`,
			];
			if (o.is_buy_order && o.price < r.buyBid)
				nodes.push(" ", el("span", "neg", "You're undercut — raise or wait."));
			if (!o.is_buy_order && r.sellKnown && o.price > r.sellAsk)
				nodes.push(
					" ",
					el("span", "neg", "You're overpriced — undercut to win sales."),
				);
			if (operationWaitMs(o) > 0)
				nodes.push(
					" ",
					el(
						"span",
						"neg",
						"Operation delay: you can change or cancel this order in " +
							fmtWait(operationWaitMs(o)) +
							".",
					),
				);
			addLi(nodes);
		}
		for (const o of myHist)
			addLi([
				`History: ${o.is_buy_order ? "BUY" : "SELL"} ${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)}/${fmtNum(o.volume_total)} filled=${o.volume_remain === 0 ? "yes" : "partial"} (${o.issued.slice(0, 10)})`,
			]);
		for (const a of custody)
			addLi([
				`You hold ×${fmtNum(a.quantity)} at location ${a.location_id}${a.location_id === state.hubId ? " (this hub)" : ""}${a.is_singleton ? " (packaged/singleton)" : ""}`,
			]);
		for (const a of corpCustody)
			addLi([
				`Corporation holds ×${fmtNum(a.quantity)} at location ${a.location_id}${a.location_id === state.hubId ? " (this hub)" : ""}${a.location_flag === "CorpDeliveries" ? " (in corporation deliveries)" : ""}${a.location_flag ? " (" + a.location_flag + ")" : ""}${a.is_singleton ? " (packaged/singleton)" : ""}`,
			]);
		for (const t of mySales)
			addLi([
				`Last sale: ${fmtIsk(t.unit_price)} × ${fmtNum(t.quantity)} on ${t.date.slice(0, 10)}`,
			]);
	} else {
		$("dlgNotConnected").hidden = false;
		posList.hidden = true;
	}

	// Header + Do this now
	const icon = $("dlgIcon");
	icon.src = `https://images.evetech.net/types/${r.typeId}/icon?size=64`;
	icon.onerror = () => {
		icon.style.visibility = "hidden";
	};
	icon.onload = () => {
		icon.style.visibility = "";
	};
	$("dlgName").textContent = r.name;
	$("dlgMeta").textContent =
		`type ${r.typeId} · ${state.hubName || String(state.hubId)}${state.hubIsUpwell ? " (Upwell)" : ""}`;
	const actBox = $("dlgActions");
	actBox.replaceChildren();
	for (const a of acts) actBox.appendChild(makeActionStep(a, r, "dlg"));
	$("dlgNoAction").hidden = acts.length > 0;

	const set = (id, text, cls) => {
		const n = $(id);
		n.textContent = text;
		n.className = cls || "";
	};
	set(
		"dlgBestBuy",
		r.junkBuy
			? fmtIsk(r.bestBuy) + " (junk buy order, not used)"
			: fmtIsk(r.bestBuy),
	);
	set(
		"dlgBuyBid",
		aboveAvg(r, r.buyBid)
			? "— (above the average price)"
			: buyFarBelowAvg(r, r.buyBid)
				? "— (far below the average price)"
				: fmtIsk(r.buyBid) +
					((r.instantBuyPrice != null && r.instantBuyPrice < r.buyBid * (1 + fees.broker)) ? " (instant buy here: " + fmtIsk(r.instantBuyPrice) + ", no broker fee)" : ""),
	);
	set(
		"dlgBestSell",
		r.bestSell == null
			? "no sell order"
			: r.junkSell
				? fmtIsk(r.bestSell) + " (junk sell order, not used)"
				: fmtIsk(r.bestSell),
	);
	set(
		"dlgSellAsk",
		!r.sellKnown
			? r.instantSellPrice != null
				? fmtIsk(r.instantSellPrice) + " (instant sell to the best buy)"
				: r.junkSell
					? "— (only a junk sell order)"
					: "no sell order"
			: belowAvg(r, r.sellAsk)
				? (r.instantSellPrice != null ? fmtIsk(r.instantSellPrice) + " (instant sell to the best buy)" : "— (below the average price)")
				: (r.instantSellPrice != null && r.instantSellPrice * (1 - fees.salesTax) >= r.sellAsk * (1 - fees.salesTax - fees.broker) ? fmtIsk(r.instantSellPrice) + " (instant sell to the best buy)" : fmtIsk(r.sellAsk)),
	);
	set("dlgProfitUnit", fmtIsk(r.profitUnit), r.profitUnit >= 0 ? "pos" : "neg");
	set("dlgMargin", fmtPct(r.margin, 2));
	set("dlgVolDay", fmtNum(r.volDay));
	set("dlgIskPerDay", fmtIsk(r.iskPerDay));
	set(
		"dlgProfitAfterReprice",
		r.profitAfterReprice == null
			? "—"
			: fmtIsk(r.profitAfterReprice) + (r.thinProfit ? " (one reprice wipes out the gain)" : ""),
		r.profitAfterReprice != null && r.profitAfterReprice >= 0 ? "pos" : "neg",
	);
	set(
		"dlgDaysToSell",
		isFinite(r.daysToSell) ? fmtNum(Math.ceil(r.daysToSell)) + " day(s)" : "unknown",
	);
	set(
		"dlgSteadyScore",
		fmtPct(r.steadyScore != null ? r.steadyScore : 0, 0) +
			" (steady " +
			fmtNum(r.steadyVol != null ? r.steadyVol : r.volDay) +
			" / day, " +
			fmtNum(r.activeDays30 || 0) +
			" active days of 30)",
	);
	set("dlgCompeting", `${r.buyOrders} buy · ${r.sellOrders} sell`);
	const showMelt = r.reprocess && (r.heldHubQty > 0 || r.reprocess.gainBuy > 0);
	$("dlgMeltRows").hidden = !showMelt;
	if (showMelt) {
		set("dlgMeltYield", fmtPct(r.reprocess.yieldPct / 100, 1));
		set("dlgMeltPerUnit", fmtIsk(r.reprocess.perUnit));
		set(
			"dlgMeltTax",
			r.reprocess.taxRate > 0
				? `${fmtIsk(r.reprocess.taxPerUnit)} (${fmtPct(r.reprocess.taxRate, 2)}${r.reprocess.taxKnown ? "" : ", from instant buy prices"})`
				: state.hubIsUpwell
					? "owner-set; assumed 0%"
					: fmtIsk(0),
		);
		set(
			"dlgMeltNet",
			r.reprocess.netPerUnit == null
				? "no sell order"
				: fmtIsk(r.reprocess.netPerUnit),
		);
		set(
			"dlgMeltGainHeld",
			fmtIsk(r.reprocess.gainHeld),
			r.reprocess.gainHeld >= 0 ? "pos" : "neg",
		);
		set(
			"dlgMeltGainBuy",
			r.reprocess.gainBuy == null
				? "—"
				: fmtIsk(r.reprocess.gainBuy) +
					(r.reprocess.bestMeltInstant ? " (instant buy)" : " (placed buy)"),
			r.reprocess.gainBuy == null
				? ""
				: r.reprocess.gainBuy >= 0
					? "pos"
					: "neg",
		);
	}

	set("dlgBrokerFee", `${fmtPct(fees.broker, 2)} (BR ${fees.brLvl})`);
	set("dlgSalesTax", `${fmtPct(fees.salesTax, 2)} (Accounting ${fees.accLvl})`);
	set("dlgBuyCost", fmtIsk(buyCostUnit));
	set("dlgSellFees", fmtIsk(sellFeesUnit));
	$("dlgRelistLabel").textContent =
		`Relist a ${!r.sellKnown ? "—" : fmtIsk(r.sellAsk) + " order"}`;
	set(
		"dlgRelist",
		`≈ ${!r.sellKnown ? "no sell order" : belowAvg(r, r.sellAsk) ? "— (below the average price)" : fmtIsk(relistCost(r.sellAsk))} (−${fmtPct(fees.relistDiscount, 0)} relist discount, ABR ${fees.abrLvl})`,
	);
	set("dlgBreakEven", fmtIsk(buyCostUnit / (1 - fees.salesTax - fees.broker)));
	$("dlgFeeNote").textContent =
		`Broker fee is paid when an order is created/modified; sales tax on sale. Upwell: 0.5% SCC + owner % (assumed total ${fmtPct(fees.broker, 2)} here).`;
	set("dlgAvgPrice", fmtIsk(r.avgDay));
	set(
		"dlgTrend",
		r.trend > 0 ? "rising ▲" : r.trend < 0 ? "falling ▼" : "flat ●",
	);

	drawSpark($("spark"), r.hist);
	if (!r.hist.length && state.regionId) {
		const cv = $("spark"),
			typeId = r.typeId,
			regionId = state.regionId;
		loadChartPoints(regionId, typeId).then((pts) => {
			if (pts.length && cv.isConnected) drawSpark(cv, pts);
		});
	}
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	else if (typeof dlg.showModal !== "function") dlg.setAttribute("open", "");
}
/* Load one item's chart points on demand (they are not saved; see the
   history store comment). Used by the detail dialog only. */
async function loadChartPoints(regionId, typeId) {
	try {
		const rows = await esi(
			"/markets/" + regionId + "/history/?type_id=" + typeId,
		);
		return compactHistory(rows || [])
			.slice(-30)
			.map((x) => [x.date, x.average, x.volume]);
	} catch {
		return [];
	}
}
function drawSpark(cv, hist) {
	if (!cv || !hist?.length) {
		if (cv) {
			const c = cv.getContext("2d");
			c.fillStyle = "#93a5c4";
			c.font = "24px sans-serif";
			c.fillText("no history data", 16, 40);
		}
		return;
	}
	const dpr = Math.min(2, window.devicePixelRatio || 1);
	const w = cv.clientWidth || 640,
		h = 110;
	cv.width = w * dpr;
	cv.height = h * dpr;
	const c = cv.getContext("2d");
	c.scale(dpr, dpr);
	const pts = Array.isArray(hist[0])
		? hist.map((a) => ({ x: a[0], y: a[1] || 0, v: a[2] || 0 }))
		: hist
				.slice(-30)
				.map((x) => ({ x: x.date, y: x.average || 0, v: x.volume || 0 }));
	const ys = pts.map((p) => p.y),
		min = Math.min(...ys),
		max = Math.max(...ys),
		span = max - min || 1;
	const X = (i) => 34 + (i / Math.max(1, pts.length - 1)) * (w - 44);
	const Y = (v) => 8 + (1 - (v - min) / span) * (h - 30);
	c.strokeStyle = "#35c5ff";
	c.lineWidth = 2;
	c.beginPath();
	pts.forEach((p, i) => (i ? c.lineTo(X(i), Y(p.y)) : c.moveTo(X(i), Y(p.y))));
	c.stroke();
	c.lineTo(X(pts.length - 1), h - 14);
	c.lineTo(X(0), h - 14);
	c.closePath();
	c.fillStyle = "rgba(53,197,255,.15)";
	c.fill();
	c.fillStyle = "#93a5c4";
	c.font = "11px ui-monospace,monospace";
	c.fillText(fmtIsk(max), 2, 16);
	c.fillText(fmtIsk(min), 2, h - 8);
	c.fillText(pts[0].x.slice(5), X(0), h - 2);
	c.fillText(pts[pts.length - 1].x.slice(5), X(pts.length - 1) - 36, h - 2);
}

/* ---------- wiring ---------- */
function bind() {
	document.querySelectorAll("[data-show]").forEach((b) =>
		b.addEventListener("click", () => {
			const inp = $(b.dataset.show);
			inp.type = inp.type === "password" ? "text" : "password";
			b.textContent = inp.type === "password" ? "Show" : "Hide";
		}),
	);
	$("tokenForm").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const msg = $("tokenMsg");
		msg.textContent = "";
		msg.className = "msg";
		const btn = $("connectBtn");
		btn.disabled = true;
		btn.textContent = "Connecting…";
		const refresh = $("refreshToken").value.trim();
		const clientId = $("clientId").value.trim();
		if (!refresh || !clientId) {
			msg.className = "msg err";
			msg.textContent =
				"Connect failed: paste your token and your Client ID. Both are required.";
			btn.disabled = false;
			btn.textContent = "Connect";
			return;
		}
		try {
			await connectWithRefreshToken(refresh, clientId);
			const { failed, hubChanged } = await loadCharacterData();
			// resolve names for assets/orders so tables read nicely
			await resolveNames(
				[
					...state.openOrders.map((o) => o.type_id),
					...state.assets.map((a) => a.type_id),
					...(state.corpAssets || []).map((a) => a.type_id),
					state.hubId,
				],
				(done, total) =>
					progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
			);
			updateSessionUI();
			if (
				hubChanged ||
				state.marketKey !== state.hubId + ":" + state.regionId
			) {
				state.marketKey = "";
				scheduleAnalyze();
			} else if (state.byType) applyFilters();
			else scheduleAnalyze();
			msg.textContent =
				`Connected as ${state.charName}.` +
				(failed.length ? " Some data failed to load." : "");
			setStatus(
				`Connected as ${state.charName} — market reloads automatically; all actions are shown, buy-to-melt first.`,
				"ok",
			);
			toast("Connected as " + state.charName + ". Fees personalised.");
		} catch (e) {
			msg.className = "msg err";
			msg.textContent = "Connect failed: " + e.message;
			toast("Connect failed: " + e.message, 9000);
		} finally {
			btn.disabled = false;
			btn.textContent = "Connect";
		}
	});
	$("forgetBtn").addEventListener("click", forgetSession);
}

/* restore remembered session (refresh token only, if user opted in) */
async function restoreSession() {
	let saved = null;
	try {
		saved = JSON.parse(localStorage.getItem(LS_KEY) || "null");
	} catch {
		/* */
	}
	if (!saved?.refreshToken) return;
	try {
		state.refreshToken = saved.refreshToken;
		state.clientId = saved.clientId || "";
		$("clientId").value = state.clientId;
		await refreshAccess(true);
		const { failed, hubChanged } = await loadCharacterData();
		await resolveNames(
			[
				...state.openOrders.map((o) => o.type_id),
				...state.assets.map((a) => a.type_id),
				...(state.corpAssets || []).map((a) => a.type_id),
				state.hubId,
			],
			(done, total) =>
				progress(total ? done / total : 1, `Item names: ${done}/${total}…`),
		);
		updateSessionUI();
		{
			const hc = hubChanged;
			if (hc || state.marketKey !== state.hubId + ":" + state.regionId) {
				state.marketKey = "";
				scheduleAnalyze();
			} else if (state.byType) applyFilters();
			else scheduleAnalyze();
		}
		toast(
			"Restored session as " +
				state.charName +
				(failed.length ? " (some endpoints failed)" : "") +
				".",
		);
	} catch (e) {
		$("tokenMsg").className = "msg err";
		$("tokenMsg").textContent =
			"Saved token no longer works (" +
			e.message +
			"). Paste a fresh one above.";
		try {
			localStorage.removeItem(LS_KEY);
		} catch {
			/* */
		}
		state.refreshToken = null;
	}
}

/* Delay wake (the end of an order's 5-minute operation delay): if an
   ESI clock is due by then, refresh for real first. Rebuilding from
   the loaded data alone kept the old price on screen when the market
   book was already due for a new load. */
function wakeDueRefreshes() {
	if (refreshInFlight || state.analyzing) return false;
	const now = Date.now();
	for (const t of dueAtByGroup.values())
		if (now >= t) {
			autoRefreshTick();
			return true;
		}
	return false;
}
/* The tab came back (or the window got focus again after the game):
   refresh what is due now, flip a finished operation delay, and
   otherwise re-arm the timer. Before, a finished delay ended the
   handler early, so data that had become due while the tab was
   hidden waited for a later timer tick. */
function onTabShown() {
	if (document.hidden || !autoRefreshWanted) return;
	if (wakeDueRefreshes()) return;
	if (
		delayWakeAt &&
		Date.now() >= delayWakeAt &&
		state.byType &&
		!state.analyzing
	) {
		clearTimeout(delayTimer);
		delayTimer = 0;
		delayWakeAt = 0;
		applyFilters();
		return;
	}
	scheduleAutoRefresh();
}
document.addEventListener("visibilitychange", onTabShown);
document.addEventListener("focus", onTabShown);

document.addEventListener("DOMContentLoaded", () => {
	buildHead();
	bind();
	updateHubUI();
	setStatus(
		"Connect with a token: the tool uses your current station or structure as the hub. There is no hub picker.",
	);
	restoreSession();
});
