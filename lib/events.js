// Status events from agent hooks (plan multi-agent Phase 3). scripts/notify.js forwards a hook's event; the board
// keeps the last one per session and turns an open approval request into an In Review item.
// Observed sessions share one events token (S1): the session id in an event is a claim, so events only add notes to
// cards that already exist and never act on a session.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const AGENTS = new Set(['claude', 'codex']);
const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SessionEnd', 'Notification']);
const WAIT_MAX_MS = 6 * 3600 * 1000; // an approval nobody answered for six hours is dropped
const last = new Map(); // `${agent}:${session}` -> { agent, session, event, tool, at }
const listeners = new Set();

/** The events token: separate from the board token and accepted only on /api/events (S1, S2). */
function loadEventsToken(dir) {
	const file = path.join(dir, 'events-token');
	try {
		const t = fs.readFileSync(file, 'utf8').trim();
		if (/^[a-f0-9]{48}$/.test(t)) return t;
	} catch {}
	const t = crypto.randomBytes(24).toString('hex');
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, t, { mode: 0o600 });
	return t;
}

/** A clean event, or null. Text fields are capped; nothing from the prompt, tool input or reply is kept. */
function clean(b) {
	if (!b || typeof b !== 'object') return null;
	const agent = String(b.agent || '');
	const event = String(b.event || '');
	const session = String(b.session || '');
	if (!AGENTS.has(agent) || !EVENTS.has(event) || !/^[\w-]{1,100}$/.test(session)) return null;
	const tool = b.tool == null ? null : String(b.tool).slice(0, 100);
	return { agent, event, session, tool, at: new Date().toISOString() };
}

/**
 * Keeps the event; returns true when the board shows something new (an approval opened or closed, or a stop).
 * Listeners hear only those: PostToolUse fires on every tool call and must not rebuild the board each time.
 */
function record(e) {
	const was = !!waiting(e.agent, e.session);
	last.set(`${e.agent}:${e.session}`, e);
	if (last.size > 500) last.delete(last.keys().next().value);
	const changed = e.event === 'PermissionRequest' || e.event === 'Stop' || e.event === 'SessionEnd' || was;
	if (changed) for (const fn of listeners) fn(e);
	return changed;
}

/** The open approval request of a session (its last event is PermissionRequest), or null. */
function waiting(agent, session) {
	const e = session && last.get(`${agent}:${session}`);
	if (!e || e.event !== 'PermissionRequest' || Date.now() - Date.parse(e.at) > WAIT_MAX_MS) return null;
	return e;
}

/** True when the session's last event is Stop: its turn ended (used for a result check without a `result:` line). */
function stopped(agent, session) {
	const e = session && last.get(`${agent}:${session}`);
	return !!(e && e.event === 'Stop');
}

const subscribe = (fn) => (listeners.add(fn), () => listeners.delete(fn));
/** Tells listeners that the board changed for another reason (Phase 4 messages). */
const ping = () => {
	for (const fn of listeners) fn(null);
};
const reset = () => last.clear();

module.exports = { loadEventsToken, clean, record, waiting, stopped, subscribe, ping, reset, EVENTS };
