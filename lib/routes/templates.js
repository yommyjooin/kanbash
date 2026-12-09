// Task templates (decision U18). The first read seeds the built-ins in the caller's language (?lang=ko|en).
'use strict';
const templates = require('../templates');

const ONE = /^\/api\/templates\/(?<id>[^/]+)$/;

module.exports = ({ send, readBody, decode, notFound, store }) => {
	const list = (lang) => store.load().templates || store.setTemplates(() => templates.seed(lang));
	// A built-in the user never edited follows the UI language; an edited one is the user's text and stays as written.
	const shown = (lang) => (x) => (x.builtIn && !x.edited ? { ...templates.builtIn(x.id, lang), automation: x.automation || null } : x);
	/** The template the path names: { id, cur, lang }, or null after a 404. Any method on the path seeds the list first. */
	function named({ res, url, params }) {
		const lang = url.searchParams.get('lang');
		const id = decode(params.id);
		const cur = list(lang).find((x) => x.id === id);
		if (!cur) return send(res, 404, { error: 'unknown template', code: 'no-template' }), null;
		return { id, cur, lang };
	}
	return [
		{ method: 'GET', path: '/api/templates', handler: ({ res, url }) => send(res, 200, { templates: list(url.searchParams.get('lang')).map(shown(url.searchParams.get('lang'))) }) },
		{
			method: 'POST',
			path: '/api/templates',
			async handler({ req, res, url }) {
				list(url.searchParams.get('lang'));
				const c = templates.clean(await readBody(req));
				if (c.error) return send(res, 400, { error: c.error, code: 'bad-template' });
				const t = { id: templates.newId(), builtIn: false, automation: null, ...c.value };
				store.setTemplates((l) => [...l, t]);
				return send(res, 201, t);
			},
		},
		{
			method: 'PUT',
			path: ONE,
			async handler(r) {
				const n = named(r);
				if (!n) return;
				const { id, cur } = n;
				const c = templates.clean(await readBody(r.req));
				if (c.error) return send(r.res, 400, { error: c.error, code: 'bad-template' });
				const t = { ...cur, ...c.value, ...(cur.builtIn ? { edited: true } : {}) };
				store.setTemplates((l) => l.map((x) => (x.id === id ? t : x)));
				return send(r.res, 200, t);
			},
		},
		{
			method: 'DELETE',
			path: ONE,
			handler(r) {
				const n = named(r);
				if (!n) return;
				const { id, cur } = n;
				if (cur.builtIn) return send(r.res, 400, { error: 'A built-in template cannot be deleted; reset it instead', code: 'built-in' });
				store.setTemplates((l) => l.filter((x) => x.id !== id));
				return send(r.res, 200, { ok: true });
			},
		},
		{
			method: 'POST',
			path: /^\/api\/templates\/(?<id>[^/]+)\/reset$/,
			handler(r) {
				const n = named(r);
				if (!n) return;
				const { id, cur, lang } = n;
				if (!cur.builtIn) return send(r.res, 400, { error: 'Only a built-in template can be reset', code: 'not-built-in' });
				const t = { ...templates.builtIn(id, lang), automation: cur.automation };
				store.setTemplates((l) => l.map((x) => (x.id === id ? t : x)));
				return send(r.res, 200, t);
			},
		},
		{
			// Any other method on a template path: 404 for an unknown template, else "not found", as before the table.
			method: '*',
			path: /^\/api\/templates\/(?<id>[^/]+)(?:\/reset)?$/,
			// Reads without seeding: a request that changes nothing writes nothing (CR-58).
			handler: ({ res, url, params }) => {
				const id = decode(params.id);
				const all = store.load().templates || templates.seed(url.searchParams.get('lang'));
				return all.some((x) => x.id === id) ? notFound(res) : send(res, 404, { error: 'unknown template', code: 'no-template' });
			},
		},
	];
};
