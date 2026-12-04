import { get, set } from 'idb-keyval';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { loadProtocol } from './protocol';

export { bytesToHex, hexToBytes };
export const encoder = new TextEncoder();
export const hash = (value: string | Uint8Array) => bytesToHex(sha256(typeof value === 'string' ? utf8ToBytes(value) : value));
export const random = (size = 16) => bytesToHex(crypto.getRandomValues(new Uint8Array(size)));
export const isHex = (value: unknown, size: number): value is string =>
  typeof value === 'string' && value.length === size * 2 && /^[0-9a-f]+$/.test(value);

export async function api<T>(path: string, body?: object | string, authorization?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (authorization) headers.Authorization = authorization;
  const request: RequestInit = {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  };
  for (let attempt = 0; ; attempt++) {
    const response = await fetch('/v1' + path, request);
    if (response.ok) return response.status === 204 ? undefined as T : response.json();
    const problem = await response.json().catch(() => ({}));
    const retryAfter = Number(response.headers.get('Retry-After'));
    // The core's rate limiter returns 429 and Retry-After before running an operation.
    if (response.status === 429 && attempt < 2 && Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 5) {
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      continue;
    }
    throw new Error(typeof problem.error === 'string' ? problem.error : `Service request failed (${response.status})`);
  }
}

interface SigningDevice {
  id: string;
  publicKey: string;
  privateKey: CryptoKey;
}

interface Vault {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

type SavedDevice = SigningDevice & { agreement?: { publicKey: string; vault: Vault } };
export type Device = SigningDevice & { agreementKey: string };

export async function getDevice(): Promise<Device> {
  return navigator.locks ? navigator.locks.request('unspool-identity', loadDevice) : loadDevice();
}

async function createSigningDevice(): Promise<SigningDevice> {
  const core = await loadProtocol();
  const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = bytesToHex(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)));
  const id = core.deviceId(publicKey);
  if (!id) throw new Error('Could not create the browser device key.');
  return { id, publicKey, privateKey: key.privateKey };
}

async function loadDevice(): Promise<Device> {
  const saved: SavedDevice = await get<SavedDevice>('device') ?? await createSigningDevice();
  const { id, publicKey, privateKey } = saved;
  if (saved.agreement) return { id, publicKey, privateKey, agreementKey: saved.agreement.publicKey };
  const core = await loadProtocol();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    const agreementKey = core.agreementPublicKey(secret);
    if (!agreementKey) throw new Error('Could not create the file agreement key.');
    const agreement = { publicKey: agreementKey, vault: await encryptLocal(secret) };
    await set('device', { id, publicKey, privateKey, agreement });
    return { id, publicKey, privateKey, agreementKey };
  } finally { secret.fill(0); }
}

export async function sign(device: Device, message: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, device.privateKey, encoder.encode(message),
  )));
}

export async function verify(key: string, message: string, signature: unknown): Promise<boolean> {
  return typeof signature === 'string' && (await loadProtocol()).verifyDevice(key, message, signature);
}

export async function login(device: Device) {
  const core = await loadProtocol();
  const { nonce } = await api<{ nonce: string }>('/auth/challenge', {});
  const [signature, agreementSignature] = await Promise.all([
    sign(device, core.loginMessage(location.origin, nonce)),
    sign(device, core.agreementMessage(device.agreementKey)),
  ]);
  const { id } = await api<{ id: string }>('/auth/device', {
    public_key: device.publicKey, nonce, signature,
    agreement_key: device.agreementKey, agreement_signature: agreementSignature,
  });
  if (id !== device.id) throw new Error('Device authentication mismatch');
}

async function encryptLocal(secret: Uint8Array): Promise<Vault> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = Uint8Array.from(secret);
  try {
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return { key, iv, data };
  } finally { plaintext.fill(0); }
}

export async function storeRoot(secret: Uint8Array) {
  await set('root', await encryptLocal(secret));
}

export async function hasRoot() {
  return Boolean(await get<Vault>('root'));
}

export async function rootSecret(create = true): Promise<Uint8Array> {
  const saved = await get<Vault>('root');
  if (saved) return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv }, saved.key, saved.data));
  if (!create) throw new Error('Create or recover your Unspool identity first.');
  const core = await loadProtocol();
  const secret = new Uint8Array(32);
  do { crypto.getRandomValues(secret); } while (!core.nostrPublicKey(secret));
  try {
    await storeRoot(secret);
    return secret;
  } catch (error) {
    secret.fill(0);
    throw error;
  }
}

export async function rootPublicKey(secret: Uint8Array): Promise<string> {
  const key = (await loadProtocol()).nostrPublicKey(secret);
  if (!key) throw new Error('Invalid Unspool identity key.');
  return key;
}

export async function rootApi<T>(path: string, data: object, secret: Uint8Array): Promise<T> {
  const [core, { nonce }] = await Promise.all([loadProtocol(), api<{ nonce: string }>('/auth/challenge', {})]);
  const body = JSON.stringify({ ...data, nonce });
  const authorization = core.nostrAuthorization(secret, crypto.getRandomValues(new Uint8Array(32)),
    location.origin + '/v1' + path, encoder.encode(body), Math.floor(Date.now() / 1000));
  if (!authorization) throw new Error('Could not sign the Unspool account request.');
  return api(path, body, authorization);
}

export interface Slot { id: string; mac: string; capability: string; expires: number }
export interface Transcript {
  version: number; id: string; root: string; mac: string; phone: string;
  mac_key: string; phone_key: string; mac_agree: string; phone_agree: string; capability_hash: string; expires: number;
}
export interface PairRecord {
  id: string; mac: string; phone: string | null; root: string | null; expires: number;
  transcript: string | null; mac_signature: string | null; phone_signature: string | null; active: boolean;
}
export interface Pair { id: string; mac: string; phone: string; peerKey: string; record: PairRecord }

export function usesLegacyPairing(record: PairRecord) {
  try { return JSON.parse(record.transcript ?? 'null')?.version === 1; }
  catch { return false; }
}

export async function inspect(record: PairRecord, device: Device): Promise<Transcript> {
  const core = await loadProtocol();
  const decoded = record.transcript && core.decodePairing(record.transcript, device.id, device.agreementKey);
  const details = decoded ? JSON.parse(decoded) as Transcript : undefined;
  if (!details || details.id !== record.id || details.mac !== record.mac ||
    details.phone !== record.phone || details.root !== record.root || details.expires !== record.expires) {
    throw new Error('Pairing details did not match.');
  }
  return details;
}

export async function remember(record: PairRecord, device: Device): Promise<Pair> {
  const t = await inspect(record, device);
  const localApproval = await get<string>(`approved:${record.id}`);
  const message = (await loadProtocol()).pairMessage(record.transcript!);
  if (!record.active || localApproval !== hash(message) ||
    !await verify(t.mac_key, message, record.mac_signature) ||
    !await verify(t.phone_key, message, record.phone_signature)) throw new Error('Untrusted pairing');
  return { id: t.id, mac: t.mac, phone: t.phone, peerKey: t.mac === device.id ? t.phone_key : t.mac_key, record };
}
