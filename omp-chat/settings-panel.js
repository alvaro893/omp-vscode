'use strict';

const vscode = require('vscode');

// The generic form is generated from this registry. Add a field here and the
// panel renders it; configuration writes are limited to keys in this list.
const SETTING_FIELDS = [
	{ key: 'showThoughts', label: 'Show thoughts', description: 'Render agent reasoning chunks.', type: 'checkbox' },
	{ key: 'showToolCalls', label: 'Show tool calls', description: 'Render tool call lines and output.', type: 'checkbox' }
];

class OmpSettingsViewProvider {
	constructor(extensionUri, callbacks) {
		this._extensionUri = extensionUri;
		this._callbacks = callbacks;
		this._view = undefined;
		this._subscriptions = [];
	}

	resolveWebviewView(view, context, token) {
		this._disposeSubscriptions();
		this._view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')]
		};
		const script = view.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'settings-panel.js'));
		const style = view.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'settings-panel.css'));
		view.webview.html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${view.webview.cspSource} data:; script-src ${view.webview.cspSource}; style-src ${view.webview.cspSource};">
	<link rel="stylesheet" href="${style}">
</head>
<body>
	<script src="${script}"></script>
</body>
</html>`;
		this._subscriptions.push(
			view.webview.onDidReceiveMessage(message => this._onMessage(message)),
			view.onDidDispose(() => this._detach()),
			token.onCancellationRequested(() => this._detach())
		);
		this.refresh();
	}

	async refresh() {
		const view = this._view;
		if (!view) {
			return;
		}
		try {
			const state = await this._callbacks.getState();
			if (this._view !== view) {
				return;
			}
			await view.webview.postMessage(Object.assign({ type: 'state' }, state));
		} catch (err) {
			if (this._view === view) {
				await this._postError(err && err.message ? err.message : String(err));
			}
		}
	}

	async _onMessage(message) {
		if (!message || typeof message !== 'object') {
			return;
		}
		try {
			switch (message.type) {
				case 'refresh':
					this._callbacks.refreshCatalog();
					await this.refresh();
					break;
				case 'selectPreset':
					if (typeof message.value !== 'string') {
						return;
					}
					await this._callbacks.setPreset(message.value);
					await this.refresh();
					break;
				case 'setSetting':
					if (typeof message.value !== 'boolean' ||
						!SETTING_FIELDS.some(field => field.key === message.key)) {
						return;
					}
					await this._callbacks.setSetting(message.key, message.value);
					await this.refresh();
					break;
				default:
					break;
			}
		} catch (err) {
			await this._postError(err && err.message ? err.message : String(err));
		}
	}

	async _postError(message) {
		if (this._view) {
			await this._view.webview.postMessage({ type: 'error', message });
		}
	}

	_disposeSubscriptions() {
		for (const subscription of this._subscriptions) {
			subscription.dispose();
		}
		this._subscriptions = [];
	}

	_detach() {
		this._disposeSubscriptions();
		this._view = undefined;
	}

	dispose() {
		this._detach();
	}
}

module.exports = { OmpSettingsViewProvider, SETTING_FIELDS };
