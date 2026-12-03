export function compareJourneyTimes(a,b) {
  return Date.parse(a.legs[0].startTime) - Date.parse(b.legs[0].startTime) ||
    Date.parse(a.legs.at(-1).endTime) - Date.parse(b.legs.at(-1).endTime);
}

export function bindFavorite(link,toggle) {
  let timer, start, handled = false;
  function cancel() {
    clearTimeout(timer);
    start = null;
  }
  function activate() {
    if (handled || !link.isConnected) return;
    handled = true;
    cancel();
    toggle();
  }
  link.addEventListener('pointerdown',event => {
    cancel();
    if (!event.isPrimary || event.button!==0) return;
    handled = false;
    start = [event.clientX,event.clientY];
    timer = setTimeout(activate,550);
  });
  link.addEventListener('pointermove',event => {
    if (start && Math.hypot(event.clientX-start[0],event.clientY-start[1])>9) cancel();
  });
  for (const type of ['pointerup','pointercancel','pointerleave','lostpointercapture']) link.addEventListener(type,cancel);
  link.addEventListener('contextmenu',event => {
    event.preventDefault();
    if (event.button===2) handled = false;
    activate();
  });
  link.addEventListener('click',event => {
    if (!handled || event.detail===0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    handled = false;
  },true);
  link.addEventListener('keydown',event => {
    if (event.key!==' ') return;
    event.preventDefault();
    if (!event.repeat) toggle();
  });
}

function calendarEscape(value) {
  return value.replace(/\\/g,'\\\\').replace(/\r\n|\r|\n/g,'\\n').replace(/([,;])/g,'\\$1');
}

function foldLine(line) {
  const encoder = new TextEncoder();
  let folded = '', bytes = 0;
  for (const character of line) {
    const size = encoder.encode(character).length;
    if (bytes+size>75) { folded += '\r\n '; bytes = 1; }
    folded += character;
    bytes += size;
  }
  return folded;
}

function calendarDetails(item,stationName) {
  const first = item.legs[0], last = item.legs.at(-1);
  const from = stationName(first.from);
  return {
    from, title:'🚃 '+from+' → '+stationName(last.to),
    start:new Date(first.startTime), end:new Date(last.endTime),
    departureZone:first.from.tz, arrivalZone:last.to.tz
  };
}

export function calendarShortcutURL(item,stationName,notes) {
  const {title,start,end} = calendarDetails(item,stationName);
  const input = JSON.stringify({titre:title,debut:start.toISOString(),fin:end.toISOString(),notes});
  return 'shortcuts://run-shortcut?name=Trajet%20au%20calendrier&input=text&text='+encodeURIComponent(input);
}

export function calendarEvent(item,stationName,localDateTime) {
  const {from,title,start,end,departureZone,arrivalZone} = calendarDetails(item,stationName);
  const dep = localDateTime(start,departureZone), arr = localDateTime(end,arrivalZone);
  const date = day => new Date(day+'T12:00:00Z').toLocaleDateString('fr-FR',{
    weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'UTC'
  });
  const text = dep.day === arr.day
    ? title+', '+date(dep.day)+', de '+dep.time+' à '+arr.time
    : title+', départ le '+date(dep.day)+' à '+dep.time+', arrivée le '+date(arr.day)+' à '+arr.time;
  const utc = d => d.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  const legs = item.legs.map(leg => (leg.displayName || leg.routeShortName || 'Train')+' · '+
    stationName(leg.from)+' '+localDateTime(new Date(leg.startTime),leg.from.tz).time+' → '+
    stationName(leg.to)+' '+localDateTime(new Date(leg.endTime),leg.to.tz).time);
  const content = ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Outil Train//FR','CALSCALE:GREGORIAN',
    'BEGIN:VEVENT','UID:'+encodeURIComponent(item.key)+'@outil-train','DTSTAMP:'+utc(new Date()),
    'DTSTART:'+utc(start),'DTEND:'+utc(end),'SUMMARY:'+calendarEscape(title),'LOCATION:'+calendarEscape(from),
    'DESCRIPTION:'+calendarEscape(legs.join('\n')),'END:VEVENT','END:VCALENDAR'].map(foldLine).join('\r\n')+'\r\n';
  return {text,content,day:dep.day};
}
