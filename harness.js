'use strict';
// Throwaway harness: drives extension.js against a real `omp acp` child with a stubbed `vscode` API.
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

const calls = { warnings: [], terminals: [] };
const commands = new Map();

const settings = new Map([['showThoughts', true]]);
const configTargets = new Map();
class Uri {
	constructor(scheme, fsPath) { this.scheme = scheme; this.path = fsPath; this._fsPath = fsPath; this.toString = () => `${scheme}://${fsPath}`; }
	static file(p) { return new Uri('file', p); }
	static parse(s) { const [scheme, ...rest] = s.split(':'); return new Uri(scheme, rest.join(':')); }
	static joinPath(uri, ...parts) {
		const base = typeof uri === 'string' ? uri : uri.path;
		return new Uri('file', path.posix.join(base.replace(/\\/g, '/'), ...parts));
	}
	get fsPath() { return this._fsPath; }
}

const vscodeStub = {
	__webviewMessages: [],
	Uri,
	ThemeIcon: class { constructor(id) { this.id = id; } },
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	EventEmitter: class {
		constructor() {
			this._listeners = [];
			this.event = listener => {
				this._listeners.push(listener);
				return { dispose: () => { this._listeners = this._listeners.filter(f => f !== listener); } };
			};
		}
		fire(value) { for (const listener of [...this._listeners]) { listener(value); } }
		dispose() { this._listeners.length = 0; }
	},
	workspace: {
		workspaceFolders: [{ uri: Uri.file(process.cwd()), name: 'ws', index: 0 }],
		asRelativePath: (uriOrPath, includeWorkspaceFolder) => {
			const value = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
			const rel = path.relative(process.cwd(), value).replace(/\\/g, '/');
			return includeWorkspaceFolder ? `ws/${rel}` : rel;
		},
		getConfiguration: () => ({
			get: (key, def) => (settings.has(key) ? settings.get(key) : def),
			update: async (key, value, target) => {
				settings.set(key, value);
				configTargets.set(key, target);
			}
		}),
		onDidChangeConfiguration: () => ({ dispose() { } }),
		fs: {
			readFile: async uri => fs.promises.readFile(uri.fsPath),
			writeFile: async (uri, bytes) => fs.promises.writeFile(uri.fsPath, bytes),
			createDirectory: async uri => fs.promises.mkdir(uri.fsPath, { recursive: true })
		}
	},
	env: { remoteName: undefined },
	window: {
		showWarningMessage: async (msg, opts, ...items) => {
			calls.warnings.push({ msg, detail: opts && opts.detail, items });
			console.log(`\n[APPROVAL PROMPT] ${msg}\n  detail: ${JSON.stringify(opts && opts.detail)}\n  options: ${items.join(' | ')}`);
			return items[0];
		},
		showErrorMessage: async msg => console.log(`[error message] ${msg}`),
		showInformationMessage: async msg => console.log(`[info message] ${msg}`),
		showQuickPick: async items => items[0],
		createTerminal: options => {
			const record = { options, text: undefined };
			calls.terminals.push(record);
			return { show: () => { }, sendText: text => { record.text = text; }, dispose: () => { } };
		},
		registerWebviewViewProvider: (viewId, provider, options) => {
			console.log(`[registered] webview view=${viewId} retain=${options && options.webviewOptions.retainContextWhenHidden}`);
			vscodeStub.__webviewProvider = provider;
			vscodeStub.__webviewView = {
				webview: {
					cspSource: 'vscode-webview:',
					asWebviewUri: uri => Uri.file(uri.fsPath),
					html: '',
					onDidReceiveMessage: handler => {
						vscodeStub.__onWebviewMessage = handler;
						return { dispose() { } };
					},
					postMessage: async message => { vscodeStub.__webviewMessages.push(message); }
				},
				onDidDispose: () => ({ dispose() { } }),
				show: () => { }
			};
			return { dispose() { } };
		}
	},
	lm: {
		registerLanguageModelChatProvider: (vendor, provider) => {
			console.log(`[registered] language model provider vendor=${vendor}`);
			vscodeStub.__lmProvider = provider;
			return { dispose() { } };
		}
	},
	LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
	LanguageModelTextPart: class {
		constructor(value) { this.value = value; }
	},
	ChatResponseConfirmationPart: class {
		constructor(title, message, data, buttons) { this.title = title; this.message = message; this.data = data; this.buttons = buttons; }
	},
	ChatToolInvocationPart: class {
		constructor(toolName, toolCallId, errorMessage) { Object.assign(this, { toolName, toolCallId, errorMessage }); }
	},
	ChatResponseMarkdownPart: class {
		constructor(value) { this.value = value; }
	},
	ChatRequestTurn: class {
		constructor(prompt, command, references, participant, toolReferences) {
			Object.assign(this, { prompt, command, references, participant, toolReferences });
		}
	},
	ChatResponseTurn2: class {
		constructor(response, result, participant) { Object.assign(this, { response, result, participant }); }
	},
	CancellationTokenSource: class {
		constructor() {
			this.token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) };
		}
		dispose() { }
	},
	commands: {
		registerCommand: (id, handler) => {
			commands.set(id, handler);
			return { dispose() { } };
		}
	},
	chat: {
		createChatParticipant: (id, handler) => {
			vscodeStub.__participantCreated = id;
			return { id, handler, iconPath: undefined, dispose() { } };
		},
		registerChatSessionContentProvider: (scheme, provider, participant) => {
			console.log(`[registered] scheme=${scheme} participant=${participant.id}`);
			vscodeStub.__provider = provider;
			return { dispose() { } };
		},
		createChatSessionItemController: (type, refreshHandler) => {
			const items = new Map();
			items.replace = list => { items.clear(); for (const i of list) { items.set(String(i.resource), i); } };
			items.add = item => { items.set(String(item.resource), item); };
			items.delete = resource => { Map.prototype.delete.call(items, String(resource)); };
			items.get = resource => Map.prototype.get.call(items, String(resource));
			const controller = {
				id: type,
				refreshHandler,
				items,
				createChatSessionItem: (resource, label) => ({ resource, label }),
				dispose() { }
			};
			console.log(`[registered] session controller type=${type}`);
			vscodeStub.__controller = controller;
			return controller;
		}
	}
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') { return vscodeStub; }
	return origLoad.apply(this, arguments);
};

const ext = require(path.join(__dirname, 'omp-chat', 'extension.js'));
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) };

(async () => {
	const store = new Map();
	ext.activate({
		subscriptions: [],
		extensionUri: path.join(__dirname, 'omp-chat'),
		globalState: {
			get: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
			update: async (key, value) => { store.set(key, value); }
		}
	});

	const manifest = require(path.join(__dirname, 'omp-chat', 'package.json'));
	if (manifest.contributes.chatParticipants || manifest.activationEvents.includes('onChatParticipant:omp')) {
		throw new Error('deprecated chat participant contribution is still declared');
	}
	if (vscodeStub.__participantCreated) {
		throw new Error(`deprecated chat participant API was used: ${vscodeStub.__participantCreated}`);
	}
	// The settings view is a stable webview; drive its protocol without a browser.
	// Do this while the initial catalog load is in flight so the synthetic preset
	// never reaches an ACP child.
	const settingsView = vscodeStub.__webviewProvider;
	if (!settingsView) { throw new Error('settings webview provider never registered'); }
	settingsView.resolveWebviewView(vscodeStub.__webviewView, {}, token);
	for (let i = 0; i < 100 && !vscodeStub.__webviewMessages.length; i++) {
		await new Promise(r => setTimeout(r, 50));
	}
	const firstState = vscodeStub.__webviewMessages[0];
	if (!firstState || firstState.type !== 'state' || !Array.isArray(firstState.presets) ||
		typeof firstState.preset !== 'string' || !firstState.fields || firstState.fields.length !== 2 ||
		!firstState.settings || !('showThoughts' in firstState.settings) ||
		!('showToolCalls' in firstState.settings)) {
		throw new Error(`unexpected settings state: ${JSON.stringify(firstState)}`);
	}
	const viewHtml = vscodeStub.__webviewView.webview.html;
	if (!viewHtml.includes('settings-panel.js') || !viewHtml.includes('Content-Security-Policy')) {
		throw new Error(`settings webview html is missing its script or CSP: ${JSON.stringify(viewHtml)}`);
	}
	console.log(`\n=== SETTINGS VIEW === provider registered | fields=${firstState.fields.length} | presets=${firstState.presets.length}`);

	await vscodeStub.__onWebviewMessage({ type: 'selectPreset', value: 'harness-preset' });
	if (settings.get('preset') !== 'harness-preset' || configTargets.get('preset') !== 2) {
		throw new Error('selectPreset did not write the workspace preset setting');
	}
	const staleState = [...vscodeStub.__webviewMessages].reverse().find(m => m.type === 'state');
	if (!staleState || staleState.preset !== 'harness-preset' ||
		staleState.warning !== 'Preset "harness-preset" is not available in this profile.') {
		throw new Error(`stale preset warning missing: ${JSON.stringify(staleState && staleState.warning)}`);
	}
	await vscodeStub.__onWebviewMessage({ type: 'setSetting', key: 'showThoughts', value: true });
	await vscodeStub.__onWebviewMessage({ type: 'setSetting', key: 'showToolCalls', value: false });
	if (settings.get('showThoughts') !== true || settings.get('showToolCalls') !== false) {
		throw new Error('setSetting did not write the display settings');
	}
	await vscodeStub.__onWebviewMessage({ type: 'setSetting', key: 'not-a-setting', value: true });
	if (settings.has('not-a-setting')) {
		throw new Error('an unknown setting key was written');
	}
	console.log('synthetic preset selected, display settings toggled, unknown key ignored');
	settings.set('path', 'omp-does-not-exist-for-harness');
	vscodeStub.__webviewMessages.length = 0;
	await settingsView.refresh();
	const errorMessage = vscodeStub.__webviewMessages.find(m => m.type === 'error');
	if (!errorMessage || typeof errorMessage.message !== 'string' || !errorMessage.message) {
		throw new Error('a failed preset lookup did not reach the panel as an error');
	}
	settings.delete('path');
	console.log('stale preset warning and preset lookup error surfaced in the panel');
	// Restore the values the ACP checks below assume.
	settings.set('preset', '');
	settings.set('showThoughts', true);
	settings.set('showToolCalls', true);

	const argCases = [
		[{ args: ['acp'], preset: 'p1' }, ['acp', '--preset', 'p1']],
		[{ args: ['acp', '--preset', 'old'], preset: 'p1' }, ['acp', '--preset', 'p1']],
		[{ args: ['acp', '--preset=new'], preset: 'p1' }, ['acp', '--preset', 'p1']],
		[{ args: ['acp', '--preset', 'manual'], preset: '' }, ['acp', '--preset', 'manual']],
		[{ args: ['acp', '--preset', 'old', '--preset=new', 'keep'], preset: 'p1' }, ['acp', 'keep', '--preset', 'p1']]
	];
	for (const [input, expected] of argCases) {
		const original = [...input.args];
		const actual = ext.buildOmpArgs(input);
		if (JSON.stringify(actual) !== JSON.stringify(expected) ||
			JSON.stringify(input.args) !== JSON.stringify(original)) {
			throw new Error(`buildOmpArgs failed for ${JSON.stringify(input)}: ${JSON.stringify(actual)}`);
		}
	}
	console.log(`buildOmpArgs: ${argCases.length}/${argCases.length} cases passed`);
	await new Promise(r => setTimeout(r, 12000));
	const provider = vscodeStub.__provider;
	if (!provider) { throw new Error('content provider never registered'); }
	const lmProvider = vscodeStub.__lmProvider;
	if (!lmProvider) { throw new Error('language model provider never registered'); }
	const models = await lmProvider.provideLanguageModelChatInformation({ silent: false }, token);
	console.log('\n=== LANGUAGE MODEL PROVIDER ===');
	for (const m of models) {
		console.log(`  ${m.id} | ${m.name} | family=${m.family} target=${m.targetChatSessionType} in=${m.maxInputTokens} out=${m.maxOutputTokens} tools=${m.capabilities.toolCalling}`);
	}
	if (!models.length) { throw new Error('provider listed no models'); }
	const contexts = new Set(models.map(m => m.maxInputTokens));
	if (models.length > 1 && contexts.size === 1) {
		throw new Error('all models report the same context window');
	}
	calls.firstModel = models[0].id;
	console.log(`  provideTokenCount -> ${await lmProvider.provideTokenCount(models[0], 'x'.repeat(400), token)}`);

	const opts = await provider.provideChatSessionProviderOptions();
	console.log('\n=== OPTION GROUPS ===');
	for (const g of opts.optionGroups) {
		console.log(`${g.id} (${g.name}) selected=${g.selected && g.selected.id} items=${g.items.length}`);
		console.log('   first 3:', g.items.slice(0, 3).map(i => i.id).join(', '));
	}

	const created = await vscodeStub.__controller.newChatSessionItemHandler(
		{ request: { prompt: '' }, inputState: {} }, token);
	const resource = created.resource;
	const session = await provider.provideChatSessionContent(resource, token, { inputState: {} });
	console.log('\n=== SESSION ===', 'history:', session.history.length, 'options:', JSON.stringify(session.options), 'requestHandler:', typeof session.requestHandler);

	const chunks = [];
	const confirmations = [];
	const toolParts = [];
	const anchors = [];
	const response = {
		markdown: v => chunks.push(v),
		progress: v => chunks.push(`(progress ${v})`),
		anchor: (uri, title) => anchors.push({ uri: String(uri), title }),
		reference: () => { }, button: () => { }, filetree: () => { },
		push: part => {
			if (part && part.buttons) {
				confirmations.push(part);
			} else if (part instanceof vscodeStub.ChatToolInvocationPart) {
				toolParts.push(part);
			}
		},
		usage: u => usages.push(u)
	};
	const usages = [];

	// The first request returns as soon as a card is shown. Each click is a new
	// request that resumes the suspended ACP turn and may show another card.
	async function runTurn(request, button, from) {
		let seen = from || 0;
		await session.requestHandler(request, {}, response, token);
		while (confirmations.length > seen) {
			const card = confirmations[seen++];
			const decision = button === 'Allow'
				? { acceptedConfirmationData: [card.data] }
				: { rejectedConfirmationData: [card.data] };
			await session.requestHandler(
				Object.assign({ prompt: '', references: [], toolReferences: [], command: undefined, model: {} }, decision),
				{}, response, token);
			console.log(`[clicked ${button}] ${card.title}`);
		}
		return seen - (from || 0);
	}
	const request = {
		prompt: 'List the files in this folder with the bash tool, then tell me the count.',
		references: [], toolReferences: [], command: undefined,
		model: { vendor: 'omp', id: calls.firstModel, name: calls.firstModel }
	};
	console.log('\n=== REQUEST (approval expected inline) ===');
	const cards = await runTurn(request, 'Allow');
	if (!cards) { throw new Error('no inline confirmation card appeared'); }
	console.log('inline card:', JSON.stringify({ title: confirmations[0].title, buttons: confirmations[0].buttons }));
	if (!confirmations[0].data || !confirmations[0].data.approvalId) {
		throw new Error('inline card did not carry an approval id');
	}
	console.log('card body:\n' + confirmations[0].message);
	const childCwd = provider._sessionFor(resource).conn.opts.cwd;
	if (childCwd !== process.cwd()) {
		throw new Error(`ACP child cwd is not the absolute workspace path: ${childCwd}`);
	}
	if (!toolParts.length || !toolParts.some(p => p.isComplete)) {
		throw new Error('no completed native tool card was emitted');
	}
	console.log('native tool cards:', toolParts.length, '| complete:', toolParts.filter(p => p.isComplete).length);
	console.log('cards:', cards, '| parts:', chunks.length, '| anchors:', anchors.length);
	console.log('--- rendered ---');
	console.log(chunks.join(''));
	console.log('--- end ---');

	// omp can ask for several tools at once. Only one prompt may be active at a
	// time; otherwise the later card has no response stream and omp waits forever.
	const serialSession = provider._sessionFor(resource);
	serialSession.permissionPolicy = 'prompt';
	const asks = [];
	serialSession.onPermissionRequest = toolCall => new Promise(resolve => {
		asks.push({ title: toolCall.title, resolve });
	});
	const permissionOptions = [
		{ kind: 'allow_once', optionId: 'allow' },
		{ kind: 'reject_once', optionId: 'deny' }
	];
	const firstPermission = serialSession._handlePermission({
		toolCall: { title: 'first' }, options: permissionOptions
	});
	const secondPermission = serialSession._handlePermission({
		toolCall: { title: 'second' }, options: permissionOptions
	});
	await new Promise(r => setTimeout(r, 20));
	if (asks.length !== 1) {
		throw new Error(`permission prompts not serialized: ${asks.length} active`);
	}
	asks[0].resolve(true);
	await new Promise(r => setTimeout(r, 20));
	if (asks.length !== 2) {
		throw new Error('second permission prompt did not start after the first resolved');
	}
	asks[1].resolve(false);
	const [firstAnswer, secondAnswer] = await Promise.all([firstPermission, secondPermission]);
	if (firstAnswer.outcome.optionId !== 'allow' || secondAnswer.outcome.optionId !== 'deny') {
		throw new Error('wrong permission outcomes');
	}
	serialSession.onPermissionRequest = null;
	console.log('concurrent permission prompts serialized: OK');

	// second turn in the same session proves the process is reused and history persists
	chunks.length = 0;
	console.log('\n=== SECOND REQUEST (same session) ===');
	await session.requestHandler({ prompt: 'What was the count you just reported? Answer in one short sentence.', references: [], toolReferences: [], command: undefined, model: { vendor: 'omp', id: calls.firstModel } }, {}, response, token);
	console.log(chunks.join(''));

	// the session-level permissions picker must replace the inline card
	chunks.length = 0;
	await provider.provideHandleOptionsChange(resource, [{ optionId: 'permissions', value: { id: 'allow' } }]);
	console.log('\n=== THIRD REQUEST (permissions=allow, no card expected) ===');
	console.log('policy now:', provider._permissionPolicy(resource));
	const before = confirmations.length;
	await session.requestHandler({ prompt: 'Count the markdown files in this folder with the bash tool. Answer in one short sentence.', references: [], toolReferences: [], command: undefined, model: { vendor: 'omp', id: calls.firstModel } }, {}, response, token);
	console.log(chunks.join(''));
	if (confirmations.length !== before) { throw new Error('a card appeared despite permissions=allow'); }
	console.log('no inline card with permissions=allow: OK');

	// Deny must answer omp with reject_once and still let the turn finish
	chunks.length = 0;
	await provider.provideHandleOptionsChange(resource, [{ optionId: 'permissions', value: { id: 'ask' } }]);
	console.log('\n=== FOURTH REQUEST (Deny) ===');
	const denyFrom = confirmations.length;
	const denyRequest = {
		prompt: 'Count the lines of AGENTS.md by running wc -l with the bash tool. Report the number.',
		references: [], toolReferences: [], command: undefined,
		model: { vendor: 'omp', id: calls.firstModel }
	};
	const denied = await runTurn(denyRequest, 'Deny', denyFrom);
	console.log(chunks.join(''));
	if (!denied) { throw new Error('expected an approval card to deny'); }
	console.log(`denied ${denied} card(s), turn ended: OK`);

	// The real UI can deliver the click after the original request handler has
	// stopped waiting. Resolve the permission from the session state so a late
	// click still reaches omp.
	console.log('\n=== LATE CLICK ===');
	chunks.length = 0;
	const lateFrom = confirmations.length;
	const lateTurn = session.requestHandler({ prompt: 'Count the lines of AGENTS.md by running wc -l with the bash tool. Report the number.', references: [], toolReferences: [], command: undefined, model: { vendor: 'omp', id: calls.firstModel } }, {}, response, token);
	while (confirmations.length === lateFrom) {
		await new Promise(r => setTimeout(r, 50));
	}
	const lateCard = confirmations[lateFrom];
	const lateSession = provider._sessionFor(resource);
	if (!lateSession || !lateSession._permissionSettle) {
		throw new Error('no session-level approval hook while the card is pending');
	}
	await session.requestHandler(
		Object.assign({ prompt: '', references: [], toolReferences: [], command: undefined, model: {} },
			{ acceptedConfirmationData: [lateCard.data] }),
		{}, response, token);
	await lateTurn;
	console.log('late click resolved the pending permission: OK');

	// --- session list, resume, handoff ------------------------------------------------
	const sessionId = (provider._sessionFor(resource) || {}).sessionId;
	if (!sessionId) { throw new Error('no omp session id after four turns'); }
	console.log(`\n=== SESSION LIST === (current omp session ${sessionId})`);
	await vscodeStub.__controller.refreshHandler(token);
	console.log(`controller items: ${vscodeStub.__controller.items.size}`);
	for (const [key, item] of [...vscodeStub.__controller.items].slice(0, 3)) {
		console.log(`  ${key} label="${item.label}" desc=${item.description}`);
	}
	const live = [...vscodeStub.__controller.items.values()].find(i => String(i.resource).includes(sessionId));
	const named = [...vscodeStub.__controller.items.values()].filter(i => !/^omp session /.test(i.label));
	console.log(`  live label="${live && live.label}" | named: ${named.length}/${vscodeStub.__controller.items.size}`);
	if (!live || /^omp session /.test(live.label)) {
		throw new Error('the live session is still labelled by its id');
	}
	if (!live.label.startsWith('List the files in this folder')) {
		throw new Error(`live session labelled from the wrong text: ${live.label}`);
	}
	if (named.length < 3) {
		throw new Error('untitled sessions were not named from their first message');
	}
	console.log(`  e.g. ${named.slice(0, 3).map(i => `"${i.label}"`).join(', ')}`);

	const unfiltered = await provider.query.list();
	const filtered = await provider.listSessions();
	const empties = unfiltered.filter(s => s._meta && s._meta.messageCount === 0);
	const shown = new Set(filtered.map(s => s.sessionId));
	const hidden = unfiltered.filter(s => !(s._meta && s._meta.messageCount === 0) && !shown.has(s.sessionId));
	console.log(`  omp returned ${unfiltered.length}: ${empties.length} never messaged, ${hidden.length} chain ancestors, showing ${filtered.length}`);
	// nothing may disappear unless a listed session continues it
	const unjustified = hidden.filter(h => !filtered.some(l => provider.chains.get(l.sessionId) === h.sessionId));
	if (unjustified.length) {
		throw new Error(`hidden without a successor in the list: ${unjustified.map(h => h.sessionId.slice(0, 8)).join(', ')}`);
	}
	// and one conversation must not occupy two rows
	const doubled = filtered.filter(s => provider.chains.get(s.sessionId) && shown.has(provider.chains.get(s.sessionId)));
	if (doubled.length) {
		throw new Error(`a continued session is still listed: ${doubled.map(s => s.sessionId.slice(0, 8)).join(', ')}`);
	}
	if (hidden.length) {
		const headOf = h => {
			const head = filtered.find(l => provider.chains.get(l.sessionId) === h.sessionId);
			return head ? head.sessionId.slice(0, 8) : '?';
		};
		console.log(`  deduped: ${hidden.map(h => `${h.sessionId.slice(0, 8)}→${headOf(h)}`).join(', ')}`);
	}

	// a second tab opening the same conversation must see its history
	const reopened = await provider.provideChatSessionContent(Uri.parse(`omp:${sessionId}`), token, { inputState: {} });
	console.log(`\n=== RESUME omp:${sessionId.slice(0, 8)} === history: ${reopened.history.length} turn(s)`);
	for (const turn of reopened.history.slice(0, 4)) {
		const text = turn.prompt || (turn.response || []).map(p => p.value).join('');
		console.log(`  [${turn.prompt ? 'user' : 'agent'}] ${text.trim().slice(0, 90).replace(/\r?\n/g, ' ')}`);
	}
	if (reopened.history.length < 4) { throw new Error('resumed history looks too short'); }
	if (!reopened.history.some(t => (t.prompt || '').includes('markdown files'))) {
		throw new Error('resumed history is missing the earlier user message');
	}
	if (provider._sessionFor(Uri.parse(`omp:${sessionId}`)) !== provider._sessionFor(resource)) {
		throw new Error('opening the same omp session twice started a second ACP child');
	}

	// Handoff closes the ACP session, so no approval may still be pending.
	const sessionBeforeHandoff = provider._sessionFor(resource);
	if (sessionBeforeHandoff && sessionBeforeHandoff._permissionSettle) {
		sessionBeforeHandoff._permissionSettle(false);
	}

	await commands.get('omp-chat.openInTerminal')(Uri.parse(`omp:${sessionId}`));
	console.log('\n=== HANDOFF ===');
	console.log('terminals:', JSON.stringify(calls.terminals.map(t => ({ name: t.options.name, text: t.text }))));
	if (!calls.terminals.length || !calls.terminals[0].text.includes(sessionId)) {
		throw new Error('handoff did not launch omp -r with the session id');
	}
	if (provider._sessionFor(resource)) { throw new Error('handoff left the ACP session open'); }


	// back from the terminal: the same tab must re-attach to the same conversation
	chunks.length = 0;
	await session.requestHandler({ prompt: 'What was the first request I made in this conversation? Answer in one short sentence.', references: [], toolReferences: [], command: undefined, model: { vendor: 'omp', id: calls.firstModel } }, {}, response, token);
	const reattached = provider._sessionFor(resource);
	console.log(`\n=== RETURN TO CHAT === same omp session: ${!!reattached && reattached.sessionId === sessionId}`);
	console.log(chunks.join('').trim().slice(0, 220));
	if (!reattached || reattached.sessionId !== sessionId) {
		throw new Error('the tab started a new omp session after handoff');
	}
	if (!/(file|count|list)/i.test(chunks.join(''))) {
		throw new Error('the re-attached tab lost the conversation');
	}
	console.log('round trip chat -> terminal -> chat kept the conversation: OK');

	// VS Code's context indicator needs the real prompt size, not omp's uncached delta
	console.log(`\n=== USAGE === ${usages.length} report(s)`);
	for (const u of usages) {
		console.log(`  prompt=${u.promptTokens} completion=${u.completionTokens} buffer=${u.outputBuffer}`);
	}
	if (usages.length < 3) {
		throw new Error(`only ${usages.length} usage report(s)`);
	}
	if (usages.some(u => !Number.isFinite(u.promptTokens) || u.promptTokens < 1000)) {
		throw new Error('promptTokens looks like the uncached delta, not the context');
	}
	if (usages.some(u => u.outputBuffer !== 16000)) {
		throw new Error('outputBuffer not reported');
	}
	console.log('context usage reported: OK');

	// The renderer is checked against the payload omp really sends; the live turn
	// below only adds a wiring check when the model decides to spawn one.
	const captured = { rawOutput: { details: { totalDurationMs: 3924, progress: [
		{ id: 'MathWorker', agent: 'task', status: 'running', toolCount: 3, requests: 2, tokens: 1200, durationMs: 3924 }
	] } } };
	const rendered = ext.progressLine(captured);
	console.log(`\n=== PROGRESS LINE === "${rendered}"`);
	if (rendered !== 'MathWorker running · 3 tools · 2 req · 3.9s') {
		throw new Error(`unexpected progress line: ${rendered}`);
	}
	const diff = ext.diffBlock('src/a.js', 'const a = 1;\nconst b = 2;\n', 'const a = 1;\nconst b = 3;\n');
	if (!diff.includes('```diff') || !diff.includes('-const b = 2;') || !diff.includes('+const b = 3;')) {
		throw new Error(`diff block did not highlight the changed line: ${diff}`);
	}
	console.log('diff block highlighting: OK');
	if (ext.progressLine({ rawOutput: { details: { progress: [] } } }) !== '') {
		throw new Error('empty progress must render nothing');
	}
	if (ext.progressLine({ rawOutput: { content: [{ type: 'text', text: 'Running agent...' }] } }) !== '') {
		throw new Error('a plain status flip must not render a line');
	}

	chunks.length = 0;
	await session.requestHandler({ prompt: 'You MUST use the task tool to spawn exactly one subagent and let it compute 12 * 9; do not compute it yourself. Then answer in one short sentence.', references: [], toolReferences: [], command: undefined, model: { vendor: 'omp', id: calls.firstModel } }, {}, response, token);
	const turnText = chunks.join('');
	// early updates carry no counts yet, so match the emitted shape, not the " · "
	const progress = chunks.filter(c => /^\n> … \S+ (pending|running)/.test(c));
	const spawned = /\*\*.{0,3}task\*\*/.test(turnText) || /Spawned agent/.test(turnText);
	console.log(`=== SUBAGENT TURN === spawned=${spawned} progress=${progress.length}`);
	for (const line of progress) {
		console.log(`  ${line.trim().slice(0, 110)}`);
	}
	if (spawned && !progress.length) {
		throw new Error('a subagent ran but no progress line was written');
	}
	if (progress.length > 8) {
		throw new Error(`progress lines are not throttled: ${progress.length}`);
	}
	// the fallback path VS Code uses for utility tasks
	console.log('\n=== PROVIDE LANGUAGE MODEL RESPONSE (utility path) ===');
	const parts = [];
	await lmProvider.provideLanguageModelChatResponse(
		{ id: calls.firstModel },
		[{ role: vscodeStub.LanguageModelChatMessageRole.User, content: [{ value: 'Reply with exactly: UTILITY-OK' }], name: undefined }],
		{},
		{ report: part => parts.push(part.value) },
		token
	);
	console.log('parts:', parts.length, '| text:', parts.join('').trim().slice(0, 120));

	console.log('\n=== INLINE CARDS ===', confirmations.length, '| anchors:', JSON.stringify(anchors.slice(0, 3)));
	process.exit(0);
})().catch(err => { console.error('HARNESS FAILED:', err); process.exit(1); });
