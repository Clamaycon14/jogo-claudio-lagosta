/*
 * Cliente do paywall — injetado pelo servidor na página do jogo.
 * Não altera câmera, explosão nem jogabilidade: só lê o estado do jogo
 * (body.playing, que o próprio jogo liga/desliga), manda heartbeat pro
 * servidor enquanto a pessoa está jogando e, quando o servidor diz que
 * os 5 minutos grátis acabaram, mostra a tela de pagamento por cima.
 */
(function () {
  "use strict";
  var HEARTBEAT_MS = 5000;
  var status = null;
  var overlay = null;
  var badge = null;
  var pausedByPaywall = false;

  function fmt(sec) {
    sec = Math.max(0, Math.ceil(sec || 0));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }
  function api(path, opts) {
    return fetch(path, Object.assign({ credentials: "same-origin" }, opts || {}))
      .then(function (r) {
        return r.json().catch(function () { return { ok: false }; });
      });
  }
  function isPlaying() {
    return document.body.classList.contains("playing") && !document.hidden;
  }

  function ensureBadge() {
    if (badge) return badge;
    badge = document.createElement("div");
    badge.id = "paywallBadge";
    badge.style.cssText =
      "position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 8px);" +
      "transform:translateX(-50%);z-index:99990;pointer-events:none;" +
      "background:rgba(0,0,0,.55);color:#fff;font:600 13px system-ui,sans-serif;" +
      "padding:4px 12px;border-radius:999px;display:none";
    document.body.appendChild(badge);
    return badge;
  }
  function renderBadge() {
    var b = ensureBadge();
    if (!status || status.unlocked || status.blocked || !isPlaying()) {
      b.style.display = "none";
      return;
    }
    b.textContent = "Tempo grátis: " + fmt(status.remainingSeconds);
    b.style.display = "block";
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "paywallOverlay";
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:99999;display:none;align-items:center;" +
      "justify-content:center;background:rgba(2,10,8,.92);padding:20px;" +
      "font-family:system-ui,-apple-system,sans-serif;color:#f2fff8;text-align:center";
    overlay.innerHTML =
      '<div style="max-width:420px;width:100%">' +
      '<div style="font-size:26px;font-weight:800;margin-bottom:8px">Tempo grátis acabou</div>' +
      '<p style="margin:0 0 6px;font-size:16px;line-height:1.45">' +
      "Você jogou os 5 minutos grátis do <b>Jogo Oficial do Claudio Lagosta</b>.</p>" +
      '<p style="margin:0 0 18px;font-size:16px">Libera o jogo completo por ' +
      '<b id="paywallPrice">R$ 19,99</b>.</p>' +
      '<a id="paywallPayBtn" href="#" target="_blank" rel="noopener" ' +
      'style="display:block;background:#22c55e;color:#04100e;font-weight:800;' +
      'font-size:19px;text-decoration:none;padding:16px;border-radius:14px;margin-bottom:18px">' +
      "Pagar e liberar o jogo</a>" +
      '<p style="margin:0 0 8px;font-size:14px;opacity:.85">' +
      "Tem código bônus ou já pagou? Digita aqui:</p>" +
      '<div style="display:flex;gap:8px">' +
      '<input id="paywallCode" type="text" autocomplete="off" placeholder="Código" ' +
      'style="flex:1;min-width:0;padding:13px;border-radius:12px;border:1px solid #2b4a42;' +
      'background:#0a1f1a;color:#fff;font-size:16px;text-align:center">' +
      '<button id="paywallUnlockBtn" type="button" ' +
      'style="padding:13px 18px;border-radius:12px;border:0;background:#facc15;' +
      'color:#04100e;font-weight:800;font-size:16px">Liberar</button></div>' +
      '<p id="paywallMsg" style="min-height:20px;margin:12px 0 0;font-size:14px;color:#fca5a5"></p>' +
      '<button id="paywallRecheck" type="button" ' +
      'style="margin-top:6px;background:none;border:0;color:#7dd3fc;font-size:14px;' +
      'text-decoration:underline">Já paguei, verificar de novo</button>' +
      "</div>";
    document.body.appendChild(overlay);

    overlay.querySelector("#paywallUnlockBtn").addEventListener("click", function () {
      var code = overlay.querySelector("#paywallCode").value.trim();
      var msg = overlay.querySelector("#paywallMsg");
      if (!code) { msg.textContent = "Digita o código de liberação."; return; }
      msg.textContent = "Verificando…";
      api("/api/paywall/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code }),
      }).then(function (r) {
        if (r && (r.unlocked || r.blocked===false)) { applyStatus(r); }
        else { msg.textContent = (r && r.error) || "Código inválido."; }
      }).catch(function () { msg.textContent = "Sem conexão. Tenta de novo."; });
    });
    overlay.querySelector("#paywallRecheck").addEventListener("click", refresh);
    return overlay;
  }

  function applyStatus(next) {
    if (!next || next.ok === false) return;
    status = next;
    var ov = ensureOverlay();
    if (next.paymentUrl) ov.querySelector("#paywallPayBtn").href = next.paymentUrl;
    if (next.priceLabel) ov.querySelector("#paywallPrice").textContent = next.priceLabel;
    if (next.blocked) {
      ov.style.display = "flex";
      // Pausa a partida por baixo da tela de pagamento (uma vez só).
      if (!pausedByPaywall && document.body.classList.contains("playing")) {
        pausedByPaywall = true;
        var pauseBtn = document.getElementById("pauseBtn");
        if (pauseBtn) pauseBtn.click();
      }
    } else {
      ov.style.display = "none";
      pausedByPaywall = false;
    }
    renderBadge();
  }

  function refresh() {
    return api("/api/paywall/status").then(applyStatus).catch(function () {});
  }
  function heartbeat() {
    if (!isPlaying()) { renderBadge(); return; }
    if (status && (status.blocked || status.unlocked)) { renderBadge(); return; }
    api("/api/paywall/heartbeat", { method: "POST" })
      .then(applyStatus)
      .catch(function () {});
  }

  function start() {
    refresh();
    setInterval(heartbeat, HEARTBEAT_MS);
    // Atualiza o selo do tempo restante entre heartbeats.
    setInterval(function () {
      if (status && !status.unlocked && !status.blocked && isPlaying()) {
        status.remainingSeconds = Math.max(0, (status.remainingSeconds || 0) - 1);
        renderBadge();
      }
    }, 1000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) refresh();
    });
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
