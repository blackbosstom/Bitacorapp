/**
 * transcripcion-pagada — Backend del nivel pagado de transcripción (diarización AssemblyAI).
 *
 * Solo para usuarios autenticados de un colegio (verifica el ID token de Firebase). Controla
 * un saldo mensual de minutos por colegio y un tope por grabación; manda el audio a AssemblyAI
 * con separación de hablantes (speaker_labels), y BORRA el audio de Storage tras transcribir.
 *
 * POST /api/transcripcion-pagada
 * Body: { action:'submit'|'estado', tenant, idToken, ... }
 *
 * 200 submit: { ok:true, transcriptId } | { ok:false, error:'sin_saldo' }
 * 200 estado: { ok:true, status:'processing' } | { ok:true, status:'done', utterances, saldoRestante } | { ok:true, status:'error' }
 * 400: { error:'json_invalido' | 'datos_invalidos' | 'excede_tope' }
 * 401: { error:'token_invalido' }  403: { error:'no_miembro' }
 * 429: { error:'demasiadas_solicitudes' }  502: { error:'proveedor' }
 * 500: { error:'config_servidor' | 'error_servidor', detail }
 */
const crypto = require('crypto');

/* ════════════════════════════════════════════════════════════════
   HELPERS PUROS (testeables sin red)
   ════════════════════════════════════════════════════════════════ */

/* Minutos a cobrar desde la duración (segundos) del audio: se redondea hacia arriba. */
function minutosDeDuracion(seg) {
  var s = Number(seg); if (!(s > 0)) return 0;
  return Math.ceil(s / 60);
}

/* Valida los claims de un ID token de Firebase ya decodificado (sin verificar firma). */
function claimsValidos(payload, projectId) {
  if (!payload || typeof payload !== 'object') return false;
  var now = Math.floor(Date.now() / 1000);
  return payload.aud === projectId
    && payload.iss === 'https://securetoken.google.com/' + projectId
    && typeof payload.exp === 'number' && payload.exp > now
    && typeof payload.iat === 'number' && payload.iat <= now + 300
    && !!payload.email;
}

/* Saldo de minutos restante del mes a partir de la config del tenant y el uso registrado. */
function saldoRestante(minutosMes, minutosUsados) {
  var cap = Number(minutosMes) || 0, usado = Number(minutosUsados) || 0;
  return Math.max(0, cap - usado);
}

/* ════════════════════════════════════════════════════════════════
   VERIFICACIÓN DEL ID TOKEN DE FIREBASE (RS256 vs certs de Google)
   ════════════════════════════════════════════════════════════════ */
let _certsCache = { certs: null, exp: 0 };
async function _googleCerts() {
  var now = Date.now();
  if (_certsCache.certs && _certsCache.exp > now) return _certsCache.certs;
  var r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com', { signal: AbortSignal.timeout(8000) });
  var j = await r.json();
  var maxAge = 3600;
  try { var cc = (r.headers.get('cache-control') || '').match(/max-age=(\d+)/); if (cc) maxAge = parseInt(cc[1], 10); } catch (e) {}
  _certsCache = { certs: j, exp: now + maxAge * 1000 };
  return j;
}
function _b64urlJson(s) { return JSON.parse(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); }

/* Verifica un ID token de Firebase. Devuelve el payload (claims) o lanza error. */
async function verificarIdToken(idToken, projectId) {
  var parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('token_malformado');
  var header, payload;
  try { header = _b64urlJson(parts[0]); payload = _b64urlJson(parts[1]); }
  catch (e) { throw new Error('token_malformado'); }
  if (!claimsValidos(payload, projectId)) throw new Error('claims_invalidos');
  var certs = await _googleCerts();
  var pem = certs[header.kid];
  if (!pem) throw new Error('kid_desconocido');
  var v = crypto.createVerify('RSA-SHA256');
  v.update(parts[0] + '.' + parts[1]);
  var sig = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!v.verify(pem, sig)) throw new Error('firma_invalida');
  return payload;
}

/* ════════════════════════════════════════════════════════════════
   PLOMERÍA SA / REST (patrón tc-tienda.js; token con scope cloud-platform
   porque además borramos en Storage)
   ════════════════════════════════════════════════════════════════ */
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 30;
const _rateMap = new Map();
function checkRate(ip) {
  const now = Date.now();
  const e = _rateMap.get(ip) || { count: 0, start: now };
  if (now - e.start > RATE_WINDOW_MS) { e.count = 0; e.start = now; }
  e.count++;
  _rateMap.set(ip, e);
  if (_rateMap.size > 2000) { for (const [k, v] of _rateMap) { if (now - v.start > RATE_WINDOW_MS) _rateMap.delete(k); } }
  return e.count <= RATE_MAX;
}

function toVal(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return { integerValue: String(Math.round(v)) };
  return { stringValue: String(v) };
}
function toDoc(fields) { return { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toVal(v)])) }; }
function fromVal(v) {
  if (!v) return null;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('stringValue' in v) return v.stringValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(fromVal);
  if ('mapValue' in v) { var o = {}; var f = (v.mapValue && v.mapValue.fields) || {}; for (var k in f) o[k] = fromVal(f[k]); return o; }
  return null;
}
function fromDoc(d) { const o = {}; const f = (d && d.fields) || {}; for (const k in f) o[k] = fromVal(f[k]); return o; }

let _tokenCache = { token: null, exp: 0 };
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }
async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (_tokenCache.token && _tokenCache.exp - 60 > now) return _tokenCache.token;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const signingInput = header + '.' + claims;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = b64url(signer.sign(sa.private_key));
  const jwt = signingInput + '.' + signature;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + encodeURIComponent(jwt),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('token:' + (j.error || r.status));
  _tokenCache = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return j.access_token;
}

function _mesKey() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2); }
/* Extrae bucket + objeto (ya URL-encoded) de una download URL de Firebase Storage. */
function _parseStorageUrl(u) {
  var m = String(u || '').match(/\/v0\/b\/([^/]+)\/o\/([^?]+)/);
  if (!m) return null;
  return { bucket: m[1], objEncoded: m[2] };
}

const AAI = 'https://api.assemblyai.com/v2/transcript';

/* ════════════════════════════════════════════════════════════════
   HANDLER
   ════════════════════════════════════════════════════════════════ */
exports.minutosDeDuracion = minutosDeDuracion;
exports.claimsValidos = claimsValidos;
exports.saldoRestante = saldoRestante;
exports.verificarIdToken = verificarIdToken;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'metodo_no_permitido' }) };

  const h = event.headers || {};
  const ip = (h['x-nf-client-connection-ip'] || h['client-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || '').trim();
  if (!checkRate(ip)) return { statusCode: 429, headers: CORS_HEADERS, body: JSON.stringify({ error: 'demasiadas_solicitudes' }) };

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'json_invalido' }) }; }

  const tenant = String(body.tenant || '').toLowerCase().replace(/[^a-z0-9\-]/g, '');
  const action = body.action;
  if (!tenant || (action !== 'submit' && action !== 'estado')) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };
  }

  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!rawSa) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'falta FIREBASE_SERVICE_ACCOUNT' }) };
  let sa;
  try { sa = JSON.parse(rawSa); } catch { return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'json_invalido en FIREBASE_SERVICE_ACCOUNT' }) }; }
  if (sa.private_key) sa.private_key = String(sa.private_key).replace(/\\n/g, '\n');
  const projectId = sa.project_id || process.env.FIREBASE_PROJECT_ID;
  if (!sa.client_email || !sa.private_key || !projectId) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'faltan campos del service account' }) };
  }
  const aaiKey = process.env.ASSEMBLYAI_API_KEY || '';
  if (!aaiKey) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'falta ASSEMBLYAI_API_KEY' }) };

  const docPrefix = `projects/${projectId}/databases/(default)/documents`;
  const base = `https://firestore.googleapis.com/v1/${docPrefix}`;
  const parent = `${base}/tenants/${tenant}`;
  const resParent = `${docPrefix}/tenants/${tenant}`;

  try {
    /* ── Auth: ID token + membresía ── */
    const idToken = String(body.idToken || (h['authorization'] || h['Authorization'] || '').replace(/^Bearer\s+/i, '') || '');
    let claims;
    try { claims = await verificarIdToken(idToken, projectId); }
    catch (e) { return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'token_invalido', detail: String(e.message || e) }) }; }
    const email = String(claims.email || '').toLowerCase();

    const token = await getAccessToken(sa);
    const authH = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };

    const tr = await fetch(parent, { headers: authH, signal: AbortSignal.timeout(8000) });
    if (!tr.ok) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'error_servidor', detail: 'tenant' }) };
    const tData = fromDoc(await tr.json());
    const emails = (tData.usuariosEmails || []).map(e => String(e).toLowerCase());
    if (emails.indexOf(email) < 0) {
      return { statusCode: 403, headers: CORS_HEADERS, body: JSON.stringify({ error: 'no_miembro' }) };
    }
    const cfg = tData.transcripcionPagada || {};
    const minutosMes = Number(cfg.minutosMes || 0);
    const maxMin = Number(cfg.maxMin || 60);
    const mes = _mesKey();

    async function usoMes() {
      const r = await fetch(`${parent}/meta/transcripcion_${mes}`, { headers: authH, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return 0;
      return Number(fromDoc(await r.json()).minutosUsados || 0);
    }

    /* ── submit ── */
    if (action === 'submit') {
      const audioUrl = String(body.audioUrl || '');
      const durSeg = Number(body.durSeg || 0);
      if (!/^https:\/\/firebasestorage\.googleapis\.com\//.test(audioUrl) || !(durSeg > 0)) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };
      }
      if (durSeg > maxMin * 60) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'excede_tope', maxMin }) };
      const usado = await usoMes();
      if (saldoRestante(minutosMes, usado) <= 0) {
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'sin_saldo' }) };
      }
      const rc = await fetch(AAI, {
        method: 'POST',
        headers: { 'authorization': aaiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ audio_url: audioUrl, speaker_labels: true, language_code: 'es' }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await rc.json();
      if (!rc.ok || !j.id) return { statusCode: 502, headers: CORS_HEADERS, body: JSON.stringify({ error: 'proveedor', detail: (j.error || rc.status) }) };
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, transcriptId: j.id }) };
    }

    /* ── estado ── */
    const transcriptId = String(body.transcriptId || '').replace(/[^A-Za-z0-9_\-]/g, '');
    const audioUrl = String(body.audioUrl || '');
    if (!transcriptId) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };

    async function borrarAudio() {
      try {
        const su = _parseStorageUrl(audioUrl); if (!su) return;
        await fetch(`https://firebasestorage.googleapis.com/v0/b/${su.bucket}/o/${su.objEncoded}`, { method: 'DELETE', headers: { 'Authorization': 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
      } catch (e) { /* best-effort */ }
    }

    const rg = await fetch(`${AAI}/${transcriptId}`, { headers: { 'authorization': aaiKey }, signal: AbortSignal.timeout(15000) });
    const d = await rg.json();
    if (!rg.ok) return { statusCode: 502, headers: CORS_HEADERS, body: JSON.stringify({ error: 'proveedor', detail: (d.error || rg.status) }) };

    if (d.status === 'queued' || d.status === 'processing') {
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, status: 'processing' }) };
    }
    if (d.status === 'error') {
      await borrarAudio();
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, status: 'error', detail: String(d.error || '').slice(0, 200) }) };
    }

    /* completed → cobro idempotente + borrar audio */
    const minutos = minutosDeDuracion(d.audio_duration);
    const usadoPrev = await usoMes();
    let cobrado = false;
    const writes = [
      { update: Object.assign({ name: `${resParent}/meta/transcripcion_jobs/${transcriptId}` }, toDoc({ charged: true, mes: mes, minutos: minutos, ts: Date.now() })), currentDocument: { exists: false } },
      { transform: { document: `${resParent}/meta/transcripcion_${mes}`, fieldTransforms: [{ fieldPath: 'minutosUsados', increment: { integerValue: String(minutos) } }] } },
    ];
    const rcommit = await fetch(`${base}:commit`, { method: 'POST', headers: authH, body: JSON.stringify({ writes }), signal: AbortSignal.timeout(8000) });
    if (rcommit.ok) { cobrado = true; }
    else {
      const t = await rcommit.text();
      if (!/exist|FAILED_PRECONDITION/i.test(t)) {
        // error real de commit: no bloquea la entrega del texto, pero lo registramos
        console.warn('[tp commit]', t.slice(0, 180));
      }
    }
    await borrarAudio();
    const usadoFinal = cobrado ? (usadoPrev + minutos) : usadoPrev;
    const utterances = (d.utterances || []).map(u => ({ speaker: u.speaker, text: u.text }));
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, status: 'done', audioDuration: d.audio_duration, minutos: minutos, saldoRestante: saldoRestante(minutosMes, usadoFinal), utterances }) };
  } catch (e) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'error_servidor', detail: String(e.message || e).slice(0, 200) }) };
  }
};
