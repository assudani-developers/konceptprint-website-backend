// Resets PostgreSQL website database to clean initial seed data: npm run seed
import { loadDb, resetWithSeed, close } from '../lib/db.js';
import { buildSeed } from './seed.js';

await loadDb();
await resetWithSeed(buildSeed());
await close();
console.log('Database reset to clean initial seed.');
process.exit(0);
