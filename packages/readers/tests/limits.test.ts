import { afterEach, describe, expect, it } from "vitest";
import {
	checkSendLimits,
	clientIp,
	clientNetwork,
	type LimitDoc,
	parseIpv6,
	trustedProxyHeaders,
} from "../src/limits.js";
import { MemoryStore } from "./memory-store.js";

const rules = {
	perEmail: { max: 3, windowSeconds: 900 },
	perIp: { max: 20, windowSeconds: 3600 },
};
const store = () => new MemoryStore<LimitDoc & Record<string, unknown>>();

describe("client networks", () => {
	it("keep IPv4 addresses", () => {
		expect(clientNetwork("203.0.113.7")).toBe("203.0.113.7");
	});

	it("reduce IPv6 addresses to their /64", () => {
		expect(clientNetwork("2001:db8:1:2::a")).toBe("2001:db8:1:2::/64");
		expect(clientNetwork("2001:0db8:0001:0002:ffff:ffff:ffff:fffe")).toBe("2001:db8:1:2::/64");
		expect(clientNetwork("[2001:db8:1:2::1]")).toBe("2001:db8:1:2::/64");
		expect(clientNetwork("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
		expect(clientNetwork("2001:db8:1:3::1")).not.toBe(clientNetwork("2001:db8:1:2::1"));
	});

	it("turn IPv4-mapped IPv6 into IPv4", () => {
		expect(clientNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
		expect(clientNetwork("::ffff:cb00:7107")).toBe("203.0.113.7");
	});

	it("parse IPv6 strictly", () => {
		expect(parseIpv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
		expect(parseIpv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(parseIpv6("1::2::3")).toBeNull();
		expect(parseIpv6("1:2:3")).toBeNull();
		expect(parseIpv6("12345::")).toBeNull();
		expect(parseIpv6("203.0.113.7")).toBeNull();
	});
});

describe("client IPs", () => {
	const req = (headers: Record<string, string>, cf?: object) => {
		const request = new Request("http://site.test/", { headers });
		if (cf) Object.defineProperty(request, "cf", { value: cf });
		return request;
	};

	it("trust Cloudflare's headers only on Cloudflare", () => {
		expect(clientIp(req({ "cf-connecting-ip": "203.0.113.1" }, {}), [])).toBe("203.0.113.1");
		expect(clientIp(req({ "x-forwarded-for": "203.0.113.2, 10.0.0.1" }, {}), [])).toBe(
			"203.0.113.2",
		);
		expect(clientIp(req({ "cf-connecting-ip": "203.0.113.1" }), [])).toBeNull();
	});

	it("use the operator's trusted headers", () => {
		const trusted = ["x-forwarded-for"];
		expect(clientIp(req({ "x-forwarded-for": "198.51.100.9, 10.0.0.1" }), trusted)).toBe(
			"198.51.100.9",
		);
		expect(clientIp(req({ "x-forwarded-for": "not-an-ip" }), trusted)).toBeNull();
		expect(clientIp(req({}), trusted)).toBeNull();
	});

	afterEach(() => {
		delete process.env.EMDASH_TRUSTED_PROXY_HEADERS;
	});

	it("read trusted headers from the config, then the environment", () => {
		expect(trustedProxyHeaders({ trustedProxyHeaders: [" X-Real-IP ", "bad header"] })).toEqual([
			"x-real-ip",
		]);
		process.env.EMDASH_TRUSTED_PROXY_HEADERS = "X-Forwarded-For";
		expect(trustedProxyHeaders({})).toEqual(["x-forwarded-for"]);
		expect(trustedProxyHeaders({ trustedProxyHeaders: [] })).toEqual([]);
	});
});

describe("send limits", () => {
	const salt = "test-salt";

	it("allow 3 links per address per window", async () => {
		const s = store();
		const now = Date.UTC(2026, 0, 1, 12, 1);
		const results = [];
		for (let i = 0; i < 4; i++)
			results.push(
				await checkSendLimits(s, { salt, email: "a@example.test", network: null, rules }, now),
			);
		expect(results.slice(0, 3).every((r) => r.ok)).toBe(true);
		expect(results[3]).toEqual({ ok: false, scope: "email", retryAfter: 14 * 60 });
		// Another address isn't affected; the next window starts fresh.
		expect(
			(await checkSendLimits(s, { salt, email: "b@example.test", network: null, rules }, now)).ok,
		).toBe(true);
		expect(
			(
				await checkSendLimits(
					s,
					{ salt, email: "a@example.test", network: null, rules },
					now + 15 * 60_000,
				)
			).ok,
		).toBe(true);
	});

	it("allow 20 per client network per hour, IPv6 by /64", async () => {
		const s = store();
		const now = Date.UTC(2026, 0, 1, 12, 0);
		for (let i = 0; i < 20; i++) {
			const network = clientNetwork(`2001:db8:1:2::${i + 1}`);
			expect(
				(await checkSendLimits(s, { salt, email: `r${i}@example.test`, network, rules }, now)).ok,
			).toBe(true);
		}
		const same = await checkSendLimits(
			s,
			{ salt, email: "x@example.test", network: clientNetwork("2001:db8:1:2:aaaa::1"), rules },
			now,
		);
		expect(same).toEqual({ ok: false, scope: "ip", retryAfter: 3600 });
		const other = await checkSendLimits(
			s,
			{ salt, email: "y@example.test", network: clientNetwork("2001:db8:1:3::1"), rules },
			now,
		);
		expect(other.ok).toBe(true);
	});

	it("don't count an address while its network is over the limit", async () => {
		const s = store();
		const network = "203.0.113.5";
		const tight = { ...rules, perIp: { max: 1, windowSeconds: 3600 } };
		await checkSendLimits(s, { salt, email: "first@example.test", network, rules: tight });
		for (let i = 0; i < 5; i++)
			await checkSendLimits(s, { salt, email: "victim@example.test", network, rules: tight });
		const fromElsewhere = await checkSendLimits(s, {
			salt,
			email: "victim@example.test",
			network: "198.51.100.1",
			rules: tight,
		});
		expect(fromElsewhere.ok).toBe(true);
	});

	it("store salted hashes, never addresses or IPs", async () => {
		const s = store();
		await checkSendLimits(s, { salt, email: "reader@example.test", network: "203.0.113.5", rules });
		const dump = JSON.stringify([...s.docs.keys()]);
		expect(dump).not.toContain("reader");
		expect(dump).not.toContain("203.0.113");
		expect([...s.docs.keys()].every((k) => /^(ip|email):[0-9a-f]{32}:\d+$/.test(k))).toBe(true);
		const other = store();
		await checkSendLimits(other, {
			salt: "another-salt",
			email: "reader@example.test",
			network: null,
			rules,
		});
		expect([...other.docs.keys()][0]).not.toBe(
			[...s.docs.keys()].find((k) => k.startsWith("email:")),
		);
	});
});
