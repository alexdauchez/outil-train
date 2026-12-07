import {holidays, schoolStarts, schoolReturns} from './rating-calendar.js?v=1';

const countriesByZone = {
  Paris:'FR', Brussels:'BE', Amsterdam:'NL', Berlin:'DE', Madrid:'ES',
  Rome:'IT', Zurich:'CH'
};
const observedTimes = new WeakMap();
const euro = new Intl.NumberFormat('fr-FR',{style:'currency',currency:'EUR',minimumFractionDigits:0,maximumFractionDigits:2});
const scoreFormat = new Intl.NumberFormat('fr-FR',{minimumFractionDigits:1,maximumFractionDigits:1});
const oneDay = 86400000;

function countryAt(place) {
  const country = place.countryCode || place.country;
  return typeof country === 'string' && /^[a-z]{2}$/i.test(country)
    ? country.toUpperCase() : countriesByZone[place.tz?.split('/')[1]];
}

function calendarContext(place,instant,localDateTime) {
  const local = localDateTime(new Date(instant),place.tz);
  const country = countryAt(place);
  const day = Date.parse(local.day);
  const dateAt = offset => new Date(day + offset*oneDay).toISOString().slice(0,10);
  const weekday = new Date(day).getUTCDay();
  const hour = Number(local.time.slice(0,2));
  const evening = hour >= 16 && hour < 22;
  const isHoliday = offset => holidays[country]?.has(dateAt(offset));
  const bridge = (weekday === 5 && isHoliday(-1)) || (weekday === 6 && isHoliday(-2));
  if (bridge) return {kind:'bridge',label:'Milieu de pont, créneau à vérifier'};
  if (evening && isHoliday(1) && weekday !== 0) {
    return {kind:'peak',calendarPeak:true,label:'Veille de jour férié, risque de départs'};
  }
  if (evening && isHoliday(0) && !isHoliday(1) && (weekday === 0 || weekday === 1)) {
    return {kind:'peak',calendarPeak:true,label:'Fin de week-end prolongé, risque de retours'};
  }
  if (country === 'FR' && ((evening && schoolStarts.has(dateAt(1))) ||
      (schoolStarts.has(local.day) && hour >= 8 && hour < 18) || (evening && schoolReturns.has(dateAt(1))))) {
    return {kind:'peak',calendarPeak:true,label:'Départ ou retour de vacances scolaires'};
  }
  if (evening && (weekday === 5 || weekday === 0 && !isHoliday(1))) {
    return {kind:'peak',label:weekday === 5 ? 'Vendredi soir' : 'Dimanche soir'};
  }
  if (weekday >= 2 && weekday <= 4 && hour >= 9 && hour < 16) {
    return {kind:'quiet',label:'Milieu de semaine en journée'};
  }
  if (country === 'FR' && ((weekday === 6 && hour >= 10 && hour < 19) || (weekday === 0 && hour >= 7 && hour < 12))) {
    return {kind:'quiet',label:weekday === 6 ? 'Samedi en journée' : 'Dimanche matin'};
  }
  return {kind:'neutral',midweek:weekday >= 2 && weekday <= 4,label:'Créneau sans tendance nette'};
}

function legContext(leg,localDateTime) {
  if (observedTimes.has(leg)) return observedTimes.get(leg);
  const context = calendarContext(leg.from,leg.startTime,localDateTime);
  const abroad = countryAt(leg.from) !== countryAt(leg.to);
  if (abroad && context.kind !== 'peak') {
    const arrival = calendarContext(leg.to,leg.endTime,localDateTime);
    if (arrival.calendarPeak) {
      arrival.label += ' à l’arrivée';
      observedTimes.set(leg,arrival);
      return arrival;
    }
  }
  observedTimes.set(leg,context);
  return context;
}

const duration = leg => Date.parse(leg.endTime) - Date.parse(leg.startTime);
const lowCostProducts = {
  'ouigo-classic': {label:'OUIGO Train Classique',bonus:2},
  'ouigo-high-speed': {label:'OUIGO Grande Vitesse',bonus:1.5,bonuses:{peak:.5,bridge:1.75,quiet:2.5}},
  avlo: {label:'Avlo',bonus:1.5}
};

function longest(legs) {
  return legs.reduce((main,leg) => !main || duration(leg) > duration(main) ? leg : main,null);
}

function lowCostEstimate(legs,fareTypes,localDateTime) {
  const labels = new Set();
  let total = 0;
  let variable = 0;
  let weighted = 0;
  for (const leg of legs) {
    const length = duration(leg);
    if (!(length > 0)) continue;
    total += length;
    const type = fareTypes.get(leg);
    if (!type) continue;
    variable += length;
    const product = lowCostProducts[type];
    if (!product) continue;
    const context = legContext(leg,localDateTime);
    const period = context.midweek ? 'quiet' : context.kind;
    weighted += length*(product.bonuses?.[period] ?? product.bonus);
    labels.add(product.label);
  }
  // Favoriser le tronçon à prix variable, avec un poids réduit s’il est court sur le trajet entier.
  return {bonus:total ? weighted/Math.max(variable,total/2) : 0,labels:[...labels]};
}

function priceTarget(from,to,distanceKm) {
  const distance = distanceKm(from,to);
  if (!Number.isFinite(distance)) return null;
  if (distance <= 150) return 25;
  if (distance <= 450) return 45;
  return 70;
}

const ratingLevels = [
  [8,'good'],
  [7,'fair'],
  [6.6,'warm'],
  [5.8,'low'],
  [0,'very-low']
];

function pointsWithinRating(points,level) {
  const index = ratingLevels.findIndex(([,name]) => name === level);
  const maximum = index ? ratingLevels[index - 1][0] - .1 : 10;
  return Math.min(maximum,Math.max(ratingLevels[index][0],points));
}

function pointsForPrice(price,target) {
  const ratio = price / (target*100);
  return 6.5 * Math.max(0,Math.min(1,2-ratio));
}

export function rateJourney(item,{price,partialPrice = null,partialCoverage = 0,partialDistanceCoverage = null,changes,localDateTime,distanceKm,ratingFareType}) {
  const main = longest(item.legs);
  const fareTypes = new Map(item.legs.map(leg => [leg,ratingFareType(leg)]));
  const sensitive = longest(item.legs.filter(leg => fareTypes.get(leg)));
  const from = item.legs[0].from, to = item.legs.at(-1).to;
  const context = sensitive && legContext(sensitive,localDateTime);
  const mainContext = legContext(main,localDateTime);
  const largeTrain = fareTypes.get(main);
  const pricePoints = {peak:1.5,bridge:4.5,quiet:4.5,neutral:3.5};
  let budget = sensitive ? pricePoints[context.kind] : 3.5;
  let priceReason = sensitive ? context.label+' · prix à vérifier' : 'Prix du trajet à vérifier';
  const target = priceTarget(from,to,distanceKm);
  if (price === null) {
    const {bonus,labels} = lowCostEstimate(item.legs,fareTypes,localDateTime);
    budget = Math.min(6.5,budget+bonus);
    if (labels.length) priceReason += ' · Offre petit prix '+labels.join(' + ');
    if (partialPrice !== null) {
      priceReason = 'Prix partiel '+euro.format(partialPrice/100);
      if (partialCoverage > 0) priceReason += ' · '+Math.round(partialCoverage*100)+' % du temps à bord couvert';
      if (partialDistanceCoverage !== null) {
        priceReason += ' · '+Math.round(partialDistanceCoverage*100)+' % de la distance estimée';
      }
      const distance = partialDistanceCoverage ?? partialCoverage;
      // La distance à vol d’oiseau affine le repère sans effacer le coût déjà observé par temps de trajet.
      const share = partialCoverage > 0 ? (3*partialCoverage + distance)/4 : distance;
      if (target !== null) {
        if (share > 0) {
          const coveredBudget = pointsForPrice(partialPrice,target*share);
          const weight = Math.min(1,2*Math.max(share,distance));
          budget += (coveredBudget-budget)*weight;
        }
        budget = Math.min(budget,pointsForPrice(partialPrice,target));
      }
    }
  } else if (target !== null) {
    budget = pointsForPrice(price,target);
    priceReason = 'Prix complet '+euro.format(price/100)+' · repère '+euro.format(target);
  }
  const crowd = largeTrain
    ? {peak:.5,bridge:2.5,quiet:3,neutral:2}[mainContext.kind]
    : mainContext.calendarPeak ? 1.5 : 2;
  const connections = changes <= 1 ? .5 : changes <= 3 ? .25 : 0;
  const departure = localDateTime(new Date(item.legs[0].startTime),from.tz).time;
  const earlyPenalty = departure >= '06:00' && departure < '08:00' ? .5 : 0;
  let points = budget+crowd+connections-earlyPenalty;
  if (price === null && partialPrice === null) {
    const products = [...fareTypes.values()];
    if (changes >= 3) {
      const atPeak = changes === 3 && mainContext.kind === 'peak';
      const level = changes >= 5 ? 'very-low' : changes === 4 || atPeak ? 'low' : 'warm';
      points = pointsWithinRating(points,level);
      priceReason += atPeak ? ' · 3 correspondances en créneau de pointe' : ' · Couleur liée au nombre de correspondances';
    } else if (products.includes('high-speed')) {
      points = pointsWithinRating(points,'warm');
      priceReason += ' · Grande vitesse hors offre petit prix';
    } else if (products.some(product => Object.hasOwn(lowCostProducts,product))) {
      points = pointsWithinRating(points,changes === 2 ? 'fair' : 'good');
    } else if (largeTrain === 'intercites' && changes <= 1) {
      points = pointsWithinRating(points,'good');
      priceReason += ' · Intercités de jour avec au plus 1 correspondance';
    }
  }
  const score = Math.round(Math.max(0,points)*10)/10;
  const number = scoreFormat.format(score)+'/10';
  const [,level] = ratingLevels.find(([minimum]) => score >= minimum);
  const measured = price !== null && target !== null;
  const note = (measured ? '' : '≈ ')+number;
  const detail = priceReason+' · '+(largeTrain || mainContext.calendarPeak
    ? 'Affluence estimée · '+mainContext.label : 'Affluence inconnue')+
    ' · '+changes+(changes === 1 ? ' correspondance' : ' correspondances')+
    (earlyPenalty ? ' · Départ entre 6 h et 8 h (-0,5 pt)' : '');
  return {score,note,level,detail};
}
