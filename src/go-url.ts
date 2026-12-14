import { isIPv4, isIPv6 } from 'node:net';

import { goQuoted } from './go-quote';

/*
 * Go's net/url, as Go 1.27 parses and writes a URL, for what Terragrunt computes from a module source.
 *
 * Every string here is a byte string, as Go's strings are: each character is one byte of the UTF-8 text, so escaping
 * and unescaping work on the bytes Go works on. {@link toByteString} and {@link fromByteString} convert.
 */

/** The text's UTF-8 bytes, one character each. */
export function toByteString(text: string): string {
	return Buffer.from(text, 'utf8').toString('latin1');
}

/** The text whose UTF-8 bytes a byte string holds. */
export function fromByteString(bytes: string): string {
	return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** The part of a URL a string is escaped or unescaped for, as Go's encoding modes name them. */
export type GoUrlEncoding = 'path' | 'pathSegment' | 'host' | 'zone' | 'userPassword' | 'queryComponent' | 'fragment';

/** A URL as Go's url.URL holds it; see https://pkg.go.dev/net/url#URL. */
export interface GoURL {
	scheme: string;
	/** Encoded opaque data, for a URL whose scheme is not followed by a slash. */
	opaque: string;
	/** The userinfo, undefined for none; a password only when one was given. */
	user?: { username: string; password?: string };
	host: string;
	/** The path, decoded. */
	path: string;
	/** The path as written, when it differs from the path's default encoding. */
	rawPath: string;
	rawQuery: string;
	forceQuery: boolean;
	omitHost: boolean;
	/** The fragment, decoded. */
	fragment: string;
	rawFragment: string;
}

/** A failure of {@link goUrlParse}, worded as Go's url.Error. */
export class GoUrlError extends Error {
	constructor(url: string, reason: string) {
		super(`parse ${goQuoted(fromByteString(url))}: ${reason}`);
		this.name = 'GoUrlError';
	}
}

/** A reason a URL is refused, before the operation and URL are put around it. */
class UrlProblem extends Error {}

/** A URL with nothing set. */
export function emptyGoUrl(): GoURL {
	return { scheme: '', opaque: '', host: '', path: '', rawPath: '', rawQuery: '', forceQuery: false, omitHost: false, fragment: '', rawFragment: '' };
}

const upperhex = '0123456789ABCDEF';

function isAlphanumeric(c: string): boolean {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
}

function isHex(c: string): boolean {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

function unhex(c: string): number {
	return Number.parseInt(c, 16);
}

/** Whether a byte is escaped in the given part of a URL, as Go's shouldEscape says (RFC 3986). */
function shouldEscape(c: string, mode: GoUrlEncoding): boolean {
	if (isAlphanumeric(c)) return false;
	if ((mode === 'host' || mode === 'zone') && '!$&\'()*+,;=:[]<>"'.includes(c)) return false;
	if ('-_.~'.includes(c)) return false;
	if ('$&+,/:;=?@'.includes(c)) {
		switch (mode) {
			case 'path': return c === '?';
			case 'pathSegment': return c === '/' || c === ';' || c === ',' || c === '?';
			case 'userPassword': return c === '@' || c === '/' || c === '?' || c === ':';
			case 'queryComponent': return true;
			case 'fragment': return false;
			default: break;
		}
	}
	if (mode === 'fragment' && '!()*'.includes(c)) return false;
	return true;
}

/**
 * Decodes each `%XX` of a part of a URL, and `+` to a space in a query component, as Go's unescape does.
 *
 * @throws UrlProblem for a malformed escape, or a byte a host may not hold.
 */
function unescape(s: string, mode: GoUrlEncoding): string {
	let n = 0;
	let hasPlus = false;
	for (let i = 0; i < s.length;) {
		const c = s[i];
		if (c === '%') {
			n++;
			if (i + 2 >= s.length || !isHex(s[i + 1]) || !isHex(s[i + 2])) {
				throw new UrlProblem(`invalid URL escape ${goQuoted(fromByteString(s.slice(i, i + 3)))}`);
			}
			if (mode === 'host' && unhex(s[i + 1]) < 8 && s.slice(i, i + 3) !== '%25') {
				throw new UrlProblem(`invalid URL escape ${goQuoted(fromByteString(s.slice(i, i + 3)))}`);
			}
			if (mode === 'zone') {
				const v = String.fromCharCode(unhex(s[i + 1]) << 4 | unhex(s[i + 2]));
				if (s.slice(i, i + 3) !== '%25' && v !== ' ' && shouldEscape(v, 'host')) {
					throw new UrlProblem(`invalid URL escape ${goQuoted(fromByteString(s.slice(i, i + 3)))}`);
				}
			}
			i += 3;
		} else if (c === '+') {
			hasPlus = mode === 'queryComponent';
			i++;
		} else {
			if ((mode === 'host' || mode === 'zone') && c.charCodeAt(0) < 0x80 && shouldEscape(c, mode)) {
				throw new UrlProblem(`invalid character ${goQuoted(c)} in host name`);
			}
			i++;
		}
	}
	if (n === 0 && !hasPlus) return s;
	let t = '';
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '%') {
			t += String.fromCharCode(unhex(s[i + 1]) << 4 | unhex(s[i + 2]));
			i += 2;
		} else if (c === '+') {
			t += mode === 'queryComponent' ? ' ' : '+';
		} else {
			t += c;
		}
	}
	return t;
}

/** Escapes a part of a URL as Go's escape does. */
export function goUrlEscape(s: string, mode: GoUrlEncoding): string {
	let t = '';
	for (const c of s) {
		if (c === ' ' && mode === 'queryComponent') t += '+';
		else if (shouldEscape(c, mode)) {
			const b = c.charCodeAt(0);
			t += `%${upperhex[b >> 4]}${upperhex[b & 15]}`;
		} else t += c;
	}
	return t;
}

/** The scheme a URL starts with and the rest, as Go's getScheme splits them. */
function getScheme(rawURL: string): [string, string] {
	for (let i = 0; i < rawURL.length; i++) {
		const c = rawURL[i];
		if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) continue;
		if ((c >= '0' && c <= '9') || c === '+' || c === '-' || c === '.') {
			if (i === 0) return ['', rawURL];
			continue;
		}
		if (c === ':') {
			if (i === 0) throw new UrlProblem('missing protocol scheme');
			return [rawURL.slice(0, i), rawURL.slice(i + 1)];
		}
		return ['', rawURL];
	}
	return ['', rawURL];
}

/** Whether a port is empty or `:` and digits. */
function validOptionalPort(port: string): boolean {
	if (port === '') return true;
	if (port[0] !== ':') return false;
	return /^[0-9]*$/.test(port.slice(1));
}

/** Whether userinfo holds only what Go's validUserinfo lets it hold. */
function validUserinfo(s: string): boolean {
	return /^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(s);
}

/** Parses the host and port of an authority as Go's parseHost does, under Go 1.27's strict colons. */
function parseHost(scheme: string, host: string): string {
	const openBracket = host.lastIndexOf('[');
	if (openBracket > 0) throw new UrlProblem('invalid IP-literal');
	if (openBracket === 0) {
		const closeBracket = host.lastIndexOf(']');
		if (closeBracket < 0) throw new UrlProblem('missing \']\' in host');
		const colonPort = host.slice(closeBracket + 1);
		if (!validOptionalPort(colonPort)) throw new UrlProblem(`invalid port ${goQuoted(fromByteString(colonPort))} after host`);
		const unescapedColonPort = unescape(colonPort, 'host');
		const hostname = host.slice(1, closeBracket);
		const zone = hostname.indexOf('%25');
		const unescapedHostname = zone >= 0
			? unescape(hostname.slice(0, zone), 'host') + unescape(hostname.slice(zone), 'zone')
			: unescape(hostname, 'host');
		// Only an IPv6 address may be enclosed in brackets, an IPv4-mapped one among them.
		if (isIPv4(unescapedHostname)) throw new UrlProblem('invalid IP-literal');
		if (!isIPv6(unescapedHostname)) throw new UrlProblem(`invalid host: ParseAddr(${goQuoted(fromByteString(unescapedHostname))}): unable to parse IP`);
		return `[${unescapedHostname}]${unescapedColonPort}`;
	}
	let i = host.indexOf(':');
	if (i !== -1) {
		const lastColon = host.lastIndexOf(':');
		// Colons in the host are let through for schemes other than http and https.
		if (lastColon !== i && scheme !== 'http' && scheme !== 'https') i = lastColon;
		const colonPort = host.slice(i);
		if (!validOptionalPort(colonPort)) throw new UrlProblem(`invalid port ${goQuoted(fromByteString(colonPort))} after host`);
	}
	return unescape(host, 'host');
}

/** Parses an authority, `[userinfo@]host[:port]`, as Go's parseAuthority does. */
function parseAuthority(scheme: string, authority: string): { user?: GoURL['user']; host: string } {
	const at = authority.lastIndexOf('@');
	const host = parseHost(scheme, at < 0 ? authority : authority.slice(at + 1));
	if (at < 0) return { host };
	const userinfo = authority.slice(0, at);
	if (!validUserinfo(userinfo)) throw new UrlProblem('net/url: invalid userinfo');
	const colon = userinfo.indexOf(':');
	if (colon < 0) return { user: { username: unescape(userinfo, 'userPassword') }, host };
	return {
		user: { username: unescape(userinfo.slice(0, colon), 'userPassword'), password: unescape(userinfo.slice(colon + 1), 'userPassword') },
		host
	};
}

/** Sets a URL's path and raw path from an escaped path, as Go's setPath does. */
function setPath(url: GoURL, p: string): void {
	url.path = unescape(p, 'path');
	url.rawPath = goUrlEscape(url.path, 'path') === p ? '' : p;
}

/** Whether a raw path or fragment holds only bytes Go's validEncoded lets it hold. */
function validEncoded(s: string, mode: GoUrlEncoding): boolean {
	for (const c of s) {
		if ('!$&\'()*+,;=:@[]%'.includes(c)) continue;
		if (shouldEscape(c, mode)) return false;
	}
	return true;
}

/**
 * Parses a URL, which may be relative, as Go's url.Parse does.
 *
 * @param rawURL the URL, as a byte string.
 * @returns the URL.
 * @throws GoUrlError worded as Go's, for a URL Go refuses.
 */
export function goUrlParse(rawURL: string): GoURL {
	const hash = rawURL.indexOf('#');
	const u = hash < 0 ? rawURL : rawURL.slice(0, hash);
	const frag = hash < 0 ? '' : rawURL.slice(hash + 1);
	let url: GoURL;
	try {
		url = parse(u);
	} catch (error) {
		if (error instanceof UrlProblem) throw new GoUrlError(u, error.message);
		throw error;
	}
	if (frag === '') return url;
	try {
		url.fragment = unescape(frag, 'fragment');
	} catch (error) {
		if (error instanceof UrlProblem) throw new GoUrlError(rawURL, error.message);
		throw error;
	}
	url.rawFragment = goUrlEscape(url.fragment, 'fragment') === frag ? '' : frag;
	return url;
}

function parse(rawURL: string): GoURL {
	if (/[\x00-\x1f\x7f]/.test(rawURL)) throw new UrlProblem('net/url: invalid control character in URL');
	const url = emptyGoUrl();
	if (rawURL === '*') {
		url.path = '*';
		return url;
	}
	let rest: string;
	[url.scheme, rest] = getScheme(rawURL);
	url.scheme = url.scheme.toLowerCase();
	if (rest.endsWith('?') && rest.split('?').length === 2) {
		url.forceQuery = true;
		rest = rest.slice(0, -1);
	} else {
		const question = rest.indexOf('?');
		if (question >= 0) {
			url.rawQuery = rest.slice(question + 1);
			rest = rest.slice(0, question);
		}
	}
	if (!rest.startsWith('/')) {
		if (url.scheme !== '') {
			// A rootless path after a scheme is opaque, per RFC 3986.
			url.opaque = rest;
			return url;
		}
		const slash = rest.indexOf('/');
		if ((slash < 0 ? rest : rest.slice(0, slash)).includes(':')) {
			throw new UrlProblem('first path segment in URL cannot contain colon');
		}
	}
	if ((url.scheme !== '' || !rest.startsWith('///')) && rest.startsWith('//')) {
		let authority = rest.slice(2);
		rest = '';
		const slash = authority.indexOf('/');
		if (slash >= 0) {
			rest = authority.slice(slash);
			authority = authority.slice(0, slash);
		}
		const parsed = parseAuthority(url.scheme, authority);
		url.user = parsed.user;
		url.host = parsed.host;
	} else if (url.scheme !== '' && rest.startsWith('/')) {
		url.omitHost = true;
	}
	setPath(url, rest);
	return url;
}

/** A URL's path, escaped: its raw path when that is a valid escaping of it, as Go's EscapedPath gives it. */
function escapedPath(url: GoURL): string {
	if (url.rawPath !== '' && validEncoded(url.rawPath, 'path')) {
		try {
			if (unescape(url.rawPath, 'path') === url.path) return url.rawPath;
		} catch (error) {
			if (!(error instanceof UrlProblem)) throw error;
		}
	}
	if (url.path === '*') return '*';
	return goUrlEscape(url.path, 'path');
}

/** A URL's fragment, escaped, as Go's EscapedFragment gives it. */
function escapedFragment(url: GoURL): string {
	if (url.rawFragment !== '' && validEncoded(url.rawFragment, 'fragment')) {
		try {
			if (unescape(url.rawFragment, 'fragment') === url.fragment) return url.rawFragment;
		} catch (error) {
			if (!(error instanceof UrlProblem)) throw error;
		}
	}
	return goUrlEscape(url.fragment, 'fragment');
}

/** The userinfo as Go's Userinfo.String writes it. */
function userinfoString(user: NonNullable<GoURL['user']>): string {
	const name = goUrlEscape(user.username, 'userPassword');
	return user.password === undefined ? name : `${name}:${goUrlEscape(user.password, 'userPassword')}`;
}

/**
 * Writes a URL back out as Go's URL.String does.
 *
 * @param url the URL.
 * @returns the URL, as a byte string.
 */
export function goUrlString(url: GoURL): string {
	let buf = '';
	if (url.scheme !== '') buf += `${url.scheme}:`;
	if (url.opaque !== '') {
		buf += url.opaque;
	} else {
		if (url.scheme !== '' || url.host !== '' || url.user !== undefined) {
			if (!(url.omitHost && url.host === '' && url.user === undefined)) {
				if (url.host !== '' || url.path !== '' || url.user !== undefined) buf += '//';
				if (url.user !== undefined) buf += `${userinfoString(url.user)}@`;
				if (url.host !== '') buf += goUrlEscape(url.host, 'host');
			}
		}
		let path = escapedPath(url);
		if (url.omitHost && url.host === '' && url.user === undefined && path.startsWith('//')) {
			// The first slash of a path that would read as an authority is escaped.
			buf += '%2F';
			path = path.slice(1);
		}
		if (path !== '' && path[0] !== '/' && url.host !== '') buf += '/';
		if (buf === '') {
			// A first segment holding a colon would read as a scheme.
			const slash = path.indexOf('/');
			if ((slash < 0 ? path : path.slice(0, slash)).includes(':')) buf += './';
		}
		buf += path;
	}
	if (url.forceQuery || url.rawQuery !== '') buf += `?${url.rawQuery}`;
	if (url.fragment !== '') buf += `#${escapedFragment(url)}`;
	return buf;
}

/**
 * Parses a query string as Go's url.ParseQuery does, into each key's values in the order given.
 *
 * @param query the query, without its `?`, as a byte string.
 * @returns the values read, by key in the order each key first appears, and the error Go gives with them, worded as
 *   Go's: past 10000 pairs, or for the last pair holding a semicolon, else the first key or value that cannot be
 *   unescaped; each pair that can be read is read regardless.
 */
export function goParseQuery(query: string): { values: Map<string, string[]>; error?: Error } {
	const values = new Map<string, string[]>();
	if (query.split('&').length > 10000) return { values, error: new Error('number of URL query parameters exceeded limit') };
	let failure: Error | undefined;
	let rest = query;
	while (rest !== '') {
		const amp = rest.indexOf('&');
		const key = amp < 0 ? rest : rest.slice(0, amp);
		rest = amp < 0 ? '' : rest.slice(amp + 1);
		if (key.includes(';')) {
			failure = new Error('invalid semicolon separator in query');
			continue;
		}
		if (key === '') continue;
		const equals = key.indexOf('=');
		try {
			const name = unescape(equals < 0 ? key : key.slice(0, equals), 'queryComponent');
			const value = unescape(equals < 0 ? '' : key.slice(equals + 1), 'queryComponent');
			values.set(name, [...values.get(name) ?? [], value]);
		} catch (error) {
			if (!(error instanceof UrlProblem)) throw error;
			failure ??= new Error(error.message);
		}
	}
	return failure === undefined ? { values } : { values, error: failure };
}

/** Writes query values as Go's Values.Encode does: sorted by key, each escaped as a query component. */
export function goEncodeQuery(values: Map<string, string[]>): string {
	const parts: string[] = [];
	for (const key of [...values.keys()].sort()) {
		const escapedKey = goUrlEscape(key, 'queryComponent');
		for (const value of values.get(key)!) parts.push(`${escapedKey}=${goUrlEscape(value, 'queryComponent')}`);
	}
	return parts.join('&');
}
