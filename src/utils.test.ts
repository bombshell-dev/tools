import { x } from 'tinyexec';
import { describe, it, expect, vi } from 'vitest';
import { createMocks } from './test-utils/index.ts';
import { streamOrExit } from './utils.ts';

describe('streamOrExit', () => {
	async function run(script: string) {
		createMocks();
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
		const lines: string[] = [];
		await streamOrExit(x(process.execPath, ['-e', script]), (line) => lines.push(line));
		return { lines, exits: exit.mock.calls.map(([code]) => code) };
	}

	it('streams output and returns on success', async () => {
		expect(await run("console.log('one'); console.log('two')")).toEqual({
			lines: ['one', 'two'],
			exits: [],
		});
	});

	it('exits with the code of a failed child', async () => {
		expect(await run("console.log('one'); process.exit(3)")).toEqual({
			lines: ['one'],
			exits: [3],
		});
	});

	it('exits non-zero when the child is killed by a signal', async () => {
		expect(await run("console.log('one'); process.kill(process.pid, 'SIGKILL')")).toEqual({
			lines: ['one'],
			exits: [1],
		});
	});
});
