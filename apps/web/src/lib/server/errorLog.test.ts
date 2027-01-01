import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import { describeError, logError } from './errorLog.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('describeError', () => {
	it('never logs a failed query’s parameters (personal data from a form)', () => {
		const pg = Object.assign(new Error('duplicate key value violates unique constraint "patrol_number"'), {
			code: '23505',
			detail: 'Key (name)=(Anna Påhittad) already exists.'
		});
		const e = new DrizzleQueryError('insert into "patrol" ("name", "contact_phone") values ($1, $2)', ['Anna Påhittad', '070-000 00 00'], pg);
		const line = JSON.stringify(describeError(e));
		expect(line).toContain('insert into');
		expect(line).toContain('23505');
		expect(line).not.toContain('Påhittad');
		expect(line).not.toContain('070-000');
	});
	it('tells an ordinary error’s class and where it was thrown', () => {
		const described = describeError(new RangeError('Anna Påhittad'));
		expect(described).toMatchObject({ error: 'RangeError', stack: expect.stringContaining('errorLog.test.ts') });
		expect(JSON.stringify(described)).not.toContain('Påhittad');
	});
	it('takes only real stack frames, also when the message has a line like one', () => {
		const { stack } = describeError(new Error('typed\n    at Anna Påhittad (phone)'));
		expect(stack).toContain('errorLog.test.ts');
		expect(stack).not.toContain('Påhittad');
	});
	it('leaves the stack out when it does not start with the current message', () => {
		const e = new Error('typed\n    at Anna Påhittad (phone)');
		expect(e.stack).toContain('typed');
		e.message = 'changed';
		expect(describeError(e).stack).toBeUndefined();
	});
	it('describes causes that are errors, and no others', () => {
		const inner = Object.assign(new TypeError('Anna Påhittad'), { code: 'ECONNREFUSED', member: 'Anna Påhittad' });
		const line = describeError(new Error('outer', { cause: inner }));
		expect(line.cause).toMatchObject({ error: 'TypeError', code: 'ECONNREFUSED' });
		expect(JSON.stringify(line)).not.toContain('Påhittad');
		expect(describeError(new Error('outer', { cause: { name: 'Anna Påhittad' } })).cause).toBeUndefined();
	});
	it('ends also when an error is its own cause', () => {
		const e = new Error('round');
		e.cause = e;
		expect(() => JSON.stringify(describeError(e))).not.toThrow();
	});
	it('leaves out a code that is not a plain name', () => {
		expect(describeError(Object.assign(new Error('x'), { code: 'Anna Påhittad' })).code).toBeUndefined();
	});
	it.each(['8504031234', '123456'])('leaves out the code %s, which could be somebody’s number', (code) => {
		expect(describeError(Object.assign(new Error('x'), { code })).code).toBeUndefined();
	});
	it('takes the database’s fields only from the database’s own errors', () => {
		const fields = {
			code: '23505',
			constraint_name: 'probe_name',
			table_name: 'probe',
			column_name: 'name',
			routine: 'check',
			where: 'unnamed portal parameter $1'
		};
		const real = Object.assign(new postgres.PostgresError('x'), fields);
		expect(describeError(real)).toMatchObject({ code: '23505', constraint: 'probe_name', table: 'probe', column: 'name', routine: 'check', parameter: 1 });
		const other = JSON.parse(JSON.stringify(describeError(Object.assign(new Error('x'), fields))));
		expect(other).toEqual({ error: 'Error', code: '23505', stack: expect.any(String) });
	});
	it('says when there is a stack without frames', () => {
		const withStack = (stack: string | undefined) => describeError(Object.assign(new Error('x'), { stack })).stack;
		expect(withStack('Error: x')).toBe('no frames');
		expect(withStack('')).toBe('no frames');
		expect(withStack(undefined)).toBeUndefined();
	});
	it.each(['Anna Påhittad', { name: 'Anna Påhittad' }, null, undefined])('tells only the type of something thrown that is no error: %j', (thrown) => {
		expect(describeError(thrown)).toEqual({ error: `thrown ${typeof thrown}` });
	});
});

describe('logError', () => {
	it('writes one JSON line with the place, the request and the error', () => {
		const write = vi.spyOn(console, 'error').mockImplementation(() => {});
		logError('request', new Error('boom'), { id: '3f2a9c1b', route: '/admin/[slug]', method: 'POST' });
		expect(write).toHaveBeenCalledOnce();
		expect(JSON.parse(write.mock.calls[0][0])).toMatchObject({
			level: 'error',
			where: 'request',
			id: '3f2a9c1b',
			route: '/admin/[slug]',
			method: 'POST',
			error: 'Error'
		});
	});
	it.each([
		['message', { value: Symbol('Påhittad') }],
		['code', { get: () => expect.fail('Påhittad') }],
		['cause', { get: () => expect.fail('Påhittad') }]
	])('writes a fixed line for an error whose %s can’t be read', (property, odd) => {
		const write = vi.spyOn(console, 'error').mockImplementation(() => {});
		logError('request', Object.defineProperty(new Error('boom'), property, odd), { id: '3f2a9c1b', route: null, method: 'GET' });
		expect(write).toHaveBeenCalledOnce();
		expect(JSON.parse(write.mock.calls[0][0])).toEqual({
			level: 'error',
			where: 'request',
			id: '3f2a9c1b',
			route: null,
			method: 'GET',
			error: 'could not be described'
		});
	});
});

describe('exitOnUncaught', () => {
	const run = (code: string) =>
		new Promise<{ exit: unknown; stderr: string }>((resolve) => {
			const script = `const { exitOnUncaught } = await import(${JSON.stringify(fileURLToPath(new URL('./errorLog.ts', import.meta.url)))});
				exitOnUncaught('uncaught'); ${code}; setTimeout(() => process.exit(0), 2000);`;
			execFile(process.execPath, ['--input-type=module', '-e', script], (e, _out, stderr) => resolve({ exit: e?.code ?? 0, stderr }));
		});

	it.each([
		['an exception', `setTimeout(() => { throw new RangeError('Anna Påhittad'); })`],
		['a rejection', `void Promise.reject(new RangeError('Anna Påhittad'))`],
		['a rejection at the top level', `await Promise.reject(new RangeError('Anna Påhittad'))`]
	])('logs %s as one line and ends the process with code 1', async (_name, code) => {
		const { exit, stderr } = await run(code);
		expect(exit).toBe(1);
		expect(JSON.parse(stderr)).toMatchObject({ level: 'error', where: 'uncaught', error: 'RangeError' });
		expect(stderr).not.toContain('Påhittad');
	});
});
