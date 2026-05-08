const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const os = require('os');

const PORT = 3000;
const OUTPUT_DIR = path.join(os.tmpdir(), 'bofbot_output');

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function buildFilter(text, style, fontSize, opacity) {
  const esc = text.replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/:/g,'\\:');
  const fs2 = fontSize || 64;
  const op = opacity != null ? opacity : 0.65;

  if (style === 'banner') {
    return `scale=1080:1920:force_original_aspect_ratio=decrease,` +
      `pad=1080:1920:(ow-iw)/2:(oh-ih)/2,` +
      `drawtext=text='${esc}':fontcolor=white:fontsize=${fs2}:` +
      `x=(w-text_w)/2:y=h-text_h-60:box=1:boxcolor=red@${op}:boxborderw=40`;
  } else if (style === 'fulltext') {
    return `scale=1080:1920:force_original_aspect_ratio=decrease,` +
      `pad=1080:1920:(ow-iw)/2:(oh-ih)/2,` +
      `drawtext=text='${esc}':fontcolor=white:fontsize=${fs2+16}:` +
      `x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@${op}:boxborderw=50`;
  } else {
    return `scale=1080:1920:force_original_aspect_ratio=decrease,` +
      `pad=1080:1920:(ow-iw)/2:(oh-ih)/2,` +
      `drawrect=x=0:y=0:w=iw:h=110:color=black@${op}:t=fill,` +
      `drawtext=text='${esc}':fontcolor=white:fontsize=${fs2-10}:` +
      `x=(w-text_w)/2:y=28`;
  }
}

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buffer, boundary) {
  const parts = [];
  const sep = Buffer.from('--' + boundary);
  let start = 0;
  while (start < buffer.length) {
    const sepIdx = buffer.indexOf(sep, start);
    if (sepIdx === -1) break;
    const afterSep = sepIdx + sep.length;
    if (buffer[afterSep] === 45 && buffer[afterSep+1] === 45) break;
    const headerEnd = buffer.indexOf('\r\n\r\n', afterSep);
    if (headerEnd === -1) { start = afterSep; continue; }
    const headerStr = buffer.slice(afterSep+2, headerEnd).toString();
    const nextSep = buffer.indexOf('\r\n' + sep.toString(), headerEnd+4);
    const bodyEnd = nextSep === -1 ? buffer.length : nextSep;
    parts.push({ headers: headerStr, body: buffer.slice(headerEnd+4, bodyEnd) });
    start = bodyEnd;
  }
  return parts;
}

function getHeader(headers, name) {
  for (const l of headers.split('\r\n')) {
    if (l.toLowerCase().startsWith(name.toLowerCase()+':')) return l.slice(name.length+1).trim();
  }
  return '';
}
function getFilename(d) { const m = d.match(/filename="([^"]+)"/); return m ? m[1] : null; }
function getFieldName(d) { const m = d.match(/name="([^"]+)"/); return m ? m[1] : null; }

const sseClients = [];
function sendSSE(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) { try { res.write(msg); } catch(e){} }
}

function runFFmpeg(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 1024*1024*200 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve();
    });
  });
}

const server = http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Serve frontend
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    return;
  }

  // SSE
  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write('data: {"type":"connected"}\n\n');
    sseClients.push(res);
    req.on('close', () => { const i = sseClients.indexOf(res); if (i !== -1) sseClients.splice(i,1); });
    return;
  }

  // Ping
  if (url.pathname === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, outputDir: OUTPUT_DIR }));
    return;
  }

  // Download exported file
  if (url.pathname.startsWith('/download/')) {
    const filename = decodeURIComponent(url.pathname.slice('/download/'.length));
    const filePath = path.join(OUTPUT_DIR, path.basename(filename));
    if (!fs.existsSync(filePath)) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${path.basename(filePath)}"`,
      'Content-Length': fs.statSync(filePath).size,
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  // Export
  if (url.pathname === '/export' && req.method === 'POST') {
    const ct = req.headers['content-type'] || '';
    const bm = ct.match(/boundary=(.+)/);
    if (!bm) { res.writeHead(400); res.end('No boundary'); return; }

    const body = await collectBody(req);
    const parts = parseMultipart(body, bm[1]);

    const files = [];
    let settings = {};
    for (const part of parts) {
      const disp = getHeader(part.headers, 'Content-Disposition');
      const fn = getFilename(disp);
      const field = getFieldName(disp);
      if (fn && field === 'videos') files.push({ name: fn, data: part.body });
      else if (field === 'settings') { try { settings = JSON.parse(part.body.toString()); } catch(e){} }
    }

    if (!files.length) { res.writeHead(400); res.end(JSON.stringify({ error: 'No videos' })); return; }

    const hooks = (settings.hooks || ['LIMITED STOCK']).filter(Boolean);
    const results = [];

    res.writeHead(200, { 'Content-Type': 'application/json' });

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const hook = hooks[i % hooks.length];
      const ext = path.extname(file.name) || '.mp4';
      const tmpInput = path.join(os.tmpdir(), `bofbot_in_${Date.now()}_${i}${ext}`);
      const outName = `bofbot_${path.basename(file.name, ext)}_${Date.now()}.mp4`;
      const outPath = path.join(OUTPUT_DIR, outName);

      sendSSE({ type: 'progress', index: i, total: files.length, name: file.name, status: 'processing' });

      try {
        fs.writeFileSync(tmpInput, file.data);
        const filter = buildFilter(hook, settings.style || 'banner', settings.fontSize || 64, settings.bgOpacity ?? 0.65);
        await runFFmpeg(`ffmpeg -i "${tmpInput}" -vf "${filter}" -c:a copy -y "${outPath}"`);
        fs.unlinkSync(tmpInput);
        // Return a download URL instead of local path
        results.push({ name: file.name, downloadUrl: `/download/${encodeURIComponent(outName)}`, outputName: outName, success: true });
        sendSSE({ type: 'progress', index: i+1, total: files.length, name: file.name, status: 'done' });
      } catch (err) {
        try { fs.unlinkSync(tmpInput); } catch(e){}
        results.push({ name: file.name, error: err.message, success: false });
        sendSSE({ type: 'progress', index: i+1, total: files.length, name: file.name, status: 'error' });
      }
    }

    sendSSE({ type: 'complete', results });
    res.end(JSON.stringify({ results }));
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ● BofBot running on port ' + PORT);
  console.log('  → Codespaces will open a browser tab automatically');
  console.log('  → Exported videos will have download links in the UI');
  console.log('');
});
