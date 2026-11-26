const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Auto-load .env if present
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq !== -1) {
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch {}

const { createAssistant } = require('./ai/index.cjs');
const store = require('./store.cjs');
const {
  extractInstallTarget,
  isNegated,
  resolveCatalogTarget,
} = require('./src/planner-core.cjs');

let mainWindow;

// Single reusable AI assistant — wires intent detection, runtime context,
// dynamic prompt building and the configured provider (Ollama / LM Studio /
// OpenAI / OpenRouter / Custom) with streaming support.
let assistant = null;
function getAssistant() {
  if (!assistant) assistant = createAssistant({ app });
  return assistant;
}


// ---------------------------------------------------------------------------
// REPORT SYSTEM
// Every executed task generates a text report under C:\AI\Reports. The folder
// structure below scales Compilator beyond just reports:
//   C:\AI\Reports   — task reports (YYYY-MM-DD_HH-mm-ss_<task-name>.txt)
//   C:\AI\Logs      — reserved for future logs
//   C:\AI\Config    — reserved for future configuration
//   C:\AI\Workspace — reserved for future workspace artifacts
// ---------------------------------------------------------------------------
const AI_ROOT = 'C:/AI';
const REPORT_DIR = path.join(AI_ROOT, 'Reports');

function ensureAIDirs() {
  for (const dir of ['Reports', 'Logs', 'Config', 'Workspace']) {
    fs.mkdirSync(path.join(AI_ROOT, dir), { recursive: true });
  }
}

function sanitizeTaskName(name) {
  const clean = String(name || 'task')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return clean || 'task';
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtDateTime = (d) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
const fmtFileStamp = (d) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;

const REPORT_STATUS = {
  done: 'Completed',
  already_installed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function buildReport(run) {
  const statusLabel = REPORT_STATUS[run.status] || String(run.status || 'Done');
  const durationSec = Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000));
  const stdoutText = run.stdout.length ? run.stdout.join('') : '(no output)';
  const stderrText = run.stderr.length ? run.stderr.join('') : '(no stderr)';
  const lines = [];
  lines.push('=====================================');
  lines.push('COMPILATOR TASK REPORT');
  lines.push('=====================================');
  lines.push('');
  lines.push('Task:');
  lines.push(run.task.label);
  lines.push('');
  lines.push('Type:');
  lines.push(run.task.type);
  lines.push('');
  lines.push('Started:');
  lines.push(run.startedAt ? fmtDateTime(run.startedAt) : '(unknown)');
  lines.push('');
  lines.push('Finished:');
  lines.push(run.finishedAt ? fmtDateTime(run.finishedAt) : '(unknown)');
  lines.push('');
  lines.push('Duration:');
  lines.push(`${durationSec} seconds`);
  lines.push('');
  lines.push('Status:');
  lines.push(statusLabel);
  lines.push('');
  if (run.status === 'cancelled') {
    lines.push('Note:');
    lines.push('This task was cancelled by the user before it could complete.');
    lines.push('');
  }
  lines.push('Command:');
  lines.push(run.task.command || '(none)');
  lines.push('');
  lines.push('Exit Code:');
  lines.push(run.exitCode === undefined || run.exitCode === null ? '(none)' : String(run.exitCode));
  lines.push('');
  lines.push('-------------------------------------');
  lines.push('OUTPUT');
  lines.push('-------------------------------------');
  lines.push('');
  lines.push(stdoutText);
  lines.push('');
  lines.push('-------------------------------------');
  lines.push('ERRORS');
  lines.push('-------------------------------------');
  lines.push('');
  lines.push(stderrText);
  if (run.error) {
    lines.push('');
    lines.push('Error Message:');
    lines.push(run.error.message || String(run.error));
    if (run.error.stack) {
      lines.push('');
      lines.push('Stack Trace:');
      lines.push(run.error.stack);
    }
  }
  lines.push('');
  lines.push('=====================================');
  lines.push('END REPORT');
  lines.push('=====================================');
  return lines.join('\n');
}

async function writeTaskReport(run) {
  try {
    ensureAIDirs();
    const fileName = `${fmtFileStamp(run.startedAt || new Date())}_${sanitizeTaskName(run.task.label)}.txt`;
    const reportPath = path.join(REPORT_DIR, fileName);
    await fs.promises.writeFile(reportPath, buildReport(run), 'utf8');
    return reportPath;
  } catch (err) {
    console.error('Failed to write task report:', err);
    return null;
  }
}

// In-memory record of currently running tasks so reports can capture full
// stdout/stderr, timing and failure details without changing the task format.
const activeTaskRuns = new Map();

// Currently-spawned child processes keyed by task id. A proc is added
// on spawn and removed again on close/error (or when cancel kills it) so a
// running task can be stopped on demand via the task:cancel IPC handler.
const runningProcesses = new Map();

// ---------------------------------------------------------------------------
// PROCESS TREE MANAGEMENT & LOCK AVOIDANCE
// ---------------------------------------------------------------------------
// On Windows, proc.kill() only terminates the root parent process, leaving
// nested child installers (msiexec, GoogleUpdate, child scripts) running and
// locking files (0x80070020). taskkill /F /T terminates the full process tree.
function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
}

// Terminate all registered running process trees on app exit or signal
function cleanupAllProcesses() {
  for (const [, proc] of runningProcesses.entries()) {
    try {
      if (proc && proc.pid) {
        killProcessTree(proc.pid);
      }
    } catch {}
  }
  runningProcesses.clear();
}

app.on('before-quit', cleanupAllProcesses);
process.on('SIGINT', () => { cleanupAllProcesses(); process.exit(0); });
process.on('SIGTERM', () => { cleanupAllProcesses(); process.exit(0); });

// ---------------------------------------------------------------------------
// SEQUENTIAL INSTALLER MUTEX QUEUE
// ---------------------------------------------------------------------------
// Windows Installer (msiexec) allows only one active installation at a time.
// Running concurrent winget tasks results in error 1618 (ERROR_INSTALL_ALREADY_RUNNING).
// withInstallerLock ensures installer tasks execute strictly one-after-another.
let installerLock = Promise.resolve();

function withInstallerLock(asyncFn) {
  const next = installerLock.then(() => {
    return new Promise((resolve) => {
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          resolve();
        }
      };
      try {
        asyncFn(release);
      } catch {
        release();
      }
    });
  });
  installerLock = next.catch(() => {});
  return next;
}

// Pre-flight cleanup of stale Winget download cache to avoid 0x80070020 file sharing locks
function cleanStaleInstallerCache(packageId) {
  try {
    const tempDir = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Temp', 'WinGet')
      : null;
    if (tempDir && fs.existsSync(tempDir)) {
      const prefix = (packageId || '').split('.')[0];
      if (prefix && prefix.length >= 2) {
        const entries = fs.readdirSync(tempDir);
        for (const entry of entries) {
          if (entry.toLowerCase().startsWith(prefix.toLowerCase())) {
            const fullPath = path.join(tempDir, entry);
            try {
              fs.rmSync(fullPath, { recursive: true, force: true });
            } catch {}
          }
        }
      }
    }
  } catch {}
}

// Send a renderer event without throwing when the window is gone. Long-running
// winget installs can outlive the window, so every renderer send is guarded.
function safeSend(wc, channel, payload) {
  try {
    if (wc && !wc.isDestroyed()) wc.send(channel, payload);
  } catch {
    // window may be gone mid-task — ignore
  }
}

function startTaskRun(task, wc, command) {
  const run = {
    id: task.id,
    task: { ...task, command },
    wc,
    startedAt: new Date(),
    stdout: [],
    stderr: [],
    error: null,
    status: 'running',
    exitCode: null,
    finishedAt: null,
    finished: false,
    cancelled: false,
  };
  activeTaskRuns.set(task.id, run);
  safeSend(wc, 'task:update', { id: task.id, status: 'running', command });
  return run;
}

async function finishTaskRun(id, { status, exitCode, error }) {
  const run = activeTaskRuns.get(id);
  if (!run || run.finished) return;
  run.finished = true;
  run.status = status;
  run.exitCode = exitCode;
  run.error = error || run.error || null;
  run.finishedAt = new Date();
  const reportPath = await writeTaskReport(run);
  if (reportPath) safeSend(run.wc, 'task:reportCreated', { id, reportPath });
  else if (!run.wc || run.wc.isDestroyed()) console.warn('Main window closed before report for task', id, 'was delivered.');

  // Persist task to history store
  const durationSeconds = Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000));
  store.saveTask({
    id,
    type: run.task.type,
    label: run.task.label,
    params: run.task.params || {},
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt.toISOString(),
    durationSeconds,
    command: run.task.command || null,
    exitCode: run.exitCode,
    reportPath: reportPath || null,
    sessionDate: new Date().toISOString().slice(0, 10),
  });

  // Desktop notification on task completion
  try {
    const { Notification } = require('electron');
    if (Notification && Notification.isSupported()) {
      const notif = new Notification({
        title: status === 'done' ? '✅ Task Completed' : status === 'failed' ? '❌ Task Failed' : `Task ${status}`,
        body: run.task.label,
        silent: status === 'done',
      });
      notif.show();
    }
  } catch { /* notification failure is non-critical */ }

  activeTaskRuns.delete(id);
}

// ---------------------------------------------------------------------------
// TASK PLANNER
// Converts a natural-language request into a structured task list exactly as
// specified by the Compilator planner rules. Does NOT execute anything — the
// human-approved execution step runs the tasks afterwards.
//
// Allowed task types: mkdir, winget_install, winget_list, write_file, list_exe_files, run_python.
// ---------------------------------------------------------------------------
const SUPPORTED_TASK_TYPES = ['mkdir', 'winget_install', 'winget_list', 'write_file', 'list_exe_files', 'run_python', 'run_powershell'];
// Compatibility alias used throughout the codebase
const ALLOWED_TYPES = SUPPORTED_TASK_TYPES;

// Confident, real winget package ids only. Never guess. Verified against the
// winget source; more-specific alias keys are listed before generic ones so a
// phrase like "node lts" prefers OpenJS.NodeJS.LTS over the generic node id.
const WINGET_CATALOG = {
  // ---- Development -----------------------------------------------------------
  vscode: 'Microsoft.VisualStudioCode',
  'visual studio code': 'Microsoft.VisualStudioCode',
  'vs code': 'Microsoft.VisualStudioCode',
  'node lts': 'OpenJS.NodeJS.LTS',
  'node.js lts': 'OpenJS.NodeJS.LTS',
  'nodejs lts': 'OpenJS.NodeJS.LTS',
  node: 'OpenJS.NodeJS',
  nodejs: 'OpenJS.NodeJS',
  'node.js': 'OpenJS.NodeJS',
  'python 3.13': 'Python.Python.3.13',
  'python 3.12': 'Python.Python.3.12',
  python: 'Python.Python.3.13',
  git: 'Git.Git',
  'github desktop': 'GitHub.GitHubDesktop',
  'visual studio 2022 community': 'Microsoft.VisualStudio.2022.Community',
  'visual studio 2022': 'Microsoft.VisualStudio.2022.Community',
  java: 'EclipseAdoptium.Temurin.21.JDK',
  'java jdk': 'EclipseAdoptium.Temurin.21.JDK',
  jdk: 'EclipseAdoptium.Temurin.21.JDK',
  temurin: 'EclipseAdoptium.Temurin.21.JDK',
  'go lang': 'GoLang.Go',
  golang: 'GoLang.Go',
  go: 'GoLang.Go',
  rustup: 'Rustlang.Rustup',
  rustlang: 'Rustlang.Rustup',
  rust: 'Rustlang.Rustup',
  docker: 'Docker.DockerDesktop',
  'docker desktop': 'Docker.DockerDesktop',
  postman: 'Postman.Postman',
  dbeaver: 'DBeaver.DBeaver.Community',
  mysql: 'Oracle.MySQL',
  postgresql: 'PostgreSQL.PostgreSQL',
  postgres: 'PostgreSQL.PostgreSQL',

  // ---- Developer utilities ---------------------------------------------------
  '7zip': '7zip.7zip',
  '7-zip': '7zip.7zip',
  '7 zip': '7zip.7zip',
  'powershell 7': 'Microsoft.PowerShell',
  powershell: 'Microsoft.PowerShell',
  'windows terminal': 'Microsoft.WindowsTerminal',
  'notepad++': 'Notepad++.Notepad++',
  notepad: 'Notepad++.Notepad++',
  everything: 'voidtools.Everything',
  winmerge: 'WinMerge.WinMerge',
  jq: 'jqlang.jq',
  cmake: 'Kitware.CMake',
  ninja: 'Ninja-build.Ninja',
  llvm: 'LLVM.LLVM',

  // ---- Browsers ---------------------------------------------------------------
  chrome: 'Google.Chrome',
  'google chrome': 'Google.Chrome',
  firefox: 'Mozilla.Firefox',
  edge: 'Microsoft.Edge',
  'microsoft edge': 'Microsoft.Edge',
  brave: 'Brave.Brave',
  opera: 'Opera.Opera',
  vivaldi: 'Vivaldi.Vivaldi',

  // ---- Design / media ---------------------------------------------------------
  vlc: 'VideoLAN.VLC',
  'obs studio': 'OBSProject.OBSStudio',
  obs: 'OBSProject.OBSStudio',
  gimp: 'GIMP.GIMP',
  inkscape: 'Inkscape.Inkscape',
  blender: 'BlenderFoundation.Blender',
  audacity: 'Audacity.Audacity',
  handbrake: 'HandBrake.HandBrake',
  krita: 'KDE.Krita',

  // ---- Networking / remote administration -------------------------------------
  wireshark: 'WiresharkFoundation.Wireshark',
  putty: 'PuTTY.PuTTY',
  winscp: 'WinSCP.WinSCP',
  tailscale: 'Tailscale.Tailscale',
  openvpn: 'OpenVPNTechnologies.OpenVPN',
  rustdesk: 'RustDesk.RustDesk',

  // ---- Productivity -----------------------------------------------------------
  libreoffice: 'TheDocumentFoundation.LibreOffice',
  obsidian: 'Obsidian.Obsidian',
  notion: 'Notion.Notion',
  sharex: 'ShareX.ShareX',
  powertoys: 'Microsoft.PowerToys',
  'power toys': 'Microsoft.PowerToys',

  // ---- Gaming -----------------------------------------------------------------
  steam: 'Valve.Steam',
  'epic games launcher': 'EpicGames.EpicGamesLauncher',
  'epic games': 'EpicGames.EpicGamesLauncher',
  epic: 'EpicGames.EpicGamesLauncher',
  'gog galaxy': 'GOG.Galaxy',
  gog: 'GOG.Galaxy',
  'ubisoft connect': 'Ubisoft.Connect',
  ubisoft: 'Ubisoft.Connect',
  discord: 'Discord.Discord',
};

const ESTIMATES = {
  mkdir: 2,
  winget_install: 180,
  winget_list: 15,
  write_file: 3,
  list_exe_files: 15,
  run_python: 30,
  run_powershell: 30,
};

// Parse "winget list" output: columns are Name / Id / Version / Available / Source.
function parseInstalledWingetOutput(output) {
  const packages = [];
  if (!output) return packages;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^Name\b/.test(trimmed)) continue;
    if (/^[-─]+$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}|\t+/);
    if (cols.length >= 3) {
      packages.push({ name: cols[0], id: cols[1], version: cols[2] });
    }
  }
  return packages;
}

function findInstalled(installed, wingetId) {
  const id = wingetId.toLowerCase();
  return installed.find((p) => p.id && p.id.toLowerCase() === id) || null;
}

function cleanPath(raw) {
  return raw
    .replace(/["']/g, '')
    .replace(/\b(?:named|called)\s+/i, '')
    .trim();
}

// Security: Validate and sanitize file paths to prevent directory traversal attacks
function sanitizePath(rawPath) {
  const cleaned = cleanPath(rawPath);

  // Prevent directory traversal
  if (cleaned.includes('..') || cleaned.includes('~') || cleaned.startsWith('/')) {
    throw new Error('Invalid path: directory traversal and absolute paths are not allowed');
  }

  // Prevent access to sensitive system directories
  const sensitiveDirs = ['windows', 'program files', 'system32', 'boot', 'etc'];
  const lowerPath = cleaned.toLowerCase();
  for (const dir of sensitiveDirs) {
    if (lowerPath.includes(dir)) {
      throw new Error(`Invalid path: access to ${dir} is not allowed`);
    }
  }

  return cleaned;
}

// Install-intent parsing lives in src/planner-core.js (shared with the
// browser-fallback planner in App.tsx): extractInstallTarget() handles any
// word order + conversational filler ("chrome install krde bhai",
// "chrome setup kar do"), and isNegated() blocks refusal/cancellation. We only
// build tasks for packages verified in WINGET_CATALOG — never guessed ones.

// Split a request into multiple sub-requests using common separators
function splitMultiCommandRequest(text) {
  const separators = [
    /\s+and\s+/,
    /\s+then\s+/,
    /\s+,/,
    /\s+;\s*/,
    /\s+also\s+/,
    /\s+plus\s+/,
  ];

  let parts = [text];
  for (const sep of separators) {
    parts = parts.flatMap(part => part.split(sep).map(p => p.trim()).filter(p => p));
  }

  return parts;
}

function planFromRequest(request, installed) {
  const text = (request || '').toLowerCase().trim();
  const tasks = [];
  const tasks_skipped = [];

  const pushSkip = (reqText, reason) => {
    tasks_skipped.push({ request: reqText, reason });
  };

  // Check if this is a multi-command request
  const subRequests = splitMultiCommandRequest(text);

  if (subRequests.length > 1) {
    // Process each sub-request individually
    for (const subReq of subRequests) {
      const subPlan = planSingleRequest(subReq, installed, pushSkip);
      tasks.push(...subPlan.tasks);
    }
    return { tasks, tasks_skipped };
  }

  // Process as a single request
  const singlePlan = planSingleRequest(text, installed, pushSkip);
  tasks.push(...singlePlan.tasks);
  return { tasks, tasks_skipped };
}

function planSingleRequest(text, installed, pushSkip) {
  const tasks = [];

  // ---- refusal / negation ------------------------------------------------
  // "i dont want to install X", "don't install chrome", "never mind",
  // "cancel the chrome installation" — never plan these.
  if (isNegated(text)) {
    pushSkip(text || '(empty request)', 'You asked not to install it — no action was planned.');
    return { tasks };
  }

  // ---- list exe files ----------------------------------------------------------
  const exeListMatch = text.match(/(?:list|put|show|output).*?(?:exe.*files\s*of\s*(\S+)\s*drive|(\S+)\s*drive\s*exe.*files)/i);
  if (exeListMatch) {
    let drive = (exeListMatch[1] || exeListMatch[2]).toUpperCase();
    if (!drive.endsWith(':')) drive += ':';
    if (!/^[A-Z]:$/.test(drive)) {
      pushSkip(text || '(empty request)', 'Invalid drive letter. Must be a single letter like C: or D:');
      return { tasks };
    }
    tasks.push({
      type: 'list_exe_files',
      label: `List .exe files on ${drive}`,
      params: { drive },
      estimated_seconds: (ESTIMATES && ESTIMATES.list_exe_files) || ESTIMATES.winget_list,
      status: 'pending',
    });
    return { tasks };
  }

  // ---- winget_list -------------------------------------------------------
  if (/(list installed|list packages|what's installed|what.*installed|installed packages|\blist\b)/.test(text)) {
    tasks.push({
      type: 'winget_list',
      label: 'List installed packages',
      params: {},
      estimated_seconds: ESTIMATES.winget_list,
      status: 'pending',
    });
    return { tasks };
  }

  // ---- mkdir -------------------------------------------------------------
  const mkdirMatch = text.match(/(?:mkdir|create folder|create directory|make folder|make directory|new folder)\s+(.+)/);
  if (mkdirMatch) {
    try {
      const folderPath = sanitizePath(mkdirMatch[1]);
      if (folderPath) {
        tasks.push({
          type: 'mkdir',
          label: `Create folder ${folderPath}`,
          params: { path: folderPath },
          estimated_seconds: ESTIMATES.mkdir,
          status: 'pending',
        });
      }
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid folder path: ${err.message}`);
    }
    return { tasks };
  }

  // ---- write_file --------------------------------------------------------
  const writeMatch = text.match(
    /(?:write|create|save)\s+(?:a |the )?(?:file\s+)?(.+?)\s+(?:with|containing|content|that says|:)\s*([\s\S]*)/
  );
  if (writeMatch) {
    try {
      const filePath = sanitizePath(writeMatch[1]);
      const content = writeMatch[2];
      if (filePath) {
        tasks.push({
          type: 'write_file',
          label: `Write file ${filePath}`,
          params: { path: filePath, content },
          estimated_seconds: ESTIMATES.write_file,
          status: 'pending',
        });
      }
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid file path: ${err.message}`);
    }
    return { tasks };
  }
  // ---- make a file (no content) ------------------------------------------------
  const makeFileMatch = text.match(/make a file (?:in|inside)\s+([\w\\/\\.-]+)/i);
  if (makeFileMatch) {
    try {
      const folderPath = sanitizePath(makeFileMatch[1]);
      const filePath = folderPath.replace(/\\\\+$/, '') + '/output.txt';
      tasks.push({
        type: 'write_file',
        label: `Create file ${filePath}`,
        params: { path: filePath, content: '' },
        estimated_seconds: ESTIMATES.write_file,
        status: 'pending',
      });
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid folder path for make file: ${err.message}`);
    }
    return { tasks };
  }
  const simpleWrite = text.match(/(?:write|create|save)\s+(?:a |the )?(?:file\s+)?["']?([^"']+)["']?\s*$/);
  if (simpleWrite && /write|create|save/.test(text)) {
    try {
      const filePath = sanitizePath(simpleWrite[1]);
      if (filePath) {
        tasks.push({
          type: 'write_file',
          label: `Write file ${filePath}`,
          params: { path: filePath, content: '' },
          estimated_seconds: ESTIMATES.write_file,
          status: 'pending',
        });
      }
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid file path: ${err.message}`);
    }
    return { tasks };
  }

  // ---- run_python --------------------------------------------------------
  const pythonMatch = text.match(/(?:run|execute)\s+(?:python\s+)?(?:script\s+)?(.+?)(?:\s+(?:with|using)\s+(.+))?$/);
  if (pythonMatch) {
    try {
      const scriptPath = pythonMatch[1].trim();
      const args = pythonMatch[2] ? pythonMatch[2].trim().split(/\s+/) : [];

      // Allow absolute paths for Python scripts (less restrictive than file operations)
      if (scriptPath) {
        tasks.push({
          type: 'run_python',
          label: `Run Python script ${scriptPath}`,
          params: { script_path: scriptPath, args },
          estimated_seconds: ESTIMATES.run_python,
          status: 'pending',
        });
      }
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid Python script path: ${err.message}`);
    }
    return { tasks };
  }

  // ---- run_powershell ----------------------------------------------------
  const psMatch = text.match(/(?:run|execute)\s+(?:powershell\s+)?(?:script\s+)?(.+?\.ps1)(?:\s+(?:with|using)\s+(.+))?$/);
  if (psMatch) {
    try {
      const scriptPath = psMatch[1].trim();
      const args = psMatch[2] ? psMatch[2].trim().split(/\s+/) : [];
      if (scriptPath) {
        tasks.push({
          type: 'run_powershell',
          label: `Run PowerShell script ${scriptPath}`,
          params: { script_path: scriptPath, args },
          estimated_seconds: ESTIMATES.run_powershell,
          status: 'pending',
        });
      }
    } catch (err) {
      pushSkip(text || '(empty request)', `Invalid PowerShell script path: ${err.message}`);
    }
    return { tasks };
  }

  // ---- prepare AI development PC (curated plan) --------------------------
  if (/(prepare|set up|setup|ready)\b/.test(text) && /(ai|dev|development|environment|pc|computer)/.test(text)) {
    const vsCodeId = 'Microsoft.VisualStudioCode';
    const nodeId = 'OpenJS.NodeJS';
    const vsCodeInstalled = findInstalled(installed, vsCodeId);
    const nodeInstalled = findInstalled(installed, nodeId);
    tasks.push({
      type: 'mkdir',
      label: 'Create folder C:/AI',
      params: { path: 'C:/AI' },
      estimated_seconds: ESTIMATES.mkdir,
      status: 'pending',
    });
    tasks.push({
      type: 'winget_install',
      label: 'Install Visual Studio Code',
      params: { id: vsCodeId },
      estimated_seconds: vsCodeInstalled ? 0 : ESTIMATES.winget_install,
      status: vsCodeInstalled ? 'already_installed' : 'pending',
      ...(vsCodeInstalled ? { note: `Already installed (version ${vsCodeInstalled.version})` } : {}),
    });
    tasks.push({
      type: 'winget_install',
      label: 'Install Node.js',
      params: { id: nodeId },
      estimated_seconds: nodeInstalled ? 0 : ESTIMATES.winget_install,
      status: nodeInstalled ? 'already_installed' : 'pending',
      ...(nodeInstalled ? { note: `Already installed (version ${nodeInstalled.version})` } : {}),
    });
    return { tasks };
  }

  // ---- winget_install ----------------------------------------------------
  // Accepts natural phrasing: "install git", "git install", "chrome install krde bhai",
  // "install git please", "chrome setup kar do". Filler words are stripped by the
  // shared parser core before matching against the verified catalog.
  const requested = extractInstallTarget(text);
  if (requested) {
    const catalogHit = resolveCatalogTarget(requested, WINGET_CATALOG);
    if (catalogHit) {
      const { key, id } = catalogHit;
      const installedPkg = findInstalled(installed, id);
      tasks.push({
        type: 'winget_install',
        label: `Install ${key} (${id})`,
        params: { id },
        estimated_seconds: installedPkg ? 0 : ESTIMATES.winget_install,
        status: installedPkg ? 'already_installed' : 'pending',
        ...(installedPkg ? { note: `Already installed (version ${installedPkg.version})` } : {}),
      });
      return { tasks };
    }
    pushSkip(`install ${requested}`, 'Unknown or unverified winget package id — refusing to guess one.');
    return { tasks };
  }

  // An install-ish request we could not pin down — explain what we support.
  if (/\b(?:install|set ?up|setup)\b/i.test(text)) {
    pushSkip(
      text || '(empty request)',
      'I could not figure out which package to install. I know 50+ verified winget packages (dev tools, browsers, media, networking, productivity, gaming) — try "install <software name>", e.g. "install github desktop".'
    );
    return { tasks };
  }

  // ---- no match ----------------------------------------------------------
  pushSkip(
    text || '(empty request)',
    `Does not match any allowed task type (${ALLOWED_TYPES.join(', ')}).`
  );
  return { tasks };
}

function summarizePlan(plan) {
  const { tasks, tasks_skipped } = plan;
  const lines = [];
  if (tasks.length === 0) {
    lines.push("I couldn't turn that into any tasks.");
  } else {
    lines.push(`I planned ${tasks.length} task(s):`);
    tasks.forEach((t, i) => {
      const statusNote = t.status === 'already_installed' ? ' (already installed)' : '';
      lines.push(`${i + 1}. ${t.label}${statusNote}`);
    });
  }
  if (tasks_skipped.length > 0) {
    const shown = tasks_skipped.map((s) => {
      const text = String((s && s.request) || '').trim();
      return text && text !== '{}' ? text : '(unknown request)';
    });
    lines.push(`Skipped ${tasks_skipped.length} request(s): ${shown.join(', ')}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Validate + normalize a model-generated task plan. Enforces the allowed task
// types, a 5-task cap, real winget ids only, and re-checks installed packages.
function normalizePlannerPlan(plan, installed) {
  const tasks = [];
  const tasks_skipped = [];
  const seen = new Set();
  const validWingetIds = new Set(Object.values(WINGET_CATALOG).map((id) => id.toLowerCase()));

  const rawTasks = Array.isArray(plan && plan.tasks) ? plan.tasks : [];
  for (const raw of rawTasks.slice(0, 5)) {
    const type = String(raw.type || '');
    const label = String(raw.label || `${type} ${JSON.stringify(raw.params || {})}`);

    if (!ALLOWED_TYPES.includes(type)) {
      tasks_skipped.push({ request: label, reason: `Unknown task type: ${type}` });
      continue;
    }

    const params = { ...(raw.params || {}) };
    if (type === 'mkdir' || type === 'write_file') {
      try {
        params.path = sanitizePath(String(params.path || ''));
        if (!params.path) {
          tasks_skipped.push({ request: label, reason: 'Missing path.' });
          continue;
        }
      } catch (err) {
        tasks_skipped.push({ request: label, reason: `Invalid path: ${err.message}` });
        continue;
      }
    }
    if (type === 'write_file') {
      params.content = String(params.content ?? '');
    }
    if (type === 'winget_install') {
      params.id = String(params.id || '');
      if (!params.id || !validWingetIds.has(params.id.toLowerCase())) {
        tasks_skipped.push({ request: label, reason: 'Unknown or unverified winget package id — refusing to guess one.' });
        continue;
      }
    }
    if (type === 'run_python') {
      params.script_path = String(params.script_path || '');
      if (!params.script_path) {
        tasks_skipped.push({ request: label, reason: 'Missing script path.' });
        continue;
      }
      // Allow args to be array or string
      if (params.args && typeof params.args === 'string') {
        params.args = params.args.split(/\s+/);
      } else if (!Array.isArray(params.args)) {
        params.args = [];
      }
    }
    if (type === 'list_exe_files') {
      params.drive = String(params.drive || '').toUpperCase().trim();
      if (!/^[A-Z]:$/.test(params.drive)) {
        tasks_skipped.push({ request: label, reason: 'Invalid drive letter. Must be a single letter like C: or D:.' });
        continue;
      }
    }

    const dedupeKey = `${type}:${JSON.stringify(params)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const task = {
      type,
      label,
      params,
      estimated_seconds: ESTIMATES[type] || 3,
      status: 'pending',
    };

    if (type === 'winget_install') {
      const installedPkg = findInstalled(installed, params.id);
      if (installedPkg) {
        task.estimated_seconds = 0;
        task.status = 'already_installed';
        task.note = `Already installed (version ${installedPkg.version})`;
      }
    }
    tasks.push(task);
  }

  const rawSkipped = Array.isArray(plan && plan.tasks_skipped) ? plan.tasks_skipped : [];
  for (const skipped of rawSkipped) {
    if (skipped && skipped.request) {
      tasks_skipped.push({ request: String(skipped.request), reason: String(skipped.reason || 'No reason given') });
    }
  }
  return { tasks, tasks_skipped };
}

// ---------------------------------------------------------------------------
// AI plan → final plan decision.
// ---------------------------------------------------------------------------
// A normalized skipped entry is only worth surfacing when it actually names a
// real request and a real reason. Entries like
// { request: '{}', reason: 'Unknown task type: ' } are model garbage — the AI
// returned an empty/hallucinated plan and we must fall back to the built-in
// planner instead of showing the user "Skipped 1 request(s): {}".
function isJunkSkipped(entry) {
  if (!entry || typeof entry !== 'object') return true;
  const request = String(entry.request == null ? '' : entry.request).trim();
  const reason = String(entry.reason == null ? '' : entry.reason).trim();
  // The request text vanished ("{}") — no way to explain anything.
  if (!request || /^[{}[\]]+$/.test(request)) return true;
  // The type slot was empty ("Unknown task type: ") — an empty hallucinated
  // task entry, not a real explanation.
  if (!reason || /^unknown task type:?\s*$/i.test(reason)) return true;
  return false;
}

/**
 * Decide the final plan for a TASK-intent request.
 *
 * The AI model's plan is used ONLY when it contains real content (≥1 valid
 * task or an informative skipped entry). When the model returns empty or
 * hallucinated JSON — `{}`, `{"tasks":[]}`, `{"tasks":[{}]}`, `{"tasks":[],
 * "tasks_skipped":[]}` — which small local models do routinely, we fall back
 * to the deterministic built-in planner so a perfectly valid request like
 * "chrome install pls" is never lost as "{}".
 *
 * Refusal/cancellation is always decided from the user's own words first, so
 * "I don't want to install chrome" can never produce an install task even if
 * the model hallucinated one.
 */
function resolveAiPlan(result, prompt, installed) {
  if (isNegated(prompt || '')) {
    const refused = planFromRequest(prompt || '', installed);
    return {
      tasks: refused.tasks,
      tasks_skipped: refused.tasks_skipped,
      reply: summarizePlan(refused),
      source: 'planner',
    };
  }

  const normalized = normalizePlannerPlan(result.plan || {}, installed);
  const hasRealContent =
    normalized.tasks.length > 0 ||
    normalized.tasks_skipped.some((s) => !isJunkSkipped(s));

  if (hasRealContent) {
    return {
      tasks: normalized.tasks,
      tasks_skipped: normalized.tasks_skipped,
      reply: summarizePlan(normalized),
      source: 'server',
    };
  }

  // Empty/hallucinated AI plan — fall back to the built-in planner.
  const fallback = planFromRequest(prompt || '', installed);
  if (fallback.tasks.length > 0 || fallback.tasks_skipped.length > 0) {
    return {
      tasks: fallback.tasks,
      tasks_skipped: fallback.tasks_skipped,
      reply: summarizePlan(fallback),
      source: 'planner',
    };
  }
  return {
    tasks: [],
    tasks_skipped: [],
    reply: "I couldn't turn that into any tasks.",
    source: 'planner',
  };
}

// Run "winget list" and return parsed installed packages (best effort).
async function getInstalledPackages() {
  return new Promise((resolve) => {
    const proc = spawn('winget', ['list', '--accept-source-agreements']);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (proc && proc.pid) killProcessTree(proc.pid);
      else proc.kill();
      resolve([]);
    }, 30000);

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve([]);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve([]);
        return;
      }
      resolve(parseInstalledWingetOutput(stdout));
    });
  });
}

// ---------------------------------------------------------------------------
// EXECUTION ENGINE — spawn-based; emits task:update / task:log live events.
// ---------------------------------------------------------------------------
function streamWinget(task, wc, args, command, logPrefix, onFinished) {
  const run = startTaskRun(task, wc, command);
  const proc = spawn('winget', args);

  // Track the process so it can be cancelled on demand.
  runningProcesses.set(task.id, proc);

  const doneCallback = () => {
    if (typeof onFinished === 'function') {
      try { onFinished(); } catch {}
    }
  };

  proc.stdout.on('data', (data) => {
    run.stdout.push(data.toString());
    safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
  });
  proc.stderr.on('data', (data) => {
    run.stderr.push(data.toString());
    safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
  });
  proc.on('error', (err) => {
    // If the task was cancelled, treat the error as expected (SIGTERM etc.)
    // and report 'cancelled' instead of 'failed'.
    runningProcesses.delete(task.id);
    doneCallback();
    if (run.cancelled) {
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `\n[cancelled] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'cancelled' });
      finishTaskRun(task.id, { status: 'cancelled', exitCode: null, error: err });
      return;
    }
    run.error = err;
    safeSend(wc, 'task:log', { id: task.id, line: `\n[error] ${err.message}\n` });
    safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
    finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
  });
  proc.on('close', (code) => {
    runningProcesses.delete(task.id);
    doneCallback();
    // If the task was cancelled, report 'cancelled' regardless of exit code.
    if (run.cancelled) {
      safeSend(wc, 'task:log', { id: task.id, line: logPrefix ? `${logPrefix} exit code ${code} (cancelled)\n` : '' });
      safeSend(wc, 'task:update', { id: task.id, status: 'cancelled', exitCode: code });
      finishTaskRun(task.id, { status: 'cancelled', exitCode: code, error: new Error('User cancelled') });
      return;
    }
    safeSend(wc, 'task:log', { id: task.id, line: logPrefix ? `${logPrefix} exit code ${code}\n` : '' });
    const status = code === 0 ? 'done' : 'failed';
    safeSend(wc, 'task:update', { id: task.id, status, exitCode: code });
    finishTaskRun(task.id, { status, exitCode: code, error: status === 'failed' ? new Error(`Process exited with code ${code}`) : null });
  });
}

const TASK_RUNNERS = {
  'winget_install': (task, wc) => {
    let id = task.params.id;
    // Google.Chrome MSI manifest frequently has hash mismatches in Winget repo
    // due to Google updating the static CDN file. Google.Chrome.EXE is version-pinned and passes.
    if (id === 'Google.Chrome') {
      id = 'Google.Chrome.EXE';
    }
    const args = ['install', '--id', id, '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements'];
    const command = `winget ${args.join(' ')}`;

    // Sequential mutex lock: ensures only one installation runs at a time
    withInstallerLock((releaseLock) => {
      // Pre-flight cleanup of stale temp files for this package to prevent sharing violations
      cleanStaleInstallerCache(id);
      streamWinget(task, wc, args, command, '[winget]', releaseLock);
    });
  },
  'winget_list': (task, wc) => {
    streamWinget(task, wc, ['list', '--accept-source-agreements'], 'winget list --accept-source-agreements', '[winget]');
  },
  'mkdir': async (task, wc) => {
    const command = `mkdir ${task.params.path}`;
    const run = startTaskRun(task, wc, command);
    try {
      await fs.promises.mkdir(task.params.path, { recursive: true });
      run.stdout.push(`Created folder: ${task.params.path}\n`);
      safeSend(wc, 'task:log', { id: task.id, line: `Created folder: ${task.params.path}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'done' });
      finishTaskRun(task.id, { status: 'done', exitCode: 0, error: null });
    } catch (err) {
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `[error] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
    }
  },
  'write_file': async (task, wc) => {
    const command = `write_file ${task.params.path}`;
    const run = startTaskRun(task, wc, command);
    try {
      const dir = path.dirname(task.params.path);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(task.params.path, task.params.content ?? '', 'utf8');
      run.stdout.push(`Wrote ${task.params.content?.length ?? 0} bytes to ${task.params.path}\n`);
      safeSend(wc, 'task:log', { id: task.id, line: `Wrote ${task.params.content?.length ?? 0} bytes to ${task.params.path}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'done' });
      finishTaskRun(task.id, { status: 'done', exitCode: 0, error: null });
    } catch (err) {
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `[error] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
    }
  },
  'run_python': (task, wc) => {
    const scriptPath = task.params.script_path;
    const args = task.params.args || [];
    const command = `python ${scriptPath} ${args.join(' ')}`;
    const run = startTaskRun(task, wc, command);

    const proc = spawn('python', [scriptPath, ...args]);
    runningProcesses.set(task.id, proc);

    proc.stdout.on('data', (data) => {
      run.stdout.push(data.toString());
      safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
    });
    proc.stderr.on('data', (data) => {
      run.stderr.push(data.toString());
      safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
    });
    proc.on('error', (err) => {
      runningProcesses.delete(task.id);
      if (run.cancelled) {
        run.error = err;
        safeSend(wc, 'task:log', { id: task.id, line: `\n[cancelled] ${err.message}\n` });
        safeSend(wc, 'task:update', { id: task.id, status: 'cancelled' });
        finishTaskRun(task.id, { status: 'cancelled', exitCode: null, error: err });
        return;
      }
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `[error] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
    });
    proc.on('close', (code) => {
      runningProcesses.delete(task.id);
      if (run.cancelled) {
        safeSend(wc, 'task:log', { id: task.id, line: `[python] exit code ${code} (cancelled)\n` });
        safeSend(wc, 'task:update', { id: task.id, status: 'cancelled', exitCode: code });
        finishTaskRun(task.id, { status: 'cancelled', exitCode: code, error: new Error('User cancelled') });
        return;
      }
      safeSend(wc, 'task:log', { id: task.id, line: `[python] exit code ${code}\n` });
      const status = code === 0 ? 'done' : 'failed';
      safeSend(wc, 'task:update', { id: task.id, status, exitCode: code });
      finishTaskRun(task.id, { status, exitCode: code, error: status === 'failed' ? new Error(`Process exited with code ${code}`) : null });
    });
  },
  'list_exe_files': async (task, wc) => {
    let drive = task.params.drive;
    if (typeof drive !== 'string' || !/^[A-Z]:$/.test(drive.toUpperCase().trim())) {
      safeSend(wc, 'task:log', { id: task.id, line: `[error] Invalid drive parameter\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: new Error('Invalid drive parameter') });
      return;
    }
    drive = drive.toUpperCase().trim();

    const command = `list_exe_files ${drive}`;
    const run = startTaskRun(task, wc, command);
    try {
      // Use a fixed script and pass the drive as a safe parameter
      const script = `param([string]$TargetDrive); Get-ChildItem -Path "$TargetDrive\\" -Recurse -Filter *.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName`;

      const proc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script, '-TargetDrive', drive]);
      runningProcesses.set(task.id, proc);

      proc.stdout.on('data', (data) => {
        run.stdout.push(data.toString());
        safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
      });
      proc.stderr.on('data', (data) => {
        run.stderr.push(data.toString());
        safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
      });
      proc.on('error', (err) => {
        runningProcesses.delete(task.id);
        run.error = err;
        safeSend(wc, 'task:log', { id: task.id, line: `\n[error] ${err.message}\n` });
        safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
        finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
      });
      proc.on('close', (code) => {
        runningProcesses.delete(task.id);
        if (run.cancelled) {
          safeSend(wc, 'task:log', { id: task.id, line: `\n[powershell] exit code ${code} (cancelled)\n` });
          safeSend(wc, 'task:update', { id: task.id, status: 'cancelled', exitCode: code });
          finishTaskRun(task.id, { status: 'cancelled', exitCode: code, error: new Error('User cancelled') });
          return;
        }

        if (code === 0) {
          safeSend(wc, 'task:log', { id: task.id, line: `\nFinished listing .exe files on ${drive}\n` });
          safeSend(wc, 'task:update', { id: task.id, status: 'done', exitCode: code });
          // Note: The task report containing stdout is automatically saved by finishTaskRun
          finishTaskRun(task.id, { status: 'done', exitCode: code, error: null });
        } else {
          safeSend(wc, 'task:log', { id: task.id, line: `\n[powershell] exit code ${code}\n` });
          safeSend(wc, 'task:update', { id: task.id, status: 'failed', exitCode: code });
          finishTaskRun(task.id, { status: 'failed', exitCode: code, error: new Error(`Process exited with code ${code}`) });
        }
      });
    } catch (err) {
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `\n[error] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
    }
  },
  'run_powershell': (task, wc) => {
    const scriptPath = task.params.script_path;
    const args = task.params.args || [];
    const command = `powershell -File ${scriptPath} ${args.join(' ')}`;
    const run = startTaskRun(task, wc, command);

    const proc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args]);
    runningProcesses.set(task.id, proc);

    proc.stdout.on('data', (data) => {
      run.stdout.push(data.toString());
      safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
    });
    proc.stderr.on('data', (data) => {
      run.stderr.push(data.toString());
      safeSend(wc, 'task:log', { id: task.id, line: data.toString() });
    });
    proc.on('error', (err) => {
      runningProcesses.delete(task.id);
      if (run.cancelled) {
        run.error = err;
        safeSend(wc, 'task:log', { id: task.id, line: `\n[cancelled] ${err.message}\n` });
        safeSend(wc, 'task:update', { id: task.id, status: 'cancelled' });
        finishTaskRun(task.id, { status: 'cancelled', exitCode: null, error: err });
        return;
      }
      run.error = err;
      safeSend(wc, 'task:log', { id: task.id, line: `[error] ${err.message}\n` });
      safeSend(wc, 'task:update', { id: task.id, status: 'failed' });
      finishTaskRun(task.id, { status: 'failed', exitCode: null, error: err });
    });
    proc.on('close', (code) => {
      runningProcesses.delete(task.id);
      if (run.cancelled) {
        safeSend(wc, 'task:log', { id: task.id, line: `[powershell] exit code ${code} (cancelled)\n` });
        safeSend(wc, 'task:update', { id: task.id, status: 'cancelled', exitCode: code });
        finishTaskRun(task.id, { status: 'cancelled', exitCode: code, error: new Error('User cancelled') });
        return;
      }
      safeSend(wc, 'task:log', { id: task.id, line: `[powershell] exit code ${code}\n` });
      const status = code === 0 ? 'done' : 'failed';
      safeSend(wc, 'task:update', { id: task.id, status, exitCode: code });
      finishTaskRun(task.id, { status, exitCode: code, error: status === 'failed' ? new Error(`Process exited with code ${code}`) : null });
    });
  },
};

function createWindow() {
  mainWindow = new BrowserWindow({
    fullscreen: true,
    frame: false,
    width: 1280,
    height: 840,
    minWidth: 400,
    minHeight: 640,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
    backgroundColor: '#0a0a0f',
    autoHideMenuBar: true,
    title: 'Compilator',
  });

  // In development, load the vite dev server
  const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';

  if (isDev) {
    const devUrl = 'http://127.0.0.1:5173';
    console.log(`Loading dev URL: ${devUrl}`);
    mainWindow.loadURL(devUrl);
  } else {
    // In production, load the built index.html
    mainWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
  }

  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

ipcMain.on('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.on('window:maximize', () => { 
  if (mainWindow) {
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});
ipcMain.on('window:close', () => { if (mainWindow) mainWindow.close(); });
ipcMain.on('window:sidebar-mode', () => {
  if (mainWindow) {
    mainWindow.setFullScreen(false);
    mainWindow.unmaximize();
    mainWindow.setAlwaysOnTop(true, 'floating');
    const { screen } = require('electron');
    const primaryDisplay = screen.getPrimaryDisplay();
    const { width, height } = primaryDisplay.workAreaSize;
    // Set to right side sidebar
    mainWindow.setBounds({ x: width - 400, y: 0, width: 400, height: height });
  }
});
ipcMain.on('window:normal-mode', () => {
  if (mainWindow) {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setBounds({ width: 1280, height: 840 });
    mainWindow.center();
  }
});

app.whenReady().then(() => {
  store.initStore(app);
  ensureAIDirs();
  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

// ---------------------------------------------------------------------------
// IPC: run a task through the execution engine (human-approved).
// ---------------------------------------------------------------------------
ipcMain.handle('execute-task', async (event, payload) => {
  const { taskId, type, params } = payload || {};
  console.log(`Executing task ${taskId} (${type})`);

  const runner = TASK_RUNNERS[type];
  if (!runner) {
    return { success: false, taskId, error: `Unsupported task type: ${type || '(missing)'}` };
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { success: false, taskId, error: 'No active window to run the task in' };
  }

  runner({ id: taskId, params: params || {} }, mainWindow.webContents);
  return { success: true, taskId };
});

// ---------------------------------------------------------------------------
// IPC: cancel a running task.
// ---------------------------------------------------------------------------
ipcMain.handle('task:cancel', async (event, { taskId }) => {
  const proc = runningProcesses.get(taskId);
  if (!proc) {
    // Process already finished, never started, or not a winget task.
    return { success: true, taskId, cancelled: false, reason: 'not running' };
  }
  // Mark the run as cancelled so the error/close handlers emit 'cancelled'.
  const run = activeTaskRuns.get(taskId);
  if (run) run.cancelled = true;
  // Terminate the entire process tree on Windows/POSIX
  if (proc.pid) {
    killProcessTree(proc.pid);
  } else {
    try { proc.kill('SIGTERM'); } catch {}
  }
  return { success: true, taskId, cancelled: true };
});

// ---------------------------------------------------------------------------
// IPC: open a generated report file with the OS default application.
// ---------------------------------------------------------------------------
ipcMain.handle('open-report', async (event, reportPath) => {
  if (typeof reportPath !== 'string' || !reportPath) {
    return { success: false, error: 'Invalid report path' };
  }
  const failure = await shell.openPath(reportPath);
  return failure ? { success: false, error: failure } : { success: true };
});

// ---------------------------------------------------------------------------
// IPC: reveal the folder containing a generated report in the OS file manager.
// ---------------------------------------------------------------------------
ipcMain.handle('open-report-folder', async (event, reportPath) => {
  if (typeof reportPath !== 'string' || !reportPath) {
    return { success: false, error: 'Invalid report path' };
  }
  const folder = path.dirname(reportPath);
  const failure = await shell.openPath(folder);
  return failure ? { success: false, error: failure } : { success: true };
});

// ---------------------------------------------------------------------------
// IPC: chat with AI.
//
// Every request flows through the AI Context System (ai/index.cjs):
//
//   User → Intent Detection → AI Context Builder → Prompt Builder
//        → Provider (Ollama / LM Studio / OpenAI / OpenRouter / Custom)
//        → Response (streaming or full) → plan validation
//
// The assistant classifies each user message as CHAT / TASK / UNKNOWN and
// replies with either conversational text (CHAT / UNKNOWN) or planner JSON
// (TASK).
//
//   - CHAT / UNKNOWN → natural-language streaming reply, NO tasks created.
//   - TASK → the JSON plan is re-validated against the allowed task types,
//            real winget ids, the 5-task cap and installed package state,
//            then returned as task cards.
//
// Streaming chunks are forwarded to the renderer as `chat:chunk`; the final
// result (including the fallback-planner path) arrives as `chat:done`. The
// renderer correlates events with the free-form `requestId` we pass along.
//
// If the AI provider is unreachable, the built-in planner handles real
// computer-task requests; conversational input gets a friendly reply.
// ---------------------------------------------------------------------------
ipcMain.handle('chat-with-ai', async (event, { prompt, requestId }) => {
  const installed = await getInstalledPackages();
  const wc = event.sender;
  const reqId = String(requestId || `req_${Date.now()}`);

  // Forward every streamed token to the renderer immediately.
  const sendChunk = (chunk, full) => {
    try {
      if (!wc.isDestroyed()) wc.send('chat:chunk', { requestId: reqId, chunk, full });
    } catch {
      // window may be gone mid-stream — ignore
    }
  };

  try {
    console.log(`Sending prompt to AI provider: ${prompt}`);

    const result = await getAssistant().ask(prompt, {
      installedPackages: installed,
      onChunk: sendChunk,
    });

    if (!result.success) {
      throw new Error(result.error || 'AI provider request failed');
    }

    // TASK — the assistant parsed planner JSON. Re-validate against the
    // allowed types, verified winget ids, the 5-task cap and installed
    // package state, then surface as cards with a readable summary. When the
    // model's plan turns out empty/hallucinated ({} / []), fall back to the
    // built-in planner so the user's real request is never lost.
    let tasks = [];
    let tasks_skipped = [];
    let reply = result.reply;
    let source = 'server';

    if (result.intent === 'TASK') {
      const resolved = resolveAiPlan(result, prompt || '', installed);
      tasks = resolved.tasks;
      tasks_skipped = resolved.tasks_skipped;
      reply = resolved.reply;
      source = resolved.source;
    }

    const done = {
      success: true,
      intent: result.intent,
      reply,
      tasks,
      tasks_skipped,
      source,
    };

    if (!wc.isDestroyed()) wc.send('chat:done', { requestId: reqId, result: done });
    return { success: true, requestId: reqId };
  } catch (error) {
    console.warn('AI provider unreachable, using built-in planner:', error?.message || error);

    // Build a short suggestion when the error looks like a refused connection.
    const emsg = String(error?.message || '');
    let suggestion = '';
    try {
      if (emsg.includes('ECONNREFUSED') || emsg.includes('connect ECONNREFUSED') || emsg.includes('Could not connect to AI server')) {
        suggestion = '\n\nTip: Connection to the configured AI server was refused. Ensure your OmniRoute/ClIne provider is running, or update the AI_SERVER_URL to a reachable endpoint.';
      }
    } catch {
      suggestion = '';
    }

    // Offline fallback: the built-in planner only handles real computer-task
    // requests; everything else stays conversational.
    const plan = planFromRequest(prompt || '', installed);
    let result;
    // Check if the prompt is a greeting or general conversational query
    const cleanPrompt = (prompt || '').trim().toLowerCase().replace(/[?!.,]+$/, '');
    const isGreeting = /^(hi|hello|hey|yo|namaste|hola|greetings|help|who are you|what can you do)$/i.test(cleanPrompt);

    if (isGreeting) {
      result = {
        success: true,
        intent: 'CHAT',
        reply: "Hello! I'm Compilator, your desktop assistant. How can I help you today? You can ask me to install software (e.g., 'install git'), run Python or PowerShell scripts, create folders, or write files." + (suggestion || ''),
        tasks: [],
        tasks_skipped: [],
        source: 'planner',
      };
    } else if (plan.tasks.length > 0 || plan.tasks_skipped.length > 0) {
      result = {
        success: true,
        intent: 'TASK',
        reply: summarizePlan(plan) + suggestion,
        tasks: plan.tasks,
        tasks_skipped: plan.tasks_skipped,
        source: 'planner',
      };
    } else {
      result = {
        success: true,
        intent: 'CHAT',
        reply:
          "Hello! I'm Compilator, your desktop assistant. My local AI model isn't connected right now, " +
          "but I can still plan computer tasks like installing Git, creating folders, writing files, " +
          'or listing installed packages. What would you like to do?' + suggestion,
        tasks: [],
        tasks_skipped: [],
        source: 'planner',
      };
    }

    if (!wc.isDestroyed()) wc.send('chat:done', { requestId: reqId, result });
    return { success: true, requestId: reqId };
  }
});

// ---------------------------------------------------------------------------
// IPC: manage AI config.
// ---------------------------------------------------------------------------
ipcMain.handle('get-config', async () => {
  try {
    const file = path.join(app.getPath('userData'), 'ai-config.json');
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch (e) {
    console.error('Failed to read config', e);
  }
  return {};
});

ipcMain.handle('save-config', async (event, config) => {
  try {
    const file = path.join(app.getPath('userData'), 'ai-config.json');
    let current = {};
    if (fs.existsSync(file)) {
      current = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    const merged = { ...current, ...config };
    fs.writeFileSync(file, JSON.stringify(merged, null, 2), 'utf8');
    return { success: true };
  } catch (e) {
    console.error('Failed to save config', e);
    return { success: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// IPC: Task History & Stats (Phase 2 — persistence layer)
// ---------------------------------------------------------------------------
ipcMain.handle('get-task-history', async (_event, filters) => {
  try {
    return { success: true, tasks: store.getTasks(filters || {}) };
  } catch (e) {
    return { success: false, error: e.message, tasks: [] };
  }
});

ipcMain.handle('get-task-stats', async () => {
  try {
    return { success: true, stats: store.getStats() };
  } catch (e) {
    return { success: false, error: e.message, stats: null };
  }
});

ipcMain.handle('clear-task-history', async () => {
  try {
    store.clearTasks();
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// Internal API exposed only for smoke tests. The Electron main entry never
// consumes these exports, so this is inert at runtime.
// ---------------------------------------------------------------------------
module.exports._internal = {
  planFromRequest,
  normalizePlannerPlan,
  resolveAiPlan,
  isJunkSkipped,
  summarizePlan,
  cleanPath,
  sanitizePath,
  extractInstallTarget,
  isNegated,
  killProcessTree,
  withInstallerLock,
  cleanStaleInstallerCache,
};

