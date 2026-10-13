// Home: a real buddy preview, a small setup surface and honest live status.
// Uses existing IPC methods; demonstrations never record an answer.
import { createPreview } from './preview.js';
import { h, $, clone, dayKey, untilText, pausedText, radioGroup, setSeg, toast, glen } from './ui.js';

export function mountHome(root, app) {
  const label = (text) => h('span', { class: 'home-eyebrow', text });
  const welcome = h('h1', { id: 'h-home' });
  const stateText = h('span', { id: 'home-status', role: 'status' });
  const nextText = h('strong', { id: 'home-next' });
  const countText = h('strong', { id: 'home-count' });
  const meter = h('progress', { id: 'home-progress', max: 1, value: 0, 'aria-label': 'Selected reminder daily goal' });
  const previewHost = h('div', { class: 'stage home-stage', id: 'home-stage' },
    h('div', { class: 'home-stage-label', text: 'YOUR DESKTOP, WITH COMPANY' }));
  const picker = h('select', { class: 'input', id: 'home-reminder' });
  const demoButton = h('button', { type: 'button', class: 'btn primary', id: 'home-desktop', text: 'Try on my desktop' });
  const editButton = h('button', { type: 'button', class: 'btn ghost', text: 'All reminders', onclick: () => app.go('reminders') });
  const replay = h('button', { type: 'button', class: 'btn ghost small', id: 'home-replay', text: 'Replay', onclick: () => preview?.replay() });
  const nameInput = h('input', { class: 'input', id: 'home-name', type: 'text', autocomplete: 'off', maxlength: 96 });
  const nameError = h('p', { class: 'err', id: 'home-name-error', 'aria-live': 'polite' });
  const cadence = h('div', { class: 'seg', id: 'home-cadence', role: 'radiogroup', 'aria-label': 'Reminder interval' },
    ...[30, 45, 60, 90].map(n => h('button', { type: 'button', role: 'radio', 'data-value': n, 'aria-checked': 'false', text: `${n} min` })));
  const cadenceNote = h('p', { class: 'home-help', id: 'home-cadence-note' });
  const from = h('input', { class: 'input', type: 'time', id: 'home-from', required: true });
  const to = h('input', { class: 'input', type: 'time', id: 'home-to', required: true });
  const hoursHint = h('p', { class: 'home-help', id: 'home-hours-hint' });
  const saveHours = h('button', { type: 'submit', class: 'btn soft', id: 'home-save-hours', text: 'Save hours' });
  const hoursForm = h('form', { class: 'home-hours' },
    h('div', {}, h('label', { for: 'home-from', text: 'From' }), from),
    h('div', {}, h('label', { for: 'home-to', text: 'Until' }), to), saveHours);
  const focusInput = h('input', { type: 'checkbox', class: 'switch', 'data-setting': 'respectFullscreen' });
  const focusNote = h('span', { class: 'row-sub', id: 'home-focus-note' });
  const resume = h('button', { type: 'button', class: 'btn soft small', id: 'home-resume', text: 'Resume', hidden: true,
    onclick: () => app.call('setPause', null) });
  const pause = h('button', { type: 'button', class: 'btn ghost small', text: 'Pause 30 min',
    onclick: () => app.call('setPause', Date.now() + 30 * 60000) });

  root.append(
    h('header', { class: 'sec-head home-head' }, h('div', {}, label('SMALL CHECK-INS. YOUR KIND OF DAY.'), welcome),
      h('span', { class: 'pill home-local', text: 'On your computer' })),
    h('div', { class: 'home-hero' },
      h('div', { class: 'home-intro' },
        h('h2', { text: 'Make room for a little care.' }),
        h('p', { class: 'home-lede', text: 'Your buddy drops by. You take a moment for yourself. Back to your day.' }),
        h('div', { class: 'home-picker' }, h('label', { for: 'home-reminder', text: 'Try a reminder' }), picker),
        h('div', { class: 'home-actions' }, demoButton, editButton),
        h('p', { class: 'home-help', text: 'Try YES or Later in the bubble. Demos do not change your stats or schedule.' })),
      h('div', { class: 'home-demo' }, previewHost,
        h('div', { class: 'home-demo-foot' }, h('span', { text: 'Live preview · your buddy, your words' }), replay))),
    h('div', { class: 'home-pulse' },
      h('div', {}, label('NEXT CHECK-IN'), nextText, h('div', { class: 'home-status-line' }, stateText, resume, pause)),
      h('div', { class: 'home-progress' }, label('A MOMENT FOR YOU'), countText, meter)),
    h('section', { class: 'panel home-rhythm', 'aria-labelledby': 'home-rhythm-title' },
      h('div', { class: 'home-rhythm-head' }, h('div', {}, h('h2', { id: 'home-rhythm-title', text: 'Find your rhythm' }),
        h('p', { class: 'home-help', text: 'Quick changes for the selected reminder. Every other detail stays yours.' })),
        h('span', { class: 'pill', id: 'home-schedule-status' })),
      h('div', { class: 'home-setup-grid' },
        h('div', { class: 'home-field' }, h('label', { for: 'home-name', text: 'Call me' }), nameInput, nameError,
          h('p', { class: 'home-help', text: 'Used in reminders with {name}.' })),
        h('div', { class: 'home-field' }, h('span', { class: 'label', text: 'Check in every' }), cadence, cadenceNote)),
      hoursForm, hoursHint,
      h('label', { class: 'row home-focus' }, h('span', { class: 'row-text' },
        h('span', { class: 'row-title', text: 'Protect fullscreen time' }), focusNote), focusInput)),
    h('footer', { class: 'home-footer' }, h('span', { text: 'No account. No analytics. Your reminders stay here.' }),
      h('button', { type: 'button', class: 'btn ghost small', text: 'Meet your buddy', onclick: () => app.go('buddy') }))
  );
  app.bind(root);

  let selected = null;
  let preview = null;
  let active = false;
  let busy = false;
  let hoursDirty = false;
  let renderedId = null;
  let pickerKey = '';
  const current = () => app.state.reminders.find(r => r.id === selected);
  const draft = () => current() || { ...clone(app.state.templates.find(t => t.key === 'water')), id: 'home-demo' };
  function refreshPreview() {
    if (!active) return;
    if (!preview) preview = createPreview(previewHost, app, draft);
    else preview.update();
  }
  function paint() {
    const st = app.state;
    welcome.textContent = `Hey, ${st.settings.userName || 'friend'}.`;
    if (!st.reminders.some(r => r.id === selected)) {
      selected = st.reminders.find(r => r.enabled)?.id || st.reminders[0]?.id || null;
      hoursDirty = false;
    }
    const key = JSON.stringify(st.reminders.map(r => [r.id, r.title, r.emoji, r.enabled]));
    if (key !== pickerKey) {
      pickerKey = key;
      picker.replaceChildren(...st.reminders.map(r => h('option', { value: r.id, text: `${r.emoji} ${r.title}${r.enabled ? '' : ' · Off'}` })));
      if (!st.reminders.length) picker.append(h('option', { text: 'Water demo · create a reminder to schedule it', value: '' }));
    }
    picker.value = selected || '';
    picker.disabled = busy || !selected;
    demoButton.disabled = busy;
    if (document.activeElement !== nameInput) nameInput.value = st.settings.userName;
    const r = current();
    if (renderedId !== selected) hoursDirty = false;
    renderedId = selected;
    if (!hoursDirty) {
      from.value = r?.schedule.from || '09:00';
      to.value = r?.schedule.to || '18:00';
    }
    from.disabled = to.disabled = saveHours.disabled = busy || !r || r.schedule.mode !== 'interval';
    for (const b of cadence.querySelectorAll('button')) b.disabled = busy || !r || r.schedule.mode !== 'interval';
    setSeg(cadence, r?.schedule.mode === 'interval' ? r.schedule.every : null);
    // Custom intervals still leave the preset group keyboard reachable.
    if (![30, 45, 60, 90].includes(r?.schedule.every)) cadence.querySelector('button').tabIndex = 0;
    cadenceNote.textContent = !r ? 'Create a reminder to set a schedule.' : r.schedule.mode === 'times'
      ? 'Fixed times are set in Reminders.' : `Every ${r.schedule.every} minutes. Presets save immediately.`;
    $('#home-schedule-status', root).textContent = r ? (r.enabled ? 'Active' : 'Reminder off') : 'Demo only';
    hoursHint.textContent = !r ? 'The preview works even without a saved reminder.' : r.schedule.mode === 'times'
      ? 'Fixed-time reminders use their listed times. Edit them in Reminders.' : from.value === to.value
      ? 'Equal start and end times mean all day. Weekday choices stay unchanged.' : from.value > to.value
        ? 'These hours continue past midnight. Weekday choices stay unchanged.' : 'Active hours use your computer’s local time. Weekday choices stay unchanged.';
    refreshPreview();
    tick();
  }
  function tick() {
    const { runtime, settings, stats } = app.state;
    const r = current();
    const paused = runtime.pausedUntil > Date.now();
    const protectedNow = settings.respectFullscreen && runtime.focus?.protected;
    nextText.textContent = !r ? 'Start with one small habit' : !r.enabled ? `${r.title} is off` : paused ? 'Taking a breather'
      : protectedNow ? 'Waiting for a quieter moment' : runtime.next[r.id] ? `${r.title} · ${untilText(runtime.next[r.id])}` : 'Nothing else scheduled today';
    stateText.textContent = paused ? `Paused until ${pausedText(runtime.pausedUntil)}` : protectedNow ? 'Focus protected' : 'You’re in control';
    resume.hidden = !paused;
    pause.hidden = paused;
    const count = r ? stats[r.id]?.[dayKey()]?.yes || 0 : 0;
    countText.textContent = r ? `${count}${r.goal ? ` / ${r.goal}` : ''} ${count === 1 ? 'check-in' : 'check-ins'} today` : 'Your first check-in starts here';
    meter.hidden = !r?.goal;
    meter.max = r?.goal || 1;
    meter.value = Math.min(count, r?.goal || 1);
    focusNote.textContent = !settings.respectFullscreen ? 'Scheduled reminders can appear during fullscreen apps.'
      : runtime.focus?.available === false ? 'Detection unavailable. Use Pause to keep your focus.'
        : protectedNow ? 'Windows is holding interruptions. Scheduled reminders are waiting.'
          : 'Wait during fullscreen apps, presentations and Windows quiet time. Manual demos still work.';
  }
  async function saveSchedule(patch, success) {
    if (busy || !current()) return;
    busy = true;
    const r = current();
    paint();
    try {
      const result = await app.call('saveReminder', { ...clone(r), schedule: { ...clone(r.schedule), ...patch } });
      if (result) {
        if ('from' in patch || 'to' in patch) hoursDirty = false;
        toast(success);
      }
    } finally { busy = false; paint(); }
  }
  picker.addEventListener('change', () => { selected = picker.value; hoursDirty = false; paint(); });
  radioGroup(cadence, value => saveSchedule({ every: Number(value) }, `Check-ins set to every ${value} minutes`));
  for (const input of [from, to]) input.addEventListener('input', () => { hoursDirty = true; paint(); });
  hoursForm.addEventListener('submit', e => {
    e.preventDefault();
    if (hoursForm.reportValidity()) saveSchedule({ from: from.value, to: to.value }, 'Active hours saved');
  });
  nameInput.addEventListener('blur', async () => {
    const value = nameInput.value.trim();
    if (!value || glen(value) > 24) {
      nameError.textContent = 'Choose a name from 1 to 24 characters.';
      nameInput.setAttribute('aria-invalid', 'true');
      return;
    }
    nameError.textContent = '';
    nameInput.setAttribute('aria-invalid', 'false');
    if (value !== app.state.settings.userName) await app.update({ userName: value });
  });
  demoButton.addEventListener('click', async () => {
    if (await app.call('testReminder', clone(draft()))) toast('Buddy is on the way. This is a demo.');
  });
  app.onState(paint);
  paint();
  return {
    activate() { active = true; paint(); },
    deactivate() { active = false; preview?.destroy(); preview = null; },
    tick,
  };
}
