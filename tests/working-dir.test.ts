import { expect } from 'chai';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ConfigEvaluator, type RunSettings } from '../src/Evaluator';
import { rewriteLegacyGcsPublicSource, terraformSourceURL, terraformSourceWorkingDir } from '../src/tf-source';

// What Terragrunt v1.2.2's get_working_dir() answered, recorded with render --format json from the release binary. A
// recorded path is written with <root> for the tree it ran in, and <sha1:X> for the digest Terragrunt names a folder
// by, the unpadded URL-safe base 64 of the SHA-1 of X, where X is a path in that tree or a URL naming one; each was
// recorded in two trees at different roots and came out the same.

/** A recorded path, with the tree's root and the digests of what it names put in. */
function expand(template: string, root: string): string {
	return template.split('<root>').join(root).replace(/<sha1:([^>]*)>/g, (_, named: string) => createHash('sha1').update(named).digest('base64url'));
}

async function tree(): Promise<string> {
	return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tghclp-working-dir-')));
}

describe('the directory Terragrunt runs OpenTofu in for a source', () => {
	// Each source is a unit's terraform source, or none, in <root>/cases/c<n>, n counting from 1; <root> holds
	// modules/vpc/sub and abs.
	const cases: Array<{ source: string | undefined; workingDir?: string; error?: string }> = [
		{ source: undefined, workingDir: '<root>/cases/c1/.terragrunt-cache/<sha1:<root>/cases/c1>/<sha1:file://<root>/cases/c1>' },
		{ source: '', workingDir: '<root>/cases/c2/.terragrunt-cache/<sha1:<root>/cases/c2>/2jmj7l5rSw0yVb_vlWAYkK_YBwk' },
		{ source: '.', workingDir: '<root>/cases/c3/.terragrunt-cache/<sha1:<root>/cases/c3>/<sha1:file://<root>/cases/c3>' },
		{ source: './', workingDir: '<root>/cases/c4/.terragrunt-cache/<sha1:<root>/cases/c4>/<sha1:file://<root>/cases/c4>' },
		{ source: '../../modules/vpc', workingDir: '<root>/cases/c5/.terragrunt-cache/<sha1:<root>/cases/c5>/<sha1:file://<root>/modules/vpc>' },
		{ source: '../../modules//vpc', workingDir: '<root>/cases/c6/.terragrunt-cache/<sha1:<root>/cases/c6>/<sha1:file://<root>/modules>/vpc' },
		{ source: '../../modules//vpc/', workingDir: '<root>/cases/c7/.terragrunt-cache/<sha1:<root>/cases/c7>/<sha1:file://<root>/modules>/vpc' },
		{ source: '../../modules/vpc/', workingDir: '<root>/cases/c8/.terragrunt-cache/<sha1:<root>/cases/c8>/<sha1:file://<root>/modules/vpc>' },
		{ source: '../../missing//x', workingDir: '<root>/cases/c9/.terragrunt-cache/<sha1:<root>/cases/c9>/<sha1:file://<root>/missing>/x' },
		{ source: 'modules', workingDir: '<root>/cases/c10/.terragrunt-cache/<sha1:<root>/cases/c10>/<sha1:file://<root>/cases/c10/modules>' },
		{ source: '..//x', workingDir: '<root>/cases/c11/.terragrunt-cache/<sha1:<root>/cases/c11>/<sha1:file://<root>/cases>/x' },
		{ source: '../../modules//vpc?ref=1', workingDir: '<root>/cases/c12/.terragrunt-cache/<sha1:<root>/cases/c12>/<sha1:file://<root>/modules>/vpc' },
		{ source: '../../módulos//x', workingDir: '<root>/cases/c13/.terragrunt-cache/<sha1:<root>/cases/c13>/<sha1:file://<root>/m%C3%B3dulos>/x' },
		{ source: '../../a%20b//c', workingDir: '<root>/cases/c14/.terragrunt-cache/<sha1:<root>/cases/c14>/<sha1:file://<root>/a%20b>/c' },
		{ source: '/abs/path//sub', workingDir: '<root>/cases/c15/.terragrunt-cache/<sha1:<root>/cases/c15>/ZMfl2SGuAP5bmD1CRGJ_qnMjMK0/sub' },
		{ source: 'file:///abs/x//y', workingDir: '<root>/cases/c16/.terragrunt-cache/<sha1:<root>/cases/c16>/qbKHWLfeY77o5h95CJ_NyO-FqWA/y' },
		{ source: 'github.com/acme/mods//vpc?ref=v1.0', workingDir: '<root>/cases/c17/.terragrunt-cache/<sha1:<root>/cases/c17>/KOy628ep7AwDWpT1YnLuuy6oXG8/vpc' },
		{ source: 'github.com/acme/mods.git//vpc?ref=v1.0', workingDir: '<root>/cases/c18/.terragrunt-cache/<sha1:<root>/cases/c18>/KOy628ep7AwDWpT1YnLuuy6oXG8/vpc' },
		{ source: 'github.com/acme/mods/sub/dir', workingDir: '<root>/cases/c19/.terragrunt-cache/<sha1:<root>/cases/c19>/KOy628ep7AwDWpT1YnLuuy6oXG8/sub/dir' },
		{ source: 'github.com/acme', error: 'GitHub URLs should be github.com/username/repo' },
		{ source: 'git::https://github.com/acme/mods.git//vpc?ref=v1', workingDir: '<root>/cases/c21/.terragrunt-cache/<sha1:<root>/cases/c21>/KOy628ep7AwDWpT1YnLuuy6oXG8/vpc' },
		{ source: 'git::git@github.com:acme/mods.git//vpc?ref=v1', workingDir: '<root>/cases/c22/.terragrunt-cache/<sha1:<root>/cases/c22>/K3b6wWFS_qK8uxAs2Gyky6X5aDs/vpc' },
		{ source: 'git@github.com:acme/mods.git//vpc', workingDir: '<root>/cases/c23/.terragrunt-cache/<sha1:<root>/cases/c23>/K3b6wWFS_qK8uxAs2Gyky6X5aDs/vpc' },
		{ source: 'git@github.com:acme/mods.git?ref=v1;x', error: 'error parsing GitHub SSH URL: invalid semicolon separator in query' },
		{ source: 'https://github.com/acme/mods//vpc', workingDir: '<root>/cases/c25/.terragrunt-cache/<sha1:<root>/cases/c25>/KOy628ep7AwDWpT1YnLuuy6oXG8/vpc' },
		{ source: 'HTTPS://GitHub.com/acme/mods//x', workingDir: '<root>/cases/c26/.terragrunt-cache/<sha1:<root>/cases/c26>/ovHBRE4GSODD99v23rr-TMrqWug/x' },
		{ source: 'gitlab.com/a/b//c', workingDir: '<root>/cases/c27/.terragrunt-cache/<sha1:<root>/cases/c27>/dIAJg-fpiBVZRR-vBm6is2L7M5Q/c' },
		{ source: 'gitlab.com/a', error: 'GitLab URLs should be gitlab.com/username/repo' },
		{ source: 'bitbucket.org/a/b//c', workingDir: '<root>/cases/c29/.terragrunt-cache/<sha1:<root>/cases/c29>/XGgmcTgCMeVkPwVW_2MRSSU8ZPE/c' },
		{ source: 'tfr:///terraform-aws-modules/vpc/aws?version=5.0.0', workingDir: '<root>/cases/c30/.terragrunt-cache/<sha1:<root>/cases/c30>/ThyYwttwki6d6AS3aD5OwoyqIWA' },
		{ source: 'tfr://registry.terraform.io/terraform-aws-modules/vpc/aws//modules/x?version=5.0.0', workingDir: '<root>/cases/c31/.terragrunt-cache/<sha1:<root>/cases/c31>/tSdQbBnG8g2vTj5QEVdBi3N12JU/modules/x' },
		{ source: 's3::https://s3.amazonaws.com/bucket/mod.zip', workingDir: '<root>/cases/c32/.terragrunt-cache/<sha1:<root>/cases/c32>/HCQ1zTS8qDU6D3kwXOhdjpb63LA' },
		{ source: 'bucket.s3-eu-west-1.amazonaws.com/mod.zip', workingDir: '<root>/cases/c33/.terragrunt-cache/<sha1:<root>/cases/c33>/G4MurvPMGTEgamay7B27KbVa6bc' },
		{ source: 's3.amazonaws.com/bucket/mod.zip', workingDir: '<root>/cases/c34/.terragrunt-cache/<sha1:<root>/cases/c34>/HCQ1zTS8qDU6D3kwXOhdjpb63LA' },
		{ source: 'x.amazonaws.com/mod.zip', workingDir: '<root>/cases/c35/.terragrunt-cache/<sha1:<root>/cases/c35>/xV1Sz0W22-VfW36rvFYq9BoEu0I' },
		{ source: 'https://www.googleapis.com/storage/v1/bucket/mod.zip', workingDir: '<root>/cases/c36/.terragrunt-cache/<sha1:<root>/cases/c36>/bUz1RKG3TVn7U2Rgfh4BHEmcFaw' },
		{ source: 'www.googleapis.com/storage/v1/bucket/mod.zip', workingDir: '<root>/cases/c37/.terragrunt-cache/<sha1:<root>/cases/c37>/bUz1RKG3TVn7U2Rgfh4BHEmcFaw' },
		{ source: 'storage.googleapis.com/bucket', error: 'URL is not a valid GCS URL' },
		{ source: 'https://example.com/mod.zip?archive=zip', workingDir: '<root>/cases/c39/.terragrunt-cache/<sha1:<root>/cases/c39>/vJ8Y7bWepKT-NVLLRjkZg818YZc' },
		{ source: 'hg::http://example.com/repo', workingDir: '<root>/cases/c40/.terragrunt-cache/<sha1:<root>/cases/c40>/4QJBqcvqCXpa0_81sNvHYcPCTic' },
		{ source: 'git::https://example.com/a b//c', workingDir: '<root>/cases/c41/.terragrunt-cache/<sha1:<root>/cases/c41>/GJ7fHgWfeQjXRC-H_EBtBXyXQfg/c' },
		{ source: 'git::ssh://git@github.com/acme/mods.git?ref=v1&depth=1', workingDir: '<root>/cases/c42/.terragrunt-cache/<sha1:<root>/cases/c42>/K3b6wWFS_qK8uxAs2Gyky6X5aDs' },
		{ source: 'git::github.com/acme/mods//x', workingDir: '<root>/cases/c43/.terragrunt-cache/<sha1:<root>/cases/c43>/KOy628ep7AwDWpT1YnLuuy6oXG8/x' },
		{ source: 'example.com:8080/x', workingDir: '<root>/cases/c44/.terragrunt-cache/<sha1:<root>/cases/c44>/qrcp4OwKYdsgiQZrJpI148aH86Q' },
		{ source: 'cas::sha1:abc//modules/foo', workingDir: '<root>/cases/c45/.terragrunt-cache/<sha1:<root>/cases/c45>/YprZ1HKhy_OiPn03jEp9yQiuaV8/modules/foo' },
		{ source: 'git::https://user:pass@example.com/r.git//x', workingDir: '<root>/cases/c46/.terragrunt-cache/<sha1:<root>/cases/c46>/C53k4kTbJ-t231uwjIpzUIoqh30/x' },
		{ source: 'git::https://example.com/r.git//a/../b', workingDir: '<root>/cases/c47/.terragrunt-cache/<sha1:<root>/cases/c47>/9ba44zNhY_mweQKDIJrcSw-UkBA/b' },
		{ source: 'git::https://example.com/r.git//a//b', workingDir: '<root>/cases/c48/.terragrunt-cache/<sha1:<root>/cases/c48>/9ba44zNhY_mweQKDIJrcSw-UkBA/a/b' },
		{ source: 'https://example.com/a%2Fb//c', workingDir: '<root>/cases/c49/.terragrunt-cache/<sha1:<root>/cases/c49>/a8YxE8jepdclSayZUr_aYMlVstM/c' },
		{ source: 'git::https://example.com/r.git?ref=v1//x', workingDir: '<root>/cases/c50/.terragrunt-cache/<sha1:<root>/cases/c50>/9ba44zNhY_mweQKDIJrcSw-UkBA' },
		{ source: 'git::https://example.com/%zz//x', error: 'parse "file://<root>/cases/c51/https:/example.com/%zz": invalid URL escape "%zz"' },
		{ source: 'http://[::1]:8080/m//x', workingDir: '<root>/cases/c52/.terragrunt-cache/<sha1:<root>/cases/c52>/V7l51sXvgjl1HEN1L0ApCGxpUTk/x' },
		{ source: 'http://[1.2.3.4]/m//x', workingDir: '<root>/cases/c53/.terragrunt-cache/<sha1:<root>/cases/c53>/<sha1:file://<root>/cases/c53/http:/%5B1.2.3.4%5D/m>/x' },
		{ source: 'git::https://exa mple.com/r//x', workingDir: '<root>/cases/c54/.terragrunt-cache/<sha1:<root>/cases/c54>/<sha1:git::file://<root>/cases/c54/https:/exa%20mple.com/r>/x' },
		{ source: 's3::git::https://example.com/r//x', workingDir: '<root>/cases/c55/.terragrunt-cache/<sha1:<root>/cases/c55>/Yt_IM8WwQYqv-u4sznhh5iX1l6Q/x' },
		{ source: 'git::https://example.com/r.git#frag//x', workingDir: '<root>/cases/c56/.terragrunt-cache/<sha1:<root>/cases/c56>/bZnKibMGLqlSzQvcuHHU7Fh_R9Q' },
		{ source: '../../modules//vpc#frag', workingDir: '<root>/cases/c57/.terragrunt-cache/<sha1:<root>/cases/c57>/<sha1:file://<root>/modules>/vpc#frag' }
	];

	it('names the folders by the working directory and the repository, as tf.NewSource does', async () => {
		const root = await tree();
		try {
			await fs.mkdir(path.join(root, 'modules/vpc/sub'), { recursive: true });
			await fs.mkdir(path.join(root, 'abs'));
			const failures: string[] = [];
			for (const [index, { source, workingDir, error }] of cases.entries()) {
				const unit = path.join(root, 'cases', `c${index + 1}`);
				await fs.mkdir(unit, { recursive: true });
				const chosen = rewriteLegacyGcsPublicSource(terraformSourceURL('', new Map(), path.join(unit, 'terragrunt.hcl'), source), false, () => undefined);
				let got: string;
				try {
					got = await terraformSourceWorkingDir(chosen, path.join(unit, '.terragrunt-cache'), unit, () => undefined);
				} catch (thrown) {
					got = `error: ${(thrown as Error).message}`;
				}
				const want = workingDir === undefined ? `error: ${expand(error!, root)}` : expand(workingDir, root);
				if (got !== want) failures.push(`${JSON.stringify(source)}: got ${got}, Terragrunt gave ${want}`);
			}
			expect(failures).to.deep.equal([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe('get_working_dir()', () => {
	let root: string;

	before(async () => {
		root = await tree();
		const write = async (file: string, text: string): Promise<void> => {
			await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
			await fs.writeFile(path.join(root, file), text);
		};
		await fs.mkdir(path.join(root, '.git'));
		await write('live/app/terragrunt.hcl', 'terraform {\n  source = "git::https://example.com/org/mods.git//vpc?ref=v1"\n}\nlocals {\n  wd = get_working_dir()\n}\n');
		await write('live/other/terragrunt.hcl', 'terraform {\n  source = "git::https://example.com/org/other.git//net"\n}\nlocals {\n  wd = get_working_dir()\n}\n');
		await write('live/inc/common.hcl', 'terraform {\n  source = "git::https://example.com/org/root.git//base"\n}\nlocals {\n  root_wd = get_working_dir()\n}\ninputs = {\n  from_root = local.root_wd\n}\n');
		await write('live/inc/terragrunt.hcl', 'include "root" {\n  path = "common.hcl"\n}\nlocals {\n  wd = get_working_dir()\n  other = read_terragrunt_config("../other/terragrunt.hcl").locals.wd\n}\n');
		await write('live/attr/terragrunt.hcl', 'download_dir = "/attr/cache"\nterraform {\n  source = "git::https://example.com/org/mods.git//vpc"\n}\nlocals {\n  wd = get_working_dir()\n}\n');
		await write('live/stub/terragrunt.hcl', 'terraform {\n  source = "git::https://example.com/org/${get_working_dir()}x.git//vpc"\n}\nlocals {\n  wd = get_working_dir()\n}\n');
		await write('live/gcs/terragrunt.hcl', 'terraform {\n  source = "https://www.googleapis.com/storage/v1/bucket/mod.zip"\n}\nlocals {\n  wd = get_working_dir()\n}\n');
	});

	after(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	/** The unit's configuration as render gives it, under the flags of `run` that settings stand for. */
	async function render(unit: string, settings: Partial<RunSettings> = {}, warnings: string[] = []) {
		const unitDir = path.join(root, unit);
		const unitPath = path.join(unitDir, 'terragrunt.hcl');
		const evaluator = new ConfigEvaluator({
			environmentVariables: {},
			terraformCommand: 'render',
			terraformCliArgs: ['render'],
			workspaceTrusted: true,
			partialRender: true,
			runSettings: {
				source: '', sourceMap: new Map(), downloadDir: path.join(unitDir, '.terragrunt-cache'), legacyGcsPublicPrefix: false,
				featureFlags: new Map(), ...settings
			},
			warn: message => warnings.push(message)
		});
		const config = await evaluator.evaluateRenderedConfig(unitPath, await fs.readFile(unitPath, 'utf8'), unitDir);
		expect(evaluator.unresolvedRenderFields()).to.deep.equal([]);
		return config;
	}

	it('answers the unit\'s source under its download directory', async () => {
		expect((await render('live/app')).locals).to.deep.equal({
			wd: expand('<root>/live/app/.terragrunt-cache/<sha1:<root>/live/app>/GLrcpLG0-olq0qHyiQhZ9iPgnSo/vpc', root)
		});
		expect((await render('live/app', { downloadDir: '/dl/cache' })).locals).to.deep.equal({
			wd: expand('/dl/cache/<sha1:<root>/live/app>/GLrcpLG0-olq0qHyiQhZ9iPgnSo/vpc', root)
		});
	});

	it('answers the source --source gives in place of the unit\'s', async () => {
		for (const [source, folder] of [
			['/src/mods//sub', 'NRlDCYyELamQ29oLFXaDMueBqNk/sub'],
			['/src/mods', 'NRlDCYyELamQ29oLFXaDMueBqNk'],
			['git::https://example.com/x.git//y?ref=2', 'jUEgEPxgi4Y2mWvgTwR5mcCEvtU/y']
		]) {
			expect((await render('live/app', { source })).locals, source).to.deep.equal({
				wd: expand(`<root>/live/app/.terragrunt-cache/<sha1:<root>/live/app>/${folder}`, root)
			});
		}
	});

	it('answers the source --source-map puts in place of the unit\'s', async () => {
		expect((await render('live/app', { sourceMap: new Map([['git::https://example.com/org/mods.git', '/local/mods']]) })).locals).to.deep.equal({
			wd: expand('<root>/live/app/.terragrunt-cache/<sha1:<root>/live/app>/g8CDibQ-8OdVCgwEtIvt4icyTFs/vpc', root)
		});
		expect((await render('live/other', { sourceMap: new Map([['git::https://example.com/org/other.git', '/local/other']]) })).locals).to.deep.equal({
			wd: expand('<root>/live/other/.terragrunt-cache/<sha1:<root>/live/other>/U1eHKR-OvcJaqpao1HdOGIWRIyk/net', root)
		});
		expect((await render('live/app', { sourceMap: new Map([['git::https://example.com/org/zzz.git', '/local/zzz']]) })).locals).to.deep.equal({
			wd: expand('<root>/live/app/.terragrunt-cache/<sha1:<root>/live/app>/GLrcpLG0-olq0qHyiQhZ9iPgnSo/vpc', root)
		});
	});

	it('answers for the unit in a file it includes, and for the configuration read_terragrunt_config() reads', async () => {
		const unit = '<sha1:<root>/live/inc>/DWYof_npDq5eM868nOY8SQtmbLY/base';
		const other = '<sha1:<root>/live/other>/_qWhELJKLLcdmxi-QBXk5yC2h3k/net';
		const plain = await render('live/inc');
		expect(plain.locals).to.deep.equal({
			wd: expand(`<root>/live/inc/.terragrunt-cache/${unit}`, root),
			other: expand(`<root>/live/other/.terragrunt-cache/${other}`, root)
		});
		expect(plain.inputs).to.deep.equal({ from_root: expand(`<root>/live/inc/.terragrunt-cache/${unit}`, root) });
		// A download directory given is kept for the configuration read; the unit's own default is the read one's.
		const given = await render('live/inc', { downloadDir: '/dl/cache' });
		expect(given.locals).to.deep.equal({ wd: expand(`/dl/cache/${unit}`, root), other: expand(`/dl/cache/${other}`, root) });
		const defaulted = await render('live/inc', { downloadDir: path.join(root, 'live/inc/.terragrunt-cache') });
		expect(defaulted.locals).to.deep.equal(plain.locals);
	});

	it('takes no part of the download_dir attribute', async () => {
		expect((await render('live/attr')).locals).to.deep.equal({
			wd: expand('<root>/live/attr/.terragrunt-cache/<sha1:<root>/live/attr>/GLrcpLG0-olq0qHyiQhZ9iPgnSo/vpc', root)
		});
	});

	it('answers "" in the source it reads', async () => {
		const config = await render('live/stub');
		const wd = expand('<root>/live/stub/.terragrunt-cache/<sha1:<root>/live/stub>/SmOTnLLi7nBLVP3fRvzip6y6xso/vpc', root);
		expect(config.locals).to.deep.equal({ wd });
		expect(config.terraform?.source).to.equal(`git::https://example.com/org/${wd}x.git//vpc`);
	});

	it('takes a plain GCS URL for a gcs:: one, with a warning, unless the legacy-gcs-public-prefix control is enabled', async () => {
		const warnings: string[] = [];
		expect((await render('live/gcs', {}, warnings)).locals).to.deep.equal({
			wd: expand('<root>/live/gcs/.terragrunt-cache/<sha1:<root>/live/gcs>/bUz1RKG3TVn7U2Rgfh4BHEmcFaw', root)
		});
		expect(warnings).to.deep.equal([
			'Plain `https://www.googleapis.com/storage/...` source URLs are downloaded using GCS credentials for backward compatibility. Add the `gcs::` prefix explicitly to keep using GCS credentials and silence this warning, or enable the `legacy-gcs-public-prefix` strict control to download anonymously instead. This will be the default behavior of Terragrunt in the future.'
		]);
		expect((await render('live/gcs', { legacyGcsPublicPrefix: true })).locals).to.deep.equal({
			wd: expand('<root>/live/gcs/.terragrunt-cache/<sha1:<root>/live/gcs>/wcyYD143EpiLm-PjbdXdu5mNWYc', root)
		});
	});
});
