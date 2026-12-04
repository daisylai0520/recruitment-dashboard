// 試過 /a/~/ 和 /a/gmail.com/ 兩種網址寫法，都沒有解決持續出現 404 的問題（甚至可能是這幾次改網址
// 本身造成的，因為這類 URL 改寫比較適合「瀏覽器直接開網址」，不一定適合這裡用 fetch() 背景呼叫的情境），
// 先改回最原始、最單純的網址，避免節外生枝。真正原因需要看 Apps Script 執行記錄才能確定（見對話回覆）。
var APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycby0h1OkoC_xNWeAAbuh4cBicbTl4B8g1KDtL-s2YK9f80TYjIyxQtdeu9RkWFQVtY3pnw/exec';

// Apps Script 的 /exec 網址背後其實會先轉址到一個「一次性」的 script.googleusercontent.com 網址才是真正的內容
//（Google 官方文件說明如此）。如果瀏覽器把這次轉址結果快取住、下次同樣網址直接重用快取，那個一次性網址
// 可能已經失效，就會出現 HTTP 404——但因為根本沒有真的再呼叫一次 Apps Script，所以「執行記錄」會看起來完全正常，
// 這也是為什麼查執行記錄都顯示「已完成」、卻還是常常跳出 404 的原因。
// 這裡讓每一次呼叫都帶一個不會重複的參數＋明確關閉快取，確保每次都是真正重新請求，不會誤用到過期的轉址結果。
function noCacheUrl(url) {
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + '_cb=' + Date.now() + Math.random().toString(36).slice(2);
}

// 即使已經避開了轉址快取問題，Apps Script 本身偶爾還是會因為執行逾時、同時執行數量限制等
// 暫時性狀況回應失敗，這類狀況通常「重試一次馬上就會成功」。這裡統一做「自動重試」：
// 失敗時稍等一下再試（最多重試 2 次，等待時間逐次拉長），三次都失敗才真的顯示錯誤，
// 這樣「時不時」跳出的 404／連線失敗訊息，大多能在使用者沒察覺的情況下自動恢復。
async function fetchJsonWithRetry(urlBuilder, options, retries) {
  var attempts = (retries === undefined) ? 2 : retries;
  var lastErr;
  for (var i = 0; i <= attempts; i++) {
    try {
      var res = await fetch(urlBuilder(), options);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (i < attempts) {
        await new Promise(function (r) { setTimeout(r, 500 * (i + 1)); });
      }
    }
  }
  throw lastErr;
}

var userRole = null;
var allData=[], salaryData=[], scheduleData=[], managerDirectoryData=[], managerInfoData=[], resultOptions=[], positionOptions=[], sourceOptions=[], declineReasonOptions=[];
// 「特定欄位選項」工作表的「開缺理由」「產業」欄位：分別給 Headcount 的開缺理由、Market Salary 的產業用，
// 嚴格對應這張表、不能自己新增（跟 Candidate Records 的 declineReasonOptions 做法一致）。
var hcReasonOptions=[], salaryIndustryOptions=[];
// 「分類Result」工作表：Result 欄位 + 其他任意幾欄「階段欄位」（欄名、欄數、選項文字都不寫死，
// 完全依工作表實際內容動態決定，例如目前是 電訪階段／面試階段／錄取階段／Offer結果，以後改了也不用改程式）。
// resultCategories 每筆是 {Result, stages:{欄名:值,...}}；resultStageColumns 是欄位順序（由左到右）。
var resultCategories = [];
var resultStageColumns = [];
// allDataFull：完整（未依單位過濾）的人選名單，只給「新增人選時檢查是否已有其他 HR/單位約過」這個功能用，
// 畫面上其他地方（看板、搜尋、篩選…）一律還是用有經過單位過濾的 allData，不會讓 HR 看到不屬於自己單位的完整資料。
var allDataFull = [];
var currentTab='kanban';

// ---- 身分 / 權限管理 ----
// hrDirectoryData／unitHrMappingData 一開始（角色選擇畫面）就會抓一次輕量版（只有 HR 名冊 + 單位對應表），
// 進到「權限管理」畫面時再用 getPermissionData 補齊 permUnitOptions／permHrOptions 並重新整包覆蓋。
var hrDirectoryData = [], unitHrMappingData = [], permUnitOptions = [], permHrOptions = [];
// Unit HR Mapping 工作表每個欄位實際對應到第幾欄（1-based），欄位順序完全依表頭動態決定，不寫死；
// 存檔（editCell）時要用這裡查出來的欄號，工作表以後調欄位順序也不用改前端程式
var unitHrMappingCols = {};
var currentHRName = null;   // 目前登入的 HR 姓名；管理者是 '管理者'
var currentHRUnits = null;  // 目前登入的 HR 負責哪些單位；null 代表不限制（管理者）
var isAdmin = false;

// 依現有多選欄位的儲存慣例（用「、」分隔多個值，見 MULTI_SELECT_FIELDS）拆成陣列
function splitMultiValue(s) {
  return String(s||'').split('、').map(function(v){ return v.trim(); }).filter(Boolean);
}

// 剛存檔的欄位短時間內的保護機制：每 5 分鐘會有一次背景自動同步（見底部 setInterval(fetchData,...)），
// 如果使用者剛編輯完某個欄位、儲存動作跟這次背景同步前後腳發生，抓回來的那份資料有可能是「同步當下」的舊快照
// （還沒反映剛剛的編輯），直接整批覆蓋回 allData／allDataFull 的話，畫面上剛打好的內容會像是突然消失或被還原。
// 所以剛存檔的欄位在這個保護視窗內（20 秒），重新整理資料時會用剛剛存的值蓋回去，而不是照單全收剛抓到的舊值；
// 超過保護時間就不再特別處理，讓資料照正常流程以伺服器最新版本為準（例如真的被別人改過）。
var recentFieldEdits = {};
var EDIT_PROTECTION_MS = 20000;
function rememberRecentEdit(sheet, row, field, value) {
  recentFieldEdits[sheet+'|'+row+'|'+field] = { value: value, ts: Date.now() };
}
function reapplyRecentEdits(sheet, records) {
  var now = Date.now();
  Object.keys(recentFieldEdits).forEach(function(key){
    var parts = key.split('|');
    if (parts[0] !== sheet) return;
    var entry = recentFieldEdits[key];
    if (now - entry.ts > EDIT_PROTECTION_MS) { delete recentFieldEdits[key]; return; }
    var rec = records.find(function(r){ return String(r._row) === String(parts[1]); });
    if (rec) rec[parts[2]] = entry.value;
  });
}

// Job Function 欄位可能是多選（用「、」分隔存多個值），篩選選項要把每筆資料拆開再去重，
// 不要把整串「A、B、C」當成一個選項；單選的資料 splitMultiValue 會直接回傳單一值，不受影響。
function buildMultiValueOptions(records, getValue) {
  var set = new Set();
  records.forEach(function(r){
    splitMultiValue(getValue(r)).forEach(function(v){ if (v) set.add(v); });
  });
  return [...set].sort();
}

// 「單位」篩選勾選後，「Job Function」篩選的可選項目要自動限縮成該單位實際有的職缺類型，
// 不用額外開一張工作表維護對照表——「Manager Information」工作表本來就是「單位＋Job Function＋Name」
// 一個主管一列的名冊，直接從這裡統計「某單位底下曾出現過哪些 Job Function」即可。
// selectedUnits 不限制（undefined／全選）時回傳全部曾出現過的 Job Function，不做限制。
function getJobFunctionsForUnits(selectedUnits) {
  var restrict = selectedUnits && selectedUnits.size > 0;
  var set = new Set();
  managerInfoData.forEach(function(m){
    if (restrict && !selectedUnits.has(String(m.BU || '').trim())) return;
    splitMultiValue(m.JobFunction).forEach(function(v){ if (v) set.add(v); });
  });
  return [...set].sort();
}

// 各畫面共用：算出「單位」篩選目前該用哪一份 Job Function 選項清單。
// 「單位」還沒被限縮（尚未勾選 / 全選）時，維持原本行為，選項來自目前這份資料實際出現過的 Job Function；
// 一旦使用者縮小了單位範圍，才改用 Manager Information 對照表限縮 Job Function 選項。
function jobFunctionOptionsForBuFilter(buFilterId, fallbackRecords) {
  var buState = multiFilterState[buFilterId];
  if (buState && isMultiFilterNarrowed(buFilterId)) {
    // 選項＝Manager Information 對照表登記的職務 ＋ Unit HR Mapping 登記的職務 ＋ 這些單位的人選資料裡實際出現過的職務。
    // 以前只看 Manager Information，導致人選資料裡明明有的職務（例如營管的 IS）因為對照表沒登記，篩選列就選不到。
    var sel = buState.selected;
    var set = new Set(getJobFunctionsForUnits(sel));
    unitHrMappingData.forEach(function(rec){
      if (sel.has(String(rec['單位']||'').trim())) splitMultiValue(rec['Job Function']).forEach(function(v){ if (v) set.add(v); });
    });
    (fallbackRecords || []).forEach(function(d){
      if (splitMultiValue(d['單位']).some(function(u){ return sel.has(u); })) {
        splitMultiValue(d['Job Function']).forEach(function(v){ if (v) set.add(v); });
      }
    });
    return [...set].sort();
  }
  return buildMultiValueOptions(fallbackRecords, function(d){ return d['Job Function']; });
}

// Candidate 畫面的時間篩選：使用者按過「清除」（或手動把日期都清空）之後，就不要再自動幫忙補「本週」，
// 直到他自己又設定了一個新的時間範圍為止。切換身分／重新登入時會重設。
var candMaintenanceDateCleared = false;
// 舊的單選篩選狀態變數已改用 multiFilterState（見下方通用多選篩選元件），這裡保留 activeFilter 給 Recruitment Status 用
var activeFilter=null;
var selectedCard=null;

// Stage definitions
// 2026/07 對齊「分類Result」工作表的 19 個 Result 分類（原本這裡是舊制度的階段名稱，跟現在的
// Result 選項對不起來，例如「未回覆」「確認主管邀約意願」「HR不邀約電訪」「主管不邀約面試」
// 這幾個字串現在都不存在於「分類Result」裡了，導致這幾個 Result 值的人選在看板上完全不會出現）
var PHONE_STAGES = ['排電訪','待電訪','已致電未接'];
// Overview 畫面的看板不顯示「已致電未接」這一欄；Candidate Search 保留完整電訪流程
var CANDIDATE_OVERVIEW_PHONE_STAGES = PHONE_STAGES.filter(function(stage){ return stage !== '已致電未接'; });
var INTERVIEW_STAGES = ['確認主管面試意願','排面試','待面試'];
var OFFER_STAGES = ['確認主管錄取意願','確認人選錄取意願','錄取'];
// 「其他」：待確認/暫緩，先不歸類到電訪/面試/錄取，也不算已結束，獨立一欄方便追蹤
var OTHER_STAGES = ['待確認/暫緩'];
// 「已面試，排複試」歸到結束/不推進（複試改由主管直接安排，這個階段對 HR 來說已經結束追蹤）
var COLLAPSE_STAGES = ['104已邀約未回覆','人選婉拒電訪','其他主管/近期已邀約','不建議邀約','已面試，排複試','婉拒面試','未錄取','婉拒 Offer','已關閉履歷'];
var ALL_ACTIVE_STAGES = PHONE_STAGES.concat(INTERVIEW_STAGES).concat(OFFER_STAGES);

var STAGE_COLORS = {
  '104已邀約未回覆':'#9CA3AF','排電訪':'#F59E0B','已致電未接':'#FBBF24','待電訪':'#10B981',
  '確認主管面試意願':'#60A5FA','排面試':'#3B82F6','待面試':'#8B5CF6',
  '確認主管錄取意願':'#34D399','確認人選錄取意願':'#059669','錄取':'#16A34A',
  '待確認/暫緩':'#8B5CF6','其他主管/近期已邀約':'#9CA3AF','不建議邀約':'#9CA3AF','已面試，排複試':'#6B7280',
  '人選婉拒電訪':'#EF4444','婉拒面試':'#EF4444','未錄取':'#EF4444','婉拒 Offer':'#EF4444','已關閉履歷':'#6B7280'
};

// ---- helpers ----
function parseDateTime(s) {
  if (!s) return null;
  s = String(s).trim();
  var d = new Date(s);
  if (!isNaN(d.getTime()) && d.getFullYear()>2000) return d;
  var m = s.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})\s*(上午|中午|下午)?/);
  if (m) {
    var yr=m[1]?parseInt(m[1]):new Date().getFullYear();
    var hr=m[4]==='下午'?13:m[4]==='中午'?12:m[4]==='上午'?8:0;
    return new Date(yr,parseInt(m[2])-1,parseInt(m[3]),hr,0);
  }
  return null;
}
function fmtDate(s) {
  if (!s) return '';
  var raw=String(s).trim();
  if (raw.includes('整天')) {
    var dmAD = raw.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/);
    if (dmAD) {
      var yrAD = dmAD[1] ? dmAD[1] : new Date().getFullYear();
      return yrAD+'/'+String(parseInt(dmAD[2])).padStart(2,'0')+'/'+String(parseInt(dmAD[3])).padStart(2,'0')+'整天';
    }
    return raw;
  }
  if (raw.includes('上午')||raw.includes('中午')||raw.includes('下午')) {
    var period=raw.includes('上午')?'上午':raw.includes('中午')?'中午':'下午';
    var dm=raw.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/);
    if (dm) {
      var yr=dm[1]?dm[1]:new Date().getFullYear();
      return yr+'/'+String(parseInt(dm[2])).padStart(2,'0')+'/'+String(parseInt(dm[3])).padStart(2,'0')+' '+period;
    }
    return raw;
  }
  var rangeMatch = raw.match(/(\d{1,2}):(\d{2})\s*[~\-–到至]\s*(\d{1,2}):(\d{2})/);
  if (rangeMatch) {
    var timeRangeStr = String(parseInt(rangeMatch[1])).padStart(2,'0')+':'+rangeMatch[2]+'~'+String(parseInt(rangeMatch[3])).padStart(2,'0')+':'+rangeMatch[4];
    var dmR = raw.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/);
    if (dmR) {
      var yrR = dmR[1] ? dmR[1] : new Date().getFullYear();
      return yrR+'/'+String(parseInt(dmR[2])).padStart(2,'0')+'/'+String(parseInt(dmR[3])).padStart(2,'0')+' '+timeRangeStr;
    }
    return timeRangeStr;
  }
  var d=new Date(raw);
  if (!isNaN(d.getTime())&&d.getFullYear()>2000) {
    return d.getFullYear()+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  }
  return raw;
}
function getSortTs(d) {
  var t=(d.Result==='待電訪'||d.Result==='排電訪'||d.Result==='已電訪')?(d.Interview_date||d['Phone Interview_date']||''):(d.Interview_date||'');
  if (!t) return Infinity;
  var dt=parseDateTime(t); return dt?dt.getTime():Infinity;
}
function isPast(s) {
  if (!s) return false;
  var d=parseDateTime(s); if (!d) return false;
  var y=new Date(); y.setHours(0,0,0,0); return d<y;
}
function isDonePhone(d){return isPast(d.Interview_date||d['Phone Interview_date']||'');}
function isDoneInterview(d){return isPast(d.Interview_date||'');}

// ===== 共用：日期範圍篩選元件 =====
var dateFilterState = {}; // { pageKey: {field, start, end} }

// 把使用者實際選擇的時間篩選存進 localStorage（跨瀏覽器分頁、跨天、關掉瀏覽器再打開都還在）：
// 一旦手動選過（或按過本週／本月／過去一個月），就永久沿用這個篩選，不會自己被重設回「本週」——
// 只有從來沒選過（第一次使用、或自己按過「清除」）的時候，才會套用一次性的「本週」預設值。
var DATE_FILTER_STORAGE_PREFIX = 'rc_datefilter_v1_';
// 一次性修正：Headcount 的時間篩選改成「預設不篩選、顯示全部資料」之前，舊版程式會自動把「本週」存進
// localStorage，光拿掉程式裡的預設值沒辦法覆蓋掉瀏覽器裡已經存在的這筆舊紀錄（永久記憶的邏輯本來就是
// 「只要存過就優先套用已存的」）。這裡用一個一次性旗標，每個瀏覽器只會清一次 Headcount 的舊篩選紀錄，
// 清掉之後「預設顯示全部資料」才會真的生效；之後使用者自己在 Headcount 選的範圍還是會照樣被永久記住，
// 不會被這段程式碼再清掉。
try {
  if (!localStorage.getItem('rc_hc_datefilter_reset_v1')) {
    localStorage.removeItem(DATE_FILTER_STORAGE_PREFIX + 'hc');
    localStorage.setItem('rc_hc_datefilter_reset_v1', '1');
  }
} catch (e) {}
function saveDateFilterState(pageKey) {
  try {
    var s = dateFilterState[pageKey];
    if (!s) { localStorage.removeItem(DATE_FILTER_STORAGE_PREFIX + pageKey); return; }
    localStorage.setItem(DATE_FILTER_STORAGE_PREFIX + pageKey, JSON.stringify({
      field: s.field,
      start: s.start ? s.start.toISOString() : null,
      end: s.end ? s.end.toISOString() : null,
      quickRange: s.quickRange || null
    }));
  } catch (e) {}
}
function loadDateFilterState(pageKey) {
  try {
    var raw = localStorage.getItem(DATE_FILTER_STORAGE_PREFIX + pageKey);
    if (!raw) return null;
    var o = JSON.parse(raw);
    return { field: o.field, start: o.start ? new Date(o.start) : null, end: o.end ? new Date(o.end) : null, quickRange: o.quickRange || undefined };
  } catch (e) { return null; }
}
// 把之前存起來的篩選條件原封不動套回畫面上——不管原本是快速範圍還是手動選的起訖日期，一律照存起來的日期還原，
// 不會重新計算「今天」是哪一天。這樣不管背景自動刷新幾次、隔多久沒開、中途跨了幾週，篩選範圍都不會自己跑掉，
// 永遠維持使用者自己上次選的範圍，直到自己手動改掉或按「清除」為止。
function restoreDateFilterUi(pageKey, saved) {
  var fieldEl = document.getElementById('df-field-' + pageKey);
  var startEl = document.getElementById('df-start-' + pageKey);
  var endEl = document.getElementById('df-end-' + pageKey);
  if (!fieldEl || !startEl || !endEl) return;
  if (saved.field) fieldEl.value = saved.field;
  startEl.value = saved.start ? fmtISODate(saved.start) : '';
  endEl.value = saved.end ? fmtISODate(saved.end) : '';
  applyDateFilter(pageKey);
  // 只是還原「當初點的是哪個快速按鈕」這個畫面提示用的標記，不會拿它重新計算日期
  if (saved.quickRange && dateFilterState[pageKey]) {
    dateFilterState[pageKey].quickRange = saved.quickRange;
    saveDateFilterState(pageKey);
  }
  updateDateQuickBtnActive(pageKey);
}

function buildDateFilterHtml(pageKey, fieldOptions, quickRanges) {
  var optHtml = fieldOptions.map(function(f){return '<option value="'+f.value+'">'+f.label+'</option>';}).join('');
  var quickHtml = (quickRanges||[]).map(function(q){
    return '<button type="button" class="pos-btn date-quick-btn" id="dfq-'+pageKey+'-'+q.range+'" onclick="quickDateFilter(\''+pageKey+'\',\''+q.range+'\')">'+q.label+'</button>';
  }).join('');
  return '<div class="date-filter-group">'+
    '<div class="filter-group-label">時間篩選</div>'+
    '<div class="date-filter-inputs">'+
      '<select id="df-field-'+pageKey+'" onchange="applyDateFilter(\''+pageKey+'\')">'+optHtml+'</select>'+
      '<input type="date" id="df-start-'+pageKey+'" onchange="applyDateFilter(\''+pageKey+'\')">'+
      '<span style="color:var(--text-tertiary);font-size:12px;">至</span>'+
      '<input type="date" id="df-end-'+pageKey+'" onchange="applyDateFilter(\''+pageKey+'\')">'+
      '<span class="date-filter-clear" onclick="clearDateFilter(\''+pageKey+'\')">清除</span>'+
      quickHtml+
    '</div>'+
  '</div>';
}

// yyyy-mm-dd，給 <input type="date"> 用（跟 getTodayDateStr 的 yyyy/mm/dd 格式分開，避免混用出錯）
function fmtISODate(d) {
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
// 把試算表存的日期（例如 2026/08/15）轉成 <input type="date"> 需要的 yyyy-mm-dd；解析不出來就留空白，不擋輸入
function dateOnlyToISO(raw) {
  if (!raw) return '';
  var d = parseDateTime(String(raw));
  return d ? fmtISODate(d) : '';
}

// 快速時間區間按鈕：本月／過去一個月，點擊後直接帶入起訖日期並套用篩選
function quickDateFilter(pageKey, range) {
  var fieldEl = document.getElementById('df-field-'+pageKey);
  var startEl = document.getElementById('df-start-'+pageKey);
  var endEl = document.getElementById('df-end-'+pageKey);
  if (!fieldEl || !startEl || !endEl) return;
  var today = new Date(); today.setHours(0,0,0,0);
  var start, end;
  if (range === 'thisWeek') {
    var dow = (today.getDay() + 6) % 7; // 週一為一週的第一天
    start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dow);
    end = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dow + 6);
  } else if (range === 'thisMonth') {
    start = new Date(today.getFullYear(), today.getMonth(), 1);
    end = new Date(today.getFullYear(), today.getMonth()+1, 0);
  } else if (range === 'past1m') {
    end = today;
    start = new Date(today.getFullYear(), today.getMonth()-1, today.getDate()+1);
  } else {
    return;
  }
  startEl.value = fmtISODate(start);
  endEl.value = fmtISODate(end);
  dateFilterState[pageKey] = {
    field: fieldEl.value,
    start: new Date(start.getFullYear(),start.getMonth(),start.getDate(),0,0,0),
    end: new Date(end.getFullYear(),end.getMonth(),end.getDate(),23,59,59),
    quickRange: range
  };
  if (pageKey === 'candidateMaintenance') candMaintenanceDateCleared = false;
  saveDateFilterState(pageKey);
  updateDateQuickBtnActive(pageKey);
  triggerPageRerender(pageKey);
}

// 快速按鈕的反白狀態；手動改日期或按清除時，都要讓快速按鈕跟著取消反白
function updateDateQuickBtnActive(pageKey) {
  var state = dateFilterState[pageKey];
  var activeRange = state && state.quickRange;
  ['thisWeek','thisMonth','past1m'].forEach(function(r){
    var btn = document.getElementById('dfq-'+pageKey+'-'+r);
    if (btn) btn.classList.toggle('active', activeRange === r);
  });
}

function applyDateFilter(pageKey) {
  var fieldEl = document.getElementById('df-field-'+pageKey);
  var startEl = document.getElementById('df-start-'+pageKey);
  var endEl = document.getElementById('df-end-'+pageKey);
  var start = startEl.value ? new Date(startEl.value+'T00:00:00') : null;
  var end = endEl.value ? new Date(endEl.value+'T23:59:59') : null;
  dateFilterState[pageKey] = { field: fieldEl.value, start: start, end: end };
  // 手動把起訖日期都清空也算是「使用者主動清除」，跟按「清除」連結一樣，不要再自動幫忙補本週
  if (pageKey === 'candidateMaintenance') candMaintenanceDateCleared = !start && !end;
  saveDateFilterState(pageKey);
  updateDateQuickBtnActive(pageKey);
  triggerPageRerender(pageKey);
}

function clearDateFilter(pageKey) {
  var startEl = document.getElementById('df-start-'+pageKey);
  var endEl = document.getElementById('df-end-'+pageKey);
  if (startEl) startEl.value = '';
  if (endEl) endEl.value = '';
  delete dateFilterState[pageKey];
  saveDateFilterState(pageKey);
  if (pageKey === 'candidateMaintenance') candMaintenanceDateCleared = true;
  updateDateQuickBtnActive(pageKey);
  triggerPageRerender(pageKey);
}

function dateFilterPass(pageKey, rec) {
  var state = dateFilterState[pageKey];
  if (!state || !state.field || (!state.start && !state.end)) return true;
  var raw = rec[state.field] || rec[state.field.replace('_',' ')] || '';
  var d = parseDateTime(raw);
  if (!d) return false;
  if (state.start && d < state.start) return false;
  if (state.end && d > state.end) return false;
  return true;
}

// Headcount 專用的時間篩選判斷：跟 dateFilterPass 邏輯一樣，差別是欄位選單給的是語意名稱
// （Requisition Date／Onboard date），但試算表實際欄名可能是「開缺日」，這裡用呼叫端先解析好的
// reqKeyHc／onboardKeyHc 找到真正的欄位再比對，避免欄名對不起來篩不到任何資料。
// pageKey 預設是 'hc'（Headcount 報表分頁），職缺管理（hcAdmin）也共用這個函式，帶自己的 pageKey 進來即可。
function hcDateFilterPass(rec, reqKeyHc, onboardKeyHc, pageKey) {
  var state = dateFilterState[pageKey || 'hc'];
  if (!state || !state.field || (!state.start && !state.end)) return true;
  var actualKey = state.field === 'Onboard date' ? onboardKeyHc : reqKeyHc;
  var raw = rec[actualKey] || '';
  var d = parseDateTime(raw);
  if (!d) return false;
  if (state.start && d < state.start) return false;
  if (state.end && d > state.end) return false;
  return true;
}

// 「各單位招募現況」報表同時彙總 Headcount Records（職缺）跟 Candidate Records（邀約～待報到各階段）兩種資料，
// 篩選欄位選單裡有些選項只跟其中一種資料有關（例如 invite_date 跟職缺無關、Requisition Date 跟候選人各階段無關），
// 選到跟這批資料無關的欄位時直接視為「不篩選這批」，不要誤用其他欄位頂替，避免篩出錯誤結果。
var UNITSTATUS_HC_DATE_FIELDS = ['Requisition Date', 'Onboard date'];
var UNITSTATUS_CAND_DATE_FIELDS = ['invite_date', 'Phone Interview_date', 'Interview_date', 'Offer Date', 'Onboard date'];
function unitStatusHcDatePass(rec, reqKeyUS, onboardKeyUS) {
  var state = dateFilterState.unitStatus;
  if (!state || !state.field || (!state.start && !state.end)) return true;
  if (UNITSTATUS_HC_DATE_FIELDS.indexOf(state.field) < 0) return true;
  var actualKey = state.field === 'Onboard date' ? onboardKeyUS : reqKeyUS;
  var d = parseDateTime(rec[actualKey] || '');
  if (!d) return false;
  if (state.start && d < state.start) return false;
  if (state.end && d > state.end) return false;
  return true;
}
function unitStatusCandDatePass(rec) {
  var state = dateFilterState.unitStatus;
  if (!state || !state.field || (!state.start && !state.end)) return true;
  if (UNITSTATUS_CAND_DATE_FIELDS.indexOf(state.field) < 0) return true;
  var d = parseDateTime(rec[state.field] || '');
  if (!d) return false;
  if (state.start && d < state.start) return false;
  if (state.end && d > state.end) return false;
  return true;
}

function triggerPageRerender(pageKey) {
  var renderMap = {
    kanban: renderKanban,
    overview: renderOverview,
    hc: renderHeadcount,
    unitStatus: renderUnitStatusReport,
    candidateSearch: renderCandidateSearch,
    candidateMaintenance: renderCandQuery,
    trends: renderTrends,
    'export': updateExportPreview,
    salary: renderSalaryScreen
  };
  if (renderMap[pageKey]) renderMap[pageKey]();
}

function initDateFilterSlots() {
  var candFields = [
    {value:'invite_date', label:'invite_date'},
    {value:'Phone Interview_date', label:'Phone Interview_date'},
    {value:'Interview_date', label:'Interview_date'},
    {value:'Result Update_date', label:'Result Update_date'}
  ];
  // 全站時間篩選統一比照「Candidate」畫面：欄位、快速範圍按鈕都一致；只有「從來沒選過」時才自動套用「本週」，
  // 選過一次之後會永久記住（localStorage），不會自己被重設
  var maintainQuickRanges = [{label:'本週',range:'thisWeek'},{label:'本月',range:'thisMonth'},{label:'過去一個月',range:'past1m'}];
  var slots = {
    'kbDateFilterSlot': {key:'kanban', fields:candFields, quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'},
    'ovDateFilterSlot': {key:'overview', fields:candFields, quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'},
    'csDateFilterSlot': {key:'candidateSearch', fields:candFields, quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'},
    // Candidate 畫面不自動預設時間範圍：一打開先不顯示任何人選，等使用者第一次套用篩選（含手動選時間）時，
    // renderCandQuery() 裡才會在還沒設定時間範圍的情況下自動補上「本週」
    'candDateFilterSlot': {key:'candidateMaintenance', fields:candFields, quickRanges:maintainQuickRanges},
    'trDateFilterSlot': {key:'trends', fields:candFields, quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'},
    'expDateFilterSlot': {key:'export', fields:candFields, quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'},
    // Headcount：可切換用「開缺日」或「到職日」篩選（見 hcDateFilterPass，會自動對應到試算表實際欄名）；
    // 不設 defaultQuickRange——每次進入畫面預設不篩選、直接顯示所有 Headcount 資料，
    // 跟 Candidate 畫面（candidateMaintenance）一樣，只有使用者自己選過範圍之後才會套用、並記住那次選擇。
    'hcDateFilterSlot': {key:'hc', fields:[{value:'Requisition Date',label:'Requisition Date（開缺日）'},{value:'Onboard date',label:'Onboard date（到職日）'}], quickRanges:maintainQuickRanges},
    // 職缺管理畫面不提供時間篩選
    // 各單位招募現況：同時涵蓋職缺（開缺日／到職日）跟人選各階段日期，選到跟某批資料無關的欄位時，那批資料不會被篩選（見 unitStatusHcDatePass／unitStatusCandDatePass）
    'usDateFilterSlot': {key:'unitStatus', fields:[
      {value:'Requisition Date',label:'Requisition Date（開缺日）'},
      {value:'Onboard date',label:'Onboard date（到職日）'},
      {value:'invite_date',label:'invite_date（邀約日）'},
      {value:'Phone Interview_date',label:'Phone Interview_date（電訪日）'},
      {value:'Interview_date',label:'Interview_date（面試日）'},
      {value:'Offer Date',label:'Offer Date（錄取日）'}
    ], quickRanges:maintainQuickRanges},
    // Market Salary：依「Update date」篩選（任何欄位被改動都會自動蓋上當天日期，是這張表唯一穩定維護的日期欄位）
    'saDateFilterSlot': {key:'salary', fields:[{value:'Update date',label:'Update date'}], quickRanges:maintainQuickRanges, defaultQuickRange:'thisWeek'}
  };
  Object.keys(slots).forEach(function(slotId){
    var el = document.getElementById(slotId);
    if (!el) return;
    var cfg = slots[slotId];
    if (cfg.disabled) { el.innerHTML = ''; return; } // Headcount 沒有日期欄位可篩選，跳過
    if (!dateFilterState[cfg.key]) {
      el.innerHTML = buildDateFilterHtml(cfg.key, cfg.fields, cfg.quickRanges);
      var saved = loadDateFilterState(cfg.key);
      if (saved) {
        // 之前已經篩選過（不管手動改的、還是按過快速按鈕），永久沿用這個篩選，不會又蓋回「本週」
        restoreDateFilterUi(cfg.key, saved);
      } else if (cfg.defaultQuickRange) {
        // 從來沒選過（第一次使用、或按過「清除」），才自動帶出「本週」資料；選過一次之後就會存起來，不會再自動改動
        quickDateFilter(cfg.key, cfg.defaultQuickRange);
      }
    }
  });
}

function jfClass(jf) {
  var s = String(jf||'');
  if (s.includes('Sales')) return 'jf-sales';
  if (s.includes('FAE')) return 'jf-fae';
  return '';
}

// persistent=true 時不會自動消失（用在「儲存中...」這類要一直顯示到真正完成才能換成下一則訊息的情況），
// 避免網路比較慢、或遇到需要重試的狀況時，提示訊息在動作真正完成前就先自動消失，讓人誤以為存好了或沒在動作。
function showToast(msg, persistent) {
  var t=document.getElementById('toast');
  clearTimeout(t._hideTimer);
  t.textContent=msg; t.classList.add('show');
  if (!persistent) {
    t._hideTimer = setTimeout(function(){t.classList.remove('show');},2500);
  }
}

// ---- fetch ----
// ===== 分頁式載入：每個畫面只在真正被打開時，才去抓它需要的資料 =====
var loadedResources = { core: false, headcount: false, salary: false, scheduling: false, permissions: false };

// ===== 「上次資料先顯示、背景重新整理」快取機制 =====
// 把每個資源最後一次成功抓到的原始 JSON 存進瀏覽器的 localStorage；下次開網頁／切分頁時，
// 如果本地還沒抓過這個資源但瀏覽器有存過快取，就先用快取資料把畫面畫出來（可能是幾分鐘前的舊資料），
// 同時在背景重新抓最新資料，抓完再整個畫面重畫一次——比起每次都要等 Apps Script 回應完才看得到任何東西快很多。
var CACHE_PREFIX = 'rc_cache_v1_';
function cacheSet(resource, json) {
  try { localStorage.setItem(CACHE_PREFIX+resource, JSON.stringify(json)); } catch(e) {}
}
function cacheGet(resource) {
  try {
    var raw = localStorage.getItem(CACHE_PREFIX+resource);
    return raw ? JSON.parse(raw) : null;
  } catch(e) { return null; }
}

function setSyncStatus(state, msg) {
  var dot=document.getElementById('syncDot'), txt=document.getElementById('syncText');
  if (dot) dot.className = 'sync-dot' + (state==='loading' ? ' loading' : state==='error' ? ' error' : '');
  if (txt) txt.textContent = msg;
}

function applyCoreData(json) {
  allData=(json.candidates||[]).filter(function(d){return d.Name&&d.Result;});
  // 保留一份完整（未依單位過濾）名單，只給新增人選時的重複檢查使用
  allDataFull = allData.slice();
  // 剛編輯完的欄位如果還在保護時間內，用剛存的值蓋掉這次抓回來的（可能較舊的）快照，避免看起來像是自動被存成別的值／被還原
  reapplyRecentEdits('Candidate Records', allDataFull);
  // 一般 HR 身分（非管理者）：只留下「單位」有落在自己負責範圍內的人選資料
  if (!isAdmin && currentHRUnits) {
    allData = allData.filter(function(d){
      var units = splitMultiValue(d['單位']);
      return units.some(function(u){ return currentHRUnits.indexOf(u) >= 0; });
    });
  }
  resultOptions=(json.resultOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  // 「分類Result」工作表的 Result 欄位以外的其他欄位，全部當作人選進度統計樹狀圖的階段欄位動態使用，
  // 欄名、欄數、選項文字都跟著工作表走，不寫死在程式裡
  resultCategories=(json.resultCategories||[]).filter(function(rc){return rc && rc.Result;});
  resultStageColumns=(json.resultStageColumns||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  positionOptions=(json.positionOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  // Source 選項來源同 104_Position：試算表資料驗證清單（若有設定），前端再跟實際資料合併
  sourceOptions=(json.sourceOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  // 「特定欄位選項」工作表（原「婉拒理由」工作表改名）的「婉拒理由」欄位為唯一選項來源，不能自己新增
  declineReasonOptions=(json.declineReasonOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  managerInfoData=(json.managerInfo||[]).filter(function(d){return d.Name;});
  Object.assign(maintainHeaders, json.sheetHeaders || {});
  loadedResources.core = true;
}
async function fetchCoreData() {
  var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getCoreData'); }, {cache:'no-store'});
  cacheSet('core', json);
  applyCoreData(json);
}

// ---- 身分選擇畫面：一開始就抓 HR 名冊 + 單位對應表，用來畫出「我是 XXX」的按鈕 ----
async function fetchIdentityData() {
  try {
    // 這是使用者一打開網頁最先看到的畫面，失敗的話後面什麼都做不了，所以多重試幾次、等久一點再放棄
    // （一般欄位存檔失敗最多重試 2 次，這裡重試 4 次），盡量把偶發的網路／Apps Script 暫時性問題吃掉。
    var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getIdentityData'); }, {cache:'no-store'}, 4);
    hrDirectoryData = (json.hrDirectory||[]).filter(function(d){return d['HR姓名'];});
    unitHrMappingData = (json.unitHrMapping||[]).filter(function(d){return d['單位']||d['負責HR'];});
    unitHrMappingCols = json.unitHrMappingCols || {};
    renderRoleScreenIdentities();
  } catch(e) {
    var bpEl = document.getElementById('hrIdentityButtonsBP');
    var recEl = document.getElementById('hrIdentityButtonsRecruiter');
    // 「Failed to fetch」是瀏覽器連線層級的失敗（跟網路狀況有關，不是試算表或程式本身的問題），
    // 重試幾次都失敗的話，讓使用者可以直接點按鈕再抓一次，不用整頁重新整理。
    var errHtml = '<div style="font-size:12px;color:#EF4444;">身分清單載入失敗（'+e.message+'）　'+
      '<span style="cursor:pointer;text-decoration:underline;color:var(--accent);" onclick="fetchIdentityData()">🔄 重試</span></div>';
    if (bpEl) bpEl.innerHTML = errHtml;
    if (recEl) recEl.innerHTML = '';
  }
}

function buildHRIdentityButton(name) {
  var nameSafe = String(name).replace(/'/g,"\\'");
  var nameDisp = String(name).replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return '<button onclick="selectHRIdentity(\''+nameSafe+'\')" style="width:150px;padding:16px 14px;border:1.5px solid var(--border);border-radius:12px;background:var(--surface);cursor:pointer;transition:all .15s;font-size:14px;font-weight:600;color:var(--text-primary);" onmouseover="this.style.borderColor=\'#4F46E5\';this.style.boxShadow=\'0 4px 16px rgba(79,70,229,.12)\'" onmouseout="this.style.borderColor=\'#E8EAED\';this.style.boxShadow=\'none\'">'+nameDisp+'</button>';
}

// 依角色分兩欄顯示：BP 一欄、Recruiter 一欄（角色未設定時預設歸在 Recruiter 欄）
function renderRoleScreenIdentities() {
  var bpEl = document.getElementById('hrIdentityButtonsBP');
  var recEl = document.getElementById('hrIdentityButtonsRecruiter');
  if (!bpEl || !recEl) return;
  var bpList = hrDirectoryData.filter(function(h){ return h['角色'] === 'BP'; });
  var recList = hrDirectoryData.filter(function(h){ return h['角色'] !== 'BP'; });
  bpEl.innerHTML = bpList.length ? bpList.map(function(h){ return buildHRIdentityButton(h['HR姓名']); }).join('') : '<div style="font-size:11px;color:var(--text-tertiary);">尚未設定</div>';
  recEl.innerHTML = recList.length ? recList.map(function(h){ return buildHRIdentityButton(h['HR姓名']); }).join('') : '<div style="font-size:11px;color:var(--text-tertiary);">尚未設定</div>';
}

function getUnitsForHR(name) {
  return unitHrMappingData
    .filter(function(m){ return splitMultiValue(m['負責HR']).indexOf(name) >= 0; })
    .map(function(m){ return String(m['單位']||'').trim(); })
    .filter(Boolean);
}

// Manager Information 工作表（單位／Job Function／Name／Email）依姓名比對出「單位」，
// 供資料維護畫面填寫 Inviter 時自動帶入 單位 使用
function findBUByInviterName(name) {
  var target = String(name||'').trim().toLowerCase();
  if (!target) return '';
  var match = managerInfoData.find(function(m){ return String(m.Name||'').trim().toLowerCase() === target; });
  return match ? (match.BU || '') : '';
}
// 同樣依姓名比對出「Job Function」，供填寫 Inviter 時一併自動帶入 Job Function 使用；
// Manager Information 裡這個人的 Job Function 欄位是空白的話回傳空字串，呼叫端會因此不帶入（保留原本的值）。
function findJobFunctionByInviterName(name) {
  var target = String(name||'').trim().toLowerCase();
  if (!target) return '';
  var match = managerInfoData.find(function(m){ return String(m.Name||'').trim().toLowerCase() === target; });
  return match ? (match.JobFunction || '') : '';
}

function applyHeadcountData(json) {
  hcLayout = pickHcLayout(json.hcLayout);
  headcountDropdownData = json.headcountDropdowns || {};
  hcReasonOptions = (json.hcReasonOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  rebuildHeadcountDropdowns();
  Object.assign(maintainHeaders, json.sheetHeaders || {});
  var newHcRecords = json.headcount||[];
  reapplyRecentEdits('Headcount Records', newHcRecords);
  loadHeadcountData(newHcRecords);
  loadedResources.headcount = true;
}
async function fetchHeadcountData() {
  var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getHeadcountData'); }, {cache:'no-store'});
  cacheSet('headcount', json);
  applyHeadcountData(json);
}

function applySalaryData(json) {
  salaryData=(json.salaryRecords||[]).filter(function(d){return d.Company;});
  salaryIndustryOptions = (json.salaryIndustryOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  rebuildSalaryDropdowns();
  reapplyRecentEdits('Market Salary Records', salaryData);
  Object.assign(maintainHeaders, json.sheetHeaders || {});
  loadedResources.salary = true;
}
async function fetchSalaryData() {
  var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getSalaryData'); }, {cache:'no-store'});
  cacheSet('salary', json);
  applySalaryData(json);
}

function applySchedulingData(json) {
  scheduleData=(json.scheduleRecords||[]).filter(function(d){return d.Token;});
  managerDirectoryData=(json.managerDirectory||[]).filter(function(d){return d.Name;});
  loadedResources.scheduling = true;
}
async function fetchSchedulingData() {
  var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getSchedulingData'); }, {cache:'no-store'});
  cacheSet('scheduling', json);
  applySchedulingData(json);
}

// 權限管理畫面：Candidate Records 目前實際出現過的「單位」「負責HR」選項 + 目前的對應表／HR 名冊設定
function applyPermissionData(json) {
  permUnitOptions = (json.unitOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  permHrOptions = (json.hrOptions||[]).map(function(v){return String(v).trim();}).filter(Boolean);
  unitHrMappingData = (json.unitHrMapping||[]).filter(function(d){return d['單位']||d['負責HR'];});
  unitHrMappingCols = json.unitHrMappingCols || unitHrMappingCols;
  hrDirectoryData = (json.hrDirectory||[]).filter(function(d){return d['HR姓名'];});
  loadedResources.permissions = true;
}
async function fetchPermissionData() {
  var json = await fetchJsonWithRetry(function(){ return noCacheUrl(APPS_SCRIPT_URL + '?action=getPermissionData'); }, {cache:'no-store'});
  cacheSet('permissions', json);
  applyPermissionData(json);
}

var RESOURCE_FETCHERS = { core: fetchCoreData, headcount: fetchHeadcountData, salary: fetchSalaryData, scheduling: fetchSchedulingData, permissions: fetchPermissionData };
var RESOURCE_APPLIERS = { core: applyCoreData, headcount: applyHeadcountData, salary: applySalaryData, scheduling: applySchedulingData, permissions: applyPermissionData };

// 切換到某個畫面時呼叫：如果這個畫面需要的資料還沒載入過，才去抓；已經載入過就直接用現有的，不用整份重讀。
// 如果瀏覽器有存過這個資源上次成功抓到的快取，就先用快取資料把畫面畫出來（不用等網路），
// 同時在背景重新抓最新資料，抓完再整個畫面重畫一次，讓使用者不用每次切分頁都空等。
async function ensureResourceLoaded(resource) {
  if (loadedResources[resource]) return;
  var cached = cacheGet(resource);
  if (cached) {
    RESOURCE_APPLIERS[resource](cached);
    setSyncStatus('loading', '背景更新中...');
    RESOURCE_FETCHERS[resource]().then(function(){
      var now=new Date();
      setSyncStatus('ok', '已同步 '+String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0'));
      renderAll();
    }).catch(function(e){
      setSyncStatus('error', '背景更新失敗');
    });
    return; // 不等待網路，讓呼叫端直接用快取資料繼續渲染
  }
  setSyncStatus('loading', '載入中...');
  try {
    await RESOURCE_FETCHERS[resource]();
    var now=new Date();
    setSyncStatus('ok', '已同步 '+String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0'));
  } catch(e) {
    setSyncStatus('error', '載入失敗');
    showToast('❌ 載入失敗：'+e.message);
  }
}

// 重新整理／每次寫入動作後呼叫：只重新抓「目前已經載入過」的資源，不會把還沒打開過的畫面也一起讀進來
async function fetchData() {
  setSyncStatus('loading', '資料載入中...');
  try {
    // 跟這個函式的原意一致：只重新抓「目前已經載入過」的資源。之前不管有沒有載入過 core，
    // 都一定會放進 tasks 裡，導致「快速查看」Headcount／Market Salary Records（本來就沒載入過 core）
    // 每次背景重新整理都會多抓一份根本用不到、且比較容易偶爾失敗的 Candidate Records 資料，
    // 一失敗就連累原本已經顯示正常的畫面跳出錯誤訊息。
    var tasks = [];
    if (loadedResources.core) tasks.push(fetchCoreData());
    if (loadedResources.headcount) tasks.push(fetchHeadcountData());
    if (loadedResources.salary) tasks.push(fetchSalaryData());
    if (loadedResources.scheduling) tasks.push(fetchSchedulingData());
    if (loadedResources.permissions) tasks.push(fetchPermissionData());
    await Promise.all(tasks);
    var now=new Date();
    setSyncStatus('ok', '已同步 '+String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0'));
    document.getElementById('errorBanner').style.display='none';
    // 這裡不再呼叫 initDateFilterSlots()：每個畫面的時間篩選在「選擇身分」進入畫面時就已經初始化過一次，
    // 之後不管是每 5 分鐘一次的背景自動同步、還是每次存檔後的重新整理，都不應該再去動時間篩選的狀態，
    // 直接沿用使用者目前選的範圍就好，避免不必要地重跑初始化邏輯而看起來像跳回「本週」。
    renderAll();
  } catch(e) {
    setSyncStatus('error', '同步失敗');
    var eb=document.getElementById('errorBanner');
    eb.style.display='block'; eb.textContent='無法讀取資料：'+e.message;
  }
}

var TAB_RESOURCES = {
  kanban:['core'], candidateSearch:['core'], overview:['core'], trends:['core','headcount'],
  hcAdmin:['headcount'], hc:['headcount'], unitStatus:['core','headcount'], salary:['salary'], schedule:['core','scheduling'], maintain:['core'],
  permissions:['permissions'], report:[]
};

function renderAll(){
  if (loadedResources.core) {
    renderKanban();
    renderCandidateSearch();
    renderOverview();
  }
  if (currentTab === 'maintain') {
    if (maintainSheet === 'Candidate Records') renderCandQuery();
    else if (loadedResources.headcount) renderMaintain();
  }
  if (currentTab === 'schedule' && loadedResources.scheduling) renderSchedule();
  if (currentTab === 'salary' && loadedResources.salary) renderSalaryScreen();
  if (currentTab === 'permissions' && loadedResources.permissions) renderPermissions();
  if (loadedResources.headcount) { renderHeadcount(); renderHcAdminDashboard(); }
  if (loadedResources.headcount && loadedResources.core) renderUnitStatusReport();
}

// ---- role selection ----
var ALL_VIEW_TABS = ['kanban','candidateSearch','overview','hcAdmin','hc','unitStatus','maintain','trends','schedule','salary','report','permissions'];
// 「快速查看」模式：從身分選擇畫面左側直接進入單一分頁（等同管理者權限，但畫面上只看得到這一個分頁、沒有其他分頁與分頁列）
var restrictedSingleTab = null;

// 實際進入主畫面的共用邏輯：管理者（selectRole('manager')）、一般 HR（selectHRIdentity）、快速查看（enterQuickAccess）都會走這裡。
// roleToken 決定分頁顯示（recruiter/bp/manager）；hrName 是顯示用的識別名稱；units 是這個身分能看到的「單位」清單（null=不限制）。
function enterAs(roleToken, hrName, units) {
  userRole = roleToken;
  isAdmin = (roleToken === 'manager');
  currentHRName = hrName;
  currentHRUnits = units;
  candMaintenanceDateCleared = false; // 每次切換身分都重新開始，Candidate 畫面回到「還沒篩選」的初始狀態
  // Candidate Records（core）依身分的單位範圍做篩選，強制標記成「還沒載入」，等一下才會重新套用這個新身分的單位篩選
  // （即使這份資料在瀏覽器裡已經抓過也一樣要重套一次；其餘資源不受身分影響，不用重設）
  loadedResources.core = false;

  // 切換身分時回到頁首，確保上方分頁導覽會立即出現在視窗中。
  window.scrollTo(0, 0);
  document.getElementById('roleScreen').style.display = 'none';
  document.getElementById('mainAppWrapper').style.display = '';

  var badge = document.getElementById('identityBadge');
  if (badge) {
    badge.textContent = hrName ? ('👤 ' + hrName + (isAdmin ? '' : '（' + (roleToken==='bp'?'BP':'Recruiter') + '）')) : '';
  }

  var tabBar = document.querySelector('.tab-bar');
  // 快速進入的畫面沒有分頁列，標題會貼到最上方；留一段上方空間，位置跟招募管理（有分頁列）的畫面接近
  var mainContainerEl = document.querySelector('#mainAppWrapper .container');
  if (mainContainerEl) mainContainerEl.style.paddingTop = restrictedSingleTab ? '40px' : '';

  if (restrictedSingleTab) {
    // 快速查看模式：隱藏整條分頁列，只顯示指定的那一個畫面
    if (tabBar) tabBar.style.display = 'none';
    document.querySelectorAll('.tab').forEach(function(t){t.classList.remove('active');});
    currentTab = restrictedSingleTab;
    ALL_VIEW_TABS.forEach(function(v){
      document.getElementById('view-'+v).style.display = v===currentTab ? '' : 'none';
    });
  } else {
    if (tabBar) tabBar.style.display = '';
    // 依角色顯示/隱藏 tab
    document.querySelectorAll('.tab[data-tab-role]').forEach(function(t){
      var r = t.getAttribute('data-tab-role');
      t.style.display = r.split(',').indexOf(roleToken) >= 0 ? '' : 'none';
    });

    // 每次選擇身分都重設到第一個 tab，避免殘留前一個角色的畫面狀態
    var firstTab = Array.prototype.find.call(document.querySelectorAll('.tab[data-tab-role]'), function(t){
      return t.getAttribute('data-tab-role').split(',').indexOf(roleToken) >= 0;
    });
    document.querySelectorAll('.tab').forEach(function(t){t.classList.remove('active');});
    if (firstTab) {
      firstTab.classList.add('active');
      var onclickAttr = firstTab.getAttribute('onclick');
      var match = onclickAttr.match(/switchTab\('(\w+)'/);
      if (match) {
        currentTab = match[1];
        ALL_VIEW_TABS.forEach(function(v){
          document.getElementById('view-'+v).style.display = v===currentTab ? '' : 'none';
        });
      }
    }
  }

  // 每次選擇身分都重新開始一份分頁瀏覽歷史（上一步／下一步）
  tabHistoryStack = [currentTab];
  tabHistoryIndex = 0;
  initTabHistoryNav();
  initReportPageNav();

  // 「快速查看」進去的畫面（目前只有 Headcount／Market Salary Records／Analysis）其實用不到 Candidate Records 這份
  // 核心資料，不需要的話（例如 hc／salary）就跳過，直接抓該分頁自己需要的資源，避免被不相關的資料拖累。
  // 需要 core 的話，改用 ensureResourceLoaded('core')（跟其他資源、其他分頁切換一致）而不是直接呼叫 fetchCoreData()，
  // 這樣如果瀏覽器裡已經有上次抓過的快取，會先用快取資料立刻套用這個身分的單位篩選、畫面先顯示出來，
  // 同時在背景重新抓最新資料，不用每次選身分／快速查看都整個空等網路。
  var resources = TAB_RESOURCES[currentTab] || ['core'];
  var needsCore = resources.indexOf('core') >= 0;
  var loadPromise = needsCore
    ? ensureResourceLoaded('core').then(function(){
        if (!isAdmin && currentHRUnits && !currentHRUnits.length) {
          showToast('⚠️ 你目前尚未被指派任何單位，請聯繫管理者設定權限');
        }
        return Promise.all(resources.filter(function(r){return r!=='core';}).map(ensureResourceLoaded));
      })
    : Promise.all(resources.map(ensureResourceLoaded));

  loadPromise.then(function(){
    var now=new Date();
    setSyncStatus('ok', '已同步 '+String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0'));
    initDateFilterSlots();
    renderAll();
  }).catch(function(e){
    setSyncStatus('error', '同步失敗');
    var eb=document.getElementById('errorBanner');
    eb.style.display='block'; eb.textContent='無法讀取資料：'+e.message;
  });
}

// 「我是管理者」：不限制單位，可看到全部畫面（含權限管理）
// 「我是BP」／「我是Recruiter」：不指定特定的人，不限制單位（可看到全部單位的資料），
// 但分頁跟一般 HR 一樣依角色決定（BP／Recruiter 看得到的分頁不同），方便不想（或不用）挑自己名字的人快速進入。
function selectRole(role) {
  restrictedSingleTab = null;
  var displayName = role === 'manager' ? '管理者' : role === 'bp' ? 'BP' : role === 'recruiter' ? 'Recruiter' : role;
  enterAs(role, displayName, null);
}

// 一般 HR 點選「我是 XXX」：依 HR Directory 的角色決定看得到哪些分頁，依 Unit HR Mapping 決定看得到哪些單位的資料
function selectHRIdentity(name) {
  restrictedSingleTab = null;
  var entry = hrDirectoryData.find(function(h){ return h['HR姓名'] === name; });
  var roleToken = (entry && entry['角色'] === 'BP') ? 'bp' : 'recruiter';
  var units = getUnitsForHR(name);
  enterAs(roleToken, name, units);
}

// 身分選擇畫面左側「快速查看」：不用選身分，直接進入 Headcount Overview 或 Market Salary Records，
// 權限等同管理者（不限制單位），但畫面上只顯示這一個分頁，沒有其他分頁與分頁列。
function enterQuickAccess(tab) {
  restrictedSingleTab = tab;
  enterAs('manager', '管理者', null);
}

// 職缺管理／分析／報表：首頁先選「依單位查看」或「依職務查看」，決定進去之後的篩選要顯示單位還是 Job Function
// （取代原本的「單位分類」篩選）；選好之後才真正進入目標畫面。
var reportScopeMode = null; // 'unit' | 'job' | null（null 時預設當作依單位查看）
var _pendingScopeTab = null;
// 首頁點職缺管理／分析／報表：直接進去（預設依單位查看），「依單位查看／依職務查看」改成進去後在畫面最上方切換（見 setReportScope）
function showScopePicker(tab) {
  reportScopeMode = 'unit';
  enterQuickAccess(tab);
}
var SCOPE_TOGGLE_TABS = ['hcAdmin', 'trends', 'report', 'hc', 'unitStatus'];
function updateScopeToggleBar() {
  var bar = document.getElementById('scopeToggleBar');
  if (!bar) return;
  bar.style.display = (isAdmin && SCOPE_TOGGLE_TABS.indexOf(currentTab) >= 0) ? 'flex' : 'none';
  var isJob = reportScopeMode === 'job';
  var u = document.getElementById('scopeBtnUnit'), j = document.getElementById('scopeBtnJob');
  if (u) u.classList.toggle('active', !isJob);
  if (j) j.classList.toggle('active', isJob);
}
function setReportScope(scope) {
  if (reportScopeMode === scope) return;
  reportScopeMode = scope;
  updateScopeToggleBar();
  renderAll();
  if (currentTab === 'trends') renderTrends();
}

// 首頁「招募管理」按鈕：不直接進畫面，而是在原地展開 BP／Recruiter 身分選擇區塊
function showRecruitmentRolePicker() {
  var scopePanel = document.getElementById('scopePicker');
  if (scopePanel) scopePanel.style.display = 'none';
  var panel = document.getElementById('recruitmentRolePicker');
  if (panel) panel.style.display = '';
}

function switchRole() {
  userRole = null;
  isAdmin = false;
  currentHRName = null;
  currentHRUnits = null;
  restrictedSingleTab = null;
  reportScopeMode = null;
  _pendingScopeTab = null;
  window.scrollTo(0, 0);
  document.getElementById('mainAppWrapper').style.display = 'none';
  document.getElementById('roleScreen').style.display = 'flex';
  var tabBar = document.querySelector('.tab-bar');
  if (tabBar) tabBar.style.display = '';
  var badge = document.getElementById('identityBadge');
  if (badge) badge.textContent = '';
  // 回到首頁時，「招募管理」展開的 BP／Recruiter 身分選擇區塊、「依單位/依職務查看」選擇區塊都收合回去，畫面回到最初的 5 個捷徑按鈕
  var recruitPicker = document.getElementById('recruitmentRolePicker');
  if (recruitPicker) recruitPicker.style.display = 'none';
  var scopePickerEl = document.getElementById('scopePicker');
  if (scopePickerEl) scopePickerEl.style.display = 'none';
  // 新增人選表單裡的欄位（含「負責HR」預帶值）只會蓋一次，這裡清空讓下次進畫面時用新身分的名字重新蓋一次，
  // 不然切換身分後「負責HR」還會停留在上一個身分的名字
  var newCandFieldsEl = document.getElementById('newCandFields');
  if (newCandFieldsEl) newCandFieldsEl.innerHTML = '';
  // 回到身分選擇畫面時重新抓一次 HR 名冊，避免管理者剛在權限管理新增完 HR 卻看不到新按鈕
  fetchIdentityData();
}

// ---- 分頁瀏覽歷史（上一步／下一步）----
var tabHistoryStack = [];
var tabHistoryIndex = -1;

function findTabNavEl(tab) {
  return Array.prototype.find.call(document.querySelectorAll('.tab-bar:first-of-type > .tab'), function(t){
    var oc = t.getAttribute('onclick') || '';
    return oc.indexOf("switchTab('"+tab+"'") >= 0;
  });
}

function updateTabHistoryButtons() {
  document.querySelectorAll('.tab-history-back').forEach(function(b){ b.disabled = tabHistoryIndex <= 0; });
  document.querySelectorAll('.tab-history-forward').forEach(function(b){ b.disabled = tabHistoryIndex >= tabHistoryStack.length - 1; });
}

async function goToHistoryTab() {
  var tab = tabHistoryStack[tabHistoryIndex];
  if (!tab) return;
  var el = findTabNavEl(tab);
  window._navigatingTabHistory = true;
  await switchTab(tab, el);
  window._navigatingTabHistory = false;
  updateTabHistoryButtons();
}
function goTabHistoryBack() {
  if (tabHistoryIndex <= 0) return;
  tabHistoryIndex--;
  goToHistoryTab();
}
function goTabHistoryForward() {
  if (tabHistoryIndex >= tabHistoryStack.length - 1) return;
  tabHistoryIndex++;
  goToHistoryTab();
}

// 報表底下的子畫面（目前是 Headcount、各單位招募現況，之後新增報表項目時把 tab key 加進這裡就好）：
// 這幾個畫面改用專屬的「上一頁／下一頁」，在報表的幾個子畫面之間切換，跟全站的「上一步／下一步」
// （沿著使用者實際點過的分頁瀏覽歷史走）是不同的東西，所以這幾個畫面改用下面這組專屬導覽、不再顯示上一步／下一步。
var REPORT_VIEW_IDS = ['view-report', 'view-hc', 'view-unitStatus'];
// 「上一頁／下一頁」按鈕放在右上角「已同步」左邊，行為跟瀏覽器一樣：沿著實際點過的畫面歷史（tabHistoryStack）往回／往前，
// 只在報表相關畫面顯示（按鈕的 disabled 狀態由 updateTabHistoryButtons 統一更新）。
function updateReportPageNavButtons() {
  var show = ['report', 'hc', 'unitStatus'].indexOf(currentTab) >= 0;
  var box = document.getElementById('reportPageNavTop');
  if (box) box.style.display = show ? 'flex' : 'none';
  updateScopeToggleBar();
  var menu = document.getElementById('reportMenuBar');
  if (menu) menu.style.display = show ? 'flex' : 'none';
  ['hc', 'unitStatus'].forEach(function(k){
    var b = document.getElementById('reportMenuBtn-' + k);
    if (b) b.classList.toggle('active', currentTab === k);
  });
  updateTabHistoryButtons();
}
function initReportPageNav() { updateReportPageNavButtons(); }

// 在每個畫面的大標題下方插入「上一步／下一步」導覽按鈕（只插入一次，避免重複）
function initTabHistoryNav() {
  document.querySelectorAll('[id^="view-"] .page-title').forEach(function(titleEl){
    var viewEl = titleEl.closest('[id^="view-"]');
    if (viewEl && viewEl.id === 'view-trends') return; // Recruitment Status 畫面不顯示上一步／下一步
    if (viewEl && REPORT_VIEW_IDS.indexOf(viewEl.id) >= 0) return; // 報表相關畫面改用專屬的「上一頁／下一頁」（見 initReportPageNav）
    var next = titleEl.nextElementSibling;
    if (next && next.classList && next.classList.contains('tab-history-nav')) return;
    var nav = document.createElement('div');
    nav.className = 'tab-history-nav';
    nav.style.cssText = 'display:flex;gap:8px;margin:8px 0 4px;';
    nav.innerHTML =
      '<button class="btn-cancel tab-history-back" style="padding:4px 12px;font-size:12px;" onclick="goTabHistoryBack()">← 上一步</button>'+
      '<button class="btn-cancel tab-history-forward" style="padding:4px 12px;font-size:12px;" onclick="goTabHistoryForward()">下一步 →</button>';
    titleEl.insertAdjacentElement('afterend', nav);
  });
  updateTabHistoryButtons();
}

// ---- tabs ----
async function switchTab(tab,el) {
  // 記錄瀏覽歷史；若是透過上一步／下一步觸發，就不要再往歷史紀錄裡新增，也不要砍掉「未來」的紀錄
  if (!window._navigatingTabHistory) {
    tabHistoryStack = tabHistoryStack.slice(0, tabHistoryIndex + 1);
    tabHistoryStack.push(tab);
    tabHistoryIndex = tabHistoryStack.length - 1;
    updateTabHistoryButtons();
  }

  currentTab=tab;
  updateReportPageNavButtons();
  window.scrollTo(0, 0);
  document.querySelectorAll('.tab-bar:first-of-type > .tab').forEach(function(t){t.classList.remove('active');});
  if (el) el.classList.add('active');
  ALL_VIEW_TABS.forEach(function(v){
    document.getElementById('view-'+v).style.display=v===tab?'':'none';
  });

  var resources = TAB_RESOURCES[tab] || [];
  for (var i=0;i<resources.length;i++) { await ensureResourceLoaded(resources[i]); }
  if (tab === 'maintain' && maintainSheet === 'Headcount Records') { await ensureResourceLoaded('headcount'); }

  if (tab === 'maintain') {
    if (maintainSheet === 'Candidate Records') { ensureNewCandidateFieldsRendered(); renderCandQuery(); }
    else renderMaintain();
  }
  if (tab === 'kanban') renderKanban();
  if (tab === 'candidateSearch') renderCandidateSearch();
  if (tab === 'overview') renderOverview();
  if (tab === 'hcAdmin') renderHcAdminDashboard();
  if (tab === 'hc') renderHeadcount();
  if (tab === 'unitStatus') renderUnitStatusReport();
  if (tab === 'trends') renderTrends();
  if (tab === 'schedule') renderSchedule();
  if (tab === 'salary') { ensureNewSalaryFieldsRendered(); renderSalaryScreen(); }
  if (tab === 'permissions') renderPermissions();
}

// ---- filter helpers ----
function toggleFilter(stage){activeFilter=activeFilter===stage?null:stage;renderOverview();}
function toggleCollapse(type){
  var body=document.getElementById('cb-'+type), arrow=document.getElementById('ca-'+type);
  body.classList.toggle('open'); arrow.classList.toggle('open');
}

// 依 電訪/面試/錄取 三個階段組出 Kanban 看板 HTML（Candidate Overview、Candidate Search 共用）
// readOnly=true 時卡片點開後只能查看、不能編輯（給 Candidate Search 用）
// hideOtherPhase=true 時不顯示「其他（待確認/暫緩）」這一欄（Overview 畫面用；Candidate Search 維持顯示）
function buildKanbanPhasesHtml(filtered, readOnly, hideManagerInvitationStage, hideOtherPhase) {
  var clickFn = readOnly ? 'handleCardClickReadOnly' : 'handleCardClick';
  var phases=[
    {label:'電訪階段', cls:'phase-phone', stages:hideManagerInvitationStage ? CANDIDATE_OVERVIEW_PHONE_STAGES : PHONE_STAGES},
    {label:'面試階段', cls:'phase-interview', stages:INTERVIEW_STAGES},
    {label:'錄取階段', cls:'phase-offer', stages:OFFER_STAGES}
  ];
  if (!hideOtherPhase) phases.push({label:'其他', cls:'phase-other', stages:OTHER_STAGES});

  var boardHtml='';
  phases.forEach(function(phase, pi){
    boardHtml+='<div class="kanban-phase '+phase.cls+'">';
    boardHtml+='<div style="margin-bottom:10px"><div class="kanban-phase-label">'+phase.label+'</div><div style="display:flex;gap:10px;">';
    phase.stages.forEach(function(stage){
      var cands=filtered.filter(function(d){return d.Result===stage;});
      cands.sort(function(a,b){return getSortTs(a)-getSortTs(b);});
      var cards=cands.length===0?'<div class="kanban-empty">無人選</div>':
        cands.map(function(d){
          var t=(stage==='待電訪'||stage==='排電訪')?(d.Interview_date||d['Phone Interview_date']||''):(d.Interview_date||'');
          var timeStr=fmtDate(t);
          var tagsHtml = '';
          if (kbCardDisplayFields['Job Function']) tagsHtml += '<span class="kanban-card-pos '+jfClass(d['Job Function'])+'">'+(d['Job Function']||'')+'</span>';
          if (kbCardDisplayFields['單位']) tagsHtml += '<span class="kanban-card-bu">'+(d['單位']||'')+'</span>';
          var extraLinesHtml = '';
          if (kbCardDisplayFields['Inviter'] && d.Inviter) extraLinesHtml += '<div class="kanban-card-extra">👤 '+d.Inviter+'</div>';
          if (kbCardDisplayFields['Phone Interview_date'] && d['Phone Interview_date']) extraLinesHtml += '<div class="kanban-card-extra">📞 '+fmtDate(d['Phone Interview_date'])+'</div>';
          if (kbCardDisplayFields['Interview_date'] && d.Interview_date) extraLinesHtml += '<div class="kanban-card-extra">🗓 '+fmtDate(d.Interview_date)+'</div>';
          // 用人選在試算表裡實際的列號（_row）而不是目前陣列位置（idx）來綁定卡片，
          // 陣列位置在背景重新整理資料後可能會變動（例如有人被刪除／新增，順序位移），
          // 若卡片還沒重畫就被點擊，用 idx 反查有可能對到完全不同的人選；_row 是穩定不變的識別碼，才不會點錯人。
          return '<div class="kanban-card" data-row="'+d._row+'" data-stage="'+stage+'" onclick="'+clickFn+'(this)">'
            +'<div class="kanban-card-row1">'
              +'<div class="kanban-card-name">'+d.Name+'</div>'
              +'<div class="kanban-card-right">'+tagsHtml+'</div>'
            +'</div>'
            +(timeStr?'<div class="kanban-card-time">🕐 '+timeStr+'</div>':'')
            +extraLinesHtml
            +'</div>';
        }).join('');
      boardHtml+='<div class="kanban-col">'
        +'<div class="kanban-col-hdr"><span>'+stage+'</span><span class="kanban-col-count">'+cands.length+'</span></div>'
        +'<div class="kanban-cards">'+cards+'</div>'
        +'</div>';
    });
    boardHtml+='</div></div>';
    if(pi<phases.length-1) boardHtml+='<div class="kanban-phase-divider"></div>';
  });
  return boardHtml;
}

// Candidate Overview 看板卡片「顯示資料」：可勾選要不要顯示 單位／Job Function／Inviter／Interview_date／Phone Interview_date
var KB_CARD_FIELD_OPTIONS = ['單位', 'Job Function', 'Inviter', 'Interview_date', 'Phone Interview_date'];
var kbCardDisplayFields = {'單位': true, 'Job Function': true, 'Inviter': false, 'Interview_date': false, 'Phone Interview_date': false};

function toggleKbCardField(field) {
  kbCardDisplayFields[field] = !kbCardDisplayFields[field];
  renderKbCardFieldsDropdown();
  renderKanban();
}

function renderKbCardFieldsDropdown() {
  var el = document.getElementById('kbCardFieldsSlot');
  if (!el) return;
  var isOpen = !!msDropdownOpenState['kbCardFieldsSlot'];
  var selectedCount = KB_CARD_FIELD_OPTIONS.filter(function(f){ return kbCardDisplayFields[f]; }).length;
  var summary = selectedCount + ' 項';
  var optionsHtml = KB_CARD_FIELD_OPTIONS.map(function(f){
    var checked = kbCardDisplayFields[f];
    return '<label class="ms-dropdown-option"><input type="checkbox" '+(checked?'checked':'')+' onchange="toggleKbCardField(\''+f+'\')"> '+f+'</label>';
  }).join('');
  el.className = 'ms-dropdown';
  el.innerHTML =
    '<button type="button" class="ms-dropdown-toggle" onclick="toggleMsDropdownPanel(\'kbCardFieldsSlot\')">顯示資料：'+summary+' <span class="ms-dropdown-caret">▾</span></button>'+
    '<div class="ms-dropdown-panel" id="kbCardFieldsSlot-panel" style="display:'+(isOpen?'block':'none')+';">'+
      optionsHtml+
    '</div>';
}

// ---- KANBAN ----
function renderKanban() {
  var now=new Date(); now.setHours(0,0,0,0);

  var kbBuOptions = getUnitOptions();
  renderMultiFilterBar('kbBuBar', 'kb-bu', kbBuOptions);
  var kbJobOptions = jobFunctionOptionsForBuFilter('kb-bu', allData);
  renderMultiFilterBar('kbJobBar', 'kb-job', kbJobOptions);
  renderKbCardFieldsDropdown();

  var filtered=allData.filter(function(d){
    if(!multiFilterPass('kb-bu', d['單位'])) return false;
    if(!multiFilterPassMulti('kb-job', d['Job Function'])) return false;
    if(!dateFilterPass('kanban', d)) return false;
    // 超過7天未回覆不顯示
    if(d.Result==='104已邀約未回覆') {
      var inviteDate=parseDateTime(d.invite_date||d['invite date']||'');
      if(!inviteDate) return false;
      var diff=(now-inviteDate)/(1000*60*60*24);
      if(diff>7) return false;
    }
    return true;
  });

  document.getElementById('kanbanBoard').innerHTML = buildKanbanPhasesHtml(filtered, false, true, true);
}

// ---- CANDIDATE SEARCH ----
// 搜尋 + 目前狀態篩選 + 時間篩選（僅 invite_date／Interview_date）＋ 電訪/面試/錄取階段 Kanban
function renderCandidateSearch() {
  var search=(document.getElementById('csSearch')?document.getElementById('csSearch').value:'').toLowerCase();
  var searchTerms = splitSearchTerms(search);

  renderMultiFilterDropdown('csResultBar', 'cs-result', getResultOptions(), '目前狀態');

  var filtered=allData.filter(function(d){
    if(!multiFilterPass('cs-result', d.Result)) return false;
    if(searchTerms.length){
      var resumeKey = findResumeCodeKey(d);
      if(!matchesAnySearchTerm(d.Name, searchTerms) && !matchesAnySearchTerm(d[resumeKey], searchTerms)) return false;
    }
    if(!dateFilterPass('candidateSearch', d)) return false;
    return true;
  });

  document.getElementById('csKanbanBoard').innerHTML = buildKanbanPhasesHtml(filtered, true);
}

// ---- Modal ----
// 直接用卡片上的 data-row（試算表列號，穩定不變）開啟編輯視窗，不要再透過陣列位置（data-idx）反查——
// 陣列位置在背景重新整理資料後可能會變動，用它反查有可能點到別人的資料。
function handleCardClick(el) {
  var row = parseInt(el.getAttribute('data-row'));
  if (!row) return;
  openEditCandidateModal(row);
}

// Candidate Search 專用：卡片點開後僅供查看，不能編輯
function handleCardClickReadOnly(el) {
  var row = parseInt(el.getAttribute('data-row'));
  if (!row) return;
  openViewCandidateModal(row);
}

function renderReadOnlyField(rec, field) {
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0;
  var displayVal = isDateOnlyField ? fmtDateOnly(rawVal) : isDateField ? fmtDate(rawVal) : rawVal;
  var safe = (displayVal||'—').toString().replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return '<div><div style="font-size:10px;font-weight:600;color:var(--text-tertiary);margin-bottom:4px;">'+field+'</div>'
    +'<div style="font-size:13px;padding:6px 10px;border:1.5px solid var(--border);border-radius:8px;background:var(--bg);min-height:18px;white-space:pre-wrap;word-break:break-word;">'+safe+'</div></div>';
}

function openViewCandidateModal(row) {
  var cand = allData.find(function(d){ return d._row === row; });
  if (!cand) { showToast('找不到這位人選的資料'); return; }
  // Memo Update_date 是系統自動記錄用的欄位，所有畫面都不需要顯示，這裡跟其他查詢／編輯畫面一樣濾掉。
  var candHeaders = filterCandHeadersForRole(maintainHeaders['Candidate Records'] || Object.keys(cand).filter(function(k){return k!=='_row';}))
    .filter(function(h){ return h !== 'Memo Update_date'; });
  document.getElementById('viewCandModalName').textContent = cand.Name || '人選資料';
  document.getElementById('viewCandModalFields').innerHTML = candHeaders.map(function(h){
    return renderReadOnlyField(cand, h);
  }).join('');
  document.getElementById('viewCandidateModal').style.display = 'flex';
}

function closeViewCandidateModal() {
  document.getElementById('viewCandidateModal').style.display = 'none';
}

function openModal(row, name, pos, bu, currentStage) {
  selectedCard={row:row, name:name, pos:pos, bu:bu, currentStage:currentStage};
  document.getElementById('modalName').textContent=name;
  document.getElementById('modalSub').textContent=bu+' · '+pos+' · 目前：'+currentStage;

  var phases=[
    {label:'電訪階段', stages:PHONE_STAGES},
    {label:'面試階段', stages:INTERVIEW_STAGES},
    {label:'錄取階段', stages:OFFER_STAGES},
    {label:'其他', stages:OTHER_STAGES},
    {label:'⬇️ 結束/不推進', stages:COLLAPSE_STAGES}
  ];
  // 試算表裡若有新增、但不在上面五個分類中的 Result 選項，歸到「未分類」，確保都能被選到
  var knownStages = PHONE_STAGES.concat(INTERVIEW_STAGES, OFFER_STAGES, OTHER_STAGES, COLLAPSE_STAGES);
  var otherStages = getResultOptions().filter(function(s){ return knownStages.indexOf(s) < 0; });
  if (otherStages.length) phases.push({label:'未分類', stages:otherStages});
  var html='';
  phases.forEach(function(phase){
    html+='<div class="modal-stage-group"><div class="modal-stage-group-title">'+phase.label+'</div><div class="modal-stages">';
    phase.stages.forEach(function(s){
      var color=STAGE_COLORS[s]||'#9CA3AF';
      html+='<button class="stage-btn'+(s===currentStage?' current':'')+'" onclick="changeStage(\''+s+'\')" style="'+(s===currentStage?'border-color:'+color+';background:'+color+'18;':'')+'">'
        +'<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:'+color+';margin-right:6px;vertical-align:middle"></span>'+s+'</button>';
    });
    html+='</div></div>';
  });
  document.getElementById('modalStages').innerHTML=html;
  document.getElementById('modal').style.display='flex';
}

function closeModal(){document.getElementById('modal').style.display='none';selectedCard=null;}

function openFullEditFromStageModal() {
  if (!selectedCard) return;
  var row = selectedCard.row;
  closeModal();
  openEditCandidateModal(row);
}

// 人選資料四個地方（Candidate 查詢人選、新增人選表單、Overview 人選卡片、Analysis 進度查看面板）統一套用這個欄位排版，
// 左右兩欄（欄位群組）中間用一條直線分隔：左欄是人員/職位基本資料，右欄是日期與結果資料；
// 下方再一排是 Memo（左）搭配 英文成績／是否邀約（右），最後電訪紀錄(HR)/(主管) 並排整排顯示。
// 欄位寬度依下拉選項／目前值文字長度自動抓一個看起來剛好的寬度，不用固定等寬格線。
var CAND_FIELD_LAYOUT_LEFT_ROWS = [
  ['單位', 'Job Function', 'Name', '履歷代碼', '104_Position'],
  ['Source', 'Inviter', '面試主管', '負責HR'],
  ['性別', '年齡', '最高學歷', '學校', '科系', '最近工作']
];
var CAND_FIELD_LAYOUT_RIGHT_ROWS = [
  ['invite_date', 'Phone Interview_date', 'Interview_date'],
  ['Offer Date', 'Onboard date'],
  ['Result', 'Result Update_date', '婉拒理由']
];
var CAND_FIELD_LAYOUT_BOTTOM_RIGHT_ROW = ['英文成績', '是否邀約'];
var CAND_FIELD_LAYOUT_MEMO = 'Memo';

// 把排版清單裡的欄位名稱對應到這批資料實際的欄位名稱（履歷代碼在不同工作表欄名可能有些微差異，用包含比對，
// 邏輯跟 findResumeCodeKey 一致）；沒有列在排版清單裡的欄位（例如電訪紀錄(HR)/(主管)）歸到 leftover，
// 排在最後（電訪紀錄會自動並排），避免漏掉任何欄位。
function resolveCandFieldLayout(headers) {
  var used = {};
  function matchHeader(label) {
    if (headers.indexOf(label) >= 0) return label;
    if (label === '履歷代碼') return headers.find(function(h){ return h.indexOf('履歷代碼') >= 0; }) || null;
    return null;
  }
  function mapRows(rowsSpec) {
    return rowsSpec.map(function(rowSpec){
      return rowSpec.map(matchHeader).filter(Boolean);
    }).filter(function(row){ return row.length; });
  }
  var leftRows = mapRows(CAND_FIELD_LAYOUT_LEFT_ROWS);
  var rightRows = mapRows(CAND_FIELD_LAYOUT_RIGHT_ROWS);
  var bottomRightRow = CAND_FIELD_LAYOUT_BOTTOM_RIGHT_ROW.map(matchHeader).filter(Boolean);
  var memoField = matchHeader(CAND_FIELD_LAYOUT_MEMO);

  leftRows.forEach(function(row){ row.forEach(function(h){ used[h] = true; }); });
  rightRows.forEach(function(row){ row.forEach(function(h){ used[h] = true; }); });
  bottomRightRow.forEach(function(h){ used[h] = true; });
  if (memoField) used[memoField] = true;

  var leftover = headers.filter(function(h){ return !used[h]; });
  return { leftRows: leftRows, rightRows: rightRows, bottomRightRow: bottomRightRow, memoField: memoField, leftover: leftover };
}

// 共用：把 resolveCandFieldLayout() 算出來的排版畫成左右兩欄（中間一條直線）＋下方 Memo/英文成績/是否邀約 一排＋
// 電訪紀錄(HR)/(主管) 並排整排。fieldHtmlFor(h) 畫一般欄位，pairedFieldHtmlFor(h) 專門畫並排的電訪紀錄欄位（不佔滿整排寬度）。
function buildCandLayoutHtml(layout, fieldHtmlFor, pairedFieldHtmlFor) {
  function rowHtml(row) {
    return '<div style="display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start;">'+row.map(fieldHtmlFor).join('')+'</div>';
  }
  // 左欄（人員/職位資料）欄位數比右欄多、又有固定寬的 104_Position／最近工作，需要的總寬度其實比右欄多，
  // 直線改往右移，讓左欄一整排能放得下、不會被擠到換行
  var candColGridStyle = 'display:grid;grid-template-columns:1.4fr 1fr;gap:0 28px;align-items:start;';
  var leftColHtml = '<div style="display:flex;flex-direction:column;gap:14px;">'+layout.leftRows.map(rowHtml).join('')+'</div>';
  var rightColHtml = '<div style="display:flex;flex-direction:column;gap:14px;border-left:1px solid var(--border);padding-left:28px;">'+layout.rightRows.map(rowHtml).join('')+'</div>';
  var sections = ['<div style="'+candColGridStyle+'">'+leftColHtml+rightColHtml+'</div>'];

  var hasMemo = !!layout.memoField;
  var hasBottomRight = layout.bottomRightRow.length > 0;
  if (hasMemo || hasBottomRight) {
    sections.push('<div style="border-top:1px solid var(--border);margin:2px 0;"></div>');
    var memoColHtml = '<div style="display:flex;flex-direction:column;gap:14px;">'+(hasMemo ? rowHtml([layout.memoField]) : '')+'</div>';
    var bottomRightColHtml = '<div style="display:flex;flex-direction:column;gap:14px;border-left:1px solid var(--border);padding-left:28px;">'+(hasBottomRight ? rowHtml(layout.bottomRightRow) : '')+'</div>';
    sections.push('<div style="'+candColGridStyle+'">'+memoColHtml+bottomRightColHtml+'</div>');
  }

  var isPhoneRecordHeader = function(h){ return /phone\s*interview\s*record/i.test(h); };
  var genericLeftover = layout.leftover.filter(function(h){ return !isPhoneRecordHeader(h); });
  if (genericLeftover.length) sections.push(rowHtml(genericLeftover));

  var phoneRecordFields = layout.leftover.filter(isPhoneRecordHeader).sort(function(a,b){
    return (/hr/i.test(a)?0:1) - (/hr/i.test(b)?0:1); // HR 固定在左，主管固定在右
  });
  if (phoneRecordFields.length) {
    if (phoneRecordFields.length >= 2) {
      sections.push('<div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">'+phoneRecordFields.map(pairedFieldHtmlFor).join('')+'</div>');
    } else {
      sections.push(rowHtml(phoneRecordFields));
    }
  }

  return '<div style="display:flex;flex-direction:column;gap:14px;">'+sections.join('')+'</div>';
}

// 沒有固定下拉選項的欄位，給一個常見內容長度的預設寬度（欄位名稱調整過），實際值更長時會再自動放寬
var CAND_FIELD_WIDTH_DEFAULTS = {
  '年齡': 64, '學校': 170, '科系': 150, '最近工作': 200
};
// 使用者比照示意圖直接指定的固定欄寬（px），這些欄位不再依下拉選項或內容長度自動抓寬度，
// 讓畫面排版跟示意圖的比例一致（欄位名稱以外的其餘欄位仍維持自動估算寬度）。
var CAND_FIELD_WIDTH_OVERRIDE = {
  // Job Function、Name 改為跟單位一樣寬；Inviter、面試主管 改為跟 104_Position 一樣寬
  '單位': 100, 'Job Function': 100, 'Name': 100, '104_Position': 220,
  'Source': 100, 'Inviter': 220, '面試主管': 220, '負責HR': 100,
  // invite_date、Offer Date、Onboard date 改為跟 Interview_date 一樣寬；Result 再加長 50%
  'invite_date': 145, 'Phone Interview_date': 145, 'Interview_date': 145,
  'Offer Date': 145, 'Onboard date': 145, 'Result': 150, 'Result Update_date': 145,
  '婉拒理由': 115, '英文成績': 100, '是否邀約': 100
};
// 依欄位的下拉選項文字長度（沒有下拉選項就用目前值或欄位預設寬度）粗估一個看起來剛好的欄位寬度；
// Memo 一律全寬顯示（回傳 'full'，由 renderQueryField 轉成 flex:1 1 100%）
function estimateCandFieldWidth(sheetName, field, currentVal) {
  if (field === 'Memo') return 'full';
  // 履歷代碼在不同工作表欄名可能有些微差異，用包含比對（邏輯跟 findResumeCodeKey 一致）；寬度再加長 40%（100→140）
  if (field.indexOf('履歷代碼') >= 0) return 140;
  if (CAND_FIELD_WIDTH_OVERRIDE.hasOwnProperty(field)) return CAND_FIELD_WIDTH_OVERRIDE[field];
  var MIN_W = 90, MAX_W = 260, CHAR_PX = 11, PAD = 40;
  var dropdowns = MAINTAIN_DROPDOWNS[sheetName] || {};
  var raw;
  if (dropdowns[field]) {
    var opts = [];
    try { opts = dropdowns[field]() || []; } catch(e) {}
    var maxLen = opts.reduce(function(m,o){ return Math.max(m, String(o).length); }, field.length);
    if (currentVal) maxLen = Math.max(maxLen, String(currentVal).length);
    raw = Math.round(maxLen*CHAR_PX)+PAD;
  } else {
    var base = CAND_FIELD_WIDTH_DEFAULTS[field] || Math.max(MIN_W, Math.round(field.length*CHAR_PX)+PAD);
    if (currentVal) base = Math.max(base, Math.round(String(currentVal).length*CHAR_PX)+PAD);
    raw = base;
  }
  var clamped = Math.min(MAX_W, Math.max(MIN_W, raw));
  // 剩下沒有指定固定欄寬的欄位（例如性別、年齡）：縮短一半，維持原本的比例
  var FIELD_WIDTH_MULTIPLIER = {
    '性別': 0.5,
    '年齡': 0.5
  };
  if (FIELD_WIDTH_MULTIPLIER.hasOwnProperty(field)) {
    return Math.max(50, Math.round(clamped * FIELD_WIDTH_MULTIPLIER[field]));
  }
  return clamped;
}

// 共用：把一批人選欄位依上面排版順序畫成一排一排（每排 flex 排列、欄位自動依內容寬度），
// 「查詢人選」卡片、Overview 人選編輯視窗、Analysis 進度查看面板都呼叫這個函式，確保排版一致。
function buildCandFieldsHtmlOrdered(cand, idx) {
  var candHeaders = filterCandHeadersForMaintenance(maintainHeaders['Candidate Records'] || Object.keys(cand).filter(function(k){return k!=='_row';}));
  var layout = resolveCandFieldLayout(candHeaders);

  function fieldHtmlFor(h) {
    var width = estimateCandFieldWidth('Candidate Records', h, cand[h]);
    return renderQueryField('Candidate Records', cand, h, idx, width, true);
  }
  function pairedFieldHtmlFor(h) {
    return renderQueryField('Candidate Records', cand, h, idx, null, true);
  }

  return buildCandLayoutHtml(layout, fieldHtmlFor, pairedFieldHtmlFor);
}

// 抽出成獨立函式，讓「Overview 卡片編輯 modal」跟「Analysis 樹狀圖鑽取旁邊的人選資料面板」可以共用同一套欄位排版與存檔邏輯
function buildCandidateFieldsHtml(cand) {
  var idx = allData.indexOf(cand);
  return buildCandFieldsHtmlOrdered(cand, idx);
}

function openEditCandidateModal(row) {
  var cand = allData.find(function(d){ return d._row === row; });
  if (!cand) { showToast('找不到這位人選的資料'); return; }
  document.getElementById('editCandModalName').textContent = cand.Name || '編輯人選資料';
  document.getElementById('editCandModalFields').innerHTML = buildCandidateFieldsHtml(cand);
  document.getElementById('editCandidateModal').style.display = 'flex';
  document.getElementById('editCandModalFields').querySelectorAll('textarea:not(.ta-scrollable):not(.ta-fixed)').forEach(autoGrowTextarea);
}

function closeEditCandidateModal() {
  document.getElementById('editCandidateModal').style.display = 'none';
  renderAll();
}

async function changeStage(newStage) {
  if (!selectedCard) return;
  if (newStage===selectedCard.currentStage){closeModal();return;}
  // 先儲存再關 modal，避免 selectedCard 被清空
  var card = {row:selectedCard.row, name:selectedCard.name};
  closeModal();
  showToast('更新中...', true);
  try {
    var payload = {row:card.row, result:newStage};
    console.log('Sending:', JSON.stringify(payload));
    // 帶上履歷代碼，讓後端存檔前可以核對列號有沒有因為中途有人選被刪除而跑掉（同 saveMaintainField 的保護機制）。
    var candForVerify = findMaintainRecordSafe('Candidate Records', card.row, allData.findIndex(function(x){return x._row===card.row;}));
    var verifyKey = candForVerify ? String(candForVerify[findResumeCodeKey(candForVerify)]||'').trim() : '';
    // 用 GET + URL 參數，no-cors 模式，Apps Script 用 doGet 處理寫入
    var url = APPS_SCRIPT_URL + '?action=update&row=' + encodeURIComponent(card.row) + '&result=' + encodeURIComponent(newStage) +
      (verifyKey ? ('&verifyKey=' + encodeURIComponent(verifyKey)) : '');
    var res=await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    console.log('Response status:', res.status, res.type);
    showToast('✓ 已更新：'+card.name+' → '+newStage);
    var d=allData.find(function(x){return x._row===card.row;});
    if(d) { d.Result=newStage; d['Result Update_date'] = getTodayDateStr(); }
    renderAll();
  } catch(e) {
    showToast('❌ 更新失敗：'+e.message);
  }
}

// ---- OVERVIEW ----
function renderOverview() {
  var search=(document.getElementById('ovSearch')?document.getElementById('ovSearch').value:'').toLowerCase();
  var searchTerms = splitSearchTerms(search);

  var ovBuOptions = getUnitOptions();
  renderMultiFilterBar('ovBuBar', 'ov-bu', ovBuOptions);
  var ovJobOptions = jobFunctionOptionsForBuFilter('ov-bu', allData);
  renderMultiFilterBar('ovJobBar', 'ov-job', ovJobOptions);

  var filtered=allData.filter(function(d){
    return multiFilterPass('ov-bu', d['單位']) &&
           multiFilterPassMulti('ov-job', d['Job Function']) &&
           (!searchTerms.length||matchesAnySearchTerm(d.Name, searchTerms)) &&
           dateFilterPass('overview', d);
  });
  var activeStages=['排電訪','待電訪','排面試','待面試'];
  document.getElementById('overviewSub').textContent='共 '+filtered.length+' 筆人選資料';
  var timeCls={'排電訪':'t-amber','待電訪':'t-teal','排面試':'t-blue','待面試':'t-purple'};
  var timeIcon={'排電訪':'📅','待電訪':'📞','排面試':'📅','待面試':'🗣️'};
  var timeLabel={'排電訪':'可排電訪時段','待電訪':'電訪時間','排面試':'可排面試時段','待面試':'面試時間'};

  function makeCard(d,stage,cls,icon,label){
    var rawT=(stage==='待電訪'||stage==='排電訪')?(d.Interview_date||d['Phone Interview_date']||''):(d.Interview_date||'');
    var t=fmtDate(rawT);
    var th=t?'<div class="card-time '+(cls||'t-gray')+'"><span style="font-size:13px">'+(icon||'🕐')+'</span><div><div class="card-time-label">'+(label||'時間')+'</div><div style="font-size:11px;opacity:.85;margin-top:1px">'+t+'</div></div></div>':'<div class="card-time t-gray"><span style="font-size:13px">🕐</span><div><div class="card-time-label">尚未排定時間</div></div></div>';
    return '<div class="card"><div class="card-top"><div class="card-name">'+d.Name+'</div><div class="card-bu">'+d['單位']+'</div></div><div class="card-pos">'+(d['Job Function']||'')+(d.Source?' · '+d.Source:'')+'</div>'+th+'</div>';
  }

  activeStages.forEach(function(stage){
    var cands = filtered.filter(function(d){return d.Result===stage;});
    cands.sort(function(a,b){return getSortTs(a)-getSortTs(b);});
    document.getElementById('c-'+stage).textContent = cands.length;
    var listHtml = cands.length===0 ? '<div class="empty" style="padding:8px 0;">目前無人選</div>' :
      cands.map(function(d){return makeCard(d,stage,timeCls[stage],timeIcon[stage],timeLabel[stage]);}).join('');
    document.getElementById('list-'+stage).innerHTML = listHtml;
  });

  var dp=filtered.filter(function(d){return (d.Result==='待電訪'||d.Result==='排電訪')&&isDonePhone(d);});
  dp.sort(function(a,b){return getSortTs(b)-getSortTs(a);});
  document.getElementById('cc-phone').textContent=dp.length+' 人';
  document.getElementById('cg-phone').innerHTML=dp.length===0?'<div class="empty">無資料</div>':'<div class="collapse-grid">'+dp.map(function(d){return makeCard(d,'待電訪','t-gray','📞','電訪時間');}).join('')+'</div>';
  var di=filtered.filter(function(d){return (d.Result==='待面試'||d.Result==='排面試')&&isDoneInterview(d);});
  di.sort(function(a,b){return getSortTs(b)-getSortTs(a);});
  document.getElementById('cc-interview').textContent=di.length+' 人';
  document.getElementById('cg-interview').innerHTML=di.length===0?'<div class="empty">無資料</div>':'<div class="collapse-grid">'+di.map(function(d){return makeCard(d,'待面試','t-gray','🗣️','面試時間');}).join('')+'</div>';
}

// 這些欄位原本只存在 Phone Interview 工作表、且不開放 BP 角色看到；欄位併入 Candidate Records 後，
// 任何會把 Candidate Records 欄位顯示給人選看的地方（編輯/查看 modal、新增表單等）都要套用這個過濾，維持原本的權限規則
var BP_HIDDEN_CAND_FIELDS = ['離職原因','工作/實習&過往經驗','求職狀態','現有待遇','期望待遇','其他資訊','是否邀約'];
function filterCandHeadersForRole(headers) {
  if (userRole !== 'bp') return headers;
  return headers.filter(function(h){ return BP_HIDDEN_CAND_FIELDS.indexOf(h) < 0; });
}
// 人選資料維護與查詢畫面專用：這兩個是系統自動寫入的排程紀錄欄位（填 Phone Interview_date／Interview_date 時會自動同步），
// 只是不需要在這個畫面顯示，後端 onEdit／editCell 的自動更新邏輯完全不受影響，資料還是照樣會被寫入試算表；
// Candidate Overview 的看板卡片／檢視編輯彈窗不受影響，一樣會顯示。
var MAINTAIN_QUERY_HIDDEN_FIELDS = ['Phone Interview Scheduled', 'Interview Scheduled', 'Hired date', 'Memo Update_date', '離職原因', '工作/實習&過往經驗', '求職狀態', '現有待遇', '期望待遇', '其他資訊', 'HR Comment'];
function filterCandHeadersForMaintenance(headers) {
  return filterCandHeadersForRole(headers).filter(function(h){ return MAINTAIN_QUERY_HIDDEN_FIELDS.indexOf(h) < 0; });
}

// 這些欄位原本是 Phone Interview 工作表裡內容較長的文字欄位，併入 Candidate Records 後在查詢卡裡也給較寬的顯示空間
var CAND_LONG_TEXT_FIELDS = ['工作/實習&過往經驗','求職狀態','現有待遇','期望待遇','其他資訊'];

// 可重複使用的「表格用」欄位輸入元件：下拉選單用 select，其餘用可編輯文字格，統一走 commitMaintain* 寫回試算表
// 共用元件：下拉選單 + 可手動輸入新值（用 input+datalist，而不是 select，這樣既能選也能自己打新的值）
// 點進欄位時會先清空顯示，確保瀏覽器一定顯示完整選單（否則已有值時瀏覽器常常只會比對開頭文字，選單會顯示不全）
var _dlIdCounter = 0;
function buildDropdownDatalistInput(sheetName, rec, field, col, idx, options, inputStyle) {
  var dlId = 'dl_' + (_dlIdCounter++);
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');
  var optHtml = options.map(function(o){ return '<option value="'+String(o).replace(/"/g,'&quot;')+'">'; }).join('');
  return '<input type="text" list="'+dlId+'" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" value="'+rawSafe+'" '+
    'onfocus="dlInputFocus(this)" onchange="commitMaintainInputList(this)" onblur="commitMaintainInputList(this)" style="'+inputStyle+'">'+
    '<datalist id="'+dlId+'">'+optHtml+'</datalist>';
}

// ===== 日期欄位小月曆選擇器（invite_date／Phone Interview_date／Interview_date／Result Update_date／Onboard date）=====
// 欄位本身還是一般文字輸入框（可以手動打字，例如自己補上時間），只是額外多一顆月曆圖示，
// 點下去會跳出小月曆，點選日期後直接把「YYYY/MM/DD」部分換掉（原本欄位裡日期後面的文字，例如時間，會保留），並自動存檔。
function buildDateFieldInput(sheetName, rec, field, col, idx, displayVal, rawSafe) {
  var uid = 'dtf_' + (_dlIdCounter++);
  var dispSafe = String(displayVal||'').replace(/"/g,'&quot;');
  return '<div class="date-field-wrap">'+
    '<input type="text" id="'+uid+'" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" value="'+dispSafe+'" autocomplete="off" '+
      'onfocus="enterMaintainEditTA(this)" onblur="commitMaintainCellTA(this)" '+
      'style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:8px;background:var(--surface);box-sizing:border-box;">'+
    '<button type="button" class="date-field-cal-btn" title="選擇日期" onmousedown="event.preventDefault()" onclick="openMiniDatePicker(document.getElementById(\''+uid+'\'))">📅</button>'+
  '</div>';
}

// 從日期欄位目前的值拆出「年/月/日」與後面的文字（例如時間、上午下午、整天等），
// 用來初始化小月曆要顯示哪個月份，以及選好日期後要把後面的文字接回去
function splitDateFieldValue(val) {
  var s = String(val||'').trim();
  var m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\s*(.*)$/);
  if (m) return { y: parseInt(m[1]), m: parseInt(m[2]), d: parseInt(m[3]), rest: m[4] || '' };
  return null;
}

var _minidpState = null; // {input, year, month, selectedDay, rest, needsTime, hour, minute}

// isDraft：新增人選表單用（欄位還沒存到試算表、也沒有 data-row），選完日期／時間只更新輸入框的值，
// 不會呼叫 commitMaintainCellTA 存檔，等使用者按「＋ 新增人選資料」送出時才會一起收集進去。
function openMiniDatePicker(inputEl, isDraft) {
  if (!inputEl) return;
  closeMiniDatePicker();
  var field = inputEl.getAttribute('data-field');
  var needsTime = (field === 'Phone Interview_date' || field === 'Interview_date');
  var parsed = splitDateFieldValue(inputEl.value);
  var hour = 9, minute = 0;
  if (parsed && needsTime) {
    var tm = String(parsed.rest||'').match(/(\d{1,2}):(\d{2})/);
    if (tm) { hour = parseInt(tm[1]); minute = parseInt(tm[2]); }
  }
  if (!parsed) {
    var t = new Date();
    parsed = { y: t.getFullYear(), m: t.getMonth()+1, d: t.getDate(), rest: '' };
    if (needsTime) { hour = t.getHours(); minute = Math.floor(t.getMinutes()/5)*5; }
  }
  _minidpState = { input: inputEl, year: parsed.y, month: parsed.m, selectedDay: parsed.d, rest: parsed.rest, needsTime: needsTime, hour: hour, minute: minute, isDraft: !!isDraft };

  // 外殼（上/下月按鈕、月份文字、星期標題列、日期格子容器、時間選單容器、底部按鈕）只在這裡建立一次；
  // 之後切換月份／選日期／改時間都只改裡面的內容（textContent／innerHTML 局部更新），
  // 「‹」「›」這些按鈕本身絕對不會被整個換掉、跟頁面斷開，才不會被「點在面板外」的判斷誤判掉。
  var weekLabels = ['日','一','二','三','四','五','六'];
  var pop = document.createElement('div');
  pop.id = 'minidpPopup';
  pop.className = 'minidp-popup';
  pop.innerHTML = '<div class="minidp-header">'+
      '<button type="button" onmousedown="event.preventDefault()" onclick="changeMiniDatePickerMonth(-1)">‹</button>'+
      '<span id="minidpMonthLabel"></span>'+
      '<button type="button" onmousedown="event.preventDefault()" onclick="changeMiniDatePickerMonth(1)">›</button>'+
    '</div>'+
    '<div class="minidp-weekdays">'+weekLabels.map(function(w){return '<span>'+w+'</span>';}).join('')+'</div>'+
    '<div class="minidp-days" id="minidpDaysGrid"></div>'+
    '<div id="minidpTimeSlot"></div>'+
    '<div class="minidp-footer">'+
      '<button type="button" onmousedown="event.preventDefault()" onclick="selectMiniDatePickerToday()">今天</button>'+
      '<button type="button" onmousedown="event.preventDefault()" onclick="clearMiniDatePickerDate()">清除日期</button>'+
    '</div>';
  document.body.appendChild(pop);
  renderMiniDatePickerBody();
  var rect = inputEl.getBoundingClientRect();
  pop.style.top = (window.scrollY + rect.bottom + 4) + 'px';
  pop.style.left = (window.scrollX + rect.left) + 'px';
  setTimeout(function(){ document.addEventListener('click', minidpOutsideClickHandler); }, 0);
}

function minidpOutsideClickHandler(e) {
  var pop = document.getElementById('minidpPopup');
  if (!pop) return;
  // 用 composedPath()（事件「原始」傳遞路徑）判斷，而不是直接用 e.target／pop.contains()：
  // 選日期／改時間時，日期格子跟時間選單那幾塊內容會重繪，剛剛點的元素可能因此跟頁面斷開，
  // 這時如果用「即時查詢父層」的方式判斷會誤判成「點在面板外」，導致面板被提早關掉。
  var path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  if (_minidpState && path.indexOf(_minidpState.input) >= 0) return;
  if (path.indexOf(pop) >= 0) return;
  closeMiniDatePicker(true); // 點旁邊空白處才視為「選完了」，這時候才真正存檔
}

function closeMiniDatePicker(shouldSave) {
  // Phone Interview_date／Interview_date 需要日期＋時間都選完才算完整，中途（例如剛選完日期、還沒選時間）
  // 存檔的話會存到不完整的值；改成只有真的要關閉面板（點旁邊空白處）時才把目前選到的日期＋時間存檔。
  if (shouldSave && _minidpState && _minidpState.needsTime && !_minidpState.isDraft) {
    commitMaintainCellTA(_minidpState.input);
  }
  var pop = document.getElementById('minidpPopup');
  if (pop) pop.remove();
  document.removeEventListener('click', minidpOutsideClickHandler);
  _minidpState = null;
}

function changeMiniDatePickerMonth(delta) {
  if (!_minidpState) return;
  var m = _minidpState.month + delta, y = _minidpState.year;
  if (m < 1) { m = 12; y--; } else if (m > 12) { m = 1; y++; }
  _minidpState.month = m; _minidpState.year = y;
  renderMiniDatePickerBody();
}

function renderMiniDatePickerBody() {
  var pop = document.getElementById('minidpPopup');
  if (!pop || !_minidpState) return;
  var y = _minidpState.year, m = _minidpState.month;
  var startWeekday = new Date(y, m-1, 1).getDay();
  var daysInMonth = new Date(y, m, 0).getDate();
  var today = new Date(); today.setHours(0,0,0,0);

  var monthLabel = document.getElementById('minidpMonthLabel');
  if (monthLabel) monthLabel.textContent = y+' 年 '+m+' 月';

  var daysHtml = '';
  for (var i=0;i<startWeekday;i++) daysHtml += '<span></span>';
  for (var d=1; d<=daysInMonth; d++) {
    var isToday = (y===today.getFullYear() && m===today.getMonth()+1 && d===today.getDate());
    var isSelected = (_minidpState.selectedDay===d);
    daysHtml += '<button type="button" class="minidp-day'+(isToday?' is-today':'')+(isSelected?' is-selected':'')+'" '+
      'onmousedown="event.preventDefault()" onclick="selectMiniDatePickerDate('+y+','+m+','+d+')">'+d+'</button>';
  }
  var daysGrid = document.getElementById('minidpDaysGrid');
  if (daysGrid) daysGrid.innerHTML = daysHtml;

  var timeSlot = document.getElementById('minidpTimeSlot');
  if (timeSlot) {
    if (_minidpState.needsTime) {
      var hourOpts = '';
      for (var h=0; h<24; h++) hourOpts += '<option value="'+h+'"'+(h===_minidpState.hour?' selected':'')+'>'+String(h).padStart(2,'0')+'</option>';
      var minuteOpts = '';
      for (var mi=0; mi<60; mi+=5) minuteOpts += '<option value="'+mi+'"'+(mi===_minidpState.minute?' selected':'')+'>'+String(mi).padStart(2,'0')+'</option>';
      timeSlot.innerHTML = '<div class="minidp-time-row">'+
        '<span class="minidp-time-label">時間</span>'+
        '<select id="minidpHour" onchange="updateMiniDatePickerTime()">'+hourOpts+'</select>'+
        '<span>:</span>'+
        '<select id="minidpMinute" onchange="updateMiniDatePickerTime()">'+minuteOpts+'</select>'+
      '</div>';
    } else {
      timeSlot.innerHTML = '';
    }
  }
}

// 組合目前選到的年/月/日（＋時間欄位的話再加上時:分）寫回輸入框；
// shouldSave 為 true 才會真的存檔——Phone Interview_date／Interview_date 要日期＋時間都選完，
// 點旁邊空白處關閉面板時才存檔，避免只選了日期、還沒選時間就先存到不完整的值。
function applyMiniDatePickerValue(shouldSave) {
  if (!_minidpState) return;
  var input = _minidpState.input;
  var dateStr = _minidpState.year+'/'+String(_minidpState.month).padStart(2,'0')+'/'+String(_minidpState.selectedDay).padStart(2,'0');
  var valueStr = _minidpState.needsTime
    ? dateStr+' '+String(_minidpState.hour).padStart(2,'0')+':'+String(_minidpState.minute).padStart(2,'0')
    : (_minidpState.rest ? dateStr+' '+_minidpState.rest : dateStr);
  input.value = valueStr;
  if (shouldSave && !_minidpState.isDraft) commitMaintainCellTA(input);
}

function selectMiniDatePickerDate(y, m, d) {
  if (!_minidpState) return;
  _minidpState.year = y; _minidpState.month = m; _minidpState.selectedDay = d;
  if (_minidpState.needsTime) {
    // Phone Interview_date／Interview_date：先只更新面板顯示，日期＋時間都選完、點旁邊空白處時才存檔
    applyMiniDatePickerValue(false);
    renderMiniDatePickerBody();
  } else {
    applyMiniDatePickerValue(true);
    closeMiniDatePicker();
  }
}

// Phone Interview_date／Interview_date 專用：調整時間下拉選單後先更新面板顯示，面板保持開啟，
// 等使用者點旁邊空白處關閉面板時（見 minidpOutsideClickHandler／closeMiniDatePicker）才真正存檔
function updateMiniDatePickerTime() {
  if (!_minidpState) return;
  var hEl = document.getElementById('minidpHour');
  var mEl = document.getElementById('minidpMinute');
  if (hEl) _minidpState.hour = parseInt(hEl.value);
  if (mEl) _minidpState.minute = parseInt(mEl.value);
  applyMiniDatePickerValue(false);
}

function selectMiniDatePickerToday() {
  var t = new Date();
  selectMiniDatePickerDate(t.getFullYear(), t.getMonth()+1, t.getDate());
}

function clearMiniDatePickerDate() {
  if (!_minidpState) return;
  var input = _minidpState.input;
  var isDraft = _minidpState.isDraft;
  input.value = '';
  closeMiniDatePicker(false);
  if (!isDraft) commitMaintainCellTA(input);
}

// 嚴格下拉選單欄位（Candidate Records）：只能從清單中選擇，不提供手動輸入
var STRICT_SELECT_FIELDS = ['Result', '最高學歷', '婉拒理由', '是否邀約'];

// 共用元件：嚴格下拉選單（<select>），用於已存檔的人選資料卡片，選擇後直接寫回試算表
function buildDropdownSelectInput(sheetName, rec, field, col, idx, options, inputStyle) {
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');
  var opts = options.slice();
  if (rawVal && opts.indexOf(rawVal) < 0) opts.unshift(rawVal);
  var optHtml = '<option value=""'+(rawVal?'':' selected')+'></option>' + opts.map(function(o){
    var sel = (String(o) === String(rawVal)) ? ' selected' : '';
    return '<option value="'+String(o).replace(/"/g,'&quot;')+'"'+sel+'>'+String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</option>';
  }).join('');
  var selectHtml = '<select data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
    'onchange="commitMaintainSelect(this)" style="'+inputStyle+'">'+optHtml+'</select>';
  if (!rawVal) return selectHtml;
  return '<div class="select-clear-wrap">'+selectHtml+
    '<button type="button" class="select-clear-btn" title="清除" onclick="clearDropdownSelectValue(this)">✕</button>'+
  '</div>';
}

function clearDropdownSelectValue(btn) {
  var sel = btn.previousElementSibling;
  if (!sel || sel.tagName !== 'SELECT') return;
  sel.value = '';
  commitMaintainSelect(sel);
}

// 畫面上用「新增其他選項」新增一位不在名單裡的 Inviter 或 面試主管 時，同步把這個人加進 Manager Information 工作表，
// 這樣其他單位／其他 HR 身分之後打開畫面，都看得到這個新名字，不會只存在剛剛那筆人選自己的資料裡。
// 本地也馬上補進 managerInfoData，不用等下次重新整理資料才看得到（跟其它「先更新本地、背景寫回試算表」的做法一致）。
function syncNewInviterToManagerInfo(name, bu) {
  if (!name) return;
  var already = managerInfoData.some(function(m){ return String(m.Name||'').trim() === name && String(m.BU||'').trim() === (bu||''); });
  if (!already) managerInfoData.push({ BU: bu||'', JobFunction: '', Name: name, Email: '' });
  var url = APPS_SCRIPT_URL + '?action=addManagerInfoName&name=' + encodeURIComponent(name) + (bu ? ('&bu=' + encodeURIComponent(bu)) : '');
  fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'}).catch(function(){});
}

// 這些欄位改成勾選式多選（同一格用「、」分隔存回試算表）：
// Inviter／面試主管 可能不只一位；單位、Job Function、104_Position、負責HR 則是希望用勾選取代手動打字，減少輸入不一致。
// 清單來源見 MAINTAIN_DROPDOWNS；勾選清單以外的值（例如舊資料、或用「新增」手動加入的新選項）也能維持顯示與勾選。
var MULTI_SELECT_FIELDS = ['Inviter', '面試主管', '單位', 'Job Function', '104_Position', '負責HR', 'Source'];
// Headcount Records 裡改用「打勾＋可新增選項」下拉選單樣式的欄位（跟上面 Candidate Records 的 MULTI_SELECT_FIELDS 共用同一套元件）
// 開缺理由改成嚴格單選（見 STRICT_SELECT_FIELDS_BY_SHEET），不再放在這裡（不能自己新增選項）
var HC_CHECKBOX_DROPDOWN_FIELDS = ['Location', 'Job Function'];
// 嚴格單選欄位（比照 Candidate Records 的 STRICT_SELECT_FIELDS）：選項固定來自「特定欄位選項」工作表，
// 用普通 <select> 呈現、不能自己新增選項，也不能像 datalist 一樣手動打字帶入清單外的值。
var STRICT_SELECT_FIELDS_BY_SHEET = {
  'Headcount Records': ['開缺理由'],
  'Market Salary Records': ['產業']
};
// 勾選（checkbox）欄位：目前只有 Headcount Records 的「急缺」是布林值（是／否），用打勾呈現。
var CHECKBOX_FIELDS_BY_SHEET = {
  'Headcount Records': ['急缺']
};
// 判斷各種可能存在試算表裡代表「已勾選」的值（Google Sheet 原生核取方塊存的是布林 true/false，
// 但也兼容舊資料可能填的文字，例如「是」「V」「1」），統一在這裡判斷，避免各處各自寫一套規則。
function isCheckboxTruthy(v) {
  var s = String(v==null?'':v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === '是' || s === 'v' || s === 'yes';
}
function buildInviterMultiSelectInput(sheetName, rec, field, col, idx, options, inputStyle) {
  var uid = 'invms_' + (_dlIdCounter++);
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');
  var selected = String(rawVal||'').split('、').map(function(s){return s.trim();}).filter(Boolean);
  var opts = options.slice();
  selected.forEach(function(s){ if (opts.indexOf(s) < 0) opts.push(s); }); // 舊資料裡有、但目前不在清單中的名字，也要能顯示、能維持勾選
  var summary = selected.length ? selected.join('、') : '未選擇';
  var optionsHtml = opts.map(function(o){
    var checked = selected.indexOf(o) >= 0;
    var oSafe = String(o).replace(/"/g,'&quot;');
    var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
    return '<label class="ms-dropdown-option"><input type="checkbox" '+(checked?'checked':'')+' data-val="'+oSafe+'" onchange="toggleInviterMsOption(\''+uid+'\',this)"> '+oDisp+'</label>';
  }).join('');
  return '<div class="ms-dropdown" id="'+uid+'" style="width:100%;">'+
    '<button type="button" class="ms-dropdown-toggle" style="width:100%;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-sizing:border-box;" onclick="toggleMsDropdownPanel(\''+uid+'\')">'+
      '<span class="invms-summary">'+summary.replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</span> <span class="ms-dropdown-caret">▾</span></button>'+
    '<div class="ms-dropdown-panel" id="'+uid+'-panel" style="display:none;">'+
      optionsHtml+
      '<div class="invms-add-row">'+
        '<input type="text" id="'+uid+'-newname" placeholder="新增其他選項..." onkeydown="if(event.key===\'Enter\'){event.preventDefault();addInviterMsName(\''+uid+'\')}">'+
        '<button type="button" onclick="addInviterMsName(\''+uid+'\')">新增</button>'+
      '</div>'+
      '<div class="invms-clear-row"><span class="date-filter-clear" onclick="clearInviterMsSelection(\''+uid+'\')">清除已勾選</span></div>'+
    '</div>'+
    '<input type="hidden" class="invms-value" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" value="'+rawSafe+'">'+
  '</div>';
}

function clearInviterMsSelection(uid) {
  var container = document.getElementById(uid);
  if (!container) return;
  container.querySelectorAll('input[type=checkbox]').forEach(function(cb){ cb.checked = false; });
  var hidden = container.querySelector('.invms-value');
  hidden.value = '';
  var summaryEl = container.querySelector('.invms-summary');
  if (summaryEl) summaryEl.textContent = '未選擇';
  commitMaintainInputList(hidden);
}

function toggleInviterMsOption(uid, checkboxEl) {
  var container = document.getElementById(uid);
  var hidden = container.querySelector('.invms-value');
  var current = hidden.value.split('、').map(function(s){return s.trim();}).filter(Boolean);
  var val = checkboxEl.getAttribute('data-val');
  var i = current.indexOf(val);
  if (checkboxEl.checked) { if (i < 0) current.push(val); } else if (i >= 0) { current.splice(i,1); }
  var newVal = current.join('、');
  hidden.value = newVal;
  container.querySelector('.invms-summary').textContent = newVal || '未選擇';
  commitMaintainInputList(hidden);
}

function addInviterMsName(uid) {
  var container = document.getElementById(uid);
  var input = document.getElementById(uid+'-newname');
  var name = input.value.trim();
  if (!name) return;
  var hidden = container.querySelector('.invms-value');
  var current = hidden.value.split('、').map(function(s){return s.trim();}).filter(Boolean);
  if (current.indexOf(name) < 0) current.push(name);
  var newVal = current.join('、');
  hidden.value = newVal;
  input.value = '';
  container.querySelector('.invms-summary').textContent = newVal || '未選擇';
  var panel = document.getElementById(uid+'-panel');
  var label = document.createElement('label');
  label.className = 'ms-dropdown-option';
  var nameSafe = name.replace(/"/g,'&quot;');
  var nameDisp = name.replace(/</g,'&lt;').replace(/>/g,'&gt;');
  label.innerHTML = '<input type="checkbox" checked data-val="'+nameSafe+'" onchange="toggleInviterMsOption(\''+uid+'\',this)"> '+nameDisp;
  panel.insertBefore(label, panel.querySelector('.invms-add-row'));
  commitMaintainInputList(hidden);
  // 新增的是 Inviter 或 面試主管 欄位的新名字時，同步加進 Manager Information 工作表（依這筆人選目前的單位）
  var syncField = hidden.getAttribute('data-field');
  if (syncField === 'Inviter' || syncField === '面試主管') {
    var rec = allDataFull.find(function(d){ return String(d._row) === String(hidden.getAttribute('data-row')); });
    var units = rec ? splitMultiValue(rec['單位']) : [];
    if (units.length) units.forEach(function(u){ syncNewInviterToManagerInfo(name, u); });
    else syncNewInviterToManagerInfo(name, '');
  }
}

// 點進下拉輸入框時，先把目前的值存起來、清空欄位，讓瀏覽器顯示完整選單；如果最後沒有選新的，onblur 會還原
function dlInputFocus(el) {
  el.dataset.beforeFocus = el.value;
  el.value = '';
}

function dlInputRestoreIfEmpty(el) {
  if (!el.value.trim() && el.dataset.beforeFocus) {
    el.value = el.dataset.beforeFocus;
  }
}

async function commitMaintainInputList(el) {
  dlInputRestoreIfEmpty(el);
  var newVal = el.value.trim();
  var original = el.getAttribute('data-raw') || '';
  var field0 = el.getAttribute('data-field');
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field0) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field0) >= 0;
  if (newVal && (isDateField || isDateOnlyField)) newVal = normalizeDateForSave(field0, newVal);

  if (newVal === original) { el.value = newVal; return; }

  var sheet = el.getAttribute('data-sheet');
  var row = el.getAttribute('data-row');
  var col = el.getAttribute('data-col');
  var field = el.getAttribute('data-field');
  var idx = parseInt(el.getAttribute('data-idx'));

  var ok = await saveMaintainField(sheet, row, col, field, idx, newVal);
  if (ok) {
    el.setAttribute('data-raw', newVal.replace(/"/g,'&quot;'));
    el.value = newVal;
    // Inviter 更新後，依 Manager Information 自動同步 單位 欄位（僅 Candidate Records）
    if (sheet === 'Candidate Records' && field === 'Inviter') {
      await autoSyncBUFromInviter(newVal, row);
    }
  }
}

// 通用：把新值套用到欄位對應的輸入元件上的「畫面顯示」，同時支援一般 input/textarea/select，
// 以及勾選式多選下拉元件（單位／Job Function／104_Position／負責HR／Inviter／面試主管 現在都改成多選勾選）。
// 多選欄位被自動同步時視為整組換成這一個值（不與原本已勾選的項目合併），跟原本自動帶入單一值的行為一致。
function applyFieldDisplayValue(el, newVal) {
  if (!el) return;
  // 判斷這個欄位是不是勾選式多選元件：不管是查詢卡（class="invms-value"）還是新增人選表單
  // （class="new-cand-input"），特徵都是「隱藏的 input，包在 .ms-dropdown 容器裡」
  var msContainer = (el.tagName === 'INPUT' && el.type === 'hidden' && el.closest) ? el.closest('.ms-dropdown') : null;
  el.value = newVal;
  if (msContainer) {
    var selected = String(newVal||'').split('、').map(function(s){return s.trim();}).filter(Boolean);
    msContainer.querySelectorAll('.ms-dropdown-option input[type="checkbox"]').forEach(function(cb){
      cb.checked = selected.indexOf(cb.getAttribute('data-val')) >= 0;
    });
    var summaryEl = msContainer.querySelector('.invms-summary');
    if (summaryEl) summaryEl.textContent = selected.length ? selected.join('、') : '未選擇';
  }
}

// 依 Inviter 姓名查出對應單位／Job Function，若跟目前欄位值不同就一併更新畫面與試算表；
// Inviter 可能是多人（用「、」分隔），自動帶入時以第一位為準。
// 單位、Job Function 各自獨立判斷：Manager Information 裡哪個欄位是空白，就不帶入那個欄位（保留原本的值），不會因為其中一個空白就整組都不帶。
async function autoSyncBUFromInviter(inviterName, row) {
  var firstName = String(inviterName||'').split('、')[0].trim();
  var bu = findBUByInviterName(firstName);
  var jf = findJobFunctionByInviterName(firstName);

  if (bu) {
    var buEl = document.querySelector('[data-field="單位"][data-row="'+row+'"]');
    if (buEl && buEl.value !== bu) {
      var buCol = buEl.getAttribute('data-col');
      var buIdx = parseInt(buEl.getAttribute('data-idx'));
      var buOk = await saveMaintainField('Candidate Records', row, buCol, '單位', buIdx, bu);
      if (buOk) {
        buEl.setAttribute('data-raw', bu.replace(/"/g,'&quot;'));
        applyFieldDisplayValue(buEl, bu);
        // 跨單位搜尋結果的資料不在 allData 裡，找不到時改查 allDataFull（完整名單）
        var d1 = allData.find(function(x){ return String(x._row) === String(row); }) ||
          allDataFull.find(function(x){ return String(x._row) === String(row); });
        if (d1) d1['單位'] = bu;
      }
    }
  }

  if (jf) {
    var jfEl = document.querySelector('[data-field="Job Function"][data-row="'+row+'"]');
    if (jfEl && jfEl.value !== jf) {
      var jfCol = jfEl.getAttribute('data-col');
      var jfIdx = parseInt(jfEl.getAttribute('data-idx'));
      var jfOk = await saveMaintainField('Candidate Records', row, jfCol, 'Job Function', jfIdx, jf);
      if (jfOk) {
        jfEl.setAttribute('data-raw', jf.replace(/"/g,'&quot;'));
        applyFieldDisplayValue(jfEl, jf);
        var d2 = allData.find(function(x){ return String(x._row) === String(row); }) ||
          allDataFull.find(function(x){ return String(x._row) === String(row); });
        if (d2) d2['Job Function'] = jf;
      }
    }
  }
}


function renderTableCellInput(sheetName, rec, field, idx, customWidth) {
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var col = (maintainHeaders[sheetName] || Object.keys(rec)).indexOf(field) + 1;
  var dropdowns = MAINTAIN_DROPDOWNS[sheetName] || {};
  var fieldTrimmed = String(field||'').trim();
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATE_FIELDS.indexOf(fieldTrimmed) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(fieldTrimmed) >= 0;
  var displayVal = isDateOnlyField ? fmtDateOnly(rawVal) : isDateField ? fmtDate(rawVal) : rawVal;
  var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');
  var widthStyle = customWidth ? ('width:'+customWidth+';min-width:'+customWidth+';') : 'min-width:60px;';

  // 急缺：布林值勾選欄位，直接顯示一個核取方塊，勾選狀態改變就存檔
  var checkboxFields = CHECKBOX_FIELDS_BY_SHEET[sheetName] || [];
  if (checkboxFields.indexOf(field) >= 0) {
    return '<input type="checkbox" '+(isCheckboxTruthy(rawVal)?'checked':'')+' data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'onchange="commitMaintainCheckbox(this)" style="width:16px;height:16px;cursor:pointer;">';
  }

  if (dropdowns[field]) {
    var options = dropdowns[field]();
    var ddStyle = 'font-size:12px;padding:5px 6px;border:1px solid var(--border);border-radius:6px;background:var(--surface);'+(customWidth?('width:'+customWidth+';'):'max-width:170px;width:100%;')+'box-sizing:border-box;';
    var strictFields = STRICT_SELECT_FIELDS_BY_SHEET[sheetName] || [];
    // 開缺理由／產業：嚴格單選，選項固定來自「特定欄位選項」工作表，不能自己新增
    if (strictFields.indexOf(field) >= 0) {
      return buildDropdownSelectInput(sheetName, rec, field, col, idx, options, ddStyle);
    }
    // Location 改用跟 Inviter 等欄位一樣的「打勾＋可新增選項」下拉選單樣式，跟其他畫面的下拉選單風格一致
    if (sheetName === 'Headcount Records' && HC_CHECKBOX_DROPDOWN_FIELDS.indexOf(field) >= 0) {
      return buildInviterMultiSelectInput(sheetName, rec, field, col, idx, options, ddStyle);
    }
    return buildDropdownDatalistInput(sheetName, rec, field, col, idx, options, ddStyle);
  }

  if (isDateOnlyField && (sheetName === 'Headcount Records' || sheetName === 'Market Salary Records')) {
    // Headcount Records 的日期欄位（目前是 Requisition Date）、Market Salary Records 的 Update date
    // 都改用原生日期選擇器，點一下就能從月曆挑日期，不用再手動打字；
    // value 需要 yyyy-mm-dd 格式，儲存回試算表時再轉回 yyyy/mm/dd（跟其他日期欄位一致）。
    return '<input type="date" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'value="'+dateOnlyToISO(rawVal)+'" onchange="commitMaintainDateCell(this)" '+
      'style="font-size:12px;padding:5px 7px;border:1px solid var(--border);border-radius:6px;cursor:pointer;'+widthStyle+'">';
  }

  if (isDateField || isDateOnlyField) {
    // 日期類欄位維持單行 contenteditable，才能套用日期格式清理邏輯
    return '<div contenteditable="true" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'onfocus="enterMaintainEdit(this)" onblur="commitMaintainCell(this)" '+
      'style="font-size:12px;padding:5px 7px;border-radius:6px;min-height:16px;cursor:text;'+widthStyle+'">'+
      (displayVal||'').toString().replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</div>';
  }

  // 一般文字欄位改用 textarea：支援分行、像 Excel 儲存格一樣可以換行顯示與編輯
  // Headcount Records 只有 Duties、Memo 這兩個欄位開放使用者自己拖拉調整欄寬（其他欄位寬度是固定的，見 renderHeadcount 的 colgroup 設定）
  var textareaResize = 'resize:vertical;';
  if (sheetName === 'Headcount Records') textareaResize = (field === 'Duties' || field === 'Memo') ? 'resize:both;' : 'resize:none;';
  if (sheetName === 'Market Salary Records') textareaResize = 'resize:none;'; // 市場薪資畫面：所有欄位都不提供拉長欄位長度的功能
  var escapedForTextarea = String(rawVal||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return '<textarea data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
    'onfocus="enterMaintainEditTA(this)" onblur="commitMaintainCellTA(this)" '+
    'style="font-size:12px;padding:5px 7px;border:1px solid transparent;border-radius:6px;min-height:32px;cursor:text;font-family:inherit;'+textareaResize+'white-space:pre-wrap;word-break:break-word;'+widthStyle+'" '+
    'onfocusin="this.style.borderColor=\'var(--border)\'" onfocusout="this.style.borderColor=\'transparent\'">'+escapedForTextarea+'</textarea>';
}

function enterMaintainEditTA(el) {
  el.dataset.original = el.value;
}

async function commitMaintainCellTA(el) {
  var newVal = el.value;
  var original = el.dataset.original !== undefined ? el.dataset.original : (el.getAttribute('data-raw')||'');
  if (newVal === original) return;

  var field0 = el.getAttribute('data-field');
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field0) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field0) >= 0;
  if (newVal && (isDateField || isDateOnlyField)) newVal = normalizeDateForSave(field0, newVal);

  var sheet = el.getAttribute('data-sheet');
  var row = el.getAttribute('data-row');
  var col = el.getAttribute('data-col');
  var field = el.getAttribute('data-field');
  var idx = parseInt(el.getAttribute('data-idx'));

  var ok = await saveMaintainField(sheet, row, col, field, idx, newVal);
  if (ok) {
    el.setAttribute('data-raw', newVal.replace(/"/g,'&quot;'));
    el.dataset.original = newVal;
    el.value = isDateOnlyField ? fmtDateOnly(newVal) : isDateField ? fmtDate(newVal) : newVal;
  }
}

// ===== HEADCOUNT OVERVIEW =====
// 資料來源：自動從 Apps Script 回傳的 headcount 陣列載入（doGet 已包含 Headcount Records 分頁）
var hcRawData = [];

// ===== Headcount 欄位版面（欄位順序／欄寬），管理者可編輯，存在試算表「Layout Settings」工作表，所有人共用 =====
var hcLayout = {order:[], widths:{}};   // 目前已儲存、大家看到的版面
var hcLayoutEditMode = false;           // 管理者是否正在編輯版面
var hcLayoutDraft = null;               // 編輯中的草稿（按「儲存版面」才會真的存）
var _hcDragCol = null;
function parseHcLayout(raw) {
  try {
    var o = raw ? JSON.parse(raw) : null;
    return {
      order: (o && Array.isArray(o.order)) ? o.order : [],
      widths: (o && o.widths && typeof o.widths === 'object') ? o.widths : {},
      ts: (o && Number(o.ts)) || 0   // 儲存時間，用來判斷「這台電腦存的」跟「試算表上的」哪個比較新
    };
  } catch (e) { return {order:[], widths:{}, ts:0}; }
}
// 版面除了存到試算表（所有人共用），也在這台瀏覽器留一份備份。
// 之前每次畫面重新整理（背景自動同步、存檔後重抓資料）都會用試算表回傳的版面整個蓋掉目前版面，
// 只要試算表那份還沒更新到（例如後端還沒重新部署、或儲存請求失敗），欄寬／順序就會被改回預設——
// 現在改成：哪一份「儲存時間比較新」就用哪一份，不會被比較舊的資料蓋回去。
var HC_LAYOUT_LOCAL_KEY = 'rc_hc_layout_v1';
function loadLocalHcLayout() {
  try { return parseHcLayout(localStorage.getItem(HC_LAYOUT_LOCAL_KEY)); } catch (e) { return {order:[], widths:{}, ts:0}; }
}
function saveLocalHcLayout(layout) {
  try { localStorage.setItem(HC_LAYOUT_LOCAL_KEY, JSON.stringify(layout)); } catch (e) {}
}
var _hcLayoutResynced = false;
function pickHcLayout(serverRaw) {
  var server = parseHcLayout(serverRaw);
  var local = loadLocalHcLayout();
  if (local.ts > server.ts) {
    // 這台電腦存的比較新、試算表上還是舊的：沿用這台的，並在背景補送一次到試算表（每次開頁面只補一次）
    if (isAdmin && !_hcLayoutResynced) {
      _hcLayoutResynced = true;
      try {
        fetch(noCacheUrl(APPS_SCRIPT_URL + '?action=saveLayout&key=headcount&value=' + encodeURIComponent(JSON.stringify(local))), {mode:'no-cors', cache:'no-store'});
      } catch (e) {}
    }
    return local;
  }
  return server;
}
function getActiveHcLayout() { return (hcLayoutEditMode && hcLayoutDraft) ? hcLayoutDraft : hcLayout; }
// 依儲存的順序重排欄位；沒出現在儲存順序裡的欄位（例如新增欄位、或不同查看模式才出現的欄位）留在原本預設位置
function applyHcLayoutOrder(headers, order) {
  if (!order || !order.length) return headers;
  var inOrder = headers.filter(function(h){ return order.indexOf(h) >= 0; })
    .sort(function(a,b){ return order.indexOf(a) - order.indexOf(b); });
  var k = 0;
  return headers.map(function(h){ return order.indexOf(h) >= 0 ? inOrder[k++] : h; });
}
function renderHcLayoutTools() {
  var el = document.getElementById('hcLayoutTools');
  if (!el) return;
  if (!isAdmin) { el.innerHTML = ''; return; }
  el.innerHTML = hcLayoutEditMode
    ? '<button class="refresh-btn" style="margin-left:0;color:var(--accent);border-color:var(--accent);" onclick="saveHcLayoutEdit()">✓ 儲存版面</button> '+
      '<button class="refresh-btn" style="margin-left:0;" onclick="cancelHcLayoutEdit()">✕ 取消</button> '+
      '<button class="refresh-btn" style="margin-left:0;" onclick="resetHcLayoutDraft()">↺ 重設預設</button> '+
      '<span style="font-size:11px;color:var(--text-tertiary);">拖曳表頭可換順序，拖曳表頭右邊緣可調欄寬</span>'
    : '<button class="refresh-btn" style="margin-left:0;" onclick="startHcLayoutEdit()">✏️ 編輯版面</button>';
}
function startHcLayoutEdit() {
  if (!isAdmin) return;
  hcLayoutDraft = {order: (hcLayout.order||[]).slice(), widths: Object.assign({}, hcLayout.widths||{})};
  hcLayoutEditMode = true;
  renderHeadcount();
}
function cancelHcLayoutEdit() {
  hcLayoutEditMode = false; hcLayoutDraft = null;
  renderHeadcount();
}
function resetHcLayoutDraft() {
  hcLayoutDraft = {order:[], widths:{}};
  renderHeadcount();
}
async function saveHcLayoutEdit() {
  if (!hcLayoutDraft) return;
  var toSave = {order: hcLayoutDraft.order, widths: hcLayoutDraft.widths, ts: Date.now()};
  saveLocalHcLayout(toSave); // 先在這台瀏覽器存一份，不怕後面試算表那份還沒更新到
  showToast('儲存版面中...', true);
  try {
    var url = APPS_SCRIPT_URL + '?action=saveLayout&key=headcount&value=' + encodeURIComponent(JSON.stringify(toSave));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    hcLayout = toSave;
    hcLayoutEditMode = false; hcLayoutDraft = null;
    renderHeadcount();
    showToast('✓ 版面已儲存（所有人共用）');
  } catch (e) {
    showToast('❌ 版面儲存失敗：'+e.message);
  }
}
function hcColDragStart(ev, th) {
  _hcDragCol = th.getAttribute('data-h');
  try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', _hcDragCol); } catch (e) {}
}
function hcColDrop(ev, th) {
  ev.preventDefault();
  var target = th.getAttribute('data-h');
  var src = _hcDragCol; _hcDragCol = null;
  if (!src || !target || src === target || !hcLayoutDraft) return;
  var cur = (hcCurrentDisplayHeaders || []).slice();
  var from = cur.indexOf(src), to = cur.indexOf(target);
  if (from < 0 || to < 0) return;
  cur.splice(from, 1);
  cur.splice(to, 0, src);
  hcLayoutDraft.order = cur;
  renderHeadcount();
}
var hcCurrentDisplayHeaders = [];
function startHcColResize(ev, handle) {
  ev.preventDefault(); ev.stopPropagation();
  var h = handle.getAttribute('data-h');
  var cols = Array.prototype.slice.call(document.querySelectorAll('#hcCards col'))
    .filter(function(c){ return c.getAttribute('data-h') === h; });
  if (!cols.length) return;
  var startX = ev.clientX;
  var startW = parseInt(cols[0].style.width) || 100;
  function setW(w) {
    cols.forEach(function(c){ c.style.width = w+'px'; });
    document.querySelectorAll('#hcCards table.hc-layout-table').forEach(function(t){
      var sum = 0;
      t.querySelectorAll('col').forEach(function(c){ sum += parseInt(c.style.width) || 0; });
      t.style.width = sum+'px';
    });
  }
  function onMove(e) { setW(Math.max(40, Math.min(900, startW + e.clientX - startX))); }
  function onUp(e) {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    var w = Math.max(40, Math.min(900, startW + e.clientX - startX));
    if (hcLayoutDraft) hcLayoutDraft.widths[h] = w;
  }
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

var hcViewMode = 'current'; // 'current' = 目前缺額, 'past' = 過往 Headcount（已補實）
// 目前在哪個 Division 卡片裡打開「新增 Headcount」的表格內新增列（Excel 那種直接多一列的方式，不跳出視窗）；
// null 代表目前沒有任何卡片在新增中。同時間只會有一個卡片在新增，避免畫面太亂。
var hcInlineAddDivision = null;

function switchHcView(mode) {
  hcViewMode = mode;
  document.getElementById('hcViewCurrentBtn').classList.toggle('active', mode==='current');
  document.getElementById('hcViewPastBtn').classList.toggle('active', mode==='past');
  renderHeadcount(); // 標題文字（各單位/各職務缺額明細）由 renderHeadcount 依目前的查看模式與 scope 統一設定
}
function loadHeadcountData(records) {
  hcRawData = records || [];
  document.getElementById('hcEmptyState').style.display = hcRawData.length ? 'none' : '';
  document.getElementById('hcContent').style.display = hcRawData.length ? '' : 'none';
  document.getElementById('hcSub').textContent = hcRawData.length
    ? '共 '+hcRawData.length+' 筆職缺異動記錄'
    : '尚無 Headcount 資料';
  renderHeadcount();
}

// ---- Headcount管理（總覽儀表板，管理者版新畫面）----
// 跟「Headcount」分頁（逐筆維護表格）不同，這裡是純粹看數字的總覽：全公司缺額／到職／達成率，
// 資料來源共用同一份 hcRawData（headcount 資源），欄名解析方式跟 renderHeadcount() 保持一致，
// 這樣兩個畫面看到的「未結案」「已到職」定義才會一致，不會兜不起來。
function renderHcAdminDashboard() {
  var wrap = document.getElementById('hcAdminBody');
  if (!wrap) return;

  // 這個畫面依首頁選的「依單位查看」或「依職務查看」，只顯示其中一種篩選（不再用單位分類篩選）
  var scopeIsJob = reportScopeMode === 'job';
  var hcaBuGroupEl = document.getElementById('hcaBuGroup');
  var hcaJobGroupEl = document.getElementById('hcaJobGroup');
  if (hcaBuGroupEl) hcaBuGroupEl.style.display = scopeIsJob ? 'none' : '';
  if (hcaJobGroupEl) hcaJobGroupEl.style.display = scopeIsJob ? '' : 'none';
  if (!scopeIsJob) renderMultiFilterDropdown('hcaBuBar', 'hca-bu', getUnitOptions(), '單位');

  if (!hcRawData.length) {
    wrap.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">尚無 Headcount 資料</div>';
    return;
  }

  var divKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Division';}) || 'Division';
  var jobKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Job Function';}) || 'Job Function';
  var succKey = Object.keys(hcRawData[0]).find(function(k){return k.includes('Successor')||k.trim()==='遞補人員';}) || 'Successor';
  var onboardKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Onboard date';}) || 'Onboard date';
  var reqKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Requisition Date' || k.trim()==='開缺日';}) || 'Requisition Date';
  var reasonKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='開缺理由';}) || '開缺理由';
  var dutiesKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Duties';}) || 'Duties';

  if (scopeIsJob) renderMultiFilterDropdown('hcaJobBar', 'hca-job', buildMultiValueOptions(hcRawData, function(r){return r[jobKey];}), 'Job Function');

  var scopedRows = hcRawData.filter(function(r){
    return scopeIsJob ? multiFilterPassMulti('hca-job', r[jobKey]) : multiFilterPass('hca-bu', r[divKey]);
  });

  // 未結案／已到職的判斷跟「Headcount」分頁（過往 Headcount）保持一致：
  // 遞補人員、Onboard date 只要其中一欄非空白，就算已到職；兩欄都空白才算未結案
  var openCount = 0, filledCount = 0, urgentRows = [];
  // 「各單位缺額分布」「各單位急缺」都依目前的「依單位查看／依職務查看」分組：單位用 Division，職務用 Job Function
  var openByGroup = {};
  var urgentByGroup = {};
  var openByReason = {}, openByReasonOrder = [];
  var today = new Date(); today.setHours(0,0,0,0);
  var upcomingCount = 0;
  scopedRows.forEach(function(r){
    var succ = String(r[succKey]||'').trim();
    var onboardVal = String(r[onboardKey]||'').trim();
    var div = String(r[divKey]||'').trim();
    var jobVal = String(r[jobKey]||'').trim();
    var groupKey = scopeIsJob ? jobVal : div;
    var onboardDt = parseDateTime(onboardVal);
    var onboardPending = false; // Onboard date 已填但還沒到，代表已經找到人、正等對方來報到
    if (onboardDt) {
      var od = new Date(onboardDt); od.setHours(0,0,0,0);
      if (od > today) { upcomingCount++; onboardPending = true; } // 即將報到：Onboard date 是還沒到的未來日期
    }
    if (!succ && !onboardVal) {
      openCount++;
      if (groupKey) openByGroup[groupKey] = (openByGroup[groupKey]||0) + 1;
      var reason = String(r[reasonKey]||'').trim() || '未填寫開缺理由';
      if (!(reason in openByReason)) { openByReason[reason] = 0; openByReasonOrder.push(reason); }
      openByReason[reason]++;
    } else {
      filledCount++;
    }
    // 急缺待處理清單：只要勾了「急缺」就列進來（不限於完全未結案），已經安排 Onboard date 但對方還沒到職的
    // 一樣要繼續追蹤，用下面的「是否有人待報到」欄位標示狀態，而不是直接從清單消失
    if (isCheckboxTruthy(r['急缺'])) {
      r._onboardPending = onboardPending;
      urgentRows.push(r);
      if (groupKey) urgentByGroup[groupKey] = (urgentByGroup[groupKey]||0) + 1;
    }
  });

  // 「在職」目前還沒有資料來源，先用 null 代表未知；等有資料來源後只要把這裡改成實際數字，
  // 「預估年底應有」＝ 在職＋缺額＋即將報到 就會自動算出來，不用再改下面的顯示邏輯
  var activeHeadcount = null;
  var estimatedYearEnd = activeHeadcount === null ? null : (activeHeadcount + openCount + upcomingCount);

  // 缺額卡片底下依「開缺理由」動態列出子分類（不寫死 AP核准／離職／異動／新增，欄位選項若增減都能對應）
  var reasonBoxesHtml = openByReasonOrder.length
    ? openByReasonOrder.sort(function(a,b){ return openByReason[b]-openByReason[a]; }).map(function(reason){
        return '<div style="border:1.5px solid var(--border);border-radius:12px;padding:9px 14px;background:var(--surface);">'+
          '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);">'+String(reason).replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</div>'+
          '<div style="font-size:16px;font-weight:700;">'+openByReason[reason]+' 人</div>'+
        '</div>';
      }).join('')
    : '<div style="font-size:12px;color:var(--text-tertiary);">目前無缺額</div>';

  var summaryHtml =
    '<div class="cal-outer">'+
      '<div style="display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap;">'+
        '<div style="border:1.5px solid var(--border);border-radius:16px;padding:16px 22px;min-width:130px;text-align:center;background:#F3E8FF;">'+
          '<div style="font-size:13px;font-weight:700;margin-bottom:8px;">在職</div>'+
          '<div style="font-size:24px;font-weight:700;">— 人</div>'+
        '</div>'+
        '<div style="border:1.5px solid var(--border);border-radius:16px;padding:16px 22px;min-width:180px;background:var(--surface);">'+
          '<div style="font-size:13px;font-weight:700;margin-bottom:8px;text-align:center;">缺額</div>'+
          '<div style="font-size:24px;font-weight:700;text-align:center;margin-bottom:14px;">'+openCount+' 人</div>'+
          '<div style="display:flex;flex-direction:column;gap:10px;">'+reasonBoxesHtml+'</div>'+
        '</div>'+
        '<div style="border:1.5px solid var(--border);border-radius:16px;padding:16px 22px;min-width:130px;text-align:center;background:var(--surface);">'+
          '<div style="font-size:13px;font-weight:700;margin-bottom:8px;">即將報到</div>'+
          '<div style="font-size:24px;font-weight:700;">'+upcomingCount+' 人</div>'+
        '</div>'+
        '<div style="border:1.5px solid var(--border);border-radius:16px;padding:16px 22px;min-width:150px;text-align:center;background:#E5E7EB;">'+
          '<div style="font-size:13px;font-weight:700;margin-bottom:8px;">預估年底應有</div>'+
          '<div style="font-size:24px;font-weight:700;">'+(estimatedYearEnd===null?'—':estimatedYearEnd)+' 人</div>'+
        '</div>'+
      '</div>'+
    '</div>';

  // 各單位缺額分布、各單位急缺 都依首頁選的「依單位查看／依職務查看」分組：依單位查看時用 Division，依職務查看時用 Job Function
  var openGroupArr = Object.keys(openByGroup).map(function(k){ return {label:k, count:openByGroup[k]}; }).sort(function(a,b){ return b.count-a.count; });
  var urgentGroupArr = Object.keys(urgentByGroup).map(function(k){ return {label:k, count:urgentByGroup[k]}; }).sort(function(a,b){ return b.count-a.count; });
  var openChartTitle = scopeIsJob ? '各職務缺額分布' : '各單位缺額分布';
  var urgentChartTitle = scopeIsJob ? '各職務急缺' : '各單位急缺';
  var urgentHtml = !urgentRows.length ? '<div class="empty" style="padding:16px 0;text-align:center;">目前沒有急缺項目</div>' :
    '<table class="pi-table"><thead><tr><th>單位</th><th>Job Function</th><th>開缺理由</th><th>開缺日</th><th>Duties</th><th>Onboard date</th><th>是否有人待報到</th></tr></thead><tbody>'+
    urgentRows.map(function(r){
      var pendingHtml = r._onboardPending
        ? '<span style="color:#D97706;font-weight:600;">是</span>'
        : '<span style="color:var(--text-tertiary);">否</span>';
      return '<tr><td>'+(r[divKey]||'')+'</td><td>'+(r[jobKey]||'')+'</td><td>'+(r[reasonKey]||'')+'</td><td>'+fmtDateOnly(r[reqKey])+'</td><td>'+(r[dutiesKey]||'')+'</td><td>'+fmtDateOnly(r[onboardKey])+'</td><td>'+pendingHtml+'</td></tr>';
    }).join('')+
    '</tbody></table>';

  wrap.innerHTML =
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px;align-items:start;">'+
      summaryHtml +
      '<div class="cal-outer">'+
        '<div style="font-size:14px;font-weight:600;margin-bottom:10px;">'+openChartTitle+'</div>'+
        '<div id="hcAdminChart" style="overflow-x:auto;"></div>'+
      '</div>'+
    '</div>'+
    '<div style="display:grid;grid-template-columns:1fr 1.6fr;gap:16px;align-items:start;">'+
      '<div class="cal-outer">'+
        '<div style="font-size:14px;font-weight:600;margin-bottom:10px;">'+urgentChartTitle+'</div>'+
        '<div id="hcAdminUrgentChart" style="overflow-x:auto;"></div>'+
      '</div>'+
      '<div class="cal-outer">'+
        '<div style="font-size:14px;font-weight:600;margin-bottom:10px;">急缺待處理清單</div>'+
        urgentHtml+
      '</div>'+
    '</div>';

  if (openGroupArr.length) {
    var maxVal = Math.ceil(Math.max.apply(null, openGroupArr.map(function(a){return a.count;}))*1.2) || 1;
    drawChart('hcAdminChart', 'bar', openGroupArr.map(function(a){return a.label;}), [{name:'缺額', data:openGroupArr.map(function(a){return a.count;})}], maxVal);
  } else {
    document.getElementById('hcAdminChart').innerHTML = '<div class="empty" style="padding:20px 0;text-align:center;">目前無缺額資料</div>';
  }

  if (urgentGroupArr.length) {
    var urgentMaxVal = Math.ceil(Math.max.apply(null, urgentGroupArr.map(function(a){return a.count;}))*1.2) || 1;
    drawChart('hcAdminUrgentChart', 'bar', urgentGroupArr.map(function(a){return a.label;}), [{name:'急缺', data:urgentGroupArr.map(function(a){return a.count;})}], urgentMaxVal);
  } else {
    document.getElementById('hcAdminUrgentChart').innerHTML = '<div class="empty" style="padding:20px 0;text-align:center;">目前無急缺項目</div>';
  }
}

// 報表：各單位招募現況——依單位彙總「現有／職缺／邀約／電訪／面試／錄取／報到／待報到」各多少人，用表格呈現。
// 「現有」（在職人數）目前還沒有資料來源，先顯示「—」（跟職缺管理的「在職」卡片一致，等有資料來源後再補上）；
// 職缺沿用跟職缺管理同一套「未結案」判斷；邀約／電訪／面試／錄取／報到／待報到都是依 Candidate Records 對應欄位
// 是否已填來累計（同一位人選符合多個階段就會同時列入多欄，屬於累計人次、不是互斥分類）。
function renderUnitStatusReport() {
  var wrap = document.getElementById('unitStatusBody');
  if (!wrap) return;

  // 依首頁選的「依單位查看」或「依職務查看」，只顯示其中一種篩選
  var scopeIsJob = reportScopeMode === 'job';
  var usBuGroupEl = document.getElementById('usBuGroup');
  var usJobGroupEl = document.getElementById('usJobGroup');
  if (usBuGroupEl) usBuGroupEl.style.display = scopeIsJob ? 'none' : '';
  if (usJobGroupEl) usJobGroupEl.style.display = scopeIsJob ? '' : 'none';
  if (!scopeIsJob) renderMultiFilterDropdown('usBuBar', 'us-bu', getUnitOptions(), '單位');

  var hcDivKeyUS = hcRawData.length ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Division';}) || 'Division') : 'Division';
  var hcJobKeyUS = hcRawData.length ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Job Function';}) || 'Job Function') : 'Job Function';

  // 分組清單：依單位查看時以「單位」為每一列；依職務查看時改以「Job Function」為每一列
  var groups;
  if (scopeIsJob) {
    var usJobOptions = buildMultiValueOptions((allData||[]).concat(hcRawData||[]), function(d){ return d['Job Function'] !== undefined ? d['Job Function'] : d[hcJobKeyUS]; });
    renderMultiFilterDropdown('usJobBar', 'us-job', usJobOptions, 'Job Function');
    // 表格只列出目前有勾選的職務（沒特別勾選就是全部職務都顯示）
    groups = usJobOptions.filter(function(j){ return multiFilterPass('us-job', j); });
  } else {
    // 單位清單：以 Unit HR Mapping 的單位為主，另外把資料裡實際出現過、但沒登記在對應表裡的單位也一併補進來，避免漏算
    var units = getUnitOptions().slice();
    function addUnit(u) {
      u = String(u||'').trim();
      if (u && units.indexOf(u) < 0) units.push(u);
    }
    (allData||[]).forEach(function(d){ splitMultiValue(d['單位']).forEach(addUnit); });
    (hcRawData||[]).forEach(function(r){ addUnit(r[hcDivKeyUS]); });
    // 表格只列出目前有勾選的單位（沒特別勾選就是全部單位都顯示）
    groups = units.filter(function(u){ return multiFilterPass('us-bu', u); });
  }

  if (!groups.length) {
    wrap.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">尚無'+(scopeIsJob?'職務':'單位')+'資料</div>';
    return;
  }

  // 職缺：跟職缺管理同一套「未結案」判斷（遞補人員、Onboard date 兩欄都空白才算未結案），並套用時間篩選（若有）
  var hcSuccKeyUS = hcRawData.length ? (Object.keys(hcRawData[0]).find(function(k){return k.includes('Successor')||k.trim()==='遞補人員';}) || 'Successor') : 'Successor';
  var hcOnboardKeyUS = hcRawData.length ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Onboard date';}) || 'Onboard date') : 'Onboard date';
  var hcReqKeyUS = hcRawData.length ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Requisition Date' || k.trim()==='開缺日';}) || 'Requisition Date') : 'Requisition Date';
  var vacancyByGroup = {};
  (hcRawData||[]).forEach(function(r){
    var key = String(r[scopeIsJob ? hcJobKeyUS : hcDivKeyUS]||'').trim();
    if (!key) return;
    if (!unitStatusHcDatePass(r, hcReqKeyUS, hcOnboardKeyUS)) return;
    var succ = String(r[hcSuccKeyUS]||'').trim();
    var onboardVal = String(r[hcOnboardKeyUS]||'').trim();
    if (!succ && !onboardVal) vacancyByGroup[key] = (vacancyByGroup[key]||0) + 1;
  });

  // 招募階段人數：依「單位」或「Job Function」欄位（可能複選）逐一累加到每一組，並套用時間篩選（若有）
  var today = new Date(); today.setHours(0,0,0,0);
  var stats = {};
  groups.forEach(function(g){ stats[g] = {invited:0, phone:0, interview:0, offer:0, onboard:0, pending:0}; });
  (allData||[]).forEach(function(d){
    var keys = splitMultiValue(scopeIsJob ? d['Job Function'] : d['單位']);
    if (!keys.length) return;
    if (!unitStatusCandDatePass(d)) return;
    var invited = !!(d.invite_date || d['invite date']);
    var phone = !!String(d['Phone Interview_date']||'').trim();
    var interview = !!String(d['Interview_date']||'').trim();
    var offer = !!String(d['Offer Date']||'').trim();
    var onboardVal = String(d['Onboard date']||'').trim();
    var onboardDt = onboardVal ? parseDateTime(onboardVal) : null;
    var isOnboarded = false, isPending = false;
    if (onboardDt) {
      var od = new Date(onboardDt); od.setHours(0,0,0,0);
      if (od > today) isPending = true; else isOnboarded = true;
    }
    keys.forEach(function(k){
      if (!stats[k]) stats[k] = {invited:0, phone:0, interview:0, offer:0, onboard:0, pending:0};
      if (invited) stats[k].invited++;
      if (phone) stats[k].phone++;
      if (interview) stats[k].interview++;
      if (offer) stats[k].offer++;
      if (isOnboarded) stats[k].onboard++;
      if (isPending) stats[k].pending++;
    });
  });

  groups.sort(function(a,b){ return a.localeCompare(b, 'zh-Hant'); });

  var totals = {vac:0, invited:0, phone:0, interview:0, offer:0, onboard:0, pending:0};
  var rowsHtml = groups.map(function(g){
    var s = stats[g] || {invited:0, phone:0, interview:0, offer:0, onboard:0, pending:0};
    var vac = vacancyByGroup[g] || 0;
    totals.vac += vac; totals.invited += s.invited; totals.phone += s.phone;
    totals.interview += s.interview; totals.offer += s.offer; totals.onboard += s.onboard; totals.pending += s.pending;
    return '<tr><td>'+g+'</td><td style="text-align:center;">—</td><td style="text-align:center;">'+vac+'</td>'+
      '<td style="text-align:center;">'+s.invited+'</td><td style="text-align:center;">'+s.phone+'</td>'+
      '<td style="text-align:center;">'+s.interview+'</td><td style="text-align:center;">'+s.offer+'</td>'+
      '<td style="text-align:center;">'+s.onboard+'</td><td style="text-align:center;">'+s.pending+'</td></tr>';
  }).join('');

  var totalRowHtml = '<tr style="font-weight:700;background:var(--bg);"><td>合計</td><td style="text-align:center;">—</td>'+
    '<td style="text-align:center;">'+totals.vac+'</td><td style="text-align:center;">'+totals.invited+'</td>'+
    '<td style="text-align:center;">'+totals.phone+'</td><td style="text-align:center;">'+totals.interview+'</td>'+
    '<td style="text-align:center;">'+totals.offer+'</td><td style="text-align:center;">'+totals.onboard+'</td>'+
    '<td style="text-align:center;">'+totals.pending+'</td></tr>';

  wrap.innerHTML =
    '<div class="table-wrap" style="margin-bottom:10px;">'+
      '<table class="pi-table">'+
        '<thead><tr><th>'+(scopeIsJob?'Job Function':'單位')+'</th><th style="text-align:center;">現有</th><th style="text-align:center;">職缺</th>'+
        '<th style="text-align:center;">邀約</th><th style="text-align:center;">電訪</th><th style="text-align:center;">面試</th>'+
        '<th style="text-align:center;">錄取</th><th style="text-align:center;">報到</th><th style="text-align:center;">待報到</th></tr></thead>'+
        '<tbody>'+rowsHtml+totalRowHtml+'</tbody>'+
      '</table>'+
    '</div>'+
    '<div style="font-size:11px;color:var(--text-tertiary);">「現有」目前還沒有資料來源，先顯示「—」；職缺＝Headcount Records 裡遞補人員與 Onboard date 都還空白的未結案缺額；'+
    '邀約／電訪／面試／錄取分別以候選人是否已填邀約日／Phone Interview_date／Interview_date／Offer Date 來計算；報到／待報到則依 Onboard date 是否已過來分；'+
    '同一位人選符合多個階段會同時算進多欄，是累計人次、不是互斥分類。</div>';
}

function renderHeadcount() {
  if (!hcRawData.length) {
    renderTrendHcChart();
    return;
  }
  var divKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Division';}) || 'Division';
  var jobKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Job Function';}) || 'Job Function';
  var succKey = Object.keys(hcRawData[0]).find(function(k){return k.includes('Successor')||k.trim()==='遞補人員';}) || 'Successor';
  var deptKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Department';}) || 'Department';
  var sectionKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Section';}) || 'Section';
  // 時間篩選可切換用「開缺日」或「到職日」，這裡先解析出試算表實際的欄名（可能是 Requisition Date 或 開缺日）
  var reqKeyHc = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Requisition Date' || k.trim()==='開缺日';}) || 'Requisition Date';
  var onboardKeyHc2 = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Onboard date';}) || 'Onboard date';

  // 依首頁選的「依單位查看」或「依職務查看」，決定卡片分組主軸：依單位查看時最外層卡片＝Division，
  // 卡片內小節＝Job Function；依職務查看時反過來，最外層卡片＝Job Function，卡片內小節＝Division。
  var scopeIsJob = reportScopeMode === 'job';
  var primaryFieldName = scopeIsJob ? 'Job Function' : 'Division';
  var secondaryFieldName = scopeIsJob ? 'Division' : 'Job Function';
  var sectionTitleEl = document.getElementById('hcSectionTitle');
  if (sectionTitleEl) {
    sectionTitleEl.textContent = hcViewMode==='past'
      ? '過往 Headcount（已補實）'
      : (scopeIsJob ? '各職務缺額明細' : '各單位缺額明細');
  }

  // 表格顯示欄位：跟「Headcount Records」工作表保持一致，不再寫死清單，工作表增減/改名欄位這裡會自動跟著變。
  // 最外層卡片分組依據的欄位（上面的大標題）不重複顯示；卡片內小節分組依據的欄位（小標題）雖然也是分組依據，
  // 但這裡仍然要顯示成一欄且可編輯（例如原本分類錯誤時可以直接在表格裡改），所以不排除。PS 開頭的內部欄位也不顯示。
  var allHeaders = maintainHeaders['Headcount Records'] || Object.keys(hcRawData[0]).filter(function(k){return k!=='_row';});
  var displayHeaders = allHeaders.filter(function(h){
    return h && h.trim() !== primaryFieldName && !h.includes('PS');
  });
  // 卡片內小節分組欄位移到「急缺」跟下一欄（開缺日／Requisition Date）中間，跟「新增一筆 Headcount」欄位順序一致
  var secondaryColName = displayHeaders.find(function(h){ return h.trim()===secondaryFieldName; });
  if (secondaryColName) {
    displayHeaders = displayHeaders.filter(function(h){ return h !== secondaryColName; });
    var urgentColIdx = displayHeaders.findIndex(function(h){ return h.trim()==='急缺'; });
    displayHeaders.splice(urgentColIdx >= 0 ? urgentColIdx + 1 : displayHeaders.length, 0, secondaryColName);
  }
  // 管理者在「編輯版面」存下來的欄位順序／欄寬（所有人共用）
  var activeLayout = getActiveHcLayout();
  displayHeaders = applyHcLayoutOrder(displayHeaders, activeLayout.order);
  hcCurrentDisplayHeaders = displayHeaders.slice();
  renderHcLayoutTools();

  var hcBuOptions = [...new Set(hcRawData.map(function(r){return String(r[divKey]||'').trim();}))].filter(Boolean).sort();
  renderMultiFilterDropdown('hcBuBar', 'hc-bu', hcBuOptions, '單位');
  var hcJobOptions = buildMultiValueOptions(hcRawData, function(r){return r[jobKey];});
  renderMultiFilterDropdown('hcJobBar', 'hc-job', hcJobOptions, 'Job Function');

  // 各單位 Headcount（缺額）長條圖：畫面最上面，跟著上面這兩個篩選走
  renderTrendHcChart();

  var filtered = hcRawData.filter(function(r){
    return multiFilterPass('hc-bu', r[divKey]) && multiFilterPassMulti('hc-job', r[jobKey]) && hcDateFilterPass(r, reqKeyHc, onboardKeyHc2);
  });

  var groups = {};
  filtered.forEach(function(r){
    var div = String(r[divKey]||'').trim();
    var job = String(r[jobKey]||'').trim();
    var primary = scopeIsJob ? job : div;
    var secondary = scopeIsJob ? div : job;
    if (!groups[primary]) groups[primary] = {key:primary, total:0, vacantTotal:0, pastTotal:0, subs:{}};
    if (!groups[primary].subs[secondary]) groups[primary].subs[secondary] = {key:secondary, total:0, rows:[]};
    groups[primary].total++;
    groups[primary].subs[secondary].total++;
    var succ = String(r[succKey]||'').trim();
    var onboardVal = String(r[onboardKeyHc2]||'').trim();
    var isPastFilled = !!succ || !!onboardVal; // 過往 Headcount：遞補人員、Onboard date 只要有一個非空白就算
    var isVacant = !isPastFilled;
    if (isVacant) groups[primary].vacantTotal++;
    if (isPastFilled) groups[primary].pastTotal++;
    groups[primary].subs[secondary].rows.push({
      raw: r,
      vacant: isVacant,
      pastFilled: isPastFilled
    });
  });

  var isPastMode = hcViewMode === 'past';
  var groupArr = Object.values(groups).sort(function(a,b){
    return isPastMode ? (b.pastTotal - a.pastTotal) : (b.vacantTotal - a.vacantTotal);
  });

  document.getElementById('hcCards').innerHTML = groupArr.map(function(g){
    var divColor = '#4F46E5';
    var subArr = Object.values(g.subs).sort(function(a,b){
      var af = a.rows.filter(function(r){return isPastMode ? r.pastFilled : r.vacant;}).length;
      var bf = b.rows.filter(function(r){return isPastMode ? r.pastFilled : r.vacant;}).length;
      return bf - af;
    });

    var jobsHtml = subArr.map(function(j){
      var displayRows = j.rows.filter(function(r){return isPastMode ? r.pastFilled : r.vacant;});
      // 依 Department、Section 順序排序，同 Department 的資料會排在一起，Department 相同時再依 Section 排序
      displayRows.sort(function(a,b){
        var ad = String(a.raw[deptKey]||''), bd = String(b.raw[deptKey]||'');
        if (ad !== bd) return ad.localeCompare(bd, 'zh-Hant');
        var as = String(a.raw[sectionKey]||''), bs = String(b.raw[sectionKey]||'');
        return as.localeCompare(bs, 'zh-Hant');
      });
      var countInJob = displayRows.length;
      var jc = '#4F46E5';

      if (countInJob === 0) return ''; // 沒有符合目前模式的資料就不顯示

      // 欄寬設定：Department／Section／Location 縮窄，職等／遞補人員職等再縮窄一次，開缺日／到職日這種
      // 日期欄位也縮窄（內容固定是 YYYY/MM/DD，不需要太寬）；開缺理由選項文字通常比較長，改成加寬；
      // Duties／Memo 則依目前顯示資料的實際內容長度自動加長（像 Excel 欄位一樣），其他欄位可以寬一點。
      var colWidths = displayHeaders.map(function(h){
        if (activeLayout.widths && activeLayout.widths[h]) return activeLayout.widths[h]; // 管理者自訂欄寬優先
        if (h === 'Duties') {
          var maxLen = 6;
          displayRows.forEach(function(rr){
            String(rr.raw[h]||'').split('\n').forEach(function(line){ if (line.length > maxLen) maxLen = line.length; });
          });
          return Math.max(160, Math.min(480, maxLen*8+28));
        }
        if (h === 'Memo') {
          // Memo 內容通常比 Duties 短，下限縮小，讓內容短的時候欄位也能跟著變窄
          var memoMaxLen = 6;
          displayRows.forEach(function(rr){
            String(rr.raw[h]||'').split('\n').forEach(function(line){ if (line.length > memoMaxLen) memoMaxLen = line.length; });
          });
          return Math.max(100, Math.min(480, memoMaxLen*8+28));
        }
        if (h==='Department' || h==='Section' || h==='Location' || h.includes('Reason')) return 85;
        if (h.includes('職等')) return 55;
        if (h==='急缺') return 50;
        if (h==='Requisition Date' || h==='開缺日' || h==='Onboard date') return 110;
        if (h==='開缺理由') return 143; // 再寬 30%（110 → 143）
        return 190;
      });
      colWidths.push(40); // 最後一欄放刪除按鈕

      var rowsHtml = displayRows.map(function(rr){
        var r = rr.raw;
        var idx = hcRawData.indexOf(r);
        var cells = displayHeaders.map(function(h){
          return '<td style="padding:2px;'+(h==='急缺'?'text-align:center;':'')+'">'+renderTableCellInput('Headcount Records', r, h, idx, '100%')+'</td>';
        }).join('');
        var deleteCell = '<td style="padding:2px;text-align:center;"><button title="刪除這筆 Headcount 資料" onclick="deleteHeadcountRow('+r._row+')" style="border:none;background:none;cursor:pointer;font-size:14px;color:#EF4444;">🗑️</button></td>';
        return '<tr>'+cells+deleteCell+'</tr>';
      }).join('');

      return '<div style="margin-bottom:10px;">'+
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;">'+
          '<span style="font-size:12px;font-weight:600;">'+j.key+'</span>'+
          '<span style="font-size:11px;font-weight:700;color:'+jc+';background:'+jc+'18;padding:1px 8px;border-radius:10px;">'+countInJob+(isPastMode?' 已補實':' 缺額')+'</span>'+
        '</div>'+
        '<div class="hc-scroll-wrap" style="border:1px solid var(--border);border-radius:8px;overflow-x:auto;">'+
          '<table class="hc-layout-table" style="table-layout:fixed;border-collapse:collapse;width:'+colWidths.reduce(function(a,b){return a+b;},0)+'px;">'+
            '<colgroup>'+colWidths.map(function(w, ci){ return '<col data-h="'+(displayHeaders[ci]||'').replace(/"/g,'&quot;')+'" style="width:'+w+'px;">'; }).join('')+'</colgroup>'+
            '<thead><tr style="background:var(--bg);">'+
              displayHeaders.map(function(h){
                var hSafe = String(h).replace(/"/g,'&quot;');
                var editAttr = hcLayoutEditMode
                  ? ' data-h="'+hSafe+'" draggable="true" ondragstart="hcColDragStart(event,this)" ondragover="event.preventDefault()" ondrop="hcColDrop(event,this)"'
                  : '';
                var editStyle = hcLayoutEditMode ? 'cursor:grab;position:relative;background:var(--accent-bg, #EEF2FF);' : '';
                var handle = hcLayoutEditMode ? '<span data-h="'+hSafe+'" onmousedown="startHcColResize(event,this)" style="position:absolute;top:0;right:0;width:7px;height:100%;cursor:col-resize;border-right:2px solid var(--accent);"></span>' : '';
                return '<th'+editAttr+' style="font-size:10px;font-weight:600;color:var(--text-tertiary);text-align:'+(h==='急缺'?'center':'left')+';padding:5px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'+editStyle+'">'+h+handle+'</th>';
              }).join('')+
              '<th></th>'+
            '</tr></thead>'+
            '<tbody>'+rowsHtml+'</tbody>'+
          '</table>'+
        '</div>'+
      '</div>';
    }).join('');

    var totalForDiv = isPastMode ? g.pastTotal : g.vacantTotal;
    var groupSafe = String(g.key||'').replace(/'/g,"\\'").replace(/"/g,'&quot;');
    var isAddingHere = hcInlineAddDivision === g.key;
    return '<div class="mini-card" style="padding:18px 20px;border:1.5px solid '+divColor+'40;">'+
      '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;padding-bottom:12px;border-bottom:2px solid '+divColor+'30;">'+
        '<div style="font-size:19px;font-weight:800;color:var(--text-primary);">'+g.key+'</div>'+
        '<div style="display:flex;align-items:center;gap:8px;">'+
          '<button class="refresh-btn" style="margin-left:0;'+(isAddingHere?'color:var(--accent);border-color:var(--accent);':'')+'" onclick="toggleHcInlineAdd(\''+groupSafe+'\')">'+(isAddingHere?'✕ 取消新增':'＋ 新增 Headcount')+'</button>'+
          '<div style="display:flex;align-items:baseline;gap:6px;background:'+divColor+'15;padding:4px 12px;border-radius:10px;">'+
            '<span style="font-size:30px;font-weight:800;color:'+divColor+';line-height:1;">'+totalForDiv+'</span>'+
            '<span style="font-size:12px;font-weight:600;color:'+divColor+';">'+(isPastMode?'位已補實':'個缺額')+'</span>'+
          '</div>'+
        '</div>'+
      '</div>'+
      (isAddingHere ? buildHcInlineAddRowHtml(g.key) : '')+
      (jobsHtml || '<div style="font-size:12px;color:var(--text-tertiary);text-align:center;padding:12px 0;">'+(isPastMode?'目前無過往紀錄':'目前無缺額')+'</div>')+
    '</div>';
  }).join('');

}

// ===== TRENDS =====
var TREND_COLORS = ['#F59E0B','#10B981','#3B82F6','#8B5CF6','#EC4899','#14B8A6','#F97316','#6366F1','#84CC16','#06B6D4','#EF4444','#A855F7','#22C55E','#0EA5E9'];
var trendChartType = { monthly:'bar' };
var WEEKDAY_CN = ['日','一','二','三','四','五','六'];
function fmtTrendWeekLabel(d) {
  return (d.getMonth()+1)+'/'+d.getDate()+'('+WEEKDAY_CN[d.getDay()]+')';
}
var trendCache = {};

function getDayKey(d) {
  return d.getFullYear()+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0');
}
function getWeekEnd(d) {
  var dt = new Date(d);
  var day = dt.getDay();
  dt.setDate(dt.getDate() + (6 - day));
  dt.setHours(0,0,0,0);
  return dt;
}

function setTrendChartType(card, type, el) {
  trendChartType[card] = type;
  document.querySelectorAll('.trend-toggle-group[data-card="'+card+'"] .pos-btn').forEach(function(b){b.classList.remove('active');});
  el.classList.add('active');
  renderTrendCard(card);
}

function toggleTrendDetail(card) {
  var el = document.getElementById('trend'+card.charAt(0).toUpperCase()+card.slice(1)+'Detail');
  el.style.display = el.style.display === 'none' ? '' : 'none';
}

function drawChart(containerId, type, labels, series, maxVal) {
  if (type === 'bar') drawBarChartInner(containerId, labels, series, maxVal);
  else drawLineChartInner(containerId, labels, series, maxVal);
}

function drawLineChartInner(containerId, labels, series, maxVal) {
  var chartW = Math.max(460, labels.length*60), chartH = 200, padL=36, padR=16, padT=16, padB=30;
  var plotW = chartW-padL-padR, plotH = chartH-padT-padB;
  var xStep = plotW/(labels.length-1||1);
  function xPos(i){return padL+i*xStep;}
  function yPos(v){return padT+plotH-(v/maxVal)*plotH;}

  var svg = '<svg width="100%" height="'+chartH+'" viewBox="0 0 '+chartW+' '+chartH+'" preserveAspectRatio="xMinYMid meet">';
  for(var g=0;g<=4;g++){
    var gy = padT + plotH - (g/4)*plotH;
    svg += '<line x1="'+padL+'" y1="'+gy+'" x2="'+(chartW-padR)+'" y2="'+gy+'" stroke="#E8EAED" stroke-width="1"/>';
    svg += '<text x="'+(padL-6)+'" y="'+(gy+3)+'" font-size="9" fill="#9CA3AF" text-anchor="end">'+Math.round(g/4*maxVal)+'</text>';
  }
  labels.forEach(function(lbl,i){
    svg += '<text x="'+xPos(i)+'" y="'+(chartH-padB+16)+'" font-size="9" fill="#6B7280" text-anchor="middle">'+lbl+'</text>';
  });
  series.forEach(function(s, si){
    var color = TREND_COLORS[si%TREND_COLORS.length];
    var pts = s.data.map(function(v,i){return xPos(i)+','+yPos(v);}).join(' ');
    svg += '<polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="2"/>';
    s.data.forEach(function(v,i){
      svg += '<circle cx="'+xPos(i)+'" cy="'+yPos(v)+'" r="3" fill="'+color+'"><title>'+s.name+': '+v+'</title></circle>';
      if (v > 0) svg += '<text x="'+xPos(i)+'" y="'+(yPos(v)-6)+'" font-size="9" fill="'+color+'" text-anchor="middle" font-weight="600">'+v+'</text>';
    });
  });
  svg += '</svg>';
  var legend = series.length>1 ? '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;">'+series.map(function(s,i){
    return '<div style="display:flex;align-items:center;gap:4px;font-size:10px;color:var(--text-secondary);"><div style="width:8px;height:8px;border-radius:2px;background:'+TREND_COLORS[i%TREND_COLORS.length]+'"></div>'+s.name+'</div>';
  }).join('')+'</div>' : '';
  document.getElementById(containerId).innerHTML = svg + legend;
}

function drawBarChartInner(containerId, labels, series, maxVal) {
  var chartW = Math.max(460, labels.length*70), chartH = 200, padL=36, padR=16, padT=16, padB=30;
  var plotW = chartW-padL-padR, plotH = chartH-padT-padB;
  var groupW = plotW/labels.length;
  var barW = Math.max(5, groupW/(series.length+1));

  var svg = '<svg width="100%" height="'+chartH+'" viewBox="0 0 '+chartW+' '+chartH+'" preserveAspectRatio="xMinYMid meet">';
  for(var g=0;g<=4;g++){
    var gy = padT + plotH - (g/4)*plotH;
    svg += '<line x1="'+padL+'" y1="'+gy+'" x2="'+(chartW-padR)+'" y2="'+gy+'" stroke="#E8EAED" stroke-width="1"/>';
    svg += '<text x="'+(padL-6)+'" y="'+(gy+3)+'" font-size="9" fill="#9CA3AF" text-anchor="end">'+Math.round(g/4*maxVal)+'</text>';
  }
  labels.forEach(function(lbl, li){
    var groupX = padL + li*groupW;
    series.forEach(function(s, si){
      var v = s.data[li]||0;
      var bh = (v/maxVal)*plotH;
      var bx = groupX + si*barW + barW*0.3;
      var by = padT+plotH-bh;
      svg += '<rect x="'+bx+'" y="'+by+'" width="'+(barW*0.8)+'" height="'+bh+'" fill="'+TREND_COLORS[si%TREND_COLORS.length]+'" rx="2"><title>'+s.name+': '+v+'</title></rect>';
      if (v > 0) svg += '<text x="'+(bx+barW*0.4)+'" y="'+(by-4)+'" font-size="9" fill="'+TREND_COLORS[si%TREND_COLORS.length]+'" text-anchor="middle" font-weight="600">'+v+'</text>';
    });
    svg += '<text x="'+(groupX+groupW/2)+'" y="'+(chartH-padB+16)+'" font-size="9" fill="#6B7280" text-anchor="middle">'+lbl+'</text>';
  });
  svg += '</svg>';
  var legend = series.length>1 ? '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;">'+series.map(function(s,i){
    return '<div style="display:flex;align-items:center;gap:4px;font-size:10px;color:var(--text-secondary);"><div style="width:8px;height:8px;border-radius:2px;background:'+TREND_COLORS[i%TREND_COLORS.length]+'"></div>'+s.name+'</div>';
  }).join('')+'</div>' : '';
  document.getElementById(containerId).innerHTML = svg + legend;
}

function drawTrendTable(headId, bodyId, labels, series, stashKey) {
  document.getElementById(headId).innerHTML = '<th>項目</th>' + labels.map(function(l){return '<th style="text-align:center">'+l+'</th>';}).join('');
  if (stashKey) trendTableStash[stashKey] = series;
  var rows = series.map(function(s, si){
    var cells = s.data.map(function(v, wi){
      var hasRecords = !!(s.records && s.records[wi] && s.records[wi].length);
      var style = 'text-align:center;' + (v>0?'font-weight:600;color:'+TREND_COLORS[si%TREND_COLORS.length]+';':'color:var(--text-tertiary);') + (hasRecords ? 'cursor:pointer;text-decoration:underline dotted;' : '');
      var onclickAttr = hasRecords ? ' onclick="drillTrendTableCell(\''+stashKey+'\','+si+','+wi+')"' : '';
      return '<td style="'+style+'"'+onclickAttr+'>'+v+'</td>';
    }).join('');
    return '<tr><td style="font-weight:600;white-space:nowrap"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:'+TREND_COLORS[si%TREND_COLORS.length]+';margin-right:6px;"></span>'+s.name+'</td>'+cells+'</tr>';
  }).join('');
  var totalCells = labels.map(function(l,li){
    var sum = series.reduce(function(a,s){return a+(s.data[li]||0);},0);
    return '<td style="text-align:center;font-weight:700">'+sum+'</td>';
  }).join('');
  rows += '<tr style="background:var(--bg)"><td style="font-weight:700">總計</td>'+totalCells+'</tr>';
  document.getElementById(bodyId).innerHTML = rows;
}

// stashKey -> 該次渲染用的 series（含每格明細 records），供表格點擊鑽取用
var trendTableStash = {};
function drillTrendTableCell(stashKey, si, wi) {
  var series = trendTableStash[stashKey];
  if (!series) return;
  var s = series[si];
  if (!s || !s.records) return;
  showTrendDrilldown(s.name, s.records[wi] || []);
}

function renderTrendCard(card) {
  var c = trendCache[card];
  if (!c) return;
  var chartId = 'trend'+card.charAt(0).toUpperCase()+card.slice(1)+'Chart';
  drawChart(chartId, trendChartType[card], c.labels, c.series, c.maxVal);
}

// ---- 週次區間內、依日期欄位（可能有多種欄位名稱）比對的明細清單 ----
function countByDateFields(data, weeks, fields) {
  return weeks.map(function(we){
    var ws = new Date(we); ws.setDate(ws.getDate()-6);
    return data.filter(function(rec){
      var raw = '';
      for (var i=0;i<fields.length;i++){ if (rec[fields[i]]) { raw = rec[fields[i]]; break; } }
      var dt = parseDateTime(raw);
      if (!dt) return false;
      dt.setHours(0,0,0,0);
      return dt >= ws && dt <= we;
    });
  });
}
// ---- 週次區間內、依 Result 是否符合＋Result Update_date 比對的明細清單 ----
function countByStage(data, weeks, matchFn) {
  return weeks.map(function(we){
    var ws = new Date(we); ws.setDate(ws.getDate()-6);
    return data.filter(function(rec){
      if (!matchFn(rec.Result)) return false;
      var ud = parseDateTime(rec['Result Update_date'] || rec.Update_date || rec['Update date'] || '');
      if (!ud) return false;
      ud.setHours(0,0,0,0);
      return ud >= ws && ud <= we;
    });
  });
}
function makeTrendSeries(name, recordsPerWeek) {
  return { name: name, data: recordsPerWeek.map(function(r){return r.length;}), records: recordsPerWeek };
}

// 每月 Headcount（當月月底仍未結案的缺額數）＆ Onboard，兩條線都直接抓 Headcount Records 工作表自己的欄位：
// Headcount 用「開缺日」（reqKey）、Onboard 用「Onboard date」（onboardKeyHc，遞補人員的到職日，
// 選了遞補人員後後端會自動從 Candidate Records 帶一份存進這一欄，不用再回頭比對人選姓名）。
// 只依目前 tr-bu／tr-job 篩選，不跟著上方時間篩選走（跟「各單位 Headcount 缺額」圖表口徑一致）；
// 固定顯示過往六個月（含當月）。
// 判斷「未結案」：純粹依開缺日／Onboard date 這兩個欄位——開缺日在該月月底前（已經開缺），且 Onboard date
// 是空的或還沒到該月月底（人還沒到職），就算那個月月底仍未結案；不管有沒有填遞補人員都一樣，
// 因為即使已經選定遞補人員，只要還沒到職，缺額就還沒真正補上。
function computeMonthlyHeadcountOnboard() {
  var base = new Date(); base.setDate(1); base.setHours(0,0,0,0);

  var reqKey = (hcRawData && hcRawData.length)
    ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Requisition Date' || k.trim()==='開缺日';}) || 'Requisition Date')
    : 'Requisition Date';
  var onboardKeyHc = (hcRawData && hcRawData.length)
    ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Onboard date';}) || 'Onboard date')
    : 'Onboard date';
  var divKey = (hcRawData && hcRawData.length) ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Division';}) || 'Division') : 'Division';
  var jobKeyHc = (hcRawData && hcRawData.length) ? (Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Job Function';}) || 'Job Function') : 'Job Function';
  var succKeyHc = (hcRawData && hcRawData.length) ? (Object.keys(hcRawData[0]).find(function(k){return k.includes('Successor')||k.trim()==='遞補人員';}) || 'Successor') : 'Successor';

  var startMonth = new Date(base.getFullYear(), base.getMonth()-5, 1);
  var months = [];
  for (var cur = new Date(startMonth); cur <= base; cur = new Date(cur.getFullYear(), cur.getMonth()+1, 1)) {
    months.push(new Date(cur));
  }
  var labels = months.map(function(m){ return m.getFullYear()+'/'+String(m.getMonth()+1).padStart(2,'0'); });
  var monthEnds = months.map(function(m){ return new Date(m.getFullYear(), m.getMonth()+1, 0, 23, 59, 59); });

  function monthIndexOf(dateVal) {
    var dt = parseDateTime(dateVal);
    if (!dt) return -1;
    for (var i=0;i<months.length;i++) {
      if (dt.getFullYear()===months[i].getFullYear() && dt.getMonth()===months[i].getMonth()) return i;
    }
    return -1;
  }

  // 明細表格點下去要看候選人卡片，Headcount Records 本身欄位格式不一樣，所以還是用「遞補人員」姓名去 Candidate Records 找對應人選卡片
  var candidatePool = (typeof allDataFull !== 'undefined' && allDataFull && allDataFull.length) ? allDataFull : allData;

  var hcCounts = months.map(function(){ return 0; });
  var onboardCounts = months.map(function(){ return 0; });
  var onboardRecords = months.map(function(){ return []; });

  (hcRawData||[]).forEach(function(r){
    if (!trendsBuJobPass(r[divKey], r[jobKeyHc])) return;
    var reqDate = parseDateTime(r[reqKey]);
    var onboardDate = parseDateTime(r[onboardKeyHc]);
    var succName = String(r[succKeyHc]||'').trim();

    if (reqDate) {
      months.forEach(function(m, idx){
        if (reqDate > monthEnds[idx]) return; // 那個月底之後才開缺，還沒算進去
        if (onboardDate && onboardDate <= monthEnds[idx]) return; // 到職日在月底前 → 已結案
        hcCounts[idx]++; // 開缺日已到、但到職日還沒到（或還沒填）→ 當月月底仍未結案
      });
    }

    var onboardIdx = monthIndexOf(onboardDate);
    if (onboardIdx >= 0) {
      onboardCounts[onboardIdx]++;
      var cand = succName ? candidatePool.find(function(d){ return String(d.Name||'').trim() === succName; }) : null;
      if (cand) onboardRecords[onboardIdx].push(cand);
    }
  });

  return {
    labels: labels,
    // Headcount 這條線不附 records：Headcount Records 的欄位跟候選人卡片格式不同，明細表格點下去不適合用候選人卡片呈現
    series: [
      { name:'Headcount', data: hcCounts },
      { name:'Onboard', data: onboardCounts, records: onboardRecords }
    ]
  };
}

// Headcount＋Onboard 組合圖：Headcount 固定長條、Onboard 固定折線，同一張圖呈現。
// Onboard 通常會比較接近／貼近 Headcount 長條的高度，兩邊的數字標籤容易疊在一起看不清楚，
// 所以：(1) 兩個顏色改成冷暖對比更明顯的組合，(2) 每個數字都加一層白色描邊當底，跟格線/長條本身區隔開，
// (3) 如果 Onboard 折線的數字跟 Headcount 長條的數字算出來的位置太靠近，就把折線數字往外推開一點，避免整個疊在一起。
function drawComboBarLineChart(containerId, labels, barSeries, lineSeries, maxVal) {
  var chartW = Math.max(520, labels.length*78), chartH = 220, padL=40, padR=16, padT=22, padB=36;
  var plotW = chartW-padL-padR, plotH = chartH-padT-padB;
  var groupW = plotW/labels.length;
  var barW = Math.max(20, groupW*0.4);
  function xCenter(li){ return padL+li*groupW+groupW/2; }
  function yPos(v){ return padT+plotH-(v/maxVal)*plotH; }
  // 改用同一個藍紫色系、深淺區分兩條資料：Headcount 淺藍紫長條（配中等深淺的藍紫色數字），
  // Onboard 深藍紫折線，同色系但深淺對比夠大，比橘色＋深藍兩個不同色系更好辨識
  var barColor = '#C7D2FE', barLabelColor = '#4F46E5', lineColor = '#312E81';
  // 白色描邊+彩色字：先畫一份粗白邊當底（跟背景的格線／長條區隔開），再疊上彩色字本身（長條數字用這個）
  function haloText(x, y, val, color) {
    return '<text x="'+x+'" y="'+y+'" font-size="12.5" text-anchor="middle" font-weight="700" style="fill:none;stroke:#fff;stroke-width:3.5;paint-order:stroke;">'+val+'</text>'+
      '<text x="'+x+'" y="'+y+'" font-size="12.5" fill="'+color+'" text-anchor="middle" font-weight="700">'+val+'</text>';
  }
  // Onboard 的數字不用白色描邊，單純顯示彩色字
  function plainText(x, y, val, color) {
    return '<text x="'+x+'" y="'+y+'" font-size="12.5" fill="'+color+'" text-anchor="middle" font-weight="700">'+val+'</text>';
  }

  var svg = '<svg width="100%" height="'+chartH+'" viewBox="0 0 '+chartW+' '+chartH+'" preserveAspectRatio="xMinYMid meet">';
  for (var g=0; g<=4; g++) {
    var gy = padT + plotH - (g/4)*plotH;
    svg += '<line x1="'+padL+'" y1="'+gy+'" x2="'+(chartW-padR)+'" y2="'+gy+'" stroke="#EEF0F2" stroke-width="1"/>';
    svg += '<text x="'+(padL-6)+'" y="'+(gy+4)+'" font-size="11.5" fill="#9CA3AF" text-anchor="end">'+Math.round(g/4*maxVal)+'</text>';
  }
  var barLabelYs = [];
  labels.forEach(function(lbl, li){
    var v = barSeries.data[li]||0;
    var bh = (v/maxVal)*plotH;
    var bx = xCenter(li) - barW/2;
    var by = padT+plotH-bh;
    var barLabelY = by-6;
    barLabelYs[li] = v > 0 ? barLabelY : null;
    svg += '<rect x="'+bx+'" y="'+by+'" width="'+barW+'" height="'+bh+'" fill="'+barColor+'" rx="4"><title>'+barSeries.name+': '+v+'</title></rect>';
    if (v > 0) svg += haloText(xCenter(li), barLabelY, v, barLabelColor);
    svg += '<text x="'+xCenter(li)+'" y="'+(chartH-padB+18)+'" font-size="11.5" fill="#6B7280" text-anchor="middle">'+lbl+'</text>';
  });
  var pts = lineSeries.data.map(function(v,i){ return xCenter(i)+','+yPos(v); }).join(' ');
  svg += '<polyline points="'+pts+'" fill="none" stroke="'+lineColor+'" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';
  lineSeries.data.forEach(function(v,i){
    svg += '<circle cx="'+xCenter(i)+'" cy="'+yPos(v)+'" r="4" fill="'+lineColor+'" stroke="#fff" stroke-width="1.5"><title>'+lineSeries.name+': '+v+'</title></circle>';
    if (v > 0) {
      var lineLabelY = yPos(v)-8;
      // 折線的數字跟同一個月長條的數字位置太靠近（容易疊在一起）就往外推開，推的方向依線是在長條上面還是下面決定
      if (barLabelYs[i] !== null && Math.abs(lineLabelY - barLabelYs[i]) < 16) {
        lineLabelY = lineLabelY <= barLabelYs[i] ? barLabelYs[i] - 16 : barLabelYs[i] + 16;
      }
      svg += plainText(xCenter(i), lineLabelY, v, lineColor);
    }
  });
  svg += '</svg>';
  var legend = '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;">'+
    '<div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--text-secondary);"><div style="width:11px;height:11px;border-radius:3px;background:'+barColor+';"></div>'+barSeries.name+'</div>'+
    '<div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--text-secondary);"><div style="width:11px;height:11px;border-radius:50%;background:'+lineColor+';"></div>'+lineSeries.name+'</div>'+
  '</div>';
  document.getElementById(containerId).innerHTML = svg + legend;
}

// 單位／Job Function 若narrowed到2個以上，兩張圖要分開顯示各自數據、不加總；
// 優先以單位分（若單位narrowed到多選），否則以 Job Function 分
function getTrendBreakdownField() {
  var buState = multiFilterState['tr-bu'];
  if (buState && isMultiFilterNarrowed('tr-bu') && buState.selected.size >= 2) return '單位';
  var jobState = multiFilterState['tr-job'];
  if (jobState && isMultiFilterNarrowed('tr-job') && jobState.selected.size >= 2) return 'Job Function';
  return null;
}
function getTrendGroups(data, field) {
  if (!field) return [{label:null, data:data}];
  var vals = [...new Set(data.map(function(d){return String(d[field]||'').trim();}))].filter(Boolean).sort();
  return vals.map(function(v){
    return {label:v, data: data.filter(function(d){return String(d[field]||'').trim()===v;})};
  });
}
function computeBreakdownSeries(groups, computeFn, weeks) {
  var out = [];
  groups.forEach(function(g){
    computeFn(g.data, weeks).forEach(function(s){
      out.push(makeTrendSeries(g.label ? (g.label+'－'+s.name) : s.name, s.records));
    });
  });
  return out;
}

// ---- 人選進度統計（樹狀圖，橫向）----
// 完全依「分類Result」工作表的「階段」「分類1」欄位動態分組計算，不再寫死在程式裡：
// 「階段」決定樹狀圖橫向由左到右有哪幾個節點（依工作表列出的先後順序）；
// 「分類2」目前沒有使用，之後如果要再細分可以再擴充。
var lastTrendData = [];

// 依「分類Result」工作表的「電訪聯繫」「電訪結案」「面試進度」「錄取結果」四欄，把每個 Result 分類到
// 「這個人選最遠曾經走到哪裡」的固定檢查點（邀約→電訪→面試→錄取），而不是只看「目前 Result 剛好落在哪一格」。
// 例如目前是「待面試」的人選，理所當然也算進電訪階段的「已聯繫上」——這樣才會跟真實的漏斗進度一致，
// 符合「待面試的人選要同時算進電訪已聯繫上、面試待面試、邀約」這個規則。
// 「分類Result」工作表：Result 欄位以外的其他欄位，都當作樹狀圖的階段欄位，依欄位順序（resultStageColumns）
// 動態組成一層一層的分支；欄名、選項文字、欄位數量完全不寫死，工作表以後想怎麼調整（改欄名、加欄、減欄、換選項文字）
// 前端都會自動跟著變，不用再改程式。
// 分支規則：同一組裡，只有「下一欄有填值」的 Result 才會繼續往下長一層、長成真正的分類節點；
// 下一欄是空白的 Result 不會再多長一層沒有意義的「尚未：X」節點——這些人數還是算在這個節點自己身上
// （節點本身的 resultValues／count 本來就涵蓋這一組全部的 Result，只是不會再往下細分而已）。
function buildDynamicProgressLevels(rows, colIdx) {
  if (colIdx >= resultStageColumns.length) return [];
  var col = resultStageColumns[colIdx];
  var groups = {}; var order = [];
  rows.forEach(function(rc){
    var raw = String((rc.stages && rc.stages[col]) || '').trim();
    var key = raw || ' BLANK ';
    if (!(key in groups)) { groups[key] = { label: raw || ('尚未：'+col), rows: [] }; order.push(key); }
    groups[key].rows.push(rc);
  });
  return order.map(function(key){
    var g = groups[key];
    var hasNextCol = colIdx + 1 < resultStageColumns.length;
    var nextCol = hasNextCol ? resultStageColumns[colIdx+1] : null;
    // 只挑「下一欄有填值」的 Result 繼續往下分類；下一欄空白的就留在這一層，不會多長一層沒有意義的「尚未：X」節點
    var rowsWithNext = hasNextCol ? g.rows.filter(function(rc){ return String((rc.stages && rc.stages[nextCol]) || '').trim(); }) : [];
    return {
      label: g.label,
      resultValues: g.rows.map(function(rc){ return rc.Result; }),
      children: rowsWithNext.length ? buildDynamicProgressLevels(rowsWithNext, colIdx+1) : []
    };
  });
}

// 每次 render 都重新建立，index 對應到目前畫面上每個節點的「標題＋篩選條件」，供點擊鑽取使用
var _progressTreeDrilldown = [];
function showProgressTreeDrilldown(idx) {
  var g = _progressTreeDrilldown[idx];
  if (!g) return;
  // 電訪／面試／錄取階段底下的分類卡片（進行中／已結案）帶有 resultValues：先列出這個分類裡各個 Result 的人數，
  // 點了某個 Result 卡片之後，下面才顯示只屬於那個 Result 的人選名單
  if (g.resultValues) {
    showResultBreakdownDrilldown(g.label, g.resultValues, lastTrendData);
  } else {
    showTrendDrilldown(g.label, lastTrendData.filter(g.test));
  }
}

var _resultBreakdownCounts = [];
var _resultBreakdownActiveIdx = -1;
function showResultBreakdownDrilldown(title, resultValues, data) {
  document.getElementById('trendDrilldownTitle').textContent = title;
  _resultBreakdownActiveIdx = -1;
  closeTrendDrilldownDetail();
  _resultBreakdownCounts = resultValues.map(function(rv){
    var records = data.filter(function(d){ return d.Result === rv; });
    return { result: rv, records: records };
  });
  renderResultBreakdownList();
  document.getElementById('trendDrilldownModal').style.display = 'flex';
}
// 重畫 Result 分類卡片清單：目前點開查看名單的那張卡片會用 mc-active 樣式標成不同顏色，方便對照右側現在顯示的是哪個狀態
function renderResultBreakdownList() {
  var totalN = _resultBreakdownCounts.reduce(function(a,c){ return a+c.records.length; }, 0);
  var listEl = document.getElementById('trendDrilldownList');
  listEl.innerHTML =
    '<div style="font-size:11px;color:var(--text-secondary);">共 '+totalN+' 人，點選下方 Result 查看名單</div>'+
    _resultBreakdownCounts.map(function(c, i){
      var isActive = i === _resultBreakdownActiveIdx;
      return '<div class="mini-card'+(isActive?' mc-active':'')+'" style="cursor:pointer;padding:10px 14px;" onclick="showResultBreakdownCandidates('+i+')">'+
        '<div style="display:flex;justify-content:space-between;align-items:center;">'+
          '<span style="font-size:13px;font-weight:600;">'+c.result+'</span>'+
          '<span style="font-size:13px;font-weight:700;color:var(--accent);">'+c.records.length+' 人</span>'+
        '</div>'+
      '</div>';
    }).join('')+
    '<div id="resultBreakdownCandList" style="margin-top:6px;display:flex;flex-direction:column;gap:8px;"></div>';
}
function showResultBreakdownCandidates(i) {
  _resultBreakdownActiveIdx = i;
  renderResultBreakdownList();
  closeTrendDrilldownDetail();
  var c = _resultBreakdownCounts[i];
  var listEl = document.getElementById('resultBreakdownCandList');
  if (!c || !listEl) return;
  listEl.innerHTML = c.records.length === 0 ? '<div class="empty" style="padding:16px 0;">目前無資料</div>' :
    c.records.map(function(d){
      return '<div class="mini-card cand-mini-card" style="cursor:pointer;" onclick="showCandidateDetailBeside('+d._row+', this)"><div class="mini-card-top"><div class="mini-card-name">'+(d.Name||'')+'</div><div class="mini-card-bu">'+(d['單位']||'')+'</div></div>'+
        '<div class="mini-card-pos">'+(d['Job Function']||'')+(d.Source?' · '+d.Source:'')+'</div>'+
        '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">目前狀態：'+(d.Result||'—')+'</div></div>';
    }).join('');
}

// 點某個人選卡片，在鑽取視窗右側顯示這位人選的完整資料（跟 Overview 點卡片後看到的欄位一樣，可以直接編輯、離開欄位自動存檔）；
// 用專屬的 cand-mini-card 類別（跟 Result 分類卡片的 mini-card 分開），避免清除人選卡片的選取狀態時不小心影響到 Result 卡片的顏色
function showCandidateDetailBeside(row, el) {
  var cand = allData.find(function(d){ return d._row === row; });
  if (!cand) { showToast('找不到這位人選的資料'); return; }
  document.querySelectorAll('.cand-mini-card').forEach(function(node){ node.classList.remove('mc-active'); });
  if (el) el.classList.add('mc-active');
  var panel = document.getElementById('trendDrilldownDetailPanel');
  if (!panel) return;
  panel.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">'+
      '<div class="modal-title" style="margin-bottom:0;font-size:15px;">'+(cand.Name||'人選資料')+'</div>'+
      '<span style="cursor:pointer;font-size:16px;color:var(--text-tertiary);" onclick="closeTrendDrilldownDetail()">✕</span>'+
    '</div>'+
    buildCandidateFieldsHtml(cand);
  panel.style.display = 'block';
  panel.querySelectorAll('textarea:not(.ta-scrollable):not(.ta-fixed)').forEach(autoGrowTextarea);
}
function closeTrendDrilldownDetail() {
  var panel = document.getElementById('trendDrilldownDetailPanel');
  if (!panel) return;
  panel.style.display = 'none';
  panel.innerHTML = '';
  document.querySelectorAll('.cand-mini-card').forEach(function(node){ node.classList.remove('mc-active'); });
}

// 樹狀圖裡淺到深的漸層色階，依實際欄位層數動態產生對應數量的漸層，
// 欄位數量不管有幾層都能自動配色，不用寫死剛好 4 種顏色
var PROGRESS_TREE_PALETTE = ['#EEF2FF','#C7D2FE','#A5B4FC','#818CF8','#6366F1','#4F46E5','#4338CA','#3730A3','#312E81'];
function buildProgressTreeGradStops(n) {
  var arr = [];
  for (var i = 0; i < n; i++) {
    var t = n <= 1 ? 0 : i/(n-1);
    var idx = Math.round(t*(PROGRESS_TREE_PALETTE.length-2));
    arr.push({ stops: [PROGRESS_TREE_PALETTE[idx], PROGRESS_TREE_PALETTE[Math.min(idx+1, PROGRESS_TREE_PALETTE.length-1)]], textColor: t < 0.5 ? '#1E1B4B' : '#fff' });
  }
  return arr;
}

function renderProgressTree(trendData) {
  var wrap = document.getElementById('progressTreeFlow');
  if (!wrap) return;
  _progressTreeDrilldown = [];

  if (!resultCategories.length || !resultStageColumns.length) {
    wrap.innerHTML = '<div class="empty" style="padding:20px 0;">「分類Result」工作表還沒有設定分類欄位，樹狀圖暫時無法顯示，請參考先前討論的分類方式填寫</div>';
    return;
  }

  // 「其他主管/近期已邀約」不算是真正走過招募流程，連邀約數都不計入、也不會出現在樹狀圖的階段分類上；
  // 「104已邀約未回覆」現在跟一般 Result 一樣正常參與統計（邀約數、階段分類都會算進去）。
  var EXCLUDED_FROM_INVITE = ['其他主管/近期已邀約'];
  trendData = trendData.filter(function(d){ return EXCLUDED_FROM_INVITE.indexOf(d.Result) < 0; });
  var visibleResultCategories = resultCategories.filter(function(rc){ return EXCLUDED_FROM_INVITE.indexOf(rc.Result) < 0; });

  // 「有沒有填邀約日」＝所有曾經邀約過的人選（不管後來有沒有往下一階段推進）；這是候選人自己的欄位，
  // 不是「分類Result」工作表的內容，所以邀約這個根節點維持固定，其餘每一層才是動態讀工作表欄位
  var invitedTest = function(d){ return !!(d.invite_date || d['invite date']); };

  function pushDrill(label, testFn, resultValues) {
    var idx = _progressTreeDrilldown.length;
    _progressTreeDrilldown.push({ label: label, test: testFn, resultValues: resultValues && resultValues.length ? resultValues : undefined });
    return idx;
  }
  function makeNode(label, testFn, resultValues, children) {
    var count = trendData.filter(testFn).length;
    var idx = pushDrill(label, testFn, resultValues);
    return { label: label, count: count, drillIdx: idx, children: children || [] };
  }
  // 把 buildDynamicProgressLevels 算出來的資料節點，轉成畫面用的節點（含人數統計、鑽取條件）
  function toRenderNode(dataNode) {
    var resultSet = dataNode.resultValues;
    var testFn = function(d){ return invitedTest(d) && resultSet.indexOf(d.Result) >= 0; };
    return makeNode(dataNode.label, testFn, resultSet, dataNode.children.map(toRenderNode));
  }

  var dynamicLevels = buildDynamicProgressLevels(visibleResultCategories, 0);
  var root = makeNode('邀約', invitedTest, undefined, dynamicLevels.map(toRenderNode));

  // 樹狀圖最上面的欄位標題直接從「分類Result」工作表的第一個階段欄位開始顯示
  var COL_LABELS = resultStageColumns;
  // 寬度改短（不是高度）；同時整體視覺重新設計：卡片加陰影、圓角，連接線改成弧線，
  // 轉換率箭頭統一深灰色，看起來更俐落好看
  var COL_W = 162, BOX_W = 120, BOX_H = 32, ROW_H = 40;
  var HEADER_BOX_Y = 6, HEADER_BOX_H = 36, HEADER_H = HEADER_BOX_Y + HEADER_BOX_H + 20;
  var leafCounter = 0, maxDepth = 0;
  // 根節點（邀約）維持在 depth 0，但畫面上這一欄不顯示，所以座標統一往左移一欄（depth-1），
  // 讓原本 depth 1（分類Result 第一個階段欄位）變成畫面最左邊、x=0 的那一欄
  function layout(node, depth) {
    maxDepth = Math.max(maxDepth, depth);
    node._x = (depth - 1) * COL_W;
    node._depth = depth;
    if (!node.children.length) {
      node._y = leafCounter * ROW_H + ROW_H / 2;
      leafCounter++;
    } else {
      node.children.forEach(function(c){ layout(c, depth + 1); });
      var ys = node.children.map(function(c){ return c._y; });
      node._y = (Math.min.apply(null, ys) + Math.max.apply(null, ys)) / 2;
    }
  }
  layout(root, 0);
  var canvasW = Math.max(0, maxDepth - 1) * COL_W + BOX_W + 20;
  var canvasH = HEADER_H + leafCounter * ROW_H + 14;

  // 最上面每一欄的人數，直接等於「下方同一欄所有方框人數的加總」，跟畫面上看到的完全一致
  var depthSums = [];
  (function collectDepthSums(node) {
    depthSums[node._depth] = (depthSums[node._depth] || 0) + node.count;
    node.children.forEach(collectDepthSums);
  })(root);

  // 狀態卡片本身用漸層底色，越後面的階段顏色越深，對比更清楚；漸層階數跟著實際欄位數量走
  var gradStops = buildProgressTreeGradStops(maxDepth + 1);
  var svgParts = ['<defs>'];
  svgParts.push('<filter id="ptShadow" x="-40%" y="-60%" width="180%" height="220%"><feDropShadow dx="0" dy="1.5" stdDeviation="2" flood-color="#000" flood-opacity="0.18"/></filter>');
  gradStops.forEach(function(g, i){
    svgParts.push('<linearGradient id="ptGrad'+i+'" x1="0%" y1="0%" x2="100%" y2="100%">'+
      '<stop offset="0%" stop-color="'+g.stops[0]+'"></stop>'+
      '<stop offset="100%" stop-color="'+g.stops[1]+'"></stop>'+
    '</linearGradient>');
  });
  svgParts.push('</defs>');
  for (var ci = 1; ci <= maxDepth; ci++) {
    var colX = (ci - 1) * COL_W;
    var colCx = colX + BOX_W / 2;
    var colCount = depthSums[ci] || 0;
    var accent = gradStops[Math.min(ci, gradStops.length - 1)].stops[1];
    svgParts.push(
      '<rect x="'+colX+'" y="'+HEADER_BOX_Y+'" width="'+BOX_W+'" height="'+HEADER_BOX_H+'" rx="9" filter="url(#ptShadow)" style="fill:var(--surface);"></rect>'+
      '<text x="'+colCx+'" y="'+(HEADER_BOX_Y+HEADER_BOX_H/2-6)+'" font-size="11.5" font-weight="700" text-anchor="middle" style="fill:var(--text-primary);">'+(COL_LABELS[ci-1]||'')+'</text>'+
      '<text x="'+colCx+'" y="'+(HEADER_BOX_Y+HEADER_BOX_H/2+15)+'" font-size="18" font-weight="700" text-anchor="middle" style="fill:'+accent+';">'+colCount+'<tspan font-size="11" font-weight="600" opacity="0.75">人</tspan></text>'
    );
    // 相鄰兩欄之間畫一個箭頭，顯示這兩階段之間的轉換率；不依數值變色，統一深灰色
    if (ci > 1) {
      var prevCount = depthSums[ci-1] || 0;
      var stepPct = prevCount > 0 ? Math.round(colCount/prevCount*1000)/10 : null;
      var pctColor = '#4B5563';
      var arrowX0 = colX - COL_W + BOX_W, arrowX1 = colX, arrowMidY = HEADER_BOX_Y + HEADER_BOX_H/2, tipW = 8, arrowHalfH = 7;
      var arrowPoints = arrowX0+','+(arrowMidY-arrowHalfH)+' '+(arrowX1-tipW)+','+(arrowMidY-arrowHalfH)+' '+arrowX1+','+arrowMidY+' '+(arrowX1-tipW)+','+(arrowMidY+arrowHalfH)+' '+arrowX0+','+(arrowMidY+arrowHalfH);
      svgParts.push('<polygon points="'+arrowPoints+'" style="fill:#EEF0F2;"></polygon>');
      svgParts.push('<text x="'+((arrowX0+arrowX1)/2)+'" y="'+(arrowMidY+5)+'" font-size="13" font-weight="700" text-anchor="middle" style="fill:'+pctColor+';">'+(stepPct===null?'—':stepPct+'%')+'</text>');
    }
  }
  function walk(node) {
    node.children.forEach(function(c){
      // 根節點（邀約）那一欄已經不顯示，所以從根節點出發的線也不畫，只畫看得到的欄位之間的連線；
      // 父節點右邊緣中點 → 子節點左邊緣中點，改用平滑弧線連起來，比直線更好看
      if (node._depth > 0) {
        var x1 = node._x+BOX_W, y1 = node._y+HEADER_H, x2 = c._x, y2 = c._y+HEADER_H, midX = (x1+x2)/2;
        svgParts.push('<path d="M'+x1+','+y1+' C'+midX+','+y1+' '+midX+','+y2+' '+x2+','+y2+'" style="fill:none;stroke:var(--border);stroke-width:1.6;stroke-linecap:round;"/>');
      }
      walk(c);
    });
  }
  walk(root);
  function drawNode(node) {
    if (node._depth === 0) { node.children.forEach(drawNode); return; } // 根節點（邀約）不畫方框
    var y = node._y + HEADER_H;
    var depthIdx = Math.min(node._depth, gradStops.length - 1);
    var fillUrl = 'url(#ptGrad'+depthIdx+')';
    var textColor = gradStops[depthIdx].textColor;
    var faded = node.count === 0 ? ' opacity="0.4"' : '';
    svgParts.push(
      '<g style="cursor:pointer;"'+faded+' onclick="showProgressTreeDrilldown('+node.drillIdx+')">'+
        '<rect x="'+node._x+'" y="'+(y-BOX_H/2)+'" width="'+BOX_W+'" height="'+BOX_H+'" rx="10" filter="url(#ptShadow)" style="fill:'+fillUrl+';"></rect>'+
        '<text x="'+(node._x+BOX_W/2)+'" y="'+(y+4)+'" font-size="12.5" font-weight="700" text-anchor="middle" style="fill:'+textColor+';">'+node.label+' <tspan font-weight="400" opacity="0.85">'+node.count+'人</tspan></text>'+
      '</g>'
    );
    node.children.forEach(drawNode);
  }
  drawNode(root);

  wrap.innerHTML = '<div style="overflow-x:auto;"><svg width="'+canvasW+'" height="'+canvasH+'" viewBox="0 0 '+canvasW+' '+canvasH+'">'+svgParts.join('')+'</svg></div>';
}

// 台灣國定假日（政府行政機關辦公日曆表公告的實際放假日，含連假、補假），逐年登錄，資料來源：行政院人事行政總處。
// 之後每年官方公布新年度日曆表後，只要在這裡加一個新的年度陣列即可，不用改任何計算邏輯。
var TW_HOLIDAYS = {
  '2024': ['01-01','02-08','02-09','02-10','02-11','02-12','02-13','02-14','02-28','04-04','04-05','04-06','04-07','06-08','06-09','06-10','09-17','10-10'],
  '2025': ['01-01','01-25','01-26','01-27','01-28','01-29','01-30','01-31','02-01','02-02','02-28','03-01','03-02','04-03','04-04','04-05','04-06','05-30','05-31','06-01','09-27','09-28','09-29','10-04','10-05','10-06','10-10','10-11','10-12','10-24','10-25','10-26','12-25'],
  '2026': ['01-01','02-14','02-15','02-16','02-17','02-18','02-19','02-20','02-21','02-22','02-27','02-28','03-01','04-03','04-04','04-05','04-06','05-01','05-02','05-03','06-19','06-20','06-21','09-25','09-26','09-27','09-28','10-09','10-10','10-11','10-24','10-25','10-26','12-25','12-26','12-27'],
  '2027': ['01-01','01-02','01-03','02-04','02-05','02-06','02-07','02-08','02-09','02-10','02-27','02-28','03-01','04-03','04-04','04-05','04-06','04-30','05-01','05-02','06-09','09-15','09-28','10-09','10-10','10-11','10-23','10-24','10-25','12-24','12-25','12-26']
};
function isTwHoliday(d) {
  var y = String(d.getFullYear());
  var mmdd = String(d.getMonth()+1).length<2 ? '0'+(d.getMonth()+1) : String(d.getMonth()+1);
  var dd = String(d.getDate()).length<2 ? '0'+d.getDate() : String(d.getDate());
  var list = TW_HOLIDAYS[y];
  return !!(list && list.indexOf(mmdd+'-'+dd) >= 0);
}

// 兩個日期之間相差幾個工作天（排除週六、週日、台灣國定假日），只算 fromDate（不含）到 toDate（含）之間的天數
function countWorkdaysBetween(fromDate, toDate) {
  var d1 = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  var d2 = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate());
  if (d2 <= d1) return 0;
  var count = 0;
  var cur = new Date(d1);
  cur.setDate(cur.getDate() + 1);
  while (cur <= d2) {
    var dow = cur.getDay();
    if (dow !== 0 && dow !== 6 && !isTwHoliday(cur)) count++;
    cur.setDate(cur.getDate() + 1);
  }
  return count;
}

// 進入下一階段平均天數：同一人前後兩個里程碑欄位（都有填值時）相減取「工作天」數再平均（排除週六日、台灣國定假日），樣本不足時顯示「—」
function renderStageConversionDays(trendData) {
  var wrap = document.getElementById('stageConversionDays');
  if (!wrap) return;
  var transitions = [
    { label:'邀約 → 排面試', from: function(d){ return d.invite_date || d['invite date']; }, to: function(d){ return d['Interview Scheduled']; } },
    { label:'面試 → 寄offer', from: function(d){ return d.Interview_date; }, to: function(d){ return d['Offer Date']; } }
  ];
  var rows = transitions.map(function(t){
    var diffs = [];
    trendData.forEach(function(d){
      var fromDate = parseDateTime(t.from(d));
      var toDate = parseDateTime(t.to(d));
      if (fromDate && toDate) {
        var days = countWorkdaysBetween(fromDate, toDate);
        if (days >= 0) diffs.push(days);
      }
    });
    var avg = diffs.length ? Math.round(diffs.reduce(function(a,b){ return a+b; }, 0) / diffs.length * 10) / 10 : null;
    return { label: t.label, avg: avg, n: diffs.length };
  });
  wrap.innerHTML = rows.map(function(r){
    return '<div class="metric" style="display:flex;align-items:center;justify-content:space-between;">'+
      '<div class="metric-label">'+r.label+'</div>'+
      '<div class="metric-val">'+(r.avg === null ? '—' : r.avg)+(r.avg !== null ? '<span style="font-size:13px;font-weight:500;color:var(--text-tertiary);margin-left:2px;">天</span>' : '')+'</div>'+
    '</div>';
  }).join('<div style="height:8px;"></div>');
}

function showTrendDrilldown(title, records) {
  document.getElementById('trendDrilldownTitle').textContent = title + '（共 '+records.length+' 人）';
  closeTrendDrilldownDetail();
  var listEl = document.getElementById('trendDrilldownList');
  listEl.innerHTML = records.length === 0 ? '<div class="empty" style="padding:16px 0;">目前無資料</div>' :
    records.map(function(d){
      return '<div class="mini-card cand-mini-card" style="cursor:pointer;" onclick="showCandidateDetailBeside('+d._row+', this)"><div class="mini-card-top"><div class="mini-card-name">'+(d.Name||'')+'</div><div class="mini-card-bu">'+(d['單位']||'')+'</div></div>'+
        '<div class="mini-card-pos">'+(d['Job Function']||'')+(d.Source?' · '+d.Source:'')+'</div>'+
        '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">目前狀態：'+(d.Result||'—')+'</div></div>';
    }).join('');
  document.getElementById('trendDrilldownModal').style.display = 'flex';
}
function closeTrendDrilldown() {
  document.getElementById('trendDrilldownModal').style.display = 'none';
  closeTrendDrilldownDetail();
  // 鑽取名單裡的人選資料是直接可編輯的（跟 Overview 一樣），關閉時重新整理各畫面，確保剛剛的修改有反映出來
  renderAll();
  if (currentTab === 'trends') renderTrends();
}

// 各單位 Headcount（缺額）長條圖：移到 Headcount 畫面最上面（取代原本的「各 Job Function 缺額總人數」卡片），
// 跟著 Headcount 畫面自己的單位／Job Function 篩選（hc-bu／hc-job）走，在 renderHeadcount() 裡呼叫
function renderTrendHcChart() {
  var el = document.getElementById('trendHcChart');
  if (!el) return;
  if (!hcRawData || !hcRawData.length) { el.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">尚無 Headcount 資料</div>'; return; }
  var divKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Division';}) || 'Division';
  var jobKey = Object.keys(hcRawData[0]).find(function(k){return k.trim()==='Job Function';}) || 'Job Function';
  var succKey = Object.keys(hcRawData[0]).find(function(k){return k.includes('Successor')||k.trim()==='遞補人員';}) || 'Successor';
  var counts = {};
  hcRawData.forEach(function(r){
    var div = String(r[divKey]||'').trim();
    if (!div) return;
    if (!multiFilterPass('hc-bu', div)) return;
    if (!multiFilterPassMulti('hc-job', r[jobKey])) return;
    var succ = String(r[succKey]||'').trim();
    if (succ) return; // 只算尚未遞補的缺額
    counts[div] = (counts[div]||0) + 1;
  });
  var arr = Object.keys(counts).map(function(k){return {label:k, count:counts[k]};}).sort(function(a,b){return b.count-a.count;});
  if (!arr.length) { el.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">目前無缺額資料</div>'; return; }
  var maxVal = Math.ceil(Math.max.apply(null, arr.map(function(a){return a.count;}))*1.2) || 1;
  drawChart('trendHcChart', 'bar', arr.map(function(a){return a.label;}), [{name:'缺額', data:arr.map(function(a){return a.count;})}], maxVal);
}

// 管理者版 Analysis／報表：依首頁選的「依單位查看／依職務查看」只顯示其中一種篩選；BP／Recruiter 版維持單位＋Job Function 雙篩選
function trendsBuJobPass(unitVal, jobVal) {
  if (isAdmin) {
    if (reportScopeMode === 'job') return multiFilterPassMulti('tr-job', jobVal);
    return multiFilterPass('tr-bu', unitVal);
  }
  return multiFilterPass('tr-bu', unitVal) && multiFilterPassMulti('tr-job', jobVal);
}

function renderTrends() {
  var trBuGroupEls = ['trBuGroup','trBuDivider'].map(function(id){ return document.getElementById(id); });
  var trJobGroupEls = ['trJobGroup','trJobDivider'].map(function(id){ return document.getElementById(id); });
  if (isAdmin) {
    var trScopeIsJob = reportScopeMode === 'job';
    trBuGroupEls.forEach(function(el){ if (el) el.style.display = trScopeIsJob ? 'none' : ''; });
    trJobGroupEls.forEach(function(el){ if (el) el.style.display = trScopeIsJob ? '' : 'none'; });
    if (trScopeIsJob) {
      renderMultiFilterDropdown('trJobBar', 'tr-job', buildMultiValueOptions(allData, function(d){return d['Job Function'];}), 'Job Function');
    } else {
      renderMultiFilterDropdown('trBuBar', 'tr-bu', getUnitOptions(), '單位');
    }
  } else {
    trBuGroupEls.forEach(function(el){ if (el) el.style.display = ''; });
    trJobGroupEls.forEach(function(el){ if (el) el.style.display = ''; });
    var trBuOptions = getUnitOptions();
    renderMultiFilterDropdown('trBuBar', 'tr-bu', trBuOptions, '單位');
    var trJobOptions = jobFunctionOptionsForBuFilter('tr-bu', allData);
    renderMultiFilterDropdown('trJobBar', 'tr-job', trJobOptions, 'Job Function');
  }
  renderMultiFilterDropdown('trResultBar', 'tr-result', getResultOptions(), '目前狀態');

  var trendData = allData.filter(function(d){
    return trendsBuJobPass(d['單位'], d['Job Function']) &&
           multiFilterPass('tr-result', d.Result) &&
           dateFilterPass('trends', d);
  });
  lastTrendData = trendData;

  // ---- 人選進度統計（橫向樹狀圖，依「分類Result」工作表動態產生；階段轉換率的數據已合併呈現在樹狀圖最上面的欄位標題）----
  renderProgressTree(trendData);

  // ---- 各階段平均天數（沿用上方相同的單位/職務別/目前狀態篩選）----
  renderStageConversionDays(trendData);

  // ---- 每月 Headcount & Onboard（最近 6 個月）：Headcount 固定長條、Onboard 固定折線 ----
  var monthly = computeMonthlyHeadcountOnboard();
  var monthlyMax = 1;
  monthly.series.forEach(function(s){ s.data.forEach(function(v){ if(v>monthlyMax) monthlyMax=v; }); });
  monthlyMax = Math.ceil(monthlyMax*1.2);
  drawComboBarLineChart('trendMonthlyChart', monthly.labels, monthly.series[0], monthly.series[1], monthlyMax);
}

// ===== 資料維護 =====
// ===== 資料維護 =====
var maintainSheet = 'Candidate Records';
var maintainHeaders = {};
var maintainBU = 'all';
// candFilterBU/Job/Result 已改用 multiFilterState（cand-bu / cand-job / cand-result）
// salaryBU/salaryJob 已改用 multiFilterState（salary-bu / salary-job）

// 備用清單：只有在「分類Result」工作表讀不到（或欄位是空的）時才會用到，內容需跟「分類Result」工作表的
// 「Result」欄位保持一致（2026/07 對齊，共19項），避免備援清單跟正式分類對不起來
var FALLBACK_RESULT_OPTIONS = ['104已邀約未回覆','已致電未接','其他主管/近期已邀約','人選婉拒電訪','已關閉履歷','不建議邀約','待確認/暫緩','排電訪','待電訪','確認主管面試意願','排面試','待面試','已面試，排複試','確認主管錄取意願','確認人選錄取意願','錄取','未錄取','婉拒 Offer','婉拒面試'];

// Result 選項一律以 Google 試算表 Candidate Records 的「Result」欄位資料驗證規則為主，若讀不到才用備用清單
// ============================================================
// ===== 通用多選篩選元件（全站篩選都共用：可複選、有全選／取消全選）=====
// ============================================================
var multiFilterState = {}; // { filterId: { selected:Set, known:Set } }
var MULTI_FILTER_RERENDER = {}; // filterId -> 對應要重新渲染的畫面函式

function registerMultiFilterRerender(filterId, fn) {
  MULTI_FILTER_RERENDER[filterId] = fn;
}

function ensureMultiFilterState(filterId, options) {
  if (!multiFilterState[filterId]) {
    multiFilterState[filterId] = { selected: new Set(options), known: new Set(options) };
  } else {
    var state = multiFilterState[filterId];
    var optionSet = new Set(options);
    // 新出現的選項預設打勾（顯示），不會因為新增了選項就突然被濾掉
    options.forEach(function(o){
      if (!state.known.has(o)) { state.known.add(o); state.selected.add(o); }
    });
    // 消失的選項（該分類已經沒有任何資料）從清單移除，避免篩選卡住
    state.known.forEach(function(o){
      if (!optionSet.has(o)) { state.known.delete(o); state.selected.delete(o); }
    });
  }
  return multiFilterState[filterId];
}

// 判斷某筆資料的欄位值是否通過篩選；全選狀態下（包含尚未初始化）一律通過，含空白值
function multiFilterPass(filterId, rawValue) {
  var state = multiFilterState[filterId];
  if (!state) return true;
  if (state.selected.size >= state.known.size) return true;
  if (state.selected.size === 0) return true; // 這個維度全部取消勾選時，視為「不篩選這個欄位」，不要連帶擋掉其他篩選條件
  return state.selected.has(String(rawValue||'').trim());
}

// Inviter 欄位可能存多人（用「、」分隔），篩選時只要其中一位符合勾選條件就算通過
function multiFilterPassMulti(filterId, rawValue) {
  var state = multiFilterState[filterId];
  if (!state) return true;
  if (state.selected.size >= state.known.size) return true;
  if (state.selected.size === 0) return true; // 同上：全部取消勾選視為不篩選，不擋其他條件
  var parts = String(rawValue||'').split('、').map(function(s){return s.trim();}).filter(Boolean);
  return parts.some(function(p){ return state.selected.has(p); });
}

function renderMultiFilterBar(containerId, filterId, options) {
  var el = document.getElementById(containerId);
  if (!el) return;
  var state = ensureMultiFilterState(filterId, options);
  var allSelected = state.selected.size >= state.known.size;
  var html = '<button class="filter-selectall-btn" onclick="toggleMultiFilterAll(\''+filterId+'\')">'+(allSelected?'取消全選':'全選')+'</button>';
  html += options.map(function(o){
    var active = state.selected.has(o);
    return '<button class="pos-btn'+(active?' active':'')+'" data-val="'+String(o).replace(/"/g,'&quot;')+'" onclick="toggleMultiFilterOption(\''+filterId+'\',this.getAttribute(\'data-val\'))">'+o+'</button>';
  }).join('');
  el.innerHTML = html;
}

// 下拉式多選（給選項較多的篩選用，例如「目前狀態」，避免按鈕排一長排）
var msDropdownOpenState = {};

function toggleMsDropdownPanel(containerId) {
  msDropdownOpenState[containerId] = !msDropdownOpenState[containerId];
  var panel = document.getElementById(containerId+'-panel');
  if (panel) panel.style.display = msDropdownOpenState[containerId] ? 'block' : 'none';
  setHcScrollWrapExpanded(containerId, msDropdownOpenState[containerId]);
}

// Headcount 表格／新增列的欄位（例如 Location、Job Function）用「打勾＋可新增選項」下拉選單時，
// 選單本身是絕對定位的浮動面板，但外層表格為了讓寬表格可以左右捲動而設定了 overflow-x:auto，
// 這會連帶讓瀏覽器把還沒設定的 overflow-y 當成 auto，導致下面沒捲到的選項被裁切、看不到、點不到。
// 所以下拉選單打開時，暫時把最近的 .hc-scroll-wrap 祖先容器改成 overflow:visible，讓選單完整顯示；
// 收起時再改回 overflow-x:auto，不影響表格原本可以左右捲動的功能。
function setHcScrollWrapExpanded(containerId, expand) {
  var el = document.getElementById(containerId);
  if (!el) return;
  var wrap = el.closest('.hc-scroll-wrap');
  if (!wrap) return;
  if (expand) {
    wrap.style.overflow = 'visible';
  } else {
    wrap.style.overflow = '';
    wrap.style.overflowX = 'auto';
  }
}

function renderMultiFilterDropdown(containerId, filterId, options, labelPrefix) {
  var el = document.getElementById(containerId);
  if (!el) return;
  var state = ensureMultiFilterState(filterId, options);
  var allSelected = state.selected.size >= state.known.size;
  var summary = allSelected ? '全部' : (state.selected.size === 0 ? '未選擇' : state.selected.size + ' 項');
  var isOpen = !!msDropdownOpenState[containerId];

  var optionsHtml = options.map(function(o){
    var checked = state.selected.has(o);
    var oSafe = String(o).replace(/"/g,'&quot;');
    return '<label class="ms-dropdown-option"><input type="checkbox" '+(checked?'checked':'')+' data-val="'+oSafe+'" onchange="toggleMultiFilterOption(\''+filterId+'\',this.getAttribute(\'data-val\'))"> '+o+'</label>';
  }).join('');

  el.className = 'ms-dropdown';
  el.innerHTML =
    '<button type="button" class="ms-dropdown-toggle" onclick="toggleMsDropdownPanel(\''+containerId+'\')">'+labelPrefix+'：'+summary+' <span class="ms-dropdown-caret">▾</span></button>'+
    '<div class="ms-dropdown-panel" id="'+containerId+'-panel" style="display:'+(isOpen?'block':'none')+';">'+
      '<button type="button" class="filter-selectall-btn" style="display:block;width:100%;text-align:left;margin-bottom:6px;" onclick="toggleMultiFilterAll(\''+filterId+'\')">'+(allSelected?'取消全選':'全選')+'</button>'+
      optionsHtml+
    '</div>';
}

document.addEventListener('click', function(e){
  // 用 composedPath() 取得事件「原始」傳遞路徑：即使點擊當下的 handler
  // 把該節點的 innerHTML 整個重繪、讓原本被點的節點從 DOM 上被移除，
  // 這個路徑仍然正確，不會像 e.target.closest() 那樣因為節點已被移除
  // 而找不到父層、誤判成「點在下拉選單外面」導致選單被瞬間關閉。
  var path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  var clickedInsideDropdown = path.some(function(node){
    return node.classList && node.classList.contains('ms-dropdown');
  });
  if (!clickedInsideDropdown) {
    Object.keys(msDropdownOpenState).forEach(function(id){
      if (msDropdownOpenState[id]) {
        msDropdownOpenState[id] = false;
        var panel = document.getElementById(id+'-panel');
        if (panel) panel.style.display = 'none';
        setHcScrollWrapExpanded(id, false);
      }
    });
  }
});

function toggleMultiFilterOption(filterId, val) {
  var state = multiFilterState[filterId];
  if (!state) return;
  if (state.selected.has(val)) state.selected.delete(val); else state.selected.add(val);
  var fn = MULTI_FILTER_RERENDER[filterId];
  if (fn) fn();
}

function toggleMultiFilterAll(filterId) {
  var state = multiFilterState[filterId];
  if (!state) return;
  var allSelected = state.selected.size >= state.known.size;
  if (allSelected) state.selected.clear();
  else state.known.forEach(function(o){ state.selected.add(o); });
  var fn = MULTI_FILTER_RERENDER[filterId];
  if (fn) fn();
}

// Result 選項嚴格只來自「分類Result」工作表的「Result」欄位（找不到工作表時才退回 FALLBACK_RESULT_OPTIONS）。
// 不再額外把資料裡實際出現過、但不在清單中的舊值加進選項——這樣所有畫面的 Result 選項才會跟工作表完全一致。
// 個別人選若剛好是這種不在清單內的舊值，該筆資料自己的編輯欄位仍會正常顯示與保留（buildDropdownSelectInput
// 內建了「目前值不在選項裡就補插一個」的保險機制），只是不會出現在共用的下拉選單／篩選清單裡。
function getResultOptions() {
  return (resultOptions && resultOptions.length) ? resultOptions.slice() : FALLBACK_RESULT_OPTIONS.slice();
}

// 單位選項：所有畫面統一改抓「Unit HR Mapping」工作表的「單位」欄位（跟身分選擇畫面、權限管理是同一份設定），
// 不再用 Candidate Records 裡實際出現過的單位——這樣單位清單才會跟公司實際的單位設定一致，即使還沒有任何人選用過某個單位也看得到。
// unitHrMappingData 一開始進畫面（身分選擇畫面）就會抓好，所以所有畫面都能用。
// 一般 HR 身分（非管理者）：只列出這位 HR 自己負責的單位（跟 applyCoreData 篩選人選資料的規則一致）；管理者不受限制、看全部單位。
function getUnitOptions() {
  var opts = [...new Set(unitHrMappingData.map(function(m){ return String(m['單位']||'').trim(); }))].filter(Boolean);
  if (!isAdmin && currentHRUnits) {
    opts = opts.filter(function(u){ return currentHRUnits.indexOf(u) >= 0; });
  }
  return opts.sort();
}

// 單位分類選項（來源：Unit HR Mapping 工作表的「單位分類」欄位），只給管理者版的 Analysis／報表 篩選使用
function getUnitCategoryOptions() {
  return [...new Set(unitHrMappingData.map(function(m){ return String(m['單位分類']||'').trim(); }))].filter(Boolean).sort();
}

// 找出某個單位對應的分類（一個單位理論上只會對應一個分類，但保險起見回傳陣列）
function getCategoriesForUnit(u) {
  var cats = [];
  unitHrMappingData.forEach(function(rec){
    if (String(rec['單位']||'').trim() === u) {
      var c = String(rec['單位分類']||'').trim();
      if (c && cats.indexOf(c) < 0) cats.push(c);
    }
  });
  return cats;
}

// 依「單位分類」篩選：先把資料列的單位值（可能用「、」分隔多個單位）轉成對應分類，
// 只要有一個分類落在勾選範圍內就算通過
function multiFilterPassCategory(filterId, rawUnitValue) {
  var state = multiFilterState[filterId];
  if (!state) return true;
  if (state.selected.size >= state.known.size) return true;
  if (state.selected.size === 0) return true;
  var units = String(rawUnitValue||'').split('、').map(function(s){ return s.trim(); }).filter(Boolean);
  var cats = [];
  units.forEach(function(u){
    getCategoriesForUnit(u).forEach(function(c){ if (cats.indexOf(c) < 0) cats.push(c); });
  });
  return cats.some(function(c){ return state.selected.has(c); });
}

// 資料維護畫面專用：編輯人選資料時的 Result 下拉選單。
// 統一改用跟篩選欄一樣的 getResultOptions()（來源是「分類Result」工作表），
// 這樣即使某個 Result 分類目前還沒有任何人選用過，也一樣能被選到，不會漏選項。
function getActualResultOptions() {
  return getResultOptions();
}

// 104_Position 選項：優先用試算表的資料驗證清單（可能列出還沒被用過的職缺），
// 同時保險加入實際資料裡出現過的值，確保兩邊都不會漏
function getPositionOptions() {
  var base = positionOptions && positionOptions.length ? positionOptions.slice() : [];
  var actualValues = [...new Set(allData.map(function(d){ return String(d['104_Position']||'').trim(); }))].filter(Boolean);
  actualValues.forEach(function(v){ if (base.indexOf(v) < 0) base.push(v); });
  return base;
}

// Source 選項：優先用試算表 Source 欄位的資料驗證清單（如果有設定的話），
// 同時保險加入實際資料裡出現過的值（Source 可能複選、用「、」分隔），確保兩邊都不會漏。
// 如果試算表完全沒設定資料驗證，就會跟改版前一樣，單純顯示目前資料裡實際出現過的值。
function getSourceOptions() {
  var base = sourceOptions && sourceOptions.length ? sourceOptions.slice() : [];
  var actualValues = [...new Set(allData.flatMap(function(d){ return String(d.Source||'').split('、').map(function(s){ return s.trim(); }); }))].filter(Boolean);
  actualValues.forEach(function(v){ if (base.indexOf(v) < 0) base.push(v); });
  return base;
}

// Headcount Records 各欄位的下拉選單選項（來自試算表的資料驗證規則，fetchData 時載入）
var headcountDropdownData = {};
function rebuildHeadcountDropdowns() {
  var map = {};
  Object.keys(headcountDropdownData).forEach(function(field){
    map[field] = function(){ return headcountDropdownData[field] || []; };
  });
  // Job Function／Location 一律當成「可新增的單選下拉選單」：不管試算表欄位本身有沒有設資料驗證規則，
  // 選項都用「目前資料裡實際出現過的值」＋（若有的話）試算表的資料驗證選項，選單裡沒有的話也可以直接手動輸入新增一個。
  function buildCreatableFieldOptions(fieldName) {
    var fromSheet = headcountDropdownData[fieldName] || [];
    var keyNow = (hcRawData.length ? Object.keys(hcRawData[0]).find(function(k){return k.trim()===fieldName;}) : null) || fieldName;
    var fromData = [...new Set(hcRawData.map(function(r){ return String(r[keyNow]||'').trim(); }))].filter(Boolean);
    return [...new Set(fromSheet.concat(fromData))].sort();
  }
  map['Job Function'] = function(){ return buildCreatableFieldOptions('Job Function'); };
  map['Location'] = function(){ return buildCreatableFieldOptions('Location'); };
  // 開缺理由改成嚴格單選：選項只來自「特定欄位選項」工作表的「開缺理由」欄位，不能自己新增
  map['開缺理由'] = function(){ return hcReasonOptions.slice(); };
  MAINTAIN_DROPDOWNS['Headcount Records'] = map;
}

// Market Salary Records「產業」欄位：選項只來自「特定欄位選項」工作表的「產業」欄位，嚴格單選、不能自己新增。
function rebuildSalaryDropdowns() {
  MAINTAIN_DROPDOWNS['Market Salary Records'] = {
    '產業': function(){ return salaryIndustryOptions.slice(); }
  };
}

// 哪些欄位是下拉選單
var MAINTAIN_DROPDOWNS = {
  'Candidate Records': {
    '單位': function(){ return getUnitOptions(); },
    // Job Function 可能多選（用「、」分隔存多個值），選項要拆開顯示，不要把整串「A、B、C」當成一個選項（比照下面 Source 的做法）
    'Job Function': function(){ return buildMultiValueOptions(allData, function(d){return d['Job Function'];}); },
    '104_Position': function(){ return getPositionOptions(); },
    'Source': function(){ return getSourceOptions(); },
    // Inviter：選項改抓 Manager Information 工作表的 Name 欄位（不是只抓歷史上打過的值），
    // 且只顯示跟這筆人選同單位的人（單位可能複選，符合其中一個單位即算）；
    // 如果目前還不知道單位（例如新增人選表單一開始還沒選單位）或該單位在 Manager Information 裡查不到人，
    // 就先列出全部人，避免選單被篩到空的、反而選不到人。
    'Inviter': function(unit){
      var units = splitMultiValue(unit);
      // 非管理者、且這個 HR 身分有限定負責單位時，Inviter 名單一律只能在自己負責的單位範圍內
      // （不管有沒有先選了「單位」），避免看到其他單位的主管
      if (!isAdmin && currentHRUnits && currentHRUnits.length) {
        units = units.length ? units.filter(function(u){ return currentHRUnits.indexOf(u) >= 0; }) : currentHRUnits.slice();
      }
      var pool = managerInfoData;
      if (units.length) {
        var filtered = managerInfoData.filter(function(m){ return units.indexOf(String(m.BU||'').trim()) >= 0; });
        if (filtered.length) pool = filtered;
      }
      var names = pool.map(function(m){return String(m.Name||'').trim();});
      // 各單位負責的 HR 自己也可能是邀約人（Inviter），比照 Unit HR Mapping 工作表的「負責HR」欄位一併加入選項
      var mappingRows = units.length
        ? unitHrMappingData.filter(function(rec){ return units.indexOf(String(rec['單位']||'').trim()) >= 0; })
        : unitHrMappingData;
      var hrNames = mappingRows.reduce(function(acc, rec){ return acc.concat(splitMultiValue(rec['負責HR'])); }, []);
      names = names.concat(hrNames);
      return [...new Set(names)].filter(Boolean).sort();
    },
    // 面試主管：跟 Inviter 一樣可能不只一位，但選項直接抓 Manager Information 工作表的 Name 欄位（而非只抓已經用過的值）
    '面試主管': function(){ return [...new Set(managerInfoData.map(function(m){return String(m.Name||'').trim();}))].filter(Boolean).sort(); },
    'Result': function(){ return getActualResultOptions(); },
    '性別': function(){ return [...new Set(allData.map(function(d){return String(d['性別']||'').trim();}))].filter(Boolean).sort(); },
    // 最高學歷：選項抓 Candidate Records 工作表「最高學歷」欄位目前有出現過的值；
    // 用 allDataFull（完整、未依單位過濾的名單）而不是 allData，這樣不管是哪個 HR 身分，
    // 選到的都是整張工作表該欄位的完整選項，不會因為單位權限而少選項。
    '最高學歷': function(){
      var pool = (allDataFull && allDataFull.length) ? allDataFull : allData;
      return [...new Set(pool.map(function(d){return String(d['最高學歷']||'').trim();}))].filter(Boolean).sort();
    },
    // 負責HR：選項對照「HR Directory」工作表（權限管理裡設定的 HR 名冊），而不是抓歷史上打過的值，
    // 避免打字不一致或人員異動後名單對不起來；舊資料裡已經填過、但目前不在名冊裡的名字，畫面上仍會顯示並保留勾選。
    '負責HR': function(){ return hrDirectoryData.map(function(h){return String(h['HR姓名']||'').trim();}).filter(Boolean).sort(); },
    '婉拒理由': function(){ return declineReasonOptions.slice(); },
    '是否邀約': function(){
      var base = ['是','否'];
      var actual = [...new Set(allData.map(function(d){return String(d['是否邀約']||'').trim();}))].filter(Boolean);
      actual.forEach(function(v){ if (base.indexOf(v) < 0) base.push(v); });
      return base;
    }
  },
  'Headcount Records': {}
};

// 負責HR：因為目前沒有登入機制，改用瀏覽器 localStorage 記住「這台瀏覽器最近一次填寫的負責HR」，
// 讓同一位 HR 只要打過一次名字，之後新增人選時就會自動帶入，不用每次重打
var LAST_HR_STORAGE_KEY = 'wt_recruitment_last_hr';
function getLastUsedHR() {
  try { return localStorage.getItem(LAST_HR_STORAGE_KEY) || ''; } catch(e) { return ''; }
}
function saveLastUsedHR(name) {
  try { if (name) localStorage.setItem(LAST_HR_STORAGE_KEY, name); } catch(e) {}
}

var MAINTAIN_DATE_FIELDS = ['invite_date','invite date','Phone Interview_date','Interview_date','Phone Interview Scheduled','Interview Scheduled','Result Update_date','Memo Update_date','Update_date','Update date','Onboard date','Offer Date','Hired date'];
var MAINTAIN_DATEONLY_FIELDS = ['invite_date','invite date','Phone Interview Scheduled','Interview Scheduled','Result Update_date','Memo Update_date','Update_date','Update date','Onboard date','Offer Date','Requisition Date','開缺日','Hired date'];
var SCHEDULED_DATE_FIELD_MAP = {
  'Phone Interview_date': 'Phone Interview Scheduled',
  'Interview_date': 'Interview Scheduled'
};

// 判斷一個字串看起來像不像日期（要有 yyyy/mm/dd 或 mm/dd 這種數字＋分隔符號的樣式），
// 跟 normalizeDateForSave 用的日期偵測邏輯一致；打了「取消」之類的純文字會回傳 false。
function looksLikeDateStr(val) {
  var s = String(val||'').trim();
  if (!s) return false;
  return /(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/.test(s);
}

// 將使用者輸入的日期字串正規化為儲存格式；輸入僅「6/30」時自動補上今年年份
function normalizeDateForSave(field, raw) {
  raw = String(raw||'').trim();
  if (!raw) return raw;
  var isDateOnly = MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0;
  var isDateTime = MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 && !isDateOnly;
  var now = new Date();
  if (isDateOnly) return fmtDateOnly(raw);
  if (isDateTime) {
    if (raw.includes('整天')) {
      var dmAD = raw.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/);
      if (dmAD) {
        var yrAD = dmAD[1] ? dmAD[1] : now.getFullYear();
        return yrAD+'/'+String(parseInt(dmAD[2])).padStart(2,'0')+'/'+String(parseInt(dmAD[3])).padStart(2,'0')+'整天';
      }
      return raw;
    }
    var periodMatch = raw.match(/(上午|中午|下午)/);
    var dm = raw.match(/(\d{4})?[\/\-]?(\d{1,2})[\/\-](\d{1,2})/);
    if (periodMatch && dm) {
      var yr = dm[1] ? dm[1] : now.getFullYear();
      return yr+'/'+String(parseInt(dm[2])).padStart(2,'0')+'/'+String(parseInt(dm[3])).padStart(2,'0')+' '+periodMatch[1];
    }
    var rangeMatch = raw.match(/(\d{1,2}):(\d{2})\s*[~\-–到至]\s*(\d{1,2}):(\d{2})/);
    if (rangeMatch) {
      var timeRangeStr = String(parseInt(rangeMatch[1])).padStart(2,'0')+':'+rangeMatch[2]+'~'+String(parseInt(rangeMatch[3])).padStart(2,'0')+':'+rangeMatch[4];
      if (dm) {
        var yrRR = dm[1] ? dm[1] : now.getFullYear();
        return yrRR+'/'+String(parseInt(dm[2])).padStart(2,'0')+'/'+String(parseInt(dm[3])).padStart(2,'0')+' '+timeRangeStr;
      }
      return timeRangeStr;
    }
    var tm = raw.match(/(\d{1,2}):(\d{2})/);
    if (dm && tm) {
      var yr2 = dm[1] ? dm[1] : now.getFullYear();
      return yr2+'/'+String(parseInt(dm[2])).padStart(2,'0')+'/'+String(parseInt(dm[3])).padStart(2,'0')+' '+String(parseInt(tm[1])).padStart(2,'0')+':'+tm[2];
    }
    if (dm) {
      var yr3 = dm[1] ? dm[1] : now.getFullYear();
      return yr3+'/'+String(parseInt(dm[2])).padStart(2,'0')+'/'+String(parseInt(dm[3])).padStart(2,'0');
    }
  }
  return raw;
}

function fmtDateOnly(s) {
  if (!s) return '';
  var raw = String(s).trim();
  var now = new Date();
  // 完整年/月/日
  var full = raw.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (full) return full[1]+'/'+String(parseInt(full[2])).padStart(2,'0')+'/'+String(parseInt(full[3])).padStart(2,'0');
  // 只有月/日，自動帶入今年
  var md = raw.match(/^(\d{1,2})[\/\-](\d{1,2})$/);
  if (md) return now.getFullYear()+'/'+String(parseInt(md[1])).padStart(2,'0')+'/'+String(parseInt(md[2])).padStart(2,'0');
  // 只有日，自動帶入今年今月
  var dOnly = raw.match(/^(\d{1,2})$/);
  if (dOnly) return now.getFullYear()+'/'+String(now.getMonth()+1).padStart(2,'0')+'/'+String(parseInt(dOnly[1])).padStart(2,'0');
  var d = new Date(raw);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2000) {
    return d.getFullYear()+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0');
  }
  return raw;
}

// 資料維護畫面專用：時間欄位一律統一顯示成 YYYY/MM/DD HH:MM，不保留「整天／上午／中午／下午／時間區間」等原始文字。
// 換算規則跟系統排序邏輯（parseDateTime）一致：上午→08:00、中午→12:00、下午→13:00、整天／看不出時間→00:00
function fmtDateTimeStrict(s) {
  if (!s) return '';
  var d = parseDateTime(s);
  if (!d) return String(s).trim();
  return d.getFullYear()+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
}

async function switchMaintainSheet(sheetName, el) {
  maintainSheet = sheetName;
  maintainBU = 'all';
  document.querySelectorAll('#view-maintain .tab-bar .tab').forEach(function(t){t.classList.remove('active');});
  el.classList.add('active');
  document.getElementById('maintainCandidateView').style.display = sheetName==='Candidate Records' ? '' : 'none';
  document.getElementById('maintainHcView').style.display = sheetName!=='Candidate Records' ? '' : 'none';
  if (sheetName === 'Candidate Records') { ensureNewCandidateFieldsRendered(); renderCandQuery(); }
  else { await ensureResourceLoaded('headcount'); renderMaintain(); }
}

function getMaintainRecords(sheetName) {
  if (sheetName === 'Candidate Records') return allData;
  if (sheetName === 'Headcount Records') return hcRawData;
  if (sheetName === 'Market Salary Records') return salaryData;
  return [];
}

// ---- Candidate Records 查詢卡 ----
function findResumeCodeKey(rec) {
  return Object.keys(rec).find(function(k){return k.includes('履歷代碼');}) || '履歷代碼';
}

function isMultiFilterNarrowed(filterId) {
  var state = multiFilterState[filterId];
  if (!state) return false;
  return state.selected.size < state.known.size;
}

// 若目前正有資料維護的欄位在編輯中（游標還focus在某個儲存格），就先不要重新整個畫面重繪，
// 避免打到一半的內容被蓋掉、儲存格也跟著改變長寬。等使用者點開/離開該欄位後，下一次觸發時會照常重繪。
function isMaintainCellFocused(sheetName) {
  var ae = document.activeElement;
  if (!ae || !ae.getAttribute || !ae.hasAttribute('data-row')) return false;
  return sheetName ? ae.getAttribute('data-sheet') === sheetName : true;
}

// 支援一次打多個名字或履歷代碼查詢（用空白、逗號、頓號分隔），只要符合其中一個就算通過，方便一次查好幾位人選
function splitSearchTerms(search) {
  return String(search||'').split(/[\s,，、]+/).map(function(s){return s.trim().toLowerCase();}).filter(Boolean);
}
function matchesAnySearchTerm(text, terms) {
  var t = String(text||'').toLowerCase();
  return terms.some(function(term){ return t.includes(term); });
}

function renderCandQuery() {
  if (isMaintainCellFocused('Candidate Records')) return;
  renderSearchAllCandidatesResults(); // 跨單位搜尋結果（若目前有開啟）跟著搜尋框內容一起更新
  var search = (document.getElementById('candQuerySearch').value || '').trim().toLowerCase();
  var searchTerms = splitSearchTerms(search);
  var container = document.getElementById('candQueryResults');
  var hasDateFilter = dateFilterState.candidateMaintenance &&
    (dateFilterState.candidateMaintenance.start || dateFilterState.candidateMaintenance.end);

  var candBuOptions = getUnitOptions();
  renderMultiFilterBar('candBuBar', 'cand-bu', candBuOptions);
  var candJobOptions = jobFunctionOptionsForBuFilter('cand-bu', allData);
  renderMultiFilterBar('candJobBar', 'cand-job', candJobOptions);
  renderMultiFilterDropdown('candResultBar', 'cand-result', getActualResultOptions(), '目前狀態');
  var candInviterOptions = [...new Set(allData.flatMap(function(d){return String(d.Inviter||'').split('、').map(function(s){return s.trim();});}))].filter(Boolean).sort();
  renderMultiFilterDropdown('candInviterBar', 'cand-inviter', candInviterOptions, 'Inviter');
  // 104_Position：選項是目前人選資料裡實際出現過的值（可能複選，用「、」分隔，這裡拆開成單一選項）
  // 跟試算表欄位上的篩選一樣：選項就是 Candidate Records「104_Position」欄位裡實際有的值（複選的拆成單一選項）
  renderMultiFilterDropdown('candPositionBar', 'cand-position', buildMultiValueOptions(allData, function(d){ return d['104_Position']; }), '104_Position');

  // 單位／Job Function／目前狀態／Inviter／104_Position 這五個屬於「篩選瀏覽」用途，才需要自動帶入本週；
  // 搜尋框（姓名／履歷代碼）屬於「找特定的人」，不管有沒有narrow這四項，都不套用時間篩選，避免篩不到人
  var hasOtherFilter = isMultiFilterNarrowed('cand-bu') || isMultiFilterNarrowed('cand-job') || isMultiFilterNarrowed('cand-result') || isMultiFilterNarrowed('cand-inviter') || isMultiFilterNarrowed('cand-position');

  if (!searchTerms.length && !hasOtherFilter && !hasDateFilter) {
    container.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">請輸入姓名或履歷代碼查詢，或使用上方篩選條件顯示人選</div>';
    return;
  }

  // 使用者第一次真正套用「單位／Job Function／目前狀態／Inviter」篩選（不是搜尋文字），但還沒設定時間範圍時，
  // 自動補上「本週」再重新渲染一次；quickDateFilter 內部會自己觸發重新渲染，這裡直接 return 避免重複計算。
  // 但如果使用者已經按過「清除」，就尊重他的選擇，不要再自動補回本週；若是用搜尋框查人，則完全不自動補時間篩選。
  if (hasOtherFilter && !searchTerms.length && !hasDateFilter && !candMaintenanceDateCleared) {
    quickDateFilter('candidateMaintenance', 'thisWeek');
    return;
  }

  var matched = allData.filter(function(d){
    var resumeKey = findResumeCodeKey(d);
    var textMatch = !searchTerms.length || matchesAnySearchTerm(d.Name, searchTerms) || matchesAnySearchTerm(d[resumeKey], searchTerms);
    // 有輸入搜尋文字（姓名／履歷代碼）時，一律不套用時間篩選，確保只要有這個人就找得到，不受時間範圍限制
    var dateOk = searchTerms.length ? true : dateFilterPass('candidateMaintenance', d);
    return textMatch && multiFilterPass('cand-bu', d['單位']) && multiFilterPassMulti('cand-job', d['Job Function']) && multiFilterPass('cand-result', d.Result) && multiFilterPassMulti('cand-inviter', d.Inviter) && multiFilterPassMulti('cand-position', d['104_Position']) && dateOk;
  });

  if (!matched.length) {
    container.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">找不到符合的人選</div>';
    return;
  }

  container.innerHTML = buildCandQueryCardsHtml(matched);
  container.querySelectorAll('textarea:not(.ta-scrollable):not(.ta-fixed)').forEach(autoGrowTextarea);
}

// 完整可編輯人選資料卡（含選取以複製／刪除按鈕）：資料維護的查詢結果、
// 以及 Candidate Overview 的「搜尋人選資料」都共用這一份卡片渲染邏輯
function buildCandQueryCardsHtml(matched) {
  return buildCandCardsHtmlInternal(matched, {
    idxOf: function(cand){ return allData.indexOf(cand); },
    showDelete: true,
    tagLabel: ''
  });
}

// 跨單位搜尋結果卡（「搜尋全部人選」顯示的其他單位資料）：欄位一樣可以直接編輯，
// 資料是從 allDataFull（不受目前身分單位範圍限制）取得，所以 idx 要用 allDataFull 的位置，
// 不能沿用 allData 的索引（這些紀錄本來就不在目前身分的 allData 範圍內）。
// 保留「選取以複製」，但不提供「刪除」——避免誤刪其他單位的資料。
function buildCrossUnitCandCardsHtml(matched) {
  return buildCandCardsHtmlInternal(matched, {
    idxOf: function(cand){ return allDataFull.indexOf(cand); },
    showDelete: false,
    tagLabel: ' <span style="font-size:11px;font-weight:600;color:var(--text-tertiary);">（其他單位）</span>'
  });
}

function buildCandCardsHtmlInternal(matched, opts) {
  return matched.map(function(cand){
    var idx = opts.idxOf(cand);
    var isSelected = selectedCandForCopy && selectedCandForCopy._row === cand._row;
    var fieldsHtml = buildCandFieldsHtmlOrdered(cand, idx);

    return '<div class="mini-card" style="padding:20px 22px;margin-bottom:16px;'+(isSelected?'border-color:var(--accent);box-shadow:0 0 0 2px var(--accent);':'')+'">'+
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:8px;">'+
        '<div style="font-size:16px;font-weight:700;">'+cand.Name+(isSelected?' <span style="font-size:11px;font-weight:600;color:var(--accent);">（已選取，將用於複製）</span>':'')+(opts.tagLabel||'')+'</div>'+
        '<div style="display:flex;gap:8px;">'+
          (isSelected
            ? '<button class="refresh-btn" style="margin-left:0;color:var(--accent);border-color:var(--accent);" onclick="clearCandForCopy()">✕ 取消選取</button>'
            : '<button class="refresh-btn" style="margin-left:0;" onclick="selectCandForCopy('+cand._row+')">📌 選取以複製</button>')+
          (opts.showDelete ? '<button class="refresh-btn" style="margin-left:0;color:#EF4444;border-color:#EF4444;" onclick="deleteMaintainRow('+cand._row+')">🗑️ 刪除人選資料</button>' : '')+
        '</div>'+
      '</div>'+
      fieldsHtml+
    '</div>';
  }).join('');
}

// Candidate Overview 畫面的「搜尋人選資料」：比照資料維護的搜尋，輸入姓名或履歷代碼即顯示完整可編輯資料卡
// widthSpec：'full' = 該排全寬（例如 Memo）；數字 = 依內容自動估算的固定寬度(px)；
// null/undefined = 不特別限制寬度，沿用父層排版（例如電訪紀錄(HR)/(主管) 並排欄位，寬度由外層 2 欄格線決定）
function renderQueryField(sheetName, rec, field, idx, widthSpec, strictDateFormat) {
  var rawVal = rec[field] !== undefined ? rec[field] : '';
  var col = (maintainHeaders[sheetName] || Object.keys(rec)).indexOf(field) + 1;
  var dropdowns = MAINTAIN_DROPDOWNS[sheetName] || {};
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0;
  var displayVal = isDateOnlyField ? fmtDateOnly(rawVal) : isDateField ? (strictDateFormat ? fmtDateTimeStrict(rawVal) : fmtDate(rawVal)) : rawVal;
  var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');
  var wrapStyle = widthSpec === 'full' ? 'flex:1 1 100%;min-width:0;' :
    (typeof widthSpec === 'number') ? ('flex:0 0 auto;width:'+widthSpec+'px;max-width:100%;') : '';
  var isPhoneRecordField = /phone\s*interview\s*record/i.test(field);
  var isMemoField = field === 'Memo';
  var isLongTextField = isPhoneRecordField;

  var inputHtml;
  if (dropdowns[field]) {
    // Inviter 需要依這筆人選目前的「單位」篩選（其餘欄位的下拉函式不吃參數，多傳這個沒有影響）
    var options = dropdowns[field](rec ? rec['單位'] : undefined);
    var fieldStyle = 'width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:8px;background:var(--surface);box-sizing:border-box;';
    inputHtml = (sheetName === 'Candidate Records' && MULTI_SELECT_FIELDS.indexOf(field) >= 0)
      ? buildInviterMultiSelectInput(sheetName, rec, field, col, idx, options, fieldStyle)
      : (sheetName === 'Candidate Records' && STRICT_SELECT_FIELDS.indexOf(field) >= 0)
      ? buildDropdownSelectInput(sheetName, rec, field, col, idx, options, fieldStyle)
      : buildDropdownDatalistInput(sheetName, rec, field, col, idx, options, fieldStyle);
  } else if (isDateField) {
    // 日期欄位（invite_date／Phone Interview_date／Interview_date／Result Update_date／Onboard date）：
    // 點擊欄位或月曆圖示可直接跳出小月曆點選日期，選完自動存檔；欄位本身仍可手動輸入或補打時間文字。
    inputHtml = buildDateFieldInput(sheetName, rec, field, col, idx, displayVal, rawSafe);
  } else if (isMemoField) {
    // Memo 直接顯示內容、可以直接編輯（跟其他長文字欄位一樣，離開欄位就自動存檔）；
    // 「➕ 新增Memo」是額外的快速功能，會自動在最上面補一行「日期：內容」，不用手動打日期。
    inputHtml = '<div style="margin-bottom:6px;">'+
        '<button type="button" onmousedown="event.preventDefault()" onclick="openAddMemoModal('+rec._row+','+idx+')" style="font-size:11px;padding:3px 8px;border:1px solid var(--border);border-radius:6px;background:var(--surface);cursor:pointer;color:var(--text-secondary);">➕ 新增Memo</button>'+
      '</div>'+
      '<textarea id="memoView_'+rec._row+'" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="Memo" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'onfocus="this.dataset.original=this.value" onblur="commitMaintainTextarea(this)" oninput="autoGrowTextarea(this)" rows="2" '+
      'style="width:100%;font-size:13px;padding:8px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;resize:vertical;font-family:inherit;white-space:pre-wrap;word-break:break-word;overflow:hidden;">'+(rawVal||'')+'</textarea>';
  } else if (isLongTextField) {
    var taUid = 'ta_' + (_dlIdCounter++);
    // Phone Interview Record(HR)／(主管) 欄位內容常常越記越長，不要跟著內容自動一直長高（像 Memo 那樣），
    // 但也不要固定死高度——預設給一個不會太小的起始高度，使用者可以自己拖拉右下角調整要多高，
    // 拉的高度不夠時欄位本身還是能上下捲動看完整內容（textarea 原生行為）。
    inputHtml = '<textarea id="'+(isPhoneRecordField?taUid:'')+'" class="'+(isPhoneRecordField?'ta-scrollable':'')+'" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'onfocus="this.dataset.original=this.value;'+(isPhoneRecordField?'initTextHistoryOnFocus(this);':'')+'" onblur="commitMaintainTextarea(this)" oninput="'+(isPhoneRecordField?'recordTextHistory(this);':'autoGrowTextarea(this);')+'" rows="2" '+
      'style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;resize:vertical;font-family:inherit;white-space:pre-wrap;word-break:break-word;'+
      (isPhoneRecordField ? 'min-height:70px;' : 'overflow:hidden;')+'">'+(rawVal||'')+'</textarea>';
    if (isPhoneRecordField) {
      inputHtml += '<div class="ta-history-toolbar">'+
        '<button type="button" onmousedown="event.preventDefault()" onclick="saveTextFieldNow(\''+taUid+'\')">💾 儲存</button>'+
        '<button type="button" onmousedown="event.preventDefault()" onclick="undoTextField(\''+taUid+'\')">↶ 上一步</button>'+
        '<button type="button" onmousedown="event.preventDefault()" onclick="redoTextField(\''+taUid+'\')">↷ 下一步</button>'+
      '</div>';
    }
  } else {
    // Name／履歷代碼／年齡／學校／科系／最近工作：固定欄位高度，不給手動拖拉調整高度的功能
    var isFixedHeightField = ['Name','年齡','學校','科系','最近工作'].indexOf(field) >= 0 || field.indexOf('履歷代碼') >= 0;
    var taStyle = isFixedHeightField
      ? 'width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:8px;background:var(--surface);height:36px;box-sizing:border-box;resize:none;overflow-y:auto;font-family:inherit;white-space:pre-wrap;word-break:break-word;'
      : 'width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:8px;background:var(--surface);min-height:36px;box-sizing:border-box;resize:vertical;font-family:inherit;white-space:pre-wrap;word-break:break-word;';
    inputHtml = '<textarea class="'+(isFixedHeightField?'ta-fixed':'')+'" data-sheet="'+sheetName+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+field+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
      'onfocus="enterMaintainEditTA(this)" onblur="commitMaintainCellTA(this)" rows="'+(isFixedHeightField?'1':'2')+'" '+
      'style="'+taStyle+'">'+
      (displayVal||'').toString().replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</textarea>';
  }

  return '<div style="'+wrapStyle+'"><div style="font-size:10px;font-weight:600;color:var(--text-tertiary);margin-bottom:4px;">'+field+'</div>'+inputHtml+'</div>';
}

async function commitMaintainTextarea(el) {
  var newVal = el.value.trim();
  var original = el.dataset.original || '';
  if (newVal === original) return;
  await saveMaintainField(el.getAttribute('data-sheet'), el.getAttribute('data-row'), el.getAttribute('data-col'), el.getAttribute('data-field'), parseInt(el.getAttribute('data-idx')), newVal);
}

// Phone Interview Record(HR)／(主管) 專用：獨立的「上一步／下一步」編輯歷史（跟瀏覽器原生的復原無關，
// 是打字打到一半、想退回前一版內容用的），加上一個明確的「儲存」按鈕；欄位本身的自動存檔（離開欄位就存）維持不變。
var _textHistoryMap = {};    // uid -> {stack:[...每次修改後的完整內容], index:目前是第幾個版本}
var _textHistoryTimers = {}; // uid -> 記錄歷史用的防抖動計時器

// 欄位一得到焦點就先把「當下內容」存成歷史的第一筆，之後才有「上一步」可以退回
function initTextHistoryOnFocus(el) {
  if (!_textHistoryMap[el.id]) _textHistoryMap[el.id] = { stack: [el.value], index: 0 };
}

// 打字打到一半不要每個字都記一筆，停下來 0.8 秒後才記一筆版本，「上一步」才會是有意義的段落，不是一個字一個字退
function recordTextHistory(el) {
  var uid = el.id;
  if (!uid) return;
  clearTimeout(_textHistoryTimers[uid]);
  _textHistoryTimers[uid] = setTimeout(function(){
    if (!_textHistoryMap[uid]) _textHistoryMap[uid] = { stack: [el.value], index: 0 };
    var hist = _textHistoryMap[uid];
    if (hist.stack[hist.index] === el.value) return;
    hist.stack = hist.stack.slice(0, hist.index + 1); // 退回舊版本後又繼續打字，後面「下一步」的紀錄就不算數了
    hist.stack.push(el.value);
    hist.index = hist.stack.length - 1;
  }, 800);
}

async function applyTextHistoryValue(el, newVal) {
  el.value = newVal;
  autoGrowTextarea(el);
  el.dataset.original = newVal;
  el.setAttribute('data-raw', newVal);
  await saveMaintainField(el.getAttribute('data-sheet'), el.getAttribute('data-row'), el.getAttribute('data-col'), el.getAttribute('data-field'), parseInt(el.getAttribute('data-idx')), newVal);
}

function undoTextField(uid) {
  var el = document.getElementById(uid);
  if (!el) return;
  initTextHistoryOnFocus(el);
  var hist = _textHistoryMap[uid];
  if (hist.index <= 0) { showToast('已經是最早的版本了'); return; }
  hist.index--;
  applyTextHistoryValue(el, hist.stack[hist.index]);
}

function redoTextField(uid) {
  var el = document.getElementById(uid);
  if (!el) return;
  var hist = _textHistoryMap[uid];
  if (!hist || hist.index >= hist.stack.length - 1) { showToast('已經是最新的版本了'); return; }
  hist.index++;
  applyTextHistoryValue(el, hist.stack[hist.index]);
}

function saveTextFieldNow(uid) {
  var el = document.getElementById(uid);
  if (!el) return;
  var newVal = el.value.trim();
  initTextHistoryOnFocus(el);
  var hist = _textHistoryMap[uid];
  if (hist.stack[hist.index] !== newVal) {
    hist.stack = hist.stack.slice(0, hist.index + 1);
    hist.stack.push(newVal);
    hist.index = hist.stack.length - 1;
  }
  applyTextHistoryValue(el, newVal);
  showToast('✓ 已儲存');
}

// ---- Headcount Records 表格模式 ----
function maintainFilter(type, val, el) {
  if (type === 'bu') maintainBU = val;
  document.querySelectorAll('#maintainBuBar .bu-btn').forEach(function(b){b.classList.remove('active');});
  el.classList.add('active');
  renderMaintain();
}

function renderMaintain() {
  if (isMaintainCellFocused(maintainSheet)) return;
  var allRecords = getMaintainRecords(maintainSheet);
  var headers = maintainHeaders[maintainSheet] || (allRecords.length ? Object.keys(allRecords[0]).filter(function(k){return k!=='_row';}) : []);
  headers = headers.filter(function(h){ return !h.includes('PS'); });

  var buKey = headers.find(function(h){return h==='BU'||h==='Division'||h==='Company';});
  var buLabel = buKey === 'Company' ? '公司' : '單位';
  document.getElementById('maintainBuLabel').textContent = buLabel;
  if (buKey) {
    var bus = [...new Set(allRecords.map(function(r){return String(r[buKey]||'').trim();}))].filter(Boolean).sort();
    document.getElementById('maintainBuBar').innerHTML =
      '<button class="bu-btn '+(maintainBU==='all'?'active':'')+'" data-bu="all" onclick="maintainFilter(\'bu\',this.getAttribute(\'data-bu\'),this)">全部'+buLabel+'</button>'+
      bus.map(function(b){return '<button class="bu-btn '+(maintainBU===b?'active':'')+'" data-bu="'+b+'" onclick="maintainFilter(\'bu\',this.getAttribute(\'data-bu\'),this)">'+b+'</button>';}).join('');
  } else {
    document.getElementById('maintainBuBar').innerHTML = '<button class="bu-btn active">全部</button>';
  }

  var search = (document.getElementById('maintainSearch')?document.getElementById('maintainSearch').value:'').toLowerCase();
  var records = allRecords.filter(function(r){
    var buMatch = !buKey || maintainBU==='all' || String(r[buKey]||'').trim()===maintainBU;
    var searchMatch = !search || headers.some(function(h){return String(r[h]||'').toLowerCase().includes(search);});
    return buMatch && searchMatch;
  });

  if (!headers.length) {
    document.getElementById('maintainTableHead').innerHTML = '';
    document.getElementById('maintainTableBody').innerHTML = '<tr><td style="padding:20px;color:var(--text-tertiary);">尚無資料或欄位資訊</td></tr>';
    return;
  }

  document.getElementById('maintainTableHead').innerHTML =
    '<tr>' + headers.map(function(h){ return '<th style="white-space:nowrap;">'+h+'</th>'; }).join('') + '<th style="width:40px;"></th></tr>';

  document.getElementById('maintainTableBody').innerHTML = records.map(function(rec){
    var idx = allRecords.indexOf(rec);
    var cells = headers.map(function(h){
      var rawVal = rec[h] !== undefined ? rec[h] : '';
      var col = headers.indexOf(h) + 1;
      var isDateField = MAINTAIN_DATE_FIELDS.indexOf(h) >= 0;
      var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(h) >= 0;
      var displayVal = isDateOnlyField ? fmtDateOnly(rawVal) : isDateField ? fmtDate(rawVal) : rawVal;
      var rawSafe = String(rawVal||'').replace(/"/g,'&quot;');

      return '<td contenteditable="true" data-sheet="'+maintainSheet+'" data-row="'+rec._row+'" data-col="'+col+'" data-field="'+h+'" data-idx="'+idx+'" data-raw="'+rawSafe+'" '+
        'onfocus="enterMaintainEdit(this)" onblur="commitMaintainCell(this)" '+
        'style="min-width:90px;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:text;">'+
        (displayVal||'').toString().replace(/</g,'&lt;').replace(/>/g,'&gt;')+
        '</td>';
    }).join('');
    return '<tr>'+cells+'<td><button onclick="deleteMaintainRow('+rec._row+')" style="font-size:12px;color:#EF4444;background:none;border:none;cursor:pointer;padding:4px 8px;">✕</button></td></tr>';
  }).join('');
}

// ===== Market Salary Records（獨立畫面）=====
function renderSalaryScreen() {
  var headers = maintainHeaders['Market Salary Records'] || (salaryData.length ? Object.keys(salaryData[0]).filter(function(k){return k!=='_row';}) : []);

  var buKey = headers.find(function(h){return h==='BU'||h==='Company';});
  var buLabelEl = document.getElementById('salaryBuLabel');
  if (buLabelEl) buLabelEl.textContent = buKey === 'Company' ? '公司' : (buKey || '篩選');

  if (buKey) {
    var bus = [...new Set(salaryData.map(function(r){return String(r[buKey]||'').trim();}))].filter(Boolean).sort();
    renderMultiFilterBar('salaryBuBar', 'salary-bu', bus);
  } else {
    document.getElementById('salaryBuBar').innerHTML = '';
  }

  var jobKey = headers.find(function(h){return h==='Job Function';});
  if (jobKey) {
    var jobs = buildMultiValueOptions(salaryData, function(r){return r[jobKey];});
    renderMultiFilterBar('salaryJobBar', 'salary-job', jobs);
  } else {
    var jobBarEl = document.getElementById('salaryJobBar');
    if (jobBarEl) jobBarEl.innerHTML = '';
  }

  var industryKey = headers.find(function(h){return h==='產業';});
  if (industryKey) {
    var industries = [...new Set(salaryData.map(function(r){return String(r[industryKey]||'').trim();}))].filter(Boolean).sort();
    renderMultiFilterBar('salaryIndustryBar', 'salary-industry', industries);
  } else {
    var industryBarEl = document.getElementById('salaryIndustryBar');
    if (industryBarEl) industryBarEl.innerHTML = '';
  }

  var search = (document.getElementById('salarySearch')?document.getElementById('salarySearch').value:'').toLowerCase();
  var records = salaryData.filter(function(r){
    var buMatch = !buKey || multiFilterPass('salary-bu', r[buKey]);
    var jobMatch = !jobKey || multiFilterPassMulti('salary-job', r[jobKey]);
    var industryMatch = !industryKey || multiFilterPass('salary-industry', r[industryKey]);
    var searchMatch = !search || headers.some(function(h){return String(r[h]||'').toLowerCase().includes(search);});
    return buMatch && jobMatch && industryMatch && searchMatch && dateFilterPass('salary', r);
  });

  if (!headers.length) {
    document.getElementById('salaryTableHead').innerHTML = '';
    document.getElementById('salaryTableBody').innerHTML = '<tr><td style="padding:20px;color:var(--text-tertiary);">尚無資料或欄位資訊</td></tr>';
    return;
  }

  document.getElementById('salaryTableHead').innerHTML =
    '<tr>' + headers.map(function(h){ return '<th style="white-space:nowrap;">'+h+'</th>'; }).join('') + '<th style="width:40px;"></th></tr>';

  document.getElementById('salaryTableBody').innerHTML = records.map(function(rec){
    var idx = salaryData.indexOf(rec);
    var cells = headers.map(function(h){
      return '<td style="padding:2px;">'+renderTableCellInput('Market Salary Records', rec, h, idx)+'</td>';
    }).join('');
    return '<tr>'+cells+'<td><button onclick="deleteSalaryRow('+rec._row+')" style="font-size:12px;color:#EF4444;background:none;border:none;cursor:pointer;padding:4px 8px;">✕</button></td></tr>';
  }).join('');
}

async function deleteSalaryRow(row) {
  if (!confirm('確定要刪除這一列嗎？此動作無法復原。')) return;
  var statusEl = document.getElementById('salaryStatus');
  if (statusEl) statusEl.textContent = '刪除中...';
  try {
    var url = APPS_SCRIPT_URL + '?action=deleteRow&sheet=' + encodeURIComponent('Market Salary Records') + '&row=' + encodeURIComponent(row);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'salary') renderSalaryScreen();
    if (statusEl) { statusEl.textContent = '✓ 已刪除'; setTimeout(function(){statusEl.textContent='';}, 2000); }
  } catch(e) {
    if (statusEl) statusEl.textContent = '❌ 刪除失敗：'+e.message;
  }
}

function ensureNewSalaryFieldsRendered() {
  var el = document.getElementById('newSalaryFields');
  if (el && !el.children.length) renderNewSalaryFields();
}

function renderNewSalaryFields() {
  var headers = maintainHeaders['Market Salary Records'] || (salaryData.length ? Object.keys(salaryData[0]).filter(function(k){return k!=='_row';}) : []);
  var dropdowns = MAINTAIN_DROPDOWNS['Market Salary Records'] || {};
  document.getElementById('newSalaryFields').innerHTML = headers.map(function(h){
    var isRequired = h === 'Company';
    var label = h + (isRequired ? ' <span style="color:#EF4444;">*</span>' : '');
    var fieldInner;
    if ((STRICT_SELECT_FIELDS_BY_SHEET['Market Salary Records']||[]).indexOf(h) >= 0) {
      // 產業：嚴格單選，不能自己新增
      fieldInner = buildFormSelectInput('new-salary-input', h, dropdowns[h] ? dropdowns[h]() : [], '');
    } else {
      fieldInner = '<input type="text" class="new-salary-input" data-field="'+h+'" style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;">';
    }
    return '<div><div class="modal-label" style="margin-bottom:4px;">'+label+'</div>'+fieldInner+'</div>';
  }).join('');
}

async function submitNewSalaryRow() {
  var headers = maintainHeaders['Market Salary Records'] || [];
  var requiredFields = ['Company'];
  var values = {};
  var missing = [];
  document.querySelectorAll('#newSalaryFields .new-salary-input').forEach(function(inp){
    var field = inp.getAttribute('data-field');
    var val = inp.value.trim();
    if (val && (MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0)) {
      val = normalizeDateForSave(field, val);
    }
    values[field] = val;
    if (requiredFields.indexOf(field) >= 0 && !val) missing.push(field);
  });
  if (missing.length) { showToast('請填寫必填欄位：'+missing.join('、')); return; }

  var orderedValues = headers.map(function(h){ return values[h] || ''; });
  showToast('新增中...');
  try {
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent('Market Salary Records') +
      '&values=' + encodeURIComponent(JSON.stringify(orderedValues));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    renderNewSalaryFields();
    renderSalaryScreen();
    showToast('✓ 已新增一筆資料');
  } catch(e) {
    showToast('❌ 新增失敗：'+e.message);
  }
}

// ---- 共用：編輯/儲存 ----
function enterMaintainEdit(el) {
  var raw = el.getAttribute('data-raw') || '';
  var field = el.getAttribute('data-field');
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0;
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field) >= 0;
  // 編輯時一律顯示乾淨格式（例如 2026/07/03 13:30），不要出現 JS Date 原始字串（例如 Thu May 21 2026 00:00:00 GMT+0800）
  var editVal = isDateOnlyField ? fmtDateOnly(raw) : isDateField ? fmtDate(raw) : raw;
  el.dataset.original = editVal;
  el.textContent = editVal;
  var range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  var sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

// 本地（畫面上）同步帶出某個 Update_date 欄位為今天，跟後端寫回試算表的日期保持一致，
// 使用者不用重新整理就能立刻看到最新的更新日期。
function applyLocalUpdateDateStamp(sheet, row, rec, updateFieldName) {
  var todayStr = getTodayDateStr();
  rec[updateFieldName] = todayStr;
  rememberRecentEdit(sheet, row, updateFieldName, todayStr);
  var updEl = document.querySelector('[data-sheet="'+sheet+'"][data-row="'+row+'"][data-field="'+updateFieldName+'"]');
  if (updEl) {
    updEl.setAttribute('data-raw', todayStr);
    if (updEl.tagName === 'SELECT' || updEl.tagName === 'INPUT' || updEl.tagName === 'TEXTAREA') updEl.value = todayStr;
    else updEl.textContent = fmtDateOnly(todayStr);
  }
}

// ===== Memo 新增備註：不覆蓋整個 Memo 欄位，而是在最上面加一行「日期：內容」，舊備註保留在下面 =====
var _addMemoState = null;
function openAddMemoModal(row, idx) {
  _addMemoState = { row: row, idx: idx };
  var ta = document.getElementById('addMemoInput');
  if (ta) ta.value = '';
  document.getElementById('addMemoModal').style.display = 'flex';
  setTimeout(function(){ if (ta) ta.focus(); }, 0);
}
function closeAddMemoModal() {
  document.getElementById('addMemoModal').style.display = 'none';
  _addMemoState = null;
}
async function submitAddMemo() {
  if (!_addMemoState) return;
  var row = _addMemoState.row, idx = _addMemoState.idx;
  var ta = document.getElementById('addMemoInput');
  var text = (ta ? ta.value : '').trim();
  if (!text) { showToast('請輸入備註內容'); return; }
  // 跟其他欄位編輯一樣，idx 對不上時（例如跨單位搜尋結果）改用 _row 去 allDataFull 找同一筆資料，確保保險。
  var rec = allData[idx];
  if (!rec || String(rec._row) !== String(row)) {
    rec = allDataFull.find(function(d){ return String(d._row) === String(row); });
  }
  if (!rec) { showToast('找不到這位人選的資料'); return; }
  var newEntry = getTodayDateStr() + '：' + text;
  var oldMemo = String(rec.Memo || '').trim();
  var newMemo = oldMemo ? (newEntry + '\n' + oldMemo) : newEntry;
  var col = (maintainHeaders['Candidate Records'] || Object.keys(rec)).indexOf('Memo') + 1;
  closeAddMemoModal();
  var ok = await saveMaintainField('Candidate Records', row, col, 'Memo', idx, newMemo);
  if (ok) {
    // saveMaintainField 只會更新記憶體跟 Update_date 顯示，畫面上這個 Memo 欄位本身的內容要自己補上最新值。
    var memoEl = document.getElementById('memoView_' + row);
    if (memoEl) {
      memoEl.value = newMemo;
      memoEl.setAttribute('data-raw', newMemo);
      memoEl.dataset.original = newMemo;
      autoGrowTextarea(memoEl);
    }
    showToast('✓ 已新增備註');
  }
}

// 依 idx（陣列位置）快速找資料，找不到或跟預期的 row 對不上時，改用 _row 精準比對，
// 確保就算 idx 因為背景重新整理、跨單位搜尋結果等原因跟畫面顯示的不是同一筆，也能拿到正確的那筆資料。
function findMaintainRecordSafe(sheet, row, idx) {
  var records = getMaintainRecords(sheet);
  var rec = records[idx];
  if (sheet === 'Candidate Records' && (!rec || String(rec._row) !== String(row))) {
    rec = allDataFull.find(function(d){ return String(d._row) === String(row); });
  }
  return rec;
}

async function saveMaintainField(sheet, row, col, field, idx, newVal) {
  // 「儲存中」要一路顯示到真正存完（成功或失敗）才會被下面的訊息換掉，不會因為 toast 自己的
  // 2.5 秒自動消失時間到了就先不見，讓人在存檔還沒完成前誤以為沒有在動作。
  showToast('儲存中...', true);
  try {
    // Candidate Records 存檔前一併帶上履歷代碼：如果中途有其他人選被刪除，試算表列號會整批往上搬動，
    // 前端記住的「第幾列」就可能跑掉；後端存檔前會用履歷代碼核對，跑掉的話自動改用履歷代碼重新定位，
    // 避免存到別的人選身上（例如 Phone Interview Record 跑到別人那裡去）。
    var verifyKey = '';
    if (sheet === 'Candidate Records') {
      var recForVerify = findMaintainRecordSafe(sheet, row, idx);
      if (recForVerify) verifyKey = String(recForVerify[findResumeCodeKey(recForVerify)]||'').trim();
    }
    var url = APPS_SCRIPT_URL + '?action=editCell&sheet=' + encodeURIComponent(sheet) +
      '&row=' + encodeURIComponent(row) + '&col=' + encodeURIComponent(col) + '&value=' + encodeURIComponent(newVal) +
      (verifyKey ? ('&verifyKey=' + encodeURIComponent(verifyKey)) : '');
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    var rec = findMaintainRecordSafe(sheet, row, idx);
    if (rec) {
      rec[field] = newVal;
      rememberRecentEdit(sheet, row, field, newVal); // 短時間內保護剛存的值，避免背景自動同步把它蓋回舊的
      // Market Salary Records：維持原本行為，只要有任何欄位被改動，畫面上也立即帶出今天的更新日期。
      // Candidate Records：改成只有 Result／Memo 欄位「本身」被改動時，才更新對應的 Result Update_date／Memo Update_date，
      // 跟後端 stampResultUpdateDate_／stampMemoUpdateDate_ 的邏輯一致，不再是任何欄位改動都更新。
      if (sheet === 'Market Salary Records' && field !== 'Update date') {
        applyLocalUpdateDateStamp(sheet, row, rec, 'Update date');
      } else if (sheet === 'Candidate Records' && field === 'Result') {
        applyLocalUpdateDateStamp(sheet, row, rec, 'Result Update_date');
      } else if (sheet === 'Candidate Records' && field === 'Memo') {
        applyLocalUpdateDateStamp(sheet, row, rec, 'Memo Update_date');
      }
      // 更新面試日期時，同步帶入該次排程的更新日期；Apps Script 也會寫入試算表，
      // 此處同時更新記憶體資料與畫面，使用者不需要重新整理。
      // 但如果 Phone Interview_date／Interview_date 改成的新值不是日期格式（例如打了「取消」之類的文字），
      // 就不應該蓋 Scheduled 欄位的時間，跟後端 stampCandidateScheduledDate_ 的判斷邏輯一致。
      var scheduledFieldName = (sheet === 'Candidate Records' && looksLikeDateStr(newVal)) ? SCHEDULED_DATE_FIELD_MAP[field] : null;
      if (scheduledFieldName) {
        var scheduledToday = getTodayDateStr();
        rec[scheduledFieldName] = scheduledToday;
        rememberRecentEdit(sheet, row, scheduledFieldName, scheduledToday);
        var scheduledEl = document.querySelector('[data-sheet="'+sheet+'"][data-row="'+row+'"][data-field="'+scheduledFieldName+'"]');
        if (scheduledEl) {
          scheduledEl.setAttribute('data-raw', scheduledToday);
          if (scheduledEl.tagName === 'SELECT' || scheduledEl.tagName === 'INPUT' || scheduledEl.tagName === 'TEXTAREA') scheduledEl.value = scheduledToday;
          else scheduledEl.textContent = fmtDateOnly(scheduledToday);
        }
      }
      // Result 改成「錄取」時，同步帶入 Hired date 為今天（後端 stampHiredDate_ 也會寫回試算表）
      if (sheet === 'Candidate Records' && field === 'Result' && String(newVal||'').trim() === '錄取') {
        var hiredToday = getTodayDateStr();
        rec['Hired date'] = hiredToday;
        rememberRecentEdit(sheet, row, 'Hired date', hiredToday);
        var hiredEl = document.querySelector('[data-sheet="'+sheet+'"][data-row="'+row+'"][data-field="Hired date"]');
        if (hiredEl) {
          hiredEl.setAttribute('data-raw', hiredToday);
          if (hiredEl.tagName === 'SELECT' || hiredEl.tagName === 'INPUT' || hiredEl.tagName === 'TEXTAREA') hiredEl.value = hiredToday;
          else hiredEl.textContent = fmtDateOnly(hiredToday);
        }
      }
      // Headcount Records「遞補人員」姓名改變時，自動帶出 Candidate Records 相符姓名的 Onboard date；
      // 同名有多人時跳出選擇視窗讓使用者指定是哪一位
      if (sheet === 'Headcount Records' && String(field||'').trim() === '遞補人員') {
        handleHeadcountSuccessorNameChange(row, idx, newVal);
      }
    }
    showToast('✓ 已儲存');
    return true;
  } catch(e) {
    showToast('❌ 儲存失敗：'+e.message);
    return false;
  }
}

// Headcount Records「遞補人員」姓名比對 Candidate Records，自動帶出 Onboard date；
// 找不到符合姓名的人選就提醒手動填寫，找到超過一筆同名的人選就跳出選擇視窗讓使用者指定。
async function handleHeadcountSuccessorNameChange(row, idx, newVal) {
  var name = String(newVal||'').trim();
  var headers = maintainHeaders['Headcount Records'] || [];
  var onboardCol = headers.indexOf('Onboard date') + 1;
  if (onboardCol <= 0) return; // 試算表還沒有 Onboard date 欄位，無法自動帶出

  if (!name) {
    // 遞補人員清空時，同步清空 Onboard date，避免殘留舊資料
    await saveMaintainField('Headcount Records', row, onboardCol, 'Onboard date', idx, '');
    renderHeadcount();
    return;
  }

  var pool = (typeof allDataFull !== 'undefined' && allDataFull && allDataFull.length) ? allDataFull : allData;
  var matches = pool.filter(function(d){ return String(d.Name||'').trim() === name; });

  if (!matches.length) {
    showToast('找不到姓名為「'+name+'」的人選，Onboard date 需手動填寫');
    return;
  }
  if (matches.length === 1) {
    await saveMaintainField('Headcount Records', row, onboardCol, 'Onboard date', idx, matches[0]['Onboard date']||'');
    renderHeadcount();
    return;
  }
  openSuccessorPickerModal(row, idx, onboardCol, matches);
}

var _successorPickerState = null;
var _successorPickerMatches = [];
function openSuccessorPickerModal(row, idx, onboardCol, matches) {
  _successorPickerState = { row: row, idx: idx, onboardCol: onboardCol };
  _successorPickerMatches = matches;
  var listEl = document.getElementById('successorPickerList');
  listEl.innerHTML = matches.map(function(m, i){
    var resumeCode = m['履歷代碼'] || '';
    var unit = m['單位'] || '';
    var job = m['Job Function'] || '';
    var onboard = m['Onboard date'] ? fmtDateOnly(m['Onboard date']) : '尚未填寫到職日';
    var subInfo = [resumeCode, unit, job].filter(Boolean).join(' · ');
    return '<div class="mini-card" style="cursor:pointer;" onclick="selectSuccessorMatch('+i+')">'+
      '<div style="font-weight:700;font-size:13px;">'+(m.Name||'')+'</div>'+
      (subInfo ? '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">'+subInfo+'</div>' : '')+
      '<div style="font-size:12px;margin-top:4px;">Onboard date：'+onboard+'</div>'+
    '</div>';
  }).join('');
  document.getElementById('successorPickerModal').style.display = 'flex';
}
async function selectSuccessorMatch(i) {
  var m = _successorPickerMatches[i];
  var st = _successorPickerState;
  if (!m || !st) return;
  closeSuccessorPickerModal();
  await saveMaintainField('Headcount Records', st.row, st.onboardCol, 'Onboard date', st.idx, m['Onboard date']||'');
  renderHeadcount();
}
function closeSuccessorPickerModal() {
  var el = document.getElementById('successorPickerModal');
  if (el) el.style.display = 'none';
  _successorPickerState = null;
}

async function commitMaintainCell(el) {
  var newVal = el.textContent.trim();
  var original = el.dataset.original || '';
  var field0 = el.getAttribute('data-field');
  var isDateField = MAINTAIN_DATE_FIELDS.indexOf(field0) >= 0;
  var isDateOnlyField = MAINTAIN_DATEONLY_FIELDS.indexOf(field0) >= 0;

  if (newVal === original) {
    if (isDateOnlyField) el.textContent = fmtDateOnly(newVal);
    else if (isDateField) el.textContent = fmtDate(newVal);
    return;
  }

  if (newVal && (isDateField || isDateOnlyField)) newVal = normalizeDateForSave(field0, newVal);

  var sheet = el.getAttribute('data-sheet');
  var row = el.getAttribute('data-row');
  var col = el.getAttribute('data-col');
  var field = el.getAttribute('data-field');
  var idx = parseInt(el.getAttribute('data-idx'));

  var ok = await saveMaintainField(sheet, row, col, field, idx, newVal);
  if (ok) {
    el.setAttribute('data-raw', newVal.replace(/"/g,'&quot;'));
    el.textContent = isDateOnlyField ? fmtDateOnly(newVal) : isDateField ? fmtDate(newVal) : newVal;
  }
}

// 原生日期選擇器（<input type="date">）的儲存邏輯：value 本身就是 yyyy-mm-dd，轉成 yyyy/mm/dd 存回試算表即可，
// 不用像 contenteditable 版本那樣處理各種手動輸入格式。
async function commitMaintainDateCell(el) {
  var newVal = el.value ? fmtDateOnly(el.value) : '';
  var original = el.dataset.original !== undefined ? el.dataset.original : fmtDateOnly(el.getAttribute('data-raw')||'');
  if (newVal === original) return;

  var sheet = el.getAttribute('data-sheet');
  var row = el.getAttribute('data-row');
  var col = el.getAttribute('data-col');
  var field = el.getAttribute('data-field');
  var idx = parseInt(el.getAttribute('data-idx'));

  var ok = await saveMaintainField(sheet, row, col, field, idx, newVal);
  if (ok) {
    el.setAttribute('data-raw', newVal.replace(/"/g,'&quot;'));
    el.dataset.original = newVal;
  }
}

async function commitMaintainSelect(selectEl) {
  var newVal = selectEl.value;
  await saveMaintainField(selectEl.getAttribute('data-sheet'), selectEl.getAttribute('data-row'), selectEl.getAttribute('data-col'), selectEl.getAttribute('data-field'), parseInt(selectEl.getAttribute('data-idx')), newVal);
}

// 急缺等勾選（checkbox）欄位：打勾／取消勾選就直接存檔，存回 TRUE／FALSE（對應 Google 試算表原生核取方塊的布林值）；
// 存檔失敗的話把畫面上的勾選狀態還原，避免看起來已經改成功、但實際上試算表沒存到。
async function commitMaintainCheckbox(checkboxEl) {
  var newVal = checkboxEl.checked ? 'TRUE' : 'FALSE';
  var ok = await saveMaintainField(checkboxEl.getAttribute('data-sheet'), checkboxEl.getAttribute('data-row'), checkboxEl.getAttribute('data-col'), checkboxEl.getAttribute('data-field'), parseInt(checkboxEl.getAttribute('data-idx')), newVal);
  if (ok) {
    checkboxEl.setAttribute('data-raw', newVal);
  } else {
    checkboxEl.checked = !checkboxEl.checked;
  }
}

// ---- 新增人選資料（常駐空白表單，不再跳出視窗）----
function getTodayDateStr() {
  var d = new Date();
  return d.getFullYear()+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0');
}

// 複製人選資料時，這些欄位需清空（流程紀錄類欄位／104_Position 依需求不複製）；Name、履歷代碼會一起複製
var COPY_CLEAR_FIELDS = ['Phone Interview_date','Interview_date','Result','Result Update_date','Update_date','Update date','Onboard date','Memo','Memo Update_date','Phone Interview Scheduled','Interview Scheduled','Hired date'];

var selectedCandForCopy = null;

function ensureNewCandidateFieldsRendered() {
  var el = document.getElementById('newCandFields');
  if (el && !el.children.length) renderNewCandidateFields();
}

// 共用元件：給「填寫中、尚未存檔」的表單用的下拉+可手動輸入欄位（不會自動存檔，等按送出才收集）
function buildFormDatalistInput(className, field, options, prefillVal, extraAttrs) {
  var dlId = 'dl_' + (_dlIdCounter++);
  var optHtml = options.map(function(o){ return '<option value="'+String(o).replace(/"/g,'&quot;')+'">'; }).join('');
  return '<input type="text" list="'+dlId+'" class="'+className+'" data-field="'+field+'" value="'+String(prefillVal||'').replace(/"/g,'&quot;')+'" onfocus="dlInputFocus(this)" onblur="dlInputRestoreIfEmpty(this)"'+(extraAttrs||'')+' style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;">'+
    '<datalist id="'+dlId+'">'+optHtml+'</datalist>';
}

// 共用元件：給「填寫中、尚未存檔」的表單用的日期欄位——跟搜尋結果卡片的 buildDateFieldInput 一樣有月曆圖示可以點選，
// 差別是這裡選完只會更新輸入框的值（見 openMiniDatePicker 的 isDraft 參數），不會馬上存檔，等按「＋ 新增人選資料」送出時才一起收集。
function buildFormDateFieldInput(className, field, prefillVal, extraAttrs) {
  var uid = 'dtf_form_' + (_dlIdCounter++);
  var dispSafe = String(prefillVal||'').replace(/"/g,'&quot;');
  return '<div class="date-field-wrap">'+
    '<input type="text" id="'+uid+'" class="'+className+'" data-field="'+field+'" value="'+dispSafe+'" autocomplete="off"'+(extraAttrs||'')+' '+
      'style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;">'+
    '<button type="button" class="date-field-cal-btn" title="選擇日期" onmousedown="event.preventDefault()" onclick="openMiniDatePicker(document.getElementById(\''+uid+'\'), true)">📅</button>'+
  '</div>';
}

// 共用元件：給「填寫中、尚未存檔」的表單用的嚴格下拉選單（不可手動輸入），送出時才收集
function buildFormSelectInput(className, field, options, prefillVal) {
  var optHtml = '<option value=""'+(prefillVal?'':' selected')+'></option>' + options.map(function(o){
    var sel = (String(o) === String(prefillVal)) ? ' selected' : '';
    return '<option value="'+String(o).replace(/"/g,'&quot;')+'"'+sel+'>'+String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</option>';
  }).join('');
  var selectHtml = '<select class="'+className+'" data-field="'+field+'" style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;background:var(--surface);">'+optHtml+'</select>';
  if (!prefillVal) return selectHtml;
  return '<div class="select-clear-wrap">'+selectHtml+
    '<button type="button" class="select-clear-btn" title="清除" onclick="this.previousElementSibling.value=\'\'">✕</button>'+
  '</div>';
}

// 共用元件：給「填寫中、尚未存檔」的新增人選表單用的 Inviter 多選勾選框（同一格用「、」分隔，送出時才收集）
function buildFormInviterMultiSelectInput(className, field, options, prefillVal) {
  var uid = 'forminvms_' + (_dlIdCounter++);
  var selected = String(prefillVal||'').split('、').map(function(s){return s.trim();}).filter(Boolean);
  var opts = options.slice();
  selected.forEach(function(s){ if (opts.indexOf(s) < 0) opts.push(s); });
  var summary = selected.length ? selected.join('、') : '未選擇';
  var optionsHtml = opts.map(function(o){
    var checked = selected.indexOf(o) >= 0;
    var oSafe = String(o).replace(/"/g,'&quot;');
    var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
    return '<label class="ms-dropdown-option"><input type="checkbox" '+(checked?'checked':'')+' data-val="'+oSafe+'" onchange="toggleFormInviterMsOption(\''+uid+'\',this)"> '+oDisp+'</label>';
  }).join('');
  return '<div class="ms-dropdown" id="'+uid+'" style="width:100%;">'+
    '<button type="button" class="ms-dropdown-toggle" style="width:100%;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" onclick="toggleMsDropdownPanel(\''+uid+'\')">'+
      '<span class="invms-summary">'+summary.replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</span> <span class="ms-dropdown-caret">▾</span></button>'+
    '<div class="ms-dropdown-panel" id="'+uid+'-panel" style="display:none;">'+
      optionsHtml+
      '<div class="invms-add-row">'+
        '<input type="text" id="'+uid+'-newname" placeholder="新增其他選項..." onkeydown="if(event.key===\'Enter\'){event.preventDefault();addFormInviterMsName(\''+uid+'\')}">'+
        '<button type="button" onclick="addFormInviterMsName(\''+uid+'\')">新增</button>'+
      '</div>'+
      '<div class="invms-clear-row"><span class="date-filter-clear" onclick="clearFormInviterMsSelection(\''+uid+'\')">清除已勾選</span></div>'+
    '</div>'+
    '<input type="hidden" class="'+className+'" data-field="'+field+'" value="'+String(prefillVal||'').replace(/"/g,'&quot;')+'">'+
  '</div>';
}
function clearFormInviterMsSelection(uid) {
  var container = document.getElementById(uid);
  if (!container) return;
  container.querySelectorAll('input[type=checkbox]').forEach(function(cb){ cb.checked = false; });
  var hidden = container.querySelector('input[type=hidden]');
  hidden.value = '';
  var summaryEl = container.querySelector('.invms-summary');
  if (summaryEl) summaryEl.textContent = '未選擇';
  runFormAutoSyncIfNeeded(hidden);
}
// 只有 Inviter 這個欄位改動時才需要觸發「自動帶入單位」，其他欄位（單位、Job Function、負責HR、面試主管、104_Position）
// 改成多選勾選後，不應該誤觸這個自動帶入邏輯；但「單位」改動時，需要重新整理 Inviter 的選項，讓 Inviter 只顯示這個單位底下的人。
function runFormAutoSyncIfNeeded(hidden) {
  var field = hidden.getAttribute('data-field');
  if (field === 'Inviter') handleInviterInputChange(hidden);
  if (field === '單位') { syncNewCandUnitJobOptions('單位'); refreshNewCandInviterOptions(); }
  if (field === 'Job Function') { syncNewCandUnitJobOptions('Job Function'); refreshNewCandInviterOptions(); }
}

// ===== 新增人選表單：單位 ↔ Job Function 互相連動 =====
// 對照資料來源：Unit HR Mapping（單位＋Job Function）與 Manager Information（單位＋Job Function）兩張表合併。
// 先選單位 → Job Function 只列出該單位有的職務，只有一個時自動帶入；
// 先選 Job Function → 單位只列出有這個職務的單位，只有一個時自動帶入。
function getUnitJobPairs() {
  var pairs = [];
  unitHrMappingData.forEach(function(rec){
    var u = String(rec['單位']||'').trim();
    if (!u) return;
    splitMultiValue(rec['Job Function']).forEach(function(j){ if (j) pairs.push({u:u, j:j}); });
  });
  managerInfoData.forEach(function(m){
    var u = String(m.BU||'').trim();
    if (!u) return;
    splitMultiValue(m.JobFunction).forEach(function(j){ if (j) pairs.push({u:u, j:j}); });
  });
  return pairs;
}
function rebuildNewCandMsField(field, options, newValue) {
  var hidden = document.querySelector(getNewCandFormSelector() + '[data-field="' + field + '"]');
  if (!hidden) return;
  var wrapper = hidden.closest('.ms-dropdown');
  if (!wrapper) return;
  wrapper.outerHTML = buildFormInviterMultiSelectInput('new-cand-input', field, options, newValue === undefined ? hidden.value : newValue);
}
function syncNewCandUnitJobOptions(changedField) {
  var drop = MAINTAIN_DROPDOWNS['Candidate Records'] || {};
  var unitHidden = document.querySelector(getNewCandFormSelector() + '[data-field="單位"]');
  var jobHidden = document.querySelector(getNewCandFormSelector() + '[data-field="Job Function"]');
  if (!unitHidden || !jobHidden) return;
  var pairs = getUnitJobPairs();
  var units = splitMultiValue(unitHidden.value);
  var jobs = splitMultiValue(jobHidden.value);
  var allUnits = drop['單位'] ? drop['單位']() : [];
  // 完整的 Job Function 選項：原本（人選資料裡出現過的）再加上對照表裡有登記的職務，
  // 這樣就算某個單位的職務還沒有任何人選用過，先選單位後也選得到
  var allJobs = (drop['Job Function'] ? drop['Job Function']() : []).slice();
  pairs.forEach(function(p){ if (allJobs.indexOf(p.j) < 0) allJobs.push(p.j); });
  allJobs.sort();

  if (changedField === '單位') {
    var jf = units.length ? [...new Set(pairs.filter(function(p){ return units.indexOf(p.u) >= 0; }).map(function(p){ return p.j; }))].sort() : [];
    if (!units.length || !jf.length) { rebuildNewCandMsField('Job Function', allJobs); return; } // 沒選單位、或對照表查不到這個單位：不限制
    rebuildNewCandMsField('Job Function', jf, (!jobs.length && jf.length === 1) ? jf[0] : undefined);
  } else {
    var us = jobs.length ? [...new Set(pairs.filter(function(p){ return jobs.indexOf(p.j) >= 0; }).map(function(p){ return p.u; }))].sort() : [];
    if (allUnits.length) us = us.filter(function(u){ return allUnits.indexOf(u) >= 0; }); // 尊重目前身分可看的單位範圍
    if (!jobs.length || !us.length) { rebuildNewCandMsField('單位', allUnits); return; }
    rebuildNewCandMsField('單位', us, (!units.length && us.length === 1) ? us[0] : undefined);
  }
}

// 「單位」改變時（勾選／新增／清除），依 Manager Information 重新篩出這個單位的 Inviter 名單，
// 並重建 Inviter 的勾選下拉元件（保留使用者已勾選的名字，即使不在篩選後的名單裡也不會消失）
function refreshNewCandInviterOptions() {
  var invHidden = document.querySelector(getNewCandFormSelector() + '[data-field="Inviter"]');
  if (!invHidden) return;
  var wrapper = invHidden.closest('.ms-dropdown');
  if (!wrapper) return;
  var buHidden = document.querySelector(getNewCandFormSelector() + '[data-field="單位"]');
  var unitVal = buHidden ? buHidden.value : '';
  var options = MAINTAIN_DROPDOWNS['Candidate Records']['Inviter'](unitVal);
  wrapper.outerHTML = buildFormInviterMultiSelectInput('new-cand-input', 'Inviter', options, invHidden.value);
}
function toggleFormInviterMsOption(uid, checkboxEl) {
  var container = document.getElementById(uid);
  var hidden = container.querySelector('input[type=hidden]');
  var current = hidden.value.split('、').map(function(s){return s.trim();}).filter(Boolean);
  var val = checkboxEl.getAttribute('data-val');
  var i = current.indexOf(val);
  if (checkboxEl.checked) { if (i < 0) current.push(val); } else if (i >= 0) { current.splice(i,1); }
  hidden.value = current.join('、');
  container.querySelector('.invms-summary').textContent = hidden.value || '未選擇';
  runFormAutoSyncIfNeeded(hidden);
}
function addFormInviterMsName(uid) {
  var container = document.getElementById(uid);
  var input = document.getElementById(uid+'-newname');
  var name = input.value.trim();
  if (!name) return;
  var hidden = container.querySelector('input[type=hidden]');
  var current = hidden.value.split('、').map(function(s){return s.trim();}).filter(Boolean);
  if (current.indexOf(name) < 0) current.push(name);
  hidden.value = current.join('、');
  input.value = '';
  container.querySelector('.invms-summary').textContent = hidden.value || '未選擇';
  var panel = document.getElementById(uid+'-panel');
  var label = document.createElement('label');
  label.className = 'ms-dropdown-option';
  var nameSafe = name.replace(/"/g,'&quot;');
  var nameDisp = name.replace(/</g,'&lt;').replace(/>/g,'&gt;');
  label.innerHTML = '<input type="checkbox" checked data-val="'+nameSafe+'" onchange="toggleFormInviterMsOption(\''+uid+'\',this)"> '+nameDisp;
  panel.insertBefore(label, panel.querySelector('.invms-add-row'));
  runFormAutoSyncIfNeeded(hidden);
  // 新增的是 Inviter 或 面試主管 欄位的新名字時，同步加進 Manager Information 工作表（依表單目前已選的單位）
  var syncField2 = hidden.getAttribute('data-field');
  if (syncField2 === 'Inviter' || syncField2 === '面試主管') {
    var buHidden2 = document.querySelector(getNewCandFormSelector() + '[data-field="單位"]');
    var units2 = buHidden2 ? splitMultiValue(buHidden2.value) : [];
    if (units2.length) units2.forEach(function(u){ syncNewInviterToManagerInfo(name, u); });
    else syncNewInviterToManagerInfo(name, '');
  }
}

// 判斷是否為「電訪紀錄(HR)／(主管)」欄位——跟 buildCandQueryCardsHtml 共用同一套判斷規則，
// 兩個表單的排版才會完全一致（並排顯示、HR 固定在左、主管固定在右）
function isPhoneRecordFieldName(h) {
  return /phone\s*interview\s*record/i.test(h);
}

// 邀約日欄位離開時自動整理成 YYYY/MM/DD（例如手動輸入 6/25、貼上其他格式，甚至不小心貼到瀏覽器原生
// Date 字串如 "Thu Jun 25 2026 00:00:00 GMT+0800"，都會在離開欄位時被 fmtDateOnly 轉回統一格式）
function normalizeNewCandDateField(el) {
  if (!el.value.trim()) return;
  el.value = fmtDateOnly(el.value);
}

function renderNewCandidateFields() {
  // 排版要跟「搜尋結果」卡片一致：套用同一個角色欄位過濾（filterCandHeadersForRole，例如 BP 看不到的欄位），
  // 而不是只排除 MAINTAIN_QUERY_HIDDEN_FIELDS
  var headers = filterCandHeadersForMaintenance(maintainHeaders['Candidate Records'] || ['invite_date','單位','Job Function','104_Position','Name','性別','年齡','最高學歷','學校','科系','履歷代碼','Source','Inviter','Phone Interview_date','Interview_date','Result','Result Update_date','Onboard date','負責HR','Memo']);
  var dropdowns = MAINTAIN_DROPDOWNS['Candidate Records'] || {};
  var requiredFields = ['Name','Result','invite_date','單位'];
  var todayStr = getTodayDateStr();

  function buildOneField(h, isPaired) {
    var isRequired = requiredFields.indexOf(h) >= 0;
    var label = h + (isRequired ? ' <span style="color:#EF4444;">*</span>' : '');
    var isInviteDate = (h === 'invite_date' || h === 'invite date');
    var isMemo = h === 'Memo'; // 精準比對，避免連 Memo Update_date 也被當成長文字欄位處理
    var isPhoneRecord = isPhoneRecordFieldName(h);
    var isMultilineField = isMemo || isPhoneRecord;
    var isHRComment = /^hr\s*comment$/i.test(h.trim());
    var isDateField = MAINTAIN_DATE_FIELDS.indexOf(h) >= 0;
    var isNameOrResume = (h === 'Name' || h.indexOf('履歷代碼') >= 0);
    var dupAttr = isNameOrResume ? ' oninput="checkNewCandDuplicate()"' : '';
    // 負責HR：如果目前是用某位 HR 的身分登入（不是管理者總覽），直接帶入這個身分自己的名字；
    // 管理者身分沒有對應到單一個人，才退回舊的「這台瀏覽器最近一次填寫過的名字」機制。
    // 邀約日：一律用 fmtDateOnly 正規化成 YYYY/MM/DD（避免不小心存到／貼到瀏覽器原生 Date 字串格式，例如 "Thu Jun 25 2026 00:00:00 GMT+0800"）
    var prefillVal = isInviteDate ? fmtDateOnly(todayStr) : (h === '負責HR' ? (!isAdmin && currentHRName ? currentHRName : getLastUsedHR()) : '');
    // 並排的電訪紀錄欄位不要再各自佔滿整排（外層已經是整排的兩欄容器了）；其餘欄位依內容自動抓寬度
    var widthSpec = isPaired ? null : ((isMultilineField || isHRComment) ? 'full' : estimateCandFieldWidth('Candidate Records', h, prefillVal));
    var spanStyle = widthSpec === 'full' ? 'flex:1 1 100%;min-width:0;' : (typeof widthSpec === 'number') ? ('flex:0 0 auto;width:'+widthSpec+'px;max-width:100%;') : '';

    // Inviter 有填寫時，依 Manager Information 工作表的姓名比對自動帶入 單位
    var inviterAttr = (h === 'Inviter') ? ' oninput="handleInviterInputChange(this)" onchange="handleInviterInputChange(this)"' : '';
    // 邀約日：手動輸入或不小心貼上其他格式時，離開欄位就自動改回 YYYY/MM/DD；並關閉瀏覽器自動填字建議，避免帶入奇怪格式
    var inviteDateAttr = isInviteDate ? ' onblur="normalizeNewCandDateField(this)" autocomplete="off"' : '';
    var extraAttr = inviterAttr + inviteDateAttr;

    var fieldHtml;
    if (dropdowns[h]) {
      var options = dropdowns[h]();
      var inputHtml = (MULTI_SELECT_FIELDS.indexOf(h) >= 0)
        ? buildFormInviterMultiSelectInput('new-cand-input', h, options, prefillVal)
        : (STRICT_SELECT_FIELDS.indexOf(h) >= 0)
        ? buildFormSelectInput('new-cand-input', h, options, prefillVal)
        : buildFormDatalistInput('new-cand-input', h, options, prefillVal, extraAttr);
      fieldHtml = '<div style="'+spanStyle+'"><div class="modal-label" style="margin-bottom:4px;">'+label+'</div>'+inputHtml+'</div>';
    } else if (isMultilineField) {
      // Memo：像 Excel 儲存格一樣，Enter 直接換下一行，且高度依內容自動變長。
      // Phone Interview Record(HR)／(主管)：不跟著內容自動長高，但也不固定死高度，使用者可以自己拖拉調整要多高。
      var escapedVal = String(prefillVal||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      fieldHtml = '<div style="'+spanStyle+'"><div class="modal-label" style="margin-bottom:4px;">'+label+'</div>'+
        '<textarea class="new-cand-input'+(isPhoneRecord?' ta-scrollable':'')+'" data-field="'+h+'" rows="2" '+(isPhoneRecord?'':'oninput="autoGrowTextarea(this)" ')+
        'style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;font-family:inherit;resize:vertical;'+
        (isPhoneRecord ? 'min-height:70px;' : 'min-height:38px;overflow:hidden;')+'">'+escapedVal+'</textarea></div>';
    } else if (isDateField) {
      // 日期欄位跟搜尋結果卡片一樣有月曆圖示可以點選（見 buildFormDateFieldInput），選完只更新這裡的顯示值，
      // 送出「＋ 新增人選資料」時才會一起存檔；還是可以手動打字，邀約日離開欄位時一樣會自動整理成 YYYY/MM/DD。
      fieldHtml = '<div style="'+spanStyle+'"><div class="modal-label" style="margin-bottom:4px;">'+label+'</div>'+buildFormDateFieldInput('new-cand-input', h, prefillVal, extraAttr)+'</div>';
    } else {
      fieldHtml = '<div style="'+spanStyle+'"><div class="modal-label" style="margin-bottom:4px;">'+label+'</div><input type="text" class="new-cand-input" data-field="'+h+'" value="'+prefillVal+'"'+dupAttr+extraAttr+' style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;"></div>';
    }
    return fieldHtml;
  }

  // 依共用排版（左右兩欄＋下方 Memo/英文成績/是否邀約＋電訪紀錄並排）畫欄位，跟查詢人選卡片共用同一套排版邏輯
  var layout = resolveCandFieldLayout(headers);
  document.getElementById('newCandFields').innerHTML = buildCandLayoutHtml(
    layout,
    function(h){ return buildOneField(h, false); },
    function(h){ return buildOneField(h, true); }
  );

  document.getElementById('newCandFields').querySelectorAll('textarea.new-cand-input:not(.ta-scrollable)').forEach(autoGrowTextarea);
  document.getElementById('newCandDupWarning').style.display = 'none';
  syncNewCandUnitJobOptions('單位'); // 一開始就讓 Job Function 選項包含對照表裡登記的職務（尚未選單位時不限制）
}

// 依內容自動調整 textarea 高度（先歸零再抓 scrollHeight，避免內容變短時高度卡住不縮回去）
function autoGrowTextarea(el) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

// Manager Information 比對：Inviter 欄位有值時，自動把對應的「單位」「Job Function」帶入同一張表單對應的欄位；
// 兩個欄位各自獨立判斷，Manager Information 裡哪個欄位是空白就不帶入那個欄位。
// Inviter 可能是多人（用「、」分隔），以第一位為準
function handleInviterInputChange(el) {
  var firstName = String(el.value||'').split('、')[0].trim();
  var bu = findBUByInviterName(firstName);
  var jf = findJobFunctionByInviterName(firstName);
  if (!bu && !jf) return;
  var container = el.closest('#newCandFields') || el.closest('#addRowModalFields');
  if (!container) return;
  if (bu) {
    var buInput = container.querySelector('[data-field="單位"]');
    if (buInput) applyFieldDisplayValue(buInput, bu);
  }
  if (jf) {
    var jfInput = container.querySelector('[data-field="Job Function"]');
    if (jfInput) applyFieldDisplayValue(jfInput, jf);
  }
}


// 新增人選表單的欄位 selector（資料維護畫面的常駐新增表單）
function getNewCandFormSelector() {
  return '#newCandFields .new-cand-input';
}

// ---- 搜尋全部人選（跨單位）----
// 查詢範圍是 allDataFull（完整、未依單位過濾的名單），不受目前身分的單位權限限制，
// 用來確認其他單位／其他 HR 是否已經約過某個人，避免重複邀約。
// 顯示位置：直接顯示在搜尋框下方（不跳出視窗），欄位排版跟編輯功能都與下方「本單位搜尋結果」完全一致，
// 可以直接編輯這些其他單位的資料（例如補寫電訪紀錄、更新 Result 等）；
// 唯獨不提供「刪除」功能，避免不小心刪掉其他單位的資料，只保留「選取以複製」。
var searchAllCandidatesOpen = false;

function toggleSearchAllCandidates() {
  searchAllCandidatesOpen = !searchAllCandidatesOpen;
  var btn = document.getElementById('searchAllCandidatesBtn');
  if (btn) btn.textContent = searchAllCandidatesOpen ? '✕ 關閉全部單位搜尋結果' : '🔍 搜尋全部人選（含其他單位）';
  renderSearchAllCandidatesResults();
}

function renderSearchAllCandidatesResults() {
  var container = document.getElementById('searchAllCandidatesResults');
  if (!container) return;
  if (!searchAllCandidatesOpen) { container.innerHTML = ''; return; }

  var searchInput = document.getElementById('candQuerySearch');
  var search = (searchInput ? searchInput.value : '').trim().toLowerCase();
  var terms = splitSearchTerms(search);
  if (!terms.length) {
    container.innerHTML = '<div class="empty" style="padding:16px 0;text-align:center;">請在上方輸入姓名或履歷代碼，查詢是否有其他單位約過這位人選</div>';
    return;
  }

  // 本單位（allData）已經在下方顯示過的紀錄，這裡不重複列出，只顯示「其他單位」才有的紀錄
  var scopedRows = {};
  allData.forEach(function(d){ scopedRows[d._row] = true; });
  var matched = allDataFull.filter(function(d){
    if (scopedRows[d._row]) return false;
    var resumeKey = findResumeCodeKey(d);
    return matchesAnySearchTerm(d.Name, terms) || matchesAnySearchTerm(d[resumeKey], terms);
  });

  var header = '<div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin:6px 0 8px;">🔍 其他單位搜尋結果'+(matched.length?'（共 '+matched.length+' 筆，可直接編輯／複製）':'')+'</div>';
  if (!matched.length) {
    container.innerHTML = header + '<div class="empty" style="padding:16px 0;text-align:center;">其他單位沒有符合的人選</div>';
    return;
  }
  container.innerHTML = header + buildCrossUnitCandCardsHtml(matched);
  container.querySelectorAll('textarea:not(.ta-scrollable):not(.ta-fixed)').forEach(autoGrowTextarea);
}

// 輸入姓名或履歷代碼時，即時檢查這位人選是否已經有紀錄，避免重複建檔。
// 注意：這裡故意查「allDataFull」（完整、未依單位過濾的名單），而不是畫面上其他地方用的 allData，
// 這樣即使這位人選是其他單位／其他 HR 已經約過的，也能在這裡看得到、避免不同 HR 重複邀約同一人。
function checkNewCandDuplicate() {
  var name = '', resume = '';
  document.querySelectorAll(getNewCandFormSelector()).forEach(function(inp){
    var f = inp.getAttribute('data-field');
    if (f === 'Name') name = inp.value.trim().toLowerCase();
    if (f && f.indexOf('履歷代碼') >= 0) resume = inp.value.trim().toLowerCase();
  });
  var warnEl = document.getElementById('newCandDupWarning');
  if (!warnEl) return;
  if (!name && !resume) { warnEl.style.display = 'none'; return; }

  var matched = allDataFull.filter(function(d){
    var resumeKey = findResumeCodeKey(d);
    return (name && String(d.Name||'').toLowerCase()===name) || (resume && String(d[resumeKey]||'').toLowerCase()===resume);
  });
  if (matched.length) {
    warnEl.style.display = '';
    // 同一個人可能有多筆歷史紀錄（例如應徵過不同單位／職缺），每一筆都要各自列出來，不要只顯示一筆
    var rowsHtml = matched.map(function(m){
      return '<div style="padding:4px 0;border-top:1px dashed rgba(146,64,14,.25);">'+
        '<b>'+(m.Name||'')+'</b>（'+(m['履歷代碼']||'—')+'）'+
        ' · 單位：'+(m['單位']||'—')+
        ' · Job Function：'+(m['Job Function']||'—')+
        ' · 負責HR：'+(m['負責HR']||'—')+
        ' · 邀約日：'+(m.invite_date||'—')+
        ' · 目前狀態：'+(m.Result||'—')+
      '</div>';
    }).join('');
    warnEl.innerHTML = '⚠️ 已經有 '+matched.length+' 筆相符的紀錄，請確認是否要繼續新增，避免重複建檔／重複邀約：' + rowsHtml;
  } else {
    warnEl.style.display = 'none';
  }
}

// 點選人選資料卡，標記為「要複製的來源」
// 注意：這裡故意查「allDataFull」而不是 allData——搜尋全部人選（跨單位）顯示的紀錄本來就不在
// 目前身分的 allData 範圍內，若只查 allData 會導致跨單位那筆資料選取以複製時失敗。
function selectCandForCopy(row) {
  var cand = allDataFull.find(function(d){ return d._row === row; });
  if (!cand) return;
  selectedCandForCopy = cand;
  renderNewCandSelectedHint();
  if (currentTab === 'maintain') renderCandQuery();
}

// 取消選取：只清掉「要複製的來源」，不會動到新增表單目前已經填的內容
function clearCandForCopy() {
  selectedCandForCopy = null;
  renderNewCandSelectedHint();
  if (currentTab === 'maintain') renderCandQuery();
}

function renderNewCandSelectedHint() {
  var hintEl1 = document.getElementById('newCandSelectedHint');
  if (!hintEl1) return;
  hintEl1.innerHTML = selectedCandForCopy
    ? '已選取「'+(selectedCandForCopy.Name||'')+'」，可用「複製人選資料」套用到新增表單　<span style="cursor:pointer;text-decoration:underline;color:var(--accent);" onclick="clearCandForCopy()">取消選取</span>'
    : '';
}

// 把選取的人選資料套用到新增表單（Name、履歷代碼會一起複製；104_Position 與流程紀錄類欄位不複製）
function applyCopyToNewCandidateForm() {
  if (!selectedCandForCopy) { showToast('請先在下方人選清單點選要複製的人選'); return; }
  var todayStr = getTodayDateStr();
  document.querySelectorAll(getNewCandFormSelector()).forEach(function(inp){
    var f = inp.getAttribute('data-field');
    var isInviteDate = (f === 'invite_date' || f === 'invite date');
    var isPosition = f.indexOf('104') >= 0;
    if (isInviteDate) { applyFieldDisplayValue(inp, todayStr); return; }
    if (isPosition || COPY_CLEAR_FIELDS.indexOf(f) >= 0) { applyFieldDisplayValue(inp, ''); return; }
    applyFieldDisplayValue(inp, selectedCandForCopy[f] || '');
    if (inp.tagName === 'TEXTAREA' && !inp.classList.contains('ta-scrollable')) autoGrowTextarea(inp);
  });
  refreshNewCandInviterOptions(); // 複製過來的單位可能跟原本不同，重新篩一次 Inviter 選項
  showToast('✓ 已複製「'+(selectedCandForCopy.Name||'')+'」的資料，可修改後再新增');
  checkNewCandDuplicate();
}

function clearNewCandidateForm() {
  selectedCandForCopy = null;
  renderNewCandSelectedHint();
  renderNewCandidateFields();
  renderCandQuery();
}

async function submitNewCandidateForm() {
  var requiredFields = ['Name','Result','invite_date','單位'];
  var headers = maintainHeaders['Candidate Records'] || [];
  var values = {};
  var missing = [];
  document.querySelectorAll('#newCandFields .new-cand-input').forEach(function(inp){
    var field = inp.getAttribute('data-field');
    var val = inp.value.trim();
    if (val && (MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0)) {
      val = normalizeDateForSave(field, val);
    }
    values[field] = val;
    if (requiredFields.indexOf(field) >= 0 && !val) missing.push(field);
  });
  if (missing.length) { showToast('請填寫必填欄位：'+missing.join('、')); return; }

  saveLastUsedHR(values['負責HR']);
  var orderedValues = headers.map(function(h){ return values[h] || ''; });
  showToast('新增中...', true);
  try {
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent('Candidate Records') +
      '&values=' + encodeURIComponent(JSON.stringify(orderedValues));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
  } catch(e) {
    // no-cors 模式下讀不到伺服器實際的成功/失敗狀態，這裡會失敗通常代表連線層級的問題（例如完全連不上網路），
    // 這種情況才保留表單內容，讓使用者確認後可以重新送出一次。
    showToast('❌ 新增失敗，請確認網路連線後再試一次：'+e.message);
    return;
  }

  // 寫入的請求已經送出去了，不管接下來「重新整理畫面」有沒有成功，「新增人選」表單都要先清空、
  // 恢復成可以繼續新增下一位的狀態——不要讓剛剛填過的資料一直卡在畫面上（這是本次要修的問題）。
  showToast('✓ 已新增人選資料');
  selectedCandForCopy = null;
  renderNewCandSelectedHint();
  renderNewCandidateFields();
  renderCandQuery();

  try {
    // 新增人選只會動到 Candidate Records，只要重新抓 core 資料就好，
    // 不需要像 fetchData() 一樣把「這個瀏覽器之前已經載入過」的其他資源（Headcount／市場薪資／排程／權限）
    // 全部一起重抓一次——那些跟新增人選完全無關，只會多等好幾秒。
    await fetchCoreData();
    renderAll();
  } catch(e) {
    // 這裡失敗只代表「畫面重新整理」沒成功，不代表剛剛新增失敗——人選已經送出存檔了，
    // 之後背景自動同步（或手動重新整理）就會補上最新資料，不需要因此讓使用者重填一次表單。
    showToast('⚠️ 已新增，但畫面重新整理失敗，稍後會自動再同步一次');
  }
}

function addMaintainRow() {
  var records = getMaintainRecords(maintainSheet);
  var headers = maintainHeaders[maintainSheet] || (records.length ? Object.keys(records[0]).filter(function(k){return k!=='_row';}) : []);
  if (!headers.length) { showToast('找不到欄位資訊，無法新增'); return; }

  document.getElementById('addRowModalSub').textContent = '新增至「'+maintainSheet+'」，填寫後會直接寫入試算表';
  var requiredFields = maintainSheet === 'Headcount Records' ? ['Division'] : maintainSheet === 'Market Salary Records' ? ['Company'] : ['Name','Result'];
  var dropdowns = MAINTAIN_DROPDOWNS[maintainSheet] || {};

  document.getElementById('addRowModalFields').innerHTML = headers.map(function(h){
    var isRequired = requiredFields.indexOf(h) >= 0;
    var label = h + (isRequired ? ' <span style="color:#EF4444;">*</span>' : '');
    if (dropdowns[h]) {
      var options = dropdowns[h]();
      return '<div><div class="modal-label" style="margin-bottom:4px;">'+label+'</div>'+buildFormDatalistInput('add-row-input', h, options, '')+'</div>';
    }
    return '<div><div class="modal-label" style="margin-bottom:4px;">'+label+'</div><input type="text" data-field="'+h+'" class="add-row-input" style="width:100%;font-size:13px;padding:7px 10px;border:1.5px solid var(--border);border-radius:8px;box-sizing:border-box;"></div>';
  }).join('');

  document.querySelector('#addRowModal .modal').classList.remove('modal-wide');
  document.getElementById('addRowModalFields').classList.remove('cand-new-fields-grid');
  document.getElementById('addRowModal').style.display = 'flex';
}

// Headcount Overview 各單位區塊表格的刪除按鈕：直接刪除 Headcount Records 裡的這一列
// 明確指定 sheet 為 'Headcount Records'（不能沿用 maintainSheet，因為使用者可能同時停留在其他分頁，maintainSheet 未必是 Headcount Records）
async function deleteHeadcountRow(row) {
  if (!confirm('確定要刪除這筆 Headcount 資料嗎？此動作無法復原。')) return;
  showToast('刪除中...', true);
  try {
    var url = APPS_SCRIPT_URL + '?action=deleteRow&sheet=' + encodeURIComponent('Headcount Records') + '&row=' + encodeURIComponent(row);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    hcRawData = hcRawData.filter(function(r){ return String(r._row) !== String(row); });
    renderHeadcount();
    await fetchData();
    renderHeadcount();
    showToast('✓ 已刪除');
  } catch(e) {
    showToast('❌ 刪除失敗：'+e.message);
  }
}

// Headcount Overview 各單位區塊的「＋ 新增 Headcount」：不跳出視窗，直接在這個 Division 卡片裡多一列
// 可以填寫的表格（跟 Excel 直接多一列的操作方式一樣），送出後才真的寫入 Headcount Records。
function toggleHcInlineAdd(division) {
  hcInlineAddDivision = (hcInlineAddDivision === division) ? null : division;
  renderHeadcount();
}

function cancelHcInlineAdd() {
  hcInlineAddDivision = null;
  renderHeadcount();
}

function buildHcInlineAddRowHtml(groupName) {
  var headers = maintainHeaders['Headcount Records'] || [];
  if (!headers.length) return '';
  var dropdowns = MAINTAIN_DROPDOWNS['Headcount Records'] || {};
  // 依單位查看時，卡片固定是 Division，另一個必填欄位是 Job Function；依職務查看時反過來，
  // 卡片固定是 Job Function，另一個必填欄位是 Division——跟 renderHeadcount 的分組主軸保持一致。
  var scopeIsJob = reportScopeMode === 'job';
  var fixedFieldName = scopeIsJob ? 'Job Function' : 'Division';
  var otherFieldName = scopeIsJob ? 'Division' : 'Job Function';
  var fixedKey = headers.find(function(h){return h.trim()===fixedFieldName;}) || fixedFieldName;
  // 卡片固定的分組欄位不用再填一次；PS 開頭的內部欄位維持隱藏，其餘欄位（含 Division／Job Function 另一欄）都可以直接填。
  var fields = headers.filter(function(h){ return h && h !== fixedKey && !h.includes('PS'); });

  // 另一個分組欄位移到「急缺」跟下一欄（開缺日／Requisition Date）中間，並設為必填欄位
  var otherFieldMatch = fields.find(function(h){ return h.trim()===otherFieldName; });
  if (otherFieldMatch) {
    fields = fields.filter(function(h){ return h !== otherFieldMatch; });
    var urgentIdx = fields.findIndex(function(h){ return h.trim()==='急缺'; });
    fields.splice(urgentIdx >= 0 ? urgentIdx + 1 : fields.length, 0, otherFieldMatch);
  }
  var inlineRequiredFields = [otherFieldName];

  var headHtml = fields.map(function(h){
    var isReq = inlineRequiredFields.indexOf(h.trim()) >= 0;
    return '<th style="font-size:10px;font-weight:600;color:var(--text-tertiary);text-align:left;padding:3px 7px;white-space:nowrap;">'+h+(isReq?' <span style="color:#EF4444;">*</span>':'')+'</th>';
  }).join('');

  var cellsHtml = fields.map(function(h){
    var cellInner;
    if ((CHECKBOX_FIELDS_BY_SHEET['Headcount Records']||[]).indexOf(h) >= 0) {
      // 急缺：新增列時預設不勾選
      cellInner = '<input type="checkbox" data-field="'+h+'" class="hc-inline-new-input" style="width:16px;height:16px;cursor:pointer;">';
    } else if ((STRICT_SELECT_FIELDS_BY_SHEET['Headcount Records']||[]).indexOf(h) >= 0) {
      // 開缺理由：嚴格單選，不能自己新增
      cellInner = buildFormSelectInput('hc-inline-new-input', h, dropdowns[h] ? dropdowns[h]() : [], '');
    } else if (dropdowns[h] && HC_CHECKBOX_DROPDOWN_FIELDS.indexOf(h) >= 0) {
      cellInner = buildFormInviterMultiSelectInput('hc-inline-new-input', h, dropdowns[h](), '');
    } else if (dropdowns[h]) {
      cellInner = buildFormDatalistInput('hc-inline-new-input', h, dropdowns[h](), '');
    } else if (MAINTAIN_DATEONLY_FIELDS.indexOf(h) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(String(h||'').trim()) >= 0) {
      // Requisition Date 等日期欄位改用原生月曆選擇器，跟表格內既有列的編輯體驗一致
      cellInner = '<input type="date" data-field="'+h+'" class="hc-inline-new-input" style="width:100%;font-size:12px;padding:6px 7px;border:1.5px solid var(--border);border-radius:6px;box-sizing:border-box;">';
    } else {
      cellInner = '<input type="text" data-field="'+h+'" class="hc-inline-new-input" style="width:100%;font-size:12px;padding:6px 7px;border:1.5px solid var(--border);border-radius:6px;box-sizing:border-box;">';
    }
    return '<td style="padding:3px;min-width:110px;">'+cellInner+'</td>';
  }).join('');

  var groupLabel = (scopeIsJob ? 'Job Function：' : '')+String(groupName).replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return '<div style="border:1.5px dashed var(--accent);border-radius:8px;margin-bottom:12px;padding:10px;">'+
    '<div style="font-size:11px;font-weight:600;color:var(--accent);margin-bottom:6px;">✏️ 新增一筆 Headcount（'+groupLabel+'）</div>'+
    '<div class="hc-scroll-wrap" style="overflow-x:auto;">'+
      '<table style="border-collapse:collapse;">'+
        '<thead><tr>'+headHtml+'</tr></thead>'+
        '<tbody><tr id="hcInlineAddRow">'+cellsHtml+'</tr></tbody>'+
      '</table>'+
    '</div>'+
    '<div style="display:flex;gap:8px;margin-top:8px;">'+
      '<button class="refresh-btn" style="margin-left:0;color:var(--accent);border-color:var(--accent);" onclick="submitHcInlineNewRow()">✓ 新增</button>'+
      '<button class="refresh-btn" style="margin-left:0;" onclick="cancelHcInlineAdd()">✕ 取消</button>'+
    '</div>'+
  '</div>';
}

async function submitHcInlineNewRow() {
  var groupVal = hcInlineAddDivision;
  if (!groupVal) return;
  var headers = maintainHeaders['Headcount Records'] || [];
  // 依單位查看時，這張卡片固定寫入 Division；依職務查看時，這張卡片固定寫入 Job Function，另一欄則是必填欄位
  var scopeIsJob = reportScopeMode === 'job';
  var fixedFieldName = scopeIsJob ? 'Job Function' : 'Division';
  var otherFieldName = scopeIsJob ? 'Division' : 'Job Function';
  var fixedKey = headers.find(function(h){return h.trim()===fixedFieldName;}) || fixedFieldName;
  var otherKey = headers.find(function(h){return h.trim()===otherFieldName;}) || otherFieldName;
  var values = {};
  values[fixedKey] = groupVal;
  document.querySelectorAll('#hcInlineAddRow .hc-inline-new-input').forEach(function(inp){
    var field = inp.getAttribute('data-field');
    var val;
    if (inp.type === 'checkbox') {
      // 急缺：checkbox 沒勾就存 FALSE，跟 Google 試算表原生核取方塊的布林值一致
      val = inp.checked ? 'TRUE' : 'FALSE';
    } else {
      val = inp.value.trim();
      if (val && (MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0)) {
        val = normalizeDateForSave(field, val);
      }
    }
    values[field] = val;
  });

  if (!String(values[otherKey]||'').trim()) { showToast('請填寫必填欄位：'+otherFieldName); return; }

  var orderedValues = headers.map(function(h){ return values[h] || ''; });
  hcInlineAddDivision = null;
  renderHeadcount(); // 先收起新增列，不用等網路回應
  showToast('新增中...', true);
  try {
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent('Headcount Records') +
      '&values=' + encodeURIComponent(JSON.stringify(orderedValues));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'hc') renderHeadcount();
    showToast('✓ 已新增 Headcount 資料');
  } catch(e) {
    showToast('❌ 新增失敗：'+e.message);
  }
}

function closeAddRowModal() {
  document.getElementById('addRowModal').style.display = 'none';
  document.querySelector('#addRowModal .modal').classList.remove('modal-wide');
}

function handleAddRowModalSubmit() {
  submitAddRow();
}

async function submitAddRow() {
  var targetSheet = maintainSheet;
  var headers = maintainHeaders[targetSheet] || [];
  var requiredFields = targetSheet === 'Headcount Records' ? ['Division'] : targetSheet === 'Market Salary Records' ? ['Company'] : ['Name','Result'];

  var values = {};
  var missing = [];
  document.querySelectorAll('#addRowModalFields .add-row-input').forEach(function(inp){
    var field = inp.getAttribute('data-field');
    var val = inp.value.trim();
    if (val && (MAINTAIN_DATE_FIELDS.indexOf(field) >= 0 || MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0)) {
      val = normalizeDateForSave(field, val);
    }
    values[field] = val;
    if (requiredFields.indexOf(field) >= 0 && !val) missing.push(field);
  });

  if (missing.length) {
    showToast('請填寫必填欄位：'+missing.join('、'));
    return;
  }

  var orderedValues = headers.map(function(h){ return values[h] || ''; });
  closeAddRowModal();
  showToast('新增中...', true);
  try {
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent(targetSheet) +
      '&values=' + encodeURIComponent(JSON.stringify(orderedValues));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'maintain') renderMaintain();
    showToast('✓ 已新增一列');
  } catch(e) {
    showToast('❌ 新增失敗：'+e.message);
  }
}

async function deleteMaintainRow(row) {
  if (!confirm('確定要刪除這一列嗎？此動作無法復原。')) return;
  var statusEl = document.getElementById('maintainStatus');
  if (statusEl) statusEl.textContent = '刪除中...';
  showToast('刪除中...', true);
  // Candidate Records 帶上履歷代碼，避免中途有其他人選被刪除、列號跑掉時，刪錯人選的資料。
  var verifyKey = '';
  if (maintainSheet === 'Candidate Records') {
    var recToDelete = allData.find(function(d){ return String(d._row) === String(row); }) || allDataFull.find(function(d){ return String(d._row) === String(row); });
    if (recToDelete) verifyKey = String(recToDelete[findResumeCodeKey(recToDelete)]||'').trim();
  }
  try {
    var url = APPS_SCRIPT_URL + '?action=deleteRow&sheet=' + encodeURIComponent(maintainSheet) + '&row=' + encodeURIComponent(row) +
      (verifyKey ? ('&verifyKey=' + encodeURIComponent(verifyKey)) : '');
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'maintain') { if (maintainSheet==='Candidate Records') renderCandQuery(); else renderMaintain(); }
    if (statusEl) { statusEl.textContent = '✓ 已刪除'; setTimeout(function(){statusEl.textContent='';}, 2000); }
    showToast('✓ 已刪除');
  } catch(e) {
    if (statusEl) statusEl.textContent = '❌ 刪除失敗：'+e.message;
    showToast('❌ 刪除失敗：'+e.message);
  }
}

// ===== 面試時間協調 =====
function openScheduleModal() {
  document.getElementById('schedCandSearch').value = '';
  document.getElementById('schedRound').value = '電訪';
  populateManagerBUOptions();
  resetManagerSelects();
  scheduleManagerList = [];
  renderManagerTags();
  populateCreatorDatalist();
  // 帶入上一次建立邀約的人，避免同一人連續建立多筆時要重複輸入；如果這次是別人建立，直接改掉即可
  var lastCreator = getLastCreator();
  document.getElementById('schedCreatorName').value = lastCreator ? lastCreator.name : '';
  document.getElementById('schedCreatorEmail').value = lastCreator ? lastCreator.email : '';
  document.getElementById('scheduleModal').style.display = 'flex';
}

function closeScheduleModal() {
  document.getElementById('scheduleModal').style.display = 'none';
}

// ---- 邀請多位主管：加入清單後一次寄信 ----
var scheduleManagerList = [];

function renderManagerTags() {
  var wrap = document.getElementById('schedManagerTags');
  if (!wrap) return;
  if (!scheduleManagerList.length) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = scheduleManagerList.map(function(m, idx){
    return '<span style="display:inline-flex;align-items:center;gap:6px;background:var(--bg);border:1px solid var(--border);border-radius:20px;padding:4px 6px 4px 12px;font-size:12px;">'+
      (m.name||'（未命名）')+'（'+(m.email||'')+'）'+
      '<button onclick="removeManagerFromScheduleList('+idx+')" style="border:none;background:none;cursor:pointer;color:var(--text-tertiary);font-size:14px;line-height:1;padding:2px;">✕</button>'+
    '</span>';
  }).join('');
}

function addManagerToScheduleList() {
  var info = getSelectedManagerInfo();
  if (!info.name) { showToast('請選擇或輸入主管姓名'); return; }
  if (!info.email) { showToast('請選擇或輸入主管 Email'); return; }
  if (scheduleManagerList.some(function(m){ return m.email.toLowerCase() === info.email.toLowerCase(); })) {
    showToast('這位主管已經在清單裡了');
    return;
  }
  scheduleManagerList.push({ name: info.name, email: info.email });
  renderManagerTags();
  // 清空目前的選擇，方便繼續加入下一位主管
  resetManagerSelects();
}

function removeManagerFromScheduleList(idx) {
  scheduleManagerList.splice(idx, 1);
  renderManagerTags();
}

// ---- 主管名冊：BU → 主管 → Email（資料來源：Manager Email 工作表）----
function populateManagerBUOptions() {
  var sel = document.getElementById('schedManagerBU');
  if (!sel) return;
  var bus = [...new Set(managerDirectoryData.map(function(m){return String(m.BU||'').trim();}))].filter(Boolean).sort();
  sel.innerHTML = '<option value="">請選擇單位...</option>' +
    bus.map(function(b){return '<option value="'+b.replace(/"/g,'&quot;')+'">'+b+'</option>';}).join('') +
    '<option value="__other__">其他（不在名冊中，手動輸入）</option>';
}

function resetManagerSelects() {
  document.getElementById('schedManagerBU').value = '';
  document.getElementById('schedManagerSelect').innerHTML = '<option value="">請先選擇單位...</option>';
  document.getElementById('schedManagerNameManual').value = '';
  document.getElementById('schedManagerManualWrap').style.display = 'none';
  document.getElementById('schedManagerEmail').value = '';
}

function onSchedManagerBUChange() {
  var bu = document.getElementById('schedManagerBU').value;
  var sel = document.getElementById('schedManagerSelect');
  var manualWrap = document.getElementById('schedManagerManualWrap');
  var emailEl = document.getElementById('schedManagerEmail');
  document.getElementById('schedManagerNameManual').value = '';
  emailEl.value = '';

  if (!bu) {
    sel.innerHTML = '<option value="">請先選擇單位...</option>';
    sel._managers = [];
    manualWrap.style.display = 'none';
    return;
  }
  if (bu === '__other__') {
    sel.innerHTML = '<option value="__other__">（不在名冊中，請於下方手動輸入）</option>';
    sel.value = '__other__';
    sel._managers = [];
    manualWrap.style.display = '';
    return;
  }
  var managers = managerDirectoryData.filter(function(m){ return String(m.BU||'').trim() === bu; });
  sel.innerHTML = '<option value="">請選擇主管...</option>' +
    managers.map(function(m, idx){ return '<option value="'+idx+'">'+m.Name+'</option>'; }).join('') +
    '<option value="__other__">其他（不在名冊中，手動輸入）</option>';
  sel._managers = managers;
  manualWrap.style.display = 'none';
}

function onSchedManagerSelectChange() {
  var sel = document.getElementById('schedManagerSelect');
  var val = sel.value;
  var manualWrap = document.getElementById('schedManagerManualWrap');
  var emailEl = document.getElementById('schedManagerEmail');

  if (val === '__other__') {
    manualWrap.style.display = '';
    emailEl.value = '';
    return;
  }
  manualWrap.style.display = 'none';
  var managers = sel._managers || [];
  var idx = parseInt(val);
  emailEl.value = (!isNaN(idx) && managers[idx]) ? (managers[idx].Email || '') : '';
}

function getSelectedManagerInfo() {
  var buSel = document.getElementById('schedManagerBU');
  var mgrSel = document.getElementById('schedManagerSelect');
  var emailEl = document.getElementById('schedManagerEmail');
  var manualNameEl = document.getElementById('schedManagerNameManual');
  var bu = buSel.value;

  if (bu === '__other__' || mgrSel.value === '__other__') {
    return {
      bu: bu === '__other__' ? '' : bu,
      name: (manualNameEl.value||'').trim(),
      email: (emailEl.value||'').trim()
    };
  }
  var managers = mgrSel._managers || [];
  var idx = parseInt(mgrSel.value);
  var m = (!isNaN(idx) && managers[idx]) ? managers[idx] : null;
  return { bu: bu, name: m ? m.Name : '', email: m ? m.Email : '' };
}

// ---- 建立人（你）：沿用歷史紀錄自動記住 Email ----
function buildNameEmailDirectory_(nameKey, emailKey) {
  var map = {};
  scheduleData.forEach(function(r){
    var nm = String(r[nameKey]||'').trim();
    var em = String(r[emailKey]||'').trim();
    if (!nm || !em) return;
    map[nm] = em;
  });
  return map;
}

function getCreatorDirectory() { return buildNameEmailDirectory_('CreatedByName','CreatedByEmail'); }

function getLastCreator() {
  for (var i = scheduleData.length - 1; i >= 0; i--) {
    var r = scheduleData[i];
    if (r.CreatedByName && r.CreatedByEmail) return {name: r.CreatedByName, email: r.CreatedByEmail};
  }
  return null;
}

function populateCreatorDatalist() {
  var list = document.getElementById('schedCreatorNameList');
  if (!list) return;
  var names = Object.keys(getCreatorDirectory()).sort();
  list.innerHTML = names.map(function(n){ return '<option value="'+n.replace(/"/g,'&quot;')+'">'; }).join('');
}

function autofillCreatorEmail() {
  var nameEl = document.getElementById('schedCreatorName');
  var emailEl = document.getElementById('schedCreatorEmail');
  if (!nameEl || !emailEl) return;
  var name = (nameEl.value||'').trim();
  var dir = getCreatorDirectory();
  if (name && dir[name]) {
    emailEl.value = dir[name];
  }
}

async function submitCreateSchedule() {
  var search = (document.getElementById('schedCandSearch').value||'').trim().toLowerCase();
  // 如果使用者填了主管欄位但忘記按「＋加入」，先幫忙加入一次，避免白填
  if (!scheduleManagerList.length) {
    var current = getSelectedManagerInfo();
    if (current.name && current.email) scheduleManagerList.push({name: current.name, email: current.email});
  }
  var creatorEmail = (document.getElementById('schedCreatorEmail').value||'').trim();
  var creatorName = (document.getElementById('schedCreatorName').value||'').trim();
  if (!search) { showToast('請輸入人選姓名或履歷代碼'); return; }
  if (!creatorEmail) { showToast('請輸入你的 Email，主管回信時才會寄到你的信箱'); return; }
  if (!scheduleManagerList.length) { showToast('請至少加入一位主管'); return; }
  var matched = allData.filter(function(d){
    var resumeKey = findResumeCodeKey(d);
    return String(d.Name||'').toLowerCase().includes(search) || String(d[resumeKey]||'').toLowerCase().includes(search);
  });
  if (!matched.length) { showToast('找不到符合的人選'); return; }
  if (matched.length > 1) { showToast('找到 '+matched.length+' 筆符合的人選，請輸入更精確的姓名或履歷代碼'); return; }
  var cand = matched[0];
  var resumeKey2 = findResumeCodeKey(cand);
  var managersToSend = scheduleManagerList.slice();
  closeScheduleModal();
  showToast('建立中，正在寄信給 '+managersToSend.length+' 位主管...');
  try {
    var url = APPS_SCRIPT_URL + '?action=createSchedule'
      + '&resumeCode=' + encodeURIComponent(cand[resumeKey2]||'')
      + '&name=' + encodeURIComponent(cand.Name||'')
      + '&bu=' + encodeURIComponent(cand['單位']||'')
      + '&jobFunction=' + encodeURIComponent(cand['Job Function']||'')
      + '&round=' + encodeURIComponent(document.getElementById('schedRound').value||'')
      + '&managers=' + encodeURIComponent(JSON.stringify(managersToSend))
      + '&createdByName=' + encodeURIComponent(creatorName)
      + '&createdByEmail=' + encodeURIComponent(creatorEmail)
      + '&createdBy=' + encodeURIComponent(userRole||'');
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'schedule') renderSchedule();
    showToast('✓ 已建立邀約並寄信給 '+managersToSend.length+' 位主管');
  } catch(e) {
    showToast('❌ 建立失敗：'+e.message);
  }
}

function getManagerScheduleLink(token) {
  return APPS_SCRIPT_URL + '?action=managerSchedulePage&token=' + encodeURIComponent(token);
}

function copyManagerLink(btn) {
  var link = btn.getAttribute('data-link');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link).then(function(){ showToast('✓ 已複製主管填寫連結'); }).catch(function(){ prompt('請手動複製連結：', link); });
  } else {
    prompt('請手動複製連結：', link);
  }
}

async function saveCandAvailability(btn) {
  var token = btn.getAttribute('data-token');
  var textarea = document.querySelector('.sched-cand-input[data-token="'+token+'"]');
  var text = textarea ? textarea.value : '';
  showToast('儲存中...');
  try {
    var url = APPS_SCRIPT_URL + '?action=updateCandidateAvailability&token=' + encodeURIComponent(token) + '&text=' + encodeURIComponent(text);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'schedule') renderSchedule();
    showToast('✓ 已儲存候選人／HR 方便時間');
  } catch(e) {
    showToast('❌ 儲存失敗：'+e.message);
  }
}

async function saveFinalTime(btn) {
  var token = btn.getAttribute('data-token');
  var input = document.querySelector('.sched-final-input[data-token="'+token+'"]');
  var text = input ? input.value.trim() : '';
  if (!text) { showToast('請先輸入最終確認時間'); return; }
  showToast('儲存中...');
  try {
    var url = APPS_SCRIPT_URL + '?action=updateFinalTime&token=' + encodeURIComponent(token) + '&text=' + encodeURIComponent(text);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'schedule') renderSchedule();
    showToast('✓ 已標記最終確認時間，請自行通知三方');
  } catch(e) {
    showToast('❌ 儲存失敗：'+e.message);
  }
}

// Recruiter/BP 直接在後台代填主管方便時間（不透過寄信連結）
async function saveManagerAvailability(btn) {
  var token = btn.getAttribute('data-token');
  var textarea = document.querySelector('.sched-mgr-input[data-token="'+token+'"]');
  var text = textarea ? textarea.value : '';
  showToast('儲存中...');
  try {
    var url = APPS_SCRIPT_URL + '?action=updateManagerAvailability&token=' + encodeURIComponent(token) + '&text=' + encodeURIComponent(text);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchData();
    if (currentTab === 'schedule') renderSchedule();
    showToast('✓ 已儲存主管方便時間');
  } catch(e) {
    showToast('❌ 儲存失敗：'+e.message);
  }
}

// ---- 簡易日期／時段關鍵字比對（僅供參考提示，非精準比對，請務必人工再次確認）----
function extractDateHints(text) {
  text = String(text||'');
  var hints = [];
  var m;
  var dateRegex = /(\d{1,2})[\/\-月](\d{1,2})日?/g;
  while ((m = dateRegex.exec(text))) {
    var month = parseInt(m[1]), day = parseInt(m[2]);
    if (month>=1 && month<=12 && day>=1 && day<=31) hints.push(month+'/'+day);
  }
  var weekdayRegex = /(週|周|禮拜|星期)([一二三四五六日天])/g;
  while ((m = weekdayRegex.exec(text))) hints.push('週'+m[2]);
  return [...new Set(hints)];
}

// 抓出文字中的時間段，例如 9:30~11:00、15:00-17:30、9:30到11:00
function extractTimeRanges(text) {
  text = String(text||'');
  var ranges = [];
  var re = /(\d{1,2}):(\d{2})\s*[~\-–到至]\s*(\d{1,2}):(\d{2})/g;
  var m;
  while ((m = re.exec(text))) {
    var start = parseInt(m[1])*60 + parseInt(m[2]);
    var end = parseInt(m[3])*60 + parseInt(m[4]);
    if (end > start) ranges.push({start:start, end:end});
  }
  return ranges;
}

function minutesToHHMM(mins) {
  var h = Math.floor(mins/60), m = mins%60;
  return (h<10?'0'+h:h)+':'+(m<10?'0'+m:m);
}

// 找出雙方時間段裡實際重疊的區間（例如 9:00~11:00 跟 10:00~12:00 → 重疊 10:00~11:00）
function findOverlappingTimeRanges(textA, textB) {
  var a = extractTimeRanges(textA);
  var b = extractTimeRanges(textB);
  var hints = [];
  a.forEach(function(ra){
    b.forEach(function(rb){
      var start = Math.max(ra.start, rb.start);
      var end = Math.min(ra.end, rb.end);
      if (end > start) hints.push(minutesToHHMM(start)+'~'+minutesToHHMM(end));
    });
  });
  return [...new Set(hints)];
}

function findSuggestedOverlap(managerText, candidateText) {
  if (!managerText || !candidateText) return [];
  var mgrHints = extractDateHints(managerText);
  var candHints = extractDateHints(candidateText);
  var dateOverlap = mgrHints.filter(function(h){ return candHints.indexOf(h) >= 0; });
  var timeOverlap = findOverlappingTimeRanges(managerText, candidateText);
  return dateOverlap.concat(timeOverlap);
}

function scheduleStatusStyle(status) {
  if (status === '已確認') return {bg:'var(--teal-bg)', text:'var(--teal-text)'};
  if (status === '待比對確認') return {bg:'#EEF2FF', text:'var(--accent)'};
  if (status === '等待候選人時間' || status === '等待主管填寫') return {bg:'var(--amber-bg)', text:'var(--amber-text)'};
  return {bg:'var(--gray-bg)', text:'var(--gray-text)'};
}

function groupScheduleData() {
  var groups = {};
  var order = [];
  scheduleData.forEach(function(r){
    var gid = r.GroupId || r.Token; // 舊資料沒有 GroupId 的話，自己單獨成一組
    if (!groups[gid]) {
      groups[gid] = { key: gid, name: r.Name, jobFunction: r.JobFunction, round: r.Round,
        createdAt: r.CreatedAt, createdByName: r.CreatedByName, createdByEmail: r.CreatedByEmail, rows: [] };
      order.push(gid);
    }
    groups[gid].rows.push(r);
  });
  return order.map(function(gid){ return groups[gid]; });
}

function renderSchedule() {
  var container = document.getElementById('scheduleList');
  if (!container) return;
  if (!scheduleData.length) {
    container.innerHTML = '<div class="empty" style="padding:30px 0;text-align:center;">尚無面試時間邀約，點擊右上角「＋ 建立面試時間邀約」開始</div>';
    return;
  }
  var groups = groupScheduleData().sort(function(a,b){
    return String(b.createdAt||'').localeCompare(String(a.createdAt||''));
  });

  container.innerHTML = groups.map(function(g){
    var repToken = g.rows[0].Token;
    var candText = g.rows[0].CandidateAvailability || '';
    var candTokenSafe = String(repToken).replace(/"/g,'&quot;');

    var managerBlocks = g.rows.map(function(r){
      var overlap = findSuggestedOverlap(r.ManagerAvailability, candText);
      var st = scheduleStatusStyle(r.Status);
      var link = getManagerScheduleLink(r.Token);
      var tokenSafe = String(r.Token||'').replace(/"/g,'&quot;');
      return '<div style="border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin-bottom:10px;">'+
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px;">'+
          '<div style="font-size:13px;font-weight:600;">👤 '+(r.ManagerName||'—')+' <span style="font-weight:400;font-size:11px;color:var(--text-tertiary);">'+(r.ManagerEmail||'')+'</span></div>'+
          '<span style="font-size:11px;font-weight:600;padding:3px 10px;border-radius:10px;background:'+st.bg+';color:'+st.text+';white-space:nowrap;">'+(r.Status||'')+'</span>'+
        '</div>'+
        '<div style="margin-bottom:8px;">'+
          '<div style="font-size:10px;font-weight:600;color:var(--text-tertiary);margin-bottom:4px;">主管方便時間（可直接在這裡代填，或等主管透過信件連結自己填寫）</div>'+
          '<textarea data-token="'+tokenSafe+'" class="sched-mgr-input" placeholder="例如：7/3(四) 9:30~11:00" style="width:100%;font-size:12px;padding:8px 10px;border:1.5px solid var(--border);border-radius:8px;min-height:40px;font-family:inherit;resize:vertical;box-sizing:border-box;">'+(r.ManagerAvailability||'')+'</textarea>'+
        '</div>'+
        (overlap.length
          ? '<div style="font-size:12px;background:var(--teal-bg);color:var(--teal-text);padding:8px 10px;border-radius:8px;margin-bottom:8px;">💡 系統偵測到可能重疊：<b>'+overlap.join('、')+'</b>（僅供參考，請人工再次確認實際時間）</div>'
          : (r.ManagerAvailability && candText
            ? '<div style="font-size:12px;background:var(--amber-bg);color:var(--amber-text);padding:8px 10px;border-radius:8px;margin-bottom:8px;">⚠️ 系統無法自動判斷共同時段，請人工比對主管與候選人的時間文字</div>'
            : ''))+
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">'+
          '<button class="refresh-btn" style="margin-left:0;" data-token="'+tokenSafe+'" onclick="saveManagerAvailability(this)">儲存主管時間</button>'+
          '<button class="refresh-btn" style="margin-left:0;" data-link="'+link+'" onclick="copyManagerLink(this)">複製主管填寫連結</button>'+
          '<input type="text" class="sched-final-input" data-token="'+tokenSafe+'" placeholder="最終確認時間" value="'+(r.FinalConfirmedTime||'').toString().replace(/"/g,'&quot;')+'" style="flex:1;min-width:150px;font-size:12px;padding:6px 10px;border:1.5px solid var(--border);border-radius:8px;">'+
          '<button class="lock-btn" style="width:auto;margin-top:0;padding:6px 14px;" data-token="'+tokenSafe+'" onclick="saveFinalTime(this)">確認此時間</button>'+
        '</div>'+
      '</div>';
    }).join('');

    return '<div class="mini-card" style="padding:18px 20px;margin-bottom:16px;">'+
      '<div style="margin-bottom:12px;">'+
        '<div style="font-size:15px;font-weight:700;">'+(g.name||'')+' <span style="font-weight:400;font-size:12px;color:var(--text-secondary);">'+(g.jobFunction||'')+(g.round?' · '+g.round:'')+'</span></div>'+
        '<div style="font-size:11px;color:var(--text-tertiary);margin-top:2px;">建立人：'+(g.createdByName||'—')+(g.createdByEmail?'（'+g.createdByEmail+'）':'')+' ・ 共邀請 '+g.rows.length+' 位主管</div>'+
      '</div>'+
      '<div style="margin-bottom:14px;">'+
        '<div style="font-size:10px;font-weight:600;color:var(--text-tertiary);margin-bottom:4px;">候選人／HR 方便時間（會套用到下面全部主管）</div>'+
        '<textarea data-token="'+candTokenSafe+'" class="sched-cand-input" placeholder="電訪／Line 詢問候選人後，在此輸入方便時間" style="width:100%;font-size:12px;padding:8px 10px;border:1.5px solid var(--border);border-radius:8px;min-height:40px;font-family:inherit;resize:vertical;box-sizing:border-box;">'+candText+'</textarea>'+
        '<div style="margin-top:6px;"><button class="refresh-btn" style="margin-left:0;" data-token="'+candTokenSafe+'" onclick="saveCandAvailability(this)">儲存候選人／HR 時間</button></div>'+
      '</div>'+
      managerBlocks+
    '</div>';
  }).join('');
}

// ===== 註冊每個篩選對應要重新渲染的畫面 =====
registerMultiFilterRerender('kb-bu', renderKanban);
registerMultiFilterRerender('kb-job', renderKanban);
registerMultiFilterRerender('cs-result', renderCandidateSearch);
registerMultiFilterRerender('ov-bu', renderOverview);
registerMultiFilterRerender('ov-job', renderOverview);
registerMultiFilterRerender('tr-bu', renderTrends);
registerMultiFilterRerender('tr-job', renderTrends);
registerMultiFilterRerender('tr-result', renderTrends);
registerMultiFilterRerender('hca-bu', renderHcAdminDashboard);
registerMultiFilterRerender('hca-job', renderHcAdminDashboard);
registerMultiFilterRerender('us-bu', renderUnitStatusReport);
registerMultiFilterRerender('us-job', renderUnitStatusReport);
registerMultiFilterRerender('cand-bu', renderCandQuery);
registerMultiFilterRerender('cand-job', renderCandQuery);
registerMultiFilterRerender('cand-result', renderCandQuery);
registerMultiFilterRerender('cand-inviter', renderCandQuery);
registerMultiFilterRerender('cand-position', renderCandQuery);
registerMultiFilterRerender('hc-bu', renderHeadcount);
registerMultiFilterRerender('hc-job', renderHeadcount);
registerMultiFilterRerender('salary-bu', renderSalaryScreen);
registerMultiFilterRerender('salary-job', renderSalaryScreen);
registerMultiFilterRerender('salary-industry', renderSalaryScreen);

// ---- Candidate Overview：匯出人選資料 ----
var exportSelectedColumns = null; // Set，null 代表尚未初始化（預設全選）

function openExportCandModal() {
  document.getElementById('exportCandModal').style.display = 'flex';
  renderExportModalFilters();
  renderExportColumnList();
  updateExportPreview();
}

function closeExportCandModal() {
  document.getElementById('exportCandModal').style.display = 'none';
}

function renderExportModalFilters() {
  var buOptions = getUnitOptions();
  renderMultiFilterBar('expBuBar', 'exp-bu', buOptions);
  var jobOptions = jobFunctionOptionsForBuFilter('exp-bu', allData);
  renderMultiFilterBar('expJobBar', 'exp-job', jobOptions);
  var inviterOptions = [...new Set(allData.flatMap(function(d){return String(d.Inviter||'').split('、').map(function(s){return s.trim();});}))].filter(Boolean).sort();
  renderMultiFilterDropdown('expInviterBar', 'exp-inviter', inviterOptions, 'Inviter');
  renderMultiFilterDropdown('expResultBar', 'exp-result', getActualResultOptions(), '目前狀態');
}

function getExportMatchedRecords() {
  return allData.filter(function(d){
    return multiFilterPass('exp-bu', d['單位']) && multiFilterPassMulti('exp-job', d['Job Function']) &&
      multiFilterPassMulti('exp-inviter', d.Inviter) && multiFilterPass('exp-result', d.Result) &&
      dateFilterPass('export', d);
  });
}

function updateExportPreview() {
  var el = document.getElementById('expMatchCount');
  if (el) el.textContent = '符合 ' + getExportMatchedRecords().length + ' 筆資料';
}

// 匯出人選資料不需要顯示的欄位：跟人選資料維護與查詢畫面隱藏的欄位相同
function getExportHeaders() {
  var headers = maintainHeaders['Candidate Records'] || (allData.length ? Object.keys(allData[0]).filter(function(k){return k!=='_row';}) : []);
  return headers.filter(function(h){ return MAINTAIN_QUERY_HIDDEN_FIELDS.indexOf(h) < 0; });
}

function renderExportColumnList() {
  var headers = getExportHeaders();
  if (!exportSelectedColumns) exportSelectedColumns = new Set(headers);
  document.getElementById('expColumnList').innerHTML = headers.map(function(h){
    var checked = exportSelectedColumns.has(h);
    var hSafe = String(h).replace(/"/g,'&quot;');
    return '<label style="font-size:13px;display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" '+(checked?'checked':'')+' onchange="toggleExportColumn(\''+hSafe+'\',this.checked)"> '+h+'</label>';
  }).join('');
}

function toggleExportColumn(field, checked) {
  if (!exportSelectedColumns) exportSelectedColumns = new Set(getExportHeaders());
  if (checked) exportSelectedColumns.add(field); else exportSelectedColumns.delete(field);
}

function toggleExportAllColumns(selectAll) {
  exportSelectedColumns = selectAll ? new Set(getExportHeaders()) : new Set();
  renderExportColumnList();
}

function csvEscapeVal(v) {
  var s = (v === undefined || v === null) ? '' : String(v);
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g,'""') + '"';
  return s;
}

function formatExportFieldValue(field, val) {
  if (!val) return '';
  if (MAINTAIN_DATEONLY_FIELDS.indexOf(field) >= 0) return fmtDateOnly(val);
  if (MAINTAIN_DATE_FIELDS.indexOf(field) >= 0) return fmtDate(val);
  return val;
}

function doExportCandidates() {
  var headers = getExportHeaders();
  var cols = headers.filter(function(h){ return exportSelectedColumns && exportSelectedColumns.has(h); });
  if (!cols.length) { showToast('❌ 請至少選擇一個要匯出的欄位'); return; }

  var matched = getExportMatchedRecords();
  if (!matched.length) { showToast('❌ 沒有符合篩選條件的人選資料'); return; }

  var rows = [cols.map(csvEscapeVal).join(',')];
  matched.forEach(function(d){
    rows.push(cols.map(function(c){ return csvEscapeVal(formatExportFieldValue(c, d[c])); }).join(','));
  });
  var csvContent = '﻿' + rows.join('\r\n');
  var blob = new Blob([csvContent], {type:'text/csv;charset=utf-8;'});
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  var ts = new Date();
  var fname = '人選資料匯出_' + ts.getFullYear() + String(ts.getMonth()+1).padStart(2,'0') + String(ts.getDate()).padStart(2,'0') + '_' + String(ts.getHours()).padStart(2,'0') + String(ts.getMinutes()).padStart(2,'0') + '.csv';
  a.href = url; a.download = fname;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('✅ 已匯出 ' + matched.length + ' 筆資料');
  closeExportCandModal();
}

function refreshExportFilters() {
  renderExportModalFilters();
  updateExportPreview();
}
registerMultiFilterRerender('exp-bu', refreshExportFilters);
registerMultiFilterRerender('exp-job', refreshExportFilters);
registerMultiFilterRerender('exp-inviter', refreshExportFilters);
registerMultiFilterRerender('exp-result', refreshExportFilters);

// ============================================================
// ===== 權限管理畫面 =====
// ============================================================

function renderPermissions() {
  renderPermissionWarnings();
  renderUnitHrMappingTable();
  renderHrDirectoryTable();
}

// 統整目前設定裡「跟 Candidate Records 對不起來」的項目，在畫面最上方提醒管理者
function renderPermissionWarnings() {
  var el = document.getElementById('permWarningBanner');
  if (!el) return;
  var msgs = [];

  var directoryNames = hrDirectoryData.map(function(h){ return h['HR姓名']; });
  var missingFromDirectory = permHrOptions.filter(function(n){ return directoryNames.indexOf(n) < 0; });
  if (missingFromDirectory.length) {
    msgs.push('以下「負責HR」在 Candidate Records 中出現過，但尚未加入下方 HR 名冊，這些人暫時無法用自己的名字登入：' + missingFromDirectory.join('、'));
  }

  var invalidHrInMapping = [];
  unitHrMappingData.forEach(function(rec){
    splitMultiValue(rec['負責HR']).forEach(function(hr){
      if (permHrOptions.indexOf(hr) < 0 && invalidHrInMapping.indexOf(hr) < 0) invalidHrInMapping.push(hr);
    });
  });
  if (invalidHrInMapping.length) {
    msgs.push('以下單位對應表中設定的「負責HR」，跟 Candidate Records 目前的選項不一致（可能是舊資料或打字有出入），請確認：' + invalidHrInMapping.join('、'));
  }

  var invalidHrInDirectory = hrDirectoryData.filter(function(h){ return permHrOptions.indexOf(h['HR姓名']) < 0; }).map(function(h){ return h['HR姓名']; });
  if (invalidHrInDirectory.length) {
    msgs.push('以下 HR 名冊中的姓名，跟 Candidate Records 目前的「負責HR」選項不一致：' + invalidHrInDirectory.join('、'));
  }

  if (msgs.length) {
    el.style.display = '';
    el.innerHTML = msgs.map(function(m){ return '⚠️ ' + m; }).join('<br>');
  } else {
    el.style.display = 'none';
    el.innerHTML = '';
  }
}

async function savePermCell(sheet, row, col, value) {
  try {
    var url = APPS_SCRIPT_URL + '?action=editCell&sheet=' + encodeURIComponent(sheet) +
      '&row=' + encodeURIComponent(row) + '&col=' + encodeURIComponent(col) + '&value=' + encodeURIComponent(value);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    return true;
  } catch(e) {
    showToast('❌ 儲存失敗：'+e.message);
    return false;
  }
}

// ---- 單位 → 負責HR 對應表 ----
// 「單位分類」是可自行新增的單選欄位：用 input+datalist 呈現，選項來自 Unit HR Mapping 工作表本身的「單位分類」欄位
// （即 getUnitCategoryOptions()），也可以直接手動輸入一個新的值，不用另外去哪裡維護選項清單
function buildCreatablePermTextInput(fieldName, idx, currentVal, updateFnName) {
  var dlId = 'permdl_' + (_dlIdCounter++);
  var existing = fieldName === '單位分類' ? getUnitCategoryOptions() : [...new Set(unitHrMappingData.map(function(r){ return String(r[fieldName]||'').trim(); }))].filter(Boolean).sort();
  var optHtml = existing.map(function(o){ return '<option value="'+String(o).replace(/"/g,'&quot;')+'">'; }).join('');
  var valSafe = String(currentVal||'').replace(/"/g,'&quot;');
  return '<input type="text" list="'+dlId+'" value="'+valSafe+'" onchange="'+updateFnName+'('+idx+',this.value)" style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:6px;box-sizing:border-box;">'+
    '<datalist id="'+dlId+'">'+optHtml+'</datalist>';
}

// 「Job Function」改為單選下拉選單（不可自行輸入新值），選項跟這張表格裡目前已經有的值同步；
// 若目前值不在選項清單裡（例如資料被手動改壞），仍保留顯示並標成紅色，避免直接消失看不到原值
function buildPermSingleSelect(fieldName, idx, currentVal, updateFnName) {
  var existing = [...new Set(unitHrMappingData.map(function(r){ return String(r[fieldName]||'').trim(); }))].filter(Boolean).sort();
  var valSafe = String(currentVal||'').trim();
  if (valSafe && existing.indexOf(valSafe) < 0) existing.push(valSafe);
  var optionsHtml = '<option value="">請選擇...</option>' + existing.map(function(o){
    var oSafe = String(o).replace(/"/g,'&quot;');
    var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
    return '<option value="'+oSafe+'" '+(o===valSafe?'selected':'')+'>'+oDisp+'</option>';
  }).join('');
  return '<select onchange="'+updateFnName+'('+idx+',this.value)" style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:6px;box-sizing:border-box;">'+optionsHtml+'</select>';
}

function renderUnitHrMappingTable() {
  var body = document.getElementById('permUnitMappingBody');
  if (!body) return;
  if (!unitHrMappingData.length) {
    body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-tertiary);padding:20px;">尚無資料，請點下方「＋ 新增單位」開始設定</td></tr>';
    return;
  }
  body.innerHTML = unitHrMappingData.map(function(rec, idx){
    var buVal = String(rec['單位']||'').trim();
    var buInvalid = buVal && permUnitOptions.indexOf(buVal) < 0;
    var buOpts = permUnitOptions.slice();
    if (buVal && buOpts.indexOf(buVal) < 0) buOpts.push(buVal);
    var buOptionsHtml = '<option value="">請選擇單位...</option>' + buOpts.map(function(o){
      var oSafe = String(o).replace(/"/g,'&quot;');
      var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
      return '<option value="'+oSafe+'" '+(o===buVal?'selected':'')+'>'+(o===buVal&&buInvalid?'⚠️ ':'')+oDisp+'</option>';
    }).join('');
    var buSelect = '<select onchange="updateUnitMappingBu('+idx+',this.value)" style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:6px;'+(buInvalid?'color:#EF4444;border-color:#EF4444;':'')+'">'+buOptionsHtml+'</select>';
    var catInput = buildCreatablePermTextInput('單位分類', idx, rec['單位分類'], 'updateUnitMappingCategory');
    var jobInput = buildPermSingleSelect('Job Function', idx, rec['Job Function'], 'updateUnitMappingJobFunction');
    return '<tr>'+
      '<td style="padding:8px;">'+catInput+'</td>'+
      '<td style="padding:8px;">'+buSelect+'</td>'+
      '<td style="padding:8px;">'+jobInput+'</td>'+
      '<td style="padding:8px;">'+buildHrMultiSelectForPermission(rec, idx)+'</td>'+
      '<td style="padding:8px;text-align:center;"><button class="btn-cancel" style="padding:4px 10px;font-size:12px;" onclick="deleteUnitMappingRow('+idx+')">刪除</button></td>'+
    '</tr>';
  }).join('');
}

function buildHrMultiSelectForPermission(rec, idx) {
  var uid = 'permhrms_' + (_dlIdCounter++);
  var selected = splitMultiValue(rec['負責HR']);
  var opts = permHrOptions.slice();
  selected.forEach(function(s){ if (opts.indexOf(s) < 0) opts.push(s); });
  var summary = selected.length ? selected.join('、') : '未選擇';
  var hasInvalid = selected.some(function(s){ return permHrOptions.indexOf(s) < 0; });
  var optionsHtml = opts.map(function(o){
    var checked = selected.indexOf(o) >= 0;
    var invalid = permHrOptions.indexOf(o) < 0;
    var oSafe = String(o).replace(/"/g,'&quot;');
    var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
    return '<label class="ms-dropdown-option" style="'+(invalid?'color:#EF4444;':'')+'"><input type="checkbox" '+(checked?'checked':'')+' data-val="'+oSafe+'" onchange="togglePermHrOption('+idx+',this)"> '+(invalid?'⚠️ ':'')+oDisp+'</label>';
  }).join('');
  return '<div class="ms-dropdown" id="'+uid+'" style="width:100%;">'+
    '<button type="button" class="ms-dropdown-toggle" style="width:100%;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-sizing:border-box;'+(hasInvalid?'color:#EF4444;':'')+'" onclick="toggleMsDropdownPanel(\''+uid+'\')">'+
      '<span>'+(hasInvalid?'⚠️ ':'')+summary.replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</span> <span class="ms-dropdown-caret">▾</span></button>'+
    '<div class="ms-dropdown-panel" id="'+uid+'-panel" style="display:none;">'+optionsHtml+'</div>'+
  '</div>';
}

async function togglePermHrOption(idx, checkboxEl) {
  var rec = unitHrMappingData[idx];
  if (!rec) return;
  var current = splitMultiValue(rec['負責HR']);
  var val = checkboxEl.getAttribute('data-val');
  var i = current.indexOf(val);
  if (checkboxEl.checked) { if (i < 0) current.push(val); } else if (i >= 0) { current.splice(i,1); }
  var newVal = current.join('、');
  var ok = await savePermCell('Unit HR Mapping', rec._row, unitHrMappingCols['負責HR'] || 2, newVal);
  if (!ok) { checkboxEl.checked = !checkboxEl.checked; return; }
  rec['負責HR'] = newVal;
  showToast('✓ 已儲存');
  // 只更新這個下拉選單自己的摘要文字與警示樣式，不整個重繪表格，避免選單被關掉、方便一次勾選多個人
  var container = checkboxEl.closest('.ms-dropdown');
  if (container) {
    var selected = splitMultiValue(newVal);
    var hasInvalid = selected.some(function(s){ return permHrOptions.indexOf(s) < 0; });
    var toggleBtn = container.querySelector('.ms-dropdown-toggle');
    var summarySpan = toggleBtn.querySelector('span');
    summarySpan.innerHTML = (hasInvalid?'⚠️ ':'') + (selected.length ? selected.join('、').replace(/</g,'&lt;').replace(/>/g,'&gt;') : '未選擇');
    toggleBtn.style.color = hasInvalid ? '#EF4444' : '';
  }
  renderPermissionWarnings();
}

async function updateUnitMappingBu(idx, newVal) {
  var rec = unitHrMappingData[idx];
  if (!rec) return;
  var ok = await savePermCell('Unit HR Mapping', rec._row, unitHrMappingCols['單位'] || 1, newVal);
  if (ok) { rec['單位'] = newVal; showToast('✓ 已儲存'); renderPermissions(); }
}

async function updateUnitMappingCategory(idx, newVal) {
  var rec = unitHrMappingData[idx];
  if (!rec) return;
  var col = unitHrMappingCols['單位分類'];
  if (!col) { showToast('❌ 找不到「單位分類」欄位，請確認 Unit HR Mapping 工作表有這一欄'); return; }
  var ok = await savePermCell('Unit HR Mapping', rec._row, col, newVal);
  if (ok) { rec['單位分類'] = newVal; showToast('✓ 已儲存'); renderPermissions(); }
}

async function updateUnitMappingJobFunction(idx, newVal) {
  var rec = unitHrMappingData[idx];
  if (!rec) return;
  var col = unitHrMappingCols['Job Function'];
  if (!col) { showToast('❌ 找不到「Job Function」欄位，請確認 Unit HR Mapping 工作表有這一欄'); return; }
  var ok = await savePermCell('Unit HR Mapping', rec._row, col, newVal);
  if (ok) { rec['Job Function'] = newVal; showToast('✓ 已儲存'); renderPermissions(); }
}

async function addUnitMappingRow() {
  try {
    // 新增一列空白資料，欄位數依目前工作表實際欄位數決定（不寫死 2 欄），避免欄位順序調整後新增列對不齊
    var maxCol = Math.max(1, unitHrMappingCols['單位分類']||0, unitHrMappingCols['單位']||0, unitHrMappingCols['Job Function']||0, unitHrMappingCols['負責HR']||0);
    var blankValues = new Array(maxCol).fill('');
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent('Unit HR Mapping') +
      '&values=' + encodeURIComponent(JSON.stringify(blankValues));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    showToast('新增中...');
    await fetchPermissionData();
    renderPermissions();
  } catch(e) {
    showToast('❌ 新增失敗：'+e.message);
  }
}

async function deleteUnitMappingRow(idx) {
  var rec = unitHrMappingData[idx];
  if (!rec) return;
  if (!confirm('確定要刪除「'+(rec['單位']||'（未設定單位）')+'」這筆單位設定嗎？')) return;
  try {
    var url = APPS_SCRIPT_URL + '?action=deleteRow&sheet=' + encodeURIComponent('Unit HR Mapping') + '&row=' + encodeURIComponent(rec._row);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchPermissionData();
    renderPermissions();
    showToast('✓ 已刪除');
  } catch(e) {
    showToast('❌ 刪除失敗：'+e.message);
  }
}

// ---- HR 名冊管理 ----
function renderHrDirectoryTable() {
  var body = document.getElementById('permHrDirectoryBody');
  if (!body) return;
  if (!hrDirectoryData.length) {
    body.innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--text-tertiary);padding:20px;">尚無資料，請點下方「＋ 新增 HR」開始設定</td></tr>';
    return;
  }
  body.innerHTML = hrDirectoryData.map(function(hr, idx){
    var nameVal = String(hr['HR姓名']||'').trim();
    var nameInvalid = nameVal && permHrOptions.indexOf(nameVal) < 0;
    var nameOpts = permHrOptions.slice();
    if (nameVal && nameOpts.indexOf(nameVal) < 0) nameOpts.push(nameVal);
    var nameOptionsHtml = '<option value="">請選擇 HR 姓名...</option>' + nameOpts.map(function(o){
      var oSafe = String(o).replace(/"/g,'&quot;');
      var oDisp = String(o).replace(/</g,'&lt;').replace(/>/g,'&gt;');
      return '<option value="'+oSafe+'" '+(o===nameVal?'selected':'')+'>'+(o===nameVal&&nameInvalid?'⚠️ ':'')+oDisp+'</option>';
    }).join('');
    var nameSelect = '<select onchange="updateHrDirectoryField('+idx+',1,this.value,\'HR姓名\')" style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:6px;'+(nameInvalid?'color:#EF4444;border-color:#EF4444;':'')+'">'+nameOptionsHtml+'</select>';
    var roleVal = hr['角色'] === 'BP' ? 'BP' : (hr['角色'] === 'Recruiter' ? 'Recruiter' : '');
    var roleSelect = '<select onchange="updateHrDirectoryField('+idx+',2,this.value,\'角色\')" style="width:100%;font-size:13px;padding:6px 8px;border:1.5px solid var(--border);border-radius:6px;">'+
      '<option value="">請選擇角色...</option>'+
      '<option value="Recruiter" '+(roleVal==='Recruiter'?'selected':'')+'>Recruiter</option>'+
      '<option value="BP" '+(roleVal==='BP'?'selected':'')+'>BP</option>'+
    '</select>';
    return '<tr>'+
      '<td style="padding:8px;">'+nameSelect+'</td>'+
      '<td style="padding:8px;">'+roleSelect+'</td>'+
      '<td style="padding:8px;text-align:center;"><button class="btn-cancel" style="padding:4px 10px;font-size:12px;" onclick="deleteHrDirectoryRow('+idx+')">刪除</button></td>'+
    '</tr>';
  }).join('');
}

async function updateHrDirectoryField(idx, col, newVal, field) {
  var rec = hrDirectoryData[idx];
  if (!rec) return;
  var ok = await savePermCell('HR Directory', rec._row, col, newVal);
  if (ok) { rec[field] = newVal; showToast('✓ 已儲存'); renderPermissions(); }
}

async function addHrDirectoryRow() {
  try {
    var url = APPS_SCRIPT_URL + '?action=addRow&sheet=' + encodeURIComponent('HR Directory') +
      '&values=' + encodeURIComponent(JSON.stringify(['','']));
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    showToast('新增中...');
    await fetchPermissionData();
    renderPermissions();
  } catch(e) {
    showToast('❌ 新增失敗：'+e.message);
  }
}

async function deleteHrDirectoryRow(idx) {
  var rec = hrDirectoryData[idx];
  if (!rec) return;
  if (!confirm('確定要刪除「'+(rec['HR姓名']||'（未設定姓名）')+'」這筆 HR 資料嗎？')) return;
  try {
    var url = APPS_SCRIPT_URL + '?action=deleteRow&sheet=' + encodeURIComponent('HR Directory') + '&row=' + encodeURIComponent(rec._row);
    await fetch(noCacheUrl(url), {mode:'no-cors', cache:'no-store'});
    await fetchPermissionData();
    renderPermissions();
    showToast('✓ 已刪除');
  } catch(e) {
    showToast('❌ 刪除失敗：'+e.message);
  }
}

setInterval(fetchData,5*60*1000);

// 設定 logo 圖片（取用 topbar 的同一張 base64）
document.getElementById('roleLogoImg').src = document.querySelector('.topbar-left img').src;

// 進頁面就先抓一次 HR 名冊，畫出「選擇身分」畫面上的按鈕
fetchIdentityData();
