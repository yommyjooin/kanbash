// "Connect messages" (plan multi-agent Phase 4, D1, D4): the board's MCP server in each agent's user config.
// The board only reads the config files. Writing is done by the agent's own CLI (`claude mcp add --scope user`,
// `codex mcp add`), run only when the user clicks, so the board never edits ~/.claude.json or config.toml itself.
// The command calls scripts/mcp-stdio.js and never contains a token (S4).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CLAUDE_JSON, findOnPath, runCli, CLAUDE_BIN, CLAUDE_FOUND } = require('./platform');
const codex = require('./providers/codex');

const NAME = 'kanbash';
const SHIM = path.join(__dirname, '..', 'scripts', 'mcp-stdio.js');
const DATA = process.env.CLAUDE_BOARD_DIR || path.join(os.homedir(), '.claude-board');
const DEFAULT_DATA = path.join(os.homedir(), '.claude-board');
const NODE = findOnPath(['node']);

/**
 * The server command as argv, and the env it needs. Node on PATH when there is one; else the desktop app's own
 * binary as plain Node (ADR 0002 rule 4). --dir only when the board does not use the default data folder: Codex
 * starts MCP servers with a short list of environment variables, so CLAUDE_BOARD_DIR would not reach the shim.
 */
function serverCommand(agent) {
	const runner = NODE || process.execPath;
	const env = !NODE && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
	const args = [SHIM, agent, ...(path.resolve(DATA) !== path.resolve(DEFAULT_DATA) ? ['--dir', DATA] : [])];
	return { command: runner, args, env };
}

/** The agent CLI arguments for install and remove. */
function cliArgs(agent, action) {
	const { command, args, env } = serverCommand(agent);
	const envFlags = Object.entries(env).flatMap(([k, v]) => [agent === 'claude' ? '-e' : '--env', `${k}=${v}`]);
	if (agent === 'claude') return action === 'install' ? ['mcp', 'add', '--scope', 'user', ...envFlags, NAME, '--', command, ...args] : ['mcp', 'remove', '--scope', 'user', NAME];
	return action === 'install' ? ['mcp', 'add', ...envFlags, NAME, '--', command, ...args] : ['mcp', 'remove', NAME];
}

/**
 * What the agent's config says now: { command, args, env } of the kanbash server, or null. Claude: the user scope in
 * ~/.claude.json (plain JSON). Codex: `codex mcp list --json`, the CLI's own reading of config.toml (review R10:
 * no hand-made TOML parser).
 */
async function current(agent) {
	if (agent === 'claude') {
		try {
			const j = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
			const s = j && j.mcpServers && j.mcpServers[NAME];
			return s ? { command: s.command || null, args: Array.isArray(s.args) ? s.args : [], env: s.env || {} } : null;
		} catch {
			return null;
		}
	}
	if (!codex.CODEX_BIN) return null;
	const out = await new Promise((resolve) => runCli(codex.CODEX_BIN, ['mcp', 'list', '--json'], { timeout: 15000 }, (err, o) => resolve(err ? null : o)));
	try {
		const s = JSON.parse(out).find((x) => x && x.name === NAME);
		const t = s && s.transport;
		return t ? { command: t.command || null, args: Array.isArray(t.args) ? t.args : [], env: t.env || {} } : null;
	} catch {
		return null;
	}
}

const quote = (s) => (/^[\w./:@=+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
const binOf = (agent) => (agent === 'claude' ? (CLAUDE_FOUND ? CLAUDE_BIN : null) : codex.CODEX_BIN);

/** The state for Settings: { agent, cli, file, state: 'on' | 'off' | 'other', shell (the install command to copy) }. */
async function plan(agent) {
	const now = await current(agent);
	const ours = now && now.args.includes(SHIM) && now.args.includes(agent);
	return {
		agent,
		cli: !!binOf(agent),
		file: agent === 'claude' ? CLAUDE_JSON : path.join(codex.CODEX_HOME, 'config.toml'),
		state: !now ? 'off' : ours ? 'on' : 'other',
		configured: now,
		shell: [agent, ...cliArgs(agent, 'install')].map(quote).join(' '),
		tools: require('./mcp').TOOLS.map((t) => t.name),
	};
}

const runAgent = (agent, args) =>
	new Promise((resolve, reject) =>
		runCli(binOf(agent), args, { timeout: 30000 }, (err, out, errOut) => (err ? reject(Object.assign(new Error(String(errOut || out || err.message).trim().slice(0, 400)), { code: 'cli' })) : resolve())),
	);

/**
 * Install or remove, through the agent's own CLI (review R9: never leave the user with neither entry).
 * - Codex: `mcp add` replaces an entry in one step.
 * - Claude: `mcp add` refuses an existing name, so the old entry is removed first and put back when the add fails.
 */
async function apply(agent, action) {
	if (!binOf(agent)) throw Object.assign(new Error(`${agent} CLI not found`), { code: 'no-cli' });
	if (action === 'remove') {
		await runAgent(agent, cliArgs(agent, 'remove'));
		return plan(agent);
	}
	const old = agent === 'claude' ? await current(agent) : null;
	if (old) await runAgent(agent, cliArgs(agent, 'remove'));
	try {
		await runAgent(agent, cliArgs(agent, 'install'));
	} catch (e) {
		if (!old || !old.command) throw e;
		const env = Object.entries(old.env || {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
		const back = await runAgent(agent, ['mcp', 'add', '--scope', 'user', ...env, NAME, '--', old.command, ...old.args]).then(
			() => 'The previous kanbash entry was put back.',
			() => 'The previous kanbash entry could not be put back: add it again by hand.',
		);
		throw Object.assign(new Error(`${e.message}\n${back}`), { code: 'cli' });
	}
	return plan(agent);
}

/** `-c` overrides that give a hosted Codex task the server without touching config.toml (Phase 4). */
function codexOverrides() {
	const { command, args, env } = serverCommand('codex');
	const toml = (v) => JSON.stringify(v); // a JSON string or array of strings is valid TOML
	const out = ['-c', `mcp_servers.${NAME}.command=${toml(command)}`, '-c', `mcp_servers.${NAME}.args=${toml(args)}`];
	for (const [k, v] of Object.entries(env)) out.push('-c', `mcp_servers.${NAME}.env.${k}=${toml(v)}`);
	return out;
}

module.exports = { NAME, SHIM, plan, apply, current, cliArgs, serverCommand, codexOverrides };
