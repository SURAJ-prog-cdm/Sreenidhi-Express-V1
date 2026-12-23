// Sreenidhi TransitPulse - Free Telegram Bot Parent Alert Gateway (₹0 Cost)
// Sends instant messages to parents via official Telegram Bot API (https://core.telegram.org/bots/api)

export async function sendTelegramAlert(chatId, messageHtml) {
  // Read token dynamically when sending so static import order does not miss loaded .env settings
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();

  if (!token) {
    console.log(`[TelegramNotifier Sandbox] (No TELEGRAM_BOT_TOKEN set in env)`);
    console.log(`To Chat ID: ${chatId || 'UNLINKED'}`);
    console.log(`Message: ${messageHtml}`);
    return {
      success: true,
      mode: 'SANDBOX_LOG',
      message: 'Logged to console (Set TELEGRAM_BOT_TOKEN in .env for live Telegram push)',
    };
  }

  const cleanChatId = String(chatId ?? '').trim();
  if (!cleanChatId) {
    return {
      success: false,
      mode: 'UNLINKED_CHAT',
      error: 'Parent has not linked their Telegram Chat ID yet.',
    };
  }

  const cleanMsg = String(messageHtml ?? '').trim();
  if (!cleanMsg) {
    return { success: false, mode: 'EMPTY_MESSAGE', error: 'Message cannot be empty.' };
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: cleanChatId,
        text: cleanMsg.slice(0, 4096),
        parse_mode: 'HTML',
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const rawText = await res.text();
    let data = null;
    try { data = rawText ? JSON.parse(rawText) : null; } catch {}
    if (res.ok && data?.ok) {
      console.log(`[TelegramNotifier] Live parent alert delivered to chat ${cleanChatId}`);
      return { success: true, mode: 'LIVE_DELIVERED', data };
    } else {
      console.warn(`[TelegramNotifier] Telegram API error:`, data || res.status);
      return { success: false, mode: 'API_ERROR', error: data?.description || `HTTP ${res.status}` };
    }
  } catch (err) {
    console.error(`[TelegramNotifier] Network exception:`, err);
    return { success: false, mode: 'NETWORK_ERROR', error: String(err) };
  }
}
