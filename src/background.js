// Copyright (C) 2026 Tomáš Mark
// SPDX-License-Identifier: GPL-3.0-or-later

if (typeof importScripts === 'function') {
  if (!globalThis.WTP_LANGUAGE_CODES) importScripts('languages.js');
  if (!globalThis.API_SETTINGS) importScripts('api-settings.js');
}

// Editors can put invisible placeholders on otherwise empty lines. Keep line
// breaks and spaces, but do not send placeholder-only chunks to the model.
function normalizeTranslationBody(body) {
  if (typeof body?.q !== 'string') return body;
  const q = body.q.split(/(\r\n|\r|\n)/).map(part =>
    /^[\s\u200B\uFEFF]*$/u.test(part) ? part.replace(/[\u200B\uFEFF]/g, '') : part
  ).join('');
  return { ...body, q };
}

// Selection translation, chat translation proxy, command dispatch and local draft backups.
(() => {
const extensionApi = globalThis.browser ?? globalThis.chrome;
const API_SETTINGS = globalThis.API_SETTINGS;
const TARGET_LANGUAGES = globalThis.WTP_LANGUAGE_CODES;
const BACKUPS_KEY = 'originalTexts';
const HISTORY_LIMIT_KEY = 'historyLimit';
const DEFAULT_HISTORY_LIMIT = 50;
const DEFAULT_TARGET = 'en';

function translationTarget(stored) {
  return TARGET_LANGUAGES.has(stored.translationTarget) ? stored.translationTarget : DEFAULT_TARGET;
}
function validHistoryLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= 1000;
}
function historyLimit(stored) {
  return validHistoryLimit(stored[HISTORY_LIMIT_KEY]) ? stored[HISTORY_LIMIT_KEY] : DEFAULT_HISTORY_LIMIT;
}
let backupQueue = Promise.resolve();

function queueBackupChange(change) {
  const task = backupQueue.then(change);
  backupQueue = task.catch(() => {});
  return task;
}

async function backupMessage(message, sender) {
  if (message.type === 'backup-list') {
    await backupQueue;
    const stored = await extensionApi.storage.local.get([BACKUPS_KEY, HISTORY_LIMIT_KEY, 'translationTarget', 'secondaryTranslationTarget', 'discordTarget']);
    return {
      ok: true,
      entries: stored[BACKUPS_KEY] || [],
      limit: historyLimit(stored),
      target: translationTarget(stored),
      secondaryTarget: stored.secondaryTranslationTarget || 'cs',
      discordTarget: stored.discordTarget || stored.translationTarget || 'cs'
    };
  }
  return queueBackupChange(async () => {
    const stored = await extensionApi.storage.local.get([BACKUPS_KEY, HISTORY_LIMIT_KEY, 'translationTarget', 'secondaryTranslationTarget', 'discordTarget']);
    const entries = stored[BACKUPS_KEY] || [];
    if (message.type === 'settings-save') {
      if (!validHistoryLimit(message.limit)) throw new Error('Enter a whole number from 1 to 1,000.');
      const apiUrl = API_SETTINGS.normalize(message.apiUrl);
      if (!TARGET_LANGUAGES.has(message.target) || !TARGET_LANGUAGES.has(message.discordTarget) || !TARGET_LANGUAGES.has(message.secondaryTarget)) {
        throw new Error('Select a supported target language.');
      }
      await extensionApi.storage.local.set({
        [API_SETTINGS.key]: apiUrl,
        translationTarget: message.target,
        secondaryTranslationTarget: message.secondaryTarget,
        discordTarget: message.discordTarget,
        [HISTORY_LIMIT_KEY]: message.limit,
        [BACKUPS_KEY]: entries.slice(0, message.limit)
      });
      return { ok: true };
    }
    if (message.type === 'backup-save') {
      if (typeof message.text !== 'string' || !message.text.trim() ||
          message.text.length > 10000) throw new Error('Invalid text for backup.');
      const target = message.target ?? DEFAULT_TARGET;
      if (!TARGET_LANGUAGES.has(target)) throw new Error('Select a supported target language.');
      let site = '';
      try { site = new URL(sender.url).hostname; } catch { /* Frame without a regular URL. */ }
      const entry = {
        id: crypto.randomUUID(), text: message.text, site, targetLanguage: target,
        createdAt: Date.now()
      };
      await extensionApi.storage.local.set({ [BACKUPS_KEY]: [entry, ...entries].slice(0, historyLimit(stored)) });
      return { ok: true, id: entry.id };
    }
    if (message.type === 'backup-delete') {
      if (typeof message.id !== 'string') throw new Error('Invalid backup ID.');
      await extensionApi.storage.local.set({
        [BACKUPS_KEY]: entries.filter(entry => entry.id !== message.id)
      });
      return { ok: true };
    }
    if (message.type === 'backup-complete') {
      if (typeof message.id !== 'string' || typeof message.translatedText !== 'string' ||
          !message.translatedText.trim() || message.translatedText.length > 100000) {
        throw new Error('Invalid translated text for history.');
      }
      // Never recreate entries removed by deletion or a lower history limit.
      const index = entries.findIndex(entry => entry.id === message.id);
      if (index === -1) return { ok: true, saved: false };
      const updated = entries.map((entry, position) => position === index
        ? { ...entry, translatedText: message.translatedText, completedAt: Date.now() }
        : entry);
      await extensionApi.storage.local.set({ [BACKUPS_KEY]: updated });
      return { ok: true, saved: true };
    }
    await extensionApi.storage.local.set({ [BACKUPS_KEY]: [] });
    return { ok: true };
  });
}

extensionApi.commands.onCommand.addListener(async (command, tab) => {
  if (!['translate-selection', 'translate-selection-secondary'].includes(command)) return;
  const activeTab = tab || (await extensionApi.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (activeTab?.id == null) return;
  // The command reaches all frames; only the frame with the active editor translates.
  extensionApi.tabs.sendMessage(activeTab.id, { type: command }).catch(error => {
    console.warn('[WebTranslatePlace] No editor is available on this page:', error.message);
  });
});

extensionApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!['translation-request', 'backup-save', 'backup-list', 'backup-delete',
        'backup-clear', 'backup-complete', 'settings-save'].includes(message?.type)) return;
  (async () => {
    try {
      if (message.type !== 'translation-request') {
        sendResponse(await backupMessage(message, sender));
        return;
      }
      const path = message.path;
      if (path !== '/translate' && path !== '/health' && !/^\/translations\/[a-f0-9]{32}$/.test(path)) {
        throw new Error('Invalid translation API path.');
      }
      const apiUrl = API_SETTINGS.normalize(message.apiUrl ?? await API_SETTINGS.load());
      let response;
      try {
        response = await fetch(apiUrl + path, {
          method: path === '/translate' ? 'POST' : 'GET',
          ...(path === '/translate' ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(normalizeTranslationBody(message.body))
          } : {}),
          signal: AbortSignal.timeout(15000)
        });
      } catch (error) {
        const origin = new URL(apiUrl).origin;
        sendResponse({
          ok: false,
          body: { error: `The translation server is unavailable (${origin}): ${error.message}` }
        });
        return;
      }
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        sendResponse({
          ok: false,
          status: response.status,
          body: { error: 'The translation server returned an invalid response.' }
        });
        return;
      }
      sendResponse({ ok: response.ok, status: response.status, body });
    } catch (error) {
      const prefix = message.type === 'translation-request'
        ? 'The translation server is unavailable' : 'History storage is unavailable';
      sendResponse({ ok: false, body: { error: `${prefix}: ${error.message}` } });
    }
  })();
  return true;
});

extensionApi.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await extensionApi.storage.local.set({ translatorActive: true });
  }
});

})();
