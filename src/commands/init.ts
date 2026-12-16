import { readFile, writeFile } from 'node:fs/promises';
import { cwd } from 'node:process';
import { pathToFileURL } from 'node:url';
import { x } from 'tinyexec';
import type { CommandContext } from '../context.ts';
import { streamOrExit } from '../utils.ts';

export async function init(ctx: CommandContext) {
	const [_name = '.'] = ctx.args;
	const cwdUrl = pathToFileURL(`${cwd()}/`);
	// `.` scaffolds into the current directory; otherwise clone into a new `./<name>/`.
	const inPlace = _name === '.';
	const name = inPlace
		? decodeURIComponent(cwdUrl.pathname.split('/').filter(Boolean).pop() ?? '.')
		: _name;
	const target = inPlace ? '.' : name;
	const dest = inPlace ? cwdUrl : new URL(`./${name}/`, cwdUrl);
	const gigetArgs = ['giget@latest', 'gh:bombshell-dev/template', target];
	// `--force` lets the template extract into an existing (non-empty) directory.
	if (inPlace) gigetArgs.push('--force');
	await streamOrExit(x('pnpx', gigetArgs));

	const promises: Promise<void>[] = [];
	for (const file of ['package.json', 'README.md']) {
		promises.push(
			postprocess(new URL(file, dest), (contents) => {
				return contents.replaceAll('$name', name);
			}),
		);
	}
	await Promise.all(promises);
}

async function postprocess(
	file: URL,
	transform: (contents: string) => string | undefined | Promise<string | undefined>,
) {
	const contents = await readFile(file, { encoding: 'utf8' });
	const result = await transform(contents);
	if (!result) return;
	await writeFile(file, result, { encoding: 'utf8' });
}
