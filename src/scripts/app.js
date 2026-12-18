import * as monaco from 'monaco-editor';
import { initializeAiPanel } from './ai-panel.js';
import { initializeWelcomeAnimation } from './welcome-animation.js';
import '../styles/main.css';

const byId = (id) => document.getElementById(id);
const fileTree = byId('file-tree');
const documents = new Map();
const expandedFolders = new Set();
const defaultSettings = {
  theme: 'vs-dark',
  fontSize: 14,
  terminalShell: 'powershell'
};
const defaultShortcuts = {
  enabled: true,
  previewOn: 'a',
  previewOff: 'q',
  settingsOpen: '$',
  settingsClose: '*',
  searchOpen: '&',
  searchClose: 'é'
};
const shortcutFieldIds = {
  previewOn: 'shortcut-preview-on',
  previewOff: 'shortcut-preview-off',
  settingsOpen: 'shortcut-settings-open',
  settingsClose: 'shortcut-settings-close',
  searchOpen: 'shortcut-search-open',
  searchClose: 'shortcut-search-close'
};
const shortcutNames = Object.keys(shortcutFieldIds);

let activeDocument = null;
let workspacePath = null;
let selectedTreeEntry = null;
let terminalStarted = false;
let activeTerminalShell = null;
let activeTerminalSession = null;
let activeTerminalCwd = null;
let terminalStartPromise = null;
let toastTimer;
let workspaceExpanded = true;
let workspaceHasEntries = false;
let previewActive = false;
let previewUpdateTimer;
let projectSearchTimer;
let projectSearchRequestId = 0;
let githubPollTimer = null;
let githubAuthGeneration = 0;
let githubVerificationUrl = null;
let savedGitHubClientId = '';

function showMessage(message, isError = false) {
  const toast = byId('toast');
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3200);
}

initializeAiPanel(showMessage);
initializeWelcomeAnimation();

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('nex-code-settings') || '{}');
    return {
      theme: saved.theme === 'vs' ? 'vs' : 'vs-dark',
      fontSize: Number.isInteger(saved.fontSize) && saved.fontSize >= 11 && saved.fontSize <= 22
        ? saved.fontSize
        : defaultSettings.fontSize,
      terminalShell: saved.terminalShell === 'cmd' ? 'cmd' : 'powershell'
    };
  } catch (error) {
    console.error('Impossible de lire les paramètres enregistrés.', error);
    return { ...defaultSettings };
  }
}

function normalizeShortcutKey(key) {
  if (typeof key !== 'string' || Array.from(key).length !== 1 || key.trim() === '') return null;
  return key.toLowerCase();
}

function loadShortcuts() {
  try {
    const saved = JSON.parse(localStorage.getItem('nex-code-shortcuts') || '{}');
    const shortcuts = { enabled: typeof saved.enabled === 'boolean' ? saved.enabled : defaultShortcuts.enabled };
    shortcutNames.forEach((name) => {
      shortcuts[name] = normalizeShortcutKey(saved[name]) || defaultShortcuts[name];
    });
    if (new Set(shortcutNames.map((name) => shortcuts[name])).size !== shortcutNames.length) {
      return { ...defaultShortcuts, enabled: shortcuts.enabled };
    }
    return shortcuts;
  } catch (error) {
    console.error('Impossible de lire les raccourcis enregistrés.', error);
    return { ...defaultShortcuts };
  }
}

let settings = loadSettings();
let shortcuts = loadShortcuts();

const editor = monaco.editor.create(byId('editor'), {
  value: '',
  language: 'plaintext',
  theme: settings.theme,
  automaticLayout: true,
  fontSize: settings.fontSize,
  fontFamily: 'Cascadia Code, Consolas, monospace',
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  padding: { top: 18 },
  lineNumbers: 'on',
  cursorBlinking: 'smooth',
  smoothScrolling: true
});

function setStatus(message) {
  byId('status-message').textContent = message;
}

function requireElectron() {
  if (!window.nexFiles) {
    showMessage('Cette action est disponible dans l’application Windows NEX CODE.', true);
    return false;
  }
  return true;
}

function languageForFile(name) {
  const extension = name.includes('.') ? `.${name.split('.').pop().toLowerCase()}` : '';
  const language = monaco.languages.getLanguages().find((item) => item.extensions?.includes(extension));
  return language?.id || 'plaintext';
}

function languageLabel(language) {
  const labels = {
    css: 'CSS',
    html: 'HTML',
    javascript: 'JavaScript',
    json: 'JSON',
    markdown: 'Markdown',
    plaintext: 'Texte brut',
    python: 'Python',
    typescript: 'TypeScript'
  };
  return labels[language] || language;
}

function refreshProblems() {
  const problems = Array.from(documents.values()).flatMap((doc) =>
    monaco.editor.getModelMarkers({ resource: doc.model.uri }).map((marker) => ({ doc, marker }))
  );
  problems.sort((left, right) =>
    right.marker.severity - left.marker.severity ||
    left.doc.name.localeCompare(right.doc.name, 'fr') ||
    left.marker.startLineNumber - right.marker.startLineNumber
  );

  const counts = {
    error: problems.filter(({ marker }) => marker.severity === monaco.MarkerSeverity.Error).length,
    warning: problems.filter(({ marker }) => marker.severity === monaco.MarkerSeverity.Warning).length,
    info: problems.filter(({ marker }) => marker.severity === monaco.MarkerSeverity.Info).length,
    hint: problems.filter(({ marker }) => marker.severity === monaco.MarkerSeverity.Hint).length
  };
  const countBadge = byId('problems-count');
  countBadge.textContent = String(problems.length);
  countBadge.hidden = problems.length === 0;

  const summary = [
    counts.error && `${counts.error} erreur${counts.error > 1 ? 's' : ''}`,
    counts.warning && `${counts.warning} avertissement${counts.warning > 1 ? 's' : ''}`,
    counts.info && `${counts.info} information${counts.info > 1 ? 's' : ''}`,
    counts.hint && `${counts.hint} suggestion${counts.hint > 1 ? 's' : ''}`
  ].filter(Boolean);
  byId('problems-summary').textContent = summary.length
    ? summary.join(' · ')
    : 'Aucun problème détecté dans les fichiers ouverts.';

  const list = byId('problems-list');
  list.replaceChildren();
  problems.forEach(({ doc, marker }) => {
    const item = document.createElement('button');
    const severity = marker.severity === monaco.MarkerSeverity.Error
      ? 'error'
      : marker.severity === monaco.MarkerSeverity.Warning
        ? 'warning'
        : marker.severity === monaco.MarkerSeverity.Info
          ? 'info'
          : 'hint';
    const severityLabel = {
      error: 'Erreur',
      warning: 'Avertissement',
      info: 'Info',
      hint: 'Suggestion'
    }[severity];
    const line = marker.startLineNumber || 1;
    const column = marker.startColumn || 1;
    item.type = 'button';
    item.className = `problem-item ${severity}`;
    item.dataset.key = doc.key;
    item.dataset.line = String(line);
    item.dataset.column = String(column);
    item.title = marker.message;
    item.setAttribute('aria-label', `${severityLabel} dans ${doc.name}, ligne ${line}, colonne ${column} : ${marker.message}`);

    const level = document.createElement('span');
    level.className = 'problem-severity';
    level.textContent = severityLabel;
    const detail = document.createElement('span');
    detail.className = 'problem-detail';
    const message = document.createElement('span');
    message.className = 'problem-message';
    message.textContent = marker.message;
    const location = document.createElement('span');
    location.className = 'problem-location';
    location.textContent = `${doc.name} · ligne ${line}, colonne ${column}`;
    detail.append(message, location);
    item.append(level, detail);
    list.append(item);
  });
}

monaco.editor.onDidChangeMarkers(() => refreshProblems());

function documentKey(file) {
  return file.path ? file.path.toLowerCase() : `untitled:${file.name}`;
}

function openDocument(file) {
  const key = documentKey(file);
  let doc = documents.get(key);

  if (!doc) {
    const language = languageForFile(file.name);
    doc = {
      key,
      path: file.path || null,
      name: file.name,
      language,
      dirty: false,
      model: monaco.editor.createModel(file.content || '', language)
    };
    doc.model.onDidChangeContent(() => {
      doc.dirty = true;
      renderTabs();
      if (doc === activeDocument) {
        refreshOutline();
        queuePreviewUpdate();
      }
      refreshProblems();
    });
    documents.set(key, doc);
  }

  activeDocument = doc;
  byId('workspace-main').classList.add('has-document');
  editor.setModel(doc.model);
  byId('welcome').hidden = true;
  byId('breadcrumb').textContent = workspacePath
    ? `${byId('workspace-name').textContent} › ${file.name}`
    : file.name;
  byId('language-name').textContent = languageLabel(doc.language);
  setStatus('Fichier ouvert');
  renderTabs();
  refreshOutline();
  refreshProblems();
  queuePreviewUpdate();
  requestAnimationFrame(() => editor.layout());
  editor.focus();
}

function previewBaseUrl(filePath) {
  const directory = parentPathOf(filePath).replace(/\\/g, '/');
  const parts = directory.split('/').filter(Boolean);
  const drive = parts.shift();
  return `file:///${drive}/${parts.map(encodeURIComponent).join('/')}${parts.length ? '/' : ''}`;
}

function previewHtmlForDocument(doc) {
  const content = doc.model.getValue();
  if (doc.language === 'html') {
    if (!doc.path || /<base\b/i.test(content)) return content;
    const base = `<base href="${previewBaseUrl(doc.path)}">`;
    if (/<head\b[^>]*>/i.test(content)) {
      return content.replace(/(<head\b[^>]*>)/i, `$1${base}`);
    }
    if (/<html\b[^>]*>/i.test(content)) {
      return content.replace(/(<html\b[^>]*>)/i, `$1<head>${base}</head>`);
    }
    return `<!doctype html><html><head>${base}</head><body>${content}</body></html>`;
  }
  if (doc.language === 'css') {
    const css = content.replace(/<\/style/gi, '<\\/style');
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main><h1>Aperçu CSS</h1><p>Le style du fichier actif est appliqué à cette page.</p><button>Exemple de bouton</button></main></body></html>`;
  }
  if (doc.language === 'javascript') {
    const script = content.replace(/<\/script/gi, '<\\/script');
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main id="app"></main><script>${script}</script></body></html>`;
  }
  return '<!doctype html><html><body style="margin:0;padding:24px;background:#1e1e1e;color:#ccc;font:14px Segoe UI,sans-serif">L’aperçu est disponible pour les fichiers HTML, CSS et JavaScript.</body></html>';
}

function renderPreview() {
  if (!previewActive) return;
  if (!activeDocument) {
    byId('preview-frame').srcdoc = '<!doctype html><html><body style="margin:0;padding:24px;color:#777;font:14px Segoe UI,sans-serif">Ouvrez un fichier HTML, CSS ou JavaScript pour afficher son aperçu.</body></html>';
    return;
  }
  byId('preview-frame').srcdoc = previewHtmlForDocument(activeDocument);
}

function queuePreviewUpdate() {
  if (!previewActive) return;
  clearTimeout(previewUpdateTimer);
  previewUpdateTimer = setTimeout(renderPreview, 250);
}

function setPreviewActive(active) {
  previewActive = active;
  byId('preview-pane').hidden = !active;
  byId('preview-splitter').hidden = !active;
  byId('workspace-main').classList.toggle('has-preview', active);
  byId('menu-preview').setAttribute('aria-checked', String(active));
  byId('menu-preview-check').hidden = !active;
  if (active) renderPreview();
  requestAnimationFrame(() => editor.layout());
}

function setPreviewSize(size) {
  byId('preview-canvas').dataset.size = size;
  byId('preview-device-shell').dataset.device = size;
  document.querySelectorAll('.preview-device').forEach((button) => {
    const isActive = button.dataset.previewSize === size;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
  });
}

function resizePreview(clientX) {
  const bounds = byId('editor-split').getBoundingClientRect();
  const width = Math.max(240, Math.min(bounds.width - 245, bounds.right - clientX));
  const previewPane = byId('preview-pane');
  previewPane.style.width = `${width}px`;
  previewPane.style.flex = `0 0 ${width}px`;
  byId('preview-splitter').setAttribute('aria-valuenow', String(Math.round(width)));
  requestAnimationFrame(() => editor.layout());
}

function renderTabs() {
  const tabs = byId('tabs');
  tabs.replaceChildren();

  documents.forEach((doc) => {
    const tab = document.createElement('div');
    tab.className = `tab${doc === activeDocument ? ' active' : ''}`;
    tab.dataset.key = doc.key;
    tab.title = doc.path || doc.name;

    const fileIcon = document.createElement('span');
    fileIcon.className = `file-icon ${doc.language}`;
    fileIcon.textContent = iconForFile(doc.name);
    const name = document.createElement('span');
    name.className = 'tab-name';
    name.textContent = doc.name;
    const dirty = document.createElement('span');
    dirty.className = 'tab-dirty';
    dirty.textContent = doc.dirty ? '●' : '';
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.type = 'button';
    close.title = 'Fermer';
    close.setAttribute('aria-label', `Fermer ${doc.name}`);
    close.textContent = '×';

    tab.append(fileIcon, name, dirty, close);
    tabs.append(tab);
  });
}

function iconForFile(name) {
  const extension = name.split('.').pop().toLowerCase();
  const icons = {
    js: 'JS', cjs: 'JS', mjs: 'JS', ts: 'TS', tsx: 'TS', jsx: 'JS',
    html: 'HT', htm: 'HT', css: 'CS', scss: 'CS', json: '{}',
    md: 'MD', py: 'PY', txt: 'TX'
  };
  return icons[extension] || '•';
}

function renderFileTree(entries, container, depth = 0) {
  entries.forEach((entry) => {
    const row = document.createElement('div');
    row.className = `tree-row${entry.isDirectory ? ' directory' : ''}`;
    row.tabIndex = 0;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-expanded', entry.isDirectory ? String(expandedFolders.has(entry.path)) : 'false');
    row.style.paddingLeft = `${12 + depth * 14}px`;
    row.dataset.path = entry.path;
    row.dataset.name = entry.name;
    row.dataset.directory = String(entry.isDirectory);
    row.draggable = true;

    const arrow = document.createElement('span');
    arrow.className = 'tree-arrow';
    if (entry.isDirectory) {
      arrow.classList.add('tree-chevron');
      if (expandedFolders.has(entry.path)) arrow.classList.add('expanded');
      arrow.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5 3 5 5-5 5"/></svg>';
    }
    const icon = document.createElement('span');
    if (entry.isDirectory) {
      const isExpanded = expandedFolders.has(entry.path);
      icon.className = `folder-icon${isExpanded ? ' open' : ''}`;
      icon.innerHTML = isExpanded
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2H6a2 2 0 0 0-2 2v-6Z"/><path d="m4 13 1.5 6h13l2-8H6a2 2 0 0 0-2 2Z"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    } else {
      icon.className = `file-icon ${languageForFile(entry.name)}`;
      icon.textContent = iconForFile(entry.name);
    }
    const name = document.createElement('span');
    name.className = 'tree-name';
    name.textContent = entry.name;
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'tree-action';
    rename.title = `Renommer ${entry.name}`;
    rename.setAttribute('aria-label', `Renommer ${entry.name}`);
    rename.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.3-.9L19 8.4a2.1 2.1 0 0 0-3-3L5.3 16.1 4 20Z"/></svg>';

    row.append(arrow, icon, name, rename);
    container.append(row);

    if (entry.isDirectory && expandedFolders.has(entry.path)) {
      renderFileTree(entry.children || [], container, depth + 1);
    }
  });
}

function refreshTree(entries) {
  fileTree.replaceChildren();
  renderFileTree(entries, fileTree);
  updateTreeSelection();
  workspaceHasEntries = entries.length > 0;
  updateWorkspaceVisibility();
}

function updateWorkspaceVisibility() {
  fileTree.hidden = !workspaceExpanded;
  byId('sidebar-empty').hidden = workspaceHasEntries || !workspaceExpanded;
  byId('workspace-toggle').setAttribute('aria-expanded', String(workspaceExpanded));
  byId('workspace-toggle').setAttribute('aria-label', workspaceExpanded ? 'Réduire le dossier' : 'Développer le dossier');
}

function setWorkspace(workspace) {
  workspacePath = workspace.path;
  byId('workspace-name').textContent = workspace.name;
  byId('folder-label').textContent = workspace.name.toUpperCase();
  byId('status-project-name').textContent = workspace.name;
  byId('new-folder').disabled = false;
  selectTreeEntry(null);
  workspaceExpanded = true;
  expandedFolders.clear();
  refreshTree(workspace.entries);
}

function extractSymbols(doc) {
  const lines = doc.model.getLinesContent();
  const symbols = [];
  const javascriptDeclaration = /^\s*(?:(?:export|default|declare|abstract|async)\s+)*(class|interface|type|enum|function|const|let|var)\s+([\w$]+)/;
  const javascriptMethod = /^\s{2,}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^=]+)?\s*\{/;
  const pythonDeclaration = /^\s*(class|def|async\s+def)\s+([A-Za-z_]\w*)/;
  const ignoredMethodNames = new Set(['if', 'for', 'while', 'switch', 'catch', 'return']);

  lines.forEach((line, index) => {
    let match;
    let kind;
    let name;

    if (doc.language === 'javascript' || doc.language === 'typescript' || doc.language === 'javascriptreact' || doc.language === 'typescriptreact') {
      match = line.match(javascriptDeclaration);
      if (match) {
        kind = match[1];
        name = match[2];
      } else {
        match = line.match(javascriptMethod);
        if (match && !ignoredMethodNames.has(match[1])) {
          kind = 'method';
          name = match[1];
        }
      }
    } else if (doc.language === 'python') {
      match = line.match(pythonDeclaration);
      if (match) {
        kind = match[1].startsWith('class') ? 'class' : 'function';
        name = match[2];
      }
    } else if (doc.language === 'markdown') {
      match = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (match) {
        kind = 'heading';
        name = match[2];
      }
    } else if (doc.language === 'html') {
      match = line.match(/^\s*<h([1-6])\b[^>]*>(.*?)<\/h\1>/i);
      if (match) {
        kind = 'heading';
        name = match[2].replace(/<[^>]+>/g, '').trim();
      } else {
        match = line.match(/\bid=["']([^"']+)["']/i);
        if (match) {
          kind = 'element';
          name = `#${match[1]}`;
        }
      }
    } else if (doc.language === 'css' || doc.language === 'scss' || doc.language === 'less') {
      match = line.match(/^\s*([.#][\w-][^{]*)\{/);
      if (match) {
        kind = 'selector';
        name = match[1].trim();
      }
    }

    if (kind && name && symbols.length < 200) {
      const indentation = line.match(/^\s*/)[0].replace(/\t/g, '  ').length;
      symbols.push({ kind, name: name.trim(), lineNumber: index + 1, indentation });
    }
  });
  return symbols;
}

function refreshOutline() {
  const list = byId('outline-list');
  list.replaceChildren();
  if (!activeDocument) {
    byId('outline-empty').hidden = false;
    return;
  }

  const symbols = extractSymbols(activeDocument);
  byId('outline-empty').hidden = symbols.length > 0;
  symbols.forEach((symbol) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'outline-item';
    item.style.paddingLeft = `${8 + Math.min(symbol.indentation, 48)}px`;
    item.dataset.line = String(symbol.lineNumber);
    const kind = document.createElement('span');
    kind.className = 'outline-kind';
    kind.textContent = ({ class: 'C', interface: 'I', function: 'ƒ', method: 'ƒ', heading: 'H', selector: '#', element: 'E' })[symbol.kind] || 'v';
    const name = document.createElement('span');
    name.className = 'outline-name';
    name.textContent = symbol.name;
    item.append(kind, name);
    list.append(item);
  });
}

async function openFile() {
  if (!requireElectron()) return;
  try {
    const file = await window.nexFiles.openFile();
    if (!file) return;
    if (file.workspace && (!workspacePath || !pathIsWithin(file.path, workspacePath))) {
      setWorkspace(file.workspace);
    } else if (workspacePath) {
      const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
      refreshTree(workspace.entries);
    }
    openDocument(file);
  } catch (error) {
    showMessage(`Impossible d’ouvrir le fichier : ${error.message}`, true);
  }
}

async function openFolder() {
  if (!requireElectron()) return;
  try {
    const workspace = await window.nexFiles.openFolder();
    if (!workspace) return;
    setWorkspace(workspace);
    setStatus('Dossier ouvert');
  } catch (error) {
    showMessage(`Impossible d’ouvrir le dossier : ${error.message}`, true);
  }
}

function beginCreateFile(entry = null) {
  if (!requireElectron()) return;
  if (!workspacePath) {
    createFile();
    return;
  }
  const parentPath = entry
    ? (entry.isDirectory ? entry.path : parentPathOf(entry.path))
    : workspacePath;
  byId('tree-context-menu').hidden = true;
  byId('file-name').value = 'nouveau-fichier.js';
  byId('file-dialog').dataset.parentPath = parentPath;
  byId('file-dialog').showModal();
  byId('file-name').focus();
  byId('file-name').select();
}

async function createFile(name) {
  if (!requireElectron()) return;
  const parentPath = workspacePath
    ? byId('file-dialog').dataset.parentPath || workspacePath
    : null;
  try {
    const file = await window.nexFiles.createFile(workspacePath
      ? { workspacePath, parentPath, name }
      : null);
    if (!file) return;
    if (!workspacePath || !pathIsWithin(file.workspace.path, workspacePath) || !pathIsWithin(workspacePath, file.workspace.path)) {
      setWorkspace(file.workspace);
    }
    if (parentPath && parentPath !== workspacePath) expandedFolders.add(parentPath);
    if (byId('file-dialog').open) byId('file-dialog').close();
    openDocument(file);
    const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
    refreshTree(workspace.entries);
  } catch (error) {
    showMessage(`Impossible de créer le fichier : ${error.message}`, true);
    if (byId('file-dialog').open) {
      byId('file-name').focus();
      byId('file-name').select();
    }
  }
}

async function importIntoSelected(kind) {
  if (!requireElectron() || !workspacePath) {
    showMessage('Ouvrez d’abord un dossier de projet pour importer des éléments.', true);
    return;
  }
  const parentPath = selectedTreeEntry?.isDirectory
    ? selectedTreeEntry.path
    : selectedTreeEntry
      ? parentPathOf(selectedTreeEntry.path)
      : workspacePath;
  try {
    const result = kind === 'folder'
      ? await window.nexFiles.importFolder({ workspacePath, parentPath })
      : await window.nexFiles.importFiles({ workspacePath, parentPath });
    if (!result) return;
    if (parentPath !== workspacePath) expandedFolders.add(parentPath);
    const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
    refreshTree(workspace.entries);
    setStatus('Import terminé');
    showMessage('Éléments importés dans le projet.');
  } catch (error) {
    showMessage(`Impossible d’importer : ${error.message}`, true);
  }
}

function beginCreateFolder(parentPath = workspacePath) {
  if (!workspacePath) {
    showMessage('Ouvrez d’abord un dossier de projet pour créer un sous-dossier.', true);
    return;
  }
  if (parentPath === workspacePath) {
    selectTreeEntry({ path: workspacePath, name: byId('workspace-name').textContent, isDirectory: true });
  }
  byId('tree-context-menu').hidden = true;
  byId('folder-name').value = 'nouveau-dossier';
  byId('folder-dialog').showModal();
  byId('folder-name').focus();
  byId('folder-name').select();
  byId('folder-dialog').dataset.parentPath = parentPath;
}

async function createFolder() {
  if (!requireElectron() || !workspacePath) return;
  const parentPath = byId('folder-dialog').dataset.parentPath || workspacePath;
  try {
    const folder = await window.nexFiles.createFolder({
      workspacePath,
      parentPath,
      name: byId('folder-name').value
    });
    byId('folder-dialog').close();
    if (parentPath !== workspacePath) expandedFolders.add(parentPath);
    workspaceExpanded = true;
    try {
      const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
      refreshTree(workspace.entries);
    } catch (error) {
      updateWorkspaceVisibility();
      setStatus('Dossier créé');
      showMessage(`${folder.name} a été créé, mais l’explorateur n’a pas pu être actualisé : ${error.message}`, true);
      return;
    }
    setStatus('Dossier créé');
    showMessage(`${folder.name} créé.`);
  } catch (error) {
    showMessage(`Impossible de créer le dossier : ${error.message}`, true);
    byId('folder-name').focus();
    byId('folder-name').select();
  }
}

async function saveDocument(doc = activeDocument) {
  if (!doc) {
    showMessage('Aucun fichier à enregistrer.');
    return;
  }
  if (!requireElectron()) return;

  try {
    const content = doc.model.getValue();
    let archiveWarning = null;
    if (doc.path) {
      const result = await window.nexFiles.saveFile({ path: doc.path, content });
      archiveWarning = result?.archiveWarning || null;
    } else {
      const file = await window.nexFiles.saveFileAs({
        name: doc.name,
        content,
        workspacePath
      });
      if (!file) return;
      archiveWarning = file.archiveWarning || null;
      documents.delete(doc.key);
      doc.path = file.path;
      doc.name = file.name;
      doc.key = documentKey(file);
      documents.set(doc.key, doc);
      if (!workspacePath || !pathIsWithin(file.workspace.path, workspacePath) ||
          !pathIsWithin(workspacePath, file.workspace.path)) {
        setWorkspace(file.workspace);
      }
      queuePreviewUpdate();
    }
    doc.dirty = false;
    renderTabs();
    setStatus('Modifications enregistrées');
    showMessage(archiveWarning || `${doc.name} enregistré.`, Boolean(archiveWarning));
    if (workspacePath) {
      const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
      refreshTree(workspace.entries);
    }
  } catch (error) {
    showMessage(`Impossible d’enregistrer : ${error.message}`, true);
  }
}

async function closeDocument(doc) {
  if (doc.dirty && window.confirm(`Enregistrer les modifications de ${doc.name} ?`)) {
    await saveDocument(doc);
    if (doc.dirty) return;
  }

  documents.delete(doc.key);
  doc.model.dispose();
  if (activeDocument === doc) {
    activeDocument = documents.values().next().value || null;
    if (activeDocument) {
      editor.setModel(activeDocument.model);
      byId('language-name').textContent = languageLabel(activeDocument.language);
      byId('breadcrumb').textContent = activeDocument.name;
    } else {
      editor.setModel(null);
      byId('workspace-main').classList.remove('has-document');
      byId('welcome').hidden = false;
      byId('language-name').textContent = 'Texte brut';
      byId('breadcrumb').textContent = 'Bienvenue › NEX CODE';
    }
    refreshOutline();
  }
  renderTabs();
  refreshProblems();
  queuePreviewUpdate();
}

function setContextMenuPosition(event) {
  const menu = byId('tree-context-menu');
  menu.hidden = false;
  const left = Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 8);
  const top = Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 8);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function beginRename(entry = selectedTreeEntry) {
  byId('tree-context-menu').hidden = true;
  if (!entry || !window.nexFiles) return;
  selectTreeEntry(entry);
  const input = byId('rename-input');
  input.value = entry.name;
  byId('rename-dialog').showModal();
  input.focus();
  input.select();
}

function pathIsWithin(targetPath, parentPath) {
  const target = targetPath.toLowerCase().replace(/[\\/]+/g, '\\');
  const parent = parentPath.toLowerCase().replace(/[\\/]+/g, '\\').replace(/\\$/, '');
  return target === parent || target.startsWith(`${parent}\\`);
}

function updateTreeSelection() {
  const selectedPath = selectedTreeEntry?.path.toLowerCase();
  const rootPath = workspacePath?.toLowerCase();
  fileTree.querySelectorAll('.tree-row').forEach((row) => {
    row.classList.toggle('selected', row.dataset.path.toLowerCase() === selectedPath);
  });
  byId('workspace-heading').classList.toggle(
    'selected',
    Boolean(selectedTreeEntry?.isDirectory && selectedPath === rootPath)
  );
  const canClear = Boolean(
    workspacePath &&
    selectedTreeEntry?.isDirectory &&
    pathIsWithin(selectedTreeEntry.path, workspacePath)
  );
  const clearButton = byId('clear-folder');
  clearButton.disabled = !canClear;
  clearButton.title = canClear
    ? `Tout supprimer dans « ${selectedTreeEntry.name} »`
    : 'Sélectionnez un dossier à vider';
  clearButton.setAttribute('aria-label', clearButton.title);
}

function selectTreeEntry(entry) {
  selectedTreeEntry = entry;
  updateTreeSelection();
}

function parentPathOf(filePath) {
  const separator = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
  if (separator < 0) return '';
  if (separator === 2 && /^[a-z]:[\\/]/i.test(filePath)) return filePath.slice(0, 3);
  return filePath.slice(0, separator) || filePath.slice(0, 1);
}

function updateOpenDocumentsAfterRename(result) {
  const documentsToRemap = Array.from(documents.values());
  documents.clear();
  documentsToRemap.forEach((doc) => {
    if (doc.path && pathIsWithin(doc.path, result.oldPath)) {
      const remainder = doc.path.slice(result.oldPath.length).replace(/^[\\/]+/, '');
      doc.path = remainder
        ? `${result.path}${result.path.endsWith('\\') ? '' : '\\'}${remainder}`
        : result.path;
      doc.name = doc.path.split(/[\\/]/).pop();
      doc.key = documentKey(doc);
    }
    documents.set(doc.key, doc);
  });
  const expandedPaths = Array.from(expandedFolders);
  expandedFolders.clear();
  expandedPaths.forEach((folderPath) => {
    if (pathIsWithin(folderPath, result.oldPath)) {
      const remainder = folderPath.slice(result.oldPath.length).replace(/^[\\/]+/, '');
      expandedFolders.add(remainder
        ? `${result.path}${result.path.endsWith('\\') ? '' : '\\'}${remainder}`
        : result.path);
    } else {
      expandedFolders.add(folderPath);
    }
  });
  selectedTreeEntry = {
    ...selectedTreeEntry,
    path: result.path,
    name: result.name,
    isDirectory: result.isDirectory
  };
  renderTabs();
  if (activeDocument) {
    byId('breadcrumb').textContent = activeDocument.name;
  }
  refreshProblems();
  queuePreviewUpdate();
}

function removeOpenDocumentsInPath(targetPath) {
  const removed = Array.from(documents.values()).filter((doc) => doc.path && pathIsWithin(doc.path, targetPath));
  removed.forEach((doc) => {
    documents.delete(doc.key);
    doc.model.dispose();
  });
  if (removed.includes(activeDocument)) {
    activeDocument = documents.values().next().value || null;
    if (activeDocument) {
      editor.setModel(activeDocument.model);
      byId('language-name').textContent = languageLabel(activeDocument.language);
      byId('breadcrumb').textContent = activeDocument.name;
    } else {
      editor.setModel(null);
      byId('workspace-main').classList.remove('has-document');
      byId('welcome').hidden = false;
      byId('language-name').textContent = 'Texte brut';
      byId('breadcrumb').textContent = 'Bienvenue › NEX CODE';
    }
    refreshOutline();
  }
  renderTabs();
  refreshProblems();
  queuePreviewUpdate();
}

async function moveEntryTo(entry, destinationPath) {
  if (!entry || !requireElectron()) return;
  try {
    const result = await window.nexFiles.moveEntry({
      path: entry.path,
      workspacePath,
      destinationPath
    });
    if (result.unchanged) return;
    updateOpenDocumentsAfterRename(result);
    expandedFolders.add(destinationPath);
    const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
    refreshTree(workspace.entries);
    setStatus('Élément déplacé');
    showMessage(`${result.name} déplacé.`);
  } catch (error) {
    showMessage(`Impossible de déplacer : ${error.message}`, true);
  }
}

async function deleteSelectedEntry() {
  const entry = selectedTreeEntry;
  byId('tree-context-menu').hidden = true;
  if (!entry || !requireElectron()) return;
  const hasDirtyDocuments = Array.from(documents.values())
    .some((doc) => doc.dirty && doc.path && pathIsWithin(doc.path, entry.path));
  const warning = hasDirtyDocuments
    ? `Des fichiers ouverts contiennent des modifications non enregistrées. Supprimer définitivement « ${entry.name} » et perdre ces modifications ?`
    : `Supprimer définitivement « ${entry.name} » ?`;
  if (!window.confirm(warning)) return;
  try {
    await window.nexFiles.deleteEntry({ path: entry.path, workspacePath });
    removeOpenDocumentsInPath(entry.path);
    expandedFolders.forEach((folderPath) => {
      if (pathIsWithin(folderPath, entry.path)) expandedFolders.delete(folderPath);
    });
    selectTreeEntry(null);
    const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
    refreshTree(workspace.entries);
    setStatus('Élément supprimé');
    showMessage(`${entry.name} supprimé.`);
  } catch (error) {
    showMessage(`Impossible de supprimer : ${error.message}`, true);
  }
}

async function clearSelectedFolderContents() {
  const folder = selectedTreeEntry;
  const targetWorkspace = workspacePath;
  if (!folder || !folder.isDirectory || !targetWorkspace ||
      !pathIsWithin(folder.path, targetWorkspace) || !requireElectron()) return;

  const hasDirtyDocuments = Array.from(documents.values())
    .some((doc) => doc.dirty && doc.path && pathIsWithin(doc.path, folder.path));
  const warning = `Supprimer définitivement tout le contenu de « ${folder.name} » ? ` +
    `Ses fichiers et sous-dossiers seront supprimés, mais le dossier sera conservé.` +
    (hasDirtyDocuments ? ' Les modifications non enregistrées des fichiers ouverts seront perdues.' : '');
  if (!window.confirm(warning)) return;

  byId('clear-folder').disabled = true;
  let result;
  try {
    result = await window.nexFiles.clearFolder({
      workspacePath: targetWorkspace,
      folderPath: folder.path
    });
  } catch (error) {
    if (workspacePath?.toLowerCase() === targetWorkspace.toLowerCase()) {
      try {
        const workspace = await window.nexFiles.refreshWorkspace(targetWorkspace);
        refreshTree(workspace.entries);
      } catch (refreshError) {
        showMessage(`La suppression a échoué (${error.message}) et l’Explorateur n’a pas pu être actualisé (${refreshError.message}).`, true);
        updateTreeSelection();
        return;
      }
    }
    showMessage(`Impossible de terminer la suppression : ${error.message}. Actualisez l’Explorateur pour vérifier le contenu restant.`, true);
    updateTreeSelection();
    return;
  }

  removeOpenDocumentsInPath(folder.path);
  if (workspacePath?.toLowerCase() === targetWorkspace.toLowerCase()) {
    expandedFolders.forEach((expandedPath) => {
      if (expandedPath.toLowerCase() !== folder.path.toLowerCase() &&
          pathIsWithin(expandedPath, folder.path)) expandedFolders.delete(expandedPath);
    });
    expandedFolders.add(folder.path);
    try {
      const workspace = await window.nexFiles.refreshWorkspace(targetWorkspace);
      refreshTree(workspace.entries);
    } catch (error) {
      showMessage(`Le contenu a été supprimé, mais l’Explorateur n’a pas pu être actualisé : ${error.message}`, true);
      updateTreeSelection();
      return;
    }
  }

  setStatus('Dossier vidé');
  showMessage(result.deletedCount
    ? `${result.deletedCount} élément(s) supprimé(s) dans « ${folder.name} ».`
    : `Le dossier « ${folder.name} » est déjà vide.`);
  updateTreeSelection();
}

async function renameSelectedEntry() {
  if (!selectedTreeEntry || !requireElectron()) return;
  try {
    const result = await window.nexFiles.renameEntry({
      path: selectedTreeEntry.path,
      newName: byId('rename-input').value
    });
    byId('rename-dialog').close();
    if (result.unchanged) {
      showMessage('Le nom est inchangé.');
      return;
    }
    updateOpenDocumentsAfterRename(result);
    const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
    refreshTree(workspace.entries);
    setStatus('Élément renommé');
    showMessage(`${result.name} renommé.`);
  } catch (error) {
    showMessage(`Impossible de renommer : ${error.message}`, true);
    byId('rename-input').focus();
    byId('rename-input').select();
  }
}

function populateSettingsForm(value = settings) {
  byId('settings-theme').value = value.theme;
  byId('settings-font-size').value = String(value.fontSize);
  byId('settings-font-size-value').value = `${value.fontSize} px`;
  byId('settings-shell').value = value.terminalShell;
}

function applySettings(nextSettings) {
  settings = { ...nextSettings };
  monaco.editor.setTheme(settings.theme);
  editor.updateOptions({
    fontSize: settings.fontSize,
    minimap: { enabled: false }
  });
  byId('settings-font-size-value').value = `${settings.fontSize} px`;
  try {
    localStorage.setItem('nex-code-settings', JSON.stringify(settings));
  } catch (error) {
    console.error('Impossible d’enregistrer les paramètres.', error);
    showMessage('Les paramètres sont actifs, mais n’ont pas pu être enregistrés.', true);
  }
}

function openSettings() {
  populateSettingsForm();
  byId('settings-dialog').showModal();
}

function populateShortcutsForm(value = shortcuts) {
  byId('shortcuts-enabled').checked = value.enabled;
  shortcutNames.forEach((name) => {
    byId(shortcutFieldIds[name]).value = value[name].toUpperCase();
  });
}

function applyShortcuts(nextShortcuts) {
  shortcuts = { ...nextShortcuts };
  try {
    localStorage.setItem('nex-code-shortcuts', JSON.stringify(shortcuts));
    return true;
  } catch (error) {
    console.error('Impossible d’enregistrer les raccourcis.', error);
    showMessage('Les raccourcis sont actifs, mais n’ont pas pu être enregistrés.', true);
    return false;
  }
}

function openShortcuts() {
  populateShortcutsForm();
  byId('shortcuts-dialog').showModal();
}

function updateGitHubConnectButton() {
  const input = byId('github-client-id');
  const button = byId('github-connect');
  button.disabled = !savedGitHubClientId || input.value.trim() !== savedGitHubClientId ||
    !byId('github-authorization').hidden;
}

function showGitHubConnected(account) {
  byId('github-connected').hidden = false;
  byId('github-account-login').textContent = account.login;
  byId('github-connect').hidden = true;
  byId('github-authorization').hidden = true;
  byId('github-connection-status').textContent = 'Votre compte GitHub est connecté à NEX CODE.';
  githubVerificationUrl = null;
}

function showGitHubDisconnected(message) {
  byId('github-connected').hidden = true;
  byId('github-connect').hidden = false;
  byId('github-authorization').hidden = true;
  byId('github-connection-status').textContent = message;
  githubVerificationUrl = null;
  updateGitHubConnectButton();
}

async function openGitHubDialog() {
  if (!requireElectron()) return;
  setActivityMenuOpen(false);
  const dialog = byId('github-dialog');
  byId('github-authorization').hidden = true;
  byId('github-connected').hidden = true;
  byId('github-connect').hidden = false;
  savedGitHubClientId = '';
  byId('github-client-id').value = '';
  byId('github-connect').disabled = true;
  byId('github-connection-status').textContent = 'Vérification de la connexion…';
  dialog.showModal();

  try {
    const configuration = await window.nexFiles.getGitHubClientId();
    savedGitHubClientId = configuration.clientId || '';
    byId('github-client-id').value = savedGitHubClientId;
    updateGitHubConnectButton();
    const status = await window.nexFiles.getGitHubAuthStatus();
    if (!dialog.open) return;
    if (status.connected) {
      showGitHubConnected(status.account);
    } else {
      byId('github-connection-status').textContent = savedGitHubClientId
        ? 'Aucun compte GitHub n’est connecté.'
        : 'Configurez votre identifiant client OAuth pour commencer.';
    }
  } catch (error) {
    byId('github-connection-status').textContent = `Impossible de vérifier le compte : ${error.message}`;
    showMessage(`Impossible de vérifier la connexion GitHub : ${error.message}`, true);
  }
}

async function saveGitHubClientId() {
  if (!byId('github-authorization').hidden) {
    showMessage('Annulez la connexion en cours avant de modifier l’identifiant OAuth.', true);
    return;
  }
  try {
    const configuration = await window.nexFiles.saveGitHubClientId(byId('github-client-id').value);
    savedGitHubClientId = configuration.clientId;
    byId('github-client-id').value = savedGitHubClientId;
    updateGitHubConnectButton();
    const status = await window.nexFiles.getGitHubAuthStatus();
    if (status.connected) {
      showGitHubConnected(status.account);
    } else {
      byId('github-connection-status').textContent = 'Identifiant OAuth enregistré. Vous pouvez maintenant vous connecter.';
    }
    showMessage('Identifiant client GitHub enregistré.');
  } catch (error) {
    byId('github-connection-status').textContent = `Impossible d’enregistrer l’identifiant : ${error.message}`;
    showMessage(`Impossible d’enregistrer l’identifiant GitHub : ${error.message}`, true);
  }
}

function stopGitHubPolling() {
  clearTimeout(githubPollTimer);
  githubPollTimer = null;
}

function scheduleGitHubPoll(generation, interval) {
  stopGitHubPolling();
  githubPollTimer = setTimeout(() => pollGitHubAuthorization(generation), Math.max(1, interval) * 1000);
}

async function pollGitHubAuthorization(generation) {
  if (generation !== githubAuthGeneration || !byId('github-dialog').open) return;
  try {
    const result = await window.nexFiles.pollGitHubAuth();
    if (generation !== githubAuthGeneration || !byId('github-dialog').open) return;
    if (result.status === 'pending') {
      byId('github-poll-status').textContent = 'En attente de la validation dans GitHub…';
      scheduleGitHubPoll(generation, result.interval || 5);
      return;
    }
    stopGitHubPolling();
    if (result.status === 'connected') {
      githubAuthGeneration += 1;
      showGitHubConnected(result.account);
      showMessage(`Compte GitHub ${result.account.login} connecté.`);
      return;
    }
    githubAuthGeneration += 1;
    const message = result.status === 'expired'
      ? 'Le code a expiré. Relancez la connexion pour en obtenir un nouveau.'
      : result.status === 'cancelled'
        ? 'Connexion annulée.'
        : 'La connexion a été refusée dans GitHub.';
    showGitHubDisconnected(message);
  } catch (error) {
    stopGitHubPolling();
    githubAuthGeneration += 1;
    byId('github-poll-status').textContent = `La vérification a échoué : ${error.message}`;
    showMessage(`La connexion GitHub a échoué : ${error.message}`, true);
  }
}

async function beginGitHubConnection() {
  if (!savedGitHubClientId || byId('github-client-id').value.trim() !== savedGitHubClientId) {
    byId('github-connection-status').textContent = 'Enregistrez d’abord l’identifiant client OAuth.';
    updateGitHubConnectButton();
    return;
  }
  byId('github-connect').disabled = true;
  byId('github-connection-status').textContent = 'Préparation de la connexion sécurisée…';
  try {
    const flow = await window.nexFiles.beginGitHubAuth();
    if (!byId('github-dialog').open) {
      await window.nexFiles.cancelGitHubAuth();
      return;
    }
    githubVerificationUrl = flow.verificationUrl;
    byId('github-user-code').textContent = flow.userCode;
    byId('github-poll-status').textContent = 'En attente de la validation dans GitHub…';
    byId('github-authorization').hidden = false;
    byId('github-connect').hidden = true;
    byId('github-connection-status').textContent = `Le code expire dans environ ${Math.ceil(flow.expiresIn / 60)} minutes.`;
    githubAuthGeneration += 1;
    scheduleGitHubPoll(githubAuthGeneration, flow.interval);
  } catch (error) {
    byId('github-connection-status').textContent = `Impossible de démarrer la connexion : ${error.message}`;
    showMessage(`Impossible de démarrer la connexion GitHub : ${error.message}`, true);
    updateGitHubConnectButton();
  }
}

async function openGitHubVerification() {
  if (!githubVerificationUrl) return;
  try {
    await window.nexFiles.openExternal(githubVerificationUrl);
  } catch (error) {
    showMessage(`Impossible d’ouvrir GitHub : ${error.message}`, true);
  }
}

async function cancelGitHubConnection() {
  stopGitHubPolling();
  githubAuthGeneration += 1;
  try {
    await window.nexFiles.cancelGitHubAuth();
    showGitHubDisconnected('Connexion annulée.');
  } catch (error) {
    showMessage(`Impossible d’annuler la connexion GitHub : ${error.message}`, true);
  }
}

async function disconnectGitHubAccount() {
  if (!window.confirm('Supprimer la connexion GitHub enregistrée sur cet ordinateur ?')) return;
  try {
    await window.nexFiles.disconnectGitHub();
    showGitHubDisconnected('Connexion supprimée de cet ordinateur. Pour révoquer l’autorisation, retirez aussi l’application dans les paramètres GitHub.');
    showMessage('Connexion GitHub supprimée de cet ordinateur.');
  } catch (error) {
    showMessage(`Impossible de déconnecter GitHub : ${error.message}`, true);
  }
}

function formatArchiveDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function formatArchiveSize(byteSize) {
  if (!Number.isFinite(byteSize) || byteSize < 0) return 'Taille inconnue';
  if (byteSize < 1024) return `${byteSize} o`;
  return `${(byteSize / 1024).toFixed(1)} Ko`;
}

async function openArchives() {
  if (!requireElectron()) return;
  setActivityMenuOpen(false);
  const dialog = byId('archives-dialog');
  const list = byId('archive-list');
  const summary = byId('archive-summary');
  list.replaceChildren();
  summary.textContent = 'Chargement des archives…';
  dialog.showModal();

  try {
    const entries = await window.nexFiles.listArchives();
    if (!Array.isArray(entries)) throw new Error('La liste des archives reçue est invalide.');
    summary.textContent = entries.length
      ? `${entries.length} version${entries.length > 1 ? 's' : ''} enregistrée${entries.length > 1 ? 's' : ''}.`
      : 'Aucune version archivée pour le moment.';
    entries.forEach((entry) => {
      const row = document.createElement('article');
      row.className = 'archive-row';
      row.setAttribute('role', 'listitem');

      const information = document.createElement('div');
      information.className = 'archive-entry-info';
      const title = document.createElement('strong');
      title.textContent = `${entry.fileName} · v${entry.version}`;
      const metadata = document.createElement('span');
      metadata.textContent = `${entry.projectName} · ${formatArchiveDate(entry.savedAt)} · ${formatArchiveSize(entry.byteSize)}`;
      information.append(title, metadata);

      const detailsButton = document.createElement('button');
      detailsButton.type = 'button';
      detailsButton.className = 'secondary-button archive-details-button';
      detailsButton.dataset.archiveDetails = entry.id;
      detailsButton.textContent = 'Détails';
      row.append(information, detailsButton);
      list.append(row);
    });
  } catch (error) {
    summary.textContent = `Impossible de charger les archives : ${error.message}`;
    showMessage(`Impossible de charger les archives : ${error.message}`, true);
  }
}

let archiveDiffEditor = null;
let returnToArchives = false;

async function openArchiveDetails(id) {
  const archivesDialog = byId('archives-dialog');
  const detailsDialog = byId('archive-details-dialog');
  const detailsSummary = byId('archive-details-summary');
  const diffHint = byId('archive-diff-hint');
  archivesDialog.close();
  returnToArchives = true;
  detailsDialog.showModal();
  detailsSummary.textContent = 'Chargement de cette version…';
  diffHint.textContent = '';

  try {
    const details = await window.nexFiles.getArchiveDetails(id);
    if (!details || !details.entry || typeof details.content !== 'string' ||
        typeof details.previousContent !== 'string') {
      throw new Error('Les détails de cette archive sont invalides.');
    }

    detailsSummary.textContent = `${details.entry.fileName} · version ${details.entry.version} · ${formatArchiveDate(details.entry.savedAt)}`;
    diffHint.textContent = details.hasPrevious
      ? 'Comparaison avec la version précédente. Les ajouts apparaissent en vert et les suppressions en rouge.'
      : 'Première version archivée : comparaison avec un fichier vide.';

    if (!archiveDiffEditor) {
      archiveDiffEditor = monaco.editor.createDiffEditor(byId('archive-diff-editor'), {
        theme: settings.theme,
        automaticLayout: true,
        readOnly: true,
        renderSideBySide: true,
        ignoreTrimWhitespace: false,
        wordWrap: 'on',
        minimap: { enabled: false }
      });
    }
    const oldModels = archiveDiffEditor.getModel();
    archiveDiffEditor.setModel(null);
    if (oldModels) {
      oldModels.original.dispose();
      oldModels.modified.dispose();
    }
    const language = languageForFile(details.entry.fileName);
    archiveDiffEditor.setModel({
      original: monaco.editor.createModel(details.previousContent, language),
      modified: monaco.editor.createModel(details.content, language)
    });
    archiveDiffEditor.layout();
  } catch (error) {
    detailsSummary.textContent = `Impossible de charger les détails : ${error.message}`;
    showMessage(`Impossible de charger les détails de l’archive : ${error.message}`, true);
  }
}

function closeProjectSearch() {
  const dialog = byId('project-search-dialog');
  if (dialog.open) dialog.close();
}

function openProjectSearch() {
  const dialog = byId('project-search-dialog');
  if (!dialog.open) dialog.showModal();
  if (!workspacePath) {
    byId('project-search-summary').textContent = 'Ouvrez un dossier pour rechercher dans son contenu.';
    byId('project-search-results').replaceChildren();
  } else if (byId('project-search-input').value.trim()) {
    searchProject();
  } else {
    byId('project-search-summary').textContent = 'Saisissez un texte pour lancer la recherche.';
  }
  byId('project-search-input').focus();
}

function addUnsavedSearchResults(response, query) {
  const dirtyDocuments = Array.from(documents.values()).filter((doc) =>
    doc.dirty && doc.path && workspacePath && pathIsWithin(doc.path, workspacePath)
  );
  const dirtyPaths = new Set(dirtyDocuments.map((doc) => doc.path.toLowerCase()));
  const results = response.results.filter((result) => !dirtyPaths.has(result.path.toLowerCase()));
  let truncated = response.truncated;
  for (const doc of dirtyDocuments) {
    const lines = doc.model.getLinesContent();
    const relativePath = doc.path.slice(workspacePath.length).replace(/^[\\/]+/, '') || doc.name;
    lines.forEach((line, index) => {
      if (!line.toLowerCase().includes(query.toLowerCase()) || results.length >= 500) return;
      results.push({
        path: doc.path,
        relativePath,
        name: doc.name,
        line: index + 1,
        preview: line.trim().slice(0, 240)
      });
    });
    if (results.length >= 500) truncated = true;
  }
  return { ...response, results, truncated };
}

function renderProjectSearchResults(response, query) {
  const results = addUnsavedSearchResults(response, query);
  const list = byId('project-search-results');
  const summary = byId('project-search-summary');
  list.replaceChildren();
  const parts = [`${results.results.length} résultat${results.results.length === 1 ? '' : 's'}`];
  if (results.skippedFiles) parts.push(`${results.skippedFiles} fichier(s) volumineux ou binaire(s) ignoré(s)`);
  if (results.truncated) parts.push('affichage limité');
  summary.textContent = parts.join(' · ');
  if (!results.results.length) {
    const empty = document.createElement('p');
    empty.className = 'project-search-empty';
    empty.textContent = 'Aucun résultat.';
    list.append(empty);
    return;
  }
  results.results.forEach((result) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-search-result';
    button.dataset.path = result.path;
    button.dataset.line = String(result.line);
    button.setAttribute('role', 'listitem');
    const location = document.createElement('span');
    location.className = 'project-search-location';
    location.textContent = `${result.relativePath} · ligne ${result.line}`;
    const preview = document.createElement('span');
    preview.className = 'project-search-preview';
    preview.textContent = result.preview || '(ligne vide)';
    button.append(location, preview);
    list.append(button);
  });
}

async function searchProject() {
  const query = byId('project-search-input').value.trim();
  const requestId = ++projectSearchRequestId;
  const list = byId('project-search-results');
  const summary = byId('project-search-summary');
  clearTimeout(projectSearchTimer);
  list.replaceChildren();
  if (!workspacePath) {
    summary.textContent = 'Ouvrez un dossier pour rechercher dans son contenu.';
    return;
  }
  if (!query) {
    summary.textContent = 'Saisissez un texte pour lancer la recherche.';
    return;
  }
  summary.textContent = 'Recherche en cours…';
  try {
    const response = await window.nexFiles.searchWorkspace({ workspacePath, query });
    if (requestId !== projectSearchRequestId || !byId('project-search-dialog').open) return;
    renderProjectSearchResults(response, query);
  } catch (error) {
    if (requestId !== projectSearchRequestId || !byId('project-search-dialog').open) return;
    summary.textContent = 'La recherche a échoué.';
    showMessage(`Impossible de rechercher dans le projet : ${error.message}`, true);
  }
}

function setActivityMenuOpen(isOpen) {
  byId('activity-menu').hidden = !isOpen;
  byId('activity-menu-button').setAttribute('aria-expanded', String(isOpen));
}

function appendTerminalLine(text, className = '') {
  if (!text) return;
  const line = document.createElement('pre');
  line.className = `terminal-line ${className}`.trim();
  line.textContent = text;
  const log = byId('terminal-log');
  log.append(line);
  while (log.childElementCount > 300) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;
}

async function startTerminal() {
  if (!requireElectron() || terminalStarted || terminalStartPromise) return;
  terminalStartPromise = window.nexFiles.startTerminal({
    workspacePath,
    shell: settings.terminalShell
  });
  try {
    const terminal = await terminalStartPromise;
    terminalStarted = true;
    activeTerminalShell = terminal.shell;
    activeTerminalSession = terminal.sessionId;
    activeTerminalCwd = terminal.cwd;
    byId('terminal-form').querySelector('label').textContent = terminal.shell === 'cmd' ? '>' : 'PS';
    byId('terminal-input').placeholder = terminal.shell === 'cmd'
      ? 'Saisir une commande…'
      : 'Saisir une commande PowerShell…';
    appendTerminalLine(`${terminal.shell === 'cmd' ? 'Invite de commandes' : 'PowerShell'} démarré dans ${terminal.cwd}`);
    byId('terminal-input').focus();
  } catch (error) {
    showMessage(`Impossible de démarrer le terminal : ${error.message}`, true);
    appendTerminalLine(error.message, 'terminal-error');
  } finally {
    terminalStartPromise = null;
  }
}

function selectPanelView(view) {
  byId('panel').classList.remove('collapsed');
  byId('workspace-main').classList.remove('panel-hidden');
  document.querySelectorAll('.panel-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.panel === view);
  });
  byId('output-view').hidden = view !== 'output';
  byId('terminal-view').hidden = view !== 'terminal';
  byId('problems-view').hidden = view !== 'problems';
  if (view === 'problems') refreshProblems();
  requestAnimationFrame(() => editor.layout());
  if (view === 'terminal') startTerminal();
}

function togglePanel() {
  if (byId('panel').classList.contains('collapsed')) {
    selectPanelView('terminal');
  } else {
    byId('panel').classList.add('collapsed');
    byId('workspace-main').classList.add('panel-hidden');
    requestAnimationFrame(() => editor.layout());
  }
}

byId('open-file').addEventListener('click', openFile);
byId('welcome-open-file').addEventListener('click', openFile);
byId('open-folder').addEventListener('click', openFolder);
byId('welcome-open-folder').addEventListener('click', openFolder);
byId('clear-folder').addEventListener('click', clearSelectedFolderContents);
byId('new-file').addEventListener('click', () => beginCreateFile());
byId('welcome-new-file').addEventListener('click', () => beginCreateFile());
byId('save-file').addEventListener('click', () => saveDocument());

byId('problems-list').addEventListener('click', (event) => {
  const item = event.target.closest('.problem-item');
  if (!item) return;
  const doc = documents.get(item.dataset.key);
  if (!doc) return;
  openDocument({ path: doc.path, name: doc.name, content: doc.model.getValue() });
  const position = {
    lineNumber: Number(item.dataset.line),
    column: Number(item.dataset.column)
  };
  editor.revealPositionInCenter(position);
  editor.setPosition(position);
  editor.focus();
});

byId('tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (!tab) return;
  const doc = documents.get(tab.dataset.key);
  if (!doc) return;
  if (event.target.closest('.tab-close')) {
    closeDocument(doc);
  } else {
    openDocument({ path: doc.path, name: doc.name, content: doc.model.getValue() });
  }
});

fileTree.addEventListener('click', async (event) => {
  const row = event.target.closest('.tree-row');
  if (!row) return;
  selectTreeEntry({
    path: row.dataset.path,
    name: row.dataset.name,
    isDirectory: row.dataset.directory === 'true'
  });
  if (event.target.closest('.tree-action')) {
    beginRename(selectedTreeEntry);
    return;
  }
  if (selectedTreeEntry.isDirectory) {
    expandedFolders.has(selectedTreeEntry.path)
      ? expandedFolders.delete(selectedTreeEntry.path)
      : expandedFolders.add(selectedTreeEntry.path);
    try {
      const workspace = await window.nexFiles.refreshWorkspace(workspacePath);
      refreshTree(workspace.entries);
    } catch (error) {
      showMessage(`Impossible d’afficher le dossier : ${error.message}`, true);
    }
    return;
  }
  try {
    const file = await window.nexFiles.readFile(selectedTreeEntry.path);
    openDocument(file);
  } catch (error) {
    showMessage(`Impossible d’ouvrir le fichier : ${error.message}`, true);
  }
});

fileTree.addEventListener('keydown', (event) => {
  const row = event.target.closest('.tree-row');
  if (row && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    row.click();
  }
});

fileTree.addEventListener('dragstart', (event) => {
  const row = event.target.closest('.tree-row');
  if (!row || !event.dataTransfer) return;
  event.dataTransfer.setData('text/plain', row.dataset.path);
  event.dataTransfer.effectAllowed = 'move';
});

fileTree.addEventListener('dragover', (event) => {
  const row = event.target.closest('.tree-row');
  if (!row || row.dataset.directory !== 'true') return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  row.classList.add('drag-over');
});

fileTree.addEventListener('dragleave', (event) => {
  const row = event.target.closest('.tree-row');
  if (row && !row.contains(event.relatedTarget)) row.classList.remove('drag-over');
});

fileTree.addEventListener('drop', (event) => {
  const row = event.target.closest('.tree-row');
  if (!row || row.dataset.directory !== 'true') return;
  event.preventDefault();
  row.classList.remove('drag-over');
  const sourcePath = event.dataTransfer.getData('text/plain');
  if (sourcePath) {
    moveEntryTo({
      path: sourcePath,
      name: sourcePath.split(/[\\/]/).pop(),
      isDirectory: false
    }, row.dataset.path);
  }
});

fileTree.addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.tree-row');
  if (!row) return;
  event.preventDefault();
  selectTreeEntry({
    path: row.dataset.path,
    name: row.dataset.name,
    isDirectory: row.dataset.directory === 'true'
  });
  byId('context-new-folder').hidden = !selectedTreeEntry.isDirectory;
  byId('context-new-file').hidden = false;
  byId('context-import-files').hidden = !workspacePath;
  byId('context-import-folder').hidden = !workspacePath;
  byId('context-rename').hidden = pathIsWithin(workspacePath || '', selectedTreeEntry.path) &&
    selectedTreeEntry.path.toLowerCase() === workspacePath?.toLowerCase();
  byId('context-delete').hidden = byId('context-rename').hidden;
  setContextMenuPosition(event);
});

byId('workspace-heading').addEventListener('contextmenu', (event) => {
  if (!workspacePath) return;
  event.preventDefault();
  selectTreeEntry({
    path: workspacePath,
    name: byId('workspace-name').textContent,
    isDirectory: true
  });
  byId('context-new-folder').hidden = false;
  byId('context-new-file').hidden = false;
  byId('context-import-files').hidden = false;
  byId('context-import-folder').hidden = false;
  byId('context-rename').hidden = true;
  byId('context-delete').hidden = true;
  setContextMenuPosition(event);
});

byId('workspace-heading').addEventListener('click', (event) => {
  if (!workspacePath || event.target.closest('#workspace-toggle')) return;
  selectTreeEntry({
    path: workspacePath,
    name: byId('workspace-name').textContent,
    isDirectory: true
  });
});

byId('workspace-heading').addEventListener('dragover', (event) => {
  if (!workspacePath) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  byId('workspace-heading').classList.add('drag-over');
});
byId('workspace-heading').addEventListener('dragleave', (event) => {
  if (!byId('workspace-heading').contains(event.relatedTarget)) {
    byId('workspace-heading').classList.remove('drag-over');
  }
});
byId('workspace-heading').addEventListener('drop', (event) => {
  if (!workspacePath) return;
  event.preventDefault();
  byId('workspace-heading').classList.remove('drag-over');
  const sourcePath = event.dataTransfer.getData('text/plain');
  if (sourcePath) {
    moveEntryTo({
      path: sourcePath,
      name: sourcePath.split(/[\\/]/).pop(),
      isDirectory: false
    }, workspacePath);
  }
});

byId('context-rename').addEventListener('click', () => beginRename());
byId('context-new-folder').addEventListener('click', () => beginCreateFolder(selectedTreeEntry?.path));
byId('context-new-file').addEventListener('click', () => {
  const entry = selectedTreeEntry;
  byId('tree-context-menu').hidden = true;
  beginCreateFile(entry);
});
byId('context-import-files').addEventListener('click', () => {
  byId('tree-context-menu').hidden = true;
  importIntoSelected('files');
});
byId('context-import-folder').addEventListener('click', () => {
  byId('tree-context-menu').hidden = true;
  importIntoSelected('folder');
});
byId('context-delete').addEventListener('click', deleteSelectedEntry);
byId('new-folder').addEventListener('click', () => beginCreateFolder());
byId('workspace-toggle').addEventListener('click', () => {
  workspaceExpanded = !workspaceExpanded;
  updateWorkspaceVisibility();
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('#tree-context-menu')) byId('tree-context-menu').hidden = true;
  if (!event.target.closest('#activity-menu') && !event.target.closest('#activity-menu-button')) {
    setActivityMenuOpen(false);
  }
});

byId('rename-form').addEventListener('submit', (event) => {
  event.preventDefault();
  renameSelectedEntry();
});
byId('rename-cancel').addEventListener('click', () => byId('rename-dialog').close());
byId('rename-close').addEventListener('click', () => byId('rename-dialog').close());
byId('folder-form').addEventListener('submit', (event) => {
  event.preventDefault();
  createFolder();
});
byId('folder-cancel').addEventListener('click', () => byId('folder-dialog').close());
byId('folder-close').addEventListener('click', () => byId('folder-dialog').close());
byId('file-form').addEventListener('submit', (event) => {
  event.preventDefault();
  createFile(byId('file-name').value);
});
byId('file-cancel').addEventListener('click', () => byId('file-dialog').close());
byId('file-close').addEventListener('click', () => byId('file-dialog').close());

byId('outline-toggle').addEventListener('click', () => {
  const toggle = byId('outline-toggle');
  const isExpanded = toggle.getAttribute('aria-expanded') === 'true';
  toggle.setAttribute('aria-expanded', String(!isExpanded));
  byId('outline-panel').hidden = isExpanded;
  if (!isExpanded) refreshOutline();
});

byId('outline-list').addEventListener('click', (event) => {
  const item = event.target.closest('.outline-item');
  if (!item || !activeDocument) return;
  const lineNumber = Number(item.dataset.line);
  editor.revealLineInCenter(lineNumber);
  editor.setPosition({ lineNumber, column: 1 });
  editor.focus();
});

byId('activity-search').addEventListener('click', () => {
  if (activeDocument) editor.getAction('actions.find').run();
  else showMessage('Ouvrez un fichier pour lancer une recherche.');
});
byId('activity-project-search').addEventListener('click', openProjectSearch);
byId('project-search-close').addEventListener('click', closeProjectSearch);
byId('project-search-cancel').addEventListener('click', closeProjectSearch);
byId('project-search-dialog').addEventListener('close', () => {
  projectSearchRequestId += 1;
  clearTimeout(projectSearchTimer);
});
byId('project-search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  searchProject();
});
byId('project-search-input').addEventListener('input', () => {
  clearTimeout(projectSearchTimer);
  projectSearchTimer = setTimeout(searchProject, 250);
});
byId('project-search-results').addEventListener('click', async (event) => {
  const result = event.target.closest('.project-search-result');
  if (!result) return;
  try {
    const file = await window.nexFiles.readFile(result.dataset.path);
    const lineNumber = Number(result.dataset.line);
    closeProjectSearch();
    openDocument(file);
    const safeLineNumber = Math.max(1, Math.min(lineNumber, activeDocument.model.getLineCount()));
    editor.revealLineInCenter(safeLineNumber);
    editor.setPosition({ lineNumber: safeLineNumber, column: 1 });
    editor.focus();
  } catch (error) {
    showMessage(`Impossible d’ouvrir le résultat : ${error.message}`, true);
  }
});
byId('activity-menu-button').addEventListener('click', () => {
  setActivityMenuOpen(byId('activity-menu').hidden);
});
byId('menu-settings').addEventListener('click', () => {
  setActivityMenuOpen(false);
  openSettings();
});
byId('menu-archives').addEventListener('click', openArchives);
byId('menu-github').addEventListener('click', openGitHubDialog);
byId('menu-preview').addEventListener('click', () => {
  setActivityMenuOpen(false);
  setPreviewActive(!previewActive);
});
byId('menu-shortcuts').addEventListener('click', () => {
  setActivityMenuOpen(false);
  openShortcuts();
});
byId('github-client-id').addEventListener('input', updateGitHubConnectButton);
byId('github-client-save').addEventListener('click', saveGitHubClientId);
byId('github-connect').addEventListener('click', beginGitHubConnection);
byId('github-open-verification').addEventListener('click', openGitHubVerification);
byId('github-auth-cancel').addEventListener('click', cancelGitHubConnection);
byId('github-disconnect').addEventListener('click', disconnectGitHubAccount);
['github-close', 'github-done'].forEach((id) => {
  byId(id).addEventListener('click', () => byId('github-dialog').close());
});
byId('github-dialog').addEventListener('close', () => {
  if (byId('github-authorization').hidden) return;
  stopGitHubPolling();
  githubAuthGeneration += 1;
  byId('github-authorization').hidden = true;
  window.nexFiles.cancelGitHubAuth().catch((error) => {
    showMessage(`Impossible d’annuler la connexion GitHub : ${error.message}`, true);
  });
});
byId('archive-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-archive-details]');
  if (button) openArchiveDetails(button.dataset.archiveDetails);
});
['archives-close', 'archives-done'].forEach((id) => {
  byId(id).addEventListener('click', () => byId('archives-dialog').close());
});
['archive-details-close', 'archive-details-done'].forEach((id) => {
  byId(id).addEventListener('click', () => byId('archive-details-dialog').close());
});
byId('archive-details-dialog').addEventListener('close', () => {
  if (archiveDiffEditor) {
    const models = archiveDiffEditor.getModel();
    archiveDiffEditor.setModel(null);
    if (models) {
      models.original.dispose();
      models.modified.dispose();
    }
  }
  if (returnToArchives) {
    returnToArchives = false;
    openArchives();
  }
});
document.querySelectorAll('.preview-device').forEach((button) => {
  button.addEventListener('click', () => setPreviewSize(button.dataset.previewSize));
});

const previewSplitter = byId('preview-splitter');
previewSplitter.addEventListener('pointerdown', (event) => {
  if (!previewActive) return;
  event.preventDefault();
  previewSplitter.setPointerCapture(event.pointerId);
  document.body.classList.add('resizing-preview');
});
previewSplitter.addEventListener('pointermove', (event) => {
  if (previewSplitter.hasPointerCapture(event.pointerId)) resizePreview(event.clientX);
});
previewSplitter.addEventListener('pointerup', (event) => {
  if (previewSplitter.hasPointerCapture(event.pointerId)) {
    previewSplitter.releasePointerCapture(event.pointerId);
    document.body.classList.remove('resizing-preview');
  }
});
previewSplitter.addEventListener('pointercancel', () => {
  document.body.classList.remove('resizing-preview');
});
previewSplitter.addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  const delta = event.key === 'ArrowLeft' ? 24 : -24;
  const bounds = byId('editor-split').getBoundingClientRect();
  const width = byId('preview-pane').getBoundingClientRect().width + delta;
  resizePreview(bounds.right - width);
});

byId('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const previousShell = settings.terminalShell;
  applySettings({
    theme: byId('settings-theme').value === 'vs' ? 'vs' : 'vs-dark',
    fontSize: Number(byId('settings-font-size').value),
    terminalShell: byId('settings-shell').value === 'cmd' ? 'cmd' : 'powershell'
  });
  byId('settings-dialog').close();
  if (previousShell !== settings.terminalShell && terminalStarted) {
    try {
      await window.nexFiles.stopTerminal();
      terminalStarted = false;
      await startTerminal();
    } catch (error) {
      showMessage(`Impossible de redémarrer le terminal : ${error.message}`, true);
    }
  }
});

byId('settings-font-size').addEventListener('input', (event) => {
  byId('settings-font-size-value').value = `${event.target.value} px`;
});
byId('settings-reset').addEventListener('click', () => {
  populateSettingsForm(defaultSettings);
  applySettings(defaultSettings);
  showMessage('Paramètres réinitialisés.');
});
byId('settings-close').addEventListener('click', () => byId('settings-dialog').close());
byId('settings-cancel').addEventListener('click', () => byId('settings-dialog').close());
byId('shortcuts-form').addEventListener('keydown', (event) => {
  const field = event.target.closest('[data-shortcut-key]');
  const key = normalizeShortcutKey(event.key);
  if (!field || !key) return;
  event.preventDefault();
  event.stopPropagation();
  const name = field.dataset.shortcutKey;
  const nextShortcuts = Object.fromEntries(shortcutNames.map((shortcutName) => [
    shortcutName,
    shortcutName === name ? key : normalizeShortcutKey(byId(shortcutFieldIds[shortcutName]).value)
  ]));
  if (new Set(Object.values(nextShortcuts)).size !== shortcutNames.length) {
    showMessage('Chaque raccourci doit utiliser une touche différente.', true);
    return;
  }
  field.value = key.toUpperCase();
});
byId('shortcuts-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const nextShortcuts = {
    enabled: byId('shortcuts-enabled').checked
  };
  shortcutNames.forEach((name) => {
    nextShortcuts[name] = normalizeShortcutKey(byId(shortcutFieldIds[name]).value);
  });
  if (Object.values(nextShortcuts).some((value) => value === null) ||
      new Set(shortcutNames.map((name) => nextShortcuts[name])).size !== shortcutNames.length) {
    showMessage('Chaque raccourci doit utiliser une touche différente.', true);
    return;
  }
  const saved = applyShortcuts(nextShortcuts);
  byId('shortcuts-dialog').close();
  if (saved) showMessage('Raccourcis enregistrés.');
});
byId('shortcuts-reset').addEventListener('click', () => populateShortcutsForm(defaultShortcuts));
byId('shortcuts-close').addEventListener('click', () => byId('shortcuts-dialog').close());
byId('shortcuts-cancel').addEventListener('click', () => byId('shortcuts-dialog').close());

byId('toggle-panel').addEventListener('click', () => selectPanelView('terminal'));
byId('close-panel').addEventListener('click', togglePanel);
document.querySelectorAll('.panel-tab').forEach((tab) => {
  tab.addEventListener('click', () => selectPanelView(tab.dataset.panel));
});

byId('terminal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = byId('terminal-input');
  const command = input.value;
  if (!command.trim()) return;
  if (!terminalStarted) {
    await startTerminal();
    if (!terminalStarted) return;
  }
  const prompt = activeTerminalShell === 'cmd'
    ? `${activeTerminalCwd || 'C:\\'}>`
    : `PS ${activeTerminalCwd || '~'}>`;
  appendTerminalLine(`${prompt} ${command}`, 'terminal-command');
  input.value = '';
  try {
    await window.nexFiles.writeTerminal(command);
  } catch (error) {
    appendTerminalLine(error.message, 'terminal-error');
  }
  input.focus();
});

if (window.nexFiles?.onTerminalData) {
  window.nexFiles.onTerminalData((message) => {
    const { channel, data } = message;
    if (activeTerminalSession !== null && message.sessionId !== activeTerminalSession) return;
    if (channel === 'output') appendTerminalLine(data);
    else if (channel === 'error') appendTerminalLine(data, 'terminal-error');
    else if (channel === 'exit') {
      terminalStarted = false;
      activeTerminalShell = null;
      activeTerminalSession = null;
      activeTerminalCwd = null;
      appendTerminalLine(`Terminal fermé (code ${data ?? 'inconnu'}).`);
    }
  });
}

editor.onDidChangeCursorPosition(({ position }) => {
  byId('cursor-position').textContent = `Ln ${position.lineNumber}, Col ${position.column}`;
});

document.addEventListener('keydown', (event) => {
  const modifier = event.ctrlKey || event.metaKey;
  const targetIsInput = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
  const targetIsTextEntry = event.target instanceof HTMLTextAreaElement ||
    (event.target instanceof HTMLInputElement && ['text', 'search', 'url', 'email', 'password', 'number'].includes(event.target.type)) ||
    (event.target instanceof Element && Boolean(event.target.closest('[contenteditable="true"], [role="textbox"], #editor'))) ||
    editor.hasTextFocus();
  const settingsDialog = byId('settings-dialog');
  const shortcutsDialog = byId('shortcuts-dialog');
  const projectSearchDialog = byId('project-search-dialog');
  const otherDialogOpen = [
    'rename-dialog',
    'folder-dialog',
    'file-dialog',
    'archives-dialog',
    'archive-details-dialog',
    'github-dialog'
  ].some((id) => byId(id).open);
  const matchesShortcut = (name) => {
    if (event.key.toLowerCase() !== shortcuts[name]) return false;
    return !/^[a-z0-9]$/.test(shortcuts[name]) || !(event.ctrlKey || event.altKey || event.metaKey);
  };
  if (event.key === 'Escape' && !byId('activity-menu').hidden) {
    setActivityMenuOpen(false);
    return;
  }
  if (shortcuts.enabled && projectSearchDialog.open && !event.repeat && matchesShortcut('searchClose')) {
    const queryIsBeingEdited = event.target === byId('project-search-input') &&
      byId('project-search-input').value.length > 0;
    if (!queryIsBeingEdited) {
      event.preventDefault();
      closeProjectSearch();
      return;
    }
  }
  if (shortcuts.enabled && !targetIsTextEntry && !event.repeat) {
    if (matchesShortcut('settingsClose')) {
      if (settingsDialog.open || shortcutsDialog.open) {
        event.preventDefault();
        if (settingsDialog.open) settingsDialog.close();
        if (shortcutsDialog.open) shortcutsDialog.close();
        return;
      }
    }
    if (!settingsDialog.open && !shortcutsDialog.open && !projectSearchDialog.open && !otherDialogOpen) {
      if (matchesShortcut('searchOpen')) {
        event.preventDefault();
        openProjectSearch();
        return;
      }
      if (matchesShortcut('settingsOpen')) {
        event.preventDefault();
        openSettings();
        return;
      }
      if (matchesShortcut('previewOn')) {
        event.preventDefault();
        setPreviewActive(true);
        return;
      }
      if (matchesShortcut('previewOff')) {
        event.preventDefault();
        setPreviewActive(false);
        return;
      }
    }
  }
  if (settingsDialog.open || shortcutsDialog.open || projectSearchDialog.open || otherDialogOpen) return;
  if (event.key === 'F2' && selectedTreeEntry && !byId('rename-dialog').open) {
    event.preventDefault();
    beginRename();
  } else if (modifier && event.code === 'Backquote') {
    event.preventDefault();
    selectPanelView('terminal');
  } else if (modifier && event.key.toLowerCase() === 's') {
    event.preventDefault();
    saveDocument();
  } else if (modifier && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    openFile();
  } else if (modifier && event.shiftKey && event.key.toLowerCase() === 'e') {
    event.preventDefault();
    openFolder();
  } else if (modifier && event.key.toLowerCase() === 'w' && activeDocument && !targetIsInput) {
    event.preventDefault();
    closeDocument(activeDocument);
  } else if (event.key === 'Escape' && byId('tree-context-menu').hidden === false) {
    byId('tree-context-menu').hidden = true;
  } else if (event.key === 'Escape' && !byId('panel').classList.contains('collapsed')) {
    byId('panel').classList.add('collapsed');
    byId('workspace-main').classList.add('panel-hidden');
    requestAnimationFrame(() => editor.layout());
  }
});
