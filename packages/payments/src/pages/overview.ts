/**
 * Overview and setup: what's missing, the webhook URLs and events to give
 * Stripe, Patreon and Ko-fi, the restricted key's permissions, counts, and
 * deliveries that failed. Patreon's campaign and tier IDs can be looked up
 * here, the Patreon check started, and the Patreon token renewed.
 */
import { overview } from "../admin.js";
import type { RenewalOutcome } from "../patreon-auth.js";
import { listCampaigns, renewPatreonToken, startReconcile } from "../patreon-sync.js";
import { listOf } from "../settings.js";
import {
	actionOf,
	actions,
	type Block,
	type BlockResponse,
	banner,
	button,
	code,
	context,
	fields,
	header,
	type Interaction,
	link,
	pageLink,
	plural,
	section,
	stats,
	table,
	tabs,
	when,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

/** What the restricted key needs, as Stripe's dashboard names it. */
export const STRIPE_KEY_PERMISSIONS = [
	"Write: Checkout Sessions, Customer portal, Subscriptions",
	"Read: Customers, PaymentIntents, Charges, Invoices, Prices",
];

type Overview = Awaited<ReturnType<typeof overview>>;

export function failedEventsTable(events: Overview["failedEvents"]): Block {
	return table({
		columns: [
			{ key: "receivedAt", label: "Received", format: "relative_time" },
			{ key: "provider", label: "Provider", format: "badge" },
			{ key: "type", label: "Event", format: "code" },
			{ key: "attempts", label: "Attempts", format: "number" },
			{ key: "lastError", label: "Last error" },
		],
		rows: events.map((event) => ({
			receivedAt: event.receivedAt,
			provider: event.provider,
			type: event.type,
			attempts: event.attempts,
			lastError: event.lastError ?? "",
		})),
		pageAction: "overview:failed-page",
		emptyText: "No failed deliveries.",
	});
}

/**
 * A webhook URL to show: `ctx.url()` gives a bare path when the site's URL
 * isn't set (as on a dev server), so say where the site's address goes.
 */
function webhookUrl(url: string): string {
	return url.startsWith("/") ? `https://<your site>${url}` : url;
}

function siteUrlNote(data: Overview): Block[] {
	return data.webhookUrl.startsWith("/")
		? [
				banner(
					"alert",
					"The site's URL isn't set, so these addresses start with <your site>.",
					"Set the site's URL in EmDash's settings (or siteUrl in its config), or put the site's public address in front.",
				),
			]
		: [];
}

function stripePanel(data: Overview): Block[] {
	return [
		fields([
			["Mode", data.mode === "live" ? "Live" : data.mode === "test" ? "Test" : "No API key yet"],
			["Webhook events", plural(data.webhookEvents.length, "event", "events")],
		]),
		section("Webhook URL (add an endpoint with a snapshot payload in Stripe's Workbench):"),
		code(webhookUrl(data.webhookUrl)),
		section("Events to send to it:"),
		code(data.webhookEvents.join("\n")),
		section("Restricted key permissions:"),
		code(STRIPE_KEY_PERMISSIONS.join("\n")),
		context(
			"Paste the key (rk_…) and the endpoint's signing secret (whsec_…) into the plugin's settings. The site needs EMDASH_ENCRYPTION_KEY to save them.",
		),
		actions([link("Open the settings", { kind: "plugin-settings" }, "secondary")]),
	];
}

const STATE_LABELS = {
	ok: "Working",
	refreshing: "Renewing now",
	needs_reconnect: "Needs reconnecting",
} as const;

/** The token's renewal, the hold, and what the webhook check found. */
function connectionFields(connection: Overview["patreon"]["connection"]): Array<[string, string]> {
	if (!connection.renews) {
		return connection.missing.length > 0
			? [
					[
						"Token renewal",
						`Off: add ${listOf(connection.missing)} to have the plugin renew the access token`,
					],
				]
			: [];
	}
	const rows: Array<[string, string]> = [
		[
			"Token renewal",
			connection.state === null
				? "Not checked yet"
				: connection.state === "refreshing" && !connection.renewing
					? "A renewal was interrupted; it's tried again at the next use"
					: STATE_LABELS[connection.state],
		],
		[
			"Access token expires",
			connection.expiresAt ? when(connection.expiresAt) : "Unknown until the first renewal",
		],
		["Last renewal", connection.refreshedAt ? when(connection.refreshedAt) : "Not yet"],
		[
			"Last renewal error",
			connection.lastError ? `${when(connection.lastErrorAt)}: ${connection.lastError}` : "",
		],
	];
	return rows;
}

function holdFields(connection: Overview["patreon"]["connection"]): Array<[string, string]> {
	const rows: Array<[string, string]> = [];
	const broken = connection.broken;
	if (broken) {
		rows.push([
			"Connection broke",
			`${when(broken.since)}${broken.fixedAt ? `; working again since ${when(broken.fixedAt)}` : ""}`,
		]);
		rows.push([
			"Access hold",
			broken.holding && broken.holdUntil
				? `Active: Patreon supporters keep the access they had until ${when(broken.holdUntil)}${broken.fixedAt ? ", or until the check under way finishes" : ""}`
				: "Over (14 days passed)",
		]);
	}
	if (connection.webhookCheck) {
		rows.push([
			"Webhook after reconnecting",
			`${when(connection.webhookCheck.at)}: ${connection.webhookCheck.result}`,
		]);
	}
	return rows;
}

function patreonPanel(data: Overview, campaigns: Block[]): Block[] {
	const { reconcile, connection } = data.patreon;
	const lastPass = reconcile.lastPass
		? `${when(reconcile.lastPass.finishedAt)}: ${plural(reconcile.lastPass.members, "member", "members")}, ${reconcile.lastPass.written} written, ${reconcile.lastPass.closed} closed`
		: "Not yet";
	return [
		fields([
			["Set up", data.patreon.configured ? "Yes" : "Not yet"],
			["Campaign ID", data.patreon.campaignId ?? ""],
			["Last full check", lastPass],
			[
				"Check in progress",
				reconcile.pass ? plural(reconcile.pass.pages, "page read", "pages read") : "No",
			],
			[
				"Last run",
				reconcile.lastRun
					? `${when(reconcile.lastRun.at)}${reconcile.lastRun.error ? `: ${reconcile.lastRun.error}` : ""}`
					: "",
			],
			...connectionFields(connection),
			...holdFields(connection),
		]),
		section("Webhook URL (Patreon's webhooks page):"),
		code(webhookUrl(data.patreon.webhookUrl)),
		section("Triggers to tick:"),
		code(data.patreon.webhookEvents.join("\n")),
		context(
			"Paste the client ID, the client secret, the Creator's Access Token and the Creator's Refresh Token (of a client made only for this site), the webhook's secret and the campaign ID into the plugin's settings. Map Patreon tiers to site tiers on the Tiers page.",
		),
		actions([
			button("overview:campaigns", "Find campaign and tier IDs"),
			button("overview:sync", "Check patrons now", { style: "primary" }),
			...(connection.renews ? [button("overview:renew", "Renew now")] : []),
			link("Open the settings", { kind: "plugin-settings" }, "secondary"),
		]),
		...campaigns,
	];
}

function kofiPanel(data: Overview): Block[] {
	return [
		fields([["Set up", data.kofi.configured ? "Yes" : "Not yet"]]),
		section("Webhook URL (Ko-fi's webhooks page, under API):"),
		code(webhookUrl(data.kofi.webhookUrl)),
		context(
			"Paste the Verification Token from the same page (under Advanced) into the plugin's settings. Map Ko-fi tier names on the Tiers page, and shop items on the Products page.",
		),
	];
}

async function campaignBlocks(env: PageEnv): Promise<{ blocks: Block[]; ok: boolean }> {
	const result = await listCampaigns(env.ctx);
	if (!result.ok || !("campaigns" in result)) {
		const message =
			result.error === "not-configured"
				? "Save the Patreon creator access token in the settings first."
				: `Patreon answered: ${"message" in result ? result.message : result.error}`;
		return { blocks: [banner("error", "Couldn't list the campaigns.", message)], ok: false };
	}
	const rows = result.campaigns.flatMap((campaign) => [
		{
			campaign: campaign.name ?? "(untitled)",
			id: campaign.id,
			tier: "Campaign",
			amount: "",
		},
		...campaign.tiers.map((tier) => ({
			campaign: "",
			id: tier.id,
			tier: `${tier.title ?? "(untitled tier)"}${tier.published ? "" : " (unpublished)"}`,
			amount: tier.amountCents === null ? "" : (tier.amountCents / 100).toFixed(2),
		})),
	]);
	return {
		ok: true,
		blocks: [
			header("Patreon campaigns and tiers"),
			table({
				columns: [
					{ key: "campaign", label: "Campaign" },
					{ key: "tier", label: "Tier" },
					{ key: "id", label: "ID", format: "code" },
					{ key: "amount", label: "Amount" },
				],
				rows,
				pageAction: "overview:campaigns-page",
				emptyText: "This token's account has no campaigns.",
			}),
		],
	};
}

const RENEW_TOASTS: Record<
	RenewalOutcome,
	{ message: string; type: "success" | "error" | "info" }
> = {
	renewed: { message: "Renewed the Patreon access token.", type: "success" },
	unsaved: {
		message:
			"Patreon renewed the token, but it couldn't be saved. Paste the client's current tokens.",
		type: "error",
	},
	refused: { message: "Patreon refused to renew the token; see the Patreon tab.", type: "error" },
	failed: {
		message: "Couldn't renew: Patreon was busy or unreachable. Try again later.",
		type: "error",
	},
	busy: { message: "The token is being renewed right now; reload in a minute.", type: "info" },
	"rate-limited": {
		message: "Patreon asked to wait before the next request; try again later.",
		type: "error",
	},
	"needs-reconnect": {
		message: "Patreon refused this token earlier. Paste the client's current tokens first.",
		type: "error",
	},
	"no-budget": { message: "Couldn't renew in this request; try again.", type: "error" },
	unavailable: {
		message: "Add the client ID, the client secret and both creator tokens first.",
		type: "error",
	},
};

export async function overviewPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	const action = actionOf(interaction);
	let campaigns: Block[] = [];
	let toastMessage: { message: string; type: "success" | "error" | "info" } | null = null;
	if (action === "overview:campaigns") {
		const result = await campaignBlocks(env);
		campaigns = result.blocks;
		if (!result.ok) toastMessage = { message: "Couldn't list the campaigns.", type: "error" };
	} else if (action === "overview:sync") {
		const result = await startReconcile(env.ctx);
		toastMessage = result.ok
			? { message: "The Patreon check starts within a minute.", type: "success" }
			: {
					message: "Save the Patreon access token and campaign ID first.",
					type: "error",
				};
	} else if (action === "overview:renew") {
		const result = await renewPatreonToken(env.ctx);
		toastMessage =
			"outcome" in result && result.outcome
				? RENEW_TOASTS[result.outcome]
				: RENEW_TOASTS.unavailable;
	}

	const data = await overview(env.ctx);
	const problems =
		data.problems.length > 0
			? data.problems.map((problem) => banner("alert", problem))
			: [banner("default", "Nothing to fix.", "Payments are set up.")];
	const patreonTab =
		action === "overview:campaigns" || action === "overview:sync" || action === "overview:renew";
	const blocks: Block[] = [
		header("Payments"),
		nav(PAGES.overview),
		...problems,
		...siteUrlNote(data),
		stats([
			{ label: "Tiers", value: data.counts.tiers },
			{ label: "Customers", value: data.counts.customers },
			{ label: "Active memberships", value: data.counts.activeMemberships },
			{ label: "Orders", value: data.counts.orders },
		]),
		tabs(
			[
				{ label: "Stripe", blocks: stripePanel(data) },
				{ label: "Patreon", blocks: patreonPanel(data, campaigns) },
				{ label: "Ko-fi", blocks: kofiPanel(data) },
			],
			patreonTab ? 1 : 0,
		),
		header("Failed deliveries"),
		context(
			"Deliveries that failed to apply wait for the provider to send them again (Stripe and Patreon retry for days, Ko-fi a few times).",
		),
		failedEventsTable(data.failedEvents),
		actions([pageLink("Open the webhook log", PAGES.webhooks, "secondary")]),
	];
	return toastMessage ? { blocks, toast: toastMessage } : { blocks };
}
