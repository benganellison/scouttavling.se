// Lint: the recommended rule sets plus the module boundaries from docs/architecture/01 (§3).
import js from '@eslint/js';
import ts from 'typescript-eslint';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';

const restrict = (patterns) => ['error', { patterns }];

/** The files that may read or write removed patrols and members. A new one needs a reason in the commit message. */
const WITH_REMOVED = [
	'apps/web/src/lib/server/db/schema.ts',
	'apps/web/src/lib/server/contact.ts',
	'apps/web/src/lib/server/inCompetition.ts',
	'apps/web/src/lib/server/patrols.ts',
	'apps/web/src/lib/server/patrolStatus.ts',
	'apps/web/src/lib/server/scores.ts',
	'apps/web/src/lib/server/reports.ts',
	'apps/web/src/lib/server/field/commands.ts',
	'apps/web/src/lib/server/registration.ts',
	'apps/web/src/lib/server/gokappImport.ts',
	'apps/web/src/routes/p/[[]code[]]/+page.server.ts'
];
/** Personal data: here the removed ones must never be left out. */
const ONLY_WITH_REMOVED = ['apps/web/src/lib/server/personalData.ts', 'apps/web/src/lib/server/personalDataExport.ts', 'apps/web/src/lib/server/anonymise.ts'];

/** The files that write to the database without `inCompetition` (ADR-0017), each with its reason. */
const OUTSIDE_THE_ENTRY = [
	// The entry itself.
	'apps/web/src/lib/server/inCompetition.ts',
	// Sessions and accounts, which belong to no competition.
	'apps/web/src/lib/server/auth.ts',
	// A series' owners and organisers. Those of a competition go through the entry.
	'apps/web/src/lib/server/ownership.ts',
	// Suspends users, and ends site admins' own access. Suspending a competition, and getting access, go through the entry.
	'apps/web/src/lib/server/siteAdmin.ts',
	// Organisations outside Scoutnet and who represents them, which belong to no competition.
	'apps/web/src/lib/server/organisations.ts',
	// Reads everything as it was at one moment, also in an archived competition.
	'apps/web/src/lib/server/personalDataExport.ts',
	// Run by hand: makes a new competition, which nobody else sees until it is done.
	'apps/web/src/lib/server/gokappImport.ts'
];

/** The files that change a competition for somebody without an account (right.ts), each with who that is. */
const WITHOUT_ACCOUNT = [
	// Those who register a patrol, and the contact with the manage link.
	'apps/web/src/lib/server/registration.ts',
	// Phones.
	'apps/web/src/lib/server/field/device.ts'
];

export default ts.config(
	{
		ignores: ['**/node_modules', '**/build', '**/.svelte-kit', '**/drizzle', '.local-data', '**/test-results', '**/playwright-report', 'docs']
	},
	js.configs.recommended,
	...ts.configs.recommended,
	...svelte.configs.recommended,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// TypeScript checks these (svelte-check); the JS rule misreads type-only names.
			'no-undef': 'off',
			// Links are plain paths: the app is never served under a base path.
			'svelte/no-navigation-without-resolve': 'off',
			// Flags every `new Map()` in `$derived` (rebuilt, never mutated) and every local Date.
			'svelte/prefer-svelte-reactivity': 'off',
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }]
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts'],
		languageOptions: { parserOptions: { projectService: true, extraFileExtensions: ['.svelte'], parser: ts.parser } }
	},
	{
		// Playwright fixtures take an object pattern even when no fixture is used: async ({}, info) => …
		files: ['apps/web/e2e/**/*.ts'],
		rules: { 'no-empty-pattern': 'off' }
	},
	// The server's log
	{
		files: ['apps/web/src/**/*.ts', 'packages/domain/src/**/*.ts'],
		ignores: [
			'apps/web/src/lib/server/errorLog.ts',
			// Runs only on the phone.
			'apps/web/src/lib/field/app.svelte.ts',
			'**/*.test.ts'
		],
		rules: {
			// The rule has no message of its own: log an error with logError (lib/server/errorLog.ts).
			'no-console': 'error'
		}
	},
	// Removed patrols and members
	{
		files: ['apps/web/src/**/*.{ts,svelte}'],
		ignores: [...WITH_REMOVED, ...ONLY_WITH_REMOVED, '**/*.test.ts'],
		rules: {
			'no-restricted-syntax': [
				'error',
				{
					selector: 'Identifier[name=/WithRemoved$/]',
					message: 'Read schema.patrol and schema.member, which leave out removed ones. Write through lib/server/patrols.ts.'
				}
			]
		}
	},
	{
		files: ONLY_WITH_REMOVED,
		rules: {
			'no-restricted-syntax': [
				'error',
				{
					selector: 'MemberExpression[object.name=/^(s|schema)$/][property.name=/^(patrol|member)$/]',
					message: 'Personal data includes removed patrols and members: use patrolWithRemoved and memberWithRemoved.'
				}
			]
		}
	},
	// Changes in a competition
	{
		files: ['apps/web/src/lib/server/**/*.ts', 'apps/web/src/routes/**/*.ts', 'apps/web/src/*.ts'],
		ignores: [...OUTSIDE_THE_ENTRY, '**/*.test.ts', 'apps/web/src/lib/server/testing/**'],
		rules: {
			'no-restricted-properties': [
				'error',
				...['transaction', 'insert', 'update', 'delete'].map((property) => ({
					object: 'db',
					property,
					message: 'Change a competition through inCompetition (lib/server/inCompetition.ts) and write with c.tx. ADR-0017.'
				}))
			]
		}
	},
	{
		files: ['apps/web/src/**/*.ts'],
		ignores: [...WITHOUT_ACCOUNT, '**/*.test.ts', 'apps/web/src/lib/server/testing/**'],
		rules: {
			'@typescript-eslint/no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							regex: '(^|/)right\\.ts$',
							importNames: ['withoutAccount', 'byLink'],
							message: 'Pass on the `right` from requireCompetition, or make one that says who asks (lib/server/right.ts).'
						}
					]
				}
			]
		}
	},
	// Boundaries
	{
		files: ['packages/domain/src/**/*.ts'],
		ignores: ['**/*.test.ts'],
		rules: {
			'no-restricted-imports': restrict([
				{
					group: ['node:*', 'drizzle-orm', 'drizzle-orm/*', 'postgres', '$app/*', '@sveltejs/*', 'svelte', 'svelte/*'],
					message: 'packages/domain is pure: no I/O, database or SvelteKit.'
				}
			])
		}
	},
	{
		files: ['apps/web/src/lib/**/*.{ts,svelte}'],
		rules: {
			'no-restricted-imports': restrict([
				{ group: ['**/routes/*', '**/routes/**'], message: 'src/lib must not depend on route files: move the shared code into src/lib.' }
			])
		}
	},
	{
		files: ['apps/web/src/lib/server/**/*.ts'],
		rules: {
			'no-restricted-imports': restrict([
				{ group: ['**/routes/*', '**/routes/**'], message: 'src/lib must not depend on route files: move the shared code into src/lib.' },
				{
					group: ['#lib/ui/*', '#lib/ui/**', '**/lib/ui/**'],
					message: 'Server code must not import UI modules: move the helper to a neutral module (e.g. #lib/time.ts).'
				}
			])
		}
	},
	{
		files: ['apps/web/src/lib/**/*.{ts,svelte}', 'apps/web/src/routes/**/*.svelte'],
		ignores: ['apps/web/src/lib/server/**', '**/*.server.ts', '**/*.test.ts'],
		rules: {
			'no-restricted-imports': restrict([
				{ group: ['**/routes/*', '**/routes/**'], message: 'src/lib must not depend on route files.' },
				{ group: ['#lib/server/*', '#lib/server/**', '**/lib/server/**', '$app/env/private'], message: 'Client code must not import server modules.' }
			])
		}
	}
);
