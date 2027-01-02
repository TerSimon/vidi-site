//
//  Оболочка Vidi в браузере: вход по подписке, правило «одно место за раз»,
//  открытие архива и выбор серии. Сам просмотр — отдельный модуль, который
//  сервер отдаёт только вошедшему устройству (см. loadViewer).
//
//  Два правила действуют с самого начала, чтобы позже их не пришлось вносить
//  через весь код:
//  • наружу не уходит ничего — ни имён файлов, ни данных пациента, ни отчётов
//    об ошибках. На экране только код ошибки, который врач называет вслух;
//  • из данных браузер помнит только вход (см. auth.js) — снимки не хранятся.
//

import {
  auth, activate, check, signOut, seat, storageWorks, SEAT_PING_MS, moduleTicket, moduleURL,
} from './auth.js?v=1.0';
import { initStart, closeStartUI } from './start.js?v=1.0';
import { openArchive, progressOf, ArchiveError, ArchiveCancelled, buildVolume } from './archive.js?v=1.0';

/*
  Код просмотра НЕ лежит рядом файлом. Браузерная версия считает снимок сама,
  серверу для просмотра не нужно ничего — значит, лежи просмотр на сайте, им
  можно было бы пользоваться, вообще не входя. Поэтому он подгружается с
  сервера по короткому билету, который выдаётся устройству с действующей
  подпиской. Порог, а не замок: вошедший может сохранить код из браузера.
*/
let V = null;            // модуль просмотра, пока не загружен — null

async function loadViewer() {
  if (V) return V;
  const ticket = await moduleTicket();
  if (!ticket) throw new Error('module-denied');
  let mod;
  try {
    mod = await import(moduleURL('viewer-1-0.js', ticket));
  } catch (e) {
    // Билет выдан, а файл не дошёл: оборвалась связь или билет истёк на
    // медленном телефоне. Для врача это тот же отказ в доступе к просмотру,
    // а не «не удалось построить объём».
    console.error('[APP-3]', e);
    throw new Error('module-denied');
  }
  mod.attachViewer({ onContextLost: viewerLost });
  V = mod;
  return V;
}

const VERSION = '1.0';

// ─── Мелкие помощники ──────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

function setNotice(el, text) {
  el.textContent = text ?? '';
  el.hidden = !text;
}

/** «2 дня» / «5 дней» — иначе получается «осталось 2 дней». */
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  // Убираем хвост «г.»: дальше в предложении идёт точка, и получалось «2025 г..».
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
    .replace(/\s*г\.\s*$/, '');
}

// ─── Ошибки ────────────────────────────────────────────────────────────────

const errorSheet = $('error-sheet');
const sheets = [$('seat-sheet'), errorSheet, $('help-sheet'), $('notes-sheet'), $('shortcuts-sheet'), $('replace-sheet')];
let previousFocus;

// У уведомления о занятом сеансе приоритет над ошибкой и справкой.
// Пока окно открыто, Tab не должен переводить фокус на снимки под ним.
function setSheet(sheet, show) {
  if (sheet.hidden === !show) return;
  const before = sheets.find(el => !el.hidden);
  if (!before) {
    // Safari может оставить фокус на снимке при клике по кнопке.
    previousFocus = document.querySelector(`.info-btn[aria-controls="${sheet.id}"]`) ?? document.activeElement;
  }
  sheet.hidden = !show;
  const top = sheets.find(el => !el.hidden);
  if (before === top) return;
  for (const screen of document.querySelectorAll('.screen')) screen.inert = !!top;
  for (const el of sheets) el.inert = !el.hidden && el !== top;
  if (top) {
    (top.querySelector('.sheet-body') || top.querySelector('.sheet-card')).scrollTop = 0;
    top.querySelector('button')?.focus({ preventScroll: true });
  } else {
    previousFocus?.focus({ preventScroll: true });
    previousFocus = null;
  }
}

/**
 * Показывает ошибку врачу. `code` — короткая метка для разговора с поддержкой,
 * `text` — что делать. Подробности остаются в консоли и никуда не отправляются.
 */
function showError(code, text, detail) {
  closeStartUI();
  $('error-code').textContent = code;
  $('error-text').textContent = text;
  $('error-heading').textContent = code.startsWith('ARC-') ? 'Ошибка открытия КТ'
    : code.startsWith('VOL-') ? 'Ошибка просмотра' : 'Ошибка Vidi Web';
  setSheet(errorSheet, true);
  if (detail) console.error(`[${code}]`, detail);
}

$('error-close').addEventListener('click', () => setSheet(errorSheet, false));

// Необработанный сбой не должен выглядеть как «приложение зависло».
window.addEventListener('error', (e) => {
  showError('APP-1', 'Что-то пошло не так. Перезагрузите страницу.', e.error || e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  showError('APP-2', 'Что-то пошло не так. Перезагрузите страницу.', e.reason);
});

// ─── Экраны ────────────────────────────────────────────────────────────────

const screens = {
  boot: $('screen-boot'),
  login: $('screen-login'),
  blocked: $('screen-blocked'),
  start: $('screen-start'),
  open: $('screen-open'),
  study: $('screen-study'),
  viewer: $('screen-viewer'),
};

let current = 'boot';

function showScreen(name) {
  closeStartUI();
  if (name !== 'viewer') {
    setSheet($('shortcuts-sheet'), false);
    closeReplacement();
  }
  if (name === 'blocked' || name === 'login') {
    openAbort?.abort();
    V?.clearVolume();
    releaseStudy();
    showHelp(false);
    showNotes(false);
  }
  current = name;
  for (const [key, el] of Object.entries(screens)) el.hidden = key !== name;
  if (name === 'viewer') V?.layoutViewer();
  if (name === 'study') $('study-patient').focus({ preventScroll: true });
}

// ─── Проверка браузера ─────────────────────────────────────────────────────

/**
 * Проверяем то, без чего версия в браузере работать не сможет, и говорим об
 * этом СРАЗУ. Иначе врач выберет архив на 600 МБ, подождёт, и только потом
 * узнает, что его браузер не тянет.
 *
 * MAX_3D_TEXTURE_SIZE проверяем не из любопытства: объём КТ грузится в
 * трёхмерную текстуру целиком, и предел меньше 512 означает, что 3D и наклон
 * осей на этом устройстве не получатся.
 *
 * Память браузера здесь тоже не ради полноты: без неё при каждом открытии
 * страницы врачу придётся снова вводить почту и код.
 */
function checkEnvironment() {
  let blocking = null;

  const hasWasm = typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
  if (!hasWasm) blocking = 'ENV-WASM';

  const hasWorker = typeof Worker === 'function';
  if (!hasWorker && !blocking) blocking = 'ENV-WORKER';

  const hasFile = typeof File === 'function' && typeof FileReader === 'function' && typeof Blob === 'function';
  if (!hasFile && !blocking) blocking = 'ENV-FILE';

  let gl = null;
  let maxTex3D = 0;
  try {
    const probe = document.createElement('canvas');
    gl = probe.getContext('webgl2');
    if (gl) maxTex3D = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) | 0;
  } catch (e) {
    gl = null;
  }
  if (!gl && !blocking) blocking = 'ENV-GL2';

  if (gl) {
    const enough = maxTex3D >= 512;
    if (!enough && !blocking) blocking = 'ENV-TEX3D';
  }

  // Потерять контекст сразу, а не ждать сборщик мусора: на телефоне число
  // одновременных WebGL-контекстов ограничено.
  if (gl) {
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
  }

  const canRemember = storageWorks();
  if (!canRemember && !blocking) blocking = 'ENV-STORE';

  return blocking;
}

// Совместимость проверяем до входа. Показываем только причину блокировки.
function renderEnvironment() {
  const blocking = checkEnvironment();
  $('login-submit').disabled = !!blocking;
  const hint = $('env-hint');
  if (blocking === 'ENV-STORE') {
    // Отдельный текст: дело не в старом браузере, а в приватном окне или
    // запрете данных сайта. Пускать сюда нельзя — выданный токен тут же
    // забудется и после перезагрузки понадобится повторный вход.
    hint.textContent = 'Браузер не сохраняет вход — обычно это приватное окно или запрет данных сайта. Откройте Vidi в обычном окне, иначе входить придётся заново каждый раз. Код ENV-STORE.';
    hint.hidden = false;
  } else if (blocking) {
    hint.textContent = 'Этот браузер не сможет открыть КТ. Обновите его или откройте Vidi в Safari либо Chrome. Код ' + blocking + '.';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
  return blocking;
}

// ─── Вход ──────────────────────────────────────────────────────────────────

const loginForm = $('login-form');
const loginNotice = $('login-notice');

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('login-submit').disabled) return;
  const email = $('login-email').value.trim().toLowerCase();
  const code = $('login-code').value.trim().toUpperCase();

  if (!email || !code) { setNotice(loginNotice, 'Введите почту и код.'); return; }
  if (!$('login-agree').checked) {
    setNotice(loginNotice, 'Отметьте согласие с условиями.');
    return;
  }

  const btn = $('login-submit');
  btn.disabled = true;
  btn.textContent = 'Проверяем…';
  setNotice(loginNotice, '');

  const r = await activate(email, code);
  if (r.result === 'ok' || r.result === 'locked') loginForm.reset();

  btn.disabled = false;
  btn.textContent = 'Войти';

  switch (r.result) {
    case 'ok':
      startSession();
      break;
    case 'locked':
      // Для сервера это успех: код верный, браузер привязан. Молчать здесь
      // нельзя — врач увидит, что «ничего не произошло».
      showBlocked('Код верный, вход выполнен — но доступ пока закрыт.',
        r.paidUntil ? 'Подписка закончилась ' + formatDate(r.paidUntil) + '.'
                    : 'Подписка не оплачена. Если оплата была — напишите в поддержку.');
      break;
    case 'badCode':
      setNotice(loginNotice, 'Код не подошёл. Проверьте раскладку и пробелы.');
      break;
    case 'notFound':
      setNotice(loginNotice, 'Такой почты нет. Проверьте адрес или зарегистрируйтесь в боте.');
      break;
    case 'deviceLimit': {
      setNotice(loginNotice, 'Сервер пока не разрешил вход в этот браузер. Обновите страницу и повторите. Если ошибка останется, напишите в поддержку.');
      break;
    }
    case 'tooManyAttempts': {
      const min = r.retryAfter ? Math.ceil(r.retryAfter / 60) : null;
      setNotice(loginNotice, min
        ? `Слишком много попыток. Повторите через ${min} ${plural(min, 'минуту', 'минуты', 'минут')}.`
        : 'Слишком много попыток. Повторите позже.');
      break;
    }
    case 'storage':
      setNotice(loginNotice, 'Браузер не сохранил вход. Откройте Vidi в обычном окне, не в приватном.');
      break;
    case 'network':
      setNotice(loginNotice, 'Нет связи с сервером. Проверьте интернет.');
      break;
    default:
      setNotice(loginNotice, 'Не получилось войти. Попробуйте ещё раз.');
  }
});

// ─── Доступ закрыт ─────────────────────────────────────────────────────────

function showBlocked(title, text) {
  $('blocked-title').textContent = title;
  $('blocked-text').textContent = text;
  $('blocked-email').textContent = auth.email || auth.savedEmail
    ? 'Аккаунт: ' + (auth.email || auth.savedEmail)
    : '';
  stopSeat();
  showScreen('blocked');
}

$('blocked-retry').addEventListener('click', () => { boot(); });

$('blocked-signout').addEventListener('click', async () => {
  const btn = $('blocked-signout');
  btn.disabled = true;
  const r = await signOut();
  btn.disabled = false;
  if (r.result === 'superseded') { boot(); return; }
  // Выход не прошёл — вход остался в браузере. Показать форму входа значило
  // бы соврать: врач решит, что вышел, а при следующем открытии окажется
  // внутри.
  if (r.result === 'network') {
    $('blocked-text').textContent = 'Нет связи с сервером — выйти не получилось. Проверьте интернет и попробуйте ещё раз.';
    return;
  }
  if (r.result === 'ok') { showLogin(); return; }
  $('blocked-text').textContent = 'Не получилось выйти. Попробуйте ещё раз.';
});

// ─── Сессия ────────────────────────────────────────────────────────────────

function showLogin() {
  stopSeat();
  const email = auth.savedEmail;
  if (email) $('login-email').value = email;
  showScreen('login');
}

function startSession() {
  $('account-email').textContent = auth.email ?? '—';
  $('account-paid').textContent = auth.paidUntil ? formatDate(auth.paidUntil) : '—';
  setNotice($('signout-notice'), '');
  showScreen('start');
  startSeat();
}

$('btn-signout').addEventListener('click', async () => {
  const btn = $('btn-signout');
  btn.disabled = true;
  const r = await signOut();
  btn.disabled = false;

  if (r.result === 'ok') { showLogin(); return; }
  if (r.result === 'superseded') { boot(); return; }
  if (r.result === 'network') {
    setNotice($('signout-notice'), 'Нет связи с сервером. Попробуйте позже.');
    return;
  }
  setNotice($('signout-notice'), 'Не получилось выйти. Попробуйте позже.');
});

// ─── Рабочее место ─────────────────────────────────────────────────────────

const seatSheet = $('seat-sheet');
let seatTimer = null;
let seatFailures = 0;
let seatTaken = false;
// Ответы на «я открыт» приходят не по порядку: обычный сигнал, ушедший чуть
// раньше «Перенести сюда», может вернуться позже него и снова показать экран
// «открыт в другом месте». Поэтому у каждого запроса свой номер, и ответ
// старее уже учтённого отбрасывается. Смена сеанса (вход, выход) начинает
// счёт заново — запоздалый ответ прежнего сеанса не должен всплыть на экране входа.
let seatSeq = 0;
let seatApplied = 0;
let seatSession = 0;

// Столько подряд неудачных обращений держим прежнюю картину. Обрыв связи не
// имеет права закрыть врачу снимок: три пропуска — и экран отпускает сам.
const SEAT_FAILURES_BEFORE_RELEASE = 3;

function showSeatTaken(holder) {
  closeStartUI();
  seatTaken = true;
  $('seat-text').textContent = 'Текущий сеанс — ' + holder + '.';
  setSheet(seatSheet, true);
}

function hideSeatTaken() {
  seatTaken = false;
  setSheet(seatSheet, false);
}

async function pingSeat({ claim = false } = {}) {
  const session = seatSession;
  const mine = ++seatSeq;
  const r = await seat({ claim });
  if (session !== seatSession || mine < seatApplied) return;
  seatApplied = mine;

  switch (r.result) {
    case 'mine':
      seatFailures = 0;
      hideSeatTaken();
      break;
    case 'taken':
      seatFailures = 0;
      showSeatTaken(r.holder);
      break;
    case 'revoked':
      stopSeat();
      showBlocked('Вход в этом браузере завершён',
        'В аккаунт вошли в другом браузере или этот сеанс был завершён. Чтобы продолжить здесь, войдите заново.');
      break;
    case 'signedOut':
      showLogin();
      break;
    case 'superseded':
      break;
    case 'offline':
      seatFailures += 1;
      // Долгий обрыв: перестаём утверждать, что место у кого-то другого.
      if (seatTaken && seatFailures >= SEAT_FAILURES_BEFORE_RELEASE) hideSeatTaken();
      break;
    default:
      // Непонятный ответ не должен запирать работу.
      hideSeatTaken();
  }
}

function startSeat() {
  stopSeat();
  seatFailures = 0;
  pingSeat();
  seatTimer = setInterval(pingSeat, SEAT_PING_MS);
}

function stopSeat() {
  if (seatTimer) clearInterval(seatTimer);
  seatTimer = null;
  seatSession += 1;          // ответы, ещё идущие по сети, больше не наши
  hideSeatTaken();
}

$('seat-claim').addEventListener('click', async () => {
  const btn = $('seat-claim');
  btn.disabled = true;
  await pingSeat({ claim: true });
  btn.disabled = false;
});

// Вкладку вернули из фона — спрашиваем сразу, не дожидаясь таймера: за это
// время место мог занять Mac.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && seatTimer) pingSeat();
});

// ─── Открытие архива ───────────────────────────────────────────────────────

initStart({
  canOpen: () => current === 'start' && !seatTaken && errorSheet.hidden && !$('btn-signout').disabled,
  canReplace: () => (current === 'study' || current === 'viewer') && !seatTaken &&
    !screens[current].inert && $('pano-tone').hidden,
  openFile(source, kind) {
    if (current === 'viewer' && V.hasMarkup()) {
      replacement = { source, kind };
      setSheet($('replace-sheet'), true);
    } else runOpen(source, kind);
  },
  onError: showError,
});

let replacement = null;
function closeReplacement() {
  replacement = null;
  setSheet($('replace-sheet'), false);
}
$('replace-cancel').addEventListener('click', closeReplacement);
$('replace-open').addEventListener('click', () => {
  if (!replacement) return;
  const { source, kind } = replacement;
  closeReplacement();
  runOpen(source, kind);
});

function showOpenProgress(stats) {
  const fraction = progressOf(stats);
  setProgress(fraction);
  $('open-found').textContent = String((stats.dicom ?? 0) + (stats.nnt ?? 0));
  const sec = Math.round((stats.elapsedMs ?? 0) / 1000);
  $('open-time').textContent = sec + ' с';
}

function setProgress(fraction) {
  const bar = $('open-bar');
  if (fraction === null) {
    bar.classList.add('is-unknown');
    bar.style.width = '';
    bar.parentElement.removeAttribute('aria-valuenow');
  } else {
    const value = Math.round(fraction * 100);
    bar.classList.remove('is-unknown');
    bar.style.width = value + '%';
    bar.parentElement.setAttribute('aria-valuenow', String(value));
  }
}

let openAbort = null;
let returnScreen = 'start';

async function runOpen(source, kind) {
  // До успешного чтения нового исследования сохраняем прежнее вместе
  // с разметкой. При отмене выбора браузер вообще не вызывает runOpen.
  returnScreen = current;
  openAbort?.abort();
  openAbort = new AbortController();
  const abort = openAbort;
  showScreen('open');
  const folder = Array.isArray(source) || typeof source === 'function';
  $('open-title').textContent = kind === 'files' ? 'Читаем файлы' : folder ? 'Читаем папку' : 'Открываем КТ';
  $('open-found-label').textContent = 'Найдено снимков';
  showOpenProgress({ dicom: 0, elapsedMs: 0 });

  // Рабочий поток читает файлы, вкладка продолжает подтверждать сеанс.
  try {
    const file = typeof source === 'function' ? await source(abort.signal) : source;
    if (abort.signal.aborted) return;
    const found = await openArchive(file, {
      onProgress: showOpenProgress,
      signal: abort.signal,
    });
    if (abort.signal.aborted) return;
    if (returnScreen === 'viewer') {
      V.clearVolume();
      $('plate-badge').hidden = true;
    }
    if (returnScreen !== 'start') releaseStudy();
    openedFile = file;
    showFoundStudy(found);
  } catch (e) {
    if (abort.signal.aborted || e instanceof ArchiveCancelled) return; // экран уже вернули по нажатию
    showScreen(returnScreen);
    if (e instanceof ArchiveError) showError(e.code, e.text);
    else showError('ARC-0', 'Не удалось открыть КТ.');
  } finally {
    if (openAbort === abort) openAbort = null;
  }
}

// ─── Что нашлось в архиве ──────────────────────────────────────────────────

let foundStudy = null;
let chosenSeries = null;
// Файл держим до конца просмотра: второй проход читает его заново, а взять
// файл ещё раз без участия врача браузер не даёт.
let openedFile = null;

/** Имя из DICOM: «Иванов^Иван^Иванович» — это разделители, а не знаки. */
function personName(raw) {
  const name = (raw || '').split('^').map((p) => p.trim()).filter(Boolean).join(' ');
  return name || 'Без имени';
}

/** Дата исследования приходит как ГГГГММДД. */
function studyDate(raw) {
  if (!/^\d{8}$/.test(raw || '')) return '';
  const d = new Date(Number(raw.slice(0, 4)), Number(raw.slice(4, 6)) - 1, Number(raw.slice(6, 8)));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
    .replace(/\s*г\.\s*$/, '');
}

function seriesTitle(s) {
  if (s.description) return s.description;
  if (s.number !== null && s.number !== undefined) return 'Серия ' + s.number;
  return 'Серия без названия';
}

// Для коротких серий показываем отдельные исходные кадры. Один файл
// Enhanced CT может содержать целый объём, считаем именно срезы.
const slicesOnly = series => series.slices < 10;

/** Почему серию нельзя открыть. null — можно. */
function seriesBlocker(s) {
  if (s.compressed && s.unsupported) return 'Этот формат сжатия пока не поддерживается.';
  if (s.inconsistent) return 'У срезов разные размеры или параметры пикселей. Запросите исходную серию КТ.';
  if (!s.compressed && s.bitsAllocated !== 16) return 'Для этой серии нужны 16-битные снимки.';
  if (!s.slices || !s.rows || !s.columns || (s.samples ?? 1) !== 1) return 'Нет доступных монохромных снимков.';
  return null;
}

function showFoundStudy(found) {
  foundStudy = found;
  // Для проверок на настоящих архивах: чем Vidi руководствовался, выбирая серию.
  window.__vidiStudy = found.study.series;
  const study = found.study;

  $('study-patient').textContent = personName(study.patientName);
  const date = studyDate(study.studyDate);
  // Служебные файлы с меткой DICOM (оглавление, проект просмотрщика) — не
  // снимки: иначе «снимков: 451» при серии из 450 выглядит потерей среза.
  const total = found.stats.dicom - (found.stats.indexFiles ?? 0) + (found.stats.nnt ?? 0);
  $('study-sub').textContent = [date, total + ' ' + plural(total, 'снимок', 'снимка', 'снимков')].filter(Boolean).join(' · ');
  const available = study.series.filter(s => !seriesBlocker(s)).length;
  $('series-title').textContent = available > 1 ? 'Выберите серию' :
    study.series.length === 1 ? 'Серия исследования' : 'Серии исследования';

  const list = $('series-list');
  list.textContent = '';
  chosenSeries = null;

  for (const s of study.series) {
    const blocker = seriesBlocker(s);
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'series-item';
    item.disabled = !!blocker;

    const name = document.createElement('div');
    name.className = 'series-name';
    name.textContent = seriesTitle(s);

    const meta = document.createElement('div');
    meta.className = 'series-meta';
    const size = s.columns && s.rows ? s.columns + '×' + s.rows : '';
    const lossy = s.lossy ? 'Сжатие с потерями' : s.mayBeLossy ? 'Возможно сжатие с потерями' : '';
    const mode = !blocker && slicesOnly(s) ? '2D' : '';
    meta.textContent = [s.slices + ' ' + plural(s.slices, 'срез', 'среза', 'срезов'), size, mode, lossy]
      .filter(Boolean).join(' · ');

    item.append($('series-icon').content.cloneNode(true), name, meta);
    if (!blocker) item.append($('check-icon').content.cloneNode(true));
    if (blocker) {
      const warn = document.createElement('div');
      warn.className = 'series-warn';
      warn.textContent = blocker;
      item.append(warn);
    } else if (!chosenSeries) {
      // Список уже отсортирован: первая пригодная и есть та самая КТ.
      chosenSeries = s;
      item.classList.add('is-chosen');
    }

    if (!blocker) item.setAttribute('aria-pressed', String(s === chosenSeries));
    item.addEventListener('click', () => {
      chosenSeries = s;
      for (const el of list.children) {
        if (el.disabled) continue;
        el.classList.toggle('is-chosen', el === item);
        el.setAttribute('aria-pressed', String(el === item));
      }
      updateStudyHint();
    });

    list.append(item);
  }

  updateStudyHint();
  showScreen('study');
  list.parentElement.scrollTop = 0;
  list.querySelector('.is-chosen')?.scrollIntoView({ block: 'nearest' });
}

function updateStudyHint() {
  const openable = !!chosenSeries;
  $('study-open').disabled = !openable;
  $('study-open').textContent = openable && slicesOnly(chosenSeries)
    ? (chosenSeries.slices === 1 ? 'Открыть срез' : 'Открыть срезы') : 'Открыть серию';

  const hint = openable ? '' : 'Нет доступных серий. Выберите другое исследование.';

  // Снимки, не попавшие ни в одну серию, называем вслух. Молчаливая разница
  // между «найдено 451» и «в серии 450» выглядит как потерянный срез, и врач
  // вправе знать, повтор это или файл, который не прочитался.
  const skipped = dropped(foundStudy?.stats);
  $('series-hint').textContent = [hint, skipped].filter(Boolean).join(' ');
}

/** Куда делись снимки, не попавшие в серии. */
function dropped(stats) {
  if (!stats) return '';
  const parts = [];
  if (stats.duplicates > 0) {
    parts.push(plural(stats.duplicates, 'Пропущен', 'Пропущено', 'Пропущено') +
      ' ' + stats.duplicates + ' ' + plural(stats.duplicates, 'повтор', 'повтора', 'повторов'));
  }
  const broken = (stats.unreadable ?? 0) + (stats.truncated ?? 0);
  if (broken > 0) {
    // Согласование меняется вместе с числом: «1 снимок не прочитался»,
    // «2 снимка не прочитались», «5 снимков не прочиталось».
    parts.push(broken + ' ' +
      plural(broken, 'снимок', 'снимка', 'снимков') + ' не ' +
      plural(broken, 'прочитался', 'прочитались', 'прочиталось'));
  }
  return parts.length ? parts.join(', ') + '.' : '';
}

function releaseStudy() {
  openedFile = null;
  chosenSeries = null;
  foundStudy = null;
  window.__vidiStudy = null;
  $('series-list').replaceChildren();
  for (const id of ['study-patient', 'study-sub', 'series-hint', 'notes-patient', 'notes-date',
    'notes-series', 'notes-count', 'notes-size', 'notes-voxel', 'notes-warnings']) {
    $(id).textContent = '';
  }
}

$('study-back').addEventListener('click', () => {
  releaseStudy();
  showScreen('start');
});

$('study-open').addEventListener('click', () => {
  if (chosenSeries && openedFile) runVolume(openedFile, chosenSeries);
});

/** Второй проход: собираем объём выбранной серии и показываем его. */
async function runVolume(file, series) {
  returnScreen = 'study';
  openAbort?.abort();
  openAbort = new AbortController();
  const abort = openAbort;

  showScreen('open');
  const flat = slicesOnly(series);
  $('open-title').textContent = flat ? (series.slices === 1 ? 'Открываем срез' : 'Открываем срезы') : 'Строим объём';
  $('open-found-label').textContent = flat ? 'Прочитано срезов' : 'Срезов в объёме';
  $('open-found').textContent = '0';
  $('open-time').textContent = '0 с';
  setProgress(0);

  try {
    const viewer = await loadViewer();
    if (abort.signal.aborted) return;
    const built = await viewer.showVolume(file, series, {
      slicesOnly: flat,
      build: (source, plan, options) => buildVolume(source, {
        ...plan, codecs: series.codecs, compressed: series.compressed,
      }, options),
      signal: abort.signal,
      onProgress: (done, total, stats) => {
        setProgress(done / Math.max(1, total));
        $('open-found').textContent = done + ' из ' + total;
        $('open-time').textContent = Math.round((stats?.elapsedMs ?? 0) / 1000) + ' с';
      },
    });
    if (abort.signal.aborted) return;
    showScreen('viewer');
    V.selectPlane(built.sourcePlane ?? 'axial');
    showPlate(series, built);
  } catch (e) {
    if (abort.signal.aborted || e instanceof ArchiveCancelled) return;
    showScreen('study');
    if (e.message === 'module-denied') {
      showError('APP-3', 'Не удалось получить доступ к просмотру. Проверьте связь и подписку.', e);
      return;
    }
    if (e instanceof ArchiveError) showError(e.code, e.text);
    else if (e.message === 'webgl') {
      showError('VOL-1', 'Браузер не смог подготовить отрисовку объёма.');
    } else if (e.message === 'too-big') {
      showError('VOL-2', 'Этот объём не помещается в память устройства даже уменьшенным.');
    } else if (e.message === 'upload') {
      showError('VOL-3', 'Видеокарта не приняла объём. Закройте другие вкладки и попробуйте снова.');
    } else if (e.message === 'lost') {
      showError('VOL-4', LOST_TEXT);
    } else {
      showError('VOL-0', flat ? 'Не удалось показать снимок.' : 'Не удалось построить объём.', e);
    }
  } finally {
    if (openAbort === abort) openAbort = null;
  }
}

/** Ужимали ли объём под память устройства. */
function isReduced(built) {
  return built.reduction.xy > 1 || built.reduction.z > 1;
}

/*
  Сведения и имя пациента открываются круглым знаком справа. Заголовок
  просмотра остаётся Vidi Web, в том числе на снимке экрана.
*/
function showNotes(show) {
  setSheet($('notes-sheet'), show);
}

$('plate-badge').addEventListener('click', () => showNotes(true));
$('notes-x').addEventListener('click', () => showNotes(false));
$('notes-close').addEventListener('click', () => showNotes(false));
$('notes-sheet').addEventListener('click', (e) => {
  if (e.target === $('notes-sheet')) showNotes(false);   // мимо карточки — закрыть
});

/*
  В справку переносим названия и значки прямо с панели инструментов.
  Так они совпадают и в мобильном, и в настольном просмотрщике.
*/
const TOOL_HELP = {
  layout: 'Разверните проекцию или верните сетку.',
  pan: 'Перетащите снимок левой кнопкой мыши.',
  window: 'Ведите вправо, чтобы расширить окно, или вверх, чтобы осветлить снимок.',
  slab: 'Меняет толщину слоя на панораме.',
  ruler: 'Измеряет расстояние между двумя точками.',
  angle: 'Задайте три точки. Вторая — вершина угла.',
  pencil: 'Линии видны только на текущем срезе.',
  erase: 'Два нажатия удаляют всю разметку.',
  reset: 'Возвращает исходный вид без потери разметки.',
};

for (const btn of document.querySelectorAll('#toolbar .tool')) {
  const text = TOOL_HELP[btn.dataset.tool];
  if (!text) continue;
  const row = document.createElement('li');
  row.className = 'help-row';
  row.dataset.helpFor = btn.dataset.tool;
  const icon = document.createElement('span');
  icon.className = 'help-ico' + (btn.classList.contains('tool-danger') ? ' is-danger' : '');
  icon.append(btn.querySelector('svg').cloneNode(true));
  const body = document.createElement('div');
  const name = document.createElement('b');
  name.textContent = btn.querySelector('.sr-only').textContent;
  const desc = document.createElement('span');
  desc.className = 'help-text';
  desc.textContent = text;
  body.append(name, desc);
  row.append(icon, body);
  $('help-list').append(row);
}

function selectHelpSection(selected) {
  for (const button of selected.parentElement.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button === selected));
    $(button.getAttribute('aria-controls')).hidden = button !== selected;
  }
  selected.closest('.sheet-card').querySelector('.sheet-body').scrollTop = 0;
}

for (const button of document.querySelectorAll('.help-switch button')) {
  button.addEventListener('click', () => selectHelpSection(button));
}

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const command = mac ? '⌘' : 'Ctrl';
const option = mac ? '⌥' : 'Alt';

function showShortcuts() {
  let list = $('keyboard-keys');
  list.replaceChildren();
  const flat = slicesOnly(chosenSeries);
  let group;
  function section(title) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    group = document.createElement('dl');
    list.append(heading, group);
  }
  function keys(action, ...labels) {
    const row = document.createElement('div');
    const description = document.createElement('dt');
    const combo = document.createElement('dd');
    description.textContent = action;
    for (const label of labels) {
      const key = document.createElement('kbd');
      key.textContent = label;
      combo.append(key);
    }
    row.append(description, combo);
    group.append(row);
  }
  section('Просмотр');
  keys('Открыть исследование', command, 'O');
  if (chosenSeries.slices > 1) keys('Сдвинуть срез под курсором на воксель', option, '↑ / ↓');
  if (!flat) {
    keys('Скрыть или показать перекрестие', 'Пробел');
    keys('Вернуть исходный наклон осей', '0');
  }
  keys('Скрыть или показать панель', 'левый ' + command, 'правый ' + command);
  keys(flat ? 'Отменить действие' : 'Отменить действие или вернуться к сетке', 'Esc');
  section('Разметка');
  keys('Отменить', command, 'Z');
  keys('Повторить', mac ? '⇧' : 'Shift', command, 'Z');
  if (!$('toolbar').querySelector('[data-tool="ruler"]').hidden) keys('Удалить последний замер', mac ? '⌫' : 'Delete');
  keys('Удалить линию или штрих', command, 'клик');
  if (!document.querySelector('.tool[data-tool="ruler"]').hidden) keys('Вернуть подпись к замеру', command, 'клик по подписи');
  list = $('pointer-keys');
  list.replaceChildren();
  section(flat ? 'Просмотр' : 'Срезы');
  keys('Изменить масштаб', command, 'колесо');
  keys('Сдвинуть снимок', command, 'перетаскивание');
  keys('Яркость и контраст', option, 'перетаскивание');
  if (!flat) {
    keys('Переместить перекрестие', option, 'прокрутка');
    keys('Навигация при работе с инструментом', 'Shift');
  }
  keys('Вернуть исходный масштаб', 'двойной клик');
  if (!flat) {
    section($('btn-pano').disabled ? '3D' : '3D и панорама');
    keys('Вращать модель', 'перетаскивание');
    keys('Сдвинуть модель', 'прокрутка');
    keys('Перенести перекрестие на поверхность', 'двойной клик');
    if (!$('btn-pano').disabled) {
      keys('Сдвинуть панораму', 'перетаскивание');
      keys('Вернуть панораму целиком', 'двойной клик');
    }
  }
  const tip = document.createElement('p');
  tip.textContent = 'Для масштабирования под курсором разведите или сведите пальцы на трекпаде.';
  list.append(tip);
  selectHelpSection($('shortcuts-sheet').querySelector('.help-switch button'));
  setSheet($('shortcuts-sheet'), true);
}

$('btn-shortcuts').addEventListener('click', showShortcuts);
$('shortcuts-sheet').addEventListener('click', e => {
  if (e.target === $('shortcuts-sheet') || e.target.closest('#shortcuts-x, #shortcuts-close')) {
    setSheet($('shortcuts-sheet'), false);
  }
});

function describeNavigation() {
  const mouse = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const flat = chosenSeries && slicesOnly(chosenSeries);
  $('help-input').textContent = mouse ? 'Мышь' : 'Жесты';
  const gestures = $('help-gestures');
  gestures.replaceChildren();
  function step(name, text) {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = text;
    row.append(dt, dd);
    gestures.append(row);
  }
  if (!flat) {
    step('Перекрестие', mouse ? 'Нажмите на снимок левой кнопкой мыши и перемещайте перекрестие.' : 'Коснитесь нужной точки на снимке.');
    step('Поворот плоскости', 'Потяните за цветную точку на линии перекрестия.');
  }
  if (chosenSeries?.slices !== 1) {
    step('Листание срезов', mouse ? 'Прокручивайте колесо мыши.' : 'Проведите одним пальцем вверх или вниз.');
  }
  if (mouse) {
    step('Масштаб', 'Разведите пальцы на трекпаде или прокрутите колесо, удерживая ' + command +
      '. Дважды нажмите на срез, чтобы вернуть исходный масштаб.');
    step('Сдвиг снимка', flat ? 'Перетаскивайте снимок левой кнопкой мыши.' :
      'Выберите руку или удерживайте ' + command + ' и перетаскивайте снимок. Также можно зажать среднюю кнопку мыши.');
    step('Яркость и контраст', 'Удерживайте правую кнопку и двигайте мышь по вертикали или горизонтали.');
    if (!document.querySelector('.tool[data-tool="ruler"]').hidden) {
      step('Правка измерения', 'Перетащите точку или подпись измерения. Чтобы вернуть подпись на место, нажмите на неё, удерживая ' + command + '.');
    }
    if (!flat) {
      step('Развернуть окно', 'Нажмите стрелки рядом с названием проекции. Для возврата к сетке нажмите Esc.');
      step('3D', 'Удерживайте левую кнопку для вращения. Прокручивайте двумя пальцами для сдвига. Двойной щелчок по поверхности переносит перекрестие срезов в эту точку.');
    }
  } else {
    step('Масштаб', 'Разведите пальцы для увеличения или сведите для уменьшения.');
    step('Сдвиг снимка', 'Перемещайте снимок двумя пальцами.');
  }
}

function showHelp(show) {
  if (show) {
    const noPanorama = $('btn-pano').disabled;
    $('help-pano').hidden = noPanorama;
    for (const row of $('help-list').children) {
      const name = row.dataset.helpFor;
      row.hidden = document.querySelector('#toolbar [data-tool="' + name + '"]').hidden;
      if (name === 'slab') {
        row.querySelector('.help-text').textContent = noPanorama
          ? 'Для этой серии панорама недоступна.' : TOOL_HELP.slab;
      }
    }
    describeNavigation();
    selectHelpSection($('help-sheet').querySelector('.help-switch button'));
  }
  setSheet($('help-sheet'), show);
}

$('btn-help').addEventListener('click', () => showHelp(true));
$('help-close').addEventListener('click', () => showHelp(false));
$('help-x').addEventListener('click', () => showHelp(false));
$('help-sheet').addEventListener('click', (e) => {
  if (e.target === $('help-sheet')) showHelp(false);
});
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || !seatSheet.hidden) return;
  if (!errorSheet.hidden) setSheet(errorSheet, false);
  else if (!$('replace-sheet').hidden) closeReplacement();
  else if (!$('shortcuts-sheet').hidden) setSheet($('shortcuts-sheet'), false);
  else if (!$('help-sheet').hidden) showHelp(false);
  else showNotes(false);
});

function showPlate(series, built) {
  $('notes-patient').textContent = personName(foundStudy?.study?.patientName);
  $('notes-date').textContent = studyDate(foundStudy?.study?.studyDate);
  $('notes-series').textContent = seriesTitle(series);
  const [width, height, count] = built.dims;
  $('notes-count').textContent = count + ' ' + plural(count, 'срез', 'среза', 'срезов');
  $('notes-size').textContent = width + '×' + height + ' пикс.';
  const { mm, voxel } = built.geometry;
  $('notes-voxel').textContent = mm
    ? [voxel.i, voxel.j, voxel.k].map(v => v.toFixed(2)).join('×') + ' мм'
    : 'Без масштаба';
  const warnings = $('notes-warnings');
  warnings.replaceChildren(...built.notes.map(text => {
    const note = document.createElement('li');
    note.textContent = text;
    return note;
  }));
  warnings.parentElement.hidden = !built.notes.length;

  const badge = $('plate-badge');
  // Знак молчалив: размер точки и оговорки — в окне, которое он открывает.
  // Подсказка при наведении и для голосового доступа остаётся текстом.
  const short = built.geometry.mm
    ? (isReduced(built) ? 'ужат · ' + built.geometry.voxel.i.toFixed(2) + ' мм'
      : 'точка ' + built.geometry.voxel.i.toFixed(2) + ' мм')
    : 'без масштаба';
  badge.title = 'Об исследовании · ' + short;
  badge.setAttribute('aria-label', 'Сведения о пациенте и исследовании: ' + short);
  badge.dataset.short = short;
  // Жёлтым — только когда есть о чём предупредить. Постоянный жёлтый глаз
  // перестаёт замечать.
  badge.classList.toggle('is-warn', built.notes.length > 0);
  badge.hidden = false;
  showNotes(false);
}

$('open-cancel').addEventListener('click', () => {
  openAbort?.abort();
  showScreen(returnScreen);
});

$('btn-back').addEventListener('click', () => {
  V?.clearVolume();
  showNotes(false);
  showHelp(false);
  $('plate-badge').hidden = true;
  showScreen(foundStudy ? 'study' : 'start');
});

const LOST_TEXT = 'Браузер выгрузил снимок из памяти видеокарты — так бывает, когда вкладка ' +
  'долго в фоне. Ещё раз нажмите «Открыть серию».';

/*
  Браузер отнял у страницы видеокарту. Объём пропал вместе с ней, и
  просмотр уже сам себя очистил; здесь — сказать врачу, что случилось, и
  вернуть его туда, откуда снимок открывается одним нажатием. Файл архива и
  выбранная серия остаются, второй проход пойдёт сразу.

  Если объём в это время ещё строился, говорить будет runVolume: сборка
  закончится отказом 'lost'.
*/
function viewerLost(hadStudy) {
  if (current === 'open' && returnScreen === 'viewer') returnScreen = 'study';
  if (!hadStudy || current !== 'viewer') return;
  showNotes(false);
  showHelp(false);
  $('plate-badge').hidden = true;
  showScreen(foundStudy ? 'study' : 'start');
  showError('VOL-4', LOST_TEXT);
}

// ─── Запуск ────────────────────────────────────────────────────────────────

// Только номер выпуска: по нему видно, дошло ли обновление до телефона.
// Название этапа здесь стояло со времён сборки и врачу ничего не говорило.
$('version-login').textContent = 'Vidi Web ' + VERSION;
$('version-start').textContent = 'Vidi Web ' + VERSION;
$('version-blocked').textContent = 'Vidi Web ' + VERSION;

async function boot() {
  showScreen('boot');
  $('boot-text').textContent = 'Проверяем доступ…';

  const blocking = renderEnvironment();
  if (blocking) { showLogin(); return; }

  if (!auth.signedIn) { showLogin(); return; }

  const r = await check();
  switch (r.result) {
    case 'ok':
      startSession();
      break;
    case 'superseded':
      boot();
      break;
    case 'expired':
      showBlocked('Подписка не активна',
        r.paidUntil
          ? 'Подписка закончилась ' + formatDate(r.paidUntil) + '. Продлите её в боте.'
          : 'Подписка не оплачена. Если оплата была — напишите в поддержку.');
      break;
    case 'revoked':
      showLogin();
      setNotice(loginNotice, 'Вход в этом браузере завершён. Чтобы продолжить здесь, войдите заново.');
      break;
    case 'offline':
      showBlocked('Нет связи с сервером',
        'Vidi в браузере проверяет подписку при каждом открытии. Проверьте интернет и повторите.');
      break;
    default:
      showBlocked('Не удалось проверить доступ', 'Попробуйте ещё раз.');
  }
}

boot();
