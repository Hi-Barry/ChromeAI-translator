import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const container = document.getElementById('pdfContainer');
const loadingEl = document.getElementById('pdfLoading');
const errorEl = document.getElementById('pdfError');
const pageCountEl = document.getElementById('pageCount');
const pageInput = document.getElementById('pageInput');
const zoomLevelEl = document.getElementById('zoomLevel');

let pdfDoc = null;
let scale = 1.2;
let currentPage = 1;
let renderedPages = new Set();
let pageRenderTasks = new Map(); // pageNum -> RenderTask

function getQueryParam(name) {
  const params = new URLSearchParams(window.location.search);
  return params.get(name);
}

function showError(msg) {
  loadingEl.hidden = true;
  errorEl.hidden = false;
  errorEl.textContent = msg;
}

async function loadPdf(fileUrl) {
  if (!fileUrl) {
    showError('未指定 PDF 文件。\n请通过右键菜单「用 PDF 翻译器打开」或访问 .pdf 链接触发。');
    return;
  }
  try {
    const loadingTask = pdfjsLib.getDocument(fileUrl);
    pdfDoc = await loadingTask.promise;
    loadingEl.hidden = true;
    pageCountEl.textContent = pdfDoc.numPages;
    pageInput.max = pdfDoc.numPages;
    renderAllPages();
  } catch (err) {
    console.error('[PDF Viewer] Load failed:', err);
    showError('PDF 加载失败：' + err.message + '\n该 PDF 可能需要登录或无法跨域访问。');
  }
}

async function renderPage(pageNum) {
  if (renderedPages.has(pageNum) || !pdfDoc) return;
  const page = await pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale });

  const wrapper = document.createElement('div');
  wrapper.className = 'pdf-page-wrapper';
  wrapper.dataset.pageNum = pageNum;
  wrapper.style.width = viewport.width + 'px';
  wrapper.style.height = viewport.height + 'px';

  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  wrapper.appendChild(canvas);

  const textLayer = document.createElement('div');
  textLayer.className = 'pdf-text-layer';
  wrapper.appendChild(textLayer);

  container.appendChild(wrapper);
  renderedPages.add(pageNum);

  const ctx = canvas.getContext('2d');
  const renderTask = page.render({ canvasContext: ctx, viewport });
  pageRenderTasks.set(pageNum, renderTask);
  try {
    await renderTask.promise;
  } catch (e) {
    if (e && e.name !== 'RenderingCancelledException') throw e;
    return; // render was cancelled by a re-render; stop this invocation cleanly
  }
  pageRenderTasks.delete(pageNum);

  // 渲染文本层
  const textContent = await page.getTextContent();
  pdfjsLib.renderTextLayer({
    textContentSource: textContent,
    container: textLayer,
    viewport,
    textDivs: []
  });
}

async function renderAllPages() {
  renderedPages.clear();
  container.innerHTML = '';
  pageRenderTasks.forEach(t => t.cancel && t.cancel());
  pageRenderTasks.clear();
  for (let i = 1; i <= pdfDoc.numPages; i++) {
    await renderPage(i);
  }
}

function updateZoom(newScale) {
  scale = Math.max(0.4, Math.min(3, newScale));
  zoomLevelEl.textContent = Math.round(scale * 100 / 1.2) + '%';
  renderAllPages();
}

function goToPage(n) {
  if (!pdfDoc) return;
  n = Math.max(1, Math.min(pdfDoc.numPages, n));
  currentPage = n;
  pageInput.value = n;
  const wrapper = container.querySelector('.pdf-page-wrapper[data-page-num="' + n + '"]');
  if (wrapper) wrapper.scrollIntoView({ behavior: 'smooth' });
}

document.getElementById('prevPage').addEventListener('click', () => goToPage(currentPage - 1));
document.getElementById('nextPage').addEventListener('click', () => goToPage(currentPage + 1));
pageInput.addEventListener('change', () => goToPage(parseInt(pageInput.value, 10)));
document.getElementById('zoomIn').addEventListener('click', () => updateZoom(scale * 1.2));
document.getElementById('zoomOut').addEventListener('click', () => updateZoom(scale / 1.2));
document.getElementById('fitWidth').addEventListener('click', async () => {
  if (!pdfDoc) return;
  const page = await pdfDoc.getPage(1);
  const baseViewport = page.getViewport({ scale: 1 });
  const containerWidth = container.clientWidth - 32;
  updateZoom(containerWidth / baseViewport.width);
});

const fileUrl = getQueryParam('file');
loadPdf(fileUrl);

console.log('[PDF Viewer] loaded');