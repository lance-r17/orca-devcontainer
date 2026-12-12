import {
  CANONICAL_PATTERN_ORDER,
  CANONICAL_TOPOLOGIES,
  SCENARIO_I18N,
  type CanonicalArch,
  type CanonicalEngine,
  type CanonicalNode,
  type CanonicalPatternKey,
  type CanonicalTopologySpec,
} from '../data/bot-playbook';
import type { SiteLocale } from '../utils/paths';

export interface ScenarioSelectionState {
  surface: 'single' | 'disjoint' | 'coupled' | 'sweep';
  channel: 'local' | 'cron' | 'external';
  risk: 'low' | 'medium' | 'high';
}

export interface ScenarioRecommendation {
  key: CanonicalPatternKey;
  ceremony: string;
  pitfall: {
    en: string;
    'zh-cn': string;
  };
}

export function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sharedSvgDefs(uid: string): string {
  return (
    `<clipPath id="sc-hclip-${uid}"><circle cx="0" cy="0" r="21.2"/></clipPath>` +
    `<radialGradient id="sc-hbg-a-${uid}" cx="38%" cy="32%" r="72%">` +
    '<stop offset="0%" stop-color="#6b3410"/><stop offset="56%" stop-color="#28161a"/><stop offset="100%" stop-color="#0d0b14"/>' +
    '</radialGradient>' +
    `<linearGradient id="sc-hskin-a-${uid}" x1="0" y1="0" x2="1" y2="0.25">` +
    '<stop offset="0%" stop-color="#fde4c8"/><stop offset="52%" stop-color="#f2c49b"/><stop offset="100%" stop-color="#ce8b5f"/>' +
    '</linearGradient>' +
    `<linearGradient id="sc-hblazer-${uid}" x1="0" y1="0" x2="0" y2="1">` +
    '<stop offset="0%" stop-color="#293548"/><stop offset="100%" stop-color="#0f172a"/>' +
    '</linearGradient>' +
    `<radialGradient id="sc-medallion-${uid}" cx="50%" cy="40%" r="60%">` +
    '<stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#090d1a"/>' +
    '</radialGradient>' +
    `<linearGradient id="sc-visor-${uid}" x1="0" y1="0" x2="1" y2="0">` +
    '<stop offset="0%" stop-color="#a855f7"/><stop offset="50%" stop-color="#ec4899"/><stop offset="100%" stop-color="#38bdf8"/>' +
    '</linearGradient>' +
    `<linearGradient id="sc-agy-${uid}" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse">` +
    '<stop offset="0%" stop-color="#38bdf8"/><stop offset="50%" stop-color="#6366f1"/><stop offset="100%" stop-color="#f43f5e"/>' +
    '</linearGradient>'
  );
}

export function renderHumanPortraitSvg(uid: string): string {
  const bgId = `sc-hbg-a-${uid}`;
  const clip = `clip-path="url(#sc-hclip-${uid})"`;

  return (
    `<g ${clip}>` +
    `<circle cx="0" cy="0" r="22" fill="url(#${bgId})"/>` +
    '<circle cx="-7" cy="-9" r="14" fill="#fbbf24" fill-opacity="0.14"/>' +
    /* Dark Back Hair Contour */
    '<path d="M-8.7,-5.2 C-9.2,-13.6 -4.6,-17.4 0.3,-17.4 C5.4,-17.4 9.2,-13.6 8.7,-5.2 Z" fill="#181412"/>' +
    /* Structured Architectural Blazer + Crisp Collar + Gold Lapel Pin */
    `<path d="M-20.5,23 L-18.8,14.8 C-17.0,10.6 -11.4,8.6 -4.8,8.1 H4.8 C11.4,8.6 17.0,10.6 18.8,14.8 L20.5,23 Z" fill="url(#sc-hblazer-${uid})" stroke="#475569" stroke-width="0.65"/>` +
    /* Crisp White Dress Shirt V & Dark Architectural Tie */
    '<polygon points="-4.6,8.1 4.6,8.1 2.2,22.4 -2.2,22.4" fill="#f8fafc"/>' +
    '<polygon points="-1.4,9.6 1.4,9.6 2.1,22.4 -2.1,22.4" fill="#0f172a"/>' +
    '<line x1="-1.1" y1="15.0" x2="1.2" y2="12.8" stroke="#fbbf24" stroke-width="0.8"/>' +
    /* Blazer Notched Lapels with Stitch Highlight */
    '<path d="M-5.2,8.1 L-9.6,13.6 L-6.4,15.6 L-2.2,22.4 L-1.2,11.6 Z" fill="#334155" stroke="#64748b" stroke-width="0.45" stroke-linejoin="round"/>' +
    '<path d="M5.2,8.1 L9.6,13.6 L6.4,15.6 L2.2,22.4 L1.2,11.6 Z" fill="#1e293b" stroke="#475569" stroke-width="0.45" stroke-linejoin="round"/>' +
    /* Crisp Shirt Collar Wings & Gold Sovereign Lapel Pin */
    '<polygon points="-4.5,7.4 -1.4,11.4 0,9.5" fill="#ffffff" stroke="#cbd5e1" stroke-width="0.45"/>' +
    '<polygon points="4.5,7.4 1.4,11.4 0,9.5" fill="#e2e8f0" stroke="#cbd5e1" stroke-width="0.45"/>' +
    '<polygon points="-7.0,13.4 -6.0,12.4 -5.0,13.4 -6.0,14.4" fill="#fbbf24"/>' +
    /* Neck & Sculpted Chin Shadow */
    '<path d="M-3.3,3.5 H3.3 V9.1 C1.8,10.2 -1.8,10.2 -3.3,9.1 Z" fill="#d8976a"/>' +
    '<path d="M-3.3,3.5 Q0,7.2 3.3,3.5 L3.3,6.6 Q0,8.2 -3.3,6.4 Z" fill="#9e5d38" fill-opacity="0.72"/>' +
    /* Ears */
    '<path d="M-7.9,-4.1 C-9.6,-4.1 -9.8,-0.8 -7.9,0.2 Z" fill="#efc39b" stroke="#c07e54" stroke-width="0.48"/>' +
    '<path d="M7.9,-4.1 C9.6,-4.1 9.8,-0.8 7.9,0.2 Z" fill="#cc895d" stroke="#9e5d38" stroke-width="0.48"/>' +
    /* Sculpted Executive Face Contour */
    `<path d="M-8.0,-6.4 C-8.1,-12.5 -4.2,-15.2 0,-15.2 C4.2,-15.2 8.1,-12.5 8.0,-6.4 C8.0,-2.0 7.1,0.9 4.4,3.7 C2.7,5.4 1.2,6.1 0,6.1 C-1.2,6.1 -2.7,5.4 -4.4,3.7 C-7.1,0.9 -8.0,-2.0 -8.0,-6.4 Z" fill="url(#sc-hskin-a-${uid})"/>` +
    '<path d="M3.0,-6.4 C6.1,-3.8 6.8,0.5 3.4,3.8 L0.2,5.9 C1.8,5.6 3.5,4.3 4.7,2.6 C7.1,0.1 7.8,-2.8 7.8,-6.4 Z" fill="#b46e46" fill-opacity="0.32"/>' +
    /* Eyebrows */
    '<path d="M-5.7,-6.5 Q-3.5,-7.6 -1.3,-6.4" fill="none" stroke="#29201c" stroke-width="1.15" stroke-linecap="round"/>' +
    '<path d="M1.3,-6.4 Q3.5,-7.6 5.7,-6.5" fill="none" stroke="#29201c" stroke-width="1.15" stroke-linecap="round"/>' +
    /* Vivid Clear Eyes */
    '<ellipse cx="-3.4" cy="-3.5" rx="1.65" ry="1.15" fill="#ffffff"/>' +
    '<ellipse cx="3.4" cy="-3.5" rx="1.65" ry="1.15" fill="#ffffff"/>' +
    '<circle cx="-3.3" cy="-3.5" r="0.95" fill="#1e293b"/><circle cx="3.3" cy="-3.5" r="0.95" fill="#1e293b"/>' +
    '<circle cx="-3.6" cy="-3.85" r="0.34" fill="#ffffff"/><circle cx="3.0" cy="-3.85" r="0.34" fill="#ffffff"/>' +
    /* Sleek Titanium-Gold Half-Rim Architectural Eyewear */
    '<rect x="-6.6" y="-5.6" width="5.6" height="4.0" rx="1.3" fill="rgba(125,211,252,0.12)" stroke="#fbbf24" stroke-width="0.45" stroke-opacity="0.45"/>' +
    '<rect x="1.0" y="-5.6" width="5.6" height="4.0" rx="1.3" fill="rgba(125,211,252,0.12)" stroke="#fbbf24" stroke-width="0.45" stroke-opacity="0.45"/>' +
    '<path d="M-6.8,-4.7 Q-6.8,-5.7 -5.6,-5.7 H-1.4 Q-0.9,-5.7 -0.8,-4.9 M0.8,-4.9 Q0.9,-5.7 1.4,-5.7 H5.6 Q6.8,-5.7 6.8,-4.7" fill="none" stroke="#fde68a" stroke-width="1.15" stroke-linecap="round"/>' +
    '<path d="M-1.0,-4.6 Q0,-5.2 1.0,-4.6" fill="none" stroke="#fbbf24" stroke-width="1.1" stroke-linecap="round"/>' +
    '<line x1="-5.6" y1="-2.4" x2="-4.0" y2="-4.9" stroke="#ffffff" stroke-width="0.55" stroke-opacity="0.48" stroke-linecap="round"/>' +
    '<line x1="2.0" y1="-2.4" x2="3.6" y2="-4.9" stroke="#ffffff" stroke-width="0.55" stroke-opacity="0.48" stroke-linecap="round"/>' +
    /* Nose Bridge & Calm Smile */
    '<path d="M-0.2,-3.6 L-0.7,-0.4 L0.8,-0.1" fill="none" stroke="#a6643c" stroke-width="0.82" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M-2.2,2.1 Q0,3.4 2.2,2.0" fill="none" stroke="#854528" stroke-width="1.0" stroke-linecap="round"/>' +
    /* Refined Side-Parted Architectural Hair + Crown Sheen */
    '<path d="M-8.5,-5.8 C-9.2,-12.8 -5.0,-16.8 0.5,-17.0 C5.8,-17.0 9.4,-13.0 8.5,-5.6 C7.1,-8.7 4.4,-10.2 1.2,-10.3 C-2.2,-11.0 -6.0,-9.8 -8.5,-5.8 Z" fill="#1c1917"/>' +
    '<path d="M-5.4,-13.4 C-1.8,-15.6 2.8,-15.4 5.8,-12.8" fill="none" stroke="#856e57" stroke-width="1.05" stroke-linecap="round"/>' +
    '<path d="M-2.4,-11.4 C0,-12.4 3.4,-12.0 5.6,-10.4" fill="none" stroke="#3c332d" stroke-width="0.9" stroke-linecap="round"/>' +
    '</g>'
  );
}

export function renderHumanHaloBack(cx: number, cy: number, r: number, isSel: boolean, uid: string): string {
  const bezelC = isSel ? '#ffffff' : '#fbbf24';
  const sw = isSel ? 2.6 : 1.75;
  const glow = isSel ? `filter="url(#sc-glow-${uid})"` : '';
  const hr = r + 6;
  const pips = [
    `${cx},${cy - hr - 3} ${cx + 3},${cy - hr} ${cx},${cy - hr + 3} ${cx - 3},${cy - hr}`,
    `${cx + hr + 3},${cy} ${cx + hr},${cy + 3} ${cx + hr - 3},${cy} ${cx + hr},${cy - 3}`,
    `${cx - hr - 3},${cy} ${cx - hr},${cy + 3} ${cx - hr + 3},${cy} ${cx - hr},${cy - 3}`,
  ];
  return (
    `<circle cx="${cx}" cy="${cy}" r="${hr}" fill="none" stroke="#fbbf24" stroke-opacity="0.52" stroke-width="1.35" stroke-dasharray="4 3"/>` +
    pips.map((p) => `<polygon points="${p}" fill="#fbbf24"/>`).join('') +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#0d0b14" stroke="${bezelC}" stroke-width="${sw}" ${glow}/>`
  );
}

export function botAvatarSvg(arch: CanonicalArch, color: string, uid: string): string {
  switch (arch) {
    case 'hub':
      return (
        `<path d="M-2,-22 L0,-28 L2,-22" fill="${color}"/>` +
        `<path d="M-16,10 V-4 C-16,-14 -9,-20 0,-20 C9,-20 16,-14 16,-4 V10 C16,14 12,17 8,17 H-8 C-12,17 -16,14 -16,10 Z" fill="#172554" stroke="${color}" stroke-width="1.7"/>` +
        `<rect x="-20" y="-5" width="4" height="12" rx="2" fill="${color}"/><rect x="16" y="-5" width="4" height="12" rx="2" fill="${color}"/>` +
        '<path d="M-12,-4 H12 C13,3 8,7 0,7 C-8,7 -13,3 -12,-4 Z" fill="#06b6d4" stroke="#cffafe" stroke-width="1.1"/>' +
        '<path d="M-6,12 H6" stroke="#fde68a" stroke-width="2" stroke-linecap="round"/>'
      );
    case 'strategist':
      return (
        `<path d="M-14,12 V-2 C-14,-13 -8,-18 0,-18 C8,-18 14,-13 14,-2 V12 Z" fill="#1f2937" stroke="${color}" stroke-width="1.6"/>` +
        '<rect x="-10" y="-7" width="20" height="8" rx="4" fill="#0f172a" stroke="#475569" stroke-width="1"/>' +
        `<circle cx="4" cy="-3" r="6" fill="none" stroke="${color}" stroke-width="1.9"/>` +
        '<circle cx="4" cy="-3" r="2.3" fill="#fde68a"/><circle cx="-5" cy="-3" r="1.8" fill="#94a3b8"/>' +
        `<path d="M0,-18 V-24 M-5,-22 L5,-22" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`
      );
    case 'creator':
      return (
        `<path d="M-8,-15 L-13,-24 M8,-15 L13,-24" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>` +
        `<rect x="-15" y="-15" width="30" height="28" rx="13" fill="#1e1b4b" stroke="${color}" stroke-width="1.6"/>` +
        `<path d="M-12,-4 Q0,-10 12,-4 Q10,6 0,6 Q-10,6 -12,-4 Z" fill="url(#sc-visor-${uid})"/>` +
        '<polygon points="-5,-2 -3.5,-5 -2,-2 1,-0.5 -2,1 -3.5,4 -5,1 -8,-0.5" fill="#ffffff"/>' +
        '<polygon points="5,-2 6.2,-4.5 7.4,-2 9.8,-0.8 7.4,0.4 6.2,2.8 5,0.4 2.6,-0.8" fill="#ffffff"/>'
      );
    case 'builder':
      return (
        `<polygon points="-11,-17 11,-17 16,-9 16,12 10,16 -10,16 -16,12 -16,-9" fill="#064e3b" stroke="${color}" stroke-width="1.7" stroke-linejoin="round"/>` +
        `<rect x="-12" y="-7" width="24" height="12" rx="3" fill="#020617" stroke="${color}" stroke-width="1.2"/>` +
        '<path d="M-8,-3.5 L-3.5,-1 L-8,1.5" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<line x1="-0.5" y1="2" x2="7.5" y2="2" stroke="#6ee7b7" stroke-width="2" stroke-linecap="round"/>' +
        '<line x1="-6" y1="10" x2="6" y2="10" stroke="#34d399" stroke-width="1.5" stroke-dasharray="2 2"/>'
      );
    case 'auditor':
      return (
        `<path d="M0,-22 L5,-15 L-5,-15 Z" fill="${color}"/>` +
        `<rect x="-15" y="-15" width="30" height="29" rx="9" fill="#2a121c" stroke="${color}" stroke-width="1.7"/>` +
        `<path d="M-12,-4 L-2,-2 L-2,4 L-12,2 Z" fill="${color}"/><path d="M12,-4 L2,-2 L2,4 L12,2 Z" fill="#fbbf24"/>` +
        '<path d="M-7,9 H7" stroke="#fda4af" stroke-width="1.7" stroke-linecap="round"/>'
      );
    case 'challenger':
      return (
        `<polygon points="0,-16 16,0 10,12 -10,12 -16,0" fill="#1c1917" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>` +
        '<line x1="-11" y1="0" x2="11" y2="0" stroke="#fb7185" stroke-width="3" stroke-linecap="round"/>' +
        '<circle cx="0" cy="0" r="2.4" fill="#ffffff"/>'
      );
    case 'researcher':
      return (
        `<line x1="0" y1="-19" x2="0" y2="-25" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/>` +
        '<circle cx="0" cy="-25" r="2.2" fill="#fde68a"/>' +
        `<rect x="-15" y="-17" width="30" height="31" rx="14" fill="#0c4a6e" stroke="${color}" stroke-width="1.7"/>` +
        '<ellipse cx="0" cy="-2" rx="11" ry="8" fill="#020617" stroke="#7dd3fc" stroke-width="1.2"/>' +
        '<circle cx="-4" cy="-2" r="2.2" fill="#38bdf8"/><circle cx="4" cy="-2" r="2.2" fill="#38bdf8"/>'
      );
    case 'sentinel':
      return (
        `<path d="M-13,-10 A15,15 0 0 1 13,-10" fill="none" stroke="${color}" stroke-width="1.4" stroke-dasharray="3 2"/>` +
        `<circle cx="0" cy="1" r="14" fill="#064e3b" stroke="${color}" stroke-width="1.7"/>` +
        '<circle cx="0" cy="1" r="6.5" fill="#020617" stroke="#6ee7b7" stroke-width="1.4"/>' +
        '<circle cx="0" cy="1" r="2.8" fill="#34d399"/>'
      );
    case 'frontdesk':
      return (
        `<path d="M-17,2 V-3 C-17,-14 -9,-20 0,-20 C9,-20 17,-14 17,-3 V2" fill="none" stroke="${color}" stroke-width="2"/>` +
        `<rect x="-20" y="-4" width="5" height="12" rx="2.5" fill="${color}"/><rect x="15" y="-4" width="5" height="12" rx="2.5" fill="${color}"/>` +
        '<rect x="-14" y="-13" width="28" height="25" rx="11" fill="#1e1b4b" stroke="#c4b5fd" stroke-width="1.4"/>' +
        '<path d="M-9,-1 H-4 L-1,-5 L2,4 L5,-1 H9" fill="none" stroke="#22d3ee" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    case 'precheck':
      return (
        `<polygon points="0,-13 13,0 0,13 -13,0" fill="#0f172a" stroke="${color}" stroke-width="1.7"/>` +
        `<text x="0" y="3.8" text-anchor="middle" font-size="9.5" font-weight="800" font-family="var(--vm-font-mono, ui-monospace, monospace)" fill="${color}">0T</text>`
      );
    case 'sandbox':
      return (
        `<polygon points="0,-11 10,-5.5 10,5.5 0,11 -10,5.5 -10,-5.5" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="1.6"/>` +
        `<circle cx="-4" cy="-2" r="2" fill="${color}"/><circle cx="4" cy="2" r="2" fill="#f8fafc"/>` +
        `<path d="M-4,-2 L4,2" stroke="${color}" stroke-width="1.5"/>`
      );
    case 'subagents':
      return (
        `<circle cx="-5" cy="-4" r="5" fill="none" stroke="${color}" stroke-width="1.5"/><circle cx="5" cy="4" r="5" fill="none" stroke="#67e8f9" stroke-width="1.5"/>` +
        `<circle cx="-5" cy="-4" r="1.8" fill="${color}"/><circle cx="5" cy="4" r="1.8" fill="#67e8f9"/>`
      );
    case 'gate':
    case 'human':
      return renderHumanPortraitSvg(uid);
    case 'quiet':
      return (
        `<circle cx="0" cy="0" r="12" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="1.7"/>` +
        '<polyline points="-5,0.5 -1.5,4.2 6,-4" fill="none" stroke="#6ee7b7" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    default:
      return (
        `<circle cx="-6" cy="0" r="3" fill="${color}"/><circle cx="6" cy="-5" r="2.6" fill="#f8fafc"/><circle cx="6" cy="5" r="2.6" fill="#f8fafc"/>` +
        `<path d="M-3,-1 L4,-4 M-3,1 L4,4" stroke="${color}" stroke-width="1.6"/>`
      );
  }
}

export function miniEngineSatellite(engine: CanonicalEngine, cx: number, cy: number, uid: string): string {
  if (engine === 'human') {
    return (
      `<g transform="translate(${cx},${cy})">` +
      '<circle cx="0" cy="0" r="12" fill="#1c1104" stroke="#fbbf24" stroke-width="1.45"/>' +
      '<polyline points="-4.5,0.5 -1.2,3.8 5,-3.6" fill="none" stroke="#fde68a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<title>Human Sovereign Sign-Off</title>' +
      '</g>'
    );
  }
  if (engine !== 'agy' && engine !== 'pi') return '';
  const label = engine === 'agy' ? 'agy' : 'pi';
  const bg = engine === 'agy' ? '#0f172a' : '#1c1917';
  const stroke = engine === 'agy' ? '#38bdf8' : '#fbbf24';
  const icon =
    engine === 'agy'
      ? `<path transform="translate(-7,-7) scale(0.58)" d="M12 2c.3 3.4 2.8 6.4 6.2 7.5 1 .3 2 .5 3 .6-1 .2-2 .4-3 .7-3.4 1.1-5.9 4.1-6.2 7.5-.3-3.4-2.8-6.4-6.2-7.5-1-.3-2-.5-3-.7 1-.1 2-.3 3-.6C9.2 8.4 11.7 5.4 12 2Z" fill="url(#sc-agy-${uid})"/>`
      : '<g transform="translate(-6.5,-6.5) scale(0.016)" fill="#fde68a"><path fill-rule="evenodd" d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"/><path d="M517.36 400 H634.72 V634.72 H517.36 Z"/></g>';
  return (
    `<g transform="translate(${cx},${cy})">` +
    `<circle cx="0" cy="0" r="12" fill="${bg}" stroke="${stroke}" stroke-width="1.4"/>` +
    icon +
    `<title>${label}</title></g>`
  );
}

export function renderHumanSpecimenSvg(r: number, showHalo: boolean, uid: string, sizePx: number): string {
  const half = showHalo ? r + 13 : r + 4;
  const vb = `${-half} ${-half} ${half * 2} ${half * 2}`;
  const hScale = (r / 21.2).toFixed(3);
  const satX = Math.round(r * 0.72);
  const satY = -Math.round(r * 0.72);
  const bezelRing = `<circle cx="0" cy="0" r="${r}" fill="none" stroke="#fbbf24" stroke-width="1.75"/>`;
  return (
    `<svg viewBox="${vb}" width="${sizePx}" height="${sizePx}" aria-hidden="true">` +
    `<defs>${sharedSvgDefs(uid)}</defs>` +
    (showHalo ? renderHumanHaloBack(0, 0, r, false, uid) : `<circle cx="0" cy="0" r="${r}" fill="#090d1a"/>`) +
    `<g transform="scale(${hScale})">${renderHumanPortraitSvg(uid)}</g>` +
    bezelRing +
    (showHalo ? miniEngineSatellite('human', satX, satY, uid) : '') +
    '</svg>'
  );
}

function perimeterPt(n: CanonicalNode, tx: number, ty: number): { x: number; y: number } {
  const dx = tx - n.cx;
  const dy = ty - n.cy;
  const dist = Math.max(1, Math.hypot(dx, dy));
  const rad = n.r + 4;
  return { x: n.cx + (dx / dist) * rad, y: n.cy + (dy / dist) * rad };
}

function renderShapeBack(n: CanonicalNode, isSel: boolean, uid: string): string {
  const strokeC = isSel ? '#ffffff' : n.color;
  const sw = isSel ? 2.6 : 1.7;
  const glow = isSel ? `filter="url(#sc-glow-${uid})"` : '';
  if (n.shape === 'human_halo') {
    return renderHumanHaloBack(n.cx, n.cy, n.r, isSel, uid);
  }
  if (n.shape === 'hex') {
    const rx = n.r + 4;
    const ry = n.r;
    const pts: string[] = [];
    for (let i = 0; i < 6; i++) {
      const ang = (Math.PI / 3) * i;
      pts.push(`${(n.cx + rx * Math.cos(ang)).toFixed(1)},${(n.cy + ry * Math.sin(ang)).toFixed(1)}`);
    }
    return `<polygon points="${pts.join(' ')}" fill="rgba(15, 23, 42, 0.7)" stroke="${strokeC}" stroke-width="${sw}" stroke-dasharray="5 3" ${glow}/>`;
  }
  const outer = `<circle cx="${n.cx}" cy="${n.cy}" r="${n.r + 5}" fill="none" stroke="${n.color}" stroke-opacity="0.32" stroke-width="1.2" stroke-dasharray="${n.arch === 'hub' ? '6 4' : 'none'}"/>`;
  const inner = `<circle cx="${n.cx}" cy="${n.cy}" r="${n.r}" fill="url(#sc-medallion-${uid})" stroke="${strokeC}" stroke-width="${sw}" ${glow}/>`;
  return outer + inner;
}

export function renderOrbitalSvg(
  topo: CanonicalTopologySpec,
  locale: SiteLocale,
  selId: string,
  attrName: string,
  uid: string,
): string {
  const w = 960;
  const h = 450;
  const map: Record<string, CanonicalNode> = {};
  for (const n of topo.nodes) {
    map[n.id] = n;
  }

  let orbitsSvg = '';
  for (const o of topo.orbits) {
    orbitsSvg +=
      `<ellipse cx="${o.cx}" cy="${o.cy}" rx="${o.rx}" ry="${o.ry}" fill="none" stroke="${o.color}" stroke-opacity="0.28" stroke-width="1.6" stroke-dasharray="6 6"/>` +
      `<ellipse cx="${o.cx}" cy="${o.cy}" rx="${o.rx - 14}" ry="${o.ry - 14}" fill="none" stroke="${o.color}" stroke-opacity="0.14" stroke-width="1"/>`;
  }

  let zonesSvg = '';
  for (const z of topo.zones) {
    zonesSvg +=
      '<g>' +
      `<rect x="${z.x}" y="${z.y}" width="${z.w}" height="${z.h}" rx="20" fill="${z.color}" fill-opacity="0.045" stroke="${z.color}" stroke-opacity="0.36" stroke-width="1.2" stroke-dasharray="6 4"/>` +
      `<text x="${z.x + 14}" y="${z.y + 17}" font-size="9.5" font-weight="700" letter-spacing="0.07em" font-family="var(--vm-font-mono, ui-monospace, 'Noto Sans SC Variable', sans-serif)" fill="${z.color}">${esc(z.label[locale])}</text>` +
      '</g>';
  }

  let edgesSvg = '';
  for (const e of topo.edges) {
    const a = map[e.from];
    const b = map[e.to];
    if (!a || !b) continue;
    const p1 = perimeterPt(a, b.cx, b.cy);
    const p2 = perimeterPt(b, a.cx, a.cy);
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const c = e.curve || 0;
    const mx = (p1.x + p2.x) / 2 + nx * c;
    const my = (p1.y + p2.y) / 2 + ny * c;
    const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    const t = e.labelT ?? 0.5;
    const omt = 1 - t;
    const lx = omt * omt * p1.x + 2 * omt * t * mx + t * t * p2.x;
    const ly = omt * omt * p1.y + 2 * omt * t * my + t * t * p2.y;
    const lw = Math.max(46, e.label.length * 6.4 + 14);

    edgesSvg +=
      '<g>' +
      `<path d="${d}" fill="none" stroke="${e.color}" stroke-width="2" stroke-opacity="0.72" ${e.dashed ? 'stroke-dasharray="5 4"' : ''} marker-end="url(#sc-arrow-${uid})"/>` +
      (e.dashed ? '' : `<path d="${d}" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-opacity="0.5" class="sc-pulse"/>`) +
      `<rect data-sc-edge-pill="${esc(`${e.from}->${e.to}`)}" x="${(lx - lw / 2).toFixed(1)}" y="${(ly - 9).toFixed(1)}" width="${lw.toFixed(1)}" height="18" rx="9" fill="#070810" stroke="${e.color}" stroke-opacity="0.65" stroke-width="1"/>` +
      `<text x="${lx.toFixed(1)}" y="${(ly + 3.2).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" font-family="var(--vm-font-mono, ui-monospace, 'Noto Sans SC Variable', sans-serif)" fill="#f8fafc">${esc(e.label)}</text>` +
      '</g>';
  }

  let nodesSvg = '';
  for (const n of topo.nodes) {
    const isSel = n.id === selId;
    const py = n.cy + n.r - 4;
    const px = n.cx - n.pw / 2;
    const satX = n.cx + Math.round(n.r * 0.72);
    const satY = n.cy - Math.round(n.r * 0.72);
    const isHuman = n.arch === 'gate' || n.arch === 'human';
    const scale = isHuman ? (n.r / 21.2).toFixed(3) : n.r >= 40 ? '1.15' : n.r <= 28 ? '0.85' : '1.0';
    const topBezel = isHuman
      ? `<circle cx="${n.cx}" cy="${n.cy}" r="${n.r}" fill="none" stroke="${isSel ? '#ffffff' : '#fbbf24'}" stroke-width="${isSel ? 2.6 : 1.75}"/>`
      : '';

    nodesSvg +=
      `<g class="sc-node" ${attrName}="${esc(n.id)}" tabindex="0" role="button" aria-pressed="${isSel ? 'true' : 'false'}" aria-label="${esc(n.title[locale])}">` +
      renderShapeBack(n, isSel, uid) +
      `<g transform="translate(${n.cx},${n.cy}) scale(${scale})">${botAvatarSvg(n.arch, n.color, uid)}</g>` +
      topBezel +
      miniEngineSatellite(n.engine, satX, satY, uid) +
      `<rect data-sc-node-badge="${esc(n.id)}" x="${px}" y="${py}" width="${n.pw}" height="${n.ph}" rx="11" fill="rgba(11, 15, 28, 0.92)" stroke="${isSel ? '#ffffff' : n.color}" stroke-opacity="${isSel ? '0.95' : '0.6'}" stroke-width="${isSel ? '1.6' : '1.1'}"/>` +
      `<text x="${n.cx}" y="${py + 15}" text-anchor="middle" font-size="11.5" font-weight="700" font-family="var(--vm-font-sans, 'Noto Sans SC Variable', sans-serif)" fill="#f8fafc">${esc(n.title[locale])}</text>` +
      `<text x="${n.cx}" y="${py + 29}" text-anchor="middle" font-size="9.3" font-family="var(--vm-font-mono, ui-monospace, 'Noto Sans SC Variable', sans-serif)" fill="#94a3b8">${esc(n.sub[locale])}</text>` +
      '</g>';
  }

  return (
    `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Style C Orbital Diagram">` +
    '<defs>' +
    sharedSvgDefs(uid) +
    `<filter id="sc-glow-${uid}" x="-25%" y="-25%" width="150%" height="150%">` +
    '<feGaussianBlur stdDeviation="4" result="blur"/>' +
    '<feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>' +
    '</filter>' +
    `<marker id="sc-arrow-${uid}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">` +
    '<path d="M 0 1.2 L 9.5 5 L 0 8.8 Z" fill="#cbd5e1"/>' +
    '</marker>' +
    '</defs>' +
    zonesSvg +
    orbitsSvg +
    edgesSvg +
    nodesSvg +
    '</svg>'
  );
}

export function renderSpotlightHtml(
  topo: CanonicalTopologySpec,
  locale: SiteLocale,
  selId: string,
  uid: string,
): string {
  const n = topo.nodes.find((x) => x.id === selId) || topo.nodes[0];
  const isHuman = n.engine === 'human' || n.arch === 'gate' || n.arch === 'human';
  const avatarInner = isHuman
    ? renderHumanSpecimenSvg(21.2, false, uid, 52)
    : `<svg viewBox="-22 -24 44 44" width="34" height="34" aria-hidden="true"><defs>${sharedSvgDefs(uid)}</defs>${botAvatarSvg(n.arch, n.color, uid)}</svg>`;
  const spotBg = isHuman ? 'background:#090d1a;border:1.8px solid #fbbf24;' : '';
  return (
    '<div class="sc-spot-left">' +
    `<div class="sc-spot-avatar" style="${spotBg}">${avatarInner}</div>` +
    '<div style="min-width:0;flex:1;">' +
    `<div class="sc-spot-name">${esc(n.title[locale])} · ${esc(n.sub[locale])}</div>` +
    `<div class="sc-spot-desc">${esc(n.detail[locale])}</div>` +
    '</div>' +
    '</div>' +
    `<div class="sc-spot-tags">${(n.tags || []).map((tg) => `<span class="sc-chip">${esc(tg)}</span>`).join('')}</div>`
  );
}

export function renderPickerHtml(
  locale: SiteLocale,
  activeKey: CanonicalPatternKey,
  recommendedKey?: CanonicalPatternKey,
  idPrefix = `sc-${locale}`,
): string {
  const recLabel = SCENARIO_I18N[locale].recTag;
  const panelId = `${idPrefix}-panel`;
  return CANONICAL_PATTERN_ORDER.map((k, idx) => {
    const t = CANONICAL_TOPOLOGIES[k];
    const uid = `pk-${idx}`;
    const isRec = recommendedKey === k;
    const isActive = k === activeKey;
    const tabId = `${idPrefix}-tab-${k.toLowerCase()}`;
    return (
      `<button type="button" role="tab" id="${esc(tabId)}" aria-controls="${esc(panelId)}" aria-selected="${isActive ? 'true' : 'false'}" tabindex="${isActive ? '0' : '-1'}" class="sc-pick-btn${isRec ? ' is-recommended' : ''}" data-t="${k}" title="${esc(t.name[locale])}">` +
      '<div class="sc-pick-top">' +
      `<span class="sc-mini-orb"><svg viewBox="-22 -24 44 44" width="18" height="18" aria-hidden="true"><defs>${sharedSvgDefs(uid)}</defs>${botAvatarSvg(t.tabArch, t.accent, uid)}</svg></span>` +
      '<div class="sc-pick-head-text">' +
      `<span class="sc-pick-name">${esc(t.pickerName[locale])}</span>` +
      `<span class="sc-pick-tag">${esc(t.badge)}</span>` +
      '</div>' +
      '</div>' +
      `<div class="sc-pick-sub">${isRec ? `<span class="sc-pick-rec">${esc(recLabel)} · </span>` : ''}${esc(t.sub[locale])}</div>` +
      '</button>'
    );
  }).join('');
}

export function renderLegendHtml(locale: SiteLocale): string {
  const strings = SCENARIO_I18N[locale];
  const legs: Array<{ arch: CanonicalArch; c: string; k: 'legHub' | 'legBot' | 'legHex' | 'legHuman' }> = [
    { arch: 'hub', c: '#22d3ee', k: 'legHub' },
    { arch: 'creator', c: '#c084fc', k: 'legBot' },
    { arch: 'sandbox', c: '#34d399', k: 'legHex' },
    { arch: 'gate', c: '#fbbf24', k: 'legHuman' },
  ];
  return legs
    .map((l, idx) => {
      const uid = `leg-${idx}`;
      const icon =
        l.arch === 'gate'
          ? renderHumanSpecimenSvg(21.2, false, uid, 19)
          : `<svg viewBox="-20 -22 40 42" width="17" height="17" aria-hidden="true"><defs>${sharedSvgDefs(uid)}</defs>${botAvatarSvg(l.arch, l.c, uid)}</svg>`;
      return `<span class="sc-legend-item">${icon}<span>${esc(strings[l.k])}</span></span>`;
    })
    .join('');
}

export function pickRecommendedKey(selState: ScenarioSelectionState): ScenarioRecommendation {
  const { surface: s, channel: c, risk: r } = selState;
  const ceremony =
    r === 'high'
      ? 'HIGH · Challenger + Rollback + Gate 2'
      : r === 'medium'
        ? 'MEDIUM · UI Challenger + Gate 2'
        : 'LOW · Fast Audit + Gate 2';

  if (s === 'sweep' || (s === 'single' && c === 'cron')) {
    return {
      key: 'D',
      ceremony,
      pitfall: {
        'zh-cn':
          '避坑准则：切勿让哨兵直接 git push 或连开 10 张小卡；全部漂移收敛至 1 张 Needs you Digest，授权后再入队。',
        en: 'Guardrail: Never let a sweep bot push commits or open 10 noisy cards; consolidate all findings onto 1 Needs you Digest.',
      },
    };
  }
  if (c === 'external') {
    return {
      key: 'E',
      ceremony,
      pitfall: {
        'zh-cn':
          '避坑准则：在同一唤醒线程内严禁同时使用 bot reply 与 gh/slack 发第二次评论；模糊线索直接派只读调查 Worker。',
        en: 'Guardrail: Never double-post with gh/slack inside a woken thread; always dispatch investigating workers rather than stalling reporters.',
      },
    };
  }
  if (s === 'coupled') {
    return {
      key: 'C',
      ceremony,
      pitfall: {
        'zh-cn':
          '避坑准则：UI -> Systems 接力严禁 git checkout -B（必须 fetch + reset --hard）；Audit 最多 3 轮硬熔断！',
        en: "Guardrail: Systems Builder must fetch + hard-reset onto Creator's branch (never checkout -B); cap Audit REVISE loops at 3 rounds.",
      },
    };
  }
  if (s === 'disjoint' || (s === 'single' && r === 'high')) {
    return {
      key: 'B',
      ceremony,
      pitfall: {
        'zh-cn':
          '避坑准则：目录围栏需写入 SOUL 与 --precheck；当跨引擎 Auditor 池 429 耗尽时挂 Waiting + --once --by，绝不自审。',
        en: 'Guardrail: Enforce directory fences in SOUL & --precheck; if audit pool hits 429, park Waiting + --once --by instead of self-auditing.',
      },
    };
  }
  return {
    key: 'A',
    ceremony,
    pitfall: {
      'zh-cn':
        '避坑准则：切忌用 5-Bot 工厂杀鸡用牛刀——先用 Oxlint/单测做好确定性反压，再隔离给 1 个 child Worker 即可。',
      en: 'Guardrail: Avoid 5-bot swarm overhead on simple utilities—pair deterministic tests with 1 isolated child-worktree worker.',
    },
  };
}
