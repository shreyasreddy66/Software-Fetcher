"use strict";

/**
 * Local SMTP catcher for previewing emails — runs entirely on your machine.
 *
 * Starts a no-auth SMTP server on 127.0.0.1:1025 that accepts any message,
 * saves it as an .eml file in logs/inbox/, and (on Windows) opens it so you
 * can read the rendered email. Nothing is sent anywhere off the machine.
 *
 * Usage (two terminals):
 *   Terminal 1:  npm run mailbox        (leave running)
 *   Terminal 2:  npm run test-email:local
 *                 -- or a full run --
 *                npm run check:local
 *
 * Stop the catcher with Ctrl+C.
 */

const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const { SMTPServer } = require("smtp-server");

const HOST = process.env.MAILBOX_HOST || "127.0.0.1";
const PORT = parseInt(process.env.MAILBOX_PORT || "1025", 10);
const INBOX = path.join(__dirname, "..", "logs", "inbox");
const OPEN_MAIL = String(process.env.MAILBOX_OPEN || "true") === "true";

if (!fs.existsSync(INBOX)) fs.mkdirSync(INBOX, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename

let count = 0;

const server = new SMTPServer({
  authOptional: true,
  disabledCommands: ["STARTTLS"],
  onData(stream, session, callback) {
    let raw = "";
    stream.on("data", (chunk) => (raw += chunk.toString("utf8")));
    stream.on("end", () => {
      count += 1;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(INBOX, `mail-${stamp}.eml`);
      fs.writeFileSync(file, raw, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename

      const from = (session.envelope.mailFrom && session.envelope.mailFrom.address) || "?";
      const to = (session.envelope.rcptTo || []).map((r) => r.address).join(", ") || "?";
      const subjMatch = raw.match(/^Subject: (.*)$/im);

      console.log("\n──────────────────────────────────────────────");
      console.log(`Message #${count} received`);
      console.log(`  From:    ${from}`);
      console.log(`  To:      ${to}`);
      console.log(`  Subject: ${subjMatch ? subjMatch[1].trim() : "(none)"}`);
      console.log(`  Saved:   ${file}`);
      console.log("──────────────────────────────────────────────");

      if (OPEN_MAIL && process.platform === "win32") {
        exec(`start "" "${file}"`, { shell: "cmd.exe" }, () => {});
      }

      callback();
    });
  },
});

server.on("error", (err) => {
  console.error(`SMTP catcher error: ${err.message}`);
});

server.listen(PORT, HOST, () => {
  console.log(`Local SMTP catcher listening on ${HOST}:${PORT}`);
  console.log(`Saving messages to: ${INBOX}`);
  console.log("Leave this running, then in another terminal run:");
  console.log("  npm run test-email:local");
  console.log("Press Ctrl+C to stop.");
});
