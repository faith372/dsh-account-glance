/**
 * DeepSeek official peak / off-peak pricing and the clock behind the card's
 * second line.
 *
 * Derived from @linxin666/dsh-usage 0.4.4 (Apache-2.0,
 * https://github.com/zhu1090093659/dsh-web) — `src/core/pricing.ts`. Changed:
 * the ledger day key is derived from the same Beijing clock (upstream buckets
 * by host-local date, which can disagree with the billing column on a host
 * outside UTC+8), and `isDeepSeekRoute` replaces the whole adapter registry.
 *
 * Policy (api-docs.deepseek.com pricing page): peak hours are Beijing time
 * Monday-Friday 09:00-12:00 and 14:00-18:00; every other hour — nights,
 * weekends, and every Chinese statutory public holiday in full — is off-peak
 * and billed at half the peak price. All prices are CNY per million tokens.
 *
 * Pricing follows the model, not the provider route: any route that serves a
 * DeepSeek model id is priced from this table (the flash row for flash and
 * other DeepSeek ids, the v4-pro row for ids containing `v4-pro`), while
 * non-DeepSeek models (qwen, kimi, gpt, ...) stay unpriced (0). A third-party
 * route may bill differently, so the amount is an estimate against DeepSeek's
 * published list price and clock.
 */

import { isHolidayDate } from "./holidays.js";
import { pricingOverrideFor } from "./pricing-override.js";

/** One peak window in minutes-of-day, Beijing time. */
const PEAK_WINDOWS = [
	{ from: 9 * 60, to: 12 * 60 },
	{ from: 14 * 60, to: 18 * 60 },
];

/** Beijing is UTC+8 year-round (no DST), so a fixed shift is exact. */
const BEIJING_UTC_OFFSET_MS = 8 * 3_600_000;

/** One price row in CNY per million tokens, split by billing period. */
const FLASH_PRICE = {
	cacheHit: { offPeak: 0.02, peak: 0.04 },
	inputMiss: { offPeak: 1.0, peak: 2.0 },
	output: { offPeak: 4.0, peak: 8.0 },
};

/** `deepseek-v4-pro`: still sold on its own published row, never folded into flash. */
const PRO_PRICE = {
	cacheHit: { offPeak: 0.15, peak: 0.3 },
	inputMiss: { offPeak: 4.5, peak: 9.0 },
	output: { offPeak: 13.5, peak: 27.0 },
};

/** The official DeepSeek API origin: the only account its balance endpoint reports. */
export const DEEPSEEK_API_ORIGIN = "https://api.deepseek.com";

/**
 * Route keys that belong to the DeepSeek official family: `deepseek-official`
 * is the live llm-deepseek route, `deepseek` the configurable-catalog alias
 * that resolves the same credential.
 */
const DEEPSEEK_ROUTE_IDS = ["deepseek", "deepseek-official"];

/** Whether a provider route key belongs to the DeepSeek official family. */
export function isDeepSeekRoute(provider) {
	return DEEPSEEK_ROUTE_IDS.includes(provider);
}

/**
 * Whether a model id names a DeepSeek model. Pricing is by model, not by the
 * provider route that serves it: `ali`, `vstec` and `deepseek-official` with a
 * `deepseek-*` id all use the same published DeepSeek row. Non-DeepSeek models
 * (qwen, kimi, gpt, ...) stay unpriced.
 * @param model - the provider-owned model id.
 * @returns true for a DeepSeek model id.
 */
export function isDeepSeekModel(model) {
	return typeof model === "string" && /deepseek/i.test(model);
}

/**
 * Whether a model has a price: every DeepSeek model uses the built-in table,
 * and a profile's pricing.json may add any other exact model id. Provider
 * routes never enter this decision.
 * @param model - the provider-owned model id.
 * @returns true when the model is priced (built-in or overridden).
 */
export function hasModelPrice(model) {
	return isDeepSeekModel(model) || pricingOverrideFor(model) !== undefined;
}

/** The peak window containing a minute-of-day, if any. */
function withinWindow(minuteOfDay) {
	return PEAK_WINDOWS.find((window) => minuteOfDay >= window.from && minuteOfDay < window.to);
}

/**
 * The DeepSeek billing period at `ms`, plus when it next flips. The clock is
 * Beijing time regardless of the host timezone. `boundaryMs` is the instant the
 * current period ends — the window's close while peaking, the next window's
 * open otherwise.
 * @param ms - epoch milliseconds.
 * @returns `{ peak, boundaryMs }`.
 */
export function deepseekPeriodAt(ms) {
	const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS);
	const weekday = shifted.getUTCDay();
	const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
	const current = !isPublicHoliday(ms) && weekday >= 1 && weekday <= 5 ? withinWindow(minuteOfDay) : undefined;
	if (current !== undefined) {
		return {
			peak: true,
			boundaryMs: ms + (current.to - minuteOfDay) * 60_000 - shifted.getUTCSeconds() * 1000 - shifted.getUTCMilliseconds(),
		};
	}
	// Next window start: later today (weekdays only), else the following days'
	// first morning window, skipping weekends and public holidays. The 21-day
	// bound covers the longest holiday break and terminates on a malformed clock.
	for (let dayOffset = 0; dayOffset < 21; dayOffset += 1) {
		const day = new Date(ms + BEIJING_UTC_OFFSET_MS + dayOffset * 86_400_000);
		if (day.getUTCDay() < 1 || day.getUTCDay() > 5) continue;
		const realDayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - BEIJING_UTC_OFFSET_MS;
		if (isPublicHoliday(realDayStart)) continue;
		for (const window of PEAK_WINDOWS) {
			if (dayOffset === 0 && window.from <= minuteOfDay) continue;
			return { peak: false, boundaryMs: realDayStart + window.from * 60_000 };
		}
	}
	return { peak: false, boundaryMs: ms + 86_400_000 };
}

/**
 * The Beijing calendar date (`YYYY-MM-DD`) of an instant. The ledger uses this
 * so a day's cost column and the day it is filed under always agree with the
 * billing clock the card shows.
 * @param ms - epoch milliseconds.
 * @returns the date key.
 */
export function beijingDateKey(ms) {
	const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS);
	const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
	const day = String(shifted.getUTCDate()).padStart(2, "0");
	return `${shifted.getUTCFullYear()}-${month}-${day}`;
}

/**
 * The instant of the Beijing midnight that opens `ms`'s day.
 * @param ms - epoch milliseconds.
 * @returns epoch milliseconds of 00:00 Beijing on the same date.
 */
export function beijingDayStart(ms) {
	const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS);
	return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - BEIJING_UTC_OFFSET_MS;
}

/**
 * Whether an instant falls on a Chinese statutory public holiday, where the
 * whole day is billed at the off-peak rate. The calendar lives in
 * `holidays.js`, which a profile can extend without a release.
 * @param ms - epoch milliseconds.
 * @returns true on a holiday date.
 */
export function isPublicHoliday(ms) {
	return isHolidayDate(beijingDateKey(ms));
}

/**
 * The price row for a model id: the built-in flash / pro row, with any usable
 * fields from `<DSH_HOME>/account-glance/pricing.json` merged on top. Fields
 * missing from an override keep the built-in value; the built-in tables are
 * never mutated.
 */
function priceFor(model) {
	const base = model.includes("v4-pro") ? PRO_PRICE : FLASH_PRICE;
	const override = pricingOverrideFor(model);
	if (override === undefined) return base;
	const row = {};
	for (const field of ["cacheHit", "inputMiss", "output"]) {
		row[field] = {
			offPeak: override[field]?.offPeak ?? base[field].offPeak,
			peak: override[field]?.peak ?? base[field].peak,
		};
	}
	return row;
}

/** One call's CNY spend under one price row and one billing column. */
function spendAt(totals, price, column) {
	const spend = (totals.cacheReadTokens * price.cacheHit[column]
		+ (totals.inputTokens + totals.cacheWriteTokens) * price.inputMiss[column]
		+ totals.outputTokens * price.output[column]) / 1_000_000;
	return Math.round(spend * 1e6) / 1e6;
}

/**
 * Estimate one call's DeepSeek spend in CNY from its token totals, priced in the
 * billing period at `atMs`. Uncatalogued model ids take the flash-class row.
 * @param model - the provider-owned model id.
 * @param totals - the token totals of one call.
 * @param atMs - the fold instant.
 * @returns CNY, rounded to micro-CNY.
 */
export function deepseekModelSpend(model, totals, atMs) {
	const price = priceFor(model, atMs);
	const period = deepseekPeriodAt(atMs);
	const column = period.peak ? "peak" : "offPeak";
	return spendAt(totals, price, column);
}

/**
 * Which price book prices a model, if any. Every priced model (built-in
 * DeepSeek, or an exact override added through pricing.json) uses the
 * "deepseek" CNY book; unpriced models return undefined so their cost stays 0.
 * @param model - provider-owned model id.
 * @returns "deepseek" | undefined.
 */
export function pricingSourceFor(model) {
	return hasModelPrice(model) ? "deepseek" : undefined;
}

/**
 * Estimate one call's CNY spend from its model, or 0 when the model has no
 * price. The provider route is deliberately not consulted: the same model id
 * is priced the same on `ali`, `vstec`, or the official route.
 * @param model - provider-owned model id.
 * @param totals - the token totals of one call.
 * @param atMs - the call instant.
 * @returns CNY, or 0 when unpriced.
 */
export function usageSpend(model, totals, atMs) {
	if (!hasModelPrice(model)) return 0;
	return deepseekModelSpend(model, totals, atMs);
}
