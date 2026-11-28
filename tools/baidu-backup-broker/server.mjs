import { createServer } from 'node:http';
import { createBroker, baiduProvider } from './broker.mjs';

const config = {
  clientId: process.env.SIDEX_BAIDU_CLIENT_ID,
  clientSecret: process.env.SIDEX_BAIDU_CLIENT_SECRET,
  redirectUri: process.env.SIDEX_BAIDU_REDIRECT_URI,
  encryptionKey: Buffer.from(process.env.SIDEX_BAIDU_BROKER_KEY ?? '', 'base64'),
};
const broker = createBroker(config, baiduProvider(config));
const base = '/v1/backup/oauth/';
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === base + 'callback') {
      await broker.callback(Object.fromEntries(url.searchParams));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('授权完成。请返回 SideX 编辑器。');
      return;
    }
    const operation = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : '';
    if (req.method !== 'POST' || !['start', 'poll', 'refresh'].includes(operation)) return reply(404, { error: 'not_found' });
    if (!String(req.headers['content-type']).startsWith('application/json')) return reply(415, { error: 'unsupported_media_type' });
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) { req.destroy(); return; }
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    reply(200, await broker[operation](payload));
  } catch {
    // Do not log callback query parameters, authorization codes, or grants.
    reply(400, { error: 'oauth_request_rejected' });
  }
});
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
// Expose only through a trusted HTTPS reverse proxy with request rate limits.
server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1');
