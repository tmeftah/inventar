// Usage: node scripts/backup.js   (inside the container: make backup)
import { runBackup } from '../server/backup.js';

const file = runBackup('manual', Number(process.env.BACKUP_KEEP || 50));
console.log(`Backup written: ${file}`);
