// Libellés de présentation, y compris pour les trajets de l'historique.
export const highSpeedLabel = 'Grande vitesse';
export const conventionalLabel = 'Hors grande vitesse';

const iconClasses = new Map([
  [highSpeedLabel,'high-speed'],
  [conventionalLabel,'conventional'],
  ['Régional','regional']
]);

export function categoryLabel(category) {
  switch (category?.toLowerCase()) {
    case 'grande vitesse': return highSpeedLabel;
    case 'sans grande vitesse':
    case 'hors grande vitesse': return conventionalLabel;
    default: return category || '';
  }
}

export function categoryMark(category) {
  const label = categoryLabel(category);
  const iconClass = iconClasses.get(label);
  if (!iconClass) return document.createTextNode(label);
  const mark = document.createElement('i');
  mark.className = 'rail-speed ' + iconClass;
  mark.setAttribute('role','img');
  mark.setAttribute('aria-label',label);
  mark.title = label;
  return mark;
}
