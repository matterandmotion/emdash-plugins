import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [emdashPluginTest()],
	test: {
		// Runtime tests run plugins in workerd, which is slow on busy 4-core CI
		// runners; the 5 s default timed out there.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
