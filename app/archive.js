//
//  Открытие архива, файла или папки КТ в отдельном потоке.
//
//  Сам разбор идёт в archive/worker.js — в отдельном потоке, иначе распаковка
//  на 600 МБ держала бы экран неподвижным. Здесь только управление и перевод
//  результата на язык врача.
//
//  Из потока приходят одни числа. Имён файлов и текста ошибок 7-Zip тут нет и
//  быть не должно: в архивах КТ в них обычно стоит фамилия пациента.
//

/** Отказ, который можно показать врачу: что случилось и короткий код. */
export class ArchiveError extends Error {
  constructor(code, text) {
    super(text);
    this.code = code;
    this.text = text;
  }
}

// Единый предел для системного выбора и обхода перетащенной папки.
export const MAX_FOLDER_FILES = 65536;

/**
 * Перевод причины отказа. Коды короткие, чтобы врач мог назвать их вслух;
 * данных пациента в них нет.
 */
function explain(reason, folder = false) {
  if (reason === 'folder-mixed') {
    return new ArchiveError('ARC-16',
      'Найдены снимки разных пациентов или исследований. Выберите файлы одного исследования.');
  }
  if (reason === 'folder-large') {
    return new ArchiveError('ARC-17', 'Слишком много файлов. Выберите снимки одного исследования.');
  }
  if (reason === 'folder-read') {
    return new ArchiveError('ARC-18', 'Не удалось прочитать файлы. Проверьте доступ и выберите их снова.');
  }
  if (reason === 'compressed-invalid') {
    return new ArchiveError('ARC-14',
      'Не удалось прочитать все кадры сжатой КТ. Проверьте целостность файлов или запросите DICOM без сжатия.');
  }
  if (reason === 'codec-unavailable') {
    return new ArchiveError('ARC-15',
      'Не удалось загрузить модуль чтения сжатой КТ. Проверьте соединение и обновите страницу.');
  }
  if (reason === 'nnt-invalid') {
    return new ArchiveError('ARC-12',
      'Не удалось прочитать срезы NNTViewer. Выберите весь диск исследования или запросите в клинике экспорт в DICOM.');
  }
  if (reason === 'nnt-multiple') {
    return new ArchiveError('ARC-13', folder
      ? 'Выбрано несколько документов NNTViewer. Выберите папку одного исследования.'
      : 'В архиве несколько документов NNTViewer. Выберите архив одного исследования.');
  }
  if (reason === 'unknown-format') {
    return new ArchiveError('ARC-1',
      'Не удалось распознать архив. Vidi открывает ZIP, RAR, 7z и файлы DICOM (.dcm).');
  }
  if (reason === 'too-deep') {
    return new ArchiveError('ARC-2', 'В архиве слишком много вложенных архивов.');
  }
  if (reason === '7z:memory') {
    return new ArchiveError('ARC-3',
      'Не хватило памяти на этом устройстве. Закройте другие вкладки и попробуйте снова.');
  }
  if (reason.startsWith('7z:')) {
    return new ArchiveError('ARC-4', 'Архив повреждён или распакован не полностью.');
  }
  return new ArchiveError('ARC-5', folder ? 'Не удалось открыть файлы.' : 'Не удалось открыть архив.');
}

/**
 * Доля выполненного, 0…1. До оглавления архива она неизвестна.
 *
 * Считается по элементам ВЕРХНЕГО уровня (`topDone`): файлы вложенного архива
 * тоже попадают в общий счётчик, и по нему полоса вставала на 100 % в самом
 * начале. Когда наверху один элемент — обычно это и есть вложенный архив, — его
 * доля ничего не говорит, и полоса честно показывает «идёт работа».
 */
export function progressOf(stats) {
  if (!stats || !stats.entriesTotal || stats.entriesTotal < 2) return null;
  return Math.min(1, (stats.topDone ?? stats.files) / stats.entriesTotal);
}

/** Врач нажал «Отмена». Не ошибка — показывать её как сбой нельзя. */
export class ArchiveCancelled extends Error {}

/**
 * Запускает разбор архива в отдельном потоке и следит за ним.
 *
 * Поток создаётся на каждый проход и закрывается в конце: 7-Zip в WASM
 * оставляет за собой кучу в сотни мегабайт, и переиспользовать поток означало
 * бы держать её всё время работы. Это же делает отмену честной: распаковку
 * внутри WASM не прервать на полуслове, а снятый поток освобождает и её, и
 * память под ней.
 *
 * `handle(data, finish)` решает, что делать с каждым сообщением.
 */
function runWorker(message, { onProgress, signal }, handle) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ArchiveCancelled()); return; }
    const folder = Array.isArray(message.file);
    if (folder) {
      if (message.file.length > MAX_FOLDER_FILES) { reject(explain('folder-large')); return; }
      // webkitRelativePath может потеряться при передаче File в Worker.
      // Относительный путь нужен для связи документа NNT с его срезами.
      message.file = message.file.map(item => {
        const file = item.file ?? item;
        return { file, path: item.path || file.webkitRelativePath || file.name };
      });
    }
    let worker;
    try {
      worker = new Worker(new URL('./archive/worker.js?v=1.0', import.meta.url), { type: 'module' });
    } catch (e) {
      reject(new ArchiveError('ARC-6', 'Браузер не смог запустить чтение файлов.'));
      return;
    }

    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      fn(value);
    };
    function onAbort() { finish(reject, new ArchiveCancelled()); }
    signal?.addEventListener('abort', onAbort);

    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') { onProgress?.(data.stats, data.fill); return; }
      if (data.type === 'failed') { finish(reject, explain(String(data.reason || ''), folder)); return; }
      handle(data, { resolve: (v) => finish(resolve, v), reject: (e) => finish(reject, e) });
    };

    worker.onerror = worker.onmessageerror = () =>
      finish(reject, new ArchiveError('ARC-9', folder ? 'Чтение файлов прервалось.' : 'Распаковка прервалась.'));

    // Файл уходит в поток ссылкой, не копией. Готовый объём поток возвращает
    // переносом буфера (см. worker.js), так что два объёма разом телефон не держит.
    try {
      worker.postMessage(message);
    } catch {
      finish(reject, explain(folder ? 'folder-read' : 'exception'));
    }
  });
}

/**
 * Оба прохода получают один File, выбранные файлы или содержимое папки.
 * Первый проход: опись снимков. Читаются только заголовки — пиксели
 * пролетают мимо, иначе распакованный архив остался бы в памяти целиком.
 * `onProgress(stats)` вызывается по ходу, примерно четыре раза в секунду.
 */
export function openArchive(file, { onProgress, signal } = {}) {
  return runWorker({ file }, { onProgress, signal }, (data, { resolve, reject }) => {
    if (data.type !== 'done') return;
    const stats = data.stats;
    const study = data.study;
    // Служебные файлы с меткой DICOM (оглавление, проект просмотрщика) снимками
    // не считаются: архив из них одних — это архив без снимков, а не «снимки
    // есть, но не прочитались».
    if (stats.dicom - (stats.indexFiles ?? 0) + (stats.nnt ?? 0) === 0) {
      if (stats.format === 'folder') {
        reject(new ArchiveError('ARC-8', 'Снимки КТ не найдены. Выберите файлы DICOM или папку с ними.'));
        return;
      }
      // Пустой результат — не ошибка распаковки, и путать их нельзя:
      // врачу важно, снимков нет или архив не открылся.
      reject(stats.encrypted > 0
        ? new ArchiveError('ARC-7', 'Архив защищён паролем — Vidi не может его открыть.')
        : new ArchiveError('ARC-8', 'В архиве нет снимков КТ.'));
      return;
    }
    if (!study?.series?.length) {
      // Снимки нашлись, но ни один заголовок не прочитался. Это другой
      // случай, чем пустой архив, и говорить о нём надо иначе.
      reject(new ArchiveError('ARC-10', stats.format === 'folder'
        ? 'Vidi нашёл снимки, но не смог их прочитать.'
        : 'Снимки в архиве есть, но Vidi не смог их прочитать.'));
      return;
    }
    resolve({ stats, study });
  });
}

/**
 * Второй проход: пиксели выбранной серии ложатся в объём.
 *
 * `plan` — что именно собирать: seriesUID, размеры среза, порядок срезов и
 * во сколько раз уменьшать под память устройства.
 */
export function buildVolume(file, plan, { onProgress, signal } = {}) {
  return runWorker({ file, fill: plan }, { onProgress, signal }, (data, { resolve, reject }) => {
    if (data.type !== 'volume') return;
    const v = data.volume;
    if (v.filled === 0) {
      reject(new ArchiveError('ARC-11', 'Снимки выбранной серии не прочитались.'));
      return;
    }
    resolve({ ...v, stats: data.stats });
  });
}
