const storeName = 'recherches';

export function searchIdentity(search) {
  const queries = search.queries.map(query => query.trim().toLocaleLowerCase('fr'));
  const criteria = [queries,search.day,search.time,search.stations || [],search.minTransfer ?? 5,
    search.viaStay || 0,search.viaNextDeparture || '',search.viaName || ''];
  if (search.sleeperOnly) criteria.push(true);
  return JSON.stringify(criteria);
}

export function openResearchHistory() {
  return new Promise((resolve,reject) => {
    const request = indexedDB.open('outil-train-historique',1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName,{keyPath:'id'});
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function readResearchHistory(database) {
  return new Promise((resolve,reject) => {
    const request = database.transaction(storeName).objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function writeResearchHistory(database,records,remove = []) {
  return new Promise((resolve,reject) => {
    const transaction = database.transaction(storeName,'readwrite');
    const store = transaction.objectStore(storeName);
    for (const record of records) store.put(record);
    for (const id of remove) store.delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

function validPlace(place) {
  return typeof place?.name === 'string' && (place.tz === undefined || typeof place.tz === 'string');
}

export function validResearch(snapshot) {
  const {search,entries} = snapshot || {};
  return /^\d{4}-\d{2}-\d{2}$/.test(search?.day || '') && Number.isFinite(Date.parse(search.day)) &&
    /^\d{2}:\d{2}$/.test(search.time || '') && Array.isArray(search.queries) && search.queries.length === 3 &&
    search.queries.every(query => typeof query === 'string') && Array.isArray(entries) && entries.length > 0 &&
    entries.every(item => typeof item?.key === 'string' && Array.isArray(item.legs) && item.legs.length > 0 &&
      item.legs.every(leg => validPlace(leg?.from) && validPlace(leg.to) && Number.isFinite(Date.parse(leg.startTime)) &&
        Number.isFinite(Date.parse(leg.endTime)) && (!leg.intermediateStops ||
        (Array.isArray(leg.intermediateStops) && leg.intermediateStops.every(validPlace)))));
}

export function readResearchBackup(value) {
  const isMap = map => map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).every(key => key.startsWith('['));
  const cutKeys = keys => Array.isArray(keys) && keys.every(key => typeof key === 'string' && /^(?:change-\d+|stop-\d+-\d+)$/.test(key));
  const recent = value?.recent ?? [];
  if (value?.format !== 'outil-train' || value.version !== 1 || !Array.isArray(value.history) || !Array.isArray(recent) ||
      !recent.every(record => validResearch(record?.snapshot) && record.id === 'recent:' + searchIdentity(record.snapshot.search) &&
        Number.isFinite(record.updated)) ||
      !value.history.every(record => validResearch(record?.snapshot) && record.id === searchIdentity(record.snapshot.search) &&
        Number.isFinite(record.updated)) || (value.latest !== null && !validResearch(value.latest)) ||
      !isMap(value.prices) || !Object.values(value.prices).every(price => typeof price === 'string') ||
      (value.notes !== undefined && (!isMap(value.notes) || !Object.values(value.notes).every(note => typeof note === 'string'))) ||
      !isMap(value.cuts) || !Object.values(value.cuts).every(cutKeys) ||
      !isMap(value.legacySplits) || !Object.values(value.legacySplits).every(cutKeys)) {
    throw new Error('Choisir une sauvegarde Outil Train valide.');
  }
  return value;
}
