// The board's HTTP route table (CR-40), by domain; server.js dispatches through it. The /pty WebSocket is not here:
// it is the `upgrade` handler in server.js.
// Each module exports (ctx) => [route, ...]; ctx is the one object that carries the board's state and helpers.
'use strict';
const MODULES = [
	require('./signin'),
	require('./agent'),
	require('./static'),
	require('./board'),
	require('./settings'),
	require('./repos'),
	require('./worktrees'),
	require('./hosting'),
	require('./agents'),
	require('./templates'),
	require('./automations'),
	require('./messages'),
	require('./changes'),
	require('./remove'),
	require('./cards'),
	require('./open'),
];

/** The route table for this board, in the order the dispatcher tries it. */
const table = (ctx) => MODULES.flatMap((m) => m(ctx));

/** Every route's method and path, without a board: a stand-in ctx whose members do nothing. */
function inventory() {
	const none = new Proxy({}, { get: () => () => {} });
	return table(none).map(({ method, path }) => ({ method: [].concat(method).join('|'), path: path instanceof RegExp ? path.source : path }));
}

module.exports = { table, inventory };
