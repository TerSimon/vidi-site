// Чтение архива или папки КТ в браузере без загрузки всего исследования в память.
//
// ZIP читает zip.js — кусками через BlobReader, распаковка встроенным
// DecompressionStream. Всё остальное (RAR, RAR5, 7z, tar, gz) — 7-Zip в WASM:
// архив подключается через WORKERFS, который читает File срезами прямо с диска.
//
// Память — главное ограничение телефона, поэтому распакованные данные идут не в
// файловую систему, а в Sink. Он смотрит на первые 512 байт файла и решает:
// DICOM, документы и срезы NNT, вложенные архивы собираются в один буфер заранее известного размера,
// всё остальное (программы-просмотрщики, их библиотеки) только считается и
// выбрасывается по мере распаковки.
//
// Наружу уходят только числа. Имена файлов и текст ошибок 7-Zip не передаются:
// в архивах КТ в них часто стоит фамилия пациента.
//
// У каждого найденного DICOM читается заголовок, после чего файл отпускается:
// держать в памяти весь распакованный архив нельзя — это сотни мегабайт сверх
// объёма КТ, который ещё предстоит построить. Из заголовков собирается опись
// серий; пиксели заливаются в объём вторым проходом, уже зная геометрию.
//
// Имя пациента из заголовка на страницу уходит — врач должен видеть, чей
// снимок открыт. Устройство оно при этом не покидает: страница ничего не
// отправляет. А вот имена файлов остаются здесь: в них та же фамилия, и в
// интерфейсе они не нужны.

import './vendor/zip.min.js';
import SevenZip from './vendor/7zz.es6.js';
import { NNTDisks, nntKind } from './nnt.js?v=1.0';
import { codecFor, decodedFrames, loadCodecs, normalizeStored, prepareInflate } from './codecs.js?v=1.0';
import { readDicomHeader } from './dicom.js?v=1.0';

const zip = globalThis.zip;
zip.configure({ useWebWorkers: false });

const MAX_DEPTH = 4;

// Размер памяти последнего экземпляра 7-Zip: Emscripten её наружу не отдаёт,
// поэтому запоминаем память каждого созданного WASM-экземпляра.
let lastWasmMemory = null;
for (const name of ['instantiate', 'instantiateStreaming']) {
  const original = WebAssembly[name];
  WebAssembly[name] = async (...args) => {
    const result = await original.apply(WebAssembly, args);
    lastWasmMemory = (result.instance ?? result).exports?.memory ?? lastWasmMemory;
    return result;
  };
}
const lastWasmHeapMB = () => Math.round((lastWasmMemory?.buffer.byteLength ?? 0) / 1048576);
const HEAD = 512;
// В NNT один кадр до 4096² × 2 байт и служебные поля. Ограничиваем и
// заявленный размер, и фактически распакованные данные отдельного файла.
const MAX_NNT_FILE = 64 * 1024 * 1024;

let stats;
let disks;
let lastPost = 0;

function newStats() {
  return {
    format: '',
    files: 0,
    entriesTotal: 0,
    // Сколько элементов ВЕРХНЕГО уровня архива разобрано до конца, вместе с
    // вложенными архивами. По нему идёт полоса хода: счётчик файлов растёт и
    // от содержимого вложенных, и полоса упиралась в 100 % на первом же.
    topDone: 0,
    warnings: 0,
    dicom: 0,
    nnt: 0,
    dicomBytes: 0,
    truncated: 0,
    unreadable: 0,
    indexFiles: 0,
    duplicates: 0,
    other: 0,
    nested: 0,
    encrypted: 0,
    bytesOut: 0,
    keptBytes: 0,
    largestFile: 0,
    largestKept: 0,
    wasmHeapMB: 0,
    sevenZipRuns: 0,
    readCalls: 0,
    readBytes: 0,
    readMs: 0,
    wasmInitMs: 0,
    listMs: 0,
    extractMs: 0,
    nestedMs: 0,
    firstFileMs: null,
    startedAt: performance.now(),
  };
}

function post(type, extra = {}) {
  const payload = { type, stats: { ...stats, elapsedMs: performance.now() - stats.startedAt }, ...extra };
  if (fill) payload.fill = { filled: fill.filled, total: fill.out.d };
  self.postMessage(payload);
}

// Только для замера на Mac (Chrome с --js-flags=--expose-gc): сборка мусора
// после каждых нескольких файлов показывает, сколько памяти занято на самом деле.
let debugGc = false;

function tick() {
  if (debugGc && stats.files % 10 === 0) globalThis.gc?.();
  const now = performance.now();
  if (now - lastPost > 250) {
    lastPost = now;
    post('progress');
  }
}

function startsWith(bytes, sig, offset = 0) {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (bytes[offset + i] !== sig[i]) return false;
  return true;
}

// Формат по сигнатуре, не по расширению: у архивов из клиник расширение бывает любым.
function detect(head) {
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])) return 'zip';
  if (startsWith(head, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])) return 'rar5';
  if (startsWith(head, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])) return 'rar';
  if (startsWith(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return '7z';
  if (startsWith(head, [0x1f, 0x8b])) return 'gz';
  if (startsWith(head, [0x42, 0x5a, 0x68])) return 'bz2';
  if (startsWith(head, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return 'xz';
  if (startsWith(head, [0x75, 0x73, 0x74, 0x61, 0x72], 257)) return 'tar';
  if (startsWith(head, [0x44, 0x49, 0x43, 0x4d], 128)) return 'dicom';
  return 'unknown';
}

const isArchive = (kind) => kind !== 'dicom' && kind !== 'unknown' && !kind.startsWith('nnt-');

// Приёмник одного распакованного файла. expected — размер из оглавления архива;
// ему не доверяем вслепую: если данных приходит больше, переходим на куски.
class Sink {
  constructor(expected, path, keepArchives = true) {
    this.path = path;
    this.keepArchives = keepArchives;
    this.expected = Number.isFinite(expected) && expected > 0 ? expected : 0;
    this.head = new Uint8Array(HEAD);
    this.headLen = 0;
    this.kind = null;
    this.size = 0;
    this.buffer = null;
    this.chunks = null;
  }

  write(bytes) {
    let data = bytes;
    if (this.kind === null) {
      const take = Math.min(HEAD - this.headLen, data.length);
      this.head.set(data.subarray(0, take), this.headLen);
      this.headLen += take;
      this.size += take;
      data = data.subarray(take);
      if (this.headLen < HEAD) return;
      this.decide();
    }
    if (data.length === 0) return;
    const from = this.size;
    this.size += data.length;
    if (!this.keep) return;
    if (this.kind.startsWith('nnt-') && this.size > MAX_NNT_FILE) {
      this.keep = false;
      this.buffer = this.chunks = null;
      return;
    }
    if (this.buffer && this.size <= this.buffer.length) {
      this.buffer.set(data, from);
      return;
    }
    if (this.buffer) {
      // Оглавление соврало о размере: всё, что уже есть, становится первым куском.
      this.chunks = [this.buffer.subarray(0, from)];
      this.buffer = null;
    }
    this.chunks.push(data.slice());
  }

  decide() {
    const head = this.head.subarray(0, this.headLen);
    this.kind = nntKind(this.path, head) || detect(head);
    this.keep = this.kind === 'dicom' || this.kind.startsWith('nnt-') || (isArchive(this.kind) && this.keepArchives);
    if (this.kind.startsWith('nnt-') && this.expected > MAX_NNT_FILE) this.keep = false;
    if (!this.keep) return;
    if (this.expected >= this.headLen) {
      this.buffer = new Uint8Array(this.expected);
      this.buffer.set(this.head.subarray(0, this.headLen));
    } else {
      this.chunks = [this.head.slice(0, this.headLen)];
    }
  }

  // Возвращает { kind, size, bytes }; bytes есть только у сохраняемых файлов.
  finish() {
    if (this.kind === null) this.decide();
    let bytes = null;
    if (this.keep) {
      if (this.buffer) {
        bytes = this.buffer.subarray(0, this.size);
      } else {
        bytes = new Uint8Array(this.size);
        let at = 0;
        for (const chunk of this.chunks) {
          bytes.set(chunk, at);
          at += chunk.length;
        }
      }
    }
    this.buffer = this.chunks = null;
    return { kind: this.kind, size: this.size, bytes };
  }
}

// Учёт одного файла. Возвращает вложенный архив, чтобы разобрать его после
// текущего: рекурсия внутри callMain 7-Zip невозможна.
function account(item, archive, path) {
  const { kind, size, bytes } = item;
  if (kind === 'unknown') disks.skipped(archive, path);
  if (size === 0) return null;
  stats.files++;
  stats.bytesOut += size;
  if (size > stats.largestFile) stats.largestFile = size;
  if (stats.firstFileMs === null) stats.firstFileMs = performance.now() - stats.startedAt;
  if (bytes) {
    stats.keptBytes += bytes.length;
    if (bytes.length > stats.largestKept) stats.largestKept = bytes.length;
  }
  if (kind.startsWith('nnt-')) {
    if (kind === 'nnt-slice') stats.nnt++;
    disks.add(archive, path, kind, bytes, placeNNT);
    return null;
  }
  if (kind === 'dicom') {
    stats.dicom++;
    stats.dicomBytes += size;
    handleDicom(item);
    return null;
  }
  if (isArchive(kind)) {
    stats.nested++;
    return bytes;
  }
  stats.other++;
  return null;
}

// Опись: серии по SeriesInstanceUID, внутри — срезы без повторов.
let study;

function newStudy() {
  return { patientName: '', patientID: '', studyDate: '', studyUID: '', series: new Map() };
}

const differs = (a, b) => a && b && a !== b;
const comparableName = s => s.replace(/[\s^]+/g, ' ').trim().toUpperCase();

/**
 * Заголовок прочитан — данные снимка больше не нужны. Ссылку на bytes здесь не
 * сохраняем: как только функция вернулась, распакованный файл освобождается.
 */
function handleDicom({ bytes, size, header, source }) {
  if (!bytes || bytes.length === 0) return;
  // 7-Zip может закрыть поток раньше времени; тогда «найден снимок» было бы
  // неправдой. У обычного файла на диске пока прочитан только заголовок.
  if (!source && bytes.length < size) { stats.truncated++; return; }

  let h;
  try {
    h = header ?? readDicomHeader(bytes);
  } catch (e) {
    if (e?.message === 'codec-unavailable' || e?.message === 'compressed-invalid') {
      study.readError = e.message;
    }
    h = null;
  }
  if (!h) { stats.unreadable++; return; }
  // Оглавление архива или файл проекта просмотрщика — не срез: в опись они не
  // идут и тревоги не вызывают.
  if (h.service) { stats.indexFiles++; return; }

  // На диске могут лежать соседние исследования. Экран выбора серии
  // показывает одно имя и одну дату. Не приписываем их другим снимкам,
  // даже если у них совпали SeriesInstanceUID или SOPInstanceUID.
  if (stats.format === 'folder') {
    if (differs(study.studyUID, h.studyUID) || differs(study.patientID, h.patientID) ||
        differs(study.studyDate, h.studyDate) ||
        differs(comparableName(study.patientName), comparableName(h.patientName))) {
      throw new Error('folder-mixed');
    }
  }

  // Не разворачиваем ошибочный Number of Frames в миллионы записей.
  if (h.frames > 65536 || (h.encapsulated && h.frames > h.pixelLength / 8)) {
    stats.unreadable++;
    if (h.compressed) study.readError = 'compressed-invalid';
    return;
  }

  if (!study.patientName && h.patientName) study.patientName = h.patientName;
  if (!study.patientID && h.patientID) study.patientID = h.patientID;
  if (!study.studyDate && h.studyDate) study.studyDate = h.studyDate;
  if (!study.studyUID && h.studyUID) study.studyUID = h.studyUID;
  if (fill) { fillSlice(bytes, h, size, source); return; }

  // Серия без UID — своя на файл: склеивать такие в одну значит смешать
  // снимки разных исследований.
  const key = h.seriesUID || `no-uid-${stats.dicom}`;
  let series = study.series.get(key);
  if (!series) {
    series = {
      uid: key,
      description: h.seriesDescription,
      number: h.seriesNumber,
      imageType: h.imageType,
      rows: h.rows, columns: h.columns,
      bitsAllocated: h.bitsAllocated,
      signed: h.signed,
      samples: h.samples,
      monochrome1: h.monochrome1,
      compressed: h.compressed,
      bitsStored: h.bitsStored,
      codecs: new Set(),
      unsupported: false,
      inconsistent: false,
      lossy: false,
      mayBeLossy: false,
      transferSyntax: h.transferSyntax,
      pixelSpacing: h.pixelSpacing,
      sliceThickness: h.sliceThickness,
      orientation: h.orientation,
      slope: h.slope,
      intercept: h.intercept,
      sops: new Set(),
      slices: [],
    };
    study.series.set(key, series);
  }

  // Повтор того же SOP Instance UID — это один и тот же срез, пересохранённый
  // в архиве дважды. В объёме он стал бы лишним слоем.
  if (h.sopUID) {
    if (series.sops.has(h.sopUID)) { stats.duplicates++; return; }
    series.sops.add(h.sopUID);
  }

  // Смешанную серию нельзя разрешить по первому удачному файлу.
  series.compressed ||= h.compressed;
  const codec = codecFor(h);
  series.unsupported ||= h.compressed && !codec;
  series.lossy ||= h.lossy;
  series.mayBeLossy ||= !!codec?.mayBeLossy;
  if (codec?.module) series.codecs.add(codec.module);
  series.inconsistent ||= !!h.inconsistent || h.columns !== series.columns || h.rows !== series.rows ||
    h.bitsAllocated !== series.bitsAllocated || h.bitsStored !== series.bitsStored ||
    h.signed !== series.signed || h.samples !== series.samples || h.monochrome1 !== series.monochrome1 ||
    h.slope !== series.slope || h.intercept !== series.intercept ||
    (!h.compressed && (h.encapsulated || h.bitsAllocated !== 16 || h.samples !== 1));

  if (h.frames > 1) {
    // Enhanced CT: весь объём в одном файле. Каждый кадр — свой срез со своим
    // положением; без положений по кадрам их нет вовсе (см. dicom.js), и
    // порядок держится на номере — как разворачивает такие файлы Mac.
    const base = Number.isFinite(h.instanceNumber) ? h.instanceNumber : 0;
    for (let f = 0; f < h.frames; f++) {
      series.slices.push({
        key: frameKey(h, f),
        sop: h.sopUID,
        instance: base + f,
        position: h.framePositions?.[f] ?? null,
        frames: 1,
      });
    }
    return;
  }

  series.slices.push({
    key: sliceKey(h),
    sop: h.sopUID,
    instance: h.instanceNumber,
    position: h.position,
    frames: h.frames,
    pixelAt: h.pixelAt,
    pixelLength: h.pixelLength,
  });
}

/**
 * Чем срез опознаётся во втором проходе. Имён файлов у нас нет и не будет —
 * в них фамилия пациента, — поэтому срез называет себя сам, своим UID из
 * заголовка. Экспорты без UID встречаются, для них остаётся номер в серии.
 */
function sliceKey(h) {
  if (h.sopUID) return h.sopUID;
  if (Number.isFinite(h.instanceNumber)) return 'i' + h.instanceNumber;
  return '';
}

/** Ключ кадра многокадрового файла: UID файла плюс номер кадра. */
function frameKey(h, f) {
  return sliceKey(h) + '#' + f;
}

// ─── Второй проход: объём ──────────────────────────────────────────────────
//
// Первый проход прочитал только заголовки — 587 МБ снимков в памяти телефона
// не удержать. Теперь, зная геометрию, архив читается второй раз, и пиксели
// выбранной серии ложатся сразу на своё место в объёме. В памяти при этом
// лежит один объём, а не объём плюс распакованный архив.
//
// Срез узнаётся по своему UID из заголовка, а не по имени файла: имён у нас
// нет намеренно.

let fill = null;

function startFill(plan) {
  const { columns, rows, slices, stepXY, stepZ } = plan;
  const w = Math.ceil(columns / stepXY);
  const h = Math.ceil(rows / stepXY);
  const d = Math.ceil(slices / stepZ);
  fill = {
    ...plan,
    out: { w, h, d },
    data: new Uint16Array(w * h * d),
    // Куда класть срез: ключ → номер в отсортированном порядке.
    index: new Map(plan.order.map((key, i) => [key, i])),
    placed: new Set(),
    // Для автоматического окна: гистограмма значений по 16 на корзину.
    // Считать её потом отдельным проходом по объёму — это ещё 66 миллионов
    // чтений, а здесь значения уже в руках.
    //
    // Корзины покрывают и знаковый размах (−32768…32767), и беззнаковый
    // (0…65535): 6144 штуки от −32768 до 65535. Прежние 4096 кончались на
    // 32767, и яркие точки беззнаковых снимков молча выпадали из окна. Номер
    // корзины переводится в значение той же формулой, что и раньше.
    histogram: new Uint32Array(6144),
    filled: 0,
    skipped: 0,
  };
}

// Недостача пикселей, которую прощаем, байт. Vatech/Picasso пишут в заголовке
// полный размер, а последние 0…2 нулевых байта в файл не кладут; на Mac это
// лечится добивкой нулями до 16 байт — так же и здесь. Без неё такой срез
// пропускался, и у этих аппаратов не ложился ни один.
const SHORT_TOLERANCE = 16;

/** Кладёт пиксели одного файла в объём: один срез или все кадры многокадрового. */
function fillSlice(bytes, h, size, source) {
  if ((h.seriesUID || 'no-uid-' + stats.dicom) !== fill.seriesUID) return;

  // Ошибка внутри FS.close была бы перехвачена 7-Zip и стала бы ARC-4.
  // Запоминаем отказ до конца распаковки. Частичный объём не отдаём.
  if (fill.readError) return;
  if (h.compressed) {
    fill.compressed = true;
    try {
      fillCompressed(bytes, h);
    } catch (e) {
      fill.readError = e?.message === 'codec-unavailable' ? 'codec-unavailable' : 'compressed-invalid';
    }
    return;
  }

  const frames = h.frames > 1 ? h.frames : 1;
  const frameBytes = h.rows * h.columns * 2;
  // pixelAt 0 — пикселей в файле не нашлось: читать с начала файла значило бы
  // положить в объём заголовок вместо снимка.
  const usable = h.rows === fill.rows && h.columns === fill.columns &&
    h.bitsAllocated === 16 && h.samples === 1 && !h.compressed && !h.encapsulated && h.pixelAt > 0;
  // Сколько байт пикселей реально лежит в файле после начала элемента.
  const avail = Math.max(0, size - h.pixelAt);

  for (let f = 0; f < frames; f++) {
    const at = fill.index.get(frames > 1 ? frameKey(h, f) : sliceKey(h));
    if (at === undefined) { fill.skipped++; continue; }
    // Повтор того же среза: первый уже лёг, второй только затёр бы его собой.
    if (fill.placed.has(at)) continue;
    const offset = f * frameBytes;
    const have = Math.min(frameBytes, Math.max(0, avail - offset));
    if (!usable || frameBytes - have > (fill.compressed ? 0 : SHORT_TOLERANCE)) {
      fill.skipped++;
      continue;
    }
    if (at % fill.stepZ !== 0) { fill.placed.add(at); continue; }
    const k = at / fill.stepZ;
    if (k >= fill.out.d) continue;

    // В папке несжатый многокадровый DICOM можно читать по одному кадру,
    // включая случай, когда исходный файл больше доступной памяти.
    const start = h.pixelAt + offset;
    const frame = source ? folderBytes(source, start, start + have) : bytes;
    let src = sourceView(frame, source ? 0 : start, h.rows * h.columns, h.bigEndian, have);
    // В смешанных сериях применяем одинаковое расширение знака ко всем кадрам.
    if (fill.compressed && h.bitsStored > 0 && h.bitsStored < 16) {
      src = src.slice();
      normalizeStored(src, h);
    }
    placeFrame(src, h, k);
    fill.placed.add(at);
    fill.filled++;
  }
  tick();
}

// Повторно используем один буфер среза. Порядок, прореживание и
// гистограмма остаются теми же, что у несжатого DICOM.
function fillCompressed(bytes, h) {
  if (h.rows !== fill.rows || h.columns !== fill.columns || h.inconsistent) throw new Error('compressed-invalid');
  let f = 0;
  for (const pixels of decodedFrames(bytes, h, fill.modules)) {
    const at = fill.index.get(h.frames > 1 ? frameKey(h, f) : sliceKey(h));
    f++;
    if (at === undefined || fill.placed.has(at)) continue;
    if (at % fill.stepZ === 0) {
      placeFrame(pixels, h, at / fill.stepZ);
      fill.filled++;
    }
    fill.placed.add(at);
    tick();
  }
}

// NNT хранит строки снизу вверх. Переворачиваем ДО прореживания,
// столбцы остаются на месте. Нечётное смещение 0x15 прочтёт sourceView.
function placeNNT(uid, slice, bytes, offset) {
  if (!fill || uid !== fill.seriesUID || slice.columns !== fill.columns || slice.rows !== fill.rows) return;
  const at = fill.index.get(slice.key);
  if (at === undefined || at % fill.stepZ !== 0 || fill.placed.has(at)) return;
  const src = sourceView(bytes, offset, slice.rows * slice.columns, false);
  placeFrame(src, slice, at / fill.stepZ, true);
  fill.placed.add(at);
  fill.filled++;
}

/** Один кадр — в объём, с уменьшением и гистограммой. */
function placeFrame(src, h, k, flipRows = false) {
  const { w, h: oh } = fill.out;
  const step = fill.stepXY;
  const out = fill.data;
  const hist = fill.histogram;
  const signed = h.signed;
  const base = k * w * oh;

  for (let jo = 0; jo < oh; jo++) {
    const row = (flipRows ? h.rows - 1 - jo * step : jo * step) * h.columns;
    const dst = base + jo * w;
    for (let io = 0; io < w; io++) {
      const v = src[row + io * step];
      out[dst + io] = v;
      // Гистограмма по значению со знаком: у части аппаратов размах уходит
      // в минус, и окно по беззнаковому виду встало бы не туда.
      const d = signed && v >= 32768 ? v - 65536 : v;
      hist[(d + 32768) >> 4]++;
    }
  }
}

/**
 * Пиксели среза как 16-битные значения. Быстрый путь — без копии, прямо по
 * памяти файла; он требует чётного смещения, прямого порядка байт и полного
 * кадра. Иначе — копия, у которой недостающий хвост остаётся нулями.
 */
function sourceView(bytes, at, count, bigEndian, have = count * 2) {
  const start = bytes.byteOffset + at;
  if (have >= count * 2 && !bigEndian && start % 2 === 0) {
    return new Uint16Array(bytes.buffer, start, count);
  }
  const n = Math.min(count, Math.floor(have / 2));
  const view = new DataView(bytes.buffer, start, n * 2);
  const copy = new Uint16Array(count);
  for (let i = 0; i < n; i++) copy[i] = view.getUint16(i * 2, !bigEndian);
  return copy;
}

/** Насколько серия похожа на ту самую КТ, а не на служебный экспорт. */
function seriesRank(s) {
  let rank = 0;
  // 16 бит и много срезов — признак объёма, а не пары скриншотов, которые
  // Sidexis кладёт рядом и которые раньше открывались вместо исследования.
  if (s.bitsAllocated === 16) rank += 100;
  if (s.slices.length >= 10) rank += 100;
  if (/ORIGINAL/.test(s.imageType)) rank += 20;
  if (/PRIMARY/.test(s.imageType)) rank += 10;
  // Производные пересчёты (корональная, сагиттальная развёртка) бывают крупнее
  // исходной серии, но открывать надо исходную.
  if (/DERIVED|SECONDARY|REFORMAT/.test(s.imageType)) rank -= 40;
  return rank;
}

/** Опись для страницы: без множеств и без списков срезов. */
function studySummary() {
  const list = [...study.series.values()].map((s) => ({
    uid: s.uid,
    description: s.description,
    number: s.number,
    slices: s.slices.length,
    rows: s.rows,
    columns: s.columns,
    bitsAllocated: s.bitsAllocated,
    imageType: s.imageType,
    signed: s.signed,
    samples: s.samples,
    monochrome1: s.monochrome1,
    slope: s.slope,
    intercept: s.intercept,
    compressed: s.compressed,
    codecs: [...(s.codecs ?? [])],
    unsupported: s.unsupported,
    inconsistent: s.compressed && s.inconsistent,
    lossy: s.lossy,
    mayBeLossy: s.mayBeLossy,
    transferSyntax: s.transferSyntax,
    pixelSpacing: s.pixelSpacing,
    sliceThickness: s.sliceThickness,
    orientation: s.orientation,
    // План для второго прохода: чем срез себя назовёт и где он лежит.
    // Порядок здесь тот, в каком срезы попались в архиве; раскладывает их
    // по местам геометрия, по положению в пространстве.
    plan: s.slices.map((x) => ({ key: x.key, instance: x.instance, position: x.position })),
    rank: seriesRank(s),
  }));
  list.sort((a, b) => b.rank - a.rank || b.slices - a.slices);
  return {
    patientName: study.patientName,
    patientID: study.patientID,
    studyDate: study.studyDate,
    series: list,
  };
}

class SinkWriter extends zip.Writer {
  constructor(path) { super(); this.path = path; }
  init(size) {
    super.init();
    this.sink = new Sink(size, this.path);
  }
  writeUint8Array(array) {
    this.sink.write(array);
  }
  getData() {
    return this.sink.finish();
  }
}

async function readZip(source, depth) {
  const archive = ++disks.archive;
  const reader = source instanceof Uint8Array
    ? new zip.Uint8ArrayReader(source)
    : new zip.BlobReader(source);
  const zipReader = new zip.ZipReader(reader, {
    checkSignature: true,
    // Диски Windows встречаются с путями вида \Viewer\file. В памяти
    // считаем их от корня ZIP. Проверка zip.js выполняется после этой
    // нормализации и по-прежнему отвергает .., UNC и пути с буквой диска.
    normalizeFilename(path) {
      if (!/^\\[^\\/]/.test(path) || /[:\0]/.test(path)) return path;
      return path.slice(1).replaceAll('\\', '/');
    },
  });
  try {
    const entries = await zipReader.getEntries();
    if (depth === 0) stats.entriesTotal = entries.filter((e) => !e.directory).length;
    for (const entry of entries) {
      if (entry.directory) continue;
      if (entry.encrypted) {
        disks.skipped(archive, entry.filename);
        stats.encrypted++;
        if (depth === 0) stats.topDone++;
        continue;
      }
      const result = await entry.getData(new SinkWriter(entry.filename), { checkSignature: true });
      const inner = account(result, archive, entry.filename);
      tick();
      // Вложенный архив разбираем сразу: иначе все вложенные копились бы в памяти
      // до конца внешнего архива.
      if (inner) await readAny(inner, depth + 1);
      if (depth === 0) stats.topDone++;
    }
  } finally {
    await zipReader.close();
  }
}

function sevenZipError(code) {
  if (code === 1) return 'warning';
  if (code === 2) return 'fatal';
  if (code === 7) return 'command';
  if (code === 8) return 'memory';
  return `code-${code}`;
}

async function newSevenZip(onLine) {
  const started = performance.now();
  const module = await SevenZip({
    locateFile: (path) => new URL(`./vendor/${path}`, import.meta.url).href,
    print: onLine ?? (() => {}),
    printErr: () => {},
  });
  stats.wasmInitMs += performance.now() - started;
  return module;
}

// Сколько читать с диска за раз. WORKERFS на каждое обращение 7-Zip делает
// отдельное синхронное чтение File; оглавление RAR — это тысячи мелких чтений
// заголовков по всему архиву, и на iPhone каждое такое чтение дорогое.
// Блок читается один раз, мелкие обращения обслуживаются из него.
let readAheadBytes = 16 * 1048576;

function mountArchive(module, blob, name) {
  const FS = module.FS;
  FS.mkdir('/in');
  // Новый File на тех же данных не копирует их: браузер хранит ссылку на исходный.
  FS.mount(module.WORKERFS, { files: [new File([blob], name)] }, '/in');

  const reader = new FileReaderSync();
  module.WORKERFS.stream_ops.read = (stream, buffer, offset, length, position) => {
    const node = stream.node;
    if (position >= node.size) return 0;
    const end = Math.min(node.size, position + length);
    let cache = node.vidiCache;
    if (!cache || position < cache.start || end > cache.start + cache.bytes.length) {
      const blockEnd = Math.min(node.size, position + Math.max(length, readAheadBytes));
      const started = performance.now();
      const block = reader.readAsArrayBuffer(node.contents.slice(position, blockEnd));
      stats.readMs += performance.now() - started;
      stats.readCalls++;
      stats.readBytes += block.byteLength;
      cache = { start: position, bytes: new Uint8Array(block) };
      node.vidiCache = cache;
    }
    buffer.set(cache.bytes.subarray(position - cache.start, end - cache.start), offset);
    return end - position;
  };
}

// Путь элемента так, как 7-Zip создаёт его при распаковке: без «./», с «/».
function normalizePath(path) {
  return path.replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.').join('/');
}

// Оглавление архива: размер каждого файла (приёмник выделяет буфер один раз) и
// точное имя элемента — по нему второй проход достаёт вложенный архив.
// 7-Zip читает оглавление без распаковки, поэтому это быстро даже для RAR.
//
// Заодно — какие элементы зашифрованы: 7-Zip пишет «Encrypted = +» после
// размера. Без пароля такие элементы не распаковать, и 7-Zip отвечает на них
// ошибкой — архив под паролем выглядел бы испорченным.
async function listEntries(blob, name) {
  const entries = new Map();
  let path = null;
  let last = null;
  const module = await newSevenZip((line) => {
    const at = line.indexOf('Path = ');
    if (at !== -1) path = line.slice(at + 7);
    else if (line.startsWith('Size = ') && path !== null) {
      last = { size: Number(line.slice(7)) || 0, itemPath: path, encrypted: false };
      entries.set(normalizePath(path), last);
      path = null;
    } else if (line.startsWith('Encrypted = +') && last) {
      last.encrypted = true;
    }
  });
  mountArchive(module, blob, name);
  try {
    module.callMain(['l', '-slt', '-ba', '-bsp0', `/in/${name}`, '-pvidi-no-password']);
  } catch {
    // без оглавления файлы собираются из кусков, а вложенные архивы держатся в памяти
  }
  return entries;
}

/** Читает кусок архива: и из File, и из уже распакованного буфера. */
function readRange(source, from, to) {
  const end = Math.min(to, source.size ?? source.length);
  if (from >= end) return new Uint8Array(0);
  if (source instanceof Uint8Array) return source.subarray(from, end);
  return new Uint8Array(new FileReaderSync().readAsArrayBuffer(source.slice(from, end)));
}

/**
 * Зашифровано ли само оглавление архива (7z -mhe, RAR -hp). Такой архив 7-Zip
 * без пароля даже не перечисляет — падает молча, без кода и без текста, и
 * отличить его от испорченного можно только по заголовку. Ошибка здесь стоит
 * мало: не распознали — архив, как и раньше, назовётся повреждённым.
 */
function headerEncrypted(source, kind) {
  try {
    if (kind === '7z') {
      // Стартовый заголовок: смещение и размер основного заголовка. Если он
      // закодирован (0x17) и среди кодеков есть AES (06 F1 07 01) — зашифрован.
      const start = readRange(source, 0, 32);
      if (start.length < 32) return false;
      const v = new DataView(start.buffer, start.byteOffset, 32);
      const offset = Number(v.getBigUint64(12, true));
      const size = Number(v.getBigUint64(20, true));
      if (!(size > 0) || size > 1 << 20) return false;
      const next = readRange(source, 32 + offset, 32 + offset + size);
      if (next.length < 1 || next[0] !== 0x17) return false;
      for (let i = 0; i + 4 <= next.length; i++) {
        if (next[i] === 0x06 && next[i + 1] === 0xf1 && next[i + 2] === 0x07 && next[i + 3] === 0x01) return true;
      }
      return false;
    }
    if (kind === 'rar5') {
      // Сразу за подписью — заголовок шифрования (тип 4), если оглавление закрыто.
      const head = readRange(source, 8, 40);
      let at = 4;                                 // CRC32
      const vint = () => {
        let value = 0, shift = 0;
        while (at < head.length) {
          const b = head[at++];
          value += (b & 0x7f) * 2 ** shift;
          if (!(b & 0x80)) return value;
          shift += 7;
        }
        return -1;
      };
      if (vint() < 0) return false;               // размер заголовка
      return vint() === 4;                        // тип заголовка
    }
    if (kind === 'rar') {
      // RAR 4: главный заголовок (0x73) с флагом 0x0080 — «заголовки зашифрованы».
      const head = readRange(source, 7, 12);
      return head.length === 5 && head[2] === 0x73 && (head[3] & 0x80) !== 0;
    }
  } catch (e) {
    return false;
  }
  return false;
}

// Перехват записи 7-Zip в /out: данные идут в Sink, а не в файловую систему.
// onFile(entryPath, result) вызывается, когда 7-Zip закрывает файл.
// keepArchives(entryPath) решает, держать ли вложенный архив в памяти.
function interceptOutput(module, entries, keepArchives, onFile) {
  const FS = module.FS;
  FS.mkdir('/out');
  const original = { open: FS.open, write: FS.write, llseek: FS.llseek, ftruncate: FS.ftruncate, close: FS.close };

  FS.open = (path, flags, mode) => {
    const stream = original.open.call(FS, path, flags, mode);
    const writable = typeof flags === 'string' ? /[wa+]/.test(flags) : (flags & 3) !== 0;
    if (writable && stream.path?.startsWith('/out/') && FS.isFile(stream.node.mode)) {
      const entryPath = normalizePath(stream.path.slice('/out/'.length));
      stream.vidiSink = new Sink(entries.get(entryPath)?.size, entryPath, keepArchives(entryPath));
    }
    return stream;
  };
  FS.write = (stream, buffer, offset, length, position, canOwn) => {
    const sink = stream.vidiSink;
    if (!sink) return original.write.call(FS, stream, buffer, offset, length, position, canOwn);
    const at = typeof position === 'number' ? position : stream.position;
    if (at !== sink.size) throw new FS.ErrnoError(29); // ESPIPE: пишем только подряд
    // buffer — это куча WASM, которую 7-Zip переиспользует: Sink копирует данные.
    sink.write(buffer.subarray(offset, offset + length));
    if (typeof position !== 'number') stream.position += length;
    return length;
  };
  FS.llseek = (stream, offset, whence) => {
    const sink = stream.vidiSink;
    if (!sink) return original.llseek.call(FS, stream, offset, whence);
    const base = whence === 1 ? stream.position : whence === 2 ? sink.size : 0;
    stream.position = base + offset;
    return stream.position;
  };
  FS.ftruncate = (fd, length) => {
    const stream = FS.getStream(fd);
    if (stream?.vidiSink) {
      if (length > stream.vidiSink.expected && stream.vidiSink.kind === null) stream.vidiSink.expected = length;
      return;
    }
    return original.ftruncate.call(FS, fd, length);
  };
  FS.close = (stream) => {
    const sink = stream.vidiSink;
    const path = stream.path;
    stream.vidiSink = null;
    original.close.call(FS, stream);
    if (sink) onFile(normalizePath(path.slice('/out/'.length)), sink.finish());
  };
}

/**
 * Запуск 7-Zip. Код 1 — предупреждение (лишние данные в конце архива и тому
 * подобное): всё распакованное при этом цело, и выбрасывать найденные снимки
 * из-за него нельзя. Код 2 прощается, только если архив содержит зашифрованные
 * элементы (`encrypted`): это 7-Zip так отвечает на пароль-заглушку, а
 * незашифрованное он распаковал.
 */
function runSevenZip(module, args, { encrypted = false } = {}) {
  let code;
  try {
    // Пароль-заглушка: без него 7-Zip ждёт ввода и зависает на зашифрованном архиве.
    code = module.callMain([...args, '-pvidi-no-password', '-bso0', '-bsp0']);
  } catch (e) {
    code = typeof e?.status === 'number' ? e.status : -1;
  }
  stats.sevenZipRuns++;
  stats.wasmHeapMB = Math.max(stats.wasmHeapMB, lastWasmHeapMB());
  if (code === 1) { stats.warnings++; return; }
  if (code === 2 && encrypted) return;
  if (code !== 0) throw new Error(`7z:${sevenZipError(code)}`);
}

// Два прохода. Первый распаковывает всё, но вложенные архивы только запоминает
// по пути, не держа их в памяти: внутри callMain нельзя дождаться разбора
// вложенного архива, а копить их все до конца — это сотни мегабайт. Второй
// проход достаёт вложенные архивы по одному и сразу разбирает.
async function readWith7z(source, depth, kind) {
  // Оглавление под паролем: 7-Zip без пароля не прочтёт в таком архиве ничего.
  // Считаем его зашифрованным и идём дальше — во внешнем архиве могут быть и
  // открытые снимки, а если их нет, врач услышит «под паролем», а не «испорчен».
  if (headerEncrypted(source, kind)) {
    stats.encrypted++;
    if (depth === 0) stats.topDone++;
    return;
  }

  const blob = source instanceof Uint8Array ? new Blob([source]) : source;
  const name = `archive.${kind === 'rar5' ? 'rar' : kind}`;
  let phase = performance.now();
  const entries = await listEntries(blob, name);
  // Папки и пустые файлы в оглавлении есть, а до учёта не доходят: считаем
  // только то, что даст файл, иначе полоса не дойдёт до конца.
  if (depth === 0) stats.entriesTotal = [...entries.values()].filter((e) => e.size > 0).length;
  const encrypted = [...entries.values()].filter((e) => e.encrypted).length;
  stats.encrypted += encrypted;
  stats.listMs += performance.now() - phase;
  phase = performance.now();

  // Вложенный архив, которого нет в оглавлении, второй проход не найдёт —
  // такой держим в памяти сразу, как в простом варианте.
  const archive = ++disks.archive;
  for (const [path, entry] of entries) {
    if (entry.encrypted || !entry.size) disks.skipped(archive, path);
  }
  const laterPaths = [];
  const inMemory = [];
  const first = await newSevenZip();
  mountArchive(first, blob, name);
  interceptOutput(first, entries, (path) => !entries.has(path), (path, result) => {
    const inner = account(result, archive, path);
    if (inner) inMemory.push(inner);
    else if (isArchive(result.kind) && !entries.get(path)?.encrypted) laterPaths.push(path);
    // Отложенный вложенный архив засчитается, когда будет разобран.
    else if (depth === 0 && result.size > 0) stats.topDone++;
    tick();
  });
  runSevenZip(first, ['x', `/in/${name}`, '-o/out', '-y'], { encrypted: encrypted > 0 });
  stats.extractMs += performance.now() - phase;

  for (const inner of inMemory.splice(0)) await readAny(inner, depth + 1);

  for (const path of laterPaths) {
    let inner = null;
    phase = performance.now();
    const module = await newSevenZip();
    mountArchive(module, blob, name);
    interceptOutput(module, entries, () => true, (_, result) => { inner = result.bytes; });
    // -spd: имя — это имя, а не маска; в именах бывают [ ] и *.
    runSevenZip(module, ['x', `/in/${name}`, '-o/out', '-y', '-spd', entries.get(path).itemPath]);
    if (!inner) throw new Error('nested-missing');
    stats.nestedMs += performance.now() - phase;
    await readAny(inner, depth + 1);
    if (depth === 0) stats.topDone++;
  }
}

async function readAny(source, depth) {
  if (depth > MAX_DEPTH) throw new Error('too-deep');
  const head = source instanceof Uint8Array
    ? source.subarray(0, HEAD)
    : new Uint8Array(new FileReaderSync().readAsArrayBuffer(source.slice(0, HEAD)));
  const kind = detect(head);
  if (depth === 0) stats.format = kind;
  if (kind === 'zip') return readZip(source, depth);
  if (kind === 'dicom') {
    // Одиночный файл DICOM, выбранный вместо архива. Раньше он только
    // считался и не читался — врач получал «снимки есть, но не прочитались».
    // Для объёма это имеет смысл, когда файл многокадровый (enhanced CT).
    const bytes = source instanceof Uint8Array
      ? source
      : new Uint8Array(new FileReaderSync().readAsArrayBuffer(source));
    if (depth === 0) stats.entriesTotal = 1;
    account({ kind, size: bytes.length, bytes });
    if (depth === 0) stats.topDone++;
    return;
  }
  if (kind === 'unknown') throw new Error('unknown-format');
  return readWith7z(source, depth, kind);
}

// Выбранные File доступны обоим проходам. Читаем только нужный диапазон,
// путь и системные сообщения об ошибках чтения на страницу не отправляем.
function folderBytes(file, start, end) {
  const before = performance.now();
  let bytes;
  try {
    bytes = readRange(file, start, end);
  } catch (e) {
    throw new Error(e instanceof RangeError ? '7z:memory' : 'folder-read');
  }
  if (bytes.length !== Math.min(end, file.size) - start) throw new Error('folder-read');
  stats.readCalls++;
  stats.readBytes += bytes.length;
  stats.readMs += performance.now() - before;
  return bytes;
}

function folderItem(file, path) {
  const size = file.size;
  let bytes = folderBytes(file, 0, 65536);
  const kind = nntKind(path, bytes) || detect(bytes);
  if (kind === 'dicom') {
    // У большинства срезов заголовок умещается в первые 64 КБ. У Enhanced
    // CT список положений бывает длиннее. Незаконченный заголовок нельзя
    // принять за полный, пока не найден сам элемент Pixel Data.
    while (bytes.length < size) {
      let header;
      try { header = readDicomHeader(bytes); } catch { /* дочитаем */ }
      if (header?.directory) return { kind, size, bytes, header, source: file };
      if (header?.pixelAt) {
        // Декодеру сжатой серии во втором проходе нужны все фрагменты.
        if (fill && header.compressed && (!header.seriesUID || header.seriesUID === fill.seriesUID)) break;
        if (header.encapsulated) header.pixelLength = size - header.pixelAt;
        return { kind, size, bytes, header, source: file };
      }
      if (bytes.length >= 32 * 1024 * 1024) break;
      bytes = folderBytes(file, 0, Math.min(bytes.length * 4, 32 * 1024 * 1024));
    }
  } else if (kind.startsWith('nnt-')) {
    if (size > MAX_NNT_FILE) return { kind, size, bytes: null };
  } else {
    // Архивы рядом со срезами могут содержать другие исследования.
    // Для их открытия пользователь отдельно выбирает сам архив.
    return { kind: 'unknown', size };
  }
  if (bytes.length < size) bytes = folderBytes(file, 0, size);
  return { kind, size, bytes };
}

function readFolder(entries) {
  stats.format = 'folder';
  stats.entriesTotal = entries.length;
  stats.archiveBytes = entries.reduce((sum, entry) => sum + entry.file.size, 0);
  const archive = ++disks.archive;
  post('progress');
  for (const { file, path } of entries) {
    account(folderItem(file, path), archive, path);
    stats.topDone++;
    tick();
  }
}

self.onmessage = async ({ data }) => {
  stats = newStats();
  study = newStudy();
  disks = new NNTDisks();
  fill = null;
  stats.archiveBytes = data.file.size;
  debugGc = data.debugGc === true;
  readAheadBytes = data.noReadAhead === true ? 0 : 16 * 1048576;
  try {
    // У Deflated Explicit VR LE сжат уже сам заголовок, поэтому маленький
    // модуль DEFLATE нужен до описи. Модули изображений — только при сборке.
    await prepareInflate();
    if (data.fill) {
      startFill(data.fill);
      fill.modules = await loadCodecs(data.fill.codecs ?? []);
    }
    if (Array.isArray(data.file)) readFolder(data.file);
    else await readAny(data.file, 0);
    if (study.readError) throw new Error(study.readError);
    stats.nnt = disks.finish(study, fill);
    if (fill) {
      const { data: volume, out, filled, skipped, histogram } = fill;
      const missing = out.d - filled;
      if (fill.readError) throw new Error(fill.readError);
      // Сверяем и исходные срезы. При stepZ > 1 потеря нечётного кадра
      // не всегда меняет количество показанных слоёв.
      if (fill.compressed && (missing || fill.placed.size !== fill.slices)) {
        throw new Error('compressed-invalid');
      }
      self.postMessage({
        type: 'volume',
        stats: { ...stats, elapsedMs: performance.now() - stats.startedAt },
        volume: { data: volume, ...out, filled, missing, skipped, histogram },
      }, [volume.buffer, histogram.buffer]);
      fill = null;
      return;
    }
    post('done', { study: studySummary() });
  } catch (e) {
    const reason = String(e?.message || e).slice(0, 60);
    post('failed', { reason: /^[\w:.-]+$/.test(reason) ? reason : 'exception' });
  }
};
