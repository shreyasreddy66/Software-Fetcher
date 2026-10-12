"use strict";

// Load .env before anything reads process.env. Real env vars still win.
// This is how the daily Scheduled Task picks up SMTP/Nexus settings.
require("./env").loadEnv();

const logger = require("./logger");
const fetcher = require("./fetcher");
const emailer = require("./emailer");

let cron = null;
try {
  cron = require("node-cron");
} catch (_) {
  cron = null;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  return {
    once: args.includes("--once"),
    daemon: args.includes("--daemon"),
    status: args.includes("--status"),
    testEmail: args.includes("--test-email"),
    local: args.includes("--local"),
    serve: args.includes("--serve"),
    purge: args.includes("--purge"),
    dryRun: args.includes("--dry-run"),
    port: (() => {
      const i = args.indexOf("--port");
      if (i !== -1 && args[i + 1]) return parseInt(args[i + 1], 10);
      return process.env.PORT ? parseInt(process.env.PORT, 10) : null;
    })(),
    host: (() => {
      const i = args.indexOf("--host");
      if (i !== -1 && args[i + 1]) return args[i + 1];
      return process.env.HOST || null;
    })(),
  };
}

/**
 * Schedule the daily fetch via node-cron. Runs one cycle immediately, then on
 * the configured schedule. Exits the process on a fatal scheduling error.
 * Shared by --daemon and the combined serve+scheduler (container) mode.
 */
async function startScheduler(runInitialCycle = true) {
  const config = fetcher.loadConfig();
  const schedule = process.env.SCHEDULE || config.schedule || "0 9 * * *";

  logger.info(`Scheduler enabled. Daily schedule: "${schedule}"`);

  if (runInitialCycle) {
    await fetcher.runOnce();
  }

  if (!cron) {
    logger.error(
      "node-cron is not installed, cannot schedule. Run `npm install` first, " +
        "or use --once with an external scheduler."
    );
    process.exit(1);
  }

  if (!cron.validate(schedule)) {
    logger.error(`Invalid cron schedule "${schedule}". Exiting.`);
    process.exit(1);
  }

  cron.schedule(schedule, async () => {
    try {
      await fetcher.runOnce();
    } catch (err) {
      logger.error(`Scheduled run failed: ${err.message}`);
    }
  });

  // Second, INDEPENDENT cron job dedicated to Nexus retention cleanup. It runs
  // on its own cadence (env PURGE_SCHEDULE → config.purgeSchedule → 03:00 daily)
  // and only ever purges — it never fetches or downloads. An invalid purge
  // schedule is logged and SKIPPED without killing the fetch scheduler above or
  // exiting the process (unlike the fatal fetch-schedule path).
  const purgeSchedule =
    process.env.PURGE_SCHEDULE || config.purgeSchedule || "0 3 * * *";
  if (cron.validate(purgeSchedule)) {
    cron.schedule(purgeSchedule, async () => {
      try {
        await fetcher.purgeOnce();
      } catch (err) {
        logger.error(`Scheduled purge failed: ${err.message}`);
      }
    });
    logger.info(`Retention cleanup scheduled independently: "${purgeSchedule}".`);
  } else {
    logger.error(
      `Invalid purge schedule "${purgeSchedule}". Skipping the retention ` +
        "cleanup job; the fetch scheduler is unaffected."
    );
  }

  logger.info("Scheduler active. Process will keep running. Press Ctrl+C to stop.");
}

/**
 * Point email at the local SMTP catcher (scripts/local-mailbox.js) without
 * requiring any environment variables. Only fills values not already set, so
 * real env vars still take precedence.
 */
function applyLocalMailDefaults() {
  const set = (k, v) => {
    if (!process.env[k]) process.env[k] = v;
  };
  set("SMTP_HOST", "127.0.0.1");
  set("SMTP_PORT", process.env.MAILBOX_PORT || "1025");
  set("SMTP_SECURE", "false");
  set("ALERT_EMAIL_FROM", "Software Fetcher <fetcher@localhost>");
  set("ALERT_EMAIL_TO", "you@localhost");
  logger.info("Using local SMTP catcher defaults (127.0.0.1). Start it with: npm run mailbox");
}

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.local) {
    applyLocalMailDefaults();
  }

  // Send a single diagnostic email to verify SMTP settings, then exit.
  if (opts.testEmail) {
    const config = fetcher.loadConfig();
    const result = await emailer.sendTestEmail(config);
    process.exit(result.sent ? 0 : 1);
  }

  // Serve the UI + JSON API, and (with --daemon) also run the scheduler in the
  // same process. This combined mode is what the Docker container runs so a
  // single container gives you both the dashboard and the daily fetch.
  if (opts.serve) {
    const server = require("./server");
    const port = opts.port || 8787;
    // Default to 0.0.0.0 when a host is given (e.g. containers); else localhost.
    const host = opts.host || "127.0.0.1";
    server.serve(port, host);

    if (opts.daemon) {
      // Start the scheduler alongside the server. Don't block the server on the
      // initial cycle — kick it off in the background so the UI is up promptly.
      startScheduler(true).catch((err) => {
        logger.error(`Scheduler failed to start: ${err.message}`);
      });
    }
    return; // keep the event loop alive (server + optional cron)
  }

  // Status report only.
  if (opts.status) {
    fetcher.printStatus();
    return;
  }

  // Nexus retention/cleanup only (no fetching). Add --dry-run to preview.
  if (opts.purge) {
    const results = await fetcher.purgeOnce({ dryRun: opts.dryRun });
    const hadError = results.some((r) => !r.ok);
    process.exit(hadError ? 1 : 0);
  }

  // Daemon mode (no UI): run immediately, then schedule daily via cron.
  if (opts.daemon) {
    logger.info("Starting in daemon mode (scheduler only, no UI).");
    await startScheduler(true);
    return; // keep the event loop alive via the cron task
  }

  // Default / --once: single run, then exit. Ideal for Task Scheduler / cron.
  try {
    await fetcher.runOnce();
    process.exit(0);
  } catch (err) {
    logger.error(`Run failed: ${err.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  logger.error(`Fatal: ${err.message}`);
  process.exit(1);
});
