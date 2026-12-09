'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, repo } = require('./helpers');

// Before the module loads: user-level folders of both agents point at empty temporary folders.
const home = tmp('kanbash-home-');
process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
process.env.CODEX_HOME = path.join(home, '.codex');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
const { toml, expandClaude, forRepo, userLevel } = require('../lib/instructions');

const codexConfig = (text) => fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), text);
test.afterEach(() => fs.rmSync(path.join(process.env.CODEX_HOME, 'config.toml'), { force: true }));

test('toml: top-level keys, arrays, numbers; section names; comments ignored', () => {
	const t = toml('model = "gpt-5.5" # default\nproject_doc_max_bytes = 65536\nproject_doc_fallback_filenames = ["CLAUDE.md", "RULES.md"]\n[mcp_servers.node_repl]\ncommand = "x"\n[mcp_servers."a.b"]\n');
	assert.equal(t.top.model, 'gpt-5.5');
	assert.equal(t.top.project_doc_max_bytes, 65536);
	assert.deepEqual(t.top.project_doc_fallback_filenames, ['CLAUDE.md', 'RULES.md']);
	assert.equal(t.top.command, undefined, 'keys inside a section are not top level');
	assert.deepEqual(t.sections, ['mcp_servers.node_repl', 'mcp_servers."a.b"']);
	// CR-37: keys under an [[array of tables]] header are not top level either.
	const a = toml('[[profiles]]\nmodel = "inner"\n[[profiles]]\nname = "two"\n');
	assert.deepEqual(a.top, {});
	assert.deepEqual(a.sections, ['profiles', 'profiles']);
	assert.equal(toml('model = "outer"\n[[x]]\nmodel = "inner"\n').top.model, 'outer');
});

test('expandClaude: follows @imports, not inside code fences, not in loops', () => {
	const d = tmp();
	fs.writeFileSync(path.join(d, 'CLAUDE.md'), '@AGENTS.md\n```\n@FENCED.md\n```\nsee @docs/more.md\n');
	fs.writeFileSync(path.join(d, 'AGENTS.md'), 'shared rule\n@CLAUDE.md\n');
	fs.writeFileSync(path.join(d, 'FENCED.md'), 'must not load\n');
	fs.mkdirSync(path.join(d, 'docs'));
	fs.writeFileSync(path.join(d, 'docs', 'more.md'), 'more rule\n');
	const x = expandClaude(path.join(d, 'CLAUDE.md'));
	assert.match(x.text, /shared rule/);
	assert.match(x.text, /more rule/);
	assert.doesNotMatch(x.text, /must not load/);
	assert.deepEqual(x.files.map((f) => path.basename(f)).sort(), ['AGENTS.md', 'CLAUDE.md', 'more.md']);
});

test('forRepo: none, claude-only, codex-only', () => {
	assert.equal(forRepo(repo()).state, 'none');
	const claudeOnly = forRepo(repo({ 'CLAUDE.md': '- rule one\n' }));
	assert.equal(claudeOnly.state, 'claude-only');
	assert.deepEqual(claudeOnly.fixes.map((f) => f.id), ['import', 'fallback']);
	assert.equal(forRepo(repo({ 'AGENTS.md': '- rule one\n' })).state, 'codex-only');
});

test('forRepo: D9 layout (CLAUDE.md imports AGENTS.md) and a symlink are linked, with no fixes', () => {
	const d9 = forRepo(repo({ 'AGENTS.md': '- shared\n', 'CLAUDE.md': '@AGENTS.md\n\n- claude only\n' }));
	assert.equal(d9.state, 'linked');
	assert.deepEqual(d9.fixes, []);
	const r = repo({ 'AGENTS.md': '- shared\n' });
	fs.symlinkSync('AGENTS.md', path.join(r, 'CLAUDE.md'));
	assert.equal(forRepo(r).state, 'linked');
});

test('forRepo: same lines in another order are same; different lines are counted per side', () => {
	assert.equal(forRepo(repo({ 'AGENTS.md': '- a\n- b\n', 'CLAUDE.md': '- b\n\n  - a\n' })).state, 'same');
	const x = forRepo(repo({ 'AGENTS.md': '- a\n- codex\n', 'CLAUDE.md': '- a\n- claude 1\n- claude 2\n' }));
	assert.equal(x.state, 'differ');
	assert.equal(x.onlyClaude, 2);
	assert.equal(x.onlyCodex, 1);
});

test('forRepo: a Codex fallback file name counts as the file Codex reads', () => {
	codexConfig('project_doc_fallback_filenames = ["CLAUDE.md"]\n');
	const x = forRepo(repo({ 'CLAUDE.md': '- rule\n' }));
	assert.equal(x.state, 'linked');
	assert.equal(x.codex.viaFallback, true);
});

test('forRepo: near the Codex size limit', () => {
	codexConfig('project_doc_max_bytes = 1000\n');
	assert.equal(forRepo(repo({ 'AGENTS.md': 'x'.repeat(900) })).nearLimit, true);
	assert.equal(forRepo(repo({ 'AGENTS.md': 'x'.repeat(100) })).nearLimit, false);
});

test('userLevel: Codex has no user rules until CODEX_HOME/AGENTS.md exists', () => {
	fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), '- user rule\n');
	assert.equal(userLevel().codex, null);
	assert.ok(userLevel().claude.bytes > 0);
	fs.writeFileSync(path.join(process.env.CODEX_HOME, 'AGENTS.md'), '- user rule\n');
	assert.ok(userLevel().codex.bytes > 0);
	assert.equal(userLevel().maxBytes, 32 * 1024);
});
