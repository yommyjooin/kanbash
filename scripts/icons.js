// Draws the app icons (plan multi-agent Phase 6a) as PNG with no dependency: zlib + a 4x4 supersampled rasteriser.
// The mark: kanban + bash: three short board columns above a terminal prompt `>_`, white on teal. Run: node scripts/icons.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'public', 'icons');
const BG = [13, 148, 136]; // teal #0d9488: not black (Gini, 2026-12-08), and apart from the status colours (blue, amber, green, red)
const FG = [255, 255, 255];

function crc32(buf) {
	let c = ~0;
	for (const b of buf) {
		c ^= b;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
	}
	return ~c >>> 0;
}
function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
	const raw = Buffer.alloc(size * (size * 4 + 1));
	for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const inRound = (x, y, x0, y0, x1, y1, r) => {
	if (x < x0 || x > x1 || y < y0 || y > y1) return false;
	const cx = Math.min(Math.max(x, x0 + r), x1 - r);
	const cy = Math.min(Math.max(y, y0 + r), y1 - r);
	return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

const segDist = (x, y, ax, ay, bx, by) => {
	const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
	return Math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay)));
};
/** The mark in a unit square: columns (tallest left) on top, `>` and `_` below. */
function inMark(u, v) {
	const w = 0.26;
	const gap = (1 - 3 * w) / 2;
	const heights = [0.46, 0.32, 0.2];
	for (let i = 0; i < 3; i++) {
		const x = i * (w + gap);
		if (inRound(u, v, x, 0, x + w, heights[i], 0.06)) return true;
	}
	const sw = 0.055; // stroke half-width
	if (segDist(u, v, 0.04, 0.6, 0.26, 0.78) <= sw || segDist(u, v, 0.26, 0.78, 0.04, 0.96) <= sw) return true;
	return inRound(u, v, 0.38, 0.9, 0.78, 1.0, 0.04);
}

/** maskable: background fills the square (the OS cuts the shape) and the mark stays inside the 80% safe zone. */
function draw(size, maskable) {
	const S = 4;
	const px = Buffer.alloc(size * size * 4);
	const scale = maskable ? 0.5 : 0.6; // mark area relative to the icon
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			let bg = 0;
			let fg = 0;
			for (let sy = 0; sy < S; sy++)
				for (let sx = 0; sx < S; sx++) {
					const u = (x + (sx + 0.5) / S) / size;
					const v = (y + (sy + 0.5) / S) / size;
					const inBg = maskable ? true : inRound(u, v, 0.04, 0.04, 0.96, 0.96, 0.2);
					if (!inBg) continue;
					bg++;
					const m0 = (1 - scale) / 2;
					const mu = (u - m0) / scale;
					const mv = (v - m0) / scale;
					if (inMark(mu, mv)) fg++;
				}
			const a = bg / (S * S);
			const f = bg ? fg / bg : 0;
			const i = (y * size + x) * 4;
			for (let k = 0; k < 3; k++) px[i + k] = Math.round(BG[k] * (1 - f) + FG[k] * f);
			px[i + 3] = Math.round(255 * a);
		}
	return png(size, px);
}

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size, maskable] of [
	['icon-192.png', 192, false],
	['icon-512.png', 512, false],
	['maskable-512.png', 512, true],
	['apple-touch-icon.png', 180, true], // iOS/macOS Safari round the corners themselves
	['favicon-32.png', 32, false],
]) {
	fs.writeFileSync(path.join(OUT, name), draw(size, maskable));
	console.log('wrote', name);
}
