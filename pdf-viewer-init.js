// 覆盖 PDF.js 默认资源路径（官方 viewer.html 假设 build/ 和 web/ 在上级目录，
// 但我们的 pdf-viewer.html 在扩展根目录，需要指向 vendor/pdfjs/）

// 同时拦截 ?file=... 参数：PDF.js 的 validateFileURL 会拒绝 chrome-extension://
// viewer 加载 file:// 等外源 URL。我们在 viewer.mjs 运行前把 file URL 取出、
// 从地址栏移除，等 PDF.js 初始化完成后再通过 fetch 拿到 ArrayBuffer，
// 用 PDFViewerApplication.open({ data, originalUrl }) 打开，从而绕过同源校验。
(function () {
  'use strict';

  const STORAGE_KEY = '__pdfExtensionFileUrl';

  function saveFileUrl(url) {
    if (!url) return;
    try {
      sessionStorage.setItem(STORAGE_KEY, url);
    } catch (e) {
      console.warn('[PDF viewer] 无法保存 PDF URL 到 sessionStorage', e);
    }
  }

  function loadFileUrl() {
    try {
      return sessionStorage.getItem(STORAGE_KEY);
    } catch (e) {
      return null;
    }
  }

  // 1. 在 viewer.mjs 读取 location.search 前截获并清理 file 参数
  // 优先从 ?file= 读取，刷新后地址栏已被清理，则从 sessionStorage 恢复
  const params = new URLSearchParams(window.location.search);
  let fileUrl = params.get('file');
  if (!fileUrl) {
    fileUrl = loadFileUrl();
  }
  if (fileUrl) {
    window.__pdfExtensionFileUrl = fileUrl;
    saveFileUrl(fileUrl);
    params.delete('file');
    const search = params.toString();
    const newUrl = window.location.pathname + (search ? '?' + search : '') + window.location.hash;
    try {
      window.history.replaceState(null, '', newUrl);
    } catch (e) {
      console.warn('[PDF viewer] 无法清理 file 查询参数', e);
    }
  }

  document.addEventListener('webviewerloaded', function () {
    var opts = window.PDFViewerApplicationOptions;
    if (opts) {
      opts.setAll({
        workerSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.worker.polyfill.mjs'),
        sandboxBundleSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.sandbox.polyfill.mjs'),
        wasmUrl: chrome.runtime.getURL('vendor/pdfjs/web/wasm/'),
        // 禁止 Preferences 覆盖我们手动设置的 AppOptions，避免控制台警告
        disablePreferences: true,
        // 清空默认打开文件，防止 run() 自动加载不存在的默认 PDF
        defaultUrl: '',
      });
    }

    var savedFileUrl = window.__pdfExtensionFileUrl;
    if (!savedFileUrl) return;

    // 监听 PDF.js 内部打开新文档，同步更新 sessionStorage
    document.addEventListener('documentloaded', function () {
      var currentUrl = PDFViewerApplication.url || PDFViewerApplication._src;
      if (currentUrl && currentUrl !== window.location.href) {
        saveFileUrl(currentUrl);
      }
    });

    // 2. 等 PDFViewerApplication 初始化完成后再加载文档
    PDFViewerApplication.initializedPromise.then(async function () {
      if (savedFileUrl.startsWith('file:')) {
        // 本地 PDF 直接交给 PDF.js 打开，使用 range 请求分块加载，避免大文件 OOM
        openLocalPdf(savedFileUrl);
        return;
      }

      // 网络 PDF：fetch 二进制后打开，绕过 chrome-extension viewer 的同源校验
      try {
        var response = await fetch(savedFileUrl);
        if (!response.ok) {
          throw new Error('HTTP ' + response.status + ' ' + response.statusText);
        }
        var buffer = await response.arrayBuffer();
        await PDFViewerApplication.open({
          data: new Uint8Array(buffer),
          originalUrl: savedFileUrl,
        });
        saveFileUrl(savedFileUrl);
      } catch (err) {
        reportError('加载 PDF 失败：' + (err && err.message ? err.message : err));
      }
    });

    function openLocalPdf(fileUrl) {
      function doOpen() {
        PDFViewerApplication.open({
          url: fileUrl,
          originalUrl: fileUrl,
        }).then(function () {
          saveFileUrl(fileUrl);
        }).catch(function (err) {
          var msg = err && err.message ? err.message : err;
          if (typeof msg === 'string' && (msg.indexOf('file origin') !== -1 || msg.indexOf('NotAllowedError') !== -1)) {
            showFilePermissionError();
          } else {
            reportError('加载本地 PDF 失败：' + msg);
          }
        });
      }

      // file:// 需要在 chrome://extensions 里开启“允许访问文件网址”
      if (typeof chrome !== 'undefined' && chrome.extension && chrome.extension.isAllowedFileSchemeAccess) {
        chrome.extension.isAllowedFileSchemeAccess(function (allowed) {
          if (!allowed) {
            showFilePermissionError();
            return;
          }
          doOpen();
        });
        return;
      }

      doOpen();
    }

    function showFilePermissionError() {
      reportError(
        '无法加载本地 PDF：请在 chrome://extensions 中为本扩展开启“允许访问文件网址”权限，然后刷新页面。'
      );
    }

    function reportError(message) {
      console.error('[PDF viewer]', message);
      if (PDFViewerApplication && PDFViewerApplication._documentError) {
        PDFViewerApplication._documentError('pdfjs-loading-error', { message: message });
      }
    }
  }, { once: true });
})();
