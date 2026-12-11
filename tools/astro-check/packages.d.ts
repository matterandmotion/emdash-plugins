// Modules that package components import and that only exist inside a site's
// Astro build.

// The layout emdash-readers' pages render in: the site's own layout, given
// readers({ layout }), or else the package's ReaderLayout. Both get the same props.
declare module "virtual:emdash-readers/layout" {
	const Layout: typeof import("../../packages/readers/components/ReaderLayout.astro").default;
	export default Layout;
}
