import { expect } from 'chai';

import { goParseDuration, goParseInt } from '../src/go-parse';

// What Terragrunt v1.2.2 took and refused, recorded through render's --cas-clone-depth, an integer flag, and
// --cas-probe-ttl, a duration flag, with the offline-cas experiment on.

describe('Go number and duration readings', () => {
	it('reads an integer as Terragrunt v1.2.2\'s integer flags do', () => {
		for (const [text, value] of [
			['0x1F90', 8080n], ['010', 8n], ['1_000', 1000n], ['0b101', 5n], ['0o17', 15n], ['-5', -5n], ['+7', 7n], ['0', 0n],
			['9223372036854775807', 9223372036854775807n], ['-9223372036854775808', -9223372036854775808n]
		] as [string, bigint][]) {
			expect(goParseInt(text), text).to.equal(value);
		}
		for (const text of ['08', '_1', '9223372036854775808', '0x', '1__0', 'nope', '', '1.0']) {
			expect(goParseInt(text), text).to.equal(undefined);
		}
	});

	it('reads a duration as Terragrunt v1.2.2\'s duration flag does', () => {
		for (const [text, nanoseconds] of [
			['1.5h', 5_400_000_000_000n], ['-0s', 0n], ['.5s', 500_000_000n], ['0', 0n], ['1.s', 1_000_000_000n],
			['+1m', 60_000_000_000n], ['1µs', 1_000n], ['1h30m', 5_400_000_000_000n], ['-1s', -1_000_000_000n]
		] as [string, bigint][]) {
			expect(goParseDuration(text), text).to.equal(nanoseconds);
		}
		for (const [text, problem] of [
			['1e3s', 'time: unknown unit "e" in duration "1e3s"'],
			['1h-1m', 'time: unknown unit "h-" in duration "1h-1m"'],
			['5', 'time: missing unit in duration "5"'],
			['', 'time: invalid duration ""'],
			['x', 'time: invalid duration "x"'],
			['1d', 'time: unknown unit "d" in duration "1d"'],
			['9223372036854775808ns', 'time: invalid duration "9223372036854775808ns"'],
			['2562048h', 'time: invalid duration "2562048h"']
		] as [string, string][]) {
			expect(goParseDuration(text), text).to.deep.equal({ problem });
		}
	});
});
