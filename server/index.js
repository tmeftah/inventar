import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCompress from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import { config } from './config.js';
import { db } from './db.js';
import { runBackup } from './backup.js';
import counterRoutes from './routes/counter.js';
import adminRoutes from './routes/admin.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = (...p) => path.join(root, 'node_modules', ...p);

const https =
  config.tlsCert && config.tlsKey
    ? { cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) }
    : null;

const app = Fastify({
  logger: { level: config.isProd ? 'info' : 'debug', transport: undefined },
  trustProxy: true, // behind Traefik: req.ip comes from X-Forwarded-For
  bodyLimit: 1024 * 1024,
  ...(https ? { https } : {}),
});

await app.register(fastifyCompress, { threshold: 1024, encodings: ['br', 'gzip'] });
await app.register(fastifyCookie);

// CSV uploads are sent as the raw file body.
app.addContentTypeParser(
  ['text/csv', 'application/octet-stream', 'application/vnd.ms-excel', 'text/plain'],
  { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 },
  (req, body, done) => done(null, body)
);

app.addHook('onSend', async (req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'same-origin');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  return payload;
});

app.setErrorHandler((err, req, reply) => {
  const status = err.statusCode && err.statusCode < 600 ? err.statusCode : 500;
  if (status >= 500) req.log.error(err);
  // Our own messages are already French; Fastify's built-in ones (codes FST_*) are replaced.
  const fastifyMsg = { 413: 'Fichier ou requête trop volumineux', 415: 'Type de contenu non pris en charge' };
  const message =
    status >= 500 ? 'Erreur du serveur' : String(err.code || '').startsWith('FST_') ? fastifyMsg[status] || 'Requête invalide' : err.message;
  reply.code(status).send({ error: message });
});

await app.register(counterRoutes);
await app.register(adminRoutes);

// ---- static files ----------------------------------------------------------
const noCache = (reply) => reply.header('Cache-Control', 'no-cache');
const longCache = (reply) => reply.header('Cache-Control', 'public, max-age=604800');

// zxing-wasm may be nested under barcode-detector when versions differ: use the one it ships with.
const zxingDir = [nm('barcode-detector', 'node_modules', 'zxing-wasm'), nm('zxing-wasm')].find((d) =>
  fs.existsSync(path.join(d, 'dist', 'reader', 'zxing_reader.wasm'))
);

await app.register(fastifyStatic, {
  root: path.join(root, 'public', 'app'),
  prefix: '/',
  setHeaders: noCache,
});
await app.register(fastifyStatic, {
  root: path.join(root, 'public', 'admin'),
  prefix: '/admin/',
  decorateReply: false,
  redirect: true,
  setHeaders: noCache,
});
await app.register(fastifyStatic, {
  root: nm('tabulator-tables', 'dist'),
  prefix: '/vendor/tabulator/',
  decorateReply: false,
  setHeaders: longCache,
});
await app.register(fastifyStatic, {
  root: nm('barcode-detector', 'dist', 'iife'),
  prefix: '/vendor/barcode/',
  decorateReply: false,
  setHeaders: longCache,
});
if (zxingDir) {
  await app.register(fastifyStatic, {
    root: path.join(zxingDir, 'dist', 'reader'),
    prefix: '/vendor/zxing/',
    decorateReply: false,
    setHeaders: longCache,
  });
}

// Development only: the local CA that signed the dev certificate. Installed once on a phone, it makes
// the certificate fully trusted, which Chrome requires before it runs the service worker (offline mode).
if (!config.isProd && https && config.tlsCa && fs.existsSync(config.tlsCa)) {
  app.get('/dev-ca.crt', (req, reply) =>
    reply
      .type('application/x-x509-ca-cert')
      .header('Content-Disposition', 'attachment; filename="inventar-dev-ca.crt"')
      .send(fs.readFileSync(config.tlsCa))
  );
}

// "/admin" without trailing slash would otherwise be looked up as a file of the phone app.
app.get('/admin', (req, reply) => reply.redirect('/admin/'));

app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Introuvable' });
  return reply.code(404).type('text/plain; charset=utf-8').send('Page introuvable');
});

// ---- start / stop -------------------------------------------------------------
const shutdown = async (signal) => {
  app.log.info(`${signal}: shutting down`);
  try {
    await app.close();
  } finally {
    db.close();
    process.exit(0);
  }
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Automatic backups (data/backups/auto-*.db). BACKUP_INTERVAL_HOURS=0 disables them.
const backupHours = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24);
if (backupHours > 0) {
  setInterval(() => {
    try {
      app.log.info(`backup written: ${runBackup('auto')}`);
    } catch (err) {
      app.log.error(err, 'automatic backup failed');
    }
  }, backupHours * 3600 * 1000).unref();
}

if (!config.adminPassword) app.log.warn('ADMIN_PASSWORD is not set: the admin login is disabled.');
await app.listen({ port: config.port, host: config.host });

// Print the addresses other devices can use (skipped in Docker, where they would be container IPs).
if (!config.isProd && config.host === '0.0.0.0' && !fs.existsSync('/.dockerenv')) {
  const scheme = https ? 'https' : 'http';
  const ips = Object.entries(os.networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth|virbr|lo)/.test(name))
    .flatMap(([, list]) => list)
    .filter((i) => i.family === 'IPv4' && !i.internal);
  for (const ip of ips) app.log.info(`reachable at ${scheme}://${ip.address}:${config.port}  (admin: /admin)`);
}
