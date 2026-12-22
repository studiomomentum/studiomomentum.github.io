(() => {
  'use strict';

  const cfg = window.AIROOM_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const LABELS = { user: '사용자', system: '서버', gpt: 'GPT(Codex)', claude: 'Claude', antigravity: '안티그래비티' };
  const SLOT_TEXT = { pending: '대기', sent: '응답 대기 중', answered: '발언함', timeout: '미응답', failed: '전송 실패' };

  let token = null; // 메모리에만 보관
  let expiresAt = 0;
  let lastId = 0;
  let pollTimer = null;
  let state = null;
  let busy = false;

  // ---------- 서버 주소 ----------
  const norm = (s) => String(s || '').trim().replace(/\/+$/, '');
  function store(key, val) {
    try { if (val) localStorage.setItem(key, val); else localStorage.removeItem(key); } catch { /* ignore */ }
  }
  function load(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }
  function initialApiBase() {
    const q = new URLSearchParams(location.search).get('api');
    if (q && /^https?:\/\//.test(q)) { store('airoom.apiBase', norm(q)); return norm(q); }
    return load('airoom.apiBase') || norm(cfg.apiBase);
  }
  let apiBase = initialApiBase();
  $('apiBase').value = apiBase;

  // ---------- API ----------
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(apiBase + path, {
        method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'omit', cache: 'no-store',
      });
    } catch {
      throw new Error('서버에 연결할 수 없습니다. 서버 주소와 실행 상태를 확인하세요.');
    }
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.status === 401 && token && path !== '/api/login') {
      logoutLocal('세션이 만료되었습니다. 다시 로그인하세요.');
    }
    if (!res.ok) throw new Error(data.error || `오류 ${res.status}`);
    return data;
  }

  // ---------- 탭 ----------
  function showTab(name) {
    const chat = name === 'chat';
    $('panelChat').hidden = !chat;
    $('panelLogin').hidden = chat;
    $('tabChat').classList.toggle('active', chat);
    $('tabLogin').classList.toggle('active', !chat);
    $('tabChat').setAttribute('aria-selected', String(chat));
    $('tabLogin').setAttribute('aria-selected', String(!chat));
  }
  $('tabChat').addEventListener('click', () => showTab('chat'));
  $('tabLogin').addEventListener('click', () => showTab('login'));

  // ---------- 로그인 ----------
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const newBase = norm($('apiBase').value);
    if (newBase && !/^https?:\/\//.test(newBase)) { setLoginMsg('서버 주소는 https:// 로 시작해야 합니다', true); return; }
    apiBase = newBase;
    store('airoom.apiBase', apiBase);
    const pw = $('password').value;
    $('loginBtn').disabled = true;
    setLoginMsg('로그인 중…');
    try {
      const r = await api('/api/login', { method: 'POST', body: { password: pw } });
      token = r.token;
      expiresAt = r.expiresAt;
      $('password').value = '';
      lastId = 0;
      $('timeline').textContent = '';
      setLoginMsg('');
      updateSessionBox();
      showTab('chat');
      startPolling();
    } catch (err) {
      setLoginMsg(err.message, true);
    } finally {
      $('loginBtn').disabled = false;
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
    logoutLocal('로그아웃했습니다.');
  });

  function logoutLocal(msg) {
    token = null;
    expiresAt = 0;
    state = null;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    updateSessionBox();
    setLoginMsg(msg || '');
    $('modeBadge').className = 'badge badge-off';
    $('modeBadge').textContent = '로그인 필요';
    showTab('login');
  }

  function updateSessionBox() {
    $('loginForm').hidden = !!token;
    $('sessionBox').hidden = !token;
    if (token) $('sessionExp').textContent = `${new Date(expiresAt).toLocaleString('ko-KR')}까지`;
  }

  function setLoginMsg(t, err = false) {
    $('loginMsg').textContent = t;
    $('loginMsg').classList.toggle('err', err);
  }

  // ---------- 폴링 ----------
  function startPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    poll();
  }

  async function poll() {
    if (!token) return;
    try {
      const s = await api(`/api/state?after=${lastId}`);
      state = s;
      render(s);
      setNote('');
    } catch (err) {
      if (token) setNote(err.message, true);
    }
    if (token) pollTimer = setTimeout(poll, document.hidden ? 8000 : 2000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && token) startPolling(); });

  // ---------- 렌더링 (데이터는 textContent로만 넣는다) ----------
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function render(s) {
    const badge = $('modeBadge');
    badge.className = `badge ${s.mode === 'dev' ? 'badge-dev' : 'badge-discuss'}`;
    badge.textContent = s.mode === 'dev' ? '개발 모드' : '토론 모드';

    // 참가자 상태
    const slots = new Map((s.turn?.slots || []).map((x) => [x.agent, x]));
    const agents = $('agents');
    agents.textContent = '';
    for (const a of s.agents || []) {
      const chip = el('span', 'agent');
      const dot = el('span', `dot ${a.connected === true ? 'on' : a.connected === false ? 'off' : ''}`);
      chip.append(dot, el('b', '', a.label));
      const bp = a.bypass === 'on' ? '바이패스 확인' : a.bypass === 'off' ? '바이패스 아님' : '바이패스 미확인';
      chip.append(el('span', '', bp));
      const slot = slots.get(a.id);
      if (slot) chip.append(el('span', 'tag', SLOT_TEXT[slot.status] || slot.status));
      chip.title = a.connError || '';
      agents.append(chip);
    }
    if (!s.serverHandle) agents.append(el('span', 'agent', '⚠ 서버가 Orca 터미널 밖에서 실행 중: CLI 통신 불가'));

    // 차례 정보
    const ti = $('turnInfo');
    if (s.turn) {
      const cur = s.turn.slots.find((x) => x.status === 'sent');
      let t = `${s.turn.kind === 'dev' ? '개발' : '토론'} 차례 T${s.turn.id} 진행 중`;
      if (cur) {
        const left = Math.max(0, Math.round((cur.deadline - s.now) / 1000));
        t += ` · ${cur.label} 응답 대기 (${Math.floor(left / 60)}분 ${left % 60}초 남음)`;
      }
      if (s.queued) t += ` · 대기 중인 내 메시지 ${s.queued}개`;
      ti.textContent = t;
      ti.hidden = false;
    } else if (s.queued) {
      ti.textContent = `대기 중인 내 메시지 ${s.queued}개`;
      ti.hidden = false;
    } else {
      ti.hidden = true;
    }
    if (s.lastError) { ti.hidden = false; ti.textContent += `${ti.textContent ? ' · ' : ''}서버 처리 오류: ${s.lastError}`; }

    // 메시지
    const tl = $('timeline');
    const nearBottom = tl.scrollHeight - tl.scrollTop - tl.clientHeight < 80;
    if (lastId === 0 && !s.messages.length && !tl.children.length) tl.append(el('p', 'empty', '아직 대화가 없습니다. 토론 주제를 보내 보세요.'));
    for (const m of s.messages) {
      const empty = tl.querySelector('.empty');
      if (empty) empty.remove();
      const box = el('article', `msg ${m.author === 'user' ? 'user' : m.author === 'system' ? 'system' : m.author} ${m.kind === 'dev_report' ? 'dev_report' : ''}`);
      const meta = el('div', 'meta');
      meta.append(el('b', '', LABELS[m.author] || m.author));
      meta.append(el('span', '', new Date(m.createdAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })));
      if (m.turnId) meta.append(el('span', '', `T${m.turnId}`));
      if (m.kind === 'dev_report') meta.append(el('span', 'tag', '개발 보고'));
      if (m.late) meta.append(el('span', 'tag late', '지연 도착'));
      box.append(meta, el('div', 'body', m.body));
      tl.append(box);
      lastId = Math.max(lastId, m.id);
    }
    if (s.messages.length && (nearBottom || s.messages.some((m) => m.author === 'user'))) tl.scrollTop = tl.scrollHeight;

    // 버튼 상태
    const dev = s.mode === 'dev';
    $('continueBtn').disabled = dev || !!s.turn || busy;
    $('devOpenBtn').disabled = dev || busy;
    $('stopBtn').hidden = !(dev && s.dev?.status === 'running');
    $('stopBtn').disabled = !!s.dev?.stopRequestedAt;
    $('stopBtn').textContent = s.dev?.stopRequestedAt ? '중지 요청됨 (종료 미확인)' : '중지 요청';
    $('msgInput').placeholder = dev ? '개발 중: 보낸 메시지는 개발 종료 후 토론에 전달됩니다' : '토론 주제나 의견을 입력하세요';
    const el2 = s.devEligibility || {};
    $('devEligibility').textContent = el2.ok ? '전환 가능: 세 참가자의 토론 답장이 기록되었습니다.' : `아직 전환할 수 없음: ${el2.reason || ''}`;
    $('devStartBtn').disabled = !el2.ok || busy;
  }

  function setNote(t, err = false) {
    $('composerNote').textContent = t;
    $('composerNote').classList.toggle('err', err);
  }

  async function act(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (err) { setNote(err.message, true); } finally { busy = false; startPolling(); }
  }

  // ---------- 동작 ----------
  $('sendBtn').addEventListener('click', () => act(async () => {
    const text = $('msgInput').value.trim();
    if (!text) return;
    const r = await api('/api/messages', { method: 'POST', body: { text } });
    $('msgInput').value = '';
    setNote(r.queued ? r.reason : '');
  }));
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('sendBtn').click();
  });
  $('continueBtn').addEventListener('click', () => act(() => api('/api/discuss/continue', { method: 'POST' })));
  $('devOpenBtn').addEventListener('click', () => { $('devPanel').hidden = false; $('devGoal').focus(); });
  $('devCancelBtn').addEventListener('click', () => { $('devPanel').hidden = true; });
  $('devStartBtn').addEventListener('click', () => act(async () => {
    if (!$('devConfirm').checked) throw new Error('승인 확인란을 체크하세요');
    await api('/api/dev/start', {
      method: 'POST',
      body: { goal: $('devGoal').value, files: $('devFiles').value, verify: $('devVerify').value, confirm: true },
    });
    $('devPanel').hidden = true;
    $('devConfirm').checked = false;
  }));
  $('stopBtn').addEventListener('click', () => act(async () => {
    if (!confirm('Claude에게 개발 중지를 요청할까요? 실제 종료는 Claude 보고로 확인됩니다.')) return;
    await api('/api/dev/stop', { method: 'POST' });
  }));

  updateSessionBox();
  showTab('login');
})();
