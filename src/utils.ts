import { platform } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Output, Result } from 'tinyexec';

export function local(file: string) {
	const bin = fileURLToPath(new URL(`../node_modules/.bin/${file}`, import.meta.url));
	// On Windows the extensionless `.bin/<file>` is a POSIX shell script; the
	// executable shim is `.cmd`.
	return platform === 'win32' ? `${bin}.cmd` : bin;
}

/** Error class for `bsh` failures. Carries a stable, greppable code. */
export class ToolsError extends Error {
	code: string;

	constructor(message: string, code: string) {
		super(message);
		this.name = 'ToolsError';
		this.code = code;
	}
}

/**
 * Print a child process's output line by line, then exit if it failed.
 * A child killed by a signal has no exit code, which counts as a failure.
 */
export async function streamOrExit(
	child: Result,
	print: (line: string) => void = console.info,
): Promise<void> {
	for await (const line of child) print(line);
	if (child.exitCode !== 0) process.exit(child.exitCode ?? 1);
}

/** Error for a tool that failed without a usable report. Includes its output. */
export function toolFailure(tool: string, { exitCode, stdout, stderr }: Output): ToolsError {
	const reason = exitCode === undefined ? 'was killed' : `exited with code ${exitCode}`;
	const output = `${stdout}${stderr}`.trim();
	return new ToolsError(`${tool} ${reason}${output ? `\n${output}` : ''}`, `${tool}-exit`);
}

/**
 * Compute a relative path from one directory URL to another, for APIs that
 * require a string path (e.g. `fs.symlink` targets). POSIX-style — forward
 * slashes are accepted by every platform Node supports for this purpose.
 */
export function relativeUrlPath(from: URL, to: URL): string {
	const fromParts = from.pathname.split('/').filter(Boolean);
	const toParts = to.pathname.split('/').filter(Boolean);
	let common = 0;
	while (
		common < fromParts.length &&
		common < toParts.length &&
		fromParts[common] === toParts[common]
	) {
		common++;
	}
	const ups = fromParts.length - common;
	const parts = [...Array<string>(ups).fill('..'), ...toParts.slice(common)];
	return parts.map(decodeURIComponent).join('/');
}

/**
 * Resolve a symlink target (as returned by `fs.readlink`, which may be
 * relative to the link's directory) to an absolute URL.
 */
export function resolveLinkTarget(linkDir: URL, target: string): URL {
	if (target.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(target)) {
		return pathToFileURL(target);
	}
	return new URL(target, linkDir);
}
