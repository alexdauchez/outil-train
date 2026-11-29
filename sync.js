// Les trajets et les prix restent utilisables hors connexion.
const prefix = 'outil-train-sync-v1:';
const makeId = (group,key) => JSON.stringify([group,key]);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const localTrial = location.hostname === '127.0.0.1' && document.querySelector('meta[name="outil-train-recette-locale"]');
const endpoint = localTrial
  ? 'http://127.0.0.1:8770/sync.php' : 'https://alexdauchez.com/outil_train/sync.php';

function checkpointStore() {
  return new Promise((resolve,reject) => {
    const open = indexedDB.open('outil-train-synchro',2);
    open.onupgradeneeded = () => {
      for (const name of ['suivi','saisies']) if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name);
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}
function drafts(db,edit) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction('saisies',edit ? 'readwrite' : 'readonly');
    const store = tx.objectStore('saisies');
    const request = edit ? store.put(edit,edit.id) : store.getAll();
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}
async function checkpoint(db,value,settled=[]) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction(value ? ['suivi','saisies'] : ['suivi'],value ? 'readwrite' : 'readonly');
    const store = tx.objectStore('suivi');
    const req = value ? store.put(value,'courant') : store.get('courant');
    for (const draft of settled) {
      const journal = tx.objectStore('saisies');
      const saved = journal.get(draft.id);
      saved.onsuccess = () => {
        if (saved.result?.tag === draft.tag) journal.delete(draft.id);
      };
    }
    tx.oncomplete = () => resolve(req.result || {revision:0,known:{},choices:{}});
    tx.onabort = () => reject(tx.error);
  });
}
async function fingerprint(value) {
  if (value === null) return '';
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash),v => v.toString(16).padStart(2,'0')).join('');
}

export function setupSync({collect,apply,describe}) {
  const panel = document.getElementById('sync-panel');
  const status = document.getElementById('sync-status');
  const login = document.getElementById('sync-login');
  const passwordInput = document.getElementById('sync-key');
  const choices = document.getElementById('sync-choices');
  const keyName = prefix + 'access';
  let database, timer, busy = false, again = false, recover = true;
  let savingDraft = Promise.resolve();
  const openStore = () => database ||= checkpointStore();
  const enabled = () => {
    try { return !!localStorage.getItem(keyName); } catch { return false; }
  };
  const stampKey = id => prefix + 'edit:' + id;
  const report = message => { status.textContent = message; };
  const configure = () => {
    login.hidden = enabled();
    document.getElementById('sync-disconnect').hidden = !enabled();
  };
  let idleRevision;
  function schedule(delay=700,idle=false) {
    if (!enabled()) return;
    if (!idle) idleRevision = undefined;
    if (busy) { again = true; return; }
    clearTimeout(timer);
    timer = setTimeout(() => run(idle),delay);
  }
  function touch(group,key,value) {
    if (!enabled()) return;
    const id = makeId(group,key);
    const time = Date.now();
    if (group !== 'history') {
      const draft = {id,time,value:value ?? null,tag:crypto.randomUUID()};
      savingDraft = savingDraft.then(async () => drafts(await openStore(),draft))
        .catch(() => report('Sauvegarde de secours indisponible sur cet appareil.'));
    }
    try { localStorage.setItem(stampKey(id),String(time)); }
    catch { report('Stockage local plein. Vérifier la sauvegarde.'); }
    schedule();
  }
  function showChoices(items) {
    choices.replaceChildren();
    for (const item of items) {
      const [group,key] = JSON.parse(item.id);
      const block = document.createElement('div');
      const label = document.createElement('p');
      label.textContent = describe(group,key);
      block.append(label);
      for (const [name,value] of [['Cet appareil',item.local],['Autre appareil',item.remote]]) {
        const button = document.createElement('button');
        button.type = 'button';
        const formatted = group === 'prices' && value ? value + ' €' : Array.isArray(value) ? value.join(', ') : value;
        button.textContent = name + ' · ' + (formatted || 'Vide');
        button.onclick = async () => {
          await navigator.locks.request(prefix,async () => {
            const db = await database;
            const state = await checkpoint(db);
            if (!enabled() || !state.choices[item.id] || !same(state.choices[item.id],item)) return;
            const fields = await collect();
            if (!same(fields.get(item.id) ?? null,item.local)) return;
            const settled = [];
            if (name === 'Autre appareil') {
              const draft = (await drafts(db)).find(d => d.id === item.id);
              if (draft) settled.push(draft);
              await apply([{id:item.id,value:item.remote}],fields);
            }
            state.known[item.id] = {hash:await fingerprint(item.remote),rev:item.rev};
            if (name === 'Cet appareil') localStorage.setItem(stampKey(item.id),String(Date.now()));
            delete state.choices[item.id];
            await checkpoint(db,state,settled);
          });
          schedule(0);
        };
        block.append(button);
      }
      choices.append(block);
    }
  }
  async function contact(token,since,changes) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),25000);
    let result;
    try {
      const response = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json','X-Outil-Train-Key':token},
        credentials:'omit',cache:'no-store',signal:controller.signal,body:JSON.stringify({since,changes})});
      if (response.status === 401) throw Error('Mot de passe refusé. Déconnecter cet appareil pour le ressaisir.');
      if (!response.ok) throw Error('Synchro indisponible (HTTP ' + response.status + ').');
      result = await response.json();
      if (result.version !== 1 || !Array.isArray(result.fields)) throw Error('Réponse de synchro inconnue.');
    } finally { clearTimeout(timeout); }
    return result;
  }
  async function exchange(idle) {
    const token = localStorage.getItem(keyName);
    if (!token) return;
    let poll;
    if (idle && idleRevision !== undefined) {
      poll = await contact(token,idleRevision,[]);
      if (poll.revision === idleRevision && !poll.fields.length) return;
    }
    const db = await openStore();
    await savingDraft;
    const pending = await drafts(db);
    if (recover) {
      const current = await collect();
      const recovered = pending.filter(d => !same(current.get(d.id) ?? null,d.value) &&
        Number(localStorage.getItem(stampKey(d.id))) <= d.time);
      await apply(recovered,current);
      for (const d of recovered) localStorage.setItem(stampKey(d.id),String(d.time));
      recover = false;
    }
    const state = await checkpoint(db);
    const fields = await collect();
    const ids = new Set([...fields.keys(),...Object.keys(state.known),...Object.keys(state.choices)]);
    const changes = [];
    let payloadSize = 0;
    const dirty = new Set();
    for (const id of ids) {
      const value = fields.get(id) ?? null;
      const known = state.known[id];
      const conflict = state.choices[id];
      if (conflict ? same(conflict.local,value) : (known?.hash ?? '') === await fingerprint(value)) continue;
      dirty.add(id);
      if (changes.length < 40 && payloadSize < 1024*1024) {
        payloadSize += new Blob([JSON.stringify(value)]).size;
        changes.push({id,value,base:conflict?.rev || known?.rev || 0,time:Number(localStorage.getItem(stampKey(id))) || 0});
      }
    }
    const result = poll && state.revision===idleRevision && !changes.length ? poll : await contact(token,state.revision,changes);
    if (localStorage.getItem(keyName) !== token) return;
    const current = await collect();
    const sent = new Set(changes.map(c => c.id));
    const conflicts = new Set(result.conflicts);
    const updates = [];
    for (const row of result.fields) {
      const {id,value,rev} = row;
      const local = current.get(id) ?? null;
      if (dirty.has(id) && !sent.has(id)) continue;
      if (!same(local,value) && (conflicts.has(id) || state.choices[id] && !sent.has(id))) {
        state.choices[id] = {id,local,remote:value,rev};
        // Conserver une base vierge pour redemander le choix tant qu'il reste ouvert.
        continue;
      }
      delete state.choices[id];
      state.known[id] = {rev,hash:await fingerprint(value)};
      if (!same(local,fields.get(id) ?? null)) { again=true; continue; }
      if (!same(local,value)) updates.push(row);
      if (same(local,value)) localStorage.removeItem(stampKey(id));
    }
    await apply(updates,current);
    state.revision = result.revision;
    const settled = pending.filter(d => !state.choices[d.id] && (sent.has(d.id) || !dirty.has(d.id)) &&
      same(current.get(d.id) ?? null,d.value));
    await checkpoint(db,state,settled);
    idleRevision = state.revision;
    showChoices(Object.values(state.choices));
    const count = Object.keys(state.choices).length;
    const more = result.more || dirty.size > sent.size;
    report(count ? count + ' valeur(s) à choisir pour réunir les historiques.' : more ? 'Synchronisation…' : 'Synchronisé.');
    if (more) again = true;
  }
  async function run(idle) {
    if (!enabled()) return;
    if (busy) { again=true; return; }
    busy=true;
    try {
      await navigator.locks.request(prefix,() => exchange(idle));
    } catch (error) {
      idleRevision = undefined;
      report(error.message?.startsWith('Mot de passe refusé') ? error.message : 'Synchro en attente. Les données restent sur cet appareil.');
    } finally {
      busy=false;
      const retrySoon=again;
      again=false;
      if (retrySoon || !document.hidden) schedule(retrySoon ? 250 : 30000,!retrySoon);
    }
  }
  login.addEventListener('submit',event => {
    event.preventDefault();
    const password = passwordInput.value.trim();
    if (!password) {
      passwordInput.focus();
      return;
    }
    localStorage.setItem(keyName,password);
    passwordInput.value = '';
    configure();
    report('Synchronisation…');
    schedule(0);
  });
  document.getElementById('sync-disconnect').onclick = () => {
    localStorage.removeItem(keyName);
    clearTimeout(timer);
    choices.replaceChildren();
    configure();
    report('Appareil déconnecté.');
  };
  window.addEventListener('online',() => schedule(0));
  window.addEventListener('pageshow',event => { if (event.persisted) schedule(0); });
  document.addEventListener('visibilitychange',() => { if (!document.hidden) schedule(0); });
  window.addEventListener('storage',event => { if (event.key===keyName) {configure(); schedule(0);} });
  configure();
  if (enabled()) {report('Synchronisation…'); schedule(0);}
  panel.hidden = false;
  return {schedule,touch};
}
