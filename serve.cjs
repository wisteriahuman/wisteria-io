// dist/ を配る静的サーバー。本番は既定値のまま、staging は環境変数で配る場所と検索よけを切り替える（ADR-015）
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const CANONICAL_ORIGIN = 'https://wisteria-io.com';
const DISALLOW_ALL = 'User-agent: *\nDisallow: /\n';

// 動画のシークでブラウザが指定する単一範囲だけを扱う。複数範囲などは通常の全体応答に戻す。
function sendVideo(req, res, file, size) {
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', MIME['.mp4']);
  const range = req.method === 'GET' && !req.headers['if-range'] && /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range);
  let start = 0;
  let end = size - 1;
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD' || !size) return res.end();
  pipeline(fs.createReadStream(file, { start, end }), res, () => {});
}

function createServer({ dist, noindex }) {
  const root = path.resolve(dist);
  const send = (res, status, type, body) => {
    const headers = { 'Content-Type': type };
    if (noindex) headers['X-Robots-Tag'] = 'noindex, nofollow';
    res.writeHead(status, headers);
    res.end(body);
  };
  const typeOf = (file) => MIME[path.extname(file)] || 'application/octet-stream';

  return http.createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(req.url.split('?')[0]);
    } catch {
      send(res, 400, 'text/plain', 'Bad Request');
      return;
    }
    // ヌル文字があると fs が例外を投げてプロセスごと落ちるので、先に断る
    if (urlPath.includes('\0')) {
      send(res, 400, 'text/plain', 'Bad Request');
      return;
    }
    if (noindex && urlPath === '/robots.txt') {
      send(res, 200, 'text/plain', DISALLOW_ALL);
      return;
    }
    // 転送先は固定の origin とエンコードしたパスから作る。Host を転送先へ流用しない。
    const requestedPath = urlPath;
    const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const sendFile = (file, respond) => {
      const isHtml = path.extname(file) === '.html';
      let canonicalPath = requestedPath;
      if (isHtml && path.basename(file) !== '404.html') {
        canonicalPath = requestedPath.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
        canonicalPath = `/${canonicalPath.replace(/^\/+|\/+$/g, '')}/`.replace(/^\/\//, '/');
        canonicalPath = canonicalPath.replace(/\/{2,}/g, '/');
      }
      const host = req.headers.host?.toLowerCase();
      const publicHost = host === 'wisteria-io.com' || host === 'www.wisteria-io.com';
      // Tunnel の手前は HTTP なので、ソケットから公開 URL のスキームを推測しない。
      const wrongOrigin =
        !noindex && publicHost && (host === 'www.wisteria-io.com' || req.headers['x-forwarded-proto'] === 'http');
      if (canonicalPath !== requestedPath || wrongOrigin) {
        const encodedPath = canonicalPath.split('/').map(encodeURIComponent).join('/');
        const location = `${wrongOrigin ? CANONICAL_ORIGIN : ''}${encodedPath}${query}`;
        const headers = { Location: location };
        if (noindex) headers['X-Robots-Tag'] = 'noindex, nofollow';
        res.writeHead(301, headers);
        res.end();
        return;
      }
      respond();
    };
    if (urlPath.endsWith('/')) urlPath += 'index.html';
    if (!path.extname(urlPath)) urlPath += '/index.html';

    // root と同じ文字で始まる隣のディレクトリに出られないよう、区切り文字まで含めて比べる
    const inside = (file) => file.startsWith(root + path.sep);
    const notFound = () =>
      fs.readFile(path.join(root, '404.html'), (_, d404) => {
        send(res, 404, 'text/html', d404 || 'Not Found');
      });

    const filePath = path.join(root, urlPath);
    if (!inside(filePath)) {
      send(res, 403, 'text/plain', 'Forbidden');
      return;
    }

    if (typeOf(filePath) === 'video/mp4') {
      fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) return notFound();
        sendFile(filePath, () => {
          if (noindex) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
          sendVideo(req, res, filePath, stat.size);
        });
      });
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (!err) {
        sendFile(filePath, () => send(res, 200, typeOf(filePath), data));
        return;
      }
      // /about/index.html が無ければ /about.html を探す。/ のときは <root>.html になり外に出るので探さない
      const alt = filePath.replace(/\/index\.html$/, '.html');
      if (!inside(alt)) {
        notFound();
        return;
      }
      fs.readFile(alt, (err2, data2) => {
        if (!err2) {
          sendFile(alt, () => send(res, 200, typeOf(alt), data2));
          return;
        }
        notFound();
      });
    });
  });
}

module.exports = { createServer };

if (require.main === module) {
  const dist = process.env.DIST || '/Users/wisteria/portfolio-dist';
  const port = Number(process.env.PORT || 4321);
  const noindex = process.env.NOINDEX === '1';
  createServer({ dist, noindex }).listen(port, '0.0.0.0', () =>
    console.log(`Serving ${dist} on :${port}${noindex ? ' (noindex)' : ''}`),
  );
}
