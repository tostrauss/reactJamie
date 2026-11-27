// Zertifikat und Profil für den iOS-Build bei GitHub OHNE das Entwickler-Portal
// im Browser: über die App Store Connect API, mit dem Team-Schlüssel aus
// store/IOS-BUILD-GITHUB.md, Schritt B (App-Manager reicht). Für den Fall, dass
// developer.apple.com das Team nicht anbietet (Schritt C, „Ohne Portal“).
//
//   node ios/github-zertifikat-api.mjs pruefen --key <AuthKey_….p8> --kid <Schlüssel-ID> --iss <Aussteller-ID>
//   node ios/github-zertifikat-api.mjs anlegen --key … --kid … --iss …
//   node ios/github-zertifikat-api.mjs lesen   --key … --kid … --iss … --pfad v1/builds --q "limit=5"
//
// pruefen  nur lesen: Zertifikate, App-ID mit Fähigkeiten, Profile.
// anlegen  Apple-Distribution-Zertifikat aus der Anfrage
//          (~/jamie-ios-signing/distribution.certSigningRequest, vorher:
//          bash ios/github-zertifikat.sh anfrage) und ein App-Store-Profil dazu.
//          Schreibt distribution.cer und JAMIE_App_Store_GitHub.mobileprovision
//          nach ~/jamie-ios-signing. Danach wie gewohnt:
//          bash ios/github-zertifikat.sh p12 … und … profil …
// lesen    beliebige GET-Abfrage, z. B. die letzten Build-Nummern.
//
// Legt nichts doppelt an, widerruft und löscht nie etwas. Gibt nie den Schlüssel
// oder das Token aus. Nur eingebaute Node-Module (Node 18 oder neuer).
import { createPrivateKey, createHash, sign, X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const mode = argv[0];
const opt = {};
for (let i = 1; i < argv.length; i += 2) {
  if (!argv[i].startsWith('--') || argv[i + 1] === undefined) {
    console.error('Argumente als: --name wert');
    process.exit(2);
  }
  opt[argv[i].slice(2)] = argv[i + 1];
}
if (!['pruefen', 'anlegen', 'lesen'].includes(mode)) {
  console.error('Aufruf: node ios/github-zertifikat-api.mjs pruefen|anlegen|lesen --key <.p8> --kid <Schlüssel-ID> --iss <Aussteller-ID>');
  process.exit(2);
}
const need = (k) => {
  if (!opt[k]) { console.error(`--${k} fehlt`); process.exit(2); }
  return opt[k];
};

const DIR = process.env.JAMIE_SIGNING_DIR || join(homedir(), 'jamie-ios-signing');
const KEY = need('key');
const KID = need('kid');
const ISS = need('iss');
const BUNDLE = opt.bundle || 'com.jamie-app.app';
const TEAM = opt.team || 'RTJNBK94F8';
const PROFILE_NAME = opt['profil-name'] || 'JAMIE App Store GitHub';
const BASE = 'https://api.appstoreconnect.apple.com';

const b64u = (x) => Buffer.from(x).toString('base64url');
function makeToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: ISS, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), {
    key: createPrivateKey(readFileSync(KEY)),
    dsaEncoding: 'ieee-p1363',
  });
  return `${head}.${body}.${b64u(sig)}`;
}
const TOKEN = makeToken();

async function api(method, path, query, body) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    console.error(`Netzwerkfehler bei ${method} ${path}: ${e.cause?.code || e.message}`);
    process.exit(1);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* kein JSON */ }
  if (!res.ok) {
    console.error(`FEHLER ${res.status} bei ${method} ${path}`);
    for (const e of json?.errors || []) console.error(`  ${e.status} ${e.code}: ${e.title} | ${e.detail}`);
    if (!json) console.error('  ' + text.slice(0, 300));
    if (res.status === 401) console.error('  Schlüssel-ID, Aussteller-ID und .p8 prüfen (Schritt B). Die Uhr des Rechners muss stimmen.');
    if (res.status === 403) console.error('  Der Schlüssel darf das nicht. Zugriff des Schlüssels: mindestens App-Manager.');
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const certSpki = (der) => sha256(new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' }));

// Öffentlicher Schlüssel aus der Anfrage (PKCS#10): äußere Folge → Info-Folge →
// Version, Name, dann der Block mit dem öffentlichen Schlüssel. Der private
// Schlüssel wird hier nie gelesen.
function csrSpki(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const tlv = (off) => {
    let len = der[off + 1];
    let p = off + 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + der[p + i];
      p += n;
    }
    return { hdr: off, start: p, end: p + len };
  };
  const outer = tlv(0);
  const info = tlv(outer.start);
  const version = tlv(info.start);
  const subject = tlv(version.end);
  const spki = tlv(subject.end);
  if (spki.end > der.length || der[spki.hdr] !== 0x30) throw new Error('Anfrage-Datei nicht lesbar');
  return sha256(der.subarray(spki.hdr, spki.end));
}

function certInfo(c) {
  const a = c.attributes;
  let fp = '?';
  let subject = '';
  try {
    const der = Buffer.from(a.certificateContent, 'base64');
    fp = certSpki(der);
    subject = new X509Certificate(der).subject.replace(/\n/g, ', ');
  } catch { /* Inhalt fehlt */ }
  return { id: c.id, type: a.certificateType, name: a.name || a.displayName, serial: a.serialNumber, exp: a.expirationDate, fp, subject, content: a.certificateContent };
}

async function listCerts() {
  const j = await api('GET', '/v1/certificates', { limit: '200' });
  return j.data.map(certInfo);
}

async function findBundle() {
  const j = await api('GET', '/v1/bundleIds', { 'filter[identifier]': BUNDLE, limit: '200' });
  return j.data.filter((b) => b.attributes.identifier === BUNDLE);
}

async function listProfiles() {
  const j = await api('GET', '/v1/profiles', {
    limit: '200',
    'fields[profiles]': 'name,profileType,profileState,uuid,expirationDate',
  });
  return j.data.map((p) => ({ id: p.id, ...p.attributes }));
}

// Das Profil ist eine signierte Hülle um eine lesbare Liste (plist).
function readProfile(buf) {
  const s = buf.toString('latin1');
  const a = s.indexOf('<?xml');
  const b = s.indexOf('</plist>');
  if (a < 0 || b < 0) return null;
  const xml = s.slice(a, b + 8);
  const val = (key) => {
    const m = xml.match(new RegExp(`<key>${key}</key>\\s*<(string|date)>([^<]*)</\\1>`));
    return m ? m[2] : null;
  };
  const team = xml.match(/<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]*)<\/string>/);
  const certBlock = xml.match(/<key>DeveloperCertificates<\/key>\s*<array>([\s\S]*?)<\/array>/);
  const certs = certBlock ? [...certBlock[1].matchAll(/<data>([\s\S]*?)<\/data>/g)].map((m) => m[1].replace(/\s+/g, '')) : [];
  return {
    name: val('Name'),
    uuid: val('UUID'),
    team: team ? team[1] : null,
    appId: val('application-identifier'),
    aps: val('aps-environment'),
    expires: val('ExpirationDate'),
    certs,
  };
}

async function pruefen() {
  let mine = null;
  try { mine = csrSpki(readFileSync(opt.csr || join(DIR, 'distribution.certSigningRequest'), 'utf8')); } catch { /* noch keine Anfrage */ }
  const certs = await listCerts();
  console.log(`Zertifikate im Team (${certs.length}):`);
  for (const c of certs) {
    const hit = mine && c.fp === mine ? '   <== gehört zu unserer Anfrage' : '';
    console.log(`  ${String(c.type).padEnd(22)} ${c.name} | Serial ${c.serial} | bis ${String(c.exp).slice(0, 10)}${hit}`);
  }
  const bundles = await findBundle();
  console.log(`\nApp-ID ${BUNDLE}: ${bundles.length} Treffer`);
  for (const b of bundles) {
    console.log(`  id ${b.id} | ${b.attributes.name} | ${b.attributes.platform} | Team ${b.attributes.seedId}`);
    try {
      const caps = await api('GET', `/v1/bundleIds/${b.id}/bundleIdCapabilities`);
      console.log(`  Fähigkeiten: ${caps.data.map((c) => c.attributes.capabilityType).join(', ') || '(keine)'}`);
    } catch { /* schon gemeldet */ }
  }
  const profiles = await listProfiles();
  console.log(`\nProfile im Team (${profiles.length}):`);
  for (const p of profiles) {
    console.log(`  ${String(p.profileType).padEnd(18)} ${String(p.profileState).padEnd(8)} "${p.name}" | bis ${String(p.expirationDate).slice(0, 10)}`);
  }
}

async function anlegen() {
  const csrPath = opt.csr || join(DIR, 'distribution.certSigningRequest');
  let csr;
  try { csr = readFileSync(csrPath, 'utf8'); } catch {
    console.error(`Keine Anfrage in ${csrPath}. Erst: bash ios/github-zertifikat.sh anfrage`);
    process.exit(1);
  }
  const mine = csrSpki(csr);
  const out = opt.out || DIR;
  mkdirSync(out, { recursive: true });

  // 1. Zertifikat: ein vorhandenes zur selben Anfrage wiederverwenden, sonst anlegen.
  const certs = await listCerts();
  let cert = certs.find((c) => c.type === 'DISTRIBUTION' && c.fp === mine);
  if (cert) {
    console.log(`Zertifikat zu dieser Anfrage gibt es schon: ${cert.name} (Serial ${cert.serial}), wird wiederverwendet.`);
  } else {
    const j = await api('POST', '/v1/certificates', null, {
      data: { type: 'certificates', attributes: { certificateType: 'DISTRIBUTION', csrContent: csr } },
    });
    cert = certInfo(j.data);
    console.log(`Zertifikat angelegt: ${cert.name} (Serial ${cert.serial}), gültig bis ${String(cert.exp).slice(0, 10)}`);
  }
  if (cert.fp !== mine) {
    console.error('Das Zertifikat passt nicht zum Schlüssel der Anfrage. Abbruch, nichts geschrieben.');
    process.exit(1);
  }
  console.log(`  ${cert.subject}`);
  if (!cert.subject.includes(`OU=${TEAM}`)) {
    console.error(`Das Zertifikat gehört nicht zu Team ${TEAM}. Abbruch, nichts geschrieben.`);
    process.exit(1);
  }
  const cerPath = join(out, 'distribution.cer');
  writeFileSync(cerPath, Buffer.from(cert.content, 'base64'));
  console.log(`  -> ${cerPath}`);

  // 2. App-ID.
  const bundles = await findBundle();
  if (bundles.length !== 1) {
    console.error(`App-ID ${BUNDLE}: ${bundles.length} Treffer statt einem. Abbruch.`);
    process.exit(1);
  }

  // 3. Profil: ein aktives mit gleichem Namen und diesem Zertifikat wiederverwenden.
  let profileContent = null;
  const same = (await listProfiles()).filter((p) => p.name === PROFILE_NAME);
  for (const p of same) {
    if (p.profileType !== 'IOS_APP_STORE' || p.profileState !== 'ACTIVE') continue;
    const pc = await api('GET', `/v1/profiles/${p.id}/certificates`, { limit: '200' });
    if (!pc.data.some((c) => c.id === cert.id)) continue;
    const full = await api('GET', `/v1/profiles/${p.id}`);
    profileContent = full.data.attributes.profileContent;
    console.log(`Profil "${PROFILE_NAME}" gibt es schon mit diesem Zertifikat, wird wiederverwendet.`);
    break;
  }
  if (!profileContent && same.length) {
    console.error(`Es gibt schon ein Profil "${PROFILE_NAME}", aber nicht aktiv mit diesem Zertifikat (${same.map((p) => p.profileState).join(', ')}).`);
    console.error('Nichts gelöscht. Mit anderem Namen neu anlegen: --profil-name "JAMIE App Store GitHub 2"');
    process.exit(1);
  }
  if (!profileContent) {
    const j = await api('POST', '/v1/profiles', null, {
      data: {
        type: 'profiles',
        attributes: { name: PROFILE_NAME, profileType: 'IOS_APP_STORE' },
        relationships: {
          bundleId: { data: { type: 'bundleIds', id: bundles[0].id } },
          certificates: { data: [{ type: 'certificates', id: cert.id }] },
        },
      },
    });
    profileContent = j.data.attributes.profileContent;
    console.log(`Profil angelegt: "${j.data.attributes.name}" (${j.data.attributes.profileState}), gültig bis ${String(j.data.attributes.expirationDate).slice(0, 10)}`);
  }
  const profBuf = Buffer.from(profileContent, 'base64');
  const profPath = join(out, `${PROFILE_NAME.replace(/[^A-Za-z0-9]+/g, '_')}.mobileprovision`);
  writeFileSync(profPath, profBuf);
  console.log(`  -> ${profPath}`);

  // 4. Gegenprobe: dasselbe, was der Workflow später prüft.
  const p = readProfile(profBuf);
  if (!p) { console.error('Profil nicht lesbar.'); process.exit(1); }
  const okApp = p.appId === `${TEAM}.${BUNDLE}`;
  const okPush = p.aps === 'production';
  const okCert = p.certs.includes(cert.content.replace(/\s+/g, ''));
  console.log('\nGegenprobe Profil:');
  console.log(`  Name ${p.name} | UUID ${p.uuid} | Team ${p.team} | gültig bis ${p.expires}`);
  console.log(`  App-ID  ${p.appId}  ${okApp ? 'OK' : 'FALSCH'}`);
  console.log(`  Push    ${p.aps}  ${okPush ? 'OK' : 'FALSCH (Push an der App-ID einschalten, Profil neu)'}`);
  console.log(`  enthält unser Zertifikat: ${okCert ? 'OK' : 'NEIN'}`);
  if (!(okApp && okPush && okCert)) process.exit(1);
  console.log('\nWeiter mit:');
  console.log(`  bash ios/github-zertifikat.sh p12 "${cerPath}"`);
  console.log(`  bash ios/github-zertifikat.sh profil "${profPath}"`);
}

// Pfad ohne Schrägstrich am Anfang angeben (v1/builds): Git Bash baut einen
// führenden Schrägstrich sonst in einen Windows-Pfad um.
async function lesen() {
  const path = '/' + need('pfad').replace(/^\/+/, '');
  const j = await api('GET', path, Object.fromEntries(new URLSearchParams(opt.q || '')));
  // Eine leere Beziehung kommt als data: null (z. B. keine phasenweise Veröffentlichung).
  const rows = (Array.isArray(j.data) ? j.data : [j.data]).filter(Boolean);
  for (const r of rows) console.log(r.id, JSON.stringify(r.attributes));
  if (!rows.length) console.log('(keine Einträge)');
}

try {
  if (mode === 'pruefen') await pruefen();
  else if (mode === 'anlegen') await anlegen();
  else await lesen();
} catch (e) {
  if (!e.status) console.error(e.message || e);
  // exitCode statt exit(): Ein sofortiges exit() direkt nach einer Abfrage
  // löst unter Windows eine libuv-Meldung („Assertion failed … async.c“) aus.
  process.exitCode = 1;
}
