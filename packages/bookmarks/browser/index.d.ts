/** Types for `@matterandmotion/emdash-bookmarks/browser` (see index.js for the markup). */

export interface GuestBookmark {
	collection: string;
	id: string;
	/** ISO time it was saved. */
	at: string;
}

export interface GuestProgress {
	collection: string;
	id: string;
	/** Groups progress per series in the browser; the server reads the entry's own. */
	series: string | null;
	position: number | null;
	at: string;
}

export interface GuestFollow {
	collection: string;
	/** Null follows the whole collection. */
	series: string | null;
	at: string;
}

/** What `localStorage[GUEST_KEY]` holds. */
export interface GuestData {
	v: 1;
	bookmarks: GuestBookmark[];
	progress: GuestProgress[];
	follows: GuestFollow[];
}

export interface MergeResult {
	merged: { bookmarks: number; progress: number; follows: number };
	/** Items the plugin refused for good (`invalid`, `not-found`, `limit`). */
	skipped: Array<{ kind: "bookmarks" | "progress" | "follows"; index: number; reason: string }>;
}

export interface InitOptions {
	/** The plugin's route base. Default `/_emdash/api/plugins/mm-bookmarks`. */
	endpoint?: string;
	/** Where to look for elements. Default `document`. */
	root?: ParentNode;
	/**
	 * Pass `false` when the page knows the visitor is signed out (an uncached
	 * page), to skip asking the server. Leave it out on cached pages.
	 */
	signedIn?: boolean;
}

export declare const GUEST_KEY: string;
export declare const GUEST_LIMITS: Readonly<{
	bookmarks: number;
	progress: number;
	follows: number;
}>;
export declare const DEFAULT_ENDPOINT: string;

/** The guest data saved in this browser (empty when none or unreadable). */
export declare function readGuest(): GuestData;
/** Forgets the guest data saved in this browser. */
export declare function clearGuest(): void;
/** Merges guest data into the signed-in account; null when not signed in. */
export declare function mergeGuest(options?: { endpoint?: string }): Promise<MergeResult | null>;
/** Sets up the bookmark, follow and progress elements on the page. */
export declare function initBookmarks(options?: InitOptions): Promise<{ signedIn: boolean | null }>;
