/**
 * The `admin` route: EmDash's admin sends every Block Kit interaction of the
 * plugin's pages and dashboard widget here (`page_load`, `block_action`,
 * `form_submit`, each with the `page` it came from) and renders the blocks
 * it answers. Each page lives in `src/pages/`.
 */
import type { PluginContext } from "emdash/plugin";
import { errorMessage } from "./context.js";
import { PAGES, type PageEnv, WIDGET } from "./pages/common.js";
import { emailsPage } from "./pages/emails.js";
import { ordersPage } from "./pages/orders.js";
import { overviewPage } from "./pages/overview.js";
import { productsPage } from "./pages/products.js";
import { supportersPage } from "./pages/supporters.js";
import { tiersPage } from "./pages/tiers.js";
import { webhooksPage } from "./pages/webhooks.js";
import { supportersWidget } from "./pages/widget.js";
import { type BlockResponse, banner, type Interaction, parseInteraction } from "./ui.js";

type PageHandler = (interaction: Interaction, env: PageEnv) => Promise<BlockResponse>;

const HANDLERS: Record<string, PageHandler> = {
	[PAGES.overview]: overviewPage,
	[PAGES.tiers]: tiersPage,
	[PAGES.products]: productsPage,
	[PAGES.supporters]: supportersPage,
	[PAGES.orders]: ordersPage,
	[PAGES.emails]: emailsPage,
	[PAGES.webhooks]: webhooksPage,
	[WIDGET]: supportersWidget,
};

export async function adminRoute(
	routeCtx: { input: unknown; user?: { id: string } | undefined },
	ctx: PluginContext,
): Promise<BlockResponse> {
	const interaction = parseInteraction(routeCtx.input);
	const handler = interaction ? HANDLERS[interaction.page] : undefined;
	if (!interaction || !handler) {
		return { blocks: [banner("error", "This page doesn't exist.")] };
	}
	try {
		return await handler(interaction, { ctx, user: routeCtx.user, now: new Date() });
	} catch (error) {
		const message = errorMessage(error);
		ctx.log.error(`Payments admin ${interaction.page} failed: ${message}`);
		return {
			blocks: [banner("error", "Something went wrong.", message)],
			toast: { message: "Something went wrong.", type: "error" },
		};
	}
}
