const $ = (id) => document.getElementById(id);
const SLOTS = [['front', 'Przód'], ['back', 'Tył'], ['extra', 'Dodatkowe']];
const MAX_SIDE = 2000;

let db;
let current = null; // product being edited
let slot = null;    // photo slot waiting for the camera
let reader = null;
let zipFile = null;

// ---------- storage ----------
function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('bakebuddy-scanner', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('products', { keyPath: 'ean' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function run(mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('products', mode);
    const request = action(tx.objectStore('products'));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

const getAll = () => run('readonly', (s) => s.getAll());
const get = (ean) => run('readonly', (s) => s.get(ean));
const save = (product) => run('readwrite', (s) => s.put(product));
const remove = (ean) => run('readwrite', (s) => s.delete(ean));
const clearAll = () => run('readwrite', (s) => s.clear());

// ---------- views ----------
function show(view) {
  for (const name of ['list', 'scan', 'product']) $(`view-${name}`).hidden = name !== view;
}

function resetExport() {
  zipFile = null;
  if ($('link-download').href) URL.revokeObjectURL($('link-download').href);
  $('btn-share').hidden = true;
  $('link-download').hidden = true;
}

async function showList() {
  stopScanner();
  resetExport();
  const products = (await getAll()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  $('list').replaceChildren(...products.map((product) => {
    const missing = SLOTS.slice(0, 2).filter(([key]) => !product[key]).map(([, label]) => label.toLowerCase());
    const status = document.createElement('span');
    status.textContent = missing.length ? `brak: ${missing.join(', ')}` : '✓';
    status.className = missing.length ? 'missing' : '';
    const button = document.createElement('button');
    button.append(product.ean, status);
    button.onclick = () => showProduct(product.ean);
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
  $('empty').hidden = products.length > 0;
  $('export-box').hidden = products.length === 0;
  $('counter').textContent = `${products.length} szt.`;
  show('list');
}

async function showProduct(ean) {
  stopScanner();
  current = await get(ean);
  if (!current) {
    current = { ean, createdAt: new Date().toISOString() };
    await save(current);
  }
  renderProduct();
  show('product');
}

function renderProduct() {
  $('product-ean').textContent = current.ean;
  for (const img of $('slots').querySelectorAll('img')) URL.revokeObjectURL(img.src);
  $('slots').replaceChildren(...SLOTS.map(([key, label]) => {
    const button = document.createElement('button');
    button.className = 'slot';
    if (current[key]) {
      const img = document.createElement('img');
      img.src = URL.createObjectURL(current[key]);
      img.alt = label;
      button.append(img);
    } else {
      button.textContent = `+ ${label}`;
    }
    button.onclick = () => {
      slot = key;
      $('file').value = '';
      $('file').click();
    };
    return button;
  }));
}

// ---------- photos ----------
async function resize(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob'))), 'image/jpeg', 0.85));
}

$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file) return;
  try {
    current[slot] = await resize(file);
    await save(current);
    renderProduct();
  } catch (error) {
    console.error(error);
    alert('Nie udało się zapisać zdjęcia. Spróbuj jeszcze raz.');
  }
};

// ---------- barcode ----------
// Check digit shared by EAN-8, UPC-A and EAN-13; rejects camera misreads.
function isValidEan(code) {
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10 === check;
}

async function startScanner() {
  if (!window.ZXing) {
    alert('Moduł skanera się nie załadował. Połącz się z internetem i odśwież stronę.');
    return;
  }
  show('scan');
  const hints = new Map([[ZXing.DecodeHintType.POSSIBLE_FORMATS,
    [ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8, ZXing.BarcodeFormat.UPC_A]]]);
  const active = new ZXing.BrowserMultiFormatReader(hints);
  reader = active;
  try {
    await active.decodeFromConstraints({ video: { facingMode: 'environment' } }, $('video'), (result) => {
      if (reader !== active || !result || !isValidEan(result.getText())) return;
      navigator.vibrate?.(100);
      showProduct(result.getText());
    });
    if (reader !== active) active.reset(); // cancelled while the camera was starting
  } catch (error) {
    console.error(error);
    if (reader !== active) return;
    alert('Brak dostępu do aparatu. Sprawdź uprawnienia albo wpisz kod ręcznie.');
    showList();
  }
}

function stopScanner() {
  reader?.reset();
  reader = null;
}

// ---------- export ----------
async function buildZip() {
  const products = await getAll();
  const files = [];
  const manifest = products.map((product) => {
    const photos = [];
    for (const [key] of SLOTS) {
      if (!product[key]) continue;
      const name = `${product.ean}_${key}.jpg`;
      files.push({ name, blob: product[key] });
      photos.push(name);
    }
    return { ean: product.ean, scannedAt: product.createdAt, photos };
  });
  files.push({ name: 'scans.json', blob: new Blob([JSON.stringify(manifest, null, 2)]) });
  const name = `skany_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.zip`;
  return new File([await createZip(files)], name, { type: 'application/zip' });
}

// Two steps, because sharing must follow a fresh tap and building the ZIP takes a while.
$('btn-export').onclick = async () => {
  resetExport();
  $('btn-export').disabled = true;
  try {
    zipFile = await buildZip();
    $('link-download').href = URL.createObjectURL(zipFile);
    $('link-download').download = zipFile.name;
    $('link-download').hidden = false;
    $('btn-share').hidden = !navigator.canShare?.({ files: [zipFile] });
  } finally {
    $('btn-export').disabled = false;
  }
};

$('btn-share').onclick = async () => {
  try {
    await navigator.share({ files: [zipFile] });
  } catch (error) {
    if (error.name !== 'AbortError') alert('Udostępnianie nie zadziałało, użyj „Pobierz ZIP”.');
  }
};

// ---------- actions ----------
$('btn-scan').onclick = startScanner;
$('btn-next').onclick = startScanner;
$('btn-cancel-scan').onclick = showList;
$('btn-back').onclick = showList;

$('manual-form').onsubmit = (event) => {
  event.preventDefault();
  const code = $('manual-ean').value.trim();
  if (!/^\d{8,14}$/.test(code)) return alert('Kod powinien mieć od 8 do 14 cyfr.');
  if (!isValidEan(code) && !confirm('Cyfra kontrolna się nie zgadza. Dodać mimo to?')) return;
  $('manual-ean').value = '';
  showProduct(code);
};

$('btn-delete').onclick = async () => {
  if (!confirm(`Usunąć produkt ${current.ean} razem ze zdjęciami?`)) return;
  await remove(current.ean);
  showList();
};

$('btn-clear').onclick = async () => {
  if (!confirm('Usunąć WSZYSTKIE skany? Upewnij się, że ZIP jest już na komputerze.')) return;
  await clearAll();
  showList();
};

openDb().then((database) => {
  db = database;
  navigator.storage?.persist?.();
  showList();
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
