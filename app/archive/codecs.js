// Декодер выбирается только по Transfer Syntax UID. Все кодеки работают
// локально в Worker, возвращают исходные значения без окна и преобразования в RGB.
import { invalid, endMarker, encapsulatedFrames, decodeRLE } from './frames.js?v=0.9.18';
import { deflatedFrames, inflateFrame } from './deflate.js?v=0.9.18';
export { prepareInflate } from './deflate.js?v=0.9.18';

const prefix = '1.2.840.10008.1.2.';
const syntax = new Map([
  [prefix + '1.99', 'dataset'],
  [prefix + '1.98', 'raw'],
  [prefix + '5', 'rle'],
  [prefix + '8.1', 'deflate'],
]);
for (const n of [50, 51, 57, 70, 80, 81, 90, 91, 110, 111, 112, 201, 202, 203]) {
  syntax.set(prefix + '4.' + n, n);
}

export function codecFor(h) {
  if (!h.compressed) return null;
  const type = syntax.get(h.transferSyntax);
  if (!type || !h.pixelAt || h.samples !== 1 || h.rows * h.columns > 4096 * 4096 ||
      (h.bitsAllocated !== 16 && h.bitsAllocated !== 8) ||
      h.bitsStored < 2 || h.bitsStored > h.bitsAllocated ||
      (h.highBit != null && h.highBit !== h.bitsStored - 1) ||
      (h.photometric && !/^MONOCHROME[12]$/.test(h.photometric)) ||
      (type === 'dataset' ? !h.deflatedAt || h.encapsulated : !h.encapsulated)) return null;
  // 8-битные скриншоты и локализаторы на диске не являются объёмом.
  if (h.bitsAllocated === 8 && (!h.isCT || !h.photometric || /LOCALIZER|SCOUT/.test(h.imageType))) return null;
  if ((type === 50 || type === 111) && (h.bitsStored !== 8 || h.bitsAllocated !== 8 || h.signed)) return null;
  if (type === 51 && (h.signed || ![8, 12].includes(h.bitsStored))) return null;
  if (type === 111 && h.monochrome1) return null;
  const jxl = type === 110 || type === 111 || type === 112;
  return {
    type,
    module: typeof type !== 'number' ? null : jxl ? 'jxl' : 'frames',
    fragmented: typeof type === 'number' && type <= 91,
    mayBeLossy: [50, 51, 81, 91, 111, 112, 203].includes(type),
  };
}

// 7-Zip отдаёт срезы синхронно. Подгружаем только модули выбранной серии
// перед началом второго прохода, а не в обработчике отдельного файла.
export async function loadCodecs(names) {
  const modules = {};
  const options = () => ({
    print() {}, printErr() {},
    locateFile: name => new URL('./vendor/dicom/' + name + '?v=0.9.18', import.meta.url).href,
  });
  try {
    if (names.includes('frames')) {
      const { default: create } = await import('./vendor/dicom/frames.js?v=0.9.18');
      modules.frames = await create(options());
    }
    if (names.includes('jxl')) {
      const { default: create } = await import('./vendor/dicom/jxl.js?v=0.9.18');
      modules.jxl = await create(options());
    }
  } catch {
    throw new Error('codec-unavailable');
  }
  return modules;
}

function decodeWasm(m, type, src, h, out) {
  if (!m) throw new Error('codec-unavailable');
  if (type < 110 || type >= 201) {
    const end = endMarker(src, src.length);
    if (src[end] !== 0xff || src[end + 1] !== 0xd9) invalid();
  }
  let input = 0, output = 0;
  try {
    input = m._malloc(src.length);
    output = m._malloc(out.byteLength);
    if (!input || !output) invalid();
    m.HEAPU8.set(src, input);
    if (!m._decode(type, input, src.length, output, h.columns, h.rows, h.bitsStored, +h.signed)) invalid();
    // После malloc/decode память WASM могла вырасти и сменить buffer.
    out.set(new Uint16Array(m.HEAPU8.buffer, output, out.length));
  } finally {
    m._free(output);
    m._free(input);
  }
}

function rawPixels(src, out, n) {
  const size = out.length * n;
  if (src.length !== size && !((size & 1) && src.length === size + 1 && !src[size])) invalid();
  if (n === 1) out.set(src.subarray(0, size));
  else new Uint8Array(out.buffer, out.byteOffset, out.byteLength).set(src);
}

// Буфер переиспользуется. Вызывающий код сразу переносит один срез на
// его место в объёме, включая правильную перестановку и прореживание.
export function* decodedFrames(bytes, h, modules) {
  const codec = codecFor(h);
  if (!codec) invalid();
  const { type } = codec;
  const frames = type === 'dataset' ? deflatedFrames(bytes, h)
    : encapsulatedFrames(bytes, h, codec.fragmented);
  const n = h.bitsAllocated / 8;
  const out = new Uint16Array(h.rows * h.columns);
  const inflated = type === 'deflate' ? new Uint8Array(out.length * n) : null;
  for (const frame of frames) {
    if (type === 'rle') decodeRLE(frame, n, out);
    else if (type === 'raw' || type === 'dataset') rawPixels(frame, out, n);
    else if (type === 'deflate') {
      inflateFrame(frame, inflated);
      rawPixels(inflated, out, n);
    } else decodeWasm(modules[codec.module], type, frame, h, out);
    normalizeStored(out, h);
    yield out;
  }
}

// Например, -1 может храниться как 0x0fff. Расширяем знак ДО
// гистограммы и прореживания, а лишние биты без знака отбрасываем.
export function normalizeStored(out, h) {
  if (h.bitsStored < 16) {
    const shift = 32 - h.bitsStored;
    if (h.signed) {
      for (let i = 0; i < out.length; i++) out[i] = (out[i] << shift) >> shift;
    } else {
      const mask = (1 << h.bitsStored) - 1;
      for (let i = 0; i < out.length; i++) out[i] &= mask;
    }
  }
}
