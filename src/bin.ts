#!/usr/bin/env node
import { argv } from 'node:process';
import { build } from './commands/build.ts';
import { dev } from './commands/dev.ts';
import { format } from './commands/format.ts';
import { init } from './commands/init.ts';
import { lint } from './commands/lint.ts';
import { publintCommand as publint } from './commands/publint.ts';
import { sync } from './commands/sync.ts';
import { test } from './commands/test.ts';

const commands = { build, dev, format, init, lint, publint, sync, test };

async function main() {
	const [command, ...args] = argv.slice(2);

	if (!command) {
		console.info(`No command provided. Available commands: ${Object.keys(commands).join(', ')}\n`);
		return;
	}

	if (!Object.hasOwn(commands, command)) {
		console.error(
			`Unknown command: ${command}. Available commands: ${Object.keys(commands).join(', ')}`,
		);
		process.exit(1);
	}

	await commands[command as keyof typeof commands]({ args });
}

main();
