import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect } from 'chai';
import type { CompletionItem, Position, TextEdit } from 'vscode-languageserver';
import { CompletionItemKind } from 'vscode-languageserver';
import { URI } from 'vscode-uri';

import type { ParsedDocument } from '../../src/ParsedDocument';
import { CompletionsProvider } from '../../src/providers/CompletionsProvider';
import { Schema } from '../../src/Schema';

const positionAtEnd = (text: string): Position => {
	const lines = text.split('\n');
	return { line: lines.length - 1, character: lines.at(-1)!.length };
};

const sourceAtCursor = (source: string): { text: string; position: Position } => {
	const marker = '<|>';
	const markerOffset = source.indexOf(marker);
	if (markerOffset < 0 || markerOffset !== source.lastIndexOf(marker)) {
		throw new Error('Completion source must contain exactly one <|> cursor marker');
	}
	const beforeCursor = source.slice(0, markerOffset);
	return {
		text: source.slice(0, markerOffset) + source.slice(markerOffset + marker.length),
		position: positionAtEnd(beforeCursor)
	};
};

const documentFor = (uri: string, extras: Partial<ParsedDocument> = {}): ParsedDocument => ({ getUri: () => uri, ...extras }) as ParsedDocument;

const moduleDocument = (ownKeys: string[] = []): ParsedDocument => documentFor('file:///repo/live/app/terragrunt.hcl', {
	getModuleVariables: () => ({
		status: 'loaded',
		moduleDir: '/repo/modules/app',
		sourceText: '../../modules/app',
		sourceInThisFile: true,
		files: ['/repo/modules/app/variables.tf'],
		unparsed: [],
		inheritedInputKeys: new Set(),
		inheritedInputsKnown: true,
		variables: [
			{ name: 'region', hasDefault: true, typeText: 'string', typeKind: 'string', defaultText: '"eu-west-1"', file: '/repo/modules/app/variables.tf', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
			{ name: 'name', hasDefault: false, typeText: 'string', typeKind: 'string', description: 'Service name', file: '/repo/modules/app/variables.tf', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
			{ name: 'tags', hasDefault: true, typeText: 'map(string)', typeKind: 'map', type: { kind: 'map', element: { kind: 'primitive', name: 'string', text: 'string' }, text: 'map(string)' }, file: '/repo/modules/app/variables.tf', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
			{
				name: 'ipam', hasDefault: true, typeText: 'object({...})', typeKind: 'object', file: '/repo/modules/app/variables.tf', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
				type: {
					kind: 'object', text: 'object({...})', attributes: [
						{ name: 'enable', type: { kind: 'primitive', name: 'bool', text: 'bool' }, optional: true, defaultText: 'false' },
						{ name: 'description', type: { kind: 'primitive', name: 'string', text: 'string' }, optional: false },
						{ name: 'rules', type: { kind: 'list', text: 'list(object({ id = string }))', element: { kind: 'object', text: 'object({ id = string })', attributes: [{ name: 'id', type: { kind: 'primitive', name: 'string', text: 'string' }, optional: false }] } }, optional: true },
						{ name: 'accounts', type: { kind: 'map', text: 'map(object({ id = string }))', element: { kind: 'object', text: 'object({ id = string })', attributes: [{ name: 'id', type: { kind: 'primitive', name: 'string', text: 'string' }, optional: false }] } }, optional: true }
					]
				}
			}
		]
	}),
	getOwnInputKeys: () => ownKeys,
	getInputsAssignment: () => undefined,
	getInlineFunctions: () => new Map()
});

describe('current Terragrunt completions', () => {
	const provider = new CompletionsProvider(Schema.getInstance());

	it('offers only stack constructs at the root of terragrunt.stack.hcl', async () => {
		const text = '';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.stack.hcl'));
		const labels = items.map(item => item.label);
		expect(labels).to.include.members(['unit', 'stack', 'include', 'locals']);
		expect(labels).not.to.include.members(['terraform', 'remote_state', 'inputs']);
	});

	it('offers the attributes of a labeled block inside it', async () => {
		const text = 'include "root" {\n  ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.hcl'));
		const labels = items.map(item => item.label);
		expect(labels).to.include.members(['path', 'expose', 'merge_strategy']);
		expect(labels).not.to.include.members(['terraform', 'locals']);
	});

	it('offers current terraform attributes and nested hooks', async () => {
		const text = 'terraform {\n  ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.hcl'));
		const labels = items.map(item => item.label);
		expect(labels).to.include.members(['source', 'version', 'mutable', 'update_source_with_cas', 'error_hook']);
		expect(labels).not.to.include('retryable_errors');
	});

	it('completes declared local, dependency, include, feature, unit, and stack symbols', async () => {
		const unitSource = `locals { region = "eu-west-1" }
dependency "network" { config_path = "../network" }
include "root" { path = find_in_parent_folders("root.hcl") expose = true }
feature "deploy" { default = true }
inputs = { reference = REFERENCE }`;
		const unitCases = [
			['local.<|>region', ['region']],
			['dependency.<|>network.outputs.id', ['network']],
			['include.<|>root.locals', ['root']],
			['feature.<|>deploy.value', ['deploy']]
		] as const;
		for (const [reference, expected] of unitCases) {
			const { text, position } = sourceAtCursor(unitSource.replace('REFERENCE', reference));
			const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.hcl'));
			expect(items.map(item => item.label), reference).to.deep.equal(expected);
		}

		const stackSource = `unit "network" { source = "../network" path = "network" }
stack "shared" { source = "../shared" path = "shared" }
locals { reference = REFERENCE }`;
		const stackCases = [
			['unit.<|>network.path', ['network']],
			['stack.<|>shared.path', ['shared']]
		] as const;
		for (const [reference, expected] of stackCases) {
			const { text, position } = sourceAtCursor(stackSource.replace('REFERENCE', reference));
			const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.stack.hcl'));
			expect(items.map(item => item.label), reference).to.deep.equal(expected);
		}
	});

	it('lists every local past a brace inside a string, and none of a nested object', async () => {
		const source = `locals {
  root_vars    = include.root.locals.root_vars.locals
  shared_vars  = read_terragrunt_config("\${get_path_to_repo_root()}/live/shared.hcl").locals
  env_vars     = read_terragrunt_config(find_in_parent_folders("env.hcl")).locals
  secret_vars  = yamldecode(sops_decrypt_file("\${get_terragrunt_dir()}/secrets.yaml"))
  config       = { region = "eu-west-1", tags = { team = "platform" } }
  target       = local.<|>
  # closing = "}"
  log_level    = "info"
}`;
		const { text, position } = sourceAtCursor(source);
		const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.hcl'));
		expect(items.map(item => item.label)).to.deep.equal(['root_vars', 'shared_vars', 'env_vars', 'secret_vars', 'config', 'target', 'log_level']);
	});

	it('completes dependency outputs after a declared dependency name', async () => {
		const { text, position } = sourceAtCursor('dependency "network" { config_path = "../network" }\ninputs = { id = dependency.network.<|>outputs.id }');
		const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.hcl'));
		expect(items.map(item => item.label)).to.deep.equal(['outputs']);
	});

	it('completes generated component metadata used by stack autoinclude blocks', async () => {
		const { text, position } = sourceAtCursor('unit "network" {\n  source = "../network"\n  path = "network"\n}\nlocals { target = unit.network.<|>path }');
		const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.stack.hcl'));
		expect(items.map(item => item.label)).to.deep.equal(['path', 'name']);
	});

	it('recognizes current Terragrunt functions', () => {
		const text = 'locals { parent = find_in_parent_folders(';
		expect(provider.isFunctionContext(text, positionAtEnd(text))).to.equal(true);
	});

	it('offers module variables at the top level of inputs, required first, without root constructs', async () => {
		const text = 'terraform {\n  source = "../../modules/app"\n}\n\ninputs = {\n  ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
		const sorted = [...items].sort((left, right) => (left.sortText ?? '').localeCompare(right.sortText ?? ''));
		expect(sorted.map(item => item.label)).to.deep.equal(['name', 'ipam', 'region', 'tags']);
		expect(sorted[0].detail).to.equal('string · required');
		expect(sorted[0].insertText).to.equal('name = "${1:value}"');
		expect(sorted[3].insertText).to.equal('tags = {\n\t${1}\n}');
		expect(items.map(item => item.label)).not.to.include.members(['terraform', 'locals', 'inputs']);
	});

	it('leaves out inputs keys the unit already assigns', async () => {
		const text = 'inputs = {\n  name = "api"\n  ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument(['name']));
		expect(items.map(item => item.label)).to.deep.equal(['region', 'tags', 'ipam']);
	});

	it('offers the attributes of an object-typed variable inside its value', async () => {
		const text = 'inputs = {\n  ipam = {\n    enable = true\n    ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
		const sorted = [...items].sort((left, right) => (left.sortText ?? '').localeCompare(right.sortText ?? ''));
		expect(sorted.map(item => item.label)).to.deep.equal(['description', 'accounts', 'enable', 'rules']);
		expect(sorted[0].detail).to.equal('string · required');
		expect(sorted[2].documentation).to.deep.equal({ kind: 'markdown', value: 'Default: `false`' });
		expect(sorted[3].insertText).to.equal('rules = [${1}]');
	});

	it('descends through list elements and map values to nested objects', async () => {
		for (const text of [
			'inputs = {\n  ipam = {\n    rules = [{\n      ',
			'inputs = {\n  ipam = {\n    rules = [\n      {\n        ',
			'inputs = {\n  ipam = {\n    accounts = {\n      "prod" = {\n        ',
			'inputs = {\n  ipam = {\n    accounts = {\n      prod = {\n        '
		]) {
			const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
			expect(items.map(item => item.label), JSON.stringify(text)).to.deep.equal(['id']);
		}
	});

	it('offers nothing for a key the type does not describe or inside a call other than merge', async () => {
		for (const text of [
			'inputs = {\n  ipam = {\n    unknown = {\n      ',
			'inputs = {\n  ipam = tomap({\n    ',
			'inputs = {\n  ipam = {\n    rules = [\n      ',
			'inputs = {\n  ipam = merge(local.defaults, lookup({\n    '
		]) {
			const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
			expect(items, JSON.stringify(text)).to.deep.equal([]);
		}
	});

	it('offers the attributes of an object literal passed to merge as the merged value\'s', async () => {
		for (const text of [
			'inputs = {\n  ipam = merge(local.defaults, {\n    ',
			'inputs = {\n  ipam = merge(\n    local.defaults,\n    {\n      ',
			'inputs = {\n  ipam = merge(local.defaults, merge(local.more, {\n    ',
			'inputs = {\n  ipam = merge({ enable = true }, {\n    '
		]) {
			const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
			expect(items.map(item => item.label).sort(), JSON.stringify(text)).to.deep.equal(['accounts', 'description', 'enable', 'rules']);
		}
		const element = 'inputs = {\n  ipam = {\n    rules = [merge(local.rule, {\n      ';
		const items = await provider.getCompletions(element, positionAtEnd(element), null, moduleDocument());
		expect(items.map(item => item.label)).to.deep.equal(['id']);
	});

	it('gives an object passed to merge outside inputs no key', async () => {
		const text = 'remote_state {\n  backend = "s3"\n  config = merge(local.config, {\n    ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.hcl'));
		const before = 'remote_state {\n  backend = "s3"\n  config = tomap({\n    ';
		const baseline = await provider.getCompletions(before, positionAtEnd(before), null, documentFor('file:///repo/terragrunt.hcl'));
		expect(items.map(item => item.label)).to.deep.equal(baseline.map(item => item.label));
	});

	it('offers nothing structural inside a nested inputs value', async () => {
		const text = 'inputs = {\n  tags = {\n    ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
		expect(items).to.deep.equal([]);
	});

	it('still offers functions after an equals sign inside inputs', async () => {
		const text = 'inputs = {\n  name = get_';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, moduleDocument());
		expect(items.map(item => item.label)).to.include('get_env');
		expect(items.map(item => item.label)).not.to.include('region');
	});

	it('offers no root constructs inside inputs when no module is known', async () => {
		const text = 'inputs = {\n  ';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.hcl'));
		expect(items).to.deep.equal([]);
	});

	it('does not offer completions inside comments', async () => {
		const text = '# terr';
		const items = await provider.getCompletions(text, positionAtEnd(text), null, documentFor('file:///repo/terragrunt.hcl'));
		expect(items).to.deep.equal([]);
	});
});

describe('object value completions outside inputs', () => {
	const provider = new CompletionsProvider(Schema.getInstance());
	const labelsAt = async (source: string): Promise<string[]> => {
		const { text, position } = sourceAtCursor(source);
		const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.hcl', { getInlineFunctions: () => new Map() }));
		return items.map(item => item.label);
	};

	it('offers nothing inside an object the schema gives no keys for', async () => {
		for (const source of [
			'dependency "vpc" {\n  config_path = "../vpc"\n  mock_outputs = {\n    <|>\n  }\n}\n',
			'locals {\n  x = {\n    <|>\n  }\n}\n',
			'remote_state {\n  config = {\n    tags = {\n      <|>\n    }\n  }\n}\n',
			'remote_state {\n  backend = "s3"\n  config = {\n    s3_bucket_tags = [\n      <|>\n    ]\n  }\n}\n'
		]) {
			expect(await labelsAt(source), JSON.stringify(source)).to.deep.equal([]);
		}
	});

	it('offers the keys of remote_state generate', async () => {
		expect(await labelsAt('remote_state {\n  generate = {\n    <|>\n  }\n}\n')).to.have.members(['path', 'if_exists']);
	});

	it('offers the remote_state block attributes inside the attribute form, not the root definitions', async () => {
		const labels = await labelsAt('remote_state = {\n  <|>\n}\n');
		expect(labels).to.include.members(['backend', 'config', 'generate', 'disable_init']);
		expect(labels).not.to.include.members(['terraform', 'include', 'inputs', 'download_dir']);
	});

	it('offers the keys of the backend named beside config, before or after it', async () => {
		const s3 = await labelsAt('remote_state {\n  backend = "s3"\n  config = {\n    <|>\n  }\n}\n');
		expect(s3).to.include.members(['bucket', 'key', 'region', 'use_lockfile', 'assume_role', 'skip_bucket_versioning', 's3_bucket_tags']);
		expect(s3).not.to.include.members(['backend', 'config', 'generate', 'prefix']);

		const gcs = await labelsAt('remote_state {\n  config = {\n    <|>\n  }\n  backend = "gcs"\n}\n');
		expect(gcs).to.include.members(['bucket', 'prefix', 'project', 'location']);
		expect(gcs).not.to.include('dynamodb_table');

		const azurerm = await labelsAt('remote_state = {\n  backend = "azurerm"\n  config = {\n    <|>\n  }\n}\n');
		expect(azurerm).to.include.members(['storage_account_name', 'container_name', 'key', 'resource_group_name']);
	});

	it('offers the keys of a nested backend object', async () => {
		const labels = await labelsAt('remote_state {\n  backend = "s3"\n  config = {\n    assume_role = {\n      <|>\n    }\n  }\n}\n');
		expect(labels).to.include.members(['role_arn', 'duration', 'external_id']);
		expect(labels).not.to.include('bucket');
	});

	it('leaves out keys already written before or after the cursor', async () => {
		const labels = await labelsAt('remote_state {\n  backend = "s3"\n  config = {\n    bucket = "state"\n    <|>\n    key = "${path_relative_to_include()}/tofu.tfstate"\n  }\n}\n');
		expect(labels).to.include('region');
		expect(labels).not.to.include.members(['bucket', 'key']);
	});

	it('offers no backend keys when the backend is unknown or not a plain string', async () => {
		for (const backend of ['"nope"', '"${local.backend}"', 'local.backend', '""']) {
			expect(await labelsAt(`remote_state {\n  backend = ${backend}\n  config = {\n    <|>\n  }\n}\n`), backend).to.deep.equal([]);
		}
		expect(await labelsAt('remote_state {\n  config = {\n    <|>\n  }\n}\n')).to.deep.equal([]);
	});

	it('offers no names in the generate map, and the generate block attributes inside each entry', async () => {
		expect(await labelsAt('generate = {\n  <|>\n}\n')).to.deep.equal([]);
		const labels = await labelsAt('generate = {\n  provider = {\n    path = "provider.tf"\n    <|>\n  }\n}\n');
		expect(labels).to.include.members(['if_exists', 'contents', 'disable_signature']);
		expect(labels).not.to.include.members(['path', 'provider', 'terraform']);
	});

	it('offers the keys of the encryption key provider written inside it', async () => {
		const labels = await labelsAt('remote_state {\n  encryption = {\n    key_provider = "pbkdf2"\n    <|>\n  }\n}\n');
		expect(labels).to.include.members(['passphrase', 'enforced']);
		expect(labels).not.to.include('key_provider');
	});

	it('offers only the key providers OpenTofu registers', async () => {
		const { text, position } = sourceAtCursor('remote_state {\n  encryption = {\n    key_<|>\n  }\n}\n');
		const items = await provider.getCompletions(text, position, null, documentFor('file:///repo/terragrunt.hcl', { getInlineFunctions: () => new Map() }));
		const keyProvider = items.find(item => item.label === 'key_provider');
		expect(keyProvider?.insertText).to.contain('pbkdf2,aws_kms,gcp_kms,azure_vault,openbao,external|');
	});

	it('still offers functions after an equals sign inside an object value', async () => {
		const labels = await labelsAt('remote_state {\n  backend = "s3"\n  config = {\n    region = get_<|>\n  }\n}\n');
		expect(labels).to.include('get_env');
		expect(labels).not.to.include('bucket');
	});
});

describe('dependency config_path completions', () => {
	const provider = new CompletionsProvider(Schema.getInstance());
	let directory: string;
	let unitUri: string;

	before(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-config-path-'));
		const write = async (relative: string): Promise<void> => {
			await fs.mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
			await fs.writeFile(path.join(directory, relative), '');
		};
		await write('live/app/terragrunt.hcl');
		await write('live/network/terragrunt.hcl');
		await write('live/platform/terragrunt.stack.hcl');
		await write('live/modules/vpc/terragrunt.hcl');
		await write('live/.terragrunt-cache/x/terragrunt.hcl');
		await write('live/README.md');
		unitUri = URI.file(path.join(directory, 'live/app/terragrunt.hcl')).toString();
	});

	after(async () => {
		await fs.rm(directory, { recursive: true, force: true });
	});

	const complete = async (source: string): Promise<CompletionItem[]> => {
		const { text, position } = sourceAtCursor(source);
		return provider.getCompletions(text, position, null, documentFor(unitUri, { getInlineFunctions: () => new Map() }));
	};
	const newText = (item: CompletionItem | undefined): string | undefined => (item?.textEdit as TextEdit | undefined)?.newText;

	it('lists sibling directories with units and stacks first', async () => {
		const items = await complete('dependency "vpc" {\n  config_path = "../<|>"\n}');
		const sorted = [...items].sort((a, b) => a.sortText!.localeCompare(b.sortText!));
		expect(sorted.map(item => item.label)).to.deep.equal(['app', 'network', 'platform', 'modules/', '../']);
		expect(items.every(item => item.kind === CompletionItemKind.Folder)).to.equal(true);
		expect(items.find(item => item.label === 'network')?.detail).to.equal('Terragrunt unit');
		expect(items.find(item => item.label === 'platform')?.detail).to.equal('Terragrunt stack');
	});

	it('replaces only the segment being typed', async () => {
		const items = await complete('dependency "vpc" {\n  config_path = "../ne<|>"\n}');
		const network = items.find(item => item.label === 'network');
		expect(network?.textEdit).to.deep.equal({
			range: { start: { line: 1, character: 20 }, end: { line: 1, character: 22 } },
			newText: 'network'
		});
		expect(items.map(item => item.label)).not.to.include('../');
	});

	it('steps into a directory that holds no configuration', async () => {
		const items = await complete('dependency "vpc" {\n  config_path = "../<|>"\n}');
		const modules = items.find(item => item.label === 'modules/');
		expect(newText(modules)).to.equal('modules/');
		expect(modules?.command?.command).to.equal('editor.action.triggerSuggest');
		expect(items.find(item => item.label === 'network')?.command).to.equal(undefined);

		const nested = await complete('dependency "vpc" {\n  config_path = "../modules/<|>"\n}');
		expect(nested.map(item => item.label)).to.include.members(['vpc', '../']);
	});

	it('offers nothing for a directory that does not exist', async () => {
		const items = await complete('dependency "vpc" {\n  config_path = "../missing/<|>"\n}');
		expect(items).to.deep.equal([]);
	});

	it('offers no paths outside a dependency block or in an interpolated string', async () => {
		const outside = await complete('locals {\n  config_path = "../<|>"\n}');
		const interpolated = await complete('dependency "vpc" {\n  config_path = "${get_terragrunt_dir()}/../<|>"\n}');
		for (const items of [outside, interpolated]) {
			expect(items.some(item => item.kind === CompletionItemKind.Folder)).to.equal(false);
		}
	});

	it('offers no paths for a document that is not a file', async () => {
		const { text, position } = sourceAtCursor('dependency "vpc" {\n  config_path = "../<|>"\n}');
		const items = await provider.getCompletions(text, position, null, documentFor('untitled:Untitled-1'));
		expect(items).to.deep.equal([]);
	});
});
