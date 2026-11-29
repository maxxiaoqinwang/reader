import { createHash } from 'node:crypto';
import { copyFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const folder = new URL('../locked-reader/', import.meta.url);
const page = 'index.html';

// Every file in locked-reader/ is part of the published reader.
export async function readerFiles() {
  return (await readdir(folder)).sort();
}

export async function copyReaderScripts(target) {
  for (const name of await readerFiles()) {
    if (name !== page) await copyFile(new URL(name, folder), join(target, name));
  }
}

// The page's security policy only accepts the stylesheet whose digest it names, and the script address
// changes with the reader's files so that a browser never pairs a new page with a cached old script.
export async function readerPage() {
  const html = await readFile(new URL(page, folder), 'utf-8');
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  const policy = /style-src 'sha256-[A-Za-z0-9+/]+=*'/;
  const script = /\.\/reader\.js\?v=[0-9a-f]+/;
  if (styles.length !== 1 || !policy.test(html) || !script.test(html)) {
    throw new Error('Unexpected reader template');
  }
  // Browsers digest the stylesheet after reading every line break as a line feed.
  const digest = createHash('sha256').update(styles[0][1].replace(/\r\n?/g, '\n')).digest('base64');
  const version = createHash('sha256');
  for (const name of await readerFiles()) {
    if (name !== page) version.update(name + '\0').update(await readFile(new URL(name, folder)));
  }
  return html
    .replace(policy, "style-src 'sha256-" + digest + "'")
    .replace(script, './reader.js?v=' + version.digest('hex').slice(0, 12));
}
