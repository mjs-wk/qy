(function () {
  'use strict';

  // =========================================================================
  // 1. 設定與快取（程式碼內零硬編碼業務資料，全走 Google 試算表）
  // =========================================================================
  const STORAGE_KEYS = {
    CONFIG: 'ts_lookup_cfg_v2',
    CACHE: 'ts_lookup_cache_v2',
    RECENT: 'ts_lookup_recent_v1'
  };

  // 預設地區對照表（編輯時直接選地區即可，自動帶出對應區域代號）
  const PRESET_ZONES = [
    { code: '0A100', name: '西門地區' },
    { code: '0A200', name: '南陽地區' },
    { code: '0A600', name: '大同中山區' },
    { code: '0C500', name: '古亭地區' },
    { code: '0F200', name: '大同區' },
    { code: '01214', name: '12-14(萬華區)' }
  ];

  function safeGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch (e) { /* ignore */ }
  }

  function safeRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  // 不記住這台電腦時，連線設定只放在本分頁（關掉分頁就清除），也不留資料快取
  function safeSessionGet(key) {
    try { return window.sessionStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSessionSet(key, val) {
    try { window.sessionStorage.setItem(key, val); } catch (e) { /* ignore */ }
  }
  function safeSessionRemove(key) {
    try { window.sessionStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  function loadConfig() {
    const fileCfg = window.APP_CONFIG || {};
    let saved = {};
    let remember = true;
    try {
      const raw = safeGet(STORAGE_KEYS.CONFIG);
      const sessionRaw = raw ? null : safeSessionGet(STORAGE_KEYS.CONFIG);
      if (raw) saved = JSON.parse(raw);
      else if (sessionRaw) { saved = JSON.parse(sessionRaw); remember = false; }
    } catch (e) { /* ignore */ }

    // 支援透過網址 #gas=...&key=...（不經伺服器紀錄）或 ?gas=... 一次性匯入並立即清除網址列
    let hashGas = '';
    let hashKey = '';
    if (window.location.hash && window.location.hash.length > 1) {
      const hp = new URLSearchParams(window.location.hash.slice(1));
      hashGas = (hp.get('gas') || '').trim();
      hashKey = (hp.get('key') || '').trim();
    }
    const qp = new URLSearchParams(window.location.search);
    const paramGas = (hashGas || qp.get('gas') || '').trim();
    const paramKey = (hashKey || qp.get('key') || '').trim();

    const cfg = {
      gasWebAppUrl: (paramGas || saved.gasWebAppUrl || fileCfg.gasWebAppUrl || '').trim(),
      apiKey: (paramKey || saved.apiKey || fileCfg.apiKey || '').trim(),
      operator: (saved.operator || '').trim(),
      roadsSheetName: (saved.roadsSheetName || fileCfg.roadsSheetName || '路段總表').trim(),
      shiftsSheetName: (saved.shiftsSheetName || fileCfg.shiftsSheetName || '班別路線').trim(),
      remember: (paramGas || paramKey) ? true : remember
    };

    if (paramGas || paramKey) {
      safeSet(STORAGE_KEYS.CONFIG, JSON.stringify(cfg));
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch (e) { /* ignore */ }
    }
    return cfg;
  }

  function saveConfig(cfg) {
    if (cfg.remember === false) {
      safeSessionSet(STORAGE_KEYS.CONFIG, JSON.stringify(cfg));
      safeRemove(STORAGE_KEYS.CONFIG);
      safeRemove(STORAGE_KEYS.CACHE);
    } else {
      safeSet(STORAGE_KEYS.CONFIG, JSON.stringify(cfg));
      safeSessionRemove(STORAGE_KEYS.CONFIG);
    }
    state.config = cfg;
  }

  // =========================================================================
  // 2. 狀態管理
  // =========================================================================
  const state = {
    config: loadConfig(),
    roads: [],
    shifts: [],
    zones: [],
    updatedAt: null,
    lastSyncMs: 0,
    dataVersion: null,
    lastFirebaseSignal: null,
    versionApiSupported: false,
    realtimeUrl: '',
    sseConnected: false,
    isFetching: false,
    isMutating: false,
    pendingRemoteSync: false,
    pendingRemoteSummary: '',
    activeTab: 'roads',     // roads | shifts
    editMode: false,        // 預設關閉，避免查詢時誤觸編輯

    // 路段查詢條件
    roadQuery: '',
    roadZone: 'all',
    roadVehicle: 'all',
    roadDay: 'all',         // all | weekday | saturday | sunday
    roadLimit: 60,
    browseAllRoads: false,  // 預設清爽待搜，點「展開瀏覽全部」才顯示完整列表
    recentSearches: loadRecentSearches(),

    // 班別路線條件
    shiftQuery: '',
    shiftGroup: 'all',
    shiftDay: 'all',        // all | weekday | saturday | sunday
    focusedShiftId: null,   // 舊版聚焦欄位（新版改用 detail）
    detail: null,           // 目前詳情面板顯示的項目 { type: 'road' | 'shift', id }
    highlightRoadName: null,

    // 班別視覺化編輯器狀態
    shiftEditorMode: 'visual',
    visualStops: [],
    dragIndex: null,

    // 編輯路段／班別時暫存原本快照（用於改名提醒與樂觀鎖防覆蓋檢測）
    editingRoadOrigName: '',
    editingRoadShiftCount: 0,
    editingRoadSnapshot: null,
    editingShiftSnapshot: null,

    // 異動紀錄暫存
    logs: [],
    logsFilter: 'all',

    // 刪除確認
    confirmCallback: null
  };

  // =========================================================================
  // 3. 智慧文字容錯與雙向關聯引擎
  // =========================================================================
  const REGION_TAGS = ['大同區', '大同地區', '大同中山區', '南陽地區', '西門地區', '古亭地區'];
  const PAREN_NOTE_KEYWORDS = [
    '智慧', '計程車', '不開', '週六不收費', '週日', '計次', '卸貨',
    '身障', '限時', '車柱', '入口', '忠孝西路', '車格', '承德左', '承德右'
  ];

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 代號裡的英文字母換成另一個顏色，字母 O 再加底線，字型沒載入也分得出 O 和 0
  function decorateCodeHtml(html) {
    return String(html).replace(/(<[^>]*>|&[a-z#0-9]+;)|([A-Z])/g, function (m, tag, ch) {
      if (tag) return tag;
      return ch === 'O' ? '<span class="cl cl-o" title="英文字母 O">O</span>' : '<span class="cl">' + ch + '</span>';
    });
  }
  function codeHtml(code, q) {
    return '<span class="code-txt">' + decorateCodeHtml(q ? highlightText(code, q) : escapeHtml(code)) + '</span>';
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlightText(text, query) {
    const raw = String(text == null ? '' : text);
    const q = String(query || '').trim();
    if (!q) return escapeHtml(raw);
    // 支援 2段/二段 對應與大小寫忽略高亮
    const variants = [q];
    const cnMap = { '1段': '一段', '2段': '二段', '3段': '三段', '4段': '四段', '5段': '五段', '一段': '1段', '二段': '2段', '三段': '3段', '四段': '4段', '五段': '5段' };
    let alt = q;
    Object.keys(cnMap).forEach(function (k) {
      if (alt.includes(k)) alt = alt.replace(k, cnMap[k]);
    });
    if (alt !== q) variants.push(alt);

    const pattern = new RegExp('(' + variants.map(escapeRegExp).join('|') + ')', 'gi');
    const parts = raw.split(pattern);
    if (parts.length === 1) return escapeHtml(raw);
    return parts.map(function (part, idx) {
      return idx % 2 === 1 ? '<mark class="hl-mark">' + escapeHtml(part) + '</mark>' : escapeHtml(part);
    }).join('');
  }

  function normalizeText(str) {
    if (!str) return '';
    return String(str)
      .toUpperCase()
      .replace(/[\s　]+/g, '')
      .replace(/一段/g, '1段').replace(/二段/g, '2段').replace(/三段/g, '3段').replace(/四段/g, '4段').replace(/五段/g, '5段')
      .replace(/内/g, '內').replace(/凉/g, '涼').replace(/峨嵋/g, '峨眉').replace(/臺/g, '台')
      .replace(/機车/g, '機車').replace(/微車/g, '機車').replace(/停车/g, '停車').replace(/场/g, '場')
      .replace(/轱/g, '牯').replace(/营光/g, '莒光').replace(/茗光/g, '莒光')
      .replace(/西圈/g, '西園').replace(/雙速/g, '雙連').replace(/撫頂/g, '撫順')
      .replace(/提外/g, '堤外').replace(/大瀧/g, '大龍').replace(/民業/g, '民樂')
      .replace(/天祥點/g, '天祥路').replace(/大原路/g, '太原路').replace(/寶興興/g, '寶興')
      .replace(/重慶慶南/g, '重慶南')
      .replace(/[（）()【】\[\]「」]/g, '')
      .replace(/[-~～]/g, '');
  }

  function normalizeCode(code) {
    if (!code) return '';
    return String(code).toUpperCase().replace(/O/g, '0').replace(/\s+/g, '');
  }

  function normalizeDayType(dayType, name) {
    const dt = String(dayType || '').trim();
    const nm = String(name || '').trim();
    if (dt === '週日' || dt === '星期日' || dt === '周日' || nm.includes('週日') || nm.includes('星期日')) return '週日';
    if (dt === '週六' || dt === '星期六' || dt === '周六' || nm.includes('週六') || nm.includes('星期六')) return '週六';
    return '平日';
  }

  // 統一 SVG 線條圖示（取代介面上的 emoji，與 logo 風格一致）
  const ICON_PATHS = {
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
    pin: '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    car: '<path d="M5 17h14v-5l-2-5H7l-2 5z"/><line x1="5" y1="12" x2="19" y2="12"/><circle cx="8" cy="17" r="1.6"/><circle cx="16" cy="17" r="1.6"/>',
    moto: '<circle cx="6" cy="16" r="3"/><circle cx="18" cy="16" r="3"/><path d="M6 16l4-6h4l4 6"/><path d="M14 10l-1-3h3"/>',
    bus: '<rect x="4" y="4" width="16" height="13" rx="2"/><line x1="4" y1="11" x2="20" y2="11"/><circle cx="8" cy="19" r="1.5"/><circle cx="16" cy="19" r="1.5"/>',
    swap: '<polyline points="17 3 21 7 17 11"/><line x1="21" y1="7" x2="9" y2="7"/><polyline points="7 13 3 17 7 21"/><line x1="3" y1="17" x2="15" y2="17"/>'
  };
  function icon(name, extraClass) {
    return '<svg class="ico' + (extraClass ? ' ' + extraClass : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON_PATHS[name] || '') + '</svg>';
  }

  function dayKeyOf(dayType) {
    if (dayType === '週日') return 'sunday';
    if (dayType === '週六') return 'saturday';
    return 'weekday';
  }

  function dayClass(dayType) {
    if (dayType === '週日') return 'sunday';
    if (dayType === '週六') return 'saturday';
    return 'weekday';
  }

  function detectVehicleLabel(name, explicit) {
    if (explicit && ['汽車', '機車', '大車', '汽機車共用'].includes(explicit)) return explicit;
    const s = String(name || '');
    if (s.includes('含機車')) return '汽機車共用';
    if (s.includes('機車') || s.includes('(機)') || s.includes('微車') || s.includes('機车')) return '機車';
    if (s.includes('大車') || s.includes('大客車') || s.includes('大型車')) return '大車';
    return '汽車';
  }

  function vehicleClass(label) {
    if (label === '機車') return 'veh-moto';
    if (label === '大車') return 'veh-large';
    if (label === '汽機車共用') return 'veh-both';
    return 'veh-car';
  }

  function vehicleIcon(label) {
    if (label === '機車') return icon('moto');
    if (label === '大車') return icon('bus');
    if (label === '汽機車共用') return icon('swap');
    return icon('car');
  }

  function closesLater(str, from) {
    for (let j = from; j < str.length; j++) {
      const c = str[j];
      if (c === ')' || c === '）' || c === '】') return true;
      if (c === '(' || c === '（' || c === '【') return false;
    }
    return false;
  }

  function splitByPlusOutsideParens(str) {
    const res = [];
    let cur = '';
    let depth = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '(' || ch === '（' || ch === '【') depth++;
      else if (ch === ')' || ch === '）' || ch === '】') depth = Math.max(0, depth - 1);
      else if (ch === '+' && (depth === 0 || !closesLater(str, i + 1))) {
        // 括號沒寫完（例如「錦西街(機車+天祥路」）時，把 + 當成分隔，不讓後面的路段被吃掉
        res.push(cur);
        cur = '';
        depth = 0;
        continue;
      }
      cur += ch;
    }
    if (cur) res.push(cur);
    return res;
  }

  function extractRoadItemInfo(rawToken) {
    let text = String(rawToken || '').trim();
    const notes = [];
    let regionPrefix = '';

    if (text.includes('週六不收費')) notes.push('週六不收費');

    text = text.replace(/【([^】]+)】/g, function (m, inner) {
      if (REGION_TAGS.includes(inner)) {
        regionPrefix = '【' + inner + '】';
        return '';
      }
      notes.push(inner);
      return '';
    });

    text = text.replace(/[（(]([^）)]+)[）)]/g, function (m, inner) {
      if (PAREN_NOTE_KEYWORDS.some(function (kw) { return inner.includes(kw); })) {
        notes.push(inner);
        return '';
      }
      return m;
    });

    if (text.includes('不開立空車單')) {
      notes.push('不開立空車單');
      text = text.replace(/不開立空車單/g, '');
    }

    return {
      regionPrefix: regionPrefix,
      cleanName: text.trim(),
      note: Array.from(new Set(notes)).join('・')
    };
  }

  function expandMultiRoads(cleanName) {
    const m = cleanName.match(/^(.+?)([A-Z])(?:[、,]([A-Z]))+$/);
    if (m) {
      const prefix = m[1];
      const letters = cleanName.slice(prefix.length).split(/[、,]/).filter(Boolean);
      return letters.map(function (l) { return prefix + l; });
    }
    return [cleanName];
  }

  function buildNormRoadMap() {
    const map = new Map();
    state.roads.forEach(function (r) {
      const n = normalizeText(r.name);
      r.normName = n;
      r.normCode = normalizeCode(r.code);
      if (!map.has(n)) map.set(n, []);
      map.get(n).push(r);
    });
    return map;
  }

  function matchRoadByName(name, normRoadMap, regionHint) {
    const targetNorm = normalizeText(name);
    if (!targetNorm) return [];
    let matches = normRoadMap.get(targetNorm) || [];
    if (matches.length === 0) {
      const noLu = targetNorm.replace(/路/g, '');
      matches = state.roads.filter(function (r) {
        return r.normName.replace(/路/g, '') === noLu;
      });
    }
    if (matches.length === 0 && /[O0]/.test(targetNorm)) {
      // 路名裡字母 O 和數字 0 打混（例如「牯嶺街ZBO」）時也對得上
      const fold = function (x) { return x.replace(/O/g, '0'); };
      const folded = fold(targetNorm);
      matches = state.roads.filter(function (r) { return fold(r.normName) === folded; });
    }
    if (matches.length > 1 && regionHint) {
      const hinted = matches.filter(function (r) {
        return (r.zoneName || '').includes(regionHint);
      });
      if (hinted.length > 0) matches = hinted;
    }
    return matches;
  }

  // 班別類型標籤：存在班別備註最前面，例如「#地磁 空車單自己開」
  const SHIFT_TAGS = ['機車', '地磁'];
  // 前接／後接也存在班別備註裡：「一般備註；【前接】路A+路B；【17:00後接 A10】路C」
  const LINK_KINDS = ['前接', '後接'];
  function splitLinkRoads(text) {
    let region = '';
    return splitByPlusOutsideParens(String(text || '').replace(/、/g, '+')).map(function (tok) {
      let t = tok.trim();
      const m = t.match(/^[【(（](大同區|大同地區|大同中山區|南陽地區|西門地區|古亭地區)[】)）]\s*/);
      if (m) { region = m[1]; t = t.slice(m[0].length); }
      return { name: t, region: region };
    }).filter(function (x) { return x.name; });
  }
  function parseShiftNote(note) {
    let text = String(note || '').trim();
    const tags = [];
    const links = { '前接': null, '後接': null };
    let m;
    while ((m = text.match(/^[#＃](機車|地磁)(?=\s|[#＃]|$)\s*/))) {
      if (!tags.includes(m[1])) tags.push(m[1]);
      text = text.slice(m[0].length);
    }
    const plain = [];
    text.split(/[；;]|(?=【(?:\d{1,2}[:：]\d{2})?\s*(?:前接|後接)(?:\s[^】]*)?】)/).forEach(function (part) {
      const seg = part.trim();
      if (!seg) return;
      const k = seg.match(/^【(\d{1,2}[:：]\d{2})?\s*(前接|後接)(?:\s+([^】]*))?】([\s\S]*)$/);
      if (!k || links[k[2]]) { plain.push(seg); return; }
      const link = { time: (k[1] || '').replace('：', ':').padStart(k[1] ? 5 : 0, '0'), shift: (k[3] || '').trim(), roads: splitLinkRoads(k[4]) };
      // 舊寫法把班別黏在第一條路前面，例如「A10開封街一段C」
      const pre = !link.shift && link.roads.length && link.roads[0].name.match(/^([A-E]\d{1,2}\+*)\s*(?=[\u4e00-\u9fff])/);
      if (pre) { link.shift = pre[1]; link.roads[0].name = link.roads[0].name.slice(pre[0].length); }
      links[k[2]] = link;
    });
    return { tags: tags, text: plain.join('；'), links: links };
  }
  function buildShiftNote(tags, text, links) {
    const parts = [String(text || '').trim()];
    LINK_KINDS.forEach(function (kind) {
      const l = links && links[kind];
      if (!l || (!l.time && !l.shift && !l.roads.length)) return;
      let region = '';
      parts.push('【' + l.time + kind + (l.shift ? ' ' + l.shift : '') + '】' + l.roads.map(function (r) {
        const tag = r.region && r.region !== region ? '【' + r.region + '】' : '';
        region = r.region || region;
        return tag + r.name;
      }).join('+'));
    });
    return SHIFT_TAGS.filter(function (t) { return tags.includes(t); }).map(function (t) { return '#' + t; })
      .concat(parts.filter(Boolean).join('；') || []).join(' ');
  }
  function matchLinkRoad(x, normMap) {
    const clean = extractRoadItemInfo(x.name).cleanName || x.name;
    return matchRoadByName(clean, normMap, (x.region || '').replace('地區', ''))[0] || null;
  }
  // 顯示用文字：「【17:00後接 A10】【大同中山區】路A、路B」；wrap 可把路名包成按鈕
  function linkLine(s, kind, wrap) {
    const l = s.links && s.links[kind];
    if (!l) return '';
    let region = '';
    return '【' + (l.time || '') + kind + (l.shift ? ' ' + l.shift : '') + '】' + l.roads.map(function (r, i) {
      const tag = r.region && r.region !== region ? '【' + r.region + '】' : '';
      region = r.region || region;
      return (tag || (i ? '、' : '')) + (wrap ? wrap(r) : r.name);
    }).join('');
  }
  // 沒有手動選類型時：過半路段是機車格，就標機車
  function isMostlyMotor(s) {
    const cars = (s.parsedItems || []).filter(function (it) { return it.matchedRoads.length; });
    const motor = cars.filter(function (it) { return it.matchedRoads[0].vehicleLabel === '機車'; });
    return cars.length > 0 && motor.length > cars.length / 2;
  }
  function shiftTagsHtml(s) {
    return (s && s.tags || []).map(function (t) {
      return '<span class="shift-tag ' + (t === '機車' ? 'motor' : 'geo') + '">' + t + '</span>';
    }).join('');
  }

  function rebuildRelationships() {
    const zoneMap = new Map();
    const normRoadMap = buildNormRoadMap();

    state.roads.forEach(function (r) {
      r.vehicleLabel = detectVehicleLabel(r.name, r.vehicleLabel);
      r.weekdayShifts = [];
      r.saturdayShifts = [];
      r.sundayShifts = [];
      r.derivedNotes = r.note ? [r.note] : [];
      r.shiftNotes = []; // 各班別路線裡，針對這條路寫的注意事項

      const zKey = r.zoneName || r.zoneCode || '未分類';
      if (!zoneMap.has(zKey)) {
        zoneMap.set(zKey, { code: r.zoneCode || '', name: r.zoneName || '未分類', count: 0 });
      }
      zoneMap.get(zKey).count++;
    });

    state.zones = Array.from(zoneMap.values());

    state.shifts.forEach(function (s) {
      s.dayType = normalizeDayType(s.dayType || (s.isSunday ? '週日' : (s.isSaturday ? '週六' : '平日')), s.name);
      s.isSaturday = s.dayType === '週六';
      s.isSunday = s.dayType === '週日';
      const gm = (s.name || '').match(/([A-E])/i);
      s.group = gm ? gm[1].toUpperCase() : 'OTHER';
      s.parsedItems = [];
      const areaNames = new Set();

      const rawTokens = splitByPlusOutsideParens((s.routeContent || '').replace(/\r?\n/g, '+'));
      let regionHint = '';

      rawTokens.forEach(function (tok) {
        const t = tok.trim();
        if (!t) return;
        const regM = t.match(/【(大同區|大同地區|大同中山區|南陽地區|西門地區|古亭地區)】/);
        if (regM) regionHint = regM[1].replace('地區', '');

        const info = extractRoadItemInfo(t);
        if (!info.cleanName) return;

        expandMultiRoads(info.cleanName).forEach(function (expName) {
          const matches = matchRoadByName(expName, normRoadMap, regionHint);
          s.parsedItems.push({
            cleanName: expName,
            note: info.note,
            matchedRoads: matches
          });

          matches.forEach(function (r) {
            if (r.zoneName) areaNames.add(r.zoneName);
            const entry = { id: s.id, name: s.name, dayType: s.dayType };
            if (s.dayType === '週日') {
              if (!r.sundayShifts.some(function (x) { return x.id === s.id; })) r.sundayShifts.push(entry);
            } else if (s.dayType === '週六') {
              if (!r.saturdayShifts.some(function (x) { return x.id === s.id; })) r.saturdayShifts.push(entry);
            } else {
              if (!r.weekdayShifts.some(function (x) { return x.id === s.id; })) r.weekdayShifts.push(entry);
            }
            info.note.split('・').filter(Boolean).forEach(function (n) {
              if (!r.shiftNotes.some(function (x) { return x.id === s.id && x.note === n; })) r.shiftNotes.push({ id: s.id, name: s.name, note: n });
              if (!r.derivedNotes.includes(n)) r.derivedNotes.push(n);
            });
          });
        });
      });

      s.areasSummary = Array.from(areaNames);
      const parsedNote = parseShiftNote(s.note);
      s.noteText = parsedNote.text;
      s.links = parsedNote.links;
      s.tags = parsedNote.tags.length ? parsedNote.tags : (isMostlyMotor(s) ? ['機車'] : []);
    });
  }

  // =========================================================================
  // 4. Google Apps Script 即時讀寫層
  // =========================================================================
  function buildGasGetUrl(action) {
    const cfg = state.config;
    const url = new URL(cfg.gasWebAppUrl);
    url.searchParams.set('action', action);
    url.searchParams.set('roadsSheet', cfg.roadsSheetName || '路段總表');
    url.searchParams.set('shiftsSheet', cfg.shiftsSheetName || '班別路線');
    if (cfg.apiKey) url.searchParams.set('key', cfg.apiKey);
    url.searchParams.set('_t', String(Date.now()));
    return url.toString();
  }

  // 讀取請求：優先用 POST（口令放在內文，不會出現在網址與瀏覽紀錄）。
  // 舊版 Code.gs 不支援 POST 讀取時，自動改回原本的 GET，兩版後端都能用。
  function isUnsupportedReadError(data) {
    return Boolean(data && data.ok === false && /不支援的(操作|讀取)類型/.test(String(data.error || '')));
  }

  async function gasRead(action, extra, depth) {
    const cfg = state.config;
    const tries = depth || 0;
    if (state.readMode !== 'get') {
      const body = Object.assign({
        action: action,
        roadsSheet: cfg.roadsSheetName || '路段總表',
        shiftsSheet: cfg.shiftsSheetName || '班別路線',
        key: cfg.apiKey || ''
      }, extra || {});
      const res = await fetch(cfg.gasWebAppUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!isUnsupportedReadError(data)) {
        if (action !== 'ping') state.readMode = 'post';
        return data;
      }
      state.readMode = 'get';
    }
    let url = buildGasGetUrl(action);
    Object.keys(extra || {}).forEach(function (k) {
      url += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(extra[k]);
    });
    const res = await fetch(url, { method: 'GET', redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data && data.ok === false && authProblem(data.error) === 'urlkey' && tries < 1) {
      state.readMode = 'post';
      return gasRead(action, extra, tries + 1);
    }
    return data;
  }

  // 把後端的錯誤分成：口令錯、後端還沒設口令、後端關了網址口令
  function authProblem(msg) {
    const m = String(msg || '');
    if (/尚未設定存取口令|API_KEY/.test(m)) return 'unset';
    if (/停用網址口令/.test(m)) return 'urlkey';
    if (/口令/.test(m)) return 'wrong';
    return '';
  }

  const AUTH_MESSAGES = {
    unset: '後端還沒設定口令（API_KEY）。請管理者到 Apps Script「專案設定 → 指令碼屬性」設定後再試。',
    urlkey: '後端已關閉網址口令，請重新整理網頁後再試一次。',
    wrong: '口令錯誤或已更換，請重新輸入公司內部口令。'
  };

  function friendlyError(msg) {
    const kind = authProblem(msg);
    return kind ? AUTH_MESSAGES[kind] : String(msg || '未知錯誤');
  }

  function setAuthenticatedNavVisible(visible) {
    document.getElementById('modeTabsNav').classList.toggle('hidden', !visible);
    document.getElementById('bottomTabs').classList.toggle('hidden', !visible);
    document.getElementById('detailPane').classList.toggle('hidden', !visible);
    if (!visible) document.body.classList.remove('detail-open');
    document.getElementById('btnToggleEdit').classList.toggle('hidden', !visible);
    document.getElementById('btnOpenLogs').classList.toggle('hidden', !visible);
  }

  function showLoginGate(errorMessage) {
    setSyncStatus('idle', '尚未登入連線');
    setAuthenticatedNavVisible(false);
    document.getElementById('loadingBox').classList.add('hidden');
    document.getElementById('panel-roads').classList.add('hidden');
    document.getElementById('panel-shifts').classList.add('hidden');
    document.getElementById('editBar').classList.add('hidden');
    document.getElementById('emptySetupBox').classList.remove('hidden');
    document.getElementById('loginGasUrl').value = state.config.gasWebAppUrl || '';
    document.getElementById('loginApiKey').value = state.config.apiKey || '';
    const errEl = document.getElementById('loginErrorMsg');
    if (errorMessage) {
      errEl.className = 'test-result err';
      errEl.textContent = errorMessage;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }

  let pollTimerId = null;
  let sseSource = null;
  const localChannel = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('ts_lookup_sync_v1') : null;

  function isAnyDrawerOpen() {
    return !document.getElementById('roadDrawerBackdrop').classList.contains('hidden') ||
           !document.getElementById('shiftDrawerBackdrop').classList.contains('hidden');
  }

  function closeRealtimeStream() {
    if (sseSource) {
      try { sseSource.close(); } catch (e) { /* ignore */ }
      sseSource = null;
    }
    state.sseConnected = false;
  }

  function handleIncomingRemoteVersion(newVer, summary) {
    if (!newVer || !state.dataVersion || String(newVer) === String(state.dataVersion)) return;
    if (state.isFetching || state.isMutating) return;
    const summaryText = summary ? '（' + summary + '）' : '';
    if (isAnyDrawerOpen()) {
      if (!state.pendingRemoteSync) {
        state.pendingRemoteSync = true;
        state.pendingRemoteSummary = summary || '';
        showToast('🔔 同事剛更新資料' + summaryText + '，您關閉編輯後將自動同步', 'info', 4800);
      }
    } else {
      apiFetchAll(true, { fromRemoteChange: true, summary: summary || '' });
    }
  }

  function connectRealtimeStream(url) {
    if (!url || typeof EventSource === 'undefined') return;
    if (sseSource && state.realtimeUrl === url && sseSource.readyState !== 2) return;
    closeRealtimeStream();
    state.realtimeUrl = url;

    try {
      const es = new EventSource(url);
      sseSource = es;
      let gotInitialSnapshot = false;

      es.addEventListener('open', function () {
        state.sseConnected = true;
        if (state.updatedAt) {
          setSyncStatus('online', '即時同步 · ' + formatTime(state.updatedAt));
        }
        scheduleVersionPoll();
      });

      function onSignalEvent(evt) {
        try {
          const msg = JSON.parse(evt.data);
          const val = (msg && typeof msg.data === 'string') ? msg.data : (msg && msg.data && msg.data.v ? String(msg.data.v) : '');
          if (!val) return;
          // Firebase SSE 首次連上時送出的第 1 筆 put 是歷史快照，只做基準紀錄，不當成即時異動
          if (!gotInitialSnapshot) {
            gotInitialSnapshot = true;
            state.lastFirebaseSignal = val;
            return;
          }
          if (val === state.lastFirebaseSignal) return;
          state.lastFirebaseSignal = val;
          handleIncomingRemoteVersion(val, '');
        } catch (e) { /* ignore */ }
      }

      es.addEventListener('put', onSignalEvent);
      es.addEventListener('patch', onSignalEvent);

      es.addEventListener('error', function () {
        state.sseConnected = false;
        scheduleVersionPoll();
      });
    } catch (e) {
      state.sseConnected = false;
    }
  }

  if (localChannel) {
    localChannel.addEventListener('message', function (evt) {
      const msg = evt && evt.data;
      if (!msg || msg.type !== 'mutated') return;
      handleIncomingRemoteVersion(msg.version, msg.summary || '');
    });
  }

  function scheduleVersionPoll() {
    clearTimeout(pollTimerId);
    if (!state.config.gasWebAppUrl || !state.versionApiSupported) return;
    if (document.visibilityState !== 'visible') return;
    // Firebase 即時推播連線中時，降為 60 秒輕量備援（兼抓直接在試算表手動修改）；未連線則每 15 秒檢查
    const interval = state.sseConnected ? 60000 : 15000;
    pollTimerId = setTimeout(checkRemoteVersion, interval);
  }

  async function checkRemoteVersion() {
    if (!state.config.gasWebAppUrl || !state.versionApiSupported) return;
    if (document.visibilityState !== 'visible' || state.isFetching || state.isMutating) {
      scheduleVersionPoll();
      return;
    }

    try {
      const data = await gasRead('version');
      if (!data.ok) {
        if (authProblem(data.error) === 'wrong') {
          safeRemove(STORAGE_KEYS.CACHE);
          state.roads = [];
          state.shifts = [];
          showLoginGate('🔒 ' + AUTH_MESSAGES.wrong);
          return;
        }
        throw new Error(data.error || 'version check failed');
      }

      // 若後端仍是舊版 Code.gs（無 version 欄位），自動關閉輪詢避免浪費請求
      if (!data.version) {
        state.versionApiSupported = false;
        return;
      }

      if (state.dataVersion && data.version !== state.dataVersion) {
        const summaryText = data.summary ? '（' + data.summary + '）' : '';
        if (isAnyDrawerOpen()) {
          // 正在編輯抽屜打字時，絕不強關抽屜，先溫和提醒並於關閉抽屜後自動同步
          if (!state.pendingRemoteSync) {
            state.pendingRemoteSync = true;
            state.pendingRemoteSummary = data.summary || '';
            showToast('🔔 同事剛更新資料' + summaryText + '，您關閉編輯後將自動同步', 'info', 4800);
          }
        } else {
          await apiFetchAll(true, { fromRemoteChange: true, summary: data.summary || '' });
        }
      }
    } catch (e) {
      // 網路暫時波動時靜默略過，下次再試
    } finally {
      scheduleVersionPoll();
    }
  }

  async function apiFetchAll(silent, opts) {
    const options = opts || {};
    if (!state.config.gasWebAppUrl) {
      showLoginGate('');
      return;
    }
    if (state.isFetching) return;
    state.isFetching = true;

    const savedScrollY = window.scrollY;
    document.getElementById('emptySetupBox').classList.add('hidden');
    document.getElementById('errorBar').classList.add('hidden');
    setSyncStatus('syncing', options.fromRemoteChange ? '偵測到同事更新，正在同步...' : '正在同步 Google 試算表...');
    if (!silent && state.roads.length === 0) {
      document.getElementById('loadingBox').classList.remove('hidden');
      document.getElementById('panel-roads').classList.add('hidden');
    }

    try {
      const data = await gasRead('getAll');
      if (!data.ok) {
        if (authProblem(data.error) === 'wrong') {
          safeRemove(STORAGE_KEYS.CACHE);
          state.roads = [];
          state.shifts = [];
          showLoginGate('🔒 ' + (state.config.apiKey ? AUTH_MESSAGES.wrong : '後端現在需要口令，請輸入公司內部口令。'));
          return;
        }
        throw new Error(friendlyError(data.error || '讀取失敗'));
      }

      state.roads = Array.isArray(data.roads) ? data.roads : [];
      state.shifts = Array.isArray(data.shifts) ? data.shifts : [];
      state.updatedAt = data.updatedAt || new Date().toISOString();
      state.lastSyncMs = Date.now();
      state.pendingRemoteSync = false;
      state.pendingRemoteSummary = '';

      if (data.version) {
        state.dataVersion = String(data.version);
        state.versionApiSupported = true;
      }

      if (data.realtimeUrl) {
        connectRealtimeStream(data.realtimeUrl);
      }

      persistCache();
      setAuthenticatedNavVisible(true);
      setSyncStatus('online', (state.sseConnected ? '即時同步 · ' : '試算表已同步 · ') + formatTime(state.updatedAt));
      document.getElementById('loadingBox').classList.add('hidden');
      renderAll();
      switchTab(state.activeTab);

      if (options.fromRemoteChange) {
        // 停留在原本頁面與捲動位置，僅溫和提示同事已更新
        window.scrollTo(0, savedScrollY);
        const sumText = options.summary || data.summary || '';
        const desc = sumText ? '（' + sumText + '）' : '';
        showToast('🔔 其他同事剛更新資料' + desc + '，畫面已自動同步最新版', 'info', 4800);
      } else {
        if (state.activeTab === 'roads' && !state.roadQuery) {
          setTimeout(function () {
            const inp = document.getElementById('roadSearchInput');
            if (inp) inp.focus();
          }, 40);
        }
        if (!silent) showToast('已同步最新資料（' + state.roads.length + ' 路段 / ' + state.shifts.length + ' 班別）', 'success');
      }
      scheduleVersionPoll();
    } catch (err) {
      document.getElementById('loadingBox').classList.add('hidden');
      setSyncStatus('error', '試算表同步失敗');
      document.getElementById('errorBarText').textContent = '無法連線 Google 試算表：' + (err.message || err) + (state.roads.length > 0 ? '（畫面顯示的是上次的資料）' : '');
      document.getElementById('errorBar').classList.remove('hidden');
      if (state.roads.length > 0) {
        renderAll();
        switchTab(state.activeTab);
      } else {
        showLoginGate('無法連線至試算表：' + (err.message || err));
      }
    } finally {
      state.isFetching = false;
    }
  }

  async function apiMutate(action, payloadOrId) {
    if (!state.config.gasWebAppUrl) {
      openSettingsModal();
      throw new Error('NO_GAS_URL');
    }
    state.isMutating = true;
    setSyncStatus('syncing', '正在寫入 Google 試算表...');
    const body = {
      action: action,
      roadsSheet: state.config.roadsSheetName || '路段總表',
      shiftsSheet: state.config.shiftsSheetName || '班別路線',
      operator: state.config.operator || '',
      key: state.config.apiKey || ''
    };
    if (typeof payloadOrId === 'string') body.id = payloadOrId;
    else if (/^delete/.test(action)) {
      // 刪除：舊版後端只讀 id；新版另外檢查 expectedSnapshot（那一列有沒有被別人改過）
      body.id = payloadOrId.id;
      if (payloadOrId.expectedSnapshot) body.expectedSnapshot = payloadOrId.expectedSnapshot;
    } else body.payload = payloadOrId;

    try {
      const res = await fetch(state.config.gasWebAppUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!data.ok) {
        const notFound = /找不到指定資料列|找不到此/.test(String(data.error || ''));
        setSyncStatus('error', (data.conflict || notFound) ? '偵測到多人編輯衝突' : '寫入試算表失敗');
        const err = new Error(friendlyError(data.error || '寫入失敗'));
        err.conflict = Boolean(data.conflict) || notFound;
        throw err;
      }

      state.updatedAt = data.updatedAt || new Date().toISOString();
      state.lastSyncMs = Date.now();
      // 同步自己的最新 dataVersion，並通知同電腦其他分頁秒同步
      if (data.version) {
        state.dataVersion = String(data.version);
        state.lastFirebaseSignal = state.dataVersion;
        state.versionApiSupported = true;
        if (localChannel) {
          try { localChannel.postMessage({ type: 'mutated', version: state.dataVersion, summary: data.summary || '' }); } catch (e) { /* ignore */ }
        }
      }
      setSyncStatus('online', (state.sseConnected ? '即時同步 · ' : '已即時寫入 · ') + formatTime(state.updatedAt));
      if (data.fbPushOk === false && data.fbPushError) {
        console.warn('[Firebase Push Failed]', data.fbPushError);
        showToast('⚠️ 試算表已寫入，但即時推播失敗：' + data.fbPushError, 'error', 6000);
      }
      return data;
    } finally {
      state.isMutating = false;
      scheduleVersionPoll();
    }
  }

  function persistCache() {
    if (state.config.remember === false) return;
    safeSet(STORAGE_KEYS.CACHE, JSON.stringify({
      roads: state.roads,
      shifts: state.shifts,
      updatedAt: state.updatedAt
    }));
  }

  function loadCache() {
    if (!state.config.gasWebAppUrl) return false;
    try {
      const raw = safeGet(STORAGE_KEYS.CACHE);
      if (!raw) return false;
      const d = JSON.parse(raw);
      if (Array.isArray(d.roads) && d.roads.length > 0) {
        state.roads = d.roads;
        state.shifts = Array.isArray(d.shifts) ? d.shifts : [];
        state.updatedAt = d.updatedAt || null;
        setAuthenticatedNavVisible(true);
        renderAll();
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // =========================================================================
  // 5. UI 共用工具
  // =========================================================================
  function formatTime(iso) {
    if (!iso) return '剛剛';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '剛剛';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function setSyncStatus(status, text) {
    const dot = document.getElementById('syncDot');
    dot.className = 'sync-dot ' + (status === 'idle' ? '' : status);
    document.getElementById('syncText').textContent = text;
  }

  function updateSheetLink() {
    const sid = state.config.spreadsheetId;
    const link = document.getElementById('openSheetLink');
    if (sid) {
      link.href = 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(sid) + '/edit';
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
    }
  }

  function showToast(msg, type, durationMs) {
    const stack = document.getElementById('toastStack');
    const el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s';
      setTimeout(function () { el.remove(); }, 260);
    }, durationMs || 2600);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast('✓ 已複製' + (label || '') + '：' + text, 'success');
  }

  function switchTab(tab) {
    if (!state.config.gasWebAppUrl) return;
    state.activeTab = tab;
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.getElementById('panel-roads').classList.toggle('hidden', tab !== 'roads');
    document.getElementById('panel-shifts').classList.toggle('hidden', tab !== 'shifts');
    if (state.detail && state.detail.type !== (tab === 'roads' ? 'road' : 'shift')) {
      state.detail = null;
      state.highlightRoadName = null;
      document.body.classList.remove('detail-open');
      renderDetail();
    }
    if (tab === 'shifts') renderShifts(); else renderRoads();
  }

  function setEditMode(on) {
    if (on && !state.config.gasWebAppUrl) {
      showToast('請先完成內部連線登入', 'error');
      return;
    }
    state.editMode = on;
    const btn = document.getElementById('btnToggleEdit');
    btn.classList.toggle('active', on);
    document.getElementById('editToggleIcon').innerHTML = on ? icon('check') : icon('pencil');
    document.getElementById('editToggleLabel').textContent = on ? '完成編輯' : '編輯資料';
    document.getElementById('editBar').classList.toggle('hidden', !on);
    renderRoads();
    renderShifts();
    renderDetail();
    // 進入編輯模式時若距上次同步超過 5 秒，自動靜默拉一次最新試算表資料，降低拿到舊畫面的機率
    if (on && Date.now() - state.lastSyncMs > 5000) {
      apiFetchAll(true);
    }
  }

  function renderAll() {
    rebuildRelationships();
    document.getElementById('tabRoadCount').textContent = state.roads.length;
    document.getElementById('tabShiftCount').textContent = state.shifts.length;
    renderZoneChips();
    renderRoads();
    renderShifts();
    renderDetail();
  }

  // =========================================================================
  // 6. 分頁 1：路段查詢渲染
  // =========================================================================
  // 地區計數跟著目前的搜尋字、車種、日別一起重算（不含地區本身的篩選），搜不到的地區顯示 0 並變灰
  function renderZoneChips() {
    const wrap = document.getElementById('roadZoneChips');
    const ctx = getRoadQueryContext();
    const counts = new Map();
    let total = 0;
    state.roads.forEach(function (r) {
      if (!roadMatches(r, ctx, true)) return;
      total++;
      const zKey = r.zoneName || r.zoneCode || '未分類';
      counts.set(zKey, (counts.get(zKey) || 0) + 1);
    });
    const html = [
      '<button type="button" class="zone-chip ' + (state.roadZone === 'all' ? 'active' : '') + '" data-zone="all">全部地區<span class="cnt">(' + total + ')</span></button>'
    ];
    state.zones.forEach(function (z) {
      const active = state.roadZone === z.name ? 'active' : '';
      const cnt = counts.get(z.name) || 0;
      html.push(
        '<button type="button" class="zone-chip ' + active + (cnt === 0 ? ' is-empty' : '') + '" data-zone="' + escapeHtml(z.name) + '" title="' + escapeHtml(z.code) + '">' +
        escapeHtml(z.name) + '<span class="cnt">(' + cnt + ')</span></button>'
      );
    });
    wrap.innerHTML = html.join('');
  }

  // 只有英文字母和數字的查詢（例如 0、1231、40250、B10）當成「代號」查：
  // 只比對路段代號，或整個等於某個班別名稱；不再去比地區代號、備註和班別名稱的一部分。
  function isCodeLikeQuery(q) {
    return /^[A-Za-z0-9]+$/.test(String(q || '').replace(/\s+/g, ''));
  }
  function shiftKey(name) {
    return normalizeText(name).replace(/^(週六|周六|週日|周日|假日|星期六|星期日)/, '').replace(/\++$/, '');
  }
  function shiftMatchesQuery(s, ctx) {
    if (ctx.codeLike) return shiftKey(s.name) === ctx.shiftQ;
    return normalizeText(s.name).includes(ctx.normQ);
  }
  function makeRoadQueryContext(q) {
    const codeLike = isCodeLikeQuery(q);
    return {
      q: q,
      normQ: normalizeText(q),
      normCodeQ: normalizeCode(q),
      codeLike: codeLike,
      hasLetter: /[A-Za-z]/.test(q),
      shiftQ: codeLike ? normalizeText(q).replace(/\++$/, '') : ''
    };
  }

  function getRoadQueryContext() {
    return makeRoadQueryContext(state.roadQuery.trim());
  }

  function roadMatches(r, ctx, ignoreZone) {
    if (!ignoreZone && state.roadZone !== 'all' && r.zoneName !== state.roadZone) return false;
    if (state.roadVehicle !== 'all' && r.vehicleLabel !== state.roadVehicle) return false;

    if (state.roadDay === 'weekday' && r.weekdayShifts.length === 0) return false;
    if (state.roadDay === 'saturday' && r.saturdayShifts.length === 0) return false;
    if (state.roadDay === 'sunday' && r.sundayShifts.length === 0) return false;

    if (ctx.q && ctx.codeLike) {
      const hitCodeOnly = r.normCode.includes(ctx.normCodeQ);
      // 路名裡本身帶英數的（例如「汀州路2段Z00」），查詢有英文字母時也算
      const hitAlnumName = ctx.hasLetter && ctx.q.length >= 2 && normalizeCode(r.normName).includes(ctx.normCodeQ);
      const shiftsAll = r.weekdayShifts.concat(r.saturdayShifts, r.sundayShifts);
      const hitShiftExact = shiftsAll.some(function (s) { return shiftKey(s.name) === ctx.shiftQ; });
      if (!hitCodeOnly && !hitAlnumName && !hitShiftExact) return false;
    } else if (ctx.q) {
      const hitCode = r.normCode.includes(ctx.normCodeQ);
      const hitName = r.normName.includes(ctx.normQ);
      const hitZone = normalizeText(r.zoneCode + r.zoneName).includes(ctx.normQ);
      const hitNote = normalizeText(r.derivedNotes.join(' ')).includes(ctx.normQ);
      const allShifts = r.weekdayShifts.concat(r.saturdayShifts, r.sundayShifts);
      const hitShift = allShifts.some(function (s) { return normalizeText(s.name).includes(ctx.normQ); });
      if (!hitCode && !hitName && !hitZone && !hitNote && !hitShift) return false;
    }
    return true;
  }

  function loadRecentSearches() {
    try {
      const raw = safeGet(STORAGE_KEYS.RECENT);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.slice(0, 8) : [];
    } catch (e) { return []; }
  }

  function recordRecentSearch(term) {
    const t = String(term || '').trim();
    if (t.length < 2) return;
    const next = [t].concat(state.recentSearches.filter(function (x) { return x !== t; })).slice(0, 8);
    state.recentSearches = next;
    safeSet(STORAGE_KEYS.RECENT, JSON.stringify(next));
  }

  let recentDebounceTimer = null;

  function renderIdlePanel() {
    const recentSec = document.getElementById('recentSection');
    const recentChips = document.getElementById('recentChips');
    const examplesSec = document.getElementById('idleExamplesSection');
    const browseBtn = document.getElementById('btnBrowseAllRoads');

    browseBtn.innerHTML = icon('list') + ' 展開瀏覽全部 ' + state.roads.length + ' 筆路段';

    if (state.recentSearches.length > 0) {
      recentChips.innerHTML = state.recentSearches.map(function (term) {
        return '<button type="button" class="recent-chip" data-try-query="' + escapeHtml(term) + '">' + escapeHtml(term) + '</button>';
      }).join('');
      recentSec.classList.remove('hidden');
      examplesSec.classList.add('hidden');
    } else {
      recentSec.classList.add('hidden');
      examplesSec.classList.remove('hidden');
    }
  }

  // =========================================================================
  // 6-7. 新版查詢介面：左側精簡列表 + 右側（手機為底部面板）詳情
  // =========================================================================
  const CHEVRON = '<svg class="ico row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>';
  const DAY_ORDER = [
    { key: 'weekday', label: '平日', short: '平' },
    { key: 'saturday', label: '週六', short: '六' },
    { key: 'sunday', label: '週日', short: '日' }
  ];

  function todayDayKey() {
    const d = new Date().getDay();
    if (d === 0) return 'sunday';
    if (d === 6) return 'saturday';
    return 'weekday';
  }

  function markTodayOnDayFilters() {
    const key = todayDayKey();
    ['roadDayFilter', 'shiftDayFilter'].forEach(function (id) {
      const btn = document.querySelector('#' + id + ' [data-val="' + key + '"]');
      if (btn && !btn.querySelector('.today-tag')) {
        btn.insertAdjacentHTML('beforeend', '<span class="today-tag">今天</span>');
      }
    });
  }

  function roadShiftsByDay(r) {
    return { weekday: r.weekdayShifts, saturday: r.saturdayShifts, sunday: r.sundayShifts };
  }

  function renderRoads() {
    const q = state.roadQuery.trim();
    const normQ = normalizeText(q);
    const normCodeQ = normalizeCode(q);

    document.getElementById('btnClearRoadSearch').classList.toggle('hidden', !q);
    renderZoneChips();

    const hasFilter = Boolean(q || state.roadZone !== 'all' || state.roadVehicle !== 'all' || state.roadDay !== 'all');
    const idlePanel = document.getElementById('roadIdlePanel');
    const grid = document.getElementById('roadsGrid');
    const moreWrap = document.getElementById('roadsLoadMoreWrap');
    const shortcutBar = document.getElementById('shiftShortcutBar');
    const resetBtn = document.getElementById('btnResetRoadFilters');

    if (!hasFilter && !state.browseAllRoads) {
      shortcutBar.classList.add('hidden');
      grid.classList.add('hidden');
      moreWrap.classList.add('hidden');
      document.getElementById('roadCountText').innerHTML = '共 <strong>' + state.roads.length + '</strong> 筆路段';
      resetBtn.classList.add('hidden');
      renderIdlePanel();
      idlePanel.classList.remove('hidden');
      return;
    }

    idlePanel.classList.add('hidden');
    grid.classList.remove('hidden');

    if (q) {
      const qctx = makeRoadQueryContext(q);
      const matchedShifts = state.shifts.filter(function (s) {
        return shiftMatchesQuery(s, qctx);
      }).slice(0, 6);
      if (matchedShifts.length > 0) {
        shortcutBar.innerHTML =
          '<span class="shortcut-label">' + icon('list') + ' 符合的班別</span>' +
          '<div class="shortcut-pills">' +
            matchedShifts.map(function (s) {
              return '<button type="button" class="shift-pill ' + dayClass(s.dayType) + '" data-jump-shift="' + escapeHtml(s.id) + '">' +
                escapeHtml(s.dayType + ' ' + s.name) + ' · ' + s.parsedItems.length + ' 路段</button>';
            }).join('') +
          '</div>';
        shortcutBar.classList.remove('hidden');
      } else {
        shortcutBar.classList.add('hidden');
      }
    } else {
      shortcutBar.classList.add('hidden');
    }

    const ctx = makeRoadQueryContext(q);
    const filtered = state.roads.filter(function (r) { return roadMatches(r, ctx, false); });
    if (q) {
      // 路名最優先：完全相同 → 開頭相同 → 包含；代號完全相同也排最前；其餘（地區、備註、班別）在後
      const rank = function (r) {
        if (r.normCode === normCodeQ || (normQ && r.normName === normQ)) return 0;
        if (normQ && r.normName.indexOf(normQ) === 0) return 1;
        if (normQ && r.normName.includes(normQ)) return 2;
        return 3;
      };
      filtered.sort(function (a, b) { return rank(a) - rank(b); });
    }

    document.getElementById('roadCountText').innerHTML = '找到 <strong>' + filtered.length + '</strong> 筆路段';
    resetBtn.textContent = (!hasFilter && state.browseAllRoads) ? '收合列表' : '清除條件';
    resetBtn.classList.toggle('hidden', !hasFilter && !state.browseAllRoads);

    if (filtered.length === 0) {
      const sundayHint = state.roadDay === 'sunday'
        ? '<p>目前尚無「週日」排入的路段。點右上角「編輯資料」→「＋ 新增班別」選擇「週日」即可新增。</p>'
        : '<p>找不到符合條件的路段，試著換個關鍵字或清除條件。</p>';
      grid.innerHTML = '<div class="empty-state">' + sundayHint +
        (state.roadDay === 'sunday' && state.editMode ? '<button type="button" class="btn btn-primary btn-sm" id="btnQuickAddSunday">＋ 立即新增週日班別</button>' : '') +
        '</div>';
      moreWrap.classList.add('hidden');
      return;
    }

    const selectedId = state.detail && state.detail.type === 'road' ? state.detail.id : null;
    const visible = filtered.slice(0, state.roadLimit);
    grid.innerHTML = visible.map(function (r) {
      const byDay = roadShiftsByDay(r);
      const dayDots = DAY_ORDER.filter(function (d) { return byDay[d.key].length > 0; }).map(function (d) {
        return '<span class="day-dot ' + d.key + '" title="' + d.label + ' ' + byDay[d.key].length + ' 個班別">' + d.short + '<b>' + byDay[d.key].length + '</b></span>';
      }).join('') || '<span class="day-dot none">無班別</span>';
      const note = r.derivedNotes.length
        ? '<div class="row-note">' + icon('info') + ' <span>' + highlightText(labeledNotes(r).join(' / '), q) + '</span></div>'
        : '';
      return (
        '<div class="row road-row' + (r.id === selectedId ? ' selected' : '') + '" data-open-road="' + escapeHtml(r.id) + '" role="button" tabindex="0">' +
          '<div class="row-main">' +
            '<div class="row-title">' + highlightText(r.name, q) + '</div>' +
            '<div class="row-sub">' +
              '<button type="button" class="code-pill code-pill-sm" data-copy-code="' + escapeHtml(r.code) + '" title="點擊複製路段代號">' +
                codeHtml(r.code, q) + '<span class="copy-icon">' + icon('copy') + '</span>' +
              '</button>' +
              '<div class="row-days">' + dayDots + '</div>' +
            '</div>' +
            '<div class="row-meta">' +
              '<span>' + icon('pin') + ' ' + highlightText(r.zoneName || '未分類', q) + '</span>' +
              '<span class="veh-text ' + vehicleClass(r.vehicleLabel) + '">' + vehicleIcon(r.vehicleLabel) + ' ' + escapeHtml(r.vehicleLabel) + '</span>' +
            '</div>' +
            roadInfoLine(r, 'road-info-line') +
            note +
          '</div>' +
          CHEVRON +
        '</div>'
      );
    }).join('');

    if (filtered.length > visible.length) {
      moreWrap.classList.remove('hidden');
      document.getElementById('btnLoadMoreRoads').textContent = '顯示更多（還有 ' + (filtered.length - visible.length) + ' 筆）';
    } else {
      moreWrap.classList.add('hidden');
    }
  }

  function renderDataCheck() {
    const box = document.getElementById('dataCheckBox');
    if (!box) return;
    const misses = [];
    state.shifts.forEach(function (s) {
      (s.parsedItems || []).forEach(function (it) {
        if (!it.matchedRoads || it.matchedRoads.length === 0) misses.push({ shift: s, name: it.cleanName });
      });
    });
    if (!state.editMode || misses.length === 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.innerHTML = '<details><summary>資料檢查：有 <strong>' + misses.length + '</strong> 個路線站點對不上路段代號</summary>' +
      '<p class="data-check-hint">多半是班別路線裡的筆誤，例如路名打錯字或少了括號。點班別可以打開修改；改好後會自動對上。</p>' +
      '<ul>' + misses.map(function (m) {
        return '<li><button type="button" class="link-btn" data-open-shift="' + escapeHtml(m.shift.id) + '">' + escapeHtml(m.shift.name) + '</button>：' + escapeHtml(m.name) + '</li>';
      }).join('') + '</ul></details>';
    box.classList.remove('hidden');
  }

  function renderShifts() {
    renderDataCheck();
    const q = state.shiftQuery.trim();
    const normQ = normalizeText(q);
    document.getElementById('btnClearShiftSearch').classList.toggle('hidden', !q);
    syncShiftFilterButtons();

    const list = state.shifts.filter(function (s) {
      if (state.shiftGroup !== 'all' && s.group !== state.shiftGroup) return false;
      if (state.shiftDay !== 'all' && dayKeyOf(s.dayType) !== state.shiftDay) return false;
      if (q) {
        const hitName = normalizeText(s.name).includes(normQ);
        const hitNote = normalizeText(s.tags.join(' ') + ' ' + s.noteText + ' ' + LINK_KINDS.map(function (k) { return linkLine(s, k); }).join(' ')).includes(normQ);
        const hitRoute = normalizeText(s.routeContent).includes(normQ);
        const hitCode = s.parsedItems.some(function (item) {
          return item.matchedRoads.some(function (r) { return r.normCode.includes(normalizeCode(q)); });
        });
        if (!hitName && !hitNote && !hitRoute && !hitCode) return false;
      }
      return true;
    });

    const hasFilter = Boolean(q || state.shiftGroup !== 'all' || state.shiftDay !== 'all');
    document.getElementById('shiftCountText').innerHTML = '找到 <strong>' + list.length + '</strong> 個班別';
    document.getElementById('btnResetShiftFilters').classList.toggle('hidden', !hasFilter);

    const grid = document.getElementById('shiftsGrid');
    if (list.length === 0) {
      const msg = state.shiftDay === 'sunday'
        ? '<p>目前尚未建立「週日」班別路線。點右上角「編輯資料」→「＋ 新增班別」並選擇日別「週日」即可新增。</p>'
        : '<p>找不到符合條件的班別路線。</p>';
      grid.innerHTML = '<div class="empty-state">' + msg +
        (state.shiftDay === 'sunday' && state.editMode ? '<button type="button" class="btn btn-primary btn-sm" id="btnQuickAddSunday2">＋ 新增週日班別</button>' : '') +
        '</div>';
      return;
    }

    const selectedId = state.detail && state.detail.type === 'shift' ? state.detail.id : null;
    grid.innerHTML = DAY_ORDER.map(function (d) {
      const group = list.filter(function (s) { return dayKeyOf(s.dayType) === d.key; });
      if (group.length === 0) return '';
      return (
        '<div class="group-head ' + d.key + '"><span class="group-dot"></span>' + d.label + '<span class="group-count">' + group.length + '</span></div>' +
        '<div class="row-list">' +
        group.map(function (s) {
          const areas = Array.isArray(s.areasSummary) ? s.areasSummary : [];
          return (
            '<div class="row shift-row' + (s.id === selectedId ? ' selected' : '') + '" data-open-shift="' + escapeHtml(s.id) + '" role="button" tabindex="0">' +
              '<span class="shift-name ' + d.key + '">' + highlightText(s.name, q) + '</span>' +
              '<div class="row-main">' +
                '<div class="row-meta">' + shiftTagsHtml(s) +
                  (areas.length ? '<span>' + icon('pin') + ' ' + escapeHtml(areas.join('、')) + '</span>' : '<span>未對照地區</span>') +
                '</div>' +
                (s.noteText ? '<div class="row-note">' + icon('info') + ' <span>' + highlightText(s.noteText, q) + '</span></div>' : '') +
                LINK_KINDS.map(function (k) {
                  const line = linkLine(s, k);
                  return line ? '<div class="row-note">' + icon('info') + ' <span>' + highlightText(line, q) + '</span></div>' : '';
                }).join('') +
              '</div>' +
              '<span class="row-count">' + (s.parsedItems || []).length + ' 路段</span>' +
              CHEVRON +
            '</div>'
          );
        }).join('') +
        '</div>'
      );
    }).join('');
  }

  // 區組／日別按鈕一律由狀態決定
  function syncShiftFilterButtons() {
    document.querySelectorAll('#shiftDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === state.shiftDay); });
    document.querySelectorAll('#shiftGroupFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === state.shiftGroup); });
  }

  // -------------------------------------------------------------------------
  // 詳情面板
  // -------------------------------------------------------------------------
  function isWideLayout() {
    return window.matchMedia('(min-width: 1024px)').matches;
  }

  function openDetail(type, id) {
    state.detail = { type: type, id: id };
    renderDetail();
    if (type === 'road') renderRoads(); else renderShifts();
    if (!isWideLayout()) {
      document.body.classList.add('detail-open');
      const pane = document.getElementById('detailPane');
      pane.scrollTop = 0;
    } else {
      placeDetailPane(true);
    }
  }

  // 電腦版詳情卡片完整展開，不在卡片裡捲動。
  // 卡片比螢幕高時：往下捲先看完卡片再固定底部，往上捲再回到開頭。
  let paneTop = 0;
  let paneLastY = 0;
  function placeDetailPane(reset) {
    const pane = document.getElementById('detailPane');
    const work = pane.closest('.workspace');
    if (!isWideLayout()) {
      pane.style.top = '';
      work.style.minHeight = '';
      return;
    }
    if (reset) {
      // 從另一頁跳過來時，讓左邊列表捲到選取的那一列；直接點列表的不會移動
      const list = pane.parentElement.firstElementChild;
      const row = Array.from(list.querySelectorAll('.row.selected')).find(function (el) { return el.offsetParent; });
      const box = row && row.getBoundingClientRect();
      if (box && (box.bottom < 80 || box.top > window.innerHeight - 40)) {
        window.scrollTo(0, Math.max(0, window.scrollY + box.top - window.innerHeight / 3));
      } else if (!row && list.getBoundingClientRect().bottom < window.innerHeight / 3) {
        window.scrollTo(0, 0);
      }
    }
    const y = window.scrollY;
    const maxTop = document.querySelector('.sticky-chrome').offsetHeight + 16;
    const minTop = Math.min(maxTop, window.innerHeight - pane.offsetHeight - 16);
    paneTop = reset ? maxTop : Math.max(minTop, Math.min(maxTop, paneTop - (y - paneLastY)));
    paneLastY = y;
    pane.style.top = paneTop + 'px';
    if (reset) {
      // 點列表最後面的項目時，頁面留足高度，卡片開頭才不會被推出畫面
      const need = Math.ceil(maxTop - work.getBoundingClientRect().top + pane.offsetHeight);
      work.style.minHeight = need > 0 ? need + 'px' : '';
    }
  }

  function closeDetail() {
    document.querySelector('.workspace').style.minHeight = '';
    const hadType = state.detail && state.detail.type;
    state.detail = null;
    state.highlightRoadName = null;
    document.body.classList.remove('detail-open');
    renderDetail();
    if (hadType === 'road') renderRoads();
    if (hadType === 'shift') renderShifts();
  }

  function renderDetail() {
    const card = document.getElementById('detailCard');
    const empty = document.getElementById('detailEmpty');
    const body = document.getElementById('detailBody');
    const kicker = document.getElementById('detailKicker');
    let html = '';

    if (state.detail && state.detail.type === 'road') {
      const r = state.roads.find(function (x) { return x.id === state.detail.id; });
      if (r) { kicker.textContent = '路段'; html = roadDetailHtml(r); }
    } else if (state.detail && state.detail.type === 'shift') {
      const s = state.shifts.find(function (x) { return x.id === state.detail.id; });
      if (s) { kicker.textContent = '班別路線'; html = shiftDetailHtml(s); }
    }

    if (!html) {
      state.detail = null;
      document.body.classList.remove('detail-open');
      card.classList.add('hidden');
      empty.classList.remove('hidden');
      body.innerHTML = '';
      return;
    }
    body.innerHTML = html;
    empty.classList.add('hidden');
    card.classList.remove('hidden');
  }

  // 起訖、開單時間、費率：試算表有填就用試算表（range / hours / fee），
  // 沒填的開單時間和費率，用停管處公開資料依路段代號補上。
  // 收費星期與開單時間存在同一欄：「週一～週五 09:00–17:00」，看不懂的寫法原文保留
  const WEEK_CHARS = '一二三四五六日';
  function daysText(days) {
    if (days.length === 7) return '每天';
    const name = function (d) { return '週' + WEEK_CHARS[d - 1]; };
    const runs = [];
    days.forEach(function (d) {
      const last = runs[runs.length - 1];
      if (last && d === last[last.length - 1] + 1) last.push(d); else runs.push([d]);
    });
    return runs.map(function (r) {
      return r.length >= 3 ? name(r[0]) + '～' + name(r[r.length - 1]) : r.map(name).join('、');
    }).join('、');
  }
  function parseHours(text) {
    const raw = String(text || '').trim();
    const m = raw.match(/^(每天|週[一二三四五六日](?:\s*[～~\-到至、]\s*週?[一二三四五六日])*)(?:\s+([\s\S]*))?$/);
    if (!m) return { days: [], time: raw };
    if (m[1] === '每天') return { days: [1, 2, 3, 4, 5, 6, 7], time: m[2] || '' };
    const on = {};
    let prev = 0;
    let link = false;
    for (const ch of m[1]) {
      const d = WEEK_CHARS.indexOf(ch) + 1;
      if (d) {
        if (link && prev > d) return { days: [], time: raw }; // 例如「週六～週一」跨週，照原文顯示
        for (let i = link ? prev : d; i <= d; i++) on[i] = true;
        prev = d;
        link = false;
      } else if ('～~-到至'.indexOf(ch) !== -1) link = true;
    }
    return { days: Object.keys(on).map(Number).sort(), time: m[2] || '' };
  }
  function renderFeeDays() {
    const days = state.feeDays || [];
    document.querySelectorAll('#rfDays [data-day]').forEach(function (b) {
      const on = days.indexOf(Number(b.dataset.day)) !== -1;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const note = document.getElementById('rfNote').value;
    const clash = /週六不收費/.test(note) && days.indexOf(6) !== -1;
    document.getElementById('rfDaysText').textContent = (days.length ? '會顯示：' + daysText(days) : '尚未選擇') +
      (clash ? '。備註寫著「週六不收費」，請確認哪個才對' : '');
    document.getElementById('btnClearDays').classList.toggle('hidden', !days.length);
  }
  // 只選了一天時再點另一天，會連成「幾到幾」；之後可逐天增減
  function tapFeeDay(d) {
    const days = state.feeDays || [];
    if (days.length === 1 && days[0] !== d) {
      state.feeDays = [];
      for (let i = Math.min(days[0], d); i <= Math.max(days[0], d); i++) state.feeDays.push(i);
    } else if (days.indexOf(d) !== -1) {
      state.feeDays = days.filter(function (x) { return x !== d; });
    } else {
      state.feeDays = days.concat(d).sort();
    }
    renderFeeDays();
  }

  // 後端有起訖等三欄（Code.gs v3 以上）才開放編輯，避免舊後端看似存成功卻沒寫入
  function roadInfoEditable() {
    return state.roads.some(function (r) { return typeof r.range === 'string'; });
  }

  function publicRate(r) {
    const pub = window.OFFICIAL_RATES || { roads: {} };
    const code = normalizeCode(r.code);
    const hit = Object.prototype.hasOwnProperty.call(pub.roads, code) ? pub.roads[code] : null;
    const isBig = r.vehicleLabel === '大車' || /大車/.test(r.name || '');
    const ref = hit && isBig === Boolean(hit[2]) ? hit : null; // 大車格與小車格費率不同，不混用
    return { ref: ref, date: pub.date || '' };
  }

  function roadInfo(r) {
    const pub = publicRate(r);
    const ref = pub.ref;
    const text = function (v) { return String(v || '').trim(); };
    const own = parseHours(r.hours);
    return {
      range: text(r.range),
      days: own.days.length ? daysText(own.days) : '',
      hours: own.time || (ref ? ref[1] : ''),
      fee: text(r.fee) || (ref ? ref[0] : ''),
      fromPublic: Boolean(ref) && (!own.time || !text(r.fee)),
      publicDate: pub.date
    };
  }

  // 費率存成一段文字：「30元/時」「50元/次」「累進…」，其他寫法原文保留
  function parseFee(text) {
    const v = String(text || '').trim();
    const m = v.match(/^(\d+)\s*元\s*[\/／]\s*(時|小時|次)$/);
    if (m) return { type: m[2] === '次' ? 'visit' : 'hour', value: m[1] };
    if (/^累進/.test(v)) return { type: 'step', value: v };
    return { type: v ? 'other' : '', value: v };
  }
  // 只有金額、沒寫計時或計次
  function feeUnitUnknown(text) {
    return /^\d+\s*元$/.test(String(text || '').trim());
  }
  function syncFeeInput(prefill) {
    const type = document.getElementById('rfFeeType').value;
    const input = document.getElementById('rfFee');
    const pub = input.dataset.pub || '';
    const isNum = type === 'hour' || type === 'visit';
    document.getElementById('rfFeeValueBox').classList.toggle('hidden', !type);
    document.getElementById('rfFeeLabel').textContent = isNum ? '金額（元）' : (type === 'step' ? '累進費率' : '費率內容');
    input.inputMode = isNum ? 'numeric' : 'text';
    input.placeholder = isNum ? '例如：30' : (type === 'step' ? '例如：累進及差別費率C' : '例如：平日30元/時，週六50元/次');
    if (!prefill) return;
    // 切換收費方式時，盡量帶入已有的金額或官方資料，不用重打
    if (isNum) {
      const num = input.value.match(/^\s*(\d+)\s*(元.*)?$/) || pub.match(/^(\d+)\s*元$/);
      input.value = num ? num[1] : '';
    } else if (type === 'step') {
      if (!/^累進/.test(input.value)) input.value = /^累進/.test(pub) ? pub : '';
    }
  }
  // 回傳 { text } 或 { error }
  function readFeeInput() {
    const type = document.getElementById('rfFeeType').value;
    const v = document.getElementById('rfFee').value.trim();
    if (!type) return { text: '' };
    if (type === 'hour' || type === 'visit') {
      const num = v.replace(/元$/, '').trim();
      if (!/^\d{1,4}$/.test(num) || Number(num) <= 0) return { error: '請填金額，只要數字，例如 30。' };
      return { text: Number(num) + (type === 'visit' ? '元/次' : '元/時') };
    }
    if (!v) return { error: type === 'step' ? '請填累進費率，例如「累進及差別費率C」。' : '請填費率內容，或把收費方式改回「尚未確認」。' };
    if (type === 'step' && !/^累進/.test(v)) return { text: '累進 ' + v };
    return { text: v };
  }

  function roadInfoLine(r, cls) {
    const f = roadInfo(r);
    if (!f.range && !f.days && !f.hours && !f.fee) return '';
    return '<div class="' + cls + '">' +
      (f.range ? '<span class="ri-range">' + escapeHtml(f.range) + '</span>' : '') +
      (f.days ? '<span class="ri-days">' + escapeHtml(f.days) + '</span>' : '') +
      (f.hours ? '<span class="ri-hours">' + escapeHtml(f.hours) + '</span>' : '') +
      (f.fee ? '<span class="ri-fee">' + escapeHtml(f.fee) + (feeUnitUnknown(f.fee) ? ' <span class="ri-unsure">未確認計時或計次</span>' : '') + '</span>' : '') +
    '</div>';
  }

  function roadInfoTable(r) {
    const f = roadInfo(r);
    const row = function (label, val) {
      return '<div><dt>' + label + '</dt><dd' + (val ? '' : ' class="ri-none"') + '>' + (val ? escapeHtml(val) : '尚無資料') + '</dd></div>';
    };
    return '<dl class="road-info">' + row('起訖', f.range) + row('收費星期', f.days) + row('開單時間', f.hours) + row('收費費率', f.fee) + '</dl>' +
      (feeUnitUnknown(f.fee) ? '<p class="ri-source ri-unsure">這條路還沒確認是計時還是計次</p>' : '') +
      (f.fromPublic ? '<p class="ri-source">開單時間、費率取自停管處公開資料（' + escapeHtml(f.publicDate) + '），以現場告示為準</p>' : '');
  }

  // 這條路共通的注意事項：路段自己的備註，加上每個班別都寫了的
  function commonNotes(r) {
    const total = r.weekdayShifts.length + r.saturdayShifts.length + r.sundayShifts.length;
    return r.derivedNotes.filter(function (n) {
      if (n === r.note || /不收費|收費$|計次/.test(n)) return true; // 收費規定屬於路段，不分班別
      return r.shiftNotes.filter(function (x) { return x.note === n; }).length === total;
    });
  }
  // 只有部分班別適用的，後面標上班別
  function labeledNotes(r) {
    const common = commonNotes(r);
    return r.derivedNotes.map(function (n) {
      if (common.includes(n)) return n;
      const names = r.shiftNotes.filter(function (x) { return x.note === n; }).map(function (x) { return x.name; });
      return n + '（' + names.join('、') + '）';
    });
  }

  function roadDetailHtml(r) {
    const byDay = roadShiftsByDay(r);
    const common = commonNotes(r);
    const daysHtml = DAY_ORDER.map(function (d) {
      const items = byDay[d.key];
      const pills = items.length
        ? items.map(function (s) {
            return '<button type="button" class="shift-pill ' + d.key + '" data-jump-shift="' + escapeHtml(s.id) + '" data-hl-road="' + escapeHtml(r.name) + '">' + escapeHtml(s.name) + shiftTagsHtml(state.shifts.find(function (x) { return x.id === s.id; })) + '</button>';
          }).join('')
        : '<span class="no-shift-hint">無</span>';
      const lines = items.map(function (it) {
        const own = r.shiftNotes.filter(function (x) { return x.id === it.id && !common.includes(x.note); }).map(function (x) { return x.note; });
        const shift = state.shifts.find(function (x) { return x.id === it.id; });
        const whole = shift && shift.noteText ? '整班：' + shift.noteText : '';
        const text = [own.join('、'), whole].filter(Boolean).join('；');
        return text ? '<li><b>' + escapeHtml(it.name) + '</b><span>' + escapeHtml(text) + '</span></li>' : '';
      }).join('');
      return '<div class="detail-day-row"><span class="day-badge ' + d.key + '">' + d.label + '</span><div><div class="detail-day-pills">' + pills + '</div>' +
        (lines ? '<ul class="shift-notes">' + lines + '</ul>' : '') + '</div></div>';
    }).join('');

    const notes = common.length
      ? '<div class="detail-note">' + icon('info') + '<div>' + common.map(escapeHtml).join('<br>') + '</div></div>'
      : '';

    const edit = state.editMode
      ? '<div class="detail-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-edit-road="' + escapeHtml(r.id) + '">編輯路段</button>' +
          '<button type="button" class="btn btn-danger-soft btn-sm" data-delete-road="' + escapeHtml(r.id) + '">刪除</button>' +
        '</div>'
      : '';

    return (
      '<div class="detail-hero">' +
        '<h2 class="detail-title detail-road-name">' + escapeHtml(r.name) + '</h2>' +
        '<div class="detail-facts">' +
          '<button type="button" class="code-pill code-pill-sm" data-copy-code="' + escapeHtml(r.code) + '" title="點擊複製路段代號">' +
            codeHtml(r.code) + '<span class="copy-icon">' + icon('copy') + '</span></button>' +
          '<span>' + icon('pin') + ' ' + escapeHtml(r.zoneName || '未分類') + (r.zoneCode ? ' <code class="zone-code">' + escapeHtml(r.zoneCode) + '</code>' : '') + '</span>' +
          '<span class="veh-text ' + vehicleClass(r.vehicleLabel) + '">' + vehicleIcon(r.vehicleLabel) + ' ' + escapeHtml(r.vehicleLabel) + '</span>' +
        '</div>' +
      '</div>' +
      roadInfoTable(r) +
      notes +
      '<div class="detail-section-title">排入的班別</div>' +
      '<div class="detail-days">' + daysHtml + '</div>' +
      edit
    );
  }

  // 班別卡片最上方的紅框：一般備註、前接、後接
  function shiftNotesHtml(s) {
    const normMap = buildNormRoadMap();
    const lines = s.noteText ? [escapeHtml(s.noteText)] : [];
    LINK_KINDS.forEach(function (kind) {
      // 先組純文字再逐段跳脫，路名對得到總表的可以點
      const line = linkLine(s, kind, function (x) { return '\u0001' + s.links[kind].roads.indexOf(x) + '\u0002'; });
      if (!line) return;
      lines.push(escapeHtml(line).replace(/\u0001(\d+)\u0002/g, function (m, i) {
        const x = s.links[kind].roads[Number(i)];
        const r = matchLinkRoad(x, normMap);
        return r ? '<button type="button" class="note-road" data-search-road="' + escapeHtml(r.code) + '">' + escapeHtml(x.name) + '</button>' : escapeHtml(x.name);
      }));
    });
    return lines.length ? '<div class="detail-note">' + icon('info') + '<div>' + lines.map(function (t) { return '<div class="note-line">' + t + '</div>'; }).join('') + '</div></div>' : '';
  }

  function shiftDetailHtml(s) {
    const items = Array.isArray(s.parsedItems) ? s.parsedItems : [];
    const areas = Array.isArray(s.areasSummary) ? s.areasSummary : [];
    const multiArea = areas.length > 1;
    let lastAreaName = '';

    // 每個人跑的順序不同，跨地區時把同地區的排在一起，地區標題只出現一次
    const areaOf = function (it) { return it.matchedRoads.length ? (it.matchedRoads[0].zoneName || '未分類') : '對不到路段總表'; };
    const areaOrder = [];
    items.forEach(function (it) { if (it.matchedRoads.length && !areaOrder.includes(areaOf(it))) areaOrder.push(areaOf(it)); });
    areaOrder.push('對不到路段總表');
    const shown = multiArea ? items.slice().sort(function (a, b) { return areaOrder.indexOf(areaOf(a)) - areaOrder.indexOf(areaOf(b)); }) : items;
    const areaHead = function (it) {
      const name = areaOf(it);
      if (!multiArea || name === lastAreaName) return '';
      lastAreaName = name;
      const count = shown.filter(function (x) { return areaOf(x) === name; }).length;
      return '<div class="stop-area">' + escapeHtml(name) + '<span>' + count + ' 路段</span></div>';
    };

    const stopsHtml = shown.map(function (item) {
      const isHl = state.highlightRoadName && normalizeText(item.cleanName) === normalizeText(state.highlightRoadName);
      const noteTag = item.note ? '<span class="inline-note">' + escapeHtml(item.note) + '</span>' : '';
      if (item.matchedRoads.length === 0) {
        return (
          areaHead(item) +
          '<div class="stop ' + (isHl ? 'highlight-stop' : '') + '">' +
            '<div class="stop-body"><div class="stop-name-line"><strong>' + escapeHtml(item.cleanName) + '</strong>' + noteTag + '</div></div>' +
            '<div class="stop-codes"><span class="unmatched-tag">未對照代號</span></div>' +
          '</div>'
        );
      }
      const r = item.matchedRoads[0];
      const dividerHtml = areaHead(item);
      const codesHtml = item.matchedRoads.map(function (mr) {
        return '<button type="button" class="code-pill code-pill-sm" data-copy-code="' + escapeHtml(mr.code) + '" title="點擊複製路段代號">' +
          codeHtml(mr.code) + '<span class="copy-icon">' + icon('copy') + '</span></button>';
      }).join('');
      return (
        dividerHtml +
        '<div class="stop ' + (isHl ? 'highlight-stop' : '') + '">' +
          '<div class="stop-body">' +
            '<div class="stop-name-line">' +
              '<button type="button" class="stop-name-btn" data-search-road="' + escapeHtml(r.code) + '" title="查看此路段">' + escapeHtml(item.cleanName) + '</button>' +
              noteTag +
            '</div>' +
            '<span class="veh-text ' + vehicleClass(r.vehicleLabel) + '">' + vehicleIcon(r.vehicleLabel) + ' ' + escapeHtml(r.vehicleLabel) + '</span>' +
            roadInfoLine(r, 'road-info-line') +
          '</div>' +
          '<div class="stop-codes">' + codesHtml + (state.editMode ? item.matchedRoads.map(editRoadBtn).join('') : '') + '</div>' +
        '</div>'
      );
    }).join('');

    const edit = state.editMode
      ? '<div class="detail-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-edit-shift="' + escapeHtml(s.id) + '">編輯班別</button>' +
          '<button type="button" class="btn btn-danger-soft btn-sm" data-delete-shift="' + escapeHtml(s.id) + '">刪除</button>' +
        '</div>'
      : '';

    return (
      '<div class="detail-hero">' +
        '<div class="detail-hero-top"><span class="day-badge ' + dayClass(s.dayType) + '">' + escapeHtml(s.dayType) + '</span>' + shiftTagsHtml(s) +
          '<span class="detail-sub">' + items.length + ' 路段</span></div>' +
        '<h2 class="detail-title">' + escapeHtml(s.name) + '</h2>' +
        (areas.length ? '<div class="detail-facts"><span>' + icon('pin') + ' ' + escapeHtml(areas.join('、')) + '</span></div>' : '') +
      '</div>' +
      shiftNotesHtml(s) +
      '<div class="detail-section-title">負責路段</div>' +
      '<div class="stop-list route-' + dayClass(s.dayType) + '">' + (stopsHtml || '<div class="no-shift-hint">尚無路段</div>') + '</div>' +
      edit
    );
  }

  // =========================================================================
  // 8. 路段新增 / 編輯抽屜（直接選地區，免輸入區域代號）
  // =========================================================================
  function getAvailableZones() {
    const map = new Map();
    PRESET_ZONES.forEach(function (z) { map.set(z.name, z); });
    state.zones.forEach(function (z) {
      if (z.name && !map.has(z.name)) map.set(z.name, { code: z.code || '', name: z.name });
    });
    return Array.from(map.values());
  }

  function populateZoneSelect(selectedName) {
    const sel = document.getElementById('rfZoneSelect');
    const zones = getAvailableZones();
    sel.innerHTML = zones.map(function (z) {
      const label = z.name + (z.code ? '（' + z.code + '）' : '');
      return '<option value="' + escapeHtml(z.name) + '" data-code="' + escapeHtml(z.code) + '">' + escapeHtml(label) + '</option>';
    }).join('') + '<option value="__CUSTOM__">＋ 新增其他地區...</option>';

    if (selectedName && zones.some(function (z) { return z.name === selectedName; })) {
      sel.value = selectedName;
    } else if (state.roadZone !== 'all' && zones.some(function (z) { return z.name === state.roadZone; })) {
      sel.value = state.roadZone;
    }
    toggleCustomZoneFields();
  }

  function toggleCustomZoneFields() {
    const isCustom = document.getElementById('rfZoneSelect').value === '__CUSTOM__';
    document.getElementById('customZoneFields').classList.toggle('hidden', !isCustom);
    document.getElementById('rfCustomZoneName').required = isCustom;
  }

  function checkRoadCodeDuplicate() {
    const curId = document.getElementById('roadFormId').value.trim();
    const rawCode = document.getElementById('rfCode').value.trim();
    const warnEl = document.getElementById('rfDupCodeWarn');
    if (!rawCode) {
      warnEl.classList.add('hidden');
      return;
    }
    const norm = normalizeCode(rawCode);
    const dups = state.roads.filter(function (r) {
      return r.id !== curId && normalizeCode(r.code) === norm;
    });
    if (dups.length > 0) {
      const names = dups.map(function (d) { return d.name + '（' + d.zoneName + '）'; }).join('、');
      warnEl.textContent = '⚠️ 注意：代號「' + rawCode + '」已存在於：' + names + '，請確認是否重複建立。';
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
  }

  function checkRoadRenameWarning() {
    const warnEl = document.getElementById('rfRenameWarn');
    if (!state.editingRoadOrigName || state.editingRoadShiftCount === 0) {
      warnEl.classList.add('hidden');
      return;
    }
    const curName = document.getElementById('rfName').value.trim();
    if (curName && normalizeText(curName) !== normalizeText(state.editingRoadOrigName)) {
      warnEl.textContent = '💡 提醒：此路段目前關聯 ' + state.editingRoadShiftCount + ' 個班別。若更改路名，儲存後請一併檢查相關班別是否需要同步修改，以免代號配對中斷。';
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
  }

  function showFormError(id, msg) {
    const el = document.getElementById(id);
    if (!el) { showToast(msg, 'error'); return; }
    el.textContent = msg;
    el.classList.remove('hidden');
    try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { el.scrollIntoView(); }
  }
  function clearFormError(id) {
    const el = document.getElementById(id);
    if (el) { el.textContent = ''; el.classList.add('hidden'); }
  }

  function openRoadDrawer(road, focusId) {
    clearFormError('rfSaveError');
    const isEdit = Boolean(road);
    document.getElementById('roadDrawerTitle').textContent = isEdit ? '編輯路段' : '新增路段';
    document.getElementById('roadFormId').value = isEdit ? road.id : '';
    populateZoneSelect(isEdit ? road.zoneName : '');
    document.getElementById('rfCustomZoneName').value = '';
    document.getElementById('rfCustomZoneCode').value = '';
    document.getElementById('rfCode').value = isEdit ? road.code : '';
    document.getElementById('rfName').value = isEdit ? road.name : '';
    document.getElementById('rfVehicle').value = isEdit ? road.vehicleLabel : '汽車';
    document.getElementById('rfNote').value = isEdit ? (road.note || '') : '';
    const infoOn = roadInfoEditable();
    document.getElementById('rfInfoBox').classList.toggle('hidden', !infoOn);
    document.getElementById('rfInfoOff').classList.toggle('hidden', infoOn);
    const pubRef = isEdit ? publicRate(road).ref : null;
    document.getElementById('rfRange').value = isEdit ? (road.range || '') : '';
    const ownHours = parseHours(isEdit ? road.hours : '');
    state.feeDays = ownHours.days;
    document.getElementById('rfHours').value = ownHours.time;
    renderFeeDays();
    const fee = parseFee(isEdit ? road.fee : '');
    document.getElementById('rfFeeType').value = fee.type;
    document.getElementById('rfFee').value = fee.value;
    document.getElementById('rfFee').dataset.pub = pubRef ? pubRef[0] : '';
    syncFeeInput(false);
    document.getElementById('rfHours').placeholder = pubRef ? pubRef[1] : '例如：09:00–17:00';
    document.getElementById('rfInfoHint').classList.toggle('hidden', !pubRef);
    document.getElementById('rfInfoHint').textContent = pubRef
      ? '停管處公開資料：' + pubRef[1] + '，' + pubRef[0] + '。開單時間留空、收費方式選「尚未確認」時，會顯示這筆資料。' : '';

    const linkedBox = document.getElementById('rfLinkedShiftsBox');
    if (isEdit) {
      const allLinked = (road.weekdayShifts || []).concat(road.saturdayShifts || [], road.sundayShifts || []);
      state.editingRoadOrigName = road.name || '';
      state.editingRoadShiftCount = allLinked.length;
      state.editingRoadSnapshot = [
        String(road.zoneCode || '').trim(),
        String(road.zoneName || '').trim(),
        String(road.code || '').trim(),
        String(road.name || '').trim(),
        String(road.vehicleLabel || '汽車').trim(),
        String(road.note || '').trim()
      ];
      if (infoOn) state.editingRoadSnapshot.push(String(road.range || '').trim(), String(road.hours || '').trim(), String(road.fee || '').trim());
      if (allLinked.length > 0) {
        const labels = allLinked.map(function (s) { return s.dayType + ' ' + s.name; }).join('、');
        linkedBox.innerHTML = '<strong>這條路有 ' + allLinked.length + ' 個班別在用，改了會一起變</strong>' + escapeHtml(labels) +
          (allLinked.length > 1 ? '<br>只有其中一班跑部分路段時，請改填該班別的「本班範圍／備註」，不要改這裡的起訖。' : '');
        linkedBox.classList.remove('hidden');
      } else {
        linkedBox.classList.add('hidden');
      }
    } else {
      state.editingRoadOrigName = '';
      state.editingRoadShiftCount = 0;
      state.editingRoadSnapshot = null;
      linkedBox.classList.add('hidden');
    }

    checkRoadCodeDuplicate();
    document.getElementById('rfRenameWarn').classList.add('hidden');

    document.getElementById('roadDrawerBackdrop').classList.remove('hidden');
    state.roadFormStart = editFormState('road');
    setTimeout(function () { document.getElementById(focusId && roadInfoEditable() ? focusId : 'rfName').focus(); }, 60);
  }

  function flushPendingRemoteSync() {
    if (state.pendingRemoteSync && !isAnyDrawerOpen()) {
      const sum = state.pendingRemoteSummary;
      state.pendingRemoteSync = false;
      state.pendingRemoteSummary = '';
      apiFetchAll(true, { fromRemoteChange: true, summary: sum });
    }
  }

  // ---- 防止編輯到一半不小心關掉 ----
  function editFormState(kind) {
    const form = document.getElementById(kind + 'DrawerBackdrop');
    const vals = Array.from(form.querySelectorAll('input[id], select[id]'))
      .filter(function (el) { return el.id !== 'routeRoadPickerInput'; })
      .map(function (el) { return el.value; });
    if (kind === 'road') vals.push(state.feeDays);
    else vals.push(state.editShiftTags, buildShiftNote([], '', state.editLinks), state.shiftEditorMode === 'visual' ? serializeVisualStops(state.visualStops) : document.getElementById('sfRouteText').value.trim());
    return JSON.stringify(vals);
  }
  function isDrawerDirty(kind) {
    return !document.getElementById(kind + 'DrawerBackdrop').classList.contains('hidden') && editFormState(kind) !== state[kind + 'FormStart'];
  }
  // 關閉、取消、Esc 都走這裡：有改過才詢問，沒改過直接關
  function requestCloseDrawer(kind) {
    const close = kind === 'road' ? closeRoadDrawer : closeShiftDrawer;
    if (document.getElementById(kind + 'DrawerBackdrop').classList.contains('hidden')) return;
    if (!isDrawerDirty(kind)) { close(); return; }
    openConfirm('還沒儲存', '剛才改的' + (kind === 'road' ? '路段' : '班別') + '內容還沒存進試算表，要放棄嗎？', close, '放棄修改', '繼續編輯');
  }

  function closeRoadDrawer() {
    document.getElementById('roadDrawerBackdrop').classList.add('hidden');
    flushPendingRemoteSync();
  }

  async function handleSaveRoad(e) {
    e.preventDefault();
    const id = document.getElementById('roadFormId').value.trim();
    const sel = document.getElementById('rfZoneSelect');
    let zoneName = '';
    let zoneCode = '';

    if (sel.value === '__CUSTOM__') {
      zoneName = document.getElementById('rfCustomZoneName').value.trim();
      zoneCode = document.getElementById('rfCustomZoneCode').value.trim();
    } else {
      const opt = sel.options[sel.selectedIndex];
      zoneName = sel.value;
      zoneCode = (opt && opt.dataset.code) || '';
    }

    const payload = {
      id: id,
      zoneCode: zoneCode,
      zoneName: zoneName,
      code: document.getElementById('rfCode').value.trim(),
      name: document.getElementById('rfName').value.trim(),
      vehicleLabel: document.getElementById('rfVehicle').value,
      note: document.getElementById('rfNote').value.trim(),
      expectedSnapshot: id ? state.editingRoadSnapshot : null
    };
    if (!document.getElementById('rfInfoBox').classList.contains('hidden')) {
      payload.range = document.getElementById('rfRange').value.trim();
      payload.hours = [daysText(state.feeDays || []), document.getElementById('rfHours').value.trim()].filter(Boolean).join(' ');
      const fee = readFeeInput();
      if (fee.error) {
        showFormError('rfSaveError', fee.error);
        document.getElementById('rfFee').focus();
        return;
      }
      payload.fee = fee.text;
    }

    clearFormError('rfSaveError');
    const btn = document.getElementById('btnSaveRoad');
    btn.disabled = true;
    btn.textContent = '⏳ 寫入試算表中...';
    try {
      const res = await apiMutate(id ? 'updateRoad' : 'addRoad', payload);
      if (id) {
        const idx = state.roads.findIndex(function (r) { return r.id === id; });
        if (idx !== -1) state.roads[idx] = res.record;
      } else {
        state.roads.push(res.record);
      }
      persistCache();
      renderAll();
      if (!document.getElementById('shiftDrawerBackdrop').classList.contains('hidden')) renderVisualStops();
      closeRoadDrawer();
      showToast(id ? '✅ 已更新路段並寫入 Google 試算表' : '✅ 已新增路段並寫入 Google 試算表', 'success');
    } catch (err) {
      if (err.conflict) {
        showToast('⚠️ 此路段剛剛已被其他同事修改，已自動重新載入最新版本！', 'error');
        closeRoadDrawer();
        apiFetchAll(true);
      } else if (err.message !== 'NO_GAS_URL') {
        showFormError('rfSaveError', '沒有存進去：' + err.message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '💾 儲存到試算表';
    }
  }

  // =========================================================================
  // 9. 班別新增 / 編輯抽屜（支援 平日 / 週六 / 週日 + 視覺化選路）
  // =========================================================================
  function parseRouteToVisualStops(routeContent) {
    const tokens = splitByPlusOutsideParens((routeContent || '').replace(/\r?\n/g, '+'));
    const stops = [];
    tokens.forEach(function (tok) {
      const t = tok.trim();
      if (!t) return;
      const info = extractRoadItemInfo(t);
      if (!info.cleanName) return;
      stops.push({ regionPrefix: info.regionPrefix, name: info.cleanName, note: info.note });
    });
    return stops;
  }

  function serializeVisualStops(stops) {
    return stops
      .filter(function (st) { return st.name && st.name.trim(); })
      .map(function (st) {
        let out = (st.regionPrefix || '') + st.name.trim();
        const note = String(st.note || '').replace(/[【】]/g, '').trim();
        if (note) out += '【' + note + '】';
        return out;
      })
      .join('+');
  }

  function openShiftDrawer(shift, defaultDayType) {
    clearFormError('sfSaveError');
    const isEdit = Boolean(shift);
    document.getElementById('shiftDrawerTitle').textContent = isEdit ? '編輯班別：' + shift.name : '新增班別路線';
    document.getElementById('shiftFormId').value = isEdit ? shift.id : '';
    document.getElementById('sfDayType').value = isEdit ? shift.dayType : (defaultDayType || '平日');
    document.getElementById('sfName').value = isEdit ? shift.name : '';
    const parsedNote = parseShiftNote(isEdit ? shift.note : '');
    document.getElementById('sfNote').value = parsedNote.text;
    state.editShiftTags = parsedNote.tags;
    state.editLinks = {};
    LINK_KINDS.forEach(function (k) { state.editLinks[k] = parsedNote.links[k] || { time: '', shift: '', roads: [] }; });
    state.linkOpen = null;
    state.linkZone = '';
    state.linkVehicle = 'all';
    renderLinkEditor();
    document.getElementById('sfRouteText').value = isEdit ? (shift.routeContent || '') : '';
    state.editingShiftSnapshot = isEdit ? [
      String(shift.dayType || '平日').trim(),
      String(shift.name || '').trim(),
      String(shift.routeContent || '').trim(),
      String(shift.note || '').trim()
    ] : null;

    state.visualStops = parseRouteToVisualStops(isEdit ? shift.routeContent : '');
    setShiftEditorMode('visual');
    renderVisualStops();
    renderShiftTagPicker(isEdit && isMostlyMotor(shift));
    renderShiftTextPreview();

    document.getElementById('routeRoadPickerInput').value = '';
    document.getElementById('routeRoadPickerDropdown').classList.add('hidden');
    document.getElementById('shiftDrawerBackdrop').classList.remove('hidden');
    state.shiftFormStart = editFormState('shift');
  }

  // ---- 前接／後接編輯：列出本區路段，點選加入 ----
  function linkZoneNow() {
    if (state.linkZone) return state.linkZone;
    // 預設用這個班別路段最多的地區
    const normMap = buildNormRoadMap();
    const count = {};
    (state.visualStops || []).forEach(function (st) {
      const r = matchRoadByName(st.name, normMap, (st.regionPrefix || '').replace(/[【】]/g, '').replace('地區', ''))[0];
      if (r && r.zoneName) count[r.zoneName] = (count[r.zoneName] || 0) + 1;
    });
    const best = Object.keys(count).sort(function (a, b) { return count[b] - count[a]; })[0];
    return best || (state.zones[0] ? state.zones[0].name : '');
  }
  function renderLinkSummary() {
    const normMap = buildNormRoadMap();
    document.querySelector('#sfLinks .link-list').innerHTML = LINK_KINDS.map(function (kind) {
      const l = state.editLinks[kind];
      const open = state.linkOpen === kind;
      // 舊資料裡的時間、班別保留顯示，可以刪除
      const meta = ['time', 'shift'].filter(function (k) { return l[k]; }).map(function (k) {
        return '<span class="link-chip old">' + escapeHtml(l[k]) + '<button type="button" data-link-meta="' + k + '" aria-label="移除 ' + escapeHtml(l[k]) + '">✕</button></span>';
      }).join('');
      const chips = l.roads.map(function (x, i) {
        const ok = matchLinkRoad(x, normMap);
        return '<span class="link-chip' + (ok ? '' : ' miss') + '">' + escapeHtml(x.name) + (ok ? '' : '（對不到代號）') +
          '<button type="button" data-link-del="' + i + '" aria-label="移除 ' + escapeHtml(x.name) + '">✕</button></span>';
      }).join('');
      return '<div class="link-row" data-link-kind="' + kind + '"><b>' + kind + '</b>' +
        '<div class="link-chips">' + (meta + chips || '<span class="link-empty">沒有</span>') + '</div>' +
        '<button type="button" class="link-toggle' + (open ? ' on' : '') + '" data-link-open="' + kind + '" aria-expanded="' + open + '">' + (open ? '完成' : '選路段') + '</button></div>';
    }).join('');
  }
  function renderLinkRoads() {
    const box = document.querySelector('#sfLinks .link-roads');
    if (!box) return;
    const normMap = buildNormRoadMap();
    const picked = state.editLinks[state.linkOpen].roads.map(function (x) { return matchLinkRoad(x, normMap); });
    const zone = linkZoneNow();
    const q = normalizeText(document.querySelector('#sfLinks [data-link-search]').value);
    const seen = {};
    const list = state.roads.filter(function (r) {
      if ((r.zoneName || '未分類') !== zone) return false;
      if (state.linkVehicle !== 'all' && r.vehicleLabel !== state.linkVehicle && r.vehicleLabel !== '汽機車共用') return false;
      if (q && !r.normName.includes(q) && !r.normCode.includes(normalizeCode(q))) return false;
      if (seen[r.normName]) return false;
      seen[r.normName] = true;
      return true;
    }).sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }); });
    box.innerHTML = list.map(function (r) {
      const on = picked.some(function (x) { return x && x.normName === r.normName && x.zoneName === r.zoneName; });
      return '<button type="button" data-link-pick="' + escapeHtml(r.id) + '" class="' + (on ? 'on' : '') + '" aria-pressed="' + on + '">' + escapeHtml(r.name) + '</button>';
    }).join('') || '<p>這一區沒有符合的路段</p>';
  }
  function renderLinkEditor() {
    const kind = state.linkOpen;
    const zone = kind ? linkZoneNow() : '';
    const seg = function (attr, val, label, now) {
      return '<button type="button" ' + attr + '="' + escapeHtml(val) + '" class="' + (val === now ? 'on' : '') + '" aria-pressed="' + (val === now) + '">' + escapeHtml(label) + '</button>';
    };
    document.getElementById('sfLinks').innerHTML = '<div class="link-edit"><div class="link-list"></div>' + (kind ?
      '<div class="link-picker"><p class="link-tip">點路名加到<b>' + kind + '</b>，再點一次取消</p>' +
        '<div class="link-filter" role="group" aria-label="地區">' + state.zones.map(function (z) { return seg('data-link-zone', z.name, z.name, zone); }).join('') + '</div>' +
        '<div class="link-filter-row"><div class="link-filter" role="group" aria-label="車種">' + [['all', '全部'], ['汽車', '汽車'], ['機車', '機車']].map(function (v) { return seg('data-link-vehicle', v[0], v[1], state.linkVehicle); }).join('') + '</div>' +
        '<input type="text" data-link-search autocomplete="off" placeholder="篩選路名（可不填）" aria-label="篩選路名" /></div>' +
        '<div class="link-roads"></div></div>' : '') + '</div>';
    renderLinkSummary();
    renderLinkRoads();
  }
  function toggleLinkRoad(r) {
    const normMap = buildNormRoadMap();
    const l = state.editLinks[state.linkOpen];
    const at = l.roads.findIndex(function (x) {
      const m = matchLinkRoad(x, normMap);
      return m && m.normName === r.normName && m.zoneName === r.zoneName;
    });
    if (at !== -1) l.roads.splice(at, 1);
    else l.roads.push({ name: r.name, region: REGION_TAGS.includes(r.zoneName) ? r.zoneName : '' });
  }
  function bindLinkEditor() {
    const box = document.getElementById('sfLinks');
    box.addEventListener('click', function (e) {
      const b = e.target.closest('button');
      if (!b) return;
      const d = b.dataset;
      if (d.linkOpen) {
        state.linkOpen = state.linkOpen === d.linkOpen ? null : d.linkOpen;
        renderLinkEditor();
        box.querySelector('[data-link-open="' + d.linkOpen + '"]').focus();
      } else if (d.linkZone) {
        state.linkZone = d.linkZone;
        renderLinkEditor();
      } else if (d.linkVehicle) {
        state.linkVehicle = d.linkVehicle;
        renderLinkEditor();
      } else if (d.linkPick) {
        const r = state.roads.find(function (x) { return x.id === d.linkPick; });
        if (!r) return;
        toggleLinkRoad(r);
        const on = b.classList.toggle('on');
        b.setAttribute('aria-pressed', String(on));
        renderLinkSummary();
      } else if (d.linkDel !== undefined || d.linkMeta) {
        const l = state.editLinks[b.closest('[data-link-kind]').dataset.linkKind];
        if (d.linkMeta) l[d.linkMeta] = ''; else l.roads.splice(Number(d.linkDel), 1);
        renderLinkSummary();
        renderLinkRoads();
      }
    });
    box.addEventListener('input', renderLinkRoads);
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault(); // 不要送出整張表單
    });
  }

  function renderShiftTagPicker(autoMotor) {
    if (autoMotor !== undefined) state.editShiftAutoMotor = Boolean(autoMotor);
    const tags = state.editShiftTags || [];
    document.querySelectorAll('#sfTags [data-tag-type]').forEach(function (b) {
      const on = tags.includes(b.dataset.tagType);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
    document.getElementById('sfTagsHint').textContent = tags.length ? '會標示：' + tags.join('、')
      : (state.editShiftAutoMotor ? '沒選時會自動標「機車」，因為大部分是機車路段' : '沒選時不顯示標籤；大部分是機車路段的班別會自動標「機車」');
  }

  function closeShiftDrawer() {
    document.getElementById('shiftDrawerBackdrop').classList.add('hidden');
    flushPendingRemoteSync();
  }

  function setShiftEditorMode(mode) {
    if (mode === 'text' && state.shiftEditorMode === 'visual') {
      document.getElementById('sfRouteText').value = serializeVisualStops(state.visualStops);
      renderShiftTextPreview();
    } else if (mode === 'visual' && state.shiftEditorMode === 'text') {
      state.visualStops = parseRouteToVisualStops(document.getElementById('sfRouteText').value);
      renderVisualStops();
    }
    state.shiftEditorMode = mode;
    document.querySelectorAll('#shiftEditorModeTabs .seg-btn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    document.getElementById('shiftVisualEditor').classList.toggle('hidden', mode !== 'visual');
    document.getElementById('shiftTextEditor').classList.toggle('hidden', mode !== 'text');
  }

  function editRoadBtn(r) {
    return '<button type="button" class="edit-road-btn" data-edit-road="' + escapeHtml(r.id) + '" data-focus="rfRange" aria-label="改路段 ' + escapeHtml(r.name) + '">改路段</button>';
  }
  function renderVisualStops() {
    const listEl = document.getElementById('visualStopsList');
    if (state.visualStops.length === 0) {
      listEl.innerHTML = '<div style="text-align:center; padding:22px; color:#64748b; font-size:13px;">尚無路段。請在上方搜尋框點選路段加入。</div>';
      return;
    }
    const normMap = buildNormRoadMap();
    listEl.innerHTML = state.visualStops.map(function (st, idx) {
      const expanded = expandMultiRoads(st.name);
      const codes = [];
      const roads = [];
      let ok = true;
      expanded.forEach(function (en) {
        const m = matchRoadByName(en, normMap, '');
        m.forEach(function (r) { if (!roads.includes(r)) roads.push(r); });
        if (m.length > 0) codes.push(m[0].code);
        else ok = false;
      });
      const stHtml = ok
        ? '<span class="stop-match-ok">✓ 代號 ' + escapeHtml(codes.join(', ')) + '</span>'
        : '<span class="stop-match-err">⚠ 未配對到總表代號</span>';

      return (
        '<div class="visual-stop-row" data-stop-idx="' + idx + '">' +
          '<span class="drag-handle" title="按住拖拉調整順序">⋮⋮</span>' +
          '<div class="stop-name-wrap">' +
            '<input type="text" class="stop-name-input" data-stop-name-idx="' + idx + '" value="' + escapeHtml(st.name) + '" />' +
            stHtml +
            roads.map(function (r) {
              return '<div class="stop-road"><span>' + (roads.length > 1 ? escapeHtml(r.code) + '　' : '') + '起訖：' + escapeHtml(roadInfo(r).range || '尚無資料') + '</span>' + editRoadBtn(r) + '</div>';
            }).join('') +
          '</div>' +
          '<div class="stop-row-btns">' +
            '<button type="button" data-remove-stop="' + idx + '" title="移除此路段" aria-label="移除此路段">✕</button>' +
          '</div>' +
          '<label class="stop-note-field"><span>本班範圍／備註</span>' +
            '<input type="text" class="stop-note-input" data-stop-note-idx="' + idx + '" value="' + escapeHtml(st.note || '') + '" placeholder="只有本班適用，例如：只到桂林路" /></label>' +
        '</div>'
      );
    }).join('');
  }

  function renderShiftTextPreview() {
    const raw = document.getElementById('sfRouteText').value;
    const el = document.getElementById('sfLivePreview');
    const tokens = splitByPlusOutsideParens(raw.replace(/\r?\n/g, '+')).map(function (t) { return t.trim(); }).filter(Boolean);
    if (!tokens.length) {
      el.innerHTML = '<span style="color:#64748b;font-size:12px;">輸入路段後將即時顯示配對結果</span>';
      return;
    }
    const normMap = buildNormRoadMap();
    const chips = [];
    tokens.forEach(function (tok) {
      const info = extractRoadItemInfo(tok);
      if (!info.cleanName) return;
      expandMultiRoads(info.cleanName).forEach(function (en) {
        const m = matchRoadByName(en, normMap, '');
        if (m.length > 0) chips.push('<span class="preview-chip ok">✓ ' + escapeHtml(en) + ' (' + escapeHtml(m[0].code) + ')</span>');
        else chips.push('<span class="preview-chip err">⚠ ' + escapeHtml(en) + '</span>');
      });
    });
    el.innerHTML = chips.join('');
  }

  function renderRoadPickerDropdown(query) {
    const dd = document.getElementById('routeRoadPickerDropdown');
    const q = query.trim();
    if (!q) { dd.classList.add('hidden'); return; }
    const nq = normalizeText(q);
    const ncq = normalizeCode(q);
    const hits = state.roads.filter(function (r) {
      return r.normName.includes(nq) || r.normCode.includes(ncq) || normalizeText(r.zoneName).includes(nq);
    }).slice(0, 12);

    if (!hits.length) {
      dd.innerHTML = '<div style="padding:10px 12px;color:#64748b;font-size:12.5px;">找不到「' + escapeHtml(q) + '」— 按 Enter 可直接加入</div>';
    } else {
      dd.innerHTML = hits.map(function (r) {
        return '<button type="button" class="picker-option" data-pick-road="' + escapeHtml(r.name) + '">' +
          '<strong>' + escapeHtml(r.name) + '</strong>' +
          '<span class="picker-meta"><code>' + codeHtml(r.code) + '</code><span>' + escapeHtml(r.zoneName) + '</span><span>' + escapeHtml(r.vehicleLabel) + '</span></span>' +
        '</button>';
      }).join('');
    }
    dd.classList.remove('hidden');
  }

  async function handleSaveShift(e) {
    e.preventDefault();
    const id = document.getElementById('shiftFormId').value.trim();
    const dayType = document.getElementById('sfDayType').value;
    const routeContent = state.shiftEditorMode === 'visual'
      ? serializeVisualStops(state.visualStops)
      : document.getElementById('sfRouteText').value.trim().replace(/\r?\n+/g, '+');

    const payload = {
      id: id,
      dayType: dayType,
      isSaturday: dayType === '週六',
      isSunday: dayType === '週日',
      name: document.getElementById('sfName').value.trim(),
      note: buildShiftNote(state.editShiftTags || [], document.getElementById('sfNote').value.trim(), state.editLinks),
      routeContent: routeContent,
      expectedSnapshot: id ? state.editingShiftSnapshot : null
    };

    clearFormError('sfSaveError');
    const btn = document.getElementById('btnSaveShift');
    btn.disabled = true;
    btn.textContent = '⏳ 寫入試算表中...';
    try {
      const res = await apiMutate(id ? 'updateShift' : 'addShift', payload);
      const savedRec = Object.assign({}, res.record, { dayType: dayType, isSaturday: dayType === '週六', isSunday: dayType === '週日' });
      if (id) {
        const idx = state.shifts.findIndex(function (s) { return s.id === id; });
        if (idx !== -1) state.shifts[idx] = savedRec;
      } else {
        state.shifts.push(savedRec);
      }
      persistCache();
      renderAll();
      closeShiftDrawer();
      showToast(id ? '✅ 已更新班別並寫入 Google 試算表' : '✅ 已新增班別並寫入 Google 試算表', 'success');
    } catch (err) {
      if (err.conflict) {
        showToast('⚠️ 此班別剛剛已被其他同事修改，已自動重新載入最新版本！', 'error');
        closeShiftDrawer();
        apiFetchAll(true);
      } else if (err.message !== 'NO_GAS_URL') {
        showFormError('sfSaveError', '沒有存進去：' + err.message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '💾 儲存到試算表';
    }
  }

  // =========================================================================
  // 10. 刪除確認、異動紀錄與設定彈窗
  // =========================================================================
  function openLogsModal() {
    document.getElementById('logsModalBackdrop').classList.remove('hidden');
    loadLogs();
  }

  function closeLogsModal() {
    document.getElementById('logsModalBackdrop').classList.add('hidden');
  }

  async function loadLogs() {
    const listEl = document.getElementById('logsList');
    if (!state.config.gasWebAppUrl) return;
    listEl.innerHTML = '<div style="text-align:center; padding:32px; color:#64748b;">正在讀取最近異動紀錄...</div>';
    try {
      const data = await gasRead('getLogs', { limit: 80 });
      if (!data.ok) throw new Error(friendlyError(data.error || '讀取失敗'));
      if (!data.logsSupported) {
        listEl.innerHTML = '<div style="text-align:center; padding:32px; color:#64748b;">後端尚未更新支援異動紀錄，請先將新版 <code>Code.gs</code> 更新部署至 Apps Script。</div>';
        return;
      }
      state.logs = Array.isArray(data.logs) ? data.logs : [];
      renderLogs();
    } catch (err) {
      listEl.innerHTML = '<div style="text-align:center; padding:32px; color:#be123c;">讀取失敗：' + escapeHtml(err.message || err) + '</div>';
    }
  }

  function renderLogs() {
    const listEl = document.getElementById('logsList');
    const filtered = state.logsFilter === 'all'
      ? state.logs
      : state.logs.filter(function (l) { return l.op === state.logsFilter; });

    if (filtered.length === 0) {
      listEl.innerHTML = '<div style="text-align:center; padding:36px; color:#64748b;">目前尚無符合條件的異動紀錄。</div>';
      return;
    }

    listEl.innerHTML = filtered.map(function (l) {
      const opCls = l.op === '新增' ? 'log-op-add' : (l.op === '刪除' ? 'log-op-del' : 'log-op-edit');
      return (
        '<div class="log-item">' +
          '<div class="log-item-head">' +
            '<div class="log-item-left">' +
              '<span class="log-op-pill ' + opCls + '">' + escapeHtml(l.op) + '</span>' +
              '<span class="log-kind">' + escapeHtml(l.kind) + '</span>' +
              '<span class="log-target">' + escapeHtml(l.target) + '</span>' +
            '</div>' +
            '<span class="log-meta">' + escapeHtml(l.operator) + ' · ' + escapeHtml(l.time) + '</span>' +
          '</div>' +
          (l.detail ? '<div class="log-detail">' + escapeHtml(l.detail) + '</div>' : '') +
        '</div>'
      );
    }).join('');
  }

  function roadSnapshot(r) {
    return [r.zoneCode, r.zoneName, r.code, r.name, r.vehicleLabel || '汽車', r.note].map(function (v) { return String(v || '').trim(); });
  }
  function shiftSnapshot(s) {
    return [s.dayType || '平日', s.name, s.routeContent, s.note].map(function (v) { return String(v || '').trim(); });
  }

  // 刪除前讓後端確認那一列沒被同事改過；被改過就重新載入，請使用者看過最新內容再刪。
  // 同一筆在重新載入後再刪一次時不再比對，避免格式小差異讓人永遠刪不掉。
  async function deleteWithCheck(action, id, snapshot, kindLabel) {
    state.deleteRechecked = state.deleteRechecked || {};
    const payload = { id: id };
    if (!state.deleteRechecked[id]) payload.expectedSnapshot = snapshot;
    try {
      await apiMutate(action, payload);
      delete state.deleteRechecked[id];
      return true;
    } catch (err) {
      if (!err.conflict) throw err;
      state.deleteRechecked[id] = true;
      closeConfirm();
      showToast('⚠️ 這筆' + kindLabel + '剛被同事改過或已刪除，已重新載入最新資料，請確認後再刪一次。', 'error', 5600);
      apiFetchAll(true);
      return false;
    }
  }

  function openConfirm(title, msg, cb, okLabel, cancelLabel) {
    document.getElementById('btnDoConfirm').textContent = okLabel || '確認刪除';
    document.getElementById('btnCancelConfirm').textContent = cancelLabel || '取消';
    document.getElementById('confirmModalTitle').textContent = title;
    document.getElementById('confirmModalMsg').textContent = msg;
    state.confirmCallback = cb;
    document.getElementById('confirmModalBackdrop').classList.remove('hidden');
  }
  function closeConfirm() {
    document.getElementById('confirmModalBackdrop').classList.add('hidden');
    state.confirmCallback = null;
  }

  function openSettingsModal() {
    document.getElementById('cfgGasUrl').value = state.config.gasWebAppUrl || '';
    document.getElementById('cfgOperator').value = state.config.operator || '';
    document.getElementById('cfgApiKey').value = state.config.apiKey || '';
    document.getElementById('cfgRemember').checked = state.config.remember !== false;
    document.getElementById('settingsTestResult').classList.add('hidden');
    document.getElementById('settingsModalBackdrop').classList.remove('hidden');
  }
  function closeSettingsModal() {
    document.getElementById('settingsModalBackdrop').classList.add('hidden');
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const gasUrl = document.getElementById('loginGasUrl').value.trim();
    const apiKey = document.getElementById('loginApiKey').value.trim();
    const errEl = document.getElementById('loginErrorMsg');
    const btn = document.getElementById('btnLoginConnect');

    if (!gasUrl) {
      errEl.className = 'test-result err';
      errEl.textContent = '請輸入 GAS 網頁應用程式網址（/exec）。';
      errEl.classList.remove('hidden');
      return;
    }

    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = '⏳ 正在驗證連線與口令...';

    const rememberEl = document.getElementById('loginRemember');
    const testCfg = Object.assign({}, state.config, {
      gasWebAppUrl: gasUrl,
      apiKey: apiKey,
      remember: rememberEl ? rememberEl.checked : true
    });
    saveConfig(testCfg);
    state.readMode = null;

    try {
      const data = await gasRead('ping');
      if (!data.ok) throw new Error(friendlyError(data.error || '驗證失敗'));

      await apiFetchAll(false);
    } catch (err) {
      errEl.className = 'test-result err';
      errEl.textContent = '❌ 驗證失敗：' + (/Failed to fetch|NetworkError|HTTP/.test(String(err.message || err)) ? '連不上這個網址，請確認是 Apps Script 的 /exec 網址、網路正常。' : (err.message || err));
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = '🔓 驗證並連線至 Google 試算表';
    }
  }

  function handleLogoutDevice() {
    clearTimeout(pollTimerId);
    closeRealtimeStream();
    state.dataVersion = null;
    state.realtimeUrl = '';
    state.versionApiSupported = false;
    safeRemove(STORAGE_KEYS.CONFIG);
    safeRemove(STORAGE_KEYS.CACHE);
    safeSessionRemove(STORAGE_KEYS.CONFIG);
    state.readMode = null;
    state.config = { gasWebAppUrl: '', apiKey: '', operator: '', roadsSheetName: '路段總表', shiftsSheetName: '班別路線', remember: true };
    state.roads = [];
    state.shifts = [];
    state.editMode = false;
    document.getElementById('btnToggleEdit').classList.remove('active');
    document.getElementById('editToggleIcon').innerHTML = icon('pencil');
    document.getElementById('editToggleLabel').textContent = '編輯資料';
    document.getElementById('tabRoadCount').textContent = '0';
    document.getElementById('tabShiftCount').textContent = '0';
    closeSettingsModal();
    showLoginGate('');
    showToast('已登出並清除此電腦的連線設定與快取', 'success');
  }

  function handleCopyInviteLink() {
    const gas = document.getElementById('cfgGasUrl').value.trim() || state.config.gasWebAppUrl;
    const key = document.getElementById('cfgApiKey').value.trim() || state.config.apiKey;
    if (!gas) {
      showToast('請先填入 GAS 網址', 'error');
      return;
    }
    const base = window.location.origin + window.location.pathname;
    const hashParams = new URLSearchParams();
    hashParams.set('gas', gas);
    if (key) hashParams.set('key', key);
    copyText(base + '#' + hashParams.toString(), '同事快速連線連結');
  }

  async function handleSaveSettings() {
    const newCfg = Object.assign({}, state.config, {
      gasWebAppUrl: document.getElementById('cfgGasUrl').value.trim(),
      operator: document.getElementById('cfgOperator').value.trim(),
      apiKey: document.getElementById('cfgApiKey').value.trim(),
      remember: document.getElementById('cfgRemember').checked
    });
    state.readMode = null;
    const resEl = document.getElementById('settingsTestResult');
    if (!newCfg.gasWebAppUrl) {
      resEl.className = 'test-result err';
      resEl.textContent = '請填入 GAS /exec 網址。';
      resEl.classList.remove('hidden');
      return;
    }
    saveConfig(newCfg);
    resEl.className = 'test-result ok';
    resEl.textContent = '正在驗證連線並載入試算表資料...';
    resEl.classList.remove('hidden');
    await apiFetchAll(false);
    closeSettingsModal();
  }

  // =========================================================================
  // 11. 事件綁定
  // =========================================================================
  function bindEvents() {
    bindLinkEditor();
    // 重新整理或離開網頁前，有沒存的內容就讓瀏覽器提醒
    window.addEventListener('beforeunload', function (e) {
      if (isDrawerDirty('road') || isDrawerDirty('shift')) { e.preventDefault(); e.returnValue = ''; }
    });
    document.getElementById('sfTags').addEventListener('click', function (e) {
      const b = e.target.closest('[data-tag-type]');
      if (!b) return;
      const t = b.dataset.tagType;
      const tags = state.editShiftTags || [];
      state.editShiftTags = tags.includes(t) ? tags.filter(function (x) { return x !== t; }) : SHIFT_TAGS.filter(function (x) { return x === t || tags.includes(x); });
      renderShiftTagPicker();
    });
    window.addEventListener('scroll', function () { placeDetailPane(false); }, { passive: true });
    window.addEventListener('resize', function () { placeDetailPane(false); });
    if (window.ResizeObserver) {
      const paneSize = new ResizeObserver(function () { placeDetailPane(false); });
      paneSize.observe(document.getElementById('detailPane'));
      paneSize.observe(document.querySelector('.sticky-chrome'));
    }
    document.getElementById('rfDays').addEventListener('click', function (e) {
      const b = e.target.closest('[data-day]');
      if (b) tapFeeDay(Number(b.dataset.day));
    });
    document.getElementById('btnClearDays').addEventListener('click', function () { state.feeDays = []; renderFeeDays(); });
    document.getElementById('rfNote').addEventListener('input', renderFeeDays);
    document.getElementById('rfFeeType').addEventListener('change', function () { syncFeeInput(true); });
    // 頂部兩分頁 & 編輯切換 & 重新同步
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.dataset.tab === 'shifts') state.focusedShiftId = null;
        switchTab(btn.dataset.tab);
      });
    });

    document.getElementById('syncPill').addEventListener('click', function () { apiFetchAll(false); });
    document.getElementById('btnRetrySync').addEventListener('click', function () { apiFetchAll(false); });
    document.getElementById('btnToggleEdit').addEventListener('click', function () { setEditMode(!state.editMode); });
    document.getElementById('btnExitEdit').addEventListener('click', function () { setEditMode(false); });
    document.getElementById('btnOpenLogs').addEventListener('click', openLogsModal);
    document.getElementById('btnCloseLogsModal').addEventListener('click', closeLogsModal);
    document.getElementById('logsModalBackdrop').addEventListener('click', function (e) { if (e.target === e.currentTarget) closeLogsModal(); });
    document.getElementById('btnRefreshLogs').addEventListener('click', loadLogs);
    document.getElementById('logsOpFilter').addEventListener('click', function (e) {
      const b = e.target.closest('[data-val]');
      if (!b) return;
      state.logsFilter = b.dataset.val;
      document.querySelectorAll('#logsOpFilter .seg-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      renderLogs();
    });

    document.getElementById('btnOpenSettings').addEventListener('click', openSettingsModal);
    document.getElementById('loginConnectForm').addEventListener('submit', handleLoginSubmit);
    document.getElementById('btnLogoutDevice').addEventListener('click', handleLogoutDevice);
    document.getElementById('btnCopyInviteLink').addEventListener('click', handleCopyInviteLink);

    // 路段搜尋與篩選（支援中文輸入法組字完成再重繪，英文/代號 0 延遲）
    let isComposingRoad = false;
    const roadInputEl = document.getElementById('roadSearchInput');
    function applyRoadSearch(val) {
      state.roadQuery = val;
      state.roadLimit = 60;
      renderRoads();
      clearTimeout(recentDebounceTimer);
      const trimmed = val.trim();
      if (trimmed.length >= 2) {
        recentDebounceTimer = setTimeout(function () { recordRecentSearch(trimmed); }, 1100);
      }
    }
    roadInputEl.addEventListener('compositionstart', function () { isComposingRoad = true; });
    roadInputEl.addEventListener('compositionend', function (e) {
      isComposingRoad = false;
      applyRoadSearch(e.target.value);
    });
    roadInputEl.addEventListener('input', function (e) {
      if (isComposingRoad) return;
      applyRoadSearch(e.target.value);
    });
    roadInputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !isComposingRoad && state.roadQuery.trim().length >= 2) {
        recordRecentSearch(state.roadQuery.trim());
      }
    });
    document.getElementById('btnClearRoadSearch').addEventListener('click', function () {
      state.roadQuery = '';
      document.getElementById('roadSearchInput').value = '';
      renderRoads();
      document.getElementById('roadSearchInput').focus();
    });
    document.getElementById('btnBrowseAllRoads').addEventListener('click', function () {
      state.browseAllRoads = true;
      renderRoads();
    });
    document.getElementById('btnClearRecent').addEventListener('click', function () {
      state.recentSearches = [];
      safeRemove(STORAGE_KEYS.RECENT);
      renderIdlePanel();
    });
    document.getElementById('roadZoneChips').addEventListener('click', function (e) {
      const chip = e.target.closest('[data-zone]');
      if (!chip) return;
      state.roadZone = chip.dataset.zone;
      state.roadLimit = 60;
      renderZoneChips();
      renderRoads();
    });
    document.getElementById('roadVehicleFilter').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-val]');
      if (!btn) return;
      state.roadVehicle = btn.dataset.val;
      document.querySelectorAll('#roadVehicleFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderRoads();
    });
    document.getElementById('roadDayFilter').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-val]');
      if (!btn) return;
      state.roadDay = btn.dataset.val;
      document.querySelectorAll('#roadDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderRoads();
    });
    document.getElementById('btnResetRoadFilters').addEventListener('click', function () {
      state.roadQuery = '';
      state.roadZone = 'all';
      state.roadVehicle = 'all';
      state.roadDay = 'all';
      state.browseAllRoads = false;
      document.getElementById('roadSearchInput').value = '';
      document.querySelectorAll('#roadVehicleFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
      document.querySelectorAll('#roadDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
      renderZoneChips();
      renderRoads();
    });
    document.getElementById('btnLoadMoreRoads').addEventListener('click', function () { state.roadLimit += 60; renderRoads(); });
    document.getElementById('btnShowAllRoads').addEventListener('click', function () { state.roadLimit = 99999; renderRoads(); });

    // 班別搜尋與篩選（同樣支援中文輸入法組字優化）
    let isComposingShift = false;
    const shiftInputEl = document.getElementById('shiftSearchInput');
    shiftInputEl.addEventListener('compositionstart', function () { isComposingShift = true; });
    shiftInputEl.addEventListener('compositionend', function (e) {
      isComposingShift = false;
      state.shiftQuery = e.target.value;
      state.focusedShiftId = null;
      renderShifts();
    });
    shiftInputEl.addEventListener('input', function (e) {
      if (isComposingShift) return;
      state.shiftQuery = e.target.value;
      state.focusedShiftId = null;
      renderShifts();
    });
    document.getElementById('btnClearShiftSearch').addEventListener('click', function () {
      state.shiftQuery = '';
      document.getElementById('shiftSearchInput').value = '';
      renderShifts();
    });
    document.getElementById('shiftGroupFilter').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-val]');
      if (!btn) return;
      state.shiftGroup = btn.dataset.val;
      state.focusedShiftId = null;
      document.querySelectorAll('#shiftGroupFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderShifts();
    });
    document.getElementById('shiftDayFilter').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-val]');
      if (!btn) return;
      state.shiftDay = btn.dataset.val;
      state.focusedShiftId = null;
      document.querySelectorAll('#shiftDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderShifts();
    });
    document.getElementById('btnResetShiftFilters').addEventListener('click', function () {
      state.shiftQuery = '';
      state.shiftGroup = 'all';
      state.shiftDay = 'all';
      state.focusedShiftId = null;
      state.highlightRoadName = null;
      document.getElementById('shiftSearchInput').value = '';
      document.querySelectorAll('#shiftGroupFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
      document.querySelectorAll('#shiftDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
      renderShifts();
    });
    // 詳情面板
    document.getElementById('btnCloseDetail').addEventListener('click', closeDetail);
    document.getElementById('detailBackdrop').addEventListener('click', closeDetail);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest && e.target.closest('.row[role="button"]');
      if (!row || e.target !== row) return;
      e.preventDefault();
      row.click();
    });
    window.addEventListener('resize', function () {
      document.body.classList.toggle('detail-open', Boolean(state.detail) && !isWideLayout());
    });
    markTodayOnDayFilters();

    // 新增路段 / 班別
    document.getElementById('btnAddRoad').addEventListener('click', function () { openRoadDrawer(null); });
    document.getElementById('btnAddShift').addEventListener('click', function () {
      const defDay = state.shiftDay === 'sunday' || state.roadDay === 'sunday' ? '週日' : (state.shiftDay === 'saturday' || state.roadDay === 'saturday' ? '週六' : '平日');
      openShiftDrawer(null, defDay);
    });

    // 全域點選委派
    document.addEventListener('click', function (e) {
      const tryChip = e.target.closest('[data-try-query]');
      if (tryChip) {
        const val = tryChip.dataset.tryQuery;
        state.roadQuery = val;
        document.getElementById('roadSearchInput').value = val;
        recordRecentSearch(val);
        renderRoads();
        return;
      }

      const copyBtn = e.target.closest('[data-copy-code]');
      if (copyBtn) {
        if (state.roadQuery.trim().length >= 2) recordRecentSearch(state.roadQuery.trim());
        copyText(copyBtn.dataset.copyCode, '路段代號');
        if (!copyBtn.dataset.origHtml) copyBtn.dataset.origHtml = copyBtn.innerHTML;
        copyBtn.classList.add('copied');
        copyBtn.textContent = '✓ 已複製';
        clearTimeout(copyBtn._copyTimer);
        copyBtn._copyTimer = setTimeout(function () {
          copyBtn.classList.remove('copied');
          if (copyBtn.dataset.origHtml) copyBtn.innerHTML = copyBtn.dataset.origHtml;
        }, 1000);
        return;
      }

      const copyShiftBtn = e.target.closest('[data-copy-shift]');
      if (copyShiftBtn) {
        const s = state.shifts.find(function (x) { return x.id === copyShiftBtn.dataset.copyShift; });
        if (s) {
          const areaStr = (s.areasSummary && s.areasSummary.length) ? '・' + s.areasSummary.join('/') : '';
          const lines = ['【' + s.name + '（' + s.dayType + areaStr + '）】'];
          if (s.tags.length) lines.push('類型：' + s.tags.join('、'));
          if (s.noteText) lines.push('備註：' + s.noteText);
          LINK_KINDS.forEach(function (k) { const line = linkLine(s, k); if (line) lines.push(line); });
          (s.parsedItems || []).forEach(function (item, idx) {
            const code = item.matchedRoads.length ? item.matchedRoads.map(function (r) { return r.code; }).join('/') : '未對照';
            const veh = item.matchedRoads.length ? '（' + item.matchedRoads[0].vehicleLabel + '）' : '';
            const note = item.note ? ' ※' + item.note : '';
            lines.push((idx + 1) + '. ' + item.cleanName + ' [' + code + ']' + veh + note);
          });
          copyText(lines.join('\n'), '班別路線');
          copyShiftBtn.classList.add('copied');
          copyShiftBtn.textContent = '✓ 已複製';
          clearTimeout(copyShiftBtn._copyTimer);
          copyShiftBtn._copyTimer = setTimeout(function () {
            copyShiftBtn.classList.remove('copied');
            copyShiftBtn.textContent = '📋 複製';
          }, 1200);
        }
        return;
      }

      const jumpShift = e.target.closest('[data-jump-shift]');
      if (jumpShift) {
        const hl = jumpShift.dataset.hlRoad || null;
        state.shiftQuery = '';
        state.shiftGroup = 'all';
        state.shiftDay = 'all';
        document.getElementById('shiftSearchInput').value = '';
        switchTab('shifts');
        state.highlightRoadName = hl;
        openDetail('shift', jumpShift.dataset.jumpShift);
        return;
      }

      const searchRoad = e.target.closest('[data-search-road]');
      if (searchRoad) {
        state.roadQuery = searchRoad.dataset.searchRoad;
        state.roadZone = 'all';
        state.roadVehicle = 'all';
        state.roadDay = 'all';
        document.getElementById('roadSearchInput').value = state.roadQuery;
        document.querySelectorAll('#roadVehicleFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
        document.querySelectorAll('#roadDayFilter .seg-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.val === 'all'); });
        renderZoneChips();
        switchTab('roads');
        const target = state.roads.find(function (x) { return normalizeCode(x.code) === normalizeCode(state.roadQuery); });
        if (target) openDetail('road', target.id); else renderRoads();
        return;
      }

      const editRoad = e.target.closest('[data-edit-road]');
      if (editRoad) {
        const r = state.roads.find(function (x) { return x.id === editRoad.dataset.editRoad; });
        if (r) openRoadDrawer(r, editRoad.dataset.focus);
        return;
      }

      const delRoad = e.target.closest('[data-delete-road]');
      if (delRoad) {
        const r = state.roads.find(function (x) { return x.id === delRoad.dataset.deleteRoad; });
        if (r) openConfirm('刪除路段', '確定要從 Google 試算表刪除「' + r.code + ' ' + r.name + '」嗎？', async function () {
          const ok = await deleteWithCheck('deleteRoad', r.id, roadSnapshot(r), '路段');
          if (!ok) return;
          state.roads = state.roads.filter(function (x) { return x.id !== r.id; });
          persistCache();
          renderAll();
          showToast('🗑️ 已從試算表刪除該路段', 'success');
        });
        return;
      }

      const editShift = e.target.closest('[data-edit-shift]');
      if (editShift) {
        const s = state.shifts.find(function (x) { return x.id === editShift.dataset.editShift; });
        if (s) openShiftDrawer(s);
        return;
      }

      const delShift = e.target.closest('[data-delete-shift]');
      if (delShift) {
        const s = state.shifts.find(function (x) { return x.id === delShift.dataset.deleteShift; });
        if (s) openConfirm('刪除班別', '確定要從 Google 試算表刪除班別「' + s.name + '」嗎？', async function () {
          const ok = await deleteWithCheck('deleteShift', s.id, shiftSnapshot(s), '班別');
          if (!ok) return;
          state.shifts = state.shifts.filter(function (x) { return x.id !== s.id; });
          if (state.focusedShiftId === s.id) state.focusedShiftId = null;
          persistCache();
          renderAll();
          showToast('🗑️ 已從試算表刪除該班別', 'success');
        });
        return;
      }

      if (e.target.id === 'btnQuickAddSunday' || e.target.id === 'btnQuickAddSunday2') {
        openShiftDrawer(null, '週日');
        return;
      }

      const openRoad = e.target.closest('[data-open-road]');
      if (openRoad) {
        openDetail('road', openRoad.dataset.openRoad);
        return;
      }
      const openShift = e.target.closest('[data-open-shift]');
      if (openShift) {
        state.highlightRoadName = null;
        openDetail('shift', openShift.dataset.openShift);
        return;
      }

      const chip = e.target.closest('.chip-insert');
      if (chip) {
        const inp = document.getElementById(chip.dataset.target);
        const t = chip.dataset.text;
        inp.value = inp.value.trim() ? inp.value.trim() + '；' + t : t;
        inp.focus();
      }
    });

    // 路段抽屜事件
    document.getElementById('rfZoneSelect').addEventListener('change', toggleCustomZoneFields);
    document.getElementById('rfCode').addEventListener('input', checkRoadCodeDuplicate);
    document.getElementById('rfName').addEventListener('input', checkRoadRenameWarning);
    document.getElementById('roadForm').addEventListener('submit', handleSaveRoad);

    // 回頂部懸浮按鈕
    const topBtn = document.getElementById('btnBackToTop');
    window.addEventListener('scroll', function () {
      topBtn.classList.toggle('hidden', window.scrollY < 320);
    }, { passive: true });
    topBtn.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    document.getElementById('btnCloseRoadDrawer').addEventListener('click', function () { requestCloseDrawer('road'); });
    document.getElementById('btnCancelRoadDrawer').addEventListener('click', function () { requestCloseDrawer('road'); });
    // 點旁邊空白處不關閉，避免編輯到一半誤觸

    // 班別抽屜事件
    document.getElementById('shiftForm').addEventListener('submit', handleSaveShift);
    document.getElementById('btnCloseShiftDrawer').addEventListener('click', function () { requestCloseDrawer('shift'); });
    document.getElementById('btnCancelShiftDrawer').addEventListener('click', function () { requestCloseDrawer('shift'); });
    // 點旁邊空白處不關閉，避免編輯到一半誤觸
    document.getElementById('shiftEditorModeTabs').addEventListener('click', function (e) {
      const b = e.target.closest('[data-mode]');
      if (b) setShiftEditorMode(b.dataset.mode);
    });
    document.getElementById('sfRouteText').addEventListener('input', renderShiftTextPreview);

    const pickerInput = document.getElementById('routeRoadPickerInput');
    const pickerDd = document.getElementById('routeRoadPickerDropdown');
    pickerInput.addEventListener('input', function (e) { renderRoadPickerDropdown(e.target.value); });
    pickerInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        const opt = pickerDd.querySelector('[data-pick-road]');
        const name = opt ? opt.dataset.pickRoad : pickerInput.value.trim();
        if (name) {
          state.visualStops.push({ regionPrefix: '', name: name, note: '' });
          renderVisualStops();
          pickerInput.value = '';
          pickerDd.classList.add('hidden');
        }
      }
    });
    pickerDd.addEventListener('click', function (e) {
      const opt = e.target.closest('[data-pick-road]');
      if (!opt) return;
      state.visualStops.push({ regionPrefix: '', name: opt.dataset.pickRoad, note: '' });
      renderVisualStops();
      pickerInput.value = '';
      pickerDd.classList.add('hidden');
      pickerInput.focus();
    });

    const vList = document.getElementById('visualStopsList');
    vList.addEventListener('input', function (e) {
      if (e.target.dataset.stopNameIdx != null) state.visualStops[Number(e.target.dataset.stopNameIdx)].name = e.target.value;
      if (e.target.dataset.stopNoteIdx != null) state.visualStops[Number(e.target.dataset.stopNoteIdx)].note = e.target.value;
    });
    vList.addEventListener('change', function (e) { if (e.target.dataset.stopNameIdx != null) renderVisualStops(); });
    vList.addEventListener('click', function (e) {
      const up = e.target.closest('[data-move-up]');
      if (up) {
        const i = Number(up.dataset.moveUp);
        if (i > 0) { const t = state.visualStops[i - 1]; state.visualStops[i - 1] = state.visualStops[i]; state.visualStops[i] = t; renderVisualStops(); }
        return;
      }
      const dn = e.target.closest('[data-move-down]');
      if (dn) {
        const i = Number(dn.dataset.moveDown);
        if (i < state.visualStops.length - 1) { const t = state.visualStops[i + 1]; state.visualStops[i + 1] = state.visualStops[i]; state.visualStops[i] = t; renderVisualStops(); }
        return;
      }
      const rm = e.target.closest('[data-remove-stop]');
      if (rm) { state.visualStops.splice(Number(rm.dataset.removeStop), 1); renderVisualStops(); }
    });
    // 只有按住左側序號圓標 (.drag-handle) 時才暫時開啟拖拉，避免反白輸入框文字時誤觸拖拉
    vList.addEventListener('mousedown', function (e) {
      const handle = e.target.closest('.drag-handle');
      const row = e.target.closest('.visual-stop-row');
      if (row) row.setAttribute('draggable', handle ? 'true' : 'false');
    });
    vList.addEventListener('mouseup', function () {
      vList.querySelectorAll('.visual-stop-row[draggable="true"]').forEach(function (r) {
        r.setAttribute('draggable', 'false');
      });
    });
    vList.addEventListener('dragstart', function (e) {
      const r = e.target.closest('.visual-stop-row');
      if (!r || r.getAttribute('draggable') !== 'true') {
        e.preventDefault();
        return;
      }
      state.dragIndex = Number(r.dataset.stopIdx);
      r.classList.add('dragging');
    });
    vList.addEventListener('dragend', function (e) {
      const r = e.target.closest('.visual-stop-row');
      if (r) {
        r.classList.remove('dragging');
        r.setAttribute('draggable', 'false');
      }
      vList.querySelectorAll('.drag-over').forEach(function (el) { el.classList.remove('drag-over'); });
      state.dragIndex = null;
    });
    vList.addEventListener('dragover', function (e) {
      e.preventDefault();
      const targetRow = e.target.closest('.visual-stop-row');
      vList.querySelectorAll('.drag-over').forEach(function (el) {
        if (el !== targetRow) el.classList.remove('drag-over');
      });
      if (targetRow && Number(targetRow.dataset.stopIdx) !== state.dragIndex) {
        targetRow.classList.add('drag-over');
      }
    });
    vList.addEventListener('dragleave', function (e) {
      const targetRow = e.target.closest('.visual-stop-row');
      if (targetRow && !targetRow.contains(e.relatedTarget)) {
        targetRow.classList.remove('drag-over');
      }
    });
    vList.addEventListener('drop', function (e) {
      e.preventDefault();
      vList.querySelectorAll('.drag-over').forEach(function (el) { el.classList.remove('drag-over'); });
      const targetRow = e.target.closest('.visual-stop-row');
      if (!targetRow || state.dragIndex == null) return;
      const to = Number(targetRow.dataset.stopIdx);
      if (to === state.dragIndex) return;
      const m = state.visualStops.splice(state.dragIndex, 1)[0];
      state.visualStops.splice(to, 0, m);
      state.dragIndex = null;
      renderVisualStops();
    });

    // 設定 & 刪除確認
    document.getElementById('btnCloseSettingsModal').addEventListener('click', closeSettingsModal);
    document.getElementById('settingsModalBackdrop').addEventListener('click', function (e) { if (e.target === e.currentTarget) closeSettingsModal(); });
    document.getElementById('btnSaveSettings').addEventListener('click', handleSaveSettings);

    document.getElementById('btnCloseConfirmModal').addEventListener('click', closeConfirm);
    document.getElementById('btnCancelConfirm').addEventListener('click', closeConfirm);
    document.getElementById('btnDoConfirm').addEventListener('click', async function () {
      if (!state.confirmCallback) return;
      const btn = document.getElementById('btnDoConfirm');
      btn.disabled = true;
      btn.textContent = '⏳ 刪除中...';
      try {
        await state.confirmCallback();
        if (!document.getElementById('confirmModalBackdrop').classList.contains('hidden')) closeConfirm();
      } catch (err) {
        if (err.message !== 'NO_GAS_URL') showToast('刪除失敗：' + err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '確認刪除';
      }
    });

    // 切回網頁分頁時：有支援版本號就立刻輕量檢查一次，否則超過 3 分鐘才靜默同步
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') {
        clearTimeout(pollTimerId);
        return;
      }
      if (!state.config.gasWebAppUrl) return;
      if (state.versionApiSupported) {
        if (Date.now() - state.lastSyncMs > 10000) checkRemoteVersion();
        else scheduleVersionPoll();
      } else if (!isAnyDrawerOpen() && Date.now() - state.lastSyncMs > 3 * 60 * 1000) {
        apiFetchAll(true);
      }
    });

    // 快捷鍵
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (state.detail && !isAnyDrawerOpen()) closeDetail();
        if (!document.getElementById('confirmModalBackdrop').classList.contains('hidden')) { closeConfirm(); return; }
        pickerDd.classList.add('hidden');
        if (!document.getElementById('roadDrawerBackdrop').classList.contains('hidden')) {
          requestCloseDrawer('road'); // 從班別打開的，關掉後回到班別
          return;
        }
        if (!document.getElementById('shiftDrawerBackdrop').classList.contains('hidden')) {
          requestCloseDrawer('shift');
          return;
        }
        closeSettingsModal();
        closeLogsModal();
        closeConfirm();
        pickerDd.classList.add('hidden');
        return;
      }
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        e.preventDefault();
        document.getElementById(state.activeTab === 'roads' ? 'roadSearchInput' : 'shiftSearchInput').focus();
      }
    });
  }

  // =========================================================================
  // 12. 啟動
  // =========================================================================
  function init() {
    bindEvents();
    if (!state.config.gasWebAppUrl) {
      apiFetchAll(false);
      return;
    }
    const hadCache = loadCache();
    if (hadCache) {
      switchTab('roads');
      setSyncStatus('syncing', '正在檢查試算表更新...');
    }
    apiFetchAll(hadCache);
  }

  init();
})();
