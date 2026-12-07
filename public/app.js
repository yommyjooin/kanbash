// Claude Board client: polls /api/board, renders the kanban, and drives one xterm per open drawer.
'use strict';

const COLUMNS = [
	{ id: 'backlog', label: '대기' },
	{ id: 'working', label: '진행 중' },
	{ id: 'needs', label: '내 확인 필요' },
	{ id: 'idle', label: '유휴 (열린 세션)' },
	{ id: 'done', label: '완료 · 중단' },
];
const NEEDS_LABEL = { needs: '세션이 요청', question: '질문 대기', 'needs-input': '입력 필요', blocked: '막힘' };
const POLL_MS = 4000;

const $ = (s) => document.querySelector(s);
const esc = (s) =>
	String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (p) => String(p || '').replace(/^\/Users\/[^/]+/, '~');

let board = { cards: [], edges: [], inbox: [] };
let selected = null;
let selectedJob = null;
let activeTab = 'terminal';
let seenInbox = null;
let notifyOn = localStorage.getItem('cb_notify') === '1';

function ago(iso) {
	if (!iso) return '';
	const s = (Date.now() - new Date(iso).getTime()) / 1000;
	if (s < 60) return '방금';
	if (s < 3600) return `${Math.floor(s / 60)}분 전`;
	if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
	return `${Math.floor(s / 86400)}일 전`;
}

async function api(path, opts = {}) {
	const res = await fetch(path, {
		...opts,
		headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
		body: opts.body ? JSON.stringify(opts.body) : undefined,
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

// ---------- board ----------
async function refresh() {
	try {
		board = await api('/api/board');
		$('#errorBar').hidden = !board.error;
		$('#errorBar').textContent = board.error ? `세션 목록을 읽지 못했습니다: ${board.error}` : '';
	} catch (e) {
		$('#errorBar').hidden = false;
		$('#errorBar').textContent = `보드 서버에 연결할 수 없습니다: ${e.message}`;
		return;
	}
	$('#updated').textContent = `갱신 ${new Date(board.at).toLocaleTimeString()}`;
	renderBoard();
	renderInbox();
	if (!$('#comms').hidden) renderComms();
	if (selected) {
		let c = cardByKey(selected);
		// A started backlog card reappears under its session id: follow it by job id.
		if (!c && selectedJob) c = cardByKey(selectedJob);
		if (c) {
			selected = c.key;
			selectedJob = c.jobId || selectedJob;
			renderDrawerHead(c);
		}
	}
	fillCwdList();
}

function cardByKey(key) {
	return board.cards.find((c) => c.key === key || (c.jobId && c.jobId === key));
}

function visibleCards() {
	const q = $('#filter').value.trim().toLowerCase();
	const showArchived = $('#showArchived').checked;
	return board.cards.filter((c) => {
		if (c.archived && !showArchived) return false;
		if (!q) return true;
		return [c.name, c.cwd, c.branch, c.jobId, c.intent].some((v) => String(v || '').toLowerCase().includes(q));
	});
}

function renderBoard() {
	const cards = visibleCards();
	const el = $('#board');
	const scroll = [...el.querySelectorAll('.column-body')].map((b) => b.scrollTop);
	el.innerHTML = COLUMNS.map((col) => {
		const list = cards
			.filter((c) => c.column === col.id)
			.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
		return `<div class="column ${col.id}">
			<div class="column-head">${esc(col.label)} <span class="badge ${col.id === 'needs' && list.length ? 'hot' : ''}">${list.length}</span></div>
			<div class="column-body">${list.map(cardHtml).join('') || '<div class="empty">없음</div>'}</div>
		</div>`;
	}).join('');
	el.querySelectorAll('.column-body').forEach((b, i) => (b.scrollTop = scroll[i] || 0));
	$('#counts').innerHTML = `<span class="chip working">진행 ${cards.filter((c) => c.column === 'working').length}</span>
		<span class="chip needs">확인 필요 ${cards.filter((c) => c.column === 'needs').length}</span>`;
}

function stateChip(c) {
	if (c.failed) return '<span class="chip failed">실패</span>';
	const map = { working: ['working', '진행 중'], needs: ['needs', '확인 필요'], done: ['done', '완료'], idle: ['', '유휴'], backlog: ['', '대기'] };
	const [cls, label] = map[c.column] || ['', c.state || ''];
	return `<span class="chip ${cls}">${esc(c.state === 'starting' ? '시작 중' : label)}</span>`;
}

function cardHtml(c) {
	const kind = c.kind === 'background' ? 'bg' : c.kind === 'interactive' ? 'interactive' : 'board';
	const pct = c.progress ? Math.round((100 * c.progress.done) / c.progress.total) : null;
	const comm = [];
	if (c.subagents.total) comm.push(`🤖 ${c.subagents.running ? c.subagents.running + '/' : ''}${c.subagents.total}`);
	if (c.messages.subagent) comm.push(`↔ ${c.messages.subagent}`);
	if (c.messages.session) comm.push(`⇄ 세션 ${c.messages.session}`);
	const doing = (c.spec && c.spec.doing) || c.lastPrompt || c.intent;
	return `<div class="card ${c.key === selected ? 'selected' : ''} ${c.archived ? 'archived' : ''}" data-key="${esc(c.key)}">
		<div class="card-name">${esc(c.title || c.name)}</div>
		<div class="card-meta">${stateChip(c)}<span class="chip">${kind}</span>${c.live === false && c.kind !== 'board' ? '<span>종료됨</span>' : ''}
			<span title="${esc(c.cwd)}">${esc(short(c.cwd).split('/').slice(-2).join('/'))}</span>${c.branch && c.branch !== 'HEAD' ? `<span class="mono">${esc(c.branch)}</span>` : ''}</div>
		${pct !== null ? `<div class="progress" title="태스크 ${c.progress.done}/${c.progress.total}"><div style="width:${pct}%"></div></div><div class="card-meta">태스크 ${c.progress.done}/${c.progress.total}</div>` : ''}
		${c.needs.length ? `<div class="card-needs">${esc(c.needs[0].text)}</div>` : ''}
		${c.result && !c.needs.length ? `<div class="card-result">${esc(c.result)}</div>` : ''}
		${!c.needs.length && !c.result && doing ? `<div class="card-text">${esc(doing)}</div>` : ''}
		<div class="card-meta">${comm.map((x) => `<span>${esc(x)}</span>`).join('')}<span class="spacer"></span><span>${esc(ago(c.updatedAt))}</span></div>
	</div>`;
}

$('#board').addEventListener('click', (e) => {
	const card = e.target.closest('.card');
	if (card) openDrawer(card.dataset.key);
});
$('#filter').addEventListener('input', renderBoard);
$('#showArchived').addEventListener('change', renderBoard);

// ---------- drawer ----------
function openDrawer(key, tab) {
	const c = cardByKey(key);
	if (!c) return;
	const changed = selected !== c.key;
	selected = c.key;
	selectedJob = c.jobId;
	$('#drawer').hidden = false;
	renderBoard();
	renderDrawerHead(c);
	if (changed) {
		closeTerminal();
		showTab(tab || 'terminal');
		autoConnect(c);
	} else if (tab) showTab(tab);
}

function closeDrawer() {
	closeTerminal();
	selected = null;
	$('#drawer').hidden = true;
	renderBoard();
}
$('#dClose').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
	if (e.key !== 'Escape' || (term && document.activeElement && document.activeElement.closest('#term'))) return;
	for (const id of ['newModal', 'comms', 'inbox']) if (!$('#' + id).hidden) return ($('#' + id).hidden = true);
	if (!$('#drawer').hidden) closeDrawer();
});

function renderDrawerHead(c) {
	$('#dTitle').textContent = c.title || c.name;
	$('#dSub').textContent = [c.jobId && `job ${c.jobId}`, c.sessionId && `session ${c.sessionId.slice(0, 8)}`, short(c.cwd), c.branch, c.model]
		.filter(Boolean)
		.join(' · ');
	const acts = [];
	if (c.jobId && c.live && c.kind === 'background') acts.push(`<button class="btn danger" data-act="stop">세션 중지</button>`);
	if (c.kind === 'board' && !c.jobId) acts.push(`<button class="btn danger" data-act="delete">삭제</button>`);
	acts.push(`<button class="btn" data-act="${c.archived ? 'unarchive' : 'archive'}">${c.archived ? '보관 해제' : '보관'}</button>`);
	$('#dActions').innerHTML = acts.join('');
	renderTermBar(c);
}

$('#dActions').addEventListener('click', async (e) => {
	const act = e.target.dataset.act;
	const c = cardByKey(selected);
	if (!act || !c) return;
	try {
		if (act === 'stop') {
			if (!confirm(`"${c.name}" 세션을 중지할까요? 진행 중인 작업이 멈춥니다.`)) return;
			const r = await api(`/api/cards/${encodeURIComponent(c.key)}/stop`, { method: 'POST' });
			alertLine(r.output || '중지했습니다.');
		} else if (act === 'delete') {
			if (!confirm('이 대기 카드를 삭제할까요?')) return;
			await api(`/api/cards/${encodeURIComponent(c.key)}`, { method: 'DELETE' });
			closeDrawer();
		} else {
			await api(`/api/cards/${encodeURIComponent(c.key)}/${act}`, { method: 'POST' });
		}
	} catch (err) {
		alertLine(err.message);
	}
	refresh();
});

function alertLine(text) {
	$('#termBar').insertAdjacentHTML('beforeend', `<span class="notice">${esc(text)}</span>`);
}

$('#dTabs').addEventListener('click', (e) => {
	if (e.target.dataset.tab) showTab(e.target.dataset.tab);
});
function showTab(tab) {
	activeTab = tab;
	$('#dTabs')
		.querySelectorAll('button')
		.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
	for (const t of ['terminal', 'overview', 'spec', 'agents', 'timeline']) $('#tab-' + t).hidden = t !== tab;
	const c = cardByKey(selected);
	if (!c) return;
	if (tab === 'terminal') setTimeout(fitTerm, 0);
	if (tab === 'overview') renderOverview(c);
	if (tab === 'spec') renderSpec(c);
	if (tab === 'agents' || tab === 'timeline') renderDetail(c, tab);
}

// ---------- terminal ----------
let term = null;
let fit = null;
let ws = null;

function terminalOptions(c) {
	// What "continue here" means depends on where the session lives.
	if (c.kind === 'board') return c.jobId ? { mode: null, note: '세션을 시작하는 중입니다…' } : { mode: 'start', label: '세션 시작', auto: false };
	if (c.kind === 'background' && c.jobId) return { mode: 'attach', label: '다시 연결', auto: true };
	if (c.kind === 'interactive' && c.live)
		return {
			mode: 'resume',
			label: '복사본으로 이어가기',
			auto: false,
			note: `이 세션은 다른 터미널 창(pid ${c.pid})에서 실행 중입니다. 그 창의 화면은 가져올 수 없으므로, 여기서 이어가면 같은 대화의 복사본 세션이 백그라운드로 생깁니다.`,
		};
	return { mode: 'resume', label: '이어가기', auto: true };
}

function renderTermBar(c) {
	const o = terminalOptions(c);
	const connected = ws && ws.readyState === 1;
	const parts = [];
	if (o.mode) parts.push(`<button class="btn ${connected ? '' : 'primary'}" data-term="${o.mode}">${esc(connected ? '다시 연결' : o.label)}</button>`);
	parts.push(`<button class="btn" data-term="shell">이 폴더에서 셸 열기</button>`);
	if (c.jobId) parts.push(`<span class="muted small mono">claude attach ${esc(c.jobId)}</span>`);
	parts.push('<span class="spacer"></span><span class="muted small">← 에이전트 목록 · Ctrl+Z 분리 (세션은 계속 실행)</span>');
	if (o.note) parts.unshift(`<span class="notice">${esc(o.note)}</span>`);
	$('#termBar').innerHTML = parts.join('');
}
$('#termBar').addEventListener('click', (e) => {
	const mode = e.target.dataset.term;
	const c = cardByKey(selected);
	if (mode && c) connect(c, mode);
});

function autoConnect(c) {
	const o = terminalOptions(c);
	if (o.auto) connect(c, o.mode);
	else overlay(o.note ? `${o.note}` : '터미널이 연결되지 않았습니다.', o.mode ? o.label : null, o.mode);
}

function ensureTerm() {
	if (term) return;
	term = new Terminal({
		fontFamily: 'ui-monospace, "SF Mono", Menlo, "D2Coding", "Apple SD Gothic Neo", monospace',
		fontSize: 13,
		cursorBlink: true,
		allowProposedApi: true,
		scrollback: 5000,
		theme: { background: '#0f0f10' },
	});
	fit = new FitAddon.FitAddon();
	term.loadAddon(fit);
	term.open($('#term'));
	term.onData((d) => ws && ws.readyState === 1 && ws.send(JSON.stringify({ type: 'in', data: d })));
	term.onResize(({ cols, rows }) => ws && ws.readyState === 1 && ws.send(JSON.stringify({ type: 'resize', cols, rows })));
	new ResizeObserver(fitTerm).observe($('.term-wrap'));
}
function fitTerm() {
	if (fit && !$('#tab-terminal').hidden) {
		try {
			fit.fit();
		} catch {}
	}
}

function overlay(text, buttonLabel, mode) {
	const el = $('#termOverlay');
	if (!text) return (el.hidden = true);
	el.hidden = false;
	el.innerHTML = `<div>${esc(text)}</div>${buttonLabel ? `<button class="btn" data-mode="${esc(mode)}">${esc(buttonLabel)}</button>` : ''}`;
}
$('#termOverlay').addEventListener('click', (e) => {
	const c = cardByKey(selected);
	if (e.target.dataset.mode && c) connect(c, e.target.dataset.mode);
});

function closeTerminal() {
	if (ws) {
		ws.onclose = null;
		ws.close();
		ws = null;
	}
	if (term) term.reset();
}

function connect(c, mode) {
	closeTerminal();
	ensureTerm();
	showTab('terminal');
	fitTerm();
	overlay(null);
	const q = new URLSearchParams({ mode, key: c.key, cols: term.cols, rows: term.rows });
	if (mode === 'shell') q.set('cwd', c.cwd || '');
	const sock = new WebSocket(`ws://${location.host}/pty?${q}`);
	ws = sock;
	sock.onopen = () => {
		renderTermBar(c);
		term.focus();
	};
	sock.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.type === 'out') term.write(msg.data);
		else if (msg.type === 'exit') term.write(`\r\n\x1b[2m[연결 종료 · exit ${msg.code}]\x1b[0m\r\n`);
	};
	sock.onclose = () => {
		if (ws !== sock) return;
		ws = null;
		const cur = cardByKey(selected) || c;
		const o = terminalOptions(cur);
		overlay('터미널 연결이 끊겼습니다. 백그라운드 세션은 계속 실행 중입니다.', o.mode ? '다시 연결' : null, o.mode);
		renderTermBar(cur);
		if (mode === 'start') setTimeout(refresh, 1500);
	};
}

// ---------- overview ----------
function list(items) {
	return items && items.length ? `<ul class="clean">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<div class="muted">—</div>';
}
function copyable(text) {
	return `<span class="copy mono" data-copy="${esc(text)}" title="클릭해서 복사">${esc(text)}</span>`;
}
document.addEventListener('click', (e) => {
	const t = e.target.closest('[data-copy]');
	if (t) navigator.clipboard.writeText(t.dataset.copy).then(() => (t.title = '복사됨'));
});

function renderOverview(c) {
	const s = c.spec || {};
	const how = [];
	if (s.verify && s.verify.length) how.push(...s.verify.map((v) => `<li>${esc(v)}</li>`));
	for (const l of c.links || []) how.push(`<li><a href="${esc(l)}" target="_blank" rel="noopener">${esc(l)}</a></li>`);
	if (c.jobId) how.push(`<li>${copyable('claude attach ' + c.jobId)} · ${copyable('claude logs ' + c.jobId)}</li>`);
	if (c.sessionId) how.push(`<li>${copyable(`cd ${short(c.cwd)} && claude --resume ${c.sessionId}`)}</li>`);
	if (c.transcript) how.push(`<li>트랜스크립트 ${copyable(short(c.transcript))}</li>`);
	$('#tab-overview').innerHTML = `
		${c.needs.length ? `<div class="sec"><h3>내 확인이 필요한 것</h3>${c.needs.map((n) => `<div class="card-needs" style="-webkit-line-clamp:unset">${esc(NEEDS_LABEL[n.kind] || n.kind)} · ${esc(n.text)}</div>`).join('<br>')}</div>` : ''}
		${c.result ? `<div class="sec"><h3>결과</h3><div class="card-result" style="-webkit-line-clamp:unset">${esc(c.result)}</div></div>` : ''}
		${c.failed ? `<div class="sec"><h3>실패</h3><div class="chip failed">${esc(c.failed)}</div></div>` : ''}
		<div class="sec"><h3>지금 하는 일</h3><div>${esc(s.doing || c.detail || c.lastPrompt || '—')}</div></div>
		<div class="sec"><h3>진행</h3>${
			c.tasks && c.tasks.length
				? `<div class="progress" style="margin-bottom:8px"><div style="width:${Math.round((100 * c.progress.done) / c.progress.total)}%"></div></div>
				<table class="list"><tr><th>#</th><th>태스크</th><th>상태</th></tr>${c.tasks.map((t) => `<tr><td>${esc(t.id)}</td><td>${esc(t.subject)}</td><td>${esc(t.status)}</td></tr>`).join('')}</table>`
				: '<div class="muted">이 세션은 태스크 목록을 쓰지 않습니다. 타임라인과 마지막 메시지로 진행을 확인하세요.</div>'
		}</div>
		<div class="sec"><h3>확인 방법</h3><ul class="clean">${how.join('') || '<li class="muted">—</li>'}</ul></div>
		<div class="sec"><h3>처음 요청</h3><pre>${esc(c.intent || '—')}</pre></div>
		<div class="sec"><h3>마지막 응답</h3><pre>${esc(c.lastText || '—')}</pre></div>
		<div class="sec"><h3>세션 정보</h3><div class="kv">
			<div>종류</div><div>${esc(c.kind)}${c.live ? ' · 실행 중' : ' · 프로세스 없음'}</div>
			<div>상태</div><div>${esc([c.state, c.status].filter(Boolean).join(' / ') || '—')}</div>
			<div>시작</div><div>${esc(c.startedAt ? new Date(c.startedAt).toLocaleString() : '—')}</div>
			<div>마지막 변경</div><div>${esc(c.updatedAt ? new Date(c.updatedAt).toLocaleString() : '—')}</div>
			<div>폴더</div><div class="mono">${esc(short(c.cwd))}</div>
		</div></div>`;
}

// ---------- spec ----------
const SPEC_FIELDS = [
	['goal', '목표', 3],
	['doing', '지금 하는 일', 2],
	['dos', '해야 할 일 (한 줄에 하나)', 5],
	['donts', '하지 말아야 할 일', 5],
	['done', '완료 조건', 5],
	['verify', '확인 방법', 4],
];
function renderSpec(c, draft) {
	const s = draft || c.spec || {};
	const val = (k) => (Array.isArray(s[k]) ? s[k].join('\n') : s[k] || '');
	$('#tab-spec').innerHTML = `
		<div class="row" style="margin-bottom:12px">
			${c.kind !== 'board' ? '<button class="btn" id="specDraft">트랜스크립트로 초안 작성 (haiku)</button>' : ''}
			<span class="muted small" id="specMsg">${c.spec ? '' : draft ? '초안입니다. 고친 뒤 저장하세요.' : '아직 이 세션의 스펙이 없습니다.'}</span>
			<span class="spacer"></span>
			<button class="btn primary" id="specSave">저장</button>
		</div>
		<form id="specForm">${SPEC_FIELDS.map(([k, label, rows]) => `<label>${label}<textarea name="${k}" rows="${rows}">${esc(val(k))}</textarea></label>`).join('')}</form>`;
	$('#specSave').onclick = async () => {
		const body = Object.fromEntries(new FormData($('#specForm')));
		try {
			await api(`/api/cards/${encodeURIComponent(c.jobId || c.key)}/spec`, { method: 'PUT', body });
			$('#specMsg').textContent = '저장했습니다.';
			refresh();
		} catch (e) {
			$('#specMsg').textContent = e.message;
		}
	};
	const d = $('#specDraft');
	if (d)
		d.onclick = async () => {
			d.disabled = true;
			$('#specMsg').textContent = '요약하는 중… (최대 1분)';
			try {
				renderSpec(c, await api(`/api/cards/${encodeURIComponent(c.key)}/draft-spec`, { method: 'POST' }));
			} catch (e) {
				$('#specMsg').textContent = `초안 작성 실패: ${e.message}`;
				d.disabled = false;
			}
		};
}

// ---------- agents & timeline ----------
async function renderDetail(c, tab) {
	const el = $('#tab-' + tab);
	if (c.kind === 'board') return (el.innerHTML = '<div class="muted">세션이 시작되면 표시됩니다.</div>');
	el.innerHTML = '<div class="muted">불러오는 중…</div>';
	let d;
	try {
		d = await api(`/api/cards/${encodeURIComponent(c.key)}/detail`);
	} catch (e) {
		return (el.innerHTML = `<div class="form-error">${esc(e.message)}</div>`);
	}
	if (tab === 'timeline') {
		el.innerHTML = d.timeline.length
			? `<table class="list"><tr><th>시각</th><th>상태</th><th>내용</th></tr>${d.timeline
					.slice()
					.reverse()
					.map((t) => `<tr><td class="mono">${esc(new Date(t.at).toLocaleString())}</td><td>${esc(t.state)}</td><td>${esc(t.detail)}</td></tr>`)
					.join('')}</table>`
			: '<div class="muted">타임라인은 백그라운드 세션에만 있습니다. 개요 탭의 마지막 응답을 보세요.</div>';
		return;
	}
	const peers = d.messageList.filter((m) => m.scope === 'session');
	el.innerHTML = `
		<div class="sec"><h3>세션 간 통신 (${peers.length})</h3>${
			peers.length
				? `<table class="list"><tr><th>방향</th><th>상대 세션</th><th>요약</th><th>시각</th></tr>${peers.map(msgRow).join('')}</table>`
				: '<div class="muted">이 세션은 다른 세션과 메시지를 주고받지 않았습니다.</div>'
		}</div>
		<div class="sec"><h3>서브에이전트 (${d.subagentList.length})</h3>${
			d.subagentList.length
				? `<table class="list"><tr><th>타입</th><th>설명</th><th>모델</th><th>상태</th><th>시각</th></tr>${d.subagentList
						.map(
							(a) =>
								`<tr><td>${esc(a.type)}</td><td>${esc(a.description)}</td><td>${esc(a.model || '')}</td><td>${a.finished ? '<span class="chip done">완료</span>' : '<span class="chip working">실행 중</span>'}</td><td class="mono">${esc(ago(a.at))}</td></tr>`,
						)
						.join('')}</table>`
				: '<div class="muted">서브에이전트가 없습니다.</div>'
		}</div>
		<div class="sec"><h3>세션 내 에이전트 메시지 (${d.messageList.length - peers.length})</h3>${
			d.messageList.length - peers.length
				? `<table class="list"><tr><th>방향</th><th>상대</th><th>요약</th><th>시각</th></tr>${d.messageList
						.filter((m) => m.scope !== 'session')
						.map(msgRow)
						.join('')}</table>`
				: '<div class="muted">없음</div>'
		}</div>`;
}
function msgRow(m) {
	return `<tr><td>${m.dir === 'out' ? '보냄 →' : '← 받음'}</td><td class="mono">${esc(m.peer)}</td><td>${esc(m.summary)}</td><td class="mono">${esc(ago(m.at))}</td></tr>`;
}

// ---------- inbox ----------
function renderInbox() {
	const items = board.inbox || [];
	const badge = $('#inboxCount');
	badge.textContent = items.length;
	badge.classList.toggle('hot', items.length > 0);
	document.title = items.length ? `(${items.length}) Claude Board` : 'Claude Board';
	const ids = new Set(items.map((i) => i.id));
	if (seenInbox && notifyOn && 'Notification' in window && Notification.permission === 'granted') {
		for (const i of items)
			if (!seenInbox.has(i.id)) {
				const n = new Notification(`확인 필요 · ${i.name}`, { body: i.text.slice(0, 180), tag: i.id });
				n.onclick = () => {
					window.focus();
					openDrawer(i.key);
				};
			}
	}
	seenInbox = ids;
	$('#inboxList').innerHTML =
		items
			.map(
				(i) => `<div class="inbox-item">
			<div class="row"><span class="chip needs">${esc(NEEDS_LABEL[i.kind] || i.kind)}</span><b>${esc(i.name)}</b><span class="spacer"></span><span class="muted small">${esc(ago(i.at))}</span></div>
			<div class="muted small mono">${esc(short(i.cwd))}</div>
			<div class="text">${esc(i.text)}</div>
			<div class="row"><button class="btn primary small" data-open="${esc(i.key)}">터미널에서 답하기</button><button class="btn small" data-dismiss="${esc(i.id)}">처리 완료</button></div>
		</div>`,
			)
			.join('') || '<div class="empty">처리할 알림이 없습니다.</div>';
	$('#btnNotify').textContent = notifyOn ? '브라우저 알림 끄기' : '브라우저 알림 켜기';
}
$('#inboxList').addEventListener('click', async (e) => {
	if (e.target.dataset.open) {
		$('#inbox').hidden = true;
		openDrawer(e.target.dataset.open, 'terminal');
	} else if (e.target.dataset.dismiss) {
		await api(`/api/inbox/${encodeURIComponent(e.target.dataset.dismiss)}/dismiss`, { method: 'POST' });
		refresh();
	}
});
$('#btnInbox').addEventListener('click', () => {
	$('#comms').hidden = true;
	$('#inbox').hidden = !$('#inbox').hidden;
});
$('#btnNotify').addEventListener('click', async () => {
	if (!notifyOn && 'Notification' in window && Notification.permission !== 'granted') await Notification.requestPermission();
	notifyOn = !notifyOn && Notification.permission === 'granted';
	localStorage.setItem('cb_notify', notifyOn ? '1' : '0');
	renderInbox();
});

// ---------- comms ----------
function renderComms() {
	const cards = board.cards.filter((c) => c.kind !== 'board' && (c.subagents.total || c.messages.subagent || c.messages.session));
	const edges = board.edges || [];
	$('#commsBody').innerHTML = `
		<div class="sec"><h3>세션 ↔ 세션 (${edges.length})</h3>${
			edges.length
				? `<table class="list"><tr><th>보낸 세션</th><th></th><th>받은 세션</th><th>요약</th><th>시각</th></tr>${edges
						.slice()
						.sort((a, b) => String(b.at).localeCompare(String(a.at)))
						.map(
							(e) =>
								`<tr><td><a href="#" data-goto="${esc(e.from)}">${esc(e.fromName)}</a></td><td>→</td><td><a href="#" data-goto="${esc(e.to)}">${esc(e.toName)}</a></td><td>${esc(e.summary)}</td><td class="mono">${esc(ago(e.at))}</td></tr>`,
						)
						.join('')}</table>`
				: '<div class="muted">지금 보이는 세션들 사이에 오간 메시지가 없습니다. 세션이 SendMessage로 다른 세션 이름을 부르거나 다른 세션의 메시지를 받으면 여기에 나타납니다.</div>'
		}</div>
		<div class="sec"><h3>세션 안의 에이전트 ↔ 에이전트</h3>${
			cards.length
				? `<table class="list"><tr><th>세션</th><th>상태</th><th>서브에이전트 (실행 중/전체)</th><th>세션 내 메시지</th><th>세션 간 메시지</th></tr>${cards
						.sort((a, b) => b.subagents.running - a.subagents.running || String(b.updatedAt).localeCompare(String(a.updatedAt)))
						.map(
							(c) =>
								`<tr><td><a href="#" data-goto="${esc(c.key)}" data-tab="agents">${esc(c.title || c.name)}</a></td><td>${stateChip(c)}</td><td>${c.subagents.running}/${c.subagents.total}</td><td>${c.messages.subagent}</td><td>${c.messages.session}</td></tr>`,
						)
						.join('')}</table>`
				: '<div class="muted">없음</div>'
		}</div>`;
}
$('#btnComms').addEventListener('click', () => {
	$('#inbox').hidden = true;
	$('#comms').hidden = !$('#comms').hidden;
	if (!$('#comms').hidden) renderComms();
});
$('#commsBody').addEventListener('click', (e) => {
	const a = e.target.closest('[data-goto]');
	if (!a) return;
	e.preventDefault();
	if (!cardByKey(a.dataset.goto)) return;
	$('#comms').hidden = true;
	openDrawer(a.dataset.goto, a.dataset.tab || 'terminal');
});

// ---------- new task ----------
function fillCwdList() {
	const dirs = [...new Set(board.cards.map((c) => short(c.cwd)).filter(Boolean))].sort();
	$('#cwdList').innerHTML = dirs.map((d) => `<option value="${esc(d)}"></option>`).join('');
}
$('#btnNew').addEventListener('click', () => {
	$('#newModal').hidden = false;
	$('#newError').textContent = '';
	$('#newForm').title.focus();
});
$('#newForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const startNow = e.submitter && e.submitter.value === 'start';
	const body = Object.fromEntries(new FormData(e.target));
	try {
		const card = await api('/api/cards', { method: 'POST', body });
		e.target.reset();
		$('#newModal').hidden = true;
		await refresh();
		openDrawer('card:' + card.id, 'terminal');
		if (startNow) connect(cardByKey('card:' + card.id), 'start');
	} catch (err) {
		$('#newError').textContent = err.message;
	}
});

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => ($('#' + b.dataset.close).hidden = true)));

refresh();
setInterval(refresh, POLL_MS);
