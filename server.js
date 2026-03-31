const express = require('express');
const multer = require('multer');
const JSZip = require('jszip');
const { XMLParser } = require('fast-xml-parser');
const cheerio = require('cheerio');
const fs = require('fs/promises');
const path = require('path');

const BOOKS = {
  Bereshit: 'בראשית',
  Shemot: 'שמות',
  Vayikra: 'ויקרא',
  Bemidbar: 'במדבר',
  Devarim: 'דברים',
};

const SEFARIA_BOOKS = {
  Bereshit: 'Genesis',
  Shemot: 'Exodus',
  Vayikra: 'Leviticus',
  Bemidbar: 'Numbers',
  Devarim: 'Deuteronomy',
};

const BOOK_CHAPTERS = {
  Bereshit: 50,
  Shemot: 40,
  Vayikra: 27,
  Bemidbar: 36,
  Devarim: 34,
};

const BOOK_NUMBERS = Object.fromEntries(Object.keys(BOOKS).map((book, index) => [book, index + 1]));
const HEBREW_LETTER_RE = /[\u05D0-\u05EA]/;
const upload = multer({ storage: multer.memoryStorage() });
const combinedWordIndex = new Map();
const PRIMARY_SOURCE = 'Onkelos';
const SECONDARY_SOURCE = 'Targum Jonathan';

function baseDir() {
  return __dirname;
}

function cacheDir() {
  return path.join(baseDir(), 'data', 'source_cache');
}

function cachePath(book) {
  return path.join(cacheDir(), `${book}.txt`);
}

function secondaryCacheDir() {
  return path.join(baseDir(), 'data', 'secondary_cache');
}

function secondaryCachePath(book) {
  return path.join(secondaryCacheDir(), `TargumJonathan_${book}.txt`);
}

async function ensureCacheDir() {
  await fs.mkdir(cacheDir(), { recursive: true });
  await fs.mkdir(secondaryCacheDir(), { recursive: true });
}

async function loadCachedBook(book) {
  try {
    return await fs.readFile(cachePath(book), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

async function saveCachedBook(book, text) {
  await ensureCacheDir();
  await fs.writeFile(cachePath(book), text, 'utf8');
  indexBookWords(book, text, PRIMARY_SOURCE);
}

async function loadSecondaryCachedBook(book) {
  try {
    return await fs.readFile(secondaryCachePath(book), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

async function saveSecondaryCachedBook(book, text) {
  await ensureCacheDir();
  await fs.writeFile(secondaryCachePath(book), text, 'utf8');
  indexBookWords(book, text, SECONDARY_SOURCE);
}

function looksLikeSourceLine(line) {
  if (!HEBREW_LETTER_RE.test(line)) {
    return false;
  }
  const blockers = [
    'Select',
    'Loading text',
    'Login',
    'Register',
    'Home',
    'Copy',
    'Search',
    'Choose',
    'Dark Mode',
    'Mikraot',
  ];
  return !blockers.some((blocker) => line.includes(blocker));
}

function extractSourceTextFromHtml(rawHtml) {
  const $ = cheerio.load(rawHtml);
  const candidateLines = [];
  $('body')
    .text()
    .split('\n')
    .map((line) => line.trim())
    .forEach((line) => {
      if (looksLikeSourceLine(line)) {
        candidateLines.push(line);
      }
    });
  return candidateLines.join('\n');
}

function extractOnkelosTextFromAjax(rawHtml) {
  const $ = cheerio.load(rawHtml);
  const verses = [];
  $('.mg-main-onkelos').each((_, element) => {
    const text = $(element).text().replace(/\s+/g, ' ').trim();
    if (text) {
      verses.push(text);
    }
  });
  return verses.join('\n');
}

async function fetchBook(book) {
  const chapterCount = BOOK_CHAPTERS[book];
  const bookNumber = BOOK_NUMBERS[book];
  const chapters = [];
  const failures = [];

  for (let chapter = 1; chapter <= chapterCount; chapter += 1) {
    const url = `https://www.onkelos.alhatorah.org/ajax/${bookNumber}/${chapter}`;
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (OnkelosNikudTool)',
          'Accept-Language': 'he,en;q=0.8',
        },
      });
      if (!response.ok) {
        failures.push(`${chapter}: HTTP ${response.status}`);
        continue;
      }
      const raw = await response.text();
      let chapterText = extractOnkelosTextFromAjax(raw);
      if (!chapterText) {
        chapterText = extractSourceTextFromHtml(raw);
      }
      if (chapterText) {
        chapters.push(chapterText);
      } else {
        failures.push(`${chapter}: empty parse`);
      }
    } catch (error) {
      failures.push(`${chapter}: ${error.message}`);
    }
  }

  const fullText = chapters.join('\n\n').trim();
  if (fullText) {
    await saveCachedBook(book, fullText);
    return fullText;
  }

  const details = failures.slice(0, 5).join('; ') || 'no chapter data returned';
  throw new Error(
    'Could not fetch usable text from AlHaTorah. Use "Load Source File" to load a local text file and keep working from the cache. '
      + `Details: ${details}`
  );
}

function readTextBuffer(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext !== '.txt') {
    throw new Error(`Unsupported file type: ${ext || '(none)'}`);
  }
  return file.buffer.toString('utf8');
}

function stripNikud(text) {
  return text.replace(/[\u0591-\u05C7]/gu, '');
}

function normalizeHebrewWord(text) {
  return stripNikud(text).replace(/[^\u05D0-\u05EA]/gu, '');
}

function bookSearchOrder(startBook) {
  const books = Object.keys(BOOKS);
  const startIndex = books.indexOf(startBook);
  if (startIndex === -1) {
    return books;
  }
  return books.slice(startIndex).concat(books.slice(0, startIndex));
}

function indexBookWords(book, text, source) {
  for (const matches of combinedWordIndex.values()) {
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      if (matches[i].book === book && matches[i].source === source) {
        matches.splice(i, 1);
      }
    }
  }

  const seen = new Set();
  const words = text.match(/[\u0591-\u05C7\u05D0-\u05EA]+/gu) || [];
  for (const word of words) {
    const normalized = normalizeHebrewWord(word);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    const matches = combinedWordIndex.get(normalized) || [];
    matches.push({ book, word, source });
    combinedWordIndex.set(normalized, matches);
  }
}

async function buildCombinedWordIndex() {
  combinedWordIndex.clear();
  for (const book of Object.keys(BOOKS)) {
    const text = await loadCachedBook(book);
    if (text) {
      indexBookWords(book, text, PRIMARY_SOURCE);
    }
    const secondaryText = await loadSecondaryCachedBook(book);
    if (secondaryText) {
      indexBookWords(book, secondaryText, SECONDARY_SOURCE);
    }
  }
}

function findNikudWordAcrossBooks(selectedWord, startBook) {
  const target = normalizeHebrewWord(selectedWord);
  if (!target) {
    return null;
  }

  const matches = combinedWordIndex.get(target);
  if (!matches || matches.length === 0) {
    return null;
  }

  const orderedBooks = bookSearchOrder(startBook);
  for (const book of orderedBooks) {
    const primaryMatch = matches.find((entry) => entry.book === book && entry.source === PRIMARY_SOURCE);
    if (primaryMatch) {
      return primaryMatch;
    }
  }

  for (const book of orderedBooks) {
    const secondaryMatch = matches.find((entry) => entry.book === book && entry.source === SECONDARY_SOURCE);
    if (secondaryMatch) {
      return secondaryMatch;
    }
  }

  return matches[0] || null;
}

function serializeCombinedWordIndex() {
  const serialized = {};
  for (const [normalized, matches] of combinedWordIndex.entries()) {
    serialized[normalized] = matches;
  }
  return serialized;
}

function extractOdtNodeText(node) {
  if (node == null) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((entry) => extractOdtNodeText(entry)).join('');
  }

  let result = '';
  for (const [key, value] of Object.entries(node)) {
    if (key === '#text') {
      result += value;
    } else if (key === 'text:tab') {
      result += '\t';
      result += extractOdtNodeText(value);
    } else if (key === 'text:line-break') {
      result += '\n';
      result += extractOdtNodeText(value);
    } else if (!key.startsWith('@_')) {
      result += extractOdtNodeText(value);
    }
  }
  return result;
}

function collectParagraphs(node, output) {
  if (!node || typeof node !== 'object') {
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === 'text:p' || key === 'text:h') {
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        const text = extractOdtNodeText(entry).trim();
        if (text) {
          output.push(text);
        } else if (output.length > 0 && output[output.length - 1] !== '') {
          output.push('');
        }
      }
      continue;
    }

    if (Array.isArray(value)) {
      value.forEach((item) => collectParagraphs(item, output));
    } else if (value && typeof value === 'object') {
      collectParagraphs(value, output);
    }
  }
}

async function readOdtBuffer(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext !== '.odt') {
    throw new Error(`Unsupported file type: ${ext || '(none)'}`);
  }

  const zip = await JSZip.loadAsync(file.buffer);
  const contentXml = zip.file('content.xml');
  if (!contentXml) {
    throw new Error('The ODT file is missing content.xml.');
  }

  const xml = await contentXml.async('string');
  const parser = new XMLParser({
    ignoreAttributes: false,
    preserveOrder: false,
    trimValues: false,
    textNodeName: '#text',
  });
  const parsed = parser.parse(xml);
  const officeText = parsed['office:document-content']?.['office:body']?.['office:text'];
  if (!officeText) {
    return '';
  }

  const lines = [];
  collectParagraphs(officeText, lines);
  return lines.join('\n').trim();
}

function escapeXml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

async function createOdtBuffer(text) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.text', { compression: 'STORE' });
  zip.file(
    'META-INF/manifest.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`
  );

  const paragraphs = text.split(/\r?\n/).map((line) => {
    const content = line ? escapeXml(line) : '';
    return `<text:p>${content}</text:p>`;
  }).join('');

  zip.file(
    'content.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  office:version="1.2">
  <office:body>
    <office:text>${paragraphs}</office:text>
  </office:body>
</office:document-content>`
  );

  return zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.oasis.opendocument.text',
    compression: 'DEFLATE',
  });
}

function nextCommentaryFilename(originalFilename, book) {
  const fallback = `${book}-commentary.txt`;
  if (!originalFilename) {
    return fallback;
  }

  const ext = path.extname(originalFilename) || '.txt';
  const base = path.basename(originalFilename, ext);
  const match = base.match(/^(.*?)(\d+)$/);
  if (!match) {
    return originalFilename.toLowerCase().endsWith('.txt') ? originalFilename : fallback;
  }

  const [, prefix, digits] = match;
  const nextNumber = String(Number(digits) + 1).padStart(digits.length, '0');
  return `${prefix}${nextNumber}${ext}`;
}

function bookOptions() {
  return Object.entries(BOOKS).map(([key, hebrew]) => ({ key, label: `${key} / ${hebrew}` }));
}

async function createState(book) {
  const sourceText = await loadCachedBook(book);
  return {
    books: bookOptions(),
    currentBook: book,
    sourceText,
    commentaryText: '',
    status: sourceText
      ? `Loaded cached source for ${book}.`
      : `No cached source yet for ${book}. Use "Fetch from AlHaTorah" or "Load Source File".`,
  };
}

const app = express();
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(baseDir(), 'public')));

app.get('/api/state', async (req, res, next) => {
  try {
    const requestedBook = req.query.book && BOOKS[req.query.book] ? req.query.book : 'Bereshit';
    res.json(await createState(requestedBook));
  } catch (error) {
    next(error);
  }
});

app.post('/api/fetch-source', async (req, res, next) => {
  try {
    const { book } = req.body;
    if (!BOOKS[book]) {
      throw new Error(`Unknown book: ${book}`);
    }
    const sourceText = await fetchBook(book);
    res.json({
      books: bookOptions(),
      currentBook: book,
      sourceText,
      commentaryText: '',
      status: `Fetched and cached ${book} from AlHaTorah.`,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/load-source', upload.single('file'), async (req, res, next) => {
  try {
    const { book } = req.body;
    if (!BOOKS[book]) {
      throw new Error(`Unknown book: ${book}`);
    }
    if (!req.file) {
      throw new Error('No source file uploaded.');
    }
    const sourceText = readTextBuffer(req.file);
    await saveCachedBook(book, sourceText);
    res.json({
      books: bookOptions(),
      currentBook: book,
      sourceText,
      commentaryText: '',
      status: `Loaded source from ${req.file.originalname} and cached it for this book.`,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/load-commentary', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      throw new Error('No commentary file uploaded.');
    }
    const commentaryText = readTextBuffer(req.file);
    res.json({
      commentaryText,
      commentaryFilename: req.file.originalname,
      status: `Loaded commentary from ${req.file.originalname}.`,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/find-nikud', async (req, res, next) => {
  try {
    const selectedWord = typeof req.body.selectedWord === 'string' ? req.body.selectedWord : '';
    const startBook =
      typeof req.body.startBook === 'string' && BOOKS[req.body.startBook]
        ? req.body.startBook
        : 'Bereshit';
    const match = findNikudWordAcrossBooks(selectedWord, startBook);
    res.json({
      match: match || null,
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/word-index', (_req, res) => {
  res.json({
    books: Object.keys(BOOKS),
    index: serializeCombinedWordIndex(),
  });
});

app.post('/api/save-commentary', async (req, res, next) => {
  try {
    const commentaryText = typeof req.body.commentaryText === 'string' ? req.body.commentaryText : '';
    const originalFilename =
      typeof req.body.commentaryFilename === 'string' && req.body.commentaryFilename.trim()
        ? req.body.commentaryFilename.trim()
        : '';
    const book = typeof req.body.book === 'string' && BOOKS[req.body.book] ? req.body.book : 'commentary';
    const filename = nextCommentaryFilename(originalFilename, book);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(commentaryText);
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  res.status(500).json({ error: error.message || 'Unexpected error' });
});

const port = Number(process.env.PORT || 3010);

ensureCacheDir()
  .then(async () => {
    await buildCombinedWordIndex();
    app.listen(port, () => {
      console.log(`Onkelos viewer running at http://127.0.0.1:${port}`);
    });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
