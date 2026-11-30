"use strict";

const fs = require("fs");
const path = require("path");
const logger = require("./logger");

let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch (_) {
  nodemailer = null;
}

const REPORT_DIR = path.join(__dirname, "..", "logs");

/**
 * SMTP configuration is read from environment variables so no secrets live in
 * the repo:
 *   SMTP_HOST         e.g. smtp.example.com   (required to actually send)
 *   SMTP_PORT         default 587
 *   SMTP_SECURE       "true" for implicit TLS (port 465); default false
 *   SMTP_USER         optional (many internal relays are unauthenticated)
 *   SMTP_PASS         optional
 *   ALERT_EMAIL_FROM  e.g. "Software Fetcher <fetcher@example.com>"
 *   ALERT_EMAIL_TO    comma-separated recipient list
 * Config may also provide an `email` block; env vars take precedence.
 */
function resolveSmtp(config) {
  const email = (config && config.email) || {};
  const from =
    process.env.ALERT_EMAIL_FROM || email.from || "software-fetcher@localhost";
  return {
    host: process.env.SMTP_HOST || email.host || "",
    port: parseInt(process.env.SMTP_PORT || email.port || "587", 10),
    secure: String(process.env.SMTP_SECURE || email.secure || "false") === "true",
    user: process.env.SMTP_USER || email.user || "",
    pass: process.env.SMTP_PASS || email.pass || "",
    from,
    to: process.env.ALERT_EMAIL_TO || email.to || "",
    subjectPrefix: (email && email.subjectPrefix) || "[Software Fetcher]",
  };
}

function fmtDownloaded(items) {
  if (items.length === 0) return "<p>No new installers were downloaded.</p>";
  const rows = items
    .map((it) => {
      const links = (it.deliveries || [])
        .filter((d) => d.ok && d.link)
        .map((d) => `<a href="${d.link}">${d.type}</a>`)
        .join(" &middot; ");
      const failed = (it.deliveries || [])
        .filter((d) => !d.ok)
        .map((d) => `${d.type} (failed: ${d.error})`)
        .join("; ");
      return (
        `<tr><td>${it.name}</td><td>${it.version}</td>` +
        `<td>${links || "-"}${failed ? ` <span style="color:#b00">${failed}</span>` : ""}</td></tr>`
      );
    })
    .join("");
  return (
    `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse">` +
    `<tr><th align="left">Software</th><th align="left">Version</th><th align="left">Location</th></tr>` +
    rows +
    `</table>`
  );
}

function fmtAvailable(items) {
  if (items.length === 0) return "";
  const rows = items
    .map(
      (it) =>
        `<li><b>${it.name} ${it.version}</b> is available` +
        (it.previousVersion ? ` (was ${it.previousVersion})` : "") +
        ` — you need to go download/install this yourself.` +
        (it.link ? ` <a href="${it.link}">Download</a>` : "") +
        (it.note ? `<br><span style="color:#555">${it.note}</span>` : "") +
        `</li>`
    )
    .join("");
  return `<h3>Update available — manual action required</h3><ul>${rows}</ul>`;
}

function buildHtml(report) {
  const when = new Date(report.startedAt).toLocaleString();
  return (
    `<h2>Software Fetcher — run summary</h2>` +
    `<p>Run at ${when}. Destinations: ${report.destinations || "folder"}.</p>` +
    (report.downloadsDisabled
      ? `<p><b>Software downloads were disabled for this run; versions were checked only.</b></p>`
      : "") +
    `<h3>Downloaded (${report.downloaded.length})</h3>` +
    fmtDownloaded(report.downloaded) +
    fmtAvailable(report.available) +
    (report.errors.length
      ? `<h3>Errors (${report.errors.length})</h3><ul>` +
        report.errors.map((e) => `<li>${e}</li>`).join("") +
        `</ul>`
      : "") +
    `<p style="color:#888;font-size:12px">Up-to-date (no change): ${report.upToDate.length} item(s).</p>`
  );
}

function buildText(report) {
  const lines = [];
  lines.push("Software Fetcher — run summary");
  lines.push(`Run at ${new Date(report.startedAt).toLocaleString()}`);
  lines.push(`Destinations: ${report.destinations || "folder"}`);
  lines.push("");
  if (report.downloadsDisabled) {
    lines.push("Software downloads were disabled for this run; versions were checked only.");
  }
  lines.push(`Downloaded (${report.downloaded.length}):`);
  for (const it of report.downloaded) {
    const locs = (it.deliveries || [])
      .map((d) => (d.ok ? `${d.type}: ${d.location}` : `${d.type}: FAILED ${d.error}`))
      .join(" | ");
    lines.push(`  - ${it.name} ${it.version}  [${locs}]`);
  }
  if (report.available.length) {
    lines.push("");
    lines.push("Update available — manual action required:");
    for (const it of report.available) {
      lines.push(
        `  - ${it.name} ${it.version} available` +
          (it.previousVersion ? ` (was ${it.previousVersion})` : "") +
          " — go download/install yourself." +
          (it.link ? `\n      Download: ${it.link}` : "") +
          (it.note ? `\n      ${it.note}` : "")
      );
    }
  }
  if (report.errors.length) {
    lines.push("");
    lines.push(`Errors (${report.errors.length}):`);
    report.errors.forEach((e) => lines.push(`  - ${e}`));
  }
  lines.push("");
  lines.push(`Up-to-date (no change): ${report.upToDate.length} item(s).`);
  return lines.join("\n");
}

/**
 * Send (or, if SMTP is unconfigured, save) the run summary.
 * Always writes a copy to logs/last-report.txt for reference.
 */
async function sendRunSummary(config, report) {
  const text = buildText(report);

  try {
    if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
    fs.writeFileSync(path.join(REPORT_DIR, "last-report.txt"), text, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
  } catch (err) {
    logger.warn(`Could not write last-report.txt: ${err.message}`);
  }

  const smtp = resolveSmtp(config);

  if (!smtp.host || !smtp.to) {
    logger.info(
      "Email not sent (SMTP_HOST / ALERT_EMAIL_TO not set). Summary written to logs/last-report.txt."
    );
    return { sent: false, reason: "not-configured" };
  }
  if (!nodemailer) {
    logger.warn("nodemailer not installed; run `npm install`. Summary saved to file instead.");
    return { sent: false, reason: "no-nodemailer" };
  }

  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
  });

  const changes = report.downloaded.length + report.available.length;
  const subject =
    `${smtp.subjectPrefix} ${changes} change(s): ` +
    `${report.downloaded.length} downloaded, ${report.available.length} available`;

  try {
    await transport.sendMail({
      from: smtp.from,
      to: smtp.to,
      subject,
      text,
      html: buildHtml(report),
    });
    logger.success(`Run summary emailed to ${smtp.to}.`);
    return { sent: true };
  } catch (err) {
    logger.error(`Failed to send summary email: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

/**
 * Send a single diagnostic email using the same SMTP config as run summaries.
 * Used by `--test-email` to verify SMTP settings without a fetch cycle.
 */
async function sendTestEmail(config) {
  const smtp = resolveSmtp(config);
  logger.info(
    `SMTP config: host=${smtp.host || "(unset)"} port=${smtp.port} secure=${smtp.secure} ` +
      `user=${smtp.user || "(none)"} from=${smtp.from} to=${smtp.to || "(unset)"}`
  );

  if (!smtp.host || !smtp.to) {
    logger.error("Cannot send test email: SMTP_HOST and ALERT_EMAIL_TO must both be set.");
    return { sent: false, reason: "not-configured" };
  }
  if (!nodemailer) {
    logger.error("nodemailer not installed; run `npm install`.");
    return { sent: false, reason: "no-nodemailer" };
  }

  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
  });

  try {
    await transport.verify();
    logger.success("SMTP connection verified (handshake + auth OK).");
  } catch (err) {
    logger.error(`SMTP verify failed: ${err.message}`);
    return { sent: false, reason: err.message };
  }

  const when = new Date().toLocaleString();
  try {
    const info = await transport.sendMail({
      from: smtp.from,
      to: smtp.to,
      subject: `${smtp.subjectPrefix} SMTP test`,
      text:
        `This is a test message from Software Fetcher, sent at ${when}.\n\n` +
        `If you received this, your SMTP settings work and daily run summaries ` +
        `will be delivered here.`,
      html:
        `<h2>Software Fetcher — SMTP test</h2>` +
        `<p>Sent at ${when}.</p>` +
        `<p>If you received this, your SMTP settings work and daily run ` +
        `summaries will be delivered here.</p>`,
    });
    logger.success(`Test email sent to ${smtp.to} (messageId: ${info.messageId}).`);
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    logger.error(`Failed to send test email: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

module.exports = { sendRunSummary, sendTestEmail, buildText, buildHtml };
