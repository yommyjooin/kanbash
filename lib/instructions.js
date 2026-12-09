// What each agent reads as instructions (plan multi-agent Phase 1b). Read-only: files are read, never written.
// Claude: user CLAUDE.md, project CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md, with @imports expanded (docs).
// Codex: CODEX_HOME AGENTS.override.md or AGENTS.md, then per folder AGENTS.override.md, AGENTS.md or a fallback
// name from config.toml `project_doc_fallback_filenames`; joined; cut at `project_doc_max_bytes` (32 KiB) (docs).
// Only the repository's top folder is checked: sessions start there; deeper folders are a later refinement.
'use strict';
const fs = require('fs');
const path = require('path');
const { CLAUDE_DIR, CLAUDE_JSON, HOME } = require('./platform');

const CODEX_DEFAULT_MAX = 32 * 1024;
const MAX_IMPORT_DEPTH = 5; // Claude's own limit for nested imports (docs)
const codexHome = () => process.env.CODEX_HOME || path.join(HOME, '.codex');

const read = (f) => {
	try {
		return fs.readFileSync(f, 'utf8');
	} catch {
		return null;
	}
};
const real = (f) => {
	try {
		return fs.realpathSync.native(f);
	} catch {
		return null;
	}
};
const exists = (f) => real(f) !== null;

/** Top-level keys and [section] / [[section]] names of a TOML file; enough for model, effort, fallbacks and MCP names. */
function toml(text) {
	const top = {};
	const sections = [];
	let inTop = true;
	for (const raw of String(text || '').split('\n')) {
		const l = raw.replace(/#.*$/, '').trim();
		if (!l) continue;
		// [table] and [[array of tables]] (CR-37): keys under either are not top level.
		const sec = /^\[\[([^\]]+)\]\]$/.exec(l) || /^\[([^\]]+)\]$/.exec(l);
		if (sec) {
			inTop = false;
			sections.push(sec[1].trim());
			continue;
		}
		const kv = inTop && /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(l);
		if (!kv) continue;
		let v = kv[2].trim();
		if (/^".*"$/.test(v)) v = v.slice(1, -1);
		else if (/^\[.*\]$/.test(v)) v = [...v.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
		else if (/^\d+$/.test(v)) v = Number(v);
		top[kv[1]] = v;
	}
	return { top, sections };
}
function codexConfig() {
	return toml(read(path.join(codexHome(), 'config.toml')));
}

/** Claude file with @imports expanded: { text, files: [realpaths] }. Imports inside code fences are not followed. */
function expandClaude(file, seen = new Set(), depth = 0) {
	const r = real(file);
	if (!r || seen.has(r) || depth > MAX_IMPORT_DEPTH) return { text: '', files: [] };
	seen.add(r);
	const text = read(r) || '';
	const files = [r];
	let out = '';
	let fence = false;
	for (const line of text.split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) fence = !fence;
		out += line + '\n';
		if (fence) continue;
		for (const m of line.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[\w.\-/]+\.[\w]+)/g)) {
			const p = m[1].startsWith('~/') ? path.join(HOME, m[1].slice(2)) : path.resolve(path.dirname(r), m[1]);
			if (!exists(p)) continue;
			const sub = expandClaude(p, seen, depth + 1);
			out += sub.text;
			files.push(...sub.files);
		}
	}
	return { text: out, files };
}

/** Normalised lines for comparing content: trimmed, no blank lines, no import lines. */
const lines = (text) =>
	new Set(
		String(text || '')
			.split('\n')
			.map((l) => l.trim().replace(/\s+/g, ' '))
			.filter((l) => l && !/^@\S+$/.test(l)),
	);

function codexProjectFile(dir, fallbacks) {
	for (const n of ['AGENTS.override.md', 'AGENTS.md', ...fallbacks]) {
		const f = path.join(dir, n);
		if (exists(f)) return f;
	}
	return null;
}

/** User-level instructions of both agents. */
function userLevel() {
	const cfg = codexConfig().top;
	const claudeFile = path.join(CLAUDE_DIR, 'CLAUDE.md');
	const codexFile = ['AGENTS.override.md', 'AGENTS.md'].map((n) => path.join(codexHome(), n)).find(exists) || null;
	const c = exists(claudeFile) ? expandClaude(claudeFile) : null;
	return {
		claude: c && { file: claudeFile, bytes: Buffer.byteLength(c.text) },
		codex: codexFile && { file: codexFile, bytes: Buffer.byteLength(read(codexFile) || '') },
		fallbacks: Array.isArray(cfg.project_doc_fallback_filenames) ? cfg.project_doc_fallback_filenames : [],
		maxBytes: typeof cfg.project_doc_max_bytes === 'number' ? cfg.project_doc_max_bytes : CODEX_DEFAULT_MAX,
	};
}

const names = (dir) => {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory() || e.isSymbolicLink())
			.map((e) => e.name)
			.filter((n) => !n.startsWith('.'));
	} catch {
		return [];
	}
};
const jsonKeys = (file, key) => {
	try {
		return Object.keys(JSON.parse(read(file) || '{}')[key] || {});
	} catch {
		return [];
	}
};
const onlyIn = (a, b) => a.filter((x) => !b.includes(x)).sort();

/** Skills and MCP servers per agent (user level plus this repository), and the names found on one side only. */
function tools(top) {
	const sections = codexConfig().sections;
	const claudeSkills = [...new Set([...names(path.join(CLAUDE_DIR, 'skills')), ...names(path.join(top, '.claude', 'skills'))])];
	const codexSkills = names(path.join(codexHome(), 'skills'));
	const claudeMcp = [...new Set([...jsonKeys(CLAUDE_JSON, 'mcpServers'), ...jsonKeys(path.join(top, '.mcp.json'), 'mcpServers')])];
	const codexMcp = sections.filter((s) => s.startsWith('mcp_servers.')).map((s) => s.slice('mcp_servers.'.length).split('.')[0].replace(/^"|"$/g, ''));
	return {
		skills: { claudeOnly: onlyIn(claudeSkills, codexSkills), codexOnly: onlyIn(codexSkills, claudeSkills) },
		mcp: { claudeOnly: onlyIn(claudeMcp, [...new Set(codexMcp)]), codexOnly: onlyIn([...new Set(codexMcp)], claudeMcp) },
	};
}

/**
 * One repository: the files each agent reads at its top folder, how they relate, and fixes to copy.
 * state: none | claude-only | codex-only | linked | same | differ
 */
function forRepo(top) {
	const user = userLevel();
	const claudeFiles = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'].map((n) => path.join(top, n)).filter(exists);
	let claudeText = '';
	const claudeAll = [];
	for (const f of claudeFiles) {
		const x = expandClaude(f);
		claudeText += x.text;
		claudeAll.push(...x.files);
	}
	const codexFile = codexProjectFile(top, user.fallbacks);
	const codexText = codexFile ? read(codexFile) || '' : '';
	const codexReal = codexFile && real(codexFile);
	const codexBytes = Buffer.byteLength(codexText) + (user.codex ? user.codex.bytes : 0);

	let state = 'none';
	let onlyClaude = 0;
	let onlyCodex = 0;
	if (claudeFiles.length && !codexFile) state = 'claude-only';
	else if (!claudeFiles.length && codexFile) state = 'codex-only';
	else if (claudeFiles.length && codexFile) {
		// Linked: Claude imports or is the very file Codex reads (symlink, fallback name).
		if (claudeAll.includes(codexReal)) state = 'linked';
		else {
			const a = lines(claudeText);
			const b = lines(codexText);
			onlyClaude = [...a].filter((l) => !b.has(l)).length;
			onlyCodex = [...b].filter((l) => !a.has(l)).length;
			state = onlyClaude || onlyCodex ? 'differ' : 'same';
		}
	}
	const rel = (f) => path.relative(top, f) || path.basename(f);
	const fixes = [];
	if (state === 'claude-only' || state === 'differ') {
		fixes.push({ id: 'import', text: '@AGENTS.md' }); // D9: CLAUDE.md imports the shared AGENTS.md
		fixes.push({ id: 'fallback', text: 'project_doc_fallback_filenames = ["CLAUDE.md"]' }); // D9 alternative, ~/.codex/config.toml
	}
	return {
		top,
		state,
		claude: { files: claudeFiles.map(rel), imports: claudeAll.filter((f) => !claudeFiles.map(real).includes(f)).map((f) => (f.startsWith(top) ? rel(f) : f)), bytes: Buffer.byteLength(claudeText) },
		codex: { file: codexFile && rel(codexFile), viaFallback: !!codexFile && !/^AGENTS(\.override)?\.md$/.test(path.basename(codexFile)), bytes: codexBytes, maxBytes: user.maxBytes },
		onlyClaude,
		onlyCodex,
		nearLimit: codexBytes > user.maxBytes * 0.85 || (state === 'claude-only' && Buffer.byteLength(claudeText) > user.maxBytes * 0.85),
		fixes,
		...tools(top),
	};
}

module.exports = { userLevel, forRepo, codexConfig, toml, expandClaude };
