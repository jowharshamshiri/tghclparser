import { expect } from 'chai';

import { fromByteString, goEncodeQuery, goParseQuery, goUrlParse, goUrlString, GoUrlError, toByteString } from '../src/go-url';

// What Go 1.27's net/url gives for each text, recorded from url.Parse and URL.String, and from url.ParseQuery and
// Values.Encode: the URL's fields and String(), or Parse's error; and the query encoded, with ParseQuery's error.

interface GoReading {
	in: string;
	error?: string;
	scheme: string;
	opaque: string;
	username?: string;
	password?: string;
	host: string;
	path: string;
	rawPath: string;
	rawQuery: string;
	forceQuery: boolean;
	omitHost: boolean;
	fragment: string;
	rawFragment: string;
	string: string;
	query: string;
	queryError?: string;
}

const readings: GoReading[] = [
	{"in":"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":""},
	{"in":"*","scheme":"","opaque":"","host":"","path":"*","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"*","query":"%2A="},
	{"in":"https://example.com/a/b?x=1#frag","scheme":"https","opaque":"","host":"example.com","path":"/a/b","rawPath":"","rawQuery":"x=1","forceQuery":false,"omitHost":false,"fragment":"frag","rawFragment":"","string":"https://example.com/a/b?x=1#frag","query":"https%3A%2F%2Fexample.com%2Fa%2Fb%3Fx=1%23frag"},
	{"in":"HTTPS://Example.com:8443/a%2Fb/c?","scheme":"https","opaque":"","host":"Example.com:8443","path":"/a/b/c","rawPath":"/a%2Fb/c","rawQuery":"","forceQuery":true,"omitHost":false,"fragment":"","rawFragment":"","string":"https://Example.com:8443/a%2Fb/c?","query":"HTTPS%3A%2F%2FExample.com%3A8443%2Fa%2Fb%2Fc%3F="},
	{"in":"http://user:p%40ss@host/p","scheme":"http","opaque":"","username":"user","password":"p@ss","host":"host","path":"/p","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://user:p%40ss@host/p","query":"http%3A%2F%2Fuser%3Ap%40ss%40host%2Fp="},
	{"in":"http://us er@host/p","error":"parse \"http://us er@host/p\": net/url: invalid userinfo","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fus+er%40host%2Fp="},
	{"in":"ssh://git@github.com/acme/mods.git","scheme":"ssh","opaque":"","username":"git","host":"github.com","path":"/acme/mods.git","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"ssh://git@github.com/acme/mods.git","query":"ssh%3A%2F%2Fgit%40github.com%2Facme%2Fmods.git="},
	{"in":"git::https://example.com/r.git","scheme":"git","opaque":":https://example.com/r.git","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"git::https://example.com/r.git","query":"git%3A%3Ahttps%3A%2F%2Fexample.com%2Fr.git="},
	{"in":"git::git@github.com:acme/mods.git","scheme":"git","opaque":":git@github.com:acme/mods.git","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"git::git@github.com:acme/mods.git","query":"git%3A%3Agit%40github.com%3Aacme%2Fmods.git="},
	{"in":"file:///abs/módulos//x","scheme":"file","opaque":"","host":"","path":"/abs/módulos//x","rawPath":"/abs/módulos//x","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"file:///abs/m%C3%B3dulos//x","query":"file%3A%2F%2F%2Fabs%2Fm%C3%B3dulos%2F%2Fx="},
	{"in":"file:///a b/c","scheme":"file","opaque":"","host":"","path":"/a b/c","rawPath":"/a b/c","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"file:///a%20b/c","query":"file%3A%2F%2F%2Fa+b%2Fc="},
	{"in":"file://host/x","scheme":"file","opaque":"","host":"host","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"file://host/x","query":"file%3A%2F%2Fhost%2Fx="},
	{"in":"file:/x","scheme":"file","opaque":"","host":"","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":true,"fragment":"","rawFragment":"","string":"file:/x","query":"file%3A%2Fx="},
	{"in":"mailto:a@b.c","scheme":"mailto","opaque":"a@b.c","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"mailto:a@b.c","query":"mailto%3Aa%40b.c="},
	{"in":"cas::sha1:abc//modules/foo","scheme":"cas","opaque":":sha1:abc//modules/foo","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"cas::sha1:abc//modules/foo","query":"cas%3A%3Asha1%3Aabc%2F%2Fmodules%2Ffoo="},
	{"in":"/abs/path?q=1&q=2","scheme":"","opaque":"","host":"","path":"/abs/path","rawPath":"","rawQuery":"q=1&q=2","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"/abs/path?q=1&q=2","query":"%2Fabs%2Fpath%3Fq=1&q=2"},
	{"in":"rel/path","scheme":"","opaque":"","host":"","path":"rel/path","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"rel/path","query":"rel%2Fpath="},
	{"in":"./a:b","scheme":"","opaque":"","host":"","path":"./a:b","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"./a:b","query":".%2Fa%3Ab="},
	{"in":"a:b/c","scheme":"a","opaque":"b/c","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"a:b/c","query":"a%3Ab%2Fc="},
	{"in":":nope","error":"parse \":nope\": missing protocol scheme","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"%3Anope="},
	{"in":"1http://x","error":"parse \"1http://x\": first path segment in URL cannot contain colon","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"1http%3A%2F%2Fx="},
	{"in":"http://[::1]:8080/x","scheme":"http","opaque":"","host":"[::1]:8080","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://[::1]:8080/x","query":"http%3A%2F%2F%5B%3A%3A1%5D%3A8080%2Fx="},
	{"in":"http://[fe80::1%25en0]/x","scheme":"http","opaque":"","host":"[fe80::1%en0]","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://[fe80::1%25en0]/x","query":"http%3A%2F%2F%5Bfe80%3A%3A1%25en0%5D%2Fx="},
	{"in":"http://[fe80::1%25%65n0]/x","scheme":"http","opaque":"","host":"[fe80::1%en0]","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://[fe80::1%25en0]/x","query":"http%3A%2F%2F%5Bfe80%3A%3A1%25en0%5D%2Fx="},
	{"in":"http://[1.2.3.4]/x","error":"parse \"http://[1.2.3.4]/x\": invalid IP-literal","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2F%5B1.2.3.4%5D%2Fx="},
	{"in":"http://[::1/x","error":"parse \"http://[::1/x\": missing ']' in host","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2F%5B%3A%3A1%2Fx="},
	{"in":"http://a:b:c/x","error":"parse \"http://a:b:c/x\": invalid port \":b:c\" after host","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fa%3Ab%3Ac%2Fx="},
	{"in":"git://a:b:c/x","error":"parse \"git://a:b:c/x\": invalid port \":c\" after host","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"git%3A%2F%2Fa%3Ab%3Ac%2Fx="},
	{"in":"http://host:port/x","error":"parse \"http://host:port/x\": invalid port \":port\" after host","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fhost%3Aport%2Fx="},
	{"in":"http://host:/x","scheme":"http","opaque":"","host":"host:","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://host:/x","query":"http%3A%2F%2Fhost%3A%2Fx="},
	{"in":"http://ex%41mple.com/x","error":"parse \"http://ex%41mple.com/x\": invalid URL escape \"%41\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2FexAmple.com%2Fx="},
	{"in":"http://ex%2fmple.com/x","error":"parse \"http://ex%2fmple.com/x\": invalid URL escape \"%2f\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fex%2Fmple.com%2Fx="},
	{"in":"http://exa mple.com/x","error":"parse \"http://exa mple.com/x\": invalid character \" \" in host name","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fexa+mple.com%2Fx="},
	{"in":"http://host/%zz","error":"parse \"http://host/%zz\": invalid URL escape \"%zz\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"","queryError":"invalid URL escape \"%zz\""},
	{"in":"http://host/%","error":"parse \"http://host/%\": invalid URL escape \"%\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"","queryError":"invalid URL escape \"%\""},
	{"in":"http://host/p#%zz","error":"parse \"http://host/p#%zz\": invalid URL escape \"%zz\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"","queryError":"invalid URL escape \"%zz\""},
	{"in":"http://host/p#a%20b","scheme":"http","opaque":"","host":"host","path":"/p","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"a b","rawFragment":"","string":"http://host/p#a%20b","query":"http%3A%2F%2Fhost%2Fp%23a+b="},
	{"in":"http://host/p#a b","scheme":"http","opaque":"","host":"host","path":"/p","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"a b","rawFragment":"a b","string":"http://host/p#a%20b","query":"http%3A%2F%2Fhost%2Fp%23a+b="},
	{"in":"http://host/p#!()*'","scheme":"http","opaque":"","host":"host","path":"/p","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"!()*'","rawFragment":"!()*'","string":"http://host/p#!()*'","query":"http%3A%2F%2Fhost%2Fp%23%21%28%29%2A%27="},
	{"in":"//host/path","scheme":"","opaque":"","host":"host","path":"/path","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"//host/path","query":"%2F%2Fhost%2Fpath="},
	{"in":"///triple","scheme":"","opaque":"","host":"","path":"///triple","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"///triple","query":"%2F%2F%2Ftriple="},
	{"in":"http:///nohost/x","scheme":"http","opaque":"","host":"","path":"/nohost/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http:///nohost/x","query":"http%3A%2F%2F%2Fnohost%2Fx="},
	{"in":"http://host//double","scheme":"http","opaque":"","host":"host","path":"//double","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://host//double","query":"http%3A%2F%2Fhost%2F%2Fdouble="},
	{"in":"http:","scheme":"http","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http:","query":"http%3A="},
	{"in":"http:?","scheme":"http","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":true,"omitHost":false,"fragment":"","rawFragment":"","string":"http:?","query":"http%3A%3F="},
	{"in":"http://host/p??","scheme":"http","opaque":"","host":"host","path":"/p","rawPath":"","rawQuery":"?","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://host/p??","query":"http%3A%2F%2Fhost%2Fp%3F%3F="},
	{"in":"?a=1;b=2","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"a=1;b=2","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"?a=1;b=2","query":"","queryError":"invalid semicolon separator in query"},
	{"in":"a=1&b=%zz&c=3","error":"parse \"a=1&b=%zz&c=3\": invalid URL escape \"%zz\"","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"a=1&c=3","queryError":"invalid URL escape \"%zz\""},
	{"in":"a+b=c+d&a=x&%E2%9C%93=y","scheme":"","opaque":"","host":"","path":"a+b=c+d&a=x&✓=y","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"a+b=c+d&a=x&%E2%9C%93=y","query":"a=x&a+b=c+d&%E2%9C%93=y"},
	{"in":"http://host/é?é=è#é","scheme":"http","opaque":"","host":"host","path":"/é","rawPath":"/é","rawQuery":"é=è","forceQuery":false,"omitHost":false,"fragment":"é","rawFragment":"é","string":"http://host/%C3%A9?é=è#%C3%A9","query":"http%3A%2F%2Fhost%2F%C3%A9%3F%C3%A9=%C3%A8%23%C3%A9"},
	{"in":"http://user@host@other/x","scheme":"http","opaque":"","username":"user@host","host":"other","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://user%40host@other/x","query":"http%3A%2F%2Fuser%40host%40other%2Fx="},
	{"in":"http://us%3Aer:pa:ss@host/x","scheme":"http","opaque":"","username":"us:er","password":"pa:ss","host":"host","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://us%3Aer:pa%3Ass@host/x","query":"http%3A%2F%2Fus%3Aer%3Apa%3Ass%40host%2Fx="},
	{"in":"http://host/a;b,c$d&e=f+g:h@i","scheme":"http","opaque":"","host":"host","path":"/a;b,c$d&e=f+g:h@i","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://host/a;b,c$d&e=f+g:h@i","query":"e=f+g%3Ah%40i","queryError":"invalid semicolon separator in query"},
	{"in":"http://host/a[b]","scheme":"http","opaque":"","host":"host","path":"/a[b]","rawPath":"/a[b]","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://host/a[b]","query":"http%3A%2F%2Fhost%2Fa%5Bb%5D="},
	{"in":"http://hóst/x","scheme":"http","opaque":"","host":"hóst","path":"/x","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"http://h%C3%B3st/x","query":"http%3A%2F%2Fh%C3%B3st%2Fx="},
	{"in":"http://host/x\u0001y","error":"parse \"http://host/x\\x01y\": net/url: invalid control character in URL","scheme":"","opaque":"","host":"","path":"","rawPath":"","rawQuery":"","forceQuery":false,"omitHost":false,"fragment":"","rawFragment":"","string":"","query":"http%3A%2F%2Fhost%2Fx%01y="}
];

describe('Go\'s net/url', () => {
	it('parses and writes a URL as url.Parse and URL.String do', () => {
		const failures: string[] = [];
		for (const want of readings) {
			let got: Partial<GoReading>;
			try {
				const url = goUrlParse(toByteString(want.in));
				got = {
					scheme: fromByteString(url.scheme), opaque: fromByteString(url.opaque),
					...(url.user === undefined ? {} : { username: fromByteString(url.user.username) }),
					...(url.user?.password === undefined ? {} : { password: fromByteString(url.user.password) }),
					host: fromByteString(url.host), path: fromByteString(url.path), rawPath: fromByteString(url.rawPath),
					rawQuery: fromByteString(url.rawQuery), forceQuery: url.forceQuery, omitHost: url.omitHost,
					fragment: fromByteString(url.fragment), rawFragment: fromByteString(url.rawFragment), string: fromByteString(goUrlString(url))
				};
			} catch (error) {
				if (!(error instanceof GoUrlError)) throw error;
				got = { error: error.message };
			}
			const { in: text, query: _query, queryError: _queryError, ...fields } = want;
			const expected = want.error === undefined ? fields : { error: want.error };
			const sorted = (reading: object): string => JSON.stringify(Object.entries(reading).sort(([a], [b]) => a.localeCompare(b)));
			if (sorted(got) !== sorted(expected)) failures.push(`${JSON.stringify(text)}: got ${JSON.stringify(got)}, Go gave ${JSON.stringify(expected)}`);
		}
		expect(failures).to.deep.equal([]);
	});

	it('reads and writes a query as url.ParseQuery and Values.Encode do', () => {
		for (const want of readings) {
			const { values, error } = goParseQuery(toByteString(want.in));
			expect(fromByteString(goEncodeQuery(values)), want.in).to.equal(want.query);
			expect(error?.message, want.in).to.equal(want.queryError);
		}
	});
});
