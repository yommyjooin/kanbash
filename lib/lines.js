// Reads the complete lines of a growing file in fixed-size chunks (review CR-15). One Buffer for a whole transcript
// blocks the poll on a large file and fails past V8's string limit (~512 MB), which blanked the board.
'use strict';
const fs = require('fs');

const CHUNK = 8 << 20;

/**
 * Calls onLine(text) for every complete line in bytes [from, size) of file. A line still being written (no newline
 * yet) is left for the next call. Returns the offset after the last complete line passed on; a read error stops early
 * at that offset, so no line is passed twice.
 */
function readLines(file, from, size, onLine, chunk = CHUNK) {
	let offset = from;
	let pos = from;
	let carry = null; // bytes after the last newline: the start of a line that continues in the next chunk
	let fd;
	try {
		fd = fs.openSync(file, 'r');
	} catch {
		return from;
	}
	try {
		while (pos < size) {
			const buf = Buffer.alloc(Math.min(chunk, size - pos));
			const got = fs.readSync(fd, buf, 0, buf.length, pos);
			if (!got) break;
			pos += got;
			const all = carry ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
			const nl = all.lastIndexOf(10);
			if (nl < 0) {
				carry = all;
				continue;
			}
			// Split at a newline byte: a chunk edge can fall inside a multi-byte character, a newline byte cannot.
			for (const line of all.toString('utf8', 0, nl).split('\n')) onLine(line);
			offset = pos - (all.length - nl - 1);
			carry = all.subarray(nl + 1);
		}
	} catch {
		// keep the offset of the last complete chunk
	} finally {
		fs.closeSync(fd);
	}
	return offset;
}

module.exports = { readLines, CHUNK };
