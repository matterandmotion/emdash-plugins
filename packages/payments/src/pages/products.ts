/**
 * Products: things bought once, with the Stripe prices and Ko-fi shop items
 * that give each one.
 */
import { deleteProduct, saveProduct } from "../admin.js";
import { allProducts } from "../context.js";
import { type Product, productPrices, productShopItems } from "../products.js";
import {
	actionOf,
	actions,
	type Block,
	type BlockResponse,
	banner,
	button,
	confirm,
	context,
	type FormField,
	form,
	freshId,
	header,
	type Interaction,
	idPrefix,
	table,
	text,
	textInput,
	toast,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";
import { slugify } from "./tiers.js";

const NEW = "product-form:new";
const EDIT = "product-form:edit:";

export function productError(result: { error: string; detail?: string }): string {
	const detail = result.detail ?? "";
	switch (result.error) {
		case "invalid-slug":
			return "The slug takes lowercase letters, digits, - and _ (up to 64), starting with a letter or digit.";
		case "invalid-name":
			return "Give the product a name (up to 100 characters).";
		case "invalid-price":
			return `"${detail}" isn't a Stripe price ID (price_…).`;
		case "invalid-shop-item":
			return `"${detail}" isn't a Ko-fi shop item code (the last part of ko-fi.com/s/…).`;
		case "too-many-items":
			return "A product takes up to 20 prices and shop items.";
		case "price-in-use":
			return `That Stripe price already gives the product "${detail}".`;
		case "shop-item-in-use":
			return `That shop item already gives the product "${detail}".`;
		case "used-by-tier":
			return `A reference is already used by the tier "${detail}".`;
		case "too-many-products":
			return "The site has the most products it can have (100).";
		default:
			return `Couldn't save the product (${result.error}).`;
	}
}

interface FormValues {
	name: string;
	slug: string;
	description: string;
	stripePrices: string;
	kofiShopItems: string;
}

function render(products: Product[], extra: Block[], showAdd = true): Block[] {
	return [
		header("Products"),
		nav(PAGES.products),
		context(
			"Products are bought once (an ebook, a bundle, an archive pass). Pages ask for one by its slug. A Stripe price or Ko-fi shop item gives one product, never a tier.",
		),
		table({
			columns: [
				{ key: "name", label: "Product" },
				{ key: "slug", label: "Slug", format: "code" },
				{ key: "stripe", label: "Stripe prices" },
				{ key: "kofi", label: "Ko-fi shop items" },
				{ key: "edit", label: "", format: "element" },
				{ key: "remove", label: "", format: "element" },
			],
			rows: products.map((product) => ({
				name: product.name,
				slug: product.slug,
				stripe: productPrices(product).join(", "),
				kofi: productShopItems(product).join(", "),
				edit: button("products:edit", "Edit", { value: product.slug }),
				remove: button("products:delete", "Delete", {
					style: "danger",
					value: product.slug,
					confirm: confirm(
						`Delete the product "${product.name}"?`,
						"Its prices and shop items stop giving access at once, also to earlier buyers. Re-create it with the same slug and their purchases count again.",
						"Delete",
					),
				}),
			})),
			pageAction: "products:page",
			emptyText: "No products yet.",
		}),
		...(showAdd ? [actions([button("products:new", "Add a product", { style: "primary" })])] : []),
		...extra,
	];
}

function formBlocks(editing: Product | null, values: FormValues): Block[] {
	const fieldList: FormField[] = [textInput("name", "Name", { value: values.name })];
	if (!editing) {
		fieldList.push(
			textInput("slug", "Slug (optional)", {
				value: values.slug,
				placeholder: "made from the name; pages ask for the product by it",
			}),
		);
	}
	fieldList.push(
		textInput("description", "Description (optional)", {
			value: values.description,
			multiline: true,
		}),
		textInput("stripePrices", "Stripe price IDs (one-time), separated by commas", {
			value: values.stripePrices,
			placeholder: "price_1Abc…",
		}),
		textInput("kofiShopItems", "Ko-fi shop item codes, separated by commas", {
			value: values.kofiShopItems,
			placeholder: "the last part of ko-fi.com/s/…",
		}),
	);
	return [
		header(editing ? `Edit "${editing.name}"` : "Add a product"),
		...(editing ? [context(`Slug: ${editing.slug} (pages ask for the product by it).`)] : []),
		form(freshId(editing ? `${EDIT}${editing.slug}` : NEW), fieldList, [
			"Save product",
			"products:save",
		]),
		actions([button("products:cancel", "Cancel")]),
	];
}

function valuesOf(product: Product): FormValues {
	return {
		name: product.name,
		slug: product.slug,
		description: product.description ?? "",
		stripePrices: productPrices(product).join(", "),
		kofiShopItems: productShopItems(product).join(", "),
	};
}

async function save(
	interaction: Extract<Interaction, { type: "form_submit" }>,
	env: PageEnv,
): Promise<BlockResponse> {
	const prefix = idPrefix(interaction.blockId);
	const editSlug = prefix.startsWith(EDIT) ? prefix.slice(EDIT.length) : null;
	const raw = interaction.values;
	const values: FormValues = {
		name: text(raw.name, 200),
		slug: text(raw.slug, 100),
		description: text(raw.description, 1000),
		stripePrices: text(raw.stripePrices, 5000),
		kofiShopItems: text(raw.kofiShopItems, 5000),
	};
	const result =
		values.name === ""
			? ({ ok: false, error: "invalid-name" } as const)
			: await saveProduct(
					{
						slug: editSlug ?? (values.slug || slugify(values.name)),
						name: values.name,
						description: values.description,
						stripePrices: values.stripePrices,
						kofiShopItems: values.kofiShopItems,
					},
					env.ctx,
				);
	const products = await allProducts(env.ctx);
	if (!result.ok) {
		const editing = editSlug ? (products.find((item) => item.slug === editSlug) ?? null) : null;
		const message = productError(result as { error: string; detail?: string });
		return toast(
			render(products, [banner("error", message), ...formBlocks(editing, values)], false),
			message,
			"error",
		);
	}
	return toast(render(products, []), `Saved "${values.name}".`);
}

export async function productsPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	if (interaction.type === "form_submit" && interaction.action === "products:save") {
		return save(interaction, env);
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	if (action === "products:delete") {
		const slug = text(value, 100);
		const result = await deleteProduct({ slug }, env.ctx);
		const products = await allProducts(env.ctx);
		return result.ok && result.deleted
			? toast(render(products, []), `Deleted the product "${slug}".`)
			: toast(render(products, []), "That product is already gone.", "error");
	}
	const products = await allProducts(env.ctx);
	if (action === "products:edit") {
		const product = products.find((item) => item.slug === text(value, 100));
		if (!product) return toast(render(products, []), "That product is gone.", "error");
		return { blocks: render(products, formBlocks(product, valuesOf(product)), false) };
	}
	if (action === "products:new") {
		const blank = { name: "", slug: "", description: "", stripePrices: "", kofiShopItems: "" };
		return { blocks: render(products, formBlocks(null, blank), false) };
	}
	return { blocks: render(products, []) };
}
