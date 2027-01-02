// Copyright (C) 2026 Tomáš Mark
// SPDX-License-Identifier: GPL-3.0-or-later

const extensionApi = globalThis.browser ?? globalThis.chrome;

/**
 * WebTranslatePlace - Content Script
 * Author: Tomáš Mark
 * 
 * Automatically translates Discord messages to the page language
 */

// ============================================================================
// CONFIGURATION
// ============================================================================

const CONFIG = {
  // Debug settings
  DEBUG_ENABLED: false,              // Master switch for all debug logging
  DEBUG_VERBOSE: false,              // Extra detailed logs (element detection, viewport checks, etc.)
  DEBUG_API_REQUESTS: false,         // Log API requests and responses
  DEBUG_TRANSLATIONS: false,         // Log translation progress
  DEBUG_PERFORMANCE: false,          // Log timing and performance info

  // DEBUG_ENABLED: true,              // Master switch for all debug logging
  // DEBUG_VERBOSE: true,              // Extra detailed logs (element detection, viewport checks, etc.)
  // DEBUG_API_REQUESTS: true,         // Log API requests and responses
  // DEBUG_TRANSLATIONS: true,         // Log translation progress
  // DEBUG_PERFORMANCE: true,          // Log timing and performance info


  // Translation settings
  UPDATE_DEBOUNCE_MS: 150,            // Coalesce message/scroll changes
  DBLCLICK_DELAY_MS: 220,             // Distinguish single-click from double-click on Discord icons
  BUBBLE_HIDE_DELAY_MS: 150,          // Grace period to move pointer from icon into original bubble
  MAX_CACHE_ENTRIES: 200,             // Bound retained translations per tab
  TRANSLATION_API_URL: 'http://127.0.0.1:5001', // Default; overridden by extension settings
  TRANSLATION_TIMEOUT_MS: 15 * 60 * 1000, // Total timeout including queue time
  POLL_INTERVAL_MS: 500,
};

function pollInterval(elapsedMs, baseMs = CONFIG.POLL_INTERVAL_MS) {
  if (baseMs <= 0) return 0;
  if (elapsedMs < 5000) return baseMs;
  if (elapsedMs < 21000) return Math.max(baseMs, 1000);
  return Math.max(baseMs, 1500);
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

// Epiphany 50 provides getURL() but not runtime.id.
function getExtensionContextId() {
  try {
    const runtime = extensionApi?.runtime;
    return runtime?.id || runtime?.getURL?.('') || null;
  } catch {
    return null; // The extension context may have been unloaded.
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const logger = {
  debug: (...args) => {
    if (CONFIG.DEBUG_ENABLED && CONFIG.DEBUG_VERBOSE) {
      console.debug('[WebTranslatePlace]', ...args);
    }
  },
  log: (...args) => {
    if (CONFIG.DEBUG_ENABLED) {
      console.log('[WebTranslatePlace]', ...args);
    }
  },
  warn: (...args) => {
    if (CONFIG.DEBUG_ENABLED) {
      console.warn('[WebTranslatePlace]', ...args);
    }
  },
  error: (...args) => {
    // Always log errors
    console.error('[WebTranslatePlace]', ...args);
  },
  api: (...args) => {
    if (CONFIG.DEBUG_ENABLED && CONFIG.DEBUG_API_REQUESTS) {
      console.log('[WebTranslatePlace] 🌐', ...args);
    }
  },
  translate: (...args) => {
    if (CONFIG.DEBUG_ENABLED && CONFIG.DEBUG_TRANSLATIONS) {
      console.log('[WebTranslatePlace] 🔄', ...args);
    }
  },
  perf: (...args) => {
    if (CONFIG.DEBUG_ENABLED && CONFIG.DEBUG_PERFORMANCE) {
      console.log('[WebTranslatePlace] ⚡', ...args);
    }
  }
};

// ============================================================================
// TRANSLATION SERVICE
// ============================================================================

class TranslationService {
  /** Short requests keep the service worker responsive during slow CPU translation. */
  static async request(path, body, apiUrl = CONFIG.TRANSLATION_API_URL) {
    const response = await extensionApi.runtime.sendMessage({
      type: 'translation-request',
      path,
      body,
      apiUrl
    });
    if (!response) throw new Error('The translation server did not respond.');
    if (!response.ok) {
      throw new Error(response.body?.error || `Translation server error: HTTP ${response.status}`);
    }
    return response.body;
  }

  static async translate(text, onProgress) {
    // Keep submission and polling on the same server, even if settings change.
    const stored = await extensionApi.storage.local.get(['translationApiUrl', 'discordTarget', 'translationTarget']);
    const apiUrl = stored.translationApiUrl || CONFIG.TRANSLATION_API_URL;
    const startedAt = Date.now();
    const deadline = startedAt + CONFIG.TRANSLATION_TIMEOUT_MS;
    let response = await this.request('/translate', {
      q: text, source: 'auto', target: stored.discordTarget || stored.translationTarget || 'cs'
    }, apiUrl);
    const jobId = response.jobId;
    if (typeof jobId !== 'string' || !/^[a-f0-9]{32}$/.test(jobId)) {
      throw new Error('The server did not return a valid translation ID.');
    }
    while (response.status === 'pending') {
      if (typeof response.partialText === 'string' && response.partialText.trim()) {
        onProgress?.(response.partialText);
      }
      if (Date.now() >= deadline) throw new Error('Translation timed out. Try again.');
      await delay(pollInterval(Date.now() - startedAt));
      response = await this.request(`/translations/${jobId}`, undefined, apiUrl);
    }
    if (response.status === 'failed') throw new Error(response.error || 'Translation failed.');
    if (response.status !== 'done' || typeof response.translatedText !== 'string' ||
        !response.translatedText.trim()) {
      throw new Error('The server did not return translated text.');
    }
    return response.translatedText;
  }
}

// ============================================================================
// CONTENT SCRIPT CONTEXT MANAGER
// ============================================================================

class ContentScriptContext {
  constructor(scriptName) {
    this.scriptName = scriptName;
    this.abortController = new AbortController();
    this.isTopFrame = window.self === window.top;
    this.receivedMessageIds = new Set();

    if (this.isTopFrame) {
      this.stopOldScripts();
      this.listenForNewerScripts({ ignoreFirstEvent: true });
    } else {
      this.listenForNewerScripts();
    }
  }

  get signal() {
    return this.abortController.signal;
  }

  get isValid() {
    return !this.signal.aborted && getExtensionContextId() != null;
  }

  get isInvalid() {
    return !this.isValid;
  }

  onInvalidated(callback) {
    this.signal.addEventListener('abort', callback);
    return () => this.signal.removeEventListener('abort', callback);
  }

  stopOldScripts() {
    const messageType = `${getExtensionContextId()}:content-script-started`;
    window.postMessage({
      type: messageType,
      contentScriptName: this.scriptName,
      messageId: Math.random().toString(36).slice(2)
    }, '*');
  }

  listenForNewerScripts(options = {}) {
    let isFirst = true;
    const messageType = `${getExtensionContextId()}:content-script-started`;

    const handler = (event) => {
      if (event.data?.type === messageType &&
        event.data?.contentScriptName === this.scriptName &&
        !this.receivedMessageIds.has(event.data?.messageId)) {

        this.receivedMessageIds.add(event.data.messageId);

        const shouldIgnore = isFirst && options.ignoreFirstEvent;
        isFirst = false;

        if (!shouldIgnore) {
          this.abortController.abort('Newer script detected');
          logger.debug(`Content script "${this.scriptName}" invalidated by newer instance`);
        }
      }
    };

    window.addEventListener('message', handler);
    this.onInvalidated(() => window.removeEventListener('message', handler));
  }
}

// ============================================================================
// DISCORD MESSAGE TRANSLATOR
// ============================================================================

class DiscordTranslator {
  constructor(context) {
    this.context = context;
    this.translationCache = new Map(); // text -> translation (persistent across channels)
    this.processedMessages = new Set(); // Set of message IDs that have been processed (cleared on channel change)
    this.messageTranslations = new Map(); // messageId -> { element, translatedElement, originalDisplay, icon, ... }
    this.messageGroups = new Map(); // Discord header row -> shared translation control
    this.PROCESSED_ATTRIBUTE = 'discord-translator-processed';
    this.TRANSLATION_CLASS = 'discord-translator-translation';
    this.FLAG_ICON_CLASS = 'discord-translator-flag-icon';
    this.FLAG_CONTAINER_CLASS = 'discord-translator-flag-container';
    this.CHANNEL_TOGGLE_CLASS = 'discord-translator-channel-auto-toggle';
    this.ORIGINAL_TOOLTIP_CLASS = 'discord-translator-original-tooltip';
    this.activeOriginalBubble = null;
    this.activeOriginalBubbleIcon = null;
    this.bubbleHideTimer = null;
    this.onBubbleScroll = null;
    this.supportsAutoTranslate = true;
    this.autoTranslateChannel = false;
    this.autoTranslateChannelBaseline = null;
    this.autoTranslateChannels = new Set(); // persisted channelIds with Auto enabled
    this.autoTranslateAuthors = new Map(); // authorId -> { label, maxNumericId, seenIds }
    this.autoTranslatedIds = new Set();
    this.channelAutoToggle = null;
    this.currentChannelId = null; // Track current channel
    this.isTranslating = false; // Flag to prevent multiple concurrent translations
    this.isActive = true; // Translator automatically active for Discord
    this.stateRevision = 0;
    this.processingStarted = false;
    this.processingTimer = null;
    this.processingDirty = false;
    this.messageObserver = null;
    this.onPageChange = () => this.scheduleProcessing();
    this.onVisibilityChange = () => this.updateVisibility();

    // Inject CSS for flag icons
    this.injectFlagIconStyles();
    this.context.onInvalidated(() => {
      this.stopProcessing();
      this.cleanupTranslations();
    });
  }

  /**
   * Inject CSS styles for flag icons
   */
  injectFlagIconStyles() {
    if (document.getElementById('discord-translator-flag-styles')) {
      return; // Already injected
    }

    const styleElement = document.createElement('style');
    styleElement.id = 'discord-translator-flag-styles';
    styleElement.textContent = `
      .${this.FLAG_CONTAINER_CLASS} {
        display: inline-flex;
        align-items: center;
        opacity: 0.5;
        transition: opacity 0.3s ease;
        position: absolute;
        right: 8px;
        top: 50%;
        transform: translateY(-50%);
        z-index: 10;
        pointer-events: auto;
      }
      
      /* Make parent message have relative positioning for absolute child */
      [id^="chat-messages-"] [class*="markup"] {
        position: relative;
      }
      
      .${this.FLAG_CONTAINER_CLASS}:hover {
        opacity: 1;
      }
      
      .${this.FLAG_ICON_CLASS} {
        cursor: pointer;
        font-size: 20.72px;
        padding: 0;
        border-radius: 4px;
        transition: all 0.3s ease;
        user-select: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: transparent;
        border: none;
        width: 22.68px;
        height: 22.68px;
        color: var(--text-muted, #747f8d);
        position: relative;
      }
      
      .${this.FLAG_ICON_CLASS}:hover {
        background: rgba(35, 151, 255, 0.15);
        color: #2397ff;
        transform: scale(1.0);
        box-shadow: none;
      }
      
      /* Better visibility in different Discord themes */
      [data-theme="light"] .${this.FLAG_ICON_CLASS}:hover {
        background: rgba(35, 151, 255, 0.12);
        box-shadow: 0 1px 3px rgba(35, 151, 255, 0.25);
      }
      
      [data-theme="dark"] .${this.FLAG_ICON_CLASS}:hover {
        background: rgba(35, 151, 255, 0.18);
        box-shadow: 0 2px 4px rgba(35, 151, 255, 0.15);
      }
      
      .${this.FLAG_ICON_CLASS}:active {
        transform: scale(0.95);
        background: rgba(35, 151, 255, 0.25);
      }
      
      .${this.FLAG_ICON_CLASS}:focus {
        outline: none;
        background: rgba(35, 151, 255, 0.1);
        box-shadow: 0 0 0 2px rgba(35, 151, 255, 0.3);
      }
      
      .${this.FLAG_ICON_CLASS}.translating {
        opacity: 0.5;
        cursor: wait;
        animation: pulse 1.5s infinite;
      }

      .${this.FLAG_ICON_CLASS}.translated {
        opacity: 1;
      }

      .${this.FLAG_ICON_CLASS}.translation-complete {
        color: #2397ff;
        animation: none;
      }

      .${this.FLAG_ICON_CLASS}.translation-complete::after {
        content: '✓';
        position: absolute;
        right: -3px;
        bottom: -3px;
        width: 12px;
        height: 12px;
        background: transparent;
        color: #2397ff;
        font: bold 12px/12px sans-serif;
        text-align: center;
        pointer-events: none;
      }

      .${this.FLAG_CONTAINER_CLASS}.auto-translate-active {
        opacity: 1;
      }

      .${this.FLAG_ICON_CLASS}.auto-translate-active {
        color: #23a55a;
        box-shadow: inset 0 0 0 1.5px rgba(35, 165, 90, 0.75);
        background: rgba(35, 165, 90, 0.14);
      }

      .${this.CHANNEL_TOGGLE_CLASS} {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 24px;
        padding: 0 8px;
        margin-right: 4px;
        gap: 4px;
        border-radius: 4px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--interactive-normal, #b5bac1);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        flex: 0 0 auto;
        transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
      }

      .${this.CHANNEL_TOGGLE_CLASS}:hover {
        background: rgba(35, 151, 255, 0.15);
        color: var(--interactive-hover, #dbdee1);
      }

      .${this.CHANNEL_TOGGLE_CLASS}.active {
        color: #23a55a;
        background: rgba(35, 165, 90, 0.16);
        border-color: rgba(35, 165, 90, 0.45);
      }

      .${this.CHANNEL_TOGGLE_CLASS} svg {
        width: 15px;
        height: 15px;
        flex: 0 0 auto;
      }

      .${this.ORIGINAL_TOOLTIP_CLASS} {
        position: fixed;
        z-index: 10000;
        box-sizing: border-box;
        max-width: min(560px, calc(100vw - 24px));
        max-height: 60vh;
        overflow-y: auto;
        padding: 8px 10px;
        border-radius: 8px;
        pointer-events: auto;
        background: var(--background-floating, var(--background-primary, #2b2d31));
        color: var(--text-normal, #dbdee1);
        border: 1px solid var(--background-modifier-accent, rgba(128, 128, 128, 0.28));
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.26);
      }

      .theme-light .${this.ORIGINAL_TOOLTIP_CLASS},
      [data-theme="light"] .${this.ORIGINAL_TOOLTIP_CLASS} {
        background: var(--background-floating, #ffffff);
        color: var(--text-normal, #313338);
      }

      .${this.ORIGINAL_TOOLTIP_CLASS}-item + .${this.ORIGINAL_TOOLTIP_CLASS}-item {
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px solid var(--background-modifier-accent, rgba(128, 128, 128, 0.2));
      }

      @media (prefers-reduced-motion: reduce) {
        .${this.FLAG_ICON_CLASS}.translating { animation: none; }
      }
      
      @keyframes pulse {
        0%, 100% { opacity: 0.5; }
        50% { opacity: 0.8; }
      }
      
      .${this.FLAG_ICON_CLASS} svg {
        width: 100%;
        height: 100%;
        border-radius: 2px;
      }

    `;
    
    document.head.appendChild(styleElement);
    logger.debug('Flag icon styles injected');
  }

  async start() {
    logger.log('='.repeat(60));
    logger.log('Discord Translator initialized by Tomáš Mark');
    logger.log('='.repeat(60));
    logger.log('Configuration:');
    logger.log(`  Debug Enabled: ${CONFIG.DEBUG_ENABLED}`);
    logger.log(`  Debug Verbose: ${CONFIG.DEBUG_VERBOSE}`);
    logger.log(`  Debug API: ${CONFIG.DEBUG_API_REQUESTS}`);
    logger.log('  Target Language: configured in extension settings');
    logger.log(`  Update debounce: ${CONFIG.UPDATE_DEBOUNCE_MS}ms`);
    logger.log('='.repeat(60));

    // Apply setting changes to all open Discord and Element tabs.
    const onSettingsChanged = (changes, area) => {
      if (area === 'local' && changes.discordTarget &&
          changes.discordTarget.newValue !== changes.discordTarget.oldValue && !this.context?.isInvalid) {
        this.translationCache.clear();
        const active = this.isActive;
        this.setActive(false);
        if (active) this.setActive(true);
      }
      if (area === 'local' && changes.translatorActive && !this.context?.isInvalid) {
        this.setActive(changes.translatorActive.newValue !== false);
      }
      if (area === 'local' && changes.discordAutoTranslateAuthors &&
          this.supportsAutoTranslate && !this.context?.isInvalid) {
        this.applyStoredAutoTranslateAuthors(changes.discordAutoTranslateAuthors.newValue, true);
        this.refreshAllGroupIcons();
      }
      if (area === 'local' && changes.discordAutoTranslateChannels &&
          this.supportsAutoTranslate && !this.context?.isInvalid) {
        this.applyStoredAutoTranslateChannels(changes.discordAutoTranslateChannels.newValue, true);
      }
    };
    extensionApi.storage?.onChanged?.addListener(onSettingsChanged);
    this.context?.onInvalidated?.(() => {
      extensionApi.storage?.onChanged?.removeListener(onSettingsChanged);
    });

    // Get initial state from storage (defaults to ON).
    await this.checkState();

    logger.log('🚀 Starting message translation...');
    await this.startProcessing();
  }

  /**
   * Check current state from storage
   */
  async checkState() {
    const revision = this.stateRevision;
    if (!getExtensionContextId()) {
      logger.error('WebExtension runtime not available');
      this.isActive = true;
      return;
    }

    try {
      const stored = await extensionApi.storage.local.get([
        'translatorActive',
        'discordAutoTranslateAuthors',
        'discordAutoTranslateChannels'
      ]);
      if (revision !== this.stateRevision) return;
      this.isActive = stored?.translatorActive !== false;
      if (this.supportsAutoTranslate && stored?.discordAutoTranslateAuthors) {
        this.applyStoredAutoTranslateAuthors(stored.discordAutoTranslateAuthors, false);
      }
      if (this.supportsAutoTranslate && stored?.discordAutoTranslateChannels) {
        this.applyStoredAutoTranslateChannels(stored.discordAutoTranslateChannels, false);
      }
      logger.log(`📊 Current state: ${this.isActive ? 'ON' : 'OFF'}`);
    } catch (error) {
      logger.error('Error checking state:', error);
      if (revision !== this.stateRevision) return;
      this.isActive = true;
    }
  }

  /**
   * Set translator active state
   */
  setActive(isActive) {
    if (this.isActive === isActive) return;
    this.stateRevision = (this.stateRevision || 0) + 1;
    this.isActive = isActive;
    logger.log(`🔄 Translator ${isActive ? 'activated' : 'deactivated'}`);

    if (isActive) {
      if (this.currentChannelId && this.autoTranslateChannels?.has(this.currentChannelId)) {
        this.autoTranslateChannel = true;
        this.autoTranslateChannelBaseline = null;
      }
      this.startProcessing();
    } else {
      this.stopProcessing();
      this.resetAutoTranslate();
      this.cleanupTranslations();
      this.processedMessages.clear();
      document.querySelectorAll(`[${this.PROCESSED_ATTRIBUTE}]`).forEach(element => {
        element.removeAttribute(this.PROCESSED_ATTRIBUTE);
      });
    }
  }

  /**
   * Start processing messages
   */
  async startProcessing() {
    if (this.processingStarted || !this.isActive || this.context.isInvalid) return;
    this.processingStarted = true;
    this.messageObserver = new MutationObserver(records => {
      if (document.hidden) return;
      if (records.some(record => this.mutationTouchesMessages(record))) {
        this.scheduleProcessing();
      }
    });
    document.addEventListener('scroll', this.onPageChange, { capture: true, passive: true });
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.onAvatarClick ??= event => this.handleAvatarClick(event);
    document.addEventListener('click', this.onAvatarClick, true);
    window.addEventListener('resize', this.onPageChange, { passive: true });
    window.addEventListener('popstate', this.onPageChange);
    this.updateVisibility();
  }

  updateVisibility() {
    if (!this.processingStarted) return;
    if (document.hidden) {
      this.messageObserver.disconnect();
    } else {
      this.messageObserver.observe(document.body, {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['class', 'style', 'contenteditable']
      });
    }
    this.scheduleProcessing();
  }

  mutationTouchesMessages(record) {
    const selector = this.mutationSelector || '[class*="markup"], [id^="chat-messages-"], [id^="message-content-"], section[class*="title_"], [class*="toolbar_"]';
    const ownSelector = [this.FLAG_CONTAINER_CLASS, this.TRANSLATION_CLASS, this.CHANNEL_TOGGLE_CLASS, this.ORIGINAL_TOOLTIP_CLASS]
      .filter(Boolean).map(cls => `.${cls}`).join(', ');
    const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
    if (element?.closest(ownSelector)) return false;
    if (record.type !== 'childList') return !!element?.closest(selector);
    // Ignore our inserted icons and progressive translated text. A removed
    // translation still matters: Discord may have rebuilt its message DOM.
    const changed = [...record.addedNodes, ...record.removedNodes];
    const relevantNodes = changed.filter(node => !(node.nodeType === 1 &&
      node.matches(ownSelector) && ![...record.removedNodes].includes(node)));
    if (!relevantNodes.length) return false;
    if (element?.closest(selector)) return true;
    return relevantNodes.some(node => {
      return (node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))) ||
        (node.nodeType === 3 && !!element?.closest(selector));
    });
  }

  scheduleProcessing() {
    if (!this.processingStarted || !this.isActive || this.context.isInvalid) return;
    if (document.hidden) {
      if (this.processingTimer !== null) clearTimeout(this.processingTimer);
      this.processingTimer = null;
      return;
    }
    this.processingDirty = true;
    if (this.processingTimer !== null || this.isTranslating) return;
    this.processingTimer = setTimeout(() => {
      this.processingTimer = null;
      if (document.hidden || !this.processingStarted) return;
      this.processingDirty = false;
      void this.processMessages().catch(error => logger.error('Message update failed:', error));
    }, CONFIG.UPDATE_DEBOUNCE_MS);
  }

  stopProcessing() {
    this.processingStarted = false;
    this.processingDirty = false;
    if (this.processingTimer !== null) clearTimeout(this.processingTimer);
    this.processingTimer = null;
    this.hideOriginalBubble?.();
    this.messageObserver?.disconnect();
    this.messageObserver = null;
    document.removeEventListener('scroll', this.onPageChange, true);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('click', this.onAvatarClick, true);
    window.removeEventListener('resize', this.onPageChange);
    window.removeEventListener('popstate', this.onPageChange);
  }

  cacheTranslation(text, translation) {
    this.translationCache.delete(text);
    this.translationCache.set(text, translation);
    while (this.translationCache.size > CONFIG.MAX_CACHE_ENTRIES) {
      this.translationCache.delete(this.translationCache.keys().next().value);
    }
  }

  /**
   * Get unique ID for a message element
   * Uses Discord's message ID from parent container
   */
  getMessageId(markupElement) {
    // Try to find parent message container with ID
    let current = markupElement;
    while (current && current !== document.body) {
      // Discord message IDs are in format: chat-messages-{channelId}-{messageId}
      if (current.id && current.id.includes('chat-messages-')) {
        return current.id;
      }
      // Also check for message content ID
      if (current.id && current.id.startsWith('message-content-')) {
        return current.id;
      }
      current = current.parentElement;
    }

    // Fallback: use text content hash + position
    const text = markupElement.textContent.trim();
    const position = Array.from(document.querySelectorAll(
      `[class*="markup"]:not(.${this.TRANSLATION_CLASS})`
    )).indexOf(markupElement);
    return `msg-${this.simpleHash(text)}-${position}`;
  }

  /**
   * Simple hash function for text
   */
  simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
  }

  /**
   * Check if element is visible in viewport
   */
  isElementVisible(element) {
    const rect = element.getBoundingClientRect();
    const windowHeight = window.innerHeight || document.documentElement.clientHeight;
    const windowWidth = window.innerWidth || document.documentElement.clientWidth;

    // Element is visible if any part is in viewport
    const vertInView = (rect.top <= windowHeight) && ((rect.top + rect.height) >= 0);
    const horInView = (rect.left <= windowWidth) && ((rect.left + rect.width) >= 0);

    return vertInView && horInView;
  }

  /**
   * Get current Discord channel ID from URL or DOM
   */
  getCurrentChannelId() {
    // Method 1: From URL (guild channels and DMs)
    const urlMatch = window.location.pathname.match(/\/channels\/(?:@me|\d+)\/(\d+)/);
    if (urlMatch) {
      return urlMatch[1]; // Return channel ID
    }

    // Method 2: From DOM heading only (avoid matching injected toolbar button text)
    const channelName = document.querySelector(
      'section[class*="title_"] h1, section[class*="title_"] h2, [class*="title_"] h1, [class*="title_"] h2'
    );
    if (channelName) {
      return `channel-${this.simpleHash(channelName.textContent)}`;
    }

    return window.location.pathname || 'unknown-channel';
  }

  /**
   * Check if channel changed and reset processed messages if needed
   */
  checkChannelChange() {
    const newChannelId = this.getCurrentChannelId();

    if (this.currentChannelId !== newChannelId) {
      this.stateRevision = (this.stateRevision || 0) + 1;
      logger.log(`📺 Channel changed: ${this.currentChannelId || 'none'} → ${newChannelId}`);

      // Discord may reuse the original nodes when returning to a channel.
      this.currentChannelId = newChannelId;
      this.resetAutoTranslate();
      this.cleanupTranslations();
      // Clear processed messages (but keep translation cache for speed)
      this.processedMessages.clear();

      logger.log(`🗑️ Cleared processed messages (${this.translationCache.size} translations in cache)`);

      return true; // Channel changed
    }

    return false; // Same channel
  }

  /**
   * Keep Discord's consecutive messages under one header as one control, while
   * retaining separate translation state and API requests for every message.
   */
  collectMessageGroups(allMessages) {
    const byRow = new Map();
    for (const element of allMessages) {
      if (this.shouldSkipMessage(element) || !element.textContent.trim()) continue;
      const row = element.closest('[id^="chat-messages-"]');
      if (!row) continue;
      if (!byRow.has(row)) byRow.set(row, []);
      const messages = byRow.get(row);
      if (!messages.some(message => this.getMessageId(message) === this.getMessageId(element))) {
        messages.push(element);
      }
    }
    const groups = new Map();
    let key = null;
    let list = null;
    // Include attachment-only rows: their author headers still start a new block.
    for (const row of document.querySelectorAll('[id^="chat-messages-"]')) {
      if (row.parentElement !== list ||
          row.matches?.('[class*="groupStart"]') ||
          row.querySelector('[id^="message-username-"], [class*="groupStart"]') || !key) {
        key = row;
        list = row.parentElement;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(...(byRow.get(row) || []));
    }
    return groups;
  }

  async addGroupedFlagIcons(allMessages) {
    const groups = this.collectMessageGroups(allMessages);
    for (const [key, group] of this.messageGroups) {
      if (!groups.get(key)?.length) {
        group.container.remove();
        this.messageGroups.delete(key);
      }
    }
    for (const [key, messages] of groups) {
      if (!messages.length) continue;
      let group = this.messageGroups.get(key);
      const translatable = new Set(messages.filter(element => this.extractCleanText(element)));
      if (!translatable.size) {
        group?.container.remove();
        this.messageGroups.delete(key);
        continue;
      }
      // Put the one control beside a visible message, even when the header is
      // above the viewport. Translated originals themselves have display:none.
      const anchor = messages.find(element => {
        const state = this.messageTranslations.get(this.getMessageId(element));
        return this.isElementVisible(state?.showingTranslation ? state.translatedElement : element);
      });
      if (!group && !anchor) continue;
      if (!group) {
        const container = this.createFlagIcon(anchor, this.getMessageId(anchor));
        if (!container) continue;
        group = { container, icon: container.firstElementChild, messages,
          running: false, showingTranslation: true, error: false };
        group.icon.translationGroup = group;
        this.messageGroups.set(key, group);
      }
      group.key = key;
      group.author = this.supportsAutoTranslate ? this.getGroupAuthor(key) : null;
      group.messages = messages;
      group.translatable = translatable;
      if (anchor && (group.container.parentElement !== anchor.parentElement || !group.container.isConnected)) {
        anchor.parentElement.insertBefore(group.container, anchor.nextSibling);
      }
      for (const element of messages) {
        const state = this.messageTranslations.get(this.getMessageId(element));
        if (state) {
          state.icon = group.icon;
          if (state.showingTranslation !== group.showingTranslation) {
            this.setTranslationVisible(state, group.showingTranslation);
          }
        }
      }
      this.refreshGroupIcon(group);
    }
    this.autoTranslateNewMessages(allMessages);
  }

  extractNumericMessageId(messageId) {
    const match = String(messageId || '').match(/(\d+)$/);
    return match ? BigInt(match[1]) : null;
  }

  captureAutoTranslateBaseline(allMessages) {
    const messages = allMessages || document.querySelectorAll(this.messageSelector ||
      `[class*="markup"]:not(.${this.TRANSLATION_CLASS})`
    );
    const seenIds = new Set();
    let maxNumericId = null;
    for (const element of messages) {
      if (this.shouldSkipMessage(element) || !element.textContent?.trim()) continue;
      const id = this.getMessageId(element);
      seenIds.add(id);
      const num = this.extractNumericMessageId(id);
      if (num !== null && (maxNumericId === null || num > maxNumericId)) {
        maxNumericId = num;
      }
    }
    return { maxNumericId, seenIds };
  }

  isMessageAfterBaseline(messageId, baseline) {
    if (!baseline || baseline.seenIds.has(messageId)) return false;
    const num = this.extractNumericMessageId(messageId);
    if (num !== null && baseline.maxNumericId !== null) {
      return num > baseline.maxNumericId;
    }
    return true;
  }

  getGroupAuthor(row) {
    if (!row?.querySelector) return null;
    const isIgnored = el => !!(el?.closest?.('[class*="repliedMessage"], [class*="embed"]'));
    const usernameEl = row.querySelector('[id^="message-username-"], [class*="username_"]');
    const label = usernameEl && !isIgnored(usernameEl) ? (usernameEl.textContent?.trim() || '') : '';
    const avatarEl = row.querySelector('img[class^="avatar_"], img[class*=" avatar_"]');
    const avatarSrc = avatarEl && !isIgnored(avatarEl) ? (avatarEl.getAttribute?.('src') || avatarEl.src || '') : '';
    const userMatch = String(avatarSrc).match(/\/(?:avatars|users)\/(\d+)\//);
    const id = userMatch ? `user:${userMatch[1]}` : (label ? `name:${label.toLowerCase()}` : null);
    if (!id) return null;
    return { id, label: label || 'this author' };
  }

  findChannelToolbar() {
    return document.querySelector?.('section[class*="title_"] [class*="toolbar_"], [class*="title_"] [class*="toolbar_"], [class*="toolbar_"]') || null;
  }

  ensureChannelAutoToggle() {
    if (!this.supportsAutoTranslate || !this.isActive || this.context?.isInvalid) {
      this.removeChannelAutoToggle();
      return;
    }
    const toolbar = this.findChannelToolbar();
    if (!toolbar) return;
    if (!this.channelAutoToggle) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = this.CHANNEL_TOGGLE_CLASS;
      button.innerHTML = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor" aria-hidden="true"><path opacity="0.6" d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/></svg><span>Auto</span>`;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleChannelAutoTranslate();
      });
      this.channelAutoToggle = button;
    }
    const targetParent = toolbar.parentElement || toolbar;
    const referenceNode = toolbar.parentElement ? toolbar : toolbar.firstChild;
    if (this.channelAutoToggle.parentElement !== targetParent || !this.channelAutoToggle.isConnected) {
      targetParent.insertBefore(this.channelAutoToggle, referenceNode);
    }
    this.refreshChannelAutoToggle();
  }

  refreshChannelAutoToggle() {
    if (!this.channelAutoToggle) return;
    const active = !!this.autoTranslateChannel;
    this.channelAutoToggle.classList.toggle('active', active);
    this.channelAutoToggle.setAttribute('aria-pressed', String(active));
    const label = active
      ? 'Auto-translate new messages in this channel (ON)'
      : 'Auto-translate new messages in this channel (OFF)';
    this.channelAutoToggle.title = label;
    this.channelAutoToggle.setAttribute('aria-label', label);
  }

  removeChannelAutoToggle() {
    this.channelAutoToggle?.remove?.();
    this.channelAutoToggle = null;
  }

  applyStoredAutoTranslateChannels(storedList, syncCurrent = false) {
    if (!this.supportsAutoTranslate) return;
    const channels = (this.autoTranslateChannels ??= new Set());
    channels.clear();
    if (Array.isArray(storedList)) {
      for (const id of storedList) {
        if (typeof id === 'string' && id && id !== 'unknown-channel') {
          channels.add(id);
        }
      }
    }
    if (syncCurrent) {
      const channelId = this.currentChannelId || this.getCurrentChannelId();
      const shouldBeActive = Boolean(this.isActive && channelId && channels.has(channelId));
      if (shouldBeActive && !this.autoTranslateChannel) {
        this.autoTranslateChannel = true;
        this.autoTranslateChannelBaseline = this.captureAutoTranslateBaseline();
      } else if (!shouldBeActive && this.autoTranslateChannel) {
        this.autoTranslateChannel = false;
        this.autoTranslateChannelBaseline = null;
      }
      this.refreshChannelAutoToggle();
    }
  }

  async saveAutoTranslateChannels() {
    if (!this.supportsAutoTranslate || !extensionApi?.storage?.local?.set) return;
    try {
      await extensionApi.storage.local.set({
        discordAutoTranslateChannels: [...(this.autoTranslateChannels || [])]
      });
    } catch (error) {
      logger.error('Error saving auto-translate channels:', error);
    }
  }

  toggleChannelAutoTranslate() {
    if (!this.supportsAutoTranslate || !this.isActive || this.context?.isInvalid) return;
    const channelId = this.currentChannelId || this.getCurrentChannelId();
    const channels = (this.autoTranslateChannels ??= new Set());
    this.autoTranslateChannel = !this.autoTranslateChannel;
    if (this.autoTranslateChannel) {
      if (channelId && channelId !== 'unknown-channel') channels.add(channelId);
      this.autoTranslateChannelBaseline = this.captureAutoTranslateBaseline();
    } else {
      if (channelId) channels.delete(channelId);
      this.autoTranslateChannelBaseline = null;
    }
    this.refreshChannelAutoToggle();
    void this.saveAutoTranslateChannels();
  }

  applyStoredAutoTranslateAuthors(storedMap, captureNewBaseline = false) {
    if (!this.supportsAutoTranslate) return;
    const authors = (this.autoTranslateAuthors ??= new Map());
    const next = (storedMap && typeof storedMap === 'object' && !Array.isArray(storedMap)) ? storedMap : {};
    for (const id of [...authors.keys()]) {
      if (!Object.prototype.hasOwnProperty.call(next, id)) {
        authors.delete(id);
      }
    }
    let baseline = null;
    for (const [id, rawLabel] of Object.entries(next)) {
      if (!id || typeof rawLabel !== 'string') continue;
      const label = rawLabel.trim() || 'this author';
      if (authors.has(id)) {
        authors.get(id).label = label;
      } else if (captureNewBaseline) {
        baseline ??= this.captureAutoTranslateBaseline();
        authors.set(id, { label, maxNumericId: baseline.maxNumericId, seenIds: new Set(baseline.seenIds) });
      } else {
        authors.set(id, { label, maxNumericId: null, seenIds: null });
      }
    }
  }

  async saveAutoTranslateAuthors() {
    if (!this.supportsAutoTranslate || !extensionApi?.storage?.local?.set) return;
    const serialized = {};
    for (const [id, entry] of this.autoTranslateAuthors?.entries() || []) {
      serialized[id] = entry.label;
    }
    try {
      await extensionApi.storage.local.set({ discordAutoTranslateAuthors: serialized });
    } catch (error) {
      logger.error('Error saving auto-translate authors:', error);
    }
  }

  async toggleAuthorAutoTranslate(group) {
    if (!this.supportsAutoTranslate || !this.isActive || this.context?.isInvalid || !group) return;
    const author = group.author || this.getGroupAuthor(group.key);
    if (!author) return;
    const authors = (this.autoTranslateAuthors ??= new Map());
    if (authors.has(author.id)) {
      authors.delete(author.id);
      this.refreshAllGroupIcons();
      void this.saveAutoTranslateAuthors();
      return;
    }
    const baseline = this.captureAutoTranslateBaseline();
    authors.set(author.id, { label: author.label, ...baseline });
    this.refreshAllGroupIcons();
    void this.saveAutoTranslateAuthors();
    await this.translateMessageGroup(group, { auto: true, showIfTranslated: true });
  }

  resetAutoTranslate() {
    this.autoTranslateChannel = Boolean(
      this.isActive && this.currentChannelId && this.autoTranslateChannels?.has(this.currentChannelId)
    );
    this.autoTranslateChannelBaseline = null;
    this.autoTranslatedIds?.clear();
    // Keep persisted authors across channel switches and disables, but reset their per-channel baselines.
    for (const entry of this.autoTranslateAuthors?.values() || []) {
      entry.maxNumericId = null;
      entry.seenIds = null;
    }
    this.refreshChannelAutoToggle();
    this.refreshAllGroupIcons();
  }

  refreshAllGroupIcons() {
    for (const group of this.messageGroups?.values() || []) {
      this.refreshGroupIcon(group);
    }
  }

  autoTranslateNewMessages(allMessages) {
    if (!this.supportsAutoTranslate || !this.isActive || this.context?.isInvalid) return;
    if (this.autoTranslateChannel && !this.autoTranslateChannelBaseline) {
      this.autoTranslateChannelBaseline = this.captureAutoTranslateBaseline(allMessages);
    }
    const hasChannel = !!(this.autoTranslateChannel && this.autoTranslateChannelBaseline);
    const hasAuthors = (this.autoTranslateAuthors?.size || 0) > 0;
    if (!hasChannel && !hasAuthors) return;
    // Initialize per-channel baselines for persisted authors after reload or channel switch.
    if (hasAuthors) {
      let needsBaseline = false;
      for (const entry of this.autoTranslateAuthors.values()) {
        if (entry.seenIds === null || entry.seenIds === undefined) {
          needsBaseline = true;
          break;
        }
      }
      if (needsBaseline) {
        const baseline = this.captureAutoTranslateBaseline(allMessages);
        for (const entry of this.autoTranslateAuthors.values()) {
          if (entry.seenIds === null || entry.seenIds === undefined) {
            entry.maxNumericId = baseline.maxNumericId;
            entry.seenIds = new Set(baseline.seenIds);
          }
        }
      }
    }
    const attempted = (this.autoTranslatedIds ??= new Set());
    for (const group of this.messageGroups.values()) {
      const authorBaseline = group.author ? this.autoTranslateAuthors?.get(group.author.id) : null;
      if (!hasChannel && !authorBaseline) continue;
      const newIds = [];
      for (const element of group.messages) {
        if (!group.translatable?.has(element)) continue;
        const id = this.getMessageId(element);
        if (this.messageTranslations.has(id) || attempted.has(id)) continue;
        const isNew =
          (hasChannel && this.isMessageAfterBaseline(id, this.autoTranslateChannelBaseline)) ||
          (authorBaseline && this.isMessageAfterBaseline(id, authorBaseline));
        if (isNew) {
          attempted.add(id);
          newIds.push(id);
        }
      }
      if (newIds.length) {
        void this.translateMessageGroup(group, { auto: true, messageIds: new Set(newIds) })
          .catch(error => logger.error('Auto-translation failed:', error));
      }
    }
  }

  handleAvatarClick(event) {
    if (!this.isActive || this.context.isInvalid || event.defaultPrevented ||
        event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const avatar = event.target?.closest?.('img[class^="avatar_"], img[class*=" avatar_"]');
    if (!avatar || avatar.closest('[class*="repliedMessage"], [class*="embed"]')) return;
    const row = avatar.closest('[id^="chat-messages-"]');
    const group = this.messageGroups.get(row);
    if (!group || group.avatarClicked || !group.container.isConnected) return;
    group.avatarClicked = true;
    // Once translation has started, further avatar clicks belong to Discord.
    if (group.running || group.messages.every(element =>
      this.messageTranslations.get(this.getMessageId(element))?.complete ||
      !group.translatable.has(element))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void this.translateMessageGroup(group).catch(error => logger.error('Avatar translation failed:', error));
  }

  refreshGroupIcon(group) {
    const complete = group.messages.every(element =>
      this.messageTranslations.get(this.getMessageId(element))?.complete || !group.translatable.has(element));
    const authorAuto = !!(this.supportsAutoTranslate && group.author && this.autoTranslateAuthors?.has(group.author.id));
    this.setFlagStatus(group.icon, group.running ? 'loading' : group.error ? 'error' : complete ? 'done' : 'idle');
    group.icon.classList.toggle('translated', group.showingTranslation && complete);
    group.icon.classList.toggle('auto-translate-active', authorAuto);
    group.container?.classList?.toggle('auto-translate-active', authorAuto);
    const baseTitle = group.running ? 'Translating messages… Click to toggle originals' :
      group.error ? 'Some messages failed. Click to retry.' :
      !complete ? 'Translate messages in this group' :
      group.showingTranslation ? 'Show originals' : 'Show translations';
    group.icon.title = (this.supportsAutoTranslate && group.author)
      ? (authorAuto
        ? `${baseTitle} (Auto-translating ${group.author.label} — double-click to turn off)`
        : `${baseTitle} (Double-click to auto-translate ${group.author.label})`)
      : baseTitle;
    group.icon.setAttribute('aria-label', group.icon.title);
    group.icon.setAttribute('aria-pressed', String(group.showingTranslation &&
      group.messages.some(element => this.messageTranslations.has(this.getMessageId(element)))));
  }

  async translateMessageGroup(group, options = {}) {
    if (!this.isActive || this.context.isInvalid) return;
    const isAuto = options.auto === true;
    const targetIds = options.messageIds || null;
    if (group.running) {
      if (isAuto) {
        if (targetIds) {
          group.queuedAutoIds ??= new Set();
          for (const id of targetIds) group.queuedAutoIds.add(id);
        }
        return;
      }
      group.showingTranslation = !group.showingTranslation;
      for (const element of group.messages) {
        const state = this.messageTranslations.get(this.getMessageId(element));
        if (state && !this.isMessageBeingEdited(element)) this.setTranslationVisible(state, group.showingTranslation);
      }
      this.refreshGroupIcon(group);
      return;
    }
    const pending = group.messages.filter(element => {
      const id = this.getMessageId(element);
      return !this.messageTranslations.get(id)?.complete && group.translatable.has(element) &&
        (!targetIds || targetIds.has(id));
    });
    if (!pending.length) {
      if (isAuto) {
        if (options.showIfTranslated && !group.showingTranslation) {
          group.showingTranslation = true;
          for (const element of group.messages) {
            const state = this.messageTranslations.get(this.getMessageId(element));
            if (state && !this.isMessageBeingEdited(element)) this.setTranslationVisible(state, true);
          }
          this.refreshGroupIcon(group);
        }
        return;
      }
      group.showingTranslation = !group.showingTranslation;
      for (const element of group.messages) {
        const state = this.messageTranslations.get(this.getMessageId(element));
        if (state && !this.isMessageBeingEdited(element)) this.setTranslationVisible(state, group.showingTranslation);
      }
      this.refreshGroupIcon(group);
      return;
    }
    group.running = true;
    group.error = false;
    group.showingTranslation = true;
    for (const element of group.messages) {
      const state = this.messageTranslations.get(this.getMessageId(element));
      if (state) this.setTranslationVisible(state, true);
    }
    const revision = this.stateRevision;
    this.refreshGroupIcon(group);
    try {
      let queue = pending;
      while (queue.length) {
        for (const element of queue) {
          if (!this.isActive || this.context.isInvalid || revision !== this.stateRevision ||
              !group.container.isConnected) break;
          if (!element.isConnected || this.isMessageBeingEdited(element)) continue;
          await this.translateSingleMessage(element, this.getMessageId(element), group.icon, true);
          if (!this.messageTranslations.get(this.getMessageId(element))?.complete) group.error = true;
          this.refreshGroupIcon(group);
        }
        if (!this.isActive || this.context.isInvalid || revision !== this.stateRevision ||
            !group.container.isConnected || !group.queuedAutoIds?.size) break;
        const nextIds = new Set(group.queuedAutoIds);
        group.queuedAutoIds.clear();
        queue = group.messages.filter(element => {
          const id = this.getMessageId(element);
          return nextIds.has(id) && !this.messageTranslations.get(id)?.complete && group.translatable.has(element);
        });
      }
    } finally {
      group.queuedAutoIds?.clear();
      group.running = false;
      this.refreshGroupIcon(group);
    }
  }

  /**
   * Check if message is being edited
   */
  isMessageBeingEdited(messageElement) {
    // Text inside an editor may use the same `markup` class as a sent
    // message. Never treat it as a message to translate.
    if (messageElement.closest?.('textarea, input, [contenteditable], [role="textbox"]')) {
      return true;
    }

    // Check if the message element itself contains edit fields
    if (messageElement.querySelector('textarea, input, [contenteditable], [role="textbox"]')) {
      return true;
    }

    // Check parent message container
    let parent = messageElement.parentElement;
    let depth = 0;
    while (parent && parent !== document.body && depth < 10) {
      // Check if this is a message container
      if (parent.role === 'article' || parent.classList?.contains('message')) {
        // Check if it contains edit fields
        if (parent.querySelector('textarea, input, [contenteditable], [role="textbox"]')) {
          return true;
        }
        break; // Found message container, stop searching
      }
      parent = parent.parentElement;
      depth++;
    }

    return false;
  }

  /**
   * Check if message should be skipped (embeds, replies, etc.)
   */
  shouldSkipMessage(messageElement) {
    const messageId = this.getMessageId(messageElement);

    // Skip messages being edited
    if (this.isMessageBeingEdited(messageElement)) {
      logger.debug(`⏭️ Skipping message being edited [${messageId}]`);
      return true;
    }

    // Skip embeds
    let current = messageElement.parentElement;
    while (current && current !== document.body) {
      const classList = current.classList ? Array.from(current.classList).join(' ') : '';
      const className = current.className || '';

      if (classList.includes('embed') ||
          classList.includes('messageAccessories') ||
          classList.includes('container') && classList.includes('embedWrapper') ||
          className.includes('embed') ||
          current.id?.includes('message-accessories')) {
        logger.debug(`⏭️ Skipping embed element [${messageId}]`);
        return true;
      }
      current = current.parentElement;
    }

    // Skip replies/quotes
    let parent = messageElement.parentElement;
    while (parent && parent !== document.body) {
      const classList = parent.classList ? Array.from(parent.classList).join(' ') : '';
      if (classList.includes('repliedMessage') ||
          classList.includes('repliedText') ||
          parent.id?.startsWith('message-reply-context')) {
        logger.debug(`⏭️ Skipping quoted/reply element [${messageId}]`);
        return true;
      }
      parent = parent.parentElement;
    }

    return false;
  }

  /**
   * Create and insert a clickable translation icon next to a message
   */
  createFlagIcon(messageElement, messageId) {
    try {
      if (this.isMessageBeingEdited(messageElement)) return null;
      logger.debug(`Creating flag icon for message [${messageId}]`);
      
      const targetParent = messageElement.parentElement;
      if (!targetParent) {
        logger.debug(`No parent found for message [${messageId}]`);
        return null;
      }
      
      const flagContainer = this.createFlagElement(messageElement, messageId);
      
      // Simply add the flag after the message element as a sibling
      // DO NOT wrap or move the original message element to avoid conflicts with Discord's edit functionality
      if (messageElement.nextSibling) {
        targetParent.insertBefore(flagContainer, messageElement.nextSibling);
      } else {
        targetParent.appendChild(flagContainer);
      }
      
      logger.debug(`Flag icon placed for [${messageId}]`);
      return flagContainer;

    } catch (error) {
      logger.error(`Error creating flag icon for message [${messageId}]:`, error);
      return null;
    }
  }
  
  /**
   * Create the flag icon element
   */
  createFlagElement(messageElement, messageId) {
    const flagContainer = document.createElement('span');
    flagContainer.className = this.FLAG_CONTAINER_CLASS;
    
    const flagIcon = document.createElement('button');
    flagIcon.className = this.FLAG_ICON_CLASS;
    flagIcon.title = 'Translate message';
    flagIcon.setAttribute('aria-label', flagIcon.title);
    flagIcon.setAttribute('aria-pressed', 'false');
    flagIcon.setAttribute('data-message-id', messageId);
    
    this.setFlagStatus(flagIcon, 'idle');
    
    // Add click / double-click handlers
    let clickTimer = null;
    const runSingleClick = () => {
      if (flagIcon.translationGroup) {
        void this.translateMessageGroup(flagIcon.translationGroup);
      } else {
        void this.translateSingleMessage(messageElement, messageId, flagIcon);
      }
    };
    flagIcon.addEventListener('mouseenter', () => {
      this.showOriginalBubbleForIcon(flagIcon);
    });
    flagIcon.addEventListener('mouseleave', () => {
      this.scheduleHideOriginalBubble();
    });
    flagIcon.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.hideOriginalBubble();
      if (!this.supportsAutoTranslate || !flagIcon.translationGroup || event.detail === 0) {
        runSingleClick();
      } else if (event.detail === 1) {
        if (clickTimer !== null) clearTimeout(clickTimer);
        clickTimer = setTimeout(() => {
          clickTimer = null;
          runSingleClick();
        }, CONFIG.DBLCLICK_DELAY_MS);
      }
    });
    flagIcon.addEventListener('dblclick', (event) => {
      if (!this.supportsAutoTranslate || !flagIcon.translationGroup) return;
      event.preventDefault();
      event.stopPropagation();
      this.hideOriginalBubble();
      if (clickTimer !== null) {
        clearTimeout(clickTimer);
        clickTimer = null;
      }
      void this.toggleAuthorAutoTranslate(flagIcon.translationGroup);
    });
    
    flagContainer.appendChild(flagIcon);
    return flagContainer;
  }

  /**
   * Translate a single message when flag is clicked
   */
  async translateSingleMessage(messageElement, messageId, flagIcon, fromGroup = false) {
    if (this.isActive === false || this.context?.isInvalid) return;
    const revision = this.stateRevision;
    const originalText = messageElement.textContent;
    const isCurrent = () => this.isActive !== false && revision === this.stateRevision &&
      !this.context?.isInvalid && (!fromGroup || (messageElement.isConnected &&
        messageElement.textContent === originalText && !this.isMessageBeingEdited(messageElement)));
    if (this.messageTranslations.has(messageId)) {
      this.toggleTranslation(messageId);
      return;
    }
    if (!fromGroup && flagIcon.classList.contains('translating')) return;
    try {
      logger.log(`🔄 Translating message on demand [${messageId}]`);
      
      // Further clicks only toggle visibility without calling the translator again.
      if (this.messageTranslations.has(messageId)) {
        this.toggleTranslation(messageId);
        return;
      }

      this.setFlagStatus(flagIcon, 'loading');
      flagIcon.title = 'Translating…';
      flagIcon.setAttribute('aria-label', flagIcon.title);
      
      // Extract translatable text while preserving emojis
      const payload = (this.extractCleanText !== DiscordTranslator.prototype.extractCleanText)
        ? { text: this.extractCleanText(messageElement), leading: [], trailing: [], inline: new Map() }
        : this.extractTranslatablePayload(messageElement);
      const textContent = payload.text;
      if (!textContent || textContent.trim().length === 0) {
        logger.debug(`⏭️ No text to translate [${messageId}]`);
        this.setFlagStatus(flagIcon, 'idle');
        flagIcon.title = 'No text to translate';
        flagIcon.setAttribute('aria-label', flagIcon.title);
        return;
      }

      // Check cache first
      if (this.translationCache.has(textContent)) {
        const cachedTranslation = this.translationCache.get(textContent);
        this.displaySingleTranslation(messageElement, cachedTranslation, messageId, flagIcon, true, payload);
        logger.log(`✅ Message [${messageId}] translated from cache`);
        return;
      }

      // Translate using API
      // Keep the original layout until the full translation is ready.
      const translation = await this.translateText(textContent);
      if (!isCurrent()) return;
      if (translation && translation.trim().length > 0) {
        // Cache translation
        this.cacheTranslation(textContent, translation);
        
        // Display translation
        if (this.messageTranslations.has(messageId)) {
          this.updateTranslation(messageId, translation, true);
        } else if (messageElement.isConnected) {
          this.displaySingleTranslation(messageElement, translation, messageId, flagIcon, true, payload);
        }
        this.setFlagStatus(flagIcon, 'done');
        logger.log(`✅ Message [${messageId}] translated successfully`);
      } else {
        throw new Error('Empty translation received');
      }

    } catch (error) {
      if (!isCurrent()) return;
      const state = this.messageTranslations.get(messageId);
      if (state && !state.complete) {
        this.restoreTranslation(state, false);
        this.messageTranslations.delete(messageId);
      }
      logger.error(`❌ Error translating message [${messageId}]:`, error);
      this.setFlagStatus(flagIcon, 'error');
      flagIcon.title = `Translation error: ${error.message}. Click to retry.`;
      flagIcon.setAttribute('aria-label', flagIcon.title);

    }
  }

  getStripSelector() {
    return (
      '[class*="repliedMessage"], ' +
      '[class*="repliedText"], ' +
      '[class*="embed"], ' +
      '[class*="edited_"], ' +
      'video, audio'
    );
  }

  getPreserveSelector() {
    return (
      '[class*="codeContainer"], ' +
      '[class*="codeBlock"], ' +
      'pre, code, ' +
      '[class*="emojiContainer"], ' +
      'img[class*="emoji"], ' +
      '[class*="mention"], ' +
      '[class*="timestamp_"], ' +
      'time'
    );
  }

  /**
   * Extract clean translatable text while preserving code, mentions, timestamps, and emojis
   */
  extractTranslatablePayload(element) {
    if (typeof element?.cloneNode !== 'function') {
      return { text: this.extractCleanText(element), leading: [], trailing: [], inline: new Map() };
    }
    const clone = element.cloneNode(true);
    clone.querySelectorAll(this.getStripSelector()).forEach(el => el.remove());

    const preserveSelector = this.getPreserveSelector();
    const emojis = [];
    const preservedNodes = clone.querySelectorAll?.(preserveSelector) || [];
    preservedNodes.forEach(el => {
      if (el.parentElement?.closest?.(preserveSelector)) return;
      const idx = emojis.length;
      emojis.push({ type: 'node', node: el.cloneNode(true) });
      if (typeof el.replaceWith === 'function') {
        el.replaceWith(`⟦${idx}⟧`);
      } else {
        el.remove();
      }
    });

    clone.querySelectorAll?.('svg, img:not([class*="emoji"])')?.forEach(el => el.remove());

    let text = clone.textContent || '';
    text = text.replace(/(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)/gu, match => {
      const idx = emojis.length;
      emojis.push({ type: 'text', text: match });
      return `⟦${idx}⟧`;
    });

    text = this.filterFormattedText(text);
    if (!text) {
      return { text: '', leading: [], trailing: [], inline: new Map() };
    }

    const leading = [];
    let leadMatch;
    while ((leadMatch = text.match(/^(\s*)⟦(\d+)⟧(\s*)/))) {
      const idx = Number(leadMatch[2]);
      if (emojis[idx]) {
        leading.push({ emoji: emojis[idx], trailingSpace: Boolean(leadMatch[3]) });
      }
      text = text.slice(leadMatch[0].length);
    }

    const trailing = [];
    let trailMatch;
    while ((trailMatch = text.match(/(\s*)⟦(\d+)⟧(\s*)$/))) {
      const idx = Number(trailMatch[2]);
      if (emojis[idx]) {
        trailing.unshift({ emoji: emojis[idx], leadingSpace: Boolean(trailMatch[1]) });
      }
      text = text.slice(0, trailMatch.index);
    }

    text = text.trim();
    if (!/\p{L}/u.test(text.replace(/⟦\s*\d+\s*⟧/g, ''))) {
      return { text: '', leading: [], trailing: [], inline: new Map() };
    }

    const inline = new Map();
    for (const match of text.matchAll(/⟦(\d+)⟧/g)) {
      const idx = Number(match[1]);
      if (emojis[idx]) inline.set(idx, emojis[idx]);
    }

    return { text, leading, trailing, inline };
  }

  /**
   * Extract clean text from message element
   */
  extractCleanText(element) {
    return this.extractTranslatablePayload(element).text;
  }

  /**
   * Filter out formatted, technical, and non-translatable content
   */
  filterFormattedText(rawText) {
    let text = String(rawText || '');
    // Strip fenced and inline code
    text = text.replace(/```[\s\S]*?```/g, ' ');
    text = text.replace(/`[^`\n]+`/g, ' ');
    // Strip URLs and raw Discord tokens (mentions, timestamps, custom emoji)
    text = text.replace(/https?:\/\/[^\s]+/g, '');
    text = text.replace(/\bwww\.[^\s]+/g, '');
    text = text.replace(/<@!?\d+>|<@&\d+>|<#\d+>|<t:\d+(?::[tTdDfFR])?>|<a?:\w+:\d+>/g, '');

    const filteredLines = text.split('\n').filter(line => {
      if (/^\s*[{}\[\],]+\s*$/.test(line)) return false;
      if (/^\s*"[^"]+"\s*:\s*.+$/.test(line)) return false;
      if (/^\s*at\s+\S+\s*\(.*\)\s*$/.test(line)) return false;
      if (/^\s*File\s+"[^"]+",\s+line\s+\d+/.test(line)) return false;
      if (/^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(line)) return false;
      if (/^\s*\[(INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b/i.test(line)) return false;
      if (/^\s*[$#>]\s+\S+/.test(line)) return false;
      if (/^\s*(?:[A-Za-z]:\\|\/(?:usr|etc|var|home|opt|tmp|bin|dev|proc)\/)\S*\s*$/.test(line)) return false;
      if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) return false;
      return true;
    });

    const cleaned = filteredLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!/\p{L}/u.test(cleaned.replace(/⟦\s*\d+\s*⟧/g, ''))) return '';
    return cleaned;
  }

  /**
   * Translate text using the API
   */
  async translateText(text, onProgress) {
    return TranslationService.translate(text, onProgress);
  }

  renderTranslationContent(translationElement, translatedText, emojiPayload) {
    if (!emojiPayload ||
        (!emojiPayload.leading?.length && !emojiPayload.trailing?.length && !(emojiPayload.inline?.size > 0))) {
      translationElement.textContent = translatedText;
      return;
    }

    if (typeof translationElement.replaceChildren === 'function') {
      translationElement.replaceChildren();
    } else {
      translationElement.textContent = '';
    }

    const appendText = str => {
      if (!str) return;
      translationElement.appendChild(document.createTextNode(str));
    };
    const appendEmoji = entry => {
      if (entry.type === 'node') {
        translationElement.appendChild(entry.node.cloneNode(true));
      } else {
        appendText(entry.text);
      }
    };

    for (const item of emojiPayload.leading || []) {
      appendEmoji(item.emoji);
      if (item.trailingSpace) appendText(' ');
    }

    const usedInline = new Set();
    let cursor = 0;
    const text = String(translatedText || '');
    for (const match of text.matchAll(/⟦\s*(\d+)\s*⟧/g)) {
      appendText(text.slice(cursor, match.index));
      const idx = Number(match[1]);
      const emoji = emojiPayload.inline?.get(idx);
      if (emoji) {
        appendEmoji(emoji);
        usedInline.add(idx);
      }
      cursor = match.index + match[0].length;
    }
    appendText(text.slice(cursor));

    for (const [idx, emoji] of emojiPayload.inline?.entries() || []) {
      if (!usedInline.has(idx)) {
        appendText(' ');
        appendEmoji(emoji);
      }
    }

    for (const item of emojiPayload.trailing || []) {
      if (item.leadingSpace) appendText(' ');
      appendEmoji(item.emoji);
    }
  }

  /**
   * Display the translation in place; keep the original node untouched for Discord.
   */
  displaySingleTranslation(messageElement, translatedText, messageId, flagIcon, complete = true, emojiPayload = null) {
    if (!messageElement?.isConnected || !messageElement.parentElement) {
      throw new Error('The message is no longer on the page.');
    }
    if (this.isMessageBeingEdited(messageElement)) {
      throw new Error('Cannot toggle the translation while editing the message.');
    }
    if (this.messageTranslations.has(messageId)) return;

    const translationElement = document.createElement(messageElement.tagName.toLowerCase());
    translationElement.className = `${messageElement.className} ${this.TRANSLATION_CLASS}`.trim();
    translationElement.style.cssText = messageElement.style.cssText;
    this.renderTranslationContent(translationElement, translatedText, emojiPayload);
    translationElement.setAttribute('lang', 'cs');
    translationElement.setAttribute('data-message-id', messageId);
    messageElement.parentElement.insertBefore(translationElement, messageElement);

    const originalDisplay = messageElement.style.getPropertyValue('display');
    const originalPriority = messageElement.style.getPropertyPriority('display');
    const state = {
      text: messageElement.textContent.trim(),
      translation: translatedText,
      emojiPayload,
      element: messageElement,
      translatedElement: translationElement,
      originalDisplay,
      originalPriority,
      icon: flagIcon,
      showingTranslation: false,
      complete,
      timestamp: Date.now()
    };
    this.messageTranslations.set(messageId, state);
    this.setTranslationVisible(state, true);
  }

  applyTranslationDisplay(state, showTranslation) {
    if (showTranslation) {
      state.element.style.setProperty('display', 'none', 'important');
      state.translatedElement.hidden = false;
    } else {
      if (state.originalDisplay) {
        state.element.style.setProperty('display', state.originalDisplay, state.originalPriority);
      } else {
        state.element.style.removeProperty('display');
      }
      state.translatedElement.hidden = true;
    }
  }

  cancelHideOriginalBubble() {
    if (this.bubbleHideTimer !== null && this.bubbleHideTimer !== undefined) {
      clearTimeout(this.bubbleHideTimer);
      this.bubbleHideTimer = null;
    }
  }

  scheduleHideOriginalBubble() {
    this.cancelHideOriginalBubble();
    if (!this.activeOriginalBubble) return;
    this.bubbleHideTimer = setTimeout(() => {
      this.bubbleHideTimer = null;
      this.hideOriginalBubble();
    }, CONFIG.BUBBLE_HIDE_DELAY_MS);
  }

  hideOriginalBubble() {
    this.cancelHideOriginalBubble();
    if (this.onBubbleScroll) {
      document.removeEventListener?.('scroll', this.onBubbleScroll, true);
      this.onBubbleScroll = null;
    }
    this.activeOriginalBubble?.remove?.();
    this.activeOriginalBubble = null;
    this.activeOriginalBubbleIcon = null;
  }

  getTranslatedStatesForIcon(flagIcon) {
    if (flagIcon?.translationGroup) {
      return flagIcon.translationGroup.messages
        .map(el => this.messageTranslations.get(this.getMessageId(el)))
        .filter(s => s?.showingTranslation && s.element?.isConnected);
    }
    const id = flagIcon?.getAttribute?.('data-message-id');
    const state = id ? this.messageTranslations.get(id) : null;
    return (state?.showingTranslation && state.element?.isConnected) ? [state] : [];
  }

  showOriginalBubbleForIcon(flagIcon) {
    if (!this.isActive || this.context?.isInvalid || !document?.body) return;
    this.cancelHideOriginalBubble();
    const states = this.getTranslatedStatesForIcon(flagIcon);
    if (!states.length) {
      if (this.activeOriginalBubbleIcon === flagIcon) this.hideOriginalBubble();
      return;
    }
    if (this.activeOriginalBubble && this.activeOriginalBubbleIcon === flagIcon &&
        this.activeOriginalBubble.isConnected) {
      return;
    }
    this.hideOriginalBubble();

    const bubble = document.createElement('div');
    bubble.className = this.ORIGINAL_TOOLTIP_CLASS;
    bubble.setAttribute('role', 'tooltip');
    for (const state of states) {
      const item = document.createElement('div');
      item.className = `${this.ORIGINAL_TOOLTIP_CLASS}-item`;
      const clone = state.element.cloneNode(true);
      clone.removeAttribute?.('id');
      if (state.originalDisplay) {
        clone.style.setProperty('display', state.originalDisplay, state.originalPriority);
      } else {
        clone.style.removeProperty('display');
      }
      item.appendChild(clone);
      bubble.appendChild(item);
    }

    const vw = window.innerWidth || document.documentElement?.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 768;
    const iconRect = flagIcon.getBoundingClientRect?.();
    if (iconRect) {
      const maxWidth = Math.min(560, Math.max(vw - 24, 240));
      const availLeft = Math.floor(iconRect.left) - 16;
      const width = availLeft >= 240 ? Math.min(maxWidth, availLeft) : maxWidth;
      const left = availLeft >= 240
        ? Math.max(8, Math.floor(iconRect.left) - 8 - width)
        : Math.max(8, Math.min(Math.floor(iconRect.left) - width, vw - width - 8));
      const top = Math.max(8, Math.floor(iconRect.top) - 8);
      bubble.style.width = `${width}px`;
      bubble.style.left = `${left}px`;
      bubble.style.top = `${top}px`;
    }

    document.body.appendChild(bubble);
    const tipRect = bubble.getBoundingClientRect?.();
    if (tipRect && tipRect.bottom > vh - 8) {
      bubble.style.top = `${Math.max(8, Math.floor(vh - tipRect.height - 8))}px`;
    }

    bubble.addEventListener?.('mouseenter', () => this.cancelHideOriginalBubble());
    bubble.addEventListener?.('mouseleave', () => this.scheduleHideOriginalBubble());
    this.onBubbleScroll = event => {
      if (event?.target === bubble || bubble.contains?.(event?.target)) return;
      this.hideOriginalBubble();
    };
    document.addEventListener?.('scroll', this.onBubbleScroll, true);

    this.activeOriginalBubble = bubble;
    this.activeOriginalBubbleIcon = flagIcon;
  }

  updateTranslation(messageId, text, complete = false) {
    const state = this.messageTranslations.get(messageId);
    if (!state || !state.element.isConnected || !state.translatedElement.isConnected) return;
    if (!text?.trim()) return;
    state.translation = text;
    state.complete = complete;
    this.renderTranslationContent(state.translatedElement, text, state.emojiPayload);
    this.setTranslationVisible(state, state.showingTranslation);
  }

  setFlagStatus(icon, status) {
    const loading = status === 'loading';
    icon.classList.toggle('translating', loading);
    icon.classList.toggle('translation-complete', status === 'done');
    icon.setAttribute('aria-busy', String(loading));
    // Keep the SVG static; only the loading CSS class may animate it.
    if (icon.getAttribute('data-translation-state') !== status) {
      if (status === 'error') {
        icon.innerHTML = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor" aria-hidden="true"><path opacity="0.6" d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/><circle fill="#f44336" cx="18" cy="6" r="4"/><path d="M16 4l4 4m0-4l-4 4" stroke="white" stroke-width="1.5"/></svg>`;
      } else {
        icon.innerHTML = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor" aria-hidden="true"><path opacity="0.6" d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/></svg>`;
      }
      icon.setAttribute('data-translation-state', status);
    }
  }

  setTranslationVisible(state, showTranslation) {
    const group = state.icon?.translationGroup;
    if (group) showTranslation = group.showingTranslation;
    if (!showTranslation && this.activeOriginalBubbleIcon === state.icon) {
      this.hideOriginalBubble();
    }
    state.showingTranslation = showTranslation;
    this.applyTranslationDisplay(state, showTranslation);
    if (group) {
      this.refreshGroupIcon(group);
      return;
    }
    if (state.icon) {
      this.setFlagStatus(state.icon, state.complete ? 'done' : 'loading');
      state.icon.classList.toggle('translated', showTranslation);
      state.icon.title = showTranslation ? 'Show original' :
        (state.complete ? 'Show translation' : 'Show partial translation');
      state.icon.setAttribute('aria-label', state.icon.title);
      state.icon.setAttribute('aria-pressed', String(showTranslation));
    }
  }

  toggleTranslation(messageId) {
    const state = this.messageTranslations.get(messageId);
    if (!state) return;
    if (!state.element.isConnected || !state.translatedElement.isConnected) {
      this.restoreTranslation(state);
      this.messageTranslations.delete(messageId);
      this.processedMessages.delete(messageId);
      return;
    }
    if (this.isMessageBeingEdited(state.element)) return;
    this.setTranslationVisible(state, !state.showingTranslation);
  }

  restoreTranslation(state, removeIcon = true) {
    if (this.activeOriginalBubbleIcon === state.icon) {
      this.hideOriginalBubble();
    }
    if (state.originalDisplay) {
      state.element.style.setProperty('display', state.originalDisplay, state.originalPriority);
    } else {
      state.element.style.removeProperty('display');
    }
    state.translatedElement.remove();
    if (removeIcon && !state.icon?.translationGroup) state.icon?.closest(`.${this.FLAG_CONTAINER_CLASS}`)?.remove();
  }

  cleanupTranslations() {
    this.hideOriginalBubble?.();
    for (const state of this.messageTranslations.values()) {
      this.restoreTranslation(state);
    }
    this.messageTranslations.clear();
    this.messageGroups?.clear();
    this.removeChannelAutoToggle?.();
    document.querySelectorAll(`.${this.FLAG_CONTAINER_CLASS}`).forEach(icon => icon.remove());
    if (this.CHANNEL_TOGGLE_CLASS) {
      document.querySelectorAll(`.${this.CHANNEL_TOGGLE_CLASS}`).forEach(el => el.remove());
    }
    if (this.ORIGINAL_TOOLTIP_CLASS) {
      document.querySelectorAll(`.${this.ORIGINAL_TOOLTIP_CLASS}`).forEach(el => el.remove());
    }
  }

  reconcileTranslations() {
    for (const [messageId, state] of this.messageTranslations) {
      if (!state.element.isConnected || !state.translatedElement.isConnected ||
          state.element.textContent.trim() !== state.text ||
          this.isMessageBeingEdited(state.element)) {
        this.restoreTranslation(state);
        this.messageTranslations.delete(messageId);
        this.processedMessages.delete(messageId);
      }
    }
  }

  async processMessages() {
    // A slow model must not start the same batch again on every timer tick.
    if (this.isTranslating) return;
    this.isTranslating = true;
    try {
      await this.processMessageBatch();
    } finally {
      this.isTranslating = false;
      if (this.processingDirty) this.scheduleProcessing();
    }
  }

  async processMessageBatch() {
    if (this.context.isInvalid) {
      logger.log('Context invalidated, stopping...');
      this.stopProcessing();
      return;
    }

    if (!this.isActive || document.hidden) {
      logger.debug('Translator is not active, skipping processing');
      return;
    }

    // Check if channel changed and reset if needed
    const channelChanged = this.checkChannelChange();
    if (channelChanged) {
      logger.log('🔄 Channel changed, will process all messages in new channel');
    }
    this.ensureChannelAutoToggle();
    this.reconcileTranslations();

    // Use the best selector that finds message content reliably
    const allMessages = document.querySelectorAll(this.messageSelector ||
      `[class*="markup"]:not(.${this.TRANSLATION_CLASS})`
    );

    const liveIds = new Set([...allMessages].map(element => this.getMessageId(element)));
    for (const id of this.processedMessages) {
      if (!liveIds.has(id)) this.processedMessages.delete(id);
    }
    logger.log('Found messages:', allMessages.length);

    if (allMessages.length === 0) {
      this.autoTranslateNewMessages([]);
      logger.debug('No messages found, will retry in next cycle');
      return;
    }

    await this.addGroupedFlagIcons(allMessages);
  }
}

/** Element uses the same translation lifecycle and controls as Discord. */
class ElementTranslator extends DiscordTranslator {
  constructor(context) {
    super(context);
    this.supportsAutoTranslate = false;
    this.rowSelector = '.mx_EventTile, [data-testid="event-tile"]';
    this.senderSelector = '.mx_EventTile_sender, [data-testid="event-tile-slot-sender"]';
    this.messageSelector = `.mx_MTextBody:not(.${this.TRANSLATION_CLASS})`;
    this.mutationSelector = `${this.rowSelector}, .mx_MTextBody`;
    this.elementMessageIds = new WeakMap();
    this.nextElementMessageId = 0;
  }

  injectFlagIconStyles() {
    super.injectFlagIconStyles();
    if (document.getElementById('wtp-element-styles')) return;
    const style = document.createElement('style');
    style.id = 'wtp-element-styles';
    style.textContent = `
      .wtp-element-control.${this.FLAG_CONTAINER_CLASS} {
        position: static; transform: none; margin-inline-start: 8px;
        vertical-align: middle; flex: 0 0 auto;
      }
      .mx_EventTile_sender:has(+ .wtp-element-control),
      [data-testid="event-tile-slot-sender"]:has(+ .wtp-element-control) .mx_DisambiguatedProfile {
        vertical-align: middle;
      }
      .wtp-element-control .${this.FLAG_ICON_CLASS} {
        color: var(--cpd-color-text-secondary, #747f8d);
      }
      .wtp-element-control .${this.FLAG_ICON_CLASS}.translation-complete {
        color: #2397ff;
      }
    `;
    document.head.appendChild(style);
  }

  getCurrentChannelId() {
    // Element routes rooms in the hash; query/event changes are not room changes.
    return window.location.hash.match(/^#\/room\/([^/?]+)/)?.[1] || window.location.hash;
  }

  getMessageId(element) {
    const row = element.closest(this.rowSelector);
    const identity = row?.closest('[data-event-id], [data-scroll-tokens]') || row;
    const id = identity?.getAttribute('data-event-id') || identity?.getAttribute('data-scroll-tokens') || row?.id;
    if (id) return id;
    // Older layouts may omit event attributes. Equal messages still need distinct IDs.
    const key = row || element;
    if (!this.elementMessageIds.has(key)) this.elementMessageIds.set(key, `element-${++this.nextElementMessageId}`);
    return this.elementMessageIds.get(key);
  }

  isMessageBeingEdited(element) {
    return !!element.closest('textarea, input, [contenteditable], [role="textbox"]') ||
      !!element.closest(this.rowSelector)?.querySelector('textarea, input, [contenteditable], [role="textbox"]');
  }

  shouldSkipMessage(element) {
    return !element.closest(this.rowSelector) || this.isMessageBeingEdited(element) ||
      !!element.closest('.mx_ReplyTile, .mx_ReplyChain, .mx_EventTile_caption, .mx_TextualBody_urlPreviews, .mx_LinkPreviewWidget, [data-testid="event-tile-slot-replyChain"]');
  }

  getStripSelector() {
    return 'mx-reply, .mx_ReplyTile, .mx_ReplyChain, .mx_TextualBody_urlPreviews, .mx_LinkPreviewWidget, .mx_MTextBody_edited, [data-textual-body-annotation-wrapper] > button, video, audio';
  }

  collectMessageGroups(allMessages) {
    const byRow = new Map();
    for (const element of allMessages) {
      if (this.shouldSkipMessage(element) || !element.textContent.trim()) continue;
      const row = element.closest(this.rowSelector);
      if (!byRow.has(row)) byRow.set(row, []);
      byRow.get(row).push(element);
    }
    const groups = new Map();
    let key = null;
    let list = null;
    for (const row of document.querySelectorAll(this.rowSelector)) {
      const sender = row.querySelector(this.senderSelector);
      // Keep each timeline separate (main room, thread and search results).
      if (row.parentElement !== list || sender) {
        key = sender ? row : null;
        list = row.parentElement;
      }
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(...(byRow.get(row) || []));
    }
    return groups;
  }

  async addGroupedFlagIcons(allMessages) {
    const groups = this.collectMessageGroups(allMessages);
    for (const [key, group] of this.messageGroups) {
      if (!groups.get(key)?.length) {
        group.container.remove();
        this.messageGroups.delete(key);
      }
    }
    for (const [key, messages] of groups) {
      if (!messages.length) continue;
      const sender = key.querySelector(this.senderSelector);
      const translatable = new Set(messages.filter(element => this.extractCleanText(element)));
      let group = this.messageGroups.get(key);
      if (!translatable.size || !sender?.parentElement) {
        group?.container.remove();
        this.messageGroups.delete(key);
        continue;
      }
      if (!group) {
        if (!messages.some(element => this.isElementVisible(element))) continue;
        const container = this.createFlagElement(messages[0], this.getMessageId(messages[0]));
        container.classList.add('wtp-element-control');
        group = { container, icon: container.firstElementChild, messages,
          running: false, showingTranslation: true, error: false };
        group.icon.translationGroup = group;
        this.messageGroups.set(key, group);
      }
      group.messages = messages;
      group.translatable = translatable;
      // A sibling keeps the translation button out of the author's profile action.
      if (sender.nextSibling !== group.container) {
        sender.parentElement.insertBefore(group.container, sender.nextSibling);
      }
      for (const element of messages) {
        const state = this.messageTranslations.get(this.getMessageId(element));
        if (state) {
          state.icon = group.icon;
          if (state.showingTranslation !== group.showingTranslation) {
            this.setTranslationVisible(state, group.showingTranslation);
          }
        }
      }
      this.refreshGroupIcon(group);
    }
  }

  handleAvatarClick() { /* Element avatars retain their native action. */ }
}

// ============================================================================
// MAIN ENTRY POINT
// ============================================================================

(async function main() {
  const hosts = new Set(['discord.com', 'canary.discord.com', 'ptb.discord.com']);
  if (!['http:', 'https:'].includes(location.protocol) || window.self !== window.top) return;
  const isDiscord = hosts.has(location.hostname);
  // Element's app root is present before React loads, including self-hosted clients.
  // Ordinary pages stay idle: no observers, timers, storage reads or injected styles.
  const isElement = !isDiscord && !!globalThis.document?.getElementById('matrixchat');
  if (!isDiscord && !isElement) return;
  try {
    logger.log('Initializing Discord Translator...');

    if (!getExtensionContextId()) {
      logger.error('WebExtension runtime not available - this script requires WebExtension context');
      return;
    }

    logger.log('WebExtension runtime available, creating context...');

    const context = new ContentScriptContext(isElement ? 'element-translator' : 'discord-translator');
    const translator = isElement ? new ElementTranslator(context) : new DiscordTranslator(context);

    // Make translator globally accessible for manual testing
    window[isElement ? 'elementTranslator' : 'discordTranslator'] = translator;
    logger.log('Translator assigned to window.discordTranslator');

    await translator.start();

  } catch (error) {
    logger.error('Content script crashed on startup:', error);
    logger.error('Startup error details:', {
      message: error.message,
      stack: error.stack,
      name: error.name
    });
    // Don't throw - we want to see the error but not crash completely
  }
})();
