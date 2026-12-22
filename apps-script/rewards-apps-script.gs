// ═══════════════════════════════════════════════════════════════
// Aries Petroleum Rewards — Apps Script Backend v3.1
//
// v3.1: wash 3-get-1 — a second staff add for the same plate/mobile on the SAME DAY needs a
//       confirmation (coffee keeps the 2-minute window). Old plate-only washes are counted at
//       most once per plate per day; the extra same-day rows are marked rejected
//       ("auto: same-day duplicate") and kept for the record.
//
// v3.0 (Dec 2026):
//  - lookup: ONE request returns coffee + wash 3-get-1 + monthly + history for a mobile or a
//    plate (each sheet read once). The old search actions still work.
//  - Writes carry a requestId: a retried/re-sent request is answered from the log and never
//    applied twice. Staff "add wash / add coffee" for the same customer within 2 minutes needs
//    a second confirmation (code "recent_duplicate").
//  - Every row is written by column NAME, never by position (missing columns are added at the
//    end), so inserted/renamed columns can no longer shift data.
//  - All dates use Australia/Melbourne explicitly; ISO timestamps are read as Melbourne dates.
//  - Plates match without spaces/case ("1VY 6WE" = "1vy6we"); an exact match wins.
//  - Free-reward redemptions are logged (Redemptions sheet: who, where, when).
//  - Pending list matches stations with or without a brand prefix ("Sinopec Frankston").
//  - auditRewardCounts(): read-only check of member totals against the purchase rows.
//  - Every reply carries apiVersion.
//
// Handles: Coffee Buy-5-Get-1, Car Wash 3-Get-1 (by phone OR plate), Monthly (by plate), Feedback
//
// Wash 3-get-1 by plate (v2.3):
//  - The 3-get-1 offer does not need a phone number. A staff "Add wash" with only a plate
//    now creates/updates a plate member in WashRewardMembers (Phone empty, Plate filled)
//    and counts the wash. Before v2.3 such washes were written to WashPurchases only and
//    never counted, while the page was told "success".
//  - A plate is matched in this order (search, add and redeem all use the same order):
//      1) a plate member (Phone empty, Plate = plate)
//      2) the phone most recently used with that plate in WashPurchases → that phone member
//  - Members with a phone work exactly as before.
//  - Old plate-only washes that were never counted: run previewPlateOnlyWashes() (writes
//    nothing), check the log, then applyPlateOnlyWashes() once. See the bottom of this file.
//
// Monthly membership rules (v2.2):
//  - Period = start date + 1 calendar month. Renewal day anchored to the member's
//    original join day: 31 Jan → 28 Feb → 31 Mar (AnchorDay column).
//  - Renewal while still valid (on or before expiry day) extends from the current
//    expiry date. Renewal after expiry starts a new period from the payment/start date.
//  - A purchase (activation/renewal) comes with a wash ticket on the day staff
//    actually issue it — the confirmation/counter day, not the membership start date.
//    That ticket uses the day's single wash. If the plate already used today's wash,
//    the purchase still goes through but no extra ticket/wash is recorded.
//  - A customer application (reward.html → submitCarwash, plan "monthly") stays a
//    pending request. Membership is only created/extended when staff confirm the
//    purchase (confirmWash on that request) or activate it directly (staffAddMonthly).
//    Rejected requests never touch membership.
//  - Daily washes (staffConfirmMonthlyWash) require a valid membership: start and
//    expiry dates present and valid, start ≤ wash date ≤ expiry.
//  - Existing members' dates are NOT changed by this version. previewMonthlyMembers()
//    only reports rows to check by hand.
//  - All POST writes run under a script lock + flush.
// ═══════════════════════════════════════════════════════════════

const REWARDS_TOKEN = "aries_rewards_2026_v1";
const API_VERSION = 31;
const TZ = "Australia/Melbourne";
const REPEAT_WINDOW_MS = 2 * 60 * 1000;     // staff add for the same customer within this → confirm
const REQUEST_CACHE_SECONDS = 6 * 60 * 60;  // CacheService maximum
const REQUEST_LOG_SCAN = 1000;               // rows of RequestLog checked when the cache has no entry
const RECEIPT_FOLDER_NAME = "Aries Rewards Receipts";

// ── Sheet headers ──
const COFFEE_HEADERS = [
  "ID","Name","Phone","Email","Location","PurchaseDate","Notes",
  "Status","ConfirmedPurchases","FreeUsed",
  "CreatedAt","ConfirmedAt","ConfirmedBy"
];

// WashPurchases:洗三送一 按手机号追踪；包月 按车牌追踪
const WASH_HEADERS = [
  "ID","Plate","Phone","Email","Plan","MonthlyTier","Location","Notes",
  "ReceiptURL","Status","WashDate","StartDate",
  "CreatedAt","ConfirmedAt","ConfirmedBy","RejectedAt","RejectedBy"
];

// WashRewardMembers: 洗三送一会员。有手机号的按 Phone；只有车牌的按 Plate（Phone 留空）
const WASH_REWARD_MEMBER_HEADERS = [
  "Phone","Email","ConfirmedWashes","FreeUsed","FreeRedeemed","JoinedAt","Plate"
];
const REWARD_EXTRA_COLUMNS = ["Plate"];
// Notes on WashPurchases rows from staff "Add wash"
const NOTE_RECORDED       = "Staff-recorded";            // phone given (counted, as before)
const NOTE_RECORDED_PLATE = "Staff-recorded-plate";      // plate only, counted (v2.3+)
const NOTE_PLATE_BACKFILL = "Staff-recorded-plate-backfilled"; // old plate-only row counted by applyPlateOnlyWashes()
const NOTE_PLATE_DUPLICATE = "Staff-recorded-plate-duplicate";  // old plate-only row, same plate + same day → not counted

// WashMonthlyMembers: 包月会员，主键 Plate
// AnchorDay      = day of month renewals land on (original join day)
// LastActivatedAt = date of the last activation/renewal (blocks double activation)
const WASH_MONTHLY_MEMBER_HEADERS = [
  "Plate","Phone","Email","MonthlyTier",
  "ConfirmedWashes","FreeUsed","JoinedAt","ExpiryDate","WashDates",
  "AnchorDay","LastActivatedAt"
];
const MONTHLY_EXTRA_COLUMNS = ["AnchorDay","LastActivatedAt"];

const COFFEE_MEMBER_HEADERS = [
  "Phone","Email","Name","ConfirmedPurchases","FreeUsed","FreeRedeemed","JoinedAt"
];

const FEEDBACK_HEADERS = [
  "ID","Name","Email","Rating","Location","Message","SubmittedAt"
];
const REDEMPTION_HEADERS = ["ID","Type","Phone","Plate","Location","StaffName","RedeemedAt"];
const REQUEST_LOG_HEADERS = ["RequestID","Action","ResultJSON","ProcessedAt"];

// Notes written on WashPurchases rows created by staff membership actions
const NOTE_ACTIVATED = "Staff-activated";
const NOTE_RENEWED   = "Staff-renewed";
const NOTE_DAILY     = "Staff-confirmed";

// ═══════════════════════════════════════════════════════════════
// ROUTING
// ═══════════════════════════════════════════════════════════════
function doPost(e) {
  let lock = null;
  try {
    const data = JSON.parse(e.postData.contents);
    if (data.token !== REWARDS_TOKEN) return res({ success:false, error: "Unauthorized" });
    const requestId = String(data.requestId || "").trim().slice(0, 80);

    // One write at a time — prevents two stations overwriting each other's counters
    lock = LockService.getScriptLock();
    if (!lock.tryLock(25000)) {
      lock = null;
      return res({ success:false, error: "Server busy, nothing was saved. Please try again. / 系统繁忙，未保存，请稍后再试。", code: "busy" });
    }

    // Same request seen before (retry after a timeout, double send) → same answer, nothing re-applied
    if (requestId) {
      const prev = findRequest_(requestId);
      if (prev) { prev.duplicate = true; prev.requestId = requestId; return res(prev); }
    }

    const out = routePost(data);
    SpreadsheetApp.flush();   // make sure everything is written before reporting success
    if (out && out.success === true && requestId) {
      out.requestId = requestId;
      logRequest_(requestId, String(data.action || ""), out);
    }
    return res(out);
  } catch(err) {
    return res({ success:false, error: err.toString() });
  } finally {
    if (lock) { try { lock.releaseLock(); } catch(_) {} }
  }
}

// ── Request log (idempotency) ────────────────────────────────────
// Fast path: CacheService (6 h). Durable path: RequestLog sheet (last REQUEST_LOG_SCAN rows).
// Only successful writes are logged, so a failed request can simply be sent again.
function findRequest_(id) {
  try {
    const c = CacheService.getScriptCache().get("rq:" + id);
    if (c) return JSON.parse(c);
  } catch (_) {}
  const sh = getSheet("RequestLog", REQUEST_LOG_HEADERS);
  const last = sh.getLastRow();
  if (last < 2) return null;
  const n = Math.min(REQUEST_LOG_SCAN, last - 1);
  const vals = sh.getRange(last - n + 1, 1, n, 3).getValues();
  for (let i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][0]) === id) { try { return JSON.parse(vals[i][2]); } catch (_) { return null; } }
  }
  return null;
}
function logRequest_(id, action, out) {
  const json = JSON.stringify(out);
  try { CacheService.getScriptCache().put("rq:" + id, json, REQUEST_CACHE_SECONDS); } catch (_) {}
  try {
    appendObj_(getSheet("RequestLog", REQUEST_LOG_HEADERS),
      { RequestID: id, Action: action, ResultJSON: json, ProcessedAt: nowTs() });
  } catch (_) { /* the write itself succeeded; the log is only a shortcut */ }
}

function routePost(data) {
  switch (data.action) {
    case "submitCoffee":   return submitCoffee(data);
    case "submitCarwash":  return submitCarwash(data);
    case "submitFeedback": return submitFeedback(data);
    case "confirmCoffee":  return confirmCoffee(data);
    case "confirmWash":    return confirmWash(data);
    case "rejectWash":     return rejectWash(data);
    case "rejectCoffee":   return rejectCoffee(data);
    case "redeemCoffee":   return redeemCoffee(data);
    case "redeemWash":     return redeemWash(data);
    case "staffAddCoffee": return staffAddCoffee(data);
    case "staffAddWash":   return staffAddWash(data);
    case "staffAddMonthly":return staffAddMonthly(data);
    case "staffConfirmMonthlyWash": return staffConfirmMonthlyWash(data);
    default:               return { success:false, error: "Unknown action" };
  }
}

function doGet(e) {
  try {
    if (e.parameter.token !== REWARDS_TOKEN) return res({ success:false, error: "Unauthorized" });
    switch (e.parameter.action) {
      case "lookup":          return res(lookup_(e.parameter.q || ""));
      case "getPendingAll":   return res(getPendingAll(e.parameter.location || ""));
      case "searchPlate":     return res(searchPlate((e.parameter.plate||"").toUpperCase().trim()));
      case "searchMonthlyByPhone": return res(searchMonthlyByPhone(normalizePhone(e.parameter.phone||"")));
      case "searchCoffee":    return res(searchCoffee(normalizePhone(e.parameter.phone||"")));
      case "searchWashReward":return res(searchWashReward(normalizePhone(e.parameter.phone||"")));
      case "searchWashByPlate":return res(searchWashByPlate((e.parameter.plate||"").toUpperCase().trim()));
      case "getRewardsAdmin": return res(getRewardsAdmin());
      case "getCustomerProgress": return res(getCustomerProgress(
          normalizePhone(e.parameter.phone||""),
          (e.parameter.plate||"").toUpperCase().trim()
        ));
      default:                return res({ success:false, error: "Unknown action" });
    }
  } catch(err) {
    return res({ success:false, error: err.toString() });
  }
}

// ═══════════════════════════════════════════════════════════════
// SHEET / UTILITY HELPERS
// ═══════════════════════════════════════════════════════════════
function res(obj) {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) obj.apiVersion = API_VERSION;
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
function getSheet(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(headers); sh.setFrozenRows(1); }
  return sh;
}
function getHeaders(sh) {
  const w = Math.max(sh.getLastColumn(), 1);
  return sh.getRange(1,1,1,w).getValues()[0].map(v => String(v === null || v === undefined ? "" : v).trim());
}
function rowObj(headers, row) { const o={}; headers.forEach((h,i)=>o[h]=row[i]); return o; }
function col(headers, name) { return headers.indexOf(name)+1; }
function today() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd"); }
function nowTs() { return new Date().toISOString(); }

// Add any missing header cells at the end of row 1 (existing data is untouched)
function ensureColumns_(sh, names) {
  const h = getHeaders(sh);
  names.forEach(n => {
    if (h.indexOf(n) < 0) { sh.getRange(1, h.length + 1).setValue(n); h.push(n); }
  });
  return h;
}
// Plates compare without spaces/case. An exact (trimmed, upper-case) match is preferred.
function plateKey_(v) { return String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }
// Build a row array in the sheet's actual column order
function buildRow_(headers, obj) {
  return headers.map(h => (h && Object.prototype.hasOwnProperty.call(obj, h)) ? obj[h] : "");
}
// Append one row by column NAME. Any field the sheet has no column for gets a new column at
// the end first, so nothing is ever written under the wrong heading or silently dropped.
function appendObj_(sh, obj) {
  const h = ensureColumns_(sh, Object.keys(obj));
  sh.appendRow(buildRow_(h, obj));
}
function getMonthlySheet_() {
  const sh = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  ensureColumns_(sh, MONTHLY_EXTRA_COLUMNS);
  return sh;
}
// Index of the monthly member row for a plate in sheet values (-1 if none).
// Exact (trimmed, upper-case) match first, then a match ignoring spaces/punctuation.
function monthlyIndex_(h, data, plate) {
  const exact = String(plate || "").toUpperCase().trim(), key = plateKey_(plate);
  if (!key) return -1;
  const pc = h.indexOf("Plate");
  if (pc < 0) return -1;
  for (let i = 1; i < data.length; i++) if (String(data[i][pc]).toUpperCase().trim() === exact) return i;
  for (let i = 1; i < data.length; i++) if (plateKey_(data[i][pc]) === key) return i;
  return -1;
}
// forWrite=false: read-only (no header changes). Writers run inside the POST lock.
function findMonthlyMember_(plate, forWrite) {
  const sh = forWrite === false ? getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS) : getMonthlySheet_();
  const h  = getHeaders(sh);
  const data = sh.getDataRange().getValues();
  const i = monthlyIndex_(h, data, plate);
  return i < 0 ? { sh, h, rowIndex: -1, m: null } : { sh, h, rowIndex: i + 1, m: rowObj(h, data[i]) };
}

// ── Wash 3-get-1 member lookup (phone OR plate) ───────────────
function upPlate_(v) { return String(v || "").toUpperCase().replace(/\s/g, "").trim(); }

// Writers (inside the POST lock) make sure the Plate column exists.
// Readers never change the sheet: no Plate column yet → no plate members yet.
function getRewardSheet_(forWrite) {
  const sh = getSheet("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
  if (forWrite) ensureColumns_(sh, REWARD_EXTRA_COLUMNS);
  return sh;
}

// Phone most recently used with this plate on a non-monthly WashPurchases row ("" if none)
function phoneForPlate_(plate) {
  const p = upPlate_(plate);
  if (!p) return "";
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  const wh = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  for (let i = wData.length - 1; i >= 1; i--) {
    const r = rowObj(wh, wData[i]);
    if (plateKey_(r.Plate) === plateKey_(p) && String(r.Plan).toLowerCase() !== "monthly") {
      const ph = normalizePhone(r.Phone);
      if (ph) return ph;
    }
  }
  return "";
}

// Find the 3-get-1 member for a phone, or (no phone) for a plate.
// Returns { sh, h, rowIndex, m, phone, plate }:
//   m = member row object or null; phone = phone the member is (or would be) keyed on,
//   "" for a plate member; plate = plate for a plate member.
function findRewardMember_(phone, plate, forWrite) {
  const sh = getRewardSheet_(forWrite);
  const h  = getHeaders(sh);
  const data = sh.getDataRange().getValues();
  const ph = normalizePhone(phone), pl = upPlate_(plate);

  const byPhone = (target) => {
    for (let i = 1; i < data.length; i++) {
      const m = rowObj(h, data[i]);
      if (normalizePhone(m.Phone) && matchPhone(m.Phone, target)) return { sh, h, rowIndex: i + 1, m, phone: target, plate: "" };
    }
    return { sh, h, rowIndex: -1, m: null, phone: target, plate: "" };
  };

  if (ph) return byPhone(ph);
  if (!pl) return { sh, h, rowIndex: -1, m: null, phone: "", plate: "" };

  // 1) plate member (no phone)
  if (h.indexOf("Plate") >= 0) {
    for (let i = 1; i < data.length; i++) {
      const m = rowObj(h, data[i]);
      if (!normalizePhone(m.Phone) && plateKey_(m.Plate) === plateKey_(pl)) return { sh, h, rowIndex: i + 1, m, phone: "", plate: upPlate_(m.Plate) };
    }
  }
  // 2) phone used with this plate before → that phone member
  const linked = phoneForPlate_(pl);
  if (linked) return byPhone(linked);
  return { sh, h, rowIndex: -1, m: null, phone: "", plate: pl };
}

// Add one confirmed 3-get-1 wash to the member found by findRewardMember_(…, true).
// Creates the member when missing. Returns the member's new progress.
function addRewardWash_(f, count) {
  const n = count || 1;
  let conf, freeUsed, freeRedeemed;
  if (f.m) {
    conf = Number(f.m.ConfirmedWashes) || 0;
    freeUsed = Number(f.m.FreeUsed) || 0;
    freeRedeemed = Number(f.m.FreeRedeemed) || 0;
    for (let k = 0; k < n; k++) { conf += 1; if (conf % 3 === 0) freeUsed += 1; }
    f.sh.getRange(f.rowIndex, col(f.h,"ConfirmedWashes")).setValue(conf);
    f.sh.getRange(f.rowIndex, col(f.h,"FreeUsed")).setValue(freeUsed);
  } else {
    conf = 0; freeUsed = 0; freeRedeemed = 0;
    for (let k = 0; k < n; k++) { conf += 1; if (conf % 3 === 0) freeUsed += 1; }
    appendObj_(f.sh, {
      Phone: f.phone ? storePhone(f.phone) : "", Email: "",
      ConfirmedWashes: conf, FreeUsed: freeUsed, FreeRedeemed: 0,
      JoinedAt: today(), Plate: f.phone ? "" : f.plate
    });
  }
  return { confirmedWashes: conf, freeUsed, freeRedeemed,
           freePending: freeUsed - freeRedeemed, progressMod: conf % 3,
           rewardReady: freeUsed > freeRedeemed };
}

// Same shape searchWashReward has always returned, plus plate
function rewardResult_(m, plate) {
  const freeUsed     = Number(m.FreeUsed)     || 0;
  const freeRedeemed = Number(m.FreeRedeemed) || 0;
  return {
    found:true, phone: normalizePhone(m.Phone), email:m.Email, plate: plate || upPlate_(m.Plate),
    confirmedWashes:Number(m.ConfirmedWashes)||0,
    freeUsed, freeRedeemed,
    freePending: freeUsed - freeRedeemed,
    rewardReady: freeUsed > freeRedeemed,
    joinedAt:ymd(m.JoinedAt)
  };
}

// ── Date helpers ───────────────────────────────────────────────
// ymd: read a date cell safely → "yyyy-MM-dd".
// Sheets may hand back either a text "2026-11-12" or a Date object.
function ymd(v) {
  if (v === null || v === undefined || v === "") return "";
  if (Object.prototype.toString.call(v) === "[object Date]") {
    if (isNaN(v.getTime())) return "";
    return Utilities.formatDate(v, TZ, "yyyy-MM-dd");
  }
  const s = String(v).replace(/^'/, "").trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {            // ISO timestamp (stored in UTC) → Melbourne date
    const d = new Date(s);
    if (!isNaN(d.getTime())) return Utilities.formatDate(d, TZ, "yyyy-MM-dd");
  }
  return s.slice(0, 10);
}
function isYMD(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const p = String(s).split("-").map(Number);
  const d = new Date(p[0], p[1] - 1, p[2]);
  return d.getFullYear() === p[0] && d.getMonth() === p[1] - 1 && d.getDate() === p[2];
}
function dayOf_(s) { return Number(String(s).split("-")[2]); }

// One calendar month after s, landing on anchorDay (clamped to month length).
//   ("2026-01-31", 31) → "2026-02-28";  ("2026-02-28", 31) → "2026-03-31"
function addOneMonthAnchored_(s, anchorDay) {
  const p = String(s).split("-").map(Number);
  const y = p[0], m = p[1];                             // m is 1-based
  const lastDayNext = new Date(y, m + 1, 0).getDate();  // last day of following month
  const day = Math.min(anchorDay || p[2], lastDayNext);
  return Utilities.formatDate(new Date(y, m, day), TZ, "yyyy-MM-dd");
}
// "2026-10-12" → "2026-11-12"; "2026-01-31" → "2026-02-28"
function addOneMonthYMD(s) { return addOneMonthAnchored_(s, dayOf_(s)); }
// The old (wrong) "end of next month" rule — only used to flag rows in the preview report
function endOfNextMonthYMD_(s) {
  const p = String(s).split("-").map(Number);
  return Utilities.formatDate(new Date(p[0], p[1] + 1, 0), TZ, "yyyy-MM-dd");
}

// ── Phone helpers ──────────────────────────────────────────────
// Google Sheets strips leading zeros when a cell is stored as a number.
// normalizePhone: strips spaces, ensures leading 0 is present.
// Use this on ALL incoming phone values before comparison or storage.
function normalizePhone(raw) {
  const s = String(raw || "").replace(/\s/g, "").trim();
  if (!s) return "";
  // If Sheets already ate the leading zero (9 digits starting with 4), restore it
  if (/^4\d{8}$/.test(s)) return "0" + s;
  return s;
}
// storePhone: returns a string prefixed with an apostrophe so Sheets
// treats it as text and preserves the leading zero.
// Use this in appendRow / setValue calls when writing a phone number.
function storePhone(phone) {
  const n = normalizePhone(phone);
  // Apostrophe prefix forces Google Sheets text mode
  return "'" + n;
}
// matchPhone: compare two phone values (one possibly from Sheets, one from client)
function matchPhone(a, b) {
  return normalizePhone(a) === normalizePhone(b);
}
// ──────────────────────────────────────────────────────────────
function fmt(dateStr) {
  try {
    const s = ymd(dateStr);
    if (isYMD(s)) {
      const p = s.split("-").map(Number);
      return Utilities.formatDate(new Date(p[0], p[1]-1, p[2]), TZ, "dd MMM yyyy");
    }
    return Utilities.formatDate(new Date(dateStr), TZ, "dd MMM yyyy");
  }
  catch(e) { return String(dateStr).slice(0,10); }
}
function getReceiptsFolder() {
  const folders = DriveApp.getFoldersByName(RECEIPT_FOLDER_NAME);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(RECEIPT_FOLDER_NAME);
}
function uploadReceipt(base64, mime, prefix) {
  try {
    const folder = getReceiptsFolder();
    const ext  = mime.split("/")[1] || "jpg";
    const fname = prefix + "_" + Date.now() + "." + ext;
    const blob  = Utilities.newBlob(Utilities.base64Decode(base64), mime, fname);
    const file  = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return file.getUrl();
  } catch(err) { return "upload_error: " + err.message; }
}
function calcExpiry(startDate) {
  const s = isYMD(ymd(startDate)) ? ymd(startDate) : today();
  return addOneMonthYMD(s);
}

// ═══════════════════════════════════════════════════════════════
// MONTHLY MEMBERSHIP CORE
// ═══════════════════════════════════════════════════════════════

// Has this plate already used its wash for `date`?
// Counts every confirmed monthly record for that day — including the
// activation/renewal record, because the customer receives a ticket on purchase.
function washedOn_(plate, date, excludeId, wh, wData) {
  if (!wData) {
    const ws = getSheet("WashPurchases", WASH_HEADERS);
    wh = getHeaders(ws); wData = ws.getDataRange().getValues();
  }
  const p = plateKey_(plate);
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (excludeId !== undefined && String(r.ID) === String(excludeId)) continue;
    if (plateKey_(r.Plate) !== p) continue;
    if (String(r.Plan).toLowerCase() !== "monthly") continue;
    if (String(r.Status).toLowerCase() !== "done") continue;
    if (ymd(r.WashDate) === date) return true;
  }
  return false;
}

// null when the membership covers `date`; otherwise an error object for staff
function membershipProblem_(m, date) {
  if (!m) return { success:false, code:"member_not_found",
    error:"No monthly membership for this plate. / 未找到该车牌的包月会员。" };
  const start = ymd(m.JoinedAt), exp = ymd(m.ExpiryDate);
  if (!isYMD(start) || !isYMD(exp) || exp < start) return { success:false, code:"membership_date_invalid",
    error:"Membership start/expiry date is missing or invalid — please check with the manager. / 会员开始或到期日期缺失或有误，请联系经理核实。" };
  if (date < start) return { success:false, code:"membership_not_started",
    error:`Membership starts on ${start}. / 会员 ${start} 才开始生效。` };
  if (date > exp) return { success:false, code:"membership_expired",
    error:`Membership expired on ${exp}. / 会员已于 ${exp} 到期。` };
  return null;
}

// Legacy guard for activations made before the LastActivatedAt column existed
function activatedTodayLegacy_(plate) {
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  const wh = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  const tz = TZ, td = today();
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (plateKey_(r.Plate) !== plateKey_(plate)) continue;
    const note = String(r.Notes || "");
    if (note !== NOTE_ACTIVATED && note !== NOTE_RENEWED) continue;
    const created = Object.prototype.toString.call(r.CreatedAt) === "[object Date]" ? r.CreatedAt : new Date(String(r.CreatedAt));
    if (!isNaN(created.getTime()) && Utilities.formatDate(created, tz, "yyyy-MM-dd") === td) return true;
  }
  return false;
}

// The ticket handed over with a purchase belongs to the day staff actually issue it
// (today), not to the membership start date. If the plate already used today's
// wash, the activation still goes ahead but no second ticket is issued.
//   returns { ticketIssued, washDate }  — washDate "" means no ticket / not a wash
function purchaseTicket_(plate) {
  const issueDay = today();
  if (washedOn_(plate, issueDay)) return { ticketIssued: false, washDate: "" };
  return { ticketIssued: true, washDate: issueDay };
}
const MSG_NO_TICKET = "Already received today's wash — membership updated, no extra ticket issued. / 今天已领过洗车票，会员已更新，不再另发洗车票。";

// Create or extend a membership after staff have confirmed payment.
// o: { plate, phone, email, tier, startDate }
function activateMonthly_(o) {
  const plate = String(o.plate || "").toUpperCase().trim();
  const td = today();
  let start = ymd(o.startDate || "");
  if (!isYMD(start)) start = td;

  const found = findMonthlyMember_(plate);
  const sh = found.sh, h = found.h, m = found.m;

  if ((m && ymd(m.LastActivatedAt) === td) || activatedTodayLegacy_(plate)) {
    return { success:false, code:"already_activated_today",
      error:"This plate was already activated/renewed today. / 该车牌今天已开通或续费过。" };
  }

  let renewed = false, joinedAt = start, expiry, anchor;
  if (m) {
    const curExpiry = ymd(m.ExpiryDate);
    if (isYMD(curExpiry) && curExpiry >= start) {
      // Still valid on the start/payment date → extend from current expiry, keep remaining days
      renewed  = true;
      anchor   = Number(m.AnchorDay) || dayOf_(curExpiry); // older rows: keep their current day
      expiry   = addOneMonthAnchored_(curExpiry, anchor);
      joinedAt = isYMD(ymd(m.JoinedAt)) ? ymd(m.JoinedAt) : start;
    } else {
      // Expired (or no valid expiry) → new period from the payment/start date
      anchor = dayOf_(start);
      expiry = addOneMonthAnchored_(start, anchor);
      sh.getRange(found.rowIndex, col(h,"JoinedAt")).setValue(start);
    }
    sh.getRange(found.rowIndex, col(h,"Phone")).setValue(storePhone(o.phone));
    if (o.email) sh.getRange(found.rowIndex, col(h,"Email")).setValue(o.email);
    sh.getRange(found.rowIndex, col(h,"MonthlyTier")).setValue(o.tier);
    sh.getRange(found.rowIndex, col(h,"ExpiryDate")).setValue(expiry);
    sh.getRange(found.rowIndex, col(h,"AnchorDay")).setValue(anchor);
    sh.getRange(found.rowIndex, col(h,"LastActivatedAt")).setValue(td);
  } else {
    anchor = dayOf_(start);
    expiry = addOneMonthAnchored_(start, anchor);
    appendObj_(sh, {
      Plate: plate, Phone: storePhone(o.phone), Email: o.email || "", MonthlyTier: o.tier,
      ConfirmedWashes: 0, FreeUsed: 0, JoinedAt: start, ExpiryDate: expiry, WashDates: "",
      AnchorDay: anchor, LastActivatedAt: td
    });
  }
  return { success:true, plate, phone: normalizePhone(o.phone), monthlyTier: o.tier,
           joinedAt, startDate: start, expiryDate: expiry, renewed };
}

// ═══════════════════════════════════════════════════════════════
// SUBMIT COFFEE
// ═══════════════════════════════════════════════════════════════
function submitCoffee(d) {
  const name         = (d.name         || "").trim();
  const phone        = normalizePhone(d.phone || "");
  const email        = (d.email        || "").trim();
  const location     = (d.location     || "").trim();
  const notes        = (d.notes        || "").trim();
  const purchaseDate = (d.purchaseDate || today()).trim();

  if (!name || !phone || !email || !location) return { error: "Name, phone, email and location are required." };

  const cs  = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const cms = getSheet("CoffeeMembers",   COFFEE_MEMBER_HEADERS);
  const ch  = getHeaders(cs);
  const cmh = getHeaders(cms);
  const td  = today();

  // No duplicate check for coffee — customer can buy multiple per day
  const id = Date.now();
  appendObj_(cs, { ID:id, Name:name, Phone:storePhone(phone), Email:email, Location:location,
    PurchaseDate:purchaseDate, Notes:notes, Status:"pending", ConfirmedPurchases:0, FreeUsed:0,
    CreatedAt:nowTs(), ConfirmedAt:"", ConfirmedBy:"" });

  // Ensure member record exists
  const cmData = cms.getDataRange().getValues();
  let memberFound = false;
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) {
      cms.getRange(i+1, col(cmh,"Name")).setValue(name);
      cms.getRange(i+1, col(cmh,"Email")).setValue(email);
      memberFound = true; break;
    }
  }
  if (!memberFound) appendObj_(cms, { Phone:storePhone(phone), Email:email, Name:name,
    ConfirmedPurchases:0, FreeUsed:0, FreeRedeemed:0, JoinedAt:td });

  return getCoffeeProgress(phone);
}

// ═══════════════════════════════════════════════════════════════
// CONFIRM COFFEE
// ═══════════════════════════════════════════════════════════════
function confirmCoffee(d) {
  const cs  = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const cms = getSheet("CoffeeMembers",   COFFEE_MEMBER_HEADERS);
  const ch  = getHeaders(cs);
  const cmh = getHeaders(cms);
  const staffName = (d.staffName || "").trim();

  const cData = cs.getDataRange().getValues();
  for (let i = 1; i < cData.length; i++) {
    const r = rowObj(ch, cData[i]);
    if (String(r.ID) === String(d.id)) {
      if (String(r.Status).toLowerCase() === "done") return { success: true, alreadyDone: true };
      cs.getRange(i+1, col(ch,"Status")).setValue("done");
      cs.getRange(i+1, col(ch,"ConfirmedAt")).setValue(nowTs());
      cs.getRange(i+1, col(ch,"ConfirmedBy")).setValue(staffName);
      const phone = normalizePhone(r.Phone);
      const email = String(r.Email || "");
      const name  = String(r.Name  || "");
      const cmData = cms.getDataRange().getValues();
      for (let j = 1; j < cmData.length; j++) {
        const m = rowObj(cmh, cmData[j]);
        if (matchPhone(m.Phone, phone)) {
          let newCount = Number(m.ConfirmedPurchases) || 0;
          let freeUsed = Number(m.FreeUsed) || 0;
          newCount += 1;
          cms.getRange(j+1, col(cmh,"ConfirmedPurchases")).setValue(newCount);
          if (newCount % 5 === 0) { freeUsed += 1; cms.getRange(j+1, col(cmh,"FreeUsed")).setValue(freeUsed); }
          cs.getRange(i+1, col(ch,"ConfirmedPurchases")).setValue(newCount);
          sendCoffeeConfirmEmail(email, name, newCount, freeUsed);
          break;
        }
      }
      return { success: true };
    }
  }
  return { error: "Record not found" };
}

// ═══════════════════════════════════════════════════════════════
// REJECT COFFEE
// ═══════════════════════════════════════════════════════════════
function rejectCoffee(d) {
  const cs = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const ch = getHeaders(cs);
  const staffName = (d.staffName || "").trim();
  const cData = cs.getDataRange().getValues();
  for (let i = 1; i < cData.length; i++) {
    const r = rowObj(ch, cData[i]);
    if (String(r.ID) === String(d.id)) {
      cs.getRange(i+1, col(ch,"Status")).setValue("rejected");
      cs.getRange(i+1, col(ch,"ConfirmedAt")).setValue(nowTs());
      cs.getRange(i+1, col(ch,"ConfirmedBy")).setValue("REJECTED by " + staffName);
      return { success: true };
    }
  }
  return { error: "Record not found" };
}

// ═══════════════════════════════════════════════════════════════
// SUBMIT CARWASH
//   plan "monthly" = customer membership application. It is saved as a pending
//   request only — no membership is created until staff confirm the purchase.
// ═══════════════════════════════════════════════════════════════
function submitCarwash(d) {
  const plate       = (d.plate       || "").toUpperCase().trim();
  const phone       = normalizePhone(d.phone || "");
  const email       = (d.email       || "").trim();
  const plan        = d.plan         || "carwash";
  const monthlyTier = d.monthlyTier  || "";
  const location    = (d.location    || "").trim();
  const notes       = d.notes        || "";
  const washDate    = (d.washDate    || today()).trim();
  const startDate   = (d.startDate   || today()).trim();

  if (!plate || !phone || !email || !location) return { error: "Plate, phone, email and location are required." };

  const ws  = getSheet("WashPurchases",        WASH_HEADERS);
  const wrm = getSheet("WashRewardMembers",     WASH_REWARD_MEMBER_HEADERS);
  const wh  = getHeaders(ws);
  const wrmh= getHeaders(wrm);
  const td  = today();

  // Monthly: only one application per plate may wait for staff at a time
  if (plan === "monthly") {
    const wData = ws.getDataRange().getValues();
    for (let i = 1; i < wData.length; i++) {
      const r = rowObj(wh, wData[i]);
      if (String(r.Plate).toUpperCase().trim() === plate &&
          String(r.Plan).toLowerCase() === "monthly" &&
          String(r.Status).toLowerCase() === "pending") {
        return { error: "duplicate", message: "An application for this plate is already waiting for staff confirmation." };
      }
    }
  }

  // Upload receipt
  let receiptUrl = "";
  if (d.photoBase64 && d.photoMime) receiptUrl = uploadReceipt(d.photoBase64, d.photoMime, plate);

  const id = Date.now();
  appendObj_(ws, { ID:id, Plate:plate, Phone:storePhone(phone), Email:email, Plan:plan,
    MonthlyTier:monthlyTier, Location:location, Notes:notes, ReceiptURL:receiptUrl, Status:"pending",
    WashDate:washDate, StartDate:startDate, CreatedAt:nowTs(), ConfirmedAt:"", ConfirmedBy:"",
    RejectedAt:"", RejectedBy:"" });

  if (plan === "monthly") {
    // Membership is created/extended only when staff confirm this request
    return { pending: true, confirmedWashes:0, freeUsed:0, freeRedeemed:0, freePending:0, progressMod:0, rewardReady:false };
  }

  // Wash reward: keyed by phone
  const wrmData = wrm.getDataRange().getValues();
  let found = false;
  for (let i = 1; i < wrmData.length; i++) {
    const m = rowObj(wrmh, wrmData[i]);
    if (matchPhone(m.Phone, phone)) {
      wrm.getRange(i+1, col(wrmh,"Email")).setValue(email);
      found = true; break;
    }
  }
  if (!found) {
    appendObj_(wrm, {
      Phone: storePhone(phone), Email: email, ConfirmedWashes: 0, FreeUsed: 0, FreeRedeemed: 0, JoinedAt: td, Plate: ""
    });
  }

  return getWashProgress(phone, plate, plan);
}

// ═══════════════════════════════════════════════════════════════
// CONFIRM WASH (staff pending queue)
//   reward plan  → counts a 3-get-1 wash
//   monthly plan → staff confirm the customer's membership purchase:
//                  creates or extends the membership; that day counts as washed
// ═══════════════════════════════════════════════════════════════
function confirmWash(d) {
  const ws  = getSheet("WashPurchases",     WASH_HEADERS);
  const wrm = getSheet("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
  const wh  = getHeaders(ws);
  const wrmh= getHeaders(wrm);
  const staffName = (d.staffName || "").trim();

  const wData = ws.getDataRange().getValues();
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (String(r.ID) !== String(d.id)) continue;

    const status = String(r.Status).toLowerCase();
    if (status === "done") return { success: true, alreadyDone: true };
    if (status === "rejected") return { success:false, code:"already_rejected",
      error:"This request was already rejected. / 该申请已被拒绝。" };

    const plate    = String(r.Plate).toUpperCase().trim();
    const phone    = normalizePhone(r.Phone);
    const email    = String(r.Email || "");
    const plan     = String(r.Plan  || "").toLowerCase();
    const tier     = String(r.MonthlyTier || "");

    if (plan === "monthly") {
      // Decide the ticket BEFORE this row turns "done" (a pending row never counts)
      const ticket = purchaseTicket_(plate);
      const act = activateMonthly_({ plate, phone, email, tier, startDate: ymd(r.StartDate) || ymd(r.WashDate) });
      if (!act.success) return act;
      // The request row becomes the activation record.
      // WashDate = day the ticket is actually issued (today), or "" when no ticket.
      // The membership period itself comes from StartDate (kept on the row).
      ws.getRange(i+1, col(wh,"Status")).setValue("done");
      ws.getRange(i+1, col(wh,"WashDate")).setValue(ticket.washDate);
      ws.getRange(i+1, col(wh,"ConfirmedAt")).setValue(nowTs());
      ws.getRange(i+1, col(wh,"ConfirmedBy")).setValue(staffName);
      sendMonthlyActivatedEmail_(email, plate, tier, act.startDate, act.expiryDate, act.renewed);
      const out = { success: true, monthly: true, renewed: act.renewed, startDate: act.startDate,
                    expiryDate: act.expiryDate, ticketIssued: ticket.ticketIssued };
      if (!ticket.ticketIssued) out.message = MSG_NO_TICKET;
      return out;
    }

    // Wash reward — update by phone
    const washDate = ymd(r.WashDate);
    ws.getRange(i+1, col(wh,"Status")).setValue("done");
    ws.getRange(i+1, col(wh,"ConfirmedAt")).setValue(nowTs());
    ws.getRange(i+1, col(wh,"ConfirmedBy")).setValue(staffName);
    // Same member lookup as staff add / search (phone first; plate when there is no phone)
    const f = findRewardMember_(phone, plate, true);
    if (f.m) {
      const out = addRewardWash_(f);
      sendWashConfirmEmail(email, plate, plan, tier, out.confirmedWashes, out.freeUsed, "", "", washDate);
    }
    return { success: true };
  }
  return { error: "Not found" };
}

// ═══════════════════════════════════════════════════════════════
// REJECT WASH  (a rejected monthly application never touches membership)
// ═══════════════════════════════════════════════════════════════
function rejectWash(d) {
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  const wh = getHeaders(ws);
  const staffName = (d.staffName || "").trim();
  const wData = ws.getDataRange().getValues();
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (String(r.ID) === String(d.id)) {
      if (String(r.Status).toLowerCase() === "done") return { success:false, code:"already_done",
        error:"This request was already confirmed and cannot be rejected. / 该申请已确认，不能再拒绝。" };
      ws.getRange(i+1, col(wh,"Status")).setValue("rejected");
      ws.getRange(i+1, col(wh,"RejectedAt")).setValue(nowTs());
      ws.getRange(i+1, col(wh,"RejectedBy")).setValue(staffName);
      return { success: true };
    }
  }
  return { error: "Not found" };
}

// ═══════════════════════════════════════════════════════════════
// SUBMIT FEEDBACK
// ═══════════════════════════════════════════════════════════════
function submitFeedback(d) {
  const msg      = (d.message  || "").trim();
  const name     = (d.name    || "").trim();
  const email    = (d.email   || "").trim();
  const rating   = d.rating   || "";
  const location = (d.location|| "").trim();
  if (!msg) return { error: "Message is required." };
  const fs = getSheet("Feedback", FEEDBACK_HEADERS);
  appendObj_(fs, { ID:Date.now(), Name:name, Email:email, Rating:rating, Location:location,
    Message:msg, SubmittedAt:nowTs() });
  // Auto-confirm email to customer
  if (email) sendFeedbackAckEmail(email, name);
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// GET PENDING — filtered by location for staff portal
// ═══════════════════════════════════════════════════════════════
// "Sinopec Frankston" / "frankston" / "Frankston" → "frankston"
function stationKey_(v) {
  return String(v || "").toLowerCase().replace(/^\s*(sinopec|bp|liberty)\s+/, "").replace(/\s+/g, " ").trim();
}
function getPendingAll(location) {
  const loc = stationKey_(location);
  const cs  = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const ch  = getHeaders(cs);
  const cData = cs.getDataRange().getValues();
  const coffeePending = [];
  for (let i = 1; i < cData.length; i++) {
    const r = rowObj(ch, cData[i]);
    if (String(r.Status).toLowerCase() !== "pending") continue;
    if (loc && stationKey_(r.Location) !== loc) continue;
    coffeePending.push({
      type:"coffee", id:r.ID, name:r.Name, phone:r.Phone, email:r.Email,
      location:r.Location,
      purchaseDate:ymd(r.PurchaseDate||r.CreatedAt||""),
      notes:r.Notes, submittedAt:ymd(r.CreatedAt)
    });
  }

  const ws  = getSheet("WashPurchases", WASH_HEADERS);
  const wh  = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  const washPending = [];
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (String(r.Status).toLowerCase() !== "pending") continue;
    if (loc && stationKey_(r.Location) !== loc) continue;
    washPending.push({
      type:"wash", id:r.ID, plate:r.Plate, phone:r.Phone, email:r.Email,
      plan:r.Plan, monthlyTier:r.MonthlyTier, location:r.Location,
      notes:r.Notes, receiptUrl:r.ReceiptURL,
      washDate:ymd(r.WashDate),
      startDate:ymd(r.StartDate||"")
    });
  }

  return { coffeePending, washPending };
}

// ═══════════════════════════════════════════════════════════════
// SEARCH
// ═══════════════════════════════════════════════════════════════
function monthlyResult_(m, washedToday) {
  return {
    found:true, type:"monthly", plate:m.Plate, phone:normalizePhone(m.Phone), email:m.Email,
    monthlyTier:m.MonthlyTier,
    confirmedWashes:Number(m.ConfirmedWashes)||0,
    freeUsed:Number(m.FreeUsed)||0,
    joinedAt:ymd(m.JoinedAt),
    expiryDate:ymd(m.ExpiryDate),
    washedToday: !!washedToday
  };
}
function searchPlate(plate) {
  const f = findMonthlyMember_(plate, false);
  return f.m ? monthlyResult_(f.m, checkWashedToday(f.m.Plate)) : { found:false };
}

// Search monthly membership by phone number
function searchMonthlyByPhone(phone) {
  if (!phone) return { found: false };
  const wmm  = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  const wmmh = getHeaders(wmm);
  const wmmData = wmm.getDataRange().getValues();
  for (let i = 1; i < wmmData.length; i++) {
    const m = rowObj(wmmh, wmmData[i]);
    if (normalizePhone(m.Phone) && matchPhone(m.Phone, phone)) return monthlyResult_(m, checkWashedToday(m.Plate));
  }
  return { found: false };
}

// Has the plate used today's wash? (activation/renewal day counts as used)
function checkWashedToday(plate) {
  return washedOn_(plate, today());
}

function coffeeResult_(m) {
  const freeUsed     = Number(m.FreeUsed)     || 0;
  const freeRedeemed = Number(m.FreeRedeemed) || 0;
  return {
    found:true, name:m.Name, phone:normalizePhone(m.Phone), email:m.Email,
    confirmedPurchases:Number(m.ConfirmedPurchases)||0,
    freeUsed, freeRedeemed,
    freePending: freeUsed - freeRedeemed,
    rewardReady: freeUsed > freeRedeemed,
    joinedAt:ymd(m.JoinedAt)
  };
}
function searchCoffee(phone) {
  if (!normalizePhone(phone)) return { found:false };
  const cms  = getSheet("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const cmh  = getHeaders(cms);
  const cmData = cms.getDataRange().getValues();
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) return coffeeResult_(m);
  }
  return { found:false };
}

// ═══════════════════════════════════════════════════════════════
// LOOKUP — one request for the staff page (each sheet read once)
//   q = mobile (04xxxxxxxx / 4xxxxxxxx) or plate.
//   mobile → coffee, wash 3-get-1, monthly (by phone), history
//   plate  → wash 3-get-1 (plate member, else phone used with the plate), monthly (by plate);
//            if either has a mobile, coffee + history for that mobile too.
//   Result fields have the same shape as searchCoffee / searchWashReward / searchPlate.
// ═══════════════════════════════════════════════════════════════
function lookup_(q) {
  const raw = String(q || "").toUpperCase().replace(/\s/g, "").trim();
  if (!raw) return { success:false, error:"Please enter a mobile or plate number." };
  const isPhone = /^(04|4)\d{8}$/.test(raw);
  const read = (name, headers) => {
    const sh = getSheet(name, headers);
    return { h: getHeaders(sh), d: sh.getDataRange().getValues() };
  };
  const W  = read("WashPurchases", WASH_HEADERS);
  const R  = read("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
  const M  = read("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  const CM = read("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const td = today();
  const each = (t, fn) => { for (let i = 1; i < t.d.length; i++) { const r = fn(rowObj(t.h, t.d[i]), i); if (r) return r; } return null; };
  const coffeeFor = ph => each(CM, m => matchPhone(m.Phone, ph) ? coffeeResult_(m) : null) || { found:false };
  const washForPhone = ph => each(R, m => (normalizePhone(m.Phone) && matchPhone(m.Phone, ph)) ? rewardResult_(m, "") : null);
  const monthlyOut = m => monthlyResult_(m, washedOn_(m.Plate, td, undefined, W.h, W.d));

  const out = { success:true, kind: isPhone ? "phone" : "plate", query: raw, linkedPhone: "",
                coffee:{ found:false }, wash:{ found:false }, monthly:{ found:false }, history:[] };
  let plate = "";

  if (isPhone) {
    const ph = normalizePhone(raw);
    out.query = ph; out.linkedPhone = ph;
    out.coffee  = coffeeFor(ph);
    out.wash    = washForPhone(ph) || { found:false };
    out.monthly = each(M, m => (normalizePhone(m.Phone) && matchPhone(m.Phone, ph)) ? monthlyOut(m) : null) || { found:false };
  } else {
    plate = upPlate_(raw);
    out.query = plate;
    const key = plateKey_(plate);
    // wash 3-get-1: plate member first, then the phone most recently used with this plate
    let wash = R.h.indexOf("Plate") >= 0
      ? each(R, m => (!normalizePhone(m.Phone) && plateKey_(m.Plate) === key) ? rewardResult_(m, plate) : null)
      : null;
    if (!wash) {
      let ph = "";
      for (let i = W.d.length - 1; i >= 1 && !ph; i--) {
        const r = rowObj(W.h, W.d[i]);
        if (plateKey_(r.Plate) === key && String(r.Plan).toLowerCase() !== "monthly") ph = normalizePhone(r.Phone);
      }
      if (ph) { wash = washForPhone(ph); if (wash) wash.plate = plate; }
    }
    out.wash = wash || { found:false };
    const mi = monthlyIndex_(M.h, M.d, plate);
    out.monthly = mi < 0 ? { found:false } : monthlyOut(rowObj(M.h, M.d[mi]));
    out.linkedPhone = (out.wash.found && out.wash.phone) || (out.monthly.found && out.monthly.phone) || "";
    if (out.linkedPhone) out.coffee = coffeeFor(out.linkedPhone);
  }

  // History: coffee + wash rows for the mobile, plus (plate search) wash rows for the plate
  const ph = out.linkedPhone, key = plateKey_(plate), hist = [];
  if (ph) {
    const CP = read("CoffeePurchases", COFFEE_HEADERS);
    each(CP, r => { if (matchPhone(r.Phone, ph)) hist.push({ type:"coffee", date: ymd(r.PurchaseDate),
      location: r.Location || "", status: String(r.Status || "pending").toLowerCase(), at: String(r.CreatedAt || "") }); });
  }
  if (ph || key) {
    each(W, r => {
      const mine = (ph && matchPhone(r.Phone, ph)) || (key && plateKey_(r.Plate) === key);
      if (mine) hist.push({ type: String(r.Plan).toLowerCase() === "monthly" ? "monthly" : "wash",
        date: ymd(r.WashDate || r.StartDate || ""), location: r.Location || "",
        status: String(r.Status || "pending").toLowerCase(), at: String(r.CreatedAt || "") });
    });
  }
  hist.sort((a, b) => b.at.localeCompare(a.at));
  out.history = hist.slice(0, 30).map(x => ({ type:x.type, date:x.date, location:x.location, status:x.status, submittedAt: ymd(x.at) }));
  return out;
}

// Search wash reward progress by phone
function searchWashReward(phone) {
  if (!normalizePhone(phone)) return { found:false };   // never match plate members (empty phone)
  const f = findRewardMember_(phone, "", false);
  return f.m ? rewardResult_(f.m, "") : { found:false };
}

// Search wash reward progress by plate:
//   1) plate member (no phone)  2) phone used with this plate before → that phone member
function searchWashByPlate(plate) {
  const pl = upPlate_(plate);
  if (!pl) return { found: false };
  const f = findRewardMember_("", pl, false);
  return f.m ? rewardResult_(f.m, pl) : { found: false };
}

// ═══════════════════════════════════════════════════════════════
// PROGRESS HELPERS
// ═══════════════════════════════════════════════════════════════
function getCoffeeProgress(phone) {
  const cms  = getSheet("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const cmh  = getHeaders(cms);
  const cmData = cms.getDataRange().getValues();
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) {
      const c            = Number(m.ConfirmedPurchases) || 0;
      const freeUsed     = Number(m.FreeUsed)     || 0;
      const freeRedeemed = Number(m.FreeRedeemed) || 0;
      return { confirmedPurchases:c, freeUsed, freeRedeemed,
               freePending: freeUsed - freeRedeemed,
               progressMod:c%5, rewardReady: freeUsed > freeRedeemed };
    }
  }
  return { confirmedPurchases:0, freeUsed:0, freeRedeemed:0, freePending:0, progressMod:0, rewardReady:false };
}

function getWashProgress(phone, plate, plan) {
  if (plan === "monthly") {
    const wmm  = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
    const wmmh = getHeaders(wmm);
    const wmmData = wmm.getDataRange().getValues();
    for (let i = 1; i < wmmData.length; i++) {
      const m = rowObj(wmmh, wmmData[i]);
      if (plateKey_(m.Plate) === plateKey_(plate)) {
        const c = Number(m.ConfirmedWashes) || 0;
        return { confirmedWashes:c, freeUsed:0, freeRedeemed:0, freePending:0, progressMod:c%3, rewardReady:false };
      }
    }
  } else {
    const wrm  = getSheet("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
    const wrmh = getHeaders(wrm);
    const wrmData = wrm.getDataRange().getValues();
    for (let i = 1; i < wrmData.length; i++) {
      const m = rowObj(wrmh, wrmData[i]);
      if (matchPhone(m.Phone, phone)) {
        const c            = Number(m.ConfirmedWashes) || 0;
        const freeUsed     = Number(m.FreeUsed)     || 0;
        const freeRedeemed = Number(m.FreeRedeemed) || 0;
        return { confirmedWashes:c, freeUsed, freeRedeemed,
                 freePending: freeUsed - freeRedeemed,
                 progressMod:c%3, rewardReady: freeUsed > freeRedeemed };
      }
    }
  }
  return { confirmedWashes:0, freeUsed:0, freeRedeemed:0, freePending:0, progressMod:0, rewardReady:false };
}

// ═══════════════════════════════════════════════════════════════
// ADMIN DATA
// ═══════════════════════════════════════════════════════════════
function getRewardsAdmin() {
  const td = today();
  const cs = getSheet("CoffeePurchases", COFFEE_HEADERS); const ch = getHeaders(cs);
  const cData = cs.getDataRange().getValues();
  let coffeePending=0, coffeeToday=0;
  for (let i=1;i<cData.length;i++){
    const r=rowObj(ch,cData[i]);
    if(String(r.Status).toLowerCase()==="pending") coffeePending++;
    if(ymd(r.CreatedAt)===td&&String(r.Status).toLowerCase()==="done") coffeeToday++;
  }
  const ws = getSheet("WashPurchases", WASH_HEADERS); const wh = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  let washPending=0, washToday=0;
  for (let i=1;i<wData.length;i++){
    const r=rowObj(wh,wData[i]);
    if(String(r.Status).toLowerCase()==="pending") washPending++;
    if(ymd(r.WashDate)===td&&String(r.Status).toLowerCase()==="done") washToday++;
  }
  const wmm = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS); const wmmh = getHeaders(wmm);
  const wmmData = wmm.getDataRange().getValues();
  const monthlyMembers=[];
  for (let i=1;i<wmmData.length;i++){
    const m=rowObj(wmmh,wmmData[i]);
    monthlyMembers.push({plate:m.Plate,phone:m.Phone,monthlyTier:m.MonthlyTier,
      confirmedWashes:Number(m.ConfirmedWashes)||0,joinedAt:ymd(m.JoinedAt),expiryDate:ymd(m.ExpiryDate)});
  }
  const wrm = getSheet("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS); const wrmh = getHeaders(wrm);
  const wrmData = wrm.getDataRange().getValues();
  const washRewardMembers=[];
  for (let i=1;i<wrmData.length;i++){
    const m=rowObj(wrmh,wrmData[i]);
    washRewardMembers.push({phone:m.Phone,plate:upPlate_(m.Plate),confirmedWashes:Number(m.ConfirmedWashes)||0,
      freeUsed:Number(m.FreeUsed)||0, freeRedeemed:Number(m.FreeRedeemed)||0,
      freePending:Math.max(0,(Number(m.FreeUsed)||0)-(Number(m.FreeRedeemed)||0))});
  }
  const cms = getSheet("CoffeeMembers", COFFEE_MEMBER_HEADERS); const cmh = getHeaders(cms);
  const cmData = cms.getDataRange().getValues();
  const coffeeMembers=[];
  for (let i=1;i<cmData.length;i++){
    const m=rowObj(cmh,cmData[i]);
    coffeeMembers.push({name:m.Name,phone:m.Phone,confirmedPurchases:Number(m.ConfirmedPurchases)||0,
      freeUsed:Number(m.FreeUsed)||0, freeRedeemed:Number(m.FreeRedeemed)||0,
      freePending:Math.max(0,(Number(m.FreeUsed)||0)-(Number(m.FreeRedeemed)||0))});
  }
  const fs = getSheet("Feedback", FEEDBACK_HEADERS); const fh = getHeaders(fs);
  const fData = fs.getDataRange().getValues();
  const recentFeedback=[];
  for (let i=Math.max(1,fData.length-200);i<fData.length;i++){
    const r=rowObj(fh,fData[i]);
    recentFeedback.push({name:r.Name||"Anonymous",email:r.Email,rating:r.Rating,location:r.Location||'',message:r.Message,submittedAt:ymd(r.SubmittedAt)});
  }
  return {
    summary:{coffeePending,coffeeToday,washPending,washToday,monthlyCount:monthlyMembers.length},
    monthlyMembers,washRewardMembers,coffeeMembers,recentFeedback:recentFeedback.reverse()
  };
}

// ═══════════════════════════════════════════════════════════════
// CUSTOMER SELF-SERVICE PROGRESS LOOKUP
// ═══════════════════════════════════════════════════════════════
function getCustomerProgress(phone, plate) {
  if (!phone) return { error: "phone required" };

  const result = { coffee: { found: false }, wash: { found: false }, monthly: { found: false }, history: [] };

  // ── Coffee progress ──
  const cms   = getSheet("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const cmh   = getHeaders(cms);
  const cmData = cms.getDataRange().getValues();
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) {
      const conf         = Number(m.ConfirmedPurchases) || 0;
      const freeUsed     = Number(m.FreeUsed)     || 0;
      const freeRedeemed = Number(m.FreeRedeemed) || 0;
      result.coffee = {
        found: true, name: m.Name, phone: m.Phone,
        confirmedPurchases: conf, progressMod: conf % 5,
        freeUsed, freeRedeemed, freePending: freeUsed - freeRedeemed,
        rewardReady: freeUsed > freeRedeemed
      };
      break;
    }
  }

  // ── Wash 3-get-1 progress ──
  const wrm   = getSheet("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
  const wrmh  = getHeaders(wrm);
  const wrmData = wrm.getDataRange().getValues();
  for (let i = 1; i < wrmData.length; i++) {
    const m = rowObj(wrmh, wrmData[i]);
    if (matchPhone(m.Phone, phone)) {
      const conf         = Number(m.ConfirmedWashes) || 0;
      const freeUsed     = Number(m.FreeUsed)     || 0;
      const freeRedeemed = Number(m.FreeRedeemed) || 0;
      result.wash = {
        found: true, phone: m.Phone,
        confirmedWashes: conf, progressMod: conf % 3,
        freeUsed, freeRedeemed, freePending: freeUsed - freeRedeemed,
        rewardReady: freeUsed > freeRedeemed
      };
      break;
    }
  }

  // ── Monthly membership (by plate if provided) ──
  if (plate) {
    const wmm   = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
    const wmmh  = getHeaders(wmm);
    const wmmData = wmm.getDataRange().getValues();
    for (let i = 1; i < wmmData.length; i++) {
      const m = rowObj(wmmh, wmmData[i]);
      if (plateKey_(m.Plate) === plateKey_(plate)) {
        result.monthly = {
          found: true, plate: m.Plate, phone: m.Phone,
          monthlyTier: m.MonthlyTier,
          confirmedWashes: Number(m.ConfirmedWashes) || 0,
          joinedAt: ymd(m.JoinedAt),
          expiryDate: ymd(m.ExpiryDate)
        };
        break;
      }
    }
  }

  // ── Submission history (coffee + wash purchases, most recent first) ──
  const history = [];

  // Coffee purchases
  const cs   = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const ch   = getHeaders(cs);
  const cData = cs.getDataRange().getValues();
  for (let i = 1; i < cData.length; i++) {
    const r = rowObj(ch, cData[i]);
    if (matchPhone(r.Phone, phone)) {
      history.push({
        type: "coffee",
        date: ymd(r.PurchaseDate),
        location: r.Location || "",
        status: String(r.Status || "pending").toLowerCase(),
        submittedAt: ymd(r.CreatedAt)
      });
    }
  }

  // Wash purchases
  const ws   = getSheet("WashPurchases", WASH_HEADERS);
  const wh   = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (matchPhone(r.Phone, phone)) {
      history.push({
        type: r.Plan === "monthly" ? "monthly" : "wash",
        date: ymd(r.WashDate || r.StartDate || ""),
        location: r.Location || "",
        status: String(r.Status || "pending").toLowerCase(),
        submittedAt: ymd(r.CreatedAt)
      });
    }
  }

  // Sort newest first
  history.sort((a, b) => (b.submittedAt || "").localeCompare(a.submittedAt || ""));
  result.history = history.slice(0, 30);

  return result;
}

// ═══════════════════════════════════════════════════════════════
// STAFF DIRECT ADD (bypasses pending — confirmed immediately)
// ═══════════════════════════════════════════════════════════════

// A staff add for the same customer in the last REPEAT_WINDOW_MS? (e.g. a second tap after a
// slow reply). Returns { at, by } of that row, or null. Only the newest 300 rows are checked.
function recentStaffAdd_(sheetName, headers, match) {
  const sh = getSheet(sheetName, headers);
  const last = sh.getLastRow();
  if (last < 2) return null;
  const h = getHeaders(sh);
  const n = Math.min(300, last - 1);
  const vals = sh.getRange(last - n + 1, 1, n, h.length).getValues();
  const now = Date.now();
  for (let i = vals.length - 1; i >= 0; i--) {
    const r = rowObj(h, vals[i]);
    if (String(r.Notes || "").indexOf(NOTE_RECORDED) !== 0) continue;
    const t = Object.prototype.toString.call(r.CreatedAt) === "[object Date]" ? r.CreatedAt.getTime() : Date.parse(String(r.CreatedAt));
    if (isNaN(t)) continue;
    if (now - t > REPEAT_WINDOW_MS) break;          // rows are in time order: older ones can stop the scan
    if (match(r)) return { at: Utilities.formatDate(new Date(t), TZ, "HH:mm:ss"), by: String(r.ConfirmedBy || "") };
  }
  return null;
}
// Wash 3-get-1: has this customer already had a confirmed wash recorded for `date`?
// Rows are in time order, so the scan stops once CreatedAt is more than 2 days old.
function sameDayWash_(phone, plate, date) {
  const sh = getSheet("WashPurchases", WASH_HEADERS);
  const last = sh.getLastRow();
  if (last < 2) return null;
  const h = getHeaders(sh);
  const n = Math.min(500, last - 1);
  const vals = sh.getRange(last - n + 1, 1, n, h.length).getValues();
  const cutoff = Date.now() - 2 * 24 * 60 * 60 * 1000;
  const key = plateKey_(plate);
  for (let i = vals.length - 1; i >= 0; i--) {
    const r = rowObj(h, vals[i]);
    const t = Object.prototype.toString.call(r.CreatedAt) === "[object Date]" ? r.CreatedAt.getTime() : Date.parse(String(r.CreatedAt));
    if (!isNaN(t) && t < cutoff) break;
    if (String(r.Plan).toLowerCase() === "monthly" || String(r.Status).toLowerCase() !== "done") continue;
    if (ymd(r.WashDate) !== date) continue;
    const same = (phone && matchPhone(r.Phone, phone)) || (key && plateKey_(r.Plate) === key);
    if (!same) continue;
    const at = isNaN(t) ? "" : Utilities.formatDate(new Date(t), TZ, "HH:mm");
    return { at, by: String(r.ConfirmedBy || "") };
  }
  return null;
}
function sameDayReply_(hit) {
  return { success:false, code:"recent_duplicate", lastAt: hit.at, lastBy: hit.by,
    error:`A wash was already added today${hit.at ? " at " + hit.at : ""}${hit.by ? " by " + hit.by : ""}. Add another? / 今天${hit.at ? " " + hit.at : ""}${hit.by ? " 已由 " + hit.by + " " : " 已"}登记过一次洗车，确定再登记一次？` };
}
function repeatReply_(hit) {
  return { success:false, code:"recent_duplicate", lastAt: hit.at, lastBy: hit.by,
    error:`Already added at ${hit.at}${hit.by ? " by " + hit.by : ""}. Add again? / ${hit.at}${hit.by ? " " + hit.by : ""} 刚刚已登记过，确定再登记一次？` };
}
function staffAddCoffee(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const phone     = normalizePhone(d.phone || "");
  const staffName = String(d.staffName || "Staff").trim();
  const station   = String(d.station || "").trim();
  const date      = String(d.date || today()).trim();
  if (!phone) return { success:false, error:"phone required" };

  if (!d.confirmRepeat) {
    const hit = recentStaffAdd_("CoffeePurchases", COFFEE_HEADERS, r => matchPhone(r.Phone, phone));
    if (hit) return repeatReply_(hit);
  }

  const cs  = getSheet("CoffeePurchases", COFFEE_HEADERS);
  const cms = getSheet("CoffeeMembers",   COFFEE_MEMBER_HEADERS);
  const cmh = getHeaders(cms);
  const td  = today();

  // Write a confirmed purchase record directly
  const id = Date.now();
  appendObj_(cs, { ID:id, Name:"", Phone:storePhone(phone), Email:"", Location:station,
    PurchaseDate:date, Notes:NOTE_RECORDED, Status:"done", ConfirmedPurchases:0, FreeUsed:0,
    CreatedAt:nowTs(), ConfirmedAt:nowTs(), ConfirmedBy:staffName });

  // Update or create member record
  const cmData = cms.getDataRange().getValues();
  let memberFound = false;
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) {
      let newCount = (Number(m.ConfirmedPurchases) || 0) + 1;
      let freeUsed = Number(m.FreeUsed) || 0;
      cms.getRange(i+1, col(cmh,"ConfirmedPurchases")).setValue(newCount);
      if (newCount % 5 === 0) {
        freeUsed += 1;
        cms.getRange(i+1, col(cmh,"FreeUsed")).setValue(freeUsed);
      }
      memberFound = true;
      break;
    }
  }
  if (!memberFound) {
    appendObj_(cms, { Phone:storePhone(phone), Email:"", Name:"", ConfirmedPurchases:1,
      FreeUsed:0, FreeRedeemed:0, JoinedAt:td });
  }

  return { success:true, ...getCoffeeProgress(phone) };
}

function staffAddWash(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const phone     = normalizePhone(d.phone || "");
  const plate     = String(d.plate || "").toUpperCase().trim();
  const staffName = String(d.staffName || "Staff").trim();
  const station   = String(d.station || "").trim();
  const date      = String(d.date || today()).trim();
  if (!phone && !plate) return { success:false, error:"phone or plate required" };

  if (!d.confirmRepeat) {
    const hit = sameDayWash_(phone, plate, ymd(date) || today());
    if (hit) return sameDayReply_(hit);
  }

  // Which member this wash counts for — decided BEFORE the new row is written,
  // using the same order as searchWashByPlate (plate member, then phone used with the plate)
  const f = findRewardMember_(phone, plate, true);

  // Write confirmed wash record
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  appendObj_(ws, { ID:Date.now(), Plate:plate, Phone: phone ? storePhone(phone) : "", Email:"",
    Plan:"reward", MonthlyTier:"", Location:station, Notes: phone ? NOTE_RECORDED : NOTE_RECORDED_PLATE,
    ReceiptURL:"", Status:"done", WashDate:date, StartDate:"", CreatedAt:nowTs(), ConfirmedAt:nowTs(),
    ConfirmedBy:staffName, RejectedAt:"", RejectedBy:"" });

  // Count it (creates the member — phone member or plate member — when new)
  const progress = addRewardWash_(f);
  return { success:true, phone: f.phone, plate: f.phone ? plate : f.plate, ...progress };
}

// Staff take payment at the counter and activate/renew straight away
function staffAddMonthly(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const plate     = String(d.plate || "").toUpperCase().trim();
  const phone     = normalizePhone(d.phone || "");
  const tier      = String(d.tier || "").trim();
  const staffName = String(d.staffName || "Staff").trim();
  const station   = String(d.station || "").trim();
  if (!plate)  return { success:false, error:"plate required" };
  if (!phone)  return { success:false, error:"phone required" };
  if (!tier)   return { success:false, error:"tier required" };

  const ticket = purchaseTicket_(plate);
  const act = activateMonthly_({ plate, phone, tier, startDate: d.date });
  if (!act.success) return act;

  // Activation record. WashDate = today's ticket, or "" if today's wash was already used
  // (then this row is not a wash and does not take a second ticket).
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  appendObj_(ws, { ID:Date.now(), Plate:plate, Phone:storePhone(phone), Email:"", Plan:"monthly",
    MonthlyTier:tier, Location:station, Notes: act.renewed ? NOTE_RENEWED : NOTE_ACTIVATED,
    ReceiptURL:"", Status:"done", WashDate:ticket.washDate, StartDate:act.startDate,
    CreatedAt:nowTs(), ConfirmedAt:nowTs(), ConfirmedBy:staffName, RejectedAt:"", RejectedBy:"" });

  act.ticketIssued = ticket.ticketIssued;
  if (!ticket.ticketIssued) act.message = MSG_NO_TICKET;
  return act;
}

// ═══════════════════════════════════════════════════════════════
// STAFF CONFIRM MONTHLY WASH (daily wash confirmation)
// ═══════════════════════════════════════════════════════════════
function staffConfirmMonthlyWash(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const plate     = String(d.plate || "").toUpperCase().trim();
  const phone     = normalizePhone(d.phone || "");
  const staffName = String(d.staffName || "Staff").trim();
  const station   = String(d.station || "").trim();
  let   date      = ymd(d.date || "");
  if (!isYMD(date)) date = today();
  if (!plate) return { success:false, error:"plate required" };

  const found = findMonthlyMember_(plate);
  const memberData = found.m;
  const problem = membershipProblem_(memberData, date);
  if (problem) return problem;

  // One ticket per day — the activation/renewal day already counts
  if (washedOn_(plate, date)) return { success:false, error:"already_washed" };

  // Write to WashPurchases as done
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  appendObj_(ws, { ID:Date.now(), Plate:plate, Phone: phone ? storePhone(phone) : "",
    Email:memberData.Email||"", Plan:"monthly", MonthlyTier:memberData.MonthlyTier||"", Location:station,
    Notes:NOTE_DAILY, ReceiptURL:"", Status:"done", WashDate:date, StartDate:"", CreatedAt:nowTs(),
    ConfirmedAt:nowTs(), ConfirmedBy:staffName, RejectedAt:"", RejectedBy:"" });

  // Update WashMonthlyMembers: increment count, append date
  const wmm = found.sh, wmmh = found.h, row = found.rowIndex;
  let newCount = (Number(memberData.ConfirmedWashes) || 0) + 1;
  wmm.getRange(row, col(wmmh,"ConfirmedWashes")).setValue(newCount);
  const existing = String(memberData.WashDates || "").trim();
  wmm.getRange(row, col(wmmh,"WashDates")).setValue(existing ? existing+", "+date : date);

  // Send confirmation email if we have one
  if (memberData.Email) {
    sendWashConfirmEmail(memberData.Email, plate, "monthly", memberData.MonthlyTier||"",
      newCount, 0, ymd(memberData.JoinedAt), ymd(memberData.ExpiryDate), date);
  }

  return { success:true, confirmedWashes:newCount, washedToday:true };
}

// ═══════════════════════════════════════════════════════════════
// REDEEM FREE REWARD
// ═══════════════════════════════════════════════════════════════
function redeemCoffee(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const phone     = normalizePhone(d.phone || "");
  const staffName = String(d.staffName || "Staff").trim();
  if (!phone) return { success:false, error:"phone required" };

  const cms  = getSheet("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const cmh  = getHeaders(cms);
  const cmData = cms.getDataRange().getValues();
  for (let i = 1; i < cmData.length; i++) {
    const m = rowObj(cmh, cmData[i]);
    if (matchPhone(m.Phone, phone)) {
      const freeUsed     = Number(m.FreeUsed)     || 0;
      const freeRedeemed = Number(m.FreeRedeemed) || 0;
      if (freeUsed <= freeRedeemed) return { success:false, error:"no_free_available" };
      const newRedeemed = freeRedeemed + 1;
      cms.getRange(i+1, col(cmh, "FreeRedeemed")).setValue(newRedeemed);
      logRedemption_("coffee", phone, "", d.station, staffName);
      return { success:true, freeRedeemed:newRedeemed, freePending: freeUsed - newRedeemed };
    }
  }
  return { success:false, error:"member_not_found" };
}

function redeemWash(d) {
  if (!d || !d.token || d.token !== REWARDS_TOKEN) return { success:false, error:"auth" };
  const phone     = normalizePhone(d.phone || "");
  const plate     = upPlate_(d.plate || "");
  if (!phone && !plate) return { success:false, error:"phone or plate required" };

  const f = findRewardMember_(phone, plate, true);
  if (!f.m) return { success:false, error:"member_not_found" };
  const freeUsed     = Number(f.m.FreeUsed)     || 0;
  const freeRedeemed = Number(f.m.FreeRedeemed) || 0;
  if (freeUsed <= freeRedeemed) return { success:false, error:"no_free_available" };
  const newRedeemed = freeRedeemed + 1;
  f.sh.getRange(f.rowIndex, col(f.h, "FreeRedeemed")).setValue(newRedeemed);
  logRedemption_("wash", f.phone, f.phone ? plate : f.plate, d.station, String(d.staffName || "Staff").trim());
  return { success:true, freeRedeemed:newRedeemed, freePending: freeUsed - newRedeemed };
}

// Who gave out which free reward, where and when
function logRedemption_(type, phone, plate, station, staffName) {
  appendObj_(getSheet("Redemptions", REDEMPTION_HEADERS), {
    ID: Date.now(), Type: type, Phone: phone ? storePhone(phone) : "", Plate: plate || "",
    Location: String(station || "").trim(), StaffName: staffName || "Staff", RedeemedAt: nowTs()
  });
}

// ═══════════════════════════════════════════════════════════════
// EMAILS
// ═══════════════════════════════════════════════════════════════
function sendCoffeeConfirmEmail(email, name, confirmedPurchases, freeUsed) {
  if (!email) return;
  try {
    const progress = confirmedPurchases % 5;
    const remaining = 5 - progress;
    const isFreeEarned = confirmedPurchases > 0 && progress === 0;
    const greeting = name ? `Hi ${name},` : "Hi there,";
    let subject, body;
    if (isFreeEarned) {
      subject = "🎉 You've Earned a Free Coffee! — Aries Petroleum";
      body = `${greeting}\n\nGreat news — you've earned a FREE coffee! ☕🎉\n\n─────────────────────────────\nTotal Confirmed Purchases:  ${confirmedPurchases}\nFree Coffees Earned:        ${freeUsed}\n─────────────────────────────\n\nYour next coffee is on us! Visit any Aries Petroleum station and show this email to staff to redeem.\n\nThank you for your loyalty!\n\n— Aries Petroleum Team`;
    } else {
      subject = "✅ Coffee Purchase Confirmed — Aries Petroleum";
      body = `${greeting}\n\nYour coffee purchase has been confirmed. Thank you for visiting Aries Petroleum!\n\n─────────────────────────────\nConfirmed Purchases:   ${confirmedPurchases}\nProgress:              ${progress}/5\nCoffees to go:         ${remaining} more\n─────────────────────────────\n\n${remaining === 1 ? "So close! Just 1 more coffee and your next one is FREE! 🎉" : `${5-remaining} down, ${remaining} to go!`}\n\n— Aries Petroleum Team`;
    }
    MailApp.sendEmail({ to:email, subject, body });
  } catch(err) { console.error("Coffee email failed: "+err); }
}

function sendWashConfirmEmail(email, plate, plan, tier, confirmedWashes, freeUsed, joinedAt, expiryDate, washDate) {
  if (!email) return;
  try {
    let subject, body;
    const washDateFmt = fmt(washDate);
    if (plan === "monthly") {
      subject = "✅ Car Wash Confirmed — Aries Petroleum Membership";
      body = `Hi there,\n\nYour car wash has been confirmed.\n\n─────────────────────────────\nPlate Number:   ${plate}\nDate:           ${washDateFmt}\nMembership:     ${tier || "Monthly"}\nExpiry Date:    ${fmt(expiryDate)}\n─────────────────────────────\n\nYour membership entitles you to 1 automatic wash per day at any participating Sinopec station.\n\n— Aries Petroleum Car Wash Team`;
    } else {
      const progress = confirmedWashes % 3;
      const remaining = 3 - progress;
      const isFreeEarned = confirmedWashes > 0 && progress === 0;
      if (isFreeEarned) {
        subject = "🎉 You've Earned a Free Car Wash! — Aries Petroleum";
        body = `Hi there,\n\nAmazing — you've earned a FREE car wash! 🎉\n\n─────────────────────────────\nDate:              ${washDateFmt}\nTotal Confirmed:   ${confirmedWashes} washes\n─────────────────────────────\n\nYour wash progress is tracked by your mobile number.\nSimply drive in to any participating Sinopec station and mention your phone number to redeem.\n\n— Aries Petroleum Car Wash Team`;
      } else {
        subject = "✅ Car Wash Confirmed — Aries Petroleum";
        body = `Hi there,\n\nYour car wash has been confirmed!\n\n─────────────────────────────\nDate:              ${washDateFmt}\nConfirmed Washes:  ${confirmedWashes}\nProgress:          ${progress}/3\nWashes to go:      ${remaining} more\n─────────────────────────────\n\nYour wash progress is tracked by your mobile number across all participating Sinopec stations.\n${remaining === 1 ? "Almost there! Just 1 more wash for a FREE wash! 🎉" : ""}\n\n— Aries Petroleum Car Wash Team`;
      }
    }
    MailApp.sendEmail({ to:email, subject, body });
  } catch(err) { console.error("Wash email failed: "+err); }
}

function sendMonthlyActivatedEmail_(email, plate, tier, startDate, expiryDate, renewed) {
  if (!email) return;
  try {
    MailApp.sendEmail({
      to: email,
      subject: renewed ? "✅ Car Wash Membership Renewed — Aries Petroleum"
                       : "✅ Car Wash Membership Activated — Aries Petroleum",
      body: `Hi there,\n\nYour car wash membership has been ${renewed ? "renewed" : "activated"}.\n\n─────────────────────────────\nPlate Number:   ${plate}\nMembership:     ${tier || "Monthly"}\n${renewed ? "" : `Start Date:     ${fmt(startDate)}\n`}Expiry Date:    ${fmt(expiryDate)}\n─────────────────────────────\n\nYour membership entitles you to 1 automatic wash per day at any participating Sinopec station.\n\n— Aries Petroleum Car Wash Team`
    });
  } catch(err) { console.error("Activation email failed: "+err); }
}

function sendFeedbackAckEmail(email, name) {
  if (!email) return;
  try {
    const greeting = name ? `Hi ${name},` : "Hi there,";
    MailApp.sendEmail({
      to: email,
      subject: "✅ We've Received Your Feedback — Aries Petroleum",
      body: `${greeting}\n\nThank you for taking the time to share your feedback with us.\n\nWe've received your message and our management team will review it. If you've left a question or concern, we aim to respond within 2 business days.\n\nWe really appreciate you helping us improve our service.\n\n— Aries Petroleum Team`
    });
  } catch(err) { console.error("Feedback ack email failed: "+err); }
}

// ═══════════════════════════════════════════════════════════════
// MONTHLY EXPIRY REMINDER
// ═══════════════════════════════════════════════════════════════
function checkExpiringMemberships() {
  const wmm  = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  const wmmh = getHeaders(wmm);
  const wmmData = wmm.getDataRange().getValues();
  const tz = TZ;
  const in3 = new Date(); in3.setDate(in3.getDate()+3);
  const in3Key = Utilities.formatDate(in3, tz, "yyyy-MM-dd");
  for (let i=1;i<wmmData.length;i++){
    const m = rowObj(wmmh, wmmData[i]);
    if (!m.ExpiryDate || !m.Email) continue;
    if (ymd(m.ExpiryDate) !== in3Key) continue;
    try {
      MailApp.sendEmail({
        to: String(m.Email||""),
        subject: "⏰ Your Aries Petroleum Car Wash Membership Expires in 3 Days",
        body: `Hi there,\n\nYour Aries Petroleum Car Wash membership is expiring soon.\n\n─────────────────────────────\nPlate Number:  ${m.Plate}\nMembership:    ${m.MonthlyTier || "Monthly"}\nExpiry Date:   ${fmt(m.ExpiryDate)}\n─────────────────────────────\n\nPlease renew at any participating Sinopec station before the expiry date.\n\n— Aries Petroleum Car Wash Team`
      });
    } catch(err) { console.error("Renewal reminder failed: "+err); }
  }
}

function createDailyTrigger() {
  ScriptApp.newTrigger("checkExpiringMemberships").timeBased().everyDays(1).atHour(10).create();
}

function setupAllSheets() {
  getSheet("CoffeePurchases",     COFFEE_HEADERS);
  getSheet("CoffeeMembers",       COFFEE_MEMBER_HEADERS);
  getSheet("WashPurchases",       WASH_HEADERS);
  getSheet("WashRewardMembers",   WASH_REWARD_MEMBER_HEADERS);
  getMonthlySheet_();
  getSheet("Feedback",            FEEDBACK_HEADERS);
  Logger.log("All sheets initialized successfully.");
}

// ═══════════════════════════════════════════════════════════════
// EXISTING MEMBER REVIEW — READ ONLY
//   previewMonthlyMembers() writes NOTHING. It lists rows a manager should
//   check by hand against payment records. Expiry dates are never changed
//   automatically.
//   applyCleanupMonthlyColumns() only fixes column garbage written by the old
//   code (FreeUsed = "active", staff names inside WashDates). No dates touched.
// ═══════════════════════════════════════════════════════════════
function previewMonthlyMembers() {
  const sh = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  const h  = getHeaders(sh);
  const data = sh.getDataRange().getValues();

  // Payment/activation evidence per plate from WashPurchases
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  const wh = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  const ev = {};
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (String(r.Plan).toLowerCase() !== "monthly") continue;
    const p = String(r.Plate).toUpperCase().trim();
    const e = ev[p] || (ev[p] = { paid: [], pending: 0, rejected: 0 });
    const st = String(r.Status).toLowerCase(), note = String(r.Notes || "");
    if (st === "done" && note !== NOTE_DAILY) e.paid.push(ymd(r.StartDate) || ymd(r.WashDate));
    else if (st === "pending") e.pending++;
    else if (st === "rejected") e.rejected++;
  }

  let flagged = 0;
  for (let i = 1; i < data.length; i++) {
    const m = rowObj(h, data[i]);
    const plate = String(m.Plate || "").toUpperCase().trim();
    if (!plate) continue;
    const joined = ymd(m.JoinedAt), exp = ymd(m.ExpiryDate);
    const e = ev[plate] || { paid: [], pending: 0, rejected: 0 };
    const notes = [];
    if (!isYMD(joined) || !isYMD(exp)) notes.push("start/expiry date missing or invalid");
    else if (exp === endOfNextMonthYMD_(joined) && exp !== addOneMonthYMD(joined))
      notes.push(`expiry ${exp} follows the old end-of-month rule (new rule would give ${addOneMonthYMD(joined)}) — keep as is unless payments say otherwise`);
    if (!e.paid.length) notes.push(`no confirmed payment/activation record (pending ${e.pending}, rejected ${e.rejected}) — may come from an unconfirmed application`);
    if (String(m.FreeUsed).toLowerCase() === "active") notes.push(`FreeUsed column holds "active"`);
    const parts = String(m.WashDates || "").split(",").map(s => s.trim()).filter(Boolean);
    if (parts.some(p => !isYMD(p))) notes.push("WashDates contains a non-date (staff name)");
    if (notes.length) {
      flagged++;
      Logger.log(`CHECK ${plate}: joined ${joined || "?"}, expiry ${exp || "?"}, payments [${e.paid.join(", ")}] | ${notes.join(" | ")}`);
    }
  }
  Logger.log(`Preview only — nothing written. ${flagged} row(s) to check.`);
}

function applyCleanupMonthlyColumns() {
  const sh = getSheet("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  const h  = getHeaders(sh);
  const data = sh.getDataRange().getValues();
  let changed = 0;
  for (let i = 1; i < data.length; i++) {
    const m = rowObj(h, data[i]);
    if (String(m.FreeUsed).toLowerCase() === "active") {
      sh.getRange(i+1, col(h,"FreeUsed")).setValue(0); changed++;
    }
    const parts = String(m.WashDates || "").split(",").map(s => s.trim()).filter(Boolean);
    const clean = parts.filter(isYMD);
    if (clean.length !== parts.length) {
      sh.getRange(i+1, col(h,"WashDates")).setValue(clean.join(", ")); changed++;
    }
  }
  SpreadsheetApp.flush();
  Logger.log(`Cleanup done — ${changed} cell(s) fixed. Dates were not changed.`);
}

// ═══════════════════════════════════════════════════════════════
// OLD PLATE-ONLY WASHES (before v2.3) — count them once
//   Before v2.3 a staff "Add wash" with only a plate wrote a WashPurchases row
//   (Plan "reward", Status "done", Phone empty, Notes "Staff-recorded") but never
//   counted it. These two functions find those rows.
//
//   At most ONE wash per plate per day is counted; other rows of that day are marked
//   rejected ("auto: same-day duplicate") and kept.
//   1) Run previewPlateOnlyWashes()  → writes NOTHING, lists what would be counted.
//   2) Check the log. Then run applyPlateOnlyWashes() ONCE.
//      Each counted row's Notes becomes "Staff-recorded-plate-backfilled", so running
//      it again never counts the same wash twice.
//   A wash goes to the same member a plate search shows: the plate member, or the
//   phone that was used with that plate before; otherwise a new plate member.
// ═══════════════════════════════════════════════════════════════
function plateOnlyBacklog_() {
  const ws = getSheet("WashPurchases", WASH_HEADERS);
  const wh = getHeaders(ws);
  const wData = ws.getDataRange().getValues();
  const byPlate = {};   // plate → [rowIndex…]
  for (let i = 1; i < wData.length; i++) {
    const r = rowObj(wh, wData[i]);
    if (String(r.Plan).toLowerCase() !== "reward") continue;
    if (String(r.Status).toLowerCase() !== "done") continue;
    if (normalizePhone(r.Phone)) continue;
    if (String(r.Notes || "").trim() !== NOTE_RECORDED) continue;
    const p = upPlate_(r.Plate);
    if (!p) continue;
    (byPlate[p] = byPlate[p] || []).push({ row: i + 1, date: ymd(r.WashDate), by: String(r.ConfirmedBy || "") });
  }
  // At most one counted wash per plate per day: the first row of each day counts,
  // the other rows of that day are same-day duplicates (repeat taps while the old version
  // showed nothing).
  Object.keys(byPlate).forEach(p => {
    const seen = {};
    byPlate[p].forEach(x => { x.dup = !!seen[x.date]; seen[x.date] = true; });
  });
  return { ws, wh, byPlate };
}

function previewPlateOnlyWashes() {
  const b = plateOnlyBacklog_();
  const plates = Object.keys(b.byPlate);
  let total = 0;
  let dups = 0;
  plates.forEach(p => {
    const rows = b.byPlate[p], keep = rows.filter(x => !x.dup), dup = rows.length - keep.length;
    total += keep.length; dups += dup;
    const f = findRewardMember_("", p, false);
    const target = f.m ? (f.phone ? `existing member ${f.phone}` : `existing plate member ${p}`)
                       : (f.phone ? `new member for phone ${f.phone}` : `new plate member ${p}`);
    const before = f.m ? (Number(f.m.ConfirmedWashes) || 0) : 0;
    Logger.log(`${p}: count ${keep.length} [${keep.map(x => x.date + " " + x.by).join(", ")}]` +
               (dup ? `, ${dup} same-day duplicate(s) not counted` : "") +
               ` → ${target}, ${before} → ${before + keep.length}`);
  });
  Logger.log(`Preview only — nothing written. ${total} wash(es) on ${plates.length} plate(s) would be counted; ${dups} same-day duplicate row(s) would be marked rejected.`);
}

function applyPlateOnlyWashes() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const b = plateOnlyBacklog_();
    const noteCol = col(b.wh, "Notes"), statusCol = col(b.wh, "Status");
    const rejAtCol = col(b.wh, "RejectedAt"), rejByCol = col(b.wh, "RejectedBy");
    let total = 0, dups = 0;
    Object.keys(b.byPlate).forEach(p => {
      const rows = b.byPlate[p], keep = rows.filter(x => !x.dup);
      rows.filter(x => x.dup).forEach(x => {
        b.ws.getRange(x.row, noteCol).setValue(NOTE_PLATE_DUPLICATE);
        b.ws.getRange(x.row, statusCol).setValue("rejected");
        if (rejAtCol) b.ws.getRange(x.row, rejAtCol).setValue(nowTs());
        if (rejByCol) b.ws.getRange(x.row, rejByCol).setValue("auto: same-day duplicate");
        dups++;
      });
      if (!keep.length) return;
      const f = findRewardMember_("", p, true);
      const out = addRewardWash_(f, keep.length);
      keep.forEach(x => b.ws.getRange(x.row, noteCol).setValue(NOTE_PLATE_BACKFILL));
      total += keep.length;
      Logger.log(`${p}: counted ${keep.length}${rows.length > keep.length ? ` (${rows.length - keep.length} same-day duplicate(s) marked rejected)` : ""} → now ${out.confirmedWashes} wash(es), ${out.freePending} free wash(es) waiting`);
    });
    SpreadsheetApp.flush();
    Logger.log(`Done — ${total} old plate-only wash(es) counted, ${dups} same-day duplicate row(s) marked rejected.`);
  } finally {
    lock.releaseLock();
  }
}

// ═══════════════════════════════════════════════════════════════
// AUDIT — READ ONLY. Run auditRewardCounts() from the editor; it writes nothing.
//   Compares each member's stored totals with the purchase rows behind them and lists
//   duplicates. Older data may differ for known reasons (manual edits, early versions);
//   use the list to check by hand.
// ═══════════════════════════════════════════════════════════════
function auditRewardCounts() {
  const read = (name, headers) => { const sh = getSheet(name, headers); const h = getHeaders(sh);
    return sh.getDataRange().getValues().slice(1).map(r => rowObj(h, r)); };
  const W = read("WashPurchases", WASH_HEADERS), R = read("WashRewardMembers", WASH_REWARD_MEMBER_HEADERS);
  const CP = read("CoffeePurchases", COFFEE_HEADERS), CM = read("CoffeeMembers", COFFEE_MEMBER_HEADERS);
  const M = read("WashMonthlyMembers", WASH_MONTHLY_MEMBER_HEADERS);
  let issues = 0;
  const say = m => { issues++; Logger.log(m); };

  // Wash 3-get-1: phone used most recently with each plate (for phone-less rows)
  const platePhone = {};
  W.forEach(r => { const k = plateKey_(r.Plate), p = normalizePhone(r.Phone);
    if (k && p && String(r.Plan).toLowerCase() !== "monthly") platePhone[k] = p; });
  const washCount = {}; let uncounted = 0;
  W.forEach(r => {
    if (String(r.Plan).toLowerCase() === "monthly" || String(r.Status).toLowerCase() !== "done") return;
    const p = normalizePhone(r.Phone), k = plateKey_(r.Plate);
    if (!p && String(r.Notes || "").trim() === NOTE_RECORDED) { uncounted++; return; }   // pre-v2.3, never counted
    const key = p ? "p:" + p : (platePhone[k] ? "p:" + platePhone[k] : "k:" + k);
    washCount[key] = (washCount[key] || 0) + 1;
  });
  const seenWash = {};
  R.forEach(m => {
    const p = normalizePhone(m.Phone), key = p ? "p:" + p : "k:" + plateKey_(m.Plate);
    if (seenWash[key]) say(`WASH duplicate member row: ${p || m.Plate}`);
    seenWash[key] = true;
    const stored = Number(m.ConfirmedWashes) || 0, rows = washCount[key] || 0;
    if (stored !== rows) say(`WASH ${p || m.Plate}: member says ${stored}, purchase rows say ${rows}`);
  });
  if (uncounted) say(`WASH ${uncounted} old plate-only wash row(s) not counted yet — see previewPlateOnlyWashes()`);

  // Coffee
  const coffeeCount = {};
  CP.forEach(r => { const p = normalizePhone(r.Phone);
    if (p && String(r.Status).toLowerCase() === "done") coffeeCount[p] = (coffeeCount[p] || 0) + 1; });
  const seenCoffee = {};
  CM.forEach(m => {
    const p = normalizePhone(m.Phone); if (!p) return;
    if (seenCoffee[p]) say(`COFFEE duplicate member row: ${p}`);
    seenCoffee[p] = true;
    const stored = Number(m.ConfirmedPurchases) || 0, rows = coffeeCount[p] || 0;
    if (stored !== rows) say(`COFFEE ${p}: member says ${stored}, purchase rows say ${rows}`);
    if (m.FreeRedeemed !== "" && isNaN(Number(m.FreeRedeemed))) say(`COFFEE ${p}: FreeRedeemed holds "${m.FreeRedeemed}" (read as 0)`);
  });

  // Monthly: same plate twice (ignoring spaces)
  const seenPlate = {};
  M.forEach(m => { const k = plateKey_(m.Plate); if (!k) return;
    if (seenPlate[k]) say(`MONTHLY plate appears twice: "${seenPlate[k]}" and "${m.Plate}"`);
    else seenPlate[k] = m.Plate; });

  Logger.log(`Audit finished — read only, nothing written. ${issues} item(s) to check.`);
}
