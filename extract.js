/*
 * PaperExtract — turns a pdf.js document into a clean, listenable script.
 *
 * Pipeline:
 *   pages -> positioned lines (reading order preserved from the content stream)
 *         -> repeated header/footer removal
 *         -> paragraphs (vertical-gap + font-size grouping)
 *         -> classification (title, authors, headings, captions, footnotes, references)
 *         -> sections of cleaned sentences ready for TTS
 *
 * Works in the browser (window.PaperExtract) and in Node (module.exports) so the
 * heuristics can be regression-tested against real papers from the CLI.
 */
(function (global) {
  'use strict';

  // ---------- tunables ----------
  const SUPERSCRIPT_RATIO = 0.7;   // items this much smaller than their line are super/subscripts
  const FOOTNOTE_RATIO = 0.82;     // paragraphs this much smaller than body text are footnotes
  const PARA_GAP_FACTOR = 1.7;     // vertical gap (in line-size units) that starts a new paragraph
  const EDGE_ZONE = 62;            // pt from page top/bottom scanned for running headers/footers
  const MAX_HEADING_LEN = 95;

  const SKIP_HEADINGS = [
    { re: /^references?$|^bibliography$|^works cited$|^literature cited$/, reason: 'references' },
    { re: /^acknowledg?e?ments?$|^acknowledgment$/, reason: 'acknowledgments' },
    { re: /^appendix\b|^appendices\b|^annex\b|^supplementary\b|^supplemental\b/, reason: 'appendix' },
    { re: /^author contributions?$|^contributions?$|^credit authorship.*$/, reason: 'author info' },
    { re: /^funding$|^funding statement$|^financial support$/, reason: 'funding' },
    { re: /^conflicts? of interests?$|^competing interests?$|^declaration of.*$|^disclosures?$/, reason: 'declarations' },
    { re: /^ethics statement$|^ethical.*$|^institutional review.*$/, reason: 'ethics statement' },
    { re: /^data availability.*$|^code availability.*$|^availability.*$/, reason: 'availability statement' },
    { re: /^broader impacts?$|^societal impacts?$/, reason: 'impact statement' },
    { re: /^reproducibility.*$/, reason: 'reproducibility statement' },
    { re: /^about the authors?$|^biograph(y|ies)$|^vitae?$/, reason: 'author bios' },
    { re: /^keywords?$|^index terms$|^ccs concepts$|^acm reference format$/, reason: 'metadata' },
  ];

  const BODY_HEADING_NAMES = /^(abstract|introduction|background|related works?|preliminaries|motivation|methodology|approach|experiments?|experimental setup|evaluation|results and discussion|discussion|limitations?|future work|conclusions?|conclusion and future work|summary)$/;

  const CAPTION_RE = /^(figure|fig\.?|table|tab\.?|algorithm|listing|chart|scheme|exhibit)\s*\d+\s*[.:|]?\s/i;
  const REF_ENTRY_RE = /^\[\d{1,3}\]\s/;

  // ---------- small helpers ----------
  function roundHalf(x) { return Math.round(x * 2) / 2; }

  function normalizeHeading(text) {
    return text
      .replace(/^[\s•▪]*/, '')
      .replace(/^(?:appendix\s+)?(?:\d+(?:\.\d+)*\.?|[ivxlcIVXLC]+\.|[A-Z]\.)\s+/, '')
      .replace(/[.:\s]+$/, '')
      .trim()
      .toLowerCase();
  }

  function isHeadingShaped(text) {
    if (text.length > MAX_HEADING_LEN || text.length < 2) return false;
    if (/[.!?]\s+\S/.test(text)) return false;            // multiple sentences
    if (/[,;]$/.test(text)) return false;
    return true;
  }

  // ---------- stage 1: lines ----------
  async function extractLines(pdf, onProgress) {
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const lines = [];
      let cur = null;

      for (const item of content.items) {
        if (!item.str || !item.str.trim()) {
          if (cur && item.hasEOL) cur = null;
          continue;
        }
        const tr = item.transform;
        const size = Math.hypot(tr[2], tr[3]) || Math.abs(tr[3]) || 1;
        // vertical / rotated text (arXiv margin stamp, watermarks)
        if (Math.abs(tr[0]) < 0.05 * size && Math.abs(tr[1]) > 0.5 * size) continue;
        const x = tr[4], y = tr[5];
        const w = item.width || (item.str.length * size * 0.5);

        const sameLine = cur &&
          Math.abs(y - cur.y) <= Math.max(2, 0.45 * cur.size) &&
          x >= cur.x1 - 1.5 * cur.size;

        if (sameLine) {
          // drop inline super/subscripts (citation markers, affiliation marks) —
          // but keep punctuation that rides along with them (e.g. ".1" after a sentence)
          if (size < SUPERSCRIPT_RATIO * cur.size && item.str.length <= 4) {
            const punct = item.str.replace(/[\d\sa-z*†‡§¶]+/gi, '');
            if (punct && /^[.,;:!?)]+$/.test(punct)) cur.text += punct;
            cur.x1 = Math.max(cur.x1, x + w);
            continue;
          }
          const gap = x - cur.x1;
          if (gap > 0.15 * cur.size && !cur.text.endsWith(' ')) cur.text += ' ';
          cur.text += item.str;
          cur.x1 = Math.max(cur.x1, x + w);
          cur.size = Math.max(cur.size, size);
          cur.chars += item.str.length;
        } else {
          cur = { text: item.str, x0: x, x1: x + w, y, size, page: p, chars: item.str.length };
          lines.push(cur);
        }
        if (item.hasEOL) cur = null;
      }
      pages.push({ num: p, width: viewport.width, height: viewport.height, lines });
      if (onProgress) onProgress(p, pdf.numPages);
    }
    return pages;
  }

  // ---------- stage 2: strip running headers/footers & page numbers ----------
  function stripFurniture(pages) {
    const counts = new Map();
    const keyOf = (l) => l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
    for (const pg of pages) {
      const seen = new Set();
      for (const l of pg.lines) {
        if (l.y > pg.height - EDGE_ZONE || l.y < EDGE_ZONE) {
          const k = keyOf(l);
          if (k && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); }
        }
      }
    }
    const minRepeat = Math.max(3, Math.ceil(pages.length * 0.4));
    for (const pg of pages) {
      pg.lines = pg.lines.filter((l) => {
        const inEdge = l.y > pg.height - EDGE_ZONE || l.y < EDGE_ZONE;
        if (!inEdge) return true;
        if (/^\s*\d{1,4}\s*$/.test(l.text)) return false;                    // bare page number
        if (/^\s*(page\s+)?\d+\s+of\s+\d+\s*$/i.test(l.text)) return false;
        if (/^arxiv:\d{4}\.\d{4,5}/i.test(l.text)) return false;
        if (/conference|proceedings|workshop|preprint|under review|to appear|published as|all rights reserved|©/i.test(l.text)) return false;
        if ((counts.get(keyOf(l)) || 0) >= minRepeat) return false;          // repeated header/footer
        return true;
      });
    }
  }

  // ---------- stage 3: paragraphs ----------
  function bodyFontSize(pages) {
    const weight = new Map();
    for (const pg of pages) {
      for (const l of pg.lines) {
        const s = roundHalf(l.size);
        weight.set(s, (weight.get(s) || 0) + l.text.length);
      }
    }
    let best = 10, bestW = -1;
    for (const [s, w] of weight) if (w > bestW) { bestW = w; best = s; }
    return best;
  }

  const HEADING_LINE_RE = /^(?:(?:appendix\s+)?\d+(?:\.\d+)*\.?|[IVXLC]+\.|[A-Z]\.)\s+[A-Z("“]/;

  function buildParagraphs(pages, bodySize) {
    const paras = [];
    for (const pg of pages) {
      let cur = null;
      let prev = null;
      let prevWasHeadingLine = false;
      for (const l of pg.lines) {
        const sizeBreak = prev && Math.abs(l.size - prev.size) > 0.6;
        const gapBreak = prev && (prev.y - l.y > PARA_GAP_FACTOR * Math.max(l.size, prev.size) || l.y - prev.y > 0.5 * l.size);
        // numbered headings ("2.1 Unsupervised...") get their own paragraph even
        // when the PDF's line spacing doesn't give them one
        const headingLine = HEADING_LINE_RE.test(l.text.trim()) && l.text.trim().length < 70;
        if (!cur || sizeBreak || gapBreak || headingLine || prevWasHeadingLine) {
          cur = { lines: [l], size: l.size, page: pg.num, y: l.y, x0: l.x0, pageH: pg.height };
          paras.push(cur);
        } else {
          cur.lines.push(l);
          cur.size = Math.max(cur.size, l.size);
        }
        prevWasHeadingLine = headingLine;
        prev = l;
      }
    }
    for (const para of paras) {
      para.minY = Math.min.apply(null, para.lines.map((l) => l.y));
      let text = '';
      for (const l of para.lines) {
        const t = l.text.trim();
        if (!t) continue;
        if (text.length === 0) { text = t; continue; }
        // de-hyphenate words broken across lines
        if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(t)) text = text.slice(0, -1) + t;
        else text += ' ' + t;
      }
      para.text = text.replace(/\s+/g, ' ').trim();
      para.words = para.text ? para.text.split(/\s+/).length : 0;
    }
    return paras.filter((p) => p.text);
  }

  // ---------- stage 4: classification ----------
  function classifyHeading(para, bodySize) {
    const t = para.text;
    if (!isHeadingShaped(t)) return null;
    const canon = normalizeHeading(t);
    if (!canon || !/[a-z]{3}/.test(canon)) return null;

    const known = BODY_HEADING_NAMES.test(canon) || SKIP_HEADINGS.some((s) => s.re.test(canon));
    if (known) return canon;

    const tokens = t.split(/\s+/);
    if (tokens.length === 1) return null;                       // lone words are table headers, not sections
    for (let i = 1; i < tokens.length; i++) if (tokens[i] === tokens[i - 1]) return null; // "BERT BERT"
    if (/[[\]{}=|_]/.test(t)) return null;                      // math / figure labels
    const letterRatio = ((t.match(/[A-Za-z\s]/g) || []).length) / t.length;

    const numbered = /^(?:appendix\s+)?(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.?|[A-Z]\.)\s+\S/.test(t);
    if (numbered && letterRatio >= 0.55 && tokens.length <= 12) return canon;

    // unnumbered: only trust clearly larger, clean, title-like lines
    const mixedTok = tokens.some((w) => /[A-Za-z]\d|\d[A-Za-z]/.test(w));
    if (para.size >= bodySize + 0.8 && letterRatio >= 0.7 && tokens.length <= 8 && !mixedTok && /^[A-Z0-9"“]/.test(t)) return canon;
    return null;
  }

  function detectTitle(pages, bodySize, meta) {
    const pg = pages[0];
    if (!pg) return { title: null, titleParas: new Set() };
    const candidates = pg.lines.filter((l) => l.y > pg.height * 0.42 && l.size >= bodySize + 1.5 && l.text.length >= 4);
    if (!candidates.length) {
      const metaTitle = meta && meta.Title && meta.Title.trim();
      return { title: metaTitle && metaTitle.length > 8 ? metaTitle.trim() : null, lines: new Set() };
    }
    const maxSize = Math.max(...candidates.map((l) => l.size));
    const titleLines = [];
    for (const l of pg.lines) {
      if (l.size >= maxSize - 0.6 && l.y > pg.height * 0.42 && l.size >= bodySize + 1.5) {
        if (titleLines.length && Math.abs(titleLines[titleLines.length - 1].y - l.y) > 3.5 * maxSize) break;
        titleLines.push(l);
      } else if (titleLines.length) break;
    }
    const title = titleLines.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim();
    return { title: title || null, lines: new Set(titleLines) };
  }

  // ---------- stage 5: assemble sections ----------
  function assemble(pages, opts) {
    const bodySize = bodyFontSize(pages);
    const { title, lines: titleLineSet } = detectTitle(pages, bodySize, opts.metadata);

    const paras = buildParagraphs(pages, bodySize);

    const sections = [];
    let cur = null;
    const startSection = (heading, kind, reason) => {
      cur = { heading, kind, reason: reason || null, paras: [] };
      sections.push(cur);
      return cur;
    };
    const pushPara = (text) => {
      // heal words split by a column/page break ("...language model-" + "ing objectives...")
      const last = cur.paras.length - 1;
      if (last >= 0 && /[a-z]-$/.test(cur.paras[last]) && /^[a-z]/.test(text)) {
        cur.paras[last] = cur.paras[last].slice(0, -1) + text;
      } else {
        cur.paras.push(text);
      }
    };
    const isGibberish = (text) => {
      const toks = text.split(/\s+/);
      if (toks.length <= 4) return !/[.!?]$/.test(text);         // stray fragments, axis labels
      const wordy = toks.filter((w) => /[A-Za-z]{2,}/.test(w) && !/\d/.test(w)).length;
      return wordy / toks.length < 0.55;                          // table rows, equations
    };

    // Front matter: everything on page 1 before the abstract (or before the first
    // real paragraph) is the author/affiliation block.
    let seenBodyStart = false;
    let afterRefs = false;
    startSection(title || 'Start', 'frontmatter', 'authors & affiliations');

    for (const para of paras) {
      // title lines live in their own field, not the reading flow
      if (para.lines.every((l) => titleLineSet.has(l))) continue;

      const canon = classifyHeading(para, bodySize);

      if (!seenBodyStart) {
        const isAbstract = canon === 'abstract' || /^abstract\b[\s—:.-]/i.test(para.text);
        const isRealPara = para.words >= 35 && para.size <= bodySize + 0.7 && !/@|university|institute|department|laborator|school of|college of/i.test(para.text.slice(0, 200));
        if (isAbstract) {
          seenBodyStart = true;
          startSection('Abstract', 'body');
          const rest = para.text.replace(/^abstract\b[\s—:.-]*/i, '').trim();
          if (rest && rest.length > 10) pushPara(rest);
          continue;
        } else if (canon && BODY_HEADING_NAMES.test(canon)) {
          seenBodyStart = true; // e.g. papers that open with "1 Introduction" and no abstract
        } else if (isRealPara) {
          seenBodyStart = true;
          startSection('Start', 'body');
          pushPara(para.text);
          continue;
        } else {
          cur.paras.push(para.text); // author block — kept but skipped
          continue;
        }
      }

      if (canon) {
        const skip = SKIP_HEADINGS.find((s) => s.re.test(canon));
        if (skip) {
          if (skip.reason === 'references') afterRefs = true;
          startSection(para.text, 'skip', skip.reason);
          continue;
        }
        // Anything after the references is appendix territory — off by default.
        startSection(para.text, afterRefs ? 'skip' : 'body', afterRefs ? 'appendix' : null);
        continue;
      }

      // Reference entries that leak past a missed "References" heading
      if (REF_ENTRY_RE.test(para.text)) {
        if (cur.kind !== 'skip' || cur.reason !== 'references') { startSection('References', 'skip', 'references'); afterRefs = true; }
        cur.paras.push(para.text);
        continue;
      }
      if (cur.kind === 'skip') { cur.paras.push(para.text); continue; }
      if (CAPTION_RE.test(para.text)) continue;                        // figure/table captions
      if (para.size <= bodySize * FOOTNOTE_RATIO) continue;            // footnotes / fine print
      if (para.size <= bodySize - 0.8 && para.minY < 0.25 * para.pageH) continue; // page-bottom footnotes in near-body size
      if (isGibberish(para.text)) continue;                            // table rows, equations, axis labels

      // run-in acknowledgments heading (bold "Acknowledgements We thank...") — split it out
      const ackMatch = para.text.match(/(?:^|[.!?]\s+)(Acknowledge?ments?\b[\s.:]*)(?=[A-Z])/);
      if (ackMatch) {
        const before = para.text.slice(0, ackMatch.index + 1).trim();
        if (before.length > 2) pushPara(before);
        startSection('Acknowledgments', 'skip', 'acknowledgments');
        const rest = para.text.slice(ackMatch.index + ackMatch[0].length).trim();
        if (rest) cur.paras.push(rest);
        continue;
      }

      pushPara(para.text);
    }

    return { title, bodySize, sections: sections.filter((s) => s.paras.length || s.kind === 'body') };
  }

  // ---------- stage 6: cleaning & sentences ----------
  const ABBREV = ['et al', 'e.g', 'i.e', 'cf', 'vs', 'Fig', 'fig', 'Figs', 'Eq', 'Eqs', 'Sec', 'Secs', 'Tab', 'No', 'Nos', 'Dr', 'Mr', 'Ms', 'Mrs', 'Prof', 'St', 'Jr', 'Sr', 'approx', 'resp', 'ca', 'Ch', 'pp', 'Vol', 'Rev', 'Univ', 'Dept', 'Inc', 'Ltd', 'Co', 'Corp', 'a.k.a', 'w.r.t'];

  function cleanText(text, settings) {
    let t = text.normalize('NFKC');
    t = t.replace(/https?:\/\/\S+/g, '');
    t = t.replace(/\bdoi:\S+/gi, '');
    if (settings.skipCitations !== false) {
      t = t.replace(/\s*\[[\d\s,;–—-]+\]/g, '');                                   // [12], [3, 4], [1-5]
      t = t.replace(/\s*\(\s*[^()]{0,90}\b(?:19|20)\d{2}[a-z]?(?:\s*[;,]\s*[^()]{0,90})?\)/g, ''); // (Smith et al., 2020)
    }
    t = t.replace(/\s+([,.;:!?)])/g, '$1');
    t = t.replace(/\(\s*\)/g, '');
    t = t.replace(/\s+/g, ' ').trim();
    return t;
  }

  function splitSentences(text) {
    let t = text;
    for (let i = 0; i < ABBREV.length; i++) {
      t = t.split(ABBREV[i] + '.').join(ABBREV[i] + '\u0001');
    }
    t = t.replace(/\b([A-Z])\./g, '$1\u0001');            // initials: "J. Smith"
    t = t.replace(/(\d)\.(\d)/g, '$1\u0002$2');           // decimals
    const parts = t.split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/);
    const out = [];
    for (let part of parts) {
      part = part.split('\u0001').join('.').split('\u0002').join('.').trim();
      if (!part) continue;
      // keep utterances short so mobile TTS engines never choke
      while (part.length > 320) {
        let cut = -1;
        for (const sep of ['; ', ', ', ' — ', ' ']) {
          const idx = part.lastIndexOf(sep, 300);
          if (idx > 120) { cut = idx + sep.length; break; }
        }
        if (cut < 0) cut = 300;
        out.push(part.slice(0, cut).trim());
        part = part.slice(cut).trim();
      }
      if (part) out.push(part);
    }
    return out;
  }

  /**
   * Full pipeline: pdf.js document -> playable script.
   * Returns { title, sections:[{id, heading, kind, reason, sentences, words, included}], totalWords }
   */
  async function analyzePdf(pdf, options) {
    const opts = options || {};
    let metadata = null;
    try { metadata = (await pdf.getMetadata()).info; } catch (e) { /* optional */ }

    const pages = await extractLines(pdf, opts.onProgress);
    stripFurniture(pages);
    const doc = assemble(pages, { metadata });

    const sections = [];
    let id = 0;
    for (const sec of doc.sections) {
      const sentences = [];
      const headingSpoken = sec.kind === 'body' && sec.heading && !/^(start)$/i.test(sec.heading)
        ? cleanText(sec.heading, opts)
            .replace(/^(?:appendix\s+)?(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.|[A-Z]\.)\s+/, '') // say "Introduction", not "one Introduction"
            .replace(/[.:]?$/, '.')
        : null;
      if (headingSpoken && headingSpoken.length > 1) sentences.push(headingSpoken);
      for (const p of sec.paras) {
        const cleaned = cleanText(p, opts);
        if (cleaned.length < 2) continue;
        for (const s of splitSentences(cleaned)) sentences.push(s);
      }
      if (!sentences.length) continue;
      const words = sentences.reduce((n, s) => n + s.split(/\s+/).length, 0);
      sections.push({
        id: id++,
        heading: sec.heading || (sec.kind === 'frontmatter' ? 'Title & authors' : 'Section'),
        kind: sec.kind,
        reason: sec.reason,
        sentences,
        words,
        included: sec.kind === 'body',
      });
    }

    let title = doc.title;
    if (!title && metadata && metadata.Title && metadata.Title.trim().length > 8) title = metadata.Title.trim();

    return {
      title: title || null,
      sections,
      totalWords: sections.filter((s) => s.included).reduce((n, s) => n + s.words, 0),
      numPages: pdf.numPages,
    };
  }

  const api = { analyzePdf, splitSentences, cleanText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PaperExtract = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
