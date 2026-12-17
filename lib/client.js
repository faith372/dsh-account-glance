/**
 * dsh-account-glance — browser half.
 *
 * Seats one compact glance card in the sidebar foot, on the row directly above
 * the shell's Settings / personal-account row. It renders into the shell's own
 * `sidebar.footer.action` list slot (declared by ui-sidebar, and laid out inside
 * the foot's `footerActions` container, which stacks above `settingsArea`), so
 * the shell's own reconciliation owns the node instead of a detached DOM child.
 *
 * Three facts, one card:
 *  - the DeepSeek account balance, taken from the host’s official provider
 *    balance probe (the `/user/balance` result behind the API key, resolved in
 *    the Host so the credential never reaches the browser). The `account` Remote
 *    namespace — the same call the Settings → 账号与余额 page makes — is consulted
 *    only when that probe carries no balance, so a signed-in-only setup still
 *    reads a number;
 *  - the current DeepSeek official peak / off-peak billing period — Beijing time
 *    weekday 09:00-12:00 and 14:00-18:00 are peak, every other hour is off-peak
 *    and billed at half price — with a live countdown to the next flip, and a
 *    manual refresh that forces a fresh probe cycle;
 *  - today's spend / tokens / calls, re-read from this plugin’s loopback overview
 *    endpoint so the ledger keeps exactly one writer.
 *
 * This bundle also hides dsh-usage's own foot card, because that card occupies
 * the very same row and would otherwise duplicate the usage line.
 *
 * Hand-authored in the lazily-materialized CJS shape the client module system
 * serves (see @deepseek-ai/dsh-client-modules); `react` is the only external and
 * comes from the frozen platform module table.
 */

window.__ModuleLoader__.load({
	id: "dsh-account-glance",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;

		/** Slot entry id this card registers under, and its style/diagnostic key. */
		const ENTRY_ID = "account-glance";

		/** data-* attribute identifying the card node. */
		const CARD_ATTR = "data-dsh-account-glance";

		/** Injected <style> element id. */
		const STYLE_ID = "dsh-account-glance-style";

		/**
		 * This plugin's own loopback overview. Document-relative on purpose: the
		 * GUI is served with `<base href="./">`, so a sub-path deployment resolves
		 * it against its entry directory instead of escaping to the origin root.
		 */
		const USAGE_OVERVIEW_PATH = "api/dsh-account-glance/overview";

		/**
		 * The host's forced probe cycle. The manual refresh posts here instead of
		 * re-reading the overview so the host re-probes the DeepSeek balance — the
		 * number behind the headline — rather than re-serving its last snapshot.
		 */
		const USAGE_REFRESH_PATH = "api/dsh-account-glance/refresh";

		/**
		 * The same two endpoints on @linxin666/dsh-usage. Its overview is read only
		 * when this plugin's own host half answers 404 — a host that has not
		 * reloaded the new host half yet, or an install predating it — so an
		 * existing deployment keeps its three lines across the upgrade window.
		 */
		const FALLBACK_OVERVIEW_PATH = "api/dsh-usage/overview";
		const FALLBACK_REFRESH_PATH = "api/dsh-usage/refresh";

		/**
		 * One cadence for the whole card: the overview read is a local host
		 * snapshot and carries the provider balance probe with it, so the
		 * headline and the ledger line always describe the same cycle. 60 s
		 * matches dsh-usage's own provider probe interval (`pollIntervalSec`).
		 */
		const USAGE_POLL_MS = 60_000;

		/**
		 * Short retries after a failed or not-yet-mounted host read (for example
		 * the first moment after a plugin hot reload). After these three the
		 * normal 60 s cadence takes over; a successful read resets the counter.
		 */
		const RETRY_DELAYS_MS = [2_000, 5_000, 15_000];

		/** The peak/off-peak countdown is computed, not fetched: one local tick. */
		const TICK_MS = 1_000;

		/** Hard ceiling for one HTTP call; a stalled host must not pile up requests. */
		const FETCH_TIMEOUT_MS = 15_000;

		/**
		 * Hard ceiling for one balance read. The Remote call is a Host round trip
		 * that can end at DeepSeek Platform; without a deadline a stalled call
		 * would pin the headline to its loading state forever.
		 */
		const BALANCE_TIMEOUT_MS = 15_000;

		/** The forced probe cycle re-queries every provider, so it gets a longer rope. */
		const REFRESH_TIMEOUT_MS = 25_000;

		/**
		 * Build version the account Remote carries; it only feeds the Platform's
		 * `x-client-version` telemetry header. A hand-authored bundle carries no
		 * build-time constant, so this stays pinned to the DSH cohort it targets.
		 */
		const CLIENT_VERSION = "0.2.0-rc.2";

		/** Attribute flag the layout owner sets on the frame while the rail is collapsed. */
		const COLLAPSED_ATTR = "[data-sidebar-collapsed]";

		/* ------------------------------------------------------------------ *
		 * DeepSeek official peak / off-peak clock
		 *
		 * Ported from the published price book used across this DSH cohort:
		 * Beijing time, Monday-Friday 09:00-12:00 and 14:00-18:00 are peak;
		 * every other hour — nights, weekends, and Chinese statutory public
		 * holidays in full — is off-peak at half the peak price. Beijing is
		 * UTC+8 year-round, so a fixed shift is exact.
		 * ------------------------------------------------------------------ */

		/** One peak window in minutes-of-day, Beijing time. */
		const PEAK_WINDOWS = [
			{ from: 9 * 60, to: 12 * 60 },
			{ from: 14 * 60, to: 18 * 60 },
		];

		/** Beijing is UTC+8 with no DST. */
		const BEIJING_UTC_OFFSET_MS = 8 * 3_600_000;

		/**
		 * Chinese statutory public holidays (the days off announced each year by
		 * the State Council), as Beijing dates. The official schedule bills these
		 * whole days at the off-peak rate. Maintained through 2026
		 * (国办发明电〔2025〕7号); a date outside a covered year falls back to the
		 * weekday rule, and make-up workdays need no entry because weekends are
		 * off-peak either way.
		 */
		let PUBLIC_HOLIDAYS = new Set([
			"2026-01-01", "2026-01-02", "2026-01-03",
			"2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
			"2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
			"2026-04-04", "2026-04-05", "2026-04-06",
			"2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05",
			"2026-06-19", "2026-06-20", "2026-06-21",
			"2026-09-25", "2026-09-26", "2026-09-27",
			"2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05",
			"2026-10-06", "2026-10-07",
			// 2027（推断：法定节日按农历推算，调休按 2025/2026 口径；官方通知发布后
			// 由宿主经 overview 下发覆盖，或写 holidays.json 替换）
			"2027-01-01", "2027-01-02", "2027-01-03",
			"2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09",
			"2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13",
			"2027-04-03", "2027-04-04", "2027-04-05",
			"2027-05-01", "2027-05-02", "2027-05-03", "2027-05-04", "2027-05-05",
			"2027-06-09", "2027-06-10", "2027-06-11",
			"2027-09-15", "2027-09-16", "2027-09-17",
			"2027-10-01", "2027-10-02", "2027-10-03", "2027-10-04", "2027-10-05",
			"2027-10-06", "2027-10-07",
		]);

		/** The Beijing calendar date (`YYYY-MM-DD`) of an instant. */
		function beijingDateKey(ms) {
			const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS);
			const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
			const day = String(shifted.getUTCDate()).padStart(2, "0");
			return shifted.getUTCFullYear() + "-" + month + "-" + day;
		}

		/** Whether an instant falls on a Chinese statutory public holiday. */
		function isPublicHoliday(ms) {
			return PUBLIC_HOLIDAYS.has(beijingDateKey(ms));
		}

		/**
		 * Adopt the calendar the host served, so the badge and the column the host
		 * priced the ledger in cannot disagree — including for a year this bundle
		 * does not know yet. Ignored when the list is empty or unusable, which
		 * keeps the built-in table as the fallback.
		 * @param list - `YYYY-MM-DD` date keys from the overview document.
		 */
		function applyHolidayList(list) {
			const next = new Set();
			for (const value of list) {
				if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)) next.add(value);
			}
			if (next.size > 0) PUBLIC_HOLIDAYS = next;
		}

		/**
		 * The DeepSeek billing period at `ms`, plus when it next flips.
		 * `boundaryMs` is the instant the current period ends — the window's
		 * close while peaking, the next window's open otherwise.
		 */
		function deepseekPeriodAt(ms) {
			const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS);
			const weekday = shifted.getUTCDay();
			const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
			let current;
			if (!isPublicHoliday(ms) && weekday >= 1 && weekday <= 5) {
				for (const window of PEAK_WINDOWS) {
					if (minuteOfDay >= window.from && minuteOfDay < window.to) {
						current = window;
						break;
					}
				}
			}
			if (current !== undefined) {
				return {
					peak: true,
					boundaryMs:
						ms +
						(current.to - minuteOfDay) * 60_000 -
						shifted.getUTCSeconds() * 1_000 -
						shifted.getUTCMilliseconds(),
				};
			}
			// Next window start: later today (weekdays only), else the following
			// days' first morning window, skipping weekends and public holidays.
			// The 21-day bound covers the longest holiday break and keeps a
			// malformed clock from looping.
			for (let dayOffset = 0; dayOffset < 21; dayOffset += 1) {
				const day = new Date(ms + BEIJING_UTC_OFFSET_MS + dayOffset * 86_400_000);
				if (day.getUTCDay() < 1 || day.getUTCDay() > 5) continue;
				const realDayStart =
					Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) -
					BEIJING_UTC_OFFSET_MS;
				if (isPublicHoliday(realDayStart)) continue;
				for (const window of PEAK_WINDOWS) {
					if (dayOffset === 0 && window.from <= minuteOfDay) continue;
					return {
						peak: false,
						boundaryMs: realDayStart + window.from * 60_000,
					};
				}
			}
			// Unreachable (the scan covers three weeks); a conservative answer.
			return {
				peak: false,
				boundaryMs: ms + 86_400_000,
			};
		}

		/* ------------------------------------------------------------------ *
		 * Copy
		 * ------------------------------------------------------------------ */

		/** Card copy, keyed by the two built-in locales. */
		const COPY = {
			zh: {
				title: "个人账户",
				loading: "读取中…",
				signedOut: "未登录",
				failed: "读取失败",
				noWallet: "无钱包",
				sourceProbe: "余额来源：DeepSeek API Key 余额探测",
				sourceAccount: "余额来源：设置 → 账号与余额接口",
				failureTitle: (reason) => "余额读取失败：" + reason,
				peak: "峰时 · 原价",
				offPeak: "谷时 · 5 折",
				toPeak: "距转峰",
				toOffPeak: "距转谷",
				clockTitle: "DeepSeek 官方错峰时段（北京时间，法定节假日全天谷时）",
				second: (value) => value + " 秒",
				hourMinute: (hh, mm) => hh + " 小时 " + mm + " 分",
				minuteOnly: (mm) => mm + " 分",
				usageNone: "今日暂无用量",
				usageUnavailable: "今日用量不可用",
				usageUnavailableTitle: "宿主半区未加载：请刷新页面，或重启 DSH 让插件重新挂载；也可安装 @linxin666/dsh-usage 作为数据源",
				usage: (cost, tokens, calls) => "今日 " + cost + " · " + tokens + " tokens · " + calls + " 次",
				usageNoCost: (tokens, calls) => "今日 " + tokens + " tokens · " + calls + " 次 · 未计价",
				usageEstimateTitle: "今日估算消费：按 DeepSeek 模型公开刊例价与计费时段累加，未含活动优惠，以实际账单为准",
				usageUnpricedTitle: "今日有用量，但该模型不是 DeepSeek，没有内置价目，未计入金额",
				usagePartialTitle: "今日有用量未计价：金额只累计了已收录价目的调用，是估算的下限，以实际账单为准",
				backfillPartialNote: "；部分会话日志暂时未读到，今日金额可能尚未补全，稍后会自动重试",
				calls: "次",
				refresh: "刷新",
				refreshing: "刷新中…",
			},
			en: {
				title: "Account",
				loading: "Loading…",
				signedOut: "Not signed in",
				failed: "Unavailable",
				noWallet: "No wallet",
				sourceProbe: "Balance source: DeepSeek API-key balance probe",
				sourceAccount: "Balance source: Settings → Account & balance endpoint",
				failureTitle: (reason) => "Balance read failed: " + reason,
				peak: "Peak · full price",
				offPeak: "Off-peak · 50% off",
				toPeak: "Peak in",
				toOffPeak: "Off-peak in",
				clockTitle: "DeepSeek official peak/off-peak clock (Beijing time; Chinese public holidays are off-peak all day)",
				second: (value) => value + "s",
				hourMinute: (hh, mm) => hh + "h " + mm + "m",
				minuteOnly: (mm) => mm + "m",
				usageNone: "No usage today yet",
				usageUnavailable: "Today's usage unavailable",
				usageUnavailableTitle: "The host half is not loaded: refresh the page, or restart DSH so the plugin remounts; @linxin666/dsh-usage also works as a source",
				usage: (cost, tokens, calls) => "Today " + cost + " · " + tokens + " tokens · " + calls + " calls",
				usageNoCost: (tokens, calls) => "Today " + tokens + " tokens · " + calls + " calls · unpriced",
				usageEstimateTitle: "Today's estimated spend: sum of DeepSeek's published list prices for the model and billing period, excluding promotions; the actual bill may differ",
				usageUnpricedTitle: "There is usage today, but this model is not a DeepSeek model with a built-in price, so it adds no amount",
				usagePartialTitle: "Some usage today is unpriced: the amount sums only the priced calls, so it is a lower-bound estimate; the real bill may differ",
				backfillPartialNote: '; some session logs could not be read yet, so today\'s amount may be incomplete — retrying automatically',
				calls: "calls",
				refresh: "Refresh",
				refreshing: "Refreshing…",
			},
		};

		/** Pick the dictionary for one active locale id ('zh-CN', 'en-US', ...). */
		function copyFor(active) {
			return String(active ?? "").toLowerCase().indexOf("zh") === 0 ? COPY.zh : COPY.en;
		}

		/* ------------------------------------------------------------------ *
		 * Formatting
		 * ------------------------------------------------------------------ */

		/** Compact token count: 12345 -> 12.3k, 1234567 -> 1.23M. */
		function formatTokens(value) {
			if (!Number.isFinite(value) || value <= 0) return "0";
			if (value < 1_000) return String(value);
			if (value < 1_000_000) return trimNumber(value / 1_000) + "k";
			if (value < 1_000_000_000) return trimNumber(value / 1_000_000) + "M";
			return trimNumber(value / 1_000_000_000) + "B";
		}

		function trimNumber(value) {
			return value >= 100
				? String(Math.round(value))
				: value.toFixed(value >= 10 ? 1 : 2).replace(/\.?0+$/, "");
		}

		/** `¥11.74` / `$3.20` / `EUR 4.00`. */
		function formatMoney(currency, amount) {
			const code = String(currency ?? "").toUpperCase();
			const text = String(amount ?? "");
			if (code === "CNY") return "¥" + text;
			if (code === "USD") return "$" + text;
			return (code === "" ? "" : code + " ") + text;
		}

		/** Countdown to the next period flip, rounded up to the displayed unit. */
		function formatRemaining(ms, copy) {
			if (ms < 60_000) return copy.second(Math.max(1, Math.ceil(ms / 1_000)));
			const total = Math.ceil(ms / 60_000);
			const hh = Math.floor(total / 60);
			const mm = total % 60;
			return hh > 0 ? copy.hourMinute(hh, mm) : copy.minuteOnly(mm);
		}

		/* ------------------------------------------------------------------ *
		 * Data
		 * ------------------------------------------------------------------ */

		/**
		 * Request identity for one account call. The Host derives its Platform
		 * request headers from exactly these three fields; the locale is the
		 * active UI language, which the Host reduces to the wire locale.
		 */
		function accountMetadata(ctx) {
			let active = "zh-CN";
			try {
				active = ctx.locale.getSnapshot().active ?? active;
			} catch {
				// A locale service that is not up yet only costs the header value.
			}
			return {
				version: CLIENT_VERSION,
				locale: String(active),
				timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
			};
		}

		/**
		 * Unwrap one Remote call. The client Remote layer answers with an
		 * `{ ok, value }` outcome, but a bare value is accepted too so the card
		 * survives a protocol variant instead of rendering an error.
		 */
		function unwrapOutcome(outcome) {
			if (outcome !== null && typeof outcome === "object" && "ok" in outcome) {
				return outcome.ok ? outcome.value : null;
			}
			return outcome === undefined ? null : outcome;
		}

		/** Reject `promise` once `ms` elapse, so a stalled Remote call cannot hang the card. */
		function withDeadline(promise, ms, label) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms);
				promise.then(
					(value) => {
						clearTimeout(timer);
						resolve(value);
					},
					(error) => {
						clearTimeout(timer);
						reject(error);
					},
				);
			});
		}

		/** One-line reason for a degraded read, carried into the headline tooltip. */
		function reasonOf(error) {
			if (error === null || error === undefined) return "unknown error";
			return error instanceof Error ? error.message : String(error);
		}

		/**
		 * Read the signed-in DeepSeek account's recharge wallets.
		 * @returns `{ kind, reason?, wallets, bonusWallets }`; `kind` is one of
		 *   `ready` | `signed-out` | `failed` | `unavailable`. It never rejects and
		 *   never stays pending past {@link BALANCE_TIMEOUT_MS}.
		 */
		async function readAccountBalance(ctx) {
			try {
				const remote = ctx.remote;
				const account = remote === undefined || remote === null ? undefined : remote.account;
				if (account === undefined || typeof account.getBalance !== "function") {
					return { kind: "unavailable", reason: "no account Remote", wallets: [], bonusWallets: [] };
				}
				const value = unwrapOutcome(
					await withDeadline(account.getBalance(accountMetadata(ctx)), BALANCE_TIMEOUT_MS, "account balance"),
				);
				if (value === null || value === undefined) {
					return { kind: "signed-out", wallets: [], bonusWallets: [] };
				}
				if (value.status === "ready") {
					return {
						kind: "ready",
						wallets: Array.isArray(value.value) ? value.value : [],
						bonusWallets: Array.isArray(value.bonusWallets) ? value.bonusWallets : [],
					};
				}
				return { kind: "failed", reason: "account service reported " + String(value.status), wallets: [], bonusWallets: [] };
			} catch (error) {
				return { kind: "failed", reason: reasonOf(error), wallets: [], bonusWallets: [] };
			}
		}

		/**
		 * Read one overview endpoint. A 404 means the host half behind it is not
		 * there: `unavailable`, not an error, so the caller can try the other
		 * endpoint instead of pinning a failure to the foot.
		 * @param path - the endpoint to read.
		 * @param force - post to the refresh route so the host runs a probe cycle.
		 * @returns `{ status, today, probe }` where `probe` is the official
		 *   DeepSeek provider balance probe — the card's primary balance source.
		 */
		async function readUsageOnce(path, force) {
			try {
				const response = force
					? await fetch(path, {
							method: "POST",
							signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
						})
					: await fetch(path, {
							signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
						});
				if (!response.ok) {
					return { status: response.status === 404 ? "unavailable" : "failed", today: null, probe: null };
				}
				const document = await response.json();
				const todayDoc = document?.usage?.today;
				const today = todayDoc?.totals ?? null;
				const unpricedCalls = Number(todayDoc?.unpricedCalls) || 0;
				const backfillPartial = todayDoc?.backfill?.complete === false;
				const holidays = Array.isArray(document?.billing?.holidays) ? document.billing.holidays : null;
				const providers = Array.isArray(document?.providers) ? document.providers : [];
				let probe = null;
				for (const row of providers) {
					if (row?.provider !== "deepseek-official" && row?.provider !== "deepseek") continue;
					if (row.balance === undefined || row.balance === null) continue;
					probe = row.balance;
					break;
				}
				return { status: "ready", today, probe, holidays, unpricedCalls, backfillPartial };
			} catch {
				return { status: "failed", today: null, probe: null };
			}
		}

		/**
		 * Read today's ledger totals and the provider balance probe. This plugin's
		 * own host half answers first; @linxin666/dsh-usage is consulted only when
		 * that route is missing, so both the standalone and the coexisting
		 * deployment render the same three lines.
		 * @param force - post to the refresh route so the host runs a probe cycle.
		 * @returns `{ status, today, probe }`.
		 */
		async function readUsage(force) {
			const primary = await readUsageOnce(force ? USAGE_REFRESH_PATH : USAGE_OVERVIEW_PATH, force);
			if (primary.status !== "unavailable") return primary;
			return readUsageOnce(force ? FALLBACK_REFRESH_PATH : FALLBACK_OVERVIEW_PATH, force);
		}

		/**
		 * Resolve the headline balance, probe first.
		 *
		 * The API-key probe reports the same DeepSeek account and is the source
		 * that actually answers on this deployment, so it is authoritative; the
		 * account Remote is only consulted when the probe carries no balance, so
		 * a signed-in-only setup still reads a number. Never rejects, and never
		 * stays pending past {@link BALANCE_TIMEOUT_MS}.
		 * @param ctx - client root context.
		 * @param probe - the provider balance fact from {@link readUsage}.
		 * @returns `{ kind, currency?, amount?, source?, reason? }` with `kind`
		 *   one of `ready` | `empty` | `signed-out` | `failed`.
		 */
		async function resolveBalance(ctx, probe) {
			if (probe !== null && probe !== undefined && probe.totalBalance !== undefined) {
				return { kind: "ready", currency: probe.currency, amount: probe.totalBalance, source: "probe" };
			}
			const account = await readAccountBalance(ctx);
			if (account.kind === "ready") {
				const wallet = headlineWallet(account.wallets, account.bonusWallets);
				if (wallet === undefined) return { kind: "empty" };
				return { kind: "ready", currency: wallet.currency, amount: wallet.balance, source: "account" };
			}
			if (account.kind === "signed-out") return { kind: "signed-out" };
			return { kind: "failed", reason: account.reason };
		}

		/* ------------------------------------------------------------------ *
		 * Store
		 * ------------------------------------------------------------------ */

		/** A minimal external store: one immutable snapshot plus React subscribers. */
		function createStore() {
			let snapshot = {
				balance: { kind: "loading" },
				usageStatus: "loading",
				today: null,
				unpricedCalls: 0,
				backfillPartial: false,
			};
			const listeners = new Set();
			return {
				getSnapshot: () => snapshot,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				set(patch) {
					let changed = false;
					for (const key of Object.keys(patch)) {
						if (patch[key] !== snapshot[key]) {
							changed = true;
							break;
						}
					}
					if (!changed) return;
					snapshot = Object.assign({}, snapshot, patch);
					for (const listener of Array.from(listeners)) {
						try {
							listener();
						} catch {
							// One broken subscriber must not stop the others.
						}
					}
				},
			};
		}

		/* ------------------------------------------------------------------ *
		 * View
		 * ------------------------------------------------------------------ */

		/** The wallet the headline shows: CNY first, then USD, then whatever exists. */
		function headlineWallet(wallets, bonusWallets) {
			const all = [];
			for (const wallet of wallets) all.push(wallet);
			for (const wallet of bonusWallets) all.push(wallet);
			for (const preferred of ["CNY", "USD"]) {
				for (const wallet of all) {
					if (String(wallet?.currency ?? "").toUpperCase() === preferred) return wallet;
				}
			}
			return all.length > 0 ? all[0] : undefined;
		}

		/** A valley or a summit. Text remains legible when colours are disabled. */
		function PeriodArt({ peak }) {
			return h("svg", {
				className: "dsag-art", viewBox: "0 0 38 24", width: 38, height: 24,
				"aria-hidden": "true", focusable: "false", fill: "currentColor",
			},
				h("circle", { cx: peak ? 28 : 18, cy: peak ? 7 : 9, r: 5, fill: peak ? "#ffb335" : "#7fdbbb" }),
				h("path", { opacity: .32, d: peak
					? "M0 23 9 11 16 17 24 9 38 23Z"
					: "M0 23 0 9 Q7 7 14 14 T26 12 Q32 6 38 7V23Z" }),
				h("path", { opacity: .65, d: peak
					? "M0 23 14 3 Q15 1 17 4 L31 23Z"
					: "M0 23 0 11 Q6 10 12 15 T25 19L31 23Z" }),
				h("path", { d: peak
					? "M0 23 9 13 14 18 21 10 32 17 38 23Z"
					: "M6 23 Q15 22 23 16 T38 11 V23Z" }),
				peak && h("path", { fill: "white", opacity: .85, d: "M11 9 15.4 2.7 20 9 16 7 14 9 13 7.8Z" }),
			);
		}

		/** Small wallet glyph beside the card title. */
		function WalletIcon() {
			return h(
				"svg",
				{
					viewBox: "0 0 16 16",
					width: 14,
					height: 14,
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.3,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					"aria-hidden": "true",
				},
				h("path", { d: "M2.5 5.5A1.6 1.6 0 0 1 4.1 3.9h7.2" }),
				h("rect", { x: 2.5, y: 5, width: 11, height: 7.6, rx: 1.7 }),
				h("circle", { cx: 11.2, cy: 8.8, r: 0.85, fill: "currentColor", stroke: "none" }),
			);
		}

		/** Circular-arrow glyph for the manual refresh control. */
		function RefreshIcon() {
			return h(
				"svg",
				{
					viewBox: "0 0 24 24",
					width: 14,
					height: 14,
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 2,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					"aria-hidden": "true",
				},
				h("path", { d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }),
				h("path", { d: "M21 3v5h-5" }),
			);
		}

		/** Total tokens of a ledger bucket (billed input + output). */
		function totalTokens(totals) {
			return (
				(totals.inputTokens ?? 0) +
				(totals.cacheReadTokens ?? 0) +
				(totals.cacheWriteTokens ?? 0) +
				(totals.outputTokens ?? 0)
			);
		}

		/** The one card: balance headline, the peak/off-peak state, today's usage. */
		function AccountGlanceCard(props) {
			const store = props.store;
			const locale = props.locale;
			const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot);

			// Locale switches re-render the copy without re-registering the entry.
			const [, bump] = React.useState(0);
			React.useEffect(() => {
				try {
					return locale.subscribe(() => bump((count) => count + 1));
				} catch {
					return undefined;
				}
			}, [locale]);

			// The countdown ticks locally; nothing is refetched for it.
			const [now, setNow] = React.useState(() => Date.now());
			React.useEffect(() => {
				const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
				return () => window.clearInterval(timer);
			}, []);

			// Manual refresh: local to this card, so the cadence loops stay quiet.
			const [busy, setBusy] = React.useState(false);
			const refreshNow = () => {
				if (busy || typeof props.refresh !== "function") return;
				setBusy(true);
				Promise.resolve()
					.then(() => props.refresh())
					.catch(() => {
						// A failed refresh keeps the last values; the next poll retries.
					})
					.then(() => setBusy(false));
			};

			let active = "";
			try {
				active = locale.getSnapshot().active ?? "";
			} catch {
				// Falls through to the English dictionary.
			}
			const copy = copyFor(active);

			const balance = state.balance;
			let balanceText;
			let balanceTitle;
			if (balance.kind === "ready") {
				balanceText = formatMoney(balance.currency, balance.amount);
				// The source is one hover away instead of a mark on the number.
				balanceTitle = balance.source === "account" ? copy.sourceAccount : copy.sourceProbe;
			} else if (balance.kind === "loading") {
				balanceText = copy.loading;
			} else if (balance.kind === "empty") {
				balanceText = copy.noWallet;
			} else {
				balanceText = balance.kind === "signed-out" ? copy.signedOut : copy.failed;
				if (balance.reason !== undefined) balanceTitle = copy.failureTitle(balance.reason);
			}

			// Pricing follows the model id, never the provider route, so the one
			// DeepSeek official peak / off-peak clock is always the right one.
			const period = deepseekPeriodAt(now);
			const remaining = formatRemaining(period.boundaryMs - now, copy);
			const badgeText = period.peak ? copy.peak : copy.offPeak;
			const countdownText = (period.peak ? copy.toOffPeak : copy.toPeak) + " " + remaining;
			let usageText;
			let usageTitle;
			let usageCostText = null;
			if (state.usageStatus === "loading") {
				usageText = copy.loading;
			} else if (state.usageStatus !== "ready") {
				usageText = copy.usageUnavailable;
				// A dead line with no explanation is what an installer sees first;
				// name the missing half on hover.
				usageTitle = copy.usageUnavailableTitle;
			} else if (state.today === null || (state.today.calls ?? 0) === 0) {
				usageText = copy.usageNone;
			} else {
				const tokens = formatTokens(totalTokens(state.today));
				const calls = String(state.today.calls);
				// Coerced: a host that ships the cost as a decimal string must not
				// take the whole card down on `.toFixed`.
				const cost = Number(state.today.cost ?? 0);
				const priced = Number.isFinite(cost) && cost > 0;
				const unpricedCalls = Number(state.unpricedCalls) || 0;
				if (priced) {
					usageCostText = (unpricedCalls > 0 ? "≥" : "≈") + "¥" + cost.toFixed(2);
					usageText = copy.usage(usageCostText, tokens, calls);
					usageTitle = unpricedCalls > 0 ? copy.usagePartialTitle : copy.usageEstimateTitle;
				} else {
					usageText = copy.usageNoCost(tokens, calls);
					usageTitle = copy.usageUnpricedTitle;
				}
			}
			if (state.backfillPartial === true && state.usageStatus === "ready") {
				usageTitle = (usageTitle === undefined ? "" : usageTitle) + copy.backfillPartialNote;
			}
			// Emphasise the money figure inside the ledger line while keeping its
			// text identical: the spend is the number the card exists to show.
			const usageElement = usageCostText !== null && usageText !== undefined && usageText.includes(usageCostText)
				? h(
						"span",
						{ className: "dsag-dim dsag-usage", "data-dsh-part": "usage", title: usageTitle },
						usageText.slice(0, usageText.indexOf(usageCostText)),
						h("b", { className: "dsag-cost" }, usageCostText),
						h("span", { className: "dsag-meta" },
							h("span", { className: "dsag-divider" }, " · "),
							usageText.slice(usageText.indexOf(usageCostText) + usageCostText.length).replace(/^ · /, ""),
						),
					)
				: h("span", { className: "dsag-dim", "data-dsh-part": "usage", title: usageTitle }, usageText);

			return h(
				"div",
				{
					[CARD_ATTR]: "",
					className: "dsag-card " + (period.peak ? "dsag-card--peak" : "dsag-card--off"),
				},
				h(
					"div",
					{ className: "dsag-head" },
					h(
						"span",
						{ className: "dsag-id" },
						h("span", { className: "dsag-glyph" }, h(WalletIcon)),
						h("span", { className: "dsag-title" }, copy.title),
					),
					h("span", { className: "dsag-value", "data-ready": balance.kind === "ready" ? "true" : "false", title: balanceTitle },
						/^[¥$]/.test(balanceText)
							? [h("span", { className: "dsag-symbol", key: "currency" }, balanceText[0]), balanceText.slice(1)]
							: balanceText,
					),
					h(
						"button",
						{
							type: "button",
							className: "dsag-refresh",
							"data-dsh-part": "refresh",
							"data-busy": busy ? "true" : undefined,
							disabled: busy,
							"aria-label": busy ? copy.refreshing : copy.refresh,
							title: busy ? copy.refreshing : copy.refresh,
							onClick: refreshNow,
						},
						h(RefreshIcon),
					),
				),
				h(
					"div",
					{ className: "dsag-line dsag-clock", title: copy.clockTitle, lang: copy === COPY.zh ? "zh" : "en" },
					h(
						"span",
						{ className: period.peak ? "dsag-badge dsag-peak" : "dsag-badge dsag-off" },
						h(PeriodArt, { peak: period.peak }),
						badgeText,
					),
					h("span", { className: "dsag-dim", "data-dsh-part": "countdown" }, countdownText),
				),
				h(
					"div",
					{ className: "dsag-line dsag-foot" },
					usageElement,
				),
			);
		}

		/* ------------------------------------------------------------------ *
		 * Styles
		 * ------------------------------------------------------------------ */

		/**
		 * Card styling, built from the live theme tokens so it follows light/dark.
		 * The `footerActions` rule is the one shell-level tweak: that container is
		 * a single non-wrapping flex row, so the card claims a full row of its own
		 * and the shell's other foot actions keep the row above it.
		 */
		const STYLE_TEXT = [
			'[class*="footerActions"]{flex-wrap:wrap}',
			// The shell renders list-slot entries without a wrapper element, so the
			// card is a direct flex child; the :has() twin keeps the same geometry
			// if a future shell wraps entries.
			'[class*="footerActions"] > *:has([data-dsh-account-glance]){flex:1 1 100%;width:100%;min-width:0}',
			// All component styles are scoped to the card. DSH provides the theme.
			`
[data-dsh-account-glance]{
 --paper:var(--dsw-alias-bg-layer-1, Canvas);
 --accent:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 40%,#008f86);
 --ink:color-mix(in srgb,var(--accent) 50%,currentColor);
 container:dsag / inline-size; box-sizing:border-box; width:100%; min-width:0; flex:1 1 100%;
 display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.17fr); align-items:center;
 margin:2px 0 6px; padding:7px 11px 6px; border-radius:14px;
 color:inherit;
 background:
  radial-gradient(ellipse 84% 130% at 100% -15%,color-mix(in srgb,var(--accent) 16%,transparent),transparent 92%),
  linear-gradient(115deg,color-mix(in srgb,var(--accent) 8%,var(--paper)),color-mix(in srgb,var(--accent) 3%,var(--paper)));
 border:1px solid color-mix(in srgb,var(--ink) 13%,transparent);
 box-shadow:0 2px 4px #08183208;
 font:inherit; font-size:12px; line-height:1.35; font-variant-numeric:tabular-nums lining-nums;
}
[data-dsh-account-glance].dsag-card--peak{
 --accent:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 60%,#f56b24);
 --ink:color-mix(in srgb,var(--accent) 44%,currentColor);
}
[data-dsh-account-glance] {
 & .dsag-id, & .dsag-badge, & .dsag-foot {display:flex;align-items:center}
 & .dsag-head{display:grid;grid-template-columns:max-content minmax(0,auto);align-items:center;justify-content:start;min-width:0}
 & .dsag-id{grid-area:1/1;gap:4px;opacity:.72}
 & .dsag-title{font-size:11.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 & .dsag-glyph{display:flex}
 & .dsag-glyph svg{width:14px;height:14px}
 & .dsag-value{grid-area:2/1/3/-1;font-size:22px;font-weight:680;line-height:25px;letter-spacing:-.035em;overflow-wrap:anywhere;min-width:0}
 & .dsag-symbol{font-size:.72em;margin-right:2px;line-height:1}
 & .dsag-value[data-ready=false]{font-size:12px;font-weight:550;opacity:.75}
 & .dsag-refresh{appearance:none;display:grid;place-items:center;flex:none;grid-area:1/2;width:24px;height:24px;margin:-2px 0 -2px 1px;
   background:transparent;border:0;padding:0;border-radius:6px;color:inherit;cursor:pointer;opacity:.65;transition:background-color .15s,opacity .15s}
 & .dsag-refresh svg{width:12px;height:12px}
 & .dsag-refresh:hover{opacity:1;background:color-mix(in srgb,currentColor 8%,transparent)}
 & .dsag-refresh:active{transform:scale(.93)}
 & .dsag-refresh:focus-visible{opacity:1;outline:2px solid var(--ink);outline-offset:-1px}
 & .dsag-refresh[disabled]{opacity:.5;cursor:progress}
 & .dsag-refresh[data-busy=true] svg{animation:dsag-spin .85s linear infinite}
 & .dsag-clock{display:grid;justify-items:end;gap:4px;text-align:right;min-width:0}
 & .dsag-badge{gap:6px;font-size:12.5px;font-weight:660;line-height:19px;color:var(--ink)}
 & .dsag-clock:lang(en) .dsag-badge{font-size:11px;gap:4px}
 & .dsag-clock:lang(en) .dsag-art{width:20px}
 & .dsag-art{display:block;width:26px;height:17px;color:var(--accent);border-radius:4px;overflow:hidden}
 & [data-dsh-part=countdown]{opacity:.76;font-size:11px;line-height:17px}
 & .dsag-foot{grid-column:1/-1;margin-top:7px;border-top:1px solid color-mix(in srgb,var(--ink) 13%,transparent);
   padding:6px 0 0;min-height:17px;line-height:17px;font-size:11px}
 & .dsag-foot .dsag-dim{width:100%;overflow-wrap:anywhere;opacity:.78}
 & .dsag-foot .dsag-usage{display:flex;align-items:baseline;flex-wrap:wrap;column-gap:4px;opacity:1}
 & .dsag-cost{font-weight:670;font-size:12.5px}
 & .dsag-meta{margin-left:auto;font-size:11px;opacity:.76}
 & .dsag-divider{display:none}
}
@container dsag (max-width:239px){
 [data-dsh-account-glance] .dsag-clock:lang(en) .dsag-art{display:none}
}
@container dsag (max-width:228px){
 [data-dsh-account-glance] .dsag-art{width:21px}
 [data-dsh-account-glance] .dsag-value{font-size:19px}
 [data-dsh-account-glance] [data-dsh-part=countdown]{font-size:10.5px}
 [data-dsh-account-glance] .dsag-badge{gap:4px;font-size:11px}
 [data-dsh-account-glance] .dsag-meta{font-size:10.5px}
}
@container dsag (max-width:204px){
 [data-dsh-account-glance] .dsag-glyph{display:none}
 [data-dsh-account-glance] .dsag-art{width:18px}
 [data-dsh-account-glance] .dsag-meta{font-size:10px}
 [data-dsh-account-glance] .dsag-cost{font-size:11.5px}
}
@keyframes dsag-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){
 [data-dsh-account-glance] .dsag-refresh[data-busy=true] svg{animation:none}
 [data-dsh-account-glance] .dsag-refresh{transition:none}
 [data-dsh-account-glance] .dsag-refresh:active{transform:none}
}
`,
			// The 56px rail keeps no room for a block: hide the card with the column.
			COLLAPSED_ATTR + " [data-dsh-account-glance]{display:none !important}",
			// dsh-usage seats its own glance on this exact row; this card owns it now.
			'[data-dsh-plugin="usage"][data-dsh-part="foot-card"]{display:none !important}',
		].join("");

		/**
		 * Install this instance's stylesheet; returns its disposer. An element
		 * left behind by a previous instance (an HMR reload whose teardown lands
		 * after the new apply) is dropped first, so the surviving instance always
		 * owns exactly one live sheet.
		 */
		function installStyles() {
			if (typeof document === "undefined") return () => {};
			const stale = document.getElementById(STYLE_ID);
			if (stale !== null) stale.remove();
			const style = document.createElement("style");
			style.id = STYLE_ID;
			style.textContent = STYLE_TEXT;
			(document.head ?? document.documentElement).appendChild(style);
			return () => {
				style.remove();
			};
		}

		/* ------------------------------------------------------------------ *
		 * Sources
		 * ------------------------------------------------------------------ */

		/**
		 * Keep the store fresh on one cadence, paused while the tab is hidden (the
		 * foot is permanently mounted, so an unguarded loop would poll a
		 * background page forever). The same closure exposes the card's manual
		 * refresh, which bypasses the cadence and forces a host probe cycle.
		 * @returns `{ stop, refresh }`; `refresh` settles once the cycle has.
		 */
		function startSources(ctx, store) {
			let timer;
			let retryTimer;
			let failedAttempts = 0;
			let stopped = false;

			const clearRetry = () => {
				if (retryTimer !== undefined) window.clearTimeout(retryTimer);
				retryTimer = undefined;
			};

			const scheduleRetry = () => {
				if (stopped || retryTimer !== undefined) return;
				if (failedAttempts >= RETRY_DELAYS_MS.length) return;
				const delay = RETRY_DELAYS_MS[failedAttempts];
				failedAttempts += 1;
				retryTimer = window.setTimeout(() => {
					retryTimer = undefined;
					if (stopped) return;
					void load(false);
				}, delay);
			};

			const load = async (force) => {
				clearRetry();
				const read = await readUsage(force);
				if (read.holidays) applyHolidayList(read.holidays);
				const balance = await resolveBalance(ctx, read.probe);
				if (stopped) return;
				store.set({
					balance,
					usageStatus: read.status,
					today: read.today,
					unpricedCalls: read.unpricedCalls ?? 0,
					backfillPartial: read.backfillPartial === true,
				});
				if (read.status === "ready") {
					failedAttempts = 0;
					return;
				}
				// A host that is still mounting after a hot reload can fail the first
				// read; retry shortly instead of leaving the card dead for 60 seconds.
				scheduleRetry();
			};

			const start = () => {
				if (stopped || timer !== undefined) return;
				void load(false);
				timer = window.setInterval(() => void load(false), USAGE_POLL_MS);
			};
			const pause = () => {
				if (timer !== undefined) window.clearInterval(timer);
				timer = undefined;
				clearRetry();
			};
			const onVisibility = () => {
				if (document.visibilityState === "visible") start();
				else pause();
			};

			if (document.visibilityState === "visible") start();
			document.addEventListener("visibilitychange", onVisibility);

			return {
				/** The manual refresh: force the probe cycle and re-resolve. */
				refresh: async () => {
					if (stopped) return;
					await load(true);
				},
				stop: () => {
					stopped = true;
					pause();
					document.removeEventListener("visibilitychange", onVisibility);
				},
			};
		}

		/* ------------------------------------------------------------------ *
		 * Plugin body
		 * ------------------------------------------------------------------ */

		exports.inject = ["slots", "locale", "remote"];

		/**
		 * Client plugin body: install the stylesheet, seed the card's store, start
		 * its poll loop, and claim the sidebar foot row above Settings.
		 * @param ctx - client root context.
		 */
		exports.apply = function apply(ctx) {
			const disposeStyles = installStyles();
			const store = createStore();
			const sources = startSources(ctx, store);

			const face = () => ({ store, locale: ctx.locale, refresh: sources.refresh });

			ctx.slots.inject("sidebar.footer.action", () => {
				try {
					const unregister = ctx.slots.register(
						{
							name: "sidebar.footer.action",
							id: ENTRY_ID,
							// Last in the fold: the wrapped card keeps the row directly
							// above the shell's Settings / account row.
							order: 50,
							inject: face,
						},
						AccountGlanceCard,
					);
					return () => {
						unregister();
					};
				} catch {
					// A shell without this seat leaves the plugin inert, not broken.
					return () => {};
				}
			});

			ctx.effect(
				() => () => {
					sources.stop();
					disposeStyles();
				},
				"account-glance: sidebar foot card lifetime",
			);
		};

		return module.exports;
	},
});
