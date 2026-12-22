import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DiagnosticSeverity } from 'vscode-languageserver';

import { CtyNumber } from '../src/cty-number';
import { ConfigEvaluator, LocatedEvaluationError } from '../src/Evaluator';
import { HclSyntaxError } from '../src/hcl-syntax';
import { ParsedDocument } from '../src/ParsedDocument';
import { parseHclSyntax } from '../src/syntax';
import { terragruntConfigAsCty } from '../src/terragrunt-config';
import { terragruntConfigAsHcl } from '../src/terragrunt-config-hcl';
import { Workspace } from '../src/Workspace';

const FILE = 'terragrunt.hcl.json';

/**
 * A `terragrunt.hcl.json` is read as HCL's JSON syntax, as Terragrunt v1.2.2 reads it. Every message, position and
 * render expected here is what the v1.2.2 release gives for the same file.
 */
describe('HCL JSON configurations', () => {
	let root: string;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclparser-json-')));
		await fs.mkdir(path.join(root, '.git'));
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	const evaluator = (): ConfigEvaluator => new ConfigEvaluator({
		environmentVariables: {},
		terraformCommand: 'render',
		terraformCliArgs: [],
		workspaceTrusted: true
	});

	const decode = async (config: unknown, file = FILE) => {
		const target = path.join(root, file);
		const content = typeof config === 'string' ? config : JSON.stringify(config);
		await fs.writeFile(target, content);
		return evaluator().evaluateRenderedConfig(target, content, root);
	};
	const asHcl = async (config: unknown): Promise<string> => terragruntConfigAsHcl(await decode(config));

	describe('malformed files, in Terragrunt v1.2.2\'s words and at its positions', () => {
		const START = 'A JSON value must start with a brace, a bracket, a number, a string, or a keyword.';
		const BAD_STRING = 'Invalid JSON string; There is a syntax error in the given JSON string.';
		const ROOT = 'The root value in a JSON-based configuration must be either a JSON object or a JSON array of objects.';
		const UNCLOSED = 'Unclosed template interpolation sequence; There is no closing brace for this interpolation sequence before the end of the file. This might be caused by incorrect nesting inside the given expression.';
		const cases: Array<[source: string, line: number, column: number, message: string]> = [
			// The text is not JSON.
			['', 1, 1, 'Missing value; The JSON data ends prematurely.'],
			['"x"', 1, 1, `Root value must be object; ${ROOT}`],
			['{} {}', 1, 4, 'Extraneous data after value; Extra characters appear after the JSON value.'],
			['{\n  "inputs": {"a": 1,}\n}', 2, 20, 'Trailing comma in object; JSON does not permit a trailing comma after the final property in an object.'],
			['{"inputs":{"a":[1,]}}', 1, 18, 'Trailing comma in array; JSON does not permit a trailing comma after the final value in an array.'],
			['{"inputs" {"a":1}}', 1, 11, "Missing property value colon; A colon must appear between an object property's name and its value."],
			['{"inputs" = 1}', 1, 11, 'Missing property value colon; JSON uses a colon as its name/value delimiter, not an equals sign.'],
			['{"inputs":}', 1, 11, `Missing JSON value; ${START}`],
			['{"inputs":#}', 1, 11, `Invalid start of value; ${START}`],
			['{"inputs":{1:2}}', 1, 12, 'Invalid object property name; A JSON object property name must be a string'],
			['{"inputs": {"a": 1}', 1, 1, 'Unclosed object; No closing brace was found for this JSON object.'],
			['{"inputs": {"a": 1 "b": 2}}', 1, 27, 'Missing attribute seperator comma; A comma must appear between each property definition in an object.'],
			['{"inputs": [1}', 1, 15, 'Mismatched brackets; A JSON array must be closed with a bracket, not a brace.'],
			['{"inputs":{"a":[1:2]}}', 1, 21, 'Invalid array value; A colon is not used to introduce values in a JSON array.'],
			['{"inputs": {"a": True}}', 1, 18, 'Invalid JSON keyword; "True" is not a valid JSON keyword. Did you mean "true"?'],
			['{"inputs": {"a": NaN}}', 1, 18, 'Invalid JSON keyword; The JavaScript identifier "NaN" cannot be used in JSON.'],
			['{"inputs": {"a": 01}}', 1, 18, 'Invalid JSON number; There is a syntax error in the given JSON number.'],
			['{"inputs": {"a": "x\\q"}}', 1, 22, BAD_STRING],
			['{"inputs":{"a":"\u00e9\\u12g4"}}', 1, 25, BAD_STRING],
			['{"inputs":{"a":"\\u12"}}', 1, 22, BAD_STRING],
			['{"inputs":{"a":"\\\u00e9"}}', 1, 19, BAD_STRING],
			['{"inputs":{"a":"\\u1', 1, 17, BAD_STRING],
			['{"inputs":{"a":"ab\\', 1, 19, BAD_STRING],
			['{"inputs":{"a":"\u00e9', 1, 19, BAD_STRING],
			['{"inputs":{"a":"x\ty"}}', 1, 18, BAD_STRING],
			// A tab between values counts as two columns, and a carriage return as none.
			['{\r\n\t"inputs": {\r\n\t\t"\u00e9": 1,\r\n\t}\r\n}\r\n', 3, 11, 'Trailing comma in object; JSON does not permit a trailing comma after the final property in an object.'],

			// The JSON does not hold what Terragrunt takes.
			['{"input":{}}', 1, 2, 'Extraneous JSON object property; No argument or block type is named "input". Did you mean "inputs"?'],
			['{"values":{"a":1}}', 1, 2, 'Extraneous JSON object property; No argument or block type is named "values".'],
			['{"terraform":{"sorce":"x"}}', 1, 15, 'Extraneous JSON object property; No argument or block type is named "sorce". Did you mean "source"?'],
			['{"dependency":{"a":{"expanson":{"count":1},"config_path":"x"}}}', 1, 21, 'Extraneous JSON object property; No argument or block type is named "expanson". Did you mean "expansion"?'],
			['{"dependency":{"a":{"expansion":{"counts":1},"config_path":"x"}}}', 1, 34, 'Extraneous JSON object property; No argument or block type is named "counts". Did you mean "count"?'],
			['{"terraform":"x"}', 1, 14, 'Incorrect JSON value type; Either a JSON object or a JSON array is required, representing the contents of one or more "terraform" blocks.'],
			['{"dependency":{"a":1}}', 1, 20, 'Incorrect JSON value type; Either a JSON object or a JSON array is required, representing the contents of one or more "dependency" blocks.'],
			['{"include":"root.hcl"}', 1, 12, 'Incorrect JSON value type; Either a JSON object or JSON array of objects is required here, to specify name labels for this block.'],
			['{"terraform":[1]}', 1, 15, 'Incorrect JSON value type; Either a JSON object or JSON array of objects is required here, to define arguments and child blocks.'],
			['[{"inputs":{}}, 1]', 1, 17, 'Incorrect JSON value type; A JSON object is required here, to define arguments and child blocks.'],
			['{"dependency":{}}', 1, 15, "Missing block label; At least one object property is required, whose name represents the dependency block's ."],
			['{"dependencies":{}}', 1, 18, 'Missing required argument; The argument "paths" is required, but no definition was found.'],
			['{"iam_role":"a","iam_role":"b"}', 1, 17, `Duplicate argument; The argument "iam_role" was already set at ${FILE}:1,2-16.`],
			['{"inputs":{"a":1,"a":2}}', 1, 18, `Duplicate object attribute; An attribute named "a" was already defined at ${FILE}:1,12-15.`],
			['{"locals":{"a":1,"a":2}}', 1, 18, `Duplicate attribute definition; The argument "a" was already set at ${FILE}:1,12-17.`],
			['{"locals":{"a b":1}}', 1, 12, 'Invalid value name; A name must start with a letter and may contain only letters, digits, underscores, and dashes.'],
			['{"terraform":[{},{}]}', 1, 14, `Duplicate terraform block; Only one terraform block is allowed. Another was defined at ${FILE}:1,14-15.`],

			// A string is not a valid template. HCL counts its lines and columns in the string's value.
			['{"inputs":{"a":"${local.x"}}', 1, 17, UNCLOSED],
			['{"inputs":{"a":"\\u00e9 ${1 +}"}}', 1, 24, 'Invalid expression; Expected the start of an expression, but found an invalid expression token.'],
			['{"inputs":{"a":"x\\ny ${1 +}"}}', 2, 8, 'Invalid expression; Expected the start of an expression, but found an invalid expression token.'],
			['{"inputs":{"a":"%{ if true }x"}}', 1, 30, `Unexpected end of template; The if directive at ${FILE}:1,17-29 is missing its corresponding endif directive.`],
			['{"inputs":{"a":"%{ if true"}}', 1, 27, 'Extra characters in if marker; Expected a closing brace to end the sequence, but found extra characters.'],
			['{"inputs":{"a":"${upper(\\"x)}"}}', 1, 29, 'Unterminated template string; No closing marker was found for the string.']
		];
		for (const [source, line, column, message] of cases) {
			it(`refuses ${JSON.stringify(source)}`, () => {
				assert.throws(() => parseHclSyntax(source, FILE, FILE), (error: unknown) => {
					assert.ok(error instanceof HclSyntaxError, String(error));
					const { summary, detail, start } = error.problem;
					assert.deepEqual([start.line, start.column, `${summary}; ${detail}`], [line, column, message]);
					return true;
				});
			});
		}
	});

	it('evaluates strings as templates, and their references and functions', async () => {
		assert.equal(await asHcl({
			locals: { a: 'x', n: 3, l: ['${local.n + 1}', null, true], '//': 'a comment' },
			inputs: {
				call: '${join(",", [for k, v in {a = 1} : "${k}=${v}"])}', directive: '%{ if true }yes%{ else }no%{ endif }', escaped: '$${x} %%{y} 5% $',
				list: '${local.l}', mixed: '${local.a}-${upper(local.a)}', object: { '${local.a}k': '${local.n}', '//': 'kept' }
			}
		}), [
			'locals {', '  a = "x"', '  l = [4, null, true]', '  n = 3', '}',
			'inputs = {', '  call      = "a=1"', '  directive = "yes"', '  escaped   = "$${x} %%{y} 5% $"', '  list      = [4, null, true]',
			'  mixed     = "x-X"', '  object = {', '    "//" = "kept"', '    xk   = 3', '  }', '}', ''
		].join('\n'));
	});

	it('ends a template\'s literal at a line\'s end, so a strip marker reaches no further, and gives up at a lone carriage return', async () => {
		const config = await decode({ inputs: {
			before: 'x \n ${~ 1 ~} \n y', directive: '%{ if true ~}\n yes \n%{~ endif }', last: '${1}\n', whole: '${~ 1 ~}',
			stopped: 'a\rb ${1}', broken: 'a\r\n${1}', mark: '\ufeffx ${1}', inner: '${upper("a")\n}'
		} });
		const inputs = config.inputs!;
		assert.equal(inputs.before, 'x \n1 y');
		assert.equal(inputs.directive, ' yes');
		assert.equal(inputs.last, '1\n');
		assert.equal(String(inputs.whole), '1');
		assert.notEqual(typeof inputs.whole, 'string');
		assert.equal(inputs.stopped, 'a\rb ${1}');
		assert.equal(inputs.broken, 'a\r\n1');
		assert.equal(inputs.mark, 'x 1');
		assert.equal(inputs.inner, 'A');
	});

	it('reads a block written as an object or an array of them, and a file written as an array', async () => {
		assert.equal(await asHcl([
			{ terraform: [{ source: './m', before_hook: [{ a: { commands: ['plan'], execute: ['x', '${1 + 1}'] } }, { b: [{ commands: ['plan'], execute: ['y'] }] }] }], engine: null },
			{ '//': 'comment', remote_state: { backend: 'local', config: { path: '${upper("p")}' } }, prevent_destroy: 'true' }
		]), [
			'terraform {', '  source = "./m"', '  before_hook "a" {', '    commands = ["plan"]', '    execute  = ["x", "2"]', '  }',
			'  before_hook "b" {', '    commands = ["plan"]', '    execute  = ["y"]', '  }', '}',
			'remote_state {', '  backend = "local"', '  config = {', '    path = "P"', '  }', '}', 'prevent_destroy = true', ''
		].join('\n'));
	});

	it('reads null inputs as empty ones', async () => {
		assert.deepEqual((await decode({ inputs: null })).inputs, {});
	});

	it('expands a dependency, and quotes its block in HCL as it was written', async () => {
		const config = await decode({ dependency: { shard: {
			'//': 'comment', expansion: [{ count: 2 }], config_path: '../shard-${count.index}', skip_outputs: true,
			mock_outputs: { 'a b': 'x\ty "${count.index}"', id: '$${literal}', none: {} }
		} } });
		assert.deepEqual(config.dependencyBlocks.map(dependency => dependency.configPath), ['../shard-0', '../shard-1']);
		assert.equal(config.dependencyBlocks[0].instance!.source.text, [
			'dependency "shard" {', '  expansion {', '    count = 2', '  }', '', '  config_path  = "../shard-${count.index}"', '  skip_outputs = true',
			'  mock_outputs = {', '    "a b" = "x\\ty \\"${count.index}\\""', '    id    = "$${literal}"', '    none  = {}', '  }', '}'
		].join('\n'));
		const numbers = (_key: string, value: unknown): unknown => value instanceof CtyNumber ? Number(value.toString()) : value;
		const rendered = JSON.parse(JSON.stringify(terragruntConfigAsCty(config), numbers)) as { dependency: Record<string, unknown> };
		assert.deepEqual(rendered.dependency.shard, {
			config_path: '../shard-${count.index}', expansion: { count: 2 },
			mock_outputs: { 'a b': 'x\ty "${count.index}"', id: '$${literal}', none: {} }, skip_outputs: true
		});
	});

	it('places a fault in an expansion where HCL\'s JSON scanner does', async () => {
		await assert.rejects(decode('{\n\t"dependency": {\n\t\t"\u00e9": {"config_path": "x", "expansion": {"count": -1}}\n\t}\n}\n'),
			{ message: `${path.join(root, FILE)}:3,45-56: count is -1; it must not be negative` });
		await assert.rejects(decode('{"dependency":{"a":{"expansion":[{"count":1},{"count":2}],"config_path":"x"}}}'),
			{ message: `${path.join(root, FILE)}:1,33-34: the dependency block declares more than one expansion block; a block may declare at most one` });
		await assert.rejects(decode('{"dependency":{"a":{"expansion":{},"config_path":"x"}}}'),
			{ message: `${path.join(root, FILE)}:1,33-34: the expansion block sets neither for_each nor count; set exactly one` });
	});

	it('refuses two keys that evaluate to one, and a null key', async () => {
		await assert.rejects(decode('{"locals":{"k":"a"},"inputs":{"o":{"${local.k}":1,"a":2}}}'),
			{ message: `An attribute named "a" was already defined at ${path.join(root, FILE)}:1,36-48.` });
		await assert.rejects(decode('{"locals":{"k":"a"},"inputs":{"${local.k}":1,"a":2}}'),
			{ message: `An attribute named "a" was already defined at ${path.join(root, FILE)}:1,31-43.` });
		await assert.rejects(decode('{"inputs":{"${null}":1}}'), { message: 'Cannot use null value as an object key.' });
	});

	it('places a fault in an expression where it is written in the file, past any escape before it', async () => {
		const source = '{"inputs":{"a":"\\u00e9\\t${local.nope}"}}';
		await assert.rejects(decode(source), (error: unknown) => {
			assert.ok(error instanceof LocatedEvaluationError, String(error));
			assert.equal(source.slice(error.range.start.character, error.range.end.character), 'local.nope');
			return true;
		});
	});

	describe('includes', () => {
		beforeEach(async () => {
			await fs.writeFile(path.join(root, 'root.hcl'), 'locals {\n  r = "root"\n}\ninputs = {\n  from = local.r\n}\n');
			await fs.writeFile(path.join(root, 'root.hcl.json'), '{"locals": {"a": 1}, "inputs": {"b": "${local.a}"}}');
		});

		it('merges a labelled include, and exposes it', async () => {
			assert.deepEqual((await decode({ include: { root: { path: 'root.hcl', expose: true } }, inputs: { own: '${include.root.locals.r}' } })).inputs, { from: 'root', own: 'root' });
		});

		it('labels a bare include, and reads the rest of the file as Terragrunt rewrites it', async () => {
			const large = '12345678901234567890';
			for (const include of ['{"path": "root.hcl"}', '[{"path": "root.hcl"}]']) {
				const config = await decode(`{"include": ${include}, "inputs": {"n": ${large}}, "dependency": {"d": {"skip_outputs": true, "config_path": "../d", "expansion": {"count": 1e0}}}}`);
				assert.deepEqual([String(config.inputs!.n), config.inputs!.from], ['12345678901234567000', 'root']);
				assert.equal(config.dependencyBlocks[0].instance!.source.text, 'dependency "d" {\n  config_path = "../d"\n  expansion {\n    count = 1\n  }\n\n  skip_outputs = true\n}');
			}
			const labelled = await decode(`{"include": {"r": {"path": "root.hcl"}}, "inputs": {"n": ${large}}}`);
			assert.equal(String(labelled.inputs!.n), large);
		});

		it('refuses an included JSON file, as Terragrunt reads it as native syntax, unless nothing reads it', async () => {
			const refused = { name: 'HclSyntaxError', message: 'line 1, column 1: Argument or block definition required; An argument or block definition is required here.' };
			await assert.rejects(decode({ include: { r: { path: 'root.hcl.json' } } }), refused);
			await assert.rejects(decode({ include: { r: { path: 'root.hcl.json', expose: true, merge_strategy: 'no_merge' } } }), refused);
			await assert.rejects(decode('include "r" {\n  path = "root.hcl.json"\n}\n', 'terragrunt.hcl'), refused);
			assert.deepEqual((await decode({ include: { r: { path: 'root.hcl.json', merge_strategy: 'no_merge' } }, inputs: { m: 'x' } })).inputs, { m: 'x' });
		});

		it('gives read_terragrunt_config() a JSON file evaluated', async () => {
			const config = await decode('inputs = read_terragrunt_config("root.hcl.json").inputs\n', 'terragrunt.hcl');
			assert.equal(String(config.inputs!.b), '1');
		});
	});

	it('takes a literal that converts to an attribute\'s type, in either syntax, and still reports one that does not', () => {
		const errors = (file: string, content: string) => new ParsedDocument(new Workspace(), pathToFileURL(path.join(root, file)).toString(), content)
			.getDiagnostics().filter(item => item.severity === DiagnosticSeverity.Error).map(item => item.message);
		assert.deepEqual(errors(FILE, '{"prevent_destroy": "true", "iam_role": null, "iam_assume_role_duration": "3600", "terraform_binary": 1}'), []);
		assert.deepEqual(errors('terragrunt.hcl', 'prevent_destroy          = "true"\niam_role                 = null\niam_assume_role_duration = "3600"\n'), []);
		assert.deepEqual(errors(FILE, '{"prevent_destroy": "yes"}'), ['Attribute "prevent_destroy" expects boolean, got string']);
		assert.deepEqual(errors('terragrunt.hcl', 'iam_assume_role_duration = "soon"\n'), ['Attribute "iam_assume_role_duration" expects number, got string']);
	});
});
