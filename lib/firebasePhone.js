// Mobile OTP. Google Firebase sends the SMS and checks the code in the customer's browser; it then gives the
// browser a signed token. Here we check that signature, so nobody can claim a number they do not hold.
import jwt from 'jsonwebtoken';
import { getSettings } from './db.js';

const CERTS = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certs = { at: 0, keys: {} };

/** The web config from the Firebase console. These values are public by design; every visitor's browser gets them. */
export const firebaseConfig = () => readFirebaseConfig(getSettings().firebaseWebConfig || process.env.FIREBASE_WEB_CONFIG);

/** Reads the block exactly as Firebase shows it (`apiKey: "…",`) as well as JSON. */
export function readFirebaseConfig(text) {
  const get = (k) => new RegExp(`["']?\\b${k}["']?\\s*:\\s*["']([\\w.:-]{3,200})["']`).exec(String(text || ''))?.[1] || '';
  const [apiKey, projectId] = [get('apiKey'), get('projectId')];
  if (!apiKey || !projectId) return null;
  return { apiKey, authDomain: get('authDomain') || `${projectId}.firebaseapp.com`, projectId, appId: get('appId') };
}

async function keyFor(kid) {
  const url = (process.env.NODE_ENV === 'test' && process.env.FIREBASE_CERTS_URL) || CERTS;
  if (!certs.keys[kid] || Date.now() - certs.at > 3600e3) {
    // An unknown key id must not make us call Google on every request.
    if (Date.now() - certs.at < 10e3) return certs.keys[kid];
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw Object.assign(new Error('Could not check the code right now. Please try again.'), { status: 503 });
    certs = { at: Date.now(), keys: await res.json() };
  }
  return certs.keys[kid];
}

/** Returns the verified number, e.g. +919876543210. */
export async function verifiedPhone(idToken) {
  const cfg = firebaseConfig();
  if (!cfg) throw Object.assign(new Error('Mobile OTP is not set up yet.'), { status: 501 });
  const bad = () => Object.assign(new Error('This code has expired. Please ask for a new OTP.'), { status: 400 });
  const token = String(idToken || '');
  const kid = token.length < 5000 ? jwt.decode(token, { complete: true })?.header?.kid : '';
  if (!kid) throw bad();
  let key;
  try { key = await keyFor(kid); } catch (e) { throw e.status ? e : Object.assign(new Error('Could not check the code right now. Please try again.'), { status: 503 }); }
  if (!key) throw bad();
  let t;
  try {
    t = jwt.verify(token, key, { algorithms: ['RS256'], audience: cfg.projectId, issuer: `https://securetoken.google.com/${cfg.projectId}` });
  } catch { throw bad(); }
  const fresh = Date.now() / 1000 - Number(t.auth_time || 0) < 15 * 60;
  if (!t.sub || !fresh || t.firebase?.sign_in_provider !== 'phone' || !/^\+\d{8,15}$/.test(t.phone_number || '')) throw bad();
  return t.phone_number;
}
