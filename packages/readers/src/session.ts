/**
 * Signing a reader in on the Astro session, the way EmDash core's own
 * sign-ins do since 1.7.0 (its `startUserSession` is internal).
 *
 * `session.set()` alone keeps the session ID the browser sent whenever that ID
 * is live in the store, so anyone who planted that ID (session fixation) would
 * share the signed-in session. `regenerate()` issues a new ID first and drops
 * the old one from the store.
 */

export interface ReaderSession {
	regenerate(): Promise<void>;
	set(key: "user", value: { id: string }): void;
}

/** The part of EmDash's Kysely database this needs. */
export interface LastLoginDb {
	updateTable(table: "users"): {
		set(values: { last_login_at: string }): {
			where(column: "id", op: "=", value: string): { execute(): Promise<unknown> };
		};
	};
}

export async function startReaderSession(
	db: LastLoginDb,
	session: ReaderSession,
	userId: string,
	now: Date = new Date(),
): Promise<void> {
	await db
		.updateTable("users")
		.set({ last_login_at: now.toISOString() })
		.where("id", "=", userId)
		.execute();
	await session.regenerate();
	session.set("user", { id: userId });
}
