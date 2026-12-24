// 발주서 정리기 화면. 네트워크 요청을 하지 않는다(CSP connect-src 'none').
(function () {
  'use strict';
  const O = window.OrderCheck;
  const CFG = window.ORDER_CHECK_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  let result = null; // { items, lines, statedTotal, ... }

  $('refYear').value = new Date().getFullYear();

  // 예시 버튼
  for (const s of window.OrderCheckSamples || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = s.label;
    b.addEventListener('click', () => { $('src').value = s.text; run(); });
    $('sampleBtns').append(b);
  }

  $('runBtn').addEventListener('click', run);
  $('src').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); });
  $('clearBtn').addEventListener('click', () => {
    $('src').value = '';
    result = null;
    $('outCard').hidden = true;
    $('linesCard').hidden = true;
    $('src').focus();
  });
  $('fileIn').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { alertMsg('2MB 이하 글자 파일만 열 수 있습니다.'); return; }
    const buf = await f.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buf);
    // 엑셀 '다른 이름으로 저장(CSV)'은 EUC-KR일 수 있다: 깨짐 문자가 많으면 다시 해석
    if ((text.match(/\ufffd/g) || []).length > 3) {
      try { text = new TextDecoder('euc-kr').decode(buf); } catch { /* 지원 안 하면 그대로 */ }
    }
    $('src').value = text.replace(/^\ufeff/, '');
    run();
  });

  function alertMsg(t) { $('copyMsg').textContent = t; }

  function run() {
    const text = $('src').value;
    if (!text.trim()) { $('src').focus(); return; }
    const refYear = Number($('refYear').value) || new Date().getFullYear();
    result = O.parseOrder(text, { refYear });
    renderAll();
    $('outCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function renderAll() {
    $('outCard').hidden = false;
    $('linesCard').hidden = false;
    renderTable();
    renderLines();
  }

  function recheck() {
    const c = O.checkOrder(result);
    // 요약
    const warn = c.counts.warn;
    $('summary').textContent = `품목 ${c.counts.items}개 · ${warn ? `확인할 점 ${warn}개` : '눈에 띄는 문제 없음'}${result.format !== 'text' ? ` · 형식: ${({ excel: '엑셀 표', csv: 'CSV', table: '표' })[result.format]}` : ''}`;
    $('summary').className = `summary ${warn ? 'warn' : 'ok'}`;
    const gi = $('globalIssues');
    gi.textContent = '';
    for (const g of c.global) gi.append(el('li', g.level, g.text));
    $('sumCell').textContent = c.sum == null ? '일부 금액 모름' : `${O.fmtNum(c.sum)}원`;
    // 행별 확인할 점
    const rows = $('tbl').tBodies[0].rows;
    c.itemIssues.forEach((iss, i) => {
      const cell = rows[i]?.querySelector('.iss');
      if (!cell) return;
      cell.textContent = '';
      for (const x of iss) cell.append(el('span', `tag ${x.level}`, x.text));
      rows[i].classList.toggle('haswarn', iss.some((x) => x.level === 'warn'));
    });
    return c;
  }

  const FIELDS = [
    { key: 'name', label: '품목', type: 'text' },
    { key: 'qty', label: '수량', type: 'num' },
    { key: 'unit', label: '단위', type: 'text' },
    { key: 'price', label: '단가', type: 'num' },
    { key: 'amount', label: '금액', type: 'num' },
    { key: 'due', label: '납기', type: 'due' },
  ];

  function cellValue(it, f) {
    if (f.type === 'num') return it[f.key] == null ? '' : O.fmtNum(it[f.key]);
    if (f.type === 'due') return it.due || it.dueRaw || '';
    return it[f.key] || '';
  }

  function renderTable() {
    const tb = $('tbl').tBodies[0];
    tb.textContent = '';
    result.items.forEach((it, i) => {
      const tr = el('tr');
      tr.append(el('td', 'r muted', String(i + 1)));
      for (const f of FIELDS) {
        const td = el('td', f.type === 'num' ? 'r' : '');
        const inp = document.createElement('input');
        inp.value = cellValue(it, f);
        inp.setAttribute('aria-label', `${i + 1}번 ${f.label}`);
        if (f.type === 'num') inp.inputMode = 'decimal';
        inp.className = `c-${f.key}`;
        inp.addEventListener('change', () => { applyEdit(i, f, inp); });
        td.append(inp);
        tr.append(td);
      }
      const src = el('td', 'muted');
      if (it.line) {
        const a = el('button', 'linkbtn', `${it.line}행`);
        a.type = 'button';
        a.title = '원문에서 보기';
        a.addEventListener('click', () => focusLine(it.line));
        src.append(a);
      }
      tr.append(src);
      tr.append(el('td', 'iss'));
      const del = el('td');
      const db = el('button', 'del', '×');
      db.type = 'button';
      db.setAttribute('aria-label', `${i + 1}번 품목 삭제`);
      db.addEventListener('click', () => { result.items.splice(i, 1); renderTable(); });
      del.append(db);
      tr.append(del);
      tb.append(tr);
    });
    recheck();
  }

  function applyEdit(i, f, inp) {
    const it = result.items[i];
    const v = inp.value.trim();
    if (f.type === 'num') {
      const n = v === '' ? null : O.parseMoney(v);
      if (v !== '' && n == null) { inp.classList.add('bad'); return; }
      inp.classList.remove('bad');
      it[f.key] = n;
      inp.value = n == null ? '' : O.fmtNum(n);
    } else if (f.type === 'due') {
      const d = v ? O.findDate(v, Number($('refYear').value) || new Date().getFullYear()) : null;
      it.dueRaw = v;
      it.due = d && !d.relative ? d.value : null;
      it.dueRelative = !!(d && d.relative);
      it.dueUnparsed = !!(v && !d);
      it.dueFromCommon = false;
      if (it.due) inp.value = it.due;
    } else {
      it[f.key] = v;
    }
    recheck();
  }

  $('addRowBtn').addEventListener('click', () => {
    if (!result) return;
    result.items.push({ name: '', qty: null, unit: '', price: null, amount: null, due: null, dueRaw: '', dueRelative: false, dueFromCommon: false, line: null });
    renderTable();
    const rows = $('tbl').tBodies[0].rows;
    rows[rows.length - 1].querySelector('input').focus();
  });

  function renderLines() {
    const ol = $('lines');
    ol.textContent = '';
    for (const l of result.lines) {
      if (l.status === 'blank' && !l.text.trim()) continue;
      const li = el('li', `ln ${l.status === 'item' ? 'item' : l.status === 'unparsed' ? 'unparsed' : (l.status === 'due' || l.status === 'total' || l.status === 'header') ? 'meta' : 'ignored'}`);
      li.id = `ln-${l.no}`;
      li.append(el('span', 'no', String(l.no)));
      li.append(el('span', 'tx', l.text));
      const why = l.status === 'item' ? (l.merged ? '앞뒤 줄과 합침' : (l.count > 1 ? `품목 ${l.count}개` : ''))
        : l.status === 'unparsed' ? '수량·단위를 못 찾음' : l.status === 'due' ? '납기' : l.status === 'total' ? '합계' : l.status === 'header' ? '표 머리글' : (l.reason || '');
      if (why) li.append(el('span', 'why', why));
      ol.append(li);
    }
  }

  function focusLine(no) {
    const li = $(`ln-${no}`);
    if (!li) return;
    li.scrollIntoView({ behavior: 'smooth', block: 'center' });
    li.classList.add('flash');
    setTimeout(() => li.classList.remove('flash'), 1500);
  }

  // 내보내기
  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }
  $('csvBtn').addEventListener('click', () => {
    if (!result) return;
    const csv = O.toCSV(result, O.checkOrder(result));
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `주문표-${stamp()}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    alertMsg('CSV를 내려받았습니다.');
  });
  $('copyBtn').addEventListener('click', async () => {
    if (!result) return;
    const tsv = O.toTSV(result, O.checkOrder(result));
    try {
      await navigator.clipboard.writeText(tsv);
      alertMsg('복사했습니다. 엑셀에 붙여넣으세요.');
    } catch {
      // 클립보드 권한이 없으면 원문 칸에 보여 주고 직접 복사하게 한다
      $('interestMsg').hidden = false;
      $('interestMsg').textContent = tsv;
      alertMsg('자동 복사가 막혔습니다. 아래 상자에서 직접 복사하세요.');
      $('interestMsg').scrollIntoView({ block: 'center' });
    }
  });

  // 관심 표시: 아무것도 전송하지 않는다. 내용을 만들어 복사하거나(설정 시) 메일 앱을 연다
  if (CFG.contactEmail) $('contactHint').textContent = '메일로 보내기를 누르면 메일 앱이 열립니다. 보내기 전에 내용을 확인하세요. 발주 원문은 포함하지 않습니다.';
  $('makeMsgBtn').addEventListener('click', () => {
    const want = document.querySelector('input[name="want"]:checked')?.value || '(선택 안 함)';
    const n = result ? result.items.length : 0;
    const body = [
      `[${CFG.serviceName || '발주서 정리기'} 관심 표시]`,
      `의향: ${want}`,
      `한 달 처리 건수: ${$('monthly').value.trim() || '(미기입)'}`,
      `필요한 기능: ${$('wish').value.trim() || '(미기입)'}`,
      `시험한 발주서 품목 수: ${n}`,
      '회사명·연락처: ',
    ].join('\n');
    $('interestMsg').hidden = false;
    $('interestMsg').textContent = body;
    if (CFG.contactEmail) {
      const a = $('mailLink');
      a.hidden = false;
      a.href = `mailto:${encodeURIComponent(CFG.contactEmail)}?subject=${encodeURIComponent('발주서 정리기 관심 표시')}&body=${encodeURIComponent(body)}`;
    }
    navigator.clipboard?.writeText(body).then(() => { $('contactHint').textContent = '내용을 복사했습니다. 안내받은 연락처로 보내 주세요.'; }, () => {});
  });
})();
