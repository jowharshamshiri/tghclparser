import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Range } from 'vscode-languageserver';
import { URI } from 'vscode-uri';

import type { FunctionContext, FunctionDefinition, TerragruntConfig, Token } from './model';
import { createDependencyConfig, createIncludeConfig, TreeNode } from './model';
import { classifyModuleSource, redactSource, requestKey } from './module-source';
import { isLocalSource, ModuleVariableCache, splitModuleSource } from './module-variables';
import type { ModuleOutput, ModuleVariables } from './module-variables';
import type { ModuleVariablesState } from './ParsedDocument';
import { RemoteSourceError } from './remote-errors';
import type { RemoteModuleCheckout, RemoteModuleOptions } from './remote-modules';
import { RemoteModuleStore } from './remote-modules';
import { ParsedDocument } from './ParsedDocument';
import { Schema } from './Schema';
import { unlessUnresolved } from './unresolved';
import { discoveryEvaluates } from './discovery-reads';
import { fileset, filesetRoot } from './functions/fileset';
import { automaticVarFiles, varFileNames, varFlags } from './var-files';
import { expandTerragruntGlob } from './functions/terragrunt_glob';
import { parseJsonDocument, unwrapSensitive } from './functions/utils';

/** @returns true for an error from the filesystem, such as a directory that cannot be listed or a file that cannot be read. */
function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
		&& typeof (error as NodeJS.ErrnoException).syscall === 'string';
}

/**
 * Looks an executable up on `PATH` without running it, which is how Terragrunt chooses between `tofu` and
 * `terraform` when nothing names the binary.
 *
 * @param name the executable's name, without an extension.
 * @param env the environment whose `PATH` is searched.
 * @param platform decides the list separator, and on Windows the extensions tried and the variable's spelling.
 * @returns true when a directory on `PATH` holds a file of that name that may be executed.
 */
async function isOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<boolean> {
	const windows = platform === 'win32';
	const variable = windows ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH' : 'PATH';
	const directories = (env[variable] ?? '').split(windows ? ';' : ':').filter(Boolean);
	const extensions = windows ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
	for (const directory of directories) {
		for (const extension of extensions) {
			const candidate = path.join(directory, name + extension);
			try {
				if (!(await fs.stat(candidate)).isFile()) continue;
				if (!windows) await fs.access(candidate, fs.constants.X_OK);
				return true;
			} catch (error) {
				if (!isFileSystemError(error)) throw error;
			}
		}
	}
	return false;
}

/**
 * The outcome of resolving a `terraform { source }` value. `local` names a directory that exists, `missing` one
 * that does not, `remote` any source that is not a local path, and `unresolvable` a source the path helpers could
 * not evaluate, with the reason.
 */
export type ModuleSourceResolution =
	| {
		kind: 'local' | 'missing';
		/** Absolute path of the module directory as written, including any `//subdirectory`, not its realpath. */
		moduleDir: string;
		/** The source after path functions and interpolations were evaluated. */
		sourceText: string;
	}
	| {
		kind: 'remote';
		/** The source after path functions and interpolations were evaluated. */
		sourceText: string;
	}
	| {
		kind: 'unresolvable';
		/** Why the source could not be evaluated or the subdirectory was refused. */
		reason: string;
	};

/**
 * A read path that cannot be known without evaluating the configuration, such as one interpolating a local whose value
 * comes from another file. The lineage graph drops that single edge rather than failing the whole document.
 */
class UnresolvableReadPath extends Error {}

/**
 * A workspace failure caused by one expression in a configuration, so it can be reported where that expression is:
 * the path of a `dependency` or an `include` that cannot be resolved, or that names nothing that can be read.
 *
 * The configuration is the one the expression is written in. For a unit that inherits the expression through an
 * include, that is the included file and not the unit.
 */
export class LocatedWorkspaceError extends Error {
	/**
	 * Creates the error.
	 *
	 * @param message what went wrong.
	 * @param uri the configuration holding the expression.
	 * @param range where the expression is in that configuration.
	 * @param options the underlying error, if any.
	 */
	constructor(message: string, public readonly uri: string, public readonly range: Range, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'LocatedWorkspaceError';
	}
}

interface ConfigRelationships {
	includes: string[];
	dependencies: string[];
	reads: string[];
	/** The reads read_terragrunt_config parses, whose own reads the file reads too; any other read is only read. */
	configurations: string[];
}

/**
 * Whether the workspace fetches remote module sources. It fetches only in a trusted workspace, and asks before the
 * first contact with each host (see `RemoteModuleOptions.approveHost`). A workspace that was never given a policy does
 * not look at remote sources at all: a unit naming one has no module state and no diagnostics about it.
 */
export interface RemoteModulePolicy {
	/** True when the workspace is trusted; nothing is fetched otherwise. */
	trusted: boolean;
}

/** What recomputing a unit's module state needs, kept so it can be recomputed when a fetch lands. */
interface PendingUnit {
	/** The document instance that asked; a replacement registers itself. */
	doc: ParsedDocument;
	/** The unit's include blocks. */
	includes: { path: Token; block: Token }[];
	/** The resolved URIs of those includes, in the same order. */
	includePaths: string[];
	/** The directory the unit's paths resolve against. */
	unitDir: string;
}

export class Workspace {
	private documents: Map<string, ParsedDocument>;
	/** URI-level aggregate used by APIs that do not carry an originating unit. */
	private configMap: Map<string, TerragruntConfig>;
	/** Relationships resolved for each originating unit, then each source file. */
	private configContexts: Map<string, Map<string, ConfigRelationships>>;
	private workspaceRoot: string | null;
	private schema: Schema = Schema.getInstance();
	private configTreeRoot: TreeNode<TerragruntConfig> | undefined;
	private moduleVariables = new ModuleVariableCache();
	private remoteModules = new RemoteModuleStore();
	/** Undefined until {@link configureRemoteModules} is called, and remote sources are then left alone. */
	private remotePolicy: RemoteModulePolicy | undefined;
	private remoteEnvironment: NodeJS.ProcessEnv = process.env;
	/** The binary Terragrunt runs when nothing names one, looked up once per configuration. */
	private defaultBinary: Promise<string> | undefined;
	/** Units waiting for a fetch, by request key; only the instance still registered as the document is updated. */
	private pendingRemote = new Map<string, Map<string, PendingUnit>>();
	private landingRemote = new Map<string, Promise<void>>();
	/** Units whose state last came from the remote store, by URI, so clearing the cache can fetch them again. */
	private remoteUnits = new Map<string, PendingUnit>();
	private moduleListeners = new Set<(uri: string) => void>();
	/** The last queued change to the graph; each change waits for it, so one never prunes another's unfinished unit. */
	private graphUpdates: Promise<unknown> = Promise.resolve();

	public constructor() {
		this.documents = new Map();
		this.configMap = new Map();
		this.configContexts = new Map();
		this.workspaceRoot = null;
	}

	/** `unitUri` is the unit whose lineage is being walked; includes resolve their paths for it, not their own. */
	private async updateConfigMap(doc: ParsedDocument, processedContexts = new Set<string>(), unitUri = doc.getUri()): Promise<void> {
		const uri = doc.getUri();
		const contextKey = `${unitUri}\0${uri}`;
		if (processedContexts.has(contextKey)) return;
		processedContexts.add(contextKey);
		const resolveFrom = path.dirname(URI.parse(unitUri).fsPath);

		const ast = doc.getAST();
		if (!ast) return;

		// First ensure the current config exists in the map
		let currentConfig = this.configMap.get(uri);
		if (!currentConfig) {
			currentConfig = {
				uri,
				content: doc.getContent(),
				includes: [],
				dependencies: [],
				reads: [],
				referencedBy: [],
				includedBy: [],
				dependedOnBy: [],
				readBy: [],
				sourcePath: URI.parse(uri).fsPath,
				targetPath: URI.parse(uri).fsPath,
				block: undefined,
				dependencyType: 'root',
				parameterValue: undefined
			};
			this.configMap.set(uri, currentConfig);
		}
		currentConfig.content = doc.getContent();

		// Process includes
		const includes = doc.findIncludeBlocks(ast);
		const includePaths = await Promise.all(includes.map(async inc => {
			const pathRange = { start: inc.path.startPosition, end: inc.path.endPosition };
			let resolvedPath: string;
			try {
				resolvedPath = await this.resolveIncludePath(inc.path, uri, resolveFrom);
			} catch (error) {
				if (error instanceof Error) throw new LocatedWorkspaceError(error.message, uri, pathRange, { cause: error });
				throw error;
			}
			if (!await this.fileExists(URI.parse(resolvedPath).fsPath)) {
				throw new LocatedWorkspaceError(`Included configuration not found: ${URI.parse(resolvedPath).fsPath}`, uri, pathRange);
			}

			// Create or update the included config
			let includedConfig = this.configMap.get(resolvedPath);
			if (!includedConfig) {
				const includedDoc = await this.getParsedDocument(resolvedPath);
				const outputs = await includedDoc?.getAllOutputs();

				includedConfig = createIncludeConfig(
					resolvedPath,
					'', // Content loaded later
					uri,
					resolvedPath,
					inc.block,
					outputs
				);
				this.configMap.set(resolvedPath, includedConfig);
			}

			return resolvedPath;
		}));

		// Inline functions are inherited through includes, so a document's
		// diagnostics can only settle once the configurations it includes have
		// been parsed. Supplying them here re-runs diagnostics with calls to
		// inherited functions resolved.
		await this.applyInheritedInlineFunctions(doc, includePaths, resolveFrom);

		// The module a unit sources is only known once its include chain is, because the `terraform` block and
		// part of the `inputs` may live in an included configuration.
		if (uri === unitUri) await this.applyModuleVariables(doc, includes, includePaths, resolveFrom);

		// Explicit stack components are graph edges even before `terragrunt stack generate`
		// materializes their target files.
		const componentPaths: string[] = [];
		if (this.schema.getFileKind(uri) === 'stack') {
			const rootToken = doc.getTokens()[0];
			for (const block of rootToken?.children.filter(child => child.type === 'block' && (child.value === 'unit' || child.value === 'stack')) ?? []) {
				const targetUri = await this.stackComponentTarget(block, uri);
				if (!targetUri) continue;
				const sourceAttribute = block.children.find(child => child.type === 'attribute' && child.value === 'source');
				const sourceValue = sourceAttribute?.children.find(child => child.type !== 'attribute_identifier');
				if (!sourceValue) throw new Error(`${block.value} "${this.getDependencyName(block) ?? ''}" requires source`);
				const source = sourceValue.getDisplayText();
				let component = this.configMap.get(targetUri);
				if (!component) {
					component = {
						uri: targetUri,
						content: source,
						includes: [],
						dependencies: [],
						reads: [],
						referencedBy: [],
						includedBy: [],
						dependedOnBy: [],
						readBy: [],
						sourcePath: source,
						targetPath: URI.parse(targetUri).fsPath,
						block,
						dependencyType: block.value as 'unit' | 'stack',
						parameterValue: this.getDependencyName(block)
					};
					this.configMap.set(targetUri, component);
				} else {
					if (component.dependencyType !== block.value || component.parameterValue !== this.getDependencyName(block) || component.sourcePath !== source) {
						throw new Error(`Conflicting generated stack component target: ${URI.parse(targetUri).fsPath}`);
					}
				}
				componentPaths.push(targetUri);
			}
		}

		// Dependencies inside a stack component's autoinclude body belong to that
		// generated component, not to the stack file that declares the component.
		const dependencyEntries = await doc.findDependencyBlocks(ast);
		const dependencyPaths: string[] = [];
		const ownedDependencies = new Map<string, string[]>();
		for (const dep of dependencyEntries) {
			const pathRange = { start: dep.path.startPosition, end: dep.path.endPosition };
			let resolvedPath: string;
			try {
				resolvedPath = await this.resolveDependencyPath(dep.path, uri, resolveFrom);
			} catch (error) {
				// A config_path built from a value this file cannot see costs one graph edge, not the whole document's lineage.
				if (error instanceof UnresolvableReadPath) continue;
				if (error instanceof Error) throw new LocatedWorkspaceError(error.message, uri, pathRange, { cause: error });
				throw error;
			}
			const exists = await this.fileExists(URI.parse(resolvedPath).fsPath);
			let depConfig = this.configMap.get(resolvedPath);
			let content = depConfig?.content ?? '';
			let outputs = depConfig?.outputs ?? new Map();
			if (exists) {
				content = await fs.readFile(URI.parse(resolvedPath).fsPath, 'utf-8');
				const dependencyDocument = await this.getParsedDocument(resolvedPath);
				if (!dependencyDocument) throw new LocatedWorkspaceError(`Unable to parse dependency configuration: ${URI.parse(resolvedPath).fsPath}`, uri, pathRange);
				outputs = await dependencyDocument.getAllOutputs();
			} else if (!depConfig) {
				throw new LocatedWorkspaceError(`Dependency configuration not found: ${URI.parse(resolvedPath).fsPath}`, uri, pathRange);
			}

			if (!depConfig) {
				depConfig = createDependencyConfig(resolvedPath, content, uri, resolvedPath, dep.block, dep.parameter, outputs);
				this.configMap.set(resolvedPath, depConfig);
			} else depConfig.outputs = outputs;

			let ownerUri = uri;
			if (this.schema.getFileKind(uri) === 'stack' && dep.owner) {
				if (dep.owner.value === 'stack') throw new Error('Nested stacks cannot declare dependencies through autoinclude');
				ownerUri = await this.stackComponentTarget(dep.owner, uri) ?? uri;
			}
			const ownerConfig = this.configMap.get(ownerUri);
			if (!ownerConfig) throw new Error(`Dependency owner is missing from workspace graph: ${ownerUri}`);
			const ownerDependencies = ownedDependencies.get(ownerUri) ?? [];
			if (!ownerDependencies.includes(resolvedPath)) ownerDependencies.push(resolvedPath);
			ownedDependencies.set(ownerUri, ownerDependencies);
			if (ownerUri === uri) dependencyPaths.push(resolvedPath);
		}

		const { reads: readPaths, configurations: readConfigurations } = await this.resolveReadPaths(doc, resolveFrom);
		for (const readUri of readPaths) {
			let readConfig = this.configMap.get(readUri);
			if (!readConfig) {
				readConfig = {
					uri: readUri,
					content: await fs.readFile(URI.parse(readUri).fsPath, 'utf8'),
					includes: [],
					dependencies: [],
					reads: [],
					referencedBy: [],
					includedBy: [],
					dependedOnBy: [],
					readBy: [],
					sourcePath: URI.parse(uri).fsPath,
					targetPath: URI.parse(readUri).fsPath,
					dependencyType: 'read'
				};
				this.configMap.set(readUri, readConfig);
			}
		}

		this.setContextRelationships(unitUri, uri, {
			includes: includePaths,
			dependencies: [...dependencyPaths, ...componentPaths],
			reads: readPaths,
			configurations: readConfigurations
		});
		for (const [ownerUri, dependencies] of ownedDependencies) {
			if (ownerUri === uri) continue;
			this.setContextRelationships(unitUri, ownerUri, { includes: [], dependencies, reads: [], configurations: [] });
		}
		this.configMap.set(uri, currentConfig);

		// HCL files consumed with read_terragrunt_config can themselves include or
		// read other files. Preserve that transitive lineage instead of flattening it.
		// A file only marked read, or listed by fileset, is not parsed.
		// Only includes inherit this unit; a read or dependency target is a config in its own right.
		for (const refUri of includePaths) {
			if (refUri && !processedContexts.has(`${unitUri}\0${refUri}`)) {
				const refDoc = await this.getParsedDocument(refUri);
				if (refDoc) await this.updateConfigMap(refDoc, processedContexts, unitUri);
			}
		}
		for (const refUri of [...dependencyPaths, ...readConfigurations]) {
			if (refUri && !processedContexts.has(`${refUri}\0${refUri}`)) {
				const refDoc = await this.getParsedDocument(refUri);
				if (refDoc) await this.updateConfigMap(refDoc, processedContexts, refUri);
			}
		}
	}

	private setContextRelationships(
		unitUri: string,
		sourceUri: string,
		relationships: ConfigRelationships
	): void {
		let unitContexts = this.configContexts.get(unitUri);
		if (!unitContexts) {
			unitContexts = new Map();
			this.configContexts.set(unitUri, unitContexts);
		}
		unitContexts.set(sourceUri, {
			includes: [...new Set(relationships.includes)].sort(),
			dependencies: [...new Set(relationships.dependencies)].sort(),
			reads: [...new Set(relationships.reads)].sort(),
			configurations: [...new Set(relationships.configurations)].sort()
		});
	}

	private relationshipsFor(unitUri: string, source: TerragruntConfig): ConfigRelationships {
		const relationships = this.configContexts.get(unitUri)?.get(source.uri);
		if (relationships) return relationships;

		// A file that is only read, never parsed as a configuration, has no relationships of its own.
		const unparsedRead = source.dependencyType === 'read' && ![...this.configContexts.values()]
			.some(contexts => [...contexts.values()].some(relationships => relationships.configurations.includes(source.uri)));
		const ungeneratedComponent = (source.dependencyType === 'unit' || source.dependencyType === 'stack')
			&& !this.documents.has(source.uri);
		if (unparsedRead || ungeneratedComponent) return { includes: [], dependencies: [], reads: [], configurations: [] };

		throw new Error(`Missing workspace context for ${source.uri} while evaluating ${unitUri}`);
	}

	/** Rebuild URI-level reverse indexes from every unit-specific resolution. */
	private syncConfigRelationships(): void {
		const activeUris = new Set<string>();
		for (const unitContexts of this.configContexts.values()) {
			for (const [sourceUri, relationships] of unitContexts) {
				activeUris.add(sourceUri);
				for (const targetUri of [
					...relationships.includes,
					...relationships.dependencies,
					...relationships.reads
				]) activeUris.add(targetUri);
			}
		}

		for (const uri of [...this.configMap.keys()]) {
			if (!activeUris.has(uri)) this.configMap.delete(uri);
		}
		for (const config of this.configMap.values()) {
			config.includes = [];
			config.dependencies = [];
			config.reads = [];
			config.referencedBy = [];
			config.includedBy = [];
			config.dependedOnBy = [];
			config.readBy = [];
		}

		const connect = (
			source: TerragruntConfig,
			targetUri: string,
			forward: 'includes' | 'dependencies' | 'reads',
			reverse: 'includedBy' | 'dependedOnBy' | 'readBy'
		): void => {
			const target = this.configMap.get(targetUri);
			if (!target) throw new Error(`Missing configuration ${targetUri} referenced from ${source.uri}`);
			if (!source[forward].includes(targetUri)) source[forward].push(targetUri);
			if (!target.referencedBy.includes(source.uri)) target.referencedBy.push(source.uri);
			if (!target[reverse].includes(source.uri)) target[reverse].push(source.uri);
		};

		for (const unitContexts of this.configContexts.values()) {
			for (const [sourceUri, relationships] of unitContexts) {
				const source = this.configMap.get(sourceUri);
				if (!source) throw new Error(`Missing configuration data for workspace context ${sourceUri}`);
				for (const target of relationships.includes) connect(source, target, 'includes', 'includedBy');
				for (const target of relationships.dependencies) connect(source, target, 'dependencies', 'dependedOnBy');
				for (const target of relationships.reads) connect(source, target, 'reads', 'readBy');
			}
		}

		for (const config of this.configMap.values()) {
			config.includes.sort();
			config.dependencies.sort();
			config.reads.sort();
			config.referencedBy.sort();
			config.includedBy.sort();
			config.dependedOnBy.sort();
			config.readBy.sort();
		}
	}

	private async stackComponentTarget(block: Token, stackUri: string): Promise<string | null> {
		if (block.type !== 'block' || (block.value !== 'unit' && block.value !== 'stack')) {
			throw new Error(`Expected a unit or stack component block, got ${block.type}:${block.value}`);
		}
		const pathAttribute = block.children.find(child => child.type === 'attribute' && child.value === 'path');
		const pathValue = pathAttribute?.children.find(child => child.type !== 'attribute_identifier');
		if (!pathValue) {
			return null;
		}
		const baseDir = path.dirname(URI.parse(stackUri).fsPath);
		const configPath = await this.resolvePathToken(pathValue, baseDir, stackUri);
		const noStackAttribute = block.children.find(child => child.type === 'attribute' && child.value === 'no_dot_terragrunt_stack');
		const noStack = noStackAttribute?.children.some(child => child.type === 'boolean_lit' && child.value === true) === true;
		const targetDir = path.resolve(noStack ? baseDir : path.join(baseDir, '.terragrunt-stack'), configPath);
		return URI.file(path.join(targetDir, block.value === 'unit' ? 'terragrunt.hcl' : 'terragrunt.stack.hcl')).toString();
	}

	private async resolvePathToken(pathToken: Token, sourceDir: string, sourceUri: string): Promise<string> {
		switch (pathToken.type) {
			case 'string_lit': {
				return String(pathToken.value);
			}
			case 'interpolated_string': {
				const parts = await Promise.all(
					pathToken.children.map(async child => {
						if (child.type === 'interpolation') {
							const innerToken = child.children[0];
							if (!innerToken) throw new Error('Empty path interpolation');
							return this.evaluatePathExpression(innerToken, sourceDir, sourceUri);
						}
						if (child.type === 'string_lit') return String(child.value);
						throw new Error(`Unsupported path segment: ${child.type}`);
					})
				);
				return parts.join('');
			}
			case 'function_call': {
				return this.evaluatePathFunction(pathToken, sourceDir, sourceUri);
			}
			default: throw new Error(`Unsupported path expression for workspace graph resolution: ${pathToken.type}`);
		}
	}

	private async fileExists(filePath: string): Promise<boolean> {
		try {
			await fs.access(filePath);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' || code === 'ENOTDIR') return false;
			throw error;
		}
	}

	public async resolveDependencyPath(pathToken: Token, sourceUri: string, unitDir?: string): Promise<string> {
		const sourcePath = URI.parse(sourceUri).fsPath;
		const sourceDir = path.dirname(sourcePath);
		const resolveFrom = unitDir ?? sourceDir;

		if (pathToken.type === 'reference') {
			const namespace = pathToken.children.find(child => child.type === 'namespace')?.value;
			const access = pathToken.children.find(child => child.type === 'access_chain')?.children.map(child => child.value);
			if ((namespace !== 'unit' && namespace !== 'stack') || access?.length !== 2 || access[1] !== 'path' || typeof access[0] !== 'string') {
				throw new Error(`Dependency paths only support unit.<name>.path or stack.<name>.path references, got ${pathToken.getDisplayText()}`);
			}
			const sourceDocument = await this.getParsedDocument(sourceUri);
			const component = sourceDocument?.getTokens()[0]?.children.find(child =>
				child.type === 'block' && child.value === namespace && this.getDependencyName(child) === access[0]
			);
			if (!component) throw new Error(`Unknown ${namespace} component referenced by dependency path: ${access[0]}`);
			const target = await this.stackComponentTarget(component, sourceUri);
			if (!target) throw new Error(`Referenced ${namespace} "${access[0]}" has no path attribute`);
			return target;
		}

		const configPath = await this.resolvePathToken(pathToken, resolveFrom, sourceUri);

		// Resolve the final path
		const resolvedPath = path.isAbsolute(configPath) ?
			configPath :
			path.resolve(resolveFrom, configPath);

		// Explicit HCL paths are authoritative.
		if (path.extname(resolvedPath) === '.hcl') {
			return URI.file(resolvedPath).toString();
		}

		const unitPath = path.join(resolvedPath, 'terragrunt.hcl');
		const stackPath = path.join(resolvedPath, 'terragrunt.stack.hcl');
		const [hasUnit, hasStack] = await Promise.all([this.fileExists(unitPath), this.fileExists(stackPath)]);
		if (hasUnit && hasStack) throw new Error(`Ambiguous dependency path ${resolvedPath}: both unit and stack configuration files exist`);
		if (hasUnit) return URI.file(unitPath).toString();
		if (hasStack) return URI.file(stackPath).toString();
		throw new Error(`Dependency path ${resolvedPath} contains neither terragrunt.hcl nor terragrunt.stack.hcl`);
	}

	/**
	 * Supplies a document with the inline functions it inherits through its
	 * includes, walking the include chain transitively. Nearer declarations win,
	 * so a definition found in a directly included configuration is not replaced
	 * by one of the same name further up the chain. Already-visited URIs are
	 * skipped, so a cyclic include graph terminates rather than recursing
	 * forever.
	 */
	private async applyInheritedInlineFunctions(doc: ParsedDocument, includePaths: string[], unitDir: string): Promise<void> {
		if (includePaths.length === 0) return;

		const inherited = new Map<string, FunctionDefinition>();
		for (const included of await this.includeChain(doc, includePaths, unitDir)) {
			for (const [name, definition] of included.getOwnInlineFunctions()) {
				if (!inherited.has(name)) inherited.set(name, definition);
			}
		}

		doc.setInheritedInlineFunctions(inherited);
	}

	/**
	 * The configurations `doc` includes, nearest first, walked transitively. Already-visited URIs are skipped, so a
	 * cyclic include graph terminates rather than recursing forever.
	 *
	 * @param doc the document whose includes are walked.
	 * @param includePaths URIs of the configurations `doc` includes directly.
	 * @param unitDir directory of the unit the walk serves, which nested include paths resolve against.
	 * @returns the included documents that could be loaded, in breadth-first order.
	 */
	private async includeChain(doc: ParsedDocument, includePaths: string[], unitDir: string): Promise<ParsedDocument[]> {
		const chain: ParsedDocument[] = [];
		const visited = new Set<string>([doc.getUri()]);
		const queue = [...includePaths];
		while (queue.length > 0) {
			const includeUri = queue.shift()!;
			if (visited.has(includeUri)) continue;
			visited.add(includeUri);

			const included = await this.getParsedDocument(includeUri);
			if (!included) continue;
			chain.push(included);

			const includedAst = included.getAST();
			if (!includedAst) continue;
			for (const nested of included.findIncludeBlocks(includedAst)) {
				try {
					queue.push(await this.resolveIncludePath(nested.path, includeUri, unitDir));
				} catch {
					// An include this document cannot resolve is reported by the
					// include processing that owns that document; it contributes
					// nothing to the chain here.
				}
			}
		}
		return chain;
	}

	/**
	 * The value of `source` in a document's root `terraform` block, whatever form it takes.
	 *
	 * @param doc the document to look in.
	 * @returns the value token, or undefined when the document sets no `source`.
	 */
	public findTerraformSourceToken(doc: ParsedDocument): Token | undefined {
		return doc.getTerraformSourceToken();
	}

	/**
	 * Resolves a `terraform { source }` value to a module directory. Only local sources are resolved; anything else
	 * is reported as `remote`. Never throws: a source the path helpers cannot evaluate is `unresolvable`.
	 * `unitDir` is the unit this resolution serves; a relative source written in an included configuration is
	 * resolved against it, as Terragrunt does.
	 *
	 * @param token the `source` value token.
	 * @param sourceUri URI of the file the token is written in.
	 * @param unitDir directory of the unit being resolved for; defaults to the directory of `sourceUri`.
	 * @returns `local` with the module directory, `missing` when that directory does not exist, `remote` for any
	 *   non-local source, or `unresolvable` with the reason.
	 */
	public async resolveModuleSource(token: Token, sourceUri: string, unitDir?: string): Promise<ModuleSourceResolution> {
		const resolveFrom = unitDir ?? path.dirname(URI.parse(sourceUri).fsPath);
		let sourceText: string;
		try {
			sourceText = await this.resolvePathToken(token, resolveFrom, sourceUri);
		} catch (error) {
			return { kind: 'unresolvable', reason: error instanceof Error ? error.message : String(error) };
		}
		const parts = splitModuleSource(sourceText);
		if (parts.forced || !isLocalSource(parts.repository)) return { kind: 'remote', sourceText };
		let moduleDir: string;
		try {
			moduleDir = parts.repository.startsWith('file://')
				? fileURLToPath(new URL(parts.repository))
				: path.resolve(resolveFrom, parts.repository);
		} catch (error) {
			return { kind: 'unresolvable', reason: error instanceof Error ? error.message : String(error) };
		}
		// The directory is reported as written, so hovers and messages show the path the author used; the real
		// paths are only consulted to check that a `//subdirectory` stays inside the module.
		const selected = path.resolve(moduleDir, parts.subdirectory);
		let realRoot: string;
		let realSelected: string;
		try {
			realRoot = await fs.realpath(moduleDir);
			realSelected = await fs.realpath(selected);
		} catch {
			return { kind: 'missing', moduleDir: selected, sourceText };
		}
		const relative = path.relative(realRoot, realSelected);
		if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			return { kind: 'unresolvable', reason: `Module source subdirectory escapes repository: ${sourceText}` };
		}
		if (!(await fs.stat(realSelected)).isDirectory()) return { kind: 'missing', moduleDir: selected, sourceText };
		return { kind: 'local', moduleDir: selected, sourceText };
	}

	/**
	 * The file an editor should open for a module directory: `variables.tf`, then `main.tf`, then the first
	 * Terraform file it holds. Editors cannot open a directory as a text document, so a module with no `.tf`
	 * files has no target.
	 *
	 * @param moduleDir absolute path of the module directory.
	 * @returns absolute path of the file to open, or undefined when the module has no Terraform files or cannot be
	 *   read.
	 */
	public async moduleEntryFile(moduleDir: string): Promise<string | undefined> {
		let files: string[];
		try {
			files = (await this.moduleVariables.get(moduleDir)).files;
		} catch {
			return undefined;
		}
		for (const name of ['variables.tf', 'main.tf']) {
			const match = files.find(file => path.basename(file) === name);
			if (match) return match;
		}
		return files[0];
	}

	/**
	 * The outputs the module of a dependency's unit declares, the module being found as the unit's own is (see
	 * {@link moduleOwner}). A remote module is fetched, after the host is approved, and waited for in a trusted
	 * workspace; a fetch that already failed is not repeated.
	 *
	 * @param sourceUri the configuration that declares the dependency.
	 * @param pathToken the dependency's `config_path` value.
	 * @returns the module's outputs, or undefined when they cannot be known: the path does not resolve to a unit, the
	 *   unit or a configuration merged into it does not parse, it names no module or one that cannot be resolved,
	 *   read or fetched, or a remote module cannot be fetched in this workspace.
	 * @throws anything else, which is a defect.
	 */
	public async dependencyModuleOutputs(sourceUri: string, pathToken: Token): Promise<ModuleOutput[] | undefined> {
		const unit = await unlessUnresolved(async () => this.getParsedDocument(await this.resolveDependencyPath(pathToken, sourceUri)));
		const ast = unit?.getAST();
		if (!unit || !ast) return undefined;
		const unitDir = path.dirname(URI.parse(unit.getUri()).fsPath);
		const includes = unit.findIncludeBlocks(ast);
		const includePaths = await unlessUnresolved(() => Promise.all(includes.map(include => this.resolveIncludePath(include.path, unit.getUri(), unitDir))));
		if (!includePaths) return undefined;
		const found = await this.moduleOwner(unit, includes, includePaths, unitDir);
		if (found === undefined || 'reason' in found) return undefined;

		const resolution = await this.resolveModuleSource(this.findTerraformSourceToken(found.owner)!, found.owner.getUri(), unitDir);
		let moduleDir: string;
		if (resolution.kind === 'local') moduleDir = resolution.moduleDir;
		else if (resolution.kind === 'remote') {
			if (!this.remotePolicy?.trusted) return undefined;
			const source = classifyModuleSource(resolution.sourceText, { defaultRegistryHost: await this.registryHostFor(found.configurations), origin: 'authored' });
			if (source.kind !== 'registry' && source.kind !== 'git') return undefined;
			try {
				moduleDir = (await this.remoteModules.resolve(source)).moduleDir;
			} catch (error) {
				if (error instanceof RemoteSourceError) return undefined;
				throw error;
			}
		} else return undefined;

		try {
			return (await this.moduleVariables.get(moduleDir)).outputs;
		} catch (error) {
			if (isFileSystemError(error)) return undefined;
			throw error;
		}
	}

	/**
	 * Supplies a unit with the variables of the module it sources. Included configurations that are not
	 * `terragrunt.hcl` get no state when opened on their own: their sources resolve against the unit that includes
	 * them, not against themselves.
	 *
	 * @param doc the unit being processed.
	 * @param includes the unit's include blocks whose paths resolved, in the order written.
	 * @param includePaths URIs of those includes' configurations, index for index with `includes`.
	 * @param unitDir directory of the unit, which the source and the includes resolve against.
	 */
	private async applyModuleVariables(
		doc: ParsedDocument,
		includes: { path: Token; block: Token }[],
		includePaths: string[],
		unitDir: string
	): Promise<void> {
		const uri = doc.getUri();
		if (this.schema.getFileKind(uri) !== 'unit' || path.basename(URI.parse(uri).fsPath) !== 'terragrunt.hcl') {
			doc.setModuleVariables(undefined);
			return;
		}
		this.remoteUnits.delete(uri);
		doc.setModuleVariables(await this.moduleVariablesFor(doc, includes, includePaths, unitDir));
	}

	/**
	 * Sets whether remote module sources are fetched and how. Until this is called a unit naming a remote source has
	 * no module state, so a host that does not offer remote modules reports nothing about them. Memoised failures
	 * and host decisions are forgotten, since new settings may change them; documents already added keep their
	 * state until they are added again.
	 *
	 * @param policy whether fetching is on and the workspace trusted.
	 * @param options how the store fetches; omitted fields keep the store's defaults.
	 */
	public configureRemoteModules(policy: RemoteModulePolicy, options: RemoteModuleOptions = {}): void {
		this.remotePolicy = { ...policy };
		this.remoteEnvironment = options.env ?? process.env;
		this.defaultBinary = undefined;
		this.remoteModules.configure(options);
	}

	/**
	 * Registers a listener for module state that arrives after a fetch, when the unit's diagnostics have already
	 * been recomputed and the host should publish them again.
	 *
	 * @param listener called with the unit's URI.
	 * @returns a handle that removes the listener.
	 */
	public onModuleVariablesChanged(listener: (uri: string) => void): { dispose(): void } {
		this.moduleListeners.add(listener);
		return { dispose: () => { this.moduleListeners.delete(listener); } };
	}

	/** Resolves once every fetch in flight has landed and its units have been updated. */
	public async remoteModulesSettled(): Promise<void> {
		while (this.landingRemote.size > 0) await Promise.allSettled([...this.landingRemote.values()]);
		await this.remoteModules.settled();
	}

	/**
	 * The module a unit runs and the inputs it is given, from the configurations Terragrunt merges into the unit
	 * (see {@link mergedConfigurations}). The first of them, in merge priority, that sets `terraform { source }`
	 * names the module, and the literal `inputs` keys of the others count towards its required variables.
	 *
	 * Every outcome is explicit: a remote source yields no state until {@link configureRemoteModules} has been
	 * called; after that it is fetched in the background and reported as `loading` until it lands, `untrusted` while
	 * fetching is off, `fetchFailed` when it fails and `unsupported` when its form is not fetched; a configuration
	 * or source that cannot be determined, or a module that cannot be read, yields `unavailable` with the reason.
	 * Anything else that goes wrong is a defect and propagates.
	 */
	private async moduleVariablesFor(
		doc: ParsedDocument,
		includes: { path: Token; block: Token }[],
		includePaths: string[],
		unitDir: string
	): Promise<ModuleVariablesState | undefined> {
		const found = await this.moduleOwner(doc, includes, includePaths, unitDir);
		if (found === undefined) return undefined;
		if ('reason' in found) return { status: 'unavailable', reason: found.reason, sourceInThisFile: false };
		const { configurations, owner } = found;
		const sourceInThisFile = owner === doc;

		const resolution = await this.resolveModuleSource(this.findTerraformSourceToken(owner)!, owner.getUri(), unitDir);
		if (resolution.kind === 'remote') {
			if (this.remotePolicy === undefined) return undefined;
			return this.remoteModuleVariablesFor(this.remotePolicy, resolution.sourceText, sourceInThisFile, configurations, { doc, includes, includePaths, unitDir });
		}
		if (resolution.kind === 'unresolvable') {
			return { status: 'unavailable', reason: `the module source could not be resolved: ${resolution.reason}`, sourceInThisFile };
		}
		if (resolution.kind === 'missing') {
			return { status: 'missing', moduleDir: resolution.moduleDir, sourceText: resolution.sourceText, sourceInThisFile };
		}

		let module: ModuleVariables;
		try {
			module = await this.moduleVariables.get(resolution.moduleDir);
		} catch (error) {
			if (!isFileSystemError(error)) throw error;
			return { status: 'unavailable', reason: `module ${resolution.moduleDir} could not be read: ${error.message}`, sourceInThisFile };
		}
		return {
			status: 'loaded',
			moduleDir: resolution.moduleDir,
			sourceText: resolution.sourceText,
			sourceInThisFile,
			variables: module.variables,
			files: module.files,
			unparsed: module.unparsed,
			...await this.suppliedInputs(doc, configurations, unitDir, resolution.moduleDir)
		};
	}

	/**
	 * The configuration that names a unit's module: the first of the configurations merged into the unit (see
	 * {@link mergedConfigurations}), in merge priority, that sets `terraform { source }`.
	 *
	 * @param doc the unit.
	 * @param includes the unit's include blocks whose paths resolved, in the order written.
	 * @param includePaths URIs of those includes' configurations, index for index with `includes`.
	 * @param unitDir directory of the unit.
	 * @returns the merged configurations and the one that sets the source; `reason` when the configurations, or
	 *   whether one of them sets a source, cannot be determined; undefined when none of them sets one.
	 */
	private async moduleOwner(
		doc: ParsedDocument,
		includes: { path: Token; block: Token }[],
		includePaths: string[],
		unitDir: string
	): Promise<{ configurations: ParsedDocument[]; owner: ParsedDocument } | { reason: string } | undefined> {
		const merged = await this.mergedConfigurations(doc, includes, includePaths, unitDir);
		if ('reason' in merged) return merged;
		for (const configuration of merged.configurations) {
			if (configuration.getAST() === null) {
				return { reason: `${this.displayPath(configuration.getUri(), unitDir)} does not parse, so the module source it may set is unknown` };
			}
			if (this.findTerraformSourceToken(configuration) !== undefined) return { configurations: merged.configurations, owner: configuration };
		}
		return undefined;
	}

	/**
	 * The variables a unit's module is given other than by the unit's own `inputs`, which count towards its required
	 * variables: the `inputs` keys of the configurations merged into the unit, what their `extra_arguments` set
	 * through `env_vars`, `-var`, `-var-file`, `required_var_files` and `optional_var_files`, and the automatic var
	 * files in the module and the unit directory, which Terragrunt copies into the module. An `extra_arguments`
	 * block is taken from the configuration of highest priority that names it, as Terragrunt merges them by name.
	 * `TF_VAR_` variables in the environment are not counted, since the editor's environment is not the one a plan
	 * runs in.
	 *
	 * @param doc the unit.
	 * @param configurations the configurations merged into the unit, highest priority first.
	 * @param unitDir directory of the unit.
	 * @param moduleDir directory of the module the unit sources.
	 * @returns the names, whether every source of them could be read, and why not when that is a failure.
	 */
	private async suppliedInputs(doc: ParsedDocument, configurations: ParsedDocument[], unitDir: string, moduleDir: string): Promise<{
		inheritedInputKeys: Set<string>;
		inheritedInputsKnown: boolean;
		inheritedInputsProblem?: string;
	}> {
		const inheritedInputKeys = new Set<string>();
		let inheritedInputsKnown = true;
		let inheritedInputsProblem: string | undefined;
		const unknown = (problem?: string) => {
			inheritedInputsKnown = false;
			if (problem !== undefined) inheritedInputsProblem ??= problem;
		};
		const varFiles: { file: string; optional: boolean }[] = [];
		const blockLabels = new Set<string>();
		for (const configuration of configurations) {
			if (configuration.getAST() === null) {
				if (configuration !== doc) unknown(`${this.displayPath(configuration.getUri(), unitDir)} does not parse, so the inputs it sets are unknown`);
				continue;
			}
			if (configuration !== doc) {
				const keys = configuration.getOwnInputKeys();
				if (keys === undefined) unknown();
				else for (const key of keys) inheritedInputKeys.add(key);
			}
			for (const block of configuration.getExtraArgumentsBlocks()) {
				const label = block.children.find(child => child.type === 'parameter');
				if (label === undefined) continue;
				if (blockLabels.has(String(label.value))) continue;
				blockLabels.add(String(label.value));
				const set = await this.extraArgumentsInputs(block, configuration.getUri(), unitDir);
				if (set === undefined) {
					unknown();
					continue;
				}
				for (const name of set.vars) inheritedInputKeys.add(name);
				varFiles.push(...set.varFiles);
			}
		}
		for (const dir of new Set([moduleDir, unitDir])) {
			for (const file of await automaticVarFiles(dir)) varFiles.push({ file, optional: false });
		}
		for (const { file, optional } of varFiles) {
			try {
				for (const name of await varFileNames(file)) inheritedInputKeys.add(name);
			} catch (error) {
				if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
				unknown(`var file ${path.relative(unitDir, file) || file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return { inheritedInputKeys, inheritedInputsKnown, inheritedInputsProblem };
	}

	/**
	 * The variables one `extra_arguments` block sets: `TF_VAR_` keys of `env_vars`, `-var` and `-var-file` in
	 * `arguments`, and `required_var_files` and `optional_var_files`. A relative var file is resolved against the
	 * unit directory.
	 *
	 * @param block the `extra_arguments` block token.
	 * @param sourceUri URI of the file the block is written in.
	 * @param unitDir directory of the unit.
	 * @returns the names and var files, or undefined when a value is not a literal list or object of strings the path
	 *   helpers can evaluate.
	 */
	private async extraArgumentsInputs(block: Token, sourceUri: string, unitDir: string): Promise<{
		vars: string[];
		varFiles: { file: string; optional: boolean }[];
	} | undefined> {
		const value = (name: string) => block.children
			.find(child => child.type === 'attribute' && child.value === name)
			?.children.find(child => child.type !== 'attribute_identifier');
		const strings = async (name: string): Promise<string[] | undefined> => {
			const list = value(name);
			if (list === undefined) return [];
			if (list.type !== 'array_lit') return undefined;
			const read: string[] = [];
			for (const element of list.children) {
				try {
					read.push(await this.resolvePathToken(element, unitDir, sourceUri));
				} catch {
					return undefined;
				}
			}
			return read;
		};
		const args = await strings('arguments');
		const required = await strings('required_var_files');
		const optional = await strings('optional_var_files');
		const env = value('env_vars');
		if (args === undefined || required === undefined || optional === undefined) return undefined;
		if (env !== undefined && (env.type !== 'object' || env.children.some(child => child.type !== 'attribute'))) return undefined;
		const flags = varFlags(args);
		const envNames = (env?.children ?? [])
			.map(child => child.children.find(part => part.type === 'attribute_identifier')?.getDisplayText() ?? '')
			.filter(key => key.startsWith('TF_VAR_'))
			.map(key => key.slice('TF_VAR_'.length));
		const file = (written: string) => path.resolve(unitDir, written);
		return {
			vars: [...envNames, ...flags.vars],
			varFiles: [
				...[...flags.varFiles, ...required].map(written => ({ file: file(written), optional: false })),
				...optional.map(written => ({ file: file(written), optional: true }))
			]
		};
	}

	/**
	 * The state of a unit whose module comes from a remote source. A source already fetched this session is read
	 * from the cache at once; otherwise the fetch starts in the background, the unit is registered to be updated
	 * when it lands, and the state is `loading` meanwhile. Fetching only happens in a trusted workspace.
	 */
	private async remoteModuleVariablesFor(
		policy: RemoteModulePolicy,
		sourceText: string,
		sourceInThisFile: boolean,
		configurations: ParsedDocument[],
		unit: PendingUnit
	): Promise<ModuleVariablesState> {
		const shown = redactSource(sourceText);
		const source = classifyModuleSource(sourceText, { defaultRegistryHost: await this.registryHostFor(configurations), origin: 'authored' });
		if (source.kind === 'other') return { status: 'unsupported', reason: source.reason, sourceText: shown, sourceInThisFile };
		if (source.kind === 'local') return { status: 'unsupported', reason: `${shown} is not a form the language service recognises`, sourceText: shown, sourceInThisFile };
		if (!policy.trusted) return { status: 'untrusted', sourceText: shown, sourceInThisFile };
		this.remoteUnits.set(unit.doc.getUri(), unit);
		const request = requestKey(source);
		const known = this.remoteModules.peek(request);
		if (known && 'checkout' in known) {
			const loaded = await this.loadedFromCheckout(known.checkout, shown, sourceInThisFile, configurations, unit);
			if (loaded) return loaded;
			// The cache is shared, and another process using it -- a second language server, or `tghclp cache clear`
			// -- deleted the entry. What this session fetched is gone, so it is fetched again.
			this.remoteModules.forget(request);
		} else if (known) {
			const { message, code, host } = known.failed;
			return { status: 'fetchFailed', reason: message, code, ...(host === undefined ? {} : { host }), sourceText: shown, sourceInThisFile };
		}

		let pending = this.pendingRemote.get(request);
		if (!pending) {
			pending = new Map();
			this.pendingRemote.set(request, pending);
		}
		pending.set(unit.doc.getUri(), unit);
		if (!this.landingRemote.has(request)) {
			const landing = this.remoteModules.resolve(source)
				.then(() => undefined, () => undefined)
				.then(() => this.landRemote(request))
				.finally(() => { this.landingRemote.delete(request); });
			this.landingRemote.set(request, landing);
		}
		return { status: 'loading', sourceText: shown, sourceInThisFile };
	}

	/**
	 * The state of a unit whose module this session has fetched, read from the cache entry.
	 *
	 * @returns the state, or undefined when the entry is no longer in the cache. Entries are written whole, by a
	 *   rename, so a path missing from one means it has been deleted.
	 */
	private async loadedFromCheckout(
		checkout: RemoteModuleCheckout,
		sourceText: string,
		sourceInThisFile: boolean,
		configurations: ParsedDocument[],
		unit: PendingUnit
	): Promise<ModuleVariablesState | undefined> {
		let module: ModuleVariables;
		try {
			module = await this.moduleVariables.get(checkout.moduleDir);
		} catch (error) {
			if (!isFileSystemError(error)) throw error;
			if (error.code === 'ENOENT') return undefined;
			return { status: 'unavailable', reason: `fetched module ${checkout.label} could not be read: ${error.message}`, sourceInThisFile };
		}
		return {
			status: 'loaded',
			moduleDir: checkout.moduleDir,
			sourceText,
			sourceInThisFile,
			variables: module.variables,
			files: module.files,
			unparsed: module.unparsed,
			remote: { label: checkout.label, entryDir: checkout.entryDir, resolved: checkout.resolved },
			...await this.suppliedInputs(unit.doc, configurations, unit.unitDir, checkout.moduleDir)
		};
	}

	/**
	 * Updates every unit waiting on a request once its fetch has settled, then tells the listeners. A unit whose
	 * document has since been replaced or removed is skipped: the replacement registered itself, or nothing is
	 * open to show the result.
	 *
	 * @param request the request key whose fetch settled.
	 */
	private async landRemote(request: string): Promise<void> {
		const pending = this.pendingRemote.get(request);
		this.pendingRemote.delete(request);
		if (!pending) return;
		for (const [uri, unit] of pending) {
			if (this.documents.get(uri) !== unit.doc) continue;
			await this.refreshRemoteUnit(uri, unit);
		}
	}

	/**
	 * Recomputes a unit's module state from what the store now holds, sets it, and tells the listeners. A failure is
	 * shown as `unavailable` on the unit rather than thrown, since no caller is waiting on it.
	 *
	 * @param uri the unit's URI.
	 * @param unit what recomputing the state needs.
	 */
	private async refreshRemoteUnit(uri: string, unit: PendingUnit): Promise<void> {
		let state: ModuleVariablesState | undefined;
		try {
			state = await this.moduleVariablesFor(unit.doc, unit.includes, unit.includePaths, unit.unitDir);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			state = { status: 'unavailable', reason: `the fetched module could not be applied: ${redactSource(message)}`, sourceInThisFile: false };
		}
		unit.doc.setModuleVariables(state);
		for (const listener of this.moduleListeners) {
			try {
				listener(uri);
			} catch {}
		}
	}

	/**
	 * Deletes every fetched module from the per-user cache, then fetches again for each open unit whose module is
	 * remote. Each such unit is told twice through {@link onModuleVariablesChanged}: once as it goes back to
	 * `loading`, so stale diagnostics are withdrawn, and again when its fetch lands. Host decisions are kept.
	 *
	 * @returns the cache root that was cleared.
	 * @throws {RemoteSourceError} `CacheWrite` when the cache cannot be cleared.
	 */
	public async clearRemoteModuleCache(): Promise<string> {
		await this.remoteModulesSettled();
		const root = await this.remoteModules.clearCache();
		this.moduleVariables.invalidate();
		for (const [uri, unit] of [...this.remoteUnits]) {
			if (this.documents.get(uri) !== unit.doc) {
				this.remoteUnits.delete(uri);
				continue;
			}
			await this.refreshRemoteUnit(uri, unit);
		}
		return root;
	}

	/**
	 * The registry `tfr:///` names, chosen as Terragrunt chooses it: the environment's
	 * `TG_TF_DEFAULT_REGISTRY_HOST`, else the registry of the binary Terragrunt would run. That binary is `TG_TF_PATH`, else the literal `terraform_binary` of the merged configurations, else
	 * `tofu` when it is on `PATH` and `terraform` when it is not. Terragrunt uses the Terraform registry only for
	 * Terraform and OpenTofu's for anything else; it learns which a binary is by running it, where this goes by its
	 * name, so that opening a file runs nothing.
	 *
	 * @param configurations the configurations merged into the unit, highest priority first.
	 * @returns the registry host.
	 */
	private async registryHostFor(configurations: ParsedDocument[]): Promise<string> {
		const environment = this.remoteEnvironment;
		if (environment.TG_TF_DEFAULT_REGISTRY_HOST) return environment.TG_TF_DEFAULT_REGISTRY_HOST;
		const configured = configurations.map(configuration => configuration.getRootAttributeLiteral('terraform_binary')).find(Boolean);
		this.defaultBinary ??= isOnPath('tofu', environment).then(found => found ? 'tofu' : 'terraform');
		const binary = environment.TG_TF_PATH || environment.TERRAGRUNT_TFPATH || configured || await this.defaultBinary;
		return path.basename(binary).toLowerCase().includes('terraform') ? 'registry.terraform.io' : 'registry.opentofu.org';
	}

	/**
	 * The configurations Terragrunt merges into a unit, highest priority first, as far as `terraform { source }` and
	 * `inputs` go. Terragrunt merges the sibling `terragrunt.autoinclude.hcl` over the unit, winning where both set
	 * something, then merges each direct include beneath the result, the last include first, so a later include wins
	 * over an earlier one and the unit over every include. An include with `merge_strategy = "no_merge"` is not
	 * merged at all.
	 *
	 * What Terragrunt refuses -- an included configuration with include blocks of its own, `deep_map_only`, an
	 * unknown strategy -- and what cannot be read statically -- an include path or strategy written as an expression
	 * this does not evaluate -- is returned as a reason instead.
	 *
	 * @returns the configurations in priority order, or the reason they cannot be determined.
	 */
	private async mergedConfigurations(
		doc: ParsedDocument,
		includes: { path: Token; block: Token }[],
		includePaths: string[],
		unitDir: string
	): Promise<{ configurations: ParsedDocument[] } | { reason: string }> {
		const written = doc.getIncludeBlockTokens();
		if (written.length !== includes.length) {
			const unread = written.find(block => !includes.some(include => include.block.startPosition.line === block.startPosition.line
				&& include.block.startPosition.character === block.startPosition.character));
			return { reason: `the path of ${this.includeName(unread ?? written[0])} is not a string, interpolation or function call, so the configuration it merges in cannot be determined` };
		}

		const merged: ParsedDocument[] = [];
		for (const [index, include] of includes.entries()) {
			const strategy = this.includeMergeStrategy(include.block);
			if ('reason' in strategy) return strategy;
			const included = await this.getParsedDocument(includePaths[index]);
			if (!included) {
				return { reason: `${this.includeName(include.block)} names ${this.displayPath(includePaths[index], unitDir)}, which could not be read` };
			}
			if (included.getAST() !== null && included.getIncludeBlockTokens().length > 0) {
				return {
					reason: `${this.displayPath(includePaths[index], unitDir)}, included by ${this.includeName(include.block)}, has include blocks of its own; Terragrunt does not support nested includes`
				};
			}
			if (strategy.strategy !== 'no_merge') merged.push(included);
		}

		const configurations = [doc, ...merged.reverse()];
		const autoinclude = path.join(unitDir, 'terragrunt.autoinclude.hcl');
		if (await this.fileExists(autoinclude)) {
			const autoincludeDoc = await this.getParsedDocument(URI.file(autoinclude).toString());
			if (!autoincludeDoc) return { reason: `${this.displayPath(URI.file(autoinclude).toString(), unitDir)} exists but could not be read` };
			configurations.unshift(autoincludeDoc);
		}
		return { configurations };
	}

	/**
	 * @param block an `include` block token.
	 * @returns the strategy Terragrunt would merge the include with, or the reason it cannot be known or would be
	 *   refused.
	 */
	private includeMergeStrategy(block: Token): { strategy: 'no_merge' | 'shallow' | 'deep' } | { reason: string } {
		const attribute = block.children.find(child => child.type === 'attribute' && child.value === 'merge_strategy');
		if (!attribute) return { strategy: 'shallow' };
		const value = attribute.children.find(child => child.type !== 'attribute_identifier');
		if (value?.type !== 'string_lit') {
			return { reason: `${this.includeName(block)} sets merge_strategy with an expression, so whether its source and inputs are merged cannot be determined` };
		}
		const strategy = String(value.value);
		if (strategy === 'no_merge' || strategy === 'shallow' || strategy === 'deep') return { strategy };
		if (strategy === 'deep_map_only') {
			return { reason: `${this.includeName(block)} uses merge_strategy "deep_map_only", which Terragrunt does not support on include blocks` };
		}
		return { reason: `${this.includeName(block)} has merge_strategy "${strategy}", which is not one of no_merge, shallow or deep` };
	}

	/** @returns `include "label"`, or `include` for an unlabelled block, as messages name it. */
	private includeName(block: Token): string {
		const label = block.children.find(child => child.type === 'parameter');
		return label ? `include "${String(label.value)}"` : 'include';
	}

	/** @returns the file at `uri` relative to the unit's directory, as messages name it. */
	private displayPath(uri: string, unitDir: string): string {
		return path.relative(unitDir, URI.parse(uri).fsPath) || '.';
	}

	/** `unitDir` is the unit this resolution started from; it differs from the source file in an include chain. */
	public async resolveIncludePath(pathToken: Token, sourceUri: string, unitDir?: string): Promise<string> {
		const sourcePath = URI.parse(sourceUri).fsPath;
		const sourceDir = path.dirname(sourcePath);
		const resolveFrom = unitDir ?? sourceDir;

		if (pathToken.type === 'function_call') {
			const resolved = await this.evaluatePathFunction(pathToken, resolveFrom, sourceUri);
			if (!path.isAbsolute(resolved)) throw new Error(`Include function returned a non-absolute path: ${resolved}`);
			return URI.file(resolved).toString();
		}

		if (pathToken.type === 'string_lit' || pathToken.type === 'interpolated_string') {
			const configPath = pathToken.type === 'string_lit'
				? String(pathToken.value)
				: (await Promise.all(pathToken.children.map(async child => {
					if (child.type === 'interpolation') {
						const expression = child.children[0];
						if (!expression) throw new Error('Empty include path interpolation');
						return this.evaluatePathExpression(expression, resolveFrom, sourceUri);
					}
					if (child.type === 'string_lit') return String(child.value);
					throw new Error(`Unsupported include path segment: ${child.type}`);
				}))).join('');
			// For absolute paths use as-is, otherwise resolve relative to source
			const resolvedPath = path.isAbsolute(configPath) ?
				configPath :
				path.resolve(sourceDir, configPath);

			if (path.extname(resolvedPath) !== '.hcl') throw new Error(`Include path must name an HCL file: ${resolvedPath}`);
			return URI.file(resolvedPath).toString();
		}

		throw new Error(`Unsupported include path expression: ${pathToken.type}`);
	}
	private async evaluatePathExpression(
		token: Token,
		sourceDir: string,
		sourceUri = URI.file(sourceDir).toString(),
		seen: ReadonlySet<string> = new Set()
	): Promise<string> {
		switch (token.type) {
			case 'function_call': {
				return this.evaluatePathFunction(token, sourceDir, sourceUri, seen);
			}
			case 'string_lit': {
				return String(token.value);
			}
			case 'local_reference': {
				return this.evaluateReadPath(token, sourceDir, sourceUri, seen);
			}
			default: throw new Error(`Unsupported path interpolation expression: ${token.type}`);
		}
	}
	/** `reveal` takes a sensitive result as the string it holds, as a read path does. */
	private async evaluatePathFunction(
		token: Token,
		sourceDir: string,
		sourceUri = URI.file(sourceDir).toString(),
		seen: ReadonlySet<string> = new Set(),
		reveal = false
	): Promise<string> {
		const functionIdentifier = token.children.find(c => c.type === 'function_identifier');
		const funcName = functionIdentifier?.value as string;

		if (!funcName) {
			throw new Error('Path function call has no function identifier');
		}

		// Create function context
		const context: FunctionContext = {
			workingDirectory: sourceDir,
			environmentVariables: Object.fromEntries(
				Object.entries(process.env).filter(([_, v]) => v !== undefined)
			) as Record<string, string>,
			document: {
					uri: sourceUri,
				content: '' // Not needed for path functions
			},
			// Without this `find_in_parent_folders` falls back to the document URI and starts one level above the file doing the
			// searching.
			terragruntDir: sourceDir,
			fs: { access: async filePath => fs.access(filePath) }
		};

		const args = await Promise.all(token.children
			.filter(child => child.type !== 'function_identifier')
			.map(async argument => ({
				type: 'string' as const,
				value: await this.evaluateReadPath(argument, sourceDir, sourceUri, seen)
			})));

		const result = await this.schema.getFunctionRegistry().evaluateFunction(funcName, args, context);
		// A read path may be sensitive: Terragrunt still reads the file, and records it read.
		const value = reveal ? unwrapSensitive(result) : result;
		if (value.type !== 'string' || typeof value.value !== 'string') {
			throw new Error(`Path function ${funcName} did not return a string`);
		}
		return value.value;
	}

	/**
	 * The files a configuration reads, and of those the configurations read_terragrunt_config parses, which can
	 * themselves include and read other files.
	 */
	private async resolveReadPaths(document: ParsedDocument, unitDir?: string): Promise<{ reads: string[]; configurations: string[] }> {
		const trackedFunctions = new Set([
			'mark_as_read',
			'mark_glob_as_read',
			'read_terragrunt_config',
			'read_tfvars_file',
			'sops_decrypt_file'
		]);
		const kind = this.schema.getFileKind(document.getUri());
		const calls: Token[] = [];
		const isInsideLocals = (token: Token): boolean => {
			let ancestor = token.parent;
			while (ancestor) {
				if (ancestor.type === 'block' && ancestor.value === 'locals') return true;
				ancestor = ancestor.parent;
			}
			return false;
		};
		const visit = (token: Token): void => {
			const name = token.value?.toString() ?? '';
			const queueMarker = name === 'mark_as_read' || name === 'mark_glob_as_read';
			if (token.type === 'function_call') {
				if (name === 'fileset') {
					if (discoveryEvaluates(token, kind)) calls.push(token);
				} else if (trackedFunctions.has(name) && (!queueMarker || isInsideLocals(token))) calls.push(token);
			}
			for (const child of token.children) visit(child);
		};
		for (const token of document.getTokens()) visit(token);

		const sourceUri = document.getUri();
		const sourceDir = path.dirname(URI.parse(sourceUri).fsPath);
		// Terragrunt evaluates tracked read paths in the unit context, including
		// bare relative paths authored in an included configuration.
		const resolveFrom = unitDir ?? sourceDir;
		const reads = new Set<string>();
		const configurations = new Set<string>();
		for (const call of calls) {
			const arguments_ = call.children.filter(child => child.type !== 'function_identifier');
			const argument = arguments_[0];
			if (!argument) throw new Error(`${call.value} requires a file path argument`);
			if (call.value === 'fileset') {
				if (arguments_.length !== 2) throw new Error(`fileset requires a path and a pattern, got ${arguments_.length} arguments`);
				let directory: string;
				let pattern: string;
				try {
					[directory, pattern] = await Promise.all(arguments_.map(value => this.evaluateReadPath(value, resolveFrom, sourceUri)));
				} catch (error) {
					if (error instanceof UnresolvableReadPath) continue;
					throw error;
				}
				// Terragrunt's fileset resolves from the directory of the file it is called in, and records each
				// match read joined to the directory it searched. A read path is evaluated without its sensitive
				// mark, so a refusal here names the path; the evaluator reports the call's own refusal redacted.
				const root = filesetRoot(directory, sourceDir);
				for (const match of await fileset(directory, pattern, sourceDir, false)) reads.add(URI.file(path.join(root, match)).toString());
				continue;
			}
			if (call.value === 'mark_glob_as_read') {
				let values: string[];
				try {
					values = await Promise.all(arguments_.map(value => this.evaluateReadPath(value, resolveFrom, sourceUri)));
				} catch (error) {
					if (error instanceof UnresolvableReadPath) continue;
					throw error;
				}
				for (const match of await expandTerragruntGlob(values, resolveFrom, process.env)) reads.add(URI.file(match).toString());
				continue;
			}
			let configuredPath: string;
			try {
				configuredPath = await this.evaluateReadPath(argument, resolveFrom, sourceUri);
			} catch (error) {
				if (error instanceof UnresolvableReadPath) continue;
				throw error;
			}
			if (call.value === 'mark_as_read' && !path.isAbsolute(configuredPath)) {
				throw new Error(`mark_as_read requires an absolute path, got ${configuredPath}`);
			}
			// Both a bare relative read and a path built by a unit-relative
			// function resolve from the originating unit.
			const resolvedPath = path.isAbsolute(configuredPath) ? configuredPath : path.resolve(resolveFrom, configuredPath);
			if (!await this.fileExists(resolvedPath)) throw new Error(`${call.value} target not found: ${resolvedPath}`);
			reads.add(URI.file(resolvedPath).toString());
			if (call.value === 'read_terragrunt_config' && path.extname(resolvedPath) === '.hcl') configurations.add(URI.file(resolvedPath).toString());
		}
		return { reads: [...reads].sort(), configurations: [...configurations].sort() };
	}

	/** The value token of `local.<name>`, found in the locals block of the file the reference sits in. */
	private findLocalDefinition(token: Token, name: string): Token | undefined {
		let root: Token = token;
		while (root.parent) root = root.parent;
		let found: Token | undefined;
		const visit = (candidate: Token): void => {
			if (found) return;
			if (candidate.type === 'block' && candidate.value === 'locals') {
				for (const attribute of candidate.children) {
					if (attribute.type !== 'attribute' || attribute.value !== name) continue;
					found = attribute.children.find(child =>
						child.type !== 'identifier' && child.type !== 'attribute_identifier');
					if (found) return;
				}
			}
			for (const child of candidate.children) visit(child);
		};
		visit(root);
		return found;
	}

	private async evaluateReadPath(
		token: Token,
		sourceDir: string,
		sourceUri: string,
		seen: ReadonlySet<string> = new Set()
	): Promise<string> {
		if (token.type === 'string_lit') return String(token.value);
		if (token.type === 'function_call') return this.evaluatePathFunction(token, sourceDir, sourceUri, seen, true);
		if (token.type === 'local_reference') {
			const name = token.children
				.find(child => child.type === 'access_chain')?.children
				.find(child => child.type === 'reference_identifier')?.value;
			if (typeof name !== 'string') throw new Error('Malformed local reference in a read path');
			if (seen.has(name)) throw new Error(`Local ${name} refers to itself in a read path`);
			// An access chain past the name (`local.stage_vars.stage`) indexes into a value, which is not something a path walk
			// can produce.
			const chain = token.children.find(child => child.type === 'access_chain')?.children ?? [];
			if (chain.filter(child => child.type === 'reference_identifier').length > 1) {
				throw new UnresolvableReadPath(`local.${name} is indexed in a read path`);
			}
			const definition = this.findLocalDefinition(token, name);
			if (!definition) throw new Error(`Undefined local.${name} in a read path`);
			return this.evaluateReadPath(definition, sourceDir, sourceUri, new Set([...seen, name]));
		}
		if (token.type === 'interpolated_string') {
			const parts = await Promise.all(token.children.map(async child => {
				if (child.type === 'string_lit') return String(child.value);
				if (child.type === 'interpolation' && child.children[0]) {
					return this.evaluateReadPath(child.children[0], sourceDir, sourceUri, seen);
				}
				throw new UnresolvableReadPath(`a ${child.type} in a read path needs the configuration evaluated`);
			}));
			return parts.join('');
		}
		// A conditional, a for expression, a reference other than a local and the like have a value only once the
		// configuration is evaluated.
		throw new UnresolvableReadPath(`a ${token.type} in a read path needs the configuration evaluated`);
	}

	private async buildDependencyTree(): Promise<void> {
		if (!this.workspaceRoot) return;

		// Discover both unit and explicit stack entrypoints.
		const configs = await this.findTerragruntConfigs(this.workspaceRoot);

		// First pass: Load and parse all configs
		for (const uri of configs) {
			const doc = await this.getParsedDocument(uri);
			if (doc) {
				await this.updateConfigMap(doc);
			}
		}
		this.syncConfigRelationships();

		// Second pass: verify that the graph is closed over every authored edge.
		for (const [uri, config] of this.configMap.entries()) {
			for (const depUri of [...config.includes, ...config.dependencies, ...config.reads]) {
				if (!this.configMap.has(depUri)) {
					throw new Error(`Missing configuration ${depUri} referenced from ${uri}`);
				}
			}
		}
		for (const config of this.configMap.values()) {
			const reading = new Set<string>();
			for (const [unitUri, contexts] of this.configContexts) {
				if (!contexts.has(config.uri)) continue;
				for (const readUri of this.collectReading(unitUri, config.uri, new Set())) reading.add(readUri);
			}
			config.reading = [...reading].sort();
			config.external = this.isExternal(config.uri);
		}

		const rootUri = this.workspaceRoot;
		const rootData: TerragruntConfig = {
			uri: rootUri,
			content: '',
			includes: [],
			dependencies: [],
			reads: [],
			referencedBy: [],
			includedBy: [],
			dependedOnBy: [],
			readBy: [],
			reading: [],
			external: false,
			sourcePath: URI.parse(rootUri).fsPath,
			targetPath: URI.parse(rootUri).fsPath,
			dependencyType: 'root'
		};
		this.configTreeRoot = new TreeNode(rootData, path.basename(URI.parse(rootUri).fsPath), 'workspace');
		const roots = [...this.configMap.values()].filter(config => config.referencedBy.length === 0);
		if (roots.length === 0 && this.configMap.size > 0) {
			throw new Error('Configuration graph has no roots; check for include or dependency cycles');
		}
		for (const config of roots) {
			const contextual = this.contextualConfig(config.uri, config);
			const node = this.configTreeRoot.addChild(contextual, this.formatPath(config.uri), config.dependencyType);
			await this.traverseConfigTree(node, config.uri, new Set());
		}
	}

	private contextualConfig(unitUri: string, config: TerragruntConfig): TerragruntConfig {
		const relationships = this.relationshipsFor(unitUri, config);
		return {
			...config,
			includes: [...relationships.includes],
			dependencies: [...relationships.dependencies],
			reads: [...relationships.reads],
			reading: this.collectReading(unitUri, config.uri, new Set()),
			external: this.isExternal(config.uri)
		};
	}

	private collectReading(unitUri: string, uri: string, ancestry: Set<string>): string[] {
		const contextKey = `${unitUri}\0${uri}`;
		if (ancestry.has(contextKey)) throw new Error(`Reading cycle detected at ${uri}`);
		const config = this.configMap.get(uri);
		if (!config) throw new Error(`Cannot collect reading lineage for missing configuration ${uri}`);
		const relationships = this.relationshipsFor(unitUri, config);
		const nextAncestry = new Set(ancestry);
		nextAncestry.add(contextKey);
		const reading = new Set(relationships.reads);
		for (const includeUri of relationships.includes) {
			for (const transitiveUri of this.collectReading(unitUri, includeUri, nextAncestry)) reading.add(transitiveUri);
		}
		for (const readUri of relationships.reads) {
			if (!this.configMap.has(readUri)) throw new Error(`Reading lineage references missing file ${readUri}`);
		}
		for (const readUri of relationships.configurations) {
			for (const transitiveUri of this.collectReading(readUri, readUri, nextAncestry)) reading.add(transitiveUri);
		}
		return [...reading].sort();
	}

	private isExternal(uri: string): boolean {
		if (!this.workspaceRoot) throw new Error('Cannot classify an external configuration without a workspace root');
		const relative = path.relative(URI.parse(this.workspaceRoot).fsPath, URI.parse(uri).fsPath);
		return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
	}

	private async traverseConfigTree(
		startNode: TreeNode<TerragruntConfig>,
		unitUri: string,
		ancestry: Set<string>
	): Promise<void> {
		const traverseNode = async (
			treeNode: TreeNode<TerragruntConfig>,
			contextUnitUri: string,
			ancestors: Set<string>
		): Promise<void> => {
			const config = treeNode.data;
			const contextKey = `${contextUnitUri}\0${config.uri}`;
			if (ancestors.has(contextKey)) {
				throw new Error(`Configuration cycle detected at ${config.uri}`);
			}
			const nextAncestors = new Set(ancestors);
			nextAncestors.add(contextKey);

			// Add outputs if they exist
			if (config.outputs && config.outputs.size > 0) {
				const outputsNode = treeNode.addChild(
					config,
					"outputs",
					"outputs"
				);

				for (const [outputName, outputValue] of config.outputs.entries()) {
					let displayValue = '';
					if (outputValue.value !== null && outputValue.value !== undefined) {
						if (typeof outputValue.value === 'string') {
							try {
								const parsed = parseJsonDocument(outputValue.value);
								if (Array.isArray(parsed)) {
									displayValue = `[${parsed.length} items]`;
									const outputNode = outputsNode.addChild(
										config,
										`${outputName}: ${displayValue}`,
										`output:${outputValue.type}`
									);
									parsed.forEach(item => {
										outputNode.addChild(
											config,
											String(item),
											'output:item'
										);
									});
									continue;
								}
								displayValue = JSON.stringify(parsed, null, 2);
							} catch {
								displayValue = outputValue.value;
							}
						} else {
							displayValue = JSON.stringify(outputValue.value, null, 2);
						}
					}

					outputsNode.addChild(
						config,
						`${outputName}: ${displayValue}`,
						`output:${outputValue.type}`
					);
				}
			}

			// Follow dependencies away from each entrypoint so the visual direction
			// matches the authored relationship (consumer/stack -> dependency/component).
			for (const refUri of [...config.includes, ...config.dependencies, ...config.reads]) {
				const refConfig = this.configMap.get(refUri);
				if (!refConfig) {
					throw new Error(`Configuration graph references an unloaded document: ${refUri}`);
				}

				// Check if this child has already been processed to avoid cycles
				const existingChild = treeNode.children.find(child => child.data.uri === refUri);
				if (!existingChild) {
					const relationshipType = config.includes.includes(refUri)
						? 'include'
						: config.reads.includes(refUri)
							? 'read'
						: refConfig.dependencyType === 'unit' || refConfig.dependencyType === 'stack'
							? refConfig.dependencyType
							: 'dependency';
					// Includes and generated stack components can have relationships
					// authored in the current unit context. Ordinary read/dependency
					// targets are configurations in their own right.
					const childUnitUri = this.configContexts.get(contextUnitUri)?.has(refUri)
						? contextUnitUri
						: refUri;
					const childNode = treeNode.addChild(
						this.contextualConfig(childUnitUri, refConfig),
						this.formatPath(refConfig.uri),
						relationshipType
					);
					await traverseNode(childNode, childUnitUri, nextAncestors);
				}
			}
		};

		await traverseNode(startNode, unitUri, ancestry);
	}

	private formatPath(uri: string): string {
		if (!this.workspaceRoot) return uri;
		const fullPath = URI.parse(uri).fsPath;
		const rootPath = URI.parse(this.workspaceRoot).fsPath;
		return path.relative(rootPath, fullPath);
	}

	async findTerragruntConfigs(rootDir: string): Promise<string[]> {
		const configs: string[] = [];
		const fsRootDir = URI.parse(rootDir).fsPath;  // Convert URI to filesystem path
		const ignoredDirectories = new Set([
			'.git',
			'.scrap',
			'.terraform',
			'.terragrunt-cache',
			'.trash',
			'node_modules'
		]);

		const scan = async (dir: string) => {
			const entries = await fs.readdir(dir, { withFileTypes: true });

			for (const entry of entries) {
				const fullPath = path.join(dir, entry.name);

				if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) {
					await scan(fullPath);
				} else if (entry.isFile() && (entry.name === 'terragrunt.hcl' || entry.name === 'terragrunt.stack.hcl')) {
					configs.push(URI.file(fullPath).toString());
				}
			}
		};

		await fs.access(fsRootDir);
		await scan(fsRootDir);

		return configs.sort();
	}

	setWorkspaceRoot(root: string) {
		this.workspaceRoot = root;
	}

	/** @returns the workspace root URI set by {@link setWorkspaceRoot}, or null before one is set. */
	getWorkspaceRoot(): string | null {
		return this.workspaceRoot;
	}

	/** Runs a change to the graph once every change queued before it has settled, whether or not they failed. */
	private serializeGraphUpdate<T>(update: () => Promise<T>): Promise<T> {
		const result = this.graphUpdates.then(update, update);
		this.graphUpdates = result.catch(() => undefined);
		return result;
	}

	addDocument(document: ParsedDocument): Promise<void> {
		// The document is registered now and not when its turn comes: it is what the workspace reads for this URI
		// from here on, and a document closed while its change waits must not be registered again after it.
		this.documents.set(document.getUri(), document);
		return this.serializeGraphUpdate(() => this.applyDocument(document));
	}

	private async applyDocument(document: ParsedDocument): Promise<void> {
		const uri = document.getUri();

		// Re-resolve every unit whose context contains this file. An included
		// configuration can produce different paths for each unit, so updating a
		// single URI in isolation would leave those contextual relationships stale.
		const affectedUnits = new Set<string>();
		if (this.configContexts.has(uri)) affectedUnits.add(uri);
		for (const [unitUri, contexts] of this.configContexts) {
			if (contexts.has(uri)) affectedUnits.add(unitUri);
		}
		if (affectedUnits.size === 0) affectedUnits.add(uri);
		const previousContexts = new Map<string, Map<string, ConfigRelationships>>();
		for (const unitUri of affectedUnits) {
			const previous = this.configContexts.get(unitUri);
			if (previous) previousContexts.set(unitUri, previous);
		}
		for (const unitUri of affectedUnits) this.configContexts.delete(unitUri);
		try {
			for (const unitUri of affectedUnits) {
				const unitDocument = unitUri === uri ? document : await this.getParsedDocument(unitUri);
				if (unitDocument) await this.updateConfigMap(unitDocument, new Set(), unitUri);
			}
			this.syncConfigRelationships();
		} catch (error) {
			for (const unitUri of affectedUnits) this.configContexts.delete(unitUri);
			for (const [unitUri, contexts] of previousContexts) this.configContexts.set(unitUri, contexts);
			this.syncConfigRelationships();
			throw error;
		}
	}

	refreshDependencyTree(): Promise<TreeNode<TerragruntConfig> | undefined> {
		return this.serializeGraphUpdate(async () => {
			this.configTreeRoot = undefined;
			this.configMap.clear();
			this.configContexts.clear();
			await this.buildDependencyTree();
			return this.configTreeRoot;
		});
	}

	private getDependencyName(block: Token): string | undefined {
		const param = block.children.find(c => c.type === 'parameter');
		return param?.value?.toString();
	}

	private decodeUri(uri: string): string {
		const decoded = URI.parse(uri);
		return decoded.fsPath;
	}

	private async loadDocument(uri: string): Promise<ParsedDocument | undefined> {
		if (this.documents.has(uri)) {
			return this.documents.get(uri);
		}

		const fsPath = this.decodeUri(uri);
		const stats = await fs.stat(fsPath);
		let actualPath = fsPath;

		if (stats.isDirectory()) {
			const unitPath = path.join(fsPath, 'terragrunt.hcl');
			const stackPath = path.join(fsPath, 'terragrunt.stack.hcl');
			const [hasUnit, hasStack] = await Promise.all([this.fileExists(unitPath), this.fileExists(stackPath)]);
			if (hasUnit && hasStack) throw new Error(`Ambiguous configuration directory: ${fsPath}`);
			if (!hasUnit && !hasStack) throw new Error(`No Terragrunt unit or stack configuration in ${fsPath}`);
			actualPath = hasUnit ? unitPath : stackPath;
			uri = URI.file(actualPath).toString();
			if (this.documents.has(uri)) return this.documents.get(uri);
		}

		const content = await fs.readFile(actualPath, 'utf-8');
		const document = new ParsedDocument(this, uri, content);
		this.documents.set(uri, document);
		return document;
	}

	removeDocument(uri: string) {
		// Closing an editor document does not remove the configuration from the
		// workspace. Keep its graph state; a later filesystem refresh is what
		// observes an actual deletion.
		this.documents.delete(uri);
	}

	getReferencingConfigs(uri: string): TerragruntConfig[] {
		const config = this.configMap.get(uri);
		if (!config) return [];

		return config.referencedBy
			.map(refUri => this.configMap.get(refUri))
			.filter((c): c is TerragruntConfig => c !== undefined);
	}

	/**
	 * The include, dependency and read edges recorded for a configuration once it has been added.
	 *
	 * @param uri URI of the configuration.
	 * @returns copies of the three URI lists, or undefined when the configuration has not been added.
	 */
	/**
	 * The configurations Terragrunt merges into a unit, highest priority first, by the same rules the unit's module
	 * inputs are checked with: the sibling `terragrunt.autoinclude.hcl`, the unit, then its direct includes from
	 * the last to the first, leaving out any with `merge_strategy = "no_merge"`.
	 *
	 * @param doc the unit.
	 * @returns the URIs in priority order, or the reason the merge cannot be determined or would be refused.
	 * @throws when an include path cannot be resolved or an included configuration cannot be read.
	 */
	async getMergedConfigurations(doc: ParsedDocument): Promise<{ configurations: string[] } | { reason: string }> {
		const ast = doc.getAST();
		if (!ast) return { reason: `${doc.getUri()} does not parse` };
		const unitDir = path.dirname(URI.parse(doc.getUri()).fsPath);
		const includes = doc.findIncludeBlocks(ast);
		const includePaths = await Promise.all(includes.map(include => this.resolveIncludePath(include.path, doc.getUri(), unitDir)));
		const merged = await this.mergedConfigurations(doc, includes, includePaths, unitDir);
		return 'reason' in merged ? merged : { configurations: merged.configurations.map(configuration => configuration.getUri()) };
	}

	getRelationships(uri: string): { includes: string[]; dependencies: string[]; reads: string[] } | undefined {
		const config = this.configMap.get(uri);
		if (!config) return undefined;
		return { includes: [...config.includes], dependencies: [...config.dependencies], reads: [...config.reads] };
	}

	getEvaluationContext(uri: string): { referencingConfigs: TerragruntConfig[] } {
		return {
			referencingConfigs: this.getReferencingConfigs(uri)
		};
	}

	async getParsedDocument(uri: string): Promise<ParsedDocument | undefined> {
		if (!this.documents.has(uri)) {
			return await this.loadDocument(uri);
		}
		return this.documents.get(uri);
	}

	// Get all dependencies (both includes and explicit dependencies) for a given config
	async getDependencies(uri: string): Promise<TerragruntConfig[]> {
		const config = this.configMap.get(uri);
		if (!config) {
			// If config isn't loaded yet, try to load it first
			const doc = await this.getParsedDocument(uri);
			if (!doc) return [];
			// After loading, check configMap again
			const loadedConfig = this.configMap.get(uri);
			if (!loadedConfig) return [];
			return [...loadedConfig.includes, ...loadedConfig.dependencies]
				.map(depUri => this.configMap.get(depUri))
				.filter((c): c is TerragruntConfig => c !== undefined);
		}

		// Return both includes and dependencies
		return [...config.includes, ...config.dependencies]
			.map(depUri => this.configMap.get(depUri))
			.filter((c): c is TerragruntConfig => c !== undefined);
	}

	// Get all configs that depend on or include this config
	async getDependents(uri: string): Promise<TerragruntConfig[]> {
		const config = this.configMap.get(uri);
		if (!config) {
			// If config isn't loaded yet, try to load it first
			const doc = await this.getParsedDocument(uri);
			if (!doc) return [];
			// After loading, check configMap again
			const loadedConfig = this.configMap.get(uri);
			if (!loadedConfig) return [];
			return loadedConfig.referencedBy
				.map(refUri => this.configMap.get(refUri))
				.filter((c): c is TerragruntConfig => c !== undefined);
		}

		// Return all configs that reference this one
		return config.referencedBy
			.map(refUri => this.configMap.get(refUri))
			.filter((c): c is TerragruntConfig => c !== undefined);
	}

	getConfigTreeRoot(): TreeNode<TerragruntConfig> | undefined {
		return this.configTreeRoot;
	}
}
