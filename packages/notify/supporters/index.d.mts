import type { PluginDescriptor } from "emdash";

export declare const SUPPORTER_EMAILS_PLUGIN_ID: "mm-supporter-emails";

export interface SupporterEmailsPluginOptions {
	/** Plugin IDs, for registry installs (`r_…`). Defaults: `mm-releases`, `mm-payments`, `mm-notify`. */
	releases?: string;
	payments?: string;
	notify?: string;
	/** The early-access page, with `{collection}`, `{id}`, `{slug}` and `{series}`. Default `/early/{slug}`. */
	earlyPath?: string;
	/** The tier to email when an entry names none. Default: every supporter. */
	defaultTier?: string | null;
	/** Subject, with `{title}` and `{site}`. Default `Early access: {title}`. */
	subject?: string;
	/** The line above the title. */
	intro?: string;
	/** Stop starting new work after this many milliseconds. Default 25 seconds. */
	timeBudgetMs?: number;
	/** A cron expression (UTC). Default every five minutes. */
	schedule?: string;
}

/** The `mm-supporter-emails` plugin descriptor, for `emdash({ plugins: [...] })`. */
export declare function supporterEmails(
	options?: SupporterEmailsPluginOptions,
): PluginDescriptor<SupporterEmailsPluginOptions>;

export default supporterEmails;
