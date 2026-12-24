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
  $('stopBtn').addEventListener('click', async () => {
    if (stopping) return;
    stopping = true;
    $('stopBtn').disabled = true;
    try {
      const r = await api('/api/stop', { method: 'POST', body: { roomId } });
      setNote(r.already ? '이미 전체 스탑 상태입니다.' : r.devId
        ? (r.execUnconfirmed ? '모든 방을 스탑했습니다(개발 포함). Claude 실제 실행 종료는 아직 확인되지 않았습니다.' : '모든 방을 스탑했습니다(개발 포함).')
        : '모든 방을 스탑했습니다. 서버의 자동 진행이 멈췄습니다.');
    } catch (err) {
      setNote(err.message, true);
    } finally {
      stopping = false;
      startPolling();
    }
  });
  $('devEndBtn').addEventListener('click', () => act(async () => {
    if (!confirm('Claude 터미널에서 실행이 끝난 것을 직접 확인했나요? 확인하면 새 개발을 시작할 수 있게 됩니다.')) return;
    await api('/api/dev/confirm-ended', { method: 'POST', body: { confirm: true } });
  }));

  updateSessionBox();
  showTab('login');
})();
