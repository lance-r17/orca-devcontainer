// Self-contained v8.4 EduView Tactile Bento single-page read-only HTML dashboard for :6771.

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
  return `<svg class="vm-site-mark" width="28" height="32" viewBox="0 0 36 42" fill="none" aria-hidden="true">
    <g class="vm-slab-fan" style="--slab-fan-y: 2.8px;"><g class="vm-slab-breathe" style="--slab-delay:-1.94s;">
      <polygon points="4.50,29.4 18,35.00 31.50,29.4 31.50,30.70 18,36.30 4.50,30.70" fill="#ff6b35" fill-opacity="0.46"/>
      <polygon points="18,23.80 31.50,29.4 18,35.00 4.50,29.4" fill="#ff6b35" fill-opacity="0.26" stroke="#ff6b35" stroke-opacity="0.88" stroke-width="1.1"/>
    </g></g>
    <g class="vm-slab-fan" style="--slab-fan-y: 1.4px;"><g class="vm-slab-breathe" style="--slab-delay:-1.58s;">
      <polygon points="4.50,25.2 18,30.80 31.50,25.2 31.50,26.50 18,32.10 4.50,26.50" fill="#c86382" fill-opacity="0.46"/>
      <polygon points="18,19.60 31.50,25.2 18,30.80 4.50,25.2" fill="#c86382" fill-opacity="0.26" stroke="#c86382" stroke-opacity="0.88" stroke-width="1.1"/>
    </g></g>
    <g class="vm-slab-fan" style="--slab-fan-y: 0px;"><g class="vm-slab-breathe" style="--slab-delay:-1.22s;">
      <polygon points="4.50,21 18,26.60 31.50,21 31.50,22.30 18,27.90 4.50,22.30" fill="#6366f1" fill-opacity="0.46"/>
      <polygon points="18,15.40 31.50,21 18,26.60 4.50,21" fill="#6366f1" fill-opacity="0.26" stroke="#6366f1" stroke-opacity="0.88" stroke-width="1.1"/>
    </g></g>
    <g class="vm-slab-fan" style="--slab-fan-y: -1.4px;"><g class="vm-slab-breathe" style="--slab-delay:-0.86s;">
      <polygon points="4.50,16.8 18,22.40 31.50,16.8 31.50,18.10 18,23.70 4.50,18.10" fill="#4f8ff7" fill-opacity="0.46"/>
      <polygon points="18,11.20 31.50,16.8 18,22.40 4.50,16.8" fill="#4f8ff7" fill-opacity="0.26" stroke="#4f8ff7" stroke-opacity="0.88" stroke-width="1.1"/>
    </g></g>
    <g class="vm-slab-fan" style="--slab-fan-y: -2.8px;"><g class="vm-slab-breathe" style="--slab-delay:-0.50s;">
      <polygon points="4.50,12.6 18,18.20 31.50,12.6 31.50,13.90 18,19.50 4.50,13.90" fill="#38bdf8" fill-opacity="0.46"/>
      <polygon points="18,7.00 31.50,12.6 18,18.20 4.50,12.6" fill="#38bdf8" fill-opacity="0.34" stroke="#ffffff" stroke-opacity="0.94" stroke-width="1.25"/>
      <polyline points="5.10,13.90 18,19.50 30.90,13.90" fill="none" stroke="#38bdf8" stroke-opacity="0.95" stroke-width="0.95" stroke-linecap="round"/>
    </g></g>
  </svg>`;
}

const CSS_TEXT = `
body {
  margin: 0;
  padding: 0;
  background: #232429;
  color: #232429;
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.ev-shell, .ev-shell * { box-sizing: border-box; }
button:focus-visible { outline: 2px solid #7C82EB; outline-offset: 2px; }

.ev-shell {
  background: #232429;
  border-radius: 22px;
  padding: 0 8px 8px;
  max-width: 1440px;
  margin: 0 auto;
}

/* Viewport-safe JS Floating Tooltip */
.ev-float-tip {
  position: fixed;
  z-index: 9999;
  background: #14151B;
  color: #F8FAFC;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.45;
  padding: 8px 12px;
  border-radius: 10px;
  max-width: 260px;
  pointer-events: none;
  opacity: 0;
  transform: translateY(3px);
  transition: opacity 130ms ease, transform 130ms ease;
  box-shadow: 0 14px 30px rgba(0, 0, 0, 0.36);
}
.ev-float-tip.show { opacity: 1; transform: translateY(0); }

/* BrandMark 1:1 Animation -- bare transparent on #232429 */
.vm-site-mark { flex-shrink: 0; display: block; overflow: visible; }
.vm-slab-fan { transform: translateY(0px); transition: transform 280ms cubic-bezier(0.22,1,0.36,1), filter 280ms ease; }
.vm-slab-breathe { animation: vm-slab-breathe 4.5s ease-in-out var(--slab-delay, 0s) infinite; }
@keyframes vm-slab-breathe {
  0%, 100% { transform: translateY(0px); opacity: 0.82; }
  50% { transform: translateY(-2.8px); opacity: 1; }
}
.ev-brand:hover .vm-slab-fan { transform: translateY(var(--slab-fan-y, 0px)); filter: brightness(1.12); }

/* Single-Row Responsive Header Bar */
.ev-header {
  display: flex;
  flex-wrap: nowrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  color: #FFFFFF;
}
.ev-brand {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  cursor: pointer;
  background: transparent;
  border: 0;
  padding: 0;
  color: #FFFFFF;
  min-width: 0;
  white-space: nowrap;
  flex: 0 1 auto;
}
.ev-wordmark {
  font-size: 0.9rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #FFFFFF;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Desktop Recessed Top Pill Nav with Continuous Load-Level Bars */
.ev-nav-dock {
  background: #17181C;
  border-radius: 999px;
  padding: 4px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.ev-nav-item {
  border: 0;
  background: transparent;
  color: #8B90A0;
  height: 34px;
  min-width: 34px;
  padding: 0 9px;
  border-radius: 999px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 500;
  transition: 160ms ease;
  white-space: nowrap;
}
.ev-nav-item:hover { color: #FFFFFF; }
.ev-nav-item.active {
  background: #0D0E12;
  color: #FFFFFF;
  padding: 0 15px;
  box-shadow: 0 2px 10px rgba(0,0,0,0.4);
}
.ev-nav-item .ev-nav-ico { color: #8D92A4; display: inline-flex; }
.ev-nav-item.active .ev-nav-ico { color: #9096FA; }
.ev-nav-item span.ev-nav-lbl { display: none; }
.ev-nav-item.active span.ev-nav-lbl { display: inline; }

/* Mobile Compact Tier Trigger Pill + Floating Popover */
.ev-tier-mobile {
  display: none;
  position: relative;
  flex-shrink: 0;
}
.ev-tier-pill-btn {
  height: 32px;
  padding: 0 10px;
  border-radius: 999px;
  background: #15161B;
  border: 1px solid rgba(255,255,255,0.1);
  color: #FFFFFF;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 150ms ease, border-color 150ms ease;
}
.ev-tier-pill-btn:hover,
.ev-tier-pill-btn.open {
  background: #0D0E12;
  border-color: rgba(124,130,235,0.55);
}
.ev-tier-pill-ico { color: #9096FA; display: inline-flex; align-items: center; }
.ev-tier-chev { color: #A6AAB8; display: inline-flex; align-items: center; transition: transform 160ms ease; }
.ev-tier-pill-btn.open .ev-tier-chev { transform: rotate(180deg); color: #FFFFFF; }

.ev-tier-popover {
  position: absolute;
  top: calc(100% + 8px);
  left: 50%;
  width: 236px;
  max-width: calc(100vw - 16px);
  z-index: 120;
  background: #181920;
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 18px;
  padding: 6px;
  box-shadow: 0 20px 44px rgba(0,0,0,0.52);
  opacity: 0;
  pointer-events: none;
  transform: translateX(calc(-50% + var(--pop-shift, 0px))) translateY(-6px) scale(0.96);
  transition: opacity 160ms ease, transform 180ms cubic-bezier(0.22,1,0.36,1);
}
.ev-tier-popover.open {
  opacity: 1;
  pointer-events: auto;
  transform: translateX(calc(-50% + var(--pop-shift, 0px))) translateY(0) scale(1);
}
.ev-tier-pop-hd {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #8B90A0;
  padding: 6px 10px 4px;
  text-transform: uppercase;
}
.ev-tier-opt {
  width: 100%;
  border: 0;
  background: transparent;
  color: #E2E5EE;
  border-radius: 12px;
  padding: 8px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  text-align: left;
  transition: background 140ms ease;
}
.ev-tier-opt:hover { background: rgba(255,255,255,0.06); }
.ev-tier-opt.active { background: #252736; color: #FFFFFF; }
.ev-tier-opt-l { display: flex; align-items: center; gap: 9px; min-width: 0; }
.ev-tier-opt-ico {
  width: 28px;
  height: 28px;
  border-radius: 9px;
  background: rgba(255,255,255,0.06);
  color: #8D92A4;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.ev-tier-opt.active .ev-tier-opt-ico {
  background: rgba(124,130,235,0.22);
  color: #9096FA;
}
.ev-tier-opt-title { display: block; font-size: 12.5px; font-weight: 700; line-height: 1.2; }
.ev-tier-opt-sub { display: block; font-size: 10.5px; color: #8B90A0; margin-top: 2px; line-height: 1.25; }
.ev-tier-opt.active .ev-tier-opt-sub { color: #B8BCE0; }
.ev-tier-opt-check {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: #7C82EB;
  color: #FFFFFF;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.ev-tier-opt-burn {
  font-size: 10.5px;
  font-weight: 600;
  color: #8B90A0;
  background: rgba(255,255,255,0.06);
  padding: 3px 7px;
  border-radius: 999px;
  flex-shrink: 0;
}

.ev-head-r { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.ev-user-meta { text-align: right; line-height: 1.3; margin-right: 2px; }
.ev-user-meta strong { display: block; font-size: 12.5px; font-weight: 600; color: #FFFFFF; white-space: nowrap; }
.ev-user-meta span { font-size: 11px; color: #A6AAB8; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.ev-user-meta.is-err strong { color: #FFE4E0; }
.ev-user-meta.is-err span { color: #FCA5A5; }

.ev-lang-pill { background: #17181C; border-radius: 999px; padding: 3px; display: inline-flex; gap: 2px; flex-shrink: 0; }
.ev-lang-btn {
  border: 0; background: transparent; color: #8B90A0; font-size: 11px; font-weight: 600;
  padding: 5px 10px; border-radius: 999px; cursor: pointer; white-space: nowrap;
}
.ev-lang-btn.active { background: #7C82EB; color: #FFFFFF; }

.ev-act-btn {
  position: relative; width: 36px; height: 36px; border-radius: 50%; border: 0;
  background: #2D2F37; color: #E2E5EE; cursor: pointer; display: grid; place-items: center;
  transition: background 150ms ease, transform 150ms ease; flex-shrink: 0;
}
.ev-act-btn:hover { background: #3A3D48; }
.ev-act-btn.spinning svg { animation: ev-spin 550ms ease; }
@keyframes ev-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.ev-act-btn.drill-on { background: #FF6B57; color: #FFFFFF; }
.ev-drill-dot {
  position: absolute; top: 5px; right: 5px; width: 7px; height: 7px;
  border-radius: 50%; background: #F59E0B; border: 1.5px solid #2D2F37;
}
.ev-act-btn.drill-on .ev-drill-dot { display: none; }

.ev-signout-btn {
  height: 34px;
  padding: 0 11px;
  border-radius: 999px;
  background: #17181C;
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #E2E4EC;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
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

.ev-sync-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #34D399;
  flex-shrink: 0;
}
.ev-sync-dot.is-crit { background: #FF6B57; }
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
  font-size: 12px;
  font-weight: 700;
}
.ev-refresh-alert.is-visible { display: flex; }

@media (max-width: 900px) {
  .ev-user-meta { display: none; }
}

@media (max-width: 760px) {
  .ev-header { padding: 10px 10px; gap: 7px; }
  .ev-brand { flex: 1 1 auto; gap: 0.45rem; }
  .ev-brand .vm-site-mark { width: 24px; height: 28px; }
  .ev-wordmark { font-size: 0.78rem; letter-spacing: 0.04em; }
  .ev-nav-dock { display: none; }
  .ev-tier-mobile { display: inline-flex; }
  .ev-head-r { gap: 5px; }
  .ev-lang-pill { padding: 2px; }
  .ev-lang-btn { padding: 4px 7px; font-size: 10.5px; }
  .ev-act-btn { width: 32px; height: 32px; }
  .ev-drill-dot { top: 4px; right: 4px; }
  .ev-signout-btn { height: 32px; padding: 0 8px; font-size: 10.5px; }
}

@media (max-width: 400px) {
  .ev-header { padding: 9px 8px; gap: 5px; }
  .ev-brand { gap: 0.35rem; }
  .ev-brand .vm-site-mark { width: 22px; height: 26px; }
  .ev-wordmark { font-size: 0.72rem; letter-spacing: 0.03em; }
  .ev-tier-pill-btn { height: 30px; padding: 0 8px; font-size: 11px; gap: 4px; }
  .ev-lang-btn { padding: 4px 6px; font-size: 10px; }
  .ev-act-btn { width: 30px; height: 30px; }
  .ev-signout-btn { height: 30px; padding: 0 6px; font-size: 9.5px; letter-spacing: 0.02em; }
  .ev-header:has(#ev-signout-btn) .ev-head-r { gap: 4px; }
  .ev-header:has(#ev-signout-btn) .ev-lang-btn { padding: 4px 5px; }
}

/* Inner Canvas: columns aligned to start so natural card heights hold */
.ev-canvas {
  background: #FFFFFF;
  border-radius: 18px;
  padding: 18px;
  display: grid;
  grid-template-columns: 1.02fr 1.32fr 0.98fr;
  gap: 16px;
  min-width: 0;
  align-items: start;
}
@media (max-width: 960px) { .ev-canvas { grid-template-columns: 1fr; } }
.ev-col { display: flex; flex-direction: column; gap: 14px; min-width: 0; }

/* Left Periwinkle Hero + Bottom-Left Concave Notch */
.ev-violet-wrap { position: relative; }
.ev-violet-card {
  background: #7C82EB; border-radius: 24px; padding: 20px 20px 58px; color: #FFFFFF;
  position: relative; overflow: hidden; min-height: 168px; box-shadow: 5px 6px 0 #343642;
}
.ev-violet-card h2 {
  margin: 0; font-size: 18px; font-weight: 700; line-height: 1.25; letter-spacing: -0.015em;
  max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  position: relative; z-index: 2;
}
.ev-violet-card p {
  margin: 8px 0 0; font-size: 12px; line-height: 1.45;
  min-height: calc(12px * 1.45 * 3); max-height: calc(12px * 1.45 * 3);
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
  color: rgba(255,255,255,0.9); max-width: calc(100% - 76px);
  position: relative; z-index: 2;
}
.ev-violet-art { position: absolute; right: 4px; bottom: 8px; width: 118px; height: 118px; pointer-events: none; z-index: 1; }
.ev-notch-bl {
  position: absolute; left: 0; bottom: 0; z-index: 4; width: 60px; height: 54px;
  background: #FFFFFF; border-radius: 0 26px 0 0; display: grid; place-items: center; padding: 6px 6px 0 0;
}
.ev-notch-bl::before, .ev-notch-bl::after { content: ""; position: absolute; width: 18px; height: 18px; pointer-events: none; }
.ev-notch-bl::before { top: -18px; left: 0; background: radial-gradient(circle at 100% 0, transparent 18px, #FFFFFF 18.5px); }
.ev-notch-bl::after { bottom: 0; right: -18px; background: radial-gradient(circle at 100% 0, transparent 18px, #FFFFFF 18.5px); }
.ev-cta-dark {
  width: 42px; height: 42px; border-radius: 50%; border: 0;
  background: #232429; color: #FFFFFF; display: grid; place-items: center; cursor: pointer;
  transition: transform 150ms ease;
}
.ev-cta-dark:hover { transform: scale(1.06); }

/* Twin KPI Cards */
.ev-kpi-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.ev-kpi-box { position: relative; border-radius: 18px; padding: 24px 12px 14px; text-align: center; cursor: default; min-width: 0; }
.ev-kpi-box.peach { background: #F7F3F0; border: 1.5px solid #F2B284; }
.ev-kpi-box.lav { background: #F3F3FB; border: 1.5px solid #969BF2; }
.ev-kpi-ear {
  position: absolute; top: -1px; left: -1px; width: 34px; height: 30px;
  border-radius: 17px 0 14px 0; display: grid; place-items: center; color: #232429;
}
.ev-kpi-box.peach .ev-kpi-ear { background: #F49D60; }
.ev-kpi-box.lav .ev-kpi-ear { background: #8E94F2; color: #FFFFFF; }
.ev-kpi-lbl { font-size: 11.5px; color: #7C8191; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-kpi-val { font-size: 28px; font-weight: 750; color: #232429; margin-top: 2px; letter-spacing: -0.02em; white-space: nowrap; }

/* 2x2 or 1x4 Equal-Width Role Grid */
.ev-role-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 960px) {
  .ev-role-row { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@media (max-width: 540px) {
  .ev-role-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.ev-role-pill {
  width: 100%; border: 0; background: #F6F6F8; border-radius: 999px;
  padding: 7px 10px 7px 7px; display: inline-flex; align-items: center; gap: 8px;
  font-size: 12px; font-weight: 600; color: #232429; cursor: pointer; transition: 150ms ease;
  justify-content: flex-start; min-width: 0; white-space: nowrap;
}
.ev-role-pill span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ev-role-pill.active {
  background: #FFFFFF; box-shadow: 0 6px 18px rgba(35,36,41,0.11), inset 0 0 0 1.5px #7C82EB;
}
.ev-role-badge {
  width: 24px; height: 24px; border-radius: 8px; display: grid; place-items: center; flex-shrink: 0;
}

/* Dark Verdict Card with Intrinsic Natural Height */
.ev-dark-wrap { position: relative; display: block; }
.ev-dark-card {
  background: #232429; color: #FFFFFF; border-radius: 24px; padding: 18px 20px 22px;
  position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 12px;
}
.ev-dark-top { display: flex; justify-content: space-between; align-items: center; position: relative; z-index: 2; }
.ev-dark-arc {
  width: 34px; height: 34px; border-radius: 50%; background: rgba(252,160,90,0.15);
  color: #FCA05A; display: grid; place-items: center; cursor: default;
}
.ev-dark-copy-btn {
  width: 32px; height: 32px; border-radius: 50%; border: 0; background: #363842; color: #E2E5EE;
  display: grid; place-items: center; cursor: pointer; transition: background 150ms ease;
}
.ev-dark-copy-btn:hover { background: #484B59; }
.ev-dark-copy-btn.copied { background: #22C55E; color: #FFFFFF; }
.ev-dark-eyebrow {
  font-size: 10.5px; letter-spacing: 0.08em; color: #9095A6; text-transform: uppercase;
  font-weight: 600; position: relative; z-index: 2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ev-dark-title {
  font-size: 16.5px; font-weight: 700; line-height: 1.25; margin: 4px 0 6px; position: relative; z-index: 2;
  max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ev-dark-desc {
  font-size: 12px; color: #B4B8C6; line-height: 1.5;
  min-height: calc(12px * 1.5 * 2); max-height: calc(12px * 1.5 * 2);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  position: relative; z-index: 2; max-width: 86%;
}
.ev-avatars { display: flex; align-items: center; margin-top: 2px; position: relative; z-index: 2; min-height: 24px; padding-right: 52px; }
.ev-chain-medallion {
  width: 24px; height: 24px; border-radius: 50%; background: #FFFFFF; border: 2px solid #232429;
  margin-left: -5px; display: grid; place-items: center; box-shadow: 0 2px 6px rgba(0,0,0,0.3); flex-shrink: 0;
}
.ev-chain-medallion:first-child { margin-left: 0; }

.ev-notch-br {
  position: absolute; right: 0; bottom: 0; z-index: 4; width: 60px; height: 54px;
  background: #FFFFFF; border-radius: 26px 0 0 0; display: grid; place-items: center; padding: 6px 0 0 6px;
}
.ev-notch-br::before, .ev-notch-br::after { content: ""; position: absolute; width: 18px; height: 18px; pointer-events: none; }
.ev-notch-br::before { top: -18px; right: 0; background: radial-gradient(circle at 0 0, transparent 18px, #FFFFFF 18.5px); }
.ev-notch-br::after { bottom: 0; left: -18px; background: radial-gradient(circle at 0 0, transparent 18px, #FFFFFF 18.5px); }
.ev-cta-white-ring {
  width: 42px; height: 42px; border-radius: 50%; background: #FFFFFF;
  border: 1.5px solid #F49D60; color: #232429; display: grid; place-items: center; cursor: pointer;
  transition: transform 150ms ease, background 150ms ease;
}
.ev-cta-white-ring:hover:not(:disabled) { transform: scale(1.06); background: #FFF7F0; }
.ev-cta-white-ring:disabled { opacity: 0.45; cursor: default; }

/* Center Soft-Grey Island */
.ev-center-island {
  background: #F6F6F8; border-radius: 24px; padding: 18px; display: flex; flex-direction: column; gap: 11px; min-width: 0;
}
.ev-island-hd { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-width: 0; }
.ev-island-hd h2 {
  margin: 0; font-size: 21px; font-weight: 750; letter-spacing: -0.02em; color: #232429;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
}
.ev-drop-pill {
  border: 0; background: #FFFFFF; border-radius: 999px; padding: 6px 12px;
  font-size: 11.5px; font-weight: 600; color: #4A4F5E; display: inline-flex; align-items: center; gap: 6px;
  cursor: pointer; transition: box-shadow 150ms ease; flex-shrink: 0; white-space: nowrap;
}
.ev-drop-pill:hover { box-shadow: 0 3px 10px rgba(35,36,41,0.08); }

/* Tangerine Hero Card */
.ev-orange-card {
  background: #FCA05A; border-radius: 24px; padding: 16px; color: #2B1B10; position: relative; overflow: hidden;
}
.ev-orange-top { display: flex; justify-content: space-between; align-items: center; position: relative; z-index: 2; }
.ev-orange-ico { width: 34px; height: 34px; border-radius: 50%; background: #232429; color: #FFFFFF; display: grid; place-items: center; cursor: default; }
.ev-orange-sw { background: #FDB67E; border-radius: 999px; padding: 3px; display: inline-flex; gap: 2px; }
.ev-sw-btn {
  border: 0; background: transparent; color: #593418; font-size: 11px; font-weight: 650;
  padding: 5px 11px; border-radius: 999px; cursor: pointer; white-space: nowrap;
}
.ev-sw-btn.active { background: #232429; color: #FFFFFF; }

.ev-orange-big {
  display: flex; align-items: baseline; flex-wrap: nowrap; gap: 18px;
  margin: 11px 0 8px; position: relative; z-index: 2; white-space: nowrap; overflow: hidden;
}
.ev-orange-big strong { font-size: 27px; font-weight: 750; color: #23160C; letter-spacing: -0.03em; }
.ev-orange-big span { font-size: 14px; font-weight: 500; color: rgba(35,22,12,0.75); margin-left: 4px; }

.ev-cap-grid {
  --cap-sz: 30px;
  --bed-h: 92px;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  position: relative;
  z-index: 2;
  align-items: end;
}
.ev-cap-cell {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  border-right: 1px solid rgba(89,52,24,0.12); padding: 4px 3px 0; min-width: 0;
}
.ev-cap-cell:last-child { border-right: 0; }
.ev-cap-rail {
  width: var(--cap-sz); height: 104px;
  display: flex; flex-direction: column; justify-content: flex-end; align-items: center; position: relative;
}
.ev-cap-bed {
  position: absolute; bottom: 0; width: var(--cap-sz); height: var(--bed-h);
  border-radius: 999px; background: rgba(214, 118, 52, 0.42);
}
.ev-cap-pill {
  position: relative; width: var(--cap-sz); min-height: var(--cap-sz);
  height: calc(var(--cap-sz) + (var(--bed-h) - var(--cap-sz)) * var(--bar-frac, 0));
  border-radius: 999px; overflow: hidden; background-color: #8E542B;
  transition: height 420ms cubic-bezier(0.22, 1, 0.36, 1), background-color 240ms ease, opacity 240ms ease;
  will-change: height;
  display: flex; flex-direction: column; justify-content: flex-start; align-items: center;
}
.ev-cap-pill.is-win {
  background-image: repeating-linear-gradient(-45deg, #8E542B 0px, #8E542B 4px, #CFA079 4px, #CFA079 8px);
}
.ev-cap-pill.is-blk { background-color: #B84239; background-image: none; }
.ev-cap-pill.is-inactive { opacity: 0.62; background-image: none; }
.ev-cap-head {
  width: var(--cap-sz); height: var(--cap-sz); aspect-ratio: 1 / 1; flex-shrink: 0;
  border-radius: 50%; background: #543118;
  color: #FFFFFF; font-size: 11px; font-weight: 700; line-height: 1; letter-spacing: -0.02em;
  display: grid; place-items: center;
}
.ev-cap-foot {
  font-size: 10.5px; color: #543118; font-weight: 600; text-align: center;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
}

/* Ranked List */
.ev-rating-pill {
  background: #EAEBED; border-radius: 16px; padding: 10px 13px;
  display: flex; justify-content: space-between; align-items: center; gap: 10px; min-width: 0;
}
.ev-sort-circ {
  width: 32px; height: 32px; border-radius: 50%; background: #FFFFFF;
  color: #525866; display: grid; place-items: center; flex-shrink: 0;
}
.ev-rat-badge {
  font-size: 10.5px; font-weight: 750; color: #232429; background: #FFFFFF;
  padding: 3px 8px; border-radius: 999px; white-space: nowrap; flex-shrink: 0;
}
.ev-list-item {
  background: #FFFFFF; border-radius: 16px; padding: 10px 13px;
  display: flex; justify-content: space-between; align-items: center; gap: 10px; min-width: 0;
}
.ev-list-item.is-blocked { opacity: 0.72; }
.ev-list-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.ev-rank-tag {
  font-size: 10.5px; font-weight: 750; min-width: 24px; height: 20px; padding: 0 5px;
  border-radius: 999px; display: inline-grid; place-items: center; flex-shrink: 0;
}
.ev-rank-tag.r1 { background: #DCFCE7; color: #15803D; }
.ev-rank-tag.rok { background: #F1F2F6; color: #525866; }
.ev-rank-tag.rblk { background: #FEE2E2; color: #B91C1C; }
.ev-bare-logo { width: 22px; height: 22px; display: grid; place-items: center; flex-shrink: 0; background: transparent; }
.ev-list-info { min-width: 0; flex: 1; }
.ev-list-title { font-size: 13px; font-weight: 700; color: #232429; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-list-sub { font-size: 11px; color: #7C8191; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-list-right { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
.ev-status-chip { font-size: 10.5px; font-weight: 700; padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
.sc-win { background: #DCFCE7; color: #15803D; }
.sc-alt { background: #F3F4F6; color: #4B5563; }
.sc-blk { background: #FEE2E2; color: #B91C1C; display: inline-flex; align-items: center; gap: 4px; cursor: help; }
.ev-burn-est { font-size: 11.5px; font-weight: 600; color: #4A4F5E; white-space: nowrap; }

/* Right Column */
.ev-r-title h3 { margin: 0; font-size: 17.5px; font-weight: 700; line-height: 1.25; color: #232429; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-r-sub { display: flex; align-items: center; gap: 6px; margin-top: 4px; font-size: 11.5px; color: #6E7385; font-weight: 500; max-width: 100%; min-width: 0; }
.ev-r-sub span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }

.ev-cal-grid {
  display: flex; gap: 10px; overflow-x: auto; padding: 2px 2px 8px;
  scroll-snap-type: x proximity; scrollbar-width: thin;
  scrollbar-color: rgba(35,36,41,0.18) transparent;
}
.ev-cal-grid::-webkit-scrollbar { height: 5px; }
.ev-cal-grid::-webkit-scrollbar-thumb { background: rgba(35,36,41,0.18); border-radius: 999px; }
.ev-cal-grid::-webkit-scrollbar-track { background: transparent; }

.ev-cal-tile {
  flex: 0 0 122px; width: 122px; scroll-snap-align: start;
  background: #F6F6F8; border-radius: 18px; padding: 11px 12px;
  display: flex; flex-direction: column; justify-content: space-between; gap: 9px;
  transition: background 150ms ease, transform 150ms ease, box-shadow 200ms ease;
}
.ev-cal-tile.is-dual { cursor: pointer; }
.ev-cal-tile.is-dual:hover { background: #EFEFF5; transform: translateY(-1px); }
.ev-cal-tile.is-focused { box-shadow: inset 0 0 0 2px #7C82EB; background: #EFEFFF; }
.ev-cal-tile.is-blk { background: #FFF2F1; box-shadow: inset 0 0 0 1px rgba(239, 90, 82, 0.35); }
.ev-cal-tile.is-blk .ev-cal-time,
.ev-cal-tile.is-blk .ev-cal-pct { color: #B84239; }
.ev-cal-tile.is-blk.is-focused { box-shadow: inset 0 0 0 2px #7C82EB; background: #FFF2F1; }

.ev-cal-head { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
.ev-win-seg { display: inline-flex; background: #E5E7EE; border-radius: 999px; padding: 2px; gap: 1px; }
.ev-win-seg-btn {
  border: 0; background: transparent; color: #6B7280; font-size: 10px; font-weight: 700;
  padding: 2px 6px; border-radius: 999px; cursor: pointer; line-height: 1.15;
}
.ev-win-seg-btn.active { background: #232429; color: #FFFFFF; }
.ev-win-single { font-size: 10px; font-weight: 700; color: #6B7280; background: #EAEBED; padding: 2px 7px; border-radius: 999px; }

.ev-cal-mid { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ev-cal-name { font-size: 11.5px; color: #646B7D; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-cal-time { font-size: 15px; color: #232429; font-weight: 750; letter-spacing: -0.02em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.ev-cal-meter { display: flex; flex-direction: column; gap: 5px; }
.ev-cal-meter-row { display: flex; justify-content: space-between; align-items: baseline; }
.ev-cal-pct { font-size: 13px; font-weight: 750; color: #232429; letter-spacing: -0.02em; white-space: nowrap; }
.ev-cal-unit { font-size: 10.5px; font-weight: 500; color: #8B90A0; white-space: nowrap; }
.ev-cal-track { height: 4px; width: 100%; border-radius: 999px; background: rgba(35, 36, 41, 0.09); overflow: hidden; }
.ev-cal-fill { height: 100%; border-radius: 999px; transition: width 320ms cubic-bezier(0.22, 1, 0.36, 1), background-color 240ms ease; }

/* Horizontal Stepped Curtain Chart with Real Toggle */
.ev-perf-card { background: #F6F6F8; border-radius: 22px; padding: 15px; }
.ev-perf-hd { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 8px; min-width: 0; }
.ev-perf-hd h4 { margin: 0; font-size: 14px; font-weight: 700; color: #232429; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-perf-toggle {
  border: 0; background: #FFFFFF; color: #4A4F5E; border-radius: 999px;
  padding: 4px 9px; font-size: 11px; font-weight: 600; cursor: pointer;
  display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; white-space: nowrap;
}
.ev-perf-toggle:hover { background: #EAEBED; }
.ev-perf-bars { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; height: 84px; }
.ev-curtain { position: relative; display: flex; flex-direction: column; align-items: center; }
.ev-step-cap { width: 100%; height: 14px; border-radius: 999px; transition: margin-top 360ms cubic-bezier(0.22, 1, 0.36, 1), background-color 240ms ease; }
.ev-step-veil {
  width: 88%; flex: 1;
  border-left: 1px dashed rgba(35,36,41,0.12);
  border-right: 1px dashed rgba(35,36,41,0.12);
}
.ev-perf-foot { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 8px; }
.ev-pf-item { display: flex; align-items: flex-start; gap: 5px; font-size: 11px; min-width: 0; }
.ev-pf-item > div { min-width: 0; flex: 1; }
.ev-pf-dot { width: 7px; height: 7px; border-radius: 50%; margin-top: 4px; flex-shrink: 0; }
.ev-pf-item strong { display: block; color: #232429; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-pf-item span { display: block; color: #8B90A0; font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.ev-shield-banner {
  background: #7C82EB; color: #FFFFFF; border-radius: 22px; padding: 14px;
  display: flex; align-items: center; gap: 12px; cursor: default; min-width: 0;
}
.ev-shield-icon-box {
  width: 40px; height: 40px; border-radius: 12px; background: rgba(255,255,255,0.2);
  display: grid; place-items: center; flex-shrink: 0;
}
.ev-shield-copy { min-width: 0; flex: 1; }
.ev-shield-banner strong { display: block; font-size: 13px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-shield-banner span { display: block; font-size: 11px; opacity: 0.9; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.ev-mini-posters { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.ev-poster {
  border-radius: 18px; padding: 12px; min-height: 88px;
  display: flex; flex-direction: column; justify-content: space-between; cursor: default; min-width: 0;
}
.ev-poster.sand { background: #F4E1C8; color: #2C2115; }
.ev-poster.sky { background: #3B95EC; color: #FFFFFF; }
.ev-poster-top { display: flex; justify-content: space-between; align-items: center; }
.ev-poster > div:last-child { min-width: 0; }
.ev-poster strong { display: block; font-size: 12px; font-weight: 800; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-poster > div:last-child span { display: block; font-size: 10.5px; opacity: 0.85; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-poster span { font-size: 10.5px; opacity: 0.85; }

/* Mobile Canvas Polish (<= 640px and <= 440px) */
@media (max-width: 640px) {
  .ev-shell { border-radius: 18px; padding: 0 5px 5px; }
  .ev-canvas { border-radius: 14px; padding: 12px; gap: 12px; }
  .ev-center-island { padding: 13px; border-radius: 20px; }
  .ev-island-hd h2 { font-size: 18px; }
  .ev-avatars { padding-right: 58px; }
}

@media (max-width: 440px) {
  .ev-violet-card { padding: 16px 16px 54px; min-height: 152px; }
  .ev-violet-card h2 { font-size: 16.5px; max-width: 100%; }
  .ev-violet-card p { font-size: 11.5px; min-height: calc(11.5px * 1.45 * 3); max-height: calc(11.5px * 1.45 * 3); max-width: calc(100% - 62px); }
  .ev-violet-art { width: 94px; height: 94px; right: 2px; bottom: 6px; }
  .ev-kpi-val { font-size: 24px; }
  .ev-cap-grid { --cap-sz: 24px; --bed-h: 84px; }
  .ev-cap-head { font-size: 9px; }
  .ev-cap-foot { font-size: 9px; }
  .ev-orange-big { gap: 12px; }
  .ev-orange-big strong { font-size: 23px; }
  .ev-list-item { padding: 9px 10px; gap: 8px; }
  .ev-list-right { flex-direction: column-reverse; align-items: flex-end; gap: 3px; }
}

@media (prefers-reduced-motion: reduce) {
  .vm-slab-breathe,
  .ev-brand:hover .vm-slab-breathe {
    animation: none !important;
    transition: none !important;
    transform: none !important;
    opacity: 0.92 !important;
  }
  .vm-slab-fan, .ev-cap-pill, .ev-cal-fill, .ev-step-cap { transition: none !important; }
  .ev-act-btn.spinning svg { animation: none !important; }
}
`;

const CLIENT_SCRIPT = String.raw`
(function () {
  var BOOT = JSON.parse(document.getElementById("ev-boot-json").textContent);

  function logoSvg(providerId, sz) {
    if (providerId === "gemini" || providerId === "antigravity:gemini") {
      var gemD = "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z";
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path d="' + gemD + '" fill="#3186FF"/>' +
        '<path d="' + gemD + '" fill="url(#ev-g-gem-0)"/>' +
        '<path d="' + gemD + '" fill="url(#ev-g-gem-1)"/>' +
        '<path d="' + gemD + '" fill="url(#ev-g-gem-2)"/>' +
      "</svg>";
    }
    if (providerId === "claude" || providerId === "antigravity:claude_gpt" || providerId === "claude:default") {
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/>' +
      "</svg>";
    }
    if (providerId === "codex" || providerId === "codex:default") {
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path fill="#17181C" fill-rule="evenodd" d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/>' +
      "</svg>";
    }
    if (providerId === "kimi" || providerId === "kimi:default") {
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path fill="#1783FF" d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z"/>' +
        '<path fill="#17181C" d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"/>' +
      "</svg>";
    }
    if (providerId === "copilot" || providerId === "copilot:premium") {
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
        '<path fill="#24292F" d="M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z"/>' +
        '<path fill="#24292F" d="M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z"/>' +
      "</svg>";
    }
    if (providerId === "openrouter" || providerId === "openrouter:api") {
      return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path fill="#6366F1" d="M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z"/>' +
      "</svg>";
    }
    return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path fill="#4D6BFE" d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"/>' +
    "</svg>";
  }

  function tierLoadSvg(level, size) {
    var sz = size || 16;
    var bars = [
      { x: 2.5, y: 12.5, h: 5 },
      { x: 6.7, y: 9.5, h: 8 },
      { x: 10.9, y: 6.5, h: 11 },
      { x: 15.1, y: 3.5, h: 14 }
    ];
    return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 20 20" fill="none" aria-hidden="true">' + bars.map(function (b, i) {
      return '<rect x="' + b.x + '" y="' + b.y + '" width="2.8" height="' + b.h + '" rx="1.4" fill="currentColor" opacity="' + (i < level ? "1" : "0.24") + '"/>';
    }).join("") + "</svg>";
  }

  var SVG = {
    activity: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    chevronDown: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    refresh: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
    flame: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
    brain: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2Z"/></svg>',
    copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    arrowRight: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>',
    battery: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="18" height="10" rx="2"/><line x1="22" y1="11" x2="22" y2="13"/><line x1="6" y1="10" x2="6" y2="14"/><line x1="10" y1="10" x2="10" y2="14"/></svg>',
    shieldCheck: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>',
    code: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    compass: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    fileCheck: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="9 15 11 17 15 13"/></svg>',
    bolt: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    barChart: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    rankSort: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="15" y2="6"/><line x1="3" y1="12" x2="12" y2="12"/><line x1="3" y1="18" x2="9" y2="18"/><polyline points="17 14 20 17 23 14"/><line x1="20" y1="7" x2="20" y2="17"/></svg>',
    lock: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    filter: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>',
    toggleSwitch: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="5" width="22" height="14" rx="7"/><circle cx="16" cy="12" r="3"/></svg>',
    swap: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
    shield: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>',
    plug: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
    database: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>'
  };

  var I18N = {
    zh: {
      brandTip: "点击复原基线状态：清除模拟派发扣减并显示全部模型池",
      sizes: { S: "S 轻量", M: "M 中等", L: "L 大型", XL: "XL 超大" },
      sizesCompact: { S: "S 轻量", M: "M 中等", L: "L 大型", XL: "XL 超大" },
      sizePopHd: "选择任务体量档位",
      sizeMenuSub: {
        S: "单次提问或简单查询",
        M: "1-3 个文件改动或单轮调研",
        L: "跨模块开发与测试验证",
        XL: "多 Agent 协同与 PR 审查"
      },
      sizeBurnTag: { S: "~2%", M: "~8%", L: "~20%", XL: "~40%" },
      sizeTips: {
        S: "S 轻量（Small）：单次提问或简单查询，预计消耗约 2%",
        M: "M 中等（Medium）：1-3 个文件改动或单轮调研，预计消耗约 8%",
        L: "L 大型（Large）：跨模块开发与测试验证，预计消耗约 20%",
        XL: "XL 超大（X-Large）：多 Agent 协同与 PR 多轮审查，预计消耗约 40%"
      },
      roles: { coding: "编码", reasoning: "推理", audit: "审计", fast: "极速" },
      roleTips: {
        coding: "代码工程模式：加权考量代码生成与多文件编辑稳定性",
        reasoning: "架构推理模式：优先分配长推理链、深度规划能力强的模型池",
        audit: "审计审查模式：优先调度严谨度高、擅长逐行核查的模型池",
        fast: "极速响应模式：优先分配高余量、低延迟的轻量交互池"
      },
      syncNormal: "Quota Broker · 实时",
      syncDone: "刚刚已同步并复原基线",
      syncDrill: "压力演练模式（模拟低余量）",
      syncSim: function (n) { return "已模拟派发 " + n + " 次（点刷新复原）"; },
      topSafe: function (n, tot) { return "安全可用: " + n + "/" + tot + " 池"; },
      refreshTip: "立即刷新并复位：跳过 60 秒缓存重采实时配额，同时清除模拟扣减",
      drillTip: "低余量压力演练：点击模拟各模型余量耗尽时的安全垫拦截与按量兜底",
      heroTitle: "防浪费配额焦点",
      heroDesc: function (name, win, rem, rst) { return name + "（" + win + "）剩 " + rem + "% · " + rst + "后重置，优先消化。"; },
      heroNoData: "暂无活跃配额池数据，等待实时采集。",
      heroBtnTip: "点击定位并切换到该临期模型池的重置卡片",
      kpi5h: "峰值余量",
      kpi5hTip: function (lbl) { return "当前容器内 5 小时滚动窗口的最大可用配额比例（" + lbl + "）"; },
      kpiSafe: "可用模型池",
      kpiSafeTip: function (modeTxt) { return "通过本次任务安全垫门槛的模型池数量（" + modeTxt + "）"; },
      vEye: "事前路由判决",
      proceedAction: "PROCEED",
      downgradeAction: "DOWNGRADE",
      overflowAction: "OVERFLOW API",
      deferAction: "DEFER",
      brainTip: "LLM 事前路由决策核心：结合任务体量、能力权重与临期防浪费算分",
      copyTip: "复制推荐 CLI 启动命令",
      copiedTip: "已复制推荐命令",
      simBtnTip: "点击模拟派发 1 次当前任务，实时预览扣减后的配额变化",
      chainTip: "安全可用备选接力顺位（#1 首选 -> 备选池）",
      vPick: "主选：",
      vOver: "溢出：",
      vDefer: "安全暂停 · Wait",
      vDesc: function (est5, effort, score) { return "Score " + score + " | 预计耗 -" + est5 + "% 5h | " + effort; },
      vDeferDesc: function (rst) { return "当前全池均低于安全门槛，预计 " + rst + " 后恢复。"; },
      islandTitle: "配额能量总览",
      filterLabels: { all: "全部模型池", sub: "仅订阅配额", safe: "仅安全可用" },
      filterTip: "点击循环筛选列表范围：全部 / 仅订阅池 / 仅通过安全垫",
      orangeTip: "三段式柱状图：深咖圆顶标当前余量，斜纹柱代表本次路由首选推荐消耗的模型池",
      winLabels: { w5: "5小时", w7: "周/月" },
      unitPools: "个可用",
      unitPeak: "峰值",
      ratTitle: "Gate 1 + Gate 2 实时派发顺位",
      ratSub: "自上而下按「安全垫通过 -> 临期防浪费得分」排序，#1 为本次首选",
      badgePick: "首选派发",
      badgeAlt: "备选",
      badgeBlk: "安全垫拦截",
      estTxt: function (d) { return "预计耗 " + d + "%"; },
      blkTip: function (reason) { return "拦截原因：" + reason; },
      okTip: function (c) { return "紧迫度 " + c.waste_urgency.toFixed(2) + " · 匹配 " + c.capability_fit.toFixed(2) + " · 裕度 " + c.headroom_margin.toFixed(2); },
      rTitle: "各平台重置周期卡片",
      rSub: "点击卡片顶部 5h / 7d 可切换窗口 · 超出可横向滑动",
      idleTxt: "未开启计时",
      remUnit: "剩余",
      usedUnit: "已耗",
      calTipDual: function (name, win, rem, rst) { return name + "（" + win + " 窗口）：剩余 " + rem + "%，" + rst + " 后重置 · 点击切换 5h / 7d"; },
      calTipSingle: function (name, win, rem, rst) { return name + "（" + win + " 窗口）：剩余 " + rem + "%，" + rst + " 后重置"; },
      perfTitleRem: "各周期剩余配额对比",
      perfTitleUsed: "各周期已消耗占比",
      perfModeBtnRem: "看已耗",
      perfModeBtnUsed: "看余量",
      perfModeTip: "点击在「剩余百分比」与「当前窗口已消耗百分比」之间切换视图",
      perfWinNames: ["5h 滚动", "7d 周窗", "30d 预算"],
      shieldTitle: "Orca 自动续跑保护已激活",
      shieldDesc: "Gate 1 预检拦截 · 重置后 Orca 自动续跑 (+10m)",
      shieldTip: "Gate 1 门控提前避开中途断流；偶发撞线由 Orca 在重置后自动续跑（10m 宽限）。",
      mcpTitle: ":6771 HTTP MCP",
      claudePassive: "Claude statusLine passive",
      claudeStandby: "Claude statusLine standby",
      p1Tip: "4 tools · /mcp · 可通过 stdio 或 HTTP :6771/mcp 供容器内所有 Agent 调用",
      ledgerTitle: "P75 Ledger",
      ledgerMeta: function (runs, logs) { return runs + " runs · " + logs + " logs"; },
      p2Tip: "SQLite 校准账本：自动采集每次任务实际扣减，持续校准 S/M/L/XL 消耗先验",
      noData: "暂无数据",
      authRequired: "需要认证 (401)",
      authRequiredDetail: "实时刷新需要认证 (HTTP 401)，请使用有效 Bearer 令牌重新加载。",
      refreshForbidden: "刷新被拒 (403)",
      refreshFailed: "刷新失败",
      refreshFailedDetail: function (code) {
        return code ? ("实时刷新失败 (HTTP " + code + ")，当前展示上次快照。") : "实时刷新失败（网络错误），当前展示上次快照。";
      },
      signOut: "退出登录",
      signOutFailed: "退出失败",
      signOutFailedDetail: function (code) {
        return code ? ("退出登录失败 (HTTP " + code + ")，当前会话可能仍有效，请重试。") : "退出登录失败（网络错误），当前会话可能仍有效，请重试。";
      }
    },
    en: {
      brandTip: "Reset simulation: clear trial task deductions & show all pools",
      sizes: { S: "S · Small", M: "M · Medium", L: "L · Large", XL: "XL · X-Large" },
      sizesCompact: { S: "S · Small", M: "M · Med", L: "L · Large", XL: "XL · Max" },
      sizePopHd: "SELECT TASK TIER",
      sizeMenuSub: {
        S: "Quick lookup or check",
        M: "1-3 file edit or single pass",
        L: "Multi-module build & tests",
        XL: "Multi-agent PR & audit"
      },
      sizeBurnTag: { S: "~2%", M: "~8%", L: "~20%", XL: "~40%" },
      sizeTips: {
        S: "S Small: single lookup or quick check (~2% burn)",
        M: "M Medium: 1-3 file edit or single pass (~8% burn)",
        L: "L Large: multi-module build & tests (~20% burn)",
        XL: "XL X-Large: multi-agent PR & audit loop (~40% burn)"
      },
      roles: { coding: "Coding", reasoning: "Reasoning", audit: "Audit", fast: "Fast" },
      roleTips: {
        coding: "Coding profile: prioritizes code synthesis & multi-file edit accuracy",
        reasoning: "Reasoning profile: favors deep planning & long-chain logic models",
        audit: "Audit profile: favors strict verification & edge-case inspection",
        fast: "Fast profile: prioritizes low-latency, abundant-quota pools"
      },
      syncNormal: "Quota Broker · Live",
      syncDone: "Synced live baseline",
      syncDrill: "Stress Drill Active (Low Quota)",
      syncSim: function (n) { return "Simulated " + n + " dispatch(es) · click Refresh to reset"; },
      topSafe: function (n, tot) { return "Safe: " + n + "/" + tot + " Pools"; },
      refreshTip: "Refresh & reset: bypass 60s cache, query live CLIs, and clear simulated runs",
      drillTip: "Stress drill: toggle simulated exhaustion to inspect safety blocks & API overflow",
      heroTitle: "Burn Priority Focus",
      heroDesc: function (name, win, rem, rst) { return name + " (" + win + ") " + rem + "% left, resets in " + rst + ". Burn early."; },
      heroNoData: "No active quota pools reported yet.",
      heroBtnTip: "Focus & scroll to this expiring provider's reset card",
      kpi5h: "Peak Quota",
      kpi5hTip: function (lbl) { return "Highest remaining percentage across active 5h rolling pools (" + lbl + ")"; },
      kpiSafe: "Safe Pools",
      kpiSafeTip: function (modeTxt) { return "Number of pools passing Gate 1 safety headroom (" + modeTxt + ")"; },
      vEye: "PRE-FLIGHT VERDICT",
      proceedAction: "PROCEED",
      downgradeAction: "DOWNGRADE",
      overflowAction: "OVERFLOW API",
      deferAction: "DEFER",
      brainTip: "LLM Pre-Flight Routing Core: weighs task size, role capability & expiry urgency",
      copyTip: "Copy recommended CLI launch command",
      copiedTip: "Copied CLI command",
      simBtnTip: "Simulate 1 dispatch of the chosen model & deduct estimated burn live",
      chainTip: "Qualified dispatch chain (#1 primary -> backup pools)",
      vPick: "Primary: ",
      vOver: "Overflow: ",
      vDefer: "Hold · Auto-Defer",
      vDesc: function (est5, effort, score) { return "Score " + score + " | Est. -" + est5 + "% 5h | " + effort; },
      vDeferDesc: function (rst) { return "All pools below headroom gate. Next safe reset in " + rst + "."; },
      islandTitle: "Quota Energy",
      filterLabels: { all: "All Pools", sub: "Subscriptions", safe: "Safe Only" },
      filterTip: "Click to cycle pool list filter: All / Subscriptions / Safe Only",
      orangeTip: "3-zone bar chart: dark espresso cap shows remaining %, hatched bar marks top pick",
      winLabels: { w5: "5h", w7: "7d/30d" },
      unitPools: "safe",
      unitPeak: "peak",
      ratTitle: "Gate 1 + Gate 2 Priority Order",
      ratSub: "Sorted top-to-bottom: Safety Gate Passed -> Anti-Waste Score (#1 wins)",
      badgePick: "Top Pick",
      badgeAlt: "Backup",
      badgeBlk: "Gate Blocked",
      estTxt: function (d) { return "Est. -" + d + "%"; },
      blkTip: function (reason) { return "Blocked: " + reason; },
      okTip: function (c) { return "urgency " + c.waste_urgency.toFixed(2) + " | fit " + c.capability_fit.toFixed(2) + " | margin " + c.headroom_margin.toFixed(2); },
      rTitle: "Reset & Quota Cards",
      rSub: "Click 5h / 7d on any dual-window card to flip · Scroll horizontally",
      idleTxt: "Clock idle",
      remUnit: "left",
      usedUnit: "used",
      calTipDual: function (name, win, rem, rst) { return name + " (" + win + " window): " + rem + "% left, resets in " + rst + " · Click to toggle 5h / 7d"; },
      calTipSingle: function (name, win, rem, rst) { return name + " (" + win + " window): " + rem + "% left, resets in " + rst; },
      perfTitleRem: "Window remaining pace",
      perfTitleUsed: "Window consumed pace",
      perfModeBtnRem: "Show used",
      perfModeBtnUsed: "Show left",
      perfModeTip: "Toggle between remaining quota % and consumed quota % across time horizons",
      perfWinNames: ["5h Rolling", "7d Weekly", "30d Monthly"],
      shieldTitle: "Auto-continue keeps tasks alive",
      shieldDesc: "Gate 1 pre-flight + Orca reset auto-resume (+10m)",
      shieldTip: "Pre-flight Gate 1 blocks risky dispatches; Orca auto-continue resumes at reset (+10m grace).",
      mcpTitle: ":6771 HTTP MCP",
      claudePassive: "Claude statusLine passive",
      claudeStandby: "Claude statusLine standby",
      p1Tip: "4 tools · /mcp · Exposed via stdio & HTTP :6771/mcp for all container agents",
      ledgerTitle: "P75 Ledger",
      ledgerMeta: function (runs, logs) { return runs + " runs · " + logs + " logs"; },
      p2Tip: "SQLite calibration ledger learns real per-tier burn deltas after each run",
      noData: "No active data",
      authRequired: "Auth required (401)",
      authRequiredDetail: "Live refresh requires authentication (HTTP 401). Reload with a valid Bearer token.",
      refreshForbidden: "Refresh blocked (403)",
      refreshFailed: "Refresh failed",
      refreshFailedDetail: function (code) {
        return code ? ("Live refresh failed (HTTP " + code + "). Showing last known snapshot.") : "Live refresh failed (network error). Showing last known snapshot.";
      },
      signOut: "SIGN OUT",
      signOutFailed: "Sign out failed",
      signOutFailedDetail: function (code) {
        return code ? ("Sign out failed (HTTP " + code + "). Your session may still be active; retry sign out.") : "Sign out failed (network error). Your session may still be active; retry sign out.";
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
    "kimi:default": { caps: { coding: 0.9, reasoning: 0.91, audit: 0.92, design: 0.85, fast: 0.82 }, f7: true, api: false, model: "kimi-for-coding", degModel: "kimi-k2-turbo-preview", eff: "high", degEff: "low", degFactor: 0.55 },
    "deepseek:api": { caps: { coding: 0.82, reasoning: 0.85, audit: 0.78, design: 0.75, fast: 0.85 }, f7: false, api: true, model: "deepseek-reasoner", degModel: "deepseek-chat", eff: "medium", degEff: "low", degFactor: 0.6 },
    "openrouter:api": { caps: { coding: 0.84, reasoning: 0.86, audit: 0.84, design: 0.84, fast: 0.85 }, f7: false, api: true, model: "openrouter/auto", degModel: "openrouter/auto-fast", eff: "medium", degEff: "low", degFactor: 0.6 }
  };

  var CAP_SLOTS = [
    { key: "antigravity:gemini", label: "Gemini", logo: "gemini" },
    { key: "claude", label: "Claude", logo: "claude" },
    { key: "codex:default", label: "Codex", logo: "codex" },
    { key: "kimi:default", label: "Kimi", logo: "kimi" },
    { key: "copilot:premium", label: "Copilot", logo: "copilot" },
    { key: "deepseek:api", label: "DeepSeek", logo: "deepseek" }
  ];

  var appState = {
    server: BOOT,
    authEnabled: Boolean(BOOT.auth_enabled),
    lang: "en",
    size: (BOOT.active_size && PRIORS[BOOT.active_size]) ? BOOT.active_size : "M",
    role: (BOOT.active_role && (I18N.en.roles[BOOT.active_role] || BOOT.active_role === "design")) ? BOOT.active_role : "coding",
    energyWin: "w5",
    poolFilter: "all",
    perfMode: "rem",
    stressDrill: false,
    syncedFlash: false,
    copiedFlash: false,
    focusCard: null,
    focusTimer: 0,
    simBurns: {},
    resetCardWin: {},
    popoverOpen: false,
    refreshing: false,
    refreshError: null,
    signOutError: null
  };

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function logoKeyForPool(poolId) {
    if (poolId === "antigravity:gemini") return "gemini";
    if (poolId === "antigravity:claude_gpt" || poolId === "claude:default") return "claude";
    if (poolId === "codex:default") return "codex";
    if (poolId === "kimi:default") return "kimi";
    if (poolId === "copilot:premium") return "copilot";
    if (poolId === "openrouter:api") return "openrouter";
    return "deepseek";
  }

  function shortNameForPool(p) {
    if (!p) return "--";
    if (p.pool_id === "antigravity:gemini") return "Gemini";
    if (p.pool_id === "antigravity:claude_gpt") return "Claude/GPT";
    if (p.pool_id === "claude:default") return "Claude";
    if (p.pool_id === "codex:default") return "Codex";
    if (p.pool_id === "kimi:default") return "Kimi";
    if (p.pool_id === "copilot:premium") return "Copilot";
    if (p.pool_id === "deepseek:api") return "DeepSeek";
    if (p.pool_id === "openrouter:api") return "OpenRouter";
    return p.pool_label || p.provider || p.pool_id;
  }

  function reducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function animateNum(el, targetVal, suffix) {
    if (!el) return;
    var sfx = suffix || "";
    var end = Math.round(targetVal);
    if (el._rafId) {
      cancelAnimationFrame(el._rafId);
      el._rafId = 0;
    }
    var hasPrev = typeof el._numVal === "number";
    var start = hasPrev ? el._numVal : end;
    if (!hasPrev || start === end || reducedMotion()) {
      el._numVal = end;
      el.textContent = String(end) + sfx;
      return;
    }
    var t0 = performance.now();
    var duration = 360;
    function step(now) {
      var t = Math.min(1, (now - t0) / duration);
      var eased = 1 - Math.pow(1 - t, 3);
      var cur = Math.round(start + (end - start) * eased);
      el._numVal = cur;
      el.textContent = String(cur) + sfx;
      if (t < 1) {
        el._rafId = requestAnimationFrame(step);
      } else {
        el._numVal = end;
        el.textContent = String(end) + sfx;
        el._rafId = 0;
      }
    }
    el._rafId = requestAnimationFrame(step);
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
        "kimi:default": { w5: 8, w7: 14, reset5: nowMs + 54 * 60000, reset7: nowMs + 40 * 3600000 },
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
        } else if (existing && existing.raw_status === "ok" && !isPoolLatched(existing)) {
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
    if (isPoolLatched(pool)) {
      return { passed: false, status: "quota_latched", req: req, reasons: [formatLatchReasonClient(pool.exhaustion_latch)] };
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

  function isPoolLatched(pool) {
    return Boolean(pool && pool.exhaustion_latch && pool.exhaustion_latch.active);
  }

  function formatLatchReasonClient(latch) {
    var code = latch && latch.reason_code;
    var wk = latch && latch.window_kind;
    if (code === "monthly_quota_exhausted") return "monthly quota exhausted (latched)";
    if (code === "weekly_quota_exhausted") return "weekly quota exhausted (latched)";
    if (code === "window_5h_exhausted") return "5h quota exhausted (latched)";
    if (code === "insufficient_quota") return "insufficient quota (latched)";
    if (wk === "w7") return "weekly quota exhausted (latched)";
    if (wk === "w5") return "5h quota exhausted (latched)";
    return "monthly quota exhausted (latched)";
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
      if (isPoolLatched(pk)) {
        var el = pk.exhaustion_latch;
        var lRst = el.max_effective_reset_at_ms || el.effective_reset_at_ms || el.reset_at_ms;
        if (typeof lRst === "number" && lRst > nowMs) {
          if (soonestResetMs === null || lRst < soonestResetMs) soonestResetMs = lRst;
        }
        continue;
      }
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
      var ds = byId["deepseek:api"];
      if (ds && ds.raw_status === "ok") return ds;
      var or = byId["openrouter:api"];
      if (or && or.raw_status === "ok") return or;
      return ds || or || null;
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

  function mountStaticChrome() {
    var tierLevels = { S: 1, M: 2, L: 3, XL: 4 };
    var sizeKeys = ["S", "M", "L", "XL"];
    var dock = document.getElementById("ev-size-dock");
    if (dock && dock.children.length === 0) {
      sizeKeys.forEach(function (k) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ev-nav-item";
        btn.setAttribute("data-s", k);
        btn.setAttribute("data-tip-pos", "bottom-center");
        btn.innerHTML = '<span class="ev-nav-ico">' + tierLoadSvg(tierLevels[k], 16) + '</span><span class="ev-nav-lbl"></span>';
        dock.appendChild(btn);
      });
    }

    var pillBtn = document.getElementById("ev-tier-pill-btn");
    if (pillBtn && pillBtn.children.length === 0) {
      pillBtn.innerHTML = '<span class="ev-tier-pill-ico"></span><span class="ev-tier-pill-txt"></span><span class="ev-tier-chev">' + SVG.chevronDown + "</span>";
    }

    var pop = document.getElementById("ev-tier-popover");
    if (pop && pop.children.length === 0) {
      var hd = document.createElement("div");
      hd.className = "ev-tier-pop-hd";
      pop.appendChild(hd);
      sizeKeys.forEach(function (k) {
        var opt = document.createElement("button");
        opt.type = "button";
        opt.className = "ev-tier-opt";
        opt.setAttribute("role", "option");
        opt.setAttribute("data-s", k);
        opt.innerHTML = '<div class="ev-tier-opt-l"><span class="ev-tier-opt-ico">' + tierLoadSvg(tierLevels[k], 15) + '</span><div><span class="ev-tier-opt-title"></span><span class="ev-tier-opt-sub"></span></div></div><span class="ev-tier-opt-tail"></span>';
        pop.appendChild(opt);
      });
    }

    var topMeta = document.getElementById("ev-top-meta");
    if (topMeta && topMeta.children.length === 0) {
      topMeta.innerHTML = SVG.activity + "<span></span>";
    }

    var rbtn = document.getElementById("ev-refresh-btn");
    if (rbtn && rbtn.children.length === 0) {
      rbtn.innerHTML = SVG.refresh;
      rbtn.setAttribute("data-tip-pos", "bottom-right");
    }

    var sbtn = document.getElementById("ev-stress-btn");
    if (sbtn && sbtn.children.length === 0) {
      sbtn.innerHTML = SVG.flame + '<span class="ev-drill-dot"></span>';
      sbtn.setAttribute("data-tip-pos", "bottom-right");
    }

    var jumpBtn = document.getElementById("ev-jump-reset-btn");
    if (jumpBtn && jumpBtn.children.length === 0) jumpBtn.innerHTML = SVG.arrowRight;

    var ear5 = document.getElementById("ev-ear-5h");
    if (ear5 && ear5.children.length === 0) ear5.innerHTML = SVG.battery;
    var earSafe = document.getElementById("ev-ear-safe");
    if (earSafe && earSafe.children.length === 0) earSafe.innerHTML = SVG.shieldCheck;

    var roleRow = document.getElementById("ev-role-row");
    if (roleRow && roleRow.children.length === 0) {
      var roleDefs = [
        { k: "coding", bg: "#FFE4D1", fg: "#C25E1A", i: SVG.code },
        { k: "reasoning", bg: "#EBE9FE", fg: "#5B21B6", i: SVG.compass },
        { k: "audit", bg: "#E0F2FE", fg: "#0369A1", i: SVG.fileCheck },
        { k: "fast", bg: "#DCFCE7", fg: "#15803D", i: SVG.bolt }
      ];
      roleDefs.forEach(function (x) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "ev-role-pill";
        b.setAttribute("data-r", x.k);
        b.setAttribute("data-tip-pos", "top");
        b.innerHTML = '<span class="ev-role-badge" style="background:' + x.bg + ";color:" + x.fg + '">' + x.i + '</span><span class="ev-role-txt"></span>';
        roleRow.appendChild(b);
      });
    }

    var darkArc = document.getElementById("ev-dark-arc");
    if (darkArc && darkArc.children.length === 0) darkArc.innerHTML = SVG.brain;

    var darkCopy = document.getElementById("ev-dark-ext");
    if (darkCopy && darkCopy.children.length === 0) darkCopy.innerHTML = SVG.copy;

    var simBtn = document.getElementById("ev-sim-dispatch-btn");
    if (simBtn && simBtn.children.length === 0) simBtn.innerHTML = SVG.arrowRight;

    var fBtn = document.getElementById("ev-island-filter");
    if (fBtn && fBtn.children.length === 0) fBtn.innerHTML = SVG.filter + "<span></span>";

    var oIco = document.getElementById("ev-orange-ico");
    if (oIco && oIco.children.length === 0) oIco.innerHTML = SVG.barChart;

    var winSw = document.getElementById("ev-win-sw");
    if (winSw && winSw.children.length === 0) {
      ["w5", "w7"].forEach(function (w) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "ev-sw-btn";
        b.setAttribute("data-w", w);
        winSw.appendChild(b);
      });
    }

    var starIco = document.getElementById("ev-star-ico");
    if (starIco && starIco.children.length === 0) starIco.innerHTML = SVG.rankSort;

    var rSub = document.getElementById("ev-r-sub");
    if (rSub && rSub.children.length === 0) {
      rSub.innerHTML = '<span style="color:#F49D60;display:inline-flex">' + SVG.toggleSwitch + '</span><span id="ev-reset-sub"></span>';
    }

    var pBtn = document.getElementById("ev-perf-mode");
    if (pBtn && pBtn.children.length === 0) pBtn.innerHTML = SVG.swap + "<span></span>";

    var capGrid = document.getElementById("ev-cap-grid");
    if (capGrid && capGrid.children.length === 0) {
      for (var i = 0; i < CAP_SLOTS.length; i++) {
        var slot = CAP_SLOTS[i];
        var cell = document.createElement("div");
        cell.className = "ev-cap-cell";
        cell.setAttribute("data-cap-pid", slot.key);
        cell.setAttribute("data-tip-pos", "top");
        var rail = document.createElement("div");
        rail.className = "ev-cap-rail";
        var bed = document.createElement("div");
        bed.className = "ev-cap-bed";
        var pill = document.createElement("div");
        pill.className = "ev-cap-pill";
        pill.style.setProperty("--bar-frac", "0");
        var head = document.createElement("div");
        head.className = "ev-cap-head";
        head._numVal = 0;
        head.textContent = "0";
        pill.appendChild(head);
        rail.appendChild(bed);
        rail.appendChild(pill);
        var foot = document.createElement("div");
        foot.className = "ev-cap-foot";
        foot.textContent = slot.label;
        cell.appendChild(rail);
        cell.appendChild(foot);
        capGrid.appendChild(cell);
      }
      var peakEl = document.getElementById("ev-ob-peak");
      if (peakEl && typeof peakEl._numVal !== "number") {
        peakEl._numVal = 0;
        peakEl.textContent = "0%";
      }
    }

    var perfBars = document.getElementById("ev-perf-bars");
    if (perfBars && perfBars.children.length === 0) {
      var curtainCols = ["#FCA265", "#9EA4F6", "#CBD0DC"];
      var curtainVeils = ["rgba(252,162,101,0.22)", "rgba(158,164,246,0.24)", "rgba(203,207,219,0.28)"];
      for (var j = 0; j < 3; j++) {
        var cur = document.createElement("div");
        cur.className = "ev-curtain";
        cur.setAttribute("data-curtain-idx", String(j));
        var cap = document.createElement("div");
        cap.className = "ev-step-cap";
        cap.style.backgroundColor = curtainCols[j];
        var veil = document.createElement("div");
        veil.className = "ev-step-veil";
        veil.style.background = "linear-gradient(180deg," + curtainVeils[j] + ",transparent)";
        cur.appendChild(cap);
        cur.appendChild(veil);
        perfBars.appendChild(cur);
      }
    }

    var perfFoot = document.getElementById("ev-perf-foot");
    if (perfFoot && perfFoot.children.length === 0) {
      var dotCols = ["#FCA265", "#9EA4F6", "#CBD0DC"];
      for (var k = 0; k < 3; k++) {
        var item = document.createElement("div");
        item.className = "ev-pf-item";
        item.setAttribute("data-pf-idx", String(k));
        item.innerHTML = '<span class="ev-pf-dot" style="background:' + dotCols[k] + '"></span><div><strong></strong><span class="ev-pf-val"></span></div>';
        perfFoot.appendChild(item);
      }
    }

    var sb = document.getElementById("ev-shield-banner");
    if (sb && sb.children.length === 0) {
      sb.innerHTML = '<div class="ev-shield-icon-box">' + SVG.shield + '</div><div class="ev-shield-copy"><strong id="ev-shield-title"></strong><span id="ev-shield-desc"></span></div>';
    }

    var posters = document.getElementById("ev-posters");
    if (posters && posters.children.length === 0) {
      posters.innerHTML =
        '<div class="ev-poster sand" id="ev-poster-sand" data-tip-pos="top">' +
          '<div class="ev-poster-top">' + SVG.plug + '<span style="font-size:10px;font-weight:700">:6771</span></div>' +
          '<div style="min-width:0"><strong id="ev-mcp-title"></strong><span id="ev-mcp-claude"></span></div>' +
        "</div>" +
        '<div class="ev-poster sky" id="ev-poster-sky" data-tip-pos="top">' +
          '<div class="ev-poster-top">' + SVG.database + '<span style="font-size:10px;font-weight:700">P75</span></div>' +
          '<div style="min-width:0"><strong id="ev-ledger-title"></strong><span id="ev-ledger-meta"></span></div>' +
        "</div>";
    }
  }

  function positionTierPopover() {
    var wrap = document.getElementById("ev-tier-mobile");
    var pop = document.getElementById("ev-tier-popover");
    if (!wrap || !pop || !appState.popoverOpen) return;
    var wrapRect = wrap.getBoundingClientRect();
    var popW = pop.offsetWidth || 236;
    var naturalLeft = wrapRect.left + wrapRect.width / 2 - popW / 2;
    var naturalRight = naturalLeft + popW;
    var shift = 0;
    if (naturalLeft < 8) shift = 8 - naturalLeft;
    else if (naturalRight > window.innerWidth - 8) shift = (window.innerWidth - 8) - naturalRight;
    pop.style.setProperty("--pop-shift", String(Math.round(shift)) + "px");
  }

  function updateCapGridInPlace(pools, decision) {
    var capGrid = document.getElementById("ev-cap-grid");
    if (!capGrid) return;
    var winnerPid = decision.winner ? decision.winner.pool_id : null;
    var blockedSet = {};
    for (var b = 0; b < decision.blocked.length; b++) blockedSet[decision.blocked[b].pool_id] = true;

    var peakPct = 0;
    for (var i = 0; i < CAP_SLOTS.length; i++) {
      var slot = CAP_SLOTS[i];
      var cell = capGrid.querySelector('.ev-cap-cell[data-cap-pid="' + slot.key + '"]');
      if (!cell) continue;
      var pool = findSlotPool(slot.key, pools);
      var metric = pickWindowValue(pool, appState.energyWin);
      var pct = Math.max(0, Math.min(100, metric.pct));
      if (!metric.inactive && !isPoolLatched(pool) && pct > peakPct) peakPct = pct;
      var frac = metric.inactive ? 0 : pct / 100;

      var pill = cell.querySelector(".ev-cap-pill");
      var head = cell.querySelector(".ev-cap-head");
      var foot = cell.querySelector(".ev-cap-foot");

      var isWin = Boolean(pool && winnerPid === pool.pool_id);
      var isBlk = Boolean(pool && !isWin && (blockedSet[pool.pool_id] || isPoolLatched(pool)));

      if (pill) {
        pill.className = "ev-cap-pill" + (isWin ? " is-win" : "") + (!isWin && isBlk && !metric.inactive ? " is-blk" : "") + (metric.inactive ? " is-inactive" : "");
        pill.style.setProperty("--bar-frac", frac.toFixed(3));
      }
      if (head) animateNum(head, pct, "");
      var slotLabel = slot.label;
      if (slot.key === "deepseek:api" && pool && pool.pool_id === "openrouter:api") slotLabel = "OpenRouter";
      if (foot) foot.textContent = slotLabel;
      var tipPoolName = pool ? (pool.pool_label || shortNameForPool(pool)) : slotLabel;
      cell.setAttribute("data-tip", tipPoolName + ": " + (metric.inactive ? "--" : (metric.tag + " " + pct + "%")));
    }
    var peakEl = document.getElementById("ev-ob-peak");
    animateNum(peakEl, peakPct, "%");
  }

  function buildResetTileNode(p) {
    var dual = Boolean(p.w5 && p.w7);
    var tile = document.createElement("div");
    tile.className = "ev-cal-tile" + (dual ? " is-dual" : "");
    tile.setAttribute("data-card-pid", p.pool_id);
    tile.setAttribute("data-tip-pos", "top");
    tile.dataset.dual = dual ? "1" : "0";

    var head = document.createElement("div");
    head.className = "ev-cal-head";
    head.innerHTML = logoSvg(logoKeyForPool(p.pool_id), 18);
    if (dual) {
      var seg = document.createElement("div");
      seg.className = "ev-win-seg";
      ["w5", "w7"].forEach(function (wk) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "ev-win-seg-btn";
        b.setAttribute("data-cw-pid", p.pool_id);
        b.setAttribute("data-cw-win", wk);
        b.textContent = wk === "w5" ? "5h" : "7d";
        seg.appendChild(b);
      });
      head.appendChild(seg);
    } else {
      var single = document.createElement("span");
      single.className = "ev-win-single";
      single.textContent = p.w5 ? "5h" : (p.w7 ? "7d" : "30d");
      head.appendChild(single);
    }

    var mid = document.createElement("div");
    mid.className = "ev-cal-mid";
    var nameEl = document.createElement("span");
    nameEl.className = "ev-cal-name";
    var timeEl = document.createElement("strong");
    timeEl.className = "ev-cal-time";
    mid.appendChild(nameEl);
    mid.appendChild(timeEl);

    var meter = document.createElement("div");
    meter.className = "ev-cal-meter";
    var meterRow = document.createElement("div");
    meterRow.className = "ev-cal-meter-row";
    var pctEl = document.createElement("span");
    pctEl.className = "ev-cal-pct";
    var unitEl = document.createElement("span");
    unitEl.className = "ev-cal-unit";
    meterRow.appendChild(pctEl);
    meterRow.appendChild(unitEl);
    var track = document.createElement("div");
    track.className = "ev-cal-track";
    var fill = document.createElement("div");
    fill.className = "ev-cal-fill";
    fill.style.width = "0%";
    track.appendChild(fill);
    meter.appendChild(meterRow);
    meter.appendChild(track);

    tile.appendChild(head);
    tile.appendChild(mid);
    tile.appendChild(meter);
    return tile;
  }

  function updateResetStripInPlace(pools, nowMs, t) {
    var calGrid = document.getElementById("ev-cal-grid");
    if (!calGrid) return;
    var okPools = pools.filter(function (p) { return p.raw_status === "ok"; });
    var orderPref = {
      "codex:default": 0,
      "kimi:default": 1,
      "antigravity:gemini": 2,
      "antigravity:claude_gpt": 3,
      "claude:default": 4,
      "copilot:premium": 5,
      "deepseek:api": 6,
      "openrouter:api": 7
    };
    okPools.sort(function (a, b) {
      var oa = a.pool_id in orderPref ? orderPref[a.pool_id] : 99;
      var ob = b.pool_id in orderPref ? orderPref[b.pool_id] : 99;
      return oa - ob || String(a.pool_id).localeCompare(String(b.pool_id));
    });

    var existingByPid = {};
    for (var i = 0; i < calGrid.children.length; i++) {
      var child = calGrid.children[i];
      var cpid = child.getAttribute("data-card-pid");
      if (cpid) existingByPid[cpid] = child;
    }

    var wantedPids = {};
    for (var j = 0; j < okPools.length; j++) wantedPids[okPools[j].pool_id] = true;
    Object.keys(existingByPid).forEach(function (pid) {
      if (!wantedPids[pid]) {
        calGrid.removeChild(existingByPid[pid]);
        delete existingByPid[pid];
      }
    });

    for (var idx = 0; idx < okPools.length; idx++) {
      var p = okPools[idx];
      var dual = Boolean(p.w5 && p.w7);
      var tile = existingByPid[p.pool_id];
      if (!tile || tile.dataset.dual !== (dual ? "1" : "0")) {
        var nextTile = buildResetTileNode(p);
        if (tile) calGrid.replaceChild(nextTile, tile);
        else calGrid.appendChild(nextTile);
        tile = nextTile;
      } else if (calGrid.children[idx] !== tile) {
        calGrid.insertBefore(tile, calGrid.children[idx] || null);
      }

      var latched = isPoolLatched(p);
      var activeWin = dual ? (appState.resetCardWin[p.pool_id] || "w5") : (p.w5 ? "w5" : (p.w7 ? "w7" : "w30"));
      var wObj = p[activeWin] || p.w5 || p.w7 || p.w30;
      var isIdle = !latched && activeWin === "w5" && (p.win_5h_inactive === 1 || (wObj && wObj.inactive === 1));
      var remPct = wObj && typeof wObj.rem_pct === "number" ? Math.round(wObj.rem_pct) : 0;
      var latchRstInfo = null;
      if (latched) {
        var el = p.exhaustion_latch;
        var latchList = Array.isArray(el.active_latches) && el.active_latches.length > 0 ? el.active_latches : [el];
        var bestMs = null;
        var bestEstimated = false;
        for (var li = 0; li < latchList.length; li++) {
          var lItem = latchList[li];
          var eff = lItem && typeof lItem.effective_reset_at_ms === "number" && lItem.effective_reset_at_ms > 0
            ? lItem.effective_reset_at_ms
            : (lItem && typeof lItem.reset_at_ms === "number" && lItem.reset_at_ms > 0 ? lItem.reset_at_ms : null);
          if (eff !== null && (bestMs === null || eff > bestMs)) {
            bestMs = eff;
            bestEstimated = !(lItem && typeof lItem.reset_at_ms === "number" && lItem.reset_at_ms > 0);
          }
        }
        if (typeof el.max_effective_reset_at_ms === "number" && el.max_effective_reset_at_ms > 0 && (bestMs === null || el.max_effective_reset_at_ms > bestMs)) {
          bestMs = el.max_effective_reset_at_ms;
          bestEstimated = !(typeof el.reset_at_ms === "number" && el.reset_at_ms > 0);
        }
        if (bestMs !== null) {
          latchRstInfo = { ms: bestMs, estimated: bestEstimated };
        }
      }
      var rstMs = latched
        ? ((latchRstInfo && latchRstInfo.ms) || (wObj && wObj.reset_at_ms) || null)
        : ((wObj && wObj.reset_at_ms) || null);
      var rstDisplay = isIdle
        ? t.idleTxt
        : (rstMs
            ? ((latched && latchRstInfo && latchRstInfo.estimated ? "~" : "") + formatCountdown(rstMs, nowMs))
            : (activeWin === "w30" ? "30d" : "--"));
      var fillCol = (latched || remPct < 25) ? "#EF5A52" : (activeWin === "w7" && remPct >= 90 ? "#FCA05A" : "#232429");
      var winName = activeWin === "w5" ? "5h" : (activeWin === "w7" ? "7d" : "30d");
      var displayName = p.pool_label || shortNameForPool(p);
      var tipText = dual
        ? t.calTipDual(displayName, winName, remPct, rstDisplay)
        : t.calTipSingle(displayName, winName, remPct, rstDisplay);
      if (latched) {
        tipText += " — " + formatLatchReasonClient(p.exhaustion_latch);
      }

      tile.className = "ev-cal-tile" + (dual ? " is-dual" : "") + (latched ? " is-blk" : "") + (appState.focusCard === p.pool_id ? " is-focused" : "");
      tile.setAttribute("data-tip", tipText);
      if (dual) {
        var segBtns = tile.querySelectorAll("[data-cw-win]");
        for (var sb = 0; sb < segBtns.length; sb++) {
          segBtns[sb].classList.toggle("active", segBtns[sb].getAttribute("data-cw-win") === activeWin);
        }
      } else {
        var singleEl = tile.querySelector(".ev-win-single");
        if (singleEl) singleEl.textContent = winName;
      }
      tile.querySelector(".ev-cal-name").textContent = shortNameForPool(p);
      tile.querySelector(".ev-cal-time").textContent = rstDisplay;
      tile.querySelector(".ev-cal-pct").textContent = String(remPct) + "%";
      tile.querySelector(".ev-cal-unit").textContent = t.remUnit;
      var fillEl = tile.querySelector(".ev-cal-fill");
      fillEl.style.width = String(remPct) + "%";
      fillEl.style.backgroundColor = fillCol;
    }
  }

  function updateCurtainInPlace(pools, t) {
    var keys = ["w5", "w7", "w30"];
    var vals = [];
    for (var i = 0; i < keys.length; i++) {
      var wk = keys[i];
      var arr = [];
      for (var j = 0; j < pools.length; j++) {
        var p = pools[j];
        if (p.raw_status === "ok" && p[wk] && typeof p[wk].rem_pct === "number") {
          arr.push(p[wk].rem_pct);
        }
      }
      if (arr.length === 0) {
        vals.push(null);
      } else {
        var avg = Math.round(arr.reduce(function (a, b) { return a + b; }, 0) / arr.length);
        vals.push(appState.perfMode === "rem" ? avg : Math.max(0, 100 - avg));
      }
    }

    document.getElementById("ev-perf-title").textContent = appState.perfMode === "rem" ? t.perfTitleRem : t.perfTitleUsed;
    var pBtn = document.getElementById("ev-perf-mode");
    pBtn.querySelector("span").textContent = appState.perfMode === "rem" ? t.perfModeBtnRem : t.perfModeBtnUsed;
    pBtn.setAttribute("data-tip", t.perfModeTip);

    var perfBars = document.getElementById("ev-perf-bars");
    var perfFoot = document.getElementById("ev-perf-foot");
    var suffix = appState.perfMode === "rem" ? t.remUnit : t.usedUnit;
    for (var idx = 0; idx < 3; idx++) {
      var v = vals[idx];
      var mt = v === null ? 62 : Math.max(4, Math.min(62, Math.round((100 - v) * 0.6)));
      var cur = perfBars ? perfBars.querySelector('[data-curtain-idx="' + idx + '"]') : null;
      if (cur) {
        var cap = cur.querySelector(".ev-step-cap");
        if (cap) cap.style.marginTop = String(mt) + "px";
      }
      var footItem = perfFoot ? perfFoot.querySelector('[data-pf-idx="' + idx + '"]') : null;
      if (footItem) {
        footItem.querySelector("strong").textContent = t.perfWinNames[idx];
        footItem.querySelector(".ev-pf-val").textContent = v === null ? "--" : (String(v) + "% " + suffix);
      }
    }
  }

  function showTipFor(el) {
    var floatTip = document.getElementById("ev-float-tip");
    var txt = el ? el.getAttribute("data-tip") : "";
    if (!floatTip || !txt) return;
    floatTip.textContent = txt;
    floatTip.classList.add("show");
    var r = el.getBoundingClientRect();
    var tr = floatTip.getBoundingClientRect();
    var pos = el.getAttribute("data-tip-pos") || "top";
    var left = r.left + r.width / 2 - tr.width / 2;
    if (pos === "bottom-right") left = r.right - tr.width;
    if (pos === "bottom-left") left = r.left;
    left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, left));
    var top = pos.indexOf("bottom") === 0 ? r.bottom + 8 : r.top - tr.height - 8;
    if (top < 6) top = r.bottom + 8;
    floatTip.style.left = String(Math.round(left)) + "px";
    floatTip.style.top = String(Math.round(top)) + "px";
  }

  function hideTip() {
    var floatTip = document.getElementById("ev-float-tip");
    if (floatTip) floatTip.classList.remove("show");
  }

  function renderAll() {
    var t = I18N[appState.lang];
    var nowMs = Date.now();
    var pools = clonePoolsWithOverlays(appState.server.pools || [], nowMs);
    var decision = resolveCurrentDecision(pools, nowMs);
    var tierLevels = { S: 1, M: 2, L: 3, XL: 4 };

    document.documentElement.lang = appState.lang === "zh" ? "zh-CN" : "en";
    document.getElementById("ev-brand-reset").setAttribute("data-tip", t.brandTip);

    // Header tier dock + mobile popover
    var dockBtns = document.querySelectorAll("#ev-size-dock .ev-nav-item");
    for (var d = 0; d < dockBtns.length; d++) {
      var db = dockBtns[d];
      var sk = db.getAttribute("data-s");
      db.classList.toggle("active", sk === appState.size);
      db.setAttribute("data-tip", t.sizeTips[sk]);
      db.querySelector(".ev-nav-lbl").textContent = t.sizes[sk];
    }

    var pillBtn = document.getElementById("ev-tier-pill-btn");
    if (pillBtn) {
      pillBtn.className = "ev-tier-pill-btn" + (appState.popoverOpen ? " open" : "");
      pillBtn.setAttribute("aria-expanded", appState.popoverOpen ? "true" : "false");
      pillBtn.querySelector(".ev-tier-pill-ico").innerHTML = tierLoadSvg(tierLevels[appState.size] || 2, 14);
      pillBtn.querySelector(".ev-tier-pill-txt").textContent = t.sizesCompact[appState.size];
    }

    var popEl = document.getElementById("ev-tier-popover");
    if (popEl) {
      popEl.className = "ev-tier-popover" + (appState.popoverOpen ? " open" : "");
      var popHd = popEl.querySelector(".ev-tier-pop-hd");
      if (popHd) popHd.textContent = t.sizePopHd;
      var popOpts = popEl.querySelectorAll(".ev-tier-opt");
      for (var po = 0; po < popOpts.length; po++) {
        var opt = popOpts[po];
        var pk = opt.getAttribute("data-s");
        var isAct = appState.size === pk;
        opt.classList.toggle("active", isAct);
        opt.setAttribute("aria-selected", isAct ? "true" : "false");
        opt.querySelector(".ev-tier-opt-title").textContent = t.sizes[pk];
        opt.querySelector(".ev-tier-opt-sub").textContent = t.sizeMenuSub[pk];
        var tail = opt.querySelector(".ev-tier-opt-tail");
        if (tail) {
          tail.className = "ev-tier-opt-tail " + (isAct ? "ev-tier-opt-check" : "ev-tier-opt-burn");
          if (isAct) tail.innerHTML = SVG.check;
          else tail.textContent = t.sizeBurnTag[pk];
        }
      }
      if (appState.popoverOpen) positionTierPopover();
    }

    // Header meta, language pills, action buttons, conditional SIGN OUT, and alert bar
    var syncMeta = document.getElementById("ev-sync-meta");
    var syncStatus = document.getElementById("ev-sync-status");
    var topMetaSpan = document.querySelector("#ev-top-meta span");
    var simCnt = simRunCount();
    if (appState.signOutError) {
      syncMeta.classList.add("is-err");
      syncStatus.textContent = t.signOutFailed;
      if (topMetaSpan) topMetaSpan.textContent = "HTTP " + (appState.signOutError.status || "--");
    } else if (appState.refreshError) {
      syncMeta.classList.add("is-err");
      var errCode = appState.refreshError.status;
      syncStatus.textContent = errCode === 401 ? t.authRequired : (errCode === 403 ? t.refreshForbidden : t.refreshFailed);
      if (topMetaSpan) topMetaSpan.textContent = t.topSafe(decision.safeCount, Math.max(1, decision.safeTotal));
    } else {
      syncMeta.classList.remove("is-err");
      syncStatus.textContent = appState.syncedFlash
        ? t.syncDone
        : (simCnt > 0 ? t.syncSim(simCnt) : (appState.stressDrill ? t.syncDrill : t.syncNormal));
      if (topMetaSpan) topMetaSpan.textContent = t.topSafe(decision.safeCount, Math.max(1, decision.safeTotal));
    }

    var alertBar = document.getElementById("ev-refresh-alert");
    var alertTxt = document.getElementById("ev-refresh-alert-txt");
    if (alertBar && alertTxt) {
      if (appState.signOutError) {
        alertBar.classList.add("is-visible");
        alertTxt.textContent = t.signOutFailedDetail(appState.signOutError.status);
      } else if (appState.refreshError) {
        alertBar.classList.add("is-visible");
        var rcode = appState.refreshError.status;
        alertTxt.textContent = rcode === 401 ? t.authRequiredDetail : t.refreshFailedDetail(rcode);
      } else {
        alertBar.classList.remove("is-visible");
        alertTxt.textContent = "";
      }
    }

    var langBtns = document.querySelectorAll("#ev-lang-bar .ev-lang-btn");
    for (var lb = 0; lb < langBtns.length; lb++) {
      langBtns[lb].classList.toggle("active", langBtns[lb].getAttribute("data-l") === appState.lang);
    }

    document.getElementById("ev-refresh-btn").setAttribute("data-tip", t.refreshTip);
    var stressBtn = document.getElementById("ev-stress-btn");
    stressBtn.className = "ev-act-btn" + (appState.stressDrill ? " drill-on" : "");
    stressBtn.setAttribute("aria-pressed", appState.stressDrill ? "true" : "false");
    stressBtn.setAttribute("data-tip", t.drillTip);

    var signOutBtn = document.getElementById("ev-signout-btn");
    if (signOutBtn) {
      signOutBtn.textContent = t.signOut;
      signOutBtn.setAttribute("aria-label", t.signOut);
    }

    // Left Hero Card (persistent DOM update in place)
    var quotaLatchedMap = {};
    for (var ql = 0; ql < decision.blocked.length; ql++) {
      var bItem = decision.blocked[ql];
      if (bItem.gate1 && bItem.gate1.status === "quota_latched") {
        quotaLatchedMap[bItem.pool_id] = true;
      }
    }
    function isPoolExhaustedOrLatched(cand) {
      if (!cand || isPoolLatched(cand) || quotaLatchedMap[cand.pool_id]) return true;
      var hasPositiveWin = false;
      var winKeys = ["w5", "w7", "w30"];
      for (var wi = 0; wi < winKeys.length; wi++) {
        var wObj = cand[winKeys[wi]];
        if (wObj && typeof wObj.rem_pct === "number") {
          if (wObj.rem_pct <= 0) return true;
          hasPositiveWin = true;
        }
      }
      return !hasPositiveWin;
    }

    var focusPool = null;
    var maxUrg = -1;
    for (var fp = 0; fp < pools.length; fp++) {
      var cand = pools[fp];
      if (cand.raw_status !== "ok" || isPoolExhaustedOrLatched(cand)) continue;
      var u = computeUrgency(cand, nowMs).waste_urgency;
      if (u > maxUrg) { maxUrg = u; focusPool = cand; }
    }
    document.getElementById("ev-hero-title").textContent = t.heroTitle;
    var heroDescEl = document.getElementById("ev-hero-desc");
    var jumpBtn = document.getElementById("ev-jump-reset-btn");
    jumpBtn.setAttribute("data-tip", t.heroBtnTip);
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
      var frst = (fw && !fw.inactive && fw.reset_at_ms) ? formatCountdown(fw.reset_at_ms, nowMs) : t.idleTxt;
      heroDescEl.textContent = t.heroDesc(focusPool.pool_label || shortNameForPool(focusPool), winTag, frem, frst);
      jumpBtn.setAttribute("data-target-pid", focusPool.pool_id);
      jumpBtn.setAttribute("data-target-win", winTag === "7d" ? "w7" : "w5");
    } else {
      heroDescEl.textContent = t.heroNoData;
      jumpBtn.removeAttribute("data-target-pid");
      jumpBtn.removeAttribute("data-target-win");
    }

    // Twin KPI cards
    var peak5 = null;
    for (var k = 0; k < pools.length; k++) {
      var pk5 = pools[k];
      if (
        pk5.raw_status === "ok" &&
        !isPoolLatched(pk5) &&
        !quotaLatchedMap[pk5.pool_id] &&
        pk5.w5 &&
        typeof pk5.w5.rem_pct === "number" &&
        pk5.w5.rem_pct > 0
      ) {
        if (peak5 === null || pk5.w5.rem_pct > peak5.val) {
          peak5 = { val: Math.round(pk5.w5.rem_pct), label: pk5.pool_label || shortNameForPool(pk5) };
        }
      }
    }
    document.getElementById("ev-kpi-5h-lbl").textContent = t.kpi5h;
    document.getElementById("ev-kpi-5h-val").textContent = peak5 ? String(peak5.val) + "%" : "--";
    document.getElementById("ev-kpi-5h-box").setAttribute("data-tip", t.kpi5hTip(peak5 ? peak5.label : t.noData));
    document.getElementById("ev-kpi-safe-lbl").textContent = t.kpiSafe;
    document.getElementById("ev-kpi-safe-val").textContent = String(decision.safeCount) + "/" + String(Math.max(1, decision.safeTotal));
    var safeModeTxt = appState.stressDrill ? t.syncDrill : (decision.action === "defer" ? t.deferAction : t.proceedAction);
    document.getElementById("ev-kpi-safe-box").setAttribute("data-tip", t.kpiSafeTip(safeModeTxt));

    // Role pills
    var roleBtns = document.querySelectorAll("#ev-role-row .ev-role-pill");
    for (var rb = 0; rb < roleBtns.length; rb++) {
      var rk = roleBtns[rb].getAttribute("data-r");
      roleBtns[rb].classList.toggle("active", rk === appState.role);
      roleBtns[rb].setAttribute("data-tip", t.roleTips[rk]);
      roleBtns[rb].querySelector(".ev-role-txt").textContent = t.roles[rk];
    }

    // Dark Verdict Card
    document.getElementById("ev-dark-arc").setAttribute("data-tip", t.brainTip);
    var copyEl = document.getElementById("ev-dark-ext");
    copyEl.innerHTML = appState.copiedFlash ? SVG.check : SVG.copy;
    copyEl.className = "ev-dark-copy-btn" + (appState.copiedFlash ? " copied" : "");
    copyEl.setAttribute("data-tip", appState.copiedFlash ? t.copiedTip : t.copyTip);

    var eyeEl = document.getElementById("ev-dark-eye");
    var actionTxt = decision.action === "proceed"
      ? t.proceedAction
      : (decision.action === "downgrade"
          ? t.downgradeAction
          : (decision.action === "overflow_api" ? t.overflowAction : t.deferAction));
    eyeEl.textContent = t.vEye + " · " + actionTxt;

    var vTitle = document.getElementById("ev-dark-title");
    var vDesc = document.getElementById("ev-dark-desc");
    var simBtn = document.getElementById("ev-sim-dispatch-btn");
    simBtn.setAttribute("data-tip", t.simBtnTip);
    if (decision.winner) {
      var w = decision.winner;
      vTitle.textContent = (w.isApi ? t.vOver : t.vPick) + (w.pool_label || shortNameForPool(w.pool));
      var estVal = (w.est && (w.est.w5 || w.est.w30)) ? (w.est.w5 || w.est.w30) : 0;
      vDesc.textContent = t.vDesc(estVal, w.effort, w.score.toFixed(2));
      simBtn.disabled = false;
    } else {
      vTitle.textContent = t.vDefer;
      var deferCd = decision.deferResetMs ? formatCountdown(decision.deferResetMs, nowMs) : "--";
      vDesc.textContent = decision.deferResetMs ? t.vDeferDesc(deferCd) : (decision.deferNote || t.noData);
      simBtn.disabled = true;
    }

    var chainEl = document.getElementById("ev-fallback-chain");
    chainEl.setAttribute("data-tip", t.chainTip);
    var top3 = decision.ranked.slice(0, 3);
    chainEl.innerHTML = top3.map(function (c) {
      return '<span class="ev-chain-medallion">' + logoSvg(logoKeyForPool(c.pool_id), 13) + "</span>";
    }).join("") +
      '<span id="ev-dark-cmd" style="margin-left:9px;font-size:11.5px;font-weight:600;color:#E2E5EE;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
      esc(decision.winner ? (decision.winner.provider + " / " + decision.winner.model) : (decision.deferResetMs ? "+" + formatCountdown(decision.deferResetMs, nowMs) : "--")) +
      "</span>";

    // Center Soft-Grey Island
    document.getElementById("ev-island-title").textContent = t.islandTitle;
    var fBtn = document.getElementById("ev-island-filter");
    fBtn.querySelector("span").textContent = t.filterLabels[appState.poolFilter];
    fBtn.setAttribute("data-tip", t.filterTip);

    document.getElementById("ev-orange-ico").setAttribute("data-tip", t.orangeTip);
    var winBtns = document.querySelectorAll("#ev-win-sw .ev-sw-btn");
    for (var wb = 0; wb < winBtns.length; wb++) {
      var wKey = winBtns[wb].getAttribute("data-w");
      winBtns[wb].classList.toggle("active", wKey === appState.energyWin);
      winBtns[wb].textContent = t.winLabels[wKey];
    }

    document.getElementById("ev-ob-safe").textContent = String(decision.safeCount);
    document.getElementById("ev-ob-safe-u").textContent = t.unitPools;
    document.getElementById("ev-ob-peak-u").textContent = t.unitPeak;

    updateCapGridInPlace(pools, decision);

    // Rating Pill
    document.getElementById("ev-rat-title").textContent = t.ratTitle;
    document.getElementById("ev-rat-sub").textContent = t.ratSub;
    document.getElementById("ev-rat-badge").textContent = decision.winner ? ("Score " + decision.winner.score.toFixed(2)) : "--";

    // Un-nested Priority List Rows
    var mergedRows = decision.ranked.map(function (c, idx) { return { item: c, rank: idx + 1, blocked: false }; })
      .concat(decision.blocked.map(function (c) { return { item: c, rank: 0, blocked: true }; }));
    var listRows = mergedRows.filter(function (row) {
      if (appState.poolFilter === "sub") return !row.item.isApi;
      if (appState.poolFilter === "safe") return !row.blocked;
      return true;
    });

    document.getElementById("ev-list-rows").innerHTML = listRows.map(function (row) {
      var c = row.item;
      var p = c.pool || {};
      var rankCls = row.blocked ? "rblk" : (row.rank === 1 ? "r1" : "rok");
      var rankLabel = row.blocked ? "--" : ("#" + row.rank);
      var blkReason = (c.gate1 && c.gate1.reasons && c.gate1.reasons.length) ? c.gate1.reasons.join("; ") : t.badgeBlk;
      var chip = row.blocked
        ? '<span class="ev-status-chip sc-blk" data-tip="' + esc(t.blkTip(blkReason)) + '" data-tip-pos="top">' + SVG.lock + "<span>" + esc(t.badgeBlk) + "</span></span>"
        : (row.rank === 1
            ? '<span class="ev-status-chip sc-win" data-tip="' + esc(t.okTip(c)) + '" data-tip-pos="top">' + esc(t.badgePick) + "</span>"
            : '<span class="ev-status-chip sc-alt" data-tip="' + esc(t.okTip(c)) + '" data-tip-pos="top">' + esc(t.badgeAlt) + "</span>");

      var subParts = [];
      if (p.w5 && typeof p.w5.rem_pct === "number") {
        var idle5 = p.win_5h_inactive === 1 || p.w5.inactive === 1;
        subParts.push("5h " + Math.round(p.w5.rem_pct) + "%" + (idle5 ? " (idle)" : ""));
      }
      if (p.w7 && typeof p.w7.rem_pct === "number") {
        subParts.push("7d " + Math.round(p.w7.rem_pct) + "% (" + formatCountdown(p.w7.reset_at_ms, nowMs) + ")");
      }
      if (p.w30 && typeof p.w30.rem_pct === "number") {
        subParts.push("30d " + Math.round(p.w30.rem_pct) + "% (" + formatCountdown(p.w30.reset_at_ms, nowMs) + ")");
      }
      if (c.model) subParts.push(c.model);
      var estD = (c.est && (c.est.w5 || c.est.w30)) ? (c.est.w5 || c.est.w30) : 0;

      return '<div class="ev-list-item' + (row.blocked ? " is-blocked" : "") + '">' +
        '<div class="ev-list-left">' +
          '<span class="ev-rank-tag ' + rankCls + '">' + rankLabel + "</span>" +
          '<div class="ev-bare-logo">' + logoSvg(logoKeyForPool(c.pool_id), 22) + "</div>" +
          '<div class="ev-list-info">' +
            '<div class="ev-list-title">' + esc(c.pool_label || c.pool_id) + "</div>" +
            '<div class="ev-list-sub">' + esc(subParts.join(" · ")) + "</div>" +
          "</div>" +
        "</div>" +
        '<div class="ev-list-right">' +
          '<span class="ev-burn-est">' + esc(t.estTxt(estD)) + "</span>" +
          chip +
        "</div>" +
      "</div>";
    }).join("");

    // Right Column: Reset Strip, Stepped Curtain, Shield Banner, Sand & Sky Posters
    document.getElementById("ev-reset-title").textContent = t.rTitle;
    var rSubEl = document.getElementById("ev-reset-sub");
    if (rSubEl) rSubEl.textContent = t.rSub;
    updateResetStripInPlace(pools, nowMs, t);
    updateCurtainInPlace(pools, t);

    var sb = document.getElementById("ev-shield-banner");
    sb.setAttribute("data-tip", t.shieldTip);
    document.getElementById("ev-shield-title").textContent = t.shieldTitle;
    document.getElementById("ev-shield-desc").textContent = t.shieldDesc;

    var hasClaudePassive = pools.some(function (p) { return p.provider === "claude" && p.raw_status === "ok"; });
    var sandPoster = document.getElementById("ev-poster-sand");
    if (sandPoster) sandPoster.setAttribute("data-tip", t.p1Tip);
    document.getElementById("ev-mcp-title").textContent = t.mcpTitle;
    document.getElementById("ev-mcp-claude").textContent = hasClaudePassive ? t.claudePassive : t.claudeStandby;

    var led = appState.server.ledger_summary || { runs: 0, telemetry_rows: 0 };
    var skyPoster = document.getElementById("ev-poster-sky");
    if (skyPoster) skyPoster.setAttribute("data-tip", t.p2Tip);
    document.getElementById("ev-ledger-title").textContent = t.ledgerTitle;
    document.getElementById("ev-ledger-meta").textContent = t.ledgerMeta(led.runs || 0, led.telemetry_rows || 0);
  }

  function bindEvents() {
    document.getElementById("ev-brand-reset").addEventListener("click", function () {
      appState.simBurns = {};
      appState.stressDrill = false;
      appState.poolFilter = "all";
      appState.popoverOpen = false;
      renderAll();
    });

    document.getElementById("ev-size-dock").addEventListener("click", function (e) {
      var b = e.target.closest("[data-s]");
      if (!b) return;
      appState.size = b.getAttribute("data-s");
      appState.popoverOpen = false;
      renderAll();
    });

    document.getElementById("ev-tier-pill-btn").addEventListener("click", function (e) {
      e.stopPropagation();
      hideTip();
      appState.popoverOpen = !appState.popoverOpen;
      renderAll();
    });

    document.getElementById("ev-tier-popover").addEventListener("click", function (e) {
      var opt = e.target.closest("[data-s]");
      if (!opt) return;
      appState.size = opt.getAttribute("data-s");
      appState.popoverOpen = false;
      renderAll();
    });

    document.addEventListener("click", function (e) {
      if (appState.popoverOpen && !e.target.closest("#ev-tier-mobile")) {
        appState.popoverOpen = false;
        renderAll();
      }
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && appState.popoverOpen) {
        appState.popoverOpen = false;
        renderAll();
      }
    });

    window.addEventListener("resize", function () {
      if (appState.popoverOpen) {
        if (window.innerWidth > 760) {
          appState.popoverOpen = false;
          renderAll();
        } else {
          positionTierPopover();
        }
      }
      hideTip();
    });

    document.getElementById("ev-role-row").addEventListener("click", function (e) {
      var b = e.target.closest("[data-r]");
      if (!b) return;
      appState.role = b.getAttribute("data-r");
      renderAll();
    });

    document.getElementById("ev-win-sw").addEventListener("click", function (e) {
      var b = e.target.closest("[data-w]");
      if (!b) return;
      appState.energyWin = b.getAttribute("data-w");
      renderAll();
    });

    document.getElementById("ev-lang-bar").addEventListener("click", function (e) {
      var b = e.target.closest("[data-l]");
      if (!b) return;
      appState.lang = b.getAttribute("data-l");
      renderAll();
    });

    document.getElementById("ev-stress-btn").addEventListener("click", function () {
      appState.stressDrill = !appState.stressDrill;
      appState.simBurns = {};
      renderAll();
    });

    document.getElementById("ev-refresh-btn").addEventListener("click", function (e) {
      if (appState.refreshing) return;
      appState.refreshing = true;
      var btn = e.currentTarget;
      btn.classList.remove("spinning");
      void btn.offsetWidth;
      btn.classList.add("spinning");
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
          appState.syncedFlash = true;
          renderAll();
          setTimeout(function () { appState.syncedFlash = false; renderAll(); }, 1800);
        })
        .catch(function (err) {
          var code = err && typeof err.httpStatus === "number" ? err.httpStatus : 0;
          appState.refreshError = { status: code };
          renderAll();
        })
        .finally(function () {
          appState.refreshing = false;
          btn.classList.remove("spinning");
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

    document.getElementById("ev-island-filter").addEventListener("click", function () {
      var order = ["all", "sub", "safe"];
      appState.poolFilter = order[(order.indexOf(appState.poolFilter) + 1) % order.length];
      renderAll();
    });

    document.getElementById("ev-perf-mode").addEventListener("click", function () {
      appState.perfMode = appState.perfMode === "rem" ? "used" : "rem";
      renderAll();
    });

    document.getElementById("ev-cal-grid").addEventListener("click", function (e) {
      var segBtn = e.target.closest("[data-cw-pid]");
      if (segBtn) {
        appState.resetCardWin[segBtn.getAttribute("data-cw-pid")] = segBtn.getAttribute("data-cw-win");
        renderAll();
        return;
      }
      var card = e.target.closest("[data-card-pid].is-dual");
      if (card) {
        var pid = card.getAttribute("data-card-pid");
        var cur = appState.resetCardWin[pid] || "w5";
        appState.resetCardWin[pid] = cur === "w5" ? "w7" : "w5";
        renderAll();
      }
    });

    document.getElementById("ev-jump-reset-btn").addEventListener("click", function () {
      var pid = this.getAttribute("data-target-pid");
      var win = this.getAttribute("data-target-win");
      if (!pid) return;
      if (win === "w5" || win === "w7") {
        appState.resetCardWin[pid] = win;
      }
      if (appState.focusTimer) clearTimeout(appState.focusTimer);
      appState.focusCard = pid;
      renderAll();
      var target = document.querySelector('[data-card-pid="' + pid + '"]');
      if (target && target.scrollIntoView) {
        target.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      }
      appState.focusTimer = setTimeout(function () {
        appState.focusCard = null;
        renderAll();
      }, 1800);
    });

    document.getElementById("ev-dark-ext").addEventListener("click", function () {
      var cmd = "quota recommend --size " + appState.size + " --role " + appState.role + " --json";
      var done = function () {
        appState.copiedFlash = true;
        renderAll();
        setTimeout(function () { appState.copiedFlash = false; renderAll(); }, 1600);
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
        w5: cur.w5 + ((w.est && w.est.w5) || 0),
        w7: cur.w7 + ((w.est && w.est.w7) || 0),
        w30: cur.w30 + ((w.est && w.est.w30) || 0),
        count: cur.count + 1
      };
      renderAll();
    });

    document.addEventListener("mouseover", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el) showTipFor(el);
      else hideTip();
    });
    document.addEventListener("mouseout", function (e) {
      if (!e.relatedTarget || !e.relatedTarget.closest || !e.relatedTarget.closest("[data-tip]")) {
        hideTip();
      }
    });
    document.addEventListener("focusin", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el) showTipFor(el);
    });
    document.addEventListener("focusout", function () { hideTip(); });
  }

  mountStaticChrome();
  bindEvents();
  renderAll();
})();
`;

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
 * Render the complete standalone v8.4 EduView Tactile Bento HTML dashboard.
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
  <title>ORCA DEVCONTAINER · Quota Broker</title>
  <style>${CSS_TEXT}</style>
</head>
<body>
<div class="ev-shell">
  <svg width="0" height="0" style="position:absolute;overflow:hidden;pointer-events:none" aria-hidden="true">
    <defs>
      <linearGradient id="ev-g-gem-0" x1="7" x2="11" y1="15.5" y2="12" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#08B962"/>
        <stop offset="1" stop-color="#08B962" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="ev-g-gem-1" x1="8" x2="11.5" y1="5.5" y2="11" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#F94543"/>
        <stop offset="1" stop-color="#F94543" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="ev-g-gem-2" x1="3.5" x2="17.5" y1="13.5" y2="12" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FABC12"/>
        <stop offset="0.46" stop-color="#FABC12" stop-opacity="0"/>
      </linearGradient>
    </defs>
  </svg>

  <header class="ev-header">
    <button class="ev-brand" id="ev-brand-reset" type="button" translate="no" data-tip-pos="bottom-left">
      ${brandMark}
      <span class="ev-wordmark">ORCA DEVCONTAINER</span>
    </button>

    <nav class="ev-nav-dock" id="ev-size-dock" aria-label="Task Tier"></nav>

    <div class="ev-tier-mobile" id="ev-tier-mobile">
      <button class="ev-tier-pill-btn" id="ev-tier-pill-btn" type="button" aria-haspopup="listbox" aria-expanded="false"></button>
      <div class="ev-tier-popover" id="ev-tier-popover" role="listbox" aria-label="Task Tier"></div>
    </div>

    <div class="ev-head-r">
      <div class="ev-user-meta" id="ev-sync-meta">
        <strong id="ev-sync-status">Quota Broker</strong>
        <span id="ev-top-meta"></span>
      </div>
      <div class="ev-lang-pill" id="ev-lang-bar">
        <button class="ev-lang-btn" data-l="zh" type="button">中文</button>
        <button class="ev-lang-btn active" data-l="en" type="button">EN</button>
      </div>
      <button class="ev-act-btn" id="ev-refresh-btn" type="button" aria-label="Refresh live quota"></button>
      <button class="ev-act-btn" id="ev-stress-btn" type="button" aria-pressed="false" aria-label="Toggle Stress Drill"></button>${signOutButtonHtml}
    </div>
  </header>

  <div id="ev-refresh-alert" class="ev-refresh-alert" role="alert" aria-live="assertive">
    <span class="ev-sync-dot is-crit"></span>
    <span id="ev-refresh-alert-txt"></span>
  </div>

  <main class="ev-canvas">
    <div class="ev-col">
      <div class="ev-violet-wrap">
        <div id="ev-hero-card" class="ev-violet-card">
          <div>
            <h2 id="ev-hero-title">Burn Priority Focus</h2>
            <p id="ev-hero-desc">--</p>
          </div>
          <svg style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0.24" viewBox="0 0 320 170" fill="none" aria-hidden="true">
            <circle cx="244" cy="38" r="62" stroke="#ffffff" stroke-width="1.5"/>
            <path d="M18,22 C95,6 155,75 240,18" stroke="#ffffff" stroke-width="1.5"/>
          </svg>
          <svg class="ev-violet-art" viewBox="0 0 120 120" fill="none" aria-hidden="true">
            <rect x="34" y="16" width="52" height="8" rx="4" fill="#232429"/>
            <rect x="34" y="96" width="52" height="8" rx="4" fill="#232429"/>
            <path d="M40 24H80V38C80 51 64 56 60 60C56 56 40 51 40 38V24Z" fill="#E0E4FF" stroke="#232429" stroke-width="2.4"/>
            <path d="M40 96H80V82C80 69 64 64 60 60C56 64 40 69 40 82V96Z" fill="#B794F6" stroke="#232429" stroke-width="2.4"/>
            <path d="M45 37H75C73 45 64 51 60 55C56 51 47 45 45 37Z" fill="#FBBF24"/>
            <path d="M45 93H75C72 82 64 78 60 75C56 78 48 82 45 93Z" fill="#FCA05A"/>
            <line x1="60" y1="60" x2="60" y2="75" stroke="#FCA05A" stroke-width="2.2" stroke-dasharray="2.5 2.5"/>
          </svg>
        </div>
        <div class="ev-notch-bl">
          <button class="ev-cta-dark" type="button" id="ev-jump-reset-btn" data-tip-pos="top" aria-label="Jump to expiring reset card"></button>
        </div>
      </div>

      <div class="ev-kpi-grid">
        <div class="ev-kpi-box peach" id="ev-kpi-5h-box" data-tip-pos="top">
          <div class="ev-kpi-ear" id="ev-ear-5h"></div>
          <div class="ev-kpi-lbl" id="ev-kpi-5h-lbl">Peak Quota</div>
          <div class="ev-kpi-val" id="ev-kpi-5h-val">--</div>
        </div>
        <div class="ev-kpi-box lav" id="ev-kpi-safe-box" data-tip-pos="top">
          <div class="ev-kpi-ear" id="ev-ear-safe"></div>
          <div class="ev-kpi-lbl" id="ev-kpi-safe-lbl">Safe Pools</div>
          <div class="ev-kpi-val" id="ev-kpi-safe-val">--</div>
        </div>
      </div>

      <div class="ev-role-row" id="ev-role-row" role="group" aria-label="Task Role"></div>

      <div class="ev-dark-wrap">
        <div id="ev-verdict-card" class="ev-dark-card">
          <svg style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none" viewBox="0 0 300 180" fill="none" aria-hidden="true">
            <path d="M120,-20 C210,15 170,115 245,95 C300,80 280,175 190,195" stroke="#31333D" stroke-width="28" stroke-linecap="round"/>
          </svg>
          <div class="ev-dark-top">
            <div class="ev-dark-arc" id="ev-dark-arc" data-tip-pos="top"></div>
            <button class="ev-dark-copy-btn" id="ev-dark-ext" type="button" data-tip-pos="top" aria-label="Copy CLI"></button>
          </div>
          <div>
            <div class="ev-dark-eyebrow" id="ev-dark-eye">PRE-FLIGHT VERDICT</div>
            <div class="ev-dark-title" id="ev-dark-title">--</div>
            <div class="ev-dark-desc" id="ev-dark-desc">--</div>
          </div>
          <div class="ev-avatars" id="ev-fallback-chain" data-tip-pos="top"></div>
        </div>
        <div class="ev-notch-br">
          <button class="ev-cta-white-ring" type="button" id="ev-sim-dispatch-btn" data-tip-pos="top" aria-label="Simulate 1 dispatch"></button>
        </div>
      </div>
    </div>

    <div class="ev-center-island">
      <div class="ev-island-hd">
        <h2 id="ev-island-title">Quota Energy</h2>
        <button class="ev-drop-pill" id="ev-island-filter" type="button" data-tip-pos="top"></button>
      </div>

      <div class="ev-orange-card">
        <svg style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0.32" viewBox="0 0 360 220" fill="none" aria-hidden="true">
          <path d="M-10,175 C95,95 215,175 265,65 C295,5 340,30 375,-10" stroke="#DE7A31" stroke-width="18" stroke-linecap="round"/>
        </svg>
        <div class="ev-orange-top">
          <div class="ev-orange-ico" id="ev-orange-ico" data-tip-pos="top"></div>
          <div class="ev-orange-sw" id="ev-win-sw" role="group" aria-label="Energy window"></div>
        </div>
        <div class="ev-orange-big">
          <div><strong id="ev-ob-safe">0</strong><span id="ev-ob-safe-u"></span></div>
          <div><strong id="ev-ob-peak">0%</strong><span id="ev-ob-peak-u"></span></div>
        </div>
        <div class="ev-cap-grid" id="ev-cap-grid"></div>
      </div>

      <div class="ev-rating-pill">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1">
          <div class="ev-sort-circ" id="ev-star-ico"></div>
          <div style="min-width:0;flex:1">
            <div style="font-size:13px;font-weight:700;color:#232429;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" id="ev-rat-title">Gate 1 + Gate 2 Priority Order</div>
            <div style="font-size:11px;color:#525866;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" id="ev-rat-sub">Sorted top-to-bottom: Safety Gate Passed -&gt; Anti-Waste Score (#1 wins)</div>
          </div>
          <span id="ev-rat-badge" class="ev-rat-badge">--</span>
        </div>
      </div>

      <div id="ev-list-rows" style="display:flex;flex-direction:column;gap:8px"></div>
    </div>

    <div class="ev-col">
      <div>
        <div class="ev-r-title">
          <h3 id="ev-reset-title">Reset &amp; Quota Cards</h3>
        </div>
        <div class="ev-r-sub" id="ev-r-sub"></div>
      </div>

      <div class="ev-cal-grid" id="ev-cal-grid"></div>

      <div class="ev-perf-card">
        <div class="ev-perf-hd">
          <h4 id="ev-perf-title">Window remaining pace</h4>
          <button class="ev-perf-toggle" id="ev-perf-mode" type="button" data-tip-pos="top"></button>
        </div>
        <div class="ev-perf-bars" id="ev-perf-bars"></div>
        <div class="ev-perf-foot" id="ev-perf-foot"></div>
      </div>

      <div class="ev-shield-banner" id="ev-shield-banner" data-tip-pos="top"></div>
      <div class="ev-mini-posters" id="ev-posters"></div>
    </div>
  </main>
</div>

<div id="ev-float-tip" class="ev-float-tip" role="tooltip"></div>
<script id="ev-boot-json" type="application/json">${safeJson}</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>
`;
}
