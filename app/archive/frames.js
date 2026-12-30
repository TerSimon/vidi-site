// PS3.5 A.4. Один DICOM Item содержит данные только одного кадра.
// Таблица смещений указывает на теги Item, а не на сжатые данные.
export function invalid() { throw new Error('compressed-invalid'); }

// Некоторые экспортёры выравнивают нечётную длину JPEG байтом FF.
// Допускаем его только непосредственно после полного маркера FF D9.
export function endMarker(bytes, end) {
  const pad = bytes[end - 1];
  return end - (pad === 0 || pad === 0xff ? 3 : 2);
}

export function* encapsulatedFrames(bytes, h, fragmented) {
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
  const extended = h.extendedOffsets;
  const lengths = h.extendedLengths;
  if (extended || lengths) {
    if (table || extended?.length !== 8 * h.frames || lengths?.length !== 8 * h.frames) invalid();
  }
  // В браузере файл всегда короче 2^53. Смещение вне файла недопустимо.
  function value64(at) {
    const value = u32(at) + u32(at + 4) * 4294967296;
    if (value > bytes.length) invalid();
    return value;
  }
  let p = first;
  for (let f = 0; f < h.frames; f++) {
    if (table && u32(h.pixelAt + 8 + 4 * f) !== p - first) invalid();
    if (extended && value64(extended.dataAt + 8 * f) !== p - first) invalid();
    const start = p;
    let total = 0;
    let last = -1;
    // При непустой таблице маркер FF D9 в метаданных JPEG не должен
    // оборвать кадр, даже когда оказался на границе двух фрагментов.
    const next = table && f + 1 < h.frames ? first + u32(h.pixelAt + 12 + 4 * f) : null;
    for (;;) {
      const size = item(p);
      total += size;
      if (!size || total > 64 * 1024 * 1024) invalid();
      p += 8 + size;
      if (extended) {
        const n = value64(lengths.dataAt + 8 * f);
        if (n !== size && !(n === size - 1 && bytes[p - 1] === 0)) invalid();
      }
      if (!fragmented || extended) break;
      // FF и D9 могут оказаться в разных фрагментах. В конце разрешён
      // один байт для выравнивания. Так читается и пустая таблица.
      const eoi = endMarker(bytes, p);
      const ended = bytes[eoi + 1] === 0xd9 && (eoi < p - size ? last : bytes[eoi]) === 0xff;
      if (next !== null && p > next) invalid();
      if (ended && (next === null || p === next)) break;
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

// PS3.5 Annex G. Сегменты PackBits идут со старшего байта к младшему.
// Каждый сегмент обязан дать ровно один байт на пиксель.
export function decodeRLE(frame, bytesPerSample, out) {
  if (frame.length < 64) invalid();
  const v = new DataView(frame.buffer, frame.byteOffset, 64);
  const offset = i => v.getUint32(4 * (i + 1), true);
  if (v.getUint32(0, true) !== bytesPerSample || offset(0) !== 64) invalid();
  for (let plane = 0; plane < bytesPerSample; plane++) {
    let p = offset(plane);
    const end = plane + 1 === bytesPerSample ? frame.length : offset(plane + 1);
    if (end <= p || end > frame.length || (end & 1)) invalid();
    let i = 0;
    while (i < out.length) {
      if (p >= end) invalid();
      const code = frame[p++];
      if (code === 128) continue;
      const repeat = code > 128;
      const n = repeat ? 257 - code : code + 1;
      if (i + n > out.length || p + (repeat ? 1 : n) > end) invalid();
      for (let count = n; count; count--, i++) {
        const b = frame[repeat ? p : p++];
        out[i] = plane ? (out[i] << 8) | b : b;
      }
      if (repeat) p++;
    }
    while (p < end && frame[p] === 128) p++;
    if (p !== end && !(p + 1 === end && frame[p] === 0)) invalid();
  }
}
