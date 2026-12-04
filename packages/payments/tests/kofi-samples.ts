/**
 * Sample Ko-fi webhook payloads, in the shape of the sample on Ko-fi's
 * webhooks page (ko-fi.com/manage/webhooks, Advanced) and the field list in
 * the apis.io Ko-fi AsyncAPI description (apis.io/asyncapis/ko-fi/ko-fi-asyncapi).
 * Ko-fi posts them form-encoded as `data=<json>`. Tokens, IDs and people are
 * made up.
 */

export const KOFI_TOKEN = "00000000-aaaa-4bbb-8ccc-runtimetoken";

export interface KofiShape {
	messageId?: string;
	transactionId?: string;
	timestamp?: string;
	type?: "Donation" | "Subscription" | "Commission" | "Shop Order" | string;
	isPublic?: boolean;
	fromName?: string;
	message?: string | null;
	amount?: string;
	currency?: string;
	email?: string | null;
	isSubscriptionPayment?: boolean;
	isFirstSubscriptionPayment?: boolean;
	tierName?: string | null;
	shopItems?: Array<{
		direct_link_code: string;
		variation_name?: string;
		quantity?: number;
	}> | null;
	token?: string;
}

let counter = 0;

export function kofiPayment(shape: KofiShape = {}) {
	counter++;
	return {
		verification_token: shape.token ?? KOFI_TOKEN,
		message_id: shape.messageId ?? `3a1fac0c-f960-4506-a60e-${String(counter).padStart(12, "0")}`,
		timestamp: shape.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
		type: shape.type ?? "Donation",
		is_public: shape.isPublic ?? true,
		from_name: shape.fromName ?? "Jo Example",
		message: shape.message === undefined ? "Keep it up!" : shape.message,
		amount: shape.amount ?? "3.00",
		url: "https://ko-fi.com/Home/CoffeeShop?txid=00000000-1111-2222-3333-444444444444",
		email: shape.email === undefined ? "jo@example.com" : shape.email,
		currency: shape.currency ?? "USD",
		is_subscription_payment: shape.isSubscriptionPayment ?? false,
		is_first_subscription_payment: shape.isFirstSubscriptionPayment ?? false,
		kofi_transaction_id:
			shape.transactionId ?? `00000000-1111-2222-3333-${String(counter).padStart(12, "0")}`,
		shop_items: shape.shopItems ?? null,
		tier_name: shape.tierName ?? null,
		shipping: null,
	};
}

/** The body Ko-fi posts: `data=<json>`, form-encoded. */
export function kofiBody(payload: unknown): string {
	return new URLSearchParams({ data: JSON.stringify(payload) }).toString();
}
