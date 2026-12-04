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

function validateEntry(entry: Entry): boolean {
  return entry && isHex(entry.id, 16) && typeof entry.name === 'string' && entry.name.length <= 255 &&
    Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= MAX_SIZE &&
    Number.isSafeInteger(entry.modified) && isHex(entry.digest, 32) && Array.isArray(entry.hashes) &&
    entry.hashes.length === Math.ceil(entry.size / SEGMENT) && entry.hashes.every(item => isHex(item, 32));
}

async function existingFile(directory: FileSystemDirectoryHandle, name: string) {
  try { return await directory.getFileHandle(name); }
  catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }
}

function safeName(name: string) {
  const clean = name.normalize('NFC').replace(/[\/\\:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+|[ .]+$/g, '');
  const extension = clean.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? '';
  const stem = extension ? clean.slice(0, -extension.length) : clean;
  return (Array.from(stem).slice(0, 46).join('') || 'media') + extension;
}

async function write(handle: FileSystemFileHandle, data: string) {
  const writer = await handle.createWritable();
  try { await writer.write(data); await writer.close(); }
  catch (error) { await writer.abort().catch(() => {}); throw error; }
}

interface Destination { archive: FileSystemDirectoryHandle; files: FileSystemDirectoryHandle; work: FileSystemDirectoryHandle; receipts: FileSystemDirectoryHandle }
interface Active {
  batch: string; entry: Entry; target: Destination; index: number; offset: number;
  writer?: FileSystemWritableFileStream;
}

export function accept(
  channel: RTCDataChannel, device: Device, pair: Pair, root: FileSystemDirectoryHandle,
  allowed: () => boolean, status: (text: string) => void,
) {
  let active: Active | undefined;
  let closed = false;
  let queue = Promise.resolve();
  let queued = 0;
  let manifestBuffer = '';
  const guard = () => {
    if (closed || !allowed() || channel.readyState !== 'open') throw new Error('Transfer paused');
  };
  const reply = (value: Reply) => { guard(); channel.send(JSON.stringify(value)); };
  const abort = () => {
    closed = true;
    void queue.finally(() => active?.writer?.abort().catch(() => {}));
  };
  channel.addEventListener('close', abort, { once: true });
  channel.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (++queued > 96) { channel.close(); abort(); return; }
    queue = queue.then(async () => {
      guard();
      if (typeof data !== 'string') {
        if (manifestBuffer) throw new Error('Incomplete archive manifest');
        await frame(data);
        return;
      }
      if (data.length > 4005 || active) throw new Error('Invalid archive manifest frame');
      if (data.startsWith('part:')) {
        manifestBuffer += data.slice(5);
        if (manifestBuffer.length > MAX_CONTROL) throw new Error('Archive manifest is too large');
      } else if (data.startsWith('end:')) {
        const raw = manifestBuffer + data.slice(4);
        manifestBuffer = '';
        await manifest(raw);
      } else {
        throw new Error('Invalid archive manifest frame');
      }
    }).catch(async error => {
      if (!closed && channel.readyState === 'open') {
        const message = error?.name === 'QuotaExceededError' ? 'The Mac archive drive is full.' :
          error?.name === 'NotAllowedError' ? 'The Mac lost access to the archive folder.' :
          String(error.message || 'The Mac could not verify the file.').slice(0, 200);
        status(message);
        channel.send(JSON.stringify({ type: 'error', message }));
      }
      closed = true;
      await active?.writer?.abort().catch(() => {});
      if (channel.readyState === 'open') setTimeout(() => channel.close(), 250);
    }).finally(() => { queued--; });
  });

  async function manifest(raw: string) {
    if (active || raw.length > MAX_CONTROL) throw new Error('Invalid archive manifest');
    const message = JSON.parse(raw);
    if (message.type !== 'file' || message.v !== 1 || !isHex(message.batch, 16) || !validateEntry(message.entry)) {
      throw new Error('Invalid archive manifest');
    }
    const { batch, entry } = message as { batch: string; entry: Entry };
    const archive = await root.getDirectoryHandle(`Archive-${pair.id}-${batch}`, { create: true });
    const files = await archive.getDirectoryHandle('files', { create: true });
    const workRoot = await archive.getDirectoryHandle('.partial', { create: true });
    const work = await workRoot.getDirectoryHandle(entry.id, { create: true });
    const receipts = await archive.getDirectoryHandle('receipts', { create: true });
    const previous = await existingFile(work, 'manifest.json');
    if (previous) {
      const saved = JSON.parse(await (await previous.getFile()).text()) as Entry;
      if (saved.digest !== entry.digest || saved.size !== entry.size || saved.name !== entry.name ||
        saved.hashes.join() !== entry.hashes.join()) throw new Error('Resume requires the original selected file');
    } else {
      await write(await work.getFileHandle('manifest.json', { create: true }), JSON.stringify(entry));
    }
    active = { batch, entry, target: { archive, files, work, receipts }, index: -1, offset: 0 };
    status(`Receiving ${entry.name}`);
    await advance(active);
  }

  async function advance(item: Active) {
    const { entry, target } = item;
    const stored = await existingFile(target.receipts, entry.id + '.json');
    if (stored) {
      let record: { receipt: Receipt } | undefined;
      try { record = JSON.parse(await (await stored.getFile()).text()); } catch { /* An interrupted commit is reconciled from the file. */ }
      if (record && await checkReceipt(record.receipt, pair, item.batch, entry, device.publicKey)) {
        const name = receiptDetails(record.receipt).path.split('/').at(-1)!;
        const handle = await existingFile(target.files, name);
        if (handle && (await fingerprint(await handle.getFile())).digest === entry.digest) {
          await complete(item, record.receipt);
          return;
        }
        throw new Error('The previously verified Mac copy is missing or changed.');
      }
    }
    for (++item.index; item.index < entry.hashes.length; item.index++) {
      guard();
      const name = `part-${item.index}`;
      const head = await existingFile(target.work, name);
      if (head) {
        const file = await head.getFile();
        const size = Math.min(SEGMENT, entry.size - item.index * SEGMENT);
        if (file.size === size && (await fingerprint(file)).digest === entry.hashes[item.index]) continue;
      }
      const part = head ?? await target.work.getFileHandle(name, { create: true });
      item.writer = await part.createWritable();
      item.offset = item.index * SEGMENT;
      reply({ type: 'segment', index: item.index });
      return;
    }
    await assemble(item);
  }

  async function frame(data: unknown) {
    if (!active?.writer || !(data instanceof ArrayBuffer) || data.byteLength <= 8 || data.byteLength > FRAME) {
      throw new Error('Invalid file frame');
    }
    const item = active;
    const writer = active.writer;
    const offset = Number(new DataView(data).getBigUint64(0));
    const bytes = new Uint8Array(data, 8);
    const begin = item.index * SEGMENT;
    const end = Math.min(begin + SEGMENT, item.entry.size);
    const creditEnd = Math.min(end, begin + (Math.floor((item.offset - begin) / WINDOW) + 1) * WINDOW);
    if (offset !== item.offset || offset + bytes.length > creditEnd) throw new Error('Invalid file offset');
    await writer.write(bytes);
    item.offset += bytes.length;
    if (item.offset === end) {
      await writer.close();
      item.writer = undefined;
      const part = await item.target.work.getFileHandle(`part-${item.index}`);
      if ((await fingerprint(await part.getFile())).digest !== item.entry.hashes[item.index]) {
        throw new Error('A segment failed verification. Retry to resend it.');
      }
      await advance(item);
    } else if ((item.offset - begin) % WINDOW === 0) {
      reply({ type: 'credit', offset: item.offset });
    }
  }

  async function assemble(item: Active) {
    const { entry, target, batch } = item;
    status(`Verifying ${entry.name} on this Mac…`);
    const fileName = `${entry.id.slice(0, 12)}-${safeName(entry.name)}`;
    let suffix = 0;
    let name = fileName;
    let output = await existingFile(target.files, name);
    while (output) {
      guard();
      const prior = await output.getFile();
      if (prior.size === entry.size && (await fingerprint(prior)).digest === entry.digest) break;
      name = `${++suffix}-${fileName}`;
      output = await existingFile(target.files, name);
    }
    if (!output) {
      output = await target.files.getFileHandle(name, { create: true });
      const writer = await output.createWritable();
      try {
        for (let index = 0; index < entry.hashes.length; index++) {
          guard();
          const part = await (await target.work.getFileHandle(`part-${index}`)).getFile();
          for await (const chunk of streamChunks(part)) {
            guard();
            await writer.write(chunk);
          }
        }
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    }
    const saved = await output.getFile();
    const { digest } = await fingerprint(saved);
    if (saved.size !== entry.size || digest !== entry.digest) throw new Error('The saved Mac file failed verification');
    const payload = JSON.stringify({
      v: 1, pair: pair.id, batch, entry: entry.id, receiver: device.id,
      path: `${target.archive.name}/files/${name}`, sourceDigest: entry.digest, savedDigest: digest,
      size: saved.size, time: new Date().toISOString(),
    } satisfies ReceiptData);
    const receipt = { payload, signature: await sign(device, 'unspool receipt v1\n' + payload) };
    await write(await target.receipts.getFileHandle(entry.id + '.json', { create: true }), JSON.stringify({
      receipt, selection: { name: entry.name, modified: entry.modified }, pair: pair.record,
    }, null, 2));
    await complete(item, receipt);
  }

  async function complete(item: Active, receipt: Receipt) {
    // The receipt is on disk even if the sender closes before receiving it.
    for (let index = 0; index < item.entry.hashes.length; index++) {
      await item.target.work.removeEntry(`part-${index}`).catch(() => {});
    }
    active = undefined;
    status(`Verified ${item.entry.name}`);
    reply({ type: 'receipt', receipt });
  }
}

async function* streamChunks(file: Blob) {
  const reader = file.stream().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export const pending = (pair: string) => get<Batch>(`batch:${pair}`);
export const saveBatch = (pair: string, batch: Batch | undefined) => batch ? set(`batch:${pair}`, batch) : del(`batch:${pair}`);

export async function keepReceiptHistory(pair: string, batch: Batch) {
  if (!Object.keys(batch.receipts).length) return;
  const history = await receiptHistory(pair);
  await set(`history:${pair}`, [batch, ...history.filter(item => item.id !== batch.id)].slice(0, 20));
}

export const receiptHistory = async (pair: string) => await get<Batch[]>(`history:${pair}`) ?? [];
