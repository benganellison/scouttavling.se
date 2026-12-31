import { defineConfig } from '@playwright/test';
import { launchOptions } from './support.ts';

/** Importing a file that matches removed patrols: see e2e/import-removed.e2e.ts. */
export default defineConfig({
	testDir: '.',
	testMatch: 'import-removed.e2e.ts',
	timeout: 90_000,
	expect: { timeout: 15_000 },
	workers: 1,
	use: {
		baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5205',
		viewport: { width: 1280, height: 900 },
		locale: 'sv-SE',
		timezoneId: 'Europe/Stockholm',
		launchOptions
	}
});
