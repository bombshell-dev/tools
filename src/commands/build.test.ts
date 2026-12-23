import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { x } from 'tinyexec';
import { describe, it, expect } from 'vitest';
import { createFixture } from '../test-utils/index.ts';

const bin = fileURLToPath(new URL('../bin.ts', import.meta.url));

describe('build command', () => {
	it('emits no source maps when the project enables declarationMap', async () => {
		const fixture = await createFixture({
			'package.json': {
				name: 'test-pkg',
				version: '0.0.0',
				type: 'module',
				files: ['dist'],
				exports: { '.': { types: './dist/index.d.mts', import: './dist/index.mjs' } },
			},
			'tsconfig.json': { compilerOptions: { declaration: true, declarationMap: true } },
			src: { 'index.ts': 'export const one: number = 1;\n' },
		});

		const result = await x(
			process.execPath,
			['--experimental-strip-types', '--no-warnings', bin, 'build'],
			{ nodeOptions: { cwd: fileURLToPath(fixture.root) }, throwOnError: false },
		);

		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		const files = await readdir(new URL('dist/', fixture.root));
		expect(files.toSorted()).toEqual(['index.d.mts', 'index.mjs']);
	});
});
