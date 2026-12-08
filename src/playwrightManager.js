const { chromium } = require('playwright');
const fs = require('fs').promises;
const fsSync = require('fs'); // For synchronous operations like appendFileSync
const path = require('path');
const { randomUUID } = require('crypto');
const childProcess = require('child_process');
const { runtimeSettings } = require('./runtime');
const { validateContentRequest } = require('./validation');
const {
  MAX_REQUEST_BYTES,
  loadSiteSchema,
  mimeTypeFor,
  validateMediaType,
  validateUploadFilename
} = require('./upload');
const {
  REDIRECT_PATHS,
  REDIRECT_FIELDS,
  DEFAULT_STATUS_CODE,
  MAX_LIST_PAGES,
  normalizeSourcePath,
  sourceKey,
  validateDestination,
  validateStatusCode,
  destinationKey,
  matchesPrefix,
  readRedirectRows,
  readRedirectForm,
  readRedirectSaveOutcome
} = require('./redirects');
const {
  SESSION_STATES,
  sessionSettings,
  pickSsoCookies,
  classifyPage,
  classifyProbe,
  jitteredDelay,
  readAuthSignals,
  safeErrorMessage
} = require('./session');

// Debug flag - set DEBUG_LOGGING=true to enable detailed logging
const DEBUG_LOGGING = process.env.DEBUG_LOGGING === 'true';

// Timeout constants (in milliseconds)
const TIMEOUTS = {
  NAVIGATION: 30000,        // Page navigation timeout
  FORM_LOAD: 10000,         // Form element load timeout
  DOM_CONTENT_LOADED: 5000, // DOM content loaded timeout
  NETWORK_IDLE: 30000,      // Network idle timeout
  SHUTDOWN: 10000,          // Per-resource limit when tearing the browser down
  UPLOAD: 180000,           // Managed-file AJAX upload of one file
  UPLOAD_BUTTON_GRACE: 3000, // Wait for auto-upload before clicking "Upload" ourselves
  SSO_SIGN_IN: 60000        // Silent sign-in through the identity provider
};

// Errors that mean the browser or its driver is gone, not that a page failed
function isBrowserGoneError(error) {
  return /Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected|has been closed/i
    .test(String(error && error.message));
}

// Runs in the page: reports whether a managed-file upload finished or failed.
// Returns null while the upload is still in flight.
function readManagedFileState() {
  const clean = el => el.textContent.trim().replace(/\s+/g, ' ');
  const errors = Array.from(document.querySelectorAll(
    '.messages--error, .file-upload-js-error, .form-item--error-message, [role="alert"]'
  )).map(clean).filter(Boolean);
  if (errors.length > 0) {
    return { ok: false, error: Array.from(new Set(errors)).join(' ') };
  }

  const fids = Array.from(document.querySelectorAll('input[name$="[fids]"]'))
    .find(input => input.value && input.value.trim());
  if (!fids) return null;

  const wrapper = fids.closest('.js-form-managed-file, .form-managed-file')
    || fids.closest('.form-item, fieldset, .js-form-wrapper')
    || document;
  const link = wrapper.querySelector('a[href]');
  return { ok: true, fid: fids.value.trim(), href: link ? link.href : null };
}

// Runs in the page after Save: collects messages and any link to the new media.
function readMediaSaveOutcome() {
  const clean = el => el.textContent.trim().replace(/\s+/g, ' ');
  const errors = Array.from(document.querySelectorAll(
    '.messages--error, .form-item--error-message, [role="alert"]'
  )).map(clean).filter(Boolean);
  const statusEls = Array.from(document.querySelectorAll('.messages--status, [role="status"]'));
  const mediaLink = statusEls
    .flatMap(el => Array.from(el.querySelectorAll('a[href]')))
    .map(a => a.href)
    .find(href => /\/media\/\d+/.test(href));
  return {
    errors: Array.from(new Set(errors)),
    status: Array.from(new Set(statusEls.map(clean).filter(Boolean))).join(' '),
    mediaLink: mediaLink || null
  };
}

// Runs in the page: first link to a stored file inside a managed-file widget.
function readManagedFileLink() {
  const link = document.querySelector(
    '.js-form-managed-file a[href], .form-managed-file a[href], .file a[href], a[href*="/files/"]'
  );
  return link ? link.href : null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Bound a shutdown step so a wedged browser process cannot hang close()
// forever. Callers drop the resource reference either way, and the surviving
// OS process is reaped by the container/test teardown.
function withTimeout(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Input validation constants
const VALIDATION = {
  MAX_TEXT_LENGTH: 10000,      // Maximum length for text fields
  MAX_TEXTAREA_LENGTH: 50000,  // Maximum length for textarea fields
  MAX_FIELDS_COUNT: 50         // Maximum number of fields in one request
};

console.log('PlaywrightManager module loaded');

class PlaywrightManager {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.runtime = runtimeSettings();
    this.browserHeadless = null; // native mode: whether the running browser is hidden
    this.browserPid = null; // native mode: the browser's process id, to kill it if close hangs
    this.storageDir = this.runtime.storageDir;
    this.storageStatePath = path.join(this.storageDir, 'storageState.json');
    this.display = process.env.DISPLAY || ':99';
    this.keepaliveInterval = null;
    this.keepaliveEnabled = process.env.KEEPALIVE_ENABLED !== 'false'; // Default: enabled

    // Validate and constrain keepalive interval (min: 5 minutes, max: 1440 minutes/24 hours)
    // Default 20 minutes: short enough to keep an identity-provider login
    // from idling out, cheap because a pass is one request when all is well
    const intervalMinutes = parseInt(process.env.KEEPALIVE_INTERVAL_MINUTES, 10) || 20;
    this.keepaliveIntervalMinutes = Math.max(5, Math.min(1440, intervalMinutes));
    if (intervalMinutes !== this.keepaliveIntervalMinutes) {
      console.warn(`KEEPALIVE_INTERVAL_MINUTES=${intervalMinutes} out of range. Constrained to ${this.keepaliveIntervalMinutes} minutes (valid range: 5-1440)`);
    }

    this.keepaliveConsecutiveFailures = 0;
    this.keepaliveMaxFailures = parseInt(process.env.KEEPALIVE_MAX_FAILURES, 10) || 3; // Circuit breaker threshold
    this.keepaliveCircuitOpen = false;
    this.keepaliveLastRefresh = null; // Track last successful refresh
    this.keepaliveRunning = false;
    this.sessionSettings = sessionSettings();
    this.sessionState = {
      state: SESSION_STATES.UNCERTAIN, step: 'not checked yet', checkedAt: null, error: null,
      lastAuthenticatedAt: null, lastProviderRefreshAt: null
    };
    // Provider cookies shared by every site instance (see docker-compose.yml)
    this.sharedSsoPath = path.join(this.runtime.sharedDir, 'sso-cookies.json');
    this.sharedSsoMtime = 0;
  }

  // Debug logging helper
  debugLog(message, ...args) {
    if (DEBUG_LOGGING) {
      console.log(`DEBUG: ${message}`, ...args);
    }
  }

  // File debug logging helper
  debugFileLog(logFile, message) {
    if (DEBUG_LOGGING) {
      fsSync.appendFileSync(logFile, message);
    }
  }

  // URL construction helper - ensures no double slashes
  buildUrl(baseUrl, ...pathSegments) {
    // Remove trailing slash from baseUrl
    const normalizedBase = baseUrl.replace(/\/$/, '');
    // Join path segments and ensure they start with /
    const path = pathSegments.map(seg => seg.replace(/^\/+/, '')).join('/');
    return `${normalizedBase}/${path}`;
  }

  /**
   * Extra HTTP headers applied to every browser request.
   *
   * Some sites sit behind a WAF/bot filter that only lets automated traffic
   * through when a specific header is present (e.g. Cloudflare bypass headers).
   * Configure with EXTRA_HTTP_HEADERS as a JSON object, e.g.
   *   EXTRA_HTTP_HEADERS={"x-wdsoit-bot-bypass":"true"}
   *
   * @returns {Object|null} Header map, or null when none are configured/valid
   */
  getExtraHTTPHeaders() {
    const raw = process.env.EXTRA_HTTP_HEADERS;
    if (!raw || !raw.trim()) {
      return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn(`Ignoring EXTRA_HTTP_HEADERS: not valid JSON (${error.message})`);
      return null;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn('Ignoring EXTRA_HTTP_HEADERS: expected a JSON object of header name/value pairs');
      return null;
    }

    const headers = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (value === null || value === undefined || typeof value === 'object') {
        console.warn(`Ignoring EXTRA_HTTP_HEADERS entry "${name}": value must be a string, number, or boolean`);
        continue;
      }
      headers[name] = String(value);
    }

    const names = Object.keys(headers);
    if (names.length === 0) {
      return null;
    }

    // Log names only - header values can be secrets
    console.log('Applying extra HTTP headers to browser context:', names.join(', '));
    return headers;
  }

  /**
   * Build newContext() options, merging in any configured extra HTTP headers.
   *
   * @param {Object} options - Base context options
   * @returns {Object} Context options including extraHTTPHeaders when configured
   */
  buildContextOptions(options = {}) {
    const extraHTTPHeaders = this.getExtraHTTPHeaders();
    return extraHTTPHeaders ? { ...options, extraHTTPHeaders } : { ...options };
  }

  async ensureStorageDir() {
    try {
      await fs.access(this.storageDir);
    } catch {
      await fs.mkdir(this.storageDir, { recursive: true });
    }
  }

  /**
   * Natively, BSP drives the system's Chrome or Edge with a throwaway profile
   * (never the user's own). It runs hidden, and opens a window on the user's
   * screen only for an interactive sign-in.
   */
  async launchNativeBrowser({ visible = false } = {}) {
    const headless = !visible;
    if (this.browser && this.browserHeadless === headless) return this.browser;
    if (this.browser) await this.closeBrowserOnly();
    console.log(`Launching ${this.runtime.channel} (${headless ? 'hidden' : 'visible window'})`);
    try {
      this.browser = await chromium.launch({
        channel: this.runtime.channel,
        headless,
        args: ['--no-first-run', '--no-default-browser-check', '--window-size=1280,800']
      });
    } catch (error) {
      const name = this.runtime.channel === 'msedge' ? 'Microsoft Edge' : 'Google Chrome';
      throw new Error(`Could not start ${name} (${error.message.split('\n')[0]}). ` +
        `Install ${name}, or set BSP_BROWSER_CHANNEL to ${this.runtime.channel === 'msedge' ? 'chrome' : 'msedge'}.`);
    }
    this.browserHeadless = headless;
    this.browserPid = await this.readBrowserPid(this.browser);
    return this.browser;
  }

  /** The browser's process id, read over CDP; null when unavailable. */
  async readBrowserPid(browser) {
    try {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const main = processInfo.find((info) => info.type === 'browser');
      try { await session.detach(); } catch { /* the pid is what matters */ }
      return main && Number.isInteger(main.id) ? main.id : null;
    } catch {
      return null;
    }
  }

  /**
   * Close a native browser. If it does not close in time, kill it by process
   * id, so a sign-in window never stays on the user's screen.
   */
  async closeNativeBrowser(browser, pid) {
    try {
      await withTimeout(browser.close(), TIMEOUTS.SHUTDOWN, 'Browser close');
    } catch (error) {
      console.error(`Error closing browser: ${error.message}${pid ? `; killing process ${pid}` : ''}`);
      if (pid) this.killBrowserProcess(pid);
    }
  }

  /** Force-end a browser process: its whole tree on Windows, SIGKILL elsewhere. */
  killBrowserProcess(pid, { platform = process.platform, spawn = childProcess.spawn } = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (platform === 'win32') {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', shell: false, windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }

  /** Close the browser but keep keepalive settings and state (native window switch). */
  async closeBrowserOnly() {
    const { browser, browserPid } = this;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.browserHeadless = null;
    this.browserPid = null;
    if (browser) await this.closeNativeBrowser(browser, browserPid);
  }

  async launchBrowser(options = {}) {
    if (this.runtime.native) {
      return this.launchNativeBrowser(options);
    }
    if (this.browser) {
      return this.browser;
    }

    // Prevent launching browser on host system - only allow in container with proper display
    if (process.env.NODE_ENV !== 'test' && (!process.env.DISPLAY || process.env.DISPLAY !== ':99')) {
      throw new Error('Browser launch only allowed in container environment with DISPLAY=:99');
    }

    console.log('Launching browser with display:', this.display);
    console.log('DISPLAY environment variable:', process.env.DISPLAY);
    console.log('NODE_ENV:', process.env.NODE_ENV);

    try {
      // Launch browser in headful mode for Docker/Xvfb compatibility
      this.browser = await chromium.launch({
        headless: false,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--no-first-run',
          '--no-zygote',
          '--disable-gpu',
          '--disable-software-rasterizer',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          `--display=${this.display}`,
          '--window-size=1280,720'
        ]
      });
      console.log('Browser launched successfully with display:', this.display);
      
      // Verify browser is actually connected to our display
      const pages = this.browser.contexts()[0]?.pages() || [];
      console.log('Browser has', pages.length, 'pages after launch');
      
      // Wait a moment for browser to connect to display
      await new Promise(resolve => setTimeout(resolve, 1000));
      return this.browser;
    } catch (error) {
      console.error('Failed to launch browser:', error);
      console.error('Error details:', error.message);
      console.error('Error stack:', error.stack);
      throw error;
    }
  }

  async createInteractiveContext() {
    console.log('Creating interactive context...');
    await this.ensureStorageDir();
    const browser = await this.launchBrowser({ visible: true });
    console.log('Browser instance obtained:', !!browser);

    // Create fresh context for interactive login (don't load existing storageState)
    this.context = await browser.newContext(this.buildContextOptions({
      viewport: { width: 1280, height: 720 }
    }));
    console.log('Context created successfully');

    this.page = await this.context.newPage();
    console.log('Page created successfully');
    
    // Add event listeners to track navigation
    this.page.on('framenavigated', frame => {
      console.log('Frame navigated:', frame.url());
    });
    this.page.on('domcontentloaded', () => {
      console.log('DOMContentLoaded event fired');
    });
    this.page.on('load', () => {
      console.log('Load event fired');
    });
    
    // For interactive login, start with about:blank and let user navigate manually
    const defaultUrl = process.env.DEFAULT_LOGIN_URL || 'https://example.com/login';
    console.log('Setting up interactive login for:', defaultUrl);
    
    try {
      // Start with about:blank to avoid any automation detection
      await this.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.DOM_CONTENT_LOADED });
      console.log('Started with about:blank');
      
      // Don't try to navigate automatically - let the user do it manually
      console.log('User will need to manually navigate to:', defaultUrl);
      
    } catch (error) {
      console.error('Failed to initialize page:', error.message);
    }
    
    console.log('Interactive context created - user must navigate manually');
    return { context: this.context, page: this.page };
  }

  async loadAuthenticatedContext() {
    await this.ensureStorageDir();
    const browser = await this.launchBrowser();

    let storageState;
    try {
      storageState = JSON.parse(await fs.readFile(this.storageStatePath, 'utf8'));
    } catch (error) {
      console.log(`No valid storage state found (${error.code || error.message}), creating fresh context`);
      return await this.createInteractiveContext();
    }

    try {
      this.context = await browser.newContext(this.buildContextOptions({ storageState }));
      this.page = await this.context.newPage();
    } catch (error) {
      console.log(`Saved session could not be applied (${error.message.split('\n')[0]}), creating fresh context`);
      return await this.createInteractiveContext();
    }

    // Open the site so the working page starts there. A slow or failed load
    // doesn't invalidate the session: its cookies are already in the context,
    // and the keepalive probe decides whether it still works.
    const baseUrl = process.env.BASE_URL;
    if (baseUrl) {
      console.log('Navigating to base URL after loading session:', baseUrl);
      try {
        await this.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      } catch (error) {
        console.warn(`Saved session loaded, but opening ${baseUrl} failed: ${error.message.split('\n')[0]}`);
      }
    } else {
      console.warn('BASE_URL not set, session may not work correctly');
    }

    console.log('Authenticated context loaded');
    return { context: this.context, page: this.page };
  }

  async saveStorageState() {
    if (!this.context) {
      throw new Error('No context available to save');
    }

    await this.ensureStorageDir();
    const storageState = await this.context.storageState();
    // The file holds live sign-in cookies: owner-only, written atomically
    await this.writePrivateJson(this.storageStatePath, storageState);
    await this.writeSharedSsoCookies(storageState).catch(error => {
      console.warn(`Could not share sign-in cookies: ${error.message}`);
    });
    console.log('Storage state saved');
  }

  /**
   * Natively, after a person signs in in a visible window and the session is
   * saved, carry on hidden with that session.
   */
  async continueInBackground() {
    if (!this.runtime.native || this.browserHeadless !== false) return false;
    await this.closeBrowserOnly();
    await this.loadAuthenticatedContext();
    return true;
  }

  async checkAuthentication() {
    if (!this.page) {
      return { authenticated: false, reason: 'No active page' };
    }

    // Ask the server first: the working page may be anywhere (about:blank
    // after a silent sign-in on a separate page, or mid-batch)
    if (this.context && process.env.BASE_URL) {
      const probe = await this.probeSession().catch(error => ({ state: SESSION_STATES.UNCERTAIN, error: safeErrorMessage(error) }));
      if (probe.state === SESSION_STATES.AUTHENTICATED) return { authenticated: true, adminAccess: true };
      if (probe.state === SESSION_STATES.NEEDS_LOGIN) {
        return { authenticated: false, reason: `sign-in needed (${probe.step})` };
      }
      // Uncertain: fall back to what the page shows
    }

    try {
      // Check for Drupal admin indicators
      const adminIndicators = [
        'text=/Administration/',
        'text=/Content/',
        'text=/Structure/',
        '[data-drupal-selector="edit-submit"]'
      ];

      for (const indicator of adminIndicators) {
        try {
          await this.page.waitForSelector(indicator, { timeout: 2000 });
          return { authenticated: true, adminAccess: true };
        } catch {
          // Continue checking other indicators
        }
      }

      // Check if we're on a login page
      const loginIndicators = [
        'text=/Log in/',
        '[name="name"]',
        '[name="pass"]'
      ];

      for (const indicator of loginIndicators) {
        try {
          await this.page.waitForSelector(indicator, { timeout: 2000 });
          return { authenticated: false, reason: 'On login page' };
        } catch {
          // Continue checking
        }
      }

      return { authenticated: false, reason: 'No authentication indicators found' };
    } catch (error) {
      return { authenticated: false, reason: `Error checking auth: ${error.message}` };
    }
  }

  async takeScreenshot(filename = 'debug-screenshot.png') {
    if (!this.page) {
      throw new Error('No active page for screenshot');
    }

    const screenshotPath = path.join(this.runtime.tmpDir, filename);
    await this.page.screenshot({ path: screenshotPath, fullPage: true });
    return screenshotPath;
  }

  async queryContentTypes() {
    if (!this.page) {
      throw new Error('No active page for content type query');
    }

    try {
      // Get the base URL from environment
      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for content type queries');
      }

      // Ensure we're on the correct domain
      const currentUrl = this.page.url();
      const currentDomain = new URL(currentUrl).hostname;
      const targetDomain = new URL(baseUrl).hostname;

      if (currentDomain !== targetDomain) {
        console.log(`Current domain (${currentDomain}) doesn't match target (${targetDomain}), navigating to base URL`);
        await this.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      }

      // First try the admin structure page
      const adminUrl = this.buildUrl(baseUrl, 'admin/structure/types');
      console.log('Attempting to access content types via admin:', adminUrl);
      
      try {
        await this.page.goto(adminUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.FORM_LOAD });
        
        // Check if we can access the admin page (look for the table)
        const tableExists = await this.page.locator('table').count() > 0;
        
        if (tableExists) {
          console.log('Successfully accessed admin content types page');
          // Extract content type information from the admin table
          const contentTypes = await this.page.evaluate(() => {
            const table = document.querySelector('table');
            if (!table) return [];

            const rows = table.querySelectorAll('tbody tr');
            const types = [];

            rows.forEach(row => {
              const cells = row.querySelectorAll('td');
              if (cells.length >= 3) {
                const nameCell = cells[0];
                const machineNameCell = cells[1];
                const descriptionCell = cells[2];

                // Extract the machine name from the operations links
                const operationsCell = cells[cells.length - 1];
                const editLink = operationsCell.querySelector('a[href*="edit"]');
                let machineName = '';
                if (editLink) {
                  const href = editLink.getAttribute('href');
                  const match = href.match(/\/admin\/structure\/types\/manage\/([^\/]+)/);
                  if (match) machineName = match[1];
                }

                types.push({
                  name: nameCell.textContent.trim(),
                  machineName: machineName || machineNameCell.textContent.trim(),
                  description: descriptionCell.textContent.trim()
                });
              }
            });

            return types;
          });

          console.log(`Found ${contentTypes.length} content types via admin page`);
          return {
            success: true,
            contentTypes: contentTypes,
            count: contentTypes.length,
            source: 'admin'
          };
        }
      } catch (adminError) {
        console.log('Admin content types page not accessible, trying /node/add fallback');
      }
      
      // Fallback: Try /node/add page
      const nodeAddUrl = this.buildUrl(baseUrl, 'node/add');
      console.log('Attempting to access content types via node/add:', nodeAddUrl);
      
      await this.page.goto(nodeAddUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.FORM_LOAD });
      
      // Extract content types from the node/add page
      const contentTypes = await this.page.evaluate(() => {
        // Look for content type links in various possible formats
        const typeLinks = document.querySelectorAll('a[href*="/node/add/"]');
        const types = [];
        
        typeLinks.forEach(link => {
          const href = link.getAttribute('href');
          const match = href.match(/\/node\/add\/([^\/\?]+)/);
          if (match) {
            const machineName = match[1];
            // Skip if we already have this type
            if (!types.find(t => t.machineName === machineName)) {
        types.push({
          name: link.textContent.trim(),
          machineName: machineName,
          description: '', // Description not available on node/add page
          createUrl: href
        });
            }
          }
        });
        
        return types;
      });

      console.log(`Found ${contentTypes.length} content types via node/add page`);
      return {
        success: true,
        contentTypes: contentTypes,
        count: contentTypes.length,
        source: 'node_add'
      };
    } catch (error) {
      console.error('Error querying content types:', error);
      return {
        success: false,
        error: error.message,
        suggestion: 'Ensure BASE_URL is set and you are logged in with appropriate permissions'
      };
    }
  }

  async queryContent(limit = 10, contentType = null, page = 1) {
    if (!this.page) {
      throw new Error('No active page for content query');
    }

    try {
      // Get the base URL from environment
      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for content queries');
      }

      // Ensure we're on the correct domain
      const currentUrl = this.page.url();
      const currentDomain = new URL(currentUrl).hostname;
      const targetDomain = new URL(baseUrl).hostname;

      if (currentDomain !== targetDomain) {
        console.log(`Current domain (${currentDomain}) doesn't match target (${targetDomain}), navigating to base URL`);
        await this.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      }

      // Navigate to admin content page with pagination
      let contentUrl = this.buildUrl(baseUrl, 'admin/content');
      if (page > 1) {
        contentUrl += `?page=${page - 1}`; // Drupal uses 0-based page indexing
      }
      console.log('Navigating to admin content page:', contentUrl);
      
      await this.page.goto(contentUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });

      // Wait for the content table to load
      await this.page.waitForSelector('table', { timeout: TIMEOUTS.FORM_LOAD });

      // Extract content information from the table
      const result = await this.page.evaluate(({ limit, contentType, page }) => {
        console.log('Evaluating page content...');

        // Look for any table on the page
        const tables = document.querySelectorAll('table');
        console.log(`Found ${tables.length} tables on the page`);

        if (tables.length === 0) {
          console.log('No tables found on the page');
          return { content: [], hasNextPage: false, hasPrevPage: page > 1 };
        }

        // Prefer a table that looks like the admin content listing (has Title
        // and Status headers); fall back to the first table on the page.
        const headerTexts = table => Array.from(table.querySelectorAll('thead th'))
          .map(th => th.textContent.trim().toLowerCase());

        let table = tables[0];
        for (const candidate of tables) {
          const heads = headerTexts(candidate);
          if (heads.some(h => h.startsWith('title')) && heads.some(h => h.startsWith('status'))) {
            table = candidate;
            break;
          }
        }

        // Map columns by header label rather than fixed positions - Drupal
        // sites reorder these columns and add a bulk-operations checkbox column.
        const heads = headerTexts(table);
        const findColumn = (names, fallback) => {
          const index = heads.findIndex(head => names.some(name => head.startsWith(name)));
          return index >= 0 ? index : fallback;
        };

        const columns = {
          title: findColumn(['title'], 0),
          type: findColumn(['content type', 'type'], 2),
          status: findColumn(['status'], 3),
          updated: findColumn(['updated'], 4),
          created: findColumn(['created'], 5),
          author: findColumn(['author'], -1),
          operations: findColumn(['operations'], 6)
        };
        console.log('Column map:', JSON.stringify(columns));

        const rows = table.querySelectorAll('tbody tr');
        console.log('Found', rows.length, 'rows in table');

        const cellAt = (cells, index) => (index >= 0 && cells[index] ? cells[index] : null);
        const textAt = (cells, index) => {
          const cell = cellAt(cells, index);
          return cell ? cell.textContent.trim() : '';
        };
        const firstLine = text => (text.split('\n').map(part => part.trim()).filter(Boolean)[0] || '');

        const contentItems = [];

        for (const row of rows) {
          const cells = row.querySelectorAll('td');
          if (cells.length < 3) continue;

          // Title cell holds a link to the node plus, on some themes, the path
          const titleCell = cellAt(cells, columns.title);
          const titleLink = titleCell ? titleCell.querySelector('a') : null;
          const title = titleLink
            ? titleLink.textContent.trim()
            : firstLine(textAt(cells, columns.title)) || 'Unknown';

          const pathElement = titleCell ? titleCell.querySelector('.node-path') : null;
          const contentPath = pathElement
            ? pathElement.textContent.trim()
            : (titleLink ? titleLink.getAttribute('href') || '' : '');

          const type = firstLine(textAt(cells, columns.type)) || 'Unknown';

          // Status cells can carry extra markers (e.g. a "Restricted" badge).
          // Keep the plain Published/Unpublished value and flag the rest.
          const statusCell = cellAt(cells, columns.status);
          let status = 'Unknown';
          let restricted = false;
          if (statusCell) {
            restricted = !!statusCell.querySelector('.restricted-indicator');
            const directText = Array.from(statusCell.childNodes)
              .filter(node => node.nodeType === 3)
              .map(node => node.textContent.trim())
              .filter(Boolean)
              .join(' ');
            status = directText || firstLine(statusCell.textContent) || 'Unknown';
          }

          // Date cells contain the timestamp followed by the acting user
          const updatedField = textAt(cells, columns.updated);
          const updated = firstLine(updatedField);
          const createdField = textAt(cells, columns.created);
          const created = firstLine(createdField);

          let author = 'Unknown';
          if (columns.author >= 0) {
            author = firstLine(textAt(cells, columns.author)) || 'Unknown';
          } else {
            const authorMatch = updatedField.match(/\n\s*\n\s*\n?\s*([^\n]+)/);
            if (authorMatch) author = authorMatch[1].trim();
          }

          // Operations cell holds the edit link; fall back to any edit link in the row
          const operationsCell = cellAt(cells, columns.operations) || cells[cells.length - 1];
          let editLink = operationsCell ? operationsCell.querySelector('a[href*="/edit"]') : null;
          if (!editLink) editLink = row.querySelector('a[href*="/edit"]');
          const editUrl = editLink ? editLink.getAttribute('href') : null;

          // Node ID can come from the edit link or the node path
          let nodeId = null;
          const idSource = editUrl || (titleLink ? titleLink.getAttribute('href') : '') || contentPath;
          const idMatch = idSource ? idSource.match(/\/node\/(\d+)/) : null;
          if (idMatch) nodeId = parseInt(idMatch[1], 10);

          // Apply content type filter if specified
          if (contentType && type.toLowerCase() !== contentType.toLowerCase()) {
            continue;
          }

          contentItems.push({
            id: nodeId,
            title: title,
            contentTitle: contentPath,
            type: type,
            status: status,
            restricted: restricted,
            author: author,
            updated: updated,
            created: created,
            editUrl: editUrl,
            viewUrl: nodeId ? `/node/${nodeId}` : null
          });

          // Filter first, then cap - otherwise a type filter silently drops
          // matching rows that sit past the limit in the unfiltered table
          if (contentItems.length >= limit) break;
        }

        // Check for pagination information
        let hasNextPage = false;
        let hasPrevPage = page > 1;
        let totalPages = 1;
        let totalItems = contentItems.length;
        let currentPageRange = null;
        
        // Look for pagination elements (Drupal-specific patterns)
        const pagerLinks = document.querySelectorAll('.pager a, .pagination a, a[title*="next"], a[title*="previous"], .pager__link');
        const nextLinks = Array.from(pagerLinks).filter(link => 
          link.textContent.toLowerCase().includes('next') || 
          link.textContent.includes('›') ||
          link.textContent.includes('»') ||
          link.getAttribute('title')?.toLowerCase().includes('next') ||
          link.classList.contains('pager__link--next')
        );
        
        if (nextLinks.length > 0) {
          hasNextPage = true;
        }

        // Extract total pages from pagination links (look for numbered page links)
        const pageNumberLinks = Array.from(pagerLinks).filter(link => {
          const text = link.textContent.trim();
          const href = link.getAttribute('href') || '';
          // Look for numeric links or links with page parameters
          return /^\d+$/.test(text) || href.includes('page=');
        });
        
        if (pageNumberLinks.length > 0) {
          const pageNumbers = pageNumberLinks.map(link => {
            const text = link.textContent.trim();
            if (/^\d+$/.test(text)) {
              return parseInt(text);
            }
            // Extract page number from href
            const href = link.getAttribute('href') || '';
            const match = href.match(/[?&]page=(\d+)/);
            return match ? parseInt(match[1]) + 1 : null; // Convert 0-based to 1-based
          }).filter(num => num !== null && !isNaN(num));
          
          if (pageNumbers.length > 0) {
            totalPages = Math.max(...pageNumbers);
          }
        }

        // Look for Drupal-specific pagination text patterns
        const pagerTextElements = document.querySelectorAll('.pager .pager-text, .pagination-info, .pager-info, .pager__text');
        for (const element of pagerTextElements) {
          const text = element.textContent.trim();
          console.log('Found pager text element:', text);
          
          // Try to extract total items from patterns like "Showing 1-50 of 250 items"
          const totalMatch = text.match(/of\s+(\d+)\s+items?/i) || 
                           text.match(/(\d+)\s+total/i) || 
                           text.match(/total:?\s*(\d+)/i) ||
                           text.match(/(\d+)\s+results?/i);
          if (totalMatch) {
            totalItems = parseInt(totalMatch[1]);
          }
          
          // Extract current range
          const rangeMatch = text.match(/showing\s+([\d\s\-]+)\s+of/i) || 
                           text.match(/([\d\s\-]+)\s+of/i) ||
                           text.match(/items?\s+([\d\s\-]+)/i);
          if (rangeMatch) {
            currentPageRange = rangeMatch[1].trim();
          }
        }

        // Alternative: Look for any text containing item counts in the entire page
        if (totalItems === contentItems.length) {
          const allText = document.body.textContent;
          const patterns = [
            /of\s+(\d+)\s+items?/gi,
            /(\d+)\s+total\s+items?/gi,
            /total\s+items?:\s*(\d+)/gi,
            /(\d+)\s+results?/gi
          ];
          
          for (const pattern of patterns) {
            const match = allText.match(pattern);
            if (match) {
              const num = parseInt(match[1]);
              if (num > totalItems) {
                totalItems = num;
                break;
              }
            }
          }
        }

        // If we still don't have total pages but have next page, estimate conservatively
        if (totalPages === 1 && hasNextPage) {
          totalPages = page + 1; // At minimum, current page + 1
        }

        console.log('Extracted', contentItems.length, 'content items');
        console.log('Pagination info:', {
          hasNextPage, 
          hasPrevPage, 
          totalPages, 
          totalItems, 
          currentPageRange
        });
        
        return { 
          content: contentItems, 
          hasNextPage, 
          hasPrevPage,
          totalPages,
          totalItems,
          currentPageRange
        };
      }, { limit, contentType, page });

      console.log(`Found ${result.content.length} content items on page ${page}`);
      return {
        success: true,
        content: result.content,
        count: result.content.length,
        limit: limit,
        page: page,
        contentType: contentType,
        pagination: {
          currentPage: page,
          hasNextPage: result.hasNextPage,
          hasPrevPage: result.hasPrevPage,
          totalPages: result.totalPages,
          totalItems: result.totalItems,
          currentPageRange: result.currentPageRange
        }
      };
    } catch (error) {
      console.error('Error querying content:', error);
      return {
        success: false,
        error: error.message,
        suggestion: 'Ensure BASE_URL is set and you are logged in with appropriate permissions'
      };
    }
  }

  /**
   * One keepalive pass. Checks the session with a request that carries the
   * browser's cookies, so the working page is never reloaded or navigated
   * (a batch may be using it). When the site session has lapsed, signs in
   * again through the identity provider on a separate page, clicking only
   * positively identified "stay signed in" prompts. Saves the session after
   * every confirmed pass, because the site and the provider rotate cookies.
   *
   * Only a definite sign-in page counts as logged out. Network errors and
   * unreadable pages are "uncertain": the saved session is kept and the pass
   * is retried.
   *
   * @returns {Promise<boolean>} true when the session is confirmed
   */
  async performKeepaliveRefresh() {
    if (this.keepaliveRunning) {
      this.debugLog('Keepalive: previous pass still running; skipping');
      return this.sessionState.state === SESSION_STATES.AUTHENTICATED;
    }
    this.keepaliveRunning = true;
    try {
      if (!this.isReady()) {
        console.log('Keepalive: Browser not ready, skipping');
        return false;
      }
      if (!process.env.BASE_URL) {
        console.log('Keepalive: BASE_URL not set, skipping');
        return false;
      }

      await this.recoverBrowserIfGone();
      const result = await this.ensureSession({ refreshProvider: this.providerRefreshDue() });
      this.recordSessionResult(result);

      if (result.state === SESSION_STATES.AUTHENTICATED) {
        await this.saveStorageState();
        if (this.keepaliveConsecutiveFailures > 0) {
          console.log(`Keepalive: Recovered after ${this.keepaliveConsecutiveFailures} uncertain checks`);
        }
        this.keepaliveConsecutiveFailures = 0;
        this.keepaliveCircuitOpen = false;
        this.keepaliveLastRefresh = Date.now();
        console.log(`Keepalive: Session confirmed (${result.via})`);
        return true;
      }

      if (result.state === SESSION_STATES.NEEDS_LOGIN) {
        // Not a failure to retry harder: a person has to sign in. Keep the
        // saved file (its provider cookies may still help another site) and
        // keep checking, in case another instance signs in.
        console.warn(`Keepalive: Sign-in needed (${result.step}). Log in via noVNC, or sign in on another site instance.`);
        return false;
      }

      this.keepaliveConsecutiveFailures++;
      console.warn(`Keepalive: Session uncertain (${result.step}${result.error ? `: ${safeErrorMessage(result.error)}` : ''}); ` +
        `attempt ${this.keepaliveConsecutiveFailures}/${this.keepaliveMaxFailures}`);
      if (this.keepaliveConsecutiveFailures >= this.keepaliveMaxFailures) {
        // Back off instead of stopping: a keeper that gives up sits on a
        // dead session. The next passes still run, at a longer interval.
        this.keepaliveCircuitOpen = true;
        console.error(`Keepalive: ${this.keepaliveConsecutiveFailures} uncertain checks in a row; backing off`);
      }
      return false;
    } catch (error) {
      this.keepaliveConsecutiveFailures++;
      this.recordSessionResult({ state: SESSION_STATES.UNCERTAIN, step: 'error', error: safeErrorMessage(error) });
      console.error(`Keepalive error (failure ${this.keepaliveConsecutiveFailures}/${this.keepaliveMaxFailures}): ${safeErrorMessage(error)}`);
      if (this.keepaliveConsecutiveFailures >= this.keepaliveMaxFailures) this.keepaliveCircuitOpen = true;
      return false;
    } finally {
      this.keepaliveRunning = false;
    }
  }

  recordSessionResult(result) {
    const now = new Date().toISOString();
    this.sessionState = {
      ...this.sessionState,
      state: result.state,
      step: result.step || null,
      checkedAt: now,
      error: result.error ? safeErrorMessage(result.error) : null,
      ...(result.state === SESSION_STATES.AUTHENTICATED ? { lastAuthenticatedAt: now } : {}),
      ...(result.providerRefreshed ? { lastProviderRefreshAt: now } : {})
    };
  }

  providerRefreshDue() {
    const minutes = this.sessionSettings.ssoRefreshMinutes;
    if (!minutes) return false;
    const last = this.sessionState.lastProviderRefreshAt;
    return !last || Date.now() - Date.parse(last) >= minutes * 60 * 1000;
  }

  /**
   * Make sure the site session is good, signing in silently when it is not.
   *
   * @param {{refreshProvider?: boolean}} options - refreshProvider also takes
   *   a round trip through the identity provider, which keeps its own login
   *   (CAS ticket-granting cookie, Entra stay-signed-in) from idling out
   * @returns {Promise<{state, step, via, error?, providerRefreshed?}>}
   */
  async ensureSession({ refreshProvider = false } = {}) {
    const probe = await this.probeSession();
    if (probe.state === SESSION_STATES.UNCERTAIN) return { ...probe, via: 'probe' };

    if (probe.state === SESSION_STATES.AUTHENTICATED && !refreshProvider) {
      return { ...probe, via: 'probe' };
    }

    // Logged out, or time to refresh the provider login: both go through the
    // provider. With a live provider login this needs no prompt.
    let signIn = await this.ssoSignIn();
    if (signIn.state === SESSION_STATES.NEEDS_LOGIN && await this.importSharedSsoCookies({ onlyIfNewer: true })) {
      console.log('Keepalive: Newer sign-in cookies from another site instance; trying again');
      signIn = await this.ssoSignIn();
    }

    if (signIn.state === SESSION_STATES.AUTHENTICATED) {
      return { ...signIn, via: probe.state === SESSION_STATES.AUTHENTICATED ? 'provider refresh' : 'silent sign-in', providerRefreshed: true };
    }
    if (probe.state === SESSION_STATES.AUTHENTICATED) {
      // The site session is fine; only the provider round trip did not finish
      return { ...probe, via: 'probe', providerError: signIn.step };
    }
    return { ...signIn, via: 'silent sign-in' };
  }

  /**
   * Ask the site whether this browser is logged in: a GET of the keepalive
   * path with the context's cookies, not following redirects.
   */
  async probeSession() {
    const siteUrl = process.env.BASE_URL;
    const { keepalivePath, ssoLoginPath, idpHosts } = this.sessionSettings;
    try {
      const response = await this.context.request.get(this.buildUrl(siteUrl, keepalivePath), {
        maxRedirects: 0,
        timeout: TIMEOUTS.NAVIGATION,
        failOnStatusCode: false
      });
      const status = response.status();
      const location = response.headers().location || null;
      await response.dispose().catch(() => {});
      const state = classifyProbe({ status, location }, { siteUrl, ssoLoginPath, idpHosts });
      return { state, step: `probe HTTP ${status}` };
    } catch (error) {
      if (isBrowserGoneError(error)) throw error;
      return { state: SESSION_STATES.UNCERTAIN, step: 'probe failed', error: safeErrorMessage(error) };
    }
  }

  /**
   * Sign in through the identity provider on a separate page. Opens the
   * site's SSO login path and follows it back. Clicks only a positively
   * identified "stay signed in" or "trust this browser" prompt. Any page that
   * asks for credentials, MFA or an account choice ends the attempt: the page
   * is left at about:blank so no half-started sign-in can send an MFA push.
   */
  async ssoSignIn({ timeoutMs = TIMEOUTS.SSO_SIGN_IN } = {}) {
    const siteUrl = process.env.BASE_URL;
    const siteHost = new URL(siteUrl).hostname;
    const { ssoLoginPath, keepalivePath, idpHosts } = this.sessionSettings;
    const loginUrl = new URL(this.buildUrl(siteUrl, ssoLoginPath));
    loginUrl.searchParams.set('destination', keepalivePath);

    const page = await this.context.newPage();
    try {
      try {
        await page.goto(loginUrl.href, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      } catch (error) {
        if (isBrowserGoneError(error)) throw error;
        // A slow redirect chain can outlast the first load; keep reading below
        this.debugLog(`SSO sign-in: first load did not finish: ${safeErrorMessage(error)}`);
      }

      const deadline = Date.now() + timeoutMs;
      let last = { state: SESSION_STATES.UNCERTAIN, step: 'loading' };
      let clicks = 0;
      while (Date.now() < deadline) {
        const signals = await page.evaluate(readAuthSignals).catch(() => null);
        if (signals) {
          last = classifyPage({ url: page.url(), siteHost, idpHosts, signals });
          if (last.state === SESSION_STATES.AUTHENTICATED) {
            // Confirm with the server, not just the page
            const probe = await this.probeSession();
            if (probe.state === SESSION_STATES.AUTHENTICATED) return { ...probe, step: 'signed in' };
          } else if (last.state === SESSION_STATES.NEEDS_LOGIN) {
            await page.goto('about:blank').catch(() => {});
            return last;
          } else if ((last.step === 'stay-signed-in' || last.step === 'trust-browser') && clicks < 3) {
            clicks++;
            await this.answerStaySignedIn(page, last.step);
          } else if (last.step === 'site' && new URL(page.url()).hostname === siteHost) {
            // Back on the site without the logged-in marker: ask the server
            const probe = await this.probeSession();
            if (probe.state !== SESSION_STATES.UNCERTAIN) {
              return probe.state === SESSION_STATES.AUTHENTICATED ? { ...probe, step: 'signed in' } : { ...probe, step: 'site-login' };
            }
          }
        }
        await page.waitForTimeout(500);
      }
      return { state: SESSION_STATES.UNCERTAIN, step: `timed out (${last.step})` };
    } finally {
      await page.close().catch(() => {});
    }
  }

  // Click "Yes" on Microsoft's "Stay signed in?" or Duo's "trust this browser".
  async answerStaySignedIn(page, step) {
    try {
      if (step === 'stay-signed-in') {
        const remember = page.locator('#KmsijCheckbox');
        if (await remember.count() > 0) await remember.check().catch(() => {});
        await page.locator('#idSIButton9').click({ timeout: 5000 });
      } else {
        await page.locator('#trust-browser-button, button:has-text("Yes, this is my device"), button:has-text("Trust browser")')
          .first().click({ timeout: 5000 });
      }
      console.log(`Keepalive: answered the ${step} prompt`);
    } catch (error) {
      this.debugLog(`Could not answer ${step}: ${safeErrorMessage(error)}`);
    }
  }

  /**
   * Relaunch the browser from the saved session when it has died (crash or
   * killed driver). Calls on a dead browser fail with "Target closed".
   */
  async recoverBrowserIfGone() {
    const gone = !this.browser || !this.browser.isConnected() || !this.context || !this.page
      || this.page.isClosed();
    if (!gone) return false;
    console.warn('Keepalive: Browser or page is gone; relaunching from the saved session');
    await this.relaunchFromSavedSession();
    return true;
  }

  async relaunchFromSavedSession() {
    const oldBrowser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    if (oldBrowser) await withTimeout(oldBrowser.close(), TIMEOUTS.SHUTDOWN, 'browser close').catch(() => {});
    const browser = await this.launchBrowser();
    const storageState = JSON.parse(await fs.readFile(this.storageStatePath, 'utf8'));
    this.context = await browser.newContext(this.buildContextOptions({ storageState }));
    this.page = await this.context.newPage();
  }

  /**
   * Write JSON readable only by this user, atomically (temp file + rename),
   * so a crash never leaves half a session file.
   */
  async writePrivateJson(filePath, data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // A unique name per write: saves can overlap within one process, and
    // instances in different containers (often the same pid) share a folder.
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await fs.rename(tmp, filePath);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Copy this browser's identity-provider cookies to the folder all site
   * instances share, so a sign-in on one site rescues the others.
   */
  async writeSharedSsoCookies(storageState) {
    const cookies = pickSsoCookies(storageState, this.sessionSettings.ssoCookieDomains);
    if (cookies.length === 0) return false;
    await this.writePrivateJson(this.sharedSsoPath, {
      savedAt: new Date().toISOString(),
      site: process.env.BASE_URL ? new URL(process.env.BASE_URL).hostname : null,
      cookies
    });
    this.sharedSsoMtime = (await fs.stat(this.sharedSsoPath)).mtimeMs;
    return true;
  }

  /**
   * Add the shared identity-provider cookies to this browser.
   *
   * @param {{onlyIfNewer?: boolean}} options - skip when the file has not
   *   changed since this instance last read or wrote it
   * @returns {Promise<boolean>} true when cookies were added
   */
  async importSharedSsoCookies({ onlyIfNewer = false } = {}) {
    let stat;
    try {
      stat = await fs.stat(this.sharedSsoPath);
    } catch {
      return false;
    }
    if (onlyIfNewer && stat.mtimeMs <= this.sharedSsoMtime) return false;
    let shared;
    try {
      shared = JSON.parse(await fs.readFile(this.sharedSsoPath, 'utf8'));
    } catch (error) {
      console.warn(`Shared sign-in cookies unreadable: ${error.message}`);
      return false;
    }
    // Never take anything but provider cookies from the shared file
    const cookies = pickSsoCookies(shared, this.sessionSettings.ssoCookieDomains);
    this.sharedSsoMtime = stat.mtimeMs;
    if (cookies.length === 0 || !this.context) return false;
    await this.context.addCookies(cookies);
    return true;
  }

  /**
   * Sign this instance in from the shared provider cookies, without a
   * prompt: import them, go through the site's SSO login, save.
   */
  async signInFromSharedSso() {
    if (!this.context) await this.relaunchWithoutSession();
    const imported = await this.importSharedSsoCookies();
    const result = await this.ssoSignIn();
    this.recordSessionResult({ ...result, providerRefreshed: result.state === SESSION_STATES.AUTHENTICATED });
    if (result.state === SESSION_STATES.AUTHENTICATED) await this.saveStorageState();
    return { ...result, importedSharedCookies: imported };
  }

  async relaunchWithoutSession() {
    const browser = await this.launchBrowser();
    let storageState;
    try {
      storageState = JSON.parse(await fs.readFile(this.storageStatePath, 'utf8'));
    } catch {
      storageState = undefined;
    }
    this.context = await browser.newContext(this.buildContextOptions(storageState ? { storageState } : {}));
    this.page = await this.context.newPage();
  }

  /**
   * Start the keepalive. Passes run at the configured interval with +-20%
   * jitter (so site instances do not all hit the provider at once), and
   * twice as far apart while backing off after uncertain checks.
   */
  startKeepalive() {
    if (!this.keepaliveEnabled) {
      console.log('Keepalive disabled via KEEPALIVE_ENABLED=false');
      return;
    }

    // Stop existing keepalive first to prevent duplicates
    this.stopKeepalive();

    this.keepaliveConsecutiveFailures = 0;
    this.keepaliveCircuitOpen = false;

    const intervalMs = this.keepaliveIntervalMinutes * 60 * 1000;
    console.log(`Starting internal keepalive: will refresh session every ${this.keepaliveIntervalMinutes} minutes`);
    console.log(`Keepalive: backs off after ${this.keepaliveMaxFailures} uncertain checks in a row`);

    const schedule = () => {
      const base = this.keepaliveCircuitOpen ? intervalMs * 2 : intervalMs;
      this.keepaliveInterval = setTimeout(async () => {
        await this.performKeepaliveRefresh().catch(error => {
          console.error('Keepalive: pass failed:', error.message);
        });
        if (this.keepaliveInterval !== null) schedule();
      }, jitteredDelay(base));
      if (typeof this.keepaliveInterval.unref === 'function') this.keepaliveInterval.unref();
    };

    console.log('Keepalive: Performing immediate first refresh...');
    this.performKeepaliveRefresh().catch(error => {
      console.error('Keepalive: Immediate refresh failed:', error.message);
    });
    schedule();

    console.log('Internal keepalive started');
  }

  /**
   * Stop internal keepalive mechanism
   */
  stopKeepalive() {
    if (this.keepaliveInterval) {
      clearTimeout(this.keepaliveInterval);
      this.keepaliveInterval = null;
      console.log('Internal keepalive stopped');
    }
  }

  /**
   * Keepalive and session status.
   */
  getKeepaliveStatus() {
    return {
      enabled: this.keepaliveEnabled,
      running: this.keepaliveInterval !== null,
      intervalMinutes: this.keepaliveIntervalMinutes,
      session: { ...this.sessionState },
      circuitBreaker: {
        open: this.keepaliveCircuitOpen,
        consecutiveFailures: this.keepaliveConsecutiveFailures,
        maxFailures: this.keepaliveMaxFailures
      }
    };
  }

  async close() {
    console.log('Closing PlaywrightManager resources...');

    // Stop keepalive before closing
    this.stopKeepalive();

    // Reset keepalive timestamp to allow immediate refresh after reopen
    this.keepaliveLastRefresh = null;

    try {
      if (this.page) {
        await withTimeout(this.page.close(), TIMEOUTS.SHUTDOWN, 'Page close');
        console.log('Page closed');
      }
    } catch (error) {
      console.error('Error closing page:', error.message);
    } finally {
      this.page = null;
    }

    try {
      if (this.context) {
        await withTimeout(this.context.close(), TIMEOUTS.SHUTDOWN, 'Context close');
        console.log('Context closed');
      }
    } catch (error) {
      console.error('Error closing context:', error.message);
    } finally {
      this.context = null;
    }

    try {
      if (this.browser && this.runtime.native) {
        await this.closeNativeBrowser(this.browser, this.browserPid);
      } else if (this.browser) {
        await withTimeout(this.browser.close(), TIMEOUTS.SHUTDOWN, 'Browser close');
        console.log('Browser closed');
      }
    } catch (error) {
      console.error('Error closing browser:', error.message);
    } finally {
      this.browser = null;
      this.browserHeadless = null;
      this.browserPid = null;
    }

    console.log('PlaywrightManager cleanup completed');
  }

  /**
   * Get detailed content information by node ID
   * Tries edit interface first, falls back to view interface
   */
  async getContentDetail(nodeId) {
    try {
      this.debugLog('getContentDetail method STARTED with nodeId:', nodeId);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `getContentDetail called with nodeId: ${nodeId}\n`);

      if (!this.page) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'No active page available\n');
        throw new Error('No active page for content detail extraction');
      }

      // Get the base URL from environment
      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'BASE_URL not set\n');
        throw new Error('BASE_URL environment variable is required for content detail extraction');
      }

      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `BASE_URL: ${baseUrl}\n`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Current page URL before navigation: ${await this.page.url()}\n`);

      // Always navigate to base URL first to ensure we're on the correct domain
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Navigating to base URL: ${baseUrl}\n`);
      await this.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `After base URL navigation, current URL: ${await this.page.url()}\n`);

      // Try edit interface first
      const editUrl = this.buildUrl(baseUrl, `node/${nodeId}/edit`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Attempting to access content via edit URL: ${editUrl}\n`);

      try {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'Navigating to edit URL...\n');
        await this.page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `After edit URL navigation, current URL: ${await this.page.url()}\n`);

        // Check if we successfully reached the edit page
        const currentUrl = this.page.url();
        const isEditPage = currentUrl.includes(`/node/${nodeId}/edit`) || currentUrl.includes('edit');

        if (isEditPage) {
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'Successfully accessed edit page, extracting content details\n');

          // Extract content using DOM scraping
          const contentData = await this.extractContentFromPage(nodeId, 'edit');
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Extraction complete, returning success\n`);
          return {
            success: true,
            content: contentData
          };
        } else {
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Edit page not accessible, current URL: ${currentUrl}\n`);
          throw new Error('Edit page not accessible');
        }
      } catch (editError) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Edit interface not accessible: ${editError.message}\n`);

        // Fallback to view interface
        const viewUrl = this.buildUrl(baseUrl, `node/${nodeId}`);
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Attempting to access content via view URL: ${viewUrl}\n`);

        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'Navigating to view URL...\n');
        await this.page.goto(viewUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `After view URL navigation, current URL: ${await this.page.url()}\n`);

        // Check if we reached the view page
        const currentUrl = this.page.url();
        const isViewPage = currentUrl.includes(`/node/${nodeId}`) && !currentUrl.includes('/edit');

        if (isViewPage) {
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), 'Successfully accessed view page, extracting content details\n');

          // Extract content using DOM scraping
          const contentData = await this.extractContentFromPage(nodeId, 'view');
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Extraction complete, returning success\n`);
          return {
            success: true,
            content: contentData
          };
        } else {
          this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `View page not accessible either, current URL: ${currentUrl}\n`);
          throw new Error('Could not access content via edit or view interfaces');
        }
      }
    } catch (error) {
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_detail.log'), `Error getting content detail: ${error.message}\n`);
      return {
        success: false,
        error: error.message,
        nodeId: nodeId
      };
    }
  }

  /**
   * Extract content data from the current page using DOM scraping
   */
  async extractContentFromPage(nodeId, interfaceType) {
    console.log(`Extracting content from ${interfaceType} interface`);

    try {
      // Use robust fallback extraction method
      const contentData = await this.extractContentViaFallback(nodeId, interfaceType);
      return contentData;

    } catch (error) {
      console.error('Error extracting content from page:', error);
      // Return basic information even if extraction fails
      return {
        nodeId: nodeId,
        title: await this.page.title(),
        url: this.page.url(),
        interface: interfaceType,
        data: {},
        extractedAt: new Date().toISOString(),
        extractionError: error.message
      };
    }
  }

  /**
   * Extract content using fallback methods (DOM scraping)
   */
  async extractContentViaFallback(nodeId, interfaceType) {
    console.log('Attempting fallback content extraction');

    const contentData = await this.page.evaluate(({ nodeId, interfaceType }) => {
      const data = {};

      // Extract title
      const titleElement = document.querySelector('h1') || document.querySelector('.page-title') || document.querySelector('title');
      data.title = titleElement ? titleElement.textContent.trim() : document.title;

      // Extract body content
      const bodySelectors = ['.field--name-body', '.node__content', 'article .content', '.content', '#content'];
      for (const selector of bodySelectors) {
        const element = document.querySelector(selector);
        if (element) {
          data.body = element.textContent.trim();
          break;
        }
      }

      // Extract common fields based on interface
      if (interfaceType === 'edit') {
        // Extract from form fields
        const formFields = document.querySelectorAll('input[name], textarea[name], select[name]');
        formFields.forEach(field => {
          const name = field.name;
          const value = field.value || field.textContent;
          if (name && value) {
            data[name] = value.trim();
          }
        });
      } else {
        // Extract from view page structure
        const fieldSelectors = [
          '.field--name-field-summary',
          '.field--name-field-tags',
          '.field--name-field-category',
          '.field--name-created',
          '.field--name-changed'
        ];

        fieldSelectors.forEach(selector => {
          const element = document.querySelector(selector);
          if (element) {
            const label = element.querySelector('.field__label');
            const value = element.querySelector('.field__item') || element;
            const fieldName = label ? label.textContent.trim().toLowerCase().replace(/\s+/g, '_') : selector.split('--name-')[1];
            data[fieldName] = value.textContent.trim();
          }
        });
      }

      return data;
    }, { nodeId, interfaceType });

    return {
      nodeId: nodeId,
      title: await this.page.title(),
      url: this.page.url(),
      interface: interfaceType,
      data: contentData,
      extractedAt: new Date().toISOString(),
      extractionMethod: 'fallback'
    };
  }

  /**
   * List the blocks placed in a node's Layout Builder layout.
   *
   * Layout Builder addresses each block by section delta, region, and UUID, so
   * those three values are what every other layout call needs. The admin label
   * and block plugin ID come free from the layout markup; the list of
   * configurable field names costs one page load per block, so it is opt-in.
   *
   * @param {string|number} nodeId - Node whose layout to inspect
   * @param {Object} options - { withFields: also list each block's form fields }
   * @returns {Object} Result with the block list
   */
  async queryLayoutBlocks(nodeId, options = {}) {
    const { withFields = false } = options;

    try {
      if (!this.page) {
        throw new Error('No active page for layout query');
      }

      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for layout queries');
      }

      const layoutUrl = this.buildUrl(baseUrl, `node/${nodeId}/layout`);
      console.log('Navigating to layout page:', layoutUrl);
      await this.page.goto(layoutUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      await this.page.waitForSelector('[data-layout-block-uuid], .layout-builder', { timeout: TIMEOUTS.FORM_LOAD });

      const blocks = await this.page.evaluate(() => {
        const found = [];

        // Each block sits inside a section wrapper. The section's "Add block"
        // link is the reliable carrier of the delta and region, because the
        // block elements themselves only expose the UUID.
        const sections = document.querySelectorAll('.layout-builder__section');

        const readSectionAddress = section => {
          const addLink = section.querySelector('a[href*="/layout_builder/choose/block/"]');
          if (!addLink) return null;
          const match = (addLink.getAttribute('href') || '')
            .match(/\/layout_builder\/choose\/block\/[^/]+\/[^/]+\/(\d+)\/([^/?#]+)/);
          return match ? { delta: parseInt(match[1], 10), region: match[2] } : null;
        };

        sections.forEach(section => {
          const address = readSectionAddress(section);
          const blockElements = section.querySelectorAll('[data-layout-block-uuid]');

          blockElements.forEach(element => {
            // Layout Builder renders the admin label as '"My label" block'
            const rawLabel = element.getAttribute('data-layout-content-preview-placeholder-label') || '';
            const labelMatch = rawLabel.match(/^"(.*)"\s+block$/);

            found.push({
              uuid: element.getAttribute('data-layout-block-uuid'),
              delta: address ? address.delta : null,
              region: address ? address.region : null,
              pluginId: element.getAttribute('data-block-plugin-id') || null,
              label: labelMatch ? labelMatch[1] : (rawLabel || null),
              preview: element.textContent.trim().replace(/\s+/g, ' ').slice(0, 120)
            });
          });
        });

        return found;
      });

      const usable = blocks.filter(block => block.uuid && block.delta !== null && block.region);
      if (usable.length !== blocks.length) {
        console.warn(`${blocks.length - usable.length} layout block(s) had no resolvable section address and were dropped`);
      }

      // Labels and plugin IDs come straight off the layout markup. Field names
      // require opening each block's configure form, so they stay opt-in.
      if (withFields) {
        for (const block of usable) {
          const detail = await this.getLayoutBlockDetail(nodeId, block.delta, block.region, block.uuid);
          block.fields = detail.success ? Object.keys(detail.block.data) : [];
        }
      }

      return {
        success: true,
        nodeId: nodeId,
        blocks: usable,
        count: usable.length
      };
    } catch (error) {
      console.error('Error querying layout blocks:', error);
      return {
        success: false,
        error: error.message,
        suggestion: 'Ensure the node uses Layout Builder and you have permission to edit its layout'
      };
    }
  }

  /**
   * Build the Layout Builder URL that renders a single block's configure form.
   */
  buildLayoutBlockUrl(baseUrl, nodeId, delta, region, uuid) {
    return this.buildUrl(
      baseUrl,
      `layout_builder/update/block/overrides/node.${nodeId}/${delta}/${region}/${uuid}`
    );
  }

  /**
   * Read the configure form of a single Layout Builder block.
   *
   * @returns {Object} Result with the block's label and all form field values
   */
  async getLayoutBlockDetail(nodeId, delta, region, uuid) {
    try {
      if (!this.page) {
        throw new Error('No active page for layout block query');
      }

      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for layout queries');
      }

      const blockUrl = this.buildLayoutBlockUrl(baseUrl, nodeId, delta, region, uuid);
      await this.page.goto(blockUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      // 'attached' rather than the default 'visible': a page can render a hidden
      // form (e.g. site search) ahead of the one being edited.
      await this.page.waitForSelector('form', { state: 'attached', timeout: TIMEOUTS.FORM_LOAD });

      const data = await this.page.evaluate(() => {
        const values = {};
        const fields = document.querySelectorAll('input[name], textarea[name], select[name]');

        fields.forEach(field => {
          const name = field.getAttribute('name');
          if (!name) return;

          // Radios and checkboxes report their checked state, not their value
          if (field.type === 'checkbox' || field.type === 'radio') {
            if (field.checked) values[name] = field.value;
            else if (!(name in values)) values[name] = null;
            return;
          }

          values[name] = field.value;
        });

        return values;
      });

      return {
        success: true,
        block: {
          nodeId: nodeId,
          delta: delta,
          region: region,
          uuid: uuid,
          label: data['settings[label]'] !== undefined ? data['settings[label]'] : null,
          url: this.page.url(),
          data: data
        }
      };
    } catch (error) {
      console.error('Error reading layout block:', error);
      return { success: false, error: error.message, uuid: uuid };
    }
  }

  /**
   * Update one Layout Builder block's configuration.
   *
   * Layout Builder stages edits in a per-user tempstore: submitting this form
   * changes nothing on the live page until saveLayout() is called. Batch several
   * updates and save once, or pass save: true to persist immediately.
   *
   * @param {string|number} nodeId - Node whose layout holds the block
   * @param {number} delta - Section delta
   * @param {string} region - Region machine name
   * @param {string} uuid - Block UUID
   * @param {Object} updates - Form field name/value pairs
   * @param {Object} options - { save: also persist the layout afterwards }
   */
  async updateLayoutBlock(nodeId, delta, region, uuid, updates, options = {}) {
    const { save = false } = options;

    try {
      if (!this.page) {
        throw new Error('No active page for layout block update');
      }

      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for layout updates');
      }

      const blockUrl = this.buildLayoutBlockUrl(baseUrl, nodeId, delta, region, uuid);
      console.log('Navigating to layout block form:', blockUrl);
      await this.page.goto(blockUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      await this.page.waitForSelector('form', { state: 'attached', timeout: TIMEOUTS.FORM_LOAD });

      // Block forms are plugin-defined, so there is no schema to consult -
      // field types are inferred from the rendered widget.
      const updateResults = await this.updateFormFields(updates, null);

      if (updateResults.updated.length === 0) {
        const reasons = updateResults.skipped.map(field => `${field.field}: ${field.reason}`).join('; ');
        return {
          success: false,
          uuid: uuid,
          error: `No fields could be updated on block ${uuid}, form not submitted${reasons ? ` (${reasons})` : ''}`,
          updatedFields: [],
          skippedFields: updateResults.skipped
        };
      }

      // The block form's submit button is labelled "Update" (or "Add block")
      const submitButton = this.page.locator(
        'input[type="submit"][value="Update"], button[type="submit"]:has-text("Update"), ' +
        'input[type="submit"][value*="Add block"], button[type="submit"]:has-text("Add block")'
      ).first();

      if (await submitButton.count() === 0) {
        throw new Error('Could not find the Update button on the block configure form');
      }

      await submitButton.click();

      try {
        await this.page.waitForLoadState('networkidle', { timeout: TIMEOUTS.NETWORK_IDLE });
      } catch {
        this.debugLog('Network idle timeout after block update, continuing');
      }

      const result = {
        success: true,
        nodeId: nodeId,
        delta: delta,
        region: region,
        uuid: uuid,
        message: `Block ${uuid} staged in the layout`,
        saved: false,
        updatedFields: updateResults.updated,
        skippedFields: updateResults.skipped
      };

      if (save) {
        const saveResult = await this.saveLayout(nodeId);
        result.saved = saveResult.success;
        if (!saveResult.success) {
          result.success = false;
          result.error = saveResult.error;
        }
      }

      return result;
    } catch (error) {
      console.error('Error updating layout block:', error);
      return { success: false, error: error.message, uuid: uuid };
    }
  }

  /**
   * Persist staged Layout Builder changes for a node.
   */
  async saveLayout(nodeId) {
    return await this.submitLayoutAction(nodeId, {
      selector: 'input[type="submit"][value*="Save layout"], button:has-text("Save layout")',
      action: 'save',
      missingMessage: 'Could not find the "Save layout" button - there may be no staged changes'
    });
  }

  /**
   * Drop staged Layout Builder changes for a node without saving them.
   */
  async discardLayoutChanges(nodeId) {
    const result = await this.submitLayoutAction(nodeId, {
      selector: 'input[type="submit"][value*="Discard changes"], button:has-text("Discard changes"), a:has-text("Discard changes")',
      action: 'discard',
      missingMessage: 'Could not find the "Discard changes" button - there may be no staged changes'
    });

    if (!result.success) return result;

    // Discarding asks for confirmation on its own page
    const confirmButton = this.page.locator(
      'input[type="submit"][value*="Confirm"], button:has-text("Confirm"), input[type="submit"][value*="Discard"]'
    ).first();

    if (await confirmButton.count() > 0) {
      await confirmButton.click();
      try {
        await this.page.waitForLoadState('networkidle', { timeout: TIMEOUTS.NETWORK_IDLE });
      } catch {
        this.debugLog('Network idle timeout after discard confirmation, continuing');
      }
    }

    return result;
  }

  /**
   * Shared driver for the Save/Discard buttons on the layout edit page.
   */
  async submitLayoutAction(nodeId, { selector, action, missingMessage }) {
    try {
      if (!this.page) {
        throw new Error(`No active page for layout ${action}`);
      }

      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error(`BASE_URL environment variable is required for layout ${action}`);
      }

      const layoutUrl = this.buildUrl(baseUrl, `node/${nodeId}/layout`);
      await this.page.goto(layoutUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });

      // Wait for the action button itself. Waiting on a generic 'form' picks up
      // whichever form renders first (often a hidden search form) and stalls.
      try {
        await this.page.waitForSelector(selector, { state: 'attached', timeout: TIMEOUTS.FORM_LOAD });
      } catch {
        throw new Error(missingMessage);
      }

      const button = this.page.locator(selector).first();
      if (await button.count() === 0) {
        throw new Error(missingMessage);
      }

      await button.click();

      try {
        await this.page.waitForLoadState('networkidle', { timeout: TIMEOUTS.NETWORK_IDLE });
      } catch {
        this.debugLog(`Network idle timeout after layout ${action}, continuing`);
      }

      return {
        success: true,
        nodeId: nodeId,
        action: action,
        message: `Layout ${action === 'save' ? 'saved' : 'changes discarded'} for node ${nodeId}`,
        redirectUrl: this.page.url()
      };
    } catch (error) {
      console.error(`Error during layout ${action}:`, error);
      return { success: false, error: error.message, nodeId: nodeId, action: action };
    }
  }

  isReady() {
    return !!(this.browser && this.context && this.page);
  }

  /**
   * Extract select/option metadata from a content type's add form.
   * Returns a map of field names to their available options.
   */
  async getFormSelectOptions(contentType) {
    if (!this.page) {
      throw new Error('No active page');
    }

    const baseUrl = process.env.BASE_URL;
    if (!baseUrl) {
      throw new Error('BASE_URL environment variable is required');
    }

    const createUrl = this.buildUrl(baseUrl, `node/add/${contentType}`);
    await this.page.goto(createUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
    await this.page.waitForSelector('form', { timeout: TIMEOUTS.FORM_LOAD });

    const options = await this.page.evaluate(() => {
      const result = {};
      document.querySelectorAll('select[name]').forEach(select => {
        const name = select.getAttribute('name');
        result[name] = Array.from(select.options)
          .filter(opt => opt.value && opt.value !== '_none')
          .map(opt => ({ value: opt.value, label: opt.textContent.trim() }));
      });
      return result;
    });

    return { success: true, contentType, options };
  }

  /**
   * Update content by node ID
   * Navigates to edit page and updates fields based on provided data
   */
  async updateContent(nodeId, updates) {
    try {
      this.debugLog('updateContent method STARTED with nodeId:', nodeId);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `updateContent called with nodeId: ${nodeId}\n`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Updates: ${JSON.stringify(updates)}\n`);

      if (!this.page) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), 'No active page available\n');
        throw new Error('No active page for content update');
      }

      // Get the base URL from environment
      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), 'BASE_URL not set\n');
        throw new Error('BASE_URL environment variable is required for content update');
      }

      // Navigate to edit page
      const editUrl = this.buildUrl(baseUrl, `node/${nodeId}/edit`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Navigating to edit URL: ${editUrl}\n`);

      await this.page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });

      // Wait for the form to be fully loaded
      await this.page.waitForSelector('form', { timeout: TIMEOUTS.FORM_LOAD });
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), 'Edit form loaded\n');

      // Check if we successfully reached the edit page
      const currentUrl = this.page.url();
      const isEditPage = currentUrl.includes(`/node/${nodeId}/edit`) || currentUrl.includes('edit');

      if (!isEditPage) {
        throw new Error(`Could not access edit page for node ${nodeId}. Current URL: ${currentUrl}`);
      }

      // Load schema for content type if available
      const contentType = await this.detectContentType();
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Detected content type: ${contentType}\n`);

      const schema = await this.loadSchemaForContentType(contentType);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Schema loaded: ${schema ? 'yes' : 'no'}\n`);

      // Update fields based on schema or field names
      const updateResults = await this.updateFormFields(updates, schema);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Fields updated: ${JSON.stringify(updateResults)}\n`);

      // Nothing resolved to a real form field - saving here would re-save the
      // node unchanged and hide the fact that the update never applied.
      if (updateResults.updated.length === 0) {
        const reasons = updateResults.skipped.map(field => `${field.field}: ${field.reason}`).join('; ');
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `No fields updated, skipping save. ${reasons}\n`);

        return {
          success: false,
          nodeId: nodeId,
          error: `No fields could be updated on node ${nodeId}, form not submitted`,
          updatedFields: [],
          skippedFields: updateResults.skipped
        };
      }

      // Submit the form
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), 'Submitting form...\n');

      // Look for the Save button (Drupal typically uses "Save" as button text)
      const saveButton = this.page.locator('input[type="submit"][value*="Save"], button[type="submit"]:has-text("Save")').first();

      if (await saveButton.count() > 0) {
        await saveButton.click();

        // Wait for navigation or success message
        // Drupal typically redirects to the view page after save
        try {
          await this.page.waitForLoadState('networkidle', { timeout: TIMEOUTS.NETWORK_IDLE });
        } catch (error) {
          // If networkidle times out, that's okay - check for success message
          this.debugLog('Network idle timeout, checking for success indicators');
        }

        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), 'Form submitted successfully\n');

        return {
          success: true,
          nodeId: nodeId,
          message: `Content ${nodeId} updated successfully`,
          updatedFields: updateResults.updated,
          skippedFields: updateResults.skipped,
          redirectUrl: this.page.url()
        };
      } else {
        throw new Error('Could not find Save button on edit form');
      }

    } catch (error) {
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_update.log'), `Error updating content: ${error.message}\n`);
      return {
        success: false,
        error: error.message,
        nodeId: nodeId
      };
    }
  }

  /**
   * Create new content by content type
   * Navigates to content creation page, fills form fields, and submits
   *
   * @param {string} contentType - Machine name of content type (e.g., 'article', 'page')
   * @param {Object} fields - Field values as key-value pairs
   * @returns {Object} Result with success status, node ID if created, and field information
   */
  async createContent(contentType, fields) {
    try {
      this.debugLog('createContent method STARTED with contentType:', contentType);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `createContent called with contentType: ${contentType}\n`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Fields: ${JSON.stringify(fields)}\n`);

      if (!this.page) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'No active page available\n');
        throw new Error('No active page for content creation');
      }

      // Get the base URL from environment
      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'BASE_URL not set\n');
        throw new Error('BASE_URL environment variable is required for content creation');
      }

      // Validate request using shared validation function
      const validationResult = validateContentRequest(contentType, fields);
      if (!validationResult.valid) {
        throw new Error(validationResult.error);
      }

      // First, verify the content type exists
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'Verifying content type exists...\n');
      const contentTypesResult = await this.queryContentTypes();

      if (!contentTypesResult.success) {
        throw new Error(`Failed to query available content types: ${contentTypesResult.error}`);
      }

      const availableType = contentTypesResult.contentTypes.find(
        ct => ct.machineName === contentType
      );

      if (!availableType) {
        const availableTypes = contentTypesResult.contentTypes.map(ct => ct.machineName).join(', ');
        throw new Error(
          `Content type "${contentType}" not found. Available types: ${availableTypes}`
        );
      }

      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Content type "${contentType}" verified\n`);

      // Navigate to content creation page
      const createUrl = this.buildUrl(baseUrl, `node/add/${contentType}`);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Navigating to create URL: ${createUrl}\n`);

      await this.page.goto(createUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });

      // Wait for the form to be fully loaded
      await this.page.waitForSelector('form', { timeout: TIMEOUTS.FORM_LOAD });
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'Create form loaded\n');

      // Check if we successfully reached the create page
      const currentUrl = this.page.url();
      const isCreatePage = currentUrl.includes(`/node/add/${contentType}`) || currentUrl.includes('/node/add');

      if (!isCreatePage) {
        throw new Error(`Could not access create page for content type "${contentType}". Current URL: ${currentUrl}`);
      }

      // Load schema for content type if available
      const schema = await this.loadSchemaForContentType(contentType);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Schema loaded: ${schema ? 'yes' : 'no'}\n`);

      // Check for required fields in schema
      if (schema && schema.fields) {
        const requiredFields = Object.entries(schema.fields)
          .filter(([_, fieldDef]) => fieldDef.required)
          .map(([fieldName, _]) => fieldName);

        const missingRequired = requiredFields.filter(reqField => !fields.hasOwnProperty(reqField));

        if (missingRequired.length > 0) {
          throw new Error(
            `Missing required fields: ${missingRequired.join(', ')}. Required fields for ${contentType}: ${requiredFields.join(', ')}`
          );
        }
      }

      // Fill in fields - only touch fields that are explicitly provided
      const updateResults = await this.updateFormFields(fields, schema);
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Fields filled: ${JSON.stringify(updateResults)}\n`);

      // Submit the form
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'Submitting form...\n');

      // Look for the Save button
      const saveButton = this.page.locator('input[type="submit"][value*="Save"], button[type="submit"]:has-text("Save")').first();

      if (await saveButton.count() > 0) {
        await saveButton.click();

        // Wait for navigation - Drupal redirects to the view page after creation
        try {
          await this.page.waitForLoadState('networkidle', { timeout: TIMEOUTS.NETWORK_IDLE });
        } catch (error) {
          this.debugLog('Network idle timeout, checking for success indicators');
        }

        this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), 'Form submitted successfully\n');

        // Extract the new node ID from the redirect URL
        const redirectUrl = this.page.url();
        let nodeIdMatch = redirectUrl.match(/\/node\/(\d+)/);
        let nodeId = nodeIdMatch ? parseInt(nodeIdMatch[1]) : null;

        // If no node ID found in URL (e.g., using path aliases), try to extract from edit link
        if (!nodeId) {
          this.debugLog('No node ID in redirect URL, attempting to find edit link');
          try {
            // Wait a moment for the page to fully load
            await this.page.waitForLoadState('domcontentloaded', { timeout: TIMEOUTS.DOM_CONTENT_LOADED });

            // Try multiple selectors for edit links
            const editSelectors = [
              'a[href*="/node/"][href*="/edit"]',
              'a:has-text("Edit")',
              'ul.tabs a[href*="/edit"]',
              'nav a[href*="/edit"]',
              '.tabs__link[href*="/edit"]'
            ];

            for (const selector of editSelectors) {
              try {
                const editLink = this.page.locator(selector).first();
                const count = await editLink.count();

                if (count > 0) {
                  const editHref = await editLink.getAttribute('href');
                  this.debugLog(`Found edit link with selector "${selector}": ${editHref}`);

                  if (editHref) {
                    // Extract node ID from edit link (e.g., /node/123/edit)
                    const editNodeIdMatch = editHref.match(/\/node\/(\d+)/);
                    if (editNodeIdMatch) {
                      nodeId = parseInt(editNodeIdMatch[1]);
                      this.debugLog(`Extracted node ID ${nodeId} from edit link`);
                      break;
                    }
                  }
                }
              } catch (e) {
                // Try next selector
                continue;
              }
            }
          } catch (error) {
            this.debugLog(`Error finding edit link: ${error.message}`);
          }
        }

        return {
          success: true,
          nodeId: nodeId,
          contentType: contentType,
          message: nodeId
            ? `Content created successfully with node ID ${nodeId}`
            : 'Content created successfully',
          filledFields: updateResults.updated,
          skippedFields: updateResults.skipped,
          redirectUrl: redirectUrl
        };
      } else {
        throw new Error('Could not find Save button on create form');
      }

    } catch (error) {
      this.debugFileLog(path.join(this.runtime.tmpDir, 'content_create.log'), `Error creating content: ${error.message}\n`);
      return {
        success: false,
        error: error.message,
        contentType: contentType
      };
    }
  }

  /**
   * Detect content type from edit page
   */
  async detectContentType() {
    try {
      const contentType = await this.page.evaluate(() => {
        // Drupal renders a hidden form_id on every node form, shaped as
        // node_<machine_name>_form or node_<machine_name>_edit_form. This is
        // the most reliable source because it keeps underscores intact.
        const formId = document.querySelector('input[name="form_id"]')?.value || '';
        const formIdMatch = formId.match(/^node_(.+)_form$/);
        if (formIdMatch) {
          return formIdMatch[1].replace(/_edit$/, '');
        }

        // data-drupal-selector carries the same name with underscores rendered
        // as dashes (node-ps-events-edit-form), so convert them back.
        const form = document.querySelector('form[data-drupal-selector*="node-"]');
        if (form) {
          const selector = form.getAttribute('data-drupal-selector') || '';
          const selectorMatch = selector.match(/^node-(.+)-form$/);
          if (selectorMatch) {
            return selectorMatch[1].replace(/-edit$/, '').replace(/-/g, '_');
          }
        }

        // Fall back to the node/add/<type> path on a creation form
        const formAction = document.querySelector('form')?.action || '';
        const urlMatch = formAction.match(/\/node\/add\/([a-z0-9_]+)/);
        if (urlMatch) return urlMatch[1];

        return null;
      });

      return contentType || 'unknown';
    } catch (error) {
      console.error('Error detecting content type:', error);
      return 'unknown';
    }
  }

  /**
   * Upload one file as a new media entity through the media add form.
   *
   * Reads the site schema (schemas/sites/<host>/<mediaType>.json) for the file
   * input and field selectors when present; otherwise falls back to the first
   * file input on the form and Drupal core field names.
   *
   * @param {string} mediaType - Media type machine name, e.g. "document"
   * @param {Object} file
   * @param {string} file.filename - File name Drupal should store
   * @param {Buffer} file.buffer - File contents
   * @param {string} [file.name] - Media name; Drupal derives one when omitted
   * @param {boolean} [file.published] - Force the published state
   * @returns {Promise<Object>} { success, mediaId, fileUrl, ... } or { success: false, error }
   */
  async uploadMedia(mediaType, { filename, buffer, name, published } = {}) {
    let saveClicked = false;
    try {
      if (!this.page) {
        throw new Error('No active page for media upload');
      }

      const baseUrl = process.env.BASE_URL;
      if (!baseUrl) {
        throw new Error('BASE_URL environment variable is required for media upload');
      }

      const invalid = validateMediaType(mediaType) || validateUploadFilename(filename);
      if (invalid) {
        throw new Error(invalid);
      }
      if (!Buffer.isBuffer(buffer) || Array.isArray(buffer) || buffer.byteLength === 0) {
        throw new Error('File content must be a non-empty buffer');
      }
      if (buffer.byteLength > MAX_REQUEST_BYTES) {
        throw new Error(`File must be at most ${MAX_REQUEST_BYTES} bytes`);
      }

      const schema = loadSiteSchema(baseUrl, mediaType);
      const schemaFields = (schema && schema.fields) || {};
      const fileField = Object.values(schemaFields).find(field => field && field.type === 'file');
      const fileSelector = (fileField && fileField.selector) || 'form input[type="file"]';
      const addPath = (schema && schema.addPath) || `media/add/${mediaType}`;

      const addUrl = this.buildUrl(baseUrl, addPath);
      await this.page.goto(addUrl, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });

      // Compare paths only: a login redirect carries the form path in its
      // query string (/cas?destination=/media/add/document).
      const onAddForm = url => {
        try {
          return new URL(String(url)).pathname.includes('/media/add/');
        } catch {
          return false;
        }
      };

      const landedUrl = this.page.url();
      if (!new URL(landedUrl).pathname.includes(`/media/add/${mediaType}`)) {
        throw new Error(
          `Could not open the ${mediaType} media form (landed on ${landedUrl}). ` +
          `Check that the session is logged in and may add ${mediaType} media.`
        );
      }

      try {
        await this.page.waitForSelector(fileSelector, { state: 'attached', timeout: TIMEOUTS.FORM_LOAD });
      } catch {
        throw new Error(`File input not found on the ${mediaType} form (selector: ${fileSelector})`);
      }

      await this.page.locator(fileSelector).first().setInputFiles({
        name: filename,
        mimeType: mimeTypeFor(filename),
        buffer
      });

      const upload = await this.waitForManagedFileUpload();
      if (!upload.ok) {
        throw new Error(`Upload rejected: ${upload.error}`);
      }

      // Name and published state, through the same field updater nodes use
      const updates = {};
      if (typeof name === 'string' && name.trim()) updates.name = name.trim();
      if (typeof published === 'boolean') updates.status = published;
      const fieldResults = Object.keys(updates).length > 0
        ? await this.updateFormFields(updates, schema)
        : { updated: [], skipped: [] };

      // Prefer the media form's own Save: a search block elsewhere on the page
      // can also carry data-drupal-selector="edit-submit".
      const saveSelector = [
        `form[id^="media-${mediaType.replace(/_/g, '-')}-add-form"] [data-drupal-selector="edit-submit"]`,
        '[data-drupal-selector="edit-submit"], input[type="submit"][value="Save"], button[type="submit"]:has-text("Save")'
      ];
      let saveButton = this.page.locator(saveSelector[0]).first();
      if (await saveButton.count() === 0) {
        saveButton = this.page.locator(saveSelector[1]).first();
      }
      if (await saveButton.count() === 0) {
        throw new Error(`Could not find the Save button on the ${mediaType} form`);
      }
      // Mark the current document, then wait for a new one: Drupal answers a
      // save with a redirect, or re-renders the form when validation fails.
      await this.page.evaluate(() => { window.__bspBeforeSave = true; });
      await saveButton.click();
      saveClicked = true;

      try {
        await this.page.waitForFunction(
          () => !window.__bspBeforeSave && document.readyState !== 'loading',
          null,
          { timeout: TIMEOUTS.NETWORK_IDLE }
        );
      } catch {
        this.debugLog('No new page after Save; checking for errors');
      }

      const redirectUrl = this.page.url();
      const outcome = await this.evaluateSettled(readMediaSaveOutcome);

      if (onAddForm(redirectUrl)) {
        const detail = outcome.errors.length > 0 ? outcome.errors.join(' ') : 'the form did not save';
        throw new Error(`Save failed: ${detail}`);
      }

      const idSource = [redirectUrl, outcome.mediaLink].find(url => url && /\/media\/\d+/.test(url));
      const mediaId = idSource ? parseInt(idSource.match(/\/media\/(\d+)/)[1], 10) : null;

      let fileUrl = upload.href ? new URL(upload.href, addUrl).href : null;
      if (!fileUrl && mediaId) {
        // The widget showed no link; read it from the saved media's edit form
        await this.page.goto(this.buildUrl(baseUrl, `media/${mediaId}/edit`), {
          waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION
        });
        const href = await this.evaluateSettled(readManagedFileLink);
        fileUrl = href ? new URL(href, baseUrl).href : null;
      }

      return {
        success: true,
        mediaType,
        mediaId,
        fid: upload.fid,
        filename,
        fileUrl,
        mediaUrl: mediaId ? this.buildUrl(baseUrl, `media/${mediaId}`) : null,
        message: outcome.status || 'Media saved',
        filledFields: fieldResults.updated,
        skippedFields: fieldResults.skipped,
        redirectUrl,
        schema: schema ? `sites/${new URL(baseUrl).hostname}/${mediaType}.json` : null
      };
    } catch (error) {
      if (saveClicked && !/^Save failed:/.test(error.message)) {
        // Save went through to Drupal; only reading the result failed
        return {
          success: false,
          possiblySaved: true,
          mediaType,
          filename,
          error: `${error.message}. The media may have been saved; check the site before retrying.`
        };
      }
      return { success: false, mediaType, filename, error: error.message };
    }
  }

  /**
   * page.evaluate that survives the page navigating underneath it, as Drupal
   * does when it redirects more than once after a save. Retries after the new
   * page loads.
   */
  async evaluateSettled(fn, arg, attempts = 3) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.page.evaluate(fn, arg);
      } catch (error) {
        const navigated = /Execution context was destroyed|Cannot find context with specified id|frame was detached/i
          .test(error.message);
        if (!navigated || attempt >= attempts) throw error;
        this.debugLog(`Page navigated during evaluate (attempt ${attempt}); retrying after load`);
        await this.page.waitForLoadState('load', { timeout: TIMEOUTS.NAVIGATION }).catch(() => {});
      }
    }
  }

  /**
   * Wait for a managed-file widget to finish its AJAX upload.
   *
   * Drupal uploads on change. If the widget still has no file after a short
   * grace period, click its "Upload" button in case auto-upload is off.
   *
   * @returns {Promise<{ok: boolean, fid?: string, href?: string|null, error?: string}>}
   */
  async waitForManagedFileUpload(timeoutMs = TIMEOUTS.UPLOAD, pollMs = 250) {
    const started = Date.now();
    let clickedUpload = false;

    while (Date.now() - started < timeoutMs) {
      const state = await this.evaluateSettled(readManagedFileState);
      if (state) return state;

      if (!clickedUpload && Date.now() - started >= TIMEOUTS.UPLOAD_BUTTON_GRACE) {
        clickedUpload = true;
        const uploadButton = this.page.locator('[name$="_upload_button"]').first();
        if (await uploadButton.count() > 0 && await uploadButton.isVisible().catch(() => false)) {
          this.debugLog('Auto-upload did not start; clicking the Upload button');
          await uploadButton.click();
        }
      }

      await sleep(pollMs);
    }

    return { ok: false, error: `no upload result after ${Math.round(timeoutMs / 1000)}s` };
  }

  /**
   * Find the redirects whose source is the given old URL or path. Matching
   * follows the Redirect module: case-insensitive, trailing slash ignored.
   *
   * @returns {Promise<{source: string, matches: Array<{id, source, destination, statusCode}>}>}
   */
  async findRedirects(source) {
    if (!this.page) throw new Error('No active page for redirect lookup');
    const baseUrl = this.requireBaseUrl('redirect lookup');
    const normalized = normalizeSourcePath(source, new URL(baseUrl).hostname);
    if (normalized.error) throw new Error(normalized.error);

    const key = sourceKey(normalized.path);
    const listUrl = new URL(this.buildUrl(baseUrl, REDIRECT_PATHS.list));
    // The filter is a substring match: drop the trailing slash so "a/b/"
    // still finds a redirect stored as "a/b"
    listUrl.searchParams.set('redirect_source__path', normalized.path.replace(/\/+$/, ''));

    const matches = [];
    let url = listUrl.href;
    for (let page = 0; url && page < MAX_LIST_PAGES; page++) {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION });
      this.assertOnAdminPath(REDIRECT_PATHS.list, 'the redirect list');
      const result = await this.evaluateSettled(readRedirectRows);
      matches.push(...result.rows.filter(row => sourceKey(row.source) === key));
      url = result.next;
    }
    return { source: normalized.path, matches };
  }

  /**
   * Create a redirect from an old URL or path, or point the existing one at a
   * new destination.
   *
   * @param {Object} request
   * @param {string} request.source - Old URL or path on this site
   * @param {string} request.destination - Absolute URL or "/path"
   * @param {number} [request.statusCode=301]
   * @param {boolean} [request.enabled=true]
   * @param {string[]} [request.keep] - Leave an existing redirect alone when
   *   its destination starts with one of these
   * @returns {Promise<Object>} action is created, updated, unchanged or kept
   */
  async saveRedirect({ source, destination, statusCode = DEFAULT_STATUS_CODE, enabled = true, keep = [] } = {}) {
    let saveClicked = false;
    try {
      if (!this.page) throw new Error('No active page for redirect update');
      const baseUrl = this.requireBaseUrl('redirect update');
      const normalized = normalizeSourcePath(source, new URL(baseUrl).hostname);
      const invalid = normalized.error || validateDestination(destination) || validateStatusCode(statusCode)
        || (typeof enabled !== 'boolean' ? 'enabled must be true or false' : null);
      if (invalid) throw new Error(invalid);
      // Drupal drops a trailing slash from the request before matching, so a
      // source stored with one would never match. Store it without.
      const sourcePath = normalized.path.replace(/\/+$/, '');
      const wanted = { destination, statusCode, enabled };

      const found = await this.findRedirects(normalized.path);
      const notes = found.matches.length > 1
        ? [`${found.matches.length} redirects share this source (ids ${found.matches.map(m => m.id).join(', ')}); used ${found.matches[0].id}`]
        : [];

      if (found.matches.length > 0) {
        const existing = found.matches[0];
        if (destinationKey(existing.destination) !== destinationKey(destination)
          && matchesPrefix(existing.destination, keep)) {
          return this.redirectResult('kept', sourcePath, existing.id, existing.destination, wanted, notes);
        }
        const outcome = await this.updateRedirect(existing.id, wanted, () => { saveClicked = true; });
        return this.redirectResult(outcome.action, sourcePath, existing.id, outcome.previous, wanted, notes);
      }

      await this.page.goto(this.buildUrl(baseUrl, REDIRECT_PATHS.add), {
        waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION
      });
      this.assertOnAdminPath(REDIRECT_PATHS.add, 'the add-redirect form');
      await this.fillRedirectForm({ source: sourcePath, ...wanted });
      saveClicked = true;
      const saved = await this.submitRedirectForm(REDIRECT_PATHS.add);

      if (!saved.ok) {
        if (!saved.duplicateId) throw new Error(`Save failed: ${saved.detail}`);
        // The module found a duplicate the list filter missed (another
        // language, or a differently encoded path): update that one instead.
        saveClicked = false;
        notes.push(`the site reported an existing redirect (id ${saved.duplicateId})`);
        const current = await this.openRedirectForm(saved.duplicateId);
        if (destinationKey(current.destination) !== destinationKey(destination)
          && matchesPrefix(current.destination, keep)) {
          return this.redirectResult('kept', sourcePath, saved.duplicateId, current.destination, wanted, notes);
        }
        const outcome = await this.updateRedirect(saved.duplicateId, wanted, () => { saveClicked = true; }, current);
        return this.redirectResult(outcome.action, sourcePath, saved.duplicateId, outcome.previous, wanted, notes);
      }

      // Read the new redirect back: confirms it was stored, and gives its id
      const after = await this.findRedirects(sourcePath);
      const created = after.matches.find(m => destinationKey(m.destination) === destinationKey(destination))
        || after.matches[0];
      if (!created) notes.push('saved, but the new redirect did not show up in the list');
      return this.redirectResult('created', sourcePath, created ? created.id : null, null, wanted, notes);
    } catch (error) {
      if (saveClicked && !/^Save failed:/.test(error.message)) {
        return {
          success: false,
          possiblySaved: true,
          source,
          error: `${error.message}. The redirect may have been saved; check the site before retrying.`
        };
      }
      return { success: false, source, error: error.message };
    }
  }

  redirectResult(action, source, id, previousDestination, wanted, notes) {
    return {
      success: true,
      action,
      id,
      source,
      destination: wanted.destination,
      statusCode: wanted.statusCode,
      enabled: wanted.enabled,
      previousDestination: previousDestination || null,
      notes
    };
  }

  requireBaseUrl(purpose) {
    const baseUrl = process.env.BASE_URL;
    if (!baseUrl) throw new Error(`BASE_URL environment variable is required for ${purpose}`);
    return baseUrl;
  }

  // Throw unless the page is on the given admin path (a CAS redirect keeps
  // the path only in its query string, so compare the pathname).
  assertOnAdminPath(adminPath, label) {
    const landed = this.page.url();
    let pathname = '';
    try {
      pathname = new URL(landed).pathname.replace(/\/+$/, '');
    } catch {
      // fall through to the error
    }
    if (pathname !== `/${adminPath}` && !pathname.endsWith(`/${adminPath}`)) {
      throw new Error(
        `Could not open ${label} (landed on ${landed}). ` +
        'Check that the session is logged in and may administer redirects.'
      );
    }
  }

  async openRedirectForm(id) {
    const baseUrl = this.requireBaseUrl('redirect update');
    await this.page.goto(this.buildUrl(baseUrl, REDIRECT_PATHS.edit(id)), {
      waitUntil: 'domcontentloaded', timeout: TIMEOUTS.NAVIGATION
    });
    this.assertOnAdminPath(REDIRECT_PATHS.edit(id), `redirect ${id}`);
    const current = await this.evaluateSettled(readRedirectForm, REDIRECT_FIELDS);
    if (!current) throw new Error(`Redirect ${id} has no editable form`);
    return current;
  }

  /**
   * Point redirect `id` at the wanted destination, unless it already is.
   * A source stored with a trailing slash never matches, so it is trimmed.
   * Pass `current` when the edit form is already open.
   */
  async updateRedirect(id, wanted, onSave, current = null) {
    const values = current || await this.openRedirectForm(id);
    const trimmedSource = values.source.replace(/\/+$/, '');
    const same = destinationKey(values.destination) === destinationKey(wanted.destination)
      && values.statusCode === wanted.statusCode
      && values.enabled === wanted.enabled
      && trimmedSource === values.source;
    if (same) return { action: 'unchanged', previous: values.destination };

    await this.fillRedirectForm({
      ...wanted,
      ...(trimmedSource !== values.source ? { source: trimmedSource } : {})
    });
    onSave();
    const saved = await this.submitRedirectForm(REDIRECT_PATHS.edit(id));
    if (!saved.ok) throw new Error(`Save failed: ${saved.detail}`);
    return { action: 'updated', previous: values.destination };
  }

  /**
   * Wait until no Drupal AJAX request is running: jQuery has nothing in
   * flight, no throbber shows, and no form text field is disabled.
   */
  async waitForAjaxIdle(timeoutMs = TIMEOUTS.FORM_LOAD) {
    try {
      await this.page.waitForFunction(() => {
        const jq = window.jQuery;
        if (jq && jq.active > 0) return false;
        if (document.querySelector('.ajax-progress')) return false;
        return !Array.from(document.querySelectorAll('form input[type="text"], form select'))
          .some(el => el.disabled);
      }, null, { timeout: timeoutMs, polling: 100 });
    } catch {
      this.debugLog('AJAX still busy after waiting; continuing');
    }
  }

  async fillRedirectForm({ source, destination, statusCode, enabled }) {
    try {
      await this.page.waitForSelector(REDIRECT_FIELDS.destination, { timeout: TIMEOUTS.FORM_LOAD });
    } catch {
      throw new Error('Redirect form not found on the page');
    }
    if (source !== undefined) {
      await this.page.fill(REDIRECT_FIELDS.source, source);
      // Leaving the field starts the module's "already redirected?" AJAX
      // check, which disables the field until it answers. Let it finish now.
      await this.page.locator(REDIRECT_FIELDS.source).blur();
      await this.waitForAjaxIdle();
    }
    await this.page.fill(REDIRECT_FIELDS.destination, destination);
    if (await this.page.locator(REDIRECT_FIELDS.statusCode).count() > 0) {
      await this.page.selectOption(REDIRECT_FIELDS.statusCode, String(statusCode));
    } else if (statusCode !== DEFAULT_STATUS_CODE) {
      throw new Error('This site\'s redirect form has no status code field');
    }
    if (await this.page.locator(REDIRECT_FIELDS.enabled).count() > 0) {
      await this.page.setChecked(REDIRECT_FIELDS.enabled, enabled);
    } else if (!enabled) {
      throw new Error('This site\'s redirect form has no Enabled field');
    }
  }

  /**
   * Click Save and report whether the form went through. Staying on the form
   * path means validation failed.
   */
  async submitRedirectForm(formPath) {
    let saveButton = this.page.locator(REDIRECT_FIELDS.save).first();
    if (await saveButton.count() === 0) {
      saveButton = this.page.locator('form [data-drupal-selector="edit-submit"]').first();
    }
    if (await saveButton.count() === 0) throw new Error('Could not find the Save button on the redirect form');

    // A disabled field is not submitted: never Save while an AJAX request
    // has the form's fields switched off
    await this.waitForAjaxIdle();
    await this.page.evaluate(() => { window.__bspBeforeSave = true; });
    await saveButton.click();
    try {
      await this.page.waitForFunction(
        () => !window.__bspBeforeSave && document.readyState !== 'loading',
        null,
        { timeout: TIMEOUTS.NETWORK_IDLE }
      );
    } catch {
      this.debugLog('No new page after redirect Save; checking for errors');
    }

    const outcome = await this.evaluateSettled(readRedirectSaveOutcome);
    let pathname = '';
    try {
      pathname = new URL(this.page.url()).pathname.replace(/\/+$/, '');
    } catch {
      // treated as still on the form
    }
    const stillOnForm = !pathname || pathname.endsWith(`/${formPath}`);
    if (stillOnForm || outcome.errors.length > 0) {
      return {
        ok: false,
        duplicateId: outcome.duplicateId,
        detail: outcome.errors.length > 0 ? outcome.errors.join(' ') : 'the form did not save'
      };
    }
    return { ok: true, message: outcome.status };
  }

  async loadSchemaForContentType(contentType) {
    try {
      if (typeof contentType !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(contentType)) {
        return null;
      }
      const targetDir = path.resolve(process.cwd(), 'schemas');
      const schemaPath = path.resolve(targetDir, `${contentType}.json`);
      if (!schemaPath.startsWith(targetDir)) {
        return null;
      }
      const schemaContent = await fs.readFile(schemaPath, 'utf8');
      return JSON.parse(schemaContent);
    } catch (error) {
      console.log(`No schema found for content type: ${contentType}`);
      return null;
    }
  }

  /**
   * Update form fields based on provided updates and optional schema
   */
  /**
   * Find a schema field whose selector targets the given raw form field name.
   *
   * Lets callers address fields by their Drupal form name (the names returned
   * by /content/detail) while still picking up the schema's declared type.
   *
   * @param {Object|null} schema - Loaded content type schema
   * @param {string} fieldName - Raw Drupal form field name
   * @returns {Object|null} Matching schema field definition, or null
   */
  findSchemaFieldBySelector(schema, fieldName) {
    if (!schema || !schema.fields) {
      return null;
    }

    // Match [name="field"] and select[name="field"] alike
    const nameSelector = `[name="${fieldName}"]`;

    for (const definition of Object.values(schema.fields)) {
      const selector = definition && definition.selector;
      if (typeof selector === 'string' && selector.includes(nameSelector)) {
        return definition;
      }
    }

    return null;
  }

  async updateFormFields(updates, schema) {
    const updated = [];
    const skipped = [];

    for (const [fieldName, fieldValue] of Object.entries(updates)) {
      try {
        let selector = null;
        let fieldType = 'text';
        let typeFromSchema = false;

        // If schema is available, use it to get the selector and type
        if (schema && schema.fields && schema.fields[fieldName]) {
          selector = schema.fields[fieldName].selector;
          fieldType = schema.fields[fieldName].type || 'text';
          typeFromSchema = true;
        } else {
          // Callers may pass the raw Drupal form name (field_x[0][value])
          // rather than the schema's friendly key. Match it back to the schema
          // entry by selector so the declared field type still applies -
          // widgets like hidden_select need it to be handled correctly.
          const schemaEntry = this.findSchemaFieldBySelector(schema, fieldName);

          if (schemaEntry) {
            selector = schemaEntry.selector;
            fieldType = schemaEntry.type || 'text';
            typeFromSchema = true;
          } else {
            // Try to guess the selector based on common Drupal patterns
            selector = `[name="${fieldName}[0][value]"]`;
          }
        }

        console.log(`Attempting to update field: ${fieldName} with selector: ${selector}`);

        // Check if field exists
        const fieldExists = await this.page.locator(selector).count() > 0;

        if (!fieldExists) {
          // Try alternative selectors
          const altSelectors = [
            `[name="${fieldName}"]`,
            `[name="${fieldName}[value]"]`,
            `[id*="${fieldName}"]`,
            `[name*="${fieldName}"]`
          ];

          let found = false;
          for (const altSelector of altSelectors) {
            if (await this.page.locator(altSelector).count() > 0) {
              selector = altSelector;
              found = true;
              break;
            }
          }

          if (!found) {
            skipped.push({ field: fieldName, reason: 'Field not found' });
            continue;
          }
        }

        // Inspect the resolved element so the widget drives handling
        const element = this.page.locator(selector).first();
        const elementType = await element.getAttribute('type').catch(() => null);
        let tagName = null;
        try {
          tagName = await element.evaluate(node => node.tagName.toLowerCase());
        } catch {
          // Element evaluation is unavailable - fall back to the declared type
          tagName = null;
        }

        // A checkbox always wins - a schema that calls it text would misfire
        if (elementType === 'checkbox') {
          fieldType = 'checkbox';
        } else if (!typeFromSchema) {
          // Without a schema, infer from the markup. Textareas matter most:
          // Drupal wraps rich-text ones in CKEditor, which hides the element
          // and makes a plain fill() fail.
          if (tagName === 'textarea') {
            fieldType = 'textarea';
          } else if (tagName === 'select') {
            fieldType = 'select';
          } else if (elementType === 'date') {
            fieldType = 'date';
          } else if (elementType === 'time') {
            fieldType = 'time';
          }
        }

        // Update field based on type
        switch (fieldType) {
          case 'text':
            await this.page.locator(selector).fill(String(fieldValue));
            break;

          case 'textarea':
            // Check if this textarea uses CKEditor
            const hasCKEditor = await element.getAttribute('data-ckeditor5-id').catch(() => null);

            if (hasCKEditor) {
              // CKEditor is active - use JavaScript to set the content
              console.log(`Field ${fieldName} uses CKEditor (ID: ${hasCKEditor}), setting content via JavaScript`);

              try {
                await this.page.evaluate(({ selector, value }) => {
                  const textarea = document.querySelector(selector);
                  if (textarea && textarea.ckeditorInstance) {
                    // CKEditor 5 API
                    textarea.ckeditorInstance.setData(value);
                  } else if (textarea) {
                    // Fallback: try to find CKEditor instance via Drupal
                    const editorId = textarea.getAttribute('data-ckeditor5-id');
                    if (window.Drupal && window.Drupal.CKEditor5Instances) {
                      const instances = window.Drupal.CKEditor5Instances;
                      for (let instance of instances.values()) {
                        if (instance.sourceElement === textarea) {
                          instance.setData(value);
                          return;
                        }
                      }
                    }
                    // Last resort: set textarea value directly (may not trigger CKEditor)
                    textarea.value = value;
                    textarea.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                }, { selector, value: String(fieldValue) });

                this.debugLog(`Successfully set CKEditor content for ${fieldName}`);
              } catch (ckError) {
                this.debugLog(`CKEditor JavaScript approach failed, trying direct click and type: ${ckError.message}`);

                // Alternative: Click on the CKEditor contenteditable area and type
                try {
                  const editorSelector = `.ck-editor__editable[data-cke-editor-id="${hasCKEditor}"]`;
                  const editorExists = await this.page.locator(editorSelector).count() > 0;

                  if (editorExists) {
                    await this.page.locator(editorSelector).click();
                    await this.page.locator(editorSelector).fill(String(fieldValue));
                    this.debugLog(`Successfully filled CKEditor via contenteditable for ${fieldName}`);
                  } else {
                    throw new Error('Could not find CKEditor contenteditable element');
                  }
                } catch (altError) {
                  throw new Error(`CKEditor field handling failed: ${altError.message}`);
                }
              }
            } else {
              // Regular textarea without CKEditor
              await this.page.locator(selector).fill(String(fieldValue));
            }
            break;

          case 'checkbox':
            // Convert various truthy/falsy values
            const shouldCheck = fieldValue === true ||
                               fieldValue === '1' ||
                               fieldValue === 1 ||
                               String(fieldValue).toLowerCase() === 'true';

            if (shouldCheck) {
              await this.page.locator(selector).check();
            } else {
              await this.page.locator(selector).uncheck();
            }
            break;

          case 'checkboxes':
            // For checkbox groups, select by label text
            await this.page.getByLabel(String(fieldValue), { exact: true }).check();
            break;

          case 'select':
            await this.page.locator(selector).selectOption(String(fieldValue));
            break;

          case 'hidden_select':
            // For select elements hidden by overlay widgets (e.g., aria-autocomplete)
            // Matches by option value first, then falls back to option text
            await this.page.evaluate(({ sel, val }) => {
              const select = document.querySelector(sel);
              if (!select) throw new Error('Select element not found');
              const targets = Array.isArray(val) ? val : [val];
              let matched = 0;
              Array.from(select.options).forEach(opt => {
                const isMatch = targets.some(t =>
                  opt.value === t || opt.textContent.trim() === t
                );
                opt.selected = isMatch;
                if (isMatch) matched++;
              });
              if (matched === 0) {
                const available = Array.from(select.options).map(o => o.textContent.trim()).join(', ');
                throw new Error(`No matching option for "${targets.join(', ')}". Available: ${available}`);
              }
              select.dispatchEvent(new Event('change', { bubbles: true }));
            }, { sel: selector, val: fieldValue });
            break;

          case 'date':
            await this.page.locator(selector).fill(String(fieldValue));
            break;

          case 'time':
            await this.page.locator(selector).fill(String(fieldValue));
            break;

          default:
            await this.page.locator(selector).fill(String(fieldValue));
        }

        updated.push({ field: fieldName, value: fieldValue });
        console.log(`Successfully updated field: ${fieldName}`);

      } catch (error) {
        console.error(`Error updating field ${fieldName}:`, error.message);
        skipped.push({ field: fieldName, reason: error.message });
      }
    }

    return { updated, skipped };
  }
}

module.exports = PlaywrightManager;
