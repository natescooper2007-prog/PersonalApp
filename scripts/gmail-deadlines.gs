const DEADLINE_LABEL = "deadlines";
const PROCESSED_LABEL = "hub-processed";
const MAX_THREADS_PER_RUN = 5;
const MAX_BODY_CHARACTERS = 50000;

function sendLabeledDeadlineEmails() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    deliverLabeledDeadlineEmails();
  } finally {
    lock.releaseLock();
  }
}

function deliverLabeledDeadlineEmails() {
  const properties = PropertiesService.getScriptProperties();
  const endpoint = properties.getProperty("WEBHOOK_URL");
  const secret = properties.getProperty("WEBHOOK_SECRET");
  if (!endpoint || !secret) {
    throw new Error("Set WEBHOOK_URL and WEBHOOK_SECRET in Script Properties first.");
  }

  const sourceLabel = GmailApp.getUserLabelByName(DEADLINE_LABEL);
  if (!sourceLabel) throw new Error('Create a Gmail label named "deadlines" first.');
  const processedLabel = GmailApp.getUserLabelByName(PROCESSED_LABEL) ||
    GmailApp.createLabel(PROCESSED_LABEL);
  const threads = GmailApp.search(
    `label:${DEADLINE_LABEL} -label:${PROCESSED_LABEL}`,
    0,
    MAX_THREADS_PER_RUN
  );

  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      const plainBody = message.getPlainBody() || "";
      const payload = {
        messageId: message.getId(),
        threadId: thread.getId(),
        sender: message.getFrom() || "",
        subject: message.getSubject() || "",
        receivedAt: message.getDate().toISOString(),
        text: plainBody.slice(0, MAX_BODY_CHARACTERS),
        textTruncated: plainBody.length > MAX_BODY_CHARACTERS
      };
      const response = UrlFetchApp.fetch(endpoint, {
        method: "post",
        contentType: "application/json",
        headers: { Authorization: `Bearer ${secret}` },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      const status = response.getResponseCode();
      if (status < 200 || status >= 300) {
        throw new Error(`Backend rejected an email (HTTP ${status}). It will be retried.`);
      }
    }
    thread.addLabel(processedLabel);
  }
}

function installDeadlineEmailTrigger() {
  const handler = "sendLabeledDeadlineEmails";
  for (const trigger of ScriptApp.getProjectTriggers()) {
    if (trigger.getHandlerFunction() === handler) ScriptApp.deleteTrigger(trigger);
  }
  ScriptApp.newTrigger(handler).timeBased().everyMinutes(5).create();
}
