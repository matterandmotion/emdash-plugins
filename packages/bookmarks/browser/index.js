// @ts-check
/**
 * Bookmark and follow buttons and reading progress for any page, with no
 * framework and no build step (an ES module; load it from a `<script>` or
 * import it from site code).
 *
 * Signed-in readers' data goes to the plugin's routes. Guests' data stays in
 * this browser's localStorage (`GUEST_KEY`, format below) and is merged into
 * the account on the first page load after sign-in, then cleared. Whether the
 * reader is signed in is asked of the server, so pages can stay cached.
 *
 * Markup (all attributes are read once, by `initBookmarks()`):
 *
 *   <button data-mm-bookmark data-collection="chapters" data-id="01J…">Bookmark</button>
 *   <button data-mm-follow data-collection="chapters" data-series="the-long-road">Follow</button>
 *   <button data-mm-follow data-collection="posts">Follow all posts</button>
 *   <div data-mm-progress data-collection="chapters" data-id="01J…"
 *        data-series="the-long-road" data-position="3" data-track="scroll"></div>
 *
 * Buttons get `aria-pressed="true|false"`; `<html>` gets
 * `data-mm-bookmarks="account|guest"`. Events on `document`:
 * `mm-bookmarks:ready` ({ signedIn }), `mm-bookmarks:change` ({ kind, on, … }),
 * `mm-bookmarks:merged` ({ merged, skipped }) and `mm-bookmarks:error`
 * ({ kind, error, limit? }; errors are `limit`, `not-found`, `guest-limit`,
 * `network` and the routes' other codes).
 *
 * Guest storage (localStorage[GUEST_KEY], JSON, version 1):
 *
 *   {
 *     "v": 1,
 *     "bookmarks": [{ "collection": "chapters", "id": "01J…", "at": "2026-12-04T10:00:00.000Z" }],
 *     "progress":  [{ "collection": "chapters", "id": "01J…", "series": "the-long-road",
 *                     "position": 0.4, "at": "…" }],
 *     "follows":   [{ "collection": "chapters", "series": "the-long-road", "at": "…" },
 *                   { "collection": "posts", "series": null, "at": "…" }]
 *   }
 *
 * `series` in progress only groups items in the browser (one per series);
 * the server works it out again from the entry. At most `GUEST_LIMITS` items
 * of each kind are kept: new bookmarks and follows beyond that are refused,
 * and the oldest progress is dropped.
 */

export const GUEST_KEY = "mm-bookmarks:guest";
export const GUEST_LIMITS = Object.freeze({ bookmarks: 50, progress: 20, follows: 20 });
export const DEFAULT_ENDPOINT = "/_emdash/api/plugins/mm-bookmarks";
/** Items per merge request (the plugin refuses more). */
const MERGE_BATCH = 6;
/** Scroll progress is sent when it moved at least this much. */
const SCROLL_STEP = 0.02;
/** @type {readonly Kind[]} */
const KINDS = ["bookmarks", "progress", "follows"];

/** @typedef {import("./index.js").GuestData} GuestData */
/** @typedef {import("./index.js").GuestBookmark} GuestBookmark */
/** @typedef {import("./index.js").GuestProgress} GuestProgress */
/** @typedef {import("./index.js").GuestFollow} GuestFollow */
/** @typedef {import("./index.js").InitOptions} InitOptions */
/** @typedef {import("./index.js").MergeResult} MergeResult */
/** @typedef {"bookmarks" | "progress" | "follows"} Kind */

function storage() {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/** @param {unknown} value */
function text(value) {
	return typeof value === "string" && value !== "" ? value : null;
}

/** @param {unknown} value */
function stamp(value) {
	return typeof value === "string" && !Number.isNaN(Date.parse(value))
		? value
		: new Date().toISOString();
}

/** @returns {GuestData} */
function emptyGuest() {
	return { v: 1, bookmarks: [], progress: [], follows: [] };
}

/**
 * The guest data saved in this browser (empty when there is none or it can't
 * be read).
 * @returns {GuestData}
 */
export function readGuest() {
	const data = emptyGuest();
	let raw = null;
	try {
		raw = JSON.parse(storage()?.getItem(GUEST_KEY) ?? "null");
	} catch {
		return data;
	}
	if (!raw || typeof raw !== "object" || raw.v !== 1) return data;
	for (const item of Array.isArray(raw.bookmarks) ? raw.bookmarks : []) {
		const collection = text(item?.collection);
		const id = text(item?.id);
		if (collection && id) data.bookmarks.push({ collection, id, at: stamp(item.at) });
	}
	for (const item of Array.isArray(raw.progress) ? raw.progress : []) {
		const collection = text(item?.collection);
		const id = text(item?.id);
		const position = typeof item?.position === "number" ? item.position : null;
		if (collection && id) {
			data.progress.push({
				collection,
				id,
				series: text(item.series),
				position,
				at: stamp(item.at),
			});
		}
	}
	for (const item of Array.isArray(raw.follows) ? raw.follows : []) {
		const collection = text(item?.collection);
		if (collection)
			data.follows.push({ collection, series: text(item.series), at: stamp(item.at) });
	}
	data.bookmarks = data.bookmarks.slice(-GUEST_LIMITS.bookmarks);
	data.progress = data.progress.slice(-GUEST_LIMITS.progress);
	data.follows = data.follows.slice(-GUEST_LIMITS.follows);
	return data;
}

/** @param {GuestData} data */
function writeGuest(data) {
	const store = storage();
	try {
		if (data.bookmarks.length + data.progress.length + data.follows.length === 0) {
			store?.removeItem(GUEST_KEY);
		} else {
			store?.setItem(GUEST_KEY, JSON.stringify(data));
		}
	} catch {
		// Storage full or blocked: guest data isn't kept.
	}
}

/** Forgets the guest data saved in this browser. */
export function clearGuest() {
	try {
		storage()?.removeItem(GUEST_KEY);
	} catch {
		// Nothing to clear.
	}
}

/** @param {GuestData} data */
function guestSize(data) {
	return data.bookmarks.length + data.progress.length + data.follows.length;
}

/**
 * @param {string} endpoint
 * @param {string} route
 * @param {unknown} body
 * @param {{ keepalive?: boolean }} [init]
 * @returns {Promise<{ status: number, data: Record<string, any> | null }>}
 */
async function call(endpoint, route, body, init = {}) {
	try {
		const response = await fetch(`${endpoint}/${route}`, {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json", "X-EmDash-Request": "1" },
			body: JSON.stringify(body),
			...(init.keepalive ? { keepalive: true } : {}),
		});
		if (!response.ok) return { status: response.status, data: null };
		const json = await response.json();
		return { status: response.status, data: json?.data ?? json };
	} catch {
		return { status: 0, data: null };
	}
}

/** @param {number} status */
function signedOut(status) {
	return status === 401 || status === 403;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} detail
 */
function emit(name, detail) {
	document.dispatchEvent(new CustomEvent(`mm-bookmarks:${name}`, { detail }));
}

/**
 * Merges the guest data saved in this browser into the signed-in reader's
 * account, a few items per request. Merged items (and ones the plugin refused
 * for good) are removed from the browser; the rest stay for the next try.
 * Resolves to null when the reader isn't signed in.
 *
 * @param {{ endpoint?: string }} [options]
 * @returns {Promise<MergeResult | null>}
 */
export async function mergeGuest(options = {}) {
	const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
	/** @type {MergeResult} */
	const total = { merged: { bookmarks: 0, progress: 0, follows: 0 }, skipped: [] };
	// Each round sends up to MERGE_BATCH items and removes them; the guest
	// limits bound the rounds, and the cap here guards against a loop.
	for (let round = 0; round < 20; round++) {
		const data = readGuest();
		if (guestSize(data) === 0) break;
		/** @type {{ bookmarks: GuestBookmark[], progress: GuestProgress[], follows: GuestFollow[] }} */
		const batch = { bookmarks: [], progress: [], follows: [] };
		let room = MERGE_BATCH;
		batch.bookmarks = data.bookmarks.slice(0, room);
		room -= batch.bookmarks.length;
		batch.progress = data.progress.slice(0, room);
		room -= batch.progress.length;
		batch.follows = data.follows.slice(0, room);

		const { status, data: result } = await call(endpoint, "merge", batch);
		if (signedOut(status)) return null;
		if (result?.ok !== true) break;
		/** @type {Array<{ kind: Kind, index: number, reason: string }>} */
		const skipped = Array.isArray(result.skipped) ? result.skipped : [];
		const retry = new Set(
			skipped.filter((item) => item.reason === "busy").map((item) => `${item.kind}:${item.index}`),
		);
		for (const kind of KINDS) total.merged[kind] += Number(result.merged?.[kind] ?? 0);
		total.skipped.push(...skipped.filter((item) => item.reason !== "busy"));

		// Remove what was sent, except items to try again; keep anything saved meanwhile.
		const after = readGuest();
		const keep = (/** @type {Kind} */ kind, /** @type {any} */ item) =>
			!(
				/** @type {any[]} */ (batch[kind]).some(
					(sent, index) => !retry.has(`${kind}:${index}`) && same(kind, sent, item),
				)
			);
		after.bookmarks = after.bookmarks.filter((item) => keep("bookmarks", item));
		after.progress = after.progress.filter((item) => keep("progress", item));
		after.follows = after.follows.filter((item) => keep("follows", item));
		writeGuest(after);
		if (retry.size > 0) break;
	}
	return total;
}

/**
 * @param {Kind} kind
 * @param {any} a
 * @param {any} b
 */
function same(kind, a, b) {
	if (a.collection !== b.collection) return false;
	if (kind === "follows") return (a.series ?? null) === (b.series ?? null);
	if (kind === "progress") return scopeOf(a) === scopeOf(b);
	return a.id === b.id;
}

/** @param {{ series?: string | null, id: string }} item */
function scopeOf(item) {
	return item.series ? `s:${item.series}` : `e:${item.id}`;
}

/**
 * @param {Element} element
 * @param {string} name
 */
function attr(element, name) {
	const value = element.getAttribute(name);
	return value === null || value === "" ? null : value;
}

/** @param {HTMLElement} button @param {boolean} on */
function press(button, on) {
	button.setAttribute("aria-pressed", on ? "true" : "false");
}

function scrollFraction() {
	const max = document.documentElement.scrollHeight - window.innerHeight;
	if (max <= 0) return 1;
	return Math.min(1, Math.max(0, Math.round((window.scrollY / max) * 1000) / 1000));
}

/**
 * Finds the bookmark, follow and progress elements under `root`, loads their
 * state, and wires them up. Safe to call again for new elements (each element
 * is set up once).
 *
 * @param {InitOptions} [options]
 * @returns {Promise<{ signedIn: boolean | null }>}
 */
export async function initBookmarks(options = {}) {
	const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
	const root = options.root ?? document;
	const fresh = (/** @type {string} */ selector) =>
		[...root.querySelectorAll(selector)].filter(
			(element) => element instanceof HTMLElement && !element.dataset.mmReady,
		);
	const bookmarkButtons = /** @type {HTMLElement[]} */ (fresh("[data-mm-bookmark]"));
	const followButtons = /** @type {HTMLElement[]} */ (fresh("[data-mm-follow]"));
	const progressMarks = /** @type {HTMLElement[]} */ (fresh("[data-mm-progress]"));
	for (const element of [...bookmarkButtons, ...followButtons, ...progressMarks]) {
		element.dataset.mmReady = "1";
	}

	// One state request per collection and series on the page.
	/** @type {Map<string, { collection: string, series: string | null, ids: Set<string> }>} */
	const groups = new Map();
	const group = (/** @type {string} */ collection, /** @type {string | null} */ series) => {
		const key = `${collection}\n${series ?? ""}`;
		let found = groups.get(key);
		if (!found) {
			found = { collection, series, ids: new Set() };
			groups.set(key, found);
		}
		return found;
	};
	for (const element of [...followButtons, ...progressMarks]) {
		const collection = attr(element, "data-collection");
		if (collection) group(collection, attr(element, "data-series"));
	}
	for (const button of bookmarkButtons) {
		const collection = attr(button, "data-collection");
		const id = attr(button, "data-id");
		if (!collection || !id) continue;
		const existing = [...groups.values()].find((item) => item.collection === collection);
		(existing ?? group(collection, null)).ids.add(id);
	}

	/** @type {Array<{ group: { collection: string, series: string | null }, state: Record<string, any> }>} */
	let states = [];
	const loadStates = async () => {
		const answers = await Promise.all(
			[...groups.values()].map(async (item) => {
				const ids = [...item.ids].slice(0, 50);
				const { status, data } = await call(endpoint, "state", {
					collection: item.collection,
					...(ids.length > 0 ? { ids } : {}),
					...(item.series ? { series: item.series } : {}),
				});
				return { group: item, status, state: data };
			}),
		);
		states = answers
			.filter((answer) => answer.state?.ok === true)
			.map(({ group, state }) => ({ group, state: /** @type {Record<string, any>} */ (state) }));
		return answers;
	};

	/** @type {boolean | null} */
	let signedIn = options.signedIn === false ? false : null;
	const hasGuestData = guestSize(readGuest()) > 0;
	if (signedIn === null && groups.size > 0) {
		const answers = await loadStates();
		if (answers.some((answer) => signedOut(answer.status))) signedIn = false;
		else if (answers.some((answer) => answer.status === 200)) signedIn = true;
	}
	if (signedIn !== false && hasGuestData) {
		const merged = await mergeGuest({ endpoint });
		if (merged === null) signedIn = false;
		else {
			signedIn = true;
			emit("merged", { ...merged });
			if (groups.size > 0) await loadStates();
		}
	}
	if (signedIn !== null) {
		document.documentElement.dataset.mmBookmarks = signedIn ? "account" : "guest";
	}
	const account = () => signedIn === true;

	const stateFor = (/** @type {string} */ collection, /** @type {string | null} */ series) =>
		states.find(
			(item) =>
				item.group.collection === collection && (series === null || item.group.series === series),
		)?.state;

	// Bookmark buttons.
	for (const button of bookmarkButtons) {
		const collection = attr(button, "data-collection");
		const id = attr(button, "data-id");
		if (!collection || !id) continue;
		const guestHas = () =>
			readGuest().bookmarks.some((item) => item.collection === collection && item.id === id);
		const marked = account()
			? Boolean(stateFor(collection, null)?.bookmarked?.includes(id))
			: guestHas();
		press(button, marked);
		button.addEventListener("click", async () => {
			const on = button.getAttribute("aria-pressed") !== "true";
			press(button, on);
			const detail = { kind: "bookmarks", collection, id, on };
			if (account()) {
				const { status, data } = await call(endpoint, on ? "bookmarks/add" : "bookmarks/remove", {
					collection,
					id,
				});
				if (data?.ok === true) return emit("change", detail);
				press(button, !on);
				return emit("error", {
					kind: "bookmarks",
					error: data?.error ?? (signedOut(status) ? "sign-in" : "network"),
					...(data?.limit ? { limit: data.limit } : {}),
				});
			}
			const guest = readGuest();
			guest.bookmarks = guest.bookmarks.filter(
				(item) => !(item.collection === collection && item.id === id),
			);
			if (on) {
				if (guest.bookmarks.length >= GUEST_LIMITS.bookmarks) {
					press(button, false);
					return emit("error", {
						kind: "bookmarks",
						error: "guest-limit",
						limit: GUEST_LIMITS.bookmarks,
					});
				}
				guest.bookmarks.push({ collection, id, at: new Date().toISOString() });
			}
			writeGuest(guest);
			emit("change", detail);
		});
	}

	// Follow buttons.
	for (const button of followButtons) {
		const collection = attr(button, "data-collection");
		if (!collection) continue;
		const series = attr(button, "data-series");
		const state = stateFor(collection, series);
		const followed = account()
			? Boolean(series ? state?.followsSeries : state?.followsCollection)
			: readGuest().follows.some(
					(item) => item.collection === collection && (item.series ?? null) === series,
				);
		press(button, followed);
		button.addEventListener("click", async () => {
			const on = button.getAttribute("aria-pressed") !== "true";
			press(button, on);
			const detail = { kind: "follows", collection, series, on };
			if (account()) {
				const { status, data } = await call(endpoint, on ? "follows/add" : "follows/remove", {
					collection,
					...(series ? { series } : {}),
				});
				if (data?.ok === true) return emit("change", detail);
				press(button, !on);
				return emit("error", {
					kind: "follows",
					error: data?.error ?? (signedOut(status) ? "sign-in" : "network"),
					...(data?.limit ? { limit: data.limit } : {}),
				});
			}
			const guest = readGuest();
			guest.follows = guest.follows.filter(
				(item) => !(item.collection === collection && (item.series ?? null) === series),
			);
			if (on) {
				if (guest.follows.length >= GUEST_LIMITS.follows) {
					press(button, false);
					return emit("error", {
						kind: "follows",
						error: "guest-limit",
						limit: GUEST_LIMITS.follows,
					});
				}
				guest.follows.push({ collection, series, at: new Date().toISOString() });
			}
			writeGuest(guest);
			emit("change", detail);
		});
	}

	// Reading progress.
	for (const mark of progressMarks) {
		const collection = attr(mark, "data-collection");
		const id = attr(mark, "data-id");
		if (!collection || !id) continue;
		const series = attr(mark, "data-series");
		const tracking = attr(mark, "data-track") === "scroll";
		const given = attr(mark, "data-position");
		const fixed = given !== null && Number.isFinite(Number(given)) ? Number(given) : null;
		const position = () => (tracking ? scrollFraction() : fixed);
		let sent = /** @type {number | null | undefined} */ (undefined);
		const save = async (/** @type {boolean} */ leaving) => {
			const at = position();
			if (
				sent !== undefined &&
				(at === sent || (at !== null && sent !== null && Math.abs(at - sent) < SCROLL_STEP))
			)
				return;
			sent = at;
			if (account()) {
				const { data } = await call(
					endpoint,
					"progress/set",
					{ collection, id, ...(at !== null ? { position: at } : {}) },
					{ keepalive: leaving },
				);
				if (data && data.ok !== true)
					emit("error", {
						kind: "progress",
						error: data.error,
						...(data.limit ? { limit: data.limit } : {}),
					});
				return;
			}
			const guest = readGuest();
			const item = { collection, id, series, position: at, at: new Date().toISOString() };
			guest.progress = [
				...guest.progress.filter((other) => !same("progress", other, item)),
				item,
			].slice(-GUEST_LIMITS.progress);
			writeGuest(guest);
		};
		if (signedIn !== null) save(false);
		if (tracking) {
			const leave = () => {
				if (document.visibilityState === "hidden") save(true);
			};
			document.addEventListener("visibilitychange", leave);
			window.addEventListener("pagehide", () => save(true));
		}
	}

	emit("ready", { signedIn });
	return { signedIn };
}
