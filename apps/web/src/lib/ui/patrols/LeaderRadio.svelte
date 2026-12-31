<script lang="ts">
	import { fullName } from '#lib/patrolLeader.ts';

	/** Marks row `i` of a member list as patrol leader, and no other. Posts `leader`: the row's place in the list. */
	let {
		members = $bindable(),
		i,
		noun,
		describedby
	}: { members: { firstName: string; lastName: string; isLeader: boolean }[]; i: number; noun: string; describedby?: string } = $props();
	const m = $derived(members[i]);

	function lead() {
		for (const [j, other] of members.entries()) other.isLeader = j === i;
	}
</script>

<label class:on={m.isLeader}>
	<input
		type="radio"
		name="leader"
		value={i}
		checked={m.isLeader}
		onchange={lead}
		aria-label="Patrulledare: {fullName(m) || `${noun} ${i + 1}`}"
		aria-describedby={describedby}
	/>
	Patrulledare
</label>

<style>
	label {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: var(--tap);
		padding-right: 10px;
		color: var(--ink-2);
		font-weight: 600;
		cursor: pointer;
	}
	.on {
		color: var(--ink);
		font-weight: 800;
	}
	input {
		flex: none;
		width: 22px;
		height: 22px;
		accent-color: var(--brand);
	}
</style>
