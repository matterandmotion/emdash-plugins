/**
 * Tombstones: what `account/purge` keeps after deleting a reader, with no
 * personal data (`tombstones` collection, keyed by a SHA-256 hash).
 *
 * - `purged:<hash of a Stripe customer key>`: the customer belonged to a
 *   deleted account. A later Stripe event for that customer (the purge's own
 *   cancellation, a late renewal, a refund) is recorded as ignored instead of
 *   writing the user ID and email back. Kept a year.
 * - `revoked:<hash of a grant key>`: the grant had a sticky revocation (a
 *   refund, a dispute, or an admin's). When a provider creates the grant again
 *   (a Ko-fi supporter or patron who deleted their account and came back with
 *   the same address or membership), it's created revoked. Kept three years;
 *   clearing the revocation on the new grant deletes it.
 *
 * A hash of a key is no more personal than the key itself (a provider ID, or
 * for Ko-fi a hash of the address), and it can't be turned back into one.
 */
import { sha256, type TypedStore, toHex } from "@matterandmotion/emdash-plugin-toolkit";
import type { Grant } from "./ledger.js";

const DAY = 86_400_000;
/** How long a deleted account's Stripe customers are remembered. */
export const PURGE_TOMBSTONE_MS = 365 * DAY;
/** How long a deleted grant's revocation is remembered. */
export const REVOCATION_TOMBSTONE_MS = 3 * 365 * DAY;

/** Revocation reasons kept as they are; any other (an admin's own words) is kept as `revoked by an admin`. */
const STANDARD_REASONS = new Set(["refunded", "disputed", "revoked by an admin"]);
export const ADMIN_REASON = "revoked by an admin";

export interface Tombstone {
	kind: "purged" | "revoked";
	/** Revocations: `refunded`, `disputed` or `revoked by an admin`. */
	reason: string | null;
	/** When the revocation was made (revocations) or the account deleted (purges). */
	at: string;
	/** When the sweep deletes it (ms since the epoch). */
	expiresAt: number;
}

export interface Revocation {
	reason: string;
	at: string;
}

async function hashed(prefix: "purged" | "revoked", key: string): Promise<string> {
	return `${prefix}:${toHex(await sha256(key))}`;
}

/** The tombstone key of a deleted account's customer (`stripe:cus_…`). */
export function purgeTombstoneKey(customerKey: string): Promise<string> {
	return hashed("purged", customerKey);
}

/** The tombstone key of a deleted grant's revocation (`kofi:member-…`, `patreon:…`). */
export function revocationTombstoneKey(grantKey: string): Promise<string> {
	return hashed("revoked", grantKey);
}

/** True when the customer belonged to an account that was deleted. */
export async function isPurgedCustomer(
	tombstones: TypedStore<Tombstone>,
	customerKey: string,
): Promise<boolean> {
	return (await tombstones.get(await purgeTombstoneKey(customerKey))) !== null;
}

/** Remembers a deleted account's customers (one bridge call). */
export async function rememberPurged(
	tombstones: TypedStore<Tombstone>,
	customerKeys: readonly string[],
	now: Date,
): Promise<number> {
	if (customerKeys.length === 0) return 0;
	const at = now.toISOString();
	const expiresAt = now.getTime() + PURGE_TOMBSTONE_MS;
	const items = await Promise.all(
		customerKeys.map(async (key) => ({
			id: await purgeTombstoneKey(key),
			data: { kind: "purged" as const, reason: null, at, expiresAt },
		})),
	);
	await tombstones.putMany(items);
	return items.length;
}

/** A reason a tombstone may keep: the standard ones as they are, an admin's own words generalised. */
export function tombstoneReason(reason: string): string {
	return STANDARD_REASONS.has(reason) ? reason : ADMIN_REASON;
}

/**
 * Remembers the revocations of grants about to be deleted (one bridge call,
 * none when no grant is revoked). Manual grants are left out: only an admin
 * creates them, and granting again is a deliberate choice.
 */
export async function rememberRevocations(
	tombstones: TypedStore<Tombstone>,
	grants: ReadonlyArray<{ key: string; grant: Grant }>,
	now: Date,
): Promise<number> {
	const revoked = grants.filter(
		({ grant }) => grant.provider !== "manual" && typeof grant.revokedReason === "string",
	);
	if (revoked.length === 0) return 0;
	const items = await Promise.all(
		revoked.map(async ({ key, grant }) => {
			const at = grant.revokedAt ?? now.toISOString();
			return {
				id: await revocationTombstoneKey(key),
				data: {
					kind: "revoked" as const,
					reason: tombstoneReason(grant.revokedReason as string),
					at,
					expiresAt: now.getTime() + REVOCATION_TOMBSTONE_MS,
				},
			};
		}),
	);
	await tombstones.putMany(items);
	return items.length;
}

function revocationOf(doc: Tombstone | null | undefined): Revocation | null {
	if (doc?.kind !== "revoked") return null;
	return { reason: doc.reason ?? ADMIN_REASON, at: doc.at };
}

/** The revocation a deleted grant had, if any (one bridge call). */
export async function revocationFor(
	tombstones: TypedStore<Tombstone>,
	grantKey: string,
): Promise<Revocation | null> {
	return revocationOf(await tombstones.get(await revocationTombstoneKey(grantKey)));
}

/** The revocations deleted grants had, by grant key (one bridge call). */
export async function revocationsFor(
	tombstones: TypedStore<Tombstone>,
	grantKeys: readonly string[],
): Promise<Map<string, Revocation>> {
	const found = new Map<string, Revocation>();
	if (grantKeys.length === 0) return found;
	const keys = await Promise.all(grantKeys.map((key) => revocationTombstoneKey(key)));
	const docs = await tombstones.getMany(keys);
	for (const [index, grantKey] of grantKeys.entries()) {
		const revocation = revocationOf(docs.get(keys[index] as string));
		if (revocation) found.set(grantKey, revocation);
	}
	return found;
}

/** Forgets a revocation (an admin cleared it on the grant). One bridge call. */
export async function forgetRevocation(
	tombstones: TypedStore<Tombstone>,
	grantKey: string,
): Promise<void> {
	await tombstones.deleteMany([await revocationTombstoneKey(grantKey)]);
}

/** What `writeGrant` needs to re-apply remembered revocations to grants it creates. */
export function revival(tombstones: TypedStore<Tombstone>) {
	return { lookup: (key: string) => revocationFor(tombstones, key) };
}
