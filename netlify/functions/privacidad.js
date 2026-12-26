/**
 * privacidad — Backend del Centro de Privacidad (Ley 21.719), con service account.
 *
 * Concentra TODA la lectura/escritura pública de la capa de privacidad, validando
 * el token del apoderado del lado del servidor → sin reglas Firestore públicas nuevas.
 *
 * POST /api/privacidad
 * Body: { tenant, action:'politica'|'estado'|'guardar', token?, propositos? }
 *
 *  - politica: { publicada, politicaTexto, politicaVersion, propositos:[{id,nombre,desc}], contacto }
 *  - estado  (token): { ok, estudianteNombre, apoderadoNombre, anio, vigente:{idProp:bool}, politicaVersion }
 *  - guardar (token, propositos:{idProp:bool}): { ok, vigente:{...} }  (registra un documento con evidencia)
 *
 * 400 datos_invalidos | json_invalido ; 429 demasiadas_solicitudes ; 500 config/error_servidor
 */
const crypto = require('crypto');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

/* Rate limiting: máx 30 solicitudes por IP / 10 min. */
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

/* ── Firestore value helpers (fromVal lee también map/array; toVal escala) ── */
function toVal(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return { integerValue: String(Math.round(v)) };
  return { stringValue: String(v) };
}
function mapBool(obj) {
  const f = {};
  for (const k in obj) f[k] = { booleanValue: !!obj[k] };
  return { mapValue: { fields: f } };
}
function fromVal(v) {
  if (!v) return null;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('stringValue' in v) return v.stringValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) { const o = {}; const f = (v.mapValue && v.mapValue.fields) || {}; for (const k in f) o[k] = fromVal(f[k]); return o; }
  if ('arrayValue' in v) { return ((v.arrayValue && v.arrayValue.values) || []).map(fromVal); }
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
  const token = String(body.token || '').replace(/[^A-Za-z0-9\-]/g, '');
  if (!tenant || (action !== 'politica' && action !== 'estado' && action !== 'guardar' && action !== 'solicitud_derecho')) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };
  }
  if ((action === 'estado' || action === 'guardar' || action === 'solicitud_derecho') && !/^CON-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(token)) {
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
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'config_servidor', detail: 'faltan campos de la service account' }) };
  }

  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  const parent = `${base}/tenants/${tenant}`;

  try {
    const accessToken = await getAccessToken(sa);
    const authH = { 'Authorization': 'Bearer ' + accessToken, 'Content-Type': 'application/json' };

    async function leerDoc() {
      const r = await fetch(parent, { headers: authH, signal: AbortSignal.timeout(8000) });
      if (r.status === 404) return {};
      const j = await r.json();
      if (!r.ok) throw new Error('tenant:' + JSON.stringify(j).slice(0, 200));
      const f = j.fields || {};
      return {
        priv: f.privacidad ? fromVal(f.privacidad) : null,
        nombre: f.nombre ? fromVal(f.nombre) : '',
        logoUrl: f.logoUrl ? fromVal(f.logoUrl) : '',
        colorPrimario: f.colorPrimario ? fromVal(f.colorPrimario) : '',
      };
    }
    async function leerToken() {
      const r = await fetch(`${parent}/privacidad_tokens/${encodeURIComponent(token)}`, { headers: authH, signal: AbortSignal.timeout(8000) });
      if (r.status === 404) return null;
      const j = await r.json();
      if (!r.ok) throw new Error('token:' + JSON.stringify(j).slice(0, 200));
      return fromDoc(j);
    }
    async function vigentePorToken() {
      const q = { structuredQuery: {
        from: [{ collectionId: 'consentimientos' }],
        where: { fieldFilter: { field: { fieldPath: 'token' }, op: 'EQUAL', value: { stringValue: token } } },
        orderBy: [{ field: { fieldPath: 'fecha' }, direction: 'DESCENDING' }],
        limit: 1,
      } };
      const r = await fetch(`${parent}:runQuery`, { method: 'POST', headers: authH, body: JSON.stringify(q), signal: AbortSignal.timeout(8000) });
      const arr = await r.json();
      if (!r.ok) throw new Error('query:' + JSON.stringify(arr).slice(0, 200));
      const row = Array.isArray(arr) ? arr.find(x => x && x.document) : null;
      if (!row) return { vigente: {}, politicaVersion: null };
      const d = fromDoc(row.document);
      return { vigente: (d.propositos && typeof d.propositos === 'object') ? d.propositos : {}, politicaVersion: d.politicaVersion || null };
    }

    if (action === 'politica') {
      const info = await leerDoc();
      const priv = info.priv;
      if (!priv || priv.publicada !== true) {
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ publicada: false, colegioNombre: info.nombre || '', logoUrl: info.logoUrl || '', colorPrimario: info.colorPrimario || '' }) };
      }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({
        publicada: true,
        colegioNombre: info.nombre || '',
        logoUrl: info.logoUrl || '',
        colorPrimario: info.colorPrimario || '',
        politicaTexto: priv.politicaTexto || '',
        politicaVersion: priv.politicaVersion || 1,
        propositos: Array.isArray(priv.propositos) ? priv.propositos : [],
        contacto: priv.contacto || null,
      }) };
    }

    const tok = await leerToken();
    if (!tok) return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: false }) };

    if (action === 'estado') {
      const vg = await vigentePorToken();
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({
        ok: true,
        estudianteNombre: tok.estudianteNombre || '',
        apoderadoNombre: tok.apoderadoNombre || '',
        anio: tok.anio || null,
        vigente: vg.vigente,
        politicaVersion: vg.politicaVersion,
      }) };
    }

    if (action === 'solicitud_derecho') {
      const TIPOS = ['acceso', 'rectificacion', 'supresion', 'oposicion', 'portabilidad', 'bloqueo'];
      const tipo = String(body.tipo || '');
      if (TIPOS.indexOf(tipo) < 0) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'datos_invalidos' }) };
      const detalle = String(body.detalle || '').slice(0, 2000);
      const ua0 = (h['user-agent'] || '').slice(0, 400);
      const fields = {
        token: toVal(token),
        estudianteClave: toVal(tok.estudianteClave || ''),
        estudianteNombre: toVal(tok.estudianteNombre || ''),
        apoderadoNombre: toVal(tok.apoderadoNombre || ''),
        anio: toVal(tok.anio || 0),
        tipo: toVal(tipo),
        detalle: toVal(detalle),
        estado: toVal('pendiente'),
        fecha: toVal(Date.now()),
        ip: toVal(ip),
        userAgent: toVal(ua0),
      };
      const r = await fetch(`${parent}/solicitudes_derechos`, {
        method: 'POST', headers: authH, body: JSON.stringify({ fields }), signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) { const t = await r.text(); throw new Error('write:' + t.slice(0, 200)); }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
    }

    /* action === 'guardar' */
    const propositos = (body.propositos && typeof body.propositos === 'object') ? body.propositos : {};
    const props = {};
    for (const k in propositos) props[String(k).replace(/[^a-z0-9_]/gi, '')] = !!propositos[k];
    const info = await leerDoc();
    const priv = info.priv;
    const ua = (h['user-agent'] || '').slice(0, 400);
    const docFields = {
      token: toVal(token),
      estudianteClave: toVal(tok.estudianteClave || ''),
      apoderadoNombre: toVal(tok.apoderadoNombre || ''),
      anio: toVal(tok.anio || 0),
      politicaVersion: toVal((priv && priv.politicaVersion) || 1),
      propositos: mapBool(props),
      estado: toVal('otorgado'),
      fecha: toVal(Date.now()),
      ip: toVal(ip),
      userAgent: toVal(ua),
    };
    const r = await fetch(`${parent}/consentimientos`, {
      method: 'POST', headers: authH, body: JSON.stringify({ fields: docFields }), signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) { const t = await r.text(); throw new Error('write:' + t.slice(0, 200)); }
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, vigente: props }) };

  } catch (e) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'error_servidor', detail: String(e.message || e).slice(0, 200) }) };
  }
};
