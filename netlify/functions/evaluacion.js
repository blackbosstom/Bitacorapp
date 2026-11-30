/**
 * evaluacion — Backend IDPS (service account).
 *
 * Única vía por la que un estudiante (sin login) accede al test IDPS y envía sus
 * respuestas. Valida N° de tarjeta + PIN contra tc_tarjetas, calcula los puntajes
 * del lado del servidor y guarda UNA respuesta por estudiante por medición, con una
 * credencial de servicio (Firestore admin). Así nadie puede falsear puntajes ni
 * responder dos veces, ni ver datos ajenos.
 *
 * POST /api/evaluacion
 * Body: { tenant, action:'iniciar'|'enviar', numero, pin, medicionId?, respuestas? }
 *
 * 200 iniciar: { ok:true, nombre, curso?, ciclo?, medicion?, yaRespondio?, instrumento? }
 * 200 enviar:  { ok:true }
 * 400: { error:'json_invalido' | 'datos_invalidos' }
 * 401: { error:'tarjeta_o_pin' }
 * 409: { error:'ya_respondio' }
 * 429: { error:'demasiadas_solicitudes' }
 * 500: { error:'config_servidor' | 'error_servidor', detail }
 */
const crypto = require('crypto');

/* ════════════════════════════════════════════════════════════════
   HELPERS PUROS (testeables sin red) — ciclo y puntaje IDPS
   ════════════════════════════════════════════════════════════════ */

/* Mapeo curso → ciclo IDPS. Devuelve 'b34'|'b56'|'b78'|'m12'|'m34' o null
   (null = fuera del rango 3º básico–4º medio, o nombre no reconocido). */
function cicloDeCurso(curso) {
  const s = String(curso || '').toLowerCase();
  const esMedia = /medi/.test(s) || /\b(i{1,3}|iv)\b/.test(s);
  const mRom = s.match(/\b(iv|iii|ii|i)\b/);
  const mNum = s.match(/(\d+)\s*°?/);
  let g = null;
  if (esMedia && mRom) g = { i: 1, ii: 2, iii: 3, iv: 4 }[mRom[1]];
  else if (mNum) g = parseInt(mNum[1], 10);
  if (esMedia) {
    if (g === 1 || g === 2) return 'm12';
    if (g === 3 || g === 4) return 'm34';
    return null;
  }
  if (g >= 3 && g <= 4) return 'b34';
  if (g >= 5 && g <= 6) return 'b56';
  if (g >= 7 && g <= 8) return 'b78';
  return null;
}

/* Puntaje 0–100 por dimensión. items:[{id,dim,inverso}], respuestas:{id:1..4}.
   Recodifica ítems inversos (v' = 5 - v en escala 1..4), promedia por dimensión y
   reescala a 0–100. global = promedio de las dimensiones respondidas. */
function calcularPuntajes(items, respuestas) {
  const porDim = {};
  for (const it of items) {
    const raw = Number(respuestas[it.id]);
    if (!(raw >= 1 && raw <= 4)) continue;
    const v = it.inverso ? (5 - raw) : raw;
    (porDim[it.dim] = porDim[it.dim] || { sum: 0, n: 0 });
    porDim[it.dim].sum += v; porDim[it.dim].n++;
  }
  const dimensiones = {};
  let gsum = 0, gn = 0;
  for (const dim in porDim) {
    const { sum, n } = porDim[dim];
    const s = Math.round(((sum / n) - 1) / 3 * 100);
    dimensiones[dim] = s; gsum += s; gn++;
  }
  return { dimensiones, global: gn ? Math.round(gsum / gn) : 0 };
}

/* ════════════════════════════════════════════════════════════════
   PLOMERÍA SA / REST (mismo patrón que tc-tienda.js)
   ════════════════════════════════════════════════════════════════ */
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

/* Rate limiting anti fuerza bruta del PIN: máx 12 intentos por IP / 10 min. */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 12;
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

/* ── Firestore value helpers ── */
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
  return null;
}
function fromDoc(d) { const o = {}; const f = (d && d.fields) || {}; for (const k in f) o[k] = fromVal(f[k]); return o; }

/* ── OAuth2 token desde la service account (JWT RS256), cacheado ── */
let _tokenCache = { token: null, exp: 0 };
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }
async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (_tokenCache.token && _tokenCache.exp - 60 > now) return _tokenCache.token;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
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

function _parseJson(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }

/* ════════════════════════════════════════════════════════════════
   HANDLER
   ════════════════════════════════════════════════════════════════ */
exports.cicloDeCurso = cicloDeCurso;
exports.calcularPuntajes = calcularPuntajes;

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
  const numero = String(body.numero || '').replace(/\D/g, '');
  const pin = String(body.pin || '').replace(/\D/g, '');
  if (!tenant || !/^\d{8}$/.test(numero) || !/^\d{4}$/.test(pin) || (action !== 'iniciar' && action !== 'enviar')) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };
  }

  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!rawSa) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'falta FIREBASE_SERVICE_ACCOUNT' }) };
  let sa;
  try { sa = JSON.parse(rawSa); }
  catch { return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'json_invalido en FIREBASE_SERVICE_ACCOUNT' }) }; }
  if (sa.private_key) sa.private_key = String(sa.private_key).replace(/\\n/g, '\n');
  const projectId = sa.project_id || process.env.FIREBASE_PROJECT_ID;
  if (!sa.client_email || !sa.private_key || !projectId) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'faltan campos client_email/private_key/project_id' }) };
  }

  const docPrefix = `projects/${projectId}/databases/(default)/documents`;
  const base = `https://firestore.googleapis.com/v1/${docPrefix}`;
  const parent = `${base}/tenants/${tenant}`;
  const resParent = `${docPrefix}/tenants/${tenant}`;

  try {
    const token = await getAccessToken(sa);
    const authH = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };

    /* 1) Tarjeta por número → valida PIN. */
    async function buscarTarjeta() {
      const q = { structuredQuery: {
        from: [{ collectionId: 'tc_tarjetas' }],
        where: { fieldFilter: { field: { fieldPath: 'numero' }, op: 'EQUAL', value: { stringValue: numero } } },
        limit: 1,
      } };
      const r = await fetch(`${parent}:runQuery`, { method: 'POST', headers: authH, body: JSON.stringify(q), signal: AbortSignal.timeout(8000) });
      const arr = await r.json();
      if (!r.ok) throw new Error('query:' + JSON.stringify(arr).slice(0, 200));
      const row = Array.isArray(arr) ? arr.find(x => x.document) : null;
      if (!row) return null;
      return { name: row.document.name, data: fromDoc(row.document) };
    }
    const card = await buscarTarjeta();
    if (!card || String(card.data.pin) !== pin) {
      return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'tarjeta_o_pin' }) };
    }
    const nombre = card.data.nombre || '';
    const curso = card.data.curso || '';
    const ciclo = cicloDeCurso(curso);

    /* 2) Medición abierta (la más reciente dentro de fechas). */
    async function medicionAbierta() {
      const q = { structuredQuery: {
        from: [{ collectionId: 'evaluacion_mediciones' }],
        where: { fieldFilter: { field: { fieldPath: 'estado' }, op: 'EQUAL', value: { stringValue: 'abierta' } } },
        limit: 20,
      } };
      const r = await fetch(`${parent}:runQuery`, { method: 'POST', headers: authH, body: JSON.stringify(q), signal: AbortSignal.timeout(8000) });
      const arr = await r.json();
      if (!r.ok) return null;
      const hoy = new Date().toISOString().slice(0, 10);
      const lista = (Array.isArray(arr) ? arr : []).filter(x => x.document).map(x => ({ id: x.document.name.split('/').pop(), data: fromDoc(x.document) }))
        .filter(m => (!m.data.desde || m.data.desde <= hoy) && (!m.data.hasta || m.data.hasta >= hoy))
        .sort((a, b) => (Number(b.data.ts || 0) - Number(a.data.ts || 0)));
      return lista[0] || null;
    }

    /* 3) Instrumento vigente del ciclo. */
    async function leerInstrumento(cic) {
      const r = await fetch(`${parent}/evaluacion_instrumentos/${encodeURIComponent(cic)}`, { headers: authH, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return null;
      const d = fromDoc(await r.json());
      const data = _parseJson(d.dataJson, null);
      if (!data || !Array.isArray(data.items)) return null;
      return data; // { dimensiones:[...], items:[{id,dim,texto,inverso,orden}] }
    }

    const med = await medicionAbierta();

    if (action === 'iniciar') {
      if (!med) return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, nombre, curso, ciclo, medicion: null, motivo: 'sin_medicion' }) };
      if (!ciclo) return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, nombre, curso, ciclo: null, medicion: { id: med.id, nombre: med.data.nombre || '' }, motivo: 'ciclo_nulo', instrumento: null }) };
      const ciclos = _parseJson(med.data.ciclosJson, []);
      if (Array.isArray(ciclos) && ciclos.length && !ciclos.includes(ciclo)) {
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, nombre, curso, ciclo, medicion: { id: med.id, nombre: med.data.nombre || '' }, motivo: 'ciclo_no_incluido', instrumento: null }) };
      }
      const inst = await leerInstrumento(ciclo);
      if (!inst) return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, nombre, curso, ciclo, medicion: { id: med.id, nombre: med.data.nombre || '' }, motivo: 'sin_instrumento', instrumento: null }) };
      const rid = `${med.id}__${numero}`;
      const rr = await fetch(`${parent}/evaluacion_respuestas/${encodeURIComponent(rid)}`, { headers: authH, signal: AbortSignal.timeout(8000) });
      const yaRespondio = rr.ok;
      /* `inverso` se envía solo para ajustar el emoji en el cliente; el puntaje
         se calcula igual en el servidor (no se confía en el cliente). */
      const pub = {
        dimensiones: inst.dimensiones || [],
        items: (inst.items || []).map(it => ({ id: it.id, dim: it.dim, texto: it.texto, orden: it.orden, inverso: !!it.inverso })),
      };
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, nombre, curso, ciclo, medicion: { id: med.id, nombre: med.data.nombre || '' }, yaRespondio, instrumento: pub }) };
    }

    /* action === 'enviar' */
    if (!med) return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'sin_medicion' }) };
    if (String(body.medicionId || '') !== med.id) return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'medicion_cambiada' }) };
    if (!ciclo) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'ciclo_nulo' }) };
    const inst = await leerInstrumento(ciclo);
    if (!inst) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'sin_instrumento' }) };

    const respuestas = (body.respuestas && typeof body.respuestas === 'object') ? body.respuestas : {};
    const detalle = [];
    const limpio = {};
    for (const it of inst.items) {
      const raw = Number(respuestas[it.id]);
      const valor = (raw >= 1 && raw <= 4) ? raw : null;
      limpio[it.id] = valor;
      detalle.push({ id: it.id, dim: it.dim, texto: it.texto, inverso: !!it.inverso, valor });
    }
    const { dimensiones, global } = calcularPuntajes(inst.items, limpio);

    const rid = `${med.id}__${numero}`;
    /* Pre-chequeo: ¿ya respondió? */
    const prev = await fetch(`${parent}/evaluacion_respuestas/${encodeURIComponent(rid)}`, { headers: authH, signal: AbortSignal.timeout(8000) });
    if (prev.ok) return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'ya_respondio' }) };

    const writes = [{
      update: Object.assign({ name: `${resParent}/evaluacion_respuestas/${rid}` }, toDoc({
        medicionId: med.id,
        numero: numero,
        nombre: nombre,
        curso: curso,
        ciclo: ciclo,
        respuestasJson: JSON.stringify(limpio),
        detalleJson: JSON.stringify(detalle),
        dimensionesJson: JSON.stringify(dimensiones),
        global: global,
        ts: Date.now(),
      })),
      currentDocument: { exists: false },
    }];
    const rc = await fetch(`${base}:commit`, { method: 'POST', headers: authH, body: JSON.stringify({ writes }), signal: AbortSignal.timeout(8000) });
    if (!rc.ok) {
      const errTxt = await rc.text();
      if (/exist|FAILED_PRECONDITION/i.test(errTxt)) return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'ya_respondio' }) };
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'error_servidor', detail: ('commit:' + errTxt.slice(0, 220)) }) };
    }
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
  } catch (e) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'error_servidor', detail: String(e.message || e).slice(0, 200) }) };
  }
};
