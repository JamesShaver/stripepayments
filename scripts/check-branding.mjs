// Checks a branding file before it is uploaded: npm run check-branding -- branding.json
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseBranding } from '../src/branding.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run check-branding -- <file.json>');
  process.exit(1);
}
const raw = readFileSync(file, 'utf8');
const { branding, problems } = parseBranding(raw);

async function hashOf(url, algorithm = 'sha384') {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return `${algorithm}-${createHash(algorithm).update(Buffer.from(await response.arrayBuffer())).digest('base64')}`;
}

// Hashes that are set must match, or browsers will refuse the stylesheet.
for (const { cssSrc, integrity } of branding.fonts) {
  if (!integrity) continue;
  try {
    const actual = await hashOf(cssSrc, integrity.split('-')[0]);
    if (actual !== integrity) problems.push(`${cssSrc}: "integrity" does not match, the file has ${actual}`);
  } catch (err) {
    problems.push(`${cssSrc}: could not be downloaded (${err.message})`);
  }
}

for (const problem of problems) {
  console.error(`- ${problem}`);
  const index = problem.match(/^fonts\[(\d+)\]: .*"integrity" hash$/)?.[1];
  if (index === undefined) continue;
  const { cssSrc } = JSON.parse(raw).fonts[index];
  try {
    console.error(`  If you trust ${cssSrc}, add: "integrity": "${await hashOf(cssSrc)}"`);
  } catch (err) {
    console.error(`  ${cssSrc} could not be downloaded (${err.message})`);
  }
}
console.log(problems.length ? `${problems.length} problem(s) found.` : 'Branding is valid.');
process.exitCode = problems.length ? 1 : 0;
