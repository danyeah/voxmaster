import { app } from './api.js';
import { config } from './config.js';
import { ensureEmbedModelReady } from './clients.js';
import { recoverPendingTaskDeliveries } from './taskDelivery.js';
import { ntfyPublish, pushEnabled } from './push.js';
import { startReminderPush } from './reminderPush.js';

async function main() {
  await ensureEmbedModelReady();
  await recoverPendingTaskDeliveries();
  if (pushEnabled()) startReminderPush(ntfyPublish);
  app.listen(config.PORT, () => {
    console.log(`voxnotes-api listening on :${config.PORT}`);
    console.log(`  whisper: ${config.WHISPER_URL}`);
    console.log(`  llm:     ${config.LLM_URL}`);
    console.log(`  ollama:  ${config.OLLAMA_URL} (${config.EMBED_MODEL})`);
    console.log(`  push:    ${pushEnabled() ? `${config.NTFY_URL} topic ${config.NTFY_TOPIC}` : '(off)'}`);
  });
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
