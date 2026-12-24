/*
 * 발주서 정리기 — 파서와 검사 (브라우저·Node 공용, 외부 의존성 없음)
 * 입력: 메일·카톡·엑셀에서 복사한 발주 텍스트
 * 출력: 품목 표 + 원문 줄별 사용 여부 + 확인할 점(누락·불일치)
 * 모든 처리는 이 파일 안의 순수 함수다. 네트워크를 쓰지 않는다.
 */
(function (root) {
  'use strict';

  // 포장·개수 단위(수량으로 우선 해석)
  const COUNT_UNITS = [
    '포대', '박스', '상자', '케이스', '세트', '켤레', '묶음', '다스', '롤', '팩', '병', '캔', '봉', '포', '개', '장', '권', '대', '통', '판', '매', '부', '본', '줄', '망', '타', '건', '식', '벌', '알', '정',
    'box', 'boxes', 'ea', 'set', 'sets', 'pcs', 'pc', 'ctn', 'pack', 'roll', 'unit', 'units',
  ];
  // 측정 단위(규격일 수도 있어 포장 단위가 없을 때만 수량으로 해석)
  const MEASURE_UNITS = ['kg', 'mg', 'ml', 'cm', 'mm', 'g', 'l', 'm', '톤', '리터', '킬로'];
  const ALL_UNITS = [...COUNT_UNITS, ...MEASURE_UNITS].sort((a, b) => b.length - a.length);
  const UNIT_RE = ALL_UNITS.map((u) => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const NUM = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?';

  const HEADER_KEYS = {
    name: /^(품목|품명|상품명|제품명|자재명|항목|내역|item|product|description)$/i,
    spec: /^(규격|사양|spec|옵션)$/i,
    qty: /^(수량|발주수량|주문수량|qty|quantity)$/i,
    unit: /^(단위|unit)$/i,
    price: /^(단가|가격|unit\s*price|price)$/i,
    amount: /^(금액|공급가액|공급가|합계금액|amount|total)$/i,
    due: /^(납기|납기일|납품일|배송일|입고일|희망일|due|delivery)$/i,
    note: /^(비고|메모|note|remarks?)$/i,
  };

  const REQUEST_WORDS = /(부탁(드립니다|드려요|해요|합니다)?|보내\s*주(세요|십시오)|주문(합니다|할게요|요청)?|발주(합니다|요청)?|요청(드립니다|합니다)?|주세요|드립니다|입니다|해\s*주세요|필요합니다|필요해요)\s*[.!~]*$/;
  const RELATIVE_DATE = /(오늘|내일|모레|글피|이번\s*주|다음\s*주|금주|차주|주말|월말|월초|asap|ASAP|급히|최대한\s*빨리|빠른\s*시일)/;

  function toNumber(s) {
    if (s == null) return null;
    const n = Number(String(s).replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  /** "2만5천", "25,000", "3.5만" 같은 한국식 금액 → 숫자 */
  function parseMoney(s) {
    if (s == null) return null;
    const t = String(s).replace(/[,\s원₩]/g, '');
    if (!t) return null;
    if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
    const m = t.match(/^(?:(\d+(?:\.\d+)?)억)?(?:(\d+(?:\.\d+)?)천만)?(?:(\d+(?:\.\d+)?)백만)?(?:(\d+(?:\.\d+)?)만)?(?:(\d+(?:\.\d+)?)천)?(?:(\d+(?:\.\d+)?)백)?(\d+)?$/);
    if (!m || !m.slice(1).some(Boolean)) return null;
    const [, eok, cheonman, baekman, man, cheon, baek, rest] = m;
    const v = (Number(eok || 0) * 1e8) + (Number(cheonman || 0) * 1e7) + (Number(baekman || 0) * 1e6)
      + (Number(man || 0) * 1e4) + (Number(cheon || 0) * 1e3) + (Number(baek || 0) * 100) + Number(rest || 0);
    return Math.round(v);
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  /**
   * 날짜 찾기. refYear: 연도가 없을 때 붙일 해. 반환 { value: 'YYYY-MM-DD' | null, raw, relative, index, length }
   */
  function findDate(text, refYear) {
    const pats = [
      { re: /(20\d{2})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?/, y: 1, m: 2, d: 3 },
      { re: /(\d{1,2})\s*월\s*(\d{1,2})\s*일/, m: 1, d: 2 },
      { re: /(?<![\d.,])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d/])/, m: 1, d: 2 },
      // 12.30 형식은 소수와 헷갈리므로 납기·까지 같은 단서가 있을 때만
      { re: /(?:납기|납품|배송|입고|도착)\s*[:：]?\s*(\d{1,2})\.(\d{1,2})(?!\d)|(?<![\d,])(\d{1,2})\.(\d{1,2})\s*(?:까지|일까지|도착|납품)/, dotted: true },
    ];
    for (const p of pats) {
      const m = text.match(p.re);
      if (!m) continue;
      let y; let mo; let d;
      if (p.dotted) {
        mo = Number(m[1] ?? m[3]);
        d = Number(m[2] ?? m[4]);
        y = refYear;
      } else {
        y = p.y ? Number(m[p.y]) : refYear;
        mo = Number(m[p.m]);
        d = Number(m[p.d]);
      }
      if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
      return { value: `${y}-${pad(mo)}-${pad(d)}`, raw: m[0], relative: false, index: m.index, length: m[0].length };
    }
    const r = text.match(RELATIVE_DATE);
    if (r) return { value: null, raw: r[0], relative: true, index: r.index, length: r[0].length };
    return null;
  }

  function normalizeLine(line) {
    return String(line)
      .replace(/\u00a0/g, ' ')
      .replace(/[，]/g, ',')
      .replace(/[：]/g, ':')
      .replace(/[×✕✖]/g, 'x')
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      // 카톡 내보내기·복사 접두어: "[홍길동] [오후 3:12] ", "2026. 12. 23. 오후 3:12, 홍길동 : "
      .replace(/^\s*\[[^\]]{1,30}\]\s*\[(?:오전|오후)\s*\d{1,2}:\d{2}\]\s*/, '')
      .replace(/^\s*20\d{2}\.\s*\d{1,2}\.\s*\d{1,2}\.?\s*(?:오전|오후)\s*\d{1,2}:\d{2},\s*[^:]{1,30}\s:\s*/, '')
      .trim();
  }

  function cleanName(s) {
    let t = s
      .replace(/^\s*(?:\d{1,3}\s*[.)]\s*|[-*•·▶▷■□○●◦→]\s*|[①-⑳]\s*|\(\d{1,3}\)\s*)/, '')
      .replace(/(수량|단가|금액|납기|납품일|배송일|가격|품목|품명)\s*:?/g, ' ')
      .replace(REQUEST_WORDS, '')
      .replace(/\b(?:각|총)\s*$/, '')
      .replace(/[@]/g, ' ')
      .replace(/\(\s*\)/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    t = t.replace(/^[\s\-–—/|,:;]+|[\s\-–—/|,:;]+$/g, '').trim();
    return t;
  }

  /** 줄에서 수량 후보들을 찾는다: [{ qty, unit, index, length, measure }] */
  function findQtyTokens(text) {
    const out = [];
    const re = new RegExp(`(?:(?:(?<![a-z0-9가-힣])x|\\*)\\s*(${NUM})(?:\\s*(${UNIT_RE}))?(?![a-z가-힣\\d])|(${NUM})\\s*(${UNIT_RE})(?![a-z가-힣]))`, 'gi');
    let m;
    while ((m = re.exec(text))) {
      const qty = toNumber(m[1] ?? m[3]);
      const unitRaw = m[2] ?? m[4] ?? '';
      const unit = unitRaw.toLowerCase();
      // 원(돈)과 붙은 숫자는 제외: "25,000원"은 위 정규식에서 단위가 아니어서 잡히지 않음
      const measure = MEASURE_UNITS.includes(unit);
      out.push({ qty, unit: unitRaw ? normalizeUnit(unitRaw) : '', index: m.index, length: m[0].length, measure, byX: m[1] != null });
    }
    // "수량: 10" / "수량 10"
    const k = text.match(new RegExp(`수량\\s*:?\\s*(${NUM})\\s*(${UNIT_RE})?`, 'i'));
    if (k && !out.some((t) => k.index <= t.index && t.index < k.index + k[0].length)) {
      out.push({ qty: toNumber(k[1]), unit: k[2] ? normalizeUnit(k[2]) : '', index: k.index, length: k[0].length, measure: false, byX: false });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  function normalizeUnit(u) {
    const l = u.toLowerCase();
    if (['box', 'boxes', 'ctn'].includes(l)) return '박스';
    if (['ea', 'pcs', 'pc', 'unit', 'units'].includes(l)) return '개';
    if (['set', 'sets'].includes(l)) return '세트';
    if (l === 'pack') return '팩';
    if (l === 'roll') return '롤';
    if (l === 'l' || l === '리터') return 'L';
    if (l === '킬로') return 'kg';
    return MEASURE_UNITS.includes(l) ? l : u;
  }

  /** 금액 후보: [{ value, kind: 'price'|'amount'|'unknown', index, length }] */
  function findMoney(text) {
    const out = [];
    const taken = [];
    const add = (value, kind, index, length) => {
      if (value == null) return;
      if (taken.some(([s, e]) => index < e && s < index + length)) return;
      taken.push([index, index + length]);
      out.push({ value, kind, index, length });
    };
    const n = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';
    const money = `${n}(?:\\s*(?:억|천만|백만|만|천|백)(?:\\s*${n})?)*`;
    let m;
    const kw = new RegExp(`(단가|개당|가격|@)\\s*:?\\s*(${money})\\s*원?`, 'g');
    while ((m = kw.exec(text))) add(parseMoney(m[2]), 'price', m.index, m[0].length);
    const am = new RegExp(`(금액|공급가액|공급가|소계|합계|총액|총)\\s*:?\\s*(${money})\\s*원?`, 'g');
    while ((m = am.exec(text))) add(parseMoney(m[2]), 'amount', m.index, m[0].length);
    const won = new RegExp(`(?:₩\\s*(${money})|(${money})\\s*원)`, 'g');
    while ((m = won.exec(text))) add(parseMoney(m[1] ?? m[2]), 'unknown', m.index, m[0].length);
    return out.sort((a, b) => a.index - b.index);
  }

  function blank(text, spans) {
    let chars = text.split('');
    for (const { index, length } of spans) for (let i = index; i < index + length && i < chars.length; i++) chars[i] = ' ';
    return chars.join('');
  }

  // 한글에는 \b가 동작하지 않으므로 뒤쪽 경계를 직접 쓴다
  const TOTAL_LINE = /^\s*[-*•]?\s*(총\s*합계|합계\s*금액|공급가액\s*합계|총\s*발주\s*금액|총\s*금액|합계|총액|총계)(?=\s|:|$|\d)/;
  const DUE_LINE = /(납기|납품일|납품\s*요청일|배송일|입고일|도착\s*희망일|희망\s*납기)/;

  /** 한 줄(또는 조각)을 품목으로 해석. 품목이 아니면 null */
  function parseItemText(text, refYear) {
    const qtyTokens = findQtyTokens(text);
    const date = findDate(text, refYear);
    const money = findMoney(text);
    if (!qtyTokens.length && !money.length) return null;

    // 수량: 포장 단위 우선, 없으면 측정 단위 중 마지막
    let q = qtyTokens.filter((t) => !t.measure);
    let chosen = q.length ? q[q.length - 1] : null;
    if (!chosen) {
      const ms = qtyTokens.filter((t) => t.measure);
      chosen = ms.length ? ms[ms.length - 1] : null;
    }
    // 날짜 안에 들어간 숫자는 수량이 아니다
    if (chosen && date && chosen.index >= date.index && chosen.index < date.index + date.length) chosen = null;

    let price = null;
    let amount = null;
    const unknown = [];
    for (const mo of money) {
      if (mo.kind === 'price' && price == null) price = mo.value;
      else if (mo.kind === 'amount' && amount == null) amount = mo.value;
      else if (mo.kind === 'unknown') unknown.push(mo.value);
    }
    // 원 숫자만 있으면: 하나 → 단가, 둘 → 단가·금액 순
    if (price == null && unknown.length) price = unknown.shift();
    if (amount == null && unknown.length) amount = unknown.shift();

    const spans = [];
    if (chosen) spans.push(chosen);
    if (date) spans.push(date);
    for (const mo of money) spans.push(mo);
    const name = cleanName(blank(text, spans));
    if (!chosen && !name && price == null && amount == null) return null;
    return {
      name,
      qty: chosen ? chosen.qty : null,
      unit: chosen ? chosen.unit : '',
      price,
      amount,
      due: date && !date.relative ? date.value : null,
      dueRaw: date ? date.raw.trim() : '',
      dueRelative: !!(date && date.relative),
      dueFromCommon: false,
      _qtyCount: qtyTokens.filter((t) => !t.measure).length,
    };
  }

  // 한 줄에 여러 품목: "볼펜 200개, 노트 50권 및 포스트잇 30개"
  function splitMulti(text) {
    const parts = text.split(/\s*(?:,(?!\d{3}(?!\d))|、|;|\s및\s|\s그리고\s|\s\/\s|\s\+\s)\s*/).map((s) => s.trim()).filter(Boolean);
    return parts.length > 1 ? parts : [text];
  }

  function splitCells(line, sep) {
    if (sep === '|') return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((s) => s.trim());
    if (sep === ',') {
      // 따옴표 CSV
      const out = [];
      let cur = '';
      let q = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) {
          if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
        } else if (c === '"') q = true;
        else if (c === ',') { out.push(cur.trim()); cur = ''; } else cur += c;
      }
      out.push(cur.trim());
      return out;
    }
    return line.split('\t').map((s) => s.trim());
  }

  /** 엑셀·표 붙여넣기: 머리글이 있는 탭/파이프/CSV 표를 찾는다 */
  function detectTable(lines) {
    for (const sep of ['\t', '|', ',']) {
      for (let h = 0; h < Math.min(lines.length, 15); h++) {
        const cells = splitCells(lines[h], sep);
        if (cells.length < 2) continue;
        const map = {};
        cells.forEach((c, i) => {
          const key = Object.keys(HEADER_KEYS).find((k) => HEADER_KEYS[k].test(c.replace(/\s+/g, ' ').trim()));
          if (key && map[key] == null) map[key] = i;
        });
        if (map.name != null && (map.qty != null || map.price != null || map.amount != null)) return { sep, header: h, map, width: cells.length };
      }
    }
    return null;
  }

  function parseTable(lines, tbl, refYear, lineInfo) {
    const items = [];
    for (let i = tbl.header + 1; i < lines.length; i++) {
      const raw = lines[i];
      if (!raw.trim()) { lineInfo[i] = { status: 'blank' }; continue; }
      if (tbl.sep === '|' && /^\s*\|?\s*:?-{2,}/.test(raw)) { lineInfo[i] = { status: 'ignored', reason: '표 구분선' }; continue; }
      const cells = splitCells(raw, tbl.sep);
      const get = (k) => (tbl.map[k] != null ? (cells[tbl.map[k]] ?? '').trim() : '');
      const name = get('name');
      const nameIsTotal = /^(합계|총계|총액|소계|total)$/i.test(name.replace(/\s/g, ''));
      if (nameIsTotal) { lineInfo[i] = { status: 'total', value: parseMoney(get('amount')) ?? parseMoney(get('price')) }; continue; }
      if (!name && !get('qty')) { lineInfo[i] = { status: 'ignored', reason: '빈 행' }; continue; }
      let qty = null;
      let unit = get('unit');
      const qRaw = get('qty');
      if (qRaw) {
        const qm = qRaw.match(new RegExp(`(${NUM})\\s*(${UNIT_RE})?`, 'i'));
        if (qm) { qty = toNumber(qm[1]); if (!unit && qm[2]) unit = normalizeUnit(qm[2]); }
      }
      const dueRaw = get('due');
      const d = dueRaw ? findDate(dueRaw, refYear) : null;
      const spec = get('spec');
      const item = {
        name: spec ? `${name} ${spec}`.trim() : name,
        qty,
        unit: unit ? normalizeUnit(unit) : '',
        price: parseMoney(get('price')),
        amount: parseMoney(get('amount')),
        due: d && !d.relative ? d.value : null,
        dueRaw: dueRaw,
        dueRelative: !!(d && d.relative),
        dueFromCommon: false,
        note: get('note'),
        line: i + 1,
      };
      if (dueRaw && !d) item.dueUnparsed = true;
      items.push(item);
      lineInfo[i] = { status: 'item', item: items.length };
    }
    return items;
  }

  const GREETING = /^(발주서|주문서|구매\s*요청서|안녕하세요|안녕하십니까|수고(하십니다|많으십니다)|감사합니다|고맙습니다|잘\s*부탁|확인\s*부탁|이상입니다|다름이\s*아니라|발주\s*(요청|드립니다|건)|아래와\s*같이|첨부|참고)/;

  /**
   * 발주 텍스트 정리.
   * @param {string} text
   * @param {{ refYear?: number }} opts
   * @returns {{ items, lines, statedTotal, commonDue, format }}
   */
  function parseOrder(text, opts = {}) {
    const refYear = opts.refYear || new Date().getFullYear();
    const rawLines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const lines = rawLines.map(normalizeLine);
    const lineInfo = lines.map(() => null);
    let items = [];
    let statedTotal = null;
    let commonDue = null;
    let format = 'text';

    const tbl = detectTable(lines);
    if (tbl) {
      format = tbl.sep === '\t' ? 'excel' : tbl.sep === '|' ? 'table' : 'csv';
      lineInfo[tbl.header] = { status: 'header' };
      // 표 앞쪽 줄(인사·납기 안내)은 일반 텍스트로 본다
      for (let i = 0; i < tbl.header; i++) scanMeta(i);
      items = parseTable(lines, tbl, refYear, lineInfo);
      for (let i = 0; i < lines.length; i++) if (lineInfo[i]?.status === 'total') statedTotal = lineInfo[i].value;
    } else {
      let pendingName = null; // 줄바꿈으로 끊긴 품목명
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i];
        if (!t) { lineInfo[i] = { status: 'blank' }; pendingName = null; continue; }
        if (scanMeta(i)) { pendingName = null; continue; }
        if (GREETING.test(t) && !findQtyTokens(t).length) { lineInfo[i] = { status: 'ignored', reason: '인사·안내' }; continue; }
        const qtyCount = findQtyTokens(t).filter((x) => !x.measure).length;
        const segs = qtyCount >= 2 ? splitMulti(t) : [t];
        const parsed = segs.map((s) => parseItemText(s, refYear));
        const useSegs = segs.length > 1 && parsed.every((p) => p && p.qty != null);
        const list = useSegs ? parsed : [parseItemText(t, refYear)];
        const got = list.filter(Boolean);
        // 단가·금액만 있는 줄: 바로 위 품목에 단가가 없으면 그 품목의 단가로 붙인다
        if (got.length === 1 && got[0].qty == null && !got[0].name && items.length) {
          const prev = items[items.length - 1];
          const lastItemLine = lineInfo.slice(0, i).map((x, k) => [x, k]).filter(([x]) => x && x.status === 'item').pop();
          if (prev.price == null && prev.amount == null && lastItemLine && lastItemLine[1] >= i - 2) {
            prev.price = got[0].price;
            prev.amount = got[0].amount;
            prev.mergedPriceLine = i + 1;
            lineInfo[i] = { status: 'item', item: items.length, merged: true };
            continue;
          }
        }
        if (!got.length || got.every((g) => g.qty == null && !g.name)) {
          // 수량·금액 없는 짧은 글줄: 다음 줄 수량의 품목명일 수 있다(줄바꿈 깨짐)
          if (!got.length && t.length <= 40) {
            if (pendingName) lineInfo[pendingName.i] = { status: 'unparsed' };
            pendingName = { i, text: cleanName(t) };
            lineInfo[i] = { status: 'pending' };
          } else lineInfo[i] = { status: 'unparsed' };
          continue;
        }
        for (const it of got) {
          if (!it.name && pendingName) {
            it.name = pendingName.text;
            lineInfo[pendingName.i] = { status: 'item', item: items.length + 1, merged: true };
            it.mergedFrom = pendingName.i + 1;
          }
          it.line = i + 1;
          items.push(it);
        }
        lineInfo[i] = { status: 'item', item: items.length - got.length + 1, count: got.length };
        pendingName = null;
      }
    }

    function scanMeta(i) {
      const t = lines[i];
      if (!t) return false;
      if (TOTAL_LINE.test(t)) {
        const mo = findMoney(t);
        const v = mo.find((x) => x.kind === 'amount')?.value ?? mo[0]?.value ?? null;
        if (v != null) { statedTotal = v; lineInfo[i] = { status: 'total', value: v }; return true; }
      }
      const noQty = !findQtyTokens(t).filter((x) => !x.measure).length;
      if (noQty && !DUE_LINE.test(t) && RELATIVE_DATE.test(t) && /(까지|부탁|주세요|요청|보내|납품|배송)/.test(t) && !findMoney(t).length) {
        const d = findDate(t, refYear);
        commonDue = { value: null, raw: d.raw, relative: true, line: i + 1 };
        lineInfo[i] = { status: 'due' };
        return true;
      }
      if (DUE_LINE.test(t) && noQty) {
        const d = findDate(t, refYear);
        if (d) {
          commonDue = { value: d.relative ? null : d.value, raw: d.raw, relative: d.relative, line: i + 1 };
          lineInfo[i] = { status: 'due' };
          return true;
        }
      }
      return false;
    }

    // 남은 '대기' 줄(품목명 후보였지만 수량 줄이 안 옴)은 확인 대상
    for (let i = 0; i < lineInfo.length; i++) if (lineInfo[i]?.status === 'pending') lineInfo[i] = { status: 'unparsed' };

    // 공통 납기 적용
    if (commonDue) {
      for (const it of items) {
        if (!it.due && !it.dueRaw) {
          it.due = commonDue.value;
          it.dueRaw = commonDue.raw;
          it.dueRelative = commonDue.relative;
          it.dueFromCommon = true;
        }
      }
    }
    for (const it of items) delete it._qtyCount;

    return {
      format,
      items,
      statedTotal,
      commonDue,
      lines: rawLines.map((raw, i) => ({ no: i + 1, text: raw, ...(lineInfo[i] || { status: 'blank' }) })),
    };
  }

  // 중복 판정 키: 규격(숫자가 든 낱말)과 괄호를 빼고 비교. "밀가루 20kg"과 "밀가루"는 같은 품목 후보
  function normKey(name) {
    const base = String(name || '').toLowerCase().replace(/\([^)]*\)/g, ' ').split(/\s+/).filter((w) => w && !/\d/.test(w)).join('');
    return base.replace(/[()[\]{}\-_.·,/]/g, '');
  }

  /**
   * 확인할 점 계산. 표를 고친 뒤에도 다시 부른다.
   * @returns {{ itemIssues: Array<Array<{level, code, text}>>, global: Array<{level, code, text}>, sum, counts }}
   */
  function checkOrder(result) {
    const { items } = result;
    const itemIssues = items.map(() => []);
    const global = [];
    const byKey = new Map();
    items.forEach((it, i) => {
      const iss = itemIssues[i];
      if (!it.name) iss.push({ level: 'warn', code: 'no_name', text: '품목명 없음' });
      if (it.qty == null) iss.push({ level: 'warn', code: 'no_qty', text: '수량 없음' });
      else if (it.qty <= 0) iss.push({ level: 'warn', code: 'bad_qty', text: '수량이 0 이하' });
      else if (!Number.isInteger(it.qty) && COUNT_UNITS.map(normalizeUnit).includes(it.unit)) iss.push({ level: 'warn', code: 'frac_qty', text: '개수 단위인데 소수 수량' });
      if (it.qty != null && !it.unit) iss.push({ level: 'info', code: 'no_unit', text: '단위 없음' });
      if (it.price == null && it.amount == null) iss.push({ level: 'info', code: 'no_price', text: '단가 없음' });
      if (it.dueRelative) iss.push({ level: 'warn', code: 'rel_due', text: `상대 날짜 "${it.dueRaw}": 실제 날짜 확인` });
      else if (it.dueUnparsed) iss.push({ level: 'warn', code: 'bad_due', text: `납기 "${it.dueRaw}" 해석 불가` });
      else if (!it.due) iss.push({ level: 'info', code: 'no_due', text: '납기 없음' });
      if (it.dueFromCommon) iss.push({ level: 'info', code: 'common_due', text: '공통 납기 적용' });
      if (it.qty != null && it.price != null && it.amount != null) {
        const calc = Math.round(it.qty * it.price);
        if (Math.abs(calc - it.amount) > 1) iss.push({ level: 'warn', code: 'amount_mismatch', text: `금액 불일치: 수량×단가 = ${fmtNum(calc)}, 적힌 금액 ${fmtNum(it.amount)}` });
      }
      const k = normKey(it.name);
      if (k) {
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(i);
      }
    });
    for (const idx of byKey.values()) {
      if (idx.length < 2) continue;
      const units = new Set(idx.map((i) => items[i].unit).filter(Boolean));
      for (const i of idx) {
        const others = idx.filter((j) => j !== i).map((j) => `${j + 1}번`).join(', ');
        itemIssues[i].push({ level: 'warn', code: 'duplicate', text: `중복 품목(${others})${units.size > 1 ? ` · 단위가 다름(${[...units].join('/')})` : ''}` });
      }
    }
    let sum = 0;
    let sumComplete = items.length > 0;
    for (const it of items) {
      const v = it.amount ?? (it.qty != null && it.price != null ? Math.round(it.qty * it.price) : null);
      if (v == null) sumComplete = false; else sum += v;
    }
    if (result.statedTotal != null) {
      if (!sumComplete) global.push({ level: 'info', code: 'total_partial', text: `적힌 합계 ${fmtNum(result.statedTotal)}원 · 금액을 모르는 품목이 있어 대조할 수 없음` });
      else if (Math.abs(sum - result.statedTotal) > 1) global.push({ level: 'warn', code: 'total_mismatch', text: `합계 불일치: 품목 금액 합 ${fmtNum(sum)}원, 적힌 합계 ${fmtNum(result.statedTotal)}원 (차이 ${fmtNum(result.statedTotal - sum)}원)` });
      else global.push({ level: 'ok', code: 'total_ok', text: `합계 일치: ${fmtNum(sum)}원` });
    }
    const unparsed = (result.lines || []).filter((l) => l.status === 'unparsed');
    if (unparsed.length) global.push({ level: 'warn', code: 'unparsed', text: `표에 넣지 못한 줄 ${unparsed.length}개: ${unparsed.map((l) => `${l.no}행`).join(', ')} (원문 대조에서 확인)` });
    if (result.commonDue?.relative) global.push({ level: 'warn', code: 'rel_common_due', text: `공통 납기가 상대 날짜 "${result.commonDue.raw}"입니다. 실제 날짜를 확인하세요.` });
    if (!items.length) global.push({ level: 'warn', code: 'no_items', text: '품목을 찾지 못했습니다. 수량과 단위(예: 10박스, 200개)가 있는 줄을 붙여넣어 주세요.' });
    const counts = { items: items.length, warn: itemIssues.flat().filter((x) => x.level === 'warn').length + global.filter((x) => x.level === 'warn').length };
    return { itemIssues, global, sum: sumComplete ? sum : null, counts };
  }

  function fmtNum(n) {
    if (n == null || n === '') return '';
    return Number(n).toLocaleString('ko-KR');
  }

  function csvCell(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  const COLS = ['번호', '품목', '수량', '단위', '단가', '금액', '납기', '원문 행', '확인할 점'];

  function rowsOf(result, check) {
    return result.items.map((it, i) => [
      i + 1, it.name, it.qty ?? '', it.unit, it.price ?? '', it.amount ?? (it.qty != null && it.price != null ? Math.round(it.qty * it.price) : ''),
      it.due || it.dueRaw || '', it.line ?? '', check.itemIssues[i].filter((x) => x.level !== 'ok').map((x) => x.text).join(' / '),
    ]);
  }

  /** 엑셀에서 한글이 깨지지 않게 UTF-8 BOM을 붙인 CSV */
  function toCSV(result, check) {
    return '\ufeff' + [COLS, ...rowsOf(result, check)].map((r) => r.map(csvCell).join(',')).join('\r\n');
  }

  /** 엑셀에 바로 붙여넣을 탭 구분 텍스트 */
  function toTSV(result, check) {
    return [COLS, ...rowsOf(result, check)].map((r) => r.map((v) => String(v ?? '').replace(/[\t\n\r]+/g, ' ')).join('\t')).join('\n');
  }

  const api = { parseOrder, checkOrder, toCSV, toTSV, parseMoney, findDate, fmtNum, COLS };
  root.OrderCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);
