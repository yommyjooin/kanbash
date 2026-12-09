// Task templates (decision U18): a saved set of New task fields. They live in board.json, never in a repository.
// The five built-ins are seeded once, in the interface language of the first load; Reset restores one of them.
'use strict';
const crypto = require('crypto');
const { cleanLabels } = require('./labels');

const AGENTS = ['claude', 'codex', 'opencode', 'antigravity'];
const MAX_NAME = 40;
const MAX_PURPOSE = 200;
const MAX_GOAL = 2000;
const MAX_LINES = 30;
const MAX_LINE = 300;
const LISTS = ['dos', 'donts', 'done', 'verify'];
const MAX_COMMAND = 2000; // as lib/automations.js

const L = (s) => (s ? s.split('\n') : []);
// Built-in defaults per language. Kept here (not in public/i18n.js) because the server seeds and resets them.
const BUILT_IN = {
	bug: {
		readOnly: null,
		ko: { name: '버그 수정', purpose: '버그를 재현하고, 실패하는 테스트와 함께 고칩니다.', dos: L('먼저 버그를 재현한다\n고치기 전에는 실패하는 테스트를 추가한다'), donts: L('관련 없는 코드는 바꾸지 않는다'), done: L('버그가 더 이상 재현되지 않는다\n새 테스트가 통과한다\n기존 테스트가 통과한다'), verify: L('테스트를 실행한다') },
		en: { name: 'Bug fix', purpose: 'Reproduce the bug, then fix it with a failing test first.', dos: L('Reproduce the bug first\nAdd a test that fails before the fix'), donts: L('Do not change unrelated code'), done: L('The bug no longer reproduces\nThe new test passes\nExisting tests pass'), verify: L('Run the test suite') },
	},
	feature: {
		readOnly: null,
		ko: { name: '기능 추가', purpose: '기존 패턴을 따라 새 기능을 만들고 테스트를 더합니다.', dos: L('이 저장소의 기존 패턴을 따른다\n새 동작에 대한 테스트를 추가한다'), donts: [], done: L('설명한 대로 기능이 동작한다\n테스트가 통과한다'), verify: L('기능을 직접 써 보는 순서') },
		en: { name: 'Feature', purpose: 'Build a new feature in the existing patterns, with tests.', dos: L('Follow the existing patterns in this repository\nAdd tests for the new behaviour'), donts: [], done: L('The feature works as described\nTests pass'), verify: L('Steps to try the feature by hand') },
	},
	refactor: {
		readOnly: null,
		ko: { name: '리팩터링', purpose: '동작은 그대로 두고 코드 구조를 정리합니다.', dos: [], donts: L('동작을 바꾸지 않는다'), done: L('작업 전후 모두 테스트가 통과한다\n공개 API가 바뀌지 않는다'), verify: L('테스트를 실행한다') },
		en: { name: 'Refactor', purpose: 'Clean up the code structure without changing behaviour.', dos: [], donts: L('Do not change behaviour'), done: L('Tests pass before and after\nNo public API changes'), verify: L('Run the test suite') },
	},
	investigate: {
		readOnly: true,
		ko: { name: '조사·검토', purpose: '코드를 읽고 찾은 내용만 보고합니다. 파일은 바꾸지 않습니다.', dos: L('코드를 읽고, 찾은 내용을 파일 경로와 함께 보고한다'), donts: L('어떤 파일도 바꾸지 않는다'), done: L('근거를 담은 짧은 보고서'), verify: [] },
		en: { name: 'Investigate', purpose: 'Read the code and report what you find. No file changes.', dos: L('Read the code and report findings with file paths'), donts: L('Do not change any file'), done: L('A short report with evidence'), verify: [] },
	},
	docs: {
		readOnly: null,
		ko: { name: '문서', purpose: '문서를 쓰거나 고칩니다.', dos: L('기존 문서의 스타일을 유지한다'), donts: [], done: L('문서가 이번 변경을 다룬다\n링크가 모두 열린다'), verify: [] },
		en: { name: 'Docs', purpose: 'Write or update documentation.', dos: L('Keep the existing doc style'), donts: [], done: L('The doc covers the change\nLinks work'), verify: [] },
	},
};
const BUILT_IN_IDS = Object.keys(BUILT_IN);

const lang = (x) => (x === 'ko' ? 'ko' : 'en');

/** The default of one built-in template in a language. */
function builtIn(id, language) {
	const b = BUILT_IN[id];
	const d = b[lang(language)];
	return { id, name: d.name, purpose: d.purpose, builtIn: true, agent: null, readOnly: b.readOnly, labels: [], goal: '', dos: [...d.dos], donts: [...d.donts], done: [...d.done], verify: [...d.verify], worktree: null, base: null, automation: null };
}
const seed = (language) => BUILT_IN_IDS.map((id) => builtIn(id, language));

/**
 * Checks a request body. Returns { value } with the clean fields, or { error } (the caller answers 400 `bad-template`).
 * Lists may come as arrays or as text with one line per entry.
 */
function clean(b) {
	const bad = (error) => ({ error });
	if (!b || typeof b !== 'object') return bad('template: a JSON object is required');
	const name = typeof b.name === 'string' ? b.name.trim() : '';
	if (!name) return bad('name is required');
	if (name.length > MAX_NAME) return bad(`name: at most ${MAX_NAME} characters`);
	const purpose = b.purpose === undefined || b.purpose === null ? '' : typeof b.purpose === 'string' ? b.purpose.trim() : null;
	if (purpose === null || purpose.length > MAX_PURPOSE) return bad(`purpose: text of at most ${MAX_PURPOSE} characters`);
	const goal = b.goal === undefined || b.goal === null ? '' : typeof b.goal === 'string' ? b.goal.trim() : null;
	if (goal === null || goal.length > MAX_GOAL) return bad(`goal: text of at most ${MAX_GOAL} characters`);
	const labels = cleanLabels(b.labels);
	if (!labels) return bad('labels: at most 8, each up to 32 characters, no commas');
	const out = { name, purpose, goal, labels };
	for (const k of LISTS) {
		const raw = b[k] === undefined || b[k] === null ? [] : typeof b[k] === 'string' ? b[k].split('\n') : b[k];
		if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) return bad(`${k}: a list of lines`);
		const lines = raw.map((x) => x.trim()).filter(Boolean);
		if (lines.length > MAX_LINES) return bad(`${k}: at most ${MAX_LINES} lines`);
		if (lines.some((x) => x.length > MAX_LINE)) return bad(`${k}: each line up to ${MAX_LINE} characters`);
		out[k] = lines;
	}
	const agent = b.agent === undefined || b.agent === '' ? null : b.agent;
	if (agent !== null && !AGENTS.includes(agent)) return bad(`agent: one of ${AGENTS.join(', ')}, or empty`);
	for (const k of ['readOnly', 'worktree']) if (b[k] !== undefined && b[k] !== null && typeof b[k] !== 'boolean') return bad(`${k}: true, false or empty`);
	const base = b.base === undefined || b.base === null || b.base === '' ? null : String(b.base);
	if (base !== null && (!/^[A-Za-z0-9._/-]{1,100}$/.test(base) || base.startsWith('-') || base.includes('..'))) return bad('base: 1 to 100 characters, letters, digits and . _ / -, not starting with -');
	out.agent = agent;
	out.readOnly = b.readOnly === undefined ? null : b.readOnly;
	out.worktree = b.worktree === undefined ? null : b.worktree;
	out.base = base;
	const auto = cleanAutomation(b.automation);
	if (auto && auto.error) return bad(auto.error);
	out.automation = auto;
	return { value: out };
}

/** ADR 0004 template automation: { check, sendFailures, review } or null when it holds nothing. */
function cleanAutomation(a) {
	if (a === undefined || a === null) return null;
	if (typeof a !== 'object' || Array.isArray(a)) return { error: 'automation: an object or null' };
	const check = a.check === undefined || a.check === null ? '' : typeof a.check === 'string' && a.check.length <= MAX_COMMAND && !a.check.includes('\0') ? a.check.trim() : null;
	if (check === null) return { error: `automation.check: text of at most ${MAX_COMMAND} characters, no NUL` };
	if (a.sendFailures !== undefined && typeof a.sendFailures !== 'boolean') return { error: 'automation.sendFailures: true or false' };
	const review = a.review === undefined || a.review === '' ? null : a.review;
	if (review !== null && review !== 'claude' && review !== 'codex') return { error: 'automation.review: claude, codex or empty' };
	if (!check && !review) return null;
	return { check, sendFailures: !!a.sendFailures && !!check, review };
}

const newId = () => 'u' + crypto.randomBytes(4).toString('hex');

module.exports = { seed, builtIn, clean, newId, BUILT_IN_IDS, MAX_NAME, MAX_PURPOSE, MAX_GOAL, MAX_LINES, MAX_LINE };
