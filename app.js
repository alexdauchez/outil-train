import {journeyLabel,measuredPath,placeJourneyLabels} from './route-labels.js?v=3';
import {highSpeedLabel,conventionalLabel,categoryMark} from './rail-category.js?v=2';
import stationCatalogue from './vendor/trainline-stations.js?v=3';
import {createComparison, upperFirst} from './comparison.js?v=151';
import {createDatePicker} from './date-picker.js?v=3';

const api = 'https://api.transitous.org/api';
const el = id => document.getElementById(id);
const form = el('search');
const railModes = [...form.querySelectorAll('input[name="rail-mode"]')];
const resultRailModes = [...el('comparison-rail-modes').querySelectorAll('input')];
const status = el('status');
const comparisonResults = el('comparison-results');
const hiddenJourneysButton = document.createElement('button');
hiddenJourneysButton.type = 'button';
hiddenJourneysButton.className = 'hidden-journeys-toggle';
hiddenJourneysButton.setAttribute('aria-controls','comparison-table');
const extraStatus = el('search-more');
const directAction = el('direct-action');
const addDirectsButton = el('add-directs');
const directStatus = el('direct-status');
const restoreStationsButton = el('restore-stations');
const journeyPanel = el('journey');
const dayField = el('day');
const timeField = el('time');
const viaField = el('via');
const placeFields = [el('from'),el('to'),viaField];

const tabControls = 'a, button, input, select, summary, textarea, [tabindex]';
const tabFields = ':is(#search, .alternative-form) input:not([type=checkbox], [type=radio]), ' +
  '#comparison-title a, #comparison-sort, #comparison-rail-modes input, #show-route-overview, #date-trigger, #calendar-days button, #stations select, input.fare, input.night-price-input, .manual-number, .arrival-shortcut select, .journey-dismiss, #undo-dismiss-journey, #comparison-dismissed-count, .restore-dismissed-journey, .open-dismissed-journey, #comparison-more, #comparison-results button, .rail-reroute button, .journey-rating > summary, .create-connection, .connection-panel :is(input, button)';
function restrictTabStops() {
  for (const control of document.querySelectorAll(tabControls)) {
    if (control.getAttribute('tabindex') !== '-1' && !control.matches(tabFields)) control.tabIndex = -1;
  }
}
restrictTabStops();
new MutationObserver(records => {
  if (records.some(record => record.type === 'attributes'
    ? record.target.tabIndex !== -1
    : [...record.addedNodes].some(node => node.nodeType === Node.ELEMENT_NODE))) restrictTabStops();
}).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['tabindex']});

document.addEventListener('keydown',event => {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
  const field = document.activeElement;
  if (field?.isContentEditable) return;
  event.preventDefault();
  if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.selectionStart !== null)) {
    field.select();
  }
},true);
function capitalizePlace(field) {
  field.value = upperFirst(field.value.trim());
  return field.value;
}
function syncClearButtons() {
  for (const field of placeFields) field.parentElement.querySelector('.clear-station').hidden = !field.value;
}
window.addEventListener('pageshow',() => requestAnimationFrame(syncClearButtons));
form.addEventListener('input',syncClearButtons);
form.addEventListener('focusin',syncClearButtons);
for (const field of placeFields) {
  field.addEventListener('change',() => { capitalizePlace(field); syncClearButtons(); });
  field.parentElement.querySelector('.clear-station').addEventListener('click',() => {
    field.value = '';
    active?.abort();
    active = null;
    stationSelection = null;
    el('stations').hidden = true;
    restoreStationsButton.hidden = true;
    extraStatus.hidden = true;
    if (!displayedCriteria) status.textContent = '';
    field.dispatchEvent(new Event('input',{bubbles:true}));
    field.focus();
  });
}
const minimumTransferField = el('min-transfer');
const viaStayField = el('via-stay');
const viaNightField = el('via-night');
const viaNextDepartureField = el('via-next-departure');
const directField = el('direct');
const sleeperField = el('sleeper-only');
const defaultMinimumTransfer = Number(minimumTransferField.defaultValue);
const colors = ['#c00085', '#143db6', '#9b3f00'];
const rideColor = index => colors[index % colors.length];
const knownFast = /(?:^|\W)(?:AVE|AVLO|TGV|OUIGO|INOUI|EUROSTAR|ICE|FRECCIAROSSA|ITALO)(?:$|\W)/iu;
const sleeperProduct = /\b(?:NIGHT[ -]?JET|EURO[ -]?NIGHT|EUROPEAN SLEEPER|INTERCIT[ÉE]S? DE NUIT|INTERCITY NOTTE|CALEDONIAN SLEEPER|NIGHT RIVIERA)\b/iu;
const roadService = /\b(?:AUTOCAR|BUS|CAR TER|TER CAR)\b/iu;
const suburbanRailName = /\b(?:RER|TRANSILIEN|SFM|S[ -]?BAHN|S[ -]?TOG|ELIZABETH LINE|LONDON OVERGROUND)\b/iu;
const metroTramName = /\b(?:U[ -]?BAHN|M[ÉE]TRO|TRAM(?:WAY)?)\b/iu;
const regionalModes = ['REGIONAL_RAIL','SUBURBAN'];
const conventionalRailModes = [...regionalModes, 'LONG_DISTANCE', 'NIGHT_RAIL'];
const allRailModes = [...conventionalRailModes, 'HIGHSPEED_RAIL'];
const cityTransferModes = ['SUBWAY','SUBURBAN','TRAM','BUS','REGIONAL_RAIL'];
const searchModes = {
  regional:{label:'Régional', modes:regionalModes},
  classic:{label:conventionalLabel, modes:conventionalRailModes},
  all:{label:'Tous les trains', modes:allRailModes}
};
const cityStationRadiusKm = 8;
const metroAreaRadiusKm = 40;
const routeBatchSize = 2;
const additionalRoutesPerMode = 2;
const searchTimeout = 10000;
const journeySearchTimeout = 20000;
const retryingSearchTimeout = 45000;
const routeAttemptTimeout = 12000;
const routeRetryDelay = 5000;
const planConcurrency = 3;
const pendingPlans = [];
const rateLimits = new WeakMap();
let plansInFlight = 0;
let active;
let stationSelection;
let displayedCriteria;
let directAddition;
let map;
let mapData;
let mapDrawing = 0;
let detailLabel;
const geometryRequests = new Map();

const normalizedName = name => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const distanceKm = (a, b) => 111 * Math.hypot(a.lat - b.lat,
  (a.lon - b.lon) * Math.cos((a.lat + b.lat) * Math.PI / 360));

// Le catalogue est déjà chargé pour les liens de vente. La frappe reste locale.
let citySuggestions;
const exactPlaceNames = new Set();
function closePlaceSuggestions(field,list) {
  field.removeAttribute('list');
  list.replaceChildren();
}
function suggestPlaces(field,list,priority) {
  list.replaceChildren();
  const query = normalizedName(field.value);
  if (query.length < 3) return closePlaceSuggestions(field,list);
  if (!citySuggestions) {
    citySuggestions = new Map();
    for (const [station, , , id,city,french] of stationCatalogue) {
      exactPlaceNames.add(normalizedName(station));
      if (!city) continue;
      const label = french || city;
      let group = citySuggestions.get(label);
      if (!group) {
        group = {names:[normalizedName(label),normalizedName(city)],stations:new Set()};
        citySuggestions.set(label,group);
        group.names.forEach(name => exactPlaceNames.add(name));
      }
      group.stations.add(id);
    }
  }
  if (exactPlaceNames.has(query) || priority.some(([name]) => normalizedName(name) === query)) {
    return closePlaceSuggestions(field,list);
  }
  const options = new Map(priority.filter(([name]) => normalizedName(name).includes(query)));
  for (const [city,group] of citySuggestions) {
    if (group.names.some(name => name.startsWith(query))) options.set(city,group.stations.size >= 2 ? 'Toutes gares' : 'Ville');
    if (options.size >= 8) break;
  }
  for (const [name] of stationCatalogue) {
    if (options.size >= 12) break;
    if (normalizedName(name).startsWith(query) && !options.has(name)) options.set(name,'Gare');
  }
  for (const [value,label] of options) {
    const option = node('option','',list);
    option.value = value;
    option.label = value + ' · ' + label;
  }
  if (options.size) field.setAttribute('list',list.id);
  else closePlaceSuggestions(field,list);
}
function bindPlaceSuggestions(field,list,priority = []) {
  field.addEventListener('input',() => suggestPlaces(field,list,priority));
  field.addEventListener('blur',() => closePlaceSuggestions(field,list));
}
for (const field of placeFields) bindPlaceSuggestions(field,el(field.id + '-suggestions'));
const comparison = createComparison({node, decode, loadLegGeometry, createJourneyMap, localDateTime, cityStationRadiusKm,
  setVia(name) {
    viaField.value = name;
    viaField.dispatchEvent(new Event('input',{bubbles:true}));
    form.requestSubmit();
  }, stationName, stationText, journeySequence, rideColor, sameStation, normalizedName, distanceKm,
  ratingFareType,
  changesIn:(legs) => changesIn(legs), findAlternatives, findSameDay, makeManualOption, findManualContinuation, alternativePlaces, findConnectionsFromCut, showRateLimit, searchTimeout, ticketTimes,
  describeJourney, journeyTime, matchesNightPreference, overnightCity,
  matchesMode:(legs,mode) => mode === 'all' || railOnly({legs},searchModes[mode].modes,isHighSpeed),
  currentDay:(zone) => localDateTime(new Date(),zone).day,
  meetsTransferMinimum, defaultMinimumTransfer, onOpenSearch:restoreSearchForm,
  onFilter({visible,shownForFare,matched,total,dismissed,excluded,revealed,mode,searchMode,direct,sleeperOnly,routeFiltered}) {
    setResultRailMode(mode);
    if (!total && !dismissed) {
      const preferences = [sleeperOnly && 'couchettes',direct && 'direct',searchMode === 'classic' && conventionalLabel.toLowerCase(),
        searchMode === 'regional' && 'régional'].filter(Boolean);
      comparisonResults.textContent = preferences.length
        ? 'Transitous n’a renvoyé aucun trajet ' + preferences.join(' et ') + ' pour cette recherche.'
        : 'Aucun trajet ferroviaire trouvé pour cette recherche.';
      return;
    }
    const hidden = total - matched;
    const focused = document.activeElement === hiddenJourneysButton;
    const regular = visible - shownForFare;
    const count = amount => amount + (amount === 1 ? ' trajet' : ' trajets');
    const label = shownForFare && regular ? count(regular) + ' + ' + shownForFare + ' avec prix'
      : count(visible) + (shownForFare ? ' avec prix' : visible === 1 ? ' affiché' : ' affichés');
    comparisonResults.replaceChildren(label);
    if (!hidden || routeFiltered) return;
    const filters = [];
    if (mode !== 'all') filters.push(categoryMark(searchModes[mode].label));
    if (direct) {
      if (filters.length) filters.push(' et ');
      filters.push('Direct');
    }
    const filterLabel = 'filtre ';
    hiddenJourneysButton.textContent = revealed ? 'Masquer de nouveau'
      : hidden + (hidden === 1 ? ' masqué' : ' masqués');
    hiddenJourneysButton.setAttribute('aria-expanded',revealed);
    comparisonResults.append(' · ',hiddenJourneysButton);
    if (excluded && (revealed || excluded < hidden)) {
      comparisonResults.append(revealed ? ' · Hors filtre ' : ', dont ' + excluded + ' par ' + filterLabel,
        ...filters);
    } else if (excluded) comparisonResults.append(' par ' + filterLabel,...filters);
    else if (!revealed) comparisonResults.append(hidden === 1 ? ' · Variante similaire' : ' · Variantes similaires');
    if (focused) hiddenJourneysButton.focus({preventScroll:true});
  }, pick(item, host, sections, fit) {
    if (!item) {
      journeyPanel.hidden = true;
      el('journey-home').append(journeyPanel);
      return;
    }
    host.append(journeyPanel);
    journeyPanel.hidden = false;
    showJourney(item,sections,fit);
  }
});
hiddenJourneysButton.addEventListener('click',() => comparison.toggleHidden());

const selectedRailMode = () => railModes.find(input => input.checked).value;
function setResultRailMode(mode) {
  for (const input of resultRailModes) input.checked = input.value === mode;
}
const applyFilters = () => comparison.filter(resultRailModes.find(input => input.checked).value,directField.checked);
for (const input of [...resultRailModes,directField]) input.addEventListener('change',applyFilters);

let departureZone;
let manualTime = false;
let previousToday = localDateTime(new Date()).day;
dayField.value = previousToday;
const datePicker = createDatePicker(dayField, () => localDateTime(new Date(),departureZone).day);

function updateSearchClock(now = new Date()) {
  const current = localDateTime(now, departureZone);
  if (previousToday !== current.day) {
    if (dayField.value === previousToday) datePicker.setValue(current.day);
    else datePicker.sync();
    comparison.updateTitle();
  }
  previousToday = current.day;

  if (dayField.value === current.day) {
    if (!manualTime || timeField.value < current.time) {
      if (timeField.value !== current.time) timeField.value = current.time;
      manualTime = false;
    }
  } else if (!manualTime && timeField.value !== '09:00') {
    timeField.value = '09:00';
  }
  return current;
}

updateSearchClock();
dayField.addEventListener('change', () => updateSearchClock());
timeField.addEventListener('input', () => { manualTime = true; });
function updateViaStay() {
  viaStayField.disabled = !viaField.value.trim();
  el('via-options').hidden = viaStayField.disabled;
  viaNightField.disabled = viaStayField.disabled;
  viaNightField.checked = !viaStayField.disabled && viaStayField.value.trim().toLowerCase() === 'nuit';
  viaNextDepartureField.disabled = !viaNightField.checked;
  el('via-next-departure-control').hidden = viaNextDepartureField.disabled;
  directField.disabled = viaNightField.checked;
  if (directField.disabled && directField.checked) {
    directField.checked = false;
    applyFilters();
  }
}
viaField.addEventListener('input', updateViaStay);
viaStayField.addEventListener('input', updateViaStay);
viaNightField.addEventListener('change', () => {
  viaStayField.value = viaNightField.checked ? 'nuit' : '';
  updateViaStay();
});
updateViaStay();
function placeQueries() {
  return placeFields.map(field => upperFirst(field.value.trim()));
}

function updateSearchNotice() {
  const queries = placeQueries();
  const via = queries[2];
  const stay = viaStayField.value.trim().toLowerCase();
  const parsedStay = /^\d*$/.test(stay) ? Number(stay) : stay;
  const changed = displayedCriteria && (selectedRailMode() !== displayedCriteria.mode ||
    sleeperField.checked !== Boolean(displayedCriteria.sleeperOnly) || queries.some((query,index) => query !== upperFirst(displayedCriteria.queries[index])) ||
    (displayedCriteria.stations && stationSelection?.selectors.some((select,index) =>
      select && stationId(stationSelection.candidates[index][select.selectedIndex]) !== displayedCriteria.stations[index])) ||
    (via && parsedStay !== (displayedCriteria.viaStay || 0)) ||
    (via && parsedStay === 'nuit' && viaNextDepartureField.value !== displayedCriteria.viaNextDeparture));
  el('search-refresh').hidden = !changed;
}
form.addEventListener('input', updateSearchNotice);
form.addEventListener('change', updateSearchNotice);
setInterval(() => {
  if (document.activeElement !== timeField) updateSearchClock();
}, 1000);

async function request(path, params, signal, offsets) {
  const options = offsets ? {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(offsets), signal
  } : {signal};
  const response = await fetch(api + path + '?' + new URLSearchParams(params), options);
  if (!response.ok) {
    const error = new Error('Transitous · HTTP ' + response.status);
    error.status = response.status;
    if (response.status === 429) {
      const value = response.headers.get('Retry-After')?.trim();
      const until = value && /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
      error.retryAt = Number.isFinite(until) ? until : Date.now() + 15000;
      error.message = 'Trop de requêtes auprès de Transitous.';
      if (signal) rateLimits.set(signal,error);
    }
    throw error;
  }
  return response.json();
}

function showRateLimit(element,signal) {
  const error = rateLimits.get(signal);
  if (!error || signal.aborted) return;
  const notice = document.createElement('span');
  element.replaceChildren(notice);
  element.hidden = false;
  function update() {
    if (!notice.isConnected || signal.aborted) return;
    const seconds = Math.max(0,Math.ceil((error.retryAt - Date.now()) / 1000));
    notice.textContent = seconds ? 'Trop de requêtes. Réessayer dans ' + seconds + ' s.'
      : 'Trop de requêtes lors du dernier essai. Réessayer maintenant.';
    if (seconds) setTimeout(update,1000);
  }
  update();
}

function dispatchPlans() {
  while (plansInFlight < planConcurrency && pendingPlans.length) {
    const priority = pendingPlans.findIndex(job => !job.control?.hasUsableResults());
    const [job] = pendingPlans.splice(Math.max(0,priority),1);
    job.signal.removeEventListener('abort',job.abort);
    const error = job.signal.reason || rateLimits.get(job.signal) || job.control?.stopError;
    if (error) {
      job.reject(error);
      continue;
    }
    plansInFlight++;
    Promise.resolve().then(job.run).then(job.resolve,error => {
      if (error.status === 429) rateLimits.set(job.signal,error);
      job.reject(error);
    }).finally(() => {
      plansInFlight--;
      dispatchPlans();
    });
  }
}

function enqueuePlan(signal,control,run) {
  signal.throwIfAborted();
  if (rateLimits.has(signal)) return Promise.reject(rateLimits.get(signal));
  return new Promise((resolve,reject) => {
    const job = {signal,control,run,resolve,reject,abort() {
      const index = pendingPlans.indexOf(job);
      if (index >= 0) pendingPlans.splice(index,1);
      reject(signal.reason);
    }};
    pendingPlans.push(job);
    signal.addEventListener('abort',job.abort,{once:true});
    dispatchPlans();
  });
}

async function requestPlan(params,signal,offsets,control) {
  if (!control) return enqueuePlan(signal,null,() => request('/v6/plan',params,signal,offsets));
  let retried = false;
  for (;;) {
    signal.throwIfAborted();
    if (control.stopError) throw control.stopError;
    let attemptSignal;
    try {
      const response = await enqueuePlan(signal,control,() => {
        attemptSignal = AbortSignal.any([signal,AbortSignal.timeout(routeAttemptTimeout)]);
        return request('/v6/plan',params,attemptSignal,offsets);
      });
      control.networkFailures = 0;
      return response;
    } catch (error) {
      if (signal.aborted || control.stopError) throw error;
      const timedOut = attemptSignal?.aborted;
      // Une réponse 429 sans en-têtes CORS peut apparaître comme une simple erreur réseau.
      if (error.status === 429 || (!timedOut && error instanceof TypeError && ++control.networkFailures >= 2)) {
        if (!control.stopError || error.status === 429) control.stopError = error;
        control.report();
      }
      const retryable = timedOut || [500,502,503,504].includes(error.status);
      if (retried && retryable) {
        control.stopError = error;
        control.report();
      }
      if (control.stopError || control.retryUsed || !retryable) throw error;
      control.retryUsed = retried = true;
      control.report('Transitous tarde à répondre. Un dernier essai est prévu.');
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort',done);
          resolve();
        };
        const timer = setTimeout(done,routeRetryDelay);
        signal.addEventListener('abort',done,{once:true});
      });
      if (!signal.aborted && !control.stopError) control.report('Nouvel essai auprès de Transitous en cours…');
    }
  }
}

const location = place => place.lat + ',' + place.lon;
const validCoordinates = place => Number.isFinite(place.lat) && Number.isFinite(place.lon);
const closeStation = (a, b) => distanceKm(a, b) < .3;
const anyRail = stop => !stop.modes || stop.modes.some(mode => allRailModes.includes(mode));
const stationTiles = new Map();
const cityStationLabels = new Map();

function sameStation(a, b) {
  if (a.stopId && a.stopId === b.stopId) return true;
  if (validCoordinates(a) && validCoordinates(b)) return closeStation(a,b);
  return Boolean(a.name && b.name && normalizedName(a.name) === normalizedName(b.name));
}

function stationName(place, name = place.name || '') {
  const names = [place.name,name].filter(Boolean).map(normalizedName);
  if (names.some(label => /^paris (?:gare du )?nord(?: fr)?$/.test(label)) ||
      (names.includes('gare du nord') && distanceKm(place,{lat:48.88,lon:2.355}) < .6)) {
    return 'Paris Gare du Nord';
  }
  return name;
}

function distinctNames(names) {
  const unique = new Map();
  for (const value of names) {
    const name = value.trim();
    const key = normalizedName(name);
    if (key && !unique.has(key)) unique.set(key,name);
  }
  return [...unique.values()];
}

function specificStationName(name) {
  const label = normalizedName(name || '');
  return Boolean(label) && !/^(?:gare(?: (?:sncf|ter|ferroviaire))?|station ferroviaire)$/.test(label);
}

function stationDisplay(place, catalogue = []) {
  const verified = [...cityStationLabels.values()].find(station => sameStation(place,station))
    ?.displayNames.filter(specificStationName);
  if (verified?.length) return verified.join(' / ');
  const nearby = catalogue.filter(stop => sameStation(place,stop));
  const sourceName = place.name || '';
  const original = [sourceName,...sourceName.split(/\s+(?:-|\/)\s+/u)].map(normalizedName);
  const matchesName = stop => stop.displayNames.some(name => original.includes(normalizedName(name)));
  const match = nearby.find(stop => [place.stopId,place.parentId,place.id].includes(stop.stopId) ||
    matchesName(stop));
  const matchedNames = match?.displayNames.filter(specificStationName) || [];
  if (matchedNames.length > 1) return matchedNames.join(' / ');
  const translated = nearby.filter(stop => stop.displayNames.length > 1 && matchesName(stop))
    .map(stop => stop.displayNames.filter(specificStationName)).find(names => names.length > 1);
  if (translated) return translated.join(' / ');
  const name = matchedNames[0] || match?.name || nearby[0]?.name;
  if (specificStationName(sourceName) && !specificStationName(name)) return stationName(place);
  return stationName(place,name);
}

function stationText(element, place, format = name => name) {
  if (place.groups) {
    element.textContent = format(stationName(place));
    return;
  }
  element.textContent = format(stationDisplay(place));
  if (!validCoordinates(place)) return;
  const size = .15;
  const lat = Math.floor(place.lat / size);
  const lon = Math.floor(place.lon / size);
  const key = lat + ',' + lon;
  if (!stationTiles.has(key)) {
    const margin = .004;
    const query = {
      min:(lat * size - margin) + ',' + (lon * size - margin),
      max:((lat + 1) * size + margin) + ',' + ((lon + 1) * size + margin),
      grouped:true, modes:allRailModes.join(',')
    };
    const tile = Promise.all([
      request('/v6/map/stops',{...query,language:'fr'}),
      request('/v6/map/stops',{...query,language:'nl,de,it,rm'}).catch(() => [])
    ]).then(([french,local]) => {
      const translations = new Map(local.map(stop => [stop.stopId,stop.name]));
      return french.filter(stop => stop.stopId && stop.name && anyRail(stop))
        .map(stop => ({...stop,displayNames:distinctNames([stop.name,translations.get(stop.stopId) || ''])}))
        .sort((a,b) => (b.importance || 0) - (a.importance || 0));
    })
      .catch(() => {
        stationTiles.delete(key);
        return [];
      });
    stationTiles.set(key,tile);
  }
  stationTiles.get(key).then(stops => { element.textContent = format(stationDisplay(place,stops)); });
}

function stationGroups(stops) {
  const groups = [];
  for (const stop of stops) {
    // Plusieurs flux ou halls peuvent décrire une même gare physique.
    const group = groups.find(candidate => closeStation(candidate, stop));
    if (group) group.stops.push(stop);
    else groups.push({...stop, stops:[stop]});
  }
  return groups;
}

const cityNames = city => [city.name,...(city.areas || []).filter(area => area.default).map(area => area.name)];

async function singleStationNames(city,station,signal) {
  const name = normalizedName(station.name);
  const names = distinctNames(cityNames(city));
  if (!names.some(alias => normalizedName(alias) === name)) return [];
  if (names.length > 1) return names;
  const area = city.areas?.[city.areas.findIndex(area => area.default) - 1];
  if (!city.id || !(area?.adminLevel >= 6) || normalizedName(area.name) === name) return [];
  try {
    const hits = await request('/v1/geocode',{text:area.name,type:'PLACE',language:'fr',numResults:5},signal);
    const alias = hits.find(hit => hit.id === city.id && normalizedName(hit.name) === normalizedName(area.name));
    return alias ? [alias.name,station.name] : [];
  } catch {
    return [];
  }
}

async function stationsInCity(city, signal) {
  const latSpan = cityStationRadiusKm / 111;
  const lonSpan = latSpan / Math.cos(city.lat * Math.PI / 180);
  const namedStops = await request('/v6/map/stops', {
    min:(city.lat - latSpan) + ',' + (city.lon - lonSpan),
    max:(city.lat + latSpan) + ',' + (city.lon + lonSpan),
    grouped:true, modes:allRailModes.join(','), language:'fr'
  }, signal);
  const railStops = namedStops.filter(stop => validCoordinates(stop) && stop.stopId && anyRail(stop))
    .sort((a,b) => (b.importance || 0) - (a.importance || 0));
  function groupsFor(names) {
    const aliases = names.map(normalizedName).filter(Boolean);
    return stationGroups(railStops.filter(stop => {
      const title = normalizedName(stop.name);
      return aliases.some(name => title === name || title.startsWith(name + ' '));
    }));
  }
  const names = cityNames(city);
  const groups = groupsFor(names);
  if (groups.length > 1 || !city.id || !railStops.length ||
      (groups.length === 1 && railStops.every(stop => sameStation(groups[0],stop)))) return groups;

  // Les noms de gare peuvent rester dans la langue locale malgré la traduction de la ville.
  const originals = await request('/v1/geocode',{text:city.name,type:'PLACE',numResults:5},signal).catch(() => []);
  const samePlace = originals.find(place => place.id === city.id);
  return samePlace ? groupsFor([...names,...cityNames(samePlace)]) : groups;
}

const isCity = place => validCoordinates(place) &&
  /^(?:city|town|village|hamlet|place(?:_capital)?_\d+)$/.test(place.category);

async function stations(query, signal) {
  const [allHits, places] = await Promise.all([
    request('/v1/geocode', {text:query, language:'fr', type:'STOP', mode:allRailModes.join(',')}, signal),
    request('/v1/geocode', {text:query, type:'PLACE', language:'fr', numResults:5}, signal)
  ]);
  const name = normalizedName(query);
  const city = places.find(place => isCity(place) && normalizedName(place.name) === name);
  const hits = allHits.filter(hit => validCoordinates(hit) && anyRail(hit));
  if (city) {
    const groups = await stationsInCity(city, signal);
    if (groups.length > 1) return [{...city, groups}, ...groups];
    if (groups.length === 1) {
      const nearby = hits.filter(hit => closeStation(hit, groups[0]));
      const [station] = groups;
      const displayNames = await singleStationNames(city,station,signal);
      const matches = nearby.length ? stationGroups(nearby) : groups;
      if (displayNames.length > 1) return matches.map(place => ({...place,displayNames}));
      return matches;
    }
  }
  const words = name.split(' ');
  const matching = hits.filter(hit => {
    const label = normalizedName(hit.name).split(' ');
    return words.every(word => label.includes(word));
  });
  const groups = stationGroups(matching.length ? matching : hits).slice(0,6);
  if (!city && groups.length === 1) groups[0].uniqueStationResult = true;
  return groups;
}

const cityContainsStation = (city,station) => city?.groups?.some(group => sameStation(group,station));
const knownCityForStation = (station,criteria) =>
  criteria.stationOptions?.candidates?.flat().find(city => cityContainsStation(city,station));

const overnightCities = new Map();
function overnightCity(station,criteria,sellerCity) {
  if (!validCoordinates(station)) return Promise.resolve(null);
  const key = station.stopId || station.id || location(station);
  if (!overnightCities.has(key)) {
    const pending = resolveOvernightCity(station,knownCityForStation(station,criteria),sellerCity)
      .catch(() => null).then(city => {
        if (!city) overnightCities.delete(key);
        return city;
      });
    overnightCities.set(key,pending);
  }
  return overnightCities.get(key);
}

async function resolveOvernightCity(station,city,sellerCity) {
  const aliases = name => (name || '').split(/\s+(?:-|\/)\s+/u);
  const placeQuery = {type:'PLACE',numResults:5};
  const signal = AbortSignal.timeout(searchTimeout);
  if (!city) {
    let candidates = sellerCity ? distinctNames([sellerCity.frenchCity || '',sellerCity.city]) : [];
    if (!candidates.length) {
      const nearby = await request('/v1/reverse-geocode',{place:location(station),type:'PLACE',numResults:1},signal);
      candidates = distinctNames(aliases(nearby[0]?.areas?.find(area => area.default)?.name));
    }
    for (const text of candidates) {
      const places = await request('/v1/geocode',{...placeQuery,text,language:'fr'},signal);
      city = places.find(place => isCity(place) && distanceKm(place,station) <= cityStationRadiusKm &&
        (!station.country || !place.country || place.country === station.country) &&
        cityNames(place).flatMap(aliases).some(name => normalizedName(name) === normalizedName(text)));
      if (city) break;
    }
  }
  if (!city) return null;
  const [name] = aliases(city.name);
  const local = await request('/v1/geocode',{...placeQuery,text:name},signal).catch(() => []);
  const samePlace = local.find(place => place.id && place.id === city.id);
  const names = distinctNames([name,...cityNames(samePlace || city).flatMap(aliases)]);
  return {name,display:names.join(' / ')};
}

const alternativeCities = new Map();

async function alternativeCity(station, criteria, signal) {
  const known = knownCityForStation(station,criteria);
  if (known) return known;
  if (!validCoordinates(station)) return station;
  const key = stationId(station) || location(station);
  if (alternativeCities.has(key)) return alternativeCities.get(key) || station;
  try {
    const nearby = await request('/v1/reverse-geocode',{place:location(station),type:'PLACE',numResults:1},signal);
    const areas = nearby[0]?.areas || [];
    const prefix = normalizedName(station.name || '').split(' ')[0];
    const placeName = areas.some(area => normalizedName(area.name).split(' ').includes(prefix)) ? prefix : '';
    const names = new Set([placeName,areas.find(area => area.default)?.name].filter(Boolean));
    let city;
    for (const query of names) {
      const places = await request('/v1/geocode',{text:query,type:'PLACE',language:'fr',numResults:5},signal);
      const name = normalizedName(query);
      const match = places.find(place => isCity(place) && distanceKm(place,station) <= cityStationRadiusKm &&
        cityNames(place).some(alias => normalizedName(alias) === name));
      if (match) {
        const groups = await stationsInCity(match,signal);
        if (groups.length > 1 && cityContainsStation({groups},station)) {
          const [canonical,...aliases] = cityNames(match);
          const viaQuery = criteria.queries[2];
          const display = viaQuery && cityNames(match).some(alias => normalizedName(alias) === normalizedName(viaQuery))
            ? viaQuery : aliases[0] || canonical;
          city = {...match,name:upperFirst(display),groups};
          break;
        }
      }
    }
    if (!signal.aborted) alternativeCities.set(key,city);
    return city || station;
  } catch (error) {
    if (!signal.aborted) console.warn('Gares de la ville indisponibles',error);
    return station;
  }
}

function alternativePlaces({section},criteria,signal) {
  return Promise.all([alternativeCity(section[0].from,criteria,signal),alternativeCity(section.at(-1).to,criteria,signal)]);
}

function localDateTime(instant, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  });
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  return {day:`${parts.year}-${parts.month}-${parts.day}`, time:`${parts.hour}:${parts.minute}`};
}

function stationDate(day, time, zone) {
  const wall = Date.parse(day + 'T' + time + ':00Z');
  const observed = instant => {
    const local = localDateTime(instant, zone);
    return Date.parse(local.day + 'T' + local.time + ':00Z');
  };
  let instant = wall;
  for (let i = 0; i < 3; i++) instant += wall - observed(instant);
  if (observed(instant) !== wall) throw new Error('Cette heure locale n’existe pas à cette date. Choisir une autre heure.');
  return new Date(instant).toISOString();
}

function journeyTime(instant, place, searchDay) {
  const local = localDateTime(new Date(instant), place.tz);
  if (local.day === searchDay) return {time:local.time, date:''};
  const [year, month, day] = local.day.split('-');
  const date = `${day}/${month}` + (year === searchDay.slice(0, 4) ? '' : `/${year}`);
  return {time:local.time, date};
}

function clockLabel({date,time}) {
  return date ? `${date} à ${time}` : time;
}

function journeyClock(instant, place, searchDay) {
  return clockLabel(journeyTime(instant,place,searchDay));
}

function ticketTimes(start, from, end, to, searchDay) {
  const departure = journeyTime(start,from,searchDay);
  const arrival = journeyTime(end,to,searchDay);
  const endLabel = departure.date === arrival.date ? arrival.time : clockLabel(arrival);
  return `${clockLabel(departure)} → ${endLabel}`;
}

const trainName = leg => leg.displayName || leg.routeShortName || 'Train';
const serviceNames = {IC:'Intercity', ICD:'Intercity direct', EC:'EuroCity', ECC:'EuroCity', ECD:'Eurocity Direct', EST:'Eurostar'};
function trainReference(leg) {
  const label = trainName(leg).replace(/_/g,' ');
  if (isOuigoClassic(leg)) {
    const number = /\b(\d+)\s*$/.exec(label)?.[1] || (leg.tripShortName || '').trim();
    return 'OUIGO Train Classique' + (/^\d+$/.test(number) ? ' ' + number : '');
  }
  const frecciarossa = frecciarossaCode(leg);
  if (frecciarossa) {
    const number = frecciarossa[1] || (leg.tripShortName || '').trim();
    return 'Frecciarossa' + (/^\d+$/.test(number) ? ' ' + number : '');
  }
  if (leg.mode !== 'REGIONAL_RAIL' || !/\bsncf\b/.test(normalizedName(leg.agencyName || '')) ||
      /^TER\b/i.test(label) || suburbanRail(leg)) {
    return label.replace(/^(ICD?|EC[CD]?|EST)\b/i, code => serviceNames[code.toUpperCase()]);
  }
  const publishedNumber = (leg.tripShortName || '').trim();
  if (/^\d+$/.test(publishedNumber)) return 'TER ' + publishedNumber;
  const sourceNumber = (leg.headsign || '').trim();
  if (/^\d{4,5}$/.test(sourceNumber)) return 'TER ' + sourceNumber;
  return 'TER · ' + label;
}
const trainLegs = itinerary => itinerary.legs.filter(leg => leg.mode !== 'WALK' && Boolean(leg.tripId));
const stopsOnLeg = leg => [leg.from,...(leg.intermediateStops || []),leg.to];
const servesVia = (legs,matches) => legs.some(leg => stopsOnLeg(leg).some(stop => !stop.cancelled && matches(stop)));
const serviceRailMode = leg => isOuigoClassic(leg) ? 'LONG_DISTANCE' : leg.mode;
const isHighSpeedInSearch = leg => !isOuigoClassic(leg) &&
  (leg.mode === 'HIGHSPEED_RAIL' || knownFast.test(trainName(leg)));
const isHighSpeed = leg => isHighSpeedInSearch(leg) || Boolean(frecciarossaCode(leg));
const span = (a,b) => Math.round((Date.parse(b)-Date.parse(a))/60000);
const durationText = minutes => minutes < 60 ? `${minutes}\u00a0min.` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;
const changesIn = legs => legs.slice(1).filter(leg => !leg.interlineWithPreviousLeg).length;
const journeyKey = legs => JSON.stringify(legs.map(leg => [leg.tripId, leg.from.scheduledDeparture || leg.startTime,
  leg.to.scheduledArrival || leg.endTime]));

// Grouper uniquement les liaisons locales encadrées par deux vrais trains.
function sameTransferCity(from,to) {
  if (!validCoordinates(from) || !validCoordinates(to) ||
      distanceKm(from,to) > 2 * cityStationRadiusKm) return false;
  const city = comparison.stationCity(from);
  return Boolean(city && city === comparison.stationCity(to));
}

function compactCityTransfers(itinerary) {
  const legs = itinerary.legs;
  const urban = leg => ['BUS','SUBWAY','TRAM'].includes(leg.mode) || metroOrTram(leg) || suburbanRail(leg);
  const mainTrain = leg => isRailLeg(leg) && !urban(leg);
  const result = [];
  let previous = -1;
  for (let i = 0; i < legs.length; i++) {
    if (!mainTrain(legs[i])) continue;
    if (previous >= 0) {
      const link = legs.slice(previous + 1,i);
      const from = legs[previous].to, to = legs[i].from;
      const local = link.some(urban) && !sameStation(from,to) && sameTransferCity(from,to) &&
        link.every(leg => !leg.cancelled && !leg.interlineWithPreviousLeg &&
          (leg.mode === 'WALK' || urban(leg)) && [leg.from,leg.to].every(place =>
            validCoordinates(place) && distanceKm(from,place) <= 2 * cityStationRadiusKm));
      if (local) {
        const start = Date.parse(link[0].startTime), end = Date.parse(link.at(-1).endTime);
        if (Date.parse(legs[previous].endTime) <= start && start < end && end <= Date.parse(legs[i].startTime)) {
          result.push({...legs[i],stationTransferSeconds:(end - start) / 1000,stationReadyTime:link.at(-1).endTime});
          previous = i;
          continue;
        }
      }
    }
    result.push(...legs.slice(previous + 1,i + 1));
    previous = i;
  }
  return {...itinerary,legs:result.concat(legs.slice(previous + 1))};
}

function trainsWithTransfers(itinerary) {
  const trains = [];
  let transferSeconds = null;
  for (const leg of itinerary.legs) {
    if (leg.mode === 'WALK') {
      if (trains.length && Number.isFinite(leg.duration) && leg.duration >= 0) {
        transferSeconds = (transferSeconds ?? 0) + leg.duration;
      }
    } else if (leg.tripId) {
      const details = itinerary.id && !leg.legGeometry?.points ? {geometryItineraryId:itinerary.id} : {};
      if (transferSeconds !== null) details.transferSeconds = transferSeconds;
      trains.push({...leg,...details});
      transferSeconds = null;
    }
  }
  return trains;
}

function meetsTransferMinimum(legs, minimum) {
  return legs.slice(1).every((leg,i) => leg.interlineWithPreviousLeg ||
    Date.parse(leg.startTime) - Date.parse(legs[i].endTime) >= Math.max(minimum * 60, leg.transferSeconds ?? 0) * 1000);
}

function transferDetails(before, after) {
  const cityOnly = cityContainsStation(before.to,after.from) || cityContainsStation(after.from,before.to);
  const stationChange = !cityOnly && !sameStation(before.to,after.from);
  const wait = durationText(span(before.endTime,after.startTime));
  const transfer = after.stationTransferSeconds;
  return {stationChange, cityOnly, wait, from:before.to, to:after.from,
    stationTravelTime:transfer ? durationText(Math.ceil(transfer / 60)) : ''};
}

async function stationTransfer(from,to,earliest,latest,signal,control) {
  if (earliest > latest || !validCoordinates(from) || !validCoordinates(to)) return null;
  const result = await requestPlan({fromPlace:location(from),toPlace:location(to),
    time:new Date(earliest).toISOString(),transitModes:cityTransferModes.join(','),
    timetableView:false,maxTransfers:2,detailedLegs:false},signal,undefined,control);
  const arrival = Math.min(...[...(result.itineraries || []),...(result.direct || [])]
    .filter(route => Date.parse(route.startTime) >= earliest)
    .map(route => Date.parse(route.endTime)).filter(Number.isFinite));
  return arrival <= latest ? Math.ceil((arrival - earliest) / 1000) : null;
}

function overnightTransfer(before, after) {
  if (after.overnightVia) return true;
  if (after.interlineWithPreviousLeg || span(before.endTime, after.startTime) < 240) return false;
  const zone = before.to.tz || after.from.tz;
  return localDateTime(new Date(before.endTime), zone).day !== localDateTime(new Date(after.startTime), zone).day;
}

function sleeperService(leg) {
  if (leg.routeType === 105 || leg.mode === 'NIGHT_RAIL') return true;
  const names = [leg.displayName,leg.routeShortName,leg.routeLongName];
  return names.some(name => sleeperProduct.test(name || '')) ||
    (/\b(?:SNCF|TRENITALIA)\b/iu.test(leg.agencyName || '') &&
      names.some(name => /^ICN(?:\s|$)/iu.test(name || '')));
}

function nightAboard(legs) {
  return legs.some(leg => {
    if (!sleeperService(leg) || span(leg.startTime,leg.endTime) < 240) return false;
    const zone = leg.from.tz || leg.to.tz;
    const departure = localDateTime(new Date(leg.startTime),zone);
    const arrival = localDateTime(new Date(leg.endTime),zone);
    return departure.day !== arrival.day || (departure.time <= '02:00' && arrival.time >= '05:00');
  });
}

function matchesNightPreference(legs, {viaStay,sleeperOnly}, aboard = nightAboard(legs)) {
  if (sleeperOnly && !aboard) return false;
  if (viaStay === 'nuit') return true;
  if (legs.slice(1).some((leg,index) => overnightTransfer(legs[index],leg))) return false;
  if (aboard) return true;
  const first = legs[0], last = legs.at(-1);
  const zone = first.from.tz || last.to.tz;
  const departure = localDateTime(new Date(first.startTime),zone);
  const arrival = localDateTime(new Date(last.endTime),zone);
  // Garder les arrivées après minuit tout en écartant les enchaînements non identifiés qui occupent la nuit.
  const nextDay = new Date(Date.parse(departure.day) + 86400000).toISOString().slice(0,10);
  return arrival.day + 'T' + arrival.time < nextDay + 'T04:00';
}

function journeySequence(legs, day) {
  const parts = [];
  for (const [index,leg] of legs.entries()) {
    const before = legs[index - 1];
    const samePlace = before && sameStation(before.to,leg.from);
    if (before && !leg.interlineWithPreviousLeg) parts.push({...transferDetails(before,leg), kind:'transfer',
      legIndex:index,overnight:overnightTransfer(before,leg)});
    const category = leg.manual ? '' : sleeperService(leg) ? 'Train couchettes' : isHighSpeed(leg) ? highSpeedLabel
      : suburbanRail(leg) ? 'Banlieue' : serviceRailMode(leg) === 'REGIONAL_RAIL' ? 'Régional' : 'Grandes lignes';
    parts.push({kind:'train', legIndex:index, reference:trainReference(leg), category,
      from:samePlace ? before.to : leg.from, to:leg.to,
      departureTime:journeyTime(leg.startTime,leg.from,day), arrivalTime:journeyTime(leg.endTime,leg.to,day)});
  }
  return parts;
}

function describeJourney(legs, day, aboard = nightAboard(legs)) {
  const first = legs[0], last = legs.at(-1);
  const durations = [];
  let start = first.startTime;
  for (const [index,leg] of legs.slice(1).entries()) {
    if (!overnightTransfer(legs[index],leg)) continue;
    durations.push(span(start,legs[index].endTime));
    start = leg.startTime;
  }
  durations.push(span(start,last.endTime));
  const minutes = durations.reduce((sum,part) => sum + part,0);
  const category = legs.some(leg => leg.manual) ? 'Horaire saisi' : legs.some(isHighSpeed)
    ? highSpeedLabel : legs.every(leg => regionalModes.includes(serviceRailMode(leg))) ? 'Régional' : conventionalLabel;
  return {
    key:journeyKey(legs), legs, minutes, category, durations:durations.map(durationText),
    times:journeyClock(first.startTime,first.from,day) + ' → ' + journeyClock(last.endTime,last.to,day),
    night:durations.length > 1, nightAboard:aboard
  };
}

function suburbanRail(leg) {
  if (leg.mode === 'SUBURBAN' || leg.routeType === 109 || suburbanRailName.test(trainName(leg))) return true;
  const line = (leg.routeShortName || leg.displayName || '').trim();
  if (leg.mode === 'REGIONAL_RAIL' && /^S[ -]?\d{1,2}[a-z]?$/iu.test(line)) return true;
  // Renfe partage le nom d’opérateur entre les trains de banlieue et des régionaux comme R11.
  return /\b(?:CERCAN[IÍ]AS|RODALIES)\b/iu.test(leg.agencyName || '') &&
    /^(?:C[ -]?\d{1,2}[a-z]?|CIVIS|R(?:[1-8](?:[ -]?(?:NORD|SUD))?|[GLT][ -]?\d{1,2}))$/iu.test(line);
}

function metroOrTram(leg) {
  if (['SUBWAY','METRO','TRAM'].includes(leg.mode)) return true;
  const type = leg.routeType;
  return [0,1,108,401,402,405].includes(type) || (type >= 900 && type <= 906) ||
    ([400,403,404].includes(type) && !suburbanRail(leg)) || metroTramName.test(trainName(leg));
}

const isRailLeg = leg => leg.tripId && allRailModes.includes(leg.mode) && !metroOrTram(leg) &&
  !roadService.test([leg.displayName,leg.routeShortName].join(' '));

// Retenir ce que Transitous a pu calculer avec les modes demandés. Le filtre de la liste accepte
// explicitement les corrections de catégorie de l'application sans perdre de parcours dans Tous.
function railOnly(itinerary, modes, classifyHighSpeed = isHighSpeedInSearch) {
  const legs = trainLegs(itinerary);
  if (!legs.length) return false;
  const allowHighSpeed = modes.includes('HIGHSPEED_RAIL');
  return itinerary.legs.every(leg => {
    if (leg.mode === 'WALK') return true;
    return isRailLeg(leg) && !leg.cancelled && modes.includes(serviceRailMode(leg)) && (allowHighSpeed || !classifyHighSpeed(leg));
  });
}

function isOuigoClassic(leg) {
  const labels = [leg.displayName,leg.routeShortName].map(name => normalizedName(name || ''));
  if (labels.some(label => /^ouigo (?:tc|train classique)(?: |$)/.test(label))) return true;
  const operator = normalizedName(leg.agencyName || '');
  return /\b(?:sncb|nmbs)\b/.test(operator) && labels.some(label => /^otc(?: \d+)?$/.test(label));
}

function ratingFareType(leg) {
  if (leg.manual) return '';
  if (isOuigoClassic(leg)) return 'ouigo-classic';
  const labels = [leg.displayName,leg.routeShortName].map(name => normalizedName(name || ''));
  const serviceNames = [...labels,normalizedName(leg.routeLongName || '')];
  if (serviceNames.some(name => /\b(?:ouigo|ogv1?)\b/.test(name))) {
    const classic = serviceNames.some(name => /\bouigo (?:tc|train classique)\b/.test(name));
    const highSpeed = isHighSpeed(leg) || serviceNames.some(name => /\b(?:ogv1?|(?:tgv|gv) ouigo|ouigo (?:grande vitesse|tgv|gv))\b/.test(name));
    return !classic && highSpeed ? 'ouigo-high-speed' : 'ouigo-classic';
  }
  if (labels.some(label => /^avlo(?: |$)/.test(label))) return 'avlo';
  if (isHighSpeed(leg) || serviceNames.some(name => /\binoui\b/.test(name))) return 'high-speed';
  if (!sleeperService(leg) && /\bsncf\b/.test(normalizedName(leg.agencyName || '')) &&
      labels.some(label => /^(?:ic|intercity|intercites)(?: |$)/.test(label))) return 'intercites';
  if (requiresReservation(leg) || sleeperService(leg) ||
      /^(?:intercit[ée]s|intercity|eurocity)\b/i.test(trainName(leg))) return 'variable';
  return '';
}

function frecciarossaCode(leg) {
  if (!['LONG_DISTANCE','HIGHSPEED_RAIL'].includes(leg.mode) ||
      !/^trenitalia(?: france)?$/.test(normalizedName(leg.agencyName || ''))) return null;
  // Le flux français de Trenitalia fournit le code FR, même en mode LONG_DISTANCE.
  for (const label of [leg.displayName,leg.routeShortName]) {
    const code = normalizedName(label || '').match(/^fr(?: (\d+))?$/);
    if (code) return code;
  }
  return null;
}

function requiresReservation(leg) {
  // Ces produits imposent une réservation pour tous leurs trains, même quand un flux ne la signale pas.
  return isOuigoClassic(leg) || [leg.displayName,leg.routeShortName,leg.agencyName]
    .some(name => /\b(?:ouigo|eurostar)\b/.test(normalizedName(name || '')));
}

function node(tag, value, parent) {
  const element = document.createElement(tag);
  element.textContent = value;
  parent.append(element);
  return element;
}

function formatStation(hit,name) {
  return [name,hit.zip,hit.country].filter(Boolean).join(' · ');
}

function stationChoices(queries, candidates, selected = []) {
  const picker = el('stations');
  picker.replaceChildren();
  restoreStationsButton.hidden = true;
  picker.hidden = candidates.every(list => list.length === 1);
  if (!picker.hidden) node('h2','Choisir les gares',picker).id = 'stations-title';
  for (const station of candidates.flat()) {
    if (station?.displayNames) cityStationLabels.set(stationId(station),station);
  }
  const selectors = candidates.map((list,index) => {
    if (list.length === 1) return null;
    const label = node('label', ['Gare de départ','Gare d’arrivée','Gare de l’étape'][index], picker);
    const select = node('select', '', label);
    list.forEach((hit,i) => {
      const option = node('option','',select);
      option.value = i;
      if (hit.groups) option.textContent = hit.name + ' · Toutes les gares proposées';
      else stationText(option,hit,name => formatStation(hit,name));
    });
    select.selectedIndex = Math.max(0,Math.min(list.length - 1,selected[index] ?? 0));
    select.addEventListener('change', () => form.requestSubmit());
    return select;
  });
  stationSelection = {queries:queries.map(upperFirst), candidates, selectors};
}

el('swap-stations').addEventListener('click', () => {
  const queries = placeQueries();
  if (!queries[0] && !queries[1]) return;

  active?.abort();
  active = null;
  extraStatus.hidden = true;
  if (!displayedCriteria) status.textContent = '';

  const order = [1,0,2];
  const swapped = order.map(index => queries[index]);
  [placeFields[0].value,placeFields[1].value] = swapped;
  syncClearButtons();
  if (stationSelection && queries.every((query,index) => query === stationSelection.queries[index])) {
    const {candidates,selectors} = stationSelection;
    stationChoices(swapped,order.map(index => candidates[index]),
      order.map(index => selectors[index]?.selectedIndex ?? 0));
  } else {
    stationSelection = null;
    el('stations').hidden = true;
    restoreStationsButton.hidden = !displayedCriteria ||
      swapped.some((query,index) => query !== upperFirst(displayedCriteria.queries[index]));
  }
  updateSearchNotice();
});

const stationId = place => place?.stopId || place?.id || place?.name || '';

async function viaStations(query,signal) {
  if (!query) return [null];
  return (await stations(query,signal)).filter(hit => !hit.groups && (hit.stopId || hit.id));
}

function lookupStationChoices(queries,signal) {
  return Promise.all(queries.map(query => query ? stations(query,signal) : [null]));
}

restoreStationsButton.addEventListener('click',async () => {
  const criteria = displayedCriteria;
  if (!criteria) return;
  restoreStationsButton.disabled = true;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(),searchTimeout);
  try {
    const candidates = await lookupStationChoices(criteria.queries,controller.signal);
    if (displayedCriteria !== criteria ||
      placeQueries().some((query,index) => query !== upperFirst(criteria.queries[index]))) return;
    if (candidates.some(list => !list.length)) throw new Error('Gare introuvable. Préciser le nom du lieu ou de la gare.');
    const selected = candidates.map((list,index) => list.findIndex(place => stationId(place) === criteria.stations?.[index]));
    stationChoices(criteria.queries,candidates,selected);
  } catch (error) {
    if (displayedCriteria === criteria) extraStatus.textContent = controller.signal.aborted ? 'Recherche des gares arrêtée.' : error.message;
    if (displayedCriteria === criteria) extraStatus.hidden = false;
  } finally {
    clearTimeout(deadline);
    restoreStationsButton.disabled = false;
  }
});

function routingStops(groups) {
  if (!groups) return [];
  const stops = groups.flatMap(group => group.stops || [group]);
  return [...new Set(stops.map(stop => stop.stopId).filter(Boolean))]
    .map(stopId => ({stopId, duration:0}));
}

function stationPairBranches(from,to) {
  const origins = from.groups || [from];
  const destinations = to.groups || [to];
  return origins.flatMap((origin,i) => destinations.map((destination,j) => ({
    from:origin, to:destination, fromIndex:i, toIndex:j
  }))).sort((a,b) => a.fromIndex + a.toIndex - b.fromIndex - b.toIndex);
}

function stationEndpoint(station) {
  const stops = routingStops([station]);
  // Garder les différents identifiants d’une même gare sans ajouter de trajet d’accès.
  return stops.length === 1 ? {place:stops[0].stopId,offsets:[]} :
    {place:location(station),offsets:stops};
}

function routingBranches(from, to, exploreByStation) {
  if (!exploreByStation) {
    return [{from,to,offsets:{fromOffsets:routingStops(from.groups),toOffsets:routingStops(to.groups)}}];
  }
  // Les recherches séparées peuvent faire ressortir des trajets masqués par d’autres gares.
  if (from.groups) return from.groups.map(station => ({
    from:station, to, offsets:{fromOffsets:[], toOffsets:routingStops(to.groups)}
  }));
  return (to.groups || [to]).map(station => ({
    from, to:station, offsets:{fromOffsets:[], toOffsets:[]}
  }));
}

function directStationPairs(from,to,mode) {
  const stationModes = station => new Set((station.stops || [station])
    .flatMap(stop => stop.modes || mode.modes));
  const origins = (from.groups || [from]).map(station => ({station,modes:stationModes(station)}));
  const destinations = (to.groups || [to]).map(station => ({station,modes:stationModes(station)}));
  const rankedModes = ['HIGHSPEED_RAIL','NIGHT_RAIL','LONG_DISTANCE','REGIONAL_RAIL','SUBURBAN'];
  const pairs = [];
  for (const origin of origins) {
    for (const destination of destinations) {
      const rank = rankedModes.findIndex(type => mode.modes.includes(type) &&
        origin.modes.has(type) && destination.modes.has(type));
      if (rank === -1) continue;
      pairs.push({
        from:origin.station, to:destination.station, rank, transitMode:rankedModes[rank],
        distance:distanceKm(origin.station,destination.station),
        offsets:{fromOffsets:[],toOffsets:[]}
      });
    }
  }
  // Quelques requêtes précises en parallèle complètent la recherche de toutes les gares.
  return pairs.sort((a,b) => a.rank - b.rank || a.distance - b.distance).slice(0,routeBatchSize * 2);
}

function circuitousCityLegs(city, first, second) {
  if (!city.groups) return false;
  const places = [first.from, first.to, second.from, second.to];
  if (!places.every(place => validCoordinates(place) && distanceKm(city, place) <= metroAreaRadiusKm)) return false;
  const direct = distanceKm(first.from, second.to);
  const throughTransfers = distanceKm(first.from, first.to) + distanceKm(first.to, second.from) + distanceKm(second.from, second.to);
  // Retirer un détour marqué dans l’agglomération à un bout du voyage.
  return throughTransfers - direct > Math.max(10, direct / 2);
}

function trimLocalConnections(legs,from,to,viaStation) {
  if (legs.length < 2) return legs;
  const containsVia = leg => viaStation && stopsOnLeg(leg).some(stop => sameStation(stop,viaStation));
  // Une gare déjà acceptée pour la ville suffit, sans prendre un autre train dans cette ville.
  const local = (leg,city) => cityContainsStation(city,leg.from) && cityContainsStation(city,leg.to) && !containsVia(leg);
  let start = 0;
  let end = legs.length - 1;
  while (start < end && local(legs[start],from) && !legs[start + 1].interlineWithPreviousLeg &&
      cityContainsStation(from,legs[start + 1].from)) start++;
  // Ignorer un aller-retour ajouté avant le vrai départ de la même gare.
  const origin = legs[start].from;
  for (let index = start + 1; index <= end; index++) {
    const before = legs[index - 1];
    const next = legs[index];
    if (containsVia(before)) break;
    if (!next.interlineWithPreviousLeg && sameStation(before.to,origin) && sameStation(next.from,origin)) start = index;
  }
  while (start < end && local(legs[end],to) && !legs[end].interlineWithPreviousLeg &&
      cityContainsStation(to,legs[end - 1].to)) end--;
  return start || end < legs.length - 1 ? legs.slice(start,end + 1) : legs;
}

function transferInsideCity(legs, from, to) {
  if (legs.slice(1).some((leg, i) => !leg.interlineWithPreviousLeg &&
    (from.groups?.some(station => closeStation(station, leg.from)) ||
     to.groups?.some(station => closeStation(station, legs[i].to))))) return true;

  if (legs.length < 3) return false;
  const [first, second, third] = legs;
  const [penultimate, last] = legs.slice(-2);
  return (!second.interlineWithPreviousLeg && !third.interlineWithPreviousLeg && circuitousCityLegs(from, first, second)) ||
    (!penultimate.interlineWithPreviousLeg && !last.interlineWithPreviousLeg && circuitousCityLegs(to, penultimate, last));
}

function trimCityAccess(itinerary, from, to) {
  const {legs} = itinerary;
  const first = legs.findIndex(isRailLeg);
  if (first < 0) return itinerary;
  const last = legs.findLastIndex(isRailLeg);
  const start = cityContainsStation(from,legs[first].from) ? first : 0;
  const end = cityContainsStation(to,legs[last].to) ? last + 1 : legs.length;
  return start || end < legs.length ? {...itinerary, legs:legs.slice(start,end)} : itinerary;
}

async function searchRoutes(from,to,params,modes,minimumTransfer,loading,signal,report,
  {preferred = [], onResult, onBatch, stationDeparture = false, stationArrival = false,
    exploreByStation = params.noCompulsoryReservation === true, departureBefore = Infinity,
    exactPairs = false, branches = exactPairs ? stationPairBranches(from,to) : routingBranches(from,to,exploreByStation),
    progressUnit = exactPairs ? 'paires de gares' : 'gares', viaStation, onStationPair, requestControl, checkEndpoints,cityTransfers = false} = {}) {
  const cutoff = Date.parse(params.time);
  const byMode = modes.map(() => new Map());
  const errors = [];
  const priority = branch => Number(preferred.some(station => sameStation(station,from.groups ? branch.from : branch.to)));
  if (preferred.length) branches.sort((a,b) => priority(b) - priority(a));
  let completed = 0;
  function reportProgress() {
    if (branches.length > 1 && !signal.aborted) report(loading + ' ' + completed + '/' + branches.length + ' ' + progressUnit);
  }

  async function find(branch,mode,index) {
    const origin = exactPairs ? stationEndpoint(branch.from) : null;
    const destination = exactPairs ? stationEndpoint(branch.to) : null;
    const offsets = exactPairs ? {fromOffsets:origin.offsets,toOffsets:destination.offsets} : branch.offsets;
    const withOffsets = offsets.fromOffsets.length || offsets.toOffsets.length;
    const fromPlace = origin?.place ?? branch.fromPlace ??
      (stationDeparture && branch.from.stopId ? branch.from.stopId : location(branch.from));
    const toPlace = destination?.place ?? branch.toPlace ??
      (stationArrival && branch.to.stopId ? branch.to.stopId : location(branch.to));
    let response;
    try {
      const modesForQuery = cityTransfers ? [...new Set([...mode.modes,...cityTransferModes.filter(m => !allRailModes.includes(m))])] : mode.modes;
      response = await requestPlan({ ...params,fromPlace,toPlace,transitModes:branch.transitMode || modesForQuery.join(',') },
        signal,withOffsets ? offsets : undefined,requestControl);
    } catch (error) {
      if (!signal.aborted) errors.push({label:mode.label,error});
      return [];
    }
    if (signal.aborted) return [];
    const found = [];
    for (const candidate of response.itineraries || []) {
      const itinerary = compactCityTransfers(trimCityAccess(candidate,from,to));
      if (onStationPair) {
        const trains = itinerary.legs.filter(isRailLeg);
        const legs = trimLocalConnections(trains,from,to,viaStation);
        if (legs.length) onStationPair(legs[0].from,legs.at(-1).to);
      }
      if (!railOnly(itinerary,mode.modes)) continue;
      const trains = trainsWithTransfers(itinerary);
      if (exactPairs && (!sameStation(branch.from,trains[0].from) || !sameStation(branch.to,trains.at(-1).to))) continue;
      const legs = trimLocalConnections(trains,from,to,viaStation);
      if (checkEndpoints && !checkEndpoints(legs[0].from,legs.at(-1).to)) continue;
      if (viaStation && !servesVia(legs,stop => sameStation(stop,viaStation))) continue;
      if (params.noCompulsoryReservation && legs.some(requiresReservation)) continue;
      const departure = Date.parse(legs[0].startTime);
      const outsideWindow = params.arriveBy ? Date.parse(legs.at(-1).endTime) > cutoff : departure < cutoff;
      const exceedsTransferLimit = params.maxTransfers !== undefined && changesIn(legs) > params.maxTransfers;
      if (outsideWindow || departure >= departureBefore || exceedsTransferLimit) continue;
      if (!meetsTransferMinimum(legs,minimumTransfer) || transferInsideCity(legs,from,to)) continue;
      const key = journeyKey(legs);
      if (!byMode[index].has(key)) {
        byMode[index].set(key,legs);
        found.push(legs);
      }
    }
    if (found.length) onResult?.(found,index);
    return found;
  }

  reportProgress();
  if (exactPairs && !onBatch && branches.length > 1) {
    // Traiter le mode demandé sur chaque paire avant les recherches complémentaires.
    const queue = modes.flatMap((mode,index) => branches.map(branch => ({branch,mode,index})));
    let next = 0;
    async function drain() {
      while (!signal.aborted && next < queue.length) {
        const {branch,mode,index} = queue[next++];
        await find(branch,mode,index);
        if (index === 0) {
          completed++;
          reportProgress();
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(routeBatchSize * 2,queue.length)},drain));
  } else {
    for (let start = 0; !signal.aborted && start < branches.length; start += routeBatchSize) {
      const rows = await Promise.all(branches.slice(start,start + routeBatchSize)
        .map(branch => Promise.all(modes.map((mode,index) => find(branch,mode,index)))));
      completed += rows.length;
      reportProgress();
      if (!signal.aborted && onBatch) await onBatch(modes.map((mode,index) => rows.flatMap(row => row[index])));
    }
  }
  if (signal.aborted) return null;
  if (errors.length === branches.length * modes.length) throw errors[0].error;
  return {results:byMode.map(found => [...found.values()]),errors};
}

async function searchStationRoutes(from,to,params,modes,minimum,loading,signal,report,options) {
  const branches = stationPairBranches(from,to);
  const limit = routeBatchSize * 2;
  const groupedFirst = options?.groupedFirst || options?.groupedOnly;
  if (!groupedFirst && branches.length <= limit) {
    return searchRoutes(from,to,params,modes,minimum,loading,signal,report,{...options,exactPairs:true,branches});
  }

  // Pour les grands groupes, utiliser le moteur pour repérer les gares du trajet ferroviaire.
  const endpoint = station => station.groups
    ? {place:location(station),offsets:routingStops(station.groups)} : stationEndpoint(station);
  const origin = endpoint(from);
  const destination = endpoint(to);
  const accepts = (choice,station) => choice.groups ? cityContainsStation(choice,station) : sameStation(choice,station);
  const grouped = {...options,branches:[{from,to,fromPlace:origin.place,toPlace:destination.place,
    offsets:{fromOffsets:origin.offsets,toOffsets:destination.offsets}}],
    checkEndpoints:(departure,arrival) => accepts(from,departure) && accepts(to,arrival)};
  if (options?.groupedOnly || params.noCompulsoryReservation) {
    return searchRoutes(from,to,params,modes,minimum,loading,signal,report,grouped);
  }
  const samePair = (branch,origin,destination) => sameStation(branch.from,origin) && sameStation(branch.to,destination);
  const priority = directStationPairs(from,to,modes[0]).map(pair =>
    branches.find(branch => samePair(branch,pair.from,pair.to))).filter(Boolean);
  const ranked = [...new Set([...priority,...branches])];
  const hints = new Set();
  const addHint = (origin,destination) => {
    const match = branches.find(branch => samePair(branch,origin,destination));
    if (match) hints.add(match);
  };
  const trySearch = async (activeModes,settings) => {
    try {
      return await searchRoutes(from,to,params,activeModes,minimum,loading,signal,report,settings);
    } catch (error) {
      return {results:activeModes.map(() => []),errors:[{label:activeModes[0].label,error}],failed:error};
    }
  };
  const exact = ready => trySearch([modes[0]],{...options,exactPairs:true,branches:ready});
  const first = groupedFirst ? null : exact(ranked.slice(0,routeBatchSize));
  const guide = await trySearch(groupedFirst ? [modes[0]] : modes,{...grouped,onStationPair:addHint});
  if (signal.aborted) return null;

  const useful = guide.results[0].length > 0;
  const tried = first ? ranked.slice(0,routeBatchSize) : [];
  let candidates = [...hints];
  if (!useful) candidates = [...new Set([...candidates,...ranked])];
  if (groupedFirst && useful && branches.length <= limit) {
    // Tester une autre gare avec un terminus observé, avant de répéter une paire déjà desservie.
    const seen = guide.results[0];
    const unexplored = ranked.find(pair => !seen.some(legs => samePair(pair,legs[0].from,legs.at(-1).to)) &&
      seen.some(legs => sameStation(pair.from,legs[0].from) || sameStation(pair.to,legs.at(-1).to)));
    if (unexplored) candidates.unshift(unexplored);
  }
  if (groupedFirst && branches.length === 1) candidates = [];
  const count = groupedFirst && useful ? 1 : limit - tried.length;
  const followup = candidates.filter(pair => !tried.includes(pair)).slice(0,count);
  // Conserver une recherche dédiée aux grandes lignes classiques si le groupe ne fournit que des TER ou des TGV.
  const represented = new Set(guide.results[0].map(legs =>
    legs.some(isHighSpeedInSearch) ? searchModes.all :
    legs.every(leg => regionalModes.includes(serviceRailMode(leg))) ? searchModes.regional : searchModes.classic));
  const remainingModes = groupedFirst ? modes.slice(1).filter(mode => !represented.has(mode)) : [];
  const [initial,extra,other] = await Promise.all([first,followup.length ? exact(followup) : null,
    remainingModes.length ? trySearch(remainingModes,grouped) : null]);
  if (signal.aborted) return null;
  const responses = [guide,initial,extra,other].filter(Boolean);
  const regionalIndex = modes.indexOf(searchModes.regional);
  let regional;
  if (groupedFirst && branches.length > 1 && branches.length <= limit && followup.length &&
      regionalIndex !== -1 && !responses.some(response => response.results.flat()
        .some(legs => railOnly({legs},regionalModes)))) {
    // Le groupe peut converger sur une gare TGV et manquer le départ régional de l’autre gare.
    regional = await trySearch([searchModes.regional],{...options,exactPairs:true,branches:followup.slice(0,1)});
    if (signal.aborted) return null;
    responses.push(regional);
  }
  if (responses.every(response => response.failed)) throw guide.failed;
  return {
    results:modes.map((mode,index) => [
      ...(guide.results[index] || []),...(initial?.results[index] || []),...(extra?.results[index] || []),
      ...(other?.results[remainingModes.indexOf(mode)] || []),
      ...(index === regionalIndex ? regional?.results[0] || [] : [])
    ]),
    errors:responses.flatMap(response => response.errors)
  };
}

async function findAlternatives(scope,criteria,{departure,arrival,direct,viaQuery,places:cityLookup},signal) {
  const {prefix,section,suffix} = scope;
  const first = section[0];
  const {from} = first;
  const {to} = section.at(-1);
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  const viaName = criteria.viaName && normalizedName(criteria.viaName);
  const stationOptions = criteria.stationOptions;
  const chosenVia = stationOptions?.candidates?.[2]?.[stationOptions.selected?.[2] ?? 0];
  const matchesVia = place => chosenVia?.groups ? cityContainsStation(chosenVia,place) :
    Boolean(viaName) && normalizedName(place.name || '') === viaName;
  const minimumAt = station => matchesVia(station) && criteria.viaStay > 0 ? Math.max(minimum,criteria.viaStay) : minimum;
  const nextMorning = leg => leg.overnightVia && criteria.viaNextDeparture
    ? Date.parse(stationDate(localDateTime(new Date(leg.startTime),leg.from.tz).day,criteria.viaNextDeparture,leg.from.tz))
    : -Infinity;
  const before = prefix.at(-1);
  const ready = before ? Math.max(nextMorning(first),
    Date.parse(before.endTime) + minimumAt(before.to) * 60000) : -Infinity;
  const day = localDateTime(new Date(first.startTime),from.tz).day;
  const arrivalOnly = Boolean(arrival && !departure);
  const earliest = arrivalOnly ? Date.parse(stationDate(day,'00:00',from.tz)) : Date.parse(first.startTime);
  const time = departure ? Date.parse(stationDate(day,departure,from.tz)) : Math.max(earliest,ready);
  const arrivalDay = localDateTime(new Date(section.at(-1).endTime),to.tz).day;
  const arrivalTime = arrival ? Date.parse(stationDate(arrivalDay,arrival,to.tz)) : null;
  if (time < ready) {
    throw new Error('Départ possible à partir de ' + journeyClock(ready,from,criteria.day) + ' pour laisser le temps de changer de train.');
  }
  const modes = [searchModes.all,searchModes.classic];
  const containsVia = legs => servesVia(legs,matchesVia);
  const viaOutside = containsVia(prefix) || containsVia(suffix);
  const keepVia = viaName && (!viaQuery || viaOutside);
  const via = keepVia && [...prefix,...section,...suffix].flatMap(stopsOnLeg)
    .find(place => place.stopId && matchesVia(place));
  if (keepVia && !via) return [];
  if (viaQuery && active && !active.signal.aborted) {
    active.abort();
    active = null;
    extraStatus.hidden = true;
  }
  const [[cityFrom,cityTo],[changeVia]] = await Promise.all([
    cityLookup || alternativePlaces(scope,criteria,signal),viaStations(viaQuery,signal)
  ]);
  if (signal.aborted) return [];
  if (viaQuery && !changeVia) throw new Error('Gare de correspondance introuvable. Préciser le nom de la gare.');
  const isChangeAtVia = (leg,before) => !leg.interlineWithPreviousLeg && leg.tripId !== before.tripId &&
    sameStation(before.to,changeVia) && sameStation(leg.from,changeVia);
  const hasViaStay = legs => via && containsVia(legs) && (!criteria.viaStay || legs.slice(1).some((leg, index) =>
    matchesVia(legs[index].to) && (criteria.viaStay === 'nuit' ? overnightTransfer(legs[index],leg) :
      span(legs[index].endTime,leg.startTime) >= criteria.viaStay)));
  const searchSection = (origin,destination,earliest,directOnly,requiredVia,exact = '',changeStation) => {
    const params = {radius:350,language:'fr',time:new Date(earliest).toISOString(),detailedLegs:false};
    if (directOnly) params.maxTransfers = 0;
    if (changeStation) {
      params.via = changeStation.stopId || changeStation.id;
      params.viaMinimumStay = Math.max(1,minimum);
      params.minTransferTime = minimum;
      params.searchWindow = 4 * 3600;
      params.numItineraries = 1;
    }
    if (exact) Object.assign(params,{searchWindow:60,numItineraries:1,minTransferTime:minimum,arriveBy:exact === 'arrival'});
    const viaOptions = requiredVia && (chosenVia?.groups ? chosenVia : via);
    return searchViaOptions(viaOptions,signal,stop => {
      if (stop && criteria.viaStay === 'nuit') {
        return searchOvernight(origin,destination,stop,criteria.day,criteria.viaNextDeparture,params,modes,minimum,signal,() => {});
      }
      return searchRoutes(origin,destination,queryAtVia(params,stop,criteria.viaStay),changeStation ? [searchModes.all] : modes,
        minimum,'',signal,() => {}, {stationDeparture:Boolean(exact),stationArrival:exact === 'arrival',viaStation:stop});
    });
  };
  const requiredVia = via && !viaOutside;
  const candidates = new Map();
  const exactTime = Boolean(departure || arrival);
  const original = journeyKey(section);
  const matchesPlace = (place,station,city) => sameStation(place,station) || city.groups?.some(group => sameStation(group,place));
  function collect(response,cityFrom,cityTo) {
    for (const legs of response?.results.flat() || []) {
      const next = legs[0], last = legs.at(-1);
      const departureTime = Date.parse(next.startTime);
      if (!matchesPlace(next.from,from,cityFrom) || !matchesPlace(last.to,to,cityTo) || departureTime < time ||
          (departure && Math.floor(departureTime / 60000) !== time / 60000) ||
          (arrival && Math.floor(Date.parse(last.endTime) / 60000) !== arrivalTime / 60000)) continue;
      if (changeVia && (localDateTime(new Date(departureTime),next.from.tz).day !== day ||
          !legs.slice(1).some((leg,index) => isChangeAtVia(leg,legs[index])))) continue;
      const key = journeyKey(legs);
      if (key !== original && (exactTime || matchesNightPreference(legs,{viaStay:criteria.viaStay}))) candidates.set(key,legs);
    }
  }
  const broader = cityFrom !== from || cityTo !== to;
  async function collectSearches(exact, when) {
    const requests = [searchSection(from,to,when,direct,requiredVia,exact,changeVia)];
    if (broader) requests.push(searchSection(cityFrom,cityTo,when,direct,requiredVia,exact,changeVia));
    const results = await Promise.allSettled(requests);
    if (signal.aborted) return;
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    for (const result of results) if (result.status === 'fulfilled') collect(result.value,cityFrom,cityTo);
  }
  const overnight = requiredVia && criteria.viaStay === 'nuit';
  if (!arrivalOnly || overnight) await collectSearches(departure ? 'departure' : '',time);
  if (!candidates.size && arrival && !signal.aborted && !overnight) {
    const latest = arrivalTime + 59999;
    if (latest >= time) await collectSearches('arrival',latest);
  }
  const ranked = [...candidates.values()].sort((a,b) => Date.parse(a[0].startTime) - Date.parse(b[0].startTime) ||
    Date.parse(a.at(-1).endTime) - Date.parse(b.at(-1).endTime)).slice(0,3);
  const continuations = new Map();
  const transfers = new Map();
  function verifyTransfer(previous, following) {
    const earliest = Date.parse(previous.endTime);
    const latest = Date.parse(following.startTime) - minimum * 60000;
    const start = following.overnightVia ? Math.max(earliest,latest - 2 * 3600000) : earliest;
    const key = JSON.stringify([location(previous.to),location(following.from),start,latest]);
    if (!transfers.has(key)) transfers.set(key,stationTransfer(previous.to,following.from,start,latest,signal).catch(error => {
      if (!signal.aborted) console.warn('Changement de gare non calculé',error);
      return null;
    }));
    return transfers.get(key);
  }
  const originalAfter = suffix[0] && {...suffix[0],interlineWithPreviousLeg:false};
  const alternatives = await Promise.all(ranked.map(async legs => {
    const next = {...legs[0],interlineWithPreviousLeg:false,overnightVia:first.overnightVia,
      transferSeconds:first.transferSeconds,stationTransferSeconds:first.stationTransferSeconds};
    if (before && !sameStation(first.from,next.from)) {
      const seconds = sameStation(before.to,next.from) ? 0 : await verifyTransfer(before,next);
      if (seconds === null) return null;
      next.transferSeconds = seconds;
      next.stationTransferSeconds = seconds;
    }
    const last = legs.at(-1);
    const start = [...prefix,next,...legs.slice(1)];
    let keepsSuffix = true;
    let after = originalAfter ? [originalAfter,...suffix.slice(1)] : [];
    let canKeepSuffix = !originalAfter || meetsTransferMinimum([last,originalAfter],minimumAt(last.to));
    if (originalAfter && !sameStation(last.to,to)) {
      const seconds = sameStation(last.to,originalAfter.from) ? 0 : await verifyTransfer(last,originalAfter);
      canKeepSuffix = seconds !== null && meetsTransferMinimum([last,{...originalAfter,transferSeconds:seconds}],minimumAt(last.to));
      if (canKeepSuffix) after[0] = {...originalAfter,transferSeconds:seconds,stationTransferSeconds:seconds};
    }
    if (!canKeepSuffix) {
      const destination = suffix.at(-1).to;
      const earliest = Math.max(Date.parse(last.endTime) + minimumAt(last.to) * 60000,nextMorning(originalAfter));
      const needsVia = via && !hasViaStay(start) && !matchesVia(last.to);
      const key = JSON.stringify([location(last.to),earliest,Boolean(needsVia)]);
      if (!continuations.has(key)) {
        continuations.set(key,searchSection(last.to,destination,earliest,false,needsVia).catch(error => {
          if (!signal.aborted) console.warn('Suite du voyage indisponible',error);
          return null;
        }));
      }
      const onward = await continuations.get(key);
      after = onward?.results.flat().filter(route => sameStation(route[0].from,last.to) &&
        sameStation(route.at(-1).to,destination)).sort((a,b) => Date.parse(a.at(-1).endTime) - Date.parse(b.at(-1).endTime))[0];
      if (!after) {
        if (!exactTime || !meetsTransferMinimum(start,minimum)) return null;
        const journey = describeJourney(start,criteria.day);
        journey.pending = {to:destination,ready:new Date(earliest).toISOString(),overnight:originalAfter.overnightVia,
          via:needsVia ? via : null};
        journey.key += '|suite:' + JSON.stringify([destination.stopId || destination.name,journey.pending.ready,journey.pending.via?.name]);
        if (changeVia) journey.alternativeVia = changeVia.name;
        return {journey,first:next,last,afterIndex:start.length,keepsSuffix:false};
      }
      after = [{...after[0],interlineWithPreviousLeg:false,overnightVia:originalAfter.overnightVia},...after.slice(1)];
      keepsSuffix = false;
    }
    const joined = [...start,...after];
    if (!meetsTransferMinimum(joined,minimum) || (via && !hasViaStay(joined))) return null;
    if (!exactTime && !matchesNightPreference(joined,{viaStay:criteria.viaStay})) return null;
    const journey = describeJourney(joined,criteria.day);
    if (changeVia) journey.alternativeVia = changeVia.name;
    return {journey, first:next, last, afterIndex:start.length, keepsSuffix};
  }));
  const complete = alternatives.filter(Boolean);
  if (!complete.length && !signal.aborted) {
    const directTicket = changesIn(section) === 0;
    const matchesCurrent = (departure || arrival) && !changeVia && (!direct || directTicket) &&
      (!departure || Math.floor(Date.parse(first.startTime) / 60000) === time / 60000) &&
      (!arrival || Math.floor(Date.parse(section.at(-1).endTime) / 60000) === arrivalTime / 60000);
    if (matchesCurrent) {
      const kind = directTicket ? 'Train de ' : 'Trajet de ';
      const hour = localDateTime(new Date(first.startTime),from.tz).time;
      throw new Error(kind + hour + ' déjà sélectionné.');
    }
    if (ranked.length) {
      throw new Error('Horaire trouvé pour ce billet. Aucun enchaînement compatible avec le trajet complet.');
    }
  }
  return complete;
}

// Un horaire saisi est une donnée du voyageur. Aucune résolution réseau n'est nécessaire pour l'enregistrer.
function makeManualOption(scope,criteria,from,to,departure,arrival,viaQuery) {
  const {prefix,section,suffix} = scope;
  const first = section[0], previous = prefix.at(-1);
  const day = localDateTime(new Date(first.startTime),from.tz || first.from.tz).day;
  const startTime = stationDate(day,departure,from.tz || first.from.tz);
  let arrivalDay = localDateTime(new Date(section.at(-1).endTime),to.tz || section.at(-1).to.tz).day;
  let endTime = stationDate(arrivalDay,arrival,to.tz || section.at(-1).to.tz);
  if (endTime < startTime) {
    arrivalDay = new Date(Date.parse(arrivalDay) + 86400000).toISOString().slice(0,10);
    endTime = stationDate(arrivalDay,arrival,to.tz || section.at(-1).to.tz);
  }
  if (endTime === startTime) throw new Error('Saisir deux horaires distincts.');
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  const via = criteria.stationOptions?.candidates?.[2]?.[criteria.stationOptions.selected?.[2] ?? 0];
  const atVia = place => via && (sameStation(via,place) || cityContainsStation(via,place) || cityContainsStation(place,via));
  const minimumAt = place => atVia(place) && criteria.viaStay > 0 ? Math.max(minimum,criteria.viaStay) : minimum;
  const nextDeparture = (previous,following) => {
    let ready = Date.parse(previous.endTime) + minimumAt(previous.to) * 60000;
    if (following.overnightVia && criteria.viaNextDeparture) {
      const day = localDateTime(new Date(previous.endTime),previous.to.tz).day;
      const tomorrow = new Date(Date.parse(day) + 86400000).toISOString().slice(0,10);
      ready = Math.max(ready,Date.parse(stationDate(tomorrow,criteria.viaNextDeparture,following.from.tz)));
    }
    return ready;
  };
  if (previous && Date.parse(startTime) < nextDeparture(previous,first))
    throw new Error('Le départ saisi ne laisse pas le temps de changer après le billet précédent.');
  if (via && servesVia(section,atVia) && ![from,to].some(atVia) && !servesVia([...prefix,...suffix],atVia) &&
      normalizedName(viaQuery) !== normalizedName(criteria.queries[2] || '') && normalizedName(viaQuery) !== normalizedName(via.name))
    throw new Error('Préciser l’étape du trajet dans le champ Via.');
  const tripId = 'manual:' + JSON.stringify([from.name,to.name,startTime,endTime,viaQuery]);
  const endpoint = place => {
    const {departure,arrival,scheduledDeparture,scheduledArrival,...location} = place;
    return location;
  };
  const leg = {manual:true,manualVia:viaQuery,tripId,displayName:'Horaire saisi',from:endpoint(from),to:endpoint(to),startTime,endTime,
    intermediateStops:[],overnightVia:first.overnightVia,transferSeconds:first.transferSeconds,
    stationTransferSeconds:first.stationTransferSeconds};
  const start = [...prefix,leg];
  if (!meetsTransferMinimum(start,minimum)) throw new Error('Correspondance trop courte avant l’horaire saisi.');
  let after = suffix;
  let pending;
  if (suffix.length) {
    const following = {...suffix[0],interlineWithPreviousLeg:false};
    after = [following,...suffix.slice(1)];
    const ready = nextDeparture(leg,following);
    if (Date.parse(following.startTime) < ready || !meetsTransferMinimum([leg,following],minimumAt(to)) ||
        (to.groups && !sameStation(to,following.from))) {
      pending = {to:suffix.at(-1).to,ready:new Date(ready).toISOString(),overnight:following.overnightVia,
        via:via && servesVia(suffix,atVia) && !servesVia(start,atVia) && !atVia(to) ? via : null};
      after = [];
    }
  }
  const journey = describeJourney([...start,...after],criteria.day);
  journey.pending = pending;
  if (pending) journey.key += '|suite:' + JSON.stringify([pending.to.stopId || pending.to.name,pending.ready,pending.via?.name]);
  if (viaQuery) journey.alternativeVia = viaQuery;
  return {journey,afterIndex:start.length,keepsSuffix:after.length > 0};
}

async function findManualContinuation(item,criteria,signal) {
  const {to,ready,overnight,via} = item.pending;
  const previous = item.legs.at(-1), from = previous.to;
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  const params = {time:ready,radius:350,language:'fr',detailedLegs:false,minTransferTime:minimum};
  const modes = [searchModes.all];
  const response = await searchViaOptions(via,signal,stop => {
    if (stop && criteria.viaStay === 'nuit') return searchOvernight(from,to,stop,localDateTime(new Date(ready),from.tz).day,
      criteria.viaNextDeparture,params,modes,minimum,signal,() => {});
    return searchStationRoutes(from,to,queryAtVia(params,stop,criteria.viaStay),modes,minimum,'',signal,() => {},
      {groupedFirst:true,viaStation:stop,cityTransfers:true});
  });
  const candidates = [];
  for (const legs of response?.results.flat() || []) {
    if (Date.parse(legs[0].startTime) < Date.parse(ready) || !sameStation(legs.at(-1).to,to) ||
        !(sameStation(legs[0].from,from) || cityContainsStation(from,legs[0].from))) continue;
    const joined = [...item.legs,{...legs[0],interlineWithPreviousLeg:false,overnightVia:overnight},...legs.slice(1)];
    if (meetsTransferMinimum(joined,minimum) && matchesNightPreference(legs,{viaStay:criteria.viaStay}))
      candidates.push(joined);
  }
  candidates.sort((a,b) => Date.parse(a.at(-1).endTime) - Date.parse(b.at(-1).endTime));
  return candidates.length ? describeJourney(candidates[0],criteria.day) : null;
}

function sameScheduledTrain(first,second) {
  if (first.tripId === second.tripId) return true;
  // Un nouveau flux horaire peut attribuer un identifiant différent au même train.
  const origin = first.tripFrom, destination = first.tripTo;
  return Boolean(first.tripShortName && first.tripShortName === second.tripShortName &&
    first.routeId && first.routeId === second.routeId && origin?.scheduledDeparture && destination?.scheduledArrival &&
    origin.scheduledDeparture === second.tripFrom?.scheduledDeparture &&
    destination.scheduledArrival === second.tripTo?.scheduledArrival &&
    sameStation(origin,second.tripFrom) && sameStation(destination,second.tripTo));
}

async function findConnectionsFromCut(prefix,to,criteria,signal,departureTime) {
  const before = prefix.at(-1), from = before.to;
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  const day = localDateTime(new Date(before.endTime),from.tz).day;
  const options = criteria.stationOptions;
  const via = options?.candidates?.[2]?.[options.selected?.[2] ?? 0];
  const stay = criteria.viaStay;
  const atVia = stop => sameStation(stop,via) || cityContainsStation(via,stop);
  const hasVia = via && (stay ? prefix.slice(1).some((leg,index) => {
    const previous = prefix[index];
    return atVia(previous.to) && atVia(leg.from) && (stay === 'nuit'
      ? overnightTransfer(previous,leg) : span(previous.endTime,leg.startTime) >= stay);
  }) : servesVia(prefix,atVia));
  const viaHere = via && !hasVia && atVia(from);
  const viaAhead = via && !hasVia && !viaHere ? via : null;
  const stayHere = viaHere && stay === 'nuit';
  const earliest = Date.parse(before.endTime) + Math.max(minimum,viaHere ? Number(stay) || 0 : 0) * 60000;
  const followingDay = new Date(Date.parse(day) + 86400000).toISOString().slice(0,10);
  const ready = Math.max(earliest,
    stayHere ? Date.parse(stationDate(followingDay,criteria.viaNextDeparture,from.tz)) : earliest,
    departureTime ? Date.parse(stationDate(stayHere ? followingDay : day,departureTime,from.tz)) : earliest);
  const modes = [searchModes.all];
  async function search(start) {
    const params = {time:new Date(start).toISOString(),radius:350,language:'fr',detailedLegs:false,
      minTransferTime:minimum,searchWindow:4 * 3600,numItineraries:5};
    const response = await searchViaOptions(viaAhead,signal,stop => stop && stay === 'nuit'
      ? searchOvernight(from,to,stop,day,criteria.viaNextDeparture,params,modes,minimum,signal,() => {})
      : searchRoutes(from,to,queryAtVia(params,stop,stay),modes,minimum,'',signal,() => {},{exactPairs:true,viaStation:stop}));
    if (!response || signal.aborted) return [];
    const journeys = new Map();
    for (const [first,...rest] of response.results.flat()) {
      if (!sameStation(first.from,from) || !sameStation((rest.at(-1) || first).to,to) ||
          Date.parse(first.startTime) < start || sameScheduledTrain(before,first) ||
          first.from.pickupType === 'NOT_ALLOWED' || first.from.cancelled) continue;
      const joined = [...prefix,{...first,interlineWithPreviousLeg:false,overnightVia:stayHere || first.overnightVia},...rest];
      if (!meetsTransferMinimum(joined,minimum) || !matchesNightPreference(joined,criteria)) continue;
      const journey = describeJourney(joined,criteria.day);
      journeys.set(journey.key,journey);
    }
    if (!journeys.size && response.errors.length) throw response.errors[0].error;
    return [...journeys.values()].sort((a,b) => Date.parse(a.legs.at(-1).endTime) - Date.parse(b.legs.at(-1).endTime) ||
      changesIn(a.legs) - changesIn(b.legs)).slice(0,3);
  }
  const journeys = await search(ready);
  const afterOriginal = Date.parse(from.departure) + 1000;
  if (journeys.length || signal.aborted || !(afterOriginal > ready)) return journeys;
  return search(afterOriginal);
}

async function findSameDay(legs,index,criteria,signal) {
  const prefix = legs.slice(0,index + 1);
  const before = prefix.at(-1);
  const from = before.to;
  const to = legs.at(-1).to;
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  const time = new Date(Date.parse(before.endTime) + minimum * 60000).toISOString();
  const day = localDateTime(new Date(before.endTime),from.tz).day;
  if (localDateTime(new Date(time),from.tz).day !== day) return null;
  const mode = criteria.mode;
  const modes = mode === 'all' ? [searchModes.classic,searchModes.all] : [searchModes[mode]];
  const response = await searchRoutes(from,to,{time,radius:350,language:'fr',detailedLegs:false,
    minTransferTime:minimum},modes,minimum,'',signal,() => {},{stationDeparture:true});
  const best = response?.results.flat().filter(section => {
    const first = section[0], last = section.at(-1);
    return sameStation(first.from,from) && sameStation(last.to,to) &&
      localDateTime(new Date(first.startTime),from.tz).day === day &&
      localDateTime(new Date(last.endTime),to.tz).day === day;
  }).sort((a,b) => Date.parse(a.at(-1).endTime) - Date.parse(b.at(-1).endTime) || changesIn(a) - changesIn(b))[0];
  if (!best) return null;
  const [first,...rest] = best;
  return describeJourney([...prefix,{...first,interlineWithPreviousLeg:false},...rest],criteria.day);
}

function alternativeSearches(routes,acceptConnection = (before,after) =>
  before.mode === 'REGIONAL_RAIL' && after.mode === 'REGIONAL_RAIL') {
  const targets = [];
  const minutes = legs => span(legs[0].startTime,legs.at(-1).endTime);
  for (const legs of [...routes].sort((a,b) => minutes(a) - minutes(b))) {
    const index = legs.findIndex((leg,i) => {
      const next = legs[i + 1];
      return next && !next.interlineWithPreviousLeg && leg.to.stopId &&
        sameStation(leg.to,next.from) && acceptConnection(leg,next);
    });
    if (index < 0) continue;
    const via = legs[index].to;
    if (targets.some(target => sameStation(target.via,via))) continue;
    targets.push({from:legs[0].from, to:legs.at(-1).to, via});
    if (targets.length === additionalRoutesPerMode) break;
  }
  return targets;
}

// Un départ réellement observé guide le complément, sans énumérer les paires de gares.
async function searchCityTransfers(from,to,mode,params,minimum,viaStation,signal,requestControl,onResult) {
  const label = 'Recherche de changements de gare…';
  const window = 12 * 3600;
  const options = {requestControl,viaStation,cityTransfers:true,onResult:routes => onResult(routes,false),
    stationDeparture:true,stationArrival:true,checkEndpoints:(a,b) =>
      (from.groups ? cityContainsStation(from,a) : sameStation(from,a)) &&
      (to.groups ? cityContainsStation(to,b) : sameStation(to,b))};
  const response = await searchRoutes(from,to,{...params,searchWindow:window,numItineraries:6,minTransferTime:minimum},
    [mode],minimum,label,signal,() => {},options);
  if (!response || viaStation || signal.aborted || requestControl?.stopError) return;

  // Tester une continuation directe par ville repérée, dans le budget des compléments.
  const cities = new Set();
  for (const legs of response.results[0]) {
    const index = legs.findIndex(leg => leg.stationReadyTime);
    if (index <= 0) continue;
    const before = legs[index - 1], after = legs[index], destination = legs.at(-1).to;
    const city = comparison.stationCity(before.to);
    if (cities.has(city)) continue;
    const origin = after.tripFrom;
    const earlierStation = origin?.stopId && origin.departure && !origin.cancelled &&
      origin.pickupType !== 'NOT_ALLOWED' && !sameStation(origin,after.from) &&
      !sameStation(origin,before.to) && sameTransferCity(before.to,origin) &&
      Date.parse(origin.departure) > Date.parse(before.endTime) + minimum * 60000;
    if (!earlierStation && index === legs.length - 1) continue;
    cities.add(city);
    const start = Date.parse(before.endTime);
    const station = earlierStation ? origin : after.from;
    const seconds = earlierStation
      ? await stationTransfer(before.to,station,start,Date.parse(origin.departure),signal,requestControl)
      : after.stationTransferSeconds;
    if (signal.aborted || requestControl?.stopError) return;
    if (seconds !== null) {
      const ready = earlierStation ? start + seconds * 1000 : Date.parse(after.stationReadyTime);
      const time = new Date(Math.max(ready,start + minimum * 60000)).toISOString();
      const matches = await searchRoutes(station,destination,{...params,time,maxTransfers:0,searchWindow:window,numItineraries:1},
        [mode],minimum,label,signal,() => {},{stationDeparture:true,stationArrival:true,requestControl});
      for (const tail of matches?.results[0] || []) {
        if (earlierStation && tail[0]?.tripId !== after.tripId) continue;
        if (tail.length !== 1 || !sameStation(tail[0].from,station) || !sameStation(tail[0].to,destination)) continue;
        onResult([[...legs.slice(0,index),{...tail[0],stationTransferSeconds:seconds,stationReadyTime:new Date(ready).toISOString()}]],true);
      }
    }
    if (cities.size >= additionalRoutesPerMode || signal.aborted || requestControl?.stopError) break;
  }
}

function interchangeOnDirect(routes) {
  const regionalStops = new Set();
  for (const legs of routes) {
    for (const leg of legs) {
      if (leg.mode !== 'REGIONAL_RAIL') continue;
      for (const stop of [leg.from,...(leg.intermediateStops || [])]) {
        if (stop.stopId && !stop.cancelled && stop.pickupType !== 'NOT_ALLOWED') regionalStops.add(stop.stopId);
      }
    }
  }
  for (const legs of routes) {
    if (legs.length !== 1 || !isHighSpeedInSearch(legs[0])) continue;
    const [leg] = legs;
    const via = leg.intermediateStops?.find(stop => !stop.cancelled && stop.dropoffType !== 'NOT_ALLOWED' && regionalStops.has(stop.stopId));
    if (via) return {from:leg.from,to:leg.to,via};
  }
  return null;
}

async function searchConnectionAlternative(routes,selected,params,minimum,signal,report,requestControl) {
  const mode = selected === searchModes.regional ? selected : searchModes.classic;
  const usefulChange = (before,after) => !overnightTransfer(before,after);
  const conventional = routes.filter(legs => railOnly({legs},mode.modes));
  const junction = alternativeSearches(conventional,usefulChange)[0] || alternativeSearches(routes,usefulChange)[0];
  const target = junction || interchangeOnDirect(routes);
  if (!target) return null;
  const {from,to,via} = target;
  const label = 'Recherche de correspondances via ' + stationName(via) + '…';
  report(label);
  const response = await searchRoutes(from,to,queryAtVia(params,via,Math.max(1,minimum)),[junction ? mode : selected],minimum,label,signal,report,
    {exactPairs:true,viaStation:via,requestControl});
  if (!response) return null;
  const results = response.results[0].filter(legs => legs.slice(1).some((next,index) =>
    !next.interlineWithPreviousLeg && sameStation(legs[index].to,via) && sameStation(next.from,via)));
  return {results,errors:response.errors};
}

async function addAlternativeRoutes(results,from,to,params,modes,minimumTransfer,signal,report,tried,publish,requestControl,classicViaRequests) {
  const targets = results.flatMap((routes,index) => alternativeSearches(routes)
    .filter(target => !tried[index].some(via => sameStation(target.via,via)))
    .slice(0,additionalRoutesPerMode - tried[index].length)
    .map(target => ({...target,index})));
  if (!targets.length) return;
  const loading = 'Recherche de correspondances régionales…';
  report(loading);
  for (let start = 0; start < targets.length && !requestControl?.stopError; start += routeBatchSize) {
    const batch = targets.slice(start,start + routeBatchSize);
    const responses = await Promise.allSettled(batch.map(async target => {
      const mode = modes[target.index];
      // Même requête de base, aux mêmes coordonnées et avec le même arrêt via.
      const key = JSON.stringify([location(target.from),location(target.to),target.via.stopId]);
      const classic = classicViaRequests.get(key);
      if (mode === searchModes.regional && classic) {
        // Une autre desserte ou une correspondance de jour mérite son propre calcul.
        const repeatedNightHints = results[target.index].every(legs =>
          classic.hints.has(journeyKey(legs)) && legs.slice(1).some((after,i) =>
            sameStation(legs[i].to,target.via) && sameStation(after.from,target.via) && overnightTransfer(legs[i],after)));
        if (repeatedNightHints) {
          const broader = await classic.response;
          if (signal.aborted || requestControl?.stopError) return null;
          const routes = broader?.results[0];
          if (routes?.length && !broader.errors.length && routes.every(legs =>
            legs.slice(1).some((after,i) => overnightTransfer(legs[i],after)))) return null;
        }
      }
      const request = searchRoutes(target.from,target.to,{...params,via:target.via.stopId},[mode],
        minimumTransfer,loading,signal,report,{requestControl});
      if (mode === searchModes.classic) classicViaRequests.set(key,{
        hints:new Set(results[target.index].map(journeyKey)),
        response:request.catch(() => null)
      });
      return request;
    }));
    if (signal.aborted) return;
    for (const [index,response] of responses.entries()) {
      const target = batch[index];
      const mode = modes[target.index];
      if (response.status === 'fulfilled' && !response.value) continue;
      tried[target.index].push(target.via);
      if (response.status === 'rejected') {
        publish([], [{label:mode.label,error:response.reason}]);
        continue;
      }
      const alternatives = response.value.results[0].filter(legs =>
        !transferInsideCity(legs,from,to) && !legs.slice(1).some(leg => sameStation(legs[0].from,leg.from)));
      publish([alternatives],response.value.errors);
    }
  }
}

function joinViaLegs(first, second, maxTransfers, minimumTransfer, overnight = false) {
  const arrivals = [...first].sort((a,b) => Date.parse(b.at(-1).endTime) - Date.parse(a.at(-1).endTime));
  const departures = [...second].sort((a,b) => Date.parse(a[0].startTime) - Date.parse(b[0].startTime));
  const fits = (before,after) => {
    const incoming = before.at(-1), outgoing = after[0];
    return sameStation(incoming.to,outgoing.from) && (overnight || !sameScheduledTrain(incoming,outgoing)) &&
      (maxTransfers === undefined || changesIn(before) + changesIn(after) + 1 <= maxTransfers) &&
      Date.parse(outgoing.startTime) - Date.parse(incoming.endTime) >= minimumTransfer * 60000;
  };
  const pairs = [];
  for (const before of arrivals) {
    const after = departures.find(option => fits(before,option));
    if (after) pairs.push([before,after]);
  }
  for (const after of departures) {
    if (pairs.some(pair => pair[1] === after)) continue;
    const before = arrivals.find(option => fits(option,after));
    if (before) pairs.push([before,after]);
  }
  return pairs.map(([before,[departure,...rest]]) =>
    [...before,{...departure,interlineWithPreviousLeg:false,overnightVia:overnight},...rest]);
}

async function searchViaLegs(from,to,via,params,mode,minimum,stay,signal,report,requestControl,onResult) {
  const query = {...params,minTransferTime:minimum,searchWindow:12 * 3600,numItineraries:8};
  const options = {groupedOnly:true,requestControl};
  const toVia = 'Recherche jusqu’à ' + via.name + '…';
  report(toVia);
  const first = await searchStationRoutes(from,via,query,[mode],minimum,toVia,signal,report,options);
  if (!first || signal.aborted || requestControl?.stopError) return [];
  const groups = [];
  const connection = Math.max(minimum,stay);
  for (const legs of first.results[0]) {
    const arrival = legs.at(-1);
    if (arrival.to.dropoffType === 'NOT_ALLOWED' || arrival.to.cancelled) continue;
    const time = Date.parse(arrival.endTime) + connection * 60000;
    const group = groups.find(group => sameStation(group.station,arrival.to));
    if (group) {
      group.arrivals.push(legs);
      group.time = Math.min(group.time,time);
    } else {
      const station = (via.groups || [via]).find(station => sameStation(station,arrival.to)) || arrival.to;
      groups.push({station,time,arrivals:[legs]});
    }
  }
  const following = groups.sort((a,b) => a.time - b.time).slice(0,routeBatchSize);
  const outcomes = await Promise.allSettled(following.map(async ({station,time,arrivals}) => {
    const label = 'Recherche au départ de ' + station.name + '…';
    report(label);
    const second = await searchStationRoutes(station,to,{...query,time:new Date(time).toISOString()},[mode],
      minimum,label,signal,report,options);
    if (!second || signal.aborted) return [];
    const departures = second.results[0].filter(([leg]) => leg.from.pickupType !== 'NOT_ALLOWED' && !leg.from.cancelled);
    const joined = joinViaLegs(arrivals,departures,params.maxTransfers,connection);
    const regional = mode === searchModes.regional ? [] : joinViaLegs(arrivals,
      departures.filter(legs => railOnly({legs},regionalModes)),params.maxTransfers,connection);
    onResult(joined,regional);
    return second.errors;
  }));
  return [...first.errors,...outcomes.flatMap(outcome => outcome.status === 'fulfilled' ? outcome.value :
    [{label:'la suite après ' + via.name,error:outcome.reason}])];
}

async function searchOvernight(from,to,via,day,nextDeparture,params,modes,minimumTransfer,signal,report,onResult) {
  const toVia = 'Recherche jusqu’à ' + via.name + '…';
  const fromVia = 'Recherche au départ de ' + via.name + ' le lendemain…';
  const nextDay = new Date(Date.parse(day) + 86400000).toISOString().slice(0,10);
  report(toVia);
  // Chaque famille de trains commence son deuxième tronçon dès que le premier est disponible.
  const searches = await Promise.allSettled(modes.map(async (mode,index) => {
    const first = await searchStationRoutes(from,via,params,[mode],minimumTransfer,toVia,signal,report);
    if (signal.aborted) return null;
    const candidates = first.results[0];
    const zone = via.tz || candidates[0]?.at(-1).to.tz;
    const arrivals = candidates.filter(legs => sameStation(legs.at(-1).to,via) &&
      localDateTime(new Date(legs.at(-1).endTime),zone).day === day);
    if (!arrivals.length) return {routes:[],errors:first.errors};
    const departureTime = stationDate(nextDay,nextDeparture,zone);
    const join = routes => joinViaLegs(arrivals,routes.filter(legs => sameStation(legs[0].from,via) &&
      localDateTime(new Date(legs[0].startTime),zone).day === nextDay),params.maxTransfers,minimumTransfer,true);
    report(fromVia);
    const second = await searchStationRoutes(via,to,{...params,time:departureTime},[mode],minimumTransfer,fromVia,signal,report,{
      onResult(routes) { onResult?.(join(routes),index); }
    });
    return second && {routes:join(second.results[0]),errors:[...first.errors,...second.errors]};
  }));
  if (signal.aborted) return null;
  if (searches.every(result => result.status === 'rejected')) throw searches[0].reason;
  return {
    results:searches.map(result => result.value?.routes || []),
    errors:searches.flatMap((result,index) => result.status === 'rejected'
      ? [{label:modes[index].label,error:result.reason}] : result.value?.errors || [])
  };
}

function railSearchQuery(criteria,from) {
  const requested = Date.parse(stationDate(criteria.day,criteria.time,from.tz));
  const cutoff = Math.max(requested,criteria.earliest ?? -Infinity);
  return {
    radius:350,language:'fr',time:new Date(cutoff).toISOString(),detailedLegs:false
  };
}

function queryAtVia(params,via,stay) {
  if (!via) return params;
  const query = {...params,via:via.stopId || via.id};
  if (stay > 0) query.viaMinimumStay = stay;
  return query;
}

async function searchViaOptions(via,signal,search) {
  if (!via?.groups) return search(via);

  const combined = {results:[],errors:[]};
  const failures = [];
  for (let start = 0; start < via.groups.length; start += routeBatchSize) {
    if (signal.aborted) return null;
    const batch = via.groups.slice(start,start + routeBatchSize);
    const outcomes = await Promise.allSettled(batch.map(stop => search(stop)));
    if (signal.aborted) return null;
    for (const [index,outcome] of outcomes.entries()) {
      if (outcome.status === 'rejected') {
        failures.push(outcome.reason);
        combined.errors.push({label:'l’étape à ' + stationName(batch[index]),error:outcome.reason});
        continue;
      }
      if (!outcome.value) continue;
      combined.results.push(...outcome.value.results);
      combined.errors.push(...outcome.value.errors);
    }
  }
  if (failures.length === via.groups.length) throw failures[0];
  return combined;
}

async function searchDirectTrains([from,to,via],criteria,signal,report,onResult,firstPairControl) {
  const params = railSearchQuery(criteria,from);
  const nextDay = new Date(Date.parse(criteria.day) + 86400000).toISOString().slice(0,10);
  const departureBefore = Date.parse(stationDate(nextDay,'00:00',from.tz));
  const searchWindow = Math.ceil((departureBefore - Date.parse(params.time)) / 1000);
  if (searchWindow <= 0) return false;

  const label = 'Recherche des trains directs…';
  const query = {...params,maxTransfers:0,searchWindow,numItineraries:1};
  const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
  async function search(options) {
    try {
      const response = await searchViaOptions(via,signal,stop =>
        searchRoutes(from,to,queryAtVia(query,stop,criteria.viaStay),[searchModes.all],minimum,label,signal,report,
          {departureBefore,onResult,...options,viaStation:stop}));
      return Boolean(response?.errors.length);
    } catch {
      return true;
    }
  }
  const searches = [];
  const branches = via ? [] : directStationPairs(from,to,searchModes.all);
  if (firstPairControl) {
    if (!branches.length) return false;
    return search({branches:branches.slice(0,1),requestControl:firstPairControl});
  }
  if (branches.length) {
    const priority = search({branches,progressUnit:'paires de gares'});
    searches.push(priority);
    // Laisser les paires les plus prometteuses répondre en premier.
    let wait;
    await Promise.race([priority,new Promise(resolve => { wait = setTimeout(resolve,2500); })]);
    clearTimeout(wait);
    if (signal.aborted) return true;
  }
  searches.push(search(via?.groups ? {} : {exploreByStation:true,stationDeparture:true,stationArrival:true}));
  return (await Promise.all(searches)).some(Boolean);
}

function resetDirectAddition(criteria) {
  directAddition?.abort();
  directAddition = null;
  addDirectsButton.disabled = false;
  directStatus.textContent = '';
  directAction.hidden = !criteria || criteria.viaStay === 'nuit';
}

function showSearchResults(entries,criteria,notice) {
  displayedCriteria = criteria;
  updateSearchNotice();
  status.textContent = '';
  comparison.show(entries,criteria,directField.checked,notice);
  resetDirectAddition(criteria);
}

el('clear-results').addEventListener('click',() => {
  active?.abort();
  active = null;
  resetDirectAddition();
  comparison.clearResults();
  restoreStationsButton.hidden = true;
  displayedCriteria = null;
  journeyPanel.hidden = true;
  extraStatus.hidden = true;
  status.textContent = '';
  updateSearchNotice();
  form.querySelector('[type=submit]').focus();
});

addDirectsButton.addEventListener('click',async () => {
  const criteria = displayedCriteria;
  if (!criteria || directAction.hidden || directAddition) return;
  const controller = new AbortController();
  directAddition = controller;
  const {signal} = controller;
  const deadline = setTimeout(() => controller.abort(),journeySearchTimeout);
  addDirectsButton.disabled = true;
  let added = 0;
  let found = false;
  const report = message => {
    if (!signal.aborted && directAddition === controller) directStatus.textContent = message;
  };
  report('Recherche des trains directs…');
  try {
    const options = criteria.stationOptions;
    const places = options
      ? options.candidates.map((list,index) => list[options.selected[index] ?? 0])
      : (await lookupStationChoices(criteria.queries,signal)).map((list,index) =>
        criteria.stations?.[index] ? list.find(place => stationId(place) === criteria.stations[index]) : list[0]);
    if (signal.aborted) return;
    if (!places[0] || !places[1] || (criteria.queries[2] && !places[2])) {
      report('Impossible de retrouver les gares de cette recherche.');
      return;
    }
    const partial = await searchDirectTrains(places,criteria,signal,report,routes => {
      if (signal.aborted || directAddition !== controller) return;
      const entries = routes.filter(legs => matchesNightPreference(legs,criteria))
        .map(legs => describeJourney(legs,criteria.day));
      if (!entries.length) return;
      found = true;
      const newCount = comparison.addDirects(entries);
      if (!newCount) return;
      added += newCount;
      comparison.remember();
    });
    const count = added + (added === 1 ? ' train direct ajouté' : ' trains directs ajoutés');
    if (added) report(count + (partial ? ' · Résultats partiels' : ''));
    else if (partial) report('Recherche des directs incomplète. Réessayer.');
    else if (found) report('Les directs trouvés figurent déjà dans les résultats.');
    else report('Aucun train direct trouvé pour cette recherche.');
  } catch {
    report('Recherche des directs indisponible. Réessayer.');
  } finally {
    clearTimeout(deadline);
    if (directAddition === controller) {
      if (signal.aborted) {
        const seconds = journeySearchTimeout / 1000;
        directStatus.textContent = 'Recherche des directs arrêtée après ' + seconds + ' secondes' +
          (added ? ' · ' + added + (added === 1 ? ' train direct ajouté' : ' trains directs ajoutés') : '.');
      }
      showRateLimit(directStatus,signal);
      directAddition = null;
      addDirectsButton.disabled = false;
    }
  }
});

async function plan([from,to,via], criteria, signal, onSupplement) {
  const loading = 'Recherche des trains…';
  const supplement = 'Recherche de trajets régionaux et classiques…';
  status.textContent = loading;
  const published = new Set();
  const skipped = new Set();
  const overnight = via && criteria.viaStay === 'nuit';
  const selected = searchModes[criteria.mode];
  let usableResults = false;
  let directFound = false;
  const requestControl = !criteria.sleeperOnly && !overnight
    ? {networkFailures:0,stopError:null,retryUsed:false,report,hasUsableResults:() => usableResults} : null;
  let shown = false;
  let notice = '';
  function report(message) {
    if (signal.aborted) return;
    if (requestControl?.stopError) {
      message = requestControl.stopError.status === 429
        ? 'Transitous limite les requêtes. Réessayer plus tard.'
        : requestControl.stopError.status ? 'Transitous ne répond pas correctement (HTTP ' + requestControl.stopError.status + '). Réessayer.'
        : requestControl.stopError.name === 'TimeoutError' ? 'Transitous n’a pas répondu à temps. Réessayer.'
        : 'La connexion à Transitous échoue. Réessayer.';
    }
    if (shown) {
      extraStatus.textContent = message;
      extraStatus.hidden = false;
    } else {
      status.textContent = message;
    }
  }
  function publish(groups, errors = [], finish = false, keepVisible = false) {
    if (signal.aborted) return;
    for (const {label} of errors) skipped.add(label);
    const entries = [];
    for (const legs of groups.flat()) {
      const key = journeyKey(legs);
      if (published.has(key)) continue;
      const aboard = nightAboard(legs);
      if (!matchesNightPreference(legs,criteria,aboard)) continue;
      if (changesIn(legs) === 0) directFound = true;
      published.add(key);
      entries.push(describeJourney(legs,criteria.day,aboard));
    }
    if (entries.some(item => (!directField.checked || changesIn(item.legs) === 0) &&
        railOnly({legs:item.legs},selected.modes,isHighSpeed))) usableResults = true;
    const nextNotice = skipped.size ? 'Résultats partiels pour ' + [...skipped].join(', ') + '.' : '';
    if (shown) {
      if (entries.length || notice !== nextNotice) comparison.add(entries,nextNotice,keepVisible);
    } else if (entries.length || finish) {
      showSearchResults(entries,criteria,nextNotice);
      shown = true;
    }
    notice = nextNotice;
  }
  try {
    const minimum = criteria.minTransfer ?? defaultMinimumTransfer;
    const params = railSearchQuery(criteria,from);
    const cutoff = Date.parse(params.time);
    async function search(query,modes,label,options) {
      try {
        return await searchViaOptions(via,signal,stop => overnight
          ? searchOvernight(from,to,stop,criteria.day,criteria.viaNextDeparture,query,modes,minimum,signal,report,options?.onResult)
          : searchStationRoutes(from,to,queryAtVia(query,stop,criteria.viaStay),modes,minimum,label,signal,report,
            {...options,viaStation:stop,requestControl,groupedFirst:!criteria.sleeperOnly && !overnight}));
      } catch (error) {
        return {results:[],errors:[{label:label === loading ? 'la recherche initiale' : 'la recherche complémentaire',error}],failed:error};
      }
    }
    function displayDuringSearch(message) {
      return found => {
        publish([found]);
        report(message);
      };
    }
    if (criteria.sleeperOnly && !overnight) {
      const label = 'Recherche des trains couchettes…';
      const nextDay = new Date(Date.parse(criteria.day) + 86400000).toISOString().slice(0,10);
      const midnight = Date.parse(stationDate(nextDay,'00:00',from.tz));
      if (cutoff >= midnight) {
        publish([],[],true);
        return;
      }
      const evening = ['16:00','20:00'].map(time => Date.parse(stationDate(criteria.day,time,from.tz)));
      const points = [cutoff,...evening.filter(time => time > cutoff),midnight];
      const options = {departureBefore:midnight,onResult:displayDuringSearch(label)};
      const routeQuery = (start,end) => ({...params,time:new Date(start).toISOString(),
        searchWindow:Math.ceil((end - start) / 1000),numItineraries:1});
      report(label);
      const searches = points.slice(0,-1).map((time,index) =>
        search(routeQuery(time,points[index + 1]),[selected],label,options));
      if (selected === searchModes.all) {
        searches.push(search(routeQuery(Math.max(cutoff,evening[0]),midnight),[searchModes.classic],label,options));
      }
      if (selected.modes.includes('NIGHT_RAIL')) {
        const sleeperMode = {label:'les trains identifiés comme trains de nuit',modes:['NIGHT_RAIL']};
        searches.push(search(routeQuery(cutoff,midnight),[sleeperMode],label,options));
      }
      const results = await Promise.all(searches);
      if (signal.aborted) return;
      if (results.length && results.every(result => result.failed) && !shown) throw results[0].failed;
      publish(results.flatMap(result => result.results),results.flatMap(result => result.errors),true);
      return;
    }
    const viaLegs = via && !overnight && !directField.checked
      ? searchViaLegs(from,to,via,params,selected,minimum,criteria.viaStay || 0,signal,report,requestControl,
        (found,regional) => {
          // Conserver une suite en régional même si une autre correspondance arrive plus tôt.
          const option = regional.filter(legs => matchesNightPreference(legs,criteria))
            .sort((a,b) => Date.parse(a[0].startTime) - Date.parse(b[0].startTime) ||
              Date.parse(a.at(-1).endTime) - Date.parse(b.at(-1).endTime))[0];
          const key = option && journeyKey(option);
          publish([key ? found.filter(legs => journeyKey(legs) !== key) : found]);
          if (option) publish([[option]],[],false,true);
        }).catch(error => [{label:'l’étape à ' + via.name,error}])
      : null;
    // Le trajet complet conserve les trains qui traversent l’étape sans changement.
    const initialModes = via?.groups && !overnight
      ? [searchModes.all]
      : [selected,...Object.values(searchModes).filter(mode => mode !== selected)];
    let citySearch;
    const startCitySearch = (origin,destination,viaStation) => {
      if (citySearch || directField.checked || overnight || signal.aborted || requestControl?.stopError) return;
      citySearch = searchCityTransfers(origin,destination,selected,queryAtVia(params,viaStation,criteria.viaStay),
        minimum,viaStation,signal,requestControl,(found,targeted) => {
          if (!signal.aborted) publish([found],[],false,targeted);
        }).catch(error => {
          if (!signal.aborted) publish([],[{label:'les changements de gare',error}]);
        });
    };
    const showInitial = displayDuringSearch(overnight
      ? 'Recherche au départ de ' + via.name + ' le lendemain…' : loading);
    const initial = await search(params,initialModes,loading,{onResult:found => {
      showInitial(found);
      const route = found[0];
      if (route && !via?.groups) startCitySearch(route[0].from,route.at(-1).to,via);
    }});
    if (!initial || signal.aborted) return;
    if (!citySearch && !overnight) {
      const route = initial.results.flat()[0];
      const stop = via?.groups ? via.groups.find(group => route && servesVia(route,p => sameStation(group,p))) : via;
      if (!via || stop) startCitySearch(route?.[0].from || from,route?.at(-1).to || to,stop);
    }
    const [viaErrors] = await Promise.all([viaLegs,citySearch]);
    if (signal.aborted) return;
    if (viaErrors?.length) publish([],viaErrors);
    if (overnight && initial.failed) throw initial.failed;
    if (overnight) {
      publish(initial.results,initial.errors,true);
      return;
    }
    if (requestControl?.stopError) {
      publish(initial.results);
      return;
    }
    publish(initial.results,initial.errors);
    onSupplement(initial.errors.length === 0);
    if (!via && !directField.checked) {
      try {
        const extraConnections = await searchConnectionAlternative(initial.results.flat(),selected,params,minimum,signal,report,requestControl);
        if (extraConnections) publish([extraConnections.results],extraConnections.errors,false,true);
      } catch (error) {
        publish([], [{label:'la correspondance ciblée',error}]);
      }
      if (signal.aborted || requestControl?.stopError) return;
    }
    report(supplement);
    const query = {...params,noCompulsoryReservation:true};
    const modes = via?.groups
      ? [selected === searchModes.regional ? searchModes.regional : searchModes.classic]
      : [searchModes.classic,searchModes.regional];
    const tried = modes.map(() => []);
    const classicViaRequests = new Map();
    const preferred = initial.results.flat().map(legs => from.groups ? legs[0].from : legs.at(-1).to);
    const extra = await search(query,modes,supplement,{preferred,onResult:displayDuringSearch(supplement),async onBatch(batch) {
      if (!via) {
        await addAlternativeRoutes(batch,from,to,query,modes,minimum,signal,report,tried,publish,requestControl,classicViaRequests);
      }
    }});
    if (!extra || signal.aborted) return;
    if (requestControl?.stopError) {
      publish(extra.results);
      return;
    }
    if (initial.failed && extra.failed && !shown) throw initial.failed;
    publish(extra.results,extra.errors,true);
    if (usableResults && !directFound && !via && !directField.checked && selected === searchModes.all &&
        (from.groups || to.groups)) {
      await searchDirectTrains([from,to,null],criteria,signal,report,
        routes => publish([routes.filter(legs => changesIn(legs) === 0)],[],false,true),requestControl);
    }
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  } finally {
    if (requestControl?.stopError) report();
    else if (!signal.aborted) extraStatus.hidden = true;
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  placeFields.forEach(field => closePlaceSuggestions(field,el(field.id + '-suggestions')));
  const queries = placeFields.map(capitalizePlace);
  const stay = queries[2] ? viaStayField.value.trim().toLowerCase() : '';
  if (stay && stay !== 'nuit' && (!/^\d+$/.test(stay) || Number(stay) > 2147483647)) {
    status.textContent = 'Saisir un nombre entier de minutes ou « nuit » pour l’arrêt au via.';
    viaStayField.focus();
    return;
  }
  const viaStay = stay === 'nuit' ? stay : Number(stay);
  active?.abort();
  const controller = new AbortController();
  active = controller;
  const {signal} = controller;
  resetDirectAddition();
  comparison.hide();
  restoreStationsButton.hidden = true;
  el('journey').hidden = true;
  displayedCriteria = null;
  updateSearchNotice();
  status.textContent = 'Recherche des gares…';
  extraStatus.hidden = true;
  const minTransfer = Number(minimumTransferField.value);
  const mode = selectedRailMode();
  setResultRailMode('all');
  const searchLimit = sleeperField.checked || viaStay === 'nuit' ? journeySearchTimeout : retryingSearchTimeout;
  let onlySupplementPending = false;
  function expireSearch() {
    if (signal.aborted) return;
    controller.abort();
    const seconds = searchLimit / 1000;
    if (displayedCriteria) {
      extraStatus.textContent = onlySupplementPending
        ? 'Recherche complémentaire arrêtée après ' + seconds + ' secondes.'
        : 'Recherche arrêtée après ' + seconds + ' secondes · Résultats partiels';
      extraStatus.hidden = false;
    } else {
      status.textContent = 'Aucun trajet reçu dans la limite de ' + seconds + ' secondes.';
    }
  }
  const deadline = setTimeout(expireSearch,searchLimit);
  try {
    if (!stationSelection || queries.some((query, i) => query !== stationSelection.queries[i])) {
      el('stations').hidden = true;
      const found = await lookupStationChoices(queries,signal);
      if (signal.aborted) return;
      if (found.some(list => !list.length)) {
        status.textContent = 'Gare introuvable. Préciser le nom du lieu ou de la gare.';
        return;
      }
      stationChoices(queries, found);
    }
    const {candidates, selectors} = stationSelection;
    const selected = selectors.map(select => select?.selectedIndex ?? 0);
    const places = candidates.map((list,index) => list[selected[index]]);
    departureZone = places[0].tz;
    const now = new Date();
    const current = updateSearchClock(now);
    if (dayField.value < current.day) {
      status.textContent = 'Choisir aujourd’hui ou une date à venir.';
      el('date-trigger').focus();
      return;
    }
    const criteria = {day:dayField.value, time:timeField.value, queries, minTransfer, mode, viaStay, sleeperOnly:sleeperField.checked,
      viaNextDeparture:viaStay === 'nuit' ? viaNextDepartureField.value : null,
      viaName:places[2]?.name,
      stations:places.map(stationId),stationOptions:{candidates,selected,viaCityChoices:true},
      earliest:dayField.value === current.day ? now.getTime() : null};
    await plan(places,criteria,signal,complete => { onlySupplementPending = complete; });
    if (controller === active) {
      if (!displayedCriteria) {
        const message = status.textContent;
        showSearchResults([],criteria,'');
        if (message) {
          status.textContent = message;
          comparisonResults.textContent = '';
        }
      }
      comparison.remember();
    }
  } catch (error) {
    if (!signal.aborted) {
      status.textContent = error.message;
      if (error.status === 429) rateLimits.set(signal,error);
    }
  } finally {
    clearTimeout(deadline);
    if (controller === active) showRateLimit(!el('comparison').hidden && document.querySelector('.comparison-card:not([hidden])') ? extraStatus : status,signal);
  }
});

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

async function loadLegGeometry(leg) {
  const id = leg.geometryItineraryId;
  if (!geometryRequests.has(id)) {
    const loading = request('/v6/refresh-itinerary', {
      itineraryId:id, detailedLegs:true, detailedTransfers:false, language:'fr'
    },AbortSignal.timeout(searchTimeout)).then(itinerary => itinerary.legs || []).catch(error => {
      geometryRequests.delete(id);
      throw error;
    });
    geometryRequests.set(id,loading);
  }
  const key = journeyKey([leg]);
  const refreshed = await geometryRequests.get(id);
  return refreshed.find(other => other.tripId === leg.tripId && sameStation(other.from,leg.from) &&
    sameStation(other.to,leg.to) && journeyKey([other]) === key)?.legGeometry?.points;
}

function placeDetailLabel() {
  if (detailLabel?.marker && !journeyPanel.hidden) placeJourneyLabels(map,[detailLabel]);
}

function showJourney(item,sections,fit = true) {
  const {legs} = item;
  const drawing = ++mapDrawing;
  const notice = el('map-status');
  let pending = 0;
  let missing = 0;
  function updateNotice() {
    notice.textContent = pending ? 'Chargement du tracé…' : missing ? 'Tracé détaillé indisponible sur une partie du trajet. Les points indiquent les gares connues.' : '';
    notice.hidden = !notice.textContent;
  }
  if (!map) {
    map = createJourneyMap('map');
    map.createPane('journey-stops').style.zIndex = '450';
    const releaseDrag = () => {
      if (!map.dragging.enabled()) return;
      map.dragging.disable();
      map.dragging.enable();
    };
    map.getContainer().addEventListener('dblclick',releaseDrag,true);
    document.addEventListener('pointermove',event => {
      if (event.pointerType === 'mouse' && event.buttons === 0 && map.dragging.moving()) releaseDrag();
    },true);
    window.addEventListener('blur',releaseDrag);
    document.addEventListener('keydown',event => {
      if (event.key === 'Escape' && !journeyPanel.hidden) releaseDrag();
    });
    mapData = L.featureGroup().addTo(map);
    map.on('moveend zoomend resize',placeDetailLabel);
  }
  detailLabel?.marker?.remove();
  detailLabel = {paths:[],pathColors:[]};
  map.invalidateSize();
  mapData.clearLayers();
  function point(place,prefix,large,color,night = false) {
    if (!validCoordinates(place)) return;
    const position = [place.lat,place.lon];
    const marker = night ? L.marker(position,{
      title:prefix + stationName(place),
      icon:L.divIcon({className:'journey-night-marker night-icon',iconSize:[26,26],iconAnchor:[13,13]})
    }) : L.circleMarker(position,{
      pane:'journey-stops',radius:large?7:3,weight:large?3:1.5,color,fillColor:'#fff',fillOpacity:1
    });
    marker.addTo(mapData);
    const caption = document.createElement('span');
    stationText(caption,place,name => prefix + name);
    marker.bindTooltip(caption);
  }
  function drawGeometry(points,sections) {
    let geometry;
    try { geometry = decode(points || ''); } catch { return false; }
    if (geometry.length < 2) return false;
    const draw = (path,color) => {
      L.polyline(path,{color,weight:4,interactive:false}).addTo(mapData);
      const measured = measuredPath(path);
      if (!measured.at(-1)?.length) return;
      detailLabel.paths.push(measured);
      detailLabel.pathColors.push(color);
      if (!detailLabel.marker) detailLabel.marker = journeyLabel(item,changesIn(legs),path[0]).addTo(map);
    };
    if (sections.length === 1) {
      draw(geometry,sections[0].color);
      return true;
    }
    const crs = L.CRS.EPSG3857;
    const projected = geometry.map(position => crs.project(L.latLng(position)));
    let start = 1;
    let lastPoint = projected[0];
    for (const {color,until} of sections) {
      if (!until) {
        draw([crs.unproject(lastPoint),...geometry.slice(start)],color);
        break;
      }
      const target = crs.project(L.latLng(until.lat,until.lon));
      let closest, end = start, distance = Infinity;
      for (let index = start; index < projected.length; index++) {
        const before = index === start ? lastPoint : projected[index - 1];
        const snapped = L.LineUtil.closestPointOnSegment(target,before,projected[index]);
        const gap = snapped.distanceTo(target);
        if (gap >= distance) continue;
        closest = snapped;
        end = index;
        distance = gap;
      }
      if (!closest) continue;
      draw([crs.unproject(lastPoint),...geometry.slice(start,end),crs.unproject(closest)],color);
      start = end;
      lastPoint = closest;
    }
    return true;
  }
  for (const [i,leg] of legs.entries()) {
    const change = i > 0 && !leg.interlineWithPreviousLeg;
    const parts = sections[i];
    let partIndex = 0;
    for (const stop of leg.intermediateStops || []) {
      const cut = stop === parts[partIndex].until;
      if (cut) partIndex++;
      point(stop,cut ? 'Billets séparés à ' : '',cut,parts[partIndex].color);
    }
    if (!drawGeometry(leg.legGeometry?.points,parts)) {
      if (leg.geometryItineraryId) {
        pending++;
        loadLegGeometry(leg).catch(() => null).then(points => {
          if (drawing !== mapDrawing || journeyPanel.hidden) return;
          pending--;
          if (!drawGeometry(points,parts)) missing++;
          placeDetailLabel();
          updateNotice();
        });
      } else missing++;
    }
    point(leg.from,change ? 'Corresp. · ' : '',true,parts[0].color);
    point(leg.to,'',true,parts.at(-1).color);
    if (change && overnightTransfer(legs[i - 1],leg)) point(legs[i - 1].to,'Nuit à ',true,parts[0].color,true);
  }
  updateNotice();
  if (fit && mapData.getBounds().isValid()) map.fitBounds(mapData.getBounds(),{padding:[24,24],maxZoom:13});
  placeDetailLabel();
}

function restoreSearchForm(previousComparison) {
  status.textContent = '';
  active?.abort();
  active = null;
  extraStatus.hidden = true;
  stationSelection = null;
  el('stations').hidden = true;
  departureZone = previousComparison.departureZone;
  placeFields.forEach((field,index) => { field.value = upperFirst(previousComparison.queries[index] || ''); });
  syncClearButtons();
  datePicker.setValue(previousComparison.day);
  timeField.value = previousComparison.time;
  manualTime = true;
  directField.checked = previousComparison.direct;
  sleeperField.checked = Boolean(previousComparison.sleeperOnly);
  minimumTransferField.value = previousComparison.minTransfer ?? defaultMinimumTransfer;
  viaStayField.value = previousComparison.viaStay || '';
  viaNextDepartureField.value = previousComparison.viaNextDeparture || viaNextDepartureField.defaultValue;
  updateViaStay();
  displayedCriteria = previousComparison;
  resetDirectAddition(previousComparison);
  const options = previousComparison.stationOptions;
  if ((!previousComparison.queries[2] || options?.viaCityChoices) &&
      Array.isArray(options?.candidates) && options.candidates.length === 3 &&
      options.candidates.every(list => Array.isArray(list) && list.length)) {
    stationChoices(previousComparison.queries,options.candidates,options.selected);
  } else restoreStationsButton.hidden = false;
  const savedMode = railModes.find(input => input.value === previousComparison.mode);
  if (savedMode) savedMode.checked = true;
  updateSearchNotice();
  updateSearchClock();
}

const previousComparison = comparison.restore();
if (previousComparison) restoreSearchForm(previousComparison);

function openKeywordSearch(query) {
  const weekdays = ['dimanche','lundi','mardi','mercredi','jeudi','vendredi','samedi'];
  const text = query.trim();
  const departure = text.match(/(?:^|\s)(?:(?:[àa] partir de|à)\s+)?(\d{1,2})\s*(?:h\s*(\d{1,2})?|:\s*(\d{1,2}))$/iu);
  let time;
  if (departure) {
    const [,hour,minutesAfterH,minutesAfterColon] = departure;
    const minute = minutesAfterH ?? minutesAfterColon ?? '0';
    if (Number(hour) > 23 || Number(minute) > 59) {
      status.textContent = 'Saisir une heure de départ entre 00:00 et 23:59.';
      return;
    }
    time = hour.padStart(2,'0') + ':' + minute.padStart(2,'0');
  }
  const routeAndDay = departure ? text.slice(0,departure.index) : text;
  const words = routeAndDay.trim().split(/\s+/u);
  const last = normalizedName(words.at(-1));
  const weekday = weekdays.indexOf(last);
  const today = last === 'aujourd hui';
  const tomorrow = last === 'demain';
  if (weekday !== -1 || today || tomorrow) words.pop();

  const route = words.join(' ');
  const endpoints = /[>→]/u.test(route) ? route.split(/[>→]/u).map(part => part.trim()) : words;
  if (endpoints.length !== 2 || !endpoints.every(name => /\p{L}/u.test(name))) {
    status.textContent = 'Saisir « Paris Montpellier mardi ». Pour un nom composé, séparer les gares par « > ».';
    return;
  }

  const date = new Date(localDateTime(new Date()).day + 'T12:00:00Z');
  const offset = weekday !== -1 ? (weekday - date.getUTCDay() + 7) % 7 || 7 : Number(tomorrow);
  date.setUTCDate(date.getUTCDate() + offset);

  form.reset();
  stationSelection = null;
  departureZone = undefined;
  manualTime = time !== undefined;
  if (manualTime) timeField.value = time;
  [placeFields[0].value,placeFields[1].value] = endpoints;
  datePicker.setValue(date.toISOString().slice(0,10));
  syncClearButtons();
  updateViaStay();
  updateSearchClock();
  form.requestSubmit();
}

const keywordQuery = new URLSearchParams(window.location.search).get('tr');
if (keywordQuery !== null) openKeywordSearch(keywordQuery);

function createJourneyMap(container) {
  const map = L.map(container,{scrollWheelZoom:false,doubleClickZoom:true});
  L.DomEvent.disableScrollPropagation(map.attributionControl.getContainer());
  bindTouchZoom(map);
  const copyright = '&copy; <a href="https://www.openstreetmap.org/copyright">contributeurs OpenStreetMap</a>';
  const transport = L.tileLayer('https://tileserver.memomaps.de/tilegen/{z}/{x}/{y}.png',{
    maxNativeZoom:17,maxZoom:19,attribution:copyright + ' · <a href="https://memomaps.de/">ÖPNVKarte / MeMoMaps</a> · <a href="https://creativecommons.org/licenses/by-sa/3.0/">CC BY-SA 3.0</a>'
  });
  const streets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:copyright});
  const railPane = map.createPane('rail-network');
  railPane.style.zIndex = '350';
  railPane.style.pointerEvents = 'none';
  const rails = L.tileLayer('https://tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png',{
    pane:'rail-network',maxZoom:19,attribution:'Style <a href="https://www.openrailwaymap.org/">OpenRailwayMap</a> (<a href="https://creativecommons.org/licenses/by-sa/2.0/">CC BY-SA 2.0</a>)'
  });
  for (const tiles of [transport,streets,rails]) {
    tiles.on('tileloadstart',({tile}) => {
      const size = tiles.getTileSize();
      tile.style.width = (size.x + 1) + 'px';
      tile.style.height = (size.y + 1) + 'px';
    });
  }
  transport.addTo(map);
  const preference = 'outil-train-voies-ferrees';
  let enabled = true;
  try { enabled = localStorage.getItem(preference)!=='off'; } catch {}
  if (enabled) rails.addTo(map);
  L.control.layers({'ÖPNVKarte':transport,'OpenStreetMap':streets},{'Voies ferrées · OpenRailwayMap':rails}).addTo(map);
  map.on('overlayadd overlayremove',event => {
    if (event.layer!==rails) return;
    const active = event.type==='overlayadd';
    try { localStorage.setItem(preference,active?'on':'off'); } catch {}
    document.dispatchEvent(new CustomEvent('train-rail-overlay',{detail:active}));
  });
  document.addEventListener('train-rail-overlay',event => {
    if (map.hasLayer(rails)===event.detail) return;
    if (event.detail) rails.addTo(map);
    else map.removeLayer(rails);
  });
  return map;
}

// Même geste que Carte Terrain : deuxième toucher, puis 80 pixels par niveau.
function bindTouchZoom(map) {
  const element = map.getContainer();
  const options = {capture:true,passive:false};
  const excluded = '.leaflet-control,.leaflet-popup,.overview-route-label,button,a,input,select';
  let first, previous, gesture, suppress;
  const point = touch => map.mouseEventToContainerPoint(touch);
  function finish() {
    if (gesture?.restoreDrag) map.dragging.enable();
    first = previous = gesture = null;
  }
  function consume(event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }
  element.addEventListener('touchstart',event => {
    if (event.touches.length !== 1 || event.target.closest(excluded)) {
      finish();
      return;
    }
    const at = point(event.touches[0]), time = performance.now();
    suppress = null;
    if (previous && time - previous.time < 400 &&
        Math.abs(at.x - previous.at.x) < 30 && Math.abs(at.y - previous.at.y) < 30) {
      map.fire('touchzoomgesturestart');
      gesture = {at, zoom:map.getZoom(), moved:false, restoreDrag:map.dragging.enabled()};
      if (gesture.restoreDrag) map.dragging.disable();
      previous = first = null;
      consume(event);
    } else {
      first = {at,time};
      previous = null;
    }
  },options);
  element.addEventListener('touchmove',event => {
    if (event.touches.length !== 1) return finish();
    const at = point(event.touches[0]);
    if (first && first.at.distanceTo(at) >= 8) first = null;
    if (!gesture) return;
    consume(event);
    const dy = gesture.at.y - at.y;
    if (Math.abs(dy) >= 8) gesture.moved = true;
    if (!gesture.moved) return;
    const target = Math.min(map.getMaxZoom(),Math.max(map.getMinZoom(),gesture.zoom + Math.round(dy/80)));
    if (target !== map.getZoom()) map.setZoomAround(gesture.at,target,{animate:false});
  },options);
  element.addEventListener('touchend',event => {
    if (event.touches.length) return finish();
    if (gesture) {
      consume(event);
      suppress = {at:gesture.at, until:performance.now()+450};
      if (!gesture.moved && gesture.zoom < map.getMaxZoom()) map.setZoomAround(gesture.at,gesture.zoom+1);
      finish();
    } else {
      previous = first && performance.now()-first.time < 400 ? first : null;
      first = null;
    }
  },options);
  element.addEventListener('touchcancel',finish,options);
  window.addEventListener('blur',finish);
  map.once('unload',() => window.removeEventListener('blur',finish));
  element.addEventListener('contextmenu',event => { if (gesture) consume(event); },options);
  // Safari ou Leaflet peuvent produire un clic de souris après les événements tactiles.
  function ignoreTouchClick(event) {
    if (suppress && performance.now() < suppress.until &&
        point(event).distanceTo(suppress.at) < 30) consume(event);
  }
  element.addEventListener('click',ignoreTouchClick,options);
  element.addEventListener('dblclick',ignoreTouchClick,options);
}
