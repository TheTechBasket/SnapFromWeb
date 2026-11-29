// Local benchmark target: a fixed, network-free page (~120 KB of DOM plus inline
// CSS and a small script) so results measure the browser/app architecture rather
// than internet latency. Served on port 80 because the API only allows 80/443.
import { createServer } from 'node:http';

const rows = Array.from(
  { length: 400 },
  (_, i) =>
    `<li class="row r${i % 7}"><span class="k">item ${i}</span><code>${(i * 2654435761) % 100000}</code></li>`,
).join('');

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Benchmark page</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#fff;color:#111}
  h1{font-size:28px;margin:0 0 16px}
  ul{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;list-style:none;padding:0;margin:0}
  .row{padding:6px 8px;border:1px solid #e5e7eb;border-radius:6px;font-size:12px}
  .r0{background:#f8fafc}.r1{background:#f1f5f9}.r2{background:#eff6ff}
  .r3{background:#f5f3ff}.r4{background:#fdf4ff}.r5{background:#fff7ed}.r6{background:#f0fdf4}
  code{color:#0f766e}
</style></head>
<body><h1>Benchmark page</h1><ul>${rows}</ul>
<script>document.querySelectorAll('.row').forEach((el,i)=>{el.dataset.i=i});</script>
</body></html>`;

createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
}).listen(80, '0.0.0.0', () => console.log('benchmark page on :80'));
