// Copies PREDICTED.json to the output dir for the make.fun harness.
import { copyFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const candidates = [join(botDir, 'PREDICTED.json'), '/bot/PREDICTED.json', './PREDICTED.json'];
const src = candidates.find(p => existsSync(p));
if (!src) {
  console.error('PREDICTED.json not found in', candidates.join(', '));
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const dest = join(outDir, 'PREDICTED.json');
copyFileSync(src, dest);
chmodSync(dest, 0o644);
console.log('copied', src, '->', dest);
