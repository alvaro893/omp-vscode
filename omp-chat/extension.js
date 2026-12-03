'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const readline = require('readline');
const { OmpSettingsViewProvider, SETTING_FIELDS } = require('./settings-panel');

const LOG = '[omp]';

const SESSION_TYPE = 'omp';
// omp:<sessionId> for a session omp has on disk; omp:new-<n> for a chat tab that
// has not sent its first message yet.
const SESSION_SCHEME = 'omp';
const NEW_SESSION_PREFIX = 'new-';

function sessionIdOf(resource) {
	if (!resource || resource.scheme !== SESSION_SCHEME) {
		return undefined;
	}
	const id = decodeURIComponent(resource.path.replace(/^\//, ''));
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
}

// session/load replays the conversation as ordinary updates; group them into the
// request/response turns VS Code renders as history.
function buildHistory(updates) {
	const turns = [];
	let parts = null;
	const flush = () => {
		if (parts && parts.length) {
			turns.push(new vscode.ChatResponseTurn2(parts, { stopReason: 'end_turn' }, SESSION_TYPE));
		}
		parts = null;
	};
	for (const update of updates) {
		const text = update.content && update.content.type === 'text' ? update.content.text : '';
		switch (update.sessionUpdate) {
			case 'user_message_chunk':
				flush();
				turns.push(new vscode.ChatRequestTurn(text, undefined, [], SESSION_TYPE, []));
				break;
			case 'agent_message_chunk':
				if (!parts) {
					parts = [];
				}
				parts.push(new vscode.ChatResponseMarkdownPart(text));
				break;
			case 'tool_call':
				if (parts === null) {
					parts = [];
				}
				parts.push(new vscode.ChatResponseMarkdownPart(`**${update.title || update.name || update.toolCallId}**\n\n`));
				break;
			default:
				break;
		}
	}
	flush();
	return turns;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function config() {
	const c = vscode.workspace.getConfiguration('omp-chat');
	return {
		path: c.get('path', 'omp'),
		args: c.get('args', ['acp']),
		preset: c.get('preset', ''),
		profile: c.get('profile', ''),
		sessionDir: c.get('sessionDir', ''),
		showThoughts: c.get('showThoughts', false),
		showToolCalls: c.get('showToolCalls', true),
		maxInputTokens: c.get('maxInputTokens', 128000),
		maxOutputTokens: c.get('maxOutputTokens', 16000),
		env: c.get('env', {})
	};
}

// The panel setting wins over any hand-written --preset in omp-chat.args, but
// leaving it empty preserves those args verbatim.
function buildOmpArgs(settings) {
	const args = [...settings.args];
	if (!settings.preset) {
		return args;
	}
	const result = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--preset') {
			i++;                      // drop the value that follows
			continue;
		}
		if (typeof arg === 'string' && arg.startsWith('--preset=')) {
			continue;
		}
		result.push(arg);
	}
	result.push('--preset', settings.preset);
	return result;
}

function updateOmpChatSetting(key, value) {
	const target = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length
		? vscode.ConfigurationTarget.Workspace
		: vscode.ConfigurationTarget.Global;
	return vscode.workspace.getConfiguration('omp-chat').update(key, value, target);
}

function workspaceCwd() {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || !folders.length) {
		return process.cwd();
	}
	return folders[0].uri.fsPath;
}

// omp auto-titles sessions from the terminal, never over ACP, so every session
// the chat view creates comes back with an empty title. Name those from their
// first prompt instead: ours from memory, foreign ones from the session file.
function shortenLabel(text) {
	const oneLine = String(text)
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return oneLine.length > 72 ? `${oneLine.slice(0, 71).trimEnd()}…` : oneLine;
}

function sessionStoreDir(settings) {
	if (settings.sessionDir) {
		return settings.sessionDir;
	}
	const root = settings.profile
		? path.join(os.homedir(), '.omp', settings.profile)
		: path.join(os.homedir(), '.omp');
	return path.join(root, 'agent', 'sessions');
}

// sessionId -> file, indexed once per window: omp nests the store one level
// deeper by a sanitised cwd we do not have to reproduce.
function sessionFileIndex(dir) {
	const index = new Map();
	let folders;
	try {
		folders = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return index;
	}
	for (const folder of folders) {
		if (!folder.isDirectory()) {
			continue;
		}
		let files;
		try {
			files = fs.readdirSync(path.join(dir, folder.name));
		} catch {
			continue;
		}
		for (const file of files) {
			const match = /^(.+)_(.+)\.jsonl$/.exec(file);
			if (!match) {
				continue;
			}
			const full = path.join(dir, folder.name, file);
			const known = index.get(match[2]);
			// one id can turn up twice when a session is resumed from another
			// folder; the newest file holds the conversation that counts. The
			// timestamp prefix sorts lexically.
			if (!known || path.basename(full) > path.basename(known)) {
				index.set(match[2], full);
			}
		}
	}
	return index;
}

function firstUserText(file) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		const size = Math.min(fs.fstatSync(fd).size, 262144);
		const buffer = Buffer.alloc(size);
		fs.readSync(fd, buffer, 0, size, 0);
		for (const line of buffer.toString('utf8').split('\n')) {
			if (!line.startsWith('{"type":"message"')) {
				continue;
			}
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			const message = record.message;
			if (!message || message.role !== 'user') {
				continue;
			}
			const text = shortenLabel((message.content || [])
				.filter(part => part && part.type === 'text' && part.text)
				.map(part => part.text)
				.join(' '));
			if (text) {
				return text;
			}
		}
	} catch {
		// store unreadable or moved: the caller falls back to the id
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// already closed
			}
		}
	}
	return '';
}

// omp forks a conversation when a second process resumes it and marks the new
// file with the one it continues. The marker is in the file only — session/list
// never exposes it — and it sits in the first records, so a small read is enough.
function continuationOf(file) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		const size = Math.min(fs.fstatSync(fd).size, 32768);
		const buffer = Buffer.alloc(size);
		fs.readSync(fd, buffer, 0, size, 0);
		for (const line of buffer.toString('utf8').split('\n')) {
			if (!line.startsWith('{"type":"session"')) {
				continue;
			}
			try {
				const record = JSON.parse(line);
				return record.continuationOf || record.parentSession || '';
			} catch {
				return '';
			}
		}
	} catch {
		// store unreadable or moved: treat as an ordinary session
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// already closed
			}
		}
	}
	return '';
}

// `session/load` rejects a session when the cwd case does not match the record
// exactly (Windows stores some sessions with a lowercase drive). Read the cwd
// from the session header instead of reusing the workspace path.
function sessionCwd(file) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		const size = Math.min(fs.fstatSync(fd).size, 32768);
		const buffer = Buffer.alloc(size);
		fs.readSync(fd, buffer, 0, size, 0);
		for (const line of buffer.toString('utf8').split('\n')) {
			if (!line.startsWith('{"type":"session"')) {
				continue;
			}
			try {
				const record = JSON.parse(line);
				return record.cwd || '';
			} catch {
				return '';
			}
		}
	} catch {
		// store unreadable or moved: fall back to the workspace path
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// already closed
			}
		}
	}
	return '';
}

// ---------------------------------------------------------------------------
// ACP connection: newline-delimited JSON-RPC over the child's stdio.
// omp's `acp` mode frames messages with newlines, not Content-Length headers.
// ---------------------------------------------------------------------------

class AcpConnection {
	constructor(command, args, opts) {
		this.command = command;
		this.args = args;
		this.opts = opts;
		this._nextId = 1;
		this._pending = new Map();          // id -> {resolve, reject}
		this._onNotification = () => { };
		this._onServerRequest = async () => { throw new Error('unhandled'); };
		this._stderr = [];
		this._exit = undefined;             // {code, signal}
		this.child = undefined;
	}

	setNotificationHandler(fn) { this._onNotification = fn; }
	setRequestHandler(fn) { this._onServerRequest = fn; }

	spawn() {
		if (this.child) {
			return;
		}
		const env = { ...process.env, ...(this.opts.env || {}) };
		if (this.opts.profile) {
			env.OMP_PROFILE = this.opts.profile;
		}
		this.child = cp.spawn(this.command, this.args, {
			cwd: this.opts.cwd,
			env,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', chunk => {
			this._stderr.push(chunk);
			if (this._stderr.length > 200) {
				this._stderr.shift();
			}
		});
		this.child.on('error', err => this._failAll(err));
		this.child.on('exit', (code, signal) => {
			this._exit = { code, signal };
			this._failAll(new Error(`${this.command} exited (code ${code}, signal ${signal})${this.stderrTail() ? `: ${this.stderrTail()}` : ''}`));
		});
		const rl = readline.createInterface({ input: this.child.stdout });
		rl.on('line', line => {
			line = line.trim();
			if (!line) {
				return;
			}
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				return;                       // non-JSON noise on stdout
			}
			this._dispatch(msg);
		});
	}

	stderrTail() {
		return this._stderr.join('').trim().split('\n').slice(-6).join('\n');
	}

	_failAll(err) {
		for (const [, p] of this._pending) {
			p.reject(err);
		}
		this._pending.clear();
	}

	_write(obj) {
		if (!this.child || this.child.stdin.destroyed) {
			throw new Error('omp process is not running');
		}
		this.child.stdin.write(JSON.stringify(obj) + '\n');
	}

	request(method, params, timeoutMs = 0) {
		this.spawn();
		const id = this._nextId++;
		return new Promise((resolve, reject) => {
			let timer;
			if (timeoutMs) {
				timer = setTimeout(() => {
					if (this._pending.delete(id)) {
						reject(new Error(`${method} timed out after ${timeoutMs}ms`));
					}
				}, timeoutMs);
			}
			this._pending.set(id, {
				resolve: value => { clearTimeout(timer); resolve(value); },
				reject: err => { clearTimeout(timer); reject(err); }
			});
			try {
				this._write({ jsonrpc: '2.0', id, method, params });
			} catch (err) {
				this._pending.delete(id);
				clearTimeout(timer);
				reject(err);
			}
		});
	}

	notify(method, params) {
		this._write({ jsonrpc: '2.0', method, params });
	}

	_dispatch(msg) {
		if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
			const p = this._pending.get(msg.id);
			if (!p) {
				return;
			}
			this._pending.delete(msg.id);
			if (msg.error) {
				p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
			} else {
				p.resolve(msg.result);
			}
			return;
		}
		if (msg.id !== undefined && msg.method) {
			// server -> client request
			Promise.resolve()
				.then(() => this._onServerRequest(msg.method, msg.params))
				.then(result => this._write({ jsonrpc: '2.0', id: msg.id, result: result ?? null }))
				.catch(err => this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err && err.message || err) } }));
			return;
		}
		if (msg.method) {
			this._onNotification(msg.method, msg.params);
		}
	}

	dispose() {
		if (this.child && !this.child.killed) {
			this.child.kill();
		}
		this.child = undefined;
	}
}

// ---------------------------------------------------------------------------
// One omp agent session, backed by one `omp acp` child process.
// ---------------------------------------------------------------------------

const STATUS_GLYPH = { pending: '…', in_progress: '…', completed: '✓', failed: '✗' };

// Subagents and background jobs report progress several times a second; one
// line per tool per interval is enough to show that work is happening.
const PROGRESS_INTERVAL_MS = 2000;
const TOOL_CARD_INTERVAL_MS = 500;

function toolCardName(update) {
	switch (update.kind) {
		case 'execute': return 'Run Shell Command';
		case 'edit': return 'Edit File';
		case 'read': return 'Read';
		case 'fetch': return 'Fetch';
		default: return update.name || update.title || 'Tool';
	}
}

class OmpSession {
	constructor() {
		const settings = config();
		this.conn = new AcpConnection(settings.path, buildOmpArgs(settings), {
			cwd: workspaceCwd(),
			env: settings.env,
			profile: settings.profile
		});
		this.sessionId = undefined;
		this.configOptions = [];
		this.history = [];
		this._history = [];
		this._lastUpdate = 0;
		this.onUpdate = () => { };
		this.permissionPolicy = 'prompt';       // prompt | allow | deny
		this.onPermissionRequest = null;        // set by the provider: (toolCall) => Promise<boolean>
		this._permissionSettle = undefined;     // resolves the ACP permission currently waiting
		this._permissionQueue = Promise.resolve(); // serialize concurrent permission requests
		this.conn.setNotificationHandler((method, params) => {
			this._lastUpdate = Date.now();
			if (method === 'session/update' && params && params.update) {
				this.onUpdate(params.update);
			}
		});
		this.conn.setRequestHandler((method, params) => this._handleServerRequest(method, params));
	}

	get alive() {
		return !!this.conn.child && !this.conn.child.killed && !this.conn.child.exitCode;
	}

	async start(pendingOptions, resumeId, resumeCwd) {
		const init = await this.conn.request('initialize', {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
		}, 30000);
		const cwd = ((resumeId && resumeCwd) || workspaceCwd()).replace(/\\/g, '/');
		if (resumeId) {
			// session/load streams the whole history as ordinary updates.
			this.onUpdate = update => this._history.push(update);
			const loaded = await this.conn.request('session/load', { sessionId: resumeId, cwd, mcpServers: [] }, 60000);
			this.sessionId = resumeId;
			this.configOptions = loaded.configOptions || [];
			await this._settle(400, 4000);
			this.onUpdate = () => { };
			this.history = buildHistory(this._history);
			this._history = [];
		} else {
			const created = await this.conn.request('session/new', { cwd, mcpServers: [] }, 60000);
			this.sessionId = created.sessionId;
			this.configOptions = created.configOptions || [];
		}
		for (const [configId, value] of Object.entries(pendingOptions || {})) {
			if (value && this._configGroup(configId)) {
				await this.setConfigOption(configId, value);
			}
		}
		return init;
	}

	// The session/load response can resolve before the last history update
	// arrives, so wait for the stream to go quiet.
	_settle(quietMs, maxMs) {
		const started = Date.now();
		return new Promise(resolve => {
			const tick = () => {
				if (Date.now() - this._lastUpdate >= quietMs || Date.now() - started >= maxMs) {
					resolve();
					return;
				}
				setTimeout(tick, 50);
			};
			tick();
		});
	}

	// Release the session so another process (the terminal) can take it over
	// without losing a turn.
	async close() {
		if (this.sessionId && this.alive) {
			try {
				await this.conn.request('session/close', { sessionId: this.sessionId }, 5000);
			} catch {
				// best effort: the child is going away either way
			}
		}
		this.dispose();
	}

	_configGroup(configId) {
		return this.configOptions.find(o => o.id === configId || o.category === configId);
	}

	optionGroup(configId) {
		const group = this._configGroup(configId);
		if (!group) {
			return undefined;
		}
		return {
			id: group.category || group.id,
			name: group.name,
			selected: group.currentValue,
			items: (group.options || []).map(o => ({ id: o.value, name: o.name, description: o.description }))
		};
	}

	async setConfigOption(configId, value) {
		const result = await this.conn.request('session/set_config_option', {
			sessionId: this.sessionId,
			configId,
			value
		}, 30000);
		if (result && result.configOptions) {
			this.configOptions = result.configOptions;
		}
		return result;
	}

	async prompt(text) {
		return this.conn.request('session/prompt', {
			sessionId: this.sessionId,
			prompt: [{ type: 'text', text }]
		});
	}

	cancel() {
		if (this.alive && this.sessionId) {
			try {
				this.conn.notify('session/cancel', { sessionId: this.sessionId });
			} catch { /* process already gone */ }
		}
	}

	async _handleServerRequest(method, params) {
		switch (method) {
			case 'session/request_permission':
				return this._handlePermission(params);
			case 'fs/read_text_file':
				return this._readTextFile(params);
			case 'fs/write_text_file':
				return this._writeTextFile(params);
			default:
				throw new Error(`Unsupported request from omp: ${method}`);
		}
	}

	// The inline confirmation widget is binary — its first button reports
	// `acceptedConfirmationData` and every other button reports
	// `rejectedConfirmationData` — so the four ACP options collapse to
	// Allow/Deny here. "Always" lives in the session-level permissions picker.
	_handlePermission(params) {
		// omp can ask for several tools at once. Serialize the prompts: a second
		// request arriving while the first turn is suspended has no active
		// response stream, so its card would otherwise be dropped and omp would
		// wait forever.
		const run = () => this._askPermission(params);
		this._permissionQueue = this._permissionQueue.then(run, run);
		return this._permissionQueue;
	}

	async _askPermission(params) {
		const toolCall = params.toolCall || {};
		const options = params.options || [];
		const pick = kind => options.find(o => o.kind === kind) || options.find(o => o.optionId === kind);
		const answer = option => ({ outcome: { outcome: 'selected', optionId: option.optionId } });
		const deny = () => answer(pick('reject_once') || options[options.length - 1]);

		if (this.permissionPolicy === 'deny') {
			return deny();
		}
		if (this.permissionPolicy === 'allow') {
			// allow_once, not allow_always: the grant is the user's choice for this
			// VS Code session, not a permanent one for the agent.
			return answer(pick('allow_once') || options[0]);
		}
		if (!this.onPermissionRequest) {
			return deny();
		}
		// A chat-session click can arrive after this turn's handler has stopped
		// waiting. Resolve the ACP request from the session itself so the answer
		// is delivered even if the original request handler is no longer active.
		const decision = await new Promise(resolve => {
			const settle = approved => {
				this._permissionSettle = undefined;
				resolve(approved);
			};
			this._permissionSettle = settle;
			Promise.resolve(this.onPermissionRequest(toolCall)).then(settle, () => settle(false));
		});
		return decision ? answer(pick('allow_once') || options[0]) : deny();
	}

	async _readTextFile(params) {
		const uri = vscode.Uri.file(params.path);
		const bytes = await vscode.workspace.fs.readFile(uri);
		let content = Buffer.from(bytes).toString('utf8');
		if (params.line !== undefined || params.limit !== undefined) {
			const lines = content.split(/\r?\n/);
			const from = Math.max(0, (params.line || 1) - 1);
			content = lines.slice(from, params.limit !== undefined ? from + params.limit : undefined).join('\n');
		}
		return { content };
	}

	async _writeTextFile(params) {
		const uri = vscode.Uri.file(params.path);
		await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
		await vscode.workspace.fs.writeFile(uri, Buffer.from(params.content, 'utf8'));
		return null;
	}

	dispose() {
		this.conn.dispose();
	}
}

// ---------------------------------------------------------------------------
// Model / mode catalog: read from omp's own configOptions so the pickers show
// the same models the CLI uses.
// ---------------------------------------------------------------------------

const CATALOG_CACHE_KEY = 'omp.catalog';

// One shared `omp acp` child for session/list, so refreshing the session list
// does not spawn a process per refresh.
class OmpQuery {
	constructor() {
		this.conn = null;
		this.queue = Promise.resolve();
	}

	async _connection() {
		if (this.conn && this.conn.child && !this.conn.child.killed && !this.conn.child.exitCode) {
			return this.conn;
		}
		if (this.conn) {
			this.conn.dispose();
		}
		const settings = config();
		const conn = new AcpConnection(settings.path, buildOmpArgs(settings), {
			cwd: workspaceCwd(),
			env: settings.env,
			profile: settings.profile
		});
		conn.setNotificationHandler(() => { });
		conn.setRequestHandler(() => { throw new Error('the session-list connection takes no requests'); });
		await conn.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 30000);
		this.conn = conn;
		return conn;
	}

	async list() {
		const run = async () => {
			const conn = await this._connection();
			const cwd = workspaceCwd().replace(/\\/g, '/');
			const sessions = [];
			const seen = new Set();
			let cursor;
			// omp caps each page at 50. Follow nextCursor so older conversations
			// remain in the chat list instead of disappearing after the first page.
			for (let page = 0; page < 20; page++) {
				const result = await conn.request('session/list', cursor ? { cwd, cursor } : { cwd }, 30000);
				for (const session of result.sessions || []) {
					if (!seen.has(session.sessionId)) {
						seen.add(session.sessionId);
						sessions.push(session);
					}
				}
				cursor = result.nextCursor;
				if (!cursor) {
					break;
				}
			}
			return sessions;
		};
		// one child, one call at a time
		this.queue = this.queue.then(run, run);
		return this.queue;
	}

	dispose() {
		if (this.conn) {
			this.conn.dispose();
			this.conn = null;
		}
	}
}

// session/new leaves an empty jsonl behind. Delete only the one we just made:
// anything with a message in it, or big enough to be suspicious, is left alone.
function removeProbeSession(sessionId) {
	try {
		const file = sessionFileIndex(sessionStoreDir(config())).get(sessionId);
		if (!file || fs.statSync(file).size > 8192) {
			return;
		}
		if (/"type"\s*:\s*"message"/.test(fs.readFileSync(file, 'utf8').slice(0, 65536))) {
			return;
		}
		fs.rmSync(file);
	} catch {
		// the store belongs to omp; never fail a catalog load over this
	}
}

// A utility completion is a throwaway session we created and own. Unlike the
// catalog probe it may contain one synthetic message, so delete it outright.
function removeSessionFile(sessionId) {
	try {
		const file = sessionFileIndex(sessionStoreDir(config())).get(sessionId);
		if (file) {
			fs.rmSync(file);
		}
	} catch {
		// the store belongs to omp; never fail a completion over cleanup
	}
}


function readModelLimits(settings) {
	return new Promise(resolve => {
		const env = { ...process.env, ...(settings.env || {}) };
		if (settings.profile) {
			env.OMP_PROFILE = settings.profile;
		}
		cp.execFile(settings.path, ['models', '--json'], {
			cwd: workspaceCwd(),
			env,
			windowsHide: true,
			timeout: 15000,
			maxBuffer: 4 * 1024 * 1024
		}, (err, stdout) => {
			if (err) {
				return resolve({});          // fall back to the setting
			}
			try {
				const parsed = JSON.parse(stdout);
				const limits = {};
				for (const model of parsed.models || []) {
					if (!model.selector) {
						continue;
					}
					limits[model.selector] = {
						contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : undefined,
						maxTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : undefined,
						imageInput: Array.isArray(model.input) && model.input.includes('image')
					};
				}
				resolve(limits);
			} catch {
				resolve({});
			}
		});
	});
}

function readModelPresets(settings) {
	return new Promise((resolve, reject) => {
		const env = { ...process.env, ...(settings.env || {}) };
		if (settings.profile) {
			env.OMP_PROFILE = settings.profile;
		}
		cp.execFile(settings.path, ['config', 'get', 'modelPresets', '--json'], {
			cwd: workspaceCwd(),
			env,
			windowsHide: true,
			timeout: 15000,
			maxBuffer: 4 * 1024 * 1024
		}, (err, stdout) => {
			if (err) {
				return reject(new Error(err.message || String(err)));
			}
			try {
				const value = JSON.parse(stdout).value;
				if (!value || typeof value !== 'object' || Array.isArray(value)) {
					throw new Error('omp returned no model preset map');
				}
				resolve(Object.keys(value).sort((a, b) => a.localeCompare(b)));
			} catch (parseErr) {
				reject(new Error(`could not read omp model presets: ${parseErr.message}`));
			}
		});
	});
}

class Catalog {
	constructor(globalState) {
		this._globalState = globalState;
		this._emitter = new vscode.EventEmitter();
		this.onDidChange = this._emitter.event;
		this._value = globalState.get(CATALOG_CACHE_KEY, undefined);
		this._inflight = undefined;
	}

	// Last known models and modes, available synchronously so the model picker
	// is never empty merely because `omp acp` has not answered yet.
	get value() {
		return this._value;
	}

	load() {
		if (!this._inflight) {
			this._inflight = this._fetch().then(
				value => {
					this._inflight = undefined;
					if (JSON.stringify(value) !== JSON.stringify(this._value)) {
						this._value = value;
						this._globalState.update(CATALOG_CACHE_KEY, value);
						this._emitter.fire();
					}
					return value;
				},
				err => {
					this._inflight = undefined;
					throw err;
				}
			);
		}
		return this._inflight;
	}

	refresh() {
		this.load().catch(() => { /* keep serving the cached list */ });
	}

	dispose() {
		this._emitter.dispose();
	}

	async _fetch() {
		const session = new OmpSession();
		const limitsPromise = readModelLimits(config());
		let probe = null;
		try {
			await session.start();
			probe = session.sessionId;
			return {
				model: session.optionGroup('model'),
				mode: session.optionGroup('mode'),
				limits: await limitsPromise
			};
		} finally {
			await session.close();
			// session/new writes a jsonl even when nothing is ever prompted into
			// it, and session/close does not remove it. This one is ours and
			// provably empty, so drop it instead of littering the user's store.
			if (probe) {
				removeProbeSession(probe);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Language model provider: VS Code's chat-session flow refuses to send a
// request unless a language model resolves for the session, so omp's own
// models are published as a real VS Code model provider. That also gives the
// session the native model picker instead of a custom option group.
// ---------------------------------------------------------------------------

const VENDOR = 'omp';

// `targetChatSessionType` is what makes a model appear in a contributed
// session's picker: with `requiresCustomModels: true` the session only lists
// models declaring this type, and without it omp reads "No models available".
function modelInformation(group, limits) {
	if (!group) {
		return [];
	}
	const settings = config();
	return group.items.map(item => {
		const meta = limits && limits[item.id];
		return {
			id: item.id,
			name: item.name,
			family: VENDOR,
			tooltip: item.description || `omp model ${item.id}`,
			version: '1',
			maxInputTokens: (meta && meta.contextWindow) || settings.maxInputTokens,
			maxOutputTokens: (meta && meta.maxTokens) || settings.maxOutputTokens,
			capabilities: { toolCalling: true, imageInput: !!(meta && meta.imageInput) },
			targetChatSessionType: SESSION_TYPE
		};
	});
}

class OmpLanguageModelProvider {
	constructor(catalog) {
		this.catalog = catalog;
		this.onDidChangeLanguageModelChatInformation = catalog.onDidChange;
	}

	async provideLanguageModelChatInformation() {
		const cached = this.catalog.value;
		if (cached && cached.limits) {
			this.catalog.refresh();
			return modelInformation(cached.model, cached.limits);
		}
		const value = await this.catalog.load();
		return modelInformation(value.model, value.limits);
	}

	// Used when VS Code asks omp for a plain completion outside a chat session
	// (utility tasks, other participants). Runs a throwaway ACP session; tool
	// permissions are denied because a utility call must not touch the repo.
	async provideLanguageModelChatResponse(model, messages, options, progress, token) {
		const transcript = messages.map(message => {
			const role = message.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant' : 'user';
			const text = (message.content || [])
				.map(part => (typeof part === 'string' ? part : (part && (part.value || part.text)) || ''))
				.join('');
			return `${role}: ${text}`;
		}).join('\n\n');

		const session = new OmpSession();
		session.permissionPolicy = 'deny';
		session.onUpdate = update => {
			if (update.sessionUpdate === 'agent_message_chunk' && update.content && update.content.type === 'text') {
				progress.report(new vscode.LanguageModelTextPart(update.content.text));
			}
		};
		const cancelled = token.onCancellationRequested(() => session.cancel());
		const probe = () => session.sessionId;
		try {
			await session.start({ model: model.id });
			await session.prompt(transcript);
		} finally {
			cancelled.dispose();
			await session.close();
			const sessionId = probe();
			if (sessionId) {
				removeSessionFile(sessionId);
			}
		}
	}

	async provideTokenCount(model, text) {
		const value = typeof text === 'string'
			? text
			: (text && (text.content || [])
				.map(part => (typeof part === 'string' ? part : (part && (part.value || part.text)) || ''))
				.join('')) || '';
		return Math.ceil(value.length / 4);
	}
}

// ---------------------------------------------------------------------------
// Chat session content provider: the seam that puts omp in the picker.
// ---------------------------------------------------------------------------

const PERMISSION_ASK = 'ask';
const PERMISSION_ITEMS = [
	{ id: PERMISSION_ASK, name: 'Ask each time', description: 'Approve every tool call in the chat' },
	{ id: 'allow', name: 'Always allow', description: 'Run tools without asking, for this session' },
	{ id: 'deny', name: 'Always deny', description: 'Reject tool calls automatically' }
];

function permissionPolicyId(value) {
	return PERMISSION_ITEMS.some(i => i.id === value) ? value : PERMISSION_ASK;
}

function splitLines(text) {
	if (!text) {
		return [];
	}
	return String(text).replace(/\r\n/g, '\n').split('\n');
}

// Render a file edit as a real diff fence. The workbench only adds red/green
// highlighting for a diff block; a plain fence leaves it monochrome.
function diffBlock(file, oldText, newText) {
	const oldLines = splitLines(oldText);
	const newLines = splitLines(newText);
	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
		start++;
	}
	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	const lines = [`--- a/${file}`, `+++ b/${file}`];
	const context = 2;
	for (let i = Math.max(0, start - context); i < start; i++) {
		lines.push(` ${oldLines[i]}`);
	}
	for (let i = start; i < oldEnd; i++) {
		lines.push(`-${oldLines[i]}`);
	}
	for (let i = start; i < newEnd; i++) {
		lines.push(`+${newLines[i]}`);
	}
	for (let i = oldEnd; i < Math.min(oldLines.length, oldEnd + context); i++) {
		lines.push(` ${oldLines[i]}`);
	}
	if (lines.length === 2) {
		lines.push(' (no textual changes)');
	}
	if (lines.length > 420) {
		lines.length = 420;
		lines.push('… diff truncated');
	}
	return '```diff\n' + lines.join('\n') + '\n```\n';
}

function toolCallMarkdown(update) {
	const blocks = [];
	const kept = [];
	const flushText = () => {
		if (!kept.length) {
			return;
		}
		blocks.push('```text\n' + kept.join('\n') + '\n```\n');
		kept.length = 0;
	};
	for (const item of update.content || []) {
		if (item.type === 'diff') {
			flushText();
			blocks.push(diffBlock(item.path || 'file', item.oldText, item.newText));
			continue;
		}
		const text = (item.content && item.content.text) || item.text || '';
		if (!text) {
			continue;
		}
		const previous = kept[kept.length - 1];
		if (previous !== undefined && previous.trimEnd() === text.trimEnd()) {
			continue;
		}
		kept.push(text);
	}
	flushText();
	return blocks.join('\n');
}

// ACP ToolCall.content items are either {type:'content',content:{type:'text',text}}
// or {type:'diff',path,oldText,newText}.
function toolCallText(update) {
	const kept = [];
	for (const item of update.content || []) {
		const text = item.type === 'diff'
			? `--- ${item.path}\n+++ ${item.path}\n${item.oldText || ''}${item.newText || ''}`
			: (item.content && item.content.text) || item.text || '';
		if (!text) {
			continue;
		}
		// omp appends the streamed chunk and then the final value of the same
		// output, so a repeat of the previous item is dropped.
		const previous = kept[kept.length - 1];
		if (previous !== undefined && previous.trimEnd() === text.trimEnd()) {
			continue;
		}
		kept.push(text);
	}
	return kept.join('\n');
}

// One line for a running subagent or background job: who, doing what, how long.
// Only omp's `details.progress` payload qualifies — a plain in_progress status
// flip on a short tool is not worth a line.
function progressLine(update) {
	const details = update.rawOutput && update.rawOutput.details;
	const entries = details && details.progress;
	if (!Array.isArray(entries) || !entries.length) {
		return '';
	}
	return entries.map(entry => {
		const bits = [];
		if (entry.status) {
			bits.push(entry.status);
		}
		if (entry.toolCount) {
			bits.push(`${entry.toolCount} tool${entry.toolCount === 1 ? '' : 's'}`);
		}
		if (entry.requests) {
			bits.push(`${entry.requests} req`);
		}
		if (entry.durationMs) {
			bits.push(`${(entry.durationMs / 1000).toFixed(1)}s`);
		}
		const who = entry.id || entry.agent || 'agent';
		return bits.length ? `${who} ${bits.join(' · ')}` : who;
	}).join('; ');
}

// What the approval card shows: the tool kind, the working directory, the
// command or file, so the user is not approving a bare title.
function toolCallBody(toolCall, command) {
	const lines = [];
	if (toolCall.kind) {
		lines.push(`kind: \`${toolCall.kind}\``);
	}
	lines.push(`cwd: \`${workspaceCwd()}\``);
	if (command) {
		lines.push('', '```', `$ ${command}`, '```');
	}
	const detail = toolCallText(toolCall);
	if (detail && detail !== `$ ${command}`) {
		lines.push('', '```', detail, '```');
	}
	return lines.join('\n');
}

class OmpChatSessionContentProvider {
	constructor(catalog) {
		this.catalog = catalog;
		this.query = null;                      // shared session/list connection
		this.sessions = new Map();              // resource key -> OmpSession
		this.pendingOptions = new Map();        // resource key -> { mode, permissions }
		this.pendingConfirmations = new Map();  // approval id -> { resolve, key }
		this.titles = new Map();                // resource key -> agent-provided title
		this.onSessionCreated = null;           // (resource, sessionId) => void
		this.sessionIds = new Map();            // resource key -> omp sessionId (survives a handoff)
		this.names = new Map();                 // sessionId -> label from its first prompt
		this.nameIndex = null;                  // sessionId -> session files, newest first
		this.nameTried = new Set();             // nothing to name: do not re-read on every refresh
		this.chains = new Map();                // sessionId -> the session it continues
		this.keyAliases = new Map();            // old resource key -> canonical resource key
		this.suspendedTurns = new Map();        // key -> turn waiting on an approval click
		this.nextApprovalId = 1;
	}

	key(resource) {
		return resource.toString();
	}

	_key(resource) {
		let key = this.key(resource);
		const seen = new Set();
		while (this.keyAliases.has(key) && !seen.has(key)) {
			seen.add(key);
			key = this.keyAliases.get(key);
		}
		return key;
	}

	// A fresh session is re-keyed from omp:new-<n> to omp:<sessionId>. Move
	// every resource-keyed map and leave an alias so the in-flight request,
	// which still holds the old resource, resolves to the same state.
	rekey(resource, sessionId) {
		const from = this.key(resource);
		const target = vscode.Uri.parse(`${SESSION_SCHEME}:${sessionId}`);
		const to = this.key(target);
		if (from === to) {
			return target;
		}
		// Leave the old key valid: the approval card and any in-flight request
		// still carry the resource they were created with.
		this.keyAliases.set(from, to);
		for (const map of [this.pendingOptions, this.titles, this.sessionIds]) {
			if (map.has(from) && !map.has(to)) {
				map.set(to, map.get(from));
			}
		}
		for (const pending of this.pendingConfirmations.values()) {
			if (pending.key === from) {
				pending.key = to;
			}
		}
		const session = this.sessions.get(from);
		if (session) {
			this.sessions.set(to, session);
		}
		return target;
	}

	_sessionFor(resource) {
		return this.sessions.get(this._key(resource));
	}

	_permissionPolicy(resource) {
		return permissionPolicyId((this.pendingOptions.get(this._key(resource)) || {}).permissions);
	}

	async provideChatSessionContent(resource, token, context) {
		const key = this._key(resource);
		let session = this._sessionFor(resource);
		if (!session && sessionIdOf(resource)) {
			// A session omp already has on disk — the terminal's, or one from an
			// earlier window. Load it so both show the same conversation.
			try {
				session = await this._ensureSession(resource);
			} catch (err) {
				vscode.window.showErrorMessage(`${LOG} could not open that session: ${err.message}`);
			}
		}

		const options = Object.assign({}, this.pendingOptions.get(key) || {});
		if (session && session.sessionId) {
			const mode = session.optionGroup('mode');
			if (mode) {
				options[mode.id] = mode.selected;
			}
		}
		options.permissions = this._permissionPolicy(resource);

		const self = this;
		return {
			title: this.titles.get(key),
			history: session ? session.history : [],
			options,
			requestHandler: (request, chatContext, response, cancellationToken) =>
				self._handleRequest(resource, request, response, cancellationToken)
		};
	}

	async provideChatSessionProviderOptions() {
		const groups = [];
		try {
			const catalog = this.catalog.value || await this.catalog.load();
			if (catalog.mode) {
				const group = catalog.mode;
				groups.push({
					id: group.id,
					name: group.name,
					selected: { id: group.selected, name: group.selected },
					items: group.items.map(i => ({ id: i.id, name: i.name, description: i.description }))
				});
			}
		} catch (err) {
			vscode.window.showErrorMessage(`${LOG} could not read omp models: ${err.message}`);
		}
		groups.push({
			id: 'permissions',
			name: 'Permissions',
			kind: 'permissions',
			selected: { id: PERMISSION_ASK, name: PERMISSION_ITEMS[0].name },
			items: PERMISSION_ITEMS
		});
		return { optionGroups: groups };
	}

	async provideHandleOptionsChange(resource, updates) {
		const key = this._key(resource);
		const pending = this.pendingOptions.get(key) || {};
		const session = this.sessions.get(key);
		for (const update of updates) {
			const value = typeof update.value === 'string' ? update.value : (update.value && update.value.id);
			pending[update.optionId] = value;
			if (update.optionId === 'permissions') {
				// Client-side policy: omp has no permission config option, and the
				// grant is scoped to this VS Code session.
				if (session) {
					session.permissionPolicy = permissionPolicyId(value);
				}
				continue;
			}
			if (session && session.alive) {
				try {
					await session.setConfigOption(update.optionId, value);
				} catch (err) {
					vscode.window.showWarningMessage(`${LOG} could not set ${update.optionId} to ${value}: ${err.message}`);
				}
			}
		}
		this.pendingOptions.set(key, pending);
	}

	_sessionFile(sessionId) {
		if (!this.nameIndex) {
			this.nameIndex = sessionFileIndex(sessionStoreDir(config()));
		}
		let file = this.nameIndex.get(sessionId);
		if (!file) {
			this.nameIndex = sessionFileIndex(sessionStoreDir(config()));
			file = this.nameIndex.get(sessionId);
		}
		return file;
	}

	async _ensureSession(resource) {
		const key = this._key(resource);
		// A tab that handed its conversation to the terminal re-attaches to the same
		// omp session instead of quietly starting a new one.
		const resumeId = sessionIdOf(resource) || this.sessionIds.get(key);
		let session = this.sessions.get(key);
		if (session && session.alive) {
			return session;
		}
		// Two chat tabs on one omp session share one child: two processes writing
		// the same session file drops a turn.
		if (resumeId) {
			const open = [...this.sessions.values()].find(s => s.sessionId === resumeId && s.alive);
			if (open) {
				this.sessions.set(key, open);
				return open;
			}
		}
		if (session) {
			session.dispose();
		}
		session = new OmpSession();
		session.permissionPolicy = this._permissionPolicy(resource);
		this.sessions.set(key, session);
		let resumeCwd;
		if (resumeId) {
			const file = this._sessionFile(resumeId);
			resumeCwd = file ? sessionCwd(file) : '';
		}
		await session.start(this.pendingOptions.get(key), resumeId, resumeCwd);
		this.sessionIds.set(key, session.sessionId);
		// Do not re-key the chat item while a turn is in flight: the approval
		// card is bound to the resource it was rendered in and a swap can send
		// the click to a session with no pending confirmation.
		if (!resumeId && this.onSessionCreated) {
			this.onSessionCreated(resource, session.sessionId, false);
		}
		return session;
	}

	async listSessions() {
		this.query = this.query || new OmpQuery();
		const sessions = await this.query.list();
		// A window that opened a session and typed nothing leaves an empty shell
		// behind, and omp happily returns them: in one workspace 27 of the 50
		// listed sessions had never been messaged. Only skip the explicit zero, so
		// an omp that stops sending _meta still shows everything.
		return this._dropContinued(
			sessions.filter(s => !(s._meta && s._meta.messageCount === 0)));
	}

	// A forked conversation exists twice in the store, both copies with the same
	// title, and the ancestor cannot be opened on its own: session/load follows the
	// chain. Listing it is a second row for one conversation, so show only the head
	// — and only drop an ancestor whose successor is in this page, so nothing can
	// vanish behind omp's 50-row cap.
	_dropContinued(sessions) {
		if (!this.nameIndex) {
			this.nameIndex = sessionFileIndex(sessionStoreDir(config()));
		}
		const continued = new Set();
		for (const session of sessions) {
			if (this.chains.has(session.sessionId)) {
				if (this.chains.get(session.sessionId)) {
					continued.add(this.chains.get(session.sessionId));
				}
				continue;
			}
			const file = this.nameIndex.get(session.sessionId);
			const parent = file ? continuationOf(file) : '';
			this.chains.set(session.sessionId, parent);
			if (parent) {
				continued.add(parent);
			}
		}
		return continued.size ? sessions.filter(s => !continued.has(s.sessionId)) : sessions;
	}

	// Fill in the titles omp does not generate for ACP sessions, order preserved.
	// Mutates `sessions` so every caller shows the same label.
	async nameSessions(sessions) {
		const untitled = sessions.filter(s => !(s.title || '').trim() && !this.nameTried.has(s.sessionId));
		if (!untitled.length) {
			return sessions;
		}
		if (!this.nameIndex) {
			this.nameIndex = sessionFileIndex(sessionStoreDir(config()));
		}
		for (const session of untitled) {
			const remembered = this.names.get(session.sessionId);
			if (remembered) {
				session.title = remembered;
				continue;
			}
			const file = this.nameIndex.get(session.sessionId);
			const text = file ? firstUserText(file) : '';
			if (text) {
				session.title = text;
				this.names.set(session.sessionId, text);
			} else {
				this.nameTried.add(session.sessionId);
			}
		}
		return sessions;
	}

	// Hand the conversation to the terminal. The ACP session has to be released
	// first: two processes writing one session silently drops a turn.
	async handoff(resource) {
		const id = sessionIdOf(resource) || this.sessionIds.get(this._key(resource));
		if (!id) {
			return undefined;
		}
		const session = this._sessionFor(resource);
		if (session) {
			await session.close();
		}
		// Every tab showing this conversation shares one child; drop them all so
		// none keeps a dead handle.
		for (const [key, value] of [...this.sessions]) {
			if (value === session || value.sessionId === id) {
				this.sessions.delete(key);
			}
		}
		return id;
	}

	// omp re-sends the full accumulated content and locations on every status
	// update, so the body is buffered and written once, when the tool settles.
	_emitToolDetail(update, response, seen) {
		let entry = seen.get(update.toolCallId);
		if (!entry) {
			entry = { body: '', shown: '', anchors: new Set() };
			seen.set(update.toolCallId, entry);
		}

		for (const location of update.locations || []) {
			if (!location || !location.path || entry.anchors.has(location.path)) {
				continue;
			}
			entry.anchors.add(location.path);
			const uri = path.isAbsolute(location.path)
				? vscode.Uri.file(location.path)
				: vscode.Uri.joinPath(vscode.Uri.file(workspaceCwd()), location.path);
			response.anchor(uri, location.name);
		}

		const body = toolCallMarkdown(update);
		if (body.length > entry.body.length) {
			entry.body = body;
		}
		if (update.status === 'completed' || update.status === 'failed') {
			this._flushToolDetail(entry, response);
		}
	}

	_flushToolDetail(entry, response) {
		if (!entry.body || entry.body === entry.shown) {
			return;
		}
		entry.shown = entry.body;
		response.markdown(entry.body);
	}

	_flushTurnThoughts(turn) {
		if (!turn.thoughts || !turn.response) {
			return;
		}
		turn.response.markdown(`\n> **thinking**\n> ${turn.thoughts.trim().replace(/\r?\n/g, '\n> ')}\n`);
		turn.thoughts = '';
	}

	_flushTurnTools(turn) {
		if (!turn.response) {
			return;
		}
		for (const entry of turn.toolDetails.values()) {
			this._flushToolDetail(entry, turn.response);
		}
	}

	_pushToolInvocation(turn, update, force) {
		if (!vscode.ChatToolInvocationPart) {
			return false;                    // old workbench: keep markdown fallback
		}
		const settled = update.status === 'completed' || update.status === 'failed';
		const now = Date.now();
		if (!force && !settled && now - (turn.toolCardAt.get(update.toolCallId) || 0) < TOOL_CARD_INTERVAL_MS) {
			return true;
		}
		turn.toolCardAt.set(update.toolCallId, now);
		const label = update.title || update.name || update.toolCallId;
		const part = new vscode.ChatToolInvocationPart(toolCardName(update), update.toolCallId);
		part.invocationMessage = label;
		part.isComplete = settled;
		part.isConfirmed = true;
		part.isError = update.status === 'failed';
		part.enablePartialUpdate = true;
		if (settled) {
			part.pastTenseMessage = label;
		}
		turn.response.push(part);
		return true;
	}

	_renderTurnUpdate(turn, update) {
		if (!turn.response) {
			return;                          // suspended; drop updates until the click resumes
		}
		const response = turn.response;
		const settings = turn.settings;
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				this._flushTurnThoughts(turn);
				if (update.content && update.content.type === 'text') {
					turn.parts.push(new vscode.ChatResponseMarkdownPart(update.content.text));
					response.markdown(update.content.text);
				}
				break;
			case 'agent_thought_chunk':
				if (settings.showThoughts && update.content && update.content.type === 'text') {
					turn.thoughts += update.content.text;
				}
				break;
			case 'tool_call': {
				this._flushTurnThoughts(turn);
				if (!settings.showToolCalls) {
					break;
				}
				turn.toolStatus.set(update.toolCallId, update.status);
				if (!this._pushToolInvocation(turn, update, true)) {
					const line = `**${STATUS_GLYPH[update.status] || '•'} ${update.title || update.name || update.toolCallId}**`;
					response.markdown(`\n${line}\n`);
				}
				this._emitToolDetail(update, response, turn.toolDetails);
				break;
			}
			case 'tool_call_update': {
				if (!settings.showToolCalls || !update.status) {
					break;
				}
				const settled = update.status === 'completed' || update.status === 'failed';
				if (!this._pushToolInvocation(turn, update, settled)) {
					if (settled && turn.toolStatus.get(update.toolCallId) !== update.status) {
						turn.toolStatus.set(update.toolCallId, update.status);
						response.markdown(`${STATUS_GLYPH[update.status] || '•'} ${update.status}\n`);
					}
				}
				if (!settled) {
					const line = progressLine(update);
					const now = Date.now();
					if (line && now - (turn.toolProgressAt.get(update.toolCallId) || 0) >= PROGRESS_INTERVAL_MS) {
						turn.toolProgressAt.set(update.toolCallId, now);
						response.markdown(`\n> ${STATUS_GLYPH[update.status] || '•'} ${line}\n`);
					}
				}
				this._emitToolDetail(update, response, turn.toolDetails);
				break;
			}
			case 'usage_update':
				if (Number.isFinite(update.used)) {
					turn.contextUsed = update.used;
					response.usage({
						promptTokens: turn.contextUsed,
						completionTokens: turn.completionTokens,
						outputBuffer: settings.maxOutputTokens
					});
				}
				break;
			case 'session_info_update':
				if (update.title) {
					this.titles.set(turn.key, update.title);
				}
				break;
			default:
				break;
		}
	}

	_finishTurn(turn, result, error) {
		const session = turn.session;
		if (turn.response) {
			this._flushTurnThoughts(turn);
			this._flushTurnTools(turn);
		}
		if (error) {
			session.history.push(new vscode.ChatResponseTurn2(turn.parts, { stopReason: 'error', error }, SESSION_TYPE));
			if (turn.response) {
				turn.response.markdown(`\n\n**omp error:** ${error.message}`);
			}
			return;
		}
		session.history.push(new vscode.ChatResponseTurn2(
			turn.parts, { stopReason: (result && result.stopReason) || 'end_turn' }, SESSION_TYPE));
		const usage = result && result.usage;
		if (!usage || !turn.response) {
			return;
		}
		turn.completionTokens = usage.outputTokens ?? 0;
		// omp reports inputTokens as the *uncached* input only: the second turn
		// of a long conversation reports 16 while the context is 8k.
		const promptTokens = turn.contextUsed || (Number.isFinite(usage.totalTokens)
			? Math.max(0, usage.totalTokens - turn.completionTokens)
			: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0));
		turn.response.usage({
			promptTokens,
			completionTokens: turn.completionTokens,
			outputBuffer: turn.settings.maxOutputTokens
		});
	}

	_waitForTurn(turn) {
		turn.suspended = false;
		return Promise.race([
			turn.promptPromise.then(result => ({ result }), error => ({ error })),
			new Promise(resolve => { turn.suspendResolve = () => resolve({ suspended: true }); })
		]);
	}

	async _resumeTurn(turn, response, token) {
		if (!turn || !turn.promptPromise) {
			return;
		}
		turn.response = response;
		turn.token = token;
		turn.session.onUpdate = turn.render;
		turn.cancelDisposer = token.onCancellationRequested(() => turn.session.cancel());
		const outcome = await this._waitForTurn(turn);
		if (outcome.suspended) {
			if (turn.cancelDisposer) {
				turn.cancelDisposer.dispose();
				turn.cancelDisposer = null;
			}
			turn.response = null;
			this.suspendedTurns.set(turn.key, turn);
			return;
		}
		if (turn.cancelDisposer) {
			turn.cancelDisposer.dispose();
			turn.cancelDisposer = null;
		}
		if (outcome.error) {
			this._finishTurn(turn, undefined, outcome.error);
		} else {
			this._finishTurn(turn, outcome.result);
		}
		this._clearTurn(turn);
	}

	_clearTurn(turn) {
		if (turn.session.onUpdate === turn.render) {
			turn.session.onUpdate = () => { };
		}
		if (turn.session.onPermissionRequest === turn.permissionHandler) {
			turn.session.onPermissionRequest = null;
		}
		if (turn.cancelDisposer) {
			turn.cancelDisposer.dispose();
			turn.cancelDisposer = null;
		}
		for (const [id, pending] of [...this.pendingConfirmations]) {
			if (pending.turn !== turn) {
				continue;
			}
			this.pendingConfirmations.delete(id);
			if (turn.session._permissionSettle) {
				turn.session._permissionSettle(false);
			} else {
				pending.resolve(false);
			}
		}
		turn.session._permissionSettle = undefined;
		if (this.suspendedTurns.get(turn.key) === turn) {
			this.suspendedTurns.delete(turn.key);
		}
		const canonical = turn.session.sessionId &&
			this.key(vscode.Uri.parse(`${SESSION_SCHEME}:${turn.session.sessionId}`));
		if (canonical && turn.key !== canonical && this.onSessionCreated) {
			this.onSessionCreated(turn.resource, turn.session.sessionId, true);
		}
	}

	async _handleRequest(resource, request, response, token) {
		let key = this._key(resource);

		// A click on an inline approval card arrives as a *new* request carrying
		// the decision, so resolve the pending ACP permission instead of starting
		// another omp turn.
		const acceptedData = Array.isArray(request.acceptedConfirmationData) ? request.acceptedConfirmationData : [];
		const rejectedData = Array.isArray(request.rejectedConfirmationData) ? request.rejectedConfirmationData : [];
		console.log(`${LOG} request key=${key} kind=${acceptedData.length ? 'ACCEPTED' : rejectedData.length ? 'REJECTED' : 'prompt'}`);
		if (acceptedData.length || rejectedData.length) {
			const data = (acceptedData.length ? acceptedData : rejectedData)[0];
			const id = data && (typeof data === 'object' ? data.approvalId : data);
			const pending = id ? this.pendingConfirmations.get(id) : undefined;
			const session = this._sessionFor(resource);
			if (pending || (session && session._permissionSettle)) {
				if (id && pending) {
					this.pendingConfirmations.delete(id);
				}
				console.log(`${LOG} approval click reached the extension: ${acceptedData.length ? 'allow' : 'deny'} (${id || 'active request'})`);
				if (acceptedData.length && session) {
					// One Allow click is the session-level grant; subsequent tool
					// calls in this chat don't prompt. The Permissions picker can
					// switch back to Ask each time.
					session.permissionPolicy = 'allow';
				}
				if (session && session._permissionSettle) {
					session._permissionSettle(acceptedData.length > 0);
				} else if (pending) {
					pending.resolve(acceptedData.length > 0);
				}
				const turn = pending && pending.turn;
				if (turn) {
					await this._resumeTurn(turn, response, token);
				}
			} else {
				response.markdown('That approval has already expired — send the message again if omp is still waiting.');
			}
			return {};
		}

		const outstanding = [...this.pendingConfirmations].filter(([, pending]) => pending.key === key);
		if (outstanding.length) {
			const session = this._sessionFor(resource);
			for (const [id, pending] of outstanding) {
				this.pendingConfirmations.delete(id);
				if (session && session._permissionSettle) {
					session._permissionSettle(false);
				} else {
					pending.resolve(false);
				}
			}
			const suspended = this.suspendedTurns.get(key);
			if (suspended) {
				this._clearTurn(suspended);
			}
			response.markdown('A tool approval was still pending, so it was answered Deny. Send your message again.');
			return {};
		}

		let text = request.prompt || '';
		const attachments = (request.references || [])
			.map(ref => ref.value)
			.flat()
			.filter(v => v && typeof v.scheme === 'string')
			.map(uri => vscode.workspace.asRelativePath(uri, false));
		if (attachments.length) {
			text += `\n\n<attached_files>\n${attachments.map(p => `- ${p}`).join('\n')}\n</attached_files>`;
		}

		let session;
		try {
			session = await this._ensureSession(resource);
			key = this._key(resource);
		} catch (err) {
			const settings = config();
			const command = `${settings.path} ${buildOmpArgs(settings).join(' ')}`;
			const message = `omp failed to start: ${err.message}. Check \`omp-chat.path\` and that \`${command}\` works in a terminal.`;
			response.markdown(`**omp failed to start.**\n\n\`\`\`\n${err.message}\n\`\`\`\n\nCheck \`omp-chat.path\` and that \`${command}\` works in a terminal.`);
			return { errorDetails: { message } };
		}

		// session/load only fills the transcript for a session opened cold, so keep
		// our own as we go: a second tab opening this session needs it.
		session.history.push(new vscode.ChatRequestTurn(request.prompt || '', undefined, [], SESSION_TYPE, []));

		if (!this.names.get(session.sessionId) && request.prompt) {
			this.names.set(session.sessionId, shortenLabel(request.prompt));
		}

		const selectedModel = request.model && request.model.vendor === VENDOR && request.model.id;
		if (selectedModel) {
			const current = session.optionGroup('model');
			if (current && current.selected !== selectedModel) {
				try {
					await session.setConfigOption('model', selectedModel);
				} catch (err) {
					vscode.window.showWarningMessage(`${LOG} could not switch to ${selectedModel}: ${err.message}`);
				}
			}
		}

		const settings = config();
		if (request.model && Number.isFinite(request.model.maxOutputTokens)) {
			settings.maxOutputTokens = request.model.maxOutputTokens;
		}
		const turn = {
			resource,
			key,
			session,
			settings,
			response,
			token,
			parts: [],
			toolStatus: new Map(),
			toolDetails: new Map(),
			toolProgressAt: new Map(),   // toolCallId -> last progress line written
			toolCardAt: new Map(),       // toolCallId -> last native card update
			thoughts: '',
			contextUsed: 0,              // tokens in use, from omp's usage_update
			completionTokens: 0,
			promptPromise: null,
			suspendResolve: null,
			suspended: false,
			render: null,
			permissionHandler: null,
			cancelDisposer: null
		};
		turn.render = update => this._renderTurnUpdate(turn, update);
		session.onUpdate = turn.render;

		turn.permissionHandler = toolCall => new Promise(resolve => {
			const label = toolCall.title || toolCall.name || toolCall.kind;
			const approvalId = `${key}:${this.nextApprovalId++}`;
			console.log(`${LOG} permission requested for ${label || 'a tool'}: waiting for a click (${approvalId})`);
			this.pendingConfirmations.set(approvalId, { resolve, key, turn });
			const command = toolCall.rawInput && toolCall.rawInput.command;
			const body = `${toolCallBody(toolCall, command)}\n\nAllow grants every tool call in this chat session. Switch Permissions back to **Ask each time** to restore prompts.`;
			if (turn.response) {
				turn.response.push(new vscode.ChatResponseConfirmationPart(
					`omp wants to run: ${label || 'a tool'}`,
					body,
					{ approvalId },
					['Allow for session', 'Deny']
				));
			}
			// End this chat turn while omp waits. VS Code rejects a confirmation
			// click as "Request already in progress" if the session still has a
			// pending request, so the click has to arrive as a fresh turn.
			if (!turn.suspended) {
				turn.suspended = true;
				if (turn.suspendResolve) {
					turn.suspendResolve();
				}
			}
		});
		session.onPermissionRequest = turn.permissionHandler;

		turn.cancelDisposer = token.onCancellationRequested(() => session.cancel());
		turn.promptPromise = session.prompt(text);
		const outcome = await this._waitForTurn(turn);
		if (outcome.suspended) {
			if (turn.cancelDisposer) {
				turn.cancelDisposer.dispose();
				turn.cancelDisposer = null;
			}
			turn.response = null;
			this.suspendedTurns.set(key, turn);
			console.log(`${LOG} turn suspended for approval; the click will resume it`);
			return {};
		}
		if (turn.cancelDisposer) {
			turn.cancelDisposer.dispose();
			turn.cancelDisposer = null;
		}
		if (outcome.error) {
			this._finishTurn(turn, undefined, outcome.error);
		} else {
			this._finishTurn(turn, outcome.result);
		}
		this._clearTurn(turn);
		return {};
	}

	dispose() {
		for (const session of this.sessions.values()) {
			session.dispose();
		}
		this.sessions.clear();
		if (this.query) {
			this.query.dispose();
			this.query = null;
		}
	}
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function sessionLabel(session) {
	const title = (session.title || '').trim();
	return title || `omp session ${session.sessionId.slice(0, 8)}`;
}

function sessionAge(iso) {
	const then = Date.parse(iso);
	if (!Number.isFinite(then)) {
		return '';
	}
	const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
	if (minutes < 1) {
		return 'just now';
	}
	if (minutes < 60) {
		return `${minutes}m ago`;
	}
	const hours = Math.round(minutes / 60);
	return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function shellArgument(value) {
	return /[\s"&|^<>]/.test(value) ? `"${value}"` : value;
}

function activate(context) {
	console.log(`${LOG} activated in the ${vscode.env.remoteName || 'local'} extension host ` +
		`(${vscode.workspace.workspaceFolders?.length ?? 0} folder(s), vscode ${vscode.version})`);
	const catalog = new Catalog(context.globalState);
	const provider = new OmpChatSessionContentProvider(catalog);
	const settingsView = new OmpSettingsViewProvider(context.extensionUri, {
		getState: async () => {
			const settings = config();
			const presets = await readModelPresets(settings);
			const values = {};
			for (const field of SETTING_FIELDS) {
				values[field.key] = settings[field.key];
			}
			const state = {
				presets,
				preset: settings.preset,
				settings: values,
				fields: SETTING_FIELDS,
				profile: settings.profile
			};
			if (settings.preset && !presets.includes(settings.preset)) {
				state.warning = `Preset "${settings.preset}" is not available in this profile.`;
			}
			return state;
		},
		setPreset: async value => {
			if (typeof value !== 'string') {
				return;
			}
			await updateOmpChatSetting('preset', value);
			catalog.refresh();
		},
		setSetting: async (key, value) => {
			if (!SETTING_FIELDS.some(field => field.key === key) || typeof value !== 'boolean') {
				return;
			}
			await updateOmpChatSetting(key, value);
		},
		refreshCatalog: () => catalog.refresh()
	});
	const iconPath = context.extensionUri
		? vscode.Uri.joinPath(context.extensionUri, 'media', 'pi.svg')
		: new vscode.ThemeIcon('symbol-parameter');

	// registerChatSessionContentProvider only needs a default participant
	// descriptor. Registering the deprecated Chat Participant API would make
	// VS Code surface the "Replace Chat Participant" migration warning; native
	// omp sessions route through the content provider's requestHandler instead.
	const defaultParticipant = {
		id: SESSION_TYPE,
		name: 'omp',
		description: 'omp agent harness (ACP over stdio)',
		iconPath
	};

	// The list is omp's own: every session for this workspace, whoever wrote it
	// last. Opening an entry loads it into the chat, which is also how a terminal
	// conversation is imported.
	const refresh = async token => {
		let sessions;
		try {
			sessions = await provider.listSessions();
			sessions = await provider.nameSessions(sessions);
		} catch (err) {
			vscode.window.showErrorMessage(`${LOG} could not list omp sessions: ${err.message}`);
			return;
		}
		const items = [];
		for (const session of sessions) {
			if (token && token.isCancellationRequested) {
				return;
			}
			const item = controller.createChatSessionItem(
				vscode.Uri.parse(`${SESSION_SCHEME}:${session.sessionId}`), sessionLabel(session));
			item.iconPath = iconPath;
			item.description = sessionAge(session.updatedAt);
			item.tooltip = `${sessionLabel(session)}\n${session.sessionId}\n` +
				`${(session._meta && session._meta.messageCount) || 0} messages, ${sessionAge(session.updatedAt)}`;
			const then = Date.parse(session.updatedAt);
			if (Number.isFinite(then)) {
				item.timing = { created: then, lastRequestStarted: then, lastRequestEnded: then };
			}
			items.push(item);
		}
		controller.items.replace(items);
	};

	const controller = vscode.chat.createChatSessionItemController(SESSION_TYPE, refresh);
	controller.newChatSessionItemHandler = () => {
		const item = controller.createChatSessionItem(
			vscode.Uri.parse(`${SESSION_SCHEME}:${NEW_SESSION_PREFIX}${Date.now()}`), 'New omp session');
		item.iconPath = iconPath;
		controller.items.add(item);
		return item;
	};
	// Once omp names a fresh session, re-key the entry so it survives a reload and
	// can be handed to the terminal.
	provider.onSessionCreated = (resource, sessionId, rekeyNow = true) => {
		provider.rekey(resource, sessionId);
		if (!rekeyNow) {
			return;                          // swap the item once the turn settles
		}
		const previous = controller.items.get(resource);
		if (!previous) {
			return;
		}
		const item = controller.createChatSessionItem(
			vscode.Uri.parse(`${SESSION_SCHEME}:${sessionId}`), previous.label);
		item.iconPath = previous.iconPath;
		item.legacyResource = resource;
		controller.items.add(item);
		controller.items.delete(resource);
	};

	const pickSession = async () => {
		let sessions;
		try {
			sessions = await provider.listSessions();
			sessions = await provider.nameSessions(sessions);
		} catch (err) {
			vscode.window.showErrorMessage(`${LOG} could not list omp sessions: ${err.message}`);
			return undefined;
		}
		return vscode.window.showQuickPick(
			sessions.map(s => ({ label: sessionLabel(s), description: sessionAge(s.updatedAt), detail: s.sessionId, session: s })),
			{ placeHolder: 'Pick an omp session', matchOnDetail: true });
	};

	const openInTerminal = vscode.commands.registerCommand('omp-chat.openInTerminal', async resource => {
		let target = resource && resource.scheme ? resource : undefined;
		if (!target) {
			const picked = await pickSession();
			if (!picked) {
				return;
			}
			target = vscode.Uri.parse(`${SESSION_SCHEME}:${picked.session.sessionId}`);
		}
		const sessionId = await provider.handoff(target);
		if (!sessionId) {
			vscode.window.showInformationMessage(`${LOG} this chat has no omp session yet — send it a message first.`);
			return;
		}
		const settings = config();
		const terminal = vscode.window.createTerminal({ name: `omp ${sessionId.slice(0, 8)}`, cwd: workspaceCwd() });
		terminal.show();
		terminal.sendText(`${shellArgument(settings.path)} -r ${sessionId}` +
			(settings.profile ? ` --profile ${shellArgument(settings.profile)}` : ''));
		await refresh(new vscode.CancellationTokenSource().token);
	});

	const refreshSessions = vscode.commands.registerCommand('omp-chat.refreshSessions',
		() => refresh(new vscode.CancellationTokenSource().token));

	context.subscriptions.push(
		controller,
		openInTerminal,
		refreshSessions,
		vscode.chat.registerChatSessionContentProvider(SESSION_TYPE, provider, defaultParticipant),
		vscode.window.registerWebviewViewProvider('omp.settings', settingsView, {
			webviewOptions: { retainContextWhenHidden: true }
		}),
		settingsView,
		vscode.lm.registerLanguageModelChatProvider(VENDOR, new OmpLanguageModelProvider(catalog)),
		{ dispose: () => provider.dispose() },
		{ dispose: () => catalog.dispose() }
	);

	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
		settingsView.refresh();
		if (event.affectsConfiguration('omp-chat.preset') || event.affectsConfiguration('omp-chat.profile')) {
			catalog.refresh();
		}
	}));

	// Warm the catalog so the model picker is populated on first open.
	catalog.load().then(
		() => console.log(`${LOG} catalog ready`),
		err => console.error(`${LOG} catalog failed: ${err.message}`)
	);
}

function deactivate() { }

module.exports = {
	activate, deactivate, progressLine, diffBlock,
	buildOmpArgs, readModelPresets, updateOmpChatSetting
};
