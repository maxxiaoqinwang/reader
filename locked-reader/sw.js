// Lets the reader open without a connection. The reader's own files and the book list are fetched from the
// network whenever it answers, with the last copy as a fallback. Published content files are named after
// their content, so a copy that was downloaded once never needs to be downloaded again.
const shellCache = 'reader-shell-v1';
const contentCache = 'reader-content-v1'; // reader.js removes out-of-date files from this cache by name.
const scope = new URL(self.registration.scope);
const contentPath = /^library\/[1-9]\d*\/[0-9a-f]{24}\.bin$/;
const patience = 3000;
const slowSpell = 30000;
let slowUntil = 0;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function keep(event, cache, response) {
  if (response.ok && response.type === 'basic') {
    // A full device still gets the response; it is just not kept.
    event.waitUntil(cache.put(event.request, response.clone()).catch(() => {}));
    return true;
  }
  return false;
}

async function publishedContent(event) {
  const cache = await caches.open(contentCache);
  const kept = await cache.match(event.request);
  if (kept) {
    return kept;
  }
  const response = await fetch(event.request);
  keep(event, cache, response);
  return response;
}

async function readerFile(event) {
  const { request } = event;
  const page = request.mode === 'navigate';
  const cache = await caches.open(shellCache);
  const kept = await cache.match(request, { ignoreSearch: page });
  // Ask the server whether its copy changed instead of trusting the browser's ten-minute-old one.
  // The last copy stands in when the server is failing, but not for a file the server says is gone.
  const fresh = (page ? fetch(request) : fetch(request, { cache: 'no-cache' }))
    .then((response) => (!keep(event, cache, response) && kept && response.status >= 500 ? kept : response));
  if (!kept) {
    return fresh;
  }
  event.waitUntil(fresh.catch(() => {}));
  // On a connection that hangs, wait once; for the next half minute answer from the last copy at once
  // while the fresh one keeps downloading for next time.
  if (Date.now() < slowUntil) {
    return kept;
  }
  let timer;
  const waited = new Promise((resolve) => {
    timer = setTimeout(() => {
      slowUntil = Date.now() + slowSpell;
      resolve(kept);
    }, patience);
  });
  return Promise.race([fresh.catch(() => kept).finally(() => clearTimeout(timer)), waited]);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) {
    return;
  }
  const path = url.pathname.slice(scope.pathname.length);
  event.respondWith(contentPath.test(path) ? publishedContent(event) : readerFile(event));
});
