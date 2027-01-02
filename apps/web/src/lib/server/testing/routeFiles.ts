/** The route files as they are on disk when the test runs. `import.meta.glob` can come from Vitest's cache, without a new one. */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTES = fileURLToPath(new URL('../../../routes', import.meta.url));

/** The modules called `name`, such as `+page.server.ts`, by their folder under src/routes. */
export function routeModules<M>(name: string): Map<string, () => Promise<M>> {
	const files = readdirSync(ROUTES, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith(`/${name}`));
	return new Map(files.map((file) => [dirname(file), () => import(/* @vite-ignore */ join(ROUTES, file)) as Promise<M>]));
}
