import { createCipheriv, createHash, createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto';
import { deflateSync } from 'node:zlib';

// The source site opens every page of a chapter with this sentence.
const siteNotice = '如果出现文字缺失，格式混乱请取消转码/退出阅读模式';

// The same password always gives the same keys, so an unchanged chapter is published as the same bytes
// under the same name and stays in the reader's cache from one deployment to the next.
export function contentKeys(password) {
  const master = pbkdf2Sync(password, 'reader published content v1', 600_000, 32, 'sha256');
  const derive = purpose => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), purpose, 32));
  return { encryption: derive('encryption'), nonce: derive('nonce') };
}

export function sealContent(keys, value) {
  const compressed = deflateSync(JSON.stringify(value), { level: 9 });
  // AES-GCM must never reuse a nonce for different data: this one is a keyed digest of the data itself.
  const nonce = createHmac('sha256', keys.nonce).update(compressed).digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', keys.encryption, nonce);
  const file = Buffer.concat([nonce, cipher.update(compressed), cipher.final(), cipher.getAuthTag()]);
  return { name: createHash('sha256').update(file).digest('hex').slice(0, 24) + '.bin', file };
}

// Turns a saved book into what the reader shows: glyph images with a known character become text,
// and the site notice at the top of each chapter is left out.
export function readableBook(book, glyphText) {
  const images = [];
  const replacements = book.images.map(image => {
    const digest = createHash('sha256').update(Buffer.from(image, 'base64')).digest('hex');
    return Object.hasOwn(glyphText, digest) ? glyphText[digest] : { image: images.push(image) - 1 };
  });
  const counts = { glyphsAsText: 0, glyphsAsImages: 0, noticesRemoved: 0 };

  const chapters = book.chapters.map(({ title, paragraphs }) => {
    const [first, ...rest] = paragraphs;
    const notice = rest.length > 0 && first.length === 1 && first[0] === siteNotice;
    counts.noticesRemoved += Number(notice);
    return {
      title,
      paragraphs: (notice ? rest : paragraphs).map(paragraph => {
        const parts = [];
        for (const part of paragraph) {
          const shown = typeof part === 'string' ? part : replacements[part.image];
          if (typeof part !== 'string') {
            counts[typeof shown === 'string' ? 'glyphsAsText' : 'glyphsAsImages'] += 1;
          }
          if (typeof shown === 'string' && typeof parts.at(-1) === 'string') {
            parts[parts.length - 1] += shown;
          } else {
            parts.push(shown);
          }
        }
        return parts;
      }),
    };
  });
  return { chapters, images, counts };
}

// Returns the published files of one book and the name of the file that lists its chapters.
export function publishBook(keys, { chapterIds }, book, glyphText) {
  const { chapters, images, counts } = readableBook(book, glyphText);
  const files = new Map();
  const add = value => {
    const { name, file } = sealContent(keys, value);
    files.set(name, { file, value });
    return name;
  };
  const listing = {
    chapters: chapters.map(({ title, paragraphs }, index) => ({
      id: chapterIds[index], title, file: add({ paragraphs }),
    })),
  };
  if (images.length > 0) listing.images = add({ images });
  if (book.missingGlyphs) listing.missingGlyphs = book.missingGlyphs;
  if (book.missingChapterIds?.length) listing.missingChapterIds = book.missingChapterIds;
  return { files, manifest: add(listing), counts };
}
