import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const source = 'https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip';
const expectedDigest = 'c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f';
const destination = resolve(process.env.DATASET_DIR ?? 'twiggy_genie_v1');
const files = ['restaurants.json', 'dishes.json', 'intents.json'];
const existing = await Promise.allSettled(files.map((filename) => access(join(destination, filename))));
if (existing.every((file) => file.status === 'fulfilled')) {
  console.log('Dataset ready in ' + destination);
} else {
  const temp = await mkdtemp(join(tmpdir(), 'twiggy-dataset-'));
  try {
    const response = await fetch(source, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('Dataset download failed with HTTP ' + response.status);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== expectedDigest) {
      throw new Error('Dataset archive does not match the expected release.');
    }
    const filename = join(temp, 'dataset.zip');
    await writeFile(filename, archive);
    execFileSync('unzip', ['-q', filename, '-d', temp]);
    await cp(join(temp, 'twiggy_genie_v1'), destination, { recursive: true, force: false });
    console.log('Dataset saved in ' + destination);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
