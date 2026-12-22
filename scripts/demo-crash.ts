// Crash demo (spec 16.7): kill a real worker in the middle of a publish, restart it,
// and show that the slot ends with exactly one successful post.
//
//   docker compose stop worker          # the demo runs its own workers
//   pnpm demo:crash                     # mock_x, all three crash points
//   pnpm demo:crash -- --adapter discord --points after_claim
//
// Needs the API, Postgres and Redis running. API_URL defaults to http://localhost:4000.
// The worker children inherit this environment, so DATABASE_URL and REDIS_URL must
// reach the same database and Redis as the API.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CRASH_POINTS = ['after_claim', 'after_mark', 'after_send'] as const;
type CrashPoint = (typeof CRASH_POINTS)[number];

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const args = process.argv.slice(2).filter((arg) => arg !== '--');
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const adapter = option('adapter') ?? 'mock_x';
const points = (option('points')?.split(',') ?? [...CRASH_POINTS]) as CrashPoint[];
if (points.some((point) => !CRASH_POINTS.includes(point))) {
  console.error(`--points must be a comma list of ${CRASH_POINTS.join(', ')}`);
  process.exit(1);
}

interface Attempt {
  attemptNo: number;
  status: string;
  adapterKey: string;
  errorCode: string | null;
  externalUrl: string | null;
  workerId: string;
}
interface SlotDetail {
  slot: { id: string; status: string; externalUrl: string | null; attemptCount: number };
  attempts: Attempt[];
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: { code: string; message: string } };
  if (!res.ok) {
    throw new Error(
      `${method} ${path} -> ${res.status} ${json.error?.code}: ${json.error?.message}`,
    );
  }
  return json;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The crash hook kills the first slot a worker touches, so nothing else may be due. */
async function refuseIfOtherWorkIsDue(): Promise<void> {
  const soon = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  const [scheduled, retrying, publishing] = await Promise.all([
    api<{ slots: unknown[] }>('GET', `/api/slots?status=scheduled&to=${encodeURIComponent(soon)}`),
    api<{ slots: unknown[] }>('GET', '/api/slots?status=retry_wait'),
    api<{ slots: unknown[] }>('GET', '/api/slots?status=publishing'),
  ]);
  const busy = scheduled.slots.length + retrying.slots.length + publishing.slots.length;
  if (busy > 0) {
    console.error(
      `${busy} other slot(s) are due or in flight. The demo worker would crash on them instead.\n` +
        'Cancel them (DELETE /api/slots/:id) or let them finish, then run the demo again.',
    );
    process.exit(1);
  }
}

async function scheduleOne(point: CrashPoint): Promise<string> {
  const stamp = new Date().toISOString();
  const sourceUrl = `https://example.com/blog/crash-demo-${Date.now()}`;
  const { post } = await api<{ post: { id: string } }>('POST', '/api/posts', {
    markdown: `# Crash demo ${point} ${stamp}\n\nA worker is killed in the middle of this publish.`,
    canonicalUrl: sourceUrl,
  });
  const { variant } = await api<{ variant: { id: string } }>(
    'POST',
    `/api/posts/${post.id}/variants`,
    {
      platform: 'x',
      body: `Crash demo (${point}): a killed worker must not post twice. ${sourceUrl} #backend`,
    },
  );
  await api('POST', `/api/variants/${variant.id}/approve`);
  const { slot } = await api<{ slot: { id: string } }>(
    'POST',
    `/api/variants/${variant.id}/schedule`,
    { scheduledAt: new Date(Date.now() + 3000).toISOString(), adapter },
  );
  return slot.id;
}

function startWorker(crashAt?: CrashPoint): ChildProcess {
  return spawn(
    join(repoRoot, 'node_modules/.bin/tsx'),
    [join(repoRoot, 'apps/worker/src/index.ts')],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {
        ...process.env,
        LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
        DOTENV_CONFIG_QUIET: 'true',
        PUBLISH_LEASE_SECONDS: '5',
        RECONCILE_INTERVAL_SECONDS: '2',
        ENABLE_CRASH_HOOKS: crashAt ? 'true' : 'false',
        CRASH_AT: crashAt ?? '',
      },
    },
  );
}

function exited(child: ChildProcess, timeoutMs: number): Promise<NodeJS.Signals | number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not exit in time')), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      // tsx re-raises the child's death as exit code 128 + 9.
      resolve(signal ?? (code === 137 ? 'SIGKILL' : code));
    });
  });
}

async function waitForSettled(slotId: string, timeoutMs: number): Promise<SlotDetail> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = await api<SlotDetail>('GET', `/api/slots/${slotId}`);
    if (['published', 'uncertain', 'failed'].includes(detail.slot.status)) return detail;
    if (Date.now() > deadline) throw new Error(`slot still '${detail.slot.status}'`);
    await sleep(1000);
  }
}

function printAttempts(attempts: Attempt[]): void {
  for (const a of [...attempts].sort((x, y) => x.attemptNo - y.attemptNo)) {
    console.log(
      `    attempt ${a.attemptNo}  ${a.status.padEnd(16)} ${a.adapterKey.padEnd(13)} ` +
        `${(a.errorCode ?? '').padEnd(15)} ${a.externalUrl ?? ''}`,
    );
  }
}

async function runPoint(point: CrashPoint): Promise<boolean> {
  console.log(`\n=== ${point} (${adapter}) ===`);
  const slotId = await scheduleOne(point);
  console.log(`  slot ${slotId} scheduled 3 s out`);

  const doomed = startWorker(point);
  const how = await exited(doomed, 60_000);
  const crashed = await api<SlotDetail>('GET', `/api/slots/${slotId}`);
  console.log(`  worker killed (${how}). Slot is '${crashed.slot.status}':`);
  printAttempts(crashed.attempts);

  console.log('  restarting worker (lease 5 s, reconciler every 2 s)...');
  const healthy = startWorker();
  try {
    const final = await waitForSettled(slotId, 60_000);
    // Give a duplicate the chance to appear, if there were going to be one.
    await sleep(4000);
    const settled = await api<SlotDetail>('GET', `/api/slots/${slotId}`);
    console.log(`  final slot status: '${settled.slot.status}'`);
    printAttempts(settled.attempts);

    const successes = settled.attempts.filter((a) => a.status === 'succeeded').length;
    const realAfterSend = !adapter.startsWith('mock_') && point !== 'after_claim';
    const ok = realAfterSend
      ? final.slot.status === 'uncertain' && successes === 0
      : settled.slot.status === 'published' && successes === 1;
    console.log(
      ok
        ? realAfterSend
          ? '  RESULT: uncertain, not re-sent; a person resolves it (POST /api/slots/:id/resolve)'
          : '  RESULT: exactly one successful post'
        : '  RESULT: UNEXPECTED',
    );
    return ok;
  } finally {
    healthy.kill('SIGTERM');
    await exited(healthy, 30_000).catch(() => healthy.kill('SIGKILL'));
  }
}

await api('GET', '/api/platforms').catch((error: Error) => {
  console.error(`API not reachable at ${apiUrl}: ${error.message}`);
  process.exit(1);
});
await refuseIfOtherWorkIsDue();

let allOk = true;
for (const point of points) {
  allOk = (await runPoint(point)) && allOk;
}
console.log(allOk ? '\nAll crash points recovered without a duplicate.' : '\nSome runs failed.');
process.exit(allOk ? 0 : 1);
