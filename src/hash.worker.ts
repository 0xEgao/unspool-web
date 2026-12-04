import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

self.onmessage = async ({ data }: MessageEvent<{ file: Blob; segment: number; parts: boolean }>) => {
  const { file, segment, parts } = data;
  const whole = sha256.create();
  const hashes: string[] = [];
  try {
    for (let start = 0; start < file.size; start += segment) {
      const part = parts ? sha256.create() : null;
      const end = Math.min(start + segment, file.size);
      for (let offset = start; offset < end; offset += 1024 * 1024) {
        const bytes = new Uint8Array(await file.slice(offset, Math.min(offset + 1024 * 1024, end)).arrayBuffer());
        whole.update(bytes);
        part?.update(bytes);
      }
      if (part) hashes.push(bytesToHex(part.digest()));
    }
    self.postMessage({ digest: bytesToHex(whole.digest()), hashes });
  } catch {
    self.postMessage({ error: 'Could not read the file. Select it again or check the archive drive.' });
  }
};
