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

/** What the agent's config says now: { command, args } of the kanbash server, or null. */
function current(agent) {
	try {
		if (agent === 'claude') {
			const j = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
			const s = j && j.mcpServers && j.mcpServers[NAME];
			return s ? { command: s.command || null, args: Array.isArray(s.args) ? s.args : [] } : null;
		}
		const text = fs.readFileSync(path.join(codex.CODEX_HOME, 'config.toml'), 'utf8');
		const block = new RegExp(`^\\[mcp_servers\\.(?:${NAME}|"${NAME}")\\]\\s*\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(text);
		if (!block) return null;
		const command = /^command\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(block[1]);
		const args = /^args\s*=\s*(\[[^\]]*\])/m.exec(block[1]);
		let list = [];
		try {
			list = args ? JSON.parse(args[1]) : [];
		} catch {}
		return { command: command ? JSON.parse(`"${command[1]}"`) : null, args: list };
	} catch {
		return null;
	}
}

const quote = (s) => (/^[\w./:@=+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
const binOf = (agent) => (agent === 'claude' ? (CLAUDE_FOUND ? CLAUDE_BIN : null) : codex.CODEX_BIN);

/** The state for Settings: { agent, cli, file, state: 'on' | 'off' | 'other', shell (the install command to copy) }. */
function plan(agent) {
	const now = current(agent);
	const want = serverCommand(agent);
	const ours = now && now.args.includes(SHIM) && now.args.includes(agent);
	return {
		agent,
		cli: !!binOf(agent),
		file: agent === 'claude' ? CLAUDE_JSON : path.join(codex.CODEX_HOME, 'config.toml'),
		state: !now ? 'off' : ours ? 'on' : 'other',
		configured: now,
		shell: [agent, ...cliArgs(agent, 'install')].map(quote).join(' '),
		tools: require('./mcp').TOOLS.map((t) => t.name),
		want,
	};
}

const runAgent = (agent, args) =>
	new Promise((resolve, reject) =>
		runCli(binOf(agent), args, { timeout: 30000 }, (err, out, errOut) => (err ? reject(Object.assign(new Error(String(errOut || out || err.message).trim().slice(0, 400)), { code: 'cli' })) : resolve())),
	);

/** Install (replacing an older kanbash entry) or remove, through the agent's own CLI. */
async function apply(agent, action) {
	if (!binOf(agent)) throw Object.assign(new Error(`${agent} CLI not found`), { code: 'no-cli' });
	if (action === 'remove' || current(agent)) await runAgent(agent, cliArgs(agent, 'remove')).catch((e) => (action === 'remove' ? Promise.reject(e) : null));
	if (action === 'install') await runAgent(agent, cliArgs(agent, 'install'));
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
