import {expect} from 'chai';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {discoverConfigs} from '../src/cli';
import {parseArgs} from '../src/cli';
import {stackGenerate} from '../src/cli';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:http';

/** A position in a validate finding's range, one-based. */
interface FindingPosition {
	line: number;
	column: number;
}

/**
 * A finding of `hcl validate --json` as its file, where it starts and ends, and what it says.
 *
 * @param finding the finding.
 * @returns the file, the start and end as `line:column`, and the detail.
 */
function findingAt(finding: {range: {filename: string; start: FindingPosition; end: FindingPosition}; detail: string}): string[] {
	const at = (position: FindingPosition) => `${position.line}:${position.column}`;
	return [finding.range.filename, at(finding.range.start), at(finding.range.end), finding.detail];
}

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

	it('renders JSON configuration without dropping the authored structure', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-render-json-'));
		await fs.writeFile(path.join(root, 'terragrunt.hcl.json'), JSON.stringify({inputs: {region: 'eu-west-1'}, terraform: {source: './module'}}));
		const cli = path.resolve('dist/cli.cjs');
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', root, '--config', 'terragrunt.hcl.json'], {encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout)).to.deep.equal({inputs: {region: 'eu-west-1'}, terraform: {source: './module'}});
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

	it('reports each fault found when validating where it is written, in the file the unit includes', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-located-')));
		await fs.mkdir(path.join(root, '.git'));
		const parent = path.join(root, 'parent.hcl');
		await fs.writeFile(parent, [
			'locals {',
			'  rules = { public = "open" }',
			'}',
			'inputs = {',
			'  region = local.nope',
			'  zone   = local.missing',
			'  rule   = local.rules.plian',
			'  deep   = local.rules.public.x.y',
			'}',
			''
		].join('\n'));
		const unitDir = path.join(root, 'live', 'app');
		await fs.mkdir(unitDir, {recursive: true});
		await fs.writeFile(path.join(unitDir, 'terragrunt.hcl'), 'include "root" {\n  path = find_in_parent_folders("parent.hcl")\n}\n');

		const json = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--json', '--working-dir', root], {cwd: root, encoding: 'utf8'});
		expect(json.status).to.equal(1, json.stderr);
		expect(JSON.parse(json.stdout).map(findingAt)).to.deep.equal([
			[parent, '5:17', '5:22', 'Undefined local value "nope"'],
			[parent, '6:17', '6:25', 'Undefined local value "missing"'],
			[parent, '7:23', '7:29', 'Missing attribute "plian" on "rules"'],
			[parent, '8:30', '8:32', 'Cannot access "x" on value of type string']
		]);

		const text = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--working-dir', root], {cwd: root, encoding: 'utf8'});
		expect(text.stderr).to.equal([
			`${parent}: HCL validation error: Undefined local value "nope"`,
			`${parent}: HCL validation error: Undefined local value "missing"`,
			`${parent}: HCL validation error: Missing attribute "plian" on "rules"`,
			`${parent}: HCL validation error: Cannot access "x" on value of type string`,
			''
		].join('\n'));
		await fs.rm(root, {recursive: true, force: true});
	});

	it('reports an undefined local read inside a locals block over the whole reference, and a missing attribute there at its step', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-validate-located-')));
		await fs.mkdir(path.join(root, '.git'));
		const unit = path.join(root, 'terragrunt.hcl');
		await fs.writeFile(unit, [
			'locals {',
			'  rules = { public = "open" }',
			'  a = local.missing_01.x',
			'  b = local.rules.plian',
			'}',
			''
		].join('\n'));

		const json = spawnSync(process.execPath, [cli, 'hcl', 'validate', '--json', '--working-dir', root], {cwd: root, encoding: 'utf8'});
		expect(json.status).to.equal(1, json.stderr);
		expect(JSON.parse(json.stdout).map(findingAt)).to.deep.equal([
			[unit, '3:7', '3:25', 'Undefined local value "missing_01"'],
			[unit, '4:18', '4:24', 'Missing attribute "plian" on "rules"']
		]);
		await fs.rm(root, {recursive: true, force: true});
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

	it('does not report an inherited generate block replaced by the unit', async () => {
		const cli = path.resolve('dist/cli.cjs');
		const made = await workspaceWithUnappliedDependency([
			'include "root" { path = find_in_parent_folders("terragrunt.hcl") }',
			'generate "file" {\n  path = "x.tf"\n  contents = "known"\n}'
		]);
		await fs.writeFile(path.join(made.root, 'terragrunt.hcl'), [
			'dependency "producer" { config_path = "../producer" }',
			'generate "file" {\n  path = "x.tf"\n  contents = dependency.producer.outputs.answer\n}'
		].join('\n'));
		const result = spawnSync(process.execPath, [cli, 'render', '--json', '--working-dir', made.consumer],
			{cwd: made.consumer, encoding: 'utf8'});
		expect(result.status).to.equal(0, result.stderr);
		expect(JSON.parse(result.stdout).generate.file.contents).to.equal('known');
		expect(result.stderr).to.equal('');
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
