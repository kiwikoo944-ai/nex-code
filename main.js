const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } = require('electron');
const { spawn } = require('child_process');
const { createHash, randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { gzip, gunzip } = require('zlib');

const openedWorkspaces = new Set();
const openedFiles = new Set();
const terminals = new Map();
const MAX_TREE_ENTRIES = 1000;
const MAX_TREE_DEPTH = 8;
const MAX_SEARCH_RESULTS = 500;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_TOTAL_BYTES = 50 * 1024 * 1024;
const ignoredFolders = new Set(['.git', 'node_modules']);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const ARCHIVE_INDEX_FILE = 'archive-index.json';
const ARCHIVE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GITHUB_CLIENT_ID_FILE = 'github-oauth-client.enc';
const GITHUB_CREDENTIAL_FILE = 'github-oauth-credential.enc';
const GITHUB_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const GITHUB_ACCESS_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const AI_PROVIDERS = {
  openai: {
    name: 'OpenAI',
    model: 'gpt-6.2-sol',
    endpoint: 'https://api.openai.com/v1/responses'
  },
  claude: {
    name: 'Anthropic',
    model: 'claude-sonnet-5-5',
    endpoint: 'https://api.anthropic.com/v1/messages'
  },
  gemini: {
    name: 'Google Gemini',
    model: 'gemini-4-neon',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent'
  }
};
const AI_SYSTEM_INSTRUCTION = 'Tu es un assistant de programmation utile. Réponds en français, sauf si l’utilisateur écrit dans une autre langue. NEX CODE ne joint aucun fichier automatiquement.';
const AI_KEY_FILE = 'ai-provider-keys.enc.json';
const EXTERNAL_LINK_HOSTS = new Set([
  'platform.openai.com',
  'console.anthropic.com',
  'aistudio.google.com',
  'ai.google.dev',
  'github.com'
]);
let terminalInstanceId = 0;
let pendingGitHubDeviceAuth = null;

function normalizePath(filePath) {
  return path.resolve(filePath).toLowerCase();
}

function isInsideDirectory(directory, target) {
  const relativePath = path.relative(directory, target);
  return relativePath === '' || (!path.isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`));
}

function requireWorkspace(workspacePath) {
  const resolvedPath = path.resolve(workspacePath || '');
  if (!openedWorkspaces.has(normalizePath(resolvedPath))) {
    throw new Error('Ce dossier n’a pas été ouvert dans NEX CODE.');
  }
  return resolvedPath;
}

function requireWorkspaceDirectory(workspacePath, directoryPath) {
  const root = requireWorkspace(workspacePath);
  const directory = path.resolve(directoryPath || root);
  if (!isInsideDirectory(root, directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('Choisis un dossier qui se trouve dans le projet.');
  }
  if (!isInsideDirectory(fs.realpathSync(root), fs.realpathSync(directory))) {
    throw new Error('Ce dossier pointe en dehors du projet.');
  }
  return { root, directory };
}

function requireWorkspaceEntry(workspacePath, entryPath) {
  const root = requireWorkspace(workspacePath);
  const entry = path.resolve(entryPath || '');
  if (!isInsideDirectory(root, entry) || !fs.existsSync(entry)) {
    throw new Error('Cet élément ne se trouve pas dans le projet.');
  }
  if (!isInsideDirectory(fs.realpathSync(root), fs.realpathSync(entry))) {
    throw new Error('Cet élément pointe en dehors du projet.');
  }
  return { root, entry };
}

function findWorkspaceRoot(targetPath) {
  const resolvedPath = path.resolve(targetPath);
  return Array.from(openedWorkspaces).find((root) => isInsideDirectory(root, resolvedPath));
}

function remapOpenedFiles(oldPath, newPath) {
  const previousPaths = Array.from(openedFiles)
    .filter((filePath) => isInsideDirectory(normalizePath(oldPath), filePath));
  previousPaths.forEach((filePath) => {
    openedFiles.delete(filePath);
    const relativePath = path.relative(normalizePath(oldPath), filePath);
    openedFiles.add(normalizePath(path.join(newPath, relativePath)));
  });
}

function forgetOpenedFiles(targetPath) {
  Array.from(openedFiles)
    .filter((filePath) => isInsideDirectory(normalizePath(targetPath), filePath))
    .forEach((filePath) => openedFiles.delete(filePath));
}

function validateEntryName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  const reservedName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  if (!name || name.length > 255 || /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
      name === '.' || name === '..' || /[. ]$/.test(name) || reservedName.test(name)) {
    throw new Error('Ce nom de dossier ou fichier n’est pas valide.');
  }
  return name;
}

function readWorkspaceEntries(directory, relativePath = '', depth = 0, count = { value: 0 }) {
  if (depth > MAX_TREE_DEPTH || count.value >= MAX_TREE_ENTRIES) return [];

  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !(entry.isDirectory() && ignoredFolders.has(entry.name)))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' });
    });

  return entries.flatMap((entry) => {
    if (count.value >= MAX_TREE_ENTRIES) return [];
    count.value += 1;
    const childRelativePath = path.join(relativePath, entry.name);
    const childPath = path.join(directory, entry.name);
    const isDirectory = entry.isDirectory();
    return [{
      name: entry.name,
      path: childPath,
      isDirectory,
      children: isDirectory ? readWorkspaceEntries(childPath, childRelativePath, depth + 1, count) : []
    }];
  });
}

function getWorkspace(workspacePath) {
  const resolvedPath = requireWorkspace(workspacePath);
  return {
    path: resolvedPath,
    name: path.basename(resolvedPath),
    entries: readWorkspaceEntries(resolvedPath)
  };
}

function getArchivePaths() {
  const directory = path.join(app.getPath('userData'), 'archives');
  return {
    directory,
    index: path.join(directory, ARCHIVE_INDEX_FILE)
  };
}

function readArchiveEntries() {
  const { index } = getArchivePaths();
  if (!fs.existsSync(index)) return [];
  const entries = JSON.parse(fs.readFileSync(index, 'utf8'));
  if (!Array.isArray(entries) || entries.some((entry) =>
    !entry || typeof entry !== 'object' ||
    !ARCHIVE_ID_PATTERN.test(entry.id) ||
    typeof entry.filePath !== 'string' ||
    typeof entry.fileKey !== 'string' ||
    typeof entry.projectPath !== 'string' ||
    typeof entry.projectName !== 'string' ||
    typeof entry.fileName !== 'string' ||
    typeof entry.savedAt !== 'string' ||
    !Number.isInteger(entry.version) ||
    !Number.isInteger(entry.byteSize) ||
    typeof entry.sha256 !== 'string' ||
    (entry.previousId !== null && !ARCHIVE_ID_PATTERN.test(entry.previousId)))) {
    throw new Error('L’index des archives est invalide.');
  }
  return entries;
}

function writeArchiveEntries(entries) {
  const { directory, index } = getArchivePaths();
  fs.mkdirSync(directory, { recursive: true });
  const temporaryIndex = `${index}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporaryIndex, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(temporaryIndex, index);
  } catch (error) {
    if (fs.existsSync(temporaryIndex)) fs.unlinkSync(temporaryIndex);
    throw error;
  }
}

async function archiveFileVersion(filePath, content) {
  const resolvedPath = path.resolve(filePath);
  const entries = readArchiveEntries();
  const fileKey = normalizePath(resolvedPath);
  const history = entries.filter((entry) => entry.fileKey === fileKey);
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  const previous = history[history.length - 1] || null;
  if (previous?.sha256 === sha256) return null;

  const openedRoot = findWorkspaceRoot(resolvedPath);
  const projectPath = openedRoot ? fs.realpathSync(openedRoot) : path.dirname(resolvedPath);
  const id = randomUUID();
  const entry = {
    id,
    filePath: resolvedPath,
    fileKey,
    projectPath,
    projectName: path.basename(projectPath),
    fileName: path.basename(resolvedPath),
    savedAt: new Date().toISOString(),
    version: history.length + 1,
    byteSize: Buffer.byteLength(content, 'utf8'),
    sha256,
    previousId: previous ? previous.id : null
  };
  const { directory } = getArchivePaths();
  const snapshotPath = path.join(directory, `${id}.gz`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(snapshotPath, await gzipAsync(Buffer.from(content, 'utf8')), { mode: 0o600 });
  try {
    writeArchiveEntries([...entries, entry]);
  } catch (error) {
    if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);
    throw error;
  }
  return entry;
}

async function archiveAfterSave(filePath, content) {
  try {
    await archiveFileVersion(filePath, content);
    return null;
  } catch (error) {
    return `Le fichier est enregistré, mais sa sauvegarde dans les archives a échoué : ${error.message}`;
  }
}

function listArchiveVersions() {
  return readArchiveEntries().slice().reverse();
}

async function getArchiveVersionDetails(id) {
  if (typeof id !== 'string' || !ARCHIVE_ID_PATTERN.test(id)) {
    throw new Error('Cette archive n’existe pas.');
  }
  const entries = readArchiveEntries();
  const entry = entries.find((item) => item.id === id);
  if (!entry) throw new Error('Cette archive n’existe pas.');

  const { directory } = getArchivePaths();
  const snapshotPath = path.join(directory, `${entry.id}.gz`);
  if (!fs.existsSync(snapshotPath)) throw new Error('Le contenu de cette archive est introuvable.');
  const content = (await gunzipAsync(fs.readFileSync(snapshotPath))).toString('utf8');
  const previousEntry = entry.previousId
    ? entries.find((item) => item.id === entry.previousId)
    : null;
  let previousContent = '';
  if (previousEntry) {
    const previousPath = path.join(directory, `${previousEntry.id}.gz`);
    if (!fs.existsSync(previousPath)) throw new Error('La sauvegarde précédente est introuvable.');
    previousContent = (await gunzipAsync(fs.readFileSync(previousPath))).toString('utf8');
  }
  return { entry, content, previousContent, hasPrevious: Boolean(previousEntry) };
}

function getAiKeyFilePath() {
  return path.join(app.getPath('userData'), AI_KEY_FILE);
}

function validateAiProvider(provider) {
  if (typeof provider !== 'string' || !Object.prototype.hasOwnProperty.call(AI_PROVIDERS, provider)) {
    throw new Error('Le fournisseur d’IA sélectionné n’est pas reconnu.');
  }
  return provider;
}

function readEncryptedAiKeys() {
  const filePath = getAiKeyFilePath();
  if (!fs.existsSync(filePath)) return {};
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new Error('Le fichier des clés API est invalide.');
  }
  const keys = {};
  Object.keys(AI_PROVIDERS).forEach((provider) => {
    if (saved[provider] === undefined) return;
    if (typeof saved[provider] !== 'string' || !saved[provider]) {
      throw new Error('Le fichier des clés API est invalide.');
    }
    keys[provider] = saved[provider];
  });
  return keys;
}

function writeEncryptedAiKeys(keys) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(getAiKeyFilePath(), JSON.stringify(keys), { encoding: 'utf8', mode: 0o600 });
}

async function ensureAiKeyEncryption() {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('Le chiffrement sécurisé de Windows n’est pas disponible. La clé n’a pas été enregistrée.');
  }
}

async function getDecryptedAiKey(provider) {
  await ensureAiKeyEncryption();
  const keys = readEncryptedAiKeys();
  if (!keys[provider]) throw new Error(`Ajoute d’abord une clé API pour ${AI_PROVIDERS[provider].name}.`);
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(keys[provider], 'base64'));
  if (decrypted.shouldReEncrypt) {
    keys[provider] = (await safeStorage.encryptStringAsync(decrypted.result)).toString('base64');
    writeEncryptedAiKeys(keys);
  }
  return decrypted.result;
}

function getAiKeyStatuses() {
  const keys = readEncryptedAiKeys();
  return Object.fromEntries(Object.keys(AI_PROVIDERS).map((provider) => [provider, Boolean(keys[provider])]));
}

function getGitHubClientIdFilePath() {
  return path.join(app.getPath('userData'), GITHUB_CLIENT_ID_FILE);
}

function getGitHubCredentialFilePath() {
  return path.join(app.getPath('userData'), GITHUB_CREDENTIAL_FILE);
}

function validateGitHubClientId(value) {
  const clientId = typeof value === 'string' ? value.trim() : '';
  if (!GITHUB_CLIENT_ID_PATTERN.test(clientId)) {
    throw new Error('L’identifiant client OAuth GitHub est invalide.');
  }
  return clientId;
}

async function readGitHubClientId() {
  const filePath = getGitHubClientIdFilePath();
  if (!fs.existsSync(filePath)) return '';
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!saved || typeof saved.clientId !== 'string' || !saved.clientId) {
    throw new Error('La configuration OAuth GitHub est invalide.');
  }
  await ensureGitHubEncryption();
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(saved.clientId, 'base64'));
  const clientId = validateGitHubClientId(decrypted.result);
  if (decrypted.shouldReEncrypt) await writeGitHubClientId(clientId);
  return clientId;
}

async function writeGitHubClientId(clientId) {
  await ensureGitHubEncryption();
  const encrypted = await safeStorage.encryptStringAsync(clientId);
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(
    getGitHubClientIdFilePath(),
    JSON.stringify({ clientId: encrypted.toString('base64') }),
    { encoding: 'utf8', mode: 0o600 }
  );
}

function readEncryptedGitHubCredential() {
  const filePath = getGitHubCredentialFilePath();
  if (!fs.existsSync(filePath)) return null;
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!saved || typeof saved.credential !== 'string' || !saved.credential) {
    throw new Error('La connexion GitHub enregistrée est invalide.');
  }
  return saved.credential;
}

async function ensureGitHubEncryption() {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('Le stockage sécurisé de Windows n’est pas disponible. Le jeton GitHub n’a pas été enregistré.');
  }
}

async function writeGitHubCredential(credential) {
  await ensureGitHubEncryption();
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credential));
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(
    getGitHubCredentialFilePath(),
    JSON.stringify({ credential: encrypted.toString('base64') }),
    { encoding: 'utf8', mode: 0o600 }
  );
}

async function getGitHubCredential() {
  const encrypted = readEncryptedGitHubCredential();
  if (!encrypted) return null;
  await ensureGitHubEncryption();
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
  let credential;
  try {
    credential = JSON.parse(decrypted.result);
  } catch (error) {
    throw new Error('La connexion GitHub enregistrée est illisible.');
  }
  const accessToken = credential?.accessToken || credential?.token;
  if (!credential || typeof accessToken !== 'string' || !accessToken ||
      !credential.account || typeof credential.account.login !== 'string') {
    throw new Error('La connexion GitHub enregistrée est invalide.');
  }
  const normalizedCredential = {
    accessToken,
    refreshToken: typeof credential.refreshToken === 'string' ? credential.refreshToken : null,
    accessTokenExpiresAt: Number.isFinite(credential.accessTokenExpiresAt)
      ? credential.accessTokenExpiresAt
      : null,
    refreshTokenExpiresAt: Number.isFinite(credential.refreshTokenExpiresAt)
      ? credential.refreshTokenExpiresAt
      : null,
    account: { login: credential.account.login }
  };
  if (decrypted.shouldReEncrypt) await writeGitHubCredential(normalizedCredential);
  return normalizedCredential;
}

async function getGitHubAuthStatus() {
  const credential = await getActiveGitHubCredential();
  return credential
    ? { connected: true, account: credential.account }
    : { connected: false };
}

async function getActiveGitHubCredential() {
  const credential = await getGitHubCredential();
  if (!credential) return null;
  if (!credential.accessTokenExpiresAt ||
      credential.accessTokenExpiresAt > Date.now() + GITHUB_ACCESS_TOKEN_REFRESH_MARGIN_MS) {
    return credential;
  }
  const credentialPath = getGitHubCredentialFilePath();
  if (!credential.refreshToken ||
      (credential.refreshTokenExpiresAt && credential.refreshTokenExpiresAt <= Date.now())) {
    if (fs.existsSync(credentialPath)) fs.unlinkSync(credentialPath);
    throw new Error('La connexion GitHub a expiré. Reconnectez-vous à votre compte.');
  }
  const clientId = await readGitHubClientId();
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: credential.refreshToken
    }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await readGitHubResponse(response, 'Impossible de renouveler la connexion GitHub');
  if (result.error === 'bad_refresh_token') {
    if (fs.existsSync(credentialPath)) fs.unlinkSync(credentialPath);
    throw new Error('La connexion GitHub a expiré. Reconnectez-vous à votre compte.');
  }
  if (result.error || !response.ok || typeof result.access_token !== 'string' || !result.access_token) {
    throw new Error(result.error_description || result.message || `GitHub a répondu avec l’erreur HTTP ${response.status}.`);
  }
  const refreshedCredential = {
    accessToken: result.access_token,
    refreshToken: typeof result.refresh_token === 'string' ? result.refresh_token : credential.refreshToken,
    accessTokenExpiresAt: Number.isInteger(result.expires_in)
      ? Date.now() + result.expires_in * 1000
      : null,
    refreshTokenExpiresAt: Number.isInteger(result.refresh_token_expires_in)
      ? Date.now() + result.refresh_token_expires_in * 1000
      : credential.refreshTokenExpiresAt,
    account: credential.account
  };
  await writeGitHubCredential(refreshedCredential);
  return refreshedCredential;
}

async function readGitHubResponse(response, description) {
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error(`${description} : réponse de GitHub illisible.`);
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error(`${description} : réponse de GitHub invalide.`);
  }
  return result;
}

async function getGitHubAccount(token) {
  const response = await fetch('https://api.github.com/user', {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'NEX-CODE'
    },
    signal: AbortSignal.timeout(15000)
  });
  const result = await readGitHubResponse(response, 'Impossible de vérifier le compte');
  if (!response.ok) {
    throw new Error(result.message || `GitHub a répondu avec l’erreur HTTP ${response.status}.`);
  }
  if (typeof result.login !== 'string' || !result.login) {
    throw new Error('GitHub n’a pas renvoyé le nom du compte.');
  }
  return { login: result.login };
}

async function beginGitHubDeviceAuth() {
  const clientId = await readGitHubClientId();
  if (!clientId) throw new Error('Enregistre d’abord l’identifiant client OAuth GitHub.');
  await ensureGitHubEncryption();
  const response = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ client_id: clientId, scope: 'read:user offline_access' }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await readGitHubResponse(response, 'Impossible de démarrer la connexion GitHub');
  if (!response.ok || typeof result.device_code !== 'string' ||
      typeof result.user_code !== 'string' || !Number.isInteger(result.expires_in) ||
      !Number.isInteger(result.interval)) {
    throw new Error(result.error_description || result.message || 'GitHub n’a pas fourni le code de connexion attendu.');
  }
  let verificationUrl;
  try {
    verificationUrl = new URL(result.verification_uri || 'https://github.com/login/device');
  } catch (error) {
    throw new Error('GitHub a renvoyé un lien de validation invalide.');
  }
  if (verificationUrl.protocol !== 'https:' || verificationUrl.hostname !== 'github.com') {
    throw new Error('GitHub a renvoyé un lien de validation non autorisé.');
  }
  pendingGitHubDeviceAuth = {
    clientId,
    deviceCode: result.device_code,
    interval: result.interval,
    nextPollAt: Date.now() + result.interval * 1000,
    expiresAt: Date.now() + result.expires_in * 1000
  };
  return {
    userCode: result.user_code,
    verificationUrl: verificationUrl.href,
    interval: result.interval,
    expiresIn: result.expires_in
  };
}

async function pollGitHubDeviceAuth() {
  const pending = pendingGitHubDeviceAuth;
  if (!pending) throw new Error('Aucune connexion GitHub n’est en attente.');
  if (Date.now() >= pending.expiresAt) {
    pendingGitHubDeviceAuth = null;
    return { status: 'expired' };
  }
  if (Date.now() < pending.nextPollAt) {
    return { status: 'pending', interval: pending.interval };
  }
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      client_id: pending.clientId,
      device_code: pending.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await readGitHubResponse(response, 'Impossible de vérifier la connexion GitHub');
  if (result.error === 'authorization_pending') {
    pending.nextPollAt = Date.now() + pending.interval * 1000;
    return { status: 'pending', interval: pending.interval };
  }
  if (result.error === 'slow_down') {
    pending.interval += 5;
    pending.nextPollAt = Date.now() + pending.interval * 1000;
    return { status: 'pending', interval: pending.interval };
  }
  if (result.error === 'expired_token') {
    pendingGitHubDeviceAuth = null;
    return { status: 'expired' };
  }
  if (result.error === 'access_denied') {
    pendingGitHubDeviceAuth = null;
    return { status: 'denied' };
  }
  if (result.error || !response.ok || typeof result.access_token !== 'string' || !result.access_token) {
    throw new Error(result.error_description || result.message || `GitHub a répondu avec l’erreur HTTP ${response.status}.`);
  }
  const account = await getGitHubAccount(result.access_token);
  if (pendingGitHubDeviceAuth !== pending) return { status: 'cancelled' };
  await writeGitHubCredential({
    accessToken: result.access_token,
    refreshToken: typeof result.refresh_token === 'string' ? result.refresh_token : null,
    accessTokenExpiresAt: Number.isInteger(result.expires_in)
      ? Date.now() + result.expires_in * 1000
      : null,
    refreshTokenExpiresAt: Number.isInteger(result.refresh_token_expires_in)
      ? Date.now() + result.refresh_token_expires_in * 1000
      : null,
    account
  });
  pendingGitHubDeviceAuth = null;
  return { status: 'connected', account };
}

function validateAiMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 12) {
    throw new Error('La conversation IA contient trop de messages. Efface-la puis réessaie.');
  }
  let totalCharacters = 0;
  let previousRole = null;
  const validatedMessages = messages.map((message) => {
    if (!message || !['user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string' || !message.content.trim() ||
        message.content.length > 8000 || message.role === previousRole) {
      throw new Error('Le message envoyé à l’IA est invalide.');
    }
    previousRole = message.role;
    totalCharacters += message.content.length;
    return { role: message.role, content: message.content };
  });
  if (totalCharacters > 96000 || validatedMessages[validatedMessages.length - 1].role !== 'user') {
    throw new Error('La conversation IA est trop longue ou ne contient pas de question à envoyer.');
  }
  return validatedMessages;
}

async function requestAiResponse(provider, key, messages) {
  const configuration = AI_PROVIDERS[provider];
  let headers;
  let body;
  if (provider === 'openai') {
    headers = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    };
    body = {
      model: configuration.model,
      instructions: AI_SYSTEM_INSTRUCTION,
      input: messages.map(({ role, content }) => ({ role, content })),
      max_output_tokens: 2048
    };
  } else if (provider === 'claude') {
    headers = {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    };
    body = {
      model: configuration.model,
      max_tokens: 2048,
      system: AI_SYSTEM_INSTRUCTION,
      messages: messages.map(({ role, content }) => ({ role, content }))
    };
  } else {
    headers = {
      'x-goog-api-key': key,
      'Content-Type': 'application/json'
    };
    body = {
      systemInstruction: { parts: [{ text: AI_SYSTEM_INSTRUCTION }] },
      contents: messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: [{ text: content }]
      })),
      generationConfig: { maxOutputTokens: 2048 }
    };
  }

  const response = await fetch(configuration.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000)
  });
  const responseText = await response.text();
  let result;
  try {
    result = JSON.parse(responseText);
  } catch (error) {
    if (!response.ok) throw new Error(`${configuration.name} a répondu avec l’erreur HTTP ${response.status}.`);
    throw new Error(`La réponse de ${configuration.name} n’est pas au format attendu.`);
  }
  if (!result || typeof result !== 'object') {
    if (!response.ok) throw new Error(`${configuration.name} a répondu avec l’erreur HTTP ${response.status}.`);
    throw new Error(`La réponse de ${configuration.name} n’est pas au format attendu.`);
  }
  if (!response.ok) {
    const providerMessage = (typeof result.error === 'string' ? result.error : result.error?.message) ||
      result.message || `erreur HTTP ${response.status}`;
    throw new Error(`${configuration.name} : ${String(providerMessage).replaceAll(key, '[clé masquée]').slice(0, 500)}`);
  }

  let text;
  if (provider === 'openai') {
    text = (result.output || [])
      .flatMap((item) => item.content || [])
      .filter((item) => item.type === 'output_text')
      .map((item) => item.text)
      .join('\n');
  } else if (provider === 'claude') {
    text = (result.content || [])
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n');
  } else {
    text = (result.candidates?.[0]?.content?.parts || [])
      .filter((item) => typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n');
  }
  if (!text) throw new Error(`${configuration.name} n’a retourné aucun texte. Vérifie la requête ou la réponse de l’API.`);
  return text;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1450,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    title: 'NEX CODE',
    icon: path.join(__dirname, 'src', 'assets', 'nex-code-logo.ico'),
    backgroundColor: '#181818',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadFile(path.join(__dirname, 'dist', 'index.html'));
}

ipcMain.handle('file:open', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'Tous les fichiers', extensions: ['*'] }]
  });
  if (result.canceled || !result.filePaths.length) return null;

  const filePath = result.filePaths[0];
  const parentPath = path.dirname(filePath);
  openedWorkspaces.add(normalizePath(parentPath));
  openedFiles.add(normalizePath(filePath));
  return {
    path: filePath,
    name: path.basename(filePath),
    content: fs.readFileSync(filePath, 'utf8'),
    workspace: getWorkspace(parentPath)
  };
});

ipcMain.handle('workspace:open', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return null;

  const workspacePath = path.resolve(result.filePaths[0]);
  openedWorkspaces.add(normalizePath(workspacePath));
  return getWorkspace(workspacePath);
});

ipcMain.handle('workspace:refresh', async (_, workspacePath) => getWorkspace(workspacePath));

ipcMain.handle('ai:keys:status', () => getAiKeyStatuses());

ipcMain.handle('ai:keys:save', async (_, data) => {
  if (!data || typeof data.key !== 'string') throw new Error('La clé API est invalide.');
  const provider = validateAiProvider(data.provider);
  const key = data.key.trim();
  if (!key || key.length > 4096 || /[\r\n]/.test(key)) {
    throw new Error('La clé API doit contenir entre 1 et 4096 caractères, sans retour à la ligne.');
  }
  await ensureAiKeyEncryption();
  const keys = readEncryptedAiKeys();
  keys[provider] = (await safeStorage.encryptStringAsync(key)).toString('base64');
  writeEncryptedAiKeys(keys);
  return getAiKeyStatuses();
});

ipcMain.handle('ai:keys:remove', (_, providerValue) => {
  const provider = validateAiProvider(providerValue);
  const keys = readEncryptedAiKeys();
  delete keys[provider];
  if (Object.keys(keys).length) {
    writeEncryptedAiKeys(keys);
  } else if (fs.existsSync(getAiKeyFilePath())) {
    fs.unlinkSync(getAiKeyFilePath());
  }
  return getAiKeyStatuses();
});

ipcMain.handle('ai:chat', async (_, data) => {
  if (!data || !Array.isArray(data.messages)) throw new Error('La requête IA est invalide.');
  const provider = validateAiProvider(data.provider);
  const messages = validateAiMessages(data.messages);
  const key = await getDecryptedAiKey(provider);
  return { text: await requestAiResponse(provider, key, messages) };
});

ipcMain.handle('github:client-id:get', async () => ({ clientId: await readGitHubClientId() }));

ipcMain.handle('github:client-id:save', async (_, value) => {
  const clientId = validateGitHubClientId(value);
  const previousClientId = await readGitHubClientId();
  await writeGitHubClientId(clientId);
  if (previousClientId && previousClientId !== clientId) {
    const credentialPath = getGitHubCredentialFilePath();
    if (fs.existsSync(credentialPath)) fs.unlinkSync(credentialPath);
  }
  pendingGitHubDeviceAuth = null;
  return { clientId };
});

ipcMain.handle('github:auth:status', () => getGitHubAuthStatus());

ipcMain.handle('github:auth:begin', () => beginGitHubDeviceAuth());

ipcMain.handle('github:auth:poll', () => pollGitHubDeviceAuth());

ipcMain.handle('github:auth:cancel', () => {
  pendingGitHubDeviceAuth = null;
  return true;
});

ipcMain.handle('github:auth:disconnect', () => {
  pendingGitHubDeviceAuth = null;
  const credentialPath = getGitHubCredentialFilePath();
  if (fs.existsSync(credentialPath)) fs.unlinkSync(credentialPath);
  return { connected: false };
});

ipcMain.handle('app:open-external', async (_, rawUrl) => {
  if (typeof rawUrl !== 'string') throw new Error('Lien externe invalide.');
  let url;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    throw new Error('Lien externe invalide.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !EXTERNAL_LINK_HOSTS.has(url.hostname)) {
    throw new Error('Ce lien externe n’est pas autorisé.');
  }
  await shell.openExternal(url.href);
  return true;
});

ipcMain.handle('workspace:search', async (_, data) => {
  if (!data || typeof data.workspacePath !== 'string' || typeof data.query !== 'string') {
    throw new Error('Les informations de recherche sont invalides.');
  }
  const query = data.query.trim().toLowerCase();
  if (query.length > 200) throw new Error('La recherche est limitée à 200 caractères.');
  if (!query) return { results: [], skippedFiles: 0, truncated: false };

  const workspace = getWorkspace(data.workspacePath);
  const files = [];
  const collectFiles = (entries) => {
    entries.forEach((entry) => {
      if (entry.isDirectory) collectFiles(entry.children || []);
      else files.push(entry);
    });
  };
  collectFiles(workspace.entries);

  const results = [];
  let skippedFiles = 0;
  let scannedBytes = 0;
  let truncated = false;
  for (const file of files) {
    if (results.length >= MAX_SEARCH_RESULTS) {
      truncated = true;
      break;
    }
    const { entry } = requireWorkspaceEntry(workspace.path, file.path);
    const stats = fs.statSync(entry);
    if (!stats.isFile()) continue;
    if (stats.size > MAX_SEARCH_FILE_BYTES) {
      skippedFiles += 1;
      continue;
    }
    if (scannedBytes + stats.size > MAX_SEARCH_TOTAL_BYTES) {
      truncated = true;
      break;
    }

    const content = fs.readFileSync(entry);
    scannedBytes += content.length;
    if (content.includes(0)) {
      skippedFiles += 1;
      continue;
    }
    const lines = content.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].toLowerCase().includes(query)) continue;
      results.push({
        path: entry,
        relativePath: path.relative(workspace.path, entry),
        name: path.basename(entry),
        line: index + 1,
        preview: lines[index].trim().slice(0, 240)
      });
      if (results.length >= MAX_SEARCH_RESULTS) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  return { results, skippedFiles, truncated };
});

ipcMain.handle('workspace:create-folder', async (_, data) => {
  if (!data || typeof data.workspacePath !== 'string') {
    throw new Error('Le dossier du projet n’est pas défini.');
  }
  const { directory: parentPath } = requireWorkspaceDirectory(data.workspacePath, data.parentPath);
  const name = validateEntryName(data.name);
  const folderPath = path.join(parentPath, name);
  if (fs.existsSync(folderPath)) throw new Error('Un fichier ou dossier portant ce nom existe déjà.');
  fs.mkdirSync(folderPath);
  return { path: folderPath, name, isDirectory: true };
});

ipcMain.handle('workspace:import-files', async (_, data) => {
  if (!data || typeof data.workspacePath !== 'string') {
    throw new Error('Le dossier du projet n’est pas défini.');
  }
  const { root, directory } = requireWorkspaceDirectory(data.workspacePath, data.parentPath);
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Tous les fichiers', extensions: ['*'] }]
  });
  if (result.canceled || !result.filePaths.length) return null;

  const destinations = result.filePaths.map((sourcePath) => path.join(directory, path.basename(sourcePath)));
  const uniqueDestinations = new Set(destinations.map(normalizePath));
  if (uniqueDestinations.size !== destinations.length || destinations.some((target) => fs.existsSync(target))) {
    throw new Error('Un fichier du projet porte déjà un de ces noms.');
  }
  result.filePaths.forEach((sourcePath, index) => {
    fs.copyFileSync(sourcePath, destinations[index], fs.constants.COPYFILE_EXCL);
    openedFiles.add(normalizePath(destinations[index]));
  });
  return { workspace: getWorkspace(root), imported: destinations.map((target) => path.basename(target)) };
});

ipcMain.handle('workspace:import-folder', async (_, data) => {
  if (!data || typeof data.workspacePath !== 'string') {
    throw new Error('Le dossier du projet n’est pas défini.');
  }
  const { root, directory } = requireWorkspaceDirectory(data.workspacePath, data.parentPath);
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return null;

  const sourcePath = path.resolve(result.filePaths[0]);
  const targetPath = path.join(directory, path.basename(sourcePath));
  if (isInsideDirectory(sourcePath, targetPath)) {
    throw new Error('Impossible d’importer un dossier dans son propre contenu.');
  }
  if (fs.existsSync(targetPath)) throw new Error('Un dossier portant ce nom existe déjà dans le projet.');
  fs.cpSync(sourcePath, targetPath, { recursive: true, errorOnExist: true, force: false });
  return { workspace: getWorkspace(root), imported: path.basename(targetPath) };
});

ipcMain.handle('file:read', async (_, filePath) => {
  const resolvedPath = path.resolve(filePath || '');
  const isAllowed = openedFiles.has(normalizePath(resolvedPath)) ||
    Array.from(openedWorkspaces).some((root) => isInsideDirectory(root, resolvedPath));
  if (!isAllowed) throw new Error('Ce fichier ne se trouve pas dans un dossier ouvert.');

  const stats = fs.statSync(resolvedPath);
  if (!stats.isFile()) throw new Error('Le chemin sélectionné n’est pas un fichier.');
  openedFiles.add(normalizePath(resolvedPath));
  return { path: resolvedPath, name: path.basename(resolvedPath), content: fs.readFileSync(resolvedPath, 'utf8') };
});

ipcMain.handle('file:create', async (_, options) => {
  const workspacePath = typeof options === 'string' ? options : options && options.workspacePath;
  const parentPath = options && typeof options === 'object' ? options.parentPath : null;
  if (workspacePath) {
    if (!options || typeof options.name !== 'string') {
      throw new Error('Saisis un nom pour le nouveau fichier.');
    }
    const { root, directory } = requireWorkspaceDirectory(workspacePath, parentPath);
    const name = validateEntryName(options.name);
    const filePath = path.join(directory, name);
    if (fs.existsSync(filePath)) {
      throw new Error('Un fichier ou dossier portant ce nom existe déjà.');
    }
    fs.writeFileSync(filePath, '', { flag: 'wx' });
    openedFiles.add(normalizePath(filePath));
    return {
      path: filePath,
      name,
      content: '',
      workspace: getWorkspace(root)
    };
  }

  const result = await dialog.showSaveDialog({
    title: 'Créer un fichier',
    defaultPath: 'nouveau-fichier.js'
  });
  if (result.canceled || !result.filePath) return null;

  if (fs.existsSync(result.filePath) && !fs.statSync(result.filePath).isFile()) {
    throw new Error('Le chemin sélectionné n’est pas un fichier.');
  }
  const content = fs.existsSync(result.filePath)
    ? fs.readFileSync(result.filePath, 'utf8')
    : '';
  if (!fs.existsSync(result.filePath)) fs.writeFileSync(result.filePath, '', 'utf8');
  openedFiles.add(normalizePath(result.filePath));
  const workspacePathForFile = path.dirname(result.filePath);
  openedWorkspaces.add(normalizePath(workspacePathForFile));
  return {
    path: result.filePath,
    name: path.basename(result.filePath),
    content,
    workspace: getWorkspace(workspacePathForFile)
  };
});

ipcMain.handle('file:save-as', async (_, data) => {
  if (!data || typeof data.content !== 'string' || typeof data.name !== 'string') {
    throw new Error('Données de fichier invalides.');
  }
  const defaultPath = data.workspacePath
    ? path.join(requireWorkspace(data.workspacePath), data.name)
    : data.name;
  const result = await dialog.showSaveDialog({ title: 'Enregistrer sous', defaultPath });
  if (result.canceled || !result.filePath) return null;

  const projectPath = data.workspacePath && isInsideDirectory(path.resolve(data.workspacePath), result.filePath)
    ? path.resolve(data.workspacePath)
    : path.dirname(result.filePath);
  openedWorkspaces.add(normalizePath(projectPath));
  const previousContent = fs.existsSync(result.filePath)
    ? fs.readFileSync(result.filePath, 'utf8')
    : null;
  if (previousContent !== null) await archiveFileVersion(result.filePath, previousContent);
  fs.writeFileSync(result.filePath, data.content, 'utf8');
  openedFiles.add(normalizePath(result.filePath));
  const archiveWarning = await archiveAfterSave(result.filePath, data.content);
  return {
    path: result.filePath,
    name: path.basename(result.filePath),
    workspace: getWorkspace(projectPath),
    archiveWarning
  };
});

ipcMain.handle('file:save', async (_, data) => {
  if (!data || !data.path || typeof data.content !== 'string') {
    throw new Error('Données de fichier invalides.');
  }
  const resolvedPath = path.resolve(data.path);
  if (!openedFiles.has(normalizePath(resolvedPath))) {
    throw new Error('Ce fichier n’a pas été ouvert ou créé dans NEX CODE.');
  }
  const previousContent = fs.existsSync(resolvedPath)
    ? fs.readFileSync(resolvedPath, 'utf8')
    : null;
  if (previousContent !== null) await archiveFileVersion(resolvedPath, previousContent);
  fs.writeFileSync(resolvedPath, data.content, 'utf8');
  return { saved: true, archiveWarning: await archiveAfterSave(resolvedPath, data.content) };
});

ipcMain.handle('archive:list', () => listArchiveVersions().map((entry) => ({
  id: entry.id,
  filePath: entry.filePath,
  projectName: entry.projectName,
  fileName: entry.fileName,
  savedAt: entry.savedAt,
  version: entry.version,
  byteSize: entry.byteSize
})));

ipcMain.handle('archive:details', async (_, id) => {
  const details = await getArchiveVersionDetails(id);
  return {
    entry: {
      id: details.entry.id,
      filePath: details.entry.filePath,
      projectName: details.entry.projectName,
      fileName: details.entry.fileName,
      savedAt: details.entry.savedAt,
      version: details.entry.version,
      byteSize: details.entry.byteSize
    },
    content: details.content,
    previousContent: details.previousContent,
    hasPrevious: details.hasPrevious
  };
});

ipcMain.handle('workspace:rename', async (_, data) => {
  if (!data || typeof data.path !== 'string' || typeof data.newName !== 'string') {
    throw new Error('Données de renommage invalides.');
  }
  const oldPath = path.resolve(data.path);
  const root = findWorkspaceRoot(oldPath);
  const newName = validateEntryName(data.newName);
  if (!root || !isInsideDirectory(root, oldPath) || oldPath === root) {
    throw new Error('Seuls les éléments du dossier ouvert peuvent être renommés.');
  }
  requireWorkspaceEntry(root, oldPath);
  if (newName === path.basename(oldPath)) {
    return {
      oldPath,
      path: oldPath,
      name: path.basename(oldPath),
      isDirectory: fs.statSync(oldPath).isDirectory(),
      unchanged: true
    };
  }

  const newPath = path.join(path.dirname(oldPath), newName);
  if (!isInsideDirectory(root, newPath)) throw new Error('Le nouvel emplacement est en dehors du projet.');
  if (normalizePath(oldPath) !== normalizePath(newPath) && fs.existsSync(newPath)) {
    throw new Error('Un fichier ou dossier portant ce nom existe déjà.');
  }
  fs.renameSync(oldPath, newPath);

  const previousAllowedPaths = Array.from(openedFiles)
    .filter((filePath) => isInsideDirectory(normalizePath(oldPath), filePath));
  previousAllowedPaths.forEach((filePath) => {
    openedFiles.delete(filePath);
    const relativePath = path.relative(normalizePath(oldPath), filePath);
    openedFiles.add(normalizePath(path.join(newPath, relativePath)));
  });

  return {
    oldPath,
    path: newPath,
    name: path.basename(newPath),
    isDirectory: fs.statSync(newPath).isDirectory()
  };
});

ipcMain.handle('workspace:move', async (_, data) => {
  if (!data || typeof data.path !== 'string' || typeof data.workspacePath !== 'string' ||
      typeof data.destinationPath !== 'string') {
    throw new Error('Données de déplacement invalides.');
  }
  const root = requireWorkspace(data.workspacePath);
  const oldPath = path.resolve(data.path);
  const { directory } = requireWorkspaceDirectory(root, data.destinationPath);
  if (!isInsideDirectory(root, oldPath) || oldPath === root || !fs.existsSync(oldPath)) {
    throw new Error('Seuls les éléments du projet ouvert peuvent être déplacés.');
  }
  requireWorkspaceEntry(root, oldPath);
  if (fs.statSync(oldPath).isDirectory() && isInsideDirectory(oldPath, directory)) {
    throw new Error('Un dossier ne peut pas être déplacé dans son propre contenu.');
  }
  const newPath = path.join(directory, path.basename(oldPath));
  if (normalizePath(newPath) === normalizePath(oldPath)) {
    return { oldPath, path: oldPath, name: path.basename(oldPath), isDirectory: fs.statSync(oldPath).isDirectory(), unchanged: true };
  }
  if (fs.existsSync(newPath)) throw new Error('Un fichier ou dossier portant ce nom existe déjà à cet endroit.');
  fs.renameSync(oldPath, newPath);
  remapOpenedFiles(oldPath, newPath);
  return {
    oldPath,
    path: newPath,
    name: path.basename(newPath),
    isDirectory: fs.statSync(newPath).isDirectory()
  };
});

ipcMain.handle('workspace:delete', async (_, data) => {
  if (!data || typeof data.path !== 'string' || typeof data.workspacePath !== 'string') {
    throw new Error('Données de suppression invalides.');
  }
  const root = requireWorkspace(data.workspacePath);
  const targetPath = path.resolve(data.path);
  if (!isInsideDirectory(root, targetPath) || normalizePath(targetPath) === normalizePath(root)) {
    throw new Error('La racine du projet ne peut pas être supprimée.');
  }
  requireWorkspaceEntry(root, targetPath);
  fs.rmSync(targetPath, { recursive: true, force: false });
  forgetOpenedFiles(targetPath);
  return { path: targetPath };
});

ipcMain.handle('workspace:clear-folder', async (_, data) => {
  if (!data || typeof data.workspacePath !== 'string' || typeof data.folderPath !== 'string') {
    throw new Error('Données de suppression invalides.');
  }
  const { root, directory } = requireWorkspaceDirectory(data.workspacePath, data.folderPath);
  const childPaths = fs.readdirSync(directory).map((name) => path.join(directory, name));
  childPaths.forEach((childPath) => requireWorkspaceEntry(root, childPath));
  childPaths.forEach((childPath) => fs.rmSync(childPath, { recursive: true, force: false }));
  childPaths.forEach(forgetOpenedFiles);
  return { path: directory, deletedCount: childPaths.length };
});

function sendTerminalMessage(terminal, channel, data) {
  if (!terminal.sender.isDestroyed()) {
    terminal.sender.send('terminal:data', { channel, data, sessionId: terminal.sessionId });
  }
}

function stopTerminal(senderId) {
  const terminal = terminals.get(senderId);
  if (!terminal) return;
  terminals.delete(senderId);
  if (!terminal.process.killed) terminal.process.kill();
}

ipcMain.handle('terminal:start', async (event, options = {}) => {
  const existing = terminals.get(event.sender.id);
  if (existing && existing.process.exitCode === null) {
    return { shell: existing.shell, cwd: existing.cwd, sessionId: existing.sessionId };
  }

  const cwd = options.workspacePath
    ? requireWorkspace(options.workspacePath)
    : app.getPath('home');
  const shell = options.shell === 'cmd' ? 'cmd' : 'powershell';
  const executable = shell === 'cmd' ? 'cmd.exe' : 'powershell.exe';
  const args = shell === 'cmd'
    ? ['/Q']
    : ['-NoLogo', '-NoProfile', '-NoExit', '-Command', '-'];
  const child = spawn(executable, args, {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const terminal = {
    process: child,
    shell,
    cwd,
    sender: event.sender,
    sessionId: ++terminalInstanceId
  };
  terminals.set(event.sender.id, terminal);

  child.stdout.on('data', (data) => sendTerminalMessage(terminal, 'output', data.toString('utf8')));
  child.stderr.on('data', (data) => sendTerminalMessage(terminal, 'error', data.toString('utf8')));
  child.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') sendTerminalMessage(terminal, 'error', `${error.message}\r\n`);
  });
  child.on('error', (error) => sendTerminalMessage(terminal, 'error', `${error.message}\r\n`));
  child.on('close', (code) => {
    if (terminals.get(event.sender.id) === terminal) terminals.delete(event.sender.id);
    sendTerminalMessage(terminal, 'exit', code);
  });
  event.sender.once('destroyed', () => stopTerminal(event.sender.id));

  return { shell, cwd, sessionId: terminal.sessionId };
});

ipcMain.handle('terminal:write', async (event, command) => {
  if (typeof command !== 'string' || command.length > 8192 || command.includes('\0')) {
    throw new Error('Commande invalide ou trop longue.');
  }
  const terminal = terminals.get(event.sender.id);
  if (!terminal || terminal.process.exitCode !== null) throw new Error('Le terminal n’est pas démarré.');
  terminal.process.stdin.write(`${command}\r\n`);
  return true;
});

ipcMain.handle('terminal:stop', async (event) => {
  stopTerminal(event.sender.id);
  return true;
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  Array.from(terminals.keys()).forEach(stopTerminal);
});
