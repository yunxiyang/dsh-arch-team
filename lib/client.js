window.__ModuleLoader__.load({
	id: "dsh-arch-team",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		let react_jsx_runtime = require("react/jsx-runtime");
		// src/client/agent-network/model.ts
		const CATEGORY_COLORS = {
			system: "var(--color-indigo-500)",
			tools: "var(--color-amber-500)",
			user: "var(--color-green-500)",
			inject: "var(--color-purple-500)",
			skill: "var(--color-orange-500)",
			assistant: "var(--color-blue-500)",
			tool: "var(--color-teal-500)"
		};
		const CATEGORY_KEYS = Object.keys(CATEGORY_COLORS);
		function recordOf$7(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function numberOf(value) {
			return typeof value === "number" && Number.isFinite(value) ? value : 0;
		}
		function textOf(value) {
			return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
		}
		function projectionValuesOf(row) {
			return recordOf$7(row.projectionValues) ?? recordOf$7(row.projections) ?? {};
		}
		function timelineOf(value) {
			return recordOf$7(value);
		}
		function pressureOf(value) {
			return recordOf$7(value);
		}
		function breakdownOf(value) {
			return recordOf$7(value);
		}
		function usageOf(value) {
			return recordOf$7(value);
		}
		function timingOf(value) {
			return recordOf$7(value);
		}
		function subagentOf(value) {
			return recordOf$7(value);
		}
		function percentOf(tokens, window) {
			if (window <= 0 || tokens <= 0) return null;
			return Math.min(100, Math.round(tokens / window * 1e3) / 10);
		}
		function durationOf(value) {
			const timing = timingOf(value);
			if (timing === null) return 0;
			const settled = numberOf(timing.settledMs);
			const active = recordOf$7(timing.active);
			return settled + (active === null ? 0 : Math.max(0, numberOf(active.through) - numberOf(active.since)));
		}
		function partsOf(values) {
			const timeline = timelineOf(values.contextTimeline);
			const current = timeline === null ? null : recordOf$7(timeline.current);
			const breakdown = breakdownOf(values.contextBreakdown);
			const totals = {
				system: numberOf(breakdown?.systemTokens) || numberOf(current?.system),
				tools: numberOf(breakdown?.toolsTokens) || numberOf(current?.tools),
				user: numberOf(current?.user),
				inject: numberOf(current?.inject),
				skill: numberOf(current?.skill),
				assistant: numberOf(current?.assistant),
				tool: numberOf(current?.tool)
			};
			return CATEGORY_KEYS.map((key) => ({
				key,
				color: CATEGORY_COLORS[key],
				value: totals[key]
			})).filter((part) => part.value > 0);
		}
		function statsOf(values) {
			const timeline = timelineOf(values.contextTimeline);
			const pressure = pressureOf(values.contextPressure);
			const usage = usageOf(values.tokenUsage);
			const subagent = subagentOf(values.subagent);
			const timelineCurrent = timeline === null ? null : recordOf$7(timeline.current);
			const tokens = numberOf(pressure?.projectedTokens) || numberOf(pressure?.pressureTokens) || numberOf(timelineCurrent?.total) || 0;
			const window = numberOf(pressure?.contextWindow) || numberOf(timeline?.contextWindow) || 0;
			const requests = timeline === null || !Array.isArray(timeline.requests) ? [] : timeline.requests;
			const steps = numberOf((timeline === null ? null : recordOf$7(timeline.counts))?.steps) || requests.length;
			const billed = usage === null ? 0 : numberOf(usage.uncachedInputTokens) + numberOf(usage.outputTokens) + numberOf(usage.cacheReadTokens) + numberOf(usage.cacheWriteTokens);
			const mode = subagent?.mode === "one-shot" || subagent?.mode === "continuable" ? subagent.mode : void 0;
			return {
				tokens,
				...window > 0 ? { window } : {},
				percent: percentOf(tokens, window),
				parts: partsOf(values),
				billed,
				durationMs: durationOf(values.subagentTiming),
				steps,
				...mode === void 0 ? {} : { mode }
			};
		}
		function rowLabelOf(row, projections) {
			const preset = textOf(projections.agentPreset);
			if (preset?.startsWith("arch-team-") === true) return preset.slice(10);
			return textOf(subagentOf(projections.subagent)?.label) ?? textOf(row.displayTitle) ?? textOf(row.title) ?? "Agent";
		}
		function catalogOrderOf(projections) {
			const catalog = projections.subagentCatalog;
			if (!Array.isArray(catalog)) return /* @__PURE__ */ new Map();
			const order = /* @__PURE__ */ new Map();
			for (const value of catalog) {
				const id = textOf(recordOf$7(value)?.id);
				if (id !== void 0 && !order.has(id)) order.set(id, order.size);
			}
			return order;
		}
		function agentNetworkFromSnapshot(snapshot, currentId) {
			if (currentId === void 0 || currentId === "") return null;
			const byId = recordOf$7(recordOf$7(snapshot)?.byId);
			if (byId === null) return null;
			const rows = /* @__PURE__ */ new Map();
			for (const [id, value] of Object.entries(byId)) {
				const row = recordOf$7(value);
				if (row !== null) rows.set(id, row);
			}
			if (!rows.has(currentId)) rows.set(currentId, {
				running: false,
				updatedAt: 0
			});
			const parentOf = (id) => {
				const row = rows.get(id);
				return row?.origin === "subagent" ? textOf(row.parentId) : void 0;
			};
			let rootId = currentId;
			const ancestors = /* @__PURE__ */ new Set([currentId]);
			while (true) {
				const parent = parentOf(rootId);
				if (parent === void 0 || ancestors.has(parent) || !rows.has(parent)) break;
				ancestors.add(parent);
				rootId = parent;
			}
			const children = /* @__PURE__ */ new Map();
			for (const id of rows.keys()) {
				const parent = parentOf(id);
				if (parent === void 0) continue;
				const list = children.get(parent) ?? [];
				list.push(id);
				children.set(parent, list);
			}
			for (const [id, list] of children) {
				const order = catalogOrderOf(projectionValuesOf(rows.get(id) ?? {}));
				list.sort((left, right) => {
					const leftOrder = order.get(left);
					const rightOrder = order.get(right);
					if (leftOrder !== void 0 || rightOrder !== void 0) {
						if (leftOrder === void 0) return 1;
						if (rightOrder === void 0) return -1;
						return leftOrder - rightOrder;
					}
					const leftRow = rows.get(left);
					const rightRow = rows.get(right);
					if (leftRow?.running === true !== (rightRow?.running === true)) return leftRow?.running === true ? -1 : 1;
					return numberOf(rightRow?.updatedAt) - numberOf(leftRow?.updatedAt);
				});
			}
			const nodes = [];
			const edges = [];
			const seen = /* @__PURE__ */ new Set();
			const visit = (id, parentId, depth, family) => {
				if (seen.has(id)) return;
				seen.add(id);
				const row = rows.get(id) ?? {
					running: false,
					updatedAt: 0
				};
				const projections = projectionValuesOf(row);
				const stats = statsOf(projections);
				const running = row.running === true;
				const completed = !running && (projections.subagentTiming !== void 0 || stats.steps > 0);
				const node = {
					...stats,
					id,
					label: rowLabelOf(row, projections),
					...parentId === void 0 ? {} : { parentId },
					depth,
					family,
					running,
					ledgerBalance: 0,
					completed,
					current: id === currentId,
					runtimeState: running ? "running" : "idle"
				};
				nodes.push(node);
				if (parentId !== void 0) edges.push({
					from: parentId,
					to: id,
					running
				});
				(children.get(id) ?? []).forEach((kid, index) => visit(kid, id, depth + 1, depth === 0 ? index : family));
			};
			visit(rootId, void 0, 0, -1);
			return {
				nodes,
				edges,
				activeTask: false,
				waitingUser: false
			};
		}
		function applyAgentNetworkState(forest, live) {
			if (forest === null || live === null) return forest;
			const roles = /* @__PURE__ */ new Map();
			const running = /* @__PURE__ */ new Map();
			for (const agent of Object.values(live.agents)) {
				roles.set(agent.sessionId, agent.role);
				running.set(agent.sessionId, agent.running);
			}
			return {
				...forest,
				activeTask: live.activeTask,
				waitingUser: live.waitingUser,
				taskList: (live.taskList ?? "").trim(),
				nodes: forest.nodes.map((node) => {
					const role = roles.get(node.id);
					const ledgerBalance = role === void 0 ? 0 : live.entries.filter((entry) => entry.node === role && entry.channel !== "user").reduce((sum, entry) => sum + entry.balance, 0);
					const isRunning = running.get(node.id) === true || node.running;
					const waiting = role !== void 0 && live.entries.some((entry) => entry.node === role && entry.balance < 0 && entry.channel !== "user");
					return {
						...node,
						label: role ?? node.label,
						ledgerBalance,
						running: isRunning,
						runtimeState: isRunning ? "running" : waiting ? "waiting" : "idle"
					};
				})
			};
		}
		function compactNumber(value) {
			if (value >= 1e6) return `${(value / 1e6).toFixed(1)}m`;
			if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
			return String(Math.round(value));
		}
		function compactDuration(value) {
			if (value <= 0) return "";
			const seconds = Math.max(1, Math.round(value / 1e3));
			if (seconds < 60) return `${seconds}s`;
			const minutes = Math.floor(seconds / 60);
			if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
			return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
		}
		function initialsOf(value) {
			const upper = value.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
			if (upper === "") return "AG";
			const words = upper.split(/\s+/u);
			return words.length > 1 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase() : upper.slice(0, 2).toUpperCase();
		}
		// src/client/agent-network/live-state.ts
		const STATE_ROUTE$1 = "api/dsh-arch-team/state";
		function recordOf$6(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function liveStateOf(value) {
			const root = recordOf$6(value);
			const state = recordOf$6(root?.ok === true ? root.value : null);
			const agents = recordOf$6(state?.agents);
			if (state === null || agents === null || !Array.isArray(state.entries)) return null;
			const normalizedAgents = {};
			for (const [role, raw] of Object.entries(agents)) {
				const agent = recordOf$6(raw);
				if (agent === null || typeof agent.sessionId !== "string" || typeof agent.running !== "boolean") continue;
				normalizedAgents[role] = {
					sessionId: agent.sessionId,
					role: typeof agent.role === "string" ? agent.role : role,
					running: agent.running
				};
			}
			const entries = [];
			for (const raw of state.entries) {
				const entry = recordOf$6(raw);
				if (entry === null || typeof entry.node !== "string" || typeof entry.peer !== "string" || typeof entry.channel !== "string" || typeof entry.balance !== "number") continue;
				entries.push({
					node: entry.node,
					peer: entry.peer,
					channel: entry.channel,
					balance: entry.balance
				});
			}
			const model = recordOf$6(state.model);
			const normalizedModel = model === null ? null : typeof model.commander === "string" && typeof model.selection === "string" ? {
				commander: model.commander,
				selection: model.selection,
				customPicker: model.customPicker !== false
			} : null;
			return {
				activeTask: state.activeTask === true,
				waitingUser: state.waitingUser === true,
				taskList: typeof state.taskList === "string" ? state.taskList : "",
				entries,
				agents: normalizedAgents,
				model: normalizedModel
			};
		}
		function useAgentNetworkLiveState(sessionId, enabled = true) {
			const [state, setState] = (0, react.useState)(null);
			(0, react.useEffect)(() => {
				setState(null);
				if (!enabled || sessionId === void 0 || sessionId === "") return void 0;
				let disposed = false;
				let timer;
				let controller;
				const poll = async () => {
					controller = new AbortController();
					try {
						const response = await fetch(STATE_ROUTE$1, {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ sessionId }),
							signal: controller.signal
						});
						if (response.ok) {
							const next = liveStateOf(await response.json());
							if (!disposed && next !== null) setState(next);
						}
					} catch (error) {
						if (!disposed && !(error instanceof DOMException && error.name === "AbortError")) {}
					} finally {
						if (!disposed) timer = setTimeout(() => {
							poll();
						}, 800);
					}
				};
				poll();
				return () => {
					disposed = true;
					controller?.abort();
					if (timer !== void 0) clearTimeout(timer);
				};
			}, [enabled, sessionId]);
			return state;
		}
		// src/client/agent-network/commander-model.tsx
		const MODELS_ROUTE = "api/dsh-arch-team/commander-models";
		const MODEL_ROUTE = "api/dsh-arch-team/commander-model";
		function recordOf$5(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function valueOf(value) {
			const root = recordOf$5(value);
			if (root?.ok === true) return root.value;
			if (root?.ok === false) {
				const failure = recordOf$5(root.error);
				throw new Error(typeof failure?.message === "string" ? failure.message : "model request failed");
			}
			return value;
		}
		function choicesOf(value) {
			const catalog = recordOf$5(valueOf(value));
			if (catalog === null || !Array.isArray(catalog.groups)) throw new Error("model catalog has no provider groups");
			const choices = [];
			for (const rawGroup of catalog.groups) {
				const group = recordOf$5(rawGroup);
				if (group === null || typeof group.id !== "string" || !Array.isArray(group.models)) continue;
				for (const rawModel of group.models) {
					const model = recordOf$5(rawModel);
					if (model === null || typeof model.id !== "string") continue;
					const reasoning = recordOf$5(model.reasoning);
					const reasoningEfforts = [];
					if (Array.isArray(reasoning?.efforts)) for (const rawEffort of reasoning.efforts) {
						const effort = recordOf$5(rawEffort);
						if (effort === null || typeof effort.id !== "string" || effort.id === "") continue;
						reasoningEfforts.push({
							id: effort.id,
							name: typeof effort.name === "string" ? effort.name : effort.id
						});
					}
					choices.push({
						id: `${group.id}/${model.id}`,
						label: typeof model.name === "string" ? model.name : model.id,
						provider: group.id,
						model: model.id,
						...typeof reasoning?.defaultEffort === "string" ? { defaultReasoningEffort: reasoning.defaultEffort } : {},
						reasoningEfforts
					});
				}
			}
			return choices;
		}
		function selectedOf(value) {
			if (value === void 0 || value === "") return null;
			const match = /^([^/]+)\/([^\s]+)(?:\s+·\s+(\S+))?$/.exec(value);
			if (match === null) return null;
			return {
				provider: match[1],
				model: match[2],
				...match[3] === void 0 ? {} : { reasoningEffort: match[3] }
			};
		}
		async function jsonPost$1(path, body) {
			const response = await fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body)
			});
			const value = await response.json();
			if (!response.ok) {
				const failure = recordOf$5(recordOf$5(value)?.error);
				throw new Error(typeof failure?.message === "string" ? failure.message : `model request failed: ${response.status}`);
			}
			return value;
		}
		function errorText$2(reason) {
			if (reason instanceof Error) return reason.name === "TypeError" ? `模型路由不可用：${reason.message}` : reason.message;
			return String(reason);
		}
		function identityOf(model) {
			return model === null || model === void 0 ? null : {
				sessionId: model.commander,
				selection: model.selection
			};
		}
		function CommanderModelPicker({ model, commanderSessionId, currentSessionId }) {
			const [choices, setChoices] = (0, react.useState)(null);
			const [loadState, setLoadState] = (0, react.useState)("idle");
			const [failure, setFailure] = (0, react.useState)(null);
			const [busy, setBusy] = (0, react.useState)(false);
			const [pendingChoice, setPendingChoice] = (0, react.useState)(null);
			const [pendingEffort, setPendingEffort] = (0, react.useState)(void 0);
			(0, react.useEffect)(() => {
				setChoices(null);
				setLoadState("idle");
				setFailure(null);
				setPendingChoice(null);
				setPendingEffort(void 0);
			}, [model?.commander]);
			const commander = identityOf(model) ?? (commanderSessionId === void 0 ? null : {
				sessionId: commanderSessionId,
				selection: ""
			});
			const selected = selectedOf(commander?.selection);
			if (!(model?.customPicker !== false && (model !== null && model !== void 0 || currentSessionId === commanderSessionId))) return null;
			const load = async () => {
				if (busy) return;
				if (commander === null) {
					setFailure("this team has no live commander");
					setLoadState("failed");
					return;
				}
				setFailure(null);
				setLoadState("loading");
				try {
					const value = await jsonPost$1(MODELS_ROUTE, { sessionId: commander.sessionId });
					setChoices(choicesOf(value));
					setLoadState("ready");
				} catch (reason) {
					setFailure(errorText$2(reason));
					setLoadState("failed");
				}
			};
			const select = (choice, reasoningEffort) => {
				if (busy) return;
				setBusy(true);
				setFailure(null);
				if (commander === null) {
					setFailure("this team has no live commander");
					return;
				}
				jsonPost$1(MODEL_ROUTE, {
					sessionId: commander.sessionId,
					provider: choice.provider,
					model: choice.model,
					...reasoningEffort === void 0 ? {} : { reasoningEffort }
				}).then(() => {
					setChoices(null);
					setPendingChoice(null);
					setPendingEffort(void 0);
				}, (reason) => {
					setFailure(errorText$2(reason));
				}).finally(() => setBusy(false));
			};
			const choose = (choice) => {
				const defaultEffort = (selected !== null && selected.provider === choice.provider && selected.model === choice.model ? selected.reasoningEffort : void 0) ?? choice.defaultReasoningEffort ?? choice.reasoningEfforts[0]?.id;
				if (choice.reasoningEfforts.length <= 1) {
					select(choice, defaultEffort);
					return;
				}
				setPendingChoice(choice);
				setPendingEffort(defaultEffort);
				setFailure(null);
			};
			if (loadState !== "ready" || choices === null) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "cm-model-row",
				"data-commander-model": true,
				"data-commander-session": commander?.sessionId ?? "",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "cm-model-caption",
						children: "指挥官模型"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "cm-model-current",
						disabled: busy || loadState === "loading",
						onClick: () => {
							load();
						},
						children: loadState === "loading" ? "正在读取模型…" : busy ? "切换中…" : commander?.selection || "选择模型"
					}),
					failure === null ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "cm-model-failure",
						role: "alert",
						children: failure
					})
				]
			});
			if (pendingChoice !== null) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "cm-model-list",
				role: "group",
				"aria-label": "指挥官推理强度",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "cm-model-list-title",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [pendingChoice.label, " · 推理强度"] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							disabled: busy,
							onClick: () => {
								setPendingChoice(null);
								setPendingEffort(void 0);
							},
							children: "返回"
						})]
					}),
					pendingChoice.reasoningEfforts.map((effort) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "cm-model-option",
						disabled: busy,
						"data-selected": pendingEffort === effort.id,
						onClick: () => {
							setPendingEffort(effort.id);
							select(pendingChoice, effort.id);
						},
						children: effort.name
					}, effort.id)),
					failure === null ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "cm-model-failure",
						role: "alert",
						children: failure
					})
				]
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "cm-model-list",
				role: "group",
				"aria-label": "指挥官模型",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "cm-model-list-title",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "指挥官模型" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							onClick: () => {
								setChoices(null);
								setLoadState("idle");
							},
							children: "关闭"
						})]
					}),
					choices.map((choice) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "cm-model-option",
						disabled: busy,
						"data-selected": selected !== null && choice.provider === selected.provider && choice.model === selected.model,
						onClick: () => choose(choice),
						children: choice.label
					}, choice.id)),
					failure === null ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "cm-model-failure",
						role: "alert",
						children: failure
					})
				]
			});
		}
		// src/client/agent-network/card.tsx
		const CARD_H = 116;
		const COMPACT_H = 92;
		const LEVEL_GAP = 64;
		const NARROW = 620;
		function readableError(error) {
			return error instanceof Error ? error.message : String(error);
		}
		function useSessionsSnapshot(ctx) {
			const face = (0, react.useMemo)(() => {
				const sessions = ctx.get("sessions");
				if (sessions === null || typeof sessions !== "object") return null;
				const list = sessions.list;
				if (list === null || typeof list !== "object") return null;
				const candidate = list;
				return typeof candidate.getSnapshot === "function" && typeof candidate.subscribe === "function" ? candidate : null;
			}, [ctx]);
			const subscribe = (0, react.useMemo)(() => face === null ? () => () => void 0 : face.subscribe.bind(face), [face]);
			const getSnapshot = (0, react.useMemo)(() => face === null ? () => null : face.getSnapshot.bind(face), [face]);
			return {
				face,
				snapshot: (0, react.useSyncExternalStore)(subscribe, getSnapshot)
			};
		}
		function AgentNetworkPanel({ ctx, sessionId, compact = false }) {
			const { face, snapshot } = useSessionsSnapshot(ctx);
			const live = useAgentNetworkLiveState(sessionId);
			const result = (0, react.useMemo)(() => {
				try {
					return {
						forest: sessionId === void 0 ? null : agentNetworkFromSnapshot(snapshot, sessionId),
						error: null
					};
				} catch (reason) {
					return {
						forest: null,
						error: readableError(reason)
					};
				}
			}, [sessionId, snapshot]);
			const forest = (0, react.useMemo)(() => applyAgentNetworkState(result.forest, live), [live, result.forest]);
			(0, react.useEffect)(() => {
				if (face?.refreshSubagents === void 0 || sessionId === void 0 || sessionId === "") return;
				face.refreshSubagents(sessionId).catch(() => void 0);
			}, [face, sessionId]);
			if (result.error !== null) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atnet-error",
				role: "alert",
				children: result.error
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AgentNetworkCard, {
				forest,
				model: live?.model ?? null,
				commanderSessionId: live?.agents.commander?.sessionId,
				sessionId,
				compact,
				framed: false,
				onOpen: (id) => openSession(ctx, id)
			});
		}
		function openSession(ctx, id) {
			const workspace = ctx.get("uiWorkspace");
			if (workspace !== null && typeof workspace === "object") {
				const open = workspace.openSession;
				if (typeof open === "function") open.call(workspace, id);
			}
		}
		function hueOf(node) {
			const palette = [
				"#5b7cfa",
				"#df6b78",
				"#e09a42",
				"#43a47a",
				"#9a6ad6",
				"#4ca3b8"
			];
			return palette[Math.max(0, node.family) % palette.length] ?? palette[0];
		}
		function stateColorOf(node) {
			switch (node.runtimeState) {
				case "running": return "#4f7cff";
				case "waiting": return "#8d68d8";
				default: return "#8790a3";
			}
		}
		function ledgerLabelOf(value) {
			return value > 0 ? `+${value}` : String(value);
		}
		function pathBetween(a, b) {
			const mid = (a.y + b.y) / 2;
			return `M ${a.x} ${a.y} C ${a.x} ${mid}, ${b.x} ${mid}, ${b.x} ${b.y}`;
		}
		function narrowPathBetween(from, to, points, width, cardW, cardH, edgeIndex) {
			const startY = from.y + cardH;
			const endY = to.y;
			if (!points.some((point) => {
				if (point.node.id === from.node.id || point.node.id === to.node.id) return false;
				const left = point.x - cardW / 2;
				const right = point.x + cardW / 2;
				return from.x >= left && from.x <= right && point.y < endY && point.y + cardH > startY;
			})) return `M ${from.x} ${startY} L ${to.x} ${endY}`;
			const right = edgeIndex % 2 === 0;
			const laneX = right ? width - 6 : 6;
			const direction = right ? 1 : -1;
			const fromAnchorX = from.x + direction * cardW / 2;
			const toAnchorX = to.x + direction * cardW / 2;
			const fromAnchorY = from.y + cardH * .6;
			const toAnchorY = to.y + cardH * .4;
			const radius = Math.max(1, Math.min(8, Math.abs(laneX - fromAnchorX) / 2, Math.abs(toAnchorY - fromAnchorY) / 2));
			const turnX = laneX - direction * radius;
			return [
				`M ${fromAnchorX} ${fromAnchorY}`,
				`H ${turnX}`,
				`Q ${laneX} ${fromAnchorY} ${laneX} ${fromAnchorY + radius}`,
				`V ${toAnchorY - radius}`,
				`Q ${laneX} ${toAnchorY} ${turnX} ${toAnchorY}`,
				`H ${toAnchorX}`
			].join(" ");
		}
		function layoutForest(forest, width, compact) {
			const cardH = compact ? COMPACT_H : CARD_H;
			const narrow = width < NARROW || forest.nodes.length > 7;
			const topOffset = 18;
			if (narrow) {
				const cardW = Math.max(210, Math.min(330, width - 28));
				const points = forest.nodes.map((node, index) => ({
					node,
					x: width / 2,
					y: topOffset + index * (cardH + 22)
				}));
				return {
					points,
					height: Math.max(cardH + 36, topOffset + points.length * (cardH + 22)),
					cardW,
					cardH,
					narrow
				};
			}
			const groups = /* @__PURE__ */ new Map();
			for (const node of forest.nodes) {
				const group = groups.get(node.depth) ?? [];
				group.push(node);
				groups.set(node.depth, group);
			}
			const maxCount = Math.max(...[...groups.values()].map((group) => group.length), 1);
			const gap = 16;
			const cardW = Math.max(190, Math.min(270, (width - 32 - (maxCount - 1) * gap) / maxCount));
			const points = [];
			for (const [depth, group] of [...groups.entries()].sort(([left], [right]) => left - right)) group.forEach((node, index) => {
				const groupWidth = group.length * cardW + (group.length - 1) * gap;
				points.push({
					node,
					x: width / 2 - groupWidth / 2 + cardW / 2 + index * (cardW + gap),
					y: topOffset + depth * (cardH + LEVEL_GAP)
				});
			});
			return {
				points,
				height: Math.max(cardH + 36, topOffset + (groups.size - 1) * (cardH + LEVEL_GAP) + cardH),
				cardW,
				cardH,
				narrow
			};
		}
		function AgentNetworkCard({ forest, model, commanderSessionId, sessionId, selectedId, onOpen, compact = false, framed = true, showLegend = true, emptyText = "还没有子 Agent" }) {
			const stageRef = (0, react.useRef)(null);
			const [width, setWidth] = (0, react.useState)(0);
			const [hovered, setHovered] = (0, react.useState)(null);
			const [expanded, setExpanded] = (0, react.useState)(false);
			(0, react.useEffect)(() => {
				const stage = stageRef.current;
				if (stage === null) return void 0;
				const update = () => setWidth(stage.clientWidth);
				update();
				if (typeof ResizeObserver !== "function") return void 0;
				const observer = new ResizeObserver(update);
				observer.observe(stage);
				return () => observer.disconnect();
			}, []);
			const layout = (0, react.useMemo)(() => forest === null || width <= 0 ? null : layoutForest(forest, width, compact), [
				compact,
				forest,
				width
			]);
			const focus = hovered ?? selectedId ?? null;
			(0, react.useMemo)(() => new Map((forest?.nodes ?? []).map((node) => [node.id, node])), [forest]);
			const linked = (0, react.useMemo)(() => {
				const ids = /* @__PURE__ */ new Set();
				if (focus === null) return ids;
				ids.add(focus);
				for (const edge of forest?.edges ?? []) {
					if (edge.from === focus) ids.add(edge.to);
					if (edge.to === focus) ids.add(edge.from);
				}
				return ids;
			}, [focus, forest]);
			const running = forest?.nodes.filter((node) => node.running).length ?? 0;
			const totalTokens = forest?.nodes.reduce((sum, node) => sum + node.tokens, 0) ?? 0;
			const networkState = running > 0 ? "running" : forest?.nodes.some((node) => node.runtimeState === "waiting") ? "waiting" : "idle";
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "atnet-card atnet-network-" + networkState + (framed ? "" : " atnet-card-unframed"),
				"aria-label": "Agent 网络",
				"data-agent-network-card": true,
				"data-agent-state": networkState,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-card-title",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: "atnet-card-title-text",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconWorkspaceTreeOutlineRegular, { size: 14 }), "Agent 网络"]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "atnet-card-sub",
							children: "当前 Agent 与子 Agent 的实时上下文 · 点击节点打开会话"
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(CommanderModelPicker, {
						model: model ?? null,
						commanderSessionId,
						currentSessionId: sessionId
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-chips",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "atnet-chip",
								children: [forest?.nodes.length ?? 0, " 个 Agent"]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "atnet-chip" + (running > 0 ? " atnet-chip-on" : ""),
								children: [running, " 个运行中"]
							}),
							totalTokens > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "atnet-chip",
								children: ["上下文合计 ", compactNumber(totalTokens)]
							}) : null,
							forest?.waitingUser === true ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-chip atnet-chip-waiting-user",
								children: "waiting user"
							}) : running > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-chip atnet-chip-working",
								children: "working"
							}) : null,
							forest !== null && forest.nodes.length > 7 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "atnet-chip atnet-toggle",
								"aria-expanded": expanded,
								onClick: () => setExpanded((value) => !value),
								children: expanded ? "收起" : "展开全部"
							}) : null
						]
					}),
					showLegend ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-legend",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-indigo-500)" } }), "系统提示词"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-amber-500)" } }), "工具定义"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-green-500)" } }), "用户消息"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-purple-500)" } }), "注入内容"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-orange-500)" } }), "技能注入"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-blue-500)" } }), "助手消息"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: { background: "var(--color-teal-500)" } }), "工具结果"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { className: "atnet-free" }), "空闲窗口"] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { className: "atnet-edge" }), "运行中"] })
						]
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						ref: stageRef,
						className: "atnet-stage" + (expanded ? " atnet-stage-all" : ""),
						children: forest === null || layout === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "atnet-empty",
							children: sessionId === void 0 ? "打开一个团队会话" : emptyText
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atnet-canvas" + (focus !== null ? " atnet-focus" : ""),
							style: {
								width,
								height: layout.height
							},
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
								className: "atnet-links",
								width,
								height: layout.height,
								viewBox: `0 0 ${width} ${layout.height}`,
								children: forest.edges.map((edge, edgeIndex) => {
									const from = layout.points.find((point) => point.node.id === edge.from);
									const to = layout.points.find((point) => point.node.id === edge.to);
									if (from === void 0 || to === void 0) return null;
									const on = focus !== null && (edge.from === focus || edge.to === focus);
									const path = layout.narrow ? narrowPathBetween(from, to, layout.points, width, layout.cardW, layout.cardH, edgeIndex) : pathBetween({
										...from,
										y: from.y + layout.cardH
									}, {
										...to,
										y: to.y
									});
									return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("g", {
										className: on ? "atnet-link-on" : void 0,
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
											d: path,
											className: "atnet-link" + (edge.running ? " atnet-link-live" : ""),
											stroke: hueOf(to.node)
										})
									}, `${edge.from}-${edge.to}`);
								})
							}), layout.points.map(({ node, x, y }) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AgentNodeCard, {
								node,
								x,
								y,
								width: layout.cardW,
								compact,
								hovered: hovered === node.id,
								connected: linked.has(node.id),
								onHover: setHovered,
								onOpen
							}, node.id))]
						})
					})
				]
			});
		}
		function AgentNodeCard({ node, x, y, width, compact, hovered, connected, onHover, onOpen }) {
			const hue = hueOf(node);
			const stateColor = stateColorOf(node);
			const total = node.parts.reduce((sum, part) => sum + part.value, 0);
			const percent = node.percent ?? null;
			const meta = [compactDuration(node.durationMs), node.steps > 0 ? `${node.steps} 步` : ""].filter(Boolean).join(" · ");
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: `atnet-node atnet-node-${node.runtimeState}` + (compact ? " atnet-node-compact" : "") + (node.current ? " atnet-node-current" : "") + (hovered ? " atnet-node-hover" : "") + (connected ? " atnet-node-connected" : ""),
				style: {
					left: x - width / 2,
					top: y,
					width,
					height: compact ? COMPACT_H : CARD_H,
					"--atnet-hue": hue,
					"--atnet-state-color": stateColor
				},
				role: "button",
				tabIndex: 0,
				"aria-label": `${node.label}${node.current ? "，当前会话" : ""}`,
				onClick: () => {
					if (!node.current) onOpen?.(node.id);
				},
				onKeyDown: (event) => {
					if ((event.key === "Enter" || event.key === " ") && !node.current) {
						event.preventDefault();
						onOpen?.(node.id);
					}
				},
				onMouseEnter: () => onHover(node.id),
				onMouseLeave: () => onHover(null),
				onFocus: () => onHover(node.id),
				onBlur: () => onHover(null),
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-node-head",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-avatar",
								style: {
									background: `color-mix(in srgb, ${hue} 16%, transparent)`,
									color: hue
								},
								children: initialsOf(node.label)
							}),
							node.running || node.completed ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot, {
								state: node.running ? "ongoing" : "done",
								size: 10
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-node-label",
								title: node.label,
								children: node.label
							}),
							node.current ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-self",
								children: "当前"
							}) : null
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-node-metric",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: node.tokens > 0 ? compactNumber(node.tokens) : "—" }),
							node.billed > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "atnet-node-billed",
								children: [compactNumber(node.billed), " billed"]
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "atnet-node-ledger",
								children: ["账本 ", ledgerLabelOf(node.ledgerBalance)]
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atnet-bar",
						"aria-label": "上下文构成",
						children: total > 0 ? node.parts.map((part) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", { style: {
							background: part.color,
							width: `${percent === null ? 0 : part.value / total * percent}%`
						} }, part.key)) : percent !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("i", {
							className: "atnet-bar-fill",
							style: { width: `${percent}%` }
						}) : null
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-node-meta",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: meta || "尚无运行记录" }), percent !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [percent, "%"] }) : null]
					})
				]
			});
		}
		// src/client/agent-network/status.ts
		function sessionStatusOf(waitingUser, running) {
			if (waitingUser) return "waiting-user";
			return running ? "working" : "idle";
		}
		// src/client/agent-network/session-status.tsx
		function iconOf(status) {
			switch (status) {
				case "working": return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconLoadingOutlineRegular, {
					size: 13,
					className: "atnet-session-status-spin"
				});
				case "waiting-user": return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUserOutlineRegular, { size: 13 });
				default: return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPauseOutlineRegular, { size: 12 });
			}
		}
		function labelOf(status) {
			switch (status) {
				case "working": return "working";
				case "waiting-user": return "waiting user";
				default: return "idle";
			}
		}
		function SessionStatusAction({ sessionId, enabled = true }) {
			const live = useAgentNetworkLiveState(sessionId, enabled);
			if (live === null) return null;
			const running = Object.values(live.agents).some((agent) => agent.running);
			const status = sessionStatusOf(live.waitingUser, running);
			const label = labelOf(status);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				className: "atnet-session-status atnet-session-status-" + status,
				title: label,
				"aria-label": label,
				children: [iconOf(status), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: label })]
			});
		}
		// src/client/agent-network/style.ts
		const AGENT_NETWORK_STYLE_ID = "dsh-arch-team/agent-network.css";
		const agentNetworkStyles = String.raw`
.atnet-assistant-display {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin: 12px 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.atnet-commander-report {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin: 12px 0;
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.atnet-commander-report-title {
  margin-bottom: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 600;
}
.atnet-actual-context {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 28px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  white-space: nowrap;
}
.atnet-actual-context strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 550;
}
.atnet-cache-guard-frame {
  box-sizing: border-box;
  display: flex;
  justify-content: center;
  padding: 6px calc(var(--dsh-composer-side-clearance) + 16px) 10px;
}
.atnet-cache-guard-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: var(--dsh-chat-content-width);
  min-width: 0;
  padding: 20px 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-panel);
  color: var(--dsw-alias-label-primary);
}
.atnet-cache-guard-header {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 0 24px;
}
.atnet-cache-guard-eyebrow {
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
}
.atnet-cache-guard-title {
  margin: 0;
  font-size: 16px;
  font-weight: 550;
  line-height: 24px;
  overflow-wrap: anywhere;
}
.atnet-cache-guard-options {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 8px;
  padding: 4px 12px;
}
.atnet-cache-guard-option-row {
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-md);
}
.atnet-cache-guard-option-row:hover,
.atnet-cache-guard-option-row[data-selected="true"] {
  background: var(--dsw-alias-interactive-bg-hover);
}
.atnet-cache-guard-option-row[data-selected="true"] {
  border-color: var(--dsw-alias-border-l2);
}
.atnet-cache-guard-option {
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  padding: 8px 12px 8px 8px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.atnet-cache-guard-option:disabled {
  cursor: default;
  opacity: .6;
}
.atnet-cache-guard-option-number {
  display: grid;
  place-items: center;
  flex: 0 0 20px;
  width: 20px;
  height: 20px;
  margin-top: 2px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}
.atnet-cache-guard-option-copy {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.atnet-cache-guard-option-label {
  font-size: 14px;
  font-weight: 550;
  line-height: 24px;
}
.atnet-cache-guard-option-description {
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.atnet-cache-guard-footer {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  margin-top: 12px;
  padding: 0 19px 0 19px;
}
.atnet-cache-guard-progress {
  flex: none;
  padding: 0 4px;
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  font-weight: 500;
  line-height: 24px;
  white-space: nowrap;
}
.atnet-cache-guard-feedback {
  flex: 1;
  min-width: 0;
  min-height: 16px;
  color: var(--dsw-alias-state-error-primary, var(--color-red-500));
  font-size: 11px;
  line-height: 16px;
  text-align: right;
  overflow-wrap: anywhere;
}
.atnet-cache-guard-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 12px;
}
.atnet-cache-guard-action {
  box-sizing: border-box;
  flex: none;
  width: auto;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  white-space: nowrap;
  cursor: pointer;
}
.atnet-cache-guard-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.atnet-cache-guard-action:disabled {
  cursor: default;
  opacity: .45;
}
.atnet-cache-guard-action-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
.atnet-cache-guard-action-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  filter: brightness(1.06);
}
@media (width <= 720px) {
  .atnet-cache-guard-frame {
    padding: 6px 12px 10px;
  }
  .atnet-cache-guard-card {
    padding-top: 14px;
  }
  .atnet-cache-guard-header {
    padding: 0 16px;
  }
  .atnet-cache-guard-footer {
    align-items: flex-end;
    padding: 0 12px;
  }
}
.atnet-prompt-view {
  box-sizing: border-box;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  width: min(100%, 980px);
  min-height: 100%;
  margin: 0 auto;
  padding: 20px 24px 28px;
  color: var(--dsw-alias-label-primary);
}
.atnet-prompt-state {
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.atnet-prompt-toolbar,
.atnet-prompt-title,
.atnet-prompt-footer {
  display: flex;
  align-items: center;
}
.atnet-prompt-toolbar {
  justify-content: space-between;
  gap: 12px;
}
.atnet-prompt-title {
  gap: 8px;
  min-width: 0;
}
.atnet-prompt-title strong {
  font-size: 14px;
  font-weight: 600;
}
.atnet-prompt-title span,
.atnet-prompt-count {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.atnet-prompt-title span[data-customized="true"] {
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
}
.atnet-prompt-editor {
  box-sizing: border-box;
  flex: 1;
  width: 100%;
  min-height: 360px;
  resize: vertical;
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  outline: none;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  tab-size: 2;
}
.atnet-prompt-editor:focus {
  border-color: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
}
.atnet-prompt-editor:disabled {
  opacity: .65;
}
.atnet-prompt-footer {
  gap: 8px;
  min-height: 30px;
}
.atnet-prompt-actions {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.atnet-prompt-feedback {
  flex: 1;
  min-width: 0;
  min-height: 18px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.atnet-prompt-feedback[role="alert"] {
  color: var(--dsw-alias-state-error-primary, var(--color-red-500));
}
.atnet-prompt-button {
  box-sizing: border-box;
  flex: none;
  width: auto;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.atnet-prompt-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.atnet-prompt-button[aria-pressed="true"] {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-brand-primary);
}
.atnet-prompt-button:disabled {
  cursor: default;
  opacity: .45;
}
.atnet-prompt-button-primary {
  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
.atnet-prompt-button-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  filter: brightness(1.06);
}
.atnet-recovery-button {
  display: grid;
  place-items: center;
  flex: none;
  order: -1;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.atnet-recovery-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.atnet-recovery-button:disabled {
  cursor: default;
  opacity: .55;
}
.atnet-silent-mode-button {
  display: grid;
  place-items: center;
  flex: none;
  order: -2;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.atnet-silent-mode-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.atnet-silent-mode-button[data-active="true"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.atnet-silent-mode-button:disabled {
  cursor: default;
  opacity: .55;
}
.atnet-recovery-spin {
  animation: atnet-session-status-spin 1.2s linear infinite;
}
.atnet-recovery-hint {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.55;
}
.atnet-recovery-error {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font-size: 13px;
  line-height: 1.55;
}
.atnet-session-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  box-sizing: border-box;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 550;
  line-height: 1;
  white-space: nowrap;
}
.atnet-session-status-working {
  color: #4f7cff;
  border-color: #4f7cff6b;
  background: #4f7cff12;
}
.atnet-session-status-waiting-user {
  color: #d48a14;
  border-color: #d48a146b;
  background: #d48a1412;
}
.atnet-session-status-idle {
  color: var(--dsw-alias-label-tertiary);
}
.atnet-session-status-spin {
  animation: atnet-session-status-spin 1.2s linear infinite;
}
@keyframes atnet-session-status-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .atnet-session-status-spin {
    animation: none;
  }
}
.atnet-panel {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  padding: 8px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.atnet-card {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.atnet-panel > .atnet-card {
  flex: 1 1 auto;
  min-height: 0;
}
.atnet-card-unframed {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.atnet-card-unframed.atnet-network-running {
  background: linear-gradient(180deg, color-mix(in srgb, #4f7cff 9%, transparent), transparent 38%);
}
.atnet-card-unframed.atnet-network-waiting {
  background: linear-gradient(180deg, color-mix(in srgb, #8d68d8 8%, transparent), transparent 38%);
}

.atnet-card-unframed .atnet-stage {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  overflow-x: hidden;
  overflow-y: auto;
}
.atnet-card-unframed .atnet-canvas {
  min-width: 0;
}
.atnet-card-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-width: 0;
  margin-bottom: 10px;
}
.atnet-card-title-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  font-size: 13px;
  font-weight: 650;
}
.atnet-card-sub {
  min-width: 0;
  flex: 1 1 160px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 1.4;
}
.cm-model-row,
.cm-model-list-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cm-model-row {
  flex-wrap: wrap;
  margin: -2px 0 10px;
}
.cm-model-caption,
.cm-model-list-title > span {
  flex: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.cm-model-current,
.cm-model-list-title > button {
  min-width: 0;
  padding: 3px 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.cm-model-current {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cm-model-current:disabled,
.cm-model-option:disabled {
  opacity: .55;
  cursor: default;
}
.cm-model-current:hover:not(:disabled),
.cm-model-list-title > button:hover,
.cm-model-option:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.cm-model-list {
  max-height: 210px;
  margin: -2px 0 10px;
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
}
.cm-model-list-title {
  justify-content: space-between;
  margin-bottom: 4px;
}
.cm-model-option {
  display: block;
  width: 100%;
  padding: 6px 7px;
  overflow: hidden;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.cm-model-option[data-selected='true'] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4f7cff) 10%, transparent);
  color: var(--dsw-alias-brand-primary, #4f7cff);
}
.cm-model-failure {
  flex-basis: 100%;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  line-height: 1.45;
}
.atnet-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.atnet-chip {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.atnet-chip-on {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent);
}
.atnet-chip.atnet-chip-working {
  color: #4f7cff;
  border-color: #4f7cff6b;
  background: #4f7cff12;
}
.atnet-chip.atnet-chip-waiting-user {
  color: #d48a14;
  border-color: #d48a146b;
  background: #d48a1412;
}
.atnet-toggle {
  cursor: pointer;
  font: inherit;
  color: var(--dsw-alias-brand-primary, var(--color-blue-500));
}
.atnet-toggle:hover {
  border-color: var(--dsw-alias-brand-primary, var(--color-blue-500));
}
.atnet-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 5px 12px;
  margin: 0 0 10px;
  color: var(--dsw-alias-label-secondary);
  font-size: 10.5px;
}
.atnet-legend > span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.atnet-legend i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}
.atnet-legend .atnet-free {
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 18%, transparent);
}
.atnet-legend .atnet-edge {
  width: 14px;
  height: 0;
  border-radius: 0;
  border-top: 2px dashed var(--dsw-alias-label-secondary);
}
.atnet-stage {
  max-height: 560px;
  overflow: auto;
  overscroll-behavior-x: contain;
  overflow-x: hidden;
}
.atnet-stage-all {
  max-height: none;
}
.atnet-canvas {
  position: relative;
  min-height: 140px;
  margin: 0 auto;
}
.atnet-links {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.atnet-link {
  fill: none;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.5px;
  stroke-opacity: .42;
  transition: stroke-opacity .2s ease, filter .2s ease;
}
.atnet-link-live {
  stroke-width: 2px;
  stroke-opacity: .82;
  stroke-dasharray: 4 5;
  animation: atnet-dash 1.1s linear infinite;
}
.atnet-focus .atnet-link {
  stroke-opacity: .1;
}
.atnet-focus .atnet-link-on .atnet-link {
  stroke-opacity: .95;
}
.atnet-node {
  position: absolute;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 7px 9px;
  border: 0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  border-top: 2px solid var(--atnet-state-color);
  border-radius: 10px;
  background:
    linear-gradient(118deg,
      color-mix(in srgb, var(--atnet-state-color) 9%, transparent),
      transparent 52%,
      color-mix(in srgb, var(--atnet-state-color) 10%, transparent)),
    color-mix(in srgb, var(--dsw-alias-bg-layer-2) 65%, var(--dsw-alias-bg-layer-1));
  box-shadow: 0 1px 2px color-mix(in srgb, var(--color-neutral-500) 10%, transparent);
  color: var(--dsw-alias-label-primary);
  outline: none;
  cursor: pointer;
  transition: opacity .2s ease, transform .2s ease, border-color .2s ease, box-shadow .2s ease, background .2s ease;
}
.atnet-node:hover, .atnet-node:focus-visible, .atnet-node-hover {
  border-color: color-mix(in srgb, var(--atnet-state-color) 28%, var(--dsw-alias-border-l2));
  border-top-color: var(--atnet-state-color);
  background:
    linear-gradient(118deg,
      color-mix(in srgb, var(--atnet-state-color) 12%, transparent),
      transparent 52%,
      color-mix(in srgb, var(--atnet-state-color) 13%, transparent)),
    color-mix(in srgb, var(--dsw-alias-bg-layer-2) 55%, var(--dsw-alias-bg-layer-1));
  box-shadow: 0 2px 10px color-mix(in srgb, var(--color-neutral-500) 18%, transparent);
  transform: translateY(-1px);
}
.atnet-node-compact {
  padding: 5px 7px;
  border-radius: 8px;
}
.atnet-node:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--color-blue-500));
  outline-offset: 1px;
}
.atnet-focus .atnet-node:not(.atnet-node-connected) {
  opacity: .45;
}
.atnet-node-current {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--color-blue-500)) 55%, var(--dsw-alias-border-l2));
  border-top-color: var(--atnet-state-color);
}
.atnet-node-head {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}
.atnet-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  font-size: 9px;
  font-weight: 700;
}
.atnet-node-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  font-weight: 650;
  line-height: 1.35;
}
.atnet-self {
  flex: none;
  padding: 0 5px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  font-size: 9px;
  line-height: 1.6;
}
.atnet-node-metric {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 4px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.atnet-node-billed {
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
}
.atnet-node-ledger {
  margin-left: auto;
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.atnet-bar {
  display: flex;
  height: 6px;
  margin-top: 7px;
  overflow: hidden;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 16%, transparent);
}
.atnet-bar i {
  display: block;
  height: 100%;
  min-width: 1px;
}
.atnet-node-meta {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px;
  margin-top: auto;
  padding-top: 5px;
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.atnet-node-meta span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.atnet-empty, .atnet-error {
  padding: 18px 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 1.5;
  text-align: center;
}
.atnet-error {
  color: var(--dsw-alias-state-error-primary, var(--color-red-500));
}
@keyframes atnet-dash {
  to { stroke-dashoffset: -18; }
}
@media (prefers-reduced-motion: reduce) {
  .atnet-link-live {
    animation: none;
  }
  .atnet-node {
    transition: none;
  }
}
.atledger-view {
  box-sizing: border-box;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 16px;
  width: min(100%, 980px);
  min-height: 100%;
  margin: 0 auto;
  padding: 20px 24px 32px;
  color: var(--dsw-alias-label-primary);
}
.atledger-state-view {
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
  text-align: center;
}
.atledger-state-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.atledger-state-message {
  max-width: 520px;
  font-size: 13px;
  line-height: 1.65;
}
.atledger-retry,
.atledger-filter {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
}
.atledger-retry {
  padding: 5px 12px;
  font-size: 12px;
}
.atledger-header {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.atledger-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 12px;
}
.atledger-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
}
.atledger-summary {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.atledger-refresh-error {
  align-self: flex-start;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-state-error-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.atledger-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.atledger-filter {
  padding: 4px 11px;
  border-color: var(--dsw-alias-border-l1);
  background: transparent;
  font-size: 12px;
  line-height: 1.5;
}
.atledger-filter:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.atledger-filter-active,
.atledger-filter-active:hover {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.atledger-filter:focus-visible,
.atledger-retry:focus-visible,
.atledger-refresh-error:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.atledger-personal {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
}
.atledger-personal-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.atledger-metric {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.atledger-metric-label {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.atledger-metric-value {
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.atledger-personal-lines {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.atledger-personal-line {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 12px;
}
.atledger-personal-line span:first-child {
  min-width: 48px;
  font-weight: 600;
}
.atledger-personal-line span:nth-child(2) {
  color: var(--dsw-alias-label-secondary);
}
.atledger-balance-plus {
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
}
.atledger-balance-minus {
  color: var(--dsw-alias-label-secondary);
}
.atledger-groups {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.atledger-group-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 7px;
}
.atledger-group-head h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
}
.atledger-group-sub {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.atledger-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.atledger-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 12px 14px 13px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
}
.atledger-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}
.atledger-channel {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 11px;
  font-weight: 600;
}
.atledger-direction {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.atledger-direction-received {
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
  font-weight: 600;
}
.atledger-direction-waiting {
  color: var(--dsw-alias-label-secondary);
}
.atledger-time {
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  white-space: nowrap;
}
.atledger-delivery,
.atledger-role-fit {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.55;
}
.atledger-role-fit {
  font-weight: 500;
}
.atledger-body,
.atledger-correction-body {
  min-width: 0;
  margin: 4px 0 0;
  padding: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.65;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.atledger-body {
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.atledger-markdown {
  max-width: 100%;
  min-width: 0;
}
.atledger-markdown > div {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.atledger-markdown > div > :first-child {
  margin-top: 0;
}
.atledger-markdown > div > :last-child {
  margin-bottom: 0;
}
.atledger-markdown p,
.atledger-markdown li,
.atledger-markdown blockquote {
  overflow-wrap: anywhere;
  word-break: break-word;
}
.atledger-markdown pre,
.atledger-markdown table {
  max-width: 100%;
}
.atledger-markdown pre {
  overflow-x: auto;
}
.atledger-markdown code {
  overflow-wrap: anywhere;
  word-break: break-word;
}
.atledger-markdown :not(pre) > code {
  white-space: pre-wrap;
}
.atledger-corrections {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px dashed var(--dsw-alias-border-l2);
}
.atledger-corrections-title {
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
  font-size: 11.5px;
  font-weight: 600;
}
.atledger-correction {
  padding: 7px 9px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
}
.atledger-correction-meta {
  display: flex;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.atledger-empty {
  padding: 28px 12px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  text-align: center;
}
@media (max-width: 720px) {
  .atledger-view {
    padding: 14px 12px 24px;
  }
  .atledger-personal-grid {
    grid-template-columns: 1fr;
  }
}
`;
		// src/client/agent-network/commander-report.ts
		const header = /\bTeam (report-msg|report-close(?: \((result|failure)\))?)\n\n/;
		function parseCommanderReportText(content) {
			const match = header.exec(content);
			if (match === null || match.index === void 0) return null;
			const text = content.slice(match.index + match[0].length).trim();
			if (text === "") return null;
			if (match[1] === "report-msg") return {
				kind: "report-msg",
				text
			};
			return {
				kind: "report-close",
				outcome: match[2],
				text
			};
		}
		const CACHE_GUARD_LABEL_COMPACT = "先压缩";
		const CACHE_GUARD_LABEL_SKIP = "跳过";
		const RESTORE_MARKER = "<!-- dsh-arch-team:cache-guard:";
		const RESTORE_SUFFIX = " -->";
		function parseCacheGuardDetail(detail) {
			if (detail === void 0 || detail === "") throw new Error("缓存检查提示缺少输入还原信息");
			const markerIndex = detail.indexOf(RESTORE_MARKER);
			if (markerIndex < 0) throw new Error("缓存检查提示缺少输入还原信息");
			const payloadStart = markerIndex + 31;
			const payloadEnd = detail.indexOf(RESTORE_SUFFIX, payloadStart);
			if (payloadEnd < 0) throw new Error("缓存检查提示的输入还原信息不完整");
			let payload;
			try {
				payload = JSON.parse(detail.slice(payloadStart, payloadEnd));
			} catch (error) {
				throw new Error("缓存检查提示的输入还原信息无法解析", { cause: error });
			}
			if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new Error("缓存检查提示的输入还原信息格式无效");
			const restoreText = payload.restoreText;
			if (typeof restoreText !== "string") throw new Error("缓存检查提示缺少待还原的输入文字");
			return restoreText;
		}
		// src/client/cache-guard.tsx
		function recordOf$4(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function isCacheGuardPendingQuestion(value) {
			const pending = recordOf$4(value);
			if (pending === null || typeof pending.answer !== "function" || !Array.isArray(pending.questions)) return false;
			if (pending.questions.length !== 1) return false;
			const question = recordOf$4(pending.questions[0]);
			return question !== null && question.id === "architect-cache-prefix" && typeof question.question === "string";
		}
		function cacheGuardQuestionOf(pending) {
			const question = pending.questions[0];
			if (question === void 0) throw new Error("缓存检查提示缺少问题内容");
			return question;
		}
		function errorText$1(reason) {
			return reason instanceof Error ? reason.message : String(reason);
		}
		async function skipCacheGuardQuestion(pending) {
			const question = cacheGuardQuestionOf(pending);
			await pending.answer({ answers: [{
				id: question.id,
				selected: []
			}] });
		}
		async function submitCacheGuardQuestion(pending, selected, inputActions) {
			const question = cacheGuardQuestionOf(pending);
			if (selected === "停止任务") {
				const restoreText = parseCacheGuardDetail(question.detail);
				if (restoreText !== "") inputActions.setDraft(restoreText);
			}
			await pending.answer({ answers: [{
				id: question.id,
				selected: [selected]
			}] });
		}
		function CacheGuardPromptPanel({ pending, inputActions }) {
			const [selected, setSelected] = (0, react.useState)(CACHE_GUARD_LABEL_COMPACT);
			const [busy, setBusy] = (0, react.useState)(null);
			const [error, setError] = (0, react.useState)(null);
			const question = cacheGuardQuestionOf(pending);
			const options = question.options ?? [];
			const skip = () => {
				if (busy !== null) return;
				setBusy("skip");
				setError(null);
				skipCacheGuardQuestion(pending).catch((reason) => {
					setBusy(null);
					setError(errorText$1(reason));
				});
			};
			const submit = () => {
				if (busy !== null || selected === null) return;
				setBusy("submit");
				setError(null);
				submitCacheGuardQuestion(pending, selected, inputActions).catch((reason) => {
					setBusy(null);
					setError(errorText$1(reason));
				});
			};
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atnet-cache-guard-frame",
				"data-cache-guard-key": pending.key ?? question.id,
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
					className: "atnet-cache-guard-card",
					"aria-label": question.header ?? "缓存可能失效",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
							className: "atnet-cache-guard-header",
							children: [question.header === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atnet-cache-guard-eyebrow",
								children: question.header
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", {
								className: "atnet-cache-guard-title",
								children: question.question
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "atnet-cache-guard-options",
							role: "radiogroup",
							"aria-label": question.question,
							children: options.map((option, index) => {
								const checked = selected === option.label;
								return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "atnet-cache-guard-option-row",
									"data-selected": checked ? "true" : void 0,
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
										type: "button",
										role: "radio",
										"aria-checked": checked,
										className: "atnet-cache-guard-option",
										disabled: busy !== null,
										onClick: () => {
											setSelected(option.label);
											setError(null);
										},
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "atnet-cache-guard-option-number",
											"aria-hidden": true,
											children: index + 1
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
											className: "atnet-cache-guard-option-copy",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												className: "atnet-cache-guard-option-label",
												children: option.label
											}), option.description === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												className: "atnet-cache-guard-option-description",
												children: option.description
											})]
										})]
									})
								}, option.label);
							})
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("footer", {
							className: "atnet-cache-guard-footer",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "atnet-cache-guard-progress",
									children: "1 / 1"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "atnet-cache-guard-feedback",
									role: error === null ? "status" : "alert",
									"aria-live": "polite",
									children: error
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "atnet-cache-guard-actions",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: "atnet-cache-guard-action",
										disabled: busy !== null,
										onClick: skip,
										children: busy === "skip" ? "正在跳过…" : CACHE_GUARD_LABEL_SKIP
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: "atnet-cache-guard-action atnet-cache-guard-action-primary",
										disabled: busy !== null || selected === null,
										onClick: submit,
										children: busy === "submit" ? "提交中…" : "提交"
									})]
								})
							]
						})
					]
				})
			});
		}
		// src/client/markdown-labels.ts
		function markdownLabelsOf(t) {
			return {
				code: {
					copyLabel: t?.("copy") ?? "复制",
					copiedLabel: t?.("copied") ?? "已复制",
					toolbarLabels: {
						codeLabel: t?.("codeBlock.title") ?? "代码",
						wrapLabel: t?.("codeBlock.wrap") ?? "自动换行",
						unwrapLabel: t?.("codeBlock.unwrap") ?? "取消自动换行"
					}
				},
				footnotes: t?.("markdown.footnotes") ?? "脚注"
			};
		}
		function useMarkdownLabels(t) {
			return (0, react.useMemo)(() => markdownLabelsOf(t), [t]);
		}
		// src/client/ledger-view.tsx
		const LEDGER_VIEW_ROUTE = "api/dsh-arch-team/ledger";
		const LEDGER_ROLES = [
			{
				id: "architect",
				name: "架构师"
			},
			{
				id: "commander",
				name: "指挥官"
			},
			{
				id: "explorer",
				name: "探索者"
			},
			{
				id: "searcher",
				name: "检索员"
			},
			{
				id: "executor",
				name: "执行者"
			},
			{
				id: "reviewer",
				name: "审查官"
			},
			{
				id: "operator",
				name: "操作员"
			}
		];
		const CHANNEL_ORDER = [
			"blocking_question",
			"async_question",
			"task",
			"work"
		];
		const CHANNEL_LABEL = {
			blocking_question: "阻塞式提问",
			async_question: "消息式问答",
			task: "任务",
			work: "工作"
		};
		const CHANNEL_SHORT = {
			blocking_question: "待回答",
			async_question: "消息问答",
			task: "待交付",
			work: "工作在途"
		};
		function recordOf$3(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function isRoleId(value) {
			return typeof value === "string" && LEDGER_ROLES.some((role) => role.id === value);
		}
		function isChannel(value) {
			return typeof value === "string" && CHANNEL_ORDER.includes(value);
		}
		function parseItem(raw) {
			const value = recordOf$3(raw);
			if (value === null || !isChannel(value.channel) || typeof value.from !== "string" || typeof value.to !== "string" || typeof value.fromName !== "string" || typeof value.toName !== "string" || typeof value.createdAt !== "number" || typeof value.body !== "string" || typeof value.canConfirmReceipt !== "boolean" || !Array.isArray(value.corrections)) return null;
			const delivery = typeof value.delivery === "string" ? value.delivery : null;
			const deliveryLabel = typeof value.deliveryLabel === "string" ? value.deliveryLabel : null;
			const corrections = [];
			for (const rawCorrection of value.corrections) {
				const correction = recordOf$3(rawCorrection);
				if (correction === null || typeof correction.at !== "number" || typeof correction.by !== "string" || typeof correction.byName !== "string" || typeof correction.content !== "string") continue;
				corrections.push({
					at: correction.at,
					by: correction.by,
					byName: correction.byName,
					content: correction.content
				});
			}
			return {
				channel: value.channel,
				from: value.from,
				to: value.to,
				fromName: value.fromName,
				toName: value.toName,
				delivery,
				deliveryLabel,
				createdAt: value.createdAt,
				canConfirmReceipt: value.canConfirmReceipt,
				body: value.body,
				corrections
			};
		}
		function parsePersonal(raw) {
			const value = recordOf$3(raw);
			if (value === null || !isRoleId(value.role) || typeof value.name !== "string" || typeof value.teamNet !== "number" || typeof value.waitingForReply !== "number" || typeof value.waitingForDelivery !== "number" || typeof value.owesReply !== "number" || typeof value.owesDelivery !== "number" || !Array.isArray(value.entries)) return null;
			const entries = [];
			for (const rawEntry of value.entries) {
				const entry = recordOf$3(rawEntry);
				if (entry === null || typeof entry.peer !== "string" || typeof entry.peerName !== "string" || !isChannel(entry.channel) || typeof entry.balance !== "number") continue;
				entries.push({
					peer: entry.peer,
					peerName: entry.peerName,
					channel: entry.channel,
					balance: entry.balance
				});
			}
			return {
				role: value.role,
				name: value.name,
				teamNet: value.teamNet,
				waitingForReply: value.waitingForReply,
				waitingForDelivery: value.waitingForDelivery,
				owesReply: value.owesReply,
				owesDelivery: value.owesDelivery,
				entries
			};
		}
		function parseLedgerView(raw) {
			const root = recordOf$3(raw);
			if (root?.ok !== true) return null;
			const value = recordOf$3(root.value);
			if (value === null || typeof value.rootSessionId !== "string" || typeof value.sessionId !== "string" || !isRoleId(value.role) || typeof value.ledgerRevision !== "number" || typeof value.balanceRevision !== "number" || typeof value.initialized !== "boolean" || typeof value.recoveryRequired !== "boolean" || !Array.isArray(value.roles) || !Array.isArray(value.items)) return null;
			const roles = [];
			for (const rawRole of value.roles) {
				const role = recordOf$3(rawRole);
				if (role === null || !isRoleId(role.role) || typeof role.name !== "string" || role.sessionId !== null && typeof role.sessionId !== "string") continue;
				roles.push({
					role: role.role,
					name: role.name,
					sessionId: role.sessionId
				});
			}
			const items = value.items.map(parseItem);
			if (items.some((item) => item === null)) return null;
			return {
				rootSessionId: value.rootSessionId,
				sessionId: value.sessionId,
				role: value.role,
				ledgerRevision: value.ledgerRevision,
				balanceRevision: value.balanceRevision,
				initialized: value.initialized,
				recoveryRequired: value.recoveryRequired,
				roles,
				items,
				personal: parsePersonal(value.personal)
			};
		}
		function errorMessageOf(value) {
			const error = recordOf$3(recordOf$3(value)?.error);
			return typeof error?.message === "string" ? error.message : "账本读取失败";
		}
		function isUnchangedLedgerResponse(raw) {
			const root = recordOf$3(raw);
			const value = recordOf$3(root?.value);
			return root?.ok === true && value?.unchanged === true;
		}
		async function fetchLedger(sessionId, role, known, signal) {
			const body = role === null ? { sessionId } : {
				sessionId,
				personalRole: role
			};
			if (known !== null) {
				body.knownRootSessionId = known.rootSessionId;
				body.knownLedgerRevision = known.ledgerRevision;
			}
			const response = await fetch(LEDGER_VIEW_ROUTE, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal
			});
			const raw = await response.json().catch(() => null);
			if (!response.ok) throw new Error(errorMessageOf(raw));
			if (isUnchangedLedgerResponse(raw)) return { unchanged: true };
			const parsed = parseLedgerView(raw);
			if (parsed === null) throw new Error(errorMessageOf(raw) === "账本读取失败" ? "账本响应格式无效" : errorMessageOf(raw));
			return {
				unchanged: false,
				data: parsed
			};
		}
		function formatTimestamp(timestamp) {
			const date = new Date(timestamp);
			if (Number.isNaN(date.getTime())) return "时间未知";
			return date.toLocaleString("zh-CN", {
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit"
			});
		}
		function signed(value) {
			return value > 0 ? `+${value}` : String(value);
		}
		function cssClassName(...parts) {
			return parts.filter(Boolean).join(" ");
		}
		function DirectionBadge({ role, item }) {
			if (role === null) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				className: "atledger-direction",
				children: [
					item.fromName,
					" → ",
					item.toName
				]
			});
			const received = item.to === role;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				className: cssClassName("atledger-direction", received ? "atledger-direction-received" : "atledger-direction-waiting"),
				children: [
					item.fromName,
					" → ",
					item.toName,
					" · ",
					received ? "待回应" : "等待回应"
				]
			});
		}
		function LedgerCard({ item, role }) {
			const labels = useMarkdownLabels();
			const isReceived = role !== null && item.to === role;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("article", {
				className: "atledger-card",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "atledger-card-head",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "atledger-channel",
								children: CHANNEL_LABEL[item.channel] ?? item.channel
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(DirectionBadge, {
								role,
								item
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
								className: "atledger-time",
								dateTime: new Date(item.createdAt).toISOString(),
								children: formatTimestamp(item.createdAt)
							})
						]
					}),
					item.channel === "task" && item.deliveryLabel !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atledger-delivery",
						children: ["交付类型：", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: item.deliveryLabel })]
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-role-fit",
						children: role === null ? item.channel === "blocking_question" || item.channel === "async_question" ? `${item.toName}待回答 · ${item.fromName}等待` : `${item.fromName}已发出 · ${item.toName}待处理` : isReceived ? `${item.fromName} ${item.canConfirmReceipt ? "正在等你回答" : "正在等你交付"}` : `你正在等${item.toName}${item.canConfirmReceipt ? "回答" : "交付"}`
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-body atledger-markdown",
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MarkdownText, {
							text: item.body,
							labels,
							omitHtml: true,
							textInteractionSource: true
						})
					}),
					item.corrections.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "atledger-corrections",
						"aria-label": "纠正记录",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atledger-corrections-title",
							children: [
								"纠正记录（",
								item.corrections.length,
								"）"
							]
						}), item.corrections.map((correction, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atledger-correction",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "atledger-correction-meta",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
									dateTime: new Date(correction.at).toISOString(),
									children: formatTimestamp(correction.at)
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: correction.byName })]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "atledger-correction-body atledger-markdown",
								children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MarkdownText, {
									text: correction.content,
									labels,
									omitHtml: true,
									textInteractionSource: true
								})
							})]
						}, `${index}:${correction.at}`))]
					}) : null
				]
			});
		}
		function groupItems(items) {
			return CHANNEL_ORDER.map((channel) => ({
				channel,
				items: items.filter((item) => item.channel === channel)
			})).filter((group) => group.items.length > 0);
		}
		function LedgerViewContent({ data, visibleRole, activeRefreshError, onSelectRole, onRetry, onReload }) {
			const personal = visibleRole === null ? null : data.personal?.role === visibleRole ? data.personal : null;
			const visibleItems = (0, react.useMemo)(() => {
				return visibleRole === null ? data.items : data.items.filter((item) => item.from === visibleRole || item.to === visibleRole);
			}, [data, visibleRole]);
			const grouped = (0, react.useMemo)(() => groupItems(visibleItems), [visibleItems]);
			const roleLabel = LEDGER_ROLES.find((role) => role.id === visibleRole)?.name;
			if (data.recoveryRequired) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atledger-view atledger-state-view",
				role: "status",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-state-title",
						children: "账本需要强制恢复"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-state-message",
						children: "当前团队账本格式较旧且仍有未结清交互，账本不会展示或推测历史内容；请先完成团队的强制恢复流程。"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "atledger-retry",
						onClick: onReload,
						children: "刷新"
					})
				]
			});
			if (!data.initialized) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atledger-view atledger-state-view",
				role: "status",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "atledger-state-title",
					children: "账本还未初始化"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "atledger-state-message",
					children: "这个团队还没有产生账本交互。发起工作、提问或任务后会在这里显示未结清内容。"
				})]
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atledger-view",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "atledger-header",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "atledger-heading",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", {
									className: "atledger-title",
									children: "账本"
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "atledger-summary",
									"aria-live": "polite",
									children: visibleRole === null ? `${data.items.length} 项未结清 · 默认全队视角` : `${roleLabel ?? ""} · ${visibleItems.length} 项相关未结清`
								})]
							}),
							activeRefreshError !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "atledger-refresh-error",
								onClick: onRetry,
								children: "刷新失败，保留上次内容；点击重试"
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "atledger-filters",
								role: "tablist",
								"aria-label": "账本视角筛选项",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									role: "tab",
									"aria-selected": visibleRole === null,
									className: cssClassName("atledger-filter", visibleRole === null && "atledger-filter-active"),
									onClick: () => onSelectRole(null),
									children: "全队"
								}), LEDGER_ROLES.map((role) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									role: "tab",
									"aria-selected": visibleRole === role.id,
									className: cssClassName("atledger-filter", visibleRole === role.id && "atledger-filter-active"),
									onClick: () => onSelectRole(role.id),
									children: role.name
								}, role.id))]
							})
						]
					}),
					visibleRole === null ? null : personal !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "atledger-personal",
						"aria-label": "个人账本摘要",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atledger-personal-grid",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "atledger-metric",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "atledger-metric-label",
										children: "我待回应"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", {
										className: "atledger-metric-value",
										children: [
											personal.owesReply,
											" 个问答 · ",
											personal.owesDelivery,
											" 项交付"
										]
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "atledger-metric",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "atledger-metric-label",
										children: "我在等谁"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", {
										className: "atledger-metric-value",
										children: [
											personal.waitingForReply,
											" 个问答 · ",
											personal.waitingForDelivery,
											" 项交付"
										]
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "atledger-metric",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "atledger-metric-label",
										children: "团队净额"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
										className: "atledger-metric-value",
										children: signed(personal.teamNet)
									})]
								})
							]
						}), personal.entries.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "atledger-personal-lines",
							"aria-label": "正负余额",
							children: personal.entries.map((entry, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "atledger-personal-line",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: entry.peerName }),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: CHANNEL_SHORT[entry.channel] ?? entry.channel }),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
										className: entry.balance > 0 ? "atledger-balance-plus" : "atledger-balance-minus",
										children: [
											signed(entry.balance),
											" · ",
											entry.balance > 0 ? "待你回应" : "你在等待"
										]
									})
								]
							}, `${entry.peer}:${entry.channel}:${index}`))
						}) : null]
					}) : null,
					grouped.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-empty",
						children: visibleRole === null ? "全队已结清，没有未结清的交互。" : `${roleLabel ?? "这个角色"}目前没有未结项的交互。`
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-groups",
						children: grouped.map((group) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
							className: "atledger-group",
							"aria-label": CHANNEL_LABEL[group.channel],
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "atledger-group-head",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: CHANNEL_LABEL[group.channel] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									className: "atledger-group-sub",
									children: [group.items.length, " 项"]
								})]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "atledger-cards",
								children: group.items.map((item, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(LedgerCard, {
									item,
									role: visibleRole
								}, `${item.channel}:${item.from}:${item.to}:${item.createdAt}:${index}`))
							})]
						}, group.channel))
					})
				]
			});
		}
		function LedgerPanel({ sessionId }) {
			const [selectedRole, setSelectedRole] = (0, react.useState)(null);
			const [state, setState] = (0, react.useState)({
				key: "",
				data: null,
				loading: true,
				error: null,
				refreshError: null
			});
			const [reloadToken, setReloadToken] = (0, react.useState)(0);
			const stateRef = (0, react.useRef)(state);
			stateRef.current = state;
			const inFlightRef = (0, react.useRef)(false);
			const controllerRef = (0, react.useRef)(null);
			const visibleRole = selectedRole;
			const requestKey = `${sessionId}:${visibleRole ?? "all"}`;
			(0, react.useEffect)(() => {
				setSelectedRole(null);
			}, [sessionId]);
			(0, react.useEffect)(() => {
				let disposed = false;
				let timer;
				const request = async (background) => {
					if (inFlightRef.current) {
						controllerRef.current?.abort();
						inFlightRef.current = false;
					}
					inFlightRef.current = true;
					const controller = new AbortController();
					controllerRef.current = controller;
					if (!background) setState((previous) => ({
						key: requestKey,
						data: previous.key === requestKey ? previous.data : null,
						loading: true,
						error: null,
						refreshError: null
					}));
					try {
						const known = stateRef.current.data !== null && stateRef.current.key === requestKey ? {
							rootSessionId: stateRef.current.data.rootSessionId,
							ledgerRevision: stateRef.current.data.ledgerRevision
						} : null;
						const result = await fetchLedger(sessionId, visibleRole, known, controller.signal);
						if (disposed) return;
						if (result.unchanged) setState((previous) => previous.key === requestKey && previous.data !== null ? {
							...previous,
							loading: false,
							refreshError: null
						} : previous);
						else setState({
							key: requestKey,
							data: result.data,
							loading: false,
							error: null,
							refreshError: null
						});
					} catch (reason) {
						if (disposed || reason instanceof Error && reason.name === "AbortError") return;
						const message = reason instanceof Error ? reason.message : "账本读取失败";
						setState((previous) => {
							if (background && previous.key === requestKey && previous.data !== null) return {
								...previous,
								loading: false,
								refreshError: message
							};
							return {
								key: requestKey,
								data: null,
								loading: false,
								error: message,
								refreshError: null
							};
						});
					} finally {
						if (controllerRef.current === controller) {
							inFlightRef.current = false;
							controllerRef.current = null;
						}
						if (!disposed) timer = setTimeout(() => {
							request(true);
						}, 1200);
					}
				};
				request(false);
				return () => {
					disposed = true;
					controllerRef.current?.abort();
					if (timer !== void 0) clearTimeout(timer);
				};
			}, [
				requestKey,
				reloadToken,
				sessionId,
				visibleRole
			]);
			const active = state.key === requestKey ? state : {
				key: requestKey,
				data: null,
				loading: true,
				error: null,
				refreshError: null
			};
			if (active.error !== null) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atledger-view atledger-state-view",
				role: "alert",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-state-title",
						children: "账本暂时无法读取"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "atledger-state-message",
						children: active.error
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "atledger-retry",
						onClick: () => setReloadToken((value) => value + 1),
						children: "重试"
					})
				]
			});
			if (active.data === null || active.loading) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atledger-view atledger-state-view",
				"aria-live": "polite",
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "atledger-state-title",
					children: "正在读取账本…"
				})
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(LedgerViewContent, {
				data: active.data,
				visibleRole,
				activeRefreshError: active.refreshError,
				onSelectRole: setSelectedRole,
				onRetry: () => setReloadToken((value) => value + 1),
				onReload: () => setReloadToken((value) => value + 1)
			});
		}
		// src/client/role-prompt.tsx
		const ROLE_PROMPT_ROUTE = "api/dsh-arch-team/role-prompt";
		const ROLE_PROMPT_DRAFT_PREFIX = "dsh.arch-team.role-prompt.draft.";
		const ROLE_PROMPT_VIEW_ID = "arch-team-role-prompt";
		const LEDGER_VIEW_ID = "arch-team-team-ledger";
		const ROLE_PROMPT_ROLES = [
			"architect",
			"commander",
			"explorer",
			"searcher",
			"executor",
			"reviewer",
			"operator"
		];
		const ROLE_NAMES = {
			architect: "架构师",
			commander: "指挥官",
			explorer: "探索者",
			searcher: "检索员",
			executor: "执行者",
			reviewer: "审查官",
			operator: "操作员"
		};
		const ROLE_PRESETS = new Set(ROLE_PROMPT_ROLES.map((role) => `arch-team-${role}`));
		function recordOf$2(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function roleOf(value) {
			return typeof value === "string" && ROLE_PROMPT_ROLES.includes(value) ? value : null;
		}
		function rolePromptValueOf(value) {
			const root = recordOf$2(value);
			if (root?.ok !== true) {
				const error = recordOf$2(root?.error);
				throw new Error(typeof error?.message === "string" ? error.message : "提示词请求失败");
			}
			const payload = recordOf$2(root.value);
			const role = roleOf(payload?.role);
			if (role === null || typeof payload?.prompt !== "string" || typeof payload.defaultPrompt !== "string" || typeof payload.customized !== "boolean") throw new Error("提示词响应格式无效");
			return {
				role,
				prompt: payload.prompt,
				defaultPrompt: payload.defaultPrompt,
				customized: payload.customized
			};
		}
		async function jsonPost(body) {
			const response = await fetch(ROLE_PROMPT_ROUTE, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body)
			});
			const value = await response.json();
			if (!response.ok) {
				const error = recordOf$2(recordOf$2(value)?.error);
				throw new Error(typeof error?.message === "string" ? error.message : `提示词请求失败：${response.status}`);
			}
			return value;
		}
		function errorText(reason) {
			return reason instanceof Error ? reason.message : String(reason);
		}
		function rolePromptDraftKey(role) {
			return `${ROLE_PROMPT_DRAFT_PREFIX}${role}`;
		}
		function readRolePromptDraft(role) {
			try {
				return typeof localStorage === "undefined" ? null : localStorage.getItem(rolePromptDraftKey(role));
			} catch {
				return null;
			}
		}
		function writeRolePromptDraft(role, text) {
			try {
				if (typeof localStorage === "undefined") return "草稿存储不可用";
				localStorage.setItem(rolePromptDraftKey(role), text);
				return null;
			} catch (reason) {
				return `草稿保存失败：${errorText(reason)}`;
			}
		}
		function clearRolePromptDraft(role) {
			try {
				if (typeof localStorage !== "undefined") localStorage.removeItem(rolePromptDraftKey(role));
			} catch {}
		}
		function RolePromptView({ sessionId }) {
			const [value, setValue] = (0, react.useState)(null);
			const [draft, setDraft] = (0, react.useState)("");
			const [mode, setMode] = (0, react.useState)("current");
			const [loading, setLoading] = (0, react.useState)(true);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)(null);
			const [notice, setNotice] = (0, react.useState)(null);
			const [reload, setReload] = (0, react.useState)(0);
			(0, react.useEffect)(() => {
				let active = true;
				setValue(null);
				setDraft("");
				setMode("current");
				setLoading(true);
				setBusy(false);
				setError(null);
				setNotice(null);
				jsonPost({ sessionId }).then((response) => {
					if (!active) return;
					const next = rolePromptValueOf(response);
					const stored = readRolePromptDraft(next.role);
					setValue(next);
					setDraft(stored ?? next.prompt);
					setMode(stored !== null && stored !== next.prompt ? "draft" : "current");
					setLoading(false);
				}, (reason) => {
					if (!active) return;
					setError(errorText(reason));
					setLoading(false);
				});
				return () => {
					active = false;
				};
			}, [sessionId, reload]);
			const save = (prompt) => {
				if (busy || value === null) return;
				setBusy(true);
				setError(null);
				setNotice(null);
				jsonPost({
					sessionId,
					prompt
				}).then((response) => {
					const next = rolePromptValueOf(response);
					setValue(next);
					setDraft(next.prompt);
					setMode("current");
					clearRolePromptDraft(next.role);
					setNotice("已保存，所有团队会话下一 turn 生效");
				}, (reason) => {
					setError(errorText(reason));
				}).finally(() => {
					setBusy(false);
				});
			};
			if (loading) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atnet-prompt-view atnet-prompt-state",
				children: "正在读取提示词…"
			});
			if (value === null) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atnet-prompt-view atnet-prompt-state",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "atnet-prompt-feedback",
					role: "alert",
					children: error ?? "提示词不可用"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					className: "atnet-prompt-button",
					onClick: () => {
						setReload((value) => value + 1);
					},
					children: "重试"
				})]
			});
			const roleName = ROLE_NAMES[value.role];
			const displayed = mode === "default" ? value.defaultPrompt : mode === "current" ? value.prompt : draft;
			const status = mode === "draft" ? void 0 : mode === "default" ? "默认" : value.customized ? "已自定义" : "默认";
			const feedback = error ?? notice ?? "";
			const canSave = !busy && displayed !== value.prompt;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "atnet-prompt-view",
				"aria-label": `${roleName}提示词`,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-prompt-toolbar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atnet-prompt-title",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [roleName, "提示词"] }), status === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								"data-customized": mode === "current" && value.customized,
								children: status
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: "atnet-prompt-count",
							children: [displayed.length, " 字符"]
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
						className: "atnet-prompt-editor",
						"aria-label": `${roleName}提示词正文`,
						value: displayed,
						disabled: busy,
						spellCheck: false,
						onChange: (event) => {
							const next = event.target.value;
							setMode("draft");
							setDraft(next);
							setNotice(null);
							setError(writeRolePromptDraft(value.role, next));
						}
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "atnet-prompt-footer",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "atnet-prompt-feedback",
							role: error === null ? "status" : "alert",
							children: feedback
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "atnet-prompt-actions",
							role: "group",
							"aria-label": "提示词来源",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "atnet-prompt-button",
									"aria-pressed": mode === "default",
									disabled: busy,
									onClick: () => {
										setMode("default");
										setNotice(null);
									},
									children: "默认"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "atnet-prompt-button",
									"aria-pressed": mode === "current",
									disabled: busy,
									onClick: () => {
										setMode("current");
										setNotice(null);
									},
									children: "当前"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "atnet-prompt-button",
									"aria-pressed": mode === "draft",
									disabled: busy,
									onClick: () => {
										setMode("draft");
										setNotice(null);
									},
									children: "草稿"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "atnet-prompt-button atnet-prompt-button-primary",
									disabled: !canSave,
									onClick: () => {
										save(displayed === value.defaultPrompt ? null : displayed);
									},
									children: busy ? "保存中…" : "保存"
								})
							]
						})]
					})
				]
			});
		}
		function visiblePreset(value) {
			return typeof value === "string" && ROLE_PRESETS.has(value);
		}
		function installRolePromptView(ctx) {
			const current = ctx.uiSession.adapter.current;
			let disposeView;
			let stopProjection;
			let subscribedProjection;
			const sync = () => {
				const binding = current.getSnapshot();
				const projection = binding.keyedHooks.projection?.("agentPreset");
				if (projection !== subscribedProjection) {
					stopProjection?.();
					stopProjection = void 0;
					subscribedProjection = projection;
					stopProjection = projection?.subscribe(sync);
				}
				const preset = projection?.getSnapshot();
				const visible = binding.key !== void 0 && visiblePreset(preset);
				if (visible && disposeView === void 0) disposeView = ctx.slots.inject("conversation.view", () => ctx.slots.register({
					name: "conversation.view",
					id: ROLE_PROMPT_VIEW_ID,
					order: 40,
					label: "提示词"
				}, RolePromptView));
				else if (!visible && disposeView !== void 0) {
					disposeView();
					disposeView = void 0;
				}
			};
			const stopCurrent = current.subscribe(sync);
			sync();
			return () => {
				stopCurrent();
				stopProjection?.();
				disposeView?.();
			};
		}
		function registerLedgerView(ctx) {
			const binding = ctx.uiSession.adapter.current;
			let subscribedProjection;
			let stopProjection;
			let disposeView;
			const sync = () => {
				const value = binding.getSnapshot();
				const projection = value.keyedHooks.projection?.("agentPreset");
				if (projection !== subscribedProjection) {
					stopProjection?.();
					stopProjection = void 0;
					subscribedProjection = projection;
					stopProjection = projection?.subscribe(sync);
				}
				const preset = projection?.getSnapshot();
				const visible = value.key !== void 0 && visiblePreset(preset);
				if (visible && disposeView === void 0) disposeView = ctx.slots.inject("conversation.view", () => ctx.slots.register({
					name: "conversation.view",
					id: LEDGER_VIEW_ID,
					order: 41,
					label: "账本"
				}, LedgerPanel));
				else if (!visible && disposeView !== void 0) {
					disposeView();
					disposeView = void 0;
				}
			};
			const stopCurrent = binding.subscribe(sync);
			sync();
			return () => {
				stopCurrent();
				stopProjection?.();
				disposeView?.();
			};
		}
		// src/client/team-recovery.tsx
		const STATE_ROUTE = "api/dsh-arch-team/state";
		const RESET_ROUTE = "api/dsh-arch-team/reset";
		function recordOf$1(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function failureOf$1(value) {
			const error = recordOf$1(recordOf$1(value)?.error);
			return typeof error?.message === "string" ? error.message : "强制恢复失败";
		}
		function useTeamSession(sessionId, enabled) {
			const [available, setAvailable] = (0, react.useState)(false);
			(0, react.useEffect)(() => {
				setAvailable(false);
				if (!enabled || sessionId === void 0 || sessionId === "") return void 0;
				const controller = new AbortController();
				let disposed = false;
				fetch(STATE_ROUTE, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId }),
					signal: controller.signal
				}).then(async (response) => {
					const body = await response.json();
					if (!disposed) {
						const value = recordOf$1(recordOf$1(body)?.value);
						setAvailable(response.ok && recordOf$1(body)?.ok === true && (recordOf$1(body)?.recoveryRequired === true || value?.recoveryRequired === true || value?.role !== void 0));
					}
				}).catch((error) => {
					if (!disposed && !(error instanceof DOMException && error.name === "AbortError")) setAvailable(false);
				});
				return () => {
					disposed = true;
					controller.abort();
				};
			}, [enabled, sessionId]);
			return available;
		}
		function TeamRecoveryAction({ sessionId, enabled = true }) {
			const available = useTeamSession(sessionId, enabled);
			const [open, setOpen] = (0, react.useState)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)(null);
			const [toast, setToast] = (0, react.useState)(null);
			if (!available || sessionId === void 0) return null;
			const close = () => {
				if (busy) return;
				setOpen(false);
				setError(null);
			};
			const recover = async () => {
				setBusy(true);
				setError(null);
				try {
					const response = await fetch(RESET_ROUTE, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId })
					});
					const body = await response.json();
					if (!response.ok || recordOf$1(body)?.ok !== true) throw new Error(failureOf$1(body));
					setOpen(false);
					setToast((previous) => ({
						text: "团队已恢复到无工作状态",
						seq: (previous?.seq ?? 0) + 1
					}));
				} catch (reason) {
					setError(reason instanceof Error ? reason.message : String(reason));
				} finally {
					setBusy(false);
				}
			};
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, {
					label: "强制恢复团队",
					side: "top",
					portal: true,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "atnet-recovery-button",
						"aria-label": "强制恢复团队",
						disabled: busy,
						onClick: () => {
							setError(null);
							setOpen(true);
						},
						children: busy ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconLoadingOutlineRegular, {
							size: 14,
							className: "atnet-recovery-spin"
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconRefreshOutlineRegular, { size: 14 })
					})
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Modal, {
					open,
					onClose: close,
					title: "强制恢复团队",
					closeLabel: "关闭",
					tone: "warning",
					description: "这会停止当前团队中所有运行中的 Agent，取消等待中的提问，并清空团队账本。成员会话和历史记录会保留。",
					footer: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
						variant: "outline",
						disabled: busy,
						onClick: close,
						children: "取消"
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
						variant: "primary",
						disabled: busy,
						onClick: () => {
							recover();
						},
						children: busy ? "正在恢复" : "强制恢复"
					})] }),
					children: error === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "atnet-recovery-hint",
						children: "恢复后可以从当前会话继续发起新的团队工作。"
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "atnet-recovery-error",
						role: "alert",
						children: error
					})
				}),
				toast === null ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Toast, {
					text: toast.text,
					tone: "success",
					onDone: () => {
						setToast(null);
					}
				}, toast.seq)
			] });
		}
		// src/client/silent-mode.tsx
		const SILENT_MODE_ROUTE = "api/dsh-arch-team/silent-mode";
		function recordOf(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
		}
		function failureOf(value) {
			const error = recordOf(recordOf(value)?.error);
			return typeof error?.message === "string" ? error.message : "静默模式设置失败";
		}
		async function requestSilentMode(sessionId, enabled, signal) {
			const response = await fetch(SILENT_MODE_ROUTE, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(enabled === void 0 ? { sessionId } : {
					sessionId,
					enabled
				}),
				...signal === void 0 ? {} : { signal }
			});
			const body = await response.json();
			const value = recordOf(recordOf(body)?.value);
			if (!response.ok || recordOf(body)?.ok !== true || typeof value?.enabled !== "boolean") throw new Error(failureOf(body));
			return value.enabled;
		}
		function readSilentMode(sessionId, signal) {
			return requestSilentMode(sessionId, void 0, signal);
		}
		function writeSilentMode(sessionId, enabled) {
			return requestSilentMode(sessionId, enabled);
		}
		function SilentModeIcon() {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				viewBox: "0 0 24 24",
				width: "14",
				height: "14",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: "1.8",
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": true,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M11 5 6 9H3v6h3l5 4V5Z" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "m16 9 5 6" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "m21 9-5 6" })
				]
			});
		}
		function SilentModeToggle({ sessionId, enabled = true }) {
			const [silent, setSilent] = (0, react.useState)(false);
			const [ready, setReady] = (0, react.useState)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)(null);
			const generation = (0, react.useRef)(0);
			(0, react.useEffect)(() => {
				const currentGeneration = generation.current + 1;
				generation.current = currentGeneration;
				setSilent(false);
				setReady(false);
				setBusy(false);
				setError(null);
				if (!enabled || sessionId === "") return void 0;
				const controller = new AbortController();
				let disposed = false;
				readSilentMode(sessionId, controller.signal).then((value) => {
					if (!disposed && generation.current === currentGeneration) setSilent(value);
				}).catch((reason) => {
					if (disposed || reason instanceof DOMException && reason.name === "AbortError") return;
					if (generation.current === currentGeneration) setError(reason instanceof Error ? reason.message : String(reason));
				}).finally(() => {
					if (!disposed && generation.current === currentGeneration) setReady(true);
				});
				return () => {
					disposed = true;
					controller.abort();
				};
			}, [enabled, sessionId]);
			if (!enabled) return null;
			const toggle = () => {
				if (busy || !ready) return;
				const next = !silent;
				const currentGeneration = generation.current;
				setBusy(true);
				setError(null);
				writeSilentMode(sessionId, next).then((value) => {
					if (generation.current === currentGeneration) setSilent(value);
				}).catch((reason) => {
					if (generation.current === currentGeneration) setError(reason instanceof Error ? reason.message : String(reason));
				}).finally(() => {
					if (generation.current === currentGeneration) setBusy(false);
				});
			};
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, {
				label: error ?? (silent ? "静默模式已开启：缓存变化时自动先压缩并继续" : "静默模式已关闭：缓存变化时询问是否先压缩"),
				side: "top",
				portal: true,
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					className: "atnet-silent-mode-button",
					"aria-label": silent ? "关闭静默模式" : "开启静默模式",
					"aria-pressed": silent,
					"data-active": silent ? "true" : void 0,
					disabled: busy || !ready,
					onClick: toggle,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SilentModeIcon, {})
				})
			});
		}
		// src/client/index.tsx
		const TAB_ID = "arch-team-agent-network";
		const TAB_KIND = "arch-team-agent-network";
		function userDisplayEvent(event) {
			if (typeof event !== "object" || event === null) return void 0;
			return event.type === "plugin:dsh-arch-team/user-display" ? event : void 0;
		}
		const name = "arch-team-agent-network";
		const inject = [
			"commandUi",
			"sessions",
			"slots",
			"sidebarRightTabs",
			"uiConversation",
			"uiSession"
		];
		const terminalDisplayDefinition = {
			kind: "arch-team-display",
			target: "chat",
			match: (event) => {
				const display = userDisplayEvent(event);
				return display === void 0 ? null : {
					id: String(display.seq),
					role: "start"
				};
			},
			start: (_context, match) => {
				const event = userDisplayEvent(match.event);
				if (event === void 0) throw new Error("arch-team-display start requires plugin:dsh-arch-team/user-display");
				return {
					seq: event.seq,
					time: event.time,
					turn: event.data.turn,
					step: event.data.step,
					text: event.data.text
				};
			},
			update: (context) => context.state,
			buildViewNode: (context) => context.state === void 0 ? null : {
				key: context.key,
				kind: "arch-team-display",
				id: context.id,
				target: "chat",
				anchorSeq: context.state.seq,
				location: context.start?.location ?? { kind: "unresolved" },
				visibility: "visible",
				groupTree: "turn",
				data: {
					turn: context.state.turn,
					step: context.state.step,
					time: context.state.time,
					text: context.state.text
				}
			}
		};
		function TerminalDisplayView({ node, t }) {
			const labels = useMarkdownLabels(t);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atnet-assistant-display",
				role: "article",
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MarkdownText, {
					text: node.data.text,
					labels
				})
			});
		}
		const commanderReportDefinition = {
			kind: "arch-team-commander-report",
			target: "chat",
			match: (event) => {
				if (event.type !== "user/message" || event.surfaceOp !== "append" || event.data.source.kind !== "agent-message") return null;
				return parseCommanderReportText(event.data.content.filter((block) => block.type === "text").map((block) => block.text).join("")) === null ? null : {
					id: String(event.data.id),
					role: "start",
					exclusive: true
				};
			},
			start: (_context, match) => {
				const event = match.event;
				if (event.type !== "user/message") throw new Error("arch-team-commander-report start requires user/message");
				const report = parseCommanderReportText(event.data.content.filter((block) => block.type === "text").map((block) => block.text).join(""));
				if (report === null) throw new Error("arch-team-commander-report start requires a team report header");
				return {
					seq: event.seq,
					time: event.time,
					...report
				};
			},
			update: (context) => context.state,
			buildViewNode: (context) => context.state === void 0 ? null : {
				key: context.key,
				kind: "arch-team-commander-report",
				id: context.id,
				target: "chat",
				anchorSeq: context.state.seq,
				location: context.start?.location ?? { kind: "unresolved" },
				visibility: "visible",
				groupTree: context.start?.location.kind === "step" && context.start.location.step.step === 1 ? "exchange" : "input",
				data: context.state
			}
		};
		function CommanderReportView({ node, t }) {
			const labels = useMarkdownLabels(t);
			const title = node.data.kind === "report-msg" ? "指挥官中间报告" : node.data.outcome === "failure" ? "指挥官最终报告 · 未完成" : "指挥官最终报告";
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "atnet-commander-report",
				role: "article",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "atnet-commander-report-title",
					children: title
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MarkdownText, {
					text: node.data.text,
					labels
				})]
			});
		}
		function compactTokens(value) {
			if (value < 1e3) return String(value);
			if (value < 1e6) return `${Math.round(value / 100) / 10}K`;
			return `${Math.round(value / 1e5) / 10}M`;
		}
		function ActualContextMeter({ useProjection }) {
			const preset = useProjection("agentPreset");
			const pressure = useProjection("contextPressure");
			const replayTokens = useProjection("archTeamReplayContext") ?? 0;
			const pressureTokens = pressure?.pressureTokens;
			const usedTokens = pressureTokens === void 0 ? void 0 : pressureTokens + replayTokens;
			const contextWindow = pressure?.contextWindow;
			if (preset !== "arch-team-architect" || usedTokens === void 0 || contextWindow === void 0 || contextWindow <= 0) return null;
			const percent = Math.min(100, Math.round(usedTokens / contextWindow * 100));
			const title = `最近请求实际输入 ${usedTokens.toLocaleString()} / 上下文窗口 ${contextWindow.toLocaleString()} tokens`;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				className: "atnet-actual-context",
				title,
				"aria-label": title,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: compactTokens(usedTokens) }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						"aria-hidden": true,
						children: "·"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [percent, "%"] })
				]
			});
		}
		function isArchTeamPreset(preset) {
			return preset?.startsWith("arch-team-") === true;
		}
		function ArchTeamNetworkTab({ ctx, sessionId, useProjection }) {
			if (!isArchTeamPreset(useProjection("agentPreset"))) return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "atnet-panel",
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AgentNetworkPanel, {
					ctx,
					sessionId,
					compact: true
				})
			});
		}
		function ArchTeamSessionStatus({ sessionId, useProjection }) {
			const preset = useProjection("agentPreset");
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SessionStatusAction, {
				sessionId,
				enabled: isArchTeamPreset(preset)
			});
		}
		function ArchTeamRecovery({ sessionId, useProjection }) {
			const preset = useProjection("agentPreset");
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(TeamRecoveryAction, {
				sessionId,
				enabled: isArchTeamPreset(preset)
			});
		}
		function ArchTeamSilentMode({ sessionId, useProjection }) {
			const preset = useProjection("agentPreset");
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SilentModeToggle, {
				sessionId,
				enabled: preset === "arch-team-architect"
			});
		}
		function installStyles() {
			if (typeof document === "undefined") return () => void 0;
			const existing = document.querySelector(`style[data-plugin-css="${AGENT_NETWORK_STYLE_ID}"]`);
			if (existing !== null) {
				existing.textContent = agentNetworkStyles;
				return () => existing.remove();
			}
			const style = document.createElement("style");
			style.dataset.plugin = "dsh-arch-team";
			style.dataset.pluginCss = AGENT_NETWORK_STYLE_ID;
			style.textContent = agentNetworkStyles;
			document.head.appendChild(style);
			return () => style.remove();
		}
		function apply(raw) {
			const ctx = raw;
			ctx.effect(installStyles, "arch-team-agent-network: styles");
			ctx.effect(() => installRolePromptView(ctx), "arch-team-role-prompt: view");
			ctx.effect(() => registerLedgerView(ctx), "arch-team-ledger: view");
			ctx.effect(() => ctx.uiConversation.events.register(terminalDisplayDefinition), "arch-team-terminal-display: node");
			ctx.effect(() => ctx.uiConversation.events.register(commanderReportDefinition), "arch-team-commander-report: node");
			ctx.effect(() => ctx.sidebarRightTabs.register({
				id: TAB_ID,
				kind: TAB_KIND,
				title: () => "Agent 网络",
				guide: [{
					id: TAB_ID,
					order: 40,
					title: () => "Agent 网络",
					description: () => "在聊天右侧观察团队 Agent、上下文和运行状态。"
				}]
			}), "arch-team-agent-network: tab type");
			ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
				name: "sidebar.right.pane.tab",
				key: TAB_ID
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ArchTeamNetworkTab, {
				ctx,
				sessionId: props.sessionId,
				useProjection: props.useProjection
			}))), "arch-team-agent-network: tab body");
			ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
				name: "conversation.session.header.actions",
				id: "arch-team-session-status",
				order: 15
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ArchTeamSessionStatus, {
				sessionId: props.sessionId,
				useProjection: props.useProjection
			}))), "arch-team-agent-network: session header status");
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "arch-team-actual-context",
				order: -10
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ActualContextMeter, { useProjection: props.useProjection }))), "arch-team-agent-network: actual context");
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "arch-team-silent-mode",
				order: -20
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ArchTeamSilentMode, {
				sessionId: props.sessionId,
				useProjection: props.useProjection
			}))), "arch-team-agent-network: silent mode");
			ctx.effect(() => ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
				name: "conversation.input.right",
				id: "arch-team-recovery",
				order: 15
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ArchTeamRecovery, {
				sessionId: props.sessionId,
				useProjection: props.useProjection
			}))), "arch-team-agent-network: input recovery");
			ctx.effect(() => ctx.slots.inject("conversation.composer", () => ctx.slots.register({
				name: "conversation.composer",
				priority: -10,
				select: ({ pendingInteraction }) => isCacheGuardPendingQuestion(pendingInteraction) ? pendingInteraction : null
			}, (props) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CacheGuardPromptPanel, {
				pending: props.matched,
				inputActions: props.inputActions
			}))), "arch-team-cache-guard: composer");
			ctx.effect(() => ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node",
				key: "arch-team-display"
			}, TerminalDisplayView)), "arch-team-terminal-display: renderer");
			ctx.effect(() => ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node",
				key: "arch-team-commander-report"
			}, CommanderReportView)), "arch-team-commander-report: renderer");
		}
		exports.AgentNetworkCard = AgentNetworkCard;
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});
