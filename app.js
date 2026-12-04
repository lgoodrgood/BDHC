'use strict';

// Application state and shared data
const D = window.EAGLE_DATA,
    $ = id => document.getElementById(id),
    svg = $('map'),
    NS = 'http://www.w3.org/2000/svg';
const mapStands = D.stands.filter(s => s.id !== 's03');
const tower = mapStands.find(s => s.name.trim().toLowerCase() === 'tower');
D.stands = mapStands.filter(s => s !== tower);
const cloud = window.ATLAS_CLOUD, byId = new Map(mapStands.map(s => [s.id, s]));
const originalStandNames = new Map(mapStands.map(s => [s.id, s.name]));
const stackedMap = matchMedia('(max-width: 760px)');
let standNamesAvailable = cloud.initialStandNames !== null;
applyStandNames(cloud.initialStandNames);

let species = 'deer',
    selected = null,
    mode = 'adaptive',
    logs = cloud.initialLogs.filter(r => byId.has(r.stand)),
    editing = null,
    toastTimer,
    busy = false;

// Formatting, validation and record permissions
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pct = x => x == null ? '—' : `${(x * 100).toFixed(1)}%`;
const num = x => x == null ? '—' : (x * 100).toFixed(1);
const dateNow = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function toast(t) {
    $('toast').textContent = t;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3500);
}

// Outcome is independent of whether a full hunt or only a harvest was recorded.
const outcomeLabels = {
    harvested: 'Harvested an Animal', unable: 'Unable to Shoot',
    missed: 'Missed Shot', nothing: 'Saw Nothing',
    seen_unknown: 'Saw Animals — Outcome Unknown', unknown: 'Outcome Not Recorded'
};
function huntOutcome(r) {
    if (r.outcome && Object.hasOwn(outcomeLabels, r.outcome)) return r.outcome;
    if (r.harvest > 0) return 'harvested';
    if (r.seen === 0) return 'nothing';
    if (r.seen > 0) return 'seen_unknown';
    return 'unknown';
}
const outcomeLabel = r => outcomeLabels[huntOutcome(r)];
function validOutcome(r) {
    switch (r.outcome) {
        case null: case undefined: return true; // Old records and imports
        case 'harvested': return r.harvest > 0 && (r.seen == null || r.seen >= r.harvest);
        case 'unable': case 'missed': return r.type === 'hunt' && r.harvest === 0 && (r.seen == null || r.seen > 0);
        case 'nothing': return r.type === 'hunt' && r.harvest === 0 && r.seen === 0;
        default: return false;
    }
}

function validate(r) {
    return r && typeof r.id === 'string' && r.id.length > 0 && r.id.length < 150 && byId.has(r.stand)
        && ['deer', 'bear'].includes(r.species)
        && ['hunt', 'harvest'].includes(r.type)
        && typeof r.date === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(r.date)
        && !isNaN(Date.parse(r.date))
        && Number.isInteger(r.harvest)
        && r.harvest >= 0
        && r.harvest <= 100 && (r.type !== 'harvest' || r.harvest > 0) && (r.hours == null || (Number.isFinite(r.hours) && r.hours > 0 && r.hours <= 24)) && (r.seen == null || (Number.isInteger(r.seen) && r.seen >= 0 && r.seen <= 999))
        && typeof r.notes === 'string'
        && r.notes.length <= 1000
        && Number.isFinite(r.updated) && validOutcome(r);
}

function status(t) {
    $('storageStatus').textContent = t;
}

function canEdit(r) {
    return cloud.role === 'admin' || r.owner_id === cloud.user.id;
}

function applyStandNames(rows) {
    const names = new Map((rows ?? []).map(r => [r.stand_id, r.name]));
    for (const stand of mapStands)
        stand.name = names.get(stand.id) ?? originalStandNames.get(stand.id);
}

async function refreshRecords() {
    if (busy)
        return;
    busy = true;
    status('Refreshing shared records…');
    try {
        const [records, standNames] = await Promise.all([cloud.list(), cloud.listStandNames()]);
        logs = records.filter(r => byId.has(r.stand));
        standNamesAvailable = standNames !== null;
        applyStandNames(standNames);
        render();
        status('Shared records up to date');
    }
    catch (e) {
        status('Refresh failed · data may be stale');
        toast(e.message);
    }
    finally {
        busy = false;
    }
}
window.atlasRefresh = refreshRecords;

// Hunt statistics and adaptive rankings
// Encounter records are distinct from harvest records. A null seen count is unknown,
// not zero. A harvest during a sit proves at least one encounter.

function aggregate(rows) {
    const hunts = rows.filter(r => r.type === 'hunt'),
        successful = hunts.filter(r => r.harvest > 0).length,
        seen = hunts.filter(r => r.seen != null),
        encounters = hunts.filter(r => r.seen != null || r.harvest > 0 || ['unable', 'missed'].includes(r.outcome)),
        hits = encounters.filter(r => (r.seen ?? 0) > 0 || r.harvest > 0 || ['unable', 'missed'].includes(r.outcome)).length;
    return {
        n: hunts.length,
        successful,
        total: rows.reduce((t, r) => t + r.harvest, 0),
        historic: rows.filter(r => r.type === 'harvest').reduce((t, r) => t + r.harvest, 0),
        knownSeen: seen.length,
        seen: seen.reduce((t, r) => t + Math.max(r.seen, r.harvest), 0),
        encounterN: encounters.length,
        hits
    };
}
const modelKey = () => mode === 'legacy' ? 'v3' : 'v4';
const peninsulaStandId = 's18';

function calc(sp) {
    const pool = aggregate(logs.filter(r => r.species === sp && r.stand !== tower?.id));
    // Weak neutral regularizer for the camp encounter reference (two hypothetical sits).
    const prior = (pool.hits + 1) / (pool.encounterN + 2),
        harvestPrior = pool.n ? pool.successful / pool.n : null;
    let values = D.stands.map(s => {
        const a = aggregate(logs.filter(r => r.species === sp && r.stand === s.id)),
            habitat = standHabitat(s, sp, modelKey()),
            base = habitat.score,
            expected = a.n ? (a.successful + 5 * harvestPrior) / (a.n + 5) : null,
            expectedEncounter = a.encounterN ? (a.hits + 5 * prior) / (a.encounterN + 5) : null,
            adjust = expectedEncounter == null ? 0 : 30 * (expectedEncounter - prior),
            bonus = Math.min(6, 2 * a.historic);
        return {
            s,
            a,
            base,
            habitatEstimate: habitat.estimate,
            expected,
            expectedEncounter,
            observedEncounter: a.encounterN ? a.hits / a.encounterN : null,
            adjust,
            bonus,
            index: base == null ? null : clamp(base * 100 + adjust + bonus, 0, 100),
            observed: a.n ? a.successful / a.n : null
        };
    });
    values.sort((a, b) => {
        let av = mode !== 'adaptive' ? (a.base == null ? null : a.base * 100) : a.index,
            bv = mode !== 'adaptive' ? (b.base == null ? null : b.base * 100) : b.index;
        return (bv ?? -Infinity) - (av ?? -Infinity) || ((a.s[sp + '_' + modelKey() + '_rank'] ?? 999) - (b.s[sp + '_' + modelKey() + '_rank'] ?? 999)) || a.s.name.localeCompare(b.s.name);
    });
    let rank = 0;
    values.forEach(v => v.rank = v.base == null ? null : ++rank);
    return { values, pool, prior };
}

// SVG map layers and viewport

function element(tag, attr = {}, parent) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attr))
        el.setAttribute(k, v);
    if (parent)
        parent.append(el);
    return el;
}

function drawStatic() {
    const base = $('baseLayer');
    element('rect', { width: D.width, height: D.height, fill: 'url(#missing)' }, base);
    element('image', {
        href: cloud.assets['terrain.png'],
        width: D.width,
        height: D.height,
        preserveAspectRatio: 'none'
    }, base);
    for (const [id, href] of Object.entries(D.forestLayers || {})) {
        const group = $(id);
        if (group)
            element('image', {
                href,
                width: D.width,
                height: D.height,
                preserveAspectRatio: 'none',
                'pointer-events': 'none'
            }, group);
    }
    for (const p of D.water.wetlands)
        element('path', {
            d: p,
            fill: '#8da995',
            'fill-opacity': .78,
            'fill-rule': 'evenodd',
            stroke: '#698e77',
            'stroke-width': .5,
            'vector-effect': 'non-scaling-stroke'
        }, $('wetLayer'));
    for (const p of D.water.waterbodies)
        element('path', {
            d: p,
            fill: '#78a8bf',
            'fill-rule': 'evenodd',
            stroke: '#6696ad',
            'stroke-width': .6,
            'vector-effect': 'non-scaling-stroke'
        }, $('waterLayer'));
    for (const p of D.water.watercourses)
        element('path', {
            d: p,
            fill: 'none',
            stroke: '#568fae',
            'stroke-width': 1.1,
            'vector-effect': 'non-scaling-stroke'
        }, $('waterLayer'));
    if (D.propertyBoundary)
        element('path', {
            d: D.propertyBoundary.path,
            fill: 'none',
            stroke: '#394e42',
            'stroke-width': 2,
            'stroke-linejoin': 'round',
            'vector-effect': 'non-scaling-stroke'
        }, $('parcelLayer'));
    for (const t of D.trails) {
        let el = element('path', {
            d: t.path,
            fill: 'none',
            stroke: '#79563b',
            'stroke-width': 1.6,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'vector-effect': 'non-scaling-stroke'
        }, $('trailLayer'));
        element('title', {}, el).textContent = t.name;
    }
}
let scoutPoint = null, selectedReference = null;
let view, homeFrame, fit, mapWidth, mapHeight, markerGroups = [];
const markerLayer = $('markerLayer'), edgeMarkerLayer = $('edgeMarkerLayer');
const mapOverlays = [...svg.parentElement.querySelectorAll('.maptools, .north, .scale, .legend, .imagery-credit')];

function mapFrame(width, height, overview) {
    const scale = overview
        ? Math.max((D.width + 160) / width, (D.height + 160) / height)
        : Math.min(D.width / width, D.height / height);
    const w = width * scale, h = height * scale;
    return { x: (D.width - w) / 2, y: (D.height - h) / 2, w, h };
}

function centerFrame(frame, x, y, factor = 1) {
    const w = frame.w * factor, h = frame.h * factor;
    return { x: x - w / 2, y: y - h / 2, w, h };
}

function resizeView() {
    const width = svg.clientWidth, height = svg.clientHeight;
    if (!width || !height || (width === mapWidth && height === mapHeight))
        return false;
    const previous = homeFrame;
    const wasOverview = view && view.x === fit.x && view.y === fit.y && view.w === fit.w;
    mapWidth = width;
    mapHeight = height;
    homeFrame = mapFrame(width, height, false);
    fit = mapFrame(width, height, true);
    if (wasOverview)
        view = { ...fit };
    else if (view) {
        const factor = clamp(view.w / previous.w, 1 / 12, fit.w * 2 / homeFrame.w);
        view = centerFrame(homeFrame, view.x + view.w / 2, view.y + view.h / 2, factor);
    }
    else
        view = { ...homeFrame };
    return true;
}

function resetView(overview = false) {
    resizeView();
    view = { ...(overview ? fit : homeFrame) };
    updateView();
}

function edgePositions(markers, width, height, obstacles) {
    // Work in screen pixels so badges and gaps stay the same size at every zoom level.
    const inset = Math.min(29, width / 4, height / 4);
    const spanX = width - 2 * inset, spanY = height - 2 * inset;
    const perimeter = 2 * (spanX + spanY);
    const placed = [];
    const positions = new Map();

    function pointAt(distance) {
        const d = (distance % perimeter + perimeter) % perimeter;
        if (d <= spanX) return { x: inset + d, y: inset };
        if (d <= spanX + spanY) return { x: width - inset, y: inset + d - spanX };
        if (d <= 2 * spanX + spanY) return { x: width - inset - (d - spanX - spanY), y: height - inset };
        return { x: inset, y: height - inset - (d - 2 * spanX - spanY) };
    }

    for (const marker of markers) {
        const dx = marker.x - width / 2, dy = marker.y - height / 2;
        const tx = spanX / 2 / Math.abs(dx), ty = spanY / 2 / Math.abs(dy);
        const t = Math.min(tx, ty);
        const x = spanX / 2 + dx * t, y = spanY / 2 + dy * t;
        let preferred;
        if (ty <= tx)
            preferred = dy < 0 ? x : 2 * spanX + spanY - x;
        else
            preferred = dx > 0 ? spanX + y : perimeter - y;

        const r = marker.radius * .74 + 3;
        const isClear = candidate => obstacles.every(rect =>
            candidate.x + r <= rect.left || candidate.x - r >= rect.right
            || candidate.y + r <= rect.top || candidate.y - r >= rect.bottom)
            && placed.every(p => Math.hypot(candidate.x - p.x, candidate.y - p.y) >= r + p.r);
        let position;
        // Use a second row when a narrow viewport runs out of room at the edge.
        const innerOffset = Math.min(45, spanX / 4, spanY / 4);
        for (const offset of [0, innerOffset]) {
            for (let step = 0; step * 5 <= perimeter / 2 && !position; step++) {
                const distances = step ? [preferred - step * 5, preferred + step * 5] : [preferred];
                position = distances.map(d => {
                    const point = pointAt(d);
                    return {
                        x: point.x + offset * (width - 2 * point.x) / spanX,
                        y: point.y + offset * (height - 2 * point.y) / spanY
                    };
                }).find(isClear);
            }
            if (position)
                break;
        }
        position ??= pointAt(preferred);
        placed.push({ ...position, r });
        positions.set(marker.g, position);
    }
    return positions;
}

function updateView() {
    svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
    const scale = view.w / mapWidth;
    const offscreen = [];
    for (const { g, s, radius } of markerGroups) {
        if (!radius)
            continue;
        const x = (s.x - view.x) / scale, y = (s.y - view.y) / scale;
        if (x < radius || x > mapWidth - radius || y < radius || y > mapHeight - radius)
            offscreen.push({ g, x, y, radius, id: s.id });
    }
    offscreen.sort((a, b) => a.id.localeCompare(b.id));
    let edges = new Map();
    if (offscreen.length) {
        const bounds = svg.getBoundingClientRect();
        const obstacles = mapOverlays.filter(overlay => !overlay.hidden).map(overlay => {
            const rect = overlay.getBoundingClientRect();
            return { left: rect.left - bounds.left, right: rect.right - bounds.left,
                top: rect.top - bounds.top, bottom: rect.bottom - bounds.top };
        });
        edges = edgePositions(offscreen, mapWidth, mapHeight, obstacles);
    }
    const showLabels = $('labelsToggle').checked;
    for (const { g, s, label, radius, description } of markerGroups) {
        const edge = edges.get(g);
        if (radius) {
            const layer = edge ? edgeMarkerLayer : markerLayer;
            if (g.parentNode !== layer) {
                const focused = document.activeElement === g;
                layer.append(g);
                if (focused)
                    g.focus({ preventScroll: true });
            }
            g.setAttribute('aria-label', edge ? `${description}, off screen. Center on stand` : description);
        }
        const x = edge ? view.x + edge.x * scale : s.x;
        const y = edge ? view.y + edge.y * scale : s.y;
        g.setAttribute('transform', `translate(${x} ${y}) scale(${scale * (edge ? .74 : 1)})`);
        label.style.display = showLabels && !edge ? '' : 'none';
    }
    const target = scale * 90;
    const distance = [10, 20, 50, 100, 200, 500, 1000, 2000].reduce((a, b) => Math.abs(b - target) < Math.abs(a - target) ? b : a);
    $('scaleBar').style.width = `${distance / scale}px`;
    $('scaleText').textContent = distance >= 1000 ? `${distance / 1000} km` : `${distance} m`;
    scalePlanMarkers();
}

function zoom(f, px = .5, py = .5) {
    const w = clamp(view.w * f, homeFrame.w / 12, fit.w * 2), h = w * view.h / view.w;
    view.x += (view.w - w) * px;
    view.y += (view.h - h) * py;
    view.w = w;
    view.h = h;
    updateView();
}

function center(s) {
    resizeView();
    view = centerFrame(homeFrame, s.x, s.y, Math.min(1, view.w / homeFrame.w));
    updateView();
}

function color(v) {
    if (v.rank == null)
        return '#898f89';
    return v.rank <= 5 ? '#376c46' : v.rank <= 12 ? '#6c8c50' : '#b87d3c';
}
// Map labels identify stands, not their current habitat ranks or database IDs.
function standAcronyms(stands) {
    const ordered = [...stands].sort((a, b) => a.id.localeCompare(b.id));
    const initials = ordered.map(stand => {
        const words = stand.name.replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
        const label = words.length === 1
            ? Array.from(words[0]).slice(0, 3).join('')
            : words.slice(0, 5).map(word => Array.from(word)[0]).join('');
        return label.toUpperCase() || 'S';
    });
    const reserved = new Set(initials), used = new Set();
    return new Map(ordered.map((stand, index) => {
        const base = initials[index];
        let label = base, suffix = 2;
        while (used.has(label) || (label !== base && reserved.has(label)))
            label = base + suffix++;
        used.add(label);
        return [stand.id, label];
    }));
}

function renderMarkers(values) {
    const acronyms = standAcronyms(D.stands);
    markerLayer.replaceChildren();
    edgeMarkerLayer.replaceChildren();
    markerGroups = [];
    for (const v of [...values].reverse()) {
        const s = v.s,
            abbr = acronyms.get(s.id),
            radius = Math.max(16, 6 + abbr.length * 4),
            description = `${s.name}, ${v.rank ? 'rank ' + v.rank : 'unranked'}${v.habitatEstimate ? ', estimated habitat' : ''}`,
            g = element('g', {
            class: `standmarker${selected === s.id ? ' selected' : ''}`,
            tabindex: 0,
            role: 'button',
            'aria-label': description,
            'data-stand-id': s.id
        }, markerLayer);
        element('circle', {
            r: radius, fill: color(v), stroke: '#fff', 'stroke-width': 2.1
        }, g);
        let text = element('text', {
            y: 4,
            'text-anchor': 'middle',
            'font-size': 11.5,
            'font-weight': 800,
            fill: 'white',
            'pointer-events': 'none',
            class: 'stand-abbreviation'
        }, g);
        text.textContent = abbr;
        let label = element('text', {
            x: radius + 4,
            y: 4,
            'font-size': 11.5,
            'font-weight': 750,
            fill: '#263d31',
            stroke: '#fff',
            'stroke-width': 3.5,
            'paint-order': 'stroke',
            'pointer-events': 'none'
        }, g);
        label.textContent = s.name;
        element('title', {}, g).textContent = s.name;
        g.addEventListener('click', e => {
            e.stopPropagation();
            openStand(s.id);
        });
        g.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                openStand(s.id, true);
            }
        });
        markerGroups.push({ g, s, label, radius, description });
    }
    for (const reference of mapReferences)
        renderReferenceMarker(reference);
    if (scoutPoint) {
        const s = scoutPoint, g = element('g', { 'pointer-events': 'none' }, markerLayer);
        element('circle', {
            r: 9, fill: '#fff', stroke: '#225b91', 'stroke-width': 2
        }, g);
        element('path', { d: 'M-13 0H13 M0 -13V13', stroke: '#225b91', 'stroke-width': 2 }, g);
        const label = element('text', {
            x: 15,
            y: 4,
            'font-size': 11,
            'font-weight': 800,
            fill: '#234c83',
            stroke: '#fff',
            'stroke-width': 3,
            'paint-order': 'stroke'
        }, g);
        label.textContent = 'Scout point';
        markerGroups.push({ g, s, label });
    }
    updateView();
}

// Aerial imagery and coordinate conversion
// Convert a private WGS84 anchor to UTM; atlas coordinates are local UTM metres, y down.

function toUTM(lat, lon) {
    const rad = Math.PI / 180,
        phi = lat * rad,
        zone = Math.floor((lon + 180) / 6) + 1,
        lambda0 = (zone * 6 - 183) * rad,
        e2 = 0.00669437999014,
        ep = e2 / (1 - e2),
        sin = Math.sin(phi),
        cos = Math.cos(phi),
        tan = Math.tan(phi),
        N = 6378137 / Math.sqrt(1 - e2 * sin * sin),
        T = tan * tan,
        C = ep * cos * cos,
        A = cos * (lon * rad - lambda0),
        e4 = e2 * e2,
        e6 = e4 * e2,
        M = 6378137 * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi) + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi) - 35 * e6 / 3072 * Math.sin(6 * phi));
    return {
        zone,
        easting: 500000 + 0.9996 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep) * A ** 5 / 120),
        northing: 0.9996 * (M + N * tan * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep) * A ** 6 / 720)) + (lat < 0 ? 10000000 : 0)
    };
}

function imageryUrl() {
    const anchor = D.camp || D.stands[0],
        p = toUTM(anchor.latitude, anchor.longitude),
        x = Math.round(p.easting - anchor.x),
        y = Math.round(p.northing + anchor.y);
    if (anchor.latitude < 0 || p.zone !== 17)
        throw Error('Unsupported atlas coordinate zone');
    const params = new URLSearchParams({
        bbox: [x, y - D.height, x + D.width, y].join(','),
        bboxSR: '26917',
        imageSR: '26917',
        size: [Math.round(D.width * .8), Math.round(D.height * .8)].join(','),
        format: 'jpg',
        transparent: 'false',
        f: 'image'
    });
    return 'https://ws.lioservices.lrc.gov.on.ca/arcgis2/rest/services/LIO_Imagery/Ontario_Imagery_Web_Map_Service/MapServer/export?' + params;
}
let imageryReady = false, imageryLoading = false, imageryElement = null, imageryTimer;

function applyBasemap() {
    const kind = $('basemapSelector').value, show = kind === 'aerial' || kind === 'hybrid';
    $('baseLayer').style.display = kind === 'none' || (kind === 'aerial' && imageryReady) ? 'none' : '';
    $('imageryLayer').style.display = show && imageryReady ? '' : 'none';
    $('imageryLayer').style.opacity = kind === 'hybrid' ? '0.60' : '1';
    $('imageryCredit').hidden = !(show && imageryReady);
    $('imageryStatus').textContent = show ? (imageryReady ? '' : imageryLoading ? 'Loading Ontario aerial imagery…' : 'Aerial imagery unavailable; terrain shown.') : ' ';
    updateView();
}

function loadImagery() {
    if (imageryReady || imageryLoading)
        return;
    imageryLoading = true;
    let url;
    try {
        url = imageryUrl();
    }
    catch (err) {
        imageryLoading = false;
        applyBasemap();
        return;
    }
    const img = element('image', {
        width: D.width, height: D.height, preserveAspectRatio: 'none', 'pointer-events': 'none'
    }, $('imageryLayer'));
    imageryElement = img;
    function finish(ok) {
        if (imageryElement !== img || !imageryLoading)
            return;
        clearTimeout(imageryTimer);
        imageryLoading = false;
        imageryReady = ok;
        if (!ok) {
            img.remove();
            imageryElement = null;
        }
        applyBasemap();
    }
    img.addEventListener('load', () => finish(true), { once: true });
    img.addEventListener('error', () => finish(false), { once: true });
    imageryTimer = setTimeout(() => finish(false), 25000);
    img.setAttribute('href', url);
}
$('basemapSelector').onchange = () => {
    if (['aerial', 'hybrid'].includes($('basemapSelector').value))
        loadImagery();
    applyBasemap();
};

// Stand details and map selection

function showMapDetails() {
    if (stackedMap.matches && !$('rankSidebar').hidden)
        setRankings(false, false);
    $('popup').hidden = false;
    $('popup').scrollTop = 0;
}

function openStand(id, focusMarker = false) {
    scoutPoint = null;
    selectedReference = null;
    selected = id;
    $('popupTabs').hidden = false;
    $('popKicker').textContent = 'STAND DETAILS';
    showMapDetails();
    render();
    requestAnimationFrame(() => {
        if (selected !== id)
            return;
        center(byId.get(id));
        if (focusMarker)
            markerGroups.find(({ s }) => s.id === id)?.g.focus({ preventScroll: true });
    });
}

function closeStand() {
    selected = null;
    scoutPoint = null;
    selectedReference = null;
    $('popup').hidden = true;
    render();
}

function render() {
    const { values, pool } = calc(species);
    $('logCount').textContent = logs.length;
    $('heatLink').href = cloud.assets[species === 'deer' ? 'deer_rut.png' : 'black_bear_fall.png'];
    document.querySelectorAll('[data-species]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.species === species)));
    const q = $('search').value.trim().toLowerCase(), list = $('standList');
    list.innerHTML = values.filter(v => v.s.name.toLowerCase().includes(q)).map(v => `<button class="standrow ${selected === v.s.id ? 'selected' : ''}" data-stand="${v.s.id}"><span class="rank" style="--rank-color:${color(v)}">${v.rank ?? '—'}</span><span class="name">${esc(v.s.name)}<small>${v.habitatEstimate ? 'Estimated habitat · ' : ''}${v.a.n} sit${v.a.n !== 1 ? 's' : ''} · ${v.a.seen} seen · ${v.a.total} harvested</small></span><span class="score">${v.base == null ? '—' : (mode !== 'adaptive' ? v.base * 100 : v.index).toFixed(1)}</span></button>`).join('') || '<div class="empty">No matching stands.</div>';
    drawPlan();
    renderMarkers(values);
    if (selected)
        renderPopup(values.find(v => v.s.id === selected), pool);
    else if (scoutPoint)
        renderScout();
    else if (selectedReference)
        renderReference(selectedReference);
    if (!$('historyPage').hidden)
        renderHistory();
}
const stat = (name, value, note = '') => `<div class="stat"><span>${esc(name)}</span><strong>${esc(value)}</strong>${note ? `<small>${esc(note)}</small>` : ''}</div>`;

function feature(n, v) {
    return `<div class="feature"><span>${esc(n)}</span><strong>${v == null ? '—' : `${v.toFixed(1)}%`}</strong><div class="bar"><i style="width:${clamp(v ?? 0, 0, 100)}%"></i></div></div>`;
}

function forestMetrics(f, local = false) {
    if (!f)
        return '';
    const fmt = (v, s = '', digits = 1) => v == null ? '—' : Number(v).toFixed(digits) + s;
    const delta = v => v == null ? '—' : (v > 0 ? '+' : '') + Number(v).toFixed(1);
    return `<div class="subhead">Updated forest & terrain · ${local ? 'selected grid cell' : '75 m dry-land area'}</div><div class="statgrid">${stat('2025 canopy closure', fmt(f.closure_2025, '%'), 'SCANFI · 30 m native')}${stat('2010 canopy closure', fmt(f.closure_2010, '%'), 'SCANFI · 30 m native')}${stat('Canopy change', delta(f.closure_change), 'Percentage points · 2010–2025')}${stat('2025 estimated height', fmt(f.height_2025, ' m'), 'SCANFI · 30 m native')}${stat('2025 estimated forest age', fmt(f.age_2025, ' yr', 0), 'SCANFI · 30 m native')}${stat('2019 LiDAR elevation', fmt(f.elev_2019, ' m'), '10 m average · at location')}${stat('2019 LiDAR mean canopy height', fmt(f.height_2019, ' m'), '0.5 m source averaged to 10 m')}${stat('2019 area with vegetation ≥ 2 m', fmt(f.tall_2019, '%'), 'Height threshold, not crown closure')}${stat('SCANFI broadleaf species cover', fmt(f.broadleaf_2025, '%'), '2025 estimate')}${stat('SCANFI height change', delta(f.height_change) + ' m', '2010–2025')}</div><p class="hint">V4 uses updated terrain and forest structure alongside the original V3 model. Changes in satellite estimates do not prove logging or current food production. LiDAR height does not measure understory density.</p>`;
}

// Collapsible details and stand history
const panelSectionState = new Map();

function sectionizePanel(firstTitle = 'Overview') {
    const body = $('popBody'),
        nodes = [...body.childNodes],
        fragment = document.createDocumentFragment();
    let detail, content;
    function start(title) {
        detail = document.createElement('details');
        detail.className = 'detail-section';
        detail.open = panelSectionState.has(title) ? panelSectionState.get(title) : ['Overview', 'Trail access', 'Habitat overview', 'Stand overview', 'Hunting history · all years', 'Recorded hunts · all species'].includes(title);
        const summary = document.createElement('summary');
        summary.textContent = title;
        detail.append(summary);
        content = document.createElement('div');
        content.className = 'detail-content';
        detail.append(content);
        detail.addEventListener('toggle', e => {
            if (e.currentTarget.isConnected)
                panelSectionState.set(title, e.currentTarget.open);
        });
        fragment.append(detail);
    }
    start(firstTitle);
    for (const node of nodes) {
        if (node.nodeType === 1 && node.classList.contains('subhead'))
            start(node.textContent);
        else
            content.append(node);
    }
    body.replaceChildren(fragment);
}

function standRecords(s) {
    const rows = logs.filter(r => r.stand === s.id).sort((a, b) => b.date.localeCompare(a.date) || b.updated - a.updated);
    return `<div class="subhead">Recorded hunts · all species</div>${rows.length ? `<p class="hint">${rows.length} record${rows.length === 1 ? '' : 's'} from this stand · newest first · both species</p><div class="stand-records">${rows.map(r => `<article class="stand-record"><div class="record-heading"><strong>${esc(r.date)}</strong><span>${r.species === 'deer' ? 'Deer' : 'Black bear'}</span></div><div class="muted">${esc(cloud.names[r.owner_id] || 'Camp member')} · ${esc(outcomeLabel(r))}</div><div class="record-counts"><span>Seen <strong>${r.seen ?? '—'}</strong></span><span>Harvested <strong>${r.harvest}</strong></span></div>${r.notes ? `<p class="record-notes">${esc(r.notes)}</p>` : ''}${canEdit(r) ? `<div class="history-row-actions"><button type="button" data-edit="${esc(r.id)}">Edit</button><button type="button" data-delete="${esc(r.id)}">Delete</button></div>` : ''}</article>`).join('')}</div>` : `<div class="stand-empty"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 16c2-3 6-3 8 0"/><circle cx="9" cy="9" r=".6" fill="currentColor"/><circle cx="15" cy="9" r=".6" fill="currentColor"/></svg><strong>no hunts here</strong><span>Log a hunt to get started.</span></div>`}`;
}
$('popBody').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-edit],button[data-delete]');
    if (!b)
        return;
    const r = logs.find(x => x.id === (b.dataset.edit || b.dataset.delete));
    if (!r || !canEdit(r))
        return;
    if (b.dataset.edit) {
        openEntry(r.type, r.stand, r.species, r);
        return;
    }
    if (busy || !confirm('Delete this record from the shared camp log?'))
        return;
    busy = true;
    try {
        await cloud.remove(r.id);
        logs = logs.filter(x => x.id !== r.id);
        render();
        toast('Record deleted.');
    }
    catch (err) {
        toast('Delete failed: ' + err.message);
    }
    finally {
        busy = false;
    }
});

function renderPopup(v, pool) {
    const s = v.s, a = v.a, baseRank = s[species + '_' + modelKey() + '_rank'];
    $('popName').textContent = s.name;
    const model = modelKey().toUpperCase(), estimate = v.habitatEstimate;
    const habitatLabel = estimate ? `${model} habitat estimate`
        : baseRank ? `${model} habitat rank #${baseRank}` : 'Insufficient model coverage';
    $('popLocation').textContent = `${s.latitude.toFixed(6)}, ${s.longitude.toFixed(6)} · ${habitatLabel}`;
    const factors = [['Terrain & water', s[species + '_v2_recomputed']], ['Mast potential', s.mast_proxy], ['Protective cover', s.cover_proxy], ['Forest transition / browse', species === 'deer' ? s.edge_proxy : Math.max(s.edge_proxy ?? 0, s.browse_proxy ?? 0)]];
    const notice = estimate
        ? `The original 75 m stand model had insufficient coverage. This estimated rank uses ${estimate.count} dry-land ${model} habitat grid ${estimate.count === 1 ? 'cell' : 'cells'} within ${estimate.distance} m of the stand.`
        : v.base == null ? 'Insufficient eligible terrain coverage; no habitat rank. Logs are still supported.'
        : s.inside_parcel_fraction === 0 ? 'This stand is outside the mapped property outline.' : null;
    const displayed = mode !== 'adaptive' ? v.base == null ? '—' : (v.base * 100).toFixed(1) : v.index == null ? '—' : v.index.toFixed(1);
    $('popBody').innerHTML = `${notice ? `<div class="notice">${esc(notice)}</div>` : ''}<div class="statgrid">${stat('Current rank', v.rank == null ? '—' : `#${v.rank}`, mode === 'legacy' ? 'Original V3' : mode === 'habitat' ? 'V4 habitat' : 'V4 + history')}${stat('Current index', displayed, estimate ? 'Estimated relative score / 100' : 'Relative score / 100')}${stat('Estimated encounter rate', pct(v.expectedEncounter), a.encounterN ? 'Smoothed estimate' : 'No known encounter results')}${stat('Observed encounter rate', pct(v.observedEncounter), a.encounterN ? `${a.hits} of ${a.encounterN} known-result sits` : 'No known encounter results')}${stat('Expected harvest success', pct(v.expected), a.n ? 'Smoothed estimate' : 'No stand effort logged')}${stat('Observed harvest success', pct(v.observed), a.n ? `${a.successful} of ${a.n} sits` : 'No hunts logged')}</div><div class="subhead">Hunting history · all years</div><div class="statgrid">${stat('Hunts logged', a.n)}${stat('Animals seen (recorded counts)', a.seen, a.knownSeen ? `${a.knownSeen} sits with known counts` : 'No counts recorded')}${stat('Animals harvested', a.total, a.historic ? `${a.historic} with unknown effort` : '')}${stat('Sightings / recorded sit', a.knownSeen ? (a.seen / a.knownSeen).toFixed(2) : '—', a.knownSeen ? `${a.knownSeen} sits with known counts` : 'No counts recorded')}</div><p class="hint">Sightings count even when no shot is taken. Enter zero only if you saw none; leave unknown counts blank. Harvest-only records affect rank slightly but not rates.</p>${standRecords(s)}<div class="subhead">Habitat model comparison</div><div class="statgrid">${stat('V4 habitat index', num(s[species + '_v4']), s[species + '_v4_rank'] ? `Rank #${s[species + '_v4_rank']}` : 'Not scored')}${stat('Original V3 index', num(s[species + '_v3']), s[species + '_v3_rank'] ? `Rank #${s[species + '_v3_rank']}` : 'Not scored')}${estimate ? stat(`Estimated ${model} habitat index`, (v.base * 100).toFixed(1), 'Nearby dry-land grid') : ''}${stat('Updated terrain proxy', num(s[species + '_terrain_v4']))}${stat('Updated forest structure proxy', num(s.structure_v4))}</div><div class="subhead">Original V3 factors</div>${factors.map(([n, f]) => feature(n, f == null ? null : f * 100)).join('')}${feature('American beech', s.beech_pct)}${feature('Red oak', s.oak_pct)}${feature('Conifer composition', s.conifer_pct)}${feature('Canopy closure', s.canopy_pct)}<p class="hint">2009 forest inventory · 75 m radius · ${pct(s.eligible_75m_fraction)} eligible dry-land coverage. Habitat indices are not probabilities. ${mode === 'adaptive' && a.encounterN ? `Rank adjustment: ${v.adjust >= 0 ? '+' : ''}${v.adjust.toFixed(1)} points from encounter results. ` : ''}${mode === 'adaptive' && v.bonus ? `Historical bonus: +${v.bonus} points.` : ''}</p>${forestMetrics(s.forest_update)}${regionalMetrics(species)}`;
    sectionizePanel('Stand overview');
    const editButton = cloud.role === 'admin' && standNamesAvailable
        ? '<button type="button" id="renameStand">Edit stand name</button>' : '';
    $('popBody').insertAdjacentHTML('afterbegin', `<div class="popactions"><button class="primary" id="logSit">+ Log hunt</button>${editButton}</div>`);
    $('logSit').onclick = () => openEntry('hunt', s.id, species);
    if (editButton)
        $('renameStand').onclick = () => openStandEditor(s);
}

const standEditor = $('standEditor'), standName = $('standName');
const standEditorStatus = $('standEditorStatus'), standEditorForm = $('standEditorForm');

function openStandEditor(stand) {
    if (busy)
        return;
    standEditorForm.dataset.stand = stand.id;
    standName.value = stand.name;
    standEditorStatus.textContent = '';
    standEditor.showModal();
    standName.select();
}

standEditorForm.onsubmit = async event => {
    event.preventDefault();
    if (busy)
        return;
    const name = standName.value.trim(), stand = byId.get(standEditorForm.dataset.stand);
    if (!name) {
        standEditorStatus.textContent = 'Enter a stand name.';
        standName.focus();
        return;
    }
    if (name === stand.name) {
        standEditor.close();
        return;
    }
    const submit = standEditorForm.querySelector('[type=submit]');
    busy = submit.disabled = true;
    standEditorStatus.textContent = 'Saving…';
    try {
        const saved = await cloud.writeStandName(stand.id, name);
        stand.name = saved.name;
        standEditor.close();
        render();
        $('renameStand')?.focus();
        toast('Stand name updated.');
    }
    catch (error) {
        standEditorStatus.textContent = 'Could not save the stand name. ' + error.message;
    }
    finally {
        busy = submit.disabled = false;
    }
};

// Scouting grid and location assessment
const scoutFields = {};

function gridValue(name, x, y) {
    const grid = D.scout;
    if (!grid || !grid.fields[name])
        return null;
    const c = Math.floor(x / grid.step), r = Math.floor(y / grid.step);
    if (c < 0 || r < 0 || c >= grid.cols || r >= grid.rows)
        return null;
    const f = grid.fields[name];
    if (!scoutFields[name]) {
        const bytes = Uint8Array.from(atob(f.data), ch => ch.charCodeAt(0));
        scoutFields[name] = new DataView(bytes.buffer);
    }
    const q = scoutFields[name].getInt16(2 * (r * grid.cols + c), true);
    return q === -32768 ? null : q / f.scale;
}

// Peninsula's fixed waypoint can lose its stand score where the 75 m buffer overlaps the lake.
const peninsulaEstimates = new Map();

function standHabitat(stand, sp, model) {
    const original = stand[sp + '_' + model];
    if (Number.isFinite(original) || stand.id !== peninsulaStandId)
        return { score: original ?? null, estimate: null };
    const field = model === 'v4' ? sp + '_v4' : sp;
    if (!peninsulaEstimates.has(field))
        peninsulaEstimates.set(field, estimateLocalHabitat(stand, field));
    const estimate = peninsulaEstimates.get(field);
    return { score: estimate?.score ?? null, estimate };
}

function estimateLocalHabitat(stand, field) {
    const grid = D.scout;
    if (!grid?.fields[field])
        return null;

    const { step, cols, rows } = grid, maxSnap = 35, maxDistance = 500;
    const west = Math.max(0, Math.floor((stand.x - maxSnap) / step));
    const east = Math.min(cols - 1, Math.floor((stand.x + maxSnap) / step));
    const north = Math.max(0, Math.floor((stand.y - maxSnap) / step));
    const south = Math.min(rows - 1, Math.floor((stand.y + maxSnap) / step));
    const point = (col, row) => [(col + .5) * step, (row + .5) * step];
    const dry = (x, y) => [1, 4].includes(gridValue('land', x, y));
    const distanceToStand = (x, y) => Math.hypot(x - stand.x, y - stand.y);

    let seed = null, seedDistance = Infinity;
    for (let row = north; row <= south; row++) {
        for (let col = west; col <= east; col++) {
            const [x, y] = point(col, row), distance = distanceToStand(x, y);
            if (distance <= maxSnap && distance < seedDistance && dry(x, y)) {
                seed = [col, row];
                seedDistance = distance;
            }
        }
    }
    if (!seed)
        return null;

    const queue = [seed], visited = new Set([seed[1] * cols + seed[0]]), samples = [];
    const neighbors = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (let i = 0; i < queue.length; i++) {
        const [col, row] = queue[i], [x, y] = point(col, row);
        const distance = distanceToStand(x, y), score = gridValue(field, x, y);
        if (score != null && score >= 0 && score <= 1 && gridValue('coverage', x, y) > 0) {
            if (col === Math.floor(stand.x / step) && row === Math.floor(stand.y / step))
                return { score, count: 1, distance: Math.ceil(distance) };
            samples.push({ score, distance });
        }

        // Stay on the same connected dry land rather than sampling a nearby shore across water.
        for (const [dx, dy] of neighbors) {
            const c = col + dx, r = row + dy, id = r * cols + c;
            if (c < 0 || c >= cols || r < 0 || r >= rows || visited.has(id))
                continue;
            visited.add(id);
            const [nx, ny] = point(c, r);
            if (distanceToStand(nx, ny) <= maxDistance && dry(nx, ny))
                queue.push([c, r]);
        }
    }
    if (!samples.length)
        return null;
    samples.sort((a, b) => a.distance - b.distance);
    const nearby = samples.filter(sample => sample.distance <= samples[0].distance + 2 * step).slice(0, 4);
    let total = 0, weights = 0;
    for (const sample of nearby) {
        const weight = 1 / Math.max(step, sample.distance);
        total += sample.score * weight;
        weights += weight;
    }
    return { score: total / weights, count: nearby.length, distance: Math.ceil(nearby.at(-1).distance) };
}

const mapReferences = [
    {
        location: D.camp, label: 'BDHC', title: 'Camp reference',
        symbol: 'M-7 0 L0 -6 L7 0 V7 H2 V2 H-2 V7 H-7 Z', filled: true
    },
    {
        location: tower, title: 'Radio tower',
        symbol: 'M0 -2 L-4 7 M0 -2 L4 7 M-3 4 H3 M0 -2 V-6 M-4 -8 Q-8 -4 -4 0 M4 -8 Q8 -4 4 0'
    }
].filter(reference => reference.location);

function renderReferenceMarker(reference) {
    const s = reference.location;
    const g = element('g', {
        class: 'standmarker reference-marker', tabindex: 0, role: 'button',
        'aria-label': reference.label ? s.name : `${s.name}, ${reference.title.toLowerCase()}`
    }, markerLayer);
    element('rect', {
        x: -11, y: -11, width: 22, height: 22, rx: 5, fill: '#315f9c', stroke: '#fff', 'stroke-width': 2
    }, g);
    element('path', {
        d: reference.symbol, fill: reference.filled ? '#fff' : 'none',
        stroke: reference.filled ? 'none' : '#fff', 'stroke-width': 1.4,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'pointer-events': 'none'
    }, g);
    const label = element('text', {
        x: 15, y: 4, 'font-size': 12, 'font-weight': 800, fill: '#234c83',
        stroke: '#fff', 'stroke-width': 3.5, 'paint-order': 'stroke', 'pointer-events': 'none'
    }, g);
    label.textContent = reference.label ?? s.name;
    element('title', {}, g).textContent = s.name;
    g.onclick = event => {
        event.stopPropagation();
        openReference(reference);
    };
    g.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openReference(reference);
            reference.marker.focus({ preventScroll: true });
        }
    };
    reference.marker = g;
    markerGroups.push({ g, s, label });
}

function openReference(reference) {
    selected = null;
    scoutPoint = null;
    selectedReference = reference;
    showMapDetails();
    render();
}

function renderReference(reference) {
    const s = reference.location;
    $('popKicker').textContent = reference.title.toUpperCase();
    $('popName').textContent = s.name;
    $('popLocation').textContent = `${s.latitude.toFixed(6)}, ${s.longitude.toFixed(6)}`;
    $('popupTabs').hidden = true;
    $('popBody').innerHTML = '<p class="hint">Map reference only.</p>';
}

function openScout(x, y, proposal = -1) {
    if (x < 0 || y < 0 || x >= D.width || y >= D.height)
        return;
    selected = null;
    selectedReference = null;
    planSelected = proposal;
    scoutPoint = { x, y, access: proposal < 0 ? scoutAccessAt(x, y) : null };
    showMapDetails();
    render();
}

function renderScout() {
    const { x, y } = scoutPoint,
        g = n => gridValue(n, x, y),
        land = g('land'),
        coverage = g('coverage'),
        elev = g('elevation'),
        slope = g('slope'),
        relief = g('relief'),
        canopy = g('canopy'),
        age = g('age'),
        beech = g('beech'),
        oak = g('oak'),
        conifer = g('conifer'),
        wet = g('wet_distance'),
        water = g('water_distance'),
        inside = g('inside'),
        dist = D.camp ? Math.hypot(x - D.camp.x, y - D.camp.y) : null;
    $('popKicker').textContent = 'SCOUT A LOCATION';
    $('popName').textContent = 'Potential stand location';
    $('popLocation').textContent = inside === 1 ? 'Within mapped property (not a legal boundary)' : inside === 0 ? 'Outside mapped property' : 'Outside mapped data';
    $('popupTabs').hidden = false;
    const format = (v, suffix = '', digits = 0) => v == null ? '—' : v.toFixed(digits) + suffix;
    if (!D.scout) {
        $('popBody').innerHTML = '<div class="notice">Scouting data not installed. Replace map-data.json in private storage.</div>';
        return;
    }
    const score = land === 2 || land === 3 || !elev && elev !== 0 || land === 0 ? null : g(mode === 'legacy' ? species : species + '_v4'),
        standScores = D.stands.map(s => standHabitat(s, species, modelKey()).score).filter(v => v != null),
        higher = score == null ? null : standScores.filter(v => v > score).length,
        median = [...standScores].sort((a, b) => a - b)[Math.floor(standScores.length / 2)],
        upper = [...standScores].sort((a, b) => a - b)[Math.floor(standScores.length * .75)];
    let assessment = score == null ? 'Not enough suitable data to assess this point' : score >= upper ? 'Promising relative habitat' : score >= median ? 'Moderate relative habitat' : 'Lower relative habitat';
    if (land === 2)
        assessment = 'Mapped wetland — dry-land model not applicable';
    if (land === 3)
        assessment = 'Mapped open water — not a stand site';
    const loc = {
        0: 'Unknown', 1: 'Forest', 2: 'Wetland', 3: 'Open water', 4: 'Other mapped land'
    }[land] || 'Unknown';
    $('popBody').innerHTML = `<div class="notice"><strong>${esc(assessment)}</strong><br>${score == null ? 'No habitat rank assigned.' : `Habitat only: ${higher} of ${standScores.length} scored stands have a higher ${modelKey().toUpperCase()} index.`}</div><div class="statgrid">${stat('Habitat index', score == null ? '—' : (score * 100).toFixed(1), '75 m neighbourhood / 100')}${stat('Eligible coverage', pct(coverage), '75 m neighbourhood')}${stat('Elevation', format(elev, ' m', 1), 'Original terrain grid')}${stat('Slope', format(slope, '°', 1), 'Smoothed terrain')}${stat('Relative elevation', format(relief, ' m', 1), 'Compared with surrounding terrain')}${stat('Distance from BDHC', format(dist, ' m'))}${stat('Mapped land', loc)}${stat('Distance to wetland', format(wet, ' m'))}${stat('Distance to mapped water / stream', format(water, ' m'))}${stat('Forest age in 2009', format(age, ' yr'))}</div><div class="subhead">Local forest inventory · 2009</div>${feature('Canopy closure', canopy)}${feature('American beech', beech)}${feature('Red oak', oak)}${feature('Conifer composition', conifer)}<p class="hint">Forest percentages describe the inventory polygon at the selected grid cell, not the current tree cover. No recent aerial imagery, actual mast crop, wind, legal ownership or shooting safety assessed. The score uses habitat only; no hunt records are attributed to this point.</p>${D.forestUpdateVersion ? forestMetrics(Object.fromEntries(['closure_2025', 'closure_2010', 'closure_change', 'height_2025', 'age_2025', 'elev_2019', 'height_2019', 'tall_2019', 'broadleaf_2025', 'height_change'].map(n => [n, g(n)])), true) : ''}${regionalMetrics(species)}`;
    const proposal = planResults[planSelected];
    $('popBody').insertAdjacentHTML('afterbegin', proposal
        ? plannerDetails(proposal, planSelected) : scoutAccessDetails(scoutPoint.access));
    sectionizePanel(proposal ? 'Overview' : 'Trail access');
}

function regionalMetrics(sp) {
    const reg = D.regional, rows = reg?.series?.[sp] || [];
    if (!rows.length)
        return '';
    const last = rows[rows.length - 1];
    return `<div class="subhead">Regional context · WMU ${reg.wmu}</div><div class="statgrid">${stat(last.year + ' harvest', last.harvest.toLocaleString())}${stat('Active hunters', last.hunters.toLocaleString())}${stat('Harvests / 100 hunters', (100 * last.harvest / last.hunters).toFixed(1), 'All reported seasons')}</div><details><summary>Historical regional harvests</summary><div class="statgrid">${rows.slice().reverse().map(r => stat(String(r.year), r.harvest.toLocaleString(), `${(100 * r.harvest / r.hunters).toFixed(1)} per 100 hunters`)).join('')}</div></details><p class="hint">WMU assignment provisional. Regional harvest-to-hunter ratios are not stand encounter probabilities and do not alter rankings. Ontario hunting activity and harvest data.</p>`;
}

function setSpecies(sp) {
    species = sp;
    render();
}
$('speciesToggle').addEventListener('click', e => {
    const b = e.target.closest('[data-species]');
    if (b)
        setSpecies(b.dataset.species);
});
$('popupTabs').addEventListener('click', e => {
    const b = e.target.closest('[data-species]');
    if (b)
        setSpecies(b.dataset.species);
});
$('standList').addEventListener('click', e => {
    const b = e.target.closest('[data-stand]');
    if (b)
        openStand(b.dataset.stand, e.detail === 0);
});
$('closePopup').onclick = closeStand;
$('search').oninput = render;
$('rankMode').onchange = e => {
    mode = e.target.value;
    render();
};
$('labelsToggle').onchange = updateView;
document.querySelectorAll('[data-layer]').forEach(c => c.onchange = () => $(c.dataset.layer).style.display = c.checked ? '' : 'none');
$('zoomIn').onclick = () => zoom(.7);
$('zoomOut').onclick = () => zoom(1.42);
$('resetMap').onclick = () => resetView(true);
const zoomHint = $('zoomHint');
let zoomHintTimer, nextZoomHintAt = 0, lastWheelAt = -Infinity;

function hideZoomHint() {
    clearTimeout(zoomHintTimer);
    zoomHint.classList.remove('visible');
}

window.addEventListener('keydown', e => {
    if (e.key === 'Shift')
        hideZoomHint();
});

svg.addEventListener('wheel', e => {
    // Some browsers report Shift + vertical scrolling on the horizontal axis.
    const delta = e.deltaY || e.deltaX;
    if (!delta)
        return;
    const now = performance.now(), freshScroll = now - lastWheelAt > 500;
    lastWheelAt = now;
    if (!e.shiftKey) {
        if (freshScroll && now >= nextZoomHintAt) {
            nextZoomHintAt = now + 6500;
            zoomHint.classList.add('visible');
            zoomHintTimer = setTimeout(hideZoomHint, 2400);
        }
        return;
    }
    e.preventDefault();
    hideZoomHint();
    const r = svg.getBoundingClientRect();
    zoom(delta < 0 ? .82 : 1.22, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
}, { passive: false });
let pointers = new Map(), drag = null, tap = null;
svg.addEventListener('pointerdown', e => {
    if (e.target.closest('.standmarker') || e.button !== 0)
        return;
    if (pointers.size === 0)
        tap = {
            x: e.clientX, y: e.clientY, id: e.pointerId, valid: true
        };
    else if (tap)
        tap.valid = false;
    svg.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    drag = { ...view, x0: e.clientX, y0: e.clientY };
    svg.classList.add('dragging');
});
svg.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId))
        return;
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 6)
        tap.valid = false;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
        const other = [...pointers].find(([k]) => k !== e.pointerId)[1],
            before = Math.hypot(prev.x - other.x, prev.y - other.y),
            after = Math.hypot(e.clientX - other.x, e.clientY - other.y),
            r = svg.getBoundingClientRect();
        if (before > 0 && after > 0)
            zoom(before / after, ((e.clientX + other.x) / 2 - r.left) / r.width, ((e.clientY + other.y) / 2 - r.top) / r.height);
    }
    else {
        view.x -= (e.clientX - prev.x) * view.w / svg.clientWidth;
        view.y -= (e.clientY - prev.y) * view.h / svg.clientHeight;
        updateView();
    }
});

function endPointer(e) {
    if (!pointers.has(e.pointerId))
        return;
    const click = e.type === 'pointerup' && tap?.valid && tap.id === e.pointerId && pointers.size === 1
        && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 6;
    pointers.delete(e.pointerId);
    if (!pointers.size) {
        drag = null;
        tap = null;
        svg.classList.remove('dragging');
    }
    if (click) {
        const matrix = svg.getScreenCTM();
        if (matrix) {
            const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
            openScout(pt.x, pt.y);
        }
    }
}
svg.addEventListener('pointerup', endPointer);
svg.addEventListener('pointercancel', endPointer);
svg.addEventListener('keydown', e => {
    const pan = view.w * .1;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', '+', '=', '-'].includes(e.key)) {
        e.preventDefault();
        if (e.key === 'ArrowUp')
            view.y -= pan;
        if (e.key === 'ArrowDown')
            view.y += pan;
        if (e.key === 'ArrowLeft')
            view.x -= pan;
        if (e.key === 'ArrowRight')
            view.x += pan;
        if (e.key === '+' || e.key === '=')
            zoom(.7);
        if (e.key === '-')
            zoom(1.42);
        updateView();
    }
});

// Hunt entry and editing

function syncType() {
    const outcome = $('entryType').value;
    const harvested = outcome === 'harvested';
    $('harvestOnlyLabel').hidden = !harvested;
    if (!harvested) $('entryHarvestOnly').checked = false;
    const harvestOnly = harvested && $('entryHarvestOnly').checked;
    $('seenLabel').hidden = harvestOnly || outcome === 'nothing';
    $('reasonLabel').hidden = outcome !== 'unable';
    $('entryReason').disabled = outcome !== 'unable';
    $('entrySeen').disabled = harvestOnly || outcome === 'nothing';
    $('harvestLabel').hidden = !harvested;
    $('entryHarvest').disabled = !harvested;
    $('entryHarvest').min = harvested ? 1 : 0;
    if (harvested && Number($('entryHarvest').value) < 1) $('entryHarvest').value = 1;
    if (!harvested) $('entryHarvest').value = 0;
    if (outcome === 'nothing') $('entrySeen').value = 0;
    if (['unable', 'missed'].includes(outcome) && $('entrySeen').value === '0') $('entrySeen').value = '';
    $('entrySeen').min = ['unable', 'missed'].includes(outcome) ? 1 : 0;
    $('entryHint').textContent = harvestOnly
        ? 'Only the harvest is known. It counts toward harvest totals but not encounter or harvest rates.'
        : outcome === 'nothing' ? 'This hunt records zero sightings and zero harvests.'
        : ['unable', 'missed'].includes(outcome) ? 'This counts as an animal encounter, even if the exact number seen is unknown.'
        : 'One record per hunt and species. Count all animals seen, including harvested animals. Leave unknown counts blank.';
}

function openEntry(type, stand, sp, r = null) {
    editing = r?.id ?? null;
    $('entryForm').reset();
    $('entryTitle').textContent = r ? 'Edit record' : 'Log a hunt';
    const locations = tower && r?.stand === tower.id ? mapStands : D.stands;
    $('entryStand').innerHTML = [...locations].sort((a, b) => a.name.localeCompare(b.name)).map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    $('entryStand').value = stand || D.stands[0].id;
    $('entrySpecies').value = sp;
    $('entryDate').value = r?.date || dateNow();
    const outcome = r ? huntOutcome(r) : (type === 'harvest' ? 'harvested' : '');
    for (const key of ['seen_unknown', 'unknown']) {
        const option = $('entryType').querySelector(`option[value="${key}"]`);
        option.hidden = option.disabled = outcome !== key;
    }
    $('entryType').value = outcome;
    $('entryHarvestOnly').checked = type === 'harvest';
    $('entrySeen').value = r?.seen ?? '';
    $('entryHarvest').value = r?.harvest ?? (type === 'harvest' ? 1 : 0);
    $('entryNotes').value = r?.notes ?? '';
    syncType();
    $('entryDialog').showModal();
}
$('entryType').onchange = syncType;
$('entryHarvestOnly').onchange = syncType;
$('entryReason').onchange = () => {
    const reason = $('entryReason').value;
    if (!reason)
        return;
    const notes = $('entryNotes'), addition = 'No-shot reason: ' + reason + '.';
    const next = [notes.value.trim(), addition].filter(Boolean).join('\n');
    if (next.length <= 1000)
        notes.value = next;
    else
        toast('Notes are full; shorten notes before adding a reason.');
    $('entryReason').value = '';
};
$('entryForm').onsubmit = async (e) => {
    e.preventDefault();
    const outcome = $('entryType').value,
        type = outcome === 'harvested' && $('entryHarvestOnly').checked ? 'harvest' : 'hunt',
        id = editing || (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    let r = {
        id,
        stand: $('entryStand').value,
        species: $('entrySpecies').value,
        date: $('entryDate').value,
        type,
        outcome: ['seen_unknown', 'unknown'].includes(outcome) ? null : outcome,
        ...(editing === null ? { hours: null } : {}),
        seen: outcome === 'nothing' ? 0 : type === 'hunt' && $('entrySeen').value !== '' ? Number($('entrySeen').value) : null,
        harvest: outcome === 'harvested' ? Number($('entryHarvest').value) : 0,
        notes: $('entryNotes').value.trim(),
        updated: Date.now()
    };
    if (!outcome || !validate(r)) {
        toast('Please check the record fields.');
        return;
    }
    if (r.seen != null && r.seen < r.harvest) {
        toast('Animals seen must include animals harvested.');
        return;
    }
    if (busy)
        return;
    busy = true;
    const submit = $('entryForm').querySelector('[type=submit]');
    submit.disabled = true;
    try {
        const saved = await cloud.write(r, editing !== null);
        logs = logs.filter(x => x.id !== id);
        logs.push(saved);
        $('entryDialog').close();
        scoutPoint = null;
        selectedReference = mapReferences.find(reference => reference.location.id === r.stand) ?? null;
        selected = selectedReference ? null : r.stand;
        if (selected) {
            $('popupTabs').hidden = false;
            $('popKicker').textContent = 'STAND DETAILS';
        }
        species = r.species;
        showMapDetails();
        render();
        status('Saved to shared database');
        toast(selectedReference ? 'Record saved.' : 'Record saved. Rankings updated.');
    }
    catch (err) {
        toast('Save failed: ' + err.message);
    }
    finally {
        busy = false;
        submit.disabled = false;
    }
};

// Searchable hunt history and navigation
// Full-page hunt records, with combined filters. Outcome filters use the recorded outcome or a conservative legacy label.
const historyFilterIds = ['historySpecies', 'historyStand', 'historyYear', 'historyHunter', 'historyType'];

function fillFilter(id, all, items) {
    const el = $(id), old = el.value;
    el.replaceChildren(new Option(all, 'all'), ...items.map(([value, label]) => new Option(label, value)));
    el.value = [...el.options].some(o => o.value === old) ? old : 'all';
}

function historyRows() {
    const [sp, stand, year, hunter, type] = historyFilterIds.map(id => $(id).value),
        q = $('historyQuery').value.trim().toLowerCase();
    return logs.filter(r => (sp === 'all' || r.species === sp) && (stand === 'all' || r.stand === stand) && (year === 'all' || r.date.slice(0, 4) === year) && (hunter === 'all' || r.owner_id === hunter) && (type === 'all' || huntOutcome(r) === type) && (!q || String(r.notes ?? '').toLowerCase().includes(q))).sort((a, b) => b.date.localeCompare(a.date) || b.updated - a.updated);
}

function renderHistory() {
    const locations = tower && logs.some(r => r.stand === tower.id) ? mapStands : D.stands;
    fillFilter('historyStand', 'All stands', [...locations].sort((a, b) => a.name.localeCompare(b.name)).map(s => [s.id, s.name]));
    fillFilter('historyYear', 'All years', [...new Set(logs.map(r => r.date.slice(0, 4)))].sort().reverse().map(y => [y, y]));
    const hunters = new Set([...Object.keys(cloud.names), ...logs.map(r => r.owner_id).filter(Boolean)]);
    fillFilter('historyHunter', 'All hunters', [...hunters].map(id => [id, (cloud.names[id] || 'Former member ' + id.slice(0, 8)) + (id === cloud.user.id ? ' (you)' : '')]).sort((a, b) => a[1].localeCompare(b[1])));
    const rows = historyRows(),
        sits = rows.filter(r => r.type === 'hunt'),
        knownSeen = rows.filter(r => r.seen != null),
        seen = knownSeen.reduce((t, r) => t + r.seen, 0),
        harvest = rows.reduce((t, r) => t + r.harvest, 0);
    $('historyTotals').innerHTML = stat('Matching records', rows.length) + stat('Hunts logged', sits.length) + stat('Animals seen', knownSeen.length ? seen : '—', knownSeen.length + ' records with counts') + stat('Harvested', harvest);
    $('historyStatus').textContent = `Showing ${rows.length} of ${logs.length} records · newest first`;
    $('historyList').innerHTML = rows.length ? rows.map(r => `<tr><td data-label="Date">${esc(r.date)}</td><td data-label="Hunter">${esc(cloud.names[r.owner_id] || 'Camp member')}${r.owner_id === cloud.user.id ? ' (you)' : ''}</td><td data-label="Stand / species"><strong>${esc(byId.get(r.stand).name)}</strong><small>${r.species === 'deer' ? 'Deer' : 'Black bear'}</small></td><td data-label="Outcome">${esc(outcomeLabel(r))}</td><td data-label="Seen">${r.seen ?? '—'}</td><td data-label="Harvested">${r.harvest}</td><td data-label="Notes" class="record-notes">${esc(r.notes || '—')}</td><td data-label="Actions"><div class="history-row-actions">${canEdit(r) ? `<button type="button" data-edit="${esc(r.id)}">Edit</button><button type="button" data-delete="${esc(r.id)}">Delete</button>` : '<span class="muted">View only</span>'}</div></td></tr>`).join('') : '<tr><td colspan="8" class="empty">No records match the selected filters.</td></tr>';
}

function closeMenu() {
    if ($('navMenu').open)
        $('navMenu').close();
}

function showPage(page) {
    closeMenu();
    const history = page === 'history';
    $('mapPage').hidden = history;
    $('historyPage').hidden = !history;
    $('historyBtn').setAttribute('aria-current', history ? 'page' : 'false');
    $('mapNav').setAttribute('aria-current', history ? 'false' : 'page');
    if (history) {
        $('historyPage').scrollTop = 0;
        renderHistory();
        $('historyHeading').focus({ preventScroll: true });
    }
    else {
        requestAnimationFrame(() => {
            if (!$('mapPage').hidden) {
                resetView();
                $('toggleRankings').focus();
            }
        });
    }
}
$('menuToggle').onclick = () => {
    $('navMenu').showModal();
    $('menuToggle').setAttribute('aria-expanded', 'true');
};
$('navMenu').addEventListener('close', () => $('menuToggle').setAttribute('aria-expanded', 'false'));
$('navMenu').addEventListener('click', e => {
    if (e.target !== $('navMenu'))
        return;
    const r = $('navMenu').getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
        closeMenu();
});
$('historyBtn').onclick = () => showPage('history');
$('mapNav').onclick = $('backToMap').onclick = () => showPage('map');
$('navPlanner').onclick = () => {
    showPage('map');
    $('plannerDialog').showModal();
};
$('navMethod').onclick = () => {
    closeMenu();
    $('methodDialog').showModal();
};

function setRankings(show, remember = true) {
    if (show && stackedMap.matches && !$('popup').hidden)
        closeStand();
    $('rankSidebar').hidden = !show;
    $('dashboard').classList.toggle('rankings-hidden', !show);
    $('toggleRankings').setAttribute('aria-expanded', String(show));
    $('toggleRankings').title = show ? 'Hide stand rankings' : 'Show stand rankings';
    if (!remember)
        return;
    try {
        localStorage.setItem('eagle-rankings-visible', String(show));
    }
    catch {
    }
}
try {
    setRankings(localStorage.getItem('eagle-rankings-visible') === 'true');
}
catch {
    setRankings(false);
}
stackedMap.addEventListener('change', () => {
    if (stackedMap.matches && !$('popup').hidden)
        setRankings(false, false);
});
$('toggleRankings').onclick = () => setRankings($('rankSidebar').hidden);
$('hideRankings').onclick = () => {
    setRankings(false);
    $('toggleRankings').focus();
};
for (const id of historyFilterIds)
    $(id).onchange = renderHistory;
$('historyQuery').oninput = renderHistory;
$('resetHistory').onclick = () => {
    for (const id of historyFilterIds)
        $(id).value = 'all';
    $('historyQuery').value = '';
    renderHistory();
};
$('recordsRefresh').onclick = refreshRecords;
$('newEntry').onclick = () => openEntry('hunt', $('historyStand').value === 'all' ? null : $('historyStand').value, $('historySpecies').value === 'all' ? species : $('historySpecies').value);
$('historyList').addEventListener('click', async (e) => {
    let b = e.target.closest('button');
    if (!b)
        return;
    if (b.dataset.edit) {
        const r = logs.find(x => x.id === b.dataset.edit);
        if (r && canEdit(r))
            openEntry(r.type, r.stand, r.species, r);
    }
    if (b.dataset.delete && !busy && canEdit(logs.find(x => x.id === b.dataset.delete) || {})
        && confirm('Delete this record from the shared camp log?')) {
        busy = true;
        try {
            await cloud.remove(b.dataset.delete);
            logs = logs.filter(x => x.id !== b.dataset.delete);
            render();
            toast('Record deleted.');
        }
        catch (err) {
            toast('Delete failed: ' + err.message);
        }
        finally {
            busy = false;
        }
    }
});
$('methodBtn').onclick = () => $('methodDialog').showModal();
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => $(b.dataset.close).close());
$('exportBtn').onclick = () => {
    closeMenu();
    const blob = new Blob([JSON.stringify({ format: 'eagle-lake-hunts', version: 1, records: logs }, null, 2)], { type: 'application/json' }),
        url = URL.createObjectURL(blob),
        a = document.createElement('a');
    a.href = url;
    a.download = `broken-door-hunts-${dateNow()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Log exported.');
};
$('importBtn').onclick = () => {
    closeMenu();
    $('importFile').click();
};
$('importFile').onchange = async (e) => {
    try {
        let f = e.target.files[0];
        if (!f)
            return;
        if (f.size > 10000000)
            throw Error('File exceeds 10 MB');
        const j = JSON.parse(await f.text());
        if (j.format !== 'eagle-lake-hunts' || j.version !== 1 || !Array.isArray(j.records) || j.records.some(r => !validate(r)))
            throw Error('Not a valid Broken Door hunt log');
        if (busy)
            throw Error('Another operation is running');
        if (!confirm('Import missing records as your own? Existing records will not change.'))
            return;
        busy = true;
        try {
            const result = await cloud.importNew(j.records);
            logs = (await cloud.list()).filter(r => byId.has(r.stand));
            render();
            toast(`Imported ${result} new record(s).`);
        }
        finally {
            busy = false;
        }
    }
    catch (err) {
        toast(`Import failed: ${err.message}`);
    }
    finally {
        e.target.value = '';
    }
};

// Stand planner: terrain, access and wind
/* Stand planner: all geographic computations run locally after authentication. */

function buildTrailAccess(D, opt, scout = false) {
    if (!D.camp || !D.scout?.fields || (!scout && !D.trails?.length))
        return { error: 'Camp and terrain data are required to estimate access.' };
    const { cols: C, rows: R, step: S, fields } = D.scout,
        N = C * R,
        dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    const decode = k => {
        const f = fields[k],
            v = Uint8Array.from(atob(f.data), c => c.charCodeAt(0)),
            d = new DataView(v.buffer),
            a = new Float32Array(N);
        for (let i = 0; i < N; i++) {
            let q = d.getInt16(i * 2, true);
            a[i] = q === -32768 ? NaN : q / f.scale;
        }
        return a;
    };
    const z = decode('elev_2019'),
        old = decode('elevation'),
        land = decode('land'),
        inside = decode('inside');
    for (let i = 0; i < N; i++)
        if (!Number.isFinite(z[i]))
            z[i] = old[i];
    const xy = i => [(i % C + .5) * S, (Math.floor(i / C) + .5) * S],
        cell = (x, y) => {
        let c = Math.floor(x / S), r = Math.floor(y / S);
        return c < 0 || r < 0 || c >= C || r >= R ? -1 : r * C + c;
    },
        dry = i => i >= 0 && Number.isFinite(z[i]) && (land[i] === 1 || land[i] === 4),
        trail = new Uint8Array(N),
        trailLinks = new Uint8Array(N),
        blocked = new Uint8Array(N),
        samples = [],
        segments = [],
        buckets = new Map(),
        B = 100;
    function lines(path) {
        return [...path.matchAll(/([ML])\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/g)].map(m => [m[1], +m[2], +m[3]]);
    }
    function raster(path, mask, isTrail) {
        let p = null, previous = -1;
        for (let [cmd, x, y] of lines(path)) {
            if (cmd === 'M' || !p) {
                p = [x, y];
                previous = -1;
                continue;
            }
            let [a, b] = p;
            let n = Math.max(1, Math.ceil(Math.hypot(x - a, y - b) / 2));
            if (isTrail) {
                const seg = [a, b, x, y];
                segments.push(seg);
                for (let j = Math.floor(Math.min(a, x) / B); j <= Math.floor(Math.max(a, x) / B); j++)
                    for (let k = Math.floor(Math.min(b, y) / B); k <= Math.floor(Math.max(b, y) / B); k++) {
                        let key = j + ',' + k;
                        if (!buckets.has(key))
                            buckets.set(key, []);
                        buckets.get(key).push(seg);
                    }
            }
            for (let j = 0; j <= n; j++) {
                let xx = a + (x - a) * j / n, yy = b + (y - b) * j / n, i = cell(xx, yy);
                if (i >= 0) {
                    mask[i] = 1;
                    if (isTrail) {
                        samples.push([xx, yy, i]);
                        if (scout && previous >= 0 && previous !== i) {
                            const dx = i % C - previous % C, dy = Math.floor(i / C) - Math.floor(previous / C);
                            const forward = dirs.findIndex(([a, b]) => a === dx && b === dy);
                            const reverse = dirs.findIndex(([a, b]) => a === -dx && b === -dy);
                            if (forward >= 0) {
                                trailLinks[previous] |= 1 << forward;
                                trailLinks[i] |= 1 << reverse;
                            }
                        }
                    }
                }
                previous = i;
            }
            p = [x, y];
        }
    }
    function blockWaterPath(path, polygon) {
        const crossings = new Map();
        let first, previous;
        function addEdge(point) {
            const [x1, y1] = previous, [x2, y2] = point;
            const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / Math.min(2, S / 4)));
            for (let i = 0; i < steps; i++) {
                const a = i / steps, b = (i + 1) / steps;
                const xs = [x1 + (x2 - x1) * a, x1 + (x2 - x1) * b];
                const ys = [y1 + (y2 - y1) * a, y1 + (y2 - y1) * b];
                for (let row = Math.max(0, Math.floor(Math.min(...ys) / S)); row < R && row <= Math.floor(Math.max(...ys) / S); row++)
                    for (let col = Math.max(0, Math.floor(Math.min(...xs) / S)); col < C && col <= Math.floor(Math.max(...xs) / S); col++)
                        blocked[row * C + col] = 1;
            }
            if (polygon) {
                const from = Math.max(0, Math.ceil(Math.min(y1, y2) / S - .5));
                const to = Math.min(R, Math.ceil(Math.max(y1, y2) / S - .5));
                for (let row = from; row < to; row++) {
                    const x = x1 + (x2 - x1) * ((row + .5) * S - y1) / (y2 - y1);
                    if (!crossings.has(row))
                        crossings.set(row, []);
                    crossings.get(row).push(x);
                }
            }
        }
        function closeRing() {
            if (polygon && previous)
                addEdge(first);
            previous = null;
        }
        let command = 'M';
        for (const token of path.matchAll(/([MLZ])|(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)/gi)) {
            if (token[1]) {
                command = token[1].toUpperCase();
                if (command === 'Z')
                    closeRing();
                continue;
            }
            const point = [+token[2], +token[3]];
            if (command === 'M' || !previous) {
                closeRing();
                first = point;
                command = 'L';
            }
            else
                addEdge(point);
            previous = point;
        }
        closeRing();
        for (const [row, xs] of crossings) {
            xs.sort((a, b) => a - b);
            for (let i = 0; i + 1 < xs.length; i += 2)
                for (let col = Math.max(0, Math.ceil(xs[i] / S - .5)); col < C && (col + .5) * S < xs[i + 1]; col++)
                    blocked[row * C + col] = 1;
        }
    }
    for (const t of D.trails ?? [])
        raster(t.path, trail, true);
    for (const p of D.water?.watercourses ?? [])
        if (scout) blockWaterPath(p, false);
        else raster(p, blocked, false);
    if (scout)
        for (const p of [...(D.water?.waterbodies ?? []), ...(D.water?.wetlands ?? [])])
            blockWaterPath(p, true);

    function trailDistance(x, y, limit) {
        let best = Infinity;
        for (let a = Math.floor((x - limit) / B); a <= Math.floor((x + limit) / B); a++)
            for (let b = Math.floor((y - limit) / B); b <= Math.floor((y + limit) / B); b++)
                for (const [x1, y1, x2, y2] of buckets.get(a + ',' + b) || []) {
                    let dx = x2 - x1,
                        dy = y2 - y1,
                        t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
                    best = Math.min(best, Math.hypot(x - x1 - t * dx, y - y1 - t * dy));
                }
        return best;
    }
    // A conservative screen: no mapped wetlands, open water or watercourse cells.
    const safe = i => dry(i) && !blocked[i];
    const onTrail = (i, j, direction) => scout ? Boolean(trailLinks[i] & (1 << direction)) : Boolean(trail[j]);
    let origin = -1, originDist = Infinity;
    for (const [x, y, i] of samples) {
        let d = Math.hypot(x - D.camp.x, y - D.camp.y);
        if (safe(i) && d < originDist) {
            origin = i;
            originDist = d;
        }
    }
    if (originDist > 50)
        origin = -1;
    if (origin < 0 && !scout)
        return { error: 'No dry, mapped trail within 50 m of BDHC. Verify the camp access trail before routing.' };
    class Heap {
        constructor(preferShorter) {
            this.a = [];
            this.preferShorter = preferShorter;
        }
        before(a, b) {
            return a[0] < b[0] || (this.preferShorter && a[0] === b[0] && a[2] < b[2]);
        }
        push(v) {
            let a = this.a, i = a.length;
            a.push(v);
            while (i) {
                let p = (i - 1) >> 1;
                if (!this.before(v, a[p]))
                    break;
                a[i] = a[p];
                i = p;
            }
            a[i] = v;
        }
        pop() {
            let a = this.a, top = a[0], v = a.pop();
            if (a.length) {
                let i = 0;
                while (2 * i + 1 < a.length) {
                    let j = 2 * i + 1;
                    if (j + 1 < a.length && this.before(a[j + 1], a[j]))
                        j++;
                    if (!this.before(a[j], v))
                        break;
                    a[i] = a[j];
                    i = j;
                }
                a[i] = v;
            }
            return top;
        }
    }
    function search(seeds, { atv = false, maxGrade, maxDist = Infinity, trailPoints, shortest = false, proposed = false }) {
        let dist = new Float64Array(N).fill(Infinity),
            length = new Float64Array(N).fill(Infinity),
            peak = new Float32Array(N),
            prev = new Int32Array(N).fill(-1),
            root = new Int32Array(N).fill(-1),
            h = new Heap(proposed);
        for (const i of seeds) {
            const start = trailPoints?.get(i)?.distance ?? 0;
            dist[i] = start;
            length[i] = start;
            root[i] = i;
            h.push([start, i, start]);
        }
        while (h.a.length) {
            let [cost, i, traveled] = h.pop();
            if (cost !== dist[i] || traveled !== length[i])
                continue;
            let x = i % C, y = Math.floor(i / C);
            for (let direction = 0; direction < dirs.length; direction++) {
                const [dx, dy] = dirs[direction];
                let a = x + dx, b = y + dy;
                if (a < 0 || a >= C || b < 0 || b >= R)
                    continue;
                let j = b * C + a;
                const existing = atv && onTrail(i, j, direction);
                const needsParcel = !atv || (proposed && !existing);
                if (!safe(j) || (atv && !proposed && !existing) || (needsParcel && (inside[i] !== 1 || inside[j] !== 1)))
                    continue;
                if (dx && dy && (!safe(y * C + a) || !safe(b * C + x) || (needsParcel && (inside[y * C + a] !== 1 || inside[b * C + x] !== 1))))
                    continue;
                const d = S * Math.hypot(dx, dy), grade = Math.abs(z[i] - z[j]) / d * 100;
                const nextLength = traveled + d;
                if (grade > maxGrade || nextLength > maxDist)
                    continue;
                const stepCost = proposed ? (existing ? 0 : d) : shortest ? d : d * (1 + 2 * (grade / maxGrade) ** 2);
                const next = cost + stepCost;
                if (next < dist[j] || (proposed && next === dist[j] && nextLength < length[j])) {
                    dist[j] = next;
                    length[j] = nextLength;
                    peak[j] = Math.max(peak[i], grade);
                    prev[j] = i;
                    root[j] = root[i];
                    h.push([next, j, nextLength]);
                }
            }
        }
        return {
            dist, length, peak, prev, root
        };
    }
    const atv = search(origin < 0 ? [] : [origin], { atv: true, maxGrade: opt.atvGrade }), parking = [];
    for (let i = 0; i < N; i++)
        if (trail[i] && inside[i] === 1 && safe(i) && Number.isFinite(atv.dist[i]))
            parking.push(i);
    if (!parking.length && !scout)
        return { error: 'No eligible parking cells connected to camp. Review mapped trails and crossings.' };
    // Scout routes use walking distance as the cost and retain the trail sample for parking.
    const trailPoints = scout ? new Map() : null;
    if (trailPoints) {
        for (const [x, y, i] of samples) {
            if (inside[i] !== 1 || !Number.isFinite(atv.dist[i]))
                continue;
            const [cx, cy] = xy(i), distance = Math.hypot(x - cx, y - cy);
            if (distance < (trailPoints.get(i)?.distance ?? Infinity))
                trailPoints.set(i, { point: [x, y], distance });
        }
    }
    const walk = search(parking, { maxGrade: opt.walkGrade, maxDist: opt.maxWalk, trailPoints, shortest: scout });
    function routeCells(i, prev) {
        const cells = [];
        while (i >= 0) {
            cells.push(i);
            i = prev[i];
        }
        return cells;
    }
    const route = (i, prev) => routeCells(i, prev).map(xy);
    let proposedATV;
    function propose(i, endpointDistance, destination) {
        const camp = cell(D.camp.x, D.camp.y);
        // When a connector is needed, search from camp itself if its cell can be routed.
        const start = safe(camp) && inside[camp] === 1 ? camp : origin;
        if (start < 0 || endpointDistance > opt.maxWalk)
            return null;

        proposedATV ??= search([start], { atv: true, maxGrade: opt.atvGrade, proposed: true });
        const foot = search([i], { maxGrade: opt.walkGrade, maxDist: opt.maxWalk - endpointDistance, shortest: true });
        let park = -1, bestNew = Infinity, bestTotal = Infinity;
        for (let j = 0; j < N; j++) {
            const newLength = proposedATV.dist[j], total = proposedATV.length[j] + foot.length[j];
            if (Number.isFinite(total) && (newLength < bestNew || (newLength === bestNew && total < bestTotal))) {
                park = j;
                bestNew = newLength;
                bestTotal = total;
            }
        }
        if (park < 0)
            return null;

        const atvCells = routeCells(park, proposedATV.prev).reverse(), atvSegments = [];
        for (let j = 1; j < atvCells.length; j++) {
            const a = atvCells[j - 1], b = atvCells[j];
            const dx = b % C - a % C, dy = Math.floor(b / C) - Math.floor(a / C);
            const direction = dirs.findIndex(([x, y]) => x === dx && y === dy);
            const proposed = !onTrail(a, b, direction);
            const tail = atvSegments.at(-1);
            if (tail?.proposed === proposed)
                tail.points.push(xy(b));
            else
                atvSegments.push({ proposed, points: [xy(a), xy(b)] });
        }
        const walkRoute = route(park, foot.prev);
        if (endpointDistance)
            walkRoute.push(destination);
        return {
            atvSegments, walkRoute, newTrailLength: bestNew, atvLength: proposedATV.length[park],
            walkLength: foot.length[park] + endpointDistance, atvPeak: proposedATV.peak[park], walkPeak: foot.peak[park]
        };
    }
    return { atv, walk, originDist, parking, trailPoints, cell, xy, safe, inside, trailDistance, decode, route, propose };
}

const scoutATVMaxAngle = 15;
const scoutAccessDefaults = {
    atvGrade: 100 * Math.tan(scoutATVMaxAngle * Math.PI / 180),
    walkGrade: +$('planWalkGrade').defaultValue,
    maxWalk: +$('planMaxWalk').defaultValue
};
let scoutTrailAccess;

function scoutAccessAt(x, y) {
    if (!scoutTrailAccess) {
        try {
            scoutTrailAccess = buildTrailAccess(D, scoutAccessDefaults, true);
        }
        catch (error) {
            console.error('Could not build scout trail access', error);
            scoutTrailAccess = { error: 'Trail routing data could not be loaded.' };
        }
    }
    if (scoutTrailAccess.error)
        return scoutTrailAccess;
    return routeToScoutPoint(scoutTrailAccess, scoutAccessDefaults.maxWalk, x, y);
}

function routeToScoutPoint(access, maxWalk, x, y) {
    const { atv, walk, trailPoints, cell, xy, safe, inside, route, propose } = access;
    const i = cell(x, y);
    if (!safe(i) || inside[i] !== 1)
        return { error: 'This point is outside mapped dry land on the property.' };
    const [cx, cy] = xy(i), endpointDistance = Math.hypot(x - cx, y - cy);
    const park = walk.root[i];
    if (park < 0 || walk.length[i] + endpointDistance > maxWalk)
        return propose(i, endpointDistance, [x, y]) ?? {
            error: `No route found in the mapped terrain, even with new trail. Limits: ${maxWalk} m on foot, ${scoutATVMaxAngle}° ATV incline, and no water crossings.`
        };

    const atvRoute = route(park, atv.prev).reverse(), walkRoute = route(i, walk.prev).reverse();
    const { point, distance } = trailPoints.get(park);
    if (distance) {
        atvRoute.push(point);
        walkRoute.unshift(point);
    }
    if (endpointDistance)
        walkRoute.push([x, y]);
    return {
        atvSegments: [{ proposed: false, points: atvRoute }], walkRoute, newTrailLength: 0,
        atvLength: atv.length[park] + distance,
        walkLength: walk.length[i] + endpointDistance, atvPeak: atv.peak[park], walkPeak: walk.peak[i]
    };
}

function planStands(D, opt) {
    const access = buildTrailAccess(D, opt);
    if (access.error)
        return access;
    const { atv, walk, originDist, parking, cell, xy, safe, inside, trailDistance, decode, route } = access;
    const { cols: C, rows: R } = D.scout, N = C * R,
        bins = Array.from({ length: 8 }, (_, i) => i * Math.PI / 4),
        coverage = decode('coverage'),
        hab = decode(opt.species + '_v4'),
        slope = decode('slope');
    let scores = [];
    for (let i = 0; i < N; i++)
        if (inside[i] === 1 && safe(i) && coverage[i] >= .5 && Number.isFinite(hab[i]))
            scores.push(hab[i]);
    scores.sort((a, b) => a - b);
    let lo = scores[Math.floor(scores.length * .1)],
        hi = scores[Math.floor(scores.length * .9)],
        norm = v => Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1)));
    // Regional winds are FROM a compass sector. Weight high habitat upwind, not downwind.
    function windFit(x, y) {
        let v = 0, w = 0;
        for (let k = 0; k < 8; k++)
            for (let radius of [60, 120, 180]) {
                let a = bins[k], j = cell(x + Math.sin(a) * radius, y - Math.cos(a) * radius);
                if (j < 0 || !safe(j) || !Number.isFinite(hab[j]))
                    continue;
                let weight = Math.max(0, norm(hab[j]) - .25);
                if (!weight)
                    continue;
                let f = 0;
                for (let m = 0; m < 8; m++)
                    f += opt.wind[m] * (.5 + .5 * Math.cos(a - bins[m]));
                v += weight * f;
                w += weight;
            }
        return w ? v / w : .5;
    }
    let candidates = [], reachable = 0;
    for (let r = 1; r < R; r += 3)
        for (let c = 1; c < C; c += 3) {
            let i = r * C + c;
            if (inside[i] !== 1 || !safe(i) || coverage[i] < .5 || !Number.isFinite(hab[i]) || !Number.isFinite(walk.dist[i]) || slope[i] > 12)
                continue;
            let [x, y] = xy(i), park = walk.root[i], [px, py] = xy(park), parkDist = Math.hypot(x - px, y - py);
            if (parkDist < 158 || D.stands.some(s => Math.hypot(s.x - x, s.y - y) < 400))
                continue;
            let td = trailDistance(x, y, opt.trailMin + 100);
            if (td < opt.trailMin)
                continue;
            reachable++;
            let wind = windFit(x, y), walkRoute = route(i, walk.prev), approach = 0, count = 0;
            for (let j = 0; j < walkRoute.length; j += 4) {
                approach += windFit(...walkRoute[j]);
                count++;
            }
            approach = count ? approach / count : .5;
            let windIndex = .75 * wind + .25 * approach,
                access = .35 * Math.max(0, 1 - (walk.length[i] - 150) / Math.max(1, opt.maxWalk - 150)) + .30 * (1 - walk.peak[i] / opt.walkGrade) + .20 * Math.max(0, 1 - atv.length[park] / 3000) + .15 * (1 - atv.peak[park] / opt.atvGrade);
            let score = .55 * norm(hab[i]) + .25 * windIndex + .20 * access;
            candidates.push({
                i,
                x,
                y,
                park,
                parkDist,
                trailDist: Number.isFinite(td) ? td : null,
                habitat: hab[i],
                wind,
                approach,
                score,
                walkLength: walk.length[i],
                walkPeak: walk.peak[i],
                atvLength: atv.length[park],
                atvPeak: atv.peak[park]
            });
        }
    candidates.sort((a, b) => b.score - a.score);
    let results = [];
    for (const c of candidates) {
        if (results.some(a => Math.hypot(a.x - c.x, a.y - c.y) < 400))
            continue;
        c.atvRoute = route(c.park, atv.prev).reverse();
        c.walkRoute = route(c.i, walk.prev).reverse();
        results.push(c);
        if (results.length === opt.count)
            break;
    }
    return {
        results, originDist, reachable, parking: parking.length
    };
}

// Planner controls and historical wind data
const plannerCompass = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
let planResults = [],
    planSelected = -1,
    planSpecies = 'deer',
    planMarkers = [],
    windCache = null,
    plannerWindLabel = '';
let drawnPlanResults, drawnPlanSelection, drawnScoutAccess;

function plannerStatus(message) {
    $('plannerStatus').textContent = message;
}

async function historicalWind(month) {
    // ERA5 provides 10 m wind speed and direction; ERA5-Land alone does not.
    // Send rounded regional coordinates only, not private stands or hunt records.
    if (!['all', '09', '10', '11'].includes(month))
        throw Error('Invalid historical month');
    if (!windCache) {
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30000);
        try {
            const years = [2021, 2022, 2023, 2024, 2025];
            const data = await Promise.all(years.map(async (year) => {
                const q = new URLSearchParams({
                    latitude: '45.8',
                    longitude: '-79.5',
                    start_date: year + '-09-01',
                    end_date: year + '-11-30',
                    hourly: 'wind_direction_10m,wind_speed_10m',
                    models: 'era5',
                    wind_speed_unit: 'kmh',
                    timezone: 'America/Toronto'
                });
                const r = await fetch('https://archive-api.open-meteo.com/v1/archive?' + q, { signal: controller.signal });
                if (!r.ok)
                    throw Error('Historical weather HTTP ' + r.status + ' (' + year + ')');
                const j = await r.json(), h = j.hourly;
                if (!Array.isArray(h?.time) || !Array.isArray(h?.wind_direction_10m) || !Array.isArray(h?.wind_speed_10m) || h.time.length !== h.wind_direction_10m.length || h.time.length !== h.wind_speed_10m.length)
                    throw Error('Missing or inconsistent wind arrays (' + year + ')');
                return h;
            }));
            windCache = data;
        }
        finally {
            clearTimeout(timer);
        }
    }
    let counts = Array(8).fill(0), total = 0, calm = 0, missing = 0, eligible = 0;
    for (const h of windCache)
        for (let i = 0; i < h.time.length; i++) {
            const t = h.time[i],
                hr = +t.slice(11, 13),
                m = t.slice(5, 7),
                d = h.wind_direction_10m[i],
                speed = h.wind_speed_10m[i];
            if (!Number.isFinite(hr) || hr < 6 || hr >= 19 || !['09', '10', '11'].includes(m) || (month !== 'all' && m !== month))
                continue;
            eligible++;
            if (!Number.isFinite(d) || !Number.isFinite(speed) || d < 0 || d > 360 || speed < 0) {
                missing++;
                continue;
            }
            if (speed < 2) {
                calm++;
                continue;
            }
            counts[Math.round(d / 45) % 8]++;
            total++;
        }
    if (total < 100) {
        windCache = null;
        throw Error(`Not enough historical wind samples: ${total} valid non-calm, ${missing} missing/invalid, ${calm} calm out of ${eligible} eligible hours (ERA5; need at least 100)`);
    }
    return { weights: counts.map(c => c / total), label: `ERA5 · 2021–2025 · 06:00–18:59 local · ${total.toLocaleString()} non-calm hourly samples (${calm} calm, ${missing} missing excluded)` };
}

// Planner results and map routes

function clearPlan() {
    planResults = [];
    planSelected = -1;
    $('plannerResults').replaceChildren();
    $('plannerWind').textContent = '';
    $('clearPlan').hidden = true;
    plannerStatus('No analysis results.');
    if (scoutPoint && !scoutPoint.access)
        scoutPoint.access = scoutAccessAt(scoutPoint.x, scoutPoint.y);
    drawPlan();
    if (scoutPoint)
        renderScout();
}

function pathForRoute(points) {
    return points.map(([x, y], i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ');
}

function drawPlan() {
    const access = scoutPoint?.access;
    if (planResults === drawnPlanResults && planSelected === drawnPlanSelection && access === drawnScoutAccess)
        return;
    drawnPlanResults = planResults;
    drawnPlanSelection = planSelected;
    drawnScoutAccess = access;
    const layer = $('plannerLayer');
    layer.replaceChildren();
    planMarkers = [];
    const chosen = access || planResults[planSelected];
    if (chosen?.walkRoute) {
        const atvSegments = chosen.atvSegments ?? [{ proposed: false, points: chosen.atvRoute }];
        const paths = atvSegments.map(({ points, proposed }) => [points, proposed ? '#008477' : '#6c3cc2', '']);
        paths.push([chosen.walkRoute, '#e67e22', '6 5']);
        for (const [route, color, dash] of paths)
            element('path', {
                d: pathForRoute(route),
                fill: 'none',
                stroke: color,
                'stroke-width': 3,
                'stroke-dasharray': dash,
                'stroke-linejoin': 'round',
                'vector-effect': 'non-scaling-stroke',
                'pointer-events': 'none'
            }, layer);
        const [x, y] = chosen.walkRoute[0], g = element('g', { 'pointer-events': 'none' }, layer);
        element('rect', {
            x: -9,
            y: -9,
            width: 18,
            height: 18,
            rx: 3,
            fill: '#6c3cc2',
            stroke: '#fff',
            'stroke-width': 2
        }, g);
        element('text', {
            y: 4, 'text-anchor': 'middle', fill: '#fff', 'font-size': 10, 'font-weight': 800
        }, g).textContent = 'P';
        planMarkers.push({ g, x, y });
    }
    for (let i = planResults.length - 1; i >= 0; i--) {
        const p = planResults[i],
            g = element('g', {
            class: 'standmarker',
            role: 'button',
            tabindex: 0,
            'aria-label': `Proposed stand ${i + 1}`
        }, layer);
        element('circle', {
            r: 13,
            fill: '#f5c55b',
            stroke: i === planSelected ? '#6c3cc2' : '#795119',
            'stroke-width': 2.5
        }, g);
        element('text', {
            y: 4,
            'text-anchor': 'middle',
            'font-size': 11,
            'font-weight': 800,
            fill: '#39280d',
            'pointer-events': 'none'
        }, g).textContent = 'P' + (i + 1);
        element('title', {}, g).textContent = `Proposed stand ${i + 1}`;
        g.onclick = e => {
            e.stopPropagation();
            selectPlan(i);
        };
        g.onkeydown = e => {
            if (['Enter', ' '].includes(e.key)) {
                e.preventDefault();
                e.stopPropagation();
                selectPlan(i);
            }
        };
        planMarkers.push({ g, x: p.x, y: p.y });
    }
    scalePlanMarkers();
}

function scalePlanMarkers() {
    if (!planMarkers.length)
        return;
    let scale = view.w / Math.max(1, svg.clientWidth);
    for (const { g, x, y } of planMarkers)
        g.setAttribute('transform', `translate(${x} ${y}) scale(${scale})`);
}

function selectPlan(i) {
    const p = planResults[i];
    if (!p)
        return;
    if ($('plannerDialog').open)
        $('plannerDialog').close();
    species = planSpecies;
    center(p);
    openScout(p.x, p.y, i);
}

function scoutAccessDetails(access) {
    if (access.error)
        return `<div class="notice">${esc(access.error)}</div><div class="subhead">Habitat overview</div>`;
    const peakAngle = Math.atan(access.atvPeak / 100) * 180 / Math.PI;
    return `<p class="hint">Purple: existing ATV trail. ${access.newTrailLength ? 'Teal: proposed ATV trail. ' : ''}Dashed orange: walking path. P: parking.</p><div class="statgrid">${stat('Walking distance', Math.round(access.walkLength) + ' m', `${scoutAccessDefaults.maxWalk} m limit · ${access.walkPeak.toFixed(1)}% peak grade`)}${stat('ATV route distance', Math.round(access.atvLength) + ' m', `${peakAngle.toFixed(1)}° peak incline · ${scoutATVMaxAngle}° limit`)}${stat('Proposed new ATV trail', Math.round(access.newTrailLength) + ' m')}</div><p class="hint">Estimated from mapped terrain and waterways. Verify trail conditions and proposed clearing on the ground.</p><div class="subhead">Habitat overview</div>`;
}

function plannerDetails(p, i) {
    return `<div class="notice"><strong>Proposed stand ${i + 1} · ${planSpecies === 'deer' ? 'Deer' : 'Bear'}</strong><br>Planner index ${(p.score * 100).toFixed(1)} / 100 (relative, not a probability). Purple: ATV route. Dashed orange: walking route. P: parking.</div><div class="statgrid">${stat('V4 habitat', (p.habitat * 100).toFixed(1) + '/100')}${stat('Wind alignment', (p.wind * 100).toFixed(0) + '/100')}${stat('Approach wind alignment', (p.approach * 100).toFixed(0) + '/100')}${stat('Trail setback', p.trailDist == null ? 'Beyond search radius' : Math.round(p.trailDist) + ' m')}${stat('Parking setback', Math.round(p.parkDist) + ' m', 'Straight line to grid parking point')}${stat('Walking distance', Math.round(p.walkLength) + ' m')}${stat('ATV trail distance', Math.round(p.atvLength) + ' m')}${stat('Peak ATV grade', p.atvPeak.toFixed(1) + '%')}${stat('Peak walking grade', p.walkPeak.toFixed(1) + '%')}</div><p class="hint">${esc(plannerWindLabel)}. Regional wind is not stand-level wind. Routes are screened on a 10 m grid, not verified for ATV use or legal access. Check trails, parking, bridges, cross slopes and actual scent before using.</p>`;
}
$('plannerBtn').onclick = () => {
    $('planSpecies').value = species;
    $('plannerDialog').showModal();
};
$('clearPlan').onclick = clearPlan;
$('plannerForm').onsubmit = async (e) => {
    e.preventDefault();
    const button = $('runPlanner');
    button.disabled = true;
    clearPlan();
    try {
        let source = $('planWind').value, wind;
        if (source === 'history') {
            plannerStatus('Retrieving historical fall winds…');
            wind = await historicalWind($('planMonth').value);
        }
        else {
            let weights = Array(8).fill(0);
            weights[+source] = 1;
            wind = { weights, label: 'Manual wind from ' + plannerCompass[+source] + ' (not historical climatology)' };
        }
        plannerWindLabel = wind.label;
        let order = wind.weights.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]);
        $('plannerWind').textContent = wind.label + ' · ' + order.filter(x => x[0] > 0).map(([v, i]) => plannerCompass[i] + ' ' + Math.round(v * 100) + '%').join(' · ');
        plannerStatus('Screening routes and stand locations…');
        await new Promise(r => setTimeout(r, 40));
        planSpecies = $('planSpecies').value;
        const opt = {
            species: planSpecies,
            atvGrade: +$('planATV').value,
            walkGrade: +$('planWalkGrade').value,
            maxWalk: +$('planMaxWalk').value,
            trailMin: +$('planTrail').value,
            wind: wind.weights,
            count: +$('planCount').value
        };
        const result = planStands(D, opt);
        if (result.error)
            throw Error(result.error);
        planResults = result.results;
        plannerStatus(`${result.reachable} eligible sampled locations · ${planResults.length} separated proposals. Mapped starting trail is ~${Math.round(result.originDist)} m from camp.` + (planResults.length ? '' : ' No candidate passed all limits. The 400 m stand spacing and 150 m parking minimum are enforced; consider a longer walking limit or inspect trail connectivity.'));
        $('plannerResults').innerHTML = planResults.map((p, i) => `<div class="record"><div class="desc"><strong>P${i + 1} · ${(p.score * 100).toFixed(1)}/100 planner index</strong><div>Habitat ${(p.habitat * 100).toFixed(1)} · wind ${(p.wind * 100).toFixed(0)} · walk ${Math.round(p.walkLength)} m · ATV ${Math.round(p.atvLength)} m</div><div>Parking ${Math.round(p.parkDist)} m away · trail ${p.trailDist == null ? 'beyond search radius' : Math.round(p.trailDist) + ' m'} · peak grades ${p.atvPeak.toFixed(1)}% ATV / ${p.walkPeak.toFixed(1)}% walking</div></div><button type="button" data-plan="${i}">View on map</button></div>`).join('');
        $('clearPlan').hidden = !planResults.length;
        drawPlan();
    }
    catch (err) {
        plannerStatus('Analysis unavailable: ' + err.message + '. If historical winds could not load, choose a manual wind direction and rerun.');
    }
    finally {
        button.disabled = false;
    }
};
$('plannerResults').onclick = e => {
    const b = e.target.closest('[data-plan]');
    if (b)
        selectPlan(+b.dataset.plan);
};

// Application startup
$('methodLink').href = cloud.assets['method.txt'];
$('csvLink').href = cloud.assets['stand_rankings.csv'];
$('refreshBtn').onclick = () => {
    closeMenu();
    refreshRecords();
};
drawStatic();
resetView();
render();
new ResizeObserver(() => {
    if (!$('mapPage').hidden && resizeView())
        updateView();
}).observe(svg);
