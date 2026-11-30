import { Map, Marker, NavigationControl, Popup, ScaleControl } from './vendor/maplibre-gl.mjs';

const LAYERS = JSON.parse(document.getElementById('layers').textContent);

const circled = (colour, glyph) => `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="${colour}" stroke="#fff" stroke-width="1.5"/><g fill="#fff">${glyph}</g></svg>`;
const TENT = '<path d="M12 5 L4.5 18 H10 L12 13.5 L14 18 H19.5 Z"/>';
const HUT = '<path d="M12 5 L4.5 11.5 H6.5 V18 H10.5 V13.5 H13.5 V18 H17.5 V11.5 H19.5 Z"/>';
const CARAVAN = '<path d="M5 8 H16 Q19 8 19 11.5 V14 H5 Z M5 14 H2.5 V13 H5 Z"/><circle cx="10" cy="15.5" r="2.2"/>';
const TOILET = '<text x="12" y="15.5" text-anchor="middle" font-family="sans-serif" font-size="9" font-weight="700">WC</text>';

// Kinds of place in the /api/camps snapshot. Every kind but toilet can be clicked to add an overnight stop.
const KINDS = [
	{ id: 'bush', label: 'Bush camps', one: 'bush camp', svg: circled('#1b5e20', TENT) },
	{ id: 'camp', label: 'Campgrounds', one: 'campground', svg: circled('#43a047', TENT) },
	{ id: 'hut', label: 'Huts', one: 'hut', svg: circled('#6a1b9a', HUT) },
	{ id: 'caravan', label: 'Caravan parks', one: 'caravan park', svg: circled('#757575', CARAVAN) },
	{ id: 'toilet', label: 'Toilets (zoom in)', one: 'toilet', svg: circled('#0277bd', TOILET) },
].map((kind) => ({ ...kind, image: `data:image/svg+xml,${encodeURIComponent(kind.svg)}` }));
const KIND_NAMES = Object.fromEntries(KINDS.map((kind) => [kind.id, kind.one]));

const TRAIL_COLOUR = '#e6007e';
const TRAIL_SWATCH = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24"><path d="M2 17 Q8 3 13 12 T22 7" fill="none" stroke="${TRAIL_COLOUR}" stroke-width="3" stroke-dasharray="5 2.5"/></svg>`;
// Everything with a show/hide checkbox: the place kinds plus the trail overlay.
const OVERLAYS = LAYERS.filter((layer) => layer.overlay);
const TOGGLES = [
	...KINDS,
	{ id: 'trails', label: 'Walking trails (zoom in)', image: `data:image/svg+xml,${encodeURIComponent(TRAIL_SWATCH)}` },
	...[...new Set(OVERLAYS.map((layer) => layer.overlay))].map((label) => ({ id: label, label })),
];

// Government tracks only published as vector data, fetched for the current view when zoomed in.
// They share the checkbox of the government track tile layers.
const OFFICIAL_TRACKS = OVERLAYS.find((layer) => layer.id === 'gov-nsw').overlay;
const OFFICIAL_COLOUR = '#5a32ff';
const VECTOR_TRACKS = [
	{
		id: 'gov-vic', bounds: [140.96, -39.2, 149.98, -33.98], attribution: 'Tracks &copy; State of Victoria (Vicmap Transport)',
		url: (bbox) => 'https://services-ap1.arcgis.com/P744lA0wf4LlBZ84/arcgis/rest/services/Vicmap_Transport/FeatureServer/1/query'
			+ `?where=${encodeURIComponent("feature_type_code='trail'")}&geometry=${bbox}&geometryType=esriGeometryEnvelope&inSR=4326&outSR=4326&outFields=ezi_road_name&f=geojson`,
	},
	{
		id: 'gov-sa', bounds: [129.0, -38.1, 141.0, -26.0], attribution: 'Trails &copy; Government of South Australia (DEW), CC BY',
		url: (bbox) => `/api/tracks/sa?bbox=${bbox}`,
	},
];
const DAY_COLOURS = ['#d0021b', '#1565c0', '#ef6c00', '#6a1b9a', '#00838f'];
const NIGHT_COLOUR = '#111';

const ROUTES_KEY = 'hikemap.routes';
const LAYER_KEY = 'hikemap.layer';
const VIEW_KEY = 'hikemap.view';
const HIDDEN_KEY = 'hikemap.hiddenKinds';
const RESTRICTED_KEY = 'hikemap.restricted';
const ELEVATION_KEY = 'hikemap.elevationOpen';
const $ = (id) => document.getElementById(id);
const setStatus = (text) => { $('status').textContent = text; };
const round = (value) => Math.round(value * 1e6) / 1e6;

// A route is { id, name, points, legs } where legs[i] joins points[i] to points[i + 1].
// A point is { pos: [lon, lat], night?: true, name?: string }; night marks an overnight stop.
// A leg is { coords: [[lon, lat, ele?]] }.
function loadRoutes() {
	try {
		const routes = JSON.parse(localStorage.getItem(ROUTES_KEY)) || [];
		// Routes saved before overnight stops existed stored points as bare [lon, lat].
		for (const route of routes) route.points = route.points.map((point) => (Array.isArray(point) ? { pos: point } : point));
		return routes;
	} catch {
		return [];
	}
}

function newRoute() {
	// Not crypto.randomUUID: it is unavailable over plain HTTP on the LAN.
	return { id: Date.now().toString(36), name: '', points: [], legs: [] };
}

let routes = loadRoutes();
if (!routes.length) routes.push(newRoute());
let current = routes[0];
let markers = [];

const joinLegs = (legs) => legs.flatMap((leg, i) => (i ? leg.coords.slice(1) : leg.coords));
const trackOf = (route) => joinLegs(route.legs);

// Splits a route into days at its overnight points. Each day is { legs, end } where end is the point it finishes at.
function daysOf(route) {
	const days = [];
	let legs = [];
	route.legs.forEach((leg, i) => {
		legs.push(leg);
		const end = route.points[i + 1];
		if (end.night || i === route.legs.length - 1) {
			days.push({ legs, end });
			legs = [];
		}
	});
	return days;
}

function metres([lon1, lat1], [lon2, lat2]) {
	const rad = Math.PI / 180;
	const a = Math.sin((lat2 - lat1) * rad / 2) ** 2
		+ Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
	return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

// Sums ascent and descent, ignoring wiggles under 10 m so elevation noise does not inflate totals.
function climb(elevations) {
	let up = 0, down = 0, reference = elevations[0];
	for (const elevation of elevations) {
		const delta = elevation - reference;
		if (Math.abs(delta) < 10) continue;
		if (delta > 0) up += delta; else down -= delta;
		reference = elevation;
	}
	return { up, down };
}

// Returns distance in metres, the [distance, elevation, lon, lat] profile, and climb totals for a track.
function measure(track) {
	let distance = 0;
	const profile = [];
	track.forEach((coord, i) => {
		if (i) distance += metres(track[i - 1], coord);
		if (coord[2] != null) profile.push([distance, coord[2], coord[0], coord[1]]);
	});
	return { distance, profile, ...climb(profile.map(([, ele]) => ele)) };
}

function describe({ distance, profile, up, down }) {
	return `${(distance / 1000).toFixed(1)} km` + (profile.length > 1 ? `, +${Math.round(up)} m / -${Math.round(down)} m` : '');
}

// --- terrain heights for straight legs ---

const TERRAIN_ZOOM = 12;
const TERRAIN_SIZE = 512;
const terrainTiles = new globalThis.Map();

function terrainTile(x, y) {
	const key = `${x}/${y}`;
	if (!terrainTiles.has(key)) {
		const pixels = fetch(`https://tiles.mapterhorn.com/${TERRAIN_ZOOM}/${x}/${y}.webp`)
			.then((response) => {
				if (!response.ok) throw new Error(`terrain tile ${response.status}`);
				return response.blob();
			})
			.then((blob) => createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
			.then((bitmap) => {
				const context = new OffscreenCanvas(TERRAIN_SIZE, TERRAIN_SIZE).getContext('2d', { willReadFrequently: true });
				context.drawImage(bitmap, 0, 0);
				return context.getImageData(0, 0, TERRAIN_SIZE, TERRAIN_SIZE).data;
			});
		pixels.catch(() => terrainTiles.delete(key));
		terrainTiles.set(key, pixels);
	}
	return terrainTiles.get(key);
}

async function elevation([lon, lat]) {
	const scale = 2 ** TERRAIN_ZOOM;
	const x = (lon + 180) / 360 * scale;
	const y = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * scale;
	const pixels = await terrainTile(Math.floor(x), Math.floor(y));
	const i = (Math.floor((y % 1) * TERRAIN_SIZE) * TERRAIN_SIZE + Math.floor((x % 1) * TERRAIN_SIZE)) * 4;
	// Terrarium encoding.
	return Math.round((pixels[i] * 256 + pixels[i + 1] + pixels[i + 2] / 256 - 32768) * 10) / 10;
}

// Replaces a two-point leg with points every 30 m or so, each carrying a terrain height.
async function fillStraight(leg, from, to) {
	const steps = Math.min(500, Math.max(1, Math.ceil(metres(from, to) / 30)));
	leg.coords = await Promise.all(Array.from({ length: steps + 1 }, async (_, i) => {
		const pos = [round(from[0] + (to[0] - from[0]) * i / steps), round(from[1] + (to[1] - from[1]) * i / steps)];
		return [...pos, await elevation(pos)];
	}));
}

// --- GPX ---

// Namespace of the hikemap elements stored in exported files.
const GPX_NS = 'https://github.com/jasparm/hikemap';

// One track per day and one segment per leg, overnight stops as waypoints for other apps,
// and the editable points in extensions so an exported file imports back unchanged.
function toGpx(route) {
	const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
	const name = escape(route.name || 'Untitled');
	const days = daysOf(route);
	const at = ([lon, lat]) => `lat="${lat}" lon="${lon}"`;
	const segment = (leg) => `<trkseg>\n${leg.coords.map((coord) =>
		`<trkpt ${at(coord)}>${coord[2] == null ? '' : `<ele>${coord[2]}</ele>`}</trkpt>`).join('\n')}\n</trkseg>`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="hikemap" xmlns="http://www.topografix.com/GPX/1/1" xmlns:hikemap="${GPX_NS}">
<metadata><name>${name}</name></metadata>
${route.points.filter((point) => point.night).map((point) =>
		`<wpt ${at(point.pos)}><name>${escape(point.name || 'Overnight stop')}</name><sym>Campground</sym></wpt>`).join('\n')}
${days.map((day, i) =>
		`<trk><name>${name}${days.length > 1 ? ` - Day ${i + 1}` : ''}</name>\n${day.legs.map(segment).join('\n')}\n</trk>`).join('\n')}
<extensions>
${route.points.map((point) =>
		`<hikemap:point ${at(point.pos)}${point.night ? ' night="1"' : ''}${point.name ? ` name="${escape(point.name)}"` : ''}/>`).join('\n')}
</extensions>
</gpx>
`;
}

function fromGpx(text, fallbackName) {
	const doc = new DOMParser().parseFromString(text, 'application/xml');
	if (doc.querySelector('parsererror')) throw new Error('not valid XML');
	const read = (node) => {
		const coord = [Number(node.getAttribute('lon')), Number(node.getAttribute('lat'))];
		const ele = node.querySelector('ele');
		if (ele) coord.push(Number(ele.textContent));
		return coord;
	};
	const valid = ([lon, lat, ele = 0]) => Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && Number.isFinite(ele);
	const name = doc.querySelector('metadata > name, trk > name, rte > name')?.textContent || fallbackName;

	// A file exported by hikemap: rebuild the points and one leg per segment.
	const saved = [...doc.getElementsByTagNameNS(GPX_NS, 'point')];
	const segments = [...doc.querySelectorAll('trkseg')].map((node) => [...node.querySelectorAll('trkpt')].map(read));
	if (saved.length && saved.length === segments.length + 1 && saved.every((node) => valid(read(node)))
		&& segments.every((coords) => coords.length > 1 && coords.every(valid))) {
		const points = saved.map((node) => ({
			pos: read(node),
			...(node.getAttribute('night') && { night: true }),
			...(node.getAttribute('name') && { name: node.getAttribute('name') }),
		}));
		return { ...newRoute(), name, points, legs: segments.map((coords) => ({ coords })) };
	}

	// Any other file: the whole track becomes one fixed leg.
	let nodes = [...doc.querySelectorAll('trkpt')];
	if (!nodes.length) nodes = [...doc.querySelectorAll('rtept')];
	const coords = nodes.map(read);
	if (coords.length < 2 || !coords.every(valid)) throw new Error('no usable track points');
	return { ...newRoute(), name, points: [{ pos: coords[0].slice(0, 2) }, { pos: coords.at(-1).slice(0, 2) }], legs: [{ coords }] };
}

// --- map ---

const savedLayer = localStorage.getItem(LAYER_KEY);
const BASES = LAYERS.filter((layer) => !layer.overlay);
const startLayer = BASES.some((layer) => layer.id === savedLayer) ? savedLayer : 'opentopo';
const noFeatures = { type: 'FeatureCollection', features: [] };

const style = { version: 8, sources: {}, layers: [] };
// Bases first, then overlays, so overlays draw on top. Overlay visibility is set by applyKinds.
for (const layer of [...BASES, ...OVERLAYS]) {
	style.sources[layer.id] = {
		type: 'raster', tiles: [`${location.origin}/tiles/${layer.id}/{z}/{x}/{y}`], tileSize: 256,
		minzoom: layer.minzoom, maxzoom: layer.maxzoom, attribution: layer.attribution, ...(layer.bounds && { bounds: layer.bounds }),
	};
	style.layers.push({ id: layer.id, type: 'raster', source: layer.id, layout: { visibility: layer.id === startLayer ? 'visible' : 'none' } });
	if (!layer.overlay) $('layer').add(new Option(layer.name, layer.id));
}
$('layer').value = startLayer;
// OpenStreetMap paths and tracks as vector data, drawn over whichever base map is showing.
style.sources.trails = { type: 'vector', url: 'https://tiles.openfreemap.org/planet' };
const trailFilter = ['any',
	['==', ['get', 'class'], 'track'],
	['all', ['==', ['get', 'class'], 'path'], ['!=', ['get', 'subclass'], 'cycleway']]];
style.layers.push({
	id: 'trails-casing', type: 'line', source: 'trails', 'source-layer': 'transportation', filter: trailFilter,
	paint: { 'line-color': '#fff', 'line-width': 4.5, 'line-opacity': 0.7 },
});
style.layers.push({
	id: 'trails', type: 'line', source: 'trails', 'source-layer': 'transportation', filter: trailFilter,
	paint: { 'line-color': ['match', ['get', 'class'], 'path', TRAIL_COLOUR, '#a05a00'], 'line-width': 2, 'line-dasharray': [3, 1.5] },
});
for (const { id, attribution } of VECTOR_TRACKS) {
	style.sources[id] = { type: 'geojson', data: noFeatures, attribution };
	style.layers.push({ id, type: 'line', source: id, paint: { 'line-color': OFFICIAL_COLOUR, 'line-width': 2 } });
}
style.sources.section = { type: 'geojson', data: noFeatures };
style.layers.push({
	id: 'section', type: 'line', source: 'section',
	layout: { 'line-cap': 'round', 'line-join': 'round' },
	paint: { 'line-color': '#ffeb3b', 'line-width': 12, 'line-opacity': 0.8 },
});
style.sources.route = { type: 'geojson', data: noFeatures };
style.layers.push({
	id: 'route', type: 'line', source: 'route',
	layout: { 'line-cap': 'round', 'line-join': 'round' },
	paint: { 'line-color': ['get', 'colour'], 'line-width': 4 },
});
style.sources.camps = { type: 'geojson', data: noFeatures, attribution: 'Campsites &copy; OpenStreetMap contributors' };
style.layers.push({
	id: 'toilets', type: 'symbol', source: 'camps', minzoom: 11, filter: ['==', ['get', 'kind'], 'toilet'],
	layout: { 'icon-image': 'toilet', 'icon-size': 0.8, 'icon-allow-overlap': true },
});
style.layers.push({
	id: 'camps', type: 'symbol', source: 'camps', minzoom: 7,
	layout: { 'icon-image': ['get', 'kind'], 'icon-allow-overlap': true },
});

let savedView = null;
try {
	savedView = JSON.parse(localStorage.getItem(VIEW_KEY));
} catch {
	// Unreadable saved view: fall back to the default.
}
const map = new Map({ container: 'map', style, center: savedView?.center ?? [134, -28], zoom: savedView?.zoom ?? 3.5 });
map.on('moveend', () => localStorage.setItem(VIEW_KEY, JSON.stringify({ center: map.getCenter().toArray(), zoom: map.getZoom() })));
map.addControl(new NavigationControl(), 'top-right');
map.addControl(new ScaleControl(), 'bottom-left');

// --- elevation chart ---

// Scales of the chart currently drawn, used by the hover handlers; null when nothing is drawn.
let chart = null;
// Section of the walk the chart is zoomed to, as [from, to] metres along it; null shows the whole walk.
let zoom = null;
// Where a drag across the chart started, in metres along the walk; null when not dragging.
let dragFrom = null;
const hoverDot = new Marker({ element: Object.assign(document.createElement('div'), { className: 'hover-dot' }) });

// Round axis values (steps of 1, 2 or 5 times a power of ten) covering low..high, about count of them.
function niceTicks(low, high, count) {
	const rough = (high - low) / count;
	const magnitude = 10 ** Math.floor(Math.log10(rough));
	const step = [1, 2, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= rough);
	const ticks = [];
	for (let i = Math.ceil(low / step); i * step <= high; i++) ticks.push(Number((i * step).toFixed(6)));
	return ticks;
}

function drawChart({ distance, profile }, days) {
	const svg = $('profile');
	chart = null;
	hoverDot.remove();
	const inside = ([metresAlong]) => !zoom || (metresAlong >= zoom[0] && metresAlong <= zoom[1]);
	if (zoom && profile.filter(inside).length < 2) zoom = null;
	profile = profile.filter(inside);
	const [from, to] = zoom ?? [0, distance];
	const drawn = profile.length > 1 && $('elevation').open;
	$('unzoom').hidden = !zoom;
	$('section').textContent = !zoom ? '' : `${(from / 1000).toFixed(1)}-${(to / 1000).toFixed(1)} km: `
		+ describe({ distance: to - from, profile, ...climb(profile.map(([, ele]) => ele)) });
	map.getSource('section').setData(!zoom || !drawn ? noFeatures
		: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: profile.map(([, , lon, lat]) => [lon, lat]) } });
	if (!drawn) return;

	const width = svg.clientWidth, height = svg.clientHeight;
	const left = 52, right = 16, top = 18, base = height - 22;
	const elevations = profile.map((point) => point[1]);
	let low = Math.min(...elevations), high = Math.max(...elevations);
	// Keep a nearly flat walk from being stretched into fake mountains.
	if (high - low < 20) [low, high] = [(low + high) / 2 - 10, (low + high) / 2 + 10];
	const x = (metresAlong) => left + (metresAlong - from) / (to - from) * (width - left - right);
	const y = (elevation) => top + (high - elevation) / (high - low) * (base - top);

	let travelled = 0;
	const dayStarts = days.slice(0, -1).map((day) => travelled += measure(joinLegs(day.legs)).distance);
	const shown = (metresAlong) => metresAlong > from && metresAlong < to;
	const line = profile.map(([metresAlong, elevation]) => `${x(metresAlong).toFixed(1)},${y(elevation).toFixed(1)}`).join(' L');

	svg.innerHTML = `
		${niceTicks(low, high, 4).map((value) => `
			<line class="grid" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/>
			<text class="tick" x="${left - 6}" y="${y(value) + 4}" text-anchor="end">${value} m</text>`).join('')}
		${niceTicks(from / 1000, to / 1000, Math.max(2, Math.floor(width / 110))).map((value) => `
			<text class="tick" x="${x(value * 1000)}" y="${height - 6}" text-anchor="middle">${value} km</text>`).join('')}
		<path class="area" d="M${x(profile[0][0])},${base} L${line} L${x(profile.at(-1)[0])},${base} Z"/>
		<path class="line" d="M${line}"/>
		${dayStarts.map((metresAlong, i) => !shown(metresAlong) ? '' : `
			<line class="day" x1="${x(metresAlong)}" x2="${x(metresAlong)}" y1="${top}" y2="${base}"/>
			<text class="tick" x="${x(metresAlong) + 4}" y="${top - 5}">Day ${i + 2}</text>`).join('')}
		<rect id="selection" y="${top}" height="${base - top}" style="display: none"/>
		<g id="hover" style="display: none">
			<line class="cross" y1="${top}" y2="${base}"/><circle class="dot" r="4.5"/><text class="tip" y="${top - 5}"/>
		</g>`;
	chart = { profile, from, to, x, y, left, right: width - right };
}

// Metres along the walk under the pointer, clamped to the drawn section.
function chartMetres(event) {
	const fraction = (event.clientX - $('profile').getBoundingClientRect().left - chart.left) / (chart.right - chart.left);
	return chart.from + Math.min(1, Math.max(0, fraction)) * (chart.to - chart.from);
}

$('profile').addEventListener('pointerdown', (event) => {
	if (!chart) return;
	dragFrom = chartMetres(event);
	$('profile').setPointerCapture(event.pointerId);
});

$('profile').addEventListener('pointerup', (event) => {
	if (dragFrom == null || !chart) return;
	const range = [dragFrom, chartMetres(event)].sort((a, b) => a - b);
	dragFrom = null;
	// Ignore plain clicks and tiny drags.
	if (chart.x(range[1]) - chart.x(range[0]) > 5) zoom = range;
	redraw();
});

$('profile').addEventListener('pointercancel', () => { dragFrom = null; });

function unzoom(event) {
	// The button sits in the summary; do not let its click fold the banner.
	event.preventDefault();
	zoom = null;
	redraw();
}
$('profile').addEventListener('dblclick', unzoom);
$('unzoom').addEventListener('click', unzoom);

$('profile').addEventListener('pointermove', (event) => {
	if (!chart) return;
	const target = chartMetres(event);
	if (dragFrom != null) {
		const [start, end] = [chart.x(dragFrom), chart.x(target)].sort((a, b) => a - b);
		$('selection').style.display = '';
		$('selection').setAttribute('x', start);
		$('selection').setAttribute('width', end - start);
	}
	const point = chart.profile.reduce((best, candidate) => (Math.abs(candidate[0] - target) < Math.abs(best[0] - target) ? candidate : best));
	const [cross, dot, tip] = $('hover').children;
	const px = chart.x(point[0]);
	$('hover').style.display = '';
	cross.setAttribute('x1', px);
	cross.setAttribute('x2', px);
	dot.setAttribute('cx', px);
	dot.setAttribute('cy', chart.y(point[1]));
	// Flip the label to the left of the crosshair near the right edge so it stays on the chart.
	const flip = px > chart.right - 130;
	tip.setAttribute('x', px + (flip ? -6 : 6));
	tip.setAttribute('text-anchor', flip ? 'end' : 'start');
	tip.textContent = `${(point[0] / 1000).toFixed(1)} km, ${Math.round(point[1])} m`;
	hoverDot.setLngLat([point[2], point[3]]).addTo(map);
});

$('profile').addEventListener('pointerleave', () => {
	if ($('hover')) $('hover').style.display = 'none';
	hoverDot.remove();
});

// Toggle and resize can fire before the map style has loaded; render needs the route source.
function redraw() {
	if (map.getSource('route')) render();
}

$('elevation').open = localStorage.getItem(ELEVATION_KEY) !== '0';
$('elevation').addEventListener('toggle', () => {
	localStorage.setItem(ELEVATION_KEY, $('elevation').open ? '1' : '0');
	redraw();
});
window.addEventListener('resize', redraw);

// --- rendering ---

function render() {
	const days = daysOf(current);
	const total = measure(trackOf(current));

	map.getSource('route').setData({
		type: 'FeatureCollection',
		features: days.map((day, i) => ({
			type: 'Feature',
			properties: { colour: DAY_COLOURS[i % DAY_COLOURS.length] },
			geometry: { type: 'LineString', coordinates: joinLegs(day.legs) },
		})),
	});

	markers.forEach((marker) => marker.remove());
	markers = current.points.map((point, i) => {
		const marker = new Marker({ draggable: true, color: point.night ? NIGHT_COLOUR : '#d0021b', scale: 0.7 }).setLngLat(point.pos).addTo(map);
		marker.on('dragend', () => movePoint(i, marker.getLngLat()));
		const element = marker.getElement();
		element.addEventListener('click', (event) => {
			// Stop the click reaching the map, which would add a new point.
			event.stopPropagation();
			if (point.night) delete point.night; else point.night = true;
			changed();
		});
		element.addEventListener('contextmenu', (event) => {
			event.preventDefault();
			event.stopPropagation();
			removePoint(i);
		});
		return marker;
	});

	const { profile } = total;
	const elevations = profile.map(([, ele]) => ele);
	const low = Math.min(...elevations), high = Math.max(...elevations);
	$('elevation').hidden = profile.length < 2;
	drawChart(total, days);

	$('stats').textContent = !days.length ? '' : describe(total) + (profile.length > 1 ? `, ${Math.round(low)}-${Math.round(high)} m` : '');

	$('days').replaceChildren(...(days.length < 2 ? [] : days.map((day, i) => {
		const item = document.createElement('li');
		item.style.color = DAY_COLOURS[i % DAY_COLOURS.length];
		const end = day.end.name || (day.end.night ? 'overnight stop' : 'finish');
		item.textContent = `${describe(measure(joinLegs(day.legs)))}, to ${end}`;
		return item;
	})));

	$('routes').replaceChildren(...routes.map((route) => new Option(route.name || 'Untitled', route.id)));
	$('routes').value = current.id;
	if (document.activeElement !== $('name')) $('name').value = current.name;
}

function changed() {
	try {
		localStorage.setItem(ROUTES_KEY, JSON.stringify(routes));
	} catch (error) {
		setStatus(`Could not save routes in this browser: ${error.message}`);
	}
	render();
}

function show(route) {
	current = route;
	zoom = null;
	changed();
	const track = trackOf(route);
	if (track.length > 1) {
		const lons = track.map((coord) => coord[0]), lats = track.map((coord) => coord[1]);
		map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 80, maxZoom: 15 });
	}
}

// --- editing ---

// Returns a two-point leg immediately, then swaps in the real path when it arrives:
// the routed trail if snapping is on, otherwise a straight line with terrain heights.
function makeLeg(from, to) {
	const leg = { coords: [from, to] };
	const straight = () => fillStraight(leg, from, to)
		.catch((error) => setStatus(`No elevation for straight line: ${error.message}`));
	const filled = !$('snap').checked ? straight() : fetch(`/api/route?from=${from}&to=${to}&restricted=${$('restricted').checked ? 1 : 0}`)
		.then(async (response) => {
			if (!response.ok) throw new Error((await response.text()).trim() || response.statusText);
			leg.coords = (await response.json()).features[0].geometry.coordinates;
			setStatus('');
		})
		.catch((error) => {
			setStatus(`Routing failed, straight line used: ${error.message}`);
			return straight();
		});
	filled.finally(changed);
	return leg;
}

// Inserts a point so it becomes points[i], routing to its neighbours on either side.
function addPoint(i, pos, extra = {}) {
	const { points, legs } = current;
	points.splice(i, 0, { pos, ...extra });
	const before = i > 0 && makeLeg(points[i - 1].pos, pos);
	const after = i < points.length - 1 && makeLeg(pos, points[i + 1].pos);
	legs.splice(Math.max(0, i - 1), before && after ? 1 : 0, ...[before, after].filter(Boolean));
	changed();
}

// Index of the leg whose path passes closest to a position.
function nearestLeg([lon, lat]) {
	const scale = Math.cos(lat * Math.PI / 180);
	let best = 0, bestDistance = Infinity;
	current.legs.forEach(({ coords }, i) => {
		for (let j = 1; j < coords.length; j++) {
			const ax = (coords[j - 1][0] - lon) * scale, ay = coords[j - 1][1] - lat;
			const dx = (coords[j][0] - lon) * scale - ax, dy = coords[j][1] - lat - ay;
			const along = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
			const distance = Math.hypot(ax + along * dx, ay + along * dy);
			if (distance < bestDistance) [best, bestDistance] = [i, distance];
		}
	});
	return best;
}

function removePoint(i) {
	const { points, legs } = current;
	points.splice(i, 1);
	if (i === 0) legs.shift();
	else if (i === points.length) legs.pop();
	else legs.splice(i - 1, 2, makeLeg(points[i - 1].pos, points[i].pos));
	changed();
}

function movePoint(i, { lng, lat }) {
	const { points, legs } = current;
	// A moved point is no longer at the campsite it may have been named after.
	delete points[i].name;
	points[i].pos = [round(lng), round(lat)];
	if (i > 0) legs[i - 1] = makeLeg(points[i - 1].pos, points[i].pos);
	if (i < points.length - 1) legs[i] = makeLeg(points[i].pos, points[i + 1].pos);
	changed();
}

// --- controls ---

const campName = ({ properties }) => properties.name || KIND_NAMES[properties.kind];

let hiddenKinds = [];
try {
	hiddenKinds = JSON.parse(localStorage.getItem(HIDDEN_KEY)) || [];
} catch {
	// Unreadable saved choice: show everything.
}

function applyKinds() {
	const shown = KINDS.map((kind) => kind.id).filter((id) => !hiddenKinds.includes(id));
	map.setFilter('camps', ['in', ['get', 'kind'], ['literal', shown.filter((id) => id !== 'toilet')]]);
	map.setLayoutProperty('toilets', 'visibility', shown.includes('toilet') ? 'visible' : 'none');
	for (const id of ['trails', 'trails-casing']) map.setLayoutProperty(id, 'visibility', hiddenKinds.includes('trails') ? 'none' : 'visible');
	for (const { id, overlay } of OVERLAYS) map.setLayoutProperty(id, 'visibility', hiddenKinds.includes(overlay) ? 'none' : 'visible');
	loadVectorTracks();
}

const trackRequests = {};

// Fetches each vector track source for the current view, or empties it when hidden, zoomed out or out of its area.
function loadVectorTracks() {
	if (!map.getSource('route')) return; // style not loaded yet
	const view = map.getBounds();
	const bbox = [view.getWest(), view.getSouth(), view.getEast(), view.getNorth()].map((value) => value.toFixed(5)).join(',');
	for (const source of VECTOR_TRACKS) {
		trackRequests[source.id]?.abort();
		const [west, south, east, north] = source.bounds;
		const wanted = !hiddenKinds.includes(OFFICIAL_TRACKS) && map.getZoom() >= 12
			&& view.getWest() < east && view.getEast() > west && view.getSouth() < north && view.getNorth() > south;
		if (!wanted) {
			map.getSource(source.id).setData(noFeatures);
			continue;
		}
		trackRequests[source.id] = new AbortController();
		fetch(source.url(bbox), { signal: trackRequests[source.id].signal })
			.then(async (response) => {
				const data = response.ok ? await response.json() : {};
				// ArcGIS reports errors as a 200 with an error body instead of features.
				if (!data.features) throw new Error(data.error?.message || response.statusText);
				map.getSource(source.id).setData(data);
			})
			.catch((error) => {
				if (error.name !== 'AbortError') setStatus(`Official tracks unavailable (${source.id}): ${error.message}`);
			});
	}
}
map.on('moveend', loadVectorTracks);

for (const kind of TOGGLES) {
	const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !hiddenKinds.includes(kind.id) });
	box.addEventListener('change', () => {
		hiddenKinds = hiddenKinds.filter((id) => id !== kind.id).concat(box.checked ? [] : [kind.id]);
		localStorage.setItem(HIDDEN_KEY, JSON.stringify(hiddenKinds));
		applyKinds();
	});
	const label = document.createElement('label');
	label.append(box, ...(kind.image ? [Object.assign(new Image(18, 18), { src: kind.image })] : []), kind.label);
	$('kinds').append(label);
}

map.on('click', (event) => {
	const [camp] = map.queryRenderedFeatures(event.point, { layers: ['camps'] });
	const pos = camp ? camp.geometry.coordinates.map(round) : [round(event.lngLat.lng), round(event.lngLat.lat)];
	const { x, y } = event.point;
	const onRoute = map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: ['route'] }).length;
	const middle = current.legs.length && (onRoute || $('addto').value === 'middle');
	const index = middle ? nearestLeg(pos) + 1 : $('addto').value === 'start' ? 0 : current.points.length;
	addPoint(index, pos, camp ? { night: true, name: campName(camp) } : {});
});
map.on('mouseenter', 'route', () => { map.getCanvas().style.cursor = 'copy'; });
map.on('mouseleave', 'route', () => { map.getCanvas().style.cursor = ''; });

const popup = new Popup({ closeButton: false, offset: 14 });
for (const layer of ['camps', 'toilets']) {
	map.on('mousemove', layer, (event) => {
		const [place] = event.features;
		if (layer === 'camps') map.getCanvas().style.cursor = 'pointer';
		popup.setLngLat(place.geometry.coordinates).setText(`${campName(place)} (${KIND_NAMES[place.properties.kind]})`).addTo(map);
	});
	map.on('mouseleave', layer, () => {
		map.getCanvas().style.cursor = '';
		popup.remove();
	});
}

$('layer').addEventListener('change', () => {
	for (const layer of BASES) map.setLayoutProperty(layer.id, 'visibility', layer.id === $('layer').value ? 'visible' : 'none');
	localStorage.setItem(LAYER_KEY, $('layer').value);
});

$('restricted').checked = localStorage.getItem(RESTRICTED_KEY) === '1';
$('restricted').addEventListener('change', () => localStorage.setItem(RESTRICTED_KEY, $('restricted').checked ? '1' : '0'));

$('routes').addEventListener('change', () => show(routes.find((route) => route.id === $('routes').value)));

$('name').addEventListener('input', () => {
	current.name = $('name').value;
	changed();
});

$('new').addEventListener('click', () => {
	routes.push(newRoute());
	show(routes.at(-1));
});

$('delete').addEventListener('click', () => {
	if (!confirm(`Delete route "${current.name || 'Untitled'}"? This cannot be undone.`)) return;
	routes = routes.filter((route) => route !== current);
	if (!routes.length) routes.push(newRoute());
	show(routes[0]);
});

$('undo').addEventListener('click', () => {
	if (current.points.length) removePoint(current.points.length - 1);
});

$('export').addEventListener('click', () => {
	if (current.legs.length === 0) return setStatus('Nothing to export: add at least two points.');
	const link = document.createElement('a');
	link.href = URL.createObjectURL(new Blob([toGpx(current)], { type: 'application/gpx+xml' }));
	link.download = `${current.name || 'route'}.gpx`;
	link.click();
	URL.revokeObjectURL(link.href);
});

$('import').addEventListener('change', async () => {
	const file = $('import').files[0];
	if (!file) return;
	$('import').value = '';
	try {
		routes.push(fromGpx(await file.text(), file.name.replace(/\.gpx$/i, '')));
		setStatus('');
		show(routes.at(-1));
	} catch (error) {
		setStatus(`Import failed: ${error.message}`);
	}
});

map.on('load', async () => {
	// Keep the remembered view on reload; only zoom to the route on a first visit.
	if (savedView) changed(); else show(current);
	applyKinds();
	for (const kind of KINDS) {
		const image = new Image(48, 48);
		image.src = kind.image;
		await image.decode();
		map.addImage(kind.id, image, { pixelRatio: 2 });
	}
	fetch('/api/camps')
		.then(async (response) => {
			if (!response.ok) throw new Error((await response.text()).trim() || response.statusText);
			map.getSource('camps').setData(await response.json());
		})
		.catch((error) => setStatus(`Campsites unavailable: ${error.message}`));
});
