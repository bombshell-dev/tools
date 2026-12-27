import { lstat, readdir, readlink, realpath, symlink as fsSymlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { x, type Output } from 'tinyexec';
import { describe, it, expect, vi } from 'vitest';
import { createFixture, createMocks } from '../test-utils/index.ts';
import { resolveLinkTarget } from '../utils.ts';
import {
	copySkills,
	findParentPackage,
	resolveSkillsSource,
	sync,
	updateAgentsMd,
} from './sync.ts';

describe('copySkills', () => {
	it('symlinks each skill into the destination', async () => {
		const fixture = await createFixture({
			'source-skills': {
				build: {
					'SKILL.md': '---\nname: build\ndescription: Build the project.\n---\nbody',
				},
			},
		});

		const source = new URL('source-skills/', fixture.root);
		const dest = new URL('project/skills/', fixture.root);

		const skills = await copySkills({ source, dest });

		expect(skills).toEqual([{ name: 'build', description: 'Build the project.' }]);

		// The destination entry must be a symlink, not a copy.
		const linkPath = fileURLToPath(new URL('build', dest));
		expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);

		// And it must resolve back to the source skill.
		expect(
			pathToFileURL(
				await realpath(fileURLToPath(resolveLinkTarget(dest, await readlink(linkPath)))),
			).href,
		).toBe(pathToFileURL(await realpath(fileURLToPath(new URL('build/', source)))).href);

		// Reading through the link reaches the real file.
		expect(await fixture.text('project/skills/build/SKILL.md')).toContain('name: build');
	});

	it('is idempotent and never touches the source on re-sync', async () => {
		const fixture = await createFixture({
			'source-skills': {
				build: {
					'SKILL.md': '---\nname: build\ndescription: Build the project.\n---\nbody',
				},
			},
		});

		const source = new URL('source-skills/', fixture.root);
		const dest = new URL('project/skills/', fixture.root);

		const first = await copySkills({ source, dest });
		// Re-running must not throw and must yield the same result.
		const second = await copySkills({ source, dest });

		expect(second).toEqual(first);
		// The source skill files must survive a re-sync.
		expect(await fixture.text('source-skills/build/SKILL.md')).toContain('name: build');
		expect(await fixture.text('project/skills/build/SKILL.md')).toContain('name: build');
	});

	it('never replaces a real file or directory', async () => {
		const skill = (name: string): string => `---\nname: ${name}\ndescription: x.\n---\n`;
		const fixture = await createFixture({
			source: {
				build: { 'SKILL.md': skill('build') },
				lint: { 'SKILL.md': skill('lint') },
				test: { 'SKILL.md': skill('test') },
			},
			dest: { build: { 'SKILL.md': 'mine' }, lint: 'mine' },
		});
		createMocks();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const options = {
			source: new URL('source/', fixture.root),
			dest: new URL('dest/', fixture.root),
		};

		for (let run = 0; run < 2; run++) {
			expect((await copySkills(options)).map((s) => s.name)).toEqual(['test']);
		}

		expect(await fixture.text('dest/build/SKILL.md')).toBe('mine');
		expect(await fixture.text('dest/lint')).toBe('mine');
		expect(warn).toHaveBeenCalledTimes(4);
		expect(warn.mock.calls.flat().join('\n')).toContain('build');
	});

	it('reads block scalar descriptions without the indicator', async () => {
		const fixture = await createFixture({
			'source-skills': {
				test: {
					'SKILL.md':
						'---\nname: test\ndescription: >\n  Vitest test runner with colocated .test.ts files.\n  Use when writing tests.\nmetadata:\n  type: core\n---\nbody',
				},
				lint: {
					'SKILL.md': '---\nname: lint\ndescription: |-\n  Lint the project.\n---\nbody',
				},
			},
		});

		const skills = await copySkills({
			source: new URL('source-skills/', fixture.root),
			dest: new URL('project/skills/', fixture.root),
		});

		expect(skills).toEqual(
			expect.arrayContaining([
				{
					name: 'test',
					description: 'Vitest test runner with colocated .test.ts files. Use when writing tests.',
				},
				{ name: 'lint', description: 'Lint the project.' },
			]),
		);
	});

	it('prunes stale links that target the real path of the source', async () => {
		const fixture = await createFixture({
			store: {
				skills: {
					build: { 'SKILL.md': '---\nname: build\ndescription: Build.\n---\n' },
				},
			},
			project: {
				tools: ({ symlink }) => symlink('../store'),
				skills: {},
			},
		});
		// Left behind by an older sync that linked through the real path.
		await fsSymlink(
			`${await realpath(fileURLToPath(new URL('store/skills/', fixture.root)))}/removed`,
			fileURLToPath(new URL('project/skills/removed', fixture.root)),
			process.platform === 'win32' ? 'junction' : 'dir',
		);

		await copySkills({
			source: new URL('project/tools/skills/', fixture.root),
			dest: new URL('project/skills/', fixture.root),
		});

		await expect(
			lstat(fileURLToPath(new URL('project/skills/removed', fixture.root))),
		).rejects.toThrow();
	});
});

describe('updateAgentsMd', () => {
	it('summarizes each skill with its first full sentence', async () => {
		const fixture = await createFixture({ 'AGENTS.md': '# Project\n' });

		await updateAgentsMd({
			root: fixture.root,
			skills: [
				{
					name: 'test',
					description: 'Vitest test runner with colocated .test.ts files. Use when writing tests.',
				},
			],
		});

		expect(await fixture.text('AGENTS.md')).toContain(
			'- **test** — [.agents/skills/test/SKILL.md](.agents/skills/test/SKILL.md) - Vitest test runner with colocated .test.ts files\n',
		);
	});
});

describe('resolveSkillsSource', () => {
	it('prefers the project node_modules path over the real store path', async () => {
		const fixture = await createFixture({
			store: { tools: { skills: { build: { 'SKILL.md': '' } } } },
			project: {
				'node_modules/@bomb.sh/tools': ({ symlink }) => symlink('../../../store/tools'),
			},
		});
		const root = new URL('project/', fixture.root);
		const fallback = new URL('store/tools/skills/', fixture.root);

		expect((await resolveSkillsSource(root, fallback)).href).toBe(
			new URL('node_modules/@bomb.sh/tools/skills/', root).href,
		);
	});

	it('falls back when the project has no linked @bomb.sh/tools', async () => {
		const fixture = await createFixture({ project: {} });
		const fallback = new URL('store/tools/skills/', fixture.root);

		expect(await resolveSkillsSource(new URL('project/', fixture.root), fallback)).toBe(fallback);
	});
});

describe('findParentPackage', () => {
	it('resolves the project root from INIT_CWD, not from this package', async () => {
		const fixture = await createFixture({
			project: {
				'package.json': '{ "name": "my-app" }',
				nested: {},
			},
		});
		createMocks({ env: { INIT_CWD: fileURLToPath(new URL('project/nested/', fixture.root)) } });

		const found = await findParentPackage();

		expect(found && pathToFileURL(found).href).toBe(
			new URL('project/package.json', fixture.root).href,
		);
	});

	it('returns null when invoked inside @bomb.sh/tools itself', async () => {
		const fixture = await createFixture({
			'package.json': '{ "name": "@bomb.sh/tools" }',
		});
		createMocks({ env: { INIT_CWD: fileURLToPath(fixture.root) } });

		expect(await findParentPackage()).toBe(null);
	});
});

describe('sync', () => {
	it('links skills into .agents/skills and replaces links from older syncs', async () => {
		const fixture = await createFixture({
			store: {
				tools: {
					skills: {
						lifecycle: {
							'SKILL.md': '---\nname: lifecycle\ndescription: Lifecycle.\n---\nbody',
						},
					},
				},
			},
			project: {
				'package.json': '{ "name": "my-app" }',
				'AGENTS.md': '# Project\n',
				'.gitignore': 'node_modules\n\n# bsh:skills\nskills/lifecycle/\n# /bsh:skills\n',
				'node_modules/@bomb.sh/tools': ({ symlink }) => symlink('../../../store/tools'),
				// Left behind by an older version, now dangling.
				skills: {
					lifecycle: ({ symlink }) =>
						symlink('../node_modules/.pnpm/old-hash/node_modules/@bomb.sh/tools/skills/lifecycle'),
					'mine.md': 'user-owned',
				},
			},
		});
		// Resolve the real path so relative links survive a symlinked tmpdir (macOS).
		const project = await realpath(fileURLToPath(new URL('project/', fixture.root)));
		createMocks({ env: { INIT_CWD: project } });
		vi.spyOn(console, 'info').mockImplementation(() => {});

		await sync({ args: [] });

		const link = fileURLToPath(new URL('project/.agents/skills/lifecycle', fixture.root));
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await fixture.text('project/.agents/skills/lifecycle/SKILL.md')).toContain(
			'name: lifecycle',
		);

		await expect(
			lstat(fileURLToPath(new URL('project/skills/lifecycle', fixture.root))),
		).rejects.toThrow();
		expect(await fixture.text('project/skills/mine.md')).toBe('user-owned');

		const gitignore = await fixture.text('project/.gitignore');
		expect(gitignore).toMatch(/^\.agents\/skills\/lifecycle$/m);
		expect(gitignore).not.toMatch(/^skills\//m);

		expect(await fixture.text('project/AGENTS.md')).toContain(
			'[.agents/skills/lifecycle/SKILL.md](.agents/skills/lifecycle/SKILL.md)',
		);
	});

	it('writes .gitignore entries that git applies to the skill links', async () => {
		const fixture = await createFixture({
			project: { 'package.json': '{ "name": "my-app" }' },
		});
		const project = await realpath(fileURLToPath(new URL('project/', fixture.root)));
		createMocks({ env: { INIT_CWD: project } });
		vi.spyOn(console, 'info').mockImplementation(() => {});
		// Keep the user's global and system git config (and its excludes file) out of the result.
		const git = (args: string[]): PromiseLike<Output> =>
			x('git', args, {
				nodeOptions: {
					cwd: project,
					env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
				},
				throwOnError: true,
			});
		await git(['init', '--quiet']);

		await sync({ args: [] });

		expect(await readdir(new URL('project/.agents/skills/', fixture.root))).toContain('lifecycle');
		const status = await git(['status', '--porcelain', '--untracked-files=all', '--', '.agents']);
		expect(status.stdout).toBe('');
	});

	it('rewrites .gitignore entries from older syncs and keeps content outside the block', async () => {
		const fixture = await createFixture({
			project: {
				'package.json': '{ "name": "my-app" }',
				'.gitignore':
					'node_modules\n\n# bsh:skills\n.agents/skills/lifecycle/\n.agents/skills/removed/\n# /bsh:skills\n\ndist\n',
			},
		});
		const project = await realpath(fileURLToPath(new URL('project/', fixture.root)));
		createMocks({ env: { INIT_CWD: project } });
		vi.spyOn(console, 'info').mockImplementation(() => {});

		await sync({ args: [] });

		const linked = (await readdir(new URL('project/.agents/skills/', fixture.root))).toSorted();
		const gitignore = await fixture.text('project/.gitignore');
		const match = /^node_modules\n\n# bsh:skills\n([\s\S]*)\n# \/bsh:skills\n\ndist\n$/.exec(
			gitignore!,
		);
		expect(match).not.toBeNull();
		expect(match![1]!.split('\n').toSorted()).toEqual(
			linked.map((name) => `.agents/skills/${name}`),
		);
	});

	it('leaves skipped skills out of .gitignore and AGENTS.md', async () => {
		const fixture = await createFixture({
			project: {
				'package.json': '{ "name": "my-app" }',
				'.agents/skills/build/SKILL.md': 'mine',
			},
		});
		const project = await realpath(fileURLToPath(new URL('project/', fixture.root)));
		createMocks({ env: { INIT_CWD: project } });
		vi.spyOn(console, 'info').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});

		await sync({ args: [] });

		for (const file of ['project/.gitignore', 'project/AGENTS.md']) {
			const content = await fixture.text(file);
			expect(content).toContain('.agents/skills/lint');
			expect(content).not.toContain('.agents/skills/build');
		}
	});

	it('removes the legacy skills directory once it is empty', async () => {
		const fixture = await createFixture({
			project: {
				'package.json': '{ "name": "my-app" }',
				skills: { lifecycle: ({ symlink }) => symlink('../gone/lifecycle') },
			},
		});
		const project = await realpath(fileURLToPath(new URL('project/', fixture.root)));
		createMocks({ env: { INIT_CWD: project } });
		vi.spyOn(console, 'info').mockImplementation(() => {});

		await sync({ args: [] });

		expect(await fixture.isDirectory('project/skills')).toBe(false);
	});
});
