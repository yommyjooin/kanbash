// Colour theme (UX25): System, Light or Dark, kept per browser in localStorage cb_theme (like cb_lang).
// index.html loads this file in <head>, after the stylesheet: the first paint already has the chosen theme.
// Other scripts redraw on the `themechange` event: the office canvas, xterm panes and the setting's buttons.
'use strict';

const THEMES = ['system', 'light', 'dark'];
const darkOs = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : { matches: false, addEventListener() {} };

/** The stored setting; anything unknown reads as System. */
function themeSetting() {
	const v = localStorage.getItem('cb_theme');
	return THEMES.includes(v) ? v : 'system';
}

/** The <html data-theme> value for a setting. System sets none, so the OS media query in style.css decides. */
function themeAttr(setting) {
	return setting === 'light' || setting === 'dark' ? setting : null;
}

/** True when the page shows the dark tokens: Dark, or System on a dark OS. */
function isDark(setting = themeSetting(), osDark = darkOs.matches) {
	return setting === 'dark' || (setting === 'system' && osDark);
}

/** Puts the setting on the page: data-theme, the browser bar colour and the setting's buttons. */
function applyTheme() {
	const root = document.documentElement;
	const setting = themeSetting();
	const attr = themeAttr(setting);
	if (attr) root.setAttribute('data-theme', attr);
	else root.removeAttribute('data-theme');
	// The two media-matched tags are the no-script default; a chosen theme overrides both.
	const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
	if (bg) for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.setAttribute('content', bg);
	for (const b of document.querySelectorAll('[data-theme-choice]')) b.setAttribute('aria-pressed', String(b.dataset.themeChoice === setting));
}

/** Stores and applies a setting, then tells the other scripts. */
function setTheme(setting) {
	if (!THEMES.includes(setting)) return;
	localStorage.setItem('cb_theme', setting);
	applyTheme();
	window.dispatchEvent(new Event('themechange'));
}

darkOs.addEventListener('change', () => {
	if (themeSetting() !== 'system') return;
	applyTheme();
	window.dispatchEvent(new Event('themechange'));
});
applyTheme();
