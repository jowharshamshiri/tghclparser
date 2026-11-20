import type { Location, Position } from 'vscode-languageserver';

import type { CtyNumber } from './cty-number';
import type { CtyType } from './cty-types';
import type { FunctionSignature } from './function-signature';
import type { LocationRange } from './parser';

export class AnError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TGLS Error";
	}
}
export type TokenType =
	// Root elements
	| 'root'
	| 'assignment'

	// Block types
	| 'block'
	| 'dynamic_block'
	| 'locals_block'
	| 'moved_block'
	| 'import_block'
	| 'check_block'
	| 'validation'
	| 'meta_arguments'

	// Identifiers
	| 'identifier'
	| 'block_identifier'
	| 'root_assignment_identifier'
	| 'attribute_identifier'
	| 'object_key'
	| 'reference_identifier'
	| 'function_identifier'

	// Structural elements
	| 'parameter'
	| 'attribute'
	| 'access_chain'
	| 'namespace'

	// Literals
	| 'string_lit'
	| 'number_lit'
	| 'boolean_lit'
	| 'null_lit'
	| 'array_lit'
	| 'object'

	// References and interpolation
	| 'reference'
	| 'interpolation'
	| 'interpolated_string'
	| 'string_content'

	// Reference types
	| 'dependency_reference'
	| 'dependency_name'
	| 'local_reference'
	| 'module_reference'
	| 'terraform_reference'
	| 'var_reference'
	| 'data_reference'
	| 'path_reference'

	// Expressions
	| 'ternary_expression'
	| 'comparison_expression'
	| 'logical_expression'
	| 'arithmetic_expression'
	| 'null_coalescing'
	| 'unary_expression'
	| 'postfix_expression'
	| 'pipe_expression'
	| 'list_comprehension'
	| 'map_comprehension'
	| 'function_call'
	// A call's final argument expanded with `...` into the elements of a list, set or tuple
	| 'variadic_arguments'

	// Inline function definitions
	| 'inline_function'
	| 'inline_param'
	| 'param_type'
	| 'param_default'
	| 'js_body'

	// Constructors
	| 'type_constructor'
	| 'collection_constructor'

	// Directives
	| 'if_directive'
	| 'for_directive'

	// Comments and whitespace
	| 'block_comment'
	| 'inline_comment'
	| 'directive_comment'
	| 'documentation_comment'
	| 'whitespace'

	// Meta arguments
	| 'meta_count'
	| 'meta_for_each'
	| 'meta_depends_on'
	| 'meta_provider'
	| 'meta_lifecycle'

	// Special tokens
	| 'inheritance'
	| 'splat_expression'
	| 'index_expression'
	| 'member_access'

	// Language server specific
	| 'unknown';
export type ValueType =
	| PrimitiveValueType
	| ComplexValueType
	| ExpressionValueType;

export type TerragruntFileKind = 'unit' | 'stack' | 'values' | 'unit-autoinclude' | 'stack-autoinclude';

export type PrimitiveValueType =
	| 'string'
	| 'number'
	| 'boolean'
	| 'null';

export type ComplexValueType =
	| 'array'
	| 'object'
	| 'function'
	| 'block'
	| 'type_constructor'
	| 'collection_constructor'
	| 'directive'
	| 'meta_argument';

export type ExpressionValueType =
	| 'ternary'
	| 'comparison'
	| 'logical'
	| 'arithmetic'
	| 'null_coalescing'
	| 'unary'
	| 'postfix'
	| 'pipe'
	| 'list_comprehension'
	| 'map_comprehension'
	| 'interpolation'
	| 'reference';

export class Token {
	readonly id: number;
	type: TokenType;
	value: string | number | boolean | null;
	location: LocationRange;
	children: Token[];
	parent: Token | null;
	decorators?: TokenDecorator[];
	/** Set on inline_param tokens declared as `...rest`. */
	variadic?: boolean;

	constructor(
		id: number,
		type: TokenType,
		value: string | number | boolean | null,
		location: LocationRange
	) {
		this.id = id;
		this.type = type;
		this.value = value;
		this.location = location;
		this.children = [];
		this.parent = null;
		this.decorators = [];
	}

	get startPosition(): Position {
		return {
			line: this.location.start.line - 1,
			character: this.location.start.column - 1
		};
	}

	get endPosition(): Position {
		return {
			line: this.location.end.line - 1,
			character: this.location.end.column - 1
		};
	}

	getDisplayText(): string {
		if (this.value === null) return '';
		return String(this.value);
	}
}

/**
 * The plain string written for a member of a block, object or root, such as the `backend` that selects a
 * `remote_state` config's keys.
 *
 * @param container a block, object or root token.
 * @param name the key to look for among its direct members.
 * @returns the key's value when it is a plain string, else undefined.
 */
export function plainStringMember(container: Token | null | undefined, name: string): string | undefined {
	const member = container?.children.find(child => (child.type === 'attribute' || child.type === 'assignment') && child.getDisplayText() === name);
	const value = member?.children.find(child => child.type !== 'attribute_identifier' && child.type !== 'root_assignment_identifier');
	return value?.type === 'string_lit' ? String(value.value) : undefined;
}

/**
 * Recognises a call to `merge`, whose object arguments become the keys of one value.
 *
 * @param token any token.
 * @returns true for a `merge(...)` function call.
 */
export function isMergeCall(token: Token | null | undefined): boolean {
	return token?.type === 'function_call' && token.value === 'merge';
}

/**
 * The object literals whose keys a value has: the value itself when it is an object literal, or each object literal
 * a `merge(...)` call is given, through nested calls, in argument order. Other arguments, such as references, add
 * keys that cannot be read here.
 *
 * @param value a value token.
 * @returns the object literals, empty when the value is neither an object literal nor a `merge(...)` call.
 */
export function mergedObjectLiterals(value: Token | null | undefined): Token[] {
	if (value?.type === 'object') return [value];
	if (!value || !isMergeCall(value)) return [];
	return value.children.filter(child => child.type !== 'function_identifier').flatMap(mergedObjectLiterals);
}

export enum PositionContext {
	Block,
	Function,
	Attribute,
	Parameter,
	Root,
	RootAssignment,
	Reference,
	Unknown
}

export interface DecoratorTypePatterns {
	GIT_SSH_URL: RegExp;
	GIT_HTTPS_URL: RegExp;
	TERRAFORM_REGISTRY_URL: RegExp;
	S3_URL: RegExp;
	HTTPS_URL: RegExp;
	FILE_PATH: RegExp;
	EMAIL: RegExp;
	IP_ADDRESS: RegExp;
	DATE: RegExp;
	TIME: RegExp;
	UUID: RegExp;
}

export interface TokenDecorator {
	type: 'git_ssh_url' | 'git_https_url' | 'terraform_registry_url' | 's3_url' | 'https_url' |
	'file_path' | 'email' | 'ip_address' | 'date' | 'time' | 'uuid';
	startIndex: number;
	endIndex: number;
}

export const DECORATOR_PATTERNS: DecoratorTypePatterns = {
	GIT_SSH_URL: /git@[\w\-.]+:[\w\-./]+\.git(?:\/\/[\w\-./]+)?(?:\?ref=[\w\-.]+)?/,
	GIT_HTTPS_URL: /https:\/\/[\w\-.]+\/[\w\-./]+\.git(?:\/\/[\w\-./]+)?(?:\?ref=[\w\-.]+)?/,
	TERRAFORM_REGISTRY_URL: /(?:registry\.terraform\.io|app\.terraform\.io)\/[\w\-./]+/,
	S3_URL: /s3:\/\/[\w\-./]+/,
	HTTPS_URL: /https?:\/\/(?!registry\.terraform\.io|app\.terraform\.io)[\w\-.@:/]+(?:\?[\w=&.-]+)?/,
	FILE_PATH: /(?:\/|[A-Z]:\\|\\\\|\.{1,2}\/|\.{1,2}\\|\.[A-Z])[\w\-./\\]*/i,
	EMAIL: /\b[\w.%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
	IP_ADDRESS: /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
	DATE: /\b\d{4}-\d{2}-\d{2}\b/,
	TIME: /\b\d{2}:\d{2}:\d{2}\b/,
	UUID: /\b[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89aAbB][a-f0-9]{3}-[a-f0-9]{12}\b/
};

export interface AttributeDefinition {
	name: string;
	description: string;
	required: boolean;
	types: ValueType[];
	validation?: {
		pattern?: string;
		min?: number;
		max?: number;
		allowedValues?: any[];
		customValidator?: (value: any) => boolean;
	};
	/** The keys an object value takes, whatever else it holds. */
	attributes?: AttributeDefinition[];
	/** The block type whose attributes an object value takes, for the attribute form of a block such as `remote_state`. */
	attributesOf?: string;
	/** The block type whose attributes every value of a map takes, for the attribute form of a labeled block such as `generate`. */
	elementsOf?: string;
	/** Further keys an object value takes, chosen by the literal string value of another key. */
	variants?: AttributeVariants;
	deprecated?: boolean;
	deprecationMessage?: string;
	fileKinds?: TerragruntFileKind[];
}

/** The keys an object-valued attribute takes in addition to its own, selected by the value of another key. */
export interface AttributeVariants {
	/** The key whose literal string value selects the keys, such as `backend` or `key_provider`. */
	selector: string;
	/** `sibling` when the selector is written beside the attribute, `self` when it is written inside its own value. */
	scope: 'sibling' | 'self';
	/** The keys for each value of the selector. */
	attributes: Record<string, AttributeDefinition[]>;
}

export interface ParameterDefinition {
	name: string;
	types: ValueType[];
	required: boolean;
	description?: string;
	validation?: {
		pattern?: string;
		min?: number;
		max?: number;
		allowedValues?: any[];
	};
}

export interface BlockDefinition {
	type: string;
	parameters?: ParameterDefinition[];
	attributes?: AttributeDefinition[];
	blocks?: BlockDefinition[];
	min?: number;
	max?: number;
	description?: string;
	arbitraryAttributes?: boolean;
	fileKinds?: TerragruntFileKind[];
	validation?: {
		requiredAttributes?: string[];
		mutuallyExclusive?: string[][];
		requiredChoice?: string[][];
	};
}

export interface FunctionParameter {
	name: string;
	types: ValueType[];
	required: boolean;
	description?: string;
	variadic?: boolean;
	defaultValue?: any;
	validation?: {
		pattern?: string;
		min?: number;
		max?: number;
		allowedValues?: any[];
	};
}

export interface FunctionReturnType {
	types: ValueType[];
	description?: string;
	validation?: {
		pattern?: string;
		min?: number;
		max?: number;
		allowedValues?: any[];
	};
}

export interface FunctionDefinition {
	name: string;
	description: string;
	parameters: FunctionParameter[];
	returnType: FunctionReturnType;
	examples?: string[];
	deprecated?: boolean;
	deprecationMessage?: string;
}

/** A function Terragrunt itself defines, with the go-cty parameters HCL counts and converts its arguments by. */
export interface BuiltinFunctionDefinition extends FunctionDefinition {
	signature: FunctionSignature;
}


export interface ResolvedReference {
	value: RuntimeValue<ValueType>;
	source: string;
	found: boolean;
}

export interface RuntimeValue<T extends ValueType> {
	type: T;
	value: RuntimeValueType<T>;
	/**
	 * The value's go-cty type where its shape does not give it: a null's, and a list's, set's or map's, which an
	 * `array` or `object` holds. A tuple's and an object's type is that of what they hold, so they carry none.
	 */
	ctyType?: CtyType;
	/** Set on a value sops stored encrypted, read from a file that could not be decrypted: there, but not to be shown. */
	encrypted?: true;
	/**
	 * Set on a placeholder for an element of a list or object, or a local read by `read_terragrunt_config`, whose value
	 * cannot be known yet: what it holds is why. Its siblings stay readable; reading it, or computing from anything
	 * holding it, raises that error.
	 */
	unresolved?: Error;
}

/** What a sops read gives back: the decrypted document, or the encrypted one when the decrypt failed and the caller asked for it. */
export interface SopsRead {
	content: string;
	encrypted: boolean;
}

export type RuntimeValueType<T extends ValueType> =
	T extends 'string' ? string :
	T extends 'number' ? CtyNumber :
	T extends 'boolean' ? boolean :
	T extends 'null' ? null :
	T extends 'array' ? RuntimeValue<ValueType>[] :
	T extends 'object' | 'block' ? Map<string, RuntimeValue<ValueType>> :
	T extends 'function' ? (args: RuntimeValue<ValueType>[]) => RuntimeValue<ValueType> :
	T extends ExpressionValueType ? RuntimeValue<ValueType> :
	T extends 'directive' ? DirectiveInfo :
	T extends 'meta_argument' ? MetaArgumentInfo :
	never;


export type EvaluatedValue = RuntimeValue<ValueType>;


// export interface DependencyInfo {
// 	sourcePath: string;
// 	targetPath: string;
// 	block: Token;
// }

export interface DirectiveInfo {
	type: 'if' | 'for' | 'else' | 'endif';
	location: Location;
	content?: string;
}

export interface MetaArgumentInfo {
	type: 'count' | 'for_each' | 'depends_on' | 'provider' | 'lifecycle';
	value: RuntimeValue<ValueType>;
	location: Location;
}

export type FunctionImplementation = (args: RuntimeValue<ValueType>[], context: FunctionContext) => Promise<RuntimeValue<ValueType> | undefined>;

export interface FunctionContext {
	workingDirectory: string;
	environmentVariables: Record<string, string>;
	document: {
		uri: string;
		content: string;
	};
	terraformCommand?: string;
	terraformCliArgs?: string[];
	/** The source `--source` names, which get_terragrunt_source_cli_flag() answers; empty when none is named. */
	terragruntSource?: string;
	experiments?: string[];
	workspaceTrusted?: boolean;
	workspaceRoot?: string;
	assertTrusted?: (operation: string) => void;
	assertPathAllowed?: (target: string) => Promise<void>;
	fs?: {
		access: (path: string) => Promise<void>;
	};
	// Config-evaluation hooks supplied by the semantic evaluator. Every optional
	// field is a real callable; absence means the surrounding evaluator did not
	// provide it, which is a hard error for functions that require it.
	terragruntDir?: string;
	originalTerragruntDir?: string;
	/**
	 * What Terragrunt's include functions answer about. `original` is this configuration's directory when it is
	 * evaluated as one a unit includes, and they answer about it whatever label they are given. `named` holds the
	 * directories of the configurations this one includes, by label.
	 */
	includes?: { original?: string; named: Map<string, string> };
	/**
	 * The run's Git repository roots by the directories walked to them, as Terragrunt memoizes them for a run, so a
	 * repository made while the run goes on is not seen. Without it every lookup walks afresh.
	 */
	repoRoots?: Map<string, string>;
	/** What get_working_dir() answers: the directory Terragrunt runs OpenTofu in for the unit being evaluated. */
	unitWorkingDirectory?: () => Promise<string>;
	readTerragruntConfig?: (relativePath: string) => Promise<RuntimeValue<ValueType> | undefined>;
	readTFVarsFile?: (relativePath: string) => Promise<RuntimeValue<ValueType> | undefined>;
	runCommand?: (program: string, args: string[]) => Promise<string>;
	decryptSopsFile?: (filePath: string) => Promise<SopsRead>;
	evaluateFunction?: (name: string, args: RuntimeValue<ValueType>[]) => Promise<RuntimeValue<ValueType>>;
}

export interface FunctionGroup {
	namespace: string;
	functions: Record<string, FunctionImplementation>;
}

export interface TerragruntConfig {
	// Basic config info
	uri: string;                   // URI of this config file
	content: string;              // Raw content of the file

	// Relationship tracking
	includes: string[];           // URIs of included configs
	dependencies: string[];       // URIs of explicit dependencies
	reads: string[];              // URIs of files consumed while evaluating the config
	reading?: string[];           // Complete transitive set reported by current Terragrunt discovery
	referencedBy: string[];      // URIs of configs that include/depend on this one
	includedBy: string[];         // URIs of configs that include this config
	dependedOnBy: string[];       // URIs of configs that depend on this config
	readBy: string[];             // URIs of configs that read this file

	// Relationship source and target metadata
	sourcePath: string;          // Path of the config file containing the dependency reference
	targetPath: string;          // Resolved path of the dependency target
	block?: Token;              // Token containing the dependency or include block

	// Additional metadata
	dependencyType: 'root' | 'include' | 'dependency' | 'read' | 'stack' | 'unit';
	parameterValue?: string;    // For dependencies, the name parameter value
	external?: boolean;         // Whether this node resolves outside the workspace root

	outputs?: Map<string, RuntimeValue<ValueType>>;
}

// Helper functions for creating TerragruntConfig objects
export const createDependencyConfig = (
	uri: string,
	content: string,
	sourcePath: string,
	targetPath: string,
	block: Token,
	parameterValue?: string,
	outputs?: Map<string, RuntimeValue<ValueType>>
): TerragruntConfig => ({
	uri,
	content,
	includes: [],
	dependencies: [],
	reads: [],
	referencedBy: [],
	includedBy: [],
	dependedOnBy: [],
	readBy: [],
	sourcePath,
	targetPath,
	block,
	dependencyType: 'dependency',
	parameterValue,
	outputs
});

export const createIncludeConfig = (
	uri: string,
	content: string,
	sourcePath: string,
	targetPath: string,
	block: Token,
	outputs?: Map<string, RuntimeValue<ValueType>>
): TerragruntConfig => ({
	uri,
	content,
	includes: [],
	dependencies: [],
	reads: [],
	referencedBy: [],
	includedBy: [],
	dependedOnBy: [],
	readBy: [],
	sourcePath,
	targetPath,
	block,
	dependencyType: 'include',
	outputs
});

export class TreeNode<T> {
	data: T;
	name: string;
	type: string;
	children: TreeNode<T>[];

	constructor(data: T, name: string, type: string) {
		this.data = data;
		this.children = [];
		this.name = name;
		this.type = type;
	}

	addChild(data: T, name: string, type: string): TreeNode<T> {
		const child = new TreeNode(data, name, type);
		this.children.push(child);
		return child;
	}

	async preOrderTraversal(callback: (node: TreeNode<T>, depth: number, parent: TreeNode<T> | null) => Promise<boolean>): Promise<number> {
		const result = await this._preOrderTraversalHelper(callback, 0, null);
		return result.maxDepth;
	}

	private async _preOrderTraversalHelper(
		callback: (node: TreeNode<T>, depth: number, parent: TreeNode<T> | null) => Promise<boolean>,
		currentDepth: number,
		parent: TreeNode<T> | null
	): Promise<{ maxDepth: number; shouldContinue: boolean; }> {
		const continueTraversal = await callback(this, currentDepth, parent);
		if (!continueTraversal) {
			return { maxDepth: currentDepth, shouldContinue: false };
		}

		let maxDepth = currentDepth;
		let shouldContinue = true;

		for (const child of this.children) {
			const childResult = await child._preOrderTraversalHelper(callback, currentDepth + 1, this);
			maxDepth = Math.max(maxDepth, childResult.maxDepth);

			if (!childResult.shouldContinue) {
				shouldContinue = false;
				break;
			}
		}

		return { maxDepth, shouldContinue };
	}

	async breadthFirstTraversal(callback: (node: TreeNode<T>, depth: number, parent: TreeNode<T> | null) => Promise<boolean>): Promise<void> {
		const queue: Array<{ node: TreeNode<T>, depth: number, parent: TreeNode<T> | null }> = [];
		queue.push({ node: this, depth: 0, parent: null });

		while (queue.length > 0) {
			const current = queue.shift()!;
			const { node, depth, parent } = current;

			const continueTraversal = await callback(node, depth, parent);

			if (!continueTraversal) {
				return;
			}

			node.children.forEach(child => {
				queue.push({ node: child, depth: depth + 1, parent: node });
			});
		}
	}
	

	toString(): string {
		let result = '';
		this._printTreeHelper(this, "", true, (line) => {
			result += `${line  }\n`;
		});
		return result;
	}
	
	private _printTreeHelper(
		node: TreeNode<T>, 
		prefix: string, 
		isLastChild: boolean,
		output: (line: string) => void
	): void {
		// Print the current node
		output(`${prefix}${isLastChild ? "└── " : "├── "}[${node.type}] ${node.name}`);
	
		// Update the prefix for children
		const newPrefix = prefix + (isLastChild ? "    " : "│   ");
	
		// Recursively print each child
		for (let i = 0; i < node.children.length; i++) {
			const isLast = i === node.children.length - 1;
			this._printTreeHelper(node.children[i], newPrefix, isLast, output);
		}
	}
}
