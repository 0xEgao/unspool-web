import { del, get, set } from 'idb-keyval';
import { type Device, type Pair, isHex, random, sign, verify } from './identity';

const SEGMENT = 16 * 1024 * 1024;
const FRAME = 16 * 1024;
const WINDOW = 256 * 1024;
const MAX_SIZE = 64 * 1024 ** 3;
const MAX_CONTROL = 400_000;

export interface Entry {
  id: string; name: string; size: number; modified: number; digest: string; hashes: string[];
}
export interface Receipt {
  payload: string;
  signature: string;
}
interface ReceiptData {
  v: 1; pair: string; batch: string; entry: string; receiver: string;
  path: string; sourceDigest: string; savedDigest: string; size: number; time: string;
}
export interface Batch {
  id: string; entries: Entry[]; receipts: Record<string, Receipt>; source: 'files' | 'picker';
}

type Reply =
  | { type: 'segment'; index: number }
  | { type: 'credit'; offset: number }
  | { type: 'receipt'; receipt: Receipt }
  | { type: 'error'; message: string };

function fingerprint(file: Blob, parts = false): Promise<{ digest: string; hashes: string[] }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = () => { worker.terminate(); reject(new Error('File verification worker failed')); };
    worker.postMessage({ file, segment: SEGMENT, parts });
  });
}

export async function prepare(files: File[], source: Batch['source'], existing: Batch | undefined, status: (text: string) => void) {
  if (files.length > 500) throw new Error('Choose up to 500 files per batch.');
  const matches = new Map<string, File>();
  const batch: Batch = existing ?? { id: random(), entries: [], receipts: {}, source };
  const remaining = batch.entries.filter(entry => !batch.receipts[entry.id]);
  for (const file of files) {
    if (file.size > MAX_SIZE) throw new Error('Choose a file up to 64 GiB.');
    status(`Checking ${file.name}…`);
    const hashes = await fingerprint(file, true);
    if (existing) {
      const index = remaining.findIndex(entry => entry.digest === hashes.digest && entry.size === file.size);
      if (index >= 0) {
        const [entry] = remaining.splice(index, 1);
        matches.set(entry.id, file);
      }
    } else {
      const entry = { id: random(), name: file.name.slice(0, 255), size: file.size, modified: file.lastModified, ...hashes };
      batch.entries.push(entry);
      matches.set(entry.id, file);
    }
  }
  if (!matches.size) throw new Error(existing ? 'None of these files match the unfinished entries. Select the original files again.' : 'Select at least one file.');
  return { batch, matches };
}

export async function transmit(
  channel: RTCDataChannel, pair: Pair, batch: Batch, files: Map<string, File>, allowed: () => boolean,
  update: (entry: Entry, bytes: number) => void, save: () => Promise<void>,
) {
  let lastError = '';
  const replies: Reply[] = [];
  const receive = ({ data }: MessageEvent) => {
    if (typeof data !== 'string' || data.length > MAX_CONTROL || replies.length > 8) {
      channel.close();
      return;
    }
    try {
      const message = JSON.parse(data);
      if (message.type === 'error') lastError = String(message.message).slice(0, 240);
      replies.push(message);
    } catch { channel.close(); }
  };
  channel.addEventListener('message', receive);
  const guard = () => {
    if (lastError) throw new Error(lastError);
    if (channel.readyState !== 'open' || !allowed()) throw new Error('Transfer paused. Your verified files and Mac checkpoints are kept.');
  };
  const next = async () => {
    const end = Date.now() + 5 * 60_000;
    while (!replies.length) {
      guard();
      if (Date.now() > end) throw new Error('The Mac stopped responding. Retry to resume.');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    guard();
    return replies.shift()!;
  };
  try {
    for (const entry of batch.entries) {
      const file = files.get(entry.id);
      if (!file || batch.receipts[entry.id]) continue;
      guard();
      update(entry, 0);
      const manifest = JSON.stringify({ v: 1, type: 'file', batch: batch.id, entry })
        .replace(/[^\x20-\x7e]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
      for (let offset = 0; offset < manifest.length; offset += 4000) {
        guard();
        const last = offset + 4000 >= manifest.length;
        channel.send((last ? 'end:' : 'part:') + manifest.slice(offset, offset + 4000));
      }
      let reply = await next();
      let previous = -1;
      while (reply.type === 'segment') {
        const { index } = reply;
        if (!Number.isInteger(index) || index <= previous || index >= entry.hashes.length) throw new Error('Invalid Mac checkpoint');
        previous = index;
        const start = index * SEGMENT;
        const end = Math.min(start + SEGMENT, file.size);
        for (let offset = start; offset < end;) {
          const windowEnd = Math.min(offset + WINDOW, end);
          for (; offset < windowEnd;) {
            guard();
            const limit = Math.min(windowEnd, offset + FRAME - 8);
            const frame = new Uint8Array(8 + limit - offset);
            new DataView(frame.buffer).setBigUint64(0, BigInt(offset));
            frame.set(new Uint8Array(await file.slice(offset, limit).arrayBuffer()), 8);
            guard();
            channel.send(frame);
            offset = limit;
          }
          if (offset < end) {
            const credit = await next();
            if (credit.type !== 'credit' || credit.offset !== offset) throw new Error('Invalid Mac write acknowledgment');
          }
          update(entry, offset);
        }
        reply = await next();
      }
      if (reply.type !== 'receipt' || !await checkReceipt(reply.receipt, pair, batch.id, entry)) {
        throw new Error('The Mac receipt did not match the selected file');
      }
      batch.receipts[entry.id] = reply.receipt;
      await save();
      update(entry, entry.size);
    }
  } finally {
    channel.removeEventListener('message', receive);
  }
}

export function receiptDetails(receipt: Receipt): ReceiptData {
  return JSON.parse(receipt.payload);
}

async function checkReceipt(receipt: Receipt, pair: Pair, batch: string, entry: Entry, key = pair.peerKey) {
  if (!receipt || typeof receipt.payload !== 'string' || receipt.payload.length > 2048 ||
    !await verify(key, 'unspool receipt v1\n' + receipt.payload, receipt.signature)) return false;
  const data = receiptDetails(receipt);
  return data.v === 1 && data.pair === pair.id && data.receiver === pair.mac &&
    data.batch === batch && data.entry === entry.id && data.size === entry.size &&
    data.sourceDigest === entry.digest && data.savedDigest === entry.digest;
}

export const pending = (pair: string) => get<Batch>(`batch:${pair}`);
export const saveBatch = (pair: string, batch: Batch | undefined) => batch ? set(`batch:${pair}`, batch) : del(`batch:${pair}`);

export async function keepReceiptHistory(pair: string, batch: Batch) {
  if (!Object.keys(batch.receipts).length) return;
  const history = await receiptHistory(pair);
  await set(`history:${pair}`, [batch, ...history.filter(item => item.id !== batch.id)].slice(0, 20));
}

export const receiptHistory = async (pair: string) => await get<Batch[]>(`history:${pair}`) ?? [];
