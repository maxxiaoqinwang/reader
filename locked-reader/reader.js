import { importContentKey, openContent } from './content.js';
import { deriveReaderKey } from './crypto.js';

const themeButton = document.querySelector('#theme-toggle');
const themeColor = document.querySelector('meta[name="theme-color"]');
const unlockForm = document.querySelector('#unlock-form');
const passwordInput = document.querySelector('#reader-password');
const unlockButton = document.querySelector('#unlock');
const unlockStatus = document.querySelector('#unlock-status');
const readerContent = document.querySelector('#reader-content');
const bookControls = document.querySelector('#book-controls');
const bookSelect = document.querySelector('#book-select');
const refreshButton = document.querySelector('#refresh-library');
const readerStatus = document.querySelector('#reader-status');
const chapterControls = document.querySelector('#chapter-controls');
const chapterSelect = document.querySelector('#chapter-select');
const chapterTitle = document.querySelector('#chapter-title');
const chapterBody = document.querySelector('#chapter-body');
const continueButton = document.querySelector('#chapter-continue');
const chapterEnd = document.querySelector('#chapter-end');
const chapterStatus = document.querySelector('#chapter-status');
const chapterNavigation = document.querySelector('#chapter-navigation');
const chapterMenu = document.querySelector('#chapter-menu');
const chapterActions = document.querySelector('#chapter-actions');
const previousChapter = document.querySelector('#chapter-prev');
const nextChapter = document.querySelector('#chapter-next');
const fontSmaller = document.querySelector('#font-smaller');
const fontLarger = document.querySelector('#font-larger');
const fontSizeLabel = document.querySelector('#font-size');
const awakeRow = document.querySelector('#awake-row');
const offlineRow = document.querySelector('#offline-row');
const offlineButton = document.querySelector('#save-offline');
const lockButton = document.querySelector('#lock');
const syncTools = document.querySelector('#sync-tools');
const syncForm = document.querySelector('#sync-form');
const bookUrlInput = document.querySelector('#book-url');
const githubTokenFields = document.querySelector('#github-token-fields');
const githubTokenInput = document.querySelector('#github-token');
const syncButton = document.querySelector('#sync-submit');
const syncStatus = document.querySelector('#sync-status');

const positiveId = /^[1-9]\d*$/;
const contentFile = /^[0-9a-f]{24}\.bin$/;
const sourceBookUrl = /^https:\/\/(?:www\.)?lizhiks\.com\/book\/([1-9]\d*)\.html$/;
const dispatchUrl = 'https://api.github.com/repos/maxxiaoqinwang/reader/actions/workflows/reader-pages.yml/dispatches';
const syncEndpoint = readSyncEndpoint();
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const chapterImageUrls = new Map();
const colorPreference = matchMedia('(prefers-color-scheme: dark)');
const pageColors = { light: '#faf9f4', dark: '#151b17' };
const themeKey = 'reader-color-theme';
const progressKey = 'reader-progress';
const contentCache = 'reader-content-v1'; // The service worker keeps published content under this name.
const fontSizes = ['15', '16', '17', '18', '20', '22', '24', '28', '32'];
const lineSpacings = { compact: '1.6', normal: '1.9', loose: '2.2' };
const settingKeys = {
  corner: 'reader-chapter-corner',
  size: 'reader-font-size',
  leading: 'reader-line-spacing',
  awake: 'reader-keep-awake',
};
const settings = {
  corner: readPreference(settingKeys.corner, ['left', 'right']) ?? 'right',
  size: readPreference(settingKeys.size, fontSizes) ?? '17',
  leading: readPreference(settingKeys.leading, Object.keys(lineSpacings)) ?? 'normal',
  awake: readPreference(settingKeys.awake, ['on', 'off']) ?? 'off',
};
const progress = readProgress();
let chosenTheme = readPreference(themeKey, ['light', 'dark']);
let library = null;
let book = null;
let shownChapter = -1;
let chapterTurn = 0;
let passphrase = null;
let loadRequest = null;
let syncRequest = null;
let offlineSave = null;
let screenLock = null;
let noticeTimer = 0;
let placeTimer = 0;

if (syncEndpoint) {
  githubTokenFields.hidden = true;
  githubTokenInput.disabled = true;
  githubTokenInput.required = false;
}

function readPreference(key, choices) {
  try {
    const stored = localStorage.getItem(key);
    return choices.includes(stored) ? stored : null;
  } catch {
    return null;
  }
}

function savePreference(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice stays active on this page when storage is unavailable.
  }
}

// Only numbers are kept on the device: the last book, and for each book the chapter and paragraph reached.
function readProgress() {
  const books = {};
  let last = null;
  try {
    const stored = JSON.parse(localStorage.getItem(progressKey));
    for (const [id, place] of Object.entries(stored?.books ?? {})) {
      if (
        positiveId.test(id) && Array.isArray(place) && place.length === 2 &&
        place.every((number) => Number.isSafeInteger(number) && number >= 0)
      ) {
        books[id] = place;
      }
    }
    if (typeof stored?.last === 'string' && positiveId.test(stored.last)) {
      last = stored.last;
    }
  } catch {
    // Reading starts from the first chapter when nothing usable is stored.
  }
  return { last, books };
}

function showPressed() {
  for (const button of chapterActions.querySelectorAll('button[data-setting]')) {
    const { setting, value } = button.dataset;
    const current = setting === 'theme' ? document.documentElement.dataset.theme : settings[setting];
    button.setAttribute('aria-pressed', String(current === value));
  }
}

function applyTheme() {
  const theme = chosenTheme ?? (colorPreference.matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  themeButton.textContent = theme === 'dark' ? '切换浅色' : '切换深色';
  themeColor.content = pageColors[theme];
  showPressed();
}

function applySettings() {
  const root = document.documentElement;
  root.style.setProperty('--reading-size', Number(settings.size) / 16 + 'rem');
  root.style.setProperty('--reading-leading', lineSpacings[settings.leading]);
  chapterNavigation.dataset.corner = settings.corner;
  fontSizeLabel.textContent = settings.size;
  fontSmaller.disabled = settings.size === fontSizes[0];
  fontLarger.disabled = settings.size === fontSizes[fontSizes.length - 1];
  showPressed();
}

// The first paragraph that reaches below the top edge of the screen.
function topParagraph() {
  const paragraphs = chapterBody.children;
  let low = 0;
  let high = paragraphs.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (paragraphs[middle].getBoundingClientRect().bottom > 1) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return Math.min(low, paragraphs.length - 1);
}

function changeSetting(name, value) {
  if (name === 'theme') {
    chosenTheme = value;
    savePreference(themeKey, value);
    applyTheme();
    return;
  }
  // Text of another size wraps differently, so keep the paragraph being read where it was on screen.
  const reading = shownChapter < 0 ? null : chapterBody.children[topParagraph()];
  const offset = reading?.getBoundingClientRect().top;
  settings[name] = value;
  savePreference(settingKeys[name], value);
  applySettings();
  if (reading) {
    scrollBy(0, reading.getBoundingClientRect().top - offset);
  }
  if (name === 'awake') {
    void keepScreenAwake();
  }
}

function rememberPlace() {
  if (!book?.id || shownChapter < 0) {
    return;
  }
  const place = [book.chapters[shownChapter].id, topParagraph()];
  const known = progress.books[book.id];
  if (progress.last === book.id && known?.[0] === place[0] && known[1] === place[1]) {
    return;
  }
  progress.last = book.id;
  progress.books[book.id] = place;
  savePreference(progressKey, JSON.stringify(progress));
}

function announce(text, lasting = false) {
  clearTimeout(noticeTimer);
  chapterStatus.textContent = text;
  if (text && !lasting) {
    noticeTimer = setTimeout(() => {
      chapterStatus.textContent = '';
    }, 4000);
  }
}

function setMenu(open) {
  chapterMenu.setAttribute('aria-expanded', String(open));
}

// Saving a whole book needs the service worker to be answering this page's requests.
function showOfflineChoice() {
  offlineRow.hidden = !navigator.serviceWorker?.controller || !book?.id;
}

async function keepScreenAwake() {
  const wanted = settings.awake === 'on' && book !== null && document.visibilityState === 'visible';
  if (!wanted) {
    const held = screenLock;
    screenLock = null;
    await held?.release().catch(() => {});
    return;
  }
  if (screenLock || !navigator.wakeLock) {
    return;
  }
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (screenLock) {
      await lock.release();
      return;
    }
    screenLock = lock;
    lock.addEventListener('release', () => {
      if (screenLock === lock) {
        screenLock = null;
      }
    });
    void keepScreenAwake();
  } catch {
    // The browser may refuse, for example to save battery; reading works the same without it.
  }
}

function readSyncEndpoint() {
  const value = document.querySelector('meta[name="reader-sync-endpoint"]')?.content.trim();
  if (!value) {
    return null;
  }
  try {
    const endpoint = new URL(value);
    if (
      endpoint.protocol === 'https:' && endpoint.pathname === '/sync' &&
      !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
    ) {
      return endpoint.href;
    }
  } catch {
    // A missing or invalid endpoint leaves the existing GitHub token flow available.
  }
  return null;
}

function decodeBase64(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Invalid encrypted book');
  }
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function validGaps(missingGlyphs, missingChapterIds) {
  return Number.isSafeInteger(missingGlyphs) && missingGlyphs >= 0 &&
    Array.isArray(missingChapterIds) && missingChapterIds.every((id, index) =>
      Number.isSafeInteger(id) && id > 0 && (index === 0 || id > missingChapterIds[index - 1]));
}

function validParagraphs(paragraphs) {
  return Array.isArray(paragraphs) && paragraphs.length > 0 && paragraphs.every((paragraph) =>
    Array.isArray(paragraph) && paragraph.length > 0 && paragraph.every((part) =>
      typeof part === 'string' || (Number.isInteger(part?.image) && part.image >= 0)));
}

function pngBlobs(images) {
  if (!Array.isArray(images)) {
    throw new Error('Invalid chapter image');
  }
  return images.map((image) => {
    const bytes = decodeBase64(image);
    if (!pngSignature.every((byte, index) => bytes[index] === byte)) {
      throw new Error('Invalid chapter image');
    }
    return new Blob([bytes], { type: 'image/png' });
  });
}

// A book saved as one encrypted file, as built by build_locked_reader.mjs.
function parseBook(value) {
  const chapters = Array.isArray(value)
    ? value.map((chapter) => ({ title: chapter?.title, paragraphs: [[chapter?.body]] }))
    : value?.chapters;
  const images = Array.isArray(value) ? [] : value?.images;
  const { missingGlyphs = 0, missingChapterIds = [] } = value ?? {};
  if (
    !Array.isArray(chapters) || chapters.length === 0 || !validGaps(missingGlyphs, missingChapterIds) ||
    !chapters.every((chapter) => typeof chapter?.title === 'string' && validParagraphs(chapter.paragraphs))
  ) {
    throw new Error('Invalid book format');
  }
  const pictures = Promise.resolve(pngBlobs(images));
  return {
    id: null,
    chapters: chapters.map(({ title }) => ({ title })),
    missingGlyphs,
    missingChapterIds,
    loading: new AbortController(),
    text: (index) => Promise.resolve(chapters[index].paragraphs),
    pictures: () => pictures,
  };
}

// The list of a published book's chapters: each chapter is a file of its own, fetched when it is read.
function parseListing(value) {
  const { chapters, images = null, missingGlyphs = 0, missingChapterIds = [] } = value ?? {};
  if (
    !Array.isArray(chapters) || chapters.length === 0 || !validGaps(missingGlyphs, missingChapterIds) ||
    (images !== null && !contentFile.test(images)) ||
    !chapters.every(({ id, title, file } = {}, index) =>
      Number.isSafeInteger(id) && id > 0 && (index === 0 || id > chapters[index - 1].id) &&
      typeof title === 'string' && contentFile.test(file))
  ) {
    throw new Error('Invalid book format');
  }
  return { chapters, images, missingGlyphs, missingChapterIds };
}

async function readPublished(key, id, file, request) {
  const response = await fetch('./library/' + id + '/' + file, { redirect: 'error', signal: request.signal });
  if (!response.ok) {
    throw new Error('Published content unavailable');
  }
  return openContent(key, await response.arrayBuffer());
}

function publishedBook(id, key, listing) {
  const loading = new AbortController();
  const texts = new Map();
  let pictures = null;
  return {
    id,
    ...listing,
    loading,
    // Keeps the chapter on screen and the one fetched ahead; a failed download is tried again when asked.
    text(index) {
      for (const kept of texts.keys()) {
        if (kept !== index && kept !== index - 1 && kept !== index + 1) {
          texts.delete(kept);
        }
      }
      if (!texts.has(index)) {
        const text = readPublished(key, id, listing.chapters[index].file, loading).then(({ paragraphs }) => {
          if (!validParagraphs(paragraphs)) {
            throw new Error('Invalid chapter format');
          }
          return paragraphs;
        });
        texts.set(index, text);
        text.catch(() => {
          if (texts.get(index) === text) {
            texts.delete(index);
          }
        });
      }
      return texts.get(index);
    },
    pictures() {
      if (!pictures) {
        const wanted = listing.images === null
          ? Promise.resolve([])
          : readPublished(key, id, listing.images, loading).then(({ images }) => pngBlobs(images));
        pictures = wanted;
        wanted.catch(() => {
          if (pictures === wanted) {
            pictures = null;
          }
        });
      }
      return pictures;
    },
  };
}

async function decryptResponse(response, password) {
  if (!response.ok) {
    throw new Error('Encrypted content unavailable');
  }
  const envelope = await response.json();
  if (envelope?.version !== 1) {
    throw new Error('Unsupported encrypted content');
  }
  const salt = decodeBase64(envelope.salt);
  const iv = decodeBase64(envelope.iv);
  const ciphertext = decodeBase64(envelope.ciphertext);
  const key = await deriveReaderKey(password, salt, 'decrypt');
  const cleartext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(cleartext));
}

function startLoad() {
  loadRequest?.abort();
  loadRequest = new AbortController();
  return loadRequest;
}

// The book list changes with every sync, so the browser checks for a newer copy each time.
function fetchContent(path, request) {
  return fetch(path, { cache: 'no-cache', redirect: 'error', signal: request.signal });
}

// The book list is the only file opened with the password: it carries the key to everything else.
async function loadLibrary(password, request) {
  const response = await fetchContent('./library/index.json', request);
  if (response.status === 404) {
    const legacy = await fetchContent('./book.json', request);
    return { books: [], key: null, legacy: parseBook(await decryptResponse(legacy, password)) };
  }
  const catalog = await decryptResponse(response, password);
  const books = catalog?.books;
  if (catalog?.format !== 2 || !Array.isArray(books) || !books.every(({ id, title, manifest } = {}) =>
    typeof id === 'string' && positiveId.test(id) && typeof title === 'string' && contentFile.test(manifest)
  ) || new Set(books.map(({ id }) => id)).size !== books.length) {
    throw new Error('Invalid library');
  }
  return { books, key: await importContentKey(decodeBase64(catalog.key)), legacy: null };
}

// Published files are named after their content, so anything this book no longer lists is out of date.
async function dropStaleFiles(id, manifest, { chapters, images }) {
  if (!('caches' in globalThis) || !navigator.onLine) {
    return;
  }
  try {
    const current = new Set([manifest, images, ...chapters.map(({ file }) => file)]);
    const folder = new URL('./library/' + id + '/', location.href).href;
    const cache = await caches.open(contentCache);
    for (const request of await cache.keys()) {
      if (request.url.startsWith(folder) && !current.has(request.url.slice(folder.length))) {
        await cache.delete(request);
      }
    }
  } catch {
    // Tidying up is optional.
  }
}

function clearChapter() {
  chapterBody.replaceChildren();
  for (const url of chapterImageUrls.values()) {
    URL.revokeObjectURL(url);
  }
  chapterImageUrls.clear();
}

function inlineImage(pictures, index) {
  if (!chapterImageUrls.has(index)) {
    chapterImageUrls.set(index, URL.createObjectURL(pictures[index]));
  }
  const image = document.createElement('img');
  image.alt = '';
  image.src = chapterImageUrls.get(index);
  return image;
}

// Resolves to 'shown', to 'failed', or to 'superseded' when another chapter or book was asked for meanwhile.
async function showChapter(index, { paragraph = 0, scroll = 'title' } = {}) {
  const target = book;
  const chapter = target?.chapters[index];
  if (!chapter) {
    return 'failed';
  }
  chapterTurn += 1;
  const turn = chapterTurn;
  const superseded = () => turn !== chapterTurn || book !== target;
  chapterSelect.selectedIndex = index;
  setMenu(false);
  announce('');
  const waiting = setTimeout(() => {
    if (!superseded()) {
      announce('正在加载章节…', true);
    }
  }, 400);

  let paragraphs;
  let pictures = [];
  try {
    paragraphs = await target.text(index);
    const images = paragraphs.flat().filter((part) => typeof part !== 'string');
    if (images.length > 0) {
      pictures = await target.pictures();
      if (!images.every((part) => pictures[part.image])) {
        throw new Error('Invalid chapter image');
      }
    }
  } catch {
    if (superseded()) {
      return 'superseded';
    }
    chapterSelect.selectedIndex = shownChapter;
    announce(shownChapter < 0 ? '' : '这一章暂时读不出来，请检查网络后再试。');
    return 'failed';
  } finally {
    clearTimeout(waiting);
  }
  if (superseded()) {
    return 'superseded';
  }

  announce('');
  clearChapter();
  shownChapter = index;
  chapterTitle.textContent = chapter.title;
  const fragment = document.createDocumentFragment();
  for (const parts of paragraphs) {
    const element = document.createElement('p');
    for (const part of parts) {
      element.append(typeof part === 'string' ? part : inlineImage(pictures, part.image));
    }
    fragment.append(element);
  }
  chapterBody.append(fragment);
  const last = index === target.chapters.length - 1;
  previousChapter.disabled = index === 0;
  nextChapter.disabled = last;
  continueButton.hidden = last;
  chapterEnd.hidden = !last;
  chapterControls.hidden = false;

  if (scroll === 'top') {
    scrollTo(0, 0);
  } else if (scroll === 'resume' && paragraph > 0) {
    (chapterBody.children[paragraph] ?? chapterBody.lastElementChild).scrollIntoView({ block: 'start' });
  } else {
    chapterTitle.scrollIntoView({ block: 'start' });
  }
  rememberPlace();
  if (!last) {
    // Fetch the next chapter ahead so that turning the page does not wait for the network.
    target.text(index + 1).catch(() => {});
  }
  return 'shown';
}

async function turnChapter(direction) {
  if (await showChapter(shownChapter + direction) === 'shown') {
    chapterTitle.focus({ preventScroll: true });
  }
}

function clearBook() {
  book?.loading.abort();
  book = null;
  shownChapter = -1;
  chapterTurn += 1;
  offlineSave?.abort();
  offlineSave = null;
  offlineButton.disabled = false;
  chapterSelect.replaceChildren();
  chapterTitle.textContent = '';
  clearChapter();
  setMenu(false);
  announce('');
  chapterControls.hidden = true;
  void keepScreenAwake();
}

// Opens the book where it was last read on this device, or at its first chapter.
async function openBook(value) {
  book = value;
  showOfflineChoice();
  chapterSelect.replaceChildren(...value.chapters.map(({ title }) => new Option(title)));
  const place = value.id === null ? undefined : progress.books[value.id];
  const saved = place ? value.chapters.findIndex(({ id }) => id === place[0]) : -1;
  const outcome = await showChapter(
    Math.max(saved, 0), saved < 0 ? { scroll: 'top' } : { paragraph: place[1], scroll: 'resume' },
  );
  if (book === value && outcome !== 'failed') {
    readerStatus.textContent = [
      value.missingChapterIds.length ? `${value.missingChapterIds.length} 章暂缺，可再次同步补齐。` : '',
      value.missingGlyphs ? `${value.missingGlyphs} 张字图暂缺，正文已用「□」标出。` : '',
    ].filter(Boolean).join(' ');
    void keepScreenAwake();
  }
  return outcome;
}

function showLibrary({ books, key, legacy }) {
  clearBook();
  library = legacy ? null : { books, key };
  bookControls.hidden = legacy !== null;
  bookSelect.replaceChildren(
    new Option('请选择书籍', ''),
    ...books.map(({ title, id }) => new Option(title, id)),
  );
  readerStatus.textContent = books.length === 0 && !legacy ? '书单为空，可先添加书籍。' : '';
  if (legacy) {
    void openBook(legacy);
  }
}

function lockReader() {
  rememberPlace();
  passphrase = null;
  library = null;
  loadRequest?.abort();
  loadRequest = null;
  syncRequest?.abort();
  syncRequest = null;
  clearBook();
  bookSelect.replaceChildren();
  readerStatus.textContent = '';
  syncTools.open = false;
  syncForm.reset();
  syncButton.disabled = false;
  syncStatus.replaceChildren();
  readerContent.hidden = true;
  lockButton.hidden = true;
  unlockForm.reset();
  unlockForm.hidden = false;
  unlockStatus.textContent = '';
  passwordInput.focus();
}

async function loadSelectedBook() {
  const shelf = library;
  if (passphrase === null || !shelf) {
    return;
  }
  rememberPlace();
  const request = startLoad();
  const id = bookSelect.value;
  clearBook();
  readerStatus.textContent = '';
  const entry = shelf.books.find((candidate) => candidate.id === id);
  if (!entry) {
    loadRequest = null;
    return;
  }
  readerStatus.textContent = '正在加载书籍…';
  let outcome = 'failed';
  try {
    const listing = parseListing(await readPublished(shelf.key, id, entry.manifest, request));
    if (loadRequest !== request) {
      return;
    }
    outcome = await openBook(publishedBook(id, shelf.key, listing));
    if (outcome === 'shown') {
      void dropStaleFiles(id, entry.manifest, listing);
    }
  } catch {
    // Reported below.
  } finally {
    if (loadRequest === request) {
      loadRequest = null;
      if (outcome === 'failed') {
        clearBook();
        bookSelect.value = '';
        readerStatus.textContent = '这本书暂时无法读取，请重选或刷新书单。';
      }
    }
  }
}

async function refreshLibrary() {
  const password = passphrase;
  if (password === null) {
    return;
  }
  rememberPlace();
  const request = startLoad();
  const selectedId = bookSelect.value;
  readerStatus.textContent = '正在刷新书单…';
  try {
    const catalog = await loadLibrary(password, request);
    if (loadRequest === request) {
      showLibrary(catalog);
      if (catalog.books.some(({ id }) => id === selectedId)) {
        bookSelect.value = selectedId;
        void loadSelectedBook();
      }
    }
  } catch {
    if (loadRequest === request) {
      if (!book) {
        bookSelect.value = '';
      }
      readerStatus.textContent = '书单暂时无法刷新，请稍后再试。';
    }
  } finally {
    if (loadRequest === request) {
      loadRequest = null;
    }
  }
}

// Downloads every chapter of the open book; the service worker keeps them for reading without a connection.
async function saveBookOffline() {
  const target = book;
  if (!target?.id || offlineSave) {
    return;
  }
  const request = new AbortController();
  offlineSave = request;
  offlineButton.disabled = true;
  const files = target.chapters.map(({ file }) => file);
  if (target.images !== null) {
    files.push(target.images);
  }
  const total = files.length;
  let saved = 0;
  const download = async () => {
    while (files.length > 0) {
      const response = await fetch('./library/' + target.id + '/' + files.pop(), {
        redirect: 'error', signal: request.signal,
      });
      if (!response.ok) {
        throw new Error('Published content unavailable');
      }
      await response.arrayBuffer();
      saved += 1;
      if (offlineSave === request) {
        announce(`正在保存 ${saved}/${total}…`, true);
      }
    }
  };
  try {
    // Asks the browser not to clear this site's files when the device runs low on space.
    navigator.storage?.persist?.()?.catch(() => {});
    await Promise.all([download(), download(), download(), download()]);
    if (offlineSave === request) {
      announce('整本书已保存，没有网络时也能读。');
    }
  } catch {
    request.abort();
    if (offlineSave === request) {
      announce('保存中断了，请检查网络后再试。');
    }
  } finally {
    if (offlineSave === request) {
      offlineSave = null;
      offlineButton.disabled = false;
    }
  }
}

unlockForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (unlockButton.disabled) {
    return;
  }

  if (!globalThis.crypto?.subtle) {
    unlockStatus.textContent = '请使用支持加密的浏览器打开。';
    return;
  }

  const password = passwordInput.value;
  passwordInput.value = '';
  passwordInput.disabled = true;
  unlockButton.disabled = true;
  unlockStatus.textContent = '正在解锁…';

  const request = startLoad();
  try {
    const catalog = await loadLibrary(password, request);
    if (loadRequest !== request) {
      return;
    }
    passphrase = password;
    showLibrary(catalog);
    unlockStatus.textContent = '';
    unlockForm.hidden = true;
    readerContent.hidden = false;
    lockButton.hidden = false;
    if (catalog.books.some(({ id }) => id === progress.last)) {
      bookSelect.value = progress.last;
      void loadSelectedBook();
    } else if (!catalog.legacy) {
      bookSelect.focus();
    }
  } catch (error) {
    if (loadRequest === request) {
      lockReader();
      unlockStatus.textContent = error.name === 'OperationError'
        ? '口令不正确，或内容已损坏。'
        : '暂时无法读取，请稍后重试。';
    }
  } finally {
    if (loadRequest === request) {
      loadRequest = null;
    }
    passwordInput.disabled = false;
    unlockButton.disabled = false;
    if (!unlockForm.hidden) {
      passwordInput.focus();
    }
  }
});

syncForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (passphrase === null || syncRequest) {
    return;
  }
  const match = sourceBookUrl.exec(bookUrlInput.value.trim());
  if (!match) {
    syncStatus.textContent = '请输入荔枝小说的 HTTPS 书籍页链接。';
    return;
  }
  const bookUrl = 'https://www.lizhiks.com/book/' + match[1] + '.html';
  const headers = { 'Content-Type': 'application/json' };
  let body;
  if (syncEndpoint) {
    body = { password: passphrase, book_url: bookUrl };
  } else {
    const token = githubTokenInput.value.trim();
    if (!/^github_pat_[A-Za-z0-9_]+$/.test(token)) {
      syncStatus.textContent = '请输入以 github_pat_ 开头的细粒度令牌。';
      return;
    }
    githubTokenInput.value = '';
    headers.Accept = 'application/vnd.github+json';
    headers.Authorization = 'Bearer ' + token;
    headers['X-GitHub-Api-Version'] = '2026-03-10';
    body = { ref: 'main', inputs: { book_url: bookUrl, deploy: true } };
  }
  const request = new AbortController();
  syncRequest = request;
  syncButton.disabled = true;
  syncStatus.textContent = '正在提交同步请求…';
  try {
    const result = await fetch(syncEndpoint ?? dispatchUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: request.signal,
    });
    if (syncRequest !== request) {
      return;
    }
    if (!result.ok) {
      if (!syncEndpoint) {
        syncStatus.textContent = 'GitHub 未接受同步请求（HTTP ' + result.status + '），请检查令牌权限。';
      } else if (result.status === 401) {
        syncStatus.textContent = '同步服务未接受当前阅读口令。';
      } else if (result.status === 429) {
        syncStatus.textContent = '同步请求过多，请稍后再试。';
      } else {
        syncStatus.textContent = '同步服务未接受请求（HTTP ' + result.status + '）。';
      }
      return;
    }
    const data = await result.json().catch(() => null);
    if (syncRequest !== request) {
      return;
    }
    syncStatus.textContent = '已提交同步请求。发布完成后，请刷新书单。';
    if (Number.isSafeInteger(data?.workflow_run_id) && data.workflow_run_id > 0) {
      const link = document.createElement('a');
      link.href = 'https://github.com/maxxiaoqinwang/reader/actions/runs/' + data.workflow_run_id;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '查看运行进度';
      syncStatus.append(' ', link);
    }
  } catch {
    if (syncRequest === request) {
      syncStatus.textContent = syncEndpoint
        ? '暂时无法连接同步服务，请稍后再试。'
        : '暂时无法连接 GitHub，请稍后再试。';
    }
  } finally {
    if (syncRequest === request) {
      syncRequest = null;
      syncButton.disabled = false;
    }
  }
});

bookSelect.addEventListener('change', loadSelectedBook);
refreshButton.addEventListener('click', refreshLibrary);
chapterSelect.addEventListener('change', () => showChapter(chapterSelect.selectedIndex));
chapterMenu.addEventListener('click', () => {
  setMenu(chapterMenu.getAttribute('aria-expanded') !== 'true');
});
chapterActions.addEventListener('click', (event) => {
  const choice = event.target.closest('button[data-setting]');
  if (choice) {
    changeSetting(choice.dataset.setting, choice.dataset.value);
  }
});
chapterNavigation.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && chapterMenu.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    chapterMenu.focus();
  }
});
document.addEventListener('pointerdown', (event) => {
  if (!chapterNavigation.contains(event.target)) {
    setMenu(false);
  }
});
previousChapter.addEventListener('click', () => turnChapter(-1));
nextChapter.addEventListener('click', () => turnChapter(1));
continueButton.addEventListener('click', () => turnChapter(1));
fontSmaller.addEventListener('click', () => changeSetting('size', fontSizes[fontSizes.indexOf(settings.size) - 1]));
fontLarger.addEventListener('click', () => changeSetting('size', fontSizes[fontSizes.indexOf(settings.size) + 1]));
offlineButton.addEventListener('click', saveBookOffline);
lockButton.addEventListener('click', lockReader);

themeButton.addEventListener('click', () => {
  changeSetting('theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});
if (colorPreference.addEventListener) {
  colorPreference.addEventListener('change', applyTheme);
} else {
  colorPreference.addListener(applyTheme);
}

addEventListener('scroll', () => {
  clearTimeout(placeTimer);
  placeTimer = setTimeout(rememberPlace, 250);
}, { passive: true });
addEventListener('pagehide', rememberPlace);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    rememberPlace();
  }
  void keepScreenAwake();
});

awakeRow.hidden = !navigator.wakeLock;
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('controllerchange', showOfflineChoice);
  navigator.serviceWorker.register('./sw.js').then(showOfflineChoice, () => {});
}
applyTheme();
applySettings();
