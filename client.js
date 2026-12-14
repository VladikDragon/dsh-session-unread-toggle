window.__ModuleLoader__.load({
	id: 'dsh-session-unread-toggle',
	factory(require) {
		const React = require('react');
		const primitives = require('@deepseek-ai/dsh-client-ui-primitives');

		const NS = 'sessionUnreadToggle';

		/** The folder-row seat this plugin prefers when the Workspace browser declares it. */
		const FOLDER_SLOT = 'sidebar.workspace.row.trailing';

		/** The row attribute the sidebar's folder row carries in every DSH build. */
		const ROW_ATTRIBUTE = 'data-row-key';
		const ROW_PREFIX = 'workspace:';
		const ROW_SELECTOR = '[' + ROW_ATTRIBUTE + '^="' + ROW_PREFIX + '"]';

		/** Marks this plugin drew itself, so a repaint finds them and a slot can replace them. */
		const BADGE_ATTRIBUTE = 'data-unread-folder-badge';
		const BADGE_SELECTOR = '[' + BADGE_ATTRIBUTE + ']';
		const STYLE_ATTRIBUTE = 'data-unread-folder-style';

		/** The two things a folder row reports, in the order it draws them. */
		const FOLDER_KINDS = ['waiting', 'unread'];

		/** Folder colors: the sidebar's own warning and completion tokens. */
		const FOLDER_DOT_COLOR = {
			waiting: 'var(--dsw-alias-state-warn-primary, #d99a2b)',
			unread: 'var(--dsw-alias-state-success-primary, currentColor)',
		};

		/** A folder with nothing to report. */
		const NO_MARKS = { waiting: 0, unread: 0 };

		/** Interaction kinds the Session row turns into a warning dot. */
		const WAITING_KINDS = new Set(['approval', 'plan-review', 'question']);

		/** Origins the sidebar never renders as a row of its own. */
		const HIDDEN_ORIGINS = new Set(['subagent', 'side']);

		const DICTIONARIES = {
			en: {
				'mark.unread': 'Mark as unread',
				'mark.read': 'Mark as read',
				'folders.unread': 'Unread sessions: {n}',
				'folders.waiting': 'Sessions waiting for an answer: {n}',
			},
			ru: {
				'mark.unread': 'Отметить как непрочитанное',
				'mark.read': 'Отметить как прочитанное',
				'folders.unread': 'Непрочитанных сессий: {n}',
				'folders.waiting': 'Ожидают ответа: {n}',
			},
			zh: {
				'mark.unread': '标记为未读',
				'mark.read': '标记为已读',
				'folders.unread': '未读会话：{n}',
				'folders.waiting': '等待回答的会话：{n}',
			},
		};

		/**
		 * Folder marks borrow the row's geometry: one dot-and-count pair per kind,
		 * the waiting pair first because an unanswered Session outranks a finished one.
		 */
		const STYLE = [
			BADGE_SELECTOR + ' {',
			'  display: inline-flex;',
			'  align-items: center;',
			'  gap: 6px;',
			'  flex: none;',
			'  margin-left: 4px;',
			'  margin-right: 2px;',
			'  pointer-events: none;',
			'}',
			BADGE_SELECTOR + ' > span {',
			'  display: inline-flex;',
			'  align-items: center;',
			'  gap: 3px;',
			'}',
			BADGE_SELECTOR + ' > span[hidden] {',
			'  display: none;',
			'}',
			BADGE_SELECTOR + ' i {',
			'  display: block;',
			'  width: 8px;',
			'  height: 8px;',
			'  border-radius: 50%;',
			'  flex: none;',
			'  background: var(--dsw-alias-state-success-primary, currentColor);',
			'}',
			BADGE_SELECTOR + ' span[data-kind="waiting"] i {',
			'  background: var(--dsw-alias-state-warn-primary, #d99a2b);',
			'}',
			BADGE_SELECTOR + ' b {',
			'  font-size: 11px;',
			'  line-height: 16px;',
			'  font-weight: 500;',
			'  font-variant-numeric: tabular-nums;',
			'  color: var(--dsw-alias-label-secondary, currentColor);',
			'}',
		].join('\n');

		/** The green completion dot, exactly as a Session row draws it. */
		function UnreadDotIcon() {
			return React.createElement(primitives.StateDot, { state: 'done', size: 10 });
		}

		/** A read mark: the same circle without the completion color. */
		function ReadIcon() {
			return React.createElement(primitives.IconCheckCircleOutline, { size: 14 });
		}

		return {
			inject: ['slots', 'locale', 'contextMenus', 'sessions', 'workspaces', 'uiSession'],
			apply(ctx) {
				const sessions = ctx.get('sessions');
				const workspaces = ctx.get('workspaces');
				const t = ctx.locale.bind(NS);

				/**
				 * Resolve a service by name without depending on the order the roster
				 * declares it in.
				 * @param name - the service name.
				 * @returns the service, or undefined while it is absent.
				 */
				const service = (name) => {
					try {
						const direct = ctx.get(name);
						if (direct !== undefined) return direct;
					} catch (_error) {
						// An unregistered name throws on some Cordis versions.
					}
					try {
						return ctx.root.get(name);
					} catch (_error) {
						return undefined;
					}
				};

				/**
				 * The Session status table. DSH 0.3 serves it as `uiSession.sessionStatus`;
				 * 0.2 exposed the same shape as a property of the Session service.
				 * @returns the store, or undefined while the service is absent.
				 */
				const statusStore = () => {
					const own = service('uiSession.sessionStatus');
					if (own?.getSnapshot !== undefined) return own;
					const legacy = service('uiSession')?.sessionStatus;
					if (legacy?.getSnapshot !== undefined) return legacy;
					return undefined;
				};

				const listOf = () => sessions.list.getSnapshot();
				const statusesOf = () => {
					const snapshot = statusStore()?.getSnapshot?.();
					return snapshot instanceof Map ? snapshot : undefined;
				};
				const isArchived = (sessionId) =>
					workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId);
				/** Whether the sidebar renders this Session as a row of its own. */
				const listed = (row) => row !== undefined && row.blank !== true && !HIDDEN_ORIGINS.has(row.origin);
				/** A Session waits while its pending interaction still shows on the row. */
				const waits = (statuses, sessionId) =>
					WAITING_KINDS.has(statuses.get(sessionId)?.pendingInteraction?.kind);

				/**
				 * Whether the sidebar already offers its own read-state action for this
				 * Session. DSH 0.3 ships one, and a second identical item in the menu
				 * would only confuse.
				 * @param sessionId - the Session the menu is opened on.
				 * @returns whether the built-in action is available.
				 */
				const nativeReadState = (sessionId) => {
					const remoteAccess = service('remoteAccess');
					if (remoteAccess?.source !== undefined) {
						try {
							const source = remoteAccess.source('session', sessionId, 'sessionStatus/mark');
							if (source?.getSnapshot !== undefined) return source.getSnapshot() === true;
						} catch (_error) {
							// An unknown endpoint falls through to the shape check below.
						}
					}
					// A status table that can mark Sessions is a 0.3 build, and every 0.3
					// sidebar registers the item that goes with it.
					return typeof statusStore()?.mark === 'function';
				};

				/**
				 * Turn the unread mark on or off for one Session through whichever API
				 * the running DSH offers.
				 * @param sessionId - the Session to mark.
				 * @param want - whether it should read as unread.
				 * @returns whether the mark was applied.
				 */
				const markUnread = async (sessionId, want) => {
					const status = statusStore();
					if (typeof status?.mark === 'function') {
						await status.mark(sessionId, want);
						return true;
					}
					// 0.2 kept the reminder set in memory, and the row read it directly.
					const uiSession = service('uiSession');
					const unread = uiSession?.completionUnread;
					if (!(unread instanceof Set)) return false;
					if (want) unread.add(sessionId);
					else unread.delete(sessionId);
					if (typeof uiSession.publishStatus === 'function') uiSession.publishStatus();
					return true;
				};

				/**
				 * Count what each folder row must report, from the very status table the
				 * sidebar draws its own dots from, so a folder never promises a dot that
				 * is absent inside it.
				 *
				 * DSH 0.3 shows a warning dot and a completion dot at the same time, so
				 * the two counts are independent: a Session can be waiting and unread.
				 * @returns map of workspace id ('' for ungrouped) to its counts.
				 */
				const collectFolderMarks = () => {
					const marks = new Map();
					const statuses = statusesOf();
					if (statuses === undefined) return marks;
					const list = listOf();
					const rows = list.byId ?? {};
					const snapshot = workspaces.list.getSnapshot();
					const archived = new Set(snapshot.archivedSessionIds ?? []);

					const visible = (sessionId) => {
						if (archived.has(sessionId)) return false;
						return listed(rows[sessionId]);
					};

					const membership = new Map();
					const accounted = new Set();
					for (const item of snapshot.items ?? []) {
						const ids = [];
						for (const sessionId of item.sessionIds ?? []) {
							accounted.add(sessionId);
							if (visible(sessionId)) ids.push(sessionId);
						}
						membership.set(item.workspaceId, ids);
					}
					// Sessions outside every folder land on the ungrouped row.
					membership.set(
						'',
						(list.ids ?? []).filter((id) => !accounted.has(id) && visible(id)),
					);

					const workspaceOf = new Map();
					for (const [workspaceId, ids] of membership) {
						for (const id of ids) workspaceOf.set(id, workspaceId);
					}

					/**
					 * Waiting Sessions per folder, keyed by the row that carries the dot:
					 * a subagent's approval is counted once, on the Session above it.
					 */
					const waiting = new Map();
					const addWaiting = (workspaceId, rowId) => {
						let ids = waiting.get(workspaceId);
						if (ids === undefined) {
							ids = new Set();
							waiting.set(workspaceId, ids);
						}
						ids.add(rowId);
					};
					for (const [workspaceId, ids] of membership) {
						for (const id of ids) if (waits(statuses, id)) addWaiting(workspaceId, id);
					}
					for (const [sessionId] of statuses) {
						if (!waits(statuses, sessionId)) continue;
						if (workspaceOf.has(sessionId) || archived.has(sessionId)) continue;
						let cursor = rows[sessionId];
						const seen = new Set();
						for (let depth = 0; cursor !== undefined && depth < 12; depth += 1) {
							const parentId = cursor.parentId;
							if (parentId === undefined || seen.has(parentId)) break;
							seen.add(parentId);
							if (workspaceOf.has(parentId)) {
								addWaiting(workspaceOf.get(parentId), parentId);
								break;
							}
							cursor = rows[parentId];
						}
					}

					for (const [workspaceId, ids] of membership) {
						let finished = 0;
						for (const id of ids) {
							if (statuses.get(id)?.completionUnread === true) finished += 1;
						}
						const awaiting = waiting.get(workspaceId)?.size ?? 0;
						if (finished > 0 || awaiting > 0) marks.set(workspaceId, { waiting: awaiting, unread: finished });
					}
					return marks;
				};

				/**
				 * One dot-and-count pair for the React seat.
				 * @param kind - 'waiting' or 'unread'.
				 * @param count - how many Sessions it stands for.
				 * @param label - the localized description.
				 * @returns the segment element.
				 */
				const folderSegment = (kind, count, label) =>
					React.createElement(
						'span',
						{ 'data-kind': kind, title: label },
						React.createElement('i', {
							style: {
								display: 'block',
								width: 8,
								height: 8,
								borderRadius: '50%',
								flex: 'none',
								background: FOLDER_DOT_COLOR[kind],
							},
						}),
						React.createElement(
							'b',
							{
								style: {
									fontSize: 11,
									lineHeight: '16px',
									fontWeight: 500,
									fontVariantNumeric: 'tabular-nums',
									color: 'var(--dsw-alias-label-secondary, currentColor)',
								},
							},
							String(count),
						),
					);

				/**
				 * Folder seat for the patched Workspace browser. It re-reads the counts
				 * whenever a Session, a folder or a status changes.
				 * @param props.workspaceId - the folder this row shows, undefined for the ungrouped row.
				 * @param props.t - this namespace's locale seat.
				 * @returns the mark, or nothing while the folder is clear.
				 */
				function FolderMark({ workspaceId, t: translate }) {
					const [, bump] = React.useState(0);
					React.useEffect(() => {
						const bumpOnce = () => bump((value) => value + 1);
						const disposers = [sessions.list.subscribe(bumpOnce), workspaces.list.subscribe(bumpOnce)];
						const status = statusStore();
						if (status?.subscribe !== undefined) disposers.push(status.subscribe(bumpOnce));
						return () => {
							for (const dispose of disposers) dispose();
						};
					}, []);
					const counts = collectFolderMarks().get(workspaceId ?? '') ?? NO_MARKS;
					const parts = FOLDER_KINDS.filter((kind) => counts[kind] > 0).map((kind) => ({
						kind,
						count: counts[kind],
						label: translate(kind === 'waiting' ? 'folders.waiting' : 'folders.unread', { n: counts[kind] }),
					}));
					if (parts.length === 0) return null;
					const label = parts.map((part) => part.label).join('; ');
					return React.createElement(
						'span',
						{
							style: {
								display: 'inline-flex',
								alignItems: 'center',
								gap: 6,
								flex: 'none',
								marginLeft: 4,
								marginRight: 2,
								pointerEvents: 'none',
							},
							role: 'img',
							'aria-label': label,
							title: label,
						},
						...parts.map((part) => folderSegment(part.kind, part.count, part.label)),
					);
				}

				/** Whether the patched Workspace browser took the slot seat. */
				let slotActive = false;

				ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'session-unread: dictionaries');

				/**
				 * The sidebar's own read-state action, registered only where DSH does not
				 * offer one itself, so the menu never shows the same item twice.
				 */
				const menuDefinition = {
					id: 'session.unread',
					target: 'session',
					order: 250,
					observe: () => [sessions.list, workspaces.list],
					resolve: (target) => {
						const sessionId = target.sessionId;
						const row = listOf().byId[sessionId];
						if (!listed(row) || row.running === true) return [];
						if (isArchived(sessionId)) return [];
						if (nativeReadState(sessionId)) return [];
						const unread = statusesOf()?.get(sessionId)?.completionUnread === true;
						return [
							{
								id: 'toggle',
								label: t(unread ? 'mark.read' : 'mark.unread'),
								icon: { key: unread ? 'session.unread.read' : 'session.unread.unread' },
								run: () => {
									markUnread(sessionId, !unread).catch(() => {});
								},
							},
						];
					},
				};

				ctx.effect(
					() => ctx.contextMenus.register(menuDefinition),
					'session-unread: context menu',
				);

				ctx.slots.inject('contextMenu.icon', function* () {
					yield ctx.slots.register(
						{ name: 'contextMenu.icon', key: 'session.unread.unread' },
						UnreadDotIcon,
					);
					yield ctx.slots.register(
						{ name: 'contextMenu.icon', key: 'session.unread.read' },
						ReadIcon,
					);
				});

				// ------------------------------------------------------------ folder marks

				/** Remove every mark the fallback drew, so a slot takeover leaves no duplicate. */
				const clearDrawn = () => {
					if (document.body === null) return;
					for (const badge of document.querySelectorAll(BADGE_SELECTOR)) badge.remove();
				};

				/**
				 * Write one segment's count, hiding the pair while the folder has none.
				 * @param segment - the dot-and-count pair.
				 * @param count - how many Sessions it stands for.
				 * @param label - the localized description.
				 */
				const paintSegment = (segment, count, label) => {
					if (count === 0) segment.setAttribute('hidden', '');
					else segment.removeAttribute('hidden');
					const number = segment.lastElementChild;
					const text = String(count);
					if (number !== null && number.textContent !== text) number.textContent = text;
					if (segment.getAttribute('title') !== label) segment.setAttribute('title', label);
				};

				/**
				 * Draw one folder's marks, creating them on first need. The mark sits
				 * before the row's hover actions so it keeps its place when those appear.
				 * @param row - the folder row element.
				 * @param counts - that folder's waiting and unread counts.
				 */
				const paintRow = (row, counts) => {
					const existing = row.querySelector(BADGE_SELECTOR);
					if (counts.waiting + counts.unread === 0) {
						if (existing !== null) existing.remove();
						return;
					}
					let badge = existing;
					if (badge === null) {
						badge = document.createElement('span');
						badge.setAttribute(BADGE_ATTRIBUTE, '');
						badge.setAttribute('role', 'img');
						for (const kind of FOLDER_KINDS) {
							const segment = document.createElement('span');
							segment.setAttribute('data-kind', kind);
							segment.appendChild(document.createElement('i'));
							segment.appendChild(document.createElement('b'));
							badge.appendChild(segment);
						}
						const actions = row.querySelector('[class*="rowActions"]');
						if (actions !== null && actions.parentNode === row) row.insertBefore(badge, actions);
						else row.appendChild(badge);
					}
					const labels = [];
					for (const kind of FOLDER_KINDS) {
						const count = counts[kind];
						const label = t(kind === 'waiting' ? 'folders.waiting' : 'folders.unread', { n: count });
						paintSegment(badge.querySelector('[data-kind="' + kind + '"]'), count, label);
						if (count > 0) labels.push(label);
					}
					const description = labels.join('; ');
					if (badge.getAttribute('aria-label') !== description) {
						badge.setAttribute('aria-label', description);
						badge.setAttribute('title', description);
					}
				};

				/** Reconcile every folder row on screen with the current counts. */
				const paint = () => {
					if (slotActive || document.body === null) return;
					const counts = collectFolderMarks();
					for (const row of document.querySelectorAll(ROW_SELECTOR)) {
						const raw = row.getAttribute(ROW_ATTRIBUTE) ?? '';
						paintRow(row, counts.get(raw.slice(ROW_PREFIX.length)) ?? NO_MARKS);
					}
				};

				let scheduled = false;
				/** Coalesce repaints into one frame: the sidebar re-renders on every update. */
				const schedule = () => {
					if (scheduled || slotActive) return;
					scheduled = true;
					requestAnimationFrame(() => {
						scheduled = false;
						paint();
					});
				};

				/**
				 * Prefer the declared seat: a patched Workspace browser renders the mark
				 * itself, so the DOM fallback must stand down or it would draw twice.
				 */
				ctx.effect(
					() =>
						ctx.slots.inject(FOLDER_SLOT, () => {
							slotActive = true;
							clearDrawn();
							return ctx.slots.register(
								{ name: FOLDER_SLOT, id: 'unread-folder-mark', order: 10, locale: NS },
								FolderMark,
							);
						}),
					'session-unread: folder slot',
				);

				/**
				 * Fallback for a stock DSH whose folder rows have no seat: decorate the
				 * row in place. It stays inert whenever the slot above took over.
				 */
				ctx.effect(
					() => {
						const style = document.createElement('style');
						style.setAttribute(STYLE_ATTRIBUTE, '');
						style.textContent = STYLE;
						document.head.appendChild(style);
						const observer = new MutationObserver(schedule);
						observer.observe(document.body, { childList: true, subtree: true });
						let statusDispose;
						/**
						 * Follow the status table too, and pick it up when it appears: the
						 * service may be declared after this plugin activates.
						 */
						const bindStatus = () => {
							if (statusDispose !== undefined) return;
							const status = statusStore();
							if (status?.subscribe === undefined) return;
							statusDispose = status.subscribe(schedule);
						};
						const disposers = [
							sessions.list.subscribe(() => {
								bindStatus();
								schedule();
							}),
							workspaces.list.subscribe(schedule),
						];
						bindStatus();
						schedule();
						return () => {
							observer.disconnect();
							for (const dispose of disposers) dispose();
							if (statusDispose !== undefined) statusDispose();
							style.remove();
							clearDrawn();
						};
					},
					'session-unread: folder fallback',
				);
			},
		};
	},
});
