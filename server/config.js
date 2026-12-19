import path from 'node:path';

const env = process.env;

export const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  port: Number(env.PORT || 3000),
  host: env.HOST || '0.0.0.0',
  dataDir: path.resolve(env.DATA_DIR || './data'),
  get dbPath() {
    return path.join(this.dataDir, 'inventar.db');
  },
  get backupDir() {
    return path.join(this.dataDir, 'backups');
  },
  adminPassword: env.ADMIN_PASSWORD || '',
  // Only used to seed the counter PIN on first start; afterwards it is changed in the admin UI.
  counterPin: env.COUNTER_PIN || '',
  secret: env.SECRET || '',
  // Optional HTTPS for development, so phones on the LAN can use the camera.
  tlsCert: env.TLS_CERT || '',
  tlsKey: env.TLS_KEY || '',
  // Dev CA certificate, offered at /dev-ca.crt so phones can trust the dev server (needed for offline mode).
  tlsCa: env.TLS_CA || '',
  maxUploadMb: Number(env.MAX_UPLOAD_MB || 50),
};
