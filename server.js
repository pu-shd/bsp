const { validateConfig } = require('./src/config');

// Fail fast on bad configuration. Tests import the app with their own env and
// never start the listener, so they skip this check.
if (process.env.NODE_ENV !== 'test') {
  const configErrors = validateConfig(process.env);
  if (configErrors.length > 0) {
    console.error('Invalid configuration:');
    for (const message of configErrors) {
      console.error(`  - ${message}`);
    }
    process.exit(1);
  }
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const PlaywrightManager = require('./src/playwrightManager');
const { safeErrorMessage } = require('./src/session');
const path = require('path');
const { runtimeSettings } = require('./src/runtime');
const RUNTIME = runtimeSettings();
const { rateLimit } = require('express-rate-limit');
const { validateContentRequest } = require('./src/validation');
const { MAX_REQUEST_BYTES, validateMediaType, validateUploadFilename } = require('./src/upload');
const {
  DEFAULT_STATUS_CODE,
  MAX_URL_LENGTH,
  normalizeSourcePath,
  validateDestination,
  validateStatusCode
} = require('./src/redirects');

// Debug flag for server logging
const DEBUG_LOGGING = process.env.DEBUG_LOGGING === 'true';
const fsSync = require('fs'); // For synchronous debug logging

// Debug logging helper
function debugLog(message) {
  if (DEBUG_LOGGING) {
    fsSync.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), `${message}\n`);
  }
}

console.log('Server.js starting...');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(helmet());
app.use(cors());
app.use(morgan('combined'));
// Add payload size limit (1MB) for security
app.use(express.json({ limit: '1mb' }));

// Rate limiters for security
const generalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  limit: 100, // Limit each IP to 100 requests per windowMs
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: 'Too many requests, please try again later.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 15, // Limit each IP to 15 auth requests per windowMs
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: 'Too many login attempts, please try again after 15 minutes.' }
});

// Apply general rate limiting to all requests
app.use(generalLimiter);

// Request logging middleware
app.use((req, res, next) => {
  const fs = require('fs');
  fs.appendFileSync(path.join(RUNTIME.tmpDir, 'requests.log'), `${new Date().toISOString()} ${req.method} ${req.url}\n`);
  next();
});

// Initialize Playwright manager
const playwrightManager = new PlaywrightManager();

// Routes

// Test route
app.get('/test', (req, res) => {
  const fs = require('fs');
  fs.appendFileSync(path.join(RUNTIME.tmpDir, 'test.log'), `Test route hit at ${new Date().toISOString()}\n`);
  res.json({ message: 'Test route works' });
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'drupal-ui-automation',
    pid: process.pid,
    runtime: RUNTIME.native ? 'native' : 'docker'
  });
});

// Playwright readiness check
app.get('/playwright/ready', async (req, res) => {
  try {
    const isReady = playwrightManager.isReady();
    res.json({
      ready: isReady,
      browser: !!playwrightManager.browser,
      context: !!playwrightManager.context,
      page: !!playwrightManager.page
    });
  } catch (error) {
    res.status(500).json({
      ready: false,
      error: error.message
    });
  }
});

// Interactive login - creates fresh browser context for VNC access
app.post('/login/interactive', authLimiter, async (req, res) => {
  try {
    console.log('Starting interactive login process...');
    
    // Close any existing context to start fresh
    console.log('Closing existing browser context...');
    await playwrightManager.close();

    // Small delay to ensure cleanup is complete
    await new Promise(resolve => setTimeout(resolve, 500));

    // Create new interactive context
    console.log('Creating interactive context...');
    const { context, page } = await playwrightManager.createInteractiveContext();
    console.log('Interactive context created successfully');

    // Small delay to ensure context is fully ready
    await new Promise(resolve => setTimeout(resolve, 500));

    if (RUNTIME.native) {
      return res.json({
        success: true,
        message: 'Interactive login window opened',
        novncUrl: null,
        instructions: `A ${RUNTIME.channel === 'msedge' ? 'Microsoft Edge' : 'Google Chrome'} window opened on this computer. ` +
          'Sign in there, then save the session with POST /login/save. BSP then carries on without the window.',
        contextId: Date.now().toString()
      });
    }

    // Return connection info for noVNC access
    const novncUrl = process.env.NOVNC_URL || 'http://localhost:8080/vnc.html';

    res.json({
      success: true,
      message: 'Interactive login context created',
      novncUrl: novncUrl,
      instructions: `Open the noVNC URL in a browser. The browser will start with about:blank. Manually navigate to ${process.env.DEFAULT_LOGIN_URL || 'your Drupal login page'} and log in. Your session will be captured for programmatic use.`,
      contextId: Date.now().toString()
    });
  } catch (error) {
    console.error('Interactive login error:', error.message);
    console.error('Error details:', error);
    res.status(500).json({
      success: false,
      error: error.message,
      details: error.toString(),
      suggestion: RUNTIME.native ? 'Check that the browser named by BSP_BROWSER_CHANNEL is installed' : 'Check browser launch configuration and Xvfb display'
    });
  }
});

// Check authentication status
app.get('/login/check', authLimiter, async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.json({
        authenticated: false,
        reason: 'No active browser session'
      });
    }

    const authStatus = await playwrightManager.checkAuthentication();
    res.json(authStatus);
  } catch (error) {
    console.error('Auth check error:', error);
    res.status(500).json({
      authenticated: false,
      error: error.message
    });
  }
});

// Navigate to default login URL programmatically
app.post('/login/navigate', authLimiter, async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    const defaultUrl = process.env.DEFAULT_LOGIN_URL || 'https://example.com/login';
    console.log('Navigating to default login URL:', defaultUrl);
    
    await playwrightManager.page.goto(defaultUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    res.json({
      success: true,
      message: 'Navigated to default login URL',
      url: defaultUrl,
      instructions: RUNTIME.native
        ? 'Complete login in the browser window on this computer, then save the session with /login/save'
        : 'Complete login manually via noVNC interface, then save the session with /login/save'
    });
  } catch (error) {
    console.error('Navigation error:', error);
    res.status(500).json({
      success: false,
      error: error.message,
      suggestion: 'Check if the URL is accessible and try again'
    });
  }
});

// Save current authentication state
app.post('/login/save', authLimiter, async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'No active browser session to save'
      });
    }

    await playwrightManager.saveStorageState();
    // Natively, close the sign-in window and carry on hidden with the session
    const background = await playwrightManager.continueInBackground();
    if (background) playwrightManager.startKeepalive();
    res.json({
      success: true,
      message: background ? 'Authentication state saved; continuing without the window' : 'Authentication state saved'
    });
  } catch (error) {
    console.error('Save auth state error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Load saved authentication state
app.post('/login/load', authLimiter, async (req, res) => {
  try {
    await playwrightManager.close(); // Close any existing session
    const { context, page } = await playwrightManager.loadAuthenticatedContext();

    // Start internal keepalive after loading session
    playwrightManager.startKeepalive();

    res.json({
      success: true,
      message: 'Authentication state loaded',
      keepalive: playwrightManager.getKeepaliveStatus()
    });
  } catch (error) {
    console.error('Load auth state error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Sign this site instance in from the identity-provider cookies another
// instance shared (CAS ticket-granting cookie, Entra stay-signed-in, Duo
// trusted browser), with no prompt. 409 means a person has to log in via
// noVNC; nothing is typed into a sign-in page.
app.post('/login/sso', authLimiter, async (req, res) => {
  try {
    const signIn = await playwrightManager.signInFromSharedSso();
    // Sign-in errors can carry request headers (cookies); never return them
    const result = signIn.error ? { ...signIn, error: safeErrorMessage(signIn.error) } : signIn;
    if (result.state === 'authenticated') {
      playwrightManager.startKeepalive();
      return res.json({ success: true, ...result, keepalive: playwrightManager.getKeepaliveStatus() });
    }
    if (result.state === 'needs-login') {
      return res.status(409).json({
        success: false,
        ...result,
        instructions: `No usable shared sign-in. Log in ${RUNTIME.native ? 'in a browser window on this computer' : 'via noVNC'} ` +
          '(POST /login/interactive, then /login/save); every other site instance can then use POST /login/sso.'
      });
    }
    res.status(503).json({ success: false, ...result });
  } catch (error) {
    console.error('SSO sign-in error:', safeErrorMessage(error));
    res.status(500).json({ success: false, error: safeErrorMessage(error) });
  }
});

// Debug screenshot
app.get('/debug/screenshot', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        error: 'No active browser session for screenshot'
      });
    }

    const screenshotPath = await playwrightManager.takeScreenshot();
    res.json({
      success: true,
      screenshotPath: screenshotPath,
      message: `Screenshot saved to ${RUNTIME.tmpDir}`
    });
  } catch (error) {
    console.error('Screenshot error:', error);
    res.status(500).json({
      error: error.message
    });
  }
});

// Get keepalive status
app.get('/session/keepalive/status', async (req, res) => {
  try {
    const status = playwrightManager.getKeepaliveStatus();
    res.json({
      success: true,
      ...status
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Keepalive endpoint - refreshes session by making a simple request
// Rate-limited to prevent abuse
app.post('/session/keepalive', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'Browser not ready. No active browser session.'
      });
    }

    // Rate limiting check (prevent refreshes more than once per minute)
    const now = Date.now();
    const lastRefresh = playwrightManager.keepaliveLastRefresh || 0;
    const timeSinceLastRefresh = now - lastRefresh;
    const minInterval = 60 * 1000; // 1 minute in milliseconds

    if (timeSinceLastRefresh < minInterval) {
      const secondsRemaining = Math.ceil((minInterval - timeSinceLastRefresh) / 1000);
      return res.status(429).json({
        success: false,
        error: `Rate limit exceeded. Please wait ${secondsRemaining} seconds before refreshing again.`,
        rateLimitInfo: {
          minIntervalSeconds: 60,
          secondsRemaining: secondsRemaining,
          lastRefreshTime: new Date(lastRefresh).toISOString()
        }
      });
    }

    // Use the shared performKeepaliveRefresh method
    const success = await playwrightManager.performKeepaliveRefresh();

    if (!success) {
      const status = playwrightManager.getKeepaliveStatus();
      const needsLogin = status.session && status.session.state === 'needs-login';
      return res.status(needsLogin ? 409 : 503).json({
        success: false,
        error: needsLogin
          ? 'Sign-in needed: log in via noVNC, or sign in on another site instance and call POST /login/sso.'
          : 'Session could not be confirmed (site unreachable or unexpected answer). The saved session is kept.',
        session: status.session,
        circuitBreaker: status.circuitBreaker
      });
    }

    // Get updated session info
    const cookies = await playwrightManager.context.cookies();
    const sessionCookie = cookies.find(c => c.name.includes('SESS') || c.name.includes('SSESS'));

    const nowSeconds = Date.now() / 1000;
    const expiryInfo = sessionCookie && sessionCookie.expires > 0 ? {
      expiresDate: new Date(sessionCookie.expires * 1000).toISOString(),
      hoursUntilExpiry: Math.round((sessionCookie.expires - nowSeconds) / 3600)
    } : null;

    res.json({
      success: true,
      message: 'Session refreshed',
      sessionExpiry: expiryInfo,
      session: playwrightManager.getKeepaliveStatus().session,
      circuitBreaker: playwrightManager.getKeepaliveStatus().circuitBreaker
    });
  } catch (error) {
    console.error('Keepalive error:', safeErrorMessage(error));
    res.status(500).json({
      success: false,
      error: safeErrorMessage(error)
    });
  }
});

// Debug page info
app.get('/debug/page', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        error: 'No active browser session'
      });
    }

    // Wait a moment to ensure navigation is complete
    await new Promise(resolve => setTimeout(resolve, 1000));

    const url = playwrightManager.page.url();
    const title = await playwrightManager.page.title();
    const isVisible = await playwrightManager.page.isVisible('body');
    
    console.log('Debug page info - URL:', url, 'Title:', title, 'Body visible:', isVisible);
    
    res.json({
      success: true,
      url: url,
      title: title,
      bodyVisible: isVisible,
      message: 'Page info retrieved'
    });
  } catch (error) {
    console.error('Page info error:', error);
    res.status(500).json({
      error: error.message
    });
  }
});

// Query available content types
app.get('/content/types', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    const result = await playwrightManager.queryContentTypes();
    res.json(result);
  } catch (error) {
    console.error('Content types query error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get select field options for a content type's add form
app.get('/content/form-options/:contentType', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    const result = await playwrightManager.getFormSelectOptions(req.params.contentType);
    res.json(result);
  } catch (error) {
    console.error('Form options error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get detailed content information by node ID
app.get('/content/detail/:nodeId', async (req, res) => {
  const fs = require('fs');
  fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), `Route hit with params: ${JSON.stringify(req.params)}\n`);
  try {
    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), 'Checking playwright manager ready\n');
    if (!playwrightManager.isReady()) {
      fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), 'Manager not ready\n');
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), 'Parsing nodeId\n');
    const nodeId = parseInt(req.params.nodeId);
    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), `Parsed nodeId: ${nodeId}\n`);
    if (isNaN(nodeId) || nodeId < 1) {
      fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), 'Invalid nodeId\n');
      return res.status(400).json({
        success: false,
        error: 'Invalid node ID. Must be a positive integer.'
      });
    }

    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), 'Calling getContentDetail\n');
    const result = await playwrightManager.getContentDetail(nodeId);
    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), `getContentDetail returned: ${JSON.stringify(result)}\n`);
    res.json(result);
  } catch (error) {
    fs.appendFileSync(path.join(RUNTIME.tmpDir, 'debug.log'), `Content detail error: ${error.message}\n`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Create new content
app.post('/content', async (req, res) => {
  debugLog(`POST /content route hit`);
  debugLog(`Request body: ${JSON.stringify(req.body)}`);

  try {
    if (!playwrightManager.isReady()) {
      debugLog('Manager not ready');
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    // Validate request using shared validation function
    const contentType = req.body.contentType;
    const fields = req.body.fields;

    const validationResult = validateContentRequest(contentType, fields);
    if (!validationResult.valid) {
      return res.status(validationResult.statusCode).json({
        success: false,
        error: validationResult.error
      });
    }

    debugLog('Calling createContent');
    const result = await playwrightManager.createContent(contentType, fields);
    debugLog(`createContent returned: ${JSON.stringify(result)}`);

    if (result.success) {
      res.status(201).json(result);
    } else {
      // Determine appropriate status code based on error type
      const statusCode = result.error?.includes('not found') || result.error?.includes('does not exist')
        ? 404
        : result.error?.includes('required') || result.error?.includes('invalid') || result.error?.includes('must')
        ? 400
        : 500;
      res.status(statusCode).json(result);
    }
  } catch (error) {
    debugLog(`Content creation error: ${error.message}`);
    // Determine status code from error message
    const statusCode = error.message?.includes('not found') || error.message?.includes('does not exist')
      ? 404
      : error.message?.includes('required') || error.message?.includes('invalid') || error.message?.includes('must')
      ? 400
      : 500;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
});

// Update content by node ID
app.put('/content/:nodeId', async (req, res) => {
  debugLog(`PUT /content/:nodeId route hit with params: ${JSON.stringify(req.params)}`);
  debugLog(`Request body: ${JSON.stringify(req.body)}`);

  try {
    if (!playwrightManager.isReady()) {
      debugLog('Manager not ready');
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    debugLog('Parsing nodeId');
    const nodeId = parseInt(req.params.nodeId);
    debugLog(`Parsed nodeId: ${nodeId}`);

    if (isNaN(nodeId) || nodeId < 1) {
      debugLog('Invalid nodeId');
      return res.status(400).json({
        success: false,
        error: 'Invalid node ID. Must be a positive integer.'
      });
    }

    // Validate that updates object is provided
    if (!req.body || typeof req.body !== 'object' || Object.keys(req.body).length === 0) {
      debugLog('No updates provided');
      return res.status(400).json({
        success: false,
        error: 'No updates provided. Request body must contain field updates as key-value pairs.'
      });
    }

    debugLog('Calling updateContent');
    const result = await playwrightManager.updateContent(nodeId, req.body);
    debugLog(`updateContent returned: ${JSON.stringify(result)}`);

    if (result.success) {
      res.json(result);
    } else {
      res.status(500).json(result);
    }
  } catch (error) {
    debugLog(`Content update error: ${error.message}`);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get content list with pagination and filtering
app.get('/content', async (req, res) => {
  try {
    if (!playwrightManager.isReady()) {
      return res.status(400).json({
        success: false,
        error: 'No active browser session. Call /login/interactive first.'
      });
    }

    const limit = parseInt(req.query.limit) || 10;
    const contentType = req.query.type || null;
    const page = parseInt(req.query.page) || 1;

    // Validate limit
    if (limit < 1 || limit > 100) {
      return res.status(400).json({
        success: false,
        error: 'Limit must be between 1 and 100'
      });
    }

    // Validate page
    if (page < 1) {
      return res.status(400).json({
        success: false,
        error: 'Page must be 1 or greater'
      });
    }

    const result = await playwrightManager.queryContent(limit, contentType, page);
    res.json(result);
  } catch (error) {
    console.error('Content query error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// --- Layout Builder ---
//
// Layout Builder stages edits in a per-user tempstore. Block updates are
// therefore staged by default and only go live once the layout is saved,
// which lets a caller batch many block edits into a single publish.

// Validate the identifiers Layout Builder uses to address a block
function validateBlockAddress({ nodeId, delta, region, uuid }) {
  if (!/^\d+$/.test(String(nodeId))) return 'nodeId must be numeric';
  if (!/^\d+$/.test(String(delta))) return 'delta must be numeric';
  if (!/^[a-zA-Z0-9_-]+$/.test(String(region))) return 'region contains invalid characters';
  if (!/^[0-9a-fA-F-]{36}$/.test(String(uuid))) return 'uuid must be a UUID';
  return null;
}

function requireSession(res) {
  if (!playwrightManager.isReady()) {
    res.status(400).json({
      success: false,
      error: 'No active browser session. Call /login/interactive first.'
    });
    return false;
  }
  return true;
}

// List the blocks placed in a node's layout
app.get('/layout/:nodeId/blocks', async (req, res) => {
  try {
    if (!requireSession(res)) return;

    const { nodeId } = req.params;
    if (!/^\d+$/.test(nodeId)) {
      return res.status(400).json({ success: false, error: 'nodeId must be numeric' });
    }

    const withFields = req.query.fields === 'true';
    const result = await playwrightManager.queryLayoutBlocks(nodeId, { withFields });
    res.json(result);
  } catch (error) {
    console.error('Layout blocks query error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Read one block's configure form
app.get('/layout/:nodeId/block/:delta/:region/:uuid', async (req, res) => {
  try {
    if (!requireSession(res)) return;

    const { nodeId, delta, region, uuid } = req.params;
    const invalid = validateBlockAddress(req.params);
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid });
    }

    const result = await playwrightManager.getLayoutBlockDetail(nodeId, delta, region, uuid);
    res.json(result);
  } catch (error) {
    console.error('Layout block detail error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update one block's configuration (staged unless ?save=true)
app.put('/layout/:nodeId/block/:delta/:region/:uuid', async (req, res) => {
  try {
    if (!requireSession(res)) return;

    const { nodeId, delta, region, uuid } = req.params;
    const invalid = validateBlockAddress(req.params);
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid });
    }

    const updates = req.body;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Request body must be a non-empty object of field name/value pairs'
      });
    }

    const save = req.query.save === 'true';
    const result = await playwrightManager.updateLayoutBlock(nodeId, delta, region, uuid, updates, { save });
    res.json(result);
  } catch (error) {
    console.error('Layout block update error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Persist staged layout changes
app.post('/layout/:nodeId/save', async (req, res) => {
  try {
    if (!requireSession(res)) return;

    const { nodeId } = req.params;
    if (!/^\d+$/.test(nodeId)) {
      return res.status(400).json({ success: false, error: 'nodeId must be numeric' });
    }

    const result = await playwrightManager.saveLayout(nodeId);
    res.json(result);
  } catch (error) {
    console.error('Layout save error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Drop staged layout changes
app.post('/layout/:nodeId/discard', async (req, res) => {
  try {
    if (!requireSession(res)) return;

    const { nodeId } = req.params;
    if (!/^\d+$/.test(nodeId)) {
      return res.status(400).json({ success: false, error: 'nodeId must be numeric' });
    }

    const result = await playwrightManager.discardLayoutChanges(nodeId);
    res.json(result);
  } catch (error) {
    console.error('Layout discard error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Upload one file as a new media entity (e.g. a document).
// Body: the raw file bytes (Content-Type: application/octet-stream).
// Query: filename (required), name (optional media name), published=true|false.
const rawUpload = express.raw({ type: 'application/octet-stream', limit: MAX_REQUEST_BYTES });

app.post('/media/:mediaType', (req, res, next) => {
  rawUpload(req, res, error => {
    if (!error) return next();
    const status = error.type === 'entity.too.large' ? 413 : 400;
    res.status(status).json({
      success: false,
      error: status === 413
        ? `File is larger than the ${MAX_REQUEST_BYTES}-byte request limit`
        : `Could not read the upload body: ${error.message}`
    });
  });
}, async (req, res) => {
  try {
    const { mediaType } = req.params;
    const { filename, name, published } = req.query;

    // Repeated query keys arrive as arrays; accept only single string values
    const repeated = ['filename', 'name', 'published']
      .find(key => req.query[key] !== undefined && typeof req.query[key] !== 'string');
    if (repeated) {
      return res.status(400).json({ success: false, error: `${repeated} must be given once, as a single value` });
    }

    const invalid = validateMediaType(mediaType)
      || validateUploadFilename(filename)
      || (name !== undefined && (typeof name !== 'string' || name.length > 255)
        ? 'name must be a string of at most 255 characters' : null)
      || (published !== undefined && published !== 'true' && published !== 'false'
        ? 'published must be true or false' : null);
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid });
    }

    const fileBytes = Buffer.isBuffer(req.body) ? req.body : null;
    if (!fileBytes || fileBytes.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Send the file as the request body with Content-Type: application/octet-stream'
      });
    }

    if (!requireSession(res)) return;

    const result = await playwrightManager.uploadMedia(mediaType, {
      filename,
      buffer: fileBytes,
      name,
      published: published === undefined ? undefined : published === 'true'
    });

    res.status(result.success ? 201 : 422).json(result);
  } catch (error) {
    console.error('Media upload error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Look up the redirects for one old URL or path.
// Query: source (required), e.g. /~user/old.pdf or https://site/~user/old.pdf
app.get('/redirects', async (req, res) => {
  try {
    const { source } = req.query;
    if (typeof source !== 'string') {
      return res.status(400).json({ success: false, error: 'source must be given once, as a single value' });
    }
    const normalized = normalizeSourcePath(source);
    if (normalized.error) {
      return res.status(400).json({ success: false, error: normalized.error });
    }
    if (!requireSession(res)) return;

    const result = await playwrightManager.findRedirects(source);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Redirect lookup error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Create a redirect, or point the existing one at a new destination.
// Body (JSON): { source, destination, statusCode?: 301, enabled?: true,
//   keep?: [destination prefixes whose existing redirects are left alone] }
app.put('/redirects', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body) {
      return res.status(400).json({ success: false, error: 'Send a JSON object body' });
    }
    const { source, destination, enabled } = body;
    const statusCode = body.statusCode === undefined ? DEFAULT_STATUS_CODE : body.statusCode;
    const keep = body.keep === undefined ? [] : body.keep;

    const normalized = normalizeSourcePath(source);
    const invalid = normalized.error
      || validateDestination(destination)
      || validateStatusCode(statusCode)
      || (enabled !== undefined && typeof enabled !== 'boolean' ? 'enabled must be true or false' : null)
      || (!Array.isArray(keep) || keep.length > 20
        || keep.some(prefix => typeof prefix !== 'string' || !prefix || prefix.length > MAX_URL_LENGTH)
        ? 'keep must be a list of at most 20 non-empty strings' : null);
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid });
    }
    if (!requireSession(res)) return;

    const result = await playwrightManager.saveRedirect({
      source,
      destination,
      statusCode,
      enabled: enabled === undefined ? true : enabled,
      keep
    });
    res.status(result.success ? 200 : 422).json(result);
  } catch (error) {
    console.error('Redirect save error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Test cleanup endpoint - closes any running browser sessions
app.post('/test/cleanup', async (req, res) => {
  try {
    console.log('Test cleanup: Closing any existing browser sessions');
    await playwrightManager.close();
    
    res.json({
      success: true,
      message: 'Browser sessions cleaned up'
    });
  } catch (error) {
    console.error('Cleanup error:', error);
    res.status(500).json({
      error: error.message
    });
  }
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully');
  await playwrightManager.close();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully');
  await playwrightManager.close();
  process.exit(0);
});

// Only start the server if not in test mode
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, RUNTIME.listenHost, () => {
    console.log(`Server running on ${RUNTIME.listenHost}:${PORT}${RUNTIME.native ? ` (native, ${RUNTIME.channel})` : ''}`);
    console.log(`Health check: http://localhost:${PORT}/health`);
    console.log(`Playwright ready: http://localhost:${PORT}/playwright/ready`);
  });
}

module.exports = app;