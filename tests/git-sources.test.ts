import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect } from 'chai';
import { DiagnosticSeverity } from 'vscode-languageserver';
import { URI } from 'vscode-uri';

import { ParsedDocument } from '../src/ParsedDocument';
import type { RemoteModuleOptions } from '../src/remote-modules';
import { Workspace } from '../src/Workspace';

/**
 * Runs git in a fixture repository and fails the test when it fails.
 *
 * @param cwd the repository.
 * @param args the git arguments.
 * @returns git's trimmed standard output.
 */
const git = (cwd: string, ...args: string[]): string => {
	const result = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
	expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).to.equal(0);
	return result.stdout.trim();
};

describe('git module sources', function () {
	this.timeout(30000);

	let root: string;
	let repository: string;
	let cacheDir: string;
	let tagCommit: string;
	let headCommit: string;

	before(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-git-')));
		repository = path.join(root, 'repo');
		await fs.mkdir(path.join(repository, 'modules', 'app'), { recursive: true });
		await fs.writeFile(path.join(repository, 'modules', 'app', 'variables.tf'), 'variable "name" {\n  type = string\n}\n');
		for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'tghclp-test'], ['add', '.'], ['commit', '-qm', 'v1'], ['tag', 'v1.0.0']]) git(repository, ...args);
		tagCommit = git(repository, 'rev-parse', 'HEAD');
		await fs.writeFile(path.join(repository, 'modules', 'app', 'variables.tf'), 'variable "name" {\n  type = string\n}\nvariable "size" {\n  type = number\n  default = 1\n}\n');
		for (const args of [['add', '.'], ['commit', '-qm', 'v2']]) git(repository, ...args);
		headCommit = git(repository, 'rev-parse', 'HEAD');
	});

	after(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	beforeEach(() => {
		cacheDir = path.join(root, `cache-${Math.random().toString(36).slice(2)}`);
	});

	/**
	 * Builds a workspace that fetches remote modules into this test's cache.
	 *
	 * @param extra options that replace the defaults.
	 * @param trusted whether the workspace is trusted.
	 * @returns the workspace.
	 */
	const workspaceFor = (extra: Partial<RemoteModuleOptions> = {}, trusted = true): Workspace => {
		const workspace = new Workspace();
		workspace.setWorkspaceRoot(URI.file(root).toString());
		workspace.configureRemoteModules({ trusted }, { cacheDir, env: process.env, ...extra });
		return workspace;
	};

	/**
	 * Writes a unit that sources a module and sets two inputs, one of them misspelt.
	 *
	 * @param source the `terraform { source }` value.
	 * @returns the unit's text.
	 */
	const unit = (source: string): string => `terraform {\n  source = "${source}"\n}\n\ninputs = {\n  name = "x"\n  nam  = "y"\n}`;

	/**
	 * Writes a unit to disk and adds it to a workspace.
	 *
	 * @param workspace the workspace.
	 * @param content the unit's text.
	 * @param name the unit's directory under `live`.
	 * @returns the added document.
	 */
	const openUnit = async (workspace: Workspace, content: string, name = 'app'): Promise<ParsedDocument> => {
		const unitPath = path.join(root, 'live', name, 'terragrunt.hcl');
		await fs.mkdir(path.dirname(unitPath), { recursive: true });
		await fs.writeFile(unitPath, content);
		const document = new ParsedDocument(workspace, URI.file(unitPath).toString(), content);
		await workspace.addDocument(document);
		return document;
	};

	/**
	 * Opens a unit in a workspace with a cache of its own, waits for its fetch to land and returns the cache entry's
	 * metadata alongside its state.
	 *
	 * @param source the `terraform { source }` value.
	 * @returns the document, the parsed `meta.json` of its cache entry, the module's variable names and its label.
	 * @throws when the module did not load.
	 */
	const loadedUnit = async (source: string): Promise<{ document: ParsedDocument; meta: Record<string, unknown>; variables: string[]; label: string }> => {
		const workspace = workspaceFor({ cacheDir: path.join(root, `cache-${Math.random().toString(36).slice(2)}`) });
		const document = await openUnit(workspace, unit(source));
		await workspace.remoteModulesSettled();
		const state = document.getModuleVariables();
		if (state?.status !== 'loaded' || !state.remote) throw new Error(`expected a loaded remote module, got ${JSON.stringify(state)}`);
		const meta = JSON.parse(await fs.readFile(path.join(state.remote.entryDir, 'meta.json'), 'utf8'));
		return { document, meta, variables: state.variables.map(variable => variable.name), label: state.remote.label };
	};

	it('fetches a git source at a tag and checks inputs against it', async () => {
		const workspace = workspaceFor();
		const document = await openUnit(workspace, unit(`git::file://${repository}//modules/app?ref=v1.0.0`));
		expect(document.getModuleVariables()).to.deep.include({ status: 'loading' });
		await workspace.remoteModulesSettled();
		const state = document.getModuleVariables();
		expect(state?.status).to.equal('loaded');
		if (state?.status !== 'loaded') return;
		const label = `file://${repository}@${tagCommit.slice(0, 7)}`;
		expect(state.remote?.label).to.equal(label);
		expect(state.remote?.resolved.commit).to.equal(tagCommit);
		expect(state.variables.map(variable => variable.name)).to.deep.equal(['name']);
		expect(document.getDiagnostics().map(diagnostic => [diagnostic.message, diagnostic.severity])).to.deep.equal([
			[`Input "nam" is not declared by module ${label}`, DiagnosticSeverity.Warning]
		]);
	});

	it('keeps a tag or commit entry and marks a branch or default-branch entry as one that can move', async () => {
		const tag = await loadedUnit(`git::file://${repository}//modules/app?ref=v1.0.0`);
		expect(tag.meta).to.include({ kind: 'git', refKind: 'tag', immutable: true, subdirectory: 'modules/app' });

		const commit = await loadedUnit(`git::file://${repository}//modules/app?ref=${tagCommit}`);
		expect(commit.meta).to.include({ refKind: 'sha', immutable: true, resolvedCommit: tagCommit });
		expect(commit.variables).to.deep.equal(['name']);

		const branch = await loadedUnit(`git::file://${repository}//modules/app?ref=main`);
		expect(branch.meta).to.include({ refKind: 'branch', immutable: false, resolvedCommit: headCommit });
		expect(branch.variables).to.deep.equal(['name', 'size']);

		const head = await loadedUnit(`git::file://${repository}//modules/app`);
		expect(head.meta).to.include({ refKind: 'default', immutable: false, resolvedCommit: headCommit });
	});

	it('reports a ref the repository does not have', async () => {
		const workspace = workspaceFor();
		const document = await openUnit(workspace, unit(`git::file://${repository}//modules/app?ref=v9.9.9`));
		await workspace.remoteModulesSettled();
		expect(document.getModuleVariables()).to.deep.include({ status: 'fetchFailed', code: 'GitRefNotFound', reason: `v9.9.9 is not a branch or tag in file://${repository}` });
	});

	it('refuses git:// and http:// repositories without contacting the host', async () => {
		const asked: string[] = [];
		const workspace = workspaceFor({ approveHost: async requested => { asked.push(requested); return true; } });
		const plain = await openUnit(workspace, unit('git::git://git.example.invalid/org/repo.git?ref=v1'), 'plain');
		const http = await openUnit(workspace, unit('git::http://git.example.invalid/org/repo.git?ref=v1'), 'http');
		await workspace.remoteModulesSettled();
		expect(plain.getModuleVariables()).to.deep.include({ status: 'fetchFailed', code: 'GitFetchFailed', reason: 'git://git.example.invalid/org/repo.git uses git://, which is not fetched; only https, ssh and file repositories are' });
		expect(http.getModuleVariables()).to.deep.include({ status: 'fetchFailed', code: 'GitFetchFailed' });
		expect(asked).to.deep.equal([]);
	});

	it('asks before contacting a git host, once per host, and fails when declined', async () => {
		const asked: [string, string][] = [];
		const workspace = workspaceFor({ approveHost: async (requested, kind) => { asked.push([requested, kind]); return false; } });
		const https = await openUnit(workspace, unit('git::https://git.example.invalid/org/repo.git//modules/app?ref=v1'), 'https');
		const scp = await openUnit(workspace, unit('git@git.example.invalid:org/other.git?ref=v1'), 'scp');
		await workspace.remoteModulesSettled();
		expect(asked).to.deep.equal([['git.example.invalid', 'git']]);
		for (const document of [https, scp]) {
			expect(document.getModuleVariables()).to.deep.include({ status: 'fetchFailed', code: 'HostNotApproved', host: 'git.example.invalid' });
		}
	});

	it('fetches nothing in an untrusted workspace', async () => {
		const workspace = workspaceFor({}, false);
		const document = await openUnit(workspace, unit(`git::file://${repository}//modules/app?ref=v1.0.0`));
		expect(document.getModuleVariables()).to.deep.include({ status: 'untrusted' });
		expect(await fs.access(cacheDir).then(() => true, () => false)).to.equal(false);
	});
});
