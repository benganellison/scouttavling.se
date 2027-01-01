/** The server's error log. scripts/migrate.ts runs this file as it is in the image: import only packages. */
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';

interface ErrorDescription {
	error: string;
	code?: string;
	constraint?: string;
	table?: string;
	column?: string;
	routine?: string;
	parameter?: number;
	query?: string;
	stack?: string;
	cause?: ErrorDescription;
}

const plainName = (value: unknown) => (typeof value === 'string' && /^\w{1,63}$/.test(value) ? value : undefined);

const codeName = (value: unknown) => (typeof value === 'string' && /^\d{6,}$/.test(value) ? undefined : plainName(value));

function framesAfterMessage({ message, stack }: Error) {
	if (typeof stack !== 'string') return undefined;
	const start = stack.indexOf(message);
	if (stack && start < 0) return undefined;
	const frames = stack
		.slice(start + message.length)
		.split('\n')
		.filter((line) => /^\s+at /.test(line));
	return frames.join('\n') || 'no frames';
}

function parameterNumber(where: unknown) {
	const match = typeof where === 'string' ? /^unnamed portal parameter \$(\d{1,5})\b/.exec(where) : null;
	return match ? Number(match[1]) : undefined;
}

function databaseFields(error: Error) {
	if (!(error instanceof postgres.PostgresError)) return {};
	return {
		constraint: plainName(error.constraint_name),
		table: plainName(error.table_name),
		column: plainName(error.column_name),
		routine: plainName(error.routine),
		parameter: parameterNumber(error.where)
	};
}

/** The fields of a log line: docs/architecture/04-security-and-operations.md §6.5. */
export function describeError(error: unknown, causesLeft = 5): ErrorDescription {
	if (!(error instanceof Error)) return { error: `thrown ${typeof error}` };
	return {
		error: plainName(error.constructor?.name) ?? 'Error',
		code: codeName((error as Error & { code?: unknown }).code),
		...databaseFields(error),
		query: error instanceof DrizzleQueryError ? error.query : undefined,
		stack: framesAfterMessage(error),
		cause: error.cause instanceof Error && causesLeft > 0 ? describeError(error.cause, causesLeft - 1) : undefined
	};
}

/** The only way the server writes an error to its log (a lint rule). `where` is fixed text, never a value. Never throws. */
export function logError(where: string, error: unknown, request?: { id: string; route: string | null; method: string }) {
	const place = { level: 'error', where, ...request };
	let line: string;
	try {
		line = JSON.stringify({ ...place, ...describeError(error) });
	} catch {
		line = JSON.stringify({ ...place, error: 'could not be described' });
	}
	console.error(line);
}

/** Logs what nothing catches with `logError`, then exits. */
export function exitOnUncaught(where: string) {
	process.on('uncaughtException', (error) => {
		logError(where, error);
		process.exit(1);
	});
}
