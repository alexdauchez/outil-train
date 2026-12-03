import {categoryLabel,categoryMark} from './rail-category.js?v=2';

// Les positions sont projetées en mètres pour comparer la forme, dans le sens du trajet.
export function measuredPath(line) {
  const points = L.LineUtil.simplify(line.map(position =>
    L.CRS.EPSG3857.project(L.latLng(position))),45);
  let length = 0;
  return points.map((point,index) => {
    if (index) length += point.distanceTo(points[index - 1]);
    return {point,length};
  });
}

// Mesurer la place réellement occupée par les voies dans la vue courante.
function visibleRails(map,groups,size) {
  const cell = 8, cols = Math.ceil(size.x/cell)+1, rows = Math.ceil(size.y/cell)+1;
  const density = new Uint16Array(rows*cols);
  const viewport = L.bounds([0,0],size);
  const anchors = groups.map(group => {
    const cells = new Set(), points = [];
    for (const [index,path] of group.paths.entries()) {
      let previous;
      for (const {point} of path) {
        const at = map.latLngToContainerPoint(L.CRS.EPSG3857.unproject(point));
        const clipped = previous && L.LineUtil.clipSegment(previous,at,viewport);
        previous = at;
        if (!clipped) continue;
        const [start,end] = clipped, delta = end.subtract(start);
        const steps = Math.max(1,Math.ceil(start.distanceTo(end)/cell));
        for (let i=0; i<=steps; i++) {
          const pixel = start.add(delta.multiplyBy(i/steps));
          const id = Math.floor(pixel.y/cell)*cols+Math.floor(pixel.x/cell);
          if (cells.has(id)) continue;
          cells.add(id);
          pixel.routeColor = group.pathColors?.[index] || group.color;
          points.push(pixel);
          density[id]++;
        }
      }
    }
    const step = Math.max(1,Math.ceil(points.length/64));
    return points.filter((_,i) => i%step===0);
  });
  function covered(left,top,w,h) {
    let count = 0;
    for (let y=Math.floor(top/cell); y<=Math.floor((top+h)/cell); y++)
      for (let x=Math.floor(left/cell); x<=Math.floor((left+w)/cell); x++) count+=density[y*cols+x];
    return count;
  }
  return {anchors,covered};
}

export function journeyLabel(item,count,position,caption,interactive = false) {
  const uncertain = item.pending || item.legs.some(leg => leg.manualVia);
  const changes = uncertain ? '⇄ ?' : count ? '⇄ '+count : 'Direct';
  const bubble = document.createElement('span');
  bubble.textContent = item.times+' · '+changes;
  const mark = categoryMark(item.category);
  if (mark.nodeType === Node.ELEMENT_NODE) {
    const category = document.createElement('span');
    category.className = 'route-label-category';
    category.append(mark);
    bubble.append(' ',category);
  }
  const description = uncertain ? 'Correspondances à préciser' : count+' correspondance'+(count===1?'':'s');
  const title = [item.times,description,categoryLabel(item.category),caption].filter(Boolean).join(' · ');
  const icon = L.divIcon({className:'overview-route-label',html:bubble,iconSize:[0,0],iconAnchor:[0,0]});
  return L.marker(position,{icon,title,keyboard:interactive,interactive,autoPanOnFocus:false,bubblingMouseEvents:false});
}

export function placeJourneyLabels(map,groups,controls = []) {
  const canvas = map.getContainer();
  if (!groups.length || !canvas.clientHeight || map.getZoom() === undefined) return;
  const size = map.getSize(), bounds = canvas.getBoundingClientRect();
  const occupied = [...controls,...canvas.querySelectorAll('.leaflet-control')].map(control => {
    const rect = control.getBoundingClientRect();
    return L.bounds([rect.left-bounds.left,rect.top-bounds.top],[rect.right-bounds.left,rect.bottom-bounds.top]);
  });
  const routes = groups.filter(group => group.marker?.getElement());
  const {anchors,covered} = visibleRails(map,routes,size);
  routes.forEach((group,index) => {
    const marker = group.marker.getElement(), bubble = marker.firstElementChild;
    const w = bubble.offsetWidth, h = bubble.offsetHeight;
    let best;
    anchors[index].forEach((at,i) => {
      if (occupied.some(box => box.contains(at))) return;
      let clearance = 120;
      anchors.forEach((other,j) => {
        if (j!==index) for (const p of other) clearance = Math.min(clearance,at.distanceTo(p));
      });
      const base = clearance - 24*Math.abs(.5-i/Math.max(1,anchors[index].length-1));
      for (const offset of [14,-w-14,-w/2]) {
        const left = Math.max(3,Math.min(size.x-w-3,at.x+offset));
        for (const dy of [-h-12,12,-h/2]) {
          const top = at.y+dy;
          const rect = L.bounds([left-2,top-2],[left+w+2,top+h+2]);
          if (rect.min.x<0 || rect.min.y<0 || rect.max.x>size.x || rect.max.y>size.y ||
              rect.contains(at) || occupied.some(box => box.intersects(rect))) continue;
          const dx = Math.max(left,Math.min(left+w,at.x))-at.x;
          const ey = Math.max(top,Math.min(top+h,at.y))-at.y;
          const length = Math.hypot(dx,ey);
          const score = base - 25*covered(left,top,w,h) - .1*length;
          if (!best || score>best.score) best = {at,score,rect,left,top,length,angle:Math.atan2(ey,dx)};
        }
      }
    });
    marker.style.visibility = best ? '' : 'hidden';
    if (!best) return;
    occupied.push(best.rect);
    occupied.push(L.bounds(best.at.subtract([3,3]),best.at.add([3,3])));
    bubble.style.left = (best.left-best.at.x)+'px';
    bubble.style.top = (best.top-best.at.y)+'px';
    marker.style.setProperty('--route-color',best.at.routeColor);
    marker.style.setProperty('--leader-length',best.length+'px');
    marker.style.setProperty('--leader-angle',best.angle+'rad');
    group.marker.setLatLng(map.containerPointToLatLng(best.at));
  });
}
