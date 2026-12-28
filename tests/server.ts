// Serves the finished Vercel build on this machine, so tests check what is really deployed.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const output = join(import.meta.dirname, '../.vercel/output');
const { handler } = JSON.parse(await readFile(join(output, 'functions/_render.func/.vc-config.json'), 'utf8'));
const { default: app } = await import(join(output, 'functions/_render.func', handler));
const types: Record<string, string> = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

createServer(async (req, res) => {
  const path = normalize(new URL(req.url!, 'http://x').pathname);
  try {
    const file = await readFile(join(output, 'static', path));
    res.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream');
    return res.end(file);
  } catch {}
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = new Headers(req.headers as Record<string, string>);
  headers.set('host', req.headers.host!);
  headers.set('x-forwarded-for', req.socket.remoteAddress!);
  const response: Response = await app.fetch(
    new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: 'manual',
    }),
  );
  res.statusCode = response.status;
  for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
  res.setHeader('Set-Cookie', response.headers.getSetCookie());
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(Number(process.env.PORT), '127.0.0.1', () => process.send?.('ready'));
