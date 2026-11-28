/*
 * Terragrunt's model of the arguments it hands OpenTofu (internal/iacargs in github.com/gruntwork-io/terragrunt, MIT
 * licence): a command, the known subcommands written before any flag, the flags with the values of those known to take
 * one, and the remaining arguments, which go last. get_terraform_cli_args() answers them in that order.
 */

/** The flags known to take their value as the next argument. */
const VALUE_TAKING_FLAGS = [
	'chdir', 'config', 'from-module', 'fs-mirror', 'lock-timeout', 'net-mirror', 'out', 'parallelism', 'platform',
	'plugin-dir', 'state', 'state-out', 'backup', 'target', 'var', 'var-file'
];

/** OpenTofu's subcommands that stay where they are when written before any flag. */
const KNOWN_SUBCOMMANDS = ['lock', 'mirror', 'schema', 'list', 'mv', 'pull', 'push', 'replace-provider', 'rm', 'show', 'delete', 'new', 'select'];

/**
 * Rewrites a flag written with two dashes to one, as Terragrunt does with the arguments it passes on: `--input=true`
 * becomes `-input=true`, and `--` alone becomes `-`.
 *
 * @param argument the argument.
 * @returns the argument with one dash where it had two.
 */
export function singleDashFlag(argument: string): string {
	return /^--(?:[^-]|$)/.test(argument) ? argument.slice(1) : argument;
}

/**
 * Orders OpenTofu's arguments as Terragrunt's iacargs model does.
 *
 * @param args the command and its arguments, as written.
 * @returns the command, the known subcommands written before any flag, the flags, then the other arguments.
 */
export function orderedCliArgs(args: string[]): string[] {
	let command = '';
	const subcommands: string[] = [];
	const flags: string[] = [];
	const rest: string[] = [];
	let flagSeen = false;
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument.startsWith('-')) {
			flagSeen = true;
			flags.push(argument);
			// A malformed flag, or one with its value after `=`, stands alone, and so does one not known to take a value.
			if (argument.length < 2 || argument.includes('=')) continue;
			const next = args[index + 1];
			if (VALUE_TAKING_FLAGS.includes(argument.replace(/^-+/, '')) && next !== undefined && !next.startsWith('-')) {
				flags.push(next);
				index++;
			}
			continue;
		}
		if (command === '') command = argument;
		else if (!flagSeen && KNOWN_SUBCOMMANDS.includes(argument)) subcommands.push(argument);
		else rest.push(argument);
	}
	return [...(command === '' ? [] : [command]), ...subcommands, ...flags, ...rest];
}
