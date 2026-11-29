/**
 * Zero-Dependency Local Background Bridge Server for Live Wallpaper
 * Powered by Node.js native http + AGY CLI Auto-Sync
 * Runs on http://localhost:5000
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { runSync } = require('./sync_timetable');
const { exec, spawn } = require('child_process');

const PORT = process.env.PORT || 5000;
const ROOT = __dirname;
const BACKUP_JS_PATH = path.join(ROOT, 'data-backup.js');

process.on('uncaughtException', (err) => {
  try { fs.appendFileSync(path.join(ROOT, 'server_error.log'), `[${new Date().toISOString()}] Uncaught: ${err.stack}\n`); } catch(e){}
});
process.on('unhandledRejection', (err) => {
  try { fs.appendFileSync(path.join(ROOT, 'server_error.log'), `[${new Date().toISOString()}] Rejection: ${err}\n`); } catch(e){}
});
process.on('exit', (code) => {
  try { fs.appendFileSync(path.join(ROOT, 'server_error.log'), `[${new Date().toISOString()}] Exit code: ${code}\n`); } catch(e){}
});

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8'
};

const TRANSPARENT_1PX_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

function sendJSON(res, statusCode, data, req) {
  const origin = (req && req.headers && req.headers.origin) ? req.headers.origin : '*';
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, Access-Control-Request-Private-Network',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '86400'
  });
  res.end(JSON.stringify(data));
}

// Automatically sync plain-text config files to their JS counterparts for standalone file:/// compatibility
function syncDailyTasksTxtToJs() {
  const txtPath = path.join(ROOT, 'daily_tasks.txt');
  const jsPath = path.join(ROOT, 'daily_tasks.js');
  if (!fs.existsSync(txtPath)) return;
  try {
    const raw = fs.readFileSync(txtPath, 'utf8');
    const tasks = raw.split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
    const jsContent = `// Auto-synced from daily_tasks.txt\nwindow.DAILY_TASKS = ${JSON.stringify(tasks, null, 2)};\n`;
    fs.writeFileSync(jsPath, jsContent, 'utf8');
  } catch (e) {
    console.error('[Server] Failed to sync daily_tasks.txt to daily_tasks.js:', e.message);
  }
}

function syncLinksTxtToJs() {
  const txtPath = path.join(ROOT, 'links.txt');
  const jsPath = path.join(ROOT, 'links.js');
  if (!fs.existsSync(txtPath)) return;
  try {
    const raw = fs.readFileSync(txtPath, 'utf8');
    const lines = raw.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    const links = [];
    for (const line of lines) {
      const parts = line.split('|').map(p => p.trim());
      if (parts.length >= 2) {
        links.push({ name: parts[0], url: parts[1], icon: parts[2] || 'link' });
      }
    }
    const jsContent = `// Auto-synced from links.txt\nwindow.CONSOLE_LINKS = ${JSON.stringify(links, null, 2)};\n`;
    fs.writeFileSync(jsPath, jsContent, 'utf8');
  } catch (e) {
    console.error('[Server] Failed to sync links.txt to links.js:', e.message);
  }
}

function readJsObject(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const eq = raw.indexOf('=');
    const start = raw.indexOf('{', eq !== -1 ? eq : 0);
    const end = raw.lastIndexOf('}');
    if (start === -1 || end === -1 || end < start) return fallback;
    return JSON.parse(raw.slice(start, end + 1));
  } catch (e) {
    return fallback;
  }
}

function writeJsObject(filePath, comment, varName, data) {
  const content = `// ${comment}\nwindow.${varName} = ${JSON.stringify(data, null, 2)};\n`;
  fs.writeFileSync(filePath, content, 'utf8');
}

function readTimetableCache() {
  return readJsObject(path.join(ROOT, 'timetable.js'), null);
}

function getStreakCutoffYMD() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function pruneStreakHistoryObject(obj, cutoffYMD) {
  if (!obj || typeof obj !== 'object') return false;
  let pruned = false;
  for (const key of Object.keys(obj)) {
    if (key < cutoffYMD) {
      delete obj[key];
      pruned = true;
    }
  }
  return pruned;
}

function syncStreakHistoryToJs(fromBackup = false) {
  const jsPath = path.join(ROOT, 'streak_history.js');
  const cutoffYMD = getStreakCutoffYMD();

  const existing = readJsObject(jsPath, {});
  const streakData = {};
  if (existing && typeof existing === 'object') {
    for (const [dateStr, val] of Object.entries(existing)) {
      if (dateStr >= cutoffYMD) {
        streakData[dateStr] = Math.min(100, Math.max(0, Number(val) || 0));
      }
    }
  }

  // Merge from data-backup.js if called from /api/sync
  if (fromBackup) {
    const backup = readJsObject(BACKUP_JS_PATH, null);
    if (backup) {
      const now = new Date();
      const todayYMD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const dailyHistory = backup?.streak?.dailyHistory || {};
      for (const [dateStr, pct] of Object.entries(dailyHistory)) {
        if (dateStr < cutoffYMD || dateStr >= todayYMD) continue; // Keep only up to 1 year, past dates only
        const val = Math.min(100, Math.max(0, Number(pct) || 0));
        streakData[dateStr] = val;
      }
    }
  }

  try {
    writeJsObject(jsPath, 'Auto-synced streak history (1-year retention)', 'STREAK_HISTORY', streakData);
  } catch (e) {
    console.error('[Server] Failed to write streak_history.js:', e.message);
  }
}

// Run initial sync on startup
syncDailyTasksTxtToJs();
syncLinksTxtToJs();
syncStreakHistoryToJs();

// Watch for changes in user-editable plain text config files
try {
  const tasksTxt = path.join(ROOT, 'daily_tasks.txt');
  if (fs.existsSync(tasksTxt)) {
    fs.watch(tasksTxt, () => syncDailyTasksTxtToJs());
  }
  const linksTxt = path.join(ROOT, 'links.txt');
  if (fs.existsSync(linksTxt)) {
    fs.watch(linksTxt, () => syncLinksTxtToJs());
  }
} catch (e) { }

const server = http.createServer(async (req, res) => {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin || '*';
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, Access-Control-Request-Private-Network',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // 1. Health check
  if (pathname === '/api/health' || pathname === '/api/status') {
    return sendJSON(res, 200, { status: 'online', agyAvailable: true, port: PORT }, req);
  }

  // 2. Timetable Sync (Scans TT.jpeg with AGY AI vision and syncs timetable.js)
  if (pathname === '/api/sync-timetable') {
    try {
      console.log('[Server] Received AGY AI vision timetable scan request from TT.jpeg...');
      const timetable = await runSync();
      return sendJSON(res, 200, {
        success: true,
        message: 'Timetable synchronized successfully with AGY from TT.jpeg',
        timetable
      }, req);
    } catch (err) {
      console.error('[Server] Timetable scan error:', err.message);
      // Fallback: reload existing timetable.js
      const fallbackTT = readTimetableCache();
      if (fallbackTT) {
        return sendJSON(res, 200, {
          success: true,
          message: 'AI scan failed, synchronized from timetable.js',
          timetable: fallbackTT
        }, req);
      }
      return sendJSON(res, 500, {
        success: false,
        error: err.message
      }, req);
    }
  }

  // 3. GET current timetable
  if (pathname === '/api/timetable') {
    const timetable = readTimetableCache();
    if (timetable) {
      return sendJSON(res, 200, timetable, req);
    } else {
      return sendJSON(res, 404, { error: 'timetable.js not found' }, req);
    }
  }

  // 4. Save / Backup sync state
  if (pathname === '/api/sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = body ? JSON.parse(body) : {};
        const cutoffYMD = getStreakCutoffYMD();
        if (data && data.streak) {
          pruneStreakHistoryObject(data.streak.dailyHistory, cutoffYMD);
          pruneStreakHistoryObject(data.streak.previousMonthsHistory, cutoffYMD);
        }
        const backupData = {
          updatedAt: new Date(),
          ...data
        };
        writeJsObject(BACKUP_JS_PATH, 'Auto-generated backup data for offline file:/// recovery', 'BACKUP_DATA', backupData);
        syncStreakHistoryToJs(true);
        return sendJSON(res, 200, { success: true, message: 'Saved to local backup' }, req);
      } catch (err) {
        return sendJSON(res, 400, { error: err.message }, req);
      }
    });
    return;
  }

  // Helper for responding to /api/open (supports both JSON and Image Beacon)
  function sendOpenResponse(message) {
    const origin = req.headers.origin || '*';
    const isImageBeacon = req.headers.accept && req.headers.accept.includes('image');
    if (isImageBeacon) {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Private-Network': 'true',
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate'
      });
      res.end(TRANSPARENT_1PX_PNG);
    } else {
      sendJSON(res, 200, { success: true, message }, req);
    }
  }

  // 5. Open files / folders in Windows Explorer / default apps
  if (pathname === '/api/open') {
    const target = parsedUrl.searchParams.get('target');
    const customPath = parsedUrl.searchParams.get('path') || parsedUrl.searchParams.get('file') || parsedUrl.searchParams.get('url');

    if (target === 'healthcheck' || target === 'ping') {
      return sendJSON(res, 200, { success: true, status: 'ok' }, req);
    }

    // Robust file / folder / URL opener for Windows desktop
    const openVisibly = (targetPath) => {
      if (!targetPath) return;
      let cleanPath = targetPath.trim();
      if (cleanPath.startsWith('file:///')) {
        cleanPath = cleanPath.slice(8);
      } else if (cleanPath.startsWith('file://')) {
        cleanPath = cleanPath.slice(7);
      }
      try { cleanPath = decodeURIComponent(cleanPath); } catch (e) {}

      // 1. If it's a web URL
      if (cleanPath.startsWith('http://') || cleanPath.startsWith('https://')) {
        spawn('cmd.exe', ['/c', 'start', '', cleanPath], { detached: true, stdio: 'ignore' }).unref();
        return;
      }

      // 2. If relative path, resolve relative to project ROOT
      if (!path.isAbsolute(cleanPath)) {
        cleanPath = path.resolve(ROOT, cleanPath);
      }

      // 3. If directory, open in Windows Explorer
      try {
        if (fs.existsSync(cleanPath) && fs.statSync(cleanPath).isDirectory()) {
          spawn('explorer.exe', [cleanPath], { detached: true, stdio: 'ignore' }).unref();
          return;
        }
      } catch (e) {}

      // 4. Open file with default viewer/editor via PowerShell Start-Process
      spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${cleanPath.replace(/'/g, "''")}'`], {
        detached: true,
        stdio: 'ignore'
      }).unref();
    };

    if (customPath) {
      openVisibly(customPath);
      return sendOpenResponse(`Opening ${path.basename(customPath) || 'path'}`);
    }

    if (target === 'folder') {
      openVisibly(ROOT);
      return sendOpenResponse('Opening project directory in Explorer');
    }
    if (target === 'links') {
      openVisibly(path.join(ROOT, 'links.txt'));
      return sendOpenResponse('Opening links.txt');
    }
    if (target === 'tasks') {
      openVisibly(path.join(ROOT, 'daily_tasks.txt'));
      return sendOpenResponse('Opening daily_tasks.txt');
    }
    if (target === 'update') {
      console.log('[Server] Executing update_wallpaper.py via /api/open...');
      exec('python update_wallpaper.py', { cwd: ROOT }, (err) => {
        if (err) console.error('[Server] update_wallpaper.py error:', err.message);
      });
      return sendOpenResponse('Running update_wallpaper.py & restarting Lively...');
    }
    if (target === 'timetable') {
      openVisibly(path.join(ROOT, 'timetable.js'));
      return sendOpenResponse('Opening timetable.js');
    }
    return sendJSON(res, 400, { error: 'Unknown target or path' }, req);
  }

  // 6. Run update_wallpaper.py on demand & restart Lively Wallpaper (supports GET & POST)
  if (pathname === '/api/run-update') {
    console.log('[Server] Executing update_wallpaper.py on demand...');
    exec('python update_wallpaper.py', { cwd: ROOT }, (err, stdout, stderr) => {
      if (err) {
        console.error('[Server] update_wallpaper.py error:', err.message);
      } else {
        console.log('[Server] update_wallpaper.py completed.');
      }
    });
    return sendOpenResponse('Running update_wallpaper.py & restarting Lively...');
  }

  // 7. Static File Server (serves index.html, TT.jpeg, app.js, etc.)
  let filePath = path.join(ROOT, pathname === '/' ? 'index.html' : pathname);
  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('404 Not Found');
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Private-Network': 'true',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Wallpaper Server] Listening on http://0.0.0.0:${PORT} (http://localhost:${PORT})`);
  console.log(`[Wallpaper Server] AGY Timetable endpoint ready at http://localhost:${PORT}/api/sync-timetable`);
});
