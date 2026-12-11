/**
 * Fresh Decor Telegram bot.
 *
 * Возможности:
 * - сохраняет подписчиков после команды /start;
 * - отключает рассылку по команде /stop;
 * - каждые 15 минут находит новые артикулы в листе «Каталог»;
 * - отправляет каждому подписчику список новинок и фотографии.
 *
 * Перед первым запуском:
 * 1. В настройках проекта добавьте Script Property TELEGRAM_BOT_TOKEN.
 * 2. Разверните проект как веб-приложение с доступом «Все».
 * 3. Выполните setupFreshDecorBot() из редактора Apps Script.
 */

const FD_BOT = Object.freeze({
  spreadsheetId: "11Yb25NFT5GpUvPG720evup5SC4dLXq9pOI38SxGWPbM",
  catalogSheet: "Каталог",
  subscribersSheet: "Бот — подписчики",
  stateSheet: "Бот — состояние",
  catalogUrl: "https://alinawork.github.io/arenda_freshdecor/",
  startRow: 3,
  skuColumn: 3,
  nameColumn: 5,
  photoColumn: 14,
  triggerHandler: "notifyFreshDecorSubscribers",
  updatesTriggerHandler: "pollFreshDecorBotUpdates",
  maxItemsPerNotification: 50,
});

/** Telegram вызывает эту функцию для команд /start и /stop. */
function doPost(e) {
  try {
    const update = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    handleTelegramUpdate_(update);
  } catch (error) {
    console.error("Telegram webhook error", error);
  }

  return ContentService.createTextOutput("ok");
}

function handleTelegramUpdate_(update) {
  const message = update.message;
  if (!message || !message.chat || message.chat.type !== "private") return;

  const text = String(message.text || "").trim();
  const command = text.split(/\s+/)[0].toLowerCase().split("@")[0];

  if (command === "/start") {
    upsertSubscriber_(message);
    sendTelegram_("sendMessage", {
      chat_id: String(message.chat.id),
      text:
        "Здравствуйте! Это Fresh Decor — аренда декора для мероприятий.\n\n" +
        "Здесь будут появляться сообщения о новинках каталога. Нажмите кнопку ниже, чтобы открыть каталог.",
      reply_markup: {
        inline_keyboard: [[
          { text: "Открыть каталог", web_app: { url: FD_BOT.catalogUrl } },
        ]],
      },
    });
    return;
  }

  if (command === "/stop") {
    setSubscriberActive_(String(message.chat.id), false, "Отключено пользователем");
    sendTelegram_("sendMessage", {
      chat_id: String(message.chat.id),
      text: "Рассылка новинок отключена. Чтобы включить её снова, отправьте /start.",
    });
    return;
  }

  if (command === "/help") {
    sendTelegram_("sendMessage", {
      chat_id: String(message.chat.id),
      text: "Открыть каталог — /start\nОтключить сообщения о новинках — /stop",
    });
  }
}

/** Один раз настраивает скрытые листы, состояние каталога и триггеры. */
function setupFreshDecorBot() {
  requireBotToken_();
  ensureBotSheets_();
  initializeKnownCatalogItems_();
  initializeSubscriberCatalogSnapshots_();
  installFreshDecorTrigger_();
  installFreshDecorUpdatesTrigger_();
  disableFreshDecorWebhook_();
  pollFreshDecorBotUpdates();

  console.log("Fresh Decor bot configured");
  return "Готово: команды проверяются каждую минуту, новинки — каждые 15 минут.";
}

/** Apps Script перенаправляет ответы, поэтому Telegram читаем без webhook. */
function disableFreshDecorWebhook_() {
  return sendTelegram_("deleteWebhook", {
    drop_pending_updates: false,
  });
}

/** Устанавливает проверку команд Telegram каждую минуту. */
function installFreshDecorUpdatesTrigger_() {
  ScriptApp.getProjectTriggers()
    .filter((trigger) => trigger.getHandlerFunction() === FD_BOT.updatesTriggerHandler)
    .forEach((trigger) => ScriptApp.deleteTrigger(trigger));

  ScriptApp.newTrigger(FD_BOT.updatesTriggerHandler)
    .timeBased()
    .everyMinutes(1)
    .create();
}

/** Получает команды /start, /stop и /help через Telegram getUpdates. */
function pollFreshDecorBotUpdates() {
  const properties = PropertiesService.getScriptProperties();
  const offset = Number(properties.getProperty("TELEGRAM_UPDATE_OFFSET") || 0);
  const updates = sendTelegram_("getUpdates", {
    offset,
    limit: 100,
    timeout: 0,
    allowed_updates: ["message"],
  });

  updates.forEach((update) => {
    handleTelegramUpdate_(update);
    properties.setProperty(
      "TELEGRAM_UPDATE_OFFSET",
      String(Number(update.update_id) + 1)
    );
  });
}

/** Устанавливает единственный триггер проверки новинок раз в 15 минут. */
function installFreshDecorTrigger_() {
  ScriptApp.getProjectTriggers()
    .filter((trigger) => trigger.getHandlerFunction() === FD_BOT.triggerHandler)
    .forEach((trigger) => ScriptApp.deleteTrigger(trigger));

  ScriptApp.newTrigger(FD_BOT.triggerHandler)
    .timeBased()
    .everyMinutes(15)
    .create();
}

/** Диагностика подключения без вывода токена. */
function checkFreshDecorBot() {
  const bot = sendTelegram_("getMe", {});
  const webhook = sendTelegram_("getWebhookInfo", {});
  const triggers = ScriptApp.getProjectTriggers().map((trigger) =>
    trigger.getHandlerFunction()
  );

  const safeStatus = {
    username: bot.username || "",
    mode: webhook.url ? "webhook" : "polling",
    pollingTrigger: triggers.includes(FD_BOT.updatesTriggerHandler),
    updateOffset: Number(
      PropertiesService.getScriptProperties().getProperty("TELEGRAM_UPDATE_OFFSET") || 0
    ),
    activeSubscribers: readActiveSubscribers_().length,
    pendingUpdates: Number(webhook.pending_update_count || 0),
    lastError: webhook.last_error_message || "",
    lastErrorDate: webhook.last_error_date || "",
  };

  console.log(JSON.stringify(safeStatus));
  return safeStatus;
}

/** Точка входа для автоматической проверки каталога. */
function notifyFreshDecorSubscribers() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  try {
    ensureBotSheets_();

    const items = readCatalogItems_();
    const currentSkus = items.map((item) => item.sku);

    const subscribers = readActiveSubscribers_();
    subscribers.forEach((subscriber) => {
      // Для старых строк без снимка безопасно запоминаем текущий каталог.
      if (subscriber.knownSkus === null) {
        writeSubscriberCatalogSnapshot_(subscriber.row, currentSkus);
        return;
      }

      const newItems = items.filter((item) => !subscriber.knownSkus.has(item.sku));
      if (newItems.length === 0) {
        writeSubscriberCatalogSnapshot_(subscriber.row, currentSkus);
        return;
      }

      // Защита от случайной массовой рассылки при повреждении служебных данных.
      if (newItems.length > FD_BOT.maxItemsPerNotification) {
        console.error(
          `Newsletter skipped for ${subscriber.chatId}: suspicious batch of ${newItems.length} items`
        );
        writeSubscriberCatalogSnapshot_(subscriber.row, currentSkus);
        return;
      }

      try {
        sendNewItemsToSubscriber_(subscriber.chatId, newItems);
        writeSubscriberCatalogSnapshot_(subscriber.row, currentSkus);
        clearSubscriberError_(subscriber.row);
      } catch (error) {
        const code = Number(error.telegramErrorCode || 0);
        const message = String(error.message || error);
        console.error(`Newsletter failed for ${subscriber.chatId}: ${message}`);

        if (code === 403 || /blocked|chat not found|deactivated/i.test(message)) {
          deactivateSubscriberRow_(subscriber.row, message);
        } else {
          writeSubscriberError_(subscriber.row, message);
        }
      }

      // Безопасный темп бесплатной рассылки Telegram.
      Utilities.sleep(1100);
    });

    // Общий лист состояния оставляем для диагностики, но рассылка опирается
    // только на индивидуальный снимок каждого подписчика.
    replaceKnownSkus_(currentSkus);
  } finally {
    lock.releaseLock();
  }
}

function sendNewItemsToSubscriber_(chatId, items) {
  const lines = items.map((item) => `• ${item.sku} — ${item.name}`);
  const messages = splitTelegramText_(
    "Привет! У нас новинки в каталоге ✨\n\n",
    lines
  );

  messages.forEach((text, index) => {
    const payload = { chat_id: chatId, text };
    if (index === messages.length - 1) {
      payload.reply_markup = {
        inline_keyboard: [[
          { text: "Открыть каталог", web_app: { url: FD_BOT.catalogUrl } },
        ]],
      };
    }
    sendTelegram_("sendMessage", payload);
  });

  const photos = items.filter((item) => item.photo);
  for (let index = 0; index < photos.length; index += 10) {
    const chunk = photos.slice(index, index + 10);

    try {
      if (chunk.length === 1) {
        sendTelegram_("sendPhoto", {
          chat_id: chatId,
          photo: chunk[0].photo,
          caption: `${chunk[0].sku} — ${chunk[0].name}`,
        });
      } else {
        sendTelegram_("sendMediaGroup", {
          chat_id: chatId,
          media: chunk.map((item) => ({
            type: "photo",
            media: item.photo,
            caption: `${item.sku} — ${item.name}`,
          })),
        });
      }
    } catch (error) {
      // Текст со списком уже доставлен; одна недоступная фотография не должна
      // отменять всю рассылку пользователю.
      console.error(`Photo album failed for ${chatId}`, error);
    }
  }
}

function splitTelegramText_(heading, lines) {
  const limit = 3900;
  const messages = [];
  let current = heading;

  lines.forEach((line) => {
    const addition = `${line}\n`;
    if (current.length + addition.length > limit && current !== heading) {
      messages.push(current.trim());
      current = "Продолжение списка новинок:\n\n";
    }
    current += addition;
  });

  messages.push(current.trim());
  return messages;
}

function readCatalogItems_() {
  const spreadsheet = SpreadsheetApp.openById(FD_BOT.spreadsheetId);
  const sheet = spreadsheet.getSheetByName(FD_BOT.catalogSheet);
  if (!sheet) throw new Error(`Не найден лист «${FD_BOT.catalogSheet}».`);

  const lastRow = sheet.getLastRow();
  if (lastRow < FD_BOT.startRow) return [];

  const values = sheet
    .getRange(
      FD_BOT.startRow,
      1,
      lastRow - FD_BOT.startRow + 1,
      FD_BOT.photoColumn
    )
    .getDisplayValues();

  return values
    .map((row) => {
      const rawSku = String(row[FD_BOT.skuColumn - 1] || "").trim();
      const name = String(row[FD_BOT.nameColumn - 1] || "").trim();
      if (!/^\d+$/.test(rawSku) || !name) return null;

      return {
        sku: rawSku.padStart(5, "0"),
        name,
        photo: normalizePhotoUrl_(row[FD_BOT.photoColumn - 1]),
      };
    })
    .filter(Boolean);
}

function normalizePhotoUrl_(value) {
  const url = String(value || "").trim();
  if (!url) return "";

  const idMatch = url.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
    url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (!idMatch) return url;

  return `https://drive.google.com/thumbnail?id=${idMatch[1]}&sz=w1600`;
}

function upsertSubscriber_(message) {
  ensureBotSheets_();
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  const chatId = String(message.chat.id);
  const now = new Date();
  const catalogSnapshot = serializeCatalogSkus_(
    readCatalogItems_().map((item) => item.sku)
  );
  const values = sheet.getLastRow() > 1
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues()
    : [];
  const index = values.findIndex((row) => String(row[0]) === chatId);

  const row = [
    chatId,
    String((message.from && message.from.id) || ""),
    String((message.from && message.from.username) || ""),
    String((message.from && message.from.first_name) || ""),
    true,
    now,
    now,
    "",
    catalogSnapshot,
  ];

  if (index === -1) {
    sheet.appendRow(row);
  } else {
    sheet.getRange(index + 2, 1, 1, row.length).setValues([row]);
  }
}

function setSubscriberActive_(chatId, active, note) {
  ensureBotSheets_();
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  if (sheet.getLastRow() < 2) return;

  const ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues();
  const index = ids.findIndex((row) => String(row[0]) === String(chatId));
  if (index === -1) return;

  const row = index + 2;
  sheet.getRange(row, 5).setValue(Boolean(active));
  sheet.getRange(row, 7).setValue(new Date());
  sheet.getRange(row, 8).setValue(note || "");
}

function readActiveSubscribers_() {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  if (sheet.getLastRow() < 2) return [];

  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, 9)
    .getValues()
    .map((row, index) => ({
      row: index + 2,
      chatId: String(row[0] || ""),
      active: row[4] === true,
      knownSkus: parseCatalogSkus_(row[8]),
    }))
    .filter((subscriber) => subscriber.chatId && subscriber.active);
}

function serializeCatalogSkus_(skus) {
  return JSON.stringify(skus.map((sku) => String(sku)));
}

function parseCatalogSkus_(value) {
  const text = String(value || "").trim();
  if (!text) return null;

  try {
    const skus = JSON.parse(text);
    if (!Array.isArray(skus)) return null;
    return new Set(skus.map((sku) => String(sku)));
  } catch (error) {
    return null;
  }
}

function writeSubscriberCatalogSnapshot_(row, skus) {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  sheet.getRange(row, 9).setValue(serializeCatalogSkus_(skus));
  sheet.getRange(row, 7).setValue(new Date());
}

function initializeSubscriberCatalogSnapshots_() {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  if (sheet.getLastRow() < 2) return;

  const snapshot = serializeCatalogSkus_(
    readCatalogItems_().map((item) => item.sku)
  );
  const rows = Array.from(
    { length: sheet.getLastRow() - 1 },
    () => [snapshot]
  );
  sheet.getRange(2, 9, rows.length, 1).setValues(rows);
}

function deactivateSubscriberRow_(row, error) {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  sheet.getRange(row, 5).setValue(false);
  sheet.getRange(row, 7).setValue(new Date());
  sheet.getRange(row, 8).setValue(String(error).slice(0, 500));
}

function writeSubscriberError_(row, error) {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  sheet.getRange(row, 7).setValue(new Date());
  sheet.getRange(row, 8).setValue(String(error).slice(0, 500));
}

function clearSubscriberError_(row) {
  const sheet = getBotSheet_(FD_BOT.subscribersSheet);
  sheet.getRange(row, 7).setValue(new Date());
  sheet.getRange(row, 8).clearContent();
}

function initializeKnownCatalogItems_() {
  const items = readCatalogItems_();
  replaceKnownSkus_(items.map((item) => item.sku));
}

function readKnownSkus_() {
  const sheet = getBotSheet_(FD_BOT.stateSheet);
  if (sheet.getLastRow() < 2) return new Set();

  return new Set(
    sheet
      .getRange(2, 1, sheet.getLastRow() - 1, 1)
      .getDisplayValues()
      .map((row) => String(row[0] || "").trim())
      .filter(Boolean)
  );
}

function replaceKnownSkus_(skus) {
  const sheet = getBotSheet_(FD_BOT.stateSheet);
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).clearContent();
  }
  appendKnownSkus_(skus);
}

function appendKnownSkus_(skus) {
  if (!skus.length) return;
  const sheet = getBotSheet_(FD_BOT.stateSheet);
  const rows = skus.map((sku) => [sku, new Date()]);
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 2).setValues(rows);
}

function ensureBotSheets_() {
  const spreadsheet = SpreadsheetApp.openById(FD_BOT.spreadsheetId);

  let subscribers = spreadsheet.getSheetByName(FD_BOT.subscribersSheet);
  if (!subscribers) {
    subscribers = spreadsheet.insertSheet(FD_BOT.subscribersSheet);
  }

  subscribers.getRange(1, 1, 1, 9).setValues([[
    "chat_id",
    "telegram_user_id",
    "username",
    "Имя",
    "Активен",
    "Подписан",
    "Обновлён",
    "Последняя ошибка",
    "Известные артикулы",
  ]]);
  subscribers.setFrozenRows(1);
  subscribers.getRange("A1:I1").setFontWeight("bold").setBackground("#d9ead3");
  subscribers.autoResizeColumns(1, 9);
  subscribers.hideSheet();

  let state = spreadsheet.getSheetByName(FD_BOT.stateSheet);
  if (!state) {
    state = spreadsheet.insertSheet(FD_BOT.stateSheet);
    state.getRange(1, 1, 1, 2).setValues([["Артикул", "Обнаружен"]]);
    state.setFrozenRows(1);
    state.getRange("A1:B1").setFontWeight("bold").setBackground("#d9ead3");
    state.autoResizeColumns(1, 2);
    state.hideSheet();
  }
}

function getBotSheet_(name) {
  const sheet = SpreadsheetApp.openById(FD_BOT.spreadsheetId).getSheetByName(name);
  if (!sheet) throw new Error(`Не найден служебный лист «${name}».`);
  return sheet;
}

function requireBotToken_() {
  const token = PropertiesService.getScriptProperties().getProperty("TELEGRAM_BOT_TOKEN");
  if (!token) {
    throw new Error(
      "Добавьте TELEGRAM_BOT_TOKEN в Настройки проекта → Свойства скрипта."
    );
  }
  return token;
}

function sendTelegram_(method, payload) {
  const token = requireBotToken_();
  const response = UrlFetchApp.fetch(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    }
  );

  const status = response.getResponseCode();
  const body = response.getContentText();
  let result;

  try {
    result = JSON.parse(body);
  } catch (error) {
    throw new Error(`Telegram ${method}: HTTP ${status}: ${body}`);
  }

  if (!result.ok) {
    const error = new Error(
      `Telegram ${method}: ${result.error_code || status} ${result.description || body}`
    );
    error.telegramErrorCode = result.error_code || status;
    throw error;
  }

  return result.result;
}
