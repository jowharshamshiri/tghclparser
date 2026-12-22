/*
 * This file is a TypeScript port of the JSON syntax of HCL v2.25.0 (the `json` package of
 * https://github.com/hashicorp/hcl, Copyright IBM Corp. 2014, 2025), and of how Terragrunt v1.2.2 quotes a block
 * written in it (pkg/config/hclparse/jsonsource.go and the bare include of pkg/config/include.go,
 * https://github.com/gruntwork-io/terragrunt, MIT License).
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not
 * distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * A JSON configuration says the same as one in HCL's own syntax: a property is an argument or the blocks of a type,
 * which only the schema tells apart, and a string is a template. It is read here into the syntax tree the grammar
 * builds, so whatever reads a configuration reads both. The original goes on after an error to find more; this stops
 * at the first, which is the one the original lists first.
 */

import { nameSuggestion } from './expansion';
import { compareStrings } from './functions/utils';
import { goQuoted } from './go-quote';
import { graphemeClusters, jsonColumn } from './grapheme-clusters';
import { formatHclTokens } from './hcl-format';
import { findHclSyntaxProblem, HclSyntaxError, rangeText } from './hcl-syntax';
import type { HclPosition } from './hcl-syntax';
import { parse } from './parser';

/** A position as the grammar gives it: the line and column from one, the column in UTF-16 code units. */
interface NodePosition {
	offset: number;
	line: number;
	column: number;
}

/** A node of the syntax tree, as the grammar makes them. */
interface SyntaxNode {
	id: number;
	type: string;
	value: string | number | boolean | null;
	location: { start: NodePosition; end: NodePosition };
	children: SyntaxNode[];
	/** On a `dependency` block with an `expansion`: the block in HCL's own syntax, as Terragrunt quotes it. */
	hclText?: string;
	/** On an object: a key given twice is an error, as JSON syntax has it, where HCL's own takes the last. */
	uniqueKeys?: boolean;
}

interface Extent {
	start: number;
	end: number;
}

type JsonNode =
	| Extent & { kind: 'null' }
	| Extent & { kind: 'boolean'; value: boolean }
	| Extent & { kind: 'number'; text: string }
	| Extent & { kind: 'string'; value: string }
	| Extent & { kind: 'array'; items: JsonNode[] }
	| Extent & { kind: 'object'; members: JsonMember[] };

interface JsonMember {
	name: string;
	nameExtent: Extent;
	value: JsonNode;
}

/** What a body may hold: its arguments, and its blocks with the schema of each. */
interface BodySchema {
	attributes: readonly string[];
	/** Those of the arguments a body has to have. */
	required?: readonly string[];
	blocks: Record<string, BlockSchema>;
	/** Whether the body takes any argument, as `locals` does. */
	anyAttribute?: boolean;
}

interface BlockSchema extends BodySchema {
	/** The name HCL gives the block's label in messages, for a block that takes one. */
	label?: string;
	/** Whether a body holds at most one. */
	single?: boolean;
}

const HOOK: BlockSchema = {
	label: 'name',
	attributes: ['commands', 'execute', 'if', 'run_on_error', 'suppress_stdout', 'working_dir'],
	required: ['commands', 'execute'],
	blocks: {}
};

/**
 * What Terragrunt's TerragruntConfigFile takes, names in the order gohcl lists them. `generate` and `remote_state` are
 * declared as arguments and as blocks, and JSON syntax takes such a name as the argument.
 */
const CONFIG_SCHEMA: BodySchema = {
	attributes: [
		'download_dir', 'generate', 'iam_assume_role_duration', 'iam_assume_role_session_name', 'iam_role',
		'iam_web_identity_token', 'inputs', 'prevent_destroy', 'remote_state', 'terraform_binary',
		'terraform_version_constraint', 'terragrunt_version_constraint'
	],
	blocks: {
		catalog: { single: true, attributes: ['default_template', 'no_hooks', 'no_shell', 'urls'], required: ['urls'], blocks: {} },
		dependencies: { single: true, attributes: ['paths'], required: ['paths'], blocks: {} },
		dependency: {
			label: '',
			attributes: [
				'config_path', 'enabled', 'mock_outputs', 'mock_outputs_allowed_terraform_commands',
				'mock_outputs_merge_strategy_with_state', 'mock_outputs_merge_with_state', 'skip_outputs'
			],
			required: ['config_path'],
			blocks: { expansion: { attributes: ['count', 'for_each'], blocks: {} } }
		},
		engine: { single: true, attributes: ['meta', 'source', 'type', 'version'], required: ['source'], blocks: {} },
		errors: {
			single: true,
			attributes: [],
			blocks: {
				ignore: { label: 'name', attributes: ['ignorable_errors', 'message', 'signals'], required: ['ignorable_errors'], blocks: {} },
				retry: {
					label: 'name',
					attributes: ['max_attempts', 'retryable_errors', 'sleep_interval_sec'],
					required: ['max_attempts', 'retryable_errors', 'sleep_interval_sec'],
					blocks: {}
				}
			}
		},
		exclude: { single: true, attributes: ['actions', 'exclude_dependencies', 'if', 'no_run'], required: ['actions', 'if'], blocks: {} },
		feature: { label: '', attributes: ['default'], blocks: {} },
		include: { label: 'name', attributes: ['expose', 'merge_strategy', 'path'], required: ['path'], blocks: {} },
		locals: { single: true, attributes: [], blocks: {}, anyAttribute: true },
		terraform: {
			single: true,
			attributes: [
				'copy_terraform_lock_file', 'exclude_from_copy', 'include_in_copy', 'mutable', 'no_dot_terragrunt_cache',
				'source', 'update_source_with_cas', 'version'
			],
			blocks: {
				after_hook: HOOK,
				before_hook: HOOK,
				error_hook: {
					label: 'name',
					attributes: ['commands', 'execute', 'on_errors', 'suppress_stdout', 'working_dir'],
					required: ['commands', 'execute', 'on_errors'],
					blocks: {}
				},
				extra_arguments: {
					label: 'name',
					attributes: ['arguments', 'commands', 'env_vars', 'optional_var_files', 'required_var_files'],
					required: ['commands'],
					blocks: {}
				}
			}
		}
	}
};

const BYTE_ORDER_MARK = String.fromCodePoint(0xFEFF);

/** What HCL accepts as a name written bare. */
const IDENTIFIER = /^[\p{ID_Start}_][\p{ID_Continue}-]*$/u;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const VALUE_START = 'A JSON value must start with a brace, a bracket, a number, a string, or a keyword.';

/** Whether a file is written in HCL's JSON syntax, which Terragrunt tells by its extension. */
export function isJsonConfig(filename: string): boolean {
	return filename.endsWith('.json');
}

/** Reads the values of a JSON text, as HCL's scanner and parser do, and stops at the first thing they refuse. */
class JsonReader {
	private readonly lineStarts: number[] = [0];
	private at = 0;

	constructor(private readonly text: string, private readonly filename: string) {
		for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) this.lineStarts.push(index + 1);
	}

	/** The index of the line an offset is on. */
	private lineOf(offset: number): number {
		let low = 0;
		let high = this.lineStarts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (this.lineStarts[middle] <= offset) low = middle;
			else high = middle - 1;
		}
		return low;
	}

	/** An offset as the grammar would place it. */
	nodePosition(offset: number): NodePosition {
		const line = this.lineOf(offset);
		return { offset, line: line + 1, column: offset - this.lineStarts[line] + 1 };
	}

	/** An offset as HCL would place it. */
	position(offset: number): HclPosition {
		const line = this.lineOf(offset);
		return { offset, line: line + 1, column: jsonColumn(this.text.slice(this.lineStarts[line], offset)) };
	}

	/** Where something is, as HCL's messages name it. */
	rangeText(extent: Extent): string {
		return rangeText(this.filename, this.position(extent.start), this.position(extent.end));
	}

	refuse(summary: string, detail: string, extent: Extent): never {
		throw new HclSyntaxError({ summary, detail, start: this.position(extent.start), end: this.position(extent.end) });
	}

	readDocument(): JsonNode {
		const value = this.readValue();
		const next = this.peek();
		if (next.type !== 'end') this.refuse('Extraneous data after value', 'Extra characters appear after the JSON value.', next);
		return value;
	}

	/** The next token, not taken. */
	private peek(): Extent & { type: string } {
		while (this.at < this.text.length && ' \t\r\n'.includes(this.text[this.at])) this.at++;
		const start = this.at;
		const first = this.text[start];
		if (first === undefined) return { type: 'end', start, end: start };
		if ('{}[],:='.includes(first)) return { type: first, start, end: start + 1 };
		if (first === '"') return { type: 'string', start, end: this.stringEnd(start) };
		const run = (pattern: RegExp): number => {
			pattern.lastIndex = start;
			return start + (pattern.exec(this.text)?.[0].length ?? 0);
		};
		if (/[-+.\d]/.test(first)) return { type: 'number', start, end: run(/[-+.eE\d]+/y) };
		if (/[a-z]/i.test(first)) return { type: 'keyword', start, end: run(/[a-z_]+/iy) };
		return { type: 'invalid', start, end: start + String.fromCodePoint(this.text.codePointAt(start)!).length };
	}

	private take(): Extent & { type: string } {
		const token = this.peek();
		this.at = token.end;
		return token;
	}

	/** Where a string token ends: past its closing quote, or before the control character that cuts it off. */
	private stringEnd(start: number): number {
		let index = start + 1;
		while (index < this.text.length) {
			const character = this.text[index];
			if (character < ' ') return index;
			index++;
			if (character === '"') return index;
			if (character === '\\' && index < this.text.length && this.text[index] >= ' ') index++;
		}
		return index;
	}

	private readValue(): JsonNode {
		const token = this.peek();
		switch (token.type) {
			case '{': return this.readObject();
			case '[': return this.readArray();
			case 'number': return this.readNumber();
			case 'string': return this.readString();
			case 'keyword': return this.readKeyword();
			case '}': return this.refuse('Missing JSON value', VALUE_START, token);
			case ']': return this.refuse('Missing array element value', VALUE_START, token);
			case 'end': return this.refuse('Missing value', 'The JSON data ends prematurely.', token);
			default: return this.refuse('Invalid start of value', VALUE_START, token);
		}
	}

	private readNumber(): JsonNode {
		const token = this.take();
		const text = this.text.slice(token.start, token.end);
		if (!JSON_NUMBER.test(text)) this.refuse('Invalid JSON number', 'There is a syntax error in the given JSON number.', token);
		return { kind: 'number', text, start: token.start, end: token.end };
	}

	private readKeyword(): JsonNode {
		const token = this.take();
		const word = this.text.slice(token.start, token.end);
		const extent = { start: token.start, end: token.end };
		if (word === 'null') return { kind: 'null', ...extent };
		if (word === 'true' || word === 'false') return { kind: 'boolean', value: word === 'true', ...extent };
		if (['undefined', 'NaN', 'Infinity'].includes(word)) this.refuse('Invalid JSON keyword', `The JavaScript identifier ${goQuoted(word)} cannot be used in JSON.`, token);
		const suggestion = nameSuggestion(word, ['false', 'true', 'null']);
		return this.refuse('Invalid JSON keyword', `${goQuoted(word)} is not a valid JSON keyword.${suggestion === undefined ? '' : ` Did you mean ${goQuoted(suggestion)}?`}`, token);
	}

	private readString(): Extent & { kind: 'string'; value: string } {
		const token = this.take();
		const written = this.text.slice(token.start, token.end);
		const fault = stringFault(written);
		if (fault !== undefined) {
			// HCL adds the offset Go's decoder gives, in bytes, to the column.
			const start = this.position(token.start);
			const at = {
				line: start.line,
				column: start.column + fault.bytes,
				offset: Math.min(token.start + fault.index, this.text.length)
			};
			throw new HclSyntaxError({
				summary: 'Invalid JSON string',
				detail: 'There is a syntax error in the given JSON string.',
				start: at,
				end: { ...at, column: at.column + 1, offset: Math.min(at.offset + 1, this.text.length) }
			});
		}
		return { kind: 'string', value: (JSON.parse(written) as string).toWellFormed(), start: token.start, end: token.end };
	}

	/** The token HCL names once it has skipped from a stray one to the close of what holds it. */
	private afterRecovery(open: string, close: string): Extent {
		let depth = 1;
		for (;;) {
			const token = this.take();
			if (token.type === open) depth++;
			else if (token.type === close && --depth <= 1) return this.peek();
			else if (token.type === 'end' || token.type === 'invalid') return this.peek();
		}
	}

	private readObject(): JsonNode {
		const open = this.take();
		const members: JsonMember[] = [];
		while (this.peek().type !== '}') {
			const key = this.readValue();
			if (key.kind !== 'string') {
				const start = key.kind === 'object' || key.kind === 'array' ? { start: key.start, end: key.start + 1 } : key;
				return this.refuse('Invalid object property name', 'A JSON object property name must be a string', start);
			}
			const colon = this.take();
			if (colon.type === '}' || colon.type === ',') this.refuse('Missing object value', 'A JSON object attribute must have a value, introduced by a colon.', colon);
			if (colon.type === '=') this.refuse('Missing property value colon', 'JSON uses a colon as its name/value delimiter, not an equals sign.', colon);
			if (colon.type !== ':') this.refuse('Missing property value colon', "A colon must appear between an object property's name and its value.", colon);
			members.push({ name: key.value, nameExtent: { start: key.start, end: key.end }, value: this.readValue() });

			const next = this.peek();
			if (next.type === '}') break;
			if (next.type === 'end') this.refuse('Unclosed object', 'No closing brace was found for this JSON object.', open);
			if (next.type === ']') {
				this.take();
				this.refuse('Mismatched braces', 'A JSON object must be closed with a brace, not a bracket.', this.peek());
			}
			if (next.type !== ',') this.refuse('Missing attribute seperator comma', 'A comma must appear between each property definition in an object.', this.afterRecovery('{', '}'));
			const comma = this.take();
			if (this.peek().type === '}') this.refuse('Trailing comma in object', 'JSON does not permit a trailing comma after the final property in an object.', comma);
		}
		return { kind: 'object', members, start: open.start, end: this.take().end };
	}

	private readArray(): JsonNode {
		const open = this.take();
		const items: JsonNode[] = [];
		while (this.peek().type !== ']') {
			items.push(this.readValue());
			const next = this.peek();
			if (next.type === ']') break;
			if (next.type === 'end') this.refuse('Unclosed object', 'No closing bracket was found for this JSON array.', open);
			if (next.type === ':') this.refuse('Invalid array value', 'A colon is not used to introduce values in a JSON array.', this.afterRecovery('[', ']'));
			if (next.type === '}') this.refuse('Mismatched brackets', 'A JSON array must be closed with a bracket, not a brace.', this.afterRecovery('[', ']'));
			if (next.type !== ',') this.refuse('Missing attribute seperator comma', 'A comma must appear between each value in an array.', this.afterRecovery('[', ']'));
			const comma = this.take();
			if (this.peek().type === ']') this.refuse('Trailing comma in array', 'JSON does not permit a trailing comma after the final value in an array.', comma);
		}
		return { kind: 'array', items, start: open.start, end: this.take().end };
	}
}

/**
 * Where Go's decoder reports a string token as not valid JSON: past an escape it does not know, at the start of one
 * the text ends in, and at the end of a string nothing closes. Undefined for a valid one.
 *
 * @returns the place as an index in the token, and as the count of bytes before it.
 */
function stringFault(written: string): { index: number; bytes: number } | undefined {
	const bytesBefore = (end: number): number => Buffer.byteLength(written.slice(0, end), 'utf8');
	let index = 1;
	while (index < written.length) {
		if (written[index] === '"') return undefined;
		if (written[index] !== '\\') {
			index++;
			continue;
		}
		const length = written[index + 1] === 'u' ? 6 : 2;
		const escape = written.slice(index, index + length);
		if (!/^\\(?:["\\/bfnrt]|u[\da-f]{4})$/i.test(escape) || /^\\[BFNRTU]/.test(escape)) {
			if (escape.length < length && !escape.endsWith('"')) return { index, bytes: bytesBefore(index) };
			return { index: index + escape.length, bytes: bytesBefore(index) + Math.min(Buffer.byteLength(escape, 'utf8'), length) };
		}
		index += length;
	}
	return { index: written.length, bytes: bytesBefore(written.length) };
}

/** The offset in the file each UTF-16 code unit of a string's value is written at, with the closing quote's last. */
function valueOffsets(written: string, start: number): number[] {
	const offsets: number[] = [];
	let index = 1;
	while (index < written.length - 1) {
		offsets.push(start + index);
		if (written[index] === '\\') index += written[index + 1] === 'u' ? 6 : 2;
		else index++;
	}
	offsets.push(start + written.length - 1);
	return offsets;
}

function escapedCharacter(character: string): string {
	switch (character) {
		case '\\': return '\\\\';
		case '"': return '\\"';
		case '\n': return '\\n';
		case '\r': return '\\r';
		case '\t': return '\\t';
		default: return character < ' ' ? `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}` : character;
	}
}

/** The index past the string that opens at `start`. */
function quotedEnd(text: string, start: number): number {
	for (let index = start + 1; index < text.length; index++) {
		if (text[index] === '\\') index++;
		else if (text[index] === '"') return index + 1;
	}
	return text.length;
}

/** The index past the brace that closes the template sequence opening at `start`; undefined when nothing closes it. */
function sequenceEnd(text: string, start: number): number | undefined {
	let depth = 0;
	for (let index = start + 1; index < text.length;) {
		if (text[index] === '"') {
			index = quotedEnd(text, index);
			continue;
		}
		if (text[index] === '{') depth++;
		else if (text[index] === '}' && --depth === 0) return index + 1;
		index++;
	}
	return undefined;
}

/** A piece of a template: characters outside any sequence, or a sequence or the escape of one, as it is written. */
interface TemplatePiece {
	text: string;
	literal: boolean;
	/** Whether it is a sequence nothing closes. */
	unclosed?: boolean;
}

/** A template's pieces, each character outside a sequence one of its own. */
function templatePieces(text: string): TemplatePiece[] {
	const pieces: TemplatePiece[] = [];
	for (let index = 0; index < text.length; index += pieces.at(-1)!.text.length) {
		const opening = text.slice(index, index + 3);
		if (opening === '$${' || opening === '%%{') {
			pieces.push({ text: opening, literal: false });
		} else if (opening.startsWith('${') || opening.startsWith('%{')) {
			const end = sequenceEnd(text, index);
			pieces.push({ text: text.slice(index, end), literal: false, unclosed: end === undefined });
		} else {
			pieces.push({ text: text[index], literal: true });
		}
	}
	return pieces;
}

/** A text quoted as an HCL string that is the same template: its sequences as they are written, the rest escaped. */
function quoteTemplate(text: string): string {
	return `"${templatePieces(text).map(piece => piece.literal ? escapedCharacter(piece.text) : piece.text).join('')}"`;
}

/** A text quoted as an HCL string that reads back as the text, a template marker in it escaped. */
function quoteText(text: string): string {
	const escaped = text.replaceAll('${', '$$$${').replaceAll('%{', '%%{');
	return `"${[...escaped].map(escapedCharacter).join('')}"`;
}

/** A JSON value as the HCL expression that means the same. */
function valueAsHcl(node: JsonNode): string {
	switch (node.kind) {
		case 'null': return 'null';
		case 'boolean': return String(node.value);
		case 'number': return node.text;
		case 'string': return quoteTemplate(node.value);
		case 'array': return `[${node.items.map(valueAsHcl).join(', ')}]`;
		case 'object': {
			if (node.members.length === 0) return '{}';
			const members = node.members.map(member => `${IDENTIFIER.test(member.name) ? member.name : quoteText(member.name)} = ${valueAsHcl(member.value)}`);
			return `{\n${members.join('\n')}\n}`;
		}
	}
}

/** The bodies of the blocks a property holds: none for null, one for an object, and one for each object of an array. */
function bodiesOf(node: JsonNode): JsonMember[][] {
	if (node.kind === 'object') return [node.members];
	return node.kind === 'array' ? node.items.flatMap(bodiesOf) : [];
}

/** A block written in HCL's own syntax, its properties in the order they are written. */
function blockAsHcl(type: string, labels: string[], members: JsonMember[], schema: BodySchema): string {
	const kept = members.filter(member => member.name !== '//');
	let body = '';
	kept.forEach((member, index) => {
		const nested = schema.blocks[member.name];
		if (nested === undefined) {
			body += `${member.name} = ${valueAsHcl(member.value)}\n`;
			return;
		}
		const bodies = bodiesOf(member.value);
		for (const each of bodies) body += blockAsHcl(member.name, [], each, nested);
		if (bodies.length > 0 && index < kept.length - 1) body += '\n';
	});
	return `${type}${labels.map(label => ` ${quoteText(label)}`).join('')} {\n${body}}\n`;
}

/**
 * A document as Terragrunt rewrites one with a bare include, through Go's `map[string]any`: the properties of every
 * object in the order of their names, the last of a repeated name kept, and each number a float64.
 */
function throughGoMap(node: JsonNode): JsonNode {
	if (node.kind === 'number') return { ...node, text: JSON.stringify(Number(node.text)) };
	if (node.kind === 'array') return { ...node, items: node.items.map(throughGoMap) };
	if (node.kind !== 'object') return node;
	const byName = new Map(node.members.map(member => [member.name, member]));
	return {
		...node,
		members: [...byName.keys()].sort(compareStrings).map(name => {
			const member = byName.get(name)!;
			return { ...member, value: throughGoMap(member.value) };
		})
	};
}

/** Whether a value is an include block itself rather than include blocks by label: an object whose `path` is a string. */
function isIncludeBlock(node: JsonNode | undefined): boolean {
	return node?.kind === 'object' && node.members.findLast(member => member.name === 'path')?.value.kind === 'string';
}

/** The document with a bare include given the label "", as Terragrunt gives it one. */
function labelBareInclude(document: JsonNode): JsonNode {
	if (document.kind !== 'object') return document;
	const include = document.members.findLast(member => member.name === 'include')?.value;
	const block = include?.kind === 'array' && include.items.length === 1 ? include.items[0] : include;
	if (block === undefined || !isIncludeBlock(block)) return document;
	const rewritten = throughGoMap(document) as JsonNode & { kind: 'object' };
	return {
		...rewritten,
		members: rewritten.members.map(member => member.name === 'include'
			? { ...member, value: { kind: 'object', start: block.start, end: block.end, members: [{ name: '', nameExtent: member.nameExtent, value: throughGoMap(block) }] } }
			: member)
	};
}

/** Builds the syntax tree of a document. */
class TreeBuilder {
	private nextId = 1;

	constructor(private readonly text: string, private readonly filename: string, private readonly reader: JsonReader) {}

	build(document: JsonNode): SyntaxNode {
		if (document.kind !== 'object' && document.kind !== 'array') {
			return this.reader.refuse('Root value must be object', 'The root value in a JSON-based configuration must be either a JSON object or a JSON array of objects.', document);
		}
		return this.node('root', null, { start: 0, end: this.text.length }, this.body(labelBareInclude(document), CONFIG_SCHEMA, 'assignment'));
	}

	private node(type: string, value: SyntaxNode['value'], extent: Extent, children: SyntaxNode[] = []): SyntaxNode {
		return {
			id: this.nextId++,
			type,
			value,
			location: { start: this.reader.nodePosition(extent.start), end: this.reader.nodePosition(extent.end) },
			children
		};
	}

	/** Where a value starts, as HCL names a value it did not expect: the bracket or brace of one that has them. */
	private startOf(node: JsonNode): Extent {
		return node.kind === 'object' || node.kind === 'array' ? { start: node.start, end: node.start + 1 } : node;
	}

	/** The properties a body or a level of labels holds: an object's, or those of each object of an array. */
	private properties(node: JsonNode, label?: string): JsonMember[] {
		const purpose = label === undefined ? 'to define arguments and child blocks.' : `to specify ${label} labels for this block.`;
		if (node.kind === 'null') return [];
		if (node.kind === 'object') return node.members;
		if (node.kind !== 'array') return this.reader.refuse('Incorrect JSON value type', `Either a JSON object or JSON array of objects is required here, ${purpose}`, this.startOf(node));
		return node.items.flatMap(item => item.kind === 'object'
			? item.members
			: this.reader.refuse('Incorrect JSON value type', `A JSON object is required here, ${purpose}`, this.startOf(item)));
	}

	private body(node: JsonNode, schema: BodySchema, attributeType: 'assignment' | 'attribute'): SyntaxNode[] {
		if (schema.anyAttribute) return this.arguments(node);
		const children: SyntaxNode[] = [];
		const written = new Map<string, JsonMember>();
		const unknown: JsonMember[] = [];
		for (const member of this.properties(node)) {
			if (schema.attributes.includes(member.name)) {
				const earlier = written.get(member.name);
				if (earlier) this.reader.refuse('Duplicate argument', `The argument ${goQuoted(member.name)} was already set at ${this.memberRange(earlier)}.`, member.nameExtent);
				written.set(member.name, member);
				children.push(this.attribute(member, attributeType));
			} else if (Object.hasOwn(schema.blocks, member.name)) {
				const block = schema.blocks[member.name];
				const blocks = this.blocks(member.value, member.name, block);
				const earlier = children.find(child => child.type === 'block' && child.value === member.name) ?? (blocks.length > 1 ? blocks[0] : undefined);
				if (block.single && earlier && blocks.length > 0) {
					const opening = (from: SyntaxNode): Extent => ({ start: from.children[0].location.start.offset, end: from.children[0].location.end.offset });
					// Terragrunt reads the locals before the rest, and refuses a second block of them itself.
					if (member.name === 'locals') {
						this.reader.refuse(
							'Multiple locals block',
							'Terragrunt currently does not support multiple locals blocks in a single config. Consolidate to a single locals block.',
							opening(earlier === blocks[0] ? blocks[1] : blocks[0])
						);
					}
					this.reader.refuse(
						`Duplicate ${member.name} block`,
						`Only one ${member.name} block is allowed. Another was defined at ${this.reader.rangeText(opening(earlier))}.`,
						opening(earlier === blocks[0] ? blocks[1] : blocks[0])
					);
				}
				children.push(...blocks);
			} else if (member.name !== '//') {
				unknown.push(member);
			}
		}
		const missing = schema.required?.find(name => !written.has(name));
		if (missing !== undefined) {
			const place = node.kind === 'object' ? { start: node.end - 1, end: node.end } : this.startOf(node);
			this.reader.refuse('Missing required argument', `The argument ${goQuoted(missing)} is required, but no definition was found.`, place);
		}
		if (unknown.length > 0) {
			const [first] = unknown;
			const suggestion = nameSuggestion(first.name, [...schema.attributes.filter(name => !written.has(name)), ...Object.keys(schema.blocks)]);
			this.reader.refuse(
				'Extraneous JSON object property',
				`No argument or block type is named ${goQuoted(first.name)}.${suggestion === undefined ? '' : ` Did you mean ${goQuoted(suggestion)}?`}`,
				first.nameExtent
			);
		}
		return children;
	}

	/** The body of a block that takes any argument, whose names have to be identifiers. */
	private arguments(node: JsonNode): SyntaxNode[] {
		if (node.kind !== 'object') return this.reader.refuse('Incorrect JSON value type', 'A JSON object is required here, setting the arguments for this block.', this.startOf(node));
		const written = new Map<string, JsonMember>();
		return node.members.filter(member => member.name !== '//').map(member => {
			const earlier = written.get(member.name);
			if (earlier) this.reader.refuse('Duplicate attribute definition', `The argument ${goQuoted(member.name)} was already set at ${this.memberRange(earlier)}.`, member.nameExtent);
			written.set(member.name, member);
			if (!IDENTIFIER.test(member.name)) {
				this.reader.refuse('Invalid value name', 'A name must start with a letter and may contain only letters, digits, underscores, and dashes.', member.nameExtent);
			}
			return this.attribute(member, 'attribute');
		});
	}

	private memberRange(member: JsonMember): string {
		return this.reader.rangeText({ start: member.nameExtent.start, end: member.value.end });
	}

	private attribute(member: JsonMember, type: 'assignment' | 'attribute'): SyntaxNode {
		const identifier = this.node(type === 'assignment' ? 'root_assignment_identifier' : 'attribute_identifier', member.name, member.nameExtent);
		return this.node(type, member.name, { start: member.nameExtent.start, end: member.value.end }, [identifier, this.expression(member.value)]);
	}

	private blocks(value: JsonNode, type: string, schema: BlockSchema): SyntaxNode[] {
		if (schema.label === undefined) return this.unlabelled(value, type, schema, []);
		const labels = this.properties(value, schema.label);
		if (labels.length === 0) {
			this.reader.refuse('Missing block label', `At least one object property is required, whose name represents the ${type} block's ${schema.label}.`, this.startOf(value));
		}
		return labels.flatMap(label => this.unlabelled(label.value, type, schema, [label]));
	}

	private unlabelled(value: JsonNode, type: string, schema: BlockSchema, labels: JsonMember[]): SyntaxNode[] {
		if (value.kind === 'null') return [];
		if (value.kind !== 'object' && value.kind !== 'array') {
			return this.reader.refuse('Incorrect JSON value type', `Either a JSON object or a JSON array is required, representing the contents of one or more ${goQuoted(type)} blocks.`, value);
		}
		// HCL places every block of an array at the array's bracket.
		const opening = this.startOf(value);
		return (value.kind === 'array' ? value.items : [value]).map(item => {
			const nested = this.body(item, schema, 'attribute');
			const block = this.node('block', type, item, [
				this.node('block_identifier', type, opening),
				...labels.map(label => this.node('parameter', label.name, label.nameExtent)),
				...nested
			]);
			if (nested.some(child => child.type === 'block' && child.value === 'expansion')) {
				block.hclText =formatHclTokens(blockAsHcl(type, labels.map(label => label.name), this.properties(item), schema)).replace(/\n+$/, '');
			}
			return block;
		});
	}

	private expression(node: JsonNode): SyntaxNode {
		switch (node.kind) {
			case 'null': return this.node('null_lit', null, node);
			case 'boolean': return this.node('boolean_lit', node.value, node);
			case 'number': return this.node('number_lit', node.text, node);
			case 'string': return this.template(node.value, node);
			case 'array': return this.node('array_lit', null, node, node.items.map(item => this.expression(item)));
			case 'object': {
				const written = new Map<string, Extent>();
				const members = node.members.map(member => {
					const key = this.template(member.name, member.nameExtent);
					const extent = { start: member.nameExtent.start, end: member.value.end };
					if (key.type !== 'string_lit') return this.node('attribute', null, extent, [this.node('object_key', null, member.nameExtent, [key]), this.expression(member.value)]);
					const name = String(key.value);
					const earlier = written.get(name);
					if (earlier) this.reader.refuse('Duplicate object attribute', `An attribute named ${goQuoted(name)} was already defined at ${this.reader.rangeText(earlier)}.`, member.nameExtent);
					written.set(name, member.nameExtent);
					return this.node('attribute', name, extent, [this.node('attribute_identifier', name, member.nameExtent), this.expression(member.value)]);
				});
				const object = this.node('object', null, node, members);
				object.uniqueKeys = true;
				return object;
			}
		}
	}

	/** A string as the template it is, each part placed where it is written in the file. */
	private template(written: string, extent: Extent): SyntaxNode {
		// HCL's scanner skips a byte order mark a template starts with.
		const skipped = written.startsWith(BYTE_ORDER_MARK) ? 1 : 0;
		const value = written.slice(skipped);
		if (!value.includes('${') && !value.includes('%{')) return this.node('string_lit', value, extent);
		// HCL's scanner gives up at a carriage return that begins no line break, and takes the rest as it is written.
		const pieces = templatePieces(value);
		const stop = pieces.findIndex((piece, index) => piece.literal && piece.text === '\r' && pieces[index + 1]?.text !== '\n');
		const read = stop === -1 ? value : pieces.slice(0, stop).map(piece => piece.text).join('');
		const rest = value.slice(read.length);

		// A heredoc holds a template as it is, with no escapes, and as here a line's end ends a literal. It ends with a
		// line break of its own, taken off below; one that a sequence nothing closes runs through ends with the text.
		let marker = 'EOT';
		while (read.includes(marker)) marker += '_';
		const prefix = `template = <<${marker}\n`;
		const source = `${prefix}${read}${pieces.some(piece => piece.unclosed) && stop === -1 ? '' : `\n${marker}\n`}`;
		const indexAt = (offset: number): number => Math.min(Math.max(offset - prefix.length, 0), read.length);
		const offsets = valueOffsets(this.text.slice(extent.start, extent.end), extent.start).slice(skipped);
		const place = this.templatePlacer(value, offsets, extent);
		const problem = findHclSyntaxProblem(source, this.filename, (start, end) => rangeText(this.filename, place(indexAt(start.offset)), place(indexAt(end.offset))));
		if (problem) throw new HclSyntaxError({ ...problem, start: place(indexAt(problem.start.offset)), end: place(indexAt(problem.end.offset)) });

		const root = parse(source, { grammarSource: this.filename, tracer: { trace() {} } }) as SyntaxNode;
		const template = root.children[0].children[1];
		const last = template.type === 'string_lit' ? template : template.children.at(-1)!;
		if (last.type === 'string_lit' && String(last.value).endsWith('\n')) last.value = String(last.value).slice(0, -1);
		if (last !== template && last.location.start.offset >= prefix.length + read.length) template.children.pop();
		if (rest !== '') {
			if (template.type === 'string_lit') template.value = `${template.value}${rest}`;
			else template.children.push({ id: 0, type: 'string_lit', value: rest, location: last.location, children: [] });
		}
		const settle = (node: SyntaxNode): void => {
			node.id = this.nextId++;
			node.location = {
				start: this.reader.nodePosition(offsets[indexAt(node.location.start.offset)]),
				end: this.reader.nodePosition(offsets[indexAt(node.location.end.offset)])
			};
			node.children?.forEach(settle);
		};
		settle(template);
		template.location = { start: this.reader.nodePosition(extent.start), end: this.reader.nodePosition(extent.end) };
		return template;
	}

	/**
	 * Gives the position HCL names for an index of a string's value. HCL parses the value apart from the file, so its
	 * lines and columns are counted in the value from the string's start, an escape as the character it stands for.
	 *
	 * @param value the value.
	 * @param offsets where in the file each code unit of the value is written.
	 * @param extent the string.
	 */
	private templatePlacer(value: string, offsets: number[], extent: Extent): (index: number) => HclPosition {
		const opening = this.reader.position(extent.start);
		return index => {
			let line = opening.line;
			let column = opening.column + 1;
			for (const cluster of graphemeClusters(value.slice(0, index))) {
				if (cluster === '\n' || cluster === '\r\n') {
					line++;
					column = 1;
				} else {
					column++;
				}
			}
			return { offset: offsets[index], line, column };
		};
	}
}

/**
 * Parses a configuration written in HCL's JSON syntax into the syntax tree the grammar builds for HCL's own.
 *
 * @param content the file's text.
 * @param filename the file's name, for messages.
 * @returns the root of the tree.
 * @throws {HclSyntaxError} in HCL's words for text that is not JSON, a template that is not valid, and a property or a
 *   kind of value Terragrunt's configuration does not take where it is.
 */
export function parseHclJson(content: string, filename: string): SyntaxNode {
	const reader = new JsonReader(content, filename);
	return new TreeBuilder(content, filename, reader).build(reader.readDocument());
}
