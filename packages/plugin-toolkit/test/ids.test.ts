import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	pluginRoutePath,
	REGISTRY_PLUGIN_ID_PATTERN,
	registryPluginId,
	resolvePluginId,
} from "../src/ids.js";

/** Independent reference: SHA-256 via node:crypto, base32 via BigInt. */
function referenceRegistryId(did: string, slug: string): string {
	const digest = createHash("sha256").update(`${did}\n${slug}`).digest();
	let bits = "";
	for (const byte of digest) bits += byte.toString(2).padStart(8, "0");
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
	let out = "";
	for (let i = 0; i < 16 * 5; i += 5) out += alphabet[Number.parseInt(bits.slice(i, i + 5), 2)];
	return `r_${out}`;
}

describe("registryPluginId", () => {
	it("matches the reference algorithm and pattern", async () => {
		const cases: Array<[string, string]> = [
			["did:plc:abc123def456", "payments"],
			["did:plc:z72i7hdynmk6r22z27h6tvur", "series"],
			["did:web:example.com", "a"],
		];
		for (const [did, slug] of cases) {
			const id = await registryPluginId(did, slug);
			expect(id).toBe(referenceRegistryId(did, slug));
			expect(id).toMatch(REGISTRY_PLUGIN_ID_PATTERN);
		}
	});

	it("trims input and rejects empty values", async () => {
		expect(await registryPluginId(" did:plc:x ", " s ")).toBe(
			await registryPluginId("did:plc:x", "s"),
		);
		await expect(registryPluginId("", "s")).rejects.toThrow();
		await expect(registryPluginId("did:plc:x", " ")).rejects.toThrow();
	});
});

describe("resolvePluginId and pluginRoutePath", () => {
	it("keeps the slug for config installs and hashes registry installs", async () => {
		expect(await resolvePluginId({ via: "config", slug: "mm-payments" })).toBe("mm-payments");
		expect(
			await resolvePluginId({ via: "registry", publisherDid: "did:plc:x", slug: "payments" }),
		).toMatch(REGISTRY_PLUGIN_ID_PATTERN);
	});

	it("builds route paths", () => {
		expect(pluginRoutePath("mm-payments", "webhooks/stripe")).toBe(
			"/_emdash/api/plugins/mm-payments/webhooks/stripe",
		);
		expect(pluginRoutePath("mm-payments", "/access/me")).toBe(
			"/_emdash/api/plugins/mm-payments/access/me",
		);
	});
});
