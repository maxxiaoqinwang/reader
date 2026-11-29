// Run with: node --test scripts/site-content.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { constants, deflateSync } from 'node:zlib';
import { importContentKey, openContent } from '../locked-reader/content.js';
import { inflate } from '../locked-reader/inflate.js';
import { decryptBook, encryptBook } from './book-package.mjs';
import { contentKeys, publishBook, readableBook, sealContent } from './site-content.mjs';

const run = promisify(execFile);
const notice = '如果出现文字缺失，格式混乱请取消转码/退出阅读模式';
const png = () => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(40)]).toString('base64');
const digest = image => createHash('sha256').update(Buffer.from(image, 'base64')).digest('hex');

async function withoutDecompressionStream(action) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'DecompressionStream');
  Object.defineProperty(globalThis, 'DecompressionStream', { value: undefined, configurable: true });
  try {
    return await action();
  } finally {
    Object.defineProperty(globalThis, 'DecompressionStream', original);
  }
}

test('the fallback decompressor matches zlib for every block type', () => {
  const text = Buffer.from('第一章 山雨欲来风满楼，溪云初起日沉阁。'.repeat(4000));
  const samples = [
    Buffer.alloc(0), Buffer.from('a'), Buffer.from('abcabcabcabc'), randomBytes(70_000), text,
    Buffer.concat([randomBytes(40_000), text, randomBytes(40_000), text]), Buffer.alloc(300_000, 7),
  ];
  const settings = [
    ...Array.from({ length: 10 }, (_, level) => ({ level })),
    { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }, { strategy: constants.Z_RLE },
    { level: 9, windowBits: 9 }, { level: 1, memLevel: 1 },
  ];
  for (const sample of samples) {
    for (const setting of settings) {
      assert.ok(sample.equals(Buffer.from(inflate(deflateSync(sample, setting)))), JSON.stringify(setting));
    }
  }
});

test('the fallback decompressor rejects damaged data', () => {
  const packed = deflateSync(Buffer.from('山雨欲来风满楼'.repeat(50)));
  const badChecksum = Buffer.from(packed);
  badChecksum[badChecksum.length - 1] ^= 1;
  assert.throws(() => inflate(badChecksum));
  assert.throws(() => inflate(packed.subarray(0, packed.length - 5)));
  assert.throws(() => inflate(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])));
  assert.throws(() => inflate(Buffer.alloc(0)));
});

test('published content opens in the reader, with or without DecompressionStream', async () => {
  const keys = contentKeys(randomUUID());
  const key = await importContentKey(keys.encryption);
  const value = { paragraphs: [['春眠不觉晓，', { image: 0 }, '处处闻啼鸟。'], ['夜来风雨声，花落知多少。'.repeat(300)]] };
  const { name, file } = sealContent(keys, value);
  assert.match(name, /^[0-9a-f]{24}\.bin$/);
  assert.deepEqual(await openContent(key, file), value);
  assert.deepEqual(await withoutDecompressionStream(() => openContent(key, file)), value);

  const damaged = Buffer.from(file);
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(openContent(key, damaged));
  const otherKey = await importContentKey(contentKeys(randomUUID()).encryption);
  await assert.rejects(openContent(otherKey, file));
});

test('the same password and content always give the same file', () => {
  const password = randomUUID();
  const first = sealContent(contentKeys(password), { paragraphs: [['甲']] });
  const again = sealContent(contentKeys(password), { paragraphs: [['甲']] });
  const changed = sealContent(contentKeys(password), { paragraphs: [['乙']] });
  const otherPassword = sealContent(contentKeys(randomUUID()), { paragraphs: [['甲']] });
  assert.equal(first.name, again.name);
  assert.ok(first.file.equals(again.file));
  assert.notEqual(first.name, changed.name);
  assert.ok(!first.file.subarray(0, 12).equals(changed.file.subarray(0, 12)), 'different content, different nonce');
  assert.notEqual(first.name, otherPassword.name);
});

test('known glyph images become text and the site notice is dropped', () => {
  const [known, unknown, alsoKnown] = [png(), png(), png()];
  const book = {
    images: [known, unknown, alsoKnown],
    chapters: [
      { title: '第一章', paragraphs: [[notice], ['他', { image: 0 }, { image: 2 }, '说：', { image: 1 }, '好'], [{ image: 0 }]] },
      { title: '第二章', paragraphs: [[notice]] },
      { title: '第三章', paragraphs: [[{ image: 1 }, { image: 1 }, '。'], [notice]] },
    ],
  };
  const { chapters, images, counts } = readableBook(book, { [digest(known)]: '笑', [digest(alsoKnown)]: '着' });
  assert.deepEqual(images, [unknown]);
  assert.deepEqual(chapters, [
    { title: '第一章', paragraphs: [['他笑着说：', { image: 0 }, '好'], ['笑']] },
    { title: '第二章', paragraphs: [[notice]] },
    { title: '第三章', paragraphs: [[{ image: 0 }, { image: 0 }, '。'], [notice]] },
  ]);
  assert.deepEqual(counts, { glyphsAsText: 3, glyphsAsImages: 3, noticesRemoved: 1 });
  assert.deepEqual(readableBook(book, {}).images, book.images);
});

test('a published book lists its chapters, images and gaps', async () => {
  const keys = contentKeys(randomUUID());
  const key = await importContentKey(keys.encryption);
  const book = {
    images: [png()],
    chapters: [
      { title: '第一章', paragraphs: [[notice], ['正文', { image: 0 }]] },
      { title: '第三章', paragraphs: [['正文三']] },
    ],
    missingGlyphs: 2,
    missingChapterIds: [2],
  };
  const { files, manifest } = publishBook(keys, { chapterIds: [1, 3] }, book, {});
  const listing = await openContent(key, files.get(manifest).file);
  assert.deepEqual(listing.chapters.map(({ id, title }) => [id, title]), [[1, '第一章'], [3, '第三章']]);
  assert.equal(listing.missingGlyphs, 2);
  assert.deepEqual(listing.missingChapterIds, [2]);
  assert.deepEqual(await openContent(key, files.get(listing.chapters[0].file).file),
    { paragraphs: [['正文', { image: 0 }]] });
  assert.deepEqual(await openContent(key, files.get(listing.images).file), { images: book.images });
  assert.equal(files.size, 4);

  const plain = publishBook(keys, { chapterIds: [1] }, { images: [], chapters: [book.chapters[1]] }, {});
  assert.deepEqual(Object.keys(await openContent(key, plain.files.get(plain.manifest).file)), ['chapters']);
});

test('the library build publishes one small file per chapter', async t => {
  const password = randomUUID();
  const work = await mkdtemp(join(tmpdir(), 'reader-site-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const library = join(work, 'library');
  await mkdir(library);

  const glyph = png();
  const books = {
    229314: {
      title: '示例一',
      chapterIds: [1, 2, 3],
      book: {
        images: [glyph],
        chapters: [1, 2, 3].map(number => ({
          title: '第' + number + '章',
          paragraphs: [[notice], ['第' + number + '章的正文，', { image: 0 }, '结束。'], ['再一段。'.repeat(200)]],
        })),
      },
    },
    7: { title: '示例二', chapterIds: [5], book: { images: [], chapters: [{ title: '楔子', paragraphs: [['只有一段。']] }] } },
  };
  const index = { books: Object.entries(books).map(([id, { title, chapterIds }]) => ({ id, title, chapterIds })) };
  index.books.sort((a, b) => Number(b.id) - Number(a.id));
  for (const [id, { book }] of Object.entries(books)) {
    await writeFile(join(library, id + '.json'), await encryptBook(JSON.stringify(book), password));
  }
  await writeFile(join(library, 'index.json'), await encryptBook(JSON.stringify(index), password));
  const added = join(work, 'added.json');
  await writeFile(added, JSON.stringify({
    id: '42', title: '示例三', chapterIds: [1], images: [], chapters: [{ title: '第一章', paragraphs: [[notice], ['新书。']] }],
  }));

  const script = fileURLToPath(new URL('./manage-library.mjs', import.meta.url));
  const build = async (site, ...extra) => {
    const { stdout } = await run(process.execPath, [script, library, site, ...extra], {
      env: { ...process.env, READER_PASSWORD: password, READER_SYNC_ENDPOINT: '' },
    });
    return stdout;
  };
  const first = join(work, 'site-1');
  const second = join(work, 'site-2');
  const third = join(work, 'site-3');
  const log = await build(first);
  assert.match(log, /Encrypted library verified: 2 books, 4 chapters\./);
  assert.match(log, /Published site: 7 content files, \d+ bytes; 0 glyph images shown as text, 3 kept as images; 3 site notices removed\./);
  await build(second);
  await build(third, added);

  // The saved library is untouched by a plain rebuild and gains the added book afterwards.
  assert.deepEqual((await readdir(library)).sort(), ['229314.json', '42.json', '7.json', 'index.json']);

  const readerFiles = (await readdir(new URL('../locked-reader/', import.meta.url))).sort();
  assert.deepEqual((await readdir(first)).sort(), [...readerFiles, 'library', 'locked'].sort());
  assert.deepEqual((await readdir(join(first, 'library'))).sort(), ['229314', '7', 'index.json']);

  const html = await readFile(join(first, 'index.html'), 'utf-8');
  // A browser reads every line break as a line feed before it checks the stylesheet against the policy.
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1].replace(/\r\n?/g, '\n');
  assert.ok(html.includes("style-src 'sha256-" + createHash('sha256').update(style).digest('base64') + "'"));
  assert.match(html, /\.\/reader\.js\?v=[0-9a-f]{12}"/);
  assert.equal(html, await readFile(join(second, 'index.html'), 'utf-8'));

  const open = async site => {
    const catalog = JSON.parse(await decryptBook(await readFile(join(site, 'library', 'index.json'), 'utf-8'), password));
    assert.equal(catalog.format, 2);
    const key = await importContentKey(Buffer.from(catalog.key, 'base64'));
    const read = async (id, name) => openContent(key, await readFile(join(site, 'library', id, name)));
    const shelf = {};
    for (const { id, title, manifest } of catalog.books) {
      const listing = await read(id, manifest);
      const chapters = [];
      for (const { id: chapterId, title: chapterTitle, file } of listing.chapters) {
        chapters.push({ id: chapterId, title: chapterTitle, ...await read(id, file) });
      }
      shelf[id] = { title, chapters, images: listing.images ? (await read(id, listing.images)).images : [] };
    }
    return { catalog, shelf };
  };

  const { catalog, shelf } = await open(first);
  assert.deepEqual(catalog.books.map(({ id }) => id), ['229314', '7']);
  assert.equal(shelf[229314].title, '示例一');
  assert.deepEqual(shelf[229314].images, [glyph]);
  assert.deepEqual(shelf[229314].chapters[1], {
    id: 2, title: '第2章', paragraphs: [['第2章的正文，', { image: 0 }, '结束。'], ['再一段。'.repeat(200)]],
  });
  assert.deepEqual(shelf[7].chapters, [{ id: 5, title: '楔子', paragraphs: [['只有一段。']] }]);

  // A rebuild publishes identical content files, so a phone keeps what it already downloaded.
  for (const id of ['229314', '7']) {
    const names = (await readdir(join(first, 'library', id))).sort();
    assert.deepEqual((await readdir(join(second, 'library', id))).sort(), names);
    assert.deepEqual((await readdir(join(third, 'library', id))).sort(), names);
    for (const name of names) {
      assert.match(name, /^[0-9a-f]{24}\.bin$/);
      assert.ok((await readFile(join(first, 'library', id, name)))
        .equals(await readFile(join(second, 'library', id, name))));
    }
  }
  assert.deepEqual((await open(second)).shelf, shelf);

  const grown = await open(third);
  assert.deepEqual(grown.catalog.books.map(({ id }) => id), ['229314', '7', '42']);
  assert.deepEqual(grown.shelf[42].chapters, [{ id: 1, title: '第一章', paragraphs: [['新书。']] }]);
  assert.equal(grown.catalog.key, catalog.key);
});
