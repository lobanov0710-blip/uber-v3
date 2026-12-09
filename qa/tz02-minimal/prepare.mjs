import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const BASE_SHA256 = '086b24e48f08a2eb771adfa8cd146310febac8e71f5d1237039f3ba5276c701b';
export const ADDITION_SHA256 = '78bd79812db7570b3309639f02dd2e9cf68e62454c6080793407db8d02d2f2d1';
export const OUTPUT_SHA256 = 'e6024ceeda4010ddc2ab6d96e2fca3e767f2aef5b324f1426d9a23639dd930dc';
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const marker = '// src/index.js\r\n';
export const gate = '    if (phoneTest) {\r\n      const denied = ownerPhoneRequestPolicy(req);';
export const hook = '      const tz02 = tz02ReadOnly(req, env);\r\n      if (tz02) return finish(await tz02);\r\n';
export const sourceMap = '//# sourceMappingURL=index.js.map\r\n';

export function patchBytes(input) {
  if (digest(input) !== BASE_SHA256) throw new Error('Unrecognized input bundle; refusing to patch');
  const source = input.toString('utf8');
  const addition = readFileSync(new URL('./read-only.inc.js', import.meta.url), 'utf8');
  if (digest(addition) !== ADDITION_SHA256) throw new Error('Unrecognized read-only addition');
  if (addition.includes('\t') || addition.includes('\r') || !addition.endsWith('\n')) {
    throw new Error('Unexpected addition formatting');
  }
  for (const anchor of [marker, gate, sourceMap]) {
    if (source.split(anchor).length !== 2) throw new Error('Ambiguous or missing patch anchor');
  }
  if (!source.endsWith(sourceMap) || source.includes('tz02ReadOnly')) throw new Error('Unexpected bundle structure');
  const inserted = addition.replaceAll('\n', '\r\n');
  const output = source.replace(marker, inserted + marker)
    .replace(gate, '    if (phoneTest) {\r\n' + hook + '      const denied = ownerPhoneRequestPolicy(req);')
    .slice(0, -sourceMap.length);
  const restored = output.replace(inserted, '').replace(hook, '') + sourceMap;
  if (!Buffer.from(restored).equals(input)) throw new Error('Original bytes were not preserved');
  if (digest(output) !== OUTPUT_SHA256) throw new Error('Unexpected generated bundle');
  return Buffer.from(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath || process.argv.length !== 4) {
    throw new Error('Usage: node prepare.mjs ORIGINAL_BUNDLE OUTPUT.mjs');
  }
  const output = patchBytes(readFileSync(inputPath));
  writeFileSync(outputPath, output, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ inputSha256: BASE_SHA256, outputSha256: digest(output), outputBytes: output.length }));
}
