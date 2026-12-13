// Local installs only. Delegate path validation, grouping and conflict handling to Settings.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { importSkill } from './vendor/skills/lib/core.js';

try {
  const { values, positionals } = parseArgs({
    options: { group: { type: 'string' }, 'dry-run': { type: 'boolean' } },
    allowPositionals: true,
  });
  if (positionals.length !== 1 || !positionals[0].trim()) {
    throw new Error('Usage: node install-skill.js [--dry-run] [--group NAME] <local directory or .md file>');
  }
  const result = await importSkill(resolve(positionals[0]), undefined, {
    batch: values.group, dryRun: values['dry-run'], conflict: 'skip',
  });
  if (result.ok === false || result.failed?.length) {
    console.error(JSON.stringify(result));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.message, code: error.code }));
  process.exitCode = 1;
}
