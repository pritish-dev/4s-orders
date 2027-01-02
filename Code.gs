// ============================================================
//  4S Interiors — Google Apps Script backend  (Code.gs)
//  OPS Sheet ID : 12RtOVqlOicoGlF2oLRBv3wB9eeludiz08AFKbhPcNqs
// ============================================================
//
//  DEPLOY STEPS (every time you update this file):
//   1. Paste this entire file into your Apps Script project (code.gs)
//   2. Run → ensureSheets   (only needed once; sets up Orders_Master, etc.)
//   3. Deploy → Manage deployments → click pencil (Edit) on the existing deployment
//      → Version: "New version" → Deploy
//      *** The same URL is reused — no change needed in the app ***
//
//  LOGIN SHEET IN OPS (APP_ORDERING_CREDS tab):
//   Columns (row 1 = header, data from row 2):
//     A: Sales Person Name   B: username   C: Password
//     D: password_hash       E: Active
//   • Active must be TRUE / Yes / 1 for the user to be allowed to log in
//   • password_hash is optional; if set, it must be the MD5 hex of the password
//
//  PRICE LIST TABS IN OPS:
//   All tabs in the OPS sheet are scanned automatically EXCEPT:
//     Stock, APP_ORDERING_CREDS, Staff, Orders_Master, Change_Log, Sheet1-3
//   Two formats are auto-detected per tab:
//     1. Normalized CSV  → header row: CATEGORY|ITEM_GROUP|ITEM_CODE|DESCRIPTION|CPL|EXTRA_INFO
//     2. Raw Godrej XLSX → header row contains "LN Code" or "LN CODE"
//
// ============================================================

// ─── IDs & version ───────────────────────────────────────────────────────────
var OPS_SHEET_ID    = '12RtOVqlOicoGlF2oLRBv3wB9eeludiz08AFKbhPcNqs';
// CRM spreadsheet ("B2C FRANCHISE APP ORDER DETAILS 26-27") — one row per ordered item
var CRM_SHEET_ID    = '1wFpK-WokcZB6k1vzG7B6JO5TdGHrUwdgvVm_-UQse54';
var CRM_TAB_NAME    = 'B2C FRANCHISE APP ORDER DETAILS 26-27';
var SCRIPT_VERSION  = 'v108';   // bump this whenever you redeploy
// MIS_Daily tab (in the OPS sheet) — Godrej MIS committed-stock feed, imported by
// the CRM dashboard (godrej-crm-streamlit) from the daily Godrej MIS e-mail.
// Keyed by SO_NO (= the order's WON / Godrej SO number).
var MIS_TAB_NAME    = 'MIS_Daily';
// CRM MIS_Update page — force-fetches the latest MIS from Gmail into MIS_Daily.
var CRM_MIS_UPDATE_URL = 'https://godrej-crm-app-4sinteriors.streamlit.app/MIS_Update';

// Tabs in OPS sheet that are NOT price-list data
var PRICE_SKIP = [
  'Stock', 'APP_ORDERING_CREDS', 'Staff',
  'Orders_Master', 'Change_Log', 'Price_Lists',
  'Product Catalog', 'Product Catalogue',
  'sweetener_scheme', 'Sweetener Scheme', 'Sweetener_Email_Raw',
  'Home_Locker_Stock', 'Home Lockers', 'Home Lockers Sold',
  'Sheet1', 'Sheet2', 'Sheet3', 'Sheet4', 'Sheet5',
];

// ─── Column indexes (0-based) ─────────────────────────────────────────────────
var COL_ORD = {
  TS:0, INTERNAL_NO:1, ORDER_NO:2, WON:3, STATUS:4,
  CUSTOMER:5, PHONE:6, ALT:7, EMAIL:8,
  BILLING:9, DELIVERY:10, LIFT:11, CUST_CODE:12,
  PO_REF:13, SOURCE:14, DISCOUNT:15, PLANNED_DLY:16,
  INSTALL_NOTE:17, PAYMENT_MODE:18, EARNEST:19, RECEIPT_NO:20,
  FOLLOW_UP:21, SALES_EXEC:22, ORDER_TYPE:23, ITEMS_JSON:24,
  SUBTOTAL:25, CGST:26, SGST:27, TOTAL_WITH_TAX:28, DATE:29
};
var COL_USR = { USERNAME:0, PASSWORD:1, NAME:2, CODE:3, ROLE:4 };
var COL_LOG = { TS:0, USER:1, ORDER_NO:2, ACTION:3, DETAIL:4 };

// ─── OPS sheet opener (never throws — returns null on failure) ────────────────
function _openOPS() {
  try { return SpreadsheetApp.openById(OPS_SHEET_ID); } catch(e) { return null; }
}

// ─── Master spreadsheet helpers ───────────────────────────────────────────────
// The app no longer uses a master spreadsheet at runtime (the CRM tab is the
// single source of truth). This only opens an EXISTING master if one is still
// configured (e.g. the legacy Staff login fallback) — it never auto-creates one.
function _getMasterSS() {
  var props = PropertiesService.getScriptProperties();
  var id    = props.getProperty('MASTER_SHEET_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch(e) {}
  }
  return null;
}

function _getSheet(name) { var ss = _getMasterSS(); return ss ? ss.getSheetByName(name) : null; }

// ─── Response helpers ─────────────────────────────────────────────────────────
function _jsonOut(callback, obj) {
  return ContentService
    .createTextOutput(callback + '(' + JSON.stringify(obj) + ')')
    .setMimeType(ContentService.MimeType.JAVASCRIPT);
}
function _jsonPost(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ─── Session tokens (HMAC-signed, stateless) ──────────────────────────────────
// A signed session token is issued on login and required on every other API
// call. No third-party service and no storage: the token carries the user +
// an expiry, signed with a secret kept in Script Properties (auto-created once,
// so there is nothing to configure manually). Verifying only re-computes the
// signature — no per-request quota, no cost.
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;   // 30 days

// Actions that are reachable WITHOUT a token.
var PUBLIC_GET_ACTIONS  = { ping: 1, login: 1 };
var PUBLIC_POST_ACTIONS = { login: 1 };

function _authSecret() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('AUTH_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();   // 256+ bits of randomness
    props.setProperty('AUTH_SECRET', s);
  }
  return s;
}
function _b64url(strOrBytes) {
  var b = (typeof strOrBytes === 'string')
    ? Utilities.base64EncodeWebSafe(strOrBytes, Utilities.Charset.UTF_8)
    : Utilities.base64EncodeWebSafe(strOrBytes);
  return b.replace(/=+$/, '');
}
function _sign(payloadB64) {
  return _b64url(Utilities.computeHmacSha256Signature(payloadB64, _authSecret()));
}
function _makeToken(user) {
  var payload = {
    u:   user.code || user.name || '',
    n:   user.name || '',
    r:   user.role || 'sales',
    b:   user.branch || '',
    v:   _tokenVersion(),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  var pB64 = _b64url(JSON.stringify(payload));
  return pB64 + '.' + _sign(pB64);
}
function _verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  var dot = token.indexOf('.');
  if (dot < 1) return null;
  var pB64 = token.slice(0, dot);
  var sig  = token.slice(dot + 1);
  if (_sign(pB64) !== sig) return null;                       // bad / forged signature
  var payload;
  try {
    var json = Utilities.newBlob(Utilities.base64DecodeWebSafe(pB64)).getDataAsString();
    payload = JSON.parse(json);
  } catch (e) { return null; }
  if (!payload || !payload.exp || Date.now() > payload.exp) return null;   // expired
  if (String(payload.v || '1') !== _tokenVersion()) return null;           // globally revoked
  return payload;
}
// Global token version — bump the TOKEN_VERSION Script Property to instantly
// invalidate EVERY issued token (a free "sign everyone out" / revoke switch).
function _tokenVersion() {
  return PropertiesService.getScriptProperties().getProperty('TOKEN_VERSION') || '1';
}
// Attach a fresh token to a successful login result.
function _withToken(result) {
  if (result && result.ok && result.user) result.token = _makeToken(result.user);
  return result;
}
function _authFail() {
  return { ok: false, error: 'Session expired — please sign in again.', code: 'AUTH_REQUIRED' };
}

// ─── Salted password hashing (iterated HMAC-SHA256, PBKDF2-style) ──────────────
// Apps Script has no bcrypt, so we iterate HMAC-SHA256 with a per-user salt.
// Stored form:  pbkdf2$<iterations>$<salt>$<base64 hash>
// Verification prefers this; existing plaintext / MD5 creds still work and are
// transparently upgraded to a salted hash on the next successful login (no
// lockout). The plaintext column is deliberately LEFT IN PLACE so a rollback
// can never lock anyone out — run purgePlaintextPasswords() once you're happy.
var PWHASH_ITER = 4096;
function _pwHash(password, salt, iter) {
  var mac = Utilities.computeHmacSha256Signature(password, salt);
  for (var i = 1; i < iter; i++) mac = Utilities.computeHmacSha256Signature(mac, salt);
  return Utilities.base64Encode(mac);
}
function _pwMake(password) {
  var salt = Utilities.getUuid();
  return 'pbkdf2$' + PWHASH_ITER + '$' + salt + '$' + _pwHash(password, salt, PWHASH_ITER);
}
function _pwVerify(password, stored) {
  var parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  var iter = parseInt(parts[1], 10) || PWHASH_ITER;
  return _pwHash(password, parts[2], iter) === parts[3];
}

// ─── Login rate-limiting (per username, ephemeral via CacheService) ────────────
var LOGIN_MAX_FAILS  = 8;      // lock after this many failures…
var LOGIN_WINDOW_SEC = 900;    // …within a rolling 15-minute window
function _loginKey(u)     { return 'lk_' + u; }
function _loginBlocked(u) {
  try { return (parseInt(CacheService.getScriptCache().get(_loginKey(u)), 10) || 0) >= LOGIN_MAX_FAILS; }
  catch (e) { return false; }
}
function _loginFail(u) {
  try {
    var c = CacheService.getScriptCache();
    c.put(_loginKey(u), String((parseInt(c.get(_loginKey(u)), 10) || 0) + 1), LOGIN_WINDOW_SEC);
  } catch (e) {}
}
function _loginOk(u) { try { CacheService.getScriptCache().remove(_loginKey(u)); } catch (e) {} }

// ─── Entry points ─────────────────────────────────────────────────────────────
function doGet(e) {
  var p        = (e && e.parameter) ? e.parameter : {};

  // ── WhatsApp webhook verification handshake ──────────────────────────────────
  // When you save the webhook in Meta, it sends a GET with hub.mode/hub.challenge/
  // hub.verify_token. Echo the challenge back as plain text IF the verify token
  // matches the one stored in Script Properties (WA_VERIFY_TOKEN). This is what
  // makes Meta accept this /exec URL as the callback.
  if (p['hub.mode'] || p['hub.challenge'] || p['hub.verify_token']) {
    var vt = PropertiesService.getScriptProperties().getProperty('WA_VERIFY_TOKEN') || '';
    if (p['hub.mode'] === 'subscribe' && vt && p['hub.verify_token'] === vt) {
      return ContentService.createTextOutput(p['hub.challenge'] || '');
    }
    return ContentService.createTextOutput('Forbidden');
  }

  var callback = p.callback || 'cb';

  // ── Auth gate ─── everything except the public actions needs a valid token ──
  var action = p.action || '';
  if (!PUBLIC_GET_ACTIONS[action]) {
    var auth = _verifyToken(p.token);
    if (!auth) return _jsonOut(callback, _authFail());
    p.by = auth.u;   // bind the actor to the verified token (no role spoofing via ?by=)
    p.authName = auth.n || auth.u || '';   // signed-in user's display name (never trusted from the client)
  }

  var result;
  try {
    switch (action) {
      case 'ping':           result = handlePing();             break;
      case 'login':          result = handleLogin(p);           break;
      case 'stock':          result = handleStock();            break;
      case 'fourSStock':     result = handleFourSStock();       break;
      case 'gifts':          result = handleGifts();            break;
      case 'homeLockers':    result = handleHomeLockers();      break;
      case 'priceList':      result = handlePriceList(p);       break;
      case 'orders':         result = handleOrders(p);          break;
      case 'mis':            result = handleMisData();          break;
      case 'nextReceipt':    result = handleNextReceipt();      break;
      case 'getAppSerial':   result = handleGetAppSerial();     break;
      case 'auditLog':       result = handleAuditLog(p);        break;
      case 'leagueScores':   result = handleLeagueGet(p);       break;
      case 'monthlyTargets': result = handleMonthlyTargets(p);  break;
      case 'lookupCustomer': result = handleLookupCustomer(p);  break;
      case 'serviceRequests':result = handleListServiceRequests(); break;
      case 'leads':          result = handleLeads(p);           break;
      case 'followupShot':   result = handleFollowupShot(p);    break;
      case 'contactTags':    result = handleContactTags(p);     break;
      case 'offersSent':     result = handleOffersSent();       break;
      case 'goldenCustomers':result = handleGoldenCustomers();  break;
      case 'quizData':       result = handleQuizData(p);        break;
      case 'changeRequests': result = handleListChangeRequests(p); break;
      case 'employees':      result = handleEmployees();        break;
      case 'debugPriceList': result = handleDebugPriceList();   break;
      default:               result = { ok: false, error: 'Unknown action: ' + (p.action || '(none)') };
    }
  } catch(err) {
    result = { ok: false, error: err.message, stack: err.stack ? err.stack.slice(0,400) : '' };
  }
  return _jsonOut(callback, result);
}

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); }
  catch(ex) { return _jsonPost({ ok: false, error: 'Bad JSON body' }); }

  // ── WhatsApp inbound webhook ────────────────────────────────────────────────
  // Meta POSTs incoming customer messages here (object:'whatsapp_business_account').
  // Handle it and always return a fast 200 so Meta doesn't retry. This is the
  // auto-reply bot: a customer messaging us opens the 24h window, so we may reply
  // with free-form text.
  if (body && body.object === 'whatsapp_business_account') {
    try { _handleWhatsAppWebhook(body); } catch (err) {}
    return ContentService.createTextOutput('EVENT_RECEIVED');
  }

  // ── Auth gate ─── everything except the public actions needs a valid token ──
  var action = body.action || '';
  if (!PUBLIC_POST_ACTIONS[action]) {
    var auth = _verifyToken(body.token);
    if (!auth) return _jsonPost(_authFail());
    body.by = auth.u;   // bind the actor to the verified token (no role spoofing via by:)
    body.authName = auth.n || auth.u || '';   // signed-in user's display name (never trusted from the client)
    // READ-ONLY (DUMMY) accounts may view but never write. Every POST other than
    // login is a write, so refuse it. Checks the signed token's role AND the
    // live sheet role, so a user switched to DUMMY is blocked even on an old token.
    if (String(auth.r || '').toLowerCase() === 'dummy' || _lookupRole(auth.u) === 'dummy') {
      return _jsonPost({ ok: false, error: 'View-only account — you cannot make changes.', readOnly: true });
    }
  }

  var result;
  try {
    switch (action) {
      case 'login':           result = handleLogin(body);             break;
      case 'saveOrder':       result = handleSaveOrder(body.order);   break;
      case 'updateWON':       result = handleUpdateWON(body);         break;
      case 'updateDelivery':  result = handleUpdateDelivery(body);    break;
      case 'updateService':   result = handleUpdateService(body);     break;
      case 'createServiceRequest': result = handleCreateServiceRequest(body); break;
      case 'updateServiceRequest': result = handleUpdateServiceRequest(body); break;
      case 'deleteOrder':     result = handleDeleteOrder(body);       break;
      case 'setAppSerial':    result = handleSetAppSerial(body);      break;
      case 'saveLeagueScore': result = handleLeagueSaveScore(body);   break;
      case 'saveLeagueConfig':result = handleLeagueSaveConfig(body);  break;
      case 'settleLeagueTargetWeeks': result = handleLeagueSettleTargetWeeks(body); break;
      case 'settleLeagueDisciplineWeeks': result = handleLeagueSettleDisciplineWeeks(body); break;
      case 'saveLeagueSnapshots': result = handleLeagueSaveSnapshots(body); break;
      case 'saveOfferConfig': result = handleSaveOfferConfig(body);   break;
      case 'fetchSweetenerEmail': result = handleFetchSweetenerEmail(body); break;
      case 'addLead':         result = handleAddLead(body);           break;
      case 'editLead':        result = handleEditLead(body);          break;
      case 'deleteLead':      result = handleDeleteLead(body);        break;
      case 'resetLead':       result = handleResetLead(body);         break;
      case 'addLeadFollowup': result = handleAddLeadFollowup(body);   break;
      case 'sendWhatsApp':    result = handleSendWhatsApp(body);      break;
      case 'markOfferSent':   result = handleMarkOfferSent(body);     break;
      case 'resetOffersSent': result = handleResetOffersSent(body);   break;
      case 'markGoldenCustomer': result = handleMarkGoldenCustomer(body); break;
      case 'quizSave':        result = handleQuizSave(body);          break;
      case 'quizDelete':      result = handleQuizDelete(body);        break;
      case 'quizStart':       result = handleQuizStart(body);         break;
      case 'quizSubmit':      result = handleQuizSubmit(body);        break;
      case 'quizPause':       result = handleQuizPause(body);         break;
      case 'requestOrderChange': result = handleRequestOrderChange(body); break;
      case 'reviewOrderChange':  result = handleReviewOrderChange(body);  break;
      default:                result = { ok: false, error: 'Unknown action: ' + body.action };
    }
  } catch(err) {
    result = { ok: false, error: err.message };
  }
  return _jsonPost(result);
}

// ─── PING ─────────────────────────────────────────────────────────────────────
// Tests connectivity. Does NOT touch master sheet — safe to call before ensureSheets.
function handlePing() {
  var opsInfo    = { ok: false };
  var masterInfo = { note: 'Not configured yet — run ensureSheets() once' };

  var opsSS = _openOPS();
  if (opsSS) {
    opsInfo = {
      ok:     true,
      name:   opsSS.getName(),
      url:    opsSS.getUrl(),
      sheets: opsSS.getSheets().map(function(s){ return s.getName(); }),
    };
  } else {
    opsInfo = { ok: false, error: 'Cannot open OPS sheet (ID: ' + OPS_SHEET_ID + '). Check the sheet is shared with the script owner.' };
  }

  try {
    var props    = PropertiesService.getScriptProperties();
    var masterId = props.getProperty('MASTER_SHEET_ID');
    if (masterId) {
      var masterSS = SpreadsheetApp.openById(masterId);
      masterInfo = { ok: true, name: masterSS.getName(), url: masterSS.getUrl() };
    }
  } catch(e) {
    masterInfo = { ok: false, error: e.message };
  }

  return { ok: true, message: 'Connected', opsSheet: opsInfo, masterSheet: masterInfo };
}

// ─── LOGIN ─────────────────────────────────────────────────────────────────────
// Priority order:
//   1. OPS sheet → "APP_ORDERING_CREDS" tab  (primary)
//   2. OPS sheet → "Staff" tab               (fallback)
//   3. Master spreadsheet → "Staff" tab      (legacy fallback)
//
// APP_ORDERING_CREDS column headers (row 1):
//   "Sales Person Name" | "username" | "Password" | "password_hash" | "Active"
function handleLogin(p) {
  var username = (p.username || '').toLowerCase().trim();
  var password = (p.password || '').trim();
  if (!username || !password) return { ok: false, error: 'Username and password are required.' };

  // Rate-limit: lock a username out after too many recent failures.
  if (_loginBlocked(username)) {
    return { ok: false, error: 'Too many failed attempts. Please wait a few minutes and try again.' };
  }

  var result = _resolveLogin(username, password);
  if (result && result.ok) { _loginOk(username); return _withToken(result); }

  _loginFail(username);
  return result || { ok: false, error: 'Username not found. Check your credentials or contact your manager.' };
}

// Resolve credentials against the three sources; returns a result object
// (ok, or a found-but-rejected error) or null if the username is unknown.
function _resolveLogin(username, password) {
  // 1. Try APP_ORDERING_CREDS in OPS sheet
  var opsSS = _openOPS();
  if (opsSS) {
    var credsSh = opsSS.getSheetByName('APP_ORDERING_CREDS');
    if (credsSh) {
      var result = _loginWithCreds(credsSh, username, password);
      if (result !== null) return result;   // found the username (matched or rejected)
    }

    // 2. Try Staff tab in OPS sheet
    var staffSh = opsSS.getSheetByName('Staff');
    if (staffSh) {
      var r2 = _loginWithStaff(staffSh, username, password);
      if (r2 !== null) return r2;
    }
  }

  // 3. Try Staff in master spreadsheet (legacy)
  try {
    var masterStaff = _getSheet('Staff');
    if (masterStaff) {
      var r3 = _loginWithStaff(masterStaff, username, password);
      if (r3 !== null) return r3;
    }
  } catch(e) {}

  return null;
}

// ─── One-time maintenance: clear the plaintext Password column ─────────────────
// Run this from the Apps Script editor AFTER confirming everyone can log in and
// their rows show a pbkdf2$… password_hash. It blanks the plaintext Password
// column in APP_ORDERING_CREDS so no readable passwords remain in the sheet.
function purgePlaintextPasswords() {
  var ss = _openOPS();
  if (!ss) { Logger.log('OPS sheet not accessible.'); return; }
  var sh = ss.getSheetByName('APP_ORDERING_CREDS');
  if (!sh) { Logger.log('APP_ORDERING_CREDS not found.'); return; }
  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) { Logger.log('No credential rows.'); return; }
  var hdr   = rows[0].map(function(c){ return String(c || '').toLowerCase().trim(); });
  var cPass = _hdrIdx(hdr, ['password']); if (cPass < 0) cPass = 2;
  var cHash = _hdrIdx(hdr, ['password_hash', 'passwordhash', 'hash']); if (cHash < 0) cHash = 3;
  var cleared = 0, skipped = 0;
  for (var i = 1; i < rows.length; i++) {
    var hasHash = String(rows[i][cHash] || '').slice(0, 7) === 'pbkdf2$';
    var hasPass = String(rows[i][cPass] || '').trim() !== '';
    if (hasHash && hasPass) { sh.getRange(i + 1, cPass + 1).setValue(''); cleared++; }
    else if (!hasHash && hasPass) { skipped++; }   // not yet upgraded — leave it
  }
  Logger.log('Cleared ' + cleared + ' plaintext password(s); left ' + skipped +
             ' not-yet-upgraded row(s) untouched (have those users log in first).');
}

// Login against APP_ORDERING_CREDS sheet.
// Returns { ok, user } if username matched (even if wrong password),
// or null if username not present in this sheet (try next sheet).
function _loginWithCreds(sh, username, password) {
  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return null;

  // Map headers (case-insensitive)
  var hdr = rows[0].map(function(c){ return String(c || '').toLowerCase().trim(); });
  var cName  = _hdrIdx(hdr, ['sales person name', 'salesperson name', 'name', 'sales person']);
  var cUser  = _hdrIdx(hdr, ['username', 'user name', 'user']);
  var cPass  = _hdrIdx(hdr, ['password']);
  var cHash  = _hdrIdx(hdr, ['password_hash', 'passwordhash', 'hash']);
  var cActive = _hdrIdx(hdr, ['active', 'status', 'enabled']);
  var cRole  = _hdrIdx(hdr, ['role', 'user role', 'access', 'access level', 'designation']);

  // Positional defaults if headers not recognised
  if (cName   < 0) cName   = 0;
  if (cUser   < 0) cUser   = 1;
  if (cPass   < 0) cPass   = 2;
  if (cHash   < 0) cHash   = 3;
  if (cActive < 0) cActive = 4;
  // cRole has NO positional default — if there's no Role column, everyone is 'sales'.

  for (var i = 1; i < rows.length; i++) {
    var r           = rows[i];
    var rowUser     = String(r[cUser]   || '').toLowerCase().trim();
    var activeRaw   = cActive < r.length ? String(r[cActive] || '').toLowerCase().trim() : 'true';

    if (!rowUser || rowUser !== username) continue;

    // Found the username row — check active flag
    if (activeRaw && activeRaw !== 'true' && activeRaw !== 'yes' && activeRaw !== '1') {
      return { ok: false, error: 'Your account is inactive. Please contact your manager.' };
    }

    // Check password
    var storedPass = cPass  < r.length ? String(r[cPass]  || '').trim() : '';
    var storedHash = cHash  < r.length ? String(r[cHash]  || '').trim() : '';
    var nameVal    = cName  < r.length ? String(r[cName]  || '').trim() : '';

    var matched  = false;
    var isPbkdf2 = storedHash.slice(0, 7) === 'pbkdf2$';
    if (isPbkdf2) {
      // Preferred: salted, iterated hash.
      matched = _pwVerify(password, storedHash);
    } else if (storedHash) {
      // Bcrypt hashes ($2b$/$2a$) cannot be verified in Apps Script — fall through to plaintext
      var isBcrypt = storedHash.slice(0, 4) === '$2b$' || storedHash.slice(0, 4) === '$2a$';
      if (!isBcrypt) {
        // MD5 hex check (32 chars)
        matched = (_md5(password) === storedHash.toLowerCase());
      }
    }
    if (!matched && storedPass) {
      matched = (storedPass === password);
    }

    // Upgrade legacy plaintext/MD5 creds to a salted hash on successful login.
    // Plaintext is intentionally left as-is (rollback safety); clear it later
    // with purgePlaintextPasswords() once the app is confirmed stable.
    if (matched && !isPbkdf2) {
      try { sh.getRange(i + 1, cHash + 1).setValue(_pwMake(password)); } catch (e) {}
    }

    if (matched) {
      var roleVal = (cRole >= 0 && cRole < r.length) ? String(r[cRole] || '').trim() : '';
      return {
        ok:   true,
        user: {
          name:   nameVal || username,
          code:   rowUser,
          role:   _normRole(roleVal),
          branch: 'Patia',
        },
      };
    }
    return { ok: false, error: 'Incorrect password. Please try again.' };
  }

  return null; // username not in this sheet
}

// Login against legacy Staff sheet (username | password | name | code | role).
// Returns result object or null (to try next sheet).
function _loginWithStaff(sh, username, password) {
  var rows = sh.getDataRange().getValues().slice(1)
                .filter(function(r){ return String(r[COL_USR.USERNAME]||'').trim(); });
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r[COL_USR.USERNAME]).toLowerCase().trim() !== username) continue;
    if (String(r[COL_USR.PASSWORD]).trim() !== password) {
      return { ok: false, error: 'Incorrect password.' };
    }
    return {
      ok: true,
      user: {
        name:   String(r[COL_USR.NAME] || ''),
        code:   String(r[COL_USR.CODE] || ''),
        role:   _normRole(r[COL_USR.ROLE]),
        branch: 'Patia',
      },
    };
  }
  return null;
}

// Normalise a raw role cell to one of: 'sales' | 'manager' | 'admin' | 'dummy'.
// 'dummy' is a READ-ONLY login: it can view everything but every write action
// is refused in doPost.
// Anything unrecognised (or blank) falls back to 'sales' — the least-privileged
// role — so a typo in the sheet can never accidentally grant elevated access.
function _normRole(raw) {
  var r = String(raw || '').toLowerCase().trim();
  if (r === 'admin' || r === 'administrator' || r === 'owner') return 'admin';
  if (r === 'manager' || r === 'mgr' || r === 'store manager') return 'manager';
  if (r === 'dummy' || r === 'read only' || r === 'read-only' || r === 'readonly' || r === 'view only') return 'dummy';
  return 'sales';
}

// MD5 hex digest using Apps Script Utilities
function _md5(input) {
  var raw = Utilities.computeDigest(
    Utilities.DigestAlgorithm.MD5, input, Utilities.Charset.UTF_8
  );
  return raw.map(function(b){ return ('0' + (b + 256).toString(16)).slice(-2); }).join('');
}

// ─── STOCK ─────────────────────────────────────────────────────────────────────
// Reads OPS sheet → "Stock" tab.
// Current sheet format (ONE row per warehouse × item):
//   Fetched On | Date & Time | Warehouse code | Item code | Item Description | Free Stock | Qty Available For Commitment
// Rows are grouped by Item code; each distinct Warehouse code becomes one stock
// chip. Only the warehouses that actually appear for an item are returned — no
// fixed/placeholder branches. The surfaced quantity is "Qty Available For
// Commitment" (what can be sold), falling back to Free Stock if that's absent.
function handleStock() {
  var sh = null;
  var opsSS = _openOPS();
  if (opsSS) sh = opsSS.getSheetByName('Stock');

  // Fallback: master sheet Stock_Master
  if (!sh) {
    try { sh = _getSheet('Stock_Master'); } catch(e) {}
  }
  if (!sh) {
    return { ok: false, error: 'Stock sheet not found. Add a "Stock" tab to the OPS spreadsheet (' + OPS_SHEET_ID + ').' };
  }

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return { ok: true, items: [], syncedAt: new Date().toISOString() };

  // Auto-detect columns from the header row
  var hdr = rows[0].map(function(c){ return String(c||'').toUpperCase().trim(); });
  var cWh    = _hdrIdx(hdr, ['WAREHOUSE CODE', 'WAREHOUSE', 'WH CODE', 'WH']);
  var cCode  = _hdrIdx(hdr, ['ITEM CODE', 'CODE', 'ITEM_CODE', 'LN CODE']);
  var cName  = _hdrIdx(hdr, ['ITEM DESCRIPTION', 'DESCRIPTION', 'ITEM NAME', 'NAME']);
  var cAvail = _hdrIdx(hdr, ['QTY AVAILABLE FOR COMMITMENT', 'QTY AVAILABLE', 'AVAILABLE FOR COMMITMENT', 'AVAILABLE QTY', 'AVAILABLE']);
  var cFree  = _hdrIdx(hdr, ['FREE STOCK', 'FREESTOCK']);
  var cFetch = _hdrIdx(hdr, ['FETCHED ON', 'DATE & TIME', 'DATE AND TIME']);

  // Positional fallback matching the documented column order
  if (cWh    < 0) cWh    = 2;
  if (cCode  < 0) cCode  = 3;
  if (cName  < 0) cName  = 4;
  if (cFree  < 0) cFree  = 5;
  if (cAvail < 0) cAvail = 6;

  // Quantity to surface: "Free Stock" is the availability the app reports,
  // falling back to available-for-commitment only if the Free Stock column is
  // absent from the sheet.
  var cQty = cFree >= 0 ? cFree : cAvail;

  // Only surface the LATEST stock snapshot. Sheets accumulate one block of rows
  // per fetch (all sharing the same "Fetched On" date); older blocks stay in the
  // tab. We keep just the rows whose fetch date equals today's date, and if
  // today's data hasn't been pushed yet we fall back to the most recent date
  // present so the app is never left empty.
  var _tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  function _dayKey(v) {
    if (v === '' || v == null) return '';
    var d = (v instanceof Date) ? v : new Date(v);
    if (isNaN(d.getTime())) return '';
    return _fmtDate(d, _tz, 'yyyy-MM-dd');
  }
  var todayKey = _fmtDate(new Date(), _tz, 'yyyy-MM-dd');

  // First pass: discover the newest fetch date present, and whether today's
  // snapshot exists at all.
  var latestKey = '', hasToday = false;
  if (cFetch >= 0) {
    for (var j = 1; j < rows.length; j++) {
      var k = _dayKey(rows[j][cFetch]);
      if (!k) continue;
      if (k > latestKey) latestKey = k;
      if (k === todayKey) hasToday = true;
    }
  }
  // Prefer today's snapshot; otherwise fall back to the most recent one present.
  var wantKey = hasToday ? todayKey : latestKey;

  var byCode = {}, order = [], syncedAt = null;
  for (var i = 1; i < rows.length; i++) {
    var r    = rows[i];
    var code = String(r[cCode] || '').toUpperCase().trim();
    if (!code) continue;
    // Skip rows that aren't part of the chosen (today / latest) snapshot.
    if (cFetch >= 0 && wantKey && _dayKey(r[cFetch]) !== wantKey) continue;
    var wh   = String(r[cWh]   || '').toUpperCase().trim();
    var name = String(r[cName] || '').trim();
    var qty  = parseInt(String(r[cQty] != null ? r[cQty] : 0).replace(/[^\d-]/g, ''), 10) || 0;

    if (cFetch >= 0 && !syncedAt) { var d = new Date(r[cFetch]); if (!isNaN(d.getTime())) syncedAt = d.toISOString(); }

    if (!byCode[code]) { byCode[code] = { code: code, name: name, mrp: 0, cpl: 0, stock: [], _wh: {} }; order.push(code); }
    var it = byCode[code];
    if (name && !it.name) it.name = name;
    if (wh) {
      if (it._wh[wh] === undefined) { it._wh[wh] = it.stock.length; it.stock.push({ b: wh, q: qty }); }
      else { it.stock[it._wh[wh]].q += qty; }   // same warehouse listed twice → sum
    }
  }

  // ─── Merge RPL stock (ZBF34S) as a fallback availability source ──────────────
  // When an item has NO stock in the KB warehouse (ZBF11T), surface any RPL stock
  // destined for the 34S warehouse (ZBF34S) so the salesperson still sees it as
  // available. Items that appear only in the RPL feed are added too. Per the
  // showroom requirement, ONLY the ZBF34S destination is considered — every other
  // "Destination Warehouse" code is ignored (see _rplStockByCode).
  var rplByCode = _rplStockByCode(opsSS);
  for (var rc in rplByCode) {
    if (!rplByCode.hasOwnProperty(rc)) continue;
    var rpl = rplByCode[rc];
    if (!rpl || rpl.qty <= 0) continue;
    var itR = byCode[rc];
    // KB (ZBF11T) availability for this item, if any.
    var kbQty = 0;
    if (itR) {
      for (var si = 0; si < itR.stock.length; si++) {
        if (String(itR.stock[si].b || '').toUpperCase().indexOf('11T') >= 0) kbQty += (Number(itR.stock[si].q) || 0);
      }
    }
    // Only surface RPL stock when the KB warehouse can't supply the item.
    if (kbQty > 0) continue;
    if (!itR) { itR = byCode[rc] = { code: rc, name: rpl.name || '', mrp: 0, cpl: 0, stock: [], _wh: {} }; order.push(rc); }
    if (!itR.name && rpl.name) itR.name = rpl.name;
    // The chip label carries "34S" so the delivery-warehouse tag/default map it to
    // ZBF34S, while "RPL" makes the alternate source clear to the salesperson.
    if (itR._wh['RPL 34S'] === undefined) { itR._wh['RPL 34S'] = itR.stock.length; itR.stock.push({ b: 'RPL 34S', q: rpl.qty }); }
    else { itR.stock[itR._wh['RPL 34S']].q += rpl.qty; }
  }

  var items = order.map(function(code){ var it = byCode[code]; delete it._wh; return it; });
  return { ok: true, items: items, syncedAt: syncedAt || new Date().toISOString() };
}

// ─── RPL STOCK (alternate ZBF34S availability feed) ──────────────────────────
// Reads the OPS spreadsheet → "RPL Stock" tab. This is a secondary availability
// feed: it tells the salesperson that an item the KB warehouse (ZBF11T) can't
// supply is still obtainable from RPL stock destined for the 34S warehouse
// (ZBF34S). Only rows whose "Destination Warehouse" is ZBF34S are considered —
// any other destination code is deliberately ignored per the showroom's
// requirement. The surfaced quantity is that row's "Warehouse Inventory
// Commitment QTY".
//
// Returns a map { <ITEM CODE>: { qty:<number>, name:<string> } } that sums all
// ZBF34S rows for a code. Returns {} when the tab is absent or unreadable so
// callers can merge unconditionally.
function _rplStockByCode(opsSS) {
  var out = {};
  if (!opsSS) return out;

  var names = ['RPL Stock', 'RPL STOCK', 'RPL_Stock', 'RPLStock', 'RPL', 'Rpl Stock'];
  var sh = null;
  for (var n = 0; n < names.length; n++) { sh = opsSS.getSheetByName(names[n]); if (sh) break; }
  if (!sh) {
    // Last resort: case/space-insensitive scan across all tabs.
    var all = opsSS.getSheets();
    for (var a = 0; a < all.length; a++) {
      if (String(all[a].getName() || '').replace(/\s+/g, '').toUpperCase() === 'RPLSTOCK') { sh = all[a]; break; }
    }
  }
  if (!sh) return out;

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return out;

  var hdr = rows[0];
  var cCode = _hdrKeyIdx(hdr, ['ITEM CODE', 'CODE', 'ITEM_CODE', 'LN CODE', 'MATERIAL', 'MATERIAL CODE', 'MATERIAL NUMBER']);
  var cDest = _hdrKeyIdx(hdr, ['DESTINATION WAREHOUSE', 'DEST WAREHOUSE', 'DESTINATION WH', 'DEST WH', 'DESTINATION']);
  var cQty  = _hdrKeyIdx(hdr, ['WAREHOUSE INVENTORY COMMITMENT QTY', 'WAREHOUSE INVENTORY COMMITMENT QUANTITY', 'INVENTORY COMMITMENT QTY', 'WAREHOUSE COMMITMENT QTY', 'INV COMMITMENT QTY', 'COMMITMENT QTY', 'COMMITTED QTY', 'COMMITMENT QUANTITY']);
  var cName = _hdrKeyIdx(hdr, ['ITEM DESCRIPTION', 'DESCRIPTION', 'ITEM NAME', 'NAME', 'MATERIAL DESCRIPTION']);

  // The item code plus the two required columns must all be present; without them
  // the sheet can't be interpreted, so we return nothing rather than guess.
  if (cCode < 0 || cDest < 0 || cQty < 0) return out;

  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    var code = String(r[cCode] || '').toUpperCase().trim();
    if (!code) continue;
    // ONLY the ZBF34S destination warehouse is relevant.
    var dest = String(r[cDest] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (dest !== 'ZBF34S') continue;
    var qty = parseInt(String(r[cQty] != null ? r[cQty] : 0).replace(/[^\d-]/g, ''), 10) || 0;
    if (qty <= 0) continue;
    if (!out[code]) out[code] = { qty: 0, name: '' };
    out[code].qty += qty;
    if (!out[code].name && cName >= 0) out[code].name = String(r[cName] || '').trim();
  }
  return out;
}

// ─── 4S STOCK ──────────────────────────────────────────────────────────────────
// Reads the OPS spreadsheet → "4S STOCK" tab. This is 4Sinteriors' OWN warehouse
// stock (physically held at GD1, GD2 or the Showroom), separate from the Godrej
// "Stock" tab read by handleStock(). The app looks an item up here by Item code to
// tell the salesperson whether it can be sold from the 4S warehouse and from which
// location(s).
//
// Expected header row (columns auto-detected, order-independent):
//   Date & Time | Warehouse code | Item code | Item Description |
//   Qty Available For Commitment | PHYSICAL STOCK | BOOKING QTY | DATE OF BOOKING
//
// "Warehouse code" holds the 4S location — GD1, GD2 or SHOWROOM. Rows are grouped
// by Item code; each distinct location becomes one availability chip carrying its
// "Qty Available For Commitment" (what is still free to sell after existing
// bookings). Unlike the Godrej Stock tab this is a LIVE ledger the app writes back
// to on booking (see _commitFourSStock), so we do NOT filter to a latest snapshot —
// every current row is surfaced.
function _fourSSheet(opsSS) {
  if (!opsSS) return null;
  var names = ['4S STOCK', '4S Stock', '4s stock', '4S_STOCK', '4SSTOCK', 'FourS Stock', '4S STOCK '];
  for (var i = 0; i < names.length; i++) {
    var sh = opsSS.getSheetByName(names[i]);
    if (sh) return sh;
  }
  // Last resort: case-insensitive scan across all tabs.
  var all = opsSS.getSheets();
  for (var j = 0; j < all.length; j++) {
    if (String(all[j].getName() || '').replace(/\s+/g, '').toUpperCase() === '4SSTOCK') return all[j];
  }
  return null;
}

// Column layout of the 4S STOCK sheet, resolved from its header row. Shared by the
// reader (handleFourSStock) and the writer (_commitFourSStock) so both agree on
// where each field lives even if columns are reordered in the sheet.
function _fourSCols(hdr) {
  return {
    time:     _hdrIdx(hdr, ['DATE & TIME', 'DATE AND TIME', 'DATE&TIME', 'TIMESTAMP', 'DATE']),
    wh:       _hdrIdx(hdr, ['WAREHOUSE CODE', 'WAREHOUSE', 'WH CODE', 'WH', 'LOCATION']),
    code:     _hdrIdx(hdr, ['ITEM CODE', 'CODE', 'ITEM_CODE', 'LN CODE']),
    name:     _hdrIdx(hdr, ['ITEM DESCRIPTION', 'DESCRIPTION', 'ITEM NAME', 'NAME']),
    avail:    _hdrIdx(hdr, ['QTY AVAILABLE FOR COMMITMENT', 'QTY AVAILABLE', 'AVAILABLE FOR COMMITMENT', 'AVAILABLE QTY', 'AVAILABLE']),
    physical: _hdrIdx(hdr, ['PHYSICAL STOCK', 'PHYSICAL', 'PHYSICAL QTY']),
    booking:  _hdrIdx(hdr, ['BOOKING QTY', 'BOOKED QTY', 'BOOKING QUANTITY', 'BOOKED']),
    bookDate: _hdrIdx(hdr, ['DATE OF BOOKING', 'BOOKING DATE', 'BOOKED ON'])
  };
}

function _toInt(v) { return parseInt(String(v != null ? v : 0).replace(/[^\d-]/g, ''), 10) || 0; }

// True when a line's delivery warehouse is the 4Sinteriors ('4S') channel. Mirrors
// the same helper in the app front-end.
function _isFourS(whTag) { return String(whTag || '').trim().toUpperCase() === '4S'; }

function handleFourSStock() {
  var opsSS = _openOPS();
  if (!opsSS) return { ok: false, error: 'Cannot open OPS spreadsheet (ID: ' + OPS_SHEET_ID + '). Ensure the script owner has access.' };

  var sh = _fourSSheet(opsSS);
  if (!sh) {
    // Not an error the salesperson needs to see — the app still lets them book from
    // 4S manually; it just can't show availability until the tab exists.
    return { ok: true, items: [], syncedAt: new Date().toISOString(), note: 'Add a "4S STOCK" tab to the OPS spreadsheet to enable 4S availability lookup.' };
  }

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return { ok: true, items: [], syncedAt: new Date().toISOString() };

  var hdr = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var c   = _fourSCols(hdr);
  // Positional fallback matching the documented column order.
  var cTime = c.time     >= 0 ? c.time     : 0;
  var cWh   = c.wh       >= 0 ? c.wh       : 1;
  var cCode = c.code     >= 0 ? c.code     : 2;
  var cName = c.name     >= 0 ? c.name     : 3;
  var cAvl  = c.avail    >= 0 ? c.avail    : 4;
  var cPhy  = c.physical >= 0 ? c.physical : 5;
  var cBk   = c.booking  >= 0 ? c.booking  : 6;

  var byCode = {}, order = [], syncedAt = null;
  for (var i = 1; i < rows.length; i++) {
    var r    = rows[i];
    var code = String(r[cCode] || '').toUpperCase().trim();
    if (!code) continue;
    var wh   = String(r[cWh] || '').toUpperCase().trim();
    var name = String(r[cName] || '').trim();
    var avl  = _toInt(r[cAvl]);
    var phy  = cPhy >= 0 ? _toInt(r[cPhy]) : 0;
    var bk   = cBk  >= 0 ? _toInt(r[cBk])  : 0;

    if (cTime >= 0 && !syncedAt) { var d = new Date(r[cTime]); if (!isNaN(d.getTime())) syncedAt = d.toISOString(); }

    if (!byCode[code]) { byCode[code] = { code: code, name: name, stock: [], _wh: {} }; order.push(code); }
    var it = byCode[code];
    if (name && !it.name) it.name = name;
    if (!wh) continue;
    if (it._wh[wh] === undefined) { it._wh[wh] = it.stock.length; it.stock.push({ b: wh, q: avl, physical: phy, booked: bk }); }
    else { var s = it.stock[it._wh[wh]]; s.q += avl; s.physical += phy; s.booked += bk; }   // same location listed twice → sum
  }

  var items = order.map(function(code){ var it = byCode[code]; delete it._wh; return it; });
  return { ok: true, items: items, syncedAt: syncedAt || new Date().toISOString() };
}

// ─── 4S GIFTS ───────────────────────────────────────────────────────────────────
// Reads the OPS spreadsheet → "4s Gifts" tab. This is the showroom's stock of
// complimentary gift items that can be given away with an order. It is a LIVE
// ledger the app writes back to when a gift is given (see _commitGifts): the given
// quantity is subtracted from QUANTITY, and a row is appended to the "Gifts Given"
// log tying the gift to the order/customer.
//
// Expected header row (columns auto-detected, order-independent):
//   ITEM | QUANTITY | PRICE
function _giftsSheet(opsSS) {
  if (!opsSS) return null;
  var names = ['4s Gifts', '4S Gifts', '4S GIFTS', '4s gifts', '4S_GIFTS', '4SGIFTS',
               'Gifts', 'GIFTS', '4s Gift', '4S Gift'];
  for (var i = 0; i < names.length; i++) {
    var sh = opsSS.getSheetByName(names[i]);
    if (sh) return sh;
  }
  // Last resort: case-insensitive scan across all tabs (ignoring spaces).
  var all = opsSS.getSheets();
  for (var j = 0; j < all.length; j++) {
    var n = String(all[j].getName() || '').replace(/\s+/g, '').toUpperCase();
    if (n === '4SGIFTS' || n === 'GIFTS') return all[j];
  }
  return null;
}

// Column layout of the "4s Gifts" sheet, resolved from its header row. Shared by the
// reader (handleGifts) and the writer (_commitGifts) so both agree on where each
// field lives even if columns are reordered in the sheet.
function _giftCols(hdr) {
  return {
    item:  _hdrIdx(hdr, ['ITEM', 'GIFT', 'GIFT ITEM', 'ITEM NAME', 'NAME', 'DESCRIPTION']),
    qty:   _hdrIdx(hdr, ['QUANTITY', 'QTY', 'STOCK', 'AVAILABLE', 'AVAILABLE QTY', 'IN STOCK']),
    price: _hdrIdx(hdr, ['PRICE', 'RATE', 'COST', 'MRP', 'VALUE'])
  };
}

function handleGifts() {
  var opsSS = _openOPS();
  if (!opsSS) return { ok: false, error: 'Cannot open OPS spreadsheet (ID: ' + OPS_SHEET_ID + '). Ensure the script owner has access.' };

  var sh = _giftsSheet(opsSS);
  if (!sh) {
    // Not a hard error — the app still works, it just can't show gift stock until
    // the tab exists.
    return { ok: true, items: [], syncedAt: new Date().toISOString(), note: 'Add a "4s Gifts" tab (headers: ITEM | QUANTITY | PRICE) to the OPS spreadsheet to enable gift selection.' };
  }

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return { ok: true, items: [], syncedAt: new Date().toISOString() };

  var hdr = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var c   = _giftCols(hdr);
  // Positional fallback matching the documented column order (ITEM | QUANTITY | PRICE).
  var cItem = c.item  >= 0 ? c.item  : 0;
  var cQty  = c.qty   >= 0 ? c.qty   : 1;
  var cPrc  = c.price >= 0 ? c.price : 2;

  var items = [];
  for (var i = 1; i < rows.length; i++) {
    var r    = rows[i];
    var name = String(r[cItem] || '').trim();
    if (!name) continue;
    var qty  = _toInt(r[cQty]);
    var price= _toInt(r[cPrc]);
    items.push({ item: name, qty: qty, price: price });
  }
  return { ok: true, items: items, syncedAt: new Date().toISOString() };
}

// ─── HOME LOCKERS ───────────────────────────────────────────────────────────────
// Reads the OPS spreadsheet → "Home_Locker_Stock" tab. This is the showroom's stock of
// Godrej home lockers / safes offered for sale in the app. It is a LIVE ledger the
// app writes back to on every order save (see _syncHomeLockers): QUANTITY is what
// is still available to sell, and is reduced as lockers are booked.
//
// Expected header row (columns auto-detected, order-independent):
//   PRODUCT NAME | ITEM CODE | QUANTITY | CPL
// Optional extra columns, updated by the app when present:
//   SOLD QTY | LAST SOLD ON
//
// A row is identified by ITEM CODE, or by PRODUCT NAME when the code is blank (the
// salesperson then types the code on the order form; the row is still matched by
// name and its CPL is used as the price).
// CPL is read the same way as the CPL column of the other price tabs (basic price,
// GST is added on top in the app).
function _lockersSheet(opsSS) {
  if (!opsSS) return null;
  var names = ['Home_Locker_Stock', 'Home Locker Stock', 'HOME_LOCKER_STOCK', 'Home Lockers', 'HOME LOCKERS', 'Home Locker', 'HOME LOCKER', 'Home_Lockers', 'Lockers', 'LOCKERS'];
  for (var i = 0; i < names.length; i++) {
    var sh = opsSS.getSheetByName(names[i]);
    if (sh) return sh;
  }
  // Last resort: case-insensitive scan across all tabs (ignoring spaces/underscores).
  var all = opsSS.getSheets();
  for (var j = 0; j < all.length; j++) {
    var n = String(all[j].getName() || '').replace(/[\s_]+/g, '').toUpperCase();
    if (n === 'HOMELOCKERSTOCK' || n === 'HOMELOCKERS' || n === 'HOMELOCKER') return all[j];
  }
  return null;
}

// Column layout of the "Home_Locker_Stock" sheet, resolved from its header row. Shared by
// the reader (handleHomeLockers) and the writer (_syncHomeLockers).
function _lockerCols(hdr) {
  return {
    name:     _hdrIdx(hdr, ['PRODUCT NAME', 'ITEM NAME', 'ITEM DESCRIPTION', 'DESCRIPTION', 'NAME', 'ITEM']),
    code:     _hdrIdx(hdr, ['ITEM CODE', 'ITEM_CODE', 'LN CODE', 'CODE']),
    qty:      _hdrIdx(hdr, ['QUANTITY', 'QTY', 'AVAILABLE QTY', 'AVAILABLE', 'STOCK']),
    cpl:      _hdrIdx(hdr, ['CPL', 'PRICE', 'CONSUMER PRICE', 'MRP', 'RATE']),
    sold:     _hdrIdx(hdr, ['SOLD QTY', 'SOLD', 'QTY SOLD']),
    lastSold: _hdrIdx(hdr, ['LAST SOLD ON', 'LAST SOLD', 'LAST SALE DATE'])
  };
}

// Stable identity of a locker: its item code, else its product name.
function _lockerKey(code, name) {
  var c = String(code || '').toUpperCase().trim();
  if (c) return 'C:' + c;
  var n = String(name || '').toUpperCase().replace(/\s+/g, ' ').trim();
  return n ? 'N:' + n : '';
}

function handleHomeLockers() {
  var opsSS = _openOPS();
  if (!opsSS) return { ok: false, error: 'Cannot open OPS spreadsheet (ID: ' + OPS_SHEET_ID + '). Ensure the script owner has access.' };

  var sh = _lockersSheet(opsSS);
  if (!sh) {
    // Not a hard error — the app still works, it just shows no lockers until the
    // tab exists.
    return { ok: true, items: [], syncedAt: new Date().toISOString(), note: 'Add a "Home_Locker_Stock" tab (headers: PRODUCT NAME | ITEM CODE | QUANTITY | CPL) to the OPS spreadsheet to sell home lockers.' };
  }

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return { ok: true, items: [], syncedAt: new Date().toISOString() };

  var hdr = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var c   = _lockerCols(hdr);
  // Positional fallback matching the documented column order.
  var cName = c.name >= 0 ? c.name : 0;
  var cCode = c.code >= 0 ? c.code : 1;
  var cQty  = c.qty  >= 0 ? c.qty  : 2;
  var cCpl  = c.cpl  >= 0 ? c.cpl  : 3;

  var items = [];
  for (var i = 1; i < rows.length; i++) {
    var r    = rows[i];
    var name = String(r[cName] || '').trim();
    var code = String(r[cCode] || '').toUpperCase().trim();
    if (!name && !code) continue;
    items.push({ code: code, name: name || code, qty: _toInt(r[cQty]), cpl: _numVal(r[cCpl]) });
  }
  return { ok: true, items: items, syncedAt: new Date().toISOString() };
}

// ─── PRICE LIST ───────────────────────────────────────────────────────────────
// Reads ONLY the tabs listed in the 'Price_Lists' config sheet.
// If Price_Lists sheet is missing or empty, returns a SETUP_NEEDED error
// instead of guessing — prevents stock/admin sheets from being read as prices.
function handlePriceList(p) {
  // Serve from the fast server-side cache unless the app asked for fresh data
  // (manual "Sync" passes fresh=1). Cache is versioned so a redeploy busts it.
  var wantFresh = p && (p.fresh === '1' || p.fresh === 'true' || p.fresh === 1);
  var cacheKey  = 'pricelist_' + SCRIPT_VERSION;
  if (!wantFresh) {
    var hit = _cacheGet(cacheKey);
    if (hit && hit.ok && hit.items && hit.items.length) { hit.cached = true; hit.offerEndDate = _getOfferEndDate(); hit.sweetenerImport = _getSweetenerImportMeta(); return hit; }
  }

  var opsSS = _openOPS();
  if (!opsSS) return { ok: false, error: 'Cannot open OPS spreadsheet (ID: ' + OPS_SHEET_ID + '). Ensure the script owner has access.' };

  var priceCfg = _getPriceListConfig(opsSS);

  // No Price_Lists config sheet → fall back to auto-scanning every tab that is
  // not in PRICE_SKIP. Tabs without a recognised price header are skipped
  // silently inside _parsePriceTab, so admin/stock tabs never pollute prices.
  var usedFallback = false;
  if (priceCfg.length === 0) {
    usedFallback = true;
    priceCfg = opsSS.getSheets()
      .map(function(s){ return s.getName(); })
      .filter(function(n){ return !_inSkipList(n); })
      .map(function(n){ return { tab: n, cat: n }; });
  }

  var all    = [];
  var counts = {};
  var errors = [];

  for (var i = 0; i < priceCfg.length; i++) {
    var cfg = priceCfg[i];
    var sh  = opsSS.getSheetByName(cfg.tab);
    if (!sh) { errors.push(cfg.tab + ': tab not found in OPS sheet'); continue; }
    try {
      var tabItems = _parsePriceTab(sh, cfg.tab, cfg.cat);
      if (tabItems.length > 0) {
        // Flag mattress rows so the app swaps its bundled mattress list for these
        // sheet-sourced ones (real LN codes + inch sizes). The Mattress tab is in
        // the normalized ITEM_CODE/DESCRIPTION format, so it is parsed by
        // _parseNormTab (not _parseMattressTab) — mark by tab name / category here.
        if (/mattress/i.test(cfg.tab) || /mattress/i.test(cfg.cat || '')) {
          for (var mi = 0; mi < tabItems.length; mi++) tabItems[mi].mat = true;
        }
        all = all.concat(tabItems);
        counts[cfg.tab] = tabItems.length;
      } else {
        errors.push(cfg.tab + ': 0 items parsed (check tab format — needs ITEM_CODE/LN CODE header)');
      }
    } catch(e) {
      errors.push(cfg.tab + ': ' + e.message);
    }
  }

  // Annotate items using the "Discontinued Products" tab (matched by item code):
  //   Listed at all → item.discontinued + item.discSince (DATE OF DISCONTINUATION).
  //     The tab is the source of truth, so presence is enough — we do NOT require
  //     the REMARKS cell to spell out "discontinued". (It used to, which silently
  //     missed newly-added rows that only filled in the date, changed the wording,
  //     or left REMARKS blank.)
  //   Any row that carries an Alt item code → item.altCode, which the order
  //   form / PDF / CRM use in place of the (old) price-list code. The alt code
  //   is applied whenever it exists, regardless of the exact REMARKS wording.
  var annDiscontinued = 0, annAltCode = 0, addedDiscontinued = 0;
  try {
    var discMap = _getDiscontinuedMap(opsSS);
    if (discMap) {
      // Track which codes already exist in the price list, so a discontinued
      // entry whose code IS in the price list is only annotated (below), while
      // one whose code is NOT in the price list gets added as its own item.
      var haveCode = {};
      for (var d = 0; d < all.length; d++) {
        haveCode[all[d].code] = true;
        var info = discMap[all[d].code];
        if (!info) continue;
        // Presence in the Discontinued Products tab = discontinued. The date is
        // shown when available ("DISCONTINUED since <date>"), otherwise the pill
        // still appears without a date.
        all[d].discontinued = true;
        all[d].discSince    = info.date || '';
        annDiscontinued++;
        if (info.altCode) {
          all[d].altCode = info.altCode;
          if (info.altName) all[d].altName = info.altName;
          annAltCode++;
        }
      }

      // Add discontinued items that are NOT in any price list. They have no
      // price on file, so CPL is 0 and the salesperson fills the price in
      // manually on the order form. These stay searchable by code / name.
      for (var code in discMap) {
        if (!discMap.hasOwnProperty(code) || haveCode[code]) continue;
        var di   = discMap[code];
        var desc = di.name || di.altName || code;
        var item = _makeItem('Discontinued Products', di.family || 'Discontinued',
                             di.family || '', code, desc, 0, di.remarksRaw || '');
        item.discontinued = true;
        item.discSince    = di.date || '';
        if (di.altCode) {
          item.altCode = di.altCode;
          if (di.altName) item.altName = di.altName;
        }
        all.push(item);
        addedDiscontinued++;
      }
    }
  } catch (e) { /* discontinued annotation is non-fatal */ }

  if (all.length === 0) {
    return {
      ok:        false,
      errorCode: 'SETUP_NEEDED',
      scriptVersion: SCRIPT_VERSION,
      error:     'No price items could be read from the OPS spreadsheet.\n\n' +
                 (usedFallback
                   ? 'No "Price_Lists" config tab was found, so all tabs were scanned automatically ' +
                     'but none had a recognised price header (needs ITEM_CODE / ITEM CODE / LN CODE + DESCRIPTION).\n\n'
                   : 'The tabs listed in "Price_Lists" were read but none had a recognised price header ' +
                     '(needs ITEM_CODE / ITEM CODE / LN CODE + DESCRIPTION).\n\n') +
                 'Check the price tab headers, or list the correct tab names in a "Price_Lists" tab (Column A: Tab Name, Column B: Category).',
      tabErrors: errors,
    };
  }

  // Product Catalog join — attach photos/specs by matching each item's description
  // to the catalog's Product Name (the catalog has no item code). Returns a deduped
  // catalog map (one entry per product, shared across its variant SKUs) plus a
  // per-item catKey, so the payload stays small even when most SKUs match.
  var catalogMap = {}, catMatched = 0, catUnmatched = [];
  try {
    var pc = _getProductCatalog(opsSS);
    if (pc && pc.list.length) {
      var byLen  = pc.list.slice().sort(function(a, b){ return b._n.length - a._n.length; });
      var byCore = pc.list.slice().sort(function(a, b){ return b._cd.length - a._cd.length; });
      var byBase = pc.list.filter(function(e){ return e._base && e._lc; })
                          .sort(function(a, b){ return b._base.length - a._base.length; });
      for (var ci = 0; ci < all.length; ci++) {
        var itn = _normName(all[ci].name);
        var itd = _despaceName(all[ci].name);
        var hit = itn ? pc.index[itn] : null;               // exact normalised match
        if (!hit && itd) {                                   // anchored despaced-prefix
          // The description must START with the model core (longest wins, so a
          // specific variant beats a shorter same-prefix name). This is what
          // makes brand-new products match despite dropped spaces / trailing
          // words in the price feed, without the false hits a loose substring
          // scan on a despaced string would cause.
          for (var pci = 0; pci < byCore.length; pci++) {
            var ce = byCore[pci];
            if (ce._cd.length >= 5 && itd.indexOf(ce._cd) === 0) { hit = ce; break; }
          }
        }
        if (!hit && itd) {                                   // abbreviated qualifier
          // Godrej shortens the trailing qualifier word in the feed:
          // "Zompy Advance" -> "ZompyAdv…", "Majesta Plus" -> "Majesta P…".
          // Require the base (name minus that word) to match at the start, then
          // just its first letter — enough to disambiguate variants while
          // keeping e.g. a "OpulentV2DinTbl" off the "Opulent Advance" sofa.
          for (var qi = 0; qi < byBase.length; qi++) {
            var be = byBase[qi];
            if (be._base.length >= 4 && itd.indexOf(be._base) === 0 &&
                itd.charAt(be._base.length) === be._lc) { hit = be; break; }
          }
        }
        if (!hit && itn) {                                   // family / substring fallback
          for (var bi = 0; bi < byLen.length; bi++) {
            var e = byLen[bi];
            if (e._n.length >= 4 && (itn.indexOf(e._n) >= 0 || e._n.indexOf(itn) >= 0)) { hit = e; break; }
          }
        }
        if (hit) {
          all[ci].catKey = hit._n;
          if (!catalogMap[hit._n]) catalogMap[hit._n] = {
            name: hit.name, mainCat: hit.mainCat, subCat: hit.subCat,
            features: hit.features, measurements: hit.measurements,
            colourMaterial: hit.colourMaterial, images: hit.images, swatches: hit.swatches };
          catMatched++;
        } else if (catUnmatched.length < 25) {
          catUnmatched.push(all[ci].name);
        }
      }
    }
  } catch (e) { /* catalog join is non-fatal — items still load without photos */ }

  // Sweetener scheme discounts (OPS "sweetener_scheme" tab), keyed by item code.
  // Shipped as a map so the app can badge any matching item (bundled or sheet-
  // sourced) with its scheme discount, and annotated onto the server items too.
  var sweeteners = {}, sweetenerRows = [];
  try { sweetenerRows = _getSweetenerRows(opsSS); } catch (e) {}
  try {
    var swMap = _getSweetenerMap(opsSS);
    if (swMap) {
      sweeteners = swMap;
      for (var sw = 0; sw < all.length; sw++) {
        var sd = swMap[all[sw].code];
        if (sd) all[sw].sweetenerDiscount = sd;
      }
    }
  } catch (e) { /* sweetener annotation is non-fatal */ }

  var result = { ok: true, scriptVersion: SCRIPT_VERSION, mode: usedFallback ? 'auto-scan' : 'config', items: all, counts: counts, totalTabs: Object.keys(counts).length,
                 annotated: { discontinued: annDiscontinued, altCode: annAltCode, addedFromDiscontinued: addedDiscontinued },
                 catalog: catalogMap, sweeteners: sweeteners, sweetenerRows: sweetenerRows, offerEndDate: _getOfferEndDate(), sweetenerImport: _getSweetenerImportMeta(),
                 catalogStats: { matched: catMatched, total: all.length, products: Object.keys(catalogMap).length, sample: catUnmatched } };
  if (errors.length) result.tabErrors = errors;
  _cachePut(cacheKey, result);   // speed up the next load
  return result;
}

// ─── Chunked script cache (values >100KB are split across keys) ──────────────
function _cachePut(key, obj) {
  try {
    var cache = CacheService.getScriptCache();
    var s = JSON.stringify(obj);
    var size = 90000, n = Math.ceil(s.length / size), map = {};
    for (var i = 0; i < n; i++) map[key + '_' + i] = s.substring(i * size, (i + 1) * size);
    map[key + '_meta'] = JSON.stringify({ n: n });
    cache.putAll(map, 3600);   // 1 hour
  } catch (e) { /* cache is best-effort */ }
}
function _cacheGet(key) {
  try {
    var cache = CacheService.getScriptCache();
    var meta  = cache.get(key + '_meta');
    if (!meta) return null;
    var n = JSON.parse(meta).n, keys = [];
    for (var i = 0; i < n; i++) keys.push(key + '_' + i);
    var parts = cache.getAll(keys), s = '';
    for (var j = 0; j < n; j++) { var pc = parts[key + '_' + j]; if (pc === undefined || pc === null) return null; s += pc; }
    return JSON.parse(s);
  } catch (e) { return null; }
}

// Reads Price_Lists sheet. Expected columns: Tab Name | Category
// Returns [{tab, cat}] or [] if sheet absent / empty.
function _getPriceListConfig(opsSS) {
  // Accept a few common spellings of the config tab name
  var sh = null;
  var candidates = ['Price_Lists', 'Price Lists', 'PriceLists', 'Price_List', 'Price List', 'PriceList'];
  for (var c = 0; c < candidates.length; c++) {
    sh = opsSS.getSheetByName(candidates[c]);
    if (sh) break;
  }
  if (!sh) return [];
  var rows = sh.getDataRange().getValues();
  var result = [];
  for (var i = 1; i < rows.length; i++) {   // skip header row
    var tab = String(rows[i][0] || '').trim();
    var cat = String(rows[i][1] || '').trim();
    if (tab) result.push({ tab: tab, cat: cat || tab });
  }
  return result;
}

function _inSkipList(name) {
  var n = name.trim();
  for (var i = 0; i < PRICE_SKIP.length; i++) {
    if (PRICE_SKIP[i].toLowerCase() === n.toLowerCase()) return true;
  }
  return false;
}

// ─── Tab format detector + dispatcher ────────────────────────────────────────
// catOverride: if non-empty string, all items from this tab get that category
//              (set from Price_Lists sheet column B)
function _parsePriceTab(sh, tabName, catOverride) {
  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return [];

  var headerRow = -1;
  var format    = '';

  for (var i = 0; i < Math.min(10, rows.length); i++) {
    var cells  = rows[i].map(function(c){ return String(c||'').toUpperCase().trim(); });
    var joined = '|' + cells.join('|') + '|';

    // Normalized format: has ITEM_CODE (or ITEM CODE) + DESCRIPTION
    if ((joined.indexOf('|ITEM_CODE|') !== -1 || joined.indexOf('|ITEM CODE|') !== -1
         || joined.indexOf('|LN_CODE|') !== -1)
        && joined.indexOf('DESCRIPTION') !== -1) {
      headerRow = i; format = 'normalized'; break;
    }

    // Raw Godrej: has LN CODE somewhere
    if (joined.indexOf('LN CODE') !== -1) {
      headerRow = i;
      format    = (joined.indexOf('|MODEL|') !== -1) ? 'raw-mattress' : 'raw-furniture';
      break;
    }
  }

  if (headerRow < 0) return [];   // unrecognised tab — silently skip
  if (format === 'normalized')    return _parseNormTab(rows, headerRow, tabName, catOverride);
  if (format === 'raw-furniture') return _parseFurnitureTab(rows, headerRow, tabName, catOverride);
  if (format === 'raw-mattress')  return _parseMattressTab(rows, headerRow, tabName, catOverride);
  return [];
}

// ─── Normalized tab parser ────────────────────────────────────────────────────
// Header: CATEGORY | ITEM_GROUP | ITEM_CODE | DESCRIPTION | CPL | EXTRA_INFO
// catOverride: when set (from Price_Lists sheet), all items get that category
function _parseNormTab(rows, headerRow, tabName, catOverride) {
  var hdr    = rows[headerRow].map(function(c){ return String(c||'').toUpperCase().trim(); });
  var cCat   = _hdrIdx(hdr, ['CATEGORY', 'CAT']);
  var hasCat = cCat >= 0;                            // a real CATEGORY column (not the positional fallback)
  if (cCat   < 0) cCat   = 0;
  var cGroup = _hdrIdx(hdr, ['ITEM_GROUP', 'ITEM GROUP', 'GROUP', 'SUB CATEGORY', 'SUBCATEGORY']); if (cGroup < 0) cGroup = 1;
  var cCode  = _hdrIdx(hdr, ['ITEM_CODE', 'ITEM CODE', 'LN CODE', 'LN_CODE', 'CODE']); if (cCode  < 0) cCode  = 2;
  var cDesc  = _hdrIdx(hdr, ['DESCRIPTION', 'LN DESCRIPTION', 'LN_DESCRIPTION', 'ITEM DESCRIPTION', 'PRODUCT NAME']); if (cDesc  < 0) cDesc  = 3;
  var cCPL   = _hdrIdx(hdr, ['CPL', 'PRICE', 'UNIT CONSUMER BASIC', 'CONSUMER BASIC', 'CONSUMER PRICE', 'MRP', 'RATE']); if (cCPL   < 0) cCPL   = 4;
  var cExtra = _hdrIdx(hdr, ['EXTRA_INFO', 'EXTRA', 'REMARKS', 'NOTES']); if (cExtra < 0) cExtra = 5;

  var items = [];
  for (var r = headerRow + 1; r < rows.length; r++) {
    var row   = rows[r];
    var code  = String(row[cCode]  || '').trim();
    var desc  = String(row[cDesc]  || '').trim();
    if (!code && !desc) continue;

    // Use catOverride if provided, else read from CATEGORY column, else fall back to tabName
    var cat   = catOverride || String(row[cCat] || tabName).trim() || tabName;
    var group = String(row[cGroup] || '').trim();
    var cpl   = _numVal(row[cCPL]);
    var extra = cExtra < row.length ? String(row[cExtra] || '').trim() : '';

    var it = _makeItem(tabName, cat, group, code, desc, cpl, extra);
    // The row's own CATEGORY column is the authoritative room label
    // ("Living Room Furniture", "Bedroom Furniture", "Dining Room Furniture",
    // "Home Storage", "Mattress"…). It can differ from `cat` when a Price_Lists
    // override coarsens the grouping, so ship it separately for Browse ordering
    // without disturbing the category chips / CRM value that ride on `cat`.
    var rowCat = hasCat ? String(row[cCat] || '').trim() : '';
    if (rowCat) it.room = rowCat;
    items.push(it);
  }
  return items;
}

// ─── Raw Godrej furniture tab parser ─────────────────────────────────────────
// Header row: [blank] | HSN CODE | LN Code | LN Description | Unit Consumer Basic [| extras]
// Sub-category markers appear in two forms:
//   • Home Storage style : col before LN Code has text, LN Code column is empty
//   • Living Room style  : LN Code column has the sub-cat name, Description + Price are empty
function _parseFurnitureTab(rows, headerRow, tabName, catOverride) {
  var hdr   = rows[headerRow].map(function(c){ return String(c||'').toUpperCase().trim(); });
  var cCode = _hdrIdx(hdr, ['LN CODE', 'ITEM CODE', 'LN_CODE']);
  var cDesc = _hdrIdx(hdr, ['LN DESCRIPTION', 'ITEM DESCRIPTION', 'DESCRIPTION', 'LN_DESCRIPTION']);
  var cCPL  = _hdrIdx(hdr, ['UNIT CONSUMER BASIC', 'CONSUMER BASIC', 'CPL', 'PRICE']);
  if (cCode < 0 || cDesc < 0) return [];

  var items        = [];
  var currentGroup = '';

  for (var r = headerRow + 1; r < rows.length; r++) {
    var row    = rows[r];
    var code   = String(row[cCode] || '').trim();
    var desc   = String(row[cDesc] || '').trim();
    var price  = cCPL >= 0 ? row[cCPL] : 0;
    var priceFl = _numVal(price);

    // Completely blank row — check column before code for HS-style sub-cat marker
    if (!code && !desc) {
      if (cCode > 0) {
        var pre = String(row[cCode - 1] || '').trim();
        if (pre && isNaN(parseFloat(pre))) currentGroup = pre;
      }
      continue;
    }

    // LR-style sub-cat: code has text, description is empty, price is 0
    if (code && !desc && priceFl === 0) { currentGroup = code; continue; }

    // Data row
    if (code && desc) {
      var extraParts = [];
      var eMax = Math.min(cCPL + 3, row.length);
      for (var ec = cCPL + 1; ec < eMax; ec++) {
        var ev = String(row[ec] || '').trim();
        if (ev) extraParts.push(ev);
      }
      items.push(_makeItem(tabName, catOverride || tabName, currentGroup, code, desc, priceFl, extraParts.join(' | ')));
    }
  }
  return items;
}

// ─── Raw Godrej mattress tab parser ──────────────────────────────────────────
// Header: [blank] | HSN | Reference | Model | LN Code | LN Description | Thickness(in) | Thickness(cm) | CPL
function _parseMattressTab(rows, headerRow, tabName, catOverride) {
  var hdr    = rows[headerRow].map(function(c){ return String(c||'').toUpperCase().trim(); });
  var cCode  = _hdrIdx(hdr, ['LN CODE']);
  var cDesc  = _hdrIdx(hdr, ['LN DESCRIPTION', 'DESCRIPTION']);
  var cModel = _hdrIdx(hdr, ['MODEL']);
  var cRef   = _hdrIdx(hdr, ['REFERENCE']);
  var cTin   = _hdrIdx(hdr, ['REFERENCE (THICKNESS IN INCH)', 'THICKNESS IN INCH']);
  var cTcm   = _hdrIdx(hdr, ['THICKNESS IN CM']);
  var cCPL   = _hdrIdx(hdr, ['UNIT CONSUMER BASIC', 'CONSUMER BASIC', 'CPL', 'PRICE']);
  if (cCode < 0 || cDesc < 0) return [];

  var items        = [];
  var currentModel = '';

  for (var r = headerRow + 1; r < rows.length; r++) {
    var row   = rows[r];
    var model = cModel >= 0 ? String(row[cModel] || '').trim() : '';
    var code  = String(row[cCode] || '').trim();
    var desc  = String(row[cDesc] || '').trim();
    if (!code && !desc && !model) continue;
    if (model) currentModel = model;
    if (!code || !desc) continue;

    var cpl   = cCPL  >= 0 ? _numVal(row[cCPL])                      : 0;
    var ref   = cRef  >= 0 ? String(row[cRef]  || '').trim()          : '';
    var tin   = cTin  >= 0 ? String(row[cTin]  || '').trim()          : '';
    var tcm   = cTcm  >= 0 ? String(row[cTcm]  || '').trim()          : '';
    var extra = tin   ? (tin + '"' + (tcm ? ' / ' + tcm + 'cm' : '')) : ref;

    var mitem = _makeItem(tabName, catOverride || 'Mattress', currentModel, code, desc, cpl, extra);
    mitem.mat = true;   // lets the app swap the bundled mattress list for these sheet-sourced rows
    items.push(mitem);
  }
  return items;
}

// ─── Discontinued Products lookup ─────────────────────────────────────────────
// OPS tab "Discontinued Products" headers:
//   Item Code | Item Description | PRODUCT FAMILY | DATE OF DISCONTINUATION |
//   REMARKS | Alt item code | Alt Item code Description
// Returns { <UPPER item code>: {name, family, remarks, remarksRaw, date, altCode, altName} } or null.
function _getDiscontinuedMap(opsSS) {
  var sh = opsSS.getSheetByName('Discontinued Products');
  if (!sh) return null;
  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return {};

  var hdr   = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  // Normalised matching (ignores spaces / underscores / punctuation / NBSP) so
  // headers like "Alt  item  code" or "Alt-Item Code" still resolve correctly.
  // IMPORTANT: match the DESCRIPTION column first, then EXCLUDE it when finding
  // the alt-code column, so "Alt Item code Description" is never mistaken for it.
  var cCode = _hdrKeyIdx(hdr, ['ITEM CODE', 'ITEMCODE', 'CODE', 'OLD ITEM CODE', 'OLD CODE']);
  var cName = _hdrKeyIdx(hdr, ['ITEM DESCRIPTION', 'ITEMDESCRIPTION', 'DESCRIPTION', 'PRODUCT NAME', 'PRODUCT DESCRIPTION']);
  var cFam  = _hdrKeyIdx(hdr, ['PRODUCT FAMILY', 'PRODUCTFAMILY', 'FAMILY', 'CATEGORY', 'ITEM GROUP', 'GROUP']);
  var cDate = _hdrKeyIdx(hdr, ['DATE OF DISCONTINUATION', 'DISCONTINUATION DATE', 'DATE']);
  var cRem  = _hdrKeyIdx(hdr, ['REMARKS', 'REMARK', 'STATUS']);
  var cAltD = _hdrKeyIdx(hdr, ['ALT ITEM CODE DESCRIPTION', 'ALT ITEM CODE DESC', 'ALT CODE DESCRIPTION', 'ALTERNATE ITEM CODE DESCRIPTION', 'ALT DESCRIPTION']);
  var cAlt  = _hdrKeyIdx(hdr, ['ALT ITEM CODE', 'ALTERNATE ITEM CODE', 'ALTERNATIVE ITEM CODE', 'ALT CODE', 'ALTERNATE CODE', 'ALT ITEM', 'NEW ITEM CODE', 'NEW CODE', 'REPLACEMENT ITEM CODE', 'REPLACEMENT CODE'], [cAltD]);

  // Positional fallback matching the documented header order
  if (cCode < 0) cCode = 0;
  if (cName < 0) cName = 1;
  if (cFam  < 0) cFam  = 2;
  if (cDate < 0) cDate = 3;
  if (cRem  < 0) cRem  = 4;
  if (cAlt  < 0) cAlt  = 5;
  if (cAltD < 0) cAltD = 6;

  var map = {};
  for (var i = 1; i < rows.length; i++) {
    var r    = rows[i];
    var code = String(r[cCode] || '').toUpperCase().trim();
    if (!code) continue;
    var remarksRaw = String(r[cRem] || '').trim();
    map[code] = {
      name:       String(r[cName] || '').trim(),
      family:     String(r[cFam]  || '').trim(),
      remarks:    remarksRaw.toLowerCase(),
      remarksRaw: remarksRaw,
      date:       _fmtDate(r[cDate]),
      altCode:    String(r[cAlt]  || '').toUpperCase().trim(),
      altName:    String(r[cAltD] || '').trim(),
    };
  }
  return map;
}

function _fmtDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v)) {
    return _fmtDate(v, Session.getScriptTimeZone(), 'dd MMM yyyy');
  }
  return String(v).trim();
}

// ─── Sweetener scheme lookup ──────────────────────────────────────────────────
// OPS tab "sweetener_scheme" headers: ITEM CODE | ITEM DESCRIPTION | DSICOUNT
// (the DISCOUNT column is read by several spellings, including the sheet's own
// "DSICOUNT" typo). Returns { <UPPER item code>: "<discount>" } where the value
// is a display-ready string — usually a percentage like "20%". The app surfaces
// it on the matching item like the out-of-stock / discontinued badges.
function _getSweetenerMap(opsSS) {
  var sh = null;
  var candidates = ['sweetener_scheme', 'Sweetener_Scheme', 'Sweetener Scheme', 'sweetener scheme', 'SWEETENER_SCHEME'];
  for (var c = 0; c < candidates.length; c++) { sh = opsSS.getSheetByName(candidates[c]); if (sh) break; }
  if (!sh) return null;
  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return {};

  var hdr   = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var cCode = _hdrIdx(hdr, ['ITEM CODE', 'ITEM_CODE', 'CODE', 'LN CODE']);
  var cDisc = _hdrIdx(hdr, ['DSICOUNT', 'DISCOUNT', 'DISC', 'DISCOUNT %', 'DISCOUNT%', 'SWEETENER', 'SWEETENER DISCOUNT']);
  if (cCode < 0) cCode = 0;   // documented column order: ITEM CODE | DESC | DISCOUNT
  if (cDisc < 0) cDisc = 2;

  var map = {};
  for (var i = 1; i < rows.length; i++) {
    var code = String(rows[i][cCode] || '').toUpperCase().trim();
    if (!code) continue;
    var disc = _fmtDiscount(rows[i][cDisc]);
    if (!disc) continue;
    map[code] = disc;
  }
  return map;
}

// Full rows of the sweetener_scheme tab for the app's Offer Zone sections:
// [code, description, discount, category, sheet name, cpl basic, offer basic].
// Empty when the tab predates the email import (no SOURCE column).
function _getSweetenerRows(opsSS) {
  var sh = null, names = ['sweetener_scheme', 'Sweetener_Scheme', 'Sweetener Scheme', 'sweetener scheme', 'SWEETENER_SCHEME'];
  for (var c = 0; c < names.length; c++) { sh = opsSS.getSheetByName(names[c]); if (sh) break; }
  if (!sh) return [];
  var rows = sh.getDataRange().getDisplayValues();
  if (rows.length < 2) return [];
  var hdr = rows[0].map(function(x) { return String(x || '').toUpperCase().trim(); });
  var ix = function(n) { return hdr.indexOf(n); };
  var cCode = ix('ITEM CODE'), cDesc = ix('ITEM DESCRIPTION'), cDisc = ix('DSICOUNT'), cSrc = ix('SOURCE'),
      cCat = ix('CATEGORY'), cB = ix('CPL BASIC'), cO = ix('OFFER BASIC');
  if (cCode < 0 || cDisc < 0 || cSrc < 0) return [];
  var g = function(r, i) { return i >= 0 ? String(r[i] || '').trim() : ''; };
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    var code = g(rows[i], cCode).toUpperCase();
    if (!code || !g(rows[i], cDisc)) continue;
    var src = g(rows[i], cSrc), sheet = src.indexOf('›') >= 0 ? src.split('›').pop().trim() : src;
    out.push([code, g(rows[i], cDesc), g(rows[i], cDisc), g(rows[i], cCat), sheet,
              parseFloat(g(rows[i], cB).replace(/[^\d.]/g, '')) || 0, parseFloat(g(rows[i], cO).replace(/[^\d.]/g, '')) || 0]);
  }
  return out;
}

// Normalise a discount cell to a display string. A percent-formatted cell arrives
// as a fraction (0.2 → "20%"); a bare number is read as whole percent (20 → "20%");
// any text (e.g. "20%", "₹2000 off") is kept as-is.
function _fmtDiscount(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number') {
    if (!v) return '';
    var pct = (v > 0 && v < 1) ? Math.round(v * 100) : Math.round(v);
    return pct + '%';
  }
  return String(v).trim();
}

// ─── Shared helpers ───────────────────────────────────────────────────────────
function _hdrIdx(headers, candidates) {
  for (var i = 0; i < candidates.length; i++) {
    var key = candidates[i].toUpperCase();
    for (var j = 0; j < headers.length; j++) {
      if (headers[j].toUpperCase() === key) return j;
    }
  }
  return -1;
}

// Like _hdrIdx but normalises both sides (strips spaces/underscores/punctuation)
// so header quirks don't break detection. `exclude` is a list of column indexes
// to skip (e.g. so the alt-code column never resolves to the alt-code-DESCRIPTION
// column). Returns -1 if none match.
function _hdrKeyIdx(headers, candidates, exclude) {
  var normHdr = headers.map(_crmKey);            // _crmKey: UPPER, [^A-Z0-9] removed
  var skip = {};
  (exclude || []).forEach(function(i){ if (i >= 0) skip[i] = true; });
  for (var i = 0; i < candidates.length; i++) {
    var k = _crmKey(candidates[i]);
    for (var j = 0; j < normHdr.length; j++) {
      if (!skip[j] && normHdr[j] === k) return j;
    }
  }
  return -1;
}

function _numVal(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') {
    if (isNaN(v) || v > 9999999) return 0;  // cap at ₹99,99,999 — larger = product code
    return v;
  }
  var sv = String(v);
  // If the value has 3+ letters it's a product code, not a price (e.g. "56101502SD02842")
  if ((sv.match(/[A-Za-z]/g) || []).length >= 2) return 0;
  // Strip currency symbols, spaces, commas — keep digits and one decimal point
  var s = sv.replace(/[^\d.]/g, '');
  var parts = s.split('.');
  if (parts.length > 2) s = parts.slice(0, -1).join('') + '.' + parts[parts.length - 1];
  var result = parseFloat(s) || 0;
  return result > 9999999 ? 0 : result;  // cap at ₹1 crore
}

// ─── PRODUCT CATALOG (photos + specs) ─────────────────────────────────────────
// Reads the OPS "Product Catalog" tab and returns an index keyed by a normalised
// Product Name, so a price-list item can be matched to its photos/features by
// description (the catalog has no item code). Header-name based, so column order
// and casing don't matter.
function _normName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function _despaceName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
// Godrej price descriptions lead with the model name but frequently drop its
// spaces ("BroadwayV2", "SumoV2") or trail generic words the catalog leaves out
// ("Bayflow" vs "Bayflow Sofa"). The core key is the normalised product name
// with trailing generic words stripped and all separators removed, so it can be
// prefix-matched against a despaced description. Anchoring at the start avoids
// mid-description collisions (e.g. a colour "…Fab Vesta" must NOT match "Vesta").
var _CAT_GENERIC = { sofa:1, set:1, modular:1, sectional:1, recliner:1, lounger:1, seater:1, str:1, seat:1 };
// Normalised name words with trailing generic words removed, e.g.
// "Majesta Plus Sofa Set" -> ["majesta","plus"], "Zompy Advance" -> ["zompy","advance"].
function _coreWords(n) {
  var w = String(n || '').split(' ');
  while (w.length > 1 && _CAT_GENERIC[w[w.length - 1]]) w.pop();
  return w;
}
function _splitUrls(v) {
  var s = String(v || ''); if (!s) return [];
  return s.split(/[\s,]+/).map(function(x){ return x.trim(); })
          .filter(function(x){ return /^https?:\/\//i.test(x); }).slice(0, 8);
}
function _getProductCatalog(opsSS) {
  var sh = opsSS.getSheetByName('Product Catalog') || opsSS.getSheetByName('Product Catalogue');
  if (!sh) return null;
  var last = sh.getLastRow(), lastC = sh.getLastColumn();
  if (last < 2 || lastC < 1) return { index: {}, list: [], rows: 0 };
  var vals = sh.getRange(1, 1, last, lastC).getValues();
  var hdr  = vals[0].map(function(c){ return String(c || '').toLowerCase().trim(); });
  function idx(cands){ for (var i=0;i<hdr.length;i++){ for (var j=0;j<cands.length;j++){ if (hdr[i]===cands[j]) return i; } } return -1; }
  var cName = idx(['product name','product','name']);
  var cMain = idx(['main category','category']);
  var cSub  = idx(['sub category','subcategory','sub-category']);
  var cFeat = idx(['features','feature','description','specifications','specs']);
  var cMeas = idx(['measurements','measurement','dimensions','size']);
  var cCol  = idx(['colour & material','color & material','colour and material','color and material','colour','color','material']);
  var cImg  = idx(['product image urls','product image url','product images','image urls','image url','images','image']);
  var cSw   = idx(['swatch image urls','swatch image url','swatch images','swatches','swatch']);
  if (cName < 0) return { index: {}, list: [], rows: last - 1 };
  var index = {}, list = [];
  for (var r = 1; r < vals.length; r++) {
    var nm = String(vals[r][cName] || '').trim(); if (!nm) continue;
    var n = _normName(nm); if (!n) continue;
    var cw = _coreWords(n);
    var e = {
      name: nm, _n: n,
      _cd:   cw.join(''),                                       // full core, spaces removed
      _base: cw.length > 1 ? cw.slice(0, -1).join('') : '',     // core minus its last word
      _lc:   cw.length > 1 ? cw[cw.length - 1].charAt(0) : '',  // first letter of that last word
      mainCat: cMain>=0 ? String(vals[r][cMain]||'').trim() : '',
      subCat:  cSub>=0  ? String(vals[r][cSub]||'').trim()  : '',
      features: cFeat>=0 ? String(vals[r][cFeat]||'').trim() : '',
      measurements: cMeas>=0 ? String(vals[r][cMeas]||'').trim() : '',
      colourMaterial: cCol>=0 ? String(vals[r][cCol]||'').trim() : '',
      images:  cImg>=0 ? _splitUrls(vals[r][cImg]) : [],
      swatches:cSw>=0  ? _splitUrls(vals[r][cSw])  : [],
    };
    if (!index[n]) { index[n] = e; list.push(e); }   // first row wins on duplicate names
  }
  return { index: index, list: list, rows: last - 1 };
}

function _makeItem(tabName, cat, group, code, desc, cpl, extra) {
  var name = desc || group || cat;
  // Keep the payload lean: the app builds its own search string from
  // cat/item/name and treats a missing stock array as []. Dropping searchName
  // and the empty stock array here noticeably shrinks the JSONP response.
  return {
    code:  code.toUpperCase(),
    name:  name,
    cat:   cat,
    item:  group || '',
    mrp:   cpl,
    cpl:   cpl,
    extra: extra || '',
    sheet: tabName,
  };
}

// ─── ORDERS ───────────────────────────────────────────────────────────────────
// Reads past orders from the CRM tab (one row per item) and groups them into
// one summary per order, identified by ORDER NO + CONTACT NUMBER.
function handleOrders(p) {
  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }
  try { _backfillClosedDates(sh); } catch (e) {}

  var C     = _crmCols(sh);
  var colOf = C.colOf;
  var ncol  = C.header.length;

  // Column indexes (order-level repeated on every row + per-item).
  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cPhone   = colOf(CRM_H.PHONE);
  var cIntNo   = colOf(CRM_H.INT_NO);
  var cWon     = colOf(CRM_H.WON);
  var cCust    = colOf(CRM_H.CUSTOMER);
  var cDate    = colOf(CRM_H.DATE);
  var cSales   = colOf(CRM_H.SALES);
  var cAmt     = colOf(CRM_H.AMOUNT);
  var cEmail   = colOf(['EMAIL ADDRESS']);
  var cAlt     = colOf(['ALT PHONE','ALTERNATE PHONE','ALT CONTACT NUMBER','ALTERNATE CONTACT NUMBER']);
  var cGst     = colOf(['CUSTOMER GST NO','CUSTOMER GSTIN','GST NO','GSTIN']);
  var cBill    = colOf(['BILLING ADDRESS']);
  var cDelv    = colOf(['DELIVERY ADDRESS']);
  var cPincode = colOf(['PINCODE','PIN CODE','DELIVERY PINCODE','DELIVERY PIN CODE']);
  var cBillPin = colOf(['BILLING PINCODE','BILLING PIN CODE']);
  var cFloor   = colOf(['FLOOR']);
  var cLandmk  = colOf(['LANDMARK']);
  var cLiftAv  = colOf(['LIFT AVAILABLE','LIFT AVAILABLE?']);
  var cLiftTy  = colOf(['LIFT TYPE','LIFT TYPES']);
  var cCPName  = colOf(['CONTACT PERSON NAME','CONTACT PERSON']);
  var cCPNum   = colOf(['CONTACT PERSON NUMBER','CONTACT PERSON CONTACT NUMBER']);
  var cCPRem   = colOf(['CONTACT REMARK','CONTACT REMARKS']);
  var cDob     = colOf(['DATE OF BIRTH','DOB']);
  var cAnniv   = colOf(['MARRIAGE ANNIVERSARY','MARRIAGE ANNIVERSARY DATE','ANNIVERSARY']);
  var cAware   = colOf(['HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM?','HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM','LEAD SOURCE','SOURCE OF AWARENESS']);
  var cPatt    = colOf(['PURCHASE PATTERN']);
  var cPurpose = colOf(['PURCHASING FOR','PURCHASING FOR:']);
  var cSofaW   = colOf(['SOFA WIDTH']), cSofaH = colOf(['SOFA HEIGHT']), cSofaD = colOf(['SOFA DEPTH']);
  var cWardL   = colOf(['WARDROBE LENGTH']), cWardW = colOf(['WARDROBE WIDTH']), cWardH = colOf(['WARDROBE HEIGHT']);
  var cStairW  = colOf(['STAIRCASE WIDTH','STAIR CASE WIDTH']);
  // Landing area (sofa, no-lift): length / width / depth.
  var cLandL   = colOf(['LANDING AREA LENGTH','LANDING LENGTH']);
  var cLandW   = colOf(['LANDING AREA WIDTH','LANDING WIDTH']);
  var cLandD   = colOf(['LANDING AREA DEPTH','LANDING DEPTH']);
  var cDoorW   = colOf(['CUSTOMER HOUSE ENTRY DOOR WIDTH','ENTRY DOOR WIDTH']);
  var cDoorH   = colOf(['CUSTOMER HOUSE ENTRY DOOR HEIGHT','ENTRY DOOR HEIGHT']);
  // Multi-block measurements — round-tripped as a JSON blob (kept alongside the
  // legacy single-block WARDROBE / STAIRCASE columns above).
  var cMeasJson = colOf(['SITE MEASUREMENTS DATA','MEASUREMENTS DATA','MEASUREMENTS JSON']);
  var cPlanned = colOf(['CUSTOMER DELIVERY DATE (TO BE)']);
  var cInstr   = colOf(['SPECIFIC INSTRUCTION','INSTALLATION NOTE','INSTALL NOTE']);
  var cOFRcpt  = colOf(['ORDER FORM RECEIPT NO','ORDER FORM RECEIPT NO.','ORDER FORM RECEIPT']);
  var cSiNo    = colOf(['SI NO','SI NO.','ORDER SI NO','SI NUMBER']);
  var cManual  = colOf(['MANUAL ORDER','IS MANUAL ORDER','MANUAL']);
  var cOrdStage= colOf(['ORDER STATUS','ORDER STAGE','DRAFT/SUBMITTED']);
  var cOrdDisc = colOf(['ORDER DISCOUNT %','ADDITIONAL ORDER DISCOUNT %','ORDER DISCOUNT']);
  var cPay     = colOf(['PAYMENT MODE']);
  var cAdv     = colOf(['ADV RECEIVED']);
  var cFollow  = colOf(['FOLLOW-UP DATE','FOLLOW UP DATE','FOLLOWUP DATE']);
  var cOrdType = colOf(['ORDER TYPE','B2C/B2B','ORDER CATEGORY']);
  var cMarriage= colOf(['MARRIAGE BOOKING','MARRIAGE ORDER','WEDDING BOOKING']);
  var cPoRef   = colOf(['REFERENCE ORDER NO.','REFERENCE ORDER NO']);
  var cDelvSt  = colOf(CRM_H.DELIVERY);
  var cDelItems= colOf(['DELIVERED ITEMS DATA','DELIVERED ITEMS']);
  var cMr1n=colOf(['MONEY RECEIPT NO 1','MONEY RECEIPT NO','RECEIPT NO','RECEIPT NO.','RECEIPT NO & DATE']);
  var cMr1d=colOf(['MONEY RECEIPT DATE 1','MONEY RECEIPT DATE','RECEIPT DATE']);
  var cMr2n=colOf(['MONEY RECEIPT NO 2']), cMr2d=colOf(['MONEY RECEIPT DATE 2']);
  var cMr3n=colOf(['MONEY RECEIPT NO 3']), cMr3d=colOf(['MONEY RECEIPT DATE 3']);
  // Per-receipt amounts for receipts 2 & 3 (receipt 1's amount is the earnest /
  // ADV RECEIVED). Let the running balance reflect part-payments made after booking.
  var cMr2a=colOf(['MONEY RECEIPT AMT 2','MONEY RECEIPT AMOUNT 2']), cMr3a=colOf(['MONEY RECEIPT AMT 3','MONEY RECEIPT AMOUNT 3']);
  // Delivery-challan no + date for B2B orders (challan amount is the earnest / ADV RECEIVED).
  var cChalNo=colOf(['CHALLAN NO','CHALLAN NO.','DELIVERY CHALLAN NO','CHALLAN NUMBER']);
  var cChalDate=colOf(['CHALLAN DATE','DELIVERY CHALLAN DATE']);
  // Finance-scheme reimbursement + installation happy code (order-level).
  var cGReimb  = colOf(['GODREJ REIMBURSEMENT','REIMBURSEMENT FROM GODREJ']);
  var cGReimbDt= colOf(['GODREJ REIMBURSEMENT DATE','REIMBURSEMENT FROM GODREJ DATE']);
  // Pine Labs card detail(s) + Bajaj Finance EMI — stored as one JSON blob column.
  var cFinJson = colOf(['FINANCE PAYMENT DATA','FINANCE SCHEME DATA','PAYMENT DETAILS JSON']);
  var cHappy   = colOf(['HAPPY CODE','INSTALLATION HAPPY CODE','ORDER HAPPY CODE']);
  var cHappyDt = colOf(['HAPPY CODE DATE','INSTALLATION HAPPY CODE DATE']);
  var cClosedDt= colOf(CLOSED_DATE_H);
  // Complimentary gift(s) given with the order — JSON array of { item, qty, price }.
  var cGifts   = colOf(['GIFTS GIVEN','GIFT ITEMS','GIFTS']);
  var cTime    = colOf(CRM_H.TIME);
  // Per-item columns
  var cICode = colOf(['ITEM CODE','CODE']);
  var cIName = colOf(['PRODUCT NAME']);
  var cICat  = colOf(['CATEGORY']);
  var cIType = colOf(['CATEGORY TYPE']);
  var cIMrp  = colOf(['MRP/UNIT(AS PER PRICE LIST )','MRP/UNIT(AS PER PRICE LIST)','MRP/UNIT','MRP']);
  var cICpl  = colOf(['CPL']);
  var cIQty  = colOf(['QTY']);
  var cIDisc = colOf(['ITEM DISCOUNT %','PER ITEM DISCOUNT %','ITEM DISC %']);
  var cISchm = colOf(['DISC ALLOWED']);
  var cIWh   = colOf(['WAREHOUSE','DELIVERY WAREHOUSE','ITEM WAREHOUSE']);
  // 4S warehouse sub-category (GD1 / GD2 / SHOWROOM) — only set on 4S lines.
  var cIWhSub= colOf(['WAREHOUSE SUB','WAREHOUSE SUBCATEGORY','WH SUB']);
  var cIUpm  = colOf(['UPMODS TYPE','UPMODS CATEGORY']);
  // After-sales service / issue tracking (order-level).
  var cSvcFlag  = colOf(['SERVICE FLAG','SERVICE REQUIRED','HAS SERVICE REQUEST']);
  var cSvcReqNo = colOf(['SERVICE REQUEST NO','SERVICE REQ NO']);
  var cSvcHappy = colOf(['SERVICE HAPPY CODE','SERVICE RESOLUTION HAPPY CODE']);
  var cSvcIssue = colOf(['SERVICE ISSUE','ISSUE DESCRIPTION','SERVICE ISSUE DESCRIPTION']);
  var cSvcRaised= colOf(['SERVICE RAISED DATE','ISSUE RAISED DATE','SERVICE REQUEST DATE']);
  var cSvcOwner = colOf(['SERVICE ASSIGNEE','SERVICE OWNER','SERVICE HANDLED BY']);
  var cSvcReslv = colOf(['SERVICE RESOLVED DATE','SERVICE RESOLUTION DATE']);
  var cSvcStat  = colOf(['SERVICE STATUS','SERVICE REQUEST STATUS']);
  var cSvcRem   = colOf(['SERVICE REMARKS DATA','SERVICE REMARKS']);
  // Cancelled items + linked (exchange) orders.
  var cXStat = colOf(XCH_H.STATUS), cXQty = colOf(XCH_H.QTY), cXOn = colOf(XCH_H.ON);
  var cXRem  = colOf(XCH_H.REMARK), cXRso = colOf(XCH_H.RSO), cXNso = colOf(XCH_H.NSO);
  var cXOldN = colOf(XCH_H.OLD_NO), cXOldI = colOf(XCH_H.OLD_INT), cXCred = colOf(XCH_H.CREDIT);

  var lastRow = sh.getLastRow();
  var data    = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, ncol).getValues() : [];
  // What the sheet SHOWS in the Order Time column (see _timeCellStr).
  var timeDisp = [];
  if (cTime >= 0 && lastRow >= 2) { try { timeDisp = sh.getRange(2, cTime + 1, lastRow - 1, 1).getDisplayValues(); } catch (e) { timeDisp = []; } }

  function cell(r, ci) { return ci >= 0 ? r[ci] : ''; }
  function sval(r, ci) { return String(cell(r, ci) || '').trim(); }
  // Date-typed cells (Planned Dly, Follow-up, DOB, Anniversary, receipt dates)
  // round-trip through Sheets as real Date values — writing the string
  // "2026-07-20" makes Sheets store an actual date. Stringifying that gives
  // "Sat Jul 20 2026 …", which the app's <input type="date"> fields can't show,
  // so the value looks lost on reopen. Format Dates back to yyyy-MM-dd; pass
  // plain strings through untouched.
  var _tz = (function () {
    try { return sh.getParent().getSpreadsheetTimeZone() || Session.getScriptTimeZone(); }
    catch (e) { return Session.getScriptTimeZone(); }
  })();
  function dstr(r, ci) {
    var v = cell(r, ci);
    if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, _tz, 'yyyy-MM-dd');
    return String(v || '').trim();
  }

  // Everyone sees every salesperson's orders (filtering happens client-side).
  var cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 365);

  var map = {}, keys = [];
  for (var i = 0; i < data.length; i++) {
    var r  = data[i];
    var no = sval(r, cOrderNo);
    var ph = sval(r, cPhone);
    if (!no && !ph) continue;
    var key = no + '|' + ph;
    if (!map[key]) {
      // Order discount: a legacy "40%" cell may have been stored as 0.40 — scale
      // any 0<x<1 fraction back to a whole-number percent.
      var odNum = parseFloat(sval(r, cOrdDisc).replace('%', '')) || 0;
      if (odNum > 0 && odNum < 1) odNum = odNum * 100;
      var disc = odNum ? String(odNum) : '';
      map[key] = {
        no: no,
        internalNo: cIntNo >= 0 ? Number(r[cIntNo]) || 0 : 0,
        wons: [],
        customer: sval(r, cCust),
        phone: ph,
        alt: sval(r, cAlt),
        email: sval(r, cEmail),
        gstNumber: sval(r, cGst),
        billing: sval(r, cBill),
        delivery: sval(r, cDelv),
        pincode: sval(r, cPincode),
        billingPincode: sval(r, cBillPin),
        floor: sval(r, cFloor),
        landmark: sval(r, cLandmk),
        liftAvailable: sval(r, cLiftAv),
        contactPersonName: sval(r, cCPName),
        // liftTypes / wardrobes / rooms are attached after this literal (below).
        contactNumber: sval(r, cCPNum),
        contactRemark: sval(r, cCPRem),
        dob: dstr(r, cDob),
        anniversary: dstr(r, cAnniv),
        awareness: sval(r, cAware),
        purchasePattern: sval(r, cPatt) ? sval(r, cPatt).split(/\s*,\s*/).filter(String) : [],
        purchasingFor: sval(r, cPurpose),
        sofaWidth: sval(r, cSofaW), sofaHeight: sval(r, cSofaH), sofaDepth: sval(r, cSofaD),
        wardrobeLength: sval(r, cWardL), wardrobeWidth: sval(r, cWardW), wardrobeHeight: sval(r, cWardH),
        staircaseWidth: sval(r, cStairW), landingLength: sval(r, cLandL), landingWidth: sval(r, cLandW), landingDepth: sval(r, cLandD),
        entryDoorWidth: sval(r, cDoorW), entryDoorHeight: sval(r, cDoorH),
        plannedDly: dstr(r, cPlanned),
        installNote: sval(r, cInstr),
        orderFormReceiptNo: sval(r, cOFRcpt),
        slNo: sval(r, cSiNo),
        manualOrder: /^(yes|true|1)$/i.test(sval(r, cManual)),
        // '', 'draft' or 'submitted' — the order's edit-lock lifecycle.
        orderStatus: sval(r, cOrdStage).toLowerCase(),
        orderDiscount: disc,
        paymentMode: sval(r, cPay),
        earnest: cAdv >= 0 ? Number(r[cAdv]) || 0 : 0,
        // Finance-scheme (Bajaj / Pine Labs EMI) Godrej reimbursement + installation happy code.
        godrejReimbursement: cGReimb >= 0 ? Number(r[cGReimb]) || 0 : 0,
        godrejReimbursementDate: dstr(r, cGReimbDt),
        // Pine Labs card detail(s) + Bajaj Finance EMI (parsed from the JSON blob).
        pineLabsCards: (function () { if (cFinJson < 0) return []; try { var d = JSON.parse(sval(r, cFinJson) || '{}'); return Array.isArray(d.pineLabsCards) ? d.pineLabsCards : []; } catch (e) { return []; } })(),
        bajajEmi: (function () { if (cFinJson < 0) return ''; try { var d = JSON.parse(sval(r, cFinJson) || '{}'); return d.bajajEmi || ''; } catch (e) { return ''; } })(),
        happyCode: sval(r, cHappy),
        happyCodeDate: dstr(r, cHappyDt),
        orderClosedDate: dstr(r, cClosedDt),
        // Complimentary gift(s) given with the order (parsed from the JSON blob).
        gifts: (function () {
          if (cGifts < 0) return [];
          var raw = sval(r, cGifts);
          if (!raw) return [];
          try { var a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
        })(),
        followUp: dstr(r, cFollow),
        salesExec: sval(r, cSales),
        orderType: sval(r, cOrdType) || 'B2C',
        marriageBooking: /^(yes|true|y|1)$/i.test(sval(r, cMarriage)),
        poRef: sval(r, cPoRef),
        deliveryStatus: sval(r, cDelvSt) || 'Pending',
        deliveredItems: (function () {
          if (cDelItems < 0) return [];
          var raw = sval(r, cDelItems);
          if (!raw) return [];
          try { var a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
        })(),
        moneyReceipts: [
          { no: sval(r, cMr1n), date: dstr(r, cMr1d) },
          { no: sval(r, cMr2n), date: dstr(r, cMr2d), amt: cMr2a >= 0 ? Number(r[cMr2a]) || 0 : 0 },
          { no: sval(r, cMr3n), date: dstr(r, cMr3d), amt: cMr3a >= 0 ? Number(r[cMr3a]) || 0 : 0 },
        ],
        // Delivery challan (B2B orders) — the amount is the earnest / ADV RECEIVED.
        challanNo: sval(r, cChalNo),
        challanDate: dstr(r, cChalDate),
        date: sval(r, cDate),
        // Time of sale — "hh:mm AM/PM" in IST (GMT+5:30), see _timeCellStr.
        time: _timeCellStr(cell(r, cTime), (timeDisp[i] || [])[0]),
        // After-sales service / issue tracking.
        serviceFlag: /^(yes|true|1)$/i.test(sval(r, cSvcFlag)),
        serviceReqNo: sval(r, cSvcReqNo),
        serviceHappyCode: sval(r, cSvcHappy),
        serviceIssue: sval(r, cSvcIssue),
        serviceRaisedDate: dstr(r, cSvcRaised),
        serviceAssignee: sval(r, cSvcOwner),
        serviceResolvedDate: dstr(r, cSvcReslv),
        serviceStatus: sval(r, cSvcStat),
        serviceRemarks: (function () {
          if (cSvcRem < 0) return [];
          var raw = sval(r, cSvcRem);
          if (!raw) return [];
          try { var a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
        })(),
        // Cancelled items (kept apart from the live items) + the linked old order.
        cancelledItems: [],
        cancelRemark: sval(r, cXRem),
        rsoNo: sval(r, cXRso),
        nsoNo: sval(r, cXNso),
        exchangeOfNo: sval(r, cXOldN),
        exchangeOfInt: Number(cell(r, cXOldI)) || '',
        exchangeCredit: Number(cell(r, cXCred)) || 0,
        amt: 0,
        items: [],
        _row: i,
      };
      map[key].receiptNo = map[key].moneyReceipts[0].no;
      // Multi-block measurements + lift types. Prefer the JSON blob (exact
      // round-trip); otherwise migrate the legacy single-block scalar columns.
      var meas = {};
      if (cMeasJson >= 0) { try { var rawM = sval(r, cMeasJson); if (rawM) meas = JSON.parse(rawM); } catch (e) { meas = {}; } }
      map[key].liftTypes = Array.isArray(meas.liftTypes) ? meas.liftTypes
        : (sval(r, cLiftTy) ? sval(r, cLiftTy).split(/\s*,\s*/).filter(String) : []);
      map[key].rooms = Array.isArray(meas.rooms) ? meas.rooms : [];
      if (Array.isArray(meas.wardrobes) && meas.wardrobes.length) {
        map[key].wardrobes = meas.wardrobes;
      } else {
        var mw = { name:'', length: sval(r, cWardL), width: sval(r, cWardW), height: sval(r, cWardH) };
        map[key].wardrobes = (mw.length || mw.width || mw.height) ? [mw] : [];
      }
      // Staircase is order-level (sofa-only, no-lift): staircase width + landing
      // area L/W/D. Prefer the JSON blob.
      if (meas.staircase && typeof meas.staircase === 'object') {
        map[key].staircaseWidth = meas.staircase.width || map[key].staircaseWidth || '';
        map[key].landingLength = meas.staircase.landingLength || map[key].landingLength || '';
        map[key].landingWidth = meas.staircase.landingWidth || map[key].landingWidth || '';
        map[key].landingDepth = meas.staircase.landingDepth || map[key].landingDepth || '';
      }
      // Sofa + entry-door sizes: the scalar columns win; the blob fills any gap.
      if (meas.sofa && typeof meas.sofa === 'object') {
        map[key].sofaWidth  = map[key].sofaWidth  || String(meas.sofa.width  || '');
        map[key].sofaHeight = map[key].sofaHeight || String(meas.sofa.height || '');
        map[key].sofaDepth  = map[key].sofaDepth  || String(meas.sofa.depth  || '');
      }
      if (meas.entryDoor && typeof meas.entryDoor === 'object') {
        map[key].entryDoorWidth  = map[key].entryDoorWidth  || String(meas.entryDoor.width  || '');
        map[key].entryDoorHeight = map[key].entryDoorHeight || String(meas.entryDoor.height || '');
      }
      keys.push(key);
    }
    var m = map[key];
    m.amt += cAmt >= 0 ? (Number(r[cAmt]) || 0) : 0;
    m._row = i;

    // A cancelled line never drives the order's own WON / delivery status.
    var isCxl  = _isCancelledRow(r, cXStat);
    var rowWon = sval(r, cWon);
    if (rowWon && !isCxl && m.wons.indexOf(rowWon) === -1) m.wons.push(rowWon);
    var rowDelv = sval(r, cDelvSt);
    if (rowDelv && !isCxl) m.deliveryStatus = rowDelv;

    // Reconstruct this line's item (in sheet order).
    var qty  = isCxl ? (Number(cell(r, cXQty)) || 0) : (cIQty >= 0 ? Number(r[cIQty]) || 0 : 0);
    var mrp  = cIMrp >= 0 ? Number(r[cIMrp]) || 0 : 0;
    var discPct = parseFloat(sval(r, cIDisc).replace('%', '')) || 0;
    if (discPct > 0 && discPct < 1) discPct = discPct * 100;   // legacy "40%" stored as 0.40
    var unitPrice = mrp * (1 - discPct / 100);   // exact — rounded only after GST is added
    var schemeStr = sval(r, cISchm);
    var otherMatch = schemeStr.match(/Other\s*:?\s*([^,]*)/i);
    (isCxl ? m.cancelledItems : m.items).push({
      cancelledOn: isCxl ? dstr(r, cXOn) : undefined,
      code: sval(r, cICode),
      name: sval(r, cIName),
      cat: sval(r, cICat),
      item: sval(r, cIType),
      qty: qty,
      mrp: mrp,
      cpl: cICpl >= 0 ? Number(r[cICpl]) || 0 : 0,
      disc: discPct ? String(discPct) : '',
      unitPrice: unitPrice,
      total: unitPrice * qty,
      ageing: /ageing/i.test(schemeStr),
      sweetner: /sweetner/i.test(schemeStr),
      other: /other/i.test(schemeStr),
      schemeCode: otherMatch ? (otherMatch[1] || '').trim() : '',
      won: rowWon,
      // Chosen delivery warehouse (KB / 34S) captured at booking, printed on the
      // sales copy. Preserved across reopen so the PDF stays correct.
      whTag: sval(r, cIWh),
      // 4S warehouse sub-category (GD1 / GD2 / SHOWROOM); blank for non-4S lines.
      whSub: cIWhSub >= 0 ? sval(r, cIWhSub) : '',
      // Upmods furniture type picked on the order form.
      upmodsType: cIUpm >= 0 ? sval(r, cIUpm) : '',
    });
  }

  var orders = keys.map(function(k){ return map[k]; })
    .filter(function(m){
      var dt = _parseCrmDate(m.date);
      if (dt && dt < cutoff) return false;
      return true;
    })
    .sort(function(a,b){ return b._row - a._row; })
    .map(function(m){
      var won = m.wons.join(', ');
      // FREE STOCK orders are also Completed once delivered at the godown.
      var completed = /installation done/i.test(m.deliveryStatus || '') ||
        (String(m.orderType || '').trim().toUpperCase() === 'FREE STOCK' && /^delivery at godown/i.test(String(m.deliveryStatus || '').trim()));
      // A saved-but-not-yet-submitted order surfaces as a 'draft' on the
      // dashboard; a WON makes it 'billed', installation makes it 'completed'.
      var status = completed ? 'completed'
                 : (won ? 'billed'
                 : (m.orderStatus === 'draft' ? 'draft' : 'pending-won'));
      m.won = won;
      delete m.wons; delete m._row;
      m.status = status;
      return m;
    });

  // linkedOrders tells the app this backend can store cancelled items / linked
  // orders; without it the app refuses to cancel (an older backend would lose them).
  return { ok: true, orders: orders, linkedOrders: true };
}

// ─── MIS_DAILY (Godrej committed-stock feed) ─────────────────────────────────
// Reads the "MIS_Daily" tab in the OPS sheet — the Godrej MIS export that the CRM
// dashboard imports from the daily Godrej e-mail. One row per SO position; keyed
// by SO_NO (= the order's WON). The app cross-references this by WON to tell the
// sales team which ordered items Godrej has COMMITTED (SO_COMMITTED_QTY > 0), so
// they can plan the delivery, and to surface the MIS delivery date.
function handleMisData() {
  var ss = _openOPS();
  if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };

  var allSheets = ss.getSheets();
  var sheetNames = allSheets.map(function (s) { return s.getName(); });
  var norm = function (s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); };

  // Locate the MIS tab robustly:
  //  1) exact name, 2) normalised-name match (case / spaces / underscores),
  //  3) by column signature — the tab whose header carries SO_NO + SO_COMMITTED_QTY
  //     (finds it even if the tab is renamed).
  var sh = ss.getSheetByName(MIS_TAB_NAME);
  var how = 'exact';
  if (!sh) {
    var want = norm(MIS_TAB_NAME);
    for (var i = 0; i < allSheets.length; i++) {
      if (norm(sheetNames[i]) === want || norm(sheetNames[i]) === 'MISDAILY') { sh = allSheets[i]; how = 'normalised'; break; }
    }
  }
  if (!sh) {
    for (var j = 0; j < allSheets.length; j++) {
      var s2 = allSheets[j];
      if (s2.getLastRow() < 1 || s2.getLastColumn() < 1) continue;
      var h2 = s2.getRange(1, 1, 1, s2.getLastColumn()).getValues()[0].map(norm);
      var hasSo = h2.indexOf('SALESORDERNO') >= 0 || h2.indexOf('SONO') >= 0;
      var hasCommit = h2.indexOf('SALESORDERCOMMITTEDQTY') >= 0 || h2.indexOf('SOCOMMITTEDQTY') >= 0;
      if (hasSo && hasCommit) { sh = s2; how = 'by-columns'; break; }
    }
  }
  if (!sh) {
    return { ok: true, mis: {}, count: 0, misUpdateUrl: CRM_MIS_UPDATE_URL,
             diag: { tabUsed: '', tabMatch: 'not-found', sheetsAvailable: sheetNames, rows: 0, soDetected: false, committedColDetected: false } };
  }

  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2) {
    return { ok: true, mis: {}, count: 0, misUpdateUrl: CRM_MIS_UPDATE_URL,
             diag: { tabUsed: sh.getName(), tabMatch: how, sheetsAvailable: sheetNames, rows: 0, soDetected: false, committedColDetected: false } };
  }

  var values = sh.getRange(1, 1, lastRow, lastCol).getValues();
  var header = values[0].map(function (h) { return String(h || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  function col(names) {
    for (var i = 0; i < names.length; i++) {
      var k = String(names[i]).toUpperCase().replace(/[^A-Z0-9]/g, '');
      var idx = header.indexOf(k);
      if (idx >= 0) return idx;
    }
    return -1;
  }
  // Column lookups match by name after stripping case / spaces / punctuation, so
  // "Sales Order No." and "SALES_ORDER_NO" both resolve. The friendly MIS headers
  // ("Sales Order No.", "Sales Order Qty", "Sales Order Committed Qty") are listed
  // first, with the legacy SO_* export names kept as fallbacks.
  var cSo       = col(['Sales Order No.', 'Sales Order No', 'SALES ORDER NUMBER', 'SO_NO', 'SONO', 'WON', 'WON NO']);
  var cPos      = col(['Sales Order Position', 'SO Position', 'SO_POSITION', 'POSITION']);
  var cCode     = col(['Item Code', 'Material Code', 'Material', 'ITEM_CODE', 'ITEMCODE']);
  var cDesc     = col(['Item Description', 'Material Description', 'Product Name', 'ITEM_DESCRIPTION', 'DESCRIPTION']);
  var cQty      = col(['Sales Order Qty', 'SO Qty', 'SO_QTY', 'SOQTY', 'QTY']);
  var cCommQty  = col(['Sales Order Committed Qty', 'SO Committed Qty', 'Committed Qty', 'SO_COMMITTED_QTY', 'SOCOMMITTEDQTY']);
  var cCommDate = col(['Invoice Commitment Date', 'Inv Commitment Date', 'Commitment Date', 'INV_COMMITMENT_DATE', 'COMMITMENTDATE']);
  var cDelDate  = col(['Delivery Date', 'Customer Delivery Date', 'DELIVERY_DATE', 'DELIVERYDATE', '_DEL_DATE_STR']);
  var cSales    = col(['Sales Executive', 'Sales Person', 'SALES_EXECUTIVE', 'SALESEXEC']);
  var cCust     = col(['Customer Name', 'Customer', 'CUSTOMER_NAME', 'CUSTOMERNAME']);
  var cStatus   = col(['Delivery Status', 'DELIVERY_STATUS', 'DELIVERYSTATUS']);

  var tz = (function () {
    try { return sh.getParent().getSpreadsheetTimeZone() || Session.getScriptTimeZone(); }
    catch (e) { return Session.getScriptTimeZone(); }
  })();
  // Normalise dates to yyyy-MM-dd. Handles real Date cells, dd-mm-yyyy, dd-MMM-yyyy
  // and yyyy-mm-dd strings (all appear in the MIS export).
  function dnorm(v) {
    if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'yyyy-MM-dd');
    var s = String(v || '').trim();
    if (!s) return '';
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);            // yyyy-mm-dd[ hh:mm:ss]
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);           // dd-mm-yyyy
    if (m) return m[3] + '-' + _pad2(m[2]) + '-' + _pad2(m[1]);
    var mon = { JAN:'01',FEB:'02',MAR:'03',APR:'04',MAY:'05',JUN:'06',JUL:'07',AUG:'08',SEP:'09',OCT:'10',NOV:'11',DEC:'12' };
    m = s.match(/^(\d{1,2})-([A-Za-z]{3})[A-Za-z]*-(\d{4})$/); // dd-MMM-yyyy
    if (m) { var mm = mon[m[2].toUpperCase()]; if (mm) return m[3] + '-' + mm + '-' + _pad2(m[1]); }
    return s;
  }

  var mis = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var so = String(cSo >= 0 ? row[cSo] : '').trim().toUpperCase();
    if (!so) continue;
    if (!mis[so]) {
      mis[so] = { so: so, customer: '', salesExec: '', deliveryDate: '', commitDate: '',
                  deliveryStatus: '', totalQty: 0, committedQty: 0, items: [] };
    }
    var m = mis[so];
    var qty = Number(cQty >= 0 ? row[cQty] : 0) || 0;
    var cq  = Number(cCommQty >= 0 ? row[cCommQty] : 0) || 0;
    m.totalQty += qty;
    m.committedQty += cq;
    if (!m.customer  && cCust  >= 0) m.customer  = String(row[cCust]  || '').trim();
    if (!m.salesExec && cSales >= 0) m.salesExec = String(row[cSales] || '').trim();
    var dd = cDelDate >= 0 ? dnorm(row[cDelDate]) : '';
    if (dd && !m.deliveryDate) m.deliveryDate = dd;
    var cd = cCommDate >= 0 ? dnorm(row[cCommDate]) : '';
    if (cd) m.commitDate = cd;
    if (cStatus >= 0 && String(row[cStatus] || '').trim()) m.deliveryStatus = String(row[cStatus]).trim();
    m.items.push({
      pos:  cPos  >= 0 ? String(row[cPos]  || '').trim() : '',
      code: cCode >= 0 ? String(row[cCode] || '').trim() : '',
      desc: cDesc >= 0 ? String(row[cDesc] || '').trim() : '',
      qty: qty, committedQty: cq,
    });
  }

  var out = {}, keys = Object.keys(mis), fullyCommitted = 0;
  keys.forEach(function (k) {
    var m = mis[k];
    m.anyCommitted = m.committedQty > 0;
    // "Committed" for the order = every ordered qty is committed (SO_QTY == COMMITTED_QTY).
    m.allCommitted = m.totalQty > 0 && m.committedQty >= m.totalQty;
    m.committed = m.allCommitted;   // canonical flag the app keys on
    if (m.allCommitted) fullyCommitted++;
    out[k] = m;
  });
  return {
    ok: true, mis: out, count: keys.length,
    syncedAt: new Date().toISOString(), misUpdateUrl: CRM_MIS_UPDATE_URL,
    diag: {
      tabUsed: sh.getName(), tabMatch: how, sheetsAvailable: sheetNames,
      rows: values.length - 1, soDetected: cSo >= 0, committedColDetected: cCommQty >= 0,
      fullyCommittedSOs: fullyCommitted,
    },
  };
}

function _pad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

// ─── CRM SHEET HELPERS ───────────────────────────────────────────────────────
// The CRM tab "B2C FRANCHISE APP ORDER DETAILS 26-27" is the ONE source of
// truth: the app writes orders here (one row per item), reads history from
// here, and updates the WON here. Everything is matched to columns BY HEADER
// NAME (column order does not matter); missing columns are simply skipped.
function _crmKey(h) { return String(h || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function _openCRMSheet() {
  var ss = SpreadsheetApp.openById(CRM_SHEET_ID);   // throws if it cannot open
  var sh = ss.getSheetByName(CRM_TAB_NAME);
  if (!sh) { var shts = ss.getSheets(); sh = shts.length ? shts[0] : null; }
  if (!sh) throw new Error('CRM tab not found: ' + CRM_TAB_NAME);
  return sh;
}

// Reads the header row and returns { header, colOf } for by-name lookups.
function _crmCols(sh) {
  var lastCol = Math.max(1, sh.getLastColumn());
  var header  = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var idx = {};
  for (var c = 0; c < header.length; c++) {
    var key = _crmKey(header[c]);
    if (key && idx[key] === undefined) idx[key] = c;
  }
  function colOf(cands) {
    for (var k = 0; k < cands.length; k++) {
      var ci = idx[_crmKey(cands[k])];
      if (ci !== undefined) return ci;
    }
    return -1;
  }
  return { header: header, colOf: colOf };
}

// Header aliases for the columns used to identify / group an order.
var CRM_H = {
  ORDER_NO: ['ORDER NO', 'ORDER NO.'],
  PHONE:    ['CONTACT NUMBER', 'PHONE', 'CONTACT NO'],
  INT_NO:   ['INTERNAL ODER NO', 'INTERNAL ORDER NO'],
  // Client-generated idempotency key. Sent by the app with every save (and every
  // retry / re-send). Matching on it makes a repeated save update the SAME order
  // instead of booking a duplicate — the guard against double-clicks and lost-response
  // network retries creating multiple orders for one booking.
  CLIENT_ID: ['CLIENT ORDER ID', 'CLIENT ID', 'IDEMPOTENCY KEY'],
  // WON and Godrej SO No are the same thing — the WON lands in the GODREJ SO NO column.
  WON:      ['WON', 'WON NO', 'WON NO.', 'WON NUMBER', 'GODREJ SO NO', 'GODREJ SO NO.', 'GODREJ SO NUMBER'],
  DATE:     ['ORDER DATE'],
  // Time of the sale (hh:mm AM/PM, IST) — stamped once when the order is first
  // booked and kept unchanged on every later edit.
  TIME:     ['ORDER TIME', 'BOOKING TIME', 'SALE TIME'],
  CUSTOMER: ['CUSTOMER NAME'],
  SALES:    ['SALES PERSON'],
  AMOUNT:   ['ORDER AMOUNT (WITH TAX AND AFTER DISC )', 'ORDER AMOUNT (WITH TAX AND AFTER DISC)'],
  DELIVERY: ['DELIVERY REMARKS(DELIVERED/PENDING)', 'DELIVERY REMARKS', 'DELIVERY STATUS'],
};

// Every column the app writes to the CRM tab, as [canonical, ...aliases] groups.
// _ensureCrmColumns() appends the canonical name for any group whose columns are
// all absent, so no field captured in the app is ever dropped on save. This
// MUST stay in sync with the put() calls in _buildOrderRows.
var CRM_APP_COLUMNS = [
  ['SL NO.', 'SL NO'],
  ['INTERNAL ODER NO', 'INTERNAL ORDER NO'],
  // Idempotency key from the app (see CRM_H.CLIENT_ID) — dedupes retried/double saves.
  ['CLIENT ORDER ID', 'CLIENT ID', 'IDEMPOTENCY KEY'],
  ['ORDER DATE'],
  ['ORDER TIME', 'BOOKING TIME', 'SALE TIME'],
  ['ORDER NO', 'ORDER NO.'],
  ['GODREJ SO NO', 'GODREJ SO NO.', 'GODREJ SO NUMBER', 'WON', 'WON NO', 'WON NUMBER'],
  ['ITEM CODE', 'CODE'],
  ['CUSTOMER NAME'],
  ['CONTACT NUMBER', 'PHONE', 'CONTACT NO'],
  ['EMAIL ADDRESS'],
  ['CATEGORY'],
  ['PRODUCT NAME'],
  ['CATEGORY TYPE'],
  ['MRP/UNIT(AS PER PRICE LIST )', 'MRP/UNIT(AS PER PRICE LIST)', 'MRP/UNIT'],
  ['MRP'],
  ['CPL'],
  ['ORDER UNIT PRICE=(AFTER DISC + TAX)', 'ORDER UNIT PRICE'],
  ['QTY'],
  ['GROSS ORDER VALUE(MRP)'],
  ['ORDER AMOUNT (WITH TAX AND AFTER DISC )', 'ORDER AMOUNT (WITH TAX AND AFTER DISC)'],
  ['DISC ALLOWED'],
  ['DISCOUNT GIVEN'],
  ['CROSS CHECK GROSS AMT (Order Value Without Tax)', 'CROSS CHECK GROSS AMT'],
  ['CUSTOMER DELIVERY DATE (TO BE)'],
  ['SALES PERSON'],
  ['ADV RECEIVED'],
  ['REFERENCE ORDER NO.', 'REFERENCE ORDER NO'],
  ['DELIVERY REMARKS(DELIVERED/PENDING)', 'DELIVERY REMARKS'],
  ['POSTED BY'],
  ['PINELAB / BAJAJ', 'PINELAB/BAJAJ'],
  ['DATE OF BIRTH', 'DOB'],
  ['MARRIAGE ANNIVERSARY', 'MARRIAGE ANNIVERSARY DATE', 'ANNIVERSARY'],
  ['HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM?', 'HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM', 'SOURCE OF AWARENESS'],
  ['PURCHASE PATTERN'],
  ['PURCHASING FOR', 'PURCHASING FOR:'],
  ['SOFA WIDTH'], ['SOFA HEIGHT'], ['SOFA DEPTH'],
  ['WARDROBE LENGTH'], ['WARDROBE WIDTH'], ['WARDROBE HEIGHT'],
  ['STAIRCASE WIDTH', 'STAIR CASE WIDTH'],
  ['LANDING AREA LENGTH', 'LANDING LENGTH'],
  ['LANDING AREA WIDTH', 'LANDING WIDTH'],
  ['LANDING AREA DEPTH', 'LANDING DEPTH'],
  ['CUSTOMER HOUSE ENTRY DOOR WIDTH', 'ENTRY DOOR WIDTH'],
  ['CUSTOMER HOUSE ENTRY DOOR HEIGHT', 'ENTRY DOOR HEIGHT'],
  // Multi-block measurements: lift type(s), per-furniture & per-room summaries,
  // and the JSON blob that round-trips wardrobes[] / rooms[] exactly on reopen.
  ['LIFT TYPE', 'LIFT TYPES'],
  ['MODULAR FURNITURE MEASUREMENTS', 'MODULAR MEASUREMENTS'],
  ['ROOM MEASUREMENTS', 'ROOMS MEASUREMENTS'],
  ['SITE MEASUREMENTS DATA', 'MEASUREMENTS DATA', 'MEASUREMENTS JSON'],
  ['ORDER TYPE', 'B2C/B2B', 'ORDER CATEGORY'],
  // Marriage booking flag (YES / blank) — a wedding order is never charged the
  // 4S Premier League "MIS committed, not closed" minus point.
  ['MARRIAGE BOOKING', 'MARRIAGE ORDER', 'WEDDING BOOKING'],
  ['LEAD SOURCE'],
  ['CUSTOMER GST NO', 'CUSTOMER GSTIN', 'GST NO', 'GSTIN'],
  ['ALT PHONE', 'ALTERNATE PHONE', 'ALT CONTACT NUMBER', 'ALTERNATE CONTACT NUMBER'],
  ['BILLING ADDRESS'],
  ['DELIVERY ADDRESS'],
  ['PINCODE', 'PIN CODE', 'DELIVERY PINCODE', 'DELIVERY PIN CODE'],
  ['FLOOR'],
  ['LANDMARK'],
  ['LIFT AVAILABLE', 'LIFT AVAILABLE?'],
  ['CONTACT PERSON NAME', 'CONTACT PERSON'],
  ['CONTACT PERSON NUMBER', 'CONTACT PERSON CONTACT NUMBER'],
  ['CONTACT REMARK', 'CONTACT REMARKS'],
  ['ORDER DISCOUNT %', 'ADDITIONAL ORDER DISCOUNT %', 'ORDER DISCOUNT'],
  ['ITEM DISCOUNT %', 'PER ITEM DISCOUNT %', 'ITEM DISC %'],
  ['PAYMENT MODE'],
  ['FOLLOW-UP DATE', 'FOLLOW UP DATE', 'FOLLOWUP DATE'],
  ['SPECIFIC INSTRUCTION', 'INSTALLATION NOTE', 'INSTALL NOTE'],
  ['MONEY RECEIPT NO 1', 'MONEY RECEIPT NO', 'RECEIPT NO', 'RECEIPT NO.', 'RECEIPT NO & DATE'],
  ['MONEY RECEIPT DATE 1', 'MONEY RECEIPT DATE', 'RECEIPT DATE'],
  ['MONEY RECEIPT NO 2'],
  ['MONEY RECEIPT DATE 2'],
  ['MONEY RECEIPT AMT 2', 'MONEY RECEIPT AMOUNT 2'],
  ['MONEY RECEIPT NO 3'],
  ['MONEY RECEIPT DATE 3'],
  ['MONEY RECEIPT AMT 3', 'MONEY RECEIPT AMOUNT 3'],
  // Finance-scheme (Bajaj Finance / Pine Labs EMI) bookings: the financier funds the
  // booking (its amount is the ADV RECEIVED, its name is Money Receipt No 1) and Godrej
  // reimburses the rest. Together they equal the order value (total paid by customer).
  ['GODREJ REIMBURSEMENT', 'REIMBURSEMENT FROM GODREJ'],
  ['GODREJ REIMBURSEMENT DATE', 'REIMBURSEMENT FROM GODREJ DATE'],
  // Finance-scheme payment detail as one JSON blob: the Pine Labs card block(s)
  // (payee, EMI tenure, card name, per-card amount & reimbursement) and the Bajaj
  // Finance EMI. Without this column the whole Pine Labs section is silently
  // dropped on save (colOf returns -1), so it MUST be ensured on the sheet.
  ['FINANCE PAYMENT DATA', 'FINANCE SCHEME DATA', 'PAYMENT DETAILS JSON'],
  // Installation Happy Code — required to move an order's delivery status to
  // "Installation Done" (the code the customer shares once installation is complete).
  ['HAPPY CODE', 'INSTALLATION HAPPY CODE', 'ORDER HAPPY CODE'],
  // Date the Happy Code was recorded (order marked Installation Done). Used to
  // credit the salesperson's automatic "happy calling" point in the league week
  // when the happy call happened.
  ['HAPPY CODE DATE', 'INSTALLATION HAPPY CODE DATE'],
  // Day the order was closed (Installation Done, or Delivered for a pure-4S order).
  // Stamped here, never by the app; the league's Blue Cap counts an order in the
  // month of this date.
  ['ORDER CLOSED DATE'],
  ['DELIVERY STATUS'],
  // Partial-delivery tracking — JSON array of the item signatures that have been
  // delivered when the delivery status is "Partial Delivery"; the rest are Pending.
  ['DELIVERED ITEMS DATA', 'DELIVERED ITEMS'],
  ['ORDER FORM RECEIPT NO', 'ORDER FORM RECEIPT NO.', 'ORDER FORM RECEIPT'],
  ['SI NO', 'SI NO.'],
  ['MANUAL ORDER', 'IS MANUAL ORDER', 'MANUAL'],
  // Draft vs Submitted lifecycle. 'DRAFT' while the order is still editable by
  // everyone; 'SUBMITTED' once the order form is finalised and its PDF has been
  // generated — after which the sales team can only touch the WON (Godrej SO No),
  // money receipts (no + date) and the delivery status. Admins always edit all.
  ['ORDER STATUS', 'ORDER STAGE', 'DRAFT/SUBMITTED'],
  // Per-item delivery warehouse chosen for the SALES-copy PDF tag: 'KB' (ZBF11T)
  // or '34S' (ZBF34S). Auto-set for single-warehouse items; picked by the
  // salesperson when the item is stocked in both warehouses.
  ['WAREHOUSE', 'DELIVERY WAREHOUSE', 'ITEM WAREHOUSE'],
  // 4S warehouse sub-category (GD1 / GD2 / SHOWROOM) — only populated on 4S lines.
  ['WAREHOUSE SUB', 'WAREHOUSE SUBCATEGORY', 'WH SUB'],
  // Upmods furniture type picked per line (Bed / Sofa / Dining / Dining Chair /
  // Others) — Upmods spans several categories, so it is never assumed.
  ['UPMODS TYPE', 'UPMODS CATEGORY'],
  // After-sales service / issue tracking (order-level, repeated on every row).
  // SERVICE FLAG = 'Yes' once a service request is raised against an order (e.g. a
  // product found damaged/defective at installation). The rest capture the issue,
  // when it was raised, who is handling it, when it was resolved, and its status.
  ['SERVICE FLAG', 'SERVICE REQUIRED', 'HAS SERVICE REQUEST'],
  // Human-readable service-request number (SR-0001 …) — shared sequence with the
  // manual/paper service requests.
  ['SERVICE REQUEST NO', 'SERVICE REQ NO', 'SR NO'],
  ['SERVICE ISSUE', 'ISSUE DESCRIPTION', 'SERVICE ISSUE DESCRIPTION'],
  ['SERVICE RAISED DATE', 'ISSUE RAISED DATE', 'SERVICE REQUEST DATE'],
  ['SERVICE ASSIGNEE', 'SERVICE OWNER', 'SERVICE HANDLED BY'],
  ['SERVICE RESOLVED DATE', 'SERVICE RESOLUTION DATE'],
  ['SERVICE STATUS', 'SERVICE REQUEST STATUS'],
  // Happy Code required to move a service request to Resolved.
  ['SERVICE HAPPY CODE', 'SERVICE RESOLUTION HAPPY CODE'],
  // Dated remarks timeline for a service request — a JSON array of
  // { date, text, by } entries, appended each time a remark is added, so the
  // full history of updates is preserved (order-level, repeated on every row).
  ['SERVICE REMARKS DATA', 'SERVICE REMARKS'],
  // Complimentary gift(s) given with the order — a JSON array of
  // { item, qty, price } entries (order-level, first row only). Lets the app show
  // the gift again on reopen; the authoritative stock deduction + per-order record
  // live in the "4s Gifts" and "Gifts Given" tabs (see _commitGifts).
  ['GIFTS GIVEN', 'GIFT ITEMS', 'GIFTS'],
  // Cancelled items / linked (exchange) orders — see XCH_H below.
  ['ITEM STATUS'],
  ['CANCELLED QTY'],
  ['CANCELLED VALUE (WITH TAX)'],
  ['CANCELLED ON'],
  ['CANCELLATION REMARK'],
  ['RSO NO', 'RSO NO.'],
  ['NSO NO', 'NSO NO.'],
  ['OLD ORDER NO (LINKED)'],
  ['OLD ORDER INTERNAL NO (LINKED)'],
  ['NEW ORDER NO (LINKED)'],
  ['CREDIT ADJUSTED FROM OLD ORDER'],
];

// ─── CANCELLED ITEMS + LINKED ORDERS ──────────────────────────────────────────
// When a customer drops an item and orders something else instead:
//   • the item's row STAYS on the old order, marked ITEM STATUS = CANCELLED. Its
//     QTY and every value column are 0 (so no report counts it as a sale); the
//     quantity / value that were cancelled sit in their own columns.
//   • the new order carries OLD ORDER NO (LINKED) and the credit adjusted from it;
//     the old order's NEW ORDER NO (LINKED) is kept in step by _syncLinkedOrders.
// Cancelled rows are always written after the order's live rows.
var XCH_H = {
  STATUS: ['ITEM STATUS'],
  QTY:    ['CANCELLED QTY'],
  VALUE:  ['CANCELLED VALUE (WITH TAX)'],
  ON:     ['CANCELLED ON'],
  REMARK: ['CANCELLATION REMARK'],
  RSO:    ['RSO NO', 'RSO NO.'],
  NSO:    ['NSO NO', 'NSO NO.'],
  OLD_NO: ['OLD ORDER NO (LINKED)'],
  OLD_INT:['OLD ORDER INTERNAL NO (LINKED)'],
  NEW_NO: ['NEW ORDER NO (LINKED)'],
  CREDIT: ['CREDIT ADJUSTED FROM OLD ORDER'],
};
function _isCancelledRow(row, cStatus) {
  return cStatus >= 0 && /^cancel/i.test(String(row[cStatus] || '').trim());
}
// Plain-text cell: the apostrophe stops Sheets turning "10/3" into a date, dropping
// leading zeros, or reading a remark that starts with "=" as a formula.
function _txt(v) { v = String(v == null ? '' : v).trim(); return v ? "'" + v : ''; }

// ─── Order closing date ───────────────────────────────────────────────────────
var CLOSED_DATE_H = ['ORDER CLOSED DATE'];
// Mirrors the app's leagueOrderCompleted(): Installation Done, or a pure-4S order Delivered.
function _isClosedStatus(status, allFourS) {
  var s = String(status || '').trim();
  return /installation done/i.test(s) || (!!allFourS && /^delivered/i.test(s));
}
// One-time: orders closed before the ORDER CLOSED DATE column existed and with no
// Happy Code date (pure-4S orders) get the day their status was changed, read from
// the audit log. Orders the log doesn't mention stay blank. Only blank cells are filled.
function _backfillClosedDates(sh) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('ORDER_CLOSED_BACKFILL') === 'done') return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    if (props.getProperty('ORDER_CLOSED_BACKFILL') === 'done') return;
    _ensureCrmColumns(sh);
    var C = _crmCols(sh), colOf = C.colOf;
    var cNo = colOf(CRM_H.ORDER_NO), cSt = colOf(CRM_H.DELIVERY), cCl = colOf(CLOSED_DATE_H);
    var cHd = colOf(['HAPPY CODE DATE', 'INSTALLATION HAPPY CODE DATE']);
    var cWh = colOf(['WAREHOUSE', 'DELIVERY WAREHOUSE', 'ITEM WAREHOUSE']), cX = colOf(XCH_H.STATUS);
    if (cNo < 0 || cSt < 0 || cCl < 0) return;
    var log = sh.getParent().getSheetByName(AUDIT_TAB_NAME);
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var hist = {};                                                    // order no → [[date, status], …] oldest first
    if (log && log.getLastRow() > 1) {
      log.getRange(2, 1, log.getLastRow() - 1, 5).getValues().forEach(function (r) {
        var act = String(r[3] || ''), det = String(r[4] || ''), m = null;
        if (act === 'UPDATE_DELIVERY') m = det.match(/^Delivery: ([^·]+)/);
        else if (act === 'EDIT_ORDER') m = det.match(/Delivery status: [^|]*? → ([^|]+)/);
        if (!m) return;
        var day = (r[0] instanceof Date) ? _fmtDate(r[0], tz, 'yyyy-MM-dd') : String(r[0] || '').slice(0, 10);
        var no = String(r[2] || '').trim();
        if (no && /^\d{4}-\d{2}-\d{2}$/.test(day)) (hist[no] = hist[no] || []).push([day, m[1].trim()]);
      });
    }
    var last = sh.getLastRow();
    var data = last >= 2 ? sh.getRange(2, 1, last - 1, C.header.length).getValues() : [];
    var byNo = {};
    data.forEach(function (r, i) {
      var no = String(r[cNo] || '').trim();
      if (!no || _isCancelledRow(r, cX)) return;
      var e = byNo[no] = byNo[no] || { rows: [], fourS: true, status: String(r[cSt] || ''), dated: false };
      e.rows.push(i + 2);
      if (!(cWh >= 0 && _isFourS(r[cWh]))) e.fourS = false;
      if (r[cCl] || (cHd >= 0 && r[cHd])) e.dated = true;
    });
    Object.keys(byNo).forEach(function (no) {
      var e = byNo[no];
      if (e.dated || !hist[no] || !_isClosedStatus(e.status, e.fourS)) return;
      var closed = '';                                                // start of the current closed spell
      hist[no].forEach(function (h) {
        if (!_isClosedStatus(h[1], e.fourS)) closed = '';
        else if (!closed) closed = h[0];
      });
      if (closed) e.rows.forEach(function (row) { sh.getRange(row, cCl + 1).setValue(closed); });
    });
    SpreadsheetApp.flush();
    props.setProperty('ORDER_CLOSED_BACKFILL', 'done');
  } finally { lock.releaseLock(); }
}

// Order-level link fields: [key on the order, header names].
var XCH_ORDER_FIELDS = [
  ['cancelRemark', XCH_H.REMARK], ['rsoNo', XCH_H.RSO], ['nsoNo', XCH_H.NSO],
  ['exchangeOfNo', XCH_H.OLD_NO], ['exchangeOfInt', XCH_H.OLD_INT], ['exchangeCredit', XCH_H.CREDIT],
];

// Fill NEW ORDER NO (LINKED) on every old order from the links the new orders carry.
// Only cells that are out of date are written, so an unlinked or deleted new order
// also disappears from its old order.
function _syncLinkedOrders(sh) {
  var C = _crmCols(sh), colOf = C.colOf;
  var cNo = colOf(CRM_H.ORDER_NO), cInt = colOf(CRM_H.INT_NO);
  var cOldNo = colOf(XCH_H.OLD_NO), cOldInt = colOf(XCH_H.OLD_INT), cNew = colOf(XCH_H.NEW_NO);
  var n = sh.getLastRow() - 1;
  if (n < 1 || cNo < 0 || cOldNo < 0 || cNew < 0) return;
  function col(ci) { return ci < 0 ? null : sh.getRange(2, ci + 1, n, 1).getValues(); }
  function at(a, i) { return a ? String(a[i][0] || '').trim() : ''; }
  var no = col(cNo), intNo = col(cInt), oldNo = col(cOldNo), oldInt = col(cOldInt), cur = col(cNew);
  var links = {};   // 'i:<internal>' or 'n:<order no>' → [new order nos]
  for (var i = 0; i < n; i++) {
    var key = Number(at(oldInt, i)) ? 'i:' + Number(at(oldInt, i)) : (at(oldNo, i) ? 'n:' + at(oldNo, i) : '');
    if (!key || !at(no, i)) continue;
    if (!links[key]) links[key] = [];
    if (links[key].indexOf(at(no, i)) < 0) links[key].push(at(no, i));
  }
  for (var j = 0; j < n; j++) {
    var mine = (links['i:' + Number(at(intNo, j))] || []).concat(links['n:' + at(no, j)] || []);
    var want = mine.join(', ');
    if (want !== at(cur, j)) sh.getRange(j + 2, cNew + 1).setValue(_txt(want));
  }
}

// Appends any missing CRM columns (by header name) to the end of the header row
// so every app field has a home. Returns the list of column names that were added.
function _ensureCrmColumns(sh) {
  var lastCol = Math.max(1, sh.getLastColumn());
  var header  = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var have = {};
  for (var c = 0; c < header.length; c++) { var k = _crmKey(header[c]); if (k) have[k] = true; }

  var toAdd = [];
  for (var i = 0; i < CRM_APP_COLUMNS.length; i++) {
    var group = CRM_APP_COLUMNS[i], exists = false;
    for (var j = 0; j < group.length; j++) { if (have[_crmKey(group[j])]) { exists = true; break; } }
    if (!exists) { toAdd.push(group[0]); have[_crmKey(group[0])] = true; }
  }
  if (toAdd.length) {
    // The grid itself may be too narrow for the new columns — widen it first.
    var need = header.length + toAdd.length - sh.getMaxColumns();
    if (need > 0) sh.insertColumnsAfter(sh.getMaxColumns(), need);
    sh.getRange(1, header.length + 1, 1, toAdd.length).setValues([toAdd]);
    try { sh.getRange(1, 1, 1, header.length + toAdd.length).setFontWeight('bold'); } catch (e) {}
  }
  return toAdd;
}

// Run manually from the Apps Script editor to backfill all app columns at once.
function ensureCrmColumns() {
  var sh = _openCRMSheet();
  var added = _ensureCrmColumns(sh);
  Logger.log(added.length ? ('Added columns: ' + added.join(' | ')) : 'All app columns already present.');
  return added;
}

// Parse a "dd.mm.yy" / "dd.mm.yyyy" ORDER DATE string → Date (or null).
function _parseCrmDate(s) {
  s = String(s || '').trim();
  if (!s) return null;
  var m = s.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{2,4})$/);
  if (!m) { var d0 = new Date(s); return isNaN(d0.getTime()) ? null : d0; }
  var d = Number(m[1]), mo = Number(m[2]), y = Number(m[3]);
  if (y < 100) y += 2000;
  var dt = new Date(y, mo - 1, d);
  return isNaN(dt.getTime()) ? null : dt;
}

// ─── SAVE ORDER ───────────────────────────────────────────────────────────────
// Writes the order to the CRM tab ONLY (no Orders_Master). One row per item.
// An order is identified by ORDER NO + CONTACT NUMBER (+ WON). Re-saving an
// order (or adding items) replaces its existing rows instead of duplicating.
function handleSaveOrder(o) {
  if (!o) throw new Error('No order data provided.');
  // Serialise the whole read-match-write so two saves for the SAME order can never
  // interleave and each create their own block. This is the concurrency backstop for
  // the idempotency key: a request the client aborted (but the server is still
  // processing) plus its retry can arrive at nearly the same instant — the lock makes
  // the second one wait, then it finds the CLIENT ORDER ID the first one wrote and
  // updates that order in place instead of booking a duplicate. (Apps Script script
  // locks are reentrant within one execution, so the nested serial-counter lock inside
  // is unaffected.) Best-effort: if the lock can't be taken we still proceed, because
  // the clientId match already prevents duplicates in every non-concurrent case.
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(30000); } catch (e) {}
  try {
    var res = _writeOrderToCRM(o);
    if (!res.ok) throw new Error(res.error || 'Could not write the order to the CRM sheet.');
    // Commit 4S warehouse stock ONLY when this is a brand-new booking (res.isNew).
    // A re-save / edit re-finds the order's existing rows (clientId / internal no /
    // order no match) → isNew is false → we never decrement the same booking twice.
    // The surrounding script lock serialises concurrent saves, so a double-click or
    // a lost-response retry can't double-commit either. Best-effort: a stock-write
    // failure must never block the order itself from being saved.
    if (res.isNew) { try { _commitFourSStock(o); } catch (e) {} }
    // Deduct any complimentary gifts given with this order from the "4s Gifts" stock
    // and log them against the order. Only on a brand-new booking (res.isNew) so a
    // re-save / edit never deducts the same gift twice — mirrors the 4S stock commit.
    if (res.isNew) { try { _commitGifts(o, res.orderNo, res.internalNo); } catch (e) {} }
    // Keep the "Home_Locker_Stock" in step with this order. Runs on EVERY save (not
    // only new bookings): it compares the lockers on the order now with what the
    // "Home Lockers Sold" log already holds for it and applies only the difference,
    // so an edit that adds / removes / changes a locker is reflected exactly once.
    // A fully cancelled order holds no lockers, so they all go back into stock.
    try { _syncHomeLockers(o, res.orderNo, res.internalNo, /^cancel/i.test(String(o.deliveryStatus || '')) ? [] : undefined); } catch (e) {}
    try { _syncLinkedOrders(_openCRMSheet()); } catch (e) {}
    // Audit: CREATE for a brand-new booking, EDIT when it already had an order no.
    var who = o.byName || o.by || o.salesExec || '';
    var act = (o.no || o.internalNo) ? 'EDIT_ORDER' : 'CREATE_ORDER';
    // The app sends `changeLog` (every changed field / item, before → after) when an
    // existing order is re-saved, so each change — auto-approved or admin-approved —
    // is traceable in the audit log.
    var chg = String(o.changeLog || '').trim();
    _appendLog(who, res.orderNo, act, (o.customer || '') + (o.totalWithTax ? ' · ₹' + (Number(o.totalWithTax) || 0) : '') +
      (chg ? ' · Changes: ' + chg.slice(0, 40000) : ''));
    return { ok: true, orderNo: res.orderNo, internalNo: res.internalNo, orderFormReceiptNo: res.orderFormReceiptNo, orderDate: res.orderDate || '', orderTime: res.orderTime || '', crmRows: res.rows };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── 4S STOCK BOOKING WRITE-BACK ────────────────────────────────────────────────
// When a brand-new order books items out of the 4S warehouse, reflect that in the
// live "4S STOCK" ledger: for every 4S line (whTag == '4S') matched by Item code +
// location (whSub → GD1 / GD2 / SHOWROOM) we
//   • add the booked quantity to  BOOKING QTY,
//   • stamp  DATE OF BOOKING  with now, and
//   • subtract the booked quantity from  QTY AVAILABLE FOR COMMITMENT
//     (floored at 0 so it never goes negative).
// Items that aren't in the 4S STOCK sheet are simply skipped — the salesperson is
// still allowed to book them from 4S, there's just no ledger row to decrement.
// Called only for new bookings (see handleSaveOrder) so a re-save never double-books.
function _commitFourSStock(o) {
  if (!o || !Array.isArray(o.items) || !o.items.length) return;

  // Collect the quantity booked per (item code, location) for the 4S lines only.
  var want = {};   // key "CODE|WH" → qty
  var any = false;
  for (var i = 0; i < o.items.length; i++) {
    var it = o.items[i];
    if (!it || !_isFourS(it.whTag)) continue;
    var code = String(it.code || '').toUpperCase().trim();
    var wh   = String(it.whSub || '').toUpperCase().trim();
    var qty  = _toInt(it.qty) || 1;
    if (!code || !wh) continue;
    var key = code + '|' + wh;
    want[key] = (want[key] || 0) + qty;
    any = true;
  }
  if (!any) return;

  var opsSS = _openOPS();
  var sh = _fourSSheet(opsSS);
  if (!sh) return;

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return;

  var hdr = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var c   = _fourSCols(hdr);
  var cWh   = c.wh       >= 0 ? c.wh       : 1;
  var cCode = c.code     >= 0 ? c.code     : 2;
  var cAvl  = c.avail    >= 0 ? c.avail    : 4;
  var cBk   = c.booking;      // BOOKING QTY (optional)
  var cBkDt = c.bookDate;     // DATE OF BOOKING (optional)
  if (cAvl < 0) return;       // nothing to decrement without an availability column

  var now = new Date();
  // Write only the specific cells we change (per matched row), never the whole range,
  // so any formulas the sheet keeps in other cells/columns are left untouched.
  for (var r = 1; r < rows.length; r++) {
    var code = String(rows[r][cCode] || '').toUpperCase().trim();
    var wh   = String(rows[r][cWh]   || '').toUpperCase().trim();
    if (!code || !wh) continue;
    var key = code + '|' + wh;
    var need = want[key];
    if (!need) continue;

    var sheetRow = r + 1;   // 1-based row index in the sheet
    var avail = _toInt(rows[r][cAvl]);
    sh.getRange(sheetRow, cAvl + 1).setValue(Math.max(0, avail - need));
    if (cBk   >= 0) sh.getRange(sheetRow, cBk   + 1).setValue(_toInt(rows[r][cBk]) + need);
    if (cBkDt >= 0) sh.getRange(sheetRow, cBkDt + 1).setValue(now);
    // A code+location can appear on more than one row; apply the full booking to the
    // first matching row and stop looking for that key so we don't decrement twice.
    delete want[key];
  }
}

// ─── 4S GIFTS BOOKING WRITE-BACK ────────────────────────────────────────────────
// When a new order records complimentary gift(s) (o.gifts = [{item, qty, price}]):
//   • subtract the given quantity from QUANTITY in the "4s Gifts" stock ledger
//     (matched by ITEM name, floored at 0 so it never goes negative), and
//   • append one row per gift to the "Gifts Given" log tying the gift to the order
//     (date, order no, customer, phone, sales person, item, qty, price) so the
//     showroom has a record of which gift went to which customer for which order.
// Gifts whose ITEM isn't found in the "4s Gifts" tab are still logged (so the record
// is complete) — only the stock decrement is skipped for them.
// Called only for new bookings (see handleSaveOrder) so a re-save never double-books.
function _commitGifts(o, orderNo, internalNo) {
  if (!o || !Array.isArray(o.gifts) || !o.gifts.length) return;

  // Collect the quantity given per gift item (case-insensitively), summing repeats.
  var want = {}, any = false;
  for (var i = 0; i < o.gifts.length; i++) {
    var g    = o.gifts[i];
    if (!g) continue;
    var name = String(g.item || '').trim();
    var qty  = _toInt(g.qty) || 0;
    if (!name || qty <= 0) continue;
    var key = name.toUpperCase();
    want[key]  = (want[key] || 0) + qty;
    any = true;
  }
  if (!any) return;

  var opsSS = _openOPS();
  if (!opsSS) return;

  // 1) Decrement the live "4s Gifts" stock ledger (best-effort; a missing tab or
  //    unmatched item just skips the decrement — the gift is still logged below).
  var prices = {};   // key → unit price read from the ledger (fallback for the log)
  var sh = _giftsSheet(opsSS);
  if (sh) {
    var rows = sh.getDataRange().getValues();
    if (rows.length >= 2) {
      var hdr  = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
      var c    = _giftCols(hdr);
      var cItem = c.item  >= 0 ? c.item  : 0;
      var cQty  = c.qty   >= 0 ? c.qty   : 1;
      var cPrc  = c.price >= 0 ? c.price : 2;
      for (var r = 1; r < rows.length; r++) {
        var nm = String(rows[r][cItem] || '').trim().toUpperCase();
        if (!nm) continue;
        prices[nm] = _toInt(rows[r][cPrc]);
        var need = want[nm];
        if (!need) continue;
        var have = _toInt(rows[r][cQty]);
        sh.getRange(r + 1, cQty + 1).setValue(Math.max(0, have - need));
        // Applied to the first matching row; stop looking for this item.
        delete want[nm];
      }
    }
  }

  // 2) Append a row per gift to the "Gifts Given" log (created on first use).
  var log = opsSS.getSheetByName('Gifts Given');
  if (!log) {
    log = opsSS.insertSheet('Gifts Given');
    log.getRange(1, 1, 1, 9).setValues([[
      'DATE & TIME', 'ORDER NO', 'INTERNAL NO', 'CUSTOMER', 'CONTACT NUMBER',
      'SALES PERSON', 'ITEM', 'QUANTITY', 'PRICE'
    ]]);
    try { log.getRange(1, 1, 1, 9).setFontWeight('bold'); } catch (e) {}
  }
  var now = new Date();
  var out = [];
  for (var j = 0; j < o.gifts.length; j++) {
    var gg   = o.gifts[j];
    if (!gg) continue;
    var gname= String(gg.item || '').trim();
    var gqty = _toInt(gg.qty) || 0;
    if (!gname || gqty <= 0) continue;
    var gprc = (gg.price !== undefined && gg.price !== '' && gg.price !== null)
                 ? _toInt(gg.price)
                 : (prices[gname.toUpperCase()] || 0);
    out.push([ now, String(orderNo || ''), Number(internalNo) || '',
               String(o.customer || ''), String(o.phone || ''),
               String(o.salesExec || ''), gname, gqty, gprc ]);
  }
  if (out.length) log.getRange(log.getLastRow() + 1, 1, out.length, 9).setValues(out);
}

// ─── HOME LOCKERS STOCK WRITE-BACK ──────────────────────────────────────────────
// Brings the "Home_Locker_Stock" in line with one order. Every order line whose
// item code (or, for lockers without a code, product name) matches a row of the
// "Home_Locker_Stock" tab counts as a locker sale. The "Home Lockers Sold" log (created
// on first use) holds one row per change, with a signed QUANTITY, so the sum of an
// order's rows is what has already been taken out of stock for it. We compare that
// with the order's lockers now and apply only the difference:
//   • more lockers than logged  → subtract from QUANTITY (add to SOLD QTY)
//   • fewer lockers than logged → put them back (edit removed a locker / lowered qty,
//                                 or the order was deleted — wantLines = [])
// QUANTITY is floored at 0. Called inside handleSaveOrder's script lock.
function _syncHomeLockers(o, orderNo, internalNo, wantLines) {
  var opsSS = _openOPS();
  var sh = _lockersSheet(opsSS);
  if (!sh) return;

  var rows = sh.getDataRange().getValues();
  if (rows.length < 2) return;
  var hdr = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
  var c   = _lockerCols(hdr);
  var cName = c.name >= 0 ? c.name : 0;
  var cCode = c.code >= 0 ? c.code : 1;
  var cQty  = c.qty  >= 0 ? c.qty  : 2;
  var cCpl  = c.cpl  >= 0 ? c.cpl  : 3;

  // Index the ledger rows: key → { row, name, code, cpl }. Both the code key and the
  // name key point at the row, so a line matches whichever it carries.
  var byKey = {};
  for (var r = 1; r < rows.length; r++) {
    var nm = String(rows[r][cName] || '').trim();
    var cd = String(rows[r][cCode] || '').toUpperCase().trim();
    if (!nm && !cd) continue;
    var ent = { row: r, key: _lockerKey(cd, nm), name: nm, code: cd, cpl: _numVal(rows[r][cCpl]) };
    var kc = _lockerKey(cd, ''), kn = _lockerKey('', nm);
    if (kc && !byKey[kc]) byKey[kc] = ent;
    if (kn && !byKey[kn]) byKey[kn] = ent;
  }

  // What the order holds now, per ledger row.
  var want = {};
  var lines = wantLines || (o && Array.isArray(o.items) ? o.items : []);
  for (var i = 0; i < lines.length; i++) {
    var it = lines[i];
    if (!it) continue;
    var codes = [it.code, it.priceCode];
    var hit = null;
    for (var k = 0; k < codes.length && !hit; k++) {
      var kk = _lockerKey(codes[k], '');
      if (kk && byKey[kk]) hit = byKey[kk];
    }
    if (!hit) { var kn2 = _lockerKey('', it.name); if (kn2 && byKey[kn2]) hit = byKey[kn2]; }
    if (!hit) continue;
    want[hit.key] = (want[hit.key] || 0) + (_toInt(it.qty) || 1);
  }

  // What the log says this order already took out of stock.
  var LOG_HDR = ['DATE & TIME', 'ORDER NO', 'INTERNAL NO', 'CUSTOMER', 'CONTACT NUMBER',
                 'SALES PERSON', 'ITEM CODE', 'PRODUCT NAME', 'QUANTITY', 'CPL'];
  var log = opsSS.getSheetByName('Home Lockers Sold');
  var had = {};
  var intNo = Number(internalNo) || 0;
  var ordNo = String(orderNo || '').trim();
  if (log && log.getLastRow() >= 2) {
    var lv = log.getRange(2, 1, log.getLastRow() - 1, LOG_HDR.length).getValues();
    for (var l = 0; l < lv.length; l++) {
      var sameOrder = intNo ? Number(lv[l][2]) === intNo : (ordNo && String(lv[l][1] || '').trim() === ordNo);
      if (!sameOrder) continue;
      var lk = _lockerKey(lv[l][6], lv[l][7]);
      if (lk) had[lk] = (had[lk] || 0) + _toInt(lv[l][8]);
    }
  }

  // Apply the differences.
  var keys = {};
  for (var a in want) keys[a] = true;
  for (var b in had)  keys[b] = true;
  var now = new Date(), out = [];
  for (var key in keys) {
    var delta = (want[key] || 0) - (had[key] || 0);
    if (!delta) continue;
    var e = null;
    for (var bk in byKey) { if (byKey[bk].key === key) { e = byKey[bk]; break; } }
    if (!e) continue;   // row no longer in the ledger — nothing to adjust
    var sheetRow = e.row + 1;
    sh.getRange(sheetRow, cQty + 1).setValue(Math.max(0, _toInt(rows[e.row][cQty]) - delta));
    if (c.sold >= 0) sh.getRange(sheetRow, c.sold + 1).setValue(Math.max(0, _toInt(rows[e.row][c.sold]) + delta));
    if (c.lastSold >= 0 && delta > 0) sh.getRange(sheetRow, c.lastSold + 1).setValue(now);
    out.push([ now, ordNo, intNo || '', String((o && o.customer) || ''), String((o && o.phone) || ''),
               String((o && o.salesExec) || ''), e.code, e.name, delta, e.cpl ]);
  }
  if (!out.length) return;

  if (!log) {
    log = opsSS.insertSheet('Home Lockers Sold');
    log.getRange(1, 1, 1, LOG_HDR.length).setValues([LOG_HDR]);
    try { log.getRange(1, 1, 1, LOG_HDR.length).setFontWeight('bold'); } catch (e2) {}
  }
  log.getRange(log.getLastRow() + 1, 1, out.length, LOG_HDR.length).setValues(out);
}

// ─── APP-ORDER SERIAL COUNTER ─────────────────────────────────────────────────
// App-booked orders get a clean, gap-free serial (1, 2, 3 …). The number is a
// STORED counter kept in Script Properties (APP_ORDER_SERIAL) — it is NOT derived
// by scanning the sheet, so a stray large value in any receipt cell (e.g. a manual
// paper receipt, or old junk) can never poison it. The counter is bumped atomically
// (LockService) so two orders booked at the same instant can never collide.
var APP_SERIAL_KEY  = 'APP_ORDER_SERIAL';
var APP_SERIAL_SEED = 2;   // last real app order → the next one allocated is SEED + 1 (= 3)

// The last serial actually issued. Defaults to APP_SERIAL_SEED until the first
// allocation writes a value, so a fresh script needs no manual seeding.
function _currentAppSerial() {
  var raw = PropertiesService.getScriptProperties().getProperty(APP_SERIAL_KEY);
  var n   = parseInt(raw, 10);
  return (raw === null || raw === '' || isNaN(n)) ? APP_SERIAL_SEED : n;
}

// Next number WITHOUT consuming it — for the order form's live preview only.
function _peekAppSerial() { return _currentAppSerial() + 1; }

// Atomically consume and return the next serial — the authoritative allocation,
// called once when a brand-new app order is saved.
function _allocateAppSerial() {
  var lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) {}   // best-effort; proceed if lock unavailable
  try {
    var next = _currentAppSerial() + 1;
    PropertiesService.getScriptProperties().setProperty(APP_SERIAL_KEY, String(next));
    return next;
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

// Manual control — run from the Apps Script editor if you ever need to reset the
// counter. setAppSerial(2) makes the NEXT saved order 3. Pass the LAST issued
// serial; returns what the next order will be.
function setAppSerial(lastIssued) {
  var v = parseInt(lastIssued, 10);
  if (isNaN(v) || v < 0) throw new Error('Pass a non-negative integer (the last issued serial).');
  PropertiesService.getScriptProperties().setProperty(APP_SERIAL_KEY, String(v));
  return { ok: true, lastIssued: v, nextWillBe: v + 1 };
}

// GET endpoint: the next app serial, so the order form can show it the moment it
// opens. This is a PEEK (does not consume) — the real number is allocated on save.
function handleNextReceipt() {
  return { ok: true, nextReceipt: _peekAppSerial(), scriptVersion: SCRIPT_VERSION };
}

// GET endpoint: current counter state for the admin control in Settings.
// lastIssued = the last serial handed out; nextWillBe = what the next order gets.
function handleGetAppSerial() {
  return { ok: true, lastIssued: _currentAppSerial(), nextWillBe: _peekAppSerial(), scriptVersion: SCRIPT_VERSION };
}

// POST endpoint (admin only): set the NEXT app-order number. body.next is what the
// next saved order should become (e.g. 3); it is stored as lastIssued = next - 1.
// Deleting a test order does NOT roll the counter back (serials are never reused),
// so this is how an admin corrects the counter after testing or sets any desired
// starting number. Guarded server-side by the caller's role.
function handleSetAppSerial(body) {
  var by = String((body && (body.by || body.updatedBy)) || '').trim();
  if (_lookupRole(by) !== 'admin') {
    return { ok: false, error: 'Only an admin can set the receipt counter.' };
  }
  var next = parseInt(body && body.next, 10);
  if (isNaN(next) || next < 1) {
    return { ok: false, error: 'Enter the next order number (a whole number of 1 or more).' };
  }
  var lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) {}
  try {
    PropertiesService.getScriptProperties().setProperty(APP_SERIAL_KEY, String(next - 1));
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
  return { ok: true, lastIssued: next - 1, nextWillBe: next };
}

// ─── WHATSAPP CLOUD API ───────────────────────────────────────────────────────
// Sends a message through the WhatsApp Cloud API (Meta Graph API). Unlike the
// wa.me links used elsewhere in the app — which only *open* WhatsApp with a
// pre-filled message for a human to tap Send — this delivers automatically from
// the business number, server-side, with no manual step.
//
// Credentials live in Script Properties (never in the client), the same place as
// MASTER_SHEET_ID. Set once, per the API Setup page in Meta:
//   WA_TOKEN            = permanent System User access token
//   WA_PHONE_NUMBER_ID  = the Phone Number ID (NOT the phone number itself)
// Optionally WA_API_VERSION (defaults to v22.0).
//
// Business-initiated messages must use a Meta-approved *template*. Every account
// ships with the "hello_world" template (language en_US) — perfect to prove the
// pipe works before you author your own. Free-form text is only allowed inside
// the 24h window after the customer last messaged you.
//
// body: { to, template?, lang?, components? }
//   to         phone number (10-digit Indian numbers get 91 prefixed; or full intl)
//   template   template name       (default 'hello_world')
//   lang       template language   (default 'en_US')
//   components template variables — Meta "components" array, passed through as-is
// ONE-TIME AUTHORIZATION HELPER. Run this once from the Apps Script editor
// (pick "authorizeWhatsApp" in the function dropdown → Run) and approve the
// consent dialog. It grants the script the "connect to an external service"
// permission (script.external_request) that UrlFetchApp needs — a one-time step
// only the script owner can do. Without it the web app returns
// "You do not have permission to call UrlFetchApp.fetch". This sends nothing to
// any customer; it just makes a harmless GET to trigger the permission prompt.
function authorizeWhatsApp() {
  // example.com is a stable endpoint that never throttles — we only need this
  // call to run at all, which forces the one-time external-request consent.
  var res = UrlFetchApp.fetch('https://example.com/', { muteHttpExceptions: true });
  Logger.log('External requests authorized — test endpoint responded HTTP ' + res.getResponseCode() + '. You can close this; the WhatsApp send is ready.');
  return res.getResponseCode();
}

// body: { to, type?, ... }
//   type 'template' (default): { template?, lang?, components? } — see above.
//   type 'text': { text } — a free-form message. NOTE: WhatsApp only delivers a
//     free-form message inside the 24-hour window after the customer last
//     messaged this business number. Outside that window Meta rejects it
//     (error 131047 / "re-engagement message"), and a template must be used.
function handleSendWhatsApp(body) {
  var to = _waNormPhone(body && body.to);
  if (!to) return { ok: false, error: 'Enter a valid phone number.' };

  var kind = String((body && body.type) || 'template').trim().toLowerCase();
  if (kind === 'text') {
    var text = String((body && body.text) || '').trim();
    if (!text) return { ok: false, error: 'Enter a message to send.' };
    return _sendWhatsAppText(to, text);
  }

  var template = String((body && body.template) || 'hello_world').trim();
  var lang     = String((body && body.lang) || 'en_US').trim();
  var comps    = (body && body.components) || null;
  return _sendWhatsAppTemplate(to, template, lang, comps);
}

// ─── WHATSAPP AUTO-REPLY BOT (inbound webhook) ────────────────────────────────
// Called from doPost when Meta delivers an inbound event. Walks the payload,
// and for each genuine incoming *message* (not a delivery/read status) sends an
// automatic reply. Because the customer just messaged us, we're inside the
// 24-hour window, so a free-form text reply is allowed.
//
// Control via Script Properties:
//   WA_AUTOREPLY_ENABLED  'false' turns the bot off (any other value / unset = on)
//   WA_AUTOREPLY_TEXT     the reply message (falls back to a sensible default)
function _handleWhatsAppWebhook(body) {
  if (String(PropertiesService.getScriptProperties().getProperty('WA_AUTOREPLY_ENABLED') || 'true') === 'false') return;

  var entries = body.entry || [];
  for (var i = 0; i < entries.length; i++) {
    var changes = (entries[i] && entries[i].changes) || [];
    for (var j = 0; j < changes.length; j++) {
      var value = (changes[j] && changes[j].value) || {};
      var messages = value.messages || [];
      if (!messages.length) continue;        // statuses (sent/delivered/read) — skip
      for (var k = 0; k < messages.length; k++) {
        var msg  = messages[k] || {};
        var from = msg.from;                 // sender's WhatsApp number (full intl)
        if (!from) continue;
        if (_waSeen('msg_' + msg.id, 6 * 3600)) continue;   // Meta retries → dedupe
        if (_waSeen('reply_' + from, 6 * 3600)) continue;   // reply at most once / 6h / sender
        _sendWhatsAppText(from, _waAutoReplyText());
      }
    }
  }
}

// Returns true if this key was already seen within the window, and marks it seen.
// Backed by CacheService so it survives across the short webhook-retry window.
function _waSeen(key, ttlSeconds) {
  var cache = CacheService.getScriptCache();
  var k = 'wa_' + key;
  if (cache.get(k)) return true;
  cache.put(k, '1', ttlSeconds);
  return false;
}

function _waAutoReplyText() {
  return PropertiesService.getScriptProperties().getProperty('WA_AUTOREPLY_TEXT') ||
    'Namaste 🙏 Thank you for messaging Interio by Godrej, Patia. ' +
    'We’ve received your message and our team will get back to you shortly. ' +
    'For anything urgent, please call us. — 4S Interiors';
}

// Normalises a phone number for the Cloud API: digits only, no '+'. A bare
// 10-digit number is assumed Indian and gets 91 prefixed (matching the wa.me
// links elsewhere). Returns '' if it can't be made into a plausible number.
function _waNormPhone(raw) {
  var d = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  if (!d) return '';
  if (d.length === 10) d = '91' + d;                 // bare Indian mobile
  else if (d.length === 11 && d.charAt(0) === '0') d = '91' + d.slice(1);
  return (d.length >= 11 && d.length <= 15) ? d : '';
}

function _sendWhatsAppTemplate(to, template, lang, components) {
  var payload = {
    messaging_product: 'whatsapp',
    to: to,
    type: 'template',
    template: { name: template, language: { code: lang } }
  };
  if (components && components.length) payload.template.components = components;
  return _waPost(payload);
}

function _sendWhatsAppText(to, text) {
  return _waPost({
    messaging_product: 'whatsapp',
    to: to,
    type: 'text',
    text: { preview_url: false, body: text }
  });
}

// Low-level POST to the WhatsApp Cloud API. Reads credentials from Script
// Properties, sends the given message payload, and normalises the reply to
// { ok, id } / { ok:false, error, code }.
function _waPost(payload) {
  var props   = PropertiesService.getScriptProperties();
  var token   = props.getProperty('WA_TOKEN');
  var phoneId = props.getProperty('WA_PHONE_NUMBER_ID');
  var version = props.getProperty('WA_API_VERSION') || 'v22.0';
  if (!token || !phoneId) {
    return { ok: false, error: 'WhatsApp not configured — set WA_TOKEN and WA_PHONE_NUMBER_ID in Script Properties.' };
  }

  var url = 'https://graph.facebook.com/' + version + '/' + phoneId + '/messages';
  var res;
  try {
    res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (e) {
    return { ok: false, error: 'Network error calling WhatsApp: ' + e.message };
  }

  var code = res.getResponseCode();
  var text = res.getContentText();
  var data; try { data = JSON.parse(text); } catch (e) { data = null; }

  if (code >= 200 && code < 300 && data && data.messages && data.messages.length) {
    return { ok: true, id: data.messages[0].id, to: payload.to };
  }
  var err = (data && data.error && data.error.message) || ('HTTP ' + code + ': ' + text.slice(0, 200));
  return { ok: false, error: err, code: code };
}

function _writeOrderToCRM(o) {
  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }

  // Make sure every column the app captures exists before writing (adds any
  // missing ones to the sheet), so no field is silently dropped.
  try { _ensureCrmColumns(sh); } catch (e) {}

  var C      = _crmCols(sh);
  var colOf  = C.colOf;
  var header = C.header;
  var ncol   = header.length;
  if (ncol < 1) return { ok: false, error: 'CRM sheet has no header row.' };
  // Without its column a cancelled item would come back as a live one — refuse instead.
  if (Array.isArray(o.cancelledItems) && o.cancelledItems.length && colOf(XCH_H.STATUS) < 0) {
    return { ok: false, error: 'Could not add the "ITEM STATUS" column to the CRM sheet, so the cancelled item was not saved.' };
  }

  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cPhone   = colOf(CRM_H.PHONE);
  var cIntNo   = colOf(CRM_H.INT_NO);
  var cClient  = colOf(CRM_H.CLIENT_ID);
  var cWon     = colOf(CRM_H.WON);
  var cDate    = colOf(CRM_H.DATE);
  var cTime    = colOf(CRM_H.TIME);
  var cRcpt    = colOf(['ORDER FORM RECEIPT NO', 'ORDER FORM RECEIPT NO.', 'ORDER FORM RECEIPT']);
  var cManualC = colOf(['MANUAL ORDER', 'IS MANUAL ORDER', 'MANUAL']);
  var cStage   = colOf(['ORDER STATUS', 'ORDER STAGE', 'DRAFT/SUBMITTED']);

  var lastRow = sh.getLastRow();
  var data    = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, ncol).getValues() : [];

  var incomingOrder  = String(o.no || '').trim();
  var incomingInt    = Number(o.internalNo) || 0;
  var incomingClient = String(o.clientId || '').trim();

  // Find this order's existing rows so a re-save REPLACES them instead of adding
  // duplicates. Match by the stable INTERNAL order number first, then by ORDER
  // NO, then by the app's CLIENT ORDER ID (idempotency key) — never by phone, so
  // editing the customer's phone still updates the same order rather than creating a
  // new entry. The CLIENT ORDER ID match is what makes a brand-new order (which has
  // neither an internal no nor an order no yet) idempotent: a double-click or a lost-
  // response network retry re-sends the same clientId, so the second write lands on
  // the rows the first one already created instead of booking a duplicate order.
  var matchRows = [], existingWon = '', existingDate = '', existingStage = '', existingTime = '';
  if ((incomingInt || incomingOrder || incomingClient) && (cIntNo >= 0 || cOrderNo >= 0 || cClient >= 0)) {
    for (var i = 0; i < data.length; i++) {
      var rowInt    = cIntNo   >= 0 ? Number(data[i][cIntNo]) || 0 : 0;
      var rowOrder  = cOrderNo >= 0 ? String(data[i][cOrderNo] || '').trim() : '';
      var rowClient = cClient  >= 0 ? String(data[i][cClient]  || '').trim() : '';
      var intMatch    = incomingInt    && rowInt    === incomingInt;
      var orderMatch  = incomingOrder  && rowOrder  === incomingOrder;
      var clientMatch = incomingClient && rowClient && rowClient === incomingClient;
      if (!intMatch && !orderMatch && !clientMatch) continue;
      matchRows.push(i);
      if (cWon   >= 0 && !existingWon)   existingWon   = String(data[i][cWon]   || '').trim();
      if (cDate  >= 0 && !existingDate)  existingDate  = String(data[i][cDate]  || '').trim();
      if (cTime  >= 0 && !existingTime) {
        var tdisp0 = '';
        try { tdisp0 = sh.getRange(i + 2, cTime + 1).getDisplayValue(); } catch (e) {}
        existingTime = _timeCellStr(data[i][cTime], tdisp0);
      }
      if (cStage >= 0 && !existingStage) existingStage = String(data[i][cStage] || '').trim().toLowerCase();
    }
  }

  // Identity: reuse the matched rows' internal number / order number so the order
  // keeps the same identifiers across edits; only a brand-new order gets fresh ones.
  var matchedOrderNo = '', matchedInt = 0, matchedReceipt = '';
  if (matchRows.length) {
    if (cOrderNo >= 0) matchedOrderNo = String(data[matchRows[0]][cOrderNo] || '').trim();
    if (cIntNo   >= 0) matchedInt     = Number(data[matchRows[0]][cIntNo]) || 0;
    if (cRcpt    >= 0) matchedReceipt = String(data[matchRows[0]][cRcpt] || '').trim();
  }
  // A save that doesn't carry the cancelled items / link fields (an app that hasn't
  // updated yet, or an order queued offline) must not wipe what is on the sheet.
  var keepCancelled = [];
  if (matchRows.length) {
    if (o.cancelledItems === undefined) {
      var cStat = colOf(XCH_H.STATUS);
      keepCancelled = matchRows.map(function (x) { return data[x]; }).filter(function (row) { return _isCancelledRow(row, cStat); });
      // Written back as text, so "0012" or "10/3" is not turned into a number / date.
      var textCols = [CRM_H.ORDER_NO, XCH_H.REMARK, XCH_H.RSO, XCH_H.NSO, XCH_H.OLD_NO, XCH_H.NEW_NO].map(colOf);
      keepCancelled.forEach(function (row) { textCols.forEach(function (ci) { if (ci >= 0) row[ci] = _txt(row[ci]); }); });
    }
    XCH_ORDER_FIELDS.forEach(function (f) {
      var ci = colOf(f[1]);
      if (o[f[0]] === undefined && ci >= 0) o[f[0]] = data[matchRows[0]][ci];
    });
  }
  var internalNo = incomingInt || matchedInt || 0;
  if (!internalNo) {
    var maxInt = 0;
    if (cIntNo >= 0) for (var j = 0; j < data.length; j++) {
      var v = Number(data[j][cIntNo]) || 0; if (v > maxInt) maxInt = v;
    }
    internalNo = maxInt + 1;
  }
  // Receipt No — the app-order serial (1, 2, 3 …). Source of truth is the stored
  // counter (APP_ORDER_SERIAL via _allocateAppSerial), NOT a scan of the sheet, so
  // a stray large value in any receipt cell can never poison it.
  //  • Manual orders  → keep the hand-entered paper receipt number as-is.
  //  • Existing order (re-save / edit) → keep the serial it already has; never
  //    re-allocate. If a legacy app order somehow has none, allocate one now.
  //  • Brand-new app order → atomically consume the next serial from the counter,
  //    ignoring any provisional value the client pre-filled just for display.
  var isManualOrder = /^(yes|true|1)$/i.test(String(o.manualOrder || ''));
  var isExisting    = !!(incomingOrder || matchRows.length);
  if (isManualOrder) {
    // keep o.orderFormReceiptNo (typed from the paper order form)
  } else if (isExisting) {
    o.orderFormReceiptNo = matchedReceipt || (String(o.orderFormReceiptNo || '').trim() || String(_allocateAppSerial()));
  } else {
    o.orderFormReceiptNo = String(_allocateAppSerial());
  }

  // ORDER NO on the sheet mirrors what the PDF prints as "Order No. (Sl / Receipt)"
  // — i.e. <SI No>/<Receipt No>. Fall back to the internal number only when the SI
  // No is missing (older/legacy orders). Existing orders keep their stored ORDER NO.
  var orderNo = incomingOrder || matchedOrderNo || '';
  if (!orderNo) {
    var siNo      = String(o.slNo || internalNo).trim();
    var receiptNo = String(o.orderFormReceiptNo || o.receiptNo || '').trim();
    orderNo = receiptNo ? (siNo + '/' + receiptNo) : siNo;
  }

  var now          = new Date();
  var todayStr     = _fmtDate(now, SHOWROOM_TZ, 'dd.MM.yy');            // IST (GMT+5:30)
  var orderDateStr = String(o.date || '') || existingDate || todayStr;   // keep original date on re-save
  // Time of sale: stamped once when the order is first booked (the app sends the
  // moment it was booked, which also covers offline orders synced later) and kept
  // unchanged on every re-save. Older orders that never had a time stay blank, and
  // manual (back-dated) orders aren't stamped with the time they were keyed in.
  var orderTimeStr = existingTime ||
    ((isExisting || o.manualOrder) ? '' : (_timeCellStr(o.time, o.time) || _fmtDate(now, SHOWROOM_TZ, 'hh:mm a')));
  o.orderTime = orderTimeStr;
  // WON (Godrej SO No): the client's order-level value is authoritative on every
  // save — an empty string means the user CLEARED it, so it must be blanked, not
  // silently restored from the sheet. Only fall back to the existing WON when the
  // field was genuinely not sent at all (undefined/null), so a save that doesn't
  // carry the field can't wipe a WON already on record.
  var wonToWrite   = (o.won === undefined || o.won === null)
                       ? (existingWon || '')
                       : String(o.won).trim();

  // Draft / Submitted lifecycle: honour what the client sends, but never silently
  // downgrade an order that is already SUBMITTED back to a draft — once its PDF has
  // been generated it stays locked for the sales team (admins still edit freely).
  var incomingStage = String(o.orderStatus || '').trim().toLowerCase();
  o.orderStatus = (existingStage === 'submitted') ? 'submitted' : incomingStage;

  // Closing date — worked out here, whatever the app sent: kept while the order stays
  // closed, stamped today when this save closes it, cleared when it is reopened. An
  // order that was already closed without a date (or a paper order keyed in as
  // closed) stays blank: its real closing day isn't known.
  var liveItems = o.items || [];
  var fourSOrder = liveItems.length > 0 && liveItems.every(function (it) { return _isFourS(it && it.whTag); });
  var closedDate = '';
  if (_isClosedStatus(o.deliveryStatus, fourSOrder)) {
    var cClosed = colOf(CLOSED_DATE_H), cStatus0 = colOf(CRM_H.DELIVERY), cWh0 = colOf(['WAREHOUSE', 'DELIVERY WAREHOUSE', 'ITEM WAREHOUSE']);
    var cX0 = colOf(XCH_H.STATUS);
    var prevRows = matchRows.map(function (x) { return data[x]; }).filter(function (r) { return !_isCancelledRow(r, cX0); });
    var prevFourS = prevRows.length > 0 && cWh0 >= 0 && prevRows.every(function (r) { return _isFourS(r[cWh0]); });
    var wasClosed = prevRows.length > 0 && cStatus0 >= 0 && _isClosedStatus(prevRows[0][cStatus0], prevFourS);
    if (wasClosed) closedDate = cClosed >= 0 ? (prevRows[0][cClosed] || '') : '';
    else if (prevRows.length || !isManualOrder) closedDate = _fmtDate(now, SHOWROOM_TZ, 'yyyy-MM-dd');
  }
  o.orderClosedDate = closedDate;

  // EDIT IN PLACE: when this order already exists on the sheet, overwrite its own
  // rows where they sit — keeping its SL NO. and its position in the sheet — instead
  // of deleting them and appending a fresh block at the bottom. This is what makes an
  // edit update the existing entry rather than look like a brand-new row, and it can
  // never create a duplicate. The block grows/shrinks in place when the item count
  // changes. Rows for one order are always written contiguously; if for any reason
  // the matched rows are not contiguous we fall back to the safe delete-then-append.
  var cSl = colOf(['SL NO.', 'SL NO']);
  var sortedIdx = matchRows.slice().sort(function(a, b){ return a - b; });
  var contiguous = sortedIdx.length > 0;
  for (var ci = 1; ci < sortedIdx.length; ci++) {
    if (sortedIdx[ci] !== sortedIdx[0] + ci) { contiguous = false; break; }
  }

  if (matchRows.length && contiguous) {
    var firstSheetRow = sortedIdx[0] + 2;   // 1-based, +1 header
    // Keep the order's existing SL NO. as the base so its serial never changes on edit.
    var existingSl = cSl >= 0 ? Number(data[sortedIdx[0]][cSl]) : 0;
    var slBase = (existingSl && !isNaN(existingSl)) ? existingSl : (firstSheetRow - 1);
    var built = _buildOrderRows(o, header, colOf, orderNo, internalNo, orderDateStr, wonToWrite, slBase);
    if (built.length) built = built.concat(keepCancelled);

    if (!built.length) {
      // Order now has no items — remove its rows (bottom-up) so nothing stale remains.
      var delRows = sortedIdx.map(function(x){ return x + 2; }).sort(function(a, b){ return b - a; });
      for (var d = 0; d < delRows.length; d++) sh.deleteRow(delRows[d]);
      return { ok: true, orderNo: orderNo, internalNo: internalNo, orderFormReceiptNo: o.orderFormReceiptNo || '', rows: 0, isNew: !isExisting, orderDate: orderDateStr, orderTime: orderTimeStr };
    }

    var oldCount = matchRows.length, newCount = built.length;
    var overwrite = Math.min(oldCount, newCount);
    sh.getRange(firstSheetRow, 1, overwrite, ncol).setValues(built.slice(0, overwrite));
    if (newCount > oldCount) {
      sh.insertRowsAfter(firstSheetRow + oldCount - 1, newCount - oldCount);
      sh.getRange(firstSheetRow + oldCount, 1, newCount - oldCount, ncol).setValues(built.slice(oldCount));
    } else if (oldCount > newCount) {
      for (var dd = oldCount - 1; dd >= newCount; dd--) sh.deleteRow(firstSheetRow + dd);
    }
    _stampDayMonthText(sh, colOf, firstSheetRow, newCount, o.dob, o.anniversary);
    return { ok: true, orderNo: orderNo, internalNo: internalNo, orderFormReceiptNo: o.orderFormReceiptNo || '', rows: newCount, isNew: !isExisting, orderDate: orderDateStr, orderTime: orderTimeStr };
  }

  // New order (or non-contiguous legacy rows): delete any old rows, append at bottom.
  if (matchRows.length) {
    var sheetRows = matchRows.map(function(x){ return x + 2; }).sort(function(a, b){ return b - a; });
    for (var d2 = 0; d2 < sheetRows.length; d2++) sh.deleteRow(sheetRows[d2]);
  }

  var built = _buildOrderRows(o, header, colOf, orderNo, internalNo, orderDateStr, wonToWrite, sh.getLastRow());
  if (built.length) built = built.concat(keepCancelled);
  if (!built.length) return { ok: true, orderNo: orderNo, internalNo: internalNo, orderFormReceiptNo: o.orderFormReceiptNo || '', rows: 0, isNew: !isExisting, orderDate: orderDateStr, orderTime: orderTimeStr };
  var appendAt = sh.getLastRow() + 1;
  sh.getRange(appendAt, 1, built.length, ncol).setValues(built);
  _stampDayMonthText(sh, colOf, appendAt, built.length, o.dob, o.anniversary);
  return { ok: true, orderNo: orderNo, internalNo: internalNo, orderFormReceiptNo: o.orderFormReceiptNo || '', rows: built.length, isNew: !isExisting, orderDate: orderDateStr, orderTime: orderTimeStr };
}

// Round a rupee amount once, at the end; the 2-decimal pre-pass drops float noise
// (e.g. 8474.576…×1.18 = 9999.9999…) so it can't tip a value across a .5 boundary.
function _roundRs(n) { return Math.round(Math.round((Number(n) || 0) * 100) / 100); }

// Builds the per-item rows for one order (values matched to columns by header).
function _buildOrderRows(o, header, colOf, orderNo, internalNo, orderDateStr, won, slBaseRow) {
  var live = o.items || [];
  if (!live.length) return [];
  var cancelled = Array.isArray(o.cancelledItems) ? o.cancelledItems : [];
  var items = live.concat(cancelled);   // cancelled lines always follow the live ones
  var orderDiscPct = Math.max(0, parseFloat(o.orderDiscount) || 0) / 100;
  var out = [];

  for (var i = 0; i < items.length; i++) {
    var it   = items[i];
    var qty  = Number(it.qty) || 0;
    var unitMrp = Number(it.mrp) || Number(it.cpl) || 0;
    var unitCpl = Number(it.cpl) || Number(it.mrp) || 0;
    var unitItem = (it.unitPrice !== undefined && it.unitPrice !== '') ? (Number(it.unitPrice) || 0) : unitMrp;
    // Keep the pre-tax values exact and round only the final GST-inclusive figures —
    // rounding before adding 18% GST inflates the amount by ₹1–₹3.
    var lineNetX = unitItem * qty * (1 - orderDiscPct);                 // after item + order discount, before tax (exact)
    var lineNet  = Math.round(lineNetX);
    var unitAll  = qty > 0 ? (lineNetX / qty) : unitItem;
    var grossMrp = Math.round(unitMrp * qty);

    var schemes = [];
    if (it.ageing)   schemes.push('Ageing');
    if (it.sweetner) schemes.push('Sweetner');
    if (it.other)    schemes.push(it.schemeCode ? ('Other: ' + it.schemeCode) : 'Other');

    var row = [];
    for (var z = 0; z < header.length; z++) row.push('');
    function put(cands, value) { var ci = colOf(cands); if (ci >= 0) row[ci] = value; }

    put(['SL NO.', 'SL NO'], slBaseRow + i);
    put(CRM_H.INT_NO, internalNo);
    // Idempotency key — stored so a repeated save (double-click / network retry)
    // matches this order's rows instead of creating a duplicate. See handleSaveOrder.
    put(CRM_H.CLIENT_ID, o.clientId || '');
    put(CRM_H.DATE, orderDateStr);
    // Stored as plain text (leading apostrophe) so Sheets keeps "03:45 PM" exactly
    // as booked in IST instead of converting it to a time-of-day value.
    put(CRM_H.TIME, o.orderTime ? "'" + o.orderTime : '');
    put(CRM_H.ORDER_NO, orderNo);
    // WON == Godrej SO No. Per-item WON (it.won) wins so a single order can carry
    // several SO numbers across its items; falls back to the order-level WON.
    put(CRM_H.WON, String(it.won || won || ''));
    put(['ITEM CODE', 'CODE'], it.code || '');
    put(CRM_H.CUSTOMER, o.customer || '');
    put(CRM_H.PHONE, o.phone || '');
    put(['EMAIL ADDRESS'], o.email || '');
    put(['CATEGORY'], it.cat || '');
    put(['PRODUCT NAME'], it.name || '');
    put(['CATEGORY TYPE'], it.item || '');
    put(['MRP/UNIT(AS PER PRICE LIST )', 'MRP/UNIT(AS PER PRICE LIST)', 'MRP/UNIT'], unitMrp);
    put(['MRP'], unitMrp);
    put(['CPL'], unitCpl);
    put(['ORDER UNIT PRICE=(AFTER DISC + TAX)', 'ORDER UNIT PRICE'], _roundRs(unitAll * 1.18));
    put(['QTY'], qty);
    put(['GROSS ORDER VALUE(MRP)'], grossMrp);
    put(CRM_H.AMOUNT, _roundRs(lineNetX * 1.18));
    put(['DISC ALLOWED'], schemes.join(', '));
    put(['DISCOUNT GIVEN'], grossMrp - lineNet);   // total rupee discount (item + order share), pre-tax
    put(['CROSS CHECK GROSS AMT (Order Value Without Tax)', 'CROSS CHECK GROSS AMT'], lineNet);
    put(['CUSTOMER DELIVERY DATE (TO BE)'], o.plannedDly || '');
    put(CRM_H.SALES, o.salesExec || '');
    if (i === 0) put(['ADV RECEIVED'], Number(o.earnest) || 0);   // order-level — first row only
    put(['REFERENCE ORDER NO.', 'REFERENCE ORDER NO'], o.poRef || '');
    put(['DELIVERY REMARKS(DELIVERED/PENDING)', 'DELIVERY REMARKS'], o.deliveryStatus || 'Pending');
    put(['POSTED BY'], o.salesExec || '');
    put(['PINELAB / BAJAJ', 'PINELAB/BAJAJ'], o.paymentMode || '');

    // ── Customer profiling + site measurements (order-level; not on the PDF
    //    except the sofa measurements). Written by header name, so add these
    //    columns to the CRM sheet to capture them; missing columns are skipped.
    put(['DATE OF BIRTH', 'DOB'], o.dob || '');
    put(['MARRIAGE ANNIVERSARY', 'MARRIAGE ANNIVERSARY DATE', 'ANNIVERSARY'], o.anniversary || '');
    put(['HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM?', 'HOW DID THEY COME TO KNOW ABOUT OUR SHOWROOM', 'HOW DID THEY COME TO KNOW', 'SOURCE OF AWARENESS'], o.awareness || '');
    put(['PURCHASE PATTERN'], Array.isArray(o.purchasePattern) ? o.purchasePattern.join(', ') : (o.purchasePattern || ''));
    put(['PURCHASING FOR', 'PURCHASING FOR:'], o.purchasingFor || '');
    put(['SOFA WIDTH'], o.sofaWidth || '');
    put(['SOFA HEIGHT'], o.sofaHeight || '');
    put(['SOFA DEPTH'], o.sofaDepth || '');
    put(['WARDROBE LENGTH'], o.wardrobeLength || '');
    put(['WARDROBE WIDTH'], o.wardrobeWidth || '');
    put(['WARDROBE HEIGHT'], o.wardrobeHeight || '');
    // Staircase — order-level (needed for a sofa with no lift): staircase width +
    // the landing area's length / width / depth. All values in cm.
    put(['STAIRCASE WIDTH', 'STAIR CASE WIDTH'], o.staircaseWidth || '');
    put(['LANDING AREA LENGTH', 'LANDING LENGTH'], o.landingLength || '');
    put(['LANDING AREA WIDTH', 'LANDING WIDTH'], o.landingWidth || '');
    put(['LANDING AREA DEPTH', 'LANDING DEPTH'], o.landingDepth || '');
    put(['CUSTOMER HOUSE ENTRY DOOR WIDTH', 'ENTRY DOOR WIDTH'], o.entryDoorWidth || '');
    put(['CUSTOMER HOUSE ENTRY DOOR HEIGHT', 'ENTRY DOOR HEIGHT'], o.entryDoorHeight || '');
    // ── Multi-block measurements: lift type(s), one measurement block per
    //    modular furniture, and one per room. Written as a human-readable summary
    //    + a JSON blob (for exact round-trip on reopen). Add these columns to the
    //    CRM sheet to capture them; missing columns are skipped.
    var wbs = Array.isArray(o.wardrobes) ? o.wardrobes : [];
    var rms = Array.isArray(o.rooms) ? o.rooms : [];
    var lts = Array.isArray(o.liftTypes) ? o.liftTypes : [];
    put(['LIFT TYPE', 'LIFT TYPES'], lts.join(', '));
    var wbSummary = wbs.map(function (w, wi) {
      var nm = w.name ? (' ' + w.name) : '';
      return 'Furniture ' + (wi + 1) + nm + ' (LxWxH): ' + [w.length, w.width, w.height].map(function (v) { return v || '-'; }).join(' x ');
    }).join('  |  ');
    put(['MODULAR FURNITURE MEASUREMENTS', 'MODULAR MEASUREMENTS'], wbSummary);
    var rmSummary = rms.map(function (r2, ri) {
      return (r2.name || ('Room ' + (ri + 1))) + ' (WxHxD): ' + [r2.width, r2.height, r2.depth].map(function (v) { return v || '-'; }).join(' x ');
    }).join('  |  ');
    put(['ROOM MEASUREMENTS', 'ROOMS MEASUREMENTS'], rmSummary);
    // The blob also carries the sofa + entry-door sizes, so they come back on
    // reopen even if their individual columns are missing or were cleared.
    if (wbs.length || rms.length || lts.length || o.staircaseWidth || o.landingLength || o.landingWidth || o.landingDepth ||
        o.sofaWidth || o.sofaHeight || o.sofaDepth || o.entryDoorWidth || o.entryDoorHeight)
      put(['SITE MEASUREMENTS DATA', 'MEASUREMENTS DATA', 'MEASUREMENTS JSON'], JSON.stringify({ wardrobes: wbs, rooms: rms, liftTypes: lts,
        staircase: { width: o.staircaseWidth || '', landingLength: o.landingLength || '', landingWidth: o.landingWidth || '', landingDepth: o.landingDepth || '' },
        sofa: { width: o.sofaWidth || '', height: o.sofaHeight || '', depth: o.sofaDepth || '' },
        entryDoor: { width: o.entryDoorWidth || '', height: o.entryDoorHeight || '' } }));

    // ── Extra fields captured by the app (write only if the column exists).
    //    Add these headers to the CRM sheet to capture them.
    put(['ORDER TYPE', 'B2C/B2B', 'ORDER CATEGORY'], o.orderType || 'B2C');
    put(['MARRIAGE BOOKING', 'MARRIAGE ORDER', 'WEDDING BOOKING'], (o.marriageBooking === true || /^(yes|true|y|1)$/i.test(String(o.marriageBooking || ''))) ? 'YES' : '');
    put(['LEAD SOURCE'], o.awareness || '');            // renamed field — alias of "How did they come to know…"
    put(['CUSTOMER GST NO', 'CUSTOMER GSTIN', 'GST NO', 'GSTIN'], o.gstNumber || '');
    put(['ALT PHONE', 'ALTERNATE PHONE', 'ALT CONTACT NUMBER', 'ALTERNATE CONTACT NUMBER'], o.alt || '');
    put(['BILLING ADDRESS'], o.billing || '');
    put(['DELIVERY ADDRESS'], o.delivery || '');
    put(['PINCODE', 'PIN CODE', 'DELIVERY PINCODE', 'DELIVERY PIN CODE'], o.pincode || '');
    put(['BILLING PINCODE', 'BILLING PIN CODE'], o.billingPincode || '');
    put(['FLOOR'], o.floor || '');
    put(['LANDMARK'], o.landmark || '');
    put(['LIFT AVAILABLE', 'LIFT AVAILABLE?'], o.liftAvailable || '');
    // Contact details (order bought on behalf of someone else)
    put(['CONTACT PERSON NAME', 'CONTACT PERSON'], o.contactPersonName || '');
    put(['CONTACT PERSON NUMBER', 'CONTACT PERSON CONTACT NUMBER'], o.contactNumber || '');
    put(['CONTACT REMARK', 'CONTACT REMARKS'], o.contactRemark || '');
    // Write discounts as plain whole-number percents (40, not "40%"): a "%"
    // string makes Google Sheets store the underlying fraction (0.40), which
    // then reads back as 0.4% and mis-scales the discount on reopen.
    put(['ORDER DISCOUNT %', 'ADDITIONAL ORDER DISCOUNT %', 'ORDER DISCOUNT'], (parseFloat(o.orderDiscount) || 0) || '');
    put(['ITEM DISCOUNT %', 'PER ITEM DISCOUNT %', 'ITEM DISC %'], (parseFloat(it.disc) || 0) || '');
    put(['PAYMENT MODE'], o.paymentMode || '');
    put(['FOLLOW-UP DATE', 'FOLLOW UP DATE', 'FOLLOWUP DATE'], o.followUp || '');
    put(['SPECIFIC INSTRUCTION', 'INSTALLATION NOTE', 'INSTALL NOTE'], o.installNote || '');
    // Money receipts — up to 3 no + date pairs (updatable over time)
    var mrs = Array.isArray(o.moneyReceipts) ? o.moneyReceipts : [];
    var mr1 = mrs[0] || { no: o.receiptNo || '', date: '' };
    var mr2 = mrs[1] || { no: '', date: '' };
    var mr3 = mrs[2] || { no: '', date: '' };
    put(['MONEY RECEIPT NO 1', 'MONEY RECEIPT NO', 'RECEIPT NO', 'RECEIPT NO.', 'RECEIPT NO & DATE'], mr1.no || '');
    put(['MONEY RECEIPT DATE 1', 'MONEY RECEIPT DATE', 'RECEIPT DATE'], mr1.date || '');
    put(['MONEY RECEIPT NO 2'], mr2.no || '');
    put(['MONEY RECEIPT DATE 2'], mr2.date || '');
    put(['MONEY RECEIPT AMT 2'], Number(mr2.amt) || 0);
    put(['MONEY RECEIPT NO 3'], mr3.no || '');
    put(['MONEY RECEIPT DATE 3'], mr3.date || '');
    put(['MONEY RECEIPT AMT 3'], Number(mr3.amt) || 0);
    // Delivery challan (B2B orders) — no + date. The challan amount is the earnest
    // (ADV RECEIVED), written alongside the money-receipt amount above.
    put(['CHALLAN NO', 'CHALLAN NO.', 'DELIVERY CHALLAN NO', 'CHALLAN NUMBER'], o.challanNo || '');
    put(['CHALLAN DATE', 'DELIVERY CHALLAN DATE'], o.challanDate || '');
    // Finance-scheme (Bajaj / Pine Labs EMI) Godrej reimbursement (order-level — first row only).
    if (i === 0) {
      put(['GODREJ REIMBURSEMENT', 'REIMBURSEMENT FROM GODREJ'], Number(o.godrejReimbursement) || 0);
      put(['GODREJ REIMBURSEMENT DATE', 'REIMBURSEMENT FROM GODREJ DATE'], o.godrejReimbursementDate || '');
      // Pine Labs card detail(s) + Bajaj Finance EMI as one JSON blob.
      put(['FINANCE PAYMENT DATA', 'FINANCE SCHEME DATA', 'PAYMENT DETAILS JSON'], JSON.stringify({
        pineLabsCards: Array.isArray(o.pineLabsCards) ? o.pineLabsCards : [],
        bajajEmi: o.bajajEmi || ''
      }));
      // Complimentary gift(s) given with the order — stored as JSON so they show
      // again on reopen. The stock deduction + per-order log are handled separately
      // (see _commitGifts); this column is display-only round-trip data.
      var giftsArr = Array.isArray(o.gifts)
        ? o.gifts.filter(function(g){ return g && String(g.item || '').trim() && (_toInt(g.qty) > 0); })
                 .map(function(g){ return { item: String(g.item).trim(), qty: _toInt(g.qty), price: _toInt(g.price) }; })
        : [];
      put(['GIFTS GIVEN', 'GIFT ITEMS', 'GIFTS'], giftsArr.length ? JSON.stringify(giftsArr) : '');
    }
    // Installation Happy Code (order-level; written on every row like delivery status).
    put(['HAPPY CODE', 'INSTALLATION HAPPY CODE', 'ORDER HAPPY CODE'], o.happyCode || '');
    put(['HAPPY CODE DATE', 'INSTALLATION HAPPY CODE DATE'], o.happyCodeDate || '');
    put(CLOSED_DATE_H, o.orderClosedDate || '');      // set by _writeOrderToCRM
    put(['DELIVERY STATUS'], o.deliveryStatus || 'Pending');
    put(['ORDER FORM RECEIPT NO','ORDER FORM RECEIPT NO.','ORDER FORM RECEIPT'], o.orderFormReceiptNo || '');
    put(['SI NO', 'SI NO.'], o.slNo || '');
    // Manual order flag — replicated (paper) orders. Booking date is carried via
    // the DATE column; this flag lets the app keep its manual GST display on reopen.
    put(['MANUAL ORDER','IS MANUAL ORDER','MANUAL'], o.manualOrder ? 'Yes' : '');
    // Draft / Submitted lifecycle marker (blank for legacy rows).
    put(['ORDER STATUS','ORDER STAGE','DRAFT/SUBMITTED'], o.orderStatus ? String(o.orderStatus).toUpperCase() : '');
    // Per-item chosen delivery warehouse (KB / 34S) — printed on the sales copy.
    put(['WAREHOUSE','DELIVERY WAREHOUSE','ITEM WAREHOUSE'], it.whTag || '');
    // 4S warehouse sub-category (GD1 / GD2 / SHOWROOM) — blank for non-4S lines.
    put(['WAREHOUSE SUB','WAREHOUSE SUBCATEGORY','WH SUB'], it.whSub || '');
    // Upmods furniture type (Bed / Sofa / Dining / Dining Chair / Others).
    put(['UPMODS TYPE','UPMODS CATEGORY'], it.upmodsType || '');
    // After-sales service / issue tracking — order-level, written on every row so a
    // row scan (like delivery status) always finds it.
    put(['SERVICE FLAG','SERVICE REQUIRED','HAS SERVICE REQUEST'], o.serviceFlag ? 'Yes' : '');
    put(['SERVICE REQUEST NO','SERVICE REQ NO'], o.serviceReqNo || '');
    put(['SERVICE ISSUE','ISSUE DESCRIPTION','SERVICE ISSUE DESCRIPTION'], o.serviceIssue || '');
    put(['SERVICE RAISED DATE','ISSUE RAISED DATE','SERVICE REQUEST DATE'], o.serviceRaisedDate || '');
    put(['SERVICE ASSIGNEE','SERVICE OWNER','SERVICE HANDLED BY'], o.serviceAssignee || '');
    put(['SERVICE RESOLVED DATE','SERVICE RESOLUTION DATE'], o.serviceResolvedDate || '');
    put(['SERVICE STATUS','SERVICE REQUEST STATUS'], o.serviceStatus || '');
    put(['SERVICE HAPPY CODE','SERVICE RESOLUTION HAPPY CODE'], o.serviceHappyCode || '');
    // Dated service remarks and the partial-delivery list, so re-saving an order
    // (which cancelling an item does) doesn't wipe them.
    if (Array.isArray(o.serviceRemarks) && o.serviceRemarks.length)
      put(['SERVICE REMARKS DATA','SERVICE REMARKS'], JSON.stringify(o.serviceRemarks));
    if (/partial/i.test(String(o.deliveryStatus || '')) && Array.isArray(o.deliveredItems) && o.deliveredItems.length)
      put(['DELIVERED ITEMS DATA','DELIVERED ITEMS'], JSON.stringify(o.deliveredItems));

    // Linked (exchange) order details — order-level.
    put(XCH_H.REMARK, _txt(o.cancelRemark));
    put(XCH_H.RSO, _txt(o.rsoNo));
    put(XCH_H.NSO, _txt(o.nsoNo));
    put(XCH_H.OLD_NO, _txt(o.exchangeOfNo));
    put(XCH_H.OLD_INT, Number(o.exchangeOfInt) || '');
    if (i === 0) put(XCH_H.CREDIT, Number(o.exchangeOfNo || o.exchangeOfInt ? o.exchangeCredit : 0) || '');

    // A cancelled line: keep what it was, but zero every sales figure.
    if (i >= live.length) {
      put(XCH_H.STATUS, 'CANCELLED');
      put(XCH_H.QTY, qty);
      put(XCH_H.VALUE, _roundRs(lineNetX * 1.18));
      put(XCH_H.ON, it.cancelledOn || '');
      put(['QTY'], 0);
      put(['GROSS ORDER VALUE(MRP)'], 0);
      put(CRM_H.AMOUNT, 0);
      put(['DISCOUNT GIVEN'], 0);
      put(['CROSS CHECK GROSS AMT (Order Value Without Tax)', 'CROSS CHECK GROSS AMT'], 0);
      put(['DELIVERY REMARKS(DELIVERED/PENDING)', 'DELIVERY REMARKS'], 'Cancelled');
      put(['DELIVERY STATUS'], 'Cancelled');
    }

    out.push(row);
  }

  // Reconcile the summed per-line AMOUNTs to the single authoritative order total the
  // app displayed and the customer paid against (o.totalWithTax). The per-line GST is
  // carved out and folded back in at the whole rupee, so the sheet's line-by-line sum
  // can drift ±1–2 from the app's total — which then surfaces as a phantom ₹1–₹2
  // balance in every downstream report. Nudge the last line by that small drift so
  // ORDER AMOUNT on the sheet equals the collected amount exactly. Only a GST-rounding
  // drift is absorbed; a materially different total (real pricing change) is left alone.
  var cAmtR = colOf(CRM_H.AMOUNT);
  var want  = Math.round(Number(o.totalWithTax) || 0);
  if (cAmtR >= 0 && want > 0 && out.length) {
    var sum = 0;
    for (var s = 0; s < out.length; s++) sum += Number(out[s][cAmtR]) || 0;
    var diff = want - sum;
    if (diff !== 0 && Math.abs(diff) <= 2 * live.length + 2) {
      var lastLive = out[live.length - 1];   // never a cancelled line
      lastLive[cAmtR] = (Number(lastLive[cAmtR]) || 0) + diff;
    }
  }

  return out;
}

// Force the DATE OF BIRTH / MARRIAGE ANNIVERSARY cells of an order's rows to plain
// text and (re)write the day+month string. We now capture only "DD/MM" (the year is
// intentionally not stored); if these cells stayed date-formatted, Sheets would
// silently coerce "20/07" into a real date and reintroduce a year. Setting the
// number format to text first keeps the stored value exactly as the app sent it.
function _stampDayMonthText(sh, colOf, firstRow, numRows, dob, anniv) {
  if (numRows <= 0) return;
  var pairs = [
    [colOf(['DATE OF BIRTH', 'DOB']), String(dob || '')],
    [colOf(['MARRIAGE ANNIVERSARY', 'MARRIAGE ANNIVERSARY DATE', 'ANNIVERSARY']), String(anniv || '')]
  ];
  for (var p = 0; p < pairs.length; p++) {
    var ci = pairs[p][0];
    if (ci < 0) continue;
    try {
      var rng = sh.getRange(firstRow, ci + 1, numRows, 1);
      rng.setNumberFormat('@');           // plain text — never parse "20/07" as a date
      var vals = [];
      for (var r = 0; r < numRows; r++) vals.push([pairs[p][1]]);
      rng.setValues(vals);
    } catch (e) { /* missing column / protected range — skip */ }
  }
}

// ─── UPDATE WON ───────────────────────────────────────────────────────────────
// Writes the WON onto every CRM row of the order (matched by ORDER NO or
// INTERNAL ODER NO). WON == Godrej SO No, so it lands in the "GODREJ SO NO" column
// (or a "WON" column if one exists).
function handleUpdateWON(body) {
  var orderNo    = String(body.orderNo    || '').trim();
  var internalNo = Number(body.internalNo || 0);
  var won        = String(body.won        || '').trim().toUpperCase();
  var updatedBy  = String(body.updatedBy  || '');
  // Optional: 0-based indexes (in sheet/item order) of the items this WON
  // applies to. Omitted / empty → apply to every item of the order.
  var itemIndexes = Array.isArray(body.itemIndexes)
    ? body.itemIndexes.map(function(n){ return Number(n); }).filter(function(n){ return !isNaN(n); })
    : null;
  if (!won) return { ok: false, error: 'WON number is required.' };

  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }

  var C     = _crmCols(sh);
  var colOf = C.colOf;
  var ncol  = C.header.length;

  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cIntNo   = colOf(CRM_H.INT_NO);
  var cWon     = colOf(CRM_H.WON);
  var cXStat   = colOf(XCH_H.STATUS);   // cancelled lines keep the WON they had
  if (cWon < 0) return { ok: false, error: 'No "Godrej SO No" (WON) column found in the CRM sheet.' };

  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'Order not found: ' + orderNo };
  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();

  // Collect the order's rows in sheet order.
  var matchRows = [];
  for (var i = 0; i < data.length; i++) {
    var matchOrder = cOrderNo >= 0 && orderNo    && String(data[i][cOrderNo] || '').trim() === orderNo;
    var matchInt   = cIntNo   >= 0 && internalNo && Number(data[i][cIntNo]) === internalNo;
    if ((matchOrder || matchInt) && !_isCancelledRow(data[i], cXStat)) matchRows.push(i);
  }
  if (!matchRows.length) return { ok: false, error: 'Order not found: ' + orderNo };

  var updated = 0;
  for (var k = 0; k < matchRows.length; k++) {
    // When a subset was requested, only stamp the selected item positions.
    if (itemIndexes && itemIndexes.length && itemIndexes.indexOf(k) === -1) continue;
    sh.getRange(matchRows[k] + 2, cWon + 1).setValue(won);
    updated++;
  }
  if (!updated) return { ok: false, error: 'No matching items to update for order: ' + orderNo };
  _appendLog(updatedBy, orderNo, 'UPDATE_WON', 'WON: ' + won + (itemIndexes ? ' items:' + itemIndexes.join(',') : ''));
  return { ok: true, rows: updated };
}

// ─── UPDATE DELIVERY STATUS ────────────────────────────────────────────────────
// Sets the "DELIVERY REMARKS(DELIVERED/PENDING)" column for every row of an order.
// Called by the salesperson once an order has physically been delivered.
function handleUpdateDelivery(body) {
  var orderNo    = String(body.orderNo    || '').trim();
  var internalNo = Number(body.internalNo || 0);
  var status     = String(body.deliveryStatus || body.status || '').trim();
  var updatedBy  = String(body.updatedBy  || '');
  var happyCode  = String(body.happyCode || '').trim();
  if (!status) return { ok: false, error: 'Delivery status is required.' };
  // Moving an order to "Installation Done" (i.e. marking it Completed) requires a
  // Happy Code — the code the customer shares once installation is complete —
  // EXCEPT for a pure-4S order, which is marked Installed directly (see below).
  var needsHappy = /installation done/i.test(status);

  // Partial Delivery: the app sends `deliveredItems` — the list of item signatures
  // that have physically been delivered. Persist it as JSON so the remaining items
  // can be shown as "Pending for Delivery". Any non-partial status clears the list.
  var isPartial = /partial/i.test(status);
  var deliveredJson = '';
  if (isPartial && body.deliveredItems != null) {
    try { deliveredJson = JSON.stringify(body.deliveredItems); } catch (e) { deliveredJson = ''; }
  }

  // "Rescheduled for Delivery": the app sends `plannedDly` — the new planned
  // delivery date (yyyy-mm-dd). When present, overwrite the "CUSTOMER DELIVERY
  // DATE (TO BE)" column so the new date shows everywhere (order card, MIS
  // reminders). Any status may carry a new date; we only write it when supplied.
  var newDate = String(body.plannedDly || '').trim();

  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }

  // Make sure the DELIVERED ITEMS / HAPPY CODE columns exist before we try to write.
  if (isPartial || needsHappy || /^delivered/i.test(status)) { try { _ensureCrmColumns(sh); } catch (e) {} }

  var C     = _crmCols(sh);
  var colOf = C.colOf;
  var ncol  = C.header.length;

  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cIntNo   = colOf(CRM_H.INT_NO);
  var cDeliv   = colOf(CRM_H.DELIVERY);
  var cDelItems= colOf(['DELIVERED ITEMS DATA', 'DELIVERED ITEMS']);
  var cPlanned = colOf(['CUSTOMER DELIVERY DATE (TO BE)']);
  var cHappy   = colOf(['HAPPY CODE', 'INSTALLATION HAPPY CODE', 'ORDER HAPPY CODE']);
  var cHappyDt = colOf(['HAPPY CODE DATE', 'INSTALLATION HAPPY CODE DATE']);
  // Per-item delivery warehouse — used to detect a pure-4S order below.
  var cIWh     = colOf(['WAREHOUSE', 'DELIVERY WAREHOUSE', 'ITEM WAREHOUSE']);
  var cXStat   = colOf(XCH_H.STATUS);   // cancelled lines stay "Cancelled"
  var cClosedDt= colOf(CLOSED_DATE_H);
  // Order type (B2C / B2B) — a B2B order skips the Happy Code, like a pure-4S order.
  var cOrdType = colOf(['ORDER TYPE', 'B2C/B2B', 'ORDER CATEGORY']);
  var _tzD = (function(){ try { return sh.getParent().getSpreadsheetTimeZone() || Session.getScriptTimeZone(); } catch (e) { return Session.getScriptTimeZone(); } })();
  var todayD = _fmtDate(new Date(), _tzD, 'yyyy-MM-dd');
  if (cDeliv < 0) return { ok: false, error: 'No "Delivery Remarks" column found in the CRM sheet.' };

  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'Order not found: ' + orderNo };
  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();

  // Two kinds of order are marked "Installation Done" directly — no Happy Code:
  //   • a pure-4S order (every line shipped from the 4Sinteriors '4S' warehouse), and
  //   • a B2B order (ORDER TYPE = B2B).
  // Mirrors the client isFourSOrder() / isB2B() gate so the two stay in lock-step.
  // Any 34S / KB line makes a non-B2B order a franchise order, which still needs a
  // Happy Code as before.
  var fourSLines = 0, allFourS = true, isB2BOrder = false;
  {
    for (var q = 0; q < data.length; q++) {
      var qO = cOrderNo >= 0 && orderNo    && String(data[q][cOrderNo] || '').trim() === orderNo;
      var qI = cIntNo   >= 0 && internalNo && Number(data[q][cIntNo]) === internalNo;
      if (!(qO || qI) || _isCancelledRow(data[q], cXStat)) continue;
      fourSLines++;
      if (!(cIWh >= 0 && _isFourS(data[q][cIWh]))) allFourS = false;
      if (cOrdType >= 0 && String(data[q][cOrdType] || '').trim().toUpperCase() === 'B2B') isB2BOrder = true;
    }
    if (isB2BOrder || (fourSLines > 0 && allFourS)) needsHappy = false;
  }

  // Gate "Installation Done": require a Happy Code (supplied now, or already stored
  // on the order). Without it the delivery status is NOT allowed to change.
  if (needsHappy) {
    var storedHappy = '';
    if (cHappy >= 0) {
      for (var h = 0; h < data.length; h++) {
        var mO = cOrderNo >= 0 && orderNo    && String(data[h][cOrderNo] || '').trim() === orderNo;
        var mI = cIntNo   >= 0 && internalNo && Number(data[h][cIntNo]) === internalNo;
        if ((mO || mI) && String(data[h][cHappy] || '').trim()) { storedHappy = String(data[h][cHappy]).trim(); break; }
      }
    }
    happyCode = happyCode || storedHappy;
    if (!happyCode) return { ok: false, error: 'A Happy Code is required to mark an order "Installation Done".' };
  }

  var updated = 0;
  var pureFourS = fourSLines > 0 && allFourS;
  var nowClosed = _isClosedStatus(status, pureFourS);
  for (var i = 0; i < data.length; i++) {
    var matchOrder = cOrderNo >= 0 && orderNo    && String(data[i][cOrderNo] || '').trim() === orderNo;
    var matchInt   = cIntNo   >= 0 && internalNo && Number(data[i][cIntNo]) === internalNo;
    if ((matchOrder || matchInt) && !_isCancelledRow(data[i], cXStat)) {
      sh.getRange(i + 2, cDeliv + 1).setValue(status);
      // Closing date: stamped the day the order becomes closed, cleared if reopened.
      if (cClosedDt >= 0) {
        if (!nowClosed) { if (data[i][cClosedDt]) sh.getRange(i + 2, cClosedDt + 1).setValue(''); }
        else if (!_isClosedStatus(data[i][cDeliv], pureFourS)) sh.getRange(i + 2, cClosedDt + 1).setValue(todayD);
      }
      // Store the delivered-items list on partial delivery; clear it otherwise.
      if (cDelItems >= 0) sh.getRange(i + 2, cDelItems + 1).setValue(isPartial ? deliveredJson : '');
      // Stamp the new planned delivery date when the app sent one (reschedule).
      if (newDate && cPlanned >= 0) sh.getRange(i + 2, cPlanned + 1).setValue(newDate);
      // Persist the Happy Code on Installation Done, and stamp the date it was
      // recorded (only if not already set) so the league's automatic happy-calling
      // point lands in the right week.
      if (needsHappy && cHappy >= 0) sh.getRange(i + 2, cHappy + 1).setValue(happyCode);
      if (needsHappy && cHappyDt >= 0 && !String(data[i][cHappyDt] || '').trim()) sh.getRange(i + 2, cHappyDt + 1).setValue(todayD);
      updated++;
    }
  }
  if (!updated) return { ok: false, error: 'Order not found: ' + orderNo };
  _appendLog(updatedBy, orderNo, 'UPDATE_DELIVERY', 'Delivery: ' + status + (newDate ? ' · new date ' + newDate : '') + (needsHappy ? ' · happy ' + happyCode : ''));
  return { ok: true, rows: updated };
}

// ─── UPDATE SERVICE REQUEST ───────────────────────────────────────────────────
// Flags (or updates) an after-sales service request on an order — e.g. a product
// found damaged/defective at installation. Writes the service columns onto every
// CRM row of the order (matched by ORDER NO or INTERNAL ODER NO), mirroring how the
// delivery status is stored, so the flag survives a re-save and shows on reopen.
function handleUpdateService(body) {
  var orderNo    = String(body.orderNo    || '').trim();
  var internalNo = Number(body.internalNo || 0);
  var updatedBy  = String(body.updatedBy  || '');
  if (!orderNo && !internalNo) return { ok: false, error: 'Order identifier is required.' };

  var flagOn   = /^(yes|true|1)$/i.test(String(body.serviceFlag)) || !!body.serviceFlag;
  var issue    = String(body.serviceIssue || '').trim();
  var raised   = String(body.serviceRaisedDate || '').trim();
  var assignee = String(body.serviceAssignee || '').trim();
  var resolved = String(body.serviceResolvedDate || '').trim();
  var status   = String(body.serviceStatus || '').trim();
  var happyCode= String(body.happyCode || body.serviceHappyCode || '').trim();
  // Sensible defaults: raising a request with no explicit status/date fills them in.
  if (flagOn && !status)  status = resolved ? 'Resolved' : 'Open';
  if (flagOn && !raised)  raised = _fmtDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  if (!flagOn) { issue = ''; raised = ''; assignee = ''; resolved = ''; status = ''; }

  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }
  try { _ensureCrmColumns(sh); } catch (e) {}

  var C = _crmCols(sh), colOf = C.colOf, ncol = C.header.length;
  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cIntNo   = colOf(CRM_H.INT_NO);
  var cFlag  = colOf(['SERVICE FLAG','SERVICE REQUIRED','HAS SERVICE REQUEST']);
  var cReqNo = colOf(['SERVICE REQUEST NO','SERVICE REQ NO']);
  var cIssue = colOf(['SERVICE ISSUE','ISSUE DESCRIPTION','SERVICE ISSUE DESCRIPTION']);
  var cRais  = colOf(['SERVICE RAISED DATE','ISSUE RAISED DATE','SERVICE REQUEST DATE']);
  var cOwn   = colOf(['SERVICE ASSIGNEE','SERVICE OWNER','SERVICE HANDLED BY']);
  var cResl  = colOf(['SERVICE RESOLVED DATE','SERVICE RESOLUTION DATE']);
  var cStat  = colOf(['SERVICE STATUS','SERVICE REQUEST STATUS']);
  var cHappy = colOf(['SERVICE HAPPY CODE','SERVICE RESOLUTION HAPPY CODE']);
  var cRem   = colOf(['SERVICE REMARKS DATA','SERVICE REMARKS']);
  if (cFlag < 0) return { ok: false, error: 'Service columns are missing from the CRM sheet.' };

  // A dated remark to append to the timeline (optional). Computed once from the
  // first matching row's existing history, then written to every row of the order.
  var newRemark = String(body.serviceNewRemark || body.newRemark || '').trim();
  var today = _fmtDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var remarksJson = null;

  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'Order not found: ' + orderNo };
  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();

  // Look across the order's rows for an existing service-request number and happy
  // code (both order-level, mirrored on every row).
  var existingReqNo = '', existingHappy = '';
  for (var s = 0; s < data.length; s++) {
    var sO = cOrderNo >= 0 && orderNo    && String(data[s][cOrderNo] || '').trim() === orderNo;
    var sI = cIntNo   >= 0 && internalNo && Number(data[s][cIntNo]) === internalNo;
    if (!sO && !sI) continue;
    if (!existingReqNo && cReqNo >= 0 && String(data[s][cReqNo] || '').trim()) existingReqNo = String(data[s][cReqNo]).trim();
    if (!existingHappy && cHappy >= 0 && String(data[s][cHappy] || '').trim()) existingHappy = String(data[s][cHappy]).trim();
  }
  // Service-request number. Raising a request requires one — the number entered in
  // the app (e.g. from the Godrej after-sales portal) is used; an already-stored
  // number is kept, and a running SR-000X is auto-issued only as a fallback.
  var suppliedReqNo = String(body.serviceReqNo || '').trim();
  var reqNo = flagOn ? (suppliedReqNo || existingReqNo) : '';
  if (flagOn && !reqNo) reqNo = _nextServiceReqNo();
  if (!flagOn) reqNo = '';   // clearing the request wipes its number too
  // Resolving requires a Happy Code (supplied now or already stored).
  if (flagOn && /resolved/i.test(status)) {
    happyCode = happyCode || existingHappy;
    if (!happyCode) return { ok: false, error: 'A Happy Code is required to resolve a service request.' };
  }
  if (!flagOn) happyCode = '';

  var updated = 0;
  for (var i = 0; i < data.length; i++) {
    var matchOrder = cOrderNo >= 0 && orderNo    && String(data[i][cOrderNo] || '').trim() === orderNo;
    var matchInt   = cIntNo   >= 0 && internalNo && Number(data[i][cIntNo]) === internalNo;
    if (!matchOrder && !matchInt) continue;
    var rowN = i + 2;
    sh.getRange(rowN, cFlag + 1).setValue(flagOn ? 'Yes' : '');
    if (cReqNo >= 0) sh.getRange(rowN, cReqNo + 1).setValue(reqNo);
    if (cHappy >= 0) sh.getRange(rowN, cHappy + 1).setValue(happyCode);
    if (cIssue >= 0) sh.getRange(rowN, cIssue + 1).setValue(issue);
    if (cRais  >= 0) sh.getRange(rowN, cRais  + 1).setValue(raised);
    if (cOwn   >= 0) sh.getRange(rowN, cOwn   + 1).setValue(assignee);
    if (cResl  >= 0) sh.getRange(rowN, cResl  + 1).setValue(resolved);
    if (cStat  >= 0) sh.getRange(rowN, cStat  + 1).setValue(status);
    if (cRem   >= 0) {
      if (!flagOn) {
        sh.getRange(rowN, cRem + 1).setValue('');   // clearing the request wipes its history
      } else if (newRemark) {
        if (remarksJson === null) {
          var rem = [];
          try { var a = JSON.parse(String(data[i][cRem] || '')); if (Array.isArray(a)) rem = a; } catch (e) {}
          rem.push({ date: today, text: newRemark, by: updatedBy });
          remarksJson = JSON.stringify(rem);
        }
        sh.getRange(rowN, cRem + 1).setValue(remarksJson);
      }
    }
    updated++;
  }
  if (!updated) return { ok: false, error: 'Order not found: ' + orderNo };
  _appendLog(updatedBy, orderNo, 'UPDATE_SERVICE', (reqNo ? reqNo + ' · ' : '') + (flagOn ? (status || 'Open') : 'Cleared') + (issue ? ' · ' + issue.slice(0, 60) : ''));
  return { ok: true, rows: updated, serviceReqNo: reqNo };
}

// ─── MANUAL SERVICE REQUESTS ──────────────────────────────────────────────────
// Standalone service requests for orders booked ON PAPER before the app existed
// (pre-July manual bookings that are not in the CRM). They live in their own tab
// in the CRM spreadsheet — one row per request — so they can be tracked exactly
// like the order-based ones: an identifying detail (order no / SO no / customer /
// contact), a status (Open → Resolved) and a dated remarks timeline.
var MANUAL_SVC_TAB    = 'MANUAL_SERVICE_REQUESTS';
var MANUAL_SVC_HEADER = ['SR NO','ID','ORDER NO','SO NO','CUSTOMER NAME','CONTACT NUMBER','STATUS','HAPPY CODE','CREATED DATE','RESOLVED DATE','CREATED BY','REMARKS DATA'];

function _svcTz(sh) {
  try { return sh.getParent().getSpreadsheetTimeZone() || Session.getScriptTimeZone(); }
  catch (e) { return Session.getScriptTimeZone(); }
}

// A single, showroom-wide running sequence for service-request numbers (SR-0001,
// SR-0002 …), shared by BOTH the manual (paper-order) requests and the order-based
// ones, so every service request carries one unique human-readable number. Backed
// by a Script Property counter and guarded by a short lock against double-issue.
function _nextServiceReqNo() {
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(10000); } catch (e) {}
  try {
    var props = PropertiesService.getScriptProperties();
    var n = parseInt(props.getProperty('SVC_REQ_SEQ') || '0', 10) || 0;
    n += 1;
    props.setProperty('SVC_REQ_SEQ', String(n));
    return 'SR-' + ('0000' + n).slice(-4);
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Open (and, when `create` is true, lazily create + header) the manual-request tab.
function _openManualSvcSheet(create) {
  var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
  var sh = ss.getSheetByName(MANUAL_SVC_TAB);
  if (!sh && create) {
    sh = ss.insertSheet(MANUAL_SVC_TAB);
    sh.getRange(1, 1, 1, MANUAL_SVC_HEADER.length).setValues([MANUAL_SVC_HEADER]);
    try { sh.getRange(1, 1, 1, MANUAL_SVC_HEADER.length).setFontWeight('bold'); } catch (e) {}
    try { sh.setFrozenRows(1); } catch (e) {}
  } else if (sh && create) {
    // Append any header columns added in later versions (SR NO, HAPPY CODE) so an
    // existing tab keeps working without a manual migration.
    try {
      var lastCol = Math.max(1, sh.getLastColumn());
      var hdr = sh.getRange(1, 1, 1, lastCol).getValues()[0];
      var have = {};
      for (var c = 0; c < hdr.length; c++) { var k = _crmKey(hdr[c]); if (k) have[k] = true; }
      var missing = [];
      for (var m = 0; m < MANUAL_SVC_HEADER.length; m++) {
        if (!have[_crmKey(MANUAL_SVC_HEADER[m])]) missing.push(MANUAL_SVC_HEADER[m]);
      }
      if (missing.length) {
        sh.getRange(1, hdr.length + 1, 1, missing.length).setValues([missing]);
        try { sh.getRange(1, 1, 1, hdr.length + missing.length).setFontWeight('bold'); } catch (e) {}
      }
    } catch (e) {}
  }
  return sh;
}

// Header→column resolver for the manual-request tab (tolerant of column reorder).
function _manualSvcCols(sh) {
  var lastCol = Math.max(1, sh.getLastColumn());
  var header  = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var idx = {};
  for (var c = 0; c < header.length; c++) { var k = _crmKey(header[c]); if (k && idx[k] === undefined) idx[k] = c; }
  return {
    header: header,
    col: function (name) { var ci = idx[_crmKey(name)]; return ci === undefined ? -1 : ci; }
  };
}

// List all manual (paper-order) service requests.
function handleListServiceRequests() {
  var sh;
  try { sh = _openManualSvcSheet(false); } catch (e) { return { ok: false, error: e.message }; }
  if (!sh) return { ok: true, requests: [] };
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: true, requests: [] };

  var C = _manualSvcCols(sh), ncol = C.header.length;
  var cSr = C.col('SR NO'), cId = C.col('ID'), cOrd = C.col('ORDER NO'), cSo = C.col('SO NO'),
      cCust = C.col('CUSTOMER NAME'), cPh = C.col('CONTACT NUMBER'), cStat = C.col('STATUS'),
      cHappy = C.col('HAPPY CODE'),
      cCr = C.col('CREATED DATE'), cRes = C.col('RESOLVED DATE'), cBy = C.col('CREATED BY'),
      cRem = C.col('REMARKS DATA');

  var tz = _svcTz(sh);
  function ds(v) {
    if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'yyyy-MM-dd');
    return String(v == null ? '' : v).trim();
  }

  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();
  var out = [];
  for (var i = 0; i < data.length; i++) {
    var r = data[i];
    var id = cId >= 0 ? String(r[cId] || '').trim() : '';
    if (!id) continue;
    var rem = [];
    if (cRem >= 0) { try { var a = JSON.parse(String(r[cRem] || '')); if (Array.isArray(a)) rem = a; } catch (e) {} }
    out.push({
      id: id,
      srNo:     cSr   >= 0 ? String(r[cSr]   || '').trim() : '',
      no:       cOrd  >= 0 ? String(r[cOrd]  || '').trim() : '',
      soNo:     cSo   >= 0 ? String(r[cSo]   || '').trim() : '',
      customer: cCust >= 0 ? String(r[cCust] || '').trim() : '',
      phone:    cPh   >= 0 ? String(r[cPh]   || '').trim() : '',
      serviceStatus:       (cStat >= 0 ? String(r[cStat] || '').trim() : '') || 'Open',
      serviceHappyCode:    cHappy >= 0 ? String(r[cHappy] || '').trim() : '',
      serviceRaisedDate:   ds(cCr  >= 0 ? r[cCr]  : ''),
      serviceResolvedDate: ds(cRes >= 0 ? r[cRes] : ''),
      createdBy:  cBy >= 0 ? String(r[cBy] || '').trim() : '',
      serviceRemarks: rem
    });
  }
  return { ok: true, requests: out };
}

// Create a manual (paper-order) service request. Needs at least one identifying
// detail; starts Open with an optional first remark on its timeline.
function handleCreateServiceRequest(body) {
  var orderNo  = String(body.orderNo  || '').trim();
  var soNo     = String(body.soNo     || '').trim();
  var customer = String(body.customer || '').trim();
  var phone    = String(body.phone    || '').trim();
  var remark   = String(body.remark   || '').trim();
  var by       = String(body.createdBy || body.updatedBy || '').trim();
  if (!orderNo && !soNo && !customer && !phone)
    return { ok: false, error: 'Enter at least an order no, SO no, customer name or contact number.' };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh;
    try { sh = _openManualSvcSheet(true); } catch (e) { return { ok: false, error: e.message }; }
    var tz = _svcTz(sh);
    var today = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
    var id = 'MSR-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    var remarks = [];
    if (remark) remarks.push({ date: today, text: remark, by: by });

    // The service request number entered in the app (e.g. from the Godrej after-sales
    // portal) is used; a running SR-000X is auto-issued only as a fallback.
    var srNo = String(body.srNo || body.serviceReqNo || '').trim() || _nextServiceReqNo();
    var C = _manualSvcCols(sh), ncol = C.header.length;
    var row = new Array(ncol);
    for (var k = 0; k < ncol; k++) row[k] = '';
    function put(name, val) { var ci = C.col(name); if (ci >= 0) row[ci] = val; }
    put('SR NO', srNo);
    put('ID', id);
    put('ORDER NO', orderNo);
    put('SO NO', soNo);
    put('CUSTOMER NAME', customer);
    put('CONTACT NUMBER', phone);
    put('STATUS', 'Open');
    put('HAPPY CODE', '');
    put('CREATED DATE', today);
    put('RESOLVED DATE', '');
    put('CREATED BY', by);
    put('REMARKS DATA', JSON.stringify(remarks));
    sh.appendRow(row);

    _appendLog(by, orderNo || soNo || customer, 'CREATE_SERVICE_REQ', srNo + ' · ' + (customer || '') + (remark ? ' · ' + remark.slice(0, 60) : ''));
    return { ok: true, id: id, srNo: srNo };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Update a manual service request: change its status (Open/Resolved) and/or
// append a dated remark to its timeline.
function handleUpdateServiceRequest(body) {
  var id = String(body.id || '').trim();
  if (!id) return { ok: false, error: 'Service request id is required.' };
  var status    = String(body.serviceStatus || '').trim();
  var happyCode = String(body.happyCode || body.serviceHappyCode || '').trim();
  var newRemark = String(body.serviceNewRemark || body.newRemark || '').trim();
  var by        = String(body.updatedBy || '').trim();

  var sh;
  try { sh = _openManualSvcSheet(true); } catch (e) { return { ok: false, error: e.message }; }
  if (!sh) return { ok: false, error: 'No service requests found.' };
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'Service request not found: ' + id };

  var C = _manualSvcCols(sh), ncol = C.header.length;
  var cId = C.col('ID'), cStat = C.col('STATUS'), cRes = C.col('RESOLVED DATE'), cRem = C.col('REMARKS DATA'),
      cHappy = C.col('HAPPY CODE');
  var tz = _svcTz(sh);
  var today = _fmtDate(new Date(), tz, 'yyyy-MM-dd');

  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();
  for (var i = 0; i < data.length; i++) {
    if (cId < 0 || String(data[i][cId] || '').trim() !== id) continue;
    var rowN = i + 2;
    // Resolving a service request requires a Happy Code — either supplied now or
    // already stored on the row. Without it the status is NOT allowed to move to
    // Resolved.
    if (/resolved/i.test(status)) {
      var existingHappy = cHappy >= 0 ? String(data[i][cHappy] || '').trim() : '';
      var useHappy = happyCode || existingHappy;
      if (!useHappy) return { ok: false, error: 'A Happy Code is required to resolve a service request.' };
      if (cHappy >= 0) sh.getRange(rowN, cHappy + 1).setValue(useHappy);
    }
    if (status && cStat >= 0) sh.getRange(rowN, cStat + 1).setValue(status);
    if (cRes >= 0 && status) {
      if (/resolved/i.test(status)) sh.getRange(rowN, cRes + 1).setValue(String(body.serviceResolvedDate || '').trim() || today);
      else                          sh.getRange(rowN, cRes + 1).setValue('');
    }
    if (newRemark && cRem >= 0) {
      var rem = [];
      try { var a = JSON.parse(String(data[i][cRem] || '')); if (Array.isArray(a)) rem = a; } catch (e) {}
      rem.push({ date: today, text: newRemark, by: by });
      sh.getRange(rowN, cRem + 1).setValue(JSON.stringify(rem));
    }
    _appendLog(by, id, 'UPDATE_SERVICE_REQ', (status || '') + (newRemark ? ' · ' + newRemark.slice(0, 60) : ''));
    return { ok: true };
  }
  return { ok: false, error: 'Service request not found: ' + id };
}

// Index tabs (inside the CRM spreadsheet) that list every historical order sheet
// to search for a returning customer. Each tab lists TAB NAMES across its columns
// — the franchise order sheets and the 4S order sheets, current + past years.
var CRM_SHEET_INDEX_TABS = ['SHEET_DETAILS', 'OLD_SHEET_DETAILS'];

// Broad header aliases used ONLY by the customer lookup, so a returning customer
// is found no matter how the phone / name column is labelled across the different
// franchise and 4S order sheets (current + past years).
var LOOKUP_PHONE_ALIASES = ['CONTACT NUMBER','CONTACT NO','CONTACT NO.','CONTACT','PHONE','PHONE NO','PHONE NO.','PHONE NUMBER','MOBILE','MOBILE NO','MOBILE NO.','MOBILE NUMBER','MOB NO','MOB','CUSTOMER CONTACT','CUSTOMER CONTACT NUMBER','CUSTOMER MOBILE','CUSTOMER PHONE','CUSTOMER NO','WHATSAPP','WHATSAPP NO','WHATSAPP NUMBER','CELL','CELL NO'];
var LOOKUP_ALT_ALIASES   = ['ALT PHONE','ALTERNATE PHONE','ALT CONTACT NUMBER','ALTERNATE CONTACT NUMBER','ALTERNATE MOBILE','ALT MOBILE','ALT CONTACT','SECONDARY CONTACT','SECONDARY MOBILE','ALTERNATE NUMBER','ALT NO'];
var LOOKUP_NAME_ALIASES  = ['CUSTOMER NAME','CUSTOMER','NAME','PARTY NAME','CLIENT NAME','NAME OF CUSTOMER','CUSTOMER FULL NAME'];

// Does a cell hold the target 10-digit number? Handles cells with MULTIPLE numbers
// (e.g. "7008859785/9668859768"), country codes and any separators, by splitting
// the cell into digit runs and comparing each run's last 10 digits.
function _lkPhoneMatches(v, target) {
  if (!target) return false;
  var parts = String(v == null ? '' : v).split(/[^0-9]+/);
  for (var i = 0; i < parts.length; i++) {
    var d = parts[i]; if (!d) continue;
    if (d.length > 10) d = d.slice(-10);
    if (d.length === 10 && d === target) return true;
  }
  return false;
}

// Build a header→column resolver from an arbitrary header row (used to detect the
// real header even when a sheet has title rows above it).
function _lkColOf(header) {
  var idx = {};
  for (var c = 0; c < header.length; c++) { var k = _crmKey(header[c]); if (k && idx[k] === undefined) idx[k] = c; }
  return function (cands) { for (var i = 0; i < cands.length; i++) { var ci = idx[_crmKey(cands[i])]; if (ci !== undefined) return ci; } return -1; };
}

// All tabs in the CRM spreadsheet that could hold orders — i.e. every tab EXCEPT
// the two index tabs. The whole spreadsheet is the order database (current + past
// years, franchise + 4S), so this needs no maintenance when a new year is added.
function _crmAllOrderSheets(ss) {
  var skip = {};
  for (var i = 0; i < CRM_SHEET_INDEX_TABS.length; i++) skip[String(CRM_SHEET_INDEX_TABS[i]).toUpperCase()] = true;
  var out = [];
  var shs = ss.getSheets();
  for (var j = 0; j < shs.length; j++) { if (!skip[shs[j].getName().toUpperCase()]) out.push(shs[j]); }
  return out;
}

// ─── LOOKUP CUSTOMER BY PHONE ─────────────────────────────────────────────────
// When a new order is being booked, the app sends the customer's mobile number
// here. We search EVERY order tab in the CRM spreadsheet (current + past years,
// franchise + 4S). For each tab we auto-detect the header row (so title rows above
// the header don't break it) and match the phone cell-by-cell (handling cells that
// hold two numbers). If found — a returning customer, no matter their 2nd/3rd/…
// order — we return the most recent profile so the order form can pre-fill it, plus
// `orderCount` = how many distinct past orders that number has across all sheets.
function handleLookupCustomer(p) {
  var phone = _digits10(p && p.phone);
  if (!phone) return { ok: true, found: false };

  var ss;
  try { ss = SpreadsheetApp.openById(CRM_SHEET_ID); }
  catch (e) { return { ok: false, error: e.message }; }

  var tz;
  try { tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone(); }
  catch (e) { tz = Session.getScriptTimeZone(); }
  function fmt(v) {
    if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'yyyy-MM-dd');
    return String(v == null ? '' : v).trim();
  }

  var sheets = _crmAllOrderSheets(ss);
  var best = null, bestDate = null, orders = {}, scanned = [];

  for (var si = 0; si < sheets.length; si++) {
   try {
    var sh = sheets[si];
    if (sh.getLastRow() < 2 || sh.getLastColumn() < 1) continue;
    var values = sh.getDataRange().getValues();

    // Auto-detect the header row: the first of the top rows that carries a phone or
    // name column. This survives title / merged rows above the real header.
    var hIdx = -1, colOf = null;
    var scanMax = Math.min(values.length, 20);
    for (var h = 0; h < scanMax; h++) {
      var cand = _lkColOf(values[h]);
      if (cand(LOOKUP_PHONE_ALIASES) >= 0 || cand(LOOKUP_NAME_ALIASES) >= 0) { hIdx = h; colOf = cand; break; }
    }
    if (hIdx < 0) continue;   // not an order sheet

    var cPhone = colOf(LOOKUP_PHONE_ALIASES), cAlt = colOf(LOOKUP_ALT_ALIASES), cCust = colOf(LOOKUP_NAME_ALIASES);
    var cOrderNo = colOf(CRM_H.ORDER_NO), cDate = colOf(CRM_H.DATE);
    var cEmail = colOf(['EMAIL ADDRESS','EMAIL','E-MAIL','EMAIL ID']);
    var cGst   = colOf(['CUSTOMER GST NO','CUSTOMER GSTIN','GST NO','GSTIN','GST NUMBER']);
    var cBill  = colOf(['BILLING ADDRESS','BILL ADDRESS']);
    var cDelv  = colOf(['DELIVERY ADDRESS','ADDRESS','CUSTOMER ADDRESS','SHIPPING ADDRESS']);
    var cPincode = colOf(['PINCODE','PIN CODE','DELIVERY PINCODE','DELIVERY PIN CODE','PIN']);
    var cFloor = colOf(['FLOOR']), cLandmk = colOf(['LANDMARK','NEAREST LANDMARK']);
    var cDob   = colOf(['DATE OF BIRTH','DOB']);
    var cAnniv = colOf(['MARRIAGE ANNIVERSARY','MARRIAGE ANNIVERSARY DATE','ANNIVERSARY']);
    scanned.push(sh.getName());

    for (var i = hIdx + 1; i < values.length; i++) {
      var r = values[i];
      var matched = false;
      if (cPhone >= 0 && _lkPhoneMatches(r[cPhone], phone)) matched = true;
      else if (cAlt >= 0 && _lkPhoneMatches(r[cAlt], phone)) matched = true;
      else if (cPhone < 0 && cAlt < 0) {
        // Header found via the name column but no recognised phone column — brute
        // force every cell in the row for the number.
        for (var cc = 0; cc < r.length; cc++) { if (_lkPhoneMatches(r[cc], phone)) { matched = true; break; } }
      }
      if (!matched) continue;

      var name = cCust >= 0 ? String(r[cCust] || '').trim() : '';
      // Count distinct past orders. Prefer an order-no column; otherwise group the
      // per-item rows of one order by (date + name) so a 5-line order counts once.
      var oid = cOrderNo >= 0 ? String(r[cOrderNo] || '').trim() : '';
      if (!oid) oid = (cDate >= 0 ? fmt(r[cDate]) : '') + '~' + name;
      orders[sh.getName() + '|' + oid] = true;
      if (!name) continue;

      // Prefer the profile from the row with the newest ORDER DATE; a dated row
      // always beats an undated one; among undated rows keep the last one seen.
      var d = cDate >= 0 ? _parseCrmDate(r[cDate]) : null;
      var better = !best || (d && (!bestDate || d >= bestDate)) || (!d && !bestDate);
      if (!better) continue;
      best = {
        customer: name,
        alt:       cAlt   >= 0 ? String(r[cAlt]   || '').trim() : '',
        email:     cEmail >= 0 ? String(r[cEmail] || '').trim() : '',
        gstNumber: cGst   >= 0 ? String(r[cGst]   || '').trim() : '',
        billing:   cBill  >= 0 ? String(r[cBill]  || '').trim() : '',
        delivery:  cDelv  >= 0 ? String(r[cDelv]  || '').trim() : '',
        pincode:   cPincode >= 0 ? String(r[cPincode] || '').trim() : '',
        floor:     cFloor >= 0 ? String(r[cFloor] || '').trim() : '',
        landmark:  cLandmk>= 0 ? String(r[cLandmk]|| '').trim() : '',
        dob:         fmt(cDob   >= 0 ? r[cDob]   : ''),
        anniversary: fmt(cAnniv >= 0 ? r[cAnniv] : ''),
      };
      if (d) bestDate = d;
    }
   } catch (e) { /* skip an unreadable sheet and keep scanning the rest */ }
  }

  if (!best) return { ok: true, found: false, sheetsScanned: scanned };
  best.ok = true;
  best.found = true;
  best.phone = phone;
  best.orderCount = Object.keys(orders).length;
  best.sheetsScanned = scanned;
  return best;
}

// Normalise a phone value to its last 10 digits (drops +91 / spaces / dashes) so
// lookups match regardless of how the number was originally typed.
function _digits10(v) {
  var d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length > 10) d = d.slice(-10);
  return d.length === 10 ? d : '';
}

// ─── DELETE ORDER (admin only) ────────────────────────────────────────────────
// Removes every CRM row belonging to an order. Guarded server-side: the calling
// user's role is looked up from the same creds/staff sheets used for login, and
// the delete only proceeds when that role is 'admin'.
function handleDeleteOrder(body) {
  var orderNo    = String(body.orderNo || '').trim();
  var internalNo = Number(body.internalNo || 0);
  var by         = String(body.by || body.updatedBy || '').trim();

  if (_lookupRole(by) !== 'admin') {
    return { ok: false, error: 'Only an admin can delete orders.' };
  }
  if (!orderNo && !internalNo) return { ok: false, error: 'Order identifier is required.' };

  var sh;
  try { sh = _openCRMSheet(); }
  catch (e) { return { ok: false, error: e.message }; }

  var C     = _crmCols(sh);
  var colOf = C.colOf;
  var ncol  = C.header.length;

  var cOrderNo = colOf(CRM_H.ORDER_NO);
  var cIntNo   = colOf(CRM_H.INT_NO);

  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'Order not found: ' + orderNo };
  var data = sh.getRange(2, 1, lastRow - 1, ncol).getValues();

  // Collect matching sheet rows, then delete bottom-up so indexes stay valid.
  var rows = [];
  for (var i = 0; i < data.length; i++) {
    var matchOrder = cOrderNo >= 0 && orderNo    && String(data[i][cOrderNo] || '').trim() === orderNo;
    var matchInt   = cIntNo   >= 0 && internalNo && Number(data[i][cIntNo]) === internalNo;
    if (matchOrder || matchInt) rows.push(i + 2);
  }
  if (!rows.length) return { ok: false, error: 'Order not found: ' + orderNo };
  for (var j = rows.length - 1; j >= 0; j--) sh.deleteRow(rows[j]);

  // Put any home lockers this order had taken back into stock.
  try { _syncHomeLockers({}, orderNo, internalNo, []); } catch (e) {}
  try { _syncLinkedOrders(sh); } catch (e) {}

  _appendLog(by, orderNo, 'DELETE_ORDER', 'Deleted ' + rows.length + ' row(s)');
  return { ok: true, rows: rows.length };
}

// Look up a user's role by username from the same sheets login uses, WITHOUT a
// password (used to authorize server-side actions). Returns a normalised role
// ('sales' | 'manager' | 'admin'); defaults to 'sales' when not found.
function _lookupRole(username) {
  username = String(username || '').toLowerCase().trim();
  if (!username) return 'sales';

  function scanByHeaders(sh) {
    var rows = sh.getDataRange().getValues();
    if (rows.length < 2) return null;
    var hdr   = rows[0].map(function(c){ return String(c || '').toLowerCase().trim(); });
    var cUser = _hdrIdx(hdr, ['username', 'user name', 'user']);
    var cRole = _hdrIdx(hdr, ['role', 'user role', 'access', 'access level', 'designation']);
    if (cUser < 0) cUser = 1;
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][cUser] || '').toLowerCase().trim() === username) {
        var roleVal = (cRole >= 0 && cRole < rows[i].length) ? String(rows[i][cRole] || '').trim() : '';
        return _normRole(roleVal);
      }
    }
    return null;
  }

  try {
    var opsSS = _openOPS();
    if (opsSS) {
      var credsSh = opsSS.getSheetByName('APP_ORDERING_CREDS');
      if (credsSh) { var r = scanByHeaders(credsSh); if (r !== null) return r; }
      var staffSh = opsSS.getSheetByName('Staff');
      if (staffSh) {
        var rowsS = staffSh.getDataRange().getValues().slice(1);
        for (var i = 0; i < rowsS.length; i++) {
          if (String(rowsS[i][COL_USR.USERNAME] || '').toLowerCase().trim() === username) {
            return _normRole(rowsS[i][COL_USR.ROLE]);
          }
        }
      }
    }
  } catch (e) {}

  try {
    var masterStaff = _getSheet('Staff');
    if (masterStaff) {
      var rowsM = masterStaff.getDataRange().getValues().slice(1);
      for (var k = 0; k < rowsM.length; k++) {
        if (String(rowsM[k][COL_USR.USERNAME] || '').toLowerCase().trim() === username) {
          return _normRole(rowsM[k][COL_USR.ROLE]);
        }
      }
    }
  } catch (e) {}

  return 'sales';
}

// Look up a user's display NAME by username from the same sheets login uses
// (WITHOUT a password). Returns '' when not found. Mirrors _lookupRole.
function _lookupName(username) {
  username = String(username || '').toLowerCase().trim();
  if (!username) return '';

  function scanByHeaders(sh) {
    var rows = sh.getDataRange().getValues();
    if (rows.length < 2) return null;
    var hdr   = rows[0].map(function(c){ return String(c || '').toLowerCase().trim(); });
    var cUser = _hdrIdx(hdr, ['username', 'user name', 'user']);
    var cName = _hdrIdx(hdr, ['name', 'full name', 'display name', 'staff name']);
    if (cUser < 0) cUser = 1;
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][cUser] || '').toLowerCase().trim() === username) {
        return (cName >= 0 && cName < rows[i].length) ? String(rows[i][cName] || '').trim() : '';
      }
    }
    return null;
  }

  try {
    var opsSS = _openOPS();
    if (opsSS) {
      var credsSh = opsSS.getSheetByName('APP_ORDERING_CREDS');
      if (credsSh) { var r = scanByHeaders(credsSh); if (r !== null) return r; }
      var staffSh = opsSS.getSheetByName('Staff');
      if (staffSh) {
        var rowsS = staffSh.getDataRange().getValues().slice(1);
        for (var i = 0; i < rowsS.length; i++) {
          if (String(rowsS[i][COL_USR.USERNAME] || '').toLowerCase().trim() === username) {
            return String(rowsS[i][COL_USR.NAME] || '').trim();
          }
        }
      }
    }
  } catch (e) {}

  try {
    var masterStaff = _getSheet('Staff');
    if (masterStaff) {
      var rowsM = masterStaff.getDataRange().getValues().slice(1);
      for (var k = 0; k < rowsM.length; k++) {
        if (String(rowsM[k][COL_USR.USERNAME] || '').toLowerCase().trim() === username) {
          return String(rowsM[k][COL_USR.NAME] || '').trim();
        }
      }
    }
  } catch (e) {}

  return '';
}

// Resolve which lead register (LEADS_PEOPLE entry) a requester owns, so a
// salesperson can be authorized to act on their own leads. Matches the same way
// the client does: the user's display name (or, as a fallback, the raw
// identifier) contains one of the LEADS_PEOPLE names. Returns '' when none.
function _leadsPersonForUser(by) {
  var up = String(_lookupName(by) || by || '').trim().toUpperCase();
  return _leadsPersonFromName(up, _leadsPeople());
}

// Same matching rule as the client: a name that contains a known register name
// owns that register; otherwise the first word of the person's name becomes
// their own register (e.g. "Jitendra Kumar" → "JITENDRA"), so every salesperson
// gets a lead register automatically without a code change.
function _leadsPersonFromName(upName, people) {
  upName = String(upName || '').trim().toUpperCase();
  if (!upName) return '';
  for (var i = 0; i < people.length; i++) {
    if (upName.indexOf(people[i]) >= 0) return people[i];
  }
  var first = upName.split(/[^A-Z0-9]+/).filter(function (w) { return w; })[0] || '';
  return first;
}

// Every lead register: the core team plus any "<NAME> LEADS" tab that exists in
// the OPS sheet (tabs are created on a salesperson's first lead).
function _leadsPeople() {
  var out = LEADS_PEOPLE.slice();
  try {
    var ss = _openOPS();
    if (ss) {
      ss.getSheets().forEach(function (sh) {
        var m = String(sh.getName() || '').trim().toUpperCase().match(/^(.+?)\s+LEADS$/);
        if (m && m[1] && out.indexOf(m[1]) < 0) out.push(m[1]);
      });
    }
  } catch (e) {}
  return out;
}

// Authorize a lead write: an admin may act on any register; everyone else only
// on their own. Returns '' when allowed, or an error message.
function _leadsAuthError(by, person, verb) {
  if (!person) return 'Unknown sales person: (blank)';
  var role = _lookupRole(by);
  if (role === 'dummy') return 'Read-only login — changes are not allowed.';
  if (role === 'admin') return '';
  if (_leadsPersonForUser(by) === person) return '';
  return 'You can only ' + verb + ' your own leads.';
}

// ─── AUDIT LOG ────────────────────────────────────────────────────────────────
// Every order create / edit / delete / WON / delivery change is appended here so
// there's a durable "who changed what, when" trail. Lives as its own tab in the
// CRM spreadsheet, created on first use. Best-effort: any failure is swallowed so
// a logging hiccup can never block the actual save or delete. Also mirrors to the
// Apps Script Logger for live debugging.
var AUDIT_TAB_NAME = 'APP AUDIT LOG';
function _appendLog(user, orderNo, action, detail) {
  try { Logger.log([new Date(), user, orderNo, action, detail].join(' | ')); } catch(e) {}
  try {
    var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
    var sh = ss.getSheetByName(AUDIT_TAB_NAME);
    if (!sh) {
      sh = ss.insertSheet(AUDIT_TAB_NAME);
      sh.appendRow(['Timestamp', 'User', 'Order No', 'Action', 'Details']);
      try { sh.setFrozenRows(1); } catch(e) {}
    }
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var ts = _fmtDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss');
    sh.appendRow([ts, String(user || '—'), String(orderNo || ''), String(action || ''), String(detail || '')]);
  } catch(e) {}
}

// Recent audit entries, newest first. Admin-only (the caller's role is looked up
// server-side from the same creds used for login, so a non-admin can't read it).
function handleAuditLog(p) {
  var by = String((p && p.by) || '').trim();
  if (_lookupRole(by) !== 'admin') return { ok: false, error: 'Only an admin can view the audit log.' };
  var limit = Math.max(1, Math.min(500, Number(p && p.limit) || 100));
  try {
    var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
    var sh = ss.getSheetByName(AUDIT_TAB_NAME);
    if (!sh) return { ok: true, entries: [] };
    var last = sh.getLastRow();
    if (last < 2) return { ok: true, entries: [] };
    var n = Math.min(limit, last - 1);
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var vals = sh.getRange(last - n + 1, 1, n, 5).getValues();
    var entries = vals.map(function(r){
      var ts = (r[0] instanceof Date) ? _fmtDate(r[0], tz, 'yyyy-MM-dd HH:mm:ss') : String(r[0] || '');
      return { ts: ts, user: String(r[1] || ''), orderNo: String(r[2] || ''), action: String(r[3] || ''), detail: String(r[4] || '') };
    }).reverse();   // newest first
    return { ok: true, entries: entries, scriptVersion: SCRIPT_VERSION };
  } catch(e) { return { ok: false, error: e.message }; }
}

// ─── ORDER CHANGE REQUESTS (admin approval) ──────────────────────────────────
// Anyone may edit a submitted order, but when a NON-admin changes the order's
// VALUE (items, item quantity, discount %, order amount), the edit
// is not written to the CRM straight away. The app files it here as a change
// request instead — a snapshot of the order BEFORE the edit plus the proposed
// order AFTER it — and an admin reviews the highlighted differences and approves
// (the change is then saved to the CRM) or rejects it. One row per request, kept
// in the CRM spreadsheet next to the audit log.
var CHANGE_REQ_TAB_NAME = 'ORDER CHANGE REQUESTS';
var CHANGE_REQ_HEADERS  = ['ID', 'REQUESTED AT', 'ORDER NO', 'INTERNAL NO', 'CUSTOMER', 'REQUESTED BY',
                           'REQUESTED BY NAME', 'STATUS', 'SUMMARY', 'BEFORE JSON', 'AFTER JSON',
                           'REVIEWED BY', 'REVIEWED AT', 'REVIEW NOTE'];
var CHANGE_REQ_CELL_MAX = 49000;   // Sheets caps a cell at 50,000 characters

function _changeReqSheet(create) {
  var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
  var sh = ss.getSheetByName(CHANGE_REQ_TAB_NAME);
  if (!sh && create) {
    sh = ss.insertSheet(CHANGE_REQ_TAB_NAME);
    sh.appendRow(CHANGE_REQ_HEADERS);
    try { sh.getRange(1, 1, 1, CHANGE_REQ_HEADERS.length).setFontWeight('bold'); sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}

function _changeReqRow(r, tz, withJson) {
  var ts = function (v) { return (v instanceof Date) ? _fmtDate(v, tz, 'yyyy-MM-dd HH:mm:ss') : String(v == null ? '' : v); };
  var parse = function (v) { try { return v ? JSON.parse(String(v)) : null; } catch (e) { return null; } };
  var o = {
    id: String(r[0] || ''), requestedAt: ts(r[1]), orderNo: String(r[2] || ''), internalNo: Number(r[3]) || 0,
    customer: String(r[4] || ''), requestedBy: String(r[5] || ''), requestedByName: String(r[6] || ''),
    status: String(r[7] || '').toLowerCase(), summary: String(r[8] || ''),
    reviewedBy: String(r[11] || ''), reviewedAt: ts(r[12]), reviewNote: String(r[13] || '')
  };
  if (withJson) { o.before = parse(r[9]); o.after = parse(r[10]); }
  return o;
}

// GET: every PENDING request (with its before/after snapshots, so the app can show
// the diff) plus the most recent decided ones (no snapshots) so a salesperson can
// see whether their change was approved or rejected.
function handleListChangeRequests(p) {
  try {
    var sh = _changeReqSheet(false);
    if (!sh || sh.getLastRow() < 2) return { ok: true, requests: [], scriptVersion: SCRIPT_VERSION };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, CHANGE_REQ_HEADERS.length).getValues();
    var pending = [], decided = [];
    for (var i = vals.length - 1; i >= 0; i--) {   // newest first
      if (!vals[i][0]) continue;
      var st = String(vals[i][7] || '').toLowerCase();
      if (st === 'pending') pending.push(_changeReqRow(vals[i], tz, true));
      else if (decided.length < 60) decided.push(_changeReqRow(vals[i], tz, false));
    }
    return { ok: true, requests: pending.concat(decided), scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
}

// POST: file a change request for an existing order.
// body: { orderNo, internalNo, customer, byName, summary, before, after }
// A requester re-submitting a change for the same order replaces their own
// still-pending request (so the admin only ever sees their latest version).
function handleRequestOrderChange(body) {
  var by = String((body && body.by) || '').trim();
  var orderNo = String((body && body.orderNo) || '').trim();
  var internalNo = Number((body && body.internalNo) || 0);
  if (!orderNo && !internalNo) return { ok: false, error: 'Order identifier is required.' };
  if (!body.after) return { ok: false, error: 'No changes were sent.' };
  var beforeJson = JSON.stringify(body.before || {});
  var afterJson  = JSON.stringify(body.after);
  if (beforeJson.length > CHANGE_REQ_CELL_MAX || afterJson.length > CHANGE_REQ_CELL_MAX) {
    return { ok: false, error: 'This order is too large to send for approval — ask an admin to make the change.' };
  }
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _changeReqSheet(true);
    var now = new Date();
    var row = null, id = '';
    if (sh.getLastRow() >= 2) {
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 8).getValues();
      for (var i = 0; i < vals.length; i++) {
        var sameOrder = (orderNo && String(vals[i][2] || '').trim() === orderNo) || (internalNo && Number(vals[i][3]) === internalNo);
        if (sameOrder && String(vals[i][7] || '').toLowerCase() === 'pending' &&
            String(vals[i][5] || '').toLowerCase() === by.toLowerCase()) { row = i + 2; id = String(vals[i][0]); break; }
      }
    }
    if (!id) id = 'CR' + now.getTime();
    var rec = [id, now, orderNo, internalNo || '', String(body.customer || ''), by, String(body.byName || ''),
               'pending', String(body.summary || '').slice(0, 2000), beforeJson, afterJson, '', '', ''];
    if (row) sh.getRange(row, 1, 1, rec.length).setValues([rec]);
    else sh.appendRow(rec);
    _appendLog(body.byName || by, orderNo, 'REQUEST_ORDER_CHANGE', String(body.summary || '').slice(0, 400));
    return { ok: true, id: id, replaced: !!row };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// POST (admin only): approve or reject a pending change request.
// body: { id, decision:'approve'|'reject', note, order, byName }
// On approve, `order` is the order to save — the admin's app builds it by applying
// the request's changed fields onto the order's CURRENT state (so operational
// updates made since the request, e.g. a delivery status change, are kept).
function handleReviewOrderChange(body) {
  var by = String((body && body.by) || '').trim();
  if (_lookupRole(by) !== 'admin') return { ok: false, error: 'Only an admin can approve order changes.' };
  var id = String((body && body.id) || '').trim();
  var decision = String((body && body.decision) || '').toLowerCase();
  if (!id) return { ok: false, error: 'Change request id is required.' };
  if (decision !== 'approve' && decision !== 'reject') return { ok: false, error: 'Decision must be approve or reject.' };
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(30000); } catch (e) {}
  try {
    var sh = _changeReqSheet(false);
    if (!sh || sh.getLastRow() < 2) return { ok: false, error: 'Change request not found.' };
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 8).getValues();
    var row = 0, orderNo = '';
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0]) === id) { row = i + 2; orderNo = String(vals[i][2] || ''); break; }
    }
    if (!row) return { ok: false, error: 'Change request not found.' };
    var cur = String(vals[row - 2][7] || '').toLowerCase();
    if (cur !== 'pending') return { ok: false, error: 'This change was already ' + cur + '.' };
    var saved = null;
    if (decision === 'approve') {
      if (!body.order) return { ok: false, error: 'No order data to apply.' };
      saved = handleSaveOrder(body.order);   // throws on failure → request stays pending
    }
    var reviewer = String(body.byName || by);
    sh.getRange(row, 8).setValue(decision === 'approve' ? 'approved' : 'rejected');
    sh.getRange(row, 12, 1, 3).setValues([[reviewer, new Date(), String(body.note || '').slice(0, 1000)]]);
    _appendLog(reviewer, orderNo, decision === 'approve' ? 'APPROVE_ORDER_CHANGE' : 'REJECT_ORDER_CHANGE', id + (body.note ? ' · ' + body.note : ''));
    return { ok: true, id: id, status: decision === 'approve' ? 'approved' : 'rejected',
             orderNo: saved ? saved.orderNo : orderNo, internalNo: saved ? saved.internalNo : '' };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── GOLDEN CUSTOMERS ─────────────────────────────────────────────────────────
// From "Orders by Sales team" a salesperson can tap "⭐ Golden" on one of THEIR OWN
// orders. The customer's name, contact number, birthday and marriage anniversary
// (when we have them) are appended to that salesperson's own tab in the OPS
// spreadsheet, named "Golden customer list <SALES PERSON>" (e.g. "Golden customer
// list SWATI"). The tab is created automatically, with a header row, the first time
// a golden customer is added for that salesperson. A phone is listed only once per
// salesperson (marking again is a no-op).
//
// Ownership is enforced HERE, not just in the app: the order's SALES PERSON is read
// from the CRM sheet and must match the signed-in user's name from their token.
var GOLDEN_TAB_PREFIX = 'Golden customer list ';
var GOLDEN_HEADERS    = ['SL NO', 'DATE', 'CUSTOMER NAME', 'CONTACT NO', 'BIRTHDAY', 'ANNIVERSARY', 'ORDER NO', 'MARKED BY'];

function _goldenSheetName(person) {
  // Sheet names can't contain : \ / ? * [ ] and are capped at 100 chars.
  var p = String(person || '').trim().replace(/[:\\\/\?\*\[\]]/g, ' ').replace(/\s+/g, ' ').toUpperCase();
  return (GOLDEN_TAB_PREFIX + p).slice(0, 100);
}

// Loose salesperson-name match: same name ignoring case/spacing, or one name is
// contained in the other ("SWATI" vs "Swati Das"), or the first names agree.
function _sameSalesName(a, b) {
  a = String(a || '').trim().toUpperCase().replace(/\s+/g, ' ');
  b = String(b || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!a || !b) return false;
  if (a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return true;
  return a.split(' ')[0] === b.split(' ')[0];
}

// A DOB / anniversary cell as a short "DD/MM" string (the year is never stored).
function _goldenDayMonth(v) {
  if (v instanceof Date && !isNaN(v.getTime())) {
    return _fmtDate(v, Session.getScriptTimeZone() || 'Asia/Kolkata', 'dd/MM');
  }
  return String(v == null ? '' : v).trim();
}

// Read an order (by ORDER NO) from the CRM sheet: its salesperson, customer and
// phone, plus the first birthday / anniversary recorded on ANY order for that phone.
function _goldenOrderInfo(orderNo) {
  var sh = _openCRMSheet();
  var C = _crmCols(sh);
  var cNo = C.colOf(CRM_H.ORDER_NO), cSales = C.colOf(CRM_H.SALES),
      cCust = C.colOf(CRM_H.CUSTOMER), cPhone = C.colOf(CRM_H.PHONE),
      cDob = C.colOf(['DATE OF BIRTH', 'DOB']),
      cAnn = C.colOf(['MARRIAGE ANNIVERSARY', 'MARRIAGE ANNIVERSARY DATE', 'ANNIVERSARY']);
  if (cNo < 0 || sh.getLastRow() < 2) return null;
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, C.header.length).getValues();
  var info = null, key = String(orderNo).trim().toUpperCase();
  for (var i = 0; i < vals.length && !info; i++) {
    if (String(vals[i][cNo] || '').trim().toUpperCase() === key) {
      info = {
        salesExec: cSales >= 0 ? String(vals[i][cSales] || '').trim() : '',
        customer:  cCust  >= 0 ? String(vals[i][cCust]  || '').trim() : '',
        phone:     cPhone >= 0 ? _offerPhoneKey(vals[i][cPhone]) : '',
        dob: '', anniversary: ''
      };
    }
  }
  if (!info) return null;
  if (info.phone && cPhone >= 0) {
    for (var j = 0; j < vals.length; j++) {
      if (_offerPhoneKey(vals[j][cPhone]) !== info.phone) continue;
      if (!info.dob && cDob >= 0) info.dob = _goldenDayMonth(vals[j][cDob]);
      if (!info.anniversary && cAnn >= 0) info.anniversary = _goldenDayMonth(vals[j][cAnn]);
      if (info.dob && info.anniversary) break;
    }
  }
  return info;
}

// ─── 4S Employees (OPS "Employee Details" tab) ────────────────────────────────
// Headers: EMPLOYEE NAME | CONTACT NUMBER | DATE of BIRTH | DATE of JOINING | ROLE
// Columns are matched by header (case/spacing-insensitive). Dates may be real
// date cells or text ("15/03/1990", "15-Mar-1990", "1990-03-15"); the birthday
// is returned as "DD/MM" so the app can match it against today (IST).
var EMPLOYEE_TAB_NAMES = ['Employee Details', 'EMPLOYEE DETAILS', 'Employee details', 'Employee_Details', 'Employees'];

function _empDate(v, tz) {
  // → { dm: 'DD/MM', full: 'dd MMM yyyy' | '' }
  if (v instanceof Date && !isNaN(v.getTime())) {
    return { dm: Utilities.formatDate(v, tz, 'dd/MM'), full: Utilities.formatDate(v, tz, 'dd MMM yyyy') };
  }
  var s = String(v == null ? '' : v).trim();
  if (!s) return { dm: '', full: '' };
  var MON = { JAN:1, FEB:2, MAR:3, APR:4, MAY:5, JUN:6, JUL:7, AUG:8, SEP:9, OCT:10, NOV:11, DEC:12 };
  var d = 0, m = 0, y = '', mt;
  if ((mt = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) { y = mt[1]; m = +mt[2]; d = +mt[3]; }
  else if ((mt = s.match(/^(\d{1,2})[\/\-. ](\d{1,2})(?:[\/\-. ](\d{2,4}))?$/))) { d = +mt[1]; m = +mt[2]; y = mt[3] || ''; }
  else if ((mt = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\/\-. ]+([A-Za-z]{3})[A-Za-z]*\.?(?:[\/\-., ]+(\d{2,4}))?$/))) { d = +mt[1]; m = MON[mt[2].toUpperCase()] || 0; y = mt[3] || ''; }
  else if ((mt = s.match(/^([A-Za-z]{3})[A-Za-z]*\.?[\/\-. ]+(\d{1,2})(?:st|nd|rd|th)?(?:[\/\-., ]+(\d{2,4}))?$/))) { m = MON[mt[1].toUpperCase()] || 0; d = +mt[2]; y = mt[3] || ''; }
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) return { dm: '', full: s };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var names = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  if (y && y.length === 2) y = (+y > 30 ? '19' : '20') + y;
  return { dm: pad(d) + '/' + pad(m), full: pad(d) + ' ' + names[m - 1] + (y ? ' ' + y : '') };
}

// GET: every employee from the OPS "Employee Details" tab.
// Shape: { ok:true, employees:[{ name, phone, dob:'DD/MM', dobFull, doj, role }] }
function handleEmployees() {
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    var sh = null;
    for (var n = 0; n < EMPLOYEE_TAB_NAMES.length; n++) { sh = ss.getSheetByName(EMPLOYEE_TAB_NAMES[n]); if (sh) break; }
    if (!sh) {
      var want = _crmKey('Employee Details');
      ss.getSheets().forEach(function (x) { if (!sh && _crmKey(x.getName()) === want) sh = x; });
    }
    if (!sh) return { ok: true, employees: [], note: 'Add an "Employee Details" tab to the OPS sheet.' };
    var rows = sh.getDataRange().getValues();
    if (rows.length < 2) return { ok: true, employees: [] };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var hdr = rows[0].map(function (h) { return String(h || '').trim(); });
    var cName = _hdrKeyIdx(hdr, ['EMPLOYEE NAME', 'NAME', 'EMPLOYEE']);
    var cPh   = _hdrKeyIdx(hdr, ['CONTACT NUMBER', 'CONTACT NO', 'CONTACT', 'PHONE', 'MOBILE', 'MOBILE NUMBER']);
    var cDob  = _hdrKeyIdx(hdr, ['DATE OF BIRTH', 'DOB', 'BIRTHDAY', 'BIRTH DATE']);
    var cDoj  = _hdrKeyIdx(hdr, ['DATE OF JOINING', 'DOJ', 'JOINING DATE']);
    var cRole = _hdrKeyIdx(hdr, ['ROLE', 'DESIGNATION']);
    if (cName < 0) cName = 0; if (cPh < 0) cPh = 1; if (cDob < 0) cDob = 2; if (cDoj < 0) cDoj = 3; if (cRole < 0) cRole = 4;
    var out = [];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      var name = String(r[cName] == null ? '' : r[cName]).trim();
      if (!name) continue;
      var dob = _empDate(r[cDob], tz), doj = _empDate(r[cDoj], tz);
      out.push({
        name: name,
        phone: String(r[cPh] == null ? '' : r[cPh]).replace(/\D/g, '').slice(-10),
        dob: dob.dm, dobFull: dob.full,
        doj: doj.full,
        role: String(r[cRole] == null ? '' : r[cRole]).trim()
      });
    }
    return { ok: true, employees: out, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// GET: every golden customer across all salespersons' tabs.
// Shape: { ok:true, golden:[{ phone, customer, salesExec, dob, anniversary, orderNo, date, by }] }
function handleGoldenCustomers() {
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var prefLc = GOLDEN_TAB_PREFIX.toLowerCase();
    var golden = [];
    ss.getSheets().forEach(function (sh) {
      var name = sh.getName();
      if (name.toLowerCase().indexOf(prefLc) !== 0) return;
      var person = name.slice(GOLDEN_TAB_PREFIX.length).trim();
      if (sh.getLastRow() < 2) return;
      // Map columns by header so a hand-edited tab still reads correctly.
      var ncol = Math.max(sh.getLastColumn(), GOLDEN_HEADERS.length);
      var hdr = sh.getRange(1, 1, 1, ncol).getValues()[0].map(function (h) { return String(h || '').trim().toUpperCase(); });
      function col(names, fb) { for (var k = 0; k < names.length; k++) { var ix = hdr.indexOf(names[k]); if (ix >= 0) return ix; } return fb; }
      var cD = col(['DATE'], 1), cC = col(['CUSTOMER NAME'], 2), cP = col(['CONTACT NO', 'CONTACT NUMBER'], 3),
          cB = col(['BIRTHDAY', 'DATE OF BIRTH', 'DOB'], 4), cA = col(['ANNIVERSARY', 'MARRIAGE ANNIVERSARY'], 5),
          cO = col(['ORDER NO'], 6), cM = col(['MARKED BY'], 7);
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, ncol).getValues();
      for (var i = 0; i < vals.length; i++) {
        var r = vals[i];
        var phone = _offerPhoneKey(r[cP]);
        if (!phone) continue;
        var dv = r[cD];
        golden.push({
          phone: phone,
          customer: String(r[cC] == null ? '' : r[cC]).trim(),
          salesExec: person,
          dob: _goldenDayMonth(r[cB]),
          anniversary: _goldenDayMonth(r[cA]),
          orderNo: String(r[cO] == null ? '' : r[cO]).trim(),
          date: (dv instanceof Date && !isNaN(dv.getTime())) ? _fmtDate(dv, tz, 'yyyy-MM-dd') : String(dv == null ? '' : dv).trim(),
          by: String(r[cM] == null ? '' : r[cM]).trim()
        });
      }
    });
    return { ok: true, golden: golden, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// POST: add an order's customer to its salesperson's golden list, creating the
// "Golden customer list <SALES PERSON>" tab on first use. Idempotent per phone.
// Only the salesperson the order belongs to may do this.
// body: { orderNo, customer?, phone?, salesExec?, dob?, anniversary? }
//       + authName (signed-in user's name, bound from the token in doPost)
function handleMarkGoldenCustomer(body) {
  var orderNo = String((body && body.orderNo) || '').trim();
  var me      = String((body && body.authName) || '').trim();
  if (!orderNo) return { ok: false, error: 'Save the order first.' };
  if (!me) return { ok: false, error: 'Please sign in again.' };

  var info = null;
  try { info = _goldenOrderInfo(orderNo); } catch (e) { info = null; }
  // Fall back to what the app sent if the CRM row can't be read right now.
  var person   = (info && info.salesExec) || String(body.salesExec || '').trim();
  var customer = (info && info.customer)  || String(body.customer  || '').trim();
  var phone    = (info && info.phone)     || _offerPhoneKey(body.phone);
  var dob      = String(body.dob || '').trim()         || (info && info.dob) || '';
  var anniv    = String(body.anniversary || '').trim() || (info && info.anniversary) || '';

  if (!person) return { ok: false, error: 'This order has no sales person.' };
  if (!_sameSalesName(person, me)) {
    return { ok: false, error: 'Only ' + person + ' can mark this customer as Golden — it is their order.' };
  }
  if (phone.length !== 10) return { ok: false, error: 'This order has no valid 10-digit contact number.' };
  if (!customer) return { ok: false, error: 'This order has no customer name.' };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    var name = _goldenSheetName(person);
    var sh = ss.getSheetByName(name);
    var created = false;
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.appendRow(GOLDEN_HEADERS);
      try { sh.getRange(1, 1, 1, GOLDEN_HEADERS.length).setFontWeight('bold'); sh.setFrozenRows(1); } catch (e) {}
      created = true;
    }
    var last = sh.getLastRow();
    if (last >= 2) {
      var phones = sh.getRange(2, 4, last - 1, 1).getValues();
      for (var i = 0; i < phones.length; i++) {
        if (_offerPhoneKey(phones[i][0]) === phone) {
          return { ok: true, already: true, sheet: name, salesExec: person, phone: phone };
        }
      }
    }
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var dateStr = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
    var row = last + 1;
    // Phone / birthday / anniversary as plain text so Sheets never reinterprets them.
    sh.getRange(row, 1, 1, GOLDEN_HEADERS.length).setNumberFormat('@')
      .setValues([[String(Math.max(1, last)), dateStr, customer, phone, dob, anniv, orderNo, me]]);
    return { ok: true, already: false, created: created, sheet: name, salesExec: person, phone: phone,
             customer: customer, dob: dob, anniversary: anniv };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── LEADS ────────────────────────────────────────────────────────────────────
// Every salesperson keeps a lead register in the OPS spreadsheet, one tab per
// person named "<NAME> LEADS" (e.g. "SWATI LEADS"). Each tab shares the header:
//   SL NO | DATE | CUSTOMER NAME | CONTACT NO | PRODUCT DETAILS | AMOUNT | TIME
// TIME (hh:mm AM/PM, IST) is the moment the lead was added; older tabs without
// a TIME column get one appended on their next lead.
// Only an admin may put a lead on any date — everyone else's leads are always
// dated today (server time) and their dates can't be changed on edit.
// The app reads every salesperson's leads (grouped by person) and lets a
// salesperson add a new lead, which is appended to their own tab. A lead that
// later converts into an order is matched by contact number on the client and
// earns +6 league points (see leagueAuto in the app).
var LEADS_PEOPLE  = ['SWATI', 'ARCHITA', 'ADITYA', 'BISWAJIT', 'SAROJ', 'PRITISH'];
var LEADS_HEADERS = ['SL NO', 'DATE', 'CUSTOMER NAME', 'CONTACT NO', 'PRODUCT DETAILS', 'AMOUNT', 'TIME'];

function _leadsSheetName(person) { return String(person || '').trim().toUpperCase() + ' LEADS'; }

// Open one salesperson's leads tab in the OPS sheet; create it (with headers)
// when `create` is true and it doesn't exist yet.
function _leadsSheet(person, create) {
  var ss = _openOPS();
  if (!ss) return null;
  var name = _leadsSheetName(person);
  var sh = ss.getSheetByName(name);
  if (!sh && create) {
    sh = ss.insertSheet(name);
    sh.appendRow(LEADS_HEADERS);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}

// Map a leads-tab header row to column indexes, tolerant of minor header wording
// differences ("CONTACT NO"/"CONTACT NUMBER", "PRODUCT DETAILS"/"PRODUCT", etc.).
// Falls back to the fixed LEADS_HEADERS order when a column isn't found.
function _leadCols(sh) {
  var last = sh.getLastColumn();
  var hdr  = last >= 1 ? sh.getRange(1, 1, 1, last).getValues()[0] : [];
  var norm = hdr.map(function (h) { return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); });
  function find(test, fallback) {
    for (var i = 0; i < norm.length; i++) { if (norm[i] && test(norm[i])) return i; }
    return fallback;
  }
  return {
    ncol:     Math.max(last, LEADS_HEADERS.length),
    sl:       find(function (s) { return s.indexOf('sl') === 0 || s.indexOf('sr') === 0; }, 0),
    date:     find(function (s) { return s.indexOf('date') >= 0; }, 1),
    customer: find(function (s) { return s.indexOf('customer') >= 0 || s.indexOf('name') >= 0; }, 2),
    contact:  find(function (s) { return s.indexOf('contact') >= 0 || s.indexOf('phone') >= 0 || s.indexOf('mobile') >= 0; }, 3),
    product:  find(function (s) { return s.indexOf('product') >= 0 || s.indexOf('detail') >= 0; }, 4),
    amount:   find(function (s) { return s.indexOf('amount') >= 0 || s.indexOf('value') >= 0; }, 5),
    // No positional fallback: older tabs simply have no TIME column (-1).
    time:     find(function (s) { return s === 'time' || s.indexOf('time') === 0 || s.indexOf(' time') >= 0; }, -1),
    // RESETS: comma-separated yyyy-mm-dd dates on which a Lost lead was reset
    // (restarting its 30-day clock). Appended on the first reset (-1 until then).
    resets:   find(function (s) { return s.indexOf('reset') === 0; }, -1),
    // FOLLOWUPS: JSON list of the follow-ups recorded on the lead (the app reads
    // this). FOLLOWUP SCHEDULE: the same in plain words, for people reading the sheet.
    followups: find(function (s) { return s === 'followups'; }, -1),
    fuSched:   find(function (s) { return s === 'followup schedule'; }, -1)
  };
}

// Make sure a leads tab has a TIME column; appends the header when missing.
// Returns the refreshed column map.
function _ensureLeadTimeCol(sh) {
  var C = _leadCols(sh);
  if (C.time >= 0) return C;
  var lastCol = Math.max(1, sh.getLastColumn());
  sh.getRange(1, lastCol + 1).setValue('TIME');
  try { sh.getRange(1, lastCol + 1).setFontWeight('bold'); } catch (e) {}
  return _leadCols(sh);
}

// "hh:mm AM/PM" for a leads TIME cell (Sheets may store it as a time value).
function _leadTimeStr(v, tz) {
  if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'hh:mm a');
  return String(v == null ? '' : v).trim();
}

// A RESETS cell as "yyyy-mm-dd,yyyy-mm-dd" (Sheets may have turned a lone date
// into a Date value).
function _leadResetsStr(v, tz) {
  if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'yyyy-MM-dd');
  return String(v == null ? '' : v).split(/[,;\s]+/).filter(function (x) { return /^\d{4}-\d{2}-\d{2}$/.test(x); }).join(',');
}

// Read every salesperson's leads, grouped by person. Open to any logged-in user.
function handleLeads(p) {
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var ssTz = (function () { try { return ss.getSpreadsheetTimeZone() || tz; } catch (e) { return tz; } })();
    function ds(v) {
      if (v instanceof Date && !isNaN(v.getTime())) return _fmtDate(v, tz, 'yyyy-MM-dd');
      return String(v == null ? '' : v).trim();
    }
    var byPerson = {};
    var people = _leadsPeople();
    // Everyone's follow-up DATES are needed for the league points, but the remarks
    // and screenshots are only for the lead's own salesperson and admin / manager.
    var by = (p && p.by) || '';
    var seeAll = _lookupRole(by) !== 'sales';
    var mine = seeAll ? '' : _leadsPersonFromName(String(_lookupName(by) || by || ''), people);
    people.forEach(function (person) {
      var rows = [];
      var sh = ss.getSheetByName(_leadsSheetName(person));
      if (sh) {
        var last = sh.getLastRow();
        if (last >= 2) {
          var C = _leadCols(sh);
          var vals = sh.getRange(2, 1, last - 1, C.ncol).getValues();
          for (var i = 0; i < vals.length; i++) {
            var r = vals[i];
            var g = function (ci) { return (ci >= 0 && ci < r.length) ? r[ci] : ''; };
            var customer = String(g(C.customer) || '').trim();
            var contact  = String(g(C.contact)  || '').trim();
            var product  = String(g(C.product)  || '').trim();
            var dateStr  = ds(g(C.date));
            // Skip fully blank rows (e.g. trailing formatting rows).
            if (!customer && !contact && !product && !dateStr) continue;
            var amt = g(C.amount);
            rows.push({
              slNo:     (g(C.sl) === '' || g(C.sl) == null) ? String(rows.length + 1) : String(g(C.sl)).trim(),
              date:     dateStr,
              time:     _leadTimeStr(g(C.time), ssTz),
              customer: customer,
              contact:  contact,
              product:  product,
              amount:   String(amt == null ? '' : amt).trim(),
              resets:   _leadResetsStr(g(C.resets), tz),
              followups: _leadFollowups(g(C.followups)).map(function (f) {
                return (seeAll || person === mine) ? f : { stage: f.stage, date: f.date };
              })
            });
          }
        }
      }
      byPerson[person] = rows;
    });
    return { ok: true, leads: byPerson, people: people, scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
}

// ─── GMB / LDM call-tracking contacts ─────────────────────────────────────────
// Two OPS tabs — "GMB CONTACTS" and "LDM CONTACTS" — are call logs, each with a
// CALL DATE and a CALLER NUMBER column. An order whose customer contact number
// matches one of these caller numbers is a GMB (or LDM) order. This action
// returns the de-duped set of caller numbers (normalised to their last 10 digits)
// for each tab; the app tags orders by matching each order's phone numbers
// against these sets. Open to any logged-in user (read-only).
var GMB_CONTACTS_SHEET = 'GMB CONTACTS';
var LDM_CONTACTS_SHEET = 'LDM CONTACTS';

// Last-10-digit phone normalisation, matching the app's _normPhone so both sides
// agree on what "the same number" means (strips +91 / 0 / spaces / punctuation).
function _normPhoneGS(v) {
  var d = String(v == null ? '' : v).replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

// Read one call-log tab and return { phones:[unique last-10 caller numbers], count }.
// The caller-number column is located by header wording
// ("caller"/"number"/"phone"/"mobile"/"contact"); with the sheet's fixed
// "CALL DATE | CALLER NUMBER" layout it falls back to the 2nd column.
function _readCallerNumbers(ss, sheetName) {
  var out = { phones: [], count: 0 };
  if (!ss) return out;
  var sh = ss.getSheetByName(sheetName);
  if (!sh) return out;
  var last = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (last < 2 || lastCol < 1) return out;
  var hdr  = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var norm = hdr.map(function (h) { return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); });
  var numCol = -1;
  for (var i = 0; i < norm.length; i++) {
    if (norm[i] && (norm[i].indexOf('caller') >= 0 || norm[i].indexOf('number') >= 0 ||
                    norm[i].indexOf('phone')  >= 0 || norm[i].indexOf('mobile') >= 0 ||
                    norm[i].indexOf('contact') >= 0)) { numCol = i; break; }
  }
  if (numCol < 0) numCol = Math.min(1, lastCol - 1);   // "CALLER NUMBER" is the 2nd column
  var vals = sh.getRange(2, 1, last - 1, lastCol).getValues();
  var seen = {};
  for (var r = 0; r < vals.length; r++) {
    var ph = _normPhoneGS(vals[r][numCol]);
    if (ph.length < 10 || seen[ph]) continue;
    seen[ph] = true;
    out.phones.push(ph);
  }
  out.count = out.phones.length;
  return out;
}

// Return the GMB and LDM caller-number sets for the app to tag orders with.
function handleContactTags(p) {
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    var gmb = _readCallerNumbers(ss, GMB_CONTACTS_SHEET);
    var ldm = _readCallerNumbers(ss, LDM_CONTACTS_SHEET);
    return {
      ok: true,
      gmb: gmb.phones, ldm: ldm.phones,
      gmbCount: gmb.count, ldmCount: ldm.count,
      scriptVersion: SCRIPT_VERSION
    };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Append a new lead to one salesperson's tab (creating the tab if needed). Any
// logged-in salesperson can add a lead to their own register.
function handleAddLead(body) {
  var person   = String((body && (body.salesPerson || body.person)) || '').trim().toUpperCase();
  var customer = String((body && body.customer) || '').trim();
  var contact  = String((body && body.contact)  || '').trim();
  var product  = String((body && body.product)  || '').trim();
  var amountIn = (body && body.amount != null) ? body.amount : '';
  var dateIn   = String((body && body.date) || '').trim();
  var by       = String((body && (body.by || body.createdBy)) || '').trim();

  var authErr = _leadsAuthError(by, person, 'add');
  if (authErr) return { ok: false, error: authErr };
  if (!customer && !contact)
    return { ok: false, error: 'Enter at least a customer name or contact number.' };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _leadsSheet(person, true);
    if (!sh) return { ok: false, error: 'Cannot open leads sheet for ' + person };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    _ensureLeadTimeCol(sh);
    var C = _ensureLeadFollowupCols(sh);
    var last = sh.getLastRow();
    // Next SL NO: above every number in use, so that after a deletion a new lead
    // never shares its number (and its follow-ups) with an existing one.
    var slNo = Math.max(0, last - 1) + 1;
    if (last >= 2) {
      sh.getRange(2, C.sl + 1, last - 1, 1).getValues().forEach(function (v) {
        var n = Number(v[0]); if (n >= slNo) slNo = Math.floor(n) + 1;
      });
    }
    var nowD = new Date();
    var todayStr = _fmtDate(nowD, 'Asia/Kolkata', 'yyyy-MM-dd');
    // Only an admin may add a lead on another date; everyone else's lead is
    // always dated today, whatever date the client sent.
    var isAdmin = _lookupRole(by) === 'admin';
    var dateStr = (isAdmin && /^\d{4}-\d{2}-\d{2}$/.test(dateIn)) ? dateIn : todayStr;
    var timeStr = _fmtDate(nowD, 'Asia/Kolkata', 'hh:mm a');
    var ncol = Math.max(C.ncol, LEADS_HEADERS.length);
    var row = new Array(ncol);
    for (var k = 0; k < ncol; k++) row[k] = '';
    function put(ci, val) { if (ci >= 0 && ci < ncol) row[ci] = val; }
    put(C.sl, slNo);
    put(C.date, dateStr);
    put(C.customer, customer);
    put(C.contact, contact);
    put(C.product, product);
    put(C.amount, (amountIn === '' ? '' : (Number(amountIn) || amountIn)));
    put(C.time, timeStr);
    put(C.fuSched, _leadFollowupText(dateStr, []));       // follow-up dates are set the moment a lead is added
    sh.appendRow(row);

    _appendLog(by, '', 'ADD_LEAD', person + ' · ' + customer + (contact ? ' · ' + contact : ''));
    return { ok: true, slNo: String(slNo), date: dateStr, time: timeStr, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Edit an existing lead in a salesperson's tab. The row is located by its SL NO
// (which is stable — it never changes on add). Updates the date, customer, contact,
// product details and amount in place. Used to correct a lead, or to re-open a
// converted lead for new items (replace the product/amount and set the date to
// today, so the lead's value reflects only the new, not-yet-converted items).
function handleEditLead(body) {
  var person   = String((body && (body.salesPerson || body.person)) || '').trim().toUpperCase();
  var slNo     = String((body && body.slNo) || '').trim();
  var customer = String((body && body.customer) || '').trim();
  var contact  = String((body && body.contact)  || '').trim();
  var product  = String((body && body.product)  || '').trim();
  var amountIn = (body && body.amount != null) ? body.amount : '';
  var dateIn   = String((body && body.date) || '').trim();
  var by       = String((body && (body.by || body.createdBy)) || '').trim();

  var authErr = _leadsAuthError(by, person, 'edit');
  if (authErr) return { ok: false, error: authErr };
  if (!slNo)
    return { ok: false, error: 'Missing lead reference (SL NO).' };
  if (!customer && !contact)
    return { ok: false, error: 'Enter at least a customer name or contact number.' };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _leadsSheet(person, false);
    if (!sh) return { ok: false, error: 'No leads sheet for ' + person };
    var last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'No leads to edit for ' + person };
    var C = _leadCols(sh);
    var ncol = Math.max(C.ncol, LEADS_HEADERS.length);
    var vals = sh.getRange(2, 1, last - 1, ncol).getValues();
    var target = -1;
    for (var i = 0; i < vals.length; i++) {
      var sv = (C.sl >= 0 && C.sl < vals[i].length) ? String(vals[i][C.sl]).trim() : '';
      if (sv === slNo) { target = i; break; }
    }
    if (target < 0) return { ok: false, error: 'Lead #' + slNo + ' not found for ' + person };
    var rowNum = target + 2;
    var row = vals[target].slice();
    while (row.length < ncol) row.push('');
    function put(ci, val) { if (ci >= 0 && ci < ncol) row[ci] = val; }
    // Only an admin may move a lead to another date.
    if (dateIn && _lookupRole(by) === 'admin') put(C.date, dateIn);
    put(C.customer, customer);
    put(C.contact, contact);
    put(C.product, product);
    put(C.amount, (amountIn === '' ? '' : (Number(amountIn) || amountIn)));
    if (C.fuSched >= 0) {
      var ed = row[C.date];
      var etz = Session.getScriptTimeZone() || 'Asia/Kolkata';
      put(C.fuSched, _leadFollowupText(_leadCountedFrom((ed instanceof Date && !isNaN(ed.getTime())) ? _fmtDate(ed, etz, 'yyyy-MM-dd') : String(ed || '').trim().slice(0, 10),
        C.resets >= 0 ? _leadResetsStr(row[C.resets], etz) : ''),
        _leadFollowups(C.followups >= 0 ? row[C.followups] : '')));
    }
    sh.getRange(rowNum, 1, 1, ncol).setValues([row]);

    _appendLog(by, '', 'EDIT_LEAD', person + ' #' + slNo + ' · ' + customer + (contact ? ' · ' + contact : ''));
    return { ok: true, slNo: slNo, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Admin-only: permanently delete a lead from a salesperson's tab. The row is
// located by its SL NO (stable — never changes on add). The requester's role is
// re-checked server-side so only an admin can delete, mirroring handleDeleteOrder.
function handleDeleteLead(body) {
  var person = String((body && (body.salesPerson || body.person)) || '').trim().toUpperCase();
  var slNo   = String((body && body.slNo) || '').trim();
  var by     = String((body && (body.by || body.createdBy)) || '').trim();

  if (!slNo)
    return { ok: false, error: 'Missing lead reference (SL NO).' };
  // An admin may delete anyone's lead; a salesperson only their own register.
  var authErr = _leadsAuthError(by, person, 'delete');
  if (authErr) return { ok: false, error: authErr };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _leadsSheet(person, false);
    if (!sh) return { ok: false, error: 'No leads sheet for ' + person };
    var last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'No leads to delete for ' + person };
    var C = _leadCols(sh);
    var ncol = Math.max(C.ncol, LEADS_HEADERS.length);
    var vals = sh.getRange(2, 1, last - 1, ncol).getValues();
    var target = -1;
    for (var i = 0; i < vals.length; i++) {
      var sv = (C.sl >= 0 && C.sl < vals[i].length) ? String(vals[i][C.sl]).trim() : '';
      if (sv === slNo) { target = i; break; }
    }
    if (target < 0) return { ok: false, error: 'Lead #' + slNo + ' not found for ' + person };
    // A lead added or reset from 1 Dec 2026 (it can cost points when not converted) can
    // be deleted by its salesperson only on the day it was added (to fix a mistake) —
    // otherwise deleting it would dodge the deduction. Older leads cost
    // nothing and may still be deleted. An admin may delete any lead.
    if (_lookupRole(by) !== 'admin') {
      var dtz = Session.getScriptTimeZone() || 'Asia/Kolkata';
      var dv = vals[target][C.date];
      var ld = (dv instanceof Date && !isNaN(dv.getTime())) ? _fmtDate(dv, dtz, 'yyyy-MM-dd') : String(dv || '').trim().slice(0, 10);
      var todayD = _fmtDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
      var lr = (C.resets >= 0 ? _leadResetsStr(vals[target][C.resets], dtz) : '').split(',').pop();
      if (/^\d{4}-\d{2}-\d{2}$/.test(ld) && (ld >= LEAD_RULE_FROM || lr >= LEAD_RULE_FROM) && ld < todayD)
        return { ok: false, error: 'A lead can only be deleted on the day it was added. Ask the admin.' };
    }
    var customer = (C.customer >= 0 && C.customer < vals[target].length) ? String(vals[target][C.customer] || '').trim() : '';
    sh.deleteRow(target + 2);

    _appendLog(by, '', 'DELETE_LEAD', person + ' #' + slNo + (customer ? ' · ' + customer : ''));
    return { ok: true, slNo: slNo, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── 4S PREMIER LEAGUE ────────────────────────────────────────────────────────
// A weekly sales-league scoreboard for two in-house teams (4S Strikers vs
// 4S Titans). Managers/admins enter the "soft" daily criteria (reviews, happy
// calling, tele-calling conversions, follow-up / timing / dress-code penalties)
// per player per day; the hard numbers (orders booked and net-basic order value,
// excluding 4S-channel items) are computed on the client from the order ledger.
//
// Storage: a "League_Scores" tab in the CRM spreadsheet, one row per
// (date, player). Upserting a (date, player) overwrites that day's manual entry.
// The monthly sales target (split in two equal halves, one per team) is kept in
// Script Properties as LEAGUE_MONTHLY_TARGET.
var LEAGUE_TAB_NAME = 'League_Scores';
var LEAGUE_HEADERS = [
  'Date', 'Player', 'Team',
  'Reviews', 'HappyCalling', 'FollowupMissed', 'TimingPenalty', 'DressCode',
  'TeleConv', 'TeleConvReview', 'Notes', 'UpdatedBy', 'UpdatedAt',
  'TargetAdj',  // signed ± points an admin awards / deducts
  'ExtraMarks', // JSON { category: count } of LEAGUE_EXTRA_FIELDS
  'Remarks'     // JSON { field: { t: remarks, by, at } } of every mark given by hand
];
var LEAGUE_TARGETADJ_COL = 14;   // 1-based column of TargetAdj
// Manual numeric fields the client sends / receives (order matters for the row).
var LEAGUE_NUM_FIELDS = ['reviews','happyCalling','followupMissed','timingPenalty','dressCode','teleConv','teleConvReview'];
// Later categories, kept together in the ExtraMarks column. Mirrors LEAGUE_MANUAL_FIELDS in the app.
var LEAGUE_EXTRA_FIELDS = ['btlActivity','innovator','saleBooster','incompleteTasks','disciplineMark','leadFuManual','docMissing'];
var LEAGUE_MARK_LABELS = { reviews: 'Reviews', followupMissed: 'Customer follow-ups missing', timingPenalty: 'Office timings', dressCode: 'Uniforms', targetAdj: 'Extra points',
  btlActivity: 'BTL activity', innovator: 'Innovator', saleBooster: 'Sale Booster', incompleteTasks: 'Incomplete tasks', disciplineMark: 'Discipline', leadFuManual: 'Lead follow-ups', docMissing: 'Documentation missing' };
function _leagueJson(v) {
  try { var o = JSON.parse(String(v || '{}')); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; } catch (e) { return {}; }
}
// The manual marks of one League_Scores row: { field: count }.
function _leagueMarks(r) {
  var o = {}, x = _leagueJson(r[LEAGUE_TARGETADJ_COL]);
  LEAGUE_NUM_FIELDS.forEach(function (f, i) { o[f] = Number(r[3 + i]) || 0; });
  LEAGUE_EXTRA_FIELDS.forEach(function (f) { o[f] = Number(x[f]) || 0; });
  o.targetAdj = Math.round(Number(r[LEAGUE_TARGETADJ_COL - 1]) || 0);
  return o;
}

function _leagueTab() {
  var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
  var sh = ss.getSheetByName(LEAGUE_TAB_NAME);
  if (!sh) {
    sh = ss.insertSheet(LEAGUE_TAB_NAME);
    sh.appendRow(LEAGUE_HEADERS);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  // Older tabs pre-date the last columns — add them and their headers once.
  var n = LEAGUE_HEADERS.length;
  if (sh.getMaxColumns() < n) sh.insertColumnsAfter(sh.getMaxColumns(), n - sh.getMaxColumns());
  try {
    var hdr = sh.getRange(1, 1, 1, n).getValues()[0];
    for (var c = LEAGUE_TARGETADJ_COL; c <= n; c++) {
      if (!String(hdr[c - 1] || '').trim()) sh.getRange(1, c).setValue(LEAGUE_HEADERS[c - 1]);
    }
  } catch (e) {}
  return sh;
}

// "yyyy-mm-dd" normaliser — accepts a Date or an already-formatted string.
function _leagueDate(v) {
  if (v instanceof Date) {
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    return _fmtDate(v, tz, 'yyyy-MM-dd');
  }
  return String(v || '').trim();
}

// ─── League snapshots (frozen weeks / months) ────────────────────────────────
// Once a league week is closed its full scorecard is stored here ONCE and never
// changed: orders closed / updated afterwards no longer move a closed week's
// score, and once every week of a month is frozen the month summary (caps,
// target, achieved) is frozen too. One row per week / month:
//   Key ('yyyy-mm-dd' week start | 'yyyy-mm' month) · Type ('week'|'month') · JSON · By · At
var LEAGUE_SNAP_TAB_NAME = 'League_Snapshots';
// From this month on week 5 is scored on the entire monthly target and the Blue Cap on
// closing dates (LEAGUE_RULES2_FROM in the app). A week 5 / month worked out by an app
// that hasn't updated yet carries no v:2 and is not frozen.
var LEAGUE_RULES2_FROM = '2026-12';
var LEAGUE_SNAP_HEADERS = ['Key', 'Type', 'JSON', 'By', 'At'];
function _leagueSnapTab(create) {
  var ss = SpreadsheetApp.openById(CRM_SHEET_ID);
  var sh = ss.getSheetByName(LEAGUE_SNAP_TAB_NAME);
  if (!sh && create) {
    sh = ss.insertSheet(LEAGUE_SNAP_TAB_NAME);
    sh.appendRow(LEAGUE_SNAP_HEADERS);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}
function _leagueSnapKey(v) {
  if (v instanceof Date) return _fmtDate(v, Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd');
  return String(v == null ? '' : v).trim();
}
// { weeks: { ws: snap }, months: { mk: snap }, rows: { 'week|ws': rowNo } }
function _leagueSnapsAll() {
  var out = { weeks: {}, months: {}, rows: {} };
  var sh = _leagueSnapTab(false);
  if (!sh || sh.getLastRow() < 2) return out;
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues();
  vals.forEach(function (r, i) {
    var key = _leagueSnapKey(r[0]), type = String(r[1] || '').trim();
    if (!key || (type !== 'week' && type !== 'month')) return;
    var obj = null;
    try { obj = JSON.parse(String(r[2] || '')); } catch (e) { obj = null; }
    if (!obj) return;
    obj.by = String(r[3] || ''); obj.at = _leagueSnapKey(r[4]);
    if (type === 'week') out.weeks[key] = obj; else out.months[key] = obj;
    out.rows[type + '|' + key] = i + 2;
  });
  return out;
}
function _leagueWeekEndOf(ws) {
  var y = Number(ws.slice(0, 4)), m = Number(ws.slice(5, 7)) - 1, d = Number(ws.slice(8, 10));
  var dim = new Date(y, m + 1, 0).getDate();
  return ws.slice(0, 8) + ('0' + Math.min(d + 6, dim)).slice(-2);
}
// Is the league week starting `ws` frozen (snapshot stored)?
function _leagueWeekFrozen(ws) {
  try { return !!_leagueSnapsAll().weeks[ws]; } catch (e) { return false; }
}
// Remove the snapshots of a week (and its month) — used only when an admin
// reopens a week they closed early, while it is still that week's last day.
function _leagueDropSnaps(ws) {
  var sh = _leagueSnapTab(false);
  if (!sh) return;
  var all = _leagueSnapsAll();
  var rows = [];
  if (all.rows['week|' + ws]) rows.push(all.rows['week|' + ws]);
  if (all.rows['month|' + ws.slice(0, 7)]) rows.push(all.rows['month|' + ws.slice(0, 7)]);
  rows.sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
}
// POST saveLeagueSnapshots { by, weeks: { ws: snap }, months: { mk: snap } } (manager/admin).
// A week is stored only once it is closed (its last day passed, or closed early by
// the admin); a month only once its last day has come and every week of it is
// frozen. The first snapshot is kept for good — never overwritten.
function handleLeagueSaveSnapshots(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') return { ok: false, error: 'Only a manager or admin can freeze league weeks.' };
  var weeks = (body && body.weeks) || {}, months = (body && body.months) || {};
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var today = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
  var stamp = _fmtDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss');
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    haveLock = lock.tryLock(15000);
    if (!haveLock) return { ok: false, error: 'Busy — try again.' };
    var props = PropertiesService.getScriptProperties();
    var closedMap = {};
    try { closedMap = JSON.parse(props.getProperty('LEAGUE_CLOSED_WEEKS') || '{}') || {}; } catch (e) { closedMap = {}; }
    var sh = _leagueSnapTab(true);
    var all = _leagueSnapsAll();
    var added = [], rows = [];
    Object.keys(weeks).sort().forEach(function (ws) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ws) || (Number(ws.slice(8, 10)) - 1) % 7 !== 0) return;
      if (all.weeks[ws]) return;                                        // frozen already — never overwrite
      if (ws >= LEAD_MONTH_FROM && !((weeks[ws] || {}).v >= 4)) return;   // older app: still has the 30-day lead rule
      if (ws.slice(0, 7) >= LEAGUE_RULES2_FROM && ws.slice(8, 10) === '29' && !((weeks[ws] || {}).v >= 3)) return;   // older app: week 5 included earlier months' bills
      var we = _leagueWeekEndOf(ws);
      if (!(we < today || (closedMap[ws] && we <= today))) return;      // week not closed yet
      var json = JSON.stringify(weeks[ws] || {});
      if (json.length > 45000) return;
      rows.push([ws, 'week', json, by, stamp]);
      all.weeks[ws] = weeks[ws];
      added.push(ws);
    });
    Object.keys(months).sort().forEach(function (mk) {
      if (!/^\d{4}-\d{2}$/.test(mk) || all.months[mk]) return;
      if (mk >= LEAGUE_RULES2_FROM && !((months[mk] || {}).v >= 3)) return;
      if (mk >= LEAD_MONTH_FROM.slice(0, 7) && !((months[mk] || {}).v >= 4)) return;
      var y = Number(mk.slice(0, 4)), m = Number(mk.slice(5, 7)) - 1;
      var dim = new Date(y, m + 1, 0).getDate();
      if (mk + '-' + ('0' + dim).slice(-2) > today) return;              // month's last day hasn't come
      for (var d = 1; d <= dim; d += 7) {                                // every week must be frozen first
        if (!all.weeks[mk + '-' + ('0' + d).slice(-2)]) return;
      }
      var json = JSON.stringify(months[mk] || {});
      if (json.length > 45000) return;
      rows.push([mk, 'month', json, by, stamp]);
      added.push(mk);
    });
    if (rows.length) {
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, 5).setNumberFormat('@').setValues(rows);
      _appendLog(by, '', 'LEAGUE_SNAPSHOTS', 'Froze ' + added.join(', '));
    }
    return { ok: true, added: added, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── MONTHLY TARGET vs ACHIEVEMENT (sales invoices) ───────────────────────────
// GET ?action=monthlyTargets&month=yyyy-mm  (any logged-in user)
//
// Achievement: OPS sheet → "SALE INVOICE - <Month>" tab (e.g. "SALE INVOICE -
// November"). Taxable Value is summed per Sales Executive Name, and distinct
// Sales Order Nos are counted. If several tabs exist for the month, one naming
// the right year wins; a tab naming a different year is ignored.
//
// Target: OPS sheet → "Incentive_Quaterly_Targets" tab (SALES PERSON | FY |
// QUARTER | MONTH | TARGET). TARGET is in LAKH — 15 means ₹15,00,000. FY is the
// Indian financial year (Apr–Mar), e.g. "2026-27" / "FY27".
var _MONTH_NAMES = ['JANUARY','FEBRUARY','MARCH','APRIL','MAY','JUNE','JULY','AUGUST','SEPTEMBER','OCTOBER','NOVEMBER','DECEMBER'];

function _mtKey(v) { return String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function _mtNum(v) {
  if (typeof v === 'number') return v;
  var s = String(v == null ? '' : v).trim();
  var neg = /^\(.*\)$/.test(s);                      // (1,234.00) → −1234 (credit note style)
  var n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? 0 : (neg ? -Math.abs(n) : n);
}
// Index of the first header whose normalised text equals one of `keys`
// (or, failing that, contains one of them).
function _mtCol(hdrKeys, keys) {
  for (var k = 0; k < keys.length; k++) for (var i = 0; i < hdrKeys.length; i++) if (hdrKeys[i] === keys[k]) return i;
  for (var k2 = 0; k2 < keys.length; k2++) for (var j = 0; j < hdrKeys.length; j++) if (hdrKeys[j] && hdrKeys[j].indexOf(keys[k2]) >= 0) return j;
  return -1;
}
// Month index (0–11) named by a cell: a Date, a number 1–12, or a month name/abbrev.
function _mtMonthOf(v) {
  if (v instanceof Date) return v.getMonth();
  if (typeof v === 'number') return (v >= 1 && v <= 12) ? v - 1 : -1;
  var k = _mtKey(v);
  if (/^\d{1,2}$/.test(k)) { var n = Number(k); return (n >= 1 && n <= 12) ? n - 1 : -1; }
  for (var i = 0; i < 12; i++) if (k.indexOf(_MONTH_NAMES[i].slice(0, 3)) === 0) return i;
  return -1;
}
// Does an FY cell match the financial year that starts in `fyStart`?
// true / false, or null when the cell is blank / unreadable.
function _mtFyMatch(v, fyStart) {
  if (v instanceof Date) return v.getFullYear() === fyStart || v.getFullYear() === fyStart + 1;
  if (typeof v === 'number') return v === fyStart || v === fyStart + 1 || v === (fyStart + 1) % 100;
  var s = String(v == null ? '' : v);
  var four = s.match(/\d{4}/g);
  if (four && four.length) return Number(four[0]) === fyStart;                // "2026-27", "2026-2027"
  var two = s.match(/\d{2}/g);
  if (two && two.length >= 2) return Number(two[0]) === fyStart % 100;        // "26-27"
  if (two && two.length === 1) return Number(two[0]) === (fyStart + 1) % 100; // "FY27" (the year it ends)
  return null;
}

function handleMonthlyTargets(p) {
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var mk = String((p && p.month) || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(mk)) mk = _fmtDate(new Date(), tz, 'yyyy-MM');
  var year = Number(mk.slice(0, 4)), mIdx = Number(mk.slice(5, 7)) - 1;
  var monthName = _MONTH_NAMES[mIdx];
  var fyStart = mIdx >= 3 ? year : year - 1;

  var ss = _openOPS();
  if (!ss) return { ok: false, error: 'Cannot open OPS spreadsheet (ID: ' + OPS_SHEET_ID + ').' };

  var people = {};   // key (first name, upper-case) → row
  function person(rawName) {
    var name = String(rawName || '').trim().replace(/\s+/g, ' ');
    if (!name) return null;
    // Key = the first word that has letters ("1. SWATI DAS" → SWATI, "B.SWATI" → BSWATI).
    var words = name.toUpperCase().split(' ').map(function (w) { return w.replace(/[^A-Z]/g, ''); }).filter(String);
    var key = words[0] || '';
    if (!key) return null;
    if (!people[key]) people[key] = { key: key, name: name.toUpperCase(), target: 0, targetLakh: 0, hasTarget: false, invoiced: 0, orders: 0, weekly: {}, lines: [], _so: {} };
    return people[key];
  }

  // ── 1. Achievement from the SALE INVOICE tab ──
  var invoiceTab = '', invoiceError = '', invoiceDated = false, invoiceHasSO = false;
  var dimMonth = new Date(year, mIdx + 1, 0).getDate();
  // Invoice-date cell → { y, m (0–11), d }, or null when blank / unreadable.
  function parseInvDate(v) {
    var y, m, d;
    if (v instanceof Date) { y = v.getFullYear(); m = v.getMonth(); d = v.getDate(); }
    else {
      var t = String(v == null ? '' : v).trim(), mm;
      if ((mm = t.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/))) { y = +mm[1]; m = +mm[2] - 1; d = +mm[3]; }
      else if ((mm = t.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/))) { d = +mm[1]; m = +mm[2] - 1; y = +mm[3]; if (y < 100) y += 2000; }
      else if ((mm = t.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s,]+(\d{2,4})/))) { d = +mm[1]; m = _mtMonthOf(mm[2]); y = +mm[3]; if (y < 100) y += 2000; }
      else return null;
    }
    return (m >= 0 && m <= 11) ? { y: y, m: m, d: d } : null;
  }
  // Day of the month (1–31) of an invoice-date cell, or 0 if it isn't in this month.
  function dayInMonth(v) {
    var p = parseInvDate(v);
    return (p && p.y === year && p.m === mIdx && p.d >= 1 && p.d <= dimMonth) ? p.d : 0;
  }
  try {
    var best = null, bestRank = -1;
    var yr4 = String(year), yr2 = String(year).slice(2);
    ss.getSheets().forEach(function (sh) {
      var k = _mtKey(sh.getName());
      // "SALE INVOICE - November" (also accepts "SALES INVOICE - November").
      var pre = k.indexOf('SALEINVOICE') === 0 ? 'SALEINVOICE' : (k.indexOf('SALESINVOICE') === 0 ? 'SALESINVOICE' : '');
      if (!pre) return;
      var rest = k.slice(pre.length);
      if (rest.indexOf(monthName.slice(0, 3)) !== 0) return;
      var digits = rest.replace(/[^0-9]/g, '');
      var rank;
      if (!digits) rank = 1;                                          // "SALE INVOICE - November"
      else if (digits.indexOf(yr4) >= 0 || digits.slice(-2) === yr2) rank = 2;  // names this year
      else return;                                                    // names a different year
      if (rank > bestRank) { best = sh; bestRank = rank; }
    });
    if (!best) {
      invoiceError = 'No "SALE INVOICE - ' + monthName.charAt(0) + monthName.slice(1).toLowerCase() + '" tab in the OPS sheet.';
    } else {
      invoiceTab = best.getName();
      var vals = best.getDataRange().getValues();
      // Header row = the first of the top 10 rows that has a Taxable Value column.
      var hRow = -1, hk = [];
      for (var r = 0; r < Math.min(10, vals.length); r++) {
        var keys = vals[r].map(_mtKey);
        if (_mtCol(keys, ['TAXABLEVALUE', 'TAXABLEAMOUNT', 'TAXABLE']) >= 0) { hRow = r; hk = keys; break; }
      }
      if (hRow < 0) {
        invoiceError = '"' + invoiceTab + '" has no Taxable Value column.';
      } else {
        var cTax  = _mtCol(hk, ['TAXABLEVALUE', 'TAXABLEAMOUNT', 'TAXABLE']);
        var cExec = _mtCol(hk, ['SALESEXECUTIVENAME', 'SALESEXECUTIVE', 'SALESEXEC', 'SALESPERSON', 'SALESMAN']);
        var cSO   = _mtCol(hk, ['SALESORDERNO', 'SALESORDERNUMBER', 'SONO', 'SALESORDER']);
        // Invoice date → lets the league split achievement into its 7-day weeks.
        var cDate = _mtCol(hk, ['INVOICEDATE', 'INVDATE', 'BILLDATE', 'DATE']);
        var cInv  = _mtCol(hk, ['INVOICENO', 'INVOICENUMBER', 'INVNO', 'BILLNO', 'BILLNUMBER', 'DOCUMENTNO']);
        // Customer code — only WFX customer bills are showroom sales (same rule as
        // the CRM's "Monthly Sales from Invoices (without Tax)").
        var cCust = _mtCol(hk, ['CUSTOMERCODENAME', 'CUSTOMERCODE', 'BILLCODE', 'CUSTOMERNAME', 'CUSTOMER']);
        invoiceDated = cDate >= 0;
        invoiceHasSO = cSO >= 0;
        if (cExec < 0) {
          invoiceError = '"' + invoiceTab + '" has no Sales Executive Name column.';
        } else {
          // Every bill row is counted so the total matches the sheet. A row whose
          // Sales Executive cell is blank (e.g. the 2nd+ item line of a multi-item
          // invoice, or a merged cell) takes the executive / SO No / date of the row
          // above when it belongs to the same invoice; otherwise it is shown under
          // UNASSIGNED instead of being silently dropped. Totals rows are skipped.
          // Rows are counted exactly like the CRM's "Monthly Sales from Invoices
          // (without Tax)" total: only WFX customer codes, and only invoices dated in
          // the selected month & year (a blank / unreadable date is kept).
          var last = { inv: '', exec: '', so: '', date: '', cust: '' };
          for (var i = hRow + 1; i < vals.length; i++) {
            var row = vals[i];
            if (row.some(function (c) { return typeof c === 'string' && /^\s*(GRAND\s*|SUB\s*)?TOTAL\b/i.test(c); })) continue;   // totals row
            var amt = _mtNum(row[cTax]);
            var inv = cInv >= 0 ? String(row[cInv] == null ? '' : row[cInv]).trim() : '';
            var execRaw = String(row[cExec] == null ? '' : row[cExec]).trim();
            var sameInv = !!inv && inv === last.inv;
            var cust = cCust >= 0 ? String(row[cCust] == null ? '' : row[cCust]).trim().toUpperCase() : '';
            if (!cust && sameInv) cust = last.cust;
            var rowDate = (cDate >= 0 && String(row[cDate] == null ? '' : row[cDate]).trim()) ? row[cDate] : (sameInv ? last.date : '');
            var pd = rowDate ? parseInvDate(rowDate) : null;
            var skipRow = (cCust >= 0 && cust.indexOf('WFX') !== 0) ||           // not a WFX customer bill
                          (pd && (pd.y !== year || pd.m !== mIdx));              // dated in another month / year
            if (skipRow) {
              if (inv) last = { inv: inv, exec: '', so: '', date: rowDate, cust: cust };   // its continuation lines are skipped too
              continue;
            }
            if (!execRaw) {
              if (!amt) continue;                                    // blank row
              var hasDate = cDate >= 0 && String(row[cDate] == null ? '' : row[cDate]).trim() !== '';
              if (sameInv && last.exec) execRaw = last.exec;                       // continuation line of the same bill
              else if (cInv < 0 && !hasDate && last.exec) execRaw = last.exec;     // no invoice-no column: an undated line continues the bill above
              else if (inv || hasDate) execRaw = 'UNASSIGNED';                     // a real bill with no executive
              else continue;
            }
            var pr = person(execRaw);
            if (!pr) pr = person('UNASSIGNED');
            pr.invoiced += amt;
            var dateCell = (cDate >= 0 && String(row[cDate] == null ? '' : row[cDate]).trim()) ? row[cDate] : (sameInv ? last.date : '');
            var dd = dateCell ? dayInMonth(dateCell) : 0;
            if (dd) { var wk = Math.floor((dd - 1) / 7) + 1; pr.weekly[wk] = (pr.weekly[wk] || 0) + amt; }
            var so = cSO >= 0 ? String(row[cSO] == null ? '' : row[cSO]).trim() : '';
            if (!so && sameInv) so = last.so;
            if (inv || execRaw) last = { inv: inv || last.inv, exec: execRaw, so: so, date: dateCell, cust: cust };
            if (so) pr._so[so] = 1;
            // One line per invoice row: [Sales Order No, day of month (0 = no date), taxable value].
            // The 4S Premier League matches the SO No to the order's WON and counts the
            // bill only once that order is Complete (Installation Done).
            if (amt) pr.lines.push([so, dd, Math.round(amt * 100) / 100]);
          }
        }
      }
    }
  } catch (e) { invoiceError = 'Could not read the sales invoice tab: ' + e.message; }

  // ── 2. Targets from Incentive_Quaterly_Targets ──
  var targetTab = '', targetError = '';
  try {
    var tsh = null;
    ss.getSheets().forEach(function (sh) {
      var k = _mtKey(sh.getName());
      if (!tsh && k.indexOf('INCENTIVE') === 0 && k.indexOf('TARGET') >= 0) tsh = sh;
    });
    if (!tsh) {
      targetError = 'No "Incentive_Quaterly_Targets" tab in the OPS sheet.';
    } else {
      targetTab = tsh.getName();
      var tv = tsh.getDataRange().getValues();
      var thRow = -1, thk = [];
      for (var t = 0; t < Math.min(10, tv.length); t++) {
        var tk = tv[t].map(_mtKey);
        if (_mtCol(tk, ['TARGET']) >= 0 && _mtCol(tk, ['SALESPERSON', 'SALESEXECUTIVE', 'NAME']) >= 0) { thRow = t; thk = tk; break; }
      }
      if (thRow < 0) {
        targetError = '"' + targetTab + '" needs SALES PERSON and TARGET headers.';
      } else {
        var cP  = _mtCol(thk, ['SALESPERSON', 'SALESEXECUTIVE', 'NAME']);
        var cFY = _mtCol(thk, ['FY', 'FINANCIALYEAR']);
        var cM  = _mtCol(thk, ['MONTH']);
        var cT  = _mtCol(thk, ['TARGET']);
        // The CRM dashboard writes a store-level target revision into a
        // per-month column "UPDATED TARGET <MONTH>" (e.g. "UPDATED TARGET
        // DECEMBER") and leaves the original TARGET as the baseline. The live
        // target is that month's UPDATED figure when set (> 0), else TARGET —
        // exactly what the CRM shows. Also accepts a plain "UPDATED TARGET".
        var cU = thk.indexOf('UPDATEDTARGET' + monthName);
        if (cU < 0) cU = thk.indexOf('UPDATEDTARGET');
        if (cU < 0) cU = thk.indexOf('UPDATEDTARGETLAKH');
        if (cM < 0) {
          targetError = '"' + targetTab + '" has no MONTH column.';
        } else {
          // Rows for this month. A row whose FY names another year is skipped; if
          // any row matches the FY exactly, rows with a blank FY are ignored.
          var exact = [], loose = [];
          for (var j = thRow + 1; j < tv.length; j++) {
            var tr = tv[j];
            if (!String(tr[cP] || '').trim()) continue;
            if (_mtMonthOf(tr[cM]) !== mIdx) continue;
            var fm = cFY >= 0 ? _mtFyMatch(tr[cFY], fyStart) : null;
            if (fm === false) continue;
            (fm === true ? exact : loose).push(tr);
          }
          (exact.length ? exact : loose).forEach(function (tr) {
            var pr2 = person(tr[cP]);
            if (!pr2) return;
            var base = _mtNum(tr[cT]);
            var upd  = cU >= 0 ? _mtNum(tr[cU]) : 0;
            var raw  = upd > 0 ? upd : base;          // CRM's effective target
            // TARGET is in lakh (15 → ₹15,00,000). A figure of 1000+ is taken as
            // already being in rupees.
            function toRs(v) { return v >= 1000 ? Math.round(v) : Math.round(v * 100000); }
            pr2.targetLakh = raw >= 1000 ? Math.round(raw / 1000) / 100 : raw;
            pr2.target     = toRs(raw);
            pr2.baseTarget = toRs(base);              // original start-of-month target
            pr2.targetUpdated = upd > 0;
            pr2.hasTarget  = true;
            pr2.name       = String(tr[cP]).trim().replace(/\s+/g, ' ').toUpperCase();   // the target sheet's spelling wins
          });
        }
      }
    }
  } catch (e) { targetError = 'Could not read the targets tab: ' + e.message; }

  // ── 3. The store's Monthly Target (the official 100% figure) + the active mode ──
  // Saved by the CRM in "Incentive_Store_Monthly_Targets" (FY | QUARTER | MONTH |
  // MONTHLY TARGET | ACTIVE MODE | UPDATED AT | CUSTOM %). storeTarget is in rupees
  // (0 = not set). Achieved % is always worked out on this figure. Read exactly
  // like the CRM's get_monthly_store_setting().
  var storeTarget = 0, storeMode = '', storeCustomPct = 0, storeError = '';
  try {
    var ssh = ss.getSheetByName('Incentive_Store_Monthly_Targets');
    var sv = ssh ? ssh.getDataRange().getValues() : [];
    var shk = sv.length ? sv[0].map(_mtKey) : [];
    var sFY = shk.indexOf('FY'), sM = shk.indexOf('MONTH'), sT = shk.indexOf('MONTHLYTARGET'),
        sMode = shk.indexOf('ACTIVEMODE'), sC = shk.indexOf('CUSTOM');
    if (sFY >= 0 && sM >= 0 && sT >= 0) {
      for (var q = 1; q < sv.length; q++) {                       // the last matching row wins
        if (_mtMonthOf(sv[q][sM]) !== mIdx || _mtFyMatch(sv[q][sFY], fyStart) !== true) continue;
        var lakh = _mtNum(sv[q][sT]);
        if (lakh > 10000) lakh = lakh / 100000;                   // typed in rupees by mistake
        storeTarget = Math.max(0, Math.round(lakh * 100000));
        var md = sMode < 0 ? '' : (sv[q][sMode] === 1 ? '100%' : String(sv[q][sMode]).trim().toUpperCase());   // "100%" is stored as the number 1
        var is90 = md === '90%' || md === '0.9';                  // older rows: 90% = custom at 90%
        storeMode = md === '100%' ? '100%' : ((md === 'CUSTOM' || is90) ? 'CUSTOM' : 'ASPIRED');
        var cp = sC >= 0 ? _mtNum(sv[q][sC]) : 0;
        storeCustomPct = (cp >= 1 && cp <= 300) ? cp : 90;
      }
    }
  } catch (e) { storeError = 'Could not read the store monthly target: ' + e.message; }

  var out = Object.keys(people).map(function (k) {
    var pr = people[k];
    pr.orders = Object.keys(pr._so).length;
    delete pr._so;
    pr.invoiced = Math.round(pr.invoiced);
    Object.keys(pr.weekly).forEach(function (w) { pr.weekly[w] = Math.round(pr.weekly[w]); });
    pr.pct = pr.target > 0 ? Math.round(pr.invoiced / pr.target * 1000) / 10 : null;
    return pr;
  }).sort(function (a, b) { return b.invoiced - a.invoiced; });

  return { ok: true, month: mk, monthName: monthName, invoiceTab: invoiceTab, invoiceError: invoiceError, invoiceDated: invoiceDated, invoiceHasSO: invoiceHasSO,
           targetTab: targetTab, targetError: targetError,
           storeTarget: storeTarget, storeMode: storeMode, storeCustomPct: storeCustomPct, storeError: storeError, people: out, scriptVersion: SCRIPT_VERSION };
}

// ─── BIRTHDAY / ANNIVERSARY OFFER LOCK ────────────────────────────────────────
// The special-day offer (sent from My Customers) may go to a customer only ONCE
// per OCCASION per YEAR — so a customer can receive both a birthday offer and an
// anniversary offer, but never two birthday offers (or two anniversary offers) in
// the same year, no matter which salesperson or device sends it. That shared lock
// lives in an "OFFERS SENT" tab in the OPS spreadsheet: one row per
// phone+occasion+year, so any device reading it sees the same locked set. GET
// returns the whole set; the POST claims a (phone, occasion, year) the first time
// it is sent and reports already:true for every later attempt (idempotent), which
// is what stops a duplicate going out in a same-day race between salespeople.
var OFFERS_SHEET_NAME = 'OFFERS SENT';

// Normalise a phone to the 10-digit key used everywhere (last 10 digits).
function _offerPhoneKey(raw) {
  var d = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

// Return (creating if needed) the OFFERS SENT tab with a header row.
function _offersSheet(create) {
  var ss = _openOPS();
  if (!ss) return null;
  var sh = ss.getSheetByName(OFFERS_SHEET_NAME);
  if (!sh && create) {
    sh = ss.insertSheet(OFFERS_SHEET_NAME);
    sh.appendRow(['PHONE', 'OCCASION', 'YEAR', 'CUSTOMER', 'SENT BY', 'DATE']);
    try { sh.getRange(1, 1, 1, 6).setFontWeight('bold'); sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}

// GET: the list of offers already sent (each row is one phone+occasion+year).
// Shape: { ok:true, offers:[{ phone, occasion, year, customer, by, date }], scriptVersion }
function handleOffersSent() {
  try {
    var sh = _offersSheet(false);
    var offers = [];
    if (sh && sh.getLastRow() >= 2) {
      var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues();
      for (var i = 0; i < vals.length; i++) {
        var r = vals[i];
        var phone = _offerPhoneKey(r[0]);
        if (!phone) continue;
        var dv = r[5];
        var dateStr = (dv instanceof Date && !isNaN(dv.getTime()))
          ? _fmtDate(dv, tz, 'yyyy-MM-dd') : String(dv == null ? '' : dv).trim();
        offers.push({
          phone: phone,
          occasion: String(r[1] == null ? '' : r[1]).trim(),
          year: String(r[2] == null ? '' : r[2]).trim(),
          customer: String(r[3] == null ? '' : r[3]).trim(),
          by: String(r[4] == null ? '' : r[4]).trim(),
          date: dateStr
        });
      }
    }
    return { ok: true, offers: offers, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// POST: claim a customer's special-day offer for one occasion+year. Idempotent —
// if that phone+occasion+year is already present the row is left as-is and the
// reply reports already:true (the caller must then NOT send the message).
// body: { phone, occasion?, year?, customer?, by? }
function handleMarkOfferSent(body) {
  var phone = _offerPhoneKey(body && body.phone);
  if (!phone) return { ok: false, error: 'A valid customer phone is required to record the offer.' };
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var occasion = String((body && body.occasion) || '').trim();
  var year     = String((body && body.year) || '').trim() || _fmtDate(new Date(), tz, 'yyyy');
  var customer = String((body && body.customer) || '').trim();
  var by       = String((body && (body.by || body.sentBy)) || '').trim();
  var occLc    = occasion.toLowerCase();

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _offersSheet(true);
    if (!sh) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };
    // Already claimed for this occasion + year? Then it stays locked — never twice.
    if (sh.getLastRow() >= 2) {
      var existing = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues();
      for (var i = 0; i < existing.length; i++) {
        if (_offerPhoneKey(existing[i][0]) === phone &&
            String(existing[i][1] == null ? '' : existing[i][1]).trim().toLowerCase() === occLc &&
            String(existing[i][2] == null ? '' : existing[i][2]).trim() === year) {
          return { ok: true, already: true, phone: phone, occasion: occasion, year: year };
        }
      }
    }
    var dateStr = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
    sh.appendRow([phone, occasion, year, customer, by, dateStr]);
    return { ok: true, already: false, phone: phone, occasion: occasion, year: year };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// POST (admin only): clear the OFFERS SENT lock so every customer can be sent the
// special-day offer again — used for trial runs. Wipes every data row (keeps the
// header) so the shared lock is empty on every device after the next sync. Guarded
// server-side: the caller's role is looked up from the same creds/staff sheets used
// for login and the reset only proceeds when that role is 'admin'.
// body: { by }  (by = the caller's username)
function handleResetOffersSent(body) {
  var by = String((body && (body.by || body.updatedBy)) || '').trim();
  if (_lookupRole(by) !== 'admin') {
    return { ok: false, error: 'Only an admin can reset the offer counter.' };
  }
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _offersSheet(false);
    if (!sh) return { ok: true, cleared: 0 };   // no tab yet → nothing to clear
    var cleared = Math.max(0, sh.getLastRow() - 1);
    if (cleared > 0) sh.deleteRows(2, cleared);
    _appendLog(by, '', 'RESET_OFFERS_SENT', 'Cleared ' + cleared + ' offer lock(s)');
    return { ok: true, cleared: cleared };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Read all manual score rows + the monthly target. Open to any logged-in user
// (the scoreboard is visible to everyone; only editing is admin-gated).
function handleLeagueGet(p) {
  try {
    var sh = _leagueTab();
    var last = sh.getLastRow();
    var rows = [];
    if (last >= 2) {
      var vals = sh.getRange(2, 1, last - 1, LEAGUE_HEADERS.length).getValues();
      vals.forEach(function (r) {
        if (!r[1]) return;                       // no player → skip
        var o = { date: _leagueDate(r[0]), player: String(r[1] || ''), team: String(r[2] || '') };
        var marks = _leagueMarks(r);
        Object.keys(marks).forEach(function (f) { o[f] = marks[f]; });
        o.remarks   = _leagueJson(r[LEAGUE_TARGETADJ_COL + 1]);
        o.notes     = String(r[10] || '');
        o.updatedBy = String(r[11] || '');
        o.updatedAt = _leagueDate(r[12]) ? String(r[12]) : '';
        rows.push(o);
      });
    }
    var props   = PropertiesService.getScriptProperties();
    var target  = Number(props.getProperty('LEAGUE_MONTHLY_TARGET')) || 0;
    var wTarget = Number(props.getProperty('LEAGUE_WEEKLY_TARGET')) || 0;
    var som     = props.getProperty('LEAGUE_SALESMAN_OF_MONTH') || '';
    // Per-month team rosters (admin can re-pick the teams once a month). Stored
    // as a JSON map { "yyyy-mm": { strikers:[…], titans:[…], captains:{…} } }.
    var rosters = {};
    try { rosters = JSON.parse(props.getProperty('LEAGUE_ROSTERS') || '{}') || {}; } catch (e) { rosters = {}; }
    // Admin-adjustable point weights (per criterion). Only the keys the admin has
    // overridden are stored; the client merges these over its built-in defaults.
    var points = {};
    try { points = JSON.parse(props.getProperty('LEAGUE_POINTS') || '{}') || {}; } catch (e) { points = {}; }
    // Players an admin removed from the league: { NAME: 'yyyy-mm' (month removed) }.
    var removedPlayers = {};
    try { removedPlayers = JSON.parse(props.getProperty('LEAGUE_REMOVED_PLAYERS') || '{}') || {}; } catch (e) { removedPlayers = {}; }
    // Salesman of the Month — published per month by an admin:
    // { 'yyyy-mm': { name, score, visible, by, at } }. A hidden entry stays stored
    // (the admin still sees it); players see it only when visible is true.
    var somPublished = {};
    try { somPublished = JSON.parse(props.getProperty('LEAGUE_SOM_PUBLISHED') || '{}') || {}; } catch (e) { somPublished = {}; }
    // Admin-tuned weights for the Salesman-of-the-Month calculation.
    var somWeights = {};
    try { somWeights = JSON.parse(props.getProperty('LEAGUE_SOM_WEIGHTS') || '{}') || {}; } catch (e) { somWeights = {}; }
    // Weekly sales-target points, settled once per week on its last day (7th, 14th, 21st, 28th, month end):
    // { 'yyyy-mm-dd' (week start): { month, src, at, by, players: { NAME: { target, achieved, pts } } } }
    var targetWeeks = {};
    try { targetWeeks = JSON.parse(props.getProperty('LEAGUE_TARGET_WEEKS') || '{}') || {}; } catch (e) { targetWeeks = {}; }
    // Weekly order-discipline deductions, one property per month (LEAGUE_DISC_yyyy-mm)
    // so no single value outgrows the 9 KB property limit:
    // { 'yyyy-mm-dd' (week start): { end, at, by, players: { NAME: { overdue, pendingWon, misOpen, pts } } } }
    var disciplineWeeks = _leagueDisciplineAll(props);
    // Admin switch per league week for the automatic MINUS points (weekly target
    // missed + order deductions): { 'yyyy-mm-dd' (week start): true | false }.
    // A week with no entry follows the default — a full 7-day week carries them,
    // a short week (e.g. 29–30 Nov) does not. Stored results are never edited, so
    // switching a week off reverts its minus points and switching on re-applies them.
    var negWeeks = {};
    try { negWeeks = JSON.parse(props.getProperty('LEAGUE_NEG_WEEKS') || '{}') || {}; } catch (e) { negWeeks = {}; }
    // Bill sales: count bills of orders at "Delivery at Godown" too (admin switch, default off).
    var billGodown = props.getProperty('LEAGUE_BILL_GODOWN') === 'true';
    // Admin revisions of minus points, one property per month (LEAGUE_NEGREV_yyyy-mm):
    // { 'yyyy-mm-dd' (week start): { target: { NAME: pts }, disc: { NAME: { overdue, pendingWon, misOpen } }, ...By/At } }
    var negRevisions = _leagueNegRevAll(props);
    // Weeks an admin closed early on their last day: { 'yyyy-mm-dd' (week start): { by, at } }.
    var closedWeeks = {};
    try { closedWeeks = JSON.parse(props.getProperty('LEAGUE_CLOSED_WEEKS') || '{}') || {}; } catch (e) { closedWeeks = {}; }
    // Frozen weeks / months (League_Snapshots tab) — a closed week's scorecard never changes.
    var snaps = { weeks: {}, months: {} };
    try { snaps = _leagueSnapsAll(); } catch (e) {}
    return { ok: true, weekSnaps: snaps.weeks, monthSnaps: snaps.months, negWeeks: negWeeks, billGodown: billGodown, negRevisions: negRevisions, closedWeeks: closedWeeks, scores: rows, monthlyTarget: target, weeklyTarget: wTarget, salesmanOfMonth: som, rosters: rosters, points: points, removedPlayers: removedPlayers, somPublished: somPublished, somWeights: somWeights, targetWeeks: targetWeeks, disciplineWeeks: disciplineWeeks, scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Upsert one player's manual scores for one date. Admin/manager only.
function handleLeagueSaveScore(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') {
    return { ok: false, error: 'Only a manager or admin can update league scores.' };
  }
  var date   = _leagueDate((body && body.date) || '');
  var player = String((body && body.player) || '').trim();
  var team   = String((body && body.team) || '').trim();
  if (!date || !player) return { ok: false, error: 'date and player are required.' };
  // A closed (frozen) week's score never changes — no manual entries for its dates.
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    var fws = date.slice(0, 8) + ('0' + (Math.floor((Number(date.slice(8, 10)) - 1) / 7) * 7 + 1)).slice(-2);
    if (_leagueWeekFrozen(fws)) return { ok: false, error: 'That league week is closed and its score is frozen — it can no longer be changed.' };
  }

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    haveLock = lock.tryLock(15000);
    if (!haveLock) return { ok: false, error: 'The server is busy — please try again.' };
    var sh = _leagueTab();
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var stamp = _fmtDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss');
    var row = [date, player, team];
    LEAGUE_NUM_FIELDS.forEach(function (f) { row.push(Math.round(Number(body && body[f]) || 0)); });
    row.push(String((body && body.notes) || ''), by, stamp);
    row.push(Math.round(Number(body && body.targetAdj) || 0));   // signed target ± points

    // Find an existing (date, player) row to overwrite.
    var last = sh.getLastRow();
    var foundRow = -1;
    if (last >= 2) {
      var keys = sh.getRange(2, 1, last - 1, 2).getValues();
      for (var i = 0; i < keys.length; i++) {
        if (_leagueDate(keys[i][0]) === date &&
            String(keys[i][1] || '').trim().toLowerCase() === player.toLowerCase()) {
          foundRow = i + 2; break;
        }
      }
    }
    var prevRow = foundRow > 0 ? sh.getRange(foundRow, 1, 1, LEAGUE_HEADERS.length).getValues()[0] : [];
    var prev = _leagueMarks(prevRow), prevRem = _leagueJson(prevRow[LEAGUE_TARGETADJ_COL + 1]);
    // Extra ± points are ADMIN ONLY — anyone else keeps the stored value.
    if (role !== 'admin') row[LEAGUE_TARGETADJ_COL - 1] = prev.targetAdj;
    // An older app version knows neither the later categories nor remarks: keep them as stored.
    var sent = (body && body.remarks && typeof body.remarks === 'object') ? body.remarks : null;
    var extra = {};
    LEAGUE_EXTRA_FIELDS.forEach(function (f) {
      var n = sent ? Math.max(0, Math.round(Number(body[f]) || 0)) : prev[f];
      if (n) extra[f] = n;
    });
    row.push(JSON.stringify(extra));
    // Every mark that is new or changed needs remarks, except reviews.
    var now = _leagueMarks(row), rem = {}, missing = [], byName = String(_lookupName(by) || by);
    Object.keys(LEAGUE_MARK_LABELS).forEach(function (f) {
      if (!now[f]) return;
      var same = now[f] === prev[f], old = prevRem[f];
      var t = (f === 'targetAdj' && role !== 'admin') ? '' : String((sent && sent[f]) || '').trim().slice(0, 300);
      if (!t) { if (!same && f !== 'reviews') missing.push(LEAGUE_MARK_LABELS[f]); else if (old) rem[f] = old; return; }
      rem[f] = (same && old && old.t === t) ? old : { t: t, by: byName, at: stamp };
    });
    if (missing.length) return { ok: false, error: 'Write remarks for: ' + missing.join(', ') + (sent ? '.' : '. Close and reopen the app to get the remarks box.') };
    row.push(JSON.stringify(rem));
    if (foundRow > 0) sh.getRange(foundRow, 1, 1, LEAGUE_HEADERS.length).setValues([row]);
    else              sh.appendRow(row);

    _appendLog(by, '', 'LEAGUE_SCORE', player + ' @ ' + date);
    return { ok: true, remarks: true, scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) { try { SpreadsheetApp.flush(); lock.releaseLock(); } catch (e) {} } }
}

// Settle the weekly sales-target points for finished weeks. The app computes each
// player's ± points (weekly share of the monthly target vs invoiced) when a
// manager/admin opens the league after a week has ended; this stores them ONCE —
// a week that is already settled is never overwritten. A week can be settled
// from its LAST DAY (the 7th, 14th, 21st, 28th or month end) onward. Weeks
// before LEAGUE_TARGET_WEEKS_FROM, and weeks whose last day hasn't come, are refused.
var LEAGUE_TARGET_WEEKS_FROM = '2026-11-01';
function handleLeagueSettleTargetWeeks(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') return { ok: false, error: 'Only a manager or admin can settle weekly target points.' };
  var weeks = body && body.weeks;
  if (!weeks || typeof weeks !== 'object') return { ok: false, error: 'weeks is required.' };
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var today = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    haveLock = lock.tryLock(10000);
    if (!haveLock) return { ok: false, error: 'Busy — try again.' };
    var props = PropertiesService.getScriptProperties();
    var stored = {};
    try { stored = JSON.parse(props.getProperty('LEAGUE_TARGET_WEEKS') || '{}') || {}; } catch (e) { stored = {}; }
    var added = [];
    Object.keys(weeks).forEach(function (ws) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ws) || ws < LEAGUE_TARGET_WEEKS_FROM || stored[ws]) return;
      var y = Number(ws.slice(0, 4)), m = Number(ws.slice(5, 7)) - 1, d = Number(ws.slice(8, 10));
      if ((d - 1) % 7 !== 0) return;                                   // must be a league week start (1, 8, 15, 22, 29)
      var dim = new Date(y, m + 1, 0).getDate();
      var we = ws.slice(0, 8) + ('0' + Math.min(d + 6, dim)).slice(-2);
      if (we > today) return;                                          // the week's last day hasn't come yet
      var w = weeks[ws] || {}, players = {};
      Object.keys(w.players || {}).forEach(function (n) {
        var pl = w.players[n] || {};
        var nm = String(n || '').trim().toUpperCase();
        if (!nm) return;
        players[nm] = {
          target:   Math.max(0, Math.round(Number(pl.target) || 0)),
          achieved: Math.max(0, Math.round(Number(pl.achieved) || 0)),
          pts:      Math.max(-100, Math.min(100, Math.round(Number(pl.pts) || 0)))
        };
      });
      stored[ws] = { month: ws.slice(0, 7), end: we, src: String(w.src || ''), players: players, by: by,
                     at: _fmtDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss') };
      added.push(ws);
    });
    if (added.length) {
      props.setProperty('LEAGUE_TARGET_WEEKS', JSON.stringify(stored));
      _appendLog(by, '', 'LEAGUE_TARGET_WEEKS', 'Settled ' + added.join(', '));
    }
    return { ok: true, added: added, targetWeeks: stored, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── Weekly order-discipline deductions ─────────────────────────────────────
// Per order, charged to its salesperson on the last day of every league week:
// overdue delivery, Pending WON > 24 h, and MIS-committed orders not delivered /
// not fully paid. The app works the counts out from fresh orders + MIS when a
// manager/admin opens the league; this stores each week ONCE (never overwritten).
// They recur because every week is settled afresh from the orders still open.
var LEAGUE_DISCIPLINE_FROM = '2026-11-01';
function _leagueDisciplineAll(props) {
  var all = {}, map = props.getProperties();
  Object.keys(map).forEach(function (k) {
    if (k.indexOf('LEAGUE_DISC_') !== 0) return;
    var m = {};
    try { m = JSON.parse(map[k] || '{}') || {}; } catch (e) { m = {}; }
    Object.keys(m).forEach(function (ws) { all[ws] = m[ws]; });
  });
  return all;
}
function _leagueNegRevAll(props) {
  var all = {}, map = props.getProperties();
  Object.keys(map).forEach(function (k) {
    if (k.indexOf('LEAGUE_NEGREV_') !== 0) return;
    var m = {};
    try { m = JSON.parse(map[k] || '{}') || {}; } catch (e) { m = {}; }
    Object.keys(m).forEach(function (ws) { all[ws] = m[ws]; });
  });
  return all;
}
function handleLeagueSettleDisciplineWeeks(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') return { ok: false, error: 'Only a manager or admin can settle weekly order deductions.' };
  var weeks = body && body.weeks;
  if (!weeks || typeof weeks !== 'object') return { ok: false, error: 'weeks is required.' };
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var today = _fmtDate(new Date(), tz, 'yyyy-MM-dd');
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    haveLock = lock.tryLock(10000);
    if (!haveLock) return { ok: false, error: 'Busy — try again.' };
    var props = PropertiesService.getScriptProperties();
    var byMonth = {}, added = [];
    Object.keys(weeks).forEach(function (ws) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ws) || ws < LEAGUE_DISCIPLINE_FROM) return;
      var y = Number(ws.slice(0, 4)), m = Number(ws.slice(5, 7)) - 1, d = Number(ws.slice(8, 10));
      if ((d - 1) % 7 !== 0) return;                                   // league week start (1, 8, 15, 22, 29)
      var dim = new Date(y, m + 1, 0).getDate();
      var we = ws.slice(0, 8) + ('0' + Math.min(d + 6, dim)).slice(-2);
      if (we > today) return;                                          // the week's last day hasn't come yet
      var key = 'LEAGUE_DISC_' + ws.slice(0, 7);
      if (!byMonth[key]) {
        try { byMonth[key] = JSON.parse(props.getProperty(key) || '{}') || {}; } catch (e) { byMonth[key] = {}; }
      }
      if (byMonth[key][ws]) return;                                    // already settled — never overwrite
      var w = weeks[ws] || {}, players = {};
      var clampN = function (v) { return Math.max(0, Math.min(999, Math.round(Number(v) || 0))); };
      Object.keys(w.players || {}).forEach(function (n) {
        var pl = w.players[n] || {};
        var nm = String(n || '').trim().toUpperCase();
        if (!nm) return;
        players[nm] = { overdue: clampN(pl.overdue), pendingWon: clampN(pl.pendingWon), misOpen: clampN(pl.misOpen),
                        pts: Math.max(-999, Math.min(0, Math.round(Number(pl.pts) || 0))) };
      });
      byMonth[key][ws] = { end: we, players: players, by: by,
                           at: _fmtDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss') };
      added.push(ws);
    });
    Object.keys(byMonth).forEach(function (k) { props.setProperty(k, JSON.stringify(byMonth[k])); });
    if (added.length) _appendLog(by, '', 'LEAGUE_DISCIPLINE_WEEKS', 'Settled ' + added.join(', '));
    return { ok: true, added: added, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// Set league-wide config (monthly target, salesman of the month). Admin/manager only.
function handleLeagueSaveConfig(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') {
    return { ok: false, error: 'Only a manager or admin can change league settings.' };
  }
  try {
    var props = PropertiesService.getScriptProperties();
    if (body && body.monthlyTarget !== undefined && body.monthlyTarget !== null && body.monthlyTarget !== '') {
      props.setProperty('LEAGUE_MONTHLY_TARGET', String(Math.max(0, Math.round(Number(body.monthlyTarget) || 0))));
    }
    if (body && body.weeklyTarget !== undefined && body.weeklyTarget !== null && body.weeklyTarget !== '') {
      props.setProperty('LEAGUE_WEEKLY_TARGET', String(Math.max(0, Math.round(Number(body.weeklyTarget) || 0))));
    }
    if (body && body.salesmanOfMonth !== undefined) {
      props.setProperty('LEAGUE_SALESMAN_OF_MONTH', String(body.salesmanOfMonth || ''));
    }
    // Removing a player from the league is ADMIN ONLY. The client sends the full
    // { NAME: 'yyyy-mm' } map; it replaces the stored one.
    if (body && body.removedPlayers !== undefined && body.removedPlayers !== null) {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can remove a player from the league.' };
      if (typeof body.removedPlayers !== 'object') return { ok: false, error: 'Invalid removedPlayers.' };
      var rmOut = {};
      Object.keys(body.removedPlayers).forEach(function (n) {
        var nm = String(n || '').trim().toUpperCase();
        var mk = String(body.removedPlayers[n] || '').slice(0, 7);
        if (nm && /^\d{4}-\d{2}$/.test(mk)) rmOut[nm] = mk;
      });
      props.setProperty('LEAGUE_REMOVED_PLAYERS', JSON.stringify(rmOut));
      _appendLog(by, '', 'LEAGUE_REMOVED_PLAYERS', Object.keys(rmOut).join('/') || '(none)');
    }
    // Monthly team roster — merge one month's roster into the stored map. The
    // teams can be re-picked once a month; this replaces that month's entry.
    // Salesman of the Month — publish / hide one month's result. ADMIN ONLY.
    if (body && body.somPublish && typeof body.somPublish === 'object') {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can publish the Salesman of the Month.' };
      var sp = body.somPublish;
      var smk = String(sp.month || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(smk)) return { ok: false, error: 'Invalid month for Salesman of the Month.' };
      var somMap = {};
      try { somMap = JSON.parse(props.getProperty('LEAGUE_SOM_PUBLISHED') || '{}') || {}; } catch (e) { somMap = {}; }
      somMap[smk] = {
        name: String(sp.name || '').trim().toUpperCase(),
        score: Math.round((Number(sp.score) || 0) * 10) / 10,
        visible: !!sp.visible,
        by: by,
        at: _fmtDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss')
      };
      props.setProperty('LEAGUE_SOM_PUBLISHED', JSON.stringify(somMap));
      _appendLog(by, '', 'LEAGUE_SOM', smk + ' ' + somMap[smk].name + (somMap[smk].visible ? ' (visible)' : ' (hidden)'));
    }
    // Minus points on / off for one league week. ADMIN ONLY.
    // body.negWeek = { week: 'yyyy-mm-dd' (week start), on: true | false | null (null → default) }
    if (body && body.negWeek && typeof body.negWeek === 'object') {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can switch minus points for a week.' };
      var nwk = String(body.negWeek.week || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nwk) || (Number(nwk.slice(8, 10)) - 1) % 7 !== 0) return { ok: false, error: 'Invalid league week.' };
      var negMap = {};
      try { negMap = JSON.parse(props.getProperty('LEAGUE_NEG_WEEKS') || '{}') || {}; } catch (e) { negMap = {}; }
      var nOn = body.negWeek.on;
      if (nOn === true || nOn === false) negMap[nwk] = nOn; else delete negMap[nwk];
      props.setProperty('LEAGUE_NEG_WEEKS', JSON.stringify(negMap));
      _appendLog(by, '', 'LEAGUE_NEG_WEEK', nwk + ' minus points ' + (nOn === true ? 'ON' : nOn === false ? 'OFF' : 'default'));
    }
    // Close a league week early (on its last day) instead of at midnight. ADMIN ONLY.
    // body.closeWeek = { week: 'yyyy-mm-dd' (week start) }
    if (body && body.closeWeek && typeof body.closeWeek === 'object') {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can close a week.' };
      var cwk = String(body.closeWeek.week || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cwk) || (Number(cwk.slice(8, 10)) - 1) % 7 !== 0) return { ok: false, error: 'Invalid league week.' };
      var ctz = Session.getScriptTimeZone() || 'Asia/Kolkata';
      var cdim = new Date(Number(cwk.slice(0, 4)), Number(cwk.slice(5, 7)), 0).getDate();
      var cwe = cwk.slice(0, 8) + ('0' + Math.min(Number(cwk.slice(8, 10)) + 6, cdim)).slice(-2);
      if (cwe > _fmtDate(new Date(), ctz, 'yyyy-MM-dd')) return { ok: false, error: 'A week can only be closed on its last day.' };
      var closedMap = {};
      try { closedMap = JSON.parse(props.getProperty('LEAGUE_CLOSED_WEEKS') || '{}') || {}; } catch (e) { closedMap = {}; }
      if (body.closeWeek.open === true) {
        // Reopen: only a week closed early, and only while it is still its last day.
        if (!closedMap[cwk]) return { ok: false, error: 'This week was not closed early.' };
        if (cwe < _fmtDate(new Date(), ctz, 'yyyy-MM-dd')) return { ok: false, error: 'The week has already ended — it can no longer be reopened.' };
        delete closedMap[cwk];
        props.setProperty('LEAGUE_CLOSED_WEEKS', JSON.stringify(closedMap));
        // Remove the points applied at closing so they are applied afresh later.
        var tw = {};
        try { tw = JSON.parse(props.getProperty('LEAGUE_TARGET_WEEKS') || '{}') || {}; } catch (e) { tw = {}; }
        if (tw[cwk]) { delete tw[cwk]; props.setProperty('LEAGUE_TARGET_WEEKS', JSON.stringify(tw)); }
        var dkey = 'LEAGUE_DISC_' + cwk.slice(0, 7), dm = {};
        try { dm = JSON.parse(props.getProperty(dkey) || '{}') || {}; } catch (e) { dm = {}; }
        if (dm[cwk]) { delete dm[cwk]; props.setProperty(dkey, JSON.stringify(dm)); }
        try { _leagueDropSnaps(cwk); } catch (e) {}                       // frozen again when it closes
        _appendLog(by, '', 'LEAGUE_REOPEN_WEEK', cwk);
      } else {
        if (!closedMap[cwk]) closedMap[cwk] = { by: by, at: _fmtDate(new Date(), ctz, 'yyyy-MM-dd HH:mm:ss') };
        props.setProperty('LEAGUE_CLOSED_WEEKS', JSON.stringify(closedMap));
        _appendLog(by, '', 'LEAGUE_CLOSE_WEEK', cwk);
      }
    }
    // Bill sales — include "Delivery at Godown" orders. ADMIN ONLY. body.billGodown = true | false
    if (body && (body.billGodown === true || body.billGodown === false)) {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can change the godown switch.' };
      props.setProperty('LEAGUE_BILL_GODOWN', body.billGodown ? 'true' : 'false');
      _appendLog(by, '', 'LEAGUE_BILL_GODOWN', body.billGodown ? 'ON' : 'OFF');
    }
    // Revise the minus points of one league week (locked / settled weeks included). ADMIN ONLY.
    // body.negRevision = { week: 'yyyy-mm-dd', section: 'target' | 'disc', players: {…} | null (null → back to auto) }
    if (body && body.negRevision && typeof body.negRevision === 'object') {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can revise minus points.' };
      var nr = body.negRevision;
      var rwk = String(nr.week || '').slice(0, 10);
      var sec = String(nr.section || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rwk) || (Number(rwk.slice(8, 10)) - 1) % 7 !== 0) return { ok: false, error: 'Invalid league week.' };
      if (sec !== 'target' && sec !== 'disc') return { ok: false, error: 'Invalid section.' };
      var rkey = 'LEAGUE_NEGREV_' + rwk.slice(0, 7);
      var revMap = {};
      try { revMap = JSON.parse(props.getProperty(rkey) || '{}') || {}; } catch (e) { revMap = {}; }
      var wrev = revMap[rwk] || {};
      if (nr.players && typeof nr.players === 'object') {
        var outP = {};
        var cnt = function (v) { return Math.max(0, Math.min(999, Math.round(Number(v) || 0))); };
        Object.keys(nr.players).forEach(function (n) {
          var nm = String(n || '').trim().toUpperCase();
          if (!nm) return;
          var pv = nr.players[n];
          if (sec === 'target') outP[nm] = Math.max(-100, Math.min(100, Math.round(Number(pv) || 0)));
          else outP[nm] = { overdue: cnt(pv && pv.overdue), pendingWon: cnt(pv && pv.pendingWon), misOpen: cnt(pv && pv.misOpen) };
        });
        wrev[sec] = outP;
        wrev[sec + 'By'] = by;
        wrev[sec + 'At'] = _fmtDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss');
      } else {
        delete wrev[sec]; delete wrev[sec + 'By']; delete wrev[sec + 'At'];
      }
      if (wrev.target || wrev.disc) revMap[rwk] = wrev; else delete revMap[rwk];
      if (Object.keys(revMap).length) props.setProperty(rkey, JSON.stringify(revMap)); else props.deleteProperty(rkey);
      _appendLog(by, '', 'LEAGUE_NEG_REVISION', rwk + ' ' + sec + ' ' + (nr.players ? JSON.stringify(wrev[sec]) : '(reset to auto)'));
    }
    // Salesman-of-the-Month calculation weights. ADMIN ONLY.
    if (body && body.somWeights && typeof body.somWeights === 'object') {
      if (role !== 'admin') return { ok: false, error: 'Only an admin can change the Salesman of the Month weights.' };
      var SW_KEYS = ['orders', 'sales', 'reviews', 'negatives', 'target'];
      var sw = {};
      SW_KEYS.forEach(function (k) {
        var v = body.somWeights[k];
        if (v !== undefined && v !== null && v !== '') sw[k] = Math.max(0, Math.round(Number(v) || 0));
      });
      props.setProperty('LEAGUE_SOM_WEIGHTS', JSON.stringify(sw));
      _appendLog(by, '', 'LEAGUE_SOM_WEIGHTS', JSON.stringify(sw));
    }
    if (body && body.rosterMonth && body.roster && typeof body.roster === 'object') {
      var monthKey = String(body.rosterMonth).slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(monthKey)) {
        var rosters = {};
        try { rosters = JSON.parse(props.getProperty('LEAGUE_ROSTERS') || '{}') || {}; } catch (e) { rosters = {}; }
        var _clean = function (arr) { return (arr || []).map(function (n) { return String(n || '').trim(); }).filter(String); };
        var r = body.roster;
        // Only an admin may bring a NEW player into the league. A manager can
        // re-assign the known players (defaults + anyone in a saved roster).
        if (role !== 'admin') {
          var known = { PRITISH: 1, ARCHITA: 1, BISWAJIT: 1, SWATI: 1, ADITYA: 1, SAROJ: 1 };
          Object.keys(rosters).forEach(function (mk) {
            var o = rosters[mk] || {};
            (o.strikers || []).concat(o.titans || []).forEach(function (n) { known[String(n || '').trim().toUpperCase()] = 1; });
          });
          var unknown = _clean(r.strikers).concat(_clean(r.titans)).filter(function (n) { return !known[n.toUpperCase()]; });
          if (unknown.length) return { ok: false, error: 'Only an admin can add a new player (' + unknown.join(', ') + ').' };
        }
        var caps = (r.captains && typeof r.captains === 'object') ? r.captains : {};
        rosters[monthKey] = {
          strikers: _clean(r.strikers),
          titans:   _clean(r.titans),
          captains: { strikers: String(caps.strikers || ''), titans: String(caps.titans || '') },
          updatedBy: by,
          updatedAt: _fmtDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss')
        };
        props.setProperty('LEAGUE_ROSTERS', JSON.stringify(rosters));
        _appendLog(by, '', 'LEAGUE_ROSTER', monthKey + ' S=' + rosters[monthKey].strikers.join('/') + ' T=' + rosters[monthKey].titans.join('/'));
      }
    }
    // Admin-adjustable point weights. Merge any provided keys over the stored map
    // (validated against the known criteria; values rounded to whole points).
    if (body && body.points && typeof body.points === 'object') {
      var POINT_KEYS = ['salesConv','review','happyCalling','leadConv','leadBooked','leadCompleted','teleConv','teleConvReview','followupMissed','timingPenalty','dressCode','targetWeek','overdueDelivery','pendingWon','misOpen','leadLost','leadFollowup','leadConvBook','leadConvSame','leadNotConv','leadFuMiss'].concat(LEAGUE_EXTRA_FIELDS);
      var pts = {};
      try { pts = JSON.parse(props.getProperty('LEAGUE_POINTS') || '{}') || {}; } catch (e) { pts = {}; }
      POINT_KEYS.forEach(function (k) {
        var v = body.points[k];
        if (v !== undefined && v !== null && v !== '') pts[k] = Math.round(Number(v) || 0);
      });
      props.setProperty('LEAGUE_POINTS', JSON.stringify(pts));
      _appendLog(by, '', 'LEAGUE_POINTS', JSON.stringify(pts));
    }
    _appendLog(by, '', 'LEAGUE_CONFIG', 'monthly=' + (body && body.monthlyTarget) + ' weekly=' + (body && body.weeklyTarget) + ' som=' + (body && body.salesmanOfMonth));
    return { ok: true, scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
}

// ─── Offer / Sweetener scheme end date ────────────────────────────────────────
// A single shared end date (yyyy-mm-dd, IST) after which every offer expires:
// the app's Offer Zone reads "No offers" and the SWEETENER scheme tag stops
// showing on items. Stored in Script Properties so it is global across devices
// and returned on every priceList response (stamped fresh, even from cache).
function _getOfferEndDate() {
  try { return PropertiesService.getScriptProperties().getProperty('OFFER_END_DATE') || ''; }
  catch (e) { return ''; }
}

// Set (or clear) the offer end date. Admin/manager only. An empty value clears
// the window, so offers/tags behave as before (no expiry).
function handleSaveOfferConfig(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') {
    return { ok: false, error: 'Only a manager or admin can change the offer end date.' };
  }
  try {
    var v = String((body && body.offerEndDate) || '').trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { ok: false, error: 'Date must be in yyyy-mm-dd format.' };
    var props = PropertiesService.getScriptProperties();
    if (v) props.setProperty('OFFER_END_DATE', v);
    else   props.deleteProperty('OFFER_END_DATE');
    _appendLog(by, '', 'OFFER_END_DATE', v || '(cleared)');
    return { ok: true, offerEndDate: v, scriptVersion: SCRIPT_VERSION };
  } catch (e) { return { ok: false, error: e.message }; }
}

// ─── Sweetener scheme import from Gmail ───────────────────────────────────────
// Godrej mails the sweetener product list as an attachment on the
// "Best Fest_Spotlight_Sweetener Product List …" email. This pulls the
// newest such email's spreadsheet attachment(s) (xlsx / xls / csv), finds the
// item-code + discount columns and rewrites the OPS "sweetener_scheme" tab
// (ITEM CODE | ITEM DESCRIPTION | DSICOUNT | SOURCE) — which is what the app's
// Offer Zone and SWEETENER tags already read. The attachment is also copied
// as-is into "Sweetener_Email_Raw" for reference.
//
// Run importSweetenerFromEmail() once from the Apps Script editor to grant the
// Gmail permission and do the first import; after that, managers can re-run it
// from the app (Offer Zone → "Fetch latest sweetener list from email").
// The subject changes from mail to mail, e.g.
//   "Updated Q3'26 Grand Festive Offer | Best Fest_Spotlight_Sweetener Product List and Offer"
//   "Best Fest_ Spotlight_ Sweetener Product List - Limited Period Offer"   (18 Dec 2026)
// so match the stable core phrase "Sweetener Product List" anywhere in the subject
// (exact-phrase subject search, verified in Gmail), then re-check it in code
// (recall notices are skipped). The newest matching email wins.
var SWEETENER_EMAIL_SUBJECT = 'Sweetener Product List';
var SWEETENER_EMAIL_QUERY = 'subject:"' + SWEETENER_EMAIL_SUBJECT + '" has:attachment';
var SWEETENER_TAB_NAME    = 'sweetener_scheme';
var SWEETENER_RAW_TAB     = 'Sweetener_Email_Raw';
var SWEETENER_GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

function importSweetenerFromEmail() {
  // Google's consent screen lets each permission be ticked separately; if the
  // Gmail box was left unticked the script runs without Gmail. requireScopes
  // re-opens the consent dialog for just the missing permission.
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, [SWEETENER_GMAIL_SCOPE]);
  var res = _importSweetenerFromEmail('editor');
  console.log(JSON.stringify(res, null, 2));
  // Fail loudly in the editor so the reason shows as a red error, not a quiet log line.
  if (!res.ok) throw new Error('Sweetener import failed: ' + res.error);
  return res;
}

function handleFetchSweetenerEmail(body) {
  var by = String((body && body.by) || '').trim();
  var role = _lookupRole(by);
  if (role !== 'admin' && role !== 'manager') {
    return { ok: false, error: 'Only a manager or admin can import the sweetener list.' };
  }
  return _importSweetenerFromEmail(by);
}

function _getSweetenerImportMeta() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty('SWEETENER_IMPORT_META');
    return v ? JSON.parse(v) : null;
  } catch (e) { return null; }
}

function _importSweetenerFromEmail(by) {
  try {
    // From the app (web app) no consent dialog can be shown — say so plainly.
    try {
      var ai = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL, [SWEETENER_GMAIL_SCOPE]);
      if (ai.getAuthorizationStatus() === ScriptApp.AuthorizationStatus.REQUIRED) {
        return { ok: false, error: 'Gmail permission has not been granted to the backend. In the Apps Script editor, run importSweetenerFromEmail() and TICK the Gmail ("View your email messages and settings") box on the Google consent screen.' };
      }
    } catch (e) { /* older runtimes: fall through to the search, which reports it */ }
    var threads;
    try { threads = GmailApp.search(SWEETENER_EMAIL_QUERY, 0, 10); }
    catch (e) {
      return { ok: false, error: 'Gmail search failed — in the Apps Script editor run importSweetenerFromEmail() and make sure the Gmail box is TICKED on the consent screen. Details: ' + e.message };
    }
    if (!threads || !threads.length) return { ok: false, error: 'No email with "' + SWEETENER_EMAIL_SUBJECT + '" in the subject (with an attachment) was found.' };

    // Newest message (across the matching threads) with a spreadsheet attachment.
    var picked = null;
    threads.forEach(function(t) {
      t.getMessages().forEach(function(m) {
        var subj = _normSubj(m.getSubject());
        if (subj.indexOf(_normSubj(SWEETENER_EMAIL_SUBJECT)) < 0 || /^RECALL:/.test(subj)) return;
        var atts = m.getAttachments({ includeInlineImages: false }).filter(_isSheetAttachment);
        if (!atts.length) return;
        if (!picked || m.getDate() > picked.msg.getDate()) picked = { msg: m, atts: atts };
      });
    });
    if (!picked) return { ok: false, error: 'An email matching "' + SWEETENER_EMAIL_SUBJECT + '" was found but it has no Excel / CSV attachment.' };

    var out = [], raw = [], files = [], warnings = [], sheets = [];
    picked.atts.forEach(function(a) {
      var tables = _attachmentToTables(a);
      files.push(a.getName());
      tables.forEach(function(tb) {
        if (tb.rows.length) {
          raw.push([a.getName() + ' › ' + tb.name]);
          tb.rows.forEach(function(r) { raw.push(r); });
          raw.push([]);
        }
        var parsed = _parseSweetenerRows(tb.rows, a.getName() + ' › ' + tb.name);
        if (parsed.error) warnings.push(parsed.error);
        sheets.push(tb.name + ': ' + parsed.rows.length + ' items' + (parsed.cols ? ' [' + parsed.cols + ']' : '') + (parsed.header ? ' (header: ' + parsed.header + ')' : ''));
        Array.prototype.push.apply(out, parsed.rows);
      });
    });

    if (!out.length) {
      return { ok: false, error: 'Could not find item-code + discount columns in the attachment(s): ' + files.join(', ') + '. ' + warnings.join(' | '), sheets: sheets,
               email: picked.msg.getSubject() + ' (' + picked.msg.getDate() + ')' };
    }

    // De-duplicate by item code (first occurrence wins).
    var seen = {}, rows = [];
    out.forEach(function(r) { var k = r[0].toUpperCase(); if (!seen[k]) { seen[k] = 1; rows.push(r); } });

    var opsSS = _openOPS();
    if (!opsSS) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };

    var sh = null, names = ['sweetener_scheme', 'Sweetener_Scheme', 'Sweetener Scheme', 'sweetener scheme', 'SWEETENER_SCHEME'];
    for (var c = 0; c < names.length; c++) { sh = opsSS.getSheetByName(names[c]); if (sh) break; }
    if (!sh) sh = opsSS.insertSheet(SWEETENER_TAB_NAME);
    sh.clearContents();
    var data = [['ITEM CODE', 'ITEM DESCRIPTION', 'DSICOUNT', 'SOURCE', 'CATEGORY', 'CPL BASIC', 'OFFER BASIC']].concat(rows);
    sh.getRange(1, 1, data.length, 7).setNumberFormat('@').setValues(data);
    sh.getRange(1, 1, 1, 7).setFontWeight('bold');
    sh.setFrozenRows(1);

    // Raw copy of the attachment for reference.
    if (raw.length) {
      var rs = opsSS.getSheetByName(SWEETENER_RAW_TAB) || opsSS.insertSheet(SWEETENER_RAW_TAB);
      rs.clearContents();
      var w = raw.reduce(function(m, r) { return Math.max(m, r.length); }, 1);
      var grid = raw.map(function(r) { var x = r.slice(); while (x.length < w) x.push(''); return x; });
      rs.getRange(1, 1, grid.length, w).setValues(grid);
    }

    var meta = {
      at: new Date().toISOString(), by: by || '',
      subject: picked.msg.getSubject(),
      emailDate: picked.msg.getDate().toISOString(),
      files: files, rows: rows.length
    };
    PropertiesService.getScriptProperties().setProperty('SWEETENER_IMPORT_META', JSON.stringify(meta));
    try { CacheService.getScriptCache().remove('pricelist_' + SCRIPT_VERSION + '_meta'); } catch (e) {}
    _appendLog(by || 'system', '', 'SWEETENER_IMPORT', rows.length + ' items from ' + files.join(', ') + ' (' + meta.emailDate + ')');

    var res = { ok: true, rows: rows.length, meta: meta, sheets: sheets, scriptVersion: SCRIPT_VERSION };
    if (warnings.length) res.warnings = warnings;
    return res;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Case-, underscore- and spacing-insensitive subject comparison.
function _normSubj(v) { return String(v || '').replace(/[_\s]+/g, ' ').trim().toUpperCase(); }

function _isSheetAttachment(a) {
  var n = String(a.getName() || '').toLowerCase();
  var ct = String(a.getContentType() || '').toLowerCase();
  return /\.(xlsx|xlsm|xls|csv)$/.test(n) || ct.indexOf('spreadsheet') >= 0 || ct.indexOf('excel') >= 0 || ct === 'text/csv';
}

// Returns [{ name, rows: [[...]] }] — one entry per sheet in the attachment.
function _attachmentToTables(att) {
  var name = String(att.getName() || '');
  if (/\.csv$/i.test(name) || String(att.getContentType()).toLowerCase() === 'text/csv') {
    return [{ name: 'csv', rows: Utilities.parseCsv(att.getDataAsString()) }];
  }
  if (/\.xls$/i.test(name)) {
    throw new Error(name + ' is an old-format .xls file — only .xlsx / .csv can be read. Ask for the list as .xlsx.');
  }
  // .xlsx is a zip of XML parts — read it directly (no Drive API, no temp file).
  var parts;
  try { parts = Utilities.unzip(att.copyBlob().setContentType('application/zip')); }
  catch (e) { throw new Error('Could not open ' + name + ' as an .xlsx file: ' + e.message); }
  var files = {};
  parts.forEach(function(b) { files[String(b.getName()).replace(/^\/+/, '')] = b.getDataAsString('UTF-8'); });
  return _xlsxTablesFromParts(files);
}

// files: { 'xl/workbook.xml': '<xml…>', … } → [{ name, rows: [[cell text…]] }]
// in workbook sheet order. Cells come back as text (numbers as their raw value,
// e.g. a 35% cell → "0.35", which the sweetener parser reads as 35%).
function _xlsxTablesFromParts(files) {
  var wb = files['xl/workbook.xml'];
  if (!wb) throw new Error('Not a valid .xlsx (xl/workbook.xml missing).');

  // Shared strings (rich-text runs are concatenated).
  var shared = [];
  var ssXml = files['xl/sharedStrings.xml'] || '';
  var siRe = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g, m;
  while ((m = siRe.exec(ssXml))) shared.push(_xlsxText(m[1]));

  // rId → worksheet path.
  var rels = {}, relXml = files['xl/_rels/workbook.xml.rels'] || '';
  var relRe = /<Relationship\b([^>]*)\/?>/g;
  while ((m = relRe.exec(relXml))) {
    var id = _xmlAttr(m[1], 'Id'), tg = _xmlAttr(m[1], 'Target');
    if (id && tg) rels[id] = tg.charAt(0) === '/' ? tg.slice(1) : 'xl/' + tg.replace(/^\.\//, '');
  }

  var out = [], shRe = /<(?:\w+:)?sheet\b([^>]*)\/?>/g;
  while ((m = shRe.exec(wb))) {
    var nm = _xmlDecode(_xmlAttr(m[1], 'name') || '');
    var rid = _xmlAttr(m[1], 'r:id') || _xmlAttr(m[1], 'id');
    var path = rels[rid];
    var xml = path && files[path];
    if (!xml) continue;
    out.push({ name: nm, rows: _xlsxSheetRows(xml, shared) });
  }
  return out;
}

function _xlsxSheetRows(xml, shared) {
  var rows = [], rowRe = /<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g, rm;
  var cRe = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
  var autoR = 0;
  while ((rm = rowRe.exec(xml))) {
    var rAttr = parseInt(_xmlAttr(rm[1], 'r'), 10);
    var ri = (rAttr > 0 ? rAttr : autoR + 1) - 1;
    autoR = ri + 1;
    var row = [], cm, autoC = 0;
    cRe.lastIndex = 0;
    var body = rm[2] || '';
    while ((cm = cRe.exec(body))) {
      var ref = _xmlAttr(cm[1], 'r'), t = _xmlAttr(cm[1], 't') || '';
      var ci = ref ? _xlsxColIdx(ref) : autoC;
      autoC = ci + 1;
      var inner = cm[2] || '', val = '';
      if (t === 'inlineStr') val = _xlsxText(inner);
      else {
        var vm = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
        var v = vm ? _xmlDecode(vm[1]) : '';
        if (t === 's') val = shared[parseInt(v, 10)] || '';
        else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
        else if (t === 'e') val = '';
        else val = v;
      }
      row[ci] = String(val).trim();
    }
    for (var k = 0; k < row.length; k++) if (row[k] === undefined) row[k] = '';
    rows[ri] = row;
  }
  for (var i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

function _xlsxText(frag) {
  var s = '', tRe = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g, m;
  while ((m = tRe.exec(frag))) s += m[1];
  return _xmlDecode(s);
}
function _xlsxColIdx(ref) {
  var letters = String(ref).replace(/[^A-Z]/gi, '').toUpperCase(), n = 0;
  for (var i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}
function _xmlAttr(attrs, name) {
  var re = new RegExp('(?:^|\\s)' + name.replace(':', '\\:') + '\\s*=\\s*"([^"]*)"');
  var m = re.exec(attrs);
  return m ? m[1] : '';
}
function _xmlDecode(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, function(_, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function(_, d) { return String.fromCharCode(parseInt(d, 10)); })
    .replace(/&amp;/g, '&');
}

// Find the header row (first 40 rows) and pull ITEM CODE / DESCRIPTION /
// DISCOUNT (+ the offer CATEGORY like A1 / B2 when present). Header names are
// only a first guess: every column is also checked by its CONTENTS, so a
// category column ("A1") is never taken as the discount and the description is
// the column that actually holds product names. With no discount column, the %
// is computed from list + discounted price columns.
// Returns { rows: [[code, desc, disc, source, category]], header, cols }.
function _parseSweetenerRows(rows, source) {
  var CODE  = ['ITEM CODE', 'ITEMCODE', 'ITEM NO', 'LN CODE', 'LN', 'CODE', 'MATERIAL CODE', 'MATERIAL', 'SKU', 'SKU CODE', 'PRODUCT CODE', 'ARTICLE CODE'];
  var DESC  = ['ITEM DESCRIPTION', 'DESCRIPTION', 'ITEM DESC', 'LN DESCRIPTION', 'LN DESC', 'ITEM NAME', 'PRODUCT NAME', 'PRODUCT DESCRIPTION', 'PRODUCT DESC',
               'MATERIAL DESCRIPTION', 'MATERIAL DESC', 'DESC', 'PRODUCT', 'NAME', 'MODEL', 'ITEM'];
  var DISC  = ['DSICOUNT', 'DISCOUNT', 'DISCOUNT %', 'DISC', 'DISC %', 'SWEETENER DISCOUNT', 'SWEETENER %', 'OFFER DISCOUNT', 'OFFER %',
               'SCHEME DISCOUNT', 'CONSUMER DISCOUNT', 'CUSTOMER DISCOUNT', 'DISCOUNT ON CPL', '% OFF', 'OFF %', '%'];
  var LIST  = ['CUSTOMER BASIC', 'CPL', 'CPL BASIC', 'BASIC', 'BASIC PRICE', 'LIST PRICE', 'MRP'];
  var OFFER = ['DISCOUNTED CUSTOMER BASIC', 'DISCOUNTED BASIC', 'DISCOUNTED CPL', 'DISCOUNTED PRICE', 'DISCOUNTED MRP',
               'OFFER PRICE', 'OFFER BASIC', 'NET PRICE', 'SWEETENER PRICE', 'SPECIAL PRICE'];
  // Columns that are never the discount (contents are checked as well, so a
  // price or a category code can't pass as a percentage anyway).
  var NOT_DISC_HDR = /CAT|SECTION|CODE|TYPE|STOCK|QTY|SLAB|SCHEME NAME|DISCOUNTED/;

  for (var h = 0; h < Math.min(rows.length, 40); h++) {
    var hdr = (rows[h] || []).map(function(c) { return String(c || '').toUpperCase().replace(/\s+/g, ' ').trim(); });
    var cCode = _hdrKeyIdxAll(hdr, CODE)[0];
    if (cCode === undefined) cCode = -1;
    if (cCode < 0) {   // loose: a short header mentioning CODE (e.g. "LN Code No.")
      for (var k = 0; k < hdr.length; k++) { if (/CODE/.test(hdr[k]) && hdr[k].length <= 25) { cCode = k; break; } }
    }
    if (cCode < 0) continue;

    // Data rows = rows below the header with a code-looking value (letters/digits, ≥4 chars).
    var data = [];
    for (var i = h + 1; i < rows.length; i++) {
      var cv = String((rows[i] || [])[cCode] || '').trim();
      if (cv.length >= 4 && /^[A-Za-z0-9][A-Za-z0-9\-\/\.]*$/.test(cv) && !/^(TOTAL|GRAND)/i.test(cv)) data.push(rows[i]);
    }
    if (!data.length) continue;

    var width = hdr.length;
    data.forEach(function(r) { if (r.length > width) width = r.length; });
    var st = [];
    for (var j = 0; j < width; j++) st.push(_swColStats(data, j, hdr[j] || ''));

    // Description: a header match that really holds text, else the wordiest text column.
    var cDesc = -1, dCand = _hdrKeyIdxAll(hdr, DESC, [cCode]);
    for (var a = 0; a < dCand.length; a++) if (st[dCand[a]].text >= 0.5 && st[dCand[a]].avgLen > 5) { cDesc = dCand[a]; break; }
    if (cDesc < 0) {
      var best = 0;
      for (j = 0; j < width; j++) {
        if (j === cCode) continue;
        var score = st[j].text * st[j].avgLen * (st[j].words >= 1.5 ? 2 : 1);
        if (st[j].text >= 0.5 && st[j].avgLen > 5 && score > best) { best = score; cDesc = j; }
      }
    }

    // Discount: header match whose values are percentages, else loose header,
    // else the column whose contents are most consistently percentages.
    var cDisc = -1, xCand = _hdrKeyIdxAll(hdr, DISC, [cCode, cDesc]);
    for (a = 0; a < xCand.length; a++) if (st[xCand[a]].pct >= 0.5) { cDisc = xCand[a]; break; }
    if (cDisc < 0) {
      for (j = 0; j < width; j++) {
        if (j === cCode || j === cDesc || NOT_DISC_HDR.test(hdr[j] || '')) continue;
        if (/DISC|DSIC|SWEET|%|OFF/.test(hdr[j] || '') && st[j].pct >= 0.5) { cDisc = j; break; }
      }
    }
    if (cDisc < 0) {
      var bestP = 0.6;
      for (j = 0; j < width; j++) {
        var hj = hdr[j] || '';
        if (j === cCode || j === cDesc || NOT_DISC_HDR.test(hj) || (/PRICE|BASIC|VALUE|AMOUNT|MRP/.test(hj) && !/DISC|%/.test(hj))) continue;
        if (st[j].pctStrict >= bestP) { bestP = st[j].pctStrict; cDisc = j; }
      }
    }

    // List + discounted price columns (kept so the app shows the sheet's own prices).
    var cOffer = (_hdrKeyIdxAll(hdr, OFFER, [cCode, cDesc, cDisc])[0]);
    var cList  = (_hdrKeyIdxAll(hdr, LIST, [cCode, cDesc, cDisc, cOffer === undefined ? -1 : cOffer])[0]);
    if (cOffer === undefined) cOffer = -1;
    if (cList === undefined) cList = -1;
    if (cList >= 0 && st[cList].num < 0.5) cList = -1;
    if (cOffer >= 0 && st[cOffer].num < 0.5) cOffer = -1;
    // Looser header match for prices ("CPL (Rs)", "Customer Basic Price", "Offer Basic Rs." …),
    // only for columns that really hold prices.
    var isPriceCol = function(j) { return j !== cCode && j !== cDesc && j !== cDisc && st[j] && st[j].num >= 0.7 && st[j].avgNum > 100; };
    if (cOffer < 0) for (var po = 0; po < width; po++) {
      if (isPriceCol(po) && /DISCOUNTED|OFFER|NET|SPECIAL|AFTER/.test(hdr[po] || '')) { cOffer = po; break; }
    }
    if (cList < 0) for (var pl = 0; pl < width; pl++) {
      if (pl !== cOffer && isPriceCol(pl) && /CPL|BASIC|MRP|RATE|PRICE|LIST/.test(hdr[pl] || '') && !/DISCOUNTED|OFFER|NET|SPECIAL|AFTER|STOCK|QTY/.test(hdr[pl] || '')) { cList = pl; break; }
    }
    if (cDisc < 0) {
      if (cList < 0 || cOffer < 0) {
        // Contents fallback: two price columns (mostly numbers, avg > 500, not
        // stock/qty) where the later one is lower than the earlier in ≥80% of rows.
        var pc = [];
        for (j = 0; j < width; j++) {
          if (j !== cCode && j !== cDesc && st[j].num >= 0.8 && st[j].avgNum > 500 && !/STOCK|QTY|QUANTITY|SR|S NO|SL/.test(hdr[j] || '')) pc.push(j);
        }
        var bestPair = null, bestHit = 0.8;
        for (var x = 0; x < pc.length; x++) for (var y = x + 1; y < pc.length; y++) {
          var hit = 0, tot = 0;
          for (i = 0; i < data.length; i++) {
            var A = _swNum(data[i][pc[x]]), B = _swNum(data[i][pc[y]]);
            if (A > 0 && B > 0) { tot++; if (B < A && B > A * 0.1) hit++; }
          }
          if (tot && hit / tot >= bestHit) { bestHit = hit / tot; bestPair = [pc[x], pc[y]]; }
        }
        if (bestPair) { cList = bestPair[0]; cOffer = bestPair[1]; }
      }
    }

    // Offer category (A1, B2, D1 …): a CAT/CATEGORY/SECTION column with short values.
    var cCat = -1;
    for (j = 0; j < width; j++) {
      if (j === cCode || j === cDesc || j === cDisc) continue;
      if (/CAT|SECTION|SLAB|CLASS/.test(hdr[j] || '') && st[j].shortCode >= 0.6) { cCat = j; break; }
    }

    if (cDisc < 0 && (cList < 0 || cOffer < 0)) {
      return { rows: [], error: source + ': has a code column but no discount column (headers: ' + hdr.filter(String).join(', ') + ')' };
    }

    var out = [];
    for (i = 0; i < data.length; i++) {
      var r = data[i];
      var code = String(r[cCode] || '').trim();
      var disc = '';
      if (cDisc >= 0) disc = _swPct(r[cDisc], /DISC|DSIC|%|OFF|SWEET/.test(hdr[cDisc] || ''));
      if (!disc && cList >= 0 && cOffer >= 0) {
        var lp = _swNum(r[cList]), op = _swNum(r[cOffer]);
        if (lp > 0 && op > 0 && op < lp) disc = Math.round((1 - op / lp) * 100) + '%';
      }
      if (!disc) continue;
      out.push([code, cDesc >= 0 ? String(r[cDesc] || '').trim() : '', disc, source, cCat >= 0 ? String(r[cCat] || '').trim() : '',
                cList >= 0 ? String(_swNum(r[cList]) || '') : '', cOffer >= 0 ? String(_swNum(r[cOffer]) || '') : '']);
    }
    var nm = function(c) { return c >= 0 ? (hdr[c] || ('col ' + (c + 1))) : '—'; };
    return { rows: out, header: hdr.filter(String).join(' | '),
             cols: 'code=' + nm(cCode) + ', desc=' + nm(cDesc) + ', disc=' + (cDisc >= 0 ? nm(cDisc) : (cList >= 0 ? nm(cList) + '→' + nm(cOffer) : '—')) +
                   ', cat=' + nm(cCat) + ', basic=' + nm(cList) + ', offerBasic=' + nm(cOffer) };
  }
  return { rows: [], error: source + ': no item-code header found in the first 40 rows' };
}

// Per-column content profile over the data rows.
function _swColStats(data, j, hdr) {
  var n = 0, text = 0, num = 0, pct = 0, pctStrict = 0, shortCode = 0, len = 0, words = 0, sumNum = 0;
  var hdrSaysPct = /DISC|DSIC|%|OFF|SWEET/.test(hdr);
  for (var i = 0; i < data.length; i++) {
    var v = String((data[i] || [])[j] === undefined ? '' : data[i][j]).trim();
    if (!v) continue;
    n++; len += v.length;
    if (/[A-Za-z]{3,}/.test(v)) { text++; words += v.split(/\s+/).length; }
    if (/^-?\d+(\.\d+)?$/.test(v)) { num++; sumNum += parseFloat(v); }
    if (_swPct(v, hdrSaysPct)) pct++;
    if (_swPct(v, false)) pctStrict++;
    if (/^[A-Za-z]{1,2}[_\-]?\d{0,2}$/.test(v)) shortCode++;
  }
  if (!n) return { text: 0, num: 0, pct: 0, pctStrict: 0, shortCode: 0, avgLen: 0, words: 0, avgNum: 0 };
  return { text: text / n, num: num / n, pct: pct / n, pctStrict: pctStrict / n, shortCode: shortCode / n,
           avgLen: len / n, words: text ? words / text : 0, avgNum: num ? sumNum / num : 0 };
}

// A cell as a display percentage, or '' if it is not one. Accepts "35%",
// "15% + Scratch Card", fractions (0.35 → 35%), and — only when the header says
// it is a discount — bare whole numbers 1-100 (35 → 35%).
function _swPct(v, allowWhole) {
  var s = String(v === null || v === undefined ? '' : v).trim();
  if (!s) return '';
  var m = /^(\d+(?:\.\d+)?)\s*%/.exec(s);
  if (m) { var p = parseFloat(m[1]); return (p > 0 && p <= 100) ? s.replace(/\s+/g, ' ') : ''; }
  if (/^0?\.\d+$/.test(s)) { var f = parseFloat(s); return (f > 0 && f < 1) ? (Math.round(f * 1000) / 10) + '%' : ''; }
  if (allowWhole && /^\d+(\.\d+)?$/.test(s)) { var w = parseFloat(s); return (w >= 1 && w <= 100) ? (Math.round(w * 10) / 10) + '%' : ''; }
  return '';
}
function _swNum(v) { return parseFloat(String(v === null || v === undefined ? '' : v).replace(/[^\d.]/g, '')) || 0; }

// Like _hdrKeyIdx but returns EVERY matching column, in candidate order.
function _hdrKeyIdxAll(headers, candidates, exclude) {
  var normHdr = headers.map(_crmKey), skip = {}, out = [], seen = {};
  (exclude || []).forEach(function(i) { if (i >= 0) skip[i] = true; });
  for (var i = 0; i < candidates.length; i++) {
    var k = _crmKey(candidates[i]);
    for (var j = 0; j < normHdr.length; j++) if (!skip[j] && !seen[j] && normHdr[j] === k) { seen[j] = 1; out.push(j); }
  }
  return out;
}

// ─── DEBUG — fast: reads only header row + row count per listed tab ────────────
function handleDebugPriceList() {
  var opsSS = _openOPS();
  if (!opsSS) return { ok: false, error: 'Cannot open OPS sheet: ' + OPS_SHEET_ID };

  var priceCfg = _getPriceListConfig(opsSS);
  var allTabs  = opsSS.getSheets().map(function(s){ return s.getName(); });
  var tabInfo  = {};

  // Mirror handlePriceList: with no config sheet, auto-scan all non-skip tabs
  var usedFallback = false;
  if (priceCfg.length === 0) {
    usedFallback = true;
    priceCfg = allTabs
      .filter(function(n){ return !_inSkipList(n); })
      .map(function(n){ return { tab: n, cat: n }; });
  }

  priceCfg.forEach(function(cfg) {
    var sh = opsSS.getSheetByName(cfg.tab);
    if (!sh) { tabInfo[cfg.tab] = { error: 'Tab not found', cat: cfg.cat }; return; }
    // Read only first 2 rows to stay fast
    var last = sh.getLastRow();
    var lastC = sh.getLastColumn();
    var headerRange = sh.getRange(1, 1, Math.min(2, last), Math.min(lastC, 10));
    var hdrVals = headerRange.getValues();
    var header  = hdrVals[0] ? hdrVals[0].map(String) : [];
    var sample  = hdrVals[1] ? hdrVals[1].map(String) : [];
    tabInfo[cfg.tab] = {
      cat:       cfg.cat,
      totalRows: last,
      header:    header,
      sample:    sample,
    };
  });

  return {
    ok:          true,
    scriptVersion: SCRIPT_VERSION,
    mode:        usedFallback ? 'auto-scan' : 'config',
    opsName:     opsSS.getName(),
    allTabs:     allTabs,
    priceConfig: priceCfg,
    tabInfo:     tabInfo,
    discontinued: _debugDiscontinued(opsSS),
  };
}

// Diagnostic: how the "Discontinued Products" tab is being read, and which
// column is used as the Alt item code (surfaced in the Settings → Debug panel).
function _debugDiscontinued(opsSS) {
  try {
    var sh = opsSS.getSheetByName('Discontinued Products');
    if (!sh) return { found: false };
    var rows = sh.getDataRange().getValues();
    if (rows.length < 2) return { found: true, rows: 0 };
    var hdr   = rows[0].map(function(c){ return String(c || '').toUpperCase().trim(); });
    var cCode = _hdrKeyIdx(hdr, ['ITEM CODE', 'ITEMCODE', 'CODE', 'OLD ITEM CODE', 'OLD CODE']); if (cCode < 0) cCode = 0;
    var cRem  = _hdrKeyIdx(hdr, ['REMARKS', 'REMARK', 'STATUS']); if (cRem < 0) cRem = 4;
    var cAltD = _hdrKeyIdx(hdr, ['ALT ITEM CODE DESCRIPTION', 'ALT ITEM CODE DESC', 'ALT CODE DESCRIPTION', 'ALTERNATE ITEM CODE DESCRIPTION', 'ALT DESCRIPTION']);
    var cAlt  = _hdrKeyIdx(hdr, ['ALT ITEM CODE', 'ALTERNATE ITEM CODE', 'ALTERNATIVE ITEM CODE', 'ALT CODE', 'ALTERNATE CODE', 'ALT ITEM', 'NEW ITEM CODE', 'NEW CODE', 'REPLACEMENT ITEM CODE', 'REPLACEMENT CODE'], [cAltD]); if (cAlt < 0) cAlt = 5;
    var withAlt = 0, samples = [];
    for (var i = 1; i < rows.length; i++) {
      var code = String(rows[i][cCode] || '').trim();
      var alt  = String(rows[i][cAlt]  || '').trim();
      if (!code) continue;
      if (alt) {
        withAlt++;
        if (samples.length < 6) samples.push({ code: code, alt: alt, remarks: String(rows[i][cRem] || '').trim() });
      }
    }
    return { found: true, rows: rows.length - 1, header: hdr, altColIndex: cAlt, altColHeader: hdr[cAlt] || '', rowsWithAlt: withAlt, samples: samples };
  } catch (e) {
    return { found: false, error: e.message };
  }
}

// ─── ensureSheets ─────────────────────────────────────────────────────────────
// Run ONCE from Apps Script editor to create the master spreadsheet.
// The OPS sheet (price lists + stock + APP_ORDERING_CREDS) is managed separately.
function ensureSheets() {
  var props = PropertiesService.getScriptProperties();
  var id    = props.getProperty('MASTER_SHEET_ID');
  var ss;

  if (id) {
    try { ss = SpreadsheetApp.openById(id); Logger.log('Using existing master: ' + ss.getUrl()); }
    catch(e) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('4S Interiors — Orders Master');
    props.setProperty('MASTER_SHEET_ID', ss.getId());
    Logger.log('Created master: ' + ss.getUrl());
  }

  // Staff
  if (!ss.getSheetByName('Staff')) {
    var staff = ss.insertSheet('Staff');
    staff.appendRow(['username','password','name','code','role']);
    staff.appendRow(['manager','manager123','Shaktiman','MG-01','manager']);
    staff.appendRow(['pritish','pritish123','Pritish','PK-07','admin']);
    _boldRow1(staff);
    Logger.log('Staff tab created (add users here or use APP_ORDERING_CREDS in OPS sheet)');
  }

  // Stock_Master (fallback if OPS Stock tab doesn't exist)
  if (!ss.getSheetByName('Stock_Master')) {
    var stock = ss.insertSheet('Stock_Master');
    stock.appendRow(['Code','Name','Category','CPL','MRP','KB_Qty','B2CB_Qty','PTA_Qty','CTC_Qty','Updated_At']);
    _boldRow1(stock);
    Logger.log('Stock_Master tab created — paste Godrej stock data here, or use "Stock" tab in OPS sheet');
  }

  // Orders_Master
  if (!ss.getSheetByName('Orders_Master')) {
    var orders = ss.insertSheet('Orders_Master');
    orders.appendRow([
      'Timestamp','InternalNo','OrderNo','WON','Status',
      'Customer','Phone','Alt','Email',
      'Billing','Delivery','LiftAvailable','CustomerCode',
      'PORef','Source','DiscountCode','PlannedDly',
      'InstallNote','PaymentMode','Earnest','ReceiptNo',
      'FollowUp','SalesExec','OrderType','Items_JSON',
      'Subtotal','CGST','SGST','TotalWithTax','Date',
    ]);
    _boldRow1(orders);
    Logger.log('Orders_Master tab created');
  }

  // Change_Log
  if (!ss.getSheetByName('Change_Log')) {
    var log = ss.insertSheet('Change_Log');
    log.appendRow(['Timestamp','User','OrderNo','Action','Detail']);
    _boldRow1(log);
    Logger.log('Change_Log tab created');
  }

  // Remove default Sheet1
  var s1 = ss.getSheetByName('Sheet1');
  if (s1 && ss.getSheets().length > 1) ss.deleteSheet(s1);

  Logger.log('');
  Logger.log('============================================');
  Logger.log('Master sheet ready: ' + ss.getUrl());
  Logger.log('');
  Logger.log('OPS sheet (price lists + stock + login):');
  Logger.log('  https://docs.google.com/spreadsheets/d/' + OPS_SHEET_ID);
  Logger.log('  → Add tab "APP_ORDERING_CREDS" for login credentials');
  Logger.log('  → Add tab "Stock" for stock data');
  Logger.log('  → Price list tabs are already imported from CSVs');
  Logger.log('');
  Logger.log('Next: Deploy → New deployment → Web App');
  Logger.log('  Execute as: Me | Who has access: Anyone');
  Logger.log('============================================');
}

function _boldRow1(sheet) {
  sheet.getRange(1, 1, 1, sheet.getLastColumn()).setFontWeight('bold');
}

// ─── setMasterSheet ───────────────────────────────────────────────────────────
// Run from Apps Script editor to point to an existing master spreadsheet.
function setMasterSheet() {
  var id = 'YOUR_SPREADSHEET_ID_HERE';   // ← paste your spreadsheet ID here
  if (!id || id === 'YOUR_SPREADSHEET_ID_HERE') {
    Logger.log('ERROR: Paste your spreadsheet ID first.');
    return;
  }
  try {
    var ss = SpreadsheetApp.openById(id.trim());
    PropertiesService.getScriptProperties().setProperty('MASTER_SHEET_ID', id.trim());
    Logger.log('Master sheet set: ' + ss.getName() + ' | ' + ss.getUrl());
  } catch(e) {
    Logger.log('ERROR: ' + e.message);
  }
}

// ─── importPriceListsFromDrive ────────────────────────────────────────────────
// Optional: Run this to import XLSX files from Drive into OPS sheet tabs.
// Only needed if you did NOT manually import the CSVs.
// BEFORE RUNNING:
//   1. Upload both XLSX files to Google Drive
//   2. Enable Drive API v2: Services (+) → Drive API → Add
//   3. Run → importPriceListsFromDrive
function importPriceListsFromDrive() {
  var opsSS = _openOPS();
  if (!opsSS) { Logger.log('ERROR: Cannot open OPS sheet'); return; }

  _importXLSXToOPS(opsSS, 'CPL - HF HS - April 2026.xlsx',              'furniture');
  _importXLSXToOPS(opsSS, 'Mattress CPL Price List WEF 14 04 2026.xlsx', 'mattress');

  Logger.log('Import complete. OPS sheet: ' + opsSS.getUrl());
}

function _importXLSXToOPS(opsSS, fileName, fileType) {
  var files = DriveApp.getFilesByName(fileName);
  if (!files.hasNext()) { Logger.log('File not found: ' + fileName); return; }

  var file = files.next();
  Logger.log('Converting: ' + fileName);

  var tempFile;
  try {
    tempFile = Drive.Files.insert(
      { title: '_4s_tmp_' + fileType, mimeType: MimeType.GOOGLE_SHEETS },
      file.getBlob(), { convert: true }
    );
  } catch(e) {
    Logger.log('Drive API error: ' + e.message + '. Enable Drive API v2 in Services.');
    return;
  }

  var tempSS = SpreadsheetApp.openById(tempFile.id);
  tempSS.getSheets().forEach(function(sh) {
    var tabName = sh.getName();
    var rows    = sh.getDataRange().getValues();
    var items   = _extractItemsFromRawSheet(rows, tabName, fileType === 'mattress' ? 'raw-mattress' : 'raw-furniture');
    if (fileType === 'mattress') tabName = 'Mattress';
    if (items.length > 0) {
      _writeNormalizedTab(opsSS, tabName, items);
      Logger.log('  ' + tabName + ': ' + items.length + ' items');
    }
  });

  try { DriveApp.getFileById(tempFile.id).setTrashed(true); } catch(e) {}
}

function _extractItemsFromRawSheet(rows, tabName, format) {
  var headerRow = -1;
  for (var i = 0; i < Math.min(10, rows.length); i++) {
    var cells = rows[i].map(function(c){ return String(c||'').toUpperCase().trim(); });
    if (cells.indexOf('LN CODE') !== -1) { headerRow = i; break; }
  }
  if (headerRow < 0) return [];
  if (format === 'raw-furniture') return _parseFurnitureTab(rows, headerRow, tabName);
  if (format === 'raw-mattress')  return _parseMattressTab(rows, headerRow, tabName);
  return [];
}

function _writeNormalizedTab(ss, tabName, items) {
  var sh = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
  sh.clearContents();
  var rows = [['CATEGORY','ITEM_GROUP','ITEM_CODE','DESCRIPTION','CPL','EXTRA_INFO']];
  items.forEach(function(it){
    rows.push([it.cat||'', it.item||'', it.code||'', it.name||'', it.cpl||0, it.extra||'']);
  });
  sh.getRange(1, 1, rows.length, 6).setValues(rows);
  _boldRow1(sh);
}

// ─── QUIZ ─────────────────────────────────────────────────────────────────────
// Admin publishes multiple-choice quizzes (e.g. on the current scheme); everyone
// else plays them inside the admin-set window and sees their marks + the correct
// answers the moment they submit. Everything lives in the OPS spreadsheet:
//   QUIZ            one row per quiz (title, status, start/end, no. of questions…)
//   QUIZ QUESTIONS  the questions + options + correct option, per quiz
//   QUIZ RESULTS    one row per person per quiz (start, submit, score, answers)
//
// Rules enforced HERE (not just in the app):
//   • Only an ADMIN may create / edit / publish / delete a quiz.
//   • A quiz can be started only while it is published and inside its window.
//   • One attempt per person per quiz — except a practice quiz ('MULTIPLE ATTEMPTS'
//     = YES, e.g. FAB ANALYSIS), which can be retaken; its best score counts. The time allowed is 1 minute per question,
//     for the whole quiz, counted from the moment it was started on the server.
//     A submission that arrives after that (plus a small network grace) scores 0.
//   • Correct answers are never sent to a player before they have submitted.
var QUIZ_TAB      = 'QUIZ';
var QUIZ_Q_TAB    = 'QUIZ QUESTIONS';
var QUIZ_RES_TAB  = 'QUIZ RESULTS';
var QUIZ_HEADERS  = ['QUIZ ID', 'TITLE', 'DESCRIPTION', 'STATUS', 'START', 'END', 'NO. OF QUESTIONS',
                     'DURATION (MIN)', 'FINANCIAL YEAR', 'CREATED BY', 'CREATED AT', 'UPDATED BY', 'UPDATED AT',
                     'MULTIPLE ATTEMPTS'];
var QUIZ_Q_HEADERS = ['QUIZ ID', 'Q NO', 'QUESTION', 'OPTION A', 'OPTION B', 'OPTION C', 'OPTION D',
                      'CORRECT OPTION', 'EXPLANATION'];
var QUIZ_RES_HEADERS = ['QUIZ ID', 'QUIZ TITLE', 'USERNAME', 'NAME', 'STARTED AT', 'DEADLINE', 'SUBMITTED AT',
                        'TIME TAKEN (SEC)', 'SCORE', 'TOTAL', 'PERCENT', 'STATUS', 'ANSWERS', 'FINANCIAL YEAR',
                        'STARTED MS', 'DEADLINE MS', 'ATTEMPT', 'PAUSED TIME LEFT (MS)', 'PAUSED PROGRESS'];
var QUIZ_GRACE_MS = 90 * 1000;   // network allowance on top of the quiz timer
var QUIZ_LETTERS  = ['A', 'B', 'C', 'D'];

function _quizTz() { return Session.getScriptTimeZone() || 'Asia/Kolkata'; }
function _quizSheet(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    try { sh.getRange(1, 1, 1, headers.length).setFontWeight('bold'); sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}
// Older tabs were created before a column was added — write any missing header.
function _quizEnsureHeaders(sh, headers) {
  var maxC = sh.getMaxColumns();
  if (maxC < headers.length) sh.insertColumnsAfter(maxC, headers.length - maxC);
  var have = sh.getRange(1, 1, 1, headers.length).getValues()[0];
  for (var i = 0; i < headers.length; i++) if (!String(have[i] || '').trim()) sh.getRange(1, i + 1).setValue(headers[i]).setFontWeight('bold');
}
function _quizRows(sh, ncol) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, Math.min(ncol, sh.getMaxColumns())).getValues();
}
// "yyyy-MM-dd HH:mm" (IST) ⇄ epoch ms. Accepts a Date cell too.
function _quizParse(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return v.getTime();
  var s = String(v == null ? '' : v).trim().replace('T', ' ');
  if (!s) return 0;
  try { return Utilities.parseDate(s.slice(0, 16), _quizTz(), 'yyyy-MM-dd HH:mm').getTime(); } catch (e) { return 0; }
}
function _quizFmt(ms) { return ms ? _fmtDate(new Date(ms), _quizTz(), 'yyyy-MM-dd HH:mm') : ''; }
function _quizFmtSec(ms) { return ms ? _fmtDate(new Date(ms), _quizTz(), 'yyyy-MM-dd HH:mm:ss') : ''; }
// Indian financial year (April–March) of a moment, e.g. "FY 2026-27".
function _quizFY(ms) {
  var d = new Date(ms || Date.now());
  var y = Number(_fmtDate(d, _quizTz(), 'yyyy')), m = Number(_fmtDate(d, _quizTz(), 'M'));
  var s = m >= 4 ? y : y - 1;
  return 'FY ' + s + '-' + String((s + 1) % 100).padStart(2, '0');
}
function _quizIsAdmin(body) { return _lookupRole(body && body.by) === 'admin'; }

function _quizList(ss) {
  var sh = ss.getSheetByName(QUIZ_TAB);
  if (!sh) return [];
  return _quizRows(sh, QUIZ_HEADERS.length).filter(function (r) { return String(r[0] || '').trim(); }).map(function (r) {
    var startMs = _quizParse(r[4]), endMs = _quizParse(r[5]);
    return {
      id: String(r[0]).trim(), title: String(r[1] || '').trim(), desc: String(r[2] || '').trim(),
      // draft | published | deleted (questions removed after it ended; marks kept)
      status: (function (st) { return st === 'published' || st === 'deleted' ? st : 'draft'; })(String(r[3] || 'draft').trim().toLowerCase()),
      startAt: _quizFmt(startMs), endAt: _quizFmt(endMs), startMs: startMs, endMs: endMs,
      qCount: Number(r[6]) || 0, durationMin: Number(r[7]) || Number(r[6]) || 0,
      fy: String(r[8] || '').trim() || _quizFY(startMs),
      multi: String(r[13] || '').trim().toUpperCase() === 'YES'   // practice quiz: retakes allowed
    };
  });
}
function _quizQuestions(ss, quizId) {
  var sh = ss.getSheetByName(QUIZ_Q_TAB);
  if (!sh) return [];
  var out = [];
  _quizRows(sh, QUIZ_Q_HEADERS.length).forEach(function (r) {
    if (String(r[0] || '').trim() !== quizId) return;
    var ans = QUIZ_LETTERS.indexOf(String(r[7] || '').trim().toUpperCase());
    out.push({ no: Number(r[1]) || out.length + 1, q: String(r[2] || ''),
               opts: [r[3], r[4], r[5], r[6]].map(function (x) { return String(x == null ? '' : x); }),
               ans: ans, exp: String(r[8] || '') });
  });
  out.sort(function (a, b) { return a.no - b.no; });
  return out;
}
function _quizResults(ss) {
  var sh = ss.getSheetByName(QUIZ_RES_TAB);
  if (!sh) return [];
  return _quizRows(sh, QUIZ_RES_HEADERS.length).map(function (r, i) {
    return { row: i + 2, quizId: String(r[0] || '').trim(), title: String(r[1] || ''), user: String(r[2] || '').trim().toLowerCase(),
             name: String(r[3] || '').trim(), submittedAt: r[6] instanceof Date ? _quizFmtSec(r[6].getTime()) : String(r[6] || ''),
             timeSec: Number(r[7]) || 0, score: Number(r[8]) || 0, total: Number(r[9]) || 0,
             status: String(r[11] || '').trim().toUpperCase(), answers: String(r[12] || ''), fy: String(r[13] || '').trim(),
             startedMs: Number(r[14]) || 0, deadlineMs: Number(r[15]) || 0, attempt: Number(r[16]) || 1,
             remainingMs: Number(r[17]) || 0, progress: _quizParseProgress(r[18]) };
  }).filter(function (x) { return x.quizId && x.user; });
}
// Everyone who can sign in (active, not view-only) — they appear on the
// leaderboard with 0 until they play.
function _quizPeople(ss) {
  var out = [];
  try {
    var sh = ss.getSheetByName('APP_ORDERING_CREDS');
    if (!sh) return out;
    var rows = sh.getDataRange().getValues();
    if (rows.length < 2) return out;
    var hdr = rows[0].map(function (c) { return String(c || '').toLowerCase().trim(); });
    var cName = _hdrIdx(hdr, ['sales person name', 'salesperson name', 'name', 'sales person']); if (cName < 0) cName = 0;
    var cUser = _hdrIdx(hdr, ['username', 'user name', 'user']); if (cUser < 0) cUser = 1;
    var cActive = _hdrIdx(hdr, ['active', 'status', 'enabled']); if (cActive < 0) cActive = 4;
    var cRole = _hdrIdx(hdr, ['role', 'user role', 'access', 'access level', 'designation']);
    for (var i = 1; i < rows.length; i++) {
      var u = String(rows[i][cUser] || '').toLowerCase().trim();
      if (!u) continue;
      var act = cActive < rows[i].length ? String(rows[i][cActive] || '').toLowerCase().trim() : '';
      if (act && act !== 'true' && act !== 'yes' && act !== '1') continue;
      if (cRole >= 0 && _normRole(rows[i][cRole]) === 'dummy') continue;
      out.push({ user: u, name: String(rows[i][cName] || '').trim() || u });
    }
  } catch (e) {}
  return out;
}
function _quizStrip(q) {   // a question as a player may see it (no answer)
  return { no: q.no, q: q.q, opts: q.opts };
}
function _quizReview(questions, answers) {
  var score = 0;
  var review = questions.map(function (q) {
    var your = answers.hasOwnProperty(String(q.no)) ? Number(answers[String(q.no)]) : -1;
    if (your === q.ans) score++;
    return { no: q.no, q: q.q, opts: q.opts, ans: q.ans, your: your, exp: q.exp };
  });
  return { score: score, total: questions.length, review: review };
}
// Pause / continue. A player may pause an attempt: the timer stops (time left is
// kept in PAUSED TIME LEFT) and their answers + current question are saved in
// PAUSED PROGRESS, so they continue from that question — on any device. On
// continue the deadline becomes now + the time left. A paused attempt whose quiz
// has closed is graded on the answers saved when it was paused.
function _quizParseProgress(v) {   // '{"answers":{"1":2},"idx":3}' → { answers, idx }
  try { var o = JSON.parse(String(v || '') || 'null'); if (o && typeof o === 'object') return { answers: o.answers || {}, idx: Number(o.idx) || 0 }; } catch (e) {}
  return null;
}
function _quizCleanAnswers(qs, raw) {   // keep only valid option indexes, keyed by Q NO
  var answers = {}; raw = raw || {};
  qs.forEach(function (q) {
    var v = raw[String(q.no)];
    if (v !== undefined && v !== null && v !== '' && Number(v) >= 0 && Number(v) <= 3) answers[String(q.no)] = Number(v);
  });
  return answers;
}
// Grade an attempt and write it as SUBMITTED. timeSec = time actually used (pauses excluded).
function _quizGradeRow(rsh, res, qs, answers, now, timeSec) {
  var rv = _quizReview(qs, answers);
  var ansStr = qs.map(function (q) { var a = answers[String(q.no)]; return q.no + ':' + (a >= 0 ? QUIZ_LETTERS[a] : '-'); }).join(' | ');
  var pct = qs.length ? Math.round(rv.score * 1000 / qs.length) / 10 : 0;
  rsh.getRange(res.row, 7, 1, 7).setValues([[_quizFmtSec(now), timeSec, rv.score, qs.length, pct, 'SUBMITTED', ansStr]]);
  if (res.remainingMs || res.progress) rsh.getRange(res.row, 18, 1, 2).setValues([['', '']]);   // clear pause data
  res.status = 'SUBMITTED'; res.score = rv.score; res.total = qs.length; res.timeSec = timeSec; res.answers = ansStr;
  return rv;
}
function _quizUsedSec(qs, leftMs) { return Math.max(0, Math.round((qs.length * 60 * 1000 - Math.max(0, leftMs)) / 1000)); }
// A paused attempt that can no longer be continued (quiz closed / being deleted): grade it.
function _quizClosePaused(ss, rsh, quizId, res, now) {
  var qs = _quizQuestions(ss, quizId);
  var prog = res.progress || { answers: {} };
  _quizGradeRow(rsh, res, qs, _quizCleanAnswers(qs, prog.answers), now, _quizUsedSec(qs, res.remainingMs));
}

// POST quizPause: stop my timer and save where I am. body: { id, answers:{no:idx}, idx }
function handleQuizPause(body) {
  var id = String((body && body.id) || '').trim();
  var me = String((body && body.by) || '').toLowerCase().trim();
  if (!id || !me) return { ok: false, error: 'Please sign in again.' };
  var lock = LockService.getScriptLock(), haveLock = false;
  try { haveLock = lock.tryLock(20000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var quiz = _quizFind(ss, id);
    if (!quiz || quiz.status !== 'published') return { ok: false, error: 'This quiz is not available.' };
    var res = _quizMyResult(ss, id, me);
    if (!res || (res.status !== 'IN PROGRESS' && res.status !== 'PAUSED')) return { ok: false, error: 'There is no running attempt to pause.' };
    var now = Date.now();
    var qs = _quizQuestions(ss, id);
    var rsh = ss.getSheetByName(QUIZ_RES_TAB);
    _quizEnsureHeaders(rsh, QUIZ_RES_HEADERS);
    var left = res.status === 'PAUSED' ? res.remainingMs : res.deadlineMs - now;
    if (left <= 0) return { ok: false, error: 'Time is up — the quiz can no longer be paused.' };
    var prog = JSON.stringify({ answers: _quizCleanAnswers(qs, body.answers), idx: Math.max(0, Math.min(qs.length - 1, Number(body.idx) || 0)) });
    rsh.getRange(res.row, 12).setValue('PAUSED');
    rsh.getRange(res.row, 18, 1, 2).setValues([[left, prog]]);
    return { ok: true, paused: true, remainingMs: left };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) try { lock.releaseLock(); } catch (e) {} }
}

function _quizParseAnswers(s) {   // "1:B | 2:C" → { "1":1, "2":2 }
  var out = {};
  String(s || '').split('|').forEach(function (p) {
    var m = String(p).trim().match(/^(\d+)\s*:\s*([A-D])$/i);
    if (m) out[m[1]] = QUIZ_LETTERS.indexOf(m[2].toUpperCase());
  });
  return out;
}

// GET quizData: quizzes (with my attempt), people, results for the leaderboard.
// Admin also gets every quiz's questions with answers (for editing).
function handleQuizData(p) {
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var me = String((p && p.by) || '').toLowerCase().trim();
    var admin = _quizIsAdmin(p);
    var quizzes = _quizList(ss);
    var results = _quizResults(ss);
    var byId = {};
    quizzes.forEach(function (q) { byId[q.id] = q; });
    var now = Date.now();
    // Everyone sees published quizzes and deleted ones (their marks stay on the leaderboard).
    var visible = quizzes.filter(function (q) { return admin || q.status !== 'draft'; });
    visible.forEach(function (q) {
      var all = results.filter(function (r) { return r.quizId === q.id && r.user === me; });
      var mine = all[all.length - 1];   // latest attempt
      if (mine) {
        // An attempt whose timer ran out without a submission counts as 0.
        var expired = mine.status === 'IN PROGRESS' && mine.deadlineMs && now > mine.deadlineMs + QUIZ_GRACE_MS;
        var best = 0;
        all.forEach(function (r) { if (r.status === 'SUBMITTED' && r.score > best) best = r.score; });
        q.myAttempt = { status: expired ? 'TIME UP' : mine.status, score: mine.score, total: mine.total || q.qCount,
                        deadlineMs: mine.deadlineMs, timeSec: mine.timeSec, attempts: all.length, best: best,
                        remainingMs: mine.status === 'PAUSED' ? mine.remainingMs : 0 };
      }
      if (admin) q.questions = _quizQuestions(ss, q.id);
    });
    var lb = results.filter(function (r) { return byId[r.quizId] && byId[r.quizId].status !== 'draft'; }).map(function (r) {
      var done = r.status === 'SUBMITTED';
      return { quizId: r.quizId, user: r.user, name: r.name, score: done ? r.score : 0, total: r.total || byId[r.quizId].qCount,
               timeSec: done ? r.timeSec : 0, status: (r.status === 'IN PROGRESS' && now > r.deadlineMs + QUIZ_GRACE_MS) ? 'TIME UP' : r.status,
               fy: r.fy || byId[r.quizId].fy };
    });
    return { ok: true, isAdmin: admin, serverNow: now, currentFY: _quizFY(now), quizzes: visible, people: _quizPeople(ss), results: lb };
  } catch (e) { return { ok: false, error: e.message }; }
}

// POST quizSave (admin): create or update a quiz.
// body.quiz: { id?, title, desc, status:'draft'|'published', startAt:'yyyy-MM-dd HH:mm', endAt, questions:[{q,opts[4],ans,exp}] }
function handleQuizSave(body) {
  if (!_quizIsAdmin(body)) return { ok: false, error: 'Only an admin can create or publish a quiz.' };
  var qz = (body && body.quiz) || {};
  var title = String(qz.title || '').trim();
  var status = String(qz.status || '').toLowerCase() === 'published' ? 'published' : 'draft';
  var startMs = _quizParse(qz.startAt), endMs = _quizParse(qz.endAt);
  var qs = Array.isArray(qz.questions) ? qz.questions : [];
  if (!title) return { ok: false, error: 'Give the quiz a title.' };
  if (!qs.length) return { ok: false, error: 'Select at least one question.' };
  for (var i = 0; i < qs.length; i++) {
    var o = qs[i] || {};
    if (!String(o.q || '').trim()) return { ok: false, error: 'Question ' + (i + 1) + ' is empty.' };
    if (!Array.isArray(o.opts) || o.opts.length !== 4 || o.opts.some(function (x) { return !String(x || '').trim(); }))
      return { ok: false, error: 'Question ' + (i + 1) + ' needs 4 options.' };
    if (!(Number(o.ans) >= 0 && Number(o.ans) <= 3)) return { ok: false, error: 'Question ' + (i + 1) + ' has no correct option.' };
  }
  if (status === 'published') {
    if (!startMs || !endMs) return { ok: false, error: 'Set the start and end date & time before publishing.' };
    if (endMs <= startMs) return { ok: false, error: 'The end time must be after the start time.' };
  }
  var lock = LockService.getScriptLock(), haveLock = false;
  try { haveLock = lock.tryLock(20000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var sh = _quizSheet(ss, QUIZ_TAB, QUIZ_HEADERS);
    var qsh = _quizSheet(ss, QUIZ_Q_TAB, QUIZ_Q_HEADERS);
    _quizSheet(ss, QUIZ_RES_TAB, QUIZ_RES_HEADERS);
    var id = String(qz.id || '').trim();
    var rowIx = -1, existing = null;
    if (id) {
      var rows = _quizRows(sh, QUIZ_HEADERS.length);
      for (var r = 0; r < rows.length; r++) if (String(rows[r][0]).trim() === id) { rowIx = r + 2; existing = rows[r]; break; }
      if (rowIx < 0) return { ok: false, error: 'Quiz not found — it may have been deleted.' };
      if (String(existing[3] || '').trim().toLowerCase() === 'deleted') return { ok: false, error: 'This quiz was deleted — its questions are gone. Create a new quiz instead.' };
    } else {
      id = 'QZ' + _fmtDate(new Date(), _quizTz(), 'yyMMddHHmmss');
    }
    var attempts = _quizResults(ss).filter(function (x) { return x.quizId === id; }).length;
    var oldQs = existing ? _quizQuestions(ss, id) : [];
    var sameQs = JSON.stringify(oldQs.map(function (q) { return [q.q, q.opts, q.ans]; })) ===
                 JSON.stringify(qs.map(function (q) { return [String(q.q).trim(), q.opts.map(function (x) { return String(x).trim(); }), Number(q.ans)]; }));
    if (attempts && !sameQs) return { ok: false, error: attempts + ' person(s) have already taken this quiz — its questions can no longer be changed. You can still change the dates or unpublish it.' };

    var now = Date.now(), who = String(body.authName || body.by || '');
    var fy = _quizFY(startMs || now);
    var row = [id, title, String(qz.desc || '').trim(), status, _quizFmt(startMs), _quizFmt(endMs), qs.length, qs.length, fy,
               existing ? existing[9] : who, existing ? existing[10] : _quizFmtSec(now), who, _quizFmtSec(now),
               qz.multi ? 'YES' : 'NO'];
    _quizEnsureHeaders(sh, QUIZ_HEADERS);
    if (rowIx > 0) sh.getRange(rowIx, 1, 1, row.length).setNumberFormat('@').setValues([row.map(String)]);
    else { var nr = sh.getLastRow() + 1; sh.getRange(nr, 1, 1, row.length).setNumberFormat('@').setValues([row.map(String)]); }

    if (!sameQs || !existing) {
      // Replace this quiz's questions (delete old rows bottom-up, then append).
      var qrows = _quizRows(qsh, 1);
      for (var k = qrows.length - 1; k >= 0; k--) if (String(qrows[k][0]).trim() === id) qsh.deleteRow(k + 2);
      var add = qs.map(function (q, n) {
        return [id, String(n + 1), String(q.q).trim()].concat(q.opts.map(function (x) { return String(x).trim(); }))
          .concat([QUIZ_LETTERS[Number(q.ans)], String(q.exp || '').trim()]);
      });
      var start = qsh.getLastRow() + 1;
      qsh.getRange(start, 1, add.length, QUIZ_Q_HEADERS.length).setNumberFormat('@').setValues(add);
    }
    _appendLog(body.by, '', 'QUIZ_SAVE', id + ' · ' + status + ' · ' + title);
    return { ok: true, id: id, status: status };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) try { lock.releaseLock(); } catch (e) {} }
}

// POST quizDelete (admin). Only a quiz that is over (or a draft) can be deleted.
// Deleting removes its QUESTIONS only: the QUIZ row stays (status DELETED) and
// every QUIZ RESULTS row stays, so marks remain on the leaderboard for that
// financial year. A draft that nobody ever attempted is removed completely.
function handleQuizDelete(body) {
  if (!_quizIsAdmin(body)) return { ok: false, error: 'Only an admin can delete a quiz.' };
  var id = String((body && body.id) || '').trim();
  if (!id) return { ok: false, error: 'No quiz id.' };
  var lock = LockService.getScriptLock(), haveLock = false;
  try { haveLock = lock.tryLock(20000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var quiz = _quizFind(ss, id);
    if (!quiz) return { ok: false, error: 'Quiz not found.' };
    if (quiz.status === 'deleted') return { ok: true, already: true };
    var now = Date.now();
    if (quiz.status === 'published' && !(quiz.endMs && now > quiz.endMs))
      return { ok: false, error: 'This quiz is not over yet (ends ' + quiz.endAt + '). Unpublish it or wait till it ends.' };
    var allRes = _quizResults(ss).filter(function (r) { return r.quizId === id; });
    var attempts = allRes.length;
    var rshD = ss.getSheetByName(QUIZ_RES_TAB);
    allRes.forEach(function (r) { if (r.status === 'PAUSED') _quizClosePaused(ss, rshD, id, r, now); });   // grade before the questions go
    var qsh = ss.getSheetByName(QUIZ_Q_TAB);
    if (qsh) {
      var qrows = _quizRows(qsh, 1);
      for (var k = qrows.length - 1; k >= 0; k--) if (String(qrows[k][0]).trim() === id) qsh.deleteRow(k + 2);
    }
    var sh = ss.getSheetByName(QUIZ_TAB);
    var rows = _quizRows(sh, 1);
    for (var r = rows.length - 1; r >= 0; r--) {
      if (String(rows[r][0]).trim() !== id) continue;
      if (attempts) sh.getRange(r + 2, 4).setValue('deleted');   // keep the row: title, FY, total for the marks
      else sh.deleteRow(r + 2);
    }
    _appendLog(body.by, '', 'QUIZ_DELETE', id + (attempts ? ' (questions only; ' + attempts + ' result rows kept)' : ' (no attempts)'));
    return { ok: true, keptResults: attempts };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) try { lock.releaseLock(); } catch (e) {} }
}

function _quizFind(ss, id) { return _quizList(ss).filter(function (q) { return q.id === id; })[0] || null; }
// My LATEST attempt at a quiz (a practice quiz can have several).
function _quizMyResult(ss, id, me) {
  var all = _quizResults(ss).filter(function (r) { return r.quizId === id && r.user === me; });
  return all.length ? all[all.length - 1] : null;
}
function _quizFinished(ss, quiz, res) {
  var qs = _quizQuestions(ss, quiz.id);
  var rv = _quizReview(qs, res.status === 'SUBMITTED' ? _quizParseAnswers(res.answers) : {});
  return { ok: true, done: true, status: res.status, score: res.status === 'SUBMITTED' ? res.score : 0,
           total: qs.length || res.total, timeSec: res.timeSec, review: rv.review, title: quiz.title,
           attempt: res.attempt || 1, deleted: quiz.status === 'deleted' };
}

// POST quizStart: begin (or resume) my attempt. Returns the questions without
// answers and the server deadline; if I have already finished, returns my result.
function handleQuizStart(body) {
  var id = String((body && body.id) || '').trim();
  var me = String((body && body.by) || '').toLowerCase().trim();
  if (!id || !me) return { ok: false, error: 'Please sign in again.' };
  var lock = LockService.getScriptLock(), haveLock = false;
  try { haveLock = lock.tryLock(20000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var quiz = _quizFind(ss, id);
    if (!quiz || quiz.status === 'draft') return { ok: false, error: 'This quiz is not available.' };
    var now = Date.now();
    var res = _quizMyResult(ss, id, me);
    var rsh = _quizSheet(ss, QUIZ_RES_TAB, QUIZ_RES_HEADERS);
    if (res && res.status === 'PAUSED') {
      if (quiz.status === 'published' && now <= quiz.endMs && res.remainingMs > 0) {
        // Continue: the clock restarts with the time that was left.
        var dl = now + res.remainingMs;
        _quizEnsureHeaders(rsh, QUIZ_RES_HEADERS);
        rsh.getRange(res.row, 6).setValue(_quizFmtSec(dl));
        rsh.getRange(res.row, 12).setValue('IN PROGRESS');
        rsh.getRange(res.row, 16).setValue(dl);
        rsh.getRange(res.row, 18).setValue('');   // PAUSED PROGRESS stays until submit, for a later pause
        var qsP = _quizQuestions(ss, id);
        return { ok: true, done: false, title: quiz.title, deadlineMs: dl, serverNow: now, durationMin: quiz.durationMin,
                 questions: qsP.map(_quizStrip), progress: res.progress || null, resumed: true };
      }
      if (quiz.status !== 'deleted') { _quizClosePaused(ss, rsh, id, res, now); return _quizFinished(ss, quiz, res); }
    }
    if (quiz.status === 'deleted') {   // over and its questions removed — only my result can be viewed
      if (res && res.status !== 'IN PROGRESS') return _quizFinished(ss, quiz, res);
      return { ok: false, error: 'This quiz is over.' };
    }
    if (res) {
      if (res.status === 'IN PROGRESS' && now > res.deadlineMs + QUIZ_GRACE_MS) {
        rsh.getRange(res.row, 9, 1, 4).setValues([[0, res.total, 0, 'TIME UP']]);
        res.status = 'TIME UP';
      }
      // A finished attempt: show it — unless this is a practice quiz and a retake was asked for.
      if (res.status !== 'IN PROGRESS' && !(quiz.multi && body.retake)) return _quizFinished(ss, quiz, res);
    }
    if (res && res.status === 'IN PROGRESS') {
      var qs0 = _quizQuestions(ss, id);
      return { ok: true, done: false, title: quiz.title, deadlineMs: res.deadlineMs, serverNow: now,
               durationMin: quiz.durationMin, questions: qs0.map(_quizStrip), progress: res.progress || null };
    }
    if (now < quiz.startMs) return { ok: false, error: 'This quiz opens on ' + quiz.startAt + '.' };
    if (now > quiz.endMs) return { ok: false, error: 'This quiz closed on ' + quiz.endAt + '.' };
    var qs = _quizQuestions(ss, id);
    if (!qs.length) return { ok: false, error: 'This quiz has no questions.' };
    var deadline = now + qs.length * 60 * 1000;   // 1 minute per question, for the whole quiz
    var row = [id, quiz.title, me, String(body.authName || me), _quizFmtSec(now), _quizFmtSec(deadline), '', '', '', qs.length, '',
               'IN PROGRESS', '', quiz.fy, now, deadline, res ? (res.attempt || 1) + 1 : 1];
    _quizEnsureHeaders(rsh, QUIZ_RES_HEADERS);
    var nr = rsh.getLastRow() + 1;
    rsh.getRange(nr, 1, 1, row.length).setValues([row]);
    return { ok: true, done: false, title: quiz.title, deadlineMs: deadline, serverNow: now,
             durationMin: qs.length, questions: qs.map(_quizStrip) };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) try { lock.releaseLock(); } catch (e) {} }
}

// POST quizSubmit: grade my answers ({ "1":0, "2":3, … } = option index per Q NO).
function handleQuizSubmit(body) {
  var id = String((body && body.id) || '').trim();
  var me = String((body && body.by) || '').toLowerCase().trim();
  if (!id || !me) return { ok: false, error: 'Please sign in again.' };
  var lock = LockService.getScriptLock(), haveLock = false;
  try { haveLock = lock.tryLock(20000); } catch (e) {}
  try {
    var ss = _openOPS();
    if (!ss) return { ok: false, error: 'Cannot open OPS sheet' };
    var quiz = _quizFind(ss, id);
    if (!quiz) return { ok: false, error: 'This quiz is not available.' };
    var res = _quizMyResult(ss, id, me);
    if (!res) return { ok: false, error: 'Start the quiz first.' };
    var paused = res.status === 'PAUSED';
    if (res.status !== 'IN PROGRESS' && !paused) return _quizFinished(ss, quiz, res);
    var rsh = ss.getSheetByName(QUIZ_RES_TAB);
    var now = Date.now();
    var qs = _quizQuestions(ss, id);
    if (!paused && now > res.deadlineMs + QUIZ_GRACE_MS) {
      rsh.getRange(res.row, 7, 1, 6).setValues([[_quizFmtSec(now), '', 0, qs.length, 0, 'TIME UP']]);
      res.status = 'TIME UP';
      return _quizFinished(ss, quiz, res);
    }
    var answers = _quizCleanAnswers(qs, (body && body.answers) || {});
    var timeSec = _quizUsedSec(qs, paused ? res.remainingMs : res.deadlineMs - now);
    var rv = _quizGradeRow(rsh, res, qs, answers, now, timeSec);
    return { ok: true, done: true, status: 'SUBMITTED', score: rv.score, total: qs.length, timeSec: timeSec,
             review: rv.review, title: quiz.title, attempt: res.attempt || 1 };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (haveLock) try { lock.releaseLock(); } catch (e) {} }
}

// Safe wrapper for Utilities.formatDate: Apps Script throws "timeZone should be of
// type string" when the zone is null/undefined/empty (e.g. a spreadsheet whose
// time zone lookup returns nothing). Always pass a valid IANA string, defaulting
// to the showroom's zone (Asia/Kolkata).
function _safeTz(tz) {
  if (typeof tz === 'string' && tz.trim()) return tz.trim();
  try { var s = Session.getScriptTimeZone(); if (typeof s === 'string' && s.trim()) return s.trim(); } catch (e) {}
  return 'Asia/Kolkata';
}
function _fmtDate(d, tz, fmt) {
  try { return Utilities.formatDate(d, _safeTz(tz), fmt); }
  catch (e) { return Utilities.formatDate(d, 'Asia/Kolkata', fmt); }
}

// ─── Order time of sale: always Indian Standard Time (GMT+5:30) ──────────────
var SHOWROOM_TZ = 'Asia/Kolkata';
// Normalise an order TIME cell to "hh:mm AM/PM" (IST). `disp` is what the sheet
// displays for the cell. Older rows hold a time-of-day VALUE (Sheets converted
// "03:45 PM"); Apps Script returns that as a Date on 30 Dec 1899, and formatting
// a date that old in Asia/Kolkata uses the pre-1901 local mean time (+5:53, not
// +5:30), so the time came back ~23 minutes off — and every re-save wrote the
// drifted time back. Reading the displayed text avoids that entirely; a real
// date-time value is formatted in IST.
function _timeCellStr(v, disp) {
  var s = String(disp == null ? '' : disp).trim();
  var m = s.match(/^(\d{1,2})[:.](\d{2})(?:[:.]\d{2}(?:\.\d+)?)?\s*([AaPp])?\.?\s*(?:[Mm]\.?)?$/);
  if (m) {
    var h = Number(m[1]), ap = m[3] ? m[3].toUpperCase() : '';
    if (ap) { if (h === 12) h = 0; if (ap === 'P') h += 12; }
    if (h < 24) return _pad2(h % 12 || 12) + ':' + m[2] + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  if (v instanceof Date && !isNaN(v.getTime())) {
    if (v.getFullYear() > 1900) return _fmtDate(v, SHOWROOM_TZ, 'hh:mm a');
    if (!s) return _fmtDate(v, SHOWROOM_TZ, 'hh:mm a');
  }
  return s || String(v == null ? '' : v).trim();
}

// ─── LEAD 30-DAY RULE: reset a Lost lead ──────────────────────────────────────
// Every lead must convert in the calendar month it was added or last reset (before
// 2027: within 30 days). If it doesn't, the app marks it LOST and deducts league
// points from that salesperson on the last day of that month. A Lost lead can be reset within 7 days of going Lost —
// that restarts its clock; after 7 days it simply stays Lost (it is never
// removed; only an admin can still reset it). The lifecycle
// itself is computed in the app (it needs the order book to see conversions);
// the backend only records reset dates in the RESETS column.
var LEAD_RULE_FROM        = '2026-12-01';   // only leads added on/after this date cost points when Lost
var LEAD_LOST_MARK_FROM   = '2026-12-18';   // rule went live: earliest start of a 7-day reset window
var LEAD_CONVERT_DAYS     = 30;
// From 2027 a lead must convert in the calendar month it was added / reset (the app
// works out the points). An older lead that was not Lost when that rule went live
// (LEAD_MONTH_CUT) is counted from 1 Jan 2027. Mirrors leadCountedFrom() in the app.
var LEAD_MONTH_FROM       = '2027-01-01';
var LEAD_MONTH_CUT        = '2027-01-02';
function _leadCountedFrom(date, resets) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || date >= LEAD_MONTH_FROM) return date;
  var last = String(resets || '').split(',').filter(function (x) { return x > date && x < LEAD_MONTH_FROM; }).sort().pop() || date;
  return _isoAddDays(last, LEAD_CONVERT_DAYS) >= LEAD_MONTH_CUT ? LEAD_MONTH_FROM : date;
}
// Last day on which a lead whose clock started on `start` can still convert in time.
function _leadDeadline(start) {
  if (start < LEAD_MONTH_FROM) return _isoAddDays(start, LEAD_CONVERT_DAYS);
  var y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7));
  return start.slice(0, 8) + ('0' + new Date(Date.UTC(y, m, 0)).getUTCDate()).slice(-2);
}
var LEAD_RESET_GRACE_DAYS = 7;

function _isoAddDays(iso, n) {
  var m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}

// Make sure a leads tab has a RESETS column (plain-text); returns the column map.
function _ensureLeadResetsCol(sh) {
  var C = _leadCols(sh);
  if (C.resets >= 0) return C;
  var lastCol = Math.max(1, sh.getLastColumn());
  sh.getRange(1, lastCol + 1).setValue('RESETS');
  try { sh.getRange(1, lastCol + 1).setFontWeight('bold'); } catch (e) {}
  return _leadCols(sh);
}

// Reset a Lost lead: append today's date to its RESETS cell. A salesperson may
// reset only their own leads, and only while the lead is Lost (its 30-day clock
// has run out) and within the 7-day reset window. An admin may reset any time.
function handleResetLead(body) {
  var person = String((body && (body.salesPerson || body.person)) || '').trim().toUpperCase();
  var slNo   = String((body && body.slNo) || '').trim();
  var by     = String((body && (body.by || body.createdBy)) || '').trim();
  if (!slNo) return { ok: false, error: 'Missing lead reference (SL NO).' };
  var authErr = _leadsAuthError(by, person, 'reset');
  if (authErr) return { ok: false, error: authErr };

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  try {
    var sh = _leadsSheet(person, false);
    if (!sh) return { ok: false, error: 'No leads sheet for ' + person };
    var last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'No leads for ' + person };
    var C = _ensureLeadResetsCol(sh);
    var ncol = Math.max(C.ncol, LEADS_HEADERS.length);
    var vals = sh.getRange(2, 1, last - 1, ncol).getValues();
    var target = -1;
    for (var i = 0; i < vals.length; i++) {
      var sv = (C.sl >= 0 && C.sl < vals[i].length) ? String(vals[i][C.sl]).trim() : '';
      if (sv === slNo) { target = i; break; }
    }
    if (target < 0) return { ok: false, error: 'Lead #' + slNo + ' not found for ' + person };
    var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
    var today = _fmtDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
    var dv = vals[target][C.date];
    var leadDate = (dv instanceof Date && !isNaN(dv.getTime())) ? _fmtDate(dv, tz, 'yyyy-MM-dd') : String(dv || '').trim().slice(0, 10);
    var prev = _leadResetsStr(vals[target][C.resets], tz);
    var list = prev ? prev.split(',') : [];
    var start = list.length ? list[list.length - 1] : leadDate;
    if (start < LEAD_MONTH_FROM) start = _leadCountedFrom(leadDate, prev) === LEAD_MONTH_FROM ? LEAD_MONTH_FROM : start;
    if (_lookupRole(by) !== 'admin') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(leadDate))
        return { ok: false, error: 'This lead has no date — nothing to reset.' };
      var lostOn  = _isoAddDays(_leadDeadline(start), 1);
      var resetBy = _isoAddDays(lostOn > LEAD_LOST_MARK_FROM ? lostOn : LEAD_LOST_MARK_FROM, LEAD_RESET_GRACE_DAYS);
      if (today < lostOn)  return { ok: false, error: 'This lead is not Lost yet — it can be reset only after its month is over.' };
      if (today > resetBy) return { ok: false, error: 'This lead has been Lost for more than 7 days — it stays Lost. Only an admin can reset it now.' };
    }
    if (list.indexOf(today) < 0) list.push(today);
    var cell = sh.getRange(target + 2, C.resets + 1);
    try { cell.setNumberFormat('@'); } catch (e) {}
    cell.setValue(list.join(','));

    _appendLog(by, '', 'RESET_LEAD', person + ' #' + slNo + ' · ' + today);
    return { ok: true, slNo: slNo, resets: list.join(','), scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (haveLock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// ─── LEAD FOLLOW-UPS ──────────────────────────────────────────────────────────
// Every lead added on/after LEAD_FOLLOWUP_FROM gets four follow-up dates at once:
// the 1st within 3 days of adding it, the 2nd within 7 days of the 1st, the 3rd
// within 10 days of the 2nd and the 4th within 10 days of the 3rd. A follow-up done
// early moves the later dates (they count from the day it was done); after a missed
// one the next date counts from the missed due date. A date that passes without an
// update is missed for good: it can't be filled in later. The league effects
// (−1 per miss, no conversion points) are worked out in the app, which has the
// order book. Mirrors leadFollowupPlan() in the app.
//
// Each lead's follow-ups are stored in its own row, in the FOLLOWUPS column, as a
// JSON list of { stage, date, time, mode, outcome, remarks, next, shots:[fileId],
// by, ref }. Stages 1–4 are the scheduled ones; 5+ are extra follow-ups.
// Screenshots are private Drive files, served only through handleFollowupShot.
var LEAD_FOLLOWUP_FROM   = '2026-12-28';
var LEAD_FOLLOWUP_GAPS   = [3, 7, 10, 10];
var LEAD_FOLLOWUP_FOLDER = '4S Lead Follow-up Screenshots';
var LEAD_FOLLOWUP_MAX_SHOTS = 3;

function _leadFollowups(v) {
  try {
    var a = JSON.parse(String(v == null ? '' : v) || '[]');
    return Array.isArray(a) ? a.filter(function (f) { return f && Number(f.stage) > 0; }) : [];
  } catch (e) { return []; }
}

// The four stages of a lead: [{ stage, due, date|'' }], or [] when the lead has no
// follow-up schedule (no date, or added before the rule).
// `leadDate` is the day the lead is counted from (_leadCountedFrom).
function _leadFollowupStages(leadDate, list) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(leadDate || '')) || leadDate < LEAD_FOLLOWUP_FROM) return [];
  var prev = leadDate;
  return LEAD_FOLLOWUP_GAPS.map(function (gap, i) {
    var due = _isoAddDays(prev, gap);
    var rec = list.filter(function (f) { return Number(f.stage) === i + 1; })[0];
    prev = rec ? rec.date : due;
    if (prev < leadDate) prev = leadDate;
    return { stage: i + 1, due: due, date: rec ? rec.date : '' };
  });
}

// "1: by 2026-12-31 | 2: done 2027-01-05 | …" for the sheet.
function _leadFollowupText(leadDate, list) {
  return _leadFollowupStages(leadDate, list).map(function (s) {
    return s.stage + ': ' + (s.date ? 'done ' + s.date : 'by ' + s.due);
  }).join(' | ');
}

// Make sure a leads tab has the two follow-up columns; returns the column map.
function _ensureLeadFollowupCols(sh) {
  var C = _leadCols(sh);
  function add(title) {
    var c = Math.max(1, sh.getLastColumn()) + 1;
    if (c > sh.getMaxColumns()) sh.insertColumnAfter(c - 1);
    sh.getRange(1, c).setValue(title);
    try { sh.getRange(1, c).setFontWeight('bold'); } catch (e) {}
  }
  if (C.followups >= 0 && C.fuSched >= 0) return C;
  if (C.followups < 0) add('FOLLOWUPS');
  if (C.fuSched < 0) add('FOLLOWUP SCHEDULE');
  return _leadCols(sh);
}

function _leadFollowupFolder() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('LEAD_FOLLOWUP_FOLDER_ID');
  if (id) { try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) {} }
  var made = DriveApp.createFolder(LEAD_FOLLOWUP_FOLDER);
  props.setProperty('LEAD_FOLLOWUP_FOLDER_ID', made.getId());
  return made;
}

// Record a follow-up on a lead. A salesperson may update only their own leads; an
// admin any. The date is always today (server time). `stage` is the scheduled stage
// being updated, or 0 for an extra follow-up (all four are over, or the lead has no
// schedule). `ref` identifies this submission, so a network retry is stored once.
function handleAddLeadFollowup(body) {
  var str = function (k, n) { return String((body && body[k]) || '').trim().slice(0, n); };
  var person = str('salesPerson', 60).toUpperCase(), slNo = str('slNo', 20), by = str('by', 80);
  var stage = Number(body && body.stage) || 0, ref = str('ref', 60), remarks = str('remarks', 1000);
  if (!slNo) return { ok: false, error: 'Missing lead reference (SL NO).' };
  if (!remarks) return { ok: false, error: 'Write the remarks of the follow-up.' };
  var authErr = _leadsAuthError(by, person, 'update');
  if (authErr) return { ok: false, error: authErr };

  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  // Find the lead's row. SL NOs may be blank or repeated in older tabs, so the
  // contact, customer and date sent by the app pick the right one.
  function locate(sh, C) {
    var last = sh.getLastRow();
    if (last < 2) return null;
    var vals = sh.getRange(2, 1, last - 1, Math.max(C.ncol, LEADS_HEADERS.length)).getValues();
    var best = null, bestScore = 0;
    vals.forEach(function (r, i) {
      var d = r[C.date];
      var date = (d instanceof Date && !isNaN(d.getTime())) ? _fmtDate(d, tz, 'yyyy-MM-dd') : String(d || '').trim().slice(0, 10);
      var sl = String(r[C.sl] == null ? '' : r[C.sl]).trim();
      var same = String(r[C.contact] || '').trim() === str('contact', 60) && String(r[C.customer] || '').trim() === str('customer', 200) && date === str('leadDate', 10);
      var score = (sl === slNo ? 1 : 0) + (same ? 2 : 0);
      if (sl !== slNo && sl !== '') score = 0;
      if (score > bestScore) { bestScore = score; best = { row: i + 2, date: _leadCountedFrom(date, C.resets >= 0 ? _leadResetsStr(r[C.resets], tz) : ''), customer: String(r[C.customer] || '').trim(), list: _leadFollowups(C.followups >= 0 ? r[C.followups] : '') }; }
    });
    return best;
  }
  function already(list) { return !!ref && list.some(function (f) { return f.ref === ref; }); }

  var sh = _leadsSheet(person, false);
  if (!sh) return { ok: false, error: 'No leads sheet for ' + person };
  var pre = locate(sh, _leadCols(sh));
  if (!pre) return { ok: false, error: 'Lead #' + slNo + ' not found for ' + person };
  if (already(pre.list)) return { ok: true, duplicate: true, slNo: slNo, scriptVersion: SCRIPT_VERSION };

  // Screenshots first, outside the lock. If Drive refuses, the follow-up is still
  // saved — a missing picture must never cost the salesperson a missed follow-up.
  var files = [], shotError = '';
  var shots = (body && Array.isArray(body.shots)) ? body.shots.slice(0, LEAD_FOLLOWUP_MAX_SHOTS) : [];
  if (shots.length) {
    try {
      var folder = _leadFollowupFolder();
      shots.forEach(function (u, i) {
        var m = String(u || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/);
        if (!m || m[1].length > 3000000) { shotError = 'A screenshot was not a valid picture and was left out.'; return; }
        files.push(folder.createFile(Utilities.newBlob(Utilities.base64Decode(m[1]), 'image/jpeg',
          person + '-' + slNo + '-' + _fmtDate(new Date(), 'Asia/Kolkata', 'yyyyMMdd-HHmmss') + '-' + (i + 1) + '.jpg')));
      });
    } catch (e) { shotError = 'Screenshots could not be stored: ' + e.message; }
  }
  function fail(msg) { files.forEach(function (f) { try { f.setTrashed(true); } catch (e) {} }); return { ok: false, error: msg }; }

  var lock = LockService.getScriptLock();
  var haveLock = false;
  try { haveLock = lock.tryLock(15000); } catch (e) {}
  if (!haveLock) return fail('The server is busy — please try again.');
  try {
    var C = _ensureLeadFollowupCols(sh);
    var hit = locate(sh, C);
    if (!hit) return fail('Lead #' + slNo + ' not found for ' + person);
    if (already(hit.list)) { fail(''); return { ok: true, duplicate: true, slNo: slNo, scriptVersion: SCRIPT_VERSION }; }
    var now = new Date();
    var today = _fmtDate(now, 'Asia/Kolkata', 'yyyy-MM-dd');
    var stages = _leadFollowupStages(hit.date, hit.list);
    var cur = stages.filter(function (s) { return !s.date && today <= s.due; })[0] || null;
    if (stage) {
      var st = stages[stage - 1];
      if (!st) return fail('This lead has no follow-up ' + stage + '.');
      if (st.date) return fail('Follow-up ' + stage + ' is already updated.');
      if (today > st.due) return fail('Follow-up ' + stage + ' was missed on ' + st.due + ' — it can no longer be updated.');
      if (!cur || cur.stage !== stage) return fail('Update follow-up ' + (cur ? cur.stage : '') + ' first.');
    } else {
      if (cur) return fail('Follow-up ' + cur.stage + ' is still open — update that one.');
      stage = hit.list.reduce(function (m, f) { return Math.max(m, Number(f.stage) || 0); }, LEAD_FOLLOWUP_GAPS.length) + 1;
    }
    var next = str('next', 10);
    var rec = { stage: stage, date: today, time: _fmtDate(now, 'Asia/Kolkata', 'hh:mm a'),
      mode: str('mode', 30), outcome: str('outcome', 40), remarks: remarks,
      next: /^\d{4}-\d{2}-\d{2}$/.test(next) ? next : '',
      shots: files.map(function (f) { return f.getId(); }), by: String((body && body.authName) || by), ref: ref };
    var list = hit.list.concat([rec]);
    var json = JSON.stringify(list);
    if (json.length > 45000) return fail('This lead already has too many follow-ups recorded.');
    sh.getRange(hit.row, C.followups + 1).setValue(json);
    sh.getRange(hit.row, C.fuSched + 1).setValue(_leadFollowupText(hit.date, list));
    _appendLog(by, '', 'LEAD_FOLLOWUP', person + ' #' + slNo + (hit.customer ? ' · ' + hit.customer : '') + ' · follow-up ' + stage);
    return { ok: true, slNo: slNo, stage: stage, shotError: shotError, scriptVersion: SCRIPT_VERSION };
  } catch (e) {
    return fail(e.message);
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

// One follow-up screenshot as a data URL. Only for the lead's own salesperson and
// admin / manager (and the view-only login), and only for a file that is recorded
// on one of that person's leads.
function handleFollowupShot(p) {
  var person = String((p && p.person) || '').trim().toUpperCase();
  var id = String((p && p.id) || '').trim();
  if (!person || !/^[\w-]{10,}$/.test(id)) return { ok: false, error: 'Missing screenshot reference.' };
  if (_lookupRole(p.by) === 'sales' && _leadsPersonForUser(p.by) !== person)
    return { ok: false, error: 'You can only see the screenshots of your own leads.' };
  var sh = _leadsSheet(person, false);
  var C = sh ? _leadCols(sh) : null;
  var last = sh ? sh.getLastRow() : 0;
  var known = !!C && C.followups >= 0 && last >= 2 && sh.getRange(2, C.followups + 1, last - 1, 1).getValues().some(function (r) {
    return _leadFollowups(r[0]).some(function (f) { return (f.shots || []).indexOf(id) >= 0; });
  });
  if (!known) return { ok: false, error: 'Screenshot not found.' };
  return { ok: true, data: 'data:image/jpeg;base64,' + Utilities.base64Encode(DriveApp.getFileById(id).getBlob().getBytes()) };
}
