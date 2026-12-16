import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { parse } from '@bomb.sh/args';
import { x, type Output } from 'tinyexec';
import type { JSONReport as KnipJSONReport } from 'knip';
import type { CommandContext } from '../context.ts';
import { getPublicSurface } from '../surface.ts';
import { local, toolFailure, ToolsError } from '../utils.ts';

const oxlintConfig = fileURLToPath(new URL('../../oxlintrc.json', import.meta.url));

/**
 * Rules that only apply to the public API surface (see `surface.ts`).
 * Moved from the global ruleset into `overrides` at runtime.
 */
const SURFACE_RULES = [
	'bombshell-dev/exported-function-async',
	'bombshell-dev/require-export-jsdoc',
];

/**
 * Generate the effective oxlint config for the project at `cwd`.
 *
 * Surface-scoped rules are lifted out of the shared config's global ruleset
 * and re-applied via `overrides` limited to the package's public API surface,
 * so internal modules aren't held to public-API conventions. Written into the
 * project root because oxlint resolves `overrides.files` relative to the
 * config location; deleted after the run.
 */
async function withEffectiveConfig<T>(run: (configPath: string) => Promise<T>): Promise<T> {
	const cwd = process.cwd();
	const base = JSON.parse(await readFile(oxlintConfig, 'utf-8'));
	delete base.$schema;

	// jsPlugins paths are relative to the shared config — make them absolute
	// so the generated copy can live anywhere.
	if (Array.isArray(base.jsPlugins)) {
		base.jsPlugins = base.jsPlugins.map((plugin: string) =>
			fileURLToPath(new URL(plugin, new URL('../../oxlintrc.json', import.meta.url))),
		);
	}

	const surface = await getPublicSurface(new URL(`file://${cwd}/`));
	const scoped: Record<string, unknown> = {};
	for (const rule of SURFACE_RULES) {
		if (base.rules?.[rule] !== undefined) {
			scoped[rule] = base.rules[rule];
			delete base.rules[rule];
		}
	}
	if (surface.length > 0 && Object.keys(scoped).length > 0) {
		base.overrides = [...(base.overrides ?? []), { files: surface, rules: scoped }];
	}

	const configPath = `${cwd}/.bsh.oxlintrc.json`;
	await writeFile(configPath, JSON.stringify(base, null, 2));
	try {
		return await run(configPath);
	} finally {
		await rm(configPath, { force: true });
	}
}

// -- Types --

interface Violation {
	tool: 'oxlint' | 'publint' | 'knip' | 'tsc';
	level: 'error' | 'warning' | 'suggestion';
	code: string;
	message: string;
	file?: string;
	line?: number;
	column?: number;
}

// -- Tool Runners --

export async function runOxlint(targets: string[], fix?: boolean): Promise<Violation[]> {
	return withEffectiveConfig(async (config) => {
		const args = ['-c', config, '--format=json', ...targets];
		if (fix) args.push('--fix');
		const result = await x(local('oxlint'), args, { throwOnError: false });
		try {
			const json = JSON.parse(result.stdout);
			return (json.diagnostics ?? []).map(
				(d: {
					message: string;
					code: string;
					severity: string;
					filename?: string;
					labels?: Array<{ span?: { line?: number; column?: number } }>;
				}) => ({
					tool: 'oxlint' as const,
					level: d.severity === 'error' ? 'error' : 'warning',
					code: d.code ?? 'unknown',
					message: d.message,
					file: d.filename,
					line: d.labels?.[0]?.span?.line,
					column: d.labels?.[0]?.span?.column,
				}),
			);
		} catch {
			if (result.exitCode !== 0)
				throw new ToolsError(`oxlint exited with code ${result.exitCode}`, 'oxlint-exit');
			// no-ops do not produce valid JSON — fall back to raw output
			console.info(result.stdout);
			return [];
		}
	});
}

/**
 * Mechanically fix knip-reported issues. Dependency hygiene (removing unused
 * deps from package.json) always runs with `--fix`; dead-code fixes (unused
 * exports/types) only run in `--strict` mode, matching the report tiers.
 * Unused files are never deleted automatically.
 */
export async function runKnipFix(strict?: boolean): Promise<void> {
	const types = strict ? 'dependencies,exports,types' : 'dependencies';
	await x(local('knip'), ['--fix', '--fix-type', types, '--no-progress'], {
		throwOnError: false,
	});
}

/**
 * Knip dead-code issue kinds (unused exports/types/files) fire constantly
 * mid-implementation — an export is "unused" until its consumer exists.
 * They only carry signal as a commit-time gate, so they require `--strict`.
 * Dependency hygiene issues are stable and always reported. Missing packages
 * and unresolved imports are errors: the code is broken, not just untidy.
 */
export async function runKnip(options?: { strict?: boolean }): Promise<Violation[]> {
	const args = ['--no-progress', '--reporter', 'json'];
	return parseKnipOutput(await x(local('knip'), args, { throwOnError: false }), options);
}

/** Convert knip's JSON report to violations. Throws if knip itself failed. */
export function parseKnipOutput(result: Output, options?: { strict?: boolean }): Violation[] {
	if (!result.stdout.trim()) {
		if (result.exitCode !== 0) throw toolFailure('knip', result);
		return [];
	}

	let json: KnipJSONReport;
	try {
		json = JSON.parse(result.stdout);
	} catch {
		if (result.exitCode !== 0) throw toolFailure('knip', result);
		return [];
	}
	const violations: Violation[] = [];

	for (const issue of json.issues) {
		for (const dep of issue.dependencies ?? []) {
			violations.push({
				tool: 'knip',
				level: 'warning',
				code: 'unused-dependency',
				message: `Unused dependency '${dep.name}'`,
				file: issue.file,
				line: dep.line,
				column: dep.col,
			});
		}
		for (const dep of issue.devDependencies ?? []) {
			violations.push({
				tool: 'knip',
				level: 'warning',
				code: 'unused-devDependency',
				message: `Unused devDependency '${dep.name}'`,
				file: issue.file,
				line: dep.line,
				column: dep.col,
			});
		}
		// knip reports positions here, but its types omit them.
		const unlisted: { name: string; line?: number; col?: number }[] = issue.unlisted ?? [];
		for (const dep of unlisted) {
			// `bsh test` provides vitest, so packages don't need to list it.
			if (dep.name === 'vitest') continue;
			violations.push({
				tool: 'knip',
				level: 'error',
				code: 'unlisted-dependency',
				message: `'${dep.name}' is used but missing from package.json`,
				file: issue.file,
				line: dep.line,
				column: dep.col,
			});
		}
		for (const imp of issue.unresolved ?? []) {
			violations.push({
				tool: 'knip',
				level: 'error',
				code: 'unresolved-import',
				message: `Cannot resolve import '${imp.name}'`,
				file: issue.file,
				line: imp.line,
				column: imp.col,
			});
		}
		if (!options?.strict) continue;
		for (const exp of issue.exports ?? []) {
			violations.push({
				tool: 'knip',
				level: 'warning',
				code: 'unused-export',
				message: `Unused export '${exp.name}'`,
				file: issue.file,
				line: exp.line,
				column: exp.col,
			});
		}
		for (const t of issue.types ?? []) {
			violations.push({
				tool: 'knip',
				level: 'warning',
				code: 'unused-type',
				message: `Unused type '${t.name}'`,
				file: issue.file,
				line: t.line,
				column: t.col,
			});
		}
		for (const file of issue.files ?? []) {
			violations.push({
				tool: 'knip',
				level: 'warning',
				code: 'unused-file',
				message: `Unused file`,
				file: issue.file,
				line: file.line,
				column: file.col,
			});
		}
	}

	return violations;
}

/**
 * Typecheck the project at the cwd, plus every project it references.
 *
 * Each one runs in project mode: passing files on the command line makes tsc
 * skip the tsconfig (TS5112), so explicit targets filter the report instead.
 * Referenced projects run one by one because `tsc --noEmit` ignores references
 * and `tsc -b --noEmit` rejects projects that depend on each other (TS6310).
 */
export async function runTypeScript(targets: string[]): Promise<Violation[]> {
	const root = findTsconfig();
	if (!root) {
		const file = await findTypeScriptFile(targets.length > 0 ? targets : ['.']);
		if (!file) return [];
		return [
			{
				tool: 'tsc',
				level: 'error',
				code: 'missing-tsconfig',
				message: `${file} cannot be typechecked without a tsconfig.json. Add one to ${process.cwd()}`,
			},
		];
	}

	const reports = await Promise.all(
		(await collectProjects(root)).map(async (project) =>
			parseTscOutput(
				await x(local('tsc'), ['--noEmit', '--pretty', 'false', '-p', fileURLToPath(project)], {
					throwOnError: false,
				}),
			),
		),
	);
	// Projects can share files, so the same error may be reported more than once.
	const violations = [...new Map(reports.flat().map((v) => [JSON.stringify(v), v])).values()];
	if (targets.length === 0) return violations;
	// Config errors affect every target. An extended config can have any name, so match on `.json`.
	return violations.filter(
		({ file }) =>
			!file || file.endsWith('.json') || targets.some((target) => isWithin(file, target)),
	);
}

/** Convert tsc's output to violations. Throws if tsc itself failed. */
export function parseTscOutput(result: Output): Violation[] {
	const violations: Violation[] = [];
	// Project-level errors (e.g. a broken tsconfig) have no file location.
	const re = /^(?:(.+)\((\d+),(\d+)\): )?(error|warning) (TS\d+): (.+)$/gm;
	for (const match of `${result.stdout}${result.stderr}`.matchAll(re)) {
		violations.push({
			tool: 'tsc',
			level: match[4] === 'error' ? 'error' : 'warning',
			code: match[5]!,
			message: match[6]!,
			file: match[1],
			line: match[2] ? Number(match[2]) : undefined,
			column: match[3] ? Number(match[3]) : undefined,
		});
	}
	const killed = result.exitCode === undefined;
	if (killed || (result.exitCode !== 0 && violations.length === 0)) {
		throw toolFailure('tsc', result);
	}
	return violations;
}

/** Find the nearest tsconfig.json at or above the cwd, like tsc does. */
function findTsconfig(): URL | undefined {
	let dir = pathToFileURL(`${process.cwd()}/`);
	while (true) {
		const config = new URL('tsconfig.json', dir);
		if (existsSync(config)) return config;
		const parent = new URL('../', dir);
		if (parent.href === dir.href) return undefined;
		dir = parent;
	}
}

/** List `root` and every tsconfig reachable through its `references`. */
async function collectProjects(root: URL): Promise<URL[]> {
	const projects = new Map([[root.href, root]]);
	// Entries added during iteration are visited too.
	for (const config of projects.values()) {
		for (const path of await readReferences(config)) {
			const file = path.endsWith('.json') ? path : `${path}/tsconfig.json`;
			const dir = fileURLToPath(new URL('./', config));
			const url = pathToFileURL(file.startsWith('/') ? file : `${dir}${file}`);
			projects.set(url.href, url);
		}
	}
	return [...projects.values()];
}

async function readReferences(config: URL): Promise<string[]> {
	// tsc parses the comments and trailing commas that JSON.parse rejects.
	const result = await x(local('tsc'), ['--showConfig', '-p', fileURLToPath(config)], {
		throwOnError: false,
	});
	if (result.exitCode === undefined) throw toolFailure('tsc', result);
	// An unreadable config has no references to follow; typechecking it reports why.
	if (result.exitCode !== 0) return [];
	const { references = [] }: { references?: { path: string }[] } = JSON.parse(result.stdout);
	return references.map((reference) => reference.path);
}

/** Find the first TypeScript source file within `paths`, skipping dependencies and output. */
async function findTypeScriptFile(paths: string[]): Promise<string | undefined> {
	for (const path of paths) {
		const stats = await stat(path).catch(() => undefined);
		if (stats?.isFile() && /(?<!\.d)\.[cm]?tsx?$/.test(path)) return path;
		if (!stats?.isDirectory()) continue;

		const entries = await readdir(path, { withFileTypes: true });
		const children = entries
			.filter((entry) => entry.isFile() || entry.isDirectory())
			.filter((entry) => !/^(\..*|node_modules|dist)$/.test(entry.name))
			.map((entry) => (path === '.' ? entry.name : `${path.replace(/\/$/, '')}/${entry.name}`));
		const found = await findTypeScriptFile(children);
		if (found) return found;
	}
	return undefined;
}

/** Whether `file` is `target` or nested inside it. Both resolve from the cwd. */
function isWithin(file: string, target: string): boolean {
	const fileHref = pathToFileURL(file).href;
	const targetHref = pathToFileURL(target).href.replace(/\/$/, '');
	return fileHref === targetHref || fileHref.startsWith(`${targetHref}/`);
}

// -- Output --

const colors = {
	error: '\x1b[31m',
	warning: '\x1b[33m',
	suggestion: '\x1b[34m',
	dim: '\x1b[2m',
	reset: '\x1b[0m',
};

function printViolation(v: Violation) {
	const loc = v.line != null ? `  ${v.line}:${v.column ?? 0}` : '  -';
	const color = colors[v.level];
	const tag = `${v.tool}/${v.code}`;
	console.log(
		`${colors.dim}${loc.padEnd(10)}${colors.reset}${color}${v.level.padEnd(12)}${colors.reset}${v.message}  ${colors.dim}${tag}${colors.reset}`,
	);
}

function countByLevel(violations: Violation[]) {
	const counts = { error: 0, warning: 0, suggestion: 0 };
	for (const v of violations) counts[v.level]++;
	return counts;
}

function printSummary(violations: Violation[]) {
	const counts = countByLevel(violations);
	const parts = [];
	if (counts.error)
		parts.push(`${colors.error}${counts.error} error${counts.error > 1 ? 's' : ''}${colors.reset}`);
	if (counts.warning)
		parts.push(
			`${colors.warning}${counts.warning} warning${counts.warning > 1 ? 's' : ''}${colors.reset}`,
		);
	if (counts.suggestion)
		parts.push(
			`${colors.suggestion}${counts.suggestion} suggestion${counts.suggestion > 1 ? 's' : ''}${colors.reset}`,
		);
	console.log(parts.length > 0 ? `\n${parts.join(', ')}` : '\nNo issues found.');
}

/**
 * Print violations grouped by file. Errors are always shown in full.
 * Warnings collapse to a per-rule count unless `warnings` is set — they
 * don't affect the exit code, so a wall of them buries actual failures.
 */
export function printViolations(violations: Violation[], options?: { warnings?: boolean }) {
	const showWarnings = options?.warnings ?? false;
	const visible = showWarnings ? violations : violations.filter((v) => v.level === 'error');

	const grouped = new Map<string, Violation[]>();
	for (const v of visible) {
		const key = v.file ?? '(project)';
		if (!grouped.has(key)) grouped.set(key, []);
		grouped.get(key)!.push(v);
	}

	for (const [file, items] of grouped) {
		console.log(`\n${file}`);
		for (const v of items) printViolation(v);
	}

	if (!showWarnings) {
		const hidden = violations.filter((v) => v.level !== 'error');
		if (hidden.length > 0) {
			const byRule = new Map<string, number>();
			for (const v of hidden) {
				const tag = `${v.tool}/${v.code}`;
				byRule.set(tag, (byRule.get(tag) ?? 0) + 1);
			}
			console.log(
				`\n${colors.dim}${hidden.length} warning${hidden.length > 1 ? 's' : ''} hidden (run with --warnings to show):${colors.reset}`,
			);
			for (const [tag, count] of [...byRule].sort((a, b) => b[1] - a[1])) {
				console.log(`${colors.dim}  ${count} × ${tag}${colors.reset}`);
			}
		}
	}

	printSummary(violations);
}

/** Machine-readable report for agents and CI. */
export function printJson(violations: Violation[]) {
	console.log(JSON.stringify({ summary: countByLevel(violations), violations }, null, 2));
}

// -- Main --

async function collectViolations(
	targets: string[],
	options?: { strict?: boolean },
): Promise<{ violations: Violation[]; failed: boolean }> {
	// oxlint honors targets (default: project-wide); tsgo runs in project
	// mode unless the user explicitly narrowed the target set.
	const explicit = targets.length > 0;
	const results = await Promise.allSettled([
		runOxlint(explicit ? targets : ['.']),
		runKnip({ strict: options?.strict }),
		runTypeScript(explicit ? targets : []),
	]);

	const violations: Violation[] = [];
	let failed = false;
	for (const result of results) {
		if (result.status === 'fulfilled') {
			violations.push(...result.value);
		} else {
			failed = true;
			console.error(result.reason);
		}
	}
	return { violations, failed };
}

export async function lint(ctx: CommandContext) {
	const args = parse(ctx.args, {
		boolean: ['fix', 'strict', 'warnings'],
		string: ['format'],
	});
	const targets = args._.map(String);
	const json = args.format === 'json';
	const print = (violations: Violation[]) =>
		json ? printJson(violations) : printViolations(violations, { warnings: args.warnings });

	if (args.fix) {
		await runOxlint(targets.length > 0 ? targets : ['.'], true);
		await runKnipFix(args.strict);

		// Report remaining
		const { violations: remaining, failed } = await collectViolations(targets, {
			strict: args.strict,
		});
		if (remaining.length > 0) {
			print(remaining);
			if (remaining.some((v) => v.level === 'error') || failed) process.exit(1);
			return;
		}
		if (failed) process.exit(1);
		if (!json) console.log('No issues found.');
		return;
	}

	// Default: report only
	const { violations, failed } = await collectViolations(targets, { strict: args.strict });
	print(violations);
	if (violations.some((v) => v.level === 'error') || failed) {
		process.exit(1);
	}
}
