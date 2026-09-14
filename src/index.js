"use strict";

const logger = require("./logger");
const fetcher = require("./fetcher");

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
  };
}

async function main() {
  const opts = parseArgs(process.argv);

  // Status report only.
  if (opts.status) {
    fetcher.printStatus();
    return;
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
