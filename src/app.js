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
	histMap: new Map(),
	marketKey: "",
	analyzing: false,
	sortKey: "iskPerDay",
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
const fmtIsk = (n) =>
	n == null || !isFinite(n)
		? "—"
		: Math.round(n).toLocaleString("en-US") + " ISK";
const fmtNum = (n) =>
	n == null || !isFinite(n) ? "—" : Math.round(n).toLocaleString("en-US");
const fmtPct = (n, d = 1) =>
	n == null || !isFinite(n) ? "—" : (n * 100).toFixed(d) + "%";
const esc = (s) =>
	String(s ?? "").replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			],
	);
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
function renderProgressBar() {
	const b = $("progressBar");
	if (!b) return;
	const busy = netFlights > 0 || retryHolds > 0;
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
	renderProgressBar();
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
	if (path.includes("/markets/") && path.includes("/history/"))
		return "Loading market history…";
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
	if (fullUrl && !paginateAll)
		esiCache.set(fullUrl, {
			etag: r.headers.get("ETag"),
			expiresAt: expiresOf(r),
			data,
		});
	if (!paginateAll) return data;
	const pages = parseInt(r.headers.get("X-Pages") || "1", 10);
	if (pages <= 1) return data;
	const out = [...data];
	for (let p = 2; p <= pages; p++) {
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
		out.push(...pageData);
	}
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
	noteExpiryAt(expiresOf(r), kind);
}
function noteExpiryAt(t, kind) {
	if (t > 0 && kind && kind !== "other") {
		const cur = dueAtByGroup.get(kind);
		if (cur == null || t < cur) dueAtByGroup.set(kind, t);
		updateRefreshPill();
		scheduleAutoRefresh();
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
		await loadCorporationWallets(state.corpId);
		await loadCorporationAssets(state.corpId);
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
	const hist = await fetchHistory(state.regionId, candIds, (done, total) =>
		progress(
			total ? done / total : 1,
			"Market history: " + done + "/" + total + "…",
		),
	);
	for (const [tid, h] of hist) state.histMap.set(tid, h);
	state.rows = buildRows(state.byType, state.histMap);
	renderTable();
	$("exportBtn").disabled = !state.rows.length;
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
		for (const g of ["char", "corp", "structure", "market", "history"].filter(
			(x) => due.includes(x),
		)) {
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
			renderProgressBar(); // keep the bar up during the wait, when no request is in flight
			try {
				await sleep(waitMs);
			} finally {
				retryHolds--;
				renderProgressBar();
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
   A burst is only allowed when no data is on screen yet (first load) and the
   remaining tokens cover the burst plus a reserve. Refreshes run one request
   at a time; they never burst. */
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
/* Has this data set loaded before? Each burst site tracks its own set, so
   the first connect can still burst character data, then market data.
   Once a set is loaded, later runs are refreshes and never burst. */
let charDataLoaded = false,
	marketDataLoaded = false;
function hasLoadedData(kind) {
	return kind === "market" ? marketDataLoaded : charDataLoaded;
}
function lowOnTokens() {
	const rem = rateRemainingNow();
	return rem != null && rem <= BURST_RESERVE_TOKENS;
}
/* Concurrency for a burst of requests: the full burst only on a first load
   with tokens to spare; 1 (sequential) otherwise. A 2xx costs 2 tokens, so
   the burst needs 2 * conc tokens on top of the reserve. Unknown remaining
   (no header seen yet) allows the first-load burst. */
function burstConcurrency(maxConc, kind) {
	if (hasLoadedData(kind)) return 1;
	if (Date.now() < esiLimitedUntil) return 1;
	if (esiErrorRemain <= 20 && Date.now() < esiErrorResetAt) return 1;
	const rem = rateRemainingNow();
	if (rem != null && rem < BURST_RESERVE_TOKENS + maxConc * 2) return 1;
	return maxConc;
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
			toast(
				"Corporation assets unavailable: " + (e.message || e.status),
				7000,
			);
		state.corpAssetsError =
			e.status === 403
				? "forbidden (needs Director role and esi-assets.read_corporation_assets.v1)"
				: e.message || "failed to load";
		state.corpAssets = null;
		return null;
	}
}
/* All units of a type that count for the sell steps: your items plus
   corp items at this hub. Delivery units are counted apart only so
   the table can say where they are; the sell steps include them. */
function heldQtyAtHub(tid) {
	let mine = 0,
		corpHangar = 0,
		corpDeliveries = 0;
	for (const a of state.assets || [])
		if (a.type_id === tid && a.location_id === state.hubId)
			mine += a.quantity || 0;
	for (const a of state.corpAssets || []) {
		if (a.type_id !== tid || a.location_id !== state.hubId) continue;
		if (a.location_flag === "CorpDeliveries")
			corpDeliveries += a.quantity || 0;
		else corpHangar += a.quantity || 0;
	}
	return { mine, corpHangar, corpDeliveries };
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
		// paginate the same way.
		() => esi(`/characters/${id}/orders/`, { auth: true, paginateAll: true }),
		() => esi(`/characters/${id}/orders/history/`, { auth: true }),
		() => esi(`/characters/${id}/assets/`, { auth: true, paginateAll: true }),
		() => esi(`/characters/${id}/standings/`, { auth: true }),
		() => esi(`/characters/${id}/wallet/transactions/`, { auth: true }),
		() => esi(`/characters/${id}/location/`, { auth: true }),
	];
	// Burst all 9 only on first connect; a refresh fetches them one at a time.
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
	await loadCorporationWallets(state.corpId);
	await loadCorporationAssets(state.corpId);
	const sk = grab(skillsRes, "skills", { skills: [] });
	state.skills = {};
	for (const s of sk.skills || []) state.skills[s.skill_id] = s;
	state.wallet = grab(wallet, "wallet", null);
	state.openOrders = grab(open, "open orders", []);
	state.orderHistory = grab(hist, "order history", []);
	state.assets = grab(assets, "assets", []);
	const st = grab(standings, "standings", []);
	state.standings = { corp: {}, faction: {} };
	for (const s of st || []) {
		if (s.standing_type === "corp")
			state.standings.corp[s.standing_owner_id] = s.standing;
		if (s.standing_type === "faction")
			state.standings.faction[s.standing_owner_id] = s.standing;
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
	charDataLoaded = true; // a refresh from now on never bursts character requests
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
			(del ? ` (${fmtNum(del)} in deliveries)` : "") +
			" (counted for sells)";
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
		`broker ${fmtPct(f.broker, 2)} · sales tax ${fmtPct(f.salesTax, 2)} · relist −${fmtPct(f.relistDiscount, 0)}`;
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
	charDataLoaded = false;
	marketDataLoaded = false;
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
async function resolveNames(ids, onProgress) {
	// /universe/names only takes 32-bit IDs; larger IDs (structures) are
	// named by their detail endpoints instead (see structureInfo).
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
	// Pages burst 3 at a time only on a first load; a refresh pages sequentially.
	const conc = burstConcurrency(3, "market");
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
	const DAY = 86400000,
		now = Date.now();
	const rows = (h || []).filter(
		(d) => d && d.average > 0 && !isNaN(Date.parse(d.date)),
	);
	const inWin = (days) =>
		rows.filter((d) => now - Date.parse(d.date + "T00:00:00Z") <= days * DAY);
	const last30 = inWin(30);
	const vol30 = last30.reduce((a, d) => a + (d.volume || 0), 0);
	const vw30 =
		vol30 > 0
			? last30.reduce((a, d) => a + d.average * (d.volume || 0), 0) / vol30
			: null;
	const last90 = inWin(90);
	const refMedian = medianOf(
		(last90.length ? last90 : rows).map((d) => d.average),
	);
	return {
		volDay: vol30 / 30,
		avgDay: vw30 != null ? vw30 : refMedian,
		refMedian,
	};
}
/* A wide spread is information, not a reason to hide a row. Flag it in
   the table, but keep the row. Extreme = lowest sell is >3x the best buy
   AND far from prices that actually traded recently (median daily
   average, last 90 days). One odd sell order (Strange Matter Component
   Z-167: a single 1,000,000,000 ISK sell vs a 100,000 ISK buy and
   ~50,000 ISK trades) would present as a ~900M ISK/unit profit, so the
   row gets a "wide spread" badge instead of being cut. */
function isExtremeSpread(buyBid, sellAsk, refMedian) {
	if (!(buyBid > 0) || !(sellAsk > 0)) return false;
	if (sellAsk / buyBid <= 3) return false;
	if (refMedian && sellAsk <= 3 * refMedian && buyBid >= refMedian / 3)
		return false;
	return true;
}
/* No margin, volume, ISK/day, spread or capital cut is made. Every item
   with an action you can do now is listed, sells first (a sell frees
   capital for future trades), then best ISK/day (the default sort) —
   except for your free order slots: only as many new orders are
   suggested as you have free slots, and a new sell wins a slot over a
   fresh buy (see applySlotBudget). Reprice and cancel steps need no
   new slot, so they are always shown. */
function renderListInfo(count) {
	const t = $("autoFilterText");
	if (!t) return;
	if (!count) {
		t.textContent = "";
		return;
	}
	const free = freeOrderSlots();
	const slotText =
		free == null
			? ""
			: ` New sell orders win free slots over new buys; ${free} free slot${free === 1 ? "" : "s"} in all.`;
	t.textContent = `All ${count} item(s) with an action you can do now within your free slots and your wallet. Order: sells first (they free capital for future trades), then best ISK/day. Buys use only the wallet left after sells.${slotText}`;
}
function prefilterCandidates(byType) {
	const fees = feesFor(state.hubIsUpwell);
	const qX = ($("fSearch")?.value || "").toLowerCase();
	const myHubTypes = new Set(
		state.openOrders
			.filter((o) => o.location_id === state.hubId)
			.map((o) => o.type_id),
	);
	const heldHubTypes = heldTypeIdsAtHub();
	const cand = [];
	for (const [tid, book] of byType) {
		const name = state.names.get(tid) || "Type " + tid;
		if (qX && !name.toLowerCase().includes(qX) && String(tid) !== qX) continue;
		const bestBuy = bestOf(book.buys, true),
			bestSell = bestOf(book.sells, false);
		if (bestBuy == null || bestSell == null) continue;
		const buyBid = overbid(bestBuy),
			sellAsk = undercut(bestSell);
		const buyCost = buyBid * (1 + fees.broker);
		const profitUnit = sellAsk * (1 - fees.salesTax - fees.broker) - buyCost;
		const mineOrHeld = myHubTypes.has(tid) || heldHubTypes.has(tid);
		// Not a profit test: a row you hold or have an order on can still have
		// a sell, reprice or cancel action even when the fresh-buy flip does
		// not pay. Only a row with neither a paying flip nor your own
		// stock/order here can have no action at all, so only that one is
		// left out of the (expensive) history fetch. buildRows still decides
		// with buildActions() whether a row is shown.
		if (profitUnit <= 0 && !mineOrHeld) continue;
		cand.push({ tid, profitUnit, prio: mineOrHeld ? 1 : 0 });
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
async function fetchHistory(regionId, typeIds, onProgress) {
	const CONC = burstConcurrency(4, "market"); // burst only before market data first loads; refreshes go one by one
	const out = new Map(),
		todo = [];
	const now = Date.now();
	for (const tid of typeIds) {
		const c = state.histCache.get(tid);
		const fromMap = state.histMap.get(tid);
		if (c && c.regionId === regionId && now < c.until) out.set(tid, c.data);
		else if (fromMap && fromMap.length && !(c && c.regionId === regionId))
			out.set(tid, fromMap); // no expiry record: keep this session's data. An expired record falls through and refetches
		else if (!todo.includes(tid)) todo.push(tid);
	}
	let done = 0,
		limited = false;
	const total = todo.length;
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
				state.histCache.set(tid, {
					regionId,
					until: esiCacheExpiryFor(hp) || nextHistoryExpiry(),
					data: h,
				});
				out.set(tid, h);
				break;
			} catch (e) {
				if (e.status === 420) {
					limited = true;
					break;
				}
				if (e.status === 404) {
					out.set(tid, []);
					state.histCache.set(tid, {
						regionId,
						until: nextHistoryExpiry(),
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
		if (onProgress) onProgress(Math.min(done, total), total);
	});
	if (limited)
		toast(
			"ESI rate limit near (X-Ratelimit-Remaining / error limit / HTTP 420) — stopped history fetches for this run. Wait for tokens to refill and re-run; cached history will be reused.",
			10000,
		);
	return out;
}
async function analyze() {
	if (state.analyzing) return;
	state.analyzing = true;
	try {
		readHubControls();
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
			freshHub,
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
		const candIds = [
			...new Set([...prefilterCandidates(byType), ...heldTypeIds(byType)]),
		];
		progress(
			0.72,
			"Fetching 30-day market history for " +
				candIds.length +
				" candidate(s) (volume/day)…",
		);
		const hist = await fetchHistory(state.regionId, candIds, (done, total) =>
			progress(
				0.72 + 0.16 * (total ? done / total : 1),
				"Market history: " + done + "/" + total + "…",
			),
		);
		marketDataLoaded = true; // history was fetched against empty market data: this run counts as loaded, so the next one will not burst
		for (const [tid, h] of hist) state.histMap.set(tid, h);
		state.byType = byType;
		progress(0.9, "Building fee-accurate actions…");
		state.rows = buildRows(byType, state.histMap);
		progress(0.97, "Rendering…");
		renderTable();
		$("exportBtn").disabled = !state.rows.length;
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
	}
}
/* Rebuild the table from already-loaded market data, so a search
   change shows at once with no re-download. Only history for newly
   matching items (not fetched yet) is requested, then the table
   rebuilds again. */
let histFetchSeq = 0;
async function applyFilters() {
	if (!state.byType) {
		scheduleAnalyze();
		return;
	}
	state.rows = buildRows(state.byType, state.histMap);
	renderTable();
	$("exportBtn").disabled = !state.rows.length;
	if (state.hasAuth) updateSessionUI();
	if (state.analyzing) return;
	const wanted = new Set([
		...prefilterCandidates(state.byType),
		...heldTypeIds(state.byType),
	]);
	const missing = [...wanted].filter((tid) => !state.histMap.has(tid));
	if (!missing.length) return;
	const seq = ++histFetchSeq,
		byType = state.byType;
	const hist = await fetchHistory(state.regionId, missing, (done, total) =>
		progress(
			0.72 + 0.16 * (total ? done / total : 1),
			"Market history: " + done + "/" + total + "…",
		),
	);
	if (seq !== histFetchSeq || state.byType !== byType) return; // superseded by a newer change
	progress(0.9, "Building fee-accurate actions…");
	for (const [tid, h] of hist) state.histMap.set(tid, h);
	state.rows = buildRows(state.byType, state.histMap);
	renderTable();
	$("exportBtn").disabled = !state.rows.length;
	progress(1, "Done.");
	const doneSeq = progSeq;
	setTimeout(() => {
		if (progSeq === doneSeq) progress(null);
	}, 1200);
}
let analyzeTimer = 0;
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
function buildRows(byType, hist) {
	if (!state.hasAuth || state.docked !== true) return []; // no connected character docked here: no action you can perform
	const fees = feesFor(state.hubIsUpwell);
	const capPool = state.hasAuth ? tradingCapital() : 0;
	const q = ($("fSearch")?.value || "").toLowerCase();
	const myOpenTypes = new Set(state.openOrders.map((o) => o.type_id));
	const rows = [];
	for (const [tid, book] of byType) {
		const name = state.names.get(tid) || "Type " + tid;
		if (q && !name.toLowerCase().includes(q) && String(tid) !== q) continue;
		const bestBuy = bestOf(book.buys, true);
		const bestSell = bestOf(book.sells, false);
		if (bestBuy == null || bestSell == null) continue;
		const buyBid = overbid(bestBuy); // beat the top buy by a tick
		const sellAsk = undercut(bestSell); // beat the lowest sell by a tick
		// Round-trip economics for 1 unit: buy at buyBid (pay broker on buy order), sell at sellAsk (sales tax + broker on sell order? broker is paid on order creation)
		const buyCost = buyBid * (1 + fees.broker);
		const sellNet = sellAsk * (1 - fees.salesTax - fees.broker);
		const profitUnit = sellNet - buyCost;
		const margin = buyBid > 0 ? profitUnit / buyCost : 0;
		const h = hist.get(tid) || [];
		const hs = histStats(h);
		const volDay = hs.volDay;
		const avgDay = hs.avgDay != null ? hs.avgDay : (bestBuy + bestSell) / 2;
		const trend = trendOf(h);
		const competition = book.buys.length + book.sells.length;
		const capital = buyCost * Math.max(1, Math.min(volDay || 1, 50));
		const mine = myOpenTypes.has(tid);
		const held = state.hasAuth && state.myTypes.has(tid);
		// --- actual-action data: your orders/stock at this hub, and the price
		//     you must beat is the best competitor price (not your own order) ---
		const myBuyOrders = state.hasAuth
			? state.openOrders.filter(
					(o) =>
						o.type_id === tid &&
						o.is_buy_order &&
						o.location_id === state.hubId,
				)
			: [];
		const mySellOrders = state.hasAuth
			? state.openOrders.filter(
					(o) =>
						o.type_id === tid &&
						!o.is_buy_order &&
						o.location_id === state.hubId,
				)
			: [];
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
		const sellTargetExMe = bestSellExMe != null ? undercut(bestSellExMe) : null;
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
			myLowSell == null
				? (sellTargetExMe ?? sellAsk)
				: sellTargetExMe == null
					? myLowSell
					: Math.min(myLowSell, sellTargetExMe);
		const heldParts = state.hasAuth
			? heldQtyAtHub(tid)
			: { mine: 0, corpHangar: 0, corpDeliveries: 0 };
		// Units you can list: your items, corp hangar items, and corp
		// delivery items here. The trader moves delivery items himself.
		const heldHubQty =
			heldParts.mine + heldParts.corpHangar + heldParts.corpDeliveries;
		const corpDeliveryQty = heldParts.corpDeliveries;
		// Buy quantity for the flip step: one day's volume, capped at 50 units
		// (same cap as the Capital column), and capped by what the wallet can pay.
		let buyQtyPlan =
			volDay > 0 ? Math.max(1, Math.min(50, Math.round(volDay))) : 1;
		if (capPool > 0 && buyCost > 0)
			buyQtyPlan = Math.min(buyQtyPlan, Math.floor(capPool / buyCost)); // 0 = cannot afford even 1 unit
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
			avgDay,
			trend,
			competition,
			capital,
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
			hist: h,
			myBuyOrders,
			mySellOrders,
			heldHubQty,
			corpDeliveryQty,
			buyPriceForMe,
			sellPriceForMe,
			buyTargetExMe,
			sellTargetExMe,
			buyQtyPlan,
			sellQtyPlan,
			bestBuyExMe,
			bestSellExMe,
			wideSpread: false,
			iskPerDay: profitUnit * volDay,
			actionText: "", // filled just below, once the row exists
		};
		row.actionText = buildActions(row)
			.map((a) => `${a.text}`)
			.join(" Then: ");
		row.wideSpread = isExtremeSpread(buyBid, sellAsk, hs.refMedian); // flagged, not hidden
		// No margin floor, no spread cut, no capital-per-item cut: a row is
		// dropped only when buildActions() finds no step you can do now for
		// it (a buy must pay after your fees and be affordable for 1 unit,
		// a sell needs stock here, a reprice/cancel needs your own order).
		if (!buildActions(row).length) continue; // only actions you can actually perform now
		rows.push(row);
	}
	applySlotBudget(rows); // new orders only up to your free slots, sells first
	applyCapitalBudget(rows); // steps only up to your wallet balance, sells then buys
	// Default order is sell first, then best ISK/day: selling frees capital
	// for future trades, and the user can still re-sort by any column.
	const ranks = new Map(rows.map((r) => [r, rowStepRank(r)]));
	rows.sort((a, b) => {
		const av = a[state.sortKey],
			bv = b[state.sortKey];
		const keyCmp =
			(av < bv ? -1 : av > bv ? 1 : 0) * (state.sortDir === 1 ? 1 : -1);
		if (state.sortKey === "iskPerDay")
			return (
				ranks.get(a) - ranks.get(b) || keyCmp || b.profitUnit - a.profitUnit
			);
		return keyCmp || ranks.get(a) - ranks.get(b) || b.iskPerDay - a.iskPerDay;
	});
	renderListInfo(rows.length);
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
/* Average price = the 30-day volume-weighted average from market history
   (histStats.avgDay). Never suggest a buy above it or a sell below it.
   No history (avgDay null) means no guard: nothing is blocked. */
function aboveAvg(r, price) {
	return r.avgDay != null && price > r.avgDay;
}
function belowAvg(r, price) {
	return r.avgDay != null && price < r.avgDay;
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
function actionUpfrontCost(r, a) {
	const F = r.fees;
	if (a.kind === "buy")
		return (
			a.qty * a.price + Math.max(F.brokerMinIsk, a.qty * a.price * F.broker)
		);
	if (a.kind === "sell")
		return Math.max(F.brokerMinIsk, a.qty * a.price * F.broker);
	if (a.kind === "reprice-buy")
		return (
			Math.max(0, (a.price - a.from) * a.qty) + relistFee(F, a.qty * a.price)
		);
	if (a.kind === "reprice-sell") return relistFee(F, a.qty * a.price);
	return 0; // cancel
}
function stepKey(a) {
	return a.kind + ":" + (a.orderId ?? "");
}
/* Largest quantity (down from qty) whose fee fits the cash given. */
function qtyWithinCash(r, kind, qty, price, cash) {
	let q = qty;
	while (q > 0 && actionUpfrontCost(r, { kind, qty: q, price }) > cash) q--;
	return q;
}
/* Sell first, buy last: a sell (or a reprice that helps a sell order
   sell, or a cancel that frees locked escrow) brings capital back for
   future trades, so it must never lose a free slot or wallet money to
   a fresh buy. Lower priority number = do it earlier. A WAIT step
   ranks by the step it is waiting to become. */
const STEP_PRIORITY = {
	sell: 0,
	"reprice-sell": 1,
	cancel: 2,
	"reprice-buy": 3,
	buy: 4,
};
function stepPriority(a) {
	const k = a.kind === "wait" ? a.intendedKind : a.kind;
	return STEP_PRIORITY[k] ?? 3;
}
/* Best (earliest) step priority a row offers now; 5 when it offers none. */
function rowStepRank(r) {
	const steps = buildActions(r);
	if (!steps.length) return 5;
	return Math.min(...steps.map(stepPriority));
}
function sellFirstCmp(a, b, ranks) {
	const ra = ranks ? ranks.get(a) : rowStepRank(a);
	const rb = ranks ? ranks.get(b) : rowStepRank(b);
	return ra - rb || b.iskPerDay - a.iskPerDay || b.profitUnit - a.profitUnit;
}
/* Split your wallet over the steps, sells first — the same rule
   as applySlotBudget. A buy or sell that does not fully fit shrinks to
   the units that fit (0 drops the step). A reprice that does not fit
   is dropped. Cancel steps are free and always stay. The result is
   kept on the row (_buyQtyCap, _sellQtyCap, _unaffordSteps), so the
   detail view and copy button show the same steps. */
function applyCapitalBudget(rows) {
	let remaining = tradingCapital();
	const ranks = new Map(rows.map((r) => [r, rowStepRank(r)]));
	const ordered = [...rows].sort((a, b) => sellFirstCmp(a, b, ranks));
	for (const r of ordered) {
		r._buyQtyCap = null;
		r._sellQtyCap = null;
		r._unaffordSteps = null;
	}
	const deniedOf = (r) => {
		if (!r._unaffordSteps) r._unaffordSteps = new Set();
		return r._unaffordSteps;
	};
	// Pass 1 (tiers 0-2): cash-freeing steps — sells, sell reprices and
	// cancels — across every row before any step that spends capital.
	// Pass 2 (tiers 3-4): buy reprices, then fresh buys, sized only with
	// the wallet left after pass 1. Sale money is NOT credited early:
	// it reaches the wallet only when the item actually sells, so a buy
	// is never sized on money you do not have yet.
	for (const tier of [0, 1, 2, 3, 4]) {
		for (const r of ordered) {
			const rawSteps = buildActions(r).filter(
				(a) => stepPriority(a) === tier && a.kind !== "wait",
			);
			for (const a of rawSteps) {
				if (a.kind === "buy") {
					const q = qtyWithinCash(r, "buy", a.qty, a.price, remaining);
					r._buyQtyCap = q;
					if (q > 0) {
						remaining -= actionUpfrontCost(r, {
							kind: "buy",
							qty: q,
							price: a.price,
						});
						if (q !== a.qty) r.buyQtyPlan = q;
					}
				} else if (a.kind === "sell") {
					const q = qtyWithinCash(r, "sell", a.qty, a.price, remaining);
					r._sellQtyCap = q;
					if (q > 0) {
						remaining -= actionUpfrontCost(r, {
							kind: "sell",
							qty: q,
							price: a.price,
						});
						if (q !== a.qty) r.sellQtyPlan = q;
					}
				} else if (a.kind !== "cancel") {
					const cost = actionUpfrontCost(r, a);
					if (cost <= remaining) remaining -= cost;
					else deniedOf(r).add(stepKey(a));
				}
			}
		}
	}
	for (const r of ordered) {
		if (r._unaffordSteps && !r._unaffordSteps.size) r._unaffordSteps = null;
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
	if (a.kind === "buy") return true;
	if (a.kind === "sell") return !r.mySellOrders.length;
	return false;
}
/* Give your free slots to new orders, sells first: a new sell order
   turns stock you already hold into wallet money for future trades,
   so it wins a slot over any fresh buy. Within the same kind the best
   ISK/day wins. Rows past the limit lose only their new-order steps:
   a row with a reprice or cancel step stays, a row with nothing left
   is dropped. Rows keep their result in slotGranted, so the detail
   view and the copy button (which call buildActions again) show the
   same steps. */
function applySlotBudget(rows) {
	const free = freeOrderSlots();
	if (free == null) return;
	const needing = rows.filter((r) =>
		buildActions(r).some((a) => actionNeedsSlot(r, a)),
	);
	const slotRank = new Map(
		needing.map((r) => [
			r,
			Math.min(
				...buildActions(r)
					.filter((a) => actionNeedsSlot(r, a))
					.map(stepPriority),
			),
		]),
	);
	needing.sort(
		(a, b) =>
			slotRank.get(a) - slotRank.get(b) ||
			b.iskPerDay - a.iskPerDay ||
			b.profitUnit - a.profitUnit,
	);
	needing.forEach((r, i) => {
		r.slotGranted = i < free;
	});
	for (const r of needing) {
		if (r.slotGranted) continue;
		r.actionText = buildActions(r)
			.map((a) => `${a.text}`)
			.join(" Then: ");
	}
	for (let i = rows.length - 1; i >= 0; i--)
		if (!buildActions(rows[i]).length) rows.splice(i, 1);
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
function buildActions(r) {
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
	const slotOk = freeSlots > 0 && r.slotGranted !== false;
	// A sell with no sell order open yet is a NEW order: it needs a slot,
	// even if slotGranted was never set (a row built before applySlotBudget).
	const sellNeedsSlot = !r.mySellOrders.length;
	const sellSlotOk = !sellNeedsSlot || slotOk;
	const cap = tradingCapital();
	const deniedSteps = r._unaffordSteps || null;
	const payableOk = (a) =>
		cap > 0 &&
		actionUpfrontCost(r, a) <= cap &&
		!(deniedSteps && deniedSteps.has(stepKey(a)));

	// Your buy orders: reprice only if beaten; cancel only if it loses money.
	for (const o of r.myBuyOrders) {
		const net =
			r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker) -
			o.price * (1 + r.fees.broker);
		const waitMs = operationWaitMs(o);
		if (o.is_buy_order && net < 0) {
			const text = `Cancel your buy at ${fmtIsk(o.price)} for ${fmtNum(o.volume_remain)} units. You would lose ${fmtIsk(Math.abs(net))} per unit at the sell price of ${fmtIsk(r.sellPriceForMe)}.`;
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
		} else if (
			r.buyTargetExMe != null &&
			o.price < r.buyTargetExMe &&
			!aboveAvg(r, r.buyPriceForMe)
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
	// and a target price that still pays after fees (one tick above the best
	// competitor buy may not). Never when you already hold units at this hub:
	// the sell step below is the action for stock in the hangar, and showing
	// BUY too would ask for a second slot and a second purchase of an item
	// you already have.
	if (
		!r.myBuyOrders.length &&
		!r.mySellOrders.length &&
		r.heldHubQty <= 0 &&
		slotOk &&
		r.buyQtyPlan > 0
	) {
		const unitCost = r.buyPriceForMe * (1 + r.fees.broker);
		const unitNet =
			r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker) - unitCost;
		// Quantity the wallet can pay for in full now (price + broker fee),
		// also held down by the shared-wallet split in applyCapitalBudget.
		let qty =
			r._buyQtyCap != null
				? Math.min(r.buyQtyPlan, r._buyQtyCap)
				: r.buyQtyPlan;
		qty = qtyWithinCash(r, "buy", qty, r.buyPriceForMe, cap);
		if (qty > 0 && unitNet > 0 && !aboveAvg(r, r.buyPriceForMe)) {
			steps.push({
				kind: "buy",
				qty,
				price: r.buyPriceForMe,
				text: `Buy ${fmtNum(qty)} for ${fmtIsk(r.buyPriceForMe)} each (total ${fmtIsk(qty * r.buyPriceForMe)}).${r.buyTargetExMe != null ? " One tick above the best buy of " + fmtIsk(r.bestBuyExMe != null ? r.bestBuyExMe : r.bestBuy) + "." : ""}`,
			});
		}
	}

	// Sell stock already held here (yours, the corp hangar, or corp
	// deliveries): only when you have no sell order open for this item.
	// If an order is open, it already sells the item; extra held units
	// join it only when the game asks for more. A new sell order also
	// needs a free slot.
	if (r.heldHubQty > 0 && !r.mySellOrders.length && sellSlotOk) {
		const netUnit = r.sellPriceForMe * (1 - r.fees.salesTax - r.fees.broker);
		// Units whose broker fee the wallet can pay now, also held down by
		// the shared-wallet split in applyCapitalBudget.
		let qty =
			r._sellQtyCap != null
				? Math.min(r.heldHubQty, r._sellQtyCap)
				: r.heldHubQty;
		qty = qtyWithinCash(r, "sell", qty, r.sellPriceForMe, cap);
		if (qty > 0 && netUnit > 0 && !belowAvg(r, r.sellPriceForMe)) {
			steps.push({
				kind: "sell",
				qty,
				price: r.sellPriceForMe,
				text: `Sell ${fmtNum(qty)} you already hold here for ${fmtIsk(r.sellPriceForMe)} each (total ${fmtIsk(qty * r.sellPriceForMe)}).${r.sellTargetExMe != null ? " One tick below the lowest sell of " + fmtIsk(r.bestSellExMe != null ? r.bestSellExMe : r.sellTargetExMe) + "." : ""}`,
			});
		}
	}
	for (const o of r.mySellOrders) {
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
			const waitMs = operationWaitMs(o);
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
	return steps;
}
const ACTION_VERB = {
	buy: "BUY",
	sell: "SELL",
	"reprice-buy": "REPRICE BUY",
	"reprice-sell": "REPRICE SELL",
	cancel: "CANCEL",
	wait: "WAIT",
};
function actionShort(a) {
	if (!a) return "—";
	if (a.short) return a.short;
	if (a.kind === "wait") return fmtWait(a.waitMs, true);
	const q = a.qty ? fmtNum(a.qty) + " × " : "";
	const p = fmtPriceCopy(a.price);
	if (a.kind === "reprice-buy" || a.kind === "reprice-sell")
		return q + fmtNum(a.from) + " → " + p;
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
	tr.innerHTML = "";
	for (const c of COLS) {
		const th = el("th", c.num ? "num" : "");
		th.scope = "col";
		if (c.sortable) {
			const b = el(
				"button",
				"",
				c.label +
					(state.sortKey === c.key ? (state.sortDir === 1 ? " ▲" : " ▼") : ""),
			);
			b.type = "button";
			b.setAttribute("aria-label", "Sort by " + c.label);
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
			th.appendChild(b);
		} else th.textContent = c.label;
		if (state.sortKey === c.key)
			th.setAttribute(
				"aria-sort",
				state.sortDir === 1 ? "ascending" : "descending",
			);
		tr.appendChild(th);
	}
}
function renderTable() {
	const tb = $("actionsBody");
	tb.innerHTML = "";
	$("actionsSub").textContent = state.rows.length
		? `— ${state.rows.length} item(s) at ${state.hubName || state.hubId}`
		: "";
	if (!state.rows.length) {
		const tr = el("tr");
		const td = el(
			"td",
			"empty",
			state.hasAuth && state.docked === true
				? "No action you can do now at this hub: a buy needs a free slot, enough ISK for 1 unit and a price that pays after your fees; a sell needs stock here; a reprice or cancel needs one of your orders here. Nothing is hidden — there is just nothing to do."
				: "No actions to show. Connect with a token and dock at a station or structure — only actions you can perform now are listed.",
		);
		td.colSpan = 3;
		tr.appendChild(td);
		tb.appendChild(tr);
		return;
	}
	const frag = document.createDocumentFragment();
	for (const r of state.rows) {
		const tr = el("tr");
		const item = el("td", "itemcol");
		const wrap = el("div", "itemcell");
		const img = el("img");
		img.loading = "lazy";
		img.alt = "";
		img.src = `https://images.evetech.net/types/${r.typeId}/icon?size=32`;
		img.onerror = () => {
			img.style.visibility = "hidden";
		};
		wrap.appendChild(img);
		const nm = el("div");
		nm.innerHTML = `<span class="nm"></span> `;
		nm.querySelector(".nm").textContent = r.name;
		if (r.mine) nm.appendChild(el("span", "badge mine", "your order"));
		else if (r.held) nm.appendChild(el("span", "badge", "you hold"));
		if (state.hubIsUpwell) nm.appendChild(el("span", "badge upwell", "upwell"));
		if (r.wideSpread) nm.appendChild(el("span", "badge stale", "wide spread"));
		wrap.appendChild(nm);
		item.appendChild(wrap);
		const sub = el("div", "itemsub");
		const myNote = [];
		if (r.myBuyOrders.length)
			myNote.push(
				"your buy " +
					fmtIsk(Math.max(...r.myBuyOrders.map((o) => o.price))) +
					" ×" +
					fmtNum(r.myBuyOrders.reduce((s, o) => s + o.volume_remain, 0)),
			);
		if (r.mySellOrders.length)
			myNote.push(
				"your sell " +
					fmtIsk(Math.min(...r.mySellOrders.map((o) => o.price))) +
					" ×" +
					fmtNum(r.mySellOrders.reduce((s, o) => s + o.volume_remain, 0)),
			);
		if (r.heldHubQty > 0) myNote.push("in hangar ×" + fmtNum(r.heldHubQty));
		if (r.corpDeliveryQty > 0)
			myNote.push(
				"in corp deliveries ×" + fmtNum(r.corpDeliveryQty),
			);
		sub.textContent = myNote.join(" · ");
		item.appendChild(sub);
		tr.appendChild(item);
		const actsSteps = buildActions(r);
		const actTd = el("td", "doaction");
		const actBox = el("div", "actsteps");
		actsSteps.forEach((a) => {
			const isStatic = a.kind === "wait";
			const line = el(
				isStatic ? "div" : "button",
				"actstep " + a.kind,
			);
			if (!isStatic) line.type = "button";
			const short = actionShort(a);
			line.title =
				isStatic
					? a.text
					: a.text +
						" — Copy " +
						fmtPriceCopy(a.price) +
						" ISK and open " +
						r.name +
						" in your in-game market window";
			line.setAttribute("aria-label", line.title);
			if (!isStatic) line.onclick = () => onActionClick(r, a);
			const verb = el(
				"span",
				"actverb " + a.kind,
				ACTION_VERB[a.kind] || a.kind.toUpperCase(),
			);
			const detail = el("span", "actdetail", short);
			line.appendChild(verb);
			line.appendChild(detail);
			actBox.appendChild(line);
		});
		actTd.appendChild(actBox);
		tr.appendChild(actTd);
		const atd = el("td", "rowact");
		const acts = el("div", "actbtns");
		const mk = (label, fn, title) => {
			const b = el("button", "btn mini", label);
			b.type = "button";
			b.title = title || label;
			b.onclick = () => fn(r);
			acts.appendChild(b);
			return b;
		};
		mk("Details", () => showDetail(r));
		mk(
			"Copy",
			() => copyPrices(r),
			"Copy the buy/sell/reprice steps to clipboard",
		);
		atd.appendChild(acts);
		tr.appendChild(atd);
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
	return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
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
	// Suggested price for THIS step (buy/sell/reprice/cancel all carry it).
	const price =
		a && a.price != null
			? a.price
			: a && a.kind && a.kind.includes("buy")
				? r.buyBid
				: r.sellAsk;
	const copied = await copyText(fmtPriceCopy(price));
	const opened = await openMarketDetails(r.typeId);
	if (opened.ok) {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + r.name + ". "
				: "") +
				"Opened " +
				r.name +
				" in your in-game market window.",
		);
	} else if (opened.reason === "no-scope") {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + r.name + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"To open the market window from here, re-connect with scope esi-ui.open_window.v1. Or open the market in game.",
			9000,
		);
	} else if (opened.reason === "no-login") {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + r.name + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"Connect with a token to open it in your in-game market window.",
			9000,
		);
	} else {
		toast(
			(copied
				? "Copied " + fmtPriceCopy(price) + " ISK for " + r.name + ". "
				: "Price: " + fmtPriceCopy(price) + " ISK. ") +
				"Could not open the in-game market window (" +
				((opened.error && (opened.error.status || opened.error.message)) ||
					"error") +
				"). Open the market in game.",
			9000,
		);
	}
}

function copyPrices(r) {
	const acts = buildActions(r);
	if (!acts.length) {
		toast("No action you can perform right now for " + r.name + ".");
		return;
	}
	const stepsTxt = acts
		.map(
			(a, i) =>
				`${i + 1}. ${ACTION_VERB[a.kind] || a.kind.toUpperCase()}: ${a.text}`,
		)
		.join("\n");
	const txt = `${r.name} (${r.typeId}) @ ${state.hubName || state.hubId}\nDo this:\n${stepsTxt}\nEst. profit/unit after fees: ${Math.round(r.profitUnit).toLocaleString("en-US")} ISK (${fmtPct(r.margin, 1)}) · vol/day ${fmtNum(r.volDay)}`;
	const done = () => toast("Copied actions for " + r.name);
	if (navigator.clipboard?.writeText)
		navigator.clipboard
			.writeText(txt)
			.then(done)
			.catch(() => fallbackCopy(txt, done));
	else fallbackCopy(txt, done);
}
function fallbackCopy(txt, done) {
	const ta = el("textarea");
	ta.value = txt;
	document.body.appendChild(ta);
	ta.select();
	try {
		document.execCommand("copy");
		done();
	} catch {
		toast(txt, 9000);
	}
	ta.remove();
}

/* ---------- detail panel ---------- */
function showDetail(r) {
	const dlg = $("itemDialog"),
		body = $("dlgBody");
	const fees = r.fees;
	const myOrders = state.openOrders.filter((o) => o.type_id === r.typeId);
	const myHist = state.orderHistory
		.filter((o) => o.type_id === r.typeId)
		.slice(0, 5);
	const mySales = state.transactions
		.filter((t) => t.type_id === r.typeId && !t.is_buy)
		.slice(0, 5);
	const custody = state.assets.filter((a) => a.type_id === r.typeId);
	const corpCustody = (state.corpAssets || []).filter((a) => a.type_id === r.typeId);
	const buyCostUnit = r.buyBid * (1 + fees.broker);
	const sellFeesUnit = r.sellAsk * (fees.salesTax + fees.broker);
	const relistCost = (amt) =>
		Math.max(fees.brokerMinIsk, amt * fees.broker * (1 - fees.relistDiscount));
	const bookHtml = (list, buy) => {
		const sorted = [...list]
			.sort((a, b) => (buy ? b.price - a.price : a.price - b.price))
			.slice(0, 6);
		if (!sorted.length) return "<li>none at this hub</li>";
		return sorted
			.map(
				(o) =>
					`<li>${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)} (${o.duration}d)</li>`,
			)
			.join("");
	};
	let myHtml =
		"<p class='muted'>Not connected — connect to see your orders for this item.</p>";
	if (state.hasAuth) {
		myHtml =
			"<ul class='minilist'>" +
			(myOrders.length
				? myOrders
						.map(
							(o) =>
								`<li>${o.is_buy_order ? "BUY" : "SELL"} ${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)} — issued ${esc(o.issued.slice(0, 10))} (${Math.round(daysOld(o.issued))}d ago). Suggested: ${o.is_buy_order ? (aboveAvg(r, r.buyBid) ? "— (above the average price)" : fmtIsk(r.buyBid)) : belowAvg(r, r.sellAsk) ? "— (below the average price)" : fmtIsk(r.sellAsk)}.${o.is_buy_order && o.price < r.buyBid ? " <span class='neg'>You're undercut — raise or wait.</span>" : ""}${!o.is_buy_order && o.price > r.sellAsk ? " <span class='neg'>You're overpriced — undercut to win sales.</span>" : ""}${operationWaitMs(o) > 0 ? " <span class='neg'>Operation delay: you can change or cancel this order in " + fmtWait(operationWaitMs(o)) + ".</span>" : ""}</li>`,
						)
						.join("")
				: "<li>No open order of yours on this item.</li>") +
			(myHist.length
				? myHist
						.map(
							(o) =>
								`<li>History: ${o.is_buy_order ? "BUY" : "SELL"} ${fmtIsk(o.price)} × ${fmtNum(o.volume_remain)}/${fmtNum(o.volume_total)} filled=${o.volume_remain === 0 ? "yes" : "partial"} (${esc(o.issued.slice(0, 10))})</li>`,
						)
						.join("")
				: "") +
			(custody.length
				? custody
						.map(
							(a) =>
								`<li>You hold ×${fmtNum(a.quantity)} at location ${a.location_id}${a.location_id === state.hubId ? " (this hub)" : ""}${a.is_singleton ? " (packaged/singleton)" : ""}</li>`,
						)
						.join("")
				: "") +
			(corpCustody.length
				? corpCustody
						.map(
							(a) =>
								`<li>Corporation holds ×${fmtNum(a.quantity)} at location ${a.location_id}${a.location_id === state.hubId ? " (this hub)" : ""}${a.location_flag === "CorpDeliveries" ? " (in corporation deliveries)" : ""}${a.location_flag ? " (" + esc(a.location_flag) + ")" : ""}${a.is_singleton ? " (packaged/singleton)" : ""}</li>`,
						)
						.join("")
				: "") +
			(mySales.length
				? mySales
						.map(
							(t) =>
								`<li>Last sale: ${fmtIsk(t.unit_price)} × ${fmtNum(t.quantity)} on ${esc(t.date.slice(0, 10))}</li>`,
						)
						.join("")
				: "") +
			"</ul>";
	}
	body.innerHTML = `
    <p><img src="https://images.evetech.net/types/${r.typeId}/icon?size=64" alt="" width="48" height="48" style="vertical-align:middle;border-radius:6px"> <strong style="font-size:1.1rem">${esc(r.name)}</strong> <span class="muted">type ${r.typeId} · ${esc(state.hubName || String(state.hubId))}${state.hubIsUpwell ? " (Upwell)" : ""}</span></p>
    <div class="detgrid">
      <div class="detbox"><h3>Do this now</h3><div class="actsteps">${
				buildActions(r).length
					? buildActions(r)
							.map((a, i) =>
								a.kind === "wait"
									? `<div class="actstep ${a.kind}" title="${esc(a.text)}"><span class="actverb ${a.kind}">${ACTION_VERB[a.kind] || a.kind.toUpperCase()}</span> ${esc(a.text)}</div>`
									: `<button type="button" class="actstep ${a.kind}" data-act="${i}" title="Copy ${fmtPriceCopy(a.price)} ISK and open ${esc(r.name)} in your in-game market window"><span class="actverb ${a.kind}">${ACTION_VERB[a.kind] || a.kind.toUpperCase()}</span> ${esc(a.text)}</button>`,
							)
							.join("")
					: '<p class="muted small">No action you can perform right now for this item.</p>'
			}</div><h3>Suggested action</h3><dl class="kv">
        <dt>Best buy now</dt><dd>${fmtIsk(r.bestBuy)}</dd>
        <dt>Your buy bid</dt><dd>${aboveAvg(r, r.buyBid) ? "— (above the average price)" : fmtIsk(r.buyBid)}</dd>
        <dt>Lowest sell now</dt><dd>${fmtIsk(r.bestSell)}</dd>
        <dt>Your sell ask</dt><dd>${belowAvg(r, r.sellAsk) ? "— (below the average price)" : fmtIsk(r.sellAsk)}</dd>
        <dt>Est. profit / unit</dt><dd class="${r.profitUnit >= 0 ? "pos" : "neg"}">${fmtIsk(r.profitUnit)}</dd>
        <dt>Margin after fees</dt><dd>${fmtPct(r.margin, 2)}</dd>
        <dt>Volume / day (30d)</dt><dd>${fmtNum(r.volDay)}</dd>
        <dt>Est. ISK / day</dt><dd>${fmtIsk(r.iskPerDay)}</dd>
        <dt>Orders competing</dt><dd>${r.buyOrders} buy · ${r.sellOrders} sell</dd>
      </dl>
      <div class="row wrapgap" style="margin-top:10px">
        <button type="button" class="btn mini primary" id="detCopy">Copy actions</button>
        <button type="button" class="btn mini" id="detCsv">Copy row (CSV)</button>
      </div></div>
      <div class="detbox"><h3>Fee breakdown (per unit, yours)</h3><dl class="kv">
        <dt>Broker fee</dt><dd>${fmtPct(fees.broker, 2)} (BR ${fees.brLvl})</dd>
        <dt>Sales tax</dt><dd>${fmtPct(fees.salesTax, 2)} (Accounting ${fees.accLvl})</dd>
        <dt>Buy-side cost</dt><dd>${fmtIsk(buyCostUnit)}</dd>
        <dt>Sell-side fees</dt><dd>${fmtIsk(sellFeesUnit)}</dd>
        <dt>Relist a ${fmtIsk(r.sellAsk)} order</dt><dd>≈ ${belowAvg(r, r.sellAsk) ? "— (below the average price)" : fmtIsk(relistCost(r.sellAsk))} (−${fmtPct(fees.relistDiscount, 0)} relist discount, ABR ${fees.abrLvl})</dd>
        <dt>Break-even sell</dt><dd>${fmtIsk(buyCostUnit / (1 - fees.salesTax - fees.broker))}</dd>
      </dl><p class="muted small">Broker fee is paid when an order is created/modified; sales tax on sale. Upwell: 0.5% SCC + owner % (assumed total ${fmtPct(fees.broker, 2)} here).</p></div>
      <div class="detbox"><h3>30-day history (region)</h3><canvas class="spark" id="spark" width="640" height="220" aria-label="Price history chart"></canvas>
        <ul class="minilist"><li>avg price (30d): ${fmtIsk(r.avgDay)}</li><li>trend: ${r.trend > 0 ? "rising ▲" : r.trend < 0 ? "falling ▼" : "flat ●"}</li></ul></div>
      <div class="detbox"><h3>Hub order book (top)</h3>
        <strong>Top buys</strong><ul class="minilist">${bookHtml(r.book.buys, true)}</ul>
        <strong>Top sells</strong><ul class="minilist">${bookHtml(r.book.sells, false)}</ul></div>
      <div class="detbox"><h3>Your position</h3>${myHtml}</div>
    </div>`;
	$("detCopy").onclick = () => copyPrices(r);
	document.querySelectorAll("#dlgBody [data-act]").forEach((b) => {
		const a = buildActions(r)[Number(b.dataset.act)];
		if (a) b.onclick = () => onActionClick(r, a);
	});
	$("detCsv").onclick = () => {
		const csv = [
			r.typeId,
			r.name,
			r.actionText || "",
			aboveAvg(r, r.buyBid) ? "" : r.buyBid,
			belowAvg(r, r.sellAsk) ? "" : r.sellAsk,
			r.profitUnit,
			r.margin,
			r.volDay,
			r.iskPerDay,
		].join(",");
		if (navigator.clipboard?.writeText)
			navigator.clipboard.writeText(csv).then(() => toast("CSV row copied"));
	};
	drawSpark($("spark"), r.hist);
	if (typeof dlg.showModal === "function") dlg.showModal();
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
	const pts = hist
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

/* ---------- CSV export ---------- */
function exportCsv() {
	const head =
		"type_id,item,do_this_now,buy_qty_plan,buy_price_for_you,sell_qty_plan,sell_price_for_you,best_buy,suggested_buy,best_sell,suggested_sell,profit_per_unit,margin_pct,vol_per_day,est_isk_per_day,capital_1day,orders_at_hub,trend,you_hold,order_open";
	const lines = state.rows.map((r) =>
		[
			r.typeId,
			'"' + r.name.replace(/"/g, '""') + '"',
			'"' + (r.actionText || "").replace(/"/g, '""') + '"',
			aboveAvg(r, r.buyPriceForMe) ? 0 : r.buyQtyPlan,
			aboveAvg(r, r.buyPriceForMe) ? "" : r.buyPriceForMe,
			belowAvg(r, r.sellPriceForMe) ? 0 : r.sellQtyPlan,
			belowAvg(r, r.sellPriceForMe) ? "" : r.sellPriceForMe,
			r.bestBuy,
			aboveAvg(r, r.buyBid) ? "" : r.buyBid,
			r.bestSell,
			belowAvg(r, r.sellAsk) ? "" : r.sellAsk,
			r.profitUnit.toFixed(2),
			(r.margin * 100).toFixed(2),
			r.volDay.toFixed(1),
			r.iskPerDay.toFixed(0),
			r.capital.toFixed(0),
			r.competition,
			r.trend,
			r.held ? 1 : 0,
			r.mine ? 1 : 0,
		].join(","),
	);
	const blob = new Blob([[head, ...lines].join("\n")], { type: "text/csv" });
	const a = el("a");
	a.href = URL.createObjectURL(blob);
	a.download = `station-trading-${state.hubId}-${new Date().toISOString().slice(0, 10)}.csv`;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 4000);
	toast("CSV exported (" + state.rows.length + " rows)");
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
				`Connected as ${state.charName} — market reloads automatically; all actions are shown, sells first.`,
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
	$("exportBtn").addEventListener("click", exportCsv);
	const refilter = () => {
		applyFilters();
	};
	["fSearch"] // search is the only manual filter; search hides rows by name, nothing else is cut
		.forEach((id) => {
			const n = $(id);
			n.addEventListener("input", refilter);
			n.addEventListener("change", refilter);
		});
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

document.addEventListener("visibilitychange", () => {
	if (document.hidden || !autoRefreshWanted) return;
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
	if (
		nextRefreshAt &&
		Date.now() >= nextRefreshAt &&
		!refreshInFlight &&
		!state.analyzing
	)
		autoRefreshTick();
	else scheduleAutoRefresh();
});

document.addEventListener("DOMContentLoaded", () => {
	buildHead();
	bind();
	updateHubUI();
	setStatus(
		"Connect with a token: the tool uses your current station or structure as the hub. There is no hub picker.",
	);
	restoreSession();
});
