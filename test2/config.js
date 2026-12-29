/**
 * 路段與班別查詢系統 — 公開空殼組態檔
 * -------------------------------------------------------------------------
 * 基於資訊安全考量，公開網頁程式碼內「不存放」試算表 ID、GAS 網址或存取口令。
 * 公司內部電腦首次開啟網頁時，輸入一次連線網址與口令，即自動安全記憶於該瀏覽器本機。
 */
window.APP_CONFIG = {
  spreadsheetId: '',
  gasWebAppUrl: '',
  apiKey: '',
  roadsSheetName: '路段總表',
  shiftsSheetName: '班別路線',
  // 還沒有人確認過的路段，先顯示這組預設值
  testHourlyRate: 50,
  testStart: '08:00',
  testEnd: '20:00'
};
