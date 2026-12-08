// `npm run worktrees` (plan multi-agent Phase 2a): lists every worktree of the known repositories with its state.
// `npm run worktrees -- --clean` removes the safe ones (merged into the base, nothing uncommitted, no large ignored
// files). Works with the board stopped. Claude's worktrees are listed but removed only through `claude rm` (W10).
// Options: --repo <folder> (one repository instead of all known ones), --clean.
'use strict';
const path = require('path');
const wt = require('../lib/worktrees');
const { repoInfo } = require('../lib/repos');
const { tildify } = require('../lib/platform');

const args = process.argv.slice(2);
const clean = args.includes('--clean');
const i = args.indexOf('--repo');
const repos = i >= 0 ? [path.resolve(args[i + 1] || '.')] : repoInfo().repos.map((r) => r.path);

(async () => {
	let removed = 0;
	let shown = 0;
	for (const r of repos) {
		let list;
		try {
			list = await wt.list(r);
		} catch (e) {
			if (i >= 0) console.error(`${tildify(r)}: ${e.message}`);
			continue;
		}
		const others = list.filter((w) => !w.main);
		if (!others.length) continue;
		console.log(`\n${tildify(list[0].path)}  (base: ${list[0].base || 'none'})`);
		for (const w of others) {
			shown++;
			let note = w.reason || '';
			if (clean && w.safe && w.kind !== 'claude') {
				try {
					await wt.remove(r, w.path);
					removed++;
					note = 'removed';
				} catch (e) {
					note = e.code === 'ignored' ? `kept: ignored files would go too (${e.ignored.map((x) => x.path).slice(0, 3).join(', ')})` : `kept: ${e.message}`;
				}
			} else if (w.kind === 'claude') note += note ? ' · remove with claude rm' : 'remove with claude rm';
			console.log(`  ${w.state.padEnd(9)} ${w.kind.padEnd(6)} ${tildify(w.path)}${w.branch ? ` [${w.branch}]` : ''}${note ? ` — ${note}` : ''}`);
		}
	}
	if (!shown) console.log('No worktrees besides the main checkouts.');
	if (clean) console.log(`\nRemoved ${removed}. Branches are kept.`);
	else if (shown) console.log('\nRemove the safe ones: npm run worktrees -- --clean');
})().catch((e) => {
	console.error(e.message);
	process.exitCode = 1;
});
