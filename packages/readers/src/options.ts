/**
 * Options for `readers()` and the runtime config derived from them.
 *
 * The runtime config travels in the auth provider descriptor's `config`
 * (JSON), so every route and page reads the same values from
 * `emdash.config.authProviders` at request time.
 */

/** The auth provider ID: routes live under `/_emdash/api/auth/readers/`. */
export const PROVIDER_ID = "readers";
/** The plugin ID of the settings plugin (config installs). */
export const PLUGIN_ID = "mm-readers";
/** Kept in step with package.json by scripts/sync-versions.mjs at release (a test checks it). */
export const VERSION = "0.1.0";
export const PACKAGE = "@matterandmotion/emdash-readers";

/** EmDash role levels. Readers are Subscribers; anything from Contributor up is staff. */
export const ROLE_SUBSCRIBER = 10;
export const ROLE_CONTRIBUTOR = 20;

/** Whether a role is staff (Contributor and above), or unknown, which counts as staff. */
export function isStaffRole(role: unknown): boolean {
	return typeof role !== "number" || role >= ROLE_CONTRIBUTOR;
}

/**
 * The most sign-in emails the whole site sends in an hour, until an
 * administrator changes the setting.
 */
export const DEFAULT_SIGN_IN_EMAILS_PER_HOUR = 100;

/** How long a sign-in link works. */
export const TOKEN_TTL_MS = 15 * 60 * 1000;
/** How long an account-deletion link works. */
export const DELETE_TOKEN_TTL_MS = 15 * 60 * 1000;

/** The pages the integration injects. */
export const PATHS = {
	signIn: "/sign-in",
	checkEmail: "/sign-in/check-email",
	account: "/account",
	signOut: "/sign-out",
	exportData: "/account/export",
	deleteAccount: "/account/delete",
	accountDeleted: "/account/deleted",
	displayName: "/account/name",
} as const;

/**
 * Who may create an account:
 * - `open`: anyone who proves an email address;
 * - `invite`: only addresses on the invite list (existing accounts can always sign in);
 * - `domains`: only addresses at the allowed domains.
 */
export type SignUpPolicy = "open" | "invite" | "domains";
export const SIGN_UP_POLICIES: readonly SignUpPolicy[] = ["open", "invite", "domains"];

export interface RateLimitRule {
	/** Requests allowed per window. */
	max: number;
	/** Window length in seconds (fixed windows). */
	windowSeconds: number;
}

export interface ReadersOptions {
	/**
	 * The sign-up policy until an admin saves the plugin's settings.
	 * Default `"open"`.
	 */
	signUp?: SignUpPolicy;
	/** Default allowed domains for the `domains` policy, such as `["example.org"]`. */
	allowedDomains?: string[];
	/** Rate limits for sending sign-in links. */
	rateLimits?: {
		/**
		 * Per email address, counted by a salted hash. A `+tag` in the address
		 * doesn't make a new one (`me+1@…` counts as `me@…`). Default 3 per 15
		 * minutes.
		 */
		perEmail?: RateLimitRule;
		/** Per client network (IPv4 address or IPv6 /64), counted by a salted hash. Default 20 per hour. */
		perIp?: RateLimitRule;
		/** Data exports per account. Default 5 per hour. */
		exportsPerAccount?: RateLimitRule;
		/** Account-deletion emails per account. Default 3 per 15 minutes. */
		deletionEmailsPerAccount?: RateLimitRule;
		/** Display-name changes per account (on the account page). Default 10 per hour. */
		nameChangesPerAccount?: RateLimitRule;
	};
	/** Where readers land after signing in, unless the sign-in form named a page. Default `/account`. */
	afterSignIn?: string;
	/** Where readers land after signing out. Default `/`. */
	afterSignOut?: string;
	/**
	 * A layout component for the injected pages, relative to the project root
	 * (for example `"./src/layouts/Base.astro"`). It receives `title` and
	 * `description` props and the page in its default slot. Default: a plain
	 * layout that ships with the package.
	 */
	layout?: string;
	/**
	 * Pages to inject. Set one to `false` to leave it out. A page the site
	 * already has at the same path (in `src/pages`) is never injected.
	 */
	pages?: {
		signIn?: boolean;
		checkEmail?: boolean;
		account?: boolean;
		signOut?: boolean;
		exportData?: boolean;
		deleteAccount?: boolean;
		accountDeleted?: boolean;
		displayName?: boolean;
	};
	/**
	 * Plugins that hold per-reader data, by plugin ID (such as
	 * `"mm-payments"`), in the order account deletion purges them. Each must
	 * implement the hub-only `account/purge` route, and should implement
	 * `account/export` (see the README). The first failure stops the run, so
	 * list a target whose purge can't be undone outside the site (such as
	 * `mm-payments`, which cancels subscriptions) last. Default: none.
	 */
	purgeTargets?: string[];
}

/** What routes and pages read at request time (JSON-serialisable). */
export interface RuntimeConfig {
	pluginId: string;
	signUp: SignUpPolicy;
	allowedDomains: string[];
	rateLimits: {
		perEmail: RateLimitRule;
		perIp: RateLimitRule;
		exportsPerAccount: RateLimitRule;
		deletionEmailsPerAccount: RateLimitRule;
		nameChangesPerAccount: RateLimitRule;
	};
	afterSignIn: string;
	afterSignOut: string;
	purgeTargets: string[];
}

export const DEFAULT_RATE_LIMITS = {
	perEmail: { max: 3, windowSeconds: 15 * 60 },
	perIp: { max: 20, windowSeconds: 60 * 60 },
	exportsPerAccount: { max: 5, windowSeconds: 60 * 60 },
	deletionEmailsPerAccount: { max: 3, windowSeconds: 15 * 60 },
	nameChangesPerAccount: { max: 10, windowSeconds: 60 * 60 },
} as const satisfies RuntimeConfig["rateLimits"];

function isPolicy(value: unknown): value is SignUpPolicy {
	return typeof value === "string" && (SIGN_UP_POLICIES as readonly string[]).includes(value);
}

function rule(value: unknown, fallback: RateLimitRule): RateLimitRule {
	if (!value || typeof value !== "object") return { ...fallback };
	const { max, windowSeconds } = value as Partial<RateLimitRule>;
	return {
		max:
			typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : fallback.max,
		windowSeconds:
			typeof windowSeconds === "number" && Number.isFinite(windowSeconds) && windowSeconds >= 1
				? Math.floor(windowSeconds)
				: fallback.windowSeconds,
	};
}

/** A local path that can't be turned into a redirect to another site. */
export function safeLocalPath(value: unknown, fallback: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 512) return fallback;
	if (!value.startsWith("/") || value.startsWith("//")) return fallback;
	// Browsers treat backslashes as slashes and drop tabs and newlines.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
	return value;
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** Plugin IDs as EmDash accepts them (config IDs such as `mm-payments`, registry IDs `r_…`). */
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** Purge targets: valid plugin IDs, each once, in the order given. */
function targetList(value: unknown): string[] {
	return [
		...new Set(
			stringList(value)
				.map((id) => id.trim())
				.filter((id) => PLUGIN_ID_RE.test(id)),
		),
	];
}

/** Options → runtime config, with defaults filled in. Also accepts an already-resolved config. */
export function resolveConfig(options: unknown): RuntimeConfig {
	const o = (options && typeof options === "object" ? options : {}) as Record<string, unknown>;
	const limits = (o.rateLimits && typeof o.rateLimits === "object" ? o.rateLimits : {}) as Record<
		string,
		unknown
	>;
	return {
		pluginId: typeof o.pluginId === "string" && o.pluginId ? o.pluginId : PLUGIN_ID,
		signUp: isPolicy(o.signUp) ? o.signUp : "open",
		allowedDomains: stringList(o.allowedDomains)
			.map((domain) => domain.trim().toLowerCase())
			.filter(Boolean),
		rateLimits: {
			perEmail: rule(limits.perEmail, DEFAULT_RATE_LIMITS.perEmail),
			perIp: rule(limits.perIp, DEFAULT_RATE_LIMITS.perIp),
			exportsPerAccount: rule(limits.exportsPerAccount, DEFAULT_RATE_LIMITS.exportsPerAccount),
			deletionEmailsPerAccount: rule(
				limits.deletionEmailsPerAccount,
				DEFAULT_RATE_LIMITS.deletionEmailsPerAccount,
			),
			nameChangesPerAccount: rule(
				limits.nameChangesPerAccount,
				DEFAULT_RATE_LIMITS.nameChangesPerAccount,
			),
		},
		afterSignIn: safeLocalPath(o.afterSignIn, PATHS.account),
		afterSignOut: safeLocalPath(o.afterSignOut, "/"),
		purgeTargets: targetList(o.purgeTargets),
	};
}

/** The runtime config from EmDash's config (`emdash.config.authProviders`). */
export function configFromEmDash(emdashConfig: unknown): RuntimeConfig {
	const providers = (emdashConfig as { authProviders?: Array<{ id?: string; config?: unknown }> })
		?.authProviders;
	const provider = Array.isArray(providers)
		? providers.find((p) => p?.id === PROVIDER_ID)
		: undefined;
	return resolveConfig(provider?.config);
}
