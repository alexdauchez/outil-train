import {categoryMark} from './rail-category.js?v=2';
import {journeyLabel,measuredPath,placeJourneyLabels} from './route-labels.js?v=3';
import {compareJourneyTimes} from './journey-actions.js?v=6';
import {createRailReroute} from './rail-reroute.js?v=3';

function samePath(a,b) {
  // Mesures en mètres au sol. Comparer les lignes dans les deux sens protège les bifurcations.
  if (!a.length || !b.length) return false;
  const latitude = L.CRS.EPSG3857.unproject(a[0].point).lat;
  const scale = 1 / Math.max(.1,Math.cos(latitude * Math.PI / 180));
  const tolerance = 550 * scale;
  if (a[0].point.distanceTo(b[0].point) > tolerance ||
      a.at(-1).point.distanceTo(b.at(-1).point) > tolerance) return false;
  const lengthA = a.at(-1).length, lengthB = b.at(-1).length;
  if (!lengthA || !lengthB || Math.abs(lengthA-lengthB) > 2*tolerance + .035*Math.max(lengthA,lengthB)) return false;
  function follows(source,target) {
    let cursor = 1;
    for (const {point} of source) {
      while (cursor < target.length &&
        L.LineUtil.pointToSegmentDistance(point,target[cursor-1].point,target[cursor].point) > tolerance) cursor++;
      if (cursor === target.length) return false;
    }
    return true;
  }
  return follows(a,b) && follows(b,a);
}

export function createOverview({decode,loadLegGeometry,createJourneyMap,stationName,changesIn,select,price,filterShortcuts,setVia}) {
  const root = document.querySelector('#route-overview');
  const canvas = root.querySelector('.overview-map'), caption = root.querySelector('summary');
  const schedule = root.querySelector('.overview-schedule'), choices = root.querySelector('.overview-choices');
  const times = root.querySelector('.overview-times');
  let map, layer, labels, reroute, frame, scope, visible = false, busy = false, userMoved = false, selectedKey;
  let entries = [], groups = [];
  let paused = false, drawings = new WeakMap();
  let resolved = new WeakMap();
  let shapes = new WeakMap(), attempted = new WeakSet();
  const colors = ['#103b86','#733410','#751557','#005c40','#49328c','#a12427','#00596a','#463426'];
  let hoveredKey, hoveredControl, focusedKey, shortcutKey, displayedGroup;
  const body = root.querySelector('.overview-body');
  const dialog = document.querySelector('#overview-dialog');
  const sizeButton = body.querySelector('.overview-size');
  const jumpButton = document.getElementById('show-route-overview');
  const thumbnail = jumpButton.querySelector('canvas'), jumpLabel = jumpButton.querySelector('span');
  const heading = jumpButton.parentElement;
  const instantPreview = matchMedia('(pointer: coarse), (prefers-reduced-motion: reduce)');
  let previewFrame = 0, mapInView, previewObserver, headerInset, previewAnimation;

  function updateJumpButton() {
    jumpButton.hidden = root.hidden || dialog.open || (root.open && mapInView !== false);
    if (jumpButton.hidden) previewAnimation?.cancel();
  }

  function redrawPreview() {
    if (previewFrame) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = 0;
      const box = canvas.getBoundingClientRect();
      if (!map || !root.open || root.hidden || !box.width || !box.height || box.bottom <= 0 || box.top >= innerHeight) return;
      const context = thumbnail.getContext('2d');
      if (!context) return;
      const {width,height} = thumbnail;
      const scale = Math.max(width/box.width,height/box.height);
      const left = (width-box.width*scale)/2, top = (height-box.height*scale)/2;
      context.fillStyle = '#e5e3d6';
      context.fillRect(0,0,width,height);
      for (const pane of [map.getPane('tilePane'),map.getPane('rail-network')]) {
        for (const tile of pane.querySelectorAll('img.leaflet-tile-loaded')) {
          if (!tile.complete || !tile.naturalWidth) continue;
          const part = tile.getBoundingClientRect();
          context.drawImage(tile,left+(part.left-box.left)*scale,top+(part.top-box.top)*scale,
            part.width*scale,part.height*scale);
        }
      }
      context.lineWidth = 3;
      context.lineJoin = context.lineCap = 'round';
      for (const group of groups) {
        if (!group.lines) continue;
        context.strokeStyle = group.color;
        for (const line of group.lines) {
          context.beginPath();
          line.forEach((point,index) => {
            const location = map.latLngToContainerPoint(point);
            const x = left+location.x*scale, y = top+location.y*scale;
            if (index) context.lineTo(x,y);
            else context.moveTo(x,y);
          });
          context.stroke();
        }
      }
      thumbnail.hidden = !groups.length;
      jumpLabel.hidden = !thumbnail.hidden;
    });
  }

  function updateMapVisibility([entry]) {
    const passedAbove = mapInView && !entry.isIntersecting && entry.boundingClientRect.bottom <= entry.rootBounds?.top;
    mapInView = entry.isIntersecting;
    updateJumpButton();
    if (!passedAbove || !root.open || jumpButton.hidden || thumbnail.hidden || instantPreview.matches) return;
    const from = entry.boundingClientRect, to = thumbnail.getBoundingClientRect();
    if (!to.width || to.top < 0) return;
    const fromTop = Math.max(from.top,-from.height);
    const flight = thumbnail.cloneNode();
    flight.className = 'overview-preview-flight';
    Object.assign(flight.style,{left:to.left+'px',top:to.top+'px',width:to.width+'px',height:to.height+'px'});
    flight.getContext('2d').drawImage(thumbnail,0,0);
    document.body.append(flight);
    previewAnimation?.cancel();
    const animation = previewAnimation = flight.animate([
      {transform:`translate(${from.left-to.left}px,${fromTop-to.top}px) scale(${from.width/to.width},${from.height/to.height})`,opacity:.7},
      {transform:'none',opacity:1}
    ],{duration:220,easing:'ease-out'});
    function removeFlight() {
      flight.remove();
      if (previewAnimation === animation) previewAnimation = null;
    }
    animation.finished.then(removeFlight,removeFlight);
  }

  new ResizeObserver(() => {
    const inset = Math.ceil(heading.offsetHeight + (parseFloat(getComputedStyle(heading).top) || 0));
    if (headerInset === inset) return;
    headerInset = inset;
    previewObserver?.disconnect();
    previewObserver = new IntersectionObserver(updateMapVisibility,{rootMargin:`-${inset}px 0px 0px`});
    previewObserver.observe(canvas);
  }).observe(heading);

  function resizeMap() {
    if (!map) return;
    if (dialog.open) map.scrollWheelZoom.enable();
    else map.scrollWheelZoom.disable();
    if (!canvas.clientHeight) return;
    map.invalidateSize({animate:false});
    if (!userMoved && layer.getBounds().isValid()) {
      map.fitBounds(layer.getBounds(),{padding:[15,15],maxZoom:13,animate:false});
    }
  }
  new ResizeObserver(resizeMap).observe(canvas);
  function compact(focus = true) {
    if (body.parentNode !== dialog) return;
    reroute?.close();
    if (dialog.open) dialog.close();
    root.append(body);
    sizeButton.textContent = 'Agrandir la carte';
    updateJumpButton();
    if (focus) sizeButton.focus({preventScroll:true});
    resizeMap();
    highlight();
  }
  sizeButton.onclick = () => {
    if (dialog.open) return compact();
    dialog.append(body);
    dialog.showModal();
    updateJumpButton();
    sizeButton.textContent = 'Réduire la carte';
    sizeButton.focus({preventScroll:true});
    resizeMap();
    highlight();
  };
  dialog.addEventListener('cancel',event => { event.preventDefault(); compact(); });
  jumpButton.addEventListener('click',event => {
    root.open = true;
    compact(false);
    root.scrollIntoView({block:'start'});
    if (event.detail === 0) caption.focus({preventScroll:true});
  });
  const approximation = root.querySelector('.overview-estimate');
  const controls = root.querySelector('.overview-controls');
  controls.addEventListener('pointerleave',event => previewRoute(null,event));
  controls.addEventListener('focusout',event => {
    if (!controls.contains(event.relatedTarget)) { focusedKey = null; highlight(); }
  });

  function previewRoute(key,event) {
    if (event.pointerType === 'touch') return;
    hoveredKey = key;
    hoveredControl = key ? event.currentTarget : null;
    highlight();
  }

  const byKey = key => key && groups.find(group => group.items.some(item => item.key === key));
  function highlight() {
    if (groups.some(group => !group.button)) return;
    const selected = byKey(selectedKey);
    const hovered = byKey(hoveredKey);
    const shortcut = byKey(shortcutKey);
    const active = hovered || (shortcut?.stroke ? shortcut : null) || byKey(focusedKey) || selected;
    const preview = !dialog.open && root.open && canvas.contains(hoveredControl) ? hovered : null;
    applyRouteFilter(selected,preview);
    for (const group of groups) {
      const current = group === active;
      group.stroke?.setStyle({
        weight:current ? 6 : 4, opacity:active && !current ? .45 : 1,
        dashArray:current || group.exact ? null : '6 5'
      });
      group.marker?.getElement()?.classList.toggle('is-active',current);
      group.button.classList.toggle('route-highlight',current);
      group.button.setAttribute('aria-pressed',String(group.items.some(item => item.key === selectedKey)));
    }
    active?.stroke?.bringToFront();
    const explained = dialog.open ? active : selected;
    approximation.hidden = !explained || explained.exact;
    approximation.textContent = explained?.unmapped
      ? 'Horaire saisi sans tracé ferroviaire confirmé.'
      : 'Tracé estimé entre les gares connues.';
    if (displayedGroup !== active) {
      displayedGroup = active;
      renderTimes(active);
    }
  }
  function shape(leg) {
    if (shapes.has(leg)) return shapes.get(leg);
    let line = [];
    if (leg.legGeometry?.points) {
      try { line = decode(leg.legGeometry.points); } catch {}
    }
    const exact = line.length > 1;
    if (!exact) line = [leg.from,...leg.intermediateStops || [],leg.to]
      .filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon)).map(p => [p.lat,p.lon]);
    const result = {line,exact};
    shapes.set(leg,result);
    return result;
  }

  function nearby(a,b) {
    return Number.isFinite(a?.lat) && Number.isFinite(a?.lon) &&
      Number.isFinite(b?.lat) && Number.isFinite(b?.lon) &&
      L.latLng(a.lat,a.lon).distanceTo([b.lat,b.lon]) <= 350;
  }
  function serviceTime(leg) {
    return [Date.parse(leg.from.scheduledDeparture || leg.startTime),
      Date.parse(leg.to.scheduledArrival || leg.endTime)].join('/');
  }
  function matchesService(a,b) {
    if (!nearby(a.from,b.from) || !nearby(a.to,b.to)) return false;
    if (a.tripId && a.tripId === b.tripId) return true;
    if (a.manualVia || b.manualVia) return false;
    const stops = a.intermediateStops || [], other = b.intermediateStops || [];
    if (!stops.length || !other.length) return a.manual || b.manual;
    return stops.length === other.length && stops.every((stop,i) => nearby(stop,other[i]));
  }
  function sharedShapes() {
    const byTime = new Map(), resolved = new WeakMap();
    const legs = new Set(entries.flatMap(item => item.legs));
    for (const leg of legs) {
      if (leg.manual) continue;
      const key = serviceTime(leg);
      if (!byTime.has(key)) byTime.set(key,[]);
      byTime.get(key).push(leg);
    }
    for (const leg of legs) {
      if (shape(leg).exact) continue;
      const candidates = (byTime.get(serviceTime(leg)) || []).filter(peer =>
        peer !== leg && matchesService(leg,peer));
      const exact = candidates.map(shape).filter(part => part.exact);
      if (exact.length && exact.every(part => part === exact[0] ||
          samePath(measuredPath(part.line),measuredPath(exact[0].line)))) {
        resolved.set(leg,exact[0]);
      }
    }
    return resolved;
  }
  function drawing(item,resolved) {
    const parts = item.legs.map(leg => resolved.get(leg) || shape(leg));
    const cached = drawings.get(item);
    if (cached && parts.every((part,i) => part===cached.parts[i]) && parts.length===cached.parts.length) return cached;
    const lines = [];
    let exact = true, previous;
    for (const part of parts) {
      exact &&= part.exact;
      if (part.line.length < 2) { previous = null; continue; }
      if (previous && L.latLng(previous.at(-1)).distanceTo(part.line[0]) <= 250) {
        for (const p of part.line) previous.push(p);
      } else {
        previous = part.line.slice();
        lines.push(previous);
      }
    }
    const result = {parts,lines,exact,paths:lines.map(measuredPath).filter(path => path.length>1)};
    drawings.set(item,result);
    return result;
  }

  const reset = document.getElementById('all-route-shortcuts');
  let filteredItems = null, filteredSelection, selectedItems = null, showingPreview = false;
  function applyRouteFilter(selected,preview) {
    const selection = selected?.items[0].key;
    const previewing = Boolean(preview && preview !== selected);
    const items = (previewing ? preview : selected)?.items || null;
    const nextSelection = selected?.items || null;
    reset.hidden = !selected;
    const sameItems = (before,after) => before === after || (before && after && before.length === after.length &&
      before.every((item,i) => item.key === after[i].key));
    const selectionChanged = selection !== filteredSelection || !sameItems(selectedItems,nextSelection);
    if (sameItems(filteredItems,items) && !selectionChanged && previewing === showingPreview) return;
    filteredItems = items;
    filteredSelection = selection;
    selectedItems = nextSelection;
    showingPreview = previewing;
    filterShortcuts(items,{selectedItems,previewing,selectionChanged});
  }
  reset.onclick = () => {
    showTimes(null);
    document.querySelector('#journey-shortcuts .journey-shortcut')?.focus({preventScroll:true});
  };
  function showTimes(group) {
    selectedKey = group?.items[0].key;
    hoveredKey = hoveredControl = focusedKey = shortcutKey = null;
    highlight();
  }

  function renderTimes(group) {
    schedule.replaceChildren();
    times.scrollTop = 0;
    if (!group) return;
    schedule.style.setProperty('--route-color',group.color);
    for (const item of group.items) {
      const button = document.createElement('button');
      button.type = 'button';
      const fare = price(item);
      button.textContent = item.times;
      const mark = categoryMark(item.category);
      if (mark.nodeType === Node.ELEMENT_NODE) button.prepend(mark,' ');
      else if (item.category) button.append(' · ',mark);
      if (fare) button.append(' · '+fare);
      button.title = stationName(item.legs[0].from) + ' → ' + stationName(item.legs.at(-1).to);
      button.onclick = () => { compact(false); select(item); };
      schedule.append(button);
    }
  }

  function addLabel(group) {
    const item = group.items[0];
    group.marker = journeyLabel(item,changesIn(item.legs),group.lines[0][0],group.button.textContent,true)
      .addTo(labels).on('click',() => showTimes(group));
    bindRouteHover(group.marker.getElement(),item.key);
  }

  function bindRouteHover(control,key) {
    control.addEventListener('pointerenter',event => previewRoute(key,event));
    control.addEventListener('pointerleave',event => {
      if (hoveredControl === control) previewRoute(null,event);
    });
  }

  function placeLabels() {
    placeJourneyLabels(map,groups,[sizeButton]);
  }

  function draw() {
    frame = 0;
    if (root.hidden || !root.open || !entries.length || reroute?.dragging) return;
    if (!map) {
      map = createJourneyMap(canvas);
      if (dialog.open) map.scrollWheelZoom.enable();
      layer = L.featureGroup().addTo(map);
      labels = L.layerGroup().addTo(map);
      reroute = createRailReroute(map,body.querySelector('.rail-reroute'),{
        useVia(name) { compact(false); setVia(name); },
        onDragEnd() { userMoved = true; redraw(); }
      });
      map.on('moveend zoomend resize',placeLabels);
      map.on('moveend zoomend resize',redrawPreview);
      canvas.addEventListener('load',redrawPreview,true);
      map.on('dragstart',() => { userMoved = true; });
      canvas.addEventListener('pointerdown',() => { userMoved = true; });
      canvas.addEventListener('wheel',() => { if (dialog.open) userMoved = true; },{passive:true});
    }
    map.invalidateSize();
    if (canvas.contains(hoveredControl)) hoveredKey = hoveredControl = null;
    labels.clearLayers();
    layer.clearLayers();
    groups = [];
    let missing = 0;
    const unmapped = [];
    resolved = sharedShapes();
    for (const item of entries) {
      if (item.legs.some(leg => leg.manual && !shape(leg).exact && !resolved.has(leg))) {
        unmapped.push(item);
        continue;
      }
      const {lines,paths,exact} = drawing(item,resolved);
      if (!paths.length) { missing++; continue; }
      let group = groups.find(g => paths.length === g.paths.length && paths.every((path,i) => samePath(path,g.paths[i])));
      if (!group) { group = {lines,paths,exact,items:[]}; groups.push(group); }
      group.exact &&= exact;
      group.items.push(item);
    }
    const mapTitle = groups.length === 1 ? 'Carte du parcours'
      : groups.length ? 'Carte des '+groups.length+' parcours distincts' : 'Carte des parcours';
    caption.textContent = mapTitle+' • '+entries.length+(entries.length===1?' horaire':' horaires')+
      (missing ? ' · '+missing+' sans tracé' : '');
    if (unmapped.length) groups.push({items:unmapped,unmapped:true});
    const buttons = new Map([...choices.children].map(button => [button.dataset.key,button]));
    groups.forEach((group,i) => {
      const color = group.color = group.unmapped ? '#454954' : colors[i%colors.length];
      group.items.sort(compareJourneyTimes);
      const key = group.items[0].key;
      const button = buttons.get(key) || document.createElement('button');
      buttons.delete(key);
      group.button = button;
      button.dataset.key = key;
      button.type = 'button';
      button.dataset.group = i;
      button.style.setProperty('--route-color',color);
      button.textContent = (group.unmapped ? 'Parcours à préciser' : 'Parcours '+(i+1))+' · '+group.items.length+(group.items.length===1?' horaire':' horaires');
      button.onclick = () => showTimes(group);
      button.onpointerenter = event => previewRoute(key,event);
      button.onfocus = () => { focusedKey = key; highlight(); };
      if (choices.children[i] !== button) choices.insertBefore(button,choices.children[i] || null);
      if (group.unmapped) return;
      group.stroke = L.polyline(group.lines,{color,weight:4,interactive:false}).addTo(layer);
      group.hit = L.polyline(group.lines,{weight:16,opacity:0}).addTo(layer).on('click',() => showTimes(group));
    });
    for (const [key,button] of buttons) {
      if (hoveredKey === key) hoveredKey = hoveredControl = null;
      if (focusedKey === key) focusedKey = null;
      button.remove();
    }
    if (!userMoved && layer.getBounds().isValid()) map.fitBounds(layer.getBounds(),{padding:[15,15],maxZoom:13,animate:false});
    if (selectedKey && !groups.some(group => group.items.some(item => item.key === selectedKey))) selectedKey = null;
    let canReroute = false;
    for (const group of groups) {
      const path = group.hit?.getElement();
      if (!path) continue;
      bindRouteHover(path,group.items[0].key);
      if (reroute.bind(path,group.items[0])) canReroute = true;
      addLabel(group);
    }
    reroute.setAvailable(canReroute);
    placeLabels();
    highlight();
    redrawPreview();
    enrich();
  }
  function redraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  async function enrich() {
    if (busy || paused || reroute?.enabled || (!visible && !dialog.open) || !root.open || root.hidden || document.hidden) return;
    const leg = entries.flatMap(item => item.legs).find(leg =>
      leg.geometryItineraryId && !resolved.has(leg) && !shape(leg).exact && !attempted.has(leg));
    if (!leg) return;
    const currentScope = scope;
    busy = true;
    attempted.add(leg);
    try {
      const points = await loadLegGeometry(leg);
      if (currentScope===scope && points) {
        const line = decode(points);
        if (line.length>1) shapes.set(leg,{line,exact:true});
      }
    } catch { if (currentScope===scope) paused = true; }
    finally { busy = false; redraw(); }
  }
  window.addEventListener('online',() => {
    if (!paused) return;
    paused = false;
    attempted = new WeakSet();
    redraw();
  });
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) redraw(); }).observe(root);
  document.addEventListener('visibilitychange',() => { if (!document.hidden) redraw(); });
  root.addEventListener('toggle',() => {
    updateJumpButton();
    if (!root.open && canvas.contains(hoveredControl)) {
      hoveredKey = hoveredControl = null;
      highlight();
    }
    redraw();
  });
  function update(items,identity) {
    if (scope !== identity) {
      reroute?.close();
      thumbnail.hidden = true;
      jumpLabel.hidden = false;
      scope = identity;
      paused = false;
      userMoved = false;
      selectedKey = hoveredKey = hoveredControl = focusedKey = shortcutKey = null;
      applyRouteFilter(null);
      shapes = new WeakMap();
      attempted = new WeakSet();
    }
    entries = items;
    if (!items.length) applyRouteFilter(null);
    if (!items.length) compact(false);
    root.hidden = !items.length;
    updateJumpButton();
    if (!items.length) { schedule.replaceChildren(); choices.replaceChildren(); groups = []; labels?.clearLayers(); layer?.clearLayers(); }
    redraw();
  };
  return {
    update,
    resetSelection:() => showTimes(null),
    selectShortcut:key => showTimes(byKey(key)),
    previewShortcut(key) {
      if (shortcutKey === key) return;
      shortcutKey = key;
      if (root.open) highlight();
    }
  };
}
