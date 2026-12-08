const fs = require('fs');
const os = require('os');
const path = require('path');
const { createZip } = require('../../src/zip');
const { readZipEntries } = require('../../src/unzip');
const {
  extractTitle,
  cleanTitle,
  fileNameTitle,
  firstMeaningfulLine,
  titleFromSlide,
  titleFromPptx,
  titleFromDocx,
  titleFromHtml,
  parseBboxLines,
  titleFromPdfLines,
  looksLikeBodyText,
  joinSmallCaps,
  stripTags,
  decodeEntities
} = require('../../src/titles');

const zip = files => createZip(Object.entries(files).map(([name, text]) => ({ name, data: Buffer.from(text) })));

// A first slide shaped like the real "aTaxi Presentation.pptx": the title is
// split into many runs and the footer and slide number are placeholders too.
const ATAXI_SLIDE = `<p:sld><p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody>
  <a:p><a:r><a:t>N</a:t></a:r><a:r><a:t>ew</a:t></a:r><a:r><a:t> J</a:t></a:r><a:r><a:t>ersey’s</a:t></a:r>
  <a:r><a:t> a</a:t></a:r><a:r><a:t>rea</a:t></a:r><a:r><a:t>-w</a:t></a:r><a:r><a:t>ide </a:t></a:r>
  <a:r><a:t>a</a:t></a:r><a:r><a:t>T</a:t></a:r><a:r><a:t>axi</a:t></a:r><a:r><a:t> s</a:t></a:r><a:r><a:t>ystem</a:t></a:r></a:p>
</p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr><p:txBody>
  <a:p><a:r><a:t>Uncongested Mobility for All</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="ftr" idx="11"/></p:nvPr></p:nvSpPr><p:txBody>
  <a:p><a:r><a:t>ORF 467 Fall 2012</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`;

function pptx(slide, { order = ['slide1.xml'], extra = {} } = {}) {
  const ids = order.map((target, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('');
  const rels = order.map((target, i) =>
    `<Relationship Id="rId${i + 2}" Type="slide" Target="slides/${target}"/>`).join('');
  return zip({
    'ppt/presentation.xml': `<p:presentation><p:sldIdLst>${ids}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>${rels}</Relationships>`,
    'ppt/slides/slide1.xml': slide,
    'docProps/core.xml': '<cp:coreProperties><dc:title>PowerPoint Presentation</dc:title></cp:coreProperties>',
    ...extra
  });
}

describe('PowerPoint titles', () => {
  test('joins the runs of the first slide title placeholder', () => {
    expect(titleFromPptx(pptx(ATAXI_SLIDE))).toEqual({
      title: 'New Jersey’s area-wide aTaxi system', source: 'first slide title'
    });
  });

  test('follows presentation order, not the slide file name', () => {
    const deck = pptx('<p:sp><p:nvPr><p:ph type="title"/></p:nvPr><a:p><a:r><a:t>Not first</a:t></a:r></a:p></p:sp>', {
      order: ['slide7.xml', 'slide1.xml'],
      extra: { 'ppt/slides/slide7.xml': '<p:sp><p:nvPr><p:ph type="title"/></p:nvPr><a:p><a:r><a:t>Real opening slide</a:t></a:r></a:p></p:sp>' }
    });
    expect(titleFromPptx(deck).title).toBe('Real opening slide');
  });

  test('treats line breaks, including non-empty ones, as spaces', () => {
    const slide = `<p:sp><p:nvPr><p:ph type="title"/></p:nvPr>
      <a:p><a:r><a:t>Automated Driving</a:t></a:r><a:br><a:rPr lang="en-US"/></a:br><a:r><a:t>Perspective</a:t></a:r></a:p>
      <a:p><a:r><a:t>Second line</a:t></a:r></a:p></p:sp>`;
    expect(titleFromSlide(slide).title).toBe('Automated Driving Perspective Second line');
  });

  test('without a title placeholder, takes the largest text on the slide', () => {
    const slide = `<p:sp><p:txBody>
        <a:p><a:r><a:rPr sz="4000"/><a:t>Urban Planning &amp; Community Design</a:t></a:r></a:p>
        <a:p><a:r><a:rPr sz="4000"/><a:t>in an Era of Driverless Cars</a:t></a:r></a:p>
        <a:p><a:r><a:rPr sz="2000"/><a:t>By Alain L. Kornhauser</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><a:p><a:r><a:rPr sz="1200"/><a:t>January 2014 footer</a:t></a:r></a:p></p:sp>`;
    expect(titleFromSlide(slide)).toEqual({
      title: 'Urban Planning & Community Design in an Era of Driverless Cars', source: 'first slide largest text'
    });
  });

  test('ignores the default "PowerPoint Presentation" property', () => {
    expect(titleFromPptx(pptx('<p:sld/>'))).toBeNull();
  });
});

describe('Word titles', () => {
  const docx = (body, title = '') => zip({
    'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
    'docProps/core.xml': `<cp:coreProperties><dc:title>${title}</dc:title></cp:coreProperties>`
  });
  const para = (text, style) =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

  test('prefers the Title paragraph', () => {
    expect(titleFromDocx(docx(para('Intro text here') + para('Kick-Off Meeting at Fort Monmouth', 'Title'))))
      .toEqual({ title: 'Kick-Off Meeting at Fort Monmouth', source: 'Title paragraph' });
  });

  test('then Heading 1, then document properties, then the first line', () => {
    expect(titleFromDocx(docx(para('Body') + para('Press Release Draft', 'Heading1'))).source).toBe('Heading 1');
    expect(titleFromDocx(docx(para('Body text line'), 'Fort Monmouth Kick-Off')).title).toBe('Fort Monmouth Kick-Off');
    expect(titleFromDocx(docx(para('Princeton sponsors kick-off meeting')))).toEqual({
      title: 'Princeton sponsors kick-off meeting', source: 'first line'
    });
  });
});

describe('PDF titles', () => {
  const bbox = lines => `<doc><page><flow><block>${lines.map(([text, yMin, height]) =>
    `<line xMin="50" yMin="${yMin}" xMax="500" yMax="${yMin + height}">${text.split(' ').map(word =>
      `<word xMin="0" yMin="${yMin}" xMax="1" yMax="${yMin + height}">${word}</word>`).join('')}</line>`).join('')}
    </block></flow></page></doc>`;

  test('parses pdftotext bbox lines and decodes entities', () => {
    const lines = parseBboxLines(bbox([['Ride &amp; Share', 100, 20]]));
    expect(lines).toEqual([{ text: 'Ride & Share', yMin: 100, yMax: 120, height: 20 }]);
  });

  test('takes the run of lines in the largest type', () => {
    const lines = parseBboxLines(bbox([
      ['1', 40, 10], ['Learning to Recognize Distance to Stop Signs', 80, 24],
      ['Using the Virtual World of Grand Theft Auto 5', 106, 24], ['Artur Filipowicz', 150, 12],
      ['Abstract body text goes here', 200, 10], ['More body text here', 212, 10]
    ]));
    expect(titleFromPdfLines(lines))
      .toBe('Learning to Recognize Distance to Stop Signs Using the Virtual World of Grand Theft Auto 5');
  });

  test('gives up when no type stands out, or the big type is body copy', () => {
    const flat = parseBboxLines(bbox([['Line one of text', 10, 10], ['Line two of text', 22, 10], ['Line three here', 34, 10]]));
    expect(titleFromPdfLines(flat)).toBe('');
    const body = parseBboxLines(bbox([
      ['casualty and liability expenses, an enormous drain', 10, 20], ['small print here', 40, 10], ['more print here', 52, 10]
    ]));
    expect(titleFromPdfLines(body)).toBe('');
  });

  test('ignores giant watermark letters and finds the title on a sparse page', () => {
    const lines = parseBboxLines(bbox([
      ['Causal Price Discrimination: An', 128, 18], ['T', 200, 95], ['Analysis of the Healthcare Costs', 146, 18],
      ['F', 295, 86], ['Zhuyi (Judy) Sun', 350, 10], ['A', 380, 98], ['Advisor: Alain L. Kornhauser', 373, 10],
      ['Submitted in partial fulfillment', 466, 10], ['Princeton University', 562, 10], ['June 2014', 677, 10]
    ]));
    expect(titleFromPdfLines(lines)).toBe('Causal Price Discrimination: An Analysis of the Healthcare Costs');
  });

  test('a short title page still counts as standing out', () => {
    const lines = parseBboxLines(bbox([
      ['Measuring Automated', 412, 63], ['Vehicle Safety', 466, 63], ['Forging a Framework', 537, 24],
      ['Laura Fraade-Blanar, Marjory S. Blumenthal', 597, 15], ['C O R P O R AT I O N', 748, 5]
    ]));
    expect(titleFromPdfLines(lines)).toBe('Measuring Automated Vehicle Safety');
  });

  test('extractTitle skips a library cover sheet, and reads pdfinfo when needed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-titles-'));
    const file = path.join(dir, 'thesis.pdf');
    fs.writeFileSync(file, '%PDF');
    const pages = {
      1: bbox([['From the holdings of the Department of Special Collections', 50, 12], ['Princeton University Library', 70, 12]]),
      2: bbox([['Extracting Cognition out of Images', 100, 30], ['Chenyi Chen', 160, 12], ['A Dissertation', 180, 12]])
    };
    const execFile = vi.fn((command, args, options, callback) => {
      if (command === 'pdftotext') callback(null, pages[args[1]] || '');
      else callback(null, 'Title: PowerPoint Presentation\n');
    });
    await expect(extractTitle(file, { execFile })).resolves.toEqual({
      title: 'Extracting Cognition out of Images', source: 'second page largest text'
    });
    expect(execFile.mock.calls[0][1]).toEqual(['-f', '1', '-l', '1', '-bbox-layout', '-q', file, '-']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('extractTitle falls back to the file name, with a hint, when poppler is missing', async () => {
    const execFile = vi.fn((command, args, options, callback) => callback(Object.assign(new Error('spawn'), { code: 'ENOENT' })));
    await expect(extractTitle('/x/Annual Report.pdf', { execFile })).resolves.toEqual({
      title: 'Annual Report', source: 'file name', warning: expect.stringMatching(/brew install poppler/)
    });
  });
});

describe('HTML, text and fallbacks', () => {
  test('HTML uses <title>, then <h1>', () => {
    expect(titleFromHtml(Buffer.from('<title>The road not taken | The Verge</title>')).title).toBe('The road not taken | The Verge');
    expect(titleFromHtml(Buffer.from('<title></title><h1>The <b>Lipinski</b> T-Note</h1>'))).toEqual({
      title: 'The Lipinski T-Note', source: 'HTML heading'
    });
  });

  test('videos and images are named for the file', async () => {
    await expect(extractTitle('/x/sub/Voyage Roughcut.mp4')).resolves.toEqual({ title: 'Voyage Roughcut', source: 'file name' });
    expect(fileNameTitle('README')).toBe('README');
  });

  test('a corrupt deck falls back to the file name with a note', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-titles-'));
    const file = path.join(dir, 'broken.pptx');
    fs.writeFileSync(file, 'not a zip');
    const result = await extractTitle(file);
    expect(result).toMatchObject({ title: 'broken', source: 'file name' });
    expect(result.warning).toMatch(/could not read title/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('title clean-up', () => {
  test.each([
    'PowerPoint Presentation', 'Microsoft Word - draft.doc', 'Slide 1', 'Untitled document', 'report_final.pdf',
    'Confidential', 'www.lara.prd.fr', 'Received: by soil.Princeton.EDU', 'Page 1', 'JANUARY 2015',
    'DOT HS 812 013', 'Equivalent Word Count – 5,425', '12', '',
    'A M E R I C A NAC A D E M Y O FAC TUA R I E S'
  ])('rejects %j', (title) => {
    expect(cleanTitle(title)).toBe('');
  });

  test('collapses whitespace, trims stray punctuation and caps at 255 characters', () => {
    expect(cleanTitle('  • Smart\n Driving   Cars: ')).toBe('Smart Driving Cars');
    const long = cleanTitle('word '.repeat(80));
    expect(long.length).toBeLessThanOrEqual(255);
    expect(long.endsWith('…')).toBe(true);
  });

  test('joinSmallCaps repairs letter-spaced capitals only when the pattern repeats', () => {
    expect(joinSmallCaps('I NTERNATIONAL T ASK F ORCE ON V EHICLE -H IGHWAY A UTOMATION'))
      .toBe('INTERNATIONAL TASK FORCE ON VEHICLE-HIGHWAY AUTOMATION');
    expect(joinSmallCaps('A NEW approach')).toBe('A NEW approach');
  });

  test('looksLikeBodyText tells sentences from sentence-case titles', () => {
    expect(looksLikeBodyText('Munich Re is one of the world’s leading insurance organizations. Last year, as')).toBe(true);
    expect(looksLikeBodyText('casualty and liability expenses')).toBe(true);
    expect(looksLikeBodyText('Working backwards for one great circle from last known position')).toBe(false);
  });

  test('firstMeaningfulLine joins a title broken after a connecting word', () => {
    expect(firstMeaningfulLine('1\nCITY OF THE\nFUTURE\nbody')).toBe('CITY OF THE FUTURE');
    expect(firstMeaningfulLine('Preparing a Nation for\nAutonomous Vehicles')).toBe('Preparing a Nation for Autonomous Vehicles');
  });

  test('decodeEntities handles named and numeric references', () => {
    expect(decodeEntities('&amp;&lt;&#8217;&#x2019;&nbsp;')).toBe('&<’’ ');
  });
});

describe('readZipEntries', () => {
  test('reads entries written by createZip, stored or deflated', () => {
    const entries = readZipEntries(createZip([
      { name: 'a.xml', data: Buffer.from('<x>'.repeat(500)) },
      { name: 'b.bin', data: require('crypto').randomBytes(64) }
    ]));
    expect([...entries.keys()]).toEqual(['a.xml', 'b.bin']);
    expect(entries.get('a.xml')().toString()).toBe('<x>'.repeat(500));
    expect(entries.get('b.bin')().length).toBe(64);
  });

  test('rejects data that is not a zip', () => {
    expect(() => readZipEntries(Buffer.from('not a zip archive at all, sorry'))).toThrow(/Not a zip/);
  });
});

describe('stripTags', () => {
  test('leaves no tag or bracket behind, even from nested input', () => {
    expect(stripTags('<scr<x>ipt>alert(1)</scr<x>ipt>')).not.toMatch(/[<>]/);
    expect(stripTags('<b>Bold</b> text').replace(/\s+/g, ' ').trim()).toBe('Bold text');
  });

  test('Word runs split mid-word still join without spaces', () => {
    const doc = createZip([{
      name: 'word/document.xml',
      data: Buffer.from('<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>N</w:t></w:r><w:r><w:t xml:space="preserve">ew Jersey</w:t></w:r></w:p>')
    }]);
    expect(titleFromDocx(doc).title).toBe('New Jersey');
  });
});
