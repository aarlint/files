const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const { createReadStream, watch } = require('fs');
const multer = require('multer');
const mime = require('mime-types');

const app = express();
const PORT = 3000;
const DATA_ROOT = path.resolve(process.env.DATA_PATH || '/data');
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '500', 10);

app.use(express.json());
app.use(express.text({ limit: '10mb' }));

// Path security — resolve user input and reject traversal
function safePath(userPath) {
  const resolved = path.resolve(DATA_ROOT, userPath || '');
  if (!resolved.startsWith(DATA_ROOT)) return null;
  return resolved;
}

// Multer storage for uploads — files go to memory first, then we write them
// to disk ourselves so we can handle folder uploads with relative paths.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  preservePath: true
});

// GET /api/files?path= — list directory contents
app.get('/api/files', async (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });

  try {
    const entries = await fs.readdir(resolved, { withFileTypes: true });
    const results = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      try {
        const fullPath = path.join(resolved, entry.name);
        const stat = await fs.stat(fullPath);
        results.push({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          size: entry.isDirectory() ? null : stat.size,
          modified: stat.mtime.toISOString(),
          extension: entry.isDirectory() ? null : path.extname(entry.name).toLowerCase()
        });
      } catch {
        // skip entries we can't stat (broken symlinks, etc.)
      }
    }

    // Directories first, then files, both alphabetically
    results.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    res.json(results);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    if (err.code === 'ENOTDIR') return res.status(400).json({ error: 'Not a directory' });
    res.status(500).json({ error: 'Failed to list directory' });
  }
});

// GET /api/files/download?path= — download a file
app.get('/api/files/download', async (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });

  try {
    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) return res.status(400).json({ error: 'Cannot download a directory' });

    const filename = path.basename(resolved);
    const mimeType = mime.lookup(filename) || 'application/octet-stream';

    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': stat.size
    });

    createReadStream(resolved).pipe(res);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    res.status(500).json({ error: 'Download failed' });
  }
});

// GET /api/files/view?path= — serve file inline for preview
app.get('/api/files/view', async (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });

  try {
    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) return res.status(400).json({ error: 'Cannot view a directory' });

    const filename = path.basename(resolved);
    let mimeType = mime.lookup(filename) || 'application/octet-stream';

    // Force text/plain for raw mode (prevents browser interpreting HTML/JS)
    if (req.query.raw === 'true') mimeType = 'text/plain; charset=utf-8';

    res.set({
      'Content-Type': mimeType,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache'
    });

    createReadStream(resolved).pipe(res);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    res.status(500).json({ error: 'View failed' });
  }
});

// POST /api/files/upload?path= — upload files (multipart)
// The client sends a 'paths' field: a JSON array of relative paths (one per file),
// or omits it for flat uploads.
app.post('/api/files/upload', upload.array('files', 200), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No files uploaded' });
  }

  const baseDest = safePath(req.query.path || '');
  if (!baseDest) return res.status(403).json({ error: 'Forbidden' });

  let relativePaths = null;
  if (req.body && req.body.paths) {
    try {
      relativePaths = JSON.parse(req.body.paths);
    } catch {
      return res.status(400).json({ error: 'Invalid paths field' });
    }
  }

  const results = [];

  for (let i = 0; i < req.files.length; i++) {
    const file = req.files[i];
    // Use explicit paths field first, fall back to originalname (preservePath)
    const relPath = (relativePaths && relativePaths[i]) ||
      (file.originalname.includes('/') ? file.originalname : null);

    let destDir = baseDest;
    let filename = file.originalname;

    if (relPath) {
      const dirPart = path.dirname(relPath);
      filename = path.basename(relPath);

      if (dirPart && dirPart !== '.') {
        destDir = path.join(baseDest, dirPart);
        const resolvedDest = path.resolve(destDir);
        if (!resolvedDest.startsWith(DATA_ROOT)) continue;
        destDir = resolvedDest;
        await fs.mkdir(destDir, { recursive: true });
      }
    }

    const filePath = path.join(destDir, filename);
    const resolvedFile = path.resolve(filePath);
    if (!resolvedFile.startsWith(DATA_ROOT)) continue;

    await fs.writeFile(resolvedFile, file.buffer);
    results.push({ name: relPath || file.originalname, size: file.buffer.length });
  }

  res.json({ uploaded: results });
});

// POST /api/files/mkdir?path= — create a directory
app.post('/api/files/mkdir', async (req, res) => {
  const parentPath = safePath(req.query.path || '');
  if (!parentPath) return res.status(403).json({ error: 'Forbidden' });

  const name = req.body?.name;
  if (!name || typeof name !== 'string' || name.includes('/') || name.includes('..')) {
    return res.status(400).json({ error: 'Invalid directory name' });
  }

  const newDir = path.join(parentPath, name);
  const resolvedNew = safePath(path.relative(DATA_ROOT, newDir));
  if (!resolvedNew) return res.status(403).json({ error: 'Forbidden' });

  try {
    await fs.mkdir(resolvedNew);
    res.json({ created: name });
  } catch (err) {
    if (err.code === 'EEXIST') return res.status(409).json({ error: 'Already exists' });
    res.status(500).json({ error: 'Failed to create directory' });
  }
});

// DELETE /api/files?path= — delete a file or directory
app.delete('/api/files', async (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });
  if (resolved === DATA_ROOT) return res.status(403).json({ error: 'Cannot delete root' });

  try {
    await fs.rm(resolved, { recursive: true });
    res.json({ deleted: path.basename(resolved) });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    res.status(500).json({ error: 'Delete failed' });
  }
});

// PUT /api/files/save?path= — save text content to a file
app.put('/api/files/save', async (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });
  if (resolved === DATA_ROOT) return res.status(403).json({ error: 'Cannot write to root' });

  try {
    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) return res.status(400).json({ error: 'Cannot save to a directory' });
  } catch (err) {
    if (err.code !== 'ENOENT') return res.status(500).json({ error: 'Save failed' });
    // File doesn't exist yet — that's OK, we'll create it
  }

  try {
    const content = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    await fs.writeFile(resolved, content, 'utf-8');
    const stat = await fs.stat(resolved);
    res.json({ saved: path.basename(resolved), size: stat.size });
  } catch (err) {
    res.status(500).json({ error: 'Save failed' });
  }
});

// PATCH /api/files/rename — rename a file or directory
app.patch('/api/files/rename', async (req, res) => {
  const filePath = req.body?.path;
  const newName = req.body?.name;

  if (!filePath || !newName || typeof newName !== 'string') {
    return res.status(400).json({ error: 'path and name are required' });
  }
  if (newName.includes('/') || newName.includes('..') || newName.startsWith('.')) {
    return res.status(400).json({ error: 'Invalid name' });
  }

  const resolved = safePath(filePath);
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });
  if (resolved === DATA_ROOT) return res.status(403).json({ error: 'Cannot rename root' });

  const parentDir = path.dirname(resolved);
  const newPath = path.join(parentDir, newName);
  const resolvedNew = safePath(path.relative(DATA_ROOT, newPath));
  if (!resolvedNew) return res.status(403).json({ error: 'Forbidden' });

  try {
    await fs.rename(resolved, resolvedNew);
    res.json({ renamed: { from: path.basename(resolved), to: newName } });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    res.status(500).json({ error: 'Rename failed' });
  }
});

// POST /api/files/move — move a file or directory to another folder
app.post('/api/files/move', async (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from and to are required' });

  const resolvedFrom = safePath(from);
  if (!resolvedFrom) return res.status(403).json({ error: 'Forbidden' });
  if (resolvedFrom === DATA_ROOT) return res.status(403).json({ error: 'Cannot move root' });

  const resolvedTo = safePath(to);
  if (!resolvedTo) return res.status(403).json({ error: 'Forbidden' });

  try {
    const destStat = await fs.stat(resolvedTo);
    if (!destStat.isDirectory()) return res.status(400).json({ error: 'Destination is not a directory' });
  } catch (err) {
    return res.status(404).json({ error: 'Destination not found' });
  }

  const basename = path.basename(resolvedFrom);
  const target = path.join(resolvedTo, basename);

  // Prevent moving a folder into itself
  if (target.startsWith(resolvedFrom + path.sep)) {
    return res.status(400).json({ error: 'Cannot move a folder into itself' });
  }

  try {
    await fs.rename(resolvedFrom, target);
    res.json({ moved: { from: basename, to: path.relative(DATA_ROOT, resolvedTo) } });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    res.status(500).json({ error: 'Move failed' });
  }
});

// GET /api/files/watch?path= — SSE stream of filesystem changes under a path
app.get('/api/files/watch', (req, res) => {
  const resolved = safePath(req.query.path || '');
  if (!resolved) return res.status(403).json({ error: 'Forbidden' });

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const send = (data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Debounce — collapse rapid bursts (e.g. many files written at once) into one event
  let debounceTimer = null;
  const pending = new Set();

  const flush = () => {
    if (pending.size === 0) return;
    send({ changes: [...pending] });
    pending.clear();
  };

  let watcher;
  try {
    watcher = watch(resolved, { recursive: true }, (eventType, filename) => {
      if (filename) pending.add(filename);
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flush, 300);
    });
  } catch {
    res.end();
    return;
  }

  // Keep-alive ping every 15s so proxies don't drop the connection
  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearTimeout(debounceTimer);
    clearInterval(ping);
    watcher.close();
  });
});

// Multer error handler
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `File too large (max ${MAX_UPLOAD_MB}MB)` });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) return res.status(500).json({ error: err.message });
  next();
});

// Static frontend
app.use(express.static(path.join(__dirname, 'public')));

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => console.log(`Files server running on :${PORT}, root: ${DATA_ROOT}`));
