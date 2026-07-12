/* Builds dist/paper-reader.html — a single self-contained file (pdf.js inlined)
   suitable for publishing as a Claude Artifact or hosting anywhere as one file.
   Run: node build.mjs */
import { readFileSync, writeFileSync, mkdirSync } from 'fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
// inside inline <script>, a literal "</script" would end the tag early
const js = (src) => src.replace(/<\/script/gi, '<\\/script');

const html = read('./index.html');
const body = html.split('<!-- build:app-start -->')[1].split('<!-- build:app-end -->')[0];

const out = `<meta charset="utf-8">
<title>Paper Reader</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>
${read('./styles.css')}
</style>
${body}
<script>
${js(read('./vendor/pdf.min.js'))}
</script>
<script>
/* pdf.worker inlined on the main thread — pdf.js detects window.pdfjsWorker
   and skips spawning a real Worker (required under the artifact CSP). */
${js(read('./vendor/pdf.worker.min.js'))}
</script>
<script>
${js(read('./extract.js'))}
</script>
<script>
${js(read('./app.js'))}
</script>
`;

mkdirSync(new URL('./dist', import.meta.url), { recursive: true });
writeFileSync(new URL('./dist/paper-reader.html', import.meta.url), out);
console.log('dist/paper-reader.html', out.length, 'bytes');
