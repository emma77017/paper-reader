# Paper Reader

A free, mobile-first web app that reads PDFs — especially academic papers — out loud.
It detects the paper's structure and reads only the **title, abstract, and body**, skipping
the authors/affiliations block, references, acknowledgments, appendices, footnotes,
figure/table clutter, page headers, and inline citation brackets.

Player controls work like a music app: a seek slider you can drag to jump anywhere
(with a live section + time preview), YouTube-style **⏪ 10 s / ⏩ 10 s** buttons, play/pause,
speed (0.8×–2×), a voice picker that automatically ranks the most natural voice on your
device first, a **sections menu** (jump anywhere, flip any section on/off), and a
**sleep timer** (15/30/60 min or end-of-section).

The library gives every paper generated cover art, shows a **Continue listening** card for
the paper you're partway through (tap to resume playing instantly), and each paper has a
⋯ menu with rename and delete.

Everything runs on your phone — no server, no account, no cost. Voices come from the
phone's built-in text-to-speech, PDFs are parsed in the browser with pdf.js, and your
library is stored on-device in IndexedDB.

## Use it

**Easiest (phone or desktop):** open the published artifact at
https://claude.ai/code/artifact/9f31a866-c01b-4ea3-8dc7-a8c343578376
(sign in with your Claude account; it's private to you).

**Local:** from this folder run

```
python3 -m http.server 8642
```

then open http://localhost:8642 — or from your phone on the same Wi-Fi,
`http://<your-Mac's-IP>:8642`. On iPhone, Share → **Add to Home Screen** installs it
like an app (works offline afterward, thanks to the service worker).

**Deploy anywhere static** (GitHub Pages, Netlify, Vercel): upload this folder as-is.
Or upload just `dist/paper-reader.html` — it's the whole app in one file.

## Tips

- **More natural voices:** iPhone — Settings → Accessibility → Spoken Content → Voices →
  English → download a *Premium* or *Enhanced* voice (e.g. Ava Premium), then reopen the app.
  Android — Settings → General management → Text-to-speech → install Google voices.
- **Keep the screen on** while listening; phones stop web speech when the screen locks.
  The app requests a wake lock during playback to handle this for you.
- Every section it decided to skip is shown in the transcript with a **Read this** button,
  so you can bring back references, appendices, etc. per paper.
- Tap any sentence in the transcript to jump the voice there. The 📄 button shows the
  original PDF pages.
- Scanned (image-only) PDFs have no text layer and can't be read aloud.

## Project layout

| File | Purpose |
| --- | --- |
| `extract.js` | The heart: pdf.js text items → lines → paragraphs → classified sections (title, headings, references, footnotes…) → clean sentences for TTS. Runs in browser and Node. |
| `app.js` | Library (import/manage, IndexedDB), player (Web Speech engine, seek/±10 s/speed/voices), PDF page viewer. |
| `index.html`, `styles.css` | UI — light & dark themes. |
| `build.mjs` | `node build.mjs` → `dist/paper-reader.html`, the single-file build (pdf.js inlined, worker run on the main thread so it works under strict CSP). |
| `vendor/` | pdf.js 3.11.174 (`pdf.min.js`, `pdf.worker.min.js`). |
| `sw.js`, `manifest.webmanifest`, `icons/` | PWA bits: offline cache + Add-to-Home-Screen. |

## Testing

The extraction heuristics are regression-tested against real papers in Node
(`pdfjs-dist` + `extract.js`), and there's a Playwright end-to-end test that imports a
paper, plays, seeks, toggles sections, and checks resume — with a stubbed speech engine.
Both live in the session scratchpad; ask Claude to re-run or move them into the repo.
