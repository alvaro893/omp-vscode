(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	let presetSelect;
	let profileLine;
	let warningLine;
	let fields;
	let refreshButton;
	let errorArea;
	let lastState;

	function element(tag, className, text) {
		const node = document.createElement(tag);
		if (className) {
			node.className = className;
		}
		if (text !== undefined) {
			node.textContent = text;
		}
		return node;
	}

	function initialize() {
		const container = element('div', 'container');
		container.appendChild(element('h1', undefined, 'omp Settings'));

		const status = element('p', 'status',
			'Preset changes apply to new omp sessions only. Existing open chats keep the model they started with.');
		container.appendChild(status);
		profileLine = element('p', 'profile');
		container.appendChild(profileLine);

		const presetSection = element('section');
		const label = element('label', undefined, 'Model preset');
		label.htmlFor = 'preset';
		presetSection.appendChild(label);
		presetSelect = element('select', 'preset');
		presetSelect.id = 'preset';
		presetSelect.addEventListener('change', () => {
			presetSelect.disabled = true;
			vscode.postMessage({ type: 'selectPreset', value: presetSelect.value });
		});
		presetSection.appendChild(presetSelect);
		warningLine = element('p', 'warning');
		warningLine.hidden = true;
		presetSection.appendChild(warningLine);
		container.appendChild(presetSection);

		const displaySection = element('section');
		displaySection.appendChild(element('h2', undefined, 'Display'));
		fields = element('fieldset', 'fields');
		fields.addEventListener('change', event => {
			const checkbox = event.target;
			if (!checkbox.matches('input[type="checkbox"][data-key]')) {
				return;
			}
			checkbox.disabled = true;
			vscode.postMessage({
				type: 'setSetting',
				key: checkbox.dataset.key,
				value: checkbox.checked
			});
		});
		displaySection.appendChild(fields);
		container.appendChild(displaySection);

		refreshButton = element('button', 'refresh', 'Refresh');
		refreshButton.type = 'button';
		refreshButton.addEventListener('click', () => {
			refreshButton.disabled = true;
			refreshButton.textContent = 'Loading…';
			vscode.postMessage({ type: 'refresh' });
		});
		container.appendChild(refreshButton);

		errorArea = element('div', 'error');
		errorArea.setAttribute('role', 'alert');
		errorArea.hidden = true;
		container.appendChild(errorArea);

		document.body.appendChild(container);
		window.addEventListener('message', event => onMessage(event.data));
	}

	function renderPresets(state) {
		presetSelect.replaceChildren();
		const options = [['', 'Default (no preset)']];
		for (const preset of state.presets) {
			if (typeof preset === 'string') {
				options.push([preset, preset]);
			}
		}
		// Keep an unavailable stored value visible next to the warning instead
		// of silently displaying an empty selection.
		if (state.preset && !state.presets.includes(state.preset)) {
			options.push([state.preset, `${state.preset} (unavailable)`]);
		}
		for (const [value, text] of options) {
			const option = element('option', undefined, text);
			option.value = value;
			presetSelect.appendChild(option);
		}
		presetSelect.value = state.preset;
		presetSelect.disabled = false;
	}

	function renderFields(state) {
		fields.replaceChildren();
		for (const field of state.fields) {
			if (!field || field.type !== 'checkbox' || typeof field.key !== 'string') {
				continue;
			}
			const row = element('div', 'field');
			const checkbox = element('input', 'checkbox');
			checkbox.type = 'checkbox';
			checkbox.checked = state.settings[field.key] === true;
			checkbox.dataset.key = field.key;
			checkbox.id = `setting-${field.key}`;
			row.appendChild(checkbox);

			const content = element('div', 'field-content');
			const label = element('label', 'field-label', field.label);
			label.htmlFor = checkbox.id;
			content.appendChild(label);
			if (field.description) {
				content.appendChild(element('span', 'field-description', field.description));
			}
			row.appendChild(content);
			fields.appendChild(row);
		}
	}

	function onState(state) {
		if (!state || !Array.isArray(state.presets) || typeof state.preset !== 'string' ||
			!state.fields || !Array.isArray(state.fields) || !state.settings ||
			typeof state.settings !== 'object' || typeof state.profile !== 'string') {
			return;
		}
		lastState = state;
		profileLine.textContent = `Profile: ${state.profile || 'default'}`;
		renderPresets(state);
		renderFields(state);
		warningLine.textContent = state.warning || '';
		warningLine.hidden = !state.warning;
		errorArea.textContent = '';
		errorArea.hidden = true;
		refreshButton.disabled = false;
		refreshButton.textContent = 'Refresh';
	}

	function onError(message) {
		if (typeof message !== 'string' || !message) {
			return;
		}
		// A failed write must not leave the form stuck in its pending state.
		if (lastState) {
			onState(lastState);
		}
		errorArea.textContent = message;
		errorArea.hidden = false;
		refreshButton.disabled = false;
		refreshButton.textContent = 'Refresh';
	}

	function onMessage(message) {
		if (!message || typeof message !== 'object') {
			return;
		}
		if (message.type === 'state') {
			onState(message);
		} else if (message.type === 'error') {
			onError(message.message);
		}
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initialize, { once: true });
	} else {
		initialize();
	}
})();
