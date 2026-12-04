/**
 * What the admin pages share: their paths, the request environment, and the
 * navigation between them.
 */
import type { PluginContext } from "emdash/plugin";
import { actions, type Block, pageLink } from "../ui.js";

export const PAGES = {
	overview: "/overview",
	tiers: "/tiers",
	products: "/products",
	supporters: "/supporters",
	orders: "/orders",
	emails: "/linked-emails",
	webhooks: "/webhooks",
} as const;

export const WIDGET = "widget:supporters";

/** What every page gets: the plugin context, the admin, and the time of the request. */
export interface PageEnv {
	ctx: PluginContext;
	user: { id: string } | undefined;
	now: Date;
}

const LABELS: Record<string, string> = {
	[PAGES.overview]: "Overview",
	[PAGES.tiers]: "Tiers",
	[PAGES.products]: "Products",
	[PAGES.supporters]: "Supporters",
	[PAGES.orders]: "Orders",
	[PAGES.emails]: "Linked emails",
	[PAGES.webhooks]: "Webhook log",
};

/** Links to the other payments pages. */
export function nav(current: string): Block {
	return actions(
		Object.entries(LABELS)
			.filter(([path]) => path !== current)
			.map(([path, label]) => pageLink(label, path, "secondary")),
	);
}
