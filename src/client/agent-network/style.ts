export const AGENT_NETWORK_STYLE_ID = 'dsh-arch-team/agent-network.css'

export const agentNetworkStyles = String.raw`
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
`
