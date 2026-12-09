// "Open in editor" (plan changes-view P4, design D3): runs the editor command from the board's settings with one
// folder as its last argument. No shell: the setting is split into words, the folder is one argument.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { ENV, IS_MAC, IS_WIN } = require('./platform');

const DEFAULT = 'code';
// macOS: an editor's CLI is often not installed (VS Code needs "Install 'code' command"); open its app instead.
const MAC_APPS = { code: 'Visual Studio Code', cursor: 'Cursor', subl: 'Sublime Text', zed: 'Zed', windsurf: 'Windsurf' };

/** Splits a command line into words; double or single quotes keep spaces inside one word. */
function words(cmd) {
	const out = [];
	for (const m of String(cmd || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

function onPath(bin) {
	if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
	// Windows: VS Code's bin folder holds an extensionless shell script beside code.cmd; the script cannot be spawned.
	const exts = IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
	for (const dir of ENV.PATH.split(path.delimiter))
		for (const x of exts) {
			const f = dir && path.join(dir, bin + x);
			if (f && fs.existsSync(f)) return f;
		}
	return null;
}

// Editors whose CLI takes a line: VS Code family as `-g file:line:col`, Zed and Sublime Text as `file:line:col`.
const GOTO_FLAG = ['code', 'code-insiders', 'cursor', 'windsurf', 'codium', 'vscodium'];
const GOTO_SUFFIX = ['zed', 'subl'];
// OS openers run a file with its default app (a printed .app or .command would run): never a link target (README rule 19).
const OPENERS = ['open', 'xdg-open', 'gio', 'gnome-open', 'kde-open', 'kde-open5', 'start', 'explorer', 'cmd', 'powershell', 'pwsh', 'rundll32'];

const binName = (bin) => path.basename(String(bin)).toLowerCase().replace(/\.(cmd|exe|bat)$/, '');

/** Whether the setting runs an OS opener (`open`, `xdg-open`, `start`) rather than an editor; `open -a App` is an editor. */
function isOpener(setting) {
	const [bin, ...args] = words(setting || DEFAULT);
	return !!bin && OPENERS.includes(binName(bin)) && !args.some((a) => a === '-a' || a === '-b');
}

/** The editor's arguments for one target: a file at a line goes the way that editor's CLI takes it. */
function targetArgs(bin, target, at) {
	if (!at || !at.line) return [target];
	const spot = `${target}:${at.line}${at.col ? `:${at.col}` : ''}`;
	if (GOTO_FLAG.includes(binName(bin))) return ['-g', spot];
	if (GOTO_SUFFIX.includes(binName(bin))) return [spot];
	return [target];
}

/** How the board would run the editor for a folder or file: [file, args], or null when nothing matches. */
function plan(setting, folder, at) {
	const [bin, ...args] = words(setting || DEFAULT);
	if (!bin) return null;
	const found = onPath(bin);
	const target = targetArgs(bin, folder, at);
	if (found && IS_WIN && /\.(cmd|bat)$/i.test(found)) {
		// cmd.exe parses its line again: quote every word and refuse characters it would act on (no injection via a folder).
		const all = [found, ...args, ...target];
		if (all.some((w) => /["&|<>^%!\r\n]/.test(w))) return null;
		return [process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `"${all.map((w) => `"${w}"`).join(' ')}"`], { windowsVerbatimArguments: true }];
	}
	if (found) return [found, [...args, ...target]];
	// macOS: a known CLI name, or the setting itself, as an app name ("Visual Studio Code", "Xcode").
	if (IS_MAC) return ['open', ['-a', MAC_APPS[bin] || String(setting).trim(), folder]];
	return null;
}

/** Opens a folder, or a file at { line, col }, in the editor. Resolves when the command started (macOS `open`: when it found the app). */
function open(setting, folder, at) {
	const p = plan(setting, folder, at);
	if (!p) return Promise.reject(Object.assign(new Error(`Editor not found: ${setting || DEFAULT}`), { code: 'editor-missing' }));
	return new Promise((resolve, reject) => {
		if (p[0] === 'open') {
			// `open` exits at once: code 1 when the app does not exist.
			return execFile('open', p[1], { env: ENV, timeout: 15000 }, (err, _out, stderr) =>
				err ? reject(Object.assign(new Error(String(stderr || err.message).trim()), { code: 'editor-missing' })) : resolve(),
			);
		}
		// An editor CLI may keep running (e.g. a wait flag): start it on its own, never wait for it.
		const child = spawn(p[0], p[1], { env: ENV, detached: true, stdio: 'ignore', windowsHide: true, ...(p[2] || {}) });
		child.on('error', (e) => reject(Object.assign(e, { code: 'editor-missing' })));
		child.on('spawn', () => {
			child.unref();
			resolve();
		});
	});
}

module.exports = { open, plan, words, isOpener, DEFAULT };
