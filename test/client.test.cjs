/**
 * Headless harness for dsh-session-unread-toggle: mocks the Client services the
 * browser half reads, then drives the folder marks and the read-state action.
 *
 * DSH 0.3 serves the status table as its own `uiSession.sessionStatus` service
 * and marks Sessions through `status.mark()`; 0.2 exposed the same shape as a
 * property of `uiSession` and kept the reminders in an in-memory Set. Both are
 * covered here.
 */
const fs = require('node:fs');
const assert = require('node:assert');

const CLIENT = process.argv[2];

// ------------------------------------------------------------------ fake DOM

class FakeElement {
	constructor(tag) {
		this.tagName = tag.toUpperCase();
		this.attributes = new Map();
		this.childNodes = [];
		this.parentNode = null;
		this.textContent = '';
		this._classes = '';
	}
	getAttribute(name) {
		return this.attributes.has(name) ? this.attributes.get(name) : null;
	}
	setAttribute(name, value) {
		this.attributes.set(name, String(value));
	}
	removeAttribute(name) {
		this.attributes.delete(name);
	}
	get class() {
		return this._classes;
	}
	set class(value) {
		this._classes = String(value);
	}
	get lastElementChild() {
		return this.childNodes.length === 0 ? null : this.childNodes[this.childNodes.length - 1];
	}
	appendChild(child) {
		child.parentNode = this;
		this.childNodes.push(child);
		return child;
	}
	insertBefore(child, anchor) {
		const index = this.childNodes.indexOf(anchor);
		child.parentNode = this;
		if (index < 0) this.childNodes.push(child);
		else this.childNodes.splice(index, 0, child);
		return child;
	}
	remove() {
		if (this.parentNode === null) return;
		const index = this.parentNode.childNodes.indexOf(this);
		if (index >= 0) this.parentNode.childNodes.splice(index, 1);
		this.parentNode = null;
	}
	querySelectorAll(selector) {
		const out = [];
		const walk = (node) => {
			for (const child of node.childNodes) {
				if (matchSelector(child, selector)) out.push(child);
				walk(child);
			}
		};
		walk(this);
		return out;
	}
	querySelector(selector) {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

/** Supports only the selector shapes this plugin uses. */
function matchSelector(element, selector) {
	if (selector.startsWith('[data-row-key^="')) {
		const prefix = selector.slice('[data-row-key^="'.length, -2);
		const value = element.getAttribute('data-row-key');
		return value !== null && value.startsWith(prefix);
	}
	if (selector.startsWith('[class*="')) {
		const needle = selector.slice('[class*="'.length, -2);
		return element.class.includes(needle);
	}
	if (selector.startsWith('[') && selector.endsWith(']')) {
		const body = selector.slice(1, -1);
		const equals = body.indexOf('=');
		if (equals < 0) return element.getAttribute(body) !== null;
		const name = body.slice(0, equals);
		const value = body.slice(equals + 1).replace(/^"|"$/g, '');
		return element.getAttribute(name) === value;
	}
	throw new Error('unsupported selector: ' + selector);
}

/** One folder row shaped like the sidebar's: title, then the hover actions. */
function makeFolderRow(key) {
	const row = new FakeElement('div');
	row.setAttribute('data-row-key', 'workspace:' + key);
	row.setAttribute('aria-expanded', 'false');
	const title = new FakeElement('span');
	title.class = 'wnFoaW_title';
	title.textContent = key === '' ? 'Ungrouped' : key;
	row.appendChild(title);
	const actions = new FakeElement('span');
	actions.class = 'wnFoaW_rowActions';
	row.appendChild(actions);
	return row;
}

function installDom() {
	const head = new FakeElement('head');
	const body = new FakeElement('body');
	const document = {
		head,
		body,
		visibilityState: 'visible',
		hasFocus: () => true,
		createElement: (tag) => new FakeElement(tag),
		querySelectorAll: (selector) => body.querySelectorAll(selector),
		querySelector: (selector) => body.querySelector(selector),
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	let frames = [];
	global.document = document;
	global.requestAnimationFrame = (callback) => {
		frames.push(callback);
		return frames.length;
	};
	global.MutationObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe() {}
		disconnect() {}
	};
	return {
		document,
		head,
		body,
		flush() {
			const pending = frames;
			frames = [];
			for (const callback of pending) callback();
		},
		reset() {
			head.childNodes.length = 0;
			body.childNodes.length = 0;
			frames = [];
		},
	};
}

const dom = installDom();

// ---------------------------------------------------------------- services

/** One store shaped like the Client's snapshot stores. */
function createStore(initial) {
	let snapshot = initial;
	const listeners = new Set();
	return {
		getSnapshot: () => snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		set(next) {
			snapshot = next;
			for (const listener of [...listeners]) listener();
		},
		listeners,
	};
}

function makeSession(id, overrides = {}) {
	return {
		id,
		running: false,
		blank: false,
		origin: 'user',
		retainedBy: { mainView: 0 },
		...overrides,
	};
}

function listOfSessions(rows, phase = 'ready') {
	const byId = {};
	const ids = [];
	for (const row of rows) {
		byId[row.id] = row;
		ids.push(row.id);
	}
	return { phase, ids, byId };
}

/** The status table DSH 0.3 derives: one entry per Session, keyed by id. */
function statusTable({ unread = [], waiting = {}, running = [] } = {}) {
	const table = new Map();
	const ids = new Set([...unread, ...Object.keys(waiting), ...running]);
	for (const id of ids) {
		const kind = waiting[id];
		table.set(id, {
			running: running.includes(id),
			pendingInteraction: kind === undefined ? undefined : { kind },
			completionUnread: unread.includes(id),
			completionFailed: false,
		});
	}
	return table;
}

/**
 * Boot the plugin against the mocked services.
 * @param options.mode - 'modern' (DSH 0.3 service) or 'legacy' (DSH 0.2 property).
 * @param options.nativeReadState - whether the sidebar ships its own read-state action.
 * @param options.folderSlot - whether the patched Workspace browser declares the folder seat.
 * @param options.statusLate - whether the status service appears only after the first pass.
 */
function boot({
	rows = [],
	archived = [],
	workspaces = [],
	folders = [],
	unread = [],
	waiting = {},
	running = [],
	mode = 'modern',
	nativeReadState = false,
	noRemoteAccess = false,
	folderSlot = false,
	statusLate = false,
} = {}) {
	dom.reset();

	const sessionsList = createStore(listOfSessions(rows));
	const workspacesList = createStore({ items: workspaces, archivedSessionIds: archived });
	const status = createStore(statusTable({ unread, waiting, running }));
	const marks = [];

	const modernStatus = {
		getSnapshot: () => status.getSnapshot(),
		subscribe: (listener) => status.subscribe(listener),
		mark: async (sessionId, want) => {
			marks.push({ sessionId, want });
		},
	};

	// DSH 0.2: the same table lives on the Session service, and the reminders are
	// an in-memory Set the rows read directly. DSH 0.3 dropped both from there.
	const completionUnread = new Set(unread);
	let publishCount = 0;
	const legacySession = {
		completionUnread,
		publishStatus() {
			publishCount += 1;
		},
	};
	if (mode === 'legacy') {
		legacySession.sessionStatus = {
			getSnapshot: () => status.getSnapshot(),
			subscribe: (listener) => status.subscribe(listener),
		};
	}

	let statusService = mode === 'modern' && !statusLate ? modernStatus : undefined;
	const services = {
		sessions: { list: sessionsList },
		workspaces: { list: workspacesList },
		uiSession: legacySession,
	};
	if (!noRemoteAccess) {
		services.remoteAccess = { source: () => ({ getSnapshot: () => nativeReadState }) };
	}
	if (mode === 'legacy') services['uiSession.sessionStatus'] = undefined;

	const folderRows = new Map();
	for (const key of folders) {
		const row = makeFolderRow(key);
		dom.body.appendChild(row);
		folderRows.set(key, row);
	}

	const effects = [];
	const menus = [];
	const slotRegistrations = [];
	const loaded = [];
	const window = { addEventListener: () => {}, removeEventListener: () => {} };
	window.__ModuleLoader__ = { load: (mod) => loaded.push(mod) };

	const ctx = {
		get: (name) => {
			if (name === 'uiSession.sessionStatus') return statusService;
			return services[name];
		},
		root: { get: () => undefined },
		effect: (fn) => {
			const dispose = fn();
			effects.push(dispose);
			return dispose;
		},
		locale: {
			bind: () => (key, params) => (params === undefined ? key : key + ':' + JSON.stringify(params)),
			register: () => ({}),
		},
		slots: {
			inject: (key, callback) => {
				if (key !== 'sidebar.workspace.row.trailing' || !folderSlot) return () => {};
				return callback();
			},
			register: (options, component) => {
				slotRegistrations.push({ options, component });
				return () => {};
			},
		},
		contextMenus: {
			register: (definition) => {
				menus.push(definition);
				return () => {};
			},
		},
	};

	global.window = window;
	new Function('window', 'document', 'requestAnimationFrame', 'MutationObserver', fs.readFileSync(CLIENT, 'utf8'))(
		window,
		global.document,
		global.requestAnimationFrame,
		global.MutationObserver,
	);
	const plugin = loaded[0].factory(() => ({
		createElement: () => ({}),
		StateDot: () => ({}),
		IconCheckCircleOutline: () => ({}),
	}));
	plugin.apply(ctx);

	return {
		sessionsList,
		workspacesList,
		status,
		marks,
		completionUnread,
		menus,
		slotRegistrations,
		folderRows,
		get published() {
			return publishCount;
		},
		/** Let the status service appear, as a later roster entry would. */
		appearStatus() {
			statusService = modernStatus;
			sessionsList.set(listOfSessions(sessionsList.getSnapshot().ids.map((id) => sessionsList.getSnapshot().byId[id])));
		},
		/** Let the coalesced repaint run. */
		paint() {
			dom.flush();
		},
		/** The mark drawn on a folder row, if any. */
		badge(key) {
			return folderRows.get(key)?.querySelector('[data-unread-folder-badge]') ?? null;
		},
		/** The count one segment of a folder mark shows, or null while it is hidden. */
		badgeCount(key, kind = 'unread') {
			const badge = this.badge(key);
			if (badge === null) return null;
			const segment = badge.querySelector('[data-kind="' + kind + '"]');
			if (segment === null || segment.getAttribute('hidden') !== null) return null;
			return segment.lastElementChild.textContent;
		},
		dispose() {
			for (const dispose of effects.reverse()) {
				if (typeof dispose === 'function') dispose();
			}
		},
	};
}

const folder = (workspaceId, sessionIds) => ({
	workspaceId,
	path: 'C:\\' + workspaceId,
	title: workspaceId,
	sessionIds,
	createdAt: '2026-11-01T00:00:00Z',
});

const A = 'ws-a';
const B = 'ws-b';

const results = [];
function check(name, fn) {
	try {
		fn();
		results.push(['PASS', name, '']);
	} catch (error) {
		results.push(['FAIL', name, error.message]);
	}
}

// ------------------------------------------------------------- folder marks

// 1. A folder reports both states, each with its own number.
check('draws the waiting and unread counts', () => {
	const app = boot({
		rows: [makeSession('w1'), makeSession('w2'), makeSession('u1'), makeSession('u2'), makeSession('u3')],
		workspaces: [folder(A, ['w1', 'w2', 'u1', 'u2', 'u3'])],
		folders: [A],
		waiting: { w1: 'approval', w2: 'question' },
		unread: ['u1', 'u2', 'u3'],
	});
	app.paint();

	assert.strictEqual(app.badgeCount(A, 'waiting'), '2');
	assert.strictEqual(app.badgeCount(A, 'unread'), '3');
	const badge = app.badge(A);
	assert.strictEqual(badge.getAttribute('role'), 'img');
	assert.ok(badge.getAttribute('aria-label').includes('folders.waiting'));
	assert.ok(badge.getAttribute('aria-label').includes('folders.unread'));
	const row = app.folderRows.get(A);
	assert.strictEqual(row.childNodes.indexOf(badge), row.childNodes.length - 2, 'mark sits before the actions');
	app.dispose();
});

// 2. A Session that waits and is unread counts in both, exactly as its row shows two dots.
check('counts a waiting Session that is also unread in both', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		waiting: { s1: 'approval' },
		unread: ['s1'],
	});
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), '1');
	assert.strictEqual(app.badgeCount(A, 'unread'), '1');
	app.dispose();
});

// 3. Archived, blank, subagent and side Sessions never reach a folder count.
check('skips Sessions that draw no row', () => {
	const app = boot({
		rows: [
			makeSession('arch'),
			makeSession('blank', { blank: true }),
			makeSession('sub', { origin: 'subagent' }),
			makeSession('side', { origin: 'side' }),
		],
		archived: ['arch'],
		workspaces: [folder(A, ['arch', 'blank', 'sub', 'side'])],
		folders: [A],
		unread: ['arch', 'blank', 'sub', 'side'],
		waiting: { arch: 'approval', blank: 'approval', sub: 'approval', side: 'approval' },
	});
	app.paint();
	assert.strictEqual(app.badge(A), null);
	app.dispose();
});

// 4. A Session outside every folder is counted on the ungrouped row.
check('counts strays on the ungrouped row', () => {
	const app = boot({
		rows: [makeSession('s1'), makeSession('stray')],
		workspaces: [folder(A, ['s1'])],
		folders: [A, ''],
		unread: ['stray'],
	});
	app.paint();
	assert.strictEqual(app.badgeCount('', 'unread'), '1');
	assert.strictEqual(app.badge(A), null);
	app.dispose();
});

// 5. An approval raised inside a subagent lands on the parent folder, counted once.
check('rolls a subagent approval up to its parent folder', () => {
	const app = boot({
		rows: [
			makeSession('parent'),
			makeSession('child', { origin: 'subagent', parentId: 'parent' }),
			makeSession('other'),
		],
		workspaces: [folder(A, ['parent']), folder(B, ['other'])],
		folders: [A, B],
		waiting: { child: 'approval' },
	});
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), '1', 'counted on the parent folder');
	assert.strictEqual(app.badge(B), null);

	app.status.set(statusTable({ waiting: { child: 'approval', parent: 'approval' } }));
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), '1', 'parent and its child count once');
	app.dispose();
});

// 6. Answering the interaction clears only the yellow segment.
check('clears the waiting segment alone', () => {
	const app = boot({
		rows: [makeSession('s1'), makeSession('s2')],
		workspaces: [folder(A, ['s1', 's2'])],
		folders: [A],
		waiting: { s1: 'approval' },
		unread: ['s2'],
	});
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), '1');
	assert.strictEqual(app.badgeCount(A, 'unread'), '1');

	app.status.set(statusTable({ unread: ['s2'] }));
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), null, 'yellow segment hidden');
	assert.strictEqual(app.badgeCount(A, 'unread'), '1', 'green segment kept');
	app.dispose();
});

// 7. Repainting never duplicates the badge and keeps one pair per kind.
check('keeps one badge with two segments', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		waiting: { s1: 'plan-review' },
	});
	app.paint();
	app.paint();
	app.paint();
	const badges = app.folderRows.get(A).querySelectorAll('[data-unread-folder-badge]');
	assert.strictEqual(badges.length, 1);
	assert.strictEqual(badges[0].querySelectorAll('[data-kind]').length, 2);
	app.dispose();
});

// 8. An interaction kind the row never draws lights no folder either.
check('ignores an invisible interaction kind', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		waiting: { s1: 'internal-housekeeping' },
	});
	app.paint();
	assert.strictEqual(app.badge(A), null);
	app.dispose();
});

// 9. A running Session still counts while it waits, and keeps its unread dot.
check('counts a running Session that waits or is unread', () => {
	const app = boot({
		rows: [makeSession('run', { running: true }), makeSession('busy', { running: true })],
		workspaces: [folder(A, ['run', 'busy'])],
		folders: [A],
		waiting: { run: 'approval' },
		unread: ['busy'],
		running: ['run', 'busy'],
	});
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'waiting'), '1');
	assert.strictEqual(app.badgeCount(A, 'unread'), '1');
	app.dispose();
});

// 10. A folder with nothing to report draws nothing.
check('draws nothing for a clear folder', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
	});
	app.paint();
	assert.strictEqual(app.badge(A), null);
	app.dispose();
});

// 11. The status service may arrive after the plugin activates.
check('picks the status service up when it appears', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		unread: ['s1'],
		statusLate: true,
	});
	app.paint();
	assert.strictEqual(app.badge(A), null, 'nothing to count yet');

	app.appearStatus();
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'unread'), '1');
	app.dispose();
});

// ------------------------------------------------------------- read-state

// 12. Where DSH ships its own action, the plugin stays out of the menu.
check('hides its action when the sidebar has one', () => {
	const app = boot({
		rows: [makeSession('s1')],
		nativeReadState: true,
	});
	const menu = app.menus.find((definition) => definition.id === 'session.unread');
	assert.deepStrictEqual(menu.resolve({ sessionId: 's1' }), []);
	app.dispose();
});

// 12b. Without the capability source, a status table that can mark still means 0.3.
check('hides its action on a 0.3 build without the capability source', () => {
	const app = boot({
		rows: [makeSession('s1')],
		noRemoteAccess: true,
	});
	const menu = app.menus.find((definition) => definition.id === 'session.unread');
	assert.deepStrictEqual(menu.resolve({ sessionId: 's1' }), []);
	app.dispose();
});

// 13. On 0.2, where the sidebar has no such action, the plugin offers it.
check('offers its action when the sidebar has none', () => {
	const app = boot({
		rows: [makeSession('s1'), makeSession('s2')],
		unread: ['s1'],
		mode: 'legacy',
	});
	const menu = app.menus.find((definition) => definition.id === 'session.unread');
	assert.strictEqual(menu.target, 'session');

	assert.strictEqual(menu.resolve({ sessionId: 's1' })[0].label, 'mark.read');
	const unread = menu.resolve({ sessionId: 's2' });
	assert.strictEqual(unread[0].label, 'mark.unread');

	unread[0].run();
	assert.ok(app.completionUnread.has('s2'), 'reminder raised');
	assert.strictEqual(app.published, 1, 'publishStatus asked for a repaint');

	menu.resolve({ sessionId: 's1' })[0].run();
	assert.ok(!app.completionUnread.has('s1'), 'reminder cleared');

	assert.deepStrictEqual(menu.resolve({ sessionId: 'missing' }), []);
	app.dispose();
});

// 13b. The plugin never registers a second copy of a 0.3 sidebar action.
check('registers one menu provider only', () => {
	const app = boot({ rows: [makeSession('s1')], nativeReadState: true });
	const ours = app.menus.filter((definition) => definition.id === 'session.unread');
	assert.strictEqual(ours.length, 1, 'one provider, and it resolves to nothing');
	app.dispose();
});

// 14. The action is hidden for running, blank, subagent, archived and side Sessions.
check('offers the action only where it applies', () => {
	const app = boot({
		rows: [
			makeSession('run', { running: true }),
			makeSession('blank', { blank: true }),
			makeSession('sub', { origin: 'subagent' }),
			makeSession('side', { origin: 'side' }),
			makeSession('arch'),
			makeSession('ok'),
		],
		archived: ['arch'],
	});
	const menu = app.menus.find((definition) => definition.id === 'session.unread');
	for (const id of ['run', 'blank', 'sub', 'side', 'arch']) {
		assert.deepStrictEqual(menu.resolve({ sessionId: id }), [], id + ' must not offer the action');
	}
	assert.strictEqual(menu.resolve({ sessionId: 'ok' }).length, 1);
	app.dispose();
});

// ------------------------------------------------------------ older DSH

// 15. DSH 0.2 kept the table on the Session service and the marks in a Set.
check('works on the 0.2 shape', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		unread: ['s1'],
		mode: 'legacy',
	});
	app.paint();
	assert.strictEqual(app.badgeCount(A, 'unread'), '1', 'folder mark from the legacy table');

	const menu = app.menus.find((definition) => definition.id === 'session.unread');
	const item = menu.resolve({ sessionId: 's1' })[0];
	assert.strictEqual(item.label, 'mark.read');
	item.run();
	assert.strictEqual(app.published, 1, 'publishStatus asked for a repaint');
	app.dispose();
});

// ------------------------------------------------------------------ misc

// 16. With the patched browser the plugin registers the seat and draws nothing itself.
check('registers the seat and leaves the DOM alone', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		unread: ['s1'],
		folderSlot: true,
	});
	app.paint();

	const seat = app.slotRegistrations.find((entry) => entry.options.name === 'sidebar.workspace.row.trailing');
	assert.ok(seat, 'folder seat registered');
	assert.strictEqual(seat.options.id, 'unread-folder-mark');
	assert.strictEqual(seat.options.locale, 'sessionUnreadToggle');
	assert.strictEqual(typeof seat.component, 'function');
	assert.strictEqual(app.badge(A), null, 'fallback stood down');
	app.dispose();
});

// 17. The dictionaries carry both folder labels in every shipped locale.
check('dictionaries carry the folder labels', () => {
	const source = fs.readFileSync(CLIENT, 'utf8');
	for (const key of ["'folders.unread'", "'folders.waiting'"]) {
		assert.ok(source.includes(key), 'missing ' + key);
	}
	assert.strictEqual((source.match(/\b(en|ru|zh):\s*\{/g) ?? []).length, 3, 'three locales');
});

// 18. Teardown removes the badge, the stylesheet and every subscription.
check('disposes cleanly', () => {
	const app = boot({
		rows: [makeSession('s1')],
		workspaces: [folder(A, ['s1'])],
		folders: [A],
		unread: ['s1'],
	});
	app.paint();
	assert.ok(app.badge(A), 'mark drawn');
	app.dispose();
	assert.strictEqual(app.badge(A), null, 'mark removed');
	assert.strictEqual(app.sessionsList.listeners.size, 0);
	assert.strictEqual(app.workspacesList.listeners.size, 0);
	assert.strictEqual(app.status.listeners.size, 0);
	assert.strictEqual(dom.head.querySelectorAll('[data-unread-folder-style]').length, 0, 'style removed');
});

const width = Math.max(...results.map(([state, name]) => name.length));
for (const [state, name, detail] of results) {
	console.log(`${state}  ${name.padEnd(width)}  ${detail}`);
}
const failed = results.filter(([state]) => state === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
