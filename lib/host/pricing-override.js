/**
 * Per-profile model price overrides: `<DSH_HOME>/account-glance/pricing.json`.
 *
 * Pricing stays model-only (never keyed by provider). The file lets a profile
 * correct or add a model's CNY list price without editing the package:
 *
 *   {
 *     "models": {
 *       "deepseek-v4.1-flash-1214": {
 *         "cacheHit": { "offPeak": 0.02, "peak": 0.04 },
 *         "inputMiss": { "offPeak": 1, "peak": 2 },
 *         "output": { "offPeak": 4, "peak": 8 }
 *       }
 *     }
 *   }
 *
 * All prices are CNY per million tokens. A field may be a single non-negative
 * number (same in both periods) or an `{ offPeak, peak }` pair; a missing or
 * malformed field inherits the built-in row for that model (v4-pro → pro row,
 * other DeepSeek models → flash row). An unknown model id with a valid entry is
 * priced as well. Malformed files are ignored: the built-in table stays in
 * effect, so a typo can never break accounting.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The data-directory file that carries the model override. */
export const PRICING_OVERRIDE_FILE = "pricing.json";

/** The three billable buckets, each with an offPeak / peak column. */
const PRICE_FIELDS = ["cacheHit", "inputMiss", "output"];

let overrides = new Map();

/**
 * Coerce one `number | { offPeak, peak }` field to a complete pair, or
 * undefined when the value is not a usable non-negative price.
 */
function normalizePair(value) {
	if (typeof value === "number") {
		return Number.isFinite(value) && value >= 0 ? { offPeak: value, peak: value } : undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const offPeak = value.offPeak;
	const peak = value.peak;
	if (typeof offPeak !== "number" || !Number.isFinite(offPeak) || offPeak < 0) return undefined;
	if (typeof peak !== "number" || !Number.isFinite(peak) || peak < 0) return undefined;
	return { offPeak, peak };
}

/**
 * Parse and validate an untrusted pricing.json document. Never throws.
 * @param value - the parsed JSON value.
 * @returns a map of model id → partial price row (only usable fields).
 */
export function normalizePricingOverride(value) {
	const map = new Map();
	const models = value !== null && typeof value === "object" ? value.models : undefined;
	if (models === null || typeof models !== "object" || Array.isArray(models)) return map;
	for (const [model, entry] of Object.entries(models)) {
		if (typeof model !== "string" || model.length === 0 || model.length > 200) continue;
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = {};
		let usable = false;
		for (const field of PRICE_FIELDS) {
			const pair = normalizePair(entry[field]);
			if (pair !== undefined) {
				row[field] = pair;
				usable = true;
			}
		}
		if (usable) map.set(model, row);
	}
	return map;
}

/** The override row for one model id, or undefined when none is active. */
export function pricingOverrideFor(model) {
	return typeof model === "string" ? overrides.get(model) : undefined;
}

/** Replace the active overrides (mostly a test seam). */
export function setPricingOverrides(next) {
	overrides = next instanceof Map ? next : normalizePricingOverride(next);
}

/** Restore the built-in table (no overrides). */
export function resetPricingOverrides() {
	overrides = new Map();
}

/**
 * Merge the profile's pricing.json into the price table in effect.
 * @param dir - the plugin's data directory (`<DSH_HOME>/account-glance`).
 * @returns how many models were applied, and why a file was ignored.
 */
export function loadPricingOverride(dir) {
	const file = join(dir, PRICING_OVERRIDE_FILE);
	if (!existsSync(file)) return { models: 0 };
	let document;
	try {
		document = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return { models: 0, error: `${PRICING_OVERRIDE_FILE} is not readable JSON` };
	}
	const parsed = normalizePricingOverride(document);
	if (parsed.size === 0) return { models: 0, error: `${PRICING_OVERRIDE_FILE} names no usable model price` };
	overrides = parsed;
	return { models: parsed.size };
}
