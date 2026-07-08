// 覆盖 PDF.js 默认资源路径（官方 viewer.html 假设 build/ 和 web/ 在上级目录，
// 但我们的 pdf-viewer.html 在扩展根目录，需要指向 vendor/pdfjs/）
document.addEventListener('webviewerloaded', function () {
  var opts = window.PDFViewerApplicationOptions;
  if (opts) {
    opts.setAll({
      workerSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.worker.mjs'),
      sandboxBundleSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.sandbox.mjs'),
      wasmUrl: chrome.runtime.getURL('vendor/pdfjs/web/wasm/'),
    });
  }
}, { once: true });
