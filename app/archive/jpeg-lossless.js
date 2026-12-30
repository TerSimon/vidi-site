// DICOM PS3.5 A.4 и ITU T.81, приложение H. Только процесс 14 SV1 (.70),
// один 16-битный канал, без point transform и restart-интервалов.
// Декодируем сохранённые слова UInt16. Знак и окно обрабатывает placeFrame.
export function isLosslessCT(h) {
  return h.transferSyntax === '1.2.840.10008.1.2.4.70' && h.encapsulated === true &&
    h.samples === 1 && h.bitsAllocated === 16 && h.bitsStored === 16 &&
    h.rows * h.columns <= 4096 * 4096;
}

function invalid() { throw new Error('jpeg-invalid'); }

// Пустая Basic Offset Table допустима. Если таблица заполнена, каждый
// указатель должен попасть точно на начало первого Item своего кадра.
// Кадр из одного фрагмента читаем без копии. Составной собираем по одному.
export function* jpegFrames(bytes, h) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = p => v.getUint32(p, true);
  const item = p => {
    if (p + 8 > bytes.length || u32(p) !== 0xe000fffe) invalid();
    const size = u32(p + 4);
    if ((size & 1) || p + 8 + size > bytes.length) invalid();
    return size;
  };
  const table = item(h.pixelAt);
  if (table !== 0 && table !== 4 * h.frames) invalid();
  const first = h.pixelAt + 8 + table;
  let p = first;
  for (let f = 0; f < h.frames; f++) {
    if (table && u32(h.pixelAt + 8 + 4 * f) !== p - first) invalid();
    const start = p;
    let total = 0;
    let last = -1;
    // В каждом Item данные только одного кадра. EOI может оказаться
    // на стыке двух фрагментов, за ним допускается нулевое выравнивание.
    for (;;) {
      const size = item(p);
      total += size;
      if (!size || total > 64 * 1024 * 1024) invalid();
      p += 8 + size;
      const eoi = p - (bytes[p - 1] === 0 ? 3 : 2);
      if (bytes[eoi + 1] === 0xd9 && (eoi < p - size ? last : bytes[eoi]) === 0xff) break;
      last = bytes[p - 1];
    }
    if (p === start + 8 + total) {
      yield bytes.subarray(start + 8, p);
    } else {
      const frame = new Uint8Array(total);
      for (let q = start, offset = 0; q < p;) {
        const n = u32(q + 4);
        frame.set(bytes.subarray(q + 8, q + 8 + n), offset);
        offset += n;
        q += 8 + n;
      }
      yield frame;
    }
  }
  if (p + 8 > bytes.length || u32(p) !== 0xe0ddfffe || u32(p + 4) !== 0) invalid();
}

// Старшие 16 бит потока однозначно задают длину кода и категорию
// разности. Нулевой элемент означает запрещённый префикс.
function readTables(b, p, end, tables) {
  while (p < end) {
    const id = b[p++];
    if (id > 3 || tables[id] || p + 16 > end) invalid();
    const counts = p;
    p += 16;
    const lookup = new Uint16Array(65536);
    let start = 0;
    for (let width = 1; width <= 16; width++) {
      const span = 1 << (16 - width);
      for (let n = b[counts + width - 1]; n > 0; n--) {
        if (p >= end || b[p] > 16 || start + span >= 65536) invalid();
        lookup.fill((width << 8) | b[p++], start, start + span);
        start += span;
      }
    }
    if (!start) invalid();
    tables[id] = lookup;
  }
}

function scan(b, p, table, columns, out) {
  // После EOI в DICOM разрешён один байт выравнивания.
  const end = b.length - (b[b.length - 1] === 0 ? 3 : 2);
  if (end <= p || b[end] !== 0xff || b[end + 1] !== 0xd9) invalid();
  let bits = 0, count = 0;
  function refill() {
    while (count < 16 && p < end) {
      const byte = b[p++];
      if (byte === 0xff && (p >= end || b[p++] !== 0)) invalid();
      bits = (bits << 8) | byte;
      count += 8;
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (count < 16) refill();
    // В последнем слове дополняем нулями только индекс таблицы.
    // Сам код и разность обязаны полностью помещаться в реальные биты.
    const key = count >= 16 ? bits >>> (count - 16) : bits << (16 - count);
    const entry = table[key & 0xffff];
    const width = entry >>> 8;
    if (!width || width > count) invalid();
    count -= width;
    const category = entry & 255;
    let delta = 0;
    if (category === 16) {
      delta = 32768;
    } else if (category) {
      if (count < category) refill();
      if (count < category) invalid();
      count -= category;
      const mask = (1 << category) - 1;
      const value = (bits >>> count) & mask;
      delta = value <= (mask >> 1) ? value - mask : value;
    }
    // SV1 предсказывает по левому пикселю, в начале строки — по верхнему.
    const pred = i === 0 ? 32768 : out[i % columns ? i - 1 : i - columns];
    out[i] = pred + delta;
  }
  if (p !== end || count > 7 || (~bits & ((1 << count) - 1))) invalid();
}

// Сегменты JPEG имеют порядок байт BE независимо от порядка байт DICOM.
export function decodeLossless(b, h, out) {
  const word = p => (b[p] << 8) | b[p + 1];
  if (word(0) !== 0xffd8 || out.length !== h.rows * h.columns) invalid();
  let component = null;
  const tables = [];
  let p = 2;
  while (p < b.length) {
    if (b[p++] !== 0xff) invalid();
    while (b[p] === 0xff) p++;
    const marker = b[p++];
    if (p + 2 > b.length) invalid();
    const length = word(p);
    const end = p + length;
    if (length < 2 || end > b.length) invalid();
    p += 2;
    if (marker === 0xc3) {
      if (component !== null || length !== 11 || b[p] !== 16 ||
          word(p + 1) !== h.rows || word(p + 3) !== h.columns ||
          b[p + 5] !== 1 || b[p + 7] !== 0x11 || b[p + 8] !== 0) invalid();
      component = b[p + 6];
    } else if (marker === 0xc4) {
      readTables(b, p, end, tables);
    } else if (marker === 0xda) {
      const table = tables[b[p + 2] >> 4];
      if (length !== 8 || b[p] !== 1 || b[p + 1] !== component || !table ||
          (b[p + 2] & 15) || b[p + 3] !== 1 || word(p + 4) !== 0) invalid();
      scan(b, end, table, h.columns, out);
      return;
    } else if (marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) {
      invalid();
    }
    p = end;
  }
  invalid();
}
