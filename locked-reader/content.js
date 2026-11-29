import { inflate } from './inflate.js';

// A published content file is a 12-byte nonce followed by the AES-GCM ciphertext of zlib-compressed JSON.
const nonceLength = 12;

export function importContentKey(raw) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

async function decompress(bytes) {
  if (typeof DecompressionStream !== 'function') {
    return inflate(bytes);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function openContent(key, file) {
  const bytes = new Uint8Array(file);
  const compressed = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, nonceLength) }, key, bytes.subarray(nonceLength),
  );
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await decompress(new Uint8Array(compressed)));
  return JSON.parse(text);
}
