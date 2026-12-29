/* 示範頁專用：假資料，只在 demo.html 載入。
   不讀寫瀏覽器裡正式版的設定與登入，也不連線到任何後端。 */
(function () {
  var mem = { ts_lookup_cfg_v2: JSON.stringify({ gasWebAppUrl: 'https://demo.invalid/exec' }) };
  var P = Storage.prototype, g = P.getItem, st = P.setItem, rm = P.removeItem;
  function mine(k) { return String(k).indexOf('ts_lookup') === 0; }
  P.getItem = function (k) { return mine(k) ? (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null) : g.call(this, k); };
  P.setItem = function (k, v) { if (mine(k)) mem[k] = String(v); else st.call(this, k, v); };
  P.removeItem = function (k) { if (mine(k)) delete mem[k]; else rm.call(this, k); };

  var roads = [
    { id: 'r1', code: '4055Z00', name: '示範一街', zoneCode: '0C500', zoneName: '甲地區', note: '週六不收費' },
    { id: 'r2', code: '40250AO', name: '示範二路', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r3', code: '40250B0', name: '示範三路一段', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r4', code: '4061A00', name: '示範四街(機車)', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r5', code: '1011A00', name: '示範五街一段', zoneCode: '0A100', zoneName: '乙地區', note: '' },
    { id: 'r6', code: '1012B00', name: '示範六路(大車)', zoneCode: '0A100', zoneName: '乙地區', note: '早上 7 點前不收費' },
    { id: 'r7', code: '1015O00', name: '示範七街', zoneCode: '0A100', zoneName: '乙地區', note: '' },
    { id: 'r8', code: '2201A00', name: '示範八路二段', zoneCode: '0F200', zoneName: '丙地區', note: '' },
    { id: 'r9', code: '2203C00', name: '示範九街(機車)', zoneCode: '0F200', zoneName: '丙地區', note: '' },
    { id: 'r10', code: '2210A00', name: '示範十路', zoneCode: '0F200', zoneName: '丙地區', note: '' }
  ];
  var shifts = [
    { id: 's1', name: 'A1', dayType: '平日', routeContent: '示範一街+示範二路+示範三路一段', note: '交接時注意' },
    { id: 's2', name: 'A2', dayType: '平日', routeContent: '示範四街(機車)+示範五街一段', note: '' },
    { id: 's3', name: 'B1', dayType: '平日', routeContent: '示範六路(大車)+示範七街+示範八路二段', note: '' },
    { id: 's4', name: '週六 C1', dayType: '週六', routeContent: '示範八路二段+示範一街', note: '' },
    { id: 's5', name: '週六 C2', dayType: '週六', routeContent: '示範九街(機車)+示範十路', note: '' },
    { id: 's6', name: '週日 D1', dayType: '週日', routeContent: '示範五街一段+示範二路', note: '' }
  ];

  var rates = [
    { roadId: 'r1', price: 50, unit: '時', days: '1,2,3,4,5', start: '08:00', end: '20:00', by: '小王', at: '2026/12/28 09:12:00' },
    { roadId: 'r2', price: 40, unit: '時', days: '1,2,3,4,5,6', start: '09:00', end: '18:00', by: '小王', at: '2026/12/28 09:14:00' },
    { roadId: 'r4', price: 20, unit: '次', days: '1,2,3,4,5,6', start: '08:00', end: '20:00', by: '小美', at: '2026/12/28 10:02:00' },
    { roadId: 'r5', price: 60, unit: '時', days: '1,2,3,4,5,6,7', start: '08:00', end: '22:00', by: '小美', at: '2026/12/28 10:05:00' }
  ];
  function copy(x) { return JSON.parse(JSON.stringify(x)); }
  function now() { var t = new Date(), p = function (n) { return String(n).padStart(2, '0'); }; return t.getFullYear() + '/' + p(t.getMonth() + 1) + '/' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds()); }
  function answer(b) {
    var p = b.payload || {};
    if (b.action === 'getAll') return { ok: true, roads: copy(roads), shifts: copy(shifts) };
    if (b.action === 'getRates') return { ok: true, rates: copy(rates) };
    if (b.action === 'getLogs') return { ok: true, logsSupported: true, logs: copy(logs) };
    if (b.action === 'saveRates') {
      var out = p.items.map(function (x) { return { roadId: x.roadId, price: x.price, unit: x.unit, days: x.days, start: x.start, end: x.end, by: b.operator || '你', at: now() }; });
      out.forEach(function (x, i) {
        rates = rates.filter(function (r) { return r.roadId !== x.roadId; }).concat(x);
        logs.unshift({ op: '修改', kind: '收費', target: p.items[i].code + ' ' + p.items[i].name, operator: x.by, time: x.at, detail: x.price + ' 元／' + x.unit + '，' + x.start + '-' + x.end });
      });
      return { ok: true, rates: copy(out) };
    }
    var m = /^(add|update|delete)(Road|Shift)$/.exec(b.action || '');
    if (m) {
      var list = m[2] === 'Road' ? roads : shifts, id = b.id || p.id, rec = Object.assign({}, p, { id: id || 'n' + Date.now() });
      delete rec.expectedSnapshot;
      var at = list.findIndex(function (x) { return x.id === id; });
      if (m[1] === 'add') list.push(rec); else if (m[1] === 'update') list[at] = rec; else list.splice(at, 1);
      return { ok: true, record: copy(rec) };
    }
    return { ok: true };
  }
  var logs = [{ op: '修改', kind: '收費', target: '4055Z00 示範一街', operator: '小王', time: '2026/12/28 09:12:00', detail: '50 元／時，週一二三四五，08:00-20:00' }];
  var realFetch = window.fetch;
  window.fetch = function (u, o) {
    if (String(u && u.url || u).indexOf('https://demo.invalid/') !== 0) return realFetch.apply(window, arguments);
    var b = o && o.body ? JSON.parse(o.body) : { action: new URL(String(u)).searchParams.get('action') };
    var body = answer(b);
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); } });
  };
})();
