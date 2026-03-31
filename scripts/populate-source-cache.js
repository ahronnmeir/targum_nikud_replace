const fs = require('fs/promises');
const path = require('path');
const cheerio = require('cheerio');

const BOOKS = {
  Bereshit: { hebrew: 'בראשית', chapters: 50, number: 1 },
  Shemot: { hebrew: 'שמות', chapters: 40, number: 2 },
  Vayikra: { hebrew: 'ויקרא', chapters: 27, number: 3 },
  Bemidbar: { hebrew: 'במדבר', chapters: 36, number: 4 },
  Devarim: { hebrew: 'דברים', chapters: 34, number: 5 },
};

const HEBREW_LETTER_RE = /[\u05D0-\u05EA]/;

function cacheDir() {
  return path.join(__dirname, '..', 'data', 'source_cache');
}

function cachePath(book) {
  return path.join(cacheDir(), `${book}.txt`);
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
  const lines = [];
  $('body')
    .text()
    .split('\n')
    .map((line) => line.trim())
    .forEach((line) => {
      if (looksLikeSourceLine(line)) {
        lines.push(line);
      }
    });
  return lines.join('\n');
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
  const { chapters, number } = BOOKS[book];
  const collected = [];
  const failures = [];

  for (let chapter = 1; chapter <= chapters; chapter += 1) {
    const url = `https://www.onkelos.alhatorah.org/ajax/${number}/${chapter}`;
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
        collected.push(chapterText);
      } else {
        failures.push(`${chapter}: empty parse`);
      }
    } catch (error) {
      failures.push(`${chapter}: ${error.message}`);
    }
  }

  const text = collected.join('\n\n').trim();
  if (!text) {
    const details = failures.slice(0, 5).join('; ') || 'no chapter data returned';
    throw new Error(`Could not fetch ${book}. ${details}`);
  }
  return text;
}

async function populate() {
  await fs.mkdir(cacheDir(), { recursive: true });

  for (const book of Object.keys(BOOKS)) {
    const target = cachePath(book);
    try {
      await fs.access(target);
      console.log(`skip ${book}: already cached`);
      continue;
    } catch {
      // missing cache is expected
    }

    console.log(`fetch ${book}...`);
    const text = await fetchBook(book);
    await fs.writeFile(target, text, 'utf8');
    console.log(`saved ${book} -> ${target}`);
  }
}

populate().catch((error) => {
  console.error(error);
  process.exit(1);
});
