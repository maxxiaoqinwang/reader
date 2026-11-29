import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { importContentKey, openContent } from '../locked-reader/content.js';
import { decryptBook, encryptBook, requireBookData, validChapterIds } from './book-package.mjs';
import { copyReaderScripts, readerPage } from './reader-site.mjs';
import { contentKeys, publishBook } from './site-content.mjs';

const seed = {
  id: '229314',
  title: '借妻',
  chapterIds: Array.from({ length: 15 }, (_, index) => index + 1),
};
const manifestName = 'index.json';

class LibraryError extends Error {}

function validateEntry(book) {
  const { id, title, chapterIds } = book;
  if (
    typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id) ||
    typeof title !== 'string' || !title.trim() ||
    !validChapterIds(chapterIds) || chapterIds.length === 0
  ) {
    throw new Error('Invalid library metadata');
  }
}

function validateChapterCoverage(chapterIds, book) {
  const available = new Set(chapterIds);
  if (chapterIds.length !== book.chapters.length || book.missingChapterIds?.some(id => available.has(id))) {
    throw new LibraryError('Book chapter data does not match its chapter list.');
  }
  return available;
}

function paragraphCount(chapters) {
  return chapters.reduce((sum, chapter) => sum + chapter.paragraphs.length, 0);
}

async function readLibrary(folder, password) {
  const manifestPath = join(folder, manifestName);
  const files = await readdir(folder);
  const saved = files.includes(manifestName);
  if (!saved && (files.length !== 1 || files[0] !== seed.id + '.json')) {
    throw new LibraryError('Missing the original encrypted library.');
  }
  const encryptedIndex = saved ? await readFile(manifestPath, 'utf-8') : null;
  const originalIndex = saved ? await decryptBook(encryptedIndex, password) : null;
  const manifest = saved ? JSON.parse(originalIndex) : { books: [seed] };
  if (!Array.isArray(manifest.books) || manifest.books.length === 0) {
    throw new Error('Invalid library');
  }
  const volumes = new Map();
  for (const entry of manifest.books) {
    validateEntry(entry);
    if (volumes.has(entry.id)) throw new Error('Duplicated book');
    const encrypted = await readFile(join(folder, entry.id + '.json'), 'utf-8');
    const serialized = await decryptBook(encrypted, password);
    const book = JSON.parse(serialized);
    requireBookData(book);
    validateChapterCoverage(entry.chapterIds, book);
    volumes.set(entry.id, {
      encrypted, serialized, missingGlyphs: book.missingGlyphs ?? 0, paragraphs: paragraphCount(book.chapters),
    });
  }
  if (!volumes.has(seed.id) || files.length !== volumes.size + Number(saved)) {
    throw new Error('Incomplete library state');
  }
  return { manifest, volumes, originalIndex, encryptedIndex };
}

async function sealVerified(serialized, password) {
  const encrypted = await encryptBook(serialized, password);
  if (await decryptBook(encrypted, password) !== serialized) throw new Error('Verification failed');
  return encrypted;
}

async function addBook(library, sourcePath, password) {
  const source = JSON.parse(await readFile(sourcePath, 'utf-8'));
  const { id, title, chapterIds, chapters, images, missingGlyphs = 0, missingChapterIds = [] } = source;
  const entry = { id, title, chapterIds };
  validateEntry(entry);
  const book = { chapters, images, missingGlyphs, missingChapterIds };
  requireBookData(book);
  const nextIds = validateChapterCoverage(chapterIds, book);
  if (missingGlyphs === 0) delete book.missingGlyphs;
  if (missingChapterIds.length === 0) delete book.missingChapterIds;

  const index = library.manifest.books.findIndex(existing => existing.id === id);
  const previous = library.volumes.get(id);
  if (index >= 0) {
    const previousIds = library.manifest.books[index].chapterIds;
    const catalogIds = new Set([...chapterIds, ...missingChapterIds]);
    if (!previousIds.every(chapter => catalogIds.has(chapter))) {
      throw new LibraryError('The source listing is missing previously saved chapters.');
    }
    if (!previousIds.every(chapter => nextIds.has(chapter))) {
      console.log('Kept the existing copy because some previously saved chapters timed out.');
      return;
    }
    // Longer saved chapters mean the old copy lacked text, such as the later pages of each chapter.
    const saved = new Set(previousIds);
    const extended = paragraphCount(chapters.filter((_, position) => saved.has(chapterIds[position]))) >
      previous.paragraphs;
    if (!extended && (missingGlyphs > previous.missingGlyphs || (
      missingGlyphs > 0 && missingGlyphs === previous.missingGlyphs && chapterIds.length === previousIds.length
    ))) {
      console.log('Kept the existing copy because the download did not improve coverage.');
      return;
    }
    library.manifest.books[index] = entry;
  } else {
    library.manifest.books.push(entry);
  }

  const serialized = JSON.stringify(book);
  if (previous?.serialized !== serialized) {
    const encrypted = await sealVerified(serialized, password);
    library.volumes.set(id, { encrypted, serialized, missingGlyphs });
  }
}

function syncEndpoint(value) {
  if (!value?.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new LibraryError('Invalid reader sync endpoint.');
  }
  if (
    url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
    url.pathname !== '/sync' || !/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)
  ) {
    throw new LibraryError('Expected a Cloudflare Workers HTTPS sync endpoint.');
  }
  return url;
}

async function readerHtml(endpoint) {
  let html;
  try {
    html = await readerPage();
  } catch {
    throw new LibraryError('Unexpected reader template.');
  }
  if (!endpoint) return html;

  const marker = '<meta name="reader-sync-endpoint" content="">';
  const connectionPolicy = "connect-src 'self' https://api.github.com";
  if (!html.includes(marker) || !html.includes(connectionPolicy)) {
    throw new LibraryError('Missing sync configuration in the reader template.');
  }
  return html
    .replace(marker, '<meta name="reader-sync-endpoint" content="' + endpoint.href + '">')
    .replace(connectionPolicy, "connect-src 'self' " + endpoint.origin);
}

// The source site shows some characters as small pictures. glyph-text.json maps the SHA-256 digest of
// each picture to the Unicode code point (in hexadecimal) of the character it shows.
async function readGlyphText() {
  try {
    const list = JSON.parse(await readFile(new URL('./glyph-text.json', import.meta.url), 'utf-8'));
    const entries = Object.entries(list);
    if (!Array.isArray(list) && entries.every(([digest, code]) =>
      /^[0-9a-f]{64}$/.test(digest) && typeof code === 'string' && /^[0-9a-f]{4,5}$/.test(code))) {
      return Object.fromEntries(entries.map(([digest, code]) => [digest, String.fromCodePoint(parseInt(code, 16))]));
    }
  } catch {
    // Reported below.
  }
  throw new LibraryError('Invalid glyph text list.');
}

// The published site holds each chapter as its own small file, so a phone only downloads what it shows.
// The saved library keeps whole books; nothing here changes it.
async function writeRelease(site, library, password, html) {
  const books = join(site, 'library');
  await mkdir(site);
  await mkdir(books);
  await writeFile(join(site, 'index.html'), html, 'utf-8');
  await copyReaderScripts(site);

  const glyphText = await readGlyphText();
  const keys = contentKeys(password);
  const readerKey = await importContentKey(keys.encryption);
  const catalog = { format: 2, key: keys.encryption.toString('base64'), books: [] };
  const totals = { files: 0, bytes: 0, glyphsAsText: 0, glyphsAsImages: 0, noticesRemoved: 0 };
  for (const entry of library.manifest.books) {
    const book = JSON.parse(library.volumes.get(entry.id).serialized);
    const { files, manifest, counts } = publishBook(keys, entry, book, glyphText);
    await mkdir(join(books, entry.id));
    for (const [name, { file, value }] of files) {
      // Read every file back the way the reader will before publishing it.
      if (JSON.stringify(await openContent(readerKey, file)) !== JSON.stringify(value)) {
        throw new Error('Verification failed');
      }
      await writeFile(join(books, entry.id, name), file);
      totals.files += 1;
      totals.bytes += file.length;
    }
    for (const count of Object.keys(counts)) totals[count] += counts[count];
    catalog.books.push({ id: entry.id, title: entry.title, manifest });
  }
  await writeFile(join(books, manifestName), await sealVerified(JSON.stringify(catalog), password), 'utf-8');
  const alias = join(site, 'locked');
  await mkdir(alias);
  await writeFile(join(alias, 'index.html'), [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="refresh" content="0; url=../">',
    '<title>我的在线阅读器</title>',
    '<a href="../">进入阅读器</a>',
    '</html>',
  ].join('\n'), 'utf-8');
  return totals;
}

async function main() {
  const [folder, site, sourcePath] = process.argv.slice(2);
  const password = process.env.READER_PASSWORD;
  if (!folder || !site || !password?.trim()) throw new LibraryError('Missing library input or password.');

  const html = await readerHtml(syncEndpoint(process.env.READER_SYNC_ENDPOINT));
  const library = await readLibrary(folder, password);
  if (sourcePath) await addBook(library, sourcePath, password);
  const index = JSON.stringify(library.manifest);
  const encryptedIndex = index === library.originalIndex
    ? library.encryptedIndex
    : await sealVerified(index, password);
  const published = await writeRelease(site, library, password, html);

  for (const [id, book] of library.volumes) {
    await writeFile(join(folder, id + '.json'), book.encrypted, 'utf-8');
  }
  await writeFile(join(folder, manifestName), encryptedIndex, 'utf-8');
  const count = library.manifest.books.reduce((sum, entry) => sum + entry.chapterIds.length, 0);
  console.log('Encrypted library verified: ' + library.volumes.size + ' books, ' + count + ' chapters.');
  console.log(
    'Published site: ' + published.files + ' content files, ' + published.bytes + ' bytes; ' +
    published.glyphsAsText + ' glyph images shown as text, ' + published.glyphsAsImages + ' kept as images; ' +
    published.noticesRemoved + ' site notices removed.',
  );
}

main().catch(error => {
  console.error(error instanceof LibraryError ? error.message : 'Could not verify the encrypted library.');
  process.exitCode = 1;
});
