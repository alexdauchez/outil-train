const api = 'https://api.transitous.org/api';
const el = id => document.getElementById(id);
const form = el('search');
const status = el('status');
const colors = ['#067269', '#ae4927', '#4752a5', '#724086'];
const knownFast = /(?:^|\W)(?:AVE|AVLO|TGV|OUIGO|INOUI|EUROSTAR|ICE|FRECCIAROSSA|ITALO)(?:$|\W)/iu;
const railModes = 'HIGHSPEED_RAIL,LONG_DISTANCE,NIGHT_RAIL,REGIONAL_RAIL,SUBURBAN';
let active;
let journeys = [];
let map;
let mapData;

const dayParts = new Intl.DateTimeFormat('fr-CA', {year:'numeric', month:'2-digit', day:'2-digit'});
el('day').value = dayParts.format(new Date());

async function request(path, params, signal) {
  const response = await fetch(api + path + '?' + new URLSearchParams(params), {signal});
  if (!response.ok) throw new Error('Transitous · HTTP ' + response.status);
  return response.json();
}

async function stations(query, signal) {
  const hits = await request('/v1/geocode', {text:query, language:'fr', type:'STOP', mode:'RAIL'}, signal);
  const distinct = [];
  for (const hit of hits) {
    if (!Number.isFinite(hit.lat) || !Number.isFinite(hit.lon)) continue;
    // Plusieurs flux peuvent nommer la même gare différemment.
    if (!distinct.some(other => Math.hypot(other.lat-hit.lat, other.lon-hit.lon) < .002)) distinct.push(hit);
  }
  return distinct.slice(0, 6);
}

function stationDate(day, time, zone) {
  const wall = Date.parse(day + 'T' + time + ':00Z');
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone:zone, year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  });
  const observed = instant => {
    const p = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
    return Date.parse(p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':00Z');
  };
  let instant = wall;
  for (let i = 0; i < 3; i++) instant += wall - observed(instant);
  if (observed(instant) !== wall) throw new Error('Cette heure locale n’existe pas à cette date. Choisir une autre heure.');
  return new Date(instant).toISOString();
}

function clock(instant, place) {
  return new Intl.DateTimeFormat('fr-FR', {
    hour:'2-digit', minute:'2-digit', ...(place.tz ? {timeZone:place.tz} : {})
  }).format(new Date(instant));
}

const trainName = leg => leg.displayName || leg.routeShortName || 'Train';
const trainLegs = itinerary => itinerary.legs.filter(leg => Boolean(leg.tripId));
const span = (a,b) => Math.round((Date.parse(b)-Date.parse(a))/60000);
function railOnly(itinerary, regional) {
  const trains = trainLegs(itinerary);
  return trains.length && trains.every(leg => railModes.split(',').includes(leg.mode) && !leg.cancelled &&
    (!regional || (['REGIONAL_RAIL','SUBURBAN'].includes(leg.mode) && !knownFast.test(trainName(leg)))));
}

function node(tag, value, parent) {
  const element = document.createElement(tag);
  element.textContent = value;
  parent.append(element);
  return element;
}

function formatStation(hit) {
  return [hit.name, hit.zip, hit.country].filter(Boolean).join(' · ');
}

function stationChoices(candidates, criteria, signal) {
  const picker = el('stations');
  picker.replaceChildren();
  picker.hidden = false;
  const selectors = candidates.map((list,index) => {
    const label = node('label', index ? 'Gare d’arrivée' : 'Gare de départ', picker);
    const select = node('select', '', label);
    list.forEach((hit,i) => { const option = node('option',formatStation(hit),select); option.value = i; });
    return select;
  });
  const button = node('button','Chercher ces trains',picker);
  button.type = 'button';
  button.addEventListener('click', () => plan(selectors.map((s,i) => candidates[i][s.value]),criteria,signal));
}

async function plan([from,to], criteria, signal) {
  const picker = el('stations');
  const confirm = picker.querySelector('button');
  if (confirm) confirm.disabled = true;
  el('journey').hidden = true;
  status.textContent = 'Recherche des trains…';
  try {
    const response = await request('/v6/plan', {
      fromPlace:from.lat+','+from.lon, toPlace:to.lat+','+to.lon, radius:350,
      time:stationDate(criteria.day, criteria.time, from.tz || Intl.DateTimeFormat().resolvedOptions().timeZone),
      transitModes:criteria.regional?'REGIONAL_RAIL,SUBURBAN':railModes,
      detailedLegs:true,maxTransfers:5
    }, signal);
    journeys = (response.itineraries || []).filter(j => railOnly(j, criteria.regional)).map(trainLegs);
    status.textContent = journeys.length
      ? journeys.length + (journeys.length===1?' voyage trouvé':' voyages trouvés') + ' · Heures locales des gares'
      : 'Aucun voyage ferroviaire trouvé pour cette recherche.';
    const options = el('trips');
    options.replaceChildren();
    for (const [i,legs] of journeys.entries()) {
      const first = legs[0], last = legs.at(-1);
      const changes = legs.slice(1).filter(leg => !leg.interlineWithPreviousLeg).length;
      const option = node('option',clock(first.startTime,first.from)+' – '+clock(last.endTime,last.to)+' · '+(changes ? changes+' changement'+(changes===1?'':'s') : 'Direct'),options);
      option.value = i;
    }
    if (journeys.length) { el('journey').hidden = false; showJourney(journeys[0]); }
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  } finally {
    if (confirm) confirm.disabled = false;
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  active?.abort();
  active = new AbortController();
  const {signal} = active;
  el('stations').hidden = true;
  el('journey').hidden = true;
  status.textContent = 'Recherche des gares…';
  const queries = [el('from').value.trim(),el('to').value.trim()];
  const criteria = {day:el('day').value,time:el('time').value,regional:el('regional').checked};
  try {
    const found = await Promise.all(queries.map(query => stations(query,signal)));
    if (signal.aborted) return;
    if (found.some(list => !list.length)) {
      status.textContent = 'Gare introuvable. Préciser le nom du lieu ou de la gare.';
      return;
    }
    stationChoices(found, criteria, signal);
    await plan(found.map(list => list[0]),criteria,signal);
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  }
});
el('trips').addEventListener('change',event => showJourney(journeys[event.target.value]));

function decode(encoded) {
  const result = [];
  let offset = 0, lat = 0, lon = 0;
  function delta() {
    let word = 0, shift = 0, byte;
    do {
      if (offset >= encoded.length || shift > 30) throw new Error('Tracé incomplet');
      byte = encoded.charCodeAt(offset++) - 63;
      word |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32);
    return (word & 1) ? ~(word >> 1) : word >> 1;
  }
  while (offset < encoded.length) {
    lat += delta(); lon += delta();
    result.push([lat/1e6,lon/1e6]);
  }
  return result;
}

function showJourney(legs) {
  const list = el('legs');
  list.replaceChildren();
  if (!map) {
    map = L.map('map', {scrollWheelZoom:false});
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
      maxZoom:19,attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    mapData = L.featureGroup().addTo(map);
  }
  map.invalidateSize();
  mapData.clearLayers();
  function point(place,label,large,color) {
    if (!Number.isFinite(place.lat) || !Number.isFinite(place.lon)) return;
    const marker = L.circleMarker([place.lat,place.lon],{
      radius:large?7:3,weight:large?3:1.5,color,fillColor:'#fff',fillOpacity:1
    }).addTo(mapData);
    const caption = document.createElement('span');
    caption.textContent = label;
    marker.bindTooltip(caption);
  }
  for (const [i,leg] of legs.entries()) {
    const last = legs[i-1];
    const change = last && !leg.interlineWithPreviousLeg;
    if (change) {
      const stops = last.to.name === leg.from.name ? leg.from.name : last.to.name+' → '+leg.from.name;
      node('li','Changer à '+stops+' · '+span(last.endTime,leg.startTime)+' min',list).className='change';
    }
    const color = colors[i%colors.length];
    const row = node('li','',list);
    row.style.borderColor=color;
    node('strong',trainName(leg),row);
    node('div',clock(leg.startTime,leg.from)+' · '+leg.from.name,row);
    node('div',clock(leg.endTime,leg.to)+' · '+leg.to.name,row);
    if (leg.intermediateStops?.length) {
      const details = node('details','',row);
      node('summary',leg.intermediateStops.length+' arrêts intermédiaires',details);
      const stops = node('ul','',details);
      stops.className = 'stops';
      for (const stop of leg.intermediateStops) {
        node('li',stop.name,stops);
        point(stop,stop.name,false,color);
      }
    }
    let geometry = [];
    try { geometry = decode(leg.legGeometry?.points || ''); } catch {}
    if (geometry.length>1) L.polyline(geometry,{color,weight:4,interactive:false}).addTo(mapData);
    else node('small','Tracé indisponible pour ce train.',row);
    point(leg.from,(change?'Changement · ':'')+leg.from.name,true,color);
    point(leg.to,leg.to.name,true,color);
  }
  if (mapData.getBounds().isValid()) map.fitBounds(mapData.getBounds(),{padding:[24,24],maxZoom:13});
}
