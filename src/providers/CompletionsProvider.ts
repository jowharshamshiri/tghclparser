import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { CompletionItem, Position } from 'vscode-languageserver';
import { CompletionItemKind, InsertTextFormat, MarkupKind } from 'vscode-languageserver';
import { URI } from 'vscode-uri';

import type { HclToken } from '../hcl-scanner';
import { scanHclTokens } from '../hcl-scanner';
import { escapeMarkdownText, markdownCode } from '../markdown';
import type { AttributeDefinition, BlockDefinition, RuntimeValue, Token, ValueType } from '../model';
import { mergedObjectLiterals } from '../model';
import type { ModuleType, ModuleVariableTypeKind } from '../module-variables';
import { anyType, moduleTypeKind } from '../module-variables';
import type { ParsedDocument } from '../ParsedDocument';
import type { Schema } from '../Schema';
import { typeAt, valueAt, valueSummary } from '../value-types';

/**
 * A construct the cursor sits inside. `<inputs>` is the root `inputs = {` object, `<expression>` any other brace
 * object and `<array>` a bracket, each carrying the key it is assigned to when one is on the same line.
 */
interface BlockFrame {
	/** The block type from its header, or `<inputs>`, `<expression>` or `<array>` for a construct with none. */
	type: string;
	/** The block's quoted label, such as `root` in `include "root" {`. */
	label?: string;
	/** The key the brace or bracket is assigned to, when `key =` precedes it on the same line. */
	key?: string;
	/** The offset of the opening brace or bracket. */
	open: number;
}

/** A call or parenthesis the cursor sits inside, which completion only follows through for `merge`. */
interface CallFrame {
	/** True for a `merge(` call, whose object arguments take the key the call is assigned to. */
	merge: boolean;
	/** The key a `merge(` call's value is assigned to, inherited by a `merge(` nested directly in another. */
	key?: string;
	/** How many block frames were open when the call opened, so a brace closing them discards it. */
	depth: number;
}

/**
 * @param frame a frame enclosing the cursor.
 * @returns true when the frame is an object or list value rather than a block or `inputs`.
 */
const isValueFrame = (frame: BlockFrame): boolean => frame.type === '<expression>' || frame.type === '<array>';

/** Matches a line that assigns a value to a bare or quoted key, up to the `=`, capturing the key either way. */
const keyPrefix = /^\s*(?:"([^"]*)"|([\w-]+))\s*=\s*$/;

/** A partly typed reference to a variable of an enclosing `for` expression. */
interface ForVariableReference {
	name: string;
	/** The offset of the `[` or `{` that opens the `for` expression declaring it. */
	open: number;
	/** True for the value variable, false for the key or index variable of `for k, v`. */
	isValue: boolean;
	/** The names typed after the variable, before the partial one. */
	parts: string[];
	/** The name typed so far at the cursor. */
	partial: string;
}

interface CursorContext {
	beforeCursor: string;
	lineBeforeCursor: string;
	blocks: BlockFrame[];
	inComment: boolean;
	inString: boolean;
}

export class CompletionsProvider {
	constructor(private readonly schema: Schema) {}

	async getCompletions(
		documentText: string,
		position: Position,
		_token: Token | null,
		document: ParsedDocument
	): Promise<CompletionItem[]> {
		const context = this.contextAt(documentText, position);
		if (context.inComment) return [];

		const dependencyPath = this.dependencyPathAt(context);
		if (dependencyPath !== undefined) return this.dependencyPathItems(dependencyPath, position, document);

		const reference = this.referenceAtCursor(context.beforeCursor);
		if (reference) return this.referenceCompletions(reference, documentText, document);

		const forVariable = this.forVariableAtCursor(context.beforeCursor);
		if (forVariable) return this.forVariableCompletions(forVariable, document);

		const expression = this.isExpressionPosition(context);
		const structural = context.lineBeforeCursor.trim().match(/^([\w-]*)$/)?.[1];
		const completions: CompletionItem[] = [];

		if (structural !== undefined && !context.inString) {
			const current = context.blocks.at(-1);
			const inInputs = context.blocks.some(frame => frame.type === '<inputs>');
			if (!current) {
				completions.push(...this.blockItems(this.schema.getRootBlockDefinitions(document.getUri()), structural));
				completions.push(...this.attributeItems(this.schema.getRootAttributeDefinitions(document.getUri()), structural));
			} else if (current.type === '<inputs>') {
				completions.push(...this.moduleVariableItems(document, structural));
			} else if (inInputs) {
				if (current.type === '<expression>') completions.push(...this.nestedInputItems(document, context.blocks, structural));
			} else if (context.blocks.some(isValueFrame)) {
				completions.push(...this.objectKeyItems(context.blocks, documentText, document.getUri(), structural));
			} else {
				const definition = this.definitionForFrame(current, context.blocks.at(-2), document.getUri());
				if (definition) {
					completions.push(...this.attributeItems(definition.attributes ?? [], structural));
					completions.push(...this.blockItems(this.nestedBlocks(definition, current, context.blocks.at(-2)), structural));
				}
			}
		}

		if (expression) {
			const partial = context.beforeCursor.match(/[\w.]*$/)?.[0] ?? '';
			completions.push(...this.inlineFunctionItems(partial, document));
			completions.push(...this.functionItems(partial));
			completions.push(...this.namespaceItems(partial, documentText));
		}

		return this.unique(completions);
	}

	isRootContext(documentText: string, position: Position): boolean {
		const context = this.contextAt(documentText, position);
		return context.blocks.length === 0 && !context.inString && !context.inComment;
	}

	isBlockTypeContext(documentText: string, position: Position): boolean {
		const context = this.contextAt(documentText, position);
		return context.blocks.length === 0 && !context.inString && /^\s*[\w-]*$/.test(context.lineBeforeCursor);
	}

	isReferenceContext(documentText: string, position: Position): boolean {
		return this.referenceAtCursor(this.contextAt(documentText, position).beforeCursor) !== undefined;
	}

	isInterpolationContext(documentText: string, position: Position): boolean {
		const before = this.contextAt(documentText, position).beforeCursor;
		const start = before.lastIndexOf('${');
		return start >= 0 && before.lastIndexOf('}') < start;
	}

	isFunctionContext(documentText: string, position: Position): boolean {
		return /[\w.]+\([^)]*$/.test(this.contextAt(documentText, position).beforeCursor);
	}

	isStringLiteralContext(documentText: string, position: Position): boolean {
		return this.contextAt(documentText, position).inString;
	}

	isExpressionContext(documentText: string, position: Position): boolean {
		return this.isExpressionPosition(this.contextAt(documentText, position));
	}

	isBlockParameterContext(documentText: string, position: Position): boolean {
		return /^\s*[\w-]+\s+"[^"]*$/.test(this.contextAt(documentText, position).lineBeforeCursor);
	}

	isNestedBlockContext(documentText: string, position: Position): boolean {
		const context = this.contextAt(documentText, position);
		return context.blocks.length > 0 && /^\s*[\w-]*$/.test(context.lineBeforeCursor);
	}

	isBlockAttributeNameContext(documentText: string, position: Position): boolean {
		return this.isNestedBlockContext(documentText, position);
	}

	isBlockAttributeValueContext(documentText: string, position: Position): boolean {
		return /=\s*[^\n]*$/.test(this.contextAt(documentText, position).lineBeforeCursor);
	}

	isCommentContext(documentText: string, position: Position): boolean {
		return this.contextAt(documentText, position).inComment;
	}

	isPartialContext(documentText: string, position: Position): boolean {
		return /[\w.-]+$/.test(this.contextAt(documentText, position).lineBeforeCursor);
	}

	isBlockAttributeContext(documentText: string, position: Position): boolean {
		return this.isBlockAttributeNameContext(documentText, position);
	}

	/**
	 * Whether the cursor is inside a dependency's literal `config_path` string, where directories are offered.
	 * @param documentText the full text of the document.
	 * @param position the cursor position.
	 * @returns true when `getCompletions` would offer directories at the position.
	 */
	isDependencyPathContext(documentText: string, position: Position): boolean {
		return this.dependencyPathAt(this.contextAt(documentText, position)) !== undefined;
	}

	private contextAt(text: string, position: Position): CursorContext {
		const offset = this.offsetAt(text, position);
		const beforeCursor = text.slice(0, offset);
		const blocks: BlockFrame[] = [];
		const calls: CallFrame[] = [];
		let inString = false;
		let inLineComment = false;
		let inBlockComment = false;
		let escaped = false;
		let linePrefix = '';

		for (let index = 0; index < beforeCursor.length; index++) {
			const char = beforeCursor[index];
			const next = beforeCursor[index + 1];
			if (inLineComment) {
				if (char === '\n') { inLineComment = false; linePrefix = ''; }
				continue;
			}
			if (inBlockComment) {
				if (char === '*' && next === '/') { inBlockComment = false; index++; }
				continue;
			}
			if (!inString && char === '/' && next === '*') { inBlockComment = true; index++; continue; }
			if (!inString && ((char === '/' && next === '/') || char === '#')) {
				inLineComment = true;
				if (char === '/') index++;
				continue;
			}
			if (char === '"' && !escaped) inString = !inString;
			escaped = char === '\\' && !escaped;
			if (char !== '\\') escaped = false;
			// String contents stay in the line prefix so a block label or a quoted key is still readable when the
			// opening brace is reached.
			if (inString) { linePrefix += char; continue; }

			if (char === '\n') { linePrefix = ''; continue; }
			linePrefix += char;

			if (char === '{' && beforeCursor[index - 1] !== '$') {
				const prefix = linePrefix.slice(0, -1);
				const header = prefix.match(/^\s*([\w-]+)(?:\s+"([^"]+)")?\s*$/);
				if (header) blocks.push({ type: header[1], label: header[2], open: index });
				else if (/^\s*inputs\s*=\s*$/.test(prefix)) blocks.push({ type: '<inputs>', open: index });
				else blocks.push({ type: '<expression>', key: this.keyOf(prefix) ?? this.mergeKey(calls, blocks), open: index });
			}
			if (char === '[') blocks.push({ type: '<array>', key: this.keyOf(linePrefix.slice(0, -1)), open: index });
			if (char === ']' && blocks.at(-1)?.type === '<array>') blocks.pop();
			if (char === '}' && blocks.length > 0) blocks.pop();
			if (char === '(') calls.push(this.callFrame(linePrefix.slice(0, -1), calls, blocks));
			if (char === ')' && calls.at(-1)?.depth === blocks.length) calls.pop();
			while ((calls.at(-1)?.depth ?? 0) > blocks.length) calls.pop();
		}

		return {
			beforeCursor,
			lineBeforeCursor: beforeCursor.slice(beforeCursor.lastIndexOf('\n') + 1),
			blocks,
			inComment: inLineComment || inBlockComment,
			inString
		};
	}

	/**
	 * @param prefix the text of the line before an opening brace or bracket.
	 * @returns the key when the prefix is `key =` or `"key" =`, else undefined.
	 */
	private keyOf(prefix: string): string | undefined {
		const match = prefix.match(keyPrefix);
		return match ? match[1] ?? match[2] : undefined;
	}

	/**
	 * Describes a call or parenthesis being opened. A `merge(` takes the key from `key = merge(` on its line, or from
	 * the `merge(` it is passed to directly.
	 *
	 * @param prefix the text of the line before the opening parenthesis.
	 * @param calls the calls already open, innermost last.
	 * @param blocks the frames already open.
	 * @returns the frame to push.
	 */
	private callFrame(prefix: string, calls: CallFrame[], blocks: BlockFrame[]): CallFrame {
		const name = prefix.match(/([\w-]+)\s*$/);
		if (name?.[1] !== 'merge') return { merge: false, depth: blocks.length };
		const enclosing = calls.at(-1);
		const key = enclosing?.merge && enclosing.depth === blocks.length ? enclosing.key : this.keyOf(prefix.slice(0, name.index));
		return { merge: true, key, depth: blocks.length };
	}

	/**
	 * The key an object literal opened directly inside a `merge(` call takes inside `inputs`, so its keys complete as
	 * the merged value's. Outside `inputs` such an object has no key.
	 *
	 * @param calls the calls open, innermost last.
	 * @param blocks the frames open, before the object's own.
	 * @returns the key of the `merge(` call, or undefined when the object is not one of its direct arguments.
	 */
	private mergeKey(calls: CallFrame[], blocks: BlockFrame[]): string | undefined {
		const call = calls.at(-1);
		if (!call?.merge || call.depth !== blocks.length || !blocks.some(frame => frame.type === '<inputs>')) return undefined;
		return call.key;
	}

	private offsetAt(text: string, position: Position): number {
		let offset = 0;
		const lines = text.split('\n');
		for (let line = 0; line < position.line && line < lines.length; line++) offset += lines[line].length + 1;
		return Math.min(text.length, offset + position.character);
	}

	private isExpressionPosition(context: CursorContext): boolean {
		if (this.isInterpolationText(context.beforeCursor)) return true;
		return /=\s*[^\n]*$/.test(context.lineBeforeCursor) && !context.inComment;
	}

	private isInterpolationText(text: string): boolean {
		const start = text.lastIndexOf('${');
		return start >= 0 && text.lastIndexOf('}') < start;
	}

	private definitionForFrame(frame: BlockFrame, parent: BlockFrame | undefined, uri: string): BlockDefinition | undefined {
		if (!parent) return this.schema.getRootBlockDefinitions(uri).find(block => block.type === frame.type);
		const parentDefinition = this.schema.getBlockDefinition(parent.type);
		return parentDefinition?.blocks?.find(block => block.type === frame.type) ?? this.schema.getBlockDefinition(frame.type);
	}

	/**
	 * Keys for the object value the cursor is writing outside `inputs`, found by walking the frames since the
	 * innermost block, or since the root, down the schema: each keyed object frame selects a key of the value
	 * before it. A list, a keyless object, a key the schema does not describe, or the names of a map offer nothing.
	 *
	 * @param blocks the frames enclosing the cursor, outermost first.
	 * @param text the full text of the document, which selector values and present keys are read from.
	 * @param uri the document's URI, which picks the root definitions.
	 * @param partial the word typed so far, which item names must start with.
	 * @returns one item per key of the object at the cursor not already written.
	 */
	private objectKeyItems(blocks: BlockFrame[], text: string, uri: string, partial: string): CompletionItem[] {
		const start = blocks.findIndex(isValueFrame);
		const owner = blocks[start - 1];
		const frames = blocks.slice(start);
		if (frames.some(frame => frame.type !== '<expression>' || frame.key === undefined)) return [];

		const first = frames[0].key!;
		let attribute = owner
			? this.definitionForFrame(owner, blocks[start - 2], uri)?.attributes?.find(candidate => candidate.name === first)
			: this.schema.getRootAttributeDefinition(uri, first);
		let enclosing: BlockFrame | undefined = owner;
		for (const [index, frame] of frames.slice(1).entries()) {
			if (!attribute) return [];
			attribute = this.schema.getValueKey(attribute, frame.key!, this.selectorValue(attribute, text, enclosing, frames[index]));
			enclosing = frames[index];
		}
		if (!attribute || attribute.elementsOf) return [];

		const keys = this.schema.getValueKeys(attribute, this.selectorValue(attribute, text, enclosing, frames.at(-1)!));
		const present = this.membersOf(text, frames.at(-1));
		return this.attributeItems(keys.filter(key => !present.has(key.name)), partial);
	}

	/**
	 * @param attribute the attribute whose value is being written.
	 * @param text the full text of the document.
	 * @param enclosing the frame the attribute is written in, undefined at the root.
	 * @param frame the frame of the attribute's value.
	 * @returns the plain string written for the attribute's variant selector, or undefined when it has none.
	 */
	private selectorValue(attribute: AttributeDefinition, text: string, enclosing: BlockFrame | undefined, frame: BlockFrame): string | undefined {
		const variants = attribute.variants;
		return variants && this.membersOf(text, variants.scope === 'sibling' ? enclosing : frame).get(variants.selector);
	}

	/**
	 * The keys written directly in a block body or an object, read from tokens so a body that does not parse yet
	 * still gives them.
	 *
	 * @param text the full text of the document.
	 * @param frame the block or object, undefined for the root of the document.
	 * @returns each key, mapped to its value when that is a plain quoted string and to undefined otherwise.
	 */
	private membersOf(text: string, frame: BlockFrame | undefined): Map<string, string | undefined> {
		const members = new Map<string, string | undefined>();
		const tokens = scanHclTokens(text, frame ? { start: frame.open + 1 } : {});
		const opens = new Set(['OBrace', 'OBrack', 'OParen', 'TemplateInterp', 'TemplateControl', 'OHeredoc']);
		const closes = new Set(['CBrace', 'CBrack', 'CParen', 'TemplateSeqEnd', 'CHeredoc']);
		const separators = new Set(['Newline', 'Comma', 'Comment']);
		let depth = 0;
		for (let index = 0; index < tokens.length; index++) {
			const token = tokens[index];
			if (opens.has(token.type)) depth++;
			else if (closes.has(token.type)) {
				if (depth === 0) break;
				depth--;
			} else if (depth === 0 && token.type === 'Equal') {
				const key = this.keyBefore(tokens, index);
				if (key === undefined) continue;
				const [open, literal, close, after] = tokens.slice(index + 1, index + 5);
				const plain = open?.type === 'OQuote' && literal?.type === 'QuotedLit' && close?.type === 'CQuote'
					&& (after === undefined || separators.has(after.type) || after.type === 'CBrace' || after.type === 'EOF');
				members.set(key, plain ? literal.text : undefined);
			}
		}
		return members;
	}

	/**
	 * @param tokens the tokens of a body.
	 * @param equal the index of an `=` token.
	 * @returns the bare or quoted key the `=` follows when it starts a statement, else undefined.
	 */
	private keyBefore(tokens: HclToken[], equal: number): string | undefined {
		const previous = tokens[equal - 1];
		if (previous?.type === 'Ident') return this.startsMember(tokens[equal - 2]) ? previous.text : undefined;
		if (previous?.type !== 'CQuote' || tokens[equal - 2]?.type !== 'QuotedLit' || tokens[equal - 3]?.type !== 'OQuote') return undefined;
		return this.startsMember(tokens[equal - 4]) ? tokens[equal - 2].text : undefined;
	}

	/**
	 * @param token the token before a key, undefined at the start of the scan.
	 * @returns true when a key can start after it.
	 */
	private startsMember(token: HclToken | undefined): boolean {
		return token === undefined || ['Newline', 'Comma', 'Comment', 'OBrace'].includes(token.type);
	}

	private nestedBlocks(definition: BlockDefinition, frame: BlockFrame, parent?: BlockFrame): BlockDefinition[] {
		if (frame.type !== 'autoinclude') return definition.blocks ?? [];
		if (parent?.type === 'stack') {
			return ['unit', 'stack'].map(type => this.schema.getBlockDefinition(type)).filter(Boolean) as BlockDefinition[];
		}
		return this.schema.getRootBlockDefinitions('file:///terragrunt.autoinclude.hcl');
	}

	private blockItems(definitions: BlockDefinition[], partial: string): CompletionItem[] {
		return definitions.filter(block => block.type.startsWith(partial)).map(block => {
			const labeled = (block.parameters?.length ?? 0) > 0;
			const required = block.attributes?.filter(attribute => attribute.required) ?? [];
			let index = 1;
			const label = labeled ? ` "\${${index++}:name}"` : '';
			const body = required.map(attribute => `\t${attribute.name} = ${this.valueSnippet(attribute, index++)}`).join('\n');
			return {
				label: block.type,
				kind: CompletionItemKind.Class,
				detail: 'Terragrunt block',
				documentation: { kind: MarkupKind.Markdown, value: block.description ?? '' },
				insertText: `${block.type}${label} {\n${body}${body ? '\n' : ''}}`,
				insertTextFormat: InsertTextFormat.Snippet,
				sortText: `1-${block.type}`
			};
		});
	}

	private attributeItems(definitions: AttributeDefinition[], partial: string): CompletionItem[] {
		return definitions.filter(attribute => attribute.name.startsWith(partial)).map(attribute => ({
			label: attribute.name,
			kind: CompletionItemKind.Property,
			detail: `${attribute.required ? 'Required' : 'Optional'} Terragrunt attribute`,
			documentation: { kind: MarkupKind.Markdown, value: attribute.description },
			insertText: `${attribute.name} = ${this.valueSnippet(attribute, 1)}`,
			insertTextFormat: InsertTextFormat.Snippet,
			sortText: `${attribute.required ? '0' : '2'}-${attribute.name}`
		}));
	}

	private valueSnippet(attribute: AttributeDefinition, index: number): string {
		if (attribute.validation?.allowedValues?.length) {
			return `"\${${index}|${attribute.validation.allowedValues.join(',')}|}"`;
		}
		switch (attribute.types[0]) {
			case 'string': return `"\${${index}:value}"`;
			case 'number': return `\${${index}:0}`;
			case 'boolean': return `\${${index}|true,false|}`;
			case 'array': return `[\${${index}}]`;
			case 'object': return `{\n\t\${${index}}\n}`;
			default: return `\${${index}}`;
		}
	}

	/**
	 * Variables of the module the unit sources, offered at the top level of its `inputs` object. Keys the object
	 * already assigns are left out, and required variables sort ahead of optional ones. The document accessors are
	 * optional because a provider driven without a workspace has no module state.
	 *
	 * @param document the document being completed.
	 * @param partial the word typed so far, which item names must start with.
	 * @returns one item per remaining variable, empty when no module is loaded.
	 */
	private moduleVariableItems(document: ParsedDocument, partial: string): CompletionItem[] {
		const state = document.getModuleVariables?.();
		if (state?.status !== 'loaded') return [];
		const present = new Set(document.getOwnInputKeys?.() ?? []);
		return state.variables
			.filter(variable => variable.name.startsWith(partial) && !present.has(variable.name))
			.map(variable => this.inputItem(
				variable.name,
				variable.typeText ?? 'any',
				variable.typeKind,
				variable.hasDefault,
				variable.description,
				variable.defaultText
			));
	}

	/**
	 * Attributes of the object the cursor is writing inside `inputs`, found by walking the frames since `inputs`
	 * down the module variable's type: a keyed frame selects an object attribute or a map's element, an array frame
	 * selects a list or set element, and a keyless object frame is only meaningful as a list element. Anything the
	 * type does not describe offers nothing.
	 *
	 * @param document the document being completed.
	 * @param blocks the frames enclosing the cursor, outermost first, including the `<inputs>` frame.
	 * @param partial the word typed so far, which item names must start with.
	 * @returns one item per attribute of the object at the cursor not already written, empty when the path does not
	 *   lead to an object the type describes.
	 */
	private nestedInputItems(document: ParsedDocument, blocks: BlockFrame[], partial: string): CompletionItem[] {
		const state = document.getModuleVariables?.();
		const start = blocks.findIndex(block => block.type === '<inputs>');
		if (state?.status !== 'loaded' || start < 0) return [];
		const frames = blocks.slice(start + 1);

		let type: ModuleType = {
			kind: 'object',
			text: 'inputs',
			attributes: state.variables.map(variable => ({ name: variable.name, type: variable.type ?? anyType, optional: variable.hasDefault, defaultText: variable.defaultText }))
		};
		for (const [index, frame] of frames.entries()) {
			if (frame.key !== undefined) {
				if (type.kind === 'object') {
					const attribute = type.attributes.find(candidate => candidate.name === frame.key);
					if (!attribute) return [];
					type = attribute.type;
				} else if (type.kind === 'map') {
					type = type.element;
				} else return [];
			} else if (frame.type === '<expression>' && frames[index - 1]?.type !== '<array>') return [];
			if (frame.type === '<array>') {
				if (type.kind === 'list' || type.kind === 'set') type = type.element;
				else return [];
			}
		}
		if (type.kind !== 'object') return [];

		const present = new Set(this.presentKeysAt(document, frames));
		return type.attributes
			.filter(attribute => attribute.name.startsWith(partial) && !present.has(attribute.name))
			.map(attribute => this.inputItem(attribute.name, attribute.type.text, moduleTypeKind(attribute.type), attribute.optional, undefined, attribute.defaultText));
	}

	/**
	 * Keys already written in the nested object the frames lead to, when the document parses and the path has no
	 * array in it. A value built by `merge(...)` has the keys of every object literal it is given.
	 *
	 * @param document the document being completed.
	 * @param frames the frames inside `inputs`, outermost first.
	 * @returns the key names, or an empty list whenever they cannot be read.
	 */
	private presentKeysAt(document: ParsedDocument, frames: BlockFrame[]): string[] {
		const inputs = document.getInputsAssignment?.()?.children.find(child => child.type !== 'root_assignment_identifier');
		let objects = inputs?.type === 'object' ? [inputs] : [];
		for (const frame of frames) {
			if (frame.key === undefined || frame.type === '<array>') return [];
			const attribute = objects.flatMap(object => object.children).find(child => child.type === 'attribute' && this.attributeName(child) === frame.key);
			objects = mergedObjectLiterals(attribute?.children.find(child => child.type !== 'attribute_identifier'));
		}
		return objects
			.flatMap(object => object.children.filter(child => child.type === 'attribute'))
			.map(child => this.attributeName(child))
			.filter((name): name is string => name !== undefined);
	}

	/**
	 * @param attribute an `attribute` token of an object literal.
	 * @returns its key, or undefined for a computed key such as `(local.k)`.
	 */
	private attributeName(attribute: Token): string | undefined {
		return attribute.children.find(child => child.type === 'attribute_identifier')?.getDisplayText();
	}

	/**
	 * A completion item for one input key, top-level or nested, whose snippet inserts `name = <value>`.
	 *
	 * @param name the key.
	 * @param typeText the type as shown in the item's detail.
	 * @param kind the flat type kind the value snippet is chosen by.
	 * @param optional whether the key may be left out; required keys sort first.
	 * @param description the variable's description, shown as documentation when present.
	 * @param defaultText the authored default, shown as documentation when present.
	 * @returns the item.
	 */
	private inputItem(name: string, typeText: string, kind: ModuleVariableTypeKind | undefined, optional: boolean, description?: string, defaultText?: string): CompletionItem {
		const lines: string[] = [];
		if (description) lines.push(escapeMarkdownText(description), '');
		if (defaultText !== undefined) lines.push(`Default: ${markdownCode(defaultText)}`);
		return {
			label: name,
			kind: CompletionItemKind.Property,
			detail: `${typeText} · ${optional ? 'optional' : 'required'}`,
			documentation: { kind: MarkupKind.Markdown, value: lines.join('\n').trim() },
			insertText: `${name} = ${this.moduleValueSnippet(kind, 1)}`,
			insertTextFormat: InsertTextFormat.Snippet,
			sortText: `${optional ? '1' : '0'}-${name}`
		};
	}

	/**
	 * The value placeholder for a module input, mirroring {@link valueSnippet} for schema attributes.
	 *
	 * @param kind the flat type kind of the input.
	 * @param index the snippet tab stop to use.
	 * @returns a snippet: a quoted string, a number, a true/false choice, brackets, braces, or a bare tab stop.
	 */
	private moduleValueSnippet(kind: ModuleVariableTypeKind | undefined, index: number): string {
		switch (kind) {
			case 'string': return `"\${${index}:value}"`;
			case 'number': return `\${${index}:0}`;
			case 'bool': return `\${${index}|true,false|}`;
			case 'list':
			case 'set':
			case 'tuple': return `[\${${index}}]`;
			case 'map':
			case 'object': return `{\n\t\${${index}}\n}`;
			default: return `\${${index}}`;
		}
	}

	/**
	 * Functions declared in the document being edited. They sort ahead of
	 * built-ins because a name defined in the file at hand is the more likely
	 * intent, and because a definition can never share a built-in's name.
	 */
	private inlineFunctionItems(partial: string, document: ParsedDocument): CompletionItem[] {
		return [...document.getInlineFunctions().values()]
			.filter(func => func.name.startsWith(partial))
			.map(func => ({
				label: func.name,
				kind: CompletionItemKind.Function,
				detail: this.schema.getFunctionSignature(func),
				documentation: { kind: MarkupKind.Markdown, value: func.description },
				insertText: this.schema.generateFunctionSnippet(func),
				insertTextFormat: InsertTextFormat.Snippet,
				sortText: `1-${func.name}`
			}));
	}

	private functionItems(partial: string): CompletionItem[] {
		return this.schema.getAllFunctions().filter(func => func.name.startsWith(partial)).map(func => ({
			label: func.name,
			kind: CompletionItemKind.Function,
			detail: this.schema.getFunctionSignature(func),
			documentation: { kind: MarkupKind.Markdown, value: func.description },
			insertText: this.schema.generateFunctionSnippet(func),
			insertTextFormat: InsertTextFormat.Snippet,
			sortText: `3-${func.name}`
		}));
	}

	private namespaceItems(partial: string, text: string): CompletionItem[] {
		const tokens = scanHclTokens(text);
		return ['local', 'dependency', 'include', 'feature', 'values', 'unit', 'stack']
			.filter(namespace => namespace.startsWith(partial) && this.symbols(namespace, text, tokens).length > 0)
			.map(namespace => ({
				label: namespace,
				kind: CompletionItemKind.Module,
				insertText: `${namespace}.`,
				detail: `Terragrunt ${namespace} namespace`,
				sortText: `2-${namespace}`
			}));
	}

	private referenceAtCursor(text: string): { namespace: string; parts: string[]; partial: string } | undefined {
		const match = text.match(/\b(local|dependency|include|feature|values|unit|stack)((?:\.[\w-]*)+)$/);
		if (!match) return undefined;
		const segments = match[2].slice(1).split('.');
		return { namespace: match[1], parts: segments.slice(0, -1), partial: segments.at(-1) ?? '' };
	}

	/**
	 * A partly typed reference to a `for` variable, such as `container.` or `container.network.`, in the body of the
	 * innermost enclosing `for` expression that declares the name.
	 *
	 * @param beforeCursor the document's text up to the cursor.
	 * @returns the variable, where its `for` expression opens, whether it is the value variable rather than the key or
	 *   index, the names typed after it and the partial name at the cursor; undefined when no enclosing `for`
	 *   expression declares the name.
	 */
	private forVariableAtCursor(beforeCursor: string): ForVariableReference | undefined {
		const match = beforeCursor.match(/(?<![\w.-])([A-Za-z_][\w-]*)((?:\.[\w-]*)+)$/);
		if (!match) return undefined;
		const name = match[1];
		const segments = match[2].slice(1).split('.');
		const tokens = scanHclTokens(beforeCursor).filter(token => token.type !== 'Newline' && token.type !== 'Comment');
		const open: number[] = [];
		for (let index = 0; index < tokens.length; index++) {
			const type = tokens[index].type;
			if (type === 'OBrace' || type === 'OBrack' || type === 'OParen' || type === 'TemplateInterp' || type === 'TemplateControl') open.push(index);
			else if (type === 'CBrace' || type === 'CBrack' || type === 'CParen' || type === 'TemplateSeqEnd') open.pop();
		}
		for (const index of open.toReversed()) {
			const header = this.forHeader(tokens, index);
			if (!header?.variables.includes(name) || !this.inForBody(tokens, header.inIndex)) continue;
			return {
				name,
				open: tokens[index].start,
				isValue: header.variables.at(-1) === name,
				parts: segments.slice(0, -1),
				partial: segments.at(-1) ?? ''
			};
		}
		return undefined;
	}

	/**
	 * The variables a `for` expression declares, read from the tokens after its opening bracket.
	 *
	 * @param tokens the tokens of the text.
	 * @param open the index of the `[` or `{` token.
	 * @returns the one or two variable names and the index of the `in` token, or undefined when the bracket does not
	 *   open a `for` expression.
	 */
	private forHeader(tokens: HclToken[], open: number): { variables: string[]; inIndex: number } | undefined {
		if (tokens[open].type !== 'OBrack' && tokens[open].type !== 'OBrace') return undefined;
		const isIdent = (index: number, text?: string) => tokens[index]?.type === 'Ident' && (text === undefined || tokens[index].text === text);
		if (!isIdent(open + 1, 'for') || !isIdent(open + 2)) return undefined;
		if (isIdent(open + 3, 'in')) return { variables: [tokens[open + 2].text], inIndex: open + 3 };
		if (tokens[open + 3]?.type === 'Comma' && isIdent(open + 4) && isIdent(open + 5, 'in')) {
			return { variables: [tokens[open + 2].text, tokens[open + 4].text], inIndex: open + 5 };
		}
		return undefined;
	}

	/**
	 * @param tokens the tokens of the text up to the cursor.
	 * @param inIndex the index of a `for` expression's `in` token.
	 * @returns true when the cursor is past the `:` that ends the expression's collection, where its variables are in
	 *   scope.
	 */
	private inForBody(tokens: HclToken[], inIndex: number): boolean {
		let depth = 0;
		for (let index = inIndex + 1; index < tokens.length; index++) {
			const type = tokens[index].type;
			if (type === 'OBrace' || type === 'OBrack' || type === 'OParen' || type === 'TemplateInterp' || type === 'TemplateControl') depth++;
			else if (type === 'CBrace' || type === 'CBrack' || type === 'CParen' || type === 'TemplateSeqEnd') depth--;
			else if (type === 'Colon' && depth === 0) return true;
		}
		return false;
	}

	/**
	 * The names that can follow a partly typed reference to a `for` variable: the keys of the elements its
	 * collection evaluated to, at the path typed after it. A key or index variable offers nothing.
	 *
	 * @param reference the variable and the path typed after it.
	 * @param document the document being completed, which holds the evaluated elements.
	 * @returns one item per key any element has at the path, empty when the elements are unknown.
	 */
	private forVariableCompletions(reference: ForVariableReference, document: ParsedDocument): CompletionItem[] {
		if (!reference.isValue) return [];
		const elements = document.getForVariableElements(reference.open, reference.name) ?? [];
		return this.valueAttributeItems(elements.map(element => valueAt(element, reference.parts)), reference.partial);
	}

	/**
	 * The names that can follow a partly typed reference such as `local.`, `local.config.` or
	 * `dependency.vpc.outputs.subnets.`.
	 *
	 * @param reference the namespace, the names already typed after it and the partial name at the cursor.
	 * @param text the full text of the document, which top-level names are read from.
	 * @param document the document being completed, which gives the shapes of locals and dependency outputs.
	 * @returns one item per name that starts with the partial name, empty when the shape at the path is unknown.
	 */
	private async referenceCompletions(reference: { namespace: string; parts: string[]; partial: string }, text: string, document: ParsedDocument): Promise<CompletionItem[]> {
		if (reference.namespace === 'local' && reference.parts.length > 0) {
			const [name, ...attributes] = reference.parts;
			const evaluated = document.getEvaluatedLocal(name);
			if (evaluated) return this.valueAttributeItems([valueAt(evaluated, attributes)], reference.partial);
			return this.typeAttributeItems(typeAt(document.getLocalType(name), attributes), reference.partial);
		}
		if (reference.namespace === 'dependency' && reference.parts.length >= 2) {
			if (reference.parts[1] !== 'outputs') return [];
			return this.typeAttributeItems(typeAt(await document.getDependencyOutputsType(reference.parts[0]), reference.parts.slice(2)), reference.partial);
		}
		if (reference.namespace === 'dependency' && reference.parts.length === 1) {
			return ['outputs'].filter(value => value.startsWith(reference.partial)).map(value => this.referenceItem(value));
		}
		if (reference.namespace === 'feature' && reference.parts.length === 1) {
			return ['value'].filter(value => value.startsWith(reference.partial)).map(value => this.referenceItem(value));
		}
		if ((reference.namespace === 'unit' || reference.namespace === 'stack') && reference.parts.length === 1) {
			return ['path', 'name'].filter(value => value.startsWith(reference.partial)).map(value => this.referenceItem(value));
		}
		if (reference.parts.length > 0) return [];
		return this.symbols(reference.namespace, text)
			.filter(value => value.startsWith(reference.partial))
			.map(value => this.referenceItem(value));
	}

	/**
	 * The names a namespace offers: the attributes assigned directly in a `locals` block for `local`, the labels of
	 * the blocks of that type for `dependency`, `include`, `feature`, `unit` and `stack`, and every assigned key for
	 * `values`. They are read from the current text, not the syntax tree, so a name typed since the text last parsed
	 * is offered too.
	 *
	 * @param namespace the namespace before the dot.
	 * @param text the full text of the document.
	 * @param tokens the text's tokens, passed in when the caller has already scanned it.
	 * @returns the names in the order they are assigned or declared, each once.
	 */
	private symbols(namespace: string, text: string, tokens = scanHclTokens(text)): string[] {
		if (namespace === 'values') return [...new Set([...text.matchAll(/^\s*([\w-]+)\s*=/gm)].map(match => match[1]))];
		const blockType = namespace === 'local' ? 'locals' : namespace;
		if (!['locals', 'dependency', 'include', 'feature', 'unit', 'stack'].includes(blockType)) return [];
		const names: string[] = [];
		let depth = 0;
		let localsDepth: number | undefined;
		for (let index = 0; index < tokens.length; index++) {
			const token = tokens[index];
			if (token.type === 'OBrace') {
				depth++;
				const header = this.blockHeaderBefore(tokens, index);
				if (header?.type !== blockType) continue;
				if (blockType === 'locals') localsDepth = depth;
				else if (header.label !== undefined) names.push(header.label);
			} else if (token.type === 'CBrace') {
				depth--;
				if (localsDepth !== undefined && depth < localsDepth) localsDepth = undefined;
			} else if (token.type === 'Ident' && depth === localsDepth && tokens[index + 1]?.type === 'Equal') {
				names.push(token.text);
			}
		}
		return [...new Set(names)];
	}

	/**
	 * The block header that ends at an opening brace: its type, and its label when it has one in quotes.
	 *
	 * @param tokens the tokens of the text.
	 * @param brace the index of the `{` token.
	 * @returns the header, or undefined when the brace opens an object or a template rather than a block.
	 */
	private blockHeaderBefore(tokens: HclToken[], brace: number): { type: string; label?: string } | undefined {
		const previous = tokens[brace - 1];
		if (previous?.type === 'Ident' && this.startsStatement(tokens[brace - 2])) return { type: previous.text };
		if (previous?.type !== 'CQuote' || tokens[brace - 2]?.type !== 'QuotedLit' || tokens[brace - 3]?.type !== 'OQuote') return undefined;
		const type = tokens[brace - 4];
		if (type?.type !== 'Ident' || !this.startsStatement(tokens[brace - 5])) return undefined;
		return { type: type.text, label: tokens[brace - 2].text };
	}

	/**
	 * @param token the token before a block type.
	 * @returns true when a statement can begin after it: at the start of the text, after a line break, or after the
	 *   brace that closes the previous block.
	 */
	private startsStatement(token: HclToken | undefined): boolean {
		return token === undefined || token.type === 'Newline' || token.type === 'CBrace' || token.type === 'Comment';
	}

	private referenceItem(label: string): CompletionItem {
		return { label, kind: CompletionItemKind.Reference, insertText: label, sortText: `0-${label}` };
	}

	/**
	 * The attributes of an object type, offered after a dot in a reference.
	 *
	 * @param type the type at the reference's path.
	 * @param partial the name typed so far, which attribute names must start with.
	 * @returns one item per matching attribute, with its type as the detail; empty when the type is not an object.
	 */
	private typeAttributeItems(type: ModuleType | undefined, partial: string): CompletionItem[] {
		if (type?.kind !== 'object') return [];
		return type.attributes
			.filter(attribute => attribute.name.startsWith(partial))
			.map(attribute => this.attributeItem(attribute.name, attribute.type.text));
	}

	/**
	 * The attributes of evaluated objects, offered after a dot in a reference. With several objects, such as the
	 * elements a `for` variable takes, every attribute any of them has is offered once, detailed by the first.
	 *
	 * @param values the values at the reference's path.
	 * @param partial the name typed so far, which attribute names must start with.
	 * @returns one item per matching attribute, with its value summarised as the detail; empty when no value is an
	 *   object.
	 */
	private valueAttributeItems(values: Array<RuntimeValue<ValueType> | undefined>, partial: string): CompletionItem[] {
		const attributes = new Map<string, RuntimeValue<ValueType>>();
		for (const value of values) {
			if (value?.type !== 'object' && value?.type !== 'block') continue;
			for (const [name, entry] of value.value as Map<string, RuntimeValue<ValueType>>) {
				if (!attributes.has(name)) attributes.set(name, entry);
			}
		}
		return [...attributes.entries()]
			.filter(([name]) => name.startsWith(partial))
			.map(([name, entry]) => this.attributeItem(name, valueSummary(entry)));
	}

	private attributeItem(name: string, detail: string): CompletionItem {
		return { label: name, kind: CompletionItemKind.Field, detail, insertText: name, sortText: `0-${name}` };
	}

	/**
	 * The path typed so far when the cursor is inside a dependency's literal `config_path` string.
	 * @param context the cursor context.
	 * @returns the text between the opening quote and the cursor, or undefined outside such a string or when the string
	 * is interpolated.
	 */
	private dependencyPathAt(context: CursorContext): string | undefined {
		if (!context.inString || context.blocks.at(-1)?.type !== 'dependency') return undefined;
		return context.lineBeforeCursor.match(/^\s*config_path\s*=\s*"([^"$]*)$/)?.[1];
	}

	/**
	 * The directories under the typed path, relative to the document. Unit and stack directories sort first and complete
	 * as they are; any other directory completes with a trailing `/` and reopens the list to step into it.
	 * @param typed the path typed so far, from {@link dependencyPathAt}.
	 * @param position the cursor position, which ends the segment each item replaces.
	 * @param document the document being edited, whose directory relative paths resolve against.
	 * @returns one folder item per directory, plus `../`, or none when the document is not a file or the directory
	 * cannot be read.
	 */
	private async dependencyPathItems(typed: string, position: Position, document: ParsedDocument): Promise<CompletionItem[]> {
		const uri = URI.parse(document.getUri());
		if (uri.scheme !== 'file') return [];

		const separator = typed.lastIndexOf('/');
		const dirPart = typed.slice(0, separator + 1);
		const namePrefix = typed.slice(separator + 1);
		const dir = path.resolve(path.dirname(uri.fsPath), dirPart || '.');
		const range = {
			start: { line: position.line, character: position.character - namePrefix.length },
			end: position
		};
		const reopen = { title: 'Suggest', command: 'editor.action.triggerSuggest' };

		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
		if (!entries) return [];

		const directories = await Promise.all(entries
			.filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
			.map(async entry => {
				const entryPath = path.join(dir, entry.name);
				if (entry.isSymbolicLink() && !(await this.isDirectory(entryPath))) return undefined;
				const [hasUnit, hasStack] = await Promise.all([
					this.isFile(path.join(entryPath, 'terragrunt.hcl')),
					this.isFile(path.join(entryPath, 'terragrunt.stack.hcl'))
				]);
				return { name: entry.name, kind: hasUnit ? 'unit' : hasStack ? 'stack' : undefined };
			}));

		const items: CompletionItem[] = directories
			.filter(directory => directory !== undefined)
			.map(({ name, kind }) => kind ?
				{
					label: name,
					kind: CompletionItemKind.Folder,
					detail: `Terragrunt ${kind}`,
					textEdit: { range, newText: name },
					sortText: `0-${name}`
				} :
				{
					label: `${name}/`,
					kind: CompletionItemKind.Folder,
					textEdit: { range, newText: `${name}/` },
					sortText: `1-${name}`,
					command: reopen
				});

		if ('..'.startsWith(namePrefix)) {
			items.push({ label: '../', kind: CompletionItemKind.Folder, textEdit: { range, newText: '../' }, sortText: '2-..', command: reopen });
		}
		return items;
	}

	/**
	 * @param filePath the path to check, following symlinks.
	 * @returns true when it is a directory, false when it is anything else or cannot be read.
	 */
	private async isDirectory(filePath: string): Promise<boolean> {
		try {
			return (await fs.stat(filePath)).isDirectory();
		} catch {
			return false;
		}
	}

	/**
	 * @param filePath the path to check, following symlinks.
	 * @returns true when it is a regular file, false when it is anything else or cannot be read.
	 */
	private async isFile(filePath: string): Promise<boolean> {
		try {
			return (await fs.stat(filePath)).isFile();
		} catch {
			return false;
		}
	}

	private unique(items: CompletionItem[]): CompletionItem[] {
		const seen = new Set<string>();
		return items.filter(item => {
			const key = String(item.label);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}
}
