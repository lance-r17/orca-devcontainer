// Self-contained v8.3 EduView Tactile Bento single-page read-only HTML dashboard for :6771.

/**
 * Safely serialize JSON for inline <script> embedding without HTML/JS breakouts.
 */
export function serializeSafeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildBrandMarkSvg() {
  const cx = 18;
  const rx = 15;
  const ry = 7.5;
  const topY = 10.5;
  const stepY = 4.9;
  const bevel = 2.6;
  const fmt = (n) => String(Number(n.toFixed(2)));

  // Top-to-bottom 5-layer stack matching site/src/components/BrandMark.astro, rendered bottom-up.
  const specs = [
    { accent: "#38bdf8", stroke: "#ffffff", sw: "0.95", topOp: "0.44", lOp: "0.58", rOp: "0.32", delay: "-2.4", fanY: "-3.5" },
    { accent: "#4f8ff7", stroke: "#60a5fa", sw: "0.9", topOp: "0.36", lOp: "0.50", rOp: "0.26", delay: "-1.8", fanY: "-1.7" },
    { accent: "#6366f1", stroke: "#818cf8", sw: "0.9", topOp: "0.36", lOp: "0.48", rOp: "0.26", delay: "-1.2", fanY: "0" },
    { accent: "#c86382", stroke: "#c86382", sw: "0.85", topOp: "0.32", lOp: "0.46", rOp: "0.24", delay: "-0.6", fanY: "1.7" },
    { accent: "#ff6b35", stroke: "#ff6b35", sw: "0.85", topOp: "0.34", lOp: "0.48", rOp: "0.26", delay: "0", fanY: "3.5" },
  ];

  const layers = specs
    .map((s, idx) => {
      const cy = topY + idx * stepY;
      const face = `${cx},${fmt(cy - ry)} ${cx + rx},${fmt(cy)} ${cx},${fmt(cy + ry)} ${cx - rx},${fmt(cy)}`;
      const leftB = `${cx - rx},${fmt(cy)} ${cx},${fmt(cy + ry)} ${cx},${fmt(cy + ry + bevel)} ${cx - rx},${fmt(cy + bevel)}`;
      const rightB = `${cx + rx},${fmt(cy)} ${cx},${fmt(cy + ry)} ${cx},${fmt(cy + ry + bevel)} ${cx + rx},${fmt(cy + bevel)}`;
      return (
        `<g class="vm-slab-fan" style="--slab-fan-y:${s.fanY}px">` +
        `<g class="vm-slab-breathe" style="--slab-delay:${s.delay}s">` +
        `<polygon points="${leftB}" fill="${s.accent}" fill-opacity="${s.lOp}"/>` +
        `<polygon points="${rightB}" fill="${s.accent}" fill-opacity="${s.rOp}"/>` +
        `<polygon points="${face}" fill="${s.accent}" fill-opacity="${s.topOp}" stroke="${s.stroke}" stroke-width="${s.sw}" stroke-linejoin="round"/>` +
        `</g></g>`
      );
    })
    .reverse()
    .join("");

  return `<svg class="vm-site-mark" width="28" height="32" viewBox="0 0 36 42" fill="none" shape-rendering="geometricPrecision" aria-hidden="true" focusable="false">${layers}</svg>`;
}

const CSS_TEXT = `
@property --vm-breathe-y {
  syntax: '<length>';
  inherits: false;
  initial-value: 0px;
}
@property --vm-breathe-opacity {
  syntax: '<number>';
  inherits: false;
  initial-value: 0.54;
}
@property --vm-pulse-mix {
  syntax: '<number>';
  inherits: false;
  initial-value: 1;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: #232429;
  color: #17181C;
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  line-height: 1.4;
  -webkit-font-smoothing: antialiased;
}
button {
  font-family: inherit;
  border: none;
  background: none;
  padding: 0;
  color: inherit;
  cursor: pointer;
}
button:focus-visible {
  outline: 2px solid #7C82EB;
  outline-offset: 2px;
}
.ev-shell {
  --cap-sz: 32px;
  --bed-h: 136px;
  background: #232429;
  border-radius: 22px;
  padding: 0 8px 8px;
  max-width: 1440px;
  margin: 0 auto;
}
.ev-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 8px 10px 10px;
  flex-wrap: nowrap;
  min-width: 0;
  color: #FFFFFF;
}
.ev-brand-btn {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 4px 6px 4px 2px;
  border-radius: 12px;
  min-width: 0;
  flex: 1 1 auto;
  max-width: fit-content;
  text-align: left;
  transition: opacity 180ms ease;
}
.ev-brand-btn:hover { opacity: 0.92; }
.vm-site-mark {
  flex-shrink: 0;
  display: block;
  overflow: visible;
  width: 28px;
  height: 32px;
}
.vm-slab-fan {
  transform: translateY(0px);
  transition: transform 300ms cubic-bezier(0.22, 1, 0.36, 1);
}
.vm-slab-breathe {
  --vm-pulse-mix: 1;
  transform: translateY(calc(var(--vm-breathe-y) * var(--vm-pulse-mix)));
  opacity: calc(0.98 + (var(--vm-breathe-opacity) - 0.98) * var(--vm-pulse-mix));
  transition: --vm-pulse-mix 300ms cubic-bezier(0.22, 1, 0.36, 1);
  animation: vm-slab-breathe 4.5s ease-in-out var(--slab-delay, 0s) infinite;
}
@keyframes vm-slab-breathe {
  0%, 100% { --vm-breathe-y: 0px; --vm-breathe-opacity: 0.54; }
  26% { --vm-breathe-y: -2.4px; --vm-breathe-opacity: 1; }
  52% { --vm-breathe-y: 0px; --vm-breathe-opacity: 0.62; }
}
.ev-brand-btn:hover .vm-slab-fan,
.ev-brand-btn:focus-visible .vm-slab-fan {
  transform: translateY(var(--slab-fan-y, 0px));
}
.ev-brand-btn:hover .vm-slab-breathe,
.ev-brand-btn:focus-visible .vm-slab-breathe {
  animation-play-state: paused;
  --vm-pulse-mix: 0;
}
.ev-wordmark {
  font-size: 0.9rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #FFFFFF;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-header-center {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ev-size-dock {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: #17181C;
  padding: 4px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.08);
}
.ev-tier-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: 999px;
  color: #A4A8B8;
  font-size: 0.78rem;
  font-weight: 600;
  white-space: nowrap;
  transition: background-color 180ms ease, color 180ms ease;
}
.ev-tier-btn:hover { color: #FFFFFF; }
.ev-tier-btn.is-active {
  background: #2C2E39;
  color: #FFFFFF;
  box-shadow: inset 0 0 0 1px rgba(124, 130, 235, 0.5);
}
.ev-tier-btn .ev-tier-full { display: none; }
.ev-tier-btn.is-active .ev-tier-short { display: none; }
.ev-tier-btn.is-active .ev-tier-full { display: inline; }
.ev-tier-pill-wrap {
  display: none;
  position: relative;
  flex-shrink: 0;
}
.ev-tier-pill-btn {
  height: 32px;
  background: #17181C;
  color: #FFFFFF;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.76rem;
  font-weight: 600;
  white-space: nowrap;
}
.ev-tier-popover {
  position: fixed;
  width: 236px;
  max-width: calc(100vw - 16px);
  background: #181920;
  color: #FFFFFF;
  border-radius: 16px;
  padding: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.48);
  z-index: 900;
  display: none;
  flex-direction: column;
  gap: 4px;
}
.ev-tier-popover.is-open { display: flex; }
.ev-pop-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 11px;
  text-align: left;
  color: #E2E4EC;
  transition: background-color 160ms ease;
}
.ev-pop-item:hover { background: rgba(255, 255, 255, 0.06); }
.ev-pop-item.is-active { background: rgba(124, 130, 235, 0.22); }
.ev-pop-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ev-pop-txt { display: flex; flex-direction: column; min-width: 0; }
.ev-pop-title { font-size: 0.78rem; font-weight: 700; color: #FFFFFF; }
.ev-pop-desc { font-size: 0.68rem; color: #A1A6B8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-pop-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.ev-pop-burn {
  font-size: 0.68rem;
  font-weight: 600;
  color: #FCA05A;
  background: rgba(252, 160, 90, 0.14);
  padding: 2px 6px;
  border-radius: 999px;
}
.ev-pop-check {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #7C82EB;
  color: #FFFFFF;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
}
.ev-pop-item.is-active .ev-pop-check { opacity: 1; }
.ev-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.ev-sync-meta {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.08);
  padding: 0 11px;
  height: 32px;
  border-radius: 999px;
  font-size: 0.73rem;
  color: #C7CBD8;
  white-space: nowrap;
}
.ev-sync-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #34D399;
  flex-shrink: 0;
}
.ev-sync-dot.is-warn { background: #FCA05A; }
.ev-sync-dot.is-crit { background: #FF6B57; }
.ev-sync-meta.is-err {
  border-color: rgba(255, 107, 87, 0.7);
  background: rgba(255, 107, 87, 0.16);
  color: #FFE4E0;
}
.ev-refresh-alert {
  display: none;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  padding: 9px 14px;
  border-radius: 12px;
  border: 1px solid rgba(255, 107, 87, 0.65);
  background: #FFF5F5;
  color: #991B1B;
  font-size: 0.78rem;
  font-weight: 700;
}
.ev-refresh-alert.is-visible {
  display: flex;
}
.ev-lang-btn {
  height: 32px;
  padding: 0 10px;
  border-radius: 999px;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #9DA2B4;
  font-size: 0.74rem;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.ev-lang-opt.is-active { color: #FFFFFF; }
.ev-signout-btn {
  height: 32px;
  padding: 0 11px;
  border-radius: 999px;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #E2E4EC;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease;
}
.ev-signout-btn:hover {
  background: #2D2F39;
  border-color: rgba(255, 107, 87, 0.6);
  color: #FFFFFF;
}
.ev-signout-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.ev-icon-circle {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #E2E4EC;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 180ms ease, color 180ms ease, transform 160ms ease;
}
.ev-icon-circle:hover { background: #2D2F39; color: #FFFFFF; }
.ev-icon-circle.is-stress-on {
  background: #FF6B57;
  border-color: #FF6B57;
  color: #FFFFFF;
}
.ev-icon-circle.is-spinning svg {
  animation: ev-spin 700ms linear infinite;
}
@keyframes ev-spin {
  to { transform: rotate(360deg); }
}

.ev-canvas {
  background: #FFFFFF;
  border-radius: 18px;
  padding: 18px;
  display: grid;
  grid-template-columns: 1.02fr 1.32fr 0.98fr;
  gap: 16px;
  align-items: start;
}
.ev-col {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.ev-card-title {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.ev-card-sub {
  margin: 2px 0 0;
  font-size: 0.74rem;
  opacity: 0.78;
}

/* Left Column */
.ev-violet-card {
  position: relative;
  background: #7C82EB;
  color: #FFFFFF;
  border-radius: 20px;
  padding: 20px 20px 58px;
  min-height: 168px;
  overflow: hidden;
  box-shadow: 0 10px 24px rgba(124, 130, 235, 0.2);
}
.ev-violet-card > div {
  position: relative;
  z-index: 2;
  min-width: 0;
}
.ev-violet-card h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.015em;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  position: relative;
  z-index: 2;
}
.ev-violet-card p {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.45;
  min-height: calc(12px * 1.45 * 3);
  max-height: calc(12px * 1.45 * 3);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: rgba(255,255,255,0.9);
  max-width: calc(100% - 76px);
  position: relative;
  z-index: 2;
}
.ev-hero-art {
  position: absolute;
  right: 14px;
  bottom: 12px;
  width: 64px;
  height: 64px;
  opacity: 0.22;
  color: #FFFFFF;
  pointer-events: none;
  z-index: 1;
}
.ev-notch-bl {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 48px;
  height: 48px;
  border-radius: 0 22px 0 0;
  background: #FFFFFF;
  display: flex;
  align-items: flex-end;
  justify-content: flex-start;
  padding: 0 8px 6px 2px;
  z-index: 3;
}
.ev-notch-bl::before {
  content: "";
  position: absolute;
  left: 0;
  top: -16px;
  width: 16px;
  height: 16px;
  background: radial-gradient(circle at 100% 0%, transparent 16px, #FFFFFF 16.5px);
  pointer-events: none;
}
.ev-notch-bl::after {
  content: "";
  position: absolute;
  right: -16px;
  bottom: 0;
  width: 16px;
  height: 16px;
  background: radial-gradient(circle at 100% 0%, transparent 16px, #FFFFFF 16.5px);
  pointer-events: none;
}
.ev-notch-btn-inner {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: #232429;
  color: #FFFFFF;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 4px 10px rgba(23, 24, 28, 0.22);
  transition: transform 180ms ease, background-color 180ms ease;
}
.ev-notch-bl:hover .ev-notch-btn-inner,
.ev-notch-br:hover .ev-notch-btn-inner {
  transform: scale(1.06);
  background: #111216;
}

.ev-kpi-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.ev-kpi-card {
  border-radius: 18px;
  padding: 13px 14px;
  min-width: 0;
}
.ev-kpi-warm { background: #F7F3F0; }
.ev-kpi-cool { background: #F3F3FB; }
.ev-kpi-lbl {
  font-size: 0.72rem;
  font-weight: 600;
  color: #5C6070;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-kpi-val {
  margin-top: 4px;
  font-size: 1.48rem;
  font-weight: 800;
  color: #17181C;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
}
.ev-kpi-foot {
  margin-top: 3px;
  font-size: 0.7rem;
  color: #6B7082;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ev-role-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.ev-role-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 40px;
  padding: 0 10px;
  border-radius: 15px;
  background: #F6F6F8;
  border: 1px solid #EAEBEF;
  font-size: 0.8rem;
  font-weight: 700;
  color: #2B2D38;
  transition: background-color 180ms ease, border-color 180ms ease, color 180ms ease;
  white-space: nowrap;
  min-width: 0;
}
.ev-role-btn:hover { background: #EFEFF4; }
.ev-role-btn.is-active {
  background: #232429;
  border-color: #232429;
  color: #FFFFFF;
}

.ev-dark-card {
  position: relative;
  background: #232429;
  color: #FFFFFF;
  border-radius: 20px;
  padding: 16px 16px 22px 16px;
  height: auto;
  overflow: hidden;
}
.ev-verdict-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 30px;
  margin-bottom: 6px;
  flex-wrap: nowrap;
}
.ev-verdict-tag-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ev-brain-icon {
  width: 30px;
  height: 30px;
  border-radius: 10px;
  background: rgba(124, 130, 235, 0.22);
  color: #B4B8FA;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ev-verdict-action {
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(52, 211, 153, 0.18);
  color: #6EE7B7;
  white-space: nowrap;
}
.ev-verdict-action.is-degrade {
  background: rgba(252, 160, 90, 0.22);
  color: #FDBA74;
}
.ev-verdict-action.is-defer {
  background: rgba(255, 107, 87, 0.22);
  color: #FCA5A5;
}
.ev-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  color: #E2E4EC;
  font-size: 0.71rem;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 160ms ease;
}
.ev-copy-btn:hover { background: rgba(255, 255, 255, 0.18); color: #FFFFFF; }
.ev-dark-title {
  font-size: 16.5px;
  font-weight: 700;
  line-height: 1.25;
  margin: 4px 0 6px;
  position: relative;
  z-index: 2;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #FFFFFF;
}
.ev-dark-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  min-height: calc(12px * 1.5 * 2);
  max-height: calc(12px * 1.5 * 2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: #B0B5C4;
  max-width: 86%;
  position: relative;
  z-index: 2;
}
.ev-medallions {
  margin-top: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  padding-right: 48px;
}
.ev-medallion {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  font-size: 0.71rem;
  font-weight: 600;
  color: #E5E7F0;
  white-space: nowrap;
}
.ev-medallion-rank {
  font-size: 0.65rem;
  font-weight: 800;
  color: #7C82EB;
}
.ev-notch-br {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 48px;
  height: 48px;
  border-radius: 22px 0 0 0;
  background: #FFFFFF;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 0 2px 6px 8px;
  z-index: 3;
}
.ev-notch-br::before {
  content: "";
  position: absolute;
  right: 0;
  top: -16px;
  width: 16px;
  height: 16px;
  background: radial-gradient(circle at 0% 0%, transparent 16px, #FFFFFF 16.5px);
  pointer-events: none;
}
.ev-notch-br::after {
  content: "";
  position: absolute;
  left: -16px;
  bottom: 0;
  width: 16px;
  height: 16px;
  background: radial-gradient(circle at 0% 0%, transparent 16px, #FFFFFF 16.5px);
  pointer-events: none;
}

/* Center Column */
.ev-island {
  background: #F6F6F8;
  border-radius: 22px;
  padding: 15px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.ev-island-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ev-island-hd h2 {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.ev-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 999px;
  background: #FFFFFF;
  border: 1px solid #E5E6EC;
  font-size: 0.74rem;
  font-weight: 700;
  color: #232429;
  white-space: nowrap;
  flex-shrink: 0;
}
.ev-filter-pill:hover { border-color: #C7CAD6; }

.ev-rating-pill {
  background: #FFFFFF;
  border: 1px solid #ECECF0;
  border-radius: 15px;
  padding: 10px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.ev-rat-main {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1;
}
.ev-rat-icon {
  width: 28px;
  height: 28px;
  border-radius: 9px;
  background: #F3F3FB;
  color: #7C82EB;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ev-rat-txt {
  min-width: 0;
  flex: 1;
}
#ev-rat-title,
#ev-rat-sub {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#ev-rat-title {
  font-size: 0.76rem;
  font-weight: 700;
  color: #17181C;
}
#ev-rat-sub {
  font-size: 0.68rem;
  color: #666B7D;
  margin-top: 1px;
}
.ev-rat-badge {
  font-size: 0.68rem;
  font-weight: 800;
  color: #232429;
  background: #F6F6F8;
  border: 1px solid #EAEBEF;
  padding: 3px 8px;
  border-radius: 999px;
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.ev-energy-card {
  background: #FCA05A;
  color: #17181C;
  border-radius: 20px;
  padding: 15px;
}
.ev-energy-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.ev-seg-toggle {
  display: inline-flex;
  background: rgba(23, 24, 28, 0.14);
  padding: 3px;
  border-radius: 999px;
  gap: 2px;
}
.ev-seg-btn {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 700;
  color: #232429;
  transition: background-color 160ms ease, color 160ms ease;
}
.ev-seg-btn.is-active {
  background: #232429;
  color: #FFFFFF;
}
.ev-cap-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
  align-items: end;
}
.ev-cap-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ev-cap-bed {
  height: var(--bed-h);
  width: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  position: relative;
}
.ev-cap-track {
  position: relative;
  width: var(--cap-sz);
  height: var(--bed-h);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.34);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.ev-cap-pill {
  width: var(--cap-sz);
  min-height: var(--cap-sz);
  height: calc(var(--cap-sz) + (var(--bed-h) - var(--cap-sz)) * var(--bar-frac, 0));
  border-radius: 999px;
  background: #FFFFFF;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  padding: 0;
  transition: height 420ms cubic-bezier(0.22, 1, 0.36, 1), background-color 240ms ease;
  position: relative;
  overflow: hidden;
  box-shadow: 0 3px 10px rgba(23, 24, 28, 0.12);
}
.ev-cap-cell.is-winner .ev-cap-pill {
  background-color: #232429;
  background-image: repeating-linear-gradient(
    -45deg,
    rgba(255, 255, 255, 0.14) 0px,
    rgba(255, 255, 255, 0.14) 4px,
    transparent 4px,
    transparent 8px
  );
}
.ev-cap-cell.is-blocked .ev-cap-pill {
  background: rgba(255, 255, 255, 0.65);
}
.ev-cap-cell.is-inactive .ev-cap-pill {
  background: rgba(255, 255, 255, 0.48);
  box-shadow: none;
}
.ev-cap-head {
  width: var(--cap-sz);
  height: var(--cap-sz);
  aspect-ratio: 1 / 1;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #232429;
  color: #FFFFFF;
  font-size: 0.7rem;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.ev-cap-cell.is-winner .ev-cap-head {
  background: #FFFFFF;
  color: #232429;
}
.ev-cap-cell.is-blocked .ev-cap-head {
  background: #B93822;
  color: #FFFFFF;
}
.ev-cap-cell.is-inactive .ev-cap-head {
  background: #6E5A4C;
  color: #FFFFFF;
}
.ev-cap-foot {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  width: 100%;
  text-align: center;
}
.ev-cap-logo {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
}
.ev-cap-name {
  font-size: 0.69rem;
  font-weight: 700;
  color: #17181C;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.ev-cap-win-tag {
  font-size: 0.62rem;
  font-weight: 700;
  color: rgba(23, 24, 28, 0.72);
}

.ev-priority-card {
  background: #FFFFFF;
  border-radius: 18px;
  padding: 13px;
  border: 1px solid #ECECF0;
}
.ev-priority-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}
.ev-prio-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 13px;
  background: #F9F9FB;
  border: 1px solid #EFEFF3;
  transition: border-color 160ms ease, background-color 160ms ease;
}
.ev-prio-row.is-winner {
  background: #F3F4FE;
  border-color: rgba(124, 130, 235, 0.45);
}
.ev-prio-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ev-rank-pill {
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 0.67rem;
  font-weight: 800;
  background: #E8E9F0;
  color: #232429;
  white-space: nowrap;
  flex-shrink: 0;
}
.ev-rank-pill.is-top {
  background: #232429;
  color: #FFFFFF;
}
.ev-rank-pill.is-blocked {
  background: #FDECE8;
  color: #B93822;
}
.ev-prio-logo {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ev-prio-info {
  min-width: 0;
}
.ev-prio-name {
  font-size: 0.78rem;
  font-weight: 700;
  color: #17181C;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-prio-meta {
  font-size: 0.67rem;
  color: #676C7E;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-prio-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.ev-prio-pct {
  font-size: 0.74rem;
  font-weight: 800;
  color: #232429;
  font-variant-numeric: tabular-nums;
}
.ev-prio-score {
  font-size: 0.66rem;
  font-weight: 700;
  color: #5C6070;
  background: #ECECF2;
  padding: 2px 6px;
  border-radius: 999px;
  font-variant-numeric: tabular-nums;
}

/* Right Column */
.ev-reset-card-wrap {
  background: #FFFFFF;
  border: 1px solid #ECECF0;
  border-radius: 18px;
  padding: 13px;
}
.ev-r-hdr {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ev-r-title {
  min-width: 0;
  flex: 1;
}
.ev-r-title h3 {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-r-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 11.5px;
  color: #6E7385;
  font-weight: 500;
  max-width: 100%;
  min-width: 0;
}
.ev-r-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #7C82EB;
  flex-shrink: 0;
}
.ev-r-sub span:last-child {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.ev-reset-strip {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding: 10px 2px 4px;
  scroll-snap-type: x proximity;
}
.ev-reset-card {
  flex: 0 0 122px;
  width: 122px;
  background: #F6F6F8;
  border-radius: 15px;
  padding: 10px 10px 14px;
  position: relative;
  overflow: hidden;
  scroll-snap-align: start;
  border: 1px solid #EBECEF;
  transition: box-shadow 220ms ease, border-color 220ms ease;
}
.ev-reset-card.is-highlighted {
  border-color: #7C82EB;
  box-shadow: 0 0 0 3px rgba(124, 130, 235, 0.28);
}
.ev-reset-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin-bottom: 6px;
}
.ev-reset-flip {
  display: inline-flex;
  background: #E7E8EE;
  border-radius: 999px;
  padding: 2px;
  gap: 1px;
}
.ev-reset-flip-btn {
  font-size: 0.6rem;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 999px;
  color: #535869;
}
.ev-reset-flip-btn.is-active {
  background: #232429;
  color: #FFFFFF;
}
.ev-reset-name {
  font-size: 0.72rem;
  font-weight: 700;
  color: #17181C;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-reset-cd {
  margin-top: 2px;
  font-size: 0.85rem;
  font-weight: 800;
  color: #232429;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-reset-cd.is-idle {
  font-size: 0.73rem;
  color: #6B7082;
}
.ev-reset-pct {
  margin-top: 2px;
  font-size: 0.67rem;
  color: #656A7B;
}
.ev-reset-bar-bg {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 4px;
  background: #E4E5EB;
}
.ev-reset-bar-fill {
  height: 100%;
  background: #7C82EB;
  transition: width 360ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms ease;
}
.ev-reset-bar-fill.is-warn { background: #FCA05A; }
.ev-reset-bar-fill.is-crit { background: #FF6B57; }

.ev-curtain-card {
  background: #F6F6F8;
  border-radius: 18px;
  padding: 13px 14px;
  border: 1px solid #EBECEF;
}
.ev-perf-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  min-width: 0;
}
.ev-perf-hd h4 {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.ev-mode-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: #FFFFFF;
  border: 1px solid #E2E3EA;
  font-size: 0.7rem;
  font-weight: 700;
  color: #232429;
  white-space: nowrap;
  flex-shrink: 0;
}
.ev-perf-bars {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  align-items: end;
}
.ev-perf-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
}
.ev-perf-bed {
  width: 100%;
  height: 74px;
  background: #FFFFFF;
  border-radius: 12px;
  padding: 4px;
  display: flex;
  align-items: flex-end;
}
.ev-perf-fill {
  width: 100%;
  min-height: 10px;
  height: calc(10px + 56px * var(--bar-frac, 0));
  border-radius: 8px;
  background: #7C82EB;
  transition: height 420ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms ease;
}
.ev-perf-col[data-horizon="w7"] .ev-perf-fill { background: #FCA05A; }
.ev-perf-col[data-horizon="w30"] .ev-perf-fill { background: #232429; }
.ev-perf-val {
  font-size: 0.78rem;
  font-weight: 800;
  color: #17181C;
  font-variant-numeric: tabular-nums;
}
.ev-perf-lbl {
  font-size: 0.68rem;
  font-weight: 600;
  color: #666B7D;
}

.ev-shield-banner {
  background: #F3F3FB;
  border: 1px solid rgba(124, 130, 235, 0.32);
  border-radius: 17px;
  padding: 12px 13px;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}
.ev-shield-icon {
  width: 30px;
  height: 30px;
  border-radius: 10px;
  background: #7C82EB;
  color: #FFFFFF;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ev-shield-banner > div {
  min-width: 0;
  flex: 1;
}
.ev-shield-banner strong,
.ev-shield-banner > div span {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-shield-title {
  font-size: 0.78rem;
  font-weight: 800;
  color: #1D1F2C;
}
.ev-shield-desc {
  margin-top: 2px;
  font-size: 0.7rem;
  color: #54596D;
}

.ev-posters {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.ev-poster {
  background: #F7F3F0;
  border-radius: 16px;
  padding: 12px;
  min-width: 0;
}
.ev-poster > div {
  min-width: 0;
}
.ev-poster strong {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-poster > div span,
.ev-poster > div:last-child span {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ev-poster-dark {
  background: #232429;
  color: #FFFFFF;
}
.ev-poster-title {
  font-size: 0.74rem;
  font-weight: 800;
}
.ev-poster-meta {
  margin-top: 4px;
  font-size: 0.67rem;
  opacity: 0.8;
}
.ev-cal-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  align-items: end;
  margin-top: 10px;
}
.ev-cal-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
}
.ev-cal-bed {
  width: 100%;
  height: 46px;
  background: rgba(23, 24, 28, 0.08);
  border-radius: 8px;
  display: flex;
  align-items: flex-end;
  padding: 2px;
}
.ev-cal-fill {
  width: 100%;
  min-height: 6px;
  height: calc(6px + 36px * var(--bar-frac, 0));
  border-radius: 6px;
  background: #FCA05A;
  transition: height 420ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ev-cal-lbl {
  font-size: 0.64rem;
  font-weight: 800;
  color: #232429;
}
.ev-cal-val {
  font-size: 0.62rem;
  font-weight: 700;
  color: #5C6070;
  font-variant-numeric: tabular-nums;
}

.ev-float-tip {
  position: fixed;
  background: #181920;
  color: #FFFFFF;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  padding: 8px 10px;
  font-size: 0.72rem;
  line-height: 1.38;
  max-width: 240px;
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
  pointer-events: none;
  opacity: 0;
  transition: opacity 120ms ease;
  z-index: 950;
}
.ev-float-tip.is-visible { opacity: 1; }

@media (max-width: 960px) {
  .ev-canvas { grid-template-columns: 1fr; }
  .ev-role-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@media (max-width: 900px) {
  .ev-sync-meta { display: none; }
}
@media (max-width: 760px) {
  .ev-size-dock { display: none; }
  .ev-tier-pill-wrap { display: inline-flex; }
  .vm-site-mark { width: 24px; height: 28px; }
  .ev-wordmark { font-size: 0.78rem; letter-spacing: 0.06em; }
  .ev-icon-circle { width: 32px; height: 32px; }
  .ev-lang-btn { height: 32px; padding: 0 8px; }
  .ev-signout-btn { height: 32px; padding: 0 8px; font-size: 0.7rem; }
}
@media (max-width: 540px) {
  .ev-role-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ev-posters { grid-template-columns: 1fr; }
}
@media (max-width: 440px) {
  .ev-shell { --cap-sz: 26px; --bed-h: 118px; padding: 0 6px 6px; }
  .ev-canvas { padding: 13px; gap: 12px; }
  .ev-cap-head { font-size: 0.62rem; }
  .ev-violet-card { padding: 16px 16px 54px; min-height: 152px; }
  .ev-violet-card h2 { font-size: 16.5px; max-width: 100%; }
  .ev-violet-card p { font-size: 11.5px; min-height: calc(11.5px * 1.45 * 3); max-height: calc(11.5px * 1.45 * 3); max-width: calc(100% - 62px); }
  .ev-hero-art { width: 52px; height: 52px; right: 10px; bottom: 10px; }
}
@media (max-width: 400px) {
  .ev-header { gap: 5px; padding: 8px 4px; }
  .vm-site-mark { width: 22px; height: 26px; }
  .ev-wordmark { font-size: 0.72rem; letter-spacing: 0.04em; max-width: 102px; }
  .ev-tier-pill-btn { height: 30px; padding: 0 7px; font-size: 0.72rem; gap: 4px; }
  .ev-lang-btn { height: 30px; padding: 0 6px; font-size: 0.69rem; gap: 3px; }
  .ev-signout-btn { height: 30px; padding: 0 7px; font-size: 0.67rem; }
  .ev-icon-circle { width: 30px; height: 30px; }
}
@media (prefers-reduced-motion: reduce) {
  .vm-slab-breathe,
  .ev-brand-btn:hover .vm-slab-breathe,
  .ev-brand-btn:focus-visible .vm-slab-breathe {
    animation: none;
    transition: none;
    transform: none;
    opacity: 0.92;
  }
  .vm-slab-fan,
  .ev-cap-pill,
  .ev-perf-fill,
  .ev-cal-fill,
  .ev-reset-bar-fill {
    transition: none;
  }
  .ev-icon-circle.is-spinning svg { animation: none; }
}
`;

const CLIENT_SCRIPT = String.raw`
(function () {
  var BOOT = JSON.parse(document.getElementById("ev-boot-json").textContent);

  var I18N = {
    en: {
      tiers: {
        S: { label: "S · Small", compact: "S · Sm", desc: "Quick lookup or single-file edit", burn: "~2%" },
        M: { label: "M · Medium", compact: "M · Med", desc: "Multi-file feature + tests", burn: "~8%" },
        L: { label: "L · Large", compact: "L · Lg", desc: "Cross-module refactor & verification", burn: "~20%" },
        XL: { label: "XL · X-Large", compact: "XL · XL", desc: "Full subsystem or overnight run", burn: "~40%" }
      },
      roles: { coding: "Coding", reasoning: "Reasoning", audit: "Audit", fast: "Fast" },
      focusTitle: "Burn Priority Focus",
      heroDesc: function (name, win, rem, rst) { return name + " (" + win + ") " + rem + "% left, resets in " + rst + ". Burn early."; },
      focusUrgent: "Expiring Soon",
      focusSteady: "Steady Headroom",
      focusLocate: "Jump to expiring reset card",
      peak5h: "Peak 5h Quota",
      safePools: "Safe Pools",
      verdictCopy: "Copy CLI",
      verdictCopied: "Copied",
      verdictSim: "Simulate 1 dispatch",
      simBanner: "Sim active",
      stressActive: "Stress Drill ON",
      stressIdle: "Stress Drill",
      refreshTitle: "Refresh live quota state",
      liveTitle: "Live Quota Energy",
      filterAll: "All",
      filterSubs: "Subscriptions",
      filterSafe: "Safe Only",
      ratTitle: "Gate 1 + Gate 2 Active",
      ratSub: "Hard headroom gate + anti-waste urgency scoring",
      priorityTitle: "Live Dispatch Priority",
      gateBlocked: "Gate Blocked",
      resetTitle: "Reset Windows",
      resetSub: function (nextStr) { return "Next reset in " + nextStr; },
      clockIdle: "Clock idle",
      horizonTitle: "Horizon Comparison",
      modeRemaining: "Remaining",
      modeConsumed: "Consumed",
      shieldTitle: "Auto-Continue Safety Net",
      shieldDesc: "Gate 1 pre-flight + Orca reset auto-resume (+10m)",
      shieldTip: "Pre-flight Gate 1 blocks risky dispatches; Orca auto-continue resumes at reset (+10m grace).",
      mcpTitle: ":6771 HTTP MCP",
      mcpTools: "4 tools · /mcp",
      claudePassive: "Claude statusLine passive",
      claudeStandby: "Claude statusLine standby",
      ledgerTitle: "P75 Ledger",
      syncSafe: "Safe",
      simRuns: "Sim runs",
      noData: "No active data",
      deferAction: "DEFER",
      proceedAction: "PROCEED",
      downgradeAction: "DOWNGRADE",
      overflowAction: "OVERFLOW API",
      deferHeadline: "Defer until reset",
      estBurn: "Est. P75 burn",
      authRequired: "Auth required (401)",
      authRequiredDetail: "Live refresh requires authentication (HTTP 401). Reload with a valid Bearer token.",
      refreshForbidden: "Refresh blocked (403)",
      refreshFailed: "Refresh failed",
      refreshFailedDetail: function (code) {
        return code
          ? ("Live refresh failed (HTTP " + code + "). Showing last known snapshot.")
          : "Live refresh failed (network error). Showing last known snapshot.";
      },
      signOut: "SIGN OUT",
      signOutFailed: "Sign out failed",
      signOutFailedDetail: function (code) {
        return code
          ? ("Sign out failed (HTTP " + code + "). Your session may still be active; retry sign out.")
          : "Sign out failed (network error). Your session may still be active; retry sign out.";
      }
    },
    zh: {
      tiers: {
        S: { label: "S 轻量", compact: "S 轻量", desc: "快速检索或单文件微调", burn: "~2%" },
        M: { label: "M 中等", compact: "M 中等", desc: "多文件功能开发与单测", burn: "~8%" },
        L: { label: "L 大型", compact: "L 大型", desc: "跨模块重构与端到端验证", burn: "~20%" },
        XL: { label: "XL 超大", compact: "XL 超大", desc: "整套子系统或长程任务", burn: "~40%" }
      },
      roles: { coding: "编码", reasoning: "推理", audit: "审计", fast: "极速" },
      focusTitle: "防浪费配额焦点",
      heroDesc: function (name, win, rem, rst) { return name + "（" + win + "）剩 " + rem + "% · " + rst + "后重置，优先消化。"; },
      focusUrgent: "即将重置",
      focusSteady: "余量充裕",
      focusLocate: "定位到最快重置卡片",
      peak5h: "5h 最高余量",
      safePools: "安全可用池",
      verdictCopy: "复制 CLI",
      verdictCopied: "已复制",
      verdictSim: "模拟派发 1 次",
      simBanner: "模拟生效中",
      stressActive: "压测模式已开",
      stressIdle: "极限压测模拟",
      refreshTitle: "刷新实时配额状态",
      liveTitle: "实时配额能量柱",
      filterAll: "全部",
      filterSubs: "仅订阅池",
      filterSafe: "仅安全池",
      ratTitle: "Gate 1 + Gate 2 调度生效",
      ratSub: "硬余量门控与防浪费加权排序",
      priorityTitle: "实时调度优先级",
      gateBlocked: "门控拦截",
      resetTitle: "重置时间窗口",
      resetSub: function (nextStr) { return "最快窗口 " + nextStr + " 后重置"; },
      clockIdle: "未开启计时",
      horizonTitle: "跨周期余量对比",
      modeRemaining: "剩余",
      modeConsumed: "已用",
      shieldTitle: "自动续跑安全兜底",
      shieldDesc: "Gate 1 预检拦截 · 重置后 Orca 自动续跑 (+10m)",
      shieldTip: "Gate 1 门控提前避开中途断流；意外触限由 Orca 在重置后自动续跑（10m 宽限）。",
      mcpTitle: ":6771 HTTP MCP",
      mcpTools: "4 个工具 · /mcp 端点",
      claudePassive: "Claude statusLine 监听中",
      claudeStandby: "Claude statusLine 待命",
      ledgerTitle: "P75 账本",
      syncSafe: "可用",
      simRuns: "模拟次数",
      noData: "暂无数据",
      deferAction: "建议延后",
      proceedAction: "正常派发",
      downgradeAction: "降级执行",
      overflowAction: "API 溢出",
      deferHeadline: "延后至窗口重置",
      estBurn: "预估 P75 消耗",
      authRequired: "需要认证 (401)",
      authRequiredDetail: "实时刷新需要认证 (HTTP 401)，请使用有效 Bearer 令牌重新加载。",
      refreshForbidden: "刷新被拒 (403)",
      refreshFailed: "刷新失败",
      refreshFailedDetail: function (code) {
        return code
          ? ("实时刷新失败 (HTTP " + code + ")，当前展示上次快照。")
          : "实时刷新失败（网络错误），当前展示上次快照。";
      },
      signOut: "退出登录",
      signOutFailed: "退出失败",
      signOutFailedDetail: function (code) {
        return code
          ? ("退出登录失败 (HTTP " + code + ")，当前会话可能仍有效，请重试。")
          : "退出登录失败（网络错误），当前会话可能仍有效，请重试。";
      }
    }
  };

  var PRIORS = {
    S: { w5: 2.0, w7: 0.5, w30: 1.0 },
    M: { w5: 8.0, w7: 2.0, w30: 3.5 },
    L: { w5: 20.0, w7: 6.0, w30: 9.5 },
    XL: { w5: 40.0, w7: 12.0, w30: 18.0 }
  };

  var PROFILES = {
    "codex:default": { caps: { coding: 0.95, reasoning: 0.9, audit: 0.9, design: 0.8, fast: 0.55 }, f7: true, api: false, model: "gpt-5.3-codex", degModel: "gpt-5.1-codex-mini", eff: "high", degEff: "low", degFactor: 0.55 },
    "antigravity:claude_gpt": { caps: { coding: 0.92, reasoning: 0.95, audit: 0.95, design: 0.95, fast: 0.45 }, f7: true, api: false, model: "claude-opus-4-6", degModel: "claude-sonnet-4-6", eff: "high", degEff: "low", degFactor: 0.55 },
    "antigravity:gemini": { caps: { coding: 0.85, reasoning: 0.85, audit: 0.82, design: 0.88, fast: 0.92 }, f7: false, api: false, model: "gemini-2.5-pro", degModel: "gemini-2.5-flash", eff: "medium", degEff: "low", degFactor: 0.5 },
    "copilot:premium": { caps: { coding: 0.82, reasoning: 0.78, audit: 0.8, design: 0.78, fast: 0.9 }, f7: false, api: false, model: "copilot-premium", degModel: "copilot-standard", eff: "medium", degEff: "low", degFactor: 0.6 },
    "claude:default": { caps: { coding: 0.92, reasoning: 0.95, audit: 0.95, design: 0.95, fast: 0.45 }, f7: true, api: false, model: "claude-opus-4-6", degModel: "claude-sonnet-4-6", eff: "high", degEff: "low", degFactor: 0.55 },
    "deepseek:api": { caps: { coding: 0.82, reasoning: 0.85, audit: 0.78, design: 0.75, fast: 0.85 }, f7: false, api: true, model: "deepseek-reasoner", degModel: "deepseek-chat", eff: "medium", degEff: "low", degFactor: 0.6 },
    "openrouter:api": { caps: { coding: 0.84, reasoning: 0.86, audit: 0.84, design: 0.84, fast: 0.85 }, f7: false, api: true, model: "openrouter/auto", degModel: "openrouter/auto-fast", eff: "medium", degEff: "low", degFactor: 0.6 }
  };

  var CAP_SLOTS = [
    { key: "antigravity:gemini", label: "Gemini", logo: "gemini" },
    { key: "claude", label: "Claude", logo: "claude" },
    { key: "codex:default", label: "Codex", logo: "codex" },
    { key: "copilot:premium", label: "Copilot", logo: "copilot" },
    { key: "deepseek:api", label: "DeepSeek", logo: "deepseek" }
  ];

  var appState = {
    server: BOOT,
    authEnabled: Boolean(BOOT.auth_enabled),
    lang: "en",
    size: (BOOT.active_size && PRIORS[BOOT.active_size]) ? BOOT.active_size : "M",
    role: (BOOT.active_role && I18N.en.roles[BOOT.active_role]) ? BOOT.active_role : "coding",
    energyWin: "w5",
    poolFilter: "all",
    horizonMode: "remaining",
    stressDrill: false,
    simBurns: {},
    resetCardWin: {},
    popoverOpen: false,
    refreshing: false,
    refreshError: null,
    signOutError: null,
    capAnim: {}
  };

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function tierLoadSvg(level, sizePx) {
    var s = sizePx || 16;
    var bars = "";
    for (var i = 1; i <= 4; i++) {
      var x = 1.5 + (i - 1) * 3.6;
      var h = 3 + i * 2.5;
      var y = 14.5 - h;
      var active = i <= level;
      bars += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="2.4" height="' + h.toFixed(1) + '" rx="1" fill="currentColor" opacity="' + (active ? "1" : "0.24") + '"/>';
    }
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 16 16" fill="none" aria-hidden="true">' + bars + "</svg>";
  }

  function providerLogoSvg(kind, sz) {
    var n = sz || 16;
    if (kind === "gemini" || kind === "antigravity:gemini") {
      return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2C12.8 7.4 16.6 11.2 22 12C16.6 12.8 12.8 16.6 12 22C11.2 16.6 7.4 12.8 2 12C7.4 11.2 11.2 7.4 12 2Z" fill="#4F8FF7"/></svg>';
    }
    if (kind === "claude" || kind === "antigravity:claude_gpt" || kind === "claude:default") {
      return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5L13.9 9.2L19.6 5.2L15.4 10.9L21.5 12L15.4 13.1L19.6 18.8L13.9 14.8L12 21.5L10.1 14.8L4.4 18.8L8.6 13.1L2.5 12L8.6 10.9L4.4 5.2L10.1 9.2L12 2.5Z" fill="#D97757"/></svg>';
    }
    if (kind === "codex" || kind === "codex:default") {
      return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="#17181C" stroke-width="2"/><path d="M8.5 12C8.5 10.1 10.1 8.5 12 8.5C13.9 8.5 15.5 10.1 15.5 12C15.5 13.9 13.9 15.5 12 15.5" stroke="#17181C" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="1.8" fill="#17181C"/></svg>';
    }
    if (kind === "copilot" || kind === "copilot:premium") {
      return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.5" y="6.5" width="17" height="11" rx="5.5" stroke="#24292F" stroke-width="2"/><circle cx="9.2" cy="12" r="1.7" fill="#24292F"/><circle cx="14.8" cy="12" r="1.7" fill="#24292F"/></svg>';
    }
    if (kind === "openrouter:api") {
      return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="6" cy="12" r="2.5" stroke="#6366F1" stroke-width="2"/><circle cx="18" cy="7" r="2.5" stroke="#6366F1" stroke-width="2"/><circle cx="18" cy="17" r="2.5" stroke="#6366F1" stroke-width="2"/><path d="M8.4 11.2L15.6 7.8M8.4 12.8L15.6 16.2" stroke="#6366F1" stroke-width="1.8"/></svg>';
    }
    return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 13.5C4 9.2 7.8 6 12.4 6C16.2 6 19.2 8.3 20 11.7C17.8 11.4 16.3 12.6 15.6 14.3C14.7 16.5 12.6 18 9.8 18C6.5 18 4 16 4 13.5Z" fill="#4D6BFE"/><circle cx="10" cy="11" r="1.3" fill="#FFFFFF"/></svg>';
  }

  function logoKeyForPool(poolId) {
    if (poolId === "antigravity:gemini") return "gemini";
    if (poolId === "antigravity:claude_gpt" || poolId === "claude:default") return "claude";
    if (poolId === "codex:default") return "codex";
    if (poolId === "copilot:premium") return "copilot";
    if (poolId === "openrouter:api") return "openrouter:api";
    return "deepseek";
  }

  function clonePoolsWithOverlays(basePools, nowMs) {
    var list = Array.isArray(basePools) ? basePools.map(function (p) {
      return JSON.parse(JSON.stringify(p));
    }) : [];

    if (appState.stressDrill) {
      var stressPresets = {
        "antigravity:gemini": { w5: 9, w7: 34, reset5: nowMs + 70 * 60000, reset7: nowMs + 28 * 3600000 },
        "antigravity:claude_gpt": { w5: 11, w7: 4, reset5: nowMs + 85 * 60000, reset7: nowMs + 50 * 3600000 },
        "claude:default": { w5: 7, w7: 5, reset5: nowMs + 55 * 60000, reset7: nowMs + 36 * 3600000 },
        "codex:default": { w5: 6, w7: 19, reset5: nowMs + 42 * 60000, reset7: nowMs + 64 * 3600000 },
        "copilot:premium": { w30: 8, reset30: nowMs + 14 * 86400000 },
        "deepseek:api": { w30: 84, bal: 25.2, reset30: nowMs + 19 * 86400000 }
      };
      var byId = {};
      for (var i = 0; i < list.length; i++) byId[list[i].pool_id] = list[i];
      Object.keys(stressPresets).forEach(function (pid) {
        var sp = stressPresets[pid];
        var existing = byId[pid];
        if (!existing && pid === "deepseek:api") {
          existing = {
            provider: "deepseek",
            pool_id: "deepseek:api",
            pool_label: "DeepSeek API",
            source_tier: "manual_budget",
            precision: "estimated",
            raw_status: "ok",
            win_5h_inactive: 0,
            w5: null,
            w7: null,
            w30: { rem_pct: sp.w30, used_pct: 100 - sp.w30, reset_at_ms: sp.reset30, window_mins: 43200, inactive: 0 },
            balance_amount: sp.bal,
            balance_currency: "USD"
          };
          list.push(existing);
        } else if (existing && existing.raw_status === "ok") {
          if (sp.w5 !== undefined) {
            existing.win_5h_inactive = 0;
            existing.w5 = { rem_pct: sp.w5, used_pct: 100 - sp.w5, reset_at_ms: sp.reset5, window_mins: 300, inactive: 0 };
          }
          if (sp.w7 !== undefined) {
            existing.w7 = { rem_pct: sp.w7, used_pct: 100 - sp.w7, reset_at_ms: sp.reset7, window_mins: 10080, inactive: 0 };
          }
          if (sp.w30 !== undefined) {
            existing.w30 = { rem_pct: sp.w30, used_pct: 100 - sp.w30, reset_at_ms: sp.reset30, window_mins: 43200, inactive: 0 };
          }
          if (sp.bal !== undefined) {
            existing.balance_amount = sp.bal;
            existing.balance_currency = "USD";
          }
        }
      });
    }

    for (var j = 0; j < list.length; j++) {
      var p = list[j];
      var burn = appState.simBurns[p.pool_id];
      if (!burn || p.raw_status !== "ok") continue;
      if (p.w5 && typeof p.w5.rem_pct === "number") {
        p.win_5h_inactive = 0;
        p.w5.inactive = 0;
        p.w5.rem_pct = Math.max(0, Math.round((p.w5.rem_pct - (burn.w5 || 0)) * 10) / 10);
        if (!p.w5.reset_at_ms) p.w5.reset_at_ms = nowMs + 300 * 60000;
      }
      if (p.w7 && typeof p.w7.rem_pct === "number") {
        p.w7.rem_pct = Math.max(0, Math.round((p.w7.rem_pct - (burn.w7 || 0)) * 10) / 10);
      }
      if (p.w30 && typeof p.w30.rem_pct === "number") {
        p.w30.rem_pct = Math.max(0, Math.round((p.w30.rem_pct - (burn.w30 || 0)) * 10) / 10);
      }
    }
    return list;
  }

  function getDeltaEst(poolId, size) {
    var cal = appState.server.calibrations && appState.server.calibrations[poolId] && appState.server.calibrations[poolId][size];
    if (cal && cal.est_delta) return cal.est_delta;
    return PRIORS[size] || PRIORS.M;
  }

  function clip(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function windowPressure(win, defMins, nowMs) {
    if (!win || typeof win.rem_pct !== "number") return null;
    var wMs = (win.window_mins || defMins) * 60000;
    var tf = (typeof win.reset_at_ms === "number" && win.reset_at_ms > 0)
      ? Math.max(0.05, Math.max(0, win.reset_at_ms - nowMs) / wMs)
      : 1.0;
    return clip(((win.rem_pct / 100) / tf) - 0.8, 0, 2) / 2;
  }

  function computeUrgency(pool, nowMs) {
    var idle = pool.win_5h_inactive === 1 || (pool.w5 && pool.w5.inactive === 1);
    var p5 = idle ? 0.15 : (pool.w5 ? windowPressure(pool.w5, 300, nowMs) : null);
    var p7 = pool.w7 ? windowPressure(pool.w7, 10080, nowMs) : null;
    var p30 = pool.w30 ? windowPressure(pool.w30, 43200, nowMs) : null;
    var longs = [];
    if (p7 !== null) longs.push(p7);
    if (p30 !== null) longs.push(p30);
    var pLong = longs.length ? Math.max.apply(null, longs) : null;
    var wu = 0;
    if (p5 !== null && pLong !== null) wu = 0.6 * p5 + 0.4 * pLong;
    else if (p5 !== null) wu = p5;
    else if (pLong !== null) wu = pLong;
    return { waste_urgency: Math.round(clip(wu, 0, 1) * 1000) / 1000, p5: p5, p7: p7, p30: p30 };
  }

  function evaluateGate1Client(pool, est, size, nowMs, allowNearReset) {
    var m5 = (size === "S" || size === "M") ? 1.25 : 1.35;
    var req = {
      w5: pool.w5 ? Math.round(est.w5 * m5 * 10) / 10 : null,
      w7: pool.w7 ? Math.round(est.w7 * 1.25 * 10) / 10 : null,
      w30: pool.w30 ? Math.round(est.w30 * 1.15 * 10) / 10 : null
    };
    if (pool.raw_status !== "ok" || (!pool.w5 && !pool.w7 && !pool.w30)) {
      return { passed: false, status: pool.raw_status || "unavailable", req: req, reasons: ["Pool " + (pool.raw_status || "unavailable")] };
    }
    if (typeof pool.balance_amount === "number" && pool.balance_amount <= 0) {
      return { passed: false, status: "balance_exhausted", req: req, reasons: ["API prepaid balance is $0.00"] };
    }
    var failWin = [];
    var reasons = [];
    if (pool.w5 && pool.w5.rem_pct < req.w5) {
      failWin.push("w5");
      reasons.push("5h " + pool.w5.rem_pct + "% < req " + req.w5 + "%");
    }
    if (pool.w7 && pool.w7.rem_pct < req.w7) {
      failWin.push("w7");
      reasons.push("7d " + pool.w7.rem_pct + "% < req " + req.w7 + "%");
    }
    if (pool.w30 && pool.w30.rem_pct < req.w30) {
      failWin.push("w30");
      reasons.push("30d " + pool.w30.rem_pct + "% < req " + req.w30 + "%");
    }
    if (failWin.length === 0) {
      return { passed: true, status: "pass", req: req, reasons: [] };
    }
    var idle = pool.win_5h_inactive === 1 || (pool.w5 && pool.w5.inactive === 1);
    var tReset = pool.w5 && pool.w5.reset_at_ms ? pool.w5.reset_at_ms - nowMs : null;
    if (allowNearReset && failWin.length === 1 && failWin[0] === "w5" && !idle && pool.w5.rem_pct > 0 && pool.w5.rem_pct >= est.w5 * 0.5 && tReset !== null && tReset > 0 && tReset <= 15 * 60000) {
      return { passed: true, status: "borderline_near_reset", req: req, reasons: [] };
    }
    return { passed: false, status: "fail", req: req, reasons: reasons };
  }

  function scorePoolClient(pool, gate1, size, role, nowMs) {
    var prof = PROFILES[pool.pool_id] || { caps: { coding: 0.7, reasoning: 0.7, audit: 0.7, design: 0.7, fast: 0.7 }, f7: false, api: false, model: pool.provider + "-default", degModel: pool.provider + "-lite", eff: "medium", degEff: "low", degFactor: 0.55 };
    var urg = computeUrgency(pool, nowMs);
    var fit = prof.caps[role] || 0.7;
    if (prof.f7 && size === "S" && (urg.p7 || 0) < 0.6) fit = Math.max(0, fit - 0.2);
    var margins = [];
    if (pool.w5 && gate1.req.w5 !== null) margins.push(clip((pool.w5.rem_pct - gate1.req.w5) / 50, 0, 1));
    if (pool.w7 && gate1.req.w7 !== null) margins.push(clip((pool.w7.rem_pct - gate1.req.w7) / 50, 0, 1));
    if (pool.w30 && gate1.req.w30 !== null) margins.push(clip((pool.w30.rem_pct - gate1.req.w30) / 50, 0, 1));
    var margin = margins.length ? Math.min.apply(null, margins) : 0;
    var score = Math.round((0.45 * urg.waste_urgency + 0.35 * fit + 0.2 * margin) * 1000) / 1000;
    return { score: score, waste_urgency: urg.waste_urgency, capability_fit: Math.round(fit * 100) / 100, headroom_margin: Math.round(margin * 100) / 100 };
  }

  function simRunCount() {
    return Object.keys(appState.simBurns).reduce(function (acc, k) {
      return acc + (appState.simBurns[k].count || 0);
    }, 0);
  }

  function isSimulationMode() {
    return Boolean(appState.stressDrill || simRunCount() > 0);
  }

  function isApiPoolObj(p) {
    var prof = PROFILES[p.pool_id] || { api: p.source_tier === "manual_budget" };
    return Boolean(prof.api || p.source_tier === "manual_budget");
  }

  function isOverflowProviderOptedIn(p) {
    if (appState.stressDrill) return true;
    if (!appState.server.overflow_enabled) return false;
    var provs = appState.server.overflow_providers;
    if (Array.isArray(provs) && provs.length > 0) {
      return provs.indexOf(p.provider) !== -1;
    }
    return true;
  }

  function computeSoonestResetMs(pools, nowMs) {
    var soonestResetMs = null;
    for (var k = 0; k < pools.length; k++) {
      var pk = pools[k];
      if (pk.raw_status !== "ok") continue;
      ["w5", "w7", "w30"].forEach(function (wk) {
        var w = pk[wk];
        if (w && !w.inactive && typeof w.reset_at_ms === "number" && w.reset_at_ms > nowMs) {
          if (soonestResetMs === null || w.reset_at_ms < soonestResetMs) soonestResetMs = w.reset_at_ms;
        }
      });
    }
    return soonestResetMs;
  }

  function mapCanonicalCandidate(c, byPoolId) {
    var pool = byPoolId[c.pool_id] || {
      provider: c.provider,
      pool_id: c.pool_id,
      pool_label: c.pool_label,
      source_tier: c.source_tier || "tier1_native",
      precision: c.precision || "exact",
      raw_status: "ok",
      w5: null,
      w7: null,
      w30: null
    };
    var prof = PROFILES[c.pool_id] || { api: pool.source_tier === "manual_budget" };
    return {
      pool: pool,
      pool_id: c.pool_id,
      provider: c.provider,
      pool_label: c.pool_label || pool.pool_label,
      model: c.model,
      effort: c.effort || "medium",
      est: c.est_delta || getDeltaEst(c.pool_id, appState.size),
      gate1: { passed: true, status: c.gate1_status || "pass", reasons: [] },
      score: typeof c.score === "number" ? c.score : 0,
      waste_urgency: typeof c.waste_urgency === "number" ? c.waste_urgency : 0,
      capability_fit: typeof c.capability_fit === "number" ? c.capability_fit : 0,
      headroom_margin: typeof c.headroom_margin === "number" ? c.headroom_margin : 0,
      isApi: Boolean(prof.api || pool.source_tier === "manual_budget")
    };
  }

  function mapCanonicalRejected(r, byPoolId) {
    var pool = byPoolId[r.pool_id] || {
      provider: r.provider,
      pool_id: r.pool_id,
      pool_label: r.pool_label,
      source_tier: "tier1_native",
      precision: "exact",
      raw_status: "unavailable",
      w5: null,
      w7: null,
      w30: null
    };
    var prof = PROFILES[r.pool_id] || { model: r.provider + "-default", api: pool.source_tier === "manual_budget" };
    return {
      pool: pool,
      pool_id: r.pool_id,
      provider: r.provider,
      pool_label: r.pool_label || pool.pool_label,
      model: prof.model || (r.provider + "-default"),
      effort: "medium",
      est: getDeltaEst(r.pool_id, appState.size),
      gate1: {
        passed: false,
        status: r.gate1_status || "fail",
        reasons: Array.isArray(r.reasons) ? r.reasons : []
      },
      score: -1,
      waste_urgency: 0,
      capability_fit: 0,
      headroom_margin: 0,
      isApi: Boolean(prof.api || pool.source_tier === "manual_budget")
    };
  }

  function decisionFromCanonical(canonRec, pools, nowMs) {
    var byPoolId = {};
    var subsOk = 0;
    var apisOptInOk = 0;
    for (var i = 0; i < pools.length; i++) {
      var p = pools[i];
      byPoolId[p.pool_id] = p;
      if (p.raw_status === "ok") {
        if (isApiPoolObj(p)) {
          if (isOverflowProviderOptedIn(p)) apisOptInOk++;
        } else {
          subsOk++;
        }
      }
    }
    var winner = canonRec.selected ? mapCanonicalCandidate(canonRec.selected, byPoolId) : null;
    var ranked = Array.isArray(canonRec.candidates)
      ? canonRec.candidates.map(function (c) { return mapCanonicalCandidate(c, byPoolId); })
      : [];
    var rankedIds = {};
    for (var r = 0; r < ranked.length; r++) rankedIds[ranked[r].pool_id] = true;
    var blocked = Array.isArray(canonRec.rejected)
      ? canonRec.rejected
          .filter(function (item) { return !rankedIds[item.pool_id]; })
          .map(function (item) { return mapCanonicalRejected(item, byPoolId); })
      : [];
    var soonestResetMs = computeSoonestResetMs(pools, nowMs);
    var deferNote = "";
    if (!winner && !canonRec.next_safe_at_ms && blocked.length > 0 && blocked[0].gate1.reasons.length > 0) {
      deferNote = blocked[0].gate1.reasons[0];
    }
    return {
      action: canonRec.action || "defer",
      winner: winner,
      ranked: ranked,
      blocked: blocked,
      safeCount: ranked.length,
      safeTotal: subsOk + apisOptInOk,
      soonestResetMs: soonestResetMs,
      deferResetMs: canonRec.next_safe_at_ms || null,
      deferNote: deferNote
    };
  }

  function evaluateClientDecision(pools, nowMs) {
    var size = appState.size;
    var role = appState.role;
    var subs = [];
    var apis = [];
    for (var i = 0; i < pools.length; i++) {
      var p = pools[i];
      if (isApiPoolObj(p)) apis.push(p);
      else subs.push(p);
    }

    var evalPool = function (pool, factor, isApi) {
      var prof = PROFILES[pool.pool_id] || { model: pool.provider + "-default", degModel: pool.provider + "-lite", eff: "medium", degEff: "low" };
      var baseEst = getDeltaEst(pool.pool_id, size);
      var est = factor < 1
        ? { w5: Math.round(baseEst.w5 * factor * 100) / 100, w7: Math.round(baseEst.w7 * factor * 100) / 100, w30: Math.round(baseEst.w30 * factor * 100) / 100 }
        : baseEst;
      var gate1 = evaluateGate1Client(pool, est, size, nowMs, !isApi);
      var scored = gate1.passed ? scorePoolClient(pool, gate1, size, role, nowMs) : { score: -1, waste_urgency: computeUrgency(pool, nowMs).waste_urgency, capability_fit: 0, headroom_margin: 0 };
      return {
        pool: pool,
        pool_id: pool.pool_id,
        provider: pool.provider,
        pool_label: pool.pool_label,
        model: factor < 1 ? prof.degModel : prof.model,
        effort: factor < 1 ? prof.degEff : prof.eff,
        est: est,
        gate1: gate1,
        score: scored.score,
        waste_urgency: scored.waste_urgency,
        capability_fit: scored.capability_fit,
        headroom_margin: scored.headroom_margin,
        isApi: isApi
      };
    };

    var subEval = subs.map(function (p) { return evalPool(p, 1, false); });
    var subPass = subEval.filter(function (c) { return c.gate1.passed; }).sort(function (a, b) { return b.score - a.score; });
    var apiEval = apis.map(function (p) { return evalPool(p, 1, true); });
    var apiPass = apiEval.filter(function (c) {
      return isOverflowProviderOptedIn(c.pool) && c.gate1.passed;
    }).sort(function (a, b) { return b.score - a.score; });

    var action = "defer";
    var winner = null;
    if (subPass.length > 0) {
      action = "proceed";
      winner = subPass[0];
    } else if (appState.server.allow_degrade) {
      var degPass = subs.map(function (p) {
        var prof = PROFILES[p.pool_id];
        return evalPool(p, (prof && prof.degFactor) || 0.55, false);
      }).filter(function (c) { return c.gate1.passed; }).sort(function (a, b) { return b.score - a.score; });
      if (degPass.length > 0) {
        action = "downgrade";
        winner = degPass[0];
      }
    }
    if (!winner && apiPass.length > 0) {
      action = "overflow_api";
      winner = apiPass[0];
    }

    var allRanked = subPass.concat(apiPass);
    var blocked = subEval.filter(function (c) { return !c.gate1.passed; }).concat(apiEval.filter(function (c) {
      return !isOverflowProviderOptedIn(c.pool) || !c.gate1.passed;
    }));
    for (var b = 0; b < blocked.length; b++) {
      if (blocked[b].isApi && !isOverflowProviderOptedIn(blocked[b].pool) && blocked[b].gate1.reasons.length === 0) {
        blocked[b].gate1.reasons = ["Overflow API opt-in off"];
      }
    }

    var soonestResetMs = computeSoonestResetMs(pools, nowMs);
    var deferNote = "";
    if (!winner && blocked.length > 0 && blocked[0].gate1.reasons.length > 0) {
      deferNote = blocked[0].gate1.reasons[0];
    }

    return {
      action: action,
      winner: winner,
      ranked: allRanked,
      blocked: blocked,
      safeCount: allRanked.length,
      safeTotal: subs.filter(function (p) { return p.raw_status === "ok"; }).length + apis.filter(function (p) { return p.raw_status === "ok" && isOverflowProviderOptedIn(p); }).length,
      soonestResetMs: soonestResetMs,
      deferResetMs: soonestResetMs,
      deferNote: deferNote
    };
  }

  function resolveCurrentDecision(pools, nowMs) {
    if (!isSimulationMode()) {
      var mat = appState.server.recommendations_matrix;
      if (mat && mat[appState.size] && mat[appState.size][appState.role]) {
        return decisionFromCanonical(mat[appState.size][appState.role], pools, nowMs);
      }
      if (appState.server.recommendation && appState.server.active_size === appState.size && appState.server.active_role === appState.role) {
        return decisionFromCanonical(appState.server.recommendation, pools, nowMs);
      }
    }
    return evaluateClientDecision(pools, nowMs);
  }

  function formatCountdown(targetMs, nowMs) {
    if (typeof targetMs !== "number" || !isFinite(targetMs) || targetMs <= 0) return "--";
    var diff = targetMs - nowMs;
    if (diff <= 0) return "0m";
    var mins = Math.floor(diff / 60000);
    var d = Math.floor(mins / 1440);
    var h = Math.floor((mins % 1440) / 60);
    var m = mins % 60;
    if (d > 0) return d + "d " + h + "h";
    if (h > 0) return h + "h " + (m < 10 ? "0" : "") + m + "m";
    return Math.max(1, m) + "m";
  }

  function findSlotPool(slotKey, pools) {
    var byId = {};
    for (var i = 0; i < pools.length; i++) byId[pools[i].pool_id] = pools[i];
    if (slotKey === "claude") {
      var cDef = byId["claude:default"];
      if (cDef && cDef.raw_status === "ok") return cDef;
      return byId["antigravity:claude_gpt"] || cDef || null;
    }
    if (slotKey === "deepseek:api") {
      return byId["deepseek:api"] || byId["openrouter:api"] || null;
    }
    return byId[slotKey] || null;
  }

  function pickWindowValue(pool, winMode) {
    if (!pool || pool.raw_status !== "ok") return { pct: 0, tag: "--", inactive: true };
    if (winMode === "w5") {
      if (pool.w5 && typeof pool.w5.rem_pct === "number") {
        var idle = pool.win_5h_inactive === 1 || pool.w5.inactive === 1;
        return { pct: Math.round(pool.w5.rem_pct), tag: idle ? "5h idle" : "5h", inactive: false };
      }
      if (pool.w7 && typeof pool.w7.rem_pct === "number") {
        return { pct: Math.round(pool.w7.rem_pct), tag: "7d", inactive: false };
      }
      if (pool.w30 && typeof pool.w30.rem_pct === "number") {
        return { pct: Math.round(pool.w30.rem_pct), tag: "30d", inactive: false };
      }
      return { pct: 0, tag: "--", inactive: true };
    }
    if (pool.w7 && typeof pool.w7.rem_pct === "number") {
      return { pct: Math.round(pool.w7.rem_pct), tag: "7d", inactive: false };
    }
    if (pool.w30 && typeof pool.w30.rem_pct === "number") {
      return { pct: Math.round(pool.w30.rem_pct), tag: "30d", inactive: false };
    }
    if (pool.w5 && typeof pool.w5.rem_pct === "number") {
      return { pct: Math.round(pool.w5.rem_pct), tag: "5h", inactive: false };
    }
    return { pct: 0, tag: "--", inactive: true };
  }

  function mountPersistentGrids() {
    var capGrid = document.getElementById("ev-cap-grid");
    if (capGrid && capGrid.children.length === 0) {
      for (var i = 0; i < CAP_SLOTS.length; i++) {
        var slot = CAP_SLOTS[i];
        var cell = document.createElement("div");
        cell.className = "ev-cap-cell";
        cell.setAttribute("data-cap-pid", slot.key);
        cell.innerHTML =
          '<div class="ev-cap-bed">' +
            '<div class="ev-cap-track">' +
              '<div class="ev-cap-pill" style="--bar-frac:0">' +
                '<div class="ev-cap-head">0</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="ev-cap-foot">' +
            '<div class="ev-cap-logo">' + providerLogoSvg(slot.logo, 14) + "</div>" +
            '<span class="ev-cap-name">' + esc(slot.label) + "</span>" +
            '<span class="ev-cap-win-tag">5h</span>' +
          "</div>";
        capGrid.appendChild(cell);
      }
    }

    var perfGrid = document.getElementById("ev-perf-bars");
    if (perfGrid && perfGrid.children.length === 0) {
      var horizons = [
        { id: "w5", label: "5h" },
        { id: "w7", label: "7d" },
        { id: "w30", label: "30d" }
      ];
      for (var j = 0; j < horizons.length; j++) {
        var h = horizons[j];
        var col = document.createElement("div");
        col.className = "ev-perf-col";
        col.setAttribute("data-horizon", h.id);
        col.innerHTML =
          '<div class="ev-perf-val">0%</div>' +
          '<div class="ev-perf-bed"><div class="ev-perf-fill" style="--bar-frac:0"></div></div>' +
          '<div class="ev-perf-lbl">' + h.label + "</div>";
        perfGrid.appendChild(col);
      }
    }

    var calGrid = document.getElementById("ev-cal-grid");
    if (calGrid && calGrid.children.length === 0) {
      var sizes = ["S", "M", "L", "XL"];
      for (var k = 0; k < sizes.length; k++) {
        var sz = sizes[k];
        var c = document.createElement("div");
        c.className = "ev-cal-col";
        c.setAttribute("data-cal-size", sz);
        c.innerHTML =
          '<div class="ev-cal-val">0%</div>' +
          '<div class="ev-cal-bed"><div class="ev-cal-fill" style="--bar-frac:0"></div></div>' +
          '<div class="ev-cal-lbl">' + sz + "</div>";
        calGrid.appendChild(c);
      }
    }
  }

  function tweenCapNumber(key, headEl, targetVal) {
    var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var entry = appState.capAnim[key];
    if (entry && entry.raf) cancelAnimationFrame(entry.raf);
    var startVal = entry && typeof entry.cur === "number" ? entry.cur : targetVal;
    if (reduced || startVal === targetVal) {
      appState.capAnim[key] = { cur: targetVal, raf: 0 };
      headEl.textContent = String(targetVal);
      return;
    }
    var startTs = performance.now();
    var dur = 420;
    function step(ts) {
      var t = Math.min(1, (ts - startTs) / dur);
      var eased = 1 - Math.pow(1 - t, 3);
      var val = Math.round(startVal + (targetVal - startVal) * eased);
      appState.capAnim[key] = { cur: val, raf: 0 };
      headEl.textContent = String(val);
      if (t < 1) {
        appState.capAnim[key].raf = requestAnimationFrame(step);
      }
    }
    appState.capAnim[key] = { cur: startVal, raf: requestAnimationFrame(step) };
  }

  function updateCapGridInPlace(pools, decision) {
    var capGrid = document.getElementById("ev-cap-grid");
    if (!capGrid) return;
    var winnerPid = decision.winner ? decision.winner.pool_id : null;
    var blockedSet = {};
    for (var b = 0; b < decision.blocked.length; b++) blockedSet[decision.blocked[b].pool_id] = true;

    for (var i = 0; i < CAP_SLOTS.length; i++) {
      var slot = CAP_SLOTS[i];
      var cell = capGrid.querySelector('.ev-cap-cell[data-cap-pid="' + slot.key + '"]');
      if (!cell) continue;
      var pool = findSlotPool(slot.key, pools);
      var metric = pickWindowValue(pool, appState.energyWin);
      var pct = Math.max(0, Math.min(100, metric.pct));
      var frac = metric.inactive ? 0 : pct / 100;

      var pill = cell.querySelector(".ev-cap-pill");
      var head = cell.querySelector(".ev-cap-head");
      var nameEl = cell.querySelector(".ev-cap-name");
      var tagEl = cell.querySelector(".ev-cap-win-tag");

      var isWin = Boolean(pool && winnerPid === pool.pool_id);
      var isBlk = Boolean(pool && !isWin && blockedSet[pool.pool_id]);

      cell.classList.toggle("is-winner", isWin);
      cell.classList.toggle("is-blocked", !isWin && isBlk && !metric.inactive);
      cell.classList.toggle("is-inactive", metric.inactive);

      if (pill) pill.style.setProperty("--bar-frac", frac.toFixed(4));
      if (head) tweenCapNumber(slot.key, head, pct);
      if (nameEl) nameEl.textContent = (slot.key === "claude" && pool && pool.pool_id === "claude:default") ? "Claude Code" : slot.label;
      if (tagEl) tagEl.textContent = metric.tag;
    }
  }

  function updateHorizonBarsInPlace(pools) {
    var perfGrid = document.getElementById("ev-perf-bars");
    if (!perfGrid) return;
    var keys = ["w5", "w7", "w30"];
    for (var i = 0; i < keys.length; i++) {
      var wk = keys[i];
      var vals = [];
      for (var j = 0; j < pools.length; j++) {
        var p = pools[j];
        if (p.raw_status === "ok" && p[wk] && typeof p[wk].rem_pct === "number") {
          vals.push(p[wk].rem_pct);
        }
      }
      var avgRem = vals.length ? vals.reduce(function (a, b) { return a + b; }, 0) / vals.length : 0;
      var shown = appState.horizonMode === "consumed" ? Math.max(0, 100 - avgRem) : avgRem;
      var pct = Math.round(shown);
      var col = perfGrid.querySelector('.ev-perf-col[data-horizon="' + wk + '"]');
      if (!col) continue;
      var fill = col.querySelector(".ev-perf-fill");
      var valEl = col.querySelector(".ev-perf-val");
      if (fill) fill.style.setProperty("--bar-frac", (pct / 100).toFixed(4));
      if (valEl) valEl.textContent = vals.length ? pct + "%" : "--";
    }
  }

  function updateCalibrationBarsInPlace(winnerPoolId) {
    var calGrid = document.getElementById("ev-cal-grid");
    if (!calGrid) return;
    var sizes = ["S", "M", "L", "XL"];
    for (var i = 0; i < sizes.length; i++) {
      var sz = sizes[i];
      var est = getDeltaEst(winnerPoolId || "antigravity:gemini", sz);
      var pct = Math.round(est.w5);
      var frac = Math.min(1, Math.max(0, pct / 50));
      var col = calGrid.querySelector('.ev-cal-col[data-cal-size="' + sz + '"]');
      if (!col) continue;
      var fill = col.querySelector(".ev-cal-fill");
      var valEl = col.querySelector(".ev-cal-val");
      if (fill) fill.style.setProperty("--bar-frac", frac.toFixed(4));
      if (valEl) valEl.textContent = pct + "%";
    }
  }

  function showTooltip(target, text) {
    var tip = document.getElementById("ev-float-tip");
    if (!tip || !text) return;
    tip.textContent = text;
    tip.classList.add("is-visible");
    var r = target.getBoundingClientRect();
    var tr = tip.getBoundingClientRect();
    var left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, r.left + r.width / 2 - tr.width / 2));
    var top = r.top - tr.height - 8;
    if (top < 8) top = Math.min(window.innerHeight - tr.height - 8, r.bottom + 8);
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(top) + "px";
  }

  function hideTooltip() {
    var tip = document.getElementById("ev-float-tip");
    if (tip) tip.classList.remove("is-visible");
  }

  function positionPopover() {
    var btn = document.getElementById("ev-tier-pill-btn");
    var pop = document.getElementById("ev-tier-popover");
    if (!btn || !pop || !appState.popoverOpen) return;
    var r = btn.getBoundingClientRect();
    var pw = Math.min(236, window.innerWidth - 16);
    pop.style.width = pw + "px";
    var left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left + r.width / 2 - pw / 2));
    var top = Math.max(8, r.bottom + 8);
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }

  function closePopover() {
    appState.popoverOpen = false;
    var pop = document.getElementById("ev-tier-popover");
    var btn = document.getElementById("ev-tier-pill-btn");
    if (pop) pop.classList.remove("is-open");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function renderAll() {
    var t = I18N[appState.lang];
    var nowMs = Date.now();
    var pools = clonePoolsWithOverlays(appState.server.pools || [], nowMs);
    var decision = resolveCurrentDecision(pools, nowMs);

    // Header tier controls
    var dockBtns = document.querySelectorAll("#ev-size-dock .ev-tier-btn");
    for (var d = 0; d < dockBtns.length; d++) {
      var b = dockBtns[d];
      var sKey = b.getAttribute("data-size");
      b.classList.toggle("is-active", sKey === appState.size);
      b.querySelector(".ev-tier-short").textContent = sKey;
      b.querySelector(".ev-tier-full").textContent = t.tiers[sKey].label;
    }

    var pillBtn = document.getElementById("ev-tier-pill-btn");
    if (pillBtn) {
      var lvl = { S: 1, M: 2, L: 3, XL: 4 }[appState.size] || 2;
      pillBtn.querySelector(".ev-pill-bars").innerHTML = tierLoadSvg(lvl, 14);
      pillBtn.querySelector(".ev-pill-txt").textContent = t.tiers[appState.size].compact;
    }

    var popItems = document.querySelectorAll("#ev-tier-popover .ev-pop-item");
    for (var pi = 0; pi < popItems.length; pi++) {
      var item = popItems[pi];
      var psz = item.getAttribute("data-size");
      item.classList.toggle("is-active", psz === appState.size);
      item.querySelector(".ev-pop-title").textContent = t.tiers[psz].label;
      item.querySelector(".ev-pop-desc").textContent = t.tiers[psz].desc;
      item.querySelector(".ev-pop-burn").textContent = t.tiers[psz].burn;
    }

    // Header sync / lang / stress & visible refresh/sign-out error banner
    var syncMeta = document.getElementById("ev-sync-meta");
    if (syncMeta) {
      var dot = syncMeta.querySelector(".ev-sync-dot");
      if (appState.signOutError) {
        syncMeta.classList.add("is-err");
        dot.className = "ev-sync-dot is-crit";
        syncMeta.querySelector(".ev-sync-txt").textContent = t.signOutFailed;
      } else if (appState.refreshError) {
        var errCode = appState.refreshError.status;
        syncMeta.classList.add("is-err");
        dot.className = "ev-sync-dot is-crit";
        syncMeta.querySelector(".ev-sync-txt").textContent = errCode === 401
          ? t.authRequired
          : (errCode === 403 ? t.refreshForbidden : t.refreshFailed);
      } else {
        syncMeta.classList.remove("is-err");
        dot.className = "ev-sync-dot" + (decision.safeCount === 0 ? " is-crit" : (appState.stressDrill ? " is-warn" : ""));
        var simCnt = Object.keys(appState.simBurns).reduce(function (acc, k) { return acc + (appState.simBurns[k].count || 0); }, 0);
        var syncTxt = t.syncSafe + ": " + decision.safeCount + "/" + Math.max(1, decision.safeTotal);
        if (simCnt > 0) syncTxt += " | " + t.simRuns + ": " + simCnt;
        syncMeta.querySelector(".ev-sync-txt").textContent = syncTxt;
      }
    }
    var alertBar = document.getElementById("ev-refresh-alert");
    var alertTxt = document.getElementById("ev-refresh-alert-txt");
    if (alertBar && alertTxt) {
      if (appState.signOutError) {
        alertBar.classList.add("is-visible");
        alertTxt.textContent = t.signOutFailedDetail(appState.signOutError.status);
      } else if (appState.refreshError) {
        var code = appState.refreshError.status;
        alertBar.classList.add("is-visible");
        alertTxt.textContent = code === 401 ? t.authRequiredDetail : t.refreshFailedDetail(code);
      } else {
        alertBar.classList.remove("is-visible");
        alertTxt.textContent = "";
      }
    }

    document.getElementById("ev-lang-zh").classList.toggle("is-active", appState.lang === "zh");
    document.getElementById("ev-lang-en").classList.toggle("is-active", appState.lang === "en");

    var stressBtn = document.getElementById("ev-stress-btn");
    if (stressBtn) {
      stressBtn.classList.toggle("is-stress-on", appState.stressDrill);
      stressBtn.setAttribute("aria-pressed", appState.stressDrill ? "true" : "false");
      stressBtn.setAttribute("data-tip", appState.stressDrill ? t.stressActive : t.stressIdle);
    }
    var signOutBtn = document.getElementById("ev-signout-btn");
    if (signOutBtn) {
      signOutBtn.textContent = t.signOut;
      signOutBtn.setAttribute("aria-label", t.signOut);
    }

    // Focus / Hero card (persistent DOM update in place)
    var focusPool = null;
    var maxUrg = -1;
    for (var fp = 0; fp < pools.length; fp++) {
      var cand = pools[fp];
      if (cand.raw_status !== "ok") continue;
      var u = computeUrgency(cand, nowMs).waste_urgency;
      if (u > maxUrg) { maxUrg = u; focusPool = cand; }
    }
    document.getElementById("ev-hero-title").textContent = t.focusTitle;
    var heroDescEl = document.getElementById("ev-hero-desc");
    var jumpBtn = document.getElementById("ev-jump-reset-btn");
    jumpBtn.setAttribute("aria-label", t.focusLocate);
    jumpBtn.setAttribute("data-tip", t.focusLocate);
    if (focusPool) {
      var winTag = "5h";
      var fw = focusPool.w5;
      if (focusPool.w5 && !focusPool.win_5h_inactive && focusPool.w5.reset_at_ms) {
        fw = focusPool.w5;
        winTag = "5h";
      } else if (focusPool.w7) {
        fw = focusPool.w7;
        winTag = "7d";
      } else if (focusPool.w30) {
        fw = focusPool.w30;
        winTag = "30d";
      } else if (focusPool.w5) {
        fw = focusPool.w5;
        winTag = "5h";
      }
      var frem = (fw && typeof fw.rem_pct === "number") ? Math.round(fw.rem_pct) : 0;
      var frst = (fw && fw.reset_at_ms) ? formatCountdown(fw.reset_at_ms, nowMs) : t.clockIdle;
      heroDescEl.textContent = t.heroDesc(focusPool.pool_label || focusPool.pool_id, winTag, frem, frst);
      jumpBtn.setAttribute("data-target-pid", focusPool.pool_id);
    } else {
      heroDescEl.textContent = t.noData;
      jumpBtn.removeAttribute("data-target-pid");
    }

    // Twin KPIs
    var peak5 = null;
    for (var k = 0; k < pools.length; k++) {
      if (pools[k].raw_status === "ok" && pools[k].w5 && typeof pools[k].w5.rem_pct === "number") {
        if (peak5 === null || pools[k].w5.rem_pct > peak5.val) {
          peak5 = { val: Math.round(pools[k].w5.rem_pct), label: pools[k].pool_label || pools[k].pool_id };
        }
      }
    }
    document.getElementById("ev-kpi-peak-lbl").textContent = t.peak5h;
    document.getElementById("ev-kpi-peak-val").textContent = peak5 ? peak5.val + "%" : "--";
    document.getElementById("ev-kpi-peak-foot").textContent = peak5 ? peak5.label : t.noData;
    document.getElementById("ev-kpi-safe-lbl").textContent = t.safePools;
    document.getElementById("ev-kpi-safe-val").textContent = decision.safeCount + "/" + Math.max(1, decision.safeTotal);
    document.getElementById("ev-kpi-safe-foot").textContent = appState.stressDrill ? t.stressActive : (decision.action === "defer" ? t.deferAction : t.proceedAction);

    // Role buttons
    var rBtns = document.querySelectorAll("#ev-role-grid .ev-role-btn");
    for (var rb = 0; rb < rBtns.length; rb++) {
      var rKey = rBtns[rb].getAttribute("data-role");
      rBtns[rb].classList.toggle("is-active", rKey === appState.role);
      rBtns[rb].querySelector(".ev-role-txt").textContent = t.roles[rKey];
    }

    // Verdict card
    var actBadge = document.getElementById("ev-verdict-action");
    actBadge.className = "ev-verdict-action" + (decision.action === "downgrade" || decision.action === "overflow_api" ? " is-degrade" : (decision.action === "defer" ? " is-defer" : ""));
    actBadge.textContent = decision.action === "proceed" ? t.proceedAction : (decision.action === "downgrade" ? t.downgradeAction : (decision.action === "overflow_api" ? t.overflowAction : t.deferAction));
    document.getElementById("ev-copy-lbl").textContent = t.verdictCopy;

    var vModel = document.getElementById("ev-verdict-model");
    var vDet = document.getElementById("ev-verdict-detail");
    var medWrap = document.getElementById("ev-verdict-medallions");
    var simBtn = document.getElementById("ev-sim-dispatch-btn");
    simBtn.setAttribute("data-tip", t.verdictSim);
    if (decision.winner) {
      var w = decision.winner;
      vModel.textContent = w.provider + " / " + w.model;
      vDet.textContent = "Score " + w.score.toFixed(2) + " | " + t.estBurn + " -" + w.est.w5 + "% 5h | " + w.effort;
      simBtn.disabled = false;
    } else {
      vModel.textContent = t.deferHeadline;
      vDet.textContent = decision.deferResetMs
        ? formatCountdown(decision.deferResetMs, nowMs)
        : (decision.deferNote || t.noData);
      simBtn.disabled = true;
    }
    var meds = decision.ranked.slice(0, 3);
    medWrap.innerHTML = meds.map(function (c, idx) {
      return '<span class="ev-medallion"><span class="ev-medallion-rank">#' + (idx + 1) + "</span>" + providerLogoSvg(logoKeyForPool(c.pool_id), 13) + "<span>" + esc(c.pool_label || c.pool_id) + "</span></span>";
    }).join("");

    // Center Column
    document.getElementById("ev-live-title").textContent = t.liveTitle;
    var filterLbl = appState.poolFilter === "all" ? t.filterAll : (appState.poolFilter === "subs" ? t.filterSubs : t.filterSafe);
    document.getElementById("ev-filter-lbl").textContent = filterLbl;

    var winBtns = document.querySelectorAll("#ev-win-toggle .ev-seg-btn");
    for (var wb = 0; wb < winBtns.length; wb++) {
      winBtns[wb].classList.toggle("is-active", winBtns[wb].getAttribute("data-win") === appState.energyWin);
    }

    updateCapGridInPlace(pools, decision);

    // Rating pill
    document.getElementById("ev-rat-title").textContent = t.ratTitle;
    document.getElementById("ev-rat-sub").textContent = t.ratSub;
    document.getElementById("ev-rat-badge").textContent = decision.winner ? ("Score " + decision.winner.score.toFixed(2)) : "--";

    // Priority rows
    document.getElementById("ev-prio-title").textContent = t.priorityTitle;
    var prioList = document.getElementById("ev-priority-list");
    var mergedRows = decision.ranked.map(function (c, idx) { return { item: c, rank: idx + 1, blocked: false }; })
      .concat(decision.blocked.map(function (c) { return { item: c, rank: 0, blocked: true }; }));
    var filteredRows = mergedRows.filter(function (row) {
      if (appState.poolFilter === "subs") return !row.item.isApi;
      if (appState.poolFilter === "safe") return !row.blocked;
      return true;
    });
    prioList.innerHTML = filteredRows.map(function (row) {
      var c = row.item;
      var p = c.pool;
      var isWin = decision.winner && decision.winner.pool_id === c.pool_id && !row.blocked;
      var m = pickWindowValue(p, appState.energyWin);
      var tip = row.blocked
        ? (c.gate1.reasons.join("; ") || t.gateBlocked)
        : ("urg " + c.waste_urgency.toFixed(2) + " | fit " + c.capability_fit.toFixed(2) + " | mgn " + c.headroom_margin.toFixed(2));
      return '<div class="ev-prio-row' + (isWin ? " is-winner" : "") + '" data-tip="' + esc(tip) + '">' +
        '<div class="ev-prio-left">' +
          '<span class="ev-rank-pill' + (row.blocked ? " is-blocked" : (row.rank === 1 ? " is-top" : "")) + '">' + (row.blocked ? ("-- " + esc(t.gateBlocked)) : ("#" + row.rank)) + "</span>" +
          '<span class="ev-prio-logo">' + providerLogoSvg(logoKeyForPool(c.pool_id), 18) + "</span>" +
          '<div class="ev-prio-info">' +
            '<div class="ev-prio-name">' + esc(c.pool_label || c.pool_id) + "</div>" +
            '<div class="ev-prio-meta">' + esc(c.model) + " | " + esc(p.precision || "exact") + "</div>" +
          "</div>" +
        "</div>" +
        '<div class="ev-prio-right">' +
          '<span class="ev-prio-pct">' + (m.inactive ? "--" : m.pct + "%") + "</span>" +
          (row.blocked ? "" : '<span class="ev-prio-score">' + c.score.toFixed(2) + "</span>") +
        "</div>" +
      "</div>";
    }).join("");

    // Right Column: Reset Windows
    document.getElementById("ev-reset-title").textContent = t.resetTitle;
    document.getElementById("ev-reset-sub").textContent = decision.soonestResetMs ? t.resetSub(formatCountdown(decision.soonestResetMs, nowMs)) : t.clockIdle;
    var resetStrip = document.getElementById("ev-reset-strip");
    var okPools = pools.filter(function (p) { return p.raw_status === "ok"; });
    resetStrip.innerHTML = okPools.map(function (p) {
      var hasDual = Boolean(p.w5 && p.w7);
      var activeW = hasDual ? (appState.resetCardWin[p.pool_id] || "w5") : (p.w5 ? "w5" : (p.w7 ? "w7" : "w30"));
      var wObj = p[activeW];
      var isIdle5 = activeW === "w5" && (p.win_5h_inactive === 1 || (wObj && wObj.inactive === 1));
      var remPct = wObj && typeof wObj.rem_pct === "number" ? Math.round(wObj.rem_pct) : 0;
      var cd = isIdle5 ? t.clockIdle : (wObj && wObj.reset_at_ms ? formatCountdown(wObj.reset_at_ms, nowMs) : (activeW === "w30" ? "30d" : "--"));
      var barClass = remPct <= 15 ? " is-crit" : (remPct <= 35 ? " is-warn" : "");
      var flipHtml = hasDual
        ? '<div class="ev-reset-flip">' +
            '<button type="button" class="ev-reset-flip-btn' + (activeW === "w5" ? " is-active" : "") + '" data-reset-flip="' + esc(p.pool_id) + '" data-reset-win="w5">5h</button>' +
            '<button type="button" class="ev-reset-flip-btn' + (activeW === "w7" ? " is-active" : "") + '" data-reset-flip="' + esc(p.pool_id) + '" data-reset-win="w7">7d</button>' +
          "</div>"
        : '<span style="font-size:0.63rem;font-weight:700;color:#666B7D;">' + (activeW === "w5" ? "5h" : (activeW === "w7" ? "7d" : "30d")) + "</span>";
      return '<div class="ev-reset-card" data-reset-pid="' + esc(p.pool_id) + '">' +
        '<div class="ev-reset-hdr">' + providerLogoSvg(logoKeyForPool(p.pool_id), 15) + flipHtml + "</div>" +
        '<div class="ev-reset-name">' + esc(p.pool_label || p.pool_id) + "</div>" +
        '<div class="ev-reset-cd' + (isIdle5 ? " is-idle" : "") + '">' + esc(cd) + "</div>" +
        '<div class="ev-reset-pct">' + remPct + "%</div>" +
        '<div class="ev-reset-bar-bg"><div class="ev-reset-bar-fill' + barClass + '" style="width:' + remPct + '%"></div></div>' +
      "</div>";
    }).join("");

    // Horizon Curtain
    document.getElementById("ev-curtain-title").textContent = t.horizonTitle;
    document.getElementById("ev-horizon-lbl").textContent = appState.horizonMode === "consumed" ? t.modeConsumed : t.modeRemaining;
    updateHorizonBarsInPlace(pools);

    // Shield + Mini Posters
    document.getElementById("ev-shield-title").textContent = t.shieldTitle;
    document.getElementById("ev-shield-desc").textContent = t.shieldDesc;
    document.getElementById("ev-shield-banner").setAttribute("data-tip", t.shieldTip);
    document.getElementById("ev-mcp-title").textContent = t.mcpTitle;
    document.getElementById("ev-mcp-tools").textContent = t.mcpTools;
    var hasClaudePassive = pools.some(function (p) { return p.provider === "claude" && p.raw_status === "ok"; });
    document.getElementById("ev-mcp-claude").textContent = hasClaudePassive ? t.claudePassive : t.claudeStandby;
    document.getElementById("ev-ledger-title").textContent = t.ledgerTitle;
    var led = appState.server.ledger_summary || { runs: 0, telemetry_rows: 0 };
    document.getElementById("ev-ledger-meta").textContent = led.runs + " runs | " + led.telemetry_rows + " logs";
    updateCalibrationBarsInPlace(decision.winner ? decision.winner.pool_id : "antigravity:gemini");
  }

  function bindEvents() {
    document.getElementById("ev-brand-reset").addEventListener("click", function () {
      appState.simBurns = {};
      appState.stressDrill = false;
      closePopover();
      renderAll();
    });

    document.getElementById("ev-size-dock").addEventListener("click", function (e) {
      var btn = e.target.closest(".ev-tier-btn");
      if (!btn) return;
      appState.size = btn.getAttribute("data-size");
      renderAll();
    });

    var pillBtn = document.getElementById("ev-tier-pill-btn");
    var popEl = document.getElementById("ev-tier-popover");
    pillBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      appState.popoverOpen = !appState.popoverOpen;
      popEl.classList.toggle("is-open", appState.popoverOpen);
      pillBtn.setAttribute("aria-expanded", appState.popoverOpen ? "true" : "false");
      if (appState.popoverOpen) positionPopover();
    });

    popEl.addEventListener("click", function (e) {
      var item = e.target.closest(".ev-pop-item");
      if (!item) return;
      appState.size = item.getAttribute("data-size");
      closePopover();
      renderAll();
    });

    document.addEventListener("click", function (e) {
      if (appState.popoverOpen && !popEl.contains(e.target) && !pillBtn.contains(e.target)) {
        closePopover();
      }
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && appState.popoverOpen) closePopover();
    });

    window.addEventListener("resize", function () {
      if (appState.popoverOpen) {
        if (window.innerWidth > 760) closePopover();
        else positionPopover();
      }
      hideTooltip();
    });

    document.getElementById("ev-lang-btn").addEventListener("click", function () {
      appState.lang = appState.lang === "en" ? "zh" : "en";
      renderAll();
    });

    document.getElementById("ev-stress-btn").addEventListener("click", function () {
      appState.stressDrill = !appState.stressDrill;
      renderAll();
    });

    document.getElementById("ev-refresh-btn").addEventListener("click", function () {
      if (appState.refreshing) return;
      appState.refreshing = true;
      var btn = document.getElementById("ev-refresh-btn");
      btn.classList.add("is-spinning");
      fetch("/api/state?fresh=1&size=" + encodeURIComponent(appState.size) + "&role=" + encodeURIComponent(appState.role), {
        credentials: "same-origin",
        cache: "no-store"
      })
        .then(function (r) {
          if (r.status === 401) {
            window.location.assign("/");
            return null;
          }
          if (!r.ok) {
            var httpErr = new Error("HTTP " + r.status);
            httpErr.httpStatus = r.status;
            return Promise.reject(httpErr);
          }
          return r.json();
        })
        .then(function (data) {
          if (!data) return;
          appState.server = data;
          appState.simBurns = {};
          appState.stressDrill = false;
          appState.refreshError = null;
          appState.signOutError = null;
          renderAll();
        })
        .catch(function (err) {
          var code = err && typeof err.httpStatus === "number" ? err.httpStatus : 0;
          appState.refreshError = { status: code };
          renderAll();
        })
        .finally(function () {
          appState.refreshing = false;
          btn.classList.remove("is-spinning");
        });
    });

    var signOutBtnEl = document.getElementById("ev-signout-btn");
    if (signOutBtnEl) {
      signOutBtnEl.addEventListener("click", function () {
        signOutBtnEl.disabled = true;
        appState.signOutError = null;
        fetch("/auth/logout", {
          method: "POST",
          credentials: "same-origin",
          headers: { Accept: "application/json" }
        })
          .then(function (r) {
            if (!r.ok) {
              var httpErr = new Error("HTTP " + r.status);
              httpErr.httpStatus = r.status;
              return Promise.reject(httpErr);
            }
            window.location.assign("/");
          })
          .catch(function (err) {
            var code = err && typeof err.httpStatus === "number" ? err.httpStatus : 0;
            appState.signOutError = { status: code };
            signOutBtnEl.disabled = false;
            renderAll();
          });
      });
    }

    document.getElementById("ev-role-grid").addEventListener("click", function (e) {
      var btn = e.target.closest(".ev-role-btn");
      if (!btn) return;
      appState.role = btn.getAttribute("data-role");
      renderAll();
    });

    document.getElementById("ev-win-toggle").addEventListener("click", function (e) {
      var btn = e.target.closest(".ev-seg-btn");
      if (!btn) return;
      appState.energyWin = btn.getAttribute("data-win");
      renderAll();
    });

    document.getElementById("ev-pool-filter-btn").addEventListener("click", function () {
      var order = ["all", "subs", "safe"];
      var idx = order.indexOf(appState.poolFilter);
      appState.poolFilter = order[(idx + 1) % order.length];
      renderAll();
    });

    document.getElementById("ev-horizon-mode-btn").addEventListener("click", function () {
      appState.horizonMode = appState.horizonMode === "remaining" ? "consumed" : "remaining";
      renderAll();
    });

    document.getElementById("ev-reset-strip").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-reset-flip]");
      if (!btn) return;
      var pid = btn.getAttribute("data-reset-flip");
      var win = btn.getAttribute("data-reset-win");
      appState.resetCardWin[pid] = win;
      renderAll();
    });

    document.getElementById("ev-jump-reset-btn").addEventListener("click", function () {
      var targetPid = this.getAttribute("data-target-pid");
      var strip = document.getElementById("ev-reset-strip");
      var cards = strip.querySelectorAll(".ev-reset-card");
      var card = null;
      if (targetPid) {
        for (var i = 0; i < cards.length; i++) {
          if (cards[i].getAttribute("data-reset-pid") === targetPid) {
            card = cards[i];
            break;
          }
        }
      }
      if (!card) card = cards[0] || null;
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        card.classList.add("is-highlighted");
        setTimeout(function () { card.classList.remove("is-highlighted"); }, 1400);
      }
    });

    document.getElementById("ev-copy-cli-btn").addEventListener("click", function () {
      var cmd = "quota recommend --size " + appState.size + " --role " + appState.role + " --json";
      var t = I18N[appState.lang];
      var lbl = document.getElementById("ev-copy-lbl");
      var done = function () {
        lbl.textContent = t.verdictCopied;
        setTimeout(function () { lbl.textContent = I18N[appState.lang].verdictCopy; }, 1200);
      };
      var fallbackCopy = function () {
        try {
          var ta = document.createElement("textarea");
          ta.value = cmd;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
        } catch (err) {}
        done();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(cmd).then(done, fallbackCopy);
      } else {
        fallbackCopy();
      }
    });

    document.getElementById("ev-sim-dispatch-btn").addEventListener("click", function () {
      var nowMs = Date.now();
      var pools = clonePoolsWithOverlays(appState.server.pools || [], nowMs);
      var decision = resolveCurrentDecision(pools, nowMs);
      if (!decision.winner) return;
      var w = decision.winner;
      var cur = appState.simBurns[w.pool_id] || { w5: 0, w7: 0, w30: 0, count: 0 };
      appState.simBurns[w.pool_id] = {
        w5: cur.w5 + (w.est.w5 || 0),
        w7: cur.w7 + (w.est.w7 || 0),
        w30: cur.w30 + (w.est.w30 || 0),
        count: cur.count + 1
      };
      renderAll();
    });

    document.addEventListener("mouseover", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el) showTooltip(el, el.getAttribute("data-tip"));
    });
    document.addEventListener("mouseout", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el) hideTooltip();
    });
    document.addEventListener("focusin", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el) showTooltip(el, el.getAttribute("data-tip"));
    });
    document.addEventListener("focusout", function () { hideTooltip(); });
  }

  mountPersistentGrids();
  bindEvents();
  renderAll();
})();
`;

function tierLoadSvgHtml(level, size = 15) {
  let bars = "";
  for (let i = 1; i <= 4; i++) {
    const x = 1.5 + (i - 1) * 3.6;
    const h = 3 + i * 2.5;
    const y = 14.5 - h;
    bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="2.4" height="${h.toFixed(1)}" rx="1" fill="currentColor" opacity="${i <= level ? "1" : "0.24"}"/>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true">${bars}</svg>`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const LOGIN_CSS_TEXT = `
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: #232429;
  color: #17181C;
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  line-height: 1.4;
  -webkit-font-smoothing: antialiased;
}
.ev-auth-wrap {
  min-height: 100%;
  padding: 40px 16px 48px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.ev-auth-shell {
  width: 100%;
  max-width: 440px;
  background: #232429;
  border-radius: 22px;
  padding: 0 8px 8px;
}
.ev-auth-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 10px;
  color: #FFFFFF;
}
.ev-auth-brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.vm-site-mark {
  flex-shrink: 0;
  display: block;
  overflow: visible;
  width: 28px;
  height: 32px;
}
.ev-wordmark {
  font-size: 0.9rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #FFFFFF;
  white-space: nowrap;
}
.ev-auth-pill {
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #C7CBD8;
  font-size: 0.71rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.ev-auth-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #7C82EB;
}
.ev-auth-card {
  background: #FFFFFF;
  border-radius: 18px;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ev-auth-hero {
  background: #7C82EB;
  color: #FFFFFF;
  border-radius: 16px;
  padding: 16px 18px;
}
.ev-auth-hero h1 {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.ev-auth-hero p {
  margin: 6px 0 0;
  font-size: 0.78rem;
  color: rgba(255, 255, 255, 0.92);
}
.ev-auth-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ev-auth-label {
  display: block;
  font-size: 0.76rem;
  font-weight: 700;
  color: #2B2D38;
  margin-bottom: 6px;
}
.ev-auth-input {
  width: 100%;
  height: 44px;
  border-radius: 13px;
  border: 1px solid #DCDDE5;
  background: #F6F6F8;
  color: #17181C;
  padding: 0 14px;
  font-family: inherit;
  font-size: 0.92rem;
  outline: none;
  transition: border-color 160ms ease, background-color 160ms ease;
}
.ev-auth-input:focus {
  border-color: #7C82EB;
  background: #FFFFFF;
}
.ev-auth-submit {
  height: 42px;
  border-radius: 13px;
  border: none;
  background: #232429;
  color: #FFFFFF;
  font-family: inherit;
  font-size: 0.86rem;
  font-weight: 700;
  cursor: pointer;
  transition: background-color 160ms ease;
}
.ev-auth-submit:hover { background: #111216; }
.ev-auth-submit:disabled { opacity: 0.6; cursor: default; }
.ev-auth-submit:focus-visible,
.ev-auth-input:focus-visible {
  outline: 2px solid #7C82EB;
  outline-offset: 2px;
}
.ev-auth-error {
  display: none;
  padding: 9px 12px;
  border-radius: 12px;
  border: 1px solid rgba(255, 107, 87, 0.65);
  background: #FFF5F5;
  color: #991B1B;
  font-size: 0.78rem;
  font-weight: 700;
}
.ev-auth-error.is-visible { display: block; }
.ev-auth-note {
  margin: 0;
  font-size: 0.72rem;
  color: #666B7D;
}
`;

const LOGIN_CLIENT_SCRIPT = String.raw`
(function () {
  var form = document.getElementById("ev-login-form");
  var input = document.getElementById("ev-token-input");
  var submitBtn = document.getElementById("ev-login-submit");
  var errBox = document.getElementById("ev-login-error");
  if (!form || !input || !submitBtn || !errBox) return;

  function showError(msg) {
    errBox.textContent = msg;
    errBox.classList.add("is-visible");
  }

  function clearError() {
    errBox.textContent = "";
    errBox.classList.remove("is-visible");
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    clearError();
    var tok = input.value;
    if (!tok || tok.length < 16) {
      showError("Enter an access token of at least 16 characters.");
      input.focus();
      return;
    }
    submitBtn.disabled = true;
    fetch("/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ token: tok })
    })
      .then(function (res) {
        input.value = "";
        if (res.ok) {
          window.location.assign("/");
          return;
        }
        if (res.status === 429) {
          var retryAfter = res.headers.get("Retry-After");
          return res.json().catch(function () { return {}; }).then(function (body) {
            var secs = retryAfter || (body && body.retry_after_seconds) || "60";
            showError("Too many failed attempts. Try again in " + secs + "s.");
          });
        }
        showError("Invalid token. Access denied.");
      })
      .catch(function () {
        input.value = "";
        showError("Sign-in request failed. Check connection and retry.");
      })
      .finally(function () {
        submitBtn.disabled = false;
        input.focus();
      });
  });
})();
`;

/**
 * Render the standalone EduView Tactile Bento Token Sign-In page.
 */
export function renderLoginHtml({ error = "" } = {}) {
  const brandMark = buildBrandMarkSvg();
  const safeError = error ? escapeHtml(error) : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ORCA DEVCONTAINER — Token Sign-In</title>
  <style>${LOGIN_CSS_TEXT}</style>
</head>
<body>
  <div class="ev-auth-wrap">
    <div class="ev-auth-shell">
      <header class="ev-auth-top">
        <div class="ev-auth-brand">
          ${brandMark}
          <span class="ev-wordmark">ORCA DEVCONTAINER</span>
        </div>
        <span class="ev-auth-pill"><span class="ev-auth-dot"></span><span>:6771 Quota Broker</span></span>
      </header>
      <main class="ev-auth-card">
        <div class="ev-auth-hero">
          <h1>Token Sign-In</h1>
          <p>Authenticate to unlock the Quota Broker dashboard. Sessions issue an HttpOnly SameSite=Strict cookie for 8 hours.</p>
        </div>
        <form id="ev-login-form" class="ev-auth-form" method="post" action="/auth/login" novalidate>
          <div>
            <label class="ev-auth-label" for="ev-token-input">Access Token</label>
            <input id="ev-token-input" class="ev-auth-input" name="token" type="password" minlength="16" required autocomplete="current-password" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="Enter QUOTA_HTTP_TOKEN">
          </div>
          <div id="ev-login-error" class="ev-auth-error${safeError ? " is-visible" : ""}" role="alert" aria-live="assertive">${safeError}</div>
          <button id="ev-login-submit" class="ev-auth-submit" type="submit">Sign In</button>
          <p class="ev-auth-note">Tokens are verified timing-safely via SHA-256 and never stored in browser storage or URLs.</p>
        </form>
      </main>
    </div>
  </div>
  <script>${LOGIN_CLIENT_SCRIPT}</script>
</body>
</html>
`;
}

/**
 * Render the complete standalone v8.3 EduView Tactile Bento HTML dashboard.
 */
export function renderDashboardHtml(initialState = {}, { authEnabled } = {}) {
  const isAuthEnabled = Boolean(
    authEnabled ?? initialState?.auth_enabled ?? initialState?.authEnabled
  );
  const bootState =
    initialState && typeof initialState === "object"
      ? { ...initialState, auth_enabled: isAuthEnabled }
      : { auth_enabled: isAuthEnabled };
  delete bootState.token;
  delete bootState.authToken;
  delete bootState.authEnabled;
  const safeJson = serializeSafeJson(bootState);
  const brandMark = buildBrandMarkSvg();
  const signOutButtonHtml = isAuthEnabled
    ? '\n        <button id="ev-signout-btn" class="ev-signout-btn" type="button" aria-label="SIGN OUT">SIGN OUT</button>'
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ORCA DEVCONTAINER — Quota Broker</title>
  <style>${CSS_TEXT}</style>
</head>
<body>
  <div class="ev-shell">
    <header class="ev-header">
      <button id="ev-brand-reset" class="ev-brand-btn" type="button" title="Reset view to live baseline">
        ${brandMark}
        <span class="ev-wordmark">ORCA DEVCONTAINER</span>
      </button>

      <div class="ev-header-center">
        <div id="ev-size-dock" class="ev-size-dock" role="group" aria-label="Task Tier">
          <button type="button" class="ev-tier-btn" data-size="S">${tierLoadSvgHtml(1)}<span class="ev-tier-short">S</span><span class="ev-tier-full">S · Small</span></button>
          <button type="button" class="ev-tier-btn" data-size="M">${tierLoadSvgHtml(2)}<span class="ev-tier-short">M</span><span class="ev-tier-full">M · Medium</span></button>
          <button type="button" class="ev-tier-btn" data-size="L">${tierLoadSvgHtml(3)}<span class="ev-tier-short">L</span><span class="ev-tier-full">L · Large</span></button>
          <button type="button" class="ev-tier-btn" data-size="XL">${tierLoadSvgHtml(4)}<span class="ev-tier-short">XL</span><span class="ev-tier-full">XL · X-Large</span></button>
        </div>

        <div class="ev-tier-pill-wrap">
          <button id="ev-tier-pill-btn" class="ev-tier-pill-btn" type="button" aria-haspopup="true" aria-expanded="false">
            <span class="ev-pill-bars">${tierLoadSvgHtml(2, 14)}</span>
            <span class="ev-pill-txt">M · Med</span>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>

      <div class="ev-header-right">
        <div id="ev-sync-meta" class="ev-sync-meta">
          <span class="ev-sync-dot"></span>
          <span class="ev-sync-txt">Safe: 0/0</span>
        </div>
        <button id="ev-lang-btn" class="ev-lang-btn" type="button" aria-label="Toggle language">
          <span id="ev-lang-zh" class="ev-lang-opt">中文</span>
          <span>|</span>
          <span id="ev-lang-en" class="ev-lang-opt is-active">EN</span>
        </button>
        <button id="ev-refresh-btn" class="ev-icon-circle" type="button" aria-label="Refresh live quota">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 12A8 8 0 1 1 17.66 6.34M20 4V9H15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button id="ev-stress-btn" class="ev-icon-circle" type="button" aria-pressed="false" aria-label="Toggle Stress Drill">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12H7L10 5L14 19L17 12H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>${signOutButtonHtml}
      </div>
    </header>

    <div id="ev-tier-popover" class="ev-tier-popover" role="menu" aria-label="Select task tier">
      <button type="button" class="ev-pop-item" data-size="S">
        <div class="ev-pop-left">${tierLoadSvgHtml(1, 16)}<div class="ev-pop-txt"><span class="ev-pop-title">S · Small</span><span class="ev-pop-desc">Quick lookup</span></div></div>
        <div class="ev-pop-right"><span class="ev-pop-burn">~2%</span><span class="ev-pop-check"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span></div>
      </button>
      <button type="button" class="ev-pop-item" data-size="M">
        <div class="ev-pop-left">${tierLoadSvgHtml(2, 16)}<div class="ev-pop-txt"><span class="ev-pop-title">M · Medium</span><span class="ev-pop-desc">Feature + tests</span></div></div>
        <div class="ev-pop-right"><span class="ev-pop-burn">~8%</span><span class="ev-pop-check"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span></div>
      </button>
      <button type="button" class="ev-pop-item" data-size="L">
        <div class="ev-pop-left">${tierLoadSvgHtml(3, 16)}<div class="ev-pop-txt"><span class="ev-pop-title">L · Large</span><span class="ev-pop-desc">Cross-module work</span></div></div>
        <div class="ev-pop-right"><span class="ev-pop-burn">~20%</span><span class="ev-pop-check"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span></div>
      </button>
      <button type="button" class="ev-pop-item" data-size="XL">
        <div class="ev-pop-left">${tierLoadSvgHtml(4, 16)}<div class="ev-pop-txt"><span class="ev-pop-title">XL · X-Large</span><span class="ev-pop-desc">Full subsystem</span></div></div>
        <div class="ev-pop-right"><span class="ev-pop-burn">~40%</span><span class="ev-pop-check"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span></div>
      </button>
    </div>

    <div id="ev-refresh-alert" class="ev-refresh-alert" role="alert" aria-live="assertive">
      <span class="ev-sync-dot is-crit"></span>
      <span id="ev-refresh-alert-txt"></span>
    </div>

    <main class="ev-canvas">
      <section class="ev-col" aria-label="Focus and Decision Control">
        <div id="ev-hero-card" class="ev-violet-card">
          <div>
            <h2 id="ev-hero-title">Burn Priority Focus</h2>
            <p id="ev-hero-desc">--</p>
          </div>
          <svg class="ev-hero-art" width="64" height="64" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6 3H18M6 21H18M8 3V7.5L12 11.5L16 7.5V3M8 21V16.5L12 12.5L16 16.5V21" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <button id="ev-jump-reset-btn" class="ev-notch-bl" type="button" aria-label="Jump to expiring reset card">
            <span class="ev-notch-btn-inner">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 17L17 7M9 7H17V15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </span>
          </button>
        </div>

        <div class="ev-kpi-pair">
          <div class="ev-kpi-card ev-kpi-warm">
            <div id="ev-kpi-peak-lbl" class="ev-kpi-lbl">Peak 5h Quota</div>
            <div id="ev-kpi-peak-val" class="ev-kpi-val">--</div>
            <div id="ev-kpi-peak-foot" class="ev-kpi-foot">--</div>
          </div>
          <div class="ev-kpi-card ev-kpi-cool">
            <div id="ev-kpi-safe-lbl" class="ev-kpi-lbl">Safe Pools</div>
            <div id="ev-kpi-safe-val" class="ev-kpi-val">--</div>
            <div id="ev-kpi-safe-foot" class="ev-kpi-foot">--</div>
          </div>
        </div>

        <div id="ev-role-grid" class="ev-role-grid" role="group" aria-label="Task Role">
          <button type="button" class="ev-role-btn" data-role="coding">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 9L4 12L8 15M16 9L20 12L16 15M13.5 6L10.5 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span class="ev-role-txt">Coding</span>
          </button>
          <button type="button" class="ev-role-btn" data-role="reasoning">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="2"/><path d="M12 3V5M12 19V21M4.2 7.5L5.9 8.5M18.1 15.5L19.8 16.5M4.2 16.5L5.9 15.5M18.1 8.5L19.8 7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
            <span class="ev-role-txt">Reasoning</span>
          </button>
          <button type="button" class="ev-role-btn" data-role="audit">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3L5 6V11.5C5 16 8 19.7 12 21C16 19.7 19 16 19 11.5V6L12 3Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9.5 12L11.2 13.7L14.8 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span class="ev-role-txt">Audit</span>
          </button>
          <button type="button" class="ev-role-btn" data-role="fast">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13 3L5 14H12L11 21L19 10H12L13 3Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
            <span class="ev-role-txt">Fast</span>
          </button>
        </div>

        <div id="ev-verdict-card" class="ev-dark-card">
          <div class="ev-verdict-top">
            <div class="ev-verdict-tag-wrap">
              <span class="ev-brain-icon">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 5A3 3 0 0 0 6 8C4.8 8.4 4 9.6 4 11C4 12.1 4.5 13 5.3 13.6C5.1 14.1 5 14.6 5 15.2A3.3 3.3 0 0 0 8.3 18.5H10V5.5A2.5 2.5 0 0 0 9 5ZM15 5A3 3 0 0 1 18 8C19.2 8.4 20 9.6 20 11C20 12.1 19.5 13 18.7 13.6C18.9 14.1 19 14.6 19 15.2A3.3 3.3 0 0 1 15.7 18.5H14V5.5A2.5 2.5 0 0 1 15 5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
              </span>
              <span id="ev-verdict-action" class="ev-verdict-action">PROCEED</span>
            </div>
            <button id="ev-copy-cli-btn" class="ev-copy-btn" type="button">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="2"/><path d="M5 15H4A2 2 0 0 1 2 13V4A2 2 0 0 1 4 2H13A2 2 0 0 1 15 4V5" stroke="currentColor" stroke-width="2"/></svg>
              <span id="ev-copy-lbl">Copy CLI</span>
            </button>
          </div>
          <h3 id="ev-verdict-model" class="ev-dark-title">--</h3>
          <p id="ev-verdict-detail" class="ev-dark-desc">--</p>
          <div id="ev-verdict-medallions" class="ev-medallions"></div>
          <button id="ev-sim-dispatch-btn" class="ev-notch-br" type="button" aria-label="Simulate 1 dispatch">
            <span class="ev-notch-btn-inner">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 5L19 12L7 19V5Z" fill="currentColor"/></svg>
            </span>
          </button>
        </div>
      </section>

      <section class="ev-island" aria-label="Live Quota Energy and Ranking">
        <div class="ev-island-hd">
          <h2 id="ev-live-title" class="ev-card-title">Live Quota Energy</h2>
          <button id="ev-pool-filter-btn" class="ev-filter-pill" type="button">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 6H20M7 12H17M10 18H14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
            <span id="ev-filter-lbl">All</span>
          </button>
        </div>

        <div class="ev-energy-card">
          <div class="ev-energy-head">
            <span style="font-size:0.78rem;font-weight:800;">5h / 7d / 30d</span>
            <div id="ev-win-toggle" class="ev-seg-toggle" role="group" aria-label="Energy window">
              <button type="button" class="ev-seg-btn is-active" data-win="w5">5h</button>
              <button type="button" class="ev-seg-btn" data-win="w7">7d/30d</button>
            </div>
          </div>
          <div id="ev-cap-grid" class="ev-cap-grid"></div>
        </div>

        <div class="ev-rating-pill">
          <div class="ev-rat-main">
            <span class="ev-rat-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3L14.6 8.3L20.5 9.1L16.2 13.3L17.2 19.2L12 16.4L6.8 19.2L7.8 13.3L3.5 9.1L9.4 8.3L12 3Z" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>
            </span>
            <div class="ev-rat-txt">
              <strong id="ev-rat-title">Gate 1 + Gate 2 Active</strong>
              <span id="ev-rat-sub">Hard headroom gate + anti-waste urgency scoring</span>
            </div>
          </div>
          <span id="ev-rat-badge" class="ev-rat-badge">--</span>
        </div>

        <div class="ev-priority-card">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <h3 id="ev-prio-title" class="ev-card-title">Live Dispatch Priority</h3>
            <span style="font-size:0.68rem;font-weight:700;color:#666B7D;">Gate 1 + Gate 2</span>
          </div>
          <div id="ev-priority-list" class="ev-priority-list"></div>
        </div>
      </section>

      <section class="ev-col" aria-label="Reset Windows and Ledger">
        <div class="ev-reset-card-wrap">
          <div class="ev-r-hdr">
            <div class="ev-r-title">
              <h3 id="ev-reset-title">Reset Windows</h3>
              <div class="ev-r-sub">
                <span class="ev-r-dot"></span>
                <span id="ev-reset-sub">Next reset --</span>
              </div>
            </div>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="color:#666B7D;flex-shrink:0;"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.9"/><path d="M12 7V12L15 14" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>
          </div>
          <div id="ev-reset-strip" class="ev-reset-strip"></div>
        </div>

        <div class="ev-curtain-card">
          <div class="ev-perf-hd">
            <h4 id="ev-curtain-title">Horizon Comparison</h4>
            <button id="ev-horizon-mode-btn" class="ev-mode-toggle" type="button">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 10L3 14L7 18M3 14H15M17 6L21 10L17 14M21 10H9" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>
              <span id="ev-horizon-lbl">Remaining</span>
            </button>
          </div>
          <div id="ev-perf-bars" class="ev-perf-bars"></div>
        </div>

        <div id="ev-shield-banner" class="ev-shield-banner" data-tip="Pre-flight Gate 1 blocks risky dispatches; Orca auto-continue resumes at reset (+10m grace).">
          <span class="ev-shield-icon">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3L5 6V11.5C5 16 8 19.7 12 21C16 19.7 19 16 19 11.5V6L12 3Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
          </span>
          <div>
            <strong id="ev-shield-title" class="ev-shield-title">Auto-Continue Safety Net</strong>
            <span id="ev-shield-desc" class="ev-shield-desc">--</span>
          </div>
        </div>

        <div class="ev-posters">
          <div class="ev-poster ev-poster-dark">
            <div>
              <strong id="ev-mcp-title" class="ev-poster-title">:6771 HTTP MCP</strong>
              <span id="ev-mcp-tools" class="ev-poster-meta">4 tools · /mcp</span>
              <span id="ev-mcp-claude" class="ev-poster-meta" style="margin-top:8px;color:#A5B4FC;">Claude statusLine standby</span>
            </div>
          </div>
          <div class="ev-poster">
            <div>
              <strong id="ev-ledger-title" class="ev-poster-title">P75 Ledger</strong>
              <span id="ev-ledger-meta" class="ev-poster-meta">0 runs · 0 logs</span>
            </div>
            <div id="ev-cal-grid" class="ev-cal-grid"></div>
          </div>
        </div>
      </section>
    </main>
  </div>
  <div id="ev-float-tip" class="ev-float-tip" role="tooltip"></div>
  <script id="ev-boot-json" type="application/json">${safeJson}</script>
  <script>${CLIENT_SCRIPT}</script>
</body>
</html>
`;
}
