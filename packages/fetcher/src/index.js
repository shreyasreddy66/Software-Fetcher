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
      return i !== -1 && args[i + 1] ? parseInt(args[i + 1], 10) : null;
    })(),
  };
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

  // Web dashboard: start an HTTP server and keep running.
  if (opts.serve) {
    const server = require("./server");
    server.serve(opts.port || 8787);
    return; // keep the event loop alive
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

  // Daemon mode: run immediately, then schedule daily via cron.
  if (opts.daemon) {
    const config = fetcher.loadConfig();
    const schedule = config.schedule || "0 9 * * *";

    logger.info(`Starting in daemon mode. Daily schedule: "${schedule}"`);

    // Run an initial cycle at startup.
    await fetcher.runOnce();

    if (!cron) {
      logger.error(
        "node-cron is not installed, cannot schedule. Run `npm install` first, " +
          "or use --once with an external scheduler (Windows Task Scheduler)."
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

    logger.info("Scheduler active. Process will keep running. Press Ctrl+C to stop.");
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
