// Shared parts of the observed (read-only) providers that read an agent's own SQLite file: opencode, Antigravity.
// The agent writes the file (WAL mode) while the board reads, so the board only opens it read-only: the system
// sqlite3 (-readonly) when there is one, else node:sqlite (readOnly). No new dependency.
'use strict';
const fs = require('fs');
const url = require('url');
const { execFile } = require('child_process');
const { ENV, findOnPath } = require('../platform');

const SQLITE = findOnPath(['sqlite3']);

const sqlite3 = (target, sql) =>
	new Promise((resolve) =>
		execFile(SQLITE, ['-readonly', '-json', target, sql], { env: ENV, timeout: 10000, maxBuffer: 32 << 20 }, (err, out) => {
			if (err) return resolve(null);
			try {
				resolve(out.trim() ? JSON.parse(out) : []);
			} catch {
				resolve(null);
			}
		}),
	);

/** Rows of a read-only query on `db`, or [] when the file or a reader is missing or the query fails. */
async function query(db, sql) {
	if (!fs.existsSync(db)) return [];
	if (SQLITE) {
		const rows = await sqlite3(db, sql);
		if (rows) return rows;
		// A WAL-mode file whose writer exited and removed -wal and -shm (agy does): a read-only connection cannot make
		// the -shm file and fails to open. Without a -wal file the main file holds every row, so read it as immutable.
		if (fs.existsSync(db + '-wal')) return [];
		return (await sqlite3(url.pathToFileURL(db).href + '?immutable=1', sql)) || [];
	}
	try {
		const { DatabaseSync } = require('node:sqlite'); // Node 22.5+
		const conn = new DatabaseSync(db, { readOnly: true });
		try {
			return conn.prepare(sql).all();
		} finally {
			conn.close();
		}
	} catch {
		return [];
	}
}

/** "mtime:size" of the file and its WAL: the rows are read again only when this changes. */
function stamp(db) {
	return ['', '-wal']
		.map((x) => {
			try {
				const s = fs.statSync(db + x);
				return `${s.mtimeMs}:${s.size}`;
			} catch {
				return '-';
			}
		})
		.join('|');
}

const json = (s) => {
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
};
const clip = (s, n) => {
	const t = String(s || '').replace(/\s+/g, ' ').trim();
	return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
/** The text after the last line that starts with `prefix` (`result:`, `needs input:`), or null. */
function lastLine(text, prefix) {
	const re = new RegExp('^\\s*' + prefix + '\\s*(.+)$', 'im');
	for (const l of String(text || '').split('\n').reverse()) {
		const m = l.match(re);
		if (m) return m[1].trim();
	}
	return null;
}
const logged = new Set();
/** toCard(row) for every row; a row that throws is left out and named once in the log, so one bad row hides no others. */
function cardsOf(rows, toCard, label) {
	const out = [];
	for (const r of rows) {
		try {
			out.push(toCard(r));
		} catch (e) {
			const id = `${label}:${(r && (r.id || r.conversation_id)) || '?'}`;
			if (!logged.has(id)) (logged.add(id), console.error(`${id}:`, e.message));
		}
	}
	return out;
}
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
function readFile(f) {
	try {
		return fs.readFileSync(f, 'utf8');
	} catch {
		return '';
	}
}

module.exports = { query, stamp, json, clip, lastLine, iso, readFile, cardsOf };
