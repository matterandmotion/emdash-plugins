import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [emdashPluginTest()],
	test: {
		// One worker (one workerd instance) per test file. When several of this
		// package's runtime test files share a worker, as on 4-core CI runners,
		// the pool's WebSocket to workerd closes with 1009 "Message is too large"
		// and the later files never run. Keep this at or above the number of
		// test files.
		maxWorkers: 20,
		// workerd is slow on busy 4-core CI runners; the 5 s default timed out there.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
