import {categoryLabel,categoryMark} from './rail-category.js?v=2';
import {createOverview} from './route-overview.js?v=22';
import {compareJourneyTimes,bindFavorite,calendarEvent,calendarShortcutURL} from './journey-actions.js?v=6';
import trainlineStations from './vendor/trainline-stations.js?v=3';
import {setupSync} from './sync.js?v=2';
import {openResearchHistory, readResearchHistory, writeResearchHistory, searchIdentity, readResearchBackup, validResearch} from './research-history.js?v=4';

const priceFormat = new Intl.NumberFormat('fr-FR', {style:'currency',currency:'EUR'});
const shortcutPriceFormat = new Intl.NumberFormat('fr-FR', {style:'currency',currency:'EUR',trailingZeroDisplay:'stripIfInteger'});
const storageKey = 'outil-train-comparaison-v1';
const lodgingKey = (item,transfer) => item.key + '|lodging|' + transfer.legIndex;
const longDateOptions = {weekday:'long', day:'numeric', month:'long', timeZone:'UTC'};
const longDate = new Intl.DateTimeFormat('fr-FR', longDateOptions);
const longDateWithYear = new Intl.DateTimeFormat('fr-FR', {...longDateOptions, year:'numeric'});

export function upperFirst(text) {
  return text.replace(/\p{L}/u, letter => letter.toLocaleUpperCase('fr'));
}

function formatTravelDate(date,formatter) {
  return upperFirst(formatter.formatToParts(date).map(part =>
    part.type === 'day' && part.value === '1' ? '1er' : part.value).join(''));
}

function travelDate(day,today) {
  const date = new Date(day);
  const days = (date.getTime() - Date.parse(today)) / 86400000;
  const formatter = day.slice(0,4) === today.slice(0,4) ? longDate : longDateWithYear;
  const label = formatTravelDate(date,formatter);
  let relative;
  if (days === 0) relative = 'aujourd’hui';
  else if (days === 1) relative = 'demain';
  else if (days === 2) relative = 'après-demain';
  else if (days > 0) relative = 'dans ' + days + ' jours';
  return label + (relative ? ' (' + relative + ')' : '');
}

function readLocal(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function cents(value) {
  if (!/^\d{1,7}(?:[.,]\d{1,2})?$/.test(value.trim())) return null;
  return Math.round(Number(value.trim().replace(',', '.')) * 100);
}

function sellerStation(name) {
  return name.replace(/\s+Hall\s+\d+(?:\s*-\s*\d+)?$/iu, '')
    .replace(/^Gare (?:de\s+|d['’]\s*)(?=\S+(?:\s+\S|-\p{L}))/iu, '')
    .replace(/\s+centre$/iu, ' Centre')
    .replace(/\s+tgv$/iu, ' TGV');
}

function ticket(legs, {
  from = legs[0].from, to = legs.at(-1).to,
  departure = legs[0].startTime, arrival = legs.at(-1).endTime
} = {}) {
  return {from, to, departure, legs:legs.map((leg,index) => ({
    ...leg,
    ...(index === 0 ? {from, startTime:departure} : {}),
    ...(index === legs.length - 1 ? {to, endTime:arrival} : {})
  }))};
}

function stopRestriction(stop) {
  const pickup = stop.pickupType !== 'NOT_ALLOWED';
  const dropoff = stop.dropoffType !== 'NOT_ALLOWED';
  if (!pickup && !dropoff) return 'Sans montée ni descente';
  if (!pickup) return 'Descente uniquement';
  if (!dropoff) return 'Montée uniquement';
  return '';
}

const ticketHelp = {
  split:'Découper billet : préparer 2 recherches Trainline en gardant les mêmes trains. Par exemple, séparer Narbonne → Die à Avignon Centre pour utiliser le pass Occitanie Rail Tour sur le trajet Narbonne → Avignon.',
  join:'Réunir les billets : préparer une recherche Trainline pour les 2 trajets réunis, tout en conservant les mêmes trains. Par exemple, retirer la coupure à Avignon Centre pour comparer le prix de Narbonne → Die avec celui des 2 billets séparés.',
  connect:'Créer une correspondance : descendre à cet arrêt et chercher un autre train pour la suite. Par exemple, changer à Nice-Saint-Augustin pour continuer vers Vintimille. Le trajet d’origine reste disponible pour comparer les billets sur Trainline.',
  alternative:'Chercher un autre horaire pour ce billet : si Trainline propose un horaire moins cher, le rechercher ici ou le saisir à la main.'
};

function explainTicketAction(control,description) {
  control.title = description;
  control.setAttribute('aria-description',description);
}

function splitChoices(legs, sameStation) {
  const choices = [];
  for (const [index, leg] of legs.entries()) {
    for (const [stopIndex, stop] of (leg.intermediateStops || []).entries()) {
      if (!stop.arrival || !stop.departure || stop.cancelled || stopRestriction(stop)) continue;
      choices.push({key:'stop-' + index + '-' + stopIndex, index, stop, station:stop, connection:false});
    }
    const next = legs[index + 1];
    if (next) choices.push({key:'change-' + index, index, station:leg.to,
      nextFrom:sameStation(leg.to,next.from) ? {...next.from,name:leg.to.name} : next.from,
      connection:!next.interlineWithPreviousLeg, overnight:next.overnightVia === true});
  }
  return choices;
}

function ticketsFor(legs, cuts) {
  let previous;
  return [...cuts,null].map(cut => {
    const first = previous ? previous.index + Number(!previous.stop) : 0;
    const last = cut?.index ?? legs.length - 1;
    const firstStop = previous?.stop;
    const start = firstStop ? {from:firstStop,departure:firstStop.departure}
      : previous ? {from:previous.nextFrom} : {};
    const end = cut?.stop ? {to:cut.stop,arrival:cut.stop.arrival} : {};
    const route = ticket(legs.slice(first,last + 1),{...start,...end});
    previous = cut;
    return {first, cut, route, firstStop};
  });
}

function clipLeg(leg,{from,to} = {}) {
  const stops = leg.intermediateStops;
  return {...leg, legGeometry:undefined, geometryItineraryId:undefined,
    intermediateStops:stops.slice(from ? stops.indexOf(from) + 1 : 0,to ? stops.indexOf(to) : stops.length),
    ...(from ? {from,startTime:from.departure,transferSeconds:undefined,stationReadyTime:undefined,stationTransferSeconds:undefined,interlineWithPreviousLeg:false,overnightVia:false} : {}),
    ...(to ? {to,endTime:to.arrival} : {})};
}

function alternativeSection(legs,part) {
  const prefix = legs.slice(0,part.first);
  const last = part.first + part.route.legs.length - 1;
  const section = legs.slice(part.first,last + 1);
  const to = part.cut?.stop;
  const suffixIndex = last + Number(!to);
  const suffix = legs.slice(suffixIndex);
  if (part.firstStop) prefix.push(clipLeg(legs[part.first],{to:part.firstStop}));
  if (to) suffix[0] = clipLeg(legs[last],{from:to});
  if (part.firstStop) section[0] = clipLeg(section[0],{from:part.firstStop});
  if (to) section[section.length - 1] = clipLeg(section.at(-1),{to});
  return {prefix,section,suffix,suffixIndex};
}

function transferClass(changes) {
  return 'change-tier-' + Math.max(1,Math.min(7,changes));
}

function crossesRegion(leg) {
  const from = leg.from.countryCode || leg.from.country;
  const to = leg.to.countryCode || leg.to.country;
  if (from && to) return from !== to;
  return Boolean(leg.from.tz && leg.to.tz && leg.from.tz !== leg.to.tz);
}

function proposedCuts(legs, choices) {
  const connections = choices.filter(choice => choice.connection);
  const index = new Map(connections.map(choice => [choice.index,choice]));
  const preferred = new Set(connections.filter(choice => choice.overnight));
  for (const [legIndex,leg] of legs.entries()) {
    if (!crossesRegion(leg)) continue;
    const choice = index.get(legIndex - 1) || index.get(legIndex);
    if (choice) preferred.add(choice);
  }
  if (preferred.size) return [...preferred].slice(0,2).map(choice => choice.key);

  const candidates = connections.map(choice => {
    const before = legs[choice.index], after = legs[choice.index + 1];
    const operatorChange = before.agencyName && after.agencyName && before.agencyName !== after.agencyName;
    const weight = 2 * Number(Boolean(operatorChange)) + Number(before.mode !== after.mode);
    return {choice,weight};
  });
  candidates.sort((a,b) => b.weight - a.weight ||
    Math.abs(a.choice.index + 1 - legs.length / 2) - Math.abs(b.choice.index + 1 - legs.length / 2));
  const size = candidates[1]?.weight > 1 ? 2 : 1;
  return candidates.slice(0,size).map(({choice}) => choice.key);
}

const isSoldOutNote = value => /^\s*complet\s*$/iu.test(value || '');

const defaultSort = {key:'departure',descending:false};

function withDismissals(snapshot,...sources) {
  const merged = new Map();
  for (const source of [snapshot.dismissals,...sources]) {
    for (const [key,entry] of Object.entries(source || {})) {
      if (typeof entry?.dismissed !== 'boolean' || !Number.isSafeInteger(entry.time) || entry.time < 0) continue;
      const previous = merged.get(key);
      if (!previous || entry.time > previous.time || entry.time === previous.time && !entry.dismissed) merged.set(key,entry);
    }
  }
  if (!merged.size) return snapshot;
  return {...snapshot,dismissals:Object.fromEntries([...merged.keys()].sort().map(key => [key,merged.get(key)]))};
}
const visibleLimit = 10;
const recentLimit = 3;

function alignTicketPrices(card) {
  for (const group of card.querySelectorAll('.ticket-group')) {
    const action = group.querySelector('.ticket-actions');
    const dividers = [...group.querySelectorAll('.transfer-divider')];
    if (!dividers.length || !group.getClientRects().length) continue;
    const bounds = group.getBoundingClientRect();
    const field = action.querySelector('.fare-field').getBoundingClientRect();
    const previous = parseFloat(action.style.getPropertyValue('--fare-offset')) || 0;
    const center = field.top + field.height / 2 - previous;
    const lines = dividers.map(divider => {
      const rect = divider.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    const target = lines.reduce((nearest,line) => Math.abs(line - center) < Math.abs(nearest - center) ? line : nearest);
    const frame = action.getBoundingClientRect();
    const top = bounds.top - frame.top + previous;
    const bottom = bounds.bottom - frame.bottom + previous;
    const offset = Math.min(bottom,Math.max(top,target - center));
    action.style.setProperty('--fare-offset',offset + 'px');
  }
}

export function createComparison({node, decode, loadLegGeometry, createJourneyMap, setVia, pick, localDateTime, sameStation, stationName, stationText, journeySequence, rideColor, changesIn, normalizedName, distanceKm, cityStationRadiusKm,
  findAlternatives, findSameDay, makeManualOption, findManualContinuation, alternativePlaces, findConnectionsFromCut, showRateLimit, searchTimeout, ticketTimes, describeJourney, journeyTime, matchesNightPreference, matchesMode, ratingFareType, overnightCity, currentDay, meetsTransferMinimum, defaultMinimumTransfer, onOpenSearch, onFilter}) {
  const panel = document.getElementById('comparison');
  const table = document.getElementById('comparison-table');
  const fixedHeader = document.getElementById('comparison-header');
  const shortcuts = document.getElementById('journey-shortcuts');
  const shortcutStrip = shortcuts.parentElement;
  const shortcutTrack = shortcuts.querySelector('.journey-shortcut-track');
  const resetShortcuts = shortcutTrack.querySelector('#all-route-shortcuts');
  const shortcutLeft = shortcutStrip.querySelector('.journey-shortcut-scroll-left');
  const shortcutRight = shortcutStrip.querySelector('.journey-shortcut-scroll-right');
  const relation = document.getElementById('comparison-relation');
  const date = document.getElementById('comparison-date');
  const message = document.getElementById('comparison-message');
  const more = document.getElementById('comparison-more');
  const listControls = document.getElementById('comparison-list-controls');
  const dismissedNotice = document.getElementById('comparison-dismissed');
  const dismissedCount = document.getElementById('comparison-dismissed-count');
  const dismissedDetails = document.getElementById('comparison-dismissed-details');
  const dismissedList = document.getElementById('comparison-dismissed-list');
  const undoDismiss = document.getElementById('undo-dismiss-journey');
  const sortButtons = [...fixedHeader.querySelectorAll('[data-sort]')];
  const detailRow = document.createElement('tr');
  detailRow.className = 'comparison-detail-row';
  const detailCell = node('td','',detailRow);
  detailCell.colSpan = 2;
  const pricesKey = storageKey + '-prices';
  const trainlineRequestsKey = storageKey + '-trainline-requests';
  const trainlineRequests = new Map();
  const prices = readLocal(pricesKey) || {};
  const notes = readLocal(storageKey + '-notes') || {};
  const legacySplits = readLocal(storageKey + '-splits') || {};
  const savedCuts = readLocal(storageKey + '-cuts') || {};
  const groups = {prices,notes,cuts:savedCuts,legacySplits};
  const storageNames = {prices:'-prices',notes:'-notes',cuts:'-cuts',legacySplits:'-splits'};
  const shadows = Object.fromEntries(Object.entries(groups).map(([name,data]) => [name,JSON.parse(JSON.stringify(data))]));
  let sync;
  const recentList = document.getElementById('recent-researches');
  const historyList = document.getElementById('history-list');
  const historyEmpty = document.getElementById('history-empty');
  const historyStatus = document.getElementById('history-status');
  const fileInput = document.getElementById('research-file');
  const historyEntries = new Map();
  const recentEntries = new Map();
  const removedSearches = new Set();
  let state;
  let rowNodes = [];
  let ratingScheduled = false;
  let ratingModule;
  let orderedIndexes = [];
  let routeShortcutKeys = null;
  let selectedRouteKeys = null;
  let shortcutScrollBeforePreview = null;
  let expanded = false;
  let revealHidden = false;
  const keptVisible = new Set();
  let lastDismissed;
  let restoredForNavigation;
  let historyWork = openResearchHistory().then(async database => {
    for (const record of await readResearchHistory(database)) {
      const entries = record.id.startsWith('recent:') ? recentEntries : historyEntries;
      entries.set(record.id,record);
    }
    updateResearchLists();
    refreshSyncedDismissals();
    return database;
  }).catch(() => {
    historyNotice('Historique local indisponible.');
    return null;
  });

  const heading = document.getElementById('comparison-heading');
  const overview = createOverview({decode,loadLegGeometry,createJourneyMap,stationName,changesIn,setVia,
    filterShortcuts(items,{selectedItems,previewing,selectionChanged}) {
      const currentScroll = shortcuts.scrollLeft;
      if (previewing) shortcutScrollBeforePreview ??= currentScroll;
      const left = previewing || selectionChanged ? 0 : (shortcutScrollBeforePreview ?? currentScroll);
      if (!previewing) shortcutScrollBeforePreview = null;
      routeShortcutKeys = items ? new Set(items.map(item => item.key)) : null;
      const routeChanged = selectedItems
        ? selectedItems.length !== selectedRouteKeys?.size || selectedItems.some(item => !selectedRouteKeys.has(item.key))
        : selectedRouteKeys !== null;
      if (routeChanged) selectedRouteKeys = selectedItems ? new Set(selectedItems.map(item => item.key)) : null;
      if (state && rowNodes.length) {
        if (routeChanged && !panel.hidden) applyFilter(false);
        else updateShortcuts();
      }
      shortcuts.scrollLeft = left;
      updateShortcutEdges();
    },
    price(item) {
      const row = rowNodes[state.entries.indexOf(item)];
      return row?.routeFareLabel || '';
    },
    select(item) {
      const index = state.entries.indexOf(item);
      if (index < 0) return;
      if (rowNodes[index].card.hidden) {
        restoredForNavigation = item.key;
        applyFilter();
      }
      goToJourney(index,true);
    }
  });
  const favoriteKey = item => item.key+'|favorite';
  function updateHeaderHeight() {
    panel.style.setProperty('--comparison-heading-height',heading.getBoundingClientRect().height+'px');
    panel.style.setProperty('--comparison-header-height',(heading.offsetHeight + fixedHeader.offsetHeight) + 'px');
  }
  const headerLayout = new ResizeObserver(updateHeaderHeight);
  headerLayout.observe(heading);
  headerLayout.observe(fixedHeader);
  const shortcutLayout = new ResizeObserver(updateShortcutLayout);
  shortcutLayout.observe(shortcutStrip);
  shortcutLayout.observe(shortcutTrack);
  shortcuts.addEventListener('scroll',updateShortcutEdges,{passive:true});
  shortcutLeft.addEventListener('click',() => scrollShortcuts(-1));
  shortcutRight.addEventListener('click',() => scrollShortcuts(1));
  const ticketLayout = new ResizeObserver(entries => entries.forEach(({target}) => alignTicketPrices(target)));

  function announce(value) {
    message.textContent = value;
    message.hidden = !value;
  }

  function save(key, value) {
    if (key === storageKey && value && removedSearches.has(searchIdentity(value.search))) return;
    try {
      const group = Object.keys(groups).find(name => key === storageKey + storageNames[name]);
      if (!group) {
        localStorage.setItem(key,JSON.stringify(value));
        return;
      }
      const disk = readLocal(key) || {};
      const previous = shadows[group];
      for (const field of new Set([...Object.keys(value),...Object.keys(previous)])) {
        if (JSON.stringify(previous[field]) === JSON.stringify(value[field])) continue;
        if (Object.hasOwn(value,field)) disk[field] = value[field];
        else delete disk[field];
        sync?.touch(group,field,value[field]);
      }
      localStorage.setItem(key,JSON.stringify(disk));
      replaceMap(value,disk);
      shadows[group] = JSON.parse(JSON.stringify(disk));
    } catch {
      announce('Enregistrement local indisponible. Les saisies restent visibles dans cet onglet.');
    }
  }

  function historyNotice(text) {
    historyStatus.hidden = !text;
    historyStatus.textContent = text;
  }

  function renderResearchList(list,records,amounts) {
    list.hidden = !records.length;
    list.replaceChildren();
    for (const {snapshot} of records) {
      const item = node('li','',list);
      const button = node('button','',item);
      button.type = 'button';
      button.className = 'research-entry';
      const {search} = snapshot;
      const [from,to,via] = search.queries.map(upperFirst);
      const label = node('span','',button);
      node('span',from,label).className = 'research-place';
      label.append(' → ');
      node('span',to,label).className = 'research-place';
      if (via) {
        label.append(' via ');
        node('span',via,label).className = 'research-place';
        if (search.viaStay === 'nuit') {
          const moon = node('span','',label);
          moon.className = 'night-icon research-night';
          moon.setAttribute('role','img');
          moon.setAttribute('aria-label','Nuit sur place');
        }
      }
      label.append(' · ' + formatTravelDate(new Date(search.day),longDateWithYear));
      if (search.sleeperOnly) label.append(' · Train couchettes');
      if (snapshot.entries.some(item => notes[favoriteKey(item)])) label.append(' · ★');
      const amount = amounts.get(snapshot);
      if (amount !== null) node('strong',shortcutPriceFormat.format(amount / 100),button).className = 'fare-pill';
      button.addEventListener('click',() => openSaved(snapshot));
      const remove = node('button','×',item);
      remove.type = 'button';
      remove.className = 'research-remove';
      remove.setAttribute('aria-label','Supprimer de l’historique · ' + label.textContent);
      remove.title = 'Supprimer de l’historique';
      remove.addEventListener('click',() => removeResearch(snapshot.search,remove));
    }
  }

  const byRecent = (a,b) => b.updated - a.updated;
  function updateResearchLists() {
    const records = new Map(historyEntries);
    for (const recent of recentEntries.values()) {
      const id = searchIdentity(recent.snapshot.search);
      if (!records.has(id)) records.set(id,recent);
    }
    const latest = state?.entries.length ? state : readLocal(storageKey);
    if (!records.size && validResearch(latest) && !removedSearches.has(searchIdentity(latest.search))) {
      records.set(searchIdentity(latest.search),{snapshot:latest,updated:0});
    }
    const pricedKeys = Object.keys(prices).filter(key => !key.includes('|lodging|') && storedPrice(key) !== null);
    const amounts = new Map();
    for (const {snapshot} of records.values()) {
      amounts.set(snapshot,bestResearchFare(snapshot.entries,pricedKeys,snapshot.search));
    }
    const ordered = [...records.values()].sort((a,b) =>
      Number(amounts.get(b.snapshot) !== null) - Number(amounts.get(a.snapshot) !== null) || byRecent(a,b));
    historyEmpty.hidden = ordered.length > recentLimit;
    renderResearchList(recentList,ordered.slice(0,recentLimit),amounts);
    renderResearchList(historyList,ordered.slice(recentLimit),amounts);
  }

  function removeResearch(search,button) {
    const id = searchIdentity(search);
    button.disabled = true;
    historyWork = historyWork.then(async database => {
      if (!database) {
        button.disabled = false;
        historyNotice('Historique local indisponible.');
        return database;
      }
      try {
        const recentId = 'recent:' + id;
        await writeResearchHistory(database,[],[id,recentId]);
        removedSearches.add(id);
        recentEntries.delete(recentId);
        historyEntries.delete(id);
        const latest = readLocal(storageKey);
        if (validResearch(latest) && searchIdentity(latest.search) === id) save(storageKey,null);
        updateResearchLists();
        sync?.touch('history',id);
        historyNotice('Recherche supprimée.');
      } catch {
        button.disabled = false;
        historyNotice('Suppression impossible.');
      }
      return database;
    });
  }

  function remember() {
    if (!state?.entries.length || panel.hidden) return;
    const snapshot = {...state, entries:state.entries.slice()};
    const id = searchIdentity(snapshot.search);
    const updated = Date.now();
    historyWork = historyWork.then(async database => {
      if (!database || removedSearches.has(id)) return database;
      const merged = new Map(historyEntries.get(id)?.snapshot.entries.map(item => [item.key,item]));
      for (const item of snapshot.entries) merged.set(item.key,item);
      const entries = [...merged.values()];
      const selected = entries.findIndex(item => item.key === snapshot.entries[snapshot.selected]?.key);
      const record = {id,updated,snapshot:withDismissals({...snapshot,entries,selected:Math.max(selected,0)},
        historyEntries.get(id)?.snapshot.dismissals)};
      try {
        await writeResearchHistory(database,[record]);
        historyEntries.set(id,record);
        sync?.touch('history',id);
        updateResearchLists();
      } catch {
        historyNotice('Enregistrement dans l’historique impossible.');
      }
      return database;
    });
  }

  function replaceMap(target,source) {
    for (const key of Object.keys(target)) if (!Object.hasOwn(source,key)) delete target[key];
    Object.assign(target,source);
  }
  async function collectSyncFields() {
    const db = await historyWork;
    if (!db) throw Error('Historique local indisponible.');
    const fields = new Map();
    const records = await readResearchHistory(db);
    const latest = readLocal(storageKey);
    if (validResearch(latest)) records.unshift({id:searchIdentity(latest.search),updated:0,snapshot:latest});
    records.sort((a,b) => a.updated-b.updated);
    for (const record of records) {
      const id = searchIdentity(record.snapshot.search);
      if (removedSearches.has(id) && record.updated === 0) continue;
      const field = JSON.stringify(['history',id]);
      const previous = fields.get(field);
      const entries = new Map(record.snapshot.entries.map(item => [item.key,item]));
      for (const item of previous?.snapshot.entries || []) if (!entries.has(item.key)) entries.set(item.key,item);
      const snapshot = withDismissals({...record.snapshot,entries:[...entries.values()]},previous?.snapshot.dismissals);
      fields.set(field,{...record,id,snapshot});
    }
    for (const [group,suffix] of Object.entries(storageNames)) {
      for (const [key,value] of Object.entries(readLocal(storageKey+suffix) || {})) fields.set(JSON.stringify([group,key]),value);
    }
    return fields;
  }
  function refreshSyncedDismissals() {
    if (!state?.entries.length || panel.hidden) return;
    const saved = historyEntries.get(searchIdentity(state.search))?.snapshot;
    const next = withDismissals(state,saved?.dismissals);
    if (JSON.stringify(state.dismissals) === JSON.stringify(next.dismissals)) return;
    state = next;
    save(storageKey,state);
    applyFilter();
  }

  function refreshSyncedFares() {
    if (!state?.entries.length || panel.hidden) return;
    const active = document.activeElement;
    if (panel.contains(active) && active.matches('input,textarea')) {
      active.addEventListener('blur',() => setTimeout(refreshSyncedFares,0),{once:true});
    } else render();
  }
  window.addEventListener('storage',event => {
    if (event.storageArea !== localStorage || event.key !== pricesKey) return;
    const saved = readLocal(pricesKey) || {};
    replaceMap(prices,saved);
    shadows.prices = JSON.parse(JSON.stringify(saved));
    updateResearchLists();
    refreshSyncedFares();
  });

  async function applySyncFields(rows,expected) {
    if (!rows.length) return;
    // Les écritures d'historique utilisent la même file que les saisies locales.
    const db = await historyWork;
    const job = historyWork.then(async () => {
      const stored = await readResearchHistory(db);
      const byId = new Map(stored.map(record => [record.id,record]));
      const writes = [], removals = [], maps = new Map();
      for (const {id,value} of rows) {
        const [group,key] = JSON.parse(id);
        if (group === 'history') {
          const current = byId.get(key) || byId.get('recent:'+key);
          if (current && current.updated > (expected.get(id)?.updated ?? 0)) continue;
          if (value === null) removals.push(key,'recent:'+key);
          else {
            if (!validResearch(value.snapshot) || value.id !== searchIdentity(value.snapshot.search) || value.id !== key) throw Error('Historique distant invalide.');
            writes.push({...value,snapshot:withDismissals(value.snapshot,current?.snapshot.dismissals)});
          }
        } else {
          if (!Object.hasOwn(groups,group) || !key.startsWith('[')) throw Error('Champ distant invalide.');
          if (!maps.has(group)) maps.set(group,readLocal(storageKey+storageNames[group]) || {});
          const map = maps.get(group);
          if (JSON.stringify(map[key] ?? null) !== JSON.stringify(expected.get(id) ?? null)) continue;
          if (value === null) delete map[key];
          else map[key] = value;
        }
      }
      for (const [group,map] of maps) {
        localStorage.setItem(storageKey+storageNames[group],JSON.stringify(map));
        replaceMap(groups[group],map);
        shadows[group] = JSON.parse(JSON.stringify(map));
      }
      if (writes.length || removals.length) await writeResearchHistory(db,writes,removals);
      for (const key of removals) {
        if (key.startsWith('recent:')) recentEntries.delete(key);
        else { historyEntries.delete(key); removedSearches.add(key); }
      }
      for (const record of writes) {
        historyEntries.set(record.id,record);
        removedSearches.delete(record.id);
      }
      const latest = readLocal(storageKey);
      if (latest && removals.includes(searchIdentity(latest.search))) save(storageKey,null);
      updateResearchLists();
      refreshSyncedDismissals();
      if (maps.size) refreshSyncedFares();
      return db;
    });
    historyWork = job.catch(() => db);
    await job;
  }
  function describeSyncField(group,key) {
    const label = group==='notes' && key.endsWith('|favorite') ? 'Favori' : {prices:'Prix',notes:'Commentaire',cuts:'Découpage',legacySplits:'Découpage'}[group];
    for (const {snapshot} of [...historyEntries.values(),...recentEntries.values()]) {
      const item = snapshot.entries.find(item => key===item.key || key.startsWith(item.key+'|'));
      if (!item) continue;
      const [from,to] = snapshot.search.queries;
      const suffix = key.includes('|lodging|') ? ' · Hébergement' : '';
      return label+' · '+from+' → '+to+' · '+snapshot.search.day+' · '+new Date(item.legs[0].startTime).toLocaleTimeString('fr',{hour:'2-digit',minute:'2-digit',timeZone:item.legs[0].from.tz})+suffix;
    }
    return label+' · '+key;
  }

  function openSaved(snapshot,{scroll = true} = {}) {
    for (const row of rowNodes) row.alternativeRequest?.abort();
    const criteria = restoreSnapshot(snapshot);
    if (!criteria) return;
    onOpenSearch(criteria);
    save(storageKey,state);
    if (scroll) heading.scrollIntoView({block:'start'});
  }

  document.getElementById('export-research').addEventListener('click',async () => {
    await historyWork;
    const backup = {format:'outil-train',version:1,latest:readLocal(storageKey),
      history:[...historyEntries.values()],recent:[...recentEntries.values()],prices,notes,cuts:savedCuts,legacySplits};
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(backup)],{type:'application/json'}));
    link.download = 'outil-train-' + currentDay() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
    historyNotice('Sauvegarde exportée.');
  });

  document.getElementById('import-research').addEventListener('click',() => fileInput.click());
  fileInput.addEventListener('change',async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const backup = readResearchBackup(JSON.parse(await file.text()));
      historyWork = historyWork.then(async database => {
        try {
          if (!database) throw new Error('Historique local indisponible.');
          const toImport = backup.history.filter(record => record.updated > (historyEntries.get(record.id)?.updated ?? -1));
          await writeResearchHistory(database,toImport);
          for (const record of toImport) {
            historyEntries.set(record.id,record);
            removedSearches.delete(record.id);
          }
          const recent = new Map(recentEntries);
          for (const record of backup.recent || []) {
            if (record.updated > (recent.get(record.id)?.updated ?? -1)) {
              recent.set(record.id,record);
              removedSearches.delete(searchIdentity(record.snapshot.search));
            }
          }
          const ordered = [...recent.values()].sort((a,b) => b.updated - a.updated);
          await writeResearchHistory(database,ordered);
          for (const record of ordered) recentEntries.set(record.id,record);
          Object.assign(prices,backup.prices, {...prices});
          Object.assign(notes,backup.notes, {...notes});
          Object.assign(savedCuts,backup.cuts, {...savedCuts});
          Object.assign(legacySplits,backup.legacySplits, {...legacySplits});
          save(storageKey + '-prices',prices);
          save(storageKey + '-notes',notes);
          save(storageKey + '-cuts',savedCuts);
          save(storageKey + '-splits',legacySplits);
          const latest = readLocal(storageKey) || backup.latest;
          if (latest) {
            save(storageKey,latest);
            if (state?.entries.length) render();
            else if (backup.latest) openSaved(backup.latest);
          }
          updateResearchLists();
          sync?.schedule();
          historyNotice('Sauvegarde importée.');
        } catch (error) {
          historyNotice(error.message);
        }
        return database;
      });
    } catch {
      historyNotice('Choisir une sauvegarde Outil Train valide.');
    }
  });

  function ticketEndpoints(journey,full) {
    const stations = [journey.from,journey.to].map(place => stationName(place));
    return full ? stations.map((station,index) => stationName({name:upperFirst(state.search.queries[index] || station)})) : stations;
  }

  function ticketRelation(journey,full) {
    return ticketEndpoints(journey,full).join(' → ');
  }

  const stationLabels = name => name.split(/\s+\/\s+/u).map(normalizedName);
  let trainlineStationsByLatitude, trainlineCityAnchors;
  function trainlineStation(name,place,cityOnly = false) {
    if (!Number.isFinite(place?.lat) || !Number.isFinite(place.lon)) return null;
    const latitudeBand = lat => Math.floor(lat * 100);
    if (!trainlineStationsByLatitude) {
      trainlineStationsByLatitude = new Map();
      trainlineCityAnchors = new Map();
      for (const [name,lat,lon,uic,city,frenchCity] of trainlineStations) {
        const station = {name,lat,lon,uic,city,frenchCity,label:normalizedName(name)};
        const band = latitudeBand(lat);
        if (!trainlineStationsByLatitude.has(band)) trainlineStationsByLatitude.set(band,[]);
        trainlineStationsByLatitude.get(band).push(station);
        for (const label of new Set([city,frenchCity].filter(Boolean).map(normalizedName))) {
          if (!trainlineCityAnchors.has(label)) trainlineCityAnchors.set(label,[]);
          trainlineCityAnchors.get(label).push(station);
        }
      }
    }
    const band = latitudeBand(place.lat);
    const nearby = [band - 1,band,band + 1].flatMap(key => trainlineStationsByLatitude.get(key) || [])
      .filter(station => distanceKm(place,station) < .3);
    if (cityOnly) {
      const cities = new Set(nearby.map(station => station.city));
      return cities.size === 1 ? nearby[0]?.city : undefined;
    }
    const codes = [place.stopId,place.parentId,place.id].flatMap(id => String(id || '').match(/(?<!\d)\d{7,8}(?!\d)/g) || []);
    const unique = list => new Map(list.map(station => [station.name,station]));
    const byCode = unique(nearby.filter(({uic}) => codes.includes(uic) || (uic.length === 8 && codes.includes(uic.slice(0,-1)))));
    if (byCode.size === 1) return byCode.values().next().value;

    const labels = stationLabels(name);
    const byName = unique(nearby.filter(station => labels.includes(station.label)));
    if (byName.size === 1) return byName.values().next().value;
    if (byName.size > 1) return null;
    // Un préfixe d'au moins deux mots ne remplace un libellé que s'il désigne une seule gare proche.
    const byPrefix = unique(nearby.filter(station =>
      station.label.includes(' ') && labels.some(label => label.startsWith(station.label + ' '))));
    return byPrefix.size === 1 ? byPrefix.values().next().value : null;
  }

  function compactCityFromStationName(name,place) {
    if (!Number.isFinite(place?.lat) || !Number.isFinite(place.lon)) return;
    const cities = new Set();
    for (const label of stationLabels(name)) {
      const words = label.split(' ');
      for (let count = 1; count < words.length; count++) {
        const anchors = trainlineCityAnchors.get(words.slice(0,count).join(' ')) || [];
        const local = anchors.filter(station => distanceKm(place,station) <= cityStationRadiusKm);
        if (new Set(local.map(station => station.uic)).size < 2) continue;
        for (const station of local) cities.add(station.frenchCity || station.city);
      }
    }
    return cities.size === 1 ? cities.values().next().value : undefined;
  }

  function trainlineCity(city) {
    const stations = new Map();
    for (const group of city.groups) {
      const station = trainlineStation(sellerStation(group.name),group);
      if (station?.city) stations.set(station.name,station.city);
    }
    const cities = new Set(stations.values());
    return stations.size >= 2 && cities.size === 1 ? cities.values().next().value : null;
  }

  function trainlineLink(journey,parent,endpoints,caption,full) {
    const names = endpoints.map((name,index) => {
      const fallback = sellerStation(name);
      const place = index ? journey.to : journey.from;
      const resolved = full && state.search.stationOptions?.candidates?.[index]?.[0];
      if (resolved?.groups) return {seller:trainlineCity(resolved) || fallback,compact:name};
      const labels = stationLabels(name);
      const explicitStation = !full ||
        (resolved?.uniqueStationResult && sameStation(place,resolved)) ||
        [place.name,stationName(place)].some(label =>
          label && stationLabels(label).some(alias => labels.includes(alias)));
      if (!explicitStation) return {seller:fallback,compact:name};
      const station = trainlineStation(fallback,place) || trainlineStation(sellerStation(place.name),place);
      if (full && station?.city && [station.city,station.frenchCity].some(label => label && labels.includes(normalizedName(label)))) {
        return {seller:station.city,compact:station.frenchCity || station.city};
      }
      return {
        seller:station?.name || fallback,
        compact:station?.frenchCity || station?.city || trainlineStation(fallback,place,true) ||
          compactCityFromStationName(station?.name || fallback,place) || station?.name || name
      };
    });
    const [from,to] = names.map(({seller}) => seller);
    const compact = names.map(({compact}) => compact);
    const [origin,destination] = normalizedName(compact[0]) === normalizedName(compact[1]) ? endpoints : compact;
    const day = state.search.day;
    const when = localDateTime(new Date(journey.departure), journey.from.tz);
    const arrival = localDateTime(new Date(journey.legs.at(-1).endTime),journey.to.tz);
    const times = ticketTimes(journey.departure,journey.from,journey.legs.at(-1).endTime,journey.to,day);
    const link = node('a','',parent);
    link.className = 'seller';
    node('span',caption,link).className = 'seller-caption';
    const schedule = node('span','',link);
    schedule.className = 'seller-times';
    if (full) {
      schedule.textContent = times;
    } else {
      schedule.classList.add('seller-portion');
      schedule.append(origin+' ');
      node('span','['+when.time+'-'+arrival.time+']',schedule).className = 'seller-portion-hours';
      schedule.append(' '+destination);
    }
    link.setAttribute('aria-label',caption + ' · ' + times + ' · ' + endpoints.join(' → ') + ' sur Trainline');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const preview = new URLSearchParams({arrivee:arrival.day+'T'+arrival.time,origine:origin,destination});
    link.href = 'https://www.trainline.fr/search/' + [from,to].map(encodeURIComponent).join('/') + '/' + when.day + '-' + when.time +
      '#auto&nosort&' + preview;
    return link;
  }

  function trainlinePriceReturn(key,amount) {
    const now = Date.now();
    let request = trainlineRequests.get(key);
    if (!request || request.amount !== amount || request.expires <= now) {
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2,'0')).join('');
      request = {token,amount,expires:now + 24*60*60*1000};
      const requests = readLocal(trainlineRequestsKey) || {};
      for (const [id,entry] of Object.entries(requests)) {
        if (entry.expires <= now) delete requests[id];
      }
      requests[token] = {key,amount,expires:request.expires};
      try {
        localStorage.setItem(trainlineRequestsKey,JSON.stringify(requests));
      } catch {
        return '';
      }
      trainlineRequests.set(key,request);
    }
    const target = new URL(location.pathname,location.origin);
    target.hash = new URLSearchParams({'prix-trainline':request.token});
    return '&retourPrix=' + encodeURIComponent(target.href);
  }

  async function showReportedFare(key) {
    const matches = item => key.startsWith(item.key + '|');
    if (!state?.entries.some(matches)) {
      const current = state;
      await historyWork;
      if (state !== current) return;
      const record = [...historyEntries.values(),...recentEntries.values()].sort(byRecent)
        .find(({snapshot}) => snapshot.entries.some(matches));
      if (record) openSaved(record.snapshot,{scroll:false});
    }
    const index = state?.entries.findIndex(matches) ?? -1;
    if (index < 0) return;
    const row = rowNodes[index];
    const item = state.entries[index];
    if (row.card.hidden && !state.dismissals?.[item.key]?.dismissed) {
      restoredForNavigation = item.key;
      applyFilter();
    }
    const control = [...row.itinerary.querySelectorAll('.fare-control'),row.whole.querySelector('.fare-control')]
      .find(control => control?.dataset.fareKey === key);
    const field = control?.querySelector('.fare-field');
    if (!field?.getClientRects().length) return;
    state.selected = index;
    showSelection(index);
    save(storageKey,state);
    return field;
  }

  function receiveTrainlinePrice() {
    const fragment = new URLSearchParams(location.hash.slice(1));
    const token = fragment.get('prix-trainline');
    if (token === null) return;
    history.replaceState(history.state,'',location.pathname + location.search);
    const requests = readLocal(trainlineRequestsKey) || {};
    const request = /^[0-9a-f]{32}$/.test(token) ? requests[token] : null;
    const amount = fragment.get('montant');
    const next = /^\d{1,9}$/.test(amount || '') ? Number(amount) : null;
    const notify = state?.entries.length ? announce : value => document.getElementById('status').textContent = value;
    if (!request || request.expires <= Date.now() ||
        next === null || next <= request.amount) {
      notify('Prix Trainline non reporté. Reprendre le lien du billet.');
      return;
    }
    const stored = readLocal(pricesKey) || {};
    if (cents(stored[request.key] || '') !== request.amount) {
      notify('Prix Trainline non reporté. Le prix du billet a été modifié entre-temps.');
      return;
    }
    prices[request.key] = (next/100).toFixed(2).replace('.',',');
    save(pricesKey,prices);
    if (cents((readLocal(pricesKey) || {})[request.key] || '') !== next) {
      notify('Prix Trainline non enregistré.');
      return;
    }
    delete requests[token];
    try { localStorage.setItem(trainlineRequestsKey,JSON.stringify(requests)); } catch {}
    refreshSyncedFares();
    updateResearchLists();
    showReportedFare(request.key).then(field => {
      const status = 'Prix Trainline reporté · ' + priceFormat.format(next/100);
      if (state?.entries.length) announce(status);
      else notify(status);
      if (!field?.isConnected) return;
      field.classList.add('fare-reported');
      updateHeaderHeight();
      field.scrollIntoView({block:'start',behavior:'instant'});
    });
  }

  function priceControl(item, journey, key, parent, number) {
    const full = !number;
    const caption = 'Billet ' + (number || 'entier');
    const endpoints = ticketEndpoints(journey,full);
    const relation = endpoints.join(' → ');
    const control = node('div','',parent);
    control.className = 'fare-control';
    control.dataset.fareKey = key;
    const link = trainlineLink(journey,control,endpoints,caption,full);
    const ticketUrl = link.href;
    const schedule = link.querySelector('.seller-times');
    const preview = node('span','',control);
    preview.className = 'seller-times alternative-times';
    preview.hidden = true;
    preview.setAttribute('aria-live','polite');
    const field = node('div','',control);
    field.className = full ? 'fare-field fare-field-full' : 'fare-field';
    const input = node('input','',field);
    input.className = 'fare button-outline';
    input.inputMode = 'decimal';
    input.enterKeyHint = 'done';
    input.placeholder = full ? '€€' : '€';
    const label = full ? 'Prix du billet entier en euros' : 'Prix de cette partie du trajet en euros';
    input.setAttribute('aria-label',label + ' · ' + relation);
    input.value = prices[key] || '';
    const display = node('span','',field);
    display.className = 'fare-display';
    display.setAttribute('aria-hidden','true');
    renderFareNote(control,key,'Billet ' + relation,{
      onUpdate(value) {
        if (isSoldOutNote(value)) changeDismissal(item.key,true);
      }
    });
    function updateFare() {
      const value = input.value.trim();
      const amount = cents(value);
      const valid = amount !== null;
      link.href = valid ? ticketUrl + '&prix=' + (amount / 100).toFixed(2) +
        trainlinePriceReturn(key,amount) : ticketUrl;
      input.setAttribute('aria-invalid', Boolean(value && !valid));
      input.toggleAttribute('data-priced',valid);
      display.textContent = valid ? value + '\u202f€' : '';
    }
    updateFare();
    function recordFare() {
      const value = input.value.trim();
      if (value === (prices[key] || '')) return;
      const wasPriced = storedPrice(key) !== null;
      prices[key] = value;
      updateFare();
      save(storageKey + '-prices', prices);
      if (wasPriced !== (storedPrice(key) !== null)) applyFilter();
      else updatePriceLabels();
      updateResearchLists();
      remember();
    }
    input.addEventListener('input',recordFare);
    input.addEventListener('keydown',event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      recordFare();
      if (input.getAttribute('aria-invalid') !== 'true') input.blur();
    });
    input.addEventListener('change', () => {
      recordFare();
      if (state.sort?.key === 'trainline') sortRows();
      applyFilter();
    });
    function showRequestedTimes(departure,arrival) {
      const active = Boolean(departure || arrival);
      schedule.hidden = full && active;
      preview.hidden = !active;
      preview.textContent = active ? 'Souhaité · ' + (departure || '…') + ' → ' + (arrival || '…') : '';
      link.title = active ? 'Horaire du billet actuel · ' + schedule.textContent : '';
    }
    return {input,display,showRequestedTimes};
  }

  const fullKey = item => item.key + '|full|trainline';
  const storedPrice = key => cents(prices[key] || '');
  const hasNotes = (item,row) => Boolean(notes[fullKey(item)] || row.tickets.some(({key}) => notes[key]) ||
    [...row.nightPrices.values()].some(({key}) => notes[key]));
  const portionKey = (item,route) => item.key + '|portion|' + JSON.stringify(route.legs.map(leg =>
    [leg.tripId,leg.from.stopId || leg.from.name,leg.from.scheduledDeparture || leg.startTime,
      leg.to.stopId || leg.to.name,leg.to.scheduledArrival || leg.endTime]));

  function noteUrl(value) {
    try {
      const url = new URL(/^www\./i.test(value) ? 'https://' + value : value);
      return ['http:','https:'].includes(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }

  function renderFareNote(parent,key,caption,{prompt = 'Commentaire',linkLabel,onUpdate} = {}) {
    const note = node('div','',parent);
    note.className = 'fare-note';
    const link = linkLabel ? node('a',linkLabel,note) : null;
    if (link) {
      note.classList.add('lodging-note');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    const text = node('button','',note);
    text.type = 'button';
    const input = node('textarea','',note);
    input.setAttribute('aria-label',link ? 'Nom, commentaire ou lien de l’hébergement' : 'Commentaire · ' + caption);
    input.rows = 2;
    input.hidden = true;
    function refresh() {
      const value = notes[key] || '';
      const url = link ? noteUrl(value) : '';
      if (link) {
        link.hidden = !url;
        if (url) link.href = url;
        else link.removeAttribute('href');
      }
      text.textContent = url ? 'Modifier' : value || prompt;
      text.classList.toggle('is-written',Boolean(value && !url));
      if (url) text.setAttribute('aria-label','Modifier le lien hébergement');
      else text.removeAttribute('aria-label');
    }
    refresh();
    text.addEventListener('click',() => {
      input.value = notes[key] || '';
      text.hidden = true;
      if (link) link.hidden = true;
      input.hidden = false;
      document.addEventListener('pointerdown',finishOutside,true);
      input.focus();
      input.setSelectionRange(input.value.length,input.value.length);
    });
    function finish() {
      if (input.hidden) return;
      document.removeEventListener('pointerdown',finishOutside,true);
      const value = input.value.trim();
      const changed = value !== (notes[key] || '');
      notes[key] = value;
      input.hidden = true;
      text.hidden = false;
      refresh();
      if (changed) {
        save(storageKey + '-notes',notes);
        onUpdate?.(value);
        remember();
      }
    }
    function finishOutside(event) {
      if (!note.contains(event.target)) finish();
    }
    input.addEventListener('blur',finish);
    input.addEventListener('keydown',event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      finish();
    });
  }

  function restoreCuts(item, choices) {
    if (Array.isArray(savedCuts[item.key])) return savedCuts[item.key];
    const ordered = [...choices].sort((a,b) => Number(b.connection) - Number(a.connection) ||
      Number(Boolean(b.overnight)) - Number(Boolean(a.overnight)));
    const previous = legacySplits[item.key] || ordered.slice(0,1).map(choice => choice.key);
    let restored, priced;
    for (const choice of choices) {
      const prefix = item.key + '|' + choice.key;
      const old = ['left','right'].map(side => prices[prefix + '|' + side + '|trainline']);
      if (!old.some(value => value?.trim())) continue;
      priced ??= choice.key;
      ticketsFor(item.legs,[choice]).forEach(({route},index) => {
        if (old[index]) prices[portionKey(item,route)] ??= old[index];
      });
      if (previous.includes(choice.key) && (!restored || previous.indexOf(choice.key) < previous.indexOf(restored))) {
        restored = choice.key;
      }
    }
    if (restored || priced) return [restored || priced];
    const overnight = choices.filter(choice => choice.overnight).map(choice => choice.key);
    return overnight.length ? overnight : proposedCuts(item.legs,choices);
  }

  function pricedTickets(row) {
    return row.tickets.map(ticket => ({...ticket,price:storedPrice(ticket.key)}))
      .filter(({price}) => price !== null);
  }

  function bestResearchFare(entries,pricedKeys,search) {
    let lowest = Infinity;
    for (const item of entries) {
      if (item.pending) continue;
      const entire = fullKey(item);
      const wholeFare = storedPrice(entire);
      const hasSplitFare = pricedKeys.some(key => key !== entire && key.startsWith(item.key + '|'));
      if (wholeFare === null && !hasSplitFare) continue;
      if (!item.alternative && !matchesNightPreference(item.legs,search)) continue;
      lowest = Math.min(lowest,wholeFare ?? Infinity);
      if (!hasSplitFare) continue;
      const choices = splitChoices(item.legs,sameStation);
      const selected = restoreCuts(item,choices);
      const cuts = choices.filter(choice => selected.includes(choice.key));
      if (!cuts.length) continue;
      const fares = ticketsFor(item.legs,cuts).map(({route}) => storedPrice(portionKey(item,route)));
      if (fares.every(fare => fare !== null)) lowest = Math.min(lowest,fares.reduce((sum,fare) => sum + fare,0));
    }
    return Number.isFinite(lowest) ? lowest : null;
  }

  function fareSummary(item,row) {
    const fares = pricedTickets(row);
    const sum = fares.reduce((total,{price}) => total + price,0);
    const count = fares.length;
    const incomplete = Boolean(item.pending) || count < row.tickets.length;
    const price = item.pending ? null : count && !incomplete ? sum : storedPrice(fullKey(item));
    let partialCoverage = 0;
    let partialDistanceCoverage = null;
    if (price === null && count && !item.pending) {
      const totalTime = row.tickets.reduce((total,{rideTime}) => total + rideTime,0);
      if (totalTime) partialCoverage = fares.reduce((total,{rideTime}) => total + rideTime,0)/totalTime;
      const totalDistance = row.tickets.reduce((total,{rideDistance}) => total + rideDistance,0);
      if (Number.isFinite(totalDistance) && totalDistance > 0) {
        const coveredDistance = fares.reduce((total,{rideDistance}) => total + rideDistance,0);
        partialDistanceCoverage = coveredDistance/totalDistance;
      }
    }
    return {sum,count,incomplete,price,partialCoverage,partialDistanceCoverage};
  }

  function linePrice(item,index) {
    return fareSummary(item,rowNodes[index]).price;
  }

  function visibleEntry(key) {
    return state.entries.findIndex((item,index) => item.key === key && !rowNodes[index].card.hidden);
  }

  function showSelection(index) {
    for (const [position,row] of rowNodes.entries()) {
      row.element.setAttribute('aria-current',position === index);
      row.shortcut.setAttribute('aria-current',position === index);
    }
  }

  function goToJourney(index,focus = false) {
    const key = state.entries[index].key;
    if (selectedRouteKeys && !selectedRouteKeys.has(key)) overview.selectShortcut(key);
    if (rowNodes[index].card.hidden && routeShortcutKeys?.has(key)) {
      restoredForNavigation = key;
      applyFilter();
    }
    state.selected = index;
    showSelection(index);
    const row = rowNodes[index];
    row.element.scrollIntoView({block:'start'});
    if (focus) row.choose.focus({preventScroll:true});
  }

  function journeyLink(label,card,index) {
    const link = document.createElement('a');
    link.textContent = label;
    link.href = '#' + card.id;
    link.addEventListener('click',event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || (card.hidden && !routeShortcutKeys?.has(state.entries[index].key))) return;
      event.preventDefault();
      goToJourney(index,event.detail === 0);
    });
    return link;
  }

  function scrollShortcuts(direction) {
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    shortcuts.scrollBy({left:direction * shortcuts.clientWidth * .8,behavior});
  }

  function updateShortcutLayout() {
    const hasOverflow = shortcutTrack.offsetWidth > shortcutStrip.clientWidth;
    shortcutStrip.toggleAttribute('data-scrollable',hasOverflow);
    updateShortcutEdges();
  }

  function updateShortcutEdges() {
    const {scrollLeft,scrollWidth,clientWidth} = shortcuts;
    const overflow = scrollWidth - clientWidth;
    const showLeft = overflow > 1 && scrollLeft > 1;
    const showRight = overflow > 1 && overflow - scrollLeft > 1;
    shortcutLeft.hidden = !showLeft;
    shortcutRight.hidden = !showRight;
    let fadeLeft = 0;
    let fadeRight = 0;
    if (showLeft || showRight) {
      const viewport = shortcuts.getBoundingClientRect();
      for (const card of shortcutTrack.children) {
        const {left,right} = card.getBoundingClientRect();
        if (left >= viewport.right) break;
        if (showLeft && left < viewport.left && right > viewport.left) fadeLeft = right - viewport.left;
        if (showRight && left < viewport.right && right > viewport.right) fadeRight = viewport.right - left;
      }
    }
    shortcuts.style.setProperty('--shortcut-fade-left',fadeLeft + 'px');
    shortcuts.style.setProperty('--shortcut-fade-right',fadeRight + 'px');
  }

  function sharedRideKey(item) {
    const options = state.search.stationOptions;
    const city = options?.candidates?.[1]?.[options.selected?.[1] ?? 0];
    const last = item.legs.at(-1);
    if (!city?.groups || item.pending || !city.groups.some(stop => sameStation(stop,last.to)) ||
        item.legs.some(leg => leg.manual || !leg.tripId || !leg.from.stopId || !leg.to.stopId)) return null;
    return JSON.stringify(item.legs.map(leg => [leg.tripId,leg.from.stopId,leg.from.scheduledDeparture || leg.startTime,
      leg !== last ? [leg.to.stopId,leg.to.scheduledArrival || leg.endTime] : null]));
  }
  function servesBothArrivals(a,b) {
    const earlier = Date.parse(a.endTime) <= Date.parse(b.endTime) ? a : b;
    const later = earlier === a ? b : a;
    return !sameStation(earlier.to,later.to) && later.intermediateStops?.some(stop =>
      sameStation(stop,earlier.to) && !stop.cancelled && stop.dropoffType !== 'NOT_ALLOWED' &&
      Date.parse(stop.scheduledArrival || stop.arrival) === Date.parse(earlier.to.scheduledArrival || earlier.endTime));
  }
  function groupedShortcut(indexes) {
    const first = rowNodes[indexes[0]];
    const signature = indexes.join(',');
    if (first.arrivalGroup?.dataset.indexes === signature && first.arrivalGroup.isConnected && first.arrivalGroup.querySelector('.journey-shortcut')) return first.arrivalGroup;
    const group = document.createElement('div');
    group.className = 'arrival-shortcut ' + transferClass(first.changes);
    group.dataset.indexes = signature;
    const choose = node('select','',group);
    choose.setAttribute('aria-label','Choisir la gare de descente');
    for (const index of indexes) {
      const option = node('option','',choose);
      option.value = index;
      rowNodes[index].arrivalOption = option;
      updateArrivalOption(index);
    }
    function select(index) {
      choose.value = index;
      group.querySelector('.journey-shortcut')?.remove();
      group.insertBefore(rowNodes[index].shortcut,choose);
    }
    select(indexes.includes(state.selected) ? state.selected : indexes[0]);
    choose.addEventListener('change',() => {
      const index = Number(choose.value);
      select(index);
      updateShortcuts();
      goToJourney(index);
    });
    first.arrivalGroup = group;
    return group;
  }
  function updateArrivalOption(index) {
    const row = rowNodes[index];
    if (!row.arrivalOption) return;
    const leg = state.entries[index].legs.at(-1);
    row.arrivalOption.textContent = stationName(leg.to) + (row.routeFareLabel ? ' · ' + row.routeFareLabel : '');
  }
  function updateShortcuts() {
    const groups = [];
    const sameRides = new Map();
    for (const [index,item] of state.entries.entries()) {
      const row = rowNodes[index];
      if (routeShortcutKeys ? !routeShortcutKeys.has(item.key) || state.dismissals?.[item.key]?.dismissed : row.card.hidden) continue;
      const key = row.sharedRideKey;
      const candidates = sameRides.get(key) || [];
      const last = state.entries[index].legs.at(-1);
      const match = key && candidates.find(indexes => indexes.every(i => servesBothArrivals(state.entries[i].legs.at(-1),last)));
      if (match) match.push(index);
      else {
        const indexes = [index];
        groups.push(indexes);
        if (key) { candidates.push(indexes); sameRides.set(key,candidates); }
      }
    }
    const orderedShortcuts = groups.map(indexes => {
      if (indexes.length === 1) return {link:rowNodes[indexes[0]].shortcut,index:indexes[0]};
      indexes.sort((a,b) => compareJourneyTimes(state.entries[a],state.entries[b]));
      const link = groupedShortcut(indexes);
      const index = Number(link.querySelector('select').value);
      const level = rowNodes[index].rating?.level;
      if (level) link.dataset.ratingLevel = level;
      else link.removeAttribute('data-rating-level');
      return {link,index};
    });
    const score = index => rowNodes[index].rating?.score ?? -1;
    const completeFare = index => Number(rowNodes[index].shortcut.dataset.completeFare ?? Infinity);
    orderedShortcuts.sort((a,b) => score(b.index) - score(a.index) ||
      completeFare(a.index) - completeFare(b.index) ||
      compareJourneyTimes(state.entries[a.index],state.entries[b.index]) || a.index-b.index);
    const links = orderedShortcuts.map(({link}) => link);
    shortcutStrip.hidden = !links.length && resetShortcuts.hidden;
    links.push(resetShortcuts);
    const {children} = shortcutTrack;
    if (children.length === links.length && links.every((link,index) => children[index] === link)) return;
    const focused = document.activeElement;
    const left = shortcuts.scrollLeft;
    shortcutTrack.replaceChildren(...links);
    if (links.some(link => link.contains(focused))) focused.focus({preventScroll:true});
    shortcuts.scrollLeft = left;
    updateShortcutLayout();
  }

  function sortRows(newCards) {
    const {key, descending} = state.sort || defaultSort;
    const order = state.entries.map((item,index) => {
      let value;
      if (key === 'departure') value = Date.parse(item.legs[0].startTime);
      if (key === 'duration') value = item.minutes;
      if (key === 'changes') value = rowNodes[index].changes;
      if (key === 'trainline') value = linePrice(item,index);
      return {index,value};
    });
    order.sort((a,b) => {
      if (a.value === null) return b.value === null ? a.index-b.index : 1;
      if (b.value === null) return -1;
      return (descending ? b.value-a.value : a.value-b.value) || a.index-b.index;
    });
    orderedIndexes = order.map(({index}) => index);
    let next = null;
    for (const {index} of order.reverse()) {
      const card = rowNodes[index].card;
      if (!newCards || newCards.has(card)) table.insertBefore(card,next);
      next = card;
    }
    for (const button of sortButtons) {
      const active = button.dataset.sort === key;
      button.setAttribute('aria-pressed',active);
      if (active) button.setAttribute('aria-description',descending ? 'Ordre décroissant' : 'Ordre croissant');
      else button.removeAttribute('aria-description');
      button.querySelector('span').textContent = active && descending ? '▼' : '▲';
    }
  }

  for (const button of sortButtons) button.addEventListener('click', () => {
    if (!state) return;
    const key = button.dataset.sort;
    const currentSort = state.sort || defaultSort;
    state.sort = {key, descending:currentSort.key === key && !currentSort.descending};
    sortRows();
    applyFilter();
    if (state.entries.length) save(storageKey,state);
  });

  function updateStayTotal(row,trainPrice) {
    if (!row.stayTotal) return;
    const nights = [...row.nightPrices.values()].map(({key}) => storedPrice(key));
    const complete = trainPrice !== null && nights.every(price => price !== null);
    row.stayTotal.hidden = !complete;
    if (complete) {
      const total = nights.reduce((sum,amount) => sum + amount,trainPrice);
      row.stayTotalAmount.textContent = '= ' + shortcutPriceFormat.format(total / 100);
    }
  }

  function updateShortcutLabel(row) {
    row.shortcut.setAttribute('aria-label',row.shortcutBaseLabel +
      (row.rating ? ' · Note ' + row.rating.note : ''));
  }

  function scheduleJourneyRatings() {
    if (ratingScheduled || panel.hidden || !state.entries.some((item,index) =>
      !item.pending && (!rowNodes[index].rating || rowNodes[index].ratedFareKey !== rowNodes[index].ratingFareKey))) return;

    ratingScheduled = true;
    requestAnimationFrame(() => {
      const rate = async () => {
        try {
          ratingModule ??= import('./journey-rating.js?v=5');
          const {rateJourney} = await ratingModule;
          if (panel.hidden) return;
          for (const [index,item] of state.entries.entries()) {
            const row = rowNodes[index];
            if (item.pending || row.rating && row.ratedFareKey === row.ratingFareKey) continue;
            const rating = rateJourney(item,{...row.ratingFare,changes:row.changes,
              localDateTime,distanceKm,ratingFareType});
            if (!row.rating) {
              const details = node('details','',row.element.cells[0]);
              details.className = 'journey-rating';
              row.ratingSummary = node('summary','',details);
              row.ratingDetail = node('small','',details);
            }
            row.rating = rating;
            row.ratedFareKey = row.ratingFareKey;
            row.shortcut.dataset.ratingLevel = rating.level;
            row.element.dataset.ratingLevel = rating.level;
            row.ratingSummary.textContent = 'Note ' + rating.note;
            row.ratingDetail.textContent = rating.detail;
            row.shortcut.title = rating.note + ' · ' + rating.detail +
              ' · Appui prolongé ou touche Espace pour modifier le favori';
            updateShortcutLabel(row);
          }
          updateShortcuts();
        } catch (error) {
          console.warn('Note des trajets indisponible',error);
        } finally {
          ratingScheduled = false;
        }
      };
      if (window.requestIdleCallback) requestIdleCallback(rate,{timeout:250});
      else setTimeout(rate,0);
    });
  }

  function updatePriceLabels(refreshMap = true) {
    const fares = state.entries.map((item,index) => fareSummary(item,rowNodes[index]));
    const values = fares.map(({price},index) => rowNodes[index].card.hidden ? null : price)
      .filter(value => value !== null);
    const lowest = values.length > 1 ? Math.min(...values) : null;
    for (const [index,{sum,count,incomplete,price,partialCoverage,partialDistanceCoverage}] of fares.entries()) {
      const row = rowNodes[index];
      row.total.hidden = count === 0;
      row.total.toggleAttribute('data-incomplete',incomplete);
      updateStayTotal(row,price);
      const showCalculated = count > 0 && !incomplete && !row.wholeFare.input.value.trim();
      row.wholeFare.input.toggleAttribute('data-calculated',showCalculated);
      row.wholeFare.display.setAttribute('aria-hidden',String(!showCalculated));
      row.totalAmount.hidden = showCalculated;
      if (count) {
        const formatted = priceFormat.format(sum / 100);
        if (showCalculated) row.wholeFare.display.textContent = formatted;
        else row.totalAmount.textContent = formatted + (incomplete ? '*' : '');
        row.totalLabel.textContent = incomplete
          ? 'Prix incomplet · ' + count + ' sur ' + row.tickets.length
          : 'Total · ' + row.tickets.length + ' billets';
      }
      row.lowest.textContent = lowest !== null && price === lowest
        ? 'Moins cher parmi les prix affichés (' + shortcutPriceFormat.format(price / 100) + ')' : '';
      const amount = price ?? (count ? sum : state.entries[index].pending ? storedPrice(fullKey(state.entries[index])) : null);
      const formatted = amount === null ? '' : shortcutPriceFormat.format(amount / 100);
      const partial = price === null && amount !== null;
      if (price === null) row.shortcut.removeAttribute('data-complete-fare');
      else row.shortcut.setAttribute('data-complete-fare',price);
      row.routeFareLabel = partial ? '(' + formatted + ')' : formatted;
      const coverage = partial ? Math.min(99,Math.round(partialCoverage*100)) : 100;
      const coverageLabel = partial && partialCoverage > 0 ? ' · ' + coverage + ' % du temps à bord couvert' : '';
      const fareLabel = formatted ? (partial ? 'Prix partiel ' : 'Prix ') + formatted + coverageLabel : '';
      row.shortcutFare.hidden = amount === null;
      row.shortcutFare.title = fareLabel;
      row.shortcutFare.style.setProperty('--fare-progress',coverage + '%');
      const rounded = amount === null ? null : Math.round(amount / 100);
      row.shortcutFareAmount.textContent = rounded === null ? '' : shortcutPriceFormat.format(rounded);
      row.shortcutFareAmount.toggleAttribute('data-wide',rounded >= 1000);
      updateArrivalOption(index);
      row.ratingFare = {price,partialPrice:partial && count ? sum : null,partialCoverage,partialDistanceCoverage};
      row.ratingFareKey = price ?? (count ? [sum,partialCoverage,partialDistanceCoverage].join('|') : null);
      row.shortcutBaseLabel = row.shortcutLabel + (notes[favoriteKey(state.entries[index])] ? ' · Favori' : '') +
        (fareLabel ? ' · ' + fareLabel : '');
      updateShortcutLabel(row);
      row.refreshRecap();
    }
    updateShortcuts();
    scheduleJourneyRatings();
    if (refreshMap) updateOverview();
  }

  function updateOverview() {
    const items = state.entries.filter((item,index) => rowNodes[index].visibleWithoutRoute);
    overview.update(items,searchIdentity(state.search));
  }

  function setCuts(item,row,keys,focusChoice) {
    row.alternativeRequest?.abort();
    row.cutKeys = keys;
    savedCuts[item.key] = keys;
    save(storageKey + '-cuts',savedCuts);
    renderTicketPlan(item,row);
    updatePriceLabels();
    updateResearchLists();
    requestAnimationFrame(() => alignTicketPrices(row.card));
    remember();
    if (state.sort?.key === 'trainline') {
      sortRows();
      applyFilter();
    }
    if (focusChoice) {
      const control = row.itinerary.querySelector('[data-cut="' + focusChoice + '"]');
      control?.focus({preventScroll:true});
    }
  }

  function toggleCut(item,row,key) {
    const keys = row.cutKeys.includes(key) ? row.cutKeys.filter(cut => cut !== key) : [...row.cutKeys,key];
    setCuts(item,row,keys,key);
  }

  function cutButton(parent,item,row,choice,selected = false) {
    const action = selected ? 'Réunir' : 'Découper';
    const button = node('button',action,parent);
    button.type = 'button';
    button.className = 'cut-toggle';
    button.dataset.cut = choice.key;
    button.setAttribute('aria-pressed',selected);
    const station = stationName(choice.station);
    button.setAttribute('aria-label',action + ' les billets à ' + station);
    if (selected && choice.overnight) {
      button.title = 'Rechercher la suite le jour même';
      const message = node('small','',parent);
      message.className = 'same-day-status';
      message.setAttribute('role','status');
      button.addEventListener('click', () => reuniteOvernight(item,row,choice,button,message));
      return;
    }
    if (!selected && item.overnightOrigin?.cut === choice.key) {
      button.title = 'Revenir au trajet avec nuit sur place';
      button.addEventListener('click', () => restoreOvernight(item,row,choice));
      return;
    }
    explainTicketAction(button,selected ? ticketHelp.join : ticketHelp.split);
    button.addEventListener('click', () => toggleCut(item,row,choice.key));
  }

  async function reuniteOvernight(item,row,choice,button,message) {
    row.alternativeRequest?.abort();
    const controller = new AbortController();
    row.alternativeRequest = controller;
    const {signal} = controller;
    const deadline = setTimeout(() => controller.abort('timeout'),searchTimeout);
    const criteria = state.search;
    button.disabled = true;
    message.textContent = 'Recherche pour le jour même…';
    try {
      const journey = await findSameDay(item.legs,choice.index,criteria,state.filter,signal);
      if (signal.aborted || state.search !== criteria || panel.hidden) return;
      if (!journey || journey.night) {
        message.textContent = 'Aucune suite trouvée le jour même.';
        return;
      }
      const prefix = item.legs.slice(0,choice.index + 1);
      retainAlternative(item,row,{journey},{prefix,suffix:[]});
      savedCuts[journey.key] = savedCuts[journey.key].filter(key => key !== choice.key);
      journey.overnightOrigin = {key:item.key,cut:choice.key};
      save(storageKey + '-cuts',savedCuts);
      save(storageKey + '-prices',prices);
      save(storageKey + '-notes',notes);
      message.textContent = '';
      addEntries([journey],state.notice);
      const index = visibleEntry(journey.key);
      if (index !== -1) goToJourney(index,true);
      save(storageKey,state);
      remember();
    } catch (error) {
      if (!signal.aborted) message.textContent = error.message;
    } finally {
      clearTimeout(deadline);
      if (signal.reason === 'timeout') message.textContent = 'Recherche arrêtée après 10 secondes.';
      button.disabled = false;
    }
  }

  function restoreOvernight(item,row,choice) {
    const index = state.entries.findIndex(entry => entry.key === item.overnightOrigin.key);
    if (index === -1) {
      toggleCut(item,row,choice.key);
      return;
    }
    const original = state.entries[index];
    const target = rowNodes[index];
    if (!target.cutKeys.includes(choice.key)) setCuts(original,target,[...target.cutKeys,choice.key]);
    if (target.card.hidden) {
      original.alternative = true;
      updateAlternativeLabel(original,target.alternativeLabel);
      applyFilter();
    }
    goToJourney(index,true);
    save(storageKey,state);
  }

  function retainAlternative(item,row,{journey,afterIndex,keepsSuffix},{prefix,suffix,suffixIndex}) {
    const choices = splitChoices(journey.legs,sameStation);
    if (!Array.isArray(savedCuts[journey.key])) {
      const previousCuts = row.choices.filter(choice => row.cutKeys.includes(choice.key));
      savedCuts[journey.key] = choices.filter(choice => {
        const {index,stop} = choice;
        if (!stop && (index === prefix.length - 1 || (suffix.length && index === afterIndex - 1))) return true;
        if (index < prefix.length) return previousCuts.some(cut => cut.key === choice.key);
        if (!keepsSuffix || index < afterIndex) return false;
        return previousCuts.some(cut => cut.index === suffixIndex + index - afterIndex && cut.stop === stop);
      }).map(choice => choice.key);
    }
    retainAlternativeFares(item,journey,choices);
  }

  function retainAlternativeFares(item,journey,choices) {
    const cuts = choices.filter(choice => savedCuts[journey.key].includes(choice.key));
    for (const part of ticketsFor(journey.legs,cuts)) {
      const previous = portionKey(item,part.route);
      const next = portionKey(journey,part.route);
      if (prices[previous]) prices[next] ??= prices[previous];
      if (notes[previous]) notes[next] ??= notes[previous];
    }
    journey.alternative = true;
  }

  function requestedTimeInput(form,label) {
    const input = node('input','',node('label',label,form));
    input.className = 'alternative-time';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.placeholder = '--:--';
    input.pattern = '(?:[01][0-9]|2[0-3]):[0-5][0-9]';
    input.title = 'Saisir une heure au format HH:MM';
    input.addEventListener('input', () => {
      const digits = input.value.replace(/[^0-9]/g,'');
      const formatted = digits.replace(/^([0-9]{2})([0-9])/,'$1:$2');
      if (input.value === formatted) return;
      const digitsBeforeCursor = input.value.slice(0,input.selectionStart).replace(/[^0-9]/g,'').length;
      input.value = formatted;
      const cursor = digitsBeforeCursor + Number(digitsBeforeCursor > 2);
      input.setSelectionRange(cursor,cursor);
    });
    return input;
  }

  function renderAlternatives(parent,item,row,part,number,fare) {
    const scope = alternativeSection(item.legs,part);
    const {from,to} = part.route;
    const details = node('details','',parent);
    details.className = 'alternatives';
    const summary = node('summary','Alternatives · billet ' + (number || 'entier'),details);
    explainTicketAction(summary,ticketHelp.alternative);
    const form = node('form','',details);
    form.className = 'alternative-form';
    const stations = node('p','',form);
    stations.className = 'alternative-origin';
    let shownFrom = from, shownTo = to;
    function showPlaces(origin,destination) {
      shownFrom = origin; shownTo = destination;
      const route = stationName(origin) + ' → ' + stationName(destination);
      stations.textContent = route;
      form.setAttribute('aria-label','Alternatives · ' + route);
    }
    showPlaces(from,to);
    let places;
    function resolvePlaces() {
      if (!places) {
        const controller = new AbortController();
        const deadline = setTimeout(() => controller.abort(),searchTimeout);
        places = alternativePlaces(scope,state.search,controller.signal).then(([origin,destination]) => {
          showPlaces(origin,destination);
          return [origin,destination];
        }).finally(() => clearTimeout(deadline));
      }
      return places;
    }
    const departure = requestedTimeInput(form,'Départ exact');
    const arrival = requestedTimeInput(form,'Arrivée exacte');
    const requested = input => details.open && input.validity.valid ? input.value : '';
    const showTimes = () => fare.showRequestedTimes(requested(departure),requested(arrival));
    form.addEventListener('input',showTimes);
    details.addEventListener('toggle',() => {
      showTimes();
      if (details.open) resolvePlaces();
    });
    let direct, via;
    if (changesIn(scope.section) === 0) {
      const label = node('label','Via',form);
      label.className = 'alternative-via';
      via = node('input','',label);
      via.type = 'search';
      via.name = 'station-search-via';
      via.placeholder = 'Gare de correspondance';
      via.autocomplete = 'off';
    } else {
      const label = node('label','',form);
      label.className = 'check';
      direct = node('input','',label);
      direct.type = 'checkbox';
      label.append('Direct');
    }
    const button = node('button','Rechercher',form);
    button.type = 'submit';
    const output = node('div','',details);
    const manual = node('button','Ajouter cet horaire',form);
    manual.type = 'button';
    manual.hidden = true;
    form.addEventListener('input',() => { manual.hidden = !(requested(departure) && requested(arrival)); });
    manual.addEventListener('click',() => {
      try {
        row.alternativeRequest?.abort();
        const option = makeManualOption(scope,state.search,shownFrom,shownTo,departure.value,arrival.value,via?.value.trim() || '');
        const {journey} = option;
        retainAlternative(item,row,option,scope);
        save(storageKey + '-cuts',savedCuts);
        save(storageKey + '-prices',prices);
        save(storageKey + '-notes',notes);
        addEntries([journey],state.notice);
        const index = state.entries.findIndex(entry => entry.key === journey.key);
        goToJourney(index,true);
        remember();
        if (state.entries[index].pending) rowNodes[index].resume?.click();
      } catch (error) { output.textContent = error.message; }
    });
    output.className = 'alternative-result';
    output.setAttribute('role','status');
    form.addEventListener('submit',async event => {
      event.preventDefault();
      row.alternativeRequest?.abort();
      const controller = new AbortController();
      row.alternativeRequest = controller;
      const {signal} = controller;
      const deadline = setTimeout(() => controller.abort('timeout'),searchTimeout);
      const criteria = state.search;
      const viaQuery = via?.value.trim();
      const request = {departure:departure.value,arrival:arrival.value,direct:direct?.checked ?? !(viaQuery || departure.value || arrival.value),
        viaQuery,places:resolvePlaces()};
      // Un horaire déjà présent reste lui aussi visible dès qu'il est choisi.
      if ((request.departure || request.arrival) && !viaQuery &&
          (!request.direct || changesIn(scope.section) === 0)) {
        const first = scope.section[0], last = scope.section.at(-1);
        const dep = localDateTime(new Date(first.startTime),first.from.tz).time;
        const arr = localDateTime(new Date(last.endTime),last.to.tz).time;
        if ((!request.departure || request.departure === dep) && (!request.arrival || request.arrival === arr)) {
          item.alternative = true;
          updateAlternativeLabel(item,row.alternativeLabel);
          applyFilter();
          save(storageKey,state);
          remember();
        }
      }
      button.disabled = true;
      output.textContent = 'Recherche des alternatives…';
      try {
        const options = await findAlternatives(scope,criteria,request,signal);
        if (signal.aborted || state.search !== criteria || panel.hidden) return;
        if (!options.length) {
          output.textContent = viaQuery ? 'Aucun autre trajet trouvé avec une correspondance à cette gare.'
            : 'Aucun autre train trouvé pour ces horaires.';
          return;
        }
        for (const option of options) retainAlternative(item,row,option,scope);
        save(storageKey + '-cuts',savedCuts);
        save(storageKey + '-prices',prices);
        save(storageKey + '-notes',notes);
        addEntries(options.map(option => option.journey),state.notice);
        remember();
        output.textContent = options.length === 1 ? '1 alternative ajoutée' : options.length + ' alternatives ajoutées';
        const list = node('ul','',output);
        for (const {journey,first,last} of options) {
          const index = state.entries.findIndex(entry => entry.key === journey.key);
          let times = ticketTimes(first.startTime,first.from,last.endTime,last.to,criteria.day);
          if (!sameStation(first.from,from) || !sameStation(last.to,to)) {
            times += ' · ' + stationName(first.from) + ' → ' + stationName(last.to);
          }
          node('li','',list).append(journeyLink(times,rowNodes[index].card,index));
        }
      } catch (error) {
        if (!signal.aborted) output.textContent = error.message;
      } finally {
        clearTimeout(deadline);
        if (signal.reason === 'timeout') output.textContent = 'Le calcul des alternatives a expiré.';
        showRateLimit(output,signal);
        button.disabled = false;
      }
    });
  }

  function bookingUrl(city,checkin,checkout,zone) {
    const days = (Date.parse(checkin) - Date.parse(currentDay(zone))) / 86400000;
    if (days < 0 || checkout <= checkin) return null;
    const filters = ['oos=1','review_score=80','price=EUR-min-45-1'];
    if (days > 3) filters.splice(2,0,'fc=2');
    const url = new URL('https://www.booking.com/searchresults.fr.html');
    url.search = new URLSearchParams({tmpl:'searchresults',ss:city,checkin,checkout,
      group_adults:'1',no_rooms:'1',order:'price',nflt:filters.join(';')});
    if (days <= 3) url.searchParams.set('shortcut','1');
    return url;
  }

  function renderOvernightStay(item,row,parent,transfer) {
    const night = node('strong','',parent);
    night.className = 'night-icon';
    const caption = node('span','',night);
    stationText(caption,transfer.from,name => 'Nuit à ' + name);
    const from = transfer.from;
    const station = trainlineStation(sellerStation(from.name),from);
    const sellerCity = station?.city ? station : null;
    overnightCity(from,state.search,sellerCity).then(city => {
      if (!city || !night.isConnected) return;
      transfer.lodgingCity = city.display;
      const label = 'Nuit à ' + city.display;
      const zone = from.tz || transfer.to.tz;
      const checkin = localDateTime(new Date(item.legs[transfer.legIndex - 1].endTime),zone).day;
      const checkout = localDateTime(new Date(item.legs[transfer.legIndex].startTime),zone).day;
      const href = bookingUrl(city.name,checkin,checkout,zone);
      if (!href) caption.replaceWith(document.createTextNode(label));
      else {
        const link = node('a',label,night);
        link.className = 'booking-night';
        link.href = href;
        link.title = 'Rechercher un hébergement sur Booking.com';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        caption.remove();
        const price = row.nightPrices.get(transfer.legIndex);
        const openStay = event => {
          if (event.type === 'auxclick' && event.button !== 1) return;
          const refreshed = bookingUrl(city.name,checkin,checkout,zone);
          if (!refreshed) {
            event.preventDefault();
            return;
          }
          link.href = refreshed;
          price?.reveal();
        };
        link.addEventListener('click',openStay,true);
        link.addEventListener('auxclick',openStay,true);
      }
      row.refreshRecap();
    });
  }

  function createNightPrice(item,transfer,onUpdate) {
    const key = lodgingKey(item,transfer);
    const control = document.createElement('div');
    control.className = 'night night-price';
    control.hidden = !Object.hasOwn(prices,key) && !notes[key];
    const priceLabel = node('label','Prix de la nuit',control);
    const amount = node('span','',priceLabel);
    amount.className = 'night-price-amount';
    const input = node('input','',amount);
    input.className = 'night-price-input';
    input.inputMode = 'decimal';
    input.setAttribute('aria-label','Prix de la nuit sur place en euros');
    input.value = prices[key] || '';
    node('span','€',amount).setAttribute('aria-hidden','true');
    renderFareNote(control,key,'Hébergement',{prompt:'Nom ou lien',linkLabel:'Lien hébergement',onUpdate});

    function reveal() {
      if (!control.hidden) return;
      control.hidden = false;
      prices[key] ??= '';
      save(storageKey + '-prices',prices);
    }

    function refresh() {
      const amount = storedPrice(key);
      input.setAttribute('aria-invalid',Boolean(input.value.trim() && amount === null));
    }
    refresh();
    input.addEventListener('input',() => {
      prices[key] = input.value.trim();
      refresh();
      save(storageKey + '-prices',prices);
      onUpdate();
      remember();
    });
    return {key,control,reveal};
  }

  function renderTransfer(item,row,parent,transfer,choice,selected = false) {
    const price = transfer.overnight ? row.nightPrices.get(transfer.legIndex) : null;
    const overnightRow = price && selected ? node('div','',parent) : null;
    if (overnightRow) overnightRow.className = 'overnight-ticket-row';
    const group = node('div','',overnightRow || parent);
    group.className = 'transfer-step' + (selected && !overnightRow ? ' ticket-cut' : '');
    if (transfer.overnight) renderOvernightStay(item,row,group,transfer);
    if (!transfer.overnight || transfer.stationChange) {
      const label = node('strong','',group);
      const prefix = transfer.stationChange ? 'Changement de gare · ' : 'Changer à ';
      stationText(node('span','',label),transfer.from,name => prefix + name);
      if (transfer.stationChange) stationText(node('span','',label),transfer.to,name => ' → ' + name);
      if (!transfer.overnight) {
        label.append(' · ');
        node('span',transfer.wait + (transfer.stationChange ? ' disponibles' : ''),label).className = 'transfer-duration';
      }
      if (transfer.cityOnly) label.append(' · Gare à confirmer');
      if (transfer.stationTravelTime) label.append(' · Transfert ' + transfer.stationTravelTime);
      const origin = item.connectionOrigin;
      if (origin?.index === choice.index && state.entries.some(entry => entry.key === origin.key)) {
        const back = node('button','Revenir corresp.',label);
        back.type = 'button';
        back.className = 'connection-return';
        back.title = 'Revenir à la correspondance précédente';
        back.setAttribute('aria-label',back.title);
        back.addEventListener('click',() => {
          const index = state.entries.findIndex(entry => entry.key === origin.key);
          if (index < 0) return;
          if (rowNodes[index].card.hidden) {
            restoredForNavigation = origin.key;
            if (state.dismissals?.[origin.key]?.dismissed) changeDismissal(origin.key,false);
            else applyFilter();
          }
          goToJourney(index,true);
          save(storageKey,state);
          remember();
        });
      }
    }
    cutButton(group,item,row,choice,selected);
    if (!selected) {
      const divider = node('span','',group);
      divider.className = 'transfer-divider';
      divider.setAttribute('aria-hidden','true');
    }
    if (overnightRow) {
      node('div','',overnightRow).append(price.control);
    } else if (price) {
      group.append(price.control);
    }
  }

  function rideStop(parent, place, when, kind) {
    const stop = node('div','',parent);
    stop.className = 'ride-stop ride-' + kind;
    if (when) {
      const clock = node('span','',stop);
      clock.className = 'ride-clock';
      node('strong',when.time,clock);
      if (when.date) node('small',when.date,clock);
      node('span',' · ',stop).setAttribute('aria-hidden','true');
    } else {
      stop.classList.add('ride-stop-no-time');
    }
    const content = node('span','',stop);
    const station = node('span','',content);
    station.className = 'ride-station';
    stationText(station,place);
    return content;
  }

  const manualNumberKey = leg => JSON.stringify(['manual-train',leg.tripId]);
  function manualReference(leg) {
    const number = notes[manualNumberKey(leg)];
    return leg.displayName + (number ? ' · ' + number : '');
  }
  function editManualReference(leg,parent) {
    const key = manualNumberKey(leg);
    const button = node('button',manualReference(leg),parent);
    button.type = 'button';
    button.className = 'manual-reference';
    button.dataset.referenceKey = key;
    button.title = 'Modifier le numéro de train';
    button.addEventListener('click',() => {
      button.hidden = true;
      const input = node('input','',parent);
      input.className = 'manual-number';
      input.placeholder = 'Numéro de train';
      input.setAttribute('aria-label',input.placeholder);
      const previous = notes[key] || '';
      input.value = previous;
      input.addEventListener('input',saveNumber);
      input.addEventListener('keydown',event => {
        if (event.key === 'Escape') { input.value = previous; saveNumber(); }
        if (['Enter','Escape'].includes(event.key)) { event.preventDefault(); input.blur(); button.focus(); }
      });
      function saveNumber() {
        const value = input.value.trim();
        if (value) notes[key] = value;
        else delete notes[key];
        save(storageKey + '-notes',notes);
        for (const other of document.querySelectorAll('.manual-reference')) {
          if (other.dataset.referenceKey === key) other.textContent = manualReference(leg);
        }
        for (const entry of rowNodes) entry.refreshRecap();
      }
      function commit() {
        saveNumber();
        input.remove();
        button.hidden = false;
      }
      input.addEventListener('blur',commit,{once:true});
      input.focus();
    });
  }
  function renderRide(info,part,route,item,row) {
    const service = node('div','',route);
    service.className = 'ride-line';
    const index = part.first + info.legIndex;
    const reference = node('div','',service);
    reference.className = 'ride-reference';
    service.style.setProperty('--ride-color',row.trainColors[index]);
    const leg = part.route.legs[info.legIndex];
    if (leg.manual) editManualReference(leg,reference);
    else node('strong',info.reference,reference);
    if (info.category) {
      const category = node('small','',reference);
      category.className = 'ride-category';
      category.append(categoryMark(info.category));
    }
    const via = part.route.legs[info.legIndex].manualVia;
    if (via) node('small','via ' + via,reference).className = 'ride-category';
    rideStop(service,info.from,info.departureTime,'departure');
    rideStop(service,info.to,info.arrivalTime,'arrival');
    const next = row.choiceByKey.get('change-' + index);
    if (info.legIndex + 1 < part.route.legs.length && next && !next.connection) cutButton(service,item,row,next);

    const stops = part.route.legs[info.legIndex].intermediateStops || [];
    const first = info.legIndex === 0 && part.firstStop ? stops.indexOf(part.firstStop) + 1 : 0;
    const last = info.legIndex === part.route.legs.length - 1 && part.cut?.stop ? stops.indexOf(part.cut.stop) : stops.length;
    const intermediate = stops.slice(first,last);
    if (!intermediate.length) return;
    const details = node('details','',service);
    details.className = 'ride-stops';
    node('summary',intermediate.length + (intermediate.length === 1 ? ' arrêt intermédiaire' : ' arrêts intermédiaires'),details);
    function populateStops() {
      if (details.querySelector('ul')) return;
      const list = node('ul','',details);
      list.className = 'stops';
      for (const [offset,stop] of intermediate.entries()) {
        const line = node('li','',list);
        const instant = [stop.departure,stop.arrival,stop.scheduledDeparture,stop.scheduledArrival]
          .find(value => Number.isFinite(Date.parse(value)));
        const place = stop.tz ? stop : {...stop,tz:info.from.tz};
        const when = instant && journeyTime(instant,place,state.search.day);
        const content = rideStop(line,stop,when,'intermediate');
        renderCreateConnection(item,row,content,{index,stop},{label:'Corresp. ici',output:line});
        const choice = row.choiceByKey.get('stop-' + index + '-' + (first + offset));
        if (choice) cutButton(content,item,row,choice);
        const restriction = stop.cancelled ? 'Arrêt supprimé' : stopRestriction(stop);
        if (restriction) node('small',restriction,content).className = 'stop-restriction';
      }
    }
    details.open = row.openStops.has(index);
    if (details.open) populateStops();
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) {
        row.openStops.add(index);
        populateStops();
      } else {
        row.openStops.delete(index);
        if (row.connectionSearch && details.contains(row.connectionSearch.button)) closeConnectionSearch(row);
      }
    });
  }

  function renderSequence(item,row,part,parent) {
    const route = node('div','',parent);
    route.className = 'journey-meta route-sequence';
    for (const info of journeySequence(part.route.legs,state.search.day)) {
      if (info.kind === 'transfer') {
        const index = part.first + info.legIndex - 1;
        renderTransfer(item,row,route,row.transfers.get(index),row.choiceByKey.get('change-' + index));
        continue;
      }
      const previous = row.transfers.get(part.first + info.legIndex - 1);
      if (previous?.overnight && (info.legIndex > 0 || !part.firstStop)) {
        const leg = part.route.legs[info.legIndex];
        const {day} = localDateTime(new Date(leg.startTime),leg.from.tz);
        const formatter = day.slice(0,4) === state.search.day.slice(0,4) ? longDate : longDateWithYear;
        const date = node('time',formatTravelDate(new Date(day),formatter),route);
        date.className = 'journey-night-date';
        date.dateTime = day;
      }
      renderRide(info,part,route,item,row);
    }
  }

  function createRecap(tools,item,row) {
    const toggle = node('button','Récapitulatif',tools);
    toggle.type = 'button';
    toggle.className = 'recap-toggle';
    toggle.setAttribute('aria-expanded','false');
    const panel = node('div','',row.summary);
    panel.className = 'journey-recap';
    panel.id = row.card.id + '-recap';
    panel.hidden = true;
    toggle.setAttribute('aria-controls',panel.id);
    const recap = node('table','',panel);
    const caption = node('caption',ticketRelation(ticket(item.legs),true) + ' · ' +
      formatTravelDate(new Date(state.search.day),longDateWithYear),recap);
    const headings = node('tr','',node('thead','',recap));
    for (const label of ['Départ','Arrivée','Prix']) node('th',label,headings).scope = 'col';
    const body = node('tbody','',recap);
    const actions = node('div','',panel);
    actions.className = 'recap-actions';
    const calendar = node('button','Ajouter au calendrier',actions);
    const copyTime = node('button','Copier l’horaire',actions);
    calendar.type = copyTime.type = 'button';
    calendar.addEventListener('click',() => {
      const event = calendarEvent(item,stationName,localDateTime);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([event.content],{type:'text/calendar;charset=utf-8'}));
      link.download = 'trajet-'+event.day+'.ics';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href),60000);
    });
    copyTime.addEventListener('click',async () => {
      const {text} = calendarEvent(item,stationName,localDateTime);
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = 'Horaire copié.';
      } catch {
        plain.textContent = text;
        plain.hidden = false;
        const range = document.createRange();
        range.selectNodeContents(plain);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        status.textContent = 'Horaire sélectionné. Copier avec la commande du navigateur.';
      }
    });
    const tableButton = node('button','Copier le tableau',actions);
    const textButton = node('button','Copier le texte',actions);
    tableButton.type = textButton.type = 'button';
    const status = node('small','',panel);
    status.setAttribute('role','status');
    const plain = node('pre','',panel);
    plain.hidden = true;

    const fareText = amount => amount === null ? '' : shortcutPriceFormat.format(amount / 100);
    const stopText = (place,{time,date}) => (date ? date + ' à ' : '') + time + ' · ' + stationName(place);
    const transferText = transfer => {
      const {from,to,overnight,stationChange,wait,stationTravelTime} = transfer;
      const lines = [];
      if (overnight) lines.push('Nuit à ' + (transfer.lodgingCity || stationName(from)));
      if (stationChange) lines.push('Changement de gare · ' + stationName(from) + ' → ' + stationName(to) +
        (stationTravelTime ? ' · Transfert ' + stationTravelTime : ''));
      else if (!overnight) lines.push('Changer à ' + stationName(from));
      if (transfer.cityOnly) lines.push('Gare à confirmer');
      return lines.join(' · ') + (overnight ? '' : ' · ' + wait);
    };

    function buildRecap(tableBody) {
      tableBody?.replaceChildren();
      const lines = [caption.textContent];
      const nights = [];
      const cuts = row.choices.filter(choice => row.cutKeys.includes(choice.key));
      const parts = ticketsFor(item.legs,cuts);
      const addNote = (label,price = '',includePriceInText = true) => {
        if (tableBody) {
          const tr = node('tr','',tableBody);
          tr.className = 'recap-note';
          node('td',label,tr).colSpan = 2;
          node('td',price,tr);
        }
        lines.push(price && includePriceInText ? label + ' · ' + price : label);
      };
      const addTransfer = transfer => {
        const key = transfer.overnight ? lodgingKey(item,transfer) : null;
        const amount = key ? fareText(storedPrice(key)) : '';
        addNote(transferText(transfer),amount,false);
        const lodging = key && notes[key];
        if (lodging) {
          if (tableBody) {
            const detail = node('tr','',tableBody);
            detail.className = 'recap-note recap-lodging';
            const cell = node('td','Hébergement · ',detail);
            cell.colSpan = 3;
            const url = noteUrl(lodging);
            if (url) {
              const link = node('a',lodging,cell);
              link.href = url;
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
            } else cell.append(lodging);
          }
          nights.push('Hébergement · ' + lodging);
        }
        if (amount) nights.push('Nuit sur place · ' + (transfer.lodgingCity || stationName(transfer.from)) + ' · ' + amount);
      };
      for (const [index,part] of parts.entries()) {
        const key = cuts.length ? portionKey(item,part.route) : fullKey(item);
        if (!tableBody && cuts.length) lines.push('','Billet ' + (index + 1) + '/' + parts.length);
        for (const info of journeySequence(part.route.legs,state.search.day)) {
          if (info.kind === 'transfer') {
            addTransfer(row.transfers.get(part.first + info.legIndex - 1) || info);
            continue;
          }
          const leg = part.route.legs[info.legIndex];
          if (leg.manual) addNote(manualReference(leg) + (leg.manualVia ? ' via ' + leg.manualVia : ''));
          const from = stopText(info.from,info.departureTime);
          const arrival = info.arrivalTime;
          const to = stopText(info.to,{...arrival,date:arrival.date === info.departureTime.date ? '' : arrival.date});
          const price = info.legIndex === 0 ? fareText(storedPrice(key)) : '';
          if (tableBody) {
            const tr = node('tr','',tableBody);
            for (const value of [from,to,price]) node('td',value,tr);
          }
          const reference = !tableBody && !leg.manual ? info.reference + ' · ' : '';
          lines.push(reference + from + ' → ' + to + (price ? ' · ' + price : ''));
        }
        if (!tableBody && notes[key]) lines.push('Commentaire · ' + notes[key]);
        if (part.cut) {
          const transfer = part.cut.connection && row.transfers.get(part.cut.index);
          if (transfer) addTransfer(transfer);
          else addNote('Billets séparés à ' + stationName(part.cut.station));
        }
      }
      if (cuts.length) {
        const {sum,incomplete} = fareSummary(item,row);
        if (!incomplete) {
          if (!tableBody) lines.push('');
          addNote('Total des billets',fareText(sum));
        }
        const entire = fareText(storedPrice(fullKey(item)));
        if (entire) addNote(item.pending ? 'Partie saisie' : 'Billet entier',entire);
        const wholeComment = notes[fullKey(item)];
        if (!tableBody && wholeComment) lines.push('Commentaire du billet entier · ' + wholeComment);
      }
      if (item.pending) addNote('Suite à compléter vers ' + stationName(item.pending.to));
      return [...lines,...nights].join('\n');
    }

    function refresh() {
      if (panel.hidden) return;
      plain.hidden = true;
      plain.textContent = buildRecap(body);
      status.textContent = '';
    }
    function prepareCalendarLink() {
      row.choose.href = calendarShortcutURL(item,stationName,buildRecap());
    }
    row.choose.addEventListener('click',prepareCalendarLink);
    row.choose.addEventListener('contextmenu',prepareCalendarLink);

    async function copy(asTable) {
      refresh();
      try {
        if (asTable) {
          await navigator.clipboard.write([new ClipboardItem({
            'text/html':new Blob([recap.outerHTML],{type:'text/html'}),
            'text/plain':new Blob([plain.textContent],{type:'text/plain'})
          })]);
        } else await navigator.clipboard.writeText(plain.textContent);
        status.textContent = asTable ? 'Tableau copié.' : 'Texte copié.';
      } catch {
        plain.hidden = asTable;
        const range = document.createRange();
        range.selectNode(asTable ? recap : plain);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        status.textContent = 'Récapitulatif sélectionné. Copier avec la commande du navigateur.';
      }
    }
    toggle.addEventListener('click',() => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded',String(!panel.hidden));
      refresh();
    });
    tableButton.addEventListener('click',() => copy(true));
    textButton.addEventListener('click',() => copy(false));
    return refresh;
  }

  function closeConnectionSearch(row) {
    row.connectionSearch?.close();
    row.connectionSearch = null;
  }

  function renderCreateConnection(item,row,controls,{index,stop},{label = 'Créer corresp.',output = controls} = {}) {
    const leg = item.legs[index];
    if (!stop || item.pending || !leg.tripId || leg.manual || stop.cancelled ||
        stop.dropoffType === 'NOT_ALLOWED' || !Number.isFinite(Date.parse(stop.arrival))) return;
    const button = node('button',label,controls);
    button.type = 'button';
    button.className = 'create-connection';
    button.setAttribute('aria-label',label + ' à ' + stationName(stop));
    button.setAttribute('aria-expanded','false');
    explainTicketAction(button,ticketHelp.connect);
    button.addEventListener('click',() => {
      if (row.connectionSearch?.button !== button) {
        closeConnectionSearch(row);
        row.connectionSearch = openConnectionSearch(item,row,output,{index,stop},button);
      }
      row.connectionSearch.form.requestSubmit();
    });
  }

  function openConnectionSearch(item,row,parent,{index,stop},button) {
    const panel = node('div','',parent);
    panel.className = 'connection-panel';
    button.setAttribute('aria-expanded','true');
    const status = node('small','',panel);
    status.className = 'same-day-status';
    status.setAttribute('role','status');
    const results = node('div','',panel);
    results.className = 'connection-results';
    const list = node('ul','',results);
    list.className = 'connection-options';
    const form = node('form','',results);
    form.className = 'connection-departure';
    const departure = requestedTimeInput(form,'ou à partir de');
    const search = node('button','Rechercher',form);
    search.type = 'submit';
    let activeRequest;
    form.addEventListener('submit',async event => {
      event.preventDefault();
      row.alternativeRequest?.abort();
      const controller = new AbortController();
      activeRequest = row.alternativeRequest = controller;
      const {signal} = controller;
      const deadline = setTimeout(() => controller.abort('timeout'),searchTimeout);
      const criteria = state.search;
      const prefix = [...item.legs.slice(0,index),clipLeg(item.legs[index],{to:stop})];
      const to = item.legs.at(-1).to;
      button.disabled = search.disabled = true;
      status.textContent = 'Recherche après ' + stationName(stop) + '…';
      list.replaceChildren();
      try {
        const journeys = await findConnectionsFromCut(prefix,to,criteria,signal,departure.value);
        if (signal.aborted || state.search !== criteria || !panel.isConnected) return;
        status.textContent = journeys.length ? 'Choisir la suite depuis ' + stationName(stop) : 'Aucun autre train trouvé depuis cette gare.';
        for (const journey of journeys) {
          const first = journey.legs[prefix.length], last = journey.legs.at(-1);
          const hours = ticketTimes(first.startTime,first.from,last.endTime,last.to,criteria.day);
          const service = journeySequence([first],criteria.day)[0].reference;
          const option = node('button','',node('li','',list));
          node('span',hours,option).className = 'connection-option-hours';
          option.append(' ');
          node('span',service,option).className = 'connection-option-service';
          option.type = 'button';
          option.title = 'Ajouter la variante jusqu’à ' + stationName(last.to);
          option.addEventListener('click',() => {
            if (state.search !== criteria) return;
            if (journey.key !== item.key) journey.connectionOrigin = {key:item.key,index};
            retainAlternative(item,row,{journey},{prefix,suffix:[]});
            save(storageKey + '-cuts',savedCuts);
            save(storageKey + '-prices',prices);
            save(storageKey + '-notes',notes);
            addEntries([journey],state.notice,true);
            const position = visibleEntry(journey.key);
            if (position !== -1) goToJourney(position,true);
            save(storageKey,state);
            remember();
          });
        }
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
      } finally {
        clearTimeout(deadline);
        if (activeRequest === controller && panel.isConnected) {
          if (signal.reason === 'timeout') status.textContent = 'La recherche de correspondance a expiré.';
          else if (signal.aborted) status.textContent = 'Recherche interrompue.';
          showRateLimit(status,signal);
          button.disabled = search.disabled = false;
        }
      }
    });
    return {button,form,close() {
      activeRequest?.abort();
      button.disabled = false;
      button.setAttribute('aria-expanded','false');
      panel.remove();
    }};
  }

  function renderTicketPlan(item,row) {
    closeConnectionSearch(row);
    row.wholeFare.showRequestedTimes('','');
    row.itinerary.replaceChildren();
    const cuts = row.choices.filter(choice => row.cutKeys.includes(choice.key));
    const parts = ticketsFor(item.legs,cuts);
    row.mapSections = item.legs.map(() => []);
    let trainIndex = 0;
    row.trainColors = item.legs.map((leg,index) => {
      if (index && !leg.interlineWithPreviousLeg) trainIndex++;
      return rideColor(trainIndex);
    });
    for (const part of parts) {
      part.color = row.trainColors[part.first];
      const last = part.first + part.route.legs.length - 1;
      for (let index = part.first; index <= last; index++) {
        row.mapSections[index].push({color:row.trainColors[index], until:index === last ? part.cut?.stop : undefined});
      }
    }
    if (cuts.length) row.summary.insertBefore(row.whole,row.summary.querySelector('.journey-recap'));
    row.tickets = [];
    for (const [index,part] of parts.entries()) {
      const group = node('div','',row.itinerary);
      group.className = 'ticket-group';
      group.style.setProperty('--ride-color',part.color);
      const sequence = node('div','',group);
      sequence.className = 'ticket-sequence';
      renderSequence(item,row,part,sequence);
      const number = cuts.length ? (index + 1) + '/' + parts.length : '';
      let fare = row.wholeFare;
      if (cuts.length) {
        const actions = node('div','',group);
        actions.className = 'ticket-actions';
        const key = portionKey(item,part.route);
        const rideTime = part.route.legs.reduce((total,leg) => total +
          Math.max(0,Date.parse(leg.endTime) - Date.parse(leg.startTime) || 0),0);
        const rideDistance = part.route.legs.reduce((total,leg) => total + distanceKm(leg.from,leg.to),0);
        row.tickets.push({key,rideTime,rideDistance});
        fare = priceControl(item,part.route,key,actions,number);
      } else group.append(row.whole);
      if (!item.pending) renderAlternatives(sequence,item,row,part,number,fare);
      if (!part.cut) continue;
      const transfer = row.transfers.get(part.cut.index);
      if (part.cut.connection && transfer) {
        renderTransfer(item,row,row.itinerary,transfer,part.cut,true);
      } else {
        const divider = node('div','',row.itinerary);
        divider.className = 'transfer-step ticket-cut';
        stationText(node('strong','',divider),part.cut.station,name => 'Billets séparés à ' + name);
        cutButton(divider,item,row,part.cut,true);
        renderCreateConnection(item,row,divider,part.cut);
      }
    }

    if (detailRow.parentElement === row.card) pick(item,detailCell,row.mapSections,false);
    if (!cuts.length) {
      const proposal = proposedCuts(item.legs,row.choices);
      if (proposal.length) {
        const stations = row.choices.filter(choice => proposal.includes(choice.key)).map(choice => stationName(choice.station));
        const names = new Intl.ListFormat('fr').format(stations);
        const propose = node('button','Découper via ' + names,row.itinerary);
        propose.type = 'button';
        propose.className = 'ticket-proposal';
        propose.addEventListener('click', () => setCuts(item,row,proposal,proposal[0]));
      }
    }

  }

  function closeDetail() {
    pick();
    detailRow.remove();
  }

  function showOpenDetail() {
    const open = visibleEntry(state.openDetail);
    for (const [index,row] of rowNodes.entries()) {
      row.mapButton.setAttribute('aria-expanded',index === open);
    }
    if (open < 0) {
      closeDetail();
      return;
    }
    const {card} = rowNodes[open];
    if (detailRow.parentElement === card) return;
    card.append(detailRow);
    pick(state.entries[open],detailCell,rowNodes[open].mapSections);
  }

  function toggleDetail(index) {
    const item = state.entries[index];
    state.selected = index;
    state.openDetail = state.openDetail === item.key ? null : item.key;
    showSelection(index);
    showOpenDetail();
    save(storageKey,state);
  }

  function applyFilter(refreshMap = true) {
    const dismissedItems = state.entries.filter(item => state.dismissals?.[item.key]?.dismissed);
    const dismissedJourneys = new Set(dismissedItems.map(item => item.key));
    const restoredIndex = dismissedJourneys.has(restoredForNavigation)
      ? -1 : state.entries.findIndex(item => item.key === restoredForNavigation);
    const candidates = [];
    const priced = new Set();
    const shownForFare = new Set();
    for (const [index,item] of state.entries.entries()) {
      if (dismissedJourneys.has(item.key)) continue;
      const hasFare = storedPrice(fullKey(item)) !== null || pricedTickets(rowNodes[index]).length > 0;
      const favorite = notes[favoriteKey(item)];
      if (favorite || hasFare) priced.add(index);
      const shows = item.alternative || item.legs.some(leg => leg.manual) || matchesMode(item.legs,state.filter) &&
        (!state.direct || rowNodes[index].changes === 0 || item.alternativeVia);
      if (hasFare && !shows && !favorite) shownForFare.add(index);
      if (shows || priced.has(index)) candidates.push(index);
    }
    const matching = new Set(candidates.filter(index => {
      const item = state.entries[index], row = rowNodes[index];
      if (priced.has(index) || keptVisible.has(index) || item.alternative || hasNotes(item,row)) return true;
      const first = item.legs[0], last = item.legs.at(-1);
      return !candidates.some(other => {
        const alternative = state.entries[other], start = alternative.legs[0];
        const changes = rowNodes[other].changes;
        return !alternative.alternative && start.tripId === first.tripId && Date.parse(start.startTime) === Date.parse(first.startTime) &&
          sameStation(start.from,first.from) && sameStation(alternative.legs.at(-1).to,last.to) &&
          alternative.minutes <= item.minutes && changes <= row.changes &&
          (alternative.minutes < item.minutes || changes < row.changes);
      });
    }));
    if (restoredIndex >= 0) {
      matching.add(restoredIndex);
      if (!candidates.includes(restoredIndex)) candidates.push(restoredIndex);
    }
    const ordered = orderedIndexes.filter(index => matching.has(index));
    const firstResults = ordered.filter((index,position) => position < visibleLimit || index === restoredIndex || priced.has(index) || state.entries[index].alternative ||
      keptVisible.has(index) || hasNotes(state.entries[index],rowNodes[index]));
    const visible = expanded ? ordered : firstResults;
    const visibleSet = new Set(visible);
    rowNodes.forEach((row,index) => {
      const key = state.entries[index].key;
      row.visibleWithoutRoute = !dismissedJourneys.has(key) &&
        (visibleSet.has(index) || revealHidden && !matching.has(index));
      row.card.hidden = !row.visibleWithoutRoute || Boolean(selectedRouteKeys && !selectedRouteKeys.has(key));
    });
    const remaining = ordered.length - firstResults.length;
    more.hidden = Boolean(selectedRouteKeys) || remaining <= 0;
    more.textContent = expanded ? 'Replier la liste'
      : 'Afficher ' + remaining + (remaining === 1 ? ' trajet de plus' : ' trajets de plus');
    more.setAttribute('aria-expanded',expanded);
    const visibleMatches = selectedRouteKeys ? visible.filter(index => !rowNodes[index].card.hidden) : visible;
    const fastest = Math.min(...visibleMatches.filter(index => !state.entries[index].pending).map(index => state.entries[index].minutes));
    rowNodes.forEach((row,index) => {
      row.fastest.hidden = Boolean(state.entries[index].pending) || row.card.hidden || !visibleSet.has(index) || visibleMatches.length < 2 || state.entries[index].minutes !== fastest;
    });
    showSelection(rowNodes[state.selected]?.card.hidden === false ? state.selected : visibleMatches[0]);
    showOpenDetail();
    updatePriceLabels(false);
    updateDismissedList(dismissedItems);
    const dismissed = dismissedItems.length;
    const total = state.entries.length - dismissed;
    const shown = selectedRouteKeys ? rowNodes.filter(row => !row.card.hidden).length
      : revealHidden ? visible.length + total - ordered.length : visible.length;
    onFilter({visible:shown,shownForFare:visibleMatches.filter(index => shownForFare.has(index)).length,
      matched:ordered.length,total,dismissed,excluded:total - candidates.length,revealed:revealHidden,
      mode:state.filter,direct:state.direct,sleeperOnly:state.search.sleeperOnly,routeFiltered:Boolean(selectedRouteKeys)});
    if (refreshMap) updateOverview();
    if (expanded && remaining) return ordered.find(index => !firstResults.includes(index));
  }

  function updateDismissedList(items) {
    items.sort((a,b) => state.dismissals[b.key].time - state.dismissals[a.key].time);
    lastDismissed = items[0]?.key;
    dismissedNotice.hidden = !items.length;
    if (!items.length) dismissedDetails.open = false;
    const label = items.length + (items.length === 1 ? ' proposition écartée' : ' propositions écartées');
    if (dismissedCount.textContent !== label) dismissedCount.textContent = label;
    const entries = items.map(item => {
      const row = rowNodes[state.entries.indexOf(item)];
      const keys = [fullKey(item),...row.tickets.map(ticket => ticket.key)];
      return {item,soldOut:keys.map(key => notes[key]).find(isSoldOutNote) || ''};
    });
    const previous = [...dismissedList.children];
    if (previous.length === entries.length && entries.every(({item,soldOut},index) =>
      previous[index].dataset.key === item.key && previous[index].dataset.soldOut === soldOut)) return;
    dismissedList.replaceChildren();
    for (const {item,soldOut} of entries) {
      const line = node('li','',dismissedList);
      line.dataset.key = item.key;
      line.dataset.soldOut = soldOut;
      const [departure,arrival] = item.times.split(' → ');
      const open = node('button','',line);
      open.type = 'button';
      open.className = 'open-dismissed-journey';
      open.title = 'Rétablir et voir le trajet';
      node('span',stationName(item.legs[0].from),open).className = 'dismissed-station';
      open.append(' ');
      const times = node('span','',open);
      times.className = 'dismissed-times';
      node('strong',departure,times);
      times.append(' · ');
      node('strong',arrival,times);
      open.append(' ');
      node('span',stationName(item.legs.at(-1).to),open).className = 'dismissed-station';
      if (soldOut) {
        open.append(' · ');
        node('span',soldOut,open).className = 'dismissed-sold-out';
      }
      open.setAttribute('aria-label','Rétablir et voir le trajet · ' + open.textContent);
      open.addEventListener('click', event => {
        const index = state.entries.findIndex(entry => entry.key === item.key);
        if (index < 0) return;
        dismissedDetails.open = false;
        restoredForNavigation = item.key;
        changeDismissal(item.key,false);
        updateHeaderHeight();
        goToJourney(index,event.detail === 0);
      });
      line.append(' · ');
      const restore = node('button','Rétablir',line);
      restore.type = 'button';
      restore.className = 'hidden-journeys-toggle restore-dismissed-journey';
      restore.setAttribute('aria-label','Rétablir la proposition ' + item.times);
      restore.addEventListener('click',() => restoreDismissed(item.key,restore));
    }
  }

  function changeDismissal(key,dismissed) {
    if (dismissed && restoredForNavigation === key) restoredForNavigation = undefined;
    const previous = Math.max(state.dismissals?.[key]?.time ?? 0,state.dismissals?.[lastDismissed]?.time ?? 0);
    const time = Math.max(Date.now(),previous + 1);
    state.dismissals = {...state.dismissals,[key]:{dismissed,time}};
    save(storageKey,state);
    remember();
    applyFilter();
  }

  function restoreDismissed(key,control) {
    const restoreFocus = document.activeElement === control;
    const previousTop = listControls.getBoundingClientRect().top;
    changeDismissal(key,false);
    window.scrollBy(0,listControls.getBoundingClientRect().top - previousTop);
    if (!restoreFocus) return;
    if (lastDismissed) {
      if (control !== undoDismiss) dismissedCount.focus({preventScroll:true});
      return;
    }
    const index = visibleEntry(key);
    const nextFocus = index < 0 ? sortButtons[0] : rowNodes[index].card.querySelector('.journey-dismiss');
    nextFocus.focus({preventScroll:true});
  }

  undoDismiss.addEventListener('click',() => {
    if (lastDismissed) restoreDismissed(lastDismissed,undoDismiss);
  });
  document.addEventListener('pointerdown',event => {
    if (dismissedDetails.open && !dismissedDetails.contains(event.target)) dismissedDetails.open = false;
  });
  dismissedDetails.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || !dismissedDetails.open) return;
    dismissedDetails.open = false;
    dismissedCount.focus({preventScroll:true});
  });

  more.addEventListener('click', event => {
    expanded = !expanded;
    const firstNew = applyFilter();
    if (firstNew === undefined) return;
    const row = rowNodes[firstNew];
    row.element.scrollIntoView({block:'start'});
    if (event.detail === 0) row.choose.focus({preventScroll:true});
  });

  function updateTitle() {
    if (!state || panel.hidden) return;
    const [from,to,via] = state.search.queries;
    const waypoint = via ? ' via ' + upperFirst(via) : '';
    const zone = state.entries[0]?.legs[0]?.from.tz;
    const ends = [from,to].map(query => stationName({name:upperFirst(query)}));
    const routeLabel = ends.join(' → ') + waypoint;
    const dateLabel = travelDate(state.search.day,currentDay(zone));
    if (relation.textContent !== routeLabel) relation.textContent = routeLabel;
    if (date.textContent !== dateLabel) date.textContent = dateLabel;
  }

  function updateAlternativeLabel(item,label) {
    label.textContent = item.alternativeVia ? 'Alternative via ' + item.alternativeVia : 'Alternative';
    label.hidden = !item.alternative || (!item.alternativeVia && item.legs.some(leg => leg.manual));
  }

  function shortcutClock(shortcut,label,className,instant,place) {
    const clock = node('span',label,shortcut);
    clock.className = className;
    if (!label.includes(' à ')) return;
    const {day} = localDateTime(new Date(instant),place.tz);
    const offset = (Date.parse(day) - Date.parse(state.search.day)) / 86400000;
    clock.textContent = label.split(' à ').at(-1);
    clock.title = label;
    clock.classList.add('shortcut-dated');
    node('small',(offset > 0 ? '+' : '') + offset,clock);
  }

  function renderCard(item,index) {
    const card = node('tbody','',table);
    card.className = 'comparison-card';
    card.id = 'voyage-' + index;
    const changes = changesIn(item.legs);
    const changeClass = transferClass(changes);
    const shortcut = journeyLink('',card,index);
    shortcut.className = 'journey-shortcut ' + changeClass;
    const key = favoriteKey(item);
    shortcut.toggleAttribute('data-favorite',Boolean(notes[key]));
    shortcut.title = 'Appui prolongé ou touche Espace pour modifier le favori';
    shortcut.addEventListener('pointerenter',event => {
      if (event.pointerType !== 'touch') overview.previewShortcut(item.key);
    });
    shortcut.addEventListener('pointerleave',event => {
      if (event.pointerType !== 'touch') overview.previewShortcut(null);
    });
    bindFavorite(shortcut,() => {
      if (notes[key]) delete notes[key];
      else notes[key] = '★';
      save(storageKey + '-notes',notes);
      shortcut.toggleAttribute('data-favorite',Boolean(notes[key]));
      applyFilter();
      remember();
    });
    const [departure,arrival] = item.times.split(' → ');
    const firstLeg = item.legs[0], lastLeg = item.legs.at(-1);
    shortcutClock(shortcut,departure,'shortcut-departure',firstLeg.startTime,firstLeg.from);
    const arrow = node('span','',shortcut);
    arrow.className = 'shortcut-arrow';
    arrow.setAttribute('aria-hidden','true');
    shortcutClock(shortcut,arrival,'shortcut-arrival',lastLeg.endTime,lastLeg.to);
    const mark = categoryMark(item.category);
    if (mark.nodeType === Node.ELEMENT_NODE) {
      const shortcutMark = mark.cloneNode(true);
      shortcutMark.setAttribute('aria-hidden','true');
      shortcut.prepend(shortcutMark);
    }
    const shortcutFare = node('strong','',shortcut);
    shortcutFare.className = 'shortcut-fare fare-pill';
    shortcutFare.hidden = true;
    const shortcutFareTrack = node('span','',shortcutFare);
    shortcutFareTrack.className = 'shortcut-fare-track';
    shortcutFareTrack.setAttribute('aria-hidden','true');
    const shortcutFareAmount = node('span','',shortcutFare);
    shortcutFareAmount.className = 'shortcut-fare-amount';
    const from = stationName(item.legs[0].from), to = stationName(item.legs.at(-1).to);
    const shortcutLabel = item.times + ' · ' + from + ' → ' + to + ' · ' + categoryLabel(item.category) + ' · ' +
      changes + (changes === 1 ? ' correspondance' : ' correspondances') + (item.nightAboard ? ' · Nuit à bord' : '');
    const row = node('tr','',card);
    row.className = 'comparison-summary ' + changeClass;
    const voyage = node('td','',row);
    const headingLine = node('div','',voyage);
    const departureDay = localDateTime(new Date(firstLeg.startTime),firstLeg.from.tz).day;
    const calendarDate = formatTravelDate(new Date(departureDay),longDate).toLocaleLowerCase('fr');
    const calendarLabel = 'Ajouter au calendrier · ' + from + ' → ' + to + ' · ' + calendarDate + ' · Raccourci « Trajet au calendrier »';
    const choose = node('a','',headingLine);
    choose.className = 'journey-pick';
    choose.href = calendarShortcutURL(item,stationName);
    choose.title = calendarLabel;
    choose.setAttribute('aria-label',calendarLabel);
    node('span',item.times,choose).className = 'journey-pick-times';
    const calendarIcon = node('img','',choose);
    calendarIcon.className = 'journey-pick-icon';
    calendarIcon.src = 'icones/new_event.svg';
    calendarIcon.alt = calendarLabel;
    if (mark.nodeType === Node.ELEMENT_NODE) headingLine.className = 'journey-time-line';
    const category = node('div','',headingLine);
    category.className = 'journey-category';
    category.append(mark);
    if (mark.nodeType === Node.ELEMENT_NODE) headingLine.prepend(category);
    const alternativeLabel = node('small','',voyage);
    alternativeLabel.className = 'journey-meta';
    updateAlternativeLabel(item,alternativeLabel);
    if (item.nightAboard) node('small','Nuit à bord',node('div','',voyage)).className = 'night night-icon';
    if (item.night) node('small','Nuit sur place',node('div','',voyage)).className = 'night night-icon';
    const lowest = node('small','',voyage);
    lowest.className = 'comparison-note';
    const metricsCell = node('td','',row);
    metricsCell.className = 'metrics-column';
    const dismiss = node('button','×',metricsCell);
    dismiss.type = 'button';
    dismiss.className = 'research-remove journey-dismiss';
    dismiss.setAttribute('aria-label','Écarter le trajet ' + item.times);
    dismiss.title = 'Écarter ce trajet';
    dismiss.addEventListener('click',() => {
      const focused = document.activeElement === dismiss;
      changeDismissal(item.key,true);
      if (!focused) return;
      const position = orderedIndexes.indexOf(index);
      const adjacent = [...orderedIndexes.slice(position+1),...orderedIndexes.slice(0,position).reverse()]
        .find(other => !rowNodes[other].card.hidden);
      const nextFocus = adjacent === undefined ? dismissedCount : rowNodes[adjacent].card.querySelector('.journey-dismiss');
      nextFocus.focus({preventScroll:adjacent !== undefined});
    });
    const metrics = node('div','',metricsCell);
    metrics.className = 'journey-metrics';
    const summaryLine = node('div','',metrics);
    summaryLine.className = 'route-summary-line';
    const times = node('div','',summaryLine);
    times.className = 'route-durations';
    item.durations.forEach((part,index) => {
      const prefix = index ? ' + ' : '';
      node('span',prefix + part,times).className = 'wide-notation';
      node('span',prefix + part.replace(/ /g,''),times).className = 'compact-notation';
    });
    const uncertainChanges = item.pending || item.legs.some(leg => leg.manualVia);
    const count = node('span',uncertainChanges ? 'Corresp. à préciser' : changes + ' corresp.',summaryLine);
    count.className = 'change-count';
    count.setAttribute('aria-label',uncertainChanges ? 'Correspondances à préciser' : changes + (changes === 1 ? ' correspondance' : ' correspondances'));
    if (!changes && !uncertainChanges) count.title = 'Direct';
    const fastest = node('small','',metrics);
    fastest.className = 'journey-meta';
    node('span','Le plus rapide',fastest).className = 'wide-notation';
    node('span','Rapide',fastest).className = 'compact-notation';
    const itineraryRow = node('tr','',card);
    itineraryRow.className = 'comparison-itinerary';
    const itinerary = node('td','',itineraryRow);
    itinerary.colSpan = 2;

    const footer = node('tr','',card);
    const cell = node('td','',footer);
    cell.colSpan = 2;
    const summary = node('div','',cell);
    summary.className = 'ticket-summary';
    const tools = node('div','',summary);
    tools.className = 'journey-tools';
    const mapButton = node('button','Carte du trajet',tools);
    mapButton.type = 'button';
    mapButton.className = 'journey-map-toggle';
    mapButton.setAttribute('aria-controls','journey');
    mapButton.addEventListener('click', () => toggleDetail(index));
    const whole = node('div','',summary);
    whole.className = 'ticket-actions';
    const wholeFare = priceControl(item,ticket(item.legs),fullKey(item),whole,item.pending ? 'saisi' : undefined);
    const total = node('div','',whole);
    total.className = 'row-split-total';
    total.hidden = true;
    const totalAmount = node('strong','',total);
    const totalLabel = node('small','',total);

    const choices = splitChoices(item.legs,sameStation);
    const transfers = new Map();
    for (const part of journeySequence(item.legs,state.search.day)) {
      if (part.kind === 'transfer') transfers.set(part.legIndex - 1,part);
    }
    const nights = [...transfers.values()].filter(transfer => transfer.overnight);
    const stayTotal = nights.length ? node('div','',whole) : null;
    let stayTotalAmount;
    if (stayTotal) {
      stayTotal.className = 'night night-price-summary';
      stayTotal.hidden = true;
      node('span',nights.length === 1 ? '+ Nuit' : '+ Nuits',stayTotal);
      const moon = node('span','',stayTotal);
      moon.className = 'night-icon';
      moon.setAttribute('aria-hidden','true');
      stayTotalAmount = node('strong','',stayTotal);
    }
    const entry = {card,element:row,sharedRideKey:sharedRideKey(item),shortcut,shortcutLabel,shortcutFare,shortcutFareAmount,choose,mapButton,lowest,choices,changes,fastest,summary,whole,wholeFare,total,totalAmount,totalLabel,itinerary,alternativeLabel,
      choiceByKey:new Map(choices.map(choice => [choice.key,choice])),transfers,nightPrices:new Map(),stayTotal,stayTotalAmount,
      openStops:new Set(),cutKeys:restoreCuts(item,choices)};
    if (item.pending) {
      const text = node('small','Suite à compléter vers ' + stationName(item.pending.to),voyage);
      text.className = 'journey-meta';
      const resume = node('button','Rechercher la suite',tools);
      resume.type = 'button';
      entry.resume = resume;
      resume.addEventListener('click',async () => {
        entry.alternativeRequest?.abort();
        const controller = new AbortController();
        entry.alternativeRequest = controller;
        const loading = 'Recherche de la suite vers ' + stationName(item.pending.to) + '…';
        const deadline = setTimeout(() => controller.abort('timeout'),searchTimeout);
        const criteria = state.search;
        resume.disabled = true;
        text.textContent = loading;
        try {
          const complete = await findManualContinuation(item,criteria,controller.signal);
          if (!complete || controller.signal.aborted || panel.hidden || state.search !== criteria || !card.isConnected) return;
          const boundary = item.legs.length - 1;
          const choices = splitChoices(complete.legs,sameStation);
          savedCuts[item.key] = choices.filter(choice => (choice.index === boundary && !choice.stop) ||
            entry.cutKeys.includes(choice.key) && choice.index <= boundary).map(choice => choice.key);
          // Un prix saisi pour la partie connue devient son prix de billet après le recalcul.
          const prefixKey = portionKey(item,ticket(item.legs));
          for (const [store,suffix] of [[prices,'-prices'],[notes,'-notes']]) {
            const old = fullKey(item);
            if (store[old]) { store[prefixKey] ??= store[old]; delete store[old]; }
            save(storageKey + suffix,store);
          }
          save(storageKey + '-cuts',savedCuts);
          const savedKey = item.key;
          Object.assign(item,complete,{key:savedKey,pending:null});
          const position = state.entries.indexOf(item);
          if (detailRow.parentElement === card) closeDetail();
          ticketLayout.unobserve(card);
          card.remove();
          rowNodes[position] = renderCard(item,position);
          sortRows();
          applyFilter();
          goToJourney(position,true);
          save(storageKey,state);
          remember();
        } catch (error) {
          if (!controller.signal.aborted) console.warn('Suite du voyage indisponible',error);
        } finally {
          clearTimeout(deadline);
          resume.disabled = false;
          if (item.pending) text.textContent = 'Suite à compléter vers ' + stationName(item.pending.to);
          showRateLimit(text,controller.signal);
        }
      });
    }
    entry.refreshRecap = createRecap(tools,item,entry);
    for (const transfer of nights) {
      entry.nightPrices.set(transfer.legIndex,createNightPrice(item,transfer,() => {
        updateStayTotal(entry,fareSummary(item,entry).price);
        entry.refreshRecap();
      }));
    }
    renderTicketPlan(item,entry);
    ticketLayout.observe(card);
    return entry;

  }

  function render() {
    keptVisible.clear();
    panel.hidden = false;
    closeDetail();
    for (const body of [...table.tBodies]) {
      ticketLayout.unobserve(body);
      body.remove();
    }
    announce(state.notice || '');
    updateTitle();
    rowNodes = state.entries.map(renderCard);
    sortRows();
    applyFilter();
    updateResearchLists();
  }

  function addEntries(entries,notice,keepVisible = false) {
    const previousCount = rowNodes.length;
    state.notice = notice;
    announce(notice);
    const keys = new Map(state.entries.map((item,index) => [item.key,index]));
    const newCards = new Set();
    for (const item of entries) {
      const existing = keys.get(item.key);
      if (existing !== undefined) {
        if (item.alternative) {
          const saved = state.entries[existing];
          saved.alternative = true;
          if (item.overnightOrigin) saved.overnightOrigin = item.overnightOrigin;
          if (item.connectionOrigin) saved.connectionOrigin = item.connectionOrigin;
          const row = rowNodes[existing];
          if (item.alternativeVia) saved.alternativeVia = item.alternativeVia;
          updateAlternativeLabel(saved,row.alternativeLabel);
          row.cutKeys = restoreCuts(saved,row.choices);
          renderTicketPlan(saved,row);
        }
        continue;
      }
      const index = state.entries.length;
      keys.set(item.key,index);
      const row = renderCard(item,index);
      state.entries.push(item);
      rowNodes.push(row);
      newCards.add(row.card);
    }
    if (keepVisible) {
      if (!newCards.size) return 0;
      rowNodes.forEach(({visibleWithoutRoute},index) => {
        if (index >= previousCount || visibleWithoutRoute) keptVisible.add(index);
      });
    }
    sortRows(newCards);
    applyFilter();
    updateTitle();
    if (state.entries.length) save(storageKey,state);
    return newCards.size;
  }

  function restoreSnapshot(saved) {
    if (!validResearch(saved)) return null;
    restoredForNavigation = undefined;
    dismissedDetails.open = false;
    expanded = false;
    revealHidden = false;
    const minimum = saved.search.minTransfer ?? defaultMinimumTransfer;
    const eligible = saved.entries.filter(item => item.pending || item.alternative || matchesNightPreference(item.legs,saved.search))
      .map(item => ({...describeJourney(item.legs,saved.search.day),key:item.key,
        pending:item.pending,alternative:item.alternative,alternativeVia:item.alternativeVia,overnightOrigin:item.overnightOrigin,
        connectionOrigin:item.connectionOrigin}));
    const entries = eligible.filter(item => meetsTransferMinimum(item.legs,minimum));
    const selected = Math.max(0,entries.findIndex(item => item.key === saved.entries[saved.selected]?.key));
    const notice = entries.length < eligible.length
      ? [saved.notice,'Résultats mémorisés filtrés selon le temps de correspondance minimal.'].filter(Boolean).join(' ')
      : saved.notice;
    const filter = ['regional','classic'].includes(saved.filter) ? saved.filter : 'all';
    const direct = Boolean(saved.direct ?? saved.search.direct);
    state = withDismissals({...saved,entries,selected,filter,direct,notice},
      historyEntries.get(searchIdentity(saved.search))?.snapshot.dismissals);
    if (state.sort && !sortButtons.some(button => button.dataset.sort === state.sort.key)) delete state.sort;
    render();
    return {...state.search,mode:filter,direct,departureZone:entries[0]?.legs[0]?.from.tz};
  }

  sync = setupSync({collect:collectSyncFields,apply:applySyncFields,describe:describeSyncField});
  return {
    updateTitle,
    stationCity:place => trainlineStation(place.name,place,true),
    remember,
    hide() {
      remember();
      panel.hidden = true;
      overview.update([],null);
      for (const row of rowNodes) row.alternativeRequest?.abort();
      if (detailRow.parentElement) closeDetail();
    },
    clearResults() {
      this.hide();
      state = null;
      save(storageKey,null);
    },
    show(entries, search, filter, direct, notice) {
      restoredForNavigation = undefined;
      dismissedDetails.open = false;
      removedSearches.delete(searchIdentity(search));
      expanded = false;
      revealHidden = false;
      state = withDismissals({entries, search, filter, direct, notice, selected:0,sort:defaultSort},
        historyEntries.get(searchIdentity(search))?.snapshot.dismissals);
      render();
      if (entries.length) {
        save(storageKey,state);
        remember();
      }
    },
    add:addEntries,
    addDirects:entries => addEntries(entries,state.notice,true),
    filter(mode,direct) {
      if (!state || panel.hidden) return;
      overview.resetSelection();
      shortcuts.scrollLeft = 0;
      updateShortcutEdges();
      const changed = state.filter !== mode || state.direct !== direct;
      if (!changed && restoredForNavigation === undefined) return;
      restoredForNavigation = undefined;
      state.filter = mode;
      state.direct = direct;
      if (changed) {
        expanded = false;
        revealHidden = false;
      }
      applyFilter();
      if (state.entries.length) save(storageKey,state);
    },
    toggleHidden() {
      restoredForNavigation = undefined;
      revealHidden = !revealHidden;
      applyFilter();
    },
    restore() {
      const restored = restoreSnapshot(readLocal(storageKey));
      receiveTrainlinePrice();
      if (restored) {
        remember();
      }
      return restored;
    }
  };
}
