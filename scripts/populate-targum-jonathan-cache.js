const fs = require('fs/promises');
const path = require('path');

const BOOKS = {
  Bereshit: 'Genesis',
  Shemot: 'Exodus',
  Vayikra: 'Leviticus',
  Bemidbar: 'Numbers',
  Devarim: 'Deuteronomy',
};

function secondaryCacheDir() {
  return path.join(__dirname, '..', 'data', 'secondary_cache');
}

function secondaryCachePath(book) {
  return path.join(secondaryCacheDir(), `TargumJonathan_${book}.txt`);
}

function flattenHebrewText(node, output) {
  if (node == null) {
    return;
  }
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed) {
      output.push(trimmed);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      flattenHebrewText(item, output);
    }
  }
}

async function fetchBook(book, sefariaBook) {
  const ref = encodeURIComponent(`Targum Jonathan on ${sefariaBook}`);
  const url = `https://www.sefaria.org/api/texts/${ref}?pad=0&commentary=0`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (OnkelosNikudTool)',
      Accept: 'application/json',
    },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${book}`);
  }
  const json = await response.json();
  const lines = [];
  flattenHebrewText(json.he, lines);
  const text = lines.join('\n').trim();
  if (!text) {
    throw new Error(`No Hebrew text returned for ${book}`);
  }
  return text;
}

async function populate() {
  await fs.mkdir(secondaryCacheDir(), { recursive: true });
  for (const [book, sefariaBook] of Object.entries(BOOKS)) {
    const target = secondaryCachePath(book);
    try {
      await fs.access(target);
      console.log(`skip ${book}: already cached`);
      continue;
    } catch {
      // cache miss expected
    }

    console.log(`fetch ${book} from Targum Jonathan...`);
    const text = await fetchBook(book, sefariaBook);
    await fs.writeFile(target, text, 'utf8');
    console.log(`saved ${book} -> ${target}`);
  }
}

populate().catch((error) => {
  console.error(error);
  process.exit(1);
});
