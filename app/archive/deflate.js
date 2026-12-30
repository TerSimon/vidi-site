// PS3.5 A.5 и A.4.13. RFC 1951 без заголовка zlib. Данные с диска
// поступают синхронно, в том числе внутри FS.close у 7-Zip.
import { invalid } from './frames.js?v=0.9.18';

const CHUNK = 65536;
const MAX_HEADER = 32 * 1024 * 1024;
let wasm;
export async function prepareInflate() {
  if (wasm) return;
  try {
    const { default: create } = await import('./vendor/dicom/inflate.js?v=0.9.18');
    wasm = await create({ print() {}, printErr() {} });
  } catch {
    // Недоступность этого модуля не должна ломать открытие обычных КТ.
    wasm = null;
  }
}

// Вид живёт до следующего next(). Даже большой файл с многими кадрами
// не требует второй копии всего распакованного объёма.
function* inflate(bytes) {
  const m = wasm;
  if (!m) throw new Error('codec-unavailable');
  if (!m._start()) invalid();
  let input = 0, output = 0;
  try {
    input = m._malloc(CHUNK);
    output = m._malloc(CHUNK);
    if (!input || !output) invalid();
    let at = 0;
    for (;;) {
      let size = 0;
      if (!m._left()) {
        size = Math.min(CHUNK, bytes.length - at);
        m.HEAPU8.set(bytes.subarray(at, at + size), input);
        at += size;
      }
      const status = m._pull(input, size, output, CHUNK);
      if (status === -1) invalid();
      const n = status < 0 ? -status - 2 : status;
      if (n) yield m.HEAPU8.subarray(output, output + n);
      if (status < 0) {
        const tail = bytes.length - at + m._left();
        if (tail && !(tail === 1 && bytes[bytes.length - 1] === 0)) invalid();
        return;
      }
    }
  } finally {
    m._free(output);
    m._free(input);
    m._stop();
  }
}

// В первом проходе останавливаемся у Pixel Data. Разбор большого заголовка
// повторяем только при удвоении буфера, чтобы не получить квадратичное время.
export function readDeflatedHeader(source, parse) {
  let header = new Uint8Array(CHUNK);
  let used = 0, checkAt = CHUNK;
  for (const part of inflate(source)) {
    if (used + part.length > header.length) {
      if (header.length >= MAX_HEADER) invalid();
      const larger = new Uint8Array(header.length * 2);
      larger.set(header);
      header = larger;
    }
    header.set(part, used);
    used += part.length;
    if (used >= checkAt) {
      checkAt *= 2;
      const h = parse(header.subarray(0, used));
      if (h?.pixelAt) return h;
    }
  }
  return parse(header.subarray(0, used));
}

export function inflateFrame(frame, dst) {
  let at = 0;
  for (const part of inflate(frame)) {
    if (at + part.length > dst.length) invalid();
    dst.set(part, at);
    at += part.length;
  }
  if (at !== dst.length) invalid();
}

// Во втором проходе читаем также хвост потока, иначе усечённый файл
// мог бы считаться полным. В конце DICOM допустимы и другие элементы.
export function* deflatedFrames(bytes, h) {
  const frameSize = h.rows * h.columns * (h.bitsAllocated / 8);
  const dataSize = frameSize * h.frames;
  if (h.pixelLength !== dataSize + (dataSize & 1)) invalid();
  const frame = new Uint8Array(frameSize);
  let pos = 0, used = 0, count = 0;
  for (const chunk of inflate(bytes.subarray(h.deflatedAt))) {
    let at = Math.max(0, h.pixelAt - pos);
    pos += chunk.length;
    if (pos > h.pixelAt + h.pixelLength + MAX_HEADER) invalid();
    while (at < chunk.length && count < h.frames) {
      const n = Math.min(frameSize - used, chunk.length - at);
      frame.set(chunk.subarray(at, at + n), used);
      at += n;
      used += n;
      if (used === frameSize) {
        yield frame;
        count++;
        used = 0;
      }
    }
  }
  if (count !== h.frames || pos < h.pixelAt + h.pixelLength) invalid();
}
