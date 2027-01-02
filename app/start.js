// Интерфейс входа и открытия КТ. Состоянием сеанса и чтением файлов управляет app.js.
import { ArchiveCancelled, ArchiveError, MAX_FOLDER_FILES } from './archive.js?v=1.0';

const byId = id => document.getElementById(id);
const panel = byId('panel');
const home = byId('screen-start');
const disclosure = byId('notice-toggle');
const notice = byId('purpose-notice');

// До iOS 18.4 Safari объявлял webkitdirectory, но предлагал выбрать файлы.
// iPad в режиме настольного сайта сообщает версию Safari вместо версии ОС.
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
function supportsFolderPicker(input) {
  if (!('webkitdirectory' in input)) return false;
  if (!ios) return true;
  const version = navigator.userAgent.match(/(?:\bOS |Version\/)(\d+)[._](\d+)/);
  if (!version) return false;
  const [, major, minor] = version.map(Number);
  return major > 18 || (major === 18 && minor >= 4);
}

function showPurpose(visible) {
  notice.hidden = !visible;
  disclosure.setAttribute('aria-expanded', String(visible));
}

function showPanel(id) {
  const section = byId(id);
  byId('panel-title').textContent = section.dataset.title;
  for (const page of panel.querySelectorAll('[data-title]')) page.hidden = page !== section;
  if (!panel.open) panel.showModal();
  panel.scrollTop = 0;
  panel.querySelector('.close').focus({ preventScroll: true });
}

function stopDrag() {
  home.classList.remove('drag');
}

// Диалог в верхнем слое не должен перекрывать ошибку, смену экрана или отзыв сеанса.
export function closeStartUI() {
  if (panel.open) panel.close();
  stopDrag();
  showPurpose(false);
}

// Читаем записи каталога порциями до пустого ответа. Один вызов readEntries
// в некоторых браузерах возвращает только первые 100 элементов.
async function collectFolder(root, signal) {
  const queue = [root];
  const files = [];
  const check = () => { if (signal.aborted) throw new ArchiveCancelled(); };
  try {
    while (queue.length) {
      check();
      const reader = queue.pop().createReader();
      while (true) {
        const entries = await new Promise((ok, fail) => reader.readEntries(ok, fail));
        check();
        if (!entries.length) break;
        const batch = [];
        for (const entry of entries) {
          if (entry.isDirectory) queue.push(entry);
          else if (entry.isFile) batch.push(entry);
        }
        if (files.length + batch.length > MAX_FOLDER_FILES) {
          throw new ArchiveError('ARC-17', 'В папке слишком много файлов. Выберите папку одного исследования.');
        }
        // Ограничиваем число запросов к диску, даже если браузер отдал всю папку.
        for (let i = 0; i < batch.length; i += 32) {
          check();
          const part = await Promise.all(batch.slice(i, i + 32).map(async entry => ({
            file: await new Promise((ok, fail) => entry.file(ok, fail)),
            path: entry.fullPath.replace(/^\//, ''),
          })));
          files.push(...part);
        }
      }
    }
    check();
    return files;
  } catch (error) {
    check();
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError('ARC-18', 'Не удалось прочитать папку. Проверьте доступ и выберите её снова.');
  }
}

export function initStart({ canOpen, canReplace, openFile, onError }) {
  disclosure.addEventListener('click', () => showPurpose(notice.hidden));
  for (const button of document.querySelectorAll('.welcome [data-panel]')) {
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => {
      if (!panel.open) button.focus({ preventScroll: true });
      showPanel(button.dataset.panel);
    });
  }
  panel.querySelector('.close').addEventListener('click', () => panel.close());
  panel.querySelector('.finish').addEventListener('click', () => panel.close());
  panel.addEventListener('click', event => {
    if (event.target !== panel) return;
    const r = panel.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right ||
        event.clientY < r.top || event.clientY > r.bottom) panel.close();
  });

  const ready = () => canOpen() && !panel.open;
  const button = byId('btn-open');
  const picker = byId('file-input');
  const folder = byId('folder-input');
  const chooseFolder = byId('btn-folder');
  if (supportsFolderPicker(folder)) {
    chooseFolder.hidden = false;
    byId('folder-guide').hidden = false;
    byId('ios-folder-tip').hidden = !ios;
    chooseFolder.addEventListener('click', () => { if (ready()) folder.click(); });
    folder.addEventListener('change', () => {
      const files = Array.from(folder.files);
      folder.value = '';
      if (ready()) openFile(files);
    });
  }
  if ((!ios || !chooseFolder.hidden) && window.DataTransferItem?.prototype.webkitGetAsEntry) {
    byId('drop-hint').textContent = 'Перетащите архив, файлы или папку с КТ в окно';
    byId('drop-guide').textContent = 'Архив, файлы или папку также можно перетащить в окно браузера.';
  }
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  button.title += apple ? ' (⌘O)' : ' (Ctrl+O)';
  button.setAttribute('aria-keyshortcuts', apple ? 'Meta+O' : 'Control+O');
  button.addEventListener('click', () => { if (ready()) picker.click(); });
  picker.addEventListener('change', () => {
    const files = Array.from(picker.files);
    picker.value = ''; // Разрешаем повторный выбор тех же файлов.
    if (!files.length || (!ready() && !canReplace())) return;
    if (files.length === 1) openFile(files[0]);
    else openFile(files, 'files');
  });
  document.addEventListener('keydown', event => {
    if (event.code !== 'KeyO' || event.defaultPrevented || event.isComposing ||
        event.shiftKey || event.altKey || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (event.metaKey !== event.ctrlKey && (ready() || canReplace())) {
      event.preventDefault();
      if (!event.repeat) picker.click();
    }
  });

  // Не даём браузеру заменить вкладку файлом, в том числе во время просмотра.
  function drag(event) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const allowed = ready();
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
    home.classList.toggle('drag', allowed);
  }
  window.addEventListener('dragenter', drag);
  window.addEventListener('dragover', drag);
  window.addEventListener('dragleave', event => { if (!event.relatedTarget) stopDrag(); });
  window.addEventListener('dragend', stopDrag);
  window.addEventListener('blur', stopDrag);
  window.addEventListener('drop', event => {
    stopDrag();
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    if (!ready()) return;
    const transfer = event.dataTransfer;
    const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file');
    if (items.length > 1 || transfer.files.length > 1) {
      if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory) || transfer.files.length < items.length) {
        onError('ARC-19', 'Перетащите одну папку или файлы одного исследования.');
      } else {
        openFile(Array.from(transfer.files), 'files');
      }
      return;
    }
    // Запись можно получить лишь в самом обработчике drop. Чтение продолжится
    // на экране загрузки, где его можно остановить кнопкой «Отмена».
    const entry = items[0]?.webkitGetAsEntry?.();
    if (entry?.isDirectory) openFile(signal => collectFolder(entry, signal));
    else if (transfer.files[0]) openFile(transfer.files[0]);
    else onError('ARC-18', 'Не удалось прочитать КТ. Выберите исследование кнопкой на стартовом экране.');
  });
}
