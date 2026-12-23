// Run with: npm test. Covers the parts of richtext.js that don't need a page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './richtext.js';

const R = globalThis.DriftRich;

test('lineDir: the language with more words wins; a tie goes to Hebrew', () => {
  assert.equal(R.lineDir('שלום עולם'), 'rtl');
  assert.equal(R.lineDir('Hello world'), 'ltr');
  assert.equal(R.lineDir('Dropbox: לבדוק את הקבצים'), 'rtl');
  assert.equal(R.lineDir('iPhone חדש הגיע'), 'rtl');
  assert.equal(R.lineDir('Dropbox לבדוק'), 'rtl');
  assert.equal(R.lineDir('דני said he will come later'), 'ltr');
  assert.equal(R.lineDir('3 דברים לקנות'), 'rtl');
  assert.equal(R.lineDir('🔥 דחוף'), 'rtl');
  assert.equal(R.lineDir('+972-50-1234567 להתקשר'), 'rtl');
  assert.equal(R.lineDir('שָׁלוֹם'), 'rtl');
});

test('lineDir: no words (numbers, emoji, signs, links, emails) gives null', () => {
  for (const s of ['', '123', '🙂🙂', '—', '₪50', '12:30', '+', 'https://example.com/a', 'test@example.com']) {
    assert.equal(R.lineDir(s), null, s);
  }
  assert.equal(R.lineDir('קישור https://example.com/a/b כאן'), 'rtl');
});

test('resolveDirs: lines without words follow the line before, leading ones the first with words', () => {
  assert.deepEqual(R.resolveDirs(['שורה', '123', '', '🙂', 'English', '—']), ['rtl', 'rtl', 'rtl', 'rtl', 'ltr', 'ltr']);
  assert.deepEqual(R.resolveDirs(['', '123', 'שלום']), ['rtl', 'rtl', 'rtl']);
  assert.deepEqual(R.resolveDirs(['', '12']), ['ltr', 'ltr']);
});

test('searchKey: nikud, case, maqaf, gershayim and geresh', () => {
  assert.equal(R.searchKey('שָׁלוֹם World'), 'שלום world');
  assert.equal(R.searchKey('תל־אביב'), R.searchKey('תל-אביב'));
  assert.equal(R.searchKey('צה״ל'), R.searchKey('צה"ל'));
  assert.equal(R.searchKey('ג׳ירפה'), R.searchKey("ג'ירפה"));
  assert.equal(R.searchKey('תל־אביב'), 'תל-אביב');
});

test('fromText: ☐ / ☑ lines (and Markdown - [ ] / - [x]) become a checklist', () => {
  assert.equal(R.fromText('Shopping\n☐ milk\n☑ bread\nend'),
    '<div>Shopping</div><ul data-type="checklist"><li>milk</li><li data-checked="true">bread</li></ul><div>end</div>');
  assert.equal(R.fromText('- [ ] a\n- [x] b'),
    '<ul data-type="checklist"><li>a</li><li data-checked="true">b</li></ul>');
  assert.equal(R.fromText('☐ <b>'), '<ul data-type="checklist"><li>&lt;b&gt;</li></ul>');
  // ordinary lines are unchanged
  assert.equal(R.fromText('• bullet\n[ ] not a list\n- dash'), '<div>• bullet</div><div>[ ] not a list</div><div>- dash</div>');
});
