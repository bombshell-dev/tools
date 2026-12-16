import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createFixture } from '../test-utils/index.ts';
import {
	parseKnipOutput,
	parseTscOutput,
	runKnip,
	runKnipFix,
	runOxlint,
	runTypeScript,
} from './lint.ts';
import { fileURLToPath } from 'node:url';

describe('lint command', () => {
	let originalCwd: string;
	let fixture: Awaited<ReturnType<typeof createFixture>>;

	beforeEach(() => {
		originalCwd = process.cwd();
	});

	afterEach(async () => {
		process.chdir(originalCwd);
		if (fixture) await fixture.cleanup();
	});

	describe('runOxlint', () => {
		it('detects violations in bad code', async () => {
			fixture = await createFixture({
				src: {
					'index.ts': 'var x = 1;',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runOxlint(['./src']);

			expect(violations).not.toEqual([]);
			expect(violations).toMatchSnapshot();
		});

		it('returns empty array for clean code', async () => {
			fixture = await createFixture({
				src: {
					'index.ts': `
						export const x = 1;
					`,
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runOxlint(['./src']);

			expect(violations).toEqual([]);
		});

		it('scopes surface rules to the public API surface', async () => {
			fixture = await createFixture({
				'package.json': {
					name: 'test-pkg',
					exports: { '.': './dist/index.mjs' },
				},
				src: {
					'index.ts': 'export function syncPublic() { return 1; }\n',
					'internal.ts': 'export function syncInternal() { return 2; }\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runOxlint(['./src']);
			const asyncWarnings = violations.filter(
				(v) => v.code === 'bombshell-dev(exported-function-async)',
			);

			expect(asyncWarnings).toHaveLength(1);
			expect(asyncWarnings[0]!.file).toBe('src/index.ts');
		});

		it('silences surface rules for packages without a publish surface', async () => {
			fixture = await createFixture({
				'package.json': { name: 'test-app', private: true },
				src: {
					'index.ts': 'export function syncInternal() { return 1; }\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runOxlint(['./src']);

			expect(violations.filter((v) => v.code === 'bombshell-dev(exported-function-async)')).toEqual(
				[],
			);
		});

		it('auto-fixes console.log to console.info', async () => {
			fixture = await createFixture({
				src: {
					'index.ts': 'console.log("hello");\nconsole.info("ok");\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			await runOxlint(['./src'], true);

			expect(await fixture.text('src/index.ts')).toBe(
				'console.info("hello");\nconsole.info("ok");\n',
			);
		});
	});

	describe('bombshell-dev/max-params', () => {
		it('flags authored signatures but not conformance to external APIs', async () => {
			fixture = await createFixture({
				src: {
					'index.ts': `
						export function fourParams(a: number, b: number, c: number, d: number): number { return a + b + c + d; }
						export const arrow = (a: number, b: number, c: number): number => a + b + c;
						class Point { constructor(x: number, y: number, z: number) { void x; void y; void z; } }

						interface Listener { on(event: string, data: unknown, ctx: unknown): void }
						class MyListener implements Listener {
							on(event: string, data: unknown, ctx: unknown): void { void event; void data; void ctx; }
						}

						class Base { render(a: string, b: string, c: string): void { void a; void b; void c; } }
						class Sub extends Base {
							override render(a: string, b: string, c: string): void { void a; void b; void c; }
						}

						const handlers = {
							handle(a: string, b: string, c: string): void { void a; void b; void c; },
						};
						[1].forEach((a, b, c) => { void a; void b; void c; });
						void handlers; void Point; void MyListener; void Sub;
					`,
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runOxlint(['./src']);
			const maxParams = violations.filter((v) => v.code === 'bombshell-dev(max-params)');

			expect(maxParams.map((v) => v.line!).sort((a, b) => a - b)).toEqual([2, 3, 4, 11]);
		});
	});

	describe('runTypeScript', () => {
		const all = ['root.ts', 'src-other/index.ts', 'src/index.ts', 'src/nested/deep.ts'];

		it.each([
			{ targets: [], expected: all },
			{ targets: ['.'], expected: all },
			{ targets: ['./'], expected: all },
			{ targets: ['src/..'], expected: all },
			{ targets: ['src'], expected: ['src/index.ts', 'src/nested/deep.ts'] },
			{ targets: ['./src/'], expected: ['src/index.ts', 'src/nested/deep.ts'] },
			{ targets: ['src/index.ts'], expected: ['src/index.ts'] },
			{ targets: ['root.ts', './src/nested'], expected: ['root.ts', 'src/nested/deep.ts'] },
			{ targets: ['missing'], expected: [] },
		])('reports errors within $targets', async ({ targets, expected }) => {
			const bad = 'export const x: number = "nope";\n';
			fixture = await createFixture({
				'tsconfig.json': { compilerOptions: { strict: true, types: [] } },
				'root.ts': bad,
				src: { 'index.ts': bad, nested: { 'deep.ts': bad } },
				'src-other': { 'index.ts': bad },
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runTypeScript(targets);

			expect(violations.map((v) => v.file).sort()).toEqual(expected);
		});

		it.each([
			{ code: 'TS18003', tsconfig: { include: ['missing'] }, targets: [] },
			{ code: 'TS18003', tsconfig: { include: ['missing'] }, targets: ['src'] },
			{ code: 'TS2688', tsconfig: { compilerOptions: { types: ['missing'] } }, targets: [] },
			{ code: 'TS2688', tsconfig: { compilerOptions: { types: ['missing'] } }, targets: ['src'] },
		])('reports project-level $code with targets $targets', async ({ code, tsconfig, targets }) => {
			fixture = await createFixture({
				'tsconfig.json': tsconfig,
				src: { 'index.ts': 'export const x = 1;\n' },
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runTypeScript(targets);

			expect(violations).toEqual([
				expect.objectContaining({ tool: 'tsc', level: 'error', code, file: undefined }),
			]);
		});

		it.each([
			{ file: 'tsconfig.json', tsconfig: { compilerOptions: { strict: 'x' } } },
			{ file: 'base.json', tsconfig: { extends: './base.json' } },
		])('reports errors inside $file for any target', async ({ file, tsconfig }) => {
			fixture = await createFixture({
				'tsconfig.json': tsconfig,
				'base.json': { compilerOptions: { strict: 'x' } },
				src: { 'index.ts': 'export const x = 1;\n' },
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runTypeScript(['src']);

			expect(violations).toEqual([expect.objectContaining({ code: 'TS5024', file })]);
		});

		it('accepts absolute targets', async () => {
			fixture = await createFixture({
				'tsconfig.json': { compilerOptions: { strict: true, types: [] } },
				'root.ts': 'export const x: number = "nope";\n',
				src: { 'index.ts': 'export const x: number = "nope";\n' },
			});
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runTypeScript([`${process.cwd()}/src`]);

			expect(violations.map((v) => v.file)).toEqual(['src/index.ts']);
		});
	});

	describe('runTypeScript project discovery', () => {
		const bad = 'export const x: number = "nope";\n';
		const options = { strict: true, types: [] };

		it('checks every referenced project', async () => {
			fixture = await createFixture({
				'tsconfig.json': {
					files: [],
					references: [{ path: './tsconfig.lib.json' }, { path: './app' }],
				},
				'tsconfig.lib.json': { compilerOptions: options, include: ['lib'] },
				lib: { 'index.ts': bad },
				app: {
					'tsconfig.json': { compilerOptions: options, references: [{ path: '../nested' }] },
					'main.ts': bad,
				},
				nested: {
					'tsconfig.json': { compilerOptions: { ...options, composite: true } },
					'deep.ts': bad,
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const all = await runTypeScript([]);
			const app = await runTypeScript(['app']);

			expect(all.map((v) => v.file).sort()).toEqual([
				'app/main.ts',
				'lib/index.ts',
				'nested/deep.ts',
			]);
			expect(app.map((v) => v.file)).toEqual(['app/main.ts']);
		});

		it('reports an error once when projects share a file', async () => {
			const project = { compilerOptions: options, include: ['src'] };
			fixture = await createFixture({
				'tsconfig.json': { files: [], references: [{ path: './a.json' }, { path: './b.json' }] },
				'a.json': project,
				'b.json': project,
				src: { 'index.ts': bad },
			});
			process.chdir(fileURLToPath(fixture.root));

			expect((await runTypeScript([])).map((v) => v.file)).toEqual(['src/index.ts']);
		});

		it('terminates on circular references', async () => {
			const compilerOptions = { ...options, composite: true };
			fixture = await createFixture({
				'tsconfig.json': { compilerOptions, include: ['a'], references: [{ path: './b' }] },
				a: { 'index.ts': 'export const a = 1;\n' },
				b: {
					'tsconfig.json': { compilerOptions, references: [{ path: '..' }] },
					'index.ts': 'export const b = 1;\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			expect(await runTypeScript([])).toEqual([]);
		});

		it('emits no build output', async () => {
			fixture = await createFixture({
				'tsconfig.json': { files: [], references: [{ path: './tsconfig.lib.json' }] },
				'tsconfig.lib.json': {
					compilerOptions: { ...options, outDir: './dist', declaration: true },
					include: ['src'],
				},
				src: { 'index.ts': 'export const x = 1;\n' },
			});
			process.chdir(fileURLToPath(fixture.root));

			expect(await runTypeScript([])).toEqual([]);
			expect(await fixture.isDirectory('dist')).toBe(false);
		});

		it('fails when TypeScript files have no tsconfig', async () => {
			fixture = await createFixture({
				src: { 'index.ts': 'export const x = 1;\n' },
				scripts: { 'run.js': '' },
			});
			process.chdir(fileURLToPath(fixture.root));

			expect(await runTypeScript([])).toEqual([
				expect.objectContaining({ level: 'error', code: 'missing-tsconfig' }),
			]);
			expect(await runTypeScript(['src/index.ts'])).toHaveLength(1);
			expect(await runTypeScript(['scripts'])).toEqual([]);
		});

		it('passes without a tsconfig when there is nothing to typecheck', async () => {
			fixture = await createFixture({
				'index.js': '',
				'types.d.ts': '',
				'node_modules/dep/index.ts': '',
				'dist/index.ts': '',
			});
			process.chdir(fileURLToPath(fixture.root));

			expect(await runTypeScript([])).toEqual([]);
		});
	});

	describe('parseTscOutput', () => {
		const diagnostic = 'src/a.ts(1,2): error TS2322: Nope.\n';

		it('returns diagnostics from a failed typecheck', () => {
			expect(parseTscOutput({ stdout: diagnostic, stderr: '', exitCode: 1 })).toHaveLength(1);
		});

		it('throws with the output when tsc crashes', () => {
			expect(() => parseTscOutput({ stdout: '', stderr: 'panic: oops', exitCode: 2 })).toThrow(
				/code 2[\s\S]*panic: oops/,
			);
		});

		it('throws when tsc is killed, even after reporting diagnostics', () => {
			expect(() => parseTscOutput({ stdout: diagnostic, stderr: '', exitCode: undefined })).toThrow(
				/killed/,
			);
		});
	});

	describe('parseKnipOutput', () => {
		it('returns nothing for a clean, silent run', () => {
			expect(parseKnipOutput({ stdout: '', stderr: '', exitCode: 0 })).toEqual([]);
		});

		it.each([
			{ exitCode: 2, stdout: '', message: /code 2[\s\S]*boom/ },
			{ exitCode: 2, stdout: 'not json', message: /code 2[\s\S]*not json[\s\S]*boom/ },
			{ exitCode: undefined, stdout: '', message: /killed[\s\S]*boom/ },
		])('throws with the output on exit code $exitCode', ({ exitCode, stdout, message }) => {
			expect(() => parseKnipOutput({ stdout, stderr: 'boom', exitCode })).toThrow(message);
		});
	});

	describe('runKnipFix', () => {
		it('removes unused dependencies from package.json', async () => {
			fixture = await createFixture({
				'package.json': {
					name: 'test-pkg',
					version: '1.0.0',
					type: 'module',
					exports: './src/index.ts',
					dependencies: { 'left-pad': '^1.3.0' },
				},
				src: {
					'index.ts': 'export const value = 42;\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			const before = await runKnip();
			expect(before.some((v) => v.code === 'unused-dependency')).toBe(true);

			await runKnipFix();

			const pkg = (await fixture.json('package.json')) as { dependencies?: unknown };
			expect(pkg.dependencies ?? {}).toEqual({});
			expect(await runKnip()).toEqual([]);
		});
	});

	describe('runKnip', () => {
		const knipFixture = () =>
			createFixture({
				'package.json': {
					name: 'test-pkg',
					version: '1.0.0',
					type: 'module',
					exports: './src/index.ts',
				},
				src: {
					'index.ts': `
						import { used } from "./used";
						console.log(used);
						export const value = 42; 
					`,
					'used.ts': `
						export const used = "used";
						export const unusedExport = "unusedExport";
					`,
					'unused-file.ts': `
						export const unused = "unused";
					`,
				},
			});

		it('reports missing packages and unresolved imports as errors', async () => {
			fixture = await createFixture({
				'package.json': { name: 'test-pkg', type: 'module', exports: './src/index.ts' },
				src: {
					'index.ts':
						'import a from "left-pad";\nimport b from "./gone.ts";\nexport const x = [a, b];\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			expect(await runKnip()).toEqual([
				expect.objectContaining({
					level: 'error',
					code: 'unlisted-dependency',
					file: 'src/index.ts',
					line: 1,
				}),
				expect.objectContaining({
					level: 'error',
					code: 'unresolved-import',
					file: 'src/index.ts',
					line: 2,
				}),
			]);
		});

		it('allows vitest to be missing, since `bsh test` provides it', async () => {
			fixture = await createFixture({
				'package.json': { name: 'test-pkg', type: 'module', exports: './src/index.ts' },
				'knip.json': { entry: ['src/*.test.ts'] },
				src: {
					'index.ts': 'export const x = 1;\n',
					'index.test.ts':
						'import { it } from "vitest";\nimport a from "left-pad";\nit("works", () => a);\n',
				},
			});
			process.chdir(fileURLToPath(fixture.root));

			expect((await runKnip()).map((v) => v.message)).toEqual([
				"'left-pad' is used but missing from package.json",
			]);
		});

		it('reports dead code only in strict mode', async () => {
			fixture = await knipFixture();
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runKnip({ strict: true });

			expect(violations).not.toEqual([]);
			expect(violations).toMatchSnapshot();
		});

		it('filters dead-code issues by default', async () => {
			fixture = await knipFixture();
			process.chdir(fileURLToPath(fixture.root));

			const violations = await runKnip();

			expect(violations).toEqual([]);
		});
	});
});
