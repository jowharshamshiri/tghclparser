import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
	fromByteString,
	goEncodeQuery,
	goParseQuery,
	goUrlParse,
	GoUrlError,
	goUrlString,
	type GoURL,
	toByteString
} from './go-url';

/*
 * Where Terragrunt v1.2.2 puts a unit's module source, which get_working_dir() answers: tf.NewSource over the source
 * that GetTerraformSourceURL chooses, canonicalised by go-getter v2.2.6's detectors as Terragrunt runs them.
 *
 * Strings inside are byte strings (see ./go-url), as Go's are; paths come in and go out as text.
 */

/** What Terragrunt warns about while it works out a source's directory. */
export type SourceWarning = (message: string) => void;

const windows = process.platform === 'win32';
const separator = windows ? '\\' : '/';

/** Go's filepath.ToSlash. */
function toSlash(p: string): string {
	return windows ? p.replaceAll('\\', '/') : p;
}

/** Go's path.Clean, for `/`-separated paths. */
function cleanSlashPath(p: string): string {
	if (p === '') return '.';
	const rooted = p.startsWith('/');
	const out: string[] = [];
	for (const element of p.split('/')) {
		if (element === '' || element === '.') continue;
		if (element === '..') {
			if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
			else if (!rooted) out.push('..');
			continue;
		}
		out.push(element);
	}
	const joined = out.join('/');
	if (rooted) return `/${joined}`;
	return joined === '' ? '.' : joined;
}

/** Go's filepath.Clean on this platform. */
function filepathClean(p: string): string {
	if (!windows) return cleanSlashPath(p);
	if (p === '') return '.';
	const normalized = path.win32.normalize(p);
	return normalized.length > path.win32.parse(normalized).root.length ? normalized.replace(/\\+$/, '') : normalized;
}

/** Go's filepath.Join on this platform: the elements that are not empty, joined and cleaned. */
function filepathJoin(...elements: string[]): string {
	const given = elements.filter(element => element !== '');
	return given.length === 0 ? '' : filepathClean(given.join(separator));
}

/** Go's path.Join: the elements that are not empty, joined with `/` and cleaned. */
function slashJoin(...elements: string[]): string {
	const given = elements.filter(element => element !== '');
	return given.length === 0 ? '' : cleanSlashPath(given.join('/'));
}

/** Go's filepath.IsAbs on this platform. */
function filepathIsAbs(p: string): boolean {
	return windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(p) : p.startsWith('/');
}

/** Terragrunt's EncodeBase64Sha1: the SHA-1 of the bytes, in unpadded URL-safe base 64. */
function encodeBase64Sha1(bytes: string): string {
	return createHash('sha1').update(Buffer.from(bytes, 'latin1')).digest('base64url');
}

/** go-getter's helper/url.Parse, which on Windows takes a path with a drive letter for a file URL. */
function urlhelperParse(rawURL: string): GoURL {
	if (!windows) return goUrlParse(rawURL);
	let raw = toSlash(rawURL);
	if (raw.length > 1 && raw[1] === ':') raw = `file://${raw}`;
	const url = goUrlParse(raw);
	if (url.host.length > 1 && url.host[1] === ':' && raw.startsWith('file://')) {
		url.path = `${url.host}${url.path}`;
		url.host = '';
	}
	if (url.path.length > 2 && url.path[0] === '/' && url.path[2] === ':') url.path = url.path.slice(1);
	return url;
}

/** go-getter's SourceDirSubdir: the source without its `//subdirectory`, the query kept, and the subdirectory. */
function sourceDirSubdir(src: string): [string, string] {
	let stop = src.indexOf('?');
	if (stop < 0) stop = src.length;
	const scheme = src.slice(0, stop).indexOf('://');
	const offset = scheme < 0 ? 0 : scheme + 3;
	let index = src.slice(offset, stop).indexOf('//');
	if (index < 0) return [src, ''];
	index += offset;
	let subdir = src.slice(index + 2);
	let base = src.slice(0, index);
	const query = subdir.indexOf('?');
	if (query >= 0) {
		base += subdir.slice(query);
		subdir = subdir.slice(0, query);
	}
	return [base, subdir];
}

/** Terragrunt's SplitForcedGetter: a `getter::` prefix of ASCII letters and digits, and the rest. */
function splitForcedGetter(src: string): [string, string] {
	const at = src.indexOf('::');
	if (at <= 0 || !/^[A-Za-z0-9]+$/.test(src.slice(0, at))) return ['', src];
	return [src.slice(0, at), src.slice(at + 2)];
}

/** The answer of one of go-getter's detectors: undefined when it does not recognise the source. */
type Detector = (src: string, pwd: string) => Promise<string | undefined>;

/** What go-getter's detectors refuse, worded as they word it. */
class DetectorError extends Error {}

/**
 * Parses a URL a detector builds, a failure worded as the detector words it.
 *
 * @param url the URL.
 * @param host the host's name in the detector's message, such as GitHub.
 */
function detectorParse(url: string, host: string): GoURL {
	try {
		return goUrlParse(url);
	} catch (error) {
		if (!(error instanceof GoUrlError)) throw error;
		throw new DetectorError(`error parsing ${host} URL: ${error.message}`);
	}
}

/** go-getter's GitHubDetector and GitLabDetector: `<host>/owner/repo[/sub/dir]` as a git URL over https. */
function hostShorthandDetector(prefix: string, name: string): Detector {
	return async src => {
		if (src === '' || !src.startsWith(`${prefix}/`)) return undefined;
		const parts = src.split('/');
		if (parts.length < 3) throw new DetectorError(`${name} URLs should be ${prefix}/username/repo`);
		const url = detectorParse(`https://${parts.slice(0, 3).join('/')}`, name);
		if (!url.path.endsWith('.git')) url.path += '.git';
		if (parts.length > 3) url.path += `//${parts.slice(3).join('/')}`;
		return `git::${goUrlString(url)}`;
	};
}

/** go-getter's detectSSH: an scp-like `user@host:path` as an ssh URL; undefined when it is not one. */
function detectSSH(src: string): GoURL | undefined {
	// Go's `.` is any character but a newline.
	const matched = /^(?:([^@]+)@)?([^:]+):\/?([^\n]+)$/.exec(src);
	if (!matched) return undefined;
	const pathPart = matched[3];
	let question = pathPart.indexOf('?');
	if (question < 0) question = pathPart.length;
	const url: GoURL = {
		scheme: 'ssh', opaque: '', user: { username: matched[1] ?? '' }, host: matched[2], path: pathPart.slice(0, question),
		rawPath: '', rawQuery: '', forceQuery: false, omitHost: false, fragment: '', rawFragment: ''
	};
	if (question < pathPart.length) {
		const { values, error } = goParseQuery(pathPart.slice(question + 1));
		if (error !== undefined) throw new DetectorError(`error parsing GitHub SSH URL: ${error.message}`);
		url.rawQuery = goEncodeQuery(values);
	}
	return url;
}

/** go-getter's GitDetector: an scp-like URL whose user is `git`. */
const gitDetector: Detector = async src => {
	if (src === '') return undefined;
	const url = detectSSH(src);
	if (url?.user?.username !== 'git') return undefined;
	return `git::${goUrlString(url)}`;
};

/** Terragrunt's BitBucket detector: `bitbucket.org/owner/repo` as a git URL over https. */
const bitBucketDetector: Detector = async src => {
	if (!src.startsWith('bitbucket.org/')) return undefined;
	const url = detectorParse(`https://${src}`, 'BitBucket');
	if (!url.path.endsWith('.git')) url.path += '.git';
	return `git::${goUrlString(url)}`;
};

/** go-getter's GCS detector, with the `gcs::` prefix Terragrunt puts on what it finds. */
const gcsDetector: Detector = async src => {
	if (src === '' || !src.includes('googleapis.com/')) return undefined;
	const parts = src.split('/');
	if (parts.length < 5) throw new DetectorError('URL is not a valid GCS URL');
	const url = detectorParse(`https://www.googleapis.com/storage/${parts[2]}/${parts[3]}/${parts.slice(4).join('/')}`, 'GCS');
	return `gcs::${goUrlString(url)}`;
};

/** go-getter's S3 detector, with the `s3::` prefix Terragrunt puts on what it finds. */
const s3Detector: Detector = async src => {
	if (src === '' || !src.includes('.amazonaws.com/')) return undefined;
	const parts = src.split('/');
	if (parts.length < 2) throw new DetectorError('URL is not a valid S3 URL');
	const hostParts = parts[0].split('.');
	let url: string;
	if (hostParts.length === 3) url = `https://${hostParts[0]}.amazonaws.com/${parts.slice(1).join('/')}`;
	else if (hostParts.length === 4) url = `https://${hostParts[1]}.amazonaws.com/${hostParts[0]}/${parts.slice(1).join('/')}`;
	else throw new DetectorError('URL is not a valid S3 URL');
	return `s3::${goUrlString(detectorParse(url, 'S3'))}`;
};

/** go-getter's FileDetector, giving a `file://` URL as Terragrunt's wrapper does: a path joined to a working directory. */
const fileDetector: Detector = async (src, pwd) => {
	if (src === '') return undefined;
	let file = src;
	if (!filepathIsAbs(file)) {
		if (pwd === '') throw new DetectorError('relative paths require a module with a pwd');
		let base = pwd;
		// A working directory that is a link is taken where it leads.
		let link = false;
		try {
			link = (await fs.lstat(fromByteString(pwd))).isSymbolicLink();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
		if (link) base = toByteString(path.resolve(await fs.realpath(fromByteString(pwd))));
		file = filepathJoin(base, file);
	}
	const slashed = toSlash(file);
	return `file://${slashed.startsWith('/') ? slashed : `/${slashed}`}`;
};

/** The detectors Terragrunt's getter.Detect runs, in its order. */
const defaultDetectors: Detector[] = [
	hostShorthandDetector('github.com', 'GitHub'), gitDetector, bitBucketDetector, hostShorthandDetector('gitlab.com', 'GitLab'),
	gcsDetector, s3Detector, fileDetector
];

/** The detectors Terragrunt's normalizeSourceURL asks whether a source is one of theirs without its http scheme. */
const hostDetectors: Detector[] = [
	hostShorthandDetector('github.com', 'GitHub'), hostShorthandDetector('gitlab.com', 'GitLab'), gitDetector, bitBucketDetector
];

/** Terragrunt's getter.Detect: the source as a URL its getter takes, unchanged when it has a scheme already. */
async function detect(source: string, pwd: string): Promise<string> {
	const [getForce, forcedRest] = splitForcedGetter(source);
	const [getSrc, subDir] = sourceDirSubdir(forcedRest);
	let parsed: GoURL | undefined;
	try {
		parsed = urlhelperParse(getSrc);
	} catch (error) {
		if (!(error instanceof GoUrlError)) throw error;
		parsed = undefined;
	}
	if (parsed !== undefined && parsed.scheme !== '') return source;
	for (const detector of defaultDetectors) {
		const found = await detector(getSrc, pwd);
		if (found === undefined) continue;
		const [detectForce, detectedRest] = splitForcedGetter(found);
		const [detected, detectSubdir] = sourceDirSubdir(detectedRest);
		let result = detected;
		const subdir = detectSubdir === '' ? subDir : slashJoin(detectSubdir, subDir);
		if (subdir !== '') {
			const url = urlhelperParse(result);
			url.path += `//${subdir}`;
			result = goUrlString(url);
		}
		const force = getForce === '' ? detectForce : getForce;
		return force === '' ? result : `${force}::${result}`;
	}
	return source;
}

/** Terragrunt's normalizeSourceURL: the source without its http scheme when a git host's detector then takes it. */
async function normalizeSourceURL(source: string, pwd: string): Promise<string> {
	const stripped = source.replace(/^https?:\/\//i, '');
	for (const detector of hostDetectors) {
		if (await detector(stripped, pwd) !== undefined) return stripped;
	}
	return source;
}

/** A forced getter, as Terragrunt's forcedRegexp reads one; Go's `.` is any character but a newline. */
const forcedGetter = /^([A-Za-z0-9]+)::([^\n]+)$/;

/** Terragrunt's parseSourceURL: a source as a URL, each forced getter kept as part of its scheme. */
function parseSourceURL(source: string): GoURL {
	const forced: string[] = [];
	let raw = source;
	for (let match = forcedGetter.exec(raw); match; match = forcedGetter.exec(raw)) {
		forced.unshift(match[1]);
		raw = match[2];
	}
	const url = urlhelperParse(raw);
	for (const getter of forced) url.scheme = `${getter}::${url.scheme}`;
	return url;
}

/** Terragrunt's SplitSourceURL: the repository's URL and the module's path within it, after `//`. */
async function splitSourceURL(url: GoURL, warn: SourceWarning): Promise<[GoURL, string]> {
	if (url.opaque !== '') {
		const at = url.opaque.indexOf('//');
		if (at < 0) return [url, ''];
		return [{ ...url, opaque: url.opaque.slice(0, at) }, url.opaque.slice(at + 2)];
	}
	const at = url.path.indexOf('//');
	if (at >= 0) {
		const root = parseSourceURL(goUrlString(url));
		root.path = url.path.slice(0, at);
		return [root, url.path.slice(at + 2)];
	}
	if (url.scheme !== '') return [url, ''];
	try {
		await fs.stat(fromByteString(url.path));
	} catch {
		warn(`No double-slash (//) found in source URL ${fromByteString(url.path)}. Relative paths in downloaded OpenTofu/Terraform code may not work.`);
	}
	return [url, ''];
}

/**
 * The directory Terragrunt runs OpenTofu in for a source, as tf.NewSource gives it: under the download directory, a
 * folder named by the working directory's digest, one named by the digest of the repository's URL without its query,
 * and the module's path within the repository.
 *
 * @param source the source, as GetTerraformSourceURL chooses it.
 * @param downloadDir the download directory.
 * @param workingDir the directory of the configuration the source is the unit's for.
 * @param warn told what Terragrunt warns about.
 * @returns the directory.
 * @throws Error worded as Terragrunt's, for a source that cannot be read as a URL.
 */
export async function terraformSourceWorkingDir(source: string, downloadDir: string, workingDir: string, warn: SourceWarning): Promise<string> {
	const canonicalWorkingDir = filepathClean(toByteString(workingDir));
	const bytes = toByteString(source);
	const detected = await detect(await normalizeSourceURL(bytes, canonicalWorkingDir), canonicalWorkingDir);
	const [root, modulePath] = await splitSourceURL(parseSourceURL(detected), warn);
	// A local folder is named by its clean path, however it was written.
	if (root.scheme === 'file') root.path = toSlash(filepathClean(root.path));
	const withoutQuery = parseSourceURL(goUrlString(root));
	withoutQuery.rawQuery = '';
	const downloadFolder = filepathJoin(toByteString(downloadDir), encodeBase64Sha1(canonicalWorkingDir), encodeBase64Sha1(goUrlString(withoutQuery)));
	return fromByteString(filepathJoin(downloadFolder, modulePath));
}

/**
 * Terragrunt's RewriteLegacyGCSPublicSource: a plain `https://www.googleapis.com/storage/...` source given the `gcs::`
 * prefix, with a warning, unless the `legacy-gcs-public-prefix` strict control is enabled.
 *
 * @param source the source.
 * @param controlEnabled whether the strict control is enabled.
 * @param warn told the deprecation warning when the source is rewritten.
 */
export function rewriteLegacyGcsPublicSource(source: string, controlEnabled: boolean, warn: SourceWarning): string {
	if (!/^https?:\/\/www\.googleapis\.com\/storage\//i.test(source) || controlEnabled) return source;
	warn('Plain `https://www.googleapis.com/storage/...` source URLs are downloaded using GCS credentials for backward compatibility. Add the `gcs::` prefix explicitly to keep using GCS credentials and silence this warning, or enable the `legacy-gcs-public-prefix` strict control to download anonymously instead. This will be the default behavior of Terragrunt in the future.');
	return `gcs::${source}`;
}

/** Terragrunt's JoinTerraformModulePath: a module's path after a folder, with `//` between. */
function joinTerraformModulePath(modulesFolder: string, modulePath: string): string {
	const folder = modulesFolder.replace(/[/\\]+$/, '');
	const cleanModulePath = modulePath.replace(/^[/\\]+/, '');
	if (folder.includes('?ref=') && cleanModulePath !== '') {
		let url: GoURL | undefined;
		try {
			url = urlhelperParse(folder);
		} catch (error) {
			if (!(error instanceof GoUrlError)) throw error;
			url = undefined;
		}
		if (url !== undefined) {
			if (url.opaque !== '') url.opaque = `${url.opaque.replace(/[/\\]+$/, '')}//${cleanModulePath}`;
			else url.path = `${url.path.replace(/[/\\]+$/, '')}//${cleanModulePath}`;
			return goUrlString(url);
		}
	}
	return `${folder}//${cleanModulePath}`;
}

/**
 * The source Terragrunt downloads for a unit, as GetTerraformSourceURL chooses it: `--source` when given, else the
 * configuration's `terraform` source with `--source-map` applied, else `.`.
 *
 * @param flagSource what `--source` gives, empty for none.
 * @param sourceMap `--source-map`'s replacements, by the source URL each replaces.
 * @param configPath the configuration of the unit, as messages name it.
 * @param configured the configuration's `terraform` source; undefined when it has none.
 * @throws Error worded as Terragrunt's, for a source the source map cannot be applied to.
 */
export function terraformSourceURL(flagSource: string, sourceMap: Map<string, string>, configPath: string, configured: string | undefined): string {
	if (flagSource !== '') return flagSource;
	if (configured === undefined) return '.';
	if (sourceMap.size === 0) return configured;
	const bytes = toByteString(configured);
	const [moduleURL, moduleSubdir] = sourceDirSubdir(bytes);
	if (moduleURL === '' && moduleSubdir === '') {
		throw new Error(`The --source-map parameter was passed in, but the source URL in the module at '${configPath}' is invalid: '${configured}'. Note that the module URL must have a double-slash to separate the repo URL from the path within the repo!`);
	}
	if (moduleURL === '') return configured;
	const url = goUrlParse(moduleURL);
	url.rawQuery = '';
	const replacement = sourceMap.get(fromByteString(goUrlString(url)));
	if (replacement === undefined) return configured;
	let subdir = moduleSubdir;
	if (subdir === '') {
		const withoutQuery = moduleURL.split('?')[0];
		const match = /(?:[^\n]+\/)([^\n]+?)(?:\.|$)/.exec(withoutQuery);
		if (!match) throw new Error(`Unable to obtain the module path from the source URL '${fromByteString(withoutQuery)}'. Ensure that the URL is in a supported format.`);
		subdir = match[1];
	}
	return fromByteString(joinTerraformModulePath(toByteString(replacement), subdir));
}
