// Kanbash desktop app (ADR 0002): a window, a tray icon, a hotkey and notifications over the board service.
// The service owns every session and terminal; this app only connects to it, so quitting it stops nothing.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { app, BrowserWindow, Tray, Menu, Notification, dialog, globalShortcut, nativeImage, session, shell } = require('electron');

const APP_DIR = path.resolve(__dirname, '..'); // the board: server.js, lib/, public/
const service = require(path.join(APP_DIR, 'lib', 'service'));
const signin = require(path.join(APP_DIR, 'lib', 'signin'));
const DATA = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const ICON = path.join(APP_DIR, 'public', 'icons', 'icon-512.png');
const POLL_MS = 10000;
const RENEW_MS = 24 * 3600 * 1000; // the page key lives 30 days (ADR 0006); an app window stays open longer
const HOTKEY = 'CommandOrControl+Shift+K';

let win = null;
let tray = null;
let board = null; // { origin, token, port }
let child = null; // "Run while the app is open": a board this app started and stops on quit
let quitting = false;
let seen = null; // In Review item ids already shown; null until the first poll
let count = 0;
let key = null; // { value, at }: this app's sign-in key for its own polls

const read = (name) => {
	try {
		return fs.readFileSync(path.join(DATA, name), 'utf8').trim();
	} catch {
		return '';
	}
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Asks the board on the saved port: { ok, version }. The probe proves the token without sending it (ADR 0005). */
async function probe() {
	const port = Number(process.env.CLAUDE_BOARD_PORT || read('port') || 4777);
	const token = read('token');
	if (!token) return { ok: false };
	const p = await signin.probe(port, token);
	return p.ok ? { ok: true, version: p.version, port, token } : { ok: false };
}
async function waitForBoard(seconds = 20) {
	for (let i = 0; i < seconds * 2; i++) {
		const p = await probe();
		if (p.ok) return p;
		await wait(500);
	}
	return null;
}

/** True when the installed service runs this app's own binary (it was installed from here). */
const serviceIsOurs = () => service.supported && service.installed() && service.impl.program() === process.execPath;

/** Finds the board, starts or installs it when none answers (ADR 0002 rules 2, 3, 5). */
async function connect() {
	let p = await probe();
	if (p.ok && p.version && p.version !== app.getVersion() && serviceIsOurs()) {
		// The app was replaced by a new version: the service it installed still runs the old code.
		service.impl.restart();
		p = (await waitForBoard()) || p;
	}
	if (p.ok) return p;
	if (service.supported && service.installed()) {
		service.impl.restart();
		const q = await waitForBoard();
		if (q) return q;
	}
	const buttons = service.supported ? ['Install the background service', 'Run while the app is open', 'Quit'] : ['Run while the app is open', 'Quit'];
	const { response } = await dialog.showMessageBox({
		type: 'question',
		buttons,
		defaultId: 0,
		cancelId: buttons.length - 1,
		message: 'Kanbash is not running',
		detail: service.supported
			? 'The background service keeps your agent sessions and terminals running when this window closes, and starts at login.\n\n"Run while the app is open" stops the board, and every terminal it holds, when you quit the app.'
			: 'On this system the board runs while the app is open. Quitting the app stops it and every terminal it holds.',
	});
	const pick = buttons[response];
	if (pick === 'Install the background service') {
		try {
			service.impl.install({ node: process.execPath, appDir: APP_DIR, runAsNode: true });
		} catch (e) {
			dialog.showErrorBox('Could not install the service', e.message);
			return null;
		}
	} else if (pick === 'Run while the app is open') {
		child = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], {
			cwd: APP_DIR,
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_BOARD_DIR: DATA },
			stdio: 'ignore',
		});
	} else return null;
	return waitForBoard();
}

function boardWindow(url, opts = {}) {
	const w = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 720,
		minHeight: 480,
		title: 'Kanbash',
		icon: ICON,
		show: false,
		backgroundColor: '#ffffff',
		...opts,
		webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
	});
	const own = (u) => {
		try {
			return new URL(u).origin === board.origin;
		} catch {
			return false;
		}
	};
	const external = (u) => /^https?:\/\//i.test(u) && shell.openExternal(u);
	// The window shows only the board; other links open in the system browser (rule 6).
	w.webContents.on('will-navigate', (e, u) => {
		if (!own(u)) (e.preventDefault(), external(u));
	});
	w.webContents.setWindowOpenHandler(({ url: u }) => {
		if (own(u)) return { action: 'allow', overrideBrowserWindowOptions: { width: 1200, height: 800, icon: ICON, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } } };
		external(u);
		return { action: 'deny' };
	});
	w.once('ready-to-show', () => w.show());
	w.loadURL(url);
	return w;
}

/** A sign-in key made from the token file (ADR 0006), new once a day. */
function signKey() {
	if (!key || Date.now() - key.at > RENEW_MS) key = { value: signin.mintKey(board.token), at: Date.now() };
	return key.value;
}
/** Gives every open board window a fresh key, so a window open for weeks stays signed in. */
function renewPageKeys() {
	const k = JSON.stringify(signKey());
	for (const w of BrowserWindow.getAllWindows()) {
		if (w.isDestroyed() || !w.webContents.getURL().startsWith(board.origin + '/')) continue;
		w.webContents.executeJavaScript(`localStorage.setItem('kanbash_key', ${k})`).catch(() => {});
	}
}

function showWindow() {
	if (!board) return;
	if (!win || win.isDestroyed()) {
		// A one-time code, not the token: the page trades it for a key (ADR 0005, ADR 0006).
		win = boardWindow(`${board.origin}/?c=${signin.mintCode(board.token)}`);
		win.on('close', (e) => {
			// Closing hides; the tray keeps the count and Quit is in its menu (rule 1).
			if (!quitting) (e.preventDefault(), win.hide());
		});
	} else {
		if (win.isMinimized()) win.restore();
		win.show();
	}
	win.focus();
}
function toggleWindow() {
	if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide();
	else showWindow();
}

function trayIcon() {
	const img = nativeImage.createFromPath(path.join(APP_DIR, 'public', 'icons', 'favicon-32.png'));
	return img.resize({ width: 16, height: 16 });
}
function trayMenu() {
	const login = app.getLoginItemSettings().openAtLogin;
	const svc = !service.supported ? 'Background service: not on this system' : service.installed() ? 'Background service: installed' : 'Background service: not installed';
	return Menu.buildFromTemplate([
		{ label: 'Open Kanbash', accelerator: HOTKEY, click: showWindow },
		{ label: `In Review: ${count}`, enabled: false },
		{ type: 'separator' },
		{ label: svc, enabled: false },
		...(service.supported && !service.installed()
			? [{ label: 'Install the background service…', click: () => installFromMenu() }]
			: []),
		{ label: 'Open at login', type: 'checkbox', checked: login, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, openAsHidden: true, args: ['--hidden'] }) },
		{ type: 'separator' },
		{ label: child ? 'Quit Kanbash (stops the board)' : 'Quit Kanbash (sessions keep running)', click: () => app.quit() },
	]);
}
function installFromMenu() {
	try {
		service.impl.install({ node: process.execPath, appDir: APP_DIR, runAsNode: true });
	} catch (e) {
		dialog.showErrorBox('Could not install the service', e.message);
	}
	refreshTray();
}
function refreshTray() {
	if (!tray) return;
	tray.setContextMenu(trayMenu());
	tray.setToolTip(count ? `Kanbash — ${count} in review` : 'Kanbash');
	if (process.platform === 'darwin') tray.setTitle(count ? String(count) : '');
	app.setBadgeCount(count);
}

// UX5: the three item types of the board's In Review panel.
const KIND = { question: 'Question', 'needs-input': 'Question', input: 'Question', blocked: 'Question', needs: 'Question', ask: 'Question', approval: 'Permission', contact: 'Permission', automation: 'Permission', result: 'Result' };
/** The In Review count for the tray and badge; a notification for each new item (name and kind only, rule 7). */
async function poll() {
	if (!board) return;
	try {
		const r = await fetch(board.origin + '/api/board', { headers: { 'X-Kanbash-Key': signKey() } });
		if (!r.ok) return;
		const items = (await r.json()).inbox || [];
		count = items.length;
		const ids = new Set(items.map((i) => i.id));
		if (seen && Notification.isSupported()) {
			for (const i of items) {
				if (seen.has(i.id)) continue;
				const n = new Notification({ title: i.name || 'Kanbash', body: KIND[i.kind] || 'In Review', silent: false });
				n.on('click', showWindow);
				n.show();
			}
		}
		seen = ids;
		refreshTray();
	} catch {}
}

app.setName('Kanbash');
if (!app.requestSingleInstanceLock()) app.quit();
else {
	app.on('second-instance', showWindow);
	app.on('window-all-closed', () => {}); // the tray stays
	app.on('activate', showWindow);
	app.on('before-quit', () => {
		quitting = true;
		if (child) child.kill();
	});
	app.on('will-quit', () => globalShortcut.unregisterAll());
	app.whenReady().then(async () => {
		if (process.platform === 'darwin' && app.dock) app.dock.setIcon(ICON);
		const p = await connect();
		if (!p) return app.quit();
		board = { origin: `http://127.0.0.1:${p.port}`, token: p.token, port: p.port };
		// Before ADR 0006 the app set the token as a cookie, which went to every 127.0.0.1 port: delete it.
		await session.defaultSession.cookies.remove(board.origin, 'cb_token').catch(() => {});
		// Only the notification permission, only for the board origin.
		session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => cb(perm === 'notifications' && new URL(details.requestingUrl || wc.getURL()).origin === board.origin));
		session.defaultSession.setPermissionCheckHandler((wc, perm, origin) => perm === 'notifications' && origin === board.origin);
		tray = new Tray(trayIcon());
		tray.on('click', () => (process.platform === 'darwin' ? tray.popUpContextMenu() : showWindow()));
		refreshTray();
		globalShortcut.register(HOTKEY, toggleWindow);
		if (!process.argv.includes('--hidden') && !app.getLoginItemSettings().wasOpenedAsHidden) showWindow();
		poll();
		setInterval(poll, POLL_MS);
		setInterval(renewPageKeys, RENEW_MS);
	});
}
