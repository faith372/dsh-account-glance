/**
 * The dsh-account-glance host service: folds live session usage into a
 * persistent ledger, probes the DeepSeek official account balance, and
 * assembles the overview document the sidebar card renders.
 *
 * Derived from @linxin666/dsh-usage 0.4.4 (Apache-2.0,
 * https://github.com/zhu1090093659/dsh-web) — `src/host/usage-service.ts`.
 * Changed: DeepSeek-family providers only, no plan / quota probing, no voucher
 * or observed-spend watch, fixed cadence and retention instead of a settings
 * form, Beijing day buckets, and an overview carrying exactly what the card
 * reads (provider balances + today's totals).
 */

import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dshHome } from "./dsh-home.js";
import { holidayDates, loadHolidayOverride } from "./holidays.js";
import { beijingDateKey, beijingDayStart, hasModelPrice, usageSpend } from "./pricing.js";
import { loadPricingOverride } from "./pricing-override.js";
import {
	createLedgerDocument,
	deserializeLedger,
	emptyTotals,
	foldUsage,
	ledgerDayKeys,
	pruneLedger,
	summarizeDays,
} from "./ledger.js";
import {
	balanceAppliesToRoute,
	listDeepSeekRoutes,
	probeBalance,
	resolveCredential,
	routeBaseUrl,
	service,
	truncateError,
} from "./probe.js";

/** How many trend days the overview serves. */
const TREND_DAYS = 30;

/** Ledger flush debounce: a burst of calls costs one write. */
const FLUSH_DEBOUNCE_MS = 3_000;

/** Provider probe cadence; the card reads a snapshot at its own 60 s pace. */
const DEFAULT_POLL_SEC = 60;

/** Ledger retention in Beijing days. */
const DEFAULT_RETAIN_DAYS = 180;

/** Backfill retry delays after a partial read (initial attempt, then three retries). */
const BACKFILL_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];

/** The display name the card shows for the DeepSeek family. */
const DISPLAY_NAME = "DeepSeek";

/** A session log file name this backfill scan recognizes (current and legacy versions). */
const SESSION_LOG_NAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/i;

/**
 * Decode one DSH session directory name back to its session id. Session ids
 * are `session-<uuid>` on this host, so this is normally a no-op; the tilde
 * escape is the storage layer's spelling for other characters.
 */
function sessionIdFromDirectoryName(name) {
	let id = "";
	for (let index = 0; index < name.length; index += 1) {
		const hex = name.charAt(index) === "~" ? name.slice(index + 1, index + 5) : "";
		if (/^[0-9A-F]{4}$/.test(hex)) {
			id += String.fromCharCode(Number.parseInt(hex, 16));
			index += 4;
		} else {
			id += name.charAt(index);
		}
	}
	return id;
}

/**
 * Session ids whose newest log was written at or after `dayStartMs`. Scanning
 * the session directory mirrors how other DSH plugins find the same logs; a
 * session untouched today cannot hold today's events, so the backfill never
 * reads the whole history.
 * @param dayStartMs - epoch ms of today's Beijing midnight.
 * @returns session ids to replay.
 */
async function todaySessionIds(dayStartMs) {
	const root = join(dshHome(), "sessions");
	let projects;
	try {
		projects = await readdir(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const ids = new Set();
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const projectDir = join(root, project.name);
		let sessions;
		try {
			sessions = await readdir(projectDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const session of sessions) {
			if (!session.isDirectory()) continue;
			const dir = join(projectDir, session.name);
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			let best = null;
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				const match = SESSION_LOG_NAME.exec(entry.name);
				if (match === null) continue;
				const version = Number(match[1] ?? 0);
				const compressed = /\.zstd$/i.test(entry.name) ? 1 : 0;
				if (best === null || version > best.version || (version === best.version && compressed > best.compressed)) {
					best = { name: entry.name, version, compressed };
				}
			}
			if (best === null) continue;
			let info;
			try {
				info = await stat(join(dir, best.name));
			} catch {
				continue;
			}
			if (info.mtimeMs >= dayStartMs) ids.add(sessionIdFromDirectoryName(session.name));
		}
	}
	return [...ids];
}

/**
 * Atomic JSON write through a unique temp file + fsync + rename. The temp name
 * is per-call so two overlapping flushes can never interleave into one temp
 * file, and the fsync closes the rename-lands-but-bytes-are-not-durable window.
 */
async function writeJsonAtomic(path, value) {
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		const handle = await open(temp, "w");
		try {
			await handle.writeFile(JSON.stringify(value, null, 1), "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}

export class AccountGlanceService {
	/**
	 * @param ctx - host root context.
	 * @param options - `{ pollIntervalSec, retainDays }`, both optional.
	 */
	constructor(ctx, options = {}) {
		this.ctx = ctx;
		this.pollIntervalSec = typeof options.pollIntervalSec === "number" && Number.isFinite(options.pollIntervalSec)
			? Math.max(30, options.pollIntervalSec)
			: DEFAULT_POLL_SEC;
		this.retainDays = typeof options.retainDays === "number" && Number.isFinite(options.retainDays)
			? options.retainDays
			: DEFAULT_RETAIN_DAYS;

		const persistDir = join(dshHome(), "account-glance");
		this.persistDir = persistDir;
		this.ledgerPath = join(persistDir, "ledger.json");
		this.snapshotsPath = join(persistDir, "provider-snapshots.json");

		this.ledger = createLedgerDocument();
		this.snapshots = new Map();
		/** Per-live-session route attribution (WeakMap: disposed sessions age out). */
		this.sessionRoutes = new WeakMap();

		this.loaded = false;
		this.disposed = false;
		this.pollTimer = undefined;
		this.flushTimer = undefined;
		this.pollInFlight = false;
		this.pollPromise = undefined;
		this.flushChain = Promise.resolve();
		this.sessionListenerDisposer = undefined;
		this.lastPrune = undefined;
		/** While true, live session events wait for the persisted ledger + replay. */
		this.booting = true;
		this.bootEvents = [];
		this.bootTask = undefined;
		/** `sessionId:seq` keys already folded by the startup replay. */
		this.replaySeen = undefined;
		/** Today's backfill outcome, served to the card as a partial marker. */
		this.backfill = undefined;
		this.backfillAttempts = 0;
		this.backfillTimer = undefined;
	}

	/** Subscribe to session usage, load persisted state, and start probing. */
	start() {
		// The profile's own holiday file is merged before the first clock read, so
		// a year the package does not know yet still bills the way the browser shows.
		loadHolidayOverride(this.persistDir);
		loadPricingOverride(this.persistDir);
		if (typeof this.ctx?.on === "function") {
			this.sessionListenerDisposer = this.ctx.on("session/event", (session, event) => this.onSessionEvent(session, event));
		}
		// Load and reprice today's ledger before folding live events; events that
		// arrive in this short window are queued, not lost or double counted.
		this.bootTask = this.boot().catch(() => {});
		this.rearmPoll(2_000);
	}

	/** Startup: load persisted state, replay today, then apply queued live events. */
	async boot() {
		try {
			await this.loadPersisted();
		} catch {
			// loadPersisted already degrades to empty state; keep booting regardless.
		}
		try {
			await this.backfillTodayCost();
		} catch {
			// An unreadable history must not stop live accounting.
		}
		if (this.disposed) return;
		this.booting = false;
		const queued = this.bootEvents;
		this.bootEvents = [];
		for (const entry of queued) {
			if (this.wasReplayed(entry.session, entry.event)) continue;
			this.foldSessionEvent(entry.session, entry.event);
		}
	}

	/** Whether a queued event was already included in today's startup replay. */
	wasReplayed(session, event) {
		if (this.replaySeen === undefined) return false;
		const id = typeof session?.id === "string" ? session.id : undefined;
		const seq = event?.seq;
		if (id === undefined || typeof seq !== "number") return false;
		return this.replaySeen.has(id + ":" + seq);
	}

	/**
	 * Stop every loop and flush what is in memory.
	 * @returns a promise for the final ledger write.
	 */
	stop() {
		this.disposed = true;
		if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
		if (this.flushTimer !== undefined) clearTimeout(this.flushTimer);
		if (this.backfillTimer !== undefined) clearTimeout(this.backfillTimer);
		this.pollTimer = undefined;
		this.flushTimer = undefined;
		this.backfillTimer = undefined;
		try {
			this.sessionListenerDisposer?.();
		} catch {
			// The listener fiber is already gone during shutdown.
		}
		this.sessionListenerDisposer = undefined;
		return Promise.resolve(this.bootTask)
			.catch(() => {})
			.then(() => this.flushLedger())
			.catch(() => {});
	}

	/* ---------------------------------------------------------------- *
	 * Overview
	 * ---------------------------------------------------------------- */

	/**
	 * Assemble the document the browser card reads: one row per probed
	 * provider route plus today's ledger totals.
	 * @returns the overview document.
	 */
	overview() {
		const todayKey = beijingDateKey(Date.now());
		const providers = [...this.snapshots.values()].map((snapshot) => ({ ...snapshot }));
		providers.sort((a, b) => Number(b.supported) - Number(a.supported) || String(a.displayName).localeCompare(String(b.displayName)));
		const dayKeys = ledgerDayKeys(this.ledger);
		const days = dayKeys.slice(-TREND_DAYS);
		const today = this.daySummary(todayKey);
		if (this.backfill !== undefined && this.backfill.dayKey === todayKey) {
			today.backfill = {
				complete: this.backfill.complete,
				failedSessions: this.backfill.failedSessions,
				attempts: this.backfill.attempts,
			};
		}
		return {
			updatedAt: Date.now(),
			providers,
			// Pricing follows the model, not its provider route, so the one DeepSeek
			// official list-price clock always applies. The calendar travels with the
			// overview so the badge and the ledger's cost column cannot disagree.
			billing: { holidays: holidayDates(), clock: "deepseek" },
			usage: {
				today,
				days: days.map((date) => ({ date, totals: this.daySummary(date).totals })),
			},
		};
	}

	/** One day's ledger summary. */
	daySummary(dateKey) {
		const summary = summarizeDays([this.ledger.days[dateKey] ?? {}]);
		let unpricedCalls = 0;
		const day = this.ledger.days[dateKey];
		if (day !== undefined) {
			for (const models of Object.values(day)) {
				if (models === null || typeof models !== "object") continue;
				for (const [model, totals] of Object.entries(models)) {
					if (totals === null || typeof totals !== "object") continue;
					if (!hasModelPrice(model)) unpricedCalls += Number(totals.calls) || 0;
				}
			}
		}
		return { date: dateKey, totals: summary.totals, providers: summary.providers, unpricedCalls };
	}

	/**
	 * Force one probe cycle now and answer with the fresh overview.
	 * @returns the overview document.
	 */
	async refresh() {
		if (this.bootTask !== undefined) await this.bootTask;
		await this.pollNow();
		return this.overview();
	}

	/* ---------------------------------------------------------------- *
	 * Session usage fold
	 * ---------------------------------------------------------------- */

	/** Queue a live event during bootstrap, then fold it like any other. */
	onSessionEvent(session, event) {
		if (this.booting) {
			this.bootEvents.push({ session, event });
			return;
		}
		this.foldSessionEvent(session, event);
	}

	/** Fold one session event into the ledger, or drop it. */
	foldSessionEvent(session, event) {
		try {
			const type = event?.type;
			if (type === "request/header") {
				const config = event.data?.header?.config;
				if (typeof config?.provider === "string" && config.provider !== "") {
					this.sessionRoutes.set(session, { provider: config.provider, model: config.model ?? "" });
				}
			} else if (type === "request/context") {
				const provider = event.data?.provider;
				if (typeof provider === "string" && provider !== "") {
					this.sessionRoutes.set(session, { provider, model: event.data?.model ?? "" });
				}
			} else if (type === "assistant/message") {
				const usage = event.data?.usage;
				if (usage === undefined || usage === null) return;
				let route = this.sessionRoutes.get(session);
				if (route === undefined || route.provider === "") {
					// A service that started after this session's request/header (plugin reload,
					// app restart, resumed turn) has no attribution yet. The settled message
					// names the route it was billed under, so learn it instead of dropping the
					// call for the rest of the session.
					const source = event.data?.message?.source;
					if (typeof source?.provider !== "string" || source.provider === "") return;
					route = { provider: source.provider, model: typeof source.model === "string" ? source.model : "" };
					this.sessionRoutes.set(session, route);
				}
				// The event's own time is when the call was billed. Arrival time only
				// differs for delayed events / replays, but those are exactly the cases
				// that straddle midnight or a peak / off-peak boundary.
				const eventTime = Number(event.time);
				const atMs = Number.isFinite(eventTime) && eventTime > 0 ? eventTime : Date.now();
				foldUsage(this.ledger, atMs, route.provider, route.model || "unknown", this.totalsFrom(usage, route.provider, route.model || "unknown", atMs));
				this.scheduleFlush();
			}
		} catch {
			// A malformed event must never break the session loop.
		}
	}

	/**
	 * Normalize a provider usage report into the ledger bucket (one call). Any
	 * DeepSeek model is priced in CNY from the published DeepSeek table,
	 * regardless of the provider route that served it; non-DeepSeek models stay
	 * unpriced (cost 0), so a mixed ledger never sums two currencies.
	 */
	totalsFrom(usage, provider, model, atMs) {
		const totals = emptyTotals();
		totals.inputTokens = Number(usage.inputTokens) || 0;
		totals.outputTokens = Number(usage.outputTokens) || 0;
		totals.cacheReadTokens = Number(usage.cacheReadTokens) || 0;
		totals.cacheWriteTokens = Number(usage.cacheWriteTokens) || 0;
		totals.reasoningTokens = Number(usage.reasoningTokens) || 0;
		totals.calls = 1;
		totals.cost = usageSpend(model, totals, atMs);
		return totals;
	}

	/**
	 * Rebuild today's ledger day from the session logs.
	 *
	 * A ledger persisted before model-based pricing existed can hold today's
	 * tokens with `cost: 0`. Folding the day's `assistant/message` events again
	 * gives every call its own instant, so the peak / off-peak column is right
	 * for the whole day, not only for calls that arrive after a reload. Only
	 * today's buckets are replaced; a bucket the replay cannot fully account
	 * for is left as stored. Events queued during boot are applied afterwards,
	 * skipping any whose session id + seq the replay already contains.
	 *
	 * One unreadable session no longer aborts the whole replay: the readable
	 * sessions still reprice the buckets they fully cover, the day is marked
	 * `complete: false`, and a bounded backoff retries. Buckets that only the
	 * unreadable session could fill keep their stored values.
	 */
	async backfillTodayCost() {
		const query = service(this.ctx, "sessionQuery");
		if (query === undefined || query === null) return;
		const canObserve = typeof query.observeSession === "function";
		const canRead = typeof query.readSession === "function";
		if (!canObserve && !canRead) return;
		if (this.backfillTimer !== undefined) {
			clearTimeout(this.backfillTimer);
			this.backfillTimer = undefined;
		}
		const now = Date.now();
		const todayKey = beijingDateKey(now);
		if (this.backfill !== undefined && this.backfill.dayKey !== todayKey) this.backfillAttempts = 0;
		const dayStart = beijingDayStart(now);
		const dayEnd = dayStart + 86_400_000;
		const ids = new Set(await todaySessionIds(dayStart));
		try {
			const live = service(this.ctx, "sessions")?.list?.();
			if (Array.isArray(live)) {
				for (const session of live) {
					if (typeof session?.id === "string" && session.id !== "") ids.add(session.id);
				}
			}
		} catch {
			// Live-session enumeration is a bonus; the on-disk scan is enough.
		}
		if (ids.size === 0) {
			this.backfill = { dayKey: todayKey, complete: true, failedSessions: 0, attempts: 0, at: Date.now() };
			this.backfillAttempts = 0;
			return;
		}
		const replay = createLedgerDocument();
		const seen = new Set();
		const failed = [];
		for (const id of ids) {
			let events;
			try {
				events = await this.readSessionEvents(query, id);
			} catch {
				failed.push(id);
				continue;
			}
			if (!Array.isArray(events)) {
				failed.push(id);
				continue;
			}
			for (const event of events) {
				if (event?.type !== "assistant/message") continue;
				const usage = event.data?.usage;
				if (usage === undefined || usage === null) continue;
				const at = Number(event.time);
				if (!Number.isFinite(at) || at < dayStart || at >= dayEnd) continue;
				const source = event.data?.message?.source;
				if (typeof source?.provider !== "string" || source.provider === "") continue;
				const provider = source.provider;
				const model = typeof source.model === "string" && source.model !== "" ? source.model : "unknown";
				const totals = this.totalsFrom(usage, provider, model, at);
				foldUsage(replay, at, provider, model, totals);
				if (typeof event.seq === "number") seen.add(id + ":" + event.seq);
			}
		}
		this.replaySeen = seen;
		const replayed = replay.days[todayKey];
		if (replayed !== undefined) {
			const current = this.ledger.days[todayKey];
			const merged = {};
			if (current !== undefined) {
				for (const [provider, models] of Object.entries(current)) merged[provider] = { ...models };
			}
			for (const [provider, models] of Object.entries(replayed)) {
				for (const [model, totals] of Object.entries(models)) {
					const existing = merged[provider]?.[model];
					// A replay that saw fewer calls than the ledger (a partial read, or
					// a deleted session log) is not authoritative for that bucket.
					if (existing !== undefined && existing.calls > totals.calls) continue;
					if (merged[provider] === undefined) merged[provider] = {};
					merged[provider][model] = totals;
				}
			}
			this.ledger.days[todayKey] = merged;
			this.scheduleFlush();
		}
		const attempts = this.backfillAttempts + 1;
		this.backfill = {
			dayKey: todayKey,
			complete: failed.length === 0,
			failedSessions: failed.length,
			attempts,
			at: Date.now(),
		};
		if (failed.length === 0) {
			this.backfillAttempts = 0;
			return;
		}
		this.backfillAttempts = attempts;
		try {
			console.warn(`[dsh-account-glance] today's usage backfill missed ${failed.length} session log(s); keeping their stored buckets and retrying`);
		} catch {
			// Logging must never break accounting.
		}
		this.scheduleBackfillRetry();
	}

	/** Retry a partial backfill with a short, bounded backoff (2s, 5s, 15s). */
	scheduleBackfillRetry() {
		if (this.disposed || this.backfillTimer !== undefined) return;
		if (this.backfillAttempts < 1 || this.backfillAttempts > BACKFILL_RETRY_DELAYS_MS.length) return;
		const delay = BACKFILL_RETRY_DELAYS_MS[this.backfillAttempts - 1];
		this.backfillTimer = setTimeout(() => {
			this.backfillTimer = undefined;
			if (this.disposed) return;
			void this.backfillTodayCost().catch(() => {});
		}, delay);
	}

	/**
	 * Read one session's complete event list through `sessionQuery`, disposing
	 * the observation the live-preferred read hands back.
	 * @param query - the sessionQuery service.
	 * @param id - the session id.
	 * @returns the events, or undefined when the service returned none.
	 */
	async readSessionEvents(query, id) {
		if (typeof query.observeSession === "function") {
			const observation = await query.observeSession(id, { projectionMode: "none" });
			try {
				return Array.isArray(observation?.events) ? observation.events : undefined;
			} finally {
				try {
					if (typeof observation?.dispose === "function") observation.dispose();
					else {
						const dispose = observation?.[Symbol.dispose];
						if (typeof dispose === "function") dispose.call(observation);
					}
				} catch {
					// A lease that cannot be released must not lose the replay.
				}
			}
		}
		const snapshot = await query.readSession(id);
		return Array.isArray(snapshot?.events) ? snapshot.events : undefined;
	}

	/* ---------------------------------------------------------------- *
	 * Poll loop
	 * ---------------------------------------------------------------- */

	/** Arm the next probe cycle. */
	rearmPoll(delayMs) {
		if (this.disposed) return;
		if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			void this.pollNow().finally(() => this.rearmPoll(this.pollIntervalSec * 1000));
		}, delayMs);
	}

	/**
	 * One poll cycle: prune, enumerate routes, resolve credentials, probe. A
	 * call while a cycle is already running joins that cycle instead of
	 * returning immediately, so a manual refresh always waits for real probes.
	 * @returns a promise for the cycle.
	 */
	pollNow() {
		if (this.pollInFlight) return this.pollPromise ?? Promise.resolve();
		if (this.disposed) return Promise.resolve();
		this.pollInFlight = true;
		const cycle = (async () => {
			try {
				this.pruneIfNeeded();
				const routes = listDeepSeekRoutes(this.ctx);
				const seen = new Set();
				for (const id of routes) {
					if (this.disposed) return;
					seen.add(id);
					await this.probeRoute(id);
				}
				for (const id of [...this.snapshots.keys()]) {
					if (!seen.has(id)) this.snapshots.delete(id);
				}
				if (this.disposed) return;
				await this.persistSnapshots();
			} finally {
				this.pollInFlight = false;
				this.pollPromise = undefined;
			}
		})();
		this.pollPromise = cycle;
		return cycle;
	}

	/** Probe one route and record its snapshot. Never throws. */
	async probeRoute(id) {
		const baseURL = routeBaseUrl(this.ctx, id);
		const credential = await resolveCredential(this.ctx, id).catch(() => ({ kind: "none" }));
		const previous = this.snapshots.get(id);
		const base = {
			provider: id,
			displayName: DISPLAY_NAME,
			credential: credential.kind,
			supported: true,
		};
		if (!balanceAppliesToRoute(baseURL)) {
			// The endpoint reports the official account only; a reseller-pointed
			// route must not print this account's money under its name.
			this.snapshots.set(id, { ...base, balanceSupported: false, updatedAt: Date.now() });
			return;
		}
		if (credential.key === undefined) {
			// Nothing to probe with: retained facts would never refresh again, so
			// the row resets instead of presenting stale money as current.
			this.snapshots.set(id, { ...base, balanceSupported: true, updatedAt: Date.now() });
			return;
		}
		try {
			const balance = await probeBalance(credential.key);
			this.snapshots.set(id, { ...base, balanceSupported: true, balance, updatedAt: Date.now() });
		} catch (error) {
			// A failed probe keeps the last good number but flags it.
			this.snapshots.set(id, {
				...base,
				balanceSupported: true,
				...(previous?.balance !== undefined ? { balance: previous.balance } : {}),
				error: truncateError(error instanceof Error ? error.message : String(error)),
				updatedAt: Date.now(),
			});
		}
	}

	/* ---------------------------------------------------------------- *
	 * Persistence
	 * ---------------------------------------------------------------- */

	/** Debounced ledger flush. */
	scheduleFlush() {
		if (this.flushTimer !== undefined || this.disposed) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			void this.flushLedger();
		}, FLUSH_DEBOUNCE_MS);
	}

	/**
	 * Queue one ledger flush behind the previous one, so two atomic writes can
	 * never run concurrently on the same path.
	 * @returns a promise for this flush.
	 */
	flushLedger() {
		const next = this.flushChain.then(() => this.writeLedgerOnce());
		this.flushChain = next.catch(() => {});
		return next;
	}

	async writeLedgerOnce() {
		// Never overwrite the persisted file before it has been loaded: a flush
		// racing the load window would clobber history with a partial document.
		if (!this.loaded) return;
		try {
			await mkdir(dirname(this.ledgerPath), { recursive: true });
			await writeJsonAtomic(this.ledgerPath, this.ledger);
		} catch {
			// Persistence failures degrade silently; the in-memory ledger keeps counting.
		}
	}

	/** Load the persisted ledger and provider snapshots, merging into memory. */
	async loadPersisted() {
		try {
			const [rawLedger, rawSnapshots] = await Promise.all([
				readFile(this.ledgerPath, "utf8").catch(() => undefined),
				readFile(this.snapshotsPath, "utf8").catch(() => undefined),
			]);
			if (rawLedger !== undefined) {
				const loaded = deserializeLedger(JSON.parse(rawLedger));
				// Merge into (never replace) the live document: folds that landed
				// during the read window must survive the load.
				for (const [dayKey, providers] of Object.entries(loaded.days)) {
					const atMs = Date.parse(dayKey + "T12:00:00Z");
					if (!Number.isFinite(atMs)) continue;
					for (const [provider, models] of Object.entries(providers)) {
						for (const [model, totals] of Object.entries(models)) foldUsage(this.ledger, atMs, provider, model, totals);
					}
				}
				this.pruneIfNeeded();
			}
			if (rawSnapshots !== undefined) {
				const parsed = JSON.parse(rawSnapshots);
				if (typeof parsed?.providers === "object" && parsed.providers !== null) {
					for (const [id, snapshot] of Object.entries(parsed.providers)) {
						if (typeof snapshot === "object" && snapshot !== null) this.snapshots.set(id, snapshot);
					}
				}
			}
		} catch {
			// A corrupt state file degrades to fresh, empty state.
		} finally {
			this.loaded = true;
		}
	}

	/** Persist the provider snapshots (balances and their errors). */
	async persistSnapshots() {
		if (!this.loaded) return;
		try {
			await mkdir(dirname(this.snapshotsPath), { recursive: true });
			await writeJsonAtomic(this.snapshotsPath, { version: 1, providers: Object.fromEntries(this.snapshots) });
		} catch {
			// Same silent degradation as the ledger.
		}
	}

	/**
	 * Prune days past retention. Runs at most once per Beijing day, so a
	 * long-lived process honors retention without a write per cycle.
	 */
	pruneIfNeeded() {
		const todayKey = beijingDateKey(Date.now());
		if (this.lastPrune?.dayKey === todayKey && this.lastPrune.retainDays === this.retainDays) return;
		const pruned = pruneLedger(this.ledger, todayKey, this.retainDays);
		this.lastPrune = { dayKey: todayKey, retainDays: this.retainDays };
		if (pruned > 0) this.scheduleFlush();
	}
}
