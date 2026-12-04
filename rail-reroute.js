import stationCatalogue from './vendor/trainline-stations.js?v=3';

const stationRadius = 8000;
const stationOffset = 300;
const endpointOffset = 800;
const waypointOffset = 1500;
const idleMessage = 'Faire glisser une ligne de couleur vers la voie souhaitée.';
const project = point => L.CRS.EPSG3857.project(point);
const unproject = point => L.CRS.EPSG3857.unproject(point);

function distanceToLine(point, segments) {
  const origin = project(point);
  let nearest, distance = Infinity;
  for (const [from,to] of segments) {
    const candidate = L.LineUtil.closestPointOnSegment(origin,from,to);
    const offset = origin.distanceTo(candidate);
    if (offset >= distance) continue;
    nearest = candidate;
    distance = offset;
  }
  return nearest && unproject(nearest);
}

function lineSegments(line) {
  const points = line.map(project);
  return points.slice(1).map((point,i) => [points[i],point]);
}

function viaCandidates(point,line,start,end) {
  const segments = lineSegments(line);
  const candidates = new Map();
  for (const [name,lat,lon] of stationCatalogue) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const station = L.latLng(lat,lon);
    const distance = point.distanceTo(station);
    if (distance > stationRadius || start.distanceTo(station) < endpointOffset ||
        end.distanceTo(station) < endpointOffset || distance >= (candidates.get(name) ?? Infinity)) continue;
    if (station.distanceTo(distanceToLine(station,segments)) <= stationOffset) candidates.set(name,distance);
  }
  return [...candidates].sort((a,b) => a[1]-b[1]).slice(0,3).map(([name]) => name);
}

async function calculateRailRoute(start,via,end,signal) {
  const parameters = new URLSearchParams({
    lonlats:[start,via,end].map(p => p.lng.toFixed(6)+','+p.lat.toFixed(6)).join('|'),
    profile:'rail', format:'geojson', alternativeidx:'0'
  });
  const response = await fetch('https://brouter.de/brouter?'+parameters,{signal,credentials:'omit'});
  if (!response.ok) {
    if (response.status === 400 && /no track found|not found|not mapp|waypoint/i.test(await response.text()))
      throw new Error('BRouter ne trouve pas de tracé ferroviaire par ce point. Essayer de déposer le point plus près des voies.');
    throw new Error('BRouter indisponible (HTTP '+response.status+').');
  }
  const geojson = await response.json();
  const coordinates = geojson.features?.find(feature => feature.geometry?.type === 'LineString')?.geometry.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) throw new Error('BRouter n’a renvoyé aucun tracé.');
  const line = coordinates.map(([lon,lat]) => L.latLng(lat,lon));
  const snapped = distanceToLine(via,lineSegments(line));
  if (start.distanceTo(line[0]) > endpointOffset || end.distanceTo(line.at(-1)) > endpointOffset ||
      via.distanceTo(snapped) > waypointOffset) throw new Error('BRouter ne relie pas les gares par le point choisi.');
  return {line,stations:viaCandidates(snapped,line,start,end)};
}

// Le geste reprend le seuil et l’annulation du déplacement de tracé de Carte Terrain.
export function createRailReroute(map,controls,{useVia,onDragEnd}) {
  const canvas = map.getContainer();
  const toggle = controls.querySelector('button');
  const notice = controls.querySelector('.rail-reroute-notice');
  const actions = controls.querySelector('.rail-reroute-stations');
  const pane = map.createPane('rail-suggestion');
  pane.style.zIndex = '440';
  pane.style.pointerEvents = 'none';
  const style = {pane:'rail-suggestion',interactive:false};
  const suggestion = L.layerGroup().addTo(map);
  const handle = L.circleMarker([0,0],{...style,interactive:true,className:'rail-reroute-handle',
    radius:15,color:'#111',weight:2,fillColor:'#e60087',fillOpacity:.2});
  let enabled = false, finishDrag, request, suppressedClick, waypoint;
  function grabHandle(event) {
    if (waypoint) startDrag(event,waypoint.start,waypoint.end);
  }
  handle.on('add',() => handle.getElement().addEventListener('pointerdown',grabHandle));
  map.on('zoomstart touchzoomgesturestart',() => finishDrag?.());
  canvas.addEventListener('click',event => {
    if (suppressedClick && performance.now() < suppressedClick.until &&
        map.mouseEventToContainerPoint(event).distanceTo(suppressedClick.point) < 20) {
      event.stopImmediatePropagation();
    }
    suppressedClick = null;
  },true);
  function setEnabled(active) {
    enabled = active;
    toggle.setAttribute('aria-pressed',String(enabled));
    canvas.classList.toggle('overview-rerouting',enabled);
    if (!enabled) {
      finishDrag?.();
      waypoint = null;
      handle.remove();
      request?.abort();
      request = null;
      suggestion.clearLayers();
      actions.replaceChildren();
    }
    notice.textContent = enabled ? idleMessage : '';
  }
  toggle.onclick = () => setEnabled(!enabled);

  async function propose(start,via,end) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(),15000);
    suggestion.clearLayers();
    actions.replaceChildren();
    notice.textContent = 'Calcul du tracé ferroviaire avec BRouter…';
    try {
      const result = await calculateRailRoute(start,via,end,controller.signal);
      if (request !== controller || controller.signal.aborted) return;
      L.polyline(result.line,{...style,color:'#111c25',weight:8}).addTo(suggestion);
      L.polyline(result.line,{...style,color:'#f9d782',weight:5}).addTo(suggestion);
      handle.bringToFront();
      notice.textContent = result.stations.length ? 'Tracé BRouter · Choisir une gare via pour chercher les horaires.'
        : 'Aucune gare à proximité sur ce tracé. Déplacer le point pour réessayer.';
      for (const name of result.stations) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Via '+name;
        button.onclick = () => useVia(name);
        actions.append(button);
      }
    } catch (error) {
      if (request === controller) notice.textContent = controller.signal.aborted
        ? 'BRouter n’a pas répondu dans les 15 secondes.'
        : error instanceof TypeError ? 'BRouter est inaccessible.' : error.message;
    } finally {
      clearTimeout(timeout);
      if (request === controller) request = null;
    }
  }

  function startDrag(event,start,end) {
    if (!enabled || finishDrag || event.button !== 0 || !event.isPrimary) return;
    suppressedClick = null;
    const listeners = new AbortController();
    const {signal} = listeners;
    const wasDraggable = map.dragging.enabled();
    const origin = map.mouseEventToContainerPoint(event);
    let moved = false;
    map.dragging.disable();
    event.stopPropagation();
    handle.setLatLng(map.containerPointToLatLng(origin)).addTo(map).bringToFront();

    function finish(drop) {
      listeners.abort();
      finishDrag = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      if (wasDraggable) map.dragging.enable();
      if (drop) waypoint = {point:drop,start,end};
      if (waypoint) handle.setLatLng(waypoint.point);
      else handle.remove();
      if (moved) onDragEnd();
      if (drop) propose(start,drop,end);
    }
    finishDrag = () => finish();
    window.addEventListener('pointermove',next => {
      if (next.pointerId !== event.pointerId) return;
      const point = map.mouseEventToContainerPoint(next);
      if (!moved && origin.distanceTo(point) < (event.pointerType === 'touch' ? 10 : 5)) return;
      if (!moved) {
        try { canvas.setPointerCapture(event.pointerId); } catch {}
        moved = true;
      }
      next.preventDefault();
      handle.setLatLng(map.containerPointToLatLng(point));
    },{signal,passive:false});
    window.addEventListener('pointerup',up => {
      if (up.pointerId !== event.pointerId) return;
      const point = map.mouseEventToContainerPoint(up);
      if (moved) suppressedClick = {point,until:performance.now()+450};
      finish(moved && L.bounds([0,0],map.getSize()).contains(point) ? map.containerPointToLatLng(point) : null);
    },{signal});
    window.addEventListener('pointercancel',() => finish(),{signal});
    window.addEventListener('pointerdown',next => {
      if (next.pointerId !== event.pointerId) finish();
    },{signal,capture:true});
    window.addEventListener('blur',() => finish(),{signal});
  }

  function bind(path,item) {
    const endpoint = stop => Number.isFinite(stop?.lat) && Number.isFinite(stop?.lon) && L.latLng(stop.lat,stop.lon);
    const start = endpoint(item.legs[0]?.from), end = endpoint(item.legs.at(-1)?.to);
    if (!start || !end || start.distanceTo(end) < endpointOffset) return;
    path.classList.add('overview-reroute-source');
    path.addEventListener('pointerdown',event => startDrag(event,start,end));
    return true;
  }

  return {
    bind, close:() => setEnabled(false),
    setAvailable(available) {
      toggle.disabled = !available;
      if (!available && enabled) setEnabled(false);
    },
    get enabled() { return enabled; },
    get dragging() { return Boolean(finishDrag); }
  };
}
