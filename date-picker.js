const monthLabel = new Intl.DateTimeFormat('fr-FR', {month:'long', year:'numeric', timeZone:'UTC'});
const fullDate = new Intl.DateTimeFormat('fr-FR', {dateStyle:'full', timeZone:'UTC'});

const dateKey = date => date.toISOString().slice(0,10);

function addDays(date, offset) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + offset);
  return result;
}

function addMonths(date, offset) {
  const result = new Date(date);
  result.setUTCMonth(result.getUTCMonth() + offset, 1);
  const monthEnd = new Date(result);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  result.setUTCDate(Math.min(date.getUTCDate(),monthEnd.getUTCDate()));
  return result;
}

export function createDatePicker(input, getToday) {
  const picker = input.parentElement;
  const trigger = picker.querySelector('#date-trigger');
  const popup = picker.querySelector('#calendar');
  const month = picker.querySelector('#calendar-month');
  const days = picker.querySelector('#calendar-days');
  const previous = picker.querySelector('#calendar-previous');
  const next = picker.querySelector('#calendar-next');
  let activeDay;

  function renderDays(focus = false) {
    const today = getToday();
    if (dateKey(activeDay) < today) activeDay = new Date(today);
    const activeKey = dateKey(activeDay);
    previous.disabled = activeKey.slice(0,7) === today.slice(0,7);
    const text = monthLabel.format(activeDay);
    if (month.textContent !== text) month.textContent = text;
    const monthStart = new Date(activeDay);
    monthStart.setUTCDate(1);
    const gridStart = addDays(monthStart, -((monthStart.getUTCDay() + 6) % 7));
    let focusButton;
    const cells = [];
    for (let i = 0; i < 42; i++) {
      const date = addDays(gridStart,i);
      const key = dateKey(date);
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.day = key;
      button.textContent = date.getUTCDate();
      button.setAttribute('aria-label',fullDate.format(date));
      button.setAttribute('aria-pressed',key === input.value);
      if (key === today) button.setAttribute('aria-current','date');
      button.classList.toggle('adjacent-month', date.getUTCMonth() !== monthStart.getUTCMonth());
      button.disabled = key < today;
      button.tabIndex = !button.disabled && key === activeKey ? 0 : -1;
      if (button.tabIndex === 0) focusButton = button;
      cells.push(button);
    }
    days.replaceChildren(...cells);
    if (focus) focusButton?.focus({preventScroll:true});
  }

  function sync() {
    const key = input.value || getToday();
    trigger.textContent = key.split('-').reverse().join('/');
    trigger.setAttribute('aria-label','Date du trajet, ' + fullDate.format(new Date(key)));
    if (!popup.hidden) renderDays();
  }

  function setValue(key) {
    input.value = key;
    sync();
  }

  function close(returnFocus = false) {
    popup.hidden = true;
    trigger.setAttribute('aria-expanded','false');
    if (returnFocus) trigger.focus({preventScroll:true});
  }

  function choose(key) {
    if (key < getToday()) return;
    close(true);
    setValue(key);
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }

  function position() {
    popup.style.left = '0px';
    const {right} = popup.getBoundingClientRect();
    popup.style.left = Math.min(0,document.documentElement.clientWidth - right - 8) + 'px';
  }

  trigger.addEventListener('click', () => {
    if (!popup.hidden) {
      close();
      return;
    }
    activeDay = new Date(input.value || getToday());
    popup.hidden = false;
    trigger.setAttribute('aria-expanded','true');
    renderDays(true);
    position();
  });
  for (const [button,offset] of [[previous,-1],[next,1]]) {
    button.addEventListener('click', () => {
      activeDay = addMonths(activeDay,offset);
      renderDays();
    });
  }
  picker.querySelector('#calendar-today').addEventListener('click', () => choose(getToday()));
  days.addEventListener('click', event => {
    const button = event.target.closest('button[data-day]');
    if (button) choose(button.dataset.day);
  });
  days.addEventListener('keydown', event => {
    const key = event.key;
    const offset = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7}[key];
    const weekday = (activeDay.getUTCDay() + 6) % 7;
    if (typeof offset === 'number') activeDay = addDays(activeDay,offset);
    else if (key === 'Home') activeDay = addDays(activeDay,-weekday);
    else if (key === 'End') activeDay = addDays(activeDay,6 - weekday);
    else if (key === 'PageUp' || key === 'PageDown') {
      activeDay = addMonths(activeDay,(key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1));
    } else return;
    event.preventDefault();
    renderDays(true);
  });
  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || popup.hidden) return;
    event.preventDefault();
    close(true);
  });
  picker.addEventListener('focusout', event => {
    if (!popup.hidden && event.relatedTarget && !picker.contains(event.relatedTarget)) close();
  });
  document.addEventListener('pointerdown', event => {
    if (!popup.hidden && !picker.contains(event.target)) close();
  });
  window.addEventListener('resize', () => { if (!popup.hidden) position(); });
  input.addEventListener('change',sync);
  sync();
  input.hidden = true;
  trigger.hidden = false;
  return {setValue,sync};
}
