import fs from 'node:fs';
import path from 'node:path';
import { backupTo } from './db.js';
import { config } from './config.js';

/** Write data/backups/<prefix>-YYYYMMDD-HHMM.db and keep only the newest `keep` automatic backups. */
export function runBackup(prefix = 'inventar', keep = Number(process.env.BACKUP_KEEP || 30)) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const file = backupTo(path.join(config.backupDir, `${prefix}-${stamp}.db`));
  const mine = fs
    .readdirSync(config.backupDir)
    .filter((f) => f.startsWith(prefix + '-') && f.endsWith('.db'))
    .sort();
  for (const f of mine.slice(0, Math.max(0, mine.length - keep))) fs.unlinkSync(path.join(config.backupDir, f));
  return file;
}
