/*
 * Go's readings of a number and of a duration from text, as Terragrunt's flags take them: `strconv.ParseInt` with base
 * 0 and `time.ParseDuration` (https://github.com/golang/go, BSD licence), with the messages Go gives.
 */

/** The digits each base prefix of a Go integer literal takes, `_` allowed between them and after the prefix. */
const INTEGER_SYNTAX = [
	/^0[xX](?:_?[0-9a-fA-F])+$/,
	/^0[bB](?:_?[01])+$/,
	/^0[oO](?:_?[0-7])+$/,
	// A leading 0 alone is octal, and 0 itself is one.
	/^0(?:_?[0-7])*$/,
	/^[1-9](?:_?[0-9])*$/
];

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Reads an integer as Go's `strconv.ParseInt(text, 0, 64)` does: an optional sign, then a decimal, `0x`, `0b`, `0o` or
 * leading-zero octal literal with `_` between digits, in the range of a 64-bit integer.
 *
 * @param text the text.
 * @returns the integer, or undefined when Go refuses the text.
 */
export function goParseInt(text: string): bigint | undefined {
	const sign = text.startsWith('-') ? -1n : 1n;
	const digits = text.startsWith('-') || text.startsWith('+') ? text.slice(1) : text;
	if (!INTEGER_SYNTAX.some(syntax => syntax.test(digits))) return undefined;
	const plain = digits.replace(/_/g, '');
	const value = sign * BigInt(/^0[0-7]+$/.test(plain) ? `0o${plain.slice(1)}` : plain);
	return value < INT64_MIN || value > INT64_MAX ? undefined : value;
}

/** What each unit of a duration is in nanoseconds. */
const DURATION_UNITS: Record<string, bigint> = {
	ns: 1n,
	us: 1_000n,
	'µs': 1_000n,
	'μs': 1_000n,
	ms: 1_000_000n,
	s: 1_000_000_000n,
	m: 60_000_000_000n,
	h: 3_600_000_000_000n
};

/**
 * Quotes text as Go's `time` package quotes it in a message: in double quotes, with `"` and `\` escaped and each byte
 * of a control or non-ASCII character as `\x` and two hex digits.
 *
 * @param text the text.
 * @returns the quoted text.
 */
function timeQuoted(text: string): string {
	let out = '"';
	for (const character of text) {
		const code = character.codePointAt(0)!;
		if (code >= 0x80 || code < 0x20) {
			for (const byte of Buffer.from(character, 'utf8')) out += `\\x${byte.toString(16).padStart(2, '0')}`;
		} else {
			out += character === '"' || character === '\\' ? `\\${character}` : character;
		}
	}
	return `${out}"`;
}

/**
 * Reads a duration as Go's `time.ParseDuration` does: an optional sign and a run of decimal numbers, each with a unit
 * of ns, us (or µs), ms, s, m or h, such as `1h30m` or `-1.5s`, within the range of a 64-bit count of nanoseconds.
 *
 * @param text the text.
 * @returns the duration in nanoseconds, or why Go refuses the text, in Go's words.
 */
export function goParseDuration(text: string): bigint | { problem: string } {
	const invalid = { problem: `time: invalid duration ${timeQuoted(text)}` };
	let rest = text;
	let negative = false;
	if (rest.startsWith('-') || rest.startsWith('+')) {
		negative = rest.startsWith('-');
		rest = rest.slice(1);
	}
	if (rest === '0') return 0n;
	if (rest === '') return invalid;
	const limit = 2n ** 63n;
	let total = 0n;
	while (rest !== '') {
		if (!/^[0-9.]/.test(rest)) return invalid;
		const whole = /^[0-9]*/.exec(rest)![0];
		rest = rest.slice(whole.length);
		let value = 0n;
		for (const digit of whole) {
			if (value > limit / 10n) return invalid;
			value = value * 10n + BigInt(digit);
			if (value > limit) return invalid;
		}
		let fraction = 0n;
		let scale = 1;
		let fractionDigits = '';
		if (rest.startsWith('.')) {
			rest = rest.slice(1);
			fractionDigits = /^[0-9]*/.exec(rest)![0];
			rest = rest.slice(fractionDigits.length);
			// Digits past what an int64 holds are read and dropped, as Go's leadingFraction drops them.
			let overflow = false;
			for (const digit of fractionDigits) {
				if (overflow) continue;
				if (fraction > (2n ** 63n - 1n) / 10n) {
					overflow = true;
					continue;
				}
				const next = fraction * 10n + BigInt(digit);
				if (next > 2n ** 63n) {
					overflow = true;
					continue;
				}
				fraction = next;
				scale *= 10;
			}
		}
		if (whole === '' && fractionDigits === '') return invalid;
		const unitText = /^[^0-9.]*/.exec(rest)![0];
		if (unitText === '') return { problem: `time: missing unit in duration ${timeQuoted(text)}` };
		rest = rest.slice(unitText.length);
		const unit = DURATION_UNITS[unitText];
		if (unit === undefined) return { problem: `time: unknown unit ${timeQuoted(unitText)} in duration ${timeQuoted(text)}` };
		if (value > limit / unit) return invalid;
		value *= unit;
		if (fraction > 0n) {
			// Go adds the fraction in floating point, as float64(f) * (float64(unit) / scale), truncated.
			value += BigInt(Math.trunc(Number(fraction) * (Number(unit) / scale)));
			if (value > limit) return invalid;
		}
		total += value;
		if (total > limit) return invalid;
	}
	if (negative) return -total;
	return total > limit - 1n ? invalid : total;
}
