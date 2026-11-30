import './polyfills';
import './style.css';
import { Geolocation, type Position } from '@capacitor/geolocation';
import { Capacitor } from '@capacitor/core';
import { SplashScreen } from '@capacitor/splash-screen';
import { Clipboard } from '@capacitor/clipboard';
import { Keyboard } from '@capacitor/keyboard';
import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerTypeHint,
} from '@capacitor/barcode-scanner';
import {
  getStore,
  MAX_CODE_LENGTH,
  type Fix,
  type Reading,
  type ReadingDetails,
  type ReadingsStore,
} from './db';
import { Printer } from './printer';
import { FileSaver } from './fileSaver';
import type { AreaFinder, ReverseGeocoder } from './geocoder';
import { NominatimGeocoder } from './nominatim';
import { exportFilename, formatReading, toCSV, toJSON, type ExportFormat } from './export';
import { commonCollector, countCollector } from './collectors';
import { createEditor } from './editor';
import { initTime } from './time';
import { PhotoImport, photoReading, type PickedPhoto } from './photoImport';

const STALE_FIX_MS = 3000;
// Hysteresis: turn green at GOOD_ACCURACY_M or better, but only drop back to
// amber once accuracy is worse than POOR_ACCURACY_M.
const GOOD_ACCURACY_M = 40;
const POOR_ACCURACY_M = 50;

// Error code the barcode scanner rejects with when the user cancels.
const SCAN_CANCELLED = 'OS-PLUG-BARC-0006';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <header class="toolbar">
    <button id="import-btn" type="button" class="text-btn">Import</button>
    <button id="select-btn" type="button" class="text-btn">Select</button>
  </header>
  <main class="card">
    <ol id="history-list" class="history-list"></ol>
  </main>
  <div id="action-bar" class="action-bar" hidden>
    <div class="action-group">
      <button id="labels-btn" type="button" class="text-btn" disabled>Labels</button>
      <button id="copy-btn" type="button" class="icon-btn" aria-label="Copy selected readings" disabled>
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      </button>
      <button id="download-btn" type="button" class="icon-btn" aria-label="Download selected readings" disabled>
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </button>
    </div>
    <button id="delete-btn" type="button" class="icon-btn" aria-label="Delete selected readings" disabled>
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
        <polyline points="3 6 5 6 21 6" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6M14 11v6" />
        <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      </svg>
    </button>
  </div>
  <div id="capture-bar" class="capture-bar">
  <button id="quick-btn" type="button" class="capture-btn no-fix"
    aria-label="Record location fix without a QR code">
    <svg class="icon icon-filled" viewBox="0 0 24 24" aria-hidden="true">
      <polygon points="3 11 22 2 13 21 11 13 3 11" />
    </svg>
  </button>
  <button id="fix-btn" type="button" class="capture-btn no-fix" aria-label="Scan QR code and record location fix">
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="3" width="5" height="5" rx="1" />
      <rect x="16" y="3" width="5" height="5" rx="1" />
      <rect x="3" y="16" width="5" height="5" rx="1" />
      <path d="M21 16h-3a2 2 0 0 0-2 2v3" />
      <path d="M12 7v3a2 2 0 0 1-2 2H7" />
      <path d="M21 21v.01M3 12h.01M12 3h.01M12 16v.01M16 12h1M21 12v.01M12 21v-1" />
    </svg>
    <svg class="icon icon-filled" viewBox="0 0 24 24" aria-hidden="true">
      <polygon points="3 11 22 2 13 21 11 13 3 11" />
    </svg>
  </button>
  </div>
  <dialog id="details" class="inspector details" aria-labelledby="details-title">
    <h2 id="details-title"><span id="details-heading">ID</span><span id="details-code" class="code"></span></h2>
    <form method="dialog" class="details-form">
      <label>
        Locality
        <input id="locality" type="text" autocapitalize="sentences" enterkeyhint="next" />
        <input id="locality2" type="text" autocapitalize="sentences" enterkeyhint="next"
          aria-label="Locality, second line" />
      </label>
      <label id="taxon-field">
        Taxon
        <input id="taxon" type="text" autocapitalize="sentences" autocorrect="off"
          spellcheck="false" enterkeyhint="next" />
      </label>
      <label>
        Collector
        <input id="collector" type="text" autocapitalize="words" autocorrect="off"
          spellcheck="false" enterkeyhint="done" />
      </label>
      <div class="dialog-actions">
        <button type="submit" value="discard" class="secondary-btn">Discard</button>
        <button type="submit" value="save">Save</button>
      </div>
    </form>
  </dialog>
  <dialog id="labels" class="sheet" aria-labelledby="labels-title">
    <header class="sheet-bar">
      <button id="labels-done" type="button" class="text-btn">Done</button>
      <h2 id="labels-title">Labels</h2>
      <button id="labels-print" type="button" class="text-btn">Print</button>
    </header>
    <div class="sheet-body">
      <div id="labels-status" class="labels-status" hidden>
        <p id="labels-message"></p>
        <div id="labels-failed" class="dialog-actions" hidden>
          <button id="labels-cancel" type="button" class="secondary-btn">Cancel</button>
          <button id="labels-retry" type="button" class="secondary-btn">Retry</button>
          <button id="labels-continue" type="button">Continue anyway</button>
        </div>
      </div>
      <div id="labels-content">
        <p class="sheet-note">Shown at twice actual size.</p>
        <div class="label-paper">
          <div id="label-preview" class="label-output"></div>
        </div>
      </div>
    </div>
  </dialog>
  <dialog id="export-menu" class="inspector" aria-labelledby="export-title">
    <h2 id="export-title"></h2>
    <form method="dialog">
      <div class="segmented" role="radiogroup" aria-label="Format">
        <label><input type="radio" name="export-format" value="json" /><span>JSON</span></label>
        <label><input type="radio" name="export-format" value="csv" /><span>CSV</span></label>
      </div>
      <div class="dialog-actions">
        <button type="submit" value="cancel" class="secondary-btn">Cancel</button>
        <button id="export-submit" type="submit" value="export"></button>
      </div>
    </form>
  </dialog>
  <dialog id="export-status" class="inspector" aria-labelledby="export-message">
    <p id="export-message" class="export-message"></p>
    <div class="dialog-actions">
      <button id="export-cancel" type="button" class="secondary-btn">Cancel</button>
      <button id="export-retry" type="button" class="secondary-btn" hidden>Retry</button>
      <button id="export-continue" type="button" hidden>Continue anyway</button>
    </div>
  </dialog>
  <dialog id="import-status" class="inspector" aria-labelledby="import-message">
    <p id="import-message" class="export-message"></p>
  </dialog>
  <dialog id="confirm-delete" class="inspector" aria-labelledby="confirm-title">
    <h2 id="confirm-title"></h2>
    <p class="confirm-note">This can't be undone.</p>
    <form method="dialog" class="dialog-actions">
      <button type="submit" value="cancel" class="secondary-btn">Cancel</button>
      <button type="submit" value="delete" class="danger-btn">Delete</button>
    </form>
  </dialog>
`;

const btn = document.querySelector<HTMLButtonElement>('#fix-btn')!;
const quickBtn = document.querySelector<HTMLButtonElement>('#quick-btn')!;
const captureBar = document.querySelector<HTMLElement>('#capture-bar')!;
const historyEl = document.querySelector<HTMLOListElement>('#history-list')!;
const selectBtn = document.querySelector<HTMLButtonElement>('#select-btn')!;
const importBtn = document.querySelector<HTMLButtonElement>('#import-btn')!;
const importStatusEl = document.querySelector<HTMLDialogElement>('#import-status')!;
const actionBar = document.querySelector<HTMLDivElement>('#action-bar')!;
const deleteBtn = document.querySelector<HTMLButtonElement>('#delete-btn')!;
const confirmEl = document.querySelector<HTMLDialogElement>('#confirm-delete')!;
const detailsEl = document.querySelector<HTMLDialogElement>('#details')!;
const localityInput = document.querySelector<HTMLInputElement>('#locality')!;
const locality2Input = document.querySelector<HTMLInputElement>('#locality2')!;
const taxonField = document.querySelector<HTMLLabelElement>('#taxon-field')!;
const taxonInput = document.querySelector<HTMLInputElement>('#taxon')!;
const collectorInput = document.querySelector<HTMLInputElement>('#collector')!;
const labelsBtn = document.querySelector<HTMLButtonElement>('#labels-btn')!;
const labelsEl = document.querySelector<HTMLDialogElement>('#labels')!;
const labelsDoneBtn = document.querySelector<HTMLButtonElement>('#labels-done')!;
const labelsPrintBtn = document.querySelector<HTMLButtonElement>('#labels-print')!;
const labelPreview = document.querySelector<HTMLDivElement>('#label-preview')!;
const labelsStatus = document.querySelector<HTMLDivElement>('#labels-status')!;
const labelsFailed = document.querySelector<HTMLDivElement>('#labels-failed')!;
const labelsContent = document.querySelector<HTMLDivElement>('#labels-content')!;
const labelsCancelBtn = document.querySelector<HTMLButtonElement>('#labels-cancel')!;
const labelsRetryBtn = document.querySelector<HTMLButtonElement>('#labels-retry')!;
const labelsContinueBtn = document.querySelector<HTMLButtonElement>('#labels-continue')!;
const copyBtn = document.querySelector<HTMLButtonElement>('#copy-btn')!;
const downloadBtn = document.querySelector<HTMLButtonElement>('#download-btn')!;
const exportMenuEl = document.querySelector<HTMLDialogElement>('#export-menu')!;
const exportStatusEl = document.querySelector<HTMLDialogElement>('#export-status')!;
const exportCancelBtn = document.querySelector<HTMLButtonElement>('#export-cancel')!;
const exportRetryBtn = document.querySelector<HTMLButtonElement>('#export-retry')!;
const exportContinueBtn = document.querySelector<HTMLButtonElement>('#export-continue')!;

// What gets printed: a copy of the labels outside #app, shown only by the
// print stylesheet (which hides #app, and with it the open labels sheet).
const labelPrintEl = document.createElement('div');
labelPrintEl.className = 'label-output print-only';
document.body.append(labelPrintEl);

let store: ReadingsStore | null = null;

// All readings, as last loaded into the list.
let readings: Reading[] = [];

// Most recent position from the location watch; null when we have no usable fix.
let currentFix: Position | null = null;

// The last position received, however old: what a capture records when there
// is no current fix.
let lastPosition: Position | null = null;

// Told of every change to currentFix (the editor's map shows it).
const fixListeners = new Set<(fix: Position | null) => void>();

// Region lookups run only on demand: when a reading is opened in the editor,
// and for labels and exports. See dev-docs/reverse-geocoding.md.
const geocoder: ReverseGeocoder & AreaFinder = new NominatimGeocoder();

// Look up a reading's place and save it. Resolves with the updated reading,
// which also replaces the old one in `readings`.
async function resolvePlace(r: Reading): Promise<Reading> {
  const place = await geocoder.lookup(r.latitude, r.longitude);
  if (!store) throw new Error('storage unavailable');
  await store.setPlace(r.id, place);
  const updated: Reading = {
    ...r,
    region: place.region,
    place: { source: place.source, details: place.details },
  };
  const i = readings.findIndex((x) => x.id === r.id);
  if (i >= 0) readings[i] = updated;
  return updated;
}

const set = (id: string, value: string) => {
  document.querySelector<HTMLElement>(`#${id}`)!.textContent = value;
};

const editor = createEditor({
  lookUpPlace: resolvePlace,
  placeAt: (latitude, longitude) => geocoder.lookup(latitude, longitude),
  regionArea(region, place) {
    const area = place && geocoder.areaOf(place);
    return area ? Promise.resolve(area) : geocoder.findArea(region);
  },
  readings: () => readings,
  watchPosition(listener) {
    const onFix = (fix: Position | null) =>
      listener(fix && { latitude: fix.coords.latitude, longitude: fix.coords.longitude });
    fixListeners.add(onFix);
    onFix(currentFix);
    return () => fixListeners.delete(onFix);
  },
  async save(r) {
    if (!store) throw new Error('storage unavailable');
    await store.updateReading(r);
    countCollector(r.collector);
    await refreshHistory();
  },
});

// Selection mode: rows toggle selection instead of opening the editor,
// and the capture buttons are replaced by the action bar.
let selecting = false;
const selected = new Set<number>();

function renderSelection() {
  app.classList.toggle('selecting', selecting);
  selectBtn.textContent = selecting ? 'Cancel' : 'Select';
  selectBtn.disabled = !selecting && historyEl.childElementCount === 0;
  actionBar.hidden = !selecting;
  importBtn.hidden = selecting;
  captureBar.hidden = selecting;
  deleteBtn.disabled = selected.size === 0;
  labelsBtn.disabled = selected.size === 0;
  copyBtn.disabled = selected.size === 0;
  downloadBtn.disabled = selected.size === 0;
  for (const item of historyEl.querySelectorAll<HTMLButtonElement>('.reading')) {
    const isSelected = selected.has(Number(item.dataset.id));
    item.classList.toggle('selected', isSelected);
    if (selecting) item.setAttribute('aria-pressed', String(isSelected));
    else item.removeAttribute('aria-pressed');
  }
}

function setSelecting(on: boolean) {
  selecting = on;
  selected.clear();
  renderSelection();
}

function onReadingTap(id: number) {
  // Look the reading up again: a region lookup may have replaced it.
  const r = readings.find((x) => x.id === id);
  if (!r) return;
  if (!selecting) {
    editor.open(r);
    return;
  }
  if (selected.has(r.id)) selected.delete(r.id);
  else selected.add(r.id);
  renderSelection();
}

async function refreshHistory() {
  if (!store) return;
  const count = await store.getReadingCount();
  readings = await store.getReadings(count);
  historyEl.replaceChildren(
    ...readings.map((r) => {
      const li = document.createElement('li');
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'reading';
      item.dataset.id = String(r.id);
      const check = document.createElement('span');
      check.className = 'check';
      check.setAttribute('aria-hidden', 'true');
      const codeEl = document.createElement('span');
      codeEl.className = 'code';
      codeEl.textContent = r.code;
      // The taxon, else the locality, else a faint "no locality".
      const noteEl = document.createElement('span');
      noteEl.className = r.taxon ? 'note taxon' : r.locality ? 'note locality' : 'note none';
      noteEl.textContent = r.taxon ?? r.locality ?? 'no locality';
      item.append(check, codeEl, noteEl);
      item.addEventListener('click', () => onReadingTap(r.id));
      li.append(item);
      return li;
    }),
  );
  renderSelection();
}

selectBtn.addEventListener('click', () => setSelecting(!selecting));

deleteBtn.addEventListener('click', () => {
  const n = selected.size;
  set('confirm-title', `Delete ${n} reading${n === 1 ? '' : 's'}?`);
  confirmEl.returnValue = '';
  confirmEl.showModal();
});

confirmEl.addEventListener('close', async () => {
  if (confirmEl.returnValue !== 'delete' || !store) return;
  try {
    await store.deleteReadings([...selected]);
    setSelecting(false);
    await refreshHistory();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    alert(`Readings not deleted: ${msg}`);
  }
});

// One specimen label per reading, styled after the old app's labels: a
// locality block (ending with the collector), the taxon (if any), and the ID
// in large type.
function labelFor(r: Reading): HTMLElement {
  const { date, time } = formatReading(r);
  const span = (text: string, className?: string) => {
    const el = document.createElement('span');
    el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const block = (className: string, lines: HTMLElement[]) => {
    const div = document.createElement('div');
    div.className = className;
    div.append(...lines);
    return div;
  };
  const label = document.createElement('div');
  label.className = 'single-label';
  // The time follows the date on the same row, set off by a fixed gap.
  const dateTime = span(date);
  dateTime.append(span(time, 'label-time'));
  const locality = [
    r.region ? span(r.region) : null,
    r.locality ? span(r.locality) : null,
    r.locality2 ? span(r.locality2) : null,
    span(
      `${r.latitude.toFixed(5)}, ${r.longitude.toFixed(5)}` +
        (r.accuracy != null ? ` ±${r.accuracy.toFixed(0)}m` : ''),
    ),
    dateTime,
    r.elevation != null ? span(`elev. ${r.elevation.toFixed(0)}m`) : null,
    r.collector ? span(r.collector) : null,
  ];
  label.append(block('label-locality', locality.filter((el) => el != null)));
  if (r.taxon) label.append(block('label-notes', [span(r.taxon)]));
  label.append(block('label-taxonomy', [span(r.code, 'label-id')]));
  return label;
}

// The selected readings, oldest first.
function selectedReadings(): Reading[] {
  return readings
    .filter((r) => selected.has(r.id))
    .sort((a, b) => a.recordedAt - b.recordedAt);
}

function renderLabels() {
  const chosen = selectedReadings();
  labelPreview.replaceChildren(...chosen.map(labelFor));
  labelPrintEl.replaceChildren(...chosen.map(labelFor));
  labelsStatus.hidden = true;
  labelsContent.hidden = false;
  labelsPrintBtn.disabled = false;
}

// Either the labels, or a message (with the failure buttons when `failed`).
function showLabelsStatus(message: string, failed = false) {
  set('labels-message', message);
  labelsFailed.hidden = !failed;
  labelsStatus.hidden = false;
  labelsContent.hidden = true;
  labelsPrintBtn.disabled = true;
}

// Look up places for the readings that lack one, calling `progress` with a
// status message before the first lookup and as each one settles. Resolves
// with a failure message, or null when every reading has a place.
async function lookUpPlaces(rs: Reading[], progress: (message: string) => void): Promise<string | null> {
  const pending = rs.filter((r) => r.place == null);
  if (pending.length === 0) return null;
  let settled = 0;
  const report = () => progress(`Reverse geocoding… ${settled} of ${pending.length}`);
  report();
  const results = await Promise.allSettled(
    pending.map((r) =>
      resolvePlace(r).finally(() => {
        settled++;
        report();
      }),
    ),
  );
  const failed = results.filter((res) => res.status === 'rejected').length;
  if (failed === 0) return null;
  return `Couldn't look up the region for ${failed} of ${pending.length} reading${pending.length === 1 ? '' : 's'}.`;
}

// Each opening of the sheet (and each retry) is a new run; lookups from an
// earlier run still save their results but no longer update the sheet.
let labelsRun = 0;

// Look up regions for the selected readings that lack one, then show the labels.
async function prepareLabels() {
  const run = ++labelsRun;
  const failure = await lookUpPlaces(selectedReadings(), (message) => {
    if (run === labelsRun) showLabelsStatus(message);
  });
  if (run !== labelsRun) return;
  if (failure) showLabelsStatus(failure, true);
  else renderLabels();
}

labelsBtn.addEventListener('click', () => {
  labelsEl.querySelector('.sheet-body')!.scrollTop = 0;
  labelsEl.showModal();
  prepareLabels();
});

// Slide the sheet out, then close it.
function closeLabels() {
  labelsEl.classList.add('closing');
  const done = () => {
    labelsEl.classList.remove('closing');
    labelsEl.close();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done();
  else labelsEl.addEventListener('animationend', done, { once: true });
}

labelsDoneBtn.addEventListener('click', closeLabels);
labelsCancelBtn.addEventListener('click', closeLabels);
labelsRetryBtn.addEventListener('click', prepareLabels);

// Also covers closing by other means, such as Android's back button.
labelsEl.addEventListener('close', () => {
  labelsRun++;
});

async function printLabels() {
  labelsPrintBtn.disabled = true;
  try {
    await Printer.printWebView({ jobName: 'Specimen Labels' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    alert(`Labels not printed: ${msg}`);
  } finally {
    labelsPrintBtn.disabled = false;
  }
}

labelsPrintBtn.addEventListener('click', printLabels);

// Show the labels, without a region on the readings that failed, and print.
labelsContinueBtn.addEventListener('click', () => {
  labelsRun++;
  renderLabels();
  printLabels();
});

// Copy and Download: choose JSON or CSV (each action preselects its own last
// choice), look up any missing regions as for labels, then put the selected
// readings on the clipboard or save them to a file.
type ExportAction = 'copy' | 'download';

const EXPORT_ACTIONS: Record<ExportAction, { verb: string; formatKey: string }> = {
  copy: { verb: 'Copy', formatKey: 'copyFormat' },
  download: { verb: 'Download', formatKey: 'downloadFormat' },
};

function loadExportFormat(action: ExportAction): ExportFormat {
  try {
    return localStorage.getItem(EXPORT_ACTIONS[action].formatKey) === 'csv' ? 'csv' : 'json';
  } catch {
    return 'json';
  }
}

function saveExportFormat(action: ExportAction, format: ExportFormat) {
  try {
    localStorage.setItem(EXPORT_ACTIONS[action].formatKey, format);
  } catch {
    // Not worth bothering the user about.
  }
}

// The export being set up or run.
let exportAction: ExportAction = 'copy';
let exportFormat: ExportFormat = 'json';

function openExportMenu(action: ExportAction) {
  exportAction = action;
  const n = selected.size;
  const { verb } = EXPORT_ACTIONS[action];
  set('export-title', `${verb} ${n} reading${n === 1 ? '' : 's'} as`);
  set('export-submit', verb);
  const format = loadExportFormat(action);
  exportMenuEl.querySelector<HTMLInputElement>(`input[value="${format}"]`)!.checked = true;
  exportMenuEl.returnValue = '';
  exportMenuEl.showModal();
}

copyBtn.addEventListener('click', () => openExportMenu('copy'));
downloadBtn.addEventListener('click', () => openExportMenu('download'));

exportMenuEl.addEventListener('close', () => {
  if (exportMenuEl.returnValue !== 'export') return;
  const checked = exportMenuEl.querySelector<HTMLInputElement>('input[name="export-format"]:checked');
  exportFormat = checked?.value === 'csv' ? 'csv' : 'json';
  saveExportFormat(exportAction, exportFormat);
  prepareExport();
});

// Runs work as for labels: closing the status dialog makes earlier lookups stale.
let exportRun = 0;

function showExportStatus(message: string, failed = false) {
  set('export-message', message);
  exportRetryBtn.hidden = !failed;
  exportContinueBtn.hidden = !failed;
  if (!exportStatusEl.open) exportStatusEl.showModal();
}

async function prepareExport() {
  const run = ++exportRun;
  const failure = await lookUpPlaces(selectedReadings(), (message) => {
    if (run === exportRun) showExportStatus(message);
  });
  if (run !== exportRun) return;
  if (failure) {
    showExportStatus(failure, true);
    return;
  }
  exportStatusEl.close();
  exportReadings();
}

async function exportReadings() {
  const chosen = selectedReadings();
  const format = exportFormat;
  const text = format === 'csv' ? toCSV(chosen) : toJSON(chosen);
  const n = chosen.length;
  const what = `${n} reading${n === 1 ? '' : 's'} as ${format.toUpperCase()}`;
  try {
    if (exportAction === 'copy') {
      await Clipboard.write({ string: text });
      showToast(`Copied ${what}`);
    } else {
      const { saved } = await FileSaver.saveFile({
        filename: exportFilename(format),
        contents: text,
        mimeType: format === 'csv' ? 'text/csv' : 'application/json',
      });
      if (saved) showToast(`Saved ${what}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    alert(`Readings not ${exportAction === 'copy' ? 'copied' : 'saved'}: ${msg}`);
  }
}

exportCancelBtn.addEventListener('click', () => exportStatusEl.close());
exportRetryBtn.addEventListener('click', prepareExport);
exportContinueBtn.addEventListener('click', () => {
  exportStatusEl.close();
  exportReadings();
});

// Also covers closing by other means, such as Android's back button.
exportStatusEl.addEventListener('close', () => {
  exportRun++;
});

// A brief confirmation at the bottom of the screen.
const toastEl = document.createElement('div');
toastEl.className = 'toast';
toastEl.setAttribute('role', 'status');
document.body.append(toastEl);
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function showToast(message: string) {
  toastEl.textContent = message;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 2000);
}

// Tapping the backdrop (outside the dialog box) closes a dialog.
for (const dialog of [confirmEl, exportMenuEl]) {
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
}

let fixIsGood = false;

// Amber when there's no fix; otherwise green/amber per the accuracy thresholds.
function render() {
  if (currentFix == null) {
    fixIsGood = false;
  } else {
    const limit = fixIsGood ? POOR_ACCURACY_M : GOOD_ACCURACY_M;
    fixIsGood = currentFix.coords.accuracy <= limit;
  }
  for (const b of [btn, quickBtn]) {
    b.classList.toggle('good-fix', fixIsGood);
    b.classList.toggle('no-fix', !fixIsGood);
  }
  for (const listener of fixListeners) listener(currentFix);
}

async function ensurePermission(): Promise<boolean> {
  // On native platforms this prompts for permission the first time.
  if (!Capacitor.isNativePlatform()) return true;
  const perm = await Geolocation.checkPermissions();
  if (perm.location === 'granted') return true;
  const req = await Geolocation.requestPermissions();
  return req.location === 'granted';
}

// Each start bumps the generation, so a watch that is still being set up
// when we stop (or restart) gets cleared instead of left running.
let watchGeneration = 0;
let watchId: string | null = null;
let staleTimer: ReturnType<typeof setInterval> | undefined;

// The time we received the current fix, used to detect when updates stop.
let fixReceivedAt = 0;

function onPosition(pos: Position | null) {
  if (pos) {
    lastPosition = pos;
    // When a watch starts, iOS typically delivers its last known location
    // first, which may be minutes old; don't treat that as a current fix.
    if (Date.now() - pos.timestamp > STALE_FIX_MS) return;
    currentFix = pos;
    fixReceivedAt = Date.now();
  } else {
    currentFix = null;
  }
  render();
}

// The OS may simply stop delivering updates when signal is lost, so treat
// an old fix as no fix.
function checkStale() {
  if (currentFix && Date.now() - fixReceivedAt > STALE_FIX_MS) {
    currentFix = null;
    render();
  }
}

async function startWatching() {
  stopWatching();
  const generation = watchGeneration;
  try {
    if (!(await ensurePermission())) return;
    if (generation !== watchGeneration) return;
    const id = await Geolocation.watchPosition(
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 0,
        // Android only; iOS delivers updates as CoreLocation produces them.
        interval: 200,
        minimumUpdateInterval: 200,
      },
      onPosition,
    );
    if (generation !== watchGeneration) {
      await Geolocation.clearWatch({ id });
      return;
    }
    watchId = id;
    staleTimer = setInterval(checkStale, 500);
  } catch (err) {
    console.warn('Location watch failed:', err);
  }
}

function stopWatching() {
  watchGeneration++;
  clearInterval(staleTimer);
  if (watchId) {
    Geolocation.clearWatch({ id: watchId });
    watchId = null;
  }
  currentFix = null;
  render();
}

// Scan a QR code with the native live scanner. Resolves to null if the user cancels.
async function scanQrCode(): Promise<string | null> {
  try {
    const result = await CapacitorBarcodeScanner.scanBarcode({
      hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
      scanInstructions: 'Point the camera at the QR code',
    });
    return result.ScanResult;
  } catch (err) {
    if ((err as { code?: string }).code === SCAN_CANCELLED) return null;
    throw err;
  }
}

// Defaults for the next reading's locality, taken from the last saved one:
// the two lines, always saved together since they describe one place. (The
// collector defaults to the most used one; see collectors.ts.) Kept in
// localStorage: losing them (the OS may clear web storage) only means
// retyping them.
const LAST_DETAILS_KEY = 'lastDetails';

type RememberedDetails = Pick<ReadingDetails, 'locality' | 'locality2'>;

function loadLastDetails(): Partial<RememberedDetails> {
  try {
    return JSON.parse(localStorage.getItem(LAST_DETAILS_KEY) ?? '{}');
  } catch {
    return {};
  }
}

function saveLastDetails({ locality, locality2 }: RememberedDetails) {
  try {
    localStorage.setItem(LAST_DETAILS_KEY, JSON.stringify({ locality, locality2 }));
  } catch {
    // Not worth bothering the user about.
  }
}

// Ask for the optional locality (two lines), taxon and collector, for one
// reading (its code shown in the title) or, with no taxon, for a batch of
// imported photos. A single imported photo asks for the taxon first. Resolves
// to null if the user discards the reading(s).
function askDetails(
  what: { code: string; imported?: boolean } | { photos: number },
): Promise<Omit<ReadingDetails, 'code'> | null> {
  const batch = 'photos' in what;
  set('details-heading', batch ? `${what.photos} photos` : 'ID');
  set('details-code', batch ? '' : what.code);
  taxonField.hidden = batch;
  const localityField = localityInput.closest('label')!;
  if (!batch && what.imported) localityField.before(taxonField);
  else localityField.after(taxonField);
  const last = loadLastDetails();
  localityInput.value = last.locality ?? '';
  locality2Input.value = last.locality2 ?? '';
  taxonInput.value = '';
  collectorInput.value = commonCollector() ?? '';
  detailsEl.returnValue = '';
  detailsEl.showModal();
  return new Promise((resolve) => {
    detailsEl.addEventListener(
      'close',
      () => {
        if (detailsEl.returnValue !== 'save') {
          resolve(null);
          return;
        }
        const text = (input: HTMLInputElement) => input.value.trim() || null;
        const details = {
          locality: text(localityInput),
          locality2: text(locality2Input),
          taxon: batch ? null : text(taxonInput),
          collector: text(collectorInput),
        };
        saveLastDetails(details);
        resolve(details);
      },
      { once: true },
    );
  });
}

// The keyboard's return key would submit the form with its first button
// (Discard), so make it move to the next shown field (in their current order)
// or dismiss the keyboard instead.
detailsEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
  e.preventDefault();
  const inputs = [...detailsEl.querySelectorAll<HTMLInputElement>('input')].filter(
    (input) => !input.closest('[hidden]'),
  );
  const next = inputs[inputs.indexOf(e.target) + 1];
  if (next) next.focus();
  else e.target.blur();
});

let scanning = false;

async function recordFix() {
  // Keep the fix from when the user tapped: on Android the scanner covers the
  // app, which stops the location watch until we're back in the foreground.
  if (scanning) return;
  const fix = captureFix();
  if (!fix) return;
  scanning = true;
  let code: string | null;
  try {
    code = await scanQrCode();
  } catch (scanErr) {
    const msg = scanErr instanceof Error ? scanErr.message : String(scanErr);
    alert(`Scan failed: ${msg}`);
    return;
  } finally {
    scanning = false;
  }
  if (code == null) return;
  if (code.length > MAX_CODE_LENGTH) {
    alert(`Not a valid ID: QR code is longer than ${MAX_CODE_LENGTH} characters.`);
    return;
  }
  await saveCapture(fix, code);
}

// Record the current fix without scanning, under the next free "impN" ID.
async function recordFixWithoutCode() {
  if (scanning) return;
  const fix = captureFix();
  if (!fix) return;
  await saveCapture(fix, importCodes()());
}

// The fix a capture records: the current one, else the last position
// received, at the tap's time and with unknown accuracy (it may be far out of
// date). Alerts and gives null if no position has come in at all.
function captureFix(): Fix | null {
  if (currentFix) return fixFromPosition(currentFix);
  if (lastPosition) {
    return { ...fixFromPosition(lastPosition), accuracy: null, recordedAt: Date.now() };
  }
  alert('No location yet. Wait a moment and try again.');
  return null;
}

// Ask for the details of a captured reading, then save it.
async function saveCapture(fix: Fix, code: string) {
  const details = await askDetails({ code });
  if (!details) return;
  try {
    if (!store) throw new Error('storage unavailable');
    await store.insertReading(fix, { code, ...details });
    countCollector(details.collector);
    await refreshHistory();
    historyEl.parentElement!.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (saveErr) {
    const msg = saveErr instanceof Error ? saveErr.message : String(saveErr);
    alert(`Fix not saved: ${msg}`);
  }
}

btn.addEventListener('click', recordFix);
quickBtn.addEventListener('click', recordFixWithoutCode);

function fixFromPosition(pos: Position): Fix {
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    elevation: pos.coords.altitude ?? null,
    // Whole milliseconds: iOS reports fractions.
    recordedAt: Math.round(pos.timestamp),
  };
}

let importing = false;

// The ID given to an imported photo without a QR code, or to a reading
// captured without one, e.g. "imp3".
const IMPORT_CODE = /^imp(\d+)$/i;

// A source of such IDs: imp1, imp2, …, skipping numbers already in use.
function importCodes(): () => string {
  const used = new Set(
    readings.map((r) => IMPORT_CODE.exec(r.code)?.[1]).filter((n) => n != null).map(Number),
  );
  let next = 1;
  return () => {
    while (used.has(next)) next++;
    used.add(next);
    return `imp${next}`;
  };
}

// Import readings from photos, each of which needs a location and a capture
// time, and at most one QR code (none gives the next free "impN" ID). A single
// reading gets the details dialog, as when capturing; several get it without the
// taxon, and its values go to all of them.
async function importPhotos() {
  if (importing) return;
  importing = true;
  let photos: PickedPhoto[];
  // Reading the photos can take a while (some may first download from iCloud).
  const progress = await PhotoImport.addListener('importProgress', ({ done, total }) => {
    set('import-message', `Reading photos… ${done} of ${total}`);
    if (!importStatusEl.open) importStatusEl.showModal();
  });
  try {
    ({ photos } = await PhotoImport.pickPhotos());
  } finally {
    importing = false;
    progress.remove();
    importStatusEl.close();
  }
  if (photos.length === 0) return;

  // Photos not imported, and why.
  const problems: { name: string; problem: string }[] = [];
  const toSave: { fix: Fix; code: string }[] = [];
  // Importing a photo again would duplicate its reading. A photo without a QR
  // code was given an "impN" ID, so it matches any such reading at its time.
  const dupKey = (code: string, recordedAt: number) =>
    `${IMPORT_CODE.test(code) ? '' : code}@${recordedAt}`;
  const seen = new Set(readings.map((r) => dupKey(r.code, r.recordedAt)));
  const importCode = importCodes();
  photos.forEach((p, i) => {
    const name = p.name ?? `Photo ${i + 1}`;
    const result = photoReading(p);
    if ('problem' in result) {
      problems.push({ name, problem: result.problem });
      return;
    }
    const key = dupKey(result.code, result.fix.recordedAt);
    if (seen.has(key)) {
      problems.push({ name, problem: 'already in the list' });
      return;
    }
    seen.add(key);
    toSave.push({ fix: result.fix, code: result.code || importCode() });
  });

  if (photos.length === 1 && toSave.length === 0) {
    alert(`Photo not imported: ${problems[0].problem}.`);
    return;
  }
  let details: Omit<ReadingDetails, 'code'> | null = null;
  if (toSave.length > 0) {
    details = await askDetails(
      toSave.length === 1
        ? { code: toSave[0].code, imported: true }
        : { photos: toSave.length },
    );
    if (!details) return;
  }

  let saved = 0;
  let saveError: string | null = null;
  try {
    if (!store) throw new Error('storage unavailable');
    for (const { fix, code } of toSave) {
      await store.insertReading(fix, { code, ...details! });
      countCollector(details!.collector);
      saved++;
    }
  } catch (saveErr) {
    const msg = saveErr instanceof Error ? saveErr.message : String(saveErr);
    saveError = `Not saved: ${msg}`;
  }
  if (saved > 0) {
    await refreshHistory();
    // The newest imported reading; older photos land further down the list.
    const newest = toSave
      .slice(0, saved)
      .reduce((a, b) => (b.fix.recordedAt > a.fix.recordedAt ? b : a));
    revealReading(newest.code, newest.fix.recordedAt);
  }
  const what = `${saved} reading${saved === 1 ? '' : 's'}`;
  const notes = problems.map(({ name, problem }) => `${name}: ${problem}`);
  if (saveError) notes.push(saveError);
  if (notes.length === 0) showToast(`Imported ${what}`);
  else alert(`Imported ${what} from ${photos.length} photos.\n\n${notes.join('\n')}`);
}

// Scroll a reading into view, found by its code and time (the caller doesn't
// know its id).
function revealReading(code: string, recordedAt: number) {
  const r = readings.find((x) => x.code === code && x.recordedAt === recordedAt);
  if (!r) return;
  historyEl
    .querySelector(`[data-id="${r.id}"]`)
    ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Any failure, including an unexpected one, is reported rather than lost.
importBtn.addEventListener('click', () =>
  importPhotos().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    alert(`Import failed: ${msg}`);
  }),
);
render();
renderSelection();

// The page itself doesn't scroll (capacitor.config.ts), so a focused field
// must be brought into view within its own scrolling area, such as the
// editor's body, and that area must end above the keyboard.
function revealFocused() {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.scrollIntoView({ block: 'nearest' });
  }
}

// Also when focus moves while the keyboard is up (e.g. Return to the next field).
document.addEventListener('focusin', () => requestAnimationFrame(revealFocused));

if (Capacitor.getPlatform() === 'ios') {
  // The web view stays full height (resize: none), so screens that hold
  // fields subtract --keyboard-height. Set it as the keyboard starts to
  // appear, and reveal the field against the new layout straight away.
  const root = document.documentElement;
  Keyboard.addListener('keyboardWillShow', ({ keyboardHeight }) => {
    root.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
    revealFocused();
  });
  Keyboard.addListener('keyboardWillHide', () => {
    root.style.setProperty('--keyboard-height', '0px');
  });
  // Keep the keyboard's accessory bar, which the plugin hides by default.
  Keyboard.setAccessoryBarVisible({ isVisible: true });
} else {
  // Android resizes the web view itself.
  window.addEventListener('resize', revealFocused);
}

// Watch location only while the app is in the foreground.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') startWatching();
  else stopWatching();
});
if (document.visibilityState === 'visible') startWatching();

// Load Temporal if needed, open the database and show any previously saved
// readings on startup. The native splash screen stays up until then
// (launchAutoHide is off), so the user never sees a blank web view.
(async () => {
  try {
    await initTime();
    store = await getStore();
    await refreshHistory();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await SplashScreen.hide();
    alert(`Storage unavailable: ${msg}`);
  } finally {
    await SplashScreen.hide();
  }
})();
