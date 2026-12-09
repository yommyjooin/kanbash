// Hosting services (ADR 0001): open pull requests per branch, read-only, opt-in per host.
// No request leaves the machine until the user turns a host on in Settings → Hosting. Sign-in: gh / glab when
// installed, else a keychain item the user wrote in their own terminal. Every call is cached and refreshed in the
// background: the board poll reads the cache only.
'use strict';
const { execFile } = require('child_process');
const store = require('./store');
const { ENV, IS_MAC, IS_WIN, findOnPath } = require('./platform');
const { tryGit, background } = require('./changes');

const SERVICES = ['github', 'gitlab', 'bitbucket', 'none'];
const KEY_SERVICE = 'kanbash';
const OLD_KEY_SERVICE = 'claude-board'; // keychain items stored before the rename are still read
const PR_TTL_MS = 5 * 60 * 1000;
const GIT_TTL_MS = 60 * 1000;
const TIMEOUT_MS = 15000;

// ---------- remotes ----------

/** Remote URL → { host, path } ("owner/repo", GitLab subgroups kept), or null. Handles https, ssh:// and scp-like. */
function parseRemote(url) {
	const u = String(url || '').trim();
	let host;
	let p;
	let m;
	if ((m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u))) [, host, p] = m;
	else if ((m = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(u))) [, host, p] = m;
	else return null;
	p = p.replace(/\.git\/?$/, '').replace(/^\/+|\/+$/g, '');
	if (!p.includes('/')) return null;
	host = host.toLowerCase();
	// SSH-only aliases of the big services answer on their web host.
	const alias = { 'ssh.github.com': 'github.com', 'ssh.bitbucket.org': 'bitbucket.org', 'altssh.bitbucket.org': 'bitbucket.org', 'altssh.gitlab.com': 'gitlab.com' };
	return { host: alias[host] || host, path: p };
}

/** The service a host name suggests; "none" when it says nothing (self-hosted). */
function detect(host) {
	if (host === 'github.com' || /(^|\.)github\./.test(host)) return 'github';
	if (host === 'gitlab.com' || /(^|\.)gitlab\./.test(host)) return 'gitlab';
	if (host === 'bitbucket.org') return 'bitbucket';
	return 'none';
}

// top -> { at, value: { remote, host, path, branch } | null, pending }
const repoCache = new Map();
async function repoOf(top) {
	const branch = await tryGit(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	// The branch's own remote first; then origin; then the first remote.
	const remotes = ((await tryGit(top, ['remote'])) || '').split('\n').filter(Boolean);
	const tracked = branch && (await tryGit(top, ['config', '--get', `branch.${branch}.remote`]));
	const remote = (tracked && remotes.includes(tracked) && tracked) || (remotes.includes('origin') ? 'origin' : remotes[0]);
	if (!remote) return null;
	const r = parseRemote(await tryGit(top, ['remote', 'get-url', remote]));
	return r && { remote, branch: branch || null, ...r };
}
/** Cached repoOf; undefined while the first look runs. */
function repo(top) {
	let e = repoCache.get(top);
	if (!e) repoCache.set(top, (e = { at: 0, value: undefined, pending: false }));
	if (!e.pending && Date.now() - e.at > GIT_TTL_MS) {
		e.pending = true;
		background(() => repoOf(top))
			.then((v) => (e.value = v), () => (e.value = null))
			.finally(() => {
				e.at = Date.now();
				e.pending = false;
			});
	}
	return e.value;
}

// ---------- settings ----------

function settingsOf(host) {
	const s = (store.load().settings.hosting || {})[host] || {};
	return { service: SERVICES.includes(s.service) ? s.service : detect(host), on: s.on === true };
}
function setHost(host, patch) {
	const all = { ...(store.load().settings.hosting || {}) };
	all[host] = { ...settingsOf(host), ...patch };
	store.setSettings({ hosting: all });
	onCache.at = 0;
	prCache.clear();
	authCache.delete(host);
}

// ---------- sign-in ----------

function run(file, args, opts = {}) {
	return new Promise((resolve) =>
		execFile(file, args, { env: { ...ENV, ...(opts.env || {}) }, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, out) =>
			resolve(err ? null : String(out)),
		),
	);
}

// Windows has no CLI that prints a stored secret: read it with CredRead through PowerShell. The target comes in an
// environment variable, so it is never parsed as code.
const WIN_READ = `$s=@'
using System;using System.Runtime.InteropServices;
public class CbCred{
[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]public struct C{public int Flags;public int Type;public string TargetName;public string Comment;public long LastWritten;public int BlobSize;public IntPtr Blob;public int Persist;public int AttributeCount;public IntPtr Attributes;public string TargetAlias;public string UserName;}
[DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool CredRead(string t,int ty,int f,out IntPtr c);
[DllImport("advapi32.dll")]static extern void CredFree(IntPtr c);
public static string Get(string t){IntPtr p;if(!CredRead(t,1,0,out p))return null;try{C c=(C)Marshal.PtrToStructure(p,typeof(C));return Marshal.PtrToStringUni(c.Blob,c.BlobSize/2);}finally{CredFree(p);}}}
'@
Add-Type $s;$v=[CbCred]::Get($env:CB_TARGET);if($v){[Console]::Out.Write($v)}`;

/** The keychain item for a host, or null. Read per request; never cached or logged. */
async function keychain(host) {
	return (await keychainItem(KEY_SERVICE, host)) || (await keychainItem(OLD_KEY_SERVICE, host));
}
async function keychainItem(KEY_SERVICE, host) {
	let out = null;
	if (IS_MAC) out = await run('security', ['find-generic-password', '-s', KEY_SERVICE, '-a', host, '-w']);
	else if (IS_WIN) out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_READ], { env: { CB_TARGET: `${KEY_SERVICE}:${host}` } });
	else if (findOnPath(['secret-tool'])) out = await run('secret-tool', ['lookup', 'service', KEY_SERVICE, 'account', host]);
	const v = out && out.trim();
	return v || null;
}

/** The command the user runs in their own terminal to store a token; it prompts, so the token is not in history. */
function keychainCommand(host) {
	if (IS_MAC) return `security add-generic-password -U -s ${KEY_SERVICE} -a ${host} -w`;
	if (IS_WIN) return `cmdkey /generic:${KEY_SERVICE}:${host} /user:token /pass`;
	return `secret-tool store --label="Kanbash ${host}" service ${KEY_SERVICE} account ${host}`;
}

const CLI = { github: 'gh', gitlab: 'glab' };
async function cliSignedIn(service, host) {
	const bin = CLI[service];
	if (!bin || !findOnPath(IS_WIN ? [bin + '.exe'] : [bin])) return false;
	// Both print the stored token without a network call; only success matters, the output is dropped.
	const args = service === 'github' ? ['auth', 'token', '--hostname', host] : ['config', 'get', 'token', '--host', host];
	const out = await run(bin, args);
	return !!(out && out.trim());
}

// host -> { at, value: { via: 'gh'|'glab'|'keychain'|null } }
const authCache = new Map();
async function auth(host, service, fresh) {
	const e = authCache.get(host);
	if (!fresh && e && Date.now() - e.at < PR_TTL_MS) return e.value;
	let via = null;
	if (service !== 'none' && service !== 'bitbucket' && (await cliSignedIn(service, host))) via = CLI[service];
	else if (service !== 'none' && (await keychain(host))) via = 'keychain';
	const value = { via };
	authCache.set(host, { at: Date.now(), value });
	return value;
}

// ---------- pull requests ----------

const enc = encodeURIComponent;
function apiBase(service, host) {
	if (service === 'github') return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
	if (service === 'gitlab') return `https://${host}/api/v4`;
	return 'https://api.bitbucket.org/2.0';
}
function listPath(service, p) {
	if (service === 'github') return `repos/${p}/pulls?state=open&per_page=100`;
	if (service === 'gitlab') return `projects/${enc(p)}/merge_requests?state=opened&per_page=100`;
	return `repositories/${p}/pullrequests?state=OPEN&pagelen=50&fields=values.id,values.title,values.links.html.href,values.source.branch.name,values.source.repository.full_name`;
}
function headers(service, token) {
	if (service === 'gitlab') return { 'PRIVATE-TOKEN': token };
	if (service === 'bitbucket' && /^[^\s:@]+@[^\s:]+:/.test(token)) return { Authorization: 'Basic ' + Buffer.from(token).toString('base64') };
	return { Authorization: `Bearer ${token}` };
}

/** Open pull requests of one repository → Map(source branch → { number, title, url }). Forks' branches are left out. */
async function fetchPrs(service, host, p, via) {
	let rows;
	if (via === 'gh' || via === 'glab') {
		const out = await run(CLI[service], ['api', '--hostname', host, listPath(service, p)]);
		if (out === null) throw new Error(`${CLI[service]} api failed`);
		rows = JSON.parse(out);
	} else {
		const token = await keychain(host);
		if (!token) throw Object.assign(new Error('No keychain item'), { code: 'no-auth' });
		const res = await fetch(`${apiBase(service, host)}/${listPath(service, p)}`, {
			headers: { Accept: 'application/json', 'User-Agent': 'kanbash', ...headers(service, token) },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) throw Object.assign(new Error(`${host} answered ${res.status}`), { code: res.status === 401 || res.status === 403 ? 'denied' : 'http', status: res.status });
		rows = await res.json();
	}
	const out = new Map();
	if (service === 'github')
		for (const r of rows || []) {
			if (r.head && r.head.repo && r.head.repo.full_name.toLowerCase() !== p.toLowerCase()) continue;
			out.set(r.head.ref, { number: r.number, title: r.title, url: r.html_url });
		}
	else if (service === 'gitlab')
		for (const r of rows || []) {
			if (r.source_project_id !== r.target_project_id) continue;
			out.set(r.source_branch, { number: r.iid, title: r.title, url: r.web_url });
		}
	else
		for (const r of (rows && rows.values) || []) {
			const src = r.source || {};
			if (src.repository && src.repository.full_name && src.repository.full_name.toLowerCase() !== p.toLowerCase()) continue;
			if (src.branch) out.set(src.branch.name, { number: r.id, title: r.title, url: r.links && r.links.html && r.links.html.href });
		}
	return out;
}

// "host/path" -> { at, pending, value: Map | null, error }
const prCache = new Map();
const lastError = new Map(); // host -> { message, code, at }
function prs(r) {
	const s = settingsOf(r.host);
	if (!s.on || s.service === 'none') return null;
	const k = `${r.host}/${r.path}`;
	let e = prCache.get(k);
	if (!e) prCache.set(k, (e = { at: 0, pending: false, value: null }));
	if (!e.pending && Date.now() - e.at > PR_TTL_MS) {
		e.pending = true;
		auth(r.host, s.service)
			.then(({ via }) => {
				if (!via) throw Object.assign(new Error('Not signed in'), { code: 'no-auth' });
				return fetchPrs(s.service, r.host, r.path, via);
			})
			.then(
				(v) => {
					e.value = v;
					lastError.delete(r.host);
				},
				(err) => {
					e.value = null;
					lastError.set(r.host, { message: err.message, code: err.code || 'error', status: err.status || null, at: Date.now() });
				},
			)
			.finally(() => {
				e.at = Date.now();
				e.pending = false;
			});
	}
	return e.value;
}

// Read once per few seconds: prFor runs per card on every board poll.
let onCache = { at: 0, value: false };
function anyOn() {
	if (Date.now() - onCache.at > 3000) onCache = { at: Date.now(), value: Object.values(store.load().settings.hosting || {}).some((h) => h && h.on) };
	return onCache.value;
}

/** The open pull request of the branch checked out in a worktree, from the cache; null when none or not known yet. */
function prFor(top) {
	// Nothing turned on (the default): no git work either.
	if (!anyOn()) return null;
	const r = repo(top);
	if (!r || !r.branch) return null;
	const m = prs(r);
	return (m && m.get(r.branch)) || null;
}

/** Hosts seen in these worktrees, with settings and sign-in state. `fresh` re-checks sign-in (local only, no network). */
async function hosts(tops, fresh) {
	const seen = new Map();
	for (const top of tops) {
		// A settings request, not the poll: waiting for a first look is fine.
		let r = repo(top);
		if (r === undefined) r = await repoOf(top).catch(() => null);
		if (r) seen.set(r.host, (seen.get(r.host) || 0) + 1);
	}
	const out = [];
	for (const [host, repos] of seen) {
		const s = settingsOf(host);
		const a = s.on && s.service !== 'none' ? await auth(host, s.service, fresh) : { via: null };
		// Signed in since the last failed try: drop that failure so the next poll asks again, not in 5 minutes.
		const err = lastError.get(host);
		// The check button (fresh) after a refusal: the user may have replaced the token; try it now.
		if (a.via && err && (err.code === 'no-auth' || (fresh && err.code === 'denied'))) {
			lastError.delete(host);
			for (const k of prCache.keys()) if (k.startsWith(host + '/')) prCache.delete(k);
		}
		out.push({ host, repos, detected: detect(host), ...s, via: a.via, cli: CLI[s.service] || null, command: keychainCommand(host), error: lastError.get(host) || null });
	}
	return out.sort((a, b) => b.repos - a.repos || a.host.localeCompare(b.host));
}

module.exports = { SERVICES, parseRemote, detect, prFor, hosts, setHost, settingsOf };
