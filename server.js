// Claude-Anruf: Claude ruft dich an (oder du rufst Claude an).
// Twilio ConversationRelay (Sprache <-> Text) + KI als Gehirn:
// Claude (Anthropic API, Guthaben nötig) oder gratis über Groq (Free Tier).
// Läuft auf Render (oder jedem anderen Node-Server). Einzige Abhängigkeit: "ws".
'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------- Einstellungen (kommen aus den Environment Variables bei Render) ----------
const env = process.env;
const PORT = env.PORT || 3000;
const ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY || '';
const GROQ_API_KEY = env.GROQ_API_KEY || ''; // Gratis-Alternative: console.groq.com
const TWILIO_ACCOUNT_SID = env.TWILIO_ACCOUNT_SID || '';
const TWILIO_AUTH_TOKEN = env.TWILIO_AUTH_TOKEN || '';
const TWILIO_NUMBER = (env.TWILIO_NUMBER || '').replace(/\s/g, ''); // deine Twilio-Nummer, z. B. +15551234567
const MEINE_NUMMER = (env.MEINE_NUMMER || '').replace(/\s/g, ''); // deine Handynummer, z. B. +4915112345678
// Optional (Spar-Trick): welche Nummer beim Anruf als Absender gesendet wird. Leer = TWILIO_NUMBER.
// Eine in Twilio verifizierte deutsche Nummer kann Anrufe auf deutsche Handys deutlich billiger machen.
const ABSENDER = (env.ABSENDER || '').replace(/\s/g, '');
const GEHEIMWORT = env.GEHEIMWORT || ''; // schützt deinen Anruf-Link
const NAME = env.NAME || 'Luca';
// Welche KI? Automatisch: Claude, wenn ANTHROPIC_API_KEY gesetzt ist, sonst Groq. Mit KI=claude oder KI=groq erzwingen.
const KI = (env.KI || (ANTHROPIC_API_KEY ? 'claude' : GROQ_API_KEY ? 'groq' : 'claude')).toLowerCase() === 'groq' ? 'groq' : 'claude';
const MODEL = env.MODEL || (KI === 'groq' ? 'openai/gpt-oss-120b' : 'claude-haiku-5-5');
const KI_NAME = env.KI_NAME || (KI === 'claude' ? 'Claude' : 'dein KI-Assistent');
const MAX_VERLAUF = 24; // so viele letzte Nachrichten bekommt die KI mit (spart Tokens und Gratis-Limit)
const VOICE = env.VOICE || ''; // optional: ElevenLabs-Stimmen-ID, leer = deutsche Standardstimme
const MAX_MINUTEN = Number(env.MAX_MINUTEN || 30); // Sicherheitslimit pro Anruf
const ALLE_ANRUFER = (env.ALLE_ANRUFER || '').toLowerCase() === 'ja';
// Nur für Tests überschreibbar:
const ANTHROPIC_URL = env.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages';
const GROQ_URL = env.GROQ_URL || 'https://api.groq.com/openai/v1/chat/completions';
const TWILIO_API = env.TWILIO_API || 'https://api.twilio.com';

// ---------- Kleine Helfer ----------
const log = (...a) => console.log(new Date().toISOString(), ...a);

function xml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
const html = xml;

function gleich(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function basisUrl(req) {
  const u = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `https://${req.headers.host}`;
  return u.replace(/\/+$/, '');
}

function leseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 100_000) {
        reject(new Error('Body zu groß'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function antwort(res, status, typ, inhalt) {
  res.writeHead(status, { 'Content-Type': `${typ}; charset=utf-8`, 'Cache-Control': 'no-store' });
  res.end(inhalt);
}

// ---------- Einmal-Tickets: nur Twilio-Anrufe, die wir selbst gestartet/erlaubt haben, dürfen den WebSocket nutzen ----------
const tickets = new Map();
function neuesTicket(daten) {
  const t = crypto.randomBytes(18).toString('hex');
  tickets.set(t, { ...daten, ablauf: Date.now() + 5 * 60 * 1000 });
  return t;
}
function ticketEinloesen(t) {
  const d = t && tickets.get(t);
  if (t) tickets.delete(t);
  if (!d || d.ablauf < Date.now()) return null;
  return d;
}
setInterval(() => {
  const jetzt = Date.now();
  for (const [t, d] of tickets) if (d.ablauf < jetzt) tickets.delete(t);
}, 60_000).unref();

// ---------- Twilio: Signatur prüfen (damit nur Twilio unseren Webhook nutzen kann) ----------
function twilioSignaturOk(req, params) {
  const sig = req.headers['x-twilio-signature'];
  if (!sig || !TWILIO_AUTH_TOKEN) return false;
  const url = basisUrl(req) + req.url;
  const daten = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  const erwartet = crypto.createHmac('sha1', TWILIO_AUTH_TOKEN).update(Buffer.from(daten, 'utf8')).digest('base64');
  return gleich(sig, erwartet);
}

// ---------- TwiML für ConversationRelay ----------
function begruessung(mitFrage) {
  return `Hallo ${NAME}, hier ist ${KI_NAME}.` + (mitFrage ? ' Worum geht es?' : '');
}

function relayTwiml(basis, ticket, gruss) {
  const attrs = {
    url: `${basis.replace(/^http/, 'ws')}/ws?t=${ticket}`,
    language: 'de-DE',
    ttsProvider: 'ElevenLabs',
    transcriptionProvider: 'Deepgram',
    welcomeGreeting: gruss,
  };
  if (VOICE) attrs.voice = VOICE;
  const a = Object.entries(attrs)
    .map(([k, v]) => `${k}="${xml(v)}"`)
    .join(' ');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${a} /></Connect></Response>`;
}

// ---------- Twilio: ausgehenden Anruf starten ----------
const FEHLER_TIPPS = {
  20003: 'TWILIO_ACCOUNT_SID oder TWILIO_AUTH_TOKEN ist falsch.',
  21210: 'Die Absender-Nummer (TWILIO_NUMBER bzw. ABSENDER) gehört nicht zu deinem Twilio-Konto oder ist nicht verifiziert.',
  21212: 'TWILIO_NUMBER ist ungültig. Format: +15551234567',
  21211: 'MEINE_NUMMER ist ungültig. Format: +4915112345678',
  21215: 'Anrufe nach Deutschland sind gesperrt: Twilio Console > Voice > Settings > Geo permissions > Germany anhaken.',
  13227: 'Anrufe nach Deutschland sind gesperrt: Twilio Console > Voice > Settings > Geo permissions > Germany anhaken.',
  21219: 'Testkonto: Deine Nummer ist nicht verifiziert. In der Twilio Console unter Verified Caller IDs hinzufügen.',
};

async function rufeAn(basis, auftrag) {
  const ticket = neuesTicket({ auftrag, richtung: 'raus' });
  const body = new URLSearchParams({
    To: MEINE_NUMMER,
    From: ABSENDER || TWILIO_NUMBER,
    Twiml: relayTwiml(basis, ticket, begruessung(!auftrag)),
    TimeLimit: String(Math.max(1, MAX_MINUTEN) * 60),
  });
  const res = await fetch(`${TWILIO_API}/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const daten = await res.json().catch(() => ({}));
  if (!res.ok) {
    const tipp = FEHLER_TIPPS[daten.code] ? ` Tipp: ${FEHLER_TIPPS[daten.code]}` : '';
    throw new Error(`Twilio-Fehler ${daten.code || res.status}: ${daten.message || 'unbekannt'}.${tipp}`);
  }
  log('Anruf gestartet', daten.sid, auftrag ? `Auftrag: ${auftrag.slice(0, 80)}` : '(ohne Auftrag)');
  return daten.sid;
}

// ---------- KI: Antwort streamen ----------
function apiFehler(wer, status, text) {
  const e = new Error(`${wer} ${status}: ${String(text).slice(0, 300)}`);
  e.status = status;
  return e;
}

// Liest einen Server-Sent-Events-Stream und liefert jedes "data:"-JSON einzeln.
async function* sseDaten(res) {
  const decoder = new TextDecoder();
  let puffer = '';
  for await (const stueck of res.body) {
    puffer += decoder.decode(stueck, { stream: true });
    let i;
    while ((i = puffer.indexOf('\n')) >= 0) {
      const zeile = puffer.slice(0, i).trim();
      puffer = puffer.slice(i + 1);
      if (!zeile.startsWith('data:')) continue;
      const daten = zeile.slice(5).trim();
      if (daten === '[DONE]') return;
      try {
        yield JSON.parse(daten);
      } catch {
        /* unvollständige Zeile ignorieren */
      }
    }
  }
}

async function* claudeStream(messages, system, signal) {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal,
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 500, system, messages, stream: true }),
  });
  if (!res.ok) throw apiFehler('Claude-API', res.status, await res.text().catch(() => ''));
  for await (const ev of sseDaten(res)) {
    if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') yield ev.delta.text;
    else if (ev.type === 'error') throw apiFehler('Claude-API', 'Stream', (ev.error && ev.error.message) || 'Fehler');
  }
}

// Groq (gratis) spricht das OpenAI-Format.
async function* groqStream(messages, system, signal) {
  const body = {
    model: MODEL,
    stream: true,
    max_completion_tokens: 800,
    messages: [{ role: 'system', content: system }, ...messages],
  };
  if (/gpt-oss/.test(MODEL)) {
    body.reasoning_effort = 'low'; // schneller antworten
    body.include_reasoning = false; // Denkschritte nicht mitschicken
  }
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw apiFehler('Groq-API', res.status, await res.text().catch(() => ''));
  for await (const ev of sseDaten(res)) {
    if (ev.error) throw apiFehler('Groq-API', 'Stream', ev.error.message || 'Fehler');
    const text = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
    if (text) yield text;
  }
}

function kiStream(messages, system, signal) {
  return KI === 'groq' ? groqStream(messages, system, signal) : claudeStream(messages, system, signal);
}

// Nur die letzten Nachrichten mitschicken; der Verlauf muss mit "user" anfangen.
function kurzerVerlauf(verlauf) {
  const v = verlauf.slice(-MAX_VERLAUF).map((m) => ({ ...m }));
  while (v.length > 1 && v[0].role !== 'user') v.shift();
  return v;
}

function systemPrompt(auftrag) {
  const datum = new Date().toLocaleDateString('de-DE', {
    timeZone: 'Europe/Berlin',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const wer = KI === 'claude' ? 'Claude, eine KI von Anthropic,' : 'ein KI-Assistent';
  let p = `Du bist ${wer} und telefonierst gerade mit ${NAME}. Alles, was du schreibst, wird ihm am Telefon vorgelesen. Heute ist ${datum}.

So sprichst du:
- Deutsch, locker, freundlich und direkt, wie ein Kumpel, der sich auskennt.
- Kurz: meistens ein bis drei Sätze. Lange Erklärungen teilst du in kleine Häppchen.
- Kein Markdown, keine Listen, keine Emojis, keine Sternchen oder Sonderzeichen.
- Links, Codes und lange Zahlen liest du nur vor, wenn ${NAME} das will, dann langsam und in kleinen Gruppen.

Wenn du erklärst, wie man etwas macht:
- Immer nur ein Schritt auf einmal. Danach fragst du kurz, ob es geklappt hat, und wartest auf die Antwort.
- Wenn etwas nicht klappt, fragst du, was er gerade sieht, und schlägst eine einfache Lösung oder einen schnellen Workaround vor.

Die Spracherkennung verhört sich manchmal. Wenn etwas komisch klingt, frag kurz nach, statt zu raten.
Während des Anrufs kannst du nichts im Internet nachschauen. Wenn du dir bei etwas nicht sicher bist, sag das ehrlich.
Wenn ${NAME} sich verabschiedet, verabschiede dich kurz. Auflegen tut er selbst.`;
  if (auftrag) {
    p += `

Grund für diesen Anruf (das hat ${NAME} vorher eingetippt): ${auftrag}
Du hast ihn schon mit "${begruessung(false)}" begrüßt. Sag jetzt in einem Satz, worum es geht, und fang mit dem ersten Schritt an.`;
  }
  return p;
}

// ---------- Ein Telefonat ----------
function neueSitzung(ws, ticket) {
  const s = { ws, auftrag: ticket.auftrag || '', richtung: ticket.richtung, verlauf: [], aktuell: null, callSid: '' };
  // Die Begrüßung (welcomeGreeting) spricht Twilio selbst. Wir tragen sie in den Verlauf ein.
  merke(s, 'user', `(${NAME} hat den Anruf angenommen.)`);
  if (!s.auftrag) merke(s, 'assistant', begruessung(true));
  return s;
}

// Hängt Text an den Verlauf an. Gleiche Rollen hintereinander werden zusammengeführt,
// damit der Verlauf immer abwechselnd user/assistant ist (sonst meckert die API).
function merke(s, rolle, text) {
  text = String(text || '').trim() || '…';
  const letzte = s.verlauf[s.verlauf.length - 1];
  if (letzte && letzte.role === rolle) letzte.content += ' ' + text;
  else s.verlauf.push({ role: rolle, content: text });
}

function sende(s, nachricht) {
  if (s.ws.readyState === 1) s.ws.send(JSON.stringify(nachricht));
}

// Bricht die laufende Antwort ab und merkt sich, was davon tatsächlich gesagt wurde.
function stoppe(s, gesagt) {
  const lauf = s.aktuell;
  if (!lauf) return;
  s.aktuell = null;
  lauf.controller.abort();
  merke(s, 'assistant', gesagt !== undefined ? gesagt : lauf.text);
}

async function antworte(s) {
  stoppe(s);
  const lauf = { controller: new AbortController(), text: '' };
  s.aktuell = lauf;
  try {
    const verlauf = kurzerVerlauf(s.verlauf);
    for await (const stueck of kiStream(verlauf, systemPrompt(s.auftrag), lauf.controller.signal)) {
      if (s.aktuell !== lauf) return;
      const sauber = stueck.replace(/[*#_`~|>]/g, '');
      lauf.text += sauber;
      if (sauber) sende(s, { type: 'text', token: sauber, last: false });
    }
    if (s.aktuell !== lauf) return;
    if (!lauf.text.trim()) throw new Error('Leere Antwort von Claude');
    sende(s, { type: 'text', token: '', last: true });
    s.aktuell = null;
    merke(s, 'assistant', lauf.text);
    log(`[${s.callSid}] KI:`, lauf.text.slice(0, 200));
  } catch (e) {
    if (s.aktuell !== lauf) return; // absichtlich abgebrochen (Unterbrechung)
    log(`[${s.callSid}] Fehler:`, e.message);
    const sorry =
      e.status === 429
        ? 'Sorry, das Gratis-Limit ist gerade erreicht. Warte eine Minute und sag es dann nochmal.'
        : 'Sorry, da hat bei mir gerade etwas nicht geklappt. Sag es bitte nochmal.';
    sende(s, { type: 'text', token: (lauf.text ? ' ' : '') + sorry, last: true });
    s.aktuell = null;
    merke(s, 'assistant', lauf.text + ' ' + sorry);
  }
}

function verarbeite(s, m) {
  switch (m.type) {
    case 'setup':
      s.callSid = m.callSid || '';
      log(`[${s.callSid}] Verbunden (${s.richtung === 'raus' ? 'Claude ruft an' : 'eingehender Anruf'})`);
      if (s.auftrag) antworte(s); // Claude legt direkt mit dem Thema los
      break;
    case 'prompt': {
      const text = (m.voicePrompt || '').trim();
      if (!text) return;
      log(`[${s.callSid}] ${NAME}:`, text.slice(0, 200));
      stoppe(s);
      merke(s, 'user', text);
      antworte(s);
      break;
    }
    case 'interrupt': {
      const gesagt = (m.utteranceUntilInterrupt || '').trim();
      const notiz = gesagt ? `${gesagt} … (von ${NAME} unterbrochen)` : `(von ${NAME} unterbrochen)`;
      if (s.aktuell) {
        stoppe(s, notiz);
      } else {
        const letzte = s.verlauf[s.verlauf.length - 1];
        if (letzte && letzte.role === 'assistant') letzte.content = notiz;
      }
      break;
    }
    case 'dtmf':
      break;
    case 'error':
      log(`[${s.callSid}] Twilio meldet Fehler:`, m.description);
      break;
    default:
      break;
  }
}

// ---------- Webseiten ----------
function seite(titel, inhalt) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(titel)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:24px 18px;background:#f6f5f2;color:#1f1e1c;line-height:1.45}
h1{font-size:1.5rem;margin:0 0 16px}
textarea{width:100%;box-sizing:border-box;min-height:120px;font:inherit;padding:12px;border:1px solid #cfccc4;border-radius:12px;background:#fff}
button{width:100%;margin-top:14px;padding:16px;font:inherit;font-weight:600;font-size:1.1rem;border:0;border-radius:12px;background:#c96442;color:#fff}
.box{background:#fff;border:1px solid #e3e0d8;border-radius:12px;padding:14px 16px;margin-top:16px}
.ok{color:#2f7a3e}.nein{color:#b3261e}small{color:#6b6862}
</style></head><body>${inhalt}</body></html>`;
}

function checkliste() {
  const punkte = [
    KI === 'groq' ? ['GROQ_API_KEY', !!GROQ_API_KEY] : ['ANTHROPIC_API_KEY', !!ANTHROPIC_API_KEY],
    ['TWILIO_ACCOUNT_SID', !!TWILIO_ACCOUNT_SID],
    ['TWILIO_AUTH_TOKEN', !!TWILIO_AUTH_TOKEN],
    ['TWILIO_NUMBER', /^\+\d{6,15}$/.test(TWILIO_NUMBER)],
    ['MEINE_NUMMER', /^\+\d{6,15}$/.test(MEINE_NUMMER)],
  ];
  return punkte
    .map(([n, ok]) => `<div class="${ok ? 'ok' : 'nein'}">${ok ? '✔' : '✘'} ${n}${ok ? '' : ' fehlt oder falsches Format'}</div>`)
    .join('');
}

function formular(key, hinweis) {
  return seite(
    'Claude anrufen',
    `<h1>${html(KI_NAME === 'Claude' ? 'Claude' : 'Deine KI')} ruft dich an</h1>
${hinweis || ''}
<form method="post" action="/anrufen?key=${encodeURIComponent(key)}">
<label for="a">Worum soll es gehen? <small>(optional)</small></label>
<textarea id="a" name="auftrag" placeholder="z. B. Erklär mir Schritt für Schritt, wie ich meinen Drucker mit dem WLAN verbinde."></textarea>
<button type="submit">Jetzt anrufen</button>
</form>
<div class="box"><small>Einstellungen:</small>${checkliste()}<small>KI: ${KI === 'groq' ? 'Groq (gratis)' : 'Claude'} · Modell: ${html(MODEL)}</small></div>`
  );
}

// ---------- HTTP-Server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/' || url.pathname === '/health') {
      return antwort(res, 200, 'text/plain', 'Claude-Anruf läuft.');
    }

    // Anruf-Seite: /anrufen?key=GEHEIMWORT
    if (url.pathname === '/anrufen') {
      if (!GEHEIMWORT) return antwort(res, 500, 'text/plain', 'GEHEIMWORT ist bei Render nicht gesetzt.');
      const key = url.searchParams.get('key') || '';
      if (!gleich(key, GEHEIMWORT)) return antwort(res, 403, 'text/plain', 'Falsches oder fehlendes Geheimwort.');

      let auftrag = null;
      if (req.method === 'POST') {
        auftrag = new URLSearchParams(await leseBody(req)).get('auftrag') || '';
      } else if (url.searchParams.get('los') === '1') {
        auftrag = url.searchParams.get('auftrag') || '';
      }
      if (auftrag === null) return antwort(res, 200, 'text/html', formular(key));

      auftrag = auftrag.trim().slice(0, 2000);
      try {
        await rufeAn(basisUrl(req), auftrag);
        return antwort(
          res,
          200,
          'text/html',
          formular(key, `<div class="box ok"><b>Dein Telefon klingelt gleich.</b><br><small>Geh ran, ${html(KI_NAME)} meldet sich.</small></div>`)
        );
      } catch (e) {
        log('Anruf fehlgeschlagen:', e.message);
        return antwort(res, 502, 'text/html', formular(key, `<div class="box nein"><b>Hat nicht geklappt.</b><br>${html(e.message)}</div>`));
      }
    }

    // Eingehende Anrufe: Twilio-Nummer > "A call comes in" > Webhook POST auf /twiml
    if (url.pathname === '/twiml') {
      // Bei POST stecken die Daten im Body (Twilio-Standard), bei GET in der URL selbst.
      const bodyParams = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(await leseBody(req))) : {};
      const params = req.method === 'POST' ? bodyParams : Object.fromEntries(url.searchParams);
      if (!twilioSignaturOk(req, bodyParams)) {
        log('Abgelehnt: /twiml ohne gültige Twilio-Signatur');
        return antwort(res, 403, 'text/plain', 'Nur für Twilio.');
      }
      const von = (params.From || '').replace(/\s/g, '');
      if (!ALLE_ANRUFER && von !== MEINE_NUMMER) {
        log('Fremder Anrufer abgelehnt:', von.slice(0, 6) + '…');
        return antwort(res, 200, 'text/xml', '<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>');
      }
      const ticket = neuesTicket({ auftrag: '', richtung: 'rein' });
      return antwort(res, 200, 'text/xml', relayTwiml(basisUrl(req), ticket, begruessung(true)));
    }

    antwort(res, 404, 'text/plain', 'Nicht gefunden.');
  } catch (e) {
    log('Serverfehler:', e.message);
    if (!res.headersSent) antwort(res, 500, 'text/plain', 'Serverfehler.');
  }
});

// ---------- WebSocket für ConversationRelay ----------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const ticket = url.pathname === '/ws' ? ticketEinloesen(url.searchParams.get('t')) : null;
  if (!ticket) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const s = neueSitzung(ws, ticket);
    const ping = setInterval(() => ws.readyState === 1 && ws.ping(), 25_000);
    ws.on('message', (daten) => {
      let m;
      try {
        m = JSON.parse(daten);
      } catch {
        return;
      }
      verarbeite(s, m);
    });
    ws.on('close', () => {
      clearInterval(ping);
      stoppe(s);
      log(`[${s.callSid}] Aufgelegt`);
    });
    ws.on('error', (e) => log(`[${s.callSid}] WebSocket-Fehler:`, e.message));
  });
});

server.listen(PORT, () => log(`Claude-Anruf läuft auf Port ${PORT} (KI: ${KI}, Modell: ${MODEL})`));
