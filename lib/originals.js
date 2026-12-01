import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join, basename, extname } from 'node:path';
import { Readable } from 'node:stream';
import { InputError } from './input.js';

export async function retainUpload(stream, directory, filename, maxBytes, ingest) {
  if (Number(stream.headers?.['content-length']) > maxBytes) throw new InputError('Upload exceeds the file size limit.', 413);
  await mkdir(join(directory, 'originals'), { recursive: true, mode: 0o700 });
  const storageName = randomUUID();
  const path = join(directory, 'originals', storageName);
  const file = await open(path, 'wx', 0o600);
  let bytes = 0;
  let saved = false;
  async function* recording() {
    for await (const chunk of stream) {
      if (bytes + chunk.length > maxBytes) throw new InputError('Upload exceeds the file size limit.', 413);
      await file.writeFile(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }
  const input = Readable.from(recording(), { highWaterMark: 1 });
  input.headers = stream.headers;
  try {
    const result = await ingest(input, () => ({ storageName, filename: basename(filename), bytes }));
    saved = true;
    return result;
  } catch (error) {
    input.destroy();
    throw error;
  } finally {
    input.destroy();
    await file.close();
    if (!saved) await rm(path, { force: true });
  }
}

export function originalType(filename) {
  return ({
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
    '.txt': 'text/plain; charset=utf-8',
  })[extname(filename).toLowerCase()] || 'application/octet-stream';
}

// Streams a retained original, honouring a single HTTP byte range so media can seek.
export async function sendOriginal(request, response, original) {
  const info = await stat(original.path);
  if (info.size !== original.bytes) throw new Error('Retained original file size does not match its metadata.');
  let start = 0;
  let end = original.bytes - 1;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) throw new InputError('Invalid file byte range.', 416);
    start = match[1] ? Number(match[1]) : Math.max(0, original.bytes - Number(match[2]));
    end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= original.bytes) throw new InputError('File byte range is unavailable.', 416);
  }
  const file = createReadStream(original.path, { start, end });
  const type = originalType(original.filename);
  const filename = encodeURIComponent(original.filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
  response.writeHead(range ? 206 : 200, {
    'Content-Type': type,
    'Content-Disposition': `${type === 'application/octet-stream' ? 'attachment' : 'inline'}; filename*=UTF-8''${filename}`,
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${original.bytes}` } : {}),
  });
  await pipeline(file, response);
}
