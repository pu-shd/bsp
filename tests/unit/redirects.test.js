/**
 * Pure helpers for Redirect-module redirects (src/redirects.js) and the
 * in-page readers, run against jsdom markup.
 */

const { JSDOM } = require('jsdom');
const {
  REDIRECT_FIELDS,
  normalizeSourcePath,
  sourceKey,
  validateDestination,
  validateStatusCode,
  destinationKey,
  matchesPrefix,
  readRedirectRows,
  readRedirectForm,
  readRedirectSaveOutcome
} = require('../../src/redirects');

describe('normalizeSourcePath', () => {
  test.each([
    ['http://site.edu/~user/a.pdf', '~user/a.pdf'],
    ['https://site.edu/%7Euser/a.pdf', '~user/a.pdf'],
    ['http://site.edu/~user/Orf%20467&Links.pdf', '~user/Orf 467&Links.pdf'],
    ['http://site.edu/%7Euser/%5BABC%5DModule/', '~user/[ABC]Module/'],
    // Drupal reads a literal "+" in a request path as a space before
    // matching; an encoded "%2B" is a real plus
    ['http://site.edu/~user/DOT+AV+Policy.pdf', '~user/DOT AV Policy.pdf'],
    ['http://site.edu/~user/Study+-+FINAL.pdf', '~user/Study - FINAL.pdf'],
    ['http://site.edu/~user/C%2B%2B.pdf', '~user/C++.pdf'],
    ["http://site.edu/~user/TRB'14/x.pptx", "~user/TRB'14/x.pptx"],
    ['/~user/a b.pdf', '~user/a b.pdf'],
    ['~user/a.pdf', '~user/a.pdf'],
    ['//~user//a.pdf', '~user//a.pdf']
  ])('%s -> %s', (input, expected) => {
    expect(normalizeSourcePath(input, 'site.edu')).toEqual({ path: expected });
  });

  test('keeps characters URL() would re-encode, taking the path as written', () => {
    expect(normalizeSourcePath('http://site.edu/~user/[x] {y}.pdf').path).toBe('~user/[x] {y}.pdf');
  });

  test('matches the site host case-insensitively', () => {
    expect(normalizeSourcePath('https://SITE.edu/a', 'site.edu')).toEqual({ path: 'a' });
  });

  test.each([
    ['', /non-empty/],
    [null, /non-empty/],
    ['https://other.edu/a', /on other\.edu, not site\.edu/],
    ['ftp://site.edu/a', /http or https/],
    ['https://site.edu/a?x=1', /query string/],
    ['https://site.edu/a#top', /query string/],
    ['/a?x=1', /query string/],
    ['https://site.edu/', /front page/],
    ['/', /front page/],
    ['/a%E0%A4%A', /percent-encoding/],
    ['/a%0Ab', /control characters/],
    ['/a\nb', /control characters/],
    ['/' + 'a'.repeat(2048), /at most 2048/]
  ])('rejects %j', (input, message) => {
    expect(normalizeSourcePath(input, 'site.edu').error).toMatch(message);
  });
});

describe('sourceKey', () => {
  test('ignores case, leading and trailing slashes', () => {
    expect(sourceKey('/~User/Papers/')).toBe(sourceKey('~user/papers'));
    expect(sourceKey('a/b')).not.toBe(sourceKey('a/b/c'));
  });
});

describe('validateDestination', () => {
  test.each(['https://new.edu/files/a%20b.pdf', 'http://x.edu', '/node/1'])('accepts %s', value => {
    expect(validateDestination(value)).toBeNull();
  });

  test.each([
    ['', /non-empty/],
    [42, /non-empty/],
    ['//evil.example/x', /http\(s\) URL or a path/],
    ['javascript:alert(1)', /http or https/],
    ['relative/path', /http\(s\) URL or a path/],
    [' https://x.edu', /spaces/],
    ['https://x.edu/\n', /control characters/],
    ['https://x.edu/' + 'a'.repeat(2048), /at most 2048/]
  ])('rejects %j', (value, message) => {
    expect(validateDestination(value)).toMatch(message);
  });
});

describe('validateStatusCode', () => {
  test('allows the codes the module offers', () => {
    expect(validateStatusCode(301)).toBeNull();
    expect(validateStatusCode(307)).toBeNull();
    expect(validateStatusCode(306)).toMatch(/one of/);
    expect(validateStatusCode('301')).toMatch(/one of/);
  });
});

describe('destinationKey and matchesPrefix', () => {
  test('compare destinations decoded', () => {
    expect(destinationKey('https://x.edu/a%20b')).toBe(destinationKey('https://x.edu/a b'));
    expect(destinationKey('https://x.edu/100%')).toBe('https://x.edu/100%');
  });

  test('matchesPrefix finds hand-made redirects to keep', () => {
    expect(matchesPrefix('https://kornhauser.princeton.edu/smartdrivingcars/papers', ['https://kornhauser.princeton.edu'])).toBe(true);
    expect(matchesPrefix('https://www.dropbox.com/sh/x', ['https://kornhauser.princeton.edu'])).toBe(false);
    expect(matchesPrefix('https://x.edu/a', [])).toBe(false);
    expect(matchesPrefix('https://x.edu/a', [''])).toBe(false);
  });
});

function inPage(html, fn, arg) {
  const dom = new JSDOM(html, { url: 'https://site.edu/admin/config/search/redirect' });
  const saved = { document: global.document, window: global.window };
  global.document = dom.window.document;
  global.window = dom.window;
  try {
    return fn(arg);
  } finally {
    global.document = saved.document;
    global.window = saved.window;
  }
}

describe('in-page readers', () => {
  test('readRedirectRows reads each row and the next page link', () => {
    const html = `<table><tbody>
      <tr><td><input type="checkbox"></td><td>/~alaink/777</td>
        <td><a href="https://www.dropbox.com/sh/x/777">https://www.dropbox.com/sh/x/…</a></td><td>301</td>
        <td><a href="https://kornhauser.princeton.edu/x">To</a>
          <a href="/admin/config/search/redirect/edit/391?destination=/admin/config/search/redirect">Edit</a></td></tr>
      <tr><td></td><td>/no-edit-link</td><td>/x</td><td>301</td><td></td></tr>
    </tbody></table>
    <nav class="pager"><li class="pager__item pager__item--next"><a href="?page=1">Next</a></li></nav>`;

    expect(inPage(html, readRedirectRows)).toEqual({
      rows: [{ id: 391, source: '/~alaink/777', destination: 'https://www.dropbox.com/sh/x/777', statusCode: 301 }],
      next: 'https://site.edu/admin/config/search/redirect?page=1'
    });
  });

  test('readRedirectForm reads the form values', () => {
    const html = `<form>
      <input name="redirect_source[0][path]" value="~a/b.pdf">
      <input name="redirect_redirect[0][uri]" value="https://x.edu/b.pdf">
      <input type="checkbox" name="enabled[value]" value="1">
      <select name="status_code"><option value="301">301</option><option value="302" selected>302</option></select>
    </form>`;
    expect(inPage(html, readRedirectForm, REDIRECT_FIELDS)).toEqual({
      source: '~a/b.pdf', destination: 'https://x.edu/b.pdf', enabled: false, statusCode: 302
    });
    expect(inPage('<p>no form</p>', readRedirectForm, REDIRECT_FIELDS)).toBeNull();
  });

  test('readRedirectSaveOutcome finds the duplicate link', () => {
    const html = `<div class="messages messages--error" role="alert">The source path ~a/b.pdf is already
      being redirected. Do you want to <a href="/admin/config/search/redirect/edit/9681">edit the existing redirect</a>?</div>`;
    const outcome = inPage(html, readRedirectSaveOutcome);
    expect(outcome.duplicateId).toBe(9681);
    expect(outcome.errors[0]).toMatch(/already being redirected/);
  });

  test('readRedirectSaveOutcome reads a status message', () => {
    const outcome = inPage('<div class="messages messages--status" role="status">The redirect has been saved.</div>',
      readRedirectSaveOutcome);
    expect(outcome).toEqual({ errors: [], status: 'The redirect has been saved.', duplicateId: null });
  });
});
