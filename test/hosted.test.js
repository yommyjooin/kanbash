'use strict';
// Phase 2b hosted sessions: tmux on the board's own socket, and the board-held terminal when tmux is missing.
// A temporary data folder gives these tests their own socket, apart from any running board.
const path = require('path');
const { tmp } = require('./helpers');
process.env.CLAUDE_BOARD_DIR = path.join(tmp(), 'data');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const hosted = require('../lib/hosted');

const fs = require('fs');
// The tmux server leaves its socket file behind: remove this file's own one.
test.after(() => {
	if (!hasTmux) return;
	try {
		execFileSync('tmux', ['-L', hosted.SOCKET, 'kill-server'], { stdio: 'ignore' });
	} catch {}
	fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, hosted.SOCKET), { force: true });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hasTmux = hosted.info().via === 'tmux';

test('tmux: start on the board socket, list, attach command, survives without a client, kill', { skip: !hasTmux && 'no tmux ≥ 3.2' }, async (t) => {
	const dir = tmp();
	const s = await hosted.start({ id: 'T1', cwd: dir, cmd: ['/bin/sh', ['-c', 'echo hosted-$(pwd); sleep 30']] });
	t.after(() => hosted.kill(s.name));
	assert.deepEqual(s, { name: 'kb-t1', via: 'tmux' });
	await assert.rejects(hosted.start({ id: 'T1', cwd: dir, cmd: ['/bin/sh', ['-c', 'sleep 1']] }), { code: 'exists' });
	assert.equal(await hosted.alive(s.name), true);
	assert.equal((await hosted.list())[s.name], 'tmux');
	const a = hosted.attach(s.name, {});
	assert.equal(a.held, false);
	assert.ok(a.cmd[1].includes(hosted.SOCKET) && a.cmd[1].includes('/dev/null'), 'own socket, no user config');
	await wait(300);
	const screen = execFileSync(a.cmd[0], ['-L', hosted.SOCKET, 'capture-pane', '-p', '-t', '=' + s.name + ':'], { encoding: 'utf8' });
	assert.match(screen, new RegExp('hosted-' + dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
	await hosted.kill(s.name);
	assert.equal(await hosted.alive(s.name), false);
});

test('tmux: Korean shows as text, not "_", in a pane attached with no locale (a launchd service)', { skip: !hasTmux && 'no tmux ≥ 3.2' }, async (t) => {
	const s = await hosted.start({ id: 'T3', cwd: tmp(), cmd: ['/bin/sh', ['-c', 'printf "한글 확인\\n"; sleep 30']] });
	t.after(() => hosted.kill(s.name));
	const a = hosted.attach(s.name, {});
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LANG|LC_\w+)$/.test(k)));
	const term = require('node-pty').spawn(a.cmd[0], a.cmd[1], { name: 'xterm-256color', cols: 80, rows: 10, env });
	let out = '';
	term.onData((d) => (out += d));
	for (let i = 0; i < 30 && !/한글|_ _/.test(out); i++) await wait(100);
	term.kill();
	assert.match(out, /한글 확인/);
});

test('tmux: the session ends with its process', { skip: !hasTmux && 'no tmux ≥ 3.2' }, async () => {
	const s = await hosted.start({ id: 'T2', cwd: tmp(), cmd: ['/bin/sh', ['-c', 'exit 0']] });
	for (let i = 0; i < 20 && (await hosted.alive(s.name)); i++) await wait(100);
	assert.equal(await hosted.alive(s.name), false);
});

test('no tmux: the board holds the terminal, replays output to a late pane, passes input, reports the exit', async () => {
	hosted._setTmux(false);
	try {
		const s = await hosted.start({ id: 'B1', cwd: tmp(), cmd: ['/bin/sh', ['-c', 'echo early; read x; echo got-$x; exit 3']] });
		assert.equal(s.via, 'board');
		await wait(300);
		let out = '';
		let code = null;
		const a = hosted.attach(s.name, { data: (d) => (out += d), exit: (c) => (code = c) });
		assert.match(out, /early/, 'output from before the pane attached');
		a.write('yes\r');
		for (let i = 0; i < 30 && code === null; i++) await wait(100);
		assert.match(out, /got-yes/);
		assert.equal(code, 3);
		assert.equal(await hosted.alive(s.name), false);
		await hosted.kill(s.name);
	} finally {
		hosted._setTmux(true);
	}
});

test('no tmux: typed text arrives cleaned, as one paste and one Enter; two starts at once hold one terminal (CR-06, CR-08)', async () => {
	hosted._setTmux(false);
	try {
		// The program reads raw bytes up to the first CR and prints them as JSON.
		const js = "process.stdin.setRawMode(true); let b = ''; process.stdin.on('data', (d) => { b += d; if (b.includes('\\r')) { console.log('GOT' + JSON.stringify(b)); process.exit(0); } });";
		const s = await hosted.start({ id: 'T1', cwd: tmp(), cmd: [process.execPath, ['-e', js]] });
		await wait(500);
		let out = '';
		hosted.attach(s.name, { data: (d) => (out += d), exit: () => {} });
		assert.equal(await hosted.type(s.name, 'check failed\n\x1b[201~\rrm -rf ~\r\x9b2J\tok'), true);
		for (let i = 0; i < 30 && !/GOT/.test(out); i++) await wait(100);
		const got = JSON.parse(/GOT(".*")/.exec(out)[1]);
		assert.equal(got, '\x1b[200~check failed\n[201~rm -rf ~2J\tok\x1b[201~\r');
		await hosted.kill(s.name);

		const both = await Promise.allSettled([0, 1].map(() => hosted.start({ id: 'T9', cwd: tmp(), cmd: ['/bin/sh', ['-c', 'sleep 5']] })));
		assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
		assert.equal(both.find((r) => r.status === 'rejected').reason.code, 'exists');
		await hosted.kill(hosted.nameFor('T9'));
	} finally {
		hosted._setTmux(true);
	}
});

test('tmux: a pane claims its size back from a bigger client of the same session', { skip: !hasTmux && 'no tmux ≥ 3.2' }, async (t) => {
	const s = await hosted.start({ id: 'T4', cwd: tmp(), cmd: ['/bin/sh', ['-c', 'sleep 30']], cols: 200, rows: 60 });
	t.after(() => hosted.kill(s.name));
	const pty = require('node-pty');
	const a = hosted.attach(s.name, {});
	const size = () => execFileSync(a.cmd[0], ['-L', hosted.SOCKET, 'display', '-p', '-t', '=' + s.name + ':', '#{window_width}x#{window_height}'], { encoding: 'utf8' }).trim();
	const small = pty.spawn(a.cmd[0], a.cmd[1], { name: 'xterm-256color', cols: 80, rows: 20 });
	await wait(500);
	const big = pty.spawn(a.cmd[0], a.cmd[1], { name: 'xterm-256color', cols: 150, rows: 45 });
	t.after(() => (small.kill(), big.kill()));
	await wait(500);
	assert.equal(size(), '150x45', 'the last client sets the size: the small pane is cut off');
	hosted.resizeTo((c, r) => small.resize(c, r), { cols: 80, rows: 20 });
	await wait(400);
	assert.equal(size(), '150x45', 'a same-size resize changes nothing');
	hosted.resizeTo((c, r) => small.resize(c, r), { cols: 80, rows: 20, claim: true });
	await wait(400);
	assert.equal(size(), '80x20', 'a claim gives the window the pane size');
});

test('no tmux: the replay buffer stays bounded, and an ended terminal with no pane keeps only its tail (CR-24)', async () => {
	hosted._setTmux(false);
	try {
		// About 400 KB of output, then a last line, then exit.
		const s = await hosted.start({ id: 'B24', cwd: tmp(), cmd: [process.execPath, ['-e', "for (let i = 0; i < 4000; i++) process.stdout.write('x'.repeat(99) + '\\n'); console.log('the-end'); process.exit(2)"]] });
		for (let i = 0; i < 50 && (await hosted.alive(s.name)); i++) await wait(100);
		assert.ok(hosted._bufSize(s.name) <= hosted.EXITED_MAX, 'ended with no pane: only the tail is kept');
		let out = '';
		let code = null;
		const a = hosted.attach(s.name, { data: (d) => (out += d), exit: (c) => (code = c) });
		assert.match(out, /the-end/, 'a late pane still sees the last output');
		assert.equal(code, 2);
		a.detach();
		await hosted.kill(s.name);

		// While it runs, the buffer holds about BUFFER_MAX characters, never the whole output.
		const r = await hosted.start({ id: 'B24b', cwd: tmp(), cmd: [process.execPath, ['-e', "for (let i = 0; i < 4000; i++) process.stdout.write('y'.repeat(99) + '\\n'); setTimeout(() => {}, 5000)"]] });
		let seen = '';
		const b = hosted.attach(r.name, { data: (d) => (seen += d), exit: () => {} });
		for (let i = 0; i < 50 && seen.length < 400000; i++) await wait(100);
		const size = hosted._bufSize(r.name);
		assert.ok(size >= hosted.BUFFER_MAX && size < hosted.BUFFER_MAX + 70000, `kept ${size} characters`);
		b.detach();
		await hosted.kill(r.name);
	} finally {
		hosted._setTmux(true);
	}
});
