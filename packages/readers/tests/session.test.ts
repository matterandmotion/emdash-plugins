import { describe, expect, it } from "vitest";
import { type LastLoginDb, startReaderSession } from "../src/session.js";

/** A session store like Astro's: IDs map to data; the cookie names one ID. */
class FakeSessionStore {
	readonly sessions = new Map<string, Map<string, unknown>>();
	#next = 1;
	create(): string {
		const id = `sid-${this.#next++}`;
		this.sessions.set(id, new Map());
		return id;
	}
	/** The request's session, as Astro gives it to a route. */
	session(cookieId: string | null) {
		const store = this;
		let id = cookieId && store.sessions.has(cookieId) ? cookieId : null;
		const calls: string[] = [];
		return {
			calls,
			get id() {
				return id;
			},
			async regenerate() {
				calls.push("regenerate");
				const data = id ? (store.sessions.get(id) ?? new Map()) : new Map();
				if (id) store.sessions.delete(id);
				id = store.create();
				store.sessions.set(id, new Map(data));
			},
			set(key: "user", value: { id: string }) {
				calls.push("set");
				id ??= store.create();
				store.sessions.get(id)?.set(key, value);
			},
		};
	}
	userOf(id: string): unknown {
		return this.sessions.get(id)?.get("user") ?? null;
	}
}

function fakeDb() {
	const updates: Array<{ values: unknown; id: string }> = [];
	const db: LastLoginDb = {
		updateTable: () => ({
			set: (values) => ({
				where: (_column, _op, id) => ({
					execute: async () => {
						updates.push({ values, id });
					},
				}),
			}),
		}),
	};
	return { db, updates };
}

describe("startReaderSession()", () => {
	it("regenerates the session before setting the user, and records the login", async () => {
		const store = new FakeSessionStore();
		const session = store.session(null);
		const { db, updates } = fakeDb();
		await startReaderSession(db, session, "user-1", new Date("2026-12-04T10:00:00Z"));
		expect(session.calls).toEqual(["regenerate", "set"]);
		expect(updates).toEqual([
			{ values: { last_login_at: "2026-12-04T10:00:00.000Z" }, id: "user-1" },
		]);
		expect(store.userOf(session.id ?? "")).toEqual({ id: "user-1" });
	});

	it("doesn't sign in a session ID someone planted beforehand", async () => {
		const store = new FakeSessionStore();
		// The attacker holds a live session ID and gets the victim's browser to use it.
		const planted = store.create();
		const session = store.session(planted);
		await startReaderSession(fakeDb().db, session, "victim");
		expect(session.id).not.toBe(planted);
		expect(store.userOf(planted)).toBeNull();
		expect(store.sessions.has(planted)).toBe(false);
		expect(store.userOf(session.id ?? "")).toEqual({ id: "victim" });
	});

	it("without regenerate() the planted ID would be signed in (what the test guards against)", () => {
		const store = new FakeSessionStore();
		const planted = store.create();
		const session = store.session(planted);
		session.set("user", { id: "victim" });
		expect(store.userOf(planted)).toEqual({ id: "victim" });
	});
});
