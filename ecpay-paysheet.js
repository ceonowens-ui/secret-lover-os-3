/* 綠界站內付 2.0 付款面板（ECPay Paysheet）v1 — 2026-12-06
   從 CHANCE App 測試站 ecpg-paysheet（d42b230，P1–P9）抽出來的通用版，拿掉了票券、座位、生日會的東西。

   用法（詳見 README.md）：
     <link rel="stylesheet" href="ecpay-paysheet.css">
     <script>window.ECPAY_PAYSHEET_CONFIG = { ... }</script>
     <script src="ecpay-paysheet.js"></script>

     EcpayPaysheet.start({ email, name, phone, sku, extra })   // 跟後台拿 Token → 從下面滑出付款面板（extra＝要多帶給後台的欄位）
     EcpayPaysheet.resume()                              // 頁面一打開就叫：3D 驗證回來時，查結果、叫 onPaid／onFail
     EcpayPaysheet.renderReceipt(el, info)               // 在購買成功頁畫「付款明細」卡
     EcpayPaysheet.lastPaid(no)                          // 讀最後一筆付款的明細（訂單編號對得上才給）

   卡號一律由綠界的 SDK 畫在 #ECPayPayment 裡，我們的程式碰不到卡號；
   面板上那張金色卡片只是跟著欄位顯示（卡號只露末四碼）。
   config.demo = true 時不連綠界、不連後台，畫一份長得一樣的假欄位，給你看畫面、截圖用。 */
(function () {
  "use strict";

  var ST = { sdk: null, init: null };
  var REDUCED = (function () { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } })();
  var LAST_KEY = "ecpg:last", PAYING_KEY = "ecpg:paying";

  function C() { return window.ECPAY_PAYSHEET_CONFIG || {}; }
  function isEn(o) { return String((o && o.lang) || C().lang || "zh").toLowerCase().indexOf("en") === 0; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function money(n) { return "NT$ " + Number(n || 0).toLocaleString("en-US"); }
  function hap(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} }
  function api(path) { return String(C().apiBase || "").replace(/\/+$/, "") + path; }

  /* ---------- 品牌顏色：config.brand 蓋掉 CSS 變數 ---------- */
  function applyBrand() {
    var b = C().brand || {}, map = { accent: "--ps-accent", accentBg: "--ps-accent-bg", card1: "--ps-card1", card2: "--ps-card2", onAccent: "--ps-on-accent", bg: "--ps-bg", field: "--ps-field", line: "--ps-line", text: "--ps-text", muted: "--ps-muted", ok: "--ps-ok", font: "--ps-font" };
    Object.keys(map).forEach(function (k) { if (b[k]) document.documentElement.style.setProperty(map[k], b[k]); });
  }

  /* ---------- 付款按鈕動效（Button Motion Kit） ---------- */
  var PM_IN = '<span class="pm-spin" aria-hidden="true"></span><svg class="pm-ck" viewBox="0 0 26 26" aria-hidden="true"><path d="M6 13.5l4.5 4.5L20 8.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  function pmBusy(btn) {   // 長條縮成圓形轉圈，轉圈時不能再按
    if (!btn || btn.classList.contains("pm-busy")) return;
    btn.__pm = btn.innerHTML; btn.innerHTML = '<span class="pm-t">' + btn.__pm + "</span>" + PM_IN;
    btn.classList.remove("pm-back", "pm-done"); btn.classList.add("pm", "pm-busy", "pm-in"); btn.disabled = true; btn.setAttribute("aria-busy", "true"); hap(8);
  }
  function pmDone(btn, then) {   // 成功：圓裡畫 ✓，0.38 秒後才往下走
    if (btn) { btn.classList.add("pm-done"); hap([12, 40, 12]); }
    setTimeout(function () { if (then) then(); }, btn && !REDUCED ? 380 : 0);
  }
  function pmGo(btn, then) {   // 要跳去銀行 3D 頁的：不畫 ✓，繼續轉圈直接跳
    if (btn) { btn.classList.add("pm-go"); hap(8); }
    if (then) then();
  }
  function pmReset(btn) {
    if (!btn) return;
    btn.classList.remove("pm-busy", "pm-in", "pm-done", "pm-go"); btn.removeAttribute("aria-busy");
    if (btn.__pm != null) btn.innerHTML = btn.__pm;
    btn.disabled = false;
  }
  function pmFail(btn) {   // 失敗：彈回長條、左右晃一下，可以再按
    if (!btn) return;
    pmReset(btn); btn.classList.add("pm", "pm-back"); hap([30, 30, 30]);
    setTimeout(function () { btn.classList.remove("pm-back"); }, 900);
  }

  /* ---------- 提示橫幅（iOS 通知樣式；App 自己有 window.skyBanner 就用它的） ---------- */
  function banner(t) {
    try { if (window.skyBanner) { window.skyBanner({ title: t, ms: 3600 }); return; } } catch (e) {}
    var old = document.querySelector(".ecpg-banner"); if (old) old.remove();
    var el = document.createElement("div"); el.className = "ecpg-banner"; el.setAttribute("role", "alert"); el.textContent = t;
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add("in"); });
    setTimeout(function () { el.classList.remove("in"); setTimeout(function () { el.remove(); }, 400); }, 3600);
  }

  /* ---------- 刷卡欄位更好填：iPhone 認得的卡片欄位、打滿自動跳下一格 ---------- */
  function ease(box) {
    var q = function (sel) { return box.querySelector(sel); };
    var card = function () { return q('input[name="CardNo"]'); };
    var exp = function () { return q('input[placeholder="MM / YY"]') || q('input[name*="Expire" i]'); };
    var cvc = function () { return q('input[placeholder="000"]') || q('input[name*="CVV" i]') || q('input[name*="CVC" i]'); };
    var holder = function () { return q('input[placeholder*="英文姓名"]') || q('input[placeholder*="name" i]'); };
    var digits = function (el) { return String(el && el.value || "").replace(/\D/g, "").length; };
    var mark = function () {   // 綠界會重畫欄位，所以每次聚焦／輸入時再補標記
      [[card(), "cc-number"], [exp(), "cc-exp"], [cvc(), "cc-csc"], [holder(), "cc-name"]].forEach(function (p) {
        if (!p[0] || p[0].getAttribute("autocomplete") === p[1]) return;
        p[0].setAttribute("autocomplete", p[1]);
        if (p[1] !== "cc-name") p[0].setAttribute("inputmode", "numeric");
      });
    };
    var go = function (el) { if (el && el.offsetParent !== null && document.activeElement !== el) el.focus(); };
    mark();
    box.addEventListener("focusin", mark, true);
    box.addEventListener("input", function (ev) {
      var t = ev.target; mark();
      setTimeout(function () {   // 等綠界自己把空格、斜線排好再看位數
        if (t === card() && digits(t) === 16) go(exp());
        else if (t === exp() && digits(t) === 4) go(cvc());
      }, 0);
    }, true);
  }

  /* ---------- 卡片外觀：上面那張卡、記住的卡一列一列選 ---------- */
  function cardBrand(d) {
    if (/^4/.test(d)) return "VISA";
    if (/^(5[1-5]|2[2-7])/.test(d)) return "Mastercard";
    if (/^35/.test(d)) return "JCB";
    if (/^3[47]/.test(d)) return "AMEX";
    if (/^62/.test(d)) return "UnionPay";
    return "";
  }
  function dress(sh, en) {
    var box = sh.querySelector("#ECPayPayment"), rows = sh.querySelector(".ecpg-rows");
    var q = function (s) { return box.querySelector(s); };
    var num = sh.querySelector(".ecpg-num"), brand = sh.querySelector(".ecpg-brand"), bank = sh.querySelector(".ecpg-bank"), nm = sh.querySelector(".ecpg-nm"), ex = sh.querySelector(".ecpg-ex");
    var sel = function () { return q("select#CardID") || q("select.ecpay-CardList"); };
    var paint = function () {
      var no = q('input[name="CardNo"]'), d = String(no && no.value || "").replace(/\D/g, ""), h = "";
      for (var i = 0; i < 16; i++) { if (i && i % 4 === 0) h += '<span class="sp"></span>'; h += "<span" + (i < d.length ? ' class="on"' : "") + ">" + (i < d.length && i >= 12 ? d[i] : "•") + "</span>"; }
      num.innerHTML = h;
      brand.textContent = cardBrand(d);
      var det = q(".ecpay-card-detail"), bt = det ? String(det.textContent || "").trim() : "";   // 發卡銀行：用綠界查到的
      bank.textContent = d.length >= 6 && bt && !/支援|接受|support|accept/i.test(bt) ? bt : "";
      var e = q("#CardValid"), n = q("#CardholderName"), ev = e && String(e.value || "").replace(/\s/g, ""), nv = n && String(n.value || "").trim();
      ex.textContent = ev || "MM/YY"; ex.classList.toggle("on", !!ev);
      nm.textContent = nv ? nv.toUpperCase() : (en ? "YOUR NAME" : "英文姓名"); nm.classList.toggle("on", !!nv);
      var s = sel();
      [].forEach.call(rows.querySelectorAll(".ecpg-row"), function (r) { var on = !!s && r.getAttribute("data-v") === s.value; r.classList.toggle("on", on); r.setAttribute("aria-checked", on ? "true" : "false"); });
    };
    var setMode = function () {
      var s = sel();   // 有記住的卡 → 看下拉選單（"0"＝輸入其他卡號）；沒有 → 一定是輸入新卡
      sh.classList.toggle("ecpg-new", s ? s.value === "0" : !!q('input[name="CardNo"]'));
      paint();
    };
    var s0 = sel(), saved = s0 ? [].filter.call(s0.options, function (o) { return o.value && o.value !== "0"; }) : [];
    if (saved.length) {
      var h = '<div class="ecpg-lbl">' + (en ? "Pay with" : "付款方式") + "</div>";
      saved.forEach(function (o) {
        var t = String(o.textContent || ""), l4 = (t.match(/(\d{4})/) || [])[1] || "", bk = t.replace(/末四碼|\d{4}/g, "").trim();
        h += '<button type="button" role="radio" class="ecpg-row" data-v="' + esc(o.value) + '"><span class="ecpg-chip"></span><span class="ecpg-rt"><b>' + esc(bk || (en ? "Card" : "信用卡")) + " •••• " + esc(l4) + "</b><i>" + (en ? "Card you used last time" : "上次用的卡") + '</i></span><span class="ecpg-radio"></span></button>';
      });
      h += '<button type="button" role="radio" class="ecpg-row" data-v="0"><span class="ecpg-chip plus">＋</span><span class="ecpg-rt"><b>' + (en ? "Use another card" : "用其他卡") + '</b></span><span class="ecpg-radio"></span></button>';
      rows.innerHTML = h; rows.setAttribute("role", "radiogroup"); sh.classList.add("has-saved");
      rows.addEventListener("click", function (ev) {
        var r = ev.target.closest(".ecpg-row"), s = sel(); if (!r || !s) return;
        s.value = r.getAttribute("data-v");   // 背後其實是去改綠界那個下拉選單
        if (window.jQuery) window.jQuery(s).trigger("change"); else s.dispatchEvent(new Event("change", { bubbles: true }));
        setTimeout(setMode, 0);
      });
    }
    box.addEventListener("input", paint, true);
    var queued = false;
    new MutationObserver(function () { if (queued) return; queued = true; requestAnimationFrame(function () { queued = false; setMode(); }); }).observe(box, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style", "class"] });
    setMode();
  }
  function payMethod(sh, en) {   // 成功頁的「付款方式」：新卡＝卡別＋末四碼；記住的卡＝選中那一列
    if (sh.classList.contains("ecpg-new")) {
      var cn = sh.querySelector('#ECPayPayment input[name="CardNo"]'), d = String(cn && cn.value || "").replace(/\D/g, "");
      return (cardBrand(d) || String((sh.querySelector(".ecpg-bank") || {}).textContent || "") || (en ? "Card" : "信用卡")) + (d.length >= 4 ? " •••• " + d.slice(-4) : "");
    }
    var ro = sh.querySelector(".ecpg-row.on b"); return ro ? ro.textContent : (en ? "Card" : "信用卡");
  }

  /* ---------- 綠界 SDK：jQuery → sdk-1.0.0.js（測試／正式各一支），同一頁只載一次 ---------- */
  function loadSdk(server) {
    if (ST.sdk) return ST.sdk;
    var add = function (src) { return new Promise(function (ok, no) { var s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = function () { no(new Error("load")); }; document.head.appendChild(s); }); };
    var host = server === "Prod" ? "https://ecpg.ecpay.com.tw" : "https://ecpg-stage.ecpay.com.tw";
    ST.sdk = (window.jQuery ? Promise.resolve() : add("https://code.jquery.com/jquery-3.5.1.min.js")).then(function () { return add(host + "/Scripts/sdk-1.0.0.js?t=20210121100116"); });
    ST.sdk.catch(function () { ST.sdk = null; });
    return ST.sdk;
  }

  /* ---------- 假資料模式：畫一份跟綠界結構一樣的欄位（不連綠界） ---------- */
  function demoFields(box, o, en) {
    var saved = o.demoSaved ? (o.demoSaved === true ? [{ v: "1001", t: (en ? "Test Bank" : "測試銀行") + " 末四碼 4242" }] : o.demoSaved) : [];
    var L = en ? { sel: "Choose a card", other: "Use another card", no: "Card number", ex: "Expiry", cv: "CVC", nm: "Cardholder name", ph: "Name in English" } : { sel: "選擇信用卡", other: "輸入其他卡號", no: "信用卡卡號", ex: "有效期限", cv: "安全碼", nm: "持卡人英文姓名", ph: "請輸入英文姓名" };
    var h = '<div class="ecpay-pay-list-wrap"><ul class="ecpay-pay-list"><li><div class="ecpay-pl-content">';
    if (saved.length) {
      h += '<dl class="ecpay-cit-item"><dt class="ecpay-cit-title">' + L.sel + '</dt><dd><select id="CardID" class="ecpay-CardList">';
      saved.forEach(function (c) { h += '<option value="' + esc(c.v) + '">' + esc(c.t) + "</option>"; });
      h += '<option value="0">' + L.other + "</option></select></dd></dl>";
    }
    h += '<div class="ecpg-demo-new">' +
      '<dl class="ecpay-cit-item"><dt class="ecpay-cit-title">' + L.no + '</dt><dd><input type="tel" name="CardNo" id="CardNo" placeholder="0000 0000 0000 0000" maxlength="19"></dd></dl>' +
      '<div class="ecpay-cit-item-box">' +
      '<dl class="ecpay-cit-item"><dt class="ecpay-cit-title">' + L.ex + '</dt><dd><input type="tel" id="CardValid" placeholder="MM / YY" maxlength="7"></dd></dl>' +
      '<dl class="ecpay-cit-item"><dt class="ecpay-cit-title">' + L.cv + '</dt><dd><input type="tel" id="CardCV_V2" placeholder="000" maxlength="4"></dd></dl>' +
      "</div>" +
      '<dl class="ecpay-cit-item"><dt class="ecpay-cit-title">' + L.nm + '</dt><dd><input type="text" id="CardholderName" placeholder="' + L.ph + '"></dd></dl>' +
      '</div><div class="ecpay-card-detail"></div></div></li></ul></div>';
    box.innerHTML = h;
    var sel = box.querySelector("#CardID"), nw = box.querySelector(".ecpg-demo-new"), det = box.querySelector(".ecpay-card-detail");
    var sync = function () { nw.style.display = !sel || sel.value === "0" ? "" : "none"; };
    if (sel) sel.addEventListener("change", sync);
    sync();
    box.addEventListener("input", function (ev) {   // 跟綠界一樣自動排空格、斜線
      var t = ev.target, d = String(t.value || "").replace(/\D/g, "");
      if (t.id === "CardNo") { t.value = d.slice(0, 16).replace(/(\d{4})(?=\d)/g, "$1 "); det.textContent = d.length >= 6 ? (en ? "Test Bank" : "測試銀行") : ""; }
      else if (t.id === "CardValid") t.value = d.length > 2 ? d.slice(0, 2) + " / " + d.slice(2, 4) : d;
      else if (t.id === "CardCV_V2") t.value = d.slice(0, 4);
    });
  }
  function demoPayToken(sh, en) {   // 假資料模式的「送去綠界」：只檢查欄位格式
    var q = function (s) { return sh.querySelector("#ECPayPayment " + s); };
    if (!sh.classList.contains("ecpg-new")) return { ok: true };
    var d = String((q("#CardNo") || {}).value || "").replace(/\D/g, ""), e = String((q("#CardValid") || {}).value || "").replace(/\D/g, ""), c = String((q("#CardCV_V2") || {}).value || "").replace(/\D/g, "");
    if (d.length < 15 || e.length !== 4 || c.length < 3) return { ok: false, message: en ? "Please check the card details." : "請確認卡號、有效期限和安全碼。" };
    if (/0002$/.test(d)) return { ok: false, declined: true, message: en ? "Card declined. Try another card." : "這張卡沒有授權成功，可以換一張卡再試。" };
    return { ok: true };
  }

  /* ---------- 付款面板 ---------- */
  function open(o) {
    applyBrand();
    o = o || {};
    var en = isEn(o), demo = o.demo != null ? !!o.demo : !!C().demo;
    var old = document.getElementById("ecpg-sheet"); if (old) old.remove(); var om = document.querySelector(".ecpg-mask"); if (om) om.remove();
    var mask = document.createElement("div"); mask.className = "ecpg-mask";
    var sh = document.createElement("div"); sh.className = "ecpg-sheet"; sh.id = "ecpg-sheet"; sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true"); sh.setAttribute("aria-label", en ? "Payment" : "付款");
    var amt = money(o.amount);
    sh.innerHTML = '<div class="ecpg-grab"></div><div class="ecpg-hd"><div><b>' + (en ? "Pay" : "付款") + '</b></div><button type="button" class="ecpg-x" aria-label="' + (en ? "Close" : "關閉") + '">✕</button></div>' +
      '<div class="ecpg-sum"><b class="ecpg-it"></b><div class="ecpg-kv"><span class="ecpg-st"></span><span>' + amt + '</span></div><div class="ecpg-kv tot"><span>' + (en ? "Total" : "應付金額") + "</span><strong>" + amt + "</strong></div></div>" +
      '<div class="ecpg-rows"></div>' +
      '<div class="ecpg-card" aria-hidden="true"><div class="ecpg-ct"><span class="ecpg-bank"></span><span class="ecpg-brand"></span></div><div class="ecpg-num"></div><div class="ecpg-cb"><div><small>' + (en ? "Card holder" : "持卡人") + '</small><b class="ecpg-nm"></b></div><div style="text-align:right"><small>' + (en ? "Expires" : "有效期限") + '</small><b class="ecpg-ex"></b></div></div></div>' +
      '<div class="ecpg-box"><div id="ECPayPayment"></div><div class="ecpg-wait">' + (en ? "Loading card form…" : "正在準備刷卡欄位…") + "</div></div>" +
      '<button type="button" class="ecpg-pay" disabled>' + (en ? "Pay " : "付款 ") + amt + "</button>" +
      '<div class="ecpg-safe">' + (en ? "Card details go straight to ECPay for encryption. We never store your card number." : "卡號直接交給綠界加密，我們不會存你的卡號。") + "</div>";
    sh.querySelector(".ecpg-it").textContent = o.item || "";
    sh.querySelector(".ecpg-st").textContent = o.subLabel || (en ? "Subtotal" : "小計");
    document.body.appendChild(mask); document.body.appendChild(sh);
    /* 先強迫瀏覽器算一次起點（畫面外 translateY(100%)），再隔兩幀才加 .in。
       只隔一幀時，頁面一忙（App 載入、綠界欄位同時在畫）起點還沒算出來，面板會直接出現在原地、沒有滑上來。 */
    void sh.offsetHeight;
    requestAnimationFrame(function () { requestAnimationFrame(function () { mask.classList.add("in"); sh.classList.add("in"); }); });

    var payBtn = sh.querySelector(".ecpg-pay"), wait = sh.querySelector(".ecpg-wait"), closed = false, paying = false;
    var failLoad = function () { wait.textContent = en ? "Card form failed to load. Close and try again." : "刷卡欄位載入失敗，請關掉再試一次。"; };
    var ready = function () { wait.remove(); payBtn.disabled = false; ease(sh); dress(sh, en); };
    var close = function (cancel) {
      if (closed) return; closed = true;
      mask.classList.remove("in"); sh.classList.remove("in"); setTimeout(function () { mask.remove(); sh.remove(); }, 400);
      if (cancel && !paying && o.onCancel) { try { o.onCancel({ no: o.no }); } catch (e) {} }   // 正在付款時關掉：不算取消，結果回來照樣叫 onPaid
    };
    sh.__psClose = close;
    mask.addEventListener("click", function () { close(true); });
    sh.querySelector(".ecpg-x").addEventListener("click", function () { close(true); });

    if (demo) { demoFields(sh.querySelector("#ECPayPayment"), o, en); setTimeout(ready, 350); }
    else {
      loadSdk(o.server).then(function () {
        var draw = function () {
          window.ECPay.createPayment(o.token, en ? window.ECPay.Language.enUS : window.ECPay.Language.zhTW, function (err2) {
            if (err2) { failLoad(); return; }
            ready();
          }, "V2");
        };
        if (ST.init === o.server) { draw(); return; }   // 綠界 SDK 同一頁只能初始化一次，第二次打開面板直接畫欄位
        window.ECPay.initialize(o.server, 1, function (err) {
          if (err) { failLoad(); return; }
          ST.init = o.server; draw();
        });
      }).catch(failLoad);
    }

    payBtn.addEventListener("click", function () {
      if (payBtn.disabled) return; pmBusy(payBtn);
      var info = { no: o.no, email: o.email || "", item: o.item || "", amount: Number(o.amount || 0), method: payMethod(sh, en), status: "paid", t: Date.now() };
      var paid = function () {
        paying = false; saveLast(info);
        pmDone(payBtn, function () { close(false); if (o.onPaid) o.onPaid(info); });
      };
      var fail = function (m) { paying = false; pmFail(payBtn); banner(m); };
      if (demo) {
        var r0 = demoPayToken(sh, en);
        if (!r0.ok && !r0.declined) { pmFail(payBtn); banner(r0.message); return; }
        paying = true;
        setTimeout(function () { if (r0.ok) paid(); else fail(r0.message); }, 1200);
        return;
      }
      window.ECPay.getPayToken(function (pt, err) {
        if (err || !pt || !pt.PayToken) { pmFail(payBtn); banner(err && (err.message || err) || (en ? "Please check the card details." : "請確認卡號、有效期限和安全碼。")); return; }
        paying = true;
        fetch(api("/ecpg/pay"), { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ no: o.no, payToken: pt.PayToken, email: o.email || "" }) })
          .then(function (r) { return r.json(); })
          .then(function (r) {
            if (r && r.ok && r.threeD) {   // 要 3D 驗證：整頁跳去銀行頁，回來時 resume() 接手
              saveLast(info);
              try { localStorage.setItem(PAYING_KEY, JSON.stringify({ no: o.no, t: Date.now() })); } catch (e) {}
              pmGo(payBtn, function () { if (o.onThreeD) o.onThreeD(r.threeD); location.href = r.threeD; });
              return;
            }
            if (r && r.ok && r.paid) { paid(); return; }
            fail(r && r.message || (en ? "Payment failed. Try another card." : "付款沒有成功，可以換一張卡再試。"));
          })
          .catch(function () { fail(en ? "Network problem. Please try again." : "網路不穩，請再按一次付款。"); });
      });
    });
    return { close: function () { close(true); }, el: sh };
  }

  /* 已知問題修正（CHANCE 那邊 PR #28 回報的「3D 驗證後面板卡住、X 關不掉」）：
     跳去銀行 3D 頁後按「返回」，Safari 會把離開前的整頁原封不動拿回來（bfcache），面板還開著、付款鈕還在轉圈。
     這裡在 pageshow（e.persisted）時把面板收掉，並送出 ecpaypaysheet:back 事件，讓 App 決定要不要提示「付款沒完成」。 */
  window.addEventListener("pageshow", function (e) {
    if (!e.persisted) return;
    var sh = document.getElementById("ecpg-sheet"), m = document.querySelector(".ecpg-mask");
    if (!sh && !m) return;
    if (sh) sh.remove(); if (m) m.remove();
    var p = null; try { p = JSON.parse(localStorage.getItem(PAYING_KEY) || "null"); } catch (x) {}
    try { window.dispatchEvent(new CustomEvent("ecpaypaysheet:back", { detail: { no: p && p.no || "" } })); } catch (x) {}
  });

  /* ---------- 開始付款：跟後台拿 Token → 開面板 ---------- */
  function start(o) {
    o = o || {}; var en = isEn(o), cf = C();
    var base = { item: cf.item, amount: cf.amount, subLabel: cf.subLabel, lang: cf.lang, onPaid: cf.onPaid, onCancel: cf.onCancel };
    if (o.demo != null ? o.demo : cf.demo) {
      return Promise.resolve(open(Object.assign({ no: "DEMO" + Date.now().toString(36).toUpperCase().slice(-8), token: "demo", server: "Stage", demo: true, demoSaved: cf.demoSaved }, base, o)));
    }
    return fetch(api("/ecpg/token"), { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify(Object.assign({}, o.extra || {}, { sku: o.sku || cf.sku, email: o.email || "", name: o.name || "", phone: o.phone || "", back: o.back || location.href.split("#")[0] })) })   // extra：App 自己要帶給後台的欄位（例如藝人推廣碼 ref）
      .then(function (r) { return r.json(); })
      .then(function (r) {
        if (!r || !r.ok || !r.ecpg) { banner(r && r.message || (en ? "Payment is not available right now." : "付款暫時開不起來，請稍後再試。")); return null; }
        return open(Object.assign({}, base, o, r.ecpg));   // 金額、品名一律以後台回來的為準
      })
      .catch(function () { banner(en ? "Network problem. Please try again." : "網路不穩，請再試一次。"); return null; });
  }

  /* ---------- 3D 驗證回來：查這筆有沒有付成功 ---------- */
  function resume(opt) {
    opt = opt || {}; var cf = C(), en = isEn(opt);
    var u = new URL(location.href), no = u.searchParams.get("ecpg_no"), failed = u.searchParams.get("ecpg_fail") === "1";
    if (!no) return Promise.resolve(null);
    u.searchParams.delete("ecpg_no"); u.searchParams.delete("ecpg_fail");
    try { history.replaceState(history.state, "", u.pathname + (u.search || "") + u.hash); } catch (e) {}
    try { localStorage.removeItem(PAYING_KEY); } catch (e) {}
    var onPaid = opt.onPaid || cf.onPaid, onFail = opt.onFail || cf.onFail;
    var done = function (paid, r) {
      var last = lastPaid(no) || {};
      var info = { no: no, email: last.email || "", item: last.item || (r && r.item) || "", amount: (r && r.amount) || last.amount || 0, method: last.method || (r && r.method) || (en ? "Card" : "信用卡"), status: paid ? "paid" : "failed", t: Date.now() };
      if (paid) { saveLast(info); if (onPaid) onPaid(info); }
      else { banner(en ? "Payment was not completed. You have not been charged." : "付款沒有完成，還沒扣款。可以再按一次付款。"); if (onFail) onFail(info); }
      return info;
    };
    if (cf.demo) return Promise.resolve(done(!failed, null));
    var tries = 0;
    return new Promise(function (ok) {
      var ask = function () {
        tries++;
        fetch(api("/ecpg/query?no=" + encodeURIComponent(no)), { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (r) {
          if (r && r.paid) return ok(done(true, r));
          if (r && r.status === "failed") return ok(done(false, r));
          if (failed && tries >= 3) return ok(done(false, r));   // 綠界送回來時就說失敗了：不用等滿
          if (tries < 10) setTimeout(ask, 1500); else ok(done(false, r));   // 綠界的通知有時晚幾秒到，等最多約 15 秒
        }).catch(function () { if (tries < 10) setTimeout(ask, 1500); else ok(done(false, null)); });
      };
      ask();
    });
  }

  /* ---------- 購買成功頁的付款明細 ---------- */
  function saveLast(info) { try { localStorage.setItem(LAST_KEY, JSON.stringify(info)); } catch (e) {} }
  function lastPaid(no) {
    var e = null; try { e = JSON.parse(localStorage.getItem(LAST_KEY) || "null"); } catch (x) {}
    return e && (!no || e.no === no) && Date.now() - (e.t || 0) < 6 * 3600e3 ? e : null;   // 訂單編號對得上才用，6 小時內
  }
  function renderReceipt(el, info, opt) {
    applyBrand();
    info = info || lastPaid(); if (!el || !info) return null;
    var en = isEn(opt), rows = [];
    var kv = function (k, v, cls) { rows.push('<div class="ps-receipt-r' + (cls ? " " + cls : "") + '"><span>' + esc(k) + "</span><b>" + esc(v) + "</b></div>"); };
    kv(en ? "Order no." : "訂單編號", info.no);
    if (info.item) kv(en ? "Item" : "品項", info.item);
    kv(en ? "Paid with" : "付款方式", info.method || (en ? "Card" : "信用卡"));
    kv(en ? "Amount" : "金額", money(info.amount));
    kv(en ? "Status" : "狀態", info.status === "failed" ? (en ? "Not paid" : "未完成") : (en ? "Paid" : "已付款"), "st");
    var box = document.createElement("div"); box.className = "ps-receipt"; box.innerHTML = rows.join("");
    el.appendChild(box);
    return box;
  }

  window.EcpayPaysheet = { version: "1.0.0", start: start, open: open, resume: resume, renderReceipt: renderReceipt, lastPaid: lastPaid, banner: banner };
})();
