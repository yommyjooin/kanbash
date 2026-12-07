// Claude Board client: polls /api/board, renders the kanban, and runs a VS Code-style split terminal panel.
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

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) =>
	String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (p) => String(p || '').replace(/^\/Users\/[^/]+/, '~');
const store = {
	get: (k, d) => {
		try {
			return JSON.parse(localStorage.getItem(k)) ?? d;
		} catch {
			return d;
		}
	},
	set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

let board = { cards: [], edges: [], inbox: [] };
let detailKey = null;
let detailJob = null;
let activeTab = 'overview';
let subFilter = 'all';
let highlightTool = null;
let seenInbox = null;
let notifyOn = store.get('cb_notify', false);
let repos = [];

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

// =====================================================================================
// Board
// =====================================================================================
let firstLoad = true;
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
	rekeyPanes();
	renderBoard();
	renderInbox();
	updatePaneHeads();
	if (!$('#comms').hidden) renderComms();
	if (detailKey) {
		const c = cardByKey(detailKey) || (detailJob && cardByKey(detailJob));
		if (c) {
			detailKey = c.key;
			detailJob = c.jobId || detailJob;
			renderDrawerHead(c);
		}
	}
	if (firstLoad) {
		firstLoad = false;
		restoreLayout();
	}
}

function cardByKey(key) {
	return key ? board.cards.find((c) => c.key === key || (c.jobId && c.jobId === key)) : null;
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
	const openKeys = new Set([...panes.values()].map((p) => p.key).filter(Boolean));
	el.innerHTML = COLUMNS.map((col) => {
		const list = cards
			.filter((c) => c.column === col.id)
			.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
		const body = $('#groupRepo').checked ? groupedHtml(list, openKeys) : list.map((c) => cardHtml(c, openKeys.has(c.key))).join('');
		return `<div class="column ${col.id}">
			<div class="column-head">${esc(col.label)} <span class="badge ${col.id === 'needs' && list.length ? 'hot' : ''}">${list.length}</span></div>
			<div class="column-body">${body || '<div class="empty">없음</div>'}</div>
		</div>`;
	}).join('');
	el.querySelectorAll('.column-body').forEach((b, i) => (b.scrollTop = scroll[i] || 0));
	$('#counts').innerHTML = `<span class="chip working">진행 ${cards.filter((c) => c.column === 'working').length}</span>
		<span class="chip needs">확인 필요 ${cards.filter((c) => c.column === 'needs').length}</span>`;
}

// Worktree sessions count under their original repository.
function groupedHtml(list, openKeys) {
	const groups = new Map();
	for (const c of list) {
		const k = c.repoName || short(c.cwd);
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(c);
	}
	return [...groups]
		.map(
			([name, cards]) => `<div class="repo-group"><div class="repo-head" title="${esc(short(cards[0].repo || cards[0].cwd))}">${esc(name)} · ${cards.length}</div>
			${cards.map((c) => cardHtml(c, openKeys.has(c.key))).join('')}</div>`,
		)
		.join('');
}

function since(iso) {
	if (!iso) return '';
	const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
	return m < 1 ? '방금 시작' : m < 60 ? `${m}분째` : `${Math.floor(m / 60)}시간 ${m % 60}분째`;
}
const SUB_LABEL = { running: '실행 중', done: '완료', failed: '실패', stopped: '중지됨', stale: '응답 없음' };

function subsHtml(c) {
	const s = c.subagents;
	if (!s || !s.total) return '';
	const rows = s.active
		.map(
			(a) => `<div class="sub-row" data-sub="${esc(c.key)}" data-tool="${esc(a.toolUseId)}" title="${esc(a.type)} · ${esc(a.description)}${a.worktree ? ' · 워크트리' : ''} — 클릭하면 상세">
			<span class="dot ${a.status}"></span><span class="type">${esc(a.type)}</span><span class="desc">${a.worktree ? '⑂ ' : ''}${esc(a.description)}</span>
			<span class="time">${a.status === 'running' ? esc(since(a.startedAt)) : esc(SUB_LABEL[a.status])}</span></div>`,
		)
		.join('');
	const parts = [];
	if (s.running) parts.push(`<span class="run">실행 ${s.running}</span>`);
	if (s.failed) parts.push(`<span class="fail">실패 ${s.failed}</span>`);
	if (s.stopped) parts.push(`<span>중지 ${s.stopped}</span>`);
	parts.push(`<span>완료 ${s.done}</span>`);
	return `<div class="subs">${rows}<div class="sub-sum sub-row" data-sub="${esc(c.key)}" title="서브에이전트 전체 보기" style="grid-template-columns:auto 1fr"><span>🤖 서브에이전트 ${s.total}</span><span style="display:flex;gap:8px;justify-content:flex-end">${parts.join('')}</span></div></div>`;
}

function stateChip(c) {
	if (!c) return '';
	if (c.failed) return '<span class="chip failed">실패</span>';
	const map = { working: ['working', '진행 중'], needs: ['needs', '확인 필요'], done: ['done', '완료'], idle: ['', '유휴'], backlog: ['', '대기'] };
	const [cls, label] = map[c.column] || ['', c.state || ''];
	return `<span class="chip ${cls}">${esc(c.state === 'starting' ? '시작 중' : label)}</span>`;
}

function cardHtml(c, inPane) {
	const kind = c.kind === 'background' ? 'bg' : c.kind === 'interactive' ? 'interactive' : 'board';
	const pct = c.progress ? Math.round((100 * c.progress.done) / c.progress.total) : null;
	const comm = [];
	if (c.messages.subagent) comm.push(`↔ ${c.messages.subagent}`);
	if (c.messages.session) comm.push(`⇄ 세션 ${c.messages.session}`);
	const doing = (c.spec && c.spec.doing) || c.lastPrompt || c.intent;
	return `<div class="card ${c.key === detailKey ? 'selected' : ''} ${c.archived ? 'archived' : ''} ${inPane ? 'open-in-pane' : ''}" data-key="${esc(c.key)}" draggable="true" title="클릭: 터미널 열기 · 끌어서 패널에 놓기: 원하는 쪽에 분할">
		<div class="card-top"><div class="card-name">${esc(c.title || c.name)}</div><button class="info" data-info="${esc(c.key)}" title="상세 · 스펙 · 통신">ⓘ</button></div>
		<div class="card-meta">${stateChip(c)}<span class="chip">${kind}</span>${c.worktree ? `<span class="chip wt" title="워크트리 ${esc(short(c.worktree.path))} · 원래 저장소 ${esc(short(c.repo))}">⑂ ${esc(c.worktree.name)}</span>` : ''}${c.live === false && c.kind !== 'board' ? '<span>종료됨</span>' : ''}
			<span title="${esc(c.cwd)}">${esc(short(c.cwd).split('/').slice(-2).join('/'))}</span>${c.branch && c.branch !== 'HEAD' ? `<span class="mono">${esc(c.branch)}</span>` : ''}</div>
		${pct !== null ? `<div class="progress" title="태스크 ${c.progress.done}/${c.progress.total}"><div style="width:${pct}%"></div></div><div class="card-meta">태스크 ${c.progress.done}/${c.progress.total}</div>` : ''}
		${c.needs.length ? `<div class="card-needs">${esc(c.needs[0].text)}</div>` : ''}
		${c.result && !c.needs.length ? `<div class="card-result">${esc(c.result)}</div>` : ''}
		${!c.needs.length && !c.result && doing ? `<div class="card-text">${esc(doing)}</div>` : ''}
		${subsHtml(c)}
		<div class="card-meta">${comm.map((x) => `<span title="${x.startsWith('↔') ? '세션 안 에이전트 메시지' : '다른 세션과 주고받은 메시지'}">${esc(x)}</span>`).join('')}<span class="spacer"></span><span>${esc(ago(c.updatedAt))}</span></div>
	</div>`;
}

$('#board').addEventListener('click', (e) => {
	const sub = e.target.closest('[data-sub]');
	if (sub) {
		highlightTool = sub.dataset.tool || null;
		subFilter = 'all';
		return openDetails(sub.dataset.sub, 'agents');
	}
	const info = e.target.closest('[data-info]');
	if (info) return openDetails(info.dataset.info);
	const card = e.target.closest('.card');
	if (card) openCardPane(card.dataset.key);
});
$('#board').addEventListener('dragstart', (e) => {
	const card = e.target.closest('.card');
	if (!card) return;
	e.dataTransfer.setData('text/x-card-key', card.dataset.key);
	e.dataTransfer.effectAllowed = 'copy';
	showPanel(true);
});
$('#filter').addEventListener('input', renderBoard);
$('#showArchived').addEventListener('change', renderBoard);
$('#groupRepo').checked = store.get('cb_group', false);
$('#groupRepo').addEventListener('change', () => {
	store.set('cb_group', $('#groupRepo').checked);
	renderBoard();
});

// =====================================================================================
// Details drawer (covers the board only)
// =====================================================================================
function openDetails(key, tab) {
	const c = cardByKey(key);
	if (!c) return;
	detailKey = c.key;
	detailJob = c.jobId;
	$('#drawer').hidden = false;
	renderBoard();
	renderDrawerHead(c);
	showTab(tab || activeTab);
}
function closeDetails() {
	detailKey = null;
	$('#drawer').hidden = true;
	renderBoard();
}
$('#dClose').addEventListener('click', closeDetails);

function renderDrawerHead(c) {
	$('#dTitle').textContent = c.title || c.name;
	$('#dSub').textContent = [c.jobId && `job ${c.jobId}`, c.sessionId && `session ${c.sessionId.slice(0, 8)}`, short(c.cwd), c.branch, c.model]
		.filter(Boolean)
		.join(' · ');
	const acts = [`<button class="btn primary" data-act="terminal">터미널 열기</button>`];
	if (c.kind !== 'board') acts.push(`<button class="btn" data-act="converse" title="이 세션이 다른 세션에 메시지를 보내게 합니다">다른 세션에 말 걸기</button>`);
	if (c.jobId && c.live && c.kind === 'background') acts.push(`<button class="btn danger" data-act="stop">세션 중지</button>`);
	if (c.kind === 'board' && !c.jobId) acts.push(`<button class="btn danger" data-act="delete">삭제</button>`);
	acts.push(
		`<button class="btn" data-act="${c.archived ? 'unarchive' : 'archive'}" title="보드와 알림함에서만 숨깁니다. 세션은 그대로 실행되고, '보관함 포함'을 켜면 다시 보입니다.">${c.archived ? '보관 해제' : '보관'}</button>`,
	);
	$('#dActions').innerHTML = acts.join('');
}

$('#dActions').addEventListener('click', async (e) => {
	const act = e.target.dataset.act;
	const c = cardByKey(detailKey);
	if (!act || !c) return;
	try {
		if (act === 'terminal') return openCardPane(c.key);
		if (act === 'converse') return openConverse(c.key);
		if (act === 'stop') {
			if (!confirm(`"${c.name}" 세션을 중지할까요? 진행 중인 작업이 멈춥니다.`)) return;
			const r = await api(`/api/cards/${encodeURIComponent(c.key)}/stop`, { method: 'POST' });
			toast(r.output || '중지했습니다.');
		} else if (act === 'delete') {
			if (!confirm('이 대기 카드를 삭제할까요?')) return;
			await api(`/api/cards/${encodeURIComponent(c.key)}`, { method: 'DELETE' });
			closeDetails();
		} else {
			await api(`/api/cards/${encodeURIComponent(c.key)}/${act}`, { method: 'POST' });
			toast(act === 'archive' ? '보관했습니다. 세션은 계속 실행됩니다.' : '보관을 해제했습니다.');
		}
	} catch (err) {
		toast(err.message);
	}
	refresh();
});

function toast(text) {
	const el = document.createElement('div');
	el.className = 'toast';
	el.textContent = text;
	document.body.appendChild(el);
	setTimeout(() => el.remove(), 4000);
}

$('#dTabs').addEventListener('click', (e) => {
	if (e.target.dataset.tab) showTab(e.target.dataset.tab);
});
function showTab(tab) {
	activeTab = tab;
	$('#dTabs')
		.querySelectorAll('button')
		.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
	for (const t of ['overview', 'spec', 'agents', 'timeline']) $('#tab-' + t).hidden = t !== tab;
	const c = cardByKey(detailKey);
	if (!c) return;
	if (tab === 'overview') renderOverview(c);
	if (tab === 'spec') renderSpec(c);
	if (tab === 'agents' || tab === 'timeline') renderDetail(c, tab);
}

function list(items) {
	return items && items.length ? `<ul class="clean">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<div class="muted">—</div>';
}
function copyable(text) {
	return `<span class="copy mono" data-copy="${esc(text)}" title="클릭해서 복사">${esc(text)}</span>`;
}
document.addEventListener('click', (e) => {
	const t = e.target.closest('[data-copy]');
	if (t) navigator.clipboard.writeText(t.dataset.copy).then(() => toast('복사했습니다.'));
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
		${c.needs.length ? `<div class="sec"><h3>내 확인이 필요한 것</h3>${c.needs.map((n) => `<div class="card-needs" style="-webkit-line-clamp:unset;max-height:none">${esc(NEEDS_LABEL[n.kind] || n.kind)} · ${esc(n.text)}</div>`).join('<br>')}</div>` : ''}
		${c.result ? `<div class="sec"><h3>결과</h3><div class="card-result" style="-webkit-line-clamp:unset;max-height:none">${esc(c.result)}</div></div>` : ''}
		${c.failed ? `<div class="sec"><h3>실패</h3><div class="chip failed">${esc(c.failed)}</div></div>` : ''}
		<div class="sec"><h3>지금 하는 일</h3><div>${esc(s.doing || c.detail || c.lastPrompt || '—')}</div></div>
		<div class="sec"><h3>진행</h3>${
			c.tasks && c.tasks.length
				? `<div class="progress" style="margin-bottom:8px"><div style="width:${Math.round((100 * c.progress.done) / c.progress.total)}%"></div></div>
				<table class="list"><tr><th>#</th><th>태스크</th><th>상태</th></tr>${c.tasks.map((t) => `<tr><td>${esc(t.id)}</td><td>${esc(t.subject)}</td><td>${esc(t.status)}</td></tr>`).join('')}</table>`
				: '<div class="muted">이 세션은 태스크 목록을 쓰지 않습니다. 타임라인과 마지막 응답으로 진행을 확인하세요.</div>'
		}</div>
		<div class="sec"><h3>해야 할 일 · 완료 조건</h3>${
			c.spec
				? `<div class="kv"><div>해야 할 일</div><div>${list(s.dos)}</div><div>하지 말아야 할 일</div><div>${list(s.donts)}</div><div>완료 조건</div><div>${list(s.done)}</div></div>`
				: '<div class="muted">아직 없습니다. "해야 할 일 · 완료 조건" 탭에서 트랜스크립트로 초안을 만들 수 있습니다.</div>'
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
	['doing', '지금 하는 일 (보드 표시용 · 세션에는 보내지 않음)', 2],
	['dos', '해야 할 일 (한 줄에 하나)', 5],
	['donts', '하지 말아야 할 일', 5],
	['done', '완료 조건', 5],
	['verify', '확인 방법', 4],
];

// Same split as lib/spec.js specUpdateMessage: the lead is typed (the user's own words), the card is pasted.
const UPDATE_LEAD =
	'Board update: treat the pasted task card below as the current contract for this session. Confirm in one or two lines what changes in your plan, then continue.';
function specBody(s) {
	const sec = (t, a) => (a && a.length ? `## ${t}\n${a.map((x) => `- ${x}`).join('\n')}\n` : '');
	return [s.goal ? s.goal + '\n' : '', sec('Do', s.dos), sec("Don't", s.donts), sec('Done when', s.done), sec('How the user will verify', s.verify)]
		.filter(Boolean)
		.join('\n');
}
function specMessage(s) {
	return `${UPDATE_LEAD}\n\n${specBody(s)}`;
}
function formSpec() {
	const f = Object.fromEntries(new FormData($('#specForm')));
	const lines = (v) =>
		String(v || '')
			.split('\n')
			.map((x) => x.replace(/^\s*[-*]\s*/, '').trim())
			.filter(Boolean);
	return { goal: f.goal.trim(), doing: f.doing.trim(), dos: lines(f.dos), donts: lines(f.donts), done: lines(f.done), verify: lines(f.verify) };
}

function deliveryOf(c) {
	// Where an edited spec can go. The answer to "what happens when I edit a running session's card".
	if (c.kind === 'board' && !c.jobId) return { kind: 'start', note: '이 카드는 아직 시작 전입니다. 시작할 때 이 내용이 첫 지시로 들어갑니다.' };
	if (c.jobId)
		return {
			kind: 'type',
			note: '"저장"은 보드에만 기록하고 세션은 모릅니다. "저장하고 세션에 전달"을 누르면 바뀐 기준이 세션 입력창에 메시지로 들어갑니다 (작업 중이면 다음 차례로 대기).',
		};
	if (c.live)
		return { kind: 'copy', note: `이 세션은 다른 터미널 창(pid ${c.pid})에서 실행 중이라 보드가 입력할 수 없습니다. 저장 후 "전달 문구 복사"로 그 창에 붙여넣으세요.` };
	return { kind: 'copy', note: '종료된 세션입니다. 저장은 보드에만 기록됩니다. 이어갈 때 "전달 문구 복사"로 붙여넣으세요.' };
}

function renderSpec(c, draft) {
	const s = draft || c.spec || {};
	const val = (k) => (Array.isArray(s[k]) ? s[k].join('\n') : s[k] || '');
	const d = deliveryOf(c);
	$('#tab-spec').innerHTML = `
		<div class="notice" style="margin-bottom:10px">${esc(d.note)}</div>
		<div class="row" style="margin-bottom:12px">
			${c.kind !== 'board' ? '<button class="btn" id="specDraft">트랜스크립트로 초안 작성 (haiku)</button>' : ''}
			<span class="muted small" id="specMsg">${draft ? '초안입니다. 고친 뒤 저장하세요.' : c.spec ? '' : '아직 이 세션의 스펙이 없습니다.'}</span>
			<span class="spacer"></span>
			<button class="btn" id="specSave">저장</button>
			${d.kind === 'type' ? '<button class="btn primary" id="specSend">저장하고 세션에 전달</button>' : ''}
			${d.kind === 'copy' ? '<button class="btn" id="specCopy">전달 문구 복사</button>' : ''}
		</div>
		<form id="specForm">${SPEC_FIELDS.map(([k, label, rows]) => `<label>${label}<textarea name="${k}" rows="${rows}">${esc(val(k))}</textarea></label>`).join('')}</form>`;
	const save = async () => {
		await api(`/api/cards/${encodeURIComponent(c.jobId || c.key)}/spec`, { method: 'PUT', body: formSpec() });
		refresh();
	};
	$('#specSave').onclick = () =>
		save().then(
			() => ($('#specMsg').textContent = '보드에 저장했습니다. 세션에는 전달되지 않았습니다.'),
			(e) => ($('#specMsg').textContent = e.message),
		);
	if ($('#specSend'))
		$('#specSend').onclick = async () => {
			try {
				await save();
				$('#specMsg').textContent = '세션에 전달하는 중…';
				const pane = [...panes.values()].find((p) => p.key === c.key && p.ws && p.ws.readyState === 1);
				if (pane) {
					// Visible path: type into the pane that is already attached.
					pane.ws.send(JSON.stringify({ type: 'in', data: `${UPDATE_LEAD}\x1b\r\x1b[200~${specBody(formSpec())}\x1b[201~` }));
					setTimeout(() => pane.ws && pane.ws.send(JSON.stringify({ type: 'in', data: '\r' })), 400);
					focusPane(pane.id);
				} else await api(`/api/cards/${encodeURIComponent(c.key)}/send`, { method: 'POST' });
				$('#specMsg').textContent = '저장하고 세션에 전달했습니다.';
			} catch (e) {
				$('#specMsg').textContent = `전달 실패: ${e.message}`;
			}
		};
	if ($('#specCopy'))
		$('#specCopy').onclick = async () => {
			await save().catch(() => {});
			await navigator.clipboard.writeText(specMessage(formSpec()));
			$('#specMsg').textContent = '저장하고 전달 문구를 복사했습니다.';
		};
	const dr = $('#specDraft');
	if (dr)
		dr.onclick = async () => {
			dr.disabled = true;
			$('#specMsg').textContent = '요약하는 중… (최대 1분)';
			try {
				renderSpec(c, await api(`/api/cards/${encodeURIComponent(c.key)}/draft-spec`, { method: 'POST' }));
			} catch (e) {
				$('#specMsg').textContent = `초안 작성 실패: ${e.message}`;
				dr.disabled = false;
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
	const subs = d.subagentList;
	const counts = Object.fromEntries(['running', 'failed', 'stopped', 'stale', 'done'].map((k) => [k, subs.filter((a) => a.status === k).length]));
	const shown = subs.filter((a) => subFilter === 'all' || a.status === subFilter || (subFilter === 'stopped' && a.status === 'stale'));
	const chip = (k, label, n) => `<span class="chip ${subFilter === k ? 'on' : ''}" data-filter="${k}">${label} ${n}</span>`;
	const dur = (a) => {
		const end = a.endedAt || (a.status === 'running' ? new Date().toISOString() : a.lastActivity);
		if (!a.startedAt || !end) return '';
		const m = Math.round((Date.parse(end) - Date.parse(a.startedAt)) / 60000);
		return m < 1 ? '1분 미만' : `${m}분`;
	};
	el.innerHTML = `
		<div class="sec"><h3>서브에이전트</h3>
		<div class="filter-chips">${chip('all', '전체', subs.length)}${chip('running', '실행 중', counts.running)}${chip('failed', '실패', counts.failed)}${chip('stopped', '중지·응답 없음', counts.stopped + counts.stale)}${chip('done', '완료', counts.done)}</div>
		${
			shown.length
				? `<table class="list"><tr><th></th><th>타입</th><th>설명</th><th>모델</th><th>위치</th><th>시작</th><th>걸린 시간</th></tr>${shown
						.map(
							(a) => `<tr class="sub-main ${a.toolUseId === highlightTool ? 'highlight' : ''}" data-tool="${esc(a.toolUseId)}" title="클릭하면 마지막 응답을 펼칩니다">
								<td><span class="dot ${a.status}" title="${esc(SUB_LABEL[a.status])}"></span></td><td>${esc(a.type)}${a.background ? ' <span class="muted small">bg</span>' : ''}</td>
								<td>${esc(a.description)}${a.status === 'failed' || a.status === 'stopped' || a.status === 'stale' ? ` <span class="chip ${a.status === 'failed' ? 'failed' : ''}">${esc(SUB_LABEL[a.status])}</span>` : ''}</td>
								<td>${esc(a.model || '')}</td>
								<td>${a.worktree ? `<span class="chip wt" title="${esc(short(a.cwd))}">⑂ 워크트리</span>` : a.cwd && a.cwd !== c.cwd ? `<span class="mono small" title="세션과 다른 폴더에서 실행">${esc(short(a.cwd))}</span>` : '<span class="muted">세션 폴더</span>'}${a.branch && a.branch !== c.branch ? ` <span class="mono small">${esc(a.branch)}</span>` : ''}</td>
								<td class="mono">${esc(ago(a.startedAt || a.lastActivity))}</td><td class="mono">${esc(dur(a))}</td></tr>
							<tr class="sub-more" data-more="${esc(a.toolUseId)}" ${a.toolUseId === highlightTool ? '' : 'hidden'}><td></td><td colspan="6">${a.summary ? `<div class="muted small">${esc(a.summary)}</div>` : ''}${a.error ? `<div class="card-needs" style="-webkit-line-clamp:unset;max-height:none;background:var(--failed-bg);color:var(--failed)">실패 이유: ${esc(a.error)}</div>` : ''}${a.lastText || !a.error ? `<pre class="pre">${esc(a.lastText || '마지막 응답 기록이 없습니다.')}</pre>` : ''}</td></tr>`,
						)
						.join('')}</table>`
				: '<div class="muted">해당하는 서브에이전트가 없습니다.</div>'
		}</div>
		<div class="sec"><h3>세션 간 통신 (${peers.length})</h3>${
			peers.length
				? `<table class="list"><tr><th>방향</th><th>상대 세션</th><th>요약</th><th>시각</th></tr>${peers.map(msgRow).join('')}</table>`
				: '<div class="muted">이 세션은 다른 세션과 메시지를 주고받지 않았습니다.</div>'
		}<div style="margin-top:8px"><button class="btn small" data-converse="${esc(c.key)}">다른 세션에 말 걸기</button></div></div>
		<div class="sec"><h3>세션 내 에이전트 메시지 (${d.messageList.length - peers.length})</h3>${
			d.messageList.length - peers.length
				? `<table class="list"><tr><th>방향</th><th>상대</th><th>요약</th><th>시각</th></tr>${d.messageList
						.filter((m) => m.scope !== 'session')
						.map(msgRow)
						.join('')}</table>`
				: '<div class="muted">없음</div>'
		}</div>`;
	el.onclick = (e) => {
		const f = e.target.closest('[data-filter]');
		if (f) {
			subFilter = f.dataset.filter;
			return renderDetail(c, 'agents');
		}
		const row = e.target.closest('tr.sub-main');
		if (row) {
			const more = el.querySelector(`tr[data-more="${CSS.escape(row.dataset.tool)}"]`);
			if (more) more.hidden = !more.hidden;
		}
	};
	const hl = el.querySelector('tr.highlight');
	if (hl) hl.scrollIntoView({ block: 'center' });
	highlightTool = null;
}
function msgRow(m) {
	return `<tr><td>${m.dir === 'out' ? '보냄 →' : '← 받음'}</td><td class="mono">${esc(m.peer)}</td><td title="${esc(m.text || '')}">${esc(m.text || m.summary)}</td><td class="mono">${esc(ago(m.at))}</td></tr>`;
}

// =====================================================================================
// Terminal panel: a split tree of panes. node = {t:'pane', id} | {t:'split', dir:'row'|'col', r, a, b}
// =====================================================================================
const panes = new Map();
let layout = null;
let focusedId = null;
let maxedId = null;
let paneSeq = 0;
const panel = Object.assign({ size: 45, dock: 'bottom', max: false, shown: false }, store.get('cb_panel', {}));

function terminalOptions(c) {
	if (!c) return { mode: null, note: '이 카드는 더 이상 목록에 없습니다.' };
	if (c.kind === 'board')
		return c.jobId
			? { mode: null, note: '세션을 시작하는 중입니다…' }
			: { mode: 'start', label: '세션 시작', auto: false, note: '이 카드는 아직 시작 전입니다. 시작하면 스펙이 첫 지시로 들어갑니다.' };
	if (c.kind === 'background' && c.jobId) return { mode: 'attach', label: '다시 연결', auto: true };
	if (c.kind === 'interactive' && c.live)
		return {
			mode: 'resume',
			label: '복사본으로 이어가기',
			auto: false,
			note: `이 세션은 다른 터미널 창(pid ${c.pid})에서 실행 중입니다. 그 창의 화면은 가져올 수 없어서, 여기서 이어가면 같은 대화의 복사본 세션이 백그라운드로 생깁니다.`,
		};
	return { mode: 'resume', label: '이어가기', auto: true };
}

function paneTitle(p) {
	if (p.kind === 'shell') return `셸 · ${short(p.cwd || '~')}`;
	if (p.kind === 'update') return 'claude update';
	if (p.kind === 'respawn') return 'claude respawn --all';
	if (p.kind === 'empty') return '빈 칸';
	const c = cardByKey(p.key);
	return c ? c.title || c.name : p.key;
}

function createPane(spec) {
	const id = 'p' + ++paneSeq;
	const el = document.createElement('div');
	el.className = 'pane';
	el.dataset.pane = id;
	el.innerHTML = `<div class="pane-head">
			<span class="pane-chip"></span><span class="pane-title" title="상세 보기"></span><span class="spacer"></span>
			<button class="pane-btn" data-pa="right" title="오른쪽으로 분할 (⌘\\)">⫿</button>
			<button class="pane-btn" data-pa="down" title="아래로 분할 (⌘⇧\\)">⊟</button>
			<button class="pane-btn" data-pa="converse" title="이 세션이 다른 세션에 말 걸게 하기">💬</button>
			<button class="pane-btn" data-pa="reconnect" title="다시 연결">↻</button>
			<button class="pane-btn" data-pa="max" title="최대화 / 복원 (⌘⇧Enter)">⤢</button>
			<button class="pane-btn" data-pa="close" title="닫기 (세션은 계속 실행)">✕</button>
		</div>
		<div class="pane-body"><div class="pane-term"></div><div class="pane-overlay" hidden></div></div>`;
	const p = { id, kind: spec.kind || 'empty', key: spec.key || null, cwd: spec.cwd || null, jobId: null, el, term: null, fit: null, ws: null };
	panes.set(id, p);
	el.addEventListener('mousedown', () => focusPane(id, false));
	el.querySelector('.pane-head').addEventListener('click', (e) => {
		const a = e.target.dataset.pa;
		if (a === 'right' || a === 'down') splitPane(id, a === 'right' ? 'row' : 'col', true, { kind: 'empty' });
		else if (a === 'close') closePane(id);
		else if (a === 'max') toggleMax(id);
		else if (a === 'reconnect') connectPane(p, false, true);
		else if (a === 'converse') openConverse(p.key);
		else if (e.target.classList.contains('pane-title') && p.key) openDetails(p.key);
	});
	wireDrop(el, id);
	return p;
}

// ---------- tree operations ----------
function replaceNode(node, id, fn) {
	if (!node) return node;
	if (node.t === 'pane') return node.id === id ? fn(node) : node;
	const a = replaceNode(node.a, id, fn);
	const b = replaceNode(node.b, id, fn);
	if (a === null) return b;
	if (b === null) return a;
	return { ...node, a, b };
}
function splitPane(targetId, dir, after, spec) {
	const p = createPane(spec);
	const leaf = { t: 'pane', id: p.id };
	if (!layout) layout = leaf;
	else if (!targetId || !panes.has(targetId)) layout = { t: 'split', dir, r: 0.5, a: layout, b: leaf };
	else layout = replaceNode(layout, targetId, (n) => ({ t: 'split', dir, r: 0.5, a: after ? n : leaf, b: after ? leaf : n }));
	maxedId = null;
	renderLayout();
	focusPane(p.id);
	if (p.kind !== 'empty') connectPane(p, false, p.kind === 'update' || p.kind === 'respawn');
	else showPicker(p);
	return p;
}
function closePane(id) {
	const p = panes.get(id);
	if (!p) return;
	disconnect(p);
	if (p.term) p.term.dispose();
	panes.delete(id);
	layout = replaceNode(layout, id, () => null);
	if (maxedId === id) maxedId = null;
	if (focusedId === id) focusedId = panes.keys().next().value || null;
	renderLayout();
	if (focusedId) focusPane(focusedId);
	renderBoard();
}
function toggleMax(id) {
	maxedId = maxedId === id ? null : id;
	renderLayout();
}

function renderLayout() {
	const root = $('#layoutRoot');
	root.textContent = '';
	root.classList.toggle('empty', !layout);
	root.classList.toggle('has-max', !!maxedId);
	if (layout) root.appendChild(buildNode(layout));
	for (const p of panes.values()) p.el.classList.toggle('maxed', p.id === maxedId);
	$('#paneCount').textContent = panes.size ? `${panes.size}칸` : '';
	if (panes.size) showPanel(true);
	saveLayout();
	updatePaneHeads();
	requestAnimationFrame(fitAll);
}
function buildNode(node) {
	if (node.t === 'pane') return panes.get(node.id).el;
	const el = document.createElement('div');
	el.className = 'split split-' + node.dir;
	const a = document.createElement('div');
	const b = document.createElement('div');
	a.className = b.className = 'slot';
	a.style.flex = `${node.r} 1 0`;
	b.style.flex = `${1 - node.r} 1 0`;
	a.appendChild(buildNode(node.a));
	b.appendChild(buildNode(node.b));
	const div = document.createElement('div');
	div.className = 'divider';
	div.addEventListener('mousedown', (e) => dragDivider(e, node, el, a, b, div));
	el.append(a, div, b);
	return el;
}
function dragDivider(e, node, el, a, b, div) {
	e.preventDefault();
	div.classList.add('dragging');
	const rect = el.getBoundingClientRect();
	const row = node.dir === 'row';
	const move = (ev) => {
		const pos = row ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
		node.r = Math.min(0.92, Math.max(0.08, pos));
		a.style.flex = `${node.r} 1 0`;
		b.style.flex = `${1 - node.r} 1 0`;
		requestAnimationFrame(fitAll);
	};
	const up = () => {
		div.classList.remove('dragging');
		window.removeEventListener('mousemove', move);
		window.removeEventListener('mouseup', up);
		saveLayout();
	};
	window.addEventListener('mousemove', move);
	window.addEventListener('mouseup', up);
}

function saveLayout() {
	const ser = (n) => {
		if (!n) return null;
		if (n.t === 'split') return { t: 'split', dir: n.dir, r: n.r, a: ser(n.a), b: ser(n.b) };
		const p = panes.get(n.id);
		const keep = p.kind === 'card' || p.kind === 'shell';
		return { t: 'pane', kind: keep ? p.kind : 'empty', key: p.key, cwd: p.cwd };
	};
	store.set('cb_layout', ser(layout));
	store.set('cb_panel', panel);
}
function restoreLayout() {
	applyPanel();
	const saved = store.get('cb_layout', null);
	if (!saved) return;
	const build = (n) => {
		if (n.t === 'pane') {
			const p = createPane(n.kind === 'card' && !cardByKey(n.key) ? { kind: 'empty' } : n);
			return { t: 'pane', id: p.id };
		}
		return { t: 'split', dir: n.dir, r: n.r, a: build(n.a), b: build(n.b) };
	};
	layout = build(saved);
	renderLayout();
	for (const p of panes.values()) {
		if (p.kind === 'empty') showPicker(p);
		else connectPane(p, true);
	}
	focusPane(panes.keys().next().value, false);
	renderBoard();
}

function focusPane(id, focusTerm = true) {
	if (!panes.has(id)) return;
	focusedId = id;
	for (const p of panes.values()) p.el.classList.toggle('focused', p.id === id);
	const p = panes.get(id);
	if (focusTerm && p.term) p.term.focus();
}
function focusNeighbor(dir) {
	const cur = panes.get(focusedId);
	if (!cur) return;
	const r0 = cur.el.getBoundingClientRect();
	const cx = r0.left + r0.width / 2;
	const cy = r0.top + r0.height / 2;
	let best = null;
	for (const p of panes.values()) {
		if (p.id === cur.id) continue;
		const r = p.el.getBoundingClientRect();
		if (!r.width) continue;
		const x = r.left + r.width / 2 - cx;
		const y = r.top + r.height / 2 - cy;
		const ok = { ArrowLeft: x < -5, ArrowRight: x > 5, ArrowUp: y < -5, ArrowDown: y > 5 }[dir];
		if (!ok) continue;
		const horizontal = dir === 'ArrowLeft' || dir === 'ArrowRight';
		const d = horizontal ? Math.abs(x) + Math.abs(y) * 2 : Math.abs(y) + Math.abs(x) * 2;
		if (!best || d < best.d) best = { d, id: p.id };
	}
	if (best) focusPane(best.id);
}

function updatePaneHeads() {
	for (const p of panes.values()) {
		$('.pane-title', p.el).textContent = paneTitle(p);
		$('.pane-chip', p.el).innerHTML = p.kind === 'card' ? stateChip(cardByKey(p.key)) : '';
	}
}
// A started backlog card reappears under its session id: follow it by job id.
function rekeyPanes() {
	for (const p of panes.values()) {
		if (p.kind !== 'card' || !p.jobId) continue;
		const c = cardByKey(p.jobId);
		if (c && c.key !== p.key) {
			p.key = c.key;
			saveLayout();
		}
	}
}

// ---------- opening cards ----------
// where: undefined (auto) · {target, replace:true} · {target, dir, after}
function openCardPane(key, where) {
	const c = cardByKey(key);
	if (!c) return;
	showPanel(true);
	const existing = [...panes.values()].find((p) => p.key === c.key);
	if (existing && !where) {
		if (maxedId && maxedId !== existing.id) {
			maxedId = null;
			renderLayout();
		}
		focusPane(existing.id);
		return;
	}
	if (where && where.replace) return assignPane(panes.get(where.target), { kind: 'card', key: c.key });
	const focused = panes.get(focusedId);
	if (!where && focused && focused.kind === 'empty') return assignPane(focused, { kind: 'card', key: c.key });
	const target = where ? where.target : focusedId;
	let dir = where ? where.dir : null;
	if (!dir) {
		const t = target && panes.get(target);
		const r = t ? t.el.getBoundingClientRect() : { width: 2, height: 1 };
		dir = r.width > r.height * 1.6 ? 'row' : 'col';
	}
	splitPane(target, dir, where ? where.after : true, { kind: 'card', key: c.key });
	renderBoard();
}
function assignPane(p, spec) {
	disconnect(p);
	Object.assign(p, { kind: spec.kind, key: spec.key || null, cwd: spec.cwd || null, jobId: null });
	if (p.term) p.term.reset();
	saveLayout();
	updatePaneHeads();
	focusPane(p.id);
	connectPane(p);
	renderBoard();
}

function showPicker(p) {
	const ov = $('.pane-overlay', p.el);
	ov.hidden = false;
	ov.innerHTML = `<div class="picker">
		<div>이 칸에 열 세션을 고르세요 (보드에서 카드를 클릭하거나 끌어와도 됩니다)</div>
		<input class="input" placeholder="세션 검색" />
		<div class="picker-list"></div>
		<div class="row"><button class="btn ghost" data-shell>셸 열기</button><button class="btn ghost" data-close>칸 닫기</button></div>
	</div>`;
	const input = $('input', ov);
	const draw = () => {
		const q = input.value.toLowerCase();
		const items = board.cards
			.filter((c) => !c.archived && (!q || `${c.name} ${c.cwd}`.toLowerCase().includes(q)))
			.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
			.slice(0, 40);
		$('.picker-list', ov).innerHTML = items
			.map(
				(c) =>
					`<button class="picker-item" data-key="${esc(c.key)}">${stateChip(c)}<span>${esc(c.title || c.name)}</span><span class="muted small">${esc(short(c.cwd).split('/').pop())}</span></button>`,
			)
			.join('');
	};
	input.addEventListener('input', draw);
	input.addEventListener('mousedown', (e) => e.stopPropagation());
	ov.onclick = (e) => {
		const it = e.target.closest('[data-key]');
		if (it) assignPane(p, { kind: 'card', key: it.dataset.key });
		else if (e.target.closest('[data-shell]')) assignPane(p, { kind: 'shell', cwd: promptCwd() });
		else if (e.target.closest('[data-close]')) closePane(p.id);
	};
	draw();
}
function promptCwd() {
	return prompt('셸을 열 폴더', '~/Development') || '~';
}

// ---------- drag and drop: card → pane edge/centre ----------
let dropBox = null;
function dropZone(e, el) {
	const r = el.getBoundingClientRect();
	const x = (e.clientX - r.left) / r.width;
	const y = (e.clientY - r.top) / r.height;
	const edge = Math.min(x, 1 - x, y, 1 - y);
	if (edge > 0.25) return { zone: 'center', box: [0, 0, 1, 1] };
	if (edge === x) return { zone: 'left', box: [0, 0, 0.5, 1] };
	if (edge === 1 - x) return { zone: 'right', box: [0.5, 0, 0.5, 1] };
	if (edge === y) return { zone: 'top', box: [0, 0, 1, 0.5] };
	return { zone: 'bottom', box: [0, 0.5, 1, 0.5] };
}
function showDropBox(el, box) {
	if (!dropBox) {
		dropBox = document.createElement('div');
		dropBox.className = 'drop-indicator';
	}
	if (dropBox.parentNode !== el) el.appendChild(dropBox);
	Object.assign(dropBox.style, { left: box[0] * 100 + '%', top: box[1] * 100 + '%', width: box[2] * 100 + '%', height: box[3] * 100 + '%' });
}
function hideDropBox() {
	if (dropBox) dropBox.remove();
}
function wireDrop(el, id) {
	el.addEventListener('dragover', (e) => {
		if (!e.dataTransfer.types.includes('text/x-card-key')) return;
		e.preventDefault();
		e.stopPropagation();
		showDropBox(el, dropZone(e, el).box);
	});
	el.addEventListener('dragleave', (e) => {
		if (!el.contains(e.relatedTarget)) hideDropBox();
	});
	el.addEventListener('drop', (e) => {
		const key = e.dataTransfer.getData('text/x-card-key');
		hideDropBox();
		if (!key) return;
		e.preventDefault();
		e.stopPropagation();
		dropCard(key, id, dropZone(e, el).zone);
	});
}
function dropCard(key, targetId, zone) {
	const c = cardByKey(key);
	if (!c) return;
	const existing = [...panes.values()].find((p) => p.key === c.key);
	if (existing && existing.id === targetId) return;
	if (existing) closePane(existing.id); // moving a session to another spot
	if (!panes.has(targetId)) return openCardPane(key);
	if (zone === 'center') openCardPane(key, { target: targetId, replace: true });
	else openCardPane(key, { target: targetId, dir: zone === 'left' || zone === 'right' ? 'row' : 'col', after: zone === 'right' || zone === 'bottom' });
}
$('#layoutRoot').addEventListener('dragover', (e) => {
	if (!layout && e.dataTransfer.types.includes('text/x-card-key')) e.preventDefault();
});
$('#layoutRoot').addEventListener('drop', (e) => {
	const key = e.dataTransfer.getData('text/x-card-key');
	if (!layout && key) {
		e.preventDefault();
		openCardPane(key);
	}
});

// ---------- xterm per pane ----------
function ensureTerm(p) {
	if (p.term) return;
	const term = new Terminal({
		fontFamily: 'ui-monospace, "SF Mono", Menlo, "D2Coding", "Apple SD Gothic Neo", monospace',
		fontSize: 13,
		cursorBlink: true,
		allowProposedApi: true,
		scrollback: 8000,
		theme: { background: '#0f0f10' },
	});
	const fit = new FitAddon.FitAddon();
	term.loadAddon(fit);
	term.open($('.pane-term', p.el));
	const send = (data) => p.ws && p.ws.readyState === 1 && p.ws.send(JSON.stringify({ type: 'in', data }));
	term.onData(send);
	term.onResize(({ cols, rows }) => p.ws && p.ws.readyState === 1 && p.ws.send(JSON.stringify({ type: 'resize', cols, rows })));
	term.attachCustomKeyEventHandler((e) => macKeys(e, p, send));
	term.textarea.addEventListener('focus', () => focusPane(p.id, false));
	new ResizeObserver(() => requestAnimationFrame(() => fitPane(p))).observe($('.pane-term', p.el));
	Object.assign(p, { term, fit });
}

// macOS editing keys → the readline keys Claude Code's input understands (verified: ^A ^E ^U ESC-b ESC-f).
function macKeys(e, p, send) {
	if (e.type !== 'keydown') return true;
	const meta = e.metaKey && !e.ctrlKey && !e.altKey;
	const opt = e.altKey && !e.metaKey && !e.ctrlKey;
	const map = meta
		? { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15', Delete: '\x0b' }
		: opt
			? { ArrowLeft: '\x1bb', ArrowRight: '\x1bf', Backspace: '\x17', Delete: '\x1bd' }
			: {};
	if (map[e.key] && !e.shiftKey) {
		e.preventDefault();
		send(map[e.key]);
		return false;
	}
	if (e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey && e.key === 'Enter') {
		e.preventDefault();
		send('\x1b\r'); // newline in Claude's input, as `/terminal-setup` binds it
		return false;
	}
	if (meta && !e.shiftKey) {
		if (e.key === 'k') return e.preventDefault(), p.term.clear(), false;
		if (e.key === 'ArrowUp') return e.preventDefault(), p.term.scrollToTop(), false;
		if (e.key === 'ArrowDown') return e.preventDefault(), p.term.scrollToBottom(), false;
	}
	// Panel shortcuts are handled by the document listener.
	if (e.metaKey && (e.code === 'Backslash' || (e.altKey && e.key.startsWith('Arrow')) || (e.shiftKey && e.key === 'Enter'))) return false;
	if (e.ctrlKey && e.code === 'Backquote') return false;
	return true;
}

function fitPane(p) {
	if (!p.fit || !p.el.isConnected || !p.el.offsetWidth) return;
	try {
		p.fit.fit();
	} catch {}
}
function fitAll() {
	for (const p of panes.values()) fitPane(p);
}

function overlay(p, text, buttonLabel) {
	const ov = $('.pane-overlay', p.el);
	if (!text) return (ov.hidden = true);
	ov.hidden = false;
	ov.onclick = (e) => {
		if (e.target.dataset.go) connectPane(p, false, true);
	};
	ov.innerHTML = `<div>${esc(text)}</div>${buttonLabel ? `<button class="btn" data-go="1">${esc(buttonLabel)}</button>` : ''}`;
}

function disconnect(p) {
	if (p.ws) {
		p.ws.onclose = null;
		p.ws.close();
		p.ws = null;
	}
}

function connectPane(p, restoring, confirmed) {
	if (p.kind === 'empty') return showPicker(p);
	let mode = p.kind;
	if (p.kind === 'card') {
		const o = terminalOptions(cardByKey(p.key));
		if (!o.mode) return overlay(p, o.note);
		if (!o.auto && !confirmed) return overlay(p, o.note || '연결되지 않았습니다.', o.label);
		mode = o.mode;
	}
	disconnect(p);
	ensureTerm(p);
	overlay(p, null);
	fitPane(p);
	const q = new URLSearchParams({ mode, cols: p.term.cols, rows: p.term.rows });
	if (p.key) q.set('key', p.key);
	if (p.kind === 'shell') q.set('cwd', p.cwd || '~');
	const sock = new WebSocket(`ws://${location.host}/pty?${q}`);
	p.ws = sock;
	sock.onopen = () => {
		if (!restoring) p.term.focus();
	};
	sock.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.type === 'out') p.term.write(msg.data);
		else if (msg.type === 'job') p.jobId = msg.id;
		else if (msg.type === 'exit') p.term.write(`\r\n\x1b[2m[연결 종료 · exit ${msg.code}]\x1b[0m\r\n`);
	};
	sock.onclose = () => {
		if (p.ws !== sock) return;
		p.ws = null;
		if (mode === 'update') {
			loadVersion(true);
			return toast('claude update가 끝났습니다. 이미 실행 중인 백그라운드 세션은 "백그라운드 세션 모두 재시작"을 해야 새 버전을 씁니다.');
		}
		if (mode === 'respawn') return toast('respawn 명령이 끝났습니다.');
		if (mode === 'start') setTimeout(refresh, 1500);
		overlay(p, p.kind === 'card' ? '연결이 끊겼습니다. 백그라운드 세션은 계속 실행 중입니다.' : '종료되었습니다.', '다시 연결');
	};
}

// ---------- panel chrome ----------
function applyPanel() {
	const main = $('#main');
	main.classList.toggle('dock-right', panel.dock === 'right');
	main.classList.toggle('panel-max', panel.max);
	$('#termPanel').hidden = !panel.shown;
	$('#panelSplitter').hidden = !panel.shown;
	$('#termPanel').style.flex = `0 0 ${panel.size}%`;
	$('#btnDock').textContent = panel.dock === 'right' ? '아래에 두기' : '오른쪽에 두기';
	$('#btnPanelMax').textContent = panel.max ? '복원' : '최대화';
	$('#btnTerm').classList.toggle('primary', panel.shown);
	requestAnimationFrame(fitAll);
}
function showPanel(on) {
	if (panel.shown === on) return;
	panel.shown = on;
	if (!on) panel.max = false;
	applyPanel();
	saveLayout();
}
$('#btnTerm').addEventListener('click', () => showPanel(!panel.shown));
$('#btnPanelHide').addEventListener('click', () => showPanel(false));
$('#btnPanelMax').addEventListener('click', () => {
	panel.max = !panel.max;
	applyPanel();
	saveLayout();
});
$('#btnDock').addEventListener('click', () => {
	panel.dock = panel.dock === 'right' ? 'bottom' : 'right';
	applyPanel();
	saveLayout();
});
$('#btnShell').addEventListener('click', () => {
	const cwd = promptCwd();
	const f = panes.get(focusedId);
	if (f && f.kind === 'empty') return assignPane(f, { kind: 'shell', cwd });
	splitPane(focusedId, 'row', true, { kind: 'shell', cwd });
});
$('#panelSplitter').addEventListener('mousedown', (e) => {
	e.preventDefault();
	const sp = e.currentTarget;
	sp.classList.add('dragging');
	const rect = $('#main').getBoundingClientRect();
	const move = (ev) => {
		const frac = panel.dock === 'right' ? (rect.right - ev.clientX) / rect.width : (rect.bottom - ev.clientY) / rect.height;
		panel.size = Math.round(Math.min(90, Math.max(12, frac * 100)));
		$('#termPanel').style.flex = `0 0 ${panel.size}%`;
		requestAnimationFrame(fitAll);
	};
	const up = () => {
		sp.classList.remove('dragging');
		window.removeEventListener('mousemove', move);
		window.removeEventListener('mouseup', up);
		saveLayout();
	};
	window.addEventListener('mousemove', move);
	window.addEventListener('mouseup', up);
});
window.addEventListener('resize', () => requestAnimationFrame(fitAll));

// ---------- global shortcuts ----------
document.addEventListener(
	'keydown',
	(e) => {
		if (e.ctrlKey && e.code === 'Backquote') {
			e.preventDefault();
			return showPanel(!panel.shown);
		}
		if (e.metaKey && e.code === 'Backslash') {
			e.preventDefault();
			showPanel(true);
			return splitPane(focusedId, e.shiftKey ? 'col' : 'row', true, { kind: 'empty' });
		}
		if (e.metaKey && e.altKey && e.key.startsWith('Arrow')) {
			e.preventDefault();
			return focusNeighbor(e.key);
		}
		if (e.metaKey && e.shiftKey && e.key === 'Enter' && focusedId) {
			e.preventDefault();
			return toggleMax(focusedId);
		}
		if (e.key === 'Escape' && !(document.activeElement && document.activeElement.closest('.pane'))) {
			for (const id of ['converseModal', 'newModal', 'comms', 'inbox', 'help', 'claudeMenu']) if (!$('#' + id).hidden) return ($('#' + id).hidden = true);
			if (!$('#drawer').hidden) closeDetails();
		}
	},
	true,
);

// =====================================================================================
// Inbox, comms, help
// =====================================================================================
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
					openCardPane(i.key);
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
		openCardPane(e.target.dataset.open);
	} else if (e.target.dataset.dismiss) {
		await api(`/api/inbox/${encodeURIComponent(e.target.dataset.dismiss)}/dismiss`, { method: 'POST' });
		refresh();
	}
});
function togglePanelSide(id) {
	for (const x of ['inbox', 'comms', 'help']) if (x !== id) $('#' + x).hidden = true;
	$('#' + id).hidden = !$('#' + id).hidden;
}
$('#btnInbox').addEventListener('click', () => togglePanelSide('inbox'));
$('#btnHelp').addEventListener('click', () => togglePanelSide('help'));
$('#btnNotify').addEventListener('click', async () => {
	if (!notifyOn && 'Notification' in window && Notification.permission !== 'granted') await Notification.requestPermission();
	notifyOn = !notifyOn && Notification.permission === 'granted';
	store.set('cb_notify', notifyOn);
	renderInbox();
});

// Messages between sessions, grouped into one thread per pair of sessions.
function renderComms() {
	const cards = board.cards.filter((c) => c.kind !== 'board' && (c.subagents.total || c.messages.subagent || c.messages.session));
	const threads = new Map();
	for (const e of board.edges || []) {
		const k = [e.from, e.to].sort().join('|');
		if (!threads.has(k)) threads.set(k, { a: e.from, aName: e.fromName, b: e.to, bName: e.toName, msgs: [] });
		threads.get(k).msgs.push(e);
	}
	const list = [...threads.values()]
		.map((t) => ({ ...t, msgs: t.msgs.sort((x, y) => String(x.at).localeCompare(String(y.at))) }))
		.sort((x, y) => String(y.msgs.at(-1).at).localeCompare(String(x.msgs.at(-1).at)));
	const link = (key, name) => (cardByKey(key) ? `<a href="#" data-goto="${esc(key)}" data-tab="agents">${esc(name)}</a>` : esc(name));
	$('#commsBody').innerHTML = `
		<div class="sec"><h3>세션 ↔ 세션 대화 (${list.length})</h3>${
			list.length
				? list
						.map((t) => {
							const last = t.msgs.at(-1);
							const waiting = t.msgs.every((m) => m.from === t.msgs[0].from);
							return `<div class="convo"><div class="convo-head">${link(t.a, t.aName)} <span class="muted">⇄</span> ${link(t.b, t.bName)}
								<span class="spacer"></span>${waiting ? '<span class="chip working">답 기다리는 중</span>' : '<span class="chip done">답 받음</span>'}<span class="muted small">${esc(ago(last.at))}</span></div>
								${t.msgs.map((m) => `<div class="convo-msg" title="${esc(m.text)}"><span class="who">${m.from === t.a ? '→' : '←'}</span><span><b>${esc(m.fromName)}</b>: ${esc(m.text)}</span><span class="muted small">${esc(ago(m.at))}</span></div>`).join('')}</div>`;
						})
						.join('')
				: `<div class="muted">아직 세션끼리 주고받은 메시지가 없습니다. 위의 "+ 세션 간 대화 시작"으로 한 세션이 다른 세션에 묻게 할 수 있습니다.</div>`
		}</div>
		<div class="sec"><h3>세션 안의 에이전트</h3>${
			cards.length
				? `<table class="list"><tr><th>세션</th><th>상태</th><th>서브에이전트</th><th>세션 내 메시지</th><th>세션 간 메시지</th></tr>${cards
						.sort((a, b) => b.subagents.running - a.subagents.running || b.subagents.failed - a.subagents.failed || String(b.updatedAt).localeCompare(String(a.updatedAt)))
						.map(
							(c) =>
								`<tr><td><a href="#" data-goto="${esc(c.key)}" data-tab="agents">${esc(c.title || c.name)}</a></td><td>${stateChip(c)}</td>
								<td><span class="sub-sum">${c.subagents.running ? `<span class="run">실행 ${c.subagents.running}</span>` : ''}${c.subagents.failed ? `<span class="fail">실패 ${c.subagents.failed}</span>` : ''}<span>전체 ${c.subagents.total}</span></span></td><td>${c.messages.subagent}</td><td>${c.messages.session}</td></tr>`,
						)
						.join('')}</table>`
				: '<div class="muted">없음</div>'
		}</div>`;
}
// The same message is seen twice when both ends are on the board (sender's SendMessage + receiver's inbox).
$('#btnComms').addEventListener('click', () => {
	togglePanelSide('comms');
	if (!$('#comms').hidden) renderComms();
});
$('#commsBody').addEventListener('click', (e) => {
	const a = e.target.closest('[data-goto]');
	if (!a) return;
	e.preventDefault();
	if (!cardByKey(a.dataset.goto)) return;
	$('#comms').hidden = true;
	openDetails(a.dataset.goto, a.dataset.tab || 'overview');
});

// =====================================================================================
// Session ↔ session: the board asks the sender to use ListAgents + SendMessage
// =====================================================================================
function converseCandidates() {
	return board.cards
		.filter((c) => c.kind !== 'board' && c.live && !c.archived)
		.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
function senderRoute(c) {
	if (!c) return null;
	const pane = [...panes.values()].find((p) => p.key === c.key && p.ws && p.ws.readyState === 1);
	if (pane) return { kind: 'pane', pane };
	if (c.jobId) return { kind: 'board' };
	return { kind: 'copy' };
}
function openConverse(fromKey) {
	const list = converseCandidates();
	if (list.length < 2) return toast('말을 주고받으려면 실행 중인 세션이 두 개 이상 있어야 합니다.');
	const opt = (c) => `<option value="${esc(c.key)}">${esc(c.title || c.name)} · ${esc(short(c.cwd).split('/').pop())}${c.kind === 'interactive' ? ' (다른 창)' : ''}</option>`;
	$('#cvFrom').innerHTML = list.map(opt).join('');
	$('#cvTo').innerHTML = list.map(opt).join('');
	const from = list.find((c) => c.key === fromKey) || list[0];
	$('#cvFrom').value = from.key;
	$('#cvTo').value = (list.find((c) => c.key !== from.key) || list[0]).key;
	$('#converseForm').message.value = '';
	$('#cvError').textContent = '';
	$('#converseModal').hidden = false;
	syncConverse();
	setTimeout(() => $('#converseForm').message.focus(), 0);
}
let previewTimer = null;
async function syncConverse() {
	const from = cardByKey($('#cvFrom').value);
	const to = cardByKey($('#cvTo').value);
	const route = senderRoute(from);
	const note = $('#cvNote');
	const same = from && to && from.key === to.key;
	note.hidden = !(route && route.kind !== 'board') && !same;
	note.textContent = same
		? '보내는 세션과 받는 세션이 같습니다.'
		: route && route.kind === 'pane'
			? '보내는 세션이 터미널 칸에 열려 있어, 그 칸에 지시가 입력되는 모습을 바로 볼 수 있습니다.'
			: route && route.kind === 'copy'
				? `보내는 세션이 다른 터미널 창(pid ${from.pid})에서 실행 중이라 보드가 입력할 수 없습니다. "보내기"를 누르면 지시가 복사되니 그 창에 붙여넣으세요.`
				: '';
	$('#cvSubmit').textContent = route && route.kind === 'copy' ? '지시 복사' : '보내기';
	$('#cvSubmit').disabled = same;
	clearTimeout(previewTimer);
	previewTimer = setTimeout(async () => {
		const f = $('#converseForm');
		try {
			const r = await api('/api/converse', { method: 'POST', body: { from: f.from.value, to: f.to.value, message: f.message.value || '(보낼 내용)', reportBack: f.reportBack.checked, dryRun: true } });
			$('#cvPreview').textContent = `${r.lead}\n\n[붙여넣기]\n${r.body}`;
		} catch (e) {
			$('#cvPreview').textContent = e.message;
		}
	}, 250);
}
['change', 'input'].forEach((ev) => $('#converseForm').addEventListener(ev, syncConverse));
$('#cvSwap').addEventListener('click', () => {
	const a = $('#cvFrom').value;
	$('#cvFrom').value = $('#cvTo').value;
	$('#cvTo').value = a;
	syncConverse();
});
$('#converseForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const f = e.target;
	const from = cardByKey(f.from.value);
	const body = { from: f.from.value, to: f.to.value, message: f.message.value, reportBack: f.reportBack.checked };
	const route = senderRoute(from);
	const btn = $('#cvSubmit');
	const label = btn.textContent;
	btn.disabled = true;
	btn.textContent = route.kind === 'board' ? '세션에 넣는 중…' : '보내는 중…';
	$('#cvError').textContent = '';
	try {
		const msg = await api('/api/converse', { method: 'POST', body: { ...body, dryRun: true } });
		if (route.kind === 'copy') {
			await navigator.clipboard.writeText(`${msg.lead}\n\n${msg.body}`);
			toast('지시를 복사했습니다. 보내는 세션의 터미널 창에 붙여넣으세요.');
		} else if (route.kind === 'pane') {
			const ws = route.pane.ws;
			ws.send(JSON.stringify({ type: 'in', data: `${msg.lead}\x1b\r\x1b[200~${msg.body}\x1b[201~` }));
			setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'in', data: '\r' })), 400);
			focusPane(route.pane.id);
			toast('보내는 세션에 지시를 넣었습니다. 대화는 "통신 현황"에 나타납니다.');
		} else {
			await api('/api/converse', { method: 'POST', body });
			toast('보내는 세션에 지시를 넣었습니다. 대화는 "통신 현황"에 나타납니다.');
		}
		$('#converseModal').hidden = true;
	} catch (err) {
		$('#cvError').textContent = err.message;
	} finally {
		btn.disabled = false;
		btn.textContent = label;
	}
});
document.addEventListener('click', (e) => {
	const b = e.target.closest('[data-converse]');
	if (b) openConverse(b.dataset.converse || detailKey);
});

// =====================================================================================
// Claude version · update
// =====================================================================================
async function loadVersion(force) {
	if (force) await new Promise((r) => setTimeout(r, 500));
	try {
		const v = await api('/api/version');
		$('#btnClaude').textContent = v.version ? `Claude v${v.version}` : 'Claude ?';
		$('#claudeBin').textContent = v.bin;
	} catch {}
}
$('#btnClaude').addEventListener('click', () => ($('#claudeMenu').hidden = !$('#claudeMenu').hidden));
$('#claudeMenu').addEventListener('click', (e) => {
	const run = e.target.closest('[data-run]');
	if (!run) return;
	$('#claudeMenu').hidden = true;
	if (run.dataset.run === 'respawn') {
		const busy = board.cards.filter((c) => c.kind === 'background' && c.column === 'working').length;
		const warn = busy ? `\n지금 작업 중인 세션이 ${busy}개 있습니다. 진행 중인 응답이 끊길 수 있습니다.` : '';
		if (!confirm(`모든 백그라운드 세션을 새 Claude 바이너리로 다시 시작합니다.${warn}\n계속할까요?`)) return;
	} else if (!confirm('claude update를 실행할까요? 새 버전이 있으면 설치합니다.')) return;
	showPanel(true);
	splitPane(focusedId, 'row', true, { kind: run.dataset.run });
});
document.addEventListener('click', (e) => {
	if (!e.target.closest('.menu-wrap')) $('#claudeMenu').hidden = true;
});

// =====================================================================================
// New task
// =====================================================================================
async function loadRepos() {
	try {
		const r = await api('/api/repos');
		repos = r.repos;
		$('#cwdList').innerHTML = repos.map((x) => `<option value="${esc(short(x.path))}">${esc(x.name)}</option>`).join('');
		const recent = board.cards.filter((c) => c.kind !== 'board' && !String(c.cwd).includes('/.claude/')).map((c) => short(c.cwd));
		const picks = [...recent, ...repos.map((x) => short(x.path))].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 8);
		$('#recentRepos').innerHTML = picks.map((p) => `<span class="chip click" data-cwd="${esc(p)}" title="${esc(p)}">${esc(p.split('/').pop() || p)}</span>`).join('');
		$('#findRepoNote').textContent = `${short(r.roots[0])}에서 시작합니다. 세션이 먼저 저장소를 찾아 근거와 함께 알려 주고, 후보가 여럿이면 알림함으로 물어봅니다.`;
	} catch {}
}
$('#recentRepos').addEventListener('click', (e) => {
	const c = e.target.closest('[data-cwd]');
	if (c) {
		$('#newForm').cwd.value = c.dataset.cwd;
		$('#findRepo').checked = false;
		syncFindRepo();
	}
});
function syncFindRepo() {
	const on = $('#findRepo').checked;
	$('#newForm').cwd.disabled = on;
	$('#findRepoNote').hidden = !on;
}
$('#findRepo').addEventListener('change', syncFindRepo);
$('#btnNew').addEventListener('click', () => {
	$('#newModal').hidden = false;
	$('#newError').textContent = '';
	loadRepos();
	$('#newForm').title.focus();
});
$('#newForm').addEventListener('submit', async (e) => {
	e.preventDefault();
	const startNow = e.submitter && e.submitter.value === 'start';
	const body = Object.fromEntries(new FormData(e.target));
	body.findRepo = $('#findRepo').checked;
	try {
		const card = await api('/api/cards', { method: 'POST', body });
		e.target.reset();
		syncFindRepo();
		$('#newModal').hidden = true;
		await refresh();
		const key = 'card:' + card.id;
		openCardPane(key);
		if (startNow) {
			const p = [...panes.values()].find((x) => x.key === key);
			if (p) connectPane(p, false, true);
		}
	} catch (err) {
		$('#newError').textContent = err.message;
	}
});

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => ($('#' + b.dataset.close).hidden = true)));

applyPanel();
loadVersion();
refresh();
setInterval(refresh, POLL_MS);
