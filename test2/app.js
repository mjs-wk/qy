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
    editMode: true,         // 修改按鈕直接放在詳情裡，不用先切換模式

    // 路段查詢條件
    roadQuery: '',
    roadZone: 'all',
    roadVehicle: 'all',
    roadDay: 'all',
    roadFee: 'all',         // all | now | fri | sat | sun | todo
    rates: {},              // 路段系統ID → 收費設定
    ratesReady: true,       // 後端有沒有裝收費功能
    picking: false,         // 一次改多條
    picked: new Set(),
    feeForm: null,
    roadLimit: 60,
    browseAllRoads: true,  // 預設清爽待搜，點「展開瀏覽全部」才顯示完整列表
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

  function rebuildRelationships() {
    const zoneMap = new Map();
    const normRoadMap = buildNormRoadMap();

    state.roads.forEach(function (r) {
      r.vehicleLabel = detectVehicleLabel(r.name, r.vehicleLabel);
      r.weekdayShifts = [];
      r.saturdayShifts = [];
      r.sundayShifts = [];
      r.derivedNotes = r.note ? [r.note] : [];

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
            if (info.note && !r.derivedNotes.includes(info.note)) {
              r.derivedNotes.push(info.note);
            }
          });
        });
      });

      s.areasSummary = Array.from(areaNames);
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
    document.getElementById('btnAddRoad').classList.toggle('hidden', !visible);
    document.getElementById('btnAddShift').classList.toggle('hidden', !visible);
    if (!visible) ['finderRoads', 'finderShifts', 'feeNotice', 'pickBar'].forEach(function (id) { document.getElementById(id).classList.add('hidden'); });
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
    return Boolean(state.feeForm) || !document.getElementById('roadDrawerBackdrop').classList.contains('hidden') ||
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
        showToast('同事剛更新資料' + summaryText + '，您關閉編輯後將自動同步', 'info', 4800);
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
          showLoginGate('' + AUTH_MESSAGES.wrong);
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
            showToast('同事剛更新資料' + summaryText + '，您關閉編輯後將自動同步', 'info', 4800);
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
      const got = await Promise.all([gasRead('getAll'), fetchRates()]);
      const data = got[0];
      if (!data.ok) {
        if (authProblem(data.error) === 'wrong') {
          safeRemove(STORAGE_KEYS.CACHE);
          state.roads = [];
          state.shifts = [];
          showLoginGate('' + (state.config.apiKey ? AUTH_MESSAGES.wrong : '後端現在需要口令，請輸入公司內部口令。'));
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
        showToast('其他同事剛更新資料' + desc + '，畫面已自動同步最新版', 'info', 4800);
      } else {
        if (state.activeTab === 'roads' && !state.roadQuery && isWideLayout()) {
          setTimeout(function () {
            const inp = document.getElementById('roadSearchInput');
            if (inp) inp.focus();
          }, 40);
        }
        if (!silent && state.syncAsked) showToast('已同步最新資料（' + state.roads.length + ' 路段 / ' + state.shifts.length + ' 班別）', 'success');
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
        showToast('試算表已寫入，但即時推播失敗：' + data.fbPushError, 'error', 6000);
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
      rates: state.rates,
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
        state.rates = d.rates || {};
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
    stack.textContent = '';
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
    document.getElementById('finderRoads').classList.toggle('hidden', tab !== 'roads');
    document.getElementById('finderShifts').classList.toggle('hidden', tab !== 'shifts');
    if (tab !== 'roads' && state.picking) setPicking(false);
    if (tab === 'shifts') renderShifts(); else renderRoads();
    renderPickBar();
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
    if (!matchFee(r)) return false;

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


  // =========================================================================
  // 收費：價錢、收費日、收費時間
  // 沒有人改過的路段先用預設值，並標示「尚未確認」。
  // =========================================================================
  const CFG = window.APP_CONFIG || {};
  const DEFAULT_PRICE = Number(CFG.testHourlyRate) || 50;
  const DEFAULT_START = CFG.testStart || '08:00';
  const DEFAULT_END = CFG.testEnd || '20:00';
  const WEEK = ['一', '二', '三', '四', '五', '六', '日'];

  function feeOf(r) {
    const saved = state.rates[r.id];
    if (saved) return saved;
    const notes = (r.derivedNotes || []).join(' ');
    const days = [1, 2, 3, 4, 5];
    if (!/週六不收費/.test(notes)) days.push(6);
    if (/週日收費/.test(notes)) days.push(7);
    return { price: DEFAULT_PRICE, unit: /汽車計次/.test(notes) ? '次' : '時', days: days, start: DEFAULT_START, end: DEFAULT_END, isDefault: true };
  }
  function toFee(x) {
    return {
      price: Number(x.price), unit: x.unit === '次' ? '次' : '時',
      days: String(x.days).split(',').map(Number).filter(function (d) { return d >= 1 && d <= 7; }),
      start: String(x.start), end: String(x.end), by: x.by || '', at: x.at || ''
    };
  }
  function unitText(f) { return f.unit === '次' ? '元／次' : '元／小時'; }
  function priceText(f) { return (f.unit === '次' ? '每次 ' : '每小時 ') + f.price + ' 元'; }
  function daysText(days) {
    const k = days.join('');
    if (k === '1234567') return '每天';
    if (k === '12345') return '週一到週五';
    if (k === '123456') return '週一到週六';
    if (k === '67') return '週六、週日';
    return '週' + days.map(function (d) { return WEEK[d - 1]; }).join('、');
  }
  function feeState(f) {
    const now = new Date();
    const day = now.getDay() || 7;
    const hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    if (!f.days.includes(day)) return { on: false, text: '今天不收費' };
    if (hm < f.start) return { on: false, text: f.start + ' 開始收' };
    if (hm >= f.end) return { on: false, text: '今天已結束' };
    return { on: true, text: '收費中' };
  }
  function stateHtml(f) {
    const st = feeState(f);
    return '<span class="state' + (st.on ? ' on' : '') + '">' + st.text + '</span>';
  }
  function weekHtml(f, cls) {
    return '<span class="' + cls + '" role="img" aria-label="' + daysText(f.days) + '收費">' + WEEK.map(function (w, i) {
      return '<i' + (f.days.includes(i + 1) ? ' class="on"' : '') + '>' + w + '</i>';
    }).join('') + '</span>';
  }

  function setRates(list) {
    const next = {};
    list.forEach(function (x) { if (x && x.roadId) next[x.roadId] = toFee(x); });
    state.rates = next;
  }

  // 收費另外讀取；後端還沒裝收費功能時，其他查詢照常使用
  async function fetchRates() {
    const cfg = state.config;
    try {
      const res = await fetch(cfg.gasWebAppUrl, {
        method: 'POST', redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'getRates', key: cfg.apiKey || '' })
      });
      const data = await res.json();
      if (data.ok && Array.isArray(data.rates)) {
        setRates(data.rates);
        state.ratesReady = true;
        state.ratesError = '';
      } else {
        state.ratesReady = false;
        state.ratesError = authProblem(data.error) ? friendlyError(data.error) : '';
      }
    } catch (err) {
      state.ratesReady = false;
      state.ratesError = '收費資料暫時讀不到，畫面上可能是舊的，請稍後重新同步。';
    }
    state.lastRatesMs = Date.now();
  }
  async function refreshRates() {
    if (!state.config.gasWebAppUrl || !state.roads.length || state.feeForm || state.isMutating || state.isFetching) return;
    const before = JSON.stringify(state.rates);
    await fetchRates();
    if (before !== JSON.stringify(state.rates) && !state.feeForm) { persistCache(); renderRoads(); renderDetail(); }
  }

  // ---- 修改收費視窗 ----
  function openFeeForm(ids) {
    const roads = ids.map(function (id) { return state.roads.find(function (r) { return r.id === id; }); }).filter(Boolean);
    if (!roads.length) return;
    const f = feeOf(roads[0]);
    state.feeForm = {
      roads: roads.map(function (r) { return { id: r.id, code: r.code, name: r.name, seenAt: (state.rates[r.id] || {}).at || '' }; }),
      unit: f.unit, days: f.days.slice()
    };
    document.getElementById('feeTitle').textContent = roads.length === 1 ? roads[0].name : '一次改 ' + roads.length + ' 條路';
    document.getElementById('feeSub').textContent = roads.length === 1 ? roads[0].code + '，' + roads[0].vehicleLabel : '存檔後，這 ' + roads.length + ' 條路的收費會變成一樣';
    document.getElementById('feePrice').value = f.price;
    fillTimes(f.start, f.end);
    const satNote = roads.filter(function (r) { return (r.derivedNotes || []).join(' ').includes('週六不收費'); }).length;
    state.feeForm.satNote = satNote;
    clearFormError('feeError');
    renderFeeForm();
    document.getElementById('feeBackdrop').classList.remove('hidden');
    document.querySelector('#feeBackdrop .drawer-body').scrollTop = 0;
    document.getElementById('btnCloseFee').focus({ preventScroll: true });
  }
  function closeFeeForm() {
    state.feeForm = null;
    document.getElementById('feeBackdrop').classList.add('hidden');
    flushPendingRemoteSync();
  }
  function fillTimes(start, end) {
    const opts = [];
    for (let m = 0; m <= 1440; m += 30) opts.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
    [['feeStart', start], ['feeEnd', end]].forEach(function (p) {
      const list = opts.filter(function (t) { return p[0] === 'feeStart' ? t !== '24:00' : t !== '00:00'; });
      if (!list.includes(p[1])) { list.push(p[1]); list.sort(); }
      const el = document.getElementById(p[0]);
      el.innerHTML = list.map(function (t) { return '<option>' + escapeHtml(t) + '</option>'; }).join('');
      el.value = p[1];
    });
  }
  function readFeeForm() {
    return {
      price: Number(document.getElementById('feePrice').value), unit: state.feeForm.unit,
      days: state.feeForm.days.slice().sort(), start: document.getElementById('feeStart').value, end: document.getElementById('feeEnd').value
    };
  }
  function feeProblem(f) {
    if (!Number.isInteger(f.price) || f.price < 1 || f.price > 9999) return '價錢請填 1 到 9999 的整數。';
    if (!f.days.length) return '請至少選一天收費。';
    if (f.start >= f.end) return '結束時間要比開始時間晚。';
    return '';
  }
  function renderFeeForm() {
    if (!state.feeForm) return;
    const f = readFeeForm();
    const key = f.days.join('');
    document.querySelectorAll('[data-fee-unit]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.feeUnit === f.unit)); });
    document.querySelectorAll('[data-fee-days]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.feeDays === key)); });
    document.querySelectorAll('[data-fee-day]').forEach(function (b) { b.setAttribute('aria-pressed', String(f.days.includes(Number(b.dataset.feeDay)))); });
    const bad = feeProblem(f);
    document.getElementById('feeResult').innerHTML = bad ? escapeHtml(bad)
      : '存檔後會顯示<b>' + daysText(f.days) + '，' + f.start + ' 到 ' + f.end + '<br>' + priceText(f) + '</b>';
    document.getElementById('feeNoteWarn').classList.toggle('hidden', !(state.feeForm.satNote && f.days.includes(6)));
    const btn = document.getElementById('btnSaveFee');
    if (!state.isMutating) btn.textContent = state.feeForm.roads.length === 1 ? '儲存' : '儲存 ' + state.feeForm.roads.length + ' 條路';
  }
  async function saveFeeForm(e) {
    e.preventDefault();
    if (!state.feeForm || state.isMutating) return;
    const f = readFeeForm();
    const bad = feeProblem(f);
    if (bad) { showFormError('feeError', bad); return; }
    clearFormError('feeError');
    const n = state.feeForm.roads.length;
    const btn = document.getElementById('btnSaveFee');
    btn.disabled = true;
    btn.textContent = '儲存中…';
    try {
      const res = await apiMutate('saveRates', { items: state.feeForm.roads.map(function (r) {
        return { roadId: r.id, code: r.code, name: r.name, seenAt: r.seenAt, price: f.price, unit: f.unit, days: f.days.join(','), start: f.start, end: f.end };
      }) });
      if (!Array.isArray(res.rates)) throw new Error('後端還沒裝收費功能，請管理員先更新 Apps Script。');
      res.rates.forEach(function (x) { state.rates[x.roadId] = toFee(x); });
      state.ratesReady = true;
      persistCache();
      closeFeeForm();
      setPicking(false);
      renderDetail();
      showToast(n === 1 ? '已儲存收費' : '已儲存 ' + n + ' 條路的收費', 'success');
    } catch (err) {
      if (err.conflict) {
        closeFeeForm();
        await fetchRates();
        renderRoads();
        renderDetail();
        showToast('沒有存進去：同事剛剛改過這條路。畫面已更新，請看過再改一次。', 'error', 6500);
      } else if (err.message !== 'NO_GAS_URL') {
        const old = /不支援的|未知的?(操作|動作)|unknown action/i.test(err.message);
        showFormError('feeError', '沒有存進去：' + (old ? '後端還沒裝收費功能，請管理員先更新 Apps Script。' : err.message));
      }
    } finally {
      btn.disabled = false;
      renderFeeForm();
    }
  }

  // ---- 一次改多條 ----
  function setPicking(on) {
    state.picking = on;
    state.picked.clear();
    document.body.classList.toggle('picking', on);
    if (on) closeDetail();
    renderRoads();
  }
  function filteredRoads() {
    const ctx = getRoadQueryContext();
    return state.roads.filter(function (r) { return roadMatches(r, ctx, false); });
  }
  function renderPickBar() {
    document.getElementById('pickBar').classList.toggle('hidden', !state.picking || state.activeTab !== 'roads');
    document.getElementById('pickCount').textContent = '已選 ' + state.picked.size + ' 條';
    document.getElementById('btnPickEdit').disabled = state.picked.size === 0;
    const list = state.picking ? filteredRoads() : [];
    const all = list.length > 0 && list.every(function (r) { return state.picked.has(r.id); });
    document.getElementById('btnPickAll').textContent = all ? '全不選' : '全選 ' + list.length;
  }

  // ---- 上方三個下拉選單 ----
  function syncSelects() {
    const z = document.getElementById('selZone');
    const html = '<option value="all">全部地區</option>' + state.zones.map(function (x) { return '<option value="' + escapeHtml(x.name) + '">' + escapeHtml(x.name) + '</option>'; }).join('');
    if (z.dataset.html !== html) { z.innerHTML = html; z.dataset.html = html; }
    [['selZone', 'roadZone'], ['selVehicle', 'roadVehicle'], ['selFee', 'roadFee'], ['selShiftDay', 'shiftDay'], ['selShiftGroup', 'shiftGroup']].forEach(function (p) {
      const el = document.getElementById(p[0]);
      el.value = state[p[1]];
      el.classList.toggle('on', state[p[1]] !== 'all');
    });
  }
  function matchFee(r) {
    if (state.roadFee === 'all') return true;
    const f = feeOf(r);
    if (state.roadFee === 'todo') return Boolean(f.isDefault);
    if (state.roadFee === 'now') return feeState(f).on;
    const k = f.days.join('');
    if (state.roadFee === 'fri') return k === '12345';
    if (state.roadFee === 'sat') return k === '123456';
    return f.days.includes(7);
  }
  function bindFeeEvents() {
    const on = function (id, ev, fn) { document.getElementById(id).addEventListener(ev, fn); };
    [['selZone', 'roadZone'], ['selVehicle', 'roadVehicle'], ['selFee', 'roadFee']].forEach(function (p) {
      on(p[0], 'change', function (e) { state[p[1]] = e.target.value; state.roadLimit = 60; renderRoads(); window.scrollTo(0, 0); });
    });
    [['selShiftDay', 'shiftDay'], ['selShiftGroup', 'shiftGroup']].forEach(function (p) {
      on(p[0], 'change', function (e) { state[p[1]] = e.target.value; renderShifts(); window.scrollTo(0, 0); });
    });
    on('feeForm', 'submit', saveFeeForm);
    on('feeForm', 'input', renderFeeForm);
    on('btnCloseFee', 'click', closeFeeForm);
    on('btnCancelFee', 'click', closeFeeForm);
    on('btnPick', 'click', function () { setPicking(true); });
    on('btnPickCancel', 'click', function () { setPicking(false); });
    on('btnPickEdit', 'click', function () { openFeeForm(Array.from(state.picked)); });
    on('btnPickAll', 'click', function () {
      const list = filteredRoads();
      const all = list.every(function (r) { return state.picked.has(r.id); });
      list.forEach(function (r) { if (all) state.picked.delete(r.id); else state.picked.add(r.id); });
      renderRoads();
    });
    const menu = document.getElementById('menu');
    const btn = document.getElementById('btnMenu');
    btn.addEventListener('click', function () { menu.hidden = !menu.hidden; btn.setAttribute('aria-expanded', String(!menu.hidden)); });
    document.addEventListener('click', function (e) {
      if (!e.target.closest('#btnMenu')) { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
      const t = e.target.closest('[data-step],[data-fee-unit],[data-fee-days],[data-fee-day],[data-edit-fee]');
      if (!t) return;
      const d = t.dataset;
      if (d.editFee) { openFeeForm([d.editFee]); return; }
      if (!state.feeForm) return;
      if (d.step) {
        const inp = document.getElementById('feePrice');
        const v = Number(inp.value) || 0;
        inp.value = Math.min(9999, Math.max(5, Number(d.step) > 0 ? Math.floor(v / 5) * 5 + 5 : Math.ceil(v / 5) * 5 - 5));
      }
      if (d.feeUnit) state.feeForm.unit = d.feeUnit;
      if (d.feeDays) state.feeForm.days = d.feeDays.split('').map(Number);
      if (d.feeDay) {
        const n = Number(d.feeDay);
        const list = state.feeForm.days;
        state.feeForm.days = list.includes(n) ? list.filter(function (x) { return x !== n; }) : list.concat(n).sort();
      }
      clearFormError('feeError');
      renderFeeForm();
    });
    // 每分鐘更新「收費中」；每三分鐘看一次同事有沒有改收費
    setInterval(function () {
      if (document.visibilityState !== 'visible' || !state.roads.length) return;
      if (Date.now() - (state.lastRatesMs || 0) > 175000) refreshRates();
      if (state.activeTab === 'roads' && !document.getElementById('selFee').matches(':focus')) renderRoads();
    }, 60000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && Date.now() - (state.lastRatesMs || 0) > 60000) refreshRates();
    });
  }

  function renderRoads() {
    syncSelects();
    renderPickBar();
    const q = state.roadQuery.trim();
    const normQ = normalizeText(q);
    const normCodeQ = normalizeCode(q);

    document.getElementById('btnClearRoadSearch').classList.toggle('hidden', !q);
    renderZoneChips();

    const hasFilter = Boolean(q || state.roadZone !== 'all' || state.roadVehicle !== 'all' || state.roadFee !== 'all');
    const idlePanel = document.getElementById('roadIdlePanel');
    const grid = document.getElementById('roadsGrid');
    const moreWrap = document.getElementById('roadsLoadMoreWrap');
    const shortcutBar = document.getElementById('shiftShortcutBar');
    const resetBtn = document.getElementById('btnResetRoadFilters');

    if (state.roads.length === 0) {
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
      filtered.sort(function (a, b) {
        const aExact = a.normCode === normCodeQ ? 1 : 0;
        const bExact = b.normCode === normCodeQ ? 1 : 0;
        return bExact - aExact;
      });
    }

    document.getElementById('roadCountText').innerHTML = '<strong>' + filtered.length + '</strong> 條路';
    resetBtn.textContent = (!hasFilter && state.browseAllRoads) ? '收合列表' : '清除條件';
    resetBtn.classList.toggle('hidden', !hasFilter);
    document.getElementById('btnPick').classList.toggle('hidden', state.picking || filtered.length === 0);
    const done = state.roads.filter(function (r) { return state.rates[r.id]; }).length;
    const notice = document.getElementById('feeNotice');
    notice.classList.toggle('hidden', state.ratesReady && done === state.roads.length);
    notice.firstElementChild.textContent = !state.ratesReady ? (state.ratesError || '目前只能看預設收費，還不能存檔。請管理員先更新 Apps Script。')
      : '還有 ' + (state.roads.length - done) + ' 條路沒確認收費，先顯示預設值，請勿拿來開單。';

    if (filtered.length === 0) {
      const sundayHint = state.roadDay === 'sunday'
        ? '<p>目前尚無「週日」排入的路段。點右上角選單的「新增班別」選擇「週日」即可新增。</p>'
        : '<p>找不到符合條件的路段，試著換個關鍵字或清除條件。</p>';
      grid.innerHTML = '<div class="empty-state">' + sundayHint +
        (state.roadDay === 'sunday' && state.editMode ? '<button type="button" class="btn btn-primary btn-sm" id="btnQuickAddSunday">＋ 立即新增週日班別</button>' : '') +
        '</div>';
      moreWrap.classList.add('hidden');
      return;
    }

    const selectedId = state.detail && state.detail.type === 'road' ? state.detail.id : null;
    const visible = filtered.slice(0, state.roadLimit);
    let lastZone = null;
    let html = '';
    visible.forEach(function (r) {
      const zone = r.zoneName || '未分類';
      if (zone !== lastZone) {
        html += (lastZone === null ? '' : '</div>') + '<h2 class="zone-head">' + escapeHtml(zone) + '</h2><div class="panel">';
        lastZone = zone;
      }
      const f = feeOf(r);
      const picked = state.picked.has(r.id);
      const note = r.derivedNotes.filter(function (t) { return !(t === '週六不收費' && !f.days.includes(6)); }).join(' / ');
      html += '<div class="row road-row' + (r.id === selectedId ? ' selected' : '') + (picked ? ' picked' : '') + '" data-open-road="' + escapeHtml(r.id) + '" role="' + (state.picking ? 'checkbox" aria-checked="' + picked : 'button') + '" tabindex="0">' +
        (state.picking ? '<span class="tick">' + (picked ? icon('check') : '') + '</span>' : '') +
        '<div><div class="r-name">' + highlightText(r.name, q) + '</div>' +
          '<div class="r-sub"><span class="code">' + codeHtml(r.code, q) + '</span><span>' + escapeHtml(r.vehicleLabel) + '</span></div>' +
          '<div class="r-when">' + weekHtml(f, 'week') + '<span>' + f.start + '–' + f.end + '</span></div>' +
          (note ? '<div class="r-note">' + highlightText(note, q) + '</div>' : '') +
        '</div>' +
        '<div class="r-fee"><b>' + f.price + '</b><small>' + unitText(f) + '</small>' + (f.isDefault ? '<span class="state todo">尚未確認</span>' : stateHtml(f)) + '</div>' +
      '</div>';
    });
    grid.innerHTML = html + '</div>';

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
    syncSelects();

    const list = state.shifts.filter(function (s) {
      if (state.shiftGroup !== 'all' && s.group !== state.shiftGroup) return false;
      if (state.shiftDay !== 'all' && dayKeyOf(s.dayType) !== state.shiftDay) return false;
      if (q) {
        const hitName = normalizeText(s.name).includes(normQ);
        const hitNote = normalizeText(s.note).includes(normQ);
        const hitRoute = normalizeText(s.routeContent).includes(normQ);
        const hitCode = s.parsedItems.some(function (item) {
          return item.matchedRoads.some(function (r) { return r.normCode.includes(normalizeCode(q)); });
        });
        if (!hitName && !hitNote && !hitRoute && !hitCode) return false;
      }
      return true;
    });

    const hasFilter = Boolean(q || state.shiftGroup !== 'all' || state.shiftDay !== 'all');
    document.getElementById('shiftCountText').innerHTML = '<strong>' + list.length + '</strong> 個班別';
    document.getElementById('btnResetShiftFilters').classList.toggle('hidden', !hasFilter);

    const grid = document.getElementById('shiftsGrid');
    if (list.length === 0) {
      const msg = state.shiftDay === 'sunday'
        ? '<p>目前尚未建立「週日」班別路線。點右上角選單的「新增班別」並選擇日別「週日」即可新增。</p>'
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
                '<div class="row-meta">' +
                  (areas.length ? '<span>' + icon('pin') + ' ' + escapeHtml(areas.join('、')) + '</span>' : '<span>未對照地區</span>') +
                '</div>' +
                (s.note ? '<div class="row-note">' + icon('info') + ' ' + highlightText(s.note, q) + '</div>' : '') +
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
    }
  }

  function closeDetail() {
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

  function roadDetailHtml(r) {
    const f = feeOf(r);
    const byDay = roadShiftsByDay(r);
    const daysHtml = DAY_ORDER.map(function (d) {
      const items = byDay[d.key];
      return '<div class="detail-day-row"><span>' + d.label + '</span><div class="detail-day-pills">' + (items.length
        ? items.map(function (s) {
            return '<button type="button" class="shift-pill ' + d.key + '" data-jump-shift="' + escapeHtml(s.id) + '" data-hl-road="' + escapeHtml(r.name) + '">' + escapeHtml(s.name) + '</button>';
          }).join('')
        : '<span class="no-shift-hint">沒有排班</span>') + '</div></div>';
    }).join('');
    return (
      '<h2>' + escapeHtml(r.name) + '</h2>' +
      '<p class="d-sub">' + escapeHtml(r.zoneName || '未分類') + '，' + escapeHtml(r.vehicleLabel) + '</p>' +
      '<div class="d-fee"><b>' + f.price + '</b><span>' + unitText(f) + '</span>' + stateHtml(f) + '</div>' +
      weekHtml(f, 'd-week') +
      '<p class="d-when">' + daysText(f.days) + '，' + f.start + ' 到 ' + f.end + '</p>' +
      (f.isDefault ? '<p class="d-by todo">這是預設值，還沒有人確認過</p>' : '<p class="d-by">' + escapeHtml(f.by || '網頁端') + '，' + escapeHtml(f.at.slice(0, 16)) + ' 修改</p>') +
      '<button type="button" class="main-btn" data-edit-fee="' + escapeHtml(r.id) + '">' + (f.isDefault ? '確認或修改收費' : '修改收費') + '</button>' +
      '<button type="button" class="copy-code" data-copy-code="' + escapeHtml(r.code) + '">' + codeHtml(r.code) + '<span>複製代號</span></button>' +
      (r.derivedNotes.length ? '<div class="detail-note">' + icon('info') + '<div>' + r.derivedNotes.map(escapeHtml).join('<br>') + '</div></div>' : '') +
      '<div class="detail-section-title">排入的班別</div>' + daysHtml +
      '<div class="detail-actions">' +
        '<button type="button" class="btn" data-edit-road="' + escapeHtml(r.id) + '">修改路名、代號、備註</button>' +
        '<button type="button" class="btn btn-danger-soft" data-delete-road="' + escapeHtml(r.id) + '">刪除</button>' +
      '</div>'
    );
  }

  function stopFeeText(r, dayType) {
    const f = feeOf(r);
    if (dayType === '週六' && !f.days.includes(6)) return '週六不收費';
    if (dayType === '週日' && !f.days.includes(7)) return '週日不收費';
    return priceText(f) + '，' + f.start + '–' + f.end + (f.isDefault ? '（尚未確認）' : '');
  }

  function shiftDetailHtml(s) {
    const items = Array.isArray(s.parsedItems) ? s.parsedItems : [];
    const areas = Array.isArray(s.areasSummary) ? s.areasSummary : [];
    const multiArea = areas.length > 1;
    let lastAreaName = '';
    let n = 0;

    const stopsHtml = items.map(function (item) {
      n++;
      const isHl = state.highlightRoadName && normalizeText(item.cleanName) === normalizeText(state.highlightRoadName);
      const noteTag = item.note ? '<span class="inline-note">' + escapeHtml(item.note) + '</span>' : '';
      if (item.matchedRoads.length === 0) {
        return (
          '<div class="stop ' + (isHl ? 'highlight-stop' : '') + '">' +
            '<span class="stop-no">' + n + '</span>' +
            '<div class="stop-body"><div class="stop-name-line"><strong>' + escapeHtml(item.cleanName) + '</strong>' + noteTag + '</div></div>' +
            '<div class="stop-codes"><span class="unmatched-tag">未對照代號</span></div>' +
          '</div>'
        );
      }
      const r = item.matchedRoads[0];
      let dividerHtml = '';
      if (multiArea && r.zoneName && r.zoneName !== lastAreaName) {
        lastAreaName = r.zoneName;
        dividerHtml = '<div class="stop-area-divider"><span>' + icon('pin') + ' ' + escapeHtml(r.zoneName) + '</span></div>';
      }
      const codesHtml = item.matchedRoads.map(function (mr) {
        return '<button type="button" class="code-pill code-pill-sm" data-copy-code="' + escapeHtml(mr.code) + '" title="點擊複製路段代號">' +
          codeHtml(mr.code) + '<span class="copy-icon">' + icon('copy') + '</span></button>';
      }).join('');
      return (
        dividerHtml +
        '<div class="stop ' + (isHl ? 'highlight-stop' : '') + '">' +
          '<span class="stop-no">' + n + '</span>' +
          '<div class="stop-body">' +
            '<div class="stop-name-line">' +
              '<button type="button" class="stop-name-btn" data-search-road="' + escapeHtml(r.code) + '" title="查看此路段">' + escapeHtml(item.cleanName) + '</button>' +
              noteTag +
            '</div>' +
            '<span class="stop-fee">' + stopFeeText(r, s.dayType) + '</span>' +
          '</div>' +
          '<div class="stop-codes">' + codesHtml + '</div>' +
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
        '<div class="detail-hero-top"><span class="day-badge ' + dayClass(s.dayType) + '">' + escapeHtml(s.dayType) + '</span>' +
          '<span class="detail-sub">' + items.length + ' 路段</span></div>' +
        '<h2 class="detail-title">' + escapeHtml(s.name) + '</h2>' +
        (areas.length ? '<div class="detail-facts"><span>' + icon('pin') + ' ' + escapeHtml(areas.join('、')) + '</span></div>' : '') +
      '</div>' +
      (s.note ? '<div class="detail-note">' + icon('info') + '<div>' + escapeHtml(s.note) + '</div></div>' : '') +
      '<div class="detail-section-title">路線順序</div>' +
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
      warnEl.textContent = '注意：代號「' + rawCode + '」已存在於：' + names + '，請確認是否重複建立。';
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
      warnEl.textContent = '提醒：此路段目前關聯 ' + state.editingRoadShiftCount + ' 個班別。若更改路名，儲存後請一併檢查相關班別是否需要同步修改，以免代號配對中斷。';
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

  function openRoadDrawer(road) {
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
      if (allLinked.length > 0) {
        const labels = allLinked.map(function (s) { return s.dayType + ' ' + s.name; }).join('、');
        linkedBox.innerHTML = '<strong>目前關聯班別（' + allLinked.length + ' 個）</strong>' + escapeHtml(labels);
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
    setTimeout(function () { document.getElementById(isEdit ? 'rfName' : 'rfCode').focus(); }, 60);
  }

  function flushPendingRemoteSync() {
    if (state.pendingRemoteSync && !isAnyDrawerOpen()) {
      const sum = state.pendingRemoteSummary;
      state.pendingRemoteSync = false;
      state.pendingRemoteSummary = '';
      apiFetchAll(true, { fromRemoteChange: true, summary: sum });
    }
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

    clearFormError('rfSaveError');
    const btn = document.getElementById('btnSaveRoad');
    btn.disabled = true;
    btn.textContent = '寫入試算表中...';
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
      closeRoadDrawer();
      showToast(id ? '已更新路段並寫入 Google 試算表' : '已新增路段並寫入 Google 試算表', 'success');
    } catch (err) {
      if (err.conflict) {
        showToast('此路段剛剛已被其他同事修改，已自動重新載入最新版本！', 'error');
        closeRoadDrawer();
        apiFetchAll(true);
      } else if (err.message !== 'NO_GAS_URL') {
        showFormError('rfSaveError', '沒有存進去：' + err.message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '儲存到試算表';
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
        if (st.note && st.note.trim()) out += '【' + st.note.trim() + '】';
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
    document.getElementById('sfNote').value = isEdit ? (shift.note || '') : '';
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
    renderShiftTextPreview();

    document.getElementById('routeRoadPickerInput').value = '';
    document.getElementById('routeRoadPickerDropdown').classList.add('hidden');
    document.getElementById('shiftDrawerBackdrop').classList.remove('hidden');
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
      let ok = true;
      expanded.forEach(function (en) {
        const m = matchRoadByName(en, normMap, '');
        if (m.length > 0) codes.push(m[0].code);
        else ok = false;
      });
      const stHtml = ok
        ? '<span class="stop-match-ok">✓ 代號 ' + escapeHtml(codes.join(', ')) + '</span>'
        : '<span class="stop-match-err">未配對到總表代號</span>';

      return (
        '<div class="visual-stop-row" data-stop-idx="' + idx + '">' +
          '<span class="drag-handle" title="按住拖拉調整順序">⋮⋮</span>' +
          '<div class="stop-name-wrap">' +
            '<input type="text" class="stop-name-input" data-stop-name-idx="' + idx + '" value="' + escapeHtml(st.name) + '" />' +
            stHtml +
          '</div>' +
          '<input type="text" class="stop-note-input" data-stop-note-idx="' + idx + '" value="' + escapeHtml(st.note || '') + '" placeholder="單站備註（選填）" />' +
          '<div class="stop-row-btns">' +
            '<button type="button" data-remove-stop="' + idx + '" title="移除此路段">✕</button>' +
          '</div>' +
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
        else chips.push('<span class="preview-chip err">' + escapeHtml(en) + '</span>');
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
      note: document.getElementById('sfNote').value.trim(),
      routeContent: routeContent,
      expectedSnapshot: id ? state.editingShiftSnapshot : null
    };

    clearFormError('sfSaveError');
    const btn = document.getElementById('btnSaveShift');
    btn.disabled = true;
    btn.textContent = '寫入試算表中...';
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
      showToast(id ? '已更新班別並寫入 Google 試算表' : '已新增班別並寫入 Google 試算表', 'success');
    } catch (err) {
      if (err.conflict) {
        showToast('此班別剛剛已被其他同事修改，已自動重新載入最新版本！', 'error');
        closeShiftDrawer();
        apiFetchAll(true);
      } else if (err.message !== 'NO_GAS_URL') {
        showFormError('sfSaveError', '沒有存進去：' + err.message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '儲存到試算表';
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
      showToast('這筆' + kindLabel + '剛被同事改過或已刪除，已重新載入最新資料，請確認後再刪一次。', 'error', 5600);
      apiFetchAll(true);
      return false;
    }
  }

  function openConfirm(title, msg, cb) {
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
    btn.textContent = '正在驗證連線與口令...';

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
      btn.textContent = '驗證並連線至 Google 試算表';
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
    bindFeeEvents();
    // 頂部兩分頁 & 編輯切換 & 重新同步
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.dataset.tab === 'shifts') state.focusedShiftId = null;
        switchTab(btn.dataset.tab);
      });
    });

    document.getElementById('syncPill').addEventListener('click', function () { state.syncAsked = true; apiFetchAll(false); });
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
      state.roadFee = 'all';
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
      const row = e.target.closest && e.target.closest('.row');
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
          if (s.note) lines.push('備註：' + s.note);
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
            copyShiftBtn.textContent = '複製';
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
        state.roadFee = 'all';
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
        if (r) openRoadDrawer(r);
        return;
      }

      const delRoad = e.target.closest('[data-delete-road]');
      if (delRoad) {
        const r = state.roads.find(function (x) { return x.id === delRoad.dataset.deleteRoad; });
        if (r) openConfirm('刪除路段', '確定要從 Google 試算表刪除「' + r.code + ' ' + r.name + '」嗎？', async function () {
          const ok = await deleteWithCheck('deleteRoad', r.id, roadSnapshot(r), '路段');
          if (!ok) return;
          state.roads = state.roads.filter(function (x) { return x.id !== r.id; });
          delete state.rates[r.id];
          persistCache();
          renderAll();
          showToast('已從試算表刪除該路段', 'success');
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
          showToast('已從試算表刪除該班別', 'success');
        });
        return;
      }

      if (e.target.id === 'btnQuickAddSunday' || e.target.id === 'btnQuickAddSunday2') {
        openShiftDrawer(null, '週日');
        return;
      }

      const pickRow = state.picking && e.target.closest('[data-open-road]');
      if (pickRow) {
        const id = pickRow.dataset.openRoad;
        if (state.picked.has(id)) state.picked.delete(id); else state.picked.add(id);
        renderRoads();
        const again = document.querySelector('[data-open-road="' + CSS.escape(id) + '"]');
        if (again) again.focus({ preventScroll: true });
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
    document.getElementById('btnCloseRoadDrawer').addEventListener('click', closeRoadDrawer);
    document.getElementById('btnCancelRoadDrawer').addEventListener('click', closeRoadDrawer);
    document.getElementById('roadDrawerBackdrop').addEventListener('click', function (e) { if (e.target === e.currentTarget) closeRoadDrawer(); });

    // 班別抽屜事件
    document.getElementById('shiftForm').addEventListener('submit', handleSaveShift);
    document.getElementById('btnCloseShiftDrawer').addEventListener('click', closeShiftDrawer);
    document.getElementById('btnCancelShiftDrawer').addEventListener('click', closeShiftDrawer);
    document.getElementById('shiftDrawerBackdrop').addEventListener('click', function (e) { if (e.target === e.currentTarget) closeShiftDrawer(); });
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
      btn.textContent = '刪除中...';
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
        if (state.feeForm) closeFeeForm(); else if (state.picking) setPicking(false);
        closeRoadDrawer();
        closeShiftDrawer();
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
