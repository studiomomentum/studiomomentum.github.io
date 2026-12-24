(() => {
  'use strict';

  /**
   * 상태 조회기(DISC-005·006·009). 한 번에 하나만 조회하고, 방 전환·로그인·로그아웃(start/stop) 때 세대를 올린다.
   * start/stop은 진행 중 요청을 AbortSignal로 취소하고 그 요청을 '현재 요청'에서 즉시 뗀다.
   * 그래서 옛 요청이 영원히 끝나지 않아도 새 세대 조회가 곧바로 시작되고, 옛 요청의 완료 처리는
   * 자기 요청이 현재 요청일 때만 inflight·타이머를 건드린다(새 세대 상태를 덮지 않음).
   * 같은 세대에서 조회 중에 다시 요청(kick)이 오면 끝난 직후 한 번 더 조회한다. 받은 메시지 id는 다시 넘기지 않는다.
   */
  function createPoller({ fetchState, onState, onError, delay, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let gen = 0;
    let room = null;
    let lastId = 0;
    let seen = new Set();
    let current = null; // { gen, ctrl }: 지금 세대의 진행 중 요청
    let again = false;
    let timer = null;
    let active = false;
    const clear = () => { if (timer) { clearTimer(timer); timer = null; } };
    const cancelCurrent = () => {
      if (current) { try { current.ctrl?.abort(); } catch { /* ignore */ } current = null; }
    };
    async function run() {
      if (!active) return;
      if (current) { again = true; return; }
      clear();
      const req = { gen, ctrl: typeof AbortController === 'function' ? new AbortController() : null };
      current = req;
      again = false;
      const myRoom = room;
      const live = () => current === req && req.gen === gen && active;
      try {
        const s = await fetchState(myRoom, lastId, req.ctrl?.signal);
        if (live() && (!s.room || s.room.id === myRoom)) {
          const fresh = [];
          for (const m of s.messages || []) {
            if (m.roomId !== undefined && m.roomId !== myRoom) continue;
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            fresh.push(m);
            if (m.id > lastId) lastId = m.id;
          }
          onState(s, fresh, myRoom);
        }
      } catch (e) {
        if (live()) onError(e, myRoom);
      } finally {
        if (current === req) { // 취소된 옛 요청은 새 세대의 inflight·타이머를 건드리지 않는다
          current = null;
          if (active) {
            if (again) run();
            else { clear(); timer = setTimer(run, delay()); }
          }
        }
      }
    }
    return {
      start(r) { gen += 1; cancelCurrent(); active = true; room = r; lastId = 0; seen = new Set(); again = false; clear(); run(); },
      kick() { if (active) { clear(); run(); } },
      stop() { gen += 1; cancelCurrent(); active = false; again = false; clear(); },
      get room() { return room; },
      get active() { return active; },
      get pending() { return { inflight: !!current, timer: !!timer }; },
    };
  }

  /**
   * 시간 제한·취소가 있는 fetch(DISC-009). 호출자 signal이 취소되면 AbortError를 그대로 던지고,
   * 시간 제한에 걸리면 code='timeout', 연결 실패면 code='network' 오류를 던진다(비밀번호 오류와 구분).
   */
  async function fetchWithTimeout(fetchImpl, url, opts, { signal, timeoutMs = 15000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const onAbort = () => ctrl?.abort();
    if (signal) {
      if (signal.aborted) throw Object.assign(new Error('요청이 취소되었습니다.'), { name: 'AbortError', code: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const t = setTimer(() => { timedOut = true; ctrl?.abort(); }, timeoutMs);
    try {
      return await fetchImpl(url, { ...opts, signal: ctrl?.signal });
    } catch (e) {
      if (timedOut) throw Object.assign(new Error(`서버 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다. 연결 상태를 확인하고 다시 시도하세요.`), { code: 'timeout' });
      if (signal?.aborted) throw Object.assign(new Error('요청이 취소되었습니다.'), { name: 'AbortError', code: 'aborted' });
      throw Object.assign(new Error('서버에 연결할 수 없습니다. 서버 주소와 인터넷 연결을 확인하세요.'), { code: 'network', cause: e });
    } finally {
      clearTimer(t);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }
  window.AIROOM_fetchWithTimeout = fetchWithTimeout; // 테스트용
  window.AIROOM_createPoller = createPoller; // 테스트용 노출(브라우저 밖에서는 여기서 끝)
  if (!window.document) return;

  const cfg = window.AIROOM_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const LABELS = { user: '사용자', system: '서버', gpt: 'GPT(Codex)', claude: 'Claude', antigravity: '안티그래비티' };
  // sent는 Orca 전송 접수일 뿐 상대가 읽었다는 뜻이 아니다(허위 읽음 표시 금지)
  const SLOT_TEXT = { pending: '전송 준비', sent: '전달 접수·답장 대기', answered: '답함', timeout: '미응답', failed: '전송 실패', cancelled: '취소됨' };

  let token = null; // 메모리에만 보관
  let expiresAt = 0;
  let state = null;
  let busy = false;
  let roomId = Number(load('airoom.room')) || 1; // 이 브라우저의 선택 방(다른 기기에 영향 없음)
  const drafts = new Map(); // 방별 입력 중인 문장(메모리만)
  let roomsSig = '';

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
  async function api(path, { method = 'GET', body, signal } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const tok = token; // 이 요청이 쓴 세션. 예전 세션의 401이 새 로그인을 로그아웃시키지 않게 비교한다.
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetchWithTimeout(fetch, apiBase + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'omit', cache: 'no-store',
    }, { signal, timeoutMs: 15000 });
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.status === 401 && tok && tok === token && path !== '/api/login') {
      logoutLocal('세션이 만료되었습니다. 다시 로그인하세요.');
    }
    if (!res.ok) throw Object.assign(new Error(data.error || `오류 ${res.status}`), { status: res.status });
    return data;
  }

  // ---------- 탭 ----------
  let currentTab = 'login';
  const TABS = { chat: ['tabChat', 'panelChat'], dev: ['tabDev', 'panelDev'], login: ['tabLogin', 'panelLogin'] };
  function showTab(name) {
    currentTab = name;
    for (const [k, [tab, panel]] of Object.entries(TABS)) {
      $(panel).hidden = k !== name;
      $(tab).classList.toggle('active', k === name);
      $(tab).setAttribute('aria-selected', String(k === name));
    }
    // 개발 보기는 탭이 열려 있을 때만 조회한다
    if (name === 'dev' && token) devPoller.start(roomId);
    else devPoller.stop();
    if (name === 'dev' && !token) $('devViewMsg').textContent = '로그인이 필요합니다. 로그인 탭에서 로그인하세요.';
  }
  $('tabChat').addEventListener('click', () => showTab('chat'));
  $('tabDev').addEventListener('click', () => showTab('dev'));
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
      setLoginMsg('');
      state = null;
      $('modeBadge').className = 'badge badge-off';
      $('modeBadge').textContent = '로그인됨 · 연결 중'; // 첫 상태를 받으면 토론/개발 표시로 바뀐다
      updateSessionBox();
      showTab('chat');
      enterRoom(roomId);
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
    poller.stop();
    resetDevView();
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
  const poller = createPoller({
    fetchState: (room, after, signal) => api(`/api/state?roomId=${room}&after=${after}`, { signal }),
    onState: (s, fresh, room) => {
      if (room !== roomId) return;
      state = s;
      render(s, fresh);
      setNote('');
    },
    onError: (err, room) => {
      if (!token || err.name === 'AbortError') return;
      if (!state) { $('modeBadge').className = 'badge badge-off'; $('modeBadge').textContent = '로그인됨 · 연결 재시도 중'; }
      if (err.status === 404 && room !== 1) { setNote('선택한 방이 없어 기존 대화로 돌아갑니다.', true); switchRoom(1); return; }
      setNote(err.message, true);
    },
    delay: () => (document.hidden ? 8000 : 2000),
  });
  const startPolling = () => poller.kick();
  document.addEventListener('visibilitychange', () => { if (!document.hidden && token) poller.kick(); });

  // ---------- 방 ----------
  function enterRoom(id) {
    roomId = id;
    store('airoom.room', String(id));
    $('timeline').textContent = '';
    stickBottom = true; // 새 방은 맨 아래(최신)부터
    $('turnInfo').hidden = true;
    $('msgInput').value = drafts.get(id) || '';
    fitInput();
    $('devPanel').hidden = true;
    const sel = $('roomSelect');
    if ([...sel.options].some((o) => Number(o.value) === id)) sel.value = String(id);
    poller.start(id); // 새 세대: 이전 방 응답은 버려진다
    resetDevView(); // 다른 방의 개발 본문·미리보기를 남기지 않는다
    if (currentTab === 'dev') devPoller.start(id);
  }

  function switchRoom(id) {
    if (id === roomId && poller.active) return;
    if (roomForm?.mode === 'rename') closeRoomForm(); // 다른 방 제목을 바꾸지 않게
    drafts.set(roomId, $('msgInput').value);
    enterRoom(id);
  }

  function renderRooms(s) {
    const rooms = s.rooms || [];
    const sig = JSON.stringify(rooms.map((r) => [r.id, r.title, r.running]));
    const sel = $('roomSelect');
    if (sig !== roomsSig) {
      roomsSig = sig;
      sel.textContent = '';
      for (const r of rooms) {
        const o = el('option', '', `${r.title}${r.running ? ' · 진행 중' : ''}`);
        o.value = String(r.id);
        sel.append(o);
      }
    }
    sel.value = String(roomId);
    $('roomTitle').textContent = s.room?.title || '';
  }

  $('roomSelect').addEventListener('change', (e) => switchRoom(Number(e.target.value)));
  // 방 제목 입력: 새 방·제목 수정 공용 인라인 폼(내장 브라우저에서 native prompt가 막히는 문제 대응)
  let roomForm = null; // { mode: 'new' | 'rename', id }
  let roomSaving = false;
  function openRoomForm(mode) {
    roomForm = { mode, id: roomId };
    $('roomFormLabel').textContent = mode === 'new' ? '새 방 제목' : '방 제목 수정';
    $('roomTitleInput').value = mode === 'new' ? '' : (state?.room?.title || '');
    $('roomFormMsg').textContent = '';
    $('roomFormMsg').classList.remove('err');
    $('roomForm').hidden = false;
    $('roomTitleInput').focus();
    $('roomTitleInput').select();
  }
  function closeRoomForm() {
    roomForm = null;
    $('roomForm').hidden = true;
    $('roomFormMsg').textContent = '';
  }
  function roomFormError(t) {
    $('roomFormMsg').textContent = t;
    $('roomFormMsg').classList.add('err');
  }
  $('roomNewBtn').addEventListener('click', () => openRoomForm('new'));
  $('roomRenameBtn').addEventListener('click', () => openRoomForm('rename'));
  $('roomCancelBtn').addEventListener('click', closeRoomForm);
  $('roomTitleInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeRoomForm(); });
  $('roomForm').addEventListener('submit', async (e) => {
    e.preventDefault(); // Enter 포함. 페이지 이동 없음
    if (!roomForm || roomSaving) return;
    const title = $('roomTitleInput').value.trim();
    if (!title) { roomFormError('제목을 입력하세요.'); return; }
    if ([...title].length > 60) { roomFormError('제목은 60자 이하로 쓰세요.'); return; }
    const f = roomForm;
    roomSaving = true;
    $('roomSaveBtn').disabled = true;
    try {
      if (f.mode === 'new') {
        const r = await api('/api/rooms', { method: 'POST', body: { title } });
        if (roomForm === f) closeRoomForm();
        roomsSig = '';
        switchRoom(r.id); // 방만 만든다. 토론은 메시지를 보내야 시작한다.
      } else {
        await api('/api/rooms/rename', { method: 'POST', body: { id: f.id, title } });
        if (roomForm === f) closeRoomForm();
        roomsSig = '';
        poller.kick();
      }
    } catch (err) {
      if (roomForm === f) roomFormError(err.message);
    } finally {
      roomSaving = false;
      $('roomSaveBtn').disabled = false;
    }
  });

  // ---------- 렌더링 (데이터는 textContent로만 넣는다) ----------
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function render(s, fresh) {
    renderRooms(s);
    const badge = $('modeBadge');
    badge.className = `badge ${s.mode === 'dev' ? 'badge-dev' : 'badge-discuss'}`;
    badge.textContent = s.mode === 'dev' ? '개발 모드' : '토론 모드';

    // 참가자 상태: 가장 최근 열린 차례 기준
    const turns = s.turns || (s.turn ? [s.turn] : []);
    const slots = new Map((turns.at(-1)?.slots || []).map((x) => [x.agent, x]));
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

    // 차례 정보
    const ti = $('turnInfo');
    if (turns.length) {
      // 열린 차례마다 세 CLI 상태를 병렬로 보여 준다
      const lines = turns.map((t) => {
        const parts = t.slots.filter((x) => x.round === t.round || x.status === 'sent').map((x) => {
          const st = x.status === 'answered' && (x.verdict === 'pass' || x.verdict === 'repeat') ? '대기(새 내용 없음)' : (SLOT_TEXT[x.status] || x.status);
          let p = `${x.label} ${st}`;
          if (x.status === 'sent' && x.deadline) {
            const left = Math.max(0, Math.round((x.deadline - s.now) / 1000));
            p += `(${Math.floor(left / 60)}분 ${left % 60}초)`;
          }
          return p;
        });
        const rnd = t.kind === 'dev' ? '' : t.round ? ` 후속 ${t.round}/${t.maxRounds}` : ' 첫 의견';
        return `${t.name || (t.kind === 'dev' ? '개발' : '토론')}${rnd}${t.superseded ? '(새 발언 우선·후속 중단)' : ''}: ${parts.join(' · ')}`;
      });
      if (s.queued) lines.push(`대기 중인 내 메시지 ${s.queued}개`);
      ti.textContent = lines.join('\n');
      ti.hidden = false;
    } else if (s.queued) {
      ti.textContent = `대기 중인 내 메시지 ${s.queued}개`;
      ti.hidden = false;
    } else {
      ti.textContent = '';
      ti.hidden = true;
    }
    // 다른 방의 개발은 제목만 알린다(본문·근거는 그 방에서만)
    if (s.mode === 'dev' && s.dev && !s.dev.sameRoom) {
      ti.hidden = false;
      ti.textContent = `개발 진행 중: 다른 방 '${s.dev.roomTitle}' (D${s.dev.id}). 이 방의 발언은 공통 맥락으로만 전달되고 자동 후속은 열리지 않습니다.${ti.textContent ? `\n${ti.textContent}` : ''}`;
    }
    renderStatusSummary(s, turns);
    // 접힌 상태에서도 보여야 하는 경고(상태 상자 밖)
    const alerts = [];
    if (!s.serverHandle) alerts.push('⚠ 서버가 Orca 터미널 밖에서 실행 중: CLI 통신 불가');
    if (s.lastError) alerts.push(`서버 처리 오류: ${s.lastError}`);
    $('alertBox').textContent = alerts.join('\n');
    $('alertBox').hidden = !alerts.length;

    // 메시지
    const tl = $('timeline');
    const nearBottom = tl.scrollHeight - tl.scrollTop - tl.clientHeight < 80;
    if (!fresh.length && !tl.children.length) tl.append(el('p', 'empty', '이 방에는 아직 대화가 없습니다. 토론 주제를 보내 보세요.'));
    for (const m of fresh) {
      const empty = tl.querySelector('.empty');
      if (empty) empty.remove();
      const box = el('article', `msg ${m.author === 'user' ? 'user' : m.author === 'system' ? 'system' : m.author} ${m.kind === 'dev_report' ? 'dev_report' : ''}`);
      const meta = el('div', 'meta');
      meta.append(el('b', '', LABELS[m.author] || m.author));
      meta.append(el('span', '', new Date(m.createdAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })));
      if (m.kind === 'dev_report') meta.append(el('span', 'tag', '개발 보고'));
      if (m.late) meta.append(el('span', 'tag late', '지연 도착'));
      if (m.afterStop) meta.append(el('span', 'tag late', '중지 후 도착'));
      if (m.flag === 'superseded') meta.append(el('span', 'tag late', '이전 주제 후속'));
      if (m.flag === 'unlinked') meta.append(el('span', 'tag late', '근거 발언 미지정'));
      if (m.meta?.refs?.length) meta.append(el('span', 'tag', `↪ ${m.meta.refs.map((r) => `#${r}`).join(' ')}${m.meta.change ? ` · ${m.meta.change}` : ''}`));
      meta.append(el('span', 'msgid', `#${m.id}`));
      if (m.flag === 'suppressed') {
        // 반복·복붙은 새 발언으로 세지 않고 접어 둔다(내용은 보존)
        const d = el('details', 'body folded');
        d.append(el('summary', '', '반복이라 접음 (새 발언 아님)'), el('div', '', m.body));
        box.append(meta, d);
      } else {
        box.append(meta, el('div', 'body', m.body));
      }
      box.dataset.id = String(m.id);
      tl.append(box);
    }
    if (fresh.length && (nearBottom || fresh.some((m) => m.author === 'user'))) tl.scrollTop = tl.scrollHeight;

    // 버튼 상태
    const dev = s.mode === 'dev';
    const openDiscuss = turns.some((t) => t.kind !== 'dev');
    $('continueBtn').disabled = dev || openDiscuss || busy;
    $('devOpenBtn').disabled = dev || busy;
    const halted = !!s.halt && !s.anyRunning; // 전역: 모든 방 기준
    $('stopBtn').disabled = halted || busy;
    $('stopBtn').textContent = halted ? '■ 전체 스탑됨' : '■ 전체 스탑';
    renderHalt(s, halted);
    $('msgInput').placeholder = dev ? '개발 중: 보낸 메시지는 세 CLI에 공통 맥락으로 바로 전달됩니다(코딩 지시 아님)' : '토론 주제나 의견을 입력하세요 (세 CLI에 동시에 전달)';
    const el2 = s.devEligibility || {};
    $('devEligibility').textContent = el2.ok ? '전환 가능: 세 참가자의 토론 답장이 기록되었습니다.' : `아직 전환할 수 없음: ${el2.reason || ''}`;
    $('devStartBtn').disabled = !el2.ok || busy;
  }

  // 접힌 상태 상자의 한 줄 요약. details 요소는 다시 만들지 않으므로 폴링 중에도 펼침 상태가 유지된다.
  function renderStatusSummary(s, turns) {
    const ag = s.agents || [];
    const on = ag.filter((a) => a.connected === true).length;
    const parts = [`AI ${on}/${ag.length} 연결`];
    if (ag.some((a) => a.connected === false)) parts.push('연결 끊김 있음');
    const open = turns.flatMap((t) => t.slots).filter((x) => x.status === 'sent' || x.status === 'pending').length;
    const last = turns.at(-1);
    if (last) parts.push(last.kind === 'dev' ? '개발 진행 중' : last.round ? `후속 ${last.round}/${last.maxRounds}` : '첫 의견');
    if (open) parts.push(`답장 대기 ${open}`);
    if (turns.some((t) => t.slots.some((x) => x.status === 'timeout' || x.status === 'failed'))) parts.push('미응답·실패 있음');
    if (s.mode === 'dev' && s.dev && !s.dev.sameRoom) parts.push(`다른 방 '${s.dev.roomTitle}' 개발 중`);
    if (s.queued) parts.push(`대기 메시지 ${s.queued}`);
    if (!turns.length && !s.queued) parts.push('진행 중 토론 없음');
    $('statusSummary').textContent = parts.join(' · ');
  }

  // 원격 수신 중지(서버 진행 멈춤)와 CLI 실제 실행 중단(미확인)을 구분해 보여 준다.
  function renderHalt(s, halted) {
    const d = s.dev;
    const unconfirmed = !!d?.execUnconfirmed;
    $('haltBox').hidden = !halted && !unconfirmed;
    const lines = [];
    if (halted) {
      lines.push(`전체 스탑됨 ${new Date(s.halt.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} · 모든 방의 원격 수신 중지: 서버가 다음 발언·대기열을 진행하지 않습니다.`);
      if (s.queued) lines.push(`대기 중인 내 메시지 ${s.queued}개는 보존되어 있습니다.`);
      lines.push("이 방에서 새 메시지를 보내거나 '토론 계속'을 누르면 이 방만 다시 시작합니다. 다른 방은 자동 재개되지 않습니다.");
    }
    if (unconfirmed) {
      const it = { sending: '전송 중', sent: '전송 접수됨', failed: '전송 실패' }[d.interruptStatus] || '아직 보내지 않음';
      lines.push(`개발 D${d.id}${d.sameRoom ? '' : `(방 '${d.roomTitle}')`} · Claude CLI 실제 실행 중단: 미확인 (Orca 중단 요청: ${it}). 종료 확인 전에는 새 개발을 시작할 수 없습니다.`);
    }
    $('haltText').textContent = lines.join('\n');
    $('devEndBtn').hidden = !unconfirmed;
    $('devEndBtn').disabled = busy;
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

  // ---------- 대화 영역 높이 변화 ----------
  // 맨 아래를 읽고 있었다면 상태 펼침·입력창 커짐·패널 열림으로 높이가 바뀌어도 맨 아래를 유지한다.
  // 위로 올려 읽는 중이면 위치를 건드리지 않는다.
  const tlEl = $('timeline');
  let stickBottom = true;
  tlEl.addEventListener('scroll', () => { stickBottom = tlEl.scrollHeight - tlEl.scrollTop - tlEl.clientHeight < 80; });
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => { if (stickBottom) tlEl.scrollTop = tlEl.scrollHeight; }).observe(tlEl);
  }

  // 입력창: 기본 한 줄, 내용에 따라 최대 100px까지
  const INPUT_MAX = 100;
  function fitInput() {
    const t = $('msgInput');
    if (t.value === '') { t.style.height = '40px'; t.style.overflowY = 'hidden'; return; } // 빈 입력은 안내 문구 줄 수와 무관하게 한 줄 높이
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, INPUT_MAX)}px`;
    t.style.overflowY = t.scrollHeight > INPUT_MAX ? 'auto' : 'hidden';
  }
  $('msgInput').addEventListener('input', fitInput);

  // ---------- 동작 ----------
  $('sendBtn').addEventListener('click', () => act(async () => {
    const raw = $('msgInput').value;
    const text = raw.trim();
    if (!text) return;
    const room = roomId;
    const r = await api('/api/messages', { method: 'POST', body: { text, roomId: room } });
    // 전송 중 방을 바꿨으면 새 방 입력창은 건드리지 않고, 보낸 방의 보관 문장만 지운다
    if (roomId === room) {
      if ($('msgInput').value === raw) { $('msgInput').value = ''; fitInput(); }
    } else if (drafts.get(room) === raw) {
      drafts.delete(room);
    }
    if (roomId === room) setNote(r.note || r.reason || '');
  }));
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('sendBtn').click();
  });
  $('continueBtn').addEventListener('click', () => act(() => api('/api/discuss/continue', { method: 'POST', body: { roomId } })));
  $('devOpenBtn').addEventListener('click', () => { $('devPanel').hidden = false; $('devGoal').focus(); });
  $('devCancelBtn').addEventListener('click', () => { $('devPanel').hidden = true; });
  $('devStartBtn').addEventListener('click', () => act(async () => {
    if (!$('devConfirm').checked) throw new Error('승인 확인란을 체크하세요');
    await api('/api/dev/start', {
      method: 'POST',
      body: { goal: $('devGoal').value, files: $('devFiles').value, verify: $('devVerify').value, confirm: true, roomId },
    });
    $('devPanel').hidden = true;
    $('devConfirm').checked = false;
  }));
  // 스탑은 확인창 없이 즉시 보낸다(되돌리기: 새 메시지나 '토론 계속'). 진행 중인 다른 동작과 무관하게 보낸다.
  let stopping = false;
  async function doStop(say) {
    if (stopping) return;
    stopping = true;
    $('stopBtn').disabled = true;
    $('devStopBtn2').disabled = true;
    try {
      const r = await api('/api/stop', { method: 'POST', body: { roomId } });
      say(r.already ? '이미 전체 스탑 상태입니다.' : r.devId
        ? (r.execUnconfirmed ? '모든 방을 스탑했습니다(개발 포함). Claude 실제 실행 종료는 아직 확인되지 않았습니다.' : '모든 방을 스탑했습니다(개발 포함).')
        : '모든 방을 스탑했습니다. 서버의 자동 진행이 멈췄습니다.');
    } catch (err) {
      say(err.message, true);
    } finally {
      stopping = false;
      $('devStopBtn2').disabled = false;
      startPolling();
      devPoller.kick();
    }
  }
  $('stopBtn').addEventListener('click', () => doStop(setNote));
  $('devStopBtn2').addEventListener('click', () => doStop((t) => { $('devViewMsg').textContent = t; }));
  const confirmEnded = () => act(async () => {
    if (!confirm('Claude 터미널에서 실행이 끝난 것을 직접 확인했나요? 확인하면 새 개발을 시작할 수 있게 됩니다.')) return;
    await api('/api/dev/confirm-ended', { method: 'POST', body: { confirm: true } });
    devPoller.kick();
  });
  $('devEndBtn').addEventListener('click', confirmEnded);
  $('devEndBtn2').addEventListener('click', confirmEnded);

  // ---------- 개발 보기(DISC-008) ----------
  // 서버가 실제로 받은 사실만 시각·출처와 함께 보여 준다. 진척률·성공은 추정하지 않는다.
  const DEV_STATUS = { running: '진행 중', reported: '완료 보고 수신', timeout: '시간 초과', failed: '전송 실패', stopped: '중지됨' };
  const STAGE = { planning: '계획', coding: '코딩', testing: '테스트', blocked: '막힘' };
  const EV_FLAG = { late: '지연 도착', after_stop: '중지 후 도착', superseded: '이전 주제 후 도착', after_report: '완료 보고 뒤 도착', invalid: '형식 오류' };
  const RESULT = { pass: '통과', partial: '일부', fail: '실패' };
  let devData = null;
  let devSel = null; // 선택한 개발 id
  let devSig = '';
  let frameUrl = null;
  let devMode = ['both', 'progress', 'preview'].includes(load('airoom.devMode')) ? load('airoom.devMode') : 'both';
  $('devViewMode').value = devMode;
  const fmtT = (t) => (t ? new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

  const devPoller = createPoller({
    fetchState: (room, _after, signal) => api(`/api/devs?roomId=${room}`, { signal }),
    onState: (d, _fresh, room) => { if (room === roomId) renderDevView(d); },
    onError: (err) => { if (token && err.name !== 'AbortError') $('devViewMsg').textContent = err.message; },
    delay: () => (document.hidden ? 15000 : 4000),
  });

  function removeFrame() {
    $('devFrameBox').textContent = '';
    frameUrl = null;
    $('devPreviewShow').hidden = false;
    $('devPreviewHide').hidden = true;
  }
  // 미리보기 링크·안내를 초기 상태로: 다른 방·개발의 주소가 DOM에 남지 않게 href 속성까지 지운다
  function clearPreview() {
    removeFrame();
    $('devPreviewOpen').removeAttribute('href');
    $('devPreviewLinks').hidden = true;
    $('devPreviewNone').hidden = false;
  }
  function resetDevView() {
    devPoller.stop();
    devData = null;
    devSel = null;
    devSig = '';
    removeFrame();
    $('devDetail').textContent = '';
    $('devPick').textContent = '';
    $('devBanner').textContent = '';
    $('devViewMsg').textContent = '';
    $('devPreview').hidden = true;
    clearPreview();
  }

  function renderDevView(d) {
    devData = d;
    $('devViewMsg').textContent = '';
    // 전역 배너: 다른 방 개발은 본문 없이 방 제목·번호만
    const a = d.activeDev;
    const parts = [];
    if (a) parts.push(a.sameRoom ? `개발 D${a.id} ${DEV_STATUS[a.status] || a.status}(이 방)` : `다른 방 '${a.roomTitle}'에서 개발 D${a.id} ${DEV_STATUS[a.status] || a.status}`);
    else parts.push('진행 중인 개발 없음');
    if (a?.execUnconfirmed) parts.push('⚠ Claude 실제 실행 종료 미확인');
    if (d.halt) parts.push('전체 스탑 상태');
    $('devBanner').textContent = parts.join(' · ');
    $('devBanner').classList.toggle('warn', !!(a?.execUnconfirmed || d.halt));
    $('devEndBtn2').hidden = !a?.execUnconfirmed;
    // 개발 선택
    const pick = $('devPick');
    const ids = d.devs.map((x) => x.id);
    if (pick.dataset.sig !== ids.join(',')) {
      pick.dataset.sig = ids.join(',');
      pick.textContent = '';
      for (const x of d.devs) {
        const o = el('option', '', `D${x.id} · ${DEV_STATUS[x.status] || x.status} · ${fmtT(x.approvedAt)}`);
        o.value = String(x.id);
        pick.append(o);
      }
    }
    if (!ids.includes(devSel)) { if (devSel !== null) removeFrame(); devSel = ids[0] ?? null; devSig = ''; }
    if (devSel !== null) pick.value = String(devSel);
    pick.hidden = !ids.length;
    const dev = d.devs.find((x) => x.id === devSel) || null;
    const sig = JSON.stringify([dev, devMode]);
    if (sig !== devSig) { devSig = sig; renderDevDetail(dev); }
    renderPreview(dev);
    $('devRecordBox').hidden = !dev;
  }

  function line(dl, k, v) {
    dl.append(el('dt', '', k));
    dl.append(el('dd', '', v));
  }

  function renderDevDetail(dev) {
    const box = $('devDetail');
    box.textContent = '';
    if (!dev) { box.append(el('p', 'note', '이 방에는 개발 기록이 없습니다.')); return; }
    if (devMode === 'preview') return;
    const plan = el('dl', 'devplan');
    line(plan, '목표', dev.goal);
    line(plan, '파일 범위', dev.files);
    line(plan, '검증 방법', dev.verify);
    line(plan, '담당', dev.assignee);
    line(plan, '승인', `${fmtT(dev.approvedAt)} · ${dev.approvedBy} (근거 #${dev.discussionVersion}까지)`);
    box.append(plan);

    // 관측 상태: 단계별로 따로, 각 시각과 출처
    const obs = el('ol', 'devobs');
    const step = (name, text, cls = '') => { const li = el('li', cls); li.append(el('b', '', name), document.createTextNode(` ${text}`)); obs.append(li); };
    const dsp = dev.dispatch;
    step('전달', dsp ? (dsp.sentAt ? `Orca 전송 접수 ${fmtT(dsp.sentAt)} (상대가 읽었다는 뜻은 아님)` : (SLOT_TEXT[dsp.status] || dsp.status)) : '전송 기록 없음');
    const okProg = dev.progress.filter((e) => e.flag !== 'invalid');
    step('진행 보고', dev.progress.length
      ? `${okProg.length}건${dev.progress.length > okProg.length ? ` (+형식 오류 ${dev.progress.length - okProg.length})` : ''} · 마지막 ${fmtT(dev.progress.at(-1).createdAt)} · 담당 자기 보고`
      : '중간 진행 기록 없음(이 기능 이전 개발이거나 보고가 오지 않음)');
    const rep = dev.reports.at(-1);
    step('완료 보고', rep ? `수신 ${fmtT(rep.createdAt)} · 메시지 #${rep.messageId}${rep.flag ? ` (${EV_FLAG[rep.flag] || rep.flag})` : ''} · 완료 보고는 실제 동작 확인이 아닙니다` : '아직 없음');
    const v = dev.verifies.at(-1);
    step('실제 동작 확인', v ? `${RESULT[v.data.result] || v.data.result} · ${fmtT(v.createdAt)} · 로그인 사용자 기록` : '미기록', v?.data.result === 'pass' ? 'ok' : v ? 'warn' : '');
    const dp = dev.deploys.at(-1);
    step('온라인 반영', dp ? `${RESULT[dp.data.result] || dp.data.result} · ${fmtT(dp.createdAt)}${dp.data.url ? ` · ${dp.data.url}` : ''} · 로그인 사용자 기록` : '미기록');
    const st = [DEV_STATUS[dev.status] || dev.status];
    if (dev.stopRequestedAt) st.push(`스탑 ${fmtT(dev.stopRequestedAt)}`);
    if (dev.finishedAt) st.push(`종료 ${fmtT(dev.finishedAt)}`);
    if (dev.execUnconfirmed) st.push('Claude 실제 실행 종료 미확인');
    step('개발 상태', st.join(' · '), dev.execUnconfirmed ? 'warn' : '');
    box.append(obs);

    // 진행 보고 카드
    if (dev.progress.length) {
      const sec = el('section', 'devprog');
      sec.append(el('h3', '', '진행 보고 (담당 자기 보고)'));
      for (const e of dev.progress) {
        const c = el('div', `progcard${e.flag === 'invalid' ? ' invalid' : ''}`);
        const head = `${fmtT(e.createdAt)} · ${e.flag === 'invalid' ? '형식 오류' : (STAGE[e.data.stage] || e.data.stage)}${e.flag && e.flag !== 'invalid' ? ` · ${EV_FLAG[e.flag] || e.flag}` : ''}`;
        c.append(el('div', 'meta', head));
        if (e.flag === 'invalid') c.append(el('p', '', `보고 형식이 맞지 않아 내용을 표시하지 않습니다: ${e.data.error || ''}`));
        else {
          c.append(el('p', '', e.data.summary));
          if (e.data.files?.length) c.append(el('p', 'files', `파일: ${e.data.files.join(', ')}`));
          if (e.data.testNote) c.append(el('p', 'files', `테스트: ${e.data.testNote}`));
        }
        sec.append(c);
      }
      box.append(sec);
    }
    // 확인·반영 기록
    const recs = [...dev.verifies, ...dev.deploys].sort((x, y) => x.id - y.id);
    if (recs.length) {
      const sec = el('section', 'devprog');
      sec.append(el('h3', '', '확인·반영 기록 (로그인 사용자 기록)'));
      for (const e of recs) {
        const c = el('div', 'progcard');
        c.append(el('div', 'meta', `${fmtT(e.createdAt)} · ${e.kind === 'verify' ? '실제 동작 확인' : '온라인 반영'} · ${RESULT[e.data.result] || e.data.result}`));
        if (e.data.note) c.append(el('p', '', e.data.note));
        if (e.data.url) c.append(el('p', 'files', e.data.url));
        sec.append(c);
      }
      box.append(sec);
    }
    // 완료 보고 원문(접힘)
    for (const r of dev.reports) {
      const det = el('details', 'devreport');
      det.append(el('summary', '', `완료 보고 원문 · #${r.messageId} · ${fmtT(r.createdAt)}`));
      det.append(el('pre', '', r.body));
      box.append(det);
    }
  }

  function renderPreview(dev) {
    const show = !!dev && devMode !== 'progress';
    $('devPreview').hidden = !show;
    const url = show ? dev.previewUrl : null;
    if (!url) { clearPreview(); return; } // 개발 없음·진행만 보기·주소 없음: 링크 주소도 남기지 않음
    $('devPreviewNone').hidden = true;
    $('devPreviewLinks').hidden = false;
    if (frameUrl && frameUrl !== url) removeFrame(); // 주소가 바뀌면 옛 화면 제거
    if ($('devPreviewOpen').getAttribute('href') !== url) $('devPreviewOpen').setAttribute('href', url); // 폴링마다 다시 쓰지 않음
  }

  $('devPreviewShow').addEventListener('click', () => {
    const dev = devData?.devs.find((x) => x.id === devSel);
    const url = dev?.previewUrl;
    if (!url || frameUrl === url) return;
    removeFrame();
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts allow-downloads'); // 동일 출처 권한은 주지 않음
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.setAttribute('title', `개발 D${dev.id} 미리보기`);
    f.src = url;
    $('devFrameBox').append(f);
    frameUrl = url;
    $('devPreviewShow').hidden = true;
    $('devPreviewHide').hidden = false;
  });
  $('devPreviewHide').addEventListener('click', removeFrame);
  $('devPick').addEventListener('change', (e) => {
    devSel = Number(e.target.value);
    devSig = '';
    removeFrame();
    if (devData) renderDevView(devData);
  });
  $('devViewMode').addEventListener('change', (e) => {
    devMode = e.target.value;
    store('airoom.devMode', devMode);
    devSig = '';
    if (devData) renderDevView(devData);
  });
  const syncRecKind = () => { $('recUrlLabel').hidden = $('recKind').value !== 'deploy'; };
  $('recKind').addEventListener('change', syncRecKind);
  syncRecKind();
  let recSaving = false;
  $('devRecordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (recSaving || devSel === null) return;
    const kind = $('recKind').value;
    const body = { roomId, devId: devSel, kind, result: $('recResult').value, note: $('recNote').value.trim() };
    if (kind === 'deploy' && $('recUrl').value.trim()) body.url = $('recUrl').value.trim();
    recSaving = true;
    $('recSaveBtn').disabled = true;
    try {
      await api('/api/devs/record', { method: 'POST', body });
      $('recNote').value = '';
      $('recUrl').value = '';
      $('recMsg').textContent = '기록했습니다.';
      $('recMsg').classList.remove('err');
      devPoller.kick();
    } catch (err) {
      $('recMsg').textContent = err.message;
      $('recMsg').classList.add('err');
    } finally {
      recSaving = false;
      $('recSaveBtn').disabled = false;
    }
  });

  updateSessionBox();
  showTab('login');
})();
