/** Per-list view state survives section refreshes without writing search terms to settings. */
export interface SettingsListState {
	query?: string;
	collapsed?: boolean;
}

interface ListOptions {
	state?: SettingsListState;
	selector?: string;
	onFilter?: (searching: boolean) => void;
}

let nextId = 0;

/**
 * Keep the existing row nodes and their actions intact. Mount on a text heading
 * and an attached list element. Call the returned refresh after replacing rows.
 */
export function attachSettingsList(heading: HTMLElement, list: HTMLElement, placeholder: string, options: ListOptions = {}): () => void {
	const state = options.state ?? {};
	const label = heading.textContent ?? '';
	const chinese = placeholder.startsWith('搜索');
	const body = document.createElement('div');
	body.className = 'sidex-list-body';
	body.id = `sidex-list-${++nextId}`;

	const toggle = document.createElement('button');
	toggle.type = 'button';
	toggle.className = 'sidex-list-toggle';
	toggle.setAttribute('aria-label', label);
	toggle.setAttribute('aria-controls', body.id);
	const arrow = document.createElement('span');
	arrow.className = 'codicon codicon-chevron-right';
	const count = document.createElement('span');
	count.className = 'sidex-list-count';
	toggle.append(arrow, label, count);
	heading.replaceChildren(toggle);
	const expand = (expanded: boolean) => {
		state.collapsed = !expanded;
		toggle.setAttribute('aria-expanded', String(expanded));
		body.hidden = !expanded;
	};
	toggle.onclick = () => expand(!!state.collapsed);
	expand(!state.collapsed);

	const search = document.createElement('div');
	search.className = 'sidex-list-search';
	const icon = document.createElement('span');
	icon.className = 'codicon codicon-search';
	const input = document.createElement('input');
	input.type = 'search';
	input.placeholder = placeholder;
	input.setAttribute('aria-label', placeholder);
	input.spellcheck = false;
	input.value = state.query ?? '';
	const clear = document.createElement('button');
	clear.type = 'button';
	clear.className = 'sidex-list-clear codicon codicon-close';
	clear.setAttribute('aria-label', chinese ? '清空' + placeholder : 'Clear ' + placeholder.toLowerCase());
	search.append(icon, input, clear);
	const empty = document.createElement('div');
	empty.className = 'sidex-settings-empty-state';
	empty.textContent = chinese ? '没有匹配项' : 'No matches';
	list.classList.add('sidex-list-viewport');
	list.setAttribute('role', 'region');
	list.setAttribute('aria-label', label);
	list.tabIndex = 0;
	list.before(body);
	body.append(search, list, empty);

	const refresh = () => {
		const query = input.value.trim().toLowerCase();
		const rows = list.querySelectorAll<HTMLElement>(options.selector ?? ':scope > :not(.sidex-settings-empty-state)');
		let matches = 0;
		for (const row of rows) {
			const text = row.dataset.searchText ?? row.textContent ?? '';
			const match = !query || text.toLowerCase().includes(query);
			row.classList.toggle('sidex-list-filtered', !match);
			if (match) { matches++; }
		}
		count.textContent = query ? `${matches} / ${rows.length}` : String(rows.length);
		search.hidden = !rows.length && !input.value;
		clear.hidden = !input.value;
		empty.hidden = !rows.length || matches > 0;
		list.hidden = !empty.hidden;
		options.onFilter?.(!!query);
	};
	input.oninput = () => {
		state.query = input.value;
		list.scrollTop = 0;
		refresh();
	};
	clear.onclick = () => {
		input.value = '';
		input.dispatchEvent(new Event('input'));
		input.focus();
	};
	refresh();
	return refresh;
}
