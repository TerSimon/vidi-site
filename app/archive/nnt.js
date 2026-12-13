// Диски NNTViewer 10.3. Раскладка, допуски и ориентация как в NNTDisk.swift.
// Вместо промежуточных DICOM на диске строим опись, во втором проходе отдаём
// по одному кадру. Путь служит только для связи с .vdh внутри текущего архива.
const PIXELS = 0x15;
const decoder = new TextDecoder('utf-16le');

function tag(b, at, schema, name) {
  return b[at] === 255 && b[at+1] === 255 && b[at+2] === schema && b[at+3] === 0 &&
    b[at+4] === name.length && b[at+5] === 0 &&
    Array.from(name).every((c,i) => b[at+6+i] === c.charCodeAt(0));
}

// Для .aNNN проверяем также имя класса: при неизвестной схеме нужен
// явный отказ. Миниатюры и панорамы .vNNN могут иметь ту же сигнатуру.
export function nntKind(path, head) {
  if (head[0] !== 255 || head[1] !== 255) return null;
  if (/\.vdh$/i.test(path) && tag(head, 0, head[2], 'CNNTDoc')) return 'nnt-doc';
  if (/\.a\d{3,}$/i.test(path) && tag(head, 0, head[2], 'CNNTImg')) return 'nnt-slice';
  return null;
}

function readSlice(b) {
  if (!b || b.length < PIXELS || !tag(b, 0, 17, 'CNNTImg')) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const bytes = v.getUint32(17, true);
  const offset = PIXELS + bytes;
  if (v.getUint32(13, true) !== 7 || offset + 0x99 > b.length) return null;
  const t = new DataView(b.buffer, b.byteOffset + offset, 0x99);
  const columns = t.getUint32(4, true), rows = t.getUint32(8, true);
  if (!columns || !rows || columns > 4096 || rows > 4096 || bytes !== columns * rows * 2 ||
      t.getUint16(12, true) !== 16 || t.getUint16(14, true) !== 2 ||
      !tag(b, offset+0x12, 3, 'CParamImmagineRT') ||
      !tag(b, offset+0x34, 1, 'CMatriceRotazione') || t.getUint16(0x6f, true) !== 0x8003) return null;
  // Поддержана только исходная осевая серия, без поворота обеих матриц.
  for (const base of [0x4b, 0x71]) {
    for (let k = 0; k < 9; k++) {
      const x = t.getFloat32(base + 4*k, true);
      if (!Number.isFinite(x) || Math.abs(x - (k%4 === 0 ? 1 : 0)) > 1e-4) return null;
    }
  }
  const voxel = [0x28, 0x2c, 0x30].map(at => t.getFloat32(at, true));
  const z = t.getFloat32(0x95, true);
  if (!voxel.every(x => x >= 0.01 && x <= 5) || !Number.isFinite(z)) return null;
  return { columns, rows, voxel, z, key: 'z:' + z };
}

// Необязательные сведения из CArchive. Не подставляем имя файла вместо ФИО.
function readDocument(b) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  function after(name) {
    for (let i = 0; i <= b.length - name.length; i++) {
      if (b[i] !== name.charCodeAt(0)) continue;
      let j = 1;
      while (j < name.length && b[i+j] === name.charCodeAt(j)) j++;
      if (j === name.length) return i+j;
    }
    return b.length;
  }
  let p = 0;
  function string() {
    if (b[p] !== 255 || b[p+1] !== 254 || b[p+2] !== 255 || p+4 > b.length) return null;
    let n = b[p+3];
    p += 4;
    if (n === 255) {
      if (p+2 > b.length) return null;
      n = view.getUint16(p, true);
      p += 2;
    }
    p += 2*n;
    if (p > b.length) return null;
    return decoder.decode(b.subarray(p-2*n, p)).trim();
  }
  p = after('CDatiAnagraficiPaziente');
  const family = string(), given = string();
  const patientName = family !== null && given !== null ? [family,given].filter(Boolean).join('^') : '';
  p = after('CCoppiaIDPazientiDB');
  const patientID = (string() || '').slice(0,64);
  p = after('CDatiScansioneDoc') + 22;
  let studyDate = '';
  if (string() !== null && string() !== null && string() !== null && p+16 <= b.length) {
    const days = view.getFloat64(p+8, true);
    if (days >= 1 && days < 73051) {
      studyDate = new Date((days - 25569)*86400000).toISOString().slice(0,10).replaceAll('-', '');
    }
  }
  return { patientName, patientID, studyDate };
}

function seriesFor(group) {
  const { slices, uid } = group;
  if (group.invalid || !group.doc || slices.length < 2) throw new Error('nnt-invalid');
  slices.sort((a,b) => a.z-b.z);
  const { columns, rows, voxel, z } = slices[0];
  const [dx,dy,dz] = voxel;
  const step = (slices[slices.length-1].z - z) / (slices.length-1);
  if (Math.abs(step-1) >= 0.01) throw new Error('nnt-invalid');
  const plan = slices.map((s,i) => {
    const expected = z + i*step;
    if (s.columns !== columns || s.rows !== rows || s.voxel.some((x,j) => x !== voxel[j]) ||
        Math.abs(s.z - expected) >= 0.05) throw new Error('nnt-invalid');
    return { key: s.key, instance: i+1, position: [-columns*dx/2, -rows*dy/2, expected*dz] };
  });
  return { uid, description: 'Диск NNTViewer', number: 1, imageType: 'DERIVED\\SECONDARY\\AXIAL',
    rows, columns, bitsAllocated: 16, signed: false, samples: 1, monochrome1: false,
    compressed: false, transferSyntax: '', pixelSpacing: [dy,dx], sliceThickness: dz,
    orientation: [1,0,0,0,1,0], slope: 1, intercept: -1000, slices: plan };
}

export class NNTDisks {
  constructor() {
    this.groups = new Map();
    this.archive = 0;
    this.badSlices = new Set();
  }

  // Если сигнатура крайнего среза повреждена, проверка шага по остальным
  // этого не заметит. Учитываем такие файлы только у известного документа.
  skipped(archive, path) {
    if (/\.a\d{3,}$/i.test(path)) this.badSlices.add(this.key(archive, path));
  }

  key(archive, path) {
    return archive + ':' + path.slice(0, path.lastIndexOf('.'));
  }

  // Обход в обоих проходах одинаков. Разные вложенные архивы могут иметь
  // одинаковые имена файлов. Наружу выходит только порядковый номер серии.
  add(archive, path, kind, bytes, onSlice) {
    const key = this.key(archive, path);
    let group = this.groups.get(key);
    if (!group) {
      group = { uid: 'nnt:' + this.groups.size, slices: [], doc: null, invalid: false };
      this.groups.set(key, group);
    }
    if (kind === 'nnt-doc') {
      if (group.doc || !bytes || !tag(bytes, 0, 27, 'CNNTDoc')) group.invalid = true;
      else group.doc = readDocument(bytes);
      return;
    }
    const slice = readSlice(bytes);
    if (!slice) { group.invalid = true; return; }
    group.slices.push(slice);
    onSlice(group.uid, slice, bytes, PIXELS);
  }

  finish(study, fill) {
    // Не подменяем данные пациента из DICOM сведениями из соседней папки.
    // Диск с несколькими пациентами требует отдельного выбора исследования.
    if (study.series.size || (fill && !fill.seriesUID.startsWith('nnt:'))) return 0;
    if (!this.groups.size) {
      if (fill) throw new Error('nnt-invalid');
      return 0;
    }
    if (this.groups.size !== 1) throw new Error('nnt-multiple');
    const [[key, group]] = this.groups;
    if (this.badSlices.has(key)) throw new Error('nnt-invalid');
    const series = seriesFor(group);
    if (fill) {
      if (fill.seriesUID !== series.uid || fill.filled !== fill.out.d ||
          series.slices.length !== fill.slices || series.slices.some((s,i) => fill.index.get(s.key) !== i)) {
        throw new Error('nnt-invalid');
      }
    } else {
      Object.assign(study, group.doc);
      study.series.set(series.uid, series);
    }
    return series.slices.length;
  }
}
