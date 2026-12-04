/**
 * Ko-fi webhooks. Ko-fi posts `application/x-www-form-urlencoded` with one
 * field, `data`, holding the payment as JSON. The JSON carries the webhook's
 * `verification_token` (shown on the creator's Ko-fi webhooks page), which
 * is the only proof the delivery came from Ko-fi; it's compared in constant
 * time. Ko-fi has no API to read a payment back, so the payload is all there
 * is: each delivery is recorded once by `message_id`, each payment once by
 * `kofi_transaction_id`, and a membership only moves forward in time (the
 * payment's `timestamp` guards the grant write).
 *
 * Ko-fi resends a delivery that isn't answered 200 "a reasonable number of
 * times with the same message_id" (help.ko-fi.com, "Does Ko-fi have an API or
 * webhook?"), so a failure answers 500 and the retry finds the same record.
 *
 * Payload fields (Ko-fi's webhook docs, on the creator's webhooks page under
 * Advanced): verification_token, message_id, timestamp, type (`Donation`,
 * `Subscription`, `Commission`, `Shop Order`), is_public, from_name, message,
 * amount (a decimal string), url, email, currency, is_subscription_payment,
 * is_first_subscription_payment, kofi_transaction_id, shop_items
 * (`[{ direct_link_code, variation_name, quantity }]`), tier_name, shipping.
 */
import { timingSafeEqualStrings } from "@matterandmotion/emdash-plugin-toolkit";
import { kofiTierName } from "../tiers.js";

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const CODE = /^[A-Za-z0-9_-]{1,64}$/;
const CURRENCY = /^[a-z]{3}$/;
const AMOUNT = /^(\d{1,9})(?:\.(\d{1,6}))?$/;
const MAX_NAME = 100;
const MAX_MESSAGE = 500;
const MAX_ITEMS = 50;

export interface KofiPayment {
	verificationToken: string;
	/** Unique per delivery. */
	messageId: string;
	/** Unique per payment. */
	transactionId: string;
	/** When the payment happened, in milliseconds. */
	timestamp: number;
	/** `Donation`, `Subscription`, `Commission` or `Shop Order`. */
	type: string;
	isPublic: boolean;
	fromName: string | null;
	message: string | null;
	/** In the currency's smallest unit; null when unreadable. */
	amount: number | null;
	/** Lowercase ISO 4217. */
	currency: string | null;
	/** Lowercased. */
	email: string | null;
	isSubscriptionPayment: boolean;
	isFirstSubscriptionPayment: boolean;
	/** Normalised as tiers store Ko-fi tier names (`kofiTierName`). */
	tierName: string | null;
	/** Shop items bought, by direct link code (lowercased). */
	shopItems: Array<{ code: string; quantity: number }>;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Trimmed text without control characters, cut to `max`; null when empty. */
function cleanText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters
	const text = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
	return text === "" ? null : text.slice(0, max);
}

/** The `data` field of a form-encoded delivery, parsed as JSON; null when absent or invalid. */
export function readKofiBody(body: Uint8Array): unknown {
	let form: URLSearchParams;
	try {
		form = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(body));
	} catch {
		return null;
	}
	const data = form.get("data");
	if (!data) return null;
	try {
		return JSON.parse(data);
	} catch {
		return null;
	}
}

/** Decimal places of a currency's smallest unit (2 for USD, 0 for JPY). */
export function currencyDigits(currency: string): number {
	try {
		const digits = new Intl.NumberFormat("en", {
			style: "currency",
			currency: currency.toUpperCase(),
		}).resolvedOptions().maximumFractionDigits;
		return typeof digits === "number" && digits >= 0 && digits <= 4 ? digits : 2;
	} catch {
		return 2;
	}
}

/** A decimal amount ("5.00") in the currency's smallest unit (500), without floating point. */
export function toMinorUnits(amount: unknown, currency: string): number | null {
	const text = typeof amount === "number" && Number.isFinite(amount) ? amount.toFixed(6) : amount;
	if (typeof text !== "string") return null;
	const match = AMOUNT.exec(text.trim());
	if (!match) return null;
	const digits = currencyDigits(currency);
	const fraction = (match[2] ?? "").padEnd(digits + 1, "0");
	let units = Number(match[1]) * 10 ** digits + Number(fraction.slice(0, digits) || "0");
	if (Number(fraction[digits]) >= 5) units++;
	return Number.isSafeInteger(units) ? units : null;
}

/** Reads a Ko-fi payment payload; null when it lacks what every payment has. */
export function readKofiPayment(value: unknown): KofiPayment | null {
	const data = record(value);
	if (!data) return null;
	const token = typeof data.verification_token === "string" ? data.verification_token : "";
	const messageId = typeof data.message_id === "string" ? data.message_id.trim() : "";
	const transactionId =
		typeof data.kofi_transaction_id === "string" ? data.kofi_transaction_id.trim() : "";
	const timestamp = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : Number.NaN;
	const type = cleanText(data.type, 40);
	if (!token || !ID.test(messageId) || !ID.test(transactionId) || !type) return null;
	if (!Number.isFinite(timestamp)) return null;
	const currencyText = typeof data.currency === "string" ? data.currency.trim().toLowerCase() : "";
	const currency = CURRENCY.test(currencyText) ? currencyText : null;
	const email =
		typeof data.email === "string" && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(data.email.trim())
			? data.email.trim().toLowerCase()
			: null;
	const shopItems: KofiPayment["shopItems"] = [];
	for (const item of Array.isArray(data.shop_items) ? data.shop_items.slice(0, MAX_ITEMS) : []) {
		const shopItem = record(item);
		const code =
			typeof shopItem?.direct_link_code === "string" ? shopItem.direct_link_code.trim() : "";
		if (!CODE.test(code)) continue;
		const quantity =
			typeof shopItem?.quantity === "number" && Number.isInteger(shopItem.quantity)
				? Math.max(1, shopItem.quantity)
				: 1;
		shopItems.push({ code: code.toLowerCase(), quantity });
	}
	return {
		verificationToken: token,
		messageId,
		transactionId,
		timestamp,
		type,
		isPublic: data.is_public === true,
		fromName: cleanText(data.from_name, MAX_NAME),
		message: cleanText(data.message, MAX_MESSAGE),
		amount: currency ? toMinorUnits(data.amount, currency) : null,
		currency,
		email,
		isSubscriptionPayment: data.is_subscription_payment === true,
		isFirstSubscriptionPayment: data.is_first_subscription_payment === true,
		tierName: kofiTierName(data.tier_name),
		shopItems,
	};
}

/** Whether a delivery's token is the webhook's (constant time). */
export function kofiTokenMatches(expected: string, given: string): boolean {
	return expected.length > 0 && timingSafeEqualStrings(given.trim(), expected);
}

export type KofiAction =
	/** A membership payment: extend the supporter's membership grant. */
	| { kind: "subscription"; tierName: string | null }
	/** A shop order: an order, and a product grant for its items. */
	| { kind: "shop" }
	/** A one-off donation (a tip): an order, and a supporter wall entry when public. */
	| { kind: "donation" }
	/** A paid commission: an order. */
	| { kind: "commission" }
	| { kind: "ignore"; note: string };

export function kofiAction(payment: KofiPayment): KofiAction {
	if (payment.isSubscriptionPayment || payment.type === "Subscription") {
		return { kind: "subscription", tierName: payment.tierName };
	}
	switch (payment.type) {
		case "Donation":
			return { kind: "donation" };
		case "Shop Order":
			return { kind: "shop" };
		case "Commission":
			return { kind: "commission" };
		default:
			return { kind: "ignore", note: `Not used: ${payment.type}.` };
	}
}
