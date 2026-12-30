import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refresher } from './refresher.ts';

describe('refresher', () => {
	let visible: boolean;
	let reachable: boolean;
	const load = vi.fn();
	let r: ReturnType<typeof refresher>;
	const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

	beforeEach(() => {
		vi.useFakeTimers();
		load.mockClear();
		visible = reachable = true;
		r = refresher({ load, visible: () => visible, reachable: async () => reachable });
		r.start();
	});
	afterEach(() => {
		r.stop();
		vi.useRealTimers();
	});

	it('loads about once a minute', async () => {
		await pass(59_000);
		expect(load).not.toHaveBeenCalled();
		await pass(121_000);
		expect(load).toHaveBeenCalledTimes(3);
	});

	it('loads just after the time the server gave, and only for the latest one', async () => {
		r.checkIn(10_000);
		r.checkIn(20_000);
		await pass(20_000);
		expect(load).not.toHaveBeenCalled();
		await pass(1000);
		expect(load).toHaveBeenCalledTimes(1);
		r.checkIn(5000);
		r.checkIn(null);
		await pass(30_000);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('waits while the page is hidden, and makes up for it once when it is shown', async () => {
		visible = false;
		r.checkIn(1000);
		await pass(180_000);
		r.shown();
		expect(load).not.toHaveBeenCalled();
		visible = true;
		r.shown();
		r.shown();
		await pass(0);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('does not load without contact, and tries again a minute later', async () => {
		reachable = false;
		await pass(60_000);
		expect(load).not.toHaveBeenCalled();
		reachable = true;
		await pass(60_000);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('tries again after a few seconds without contact at the time the server gave, until it succeeds', async () => {
		reachable = false;
		r.checkIn(1000);
		await pass(12_000);
		expect(load).not.toHaveBeenCalled();
		reachable = true;
		await pass(5000);
		expect(load).toHaveBeenCalledTimes(1);
		await pass(30_000);
		expect(load).toHaveBeenCalledTimes(1);
		// The same when the page is shown again without contact.
		visible = reachable = false;
		await pass(60_000);
		visible = true;
		r.shown();
		await pass(1000);
		reachable = true;
		await pass(5000);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it('a new time from the server ends the tries for the old one', async () => {
		reachable = false;
		r.checkIn(1000);
		await pass(3000);
		r.checkIn(null);
		reachable = true;
		await pass(30_000);
		expect(load).not.toHaveBeenCalled();
		// Also when it comes while the answer about the contact is awaited.
		let answer = (_: boolean) => {};
		let asked = 0;
		const slow = refresher({ load, visible: () => true, reachable: () => (asked++, new Promise((done) => (answer = done))) });
		slow.start();
		slow.checkIn(0);
		await pass(1000);
		slow.checkIn(null);
		answer(false);
		await pass(30_000);
		slow.stop();
		expect(asked).toBe(1);
	});

	it('is quiet after stop, also when it was waiting for an answer', async () => {
		const late = vi.fn();
		let answer = (_: boolean) => {};
		const slow = refresher({ load: late, visible: () => true, reachable: () => new Promise((done) => (answer = done)) });
		slow.start();
		slow.checkIn(0);
		await pass(1000);
		slow.stop();
		answer(true);
		await pass(120_000);
		expect(late).not.toHaveBeenCalled();
	});
});
