import {expect} from 'chai';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {discoverConfigs} from '../src/cli';
import {parseArgs} from '../src/cli';
import {stackGenerate} from '../src/cli';
import {inOrder, mapLimited} from '../src/cli';
import {readRenderSettings} from '../src/cli';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:http';

describe('CLI configuration discovery', function () {
	this.timeout(10000);
	it('discovers units and stacks in stable relative order', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-cli-'));
		await fs.mkdir(path.join(root, 'z', '.hidden'), {recursive: true});
		await fs.mkdir(path.join(root, 'a'), {recursive: true});
		await fs.writeFile(path.join(root, 'z', 'terragrunt.stack.hcl'), 'unit "app" {\n  source = "."\n  path = "app"\n}\n');
		await fs.writeFile(path.join(root, 'a', 'terragrunt.hcl'), 'inputs = {}');
		await fs.writeFile(path.join(root, 'z', '.hidden', 'terragrunt.hcl'), 'inputs = {}');

		const visible = await discoverConfigs(root, true);
		expect(visible.map(config => [config.type, config.path])).to.deep.equal([
			['unit', 'a'],
			['stack', 'z']
		]);

		const all = await discoverConfigs(root, false);
		expect(all.map(config => config.path)).to.deep.equal(['a', 'z', 'z/.hidden']);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('names a dag graph\'s units and dependencies as Terragrunt does through symlinked folders', async () => {
		// Terragrunt names a unit by the path it walked to it and a dependency by
		// its config_path with symlinks resolved, both relative to the working
		// directory as given. It lists the units it discovered, not the files they
		// include, the dependencies outside the working directory, or the folder a
		// dependency was reached through, and a stack's components are not its
		// dependencies.
		const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-dag-')));
		const live = path.join(base, 'real', 'live');
		for (const unit of ['a', 'b', 'd', 'st']) await fs.mkdir(path.join(live, unit), {recursive: true});
		await fs.writeFile(path.join(live, 'st', 'terragrunt.stack.hcl'), 'unit "u" {\n  source = "../../ext/c"\n  path = "u"\n}\n');
		await fs.mkdir(path.join(base, 'real', 'ext', 'c'), {recursive: true});
		await fs.symlink('real', path.join(base, 'link'));
		await fs.symlink('b', path.join(live, 'b-link'));
		await fs.writeFile(path.join(live, 'root.hcl'), 'locals { region = "eu" }\n');
		await fs.writeFile(path.join(live, 'a', 'terragrunt.hcl'), [
			'include "root" {',
			'  path = find_in_parent_folders("root.hcl")',
			'}',
			'dependency "b" {',
			'  config_path = "../b"',
			'}',
			'dependency "c" {',
			'  config_path = "../../ext/c"',
			'}',
			''
		].join('\n'));
		await fs.writeFile(path.join(live, 'b', 'terragrunt.hcl'), 'inputs = {}\n');
		await fs.writeFile(path.join(live, 'd', 'terragrunt.hcl'), 'dependency "b" {\n  config_path = "../b-link"\n}\n');
		await fs.writeFile(path.join(base, 'real', 'ext', 'c', 'terragrunt.hcl'), 'inputs = {}\n');
		const cli = path.resolve('dist/cli.cjs');
		const graph = (workingDir: string): string => {
			const run = spawnSync(process.execPath, [cli, 'dag', 'graph', '--working-dir', workingDir], {encoding: 'utf8'});
			expect(run.status, run.stderr).to.equal(0);
			return run.stdout;
		};
		expect(graph(live)).to.equal([
			'digraph {',
			'\t"a" ;',
			'\t"a" -> "../ext/c";',
			'\t"a" -> "b";',
			'\t"b" ;',
			'\t"d" ;',
			'\t"d" -> "b";',
			'\t"st" ;',
			'}',
			''
		].join('\n'));
		expect(graph(path.join(base, 'link', 'live'))).to.equal([
			'digraph {',
			'\t"a" ;',
			'\t"a" -> "../../real/ext/c";',
			'\t"a" -> "../../real/live/b";',
			'\t"b" ;',
			'\t"d" ;',
			'\t"d" -> "../../real/live/b";',
			'\t"st" ;',
			'}',
			''
		].join('\n'));
		await fs.rm(base, {recursive: true, force: true});
	});

	it('generates a local stack component and evaluated values file', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-stack-'));
		await fs.mkdir(path.join(root, 'modules', 'app'), {recursive: true});
		await fs.writeFile(path.join(root, 'modules', 'app', 'terragrunt.hcl'), 'inputs = { from = "source" }\n');
		await fs.writeFile(path.join(root, 'terragrunt.stack.hcl'), [
			'unit "app" {',
			'  source = "./modules/app"',
			'  path = "generated/app"',
			'  values = { region = "eu", replicas = 2 }',
			'}',
			''
		].join('\n'));
		const result = await stackGenerate(['--working-dir', root]);
		expect(result).to.equal(0);
		expect(await fs.readFile(path.join(root, '.terragrunt-stack', 'generated', 'app', 'terragrunt.hcl'), 'utf8')).to.equal('inputs = { from = "source" }\n');
		expect(await fs.readFile(path.join(root, '.terragrunt-stack', 'generated', 'app', 'terragrunt.values.hcl'), 'utf8')).to.equal('# Auto-generated by the terragrunt.stack.hcl file by Terragrunt. Do not edit manually\nregion   = "eu"\nreplicas = 2\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('runs and cleans the generated stack lifecycle', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-stack-lifecycle-'));
		await fs.mkdir(path.join(root, 'module'), {recursive: true});
		await fs.writeFile(path.join(root, 'module', 'terragrunt.hcl'), 'inputs = {}\n');
		await fs.writeFile(path.join(root, 'terragrunt.stack.hcl'), 'unit "app" {\n  source = "./module"\n  path = "generated/app"\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const run = spawnSync(process.execPath, [cli, 'stack', 'run', '--working-dir', root, '--tf-path', '/bin/echo', 'plan'], {encoding: 'utf8'});
		expect(run.status).to.equal(0, run.stderr);
		expect(run.stdout).to.equal('Generated unit app\nplan\n');
		const generatedStat = await fs.stat(path.join(root, '.terragrunt-stack', 'generated', 'app', 'terragrunt.hcl'));
		expect(generatedStat.isFile()).to.equal(true);
		const clean = spawnSync(process.execPath, [cli, 'stack', 'clean', '--working-dir', root], {encoding: 'utf8'});
		expect(clean.status).to.equal(0, clean.stderr);
		let exists = true;
		try { await fs.access(path.join(root, '.terragrunt-stack')); } catch { exists = false; }
		expect(exists).to.equal(false);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('generates a stack from a Git source repository', async function () {
		this.timeout(10000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-stack-git-'));
		const repository = path.join(root, 'repository');
		await fs.mkdir(path.join(repository, 'module'), {recursive: true});
		await fs.writeFile(path.join(repository, 'module', 'terragrunt.hcl'), 'inputs = {}\n');
		for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'tghclp-test'], ['add', '.'], ['commit', '-qm', 'fixture']]) {
			const result = spawnSync('git', args, {cwd: repository, encoding: 'utf8', shell: false});
			expect(result.status).to.equal(0, result.stderr);
		}
		await fs.writeFile(path.join(root, 'terragrunt.stack.hcl'), `unit "app" {\n  source = "git::file://${repository}//module"\n  path = "generated/app"\n}\n`);
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'stack', 'generate', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(await fs.readFile(path.join(root, '.terragrunt-stack', 'generated', 'app', 'terragrunt.hcl'), 'utf8')).to.equal('inputs = {}\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('renders a sensitive local as its value, as Terragrunt v1.2.2 does', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-sensitive-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'locals {\n  secret = sensitive("s3cr3t")\n  revealed = nonsensitive(local.secret)\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(result.stdout).to.contain('"locals":{"revealed":"s3cr3t","secret":"s3cr3t"}');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('escapes JSON strings as Go does when rendering JSON', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-escape-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'inputs = {\n  "<k>" = "<a> & b\\u2028c\\u2029"\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		// What Terragrunt v1.2.2 prints for the same inputs.
		expect(result.stdout).to.contain('"inputs":{"\\u003ck\\u003e":"\\u003ca\\u003e \\u0026 b\\u2028c\\u2029"}');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('renders a JSON configuration as the configuration Terragrunt decodes from it, and finds it by default', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-json-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl.json'), JSON.stringify({inputs: {region: 'eu-west-1'}, terraform: {source: './module'}}));
		const cli = path.resolve('dist/cli.cjs');
		// What Terragrunt v1.2.2 prints for the same file, by name and found on its own.
		const expected = '{"dependencies":null,"dependency":{},"download_dir":"","feature":{},"generate":{},"iam_assume_role_duration":null,'
			+ '"iam_assume_role_session_name":"","iam_role":"","iam_web_identity_token":"","inputs":{"region":"eu-west-1"},"locals":null,'
			+ '"terraform":{"after_hook":{},"before_hook":{},"copy_terraform_lock_file":null,"error_hook":{},"exclude_from_copy":null,'
			+ '"extra_arguments":{},"include_in_copy":null,"source":"./module"},"terraform_binary":"","terraform_version_constraint":"",'
			+ '"terragrunt_version_constraint":""}\n';
		for (const args of [['--config', 'terragrunt.hcl.json'], []]) {
			const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', root, ...args], {encoding: 'utf8'});
			expect(result.status).to.equal(0, result.stderr);
			expect(result.stdout).to.equal(expected);
		}
		// And as HCL, which is what render prints when no format is asked for.
		const hcl = spawnSync(process.execPath, [cli, 'render', '--working-dir', root], {encoding: 'utf8'});
		expect(hcl.status).to.equal(0, hcl.stderr);
		expect(hcl.stdout).to.equal('terraform {\n  source = "./module"\n}\ninputs = {\n  region = "eu-west-1"\n}\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('renders HCL when no format is asked for, written as Terragrunt v1.2.2 writes it', async function () {
		// Six renders, each a process of its own.
		this.timeout(30000);
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-hcl-')));
		for (const dir of ['unit', 'a', 'b']) await fs.mkdir(path.join(root, dir));
		await fs.writeFile(path.join(root, 'unit', 'terragrunt.hcl'), [
			'locals {',
			'  shape = { "two words" = 2, one = 1.5, list = [true, null, "x"] }',
			'}',
			'terraform {',
			'  source = "./module"',
			'  extra_arguments "vars" {',
			'    commands  = ["plan"]',
			'    arguments = ["-var", "a=b"]',
			'  }',
			'  before_hook "hello" {',
			'    commands = ["plan"]',
			'    execute  = ["echo", "hi"]',
			'  }',
			'}',
			'remote_state {',
			'  backend      = "local"',
			'  disable_init = true',
			'  config = {',
			'    path  = "state/terraform.tfstate"',
			'    count = 3',
			'  }',
			'}',
			'dependencies {',
			'  paths = ["../a", "../b"]',
			'}',
			'generate "provider" {',
			'  path      = "provider.tf"',
			'  if_exists = "overwrite"',
			'  contents  = "provider \\"aws\\" {\\n  region = \\"$${var.region}\\"\\n}\\n"',
			'}',
			'feature "flag" {',
			'  default = 42',
			'}',
			'exclude {',
			'  if      = false',
			'  actions = ["plan"]',
			'}',
			'errors {',
			'  retry "transient" {',
			'    retryable_errors   = [".*timeout.*"]',
			'    max_attempts       = 3',
			'    sleep_interval_sec = 5',
			'  }',
			'  ignore "known" {',
			'    ignorable_errors = [".*warning.*"]',
			'    message          = "ignored"',
			'    signals = {',
			'      safe = true',
			'    }',
			'  }',
			'}',
			'terraform_binary = "tofu"',
			'prevent_destroy  = true',
			'iam_assume_role_duration = 3600',
			'inputs = {',
			'  text      = "tab\\tquote\\" back\\\\ dollar $${x} percent %%{y} nul\\u0000 nbsp\\u00a0 e\\u00e9 astral \\U0001F600 zw\\u200b"',
			'  third     = 1 / 3',
			'  tenth     = 0.1',
			'  big       = 123456789012345678901234567890',
			'  tiny      = 1e-20',
			'  negative  = -2.5',
			'  empty     = ""',
			'  emptylist = []',
			'  emptymap  = {}',
			'  "a-b"     = "dash"',
			'  "1abc"    = "digit"',
			'  nested    = { inner = { deeper = [1, { k = "v" }] } }',
			'}',
			''
		].join('\n'));
		// What Terragrunt v1.2.2 prints for the same unit: each block in a fixed order, values written as hclwrite
		// writes constants (keys in byte order, quoted when not identifiers, numbers in full, strings escaped).
		const expected = [
			'locals {',
			'  shape = {',
			'    list        = [true, null, "x"]',
			'    one         = 1.5',
			'    "two words" = 2',
			'  }',
			'}',
			'terraform {',
			'  source = "./module"',
			'  extra_arguments "vars" {',
			'    commands  = ["plan"]',
			'    arguments = ["-var", "a=b"]',
			'  }',
			'  before_hook "hello" {',
			'    commands = ["plan"]',
			'    execute  = ["echo", "hi"]',
			'  }',
			'}',
			'remote_state {',
			'  backend      = "local"',
			'  disable_init = true',
			'  config = {',
			'    count = 3',
			'    path  = "state/terraform.tfstate"',
			'  }',
			'}',
			'dependencies {',
			'  paths = ["../a", "../b"]',
			'}',
			'generate "provider" {',
			'  path        = "provider.tf"',
			'  if_exists   = "overwrite"',
			'  if_disabled = "skip"',
			'  contents    = "provider \\"aws\\" {\\n  region = \\"$${var.region}\\"\\n}\\n"',
			'}',
			'feature "flag" {',
			'  default = 42',
			'}',
			'exclude {',
			'  actions = ["plan"]',
			'  if      = false',
			'}',
			'errors {',
			'  retry "transient" {',
			'    max_attempts       = 3',
			'    sleep_interval_sec = 5',
			'    retryable_errors   = [".*timeout.*"]',
			'  }',
			'  ignore "known" {',
			'    ignorable_errors = [".*warning.*"]',
			'    message          = "ignored"',
			'    signals = {',
			'      safe = true',
			'    }',
			'  }',
			'}',
			'terraform_binary         = "tofu"',
			'prevent_destroy          = true',
			'iam_assume_role_duration = 3600',
			'inputs = {',
			'  "1abc"    = "digit"',
			'  a-b       = "dash"',
			'  big       = 123456789012345678901234567890',
			'  empty     = ""',
			'  emptylist = []',
			'  emptymap  = {}',
			'  negative  = -2.5',
			'  nested = {',
			'    inner = {',
			'      deeper = [1, {',
			'        k = "v"',
			'      }]',
			'    }',
			'  }',
			'  tenth = 0.1',
			'  text  = "tab\\tquote\\" back\\\\ dollar $${x} percent %%{y} nul\\u0000 nbsp\\u00a0 eé astral 😀 zw\\u200b"',
			`  third = 0.${'3'.repeat(154)}5`,
			'  tiny  = 0.00000000000000000001',
			'}',
			''
		].join('\n');
		const cli = path.resolve('dist/cli.cjs');
		const unit = path.join(root, 'unit');
		for (const args of [[], ['--format', 'hcl'], ['--format=hcl']]) {
			const result = spawnSync(process.execPath, [cli, 'render', '--working-dir', unit, ...args], {encoding: 'utf8'});
			expect(result.status, result.stderr).to.equal(0);
			expect(result.stdout, args.join(' ')).to.equal(expected);
		}
		// --json wins over --format hcl, given before it or after it.
		for (const args of [['--json', '--format=hcl'], ['--format=hcl', '--json']]) {
			const result = spawnSync(process.execPath, [cli, 'render', '--working-dir', unit, ...args], {encoding: 'utf8'});
			expect(result.status, result.stderr).to.equal(0);
			expect(JSON.parse(result.stdout).terraform_binary, args.join(' ')).to.equal('tofu');
		}
		const yaml = spawnSync(process.execPath, [cli, 'render', '--working-dir', unit, '--format', 'yaml'], {encoding: 'utf8'});
		expect(yaml.status).to.equal(1);
		expect(yaml.stderr).to.equal('invalid format: yaml\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('takes the global flags after render, and hands get_terraform_cli_args() what Terragrunt v1.2.2 does', async function () {
		// Five renders, each a process of its own.
		this.timeout(30000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-flags-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'inputs = {\n  a = get_terraform_cli_args()\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT)_/.test(name)));
		const render = (args: string[], extra: Record<string, string> = {}) =>
			spawnSync(process.execPath, [cli, 'render', '--working-dir', root, ...args], {encoding: 'utf8', env: {...env, ...extra}});
		// What Terragrunt v1.2.2 prints for each: -no-color reaches OpenTofu's arguments from the flag or TG_NO_COLOR.
		const plain = 'inputs = {\n  a = ["render"]\n}\n';
		const noColor = 'inputs = {\n  a = ["render", "-no-color"]\n}\n';
		const cases: [string[], Record<string, string>, string][] = [
			[[], {}, plain],
			[['--no-color', '--non-interactive', '--no-tips'], {}, noColor],
			[['--no-color', '--no-color'], {}, noColor],
			[[], {TG_NO_COLOR: 'true'}, noColor],
			[['--no-color=false'], {TG_NO_COLOR: 'true'}, plain]
		];
		for (const [args, extra, expected] of cases) {
			const result = render(args, extra);
			expect(result.status, `${args.join(' ')} ${JSON.stringify(extra)}: ${result.stderr}`).to.equal(0);
			expect(result.stdout, `${args.join(' ')} ${JSON.stringify(extra)}`).to.equal(expected);
		}
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reads render\'s flags and the global ones, and their environment variables, as Terragrunt v1.2.2 does', () => {
		const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT|TF)_/.test(name)));
		const read = (argv: string[], env: Record<string, string> = {}) => readRenderSettings(argv, {...clean, ...env});
		// Called directly: this is argument parsing, and a process per case would take seconds for nothing.
		for (const argv of [
			['--no-color', '--non-interactive', '--no-tips'], ['-no-color'], ['--no-color', '--no-color=false'],
			['--log-level', 'debug'], ['--log-level', 'DEBUG'], ['--log-format', 'key-value'], ['--log-custom-format', '%msg'],
			['--log-disable'], ['--log-show-abs-paths'], ['--experiment', 'symlinks'], ['--experiment', 'symlinks', '--experiment', 'symlinks'],
			['--experiment-mode'], ['--strict-mode'], ['--strict-control', 'deprecated-env-vars'], ['--no-tip', 'debugging-docs'],
			['--profile-dir', 'prof'], ['--working-dir', '.'], ['--json', '--format=hcl'], ['--help'], ['-h'], ['-v']
		]) {
			expect(() => read(argv), argv.join(' ')).to.not.throw();
		}
		// Each refused with what Terragrunt v1.2.2 says.
		for (const [argv, message] of [
			[['--log-level', 'nope'], 'invalid value "nope" for flag -log-level: invalid level "nope", supported levels: stderr, stdout, error, warn, info, debug, trace'],
			[['--log-level', 'info', '--log-level', 'nope'], 'invalid value "nope" for flag -log-level: invalid level "nope"'],
			[['--log-level', 'info', '--log-level', 'info'], 'invalid value "info" for flag -log-level: setting the flag multiple times'],
			[['--log-format', 'nope'], 'invalid value "nope" for flag -log-format: available values: '],
			[['--experiment', 'nope'], 'invalid value "nope" for flag -experiment: allowed experiment(s): base64gzip-compat, browse-tui, deep-merge,'],
			[['--strict-control', 'nope'], 'invalid value "nope" for flag -strict-control: allowed control(s): bare-include, cas-source-inside-stack,'],
			[['--no-tip', 'foo'], 'invalid value "foo" for flag -no-tip: invalid tip suppression requested for `--no-tip`: \'foo\'; valid tip(s) for suppression: debugging-docs,'],
			[['--non-interactive', '--non-interactive'], 'invalid boolean flag non-interactive: setting the flag multiple times'],
			[['--no-tips', '--no-tips=false'], 'invalid boolean value "false" for -no-tips: setting the flag multiple times'],
			[['--help', '-h'], 'invalid boolean flag h: setting the flag multiple times'],
			[['--json', '--json'], 'invalid boolean flag json: setting the flag multiple times'],
			[['--no-color=maybe'], 'invalid boolean value "maybe" for -no-color: must be one of: "0", "1", "f", "t", "false", "true"'],
			[['--profile-cpu'], 'flag needs an argument: -profile-cpu'],
			[['--bogus'], 'flag provided but not defined: -bogus'],
			[['--terragrunt-no-color'], 'flag provided but not defined: -terragrunt-no-color'],
			[['---no-color'], 'bad flag syntax: ---no-color']
		] as [string[], string][]) {
			expect(() => read(argv), argv.join(' ')).to.throw(message);
		}

		// The environment sets a flag the command line does not, and its value is checked even when the command line
		// sets the flag.
		expect(read([], {TG_NO_COLOR: 'true'}).switchOf('no-color')).to.equal(true);
		expect(read(['--no-color=false'], {TG_NO_COLOR: 'true'}).switchOf('no-color')).to.equal(false);
		expect(read([], {TG_NO_COLOR: ''}).switchOf('no-color')).to.equal(false);
		expect(() => read(['--log-level', 'info'], {TG_LOG_LEVEL: 'nope'})).to.throw('invalid value "nope" for env var TG_LOG_LEVEL: invalid level "nope"');
		expect(() => read([], {TG_NO_COLOR: 'maybe'})).to.throw('invalid value "maybe" for env var TG_NO_COLOR: must be one of:');
		expect(() => read([], {TG_EXPERIMENT: 'symlinks,nope'})).to.throw('invalid value "nope" for env var TG_EXPERIMENT: allowed experiment(s):');
		expect(() => read([], {TF_INPUT: 'maybe'})).to.throw('invalid value "maybe" for env var TF_INPUT');
		expect(read([], {TF_INPUT: 'false'}).switchOf('non-interactive')).to.equal(true);
		// An experiment is enabled by the environment and the command line both.
		expect(read(['--experiment', 'symlinks'], {TG_EXPERIMENT: 'deep-merge'}).valuesOf('experiment')).to.deep.equal(['deep-merge', 'symlinks']);
		// TG_JSON asks for JSON whatever its value, as --json does.
		expect(read([], {TG_JSON: 'false'}).given('json')).to.equal(true);
		expect(read([], {TG_FORMAT: 'json'}).valuesOf('format')).to.deep.equal(['json']);
		expect(read(['--format', 'hcl'], {TG_FORMAT: 'json'}).valuesOf('format')).to.deep.equal(['hcl']);

		// A deprecated name is read with a warning, and refused under strict mode or a strict control against it.
		const warnings: string[] = [];
		const error = console.error;
		console.error = (message: string) => { warnings.push(message); };
		try {
			expect(read([], {TERRAGRUNT_NO_COLOR: 'true'}).switchOf('no-color')).to.equal(true);
			expect(read([], {TG_RENDER_FORMAT: 'json'}).valuesOf('format')).to.deep.equal(['json']);
			// Neither when the current name or the command line sets the flag.
			read([], {TERRAGRUNT_NO_COLOR: 'true', TG_NO_COLOR: 'false'});
			read(['--no-color'], {TERRAGRUNT_NO_COLOR: 'true'});
			read(['--experiment', 'block-iteration']);
		} finally {
			console.error = error;
		}
		expect(warnings).to.deep.equal([
			'The `TERRAGRUNT_NO_COLOR` environment variable is deprecated and will be removed in a future version of Terragrunt. Use `TG_NO_COLOR=true` instead.',
			'The `TG_RENDER_FORMAT` environment variable is deprecated and will be removed in a future version of Terragrunt. Use `TG_FORMAT=json` instead.',
			'The following experiment(s) are already completed: block-iteration. Please remove any completed experiments, as setting them no longer does anything. For a list of all ongoing experiments, and the outcomes of previous experiments, see https://docs.terragrunt.com/reference/experiments'
		]);
		const refused = 'The `TERRAGRUNT_NO_COLOR` environment variable is no longer supported. Use `TG_NO_COLOR=true` instead.';
		expect(() => read(['--strict-mode'], {TERRAGRUNT_NO_COLOR: 'true'})).to.throw(refused);
		expect(() => read(['--strict-control', 'terragrunt-prefix-env-vars'], {TERRAGRUNT_NO_COLOR: 'true'})).to.throw(refused);
		expect(() => read([], {TG_STRICT_CONTROL: 'deprecated-env-vars', TERRAGRUNT_NO_COLOR: 'true'})).to.throw(refused);
		expect(() => read(['--strict-control', 'legacy-logs'], {TERRAGRUNT_JSON_LOG: 'json'})).to.throw('The `TERRAGRUNT_JSON_LOG` environment variable is no longer supported. Use `TG_LOG_FORMAT=json` instead.');
	});

	it('refuses what render does not carry out rather than ignoring it', async function () {
		// Four renders, each a process of its own.
		this.timeout(30000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-refused-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'inputs = {}\n');
		const cli = path.resolve('dist/cli.cjs');
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT)_/.test(name)));
		// --filter and TG_FILTER turn render into render --all in Terragrunt v1.2.2, which tghclp does not carry out.
		for (const [args, extra, message] of [
			[['--write'], {}, 'tghclp render does not support --write'],
			[['--json-out', 'out.json'], {}, 'tghclp render does not support --out'],
			[['--all'], {}, 'tghclp render does not support --all'],
			[['--filter', './app'], {}, 'tghclp render does not support --filter'],
			[[], {TG_FILTER: './app'}, 'tghclp render does not support --filter']
		] as [string[], Record<string, string>, string][]) {
			const result = spawnSync(process.execPath, [cli, 'render', '--working-dir', root, ...args], {encoding: 'utf8', env: {...env, ...extra}});
			expect(result.status, args.join(' ')).to.equal(1);
			expect(result.stderr, args.join(' ')).to.equal(`${message}\n`);
		}
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reads run\'s flags and their environment variables in render, as Terragrunt v1.2.2 does', () => {
		const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT|TF)_/.test(name)));
		const read = (argv: string[], env: Record<string, string> = {}) => readRenderSettings(argv, {...clean, ...env});
		// Every flag Terragrunt v1.2.2's render takes from run, each taken without a word.
		for (const argv of [
			['--out-dir', 'x', '--json-out-dir', 'y', '--graph-root', 'z', '--no-stack-generate', '--no-auto-init', '--no-auto-retry',
				'--no-auto-approve', '--no-auto-provider-cache-dir', '--no-hooks', '--no-dependency-outputs', '--download-dir', 'dd',
				'--source-update', '--inputs-debug', '--use-partial-parse-config-cache', '--version-manager-file-name', 'a',
				'--version-manager-file-name', 'b', '--no-dependency-fetch-output-from-state', '--tf-forward-stdout', '--destroy-dependencies-check'],
			['--provider-cache-dir', 'p', '--provider-cache-token', 't', '--provider-cache-hostname', 'h', '--provider-cache-registry-names', 'r',
				'--no-discovery-auth-provider-cmd', '--summary-disable', '--summary-per-unit', '--report-file', 'r.json', '--report-format', 'json',
				'--report-schema-file', 's.json', '--provider-cache', '--provider-cache-port', '0x1F90'],
			['--backend-bootstrap', '--backend-require-bootstrap', '--disable-bucket-update', '--fail-fast', '--iam-assume-role', 'arn:x',
				'--iam-assume-role-duration', '100', '--iam-assume-role-session-name', 'n', '--iam-assume-role-web-identity-token', 't',
				'--queue-ignore-errors', '--queue-ignore-dag-order', '--parallelism', '3', '--no-cas', '--cas-clone-depth=-1',
				'--filter-allow-destroy', '--discovery-boundary', 'b', '--filters-file', 'nofile', '--no-filters-file', '--filter-affected'],
			['--engine-cache-path', 'e', '--engine-skip-check', '--engine-log-level', 'debug', '--no-engine', '--queue-excludes-file', 'nofile',
				'--queue-include-units-reading', 'f', '--queue-include-external', '--queue-exclude-dir', 'd', '--queue-include-dir', 'd',
				'--experimental-engine', '--auth-provider-cmd', 'get-credentials --profile x'],
			['--feature', 'a=1', '--feature', 'b=2', '--feature', '=x', '--feature', 'c=', '--source', '/s', '--tf-path', 'tofu', '--config', 'terragrunt.hcl'],
			['--source-map', 'git::https://x.com/a?ref=v1=../local', '--source-map', 'a=b', '--source-map', 'a=c'],
			['--cas-offline', '--cas-probe-ttl', '1h30m', '--experiment', 'offline-cas'], ['--cas-refresh', '--experiment', 'offline-cas'],
			['--dependency-fetch-output-from-state=false', '--strict-mode'], ['a', '--source', 'x', '--no-hooks']
		]) {
			expect(() => read(argv), argv.join(' ')).to.not.throw();
		}
		// Each refused with what Terragrunt v1.2.2 says.
		for (const [argv, message] of [
			[['--cas-offline'], '--cas-offline requires the \'offline-cas\' experiment to be enabled (e.g., --experiment=offline-cas)'],
			[['--cas-refresh'], '--cas-refresh requires the \'offline-cas\' experiment to be enabled (e.g., --experiment=offline-cas)'],
			[['--cas-probe-ttl', '10m'], '--cas-probe-ttl requires the \'offline-cas\' experiment to be enabled (e.g., --experiment=offline-cas)'],
			[['--cas-offline', '--cas-refresh', '--experiment', 'offline-cas'], 'Using the `--cas-offline` and `--cas-refresh` flags simultaneously is not supported: offline mode answers from the persisted probe cache that refresh ignores.'],
			[['--provider-cache-port', 'nope'], 'invalid value "nope" for flag -provider-cache-port: must be 32-bit integer'],
			[['--parallelism', '0'], 'invalid value "0" for flag -parallelism: must be positive'],
			[['--parallelism', 'x'], 'invalid value "x" for flag -parallelism: must be 32-bit integer'],
			[['--cas-clone-depth', 'x'], 'invalid value "x" for flag -cas-clone-depth: must be 32-bit integer'],
			[['--cas-probe-ttl', 'x'], 'invalid value "x" for flag -cas-probe-ttl: time: invalid duration "x"'],
			[['--cas-probe-ttl', '1d', '--experiment', 'offline-cas'], 'invalid value "1d" for flag -cas-probe-ttl: time: unknown unit "d" in duration "1d"'],
			[['--cas-probe-ttl', '1', '--experiment', 'offline-cas'], 'invalid value "1" for flag -cas-probe-ttl: time: missing unit in duration "1"'],
			[['--cas-probe-ttl', '-1s', '--experiment', 'offline-cas'], 'invalid value "-1s" for flag -cas-probe-ttl: must not be negative'],
			[['--iam-assume-role-duration', 'x'], 'invalid value "x" for flag -iam-assume-role-duration: must be 64-bit integer'],
			[['--report-format', 'xml'], 'invalid value "xml" for flag -report-format: unsupported report format: xml'],
			[['--feature', 'novalue'], 'invalid value "novalue" for flag -feature: invalid key-value pair, expected format KEY=VALUE, got novalue.'],
			[['--feature', 'a=b=c'], 'invalid value "a=b=c" for flag -feature: invalid key-value pair, expected format KEY=VALUE, got a=b=c.'],
			[['--feature='], 'invalid value "" for flag -feature: invalid key-value pair, expected format KEY=VALUE, got .'],
			[['--source-map', 'novalue'], 'invalid value "novalue" for flag -source-map: invalid key-value pair, expected format KEY=VALUE, got novalue.'],
			[['--tf-path'], 'flag needs an argument: -tf-path'],
			[['--tf-path', 'a', '--tf-path', 'b'], 'invalid value "b" for flag -tf-path: setting the flag multiple times'],
			[['--no-hooks='], 'invalid boolean value "" for -no-hooks: must be one of: "0", "1", "f", "t", "false", "true"'],
			[['--terragrunt-source', '/s'], 'flag provided but not defined: -terragrunt-source'],
			[['--input=false'], 'flag provided but not defined: -input'],
			[['--queue-exclude-dir', '[[['], 'unexpected end of input'],
			[['--queue-include-dir', 'a{'], 'unsupported empty or unclosed {} group in glob pattern'],
			[['--queue-include-units-reading', '[[['], 'unexpected end of input'],
			// Terragrunt drops an empty argument, so the flag before it has no value.
			[['--log-level', ''], 'flag needs an argument: -log-level'],
			[['--source', ''], 'flag needs an argument: -source'],
			[['--version-manager-file-name', ''], 'flag needs an argument: -version-manager-file-name']
		] as [string[], string][]) {
			expect(() => read(argv), argv.join(' ')).to.throw(message);
		}
		for (const [env, message] of [
			[{TG_PARALLELISM: '0'}, 'invalid value "0" for env var TG_PARALLELISM: must be positive'],
			[{TG_PROVIDER_CACHE_PORT: 'x'}, 'invalid value "x" for env var TG_PROVIDER_CACHE_PORT: must be 32-bit integer'],
			[{TG_NO_AUTO_RETRY: 'maybe'}, 'invalid value "maybe" for env var TG_NO_AUTO_RETRY: must be one of: "0", "1", "f", "t", "false", "true"'],
			[{TERRAGRUNT_AUTO_INIT: 'maybe'}, 'invalid value "maybe" for env var TERRAGRUNT_AUTO_INIT: must be one of: "0", "1", "f", "t", "false", "true"'],
			[{TG_IAM_ASSUME_ROLE_DURATION: 'x'}, 'invalid value "x" for env var TG_IAM_ASSUME_ROLE_DURATION: must be 64-bit integer'],
			[{TG_REPORT_FORMAT: 'xml'}, 'invalid value "xml" for env var TG_REPORT_FORMAT: unsupported report format: xml'],
			[{TG_FEATURE: 'a'}, 'invalid value "a" for env var TG_FEATURE: invalid key-value pair, expected format KEY=VALUE, got a.'],
			[{TG_FEATURE: 'a=b=c'}, 'invalid value "a=b=c" for env var TG_FEATURE: invalid key-value pair, expected format KEY=VALUE, got a=b=c.']
		] as [Record<string, string>, string][]) {
			expect(() => read([], env), JSON.stringify(env)).to.throw(message);
		}

		// What render carries out of them: an empty argument dropped and the rest trimmed, the command line over the
		// environment, a map's entries trimmed, and the arguments that are not flags.
		expect(read(['--source', '', 'plan']).valuesOf('source')).to.deep.equal(['plan']);
		expect(read([' a ', '', 'b']).positional).to.deep.equal(['a', 'b']);
		expect(read([], {TG_SOURCE: '/s'}).valuesOf('source')).to.deep.equal(['/s']);
		expect(read([], {TG_SOURCE: ''}).given('source')).to.equal(false);
		expect(read(['--feature', ' a = 1 ', '--feature', 'b=2'], {TG_FEATURE: 'c=3'}).entriesOf('feature')).to.deep.equal(new Map([['a', '1'], ['b', '2']]));
		expect(read([], {TG_FEATURE: 'a=1,b=2'}).entriesOf('feature')).to.deep.equal(new Map([['a', '1'], ['b', '2']]));
		expect(read(['--source-map', 'git::https://x.com/a?ref=v1=../local']).entriesOf('source-map')).to.deep.equal(new Map([['git::https://x.com/a?ref=v1', '../local']]));
		expect(read(['--auth-provider-cmd', 'get-credentials --profile x']).valuesOf('auth-provider-cmd')).to.deep.equal(['get-credentials --profile x']);

		// A deprecated variable is read with a warning that gives its value as the flag holds it, and the deprecated
		// flags are taken with a warning; neither when the command line sets the flag or the current name is set.
		const warnings: string[] = [];
		const error = console.error;
		console.error = (message: string) => { warnings.push(message); };
		try {
			expect(read([], {TERRAGRUNT_FEATURE: 'b=2,a=1'}).entriesOf('feature')).to.deep.equal(new Map([['b', '2'], ['a', '1']]));
			read([], {TERRAGRUNT_SOURCE_UPDATE: '1'});
			read([], {TERRAGRUNT_PARALLELISM: '07'});
			read([], {TERRAGRUNT_PROVIDER_CACHE_REGISTRY_NAMES: 'r1,r2'});
			read([], {TERRAGRUNT_MODULES_THAT_INCLUDE: 'f'});
			read([], {TERRAGRUNT_INCLUDE_MODULE_PREFIX: 'true'});
			read([], {TERRAGRUNT_EXPERIMENT: 'symlinks'});
			read([], {TERRAGRUNT_NO_COLOR: '1'});
			expect(read([], {TERRAGRUNT_TFPATH: '/x/tofu'}).valuesOf('tf-path')).to.deep.equal(['/x/tofu']);
			expect(read([], {TERRAGRUNT_DOWNLOAD: 'dd'}).valuesOf('download-dir')).to.deep.equal(['dd']);
			for (const flag of ['dependency-fetch-output-from-state', 'disable-command-validation', 'no-destroy-dependencies-check',
				'queue-exclude-external', 'queue-strict-include']) read([`--${flag}`]);
			read(['--units-that-include', 'f', '--units-that-include', 'g']);
			read(['--strict-control', 'deprecated-flags', '--dependency-fetch-output-from-state']);
			// Neither of these is warned about.
			read(['--source', '/t'], {TERRAGRUNT_SOURCE: '/s'});
			read([], {TERRAGRUNT_TFPATH: 'x', TG_TF_PATH: 'y'});
			read(['--strict-mode'], {TERRAGRUNT_AUTO_RETRY: 'true', TERRAGRUNT_AUTO_INIT: 'false', TERRAGRUNT_AUTO_APPROVE: 'false'});
		} finally {
			console.error = error;
		}
		const dependencyFetch = 'The `--dependency-fetch-output-from-state` flag is deprecated. Dependency outputs are read from state by default as of v1.2.0. Remove the flag, or use --no-dependency-fetch-output-from-state to opt out.';
		const unitsThatInclude = 'The `--units-that-include` flag is deprecated and will be removed in a future version of Terragrunt. Use `--filter=\'reading=<path>\'` to include units that include or read the specified configuration.';
		const deprecatedVariable = (name: string, replacement: string) => `The \`${name}\` environment variable is deprecated and will be removed in a future version of Terragrunt. Use \`${replacement}\` instead.`;
		expect(warnings).to.deep.equal([
			deprecatedVariable('TERRAGRUNT_FEATURE', 'TG_FEATURE=a=1,b=2'),
			deprecatedVariable('TERRAGRUNT_SOURCE_UPDATE', 'TG_SOURCE_UPDATE=true'),
			deprecatedVariable('TERRAGRUNT_PARALLELISM', 'TG_PARALLELISM=7'),
			deprecatedVariable('TERRAGRUNT_PROVIDER_CACHE_REGISTRY_NAMES', 'TG_PROVIDER_CACHE_REGISTRY_NAMES=r1,r2,r1,r2'),
			deprecatedVariable('TERRAGRUNT_MODULES_THAT_INCLUDE', 'TG_UNITS_THAT_INCLUDE=f,f'),
			unitsThatInclude,
			deprecatedVariable('TERRAGRUNT_INCLUDE_MODULE_PREFIX', 'TG_TF_FORWARD_STDOUT=true'),
			deprecatedVariable('TERRAGRUNT_EXPERIMENT', 'TG_EXPERIMENT=symlinks,symlinks'),
			deprecatedVariable('TERRAGRUNT_NO_COLOR', 'TG_NO_COLOR=true'),
			deprecatedVariable('TERRAGRUNT_TFPATH', 'TG_TF_PATH=/x/tofu'),
			deprecatedVariable('TERRAGRUNT_DOWNLOAD', 'TG_DOWNLOAD_DIR=dd'),
			dependencyFetch,
			'The `--disable-command-validation` flag is deprecated and will be removed in a future version of Terragrunt. Command validation has been removed entirely, and you can pass any command to `terragrunt run`.',
			'The `--no-destroy-dependencies-check` flag is deprecated and will be removed in a future version of Terragrunt. This flag is now ignored. Use `--destroy-dependencies-check` to enable dependency checks during destroy operations.',
			'The `--queue-exclude-external` flag is deprecated and will be removed in a future version of Terragrunt. External dependencies are now excluded by default.',
			'The `--queue-strict-include` flag is deprecated and will be removed in a future version of Terragrunt. The behavior of Terragrunt when using `--queue-strict-include` is now the default behavior.',
			unitsThatInclude,
			dependencyFetch
		]);
		// Refused under strict mode or the flag's own strict control, and a deprecated variable before the flag it sets.
		expect(() => read(['--strict-mode', '--dependency-fetch-output-from-state'])).to.throw('The `--dependency-fetch-output-from-state` flag is no longer supported. Dependency outputs are read from state by default as of v1.2.0. Remove the flag, or use --no-dependency-fetch-output-from-state to opt out.');
		expect(() => read(['--units-that-include', 'f', '--strict-control', 'units-that-include'])).to.throw('The `--units-that-include` flag is no longer supported. Use `--filter=\'reading=<path>\'` to include units that include or read the specified configuration.');
		expect(() => read(['--strict-mode', '--queue-exclude-external'])).to.throw('The `--queue-exclude-external` flag is no longer supported. External dependencies are now excluded by default. Use --queue-include-external to include them.');
		expect(() => read(['--strict-mode'], {TERRAGRUNT_FEATURE: 'a=1'})).to.throw('The `TERRAGRUNT_FEATURE` environment variable is no longer supported. Use `TG_FEATURE=a=1` instead.');
		expect(() => read(['--strict-control', 'legacy-logs'], {TERRAGRUNT_INCLUDE_MODULE_PREFIX: 'true'})).to.throw('The `TERRAGRUNT_INCLUDE_MODULE_PREFIX` environment variable is no longer supported. Use `TG_TF_FORWARD_STDOUT=true` instead.');
		expect(() => read(['--strict-mode'], {TERRAGRUNT_FETCH_DEPENDENCY_OUTPUT_FROM_STATE: 'true'})).to.throw('The `TERRAGRUNT_FETCH_DEPENDENCY_OUTPUT_FROM_STATE` environment variable is no longer supported. Use `TG_DEPENDENCY_FETCH_OUTPUT_FROM_STATE=true` instead.');
		expect(() => read(['--strict-control', 'deprecated-env-vars'], {TERRAGRUNT_IGNORE_EXTERNAL_DEPENDENCIES: 'true'})).to.throw('The `TERRAGRUNT_IGNORE_EXTERNAL_DEPENDENCIES` environment variable is no longer supported. Use `TG_QUEUE_EXCLUDE_EXTERNAL=true` instead.');
	});

	it('hands get_terraform_cli_args() render\'s arguments as Terragrunt v1.2.2\'s iacargs model orders them, and get_terragrunt_source_cli_flag() the source', async function () {
		// A render per case, each a process of its own.
		this.timeout(60000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-iacargs-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'inputs = {\n  args = get_terraform_cli_args()\n  src  = get_terragrunt_source_cli_flag()\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT)_/.test(name)));
		const printed = (args: string, source = '') => `inputs = {\n  args = ${args}\n  src  = "${source}"\n}\n`;
		// What Terragrunt v1.2.2 prints for each.
		const cases: [string[], Record<string, string>, string][] = [
			[[], {}, printed('["render"]')],
			[['plan'], {}, printed('["render", "plan"]')],
			[['a', 'b', '--', 'c', '--d'], {}, printed('["render", "-d", "a", "b", "c"]')],
			[['--', 'a', '--', 'b'], {}, printed('["render", "-", "a", "b"]')],
			[['a', '--no-color', '--', '-no-color'], {}, printed('["render", "-no-color", "a"]')],
			[['--', '--no-color'], {}, printed('["render", "-no-color"]')],
			[['state', 'show', 'a', '--no-color'], {}, printed('["render", "show", "-no-color", "state", "a"]')],
			[['--download-dir', '/tmp/dd', '--source', '/some/src', '--feature', 'f=5', 'a', '--no-color', '--', '-var', 'x=1', 'b'], {},
				printed('["render", "-var", "x=1", "-no-color", "a", "b"]', '/some/src')],
			[['a', '--source', 'x'], {}, printed('["render", "a"]', 'x')],
			[['--source', '', 'plan'], {}, printed('["render"]', 'plan')],
			[[], {TG_SOURCE: '/s'}, printed('["render"]', '/s')],
			[['--source', '/t'], {TERRAGRUNT_SOURCE: '/s'}, printed('["render"]', '/t')]
		];
		for (const [args, extra, expected] of cases) {
			const result = spawnSync(process.execPath, [cli, 'render', '--working-dir', root, ...args], {encoding: 'utf8', env: {...env, ...extra}});
			expect(result.status, `${args.join(' ')} ${JSON.stringify(extra)}: ${result.stderr}`).to.equal(0);
			expect(result.stdout, `${args.join(' ')} ${JSON.stringify(extra)}`).to.equal(expected);
			expect(result.stderr, `${args.join(' ')} ${JSON.stringify(extra)}`).to.equal('');
		}
		const deprecated = spawnSync(process.execPath, [cli, 'render', '--working-dir', root], {encoding: 'utf8', env: {...env, TERRAGRUNT_SOURCE: '/s'}});
		expect(deprecated.stdout).to.equal(printed('["render"]', '/s'));
		expect(deprecated.stderr).to.equal('The `TERRAGRUNT_SOURCE` environment variable is deprecated and will be removed in a future version of Terragrunt. Use `TG_SOURCE=/s` instead.\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reads the filter files render\'s run flags name, and refuses a bad query in them with Terragrunt v1.2.2\'s diagnostic', async function () {
		// A render per case, each a process of its own.
		this.timeout(30000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-filters-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'inputs = {\n  a = 1\n}\n');
		await fs.writeFile(path.join(root, '.terragrunt-filters'), '# comment\n\n[[[bad\n');
		await fs.writeFile(path.join(root, 'good-filters'), './ok\n');
		const cli = path.resolve('dist/cli.cjs');
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT)_/.test(name)));
		const render = (args: string[], extra: Record<string, string> = {}) =>
			spawnSync(process.execPath, [cli, 'render', '--working-dir', root, ...args], {encoding: 'utf8', env: {...env, ...extra}});
		// What Terragrunt v1.2.2 prints, without its log prefix: the queries of the excludes file, each negated, come
		// before those of the filters file, and each after the first is named by its place.
		const unclosed = (place: string) => [
			'Filter parsing error: Unclosed Git filter expression',
			` --> --filter${place} '[[[bad'`,
			'',
			'     [[[bad',
			'     ^ This Git-based expression is missing a closing \']\'',
			'',
			'  hint: Git-based expressions require surrounding references with \'[]\'. Did you mean \'[[[bad]\'?',
			''
		].join('\n');
		const missingTarget = [
			'Filter parsing error: Unexpected end of input',
			' --> --filter \'![[[bad\'',
			'',
			'     ![[[bad',
			'            ^ Missing target expression for \'!\' operator',
			''
		].join('\n');
		for (const [args, extra, stderr] of [
			[[], {}, `${unclosed('')}\n`],
			[['--filters-file', '.terragrunt-filters'], {}, `${unclosed('')}\n`],
			[['--queue-excludes-file', '.terragrunt-filters'], {}, `${missingTarget}\n${unclosed('[1]')}\n`]
		] as [string[], Record<string, string>, string][]) {
			const result = render(args, extra);
			expect(result.status, args.join(' ')).to.equal(1);
			expect(result.stdout, args.join(' ')).to.equal('');
			expect(result.stderr, args.join(' ')).to.equal(stderr);
		}
		for (const [args, extra] of [
			[['--no-filters-file'], {}],
			[['--filters-file', 'good-filters'], {}],
			[[], {TG_FILTERS_FILE: 'good-filters'}],
			[[], {TG_NO_FILTERS_FILE: 'true'}]
		] as [string[], Record<string, string>][]) {
			const result = render(args, extra);
			expect(result.status, `${args.join(' ')} ${JSON.stringify(extra)}: ${result.stderr}`).to.equal(0);
			expect(result.stdout).to.equal('inputs = {\n  a = 1\n}\n');
		}
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reads a dependency\'s outputs with the --tf-path executable, relative to the working directory, and not at all under --no-dependency-outputs, as Terragrunt v1.2.2 does', async function () {
		// A render per case, each a process of its own.
		this.timeout(30000);
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-tf-path-')));
		for (const dir of ['app', 'vpc']) await fs.mkdir(path.join(root, dir));
		await fs.writeFile(path.join(root, 'vpc', 'main.tf'), 'output "id" {\n  value = "x"\n}\n');
		await fs.writeFile(path.join(root, 'vpc', 'terragrunt.hcl'), '');
		await fs.writeFile(path.join(root, 'app', 'terragrunt.hcl'), 'dependency "vpc" {\n  config_path = "../vpc"\n  mock_outputs = { id = "mock" }\n}\ninputs = {\n  id = dependency.vpc.outputs.id\n}\n');
		// An OpenTofu that has applied the dependency.
		await fs.writeFile(path.join(root, 'fake-tofu'), '#!/bin/sh\ncase "$*" in\n  *output*) echo \'{"id":{"sensitive":false,"type":"string","value":"real"}}\' ;;\nesac\nexit 0\n', {mode: 0o755});
		const cli = path.resolve('dist/cli.cjs');
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TG|TERRAGRUNT)_/.test(name)));
		const app = path.join(root, 'app');
		const printed = (id: string) => `dependency "vpc" {\n  config_path = "../vpc"\n  mock_outputs = {\n    id = "mock"\n  }\n}\ninputs = {\n  id = "${id}"\n}\n`;
		// What Terragrunt v1.2.2 prints for each.
		for (const [args, extra, id] of [
			[['--tf-path', path.join(root, 'fake-tofu')], {}, 'real'],
			[['--tf-path', '../fake-tofu', '--no-dependency-fetch-output-from-state'], {}, 'real'],
			[[], {TG_TF_PATH: path.join(root, 'fake-tofu'), TG_NO_DEPENDENCY_FETCH_OUTPUT_FROM_STATE: 'true'}, 'real'],
			[['--tf-path', path.join(root, 'fake-tofu'), '--no-dependency-outputs'], {}, 'mock']
		] as [string[], Record<string, string>, string][]) {
			const result = spawnSync(process.execPath, [cli, 'render', ...args], {cwd: app, encoding: 'utf8', env: {...env, ...extra}});
			expect(result.status, `${args.join(' ')}: ${result.stderr}`).to.equal(0);
			expect(result.stdout, args.join(' ')).to.equal(printed(id));
		}
		await fs.rm(root, {recursive: true, force: true});
	});

	it('inspects a configuration the way the language service sees it', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-'));
		const unitDir = path.join(root, 'live', 'app');
		const moduleDir = path.join(root, 'modules', 'app');
		await fs.mkdir(unitDir, {recursive: true});
		await fs.mkdir(moduleDir, {recursive: true});
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(moduleDir, 'variables.tf'), 'variable "name" { type = string }\nvariable "region" {\n  type = string\n  default = "eu-west-1"\n}\n');
		await fs.writeFile(path.join(root, 'global.hcl'), 'locals {\n  region = "eu-west-1"\n  zone = "a"\n}\n');
		await fs.writeFile(path.join(root, 'secrets.yaml'), 'token: x\n');
		await fs.writeFile(path.join(root, 'root.hcl'), 'function greet(who) { return `hi ${who}`; }\nlocals {\n  global = read_terragrunt_config(find_in_parent_folders("global.hcl"))\n  secrets = yamldecode(sops_decrypt_file(find_in_parent_folders("secrets.yaml")))\n}\ngenerate "provider" {\n  path = "provider.tf"\n  if_exists = "overwrite"\n  contents = ""\n}\ninputs = { name = "shared" }\nterraform_version_constraint = "1.5.5"\nterraform_binary = "terraform"\n');
		await fs.writeFile(path.join(unitDir, 'terragrunt.hcl'), 'include "root" { path = find_in_parent_folders("root.hcl") }\nterraform { source = "../../modules/app" }\ninputs = { regoin = "eu-west-2" }\n');
		const cli = path.resolve('dist/cli.cjs');
		const rejected = spawnSync(process.execPath, [cli, 'inspect', '--working-dir', unitDir], {encoding: 'utf8'});
		expect(rejected.status).to.not.equal(0);
		const result = spawnSync(process.execPath, [cli, 'inspect', '--json', '--working-dir', unitDir], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		const view = JSON.parse(result.stdout);
		expect(view.uri).to.equal(pathToFileURL(await fs.realpath(path.join(unitDir, 'terragrunt.hcl'))).toString());
		expect(view.workspaceRoot).to.equal(pathToFileURL(await fs.realpath(root)).toString());
		expect(view.diagnostics.map((diagnostic: {message: string}) => diagnostic.message)).to.deep.equal(['Input "regoin" is not declared by module ../../modules/app']);
		expect(view.moduleVariables.status).to.equal('loaded');
		expect(view.moduleVariables.variables.map((variable: {name: string}) => variable.name)).to.deep.equal(['name', 'region']);
		expect(view.moduleVariables.inheritedInputKeys).to.deep.equal(['name']);
		expect(view.inlineFunctions.own).to.deep.equal([]);
		expect(view.inlineFunctions.inherited.map((definition: {name: string}) => definition.name)).to.deep.equal(['greet']);
		expect(view.links.map((link: {target: string}) => path.basename(fileURLToPath(link.target)))).to.deep.equal(['root.hcl', 'variables.tf']);
		const rootUri = pathToFileURL(await fs.realpath(path.join(root, 'root.hcl'))).toString();
		const globalUri = pathToFileURL(await fs.realpath(path.join(root, 'global.hcl'))).toString();
		const secretsUri = pathToFileURL(await fs.realpath(path.join(root, 'secrets.yaml'))).toString();
		expect(view.merge).to.deep.equal({configurations: [view.uri, rootUri]});
		expect(view.autoinclude).to.equal(null);
		expect(view.relationships.includes).to.deep.equal([{
			uri: rootUri,
			name: 'root',
			includedBy: view.uri,
			mergeStrategy: null,
			attributes: {terraform_version_constraint: '"1.5.5"', terraform_binary: '"terraform"'},
			blocks: ['locals', 'generate "provider"'],
			inputs: {literal: true, keys: ['name']},
			terraformSource: null,
			inlineFunctions: ['greet'],
			diagnostics: [],
			includes: [],
			dependencies: [],
			reads: [
				{uri: globalUri, exists: true, configuration: true, locals: ['region', 'zone'], inputs: {literal: true, keys: []}, diagnostics: []},
				{uri: secretsUri, exists: true, configuration: false, locals: null, inputs: null, diagnostics: null}
			]
		}]);
		expect(view.relationships.dependencies).to.deep.equal([]);
		expect(view.relationships.reads).to.deep.equal([]);
		expect(view.error).to.equal(undefined);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('fetches a registry module source for inspect', async function () {
		this.timeout(20000);
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-remote-')));
		const repository = path.join(root, 'repo');
		await fs.mkdir(path.join(repository, 'modules', 'vpc'), {recursive: true});
		await fs.writeFile(path.join(repository, 'modules', 'vpc', 'variables.tf'), 'variable "name" {\n  type = string\n}\nvariable "cidr" {\n  type = string\n  default = "10.0.0.0/16"\n}\n');
		for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'tghclp-test'], ['add', '.'], ['commit', '-qm', 'fixture'], ['tag', 'v1.2.0']]) {
			const result = spawnSync('git', args, {cwd: repository, encoding: 'utf8', shell: false});
			expect(result.status).to.equal(0, result.stderr);
		}
		const server = createServer((request, response) => {
			if (request.url === '/.well-known/terraform.json') {
				response.writeHead(200, {'content-type': 'application/json'});
				return response.end(JSON.stringify({'modules.v1': '/v1/modules/'}));
			}
			if (request.url === '/v1/modules/acme/vpc/aws/versions') {
				response.writeHead(200, {'content-type': 'application/json'});
				return response.end(JSON.stringify({modules: [{versions: [{version: '1.2.0'}]}]}));
			}
			if (request.url === '/v1/modules/acme/vpc/aws/1.2.0/download') {
				response.writeHead(204, {'x-terraform-get': `git::file://${repository}//modules/vpc?ref=v1.2.0`});
				return response.end();
			}
			response.writeHead(404);
			response.end();
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address();
			if (address === null || typeof address === 'string') throw new Error('registry test server did not expose a TCP port');
			const unitDir = path.join(root, 'live', 'app');
			await fs.mkdir(unitDir, {recursive: true});
			await fs.writeFile(path.join(unitDir, 'terragrunt.hcl'), `terraform { source = "tfr://127.0.0.1:${address.port}/acme/vpc/aws?version=~> 1.0" }\ninputs = { nam = "typo" }\n`);
			const cli = path.resolve('dist/cli.cjs');
			const env = {...process.env, TGHCLPARSER_CACHE_DIR: path.join(root, 'cache'), TGHCLP_INSECURE_REGISTRY_HOSTS: '127.0.0.1'};
			const fetched = await new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
				const child = spawn(process.execPath, [cli, 'inspect', '--json', '--working-dir', unitDir], {env});
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', chunk => { stdout += String(chunk); });
				child.stderr.on('data', chunk => { stderr += String(chunk); });
				child.on('error', reject);
				child.on('close', status => resolve({status, stdout, stderr}));
			});
			expect(fetched.status).to.equal(0, fetched.stderr);
			const view = JSON.parse(fetched.stdout);
			expect(view.moduleVariables.status).to.equal('loaded');
			expect(view.moduleVariables.remote.label).to.equal(`tfr://127.0.0.1:${address.port}/acme/vpc/aws@1.2.0`);
			expect(view.moduleVariables.variables.map((variable: {name: string}) => variable.name)).to.deep.equal(['name', 'cidr']);
			expect(view.moduleVariables.moduleDir.startsWith(path.join(root, 'cache'))).to.equal(true);
			expect(view.diagnostics.map((diagnostic: {message: string}) => diagnostic.message)).to.deep.equal([
				`Input "nam" is not declared by module tfr://127.0.0.1:${address.port}/acme/vpc/aws@1.2.0`,
				'Missing required module inputs: name'
			]);
		} finally {
			await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			await fs.rm(root, {recursive: true, force: true});
		}
	});

	it('clears the module cache and nothing else under its root', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-cache-clear-')));
		const cacheDir = path.join(root, 'cache');
		await fs.mkdir(path.join(cacheDir, 'modules', 'entry', 'files'), {recursive: true, mode: 0o700});
		await fs.chmod(cacheDir, 0o700);
		await fs.writeFile(path.join(cacheDir, 'modules', 'entry', 'meta.json'), '{}');
		await fs.writeFile(path.join(cacheDir, 'keep.txt'), 'not ours');
		try {
			const cli = path.resolve('dist/cli.cjs');
			const env = {...process.env, TGHCLPARSER_CACHE_DIR: cacheDir};
			const cleared = spawnSync(process.execPath, [cli, 'cache', 'clear'], {env, encoding: 'utf8'});
			expect(cleared.status).to.equal(0, cleared.stderr);
			expect(cleared.stdout.trim()).to.equal(`Cleared the module cache at ${cacheDir}`);
			expect(fsSync.existsSync(path.join(cacheDir, 'modules'))).to.equal(false);
			expect(await fs.readFile(path.join(cacheDir, 'keep.txt'), 'utf8')).to.equal('not ours');

			const missing = spawnSync(process.execPath, [cli, 'cache'], {env, encoding: 'utf8'});
			expect(missing.status).to.equal(1);
			expect(missing.stderr.trim()).to.equal('Usage: tghclp cache clear');
		} finally {
			await fs.rm(root, {recursive: true, force: true});
		}
	});

	it('inspects what it can when an include is missing and exits 2', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-missing-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'include "root" { path = "missing.hcl" }\nlocals { x = unknown_function() }\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'inspect', '--json', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(2);
		const view = JSON.parse(result.stdout);
		expect(view.error).to.include('Included configuration not found');
		// The error is located at the include's path, quotes included.
		const unit = pathToFileURL(path.join(await fs.realpath(root), 'terragrunt.hcl')).toString();
		expect(view.errorLocation).to.deep.equal({uri: unit, range: {start: {line: 0, character: 24}, end: {line: 0, character: 37}}});
		expect(result.stderr).to.equal(`${path.join(await fs.realpath(root), 'terragrunt.hcl')}:1:25: ${view.error}\n`);
		expect(view.diagnostics.map((diagnostic: {message: string}) => diagnostic.message)).to.deep.equal(['Unknown function: unknown_function']);
		expect(view.moduleVariables).to.equal(null);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('inspect says where a dependency path that cannot be resolved is', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-dependency-')));
		await fs.mkdir(path.join(root, 'app'));
		await fs.mkdir(path.join(root, 'empty'));
		await fs.writeFile(path.join(root, 'app', 'terragrunt.hcl'), 'inputs = {}\n\ndependency "empty" {\n  config_path = "../empty"\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'inspect', '--json', '--working-dir', path.join(root, 'app')], {encoding: 'utf8'});
		expect(result.status).to.equal(2);
		const view = JSON.parse(result.stdout);
		const message = `Dependency path ${path.join(root, 'empty')} contains neither terragrunt.hcl nor terragrunt.stack.hcl`;
		expect(view.error).to.equal(message);
		expect(view.errorLocation).to.deep.equal({
			uri: pathToFileURL(path.join(root, 'app', 'terragrunt.hcl')).toString(),
			range: {start: {line: 3, character: 16}, end: {line: 3, character: 26}}
		});
		expect(result.stderr).to.equal(`${path.join(root, 'app', 'terragrunt.hcl')}:4:17: ${message}\n`);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('inspect gives no location for an error that no one expression causes', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-unlocated-')));
		await fs.writeFile(path.join(root, 'terragrunt.stack.hcl'), 'unit "app" {\n  path = "app"\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'inspect', '--json', '--working-dir', root, '--config', 'terragrunt.stack.hcl'], {encoding: 'utf8'});
		expect(result.status).to.equal(2);
		const view = JSON.parse(result.stdout);
		expect(view.error).to.equal('unit "app" requires source');
		expect(view).to.not.have.property('errorLocation');
		expect(result.stderr).to.equal('unit "app" requires source\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('inspect shows what Terragrunt merges into the unit, and the autoinclude', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-inspect-merge-'));
		const unitDir = path.join(root, 'app');
		await fs.mkdir(unitDir);
		await fs.writeFile(path.join(root, 'shared.hcl'), 'inputs = { name = "shared" }\n');
		await fs.writeFile(path.join(root, 'separate.hcl'), 'inputs = { size = 1 }\n');
		await fs.writeFile(path.join(unitDir, 'terragrunt.autoinclude.hcl'), 'inputs = { tier = "gold" }\n');
		await fs.writeFile(path.join(unitDir, 'terragrunt.hcl'), [
			'include "shared" {', '  path = "../shared.hcl"', '}',
			'include "separate" {', '  path           = "../separate.hcl"', '  merge_strategy = "no_merge"', '}'
		].join('\n'));
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'inspect', '--json', '--working-dir', unitDir], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		const view = JSON.parse(result.stdout);
		const uriOf = async (file: string) => pathToFileURL(await fs.realpath(file)).toString();
		const autoincludeUri = await uriOf(path.join(unitDir, 'terragrunt.autoinclude.hcl'));
		const sharedUri = await uriOf(path.join(root, 'shared.hcl'));
		const separateUri = await uriOf(path.join(root, 'separate.hcl'));
		// The autoinclude wins over the unit, and the no_merge include is not merged at all.
		expect(view.merge).to.deep.equal({configurations: [autoincludeUri, view.uri, sharedUri]});
		expect(view.autoinclude.uri).to.equal(autoincludeUri);
		expect(view.autoinclude.inputs).to.deep.equal({literal: true, keys: ['tier']});
		expect(view.relationships.includes.map((include: {uri: string; mergeStrategy: string | null}) => [include.uri, include.mergeStrategy]).sort()).to.deep.equal([
			[separateUri, '"no_merge"'],
			[sharedUri, null]
		].sort());

		await fs.rm(root, {recursive: true, force: true});
	});

	it('falls back to terraform when tofu is not on PATH, and prefers tofu when it is', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-tfpath-'));
		const bothDir = path.join(root, 'both');
		const tfOnly = path.join(root, 'tf-only');
		await fs.mkdir(bothDir);
		await fs.mkdir(tfOnly);
		await fs.writeFile(path.join(bothDir, 'tofu'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
		await fs.writeFile(path.join(bothDir, 'terraform'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
		await fs.writeFile(path.join(tfOnly, 'terraform'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
		const cli = path.resolve('dist/cli.cjs');
		const read = (env: NodeJS.ProcessEnv) => {
			const result = spawnSync(process.execPath, [cli, 'info', 'print', '--working-dir', root], {encoding: 'utf8', env});
			expect(result.status).to.equal(0, result.stderr);
			return JSON.parse(result.stdout).terraform_binary;
		};
		const bare = {PATH: tfOnly};

		expect(read(bare)).to.equal('terraform');
		expect(read({PATH: bothDir})).to.equal('tofu');
		expect(read({...bare, TG_TF_PATH: '/custom/binary'})).to.equal('/custom/binary');
		expect(read({...bare, TERRAGRUNT_TFPATH: '/legacy/binary'})).to.equal('/legacy/binary');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('names both executables when neither is on PATH', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-tfpath-none-'));
		const empty = path.join(root, 'empty');
		await fs.mkdir(empty);
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'info', 'print', '--working-dir', root],
			{encoding: 'utf8', env: {PATH: empty}});
		expect(result.status).to.not.equal(0);
		expect(`${result.stdout}${result.stderr}`).to.contain('missing from your $PATH');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('runs the executable named with --tf-path when neither default is on PATH', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-tfpath-named-'));
		const empty = path.join(root, 'empty');
		const unit = path.join(root, 'unit');
		await fs.mkdir(empty);
		await fs.mkdir(unit);
		await fs.writeFile(path.join(unit, 'terragrunt.hcl'), 'inputs = {}\n');
		const named = path.join(root, 'named-tf');
		await fs.writeFile(named, '#!/bin/sh\necho "named executable ran: $1"\n', {mode: 0o755});
		const cli = path.resolve('dist/cli.cjs');

		for (const flag of [['--tf-path', named], [`--tf-path=${named}`]]) {
			const result = spawnSync(process.execPath, [cli, 'run', '--working-dir', unit, ...flag, '--', 'version'],
				{encoding: 'utf8', env: {PATH: empty}});
			expect(result.status).to.equal(0, result.stderr);
			expect(result.stdout).to.contain('named executable ran: version');
		}
		await fs.rm(root, {recursive: true, force: true});
	});

	it('scaffolds a local module without unresolved placeholders', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-scaffold-'));
		const moduleDir = path.join(root, 'module');
		const outputDir = path.join(root, 'generated');
		await fs.mkdir(moduleDir, {recursive: true});
		await fs.writeFile(path.join(moduleDir, 'variables.tf'), [
			'variable "region" {',
			'  description = "Deployment region"',
			'  default = "eu-west-1"',
			'}',
			'variable "name" {',
			'  description = "Service name"',
			'}',
			''
		].join('\n'));
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'scaffold', './module', '--working-dir', root, '--output-folder', 'generated', '--var', 'name=api', '--no-include-root'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(await fs.readFile(path.join(outputDir, 'terragrunt.hcl'), 'utf8')).to.equal([
			'terraform {',
			'  source = "./module"',
			'}',
			'',
			'inputs = {',
			'  name = "api"',
			'  region = "eu-west-1"',
			'}',
			''
		].join('\n'));
		await fs.rm(root, {recursive: true, force: true});
	});

	it('rejects unsafe scaffold boundaries and unknown execution options', async function () {
		this.timeout(10000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-cli-boundary-'));
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-cli-outside-'));
		await fs.writeFile(path.join(outside, 'variables.tf'), 'variable "region" { default = "eu-west-1" }\n');
		const inside = path.join(root, 'module');
		await fs.mkdir(inside, {recursive: true});
		await fs.writeFile(path.join(inside, 'variables.tf'), 'variable "region" { default = "eu-west-1" }\n');
		const cli = path.resolve('dist/cli.cjs');
		const sourceEscape = spawnSync(process.execPath, [cli, 'scaffold', `../${path.basename(outside)}`, '--working-dir', root, '--output-folder', 'generated'], {encoding: 'utf8'});
		expect(sourceEscape.status).to.not.equal(0);
		expect(sourceEscape.stderr).to.contain('inside the working directory');
		const outputEscape = spawnSync(process.execPath, [cli, 'scaffold', './module', '--working-dir', root, '--output-folder', '../generated'], {encoding: 'utf8'});
		expect(outputEscape.status).to.not.equal(0);
		expect(outputEscape.stderr).to.contain('inside the working directory');
		const unknown = spawnSync(process.execPath, [cli, 'hcl', 'format', '--definitely-unknown', '--working-dir', root], {encoding: 'utf8'});
		expect(unknown.status).to.not.equal(0);
		expect(unknown.stderr).to.contain('flag provided but not defined: -definitely-unknown');
		await fs.rm(root, {recursive: true, force: true});
		await fs.rm(outside, {recursive: true, force: true});
	});

	it('scaffolds a Git module source and selects its subdirectory', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-scaffold-git-'));
		const repository = path.join(root, 'repository');
		await fs.mkdir(path.join(repository, 'modules', 'app'), {recursive: true});
		await fs.writeFile(path.join(repository, 'modules', 'app', 'variables.tf'), 'variable "region" { default = "eu-west-1" }\n');
		for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'tghclp-test'], ['add', '.'], ['commit', '-qm', 'fixture']]) {
			const result = spawnSync('git', args, {cwd: repository, encoding: 'utf8', shell: false});
			expect(result.status).to.equal(0, result.stderr);
		}
		const output = path.join(root, 'generated');
		const cli = path.resolve('dist/cli.cjs');
		const source = `git::file://${repository}//modules/app`;
		const result = spawnSync(process.execPath, [cli, 'scaffold', source, '--working-dir', root, '--output-folder', 'generated', '--no-include-root'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(await fs.readFile(path.join(output, 'terragrunt.hcl'), 'utf8')).to.contain(`source = ${JSON.stringify(source)}`);
		expect(await fs.readFile(path.join(output, 'terragrunt.hcl'), 'utf8')).to.contain('region = "eu-west-1"');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('scaffolds an HTTP archive module source and selects its subdirectory', async function () {
		this.timeout(10000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-scaffold-archive-'));
		const repository = path.join(root, 'repository');
		await fs.mkdir(path.join(repository, 'module'), {recursive: true});
		await fs.writeFile(path.join(repository, 'module', 'variables.tf'), 'variable "region" { default = "eu-west-1" }\n');
		const archive = path.join(root, 'module.zip');
		const zipped = spawnSync('zip', ['-qr', archive, '.'], {cwd: repository, encoding: 'utf8', shell: false});
		expect(zipped.status).to.equal(0, zipped.stderr);
		const server = createServer((_, response) => fsSync.createReadStream(archive).pipe(response));
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address();
			if (address === null || typeof address === 'string') throw new Error('archive test server did not expose a TCP port');
			const source = `http://127.0.0.1:${address.port}/module.zip//module`;
			const output = path.join(root, 'generated');
			const cli = path.resolve('dist/cli.cjs');
			const result = await new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
				const child = spawn(process.execPath, [cli, 'scaffold', source, '--working-dir', root, '--output-folder', 'generated', '--no-include-root']);
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', chunk => { stdout += String(chunk); });
				child.stderr.on('data', chunk => { stderr += String(chunk); });
				child.on('error', reject);
				child.on('close', status => resolve({status, stdout, stderr}));
			});
			expect(result.status).to.equal(0, result.stderr);
			expect(await fs.readFile(path.join(output, 'terragrunt.hcl'), 'utf8')).to.contain('region = "eu-west-1"');
		} finally {
			await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			await fs.rm(root, {recursive: true, force: true});
		}
	});

	it('scaffolds a Mercurial module source through the configured hg executable', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-scaffold-hg-'));
		const repository = path.join(root, 'repository');
		const bin = path.join(root, 'bin');
		await fs.mkdir(path.join(repository, 'module'), {recursive: true});
		await fs.mkdir(bin, {recursive: true});
		await fs.writeFile(path.join(repository, 'module', 'variables.tf'), 'variable "region" { default = "eu-west-1" }\n');
		await fs.writeFile(path.join(bin, 'hg'), '#!/usr/bin/env node\nconst fs=require("node:fs"); const args=process.argv.slice(2); fs.cpSync(args[args.length-2], args[args.length-1], {recursive:true});\n', {mode: 0o755});
		const cli = path.resolve('dist/cli.cjs');
		const source = `hg::${repository}//module?ref=stable`;
		const result = spawnSync(process.execPath, [cli, 'scaffold', source, '--working-dir', root, '--output-folder', 'generated', '--no-include-root'], {encoding: 'utf8', env: {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`}});
		expect(result.status).to.equal(0, result.stderr);
		expect(await fs.readFile(path.join(root, 'generated', 'terragrunt.hcl'), 'utf8')).to.contain('region = "eu-west-1"');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('lists local catalog components as JSON lines only with the catalog experiment', async function () {
		this.timeout(10000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-catalog-'));
		const catalog = path.join(root, 'catalog');
		const component = path.join(catalog, 'network');
		await fs.mkdir(component, {recursive: true});
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'catalog { urls = ["./catalog"] }\n');
		await fs.writeFile(path.join(component, 'terragrunt.hcl'), 'terraform { source = "./module" }\n');
		const cli = path.resolve('dist/cli.cjs');
		const rejected = spawnSync(process.execPath, [cli, 'catalog', '--format=jsonl', '--working-dir', root], {encoding: 'utf8'});
		expect(rejected.status).to.not.equal(0);
		const result = spawnSync(process.execPath, [cli, 'catalog', '--format=jsonl', '--experiment=catalog-format', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout)).to.deep.equal({kind: 'unit', title: 'network', description: '', source: './catalog', dir: 'network', component_source: './module', copyable: true});
		await fs.rm(root, {recursive: true, force: true});
	});

	it('lists components from a Git catalog source', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-catalog-git-'));
		const repository = path.join(root, 'repository');
		await fs.mkdir(path.join(repository, 'modules', 'network'), {recursive: true});
		await fs.writeFile(path.join(repository, 'modules', 'network', 'terragrunt.hcl'), 'terraform { source = "./network" }\n');
		for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'tghclp-test'], ['add', '.'], ['commit', '-qm', 'fixture']]) {
			const result = spawnSync('git', args, {cwd: repository, encoding: 'utf8', shell: false});
			expect(result.status).to.equal(0, result.stderr);
		}
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), `catalog { urls = ["git::file://${repository}"] }\n`);
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'catalog', '--format=jsonl', '--experiment=catalog-format', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout)).to.deep.include({kind: 'unit', title: 'network', component_source: './network', copyable: true});
		await fs.rm(root, {recursive: true, force: true});
	});

	it('runs all units in dependency order', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-run-all-'));
		await fs.mkdir(path.join(root, 'app'), {recursive: true});
		await fs.mkdir(path.join(root, 'database'), {recursive: true});
		await fs.writeFile(path.join(root, 'app', 'terragrunt.hcl'), 'dependency "database" { config_path = "../database" }\ninputs = {}\n');
		await fs.writeFile(path.join(root, 'database', 'terragrunt.hcl'), 'inputs = {}\n');
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'run', '--all', '--tf-path', '/bin/echo', '--working-dir', root, 'plan'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(result.stdout).to.equal('plan\nplan\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('performs local backend bootstrap and forced state deletion', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-backend-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'remote_state {\n  backend = "local"\n  config = { path = "state.tfstate" }\n}\n');
		await fs.writeFile(path.join(root, 'state.tfstate'), '{}\n');
		const cli = path.resolve('dist/cli.cjs');
		const bootstrap = spawnSync(process.execPath, [cli, 'backend', 'bootstrap', '--tf-path', '/bin/echo', '--working-dir', root], {encoding: 'utf8'});
		expect(bootstrap.status).to.equal(0, bootstrap.stderr);
		expect(bootstrap.stderr).to.contain('Bootstrap for local backend not implemented.');
		const deleted = spawnSync(process.execPath, [cli, 'backend', 'delete', '--force', '--working-dir', root], {encoding: 'utf8'});
		expect(deleted.status).to.equal(0, deleted.stderr);
		let stateExists = true;
		try { await fs.access(path.join(root, 'state.tfstate')); } catch { stateExists = false; }
		expect(stateExists).to.equal(true);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('performs S3 backend bootstrap and state deletion through provider operations', async function () {
		this.timeout(10000);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-backend-s3-'));
		const bin = path.join(root, 'bin');
		await fs.mkdir(bin, {recursive: true});
		const log = path.join(root, 'provider.log');
		const provider = path.join(bin, 'aws');
		await fs.writeFile(provider, `#!/usr/bin/env node\nconst fs=require('node:fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, args.join(' ')+'\\n'); if ((args[0]==='s3api' && args[1]==='head-bucket') || (args[0]==='dynamodb' && args[1]==='describe-table')) process.exit(1);\n`, {mode: 0o755});
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'remote_state {\n  backend = "s3"\n  config = { bucket = "state", key = "env/app.tfstate", region = "eu-west-1", dynamodb_table = "locks" }\n}\n');
		const cli = path.resolve('dist/cli.cjs');
		const environment = {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`};
		const bootstrap = spawnSync(process.execPath, [cli, 'backend', 'bootstrap', '--working-dir', root], {encoding: 'utf8', env: environment});
		expect(bootstrap.status).to.equal(0, bootstrap.stderr);
		const deleted = spawnSync(process.execPath, [cli, 'backend', 'delete', '--force', '--working-dir', root], {encoding: 'utf8', env: environment});
		expect(deleted.status).to.equal(0, deleted.stderr);
		const commands = (await fs.readFile(log, 'utf8')).trim().split('\n');
		expect(commands).to.deep.equal([
			's3api head-bucket --bucket state',
			's3api create-bucket --bucket state --create-bucket-configuration LocationConstraint=eu-west-1',
			's3api put-bucket-versioning --bucket state --versioning-configuration Status=Enabled',
			'dynamodb describe-table --table-name locks',
			'dynamodb create-table --table-name locks --attribute-definitions AttributeName=LockID,AttributeType=S --key-schema AttributeName=LockID,KeyType=HASH --billing-mode PAY_PER_REQUEST',
			'dynamodb delete-item --table-name locks --key LockID={S=state/env/app.tfstate-md5}',
			's3api delete-object --bucket state --key env/app.tfstate'
		]);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('runs lifecycle hooks around the selected IaC command', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-hooks-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), [
			'terraform {',
			'  before_hook "before" {\n    commands = ["plan"]\n    execute = ["/bin/echo", "before"]\n  }',
			'  after_hook "after" {\n    commands = ["plan"]\n    execute = ["/bin/echo", "after"]\n  }',
			'}',
			'inputs = {}',
			''
		].join('\n'));
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'run', '--tf-path', '/bin/echo', '--working-dir', root, 'plan'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(result.stdout).to.equal('before\nplan\nafter\n');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('signs generated files and refuses to overwrite ones it did not write', async () => {
		// `if_exists = "overwrite_terragrunt"` asks to overwrite a file THIS
		// tool generated, not whatever happens to share the name. The signature
		// line is how that is known, and without it a generate block would
		// destroy a hand-written file silently.
		//
		// The signature is deliberately not terragrunt's: each tool refuses a
		// file bearing the other's mark, so a directory generated into by one
		// is not quietly taken over by the other. Verified against terragrunt
		// 0.67.1, which refuses a tghclparser-signed file in exactly this way.
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-sig-'));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), [
			'generate "g" {',
			'  path      = "out.tf"',
			'  if_exists = "overwrite_terragrunt"',
			'  contents  = "locals { a = 1 }"',
			'}'
		].join('\n'));
		const unit = path.join(root, 'unit');
		await fs.mkdir(unit);
		await fs.writeFile(
			path.join(unit, 'terragrunt.hcl'),
			'include "root" {\n  path = find_in_parent_folders("terragrunt.hcl")\n}\n'
		);
		const target = path.join(unit, 'out.tf');
		const args = [cli, 'init', '--working-dir', unit, '--tf-path', '/bin/echo'];

		// Generation happens before tofu runs, so what matters is the file
		// written, not the stub binary's exit status.
		spawnSync(process.execPath, args, {cwd: unit, encoding: 'utf8'});
		const written = await fs.readFile(target, 'utf8');
		expect(written.split('\n')[0]).to.match(/^# Generated by tghclparser\. Sig: /u);
		expect(written).to.contain('locals { a = 1 }');

		// Its own file is overwritten, which is what the setting asks for.
		const second = spawnSync(process.execPath, args, {cwd: unit, encoding: 'utf8'});
		expect(`${second.stdout}${second.stderr}`).to.not.contain('not generated by tghclparser');

		// A file it did not write is left exactly as it was found.
		await fs.writeFile(target, '# written by hand\n');
		const refused = spawnSync(process.execPath, args, {cwd: unit, encoding: 'utf8'});
		expect(`${refused.stdout}${refused.stderr}`).to.contain('not generated by tghclparser');
		expect(await fs.readFile(target, 'utf8')).to.equal('# written by hand\n');

		// Including one terragrunt itself generated.
		await fs.writeFile(target, '# Generated by Terragrunt. Sig: nIlQXj57tbuaRZEa\nlocals {}\n');
		const foreign = spawnSync(process.execPath, args, {cwd: unit, encoding: 'utf8'});
		expect(`${foreign.stdout}${foreign.stderr}`).to.contain('not generated by tghclparser');
		expect(await fs.readFile(target, 'utf8')).to.contain('Generated by Terragrunt');

		await fs.rm(root, {recursive: true, force: true});
	});

	it('runs when invoked under the name npm links it as', async () => {
		// `npm install -g` links `bin/tghclp` at dist/cli.mjs, so argv[1] is that
		// bin path rather than a filename ending in `/cli.mjs`. A check for the
		// filename was false for every globally installed copy: the command
		// exited 0, printed nothing and did nothing, which reads as a program
		// with no output rather than one that never started.
		const cli = path.resolve('dist/cli.mjs');
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-bin-'));
		const link = path.join(root, 'tghclp');
		await fs.symlink(cli, link);
		const result = spawnSync(process.execPath, [link, '--help'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(result.stdout).to.contain('Usage: tghclp');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('accepts the legacy --terragrunt- spellings of flags it honours, and no others', async () => {
		// Terragrunt renamed these when it dropped the prefix, and scripts still
		// pass the old names -- one deployment here has twenty-one occurrences
		// of `--terragrunt-non-interactive`. Refusing them would make swapping
		// the executable a rewrite of every caller.
		//
		// Only flags actually honoured are aliased. A legacy flag accepted and
		// then ignored is worse than one refused: the caller believes it took
		// effect.
		// Called directly rather than through nine spawned processes. This is
		// pure argument parsing, and a full Node run per flag took 7.6 seconds
		// against a 10-second timeout on an idle machine -- so the test failed
		// whenever anything else was running. A flaky test is worse than a
		// missing one: it teaches its readers to re-run rather than to look.
		for (const flag of [
			'--non-interactive', '--terragrunt-non-interactive',
			'--no-color', '--terragrunt-no-color',
			'--no-tips', '--terragrunt-no-tips'
		]) {
			expect(() => parseArgs([flag]), flag).to.not.throw();
		}

		// A legacy flag with no equivalent here is still refused, rather than
		// accepted and quietly dropped.
		for (const flag of ['--terragrunt-download-dir', '--terragrunt-debug', '--terragrunt-nonsense']) {
			expect(() => parseArgs([flag]), flag).to.throw(/Unknown option/);
		}

		// The two spellings are equivalent, not merely both accepted. An alias
		// that parsed and then set nothing would satisfy the checks above
		// while doing nothing at all -- which is the failure the comment above
		// says this test exists to prevent.
		expect(parseArgs(['--terragrunt-non-interactive'])).to.deep.equal(parseArgs(['--non-interactive']));
		expect(parseArgs(['--terragrunt-no-color'])).to.deep.equal(parseArgs(['--no-color']));
		expect(parseArgs(['--terragrunt-no-tips'])).to.deep.equal(parseArgs(['--no-tips']));
	});

	it('reads a dependency\'s outputs, which is how one unit uses another', async () => {
		// `dependency.<name>.outputs.<x>` is the ordinary way a Terragrunt
		// workspace is wired -- the step that provisions reads what the step
		// that planned produced. The hook for it existed on the evaluator and
		// nothing supplied it, so every such reference threw "Dependency has no
		// evaluated outputs" and no real workspace could be run at all.
		//
		// Terragrunt resolves these by asking OpenTofu for the dependency's
		// outputs, which is checked here against a unit that has actually been
		// applied.
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-dep-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'locals {\n  marker = "root"\n}\n');

        // The dependency: a real unit with a real output, applied so that
        // `tofu output` has something to return.
		const producer = path.join(root, 'producer');
		await fs.mkdir(producer);
		await fs.writeFile(
			path.join(producer, 'terragrunt.hcl'),
			'include "root" {\n  path = find_in_parent_folders("terragrunt.hcl")\n}\n'
		);
		await fs.writeFile(path.join(producer, 'main.tf'), 'output "answer" {\n  value = "forty-two"\n}\n');
		const tofu = spawnSync('tofu', ['init', '-input=false'], {cwd: producer, encoding: 'utf8'});
		if (tofu.error) { await fs.rm(root, {recursive: true, force: true}); return; }  // no tofu here
		spawnSync('tofu', ['apply', '-auto-approve'], {cwd: producer, encoding: 'utf8'});

		const consumer = path.join(root, 'consumer');
		await fs.mkdir(consumer);
		const unit = [
			'include "root" {',
			'  path = find_in_parent_folders("terragrunt.hcl")',
			'}',
			'',
			'dependency "producer" {',
			'  config_path = "../producer"',
			'}',
			'',
			'generate "seen" {',
			'  path      = "seen.tf"',
			'  if_exists = "overwrite_terragrunt"',
			'  contents  = "# ${dependency.producer.outputs.answer}"',
			'}'
		].join('\n');
		await fs.writeFile(path.join(consumer, 'terragrunt.hcl'), unit);

		// A real `tofu` here, not a stub: the dependency's outputs are read by
		// running `output -json` in its directory, so a stub that prints its
		// arguments would leave nothing to read and the test would pass for
		// the wrong reason.
		const result = spawnSync(
			process.execPath, [cli, 'init', '--working-dir', consumer],
			{cwd: consumer, encoding: 'utf8'}
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(output).to.not.contain('has no evaluated outputs');
		// The generated file proves the value crossed the boundary, rather than
		// the reference merely not throwing.
		expect(await fs.readFile(path.join(consumer, 'seen.tf'), 'utf8')).to.contain('forty-two');

		await fs.rm(root, {recursive: true, force: true});
	});

	// A workspace whose dependency was never applied, which is the shape
	// mock_outputs exists for: `consumer` reads an output of `producer`, and
	// `producer` has no state and so no outputs to give.
	async function workspaceWithUnappliedDependency(
		consumerBody: string[]
	): Promise<{root: string; consumer: string}> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-mock-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'locals {\n  marker = "root"\n}\n');

		const producer = path.join(root, 'producer');
		await fs.mkdir(producer);
		await fs.writeFile(
			path.join(producer, 'terragrunt.hcl'),
			'include "root" {\n  path = find_in_parent_folders("terragrunt.hcl")\n}\n'
		);
		await fs.writeFile(path.join(producer, 'main.tf'), 'output "answer" {\n  value = "real"\n}\n');

		const consumer = path.join(root, 'consumer');
		await fs.mkdir(consumer);
		await fs.writeFile(path.join(consumer, 'main.tf'), 'variable "seen" {\n  type = string\n  default = ""\n}\n');
		await fs.writeFile(path.join(consumer, 'terragrunt.hcl'), consumerBody.join('\n'));
		return {root, consumer};
	}

	const dependencyBlock = (mock: string[], allowed?: string) => [
		'include "root" {',
		'  path = find_in_parent_folders("terragrunt.hcl")',
		'}',
		'',
		'dependency "producer" {',
		'  config_path = "../producer"',
		'',
		...mock,
		...(allowed === undefined ? [] : [`  mock_outputs_allowed_terraform_commands = ${allowed}`]),
		'}',
		'',
		'inputs = {',
		'  seen = dependency.producer.outputs.answer',
		'}'
	];

	it('uses mock_outputs when the dependency has never been applied', async () => {
		// The failure this is for, seen on a real estate: `destroy --all` on a
		// workspace whose Kubernetes steps were never stood up stopped at the
		// first unit in reverse order with
		//   Missing attribute "kube_inventory_file_path" on "kube_planning_step"
		// having destroyed nothing. The unit it could not read held zero
		// resources: there was nothing to destroy and no way to say so.
		//
		// Terragrunt answers that with mock_outputs, and tghclp implemented
		// none of it -- the attributes parsed and were then ignored, so writing
		// them into the workspace changed nothing at all.
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(
			dependencyBlock(['  mock_outputs = {', '    answer = "invented"', '  }'], '["destroy", "validate"]')
		);

		const result = spawnSync(
			process.execPath, [cli, 'destroy', '--working-dir', made.consumer, '-auto-approve'],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(output).to.not.contain('Missing attribute "answer"');
		expect(output).to.not.contain('has no outputs to read');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('refuses a mock the running command is not allowed to see', async () => {
		// The half that matters more. A mock is an invented value, and letting
		// an apply see one writes it to real infrastructure.
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(
			dependencyBlock(['  mock_outputs = {', '    answer = "invented"', '  }'], '["destroy"]')
		);

		const result = spawnSync(
			process.execPath, [cli, 'apply', '--working-dir', made.consumer, '-auto-approve'],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(result.status).to.not.equal(0);
		expect(output).to.contain('mock_outputs are allowed only for');
		expect(output).to.contain('not apply');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	// An executable that answers `output -json` as for a dependency that was never applied, and otherwise prints the
	// command it ran with the input the unit passed it, so a run shows which value reached OpenTofu.
	async function unappliedTfStub(root: string): Promise<string> {
		const stub = path.join(root, 'tf-stub');
		await fs.writeFile(stub, [
			'#!/bin/sh',
			'if [ "$1" = output ]; then echo "{}"; exit 0; fi',
			'echo "$1 seen=$TF_VAR_seen"'
		].join('\n'), {mode: 0o755});
		return stub;
	}

	for (const [allowed, how] of [[undefined, 'are left out'], ['[]', 'are an empty list']] as const) {
		it(`uses mock_outputs for every command when the allowed commands ${how}`, async () => {
			// Terragrunt reads an absent or empty mock_outputs_allowed_terraform_commands as every command: validate,
			// render and each command run see the mocks of a dependency that was never applied.
			const cli = path.resolve('dist/cli.cjs');
			const made = await workspaceWithUnappliedDependency(
				dependencyBlock(['  mock_outputs = {', '    answer = "invented"', '  }'], allowed)
			);
			const stub = await unappliedTfStub(made.root);
			const env = {...process.env, TG_TF_PATH: stub};

			const validate = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.consumer],
				{cwd: made.consumer, encoding: 'utf8', env});
			expect(validate.status).to.equal(0, `${validate.stdout}${validate.stderr}`);

			const render = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
				{cwd: made.consumer, encoding: 'utf8', env});
			expect(render.status).to.equal(0, render.stderr);
			expect(JSON.parse(render.stdout).inputs.seen).to.equal('invented');

			for (const command of ['plan', 'apply', 'destroy']) {
				const run = spawnSync(process.execPath, [cli, 'run', '--tf-path', stub, '--working-dir', made.consumer, command],
					{cwd: made.consumer, encoding: 'utf8', env});
				expect(run.status).to.equal(0, run.stderr);
				expect(run.stdout).to.equal(`${command} seen=invented\n`);
			}
			await fs.rm(made.root, {recursive: true, force: true});
		});
	}

	it('refuses a mock that reads a dependency', async () => {
		// A mock stands in for a unit that has not been applied, so it cannot
		// read one: Terragrunt evaluates dependency blocks before any outputs
		// exist, and refuses the read rather than letting it become something
		// else.
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(
			dependencyBlock(
				['  mock_outputs = {', '    answer = dependency.producer.outputs.answer', '  }'],
				'["destroy"]'
			)
		);

		const result = spawnSync(
			process.execPath, [cli, 'destroy', '--working-dir', made.consumer, '-auto-approve'],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(result.status).to.not.equal(0);
		expect(output).to.contain('dependency "producer" reads dependency.producer: a dependency block cannot read dependency outputs');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('never lets a mock shadow an output the dependency really has', async () => {
		// A dependency that HAS been applied wins. Mocks fill gaps; they do not
		// override. The reverse would be a stale mock quietly replacing a real
		// value for as long as nobody compared the two.
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-mockreal-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'locals {\n  marker = "root"\n}\n');

		const producer = path.join(root, 'producer');
		await fs.mkdir(producer);
		await fs.writeFile(
			path.join(producer, 'terragrunt.hcl'),
			'include "root" {\n  path = find_in_parent_folders("terragrunt.hcl")\n}\n'
		);
		await fs.writeFile(path.join(producer, 'main.tf'), 'output "answer" {\n  value = "real"\n}\n');
		const tofu = spawnSync('tofu', ['init', '-input=false'], {cwd: producer, encoding: 'utf8'});
		if (tofu.error) { await fs.rm(root, {recursive: true, force: true}); return; }  // no tofu here
		spawnSync('tofu', ['apply', '-auto-approve'], {cwd: producer, encoding: 'utf8'});

		const consumer = path.join(root, 'consumer');
		await fs.mkdir(consumer);
		await fs.writeFile(path.join(consumer, 'terragrunt.hcl'), [
			'include "root" {',
			'  path = find_in_parent_folders("terragrunt.hcl")',
			'}',
			'',
			'dependency "producer" {',
			'  config_path = "../producer"',
			'',
			'  mock_outputs = {',
			'    answer = "invented"',
			'  }',
			'  mock_outputs_allowed_terraform_commands = ["init", "destroy", "validate"]',
			'}',
			'',
			'generate "seen" {',
			'  path      = "seen.tf"',
			'  if_exists = "overwrite_terragrunt"',
			'  contents  = "# ${dependency.producer.outputs.answer}"',
			'}'
		].join('\n'));

		spawnSync(
			process.execPath, [cli, 'init', '--working-dir', consumer],
			{cwd: consumer, encoding: 'utf8'}
		);
		// The applied value, even though this command is on the allowed list
		// and the mock defines the same name.
		const generated = await fs.readFile(path.join(consumer, 'seen.tf'), 'utf8');
		expect(generated).to.contain('real');
		expect(generated).to.not.contain('invented');

		await fs.rm(root, {recursive: true, force: true});
	});

	it('prints known inputs and reports an unapplied dependency as incomplete', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock([]);
		body.splice(body.length - 1, 0, '  stable = "known"');
		const made = await workspaceWithUnappliedDependency(body);

		const result = spawnSync(
			process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		expect(result.status).to.equal(2, result.stderr);
		const rendered = JSON.parse(result.stdout);
		expect(rendered.inputs.stable).to.equal('known');
		expect(rendered.inputs).to.not.have.property('seen');
		expect(result.stderr).to.contain('unresolved inputs.seen');
		expect(result.stderr).to.contain('no output "answer"');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('refuses to render a local that aliases a dependency\'s outputs, as Terragrunt does', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock([]);
		body.splice(body.indexOf('inputs = {'), 0,
			'locals {',
			'  outputs = dependency.producer.outputs',
			'}');
		body[body.indexOf('  seen = dependency.producer.outputs.answer')] = '  seen = local.outputs.answer';
		const made = await workspaceWithUnappliedDependency(body);
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(1, result.stderr);
		expect(result.stdout).to.equal('');
		expect(result.stderr).to.contain('Locals can only reference these variables: local, include, feature, values. This expression references "dependency".');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('does not convert an unavailable output into a try fallback', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock([]);
		body[body.indexOf('  seen = dependency.producer.outputs.answer')] =
			'  seen = try(dependency.producer.outputs.answer, "fallback")';
		const made = await workspaceWithUnappliedDependency(body);
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(2, result.stderr);
		expect(JSON.parse(result.stdout).inputs).to.not.have.property('seen');
		expect(result.stderr).to.contain('unresolved inputs.seen');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	async function workspaceWithSops(unit: string[]): Promise<{root: string; env: NodeJS.ProcessEnv}> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-sops-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'good.sops.yaml'), 'token: decrypted\n');
		await fs.writeFile(path.join(root, 'bad.sops.yaml'), 'token: ENC[...]\n');
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), unit.join('\n'));
		const bin = path.join(root, 'bin');
		await fs.mkdir(bin);
		await fs.writeFile(path.join(bin, 'sops'), [
			'#!/bin/sh',
			'case "$2" in',
			'  *bad*) echo "Failed to get the data key required to decrypt the SOPS file." >&2; exit 1 ;;',
			'esac',
			'cat "$2"'
		].join('\n'), {mode: 0o755});
		return {root, env: {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`}};
	}

	it('renders without the fields that read a file sops cannot decrypt', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithSops([
			'locals {',
			'  good = yamldecode(sops_decrypt_file("${get_terragrunt_dir()}/good.sops.yaml"))',
			'  bad  = yamldecode(sops_decrypt_file("${get_terragrunt_dir()}/bad.sops.yaml"))',
			'}',
			'inputs = {',
			'  good     = local.good.token',
			'  bad      = local.bad.token',
			'  fallback = try(local.bad.token, "fallback")',
			'}'
		]);
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.root],
			{cwd: made.root, encoding: 'utf8', env: made.env});
		expect(result.status).to.equal(2, result.stderr);
		const rendered = JSON.parse(result.stdout);
		expect(rendered.inputs).to.deep.equal({good: 'decrypted'});
		expect(rendered.locals).to.deep.equal({good: {token: 'decrypted'}});
		expect(result.stderr).to.contain('unresolved locals.bad');
		expect(result.stderr).to.contain('unresolved inputs.bad');
		expect(result.stderr).to.contain('unresolved inputs.fallback');
		expect(result.stderr).to.contain('Failed to get the data key');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('still refuses to plan a unit that reads a file sops cannot decrypt', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithSops([
			'inputs = {',
			'  bad = yamldecode(sops_decrypt_file("${get_terragrunt_dir()}/bad.sops.yaml")).token',
			'}'
		]);
		const result = spawnSync(process.execPath, [cli, 'plan', '--working-dir', made.root],
			{cwd: made.root, encoding: 'utf8', env: made.env});
		expect(result.status).to.equal(1);
		expect(result.stderr).to.contain('Failed to get the data key');
		expect(result.stderr).to.not.contain('unresolved');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('validates without reading a dependency\'s outputs, as Terragrunt does, while a run still reads them', async () => {
		// Terragrunt's `hcl validate` never runs `output`: a dependency's outputs are the mocks validate may see,
		// or unknown, so a fresh checkout with no providers installed validates. Running a command still reads them.
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(dependencyBlock([]));
		const env = {...process.env, TG_TF_PATH: path.join(made.root, 'no-such-binary')};

		const validate = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env});
		expect(validate.status).to.equal(0, validate.stderr);
		expect(validate.stdout).to.equal('');
		expect(validate.stderr).to.equal('');

		const plan = spawnSync(process.execPath, [cli, 'plan', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env});
		expect(plan.status).to.not.equal(0);
		expect(`${plan.stdout}${plan.stderr}`).to.contain('no-such-binary');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('validates with the mocks a dependency allows validate to see, as Terragrunt does', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock(['  mock_outputs = {', '    answer = { a = 1 }', '  }'], '["validate"]');
		body[body.indexOf('  seen = dependency.producer.outputs.answer')] = '  seen = dependency.producer.outputs.answer.b';
		const made = await workspaceWithUnappliedDependency(body);
		const env = {...process.env, TG_TF_PATH: path.join(made.root, 'no-such-binary')};
		const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env});
		expect(result.status).to.equal(1, result.stderr);
		expect(result.stderr).to.contain('Missing attribute "b"');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('fails validation on a sops file it cannot decrypt, as Terragrunt does', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithSops([
			'locals {',
			'  secrets = yamldecode(sops_decrypt_file("${get_terragrunt_dir()}/locked.sops.yaml"))',
			'}',
			'inputs = {',
			'  token = local.secrets.token',
			'}'
		]);
		await fs.writeFile(path.join(made.root, 'locked.sops.yaml'),
			'token: ENC[AES256_GCM,data:abc,type:str]\nsops:\n  version: 3.9.0\n');
		await fs.writeFile(path.join(made.root, 'bin', 'sops'),
			'#!/bin/sh\necho "Failed to get the data key required to decrypt the SOPS file." >&2\nexit 1\n', {mode: 0o755});

		const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.root],
			{cwd: made.root, encoding: 'utf8', env: made.env});
		expect(result.status).to.equal(1, result.stderr);
		expect(result.stderr).to.contain('Failed to get the data key');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	/**
	 * A workspace whose unit reads `locked.sops.yaml`, which the `sops` on its PATH cannot decrypt, as in CI with no
	 * key.
	 */
	async function workspaceWithLockedSops(unit: string[]): Promise<{root: string; env: NodeJS.ProcessEnv}> {
		const made = await workspaceWithSops([
			'locals {',
			'  secrets = yamldecode(sops_decrypt_file("${get_terragrunt_dir()}/locked.sops.yaml"))',
			'}',
			...unit
		]);
		await fs.writeFile(path.join(made.root, 'locked.sops.yaml'),
			'token: ENC[AES256_GCM,data:abc,type:str]\nport: ENC[AES256_GCM,data:def,type:int]\nsops:\n  version: 3.9.0\n');
		await fs.writeFile(path.join(made.root, 'bin', 'sops'),
			'#!/bin/sh\necho "Failed to get the data key required to decrypt the SOPS file." >&2\nexit 1\n', {mode: 0o755});
		return made;
	}

	it('validates with --offline a unit that reads a sops file it cannot decrypt, not checking what is computed from it', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithLockedSops([
			'inputs = {',
			'  token = local.secrets.token',
			'  url   = "https://${local.secrets.token}@example.com"',
			'  port  = tonumber(local.secrets.port) + 1',
			'  set   = local.secrets.token != ""',
			'}'
		]);
		const validate = (offline: boolean) => spawnSync(process.execPath,
			[cli, 'hcl', 'validate', ...(offline ? ['--offline'] : []), '--working-dir', made.root],
			{cwd: made.root, encoding: 'utf8', env: made.env});

		const online = validate(false);
		expect(online.status).to.equal(1, online.stderr);
		expect(online.stderr).to.contain('Failed to get the data key');

		const offline = validate(true);
		expect(offline.status).to.equal(0, offline.stderr);
		expect(offline.stdout).to.equal('');
		expect(offline.stderr).to.equal('');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('still reports with --offline a key the sops file does not have, and a fault beside a secret', async () => {
		const cli = path.resolve('dist/cli.cjs');
		for (const [field, fault] of [
			['local.secrets.nope', 'nope'],
			['"${local.secrets.token}-${local.missing}"', 'Undefined local value "missing"']
		]) {
			const made = await workspaceWithLockedSops(['inputs = {', `  seen = ${field}`, '}']);
			const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--offline', '--working-dir', made.root],
				{cwd: made.root, encoding: 'utf8', env: made.env});
			expect(result.status).to.equal(1, `${field}: ${result.stderr}`);
			expect(result.stderr).to.contain(fault);
			await fs.rm(made.root, {recursive: true, force: true});
		}
	});

	it('never runs a command with a secret it could not decrypt when validating with --offline', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithLockedSops([
			'inputs = {',
			'  given    = run_cmd("sh", "-c", "echo given >> ran", local.secrets.token)',
			'  embedded = run_cmd("sh", "-c", "echo embedded >> ran; echo ${local.secrets.token}")',
			'  plain    = run_cmd("sh", "-c", "echo plain >> ran")',
			'}'
		]);
		const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--offline', '--working-dir', made.root],
			{cwd: made.root, encoding: 'utf8', env: made.env});
		expect(result.status).to.equal(0, result.stderr);
		expect(await fs.readFile(path.join(made.root, 'ran'), 'utf8')).to.equal('plain\n');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('reports a fault written beside a dependency output when validating', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock([]);
		body[body.indexOf('  seen = dependency.producer.outputs.answer')] = '  seen = "${dependency.producer.outputs.answer}-${local.missing}"';
		const made = await workspaceWithUnappliedDependency(body);
		const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(1, result.stderr);
		expect(result.stderr).to.contain('Undefined local value "missing"');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('still reports a fault in the configuration of a unit with an unapplied dependency', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency([
			'locals {',
			'  name = local.missing',
			'}',
			'inputs = {',
			'  seen = local.name',
			'}'
		]);
		const result = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(1, result.stderr);
		expect(result.stderr).to.contain('missing');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('merges included inputs without reviving an unresolved value', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency([
			'include "root" { path = find_in_parent_folders("terragrunt.hcl") }',
			'inputs = { child = "known" }'
		]);
		await fs.writeFile(path.join(made.root, 'terragrunt.hcl'), [
			'dependency "producer" { config_path = "../producer" }',
			'inputs = { inherited = dependency.producer.outputs.answer, stable = "known" }'
		].join('\n'));
		const args = [cli, 'render', '--json', '--working-dir', made.consumer];
		const incomplete = spawnSync(process.execPath, args, {cwd: made.consumer, encoding: 'utf8'});
		expect(incomplete.status).to.equal(2, incomplete.stderr);
		expect(JSON.parse(incomplete.stdout).inputs).to.deep.equal({stable: 'known', child: 'known'});
		expect(incomplete.stderr).to.contain('unresolved inputs.inherited');

		await fs.writeFile(path.join(made.consumer, 'terragrunt.hcl'), [
			'include "root" { path = find_in_parent_folders("terragrunt.hcl") }',
			'inputs = { inherited = "override", child = "known" }'
		].join('\n'));
		const overridden = spawnSync(process.execPath, args, {cwd: made.consumer, encoding: 'utf8'});
		expect(overridden.status).to.equal(0, overridden.stderr);
		expect(JSON.parse(overridden.stdout).inputs).to.deep.equal({inherited: 'override', stable: 'known', child: 'known'});
		expect(overridden.stderr).to.equal('');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('refuses a generate block a unit declares again over an included one, as Terragrunt v1.2.2 does', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency([
			'include "root" { path = find_in_parent_folders("terragrunt.hcl") }',
			'generate "file" {\n  path = "x.tf"\n  if_exists = "overwrite"\n  contents = "known"\n}'
		]);
		// The included block is refused even though its contents cannot be known yet: the label is what clashes.
		await fs.writeFile(path.join(made.root, 'terragrunt.hcl'), [
			'dependency "producer" { config_path = "../producer" }',
			'generate "file" {\n  path = "x.tf"\n  if_exists = "overwrite"\n  contents = dependency.producer.outputs.answer\n}'
		].join('\n'));
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(1);
		expect(result.stderr).to.contain('Detected generate blocks with the same name: [file]');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('renders with an allowed mock when the output command cannot run, and stops a plan the mock is also allowed for', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(
			dependencyBlock(['  mock_outputs = { answer = "invented" }'], '["render", "plan"]')
		);
		const env = {...process.env, TG_TF_PATH: path.join(made.root, 'missing-tofu')};

		const result = spawnSync(
			process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env}
		);
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout).inputs.seen).to.equal('invented');
		// The mock is allowed for plan, but it stands in for outputs never produced, not for outputs that could not
		// be read.
		const plan = spawnSync(process.execPath, [cli, 'plan', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env});
		expect(plan.status).to.equal(1);
		expect(plan.stderr).to.contain('output command failed');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('names a dependency declared nowhere the unit merges as a fault', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-no-block-')));
		const cli = path.resolve('dist/cli.cjs');
		const unit = path.join(root, 'app');
		await fs.mkdir(unit);
		await fs.writeFile(path.join(root, 'root.hcl'), 'dependency "network" {\n  config_path = "../network"\n}\n');
		await fs.writeFile(path.join(unit, 'terragrunt.hcl'), 'include "root" {\n  path = "../root.hcl"\n}\n\ninputs = { id = dependency.vpc.outputs.id }\n');
		const typo = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', unit], {cwd: unit, encoding: 'utf8'});
		expect(typo.status).to.equal(1);
		expect(typo.stderr.trim()).to.equal(`No dependency "vpc" block in ${path.join(unit, 'terragrunt.hcl')} or the configurations it includes`);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reads a dependency declared in an included configuration, with config_path relative to the unit', async () => {
		// The layout Terragrunt merges dependency blocks for: shared ones in a root or _envcommon file, read by every
		// unit that includes it. config_path in the included file is resolved against the unit, as Terragrunt does.
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-inherited-')));
		const cli = path.resolve('dist/cli.cjs');
		for (const dir of ['vpc', 'app', 'bin']) await fs.mkdir(path.join(root, dir));
		await fs.writeFile(path.join(root, 'vpc', 'terragrunt.hcl'), 'inputs = {}\n');
		await fs.writeFile(path.join(root, 'root.hcl'), [
			'locals {', '  fake = "vpc-mock"', '}', '',
			'dependency "vpc" {', '  config_path = "../vpc"',
			'  mock_outputs = { id = local.fake }', '  mock_outputs_allowed_terraform_commands = ["render"]', '}'
		].join('\n'));
		await fs.writeFile(path.join(root, 'app', 'terragrunt.hcl'), 'include "root" {\n  path = "../root.hcl"\n}\n\ninputs = { vpc_id = dependency.vpc.outputs.id }\n');
		// An unapplied dependency: the output command succeeds with no outputs.
		await fs.writeFile(path.join(root, 'bin', 'tofu'), '#!/bin/sh\necho "{}"\n', {mode: 0o755});
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', path.join(root, 'app')],
			{cwd: path.join(root, 'app'), encoding: 'utf8', env: {...process.env, TG_TF_PATH: path.join(root, 'bin', 'tofu')}});
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout).inputs).to.deep.equal({vpc_id: 'vpc-mock'});
		await fs.rm(root, {recursive: true, force: true});
	});

	it('renders without the field when an output command cannot run', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(dependencyBlock([]));
		const env = {...process.env, TG_TF_PATH: path.join(made.root, 'missing-tofu')};

		const result = spawnSync(
			process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8', env}
		);
		expect(result.status).to.equal(2);
		expect(JSON.parse(result.stdout).inputs).to.not.have.property('seen');
		expect(result.stderr).to.contain('output command failed');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('uses mocks only when explicitly allowed for render', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(
			dependencyBlock(['  mock_outputs = {', '    answer = "invented"', '  }'], '["render"]')
		);

		const result = spawnSync(
			process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout).inputs.seen).to.equal('invented');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('validates a backend key the editor warns about, as Terragrunt does, and still fails on an error', async () => {
		// Terragrunt's hcl validate does not check a backend's config keys; the editor's warning about one is advice,
		// not a validation failure.
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-backend-keys-')));
		const validate = async (body: string) => {
			await fs.writeFile(path.join(root, 'terragrunt.hcl'), body);
			return spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', root], {cwd: root, encoding: 'utf8'});
		};

		const warned = await validate('remote_state {\n  backend = "s3"\n  config = {\n    bukcet = "state"\n  }\n}\n');
		expect(warned.status).to.equal(0, warned.stderr);
		expect(warned.stderr).to.equal('');

		const failed = await validate('remote_state {\n  backend = "s3"\n  bad_property = false\n  config = {}\n}\n');
		expect(failed.status).to.equal(1, failed.stderr);
		expect(failed.stderr).to.contain('bad_property');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('checks inputs against the module a unit sources with --inputs', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-inputs-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.mkdir(path.join(root, 'modules', 'app'), {recursive: true});
		await fs.writeFile(path.join(root, 'modules', 'app', 'variables.tf'), 'variable "name" {}\nvariable "size" {\n  default = 1\n}\n');
		const unitDir = path.join(root, 'live', 'app');
		await fs.mkdir(unitDir, {recursive: true});
		const unit = path.join(unitDir, 'terragrunt.hcl');
		const validate = async (inputs: string, flags: string[], env: Record<string, string> = {}, terraform = '') => {
			await fs.writeFile(unit, `terraform {\n  source = "../../modules/app"\n${terraform}}\ninputs = ${inputs}\n`);
			return spawnSync(process.execPath, [cli, 'hcl', 'validate', ...flags, '--working-dir', root], {cwd: root, encoding: 'utf8', env: {...process.env, ...env}});
		};
		const undeclared = `${unit}: HCL validation warning: Input "extra" is not declared by module ../../modules/app\n`;

		const unchecked = await validate('{\n  extra = 1\n}', []);
		expect(unchecked.status).to.equal(0, unchecked.stderr);
		expect(unchecked.stderr).to.equal('');

		const warned = await validate('{\n  name  = "app"\n  extra = 1\n}', ['--inputs']);
		expect(warned.status).to.equal(0, warned.stderr);
		expect(warned.stderr).to.equal(undeclared);

		const strict = await validate('{\n  name  = "app"\n  extra = 1\n}', ['--inputs', '--strict']);
		expect(strict.status).to.equal(1, strict.stderr);
		expect(strict.stderr).to.equal(undeclared);

		const missing = await validate('{\n  size = 2\n}', ['--inputs']);
		expect(missing.status).to.equal(1, missing.stderr);
		expect(missing.stderr).to.equal(`${unit}: HCL validation error: Missing required module inputs: name\n`);

		const json = await validate('{\n  extra = 1\n}', ['--inputs', '--json']);
		expect(json.status).to.equal(1, json.stderr);
		expect(JSON.parse(json.stdout).map((item: {severity: string; detail: string}) => [item.severity, item.detail])).to.deep.equal([
			['warning', 'Input "extra" is not declared by module ../../modules/app'],
			['error', 'Missing required module inputs: name']
		]);

		expect((await validate('{\n  name  = "app"\n  extra = 1\n}', ['--inputs', '--show-config-path'])).stdout).to.equal('');
		expect((await validate('{\n  name  = "app"\n  extra = 1\n}', ['--inputs', '--strict', '--show-config-path'])).stdout).to.equal(`${unit}\n`);

		const clean = await validate('{\n  name = "app"\n}', ['--inputs', '--strict']);
		expect(clean.status).to.equal(0, clean.stderr);
		expect(clean.stderr).to.equal('');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('counts the variables Terragrunt passes outside inputs with --inputs', async function () {
		this.timeout(20000);
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-passed-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.mkdir(path.join(root, 'modules', 'app'), {recursive: true});
		await fs.writeFile(path.join(root, 'modules', 'app', 'variables.tf'), 'variable "name" {}\n');
		const unitDir = path.join(root, 'live', 'app');
		await fs.mkdir(unitDir, {recursive: true});
		await fs.writeFile(path.join(unitDir, 'common.tfvars'), 'name = "app"\n');
		const unit = path.join(unitDir, 'terragrunt.hcl');
		const validate = async (terraform: string, env: Record<string, string> = {}, flags: string[] = []) => {
			await fs.writeFile(unit, `terraform {\n  source = "../../modules/app"\n${terraform}}\n`);
			return spawnSync(process.execPath, [cli, 'hcl', 'validate', '--inputs', '--strict', ...flags, '--working-dir', root], {cwd: root, encoding: 'utf8', env: {...process.env, ...env}});
		};
		const block = (attribute: string) => `  extra_arguments "vars" {\n    commands = ["apply"]\n    ${attribute}\n  }\n`;

		expect((await validate('')).status).to.equal(1);
		for (const [terraform, env, flags] of [
			['', {TF_VAR_name: 'app'}],
			[block('env_vars = { TF_VAR_name = "app" }')],
			[block('arguments = ["-var=name=app"]')],
			[block('arguments = ["-var-file=live/app/common.tfvars"]')],
			[block('required_var_files = ["${get_terragrunt_dir()}/common.tfvars"]')],
			[block('required_var_files = ["live/app/common.tfvars"]')],
			[block('optional_var_files = ["live/app/common.tfvars"]')],
			['', {}, ['-var=name=app']],
			['', {}, ['--var=name=app']],
			['', {}, ['-var-file=live/app/common.tfvars']],
			['', {}, ['--var-file=live/app/common.tfvars']]
		] as [string, Record<string, string>?, string[]?][]) {
			const result = await validate(terraform, env, flags);
			expect(result.status).to.equal(0, `${terraform} ${JSON.stringify(env)} ${JSON.stringify(flags)}: ${result.stderr}`);
		}

		const missingName = `${unit}: HCL validation error: Missing required module inputs: name\n`;
		for (const flags of [['-var', 'name=app'], ['--var', 'name=app'], ['-var-file', 'live/app/common.tfvars'], ['--var-file', 'live/app/common.tfvars']]) {
			const result = await validate('', {}, flags);
			expect([result.status, result.stderr], flags.join(' ')).to.deep.equal([1, missingName]);
		}

		for (const attribute of ['arguments = ["-var-file=common.tfvars"]', 'required_var_files = ["common.tfvars"]']) {
			const result = await validate(block(attribute));
			expect(result.status, attribute).to.equal(1);
			expect(result.stderr, attribute).to.contain(`var file ${path.join(root, 'common.tfvars')} could not be read`);
		}
		const optional = await validate(block('optional_var_files = ["common.tfvars"]'));
		expect([optional.status, optional.stderr]).to.deep.equal([1, missingName]);

		const quoted = await validate(block('arguments = ["-var=\'name\'=app"]'));
		expect(quoted.status).to.equal(1);
		expect(quoted.stderr).to.equal(
			`${unit}: HCL validation warning: Input "'name'" is not declared by module ../../modules/app\n`
			+ `${unit}: HCL validation error: Missing required module inputs: name\n`
		);

		await fs.copyFile(path.join(unitDir, 'common.tfvars'), path.join(unitDir, 'terraform.tfvars'));
		const automatic = await validate('');
		expect(automatic.status).to.equal(0, automatic.stderr);

		const unused = await validate('', {TF_VAR_extra: '1'});
		expect(unused.status).to.equal(1);
		expect(unused.stderr).to.equal(`${unit}: HCL validation warning: Input "extra" is not declared by module ../../modules/app\n`);
		await fs.rm(root, {recursive: true, force: true});
	});

	it('leaves out undeclared inputs only an include sets with --ignore-included-inputs', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-included-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.mkdir(path.join(root, 'modules', 'app'), {recursive: true});
		await fs.writeFile(path.join(root, 'modules', 'app', 'variables.tf'), 'variable "name" {}\n');
		await fs.writeFile(path.join(root, 'root.hcl'), 'inputs = {\n  name   = "app"\n  shared = 1\n  both   = 1\n}\n');
		const unitDir = path.join(root, 'live', 'app');
		await fs.mkdir(unitDir, {recursive: true});
		const unit = path.join(unitDir, 'terragrunt.hcl');
		await fs.writeFile(unit, 'include "root" {\n  path = find_in_parent_folders("root.hcl")\n}\nterraform {\n  source = "../../modules/app"\n}\ninputs = {\n  both = 2\n  own  = 1\n}\n');
		const validate = (flags: string[], env: Record<string, string> = {}) =>
			spawnSync(process.execPath, [cli, 'hcl', 'validate', '--inputs', ...flags, '--working-dir', root], {cwd: root, encoding: 'utf8', env: {...process.env, ...env}});
		const undeclared = (...names: string[]) => names.map(name => `${unit}: HCL validation warning: Input "${name}" is not declared by module ../../modules/app\n`).join('');

		expect(validate([]).stderr).to.equal(undeclared('both', 'own', 'shared'));
		const ignored = validate(['--ignore-included-inputs']);
		expect(ignored.status).to.equal(0, ignored.stderr);
		expect(ignored.stderr).to.equal(undeclared('both', 'own'));
		expect(validate(['--ignore-included-inputs'], {TF_VAR_shared: '1'}).stderr).to.equal(undeclared('both', 'own', 'shared'));

		const alone = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--ignore-included-inputs', '--working-dir', root], {cwd: root, encoding: 'utf8'});
		expect(alone.status).to.equal(1);
		expect(alone.stderr).to.contain('specifying --ignore-included-inputs without --inputs is invalid');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('fails --inputs on a module it cannot read, and refuses --strict without it', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-unread-')));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'terraform {\n  source = "./missing"\n}\n');
		const validate = (...flags: string[]) =>
			spawnSync(process.execPath, [cli, 'hcl', 'validate', ...flags, '--working-dir', root], {cwd: root, encoding: 'utf8'});

		expect(validate().status).to.equal(0);
		const unread = validate('--inputs');
		expect(unread.status).to.equal(1);
		expect(unread.stderr).to.equal(`${path.join(root, 'terragrunt.hcl')}: HCL validation error: Local module source not found: ${path.join(root, 'missing')}\n`);

		const strict = validate('--strict');
		expect(strict.status).to.equal(1);
		expect(strict.stderr).to.contain('specifying --strict without --inputs is invalid');
		await fs.rm(root, {recursive: true, force: true});
	});

	it('does not borrow validate mocks or misreport the render command', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock(['  mock_outputs = {', '    answer = "invented"', '  }'], '["validate"]');
		body.splice(body.length - 1, 0, '  command = get_terraform_command()');
		const made = await workspaceWithUnappliedDependency(body);
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(2, result.stderr);
		const rendered = JSON.parse(result.stdout);
		expect(rendered.inputs.command).to.equal('render');
		expect(rendered.inputs).to.not.have.property('seen');
		expect(result.stderr).to.contain('no output "answer"');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('rejects an invalid dependency block instead of reporting an incomplete render', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const body = dependencyBlock([]).filter(line => !line.includes('config_path'));
		const made = await workspaceWithUnappliedDependency(body);
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(1);
		expect(result.stdout).to.equal('');
		expect(result.stderr).to.contain('missing config_path');
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('still refuses to run a unit whose dependency has no outputs', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency(dependencyBlock([]));

		const result = spawnSync(
			process.execPath, [cli, 'apply', '--working-dir', made.consumer, '-auto-approve'],
			{cwd: made.consumer, encoding: 'utf8'}
		);
		expect(result.status).to.not.equal(0);
		await fs.rm(made.root, {recursive: true, force: true});
	});

	it('passes the inputs block to OpenTofu, which is what inputs is for', async () => {
		// Terragrunt evaluates `inputs` and exports each entry as TF_VAR_<name>.
		// That is how a unit receives what its configuration computed -- a
		// dependency's outputs, a value from a plan file. Evaluating the block
		// and then not passing it left every variable without a default unset,
		// so OpenTofu stopped and asked for it: "No value for required
		// variable", on a configuration that plainly supplied one.
		//
		// Checked against terragrunt 0.67.1, which prints the same value.
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-inputs-')));
		await fs.mkdir(path.join(root, '.git'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl'), 'locals {\n  x = 1\n}\n');
		const unit = path.join(root, 'unit');
		await fs.mkdir(unit);
		await fs.writeFile(path.join(unit, 'terragrunt.hcl'), [
			'include "root" {',
			'  path = find_in_parent_folders("terragrunt.hcl")',
			'}',
			'',
			'inputs = {',
			'  greeting = "hello-from-inputs"',
			'  numbers  = [1, 2, 3]',
			'}'
		].join('\n'));
		await fs.writeFile(path.join(unit, 'main.tf'), [
			'variable "greeting" { type = string }',
			'variable "numbers" { type = list(number) }',
			'output "seen" { value = var.greeting }',
			'output "count" { value = length(var.numbers) }'
		].join('\n'));

		const init = spawnSync('tofu', ['init', '-input=false'], {cwd: unit, encoding: 'utf8'});
		if (init.error) { await fs.rm(root, {recursive: true, force: true}); return; }  // no tofu here

		const result = spawnSync(
			process.execPath, [cli, 'apply', '-auto-approve', '--working-dir', unit],
			{cwd: unit, encoding: 'utf8'}
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(output).to.not.contain('No value for required variable');
		expect(output).to.contain('hello-from-inputs');
		// A list has to arrive as JSON, or OpenTofu rejects the type.
		expect(output).to.contain('count = 3');

		await fs.rm(root, {recursive: true, force: true});
	});
});

describe('CLI on a dependencies path that is not a directory', function () {
	// Each case is a process of its own.
	this.timeout(60000);
	const cli = path.resolve('dist/cli.cjs');
	const missing = (entries: string[]): string => `Found paths in the 'dependencies' block that do not exist: [${entries.join(' ')}]`;
	let root: string;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-dependencies-')));
	});

	afterEach(async () => {
		await fs.rm(root, {recursive: true, force: true});
	});

	it('fails render and a run with Terragrunt v1.2.2\'s message, naming each path that is not a directory', async () => {
		const unit = path.join(root, 'unit');
		await fs.mkdir(path.join(unit, 'present'), {recursive: true});
		await fs.writeFile(path.join(unit, 'afile'), '');
		await fs.symlink('gone', path.join(unit, 'dangling'));
		await fs.symlink('present', path.join(unit, 'linked'));
		await fs.writeFile(path.join(unit, 'terragrunt.hcl'), [
			'dependencies {',
			'  paths = ["../nope", "present", "./missing/", "afile", "dangling", "linked", "/nonexistent-tghclp/x/../y", "../nope"]',
			'}',
			''
		].join('\n'));
		await fs.writeFile(path.join(root, 'tofu'), `#!/bin/sh\ntouch "${path.join(root, 'ran')}"\n`, {mode: 0o755});
		// What Terragrunt v1.2.2 reports for the same unit: a path that is relative to the unit, cleaned, an absolute
		// one as written, each in the order and as often as it is written. A file and a dangling link are not
		// directories; a link to a directory is one.
		const expected = missing([
			`../nope (${path.join(root, 'nope')})`,
			`./missing/ (${path.join(unit, 'missing')})`,
			`afile (${path.join(unit, 'afile')})`,
			`dangling (${path.join(unit, 'dangling')})`,
			'/nonexistent-tghclp/x/../y (/nonexistent-tghclp/x/../y)',
			`../nope (${path.join(root, 'nope')})`
		]);
		for (const args of [['render'], ['render', '--json'], ['plan', '--tf-path', path.join(root, 'tofu')]]) {
			const result = spawnSync(process.execPath, [cli, ...args, '--working-dir', unit], {cwd: unit, encoding: 'utf8'});
			expect(result.status, args.join(' ')).to.equal(1);
			expect(result.stdout, args.join(' ')).to.equal('');
			expect(result.stderr.trim(), args.join(' ')).to.equal(expected);
		}
		// The run stops before it runs anything.
		expect(fsSync.existsSync(path.join(root, 'ran'))).to.equal(false);
	});

	it('resolves an included file\'s paths against the unit, a read configuration\'s against its own folder, and a JSON configuration\'s', async () => {
		for (const dir of ['inc', 'nomerge', 'rtc', 'other', 'json']) await fs.mkdir(path.join(root, dir));
		await fs.writeFile(path.join(root, 'root.hcl'), 'dependencies {\n  paths = ["nope"]\n}\n');
		await fs.writeFile(path.join(root, 'inc', 'terragrunt.hcl'), 'include "root" {\n  path = "../root.hcl"\n}\n');
		await fs.writeFile(path.join(root, 'nomerge', 'terragrunt.hcl'), 'include "root" {\n  path           = "../root.hcl"\n  merge_strategy = "no_merge"\n}\n');
		await fs.writeFile(path.join(root, 'other', 'terragrunt.hcl'), 'dependencies {\n  paths = ["../nope"]\n}\n');
		await fs.writeFile(path.join(root, 'rtc', 'terragrunt.hcl'), 'locals {\n  other = read_terragrunt_config("../other/terragrunt.hcl")\n}\n');
		await fs.writeFile(path.join(root, 'json', 'terragrunt.hcl.json'), '{"dependencies": {"paths": ["../nope"]}}');
		const render = (dir: string, ...args: string[]) => spawnSync(process.execPath, [cli, 'render', ...args, '--working-dir', path.join(root, dir)], {cwd: path.join(root, dir), encoding: 'utf8'});
		// What Terragrunt v1.2.2 does with the same files.
		for (const args of [[], ['--json']]) {
			const included = render('inc', ...args);
			expect(included.status).to.equal(1);
			expect(included.stderr.trim()).to.equal(missing([`nope (${path.join(root, 'inc', 'nope')})`]));
			// A configuration included without merging is not converted, and nothing in it is checked.
			const unmerged = render('nomerge', ...args);
			expect(unmerged.status).to.equal(0, unmerged.stderr);
			const json = render('json', ...args);
			expect(json.status).to.equal(1);
			expect(json.stderr.trim()).to.equal(missing([`../nope (${path.join(root, 'nope')})`]));
		}
		const read = render('rtc');
		expect(read.status).to.equal(1);
		expect(read.stderr).to.contain(missing([`../nope (${path.join(root, 'nope')})`]));
	});

	it('resolves a path through a link by its name, as Terragrunt v1.2.2 does, not by where the link leads', async () => {
		// link/../x is x beside the link, whatever folder the link leads into.
		for (const unit of ['fails', 'passes']) {
			await fs.mkdir(path.join(root, unit, 'nested', 'inner'), {recursive: true});
			await fs.symlink(path.join('nested', 'inner'), path.join(root, unit, 'link'));
			await fs.writeFile(path.join(root, unit, 'terragrunt.hcl'), 'dependencies {\n  paths = ["link/../x"]\n}\n');
		}
		await fs.mkdir(path.join(root, 'fails', 'nested', 'x'));
		await fs.mkdir(path.join(root, 'passes', 'x'));
		const render = (unit: string) => spawnSync(process.execPath, [cli, 'render', '--working-dir', path.join(root, unit)], {cwd: path.join(root, unit), encoding: 'utf8'});
		const fails = render('fails');
		expect(fails.status).to.equal(1);
		expect(fails.stderr.trim()).to.equal(missing([`link/../x (${path.join(root, 'fails', 'x')})`]));
		const passes = render('passes');
		expect(passes.status).to.equal(0, passes.stderr);
		expect(passes.stdout).to.equal('dependencies {\n  paths = ["link/../x"]\n}\n');
	});

	it('validates as Terragrunt v1.2.2 does: a diagnostic at each missing path the unit spells out, else the error', async () => {
		for (const dir of ['unit/b', 'inc', 'computed']) await fs.mkdir(path.join(root, dir), {recursive: true});
		await fs.writeFile(path.join(root, 'unit', 'terragrunt.hcl'), 'locals {\n  x = 1\n}\ndependencies {\n  paths = ["a", "b",\n    "./c/", "a"]\n}\n');
		await fs.writeFile(path.join(root, 'root.hcl'), 'dependencies {\n  paths = ["nope"]\n}\n');
		await fs.writeFile(path.join(root, 'inc', 'terragrunt.hcl'), 'include "root" {\n  path = "../root.hcl"\n}\n');
		await fs.writeFile(path.join(root, 'computed', 'terragrunt.hcl'), 'locals {\n  d = "nope2"\n}\ndependencies {\n  paths = ["nope1", local.d]\n}\n');
		const validate = (dir: string) => spawnSync(process.execPath, [cli, 'hcl', 'validate', '--json', '--working-dir', path.join(root, dir)], {cwd: path.join(root, dir), encoding: 'utf8'});
		// What Terragrunt v1.2.2 reports for the same files, but for the source snippet it adds to each diagnostic.
		const at = (line: number, column: number, byte: number, length: number) => ({
			range: {
				filename: path.join(root, 'unit', 'terragrunt.hcl'),
				start: {line, column, byte},
				end: {line, column: column + length, byte: byte + length}
			},
			summary: 'Missing dependency',
			detail: 'This directory does not exist.',
			severity: 'error'
		});
		const spelled = validate('unit');
		expect(spelled.status).to.equal(1, spelled.stderr);
		expect(JSON.parse(spelled.stdout)).to.deep.equal([at(5, 12, 45, 3), at(6, 5, 59, 6), at(6, 13, 67, 3)]);
		// A path the unit does not spell out, from an include or computed, leaves the error as it is.
		const included = validate('inc');
		expect(included.status).to.equal(1);
		expect(included.stdout).to.equal('');
		expect(included.stderr.trim()).to.equal(missing([`nope (${path.join(root, 'inc', 'nope')})`]));
		const computed = validate('computed');
		expect(computed.status).to.equal(1);
		expect(computed.stdout).to.equal('');
		expect(computed.stderr.trim()).to.equal(missing([`nope1 (${path.join(root, 'computed', 'nope1')})`, `nope2 (${path.join(root, 'computed', 'nope2')})`]));
	});
});

describe('CLI dependency graph', function () {
	this.timeout(20000);

	// Two units that both depend on a third produce a diamond. The tree is
	// walked per path rather than per node, so `base` is reached twice and
	// used to be declared twice with its edges repeated; a unit whose
	// directory resolved to its parent's config also emitted an edge to
	// itself. A graph is a set of nodes and edges, so neither may appear
	// more than once and none may point at itself.
	it('declares each unit once and never draws an edge to itself', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-dag-')));
		for (const unit of ['base', 'left', 'right', 'top']) {
			await fs.mkdir(path.join(root, unit), {recursive: true});
		}
		await fs.writeFile(path.join(root, 'base', 'terragrunt.hcl'), 'inputs = {}\n');
		for (const unit of ['left', 'right']) {
			await fs.writeFile(
				path.join(root, unit, 'terragrunt.hcl'),
				'dependency "base" {\n  config_path = "../base"\n}\n\ninputs = {}\n'
			);
		}
		await fs.writeFile(
			path.join(root, 'top', 'terragrunt.hcl'),
			'dependency "left" {\n  config_path = "../left"\n}\n\n' +
			'dependency "right" {\n  config_path = "../right"\n}\n\ninputs = {}\n'
		);

		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'dag', 'graph', '--working-dir', root], {encoding: 'utf8'});
		expect(result.status, result.stderr).to.equal(0);
		// Each unit is declared once, with each of its edges once, and the diamond is still described.
		expect(result.stdout).to.equal(
			'digraph {\n' +
			'\t"base" ;\n' +
			'\t"left" ;\n' +
			'\t"left" -> "base";\n' +
			'\t"right" ;\n' +
			'\t"right" -> "base";\n' +
			'\t"top" ;\n' +
			'\t"top" -> "left";\n' +
			'\t"top" -> "right";\n' +
			'}\n'
		);

		await fs.rm(root, {recursive: true, force: true});
	});
});

describe('mapLimited', function () {
	it('runs no more than the limit at once and keeps the order of the items', async () => {
		let running = 0;
		let most = 0;
		const items = Array.from({length: 20}, (_, index) => index);
		const results = await mapLimited(items, 3, async item => {
			running++;
			most = Math.max(most, running);
			await new Promise(resolve => setTimeout(resolve, (item * 7) % 5));
			running--;
			return item * 2;
		});
		expect(most).to.equal(3);
		expect(results).to.deep.equal(items.map(item => item * 2));
	});

	it('returns nothing for no items', async () => {
		expect(await mapLimited([], 4, async item => item)).to.deep.equal([]);
	});

	it('hands each result over as soon as it is ready', async () => {
		const seen: Array<[number, number]> = [];
		await mapLimited([30, 0, 10], 3, async delay => {
			await new Promise(resolve => setTimeout(resolve, delay));
			return delay;
		}, (result, index) => seen.push([result, index]));
		expect(seen).to.deep.equal([[0, 1], [10, 2], [30, 0]]);
	});
});

describe('CLI hcl validate output order', function () {
	this.timeout(20000);

	it('validates every file it can read, then reports each one it cannot, in text and in JSON', async function () {
		if (process.getuid?.() === 0) this.skip();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-order-'));
		for (const unit of ['a', 'b', 'c', 'd']) {
			await fs.mkdir(path.join(root, unit));
			await fs.writeFile(path.join(root, unit, 'terragrunt.hcl'), `inputs = {\n  name = local.${unit}\n}\n`);
		}
		const unreadable = ['b', 'd'].map(unit => path.join(root, unit, 'terragrunt.hcl'));
		for (const file of unreadable) await fs.chmod(file, 0o000);

		const cli = path.resolve('dist/cli.cjs');
		const text = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', root], {encoding: 'utf8'});
		const json = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--json', '--working-dir', root], {encoding: 'utf8'});
		for (const file of unreadable) await fs.chmod(file, 0o644);
		await fs.rm(root, {recursive: true, force: true});

		const readErrors = unreadable.map(file => `EACCES: permission denied, open '${file}'`);
		expect(text.status, text.stderr).to.equal(1);
		expect(text.stderr.trim().split('\n')).to.deep.equal([
			`${path.join(root, 'a', 'terragrunt.hcl')}: HCL validation error: Undefined local value "a"`,
			`${path.join(root, 'c', 'terragrunt.hcl')}: HCL validation error: Undefined local value "c"`,
			...readErrors
		]);

		expect(json.status, json.stderr).to.equal(1);
		expect(JSON.parse(json.stdout).map((item: {range: {filename: string}}) => item.range.filename)).to.deep.equal(
			['a', 'c'].map(unit => path.join(root, unit, 'terragrunt.hcl'))
		);
		expect(json.stderr.trim().split('\n')).to.deep.equal(readErrors);
	});
});

describe('inOrder', function () {
	it('emits each result once every result before it has been emitted', () => {
		const emitted: string[] = [];
		const add = inOrder<string>(result => emitted.push(result));
		add('c', 2);
		expect(emitted).to.deep.equal([]);
		add('a', 0);
		expect(emitted).to.deep.equal(['a']);
		add('b', 1);
		expect(emitted).to.deep.equal(['a', 'b', 'c']);
	});
});
