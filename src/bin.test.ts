import { chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { x, type Output } from 'tinyexec';
import { describe, it, expect } from 'vitest';
import { createFixture } from './test-utils/index.ts';

const bin = fileURLToPath(new URL('./bin.ts', import.meta.url));

async function bsh(args: string[], cwd?: URL): Promise<Output> {
	return x(process.execPath, ['--experimental-strip-types', '--no-warnings', bin, ...args], {
		nodeOptions: cwd ? { cwd: fileURLToPath(cwd) } : {},
		throwOnError: false,
	});
}

describe('bsh', () => {
	it.each(['lnit', 'constructor'])('rejects the unknown command %s', async (command) => {
		const result = await bsh([command]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(`Unknown command: ${command}`);
		expect(result.stdout).toBe('');
	});

	it('lists commands when none is given', async () => {
		const result = await bsh([]);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('Available commands');
	});
});

describe('bsh init', () => {
	it('leaves the project alone when the template download fails', async () => {
		const fixture = await createFixture({
			'package.json': '{ "name": "$name" }',
			'README.md': '# $name',
			'node_modules/.bin/pnpx': '#!/bin/sh\necho "download failed" >&2\nexit 3\n',
			'node_modules/.bin/pnpx.cmd': '@echo download failed 1>&2\r\n@exit /b 3\r\n',
		});
		await chmod(fixture.resolve('node_modules/.bin/pnpx'), 0o755);

		const result = await bsh(['init'], fixture.root);

		expect(result.exitCode).toBe(3);
		expect(result.stdout).toContain('download failed');
		expect(await fixture.text('package.json')).toBe('{ "name": "$name" }');
		expect(await fixture.text('README.md')).toBe('# $name');
	});
});

describe('bsh dev', () => {
	it('runs a TypeScript entry', async () => {
		// Dev watches until it is stopped, so the entry kills the watcher that runs it.
		const fixture = await createFixture({
			src: {
				'index.ts':
					"const message: string = 'dev is running';\nconsole.log(message);\nprocess.kill(process.ppid, 'SIGKILL');\n",
			},
		});

		const result = await bsh(['dev'], fixture.root);

		expect(result.stdout).toContain('dev is running');
	});

	it('exits non-zero when the dev process fails', async () => {
		// `--watch-path=./src/` throws when the directory is missing.
		const fixture = await createFixture({ 'index.ts': '' });

		const result = await bsh(['dev', './index.ts'], fixture.root);

		expect(result.exitCode).toBe(1);
	});
});
