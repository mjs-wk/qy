/* 示範頁專用：假資料，只在 demo.html 載入。
   不讀寫瀏覽器裡正式版的設定與登入，也不連線到任何後端。 */
(function () {
  var mem = { ts_lookup_cfg_v2: JSON.stringify({ gasWebAppUrl: 'https://demo.invalid/exec' }) };
  Storage.prototype.getItem = function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; };
  Storage.prototype.setItem = function (k, v) { mem[k] = String(v); };
  Storage.prototype.removeItem = function (k) { delete mem[k]; };

  var roads = [
    { id: 'r1', code: '4055Z00', name: '示範一街', zoneCode: '0C500', zoneName: '甲地區', note: '週六不收費', range: '示範二路～示範三路', hours: '09:00–17:00', fee: '30元' },
    { id: 'r2', code: '40250AO', name: '示範二路', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r3', code: '40250B0', name: '示範三路一段', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r4', code: '4061A00', name: '示範四街(機車)', zoneCode: '0C500', zoneName: '甲地區', note: '' },
    { id: 'r5', code: '1011A00', name: '示範五街一段', zoneCode: '0A100', zoneName: '乙地區', note: '', range: '示範六路～示範七街', hours: '09:00–21:00', fee: '50元' },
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

  window.fetch = function (u, o) {
    var action = '';
    try { action = (o && o.body) ? JSON.parse(o.body).action : new URL(String(u)).searchParams.get('action'); } catch (e) { action = ''; }
    var body = action === 'getAll'
      ? { ok: true, roads: JSON.parse(JSON.stringify(roads)), shifts: JSON.parse(JSON.stringify(shifts)) }
      : { ok: true, version: 1 };
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); }, text: function () { return Promise.resolve(JSON.stringify(body)); } });
  };
  window.EventSource = function () { this.close = function () {}; };

  document.addEventListener('DOMContentLoaded', function () {
    var bar = document.createElement('div');
    bar.textContent = '示範頁：以下全是假資料，只用來看版面，不會連到試算表';
    bar.style.cssText = 'background:#fef3c7;color:#92400e;font-size:12.5px;font-weight:700;text-align:center;padding:6px 10px;';
    document.body.insertBefore(bar, document.body.firstChild);
  });
})();
