import {
  and,
  eq,
} from 'drizzle-orm'
import {
  createDatabase,
  dataConnectionSchedules,
  dataConnections,
} from '@karcher-commerce-hub/database'
import {
  app,
  initializeCommerceHubRuntime,
  validateCommerceHubRuntimeConfiguration,
  runDailyMaintenance,
  runInventoryRefreshResumeScheduler,
  runMinuteScheduler,
  runScheduledArukeresoSourceFeedRefresh,
} from './index.js'
import {
  getSourceFeedUtcCronPatterns,
  isDenoCronEnabled,
} from './arukereso-source-feed.js'
import {
  setNotifyKvStore,
  openDenoNotifyKv,
} from './allegro-notify.js'
import {
  installGlobalErrorDiagnostics,
  logDiagnostic,
  logDiagnosticError,
} from './inventory-resume-diagnostics.js'
import {
  shouldUseFallbackDailyScheduler,
} from './deno-scheduler.js'

// Log-only listeners: no preventDefault, so termination semantics stay
// unchanged, but a silent isolate failure now leaves a structured line.
installGlobalErrorDiagnostics()

/*
 * Budapest nyári (CEST, UTC+2) és téli (CET, UTC+1) óráeltolása.
 *
 * A Deno Deploy a cron-szabályokat UTC-ben értékeli (a timezone opciót
 * figyelmen kívül hagyja), ezért minden beállított helyi időpontra két
 * cron fut: a nyári és a téli eltolással számolt UTC időpontban. A kettő
 * közül a pontos időt az adatbázis due-ellenőrzése (nextRunAt a beállított
 * timeZone szerint számítva) dönti el; a másik felébresztés nem csinál
 * semmit. Az időpont-változtatás a következő deploy után él.
 */
const BUDAPEST_UTC_OFFSET_HOURS = [1, 2]

function isCronEnabled() {
  return isDenoCronEnabled()
}

async function runCronJob(
  name: string,
  job: () => Promise<void>,
) {
  if (!isCronEnabled()) {
    console.log(
      `Skipping ${name}: Deno cron is disabled`,
    )
    return
  }

  // Diagnostics only: errors are logged with their phase and rethrown
  // unchanged, so Deno still records the cron execution as failed.
  const startedAt = Date.now()
  let phase = 'runtime-initialization'
  logDiagnostic('cron', 'start', { cron: name })

  try {
    await initializeCommerceHubRuntime()
    phase = 'job'
    logDiagnostic('cron', 'info', { cron: name, checkpoint: 'runtime-initialized' })
    await job()
  } catch (error) {
    logDiagnosticError('cron', error, {
      cron: name,
      failedPhase: phase,
      durationMs: Date.now() - startedAt,
    })
    throw error
  }

  logDiagnostic('cron', 'end', {
    cron: name,
    durationMs: Date.now() - startedAt,
  })
}

function dailyTimesToCronPatterns(
  dailyTimesJson: string,
): string[] {
  let dailyTimes: string[] = []

  try {
    const parsed = JSON.parse(
      dailyTimesJson,
    )

    if (Array.isArray(parsed)) {
      dailyTimes = parsed.filter(
        (value): value is string =>
          typeof value === 'string',
      )
    }
  } catch {
    dailyTimes = []
  }

  const patterns = new Set<string>()

  for (const time of dailyTimes) {
    const match =
      /^(\d{1,2}):(\d{2})$/.exec(
        time.trim(),
      )

    if (!match) {
      continue
    }

    const hour = Number(match[1])
    const minute = Number(match[2])

    if (hour > 23 || minute > 59) {
      continue
    }

    for (const offset of BUDAPEST_UTC_OFFSET_HOURS) {
      const utcHour =
        ((hour - offset) % 24 + 24) %
        24

      patterns.add(
        `${minute} ${utcHour} * * *`,
      )
    }
  }

  return [...patterns]
}

function registerDailySchedulerCron(
  pattern: string,
) {
  Deno.cron(
    `commerce-hub-daily-scheduler-${pattern.replace(/[^0-9]/g, '')}`,
    pattern,
    () => runCronJob(
      `daily scheduler (${pattern})`,
      runMinuteScheduler,
    ),
  )
}

function registerFallbackDailyScheduler() {
  for (const pattern of dailyTimesToCronPatterns('["15:40"]')) {
    registerDailySchedulerCron(pattern)
  }
}

async function registerDataConnectionSchedulerCrons() {
  const databaseUrl =
    process.env.DATABASE_URL

  if (!databaseUrl) {
    console.error(
      'Registering fallback daily scheduler crons: data connection schedules unavailable',
    )

    registerFallbackDailyScheduler()
    return
  }

  try {
    const db =
      createDatabase(databaseUrl)

    const schedules =
      await db
        .select({
          dailyTimesJson:
            dataConnectionSchedules
              .dailyTimesJson,
        })
        .from(
          dataConnectionSchedules,
        )
        .innerJoin(
          dataConnections,
          eq(
            dataConnectionSchedules.connectionId,
            dataConnections.id,
          ),
        )
        .where(
          and(
            eq(
              dataConnections.purpose,
              'INVENTORY',
            ),
            eq(
              dataConnectionSchedules.enabled,
              true,
            ),
          ),
        )

    const patterns =
      new Set<string>()

    for (const schedule of schedules) {
      for (const pattern of dailyTimesToCronPatterns(
        schedule.dailyTimesJson,
      )) {
        patterns.add(pattern)
      }
    }

    if (patterns.size === 0) {
      console.error(
        'Registering fallback daily scheduler crons: data connection schedules unavailable',
      )

      registerFallbackDailyScheduler()
      return
    }

    for (const pattern of patterns) {
      registerDailySchedulerCron(
        pattern,
      )
    }
  } catch (error) {
    console.error(
      'Failed to read data connection schedules:',
      error,
    )

    console.error(
      'Registering fallback daily scheduler crons: data connection schedules unavailable',
    )

    registerFallbackDailyScheduler()
  }
}

// Keep top-level registration awaited: schedules remain database-authoritative.
// This SELECT still wakes Neon on a cold start; static scheduling requires an
// explicit, deployment-managed schedule source before it can safely replace it.
if (
  shouldUseFallbackDailyScheduler(
    process.env.COMMERCE_HUB_DATA_CONNECTION_SCHEDULES_ENABLED,
  )
) {
  console.info(
    'Data connection schedules explicitly disabled; using fallback daily scheduler',
  )
  registerFallbackDailyScheduler()
} else {
  await registerDataConnectionSchedulerCrons()
}

// Deno Deploy discovers Deno.cron jobs only when they are
// registered at module top level, so this loop is intentionally
// unconditional: the jobs always appear in the Cron dashboard.
// Feature gating lives inside the handler instead — runCronJob
// checks COMMERCE_HUB_DENO_CRON_ENABLED and
// runScheduledArukeresoSourceFeedRefresh checks
// ARUKERESO_SOURCE_FEED_SCHEDULE_ENABLED before doing any work.
for (const pattern of getSourceFeedUtcCronPatterns()) {
  Deno.cron(
    `commerce-hub-arukereso-source-${pattern.replace(/[^0-9]/g, '')}`,
    pattern,
    () =>
      runCronJob(
        `Arukereso source feed refresh (${pattern})`,
        runScheduledArukeresoSourceFeedRefresh,
      ),
  )
}

Deno.cron(
  'commerce-hub-daily-maintenance',
  '0 2 * * *',
  () => runCronJob(
    'daily maintenance',
    runDailyMaintenance,
  ),
)

/*
 * Self-resume for the sliced manual inventory refresh.
 *
 * Deliberately coarse. The repo removed the former per-minute cron
 * because it kept Neon compute awake 24/7; a 15-minute wake-up is enough
 * to continue an orphaned run and still lets the database suspend
 * between ticks. Override with COMMERCE_HUB_INVENTORY_RESUME_CRON, or
 * set it to "off" to disable this cron (the Node timer is unaffected).
 */
const inventoryResumeCron =
  (process.env.COMMERCE_HUB_INVENTORY_RESUME_CRON ?? '*/15 * * * *').trim()

if (
  inventoryResumeCron.length > 0 &&
  !['off', 'false', 'disabled'].includes(inventoryResumeCron.toLowerCase())
) {
  Deno.cron(
    'commerce-hub-inventory-resume',
    inventoryResumeCron,
    () => runCronJob(
      'inventory refresh resume',
      runInventoryRefreshResumeScheduler,
    ),
  )
}

// Allegro -> email notification bridge (pull/ack): NO
// Deno cron. A scheduled Apps Script client PULLs at most
// one pending email per request and ACKs after Gmail send,
// so Deno never pushes outward (the old Deno -> Web App
// relay got HTTP 401 from Workspace domain policy).
// ALLEGRO_NOTIFY_ENABLED remains the feature flag for the
// pull/ack endpoints. Expected cron total: 7 (2 daily
// scheduler + 3 Arukereso source + 1 maintenance + 1 inventory
// resume).
setNotifyKvStore(await openDenoNotifyKv())

// Fail closed on invalid production configuration without primary-session I/O.
// Authenticated primary Allegro routes and cron jobs await session initialization.
validateCommerceHubRuntimeConfiguration()

Deno.serve(app.fetch)
