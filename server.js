"use strict";
/*
 * Jogo Oficial do Claudio Lagosta — servidor público (Node puro, sem dependências)
 *
 * Serve o HTML do jogo (public/index.html) injetando o cliente do paywall
 * (paywall-client.js) na hora de entregar a página. O arquivo do jogo em si
 * não é alterado: câmera, explosão e jogabilidade ficam exatamente como estão.
 *
 * Paywall server-side por IP real:
 *  - O IP vem da conexão (req.socket.remoteAddress) ou, atrás de proxy
 *    (Render/Railway), do primeiro endereço de X-Forwarded-For quando
 *    TRUST_PROXY=1 (padrão, porque o deploy alvo é atrás de proxy).
 *  - O IP nunca é guardado em texto puro: só o hash SHA-256 com sal.
 *  - Tempo grátis acumulado por IP (FREE_SECONDS, padrão 300 = 5 minutos).
 *    O cliente manda heartbeat a cada ~5s enquanto está jogando
 *    (body.playing + aba visível) e o servidor credita o tempo real
 *    decorrido desde o último crédito, com teto por heartbeat — não dá
 *    para acelerar o relógio mandando heartbeat em rajada, nem contar
 *    duas abas do mesmo IP em dobro.
 *  - Ao atingir o limite, o status vira blocked e o cliente mostra a tela
 *    de pagamento (R$ 19,99, link da Cakto) e trava o jogo.
 *  - Liberação: código do dono (env ADMIN_CODE) digitado na tela de
 *    bloqueio, ou endpoints /api/admin/* com header x-admin-code.
 *    Sem webhook da Cakto, o pagamento não libera sozinho: o dono gera/
 *    informa o código (ou libera o IP) depois de confirmar o pagamento.
 *  - Persistência em arquivo JSON (DATA_FILE), escrita atômica.
 *    ATENÇÃO: em hospedagem com disco efêmero (Render free sem disco,
 *    Railway sem volume) o arquivo some a cada deploy/restart e todo
 *    mundo ganha 5 minutos novos. Use disco persistente/volume e aponte
 *    DATA_FILE para ele (ver README).
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const FREE_SECONDS = Math.max(1, Number(process.env.FREE_SECONDS || 300));
const PRICE_LABEL = process.env.PRICE_LABEL || "R$ 19,99";
const PAYMENT_URL =
  process.env.PAYMENT_URL || "https://pay.cakto.com.br/8dn96as_1503210";
const ADMIN_CODE = process.env.ADMIN_CODE || "";
const BONUS_CODE = process.env.BONUS_CODE || "AMIGO30";
const BONUS_SECONDS = 1800;
const IP_HASH_SALT = process.env.IP_HASH_SALT || "claudio-lagosta-troque-esse-sal";
const TRUST_PROXY = String(process.env.TRUST_PROXY ?? "1") !== "0";
const DATA_FILE =
  process.env.DATA_FILE || path.join(__dirname, "data", "paywall.json");
const GAME_HTML =
  process.env.GAME_HTML || path.join(__dirname, "public", "index.html");
const CLIENT_JS = path.join(__dirname, "paywall-client.js");

// Teto de crédito por heartbeat: o cliente manda a cada ~5s; 12s cobre
// soluço de rede sem deixar creditar tempo que não passou jogando.
const MAX_CREDIT_PER_HEARTBEAT = 12;

/* ---------------- persistência (JSON, escrita atômica) ---------------- */
let db = { version: 1, ips: {} };
try {
  const raw = fs.readFileSync(DATA_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object" && parsed.ips) db = parsed;
} catch (e) {
  if (e.code !== "ENOENT") {
    console.error("[paywall] arquivo de dados ilegível, começando vazio:", e.message);
  }
}
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.error("[paywall] falha ao salvar dados:", e.message);
    }
  }, 250);
}

/* ---------------- IP real + hash ---------------- */
function normalizeIp(ip) {
  if (!ip) return "";
  ip = String(ip).trim().toLowerCase();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  // remove zona IPv6 (fe80::1%eth0) e colchetes
  ip = ip.replace(/^\[|\]$/g, "").split("%")[0];
  return ip;
}
function isPlausibleIp(ip) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return ip.split(".").every((n) => Number(n) <= 255);
  }
  return /^[0-9a-f:]+$/.test(ip) && ip.includes(":");
}
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) {
      const first = normalizeIp(String(xff).split(",")[0]);
      if (isPlausibleIp(first)) return first;
    }
  }
  return normalizeIp(req.socket && req.socket.remoteAddress) || "desconhecido";
}
function ipKey(ip) {
  return crypto.createHash("sha256").update(IP_HASH_SALT + "|" + ip).digest("hex");
}
function recordFor(ip, create) {
  const key = ipKey(ip);
  let rec = db.ips[key];
  if (!rec && create) {
    const now = Date.now();
    rec = {
      usedSeconds: 0, bonusSeconds: 0, bonusUsed: false,
      unlocked: false,
      unlockMethod: null,
      createdAt: now,
      updatedAt: now,
      lastCreditAt: 0,
    };
    db.ips[key] = rec;
    saveSoon();
  }
  return rec || null;
}
function statusPayload(rec) {
  const used = rec ? Math.floor(rec.usedSeconds) : 0;
  const unlocked = !!(rec && rec.unlocked);
  const total = FREE_SECONDS + (rec&&rec.bonusSeconds||0);
  const remaining = unlocked ? null : Math.max(0, total - used);
  return {
    ok: true,
    freeSecondsTotal: FREE_SECONDS + (rec&&rec.bonusSeconds||0), bonusUsed: !!(rec&&rec.bonusUsed),
    usedSeconds: used,
    remainingSeconds: remaining,
    blocked: !unlocked && used >= FREE_SECONDS + (rec&&rec.bonusSeconds||0),
    unlocked,
    priceLabel: PRICE_LABEL,
    paymentUrl: PAYMENT_URL,
  };
}

/* ---------------- helpers HTTP ---------------- */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 16 * 1024) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid-json"));
      }
    });
    req.on("error", reject);
  });
}
function codeMatches(given) {
  if (!ADMIN_CODE || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(ADMIN_CODE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Freio simples contra chute de código: 5 tentativas erradas / minuto por IP.
const unlockAttempts = new Map();
function unlockRateLimited(ip) {
  const now = Date.now();
  const arr = (unlockAttempts.get(ip) || []).filter((t) => now - t < 60_000);
  unlockAttempts.set(ip, arr);
  return arr.length >= 5;
}
function noteUnlockFailure(ip) {
  const arr = unlockAttempts.get(ip) || [];
  arr.push(Date.now());
  unlockAttempts.set(ip, arr);
}

/* ---------------- página do jogo + injeção do paywall ---------------- */
let gameHtmlCache = null;
let gameHtmlMtime = 0;
function gameHtmlWithPaywall() {
  const stat = fs.statSync(GAME_HTML);
  if (!gameHtmlCache || stat.mtimeMs !== gameHtmlMtime) {
    let html = fs.readFileSync(GAME_HTML, "utf8");
    if (!html.includes("/paywall-client.js")) {
      const tag = '<script src="/paywall-client.js" defer></script>';
      html = html.includes("</body>")
        ? html.replace("</body>", tag + "\n</body>")
        : html + tag;
    }
    gameHtmlCache = html;
    gameHtmlMtime = stat.mtimeMs;
  }
  return gameHtmlCache;
}

/* ---------------- rotas ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = url.pathname;
  const ip = clientIp(req);

  try {
    if (pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      return sendJson(res, 200, {
        ok: true,
        service: "jogo-oficial-do-claudio-lagosta",
        freeSecondsTotal: FREE_SECONDS + (rec&&rec.bonusSeconds||0), bonusUsed: !!(rec&&rec.bonusUsed),
        adminCodeConfigured: !!ADMIN_CODE,
        uptimeSeconds: Math.floor(process.uptime()),
      });
    }

    if (pathname === "/api/paywall/status" && req.method === "GET") {
      return sendJson(res, 200, statusPayload(recordFor(ip, false)));
    }

    if (pathname === "/api/paywall/heartbeat" && req.method === "POST") {
      await readJsonBody(req).catch(() => ({}));
      const rec = recordFor(ip, true);
      const now = Date.now();
      const limit=FREE_SECONDS+(rec.bonusSeconds||0);
      if (!rec.unlocked && rec.usedSeconds < limit) {
        if (rec.lastCreditAt) {
          const elapsed = (now - rec.lastCreditAt) / 1000;
          const credit = Math.min(Math.max(elapsed, 0), MAX_CREDIT_PER_HEARTBEAT);
          rec.usedSeconds = Math.min(limit, rec.usedSeconds + credit);
        }
        // Primeiro heartbeat só marca a linha de base (não credita retroativo).
        rec.lastCreditAt = now;
        rec.updatedAt = now;
        saveSoon();
      }
      return sendJson(res, 200, statusPayload(rec));
    }

    if (pathname === "/api/paywall/unlock" && req.method === "POST") {
      if (!ADMIN_CODE) {
        return sendJson(res, 503, {
          ok: false,
          error: "Liberação por código não configurada no servidor (ADMIN_CODE).",
        });
      }
      if (unlockRateLimited(ip)) {
        return sendJson(res, 429, {
          ok: false,
          error: "Muitas tentativas. Espera 1 minuto e tenta de novo.",
        });
      }
      const body = await readJsonBody(req).catch(() => ({}));
      if (body && String(body.code||"").trim().toUpperCase() === BONUS_CODE) {
        const rec = recordFor(ip, true);
        if (rec.bonusUsed) return sendJson(res, 400, { ok:false, error:"Código bônus já usado neste aparelho/rede." });
        rec.bonusUsed = true; rec.bonusSeconds = (rec.bonusSeconds||0) + BONUS_SECONDS; rec.lastCreditAt = 0; rec.updatedAt = Date.now(); saveSoon();
        return sendJson(res, 200, statusPayload(rec));
      }
      if (!codeMatches(body && body.code)) {
        noteUnlockFailure(ip);
        return sendJson(res, 401, { ok: false, error: "Código inválido." });
      }
      const rec = recordFor(ip, true);
      rec.unlocked = true;
      rec.unlockMethod = "codigo";
      rec.updatedAt = Date.now();
      saveSoon();
      return sendJson(res, 200, statusPayload(rec));
    }

    /* ----- área do dono (header x-admin-code) ----- */
    if (pathname.startsWith("/api/admin/")) {
      if (!ADMIN_CODE) {
        return sendJson(res, 503, { ok: false, error: "ADMIN_CODE não configurado." });
      }
      if (!codeMatches(req.headers["x-admin-code"])) {
        return sendJson(res, 401, { ok: false, error: "Não autorizado." });
      }
      if (pathname === "/api/admin/stats" && req.method === "GET") {
        const all = Object.values(db.ips);
        return sendJson(res, 200, {
          ok: true,
          totalIps: all.length,
          blocked: all.filter((r) => !r.unlocked && r.usedSeconds >= FREE_SECONDS).length,
          unlocked: all.filter((r) => r.unlocked).length,
        });
      }
      if (pathname === "/api/admin/unlock-ip" && req.method === "POST") {
        const body = await readJsonBody(req).catch(() => ({}));
        const target = normalizeIp(body && body.ip);
        if (!isPlausibleIp(target)) {
          return sendJson(res, 400, { ok: false, error: "IP inválido." });
        }
        const rec = recordFor(target, true);
        rec.unlocked = true;
        rec.unlockMethod = "admin-ip";
        rec.updatedAt = Date.now();
        saveSoon();
        return sendJson(res, 200, { ok: true, unlockedIp: target });
      }
      if (pathname === "/api/admin/reset-ip" && req.method === "POST") {
        const body = await readJsonBody(req).catch(() => ({}));
        const target = normalizeIp(body && body.ip);
        if (!isPlausibleIp(target)) {
          return sendJson(res, 400, { ok: false, error: "IP inválido." });
        }
        delete db.ips[ipKey(target)];
        saveSoon();
        return sendJson(res, 200, { ok: true, resetIp: target });
      }
      return sendJson(res, 404, { ok: false, error: "Rota admin não encontrada." });
    }

    if (pathname === "/paywall-client.js" && (req.method === "GET" || req.method === "HEAD")) {
      const js = fs.readFileSync(CLIENT_JS);
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": js.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(req.method === "HEAD" ? undefined : js);
    }

    if (
      (pathname === "/" || pathname === "/index.html") &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      const html = gameHtmlWithPaywall();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
      });
      return res.end(req.method === "HEAD" ? undefined : html);
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }

    return sendJson(res, 404, { ok: false, error: "Não encontrado." });
  } catch (e) {
    console.error("[server]", req.method, pathname, e && e.message);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: "Erro interno." });
  }
});

server.listen(PORT, HOST, () => {
  console.log(
    `[jogo-claudio-lagosta] ouvindo em http://${HOST}:${PORT} ` +
      `(grátis ${FREE_SECONDS}s por IP, pagamento ${PRICE_LABEL}, ` +
      `admin ${ADMIN_CODE ? "configurado" : "NÃO configurado"})`
  );
});
