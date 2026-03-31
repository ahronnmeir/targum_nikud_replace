#!/usr/bin/env python3
from __future__ import annotations

import re
import ssl
import subprocess
import sys
import urllib.request
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

import webview


BOOKS = {
    "Bereshit": "בראשית",
    "Shemot": "שמות",
    "Vayikra": "ויקרא",
    "Bemidbar": "במדבר",
    "Devarim": "דברים",
}

BOOK_ALIASES = {
    "בראשית": "Bereshit",
    "שמות": "Shemot",
    "ויקרא": "Vayikra",
    "במדבר": "Bemidbar",
    "דברים": "Devarim",
}

BOOK_CHAPTERS = {
    "Bereshit": 50,
    "Shemot": 40,
    "Vayikra": 27,
    "Bemidbar": 36,
    "Devarim": 34,
}

BOOK_NUMBERS = {book: index for index, book in enumerate(BOOKS, start=1)}
HEBREW_LETTER_RE = re.compile(r"[\u05D0-\u05EA]")


def base_dir() -> Path:
    return Path(__file__).resolve().parent


def cache_dir() -> Path:
    path = base_dir() / "data" / "source_cache"
    path.mkdir(parents=True, exist_ok=True)
    return path


def read_text_file(path: Path) -> str:
    if path.suffix.lower() != ".txt":
        raise ValueError(f"Unsupported file type: {path.suffix}")
    return path.read_text(encoding="utf-8")


def read_odt_file(path: Path) -> str:
    if path.suffix.lower() != ".odt":
        raise ValueError(f"Unsupported file type: {path.suffix}")

    try:
        with ZipFile(path) as archive:
            raw_xml = archive.read("content.xml")
    except KeyError as exc:
        raise ValueError("The ODT file is missing content.xml.") from exc
    except Exception as exc:
        raise ValueError(f"Could not read ODT file: {exc}") from exc

    return extract_text_from_odt_content(raw_xml.decode("utf-8", errors="replace"))


def extract_text_from_odt_content(raw_xml: str) -> str:
    try:
        root = ET.fromstring(raw_xml)
    except ET.ParseError as exc:
        raise ValueError(f"Could not parse ODT XML: {exc}") from exc

    office_ns = "urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    text_ns = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
    body = root.find(f".//{{{office_ns}}}body/{{{office_ns}}}text")
    if body is None:
        return ""

    block_tags = {
        f"{{{text_ns}}}p",
        f"{{{text_ns}}}h",
    }
    lines: list[str] = []
    for element in body.iter():
        if element.tag not in block_tags:
            continue
        text = extract_odt_text_node(element, text_ns).strip()
        if text:
            lines.append(text)
        elif lines and lines[-1] != "":
            lines.append("")

    return "\n".join(lines).strip()


def extract_odt_text_node(element: ET.Element, text_ns: str) -> str:
    parts: list[str] = []
    if element.text:
        parts.append(element.text)

    for child in element:
        if child.tag == f"{{{text_ns}}}tab":
            parts.append("\t")
        elif child.tag == f"{{{text_ns}}}line-break":
            parts.append("\n")
        else:
            parts.append(extract_odt_text_node(child, text_ns))
        if child.tail:
            parts.append(child.tail)

    return "".join(parts)


def read_document_file(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix == ".txt":
        return read_text_file(path)
    if suffix == ".odt":
        return read_odt_file(path)
    raise ValueError(f"Unsupported file type: {path.suffix}")


class SourceHtmlParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.text_parts: list[str] = []

    def handle_data(self, data: str) -> None:
        cleaned = " ".join(data.split())
        if cleaned:
            self.text_parts.append(cleaned)

    def get_text(self) -> str:
        return "\n".join(self.text_parts)


class AjaxOnkelosParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self._capture_depth = 0
        self._current: list[str] = []
        self.verses: list[str] = []

    def handle_starttag(self, tag, attrs):
        attrs_dict = dict(attrs)
        classes = set((attrs_dict.get("class") or "").split())
        if "mg-main-onkelos" in classes:
            self._capture_depth = 1
            self._current = []
            return
        if self._capture_depth:
            self._capture_depth += 1

    def handle_endtag(self, tag):
        if not self._capture_depth:
            return
        self._capture_depth -= 1
        if self._capture_depth == 0:
            text = " ".join("".join(self._current).split())
            if text:
                self.verses.append(text)
            self._current = []

    def handle_data(self, data):
        if self._capture_depth:
            self._current.append(data)


def looks_like_source_line(line: str) -> bool:
    if not HEBREW_LETTER_RE.search(line):
        return False
    blockers = {
        "Select",
        "Loading text",
        "Login",
        "Register",
        "Home",
        "Copy",
        "Search",
        "Choose",
        "Dark Mode",
        "Mikraot",
    }
    return not any(blocker in line for blocker in blockers)


def extract_source_text_from_html(raw_html: str) -> str:
    parser = SourceHtmlParser()
    parser.feed(raw_html)
    candidate_lines = []
    for line in parser.get_text().splitlines():
        line = line.strip()
        if looks_like_source_line(line):
            candidate_lines.append(line)
    return "\n".join(candidate_lines)


def extract_onkelos_text_from_ajax(raw_html: str) -> str:
    parser = AjaxOnkelosParser()
    parser.feed(raw_html)
    return "\n".join(parser.verses)


class AlHaTorahAdapter:
    def __init__(self, cache_root: Path):
        self.cache_root = cache_root
        self._ssl_context: ssl.SSLContext | None = None

    def cache_path(self, book: str) -> Path:
        return self.cache_root / f"{book}.txt"

    def load_cached_book(self, book: str) -> str:
        path = self.cache_path(book)
        if not path.exists():
            return ""
        return path.read_text(encoding="utf-8")

    def save_cached_book(self, book: str, text: str) -> None:
        self.cache_path(book).write_text(text, encoding="utf-8")

    def fetch_book(self, book: str) -> str:
        chapter_count = BOOK_CHAPTERS[book]
        book_number = BOOK_NUMBERS[book]
        chapters: list[str] = []
        failures = []
        for chapter in range(1, chapter_count + 1):
            url = f"https://www.onkelos.alhatorah.org/ajax/{book_number}/{chapter}"
            try:
                raw = self._download(url)
            except Exception as exc:  # pragma: no cover
                failures.append(f"{chapter}: {exc}")
                continue
            chapter_text = extract_onkelos_text_from_ajax(raw)
            if not chapter_text:
                chapter_text = extract_source_text_from_html(raw)
            if chapter_text:
                chapters.append(chapter_text)
            else:
                failures.append(f"{chapter}: empty parse")

        full_text = "\n\n".join(chapters).strip()
        if full_text:
            self.save_cached_book(book, full_text)
            return full_text

        details = "; ".join(failures[:5]) or "no chapter data returned"
        raise RuntimeError(
            "Could not fetch usable text from AlHaTorah. "
            "Use 'Load Source File' to load a local text file and keep working from the cache. "
            f"Details: {details}"
        )

    def _download(self, url: str) -> str:
        if self._ssl_context is None:
            self._ssl_context = self._build_ssl_context()
        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (OnkelosNikudTool)",
                "Accept-Language": "he,en;q=0.8",
            },
        )
        with urllib.request.urlopen(request, context=self._ssl_context, timeout=20) as response:
            return response.read().decode("utf-8", errors="replace")

    def _build_ssl_context(self) -> ssl.SSLContext:
        cafile = self._resolve_ca_bundle()
        return ssl.create_default_context(cafile=str(cafile))

    def _resolve_ca_bundle(self) -> Path:
        candidates = [
            Path(path)
            for path in (
                Path(ssl.get_default_verify_paths().openssl_cafile or ""),
                Path("/etc/ssl/cert.pem"),
                Path("/private/etc/ssl/cert.pem"),
                Path("/etc/pki/tls/certs/ca-bundle.crt"),
            )
            if str(path)
        ]
        for candidate in candidates:
            if candidate.exists() and candidate.stat().st_size > 0:
                return candidate

        try:
            import certifi  # type: ignore
        except ImportError:
            certifi = None
        if certifi is not None:
            certifi_path = Path(certifi.where())
            if certifi_path.exists() and certifi_path.stat().st_size > 0:
                return certifi_path

        generated = self.cache_root / "macos-system-roots.pem"
        if generated.exists() and generated.stat().st_size > 0:
            return generated

        try:
            pem_data = subprocess.check_output(
                [
                    "security",
                    "find-certificate",
                    "-a",
                    "-p",
                    "/System/Library/Keychains/SystemRootCertificates.keychain",
                ]
            )
        except Exception as exc:
            raise RuntimeError(
                "Could not locate a usable CA bundle for HTTPS verification. "
                "Python on this Mac does not have a working certificate bundle, "
                "and exporting the macOS system roots failed."
            ) from exc

        if not pem_data.strip():
            raise RuntimeError(
                "Could not locate a usable CA bundle for HTTPS verification. "
                "The exported macOS system root certificate set was empty."
            )

        generated.write_bytes(pem_data)
        return generated


APP_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Onkelos Viewer</title>
  <style>
    :root {
      --bg: #f6f1e7;
      --panel: #fffdf8;
      --border: #d8c9ac;
      --text: #2c2216;
      --muted: #6f6049;
      --accent: #8d5f24;
      --accent-2: #efe1c1;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      background:
        radial-gradient(circle at top left, #fff8e6 0, transparent 24rem),
        linear-gradient(180deg, #f5eddc 0%, var(--bg) 100%);
      color: var(--text);
      height: 100vh;
      overflow: hidden;
    }
    .app {
      display: grid;
      grid-template-rows: auto 1fr auto;
      height: 100vh;
      gap: 0;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      align-items: center;
      padding: 1rem 1.25rem;
      border-bottom: 1px solid var(--border);
      background: rgba(255, 252, 245, 0.92);
      backdrop-filter: blur(8px);
    }
    .toolbar label {
      font-size: 0.95rem;
      color: var(--muted);
    }
    select, button {
      font: inherit;
      border-radius: 999px;
      border: 1px solid var(--border);
      padding: 0.6rem 1rem;
      background: #fffefb;
      color: var(--text);
    }
    button {
      cursor: pointer;
      background: linear-gradient(180deg, #fff8e9 0%, var(--accent-2) 100%);
    }
    button:hover { border-color: var(--accent); }
    .panes {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 1rem;
      padding: 1rem;
      min-height: 0;
    }
    .panel {
      min-width: 0;
      min-height: 0;
      border: 1px solid var(--border);
      border-radius: 18px;
      background: rgba(255, 253, 248, 0.96);
      box-shadow: 0 18px 40px rgba(93, 69, 29, 0.08);
      display: grid;
      grid-template-rows: auto 1fr;
      overflow: hidden;
    }
    .panel h2 {
      margin: 0;
      padding: 0.9rem 1rem;
      border-bottom: 1px solid var(--border);
      font-size: 1rem;
      letter-spacing: 0.03em;
      color: var(--muted);
    }
    .text-pane {
      min-height: 0;
      overflow: auto;
      padding: 1rem 1.1rem 1.4rem;
      font-size: 1.45rem;
      line-height: 1.9;
      color: var(--text);
      background: transparent;
      border: 0;
      resize: none;
      outline: none;
      direction: rtl;
      unicode-bidi: plaintext;
      text-align: right;
      cursor: text;
      width: 100%;
      height: 100%;
      font-family: inherit;
    }
    .source-pane {
      white-space: pre;
    }
    .status {
      padding: 0.85rem 1.25rem 1rem;
      border-top: 1px solid var(--border);
      color: var(--muted);
      background: rgba(255, 252, 245, 0.92);
      min-height: 3rem;
    }
    @media (max-width: 900px) {
      .panes { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="app">
    <div class="toolbar">
      <label for="bookSelect">Book</label>
      <select id="bookSelect"></select>
      <button id="fetchBtn" type="button">Fetch from AlHaTorah</button>
      <button id="sourceBtn" type="button">Load Source File</button>
      <button id="commentaryBtn" type="button">Load Commentary ODT</button>
    </div>
    <div class="panes">
      <section class="panel">
        <h2>AlHaTorah / Source Text</h2>
        <textarea id="sourcePane" class="text-pane source-pane" dir="rtl" readonly spellcheck="false" wrap="off"></textarea>
      </section>
      <section class="panel">
        <h2>Commentary (ODT)</h2>
        <textarea id="commentaryPane" class="text-pane" dir="rtl" readonly spellcheck="false"></textarea>
      </section>
    </div>
    <div id="status" class="status">Loading…</div>
  </div>
  <script>
    const appState = {
      books: [],
      currentBook: 'Bereshit',
      sourceText: '',
      commentaryText: '',
      status: '',
    };

    function render(state) {
      if (state.books) {
        appState.books = state.books;
      }
      if (state.currentBook !== undefined) {
        appState.currentBook = state.currentBook;
      }
      if (state.sourceText !== undefined) {
        appState.sourceText = state.sourceText;
      }
      if (state.commentaryText !== undefined) {
        appState.commentaryText = state.commentaryText;
      }
      if (state.status !== undefined) {
        appState.status = state.status;
      }

      const select = document.getElementById('bookSelect');
      if (select.options.length !== appState.books.length) {
        select.innerHTML = '';
        for (const book of appState.books) {
          const option = document.createElement('option');
          option.value = book.key;
          option.textContent = book.label;
          select.appendChild(option);
        }
      }
      select.value = appState.currentBook;
      const sourcePane = document.getElementById('sourcePane');
      const commentaryPane = document.getElementById('commentaryPane');
      if (sourcePane.value !== appState.sourceText) {
        sourcePane.value = appState.sourceText;
      }
      if (commentaryPane.value !== appState.commentaryText) {
        commentaryPane.value = appState.commentaryText;
      }
      document.getElementById('status').textContent = appState.status;
    }

    function setBusy(message) {
      document.getElementById('status').textContent = message;
    }

    async function callApi(method, ...args) {
      try {
        const result = await window.pywebview.api[method](...args);
        render(result);
      } catch (error) {
        document.getElementById('status').textContent = error.message || String(error);
      }
    }

    window.addEventListener('pywebviewready', async () => {
      render(await window.pywebview.api.get_state());

      document.getElementById('bookSelect').addEventListener('change', (event) => {
        callApi('set_book', event.target.value);
      });
      document.getElementById('fetchBtn').addEventListener('click', () => {
        setBusy('Fetching from AlHaTorah. This may take a while.');
        callApi('fetch_source');
      });
      document.getElementById('sourceBtn').addEventListener('click', () => {
        callApi('load_source_file');
      });
      document.getElementById('commentaryBtn').addEventListener('click', () => {
        callApi('load_commentary_file');
      });
    });
  </script>
</body>
</html>
"""


@dataclass
class ViewerState:
    current_book: str = "Bereshit"
    source_text: str = ""
    commentary_text: str = ""
    status: str = (
        "Source on the left, commentary on the right. Local source TXT and commentary ODT files are supported."
    )
    current_source_path: Path | None = None
    current_commentary_path: Path | None = None


class OnkelosViewerApi:
    def __init__(self):
        self.adapter = AlHaTorahAdapter(cache_dir())
        self.state = ViewerState()
        self.window: webview.Window | None = None
        self._load_initial_source()

    def attach_window(self, window: webview.Window) -> None:
        self.window = window

    def _load_initial_source(self) -> None:
        book = self.state.current_book
        cached = self.adapter.load_cached_book(book)
        if cached:
            self.state.source_text = cached
            self.state.status = f"Loaded cached source for {book}."
        else:
            self.state.source_text = ""
            self.state.status = (
                f"No cached source yet for {book}. Use 'Fetch from AlHaTorah' or 'Load Source File'."
            )

    def _book_options(self) -> list[dict[str, str]]:
        return [{"key": book, "label": f"{book} / {hebrew}"} for book, hebrew in BOOKS.items()]

    def _snapshot(self) -> dict[str, object]:
        return {
            "books": self._book_options(),
            "currentBook": self.state.current_book,
            "sourceText": self.state.source_text,
            "commentaryText": self.state.commentary_text,
            "status": self.state.status,
        }

    def get_state(self) -> dict[str, object]:
        return self._snapshot()

    def set_book(self, book: str) -> dict[str, object]:
        if book not in BOOKS:
            raise ValueError(f"Unknown book: {book}")
        self.state.current_book = book
        self._load_initial_source()
        return self._snapshot()

    def fetch_source(self) -> dict[str, object]:
        book = self.state.current_book
        text = self.adapter.fetch_book(book)
        self.state.source_text = text
        self.state.status = f"Fetched and cached {book} from AlHaTorah."
        return self._snapshot()

    def _pick_file(self, title: str, file_types: tuple[str, ...]) -> Path | None:
        if self.window is None:
            raise RuntimeError("Window is not ready.")
        paths = self.window.create_file_dialog(
            webview.FileDialog.OPEN,
            allow_multiple=False,
            file_types=file_types,
        )
        if not paths:
            self.state.status = f"{title} canceled."
            return None
        return Path(paths[0])

    def load_source_file(self) -> dict[str, object]:
        path = self._pick_file("Load source file", ("Text files (*.txt)", "All files (*.*)"))
        if path is None:
            return self._snapshot()

        text = read_document_file(path)
        self.state.current_source_path = path
        self.state.source_text = text
        self.adapter.save_cached_book(self.state.current_book, text)
        self.state.status = f"Loaded source from {path.name} and cached it for this book."
        return self._snapshot()

    def load_commentary_file(self) -> dict[str, object]:
        path = self._pick_file("Load commentary ODT", ("ODT files (*.odt)", "All files (*.*)"))
        if path is None:
            return self._snapshot()

        text = read_odt_file(path)
        self.state.current_commentary_path = path
        self.state.commentary_text = text
        self.state.status = f"Loaded commentary from {path.name} in the HTML commentary view."
        return self._snapshot()

    def load_startup_source(self, path: Path) -> None:
        text = read_document_file(path)
        self.state.current_source_path = path
        self.state.source_text = text
        self.state.status = f"Loaded source from {path.name}."


def run_self_test() -> int:
    ajax_html = (
        '<span class="gray">תרגום אונקלוס:</span> '
        '<span class="mg-main-onkelos">בְּקַדְמִין בְּרָא <span class="dh">יְיָ</span> יָת שְׁמַיָּא</span>'
    )
    extracted = extract_onkelos_text_from_ajax(ajax_html)
    assert extracted == "בְּקַדְמִין בְּרָא יְיָ יָת שְׁמַיָּא", "AJAX parser should extract only main Onkelos text"

    assert looks_like_source_line("בְּרֵאשִׁית בָּרָא"), "Hebrew content should be preserved"
    assert not looks_like_source_line("Search"), "UI chrome should be filtered out"

    odt_xml = (
        '<office:document-content '
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
        "<office:body><office:text>"
        "<text:p>פירוש ראשון</text:p>"
        "<text:p>מילה<text:tab/>נוספת<text:line-break/>שורה שניה</text:p>"
        "</office:text></office:body>"
        "</office:document-content>"
    )
    commentary = extract_text_from_odt_content(odt_xml)
    assert commentary == "פירוש ראשון\nמילה\tנוספת\nשורה שניה", "ODT parser should preserve paragraphs and breaks"

    print("self-test ok")
    return 0


def main() -> int:
    if "--self-test" in sys.argv:
        return run_self_test()

    api = OnkelosViewerApi()
    if len(sys.argv) > 1:
        candidate = Path(sys.argv[1])
        if candidate.exists():
            try:
                api.load_startup_source(candidate)
            except Exception as exc:
                print(f"Startup load failed: {exc}", file=sys.stderr)

    window = webview.create_window(
        "Onkelos Viewer",
        html=APP_HTML,
        js_api=api,
        width=1400,
        height=960,
        min_size=(900, 600),
        text_select=True,
    )
    api.attach_window(window)
    webview.start(debug=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
