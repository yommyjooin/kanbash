// The route table (CR-40): server.js finds the route of every HTTP request here, then checks its caller and calls it.
'use strict';

/**
 * A route: { method, path, handler, auth?, keyInQuery?, notAllowed?, when? }.
 * - method: 'GET', a list of methods, or '*' (any method).
 * - path: an exact string, or a regex; its named groups become `params`, raw (the handler decodes them).
 * - auth: 'open' skips the sign-in key and the same-origin check; the handler checks its own caller. Default: the key.
 * - keyInQuery: the key may come in the `k` query (an EventSource cannot set a header).
 * - notAllowed: the 405 body for any other method on this path. Without it, another method is "not found".
 * - when(req, url): the route matches only when this is true.
 * handler({ req, res, url, params }) answers the request.
 */
const takes0 = (route, method) => route.method === '*' || route.method === method || (Array.isArray(route.method) && route.method.includes(method));
// HEAD is GET without a body (Node drops the body for HEAD), except a stream, which would stay open (CR-59).
const takes = (route, method) => takes0(route, method) || (method === 'HEAD' && !route.keyInQuery && takes0(route, 'GET'));
function paramsOf(route, pathname) {
	if (typeof route.path === 'string') return route.path === pathname ? {} : null;
	const m = route.path.exec(pathname);
	return m ? { ...m.groups } : null;
}
/** The first route in table order that takes this request: { route, params }, or null. */
function match(table, req, url) {
	for (const route of table) {
		if (!takes(route, req.method)) continue;
		const params = paramsOf(route, url.pathname);
		if (params && (!route.when || route.when(req, url))) return { route, params };
	}
	return null;
}
/** A route on this path that answers other methods with 405, or null. */
const strictOn = (table, pathname) => table.find((r) => r.notAllowed && paramsOf(r, pathname)) || null;

module.exports = { match, strictOn };
