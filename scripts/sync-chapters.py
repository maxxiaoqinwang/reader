import argparse
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

ORIGIN = "https://www.lizhiks.com"
HOST = "www.lizhiks.com"
DEFAULT_BOOK_ID = "229314"
CATALOG_URL = f"{ORIGIN}/book/{DEFAULT_BOOK_ID}.html"
CHAPTER_ROOT = f"{ORIGIN}/read/{DEFAULT_BOOK_ID}/"
BOOK_URL = re.compile(r"https://(?:www\.)?lizhiks\.com/book/([1-9][0-9]*)\.html")
CHAPTER_PATH = re.compile(r"/read/([1-9][0-9]*)/([1-9][0-9]*)\.html")
PNG_PATH = re.compile(r"/asset/fonts/[0-9]+\.png")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
HTML_LIMIT = 2 * 1024 * 1024
PNG_LIMIT = 256 * 1024
TOTAL_LIMIT = 128 * 1024 * 1024
MAX_CHAPTER_PAGES = 500
REQUEST_GAP = 1.5
RETRY_DELAYS = (3, 6)
TRANSIENT_ERRORS = frozenset(("request timed out", "HTTP 500", "HTTP 502", "HTTP 503", "HTTP 504"))
FETCH_HELPER = Path(__file__).with_name("fetch-upstream.mjs")
CHECKPOINT_HELPER = Path(__file__).with_name("sync-checkpoint.mjs")
VOID_TAGS = frozenset(
    "area base br col embed hr img input link meta param source track wbr".split()
)
HTML_SPACE = re.compile(r"[\t\n\f\r ]+")


class SyncError(Exception):
    pass


class SyncUnavailable(SyncError):
    pass


class SyncTimeout(SyncUnavailable):
    pass


def normalize_book_url(value):
    match = BOOK_URL.fullmatch(value)
    if not match:
        raise SyncError("book URL: expected an HTTPS lizhiks.com book page")
    book_id = match[1]
    return book_id, f"{ORIGIN}/book/{book_id}.html"


def source_url(value, base):
    try:
        url = urlsplit(urljoin(base, value))
    except ValueError:
        return None
    if url.scheme == "https" and url.netloc.lower() == HOST:
        return url
    return None


class CatalogParser(HTMLParser):
    def __init__(self, book_id):
        super().__init__()
        self.book_id = book_id
        self.url = f"{ORIGIN}/book/{book_id}.html"
        self.chapter_ids = set()
        self.title_metadata = {}
        self.heading_parts = []
        self.found_heading = False
        self.in_heading = False
        self.ignored_tag = None

    def handle_starttag(self, tag, attrs):
        if self.ignored_tag:
            return
        if tag in ("script", "style"):
            self.ignored_tag = tag
            return
        if tag == "h1" and not self.found_heading:
            self.found_heading = self.in_heading = True
        elif tag == "meta":
            attributes = dict(attrs)
            name = (attributes.get("property") or attributes.get("name") or "").lower()
            if name in ("og:novel:book_name", "og:novel:title", "og:title"):
                title = HTML_SPACE.sub(" ", attributes.get("content") or "").strip()
                if title:
                    self.title_metadata.setdefault(name, title)
        elif tag == "a":
            url = source_url(dict(attrs).get("href") or "", self.url)
            match = CHAPTER_PATH.fullmatch(url.path) if url else None
            if match and match[1] == self.book_id:
                self.chapter_ids.add(int(match[2]))

    def handle_endtag(self, tag):
        if self.ignored_tag:
            if tag == self.ignored_tag:
                self.ignored_tag = None
            return
        if tag == "h1":
            self.in_heading = False

    def handle_data(self, text):
        if self.in_heading and not self.ignored_tag:
            self.heading_parts.append(text)

    def book_title(self):
        heading = HTML_SPACE.sub(" ", "".join(self.heading_parts)).strip()
        return (
            self.title_metadata.get("og:novel:book_name")
            or self.title_metadata.get("og:novel:title")
            or heading
            or self.title_metadata.get("og:title")
        )


def read_catalog(html, book_id):
    parser = CatalogParser(str(book_id))
    parser.feed(html)
    parser.close()
    return parser


def parse_catalog(html, book_id=DEFAULT_BOOK_ID):
    return sorted(read_catalog(html, book_id).chapter_ids)


class ChapterParser(HTMLParser):
    def __init__(self, chapter_root):
        super().__init__()
        self.chapter_root = chapter_root
        self.title_parts = []
        self.paragraphs = []
        self.paragraph = None
        self.in_title = False
        self.found_title = False
        self.found_content = False
        self.ignored_tag = None
        self.content_stack = []
        self.next_href = None

    def handle_starttag(self, tag, attrs):
        if self.ignored_tag:
            return
        if tag in ("script", "style"):
            self.ignored_tag = tag
            return
        if tag == "h1" and not self.found_title:
            self.found_title = self.in_title = True

        attributes = dict(attrs)
        if tag == "a" and self.next_href is None and attributes.get("id") == "next":
            self.next_href = attributes.get("href") or ""
        if not self.content_stack:
            if not self.found_content and attributes.get("id") == "chapter-content":
                self.found_content = True
                self.content_stack.append(tag)
            return

        if tag == "p" and len(self.content_stack) == 2 and self.content_stack[-1] == "p":
            self.handle_endtag("p")
        if tag == "p" and len(self.content_stack) == 1:
            self.paragraph = []
        if self.paragraph is not None:
            if tag == "br":
                self.append_text("\n")
            elif tag == "img":
                url = source_url(attributes.get("src") or "", self.chapter_root)
                if not url or not PNG_PATH.fullmatch(url.path) or url.query:
                    raise ValueError("Invalid chapter image")
                self.paragraph.append({"image": f"{ORIGIN}{url.path}"})

        if tag not in VOID_TAGS:
            self.content_stack.append(tag)

    def handle_endtag(self, tag):
        if self.ignored_tag:
            if tag == self.ignored_tag:
                self.ignored_tag = None
            return
        if tag == "h1":
            self.in_title = False
        if tag not in self.content_stack:
            return

        while self.content_stack:
            closed = self.content_stack.pop()
            if closed == "p" and self.paragraph is not None:
                self.finish_paragraph()
            if closed == tag:
                break

    def handle_data(self, text):
        if self.ignored_tag:
            return
        if self.in_title:
            self.title_parts.append(text)
        if self.paragraph is not None:
            self.append_text(HTML_SPACE.sub(" ", text))

    def append_text(self, text):
        if self.paragraph and isinstance(self.paragraph[-1], str):
            self.paragraph[-1] += text
        else:
            self.paragraph.append(text)

    def finish_paragraph(self):
        parts = [
            re.sub(r" *\n *", "\n", part) if isinstance(part, str) else part
            for part in self.paragraph
        ]
        if parts and isinstance(parts[0], str):
            parts[0] = parts[0].lstrip(" \n")
        if parts and isinstance(parts[-1], str):
            parts[-1] = parts[-1].rstrip(" \n")
        if parts := [part for part in parts if part]:
            self.paragraphs.append(parts)
        self.paragraph = None


def chapter_page_url(chapter_url, page):
    return chapter_url if page == 1 else f"{chapter_url}?page={page}"


def continues_on_next_page(next_href, chapter_url, page):
    """Report whether the page's "next" link is the following page of the same chapter."""
    page_url = chapter_page_url(chapter_url, page)
    target = source_url(next_href, page_url)
    if not target or target.path != urlsplit(chapter_url).path:
        return False  # The next chapter.
    if target.query == f"page={page + 1}":
        return True
    if target.query != urlsplit(page_url).query:
        # Any other page of this chapter means the site changed its paging scheme.
        raise ValueError("Unexpected chapter page link")
    return False  # "#": the last page of the last chapter.


def parse_chapter(html, chapter_root=CHAPTER_ROOT, chapter_id=1, page=1):
    """Parse one page of a chapter; the site splits each chapter across ?page=2, ?page=3, ..."""
    parser = ChapterParser(chapter_root)
    parser.feed(html)
    parser.close()
    title = HTML_SPACE.sub(" ", "".join(parser.title_parts)).strip()
    if not title or not parser.paragraphs or parser.content_stack or parser.next_href is None:
        raise ValueError("Invalid chapter structure")
    chapter_url = f"{chapter_root}{chapter_id}.html"
    return title, parser.paragraphs, continues_on_next_page(parser.next_href, chapter_url, page)


def parse_book_text(html, book_url):
    """Parse a book page that holds the text itself: the site shows a short work without a chapter list."""
    parser = ChapterParser(book_url)
    parser.feed(html)
    parser.close()
    if not parser.found_content or parser.content_stack:
        raise ValueError("Invalid book text structure")
    return parser.paragraphs


class Upstream:
    def __init__(self):
        self.started = False
        self.bytes_read = 0
        self.environment = os.environ.copy()
        self.environment.pop("READER_PASSWORD", None)

    def measure(self, body, limit, label):
        self.bytes_read += len(body)
        if not body or len(body) > limit or self.bytes_read > TOTAL_LIMIT:
            raise SyncError(f"{label}: empty or oversized response")
        return body

    def fetch(self, url, media_type, limit, label):
        if self.started:
            time.sleep(REQUEST_GAP)
        self.started = True

        for attempt in range(len(RETRY_DELAYS) + 1):
            timeout_seconds = 20 if media_type == "text/html" and attempt == len(RETRY_DELAYS) else 10
            try:
                response = subprocess.run(
                    ["node", "--use-system-ca", str(FETCH_HELPER), url, media_type, str(limit),
                     str(timeout_seconds * 1000)],
                    capture_output=True, timeout=timeout_seconds + 5, check=False, env=self.environment,
                )
            except subprocess.TimeoutExpired:
                message = "request timed out"
            except OSError:
                raise SyncError(f"{label}: request failed") from None
            else:
                if response.returncode == 0:
                    break
                message = response.stderr.decode("ascii", errors="ignore").strip()

            if message not in TRANSIENT_ERRORS or attempt == len(RETRY_DELAYS):
                if not re.fullmatch(
                    r"HTTP \d{3}(?: \(retry (?:after \d+ seconds|later)\))?|"
                    r"(?:unexpected content type|oversized response|empty response|request failed|request timed out|upstream challenge)",
                    message,
                ):
                    message = "request failed"
                failure = SyncError
                if message == "request timed out":
                    failure = SyncTimeout
                elif message in TRANSIENT_ERRORS:
                    failure = SyncUnavailable
                raise failure(f"{label}: {message}")
            delay = RETRY_DELAYS[attempt]
            print(f"{label}: {message}, retrying in {delay} seconds", flush=True)
            time.sleep(delay)

        return self.measure(response.stdout, limit, label)


class Checkpoint:
    def __init__(self, directory, book_id):
        self.directory = directory
        self.book_id = book_id

    def run(self, action, url, media_type, limit, body=None):
        try:
            response = subprocess.run(
                ["node", str(CHECKPOINT_HELPER), action, str(self.directory), self.book_id, url, media_type, str(limit)],
                input=body, capture_output=True, timeout=10, check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
        return response.stdout if response.returncode == 0 else None

    def read(self, url, media_type, limit):
        return self.run("read", url, media_type, limit)

    def write(self, url, media_type, limit, body):
        self.run("write", url, media_type, limit, body)


def read_resource(upstream, checkpoint, url, media_type, limit, label, parse, *, fresh=False):
    def restore():
        if not checkpoint:
            return None
        cached = checkpoint.read(url, media_type, limit)
        if not cached or len(cached) > limit:
            return None
        try:
            parsed = parse(cached)
        except (ValueError, SyncError):
            return None
        upstream.measure(cached, limit, label)
        print(f"{label}: restored from sync checkpoint", flush=True)
        return parsed

    if not fresh:
        restored = restore()
        if restored is not None:
            return restored
    try:
        body = upstream.fetch(url, media_type, limit, label)
    except SyncUnavailable:
        if not fresh:
            raise
        restored = restore()
        if restored is None:
            raise
        return restored
    parsed = parse(body)
    if checkpoint:
        checkpoint.write(url, media_type, limit, body)
    return parsed


def parse_catalog_response(body, book_id, book_url):
    """Return the book title, its chapter numbers, and the text on the book page when there are no chapters."""
    html = body.decode("utf-8-sig")
    contents = read_catalog(html, book_id)
    catalog_ids = sorted(contents.chapter_ids)
    text = None
    if not catalog_ids:
        try:
            text = parse_book_text(html, book_url)
        except ValueError:
            pass
        if not text:
            raise SyncError("catalog: no chapter links")
    book_title = contents.book_title()
    if not book_title:
        raise SyncError("catalog: missing book title")
    return book_title, catalog_ids, text


def parse_png(body):
    if not body.startswith(PNG_SIGNATURE):
        raise ValueError("Invalid PNG signature")
    return body


def read_chapter(upstream, checkpoint, chapter_root, chapter_id):
    """Download every page of a chapter and join them into one title and paragraph list."""
    label = f"chapter {chapter_id}"
    chapter_url = f"{chapter_root}{chapter_id}.html"
    paragraphs = []
    for page in range(1, MAX_CHAPTER_PAGES + 1):
        page_label = label if page == 1 else f"{label} page {page}"
        try:
            page_title, page_paragraphs, has_next = read_resource(
                upstream, checkpoint, chapter_page_url(chapter_url, page), "text/html", HTML_LIMIT, page_label,
                lambda body, page=page: parse_chapter(body.decode("utf-8-sig"), chapter_root, chapter_id, page),
            )
        except ValueError:
            raise SyncError(f"{page_label}: unexpected chapter content") from None

        if page == 1:
            title, notice = page_title, page_paragraphs[0]
        elif page_paragraphs[0] == notice:
            # Every page opens with the same site notice; keep only the first page's copy.
            page_paragraphs = page_paragraphs[1:]
        paragraphs += page_paragraphs
        if not has_next:
            return title, paragraphs, page
    raise SyncError(f"{label}: too many pages")


def read_book_text(upstream, checkpoint, book_url, first_page):
    """Join the text on a book page with any that continues on ?page=2, ?page=3, ...

    The book page has no "next" link to follow. Its page numbers turn the comments under the text, and a
    page past the end of the text shows only the site notice, so stop at the first page that adds nothing.
    """
    paragraphs = list(first_page)
    for page in range(2, MAX_CHAPTER_PAGES + 1):
        label = f"chapter 1 page {page}"
        try:
            page_paragraphs = read_resource(
                upstream, checkpoint, chapter_page_url(book_url, page), "text/html", HTML_LIMIT, label,
                lambda body: parse_book_text(body.decode("utf-8-sig"), book_url),
            )
        except ValueError:
            raise SyncError(f"{label}: unexpected chapter content") from None

        if page_paragraphs == first_page:
            return paragraphs, page - 1  # The site ignored the page number.
        if page_paragraphs and page_paragraphs[0] == first_page[0]:
            page_paragraphs = page_paragraphs[1:]
        if not page_paragraphs:
            return paragraphs, page - 1
        paragraphs += page_paragraphs
    raise SyncError("chapter 1: too many pages")


def sync_chapters(upstream, book_url=CATALOG_URL, checkpoint=None):
    book_id, catalog_url = normalize_book_url(book_url)
    chapter_root = f"{ORIGIN}/read/{book_id}/"
    book_title, catalog_ids, book_text = read_resource(
        upstream, checkpoint, catalog_url, "text/html", HTML_LIMIT, "catalog",
        lambda body: parse_catalog_response(body, book_id, catalog_url), fresh=True,
    )
    if book_text:
        # The whole work is one chapter, named after the book.
        catalog_ids = [1]
        print("catalog: no chapter list, the text is on the book page", flush=True)
    else:
        print(f"catalog: {len(catalog_ids)} chapters", flush=True)

    chapter_ids = []
    missing_chapter_ids = []
    chapters = []
    image_urls = {}
    for chapter_id in catalog_ids:
        label = f"chapter {chapter_id}"
        try:
            if book_text:
                title = book_title
                paragraphs, pages = read_book_text(upstream, checkpoint, catalog_url, book_text)
            else:
                title, paragraphs, pages = read_chapter(upstream, checkpoint, chapter_root, chapter_id)
        except SyncUnavailable as error:
            missing_chapter_ids.append(chapter_id)
            print(f"{error}, continuing with available chapters", flush=True)
            continue

        for paragraph in paragraphs:
            for part in paragraph:
                if isinstance(part, dict):
                    image_urls.setdefault(part["image"], None)

        chapter_ids.append(chapter_id)
        chapters.append({"title": title, "paragraphs": paragraphs})
        print(f"{label}: {len(paragraphs)} paragraphs on {pages} pages", flush=True)

    if not chapters:
        raise SyncError("sync: no chapters downloaded")

    print(f"images: {len(image_urls)} unique PNGs", flush=True)
    images = []
    missing_glyphs = 0
    for index, url in enumerate(image_urls, start=1):
        label = f"image {index}"
        try:
            png = read_resource(upstream, checkpoint, url, "image/png", PNG_LIMIT, label, parse_png)
        except SyncUnavailable as error:
            image_urls[url] = "□"
            missing_glyphs += 1
            print(f"{error}, using placeholder", flush=True)
            continue
        except ValueError:
            raise SyncError(f"{label}: invalid PNG signature") from None
        image_urls[url] = {"image": len(images)}
        images.append(base64.b64encode(png).decode("ascii"))

    for chapter in chapters:
        chapter["paragraphs"] = [
            [image_urls[part["image"]] if isinstance(part, dict) else part for part in paragraph]
            for paragraph in chapter["paragraphs"]
        ]

    return {
        "id": book_id,
        "title": book_title,
        "chapterIds": chapter_ids,
        "missingChapterIds": missing_chapter_ids,
        "chapters": chapters,
        "images": images,
        "missingGlyphs": missing_glyphs,
    }


def write_package(path, package):
    temporary = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False)
    temporary_path = Path(temporary.name)
    try:
        with temporary:
            json.dump(package, temporary, ensure_ascii=False, separators=(",", ":"))
            temporary.write("\n")
        temporary_path.replace(path)
    finally:
        temporary_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Sync the linked reader chapter package.")
    parser.add_argument("output_json", type=Path)
    parser.add_argument("--book-url", default=CATALOG_URL, help="Public lizhiks.com book URL")
    parser.add_argument("--checkpoint-dir", type=Path, help="Directory for encrypted sync progress")
    args = parser.parse_args()
    try:
        if not args.output_json.parent.is_dir() or args.output_json.is_dir():
            raise SyncError("invalid output path")
        checkpoint = None
        if args.checkpoint_dir and os.environ.get("READER_PASSWORD"):
            book_id, _ = normalize_book_url(args.book_url)
            checkpoint = Checkpoint(args.checkpoint_dir, book_id)
        package = sync_chapters(Upstream(), args.book_url, checkpoint)
        write_package(args.output_json, package)
    except SyncError as error:
        print(error, file=sys.stderr)
        return 1
    except (ValueError, OSError):
        print("sync: invalid input, response, or output", file=sys.stderr)
        return 1

    print(f"sync: {len(package['chapters'])} chapters, {len(package['images'])} unique PNGs, "
          f"{package['missingGlyphs']} missing glyphs, {len(package['missingChapterIds'])} missing chapters")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
