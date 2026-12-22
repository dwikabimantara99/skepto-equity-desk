// Entrypoint for the make.fun grader sandbox: copy the bind file to /output.
// No network, no secrets, deterministic.
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';

const candidates = ['./PREDICTED.json', '/bot/PREDICTED.json', 'bot/PREDICTED.json'];
const src = candidates.find(p => existsSync(p));
if (!src) throw new Error('PREDICTED.json not found');
mkdirSync('/output', { recursive: true });
copyFileSync(src, '/output/PREDICTED.json');
console.log('copied', src, '-> /output/PREDICTED.json');
