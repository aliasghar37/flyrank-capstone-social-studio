// Runs the publish processor on one slot right away, bypassing the queue.
// Usage: pnpm --filter @studio/worker publish:now <slotId> [times]
// With times > 1 the calls run concurrently, to show that a repeated publish posts once.
import { pool } from '../db/pool.js';
import { processor } from '../processors/setup.js';

const [slotId, timesArg = '1'] = process.argv.slice(2);
const times = Number(timesArg);

if (!slotId || !Number.isInteger(times) || times < 1 || times > 20) {
  console.error('Usage: publish:now <slotId> [times 1-20]');
  process.exit(1);
}

const outcomes = await Promise.all(
  Array.from({ length: times }, () => processor.publishSlot(slotId)),
);
console.log(JSON.stringify({ slotId, calls: times, outcomes }));
await pool.end();
process.exit(0);
